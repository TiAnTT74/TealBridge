// 全局文本发送限流（token bucket）
//
// 来源：矩阵庭院 courtyard-bus 的全局 RateLimiter 思路（MIT），按哈基米的单出口结构重写。
// 哈基米原来只有「唤醒限频」和「语音限频」，文本外发没有统一闸：主动机会、回复、
// 游戏播报、世界事件叠加时可能短时间刷屏，QQ 侧有风控风险。
//
// 口径：
//   · 按会话 + 全局双桶，连续补充 tokens（不是固定窗口，避免整点齐发）；
//   · 超限不丢弃：最多等 maxWaitMs，等不到才放弃（调用方继续发，不阻塞链路）；
//   · 限流器自己坏了也绝不阻塞发送——所有调用点外面都有 try/catch。
//
// ⚠️ 新增配置段 `sendLimit` 必须在 bridge.js 的 loadConfig 显式登记（高压电线 #1）。

export function createSendLimiter(options = {}) {
  const enabled = options.enabled !== false;
  const perChatPerMin = clampNum(options.perChatPerMin, 1, 600, 30);
  const perChatBurst = clampNum(options.perChatBurst, 1, 200, 10);
  const globalPerMin = clampNum(options.globalPerMin, 1, 1200, 60);
  const globalBurst = clampNum(options.globalBurst, 1, 400, 20);
  const maxWaitMs = clampNum(options.maxWaitMs, 0, 60000, 12000);
  const exemptKeys = new Set((Array.isArray(options.exemptKeys) ? options.exemptKeys : []).map(String));
  const log = typeof options.log === 'function' ? options.log : () => {};

  const buckets = new Map(); // key -> { tokens, at, lastTakeAt }
  const globalBucket = { tokens: globalBurst, at: Date.now() };
  let lastLogAt = 0;

  function refill(bucket, perMin, burst, now) {
    const ratePerMs = perMin / 60000;
    const dt = Math.max(0, now - bucket.at);
    bucket.tokens = Math.min(burst, bucket.tokens + dt * ratePerMs);
    bucket.at = now;
  }

  function take(key, now) {
    const k = String(key || '');
    if (exemptKeys.has(k)) return { ok: true, waitMs: 0 };
    let b = buckets.get(k);
    if (!b) {
      b = { tokens: perChatBurst, at: now, lastTakeAt: 0 };
      buckets.set(k, b);
    }
    refill(b, perChatPerMin, perChatBurst, now);
    refill(globalBucket, globalPerMin, globalBurst, now);
    if (b.tokens >= 1 && globalBucket.tokens >= 1) {
      b.tokens -= 1;
      globalBucket.tokens -= 1;
      b.lastTakeAt = now;
      return { ok: true, waitMs: 0 };
    }
    const chatWait = b.tokens >= 1 ? 0 : Math.ceil((1 - b.tokens) / (perChatPerMin / 60000));
    const globalWait = globalBucket.tokens >= 1 ? 0 : Math.ceil((1 - globalBucket.tokens) / (globalPerMin / 60000));
    return { ok: false, waitMs: Math.max(chatWait, globalWait) };
  }

  /**
   * 取一个发送额度。超限时最多等 maxWaitMs；等不到就放行（限流是保护，不是硬失败）。
   * @returns {Promise<{ok:boolean, waitedMs:number, dropped:boolean}>}
   */
  async function waitForSlot(key, opts = {}) {
    if (!enabled) return { ok: true, waitedMs: 0, dropped: false };
    const budget = Number.isFinite(Number(opts.maxWaitMs)) ? Math.max(0, Number(opts.maxWaitMs)) : maxWaitMs;
    const startedAt = Date.now();
    let waited = 0;
    for (;;) {
      const now = Date.now();
      const r = take(key, now);
      if (r.ok) return { ok: true, waitedMs: now - startedAt, dropped: false };
      if (waited >= budget) {
        // 等不到额度：记一笔后放行。宁可多发一条，也不要让她的回复卡死在队列里。
        if (now - lastLogAt > 60000) {
          lastLogAt = now;
          log(`[sendLimit] ${key} 会话/全局限流已等满 ${Math.round(budget / 1000)}s，本条放行`);
        }
        return { ok: true, waitedMs: now - startedAt, dropped: false, forced: true };
      }
      const sleepMs = Math.min(250, Math.max(50, r.waitMs || 100));
      waited += sleepMs;
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }

  function stats() {
    return {
      enabled,
      perChatPerMin,
      perChatBurst,
      globalPerMin,
      globalBurst,
      globalTokens: Math.round(globalBucket.tokens * 100) / 100,
      chats: buckets.size
    };
  }

  return { waitForSlot, stats };
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

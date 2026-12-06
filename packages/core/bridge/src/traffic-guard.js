/**
 * 全局防风控流量护盾与大群频繁 @ 退避合并器 (src/traffic-guard.js)
 *
 * 针对真实痛点：
 *   当机器人被拉进人多刷屏的大群并遭多位群友高频 @ 时，若对每次 @ 都立即请求个人账号额度，
 *   会呈现典型“多人共享个人额度 + 自动化高频突发请求”特征，极易触发上游（如 Google）异常流量风控或 429/403 限流。
 *
 * 三道防线：
 *   1. 大群入站防抖与按人/按群限频（主人在私聊与群聊不受普通限制，私聊始终放行）：
 *      - 单群友 @ 冷却（perUserCooldownMs）+ 10 分钟上限（perUserMaxWakes10Min）；
 *      - 单群最小唤醒间隔（perGroupWakeCooldownMs）+ 5 分钟上限（perGroupMaxWakes5Min）；
 *      - 冷却期内的多人 @ 自动合并进下一次批量未读快照，不丢消息、也不炸出 N 次模型调用。
 *   2. 全局出站并发闸门与拟人节拍间隔（Semaphore + minGlobalGapMs + jitter）：
 *      - 限制同时运行的模型推理槽位数（默认 1）与相邻请求最小间隔 + 随机抖动；
 *      - 待处理全局队列满时主动拒绝非主人低优排队（过载保护）。
 *   3. 指数退避熔断器（429 / Quota / 403 / 异常流量）：
 *      - 命中上游限流/异常流量错误后按 2^n 自动拉长全局冷却，连续成功自动清零恢复。
 */

function clampInt(val, def, min, max) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

export const DEFAULT_TRAFFIC_GUARD_CONFIG = Object.freeze({
  enabled: true,
  groupAntiFlood: true,
  applyToAtMentions: true,
  perUserCooldownMs: 20_000,
  perUserMaxWakes10Min: 6,
  perGroupWakeCooldownMs: 12_000,
  perGroupMaxWakes5Min: 10,
  maxConcurrentLlmTurns: 1,
  minGlobalGapMs: 2_500,
  globalJitterMaxMs: 1_200,
  maxQueuedGlobalTurns: 8,
  baseCircuitCooldownMs: 120_000,
  maxCircuitCooldownMs: 900_000,
});

export function normalizeTrafficGuardConfig(raw = {}) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: s.enabled !== false,
    groupAntiFlood: s.groupAntiFlood !== false,
    applyToAtMentions: s.applyToAtMentions !== false,
    perUserCooldownMs: clampInt(s.perUserCooldownMs, DEFAULT_TRAFFIC_GUARD_CONFIG.perUserCooldownMs, 0, 600_000),
    perUserMaxWakes10Min: clampInt(s.perUserMaxWakes10Min, DEFAULT_TRAFFIC_GUARD_CONFIG.perUserMaxWakes10Min, 1, 120),
    perGroupWakeCooldownMs: clampInt(s.perGroupWakeCooldownMs, DEFAULT_TRAFFIC_GUARD_CONFIG.perGroupWakeCooldownMs, 0, 600_000),
    perGroupMaxWakes5Min: clampInt(s.perGroupMaxWakes5Min, DEFAULT_TRAFFIC_GUARD_CONFIG.perGroupMaxWakes5Min, 1, 120),
    maxConcurrentLlmTurns: clampInt(s.maxConcurrentLlmTurns, DEFAULT_TRAFFIC_GUARD_CONFIG.maxConcurrentLlmTurns, 1, 8),
    minGlobalGapMs: clampInt(s.minGlobalGapMs, DEFAULT_TRAFFIC_GUARD_CONFIG.minGlobalGapMs, 0, 60_000),
    globalJitterMaxMs: clampInt(s.globalJitterMaxMs, DEFAULT_TRAFFIC_GUARD_CONFIG.globalJitterMaxMs, 0, 15_000),
    maxQueuedGlobalTurns: clampInt(s.maxQueuedGlobalTurns, DEFAULT_TRAFFIC_GUARD_CONFIG.maxQueuedGlobalTurns, 1, 64),
    baseCircuitCooldownMs: clampInt(s.baseCircuitCooldownMs, DEFAULT_TRAFFIC_GUARD_CONFIG.baseCircuitCooldownMs, 5_000, 3_600_000),
    maxCircuitCooldownMs: clampInt(s.maxCircuitCooldownMs, DEFAULT_TRAFFIC_GUARD_CONFIG.maxCircuitCooldownMs, 10_000, 7_200_000),
  };
}

export function isRiskOrQuotaError(errText) {
  const low = String(errText || '').toLowerCase();
  if (!low) return false;
  return /429|resource_exhausted|too many requests|rate[\s_-]?limit|quota|403|unusual traffic|abnormal traffic|risk control|verify your account|account restricted|suspended/i.test(low);
}

export function createLlmTrafficGuard({ getConfig = () => DEFAULT_TRAFFIC_GUARD_CONFIG, log = () => {}, rng = Math.random } = {}) {
  const userWakeHistory = new Map();  // `${groupKey}:${userId}` -> number[]
  const groupWakeHistory = new Map(); // groupKey -> number[]
  const stats = {
    allowedWakes: 0,
    coalescedAtWakes: 0,
    blockedByUserRate: 0,
    blockedByGroupRate: 0,
    blockedByCircuit: 0,
    blockedByOverload: 0,
    globalSpacingWaits: 0,
    circuitTrips: 0,
    lastTripReason: '',
    lastTripAt: 0,
  };

  let inFlight = 0;
  let lastTurnFinishedAt = 0;
  let circuitUntil = 0;
  let consecutiveRiskErrors = 0;
  const waiters = [];

  function cfg() {
    return normalizeTrafficGuardConfig(typeof getConfig === 'function' ? getConfig() : DEFAULT_TRAFFIC_GUARD_CONFIG);
  }

  function pruneWindow(arr, cutoff) {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    let idx = 0;
    while (idx < arr.length && arr[idx] < cutoff) idx += 1;
    return idx > 0 ? arr.slice(idx) : arr;
  }

  function pruneMaps(now = Date.now()) {
    if (groupWakeHistory.size > 256) {
      for (const [k, arr] of groupWakeHistory.entries()) {
        const cleaned = pruneWindow(arr, now - 5 * 60_000);
        if (cleaned.length === 0) groupWakeHistory.delete(k);
        else groupWakeHistory.set(k, cleaned);
      }
    }
    if (userWakeHistory.size > 512) {
      for (const [k, arr] of userWakeHistory.entries()) {
        const cleaned = pruneWindow(arr, now - 10 * 60_000);
        if (cleaned.length === 0) userWakeHistory.delete(k);
        else userWakeHistory.set(k, cleaned);
      }
    }
  }

  /**
   * 评估群聊/外部通道入站唤醒是否允许立即调度、需要退避合并、或应被限频保护。
   * 传入 reserve=true 时，在允许放行的瞬间原子占位，消除并发 @ 的 TOCTOU 窗口。
   */
  function evaluateInboundWakeRate({ key, userId = '', isOwner = false, reason = '', hasPendingWake = false, reserve = false, now = Date.now() } = {}) {
    pruneMaps(now);
    const c = cfg();
    const k = String(key || '');
    const isRateLimitedChannel = k.startsWith('group:') || k.startsWith('ext:');
    if (!c.enabled || !c.groupAntiFlood || isOwner || !isRateLimitedChannel) {
      stats.allowedWakes += 1;
      return { allow: true, deferMs: 0 };
    }
    if (now < circuitUntil) {
      stats.blockedByCircuit += 1;
      return { allow: false, action: 'drop', reason: 'circuit_open', retryAfterMs: circuitUntil - now };
    }

    const baseReason = String(reason || '').split(':')[0];
    const isAtOrMention = baseReason === 'atMention' || baseReason === 'nameMention' || baseReason === 'question';
    if (!c.applyToAtMentions && isAtOrMention) {
      stats.allowedWakes += 1;
      return { allow: true, deferMs: 0 };
    }

    // 检查群级 5 分钟频次与最近一次唤醒间距
    const gList = pruneWindow(groupWakeHistory.get(k) || [], now - 5 * 60_000);
    groupWakeHistory.set(k, gList);
    const lastGroupWake = gList.length > 0 ? gList[gList.length - 1] : 0;
    const groupGap = now - lastGroupWake;
    if (gList.length >= c.perGroupMaxWakes5Min) {
      stats.blockedByGroupRate += 1;
      return {
        allow: false,
        action: 'drop',
        reason: `group_5m_cap(${gList.length}/${c.perGroupMaxWakes5Min})`,
        retryAfterMs: Math.max(5_000, gList[0] + 5 * 60_000 - now),
      };
    }

    // 检查单群友 10 分钟频次与单人冷却
    const uid = String(userId || '').trim();
    if (uid) {
      const uKey = `${k}:${uid}`;
      const uList = pruneWindow(userWakeHistory.get(uKey) || [], now - 10 * 60_000);
      userWakeHistory.set(uKey, uList);
      const lastUserWake = uList.length > 0 ? uList[uList.length - 1] : 0;
      const userGap = now - lastUserWake;
      if (uList.length >= c.perUserMaxWakes10Min) {
        stats.blockedByUserRate += 1;
        return {
          allow: false,
          action: 'drop',
          reason: `user_10m_cap(${uList.length}/${c.perUserMaxWakes10Min})`,
          retryAfterMs: Math.max(5_000, uList[0] + 10 * 60_000 - now),
        };
      }
      if (c.perUserCooldownMs > 0 && lastUserWake > 0 && userGap < c.perUserCooldownMs) {
        if (hasPendingWake) {
          stats.coalescedAtWakes += 1;
          return { allow: true, coalesce: true, deferMs: 0 };
        }
        stats.blockedByUserRate += 1;
        return {
          allow: false,
          action: 'defer',
          reason: `user_cooldown(${Math.ceil((c.perUserCooldownMs - userGap) / 1000)}s)`,
          deferMs: c.perUserCooldownMs - userGap,
        };
      }
    }

    // 若刚唤醒过本群，新来的多个 @ 请求自动退避合并，不连发请求墙
    if (c.perGroupWakeCooldownMs > 0 && lastGroupWake > 0 && groupGap < c.perGroupWakeCooldownMs) {
      stats.coalescedAtWakes += 1;
      if (reserve) recordInboundWakeScheduled({ key: k, userId: uid, isOwner, now });
      if (hasPendingWake) {
        return { allow: true, coalesce: true, deferMs: 0 };
      }
      return {
        allow: true,
        coalesce: true,
        deferMs: c.perGroupWakeCooldownMs - groupGap,
      };
    }

    stats.allowedWakes += 1;
    if (reserve) recordInboundWakeScheduled({ key: k, userId: uid, isOwner, now });
    return { allow: true, deferMs: 0 };
  }

  function evaluateAndScheduleInboundWake(opts = {}) {
    return evaluateInboundWakeRate({ ...opts, reserve: true });
  }

  /** 记录群聊/外部通道真实发出了一次唤醒（放在真正排期/投递时记账）。 */
  function recordInboundWakeScheduled({ key, userId = '', isOwner = false, now = Date.now() } = {}) {
    const k = String(key || '');
    if ((!k.startsWith('group:') && !k.startsWith('ext:')) || isOwner) return;
    const gList = pruneWindow(groupWakeHistory.get(k) || [], now - 5 * 60_000);
    gList.push(now);
    groupWakeHistory.set(k, gList);
    const uid = String(userId || '').trim();
    if (uid) {
      const uKey = `${k}:${uid}`;
      const uList = pruneWindow(userWakeHistory.get(uKey) || [], now - 10 * 60_000);
      uList.push(now);
      userWakeHistory.set(uKey, uList);
    }
  }

  function pumpWaiters() {
    const c = cfg();
    while (waiters.length > 0 && inFlight < c.maxConcurrentLlmTurns) {
      const next = waiters.shift();
      if (!next) continue;
      inFlight += 1;
      next.resolve(true);
    }
  }

  /**
   * 为一次模型调用申请全局并发槽与拟人节拍间隔，返回 release 函数。
   */
  async function acquireTurnSlot({ key = '', isOwner = false } = {}) {
    const c = cfg();
    if (!c.enabled) return { ok: true, release: () => {} };
    const now = Date.now();
    if (now < circuitUntil && !isOwner) {
      stats.blockedByCircuit += 1;
      return {
        ok: false,
        reason: 'circuit_open',
        cooldownLeftMs: circuitUntil - now,
        error: `上游触发风控/限流熔断冷却中（剩余 ${Math.ceil((circuitUntil - now) / 1000)}s）`,
      };
    }
    if (inFlight >= c.maxConcurrentLlmTurns) {
      const ownerQueueCap = Math.max(c.maxQueuedGlobalTurns * 2, 16);
      if ((!isOwner && waiters.length >= c.maxQueuedGlobalTurns) || (isOwner && waiters.length >= ownerQueueCap)) {
        stats.blockedByOverload += 1;
        return {
          ok: false,
          reason: 'global_queue_full',
          error: `全局推理队列已满（${waiters.length}/${isOwner ? ownerQueueCap : c.maxQueuedGlobalTurns}），已开启过载保护`,
        };
      }
      await new Promise((resolve) => waiters.push({ resolve, key }));
    } else {
      inFlight += 1;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      lastTurnFinishedAt = Date.now();
      pumpWaiters();
    };

    try {
      const elapsed = lastTurnFinishedAt > 0 ? Date.now() - lastTurnFinishedAt : c.minGlobalGapMs;
      if (lastTurnFinishedAt > 0 && elapsed < c.minGlobalGapMs) {
        const jitter = c.globalJitterMaxMs > 0 ? Math.round(rng() * c.globalJitterMaxMs) : 0;
        const waitMs = Math.max(0, (c.minGlobalGapMs - elapsed) + jitter);
        if (waitMs > 0) {
          stats.globalSpacingWaits += 1;
          await new Promise((r) => {
            const t = setTimeout(r, waitMs);
            t.unref?.();
          });
        }
      }
      if (Date.now() < circuitUntil && !isOwner) {
        release();
        stats.blockedByCircuit += 1;
        return {
          ok: false,
          reason: 'circuit_open',
          cooldownLeftMs: circuitUntil - Date.now(),
          error: `上游触发风控/限流熔断冷却中`,
        };
      }
      return { ok: true, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  /** 上报模型调用结果；若命中 429/403/异常流量则拉高指数退避熔断。 */
  function recordLlmOutcome({ ok = true, errorText = '' } = {}) {
    const c = cfg();
    if (ok) {
      consecutiveRiskErrors = 0;
      return { tripped: false };
    }
    if (!c.enabled || !isRiskOrQuotaError(errorText)) {
      return { tripped: false };
    }
    consecutiveRiskErrors += 1;
    const mult = Math.pow(2, Math.min(5, consecutiveRiskErrors - 1));
    const cooldownMs = Math.min(c.maxCircuitCooldownMs, c.baseCircuitCooldownMs * mult);
    const now = Date.now();
    circuitUntil = Math.max(circuitUntil, now + cooldownMs);
    stats.circuitTrips += 1;
    stats.lastTripAt = now;
    stats.lastTripReason = String(errorText || '').slice(0, 180);
    log(`⚠️ [traffic-guard] 检测到疑似限流/异常流量（第 ${consecutiveRiskErrors} 次），全局熔断冷却 ${Math.round(cooldownMs / 1000)}s`);
    return { tripped: true, cooldownMs, circuitUntil };
  }

  function resetCircuit() {
    circuitUntil = 0;
    consecutiveRiskErrors = 0;
  }

  function getStatus() {
    const now = Date.now();
    const cooldownLeftMs = Math.max(0, circuitUntil - now);
    return {
      config: cfg(),
      inFlight,
      queuedWaiters: waiters.length,
      circuitOpen: cooldownLeftMs > 0,
      cooldownLeftSec: Math.ceil(cooldownLeftMs / 1000),
      consecutiveRiskErrors,
      stats: { ...stats },
    };
  }

  return {
    evaluateInboundWakeRate,
    evaluateAndScheduleInboundWake,
    recordInboundWakeScheduled,
    acquireTurnSlot,
    recordLlmOutcome,
    resetCircuit,
    getStatus,
  };
}

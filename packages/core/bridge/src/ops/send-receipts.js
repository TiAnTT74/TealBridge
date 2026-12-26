// src/ops/send-receipts.js
// 三态外发回执（submitted / not-sent / unknown）+ 120s unknown 钉死防双发 + 自动 GC（绝不永久泄漏）

import crypto from 'node:crypto';

const DEFAULT_UNKNOWN_LOCK_MS = 120_000;
const DEFAULT_GC_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_SLOTS = 256;

function digestSend(chatKey, text) {
  return crypto
    .createHash('sha256')
    .update(`${String(chatKey || '').trim()}\0${String(text || '').trim()}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * 将 OneBot / 通道发送结果或异常归类为严格三态：
 * - 'submitted': 平台明确返回成功（有 message_id 或 retcode === 0 且 status !== 'failed'）
 * - 'not-sent':  平台明确拒收/参数错误/权限拦截（未发出，可安全说明未发送）
 * - 'unknown':   超时/断连/空回执/模糊响应（可能已发出，钉死 120s 严禁重试双发）
 */
const AMBIGUOUS_NET_RE = /timeout|timed\s*out|超时|abort|(?<!web)socket|econnreset|etimedout|epipe|closed|断开|断连|network|fetch\s+failed|连接中断/i;
const LOCAL_PREFLIGHT_REJECT_RE = /权限策略|白名单|格式错误|必须是(?:正|非零)?整数|不可发送|未启用|未连接|未就绪|会话令牌|参数错误|skipped|not-sent/i;
const DEFINITE_PLATFORM_REJECT_RE = /禁言|已被封|没有权限|权限不足|群不存在|好友不存在|目标不存在|参数无效|invalid\s+param|forbidden|unauthorized|blocked|muted/i;

function isDefiniteRejectRetcode(rc) {
  if (typeof rc !== 'number' || !Number.isFinite(rc)) return false;
  // OneBot 明确客户端参数/鉴权/权限拒绝码段（100~199、1400~1499）；-1（缺省错误）与 1200（网关内部/发送超时）一律视为 unknown
  return (rc >= 100 && rc <= 199) || (rc >= 1400 && rc <= 1499);
}

export function classifySendOutcome({ result = null, error = null, rpcResolvedOk = false } = {}) {
  if (error) {
    const msg = String(error?.message || error || '');
    const code = String(error?.code || '');
    // 1. 任何 WS 已发出后超时/断连或明确网络超时迹象，优先判 unknown（严禁被网关附加的 retcode=1200/-1 误判成 not-sent）
    if (
      error?.wsDispatched === true
      || AMBIGUOUS_NET_RE.test(msg)
      || /ETIMEDOUT|ECONNRESET|EPIPE|UND_ERR/.test(code)
    ) {
      return { delivery: 'unknown', reason: msg.slice(0, 160) };
    }
    // 2. 明确本地前置拦截或明确业务拒收（权限/参数/禁言/白名单/explicitNotSent）才算 not-sent
    if (
      error?.explicitNotSent === true
      || LOCAL_PREFLIGHT_REJECT_RE.test(msg)
      || DEFINITE_PLATFORM_REJECT_RE.test(msg)
      || isDefiniteRejectRetcode(error?.retcode)
    ) {
      return { delivery: 'not-sent', reason: msg.slice(0, 160) };
    }
    // 3. 缺省 retcode=-1、1200 及其他未知异常一律按保守策略归为 unknown，触发 120s 防双发锁
    return { delivery: 'unknown', reason: msg.slice(0, 160) || 'ambiguous_error' };
  }

  if (result && typeof result === 'object' && result.skipped === true) {
    return { delivery: 'not-sent', reason: String(result.reason || 'skipped') };
  }
  if (!result || typeof result !== 'object') {
    // OneBotClient.call() 仅在平台返回 status=ok/async 或 retcode=0/1 时正常 resolve（部分 async 实现 data 为 null）
    if (rpcResolvedOk) return { delivery: 'submitted', messageId: '' };
    return { delivery: 'unknown', reason: 'empty_receipt' };
  }
  const hasMsgId = result.message_id != null && String(result.message_id).trim() !== '' && Number(result.message_id) !== 0;
  const retcode = result.retcode !== undefined ? Number(result.retcode) : null;
  const status = String(result.status || '').toLowerCase();
  const detailText = String(result.wording || result.message || '');

  if (status === 'failed' || (retcode !== null && Number.isFinite(retcode) && retcode !== 0 && retcode !== 1)) {
    if (AMBIGUOUS_NET_RE.test(detailText)) {
      return { delivery: 'unknown', reason: detailText.slice(0, 160) };
    }
    if (DEFINITE_PLATFORM_REJECT_RE.test(detailText) || isDefiniteRejectRetcode(retcode)) {
      return { delivery: 'not-sent', reason: detailText || `retcode=${retcode}` };
    }
    return { delivery: 'unknown', reason: detailText || `retcode=${retcode}` };
  }
  if (hasMsgId || retcode === 0 || retcode === 1 || status === 'ok' || status === 'async' || rpcResolvedOk) {
    return { delivery: 'submitted', messageId: hasMsgId ? String(result.message_id) : '' };
  }
  return { delivery: 'unknown', reason: 'ambiguous_receipt' };
}

export function createSendReceiptGuard({
  unknownLockMs = DEFAULT_UNKNOWN_LOCK_MS,
  gcTtlMs = DEFAULT_GC_TTL_MS,
  maxSlots = DEFAULT_MAX_SLOTS,
} = {}) {
  // key: digest -> { chatKey, digest, delivery, at, expiresAt, reason }
  const slots = new Map();

  function gc(now = Date.now()) {
    for (const [k, rec] of slots.entries()) {
      if (!rec || now >= rec.gcAt) slots.delete(k);
    }
    if (slots.size > maxSlots) {
      // 严禁淘汰仍在 120s 锁定期内的有效 unknown 锁：只淘汰已过锁定期的条目
      for (const [k, rec] of slots.entries()) {
        if (slots.size <= maxSlots) break;
        if (!rec || rec.delivery !== 'unknown' || now >= rec.expiresAt) {
          slots.delete(k);
        }
      }
    }
  }

  /** 发送前检查：若同会话同文本 120s 内有未确认(unknown)回执，或有效 unknown 锁已满槽，拒绝发送防双发 */
  function checkBeforeSend(chatKey, text, now = Date.now()) {
    gc(now);
    const d = digestSend(chatKey, text);
    const rec = slots.get(d);
    if (rec && rec.delivery === 'unknown' && now < rec.expiresAt) {
      return {
        blocked: true,
        delivery: 'unknown',
        reason: `receipt-unconfirmed（${Math.ceil((rec.expiresAt - now) / 1000)}s 内禁止重发以防双发）`,
      };
    }
    let activeLocks = 0;
    for (const r of slots.values()) {
      if (r && r.delivery === 'unknown' && now < r.expiresAt) activeLocks += 1;
    }
    if (activeLocks >= maxSlots) {
      return {
        blocked: true,
        delivery: 'unknown',
        reason: `receipt-guard-full（当前已有 ${activeLocks} 条未确认回执锁达上限，暂停新发送以防双发）`,
      };
    }
    return { blocked: false, digest: d };
  }

  /** 记录发送结果 */
  function recordOutcome(chatKey, text, outcome, now = Date.now()) {
    gc(now);
    const d = digestSend(chatKey, text);
    const delivery = outcome?.delivery || 'unknown';
    if (delivery === 'unknown') {
      slots.set(d, {
        chatKey: String(chatKey || ''),
        digest: d,
        delivery: 'unknown',
        at: now,
        expiresAt: now + unknownLockMs,
        gcAt: now + gcTtlMs,
        reason: String(outcome?.reason || ''),
      });
      gc(now);
    } else if (delivery === 'submitted') {
      // 已明确受理：移除可能存在的旧 unknown 锁
      slots.delete(d);
    }
    return { digest: d, delivery };
  }

  function snapshot(now = Date.now()) {
    gc(now);
    const activeUnknown = [];
    for (const rec of slots.values()) {
      if (rec.delivery === 'unknown' && now < rec.expiresAt) activeUnknown.push(rec);
    }
    return { totalTracked: slots.size, activeUnknownCount: activeUnknown.length, activeUnknown };
  }

  return { checkBeforeSend, recordOutcome, gc, snapshot };
}

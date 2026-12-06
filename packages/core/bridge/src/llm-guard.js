// src/llm-guard.js
// 上游内容过滤识别（借鉴溟月 llm-guard 的根因透传思路）
// 上游判"高风险"时回的是 HTTP 200 + 一句英文拒绝文案，照常收下会被当成她的回复发出去，
// 真正根因全被埋掉。这里只做识别与一次性重试判定，不改发送链路、不自己发请求。

/** 上游内容过滤的典型文案（DeepSeek/GLM 系） */
const CONTENT_FILTER_RE = /the request was rejected|considered (?:high |potentially )?risk|content[_\s-]?filter|violat\w* (?:of )?(?:our )?policy|risk control|内容安全|风控/i;

/** 同一会话两次被拦的间隔小于该窗口才算"同一个坑"，窗口外重新给一次重试机会 */
const RETRY_WINDOW_MS = 120 * 1000;

/** chatKey → { at, retried } 只活在窗口内，不落盘 */
const pending = new Map();

export function isContentFilterReply(text) {
  const s = String(text ?? '');
  if (!s || s.length > 400) return false; // 拒绝文案都很短，长正文不可能是
  return CONTENT_FILTER_RE.test(s);
}

/**
 * 该会话这一轮被拦后还允不允许自动降档重试一次。
 * 窗口内只重试一次，防止"拦截→重试→再拦截"死循环。
 */
export function takeRetryChance(chatKey) {
  const key = String(chatKey || 'global');
  const now = Date.now();
  const prev = pending.get(key);
  if (prev && now - prev.at <= RETRY_WINDOW_MS) return !prev.retried;
  pending.set(key, { at: now, retried: true });
  return true;
}

/** 主动记忆一次拦截（发送降档提示前调用），防止重试轮再次触发 */
export function markFiltered(chatKey) {
  const key = String(chatKey || 'global');
  const now = Date.now();
  const prev = pending.get(key);
  if (prev && now - prev.at <= RETRY_WINDOW_MS) prev.retried = true;
  else pending.set(key, { at: now, retried: true });
}

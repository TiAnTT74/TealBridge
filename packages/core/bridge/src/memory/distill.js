// src/memory/distill.js
// 提炼分段与跨段去重（纯函数、零 IO，便于单独跑探针）。
//
// 背景（2026-11-10）：distillMemories 原来只取会话最后 40 条 / 5000 字，
// 长会话大半内容永远进不了长期记忆（实测刚轮换的会话只覆盖 26%~44% 正文）。
// 这里按消息边界切段，每段控制在原来的单次预算内，由调用方逐段提炼；
// 段与段之间再用字符 bigram Jaccard 去掉「换一种说法讲同一件事」的重复。

/** 单段最多几条消息（沿用原口径：40 条） */
export const DISTILL_CHUNK_MESSAGES = 40;
/** 单段最多多少字（沿用原口径：5000 字，免费通道在这个长度成功率最高） */
export const DISTILL_CHUNK_CHARS = 5000;
/** 单次提炼最多跑几段；超出时保留最近的段，避免一次轮换打十几次模型 */
export const DISTILL_MAX_CHUNKS = 8;
/** 单条消息进 prompt 前最多保留多少字，防止一条长消息撑爆整段 */
export const DISTILL_MESSAGE_CHARS = 1200;
/** 近重复判定阈值（字符 bigram Jaccard） */
export const NEAR_DUP_THRESHOLD = 0.78;

const PUNCT_RE = /[\s\p{P}\p{S}]+/gu;

/** 比较用的归一化：去掉空白、标点、符号，统一小写 */
export function normalizeForCompare(text) {
  return String(text ?? '').replace(PUNCT_RE, '').toLowerCase();
}

function bigramSet(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

/**
 * 字符 unigram Jaccard（0~1）。
 * 换词复述（「摆好了」/「摆定了」）比 bigram 更能对上，但常用字会让长文本虚高，
 * 所以只作为写入侧的第二道信号，和向量 cosine 一起用（见 memory/index.js）。
 */
export function unigramSimilarity(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (!x || !y) return 0;
  const A = new Set(x);
  const B = new Set(y);
  let inter = 0;
  for (const ch of A) if (B.has(ch)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 字符 bigram Jaccard 相似度（0~1） */
export function similarity(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigramSet(x);
  const B = bigramSet(y);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

function datesIn(text) {
  return String(text ?? '').match(/\d{4}-\d{1,2}-\d{1,2}/g) || [];
}

/**
 * 日期冲突：两边都带明确日期、且没有交集 → 视为不同事件。
 * 同一件事隔天再提一次是两段经历，不该被去重吃掉。
 * 写入侧向量去重也复用这一条（见 memory/index.js）。
 */
export function datesConflict(a, b) {
  const da = datesIn(a);
  const db = datesIn(b);
  return da.length > 0 && db.length > 0 && !da.some((d) => db.includes(d));
}

/** 是不是「换个说法讲同一件事」。 */
export function isNearDuplicate(a, b, { threshold = NEAR_DUP_THRESHOLD } = {}) {
  if (datesConflict(a, b)) return false;
  return similarity(a, b) >= threshold;
}

/** 按顺序去重：后来的条目若和已保留的任一条近重复，就丢掉 */
export function dedupeEntries(entries, { threshold = NEAR_DUP_THRESHOLD } = {}) {
  const out = [];
  for (const e of entries ?? []) {
    const text = String(e?.text ?? '').trim();
    if (!text) continue;
    if (out.some((kept) => isNearDuplicate(kept.text, text, { threshold }))) continue;
    out.push(e);
  }
  return out;
}

export function formatLocalDate(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatLocalDateTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${formatLocalDate(n)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 把整段会话按消息边界切成若干段，每段不超过 maxMessages 条 / maxChars 字；
 * 跨天时且当前段已有 >=4 条消息时主动切段，避免多日对话压成同一个 createdAt。
 * 段数超过 maxChunks 时只保留最近的 maxChunks 段（较早的跳过，调用方负责打日志）。
 *
 * @param {Array<{text?:string,time?:number}>} messages 按时间正序
 * @returns {{chunks:Array<Array<object>>, totalChunks:number, skippedChunks:number, totalMessages:number, skippedMessages:number}}
 */
export function buildDistillChunks(messages, {
  maxMessages = DISTILL_CHUNK_MESSAGES,
  maxChars = DISTILL_CHUNK_CHARS,
  maxChunks = DISTILL_MAX_CHUNKS,
  messageChars = DISTILL_MESSAGE_CHARS
} = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && String(m.text ?? '').trim())
    .map((m) => {
      const text = String(m.text).trim();
      return text.length > messageChars ? { ...m, text: text.slice(0, messageChars) } : m;
    });

  const chunks = [];
  let cur = [];
  let chars = 0;
  let curDay = '';
  const flush = () => {
    if (cur.length) {
      chunks.push(cur);
      cur = [];
      chars = 0;
      curDay = '';
    }
  };

  for (const m of list) {
    // 每条按「[YYYY-MM-DD HH:mm] 说话人: 正文」估算，+26 是时间戳与前缀长度
    const len = String(m.text).length + 26;
    const mDay = formatLocalDate(m.time);
    const dayBoundary = cur.length >= 4 && curDay && mDay && mDay !== curDay;
    if (cur.length && (dayBoundary || cur.length >= maxMessages || chars + len > maxChars)) flush();
    cur.push(m);
    if (!curDay && mDay) curDay = mDay;
    chars += len;
    if (cur.length >= maxMessages || chars >= maxChars) flush();
  }
  flush();

  const totalChunks = chunks.length;
  const skippedChunks = Math.max(0, totalChunks - maxChunks);
  const kept = skippedChunks ? chunks.slice(-maxChunks) : chunks;
  const keptMessages = kept.reduce((n, c) => n + c.length, 0);
  return {
    chunks: kept,
    totalChunks,
    skippedChunks,
    totalMessages: list.length,
    skippedMessages: list.length - keptMessages
  };
}

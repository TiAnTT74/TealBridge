// Only the model-facing view is compacted. Stored messages and console/API data
// retain the original fields for display, media retrieval and troubleshooting.
import { neutralizeUntrustedPromptTags } from './persona-shield.js';

const DEFAULT_FALSE_FIELDS = new Set([
  'quoteTargetIsSelf', 'isOwner', 'isSelf', 'hasMedia', 'hasForward'
]);
const OPTIONAL_FIELDS = new Set([
  'seq', 'messageId', 'sender', 'userId', 'text', 'plain', 'tail', 'kind',
  'ownerLabel', 'media', 'forwardIds', 'nestedForwardIds'
]);

// ── 时间视图：裸 epoch 换成「本地时间 + 距现在多久」 ──────────────────────────
//
// 为什么必须换：模型看到的原来是 `"time":1792294529471`，它既算不出"这是 38 分钟前"，
// 也没法跟提示词里的【当前时间】对齐。于是**沉睡几十分钟后被唤醒，仍然把旧消息当成刚发的**
// 实时对话来回复（实测：唤醒原因 atMention@seq194 其实是 40 分钟前的话，它照样用"刚看到"的
// 语气接，甚至抢进一个早已散场的话题）。
//
// 换成 `"at":"11:31","ago":"38m"` 之后：模型不需要做任何换算，直接能判断"这条是旧账"。
// `at` 保留绝对时间（跨天时带日期），`ago` 用最省 token 的写法（3s / 5m / 2h / 3d）。
//
// 兼容：time 缺失/为 0/非法时**原样保留**（旧行为），避免把"没有时间"伪装成"刚刚"。
const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

/** 本地时间戳：当天只给 HH:MM，跨天补 MM-DD。 */
function localStamp(ms, now) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = (() => {
    const a = new Date(now);
    return a.getFullYear() === d.getFullYear() && a.getMonth() === d.getMonth() && a.getDate() === d.getDate();
  })();
  return sameDay ? clock : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock}`;
}

/** 距现在多久：3s / 18m / 2h / 3d。未来时间（时钟偏差）夹到 0s。 */
function ageText(ms, now) {
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}h`;
  return `${Math.floor(hour / 24)}d`;
}

/** 把 epoch 毫秒转成模型可读的 age 文本（供提示词/日志复用同一套口径）。 */
export function describeAge(ms, now = Date.now()) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  return ageText(t, now);
}

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEmpty(value) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

function compactMedia(media, canResolveByMessage) {
  return media.map((item, index) => {
    if (!isRecord(item)) return item;
    const result = { ...item };
    // A local seq is a bridge message handle accepted by qq_get_message_images.
    // Forwarded nodes only have messageSeq, and may not be locally resolvable:
    // keep their transport references, even when they happen to have messageId.
    if (canResolveByMessage) {
      delete result.file;
      delete result.url;
      // Match the image tool's one-based ordering; never filter/reorder items.
      if (result.index == null) result.index = index + 1;
    } else if (result.file === result.url) {
      delete result.file;
    }
    for (const key of ['file', 'url', 'faceId']) {
      if (isEmpty(result[key])) delete result[key];
    }
    return result;
  });
}

export function compactModelMessage(message, opts = {}) {
  if (!isRecord(message)) return message;
  const result = { ...message };
  // No trimming or truncation: differing plain text can contain resolved quote
  // context, and tail can carry the end of a long message absent from text.
  const seenText = new Set();
  for (const key of ['text', 'plain', 'tail']) {
    if (typeof result[key] !== 'string') continue;
    if (seenText.has(result[key])) delete result[key];
    else seenText.add(result[key]);
  }
  for (const key of OPTIONAL_FIELDS) {
    if (isEmpty(result[key])) delete result[key];
  }
  for (const key of DEFAULT_FALSE_FIELDS) {
    if (result[key] === false) delete result[key];
  }
  if (typeof result.sender === 'string') result.sender = neutralizeUntrustedPromptTags(result.sender);
  if (typeof result.ownerLabel === 'string') result.ownerLabel = neutralizeUntrustedPromptTags(result.ownerLabel);
  if (!result.isSelf) {
    for (const key of ['text', 'plain', 'tail']) {
      if (typeof result[key] === 'string') result[key] = neutralizeUntrustedPromptTags(result[key]);
    }
  }
  // 时间视图：有效的 epoch 换成 at/ago；缺失或 0（历史兼容/未知）保持原样。
  const stamp = Number(result.time);
  if (Number.isFinite(stamp) && stamp > 0) {
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    delete result.time;
    result.at = localStamp(stamp, now);
    result.ago = ageText(stamp, now);
  }
  if (Array.isArray(result.media)) {
    const canResolveByMessage = Number.isSafeInteger(message.seq) && message.seq > 0;
    if (opts.foldHistoricalMedia === true && result.media.length > 0) {
      const refId = result.messageId || (canResolveByMessage ? String(message.seq) : '');
      const imgCount = result.media.filter((x) => {
        const k = String(x?.kind || x?.type || '').toLowerCase();
        return k === 'image' || k === 'sticker' || k === 'mface' || k === 'face' || !k;
      }).length;
      const label = imgCount === result.media.length
        ? `历史附图 ${imgCount} 张`
        : `历史媒体 ${result.media.length} 条（含图片 ${imgCount} 张）`;
      const keyArg = opts.chatKey ? `key="${opts.chatKey}", ` : '';
      delete result.media;
      result.hasMedia = true;
      result.mediaFolded = refId
        ? `${label}已折叠省流；如需重看细节可调 qq_get_message_images(${keyArg}messageId="${refId}")`
        : `${label}已折叠省流`;
    } else {
      result.media = compactMedia(result.media, canResolveByMessage);
    }
  }
  return result;
}

export function compactModelData(data, opts = {}) {
  if (Array.isArray(data)) return data.map((item) => compactModelData(item, opts));
  if (!isRecord(data)) return data;
  // 一次序列化只取一次 now：同一批消息的 ago 必须彼此可比（否则跨分钟边界会自相矛盾）。
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const inner = { now };
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    (key === 'messages' || key === 'newMessages') && Array.isArray(value)
      ? value.map((item) => compactModelMessage(item, inner))
      : compactModelData(value, inner)
  ]));
}

export function serializeModelData(data, opts = {}) {
  return JSON.stringify(compactModelData(data, opts));
}

/**
 * Normalize `messages` accepted by QQ send endpoints/tools.
 * Rejects malformed JSON-array strings (e.g. `["text"}]`) instead of forwarding
 * bracketed syntax errors as raw QQ messages.
 */
export function normalizeSendMessagesInput(rawMessages) {
  let value = rawMessages;
  const looksLikeJsonArray = (s) => /^\[\s*["'“]/.test(s)
    || (s.startsWith('[') && /["'”]\s*[}\]]+$/.test(s));
  const looksLikeQuotedList = (s) => /^"\s*\[/.test(s)
    || /"\s*,\s*"/.test(s)
    || (s.startsWith('"') && /["'”]\s*[}\]]+$/.test(s));
  for (let pass = 0; pass < 2 && typeof value === 'string'; pass += 1) {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        if (looksLikeJsonArray(trimmed)) {
          return {
            ok: false,
            error: 'messages 参数格式错误（看起来像未闭合或括号错位的 JSON 数组字符串，例如末尾写成了 }]）。请直接传入字符串数组 ["第一句", "第二句"] 或纯文本字符串后重试。'
          };
        }
        break;
      }
      if (Array.isArray(parsed)) {
        value = parsed.map(String);
        break;
      }
      if (looksLikeJsonArray(trimmed)) {
        return {
          ok: false,
          error: 'messages 参数格式错误（JSON 数组格式无效）。请直接传入字符串数组 ["第一句", "第二句"] 或纯文本字符串后重试。'
        };
      }
      break;
    } else if (trimmed.startsWith('"')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // 兼容模型漏写外层 []、直接传逗号分隔的 JSON 字符串列表："第一句", "第二句"
        let wrapped;
        try {
          wrapped = JSON.parse(`[${trimmed}]`);
        } catch {
          wrapped = undefined;
        }
        if (Array.isArray(wrapped) && wrapped.length > 0 && wrapped.every((x) => typeof x === 'string')) {
          value = wrapped;
          break;
        }
        if (looksLikeQuotedList(trimmed)) {
          return {
            ok: false,
            error: 'messages 参数格式错误（存在未闭合引号、缺少方括号或括号错位）。请直接传入字符串数组 ["第一句", "第二句"] 或不带外层引号的纯文本后重试。'
          };
        }
        break;
      }
      if (typeof parsed === 'string') {
        value = parsed;
        continue;
      }
      if (Array.isArray(parsed)) {
        value = parsed.map(String);
        break;
      }
      break;
    } else {
      break;
    }
  }
  const list = Array.isArray(value)
    ? value.map((m) => String(m ?? '').trim()).filter(Boolean)
    : (typeof value === 'string' ? [String(value).trim()].filter(Boolean) : []);
  if (Array.isArray(value)) {
    for (const item of list) {
      if (looksLikeJsonArray(item)) {
        try {
          JSON.parse(item);
        } catch {
          return {
            ok: false,
            error: 'messages 数组中包含未闭合或括号错位的 JSON 字符串。请直接把每句纯文本作为数组元素传入后重试。'
          };
        }
      }
    }
  }
  return { ok: true, isRawString: typeof value === 'string', messages: list };
}

/**
 * Split unread messages into `stale` (older background, only when at least one
 * fresh message exists) and `fresh` (active wave). Keeps oldest stale items first
 * within `maxUnread` so `readThroughSeq` stays continuous across the buffer.
 */
export function partitionUnreadForWake(unread, { staleCutoffMs, maxUnread = 30 } = {}) {
  const list = Array.isArray(unread) ? unread : [];
  const cap = Math.max(1, Number(maxUnread) || 30);
  if (!list.length || !Number.isFinite(staleCutoffMs)) {
    return { fresh: list.slice(0, cap), stale: [] };
  }
  const firstFreshIdx = list.findIndex((m) => m && !m.isSelf && Number(m.time) >= staleCutoffMs);
  if (firstFreshIdx <= 0) {
    return { fresh: list.slice(0, cap), stale: [] };
  }
  const stale = list.slice(0, Math.min(firstFreshIdx, cap));
  const fresh = list.slice(firstFreshIdx, firstFreshIdx + cap);
  return { fresh, stale };
}

/**
 * 历史多模态消息数组图片折叠（OpenAI / 兼容多轮消息格式）：
 * 保留最近 keepTurns 轮真实用户消息里的 image_url，更早的历史图折叠为文本指针。
 */
export function foldHistoricalImageParts(messages, { keepTurns = 0 } = {}) {
  if (!Array.isArray(messages) || !messages.length) return { messages: Array.isArray(messages) ? messages : [], foldedCount: 0, hasActiveImages: false };
  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i] && messages[i].role === 'user') userIndices.push(i);
  }
  const keepCount = Math.max(1, (Number(keepTurns) || 0) + 1);
  const cutoffIdx = userIndices.length > keepCount ? userIndices[userIndices.length - keepCount] : -1;

  let foldedCount = 0;
  let hasActiveImages = false;
  const out = messages.map((msg, idx) => {
    if (!msg || !Array.isArray(msg.content)) return msg;
    const isHistorical = idx < cutoffIdx;
    let imgInThis = 0;
    const newParts = [];
    for (const part of msg.content) {
      if (part && part.type === 'image_url') {
        if (isHistorical) {
          imgInThis += 1;
          foldedCount += 1;
        } else {
          hasActiveImages = true;
          newParts.push(part);
        }
      } else {
        newParts.push(part);
      }
    }
    if (imgInThis > 0) {
      const midHint = msg.messageId ? `，若需重看细节可调 qq_get_message_images(messageId="${msg.messageId}")` : '';
      newParts.push({ type: 'text', text: `（历史回合附图 ${imgInThis} 张已折叠省流${midHint}）` });
      return { ...msg, content: newParts };
    }
    return msg;
  });
  return { messages: out, foldedCount, hasActiveImages };
}

/**
 * S4 群聊席位目标推断：为单条群消息推断 `[发言人 → 目标]`（你 / 主人 / 某群友 / 全体 / 公域）。
 */
export function inferGroupTarget(msg, prevMsgs = [], { selfUserId = '', selfDisplayName = '', ownerQQ = '', ownerLabel = '主人' } = {}) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.isSelf) {
    const raw = String(msg.plain || msg.text || '');
    const atM = raw.match(/(?<![A-Za-z0-9._+-])@([^\s@]{1,24})/);
    return atM ? atM[1] : '公域';
  }
  if (msg.atSelf === true || msg.quoteTargetIsSelf === true) return '你';
  const raw = String(msg.plain || msg.text || '');
  if (selfDisplayName && raw.includes(`@${selfDisplayName}`)) return '你';
  if (/(?<![A-Za-z0-9._+-])@(?:全体成员|all)\b/i.test(raw)) return '全体';
  const quoteM = raw.match(/^\[引用\s+([^:\]：]{1,24})/);
  if (quoteM) {
    const qTarget = quoteM[1].trim();
    if (selfDisplayName && qTarget.includes(selfDisplayName)) return '你';
    if (ownerQQ && qTarget === String(ownerQQ)) return ownerLabel;
    return qTarget;
  }
  const atM = raw.match(/(?<![A-Za-z0-9._+-])@([^\s@]{1,24})/);
  if (atM) {
    const t = atM[1].trim();
    if (selfUserId && t === String(selfUserId)) return '你';
    if (ownerQQ && t === String(ownerQQ)) return ownerLabel;
    return t;
  }
  const curTime = Number(msg.time || 0);
  if (Array.isArray(prevMsgs) && prevMsgs.length > 0 && curTime > 0) {
    const prev = prevMsgs[prevMsgs.length - 1];
    if (prev && Number(prev.time || 0) > 0 && (curTime - Number(prev.time)) <= 45_000) {
      if (prev.isSelf) return '你';
      if (String(prev.userId || '') !== String(msg.userId || '')) {
        return prev.isOwner ? ownerLabel : String(prev.sender || '群友').slice(0, 18);
      }
    }
  }
  return '公域';
}

export function annotateGroupTargets(rawTimeline = [], compactedList = [], ctx = {}) {
  if (!Array.isArray(compactedList) || !compactedList.length) return '';
  const bySeq = new Map();
  const byMid = new Map();
  for (let i = 0; i < rawTimeline.length; i += 1) {
    const m = rawTimeline[i];
    if (!m) continue;
    if (Number.isSafeInteger(m.seq)) bySeq.set(m.seq, i);
    if (m.messageId) byMid.set(String(m.messageId), i);
  }
  const pairs = [];
  for (const item of compactedList) {
    if (!item || typeof item !== 'object') continue;
    let idx = -1;
    if (Number.isSafeInteger(item.seq) && bySeq.has(item.seq)) idx = bySeq.get(item.seq);
    else if (item.messageId && byMid.has(String(item.messageId))) idx = byMid.get(String(item.messageId));
    const rawMsg = idx >= 0 ? rawTimeline[idx] : item;
    const prevSlice = idx > 0 ? rawTimeline.slice(Math.max(0, idx - 3), idx) : [];
    const target = inferGroupTarget(rawMsg, prevSlice, ctx);
    if (target) {
      item.to = target;
      const who = rawMsg?.isSelf ? '你' : (rawMsg?.isOwner ? (ctx.ownerLabel || '主人') : String(rawMsg?.sender || item.sender || '群友').slice(0, 14));
      pairs.push(`${who}→${target}`);
    }
  }
  return pairs.length ? `席位指向：${pairs.slice(-5).join('；')}` : '';
}

// src/memory/distill-prompt.js
// 记忆提炼提示词（2026-11-11 抽离）。
//
// baseline：2026-11-10 的「事件/关系/名场面」提炼，保留给对照与回退。
// atomic：先抽原子事实（基本信息/偏好/边界/约定/计划/假设/转述/变化/第三方/相似事件），
//         再抽事件。基准测试里大量失分是「事实根本没入库」，不是检索不到；这一版
//         把「以后可能被问到的事实」显式写进提示词，同时用 status 标清计划/假设/转述，
//         避免把没发生的事写成已发生。

import { isNamingRestatement } from './index.js';
import { formatLocalDate, formatLocalDateTime } from './distill.js';
import { extractBalancedJsonArray } from '../style-learner.js';
import { verifyScribeEntry } from '../mind/scribe-guard.js';

const STATUS_PREFIX = {
  planned: '【计划】',
  hypothetical: '【假设】',
  reported: '【转述】',
  fictional: '【故事】',
  unknown: '【不确定】',
};

function convoLines(chunk, userLabel) {
  return chunk
    .map((m) => {
      const stamp = formatLocalDateTime(m.time);
      const who = m.role === 'user' ? userLabel : '我';
      return stamp ? `[${stamp}] ${who}: ${m.text}` : `${who}: ${m.text}`;
    })
    .join('\n')
    .slice(-6000);
}

export function buildDistillPrompt(chunk, { userLabel = '群友/主人', variant = 'baseline', today = '' } = {}) {
  const convo = convoLines(chunk, userLabel);
  if (variant === 'atomic') {
    return [
      '你是当前对话中的聊天机器人助手。下面是你亲历的一段对话（每条前缀含 [YYYY-MM-DD HH:mm]）。请把它整理成以后聊天时真的会用到的长期记忆。',
      '输出 0~8 条，每条 30~150 字，事实必须来自对话本身。',
      today ? `本段对话最后一条消息的日期是 ${today}；若对话里出现了「昨天/今天/上周三」，请按**说出那句话那一行的日期**换算成绝对日期。` : '',
      '',
      '【先抽原子事实】以下类型只要出现就抽，一条只写一件事，保留具体条件、物件、数字与细节（不要为了缩写把前提条件或「除非/只要」漏掉）：',
      '- 用户的基本信息：姓名、年龄、职业、住址、家人、作息、健康、习惯',
      '- 我自己的约定与习惯：我自己主动说过的做法、承诺、看法或习惯也要记录，主语写「我」',
      '- 偏好与边界：喜欢/不喜欢什么，什么条件下可以/不可以，期限到什么时候',
      '- 约定和欠账：谁答应谁什么、什么时候、还了没有',
      '- 计划、假设、转述、梦、共同编的故事：必须标清 status，不要写成已经发生；引号里的原话（如「昨天…」）保留原文，不要改写里面的相对词',
      '- 真实变化、改口、纠错：务必抽成重要事实（importance >= 4），写清「原来……，后来改成……」；若两边说法矛盾或未证实，把两版说法一起写清（status 标 unknown），不要自己二选一删掉另一半',
      '- 第三方的事与归属准确：谁说的话、是谁的事，主语必须严格对齐原话；提到第三方人名（如朋友、同事、亲戚）时不要把说话人自己的事安到第三方头上，反之亦然',
      '- 相似事件：写清人名、地点、时间、物件，避免和另一件事混在一起',
      '- 时间：把叙述里的「昨天/上周三」按所在消息日期换成绝对日期；算不准就保留原话（如「周五说前天寄出」），不要编日期。',
      '',
      '【再抽事件】谁做了什么、发生了什么、关系怎样、有什么名场面（含具体结果如零票、具体物件、具体数字）。',
      '',
      '【硬要求】',
      '- 每条至少两样具体信息：人、事、物、地点、数字、日期。',
      '- 不要写心情、氛围、场景；不要写系统/流程/配置/提示词/会话/token/模型。',
      '- 不要写「机器人没接话/安静潜水/插不上话/旁观」这类旁观描述；这不是值得记的事。',
      '- 群聊里只记与主人、我自己或长期关系/约定有关的事；群友之间的一次性闲聊（抽卡、复刻、防卫战、看号）不要记。',
      '- 同一件事只写一条；没有值得记的就输出 []，不要硬凑。',
      '- 不知道的不要补；用户没说的事不要编。',
      '- 用户的基本信息（姓名/年龄/职业/住址/家人/健康/作息）、明确边界、重要承诺和欠账，以及「真实改口/纠错」，importance 至少 4；普通琐事 1~2。',
      '- 称呼规则不用记（系统配置固定）。',
      '',
      '输出 JSON 数组：',
      '[{"kind":"fact|event|gist|gem","text":"记忆正文","quote":"原文中≥4字的逐字原话依据","importance":1,"status":"current|planned|hypothetical|reported|fictional|unknown","date":"YYYY-MM-DD(可选，事件所在消息日期)","targetUser":"QQ号或昵称","supersedes":"仅当铁板钉钉替代/取消/完成某旧状态或旧计划时简写旧状态，否则留空"}]',
      'kind：fact=原子事实 | event=发生了什么事 | gist=对某人/某关系的认识 | gem=金句或名场面。',
      'quote：务必从下面对话记录中逐字抄出最关键的一句短原话（≥4字），作为事实依据。',
      'importance：1(普通琐事) 到 5(重大承诺/重要生日/深刻羁绊/关键人际事实/核心纠错)。',
      'status：current=已发生/当前有效 | planned=计划 | hypothetical=假设 | reported=转述 | fictional=故事/梦 | unknown=不确定或存在矛盾。',
      'supersedes（可选，95% 情况留空 ""）：仅当本条明确推翻、取消、改口或完成了此前的某个具体状态/计划/进度（例如"原计划周末去A"、"之前七点下班"）时填写；普通历史经历、两顿不同的饭、玩笑立flag或临时不想做某事，一律留空。',
      '',
      '对话记录：',
      convo,
    ].filter(Boolean).join('\n');
  }
  return [
    '你是当前对话中的 QQ 聊天机器人。下面是你亲历的一段对话。请提炼出 **值得长期记住的事**，',
    '写成 0~6 条第一人称记忆，每条 30~80 字，语气温和真诚，但事实必须来自对话本身：',
    '谁说了什么名场面、发生过什么事件、谁和谁关系如何、有什么新梗。',
    '',
    '【必须具体】每条至少要有两样具体信息：人（昵称/身份）、事（做了什么、答应了什么）、物（地点/东西/数字/时间）。',
    '只写心情、氛围、场景的条目不要输出——例如「我看完就划走」「安静地待着」「守在鱼缸前」这类没有事件的不算记忆。',
    '不要写系统或流程内容（已读、唤醒、配置、提示词、会话、token、模型），那不是生活。',
    '同一件事只写一条，不要换个说法重复；没有值得记的就输出 []，不要硬凑。',
    '',
    '【不要记「谁叫什么」这类称呼信息】（2026-11-04 定案）：',
    '群里谁该被怎么称呼，由系统配置固定（对核心搭档：私聊叫主人、群里按配置的昵称/ownerAliases 称呼；其他群友的外号另有对照表）。',
    '所以「X 就是 Y」「他外号叫某某」「我该怎么称呼他」这类内容一律不要输出；',
    '顺便提到外号可以，但一条记忆的主干必须是事件、性格观察或关系，而不是称呼规矩。',
    '',
    '输出 JSON 数组：[{"kind":"event|gist|gem","text":"记忆正文","importance":1,"targetUser":"QQ号或昵称"}]',
    'kind 含义：event=发生了什么事 | gist=对某人/某关系的认识 | gem=金句或名场面。',
    'importance 含义：1(普通琐事) 到 5(重大承诺/重要生日/深刻羁绊/关键人际事实)。',
    'targetUser 含义：这件记忆主要跟哪个群友或哪个人相关（可填其QQ号或昵称，若无具体指向留空）。',
    '',
    '对话记录：',
    convo,
  ].join('\n');
}

export function verifyQuoteInSource(quote, sourceText) {
  const q = String(quote || '').trim();
  const src = String(sourceText || '');
  if (q.length < 4 || !src) return false;
  if (src.includes(q)) return true;
  const compactQ = q.replace(/[\s，。！？、,.!?~～"“”'‘’（）()]+/g, '');
  const compactSrc = src.replace(/[\s，。！？、,.!?~～"“”'‘’（）()]+/g, '');
  return compactQ.length >= 4 && compactSrc.includes(compactQ);
}

/** 清理单句原始对话，剥离 CQ 码并压平空白，供原话上下文切片存储。 */
function cleanRawTurnText(text, maxLen = 88) {
  const s = String(text || '')
    .replace(/\[CQ:[^\]]+\]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

/**
 * 从提炼分段 chunk 中定位 quote（或高重合句）所在轮次，截取前后共 2~3 句原始对话，
 * 存入 sourceRefs.rawContext，供深度召回时无损展开细节（零额外模型调用）。
 */
export function extractRawContextAroundQuote(chunk, quote = '', fallbackText = '', { maxChars = 240 } = {}) {
  if (!Array.isArray(chunk) || !chunk.length) return '';
  const q = String(quote || '').trim();
  let anchorIdx = -1;
  if (q.length >= 4) {
    for (let i = 0; i < chunk.length; i += 1) {
      if (verifyQuoteInSource(q, chunk[i]?.text)) {
        anchorIdx = i;
        break;
      }
    }
  }
  if (anchorIdx < 0 && fallbackText) {
    const cleanFb = String(fallbackText).replace(/\s+/g, '');
    const fbGrams = new Set();
    for (let i = 0; i <= cleanFb.length - 2; i += 1) fbGrams.add(cleanFb.slice(i, i + 2));
    if (fbGrams.size >= 4) {
      let bestHits = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        const s = cleanRawTurnText(chunk[i]?.text, 160).replace(/\s+/g, '');
        if (s.length < 4) continue;
        let hits = 0;
        for (let j = 0; j <= s.length - 2; j += 1) {
          if (fbGrams.has(s.slice(j, j + 2))) hits += 1;
        }
        if (hits >= 3 && hits > bestHits) {
          bestHits = hits;
          anchorIdx = i;
        }
      }
    }
  }
  if (anchorIdx < 0) return '';
  const start = Math.max(0, anchorIdx - 1);
  const end = Math.min(chunk.length, anchorIdx + 2);
  const parts = [];
  let used = 0;
  for (let i = start; i < end; i += 1) {
    const m = chunk[i];
    const line = cleanRawTurnText(m?.text, 88);
    if (!line) continue;
    const who = m?.role === 'user' ? '对方' : '我';
    const piece = `${who}: ${line}`;
    if (parts.length && used + piece.length + 3 > maxChars) break;
    parts.push(piece);
    used += piece.length + 3;
  }
  const joined = parts.join(' / ');
  return joined.length > maxChars ? joined.slice(0, maxChars - 1) + '…' : joined;
}

const SUPERSEDE_JOKE_RE = /开玩笑|立个?flag|立flag|骗你的|随便说说|口嗨|吹牛|再也不熬夜|再也不吃|梦里/i;

export function parseDistillEntries(text, {
  key,
  source,
  createdAt,
  ownerQQ = '',
  ownerAliases = [],
  variant = 'baseline',
  maxEntries = 8,
  chunk = null,
} = {}) {
  const arr = extractBalancedJsonArray(text);
  if (!Array.isArray(arr)) return null;
  const sourceTranscript = Array.isArray(chunk)
    ? chunk.map((c) => String(c?.text || '')).join('\n')
    : '';
  return arr
    .filter((x) => x && typeof x.text === 'string' && x.text.trim().length >= 8)
    // 兜底闸门（2026-11-04）：模型偶尔还是会吐纯称呼复述，这里按同一口径直接丢掉。
    .filter((x) => !isNamingRestatement(x.text))
    // 2026-11-14：群聊里「哈基米没接话/安静潜水」这类旁观描述不是记忆，丢掉。
    .filter((x) => !/没接话|安静潜水|插不上话|旁观|潜水了/.test(x.text))
    .slice(0, maxEntries)
    .map((x) => {
      const kind = ['fact', 'event', 'gist', 'gem'].includes(x.kind) ? x.kind : 'event';
      const status = String(x.status || 'current').toLowerCase();
      const prefix = variant === 'atomic' ? (STATUS_PREFIX[status] || '') : '';
      const body = String(x.text).trim().slice(0, 300);
      const textOut = prefix && !body.startsWith('【') ? prefix + body : body;
      const tu = x.targetUser ? String(x.targetUser).trim().slice(0, 32) : null;
      let targetUser = null;
      if (tu) {
        // 主人身份归一：主人/群昵称/别名等称呼一律落到主人 QQ 号，防止人物档案分裂
        if (tu === String(ownerQQ ?? '') || ownerAliases.includes(tu) || tu === '主人') targetUser = String(ownerQQ ?? '');
        else targetUser = tu;
      }
      let entryCreatedAt = createdAt;
      if (typeof x.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.date.trim())) {
        const dStr = x.date.trim();
        const baseDay = formatLocalDate(createdAt);
        // 同日保留原消息真实时分秒（避免整天全部压成 12:00:00 丢失早晚先后），跨日且不晚于会话最后时间才定位到该日中午
        if (dStr !== baseDay) {
          const parsed = new Date(`${dStr}T12:00:00`).getTime();
          if (Number.isFinite(parsed) && parsed > 0 && (!createdAt || parsed <= createdAt + 12 * 3600_000)) {
            entryCreatedAt = parsed;
          }
        }
      }
      const rawQuote = typeof x.quote === 'string' ? x.quote.trim().slice(0, 200) : '';
      const scribeVerdict = (sourceTranscript && rawQuote.length >= 4)
        ? verifyScribeEntry({ text: textOut, quote: rawQuote, transcript: sourceTranscript })
        : { ok: true, quoteVerified: rawQuote.length >= 4 && (!sourceTranscript || verifyQuoteInSource(rawQuote, sourceTranscript)) };
      if (!scribeVerdict.ok && (scribeVerdict.reason === 'negation_flip' || scribeVerdict.reason === 'hypothetical_flip')) {
        return null;
      }
      const quoteVerified = Boolean(scribeVerdict.quoteVerified);
      const quote = quoteVerified ? rawQuote : '';
      const rawContext = extractRawContextAroundQuote(chunk, quote || rawQuote, textOut, { maxChars: 240 });
      const rawSupersedes = typeof x.supersedes === 'string' ? x.supersedes.trim().slice(0, 80) : '';
      // 锁 1 & 锁 3：仅 current 有效事实/状态允许携带 supersedes，故事/假设/不确定/玩笑立 flag 一律拒绝
      const supersedes = (
        rawSupersedes.length >= 3
        && status === 'current'
        && kind !== 'gem'
        && !/^【(?:故事|假设|转述|不确定)】/.test(textOut)
        && !SUPERSEDE_JOKE_RE.test(textOut)
        && !SUPERSEDE_JOKE_RE.test(rawSupersedes)
      ) ? rawSupersedes : null;
      const sourceRefs = {
        quoteVerified,
        msgs: Array.isArray(chunk) ? chunk.length : 0,
        at: entryCreatedAt,
        ...(rawContext ? { rawContext } : {}),
        ...(supersedes ? { supersedes } : {}),
      };
      return {
        key,
        kind,
        text: textOut.slice(0, 300),
        quote: quote || null,
        sourceRefs,
        supersedes,
        source,
        importance: Math.max(1, Math.min(5, Number(x.importance) || (kind === 'gist' ? 3 : kind === 'fact' ? 2 : 1))),
        targetUser,
        createdAt: entryCreatedAt,
      };
    })
    .filter(Boolean);
}

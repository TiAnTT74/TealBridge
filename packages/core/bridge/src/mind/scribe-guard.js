// src/mind/scribe-guard.js
// 旁路原句凭证围栏 + U3 事项非强制对照：
//   - 在记忆/日记提炼落盘前强制核验 >=4 字原句支撑，拦截否定反转与假设/取消伪事实
//   - U3 非强制对照：在待办提醒下补充近期相近原话参考（群聊下支持 ownerOnly 隔离），绝不擅自销账

const NEGATION_FLIP_RE = /(?:不是|并非|没打算|算了|取消|不去了|不买了|不喜欢|不爱|没去|没买|没吃|没有|假的|开玩笑|瞎说|反话|才怪|并不)/;
const BODY_HAS_NEGATION_RE = /(?:不是|并非|没打算|算了|取消|不去|不买|不喜欢|不爱|没去|没买|没吃|没有|没|未|不|别|假|开玩笑|反话)/;
const HYPOTHETICAL_FLIP_RE = /(?:如果|假如|要是|打算|原定|计划|准备去|未成行|改期|不确定|说不定)/;
const HYPOTHETICAL_TURNABOUT_RE = /(?:本来|原定|原本|打算).*(?:但|但是|不过|结果|后来|临时).*(?:去了|买了|吃了|做了|看了|完成了)/;
const NON_FACT_PREFIX_RE = /^【(?:计划|假设|故事|转述|不确定)】/;

const COMMITMENT_FULFILLED_RE = /(?<!没|未|还没|尚未|别|不|不要|不是|并非|没来得及|忘了)(?:刚吃了|吃了|吃过了|吃过.{0,4}了|喝过了|喝完了|喝完.{0,4}了|买好了|买完了|搞定了|做完了|寄出了|寄走了|寄出去了|到家了|下班了|交了|办完了|已经完成|已搞定|写完了|发过去了|看完了|睡醒了|洗完了|取到了|拿到了)/;
const COMMITMENT_QUERY_OR_FUTURE_RE = /[?？]|吗$|呢$|没$|准备|打算|等会|待会|一会|明天|明天再|还没|没来得及/;
const COMMITMENT_UNRESOLVED_FORGOT_RE = /(?:忘了|忘记)(?!.*(?:现在|刚才|刚刚|已经|终于).*(?:完了|好了|定了|吃了|喝了|交了|寄了|拿到了|取到了))/;

function compact(s) {
  return String(s || '').replace(/[\s，。！？、,.!?~～"“”'‘’（）()]+/g, '').toLowerCase();
}

function compactKeepLines(s) {
  return String(s || '')
    .split(/\r?\n/)
    .map((line) => compact(line))
    .join('\n');
}

export function verifyScribeEntry({ text = '', quote = '', transcript = '' } = {}) {
  const body = String(text || '').trim();
  const src = String(transcript || '');
  if (!body || body.length < 4) return { ok: false, reason: 'empty' };
  if (!src) return { ok: true, quoteVerified: false };

  const q = String(quote || '').trim();
  const compLines = compactKeepLines(src);
  const compSrc = compLines.replace(/\n+/g, '');

  const checkSpanNegation = (span) => {
    const lineIdx = compLines.indexOf(span);
    if (lineIdx >= 0) {
      const lineStart = compLines.lastIndexOf('\n', lineIdx) + 1;
      const nlAfter = compLines.indexOf('\n', lineIdx + span.length);
      const lineEnd = nlAfter >= 0 ? nlAfter : compLines.length;
      const localCtx = compLines.slice(Math.max(lineStart, lineIdx - 10), Math.min(lineEnd, lineIdx + span.length + 10));
      return NEGATION_FLIP_RE.test(localCtx) && !BODY_HAS_NEGATION_RE.test(body);
    }
    const idx = compSrc.indexOf(span);
    if (idx < 0) return false;
    const localCtx = compSrc.slice(Math.max(0, idx - 10), idx + span.length + 10);
    return NEGATION_FLIP_RE.test(localCtx) && !BODY_HAS_NEGATION_RE.test(body);
  };

  if (q.length >= 4) {
    const compQ = compact(q);
    if (compQ.length < 4 || !compSrc.includes(compQ)) {
      return { ok: false, reason: 'quote_mismatch' };
    }
    if ((NEGATION_FLIP_RE.test(q) && !BODY_HAS_NEGATION_RE.test(body)) || checkSpanNegation(compQ)) {
      return { ok: false, reason: 'negation_flip' };
    }
    if (
      HYPOTHETICAL_FLIP_RE.test(q)
      && !HYPOTHETICAL_TURNABOUT_RE.test(q)
      && !HYPOTHETICAL_FLIP_RE.test(body)
      && !NON_FACT_PREFIX_RE.test(body)
    ) {
      return { ok: false, reason: 'hypothetical_flip' };
    }
    return { ok: true, quoteVerified: true };
  }

  const compBody = compact(body);
  if (compBody.length >= 4) {
    let matchedWindow = null;
    for (let i = 0; i <= compBody.length - 4; i += 2) {
      const slice = compBody.slice(i, i + 4);
      if (compSrc.includes(slice)) { matchedWindow = slice; break; }
    }
    if (!matchedWindow) {
      return { ok: false, reason: 'no_transcript_overlap' };
    }
    if (checkSpanNegation(matchedWindow)) {
      return { ok: false, reason: 'negation_flip' };
    }
  }
  return { ok: true, quoteVerified: false };
}

export function replyMentionsIntent(replyText, intentText) {
  const rep = compact(replyText);
  const coreIntent = compact(intentText).replace(/提醒|记得|别忘了|帮我|一下|主人|老哥/g, '');
  const intent = coreIntent.length >= 2 ? coreIntent : compact(intentText);
  if (!rep || intent.length < 2) return false;
  if (rep.includes(intent)) return true;
  let bigramHits = 0;
  for (let i = 0; i <= intent.length - 2; i += 1) {
    if (rep.includes(intent.slice(i, i + 2))) bigramHits += 1;
  }
  if (bigramHits >= Math.max(1, Math.min(2, Math.floor(intent.length / 4)))) return true;
  const uniqueChars = [...new Set([...intent])];
  const charHits = uniqueChars.filter((ch) => rep.includes(ch)).length;
  return uniqueChars.length >= 2 && (charHits / uniqueChars.length) >= 0.75;
}

export function buildCommitmentMirrorHint(intentText, recentMessages = [], now = Date.now(), opts = {}) {
  const ownerOnly = Boolean(opts?.ownerOnly);
  const coreIntent = compact(intentText).replace(/提醒|记得|别忘了|帮我|一下|主人|老哥|今天|晚上|明天|去/g, '');
  if (coreIntent.length < 2 || !Array.isArray(recentMessages) || !recentMessages.length) return '';

  const intentBigrams = new Set();
  for (let i = 0; i <= coreIntent.length - 2; i += 1) intentBigrams.add(coreIntent.slice(i, i + 2));

  const cutoff = now - 12 * 3600_000;
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const m = recentMessages[i];
    if (!m || m.isSelf) continue;
    if (ownerOnly && !m.isOwner) continue;
    const t = Number(m.time || 0);
    if (t > 0 && t < cutoff) continue;
    const raw = String(m.plain || m.text || '').trim();
    if (!raw || raw.length < 3 || COMMITMENT_QUERY_OR_FUTURE_RE.test(raw) || COMMITMENT_UNRESOLVED_FORGOT_RE.test(raw)) continue;

    const clauses = raw.split(/[，,。！？!?;；\n]+/).map((s) => s.trim()).filter(Boolean);
    let matchedClause = '';
    for (const clause of clauses) {
      if (!COMMITMENT_FULFILLED_RE.test(clause)) continue;
      const compClause = compact(clause);
      let hits = 0;
      for (const bg of intentBigrams) {
        if (compClause.includes(bg)) hits += 1;
      }
      const minHits = intentBigrams.size <= 2 ? 1 : 2;
      if (hits >= minHits) {
        matchedClause = clause;
        break;
      }
      const uniq = [...new Set([...coreIntent])];
      const charHits = uniq.filter((ch) => compClause.includes(ch)).length;
      if (uniq.length >= 2 && (charHits / uniq.length) >= 0.75) {
        matchedClause = clause;
        break;
      }
    }
    if (matchedClause) {
      const mins = t > 0 ? Math.max(1, Math.round((now - t) / 60000)) : 0;
      const ago = mins >= 60 ? `${Math.round(mins / 60)}小时前` : (mins > 0 ? `${mins}分钟前` : '刚才');
      const excerpt = raw.replace(/\s+/g, ' ').slice(0, 48);
      return `〖相近原话对照，未确认是否同一件事：对方${ago}提过「${excerpt}」，请自行判断还要不要提醒〗`;
    }
  }
  return '';
}

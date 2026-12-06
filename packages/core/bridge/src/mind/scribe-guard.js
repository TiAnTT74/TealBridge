// src/mind/scribe-guard.js
// B7（补充哈基米缺失的旁路校验）：
//   在日记提取（ownerFacts）、随笔、待办核销前强制执行原句核验：
//   - 要求 ≥4 字原句匹配或关键词支撑
//   - 拦截“不是/没/取消/算了/假的/开玩笑”等否定反转句被误提取成既成事实

const NEGATION_FLIP_RE = /(?:不是|并非|没打算|算了|取消|不去了|不买了|假的|开玩笑|瞎说|反话|才怪|并不)/;

function compact(s) {
  return String(s || '').replace(/[\s，。！？、,.!?~～"“”'‘’（）()]+/g, '').toLowerCase();
}

/** 验证待落盘事实/日记条目是否在原始对话中拥有 ≥4 字真实原话依据，且未撞上明显否定反转。 */
export function verifyScribeEntry({ text = '', quote = '', transcript = '' } = {}) {
  const body = String(text || '').trim();
  const src = String(transcript || '');
  if (!body || body.length < 4) return { ok: false, reason: 'empty' };
  if (!src) return { ok: true, quoteVerified: false };

  const q = String(quote || '').trim();
  const compSrc = compact(src);

  const checkSpanNegation = (span) => {
    const idx = compSrc.indexOf(span);
    if (idx < 0) return false;
    const localCtx = compSrc.slice(Math.max(0, idx - 10), idx + span.length + 10);
    return NEGATION_FLIP_RE.test(localCtx) && !NEGATION_FLIP_RE.test(body);
  };

  if (q.length >= 4) {
    const compQ = compact(q);
    if (!compSrc.includes(compQ)) {
      return { ok: false, reason: 'quote_mismatch' };
    }
    if ((NEGATION_FLIP_RE.test(q) && !NEGATION_FLIP_RE.test(body)) || checkSpanNegation(compQ)) {
      return { ok: false, reason: 'negation_flip' };
    }
    return { ok: true, quoteVerified: true };
  }

  // 无显式 quote 时，要求正文抽出的连续 4 字实词窗口至少命中 1 处且原句上下文不带相反否定词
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

/** 从一段待办文本中抽出核销实词，核验回复正文里是否真的提到了它（支持中文动宾插字表述如「喝水吃药」→「喝口温水把药吃了」）。 */
export function replyMentionsIntent(replyText, intentText) {
  const rep = compact(replyText);
  const coreIntent = compact(intentText).replace(/提醒|记得|别忘了|帮我|一下|主人/g, '');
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

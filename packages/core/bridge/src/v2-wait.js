// 二代仿真等消息（qq_wait_for_messages）与 S1 话轮转换点（TRP）完句概率估计

const UNFINISHED_TAIL_RE = /(?:[,，、:：;；\-—~～…\.]{1,3}|然后|但是|不过|而且|所以|就是|比如|其实|话说|对了|另外|还有|并且|或者|顺便|感觉|好像|准备|打算|本来|本来想|先说|等下|等会儿|等等)$/;
const FINISHED_TAIL_RE = /[。！？!?~～]+$/;
const LEAD_IN_RE = /^(?:对了|话说|问个事|跟你说|给你看|等下|等等|卧槽|哎|诶|欸|救命|大事不好|你看|看这个|听我说|我刚|刚刚|刚才)[，,、\s…\.]{0,2}$/;
const BARE_VOCATIVE_RE = /^(?:@[^\s@]{1,20}|喂+|哎+|诶+|欸+|哈喽|你好|在吗|老哥|主人|大佬|兄弟|姐妹|宝)[，,、\s~～!！]*$/;
const PHATIC_DONE_RE = /^(?:哈哈+|草+|乐+|典+|牛+|6+|嗯+|哦+|好+|行+|ok+|好的|收到|晚安|早安|拜拜|886|\?+|？+|！+)$/i;

function hasUnclosedDelimiter(s) {
  const cleaned = String(s || '').replace(/[:;=8][-~]?[()（）]/g, '');
  const pairs = [['“', '”'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['《', '》']];
  for (const [open, close] of pairs) {
    let depth = 0;
    for (const ch of cleaned) {
      if (ch === open) depth += 1;
      else if (ch === close && depth > 0) depth -= 1;
    }
    if (depth > 0) return true;
  }
  return false;
}

export function estimateTrpCompletion(text) {
  const s = String(text ?? '').trim();
  if (!s) return { pTrp: 0.9, unfinished: false, reason: 'empty' };
  if (PHATIC_DONE_RE.test(s)) return { pTrp: 0.92, unfinished: false, reason: 'phatic' };
  if (/[？?]$/.test(s)) return { pTrp: 0.94, unfinished: false, reason: 'question' };
  if (FINISHED_TAIL_RE.test(s)) return { pTrp: 0.85, unfinished: false, reason: 'terminal_punct' };
  if (LEAD_IN_RE.test(s) && s.length <= 16) return { pTrp: 0.14, unfinished: true, reason: 'lead_in' };
  if (hasUnclosedDelimiter(s)) return { pTrp: 0.18, unfinished: true, reason: 'unclosed_delim' };
  if (UNFINISHED_TAIL_RE.test(s)) return { pTrp: 0.24, unfinished: true, reason: 'hanging_tail' };
  if (BARE_VOCATIVE_RE.test(s)) {
    return { pTrp: 0.34, unfinished: true, reason: 'short_or_vocative' };
  }
  return { pTrp: 0.78, unfinished: false, reason: 'normal' };
}

export function looksLikeUnfinished(text) {
  return estimateTrpCompletion(text).unfinished;
}

export function computeWaitNextStep({
  waitedMs,
  maxMs,
  minQuietAfterNewMs,
  pollMs,
  lastNewAt,
  now,
  lastText = '',
  sawNew = false
}) {
  const remaining = maxMs - waitedMs;
  if (remaining <= 0) return { action: 'done', reason: sawNew ? 'max_with_new' : 'timeout' };
  if (!sawNew) {
    return { action: 'sleep', ms: Math.min(pollMs, remaining) };
  }
  const sinceNew = now - lastNewAt;
  const trp = estimateTrpCompletion(lastText);
  const needQuiet = trp.unfinished
    ? Math.max(minQuietAfterNewMs, Math.round(minQuietAfterNewMs * (trp.pTrp < 0.2 ? 1.85 : 1.5)))
    : minQuietAfterNewMs;
  if (sinceNew >= needQuiet) return { action: 'done', reason: 'quiet_after_new' };
  const waitMore = Math.min(needQuiet - sinceNew, remaining);
  return { action: 'sleep', ms: Math.min(pollMs, Math.max(100, waitMore)) };
}

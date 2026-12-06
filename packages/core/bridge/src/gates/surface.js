// src/gates/surface.js
// 出站文本卫生清洗 (防心声、内心OS外溢)

const INNER_VOICE_LINE = /^(?:[（(]\s*)?(?:心声|内心|内心OS|内心戏|心里话|给自己的话)\s*[：:]/;
const INNER_PAREN_LINE = /^[（(]\s*(?:内心|心里|心想|想)\s*[：:][\s\S]*[）)]$/;
const MODEL_NOTE_LINE = /^(?:本轮应当|指令[:：]|口径[:：])\S{0,20}$/;
const CJK_RE = /[\u4e00-\u9fff]/;

/** 括号动作白名单：短、纯动作/语气，保留神态（如“（尾巴一甩）”） */
export function isActionParen(line) {
  const s = String(line || '').trim();
  const m = /^[（(]([^）)]{1,14})[）)]$/.exec(s);
  if (!m) return false;
  if (/^(?:内心|心里|心想|想|心声|备注)/.test(m[1])) return false;
  if (/^(?:其实|我是|我有点|我也|我不|我该|是不是|要不要|算了)/.test(m[1])) return false;
  return true;
}

/** 像不像 JSON / 代码 / 占位残留 */
export function looksDirtyLine(line, text0 = '') {
  const s = String(line || '').trim();
  if (!s) return true;
  if (/^```/.test(s)) return true;                        // 代码围栏
  if (/^[\[{].*[\]\}][,;]?$/.test(s) && /[":]/.test(s)) return true; // 整行 JSON
  if (/"[^"]{1,20}"\s*:\s*/.test(s) && /[{}]/.test(s)) return true; // JSON 键值
  if (/\[CQ:[^\]]*\]/.test(s)) return true;                // CQ 码
  if (/^\s*@[\w\u4e00-\u9fff]+\s*$/.test(s)) return true;  // 只有 @某人
  if (!CJK_RE.test(s) && (s.match(/[A-Za-z]/g) || []).length >= 10) {
    if (/^https?:\/\//i.test(s)) return false;              // 链接保留
    if (!CJK_RE.test(String(text0 || ''))) return false;    // 整条消息全英文时不误杀
    return true;
  }
  return false;
}

/** 剥离心声与脏格式：返回 { text, dropped, keptActions } */
export function stripOutbound(text) {
  const raw = String(text || '');
  const out = [];
  const dropped = [];
  let keptActions = 0;
  const INLINE_INNER = /[（(]\s*(?:内心|心里|心想|想|心声)\s*[：:][^）)]*[）)]/g;
  for (const rawLine of raw.split('\n')) {
    let s = String(rawLine).replace(INLINE_INNER, '').trim();
    if (!s) { if (rawLine.trim()) dropped.push(rawLine.trim()); continue; }
    if (INNER_VOICE_LINE.test(s) || INNER_PAREN_LINE.test(s)) { dropped.push(s); continue; }
    if (isActionParen(s)) { out.push(s); keptActions += 1; continue; }
    if (/^[（(][^）)]{2,24}[）)]$/.test(s)) { dropped.push(s); continue; }
    if (MODEL_NOTE_LINE.test(s) && CJK_RE.test(s.replace(/[，。！？、…—]/g, ''))) {
      if (s.length <= 30) { dropped.push(s); continue; }
    }
    if (looksDirtyLine(s, raw)) { dropped.push(s); continue; }
    out.push(s);
  }
  return { text: out.join('\n').trim(), dropped, keptActions };
}

/** 句尾多余标点与纯标记清洗 */
export function tidyOutbound(text) {
  const MARK = /^[（(]\s*(现在|片刻后|稍后|过了一会儿|沉默|沉默片刻|顿了顿)\s*[）)]\s*/;
  const ACTION_ONLY = /^[（(][^）)]{0,14}[）)]$/;
  const lines = String(text == null ? '' : text).split('\n');
  const kept = [];
  for (let raw of lines) {
    let s = String(raw).trim();
    if (!s) continue;
    s = s.replace(MARK, '').trim();
    if (!s) continue;
    if (ACTION_ONLY.test(s)) continue;
    s = s.replace(/[。；]+\s*$/, '').trim();
    if (!s) continue;
    kept.push(s);
  }
  return kept.join('\n').trim();
}

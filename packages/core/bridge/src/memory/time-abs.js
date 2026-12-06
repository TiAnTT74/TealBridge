// 写入时把相对时间词改写成绝对日期。
//
// 为什么必须写在"写记忆"这一步，而不是注入时：
//   库里存的是「昨天替班」，注入时再加个「（2026-05-03）」前缀，
//   模型还得自己推一步"所以是 5 月 2 日"——评测里这一步推错率 75%。
//   存的时候就直接写成「2026-05-02 晚上 替班」，检索到就能用。
//
// 只做确定性的词面替换：不改句子结构、不猜"上周三"这种需要日历推理的说法。

const DAY = 86400000;

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 相对哪一天；不认识的返回 null。 */
function dayOffset(word) {
  return ({
    大前天: -3, 前天: -2, 昨天: -1, 昨晚: -1, 昨早: -1, 昨儿: -1,
    今天: 0, 今晚: 0, 今早: 0, 今儿: 0, 今日: 0,
    明天: 1, 明晚: 1, 明早: 1, 明儿: 1,
    后天: 2, 大后天: 3
  })[word] ?? null;
}

/** 词里带的时段（早/晚），没有就空。 */
function partOf(word) {
  if (/早/.test(word)) return '早上';
  if (/晚/.test(word)) return '晚上';
  return '';
}

/**
 * 把一段记忆里能确定的相对时间词换成绝对日期。
 * @param {string} text 正文
 * @param {number|string} at 这条记忆对应的时间点（不是"现在"）
 */
export function absolutizeRelativeTime(text, at) {
  const source = String(text || '');
  if (!source) return source;
  // 故事/梦/假设中的相对时间是语境本身，不能强行改写成日历日期（否则会毁掉台词或原意）
  if (/^【(?:故事|假设)】/.test(source)) return source;
  const ms = typeof at === 'string' ? Date.parse(at) : Number(at);
  if (!Number.isFinite(ms) || ms <= 0) return source;
  const base = new Date(ms);

  // 引号/书名号内的原话保持原貌（如「请还给昨天的我」），不破坏原文引用
  const protectedSegments = [];
  let out = source.replace(/「[^」]*」|『[^』]*』|“[^”]*”|《[^》]*》|"[^"]*"/g, (m) => {
    const token = `\uE000Q${protectedSegments.length}\uE001`;
    protectedSegments.push(m);
    return token;
  });

  // 长词优先，避免"大后天"被"后天"截胡
  const words = ['大后天', '大前天', '前天', '昨天', '昨晚', '昨早', '昨儿', '今天', '今晚', '今早', '今儿', '今日', '明天', '明晚', '明早', '明儿', '后天'];
  for (const word of words) {
    if (!out.includes(word)) continue;
    const offset = dayOffset(word);
    if (offset === null) continue;
    const day = new Date(base.getTime() + offset * DAY);
    const part = partOf(word);
    const replacement = part ? `${fmt(day)} ${part}` : fmt(day);
    // 只跳过已经紧跟在「YYYY-MM-DD 」后的同源改写，不再因正文含其它相同日期而整词漏改
    const re = new RegExp(`(?<!\\d{4}-\\d{2}-\\d{2}\\s?)${word}`, 'g');
    out = out.replace(re, replacement);
  }
  return out.replace(/\uE000Q(\d+)\uE001/g, (_, idx) => protectedSegments[Number(idx)] ?? '');
}

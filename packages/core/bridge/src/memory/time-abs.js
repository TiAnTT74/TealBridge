// 写入时把相对时间词改写成绝对日期。
//
// 为什么必须写在"写记忆"这一步，而不是注入时：
//   库里存的是「昨天替班」，注入时再加个「（2026-05-03）」前缀，
//   模型还得自己推一步"所以是 5 月 2 日"——评测里这一步推错率 75%。
//   存的时候就直接写成「2026-05-02 晚上 替班」，检索到就能用。
//
// 只做确定性的词面替换：不改句子结构、不猜"上周三"这种需要日历推理的说法。

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 按本地日历加减天数（以中午 12:00 锚定，彻底免疫夏令时 23h/25h 偏移） */
function addCalendarDays(baseDate, offset) {
  return new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + offset, 12, 0, 0, 0);
}

/** 相对哪一天；不认识的返回 null。 */
function dayOffset(word) {
  return ({
    大前天: -3, 前天: -2, 昨天: -1, 昨晚上: -1, 昨晚儿: -1, 昨晚: -1, 昨早上: -1, 昨早: -1, 昨儿: -1,
    今天: 0, 今晚上: 0, 今晚儿: 0, 今晚: 0, 今早上: 0, 今早: 0, 今儿: 0, 今日: 0,
    明天: 1, 明晚上: 1, 明晚儿: 1, 明晚: 1, 明早上: 1, 明早: 1, 明儿: 1,
    后天: 2, 大后天: 3
  })[word] ?? null;
}

/** 词里带的时段（早/晚），没有就空。 */
function partOf(word) {
  if (/早/.test(word)) return '早上';
  if (/晚/.test(word)) return '晚上';
  return '';
}

const UNCERTAIN_QUALIFICATION_RE = /(?:如果|假如|要是|打算|原定|计划|准备去|准备买|想去|取消|改期|没去|没买|未成行|不一定|不确定|说不定|本来想|本来要|推迟|延后|cancelled|planned|\?|？)/i;
const VAGUE_TIME_RANGE_RE = /(?:前后|左右|建档|记录于|回忆起|想起了|那阵子|那段时间)/;
const TURNABOUT_FACT_RE = /(?:本来|原定|原本).*(?:但|但是|不过|结果|后来|临时).*(?:去了|买了|吃了|做了|看了|完成了)/;

function isValidCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * 反假设/反取消原话扩句锁：判断一段叙述是否包含计划/假设/取消/疑问等不确定修饰。
 * 命中时宁可把发生日留空，也不把未成行或模糊回忆强标成既成事实的发生日。
 */
export function hasUncertainTimeQualification(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/^【(?:故事|假设|计划|转述|不确定)】/.test(s)) return true;
  if (TURNABOUT_FACT_RE.test(s) && !/[?？]|如果|假如|要是/.test(s)) return false;
  return UNCERTAIN_QUALIFICATION_RE.test(s);
}

/**
 * 双时间模型辅助：基于说话时刻 reportedAtMs 从原话安全推算“事情实际发生日” occurredAt。
 * 规则：
 *   1. 含假设/计划/取消/疑问/模糊跨度词 → 留空（uncertain: true）
 *   2. 同一句里出现超过 1 个日期或相对词（含明天/后天等未来词）→ 留空（防“昨天说明天去”错位）
 *   3. 显式日期不合法（如 2 月 30 日）或晚于说话日（未来计划）→ 留空
 *   4. 仅有唯一明确单日（YYYY-MM-DD / M月D日 / 昨天/前天/大前天/今天）才落盘。
 */
export function extractVerifiedOccurredDate(text, reportedAtMs) {
  const src = String(text || '').trim();
  const refMs = typeof reportedAtMs === 'string' ? Date.parse(reportedAtMs) : Number(reportedAtMs);
  if (!src || !Number.isFinite(refMs) || refMs <= 0) {
    return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'invalid_input' };
  }
  if (hasUncertainTimeQualification(src) || VAGUE_TIME_RANGE_RE.test(src)) {
    return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'qualified_or_vague' };
  }

  const refDate = new Date(refMs);
  const refDayStr = fmt(refDate);

  const explicitFull = [...src.matchAll(/(19\d{2}|20\d{2}|2100)[-年/](\d{1,2})[-月/](\d{1,2})[日号]?/g)];
  const explicitMd = explicitFull.length ? [] : [...src.matchAll(/(大前年|前年|去年|今年|明年|后年)?(?<!\d)(\d{1,2})月(\d{1,2})[日号]/g)];
  const relWords = ['大后天', '大前天', '前天', '昨天', '昨晚', '昨早', '昨儿', '今天', '今晚', '今早', '今儿', '今日', '明天', '明晚', '明早', '明儿', '后天'];
  const relHits = [];
  let scan = src;
  for (const w of relWords) {
    if (scan.includes(w)) {
      const off = dayOffset(w);
      if (off !== null) relHits.push({ word: w, off });
      scan = scan.split(w).join(' ');
    }
  }
  // 去重同偏移重叠词（如同时含“昨天”和“昨晚”不算双日期，不同偏移算冲突）
  const uniqueOffsets = new Set(relHits.map((r) => r.off));
  const totalCandidates = explicitFull.length + explicitMd.length + uniqueOffsets.size;
  if (totalCandidates !== 1) {
    return { occurredAt: '', occurredMd: '', uncertain: true, reason: totalCandidates === 0 ? 'no_date' : 'multi_date' };
  }

  if (explicitFull.length === 1) {
    const m = explicitFull[0];
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (!isValidCalendarDate(y, mo, d)) return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'invalid_date' };
    const iso = `${m[1]}-${pad(mo)}-${pad(d)}`;
    if (iso > refDayStr) return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'future_date' };
    return { occurredAt: iso, occurredMd: iso.slice(5), uncertain: false };
  }
  if (explicitMd.length === 1) {
    const m = explicitMd[0];
    const yearMod = m[1] || '';
    const mo = Number(m[2]), d = Number(m[3]);
    const yearOffsetMap = { 大前年: -3, 前年: -2, 去年: -1, 今年: 0, 明年: 1, 后年: 2 };
    const targetYear = refDate.getFullYear() + (yearMod ? (yearOffsetMap[yearMod] ?? 0) : 0);
    if (!isValidCalendarDate(targetYear, mo, d)) return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'invalid_date' };
    const md = `${pad(mo)}-${pad(d)}`;
    const candidate = `${targetYear}-${md}`;
    if (candidate > refDayStr) {
      return { occurredAt: '', occurredMd: yearMod ? '' : md, uncertain: true, reason: yearMod ? 'future_date' : 'year_unknown' };
    }
    return { occurredAt: candidate, occurredMd: md, uncertain: false };
  }

  const [off] = [...uniqueOffsets];
  if (off > 0) return { occurredAt: '', occurredMd: '', uncertain: true, reason: 'future_date' };
  const target = addCalendarDays(refDate, off);
  const iso = fmt(target);
  return { occurredAt: iso, occurredMd: iso.slice(5), uncertain: false };
}

/**
 * 把一段记忆里能确定的相对时间词换成绝对日期。
 * @param {string} text 正文
 * @param {number|string} at 这条记忆对应的时间点（不是"现在"）
 */
export function absolutizeRelativeTime(text, at) {
  const source = String(text || '');
  if (!source) return source;
  // 故事/梦/纯假设句（不含明确过去事实词时）中的相对时间是语境本身，不强行改写；
  // 真实过去事实如「昨天没去上班」「昨天因为下雨取消了郊游」仍需把「昨天」落定成具体日期。
  if (/^【(?:故事|假设|不确定)】/.test(source)) return source;
  if (/(?:如果|假如|要是)/.test(source) && !/(?:大前天|前天|昨天|昨晚|昨早|昨儿)/.test(source) && !/^【计划】/.test(source)) return source;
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

  // 长词优先，避免"大后天"被"后天"截胡，同时完整消费「今晚上/昨晚上/明晚上/昨晚儿」避免产出「晚上上」
  const words = [
    '大后天', '大前天', '前天', '昨天', '昨晚上', '昨晚儿', '昨晚', '昨早上', '昨早', '昨儿',
    '今天', '今晚上', '今晚儿', '今晚', '今早上', '今早', '今儿', '今日',
    '明天', '明晚上', '明晚儿', '明晚', '明早上', '明早', '明儿', '后天',
  ];
  for (const word of words) {
    if (!out.includes(word)) continue;
    const offset = dayOffset(word);
    if (offset === null) continue;
    const day = addCalendarDays(base, offset);
    const part = partOf(word);
    const replacement = part ? `${fmt(day)} ${part}` : fmt(day);
    // 只跳过已经紧跟在「YYYY-MM-DD 」后的同源改写，不再因正文含其它相同日期而整词漏改
    const re = new RegExp(`(?<!\\d{4}-\\d{2}-\\d{2}\\s?)${word}`, 'g');
    out = out.replace(re, replacement);
  }
  return out.replace(/\uE000Q(\d+)\uE001/g, (_, idx) => protectedSegments[Number(idx)] ?? '');
}

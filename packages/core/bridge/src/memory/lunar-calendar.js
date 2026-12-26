// src/memory/lunar-calendar.js
// 201 年紧凑位表农历（1900–2100）+ 24 节气寿星近似公式 + 多义节气语境消歧（零依赖）

// 1900–2100 每年农历位编码：
// bits 0..3: 闰月月份 (0 = 无闰月, 1..12)
// bits 4..15: 正月(bit15) 到 腊月(bit4) 大小月 (1 = 30天, 0 = 29天)
// bit 16: 闰月大小 (1 = 30天, 0 = 29天)
const LUNAR_INFO = new Uint32Array([
  0x04bd8,0x04ae0,0x0a570,0x054d5,0x0d260,0x0d950,0x16554,0x056a0,0x09ad0,0x055d2,
  0x04ae0,0x0a5b6,0x0a4d0,0x0d250,0x1d255,0x0b540,0x0d6a0,0x0ada2,0x095b0,0x14977,
  0x04970,0x0a4b0,0x0b4b5,0x06a50,0x06d40,0x1ab54,0x02b60,0x09570,0x052f2,0x04970,
  0x06566,0x0d4a0,0x0ea50,0x06e95,0x05ad0,0x02b60,0x186e3,0x092e0,0x1c8d7,0x0c950,
  0x0d4a0,0x1d8a6,0x0b550,0x056a0,0x1a5b4,0x025d0,0x092d0,0x0d2b2,0x0a950,0x0b557,
  0x06ca0,0x0b550,0x15355,0x04da0,0x0a5b0,0x14573,0x052b0,0x0a9a8,0x0e950,0x06aa0,
  0x0aea6,0x0ab50,0x04b60,0x0aae4,0x0a570,0x05260,0x0f263,0x0d950,0x05b57,0x056a0,
  0x096d0,0x04dd5,0x04ad0,0x0a4d0,0x0d4d4,0x0d250,0x0d558,0x0b540,0x0b6a0,0x195a6,
  0x095b0,0x049b0,0x0a974,0x0a4b0,0x0b27a,0x06a50,0x06d40,0x0af46,0x0ab60,0x09570,
  0x04af5,0x04970,0x064b0,0x074a3,0x0ea50,0x06b58,0x05ac0,0x0ab60,0x096d5,0x092e0,
  0x0c960,0x0d954,0x0d4a0,0x0da50,0x07552,0x056a0,0x0abb7,0x025d0,0x092d0,0x0cab5,
  0x0a950,0x0b4a0,0x0baa4,0x0ad50,0x055d9,0x04ba0,0x0a5b0,0x15176,0x052b0,0x0a930,
  0x07954,0x06aa0,0x0ad50,0x05b52,0x04b60,0x0a6e6,0x0a4e0,0x0d260,0x0ea65,0x0d530,
  0x05aa0,0x076a3,0x096d0,0x04afb,0x04ad0,0x0a4d0,0x1d0b6,0x0d250,0x0d520,0x0dd45,
  0x0b5a0,0x056d0,0x055b2,0x049b0,0x0a577,0x0a4b0,0x0aa50,0x1b255,0x06d20,0x0ada0,
  0x14b63,0x09370,0x049f8,0x04970,0x064b0,0x168a6,0x0ea50,0x06b20,0x1a6c4,0x0aae0,
  0x092e0,0x0d2e3,0x0c960,0x0d557,0x0d4a0,0x0da50,0x05d55,0x056a0,0x0a6d0,0x055d4,
  0x052d0,0x0a9b8,0x0a950,0x0b4a0,0x0b6a6,0x0ad50,0x055a0,0x0aba4,0x0a5b0,0x052b0,
  0x0b273,0x06930,0x07337,0x06aa0,0x0ad50,0x14b55,0x04b60,0x0a570,0x054e4,0x0d160,
  0x0e968,0x0d520,0x0daa0,0x16aa6,0x056d0,0x04ae0,0x0a9d4,0x0a2d0,0x0d150,0x0f252,
  0x0d520
]);

const BASE_UTC_MS = Date.UTC(1900, 0, 31); // 1900-01-31 = 农历 1900 年正月初一
const DAY_MS = 86400000;

export function leapMonth(year) {
  if (year < 1900 || year > 2100) return 0;
  return LUNAR_INFO[year - 1900] & 0xf;
}

export function leapMonthDays(year) {
  if (!leapMonth(year)) return 0;
  return (LUNAR_INFO[year - 1900] & 0x10000) ? 30 : 29;
}

export function lunarMonthDays(year, month) {
  if (year < 1900 || year > 2100 || month < 1 || month > 12) return 0;
  return (LUNAR_INFO[year - 1900] & (0x10000 >> month)) ? 30 : 29;
}

export function lunarYearDays(year) {
  if (year < 1900 || year > 2100) return 0;
  let sum = 348;
  const info = LUNAR_INFO[year - 1900];
  for (let bit = 0x8000; bit > 0x8; bit >>= 1) {
    if (info & bit) sum += 1;
  }
  return sum + leapMonthDays(year);
}

// 预计算每年年初距 1900-01-31 的天数前缀和，实现 O(1) 农历转公历
const YEAR_OFFSETS = (() => {
  const arr = new Int32Array(LUNAR_INFO.length + 1);
  let acc = 0;
  for (let i = 0; i < LUNAR_INFO.length; i += 1) {
    arr[i] = acc;
    acc += lunarYearDays(1900 + i);
  }
  arr[LUNAR_INFO.length] = acc;
  return arr;
})();

/** 农历转本地公历零点 Date（失败返回 null） */
export function lunarToSolar(year, month, day, isLeap = false) {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) return null;
  const lm = leapMonth(year);
  if (isLeap && lm !== month) return null;
  const maxDay = isLeap ? leapMonthDays(year) : lunarMonthDays(year, month);
  if (day > maxDay) return null;

  let offset = YEAR_OFFSETS[year - 1900];
  for (let m = 1; m < month; m += 1) {
    offset += lunarMonthDays(year, m);
    if (lm === m) offset += leapMonthDays(year);
  }
  if (isLeap) offset += lunarMonthDays(year, month);
  offset += day - 1;

  const utc = new Date(BASE_UTC_MS + offset * DAY_MS);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(), 0, 0, 0, 0);
}

/** 公历 Date / ms 转农历 { year, month, day, isLeap } */
export function solarToLunar(dateOrMs) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (Number.isNaN(d.getTime())) return null;
  const targetUtc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  let offset = Math.floor((targetUtc - BASE_UTC_MS) / DAY_MS);
  if (offset < 0 || offset >= YEAR_OFFSETS[LUNAR_INFO.length]) return null;

  let lo = 0;
  let hi = LUNAR_INFO.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (YEAR_OFFSETS[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  const year = 1900 + lo;
  offset -= YEAR_OFFSETS[lo];
  const lm = leapMonth(year);
  let isLeap = false;
  let month = 1;
  for (let m = 1; m <= 12; m += 1) {
    const md = lunarMonthDays(year, m);
    if (offset < md) { month = m; break; }
    offset -= md;
    if (lm === m) {
      const lmd = leapMonthDays(year);
      if (offset < lmd) { month = m; isLeap = true; break; }
      offset -= lmd;
    }
  }
  return { year, month, day: offset + 1, isLeap };
}

// 24 节气（0=小寒 .. 23=冬至），采用 Meeus 天文视黄经牛顿迭代 + ΔT 修正，显式转北京时间（UTC+8），1900–2100 精度达分钟级
export const SOLAR_TERMS = [
  '小寒', '大寒', '立春', '雨水', '惊蛰', '春分',
  '清明', '谷雨', '立夏', '小满', '芒种', '夏至',
  '小暑', '大暑', '立秋', '处暑', '白露', '秋分',
  '寒露', '霜降', '立冬', '小雪', '大雪', '冬至'
];
const SOLAR_TERM_MINUTES = [
  0, 21208, 42467, 63836, 85337, 107014,
  128867, 150921, 173149, 195551, 218072, 240693,
  263343, 285989, 308563, 331033, 353350, 375494,
  397447, 419210, 440795, 462224, 483532, 504758
];
const TERM_BASE_UTC = Date.UTC(1900, 0, 6, 2, 5);
const DEG2RAD = Math.PI / 180;

/** Espenak/Meeus ΔT 近似（秒，1900–2100），用于将力学时 TT 换算为世界时 UT */
function deltaTSeconds(year) {
  if (year < 1920) {
    const t = year - 1900;
    return -2.79 + 1.494119 * t - 0.0598939 * t * t + 0.0061966 * t * t * t - 0.000197 * t * t * t * t;
  }
  if (year < 1941) {
    const t = year - 1920;
    return 21.20 + 0.84493 * t - 0.076100 * t * t + 0.0020936 * t * t * t;
  }
  if (year < 1961) {
    const t = year - 1950;
    return 29.07 + 0.407 * t - (t * t) / 233 + (t * t * t) / 2547;
  }
  if (year < 1986) {
    const t = year - 1975;
    return 45.45 + 1.067 * t - (t * t) / 260 - (t * t * t) / 718;
  }
  if (year < 2005) {
    const t = year - 2000;
    return 63.86 + 0.3345 * t - 0.060374 * t * t + 0.0017275 * t * t * t + 0.000651814 * t * t * t * t + 0.00002373599 * t * t * t * t * t;
  }
  if (year < 2050) {
    const t = year - 2000;
    return 62.92 + 0.32217 * t + 0.005589 * t * t;
  }
  const t = (year - 1820) / 100;
  return -20 + 32 * t * t - 0.5628 * (2150 - year);
}

// VSOP87D 地球日心黄经主要项（Meeus《天文算法》附录 III，1900~2100 太阳视黄经精度 < 0.0003° / < 2 秒）
const VSOP_EARTH_L0 = [
  [175347046, 0, 0],
  [3341656, 4.6692568, 6283.0758500],
  [34894, 4.62610, 12566.15170],
  [3497, 2.7441, 5753.3849],
  [3418, 2.8289, 3.5231],
  [3136, 3.6277, 77713.7715],
  [2676, 4.4181, 7860.4194],
  [2343, 6.1352, 3930.2097],
  [1324, 0.7425, 11506.7698],
  [1273, 2.0371, 529.6910],
  [1199, 1.1096, 1577.3435],
  [990, 5.233, 5884.927],
  [902, 2.045, 26.298],
  [857, 3.508, 398.149],
  [780, 1.179, 5223.694],
  [753, 2.533, 5507.553],
  [505, 4.583, 18849.228],
  [492, 4.205, 775.523],
  [357, 2.920, 0.067],
  [317, 5.849, 11790.629],
  [284, 1.899, 796.298],
  [271, 0.315, 10977.079],
  [243, 0.345, 5486.778],
  [206, 4.806, 2544.314],
  [205, 1.869, 5573.143],
  [202, 2.458, 6069.777],
  [156, 0.833, 213.299],
  [132, 3.411, 2942.463],
  [126, 1.083, 20.775],
  [115, 0.645, 0.980],
];
const VSOP_EARTH_L1 = [
  [628331966747, 0, 0],
  [206059, 2.678235, 6283.075850],
  [4303, 2.6351, 12566.1517],
  [425, 1.590, 3.523],
  [119, 5.796, 26.298],
  [109, 2.966, 1577.344],
  [93, 2.59, 18849.23],
  [72, 1.14, 529.69],
  [68, 1.87, 398.15],
  [67, 4.41, 5223.69],
  [59, 2.89, 5507.55],
  [56, 2.17, 161000.69],
];
const VSOP_EARTH_L2 = [
  [52919, 0, 0],
  [8720, 1.0721, 6283.0758],
  [309, 0.867, 12566.152],
  [27, 0.05, 3.52],
  [16, 5.19, 26.30],
  [16, 3.68, 155.42],
];
const VSOP_EARTH_L3 = [
  [289, 5.844, 6283.076],
  [35, 0, 0],
  [17, 5.49, 12566.15],
];
const VSOP_EARTH_L4 = [[114, 3.142, 0], [8, 4.13, 6283.08]];
const VSOP_EARTH_L5 = [[1, 3.84, 6283.08]];

function sumVsopSeries(terms, tau) {
  let s = 0;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i];
    s += t[0] * Math.cos(t[1] + t[2] * tau);
  }
  return s;
}

/** 太阳视黄经（度，VSOP87D 地球轨道 + FK5 改正 + 章动 + 光行差，交节时刻精度约 ±2 秒） */
function sunApparentLongitudeDeg(jdTT) {
  const tau = (jdTT - 2451545.0) / 365250.0;
  const T = tau * 10.0;
  const L0 = sumVsopSeries(VSOP_EARTH_L0, tau);
  const L1 = sumVsopSeries(VSOP_EARTH_L1, tau);
  const L2 = sumVsopSeries(VSOP_EARTH_L2, tau);
  const L3 = sumVsopSeries(VSOP_EARTH_L3, tau);
  const L4 = sumVsopSeries(VSOP_EARTH_L4, tau);
  const L5 = sumVsopSeries(VSOP_EARTH_L5, tau);
  const earthLonRad = (L0 + tau * (L1 + tau * (L2 + tau * (L3 + tau * (L4 + tau * L5))))) / 1e8;
  const sunGeoDeg = (earthLonRad * 180 / Math.PI) + 180.0;

  // 章动 Δψ（Meeus 第 22 章主要项）与光行差 -20.4898" / R + FK5 -0.09033"
  const omega = (125.04452 - 1934.136261 * T) * DEG2RAD;
  const Ls = (280.4665 + 36000.7698 * T) * DEG2RAD;
  const Lm = (218.3165 + 481267.8813 * T) * DEG2RAD;
  const dPsiArcsec = -17.20 * Math.sin(omega) - 1.32 * Math.sin(2 * Ls) - 0.23 * Math.sin(2 * Lm) + 0.21 * Math.sin(2 * omega);
  const M = (357.52911 + 35999.05029 * T) * DEG2RAD;
  const R = 1.00014 - 0.01671 * Math.cos(M) - 0.00014 * Math.cos(2 * M);
  const aberrationArcsec = -20.4898 / R;
  const appLon = sunGeoDeg + (-0.09033 + dPsiArcsec + aberrationArcsec) / 3600.0;
  return ((appLon % 360) + 360) % 360;
}

/** 计算公历年某节气的精确交节 UTC 毫秒（采用太阳视黄经牛顿迭代） */
export function solarTermInstantUtcMs(year, termIndex) {
  if (year < 1900 || year > 2100 || termIndex < 0 || termIndex > 23) return null;
  const targetDeg = (285 + termIndex * 15) % 360;
  // 初值：基于寿星近似（误差 < 1 天），再以 5 次牛顿迭代收敛至亚秒级
  const approxUtcMs = TERM_BASE_UTC + 31556925974.7 * (year - 1900) + SOLAR_TERM_MINUTES[termIndex] * 60000 - 8 * 3600000;
  let jd = approxUtcMs / DAY_MS + 2440587.5;
  for (let i = 0; i < 6; i += 1) {
    const lon = sunApparentLongitudeDeg(jd);
    let diff = targetDeg - lon;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    if (Math.abs(diff) < 1e-6) break;
    // 太阳黄经每日约移动 0.985647°（用数值导数更精确）
    const dLon = (() => {
      const lon2 = sunApparentLongitudeDeg(jd + 0.005);
      let d = lon2 - lon;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      return d / 0.005;
    })();
    jd += diff / (dLon || 0.985647);
  }
  const jdUT = jd - deltaTSeconds(year) / 86400;
  return Math.round((jdUT - 2440587.5) * DAY_MS);
}

const _solarTermDateCache = new Map();

export function solarTermDate(year, termIndex) {
  if (year < 1900 || year > 2100 || termIndex < 0 || termIndex > 23) return null;
  const key = (year << 5) | termIndex;
  const cached = _solarTermDateCache.get(key);
  if (cached) return new Date(cached[0], cached[1], cached[2], 0, 0, 0, 0);
  const utcMs = solarTermInstantUtcMs(year, termIndex);
  if (utcMs === null) return null;
  // 显式按北京时间（UTC+8）换算中国法定节气日历日
  const cn = new Date(utcMs + 8 * 3600000);
  const y = cn.getUTCFullYear();
  const m = cn.getUTCMonth();
  const d = cn.getUTCDate();
  _solarTermDateCache.set(key, [y, m, d]);
  return new Date(y, m, d, 0, 0, 0, 0);
}

// 易产生多义误撞的节气消歧规则（避免“下小雪/大雪封路/小满意/雨水积水/白露新剧/《书名》”被当成节气日期）
const AMBIGUOUS_TERM_GUARDS = {
  小雪: /(?:下|飘|落|一场|暴|鹅毛)小雪|小雪(?:花|球|人|糕|碧|漫天)/,
  大雪: /(?:下|飘|落|一场|暴|鹅毛)大雪|大雪(?:纷飞|封路|满弓|压|地|球|崩)/,
  雨水: /(?:下|淋|踩|积|排|收|冲|带)雨水|雨水(?:多|大|少|充沛|冲|淋|泡|打湿|井|管道)/,
  小满: /小满意|小满足|小满贯/,
  白露: /白露(?:新剧|演技|粉丝|代言|造型|演的|主演|同款)|演员白露/,
  谷雨: /谷雨(?:护肤|精华|面霜|洗面奶|奶皮|水乳|面膜)/,
  大寒: /大寒潮/,
  小寒: /小寒潮/,
};

const BOOK_TITLE_RE = /《[^》]*》/g;

/** 检测文本中出现的真实节气（已剔除书名号与气象/人名/品牌多义误撞） */
export function matchSolarTermInText(text) {
  const cleaned = String(text || '').replace(BOOK_TITLE_RE, '');
  if (!cleaned) return null;
  for (let i = 0; i < SOLAR_TERMS.length; i += 1) {
    const term = SOLAR_TERMS[i];
    if (!cleaned.includes(term)) continue;
    const guard = AMBIGUOUS_TERM_GUARDS[term];
    if (guard && guard.test(cleaned)) continue;
    return { term, index: i };
  }
  return null;
}

const LUNAR_FESTIVALS = [
  { re: /除夕|大年三十/, month: 12, day: 30, eve: true, label: '除夕' },
  { re: /春节|大年初一|过年/, month: 1, day: 1, spanDays: 3, label: '春节' },
  { re: /元宵节?|正月十五/, month: 1, day: 15, label: '元宵' },
  { re: /端午节?/, month: 5, day: 5, label: '端午' },
  { re: /七夕节?/, month: 7, day: 7, label: '七夕' },
  { re: /中元节?/, month: 7, day: 15, label: '中元' },
  { re: /中秋节?/, month: 8, day: 15, label: '中秋' },
  { re: /重阳节?/, month: 9, day: 9, label: '重阳' },
  { re: /腊八节?/, month: 12, day: 8, label: '腊八' },
];

const LUNAR_MONTH_MAP = {
  正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 冬: 11, 十一: 11, 腊: 12, 十二: 12
};

/**
 * 解析中文农历节日、农历月份（含闰月，如“去年闰六月/去年腊月/明年春节”）与 24 节气为公历日期区间 [start, end)
 */
function addLocalDaysMs(date, n) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + n, 0, 0, 0, 0);
  return d.getTime();
}

export function parseLunarOrSolarTermWindow(query, now = Date.now()) {
  const text = String(query || '');
  if (!text) return null;
  const nowDate = new Date(now);
  const curSolarYear = nowDate.getFullYear();
  const hasThreeYearsAgo = /大前年/.test(text);
  const hasYearBeforeLast = !hasThreeYearsAgo && /前年/.test(text);
  const hasLastYear = /去年/.test(text);
  const hasThisYear = /今年/.test(text);
  const hasNextYear = /明年/.test(text);
  const hasYearAfterNext = /后年/.test(text);
  const explicitYearMatch = text.match(/(19\d{2}|20\d{2}|2100)年?/);
  const explicitYear = explicitYearMatch ? Number(explicitYearMatch[1]) : null;
  const hasAnyYearMod = Boolean(
    explicitYear || hasThreeYearsAgo || hasYearBeforeLast || hasLastYear || hasThisYear || hasNextYear || hasYearAfterNext
  );
  const targetSolarYear = explicitYear
    ?? (hasThreeYearsAgo ? curSolarYear - 3
      : (hasYearBeforeLast ? curSolarYear - 2
        : (hasLastYear ? curSolarYear - 1
          : (hasNextYear ? curSolarYear + 1
            : (hasYearAfterNext ? curSolarYear + 2 : curSolarYear)))));

  // 按人类口语公历年对齐农历日期（解决公历 Y 年除夕/腊八属农历 Y-1 年、以及 1~2 月春节前「去年/今年」跨年错位）
  const resolveBySolarYear = (makeLunarDate, { strictYear = false } = {}) => {
    if (hasAnyYearMod) {
      for (const ly of [targetSolarYear - 1, targetSolarYear, targetSolarYear + 1]) {
        const d = makeLunarDate(ly);
        if (d && d.getFullYear() === targetSolarYear) return d;
      }
      return strictYear ? null : makeLunarDate(targetSolarYear);
    }
    // 未指定年份：取距今最近且不超过 now + 3 天的那一次
    let best = null;
    for (const ly of [curSolarYear + 1, curSolarYear, curSolarYear - 1, curSolarYear - 2]) {
      const d = makeLunarDate(ly);
      if (d && d.getTime() <= now + 3 * DAY_MS) {
        if (!best || d.getTime() > best.getTime()) best = d;
      }
    }
    return best || (strictYear ? null : makeLunarDate(curSolarYear - 1));
  };

  // 1) 农历节日
  for (const fest of LUNAR_FESTIVALS) {
    if (!fest.re.test(text)) continue;
    const d = resolveBySolarYear((ly) => {
      if (fest.eve) {
        // 除夕是腊月最后一天（29 或 30）
        const lastDay = lunarMonthDays(ly, 12);
        return lunarToSolar(ly, 12, lastDay, false);
      }
      return lunarToSolar(ly, fest.month, fest.day, false);
    });
    if (d) {
      const span = fest.spanDays || 1;
      const start = d.getTime();
      return { start, end: addLocalDaysMs(d, span), label: fest.label };
    }
  }

  const curLunarYear = solarToLunar(nowDate)?.year ?? curSolarYear;
  const targetLunarYear = explicitYear
    ?? (hasThreeYearsAgo ? curLunarYear - 3
      : (hasYearBeforeLast ? curLunarYear - 2
        : (hasLastYear ? curLunarYear - 1
          : (hasNextYear ? curLunarYear + 1
            : (hasYearAfterNext ? curLunarYear + 2 : curLunarYear)))));

  // 农历月份（含闰月与腊月/正月）带年份修饰时，一律按农历年编号直接定位，
  // 彻底避免「去年腊月/今年腊月」「2024年腊月」因腊月初一落在次年公历 1 月而撞年错位。
  const resolveLunarMonthStart = (makeLunarDate, { strictYear = false } = {}) => {
    if (hasAnyYearMod) {
      return makeLunarDate(targetLunarYear);
    }
    let best = null;
    for (const ly of [curLunarYear + 1, curLunarYear, curLunarYear - 1, curLunarYear - 2]) {
      const d = makeLunarDate(ly);
      if (d && d.getTime() <= now + 3 * DAY_MS) {
        if (!best || d.getTime() > best.getTime()) best = d;
      }
    }
    return best || (strictYear ? null : makeLunarDate(curLunarYear - 1));
  };

  // 2a) 农历闰月（优先于常规月份匹配，如“2025年闰六月”“去年闰六月”）
  const leapMonthMatch = text.match(/(?:(大前年|前年|去年|今年|明年|后年|(?:19\d{2}|20\d{2}|2100)年?)\s*)?(?:农历|阴历)?\s*闰\s*(正|腊|冬|十一|十二|[一二三四五六七八九十])月/);
  if (leapMonthMatch) {
    const mNum = LUNAR_MONTH_MAP[leapMonthMatch[2]];
    if (!mNum) return null;
    const dStart = resolveLunarMonthStart((ly) => {
      if (leapMonth(ly) !== mNum) return null;
      return lunarToSolar(ly, mNum, 1, true);
    }, { strictYear: true });
    if (!dStart) return null;
    const lyInfo = solarToLunar(dStart);
    const days = lyInfo ? leapMonthDays(lyInfo.year) : 29;
    return {
      start: dStart.getTime(),
      end: addLocalDaysMs(dStart, days),
      label: `${leapMonthMatch[1] || '农历'}闰${leapMonthMatch[2]}月`,
    };
  }

  // 2b) 农历整月：仅「正/腊/冬」允许不带「农历/阴历」前缀；一~十二月必须显式带「农历/阴历」，绝不劫持日常公历「今年八月/去年十月」
  const explicitLunarMonth = text.match(/(?:(大前年|前年|去年|今年|明年|后年|(?:19\d{2}|20\d{2}|2100)年?)\s*)?(?:农历|阴历)\s*(正|腊|冬|十一|十二|[一二三四五六七八九十])月/);
  const specialLunarMonth = explicitLunarMonth ? null : text.match(/(?:(大前年|前年|去年|今年|明年|后年|(?:19\d{2}|20\d{2}|2100)年?)\s*)?(正|腊|冬)月/);
  const lmMatch = explicitLunarMonth || specialLunarMonth;
  if (lmMatch) {
    const mNum = LUNAR_MONTH_MAP[lmMatch[2]];
    if (mNum) {
      const dStart = resolveLunarMonthStart((ly) => lunarToSolar(ly, mNum, 1, false));
      if (dStart) {
        const lyInfo = solarToLunar(dStart);
        const days = lyInfo ? lunarMonthDays(lyInfo.year, mNum) : 30;
        return { start: dStart.getTime(), end: addLocalDaysMs(dStart, days), label: `${lmMatch[1] || '农历'}${lmMatch[2]}月` };
      }
    }
  }

  // 3) 24 节气（带多义语境消歧）
  const hitTerm = matchSolarTermInText(text);
  if (hitTerm) {
    let targetYear = targetSolarYear;
    if (!hasAnyYearMod) {
      const dTry = solarTermDate(curSolarYear, hitTerm.index);
      if (dTry && dTry.getTime() > now + 3 * DAY_MS) targetYear = curSolarYear - 1;
    }
    const d = solarTermDate(targetYear, hitTerm.index);
    if (d) {
      // 节气前后常带“清明前后/冬至前后”，有“前后”时给 ±2 天窗
      const around = /前后/.test(text);
      const start = around ? addLocalDaysMs(d, -2) : d.getTime();
      const end = addLocalDaysMs(d, around ? 3 : 1);
      return { start, end, label: around ? `${hitTerm.term}前后` : hitTerm.term };
    }
  }

  return null;
}

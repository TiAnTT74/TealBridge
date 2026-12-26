// src/memory/time-window.js
// 从一句中文里解析「她问的是哪段时间」，给记忆检索开一个时间窗。
//
// 为什么单独做：白皮书第十一节的结论——时间类问题三分之二的失败是「那一天根本
// 没被检索出来」，不是模型拿到日期不会用。语义/关键词通道都是按意思撞，问
// 「上周三我说了什么」很容易撞不到。这里只做确定性的词面解析，不猜模糊说法
//（「前阵子」「那会儿」不解析），解析不到就返回 null，退回原来的三路召回。

import { parseLunarOrSolarTermWindow } from './lunar-calendar.js';

const DAY = 86400000;

const pad = (n) => String(n).padStart(2, '0');
const startOfDay = (value) => {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
// 使用本地日历 Date#setDate，避免跨夏令时（23h/25h 日）按固定 86400000ms 加减错一天
const addDays = (ms, n) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  return d.getTime();
};

function isValidCalendarDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

const RECALL_INTENT_RE = /[?？]|什么|啥|哪|吗|呢|嘛|几|多少|谁|怎么|干嘛|发生|聊了|说了|干了|做了|去了|记得|想起|回顾|当时|那天|以前|到底|是不是|有没有/;

/**
 * @param {string} query 用户当前说的话（可含话题词）
 * @param {number} now 当前时间（便于测试）
 * @param {object} [opts]
 * @param {boolean} [opts.requireQuestion=false] 为 true 时仅在有提问/回忆意图时开时间窗，避免日常陈述句整段注入当天的流水账
 * @returns {{start:number,end:number,label:string}|null} end 为开区间
 */
export function parseTimeWindow(query, now = Date.now(), { requireQuestion = false } = {}) {
  const text = String(query || '');
  if (!text) return null;
  if (requireQuestion && !RECALL_INTENT_RE.test(text)) return null;
  const today = startOfDay(now);
  const make = (start, end, label) => ({ start, end, label });

  // 绝对日期：2026-11-03 / 2026年11月3日 / 2026/11/3（越界年份如 1899年 或非法日期/畸形多位日如 2026-11-031 直接返回 null，不降级误判）
  let m = text.match(/(?<!\d)(\d{4})[-年/](\d{1,2})[-月/](\d{1,3})(?!\d)[日号]?/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
    if (y < 1900 || y > 2100 || m[3].length > 2 || !isValidCalendarDate(y, mo, day)) return null;
    const d = new Date(y, mo - 1, day);
    const start = startOfDay(d);
    return make(start, addDays(start, 1), `${m[1]}-${pad(mo)}-${pad(day)}`);
  }

  // 11月3日 / 11月3号（没写年份：未来日期按去年算；非法日期如 11月31日 直接返回 null）
  m = text.match(/(?<!\d)(\d{1,2})月(\d{1,2})(?!\d)[日号]/);
  if (m) {
    const mo = Number(m[1]), day = Number(m[2]);
    let year = new Date(now).getFullYear();
    if (!isValidCalendarDate(year, mo, day)) {
      // 仅对闰日 2月29日 检查去年是否闰年，其余如 2月30日/11月31日 直接判非法
      if (mo === 2 && day === 29 && isValidCalendarDate(year - 1, mo, day)) {
        year -= 1;
      } else {
        return null;
      }
    }
    let d = new Date(year, mo - 1, day);
    if (d.getTime() > now + DAY) {
      if (!isValidCalendarDate(year - 1, mo, day)) return null;
      d = new Date(year - 1, mo - 1, day);
    }
    const start = startOfDay(d);
    return make(start, addDays(start, 1), `${d.getFullYear()}-${pad(mo)}-${pad(day)}`);
  }

  // 相对日：昨晚/昨夜/昨天晚上 延展到次日凌晨 06:00，覆盖跨零点对话
  const relative = [
    ['昨天晚上', -1, 6 * 3600000], ['昨晚', -1, 6 * 3600000], ['昨夜', -1, 6 * 3600000],
    ['大前天', -3, 0], ['前天', -2, 0], ['昨天', -1, 0], ['昨早', -1, 0], ['昨儿', -1, 0],
    ['今天', 0, 0], ['今晚', 0, 0], ['今早', 0, 0], ['今日', 0, 0]
  ];
  for (const [word, offset, extraEndMs] of relative) {
    if (text.includes(word)) {
      const start = addDays(today, offset);
      return make(start, addDays(start, 1) + extraEndMs, word);
    }
  }

  // N 天前（带数字边界，避免把 100天前 截成 00天前；支持 1..366 天，越界直接返回 null）
  m = text.match(/(?<!\d)(\d+)天前/);
  if (m) {
    const n = Number(m[1]);
    if (!Number.isInteger(n) || n < 1 || n > 366) return null;
    const start = addDays(today, -n);
    return make(start, addDays(start, 1), `${n}天前`);
  }

  // 周：上上周三 / 上周三 / 这周三 要先于整周匹配，否则会被整周截胡
  const dayOfWeek = (new Date(now).getDay() + 6) % 7; // 周一=0
  const thisMonday = addDays(today, -dayOfWeek);
  const weekdayMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
  const weekdayStart = (monday, ch) => {
    const target = weekdayMap[ch];
    return addDays(monday, target === 0 ? 6 : target - 1);
  };
  m = text.match(/(上上周|上上星期|上上个星期|上周|上星期|上个星期|这周|本周|这个星期)([一二三四五六日天])/);
  if (m) {
    const weeksBack = /上上/.test(m[1]) ? -14 : (/上/.test(m[1]) ? -7 : 0);
    const start = weekdayStart(addDays(thisMonday, weeksBack), m[2]);
    return make(start, addDays(start, 1), `${m[1]}${m[2]}`);
  }
  if (/上上周|上上星期|上上个星期/.test(text)) {
    return make(addDays(thisMonday, -14), addDays(thisMonday, -7), '上上周');
  }
  if (/上周|上星期|上个星期/.test(text)) {
    return make(addDays(thisMonday, -7), thisMonday, '上周');
  }
  if (/这周|本周|这个星期/.test(text)) {
    return make(thisMonday, addDays(thisMonday, 7), '这周');
  }

  // 月：上个月 / 这个月
  if (/上个月|上月/.test(text)) {
    const d = new Date(now);
    return make(
      new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(),
      new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
      '上个月'
    );
  }
  if (/这个月|本月/.test(text)) {
    const d = new Date(now);
    return make(
      new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
      new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(),
      '这个月'
    );
  }

  // 周X / 星期X：最近一次（今天就是那天则取今天）
  m = text.match(/(?:周|星期)([一二三四五六日天])/);
  if (m) {
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
    const target = map[m[1]];
    const current = new Date(now).getDay();
    let diff = current - target;
    if (diff < 0) diff += 7;
    const start = addDays(today, -diff);
    return make(start, addDays(start, 1), `周${m[1]}`);
  }

  // 农历节日 / 农历月份（含闰月）/ 24 节气（含多义语境消歧）
  // 放在「去年 / 今年」整年兜底之前，避免「去年腊月」「去年闰六月」「去年冬至」被整年截胡。
  const lunarWin = parseLunarOrSolarTermWindow(text, now);
  if (lunarWin) return lunarWin;
  // 若明确提到某个不存在的闰月（如“2026年闰六月”），直接返回 null，绝不退化成整年
  if (/闰\s*(?:正|腊|冬|十一|十二|[一二三四五六七八九十])月/.test(text)) return null;

  // 年：去年 / 今年
  if (/去年/.test(text)) {
    const year = new Date(now).getFullYear() - 1;
    return make(new Date(year, 0, 1).getTime(), new Date(year + 1, 0, 1).getTime(), '去年');
  }
  if (/今年/.test(text)) {
    const year = new Date(now).getFullYear();
    return make(new Date(year, 0, 1).getTime(), new Date(year + 1, 0, 1).getTime(), '今年');
  }

  return null;
}

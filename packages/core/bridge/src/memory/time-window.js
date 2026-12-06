// src/memory/time-window.js
// 从一句中文里解析「她问的是哪段时间」，给记忆检索开一个时间窗。
//
// 为什么单独做：白皮书第十一节的结论——时间类问题三分之二的失败是「那一天根本
// 没被检索出来」，不是模型拿到日期不会用。语义/关键词通道都是按意思撞，问
// 「上周三我说了什么」很容易撞不到。这里只做确定性的词面解析，不猜模糊说法
//（「前阵子」「那会儿」不解析），解析不到就返回 null，退回原来的三路召回。

const DAY = 86400000;

const pad = (n) => String(n).padStart(2, '0');
const startOfDay = (value) => {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const addDays = (ms, n) => startOfDay(ms + n * DAY);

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

  // 绝对日期：2026-11-03 / 2026年11月3日 / 2026/11/3
  let m = text.match(/(20\d{2})[-年/](\d{1,2})[-月/](\d{1,2})[日号]?/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (!Number.isNaN(d.getTime())) {
      const start = startOfDay(d);
      return make(start, start + DAY, `${m[1]}-${pad(m[2])}-${pad(m[3])}`);
    }
  }

  // 11月3日 / 11月3号（没写年份：未来日期按去年算）
  m = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (m) {
    const year = new Date(now).getFullYear();
    let d = new Date(year, Number(m[1]) - 1, Number(m[2]));
    if (d.getTime() > now + DAY) d = new Date(year - 1, Number(m[1]) - 1, Number(m[2]));
    const start = startOfDay(d);
    return make(start, start + DAY, `${d.getFullYear()}-${pad(m[1])}-${pad(m[2])}`);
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
      return make(start, start + DAY + extraEndMs, word);
    }
  }

  // N 天前
  m = text.match(/(\d{1,2})天前/);
  if (m) {
    const offset = -Number(m[1]);
    const start = addDays(today, offset);
    return make(start, start + DAY, `${m[1]}天前`);
  }

  // 周：上周三 / 这周三 要先于「上周」整周匹配，否则会被整周截胡
  const dayOfWeek = (new Date(now).getDay() + 6) % 7; // 周一=0
  const thisMonday = addDays(today, -dayOfWeek);
  const weekdayMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
  const weekdayStart = (monday, ch) => {
    const target = weekdayMap[ch];
    return addDays(monday, target === 0 ? 6 : target - 1);
  };
  m = text.match(/(上周|上星期|上个星期|这周|本周|这个星期)([一二三四五六日天])/);
  if (m) {
    const lastWeek = /上/.test(m[1]);
    const start = weekdayStart(lastWeek ? addDays(thisMonday, -7) : thisMonday, m[2]);
    return make(start, start + DAY, `${m[1]}${m[2]}`);
  }
  if (/上周|上星期|上个星期/.test(text)) {
    return make(addDays(thisMonday, -7), thisMonday, '上周');
  }
  if (/这周|本周|这个星期/.test(text)) {
    return make(thisMonday, thisMonday + 7 * DAY, '这周');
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
    return make(start, start + DAY, `周${m[1]}`);
  }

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

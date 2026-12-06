// src/think-gate.js
// 思考分级闸（借鉴溟月 think-gate 的思路，本地化为会话级 effort 降档）
// 纯礼节/附和/接梗类消息不值得烧满推理链：这类回合把 reasoningEffort 临时降到 low，
// 判断/事实/任务/看图类照常用全局档位。零模型调用——纯正则启发式，判错代价只是一次普通回复。

/** 明确需要动脑的信号：提问/请求/任务/看图 */
const DEEP_RE = /[?？]|(?:帮我|请问|怎么|为什么|啥|什么|如何|能不能|可不可以|会不会|是不是|解释|讲讲|说说|分析|查|搜|翻译|写|算|总结|推荐|建议|几点|多少|哪个|谁)|\[CQ:(?:image|record|video|json)/;

/** 只剩标点/符号/空白（连一个实词都没有）：单独的"？""。。。"只是戳一下，不算提问 */
const NO_CONTENT_RE = /^[\s\p{P}\p{S}\p{C}]+$/u;

/** 寒暄词元（可 1~3 段拼接：好呀好呀 / 收到收到 / 哈哈哈+笑死我了） */
const GREET_UNIT = String.raw`(?:[嗯噢哦喔额诶哈嘿嘻]{1,12}|好(?:的|呀|啊|嘞|滴)?|行(?:的|吧)?|收到+|了解|ok|okk|fine|lol|6+|草|笑死(?:我了?)?|在吗|在么|晚安|早安|早上好|中午好|下午好|晚上好|来了|走了|拜拜)`;
const GREET_RE = new RegExp(`^${GREET_UNIT}(?:${GREET_UNIT}){0,3}$`, 'i');

/**
 * 判定一条入站消息该用哪档思考。
 * @param {string} text 已剥离 CQ 码可视文本或含码原文均可
 * @returns {'light'|'deep'}
 */
export function classifyThinking(text) {
  const s0 = String(text ?? '').trim();
  if (!s0) return 'light';
  // 长文本默认深想；无实词的纯符号先判掉（单独的"？"不算提问）
  if (s0.length >= 20) return 'deep';
  if (NO_CONTENT_RE.test(s0)) return 'light';
  if (DEEP_RE.test(s0)) return 'deep';
  // 剥掉标点/符号/表情与语气尾字（呀/啊/啦…），再看剩下的是不是寒暄词元的拼接
  const s = s0.replace(/[\s\p{P}\p{S}]+/gu, '').replace(/(?:呀|啊|哟|噢|哦|喔|嘛|呢|吧|哒|哩|嘞|啦)+$/,'');
  if (!s) return 'light';
  return GREET_RE.test(s) ? 'light' : 'deep';
}

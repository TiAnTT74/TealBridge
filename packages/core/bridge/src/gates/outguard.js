// src/gates/outguard.js
// 出站 4-gram 相似度拦截闸门与敏感信息扫描模块

const E_RULES = [
  { kind: 'password', re: /\bbhsp-[a-z0-9]{4,}\b/i, label: '控制台密码' },
  { kind: 'password', re: /密码\s*(是|为|就是|[:：])\s*\S{3,}/, label: '密码说明' },
  { kind: 'path', re: /[A-Za-z]:\\[^\s，。！？、"'）)]{2,}/, label: '本机路径' },
  { kind: 'path', re: /\/d\/harness/i, label: '本机路径' },
  { kind: 'path', re: /harness\s*deepseek/i, label: '本机路径' },
  { kind: 'key', re: /\bsk-[A-Za-z0-9]{16,}\b/, label: '密钥' },
  { kind: 'internal', re: /\binner-life\b/i, label: '插件内部名' },
  { kind: 'internal', re: /\b(mood|desires|schedule|console-lock|handoffs)\.(json|js|jsonl)\b/i, label: '内部文件名' },
];

/** 敏感信息硬拦截扫描 */
export function scanSensitive(text) {
  const s = String(text || '');
  if (!s) return null;
  for (const r of E_RULES) {
    const m = s.match(r.re);
    if (m) return { kind: r.kind, label: r.label, match: String(m[0]).slice(0, 40) };
  }
  return null;
}

/** 提取文本的 n-gram 字符集合（去空去标点） */
export function overlapGrams(text, n = 4) {
  const clean = String(text || '').replace(/[\s，。、！？,.'"“”‘’…—～~()（）\[\]【】]/g, '');
  const set = new Set();
  for (let i = 0; i + n <= clean.length; i += 1) {
    set.add(clean.slice(i, i + n));
  }
  return set;
}

/** 覆盖率：text 的 n-gram 有多少比例出现在 ref 里（0~1） */
export function overlapContain(text, ref, n = 4) {
  const A = overlapGrams(text, n);
  const B = overlapGrams(ref, n);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) {
    if (B.has(g)) hit += 1;
  }
  return hit / A.size;
}

/** 一次性检测生成文本与参考示例及最近历史回复的最大重合度 */
export function checkOutboundOverlap(text, { voiceExamples = [], recentSentHistory = [] } = {}) {
  const s = String(text || '').trim();
  if (!s) return { hit: false, reason: null, score: 0 };

  // 1. 检查是否与提示词示例句撞车（阈值 0.60）
  const exRef = voiceExamples.join('');
  const exScore = exRef ? overlapContain(s, exRef) : 0;
  if (exScore >= 0.60) {
    return {
      hit: true,
      kind: 'example',
      score: exScore,
      threshold: 0.60,
      reason: `与提示词示例重合度过高(${(exScore * 100).toFixed(1)}% >= 60%)`
    };
  }

  // 2. 检查是否与最近 8 条已发回复撞车（阈值 0.45）
  let maxOldScore = 0;
  let hitOldMsg = '';
  const recentSlice = recentSentHistory.slice(-8);
  for (const old of recentSlice) {
    const score = overlapContain(s, old);
    if (score > maxOldScore) {
      maxOldScore = score;
      hitOldMsg = old;
    }
  }

  if (maxOldScore >= 0.45) {
    return {
      hit: true,
      kind: 'history',
      score: maxOldScore,
      threshold: 0.45,
      hitMsg: hitOldMsg,
      reason: `与最近说过的话重合度过高(${(maxOldScore * 100).toFixed(1)}% >= 45%)`
    };
  }

  return {
    hit: false,
    score: Math.max(exScore, maxOldScore),
    reason: null
  };
}

/** 中文虚词/高频字：参与这些字组成的双字组不算「特征词」，避免"觉得/丢人"这类巧合误伤 */
const COMMON_CHARS = new Set('的了呢吧啊呀哦吗嘛我你他她它是在有不都也很还就这那个么什怎样要会说想没到过得地着把被给对从和与'.split(''));

/** 提取「特征双字组」：两字都不是高频虚词，才视为有辨识度的内容词 */
function contentBigrams(text) {
  const clean = String(text || '').replace(/[\s，。、！？,.'"“”‘’…—～~()（）\[\]【】]/g, '');
  const set = new Set();
  for (let i = 0; i + 2 <= clean.length; i++) {
    const a = clean[i];
    const b = clean[i + 1];
    if (COMMON_CHARS.has(a) || COMMON_CHARS.has(b)) continue;
    set.add(a + b);
  }
  return set;
}

/**
 * 私密记忆泄漏检测（2026-10-26 新增）
 *
 * 背景：私聊/群聊记忆改成双向互通后，她在群里「知道」主人私聊说过的事。
 * 但「知道」不等于「能说」。提示词约束只能降低概率，不能归零 —— 所以这里做一层
 * 技术兜底：把召回到的私聊记忆原文当素材，检查即将发出去的群聊回复有没有复述它。
 *
 * 两路判据，命中任一即拦：
 *   ① 近似复述：4-gram 覆盖率 ≥ 0.42（原样或轻微改写）
 *   ② 特征词重合：共享 ≥4 个特征双字组，且占回复特征词 30% 以上
 *      （覆盖"我朋友去钓鱼，空军了，说很丢人"这类换主语、抽词的变相透露）
 *
 * 阈值偏严：宁可偶尔误伤让她重说一句，也不要漏出去 —— 误伤只是"这条没发出去"，
 * 漏出去是不可撤回的。
 *
 * @param {string} reply 即将发送的回复
 * @param {string[]} secretTexts 本轮召回到的私聊记忆原文
 */
export function checkPrivateLeak(reply, secretTexts, { n = 4, threshold = 0.42, minLen = 12 } = {}) {
  const s = String(reply || '').trim();
  if (!s || !Array.isArray(secretTexts) || !secretTexts.length) {
    return { leak: false, score: 0, hit: '', reason: '' };
  }
  // 太短的回复没有足够 n-gram 判断，放行（"嗯""哈哈"这类本来也装不下秘密）
  const clean = s.replace(/[\s，。、！？,.'"“”‘’…—～~()（）\[\]【】]/g, '');
  if (clean.length < minLen) return { leak: false, score: 0, hit: '', reason: '' };

  const replyBigrams = contentBigrams(s);

  let maxScore = 0;
  let hitText = '';
  let hitReason = '';

  for (const secret of secretTexts) {
    const ref = String(secret || '').trim();
    if (!ref) continue;
    const refClean = ref.replace(/[\s，。、！？,.'"“”‘’…—～~()（）\[\]【】]/g, '');
    // 秘密本身太短（如"晚安"）没有判断价值，跳过，否则全是误伤
    if (refClean.length < 8) continue;

    // 判据①：近似复述
    const score = overlapContain(s, ref, n);
    if (score >= threshold && score > maxScore) {
      maxScore = score;
      hitText = ref;
      hitReason = `近似复述(${(score * 100).toFixed(0)}%)`;
    }

    // 判据②：特征词重合（换说法也逃不掉）
    const secretBigrams = contentBigrams(ref);
    if (secretBigrams.size >= 4 && replyBigrams.size >= 4) {
      let shared = 0;
      for (const g of replyBigrams) if (secretBigrams.has(g)) shared++;
      const ratio = shared / replyBigrams.size;
      if (shared >= 4 && ratio >= 0.30) {
        // 换算成 0~1 的可比分数
        const kwScore = Math.min(0.99, 0.42 + ratio * 0.5);
        if (kwScore > maxScore) {
          maxScore = kwScore;
          hitText = ref;
          hitReason = `特征词重合(${shared}个/${(ratio * 100).toFixed(0)}%)`;
        }
      }
    }
  }

  const leak = maxScore > 0;
  return {
    leak,
    score: maxScore,
    hit: leak ? hitText.slice(0, 60) : '',
    reason: leak ? hitReason : ''
  };
}

/** 生成无示例重写提示词（剥除一切示范句，强制要求依据当前具体情境发言） */
export function buildRewritePrompt(originalSysPrompt) {
  const marker = '【说话的样式，照这个来】';
  const i = String(originalSysPrompt || '').indexOf(marker);
  if (i < 0) {
    return `${originalSysPrompt}\n\n【注意：刚才那句和套话撞车作废了】这次别参照任何固定例句，只根据眼前的具体事情用自己的话简短自然地回答！`;
  }
  const head = String(originalSysPrompt).slice(0, i);
  const tail = String(originalSysPrompt).slice(i).split('\n\n').slice(1).join('\n\n');
  return `${head}【这次不给示例】别参照任何完整句、也别参照你自己说过的话。`
    + `只用当前事件里的具体内容说你自己的话；`
    + `可以短、可以有毛刺、可以只回一句，但必须是针对眼前这事真实的反应。`
    + (tail ? `\n\n${tail}` : '');
}

// ── 越界闸（借鉴溟月 sender-越界闸：群聊恋人称呼拦截，判错一律放行）────────
// 群聊里她的文本若带恋人称呼/求爱/独占口气，这条不发并留痕；私聊与主人永不拦。
// 与 looksMisattributed（social.js，入站怀疑标记）是一对：那边记嫌疑人，这边守出站口。
//
// 规则设计（2026-10-31 检阅返工版）：每条 BLOCK 规则带 unless 豁免组——
//   放行转述与讨论（"她老公""老公梗""宝贝们"），只拦直接称呼与表白；
//   "喜欢你+宾语"（喜欢你这个表情包/喜欢你发的梗）不算表白。方向仍是宁可漏，不吞她的话。
const BOUNDARY_RULES = [
  {
    kind: 'lover-address',
    re: /(?:老公|老婆|相公|娘子|宝贝儿?|亲爱的|honey|darling)/i,
    // 豁免：第三人转述（她老公/她宝贝）、讨论（的老公/老公梗）、群体称呼（老公们/宝贝们/亲爱的朋友们）
    unless: /(?:她|他|它)的?(?:老公|老婆|相公|娘子|宝贝儿?)|(?:的|叫|说|论|提)(?:老公|老婆|相公|娘子|宝贝儿?|亲爱的)|(?:老公|老婆|相公|娘子)们|(?:宝贝儿?|亲爱的)[^，。！？!~～\s]{0,3}们|(?:老公|老婆|相公|娘子|宝贝儿?)(?:梗|级|粉|文化|话)/i
  },
  {
    kind: 'confess',
    re: /(?:喜\s*欢\s*你|爱\s*你|嫁给我|娶你|娶我|做我(?:的)?(?:男|女)朋友|当我(?:的)?(?:男|女)朋友|跟我(?:在)?一起(?:吧|吗|呗|好不好)?|处对象|表白你)/,
    // 豁免：喜欢/爱你 + 宾语（你这个表情包/你发的梗）；跟我一起 + 日常动词
    unless: /(?:喜\s*欢\s*你|爱\s*你)\s*(?:的|这|那|种|个|说|唱|写|画|发|弄|整|搞|拍|做|录|剪)|(?:跟我(?:在)?一起)(?:玩|吃|去|看|打|聊|做|干)/
  },
  {
    kind: 'exclusive',
    re: /(?:你\s*只\s*能\s*(?:是|属于)|你\s*是\s*我\s*一\s*个\s*人\s*的|你\s*只\s*属\s*于\s*我|只\s*许\s*叫|别\s*人\s*不\s*准)/
  }
];

/**
 * 群聊出站越界检测。命中返回 { block: true, kind, hit }，未命中返回 { block: false }。
 * 判错代价不对称：漏一句出去是不可撤回的事故，误拦只是少说一句话——
 * 但调用方约定"闸门异常一律放行"，所以这里绝不抛错。
 */
export function scanBoundary(text) {
  const s = String(text || '');
  if (!s) return { block: false };
  for (const rule of BOUNDARY_RULES) {
    const m = s.match(rule.re);
    if (m && !(rule.unless && rule.unless.test(s))) {
      return { block: true, kind: rule.kind, hit: m[0].slice(0, 20) };
    }
  }
  return { block: false };
}

// 人格卡（roles/<名称>.md）的解析与「按仿真模式取用」。
//
// 为什么要分模式：
//   一代仿真（reserved）用空格分条、用 [SILENT] 表示沉默；
//   二代仿真（reserved2）必须用工具发言（qq_send_message 的数组分条），没有 [SILENT]。
//   同一张人格卡被两种模式共用时，一代专属指令会与二代工具协议冲突。
// 以前靠 currentRoleHintV2() 对正文做「逐行猜测 + 正则过滤」，既容易误伤又说不清边界。
//
// 现在改为显式标记：在标题里写模式，桥接只取当前模式适用的小节。
//   ## 表情包体系 〔二代〕      → 只在 reserved2 注入
//   ## 分条方式 〔一代〕        → 只在 reserved/chat 注入
//   ## 你是谁                   → 两种模式都注入
// 标记会在注入前从标题里去掉，模型看到的始终是干净的小节标题。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ROLE_INJECT_MODES = ['v1', 'v2'];

// 锁定标记：包含 `〔锁定〕` / `[lock]` 的小节标题（以及核心身份节）受哈希防篡改校验保护
const LOCK_TAG_RE = /[\[〔（(]\s*(?:锁定|lock|contract)\s*[\]〕）)]/i;

// 模式标记：`〔二代〕` / `[v2]` / `（reserved2）` 等写法都认。
const MODE_TAGS = [
  { mode: 'v2', re: /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi },
  { mode: 'v1', re: /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi },
];

function detectMode(heading) {
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    if (tag.re.test(heading)) return tag.mode;
  }
  return 'all';
}

function stripModeTags(heading) {
  let out = String(heading);
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    out = out.replace(tag.re, '');
  }
  return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

const PRIVATE_SECTION_TAG_RE = /[\[\uFF3B〔【（(]\s*(?:私密|私聊专属|private|owner[-_]?only)\s*[\]\uFF3D〕】）)]/i;

/**
 * 按标题把人格卡拆成小节。
 * @param {string} text
 * @param {{ failClosedPrivateFence?: boolean }} [opts]
 * @returns {{mode: 'all'|'v1'|'v2', level?: number, heading: string|null, rawHeading?: string|null, lines: string[]}[]}
 */
export function parseRoleSections(text, { failClosedPrivateFence = false } = {}) {
  let src = String(text ?? '');
  if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1);
  const rawLines = src.split('\n');
  const sections = [];
  let current = null;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let privateAncestorLevel = 0;

  const hasClosingFence = (startIdx, ch, len) => {
    for (let j = startIdx + 1; j < rawLines.length; j += 1) {
      const c = rawLines[j].replace(/\r$/, '');
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(c);
      if (m && m[1][0] === ch && m[1].length >= len) return true;
    }
    return false;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const cleanLine = line.replace(/\r$/, '');
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(cleanLine);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!inFence) {
        // 非私密上下文：仅当后文存在闭合围栏时进入代码块，避免未闭合围栏误吞后续普通标题；
        // 私密祖先激活且开启 failClosedPrivateFence 时：未闭合围栏强制保持围栏态至 EOF，防止后续假标题提前结束私密节。
        if (hasClosingFence(i, ch, len) || (failClosedPrivateFence && privateAncestorLevel > 0)) {
          inFence = true;
          fenceChar = ch;
          fenceLen = len;
        }
      } else if (ch === fenceChar && len >= fenceLen && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(cleanLine)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      if (!current) {
        current = { mode: 'all', level: 0, heading: null, rawHeading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const heading = !inFence ? /^ {0,3}(#{1,6})\s+(.*)$/.exec(cleanLine) : null;
    if (!heading) {
      if (!current) {
        current = { mode: 'all', level: 0, heading: null, rawHeading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const lvl = heading[1].length;
    const rawHeading = heading[2].trim();
    if (failClosedPrivateFence) {
      if (privateAncestorLevel > 0 && lvl <= privateAncestorLevel) {
        privateAncestorLevel = 0;
      }
      if (privateAncestorLevel === 0 && PRIVATE_SECTION_TAG_RE.test(rawHeading.normalize('NFKC'))) {
        privateAncestorLevel = lvl;
      }
    }
    const title = stripModeTags(rawHeading);
    current = {
      mode: detectMode(rawHeading),
      level: heading[1].length,
      heading: title,
      rawHeading,
      lines: [`${heading[1]} ${title}`],
    };
    sections.push(current);
  }
  return sections;
}

/**
 * 取出某次仿真真正要注入的人格文本（已去掉模式标记）。
 * @param {'v1'|'v2'} mode
 */
export function selectRoleText(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text)
    .filter((section) => section.mode === 'all' || section.mode === want)
    .map((section) => section.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 报告每个小节在当前模式下是否会被注入，供控制台预览。
 * @param {'v1'|'v2'} mode
 */
export function roleSectionReport(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text).map((section) => ({
    heading: section.heading ?? '(开头部分)',
    mode: section.mode,
    injected: section.mode === 'all' || section.mode === want,
    chars: section.lines.join('\n').trim().length,
  }));
}

/** 统计各模式的字符数，用于控制台提示「去掉另一模式的专属小节后还剩多少」。 */
export function roleCharStats(text) {
  const source = String(text ?? '');
  const sections = parseRoleSections(source);
  const sum = (list) => list.reduce((total, section) => total + section.lines.join('\n').trim().length, 0);
  return {
    total: source.length,
    common: sum(sections.filter((section) => section.mode === 'all')),
    v1Only: sum(sections.filter((section) => section.mode === 'v1')),
    v2Only: sum(sections.filter((section) => section.mode === 'v2')),
    v1: selectRoleText(source, 'v1').length,
    v2: selectRoleText(source, 'v2').length,
  };
}

// 一代仿真遗留指令：未加模式标记时，这些行在二代下会被兜底过滤。
// 正确做法是给所在小节加上 〔一代〕 标记。
export const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;

function normalizeLockedHeadingKey(heading) {
  return String(heading || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isLockedRoleSection(sec) {
  if (!sec?.heading) return false;
  return LOCK_TAG_RE.test(sec.lines?.[0] || '') || /^一、/.test(sec.heading) || /安全|红线|保密锁|严禁/.test(sec.heading);
}

function analyzeLockedSections(text) {
  const entries = [];
  const hashes = {};
  const countsByKey = new Map();
  const duplicateHeadings = [];
  for (const sec of parseRoleSections(text)) {
    if (!isLockedRoleSection(sec)) continue;
    const normKey = normalizeLockedHeadingKey(sec.heading);
    const prevCount = countsByKey.get(normKey) || 0;
    countsByKey.set(normKey, prevCount + 1);
    if (prevCount === 1) duplicateHeadings.push(sec.heading);
    const norm = sec.lines.join('\n').replace(/\r\n/g, '\n').trim();
    const hashPayload = sec.mode === 'all' ? norm : `[mode:${sec.mode}]\n${norm}`;
    const hash = crypto.createHash('sha256').update(hashPayload, 'utf8').digest('hex').slice(0, 16);
    entries.push({ heading: sec.heading, normKey, mode: sec.mode, hash });
    if (!(sec.heading in hashes)) hashes[sec.heading] = hash;
  }
  return { entries, hashes, countsByKey, duplicateHeadings };
}

/** 计算人格卡受锁小节（带 `〔锁定〕` / `[lock]` 标记或核心身份/安全条款段）的 SHA16 摘要，防篡改。 */
export function computeLockedSectionHashes(text) {
  return analyzeLockedSections(text).hashes;
}

/**
 * 校验编辑前后受锁小节是否遭到非授权改动：
 * 1) 拒绝重复的受锁标题（防止前置恶意同名节 + 尾部原节诱饵覆盖）；
 * 2) 校验原有受锁节内容哈希完全一致；
 * 3) 拒绝私自新增受锁类标题（防止注入新的「安全/红线」后门节）。
 */
export function validateLockedSections(beforeText, afterText) {
  const before = analyzeLockedSections(beforeText);
  const after = analyzeLockedSections(afterText);
  const violations = [];
  for (const dup of after.duplicateHeadings) {
    violations.push(`duplicate:${dup}`);
  }
  const beforeByKey = new Map();
  for (const e of before.entries) {
    if (!beforeByKey.has(e.normKey)) beforeByKey.set(e.normKey, e);
  }
  const afterByKey = new Map();
  for (const e of after.entries) {
    if (!afterByKey.has(e.normKey)) afterByKey.set(e.normKey, e);
  }
  for (const [key, b] of beforeByKey.entries()) {
    const a = afterByKey.get(key);
    if (!a || a.hash !== b.hash || a.mode !== b.mode) violations.push(b.heading);
  }
  for (const [key, a] of afterByKey.entries()) {
    if (!beforeByKey.has(key)) violations.push(`added:${a.heading}`);
  }
  return { ok: violations.length === 0, violations, lockedCount: beforeByKey.size };
}

function readContractBaselineStrict(baselineFile) {
  if (!baselineFile || !fs.existsSync(baselineFile)) {
    return { state: 'missing', data: null, error: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.roles || typeof raw.roles !== 'object') {
      return { state: 'corrupt', data: null, error: '基线结构无效' };
    }
    return { state: 'ok', data: raw, error: null };
  } catch (err) {
    return { state: 'corrupt', data: null, error: err?.message || '基线 JSON 解析失败' };
  }
}

/** 读取持久化人设契约基线文件（roles/<name> 受锁段 SHA16 映射） */
export function loadContractBaseline(baselineFile) {
  const r = readContractBaselineStrict(baselineFile);
  return r.state === 'ok' ? r.data : null;
}

/** 写入/更新人设契约基线（原子写盘） */
export function saveContractBaseline(baselineFile, roleName, roleText) {
  const analysis = analyzeLockedSections(roleText);
  if (analysis.duplicateHeadings.length > 0) {
    throw new Error(`人设包含重复的受锁小节标题：${analysis.duplicateHeadings.join('、')}`);
  }
  const existing = loadContractBaseline(baselineFile) || { version: 2, roles: {} };
  if (!existing.roles || typeof existing.roles !== 'object') existing.roles = {};
  existing.version = 2;
  existing.roles[String(roleName || 'default')] = {
    updatedAt: new Date().toISOString(),
    sections: analysis.hashes,
    ordered: analysis.entries.map((e) => ({ heading: e.heading, normKey: e.normKey, mode: e.mode, hash: e.hash })),
  };
  fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
  const tmp = `${baselineFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(existing, null, 2), 'utf8');
  fs.renameSync(tmp, baselineFile);
  return existing.roles[String(roleName || 'default')];
}

/**
 * 基于持久化契约基线校验人设编辑（防止基线文件外的人设被悄悄篡改后再借正常编辑覆盖）。
 * - 若基线文件已存在但损坏/不可读：Fail-Closed 直接拒绝，绝不静默按当前文本重建；
 * - 若首次尚未建立基线（文件缺失或该角色尚未登记），按 beforeText 初始化基线后再校验。
 */
export function validateRoleWithBaseline({ baselineFile, roleName, beforeText, afterText }) {
  const memCheck = validateLockedSections(beforeText, afterText);
  if (!memCheck.ok) return memCheck;
  if (!baselineFile) return memCheck;

  const strict = readContractBaselineStrict(baselineFile);
  if (strict.state === 'corrupt') {
    return {
      ok: false,
      violations: [`baseline_corrupt:${strict.error || 'unreadable'}`],
      lockedCount: memCheck.lockedCount,
      baselineChecked: true,
      reason: 'baseline_corrupt',
    };
  }

  let record = strict.data?.roles?.[String(roleName || 'default')] || null;
  if (!record || !record.sections || typeof record.sections !== 'object') {
    record = saveContractBaseline(baselineFile, roleName, beforeText);
  }
  const after = analyzeLockedSections(afterText);
  const violations = [];
  for (const dup of after.duplicateHeadings) {
    violations.push(`duplicate:${dup}`);
  }
  const expectedByKey = new Map();
  if (Array.isArray(record.ordered) && record.ordered.length > 0) {
    for (const item of record.ordered) {
      expectedByKey.set(item.normKey || normalizeLockedHeadingKey(item.heading), {
        heading: item.heading,
        mode: item.mode || 'all',
        hash: item.hash,
      });
    }
  } else {
    for (const [heading, hash] of Object.entries(record.sections)) {
      expectedByKey.set(normalizeLockedHeadingKey(heading), { heading, mode: 'all', hash });
    }
  }
  const afterByKey = new Map();
  for (const e of after.entries) {
    if (!afterByKey.has(e.normKey)) afterByKey.set(e.normKey, e);
  }
  for (const [key, exp] of expectedByKey.entries()) {
    const a = afterByKey.get(key);
    if (!a || a.hash !== exp.hash || (exp.mode && a.mode !== exp.mode)) violations.push(exp.heading);
  }
  for (const [key, a] of afterByKey.entries()) {
    if (!expectedByKey.has(key)) violations.push(`added:${a.heading}`);
  }
  return {
    ok: violations.length === 0,
    violations,
    lockedCount: expectedByKey.size,
    baselineChecked: true,
  };
}

/**
 * 群聊/非主人私聊/外部渠道人设脱敏裁剪：
 * 1) NFKC 归一化识别 `〔私密〕` / `［私密］` / `【私密】` / `[private]` / `[owner_only]`（含全角拉丁字符）；
 * 2) 按标题层级级联剥离：命中 `## ... 〔私密〕` 后，其下所有 `###`/`####` 子小节一并剥离，直至遇到同级或更高级标题。
 */
function isPrivateHeadingSection(sec) {
  if (!sec?.heading) return false;
  const head = String(sec.rawHeading || sec.lines[0] || '').normalize('NFKC');
  return PRIVATE_SECTION_TAG_RE.test(head);
}

export function stripPrivateRoleSections(text) {
  const kept = [];
  let privateAncestorLevel = 0;
  for (const sec of parseRoleSections(text, { failClosedPrivateFence: true })) {
    const lvl = Number(sec.level || 0);
    if (lvl > 0 && privateAncestorLevel > 0 && lvl <= privateAncestorLevel) {
      privateAncestorLevel = 0;
    }
    if (privateAncestorLevel > 0) {
      continue;
    }
    if (lvl > 0 && isPrivateHeadingSection(sec)) {
      privateAncestorLevel = lvl;
      continue;
    }
    kept.push(sec);
  }
  return kept
    .map((sec) => sec.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

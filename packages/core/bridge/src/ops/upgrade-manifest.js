// src/ops/upgrade-manifest.js
// 无损大版本升级与失败自动回滚核心库（零依赖，供本机与开源版 TealBridge 共用）
// 铁律：
//   1. 用户数据区（config.json / state/ / data/ / roles/ / memes/ / stickers/ / memory/ / .env）绝对禁止覆盖或删除；
//   2. 落盘前先核对 SHA-256 清单与可选 Ed25519 签名，发现越界路径或哈希不符直接拒收（0 字节改动）；
//   3. 替换前把所有将被改动的文件原样备份并写回滚账本（rollback-journal.json）；
//   4. 升级后执行 postCheck（语法校验 / 活体健康检查），任何失败自动一键回滚恢复原版。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const UPGRADE_SCHEMA = 'tealbridge-upgrade-v1';

/** 绝不允许被升级包覆盖或删除的用户个人数据路径（兼容单目录与开源版 monorepo 嵌套目录） */
export const PRESERVED_USER_PATHS = [
  'config.json',
  '.env',
  'settings.json',
  '.client-token',
  '.client-pid',
  '.install-meta.json',
  'ui.custom.html',
  'state',
  'data',
  'roles',
  'memes',
  'stickers',
  'memory',
  'logs',
  'tmp',
  'backups',
  'browser-profile',
  'client-profile',
  'webview2-profile',
];

const ALWAYS_PRESERVED_BASENAMES = new Set([
  'config.json',
  '.env',
  'settings.json',
  '.client-token',
  '.client-pid',
  '.install-meta.json',
  'ui.custom.html',
]);

const ALWAYS_PRESERVED_DIRS = new Set([
  'state',
  'data',
  'memes',
  'stickers',
  'logs',
  'tmp',
  'backups',
  'browser-profile',
  'client-profile',
  'webview2-profile',
]);

const IGNORED_BUILD_SEGMENTS = new Set([
  'node_modules', '.git', '.venv', '__pycache__',
  ...ALWAYS_PRESERVED_DIRS,
  ...ALWAYS_PRESERVED_BASENAMES,
]);

export function normalizeRelPath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return '';
  for (const seg of parts) {
    if (seg === '.' || seg === '..' || /^[A-Za-z]:$/.test(seg) || seg.includes('\0')) {
      throw new Error(`非法升级路径（禁止目录穿越或绝对路径）：${relPath}`);
    }
  }
  return parts.join('/');
}

export function isPreservedUserPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  if (/\.bak-|\.tmp-/i.test(norm)) return true;
  const parts = norm.toLowerCase().split('/');
  const base = parts[parts.length - 1];
  if (ALWAYS_PRESERVED_BASENAMES.has(base)) return true;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    const prev = i > 0 ? parts[i - 1] : '';
    if (ALWAYS_PRESERVED_DIRS.has(seg)) return true;
    // src/memory 属于核心源码目录；其余层级（如 memory/、data/memory/、bridge/memory/）均为用户记忆数据
    if (seg === 'memory' && prev !== 'src') return true;
    // packages/core/bridge/roles 为内置默认模板，其余所有 roles 目录均视为用户人设数据
    if (seg === 'roles' && !(parts[0] === 'packages' && parts[1] === 'core' && parts[2] === 'bridge' && i === 3)) {
      return true;
    }
  }
  return false;
}

export function computeFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalManifestBody(manifest) {
  return JSON.stringify({
    schema: manifest.schema,
    version: manifest.version,
    createdAt: manifest.createdAt,
    files: manifest.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
  });
}

/** 为待发布升级包目录生成 SHA-256 校验清单（自动排除用户数据与备份文件） */
export function buildUpgradeManifest({ sourceDir, version = '0.0.0', includeRoots = null } = {}) {
  const absRoot = path.resolve(sourceDir);
  if (!fs.existsSync(absRoot)) throw new Error(`升级源目录不存在：${absRoot}`);
  const files = [];

  const walk = (dir, relBase = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === 'upgrade-manifest.json') continue;
      if (!relBase && IGNORED_BUILD_SEGMENTS.has(ent.name.toLowerCase())) continue;
      if (/\.bak-/i.test(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (!relBase && Array.isArray(includeRoots) && includeRoots.length > 0 && !includeRoots.includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_BUILD_SEGMENTS.has(ent.name.toLowerCase()) || isPreservedUserPath(rel)) continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        if (isPreservedUserPath(rel)) continue;
        const st = fs.statSync(full);
        files.push({ path: rel, size: st.size, sha256: computeFileSha256(full) });
      }
    }
  };
  walk(absRoot);
  files.sort((a, b) => a.path.localeCompare(b.path));

  const manifest = {
    schema: UPGRADE_SCHEMA,
    version: String(version || '0.0.0'),
    createdAt: new Date().toISOString(),
    fileCount: files.length,
    files,
  };
  manifest.manifestSha256 = crypto.createHash('sha256').update(canonicalManifestBody(manifest), 'utf8').digest('hex');
  return manifest;
}

/** 可选：使用 Ed25519 私钥对升级清单签名 */
export function signUpgradeManifest(manifest, privateKeyPem) {
  const sig = crypto.sign(null, Buffer.from(canonicalManifestBody(manifest), 'utf8'), privateKeyPem).toString('base64');
  return { ...manifest, signature: sig };
}

/** 落盘前完整核验升级包（清单格式、必填 manifestSha256、可选/强制 Ed25519 签名、用户数据隔离、逐文件 SHA-256） */
export function verifyStagedPackage({ packageDir, manifest = null, publicKeyPem = '', requireSignature = false } = {}) {
  const absPkg = path.resolve(packageDir);
  if (!fs.existsSync(absPkg)) return { ok: false, reason: 'package_dir_missing' };
  const trimmedPub = String(publicKeyPem || '').trim();
  if (requireSignature && !trimmedPub) {
    return { ok: false, reason: 'signature_verify_error', detail: '已启用验签但公钥为空' };
  }
  let mf = manifest;
  if (!mf) {
    const mfPath = path.join(absPkg, 'upgrade-manifest.json');
    if (!fs.existsSync(mfPath)) return { ok: false, reason: 'manifest_missing' };
    try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { return { ok: false, reason: 'manifest_invalid_json' }; }
  }
  if (!mf || mf.schema !== UPGRADE_SCHEMA || !Array.isArray(mf.files) || mf.files.length === 0) {
    return { ok: false, reason: 'manifest_schema_invalid' };
  }
  const expectedDigest = crypto.createHash('sha256').update(canonicalManifestBody(mf), 'utf8').digest('hex');
  if (!mf.manifestSha256 || String(mf.manifestSha256).toLowerCase() !== expectedDigest) {
    return { ok: false, reason: 'manifest_digest_mismatch' };
  }
  if (trimmedPub || requireSignature) {
    if (!mf.signature) return { ok: false, reason: 'signature_missing' };
    try {
      const okSig = crypto.verify(
        null,
        Buffer.from(canonicalManifestBody(mf), 'utf8'),
        trimmedPub,
        Buffer.from(String(mf.signature), 'base64')
      );
      if (!okSig) return { ok: false, reason: 'signature_invalid' };
    } catch {
      return { ok: false, reason: 'signature_verify_error' };
    }
  }

  for (const item of mf.files) {
    let rel = '';
    try { rel = normalizeRelPath(item?.path); } catch (e) {
      return { ok: false, reason: 'path_traversal', detail: e.message };
    }
    if (isPreservedUserPath(rel)) {
      return { ok: false, reason: 'preserved_user_path_blocked', detail: rel };
    }
    let srcPath = '';
    try { srcPath = assertPathWithinRootNoSymlink(absPkg, rel); } catch (e) {
      return { ok: false, reason: 'symlink_escape_blocked', detail: e.message };
    }
    if (!fs.existsSync(srcPath)) {
      return { ok: false, reason: 'staged_file_missing', detail: rel };
    }
    const actualSha = computeFileSha256(srcPath);
    if (actualSha !== String(item.sha256 || '').toLowerCase()) {
      return { ok: false, reason: 'file_sha256_mismatch', detail: rel };
    }
  }
  return { ok: true, manifest: mf, fileCount: mf.files.length };
}

function isSubPathOrSame(parentDir, childDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childDir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 逐级拒绝符号链接 / Junction，并校验最终落点严格位于 rootDir 内部（防写到目标外） */
export function assertPathWithinRootNoSymlink(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  const absRoot = path.resolve(rootDir);
  const realRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;
  const parts = norm ? norm.split('/') : [];
  let cur = absRoot;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`拒绝跟随符号链接/Junction：${relPath}`);
      }
      const realCur = fs.realpathSync(cur);
      if (!isSubPathOrSame(realRoot, realCur)) {
        throw new Error(`路径越出目标根目录：${relPath}`);
      }
    }
  }
  const finalAbs = path.resolve(absRoot, norm);
  if (!isSubPathOrSame(absRoot, finalAbs)) {
    throw new Error(`路径越出目标根目录：${relPath}`);
  }
  return finalAbs;
}

/** V2.0.0 整仓升级必须齐全的核心运行时文件全集（预检与 postCheck 共用，缺任一文件直接拒收/回滚） */
export const REQUIRED_V2_MONOREPO_CORE_FILES = [
  'packages/core/bridge/src/bridge-core.js',
  'packages/core/bridge/src/message-pipeline.js',
  'packages/core/bridge/src/api/routes/system-routes.js',
  'packages/core/bridge/src/memory/lunar-calendar.js',
  'packages/core/bridge/src/mind/bio-pacing.js',
  'packages/core/bridge/src/ops/diagnostics-zip.js',
  'packages/core/bridge/src/ops/dpapi-secrets.js',
  'packages/core/bridge/src/ops/instance-lock.js',
  'packages/core/bridge/src/ops/send-receipts.js',
  'packages/core/bridge/src/ops/upgrade-manifest.js',
  'packages/core/bridge/scripts/protect-secrets-dpapi.mjs',
  'packages/core/client/server-core.mjs',
  'packages/core/client/ui.html',
  'pure-agy/bridge/src/bridge.js',
  'pure-dsh/bridge/src/bridge.js',
  'pure-agy/client/server.mjs',
  'pure-dsh/client/server.mjs',
];

export function parseSemverParts(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function stripJsCommentsPreserveStrings(source) {
  const s = String(source || '');
  let out = '';
  let i = 0;
  let state = 'code'; // code | single | double | template | line_comment | block_comment
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line_comment'; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block_comment'; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i += 1; continue; }
      if (ch === '"') { state = 'double'; out += ch; i += 1; continue; }
      if (ch === '`') { state = 'template'; out += ch; i += 1; continue; }
      out += ch;
      i += 1;
    } else if (state === 'line_comment') {
      if (ch === '\n') { state = 'code'; out += '\n'; }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') { state = 'code'; out += ' '; i += 2; }
      else { if (ch === '\n') out += '\n'; i += 1; }
    } else if (state === 'single' || state === 'double' || state === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) { out += next; i += 2; continue; }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      i += 1;
    }
  }
  return out;
}

function parseNamedList(rawBlock) {
  const items = [];
  for (const part of String(rawBlock || '').split(',')) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
    if (m) items.push({ imported: m[1], exported: m[2] });
    else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) items.push({ imported: cleaned, exported: cleaned });
  }
  return items;
}

function parseModuleImportsAndExports(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const code = stripJsCommentsPreserveStrings(raw);
  const imports = []; // { spec, named: string[], needDefault: boolean }
  const reExports = []; // { spec, named: [{imported, exported}] | null, star: boolean, starAs: string }
  const localExports = new Set();

  // 1) 静态 import 语句（支持多行花括号、默认+命名、命名空间、副作用导入）
  const importRe = /(?:^|[;\n])\s*import\s+(?:(?<clause>[\s\S]*?)\s+from\s+)?['"](?<spec>[^'"]+)['"]/g;
  for (const m of code.matchAll(importRe)) {
    const spec = m.groups?.spec || '';
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    const clause = String(m.groups?.clause || '').trim();
    const named = [];
    let needDefault = false;
    if (clause) {
      const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
      if (braceMatch) {
        for (const it of parseNamedList(braceMatch[1])) named.push(it.imported);
      }
      const head = clause.replace(/\{[\s\S]*?\}/g, '').replace(/,\s*$/, '').trim();
      if (head && !head.startsWith('*')) {
        needDefault = true;
      }
    }
    imports.push({ spec, named, needDefault });
  }

  // 2) export { ... } from '...' / export * from '...' / export * as ns from '...'
  const reExportNamedRe = /(?:^|[;\n])\s*export\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(reExportNamedRe)) {
    const list = parseNamedList(m[1]);
    const spec = m[2];
    for (const it of list) localExports.add(it.exported);
    if (spec.startsWith('./') || spec.startsWith('../')) {
      reExports.push({ spec, named: list, star: false, starAs: '' });
    }
  }
  const reExportStarAsRe = /(?:^|[;\n])\s*export\s*\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(reExportStarAsRe)) {
    localExports.add(m[1]);
    if (m[2].startsWith('./') || m[2].startsWith('../')) {
      reExports.push({ spec: m[2], named: null, star: false, starAs: m[1] });
    }
  }
  const reExportStarRe = /(?:^|[;\n])\s*export\s*\*\s+from\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(reExportStarRe)) {
    if (m[1].startsWith('./') || m[1].startsWith('../')) {
      reExports.push({ spec: m[1], named: null, star: true, starAs: '' });
    }
  }

  // 3) 本地声明导出
  if (/(?:^|[;\n])\s*export\s+default\b/.test(code)) localExports.add('default');
  for (const m of code.matchAll(/(?:^|[;\n])\s*export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) {
    localExports.add(m[1]);
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*export\s+class\s+([A-Za-z_$][\w$]*)/g)) {
    localExports.add(m[1]);
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    localExports.add(m[1]);
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*export\s+(?:const|let|var)\s*\{([\s\S]*?)\}\s*=/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.split('=')[0].trim();
      const colonIdx = cleaned.lastIndexOf(':');
      const id = (colonIdx >= 0 ? cleaned.slice(colonIdx + 1) : cleaned).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(id)) localExports.add(id);
    }
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*export\s*\{([\s\S]*?)\}(?!\s*from\b)/g)) {
    for (const it of parseNamedList(m[1])) localExports.add(it.exported);
  }

  return { imports, reExports, localExports };
}

/**
 * 静态全量 ESM 依赖图与命名导出链接校验器（纯 Node 零依赖）：
 * 从指定入口集合递归解析全部本地相对模块依赖，核对文件存在性与每一个命名导出，
 * 防止残缺升级包、旧文件残留或跨端混装造成“校验通过却启动失败”。
 */
export function verifyModuleImportGraph(rootDir, entryRelPaths = null) {
  const absRoot = path.resolve(rootDir);
  const defaultEntries = fs.existsSync(path.join(absRoot, 'packages', 'core'))
    ? [
        'pure-agy/bridge/src/bridge.js',
        'pure-dsh/bridge/src/bridge.js',
        'pure-agy/client/server.mjs',
        'pure-dsh/client/server.mjs',
      ]
    : ['src/bridge.js'];
  const entries = (Array.isArray(entryRelPaths) && entryRelPaths.length > 0 ? entryRelPaths : defaultEntries)
    .map((p) => normalizeRelPath(p));

  const parsedCache = new Map();
  const exportCache = new Map();
  const errors = [];
  const visited = new Set();
  let checkedEdges = 0;

  const getParsed = (absFile) => {
    if (!parsedCache.has(absFile)) {
      parsedCache.set(absFile, parseModuleImportsAndExports(absFile));
    }
    return parsedCache.get(absFile);
  };

  const resolveExports = (absFile, stack = new Set()) => {
    if (exportCache.has(absFile)) return exportCache.get(absFile);
    if (stack.has(absFile)) return new Set();
    stack.add(absFile);
    const { localExports, reExports } = getParsed(absFile);
    const all = new Set(localExports);
    for (const re of reExports) {
      if (!re.star) continue;
      const target = path.resolve(path.dirname(absFile), re.spec);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        for (const name of resolveExports(target, stack)) {
          if (name !== 'default') all.add(name);
        }
      }
    }
    stack.delete(absFile);
    exportCache.set(absFile, all);
    return all;
  };

  const walkModule = (absFile) => {
    if (visited.has(absFile)) return;
    visited.add(absFile);
    const relFrom = path.relative(absRoot, absFile).replace(/\\/g, '/');
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      errors.push(`缺失入口或模块文件: ${relFrom}`);
      return;
    }
    let parsed;
    try {
      parsed = getParsed(absFile);
    } catch (e) {
      errors.push(`读取模块失败 (${relFrom}): ${e?.message || e}`);
      return;
    }
    const checkLink = (spec, namedList = [], needDefault = false) => {
      checkedEdges += 1;
      const target = path.resolve(path.dirname(absFile), spec);
      const relTo = path.relative(absRoot, target).replace(/\\/g, '/');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        errors.push(`缺失依赖模块: ${relFrom} -> ${spec} (${relTo})`);
        return;
      }
      if (/\.(?:m?js|cjs)$/i.test(target)) {
        const exportsSet = resolveExports(target);
        if (needDefault && !exportsSet.has('default')) {
          errors.push(`缺失默认导出 default: ${relFrom} -> ${relTo}`);
        }
        for (const name of namedList) {
          if (!exportsSet.has(name)) {
            errors.push(`缺失命名导出 '${name}': ${relFrom} -> ${relTo}`);
          }
        }
        walkModule(target);
      }
    };
    for (const imp of parsed.imports) {
      checkLink(imp.spec, imp.named, imp.needDefault);
    }
    for (const re of parsed.reExports) {
      checkLink(re.spec, Array.isArray(re.named) ? re.named.map((x) => x.imported) : [], false);
    }
  };

  for (const rel of entries) {
    walkModule(path.join(absRoot, rel));
  }

  if (errors.length > 0) {
    return {
      ok: false,
      reason: 'module_graph_invalid',
      checkedFiles: visited.size,
      checkedEdges,
      errors,
      detail: errors.slice(0, 6).join('; '),
    };
  }
  return { ok: true, checkedFiles: visited.size, checkedEdges, errors: [] };
}

/** 整仓模式校验升级包身份、防降级、V2 核心文件全集与全量 ESM 模块依赖图完整性 */
export function verifyMonorepoUpgradePackage({ packageDir, targetDir = '', manifest = null, skipModuleGraph = false } = {}) {
  const absPkg = path.resolve(packageDir);
  const pkgJson = readPkgJsonSafe(absPkg);
  if (!pkgJson || String(pkgJson.name || '').toLowerCase() !== 'tealbridge') {
    return { ok: false, reason: 'package_identity_invalid', detail: '升级包缺少 name="tealbridge" 的根 package.json' };
  }
  const pkgVer = String(manifest?.version || pkgJson.version || '').trim();
  if (!parseSemverParts(pkgVer)) {
    return { ok: false, reason: 'package_version_invalid', detail: `升级包版本号无效：${pkgVer}` };
  }
  if (targetDir) {
    const tgtPkg = readPkgJsonSafe(path.resolve(targetDir));
    const tgtVer = String(tgtPkg?.version || '').trim();
    if (tgtVer && parseSemverParts(tgtVer) && compareSemver(pkgVer, tgtVer) < 0) {
      return { ok: false, reason: 'downgrade_blocked', detail: `升级包版本 (${pkgVer}) 低于目标现有版本 (${tgtVer})，已拒绝降级覆盖` };
    }
  }
  const mfPaths = manifest && Array.isArray(manifest.files)
    ? new Set(manifest.files.map((f) => normalizeRelPath(f.path)))
    : null;
  const missing = REQUIRED_V2_MONOREPO_CORE_FILES.filter((rel) => {
    if (mfPaths && !mfPaths.has(rel)) return true;
    return !fs.existsSync(path.join(absPkg, rel));
  });
  if (missing.length > 0) {
    return { ok: false, reason: 'missing_required_v2_core_files', detail: missing.join(', ') };
  }
  if (!skipModuleGraph) {
    const graphRes = verifyModuleImportGraph(absPkg);
    if (!graphRes.ok) {
      return graphRes;
    }
  }
  return { ok: true, version: pkgVer };
}

/** V2.0.0 合并核心后退役的 V1 幽灵旧文件清单（仅当对应替代文件存在于新清单时才自动清理并纳入回滚账本） */
export const DEFAULT_OBSOLETE_REPLACEMENTS = [
  ['pure-agy/bridge/src/message-pipeline.js', 'packages/core/bridge/src/message-pipeline.js'],
  ['pure-agy/bridge/src/api/routes/system-routes.js', 'packages/core/bridge/src/api/routes/system-routes.js'],
  ['pure-agy/client/ui.html', 'packages/core/client/ui.html'],
  ['pure-dsh/bridge/src/message-pipeline.js', 'packages/core/bridge/src/message-pipeline.js'],
  ['pure-dsh/bridge/src/api/routes/system-routes.js', 'packages/core/bridge/src/api/routes/system-routes.js'],
  ['pure-dsh/client/ui.html', 'packages/core/client/ui.html'],
  ['packages/core/bridge/src/mind/desktop-eye.js', 'packages/core/bridge/src/bridge-core.js'],
  ['packages/core/bridge/src/mind/mood-outbox.js', 'packages/core/bridge/src/bridge-core.js'],
  ['packages/core/client/icon.png', 'packages/core/bridge/public/icon.png'],
];

function readPkgJsonSafe(dirPath) {
  try {
    const f = path.join(dirPath, 'package.json');
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
}

function isValidTealBridgeTargetLayout(absTarget, { isMonorepoPkg = false } = {}) {
  const pkg = readPkgJsonSafe(absTarget);
  const pkgName = String(pkg?.name || '').toLowerCase();
  const hasWorkspaces = Array.isArray(pkg?.workspaces) && pkg.workspaces.length > 0;
  const hasPureAgy = fs.existsSync(path.join(absTarget, 'pure-agy'));
  const hasPureDsh = fs.existsSync(path.join(absTarget, 'pure-dsh'));
  const hasPackagesCore = fs.existsSync(path.join(absTarget, 'packages', 'core'));

  if (isMonorepoPkg) {
    // 整仓升级包严禁误铺到子目录（如 pure-agy / pure-agy/bridge / packages/core/bridge）或无关 Node 项目
    if (pkgName === 'tealbridge' || (hasWorkspaces && (hasPureAgy || hasPureDsh))) return true;
    if (hasPureAgy && hasPureDsh) return true;
    if (hasPackagesCore && (hasPureAgy || hasPureDsh)) return true;
    return false;
  }

  // 单端/轻量测试目录布局：要求含 TealBridge 特征入口或配置，拒绝无关 package.json 目录
  if (pkgName === 'tealbridge' || pkgName.startsWith('@tealbridge/')) return true;
  if (hasPureAgy || hasPureDsh || hasPackagesCore) return true;
  if (fs.existsSync(path.join(absTarget, 'src', 'bridge.js'))) return true;
  if (fs.existsSync(path.join(absTarget, 'bridge', 'src', 'bridge.js'))) return true;
  if (fs.existsSync(path.join(absTarget, 'config.json')) && fs.existsSync(path.join(absTarget, 'src'))) return true;
  return false;
}

function copyFileAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.upg-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

/** 按备份快照与回滚账本一键还原上一版本（严格不动用户数据；校验账本结构与目标一致性，任何备份缺失或删除/恢复失败必须显式报错） */
export function rollbackUpgrade({ targetDir, backupDir, allowTargetMismatch = false } = {}) {
  const absTarget = path.resolve(targetDir);
  const absBackup = path.resolve(backupDir);
  const journalPath = path.join(absBackup, 'rollback-journal.json');
  if (!fs.existsSync(journalPath)) {
    throw new Error(`找不到回滚账本：${journalPath}`);
  }
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (!journal || typeof journal !== 'object' || !Array.isArray(journal.overwritten) || !Array.isArray(journal.added)) {
    throw new Error(`回滚账本格式无效或已损坏（缺少 overwritten / added 数组）：${journalPath}`);
  }
  if (journal.removedObsolete !== undefined && !Array.isArray(journal.removedObsolete)) {
    throw new Error(`回滚账本格式无效（removedObsolete 非数组）：${journalPath}`);
  }
  if (!allowTargetMismatch && journal.targetDir) {
    const recorded = path.resolve(String(journal.targetDir));
    if (recorded.toLowerCase() !== absTarget.toLowerCase()) {
      throw new Error(`回滚账本目标目录不匹配：账本记录为 ${recorded}，当前传入为 ${absTarget}`);
    }
  }
  const restored = [];
  const removed = [];
  const errors = [];

  const restoreList = [
    ...journal.overwritten,
    ...(Array.isArray(journal.removedObsolete) ? journal.removedObsolete : []),
  ];
  const backupHashes = (journal.backupHashes && typeof journal.backupHashes === 'object') ? journal.backupHashes : null;

  for (const rel of restoreList) {
    try {
      const norm = normalizeRelPath(rel);
      if (isPreservedUserPath(norm)) continue;
      const bakFile = path.join(absBackup, 'files', norm);
      const dstFile = assertPathWithinRootNoSymlink(absTarget, norm);
      if (!fs.existsSync(bakFile)) {
        errors.push(`备份文件缺失：${norm}`);
        continue;
      }
      const expectedSha = backupHashes ? String(backupHashes[norm] || '').toLowerCase() : '';
      if (expectedSha) {
        const bakSha = computeFileSha256(bakFile);
        if (bakSha !== expectedSha) {
          errors.push(`备份文件校验损坏（SHA-256 不一致）：${norm}`);
          continue;
        }
      }
      copyFileAtomic(bakFile, dstFile);
      if (expectedSha) {
        const dstSha = computeFileSha256(dstFile);
        if (dstSha !== expectedSha) {
          errors.push(`恢复后目标文件校验不一致（SHA-256 不一致）：${norm}`);
          continue;
        }
      }
      restored.push(norm);
    } catch (e) {
      errors.push(`恢复 ${rel} 失败：${e?.message || e}`);
    }
  }
  for (const rel of (journal.added || [])) {
    try {
      const norm = normalizeRelPath(rel);
      if (isPreservedUserPath(norm)) continue;
      const dstFile = assertPathWithinRootNoSymlink(absTarget, norm);
      if (fs.existsSync(dstFile)) {
        fs.unlinkSync(dstFile);
        removed.push(norm);
      }
    } catch (e) {
      errors.push(`清理新增文件 ${rel} 失败：${e?.message || e}`);
    }
  }

  if (errors.length > 0) {
    const err = new Error(`回滚未完整完成（restored=${restored.length}, removed=${removed.length}, errors=${errors.length}）：${errors.slice(0, 5).join('; ')}`);
    err.rollbackResult = { ok: false, restoredCount: restored.length, removedCount: removed.length, errors, versionRestoredFrom: journal.version || '' };
    throw err;
  }

  return { ok: true, restoredCount: restored.length, removedCount: removed.length, errors: [], versionRestoredFrom: journal.version || '' };
}

/**
 * 执行一次无损升级：
 *   Step 0. 校验目标目录存在、符合 TealBridge 布局且不与升级包目录嵌套/重合
 *   Step 1. 校验升级包清单/签名/路径隔离/无符号链接逃逸/逐文件 SHA-256（失败直接返回，0 字节改动）
 *   Step 2. 备份将被覆盖的旧文件与待清理退役文件，落盘 rollback-journal.json
 *   Step 3. 原子替换目标目录代码文件并清理退役幽灵文件（跳过所有用户数据目录）
 *   Step 4. 执行 postCheck（如语法检查 + 活体健康检查）；失败则自动调用 rollbackUpgrade 恢复原版
 */
export async function applyLosslessUpgrade({
  targetDir,
  packageDir,
  backupDir,
  manifest = null,
  publicKeyPem = '',
  requireSignature = false,
  postCheck = null,
  allowCreate = false,
  skipLayoutCheck = false,
  obsoletePaths = null,
} = {}) {
  const absTarget = path.resolve(targetDir);
  const absPkg = path.resolve(packageDir);
  const absBackup = path.resolve(backupDir);
  const isMonorepoPkg = fs.existsSync(path.join(absPkg, 'packages', 'core'))
    || (fs.existsSync(path.join(absPkg, 'pure-agy')) && fs.existsSync(path.join(absPkg, 'pure-dsh')));

  if (isSubPathOrSame(absPkg, absTarget) || isSubPathOrSame(absTarget, absPkg)) {
    return {
      ok: false,
      phase: 'verify',
      rolledBack: false,
      reason: 'overlapping_paths',
      detail: `源目录与目标目录重合或互相包含：pkg=${absPkg}, target=${absTarget}`,
    };
  }
  if (!fs.existsSync(absTarget)) {
    if (!allowCreate) {
      return {
        ok: false,
        phase: 'verify',
        rolledBack: false,
        reason: 'target_dir_missing',
        detail: `目标目录不存在：${absTarget}（请检查 -TargetDir 是否拼写错误）`,
      };
    }
    fs.mkdirSync(absTarget, { recursive: true });
  } else if (!skipLayoutCheck && !allowCreate && !isValidTealBridgeTargetLayout(absTarget, { isMonorepoPkg })) {
    return {
      ok: false,
      phase: 'verify',
      rolledBack: false,
      reason: 'target_layout_invalid',
      detail: isMonorepoPkg
        ? `目标目录 ${absTarget} 不是 TealBridge 仓库根目录（禁止直接指向 pure-agy / bridge 子目录或无关项目）`
        : `目标目录 ${absTarget} 不像有效的 TealBridge 安装目录（未发现 TealBridge 标识或 bridge 入口）`,
    };
  }

  const check = verifyStagedPackage({ packageDir: absPkg, manifest, publicKeyPem, requireSignature });
  if (!check.ok) {
    return { ok: false, phase: 'verify', rolledBack: false, ...check };
  }

  const tgtIsMonorepo = fs.existsSync(absTarget) && isValidTealBridgeTargetLayout(absTarget, { isMonorepoPkg: true });
  if (tgtIsMonorepo || isMonorepoPkg) {
    const monoCheck = verifyMonorepoUpgradePackage({
      packageDir: absPkg,
      targetDir: fs.existsSync(absTarget) ? absTarget : '',
      manifest: check.manifest,
    });
    if (!monoCheck.ok && !skipLayoutCheck) {
      return { ok: false, phase: 'verify', rolledBack: false, ...monoCheck };
    }
  }

  const manifestPathSet = new Set(check.manifest.files.map((f) => normalizeRelPath(f.path)));
  const resolvedObsolete = [];
  const candidateObsolete = Array.isArray(obsoletePaths)
    ? obsoletePaths.map((p) => [p, null])
    : DEFAULT_OBSOLETE_REPLACEMENTS;
  for (const [obsPath, reqReplacement] of candidateObsolete) {
    const normObs = normalizeRelPath(obsPath);
    if (!normObs || isPreservedUserPath(normObs) || manifestPathSet.has(normObs)) continue;
    if (reqReplacement && !manifestPathSet.has(normalizeRelPath(reqReplacement))) continue;
    const absObs = assertPathWithinRootNoSymlink(absTarget, normObs);
    if (fs.existsSync(absObs) && fs.lstatSync(absObs).isFile()) {
      resolvedObsolete.push(normObs);
    }
  }

  // 落盘前预检所有目标路径不含符号链接/Junction 逃逸
  for (const item of check.manifest.files) {
    const norm = normalizeRelPath(item.path);
    try {
      assertPathWithinRootNoSymlink(absTarget, norm);
    } catch (e) {
      return { ok: false, phase: 'verify', rolledBack: false, reason: 'symlink_escape_blocked', detail: e.message };
    }
  }

  fs.mkdirSync(path.join(absBackup, 'files'), { recursive: true });
  const overwritten = [];
  const added = [];
  const removedObsolete = [];
  const backupHashes = {};
  for (const item of check.manifest.files) {
    const norm = normalizeRelPath(item.path);
    const dstFile = assertPathWithinRootNoSymlink(absTarget, norm);
    if (fs.existsSync(dstFile)) {
      const bakFile = path.join(absBackup, 'files', norm);
      fs.mkdirSync(path.dirname(bakFile), { recursive: true });
      const origSha = computeFileSha256(dstFile);
      fs.copyFileSync(dstFile, bakFile);
      backupHashes[norm] = origSha;
      overwritten.push(norm);
    } else {
      added.push(norm);
    }
  }
  for (const normObs of resolvedObsolete) {
    const dstFile = assertPathWithinRootNoSymlink(absTarget, normObs);
    const bakFile = path.join(absBackup, 'files', normObs);
    fs.mkdirSync(path.dirname(bakFile), { recursive: true });
    const origSha = computeFileSha256(dstFile);
    fs.copyFileSync(dstFile, bakFile);
    backupHashes[normObs] = origSha;
    removedObsolete.push(normObs);
  }

  const journal = {
    schema: UPGRADE_SCHEMA,
    version: check.manifest.version,
    appliedAt: new Date().toISOString(),
    targetDir: absTarget,
    overwritten,
    added,
    removedObsolete,
    backupHashes,
  };
  fs.writeFileSync(path.join(absBackup, 'rollback-journal.json'), JSON.stringify(journal, null, 2), 'utf8');

  try {
    for (const item of check.manifest.files) {
      const norm = normalizeRelPath(item.path);
      const srcFile = assertPathWithinRootNoSymlink(absPkg, norm);
      const dstFile = assertPathWithinRootNoSymlink(absTarget, norm);
      copyFileAtomic(srcFile, dstFile);
    }
    for (const normObs of removedObsolete) {
      const dstFile = assertPathWithinRootNoSymlink(absTarget, normObs);
      if (fs.existsSync(dstFile)) fs.unlinkSync(dstFile);
    }
    if (!skipLayoutCheck && (tgtIsMonorepo || isMonorepoPkg)) {
      const postGraph = verifyModuleImportGraph(absTarget);
      if (!postGraph.ok) {
        throw new Error(`升级后模块依赖链接校验失败：${postGraph.detail}`);
      }
    }
    if (typeof postCheck === 'function') {
      const postRes = await postCheck({ targetDir: absTarget, manifest: check.manifest, backupDir: absBackup });
      if (postRes === false || (postRes && postRes.ok === false)) {
        throw new Error(postRes?.error || postRes?.reason || 'postCheck_failed');
      }
    }
    return {
      ok: true,
      version: check.manifest.version,
      overwrittenCount: overwritten.length,
      addedCount: added.length,
      removedObsoleteCount: removedObsolete.length,
      backupDir: absBackup,
      rolledBack: false,
    };
  } catch (err) {
    let rb = null;
    try {
      rb = rollbackUpgrade({ targetDir: absTarget, backupDir: absBackup });
    } catch (rbErr) {
      return {
        ok: false,
        phase: 'rollback_failed',
        error: err?.message || String(err),
        rollbackError: rbErr?.message || String(rbErr),
        rolledBack: false,
        backupDir: absBackup,
      };
    }
    return {
      ok: false,
      phase: 'post_check_or_apply',
      error: err?.message || String(err),
      rolledBack: true,
      rollback: rb,
      backupDir: absBackup,
    };
  }
}

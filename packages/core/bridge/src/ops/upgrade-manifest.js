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

function parseSemverParts(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** 整仓模式校验升级包身份、防降级与 V2 核心文件全集完整性 */
export function verifyMonorepoUpgradePackage({ packageDir, targetDir = '', manifest = null } = {}) {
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
      copyFileAtomic(bakFile, dstFile);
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
  for (const item of check.manifest.files) {
    const norm = normalizeRelPath(item.path);
    const dstFile = assertPathWithinRootNoSymlink(absTarget, norm);
    if (fs.existsSync(dstFile)) {
      const bakFile = path.join(absBackup, 'files', norm);
      fs.mkdirSync(path.dirname(bakFile), { recursive: true });
      fs.copyFileSync(dstFile, bakFile);
      overwritten.push(norm);
    } else {
      added.push(norm);
    }
  }
  for (const normObs of resolvedObsolete) {
    const dstFile = assertPathWithinRootNoSymlink(absTarget, normObs);
    const bakFile = path.join(absBackup, 'files', normObs);
    fs.mkdirSync(path.dirname(bakFile), { recursive: true });
    fs.copyFileSync(dstFile, bakFile);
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

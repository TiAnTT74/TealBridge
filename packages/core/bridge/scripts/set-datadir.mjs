#!/usr/bin/env node
/**
 * Configure / inspect / migrate writable DATA_DIR separately from CODE_ROOT.
 *
 * Usage:
 *   npm run set-datadir                       # Show current CODE_ROOT & DATA_DIR
 *   npm run set-datadir -- D:\TealBridgeData  # Set custom dataDir (optional --migrate, --edition pure-agy|pure-dsh|all)
 *   npm run set-datadir -- --reset            # Remove custom pointer (backup created) and restore default layout
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT, CORE_ROOT, isPathInside, readDataDirRedirect, resolveDataDir } from '../src/runtime-paths.js';

const pointerFile = path.join(os.homedir(), '.gemini', 'tealbridge-datadir.json');
const legacyPointerFile = path.join(os.homedir(), '.gemini', 'hakimi-qq-datadir.json');
const args = process.argv.slice(2);
const repoRoot = path.resolve(CORE_ROOT, '..', '..', '..');

function resolveCurrentEdition(codeRoot = CODE_ROOT) {
  const ed = path.basename(path.dirname(path.resolve(codeRoot))).toLowerCase();
  if (ed === 'pure-agy' || ed === 'pure-dsh') return ed;
  if (fs.existsSync(path.join(codeRoot, 'scripts', 'setup-dsh.mjs'))) return 'pure-dsh';
  if (fs.existsSync(path.join(codeRoot, 'src', 'antigravity-cli.js'))) return 'pure-agy';
  return 'default';
}

function readPointerObject() {
  try {
    if (fs.existsSync(pointerFile)) {
      const parsed = JSON.parse(fs.readFileSync(pointerFile, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return {};
}

function getFlagValue(flag) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) return String(args[i + 1] || '').trim();
    if (args[i].startsWith(`${flag}=`)) return String(args[i].slice(flag.length + 1)).trim();
  }
  return '';
}

const explicitEdition = getFlagValue('--edition').toLowerCase();
const detectedEdition = resolveCurrentEdition(CODE_ROOT);
const editionArg = explicitEdition || detectedEdition;

// 当用户通过 --edition pure-agy / pure-dsh 从仓库根目录运行时，自动绑定对应端的 bridge 目录，防止错读 packages/core/data
let effectiveCodeRoot = CODE_ROOT;
if ((editionArg === 'pure-agy' || editionArg === 'pure-dsh') && resolveCurrentEdition(effectiveCodeRoot) !== editionArg) {
  const candidateBridge = path.join(repoRoot, editionArg, 'bridge');
  if (fs.existsSync(candidateBridge)) effectiveCodeRoot = candidateBridge;
}

if (args.length === 0) {
  console.log(JSON.stringify({
    edition: editionArg,
    codeRoot: effectiveCodeRoot,
    dataDir: resolveDataDir('', { codeRoot: effectiveCodeRoot }),
    redirectPointer: readDataDirRedirect(os.homedir(), editionArg) || null,
    pointerFile,
  }, null, 2));
  process.exit(0);
}

const VALID_EDITIONS = new Set(['pure-agy', 'pure-dsh', 'all']);
if (!VALID_EDITIONS.has(editionArg)) {
  console.error(
    `[set-datadir] ❌ 无法识别目标版本端（当前解析为 "${editionArg}"，禁止静默写入 default）。\n`
    + '请改用按端执行命令：\n'
    + '  npm run set-datadir --workspace=@tealbridge/pure-agy -- <目标路径> --migrate\n'
    + '  npm run set-datadir --workspace=@tealbridge/pure-dsh -- <目标路径> --migrate\n'
    + '或显式传入 --edition pure-agy | pure-dsh | all。'
  );
  process.exit(1);
}

if (args.includes('--reset')) {
  if (fs.existsSync(pointerFile)) {
    const bak = `${pointerFile}.bak-${Date.now()}`;
    try { fs.copyFileSync(pointerFile, bak); console.log(`Backed up old pointer to ${bak}`); } catch {}
  }
  const existing = readPointerObject();
  if (editionArg && editionArg !== 'all' && existing.byEdition && typeof existing.byEdition === 'object') {
    delete existing.byEdition[editionArg];
    if (Object.keys(existing.byEdition).length === 0 && !existing.dataDir) {
      fs.rmSync(pointerFile, { force: true });
    } else {
      fs.writeFileSync(pointerFile, `${JSON.stringify(existing, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(pointerFile, 0o600); } catch {}
    }
  } else {
    fs.rmSync(pointerFile, { force: true });
    fs.rmSync(legacyPointerFile, { force: true });
  }
  console.log(`Removed pointer for edition=${editionArg}. Active dataDir: ${resolveDataDir('', { codeRoot: effectiveCodeRoot })}`);
  process.exit(0);
}

const skipFlags = new Set(['--edition', '--bridge-root']);
let rawTarget = '';
for (let i = 0; i < args.length; i += 1) {
  if (skipFlags.has(args[i])) { i += 1; continue; }
  if (!args[i].startsWith('--')) { rawTarget = args[i]; break; }
}

if (!rawTarget) {
  console.error('Missing target directory. Example: npm run set-datadir --workspace=@tealbridge/pure-agy -- D:\\TealBridgeData --migrate');
  process.exit(1);
}

const targetDir = path.resolve(rawTarget);
const hasOverlap = (dir) => isPathInside(dir, targetDir) || isPathInside(targetDir, dir);

if (
  hasOverlap(effectiveCodeRoot)
  || hasOverlap(CORE_ROOT)
  || hasOverlap(repoRoot)
  || hasOverlap(path.dirname(effectiveCodeRoot))
) {
  console.error(`Refusing to place DATA_DIR inside or wrapping code/repository directory (${effectiveCodeRoot} / ${repoRoot}). Choose an external folder such as ${path.resolve(repoRoot, '..', 'TealBridgeData')}.`);
  process.exit(1);
}

const previousDir = resolveDataDir('', { codeRoot: effectiveCodeRoot });
fs.mkdirSync(targetDir, { recursive: true });

if (args.includes('--migrate') && fs.existsSync(previousDir) && previousDir.toLowerCase() !== targetDir.toLowerCase()) {
  if (isPathInside(previousDir, targetDir) || isPathInside(targetDir, previousDir)) {
    console.error(`Refusing --migrate because target (${targetDir}) overlaps previous DATA_DIR (${previousDir}).`);
    process.exit(1);
  }
  const collisions = [];
  const copySafe = (src, dst) => {
    const lst = fs.lstatSync(src);
    if (lst.isSymbolicLink()) return;
    if (lst.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        copySafe(path.join(src, ent.name), path.join(dst, ent.name));
      }
      return;
    }
    if (lst.isFile()) {
      try { fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); }
      catch (err) { if (err?.code === 'EEXIST') collisions.push(path.relative(targetDir, dst)); else throw err; }
    }
  };
  for (const item of ['config.json', 'state', 'roles', 'audio', 'data', 'logs']) {
    const src = path.join(previousDir, item);
    const dst = path.join(targetDir, item);
    if (!fs.existsSync(src)) continue;
    copySafe(src, dst);
  }
  if (collisions.length > 0) {
    console.warn(`[set-datadir] 提示：目标目录已存在同名文件（已保留目标原文件，未覆盖）：${collisions.slice(0, 8).join(', ')}${collisions.length > 8 ? '…' : ''}`);
  }
  console.log(`Migrated existing data from ${previousDir} -> ${targetDir}`);
}

const curObj = readPointerObject();
const nextPointer = {
  ...curObj,
  ...(editionArg === 'all'
    ? { dataDir: targetDir }
    : { byEdition: { ...(curObj.byEdition && typeof curObj.byEdition === 'object' ? curObj.byEdition : {}), [editionArg]: targetDir } }),
  updatedAt: new Date().toISOString(),
};
fs.mkdirSync(path.dirname(pointerFile), { recursive: true });
fs.writeFileSync(pointerFile, `${JSON.stringify(nextPointer, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
try { fs.chmodSync(pointerFile, 0o600); } catch {}
console.log(`Active DATA_DIR (${editionArg}) saved to ${pointerFile} (mode 0600): ${targetDir}`);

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

function resolveCurrentEdition() {
  const ed = path.basename(path.dirname(path.resolve(CODE_ROOT))).toLowerCase();
  if (ed === 'pure-agy' || ed === 'pure-dsh') return ed;
  if (fs.existsSync(path.join(CODE_ROOT, 'scripts', 'setup-dsh.mjs'))) return 'pure-dsh';
  if (fs.existsSync(path.join(CODE_ROOT, 'src', 'antigravity-cli.js'))) return 'pure-agy';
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

const editionArg = getFlagValue('--edition') || resolveCurrentEdition();

if (args.length === 0) {
  console.log(JSON.stringify({
    edition: editionArg,
    codeRoot: CODE_ROOT,
    dataDir: resolveDataDir(),
    redirectPointer: readDataDirRedirect(os.homedir(), editionArg) || null,
    pointerFile,
  }, null, 2));
  process.exit(0);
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
  console.log(`Removed pointer for edition=${editionArg}. Active dataDir: ${resolveDataDir()}`);
  process.exit(0);
}

const skipFlags = new Set(['--edition']);
let rawTarget = '';
for (let i = 0; i < args.length; i += 1) {
  if (skipFlags.has(args[i])) { i += 1; continue; }
  if (!args[i].startsWith('--')) { rawTarget = args[i]; break; }
}

if (!rawTarget) {
  console.error('Missing target directory. Example: npm run set-datadir -- D:\\TealBridgeData [--migrate]');
  process.exit(1);
}

const targetDir = path.resolve(rawTarget);
const repoRoot = path.resolve(CORE_ROOT, '..', '..', '..');
const hasOverlap = (dir) => isPathInside(dir, targetDir) || isPathInside(targetDir, dir);

if (
  hasOverlap(CODE_ROOT)
  || hasOverlap(CORE_ROOT)
  || hasOverlap(repoRoot)
  || hasOverlap(path.dirname(CODE_ROOT))
) {
  console.error(`Refusing to place DATA_DIR inside or wrapping code/repository directory (${CODE_ROOT} / ${repoRoot}). Choose an external folder such as ${path.resolve(repoRoot, '..', 'TealBridgeData')}.`);
  process.exit(1);
}

const previousDir = resolveDataDir();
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

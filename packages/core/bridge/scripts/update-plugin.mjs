#!/usr/bin/env node
/**
 * 命令行检查更新 / 无损热升级脚本 (scripts/update-plugin.mjs)
 *
 * 用法：
 *   npm run update:check
 *   npm run update
 *   npm run update -- --zip <本地压缩包.zip>
 *   npm run update -- --repo <owner/repo> [--branch main]
 *   npm run update -- --manifest-url <url> --mirror-archive-url <url>
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  applyLocalArchiveUpdate,
  checkPluginUpdate,
  getLocalVersionInfo,
  performOnlineUpdate,
} from '../src/self-updater.js';
import { CODE_ROOT } from '../src/runtime-paths.js';

function argVal(flag) {
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = String(process.argv[i] || '');
    if (a.startsWith(`${flag}=`)) {
      const val = a.slice(flag.length + 1).trim();
      if (!val) throw new Error(`参数 ${flag} 缺少取值`);
      return val;
    }
    if (a === flag) {
      if (i + 1 >= process.argv.length) throw new Error(`参数 ${flag} 缺少取值`);
      const val = String(process.argv[i + 1] || '').trim();
      if (!val || val.startsWith('--')) throw new Error(`参数 ${flag} 缺少取值`);
      return val;
    }
  }
  return '';
}

function argList(flag) {
  const out = [];
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = String(process.argv[i] || '');
    if (a.startsWith(`${flag}=`)) {
      const val = a.slice(flag.length + 1).trim();
      if (val) out.push(val);
    } else if (a === flag && i + 1 < process.argv.length) {
      const val = String(process.argv[i + 1] || '').trim();
      if (val && !val.startsWith('--')) out.push(val);
    }
  }
  return out;
}

const checkOnly = process.argv.includes('--check');
const zipPath = argVal('--zip');
const repo = argVal('--repo');
const branch = argVal('--branch') || 'main';
const manifestUrl = argVal('--manifest-url') || (checkOnly ? argVal('--mirror') : '');
const mirrorArchiveUrl = argVal('--mirror-archive-url') || (!checkOnly ? argVal('--mirror') : '');
const expectedSha256 = argVal('--sha256');
const allowedHosts = argList('--allowed-host');

// 防呆拦截：若用户漏写 `--zip`（或被外层 npm 命令吞掉导致压缩包路径变成裸位置参数），立刻报错阻止误走在线更新
const FLAGS_WITH_VALUE = new Set(['--zip', '--repo', '--branch', '--manifest-url', '--mirror', '--mirror-archive-url', '--sha256', '--allowed-host', '--bridge-root']);
const strayPositionals = [];
for (let i = 2; i < process.argv.length; i += 1) {
  const tok = String(process.argv[i] || '');
  if (FLAGS_WITH_VALUE.has(tok)) { i += 1; continue; }
  if (tok.startsWith('--')) continue;
  strayPositionals.push(tok);
}
if (!zipPath && strayPositionals.some((p) => /\.(?:zip|tar\.gz|tgz)$/i.test(p))) {
  console.error(`[update] ❌ 检测到未带 --zip 标志的压缩包参数（${strayPositionals.join(', ')}），已阻止回落为在线更新。请使用：npm run update:agy -- --zip "<完整路径>" 或 npm run update --workspace=@tealbridge/pure-agy -- --zip "<完整路径>"`);
  process.exit(1);
}

try {
  if (zipPath) {
    const abs = path.resolve(zipPath);
    if (!fs.existsSync(abs)) throw new Error(`找不到本地更新包: ${abs}`);
    const type = /\.tar\.gz$|\.tgz$/i.test(abs) ? 'tar.gz' : 'zip';
    const res = await applyLocalArchiveUpdate({
      archiveBuffer: fs.readFileSync(abs),
      archiveType: type,
      codeRoot: CODE_ROOT,
      expectedSha256,
    });
    console.log(`[update] ✅ 已从本地更新包升级至 v${res.current.version} (${res.method})；用户数据目录未受任何影响。`);
    process.exit(0);
  }

  if (checkOnly) {
    const st = await checkPluginUpdate({ codeRoot: CODE_ROOT, repo, branch, manifestUrl, allowedHosts });
    console.log(`[update] 当前版本: v${st.local.version} (${st.local.shortSha || '未记录 SHA'})`);
    if (st.remote) {
      console.log(`[update] 远端版本: ${st.remote.version ? `v${st.remote.version} ` : ''}(${st.remote.shortSha || '-'}) ${st.remote.commitMessage || ''}`);
      console.log(st.hasUpdate ? '[update] 🔔 发现可用更新。' : '[update] ✅ 已是最新版本。');
    } else if (st.message) {
      console.log(`[update] ${st.message}`);
    }
    process.exit(0);
  }

  const local = getLocalVersionInfo(CODE_ROOT);
  const res = await performOnlineUpdate({
    codeRoot: CODE_ROOT,
    repo: repo || local.repo,
    branch,
    manifestUrl,
    mirrorArchiveUrl,
    expectedSha256,
    allowedHosts,
  });
  console.log(`[update] ✅ 已成功更新至 v${res.current.version} [${res.method}]；独立数据目录保持原样。`);
} catch (err) {
  console.error(`[update] ❌ ${err?.message || err}`);
  process.exit(1);
}

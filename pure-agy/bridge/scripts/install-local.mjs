#!/usr/bin/env node
/**
 * 将 TealBridge（青桥）安装到 Google Antigravity 原生插件目录 (scripts/install-local.mjs)
 *
 * 特点：
 * - 从 Monorepo 复制 pure-agy/bridge + packages/core 共享核心到 ~/.gemini/config/plugins/tealbridge-qq（不写 DATA_DIR，不挂全局 hooks.json）；
 * - 若已配置 TEALBRIDGE_DATA_DIR / HAKIMI_DATA_DIR 或持久化指针，你的 config / 记忆 / 状态 100% 保留。
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyTreeSafeSync, sameDependencies } from '../../../packages/core/bridge/src/self-updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(bridgeRoot, '..', '..');

export function installLocalPlugin({ destRoot = '' } = {}) {
  const pluginsDir = destRoot
    ? path.resolve(destRoot)
    : path.join(
        process.env.ANTIGRAVITY_CONFIG_DIR
          ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
          : path.join(os.homedir(), '.gemini', 'config'),
        'plugins',
      );
  const dstDir = path.join(pluginsDir, 'tealbridge-qq');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const prevPkg = path.join(dstDir, 'package.json');
  const nextPkg = path.join(bridgeRoot, 'package.json');
  const depsUnchanged = fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk'))
    && sameDependencies(prevPkg, nextPkg);

  const filterFn = (p) => !p.includes('node_modules') && !p.includes(`${path.sep}logs${path.sep}`) && !p.endsWith('.tmp') && !p.includes('.bak');

  // Install edition bridge into dstDir root + packages/core alongside so relative imports stay valid
  for (const rel of ['package.json', 'config.example.json', 'plugin.json', 'src', 'public', 'roles', 'scripts', 'sidecars']) {
    const src = path.join(bridgeRoot, rel);
    if (fs.existsSync(src)) copyTreeSafeSync(src, path.join(dstDir, rel), { filter: filterFn });
  }
  const coreSrc = path.join(repoRoot, 'packages', 'core', 'bridge');
  if (fs.existsSync(coreSrc)) {
    // Copy core into dstDir so standalone plugin works self-contained AND keeps packages/core relative path working
    const coreMirror = path.join(dstDir, 'packages', 'core', 'bridge');
    copyTreeSafeSync(coreSrc, coreMirror, { filter: filterFn });
    // Also mirror into sibling ../../packages/core relative depth if installed under plugins/tealbridge-qq/pure-agy/bridge
    for (const rel of ['src', 'public', 'roles', 'scripts', 'state']) {
      const s = path.join(coreSrc, rel);
      if (fs.existsSync(s)) copyTreeSafeSync(s, path.join(dstDir, rel), { filter: filterFn });
    }
  }

  const sandboxTemplateSrc = path.resolve(bridgeRoot, '..', 'agy-workspace');
  if (fs.existsSync(sandboxTemplateSrc)) {
    copyTreeSafeSync(sandboxTemplateSrc, path.join(dstDir, 'agy-workspace-template'), { filter: filterFn });
  }

  if (!depsUnchanged) {
    execSync('npm install --omit=dev --no-audit --no-fund', { cwd: dstDir, stdio: 'inherit', windowsHide: true });
  }
  return { dstDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { dstDir } = installLocalPlugin();
  console.log(`[install-local] ✅ 已安装至 ${dstDir}`);
}

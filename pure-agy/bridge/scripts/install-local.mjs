#!/usr/bin/env node
/**
 * 将 TealBridge（青桥）安装到 Google Antigravity 原生插件目录 (scripts/install-local.mjs)
 *
 * 特点：
 * - 在 ~/.gemini/config/plugins/tealbridge-qq/ 内自包含还原 `pure-agy/bridge` + `packages/core/bridge` 相对结构，
 *   保持相对导入与独立运行 100% 一致，不在 ~/.gemini/config 下写入任何额外游离目录，也不挂全局 hooks.json；
 * - 注册 Antigravity 原生侧边栏 / 副面板 Sidecar (`sidecars/hakimi_console/sidecar.json`) 与 `mcp_config.json`；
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

export function installLocalPlugin({ destRoot = '', skipNpmInstall = false } = {}) {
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
  fs.mkdirSync(dstDir, { recursive: true });

  const prevPkg = path.join(dstDir, 'package.json');
  const nextPkg = path.join(bridgeRoot, 'package.json');
  const depsUnchanged = fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk'))
    && sameDependencies(prevPkg, nextPkg);

  const filterFn = (p) => !p.includes('node_modules') && !p.includes(`${path.sep}logs${path.sep}`) && !p.endsWith('.tmp') && !p.includes('.bak');

  // Clean legacy flat-layout directories if migrating from an older install
  for (const legacyRel of ['src', 'public', 'roles', 'scripts', 'agy-workspace-template']) {
    const legacyPath = path.join(dstDir, legacyRel);
    if (fs.existsSync(legacyPath)) {
      fs.rmSync(legacyPath, { recursive: true, force: true });
    }
  }

  // 1) Mirror pure-agy/bridge + packages/core/bridge inside dstDir so relative imports work unchanged
  const dstBridgeRoot = path.join(dstDir, 'pure-agy', 'bridge');
  for (const rel of ['package.json', 'config.example.json', 'plugin.json', 'README.md', 'assets', 'src', 'public', 'roles', 'scripts', 'sidecars']) {
    const src = path.join(bridgeRoot, rel);
    if (fs.existsSync(src)) copyTreeSafeSync(src, path.join(dstBridgeRoot, rel), { filter: filterFn });
  }
  const coreSrc = path.join(repoRoot, 'packages', 'core', 'bridge');
  if (fs.existsSync(coreSrc)) {
    copyTreeSafeSync(coreSrc, path.join(dstDir, 'packages', 'core', 'bridge'), { filter: filterFn });
  }

  const sandboxTemplateSrc = path.resolve(bridgeRoot, '..', 'agy-workspace');
  if (fs.existsSync(sandboxTemplateSrc)) {
    copyTreeSafeSync(sandboxTemplateSrc, path.join(dstDir, 'pure-agy', 'agy-workspace'), { filter: filterFn });
  }

  // 2) Plugin manifest, icon, README, and Sidecar entrypoint at dstDir root for Antigravity IDE discovery
  for (const metaRel of ['package.json', 'plugin.json', 'README.md', 'assets']) {
    const src = path.join(bridgeRoot, metaRel);
    if (fs.existsSync(src)) copyTreeSafeSync(src, path.join(dstDir, metaRel), { filter: filterFn });
  }
  const sidecarDir = path.join(dstDir, 'sidecars', 'hakimi_console');
  fs.mkdirSync(sidecarDir, { recursive: true });
  const sidecarJsonSrc = path.join(bridgeRoot, 'sidecars', 'hakimi_console', 'sidecar.json');
  if (fs.existsSync(sidecarJsonSrc)) {
    fs.copyFileSync(sidecarJsonSrc, path.join(sidecarDir, 'sidecar.json'));
  }
  fs.writeFileSync(
    path.join(sidecarDir, 'main.mjs'),
    "import '../../pure-agy/bridge/sidecars/hakimi_console/main.mjs';\n",
    'utf8',
  );

  // 3) Write plugin mcp_config.json so Client LS / Lazy Mode can invoke qq_* tools directly
  const mcpEntry = path.join(dstDir, 'packages', 'core', 'bridge', 'src', 'mcp-onebot-safe.js');
  const pluginMcpConfig = {
    mcpServers: {
      'onebot-safe': {
        command: 'node',
        args: [mcpEntry],
        env: {
          TEALBRIDGE_BRIDGE_ROOT: bridgeRoot,
        },
      },
    },
  };
  fs.writeFileSync(path.join(dstDir, 'mcp_config.json'), JSON.stringify(pluginMcpConfig, null, 2) + '\n', 'utf8');

  if (!depsUnchanged && !skipNpmInstall) {
    execSync('npm install --omit=dev --no-audit --no-fund', { cwd: dstDir, stdio: 'inherit', windowsHide: true });
  }
  return { dstDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { dstDir } = installLocalPlugin();
  console.log(`[install-local] ✅ 已安装至 ${dstDir}`);
}

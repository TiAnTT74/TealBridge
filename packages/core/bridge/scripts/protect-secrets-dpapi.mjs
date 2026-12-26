#!/usr/bin/env node
// scripts/protect-secrets-dpapi.mjs
// 查看 / 加密 / 解密 TealBridge config.json 中的敏感字段（Windows DPAPI CurrentUser 系统保险箱）
// 支持代码与数据分离模式（自动读取 DATA_DIR/config.json，也可通过 --config 手动指定）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDataDir } from '../src/runtime-paths.js';
import {
  getDpapiConfigStatus,
  encryptConfigSecretsClone,
  decryptConfigSecretsClone,
  writeFileAtomicSync,
} from '../src/ops/dpapi-secrets.js';

const currentOsUser = (() => { try { return os.userInfo().username || ''; } catch { return ''; } })();

const args = process.argv.slice(2);
const cfgArgIdx = args.indexOf('--config');
const configPath = cfgArgIdx >= 0 && args[cfgArgIdx + 1]
  ? path.resolve(args[cfgArgIdx + 1])
  : path.join(resolveDataDir(), 'config.json');

const mode = args.includes('--encrypt')
  ? 'encrypt'
  : (args.includes('--decrypt') ? 'decrypt' : 'status');

if (!fs.existsSync(configPath)) {
  console.error(`未找到配置文件：${configPath}`);
  process.exit(1);
}

let rawText = fs.readFileSync(configPath, 'utf8');
const hadBom = rawText.charCodeAt(0) === 0xFEFF;
if (hadBom) rawText = rawText.slice(1);
const rawObj = JSON.parse(rawText);

if (mode === 'status') {
  const st = getDpapiConfigStatus(rawObj);
  console.log(JSON.stringify({ configPath, currentOsUser, dpapiScope: 'CurrentUser', ...st }, null, 2));
  process.exit(0);
}

const keepBackup = args.includes('--keep-backup');

if (mode === 'encrypt') {
  const res = encryptConfigSecretsClone(rawObj);
  if (res.encryptedCount === 0 && !res.enabledChanged) {
    console.log('未发现新的明文敏感字段且已开启 DPAPI 保护标记，config.json 保持不变。');
    process.exit(0);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = `${configPath}.bak-dpapi-${stamp}`;
  if (keepBackup && res.encryptedCount > 0) fs.copyFileSync(configPath, backupPath);
  const out = JSON.stringify(res.config, null, 2) + '\n';
  writeFileAtomicSync(configPath, hadBom ? `\uFEFF${out}` : out);
  console.log(`已使用 Windows DPAPI (CurrentUser=${currentOsUser || 'unknown'}) 加密 ${res.encryptedCount} 个敏感字段并持久化 dpapiEnabled 开关${keepBackup && res.encryptedCount > 0 ? `（保留明文备份：${backupPath}，请妥善移出目录）` : '（已原子落盘，未在同目录残留明文备份）'}`);
  console.log('⚠️ 重要提示：DPAPI 密文绑定当前 Windows 账户与本机；若桥接运行在独立隔离账户下，请务必改由控制台 /api/security/dpapi-protect 加密；换机或切换 Windows 账户前请先执行 --decrypt 还原。');
  if (res.paths.length) console.log('已加密字段：' + res.paths.join(', '));
} else if (mode === 'decrypt') {
  const res = decryptConfigSecretsClone(rawObj);
  if (res.decryptedCount === 0 && !res.enabledChanged) {
    console.log('未发现可还原的 DPAPI 密文字段，config.json 保持不变。');
    process.exit(0);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = `${configPath}.bak-dpapi-${stamp}`;
  if (res.decryptedCount > 0) fs.copyFileSync(configPath, backupPath);
  const out = JSON.stringify(res.config, null, 2) + '\n';
  writeFileAtomicSync(configPath, hadBom ? `\uFEFF${out}` : out);
  console.log(`已将 ${res.decryptedCount} 个 DPAPI 字段还原为明文并关闭 dpapiEnabled 标记${res.decryptedCount > 0 ? `（原密文备份：${backupPath}）` : ''}`);
}

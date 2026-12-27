// src/ops/dpapi-secrets.js
// Windows DPAPI（CurrentUser）透明凭据加密保护（零外部 npm 依赖）
// 设计目标：
//   1. 明文 config.json 100% 向下兼容；只有存在 dpapi:v1:<base64> 字段时才调用一次批处理解密（平时 0 开销）。
//   2. 密文绑定当前 Windows 登录账户与本机，哪怕整个文件夹误打包发群，他人机器上也无法解密。
//   3. 通过 stdin 传递 JSON 批量加解密，绝不把任何明文密钥放进命令行参数（防进程列表泄露）。

import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const DPAPI_PREFIX = 'dpapi:v1:';
const ENTROPY_LABEL = 'TealBridge-DPAPI-v1';

const SENSITIVE_FIELD_RE = /(?:token|secret|password|passwd|apikey|api_key|cookie|auth|credential|key$)/i;
const SENSITIVE_PATH_RE = /(?:^|\.)jimeng\.(?:ak|sk)$/i;
const SKIP_KEY_RE = /(?:authHeader|authPrefix|keyName|shortcutKey|hotkey|primaryKey|publicKey|verifyKey|consolePort|clientPort|apiKeyEnv|Env|EnvVar|tokenInQuery|hasKey|hasApiKey|hasToken|hasSecret|hasAk|hasSk)$/i;

export function isDpapiSupported() {
  return process.platform === 'win32';
}

export function isDpapiCiphertext(value) {
  return typeof value === 'string' && value.startsWith(DPAPI_PREFIX) && value.length > DPAPI_PREFIX.length + 8;
}

export function isSensitiveConfigKey(keyName, fullPath = '') {
  const k = String(keyName || '').trim();
  if (!k || SKIP_KEY_RE.test(k)) return false;
  if (fullPath && SENSITIVE_PATH_RE.test(String(fullPath))) return true;
  return SENSITIVE_FIELD_RE.test(k);
}

/** 掩码展示敏感凭据（绝不回显明文或 DPAPI 密文原文） */
export function maskSecretValue(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (isDpapiCiphertext(s)) return 'dpapi:****';
  if (s.length <= 6) return '****';
  return `${s.slice(0, 3)}****${s.slice(-3)}`;
}

/** 扫描配置对象中所有敏感字符串字段（返回 [{ path, parent, key, value, encrypted }]，不修改原对象） */
export function scanSensitiveConfigFields(obj, prefix = '') {
  const found = [];
  const walk = (node, curPath) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${curPath}[${i}]`);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const nextPath = curPath ? `${curPath}.${k}` : k;
      if (typeof v === 'string') {
        const trimmed = v.trim();
        // 所有非空敏感字段统一进入加密判断与统计（不设最小长度门槛，避免 1~3 字符短凭据明文落盘；仅排除纯星号占位符）
        if (isDpapiCiphertext(trimmed) || (trimmed.length >= 1 && !/^\*+$/.test(trimmed) && isSensitiveConfigKey(k, nextPath))) {
          found.push({
            path: nextPath,
            parent: node,
            key: k,
            value: v,
            encrypted: isDpapiCiphertext(trimmed),
          });
        }
      } else if (v && typeof v === 'object') {
        walk(v, nextPath);
      }
    }
  };
  walk(obj, prefix);
  return found;
}

function runDpapiBatch(mode, items) {
  if (!isDpapiSupported()) {
    throw new Error('当前操作系统不是 Windows，不支持 DPAPI 系统保险箱加解密');
  }
  if (!Array.isArray(items) || items.length === 0) return [];
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd()',
    '$req = $raw | ConvertFrom-Json',
    `$entropy = [Text.Encoding]::UTF8.GetBytes("${ENTROPY_LABEL}")`,
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$out = @()',
    'foreach ($it in $req.items) {',
    '  try {',
    '    if ($req.mode -eq "protect") {',
    '      $bytes = [Text.Encoding]::UTF8.GetBytes([string]$it.value)',
    '      $enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)',
    '      $out += [pscustomobject]@{ id = $it.id; ok = $true; value = ("dpapi:v1:" + [Convert]::ToBase64String($enc)) }',
    '    } else {',
    '      $b64 = ([string]$it.value).Substring(9)',
    '      $enc = [Convert]::FromBase64String($b64)',
    '      $dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, $scope)',
    '      $out += [pscustomobject]@{ id = $it.id; ok = $true; value = [Text.Encoding]::UTF8.GetString($dec) }',
    '    }',
    '  } catch {',
    '    $out += [pscustomobject]@{ id = $it.id; ok = $false; error = $_.Exception.Message }',
    '  }',
    '}',
    'ConvertTo-Json -InputObject @($out) -Compress -Depth 4',
  ].join('\n');

  const payload = JSON.stringify({ mode, items });
  const stdout = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      input: payload,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** 加密单条明文字符串，返回 dpapi:v1:<base64> */
export function dpapiProtectString(plaintext) {
  const s = String(plaintext ?? '');
  if (!s) return '';
  if (isDpapiCiphertext(s)) return s;
  const [res] = runDpapiBatch('protect', [{ id: '0', value: s }]);
  if (!res?.ok) throw new Error(`DPAPI 加密失败：${res?.error || '未知错误'}`);
  return res.value;
}

/** 解密单条 dpapi:v1:<base64> 密文，返回明文字符串 */
export function dpapiUnprotectString(ciphertext) {
  const s = String(ciphertext ?? '');
  if (!isDpapiCiphertext(s)) return s;
  const [res] = runDpapiBatch('unprotect', [{ id: '0', value: s }]);
  if (!res?.ok) throw new Error(`DPAPI 解密失败（密文可能属于其他 Windows 账户或电脑）：${res?.error || '未知错误'}`);
  return res.value;
}

/**
 * 批量解密配置对象中的所有 dpapi:v1: 字段（就地解密，零明文回写磁盘）。
 * 若配置中无任何 dpapi:v1: 字段，立即返回且不启动任何子进程（0ms 开销）。
 */
export function decryptConfigSecretsInPlace(cfgObj, { onError = null } = {}) {
  const fields = scanSensitiveConfigFields(cfgObj).filter((f) => f.encrypted);
  if (!fields.length) return { decryptedCount: 0, errors: [] };
  if (!isDpapiSupported()) {
    const errors = fields.map((f) => ({ path: f.path, error: '当前非 Windows 环境，无法解密 DPAPI 密文（已清空失效密文以防错发）' }));
    for (const f of fields) f.parent[f.key] = '';
    if (typeof onError === 'function') onError(errors);
    return { decryptedCount: 0, errors };
  }
  const items = fields.map((f, idx) => ({ id: String(idx), value: f.value.trim() }));
  let results;
  try {
    results = runDpapiBatch('unprotect', items);
  } catch (err) {
    const msg = err?.message || 'DPAPI 解密子进程异常';
    const errors = fields.map((f) => ({ path: f.path, error: `${msg}（已清空失效密文以防错发）` }));
    for (const f of fields) f.parent[f.key] = '';
    if (typeof onError === 'function') onError(errors);
    return { decryptedCount: 0, errors };
  }
  const byId = new Map(results.map((r) => [String(r.id), r]));
  let decryptedCount = 0;
  const errors = [];
  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i];
    const r = byId.get(String(i));
    if (r?.ok) {
      f.parent[f.key] = r.value;
      decryptedCount += 1;
    } else {
      // Fail-Closed：绝不把原始 "dpapi:v1:..." 密文留给业务层当作明文 token/apiKey 使用
      f.parent[f.key] = '';
      errors.push({ path: f.path, error: `${r?.error || 'DPAPI 解密失败'}（密文可能由其他 Windows 账户/机器加密，已清空失效密文以防错发）` });
    }
  }
  if (errors.length && typeof onError === 'function') onError(errors);
  return { decryptedCount, errors };
}

/**
 * 批量加密配置对象中的所有明文敏感字段（返回深拷贝后的新对象 + 变更统计；先做闭环自验再返回）。
 * 同时持久化 security.dpapiEnabled = true，确保即便后续清空最后一个密文字段，新填入凭据仍会自动加密。
 */
export function encryptConfigSecretsClone(cfgObj) {
  const cloned = JSON.parse(JSON.stringify(cfgObj || {}));
  const wasEnabled = Boolean(cloned?.security?.dpapiEnabled);
  if (!cloned.security || typeof cloned.security !== 'object') cloned.security = {};
  cloned.security.dpapiEnabled = true;
  const fields = scanSensitiveConfigFields(cloned).filter((f) => !f.encrypted);
  if (!fields.length) return { config: cloned, encryptedCount: 0, paths: [], enabledChanged: !wasEnabled };
  const items = fields.map((f, idx) => ({ id: String(idx), value: f.value }));
  const encResults = runDpapiBatch('protect', items);
  const encById = new Map(encResults.map((r) => [String(r.id), r]));
  const verifyItems = [];
  const appliedPaths = [];
  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i];
    const r = encById.get(String(i));
    if (!r?.ok || !isDpapiCiphertext(r.value)) {
      throw new Error(`加密字段 ${f.path} 失败：${r?.error || '无效密文'}`);
    }
    verifyItems.push({ id: String(i), value: r.value, expected: f.value, field: f });
  }
  // 写入前强制做一次本账户往返解密核验，防止写坏配置
  const decResults = runDpapiBatch('unprotect', verifyItems.map((x) => ({ id: x.id, value: x.value })));
  const decById = new Map(decResults.map((r) => [String(r.id), r]));
  for (const v of verifyItems) {
    const dr = decById.get(v.id);
    if (!dr?.ok || dr.value !== v.expected) {
      throw new Error(`字段 ${v.field.path} DPAPI 往返校验不一致，已中止写入`);
    }
    v.field.parent[v.field.key] = v.value;
    appliedPaths.push(v.field.path);
  }
  return { config: cloned, encryptedCount: appliedPaths.length, paths: appliedPaths, enabledChanged: !wasEnabled };
}

/** 批量将配置对象中的 dpapi:v1: 字段还原为明文（用于跨账户迁移或手动导出，返回新对象，同时关闭 dpapiEnabled 持久标记） */
export function decryptConfigSecretsClone(cfgObj) {
  const cloned = JSON.parse(JSON.stringify(cfgObj || {}));
  const wasEnabled = Boolean(cloned?.security?.dpapiEnabled);
  const res = decryptConfigSecretsInPlace(cloned);
  if (res.errors.length > 0) {
    throw new Error(`部分字段解密失败（${res.errors.map((e) => `${e.path}: ${e.error}`).join('; ')}）`);
  }
  if (cloned.security && typeof cloned.security === 'object' && 'dpapiEnabled' in cloned.security) {
    cloned.security.dpapiEnabled = false;
  }
  return { config: cloned, decryptedCount: res.decryptedCount, enabledChanged: wasEnabled };
}

/** 汇总配置中敏感字段的 DPAPI 保护状态（绝不输出任何明文或密文值） */
export function getDpapiConfigStatus(cfgObj) {
  const fields = scanSensitiveConfigFields(cfgObj);
  const encryptedCount = fields.filter((f) => f.encrypted).length;
  return {
    supported: isDpapiSupported(),
    dpapiEnabled: Boolean(cfgObj?.security?.dpapiEnabled || encryptedCount > 0),
    totalSensitiveFields: fields.length,
    encryptedCount,
    plaintextCount: fields.length - encryptedCount,
    fields: fields.map((f) => ({ path: f.path, encrypted: f.encrypted })),
  };
}

const _decryptedConfigCache = new Map(); // absPath -> { mtimeMs, size, parsed }

/**
 * 读取并解密 config.json（供旁路模块 / MCP / Sidecar 统一复用）。
 * - 若文件无任何 dpapi:v1: 字段，零子进程开销；
 * - 仅在全部解密成功（errors.length === 0）时按 (mtimeMs, size) 缓存，避免瞬时解密失败被固化为长期空凭据。
 */
export function readConfigDecryptedSync(configPath, { onError = null } = {}) {
  try {
    const st = fs.statSync(configPath);
    const cached = _decryptedConfigCache.get(configPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return JSON.parse(JSON.stringify(cached.parsed));
    }
    let text = fs.readFileSync(configPath, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    const decRes = decryptConfigSecretsInPlace(parsed, { onError });
    if (decRes.errors.length === 0) {
      _decryptedConfigCache.set(configPath, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        parsed: JSON.parse(JSON.stringify(parsed)),
      });
    } else {
      _decryptedConfigCache.delete(configPath);
    }
    return parsed;
  } catch {
    return {};
  }
}

export function invalidateDecryptedConfigCache(configPath = '') {
  if (configPath) _decryptedConfigCache.delete(configPath);
  else _decryptedConfigCache.clear();
}

function sleepSyncMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
  } catch {
    const until = Date.now() + Math.max(1, ms);
    while (Date.now() < until) { /* busy wait fallback */ }
  }
}

export function writeFileAtomicSync(targetPath, content) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    let renamed = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        const code = String(err?.code || '');
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          sleepSyncMs(25 * attempt);
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      if (lastErr && !['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(String(lastErr.code || ''))) {
        throw lastErr;
      }
      fs.writeFileSync(targetPath, content, 'utf8');
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * 统一 DPAPI 保密原子写入入口：
 * - 读取磁盘原始 config.json（保留 UTF-8 BOM）；
 * - Fail-Closed：若磁盘存在 DPAPI 密文但当前账户/平台无法完整解密，直接拒绝写盘（抛出 E_DPAPI_CROSS_ACCOUNT_READONLY），严禁静默覆写原密文；
 * - 若磁盘已启用 DPAPI（存在任意 dpapi:v1: 字段，或 security.dpapiEnabled === true），则：
 *   1) 未改动的敏感字段直接沿用磁盘原密文，绝不把运行期明文写回磁盘；
 *   2) 本次新填入/修改的明文敏感字段自动 DPAPI 加密并往返校验后落盘；
 * - 最终以带 Windows 重试的 tmp + rename 原子写盘，防止并发写坏 config.json。
 */
export function writeConfigPreservingDpapi(configPath, patchFn) {
  let rawText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '{}\n';
  const hadBom = rawText.charCodeAt(0) === 0xFEFF;
  if (hadBom) rawText = rawText.slice(1);
  const diskBefore = rawText.trim() ? JSON.parse(rawText) : {};

  const beforeFields = scanSensitiveConfigFields(diskBefore);
  const beforeEncrypted = beforeFields.filter((f) => f.encrypted);
  const dpapiFlagEnabled = Boolean(diskBefore?.security?.dpapiEnabled);
  const hadAnyDpapi = beforeEncrypted.length > 0 || dpapiFlagEnabled;

  const beforeCipherMap = new Map();
  const beforePlainMap = new Map();
  if (beforeEncrypted.length > 0) {
    for (const f of beforeEncrypted) beforeCipherMap.set(f.path, f.value);
    if (!isDpapiSupported()) {
      const err = new Error('当前非 Windows 环境，无法解密磁盘已有 DPAPI 密文；已拒绝写入 config.json 以保护原有密文不丢失');
      err.code = 'E_DPAPI_CROSS_ACCOUNT_READONLY';
      throw err;
    }
    const cloned = JSON.parse(JSON.stringify(diskBefore));
    const decRes = decryptConfigSecretsInPlace(cloned);
    if (decRes.errors.length > 0) {
      const err = new Error(`磁盘 DPAPI 密文在当前 Windows 账户下解密失败（${decRes.errors.map((e) => e.path).join(', ')}）；已拒绝覆写 config.json 以防原密文被清空`);
      err.code = 'E_DPAPI_CROSS_ACCOUNT_READONLY';
      err.dpapiErrors = decRes.errors;
      throw err;
    }
    for (const f of scanSensitiveConfigFields(cloned)) {
      if (beforeCipherMap.has(f.path)) beforePlainMap.set(f.path, f.value);
    }
  }

  const diskNext = JSON.parse(JSON.stringify(diskBefore));
  const patchResult = patchFn(diskNext, { diskBefore, beforePlainMap, hadAnyDpapi });

  if (hadAnyDpapi) {
    if (!diskNext.security || typeof diskNext.security !== 'object') diskNext.security = {};
    if (diskNext.security.dpapiEnabled !== false) diskNext.security.dpapiEnabled = true;
  }

  if (hadAnyDpapi && isDpapiSupported() && diskNext?.security?.dpapiEnabled !== false) {
    const nextFields = scanSensitiveConfigFields(diskNext);
    const toEncrypt = [];
    for (const f of nextFields) {
      if (f.encrypted) continue;
      if (beforeCipherMap.has(f.path) && beforePlainMap.get(f.path) === f.value) {
        f.parent[f.key] = beforeCipherMap.get(f.path);
      } else {
        toEncrypt.push(f);
      }
    }
    if (toEncrypt.length > 0) {
      const items = toEncrypt.map((f, idx) => ({ id: String(idx), value: f.value }));
      const encResults = runDpapiBatch('protect', items);
      const encById = new Map(encResults.map((r) => [String(r.id), r]));
      const verifyItems = [];
      for (let i = 0; i < toEncrypt.length; i += 1) {
        const f = toEncrypt[i];
        const r = encById.get(String(i));
        if (!r?.ok || !isDpapiCiphertext(r.value)) {
          throw new Error(`自动 DPAPI 加密字段 ${f.path} 失败：${r?.error || '无效密文'}`);
        }
        verifyItems.push({ id: String(i), value: r.value, expected: f.value, field: f });
      }
      const decResults = runDpapiBatch('unprotect', verifyItems.map((x) => ({ id: x.id, value: x.value })));
      const decById = new Map(decResults.map((r) => [String(r.id), r]));
      for (const v of verifyItems) {
        const dr = decById.get(v.id);
        if (!dr?.ok || dr.value !== v.expected) {
          throw new Error(`字段 ${v.field.path} DPAPI 往返校验不一致，已中止写盘`);
        }
        v.field.parent[v.field.key] = v.value;
      }
    }
  }

  const serialized = JSON.stringify(diskNext, null, 2) + '\n';
  writeFileAtomicSync(configPath, hadBom ? `\uFEFF${serialized}` : serialized);
  invalidateDecryptedConfigCache(configPath);
  return { config: diskNext, patchResult, hadAnyDpapi };
}

/**
 * 保护性整份 config.json 写入入口（为所有旧路由提供 DPAPI 兜底）：
 * - 统一复用 writeConfigPreservingDpapi 的 Fail-Closed 跨账户校验与自动加密/原密文保留逻辑；
 * - 绝不把运行期解密态明文覆写回磁盘，也不允许在其他 Windows 账户解不开原密文时静默清空配置。
 */
export function writeConfigObjectPreservingDpapi(configPath, nextObj) {
  return writeConfigPreservingDpapi(configPath, (diskNext) => {
    for (const k of Object.keys(diskNext)) delete diskNext[k];
    if (nextObj && typeof nextObj === 'object' && !Array.isArray(nextObj)) {
      Object.assign(diskNext, JSON.parse(JSON.stringify(nextObj)));
    }
  });
}

/**
 * 无损热更新与本地压缩包升级引擎 (src/self-updater.js)
 *
 * 设计特性：
 * 1. 纯 Node.js 原生 UTF-8 `.tar.gz` 与 `.zip` 解包器（带解压体积上限防解压炸弹）；
 * 2. 严格的「代码/数据」物理隔离：仅更新 CODE_ROOT / packages/core / client / 工作区模板，
 *    绝不覆盖 DATA_DIR 中的 config.json、state/、记忆库与用户已编辑的人设文件；
 * 3. 安全下载校验：强制 HTTPS、默认禁止内网/回环跳转、`redirect: 'manual'` 逐跳复检、可选 SHA-256 校验；
 * 4. 原子备份回滚：覆盖前备份旧版本到临时目录，校验完整性或安装依赖失败时自动整目录回滚。
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_ROOT as RUNTIME_CODE_ROOT } from './runtime-paths.js';
import {
  compareSemver,
  parseSemverParts,
  verifyMonorepoUpgradePackage,
  verifyModuleImportGraph,
} from './ops/upgrade-manifest.js';

const FALLBACK_CORE_BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const INSTALL_META_FILE = '.install-meta.json';
export const DEFAULT_BRANCH = 'main';
export const MAX_ARCHIVE_BYTES = 80 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 180 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;

const DEFAULT_ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const ITEMS_TO_SYNC = [
  'package.json',
  'package-lock.json',
  'config.example.json',
  'LICENSE',
  'README.md',
  'AGENTS.md',
  'plugin.json',
  'start.bat',
  'public',
  'scripts',
  'src',
  'dsh',
  'plugins',
  'sidecars',
];

const REQUIRED_VERIFY_FILES = [
  ['package.json'],
  ['src', 'bridge.js'],
  ['public', 'console.html'],
];

function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (net.isIP(h)) {
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
    const parts = h.replace(/^::ffff:/, '').split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      const [a, b] = parts;
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
  }
  return false;
}

export function assertSafeUpdateUrl(rawUrl, { allowedHosts = [], allowInsecure = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`更新地址格式无效: ${rawUrl}`);
  }
  if (u.username || u.password) {
    throw new Error('更新地址禁止包含认证凭据 (userinfo)');
  }
  if (!allowInsecure && u.protocol !== 'https:') {
    throw new Error(`出于供应链安全，更新地址必须使用 https:// 协议: ${u.protocol}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`不支持的更新协议: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const extraHosts = new Set((allowedHosts || []).map((x) => String(x || '').trim().toLowerCase().replace(/^\[|\]$/g, '')).filter(Boolean));
  if (!allowInsecure && isPrivateOrLoopbackHost(host)) {
    throw new Error(`拒绝访问内网或本机更新地址: ${host}`);
  }
  if (!DEFAULT_ALLOWED_HOSTS.has(host) && !extraHosts.has(host)) {
    throw new Error(`更新域名不在受信任白名单内: ${host}（默认仅放行 GitHub 官方域名，自定义镜像需显式加入 updater.allowedHosts）`);
  }
  return u;
}

async function assertSafeResolvedHost(hostname, { allowInsecure = false } = {}) {
  if (allowInsecure || net.isIP(hostname)) return;
  const addrs = await dns.lookup(hostname, { all: true });
  for (const rec of addrs) {
    if (isPrivateOrLoopbackHost(rec.address)) {
      throw new Error(`域名 ${hostname} 解析到受限内网地址 ${rec.address}，已拦截 (DNS rebinding 防护)`);
    }
  }
}

async function readResponseBytesWithLimit(res, maxBytes = MAX_ARCHIVE_BYTES) {
  const lenHdr = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(lenHdr) && lenHdr > maxBytes) {
    throw new Error(`更新包体积超出安全上限 (${Math.round(lenHdr / 1024 / 1024)}MB > ${Math.round(maxBytes / 1024 / 1024)}MB)`);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`更新包体积超出安全上限 (${Math.round(buf.length / 1024 / 1024)}MB)`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        throw new Error(`更新包流式下载超出安全上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`);
      }
      chunks.push(chunk);
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

export const DEFAULT_LOCAL_PROXY_PORTS = [7890, 7897, 7898, 7899, 10809, 10808, 20171, 1081, 2080];
let cachedWinProxy = { at: 0, url: '' };
let cachedLocalProxyProbe = { at: 0, url: '' };

function normalizeHttpProxyUrl(raw = '') {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{1,5}$/.test(s)) {
    const port = Number(s);
    if (port >= 1 && port <= 65535) return `http://127.0.0.1:${port}/`;
    return '';
  }
  let picked = s;
  if (s.includes(';') || s.includes('=')) {
    const parts = s.split(';').map((x) => x.trim()).filter(Boolean);
    const httpsPart = parts.find((p) => /^https=/i.test(p));
    const httpPart = parts.find((p) => /^http=/i.test(p));
    const barePart = parts.find((p) => !p.includes('='));
    const chosen = httpsPart || httpPart || barePart || '';
    picked = chosen.replace(/^(?:https?|socks\d*)=/i, '').trim();
  }
  if (!picked || /^socks/i.test(picked)) return '';
  const withScheme = /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
  try {
    const u = new URL(withScheme);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return '';
    return u.href;
  } catch {
    return '';
  }
}

export async function probeLocalProxyPorts(ports = DEFAULT_LOCAL_PROXY_PORTS, { timeoutMs = 120 } = {}) {
  const useCache = ports === DEFAULT_LOCAL_PROXY_PORTS;
  const now = Date.now();
  if (useCache && (now - cachedLocalProxyProbe.at) < 30_000) {
    return cachedLocalProxyProbe.url;
  }
  const cleanPorts = (Array.isArray(ports) ? ports : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
  if (cleanPorts.length === 0) return '';
  const checks = cleanPorts.map((port) => new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok ? port : 0);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => finish(true));
    try { sock.connect(port, '127.0.0.1'); } catch { finish(false); }
  }));
  const results = await Promise.all(checks);
  const openPort = results.find((p) => p > 0);
  const url = openPort ? `http://127.0.0.1:${openPort}/` : '';
  if (useCache) cachedLocalProxyProbe = { at: Date.now(), url };
  return url;
}

export function resolveUpdateProxyUrl(explicitProxy = '') {
  const direct = normalizeHttpProxyUrl(explicitProxy);
  if (direct) return direct;
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const val = normalizeHttpProxyUrl(process.env[k] || '');
    if (val) return val;
  }
  if (process.platform === 'win32') {
    const now = Date.now();
    if ((now - cachedWinProxy.at) < 15_000) return cachedWinProxy.url;
    let found = '';
    try {
      const r = spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 1500,
      });
      if (r.status === 0 && r.stdout) {
        const en = r.stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
        const srv = r.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        if (en && parseInt(en[1], 16) === 1 && srv && srv[1]) {
          found = normalizeHttpProxyUrl(srv[1]);
        }
      }
    } catch {}
    cachedWinProxy = { at: now, url: found };
    return found;
  }
  return '';
}

export async function resolveEffectiveProxyUrl(explicitProxy = '', { autoProbeLocal = true } = {}) {
  const configured = resolveUpdateProxyUrl(explicitProxy);
  if (configured) return configured;
  if (!autoProbeLocal) return '';
  return probeLocalProxyPorts();
}

export function formatUpdaterFetchError(err, rawUrl = '') {
  const msg = String(err?.message || err || '网络请求失败');
  if (/白名单|内网或本机|https:\/\/|重定向|超出安全上限|检查更新失败|下载更新包失败|未配置|认证凭据/.test(msg)) {
    return msg;
  }
  const cause = err?.cause;
  const subCause = cause?.cause;
  const code = String(subCause?.code || cause?.code || err?.code || '').trim();
  const detailMsg = String(subCause?.message || cause?.message || '').trim();
  const parts = [code, detailMsg && detailMsg !== msg ? detailMsg : ''].filter(Boolean);
  let host = '';
  try { host = new URL(rawUrl).hostname; } catch {}
  const hostPrefix = host ? `连接 ${host} 失败` : '网络请求失败';
  const detail = parts.length > 0 ? parts.join(' · ') : msg;
  return `${hostPrefix}（${detail}；如国内网络直连受限，请确认已开启代理/系统代理或 TUN 模式后重试）`;
}

function isTransientFetchError(err) {
  const msg = String(err?.message || err || '');
  if (/白名单|内网或本机|https:\/\/|重定向|超出安全上限|认证凭据|HTTPS 协议/.test(msg)) return false;
  const code = String(err?.cause?.cause?.code || err?.cause?.code || err?.code || '');
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR|AbortError|TimeoutError|socket hang up/i
    .test(`${msg} ${code} ${err?.name || ''}`);
}

export function httpsGetViaHttpProxy(targetUrl, proxyUrl, {
  headers = {},
  timeoutMs = 30_000,
  maxBytes = MAX_ARCHIVE_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(targetUrl);
      proxy = new URL(proxyUrl);
    } catch (e) {
      reject(e);
      return;
    }
    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
    const mod = proxy.protocol === 'https:' ? https : http;
    let settled = false;
    let req = null;
    let tlsSock = null;
    let tunnelSock = null;

    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`proxy request timeout (${timeoutMs}ms)`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    const cleanupSockets = () => {
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { tlsSock?.destroy(); } catch {}
      try { tunnelSock?.destroy(); } catch {}
    };

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanupSockets();
      reject(err);
    }

    const proxyHeaders = { Host: `${target.hostname}:${targetPort}` };
    if (proxy.username || proxy.password) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`;
    }

    const connectReq = mod.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
      agent: false,
    });
    connectReq.once('error', fail);
    connectReq.once('connect', (proxyRes, socket) => {
      tunnelSock = socket;
      if (proxyRes.statusCode !== 200) {
        fail(Object.assign(new Error(`HTTP 代理 CONNECT 失败 (HTTP ${proxyRes.statusCode})`), { code: 'EPROXYCONNECT' }));
        return;
      }
      tlsSock = tls.connect({ socket, servername: target.hostname });
      tlsSock.once('error', fail);
      const reqHeaders = {
        ...headers,
        Host: target.host,
        'Accept-Encoding': 'identity',
        Connection: 'close',
      };
      req = https.request({
        host: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: reqHeaders,
        agent: false,
        createConnection: () => tlsSock,
      }, (res) => {
        const lenHdr = Number(res.headers['content-length']);
        if (Number.isFinite(lenHdr) && lenHdr > maxBytes) {
          fail(new Error(`更新包体积超出安全上限 (${Math.round(lenHdr / 1024 / 1024)}MB > ${Math.round(maxBytes / 1024 / 1024)}MB)`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            fail(new Error(`更新包流式下载超出安全上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`));
            return;
          }
          chunks.push(chunk);
        });
        res.once('error', fail);
        res.once('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const buf = Buffer.concat(chunks, total);
          const hdrs = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) hdrs.append(k, String(item));
            } else if (v !== undefined) {
              hdrs.set(k, String(v));
            }
          }
          const status = Number(res.statusCode || 0);
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage || '',
            headers: hdrs,
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
            text: async () => buf.toString('utf8'),
            json: async () => JSON.parse(buf.toString('utf8')),
          });
        });
      });
      req.once('error', fail);
      req.end();
    });
    connectReq.end();
  });
}

async function safeFetchWithRedirects(rawUrl, {
  fetchImpl = fetch,
  headers = {},
  timeoutMs = 30_000,
  allowedHosts = [],
  allowInsecure = false,
  maxRedirects = 5,
  proxyUrl = '',
  maxBytes = MAX_ARCHIVE_BYTES,
} = {}) {
  let curUrl = rawUrl;
  const explicitHosts = (allowedHosts || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  const resolvedProxy = fetchImpl === fetch ? await resolveEffectiveProxyUrl(proxyUrl) : '';

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = assertSafeUpdateUrl(curUrl, { allowedHosts: explicitHosts, allowInsecure });
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const canUseProxy = Boolean(resolvedProxy && parsed.protocol === 'https:' && !isPrivateOrLoopbackHost(hostname));

    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (fetchImpl === fetch && canUseProxy) {
          try {
            res = await httpsGetViaHttpProxy(curUrl, resolvedProxy, { headers, timeoutMs, maxBytes });
          } catch (proxyErr) {
            if (Number(maxBytes) > 0 && /超出安全上限/.test(String(proxyErr?.message || ''))) throw proxyErr;
            // 若系统代理未开启或连接被拒，尝试直连兜底一次
            await assertSafeResolvedHost(hostname, { allowInsecure });
            res = await fetchImpl(curUrl, {
              headers,
              redirect: 'manual',
              signal: AbortSignal.timeout(timeoutMs),
            });
          }
        } else {
          if (fetchImpl === fetch) {
            await assertSafeResolvedHost(hostname, { allowInsecure });
          }
          res = await fetchImpl(curUrl, {
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
        }
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && isTransientFetchError(err)) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        throw new Error(formatUpdaterFetchError(err, curUrl), { cause: err });
      }
    }
    if (lastErr) throw new Error(formatUpdaterFetchError(lastErr, curUrl), { cause: lastErr });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      if (!loc) throw new Error(`更新服务器返回 ${res.status} 重定向但缺少 Location 头`);
      const nextUrl = new URL(loc, curUrl).href;
      assertSafeUpdateUrl(nextUrl, { allowedHosts: explicitHosts, allowInsecure });
      curUrl = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error(`更新下载重定向次数超过上限 (${maxRedirects})`);
}

export function formatDisplayVersion(ver = '1.0.0') {
  const clean = String(ver || '1.0.0').trim().replace(/^v/i, '');
  const parts = clean.split('.').filter(Boolean);
  if (parts.length === 1) return `${parts[0]}.0.0`;
  if (parts.length === 2) return `${parts[0]}.${parts[1]}.0`;
  return clean || '1.0.0';
}

export function compareVersions(a = '0.0.0', b = '0.0.0') {
  const pa = String(a || '0').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function resolveRepoSlug(codeRoot = RUNTIME_CODE_ROOT, explicitRepo = '') {
  const cleanExplicit = String(explicitRepo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanExplicit)) return cleanExplicit;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8'));
    const rawUrl = typeof pkg?.repository === 'string' ? pkg.repository : String(pkg?.repository?.url || pkg?.homepage || '');
    const m = rawUrl.match(/github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/|$)/i);
    if (m && m[1]) return m[1];
  } catch {}
  return '';
}

export function readGitHeadMeta(repoDir) {
  const candidates = [repoDir, path.resolve(repoDir, '..'), path.resolve(repoDir, '..', '..'), path.resolve(repoDir, '..', '..', '..')];
  for (const dir of candidates) {
    try {
      const gitDir = path.join(dir, '.git');
      if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) continue;
      const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      let sha = '';
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        const looseRef = path.join(gitDir, ...refRel.split('/'));
        if (fs.existsSync(looseRef)) {
          sha = fs.readFileSync(looseRef, 'utf8').trim();
        } else if (fs.existsSync(path.join(gitDir, 'packed-refs'))) {
          const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
          for (const line of packed.split(/\r?\n/)) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const [hash, refName] = line.split(/\s+/);
            if (refName === refRel && /^[0-9a-f]{40}$/i.test(hash)) { sha = hash; break; }
          }
        }
      } else if (/^[0-9a-f]{40}$/i.test(headRaw)) {
        sha = headRaw;
      }
      if (!sha) continue;
      return {
        commitSha: sha,
        shortSha: sha.slice(0, 7),
        commitDate: '',
        commitMessage: '',
        isGitRepo: true,
      };
    } catch {}
  }
  return null;
}

export function getLocalVersionInfo(codeRoot = RUNTIME_CODE_ROOT) {
  let version = '1.0.0';
  let pkgVersion = '';
  let repo = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8'));
    if (pkg?.version) {
      pkgVersion = String(pkg.version);
      version = pkgVersion;
    }
    repo = resolveRepoSlug(codeRoot);
  } catch {}

  let meta = null;
  try {
    const metaPath = path.join(codeRoot, INSTALL_META_FILE);
    if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {}

  const gitMeta = readGitHeadMeta(codeRoot);
  if (gitMeta) {
    return {
      version,
      displayVersion: formatDisplayVersion(version),
      commitSha: gitMeta.commitSha,
      shortSha: gitMeta.shortSha,
      commitDate: gitMeta.commitDate,
      commitMessage: gitMeta.commitMessage,
      installedAt: meta?.installedAt || '',
      repo: meta?.repo || repo,
      isGitRepo: true,
    };
  }
  if (meta) {
    const effVersion = pkgVersion || meta.version || version;
    return {
      version: effVersion,
      displayVersion: formatDisplayVersion(effVersion),
      commitSha: String(meta.commitSha || ''),
      shortSha: String(meta.commitSha || '').slice(0, 7),
      commitDate: String(meta.commitDate || ''),
      commitMessage: String(meta.commitMessage || ''),
      installedAt: String(meta.installedAt || ''),
      repo: meta.repo || repo,
      isGitRepo: false,
    };
  }
  return {
    version,
    displayVersion: formatDisplayVersion(version),
    commitSha: '',
    shortSha: '',
    commitDate: '',
    commitMessage: '',
    installedAt: '',
    repo,
    isGitRepo: false,
  };
}

export function sameDependencies(oldPkgPath, newPkgPath) {
  try {
    const a = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8'))?.dependencies || {};
    const b = JSON.parse(fs.readFileSync(newPkgPath, 'utf8'))?.dependencies || {};
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function assertSufficientDiskSpace(targetDir, minFreeMb = 150) {
  if (typeof fs.statfsSync !== 'function') return;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const st = fs.statfsSync(targetDir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < minFreeMb * 1024 * 1024) {
      throw new Error(`目标磁盘可用空间不足 ${minFreeMb}MB（当前仅剩 ${(freeBytes / 1024 / 1024).toFixed(1)}MB），已中止更新`);
    }
  } catch (err) {
    if (err?.code === 'ENOSYS' || err?.code === 'ENOTSUP') return;
    throw err;
  }
}

export function copyTreeSafeSync(src, dst, { filter, preserveExisting = false } = {}) {
  if (typeof filter === 'function' && !filter(src)) return;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const childSrc = path.join(src, entry.name);
      if (typeof filter === 'function' && !filter(childSrc)) continue;
      const childDst = path.join(dst, entry.name);
      copyTreeSafeSync(childSrc, childDst, { filter, preserveExisting });
    }
    return;
  }
  if (st.isFile()) {
    if (preserveExisting && fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function parsePaxHeaderRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp <= pos) break;
    const lenStr = buf.subarray(pos, sp).toString('ascii').trim();
    const recLen = parseInt(lenStr, 10);
    if (!Number.isInteger(recLen) || recLen <= (sp - pos + 1) || pos + recLen > buf.length) break;
    let recEnd = pos + recLen;
    if (buf[recEnd - 1] === 0x0a) recEnd -= 1;
    const kvStr = buf.subarray(sp + 1, recEnd).toString('utf8');
    const eq = kvStr.indexOf('=');
    if (eq > 0) out[kvStr.slice(0, eq)] = kvStr.slice(eq + 1);
    pos += recLen;
  }
  return out;
}

function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function readTarOctalOrBinarySize(block, start, length) {
  const first = block[start];
  if ((first & 0x80) !== 0) {
    let val = 0n;
    for (let i = start + 1; i < start + length; i += 1) {
      val = (val << 8n) | BigInt(block[i]);
    }
    if (val > BigInt(MAX_SINGLE_FILE_BYTES)) {
      throw new Error(`压缩包内单文件体积声明异常，超出安全上限 (${MAX_SINGLE_FILE_BYTES} bytes)`);
    }
    return Number(val);
  }
  const s = readTarString(block, start, length).trim();
  if (!s) return 0;
  const parsed = parseInt(s, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function resolveSafeTargetPath(rootResolved, rawRelPath, stripComponents = 0) {
  const normalized = String(rawRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return null;
  const rawSegs = normalized.split('/').filter(Boolean);
  if (rawSegs.length <= stripComponents) return null;
  const relSegs = rawSegs.slice(stripComponents);
  if (relSegs.some((seg) => seg === '.' || seg === '..' || /[\u0000-\u001f]/.test(seg))) {
    throw new Error(`更新包内包含不安全路径段: ${normalized}`);
  }
  const targetPath = path.resolve(rootResolved, ...relSegs);
  const relCheck = path.relative(rootResolved, targetPath);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`拒绝越界解包路径: ${normalized}`);
  }
  return targetPath;
}

export function extractTarGzBufferSync(gzBuf, destDir, { stripComponents = 1, maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES } = {}) {
  const buf = Buffer.isBuffer(gzBuf) ? gzBuf : Buffer.from(gzBuf);
  if (buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error(`更新压缩包体积过大（超过 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)}MB 上限）`);
  }
  const tarBuf = zlib.gunzipSync(buf, { maxOutputLength: maxUncompressedBytes });
  const rootResolved = path.resolve(destDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextGnuLongPath = '';
  let extractedFiles = 0;
  let totalWritten = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) continue;

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = readTarOctalOrBinarySize(header, 124, 12);
    if (nextPax && nextPax.size !== undefined) {
      const paxSize = parseInt(String(nextPax.size).trim(), 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }
    if (size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`更新包内单文件超过 ${MAX_SINGLE_FILE_BYTES} 字节安全上限`);
    }

    const dataStart = offset;
    const dataEnd = Math.min(tarBuf.length, dataStart + size);
    const body = tarBuf.subarray(dataStart, dataEnd);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'g') { globalPax = { ...globalPax, ...parsePaxHeaderRecords(body) }; continue; }
    if (typeFlag === 'x') { nextPax = parsePaxHeaderRecords(body); continue; }
    if (typeFlag === 'L') {
      const nul = body.indexOf(0);
      nextGnuLongPath = (nul >= 0 ? body.subarray(0, nul) : body).toString('utf8');
      continue;
    }

    const ustarName = readTarString(header, 0, 100);
    const magic = readTarString(header, 257, 6);
    const ustarPrefix = magic.startsWith('ustar') ? readTarString(header, 345, 155) : '';
    const baseEntryPath = ustarPrefix ? `${ustarPrefix}/${ustarName}` : ustarName;
    const rawPath = (nextPax && nextPax.path) || nextGnuLongPath || globalPax.path || baseEntryPath;
    nextPax = null;
    nextGnuLongPath = '';

    const targetPath = resolveSafeTargetPath(rootResolved, rawPath, stripComponents);
    if (!targetPath) continue;

    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`更新包包含被禁止的链接条目 (${typeFlag}): ${rawPath}`);
    }
    if (typeFlag === '5') {
      fs.mkdirSync(targetPath, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '7') {
      totalWritten += body.length;
      if (totalWritten > maxUncompressedBytes) {
        throw new Error(`更新包解压总字节数超过 ${maxUncompressedBytes} 安全上限（疑似解压炸弹）`);
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, body);
      extractedFiles += 1;
    }
  }
  return { extractedFiles };
}

export function extractZipBufferSync(zipBuf, destDir, { stripComponents = 0, maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES } = {}) {
  const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
  if (buf.length < 22) throw new Error('ZIP 文件过小或格式无效');
  if (buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error(`ZIP 更新包体积过大（超过 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)}MB 上限）`);
  }

  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('未找到 ZIP 中央目录结束标记 (EOCD)');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const rootResolved = path.resolve(destDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  let extractedFiles = 0;
  let totalWritten = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error(`ZIP 中央目录记录损坏 (entry ${i})`);
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const compressedSize = buf.readUInt32LE(cdOffset + 20);
    const declaredUncompressed = buf.readUInt32LE(cdOffset + 24);
    const fileNameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const nameStr = buf.subarray(cdOffset + 46, cdOffset + 46 + fileNameLen).toString('utf8');
    cdOffset += 46 + fileNameLen + extraLen + commentLen;

    if (declaredUncompressed > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP 条目 ${nameStr} 超过单文件解压上限`);
    }

    const targetPath = resolveSafeTargetPath(rootResolved, nameStr, stripComponents);
    if (!targetPath) continue;
    if (nameStr.endsWith('/')) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${nameStr}`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`ZIP 条目数据越界: ${nameStr}`);

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) content = rawSlice;
    else if (method === 8) content = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_SINGLE_FILE_BYTES });
    else throw new Error(`不支持的 ZIP 压缩方法 ${method}: ${nameStr}`);

    totalWritten += content.length;
    if (totalWritten > maxUncompressedBytes) {
      throw new Error(`ZIP 解压总字节数超过 ${maxUncompressedBytes} 安全上限（疑似解压炸弹）`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    extractedFiles += 1;
  }
  return { extractedFiles };
}

function locateExtractedBridgeRoot(stagingDir, dstDir = '') {
  if (fs.existsSync(path.join(stagingDir, 'package.json')) && fs.existsSync(path.join(stagingDir, 'src', 'bridge.js'))) {
    return stagingDir;
  }
  const resolvedDst = path.resolve(dstDir || RUNTIME_CODE_ROOT);
  const preferredName = path.basename(path.dirname(resolvedDst)).toLowerCase();
  const isDshEdition = preferredName.includes('dsh') || fs.existsSync(path.join(resolvedDst, 'scripts', 'setup-dsh.mjs'));
  const preferredEdition = isDshEdition ? 'pure-dsh' : 'pure-agy';
  const cands = [path.join(stagingDir, 'bridge')];
  if (preferredEdition === 'pure-dsh') {
    cands.push(path.join(stagingDir, 'pure-dsh', 'bridge'), path.join(stagingDir, 'pure-agy', 'bridge'));
  } else {
    cands.push(path.join(stagingDir, 'pure-agy', 'bridge'), path.join(stagingDir, 'pure-dsh', 'bridge'));
  }
  for (const cand of cands) {
    if (fs.existsSync(path.join(cand, 'package.json')) && fs.existsSync(path.join(cand, 'src', 'bridge.js'))) {
      return cand;
    }
  }
  try {
    for (const ent of fs.readdirSync(stagingDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(stagingDir, ent.name);
      if (fs.existsSync(path.join(sub, 'package.json')) && fs.existsSync(path.join(sub, 'src', 'bridge.js'))) {
        return sub;
      }
      const subBridge = path.join(sub, 'bridge');
      if (fs.existsSync(path.join(subBridge, 'package.json')) && fs.existsSync(path.join(subBridge, 'src', 'bridge.js'))) {
        return subBridge;
      }
      const subOrder = preferredEdition === 'pure-dsh'
        ? [path.join(sub, 'pure-dsh', 'bridge'), path.join(sub, 'pure-agy', 'bridge')]
        : [path.join(sub, 'pure-agy', 'bridge'), path.join(sub, 'pure-dsh', 'bridge')];
      for (const sb of subOrder) {
        if (fs.existsSync(path.join(sb, 'package.json')) && fs.existsSync(path.join(sb, 'src', 'bridge.js'))) {
          return sb;
        }
      }
    }
  } catch {}
  return stagingDir;
}

function findMonorepoRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 5; i += 1) {
    if (fs.existsSync(path.join(cur, 'packages', 'core', 'bridge'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

function locateExtractedCoreRoot(bridgeRoot) {
  const mono = findMonorepoRoot(bridgeRoot);
  if (mono) return path.join(mono, 'packages', 'core');
  const editionRoot = path.dirname(bridgeRoot);
  const cand1 = path.resolve(editionRoot, '..', 'packages', 'core');
  if (fs.existsSync(path.join(cand1, 'bridge'))) return cand1;
  const cand2 = path.resolve(editionRoot, 'packages', 'core');
  if (fs.existsSync(path.join(cand2, 'bridge'))) return cand2;
  return '';
}

function verifyStagingIntegrity(bridgeRoot) {
  for (const segs of REQUIRED_VERIFY_FILES) {
    const f = path.join(bridgeRoot, ...segs);
    if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
      throw new Error(`更新包不完整：缺失或空文件 ${segs.join('/')}`);
    }
  }
  const coreRoot = locateExtractedCoreRoot(bridgeRoot);
  if (coreRoot) {
    for (const segs of [['bridge', 'src', 'runtime-paths.js'], ['bridge', 'src', 'onebot-client.js']]) {
      const f = path.join(coreRoot, ...segs);
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
        throw new Error(`更新包共享核心缺失: packages/core/${segs.join('/')}`);
      }
    }
  }
  // V2.0.0+ 薄入口校验（不依赖 coreRoot 存在与否，缺 packages/core 直接拒收防变砖）
  const bridgeEntryText = fs.readFileSync(path.join(bridgeRoot, 'src', 'bridge.js'), 'utf8');
  if (bridgeEntryText.includes('bridge-core.js')) {
    if (!coreRoot) {
      throw new Error('更新包 V2 核心引擎缺失: 未找到 packages/core 共享核心目录');
    }
    for (const segs of [
      ['bridge', 'src', 'bridge-core.js'],
      ['bridge', 'src', 'message-pipeline.js'],
      ['bridge', 'src', 'api', 'routes', 'system-routes.js'],
    ]) {
      const f = path.join(coreRoot, ...segs);
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
        throw new Error(`更新包 V2 核心引擎缺失: packages/core/${segs.join('/')}`);
      }
    }
  }
  const clientEntry = path.join(path.dirname(bridgeRoot), 'client', 'server.mjs');
  if (fs.existsSync(clientEntry) && fs.readFileSync(clientEntry, 'utf8').includes('server-core.mjs')) {
    if (!coreRoot) {
      throw new Error('更新包 V2 客户端核心缺失: 未找到 packages/core 共享核心目录');
    }
    for (const segs of [
      ['client', 'server-core.mjs'],
      ['client', 'ui.html'],
    ]) {
      const f = path.join(coreRoot, ...segs);
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
        throw new Error(`更新包 V2 客户端核心缺失: packages/core/${segs.join('/')}`);
      }
    }
  }
}

function verifyArchiveSha256(buf, expectedSha256) {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!expected) return;
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('提供的 SHA-256 摘要格式无效');
  }
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))) {
    throw new Error(`更新包 SHA-256 校验不匹配（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
  }
}

function runCommandAsync(cmd, args, { cwd, timeoutMs = 120_000, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments,
    });
    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr, error });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(-1, new Error('command timeout'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (c) => { if (stdout.length < 65536) stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { if (stderr.length < 65536) stderr += c.toString('utf8'); });
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

function assertNotSymlinkPath(p) {
  if (!fs.existsSync(p)) return;
  const lst = fs.lstatSync(p);
  if (lst.isSymbolicLink()) {
    throw new Error(`更新器拒绝跟随符号链接/Junction：${p}`);
  }
}

function copyTreeCountSync(src, dst, opts = {}) {
  let count = 0;
  const countWrap = (p) => {
    const ok = typeof opts.filter === 'function' ? opts.filter(p) : true;
    return ok;
  };
  const walkAndCount = (s, d) => {
    if (!countWrap(s)) return;
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) return;
    assertNotSymlinkPath(d);
    if (st.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      for (const entry of fs.readdirSync(s, { withFileTypes: true })) {
        walkAndCount(path.join(s, entry.name), path.join(d, entry.name));
      }
      return;
    }
    if (st.isFile()) {
      if (opts.preserveExisting && fs.existsSync(d)) return;
      fs.mkdirSync(path.dirname(d), { recursive: true });
      assertNotSymlinkPath(path.dirname(d));
      fs.copyFileSync(s, d);
      count += 1;
    }
  };
  walkAndCount(src, dst);
  return count;
}

function pruneNewEntriesInTarget(bakDir, curDir, filter = null) {
  if (!fs.existsSync(curDir)) return;
  if (typeof filter === 'function' && !filter(curDir)) return;
  const curStat = fs.lstatSync(curDir);
  if (!curStat.isDirectory()) {
    if (!fs.existsSync(bakDir)) fs.rmSync(curDir, { recursive: true, force: true });
    return;
  }
  if (!fs.existsSync(bakDir)) {
    fs.rmSync(curDir, { recursive: true, force: true });
    return;
  }
  for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
    const cPath = path.join(curDir, entry.name);
    if (typeof filter === 'function' && !filter(cPath)) continue;
    const bPath = path.join(bakDir, entry.name);
    if (!fs.existsSync(bPath)) {
      fs.rmSync(cPath, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      pruneNewEntriesInTarget(bPath, cPath, filter);
    }
  }
}

function readPackageVersionSafe(pkgJsonPath) {
  try {
    if (!fs.existsSync(pkgJsonPath)) return '';
    const j = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    return String(j?.version || '').trim();
  } catch {
    return '';
  }
}

function isSensitiveOrRuntimeRelPathForRollback(relNorm, baseName) {
  const segs = relNorm ? relNorm.split('/').filter(Boolean) : [];
  const hasDir = (name) => segs.includes(name);
  return (
    hasDir('node_modules')
    || baseName.endsWith('.tmp')
    || baseName.includes('.bak')
    || baseName === 'config.json'
    || hasDir('state')
    || hasDir('data')
    || hasDir('logs')
    || baseName === '.client-token'
    || baseName === '.client-pid'
    || baseName === 'webview2loader.dll'
  );
}

function makeSyncRelFilter(baseDir, kind = 'bridge') {
  return (p) => {
    const rel = path.relative(baseDir, p).replace(/\\/g, '/').toLowerCase();
    if (!rel || rel === '.') return true;
    const base = path.basename(rel);
    if (isSensitiveOrRuntimeRelPathForRollback(rel, base)) return false;
    if (kind === 'client') {
      const segs = rel.split('/').filter(Boolean);
      if (segs.includes('browser-profile') || segs.includes('client-profile') || segs.includes('webview2-profile')) return false;
      if (base.endsWith('.log') || base.endsWith('.exe') || base.endsWith('.dll') || base === 'settings.json' || base === 'ui.custom.html') return false;
    }
    return true;
  };
}

/** 客户端延迟事务：待新版客户端健康拉起后安全清理回滚备份 */
export function finalizeDeferredBackupCleanup(tx) {
  const backupBase = String(tx?.backupBase || '').trim();
  if (!backupBase) return { ok: true, cleaned: false };
  try {
    if (fs.existsSync(backupBase)) fs.rmSync(backupBase, { recursive: true, force: true });
    return { ok: true, cleaned: true };
  } catch (err) {
    return { ok: false, cleaned: false, error: err?.message || String(err) };
  }
}

/** 客户端延迟事务：若新版客户端重启后无法健康监听端口，依据持久化事务记录自动回滚旧版代码 */
export function rollbackDeferredUpdate(tx) {
  const records = Array.isArray(tx?.records) ? tx.records : [];
  const errors = [];
  for (const rec of records) {
    try {
      const filter = makeSyncRelFilter(rec.targetPath, rec.filterKind || 'bridge');
      if (!rec.existedBefore) {
        if (fs.existsSync(rec.targetPath)) fs.rmSync(rec.targetPath, { recursive: true, force: true });
      } else {
        pruneNewEntriesInTarget(rec.bakDst, rec.targetPath, filter);
        if (fs.existsSync(rec.bakDst)) copyTreeSafeSync(rec.bakDst, rec.targetPath);
      }
    } catch (rbErr) {
      errors.push(`${path.basename(rec.targetPath || '')}: ${rbErr?.message ?? rbErr}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

async function applyStagingToCodeRoot({ bridgeRoot, dstDir, method, meta = {} }) {
  verifyStagingIntegrity(bridgeRoot);
  fs.mkdirSync(dstDir, { recursive: true });

  const dstEditionDir = path.dirname(dstDir);
  const srcEditionDir = path.dirname(bridgeRoot);
  const srcCoreRoot = locateExtractedCoreRoot(bridgeRoot);
  const dstMonorepoRoot = findMonorepoRoot(dstDir) || path.resolve(dstEditionDir, '..');
  const srcMonorepoRoot = findMonorepoRoot(bridgeRoot) || path.resolve(srcEditionDir, '..');
  const dstCoreRoot = fs.existsSync(path.join(dstMonorepoRoot, 'packages', 'core'))
    ? path.join(dstMonorepoRoot, 'packages', 'core')
    : '';

  // ── 统一防降级门禁（第一次写入前即拒绝所有旧包） ──
  const incomingVer = readPackageVersionSafe(path.join(srcMonorepoRoot, 'package.json'))
    || readPackageVersionSafe(path.join(bridgeRoot, 'package.json'));
  const currentVer = readPackageVersionSafe(path.join(dstMonorepoRoot, 'package.json'))
    || readPackageVersionSafe(path.join(dstDir, 'package.json'));
  if (!meta.allowDowngrade && incomingVer && currentVer && parseSemverParts(incomingVer) && parseSemverParts(currentVer)) {
    if (compareSemver(incomingVer, currentVer) < 0) {
      const err = new Error(`更新包版本 (${incomingVer}) 低于当前已安装版本 (${currentVer})，已阻断降级覆盖以防安装目录损坏`);
      err.code = 'E_UPGRADE_DOWNGRADE_BLOCKED';
      throw err;
    }
  }

  // 若更新包已切换为 V2 薄入口，但本地目录缺少 packages/core，则立刻中止并指引按整仓迁移，防止覆盖变砖
  const incomingBridgeText = fs.existsSync(path.join(bridgeRoot, 'src', 'bridge.js'))
    ? fs.readFileSync(path.join(bridgeRoot, 'src', 'bridge.js'), 'utf8')
    : '';
  if (incomingBridgeText.includes('bridge-core.js') && (!srcCoreRoot || !dstCoreRoot)) {
    throw new Error('当前安装目录缺少共享核心 packages/core，无法直接覆写 V2.0.0 薄入口；请按 docs/V2.0.0升级与魔改迁移指南.md 或 MIGRATION_FROM_LEGACY.md 以整仓结构迁移');
  }
  const hasRootPkg = fs.existsSync(path.join(dstMonorepoRoot, 'package.json'))
    && fs.existsSync(path.join(srcMonorepoRoot, 'package.json'));
  const isMonorepoTarget = Boolean(
    srcCoreRoot && dstCoreRoot && hasRootPkg
    && fs.existsSync(path.join(srcMonorepoRoot, 'pure-agy'))
    && fs.existsSync(path.join(srcMonorepoRoot, 'pure-dsh'))
  );

  // ── 统一包身份、核心全集与 ESM 完整依赖图预检（拒绝残包与破坏性混装） ──
  if (isMonorepoTarget) {
    const monoPre = verifyMonorepoUpgradePackage({
      packageDir: srcMonorepoRoot,
      targetDir: dstMonorepoRoot,
    });
    if (!monoPre.ok) {
      throw new Error(`更新包预检未通过（${monoPre.reason}）：${monoPre.detail || ''}`);
    }
  } else {
    const graphPre = verifyModuleImportGraph(bridgeRoot, ['src/bridge.js']);
    if (!graphPre.ok) {
      throw new Error(`更新包模块依赖预检未通过：${graphPre.detail || ''}`);
    }
  }

  const corePkgOk = !(srcCoreRoot && dstCoreRoot
    && fs.existsSync(path.join(dstCoreRoot, 'bridge', 'package.json'))
    && fs.existsSync(path.join(srcCoreRoot, 'bridge', 'package.json')))
    || sameDependencies(path.join(dstCoreRoot, 'bridge', 'package.json'), path.join(srcCoreRoot, 'bridge', 'package.json'));
  const rootPkgOk = !hasRootPkg
    || sameDependencies(path.join(dstMonorepoRoot, 'package.json'), path.join(srcMonorepoRoot, 'package.json'));

  const depsUnchanged = (fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk'))
    || fs.existsSync(path.join(dstMonorepoRoot, 'node_modules', '@modelcontextprotocol', 'sdk')))
    && sameDependencies(path.join(dstDir, 'package.json'), path.join(bridgeRoot, 'package.json'))
    && corePkgOk
    && rootPkgOk;

  const makeRelFilter = makeSyncRelFilter;

  // 单一真源 SYNC_MANIFEST：备份快照与目标写入同源同步；Monorepo 下双端入口同时同步，彻底根除跨端混装
  const coreWillSync = Boolean(srcCoreRoot && dstCoreRoot && path.resolve(srcCoreRoot) !== path.resolve(bridgeRoot, '..'));
  const curEditionName = path.basename(dstEditionDir).toLowerCase();
  const siblingEditionName = curEditionName === 'pure-agy' ? 'pure-dsh' : (curEditionName === 'pure-dsh' ? 'pure-agy' : '');
  const siblingSrcEditionDir = siblingEditionName ? path.join(srcMonorepoRoot, siblingEditionName) : '';
  const siblingDstEditionDir = siblingEditionName ? path.join(dstMonorepoRoot, siblingEditionName) : '';
  const syncSiblingEdition = Boolean(
    coreWillSync && hasRootPkg && siblingEditionName
    && fs.existsSync(path.join(siblingSrcEditionDir, 'bridge'))
    && fs.existsSync(siblingDstEditionDir)
  );

  const syncEntries = [
    ...ITEMS_TO_SYNC.map((rel) => ({
      key: `bridge_${rel}`,
      srcPath: path.join(bridgeRoot, rel),
      dstPath: path.join(dstDir, rel),
      filterKind: 'bridge',
    })),
    {
      key: 'roles',
      srcPath: path.join(bridgeRoot, 'roles'),
      dstPath: path.join(dstDir, 'roles'),
      filterKind: 'bridge',
      preserveExisting: true,
    },
    {
      key: 'meta',
      srcPath: '',
      dstPath: path.join(dstDir, INSTALL_META_FILE),
      filterKind: 'bridge',
      snapshotOnly: true,
    },
    ...(fs.existsSync(path.join(dstEditionDir, 'client')) ? [{
      key: 'client',
      srcPath: path.join(srcEditionDir, 'client'),
      dstPath: path.join(dstEditionDir, 'client'),
      filterKind: 'client',
    }] : []),
    ...(fs.existsSync(path.join(dstEditionDir, 'agy-workspace')) ? [{
      key: 'agy_ws',
      srcPath: path.join(srcEditionDir, 'agy-workspace'),
      dstPath: path.join(dstEditionDir, 'agy-workspace'),
      filterKind: 'bridge',
    }] : []),
    ...(syncSiblingEdition ? [
      ...ITEMS_TO_SYNC.map((rel) => ({
        key: `sib_bridge_${rel}`,
        srcPath: path.join(siblingSrcEditionDir, 'bridge', rel),
        dstPath: path.join(siblingDstEditionDir, 'bridge', rel),
        filterKind: 'bridge',
      })),
      ...(fs.existsSync(path.join(siblingSrcEditionDir, 'bridge', 'roles')) ? [{
        key: 'sib_roles',
        srcPath: path.join(siblingSrcEditionDir, 'bridge', 'roles'),
        dstPath: path.join(siblingDstEditionDir, 'bridge', 'roles'),
        filterKind: 'bridge',
        preserveExisting: true,
      }] : []),
      ...(fs.existsSync(path.join(siblingDstEditionDir, 'client')) && fs.existsSync(path.join(siblingSrcEditionDir, 'client')) ? [{
        key: 'sib_client',
        srcPath: path.join(siblingSrcEditionDir, 'client'),
        dstPath: path.join(siblingDstEditionDir, 'client'),
        filterKind: 'client',
      }] : []),
      ...(fs.existsSync(path.join(siblingDstEditionDir, 'agy-workspace')) && fs.existsSync(path.join(siblingSrcEditionDir, 'agy-workspace')) ? [{
        key: 'sib_agy_ws',
        srcPath: path.join(siblingSrcEditionDir, 'agy-workspace'),
        dstPath: path.join(siblingDstEditionDir, 'agy-workspace'),
        filterKind: 'bridge',
      }] : []),
    ] : []),
    ...(coreWillSync ? [{
      key: 'core',
      srcPath: srcCoreRoot,
      dstPath: dstCoreRoot,
      filterKind: 'bridge',
    }] : []),
    ...(hasRootPkg ? [
      { key: 'root_pkg', srcPath: path.join(srcMonorepoRoot, 'package.json'), dstPath: path.join(dstMonorepoRoot, 'package.json'), filterKind: 'bridge' },
      { key: 'root_lock', srcPath: path.join(srcMonorepoRoot, 'package-lock.json'), dstPath: path.join(dstMonorepoRoot, 'package-lock.json'), filterKind: 'bridge' },
      ...(fs.existsSync(path.join(srcMonorepoRoot, 'README.md')) ? [{
        key: 'root_readme',
        srcPath: path.join(srcMonorepoRoot, 'README.md'),
        dstPath: path.join(dstMonorepoRoot, 'README.md'),
        filterKind: 'bridge',
      }] : []),
      ...(fs.existsSync(path.join(srcMonorepoRoot, 'AGENTS.md')) ? [{
        key: 'root_agents',
        srcPath: path.join(srcMonorepoRoot, 'AGENTS.md'),
        dstPath: path.join(dstMonorepoRoot, 'AGENTS.md'),
        filterKind: 'bridge',
      }] : []),
      ...(fs.existsSync(path.join(srcMonorepoRoot, 'docs', 'V2.0.0升级与魔改迁移指南.md')) ? [{
        key: 'root_v2_guide',
        srcPath: path.join(srcMonorepoRoot, 'docs', 'V2.0.0升级与魔改迁移指南.md'),
        dstPath: path.join(dstMonorepoRoot, 'docs', 'V2.0.0升级与魔改迁移指南.md'),
        filterKind: 'bridge',
      }] : []),
      ...(fs.existsSync(path.join(srcMonorepoRoot, 'docs', 'images')) ? [{
        key: 'root_docs_images',
        srcPath: path.join(srcMonorepoRoot, 'docs', 'images'),
        dstPath: path.join(dstMonorepoRoot, 'docs', 'images'),
        filterKind: 'bridge',
      }] : []),
      ...(fs.existsSync(path.join(srcMonorepoRoot, 'tools')) ? [{
        key: 'root_tools',
        srcPath: path.join(srcMonorepoRoot, 'tools'),
        dstPath: path.join(dstMonorepoRoot, 'tools'),
        filterKind: 'bridge',
      }] : []),
    ] : []),
  ];

  // V2.0.0 架构合并后需清理的 v1.x 幽灵旧文件（双端同步清理；仅当对应目录已纳入本轮备份且新核心就位时才删，失败 100% 回滚）
  const obsoleteCleanupPairs = [
    [path.join(dstDir, 'src', 'message-pipeline.js'), dstCoreRoot ? path.join(dstCoreRoot, 'bridge', 'src', 'message-pipeline.js') : ''],
    [path.join(dstDir, 'src', 'api', 'routes', 'system-routes.js'), dstCoreRoot ? path.join(dstCoreRoot, 'bridge', 'src', 'api', 'routes', 'system-routes.js') : ''],
    [path.join(dstEditionDir, 'client', 'ui.html'), dstCoreRoot ? path.join(dstCoreRoot, 'client', 'ui.html') : ''],
    ...(syncSiblingEdition ? [
      [path.join(siblingDstEditionDir, 'bridge', 'src', 'message-pipeline.js'), dstCoreRoot ? path.join(dstCoreRoot, 'bridge', 'src', 'message-pipeline.js') : ''],
      [path.join(siblingDstEditionDir, 'bridge', 'src', 'api', 'routes', 'system-routes.js'), dstCoreRoot ? path.join(dstCoreRoot, 'bridge', 'src', 'api', 'routes', 'system-routes.js') : ''],
      [path.join(siblingDstEditionDir, 'client', 'ui.html'), dstCoreRoot ? path.join(dstCoreRoot, 'client', 'ui.html') : ''],
    ] : []),
    ...(coreWillSync ? [
      [path.join(dstCoreRoot, 'bridge', 'src', 'mind', 'desktop-eye.js'), path.join(dstCoreRoot, 'bridge', 'src', 'bridge-core.js')],
      [path.join(dstCoreRoot, 'bridge', 'src', 'mind', 'mood-outbox.js'), path.join(dstCoreRoot, 'bridge', 'src', 'bridge-core.js')],
      [path.join(dstCoreRoot, 'client', 'icon.png'), path.join(dstCoreRoot, 'bridge', 'public', 'icon.png')],
    ] : []),
  ];

  // 快照备份旧文件（并记录原本不存在的目标，回滚时同步清理新增残留文件）
  const backupBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tealbridge-rollback-'));
  const backupRecords = [];
  let preserveBackupOnExit = false;
  let depsModified = false;

  try {
    for (const item of syncEntries) {
      const existedBefore = fs.existsSync(item.dstPath);
      const bakDst = path.join(backupBase, item.key);
      const dstFilter = makeRelFilter(item.dstPath, item.filterKind);
      if (existedBefore) {
        copyTreeSafeSync(item.dstPath, bakDst, { filter: dstFilter });
      }
      backupRecords.push({ bakDst, targetPath: item.dstPath, existedBefore, filterKind: item.filterKind, filter: dstFilter });
    }

    let updatedFiles = 0;
    for (const item of syncEntries) {
      if (item.snapshotOnly || !item.srcPath || !fs.existsSync(item.srcPath)) continue;
      updatedFiles += copyTreeCountSync(item.srcPath, item.dstPath, {
        filter: makeRelFilter(item.srcPath, item.filterKind),
        preserveExisting: Boolean(item.preserveExisting),
      });
    }

    // 清理已被新共享核心替代的 v1.x 过期文件，避免用户/AI 误改旧幽灵文件
    for (const [obsoletePath, replacementPath] of obsoleteCleanupPairs) {
      if (obsoletePath && replacementPath && fs.existsSync(obsoletePath) && fs.existsSync(replacementPath)) {
        try { fs.rmSync(obsoletePath, { force: true }); } catch {}
      }
    }

    verifyStagingIntegrity(dstDir);
    // 1. 静态完整依赖图与语法校验先于 npm install：源码有错绝不改写 node_modules，且双端均通过才放行
    if (isMonorepoTarget) {
      const postGraph = verifyModuleImportGraph(dstMonorepoRoot);
      if (!postGraph.ok) {
        throw new Error(`升级后双端模块依赖校验失败：${postGraph.detail}`);
      }
    } else {
      const postGraph = verifyModuleImportGraph(dstDir, ['src/bridge.js']);
      if (!postGraph.ok) {
        throw new Error(`升级后模块依赖校验失败：${postGraph.detail}`);
      }
    }
    if (typeof meta.verifyStatic === 'function') {
      await meta.verifyStatic(dstDir);
    }

    const installCwd = hasRootPkg ? dstMonorepoRoot : dstDir;
    if (!depsUnchanged && !meta.skipNpmInstall) {
      depsModified = true;
      const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund'];
      const npmRes = process.platform === 'win32'
        ? await runCommandAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${npmArgs.join(' ')}"`], {
            cwd: installCwd,
            timeoutMs: 180_000,
            windowsVerbatimArguments: true,
          })
        : await runCommandAsync('npm', npmArgs, { cwd: installCwd, timeoutMs: 180_000 });
      if (npmRes.status !== 0) {
        throw new Error(`安装更新后的 npm 依赖失败：${(npmRes.stderr || npmRes.stdout || '').slice(0, 260)}`);
      }
    }

    let version = meta.version || '1.0.0';
    try {
      const newPkg = JSON.parse(fs.readFileSync(path.join(dstDir, 'package.json'), 'utf8'));
      if (newPkg?.version) version = String(newPkg.version);
    } catch {}

    const payload = {
      version,
      commitSha: String(meta.commitSha || ''),
      commitDate: String(meta.commitDate || new Date().toISOString()),
      commitMessage: String(meta.commitMessage || ''),
      installedAt: new Date().toISOString(),
      repo: String(meta.repo || ''),
      branch: String(meta.branch || DEFAULT_BRANCH),
      method,
    };
    fs.writeFileSync(path.join(dstDir, INSTALL_META_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

    // 2. 依赖与元数据全部就绪后，执行运行期验收（如桥接启动+自定义端口探活）；失败则在删除 backupBase 前自动回滚
    if (typeof meta.verifyInstalled === 'function') {
      await meta.verifyInstalled(dstDir);
    }
    let rollbackTransaction = null;
    if (meta.deferBackupCleanup) {
      preserveBackupOnExit = true;
      rollbackTransaction = {
        backupBase,
        dstDir,
        version,
        createdAt: new Date().toISOString(),
        records: backupRecords.map(({ bakDst, targetPath, existedBefore, filterKind }) => ({
          bakDst,
          targetPath,
          existedBefore,
          filterKind,
        })),
      };
    }
    return {
      ok: true,
      method,
      updatedFiles,
      depsUpdated: !depsUnchanged,
      rollbackTransaction,
      current: {
        version,
        displayVersion: formatDisplayVersion(version),
        commitSha: payload.commitSha,
        shortSha: payload.commitSha.slice(0, 7),
      },
    };
  } catch (err) {
    const rollbackErrors = [];
    for (const rec of backupRecords) {
      try {
        if (!rec.existedBefore) {
          if (fs.existsSync(rec.targetPath)) fs.rmSync(rec.targetPath, { recursive: true, force: true });
        } else {
          pruneNewEntriesInTarget(rec.bakDst, rec.targetPath, rec.filter);
          if (fs.existsSync(rec.bakDst)) copyTreeSafeSync(rec.bakDst, rec.targetPath);
        }
      } catch (rbErr) {
        rollbackErrors.push(`${path.basename(rec.targetPath)}: ${rbErr?.message ?? rbErr}`);
      }
    }
    // 若本轮已触发过 npm install 修改了 node_modules，还原旧 lockfile 后自动重装旧依赖树保证旧版可起
    if (depsModified && !meta.skipNpmInstall && rollbackErrors.length === 0) {
      try {
        const rbCwd = hasRootPkg ? dstMonorepoRoot : dstDir;
        const hasLock = fs.existsSync(path.join(rbCwd, 'package-lock.json'));
        const rbArgs = [hasLock ? 'ci' : 'install', '--omit=dev', '--no-audit', '--no-fund'];
        const rbNpm = process.platform === 'win32'
          ? await runCommandAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${rbArgs.join(' ')}"`], {
              cwd: rbCwd,
              timeoutMs: 180_000,
              windowsVerbatimArguments: true,
            })
          : await runCommandAsync('npm', rbArgs, { cwd: rbCwd, timeoutMs: 180_000 });
        if (rbNpm.status !== 0) {
          rollbackErrors.push(`依赖树回滚失败: ${(rbNpm.stderr || rbNpm.stdout || '').slice(0, 160)}`);
        }
      } catch (depRbErr) {
        rollbackErrors.push(`依赖树回滚异常: ${depRbErr?.message ?? depRbErr}`);
      }
    }
    if (rollbackErrors.length > 0) {
      preserveBackupOnExit = true;
    }
    const rbSuffix = rollbackErrors.length > 0
      ? `（⚠️ 部分文件回滚异常: ${rollbackErrors.join('; ')}；已保留原版备份目录供手工恢复：${backupBase}）`
      : '（已自动回滚至升级前版本）';
    throw new Error(`${err?.message || err}${rbSuffix}`);
  } finally {
    if (!preserveBackupOnExit) {
      try { fs.rmSync(backupBase, { recursive: true, force: true }); } catch {}
    }
  }
}

function decodeXmlEntities(text = '') {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&amp;/g, '&');
}

function parseGithubAtomLatestCommit(xml = '') {
  const entryMatch = String(xml).match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/i);
  if (!entryMatch) return null;
  const entry = entryMatch[1];
  const idMatch = entry.match(/<id[^>]*>[^<]*\/([0-9a-f]{40})\s*<\/id>/i);
  const sha = idMatch ? idMatch[1].trim() : '';
  if (!sha) return null;
  const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const updatedMatch = entry.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
  return {
    sha,
    commitMessage: titleMatch ? decodeXmlEntities(titleMatch[1]).trim().split('\n')[0].trim() : '',
    commitDate: updatedMatch ? updatedMatch[1].trim() : '',
  };
}

export async function checkPluginUpdate({
  codeRoot = RUNTIME_CODE_ROOT,
  repo = '',
  branch = DEFAULT_BRANCH,
  manifestUrl = '',
  allowedHosts = [],
  fetchImpl = fetch,
  allowInsecure = false,
  proxyUrl = '',
} = {}) {
  const local = getLocalVersionInfo(codeRoot);
  const slug = resolveRepoSlug(codeRoot, repo || local.repo);

  if (manifestUrl) {
    const res = await safeFetchWithRedirects(manifestUrl, {
      fetchImpl,
      timeoutMs: 12_000,
      allowedHosts,
      allowInsecure,
      proxyUrl,
    });
    if (!res.ok) throw new Error(`拉取镜像版本清单失败（HTTP ${res.status}）`);
    const json = await res.json();
    const remoteVer = String(json?.version || local.version);
    const hasUpdate = compareVersions(remoteVer, local.version) > 0
      || (Boolean(json?.commitSha) && Boolean(local.commitSha) && json.commitSha !== local.commitSha);
    return {
      ok: true,
      hasUpdate,
      remoteVersion: remoteVer,
      local,
      remote: {
        version: remoteVer,
        displayVersion: formatDisplayVersion(remoteVer),
        commitSha: String(json?.commitSha || ''),
        shortSha: String(json?.commitSha || '').slice(0, 7),
        commitMessage: String(json?.notes || json?.commitMessage || ''),
        archiveUrl: String(json?.archiveUrl || json?.tarballUrl || ''),
        sha256: String(json?.sha256 || json?.checksum || ''),
      },
    };
  }

  if (!slug) {
    return {
      ok: true,
      hasUpdate: false,
      local,
      remote: null,
      message: '未配置远程仓库（当前支持本地压缩包导入升级，或在设置里填入镜像 manifestUrl / GitHub 仓库）。',
    };
  }

  const apiUrl = `https://api.github.com/repos/${slug}/commits/${encodeURIComponent(branch)}`;
  const atomUrl = `https://github.com/${slug}/commits/${encodeURIComponent(branch)}.atom`;
  let res;
  try {
    res = await safeFetchWithRedirects(apiUrl, {
      fetchImpl,
      headers: { 'User-Agent': 'tealbridge-open-starter-updater', Accept: 'application/vnd.github+json' },
      timeoutMs: 12_000,
      allowedHosts,
      allowInsecure,
      proxyUrl,
    });
  } catch (apiErr) {
    res = { ok: false, status: 0, errorMessage: apiErr?.message || String(apiErr) };
  }

  let sha = '';
  let commitDate = '';
  let commitMessage = '';

  if (res.ok) {
    const data = await res.json();
    sha = String(data?.sha || '').trim();
    commitDate = String(data?.commit?.committer?.date || '');
    commitMessage = String(data?.commit?.message || '').split('\n')[0].trim();
  } else if (res.status === 404) {
    throw new Error(`检查更新失败（GitHub HTTP 404，仓库可能尚未设为公开或分支 ${branch} 不存在）`);
  } else {
    // api.github.com 对未认证/共享代理 IP 有 60 次/小时限流（常见 403/429），自动回退到 github.com Atom 订阅检查
    const atomRes = await safeFetchWithRedirects(atomUrl, {
      fetchImpl,
      headers: { 'User-Agent': 'tealbridge-open-starter-updater', Accept: 'application/atom+xml,application/xml,text/xml' },
      timeoutMs: 12_000,
      allowedHosts,
      allowInsecure,
      proxyUrl,
    });
    if (atomRes.ok) {
      const parsed = parseGithubAtomLatestCommit(await atomRes.text());
      if (parsed?.sha) {
        sha = parsed.sha;
        commitDate = parsed.commitDate;
        commitMessage = parsed.commitMessage;
      }
    }
    if (!sha) {
      const rateHint = res.status === 403 || res.status === 429
        ? '（共享代理 IP 可能触发了 GitHub 接口限流，请稍后再试或用本地/Git 更新）'
        : '';
      throw new Error(`检查更新失败（GitHub HTTP ${res.status || res.errorMessage || '网络异常'}）${rateHint}`);
    }
  }

  let remotePkgVer = '';
  for (const relPkg of ['package.json', 'pure-agy/bridge/package.json']) {
    try {
      const rawPkgUrl = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}/${relPkg}`;
      const pkgRes = await safeFetchWithRedirects(rawPkgUrl, {
        fetchImpl,
        headers: { 'User-Agent': 'tealbridge-open-starter-updater' },
        timeoutMs: 6_000,
        allowedHosts,
        allowInsecure,
        proxyUrl,
      });
      if (pkgRes.ok) {
        const pkgJson = await pkgRes.json();
        if (pkgJson?.version) {
          remotePkgVer = String(pkgJson.version).trim();
          break;
        }
      }
    } catch {}
  }

  const resolvedRemoteVer = remotePkgVer || local.version || '1.0.0';
  const remoteDisplayVer = formatDisplayVersion(resolvedRemoteVer);
  const hasUpdate = Boolean(sha && (!local.commitSha || local.commitSha !== sha));
  return {
    ok: true,
    hasUpdate,
    remoteVersion: resolvedRemoteVer,
    local,
    remote: {
      repo: slug,
      branch,
      version: resolvedRemoteVer,
      displayVersion: remoteDisplayVer,
      commitSha: sha,
      shortSha: sha.slice(0, 7),
      commitDate,
      commitMessage,
    },
  };
}

function assertNotDirtyGitRepo(dstDir) {
  const candidates = [dstDir, path.resolve(dstDir, '..'), path.resolve(dstDir, '..', '..'), path.resolve(dstDir, '..', '..', '..')];
  for (const dir of candidates) {
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (dirty.status !== 0) {
      const reason = dirty.error?.message || String(dirty.stderr || '').trim() || `exit ${dirty.status}`;
      throw new Error(`检测到 Git 仓库目录（${dir}）但无法确认工作区状态（${reason}），已拒绝覆盖更新以防丢失你的代码`);
    }
    const meaningfulDirty = String(dirty.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => {
        const rel = line.replace(/^\?\?\s+/, '').replace(/^[A-Z?! ]{1,2}\s+/, '').replace(/^"|"$/g, '').replace(/\\/g, '/');
        if (/(?:^|\/)\.install-meta\.json$/i.test(rel)) return false;
        if (/(?:^|\/)backups(?:\/|$)/i.test(rel)) return false;
        return true;
      });
    if (meaningfulDirty.length > 0) {
      throw new Error('当前处于含未提交修改的 Git 开发目录，已拒绝覆盖更新以防丢失你的代码（请先 git commit/stash 或用「魔改更新」合并；官方未魔改的 Git 克隆推荐直接 git pull 更新）');
    }
    break;
  }
}

export async function applyLocalArchiveUpdate({
  archiveBuffer,
  archiveType = 'zip',
  codeRoot = RUNTIME_CODE_ROOT,
  skipNpmInstall = false,
  expectedSha256 = '',
  commitSha = '',
  repo = '',
  verifyStatic = null,
  verifyInstalled = null,
  deferBackupCleanup = false,
  allowDowngrade = false,
} = {}) {
  const dstDir = path.resolve(codeRoot);
  assertNotDirtyGitRepo(dstDir);
  assertSufficientDiskSpace(path.dirname(dstDir), 150);

  const buf = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer);
  if (buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error(`本地更新包超出安全大小上限 (${Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024)}MB)`);
  }
  verifyArchiveSha256(buf, expectedSha256);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tealbridge-local-update-'));
  try {
    const extractDir = path.join(tmpBase, 'extracted');
    if (archiveType === 'tar.gz' || archiveType === 'tgz') {
      extractTarGzBufferSync(buf, extractDir, { stripComponents: 0 });
    } else {
      extractZipBufferSync(buf, extractDir, { stripComponents: 0 });
    }
    const bridgeRoot = locateExtractedBridgeRoot(extractDir, dstDir);
    const localInfo = getLocalVersionInfo(dstDir);
    return await applyStagingToCodeRoot({
      bridgeRoot,
      dstDir,
      method: `local-${archiveType}`,
      meta: {
        skipNpmInstall,
        commitSha: commitSha || localInfo.commitSha,
        repo: repo || localInfo.repo,
        commitMessage: `Local ${archiveType} archive update`,
        verifyStatic,
        verifyInstalled,
        deferBackupCleanup,
        allowDowngrade,
      },
    });
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

export async function performOnlineUpdate({
  codeRoot = RUNTIME_CODE_ROOT,
  repo = '',
  branch = DEFAULT_BRANCH,
  manifestUrl = '',
  mirrorArchiveUrl = '',
  sourceTarballDir = '',
  expectedSha256 = '',
  allowedHosts = [],
  fetchImpl = fetch,
  skipNpmInstall = false,
  allowInsecure = false,
  verifyStatic = null,
  verifyInstalled = null,
  proxyUrl = '',
  deferBackupCleanup = false,
  allowDowngrade = false,
} = {}) {
  const dstDir = path.resolve(codeRoot);
  assertNotDirtyGitRepo(dstDir);
  assertSufficientDiskSpace(path.dirname(dstDir), 150);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tealbridge-online-update-'));
  try {
    if (sourceTarballDir && fs.existsSync(sourceTarballDir)) {
      const staging = path.join(tmpBase, 'mock');
      copyTreeSafeSync(sourceTarballDir, staging);
      return await applyStagingToCodeRoot({
        bridgeRoot: locateExtractedBridgeRoot(staging, dstDir),
        dstDir,
        method: 'local-staging',
        meta: { skipNpmInstall, commitMessage: 'Offline staging update', verifyStatic, verifyInstalled, deferBackupCleanup, allowDowngrade },
      });
    }

    const local = getLocalVersionInfo(dstDir);
    const slug = resolveRepoSlug(dstDir, repo || local.repo);
    let remoteSha = '';
    let resolvedMirrorUrl = mirrorArchiveUrl;
    let resolvedHash = expectedSha256;
    let manifestTrustedHost = false;

    if (manifestUrl) {
      const mUrl = assertSafeUpdateUrl(manifestUrl, { allowedHosts, allowInsecure });
      manifestTrustedHost = DEFAULT_ALLOWED_HOSTS.has(mUrl.hostname.toLowerCase());
      const check = await checkPluginUpdate({ codeRoot: dstDir, repo: slug, branch, manifestUrl, allowedHosts, fetchImpl, allowInsecure, proxyUrl });
      if (check?.remote?.commitSha) remoteSha = check.remote.commitSha;
      if (!resolvedMirrorUrl && check?.remote?.archiveUrl) resolvedMirrorUrl = check.remote.archiveUrl;
      if (!resolvedHash && manifestTrustedHost && check?.remote?.sha256) resolvedHash = check.remote.sha256;
    } else if (slug && !resolvedMirrorUrl) {
      try {
        const check = await checkPluginUpdate({ codeRoot: dstDir, repo: slug, branch, allowedHosts, fetchImpl, allowInsecure, proxyUrl });
        if (check?.remote?.commitSha) remoteSha = check.remote.commitSha;
      } catch {}
    }

    const archiveUrl = resolvedMirrorUrl || (slug ? `https://codeload.github.com/${slug}/tar.gz/refs/heads/${encodeURIComponent(branch)}` : '');
    if (!archiveUrl) {
      throw new Error('未配置远程仓库或镜像地址；可使用本地压缩包（.zip / .tar.gz）离线升级');
    }

    const parsedArchive = assertSafeUpdateUrl(archiveUrl, { allowedHosts, allowInsecure });
    if (!DEFAULT_ALLOWED_HOSTS.has(parsedArchive.hostname.toLowerCase()) && !resolvedHash) {
      throw new Error(`非 GitHub 官方域名的镜像包（${parsedArchive.hostname}）必须提供可信的 expectedSha256 校验值`);
    }

    let buf = null;
    for (let dlAttempt = 0; dlAttempt < 2; dlAttempt += 1) {
      try {
        const res = await safeFetchWithRedirects(archiveUrl, {
          fetchImpl,
          headers: { 'User-Agent': 'tealbridge-open-starter-updater' },
          timeoutMs: 90_000,
          allowedHosts,
          allowInsecure,
          proxyUrl,
        });
        if (!res.ok) throw new Error(`下载更新包失败（HTTP ${res.status}）`);
        buf = await readResponseBytesWithLimit(res, MAX_ARCHIVE_BYTES);
        break;
      } catch (dlErr) {
        if (dlAttempt === 0 && fetchImpl === fetch && isTransientFetchError(dlErr)) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw new Error(formatUpdaterFetchError(dlErr, archiveUrl), { cause: dlErr });
      }
    }
    verifyArchiveSha256(buf, resolvedHash);

    const extractDir = path.join(tmpBase, 'archive');
    if (/\.zip(?:[?#]|$)/i.test(archiveUrl)) {
      extractZipBufferSync(buf, extractDir, { stripComponents: 0 });
    } else {
      extractTarGzBufferSync(buf, extractDir, { stripComponents: 1 });
    }
    return await applyStagingToCodeRoot({
      bridgeRoot: locateExtractedBridgeRoot(extractDir, dstDir),
      dstDir,
      method: resolvedMirrorUrl ? 'mirror-archive' : 'github-tarball',
      meta: { repo: slug, branch, commitSha: remoteSha, skipNpmInstall, verifyStatic, verifyInstalled, deferBackupCleanup, allowDowngrade },
    });
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

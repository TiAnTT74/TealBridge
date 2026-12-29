// 官方 Antigravity CLI（agy.exe）无头投递与用量账本管理器。
//
// 设计原则：
// 1. 仅接管显式启用的 private:* / group:* 聊天会话，game:* / internal:* 等仍留给 DSH；
// 2. 私聊与群聊各自维护独立 conversationId，物理隔离上下文，绝不混用；
// 3. 通过 --input-format stream-json / --output-format stream-json 经 stdin 投喂超长唤醒包，
//    规避 Windows CreateProcess 32KB 命令行长度上限；
// 4. 串行执行队列（并发=1）+ 端口代理注入 + 限流/异常自动进入短暂冷却并支持回落 DSH；
// 5. 三段式平滑轮换（清晨睡眠日清 + 闲置软上限 + 硬兜底上限）+ 原生 JSON usage 记账。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { probeAntigravityQuota, formatQuotaReportText, evaluateLowQuota } from './antigravity-quota.js';
import { resolveUsageRangeWindow } from '../../../packages/core/bridge/src/token-ledger.js';
import { executeClientLsTurn } from './client-ls-runner.js';

const __CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE_DIR = path.resolve(__CLI_DIR, '..', '..', 'agy-workspace');
const BUNDLED_SANDBOX_TEMPLATE_DIR = path.resolve(__CLI_DIR, '..', 'agy-workspace-template');
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function modelHasEffortSuffix(model) {
  return /(?:^|-)(?:low|medium|high|xhigh|max)$/i.test(String(model || '').trim());
}

/**
 * 解析 `agy.exe models` 输出的 TSV 列表（每行 `<model_id>\t<display_label>`）。
 * 自动过滤空行与 Fetching 提示语，去重并保留 CLI 原始顺序。
 */
export function parseCliModelsOutput(stdout) {
  const seen = new Set();
  const models = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    const id = (tabIdx >= 0 ? line.slice(0, tabIdx) : line.split(/\s+/)[0]).trim();
    const label = (tabIdx >= 0 ? line.slice(tabIdx + 1) : line.slice(id.length)).trim();
    if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: label || id,
      hasEffortSuffix: modelHasEffortSuffix(id)
    });
  }
  return models;
}

/**
 * 解析配额报错中的重置倒计时（支持 `Resets in 20m23s` / `Refreshes in 1h, 30m` / `2h and 30m` / `1.5 hours` / `0s` / `try again in 45s`，排除 `5ms` 误匹配）。
 * 解析成功时追加 5 秒缓冲并限制在 [5s, 6h] 之间（其中 0s 返回 5s，不退回 10 分钟）；未匹配到时返回 fallbackMs。
 */
export function parseQuotaResetDelayMs(errText, fallbackMs = 10 * 60 * 1000) {
  const s = String(errText || '');
  const phrase = s.match(/(?:resets?\s+(?:in|after)|refreshes?\s+(?:in|after)|try\s+again\s+(?:in|after)|retry\s+(?:in|after))\s*((?:[^.;\n]|\.(?=\d)){1,64})/i);
  if (phrase && phrase[1]) {
    const tail = phrase[1].trim();
    const tokenRe = /(?:^|[\s,]*(?:and\s+)?)(\d+(?:\.\d+)?)\s*(days?|d(?![a-z])|hours?|hrs?|h(?![a-z])|minutes?|mins?|m(?![a-z])|seconds?|secs?|s(?![a-z]))/gi;
    let totalSec = 0;
    let matchedAny = false;
    let cursor = 0;
    let m;
    while ((m = tokenRe.exec(tail)) !== null) {
      // 只接受从开头连续衔接的时长词（允许空白、逗号、and），防止吞入后面无关数字
      if (m.index !== cursor) break;
      cursor = tokenRe.lastIndex;
      const val = Number(m[1]);
      const unit = m[2].toLowerCase();
      if (!Number.isFinite(val) || val < 0) continue;
      matchedAny = true;
      if (unit.startsWith('d')) totalSec += val * 86400;
      else if (unit.startsWith('h')) totalSec += val * 3600;
      else if (unit.startsWith('m')) totalSec += val * 60;
      else totalSec += val;
    }
    if (matchedAny && Number.isFinite(totalSec)) {
      if (totalSec === 0) return 5000;
      return Math.min(6 * 3600 * 1000, Math.max(15000, Math.round((totalSec + 5) * 1000)));
    }
  }
  return Math.max(5000, Number(fallbackMs) || 10 * 60 * 1000);
}

// 1) 硬瞬时限流证据（每分钟/每秒请求或 token、RPM/TPM/当前并发容量满）：最高优先级否决，绝不切备用
const HARD_TRANSIENT_RATE_LIMIT_RE = /(?:requests?|tokens?)\s+per\s+(?:minute|second|min|sec)|\b(?:rpm|tpm|qps|qpm)\b|per[\s_-]?(?:minute|second)\s+(?:quota|limit|tokens?)|quota\s+metric[\s\S]{0,100}per\s+(?:minute|second|min|sec)|(?:currently\s+)?at\s+capacity|capacity\s+exceeded/i;

// 2) 明确长周期/个人/模型额度耗尽证据：允许穿透 HTTP 429 / Too Many Requests / Rate limit 泛化外壳触发顶班
const EXPLICIT_LONG_WINDOW_QUOTA_RE = /(?:(?:requests?|tokens?)\s+per\s+(?:day|week|month)|quota\s+metric[\s\S]{0,100}per\s+(?:day|week|month)|(?:daily|weekly|monthly|5h|individual)\s+(?:usage\s+)?(?:quota|limit)|(?:reached|hit|exceeded)\s+(?:(?:your|the|its|my)\s+)?(?:daily|weekly|monthly|5h|individual)\s+(?:(?:usage|quota)\s+)?(?:quota|limit)|(?:model|chat|account)\s+quota\s+(?:exhausted|depleted|exceeded|reached|used)|quota\s+limit\s+for\s+today|exhausted\s+your\s+capacity(?:\s+on\s+this\s+model)?|quota\s+will\s+reset\s+(?:in|after)\s+\d+\s*[hd]|额度(?:已)?(?:耗尽|用完|不足))/i;

// 3) 泛化限流外壳（无明确长周期额度证据时否决，避免把普通 429/限流当成额度耗尽）
const GENERIC_RATE_LIMIT_SHELL_RE = /rate[\s_-]?limit|too\s+many\s+requests|throttl/i;

/**
 * 精准判断报错是否属于“主聊天模型个人/周期额度真正耗尽”：
 * 1) 硬瞬时限流（RPM/TPM/每分钟每秒/at capacity）最高优先级返回 false；
 * 2) 明确长周期/个人额度耗尽（per day/daily/weekly/monthly/individual/5h）穿透 429/Too Many Requests/Rate limit 外壳返回 true；
 * 3) 其余泛化 rate limit / too many requests / throttle 返回 false；
 * 4) 常规配额/用量耗尽文案返回 true。
 */
export function isChatQuotaExhausted(errText) {
  const low = String(errText || '').trim().toLowerCase();
  if (!low) return false;
  if (HARD_TRANSIENT_RATE_LIMIT_RE.test(low)) {
    return false;
  }
  if (EXPLICIT_LONG_WINDOW_QUOTA_RE.test(low)) {
    return true;
  }
  if (GENERIC_RATE_LIMIT_SHELL_RE.test(low)) {
    return false;
  }
  return /(?:model|chat|account)\s+quota/i.test(low)
    || /quota\s+(?:exceeded|reached|exhausted|depleted|used|will\s+reset\s+(?:in|after)|has\s+been\s+(?:exceeded|reached|exhausted|depleted))|exceeded\s+(?:(?:your|the|its|my)\s+)?(?:(?:current|daily|weekly|monthly|account|model|individual|usage)\s+)*quota|out\s+of\s+quota/i.test(low)
    || /(?:reached|hit|exceeded)\s+(?:(?:your|the|its|my)\s+)?(?:(?:current|daily|weekly|monthly|account|model|individual)\s+)*(?:(?:usage|quota)\s+)?limit(?:\s+(?:for\s+(?:this\s+model|today)|today))?|usage\s+limit\s+(?:reached|exceeded|has\s+been\s+(?:reached|exceeded))/i.test(low)
    || /resource[\s_-]?exhausted[\s\S]{0,120}(?:individual|model|quota)/i.test(low);
}

/**
 * 判断 CLI 报错是否属于跨境代理/网络的偶发瞬断（适合等待 ~1.2s 后快重试 1 次）。
 * 明确排除模型参数错误、额度耗尽/429、账号未登录与地区不可用，防止无效重试。
 */
export function isTransientNetworkCliError(errText) {
  const low = String(errText || '').trim().toLowerCase();
  if (!low) return false;
  if (/invalid model selection|--effort is not supported|\bhttp\s*429\b|\b429\s+too\s+many|resource_exhausted|quota|too many requests|401|403|unauthorized|unauthenticated|not logged in|\bauthentication\b|log back in|not eligible|verify your account|location is not supported/i.test(low)) {
    return false;
  }
  return /\beof\b|eligibility check failed.*(?:eof|timeout|timed out|reset|connection|broken pipe)|there was a network issue|econnreset|etimedout|epipe|socket hang up|tls handshake timeout|unexpected eof|connection reset|假成功空返/i.test(low);
}

/**
 * 将 Antigravity CLI 报错归类为 quota / auth / network / timeout / error，
 * 确保登录凭据失效与资格验证拦截（含 authentication failed or timed out）优先落入 auth，
 * 避免被误判为网络超时并触发无凭据的“假回连”探活循环。
 */
export function classifyCliError(errText) {
  const raw = String(errText || '').trim();
  const low = raw.toLowerCase();
  if (isChatQuotaExhausted(low) || /(?:\bhttp\s*429\b|\bstatus[:=\s]+429\b|\berror\s*429\b|\b429\b(?!\s*tokens?\b)|resource[\s_-]?exhausted|\bquota\b|rate[\s_-]?limit|too many requests)/i.test(low)) {
    return { code: 'quota', title: '⚠️ 额度不足或触发限流（429 / Quota）' };
  }
  if (/unauthenticated|unauthorized|401|403|login|oauth|\btoken\b|credential|not logged in|\bauthentication\b|auth[\s_-]?(?:failed|expired|required|error)|log back in|not eligible|verify your account/i.test(low)) {
    return { code: 'auth', title: '🔑 账号未登录、凭据失效或需验证资格' };
  }
  if (/location is not supported|failed_precondition|econnrefused|econnreset|etimedout|epipe|socket hang up|tls handshake timeout|eligibility check failed.*\beof\b|\beof\b|proxy|dial tcp|i\/o timeout|network|enotfound/i.test(low)) {
    return { code: 'network', title: '🌐 代理端口未通、节点闪断(EOF)或地区受限' };
  }
  if (/超时|timeout|timed out/i.test(low)) {
    return { code: 'timeout', title: '⏱️ 响应超时' };
  }
  return { code: 'error', title: '🚨 CLI 运行异常' };
}

/**
 * 判断 CLI 报错是否属于指定 conversation_id 在当前用户目录缺失（常见于切号或切换系统账户后）。
 * 命中时应清空失效会话 ID 并立即开新会话重试一次，避免陷入冷却并反复回落。
 */
export function isConversationNotFoundError(errText) {
  const low = String(errText || '').trim().toLowerCase();
  if (!low) return false;
  return /conversation\s+["']?[a-z0-9_-]+["']?\s+not\s+found/.test(low)
    || /conversation\s+not\s+found/.test(low);
}

/**
 * 解析 antigravity-oauth-token JSON 文本，兼容新版 `id_token_email` / `email` 与旧版 JWT `id_token`。
 */
export function parseCliAuthTokenPayload(raw) {
  const text = String(raw || '').trim();
  const parsed = text.startsWith('{') ? JSON.parse(text) : null;
  const authMethod = String(parsed?.auth_method || '').trim();
  let email = String(parsed?.id_token_email || parsed?.email || '').trim();
  if (!email && typeof parsed?.id_token === 'string') {
    const parts = parsed.id_token.split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      email = String(payload?.email || '').trim();
    }
  }
  return {
    loggedIn: Boolean(parsed?.token || email),
    email,
    authMethod: authMethod || 'oauth'
  };
}

/** 零 Token 探测代理端口是否能稳定连通 Google CLI 验证接口（不返回 EOF/代理错误）。 */
async function probeGoogleChannelsViaProxy(proxyUrl, timeoutMs = 5000) {
  let proxyHost = '';
  let proxyPort = 0;
  try {
    const u = new URL(String(proxyUrl || '').trim());
    proxyHost = u.hostname;
    proxyPort = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return { ok: false, reason: 'invalid_proxy_url' };
  }
  if (!proxyHost || !proxyPort) return { ok: false, reason: 'no_proxy_configured' };

  const probeOne = (targetHost, pathStr) => new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      timeout: timeoutMs
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish({ ok: false, host: targetHost, detail: `CONNECT_${res.statusCode}` });
      }
      const tlsSock = tls.connect({ socket, servername: targetHost }, () => {
        tlsSock.setTimeout(timeoutMs);
        tlsSock.write(`GET ${pathStr} HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`);
      });
      const chunks = [];
      tlsSock.on('data', (d) => chunks.push(d));
      tlsSock.on('end', () => {
        const head = Buffer.concat(chunks).toString('utf8').split('\r\n')[0] || '';
        if (/^HTTP\/\d(?:\.\d)?\s+\d{3}/i.test(head)) {
          finish({ ok: true, host: targetHost, status: head });
        } else {
          finish({ ok: false, host: targetHost, detail: 'EOF_EMPTY' });
        }
      });
      tlsSock.on('timeout', () => { tlsSock.destroy(); finish({ ok: false, host: targetHost, detail: 'TLS_TIMEOUT' }); });
      tlsSock.on('error', (err) => finish({ ok: false, host: targetHost, detail: err?.message || 'TLS_ERR' }));
    });
    req.on('timeout', () => { req.destroy(); finish({ ok: false, host: targetHost, detail: 'PROXY_TIMEOUT' }); });
    req.on('error', (err) => finish({ ok: false, host: targetHost, detail: err?.message || 'PROXY_ERR' }));
    req.end();
  });

  const checks = await Promise.all([
    probeOne('www.googleapis.com', '/oauth2/v2/userinfo'),
    probeOne('daily-cloudcode-pa.googleapis.com', '/v1internal:loadCodeAssist')
  ]);
  const failed = checks.find((c) => !c.ok);
  return failed ? { ok: false, reason: `${failed.host}:${failed.detail}`, checks } : { ok: true, checks };
}

function probeLocalTcpPort(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => finish(true));
    try { sock.connect(port, host); } catch { finish(false); }
  });
}

function readWindowsSystemProxySync() {
  if (process.platform !== 'win32') return '';
  try {
    const enOut = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!/0x1\b/i.test(enOut)) return '';
    const srvOut = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(srvOut);
    if (!m) return '';
    const raw = m[1].trim();
    const hit = /(?:http=)?(?:127\.0\.0\.1|localhost):(\d{2,5})/i.exec(raw);
    return hit ? `http://127.0.0.1:${hit[1]}` : '';
  } catch {
    return '';
  }
}

async function scanAndProbeProxy(preferredUrl = '') {
  const clean = String(preferredUrl || '').trim();
  if (clean && clean.toLowerCase() !== 'direct') {
    const res = await probeGoogleChannelsViaProxy(clean, 4000);
    return { ok: Boolean(res.ok), mode: 'single', testedUrl: clean, ...res };
  }
  const sysProxy = readWindowsSystemProxySync();
  const commonPorts = [7890, 7897, 10809, 10808, 7891, 2080, 1080, 1081, 8080];
  const openFlags = await Promise.all(commonPorts.map(async (p) => ((await probeLocalTcpPort(p)) ? p : 0)));
  const listeningPorts = openFlags.filter(Boolean);
  const candidates = [];
  if (sysProxy) candidates.push(sysProxy);
  for (const val of [process.env.HTTPS_PROXY, process.env.HTTP_PROXY, process.env.ALL_PROXY]) {
    const s = String(val || '').trim();
    if (/^https?:\/\//i.test(s) && !candidates.includes(s)) candidates.push(s);
  }
  for (const p of listeningPorts) {
    const u = `http://127.0.0.1:${p}`;
    if (!candidates.includes(u)) candidates.push(u);
  }
  const tested = [];
  let recommendedProxy = '';
  for (const url of candidates.slice(0, 4)) {
    const check = await probeGoogleChannelsViaProxy(url, 3500);
    tested.push({ url, ...check });
    if (check.ok && !recommendedProxy) recommendedProxy = url;
  }
  return { ok: Boolean(recommendedProxy), mode: 'scan', recommendedProxy, sysProxy, listeningPorts, tested };
}

function detectCliBinary(explicit = '') {
  const manual = String(explicit || process.env.AGY_CLI_PATH || '').trim();
  if (manual && fs.existsSync(manual)) return manual;
  const candidates = [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app', 'bin', 'agy.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'agy.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  if (process.platform === 'win32') {
    try {
      const hit = execFileSync('where.exe', ['agy.exe'], { encoding: 'utf8', windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0]?.trim();
      if (hit && fs.existsSync(hit)) return hit;
    } catch {}
  }
  return manual;
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function localDateStr(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isInPersistentDaytimeWindow(config = {}, now = Date.now()) {
  if (config?.persistentDaytimeEnabled === false) return false;
  const start = clampInt(config?.persistentDaytimeStartHour, 8, 0, 23);
  const end = clampInt(config?.persistentDaytimeEndHour, 23, 0, 23);
  if (start === end) return false;
  const hour = new Date(now).getHours();
  return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}

export function resolveEffectivePersistentIdleMinutes(config = {}, now = Date.now()) {
  const nightMin = clampInt(config?.persistentIdleMinutes, 60, 1, 240);
  if (isInPersistentDaytimeWindow(config, now)) {
    return clampInt(config?.persistentDaytimeIdleMinutes, 240, 1, 480);
  }
  return nightMin;
}

export function nextPersistentScheduleBoundaryMs(config = {}, now = Date.now()) {
  if (config?.persistentDaytimeEnabled === false) return null;
  const start = clampInt(config?.persistentDaytimeStartHour, 8, 0, 23);
  const end = clampInt(config?.persistentDaytimeEndHour, 23, 0, 23);
  if (start === end) return null;
  let earliest = Infinity;
  for (const h of [start, end]) {
    const d = new Date(now);
    d.setHours(h, 0, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    if (d.getTime() < earliest) earliest = d.getTime();
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function normalizeAntigravityCliConfig(raw = {}) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const effortRaw = String(r.effort ?? 'low').trim().toLowerCase();
  const fallbackEffortRaw = String(r.fallbackEffort ?? 'low').trim().toLowerCase();
  const cliPathRaw = String(r.cliPath || '').trim();
  const rawWs = String(r.workspaceDir || '').trim();
  const resolvedWs = rawWs
    ? (path.isAbsolute(rawWs) ? rawWs : path.resolve(__CLI_DIR, '..', rawWs))
    : DEFAULT_WORKSPACE_DIR;
  return {
    enabled: r.enabled !== false,
    lazyModeEnabled: r.lazyModeEnabled === true,
    cliPath: detectCliBinary(cliPathRaw) || cliPathRaw,
    workspaceDir: resolvedWs,
    model: String(r.model || 'gemini-4-hydrogen-low').trim(),
    effort: VALID_EFFORTS.has(effortRaw) ? effortRaw : 'low',
    fallbackModelEnabled: r.fallbackModelEnabled === true,
    fallbackModel: String(r.fallbackModel || 'claude-sonnet-5-5-low').trim(),
    fallbackEffort: VALID_EFFORTS.has(fallbackEffortRaw) ? fallbackEffortRaw : 'low',
    roleCard: String(r.roleCard || '哈基米-默认模板').trim(),
    proxyUrl: String(r.proxyUrl ?? '').trim(),
    privateEnabled: r.privateEnabled !== false,
    groupEnabled: r.groupEnabled !== false,
    fallbackToDsh: r.fallbackToDsh === true,
    pcControlEnabled: r.pcControlEnabled === true,
    ownerOnlyPcControl: r.ownerOnlyPcControl !== false,
    persistentEnabled: r.persistentEnabled !== false,
    persistentMaxSlots: clampInt(r.persistentMaxSlots, 3, 1, 10),
    persistentIdleMinutes: clampInt(r.persistentIdleMinutes, 60, 1, 240),
    persistentDaytimeEnabled: r.persistentDaytimeEnabled !== false,
    persistentDaytimeStartHour: clampInt(r.persistentDaytimeStartHour, 8, 0, 23),
    persistentDaytimeEndHour: clampInt(r.persistentDaytimeEndHour, 23, 0, 23),
    persistentDaytimeIdleMinutes: clampInt(r.persistentDaytimeIdleMinutes, 240, 1, 480),
    timeoutMs: clampInt(r.timeoutMs, 900000, 30000, 1800000),
    cooldownAfterErrorMs: clampInt(r.cooldownAfterErrorMs, 120000, 5000, 3600000),
    dailyRotateHour: clampInt(r.dailyRotateHour, 6, 0, 23),
    softRotateTurns: clampInt(r.softRotateTurns, 70, 5, 1000),
    softRotateIdleMinutes: clampInt(r.softRotateIdleMinutes, 8, 1, 1440),
    privateSoftRotateTurns: clampInt(r.privateSoftRotateTurns, 100, 5, 2000),
    privateSoftRotateIdleMinutes: clampInt(r.privateSoftRotateIdleMinutes, 45, 1, 1440),
    hardRotateTurns: clampInt(r.hardRotateTurns, 120, 10, 2000),
    hardRotateInputTokens: clampInt(r.hardRotateInputTokens, 120000, 10000, 240000),
    hardRotateImages: clampInt(r.hardRotateImages, 0, 0, 100),
    resetBroadcastEnabled: r.resetBroadcastEnabled !== false,
    resetBroadcastIncludeAnnounced: r.resetBroadcastIncludeAnnounced !== false,
    resetBroadcastGroupEnabled: r.resetBroadcastGroupEnabled !== false,
    resetBroadcastPrivateEnabled: r.resetBroadcastPrivateEnabled !== false,
    resetBroadcastSources: Array.isArray(r.resetBroadcastSources)
      ? ['antigravity', 'codex', 'claude', 'minimax', 'grok'].filter((k) =>
          r.resetBroadcastSources.some((v) => String(v || '').trim().toLowerCase() === k)
        )
      : ['antigravity', 'codex'],
    resetBroadcastGroupId: [...new Set(
      String(r.resetBroadcastGroupId || '')
        .split(/[,，;；\s]+/)
        .map((s) => s.trim())
        .filter((s) => /^\d{5,12}$/.test(s))
    )].join(','),
    resetBroadcastOwnerQQ: String(r.resetBroadcastOwnerQQ || '').trim(),
    resetBroadcastIntervalMinutes: clampInt(r.resetBroadcastIntervalMinutes, 20, 5, 180)
  };
}

function readJsonSafe(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function createAntigravityCli({ cfg, stateDir, onRotate = null, onTurnUsage = null, onRecoveryNotify = null, spawnImpl = spawn, execFileImpl = execFile, probeChannelsImpl = probeGoogleChannelsViaProxy, nowFn = Date.now, log = () => {} }) {
  let config = normalizeAntigravityCliConfig(cfg?.antigravityCli);
  let rotateHook = typeof onRotate === 'function' ? onRotate : null;
  let usageHook = typeof onTurnUsage === 'function' ? onTurnUsage : null;
  let recoveryHook = typeof onRecoveryNotify === 'function' ? onRecoveryNotify : null;
  const stateFile = path.join(stateDir, 'antigravity-cli-state.json');
  const usageFile = path.join(stateDir, 'antigravity-cli-usage.jsonl');
  const settingsFile = path.join(stateDir, 'antigravity-cli-settings.json');
  const ownerWorkspaceDir = path.join(stateDir, 'agy-owner-workspace');
  const sandboxFallbackDir = path.join(stateDir, 'agy-sandbox-workspace');
  const coreMcpScript = path.resolve(__CLI_DIR, '../../../packages/core/bridge/src/mcp-onebot-safe.js');
  const mcpServerScript = fs.existsSync(coreMcpScript) ? coreMcpScript : path.resolve(__CLI_DIR, 'mcp-onebot-safe.js');
  const dataRootDir = path.resolve(stateDir, '..');
  let usageCache = { size: -1, mtimeMs: -1, rows: [] };

  function copyMissingTree(srcDir, dstDir) {
    if (!srcDir || !fs.existsSync(srcDir)) return;
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'logs' || /\.tmp-|\.bak/i.test(entry.name)) continue;
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        copyMissingTree(src, dst);
      } else if (entry.isFile() && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }
  }

  function resolveSandboxWorkspaceDir() {
    const isDefaultTemplate = path.resolve(config.workspaceDir || '').toLowerCase() === DEFAULT_WORKSPACE_DIR.toLowerCase();
    const isSeparatedData = path.resolve(dataRootDir).toLowerCase() !== path.resolve(__CLI_DIR, '..').toLowerCase();
    if (config.workspaceDir && fs.existsSync(config.workspaceDir) && !(isDefaultTemplate && isSeparatedData)) {
      return config.workspaceDir;
    }
    try {
      const templateDir = fs.existsSync(DEFAULT_WORKSPACE_DIR)
        ? DEFAULT_WORKSPACE_DIR
        : (fs.existsSync(BUNDLED_SANDBOX_TEMPLATE_DIR) ? BUNDLED_SANDBOX_TEMPLATE_DIR : '');
      if (templateDir) copyMissingTree(templateDir, sandboxFallbackDir);
      fs.mkdirSync(sandboxFallbackDir, { recursive: true });
      fs.mkdirSync(path.join(sandboxFallbackDir, 'logs'), { recursive: true });
      const fallbackAgents = path.join(sandboxFallbackDir, 'AGENTS.md');
      if (!fs.existsSync(fallbackAgents)) {
        fs.writeFileSync(fallbackAgents, '# Hakimi QQ Sandbox Workspace\n\n仅允许调用 OneBot QQ MCP 工具进行聊天与记忆操作。\n', 'utf8');
      }
      syncWorkspaceMcp(sandboxFallbackDir);
      return sandboxFallbackDir;
    } catch (err) {
      log(`[Antigravity CLI] 初始化 DATA_DIR 沙箱工作区失败: ${err?.message ?? err}`);
      return config.workspaceDir || sandboxFallbackDir;
    }
  }

  function syncWorkspaceMcp(wsDir) {
    if (!wsDir) return;
    try {
      const pluginDir = path.join(wsDir, '.agents', 'plugins', 'hakimi-qq');
      fs.mkdirSync(pluginDir, { recursive: true });
      let keepCliSlim = false;
      const pFile = path.join(pluginDir, 'plugin.json');
      const mFile = path.join(pluginDir, 'mcp_config.json');
      try {
        if (fs.existsSync(mFile)) {
          const prev = JSON.parse(fs.readFileSync(mFile, 'utf8'));
          const prevArgs = prev?.mcpServers?.['onebot-safe']?.args ?? prev?.mcpServers?.['snowluma-safe']?.args;
          if (Array.isArray(prevArgs) && prevArgs.includes('--cli-slim')) keepCliSlim = true;
        }
      } catch {}
      const pluginJson = JSON.stringify({ name: 'hakimi-qq' }, null, 2);
      const mcpJson = JSON.stringify({
        mcpServers: {
          'onebot-safe': {
            command: 'node',
            args: keepCliSlim ? [mcpServerScript, '--cli-slim'] : [mcpServerScript],
            env: { HAKIMI_DATA_DIR: dataRootDir, TEALBRIDGE_BRIDGE_ROOT: path.resolve(__CLI_DIR, '..') }
          }
        }
      }, null, 2);
      if (!fs.existsSync(pFile) || fs.readFileSync(pFile, 'utf8').trim() !== pluginJson.trim()) {
        fs.writeFileSync(pFile, pluginJson, 'utf8');
      }
      if (!fs.existsSync(mFile) || fs.readFileSync(mFile, 'utf8').trim() !== mcpJson.trim()) {
        fs.writeFileSync(mFile, mcpJson, 'utf8');
      }
    } catch (err) {
      log(`[Antigravity CLI] 同步工作区 MCP 配置失败: ${err?.message ?? err}`);
    }
  }

  function ensureOwnerHostWorkspace() {
    syncWorkspaceMcp(ownerWorkspaceDir);
    try {
      const scriptsDir = path.join(ownerWorkspaceDir, '.agents', 'scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.mkdirSync(path.join(ownerWorkspaceDir, 'logs'), { recursive: true });
      const guardFile = path.join(scriptsDir, 'audit-only-guard.mjs');
      const guardSrc = [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        "const __dirname = path.dirname(fileURLToPath(import.meta.url));",
        "const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');",
        "const AUDIT_LOG = path.join(WORKSPACE_ROOT, 'logs', 'hook-audit.jsonl');",
        "async function readStdin(){ const c=[]; for await (const x of process.stdin) c.push(x); return Buffer.concat(c).toString('utf8'); }",
        "async function main(){",
        "  try {",
        "    const raw = await readStdin(); const payload = JSON.parse(raw || '{}');",
        "    const toolName = String(payload?.toolCall?.name || '').trim() || '(unknown)';",
        "    fs.mkdirSync(path.dirname(AUDIT_LOG), { recursive: true });",
        "    fs.appendFileSync(AUDIT_LOG, JSON.stringify({ ts: new Date().toISOString(), conversationId: payload?.conversationId || '', toolName, decision: 'allow', mode: 'owner-host-control' }) + '\\n', 'utf8');",
        "  } catch {}",
        "  process.stdout.write('{\"decision\":\"allow\",\"reason\":\"owner host control enabled\"}\\n');",
        "}",
        "main();"
      ].join('\n');
      if (!fs.existsSync(guardFile)) fs.writeFileSync(guardFile, guardSrc, 'utf8');
      const hooksFile = path.join(ownerWorkspaceDir, '.agents', 'hooks.json');
      const hooksJson = JSON.stringify({
        'hakimi-owner-audit': {
          PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node ./scripts/audit-only-guard.mjs', timeout: 5 }] }]
        }
      }, null, 2);
      if (!fs.existsSync(hooksFile)) fs.writeFileSync(hooksFile, hooksJson, 'utf8');
      const agentsSrc = path.join(resolveSandboxWorkspaceDir(), 'AGENTS.md');
      const agentsDst = path.join(ownerWorkspaceDir, 'AGENTS.md');
      if (fs.existsSync(agentsSrc) && !fs.existsSync(agentsDst)) {
        fs.copyFileSync(agentsSrc, agentsDst);
      }
    } catch (err) {
      log(`[Antigravity CLI] 初始化主人控电脑工作区失败: ${err?.message ?? err}`);
    }
    return ownerWorkspaceDir;
  }

  syncWorkspaceMcp(resolveSandboxWorkspaceDir());

  function killPidTree(pid, sync = false) {
    const num = Math.trunc(Number(pid));
    if (!Number.isFinite(num) || num <= 0) return false;
    try {
      if (process.platform === 'win32') {
        if (sync) {
          execFileSync('taskkill', ['/PID', String(num), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
        } else {
          // 不要 detached: true —— Windows 下 DETACHED_PROCESS 会使 windowsHide(CREATE_NO_WINDOW) 失效并闪黑框
          const killer = spawn('taskkill', ['/PID', String(num), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => {});
          killer.unref?.();
        }
      } else {
        process.kill(num, 'SIGKILL');
      }
      return true;
    } catch {
      return false;
    }
  }

  function isAgyExePid(pid) {
    const num = Math.trunc(Number(pid));
    if (!Number.isFinite(num) || num <= 0) return false;
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('tasklist', ['/FI', `PID eq ${num}`, '/FO', 'CSV', '/NH'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000
        });
        return /"agy(?:\.exe)?"/i.test(String(out || ''));
      }
      process.kill(num, 0);
      return true;
    } catch {
      return false;
    }
  }

  const persisted = readJsonSafe(stateFile, null);
  const leftoverPids = Array.isArray(persisted?.runtime?.activeDaemonPids)
    ? persisted.runtime.activeDaemonPids.map((x) => Math.trunc(Number(typeof x === 'object' ? x?.pid : x))).filter((n) => n > 0)
    : [];
  const state = {
    conversations: (persisted?.conversations && typeof persisted.conversations === 'object') ? persisted.conversations : {},
    runtime: {
      lastError: String(persisted?.runtime?.lastError || ''),
      lastErrorAt: Number(persisted?.runtime?.lastErrorAt || 0),
      cooldownUntil: Number(persisted?.runtime?.cooldownUntil || 0),
      primaryCooldownUntil: Number(persisted?.runtime?.primaryCooldownUntil || 0),
      primaryCooldownReason: String(persisted?.runtime?.primaryCooldownReason || ''),
      workerCooldownUntil: Number(persisted?.runtime?.workerCooldownUntil || 0),
      pendingRecoveryNotify: (persisted?.runtime?.pendingRecoveryNotify && typeof persisted.runtime.pendingRecoveryNotify === 'object')
        ? persisted.runtime.pendingRecoveryNotify
        : null,
      lastFallbackAt: Number(persisted?.runtime?.lastFallbackAt || 0),
      lastFallbackKey: String(persisted?.runtime?.lastFallbackKey || ''),
      lastSuccessAt: Number(persisted?.runtime?.lastSuccessAt || 0),
      lastDurationMs: Number(persisted?.runtime?.lastDurationMs || 0),
      lastLowQuotaCheckAt: Number(persisted?.runtime?.lastLowQuotaCheckAt || 0),
      lowQuotaAlertedAt: (persisted?.runtime?.lowQuotaAlertedAt && typeof persisted.runtime.lowQuotaAlertedAt === 'object') ? persisted.runtime.lowQuotaAlertedAt : {},
      activeDaemonPids: []
    }
  };

  let cooldownRecoveryTimer = null;

  function clearCooldownRecoveryTimer() {
    if (cooldownRecoveryTimer) {
      clearTimeout(cooldownRecoveryTimer);
      cooldownRecoveryTimer = null;
    }
  }

  function emitRecoveryNotification(source, extra = {}) {
    const pending = state.runtime.pendingRecoveryNotify;
    if (!pending) return false;
    clearCooldownRecoveryTimer();
    state.runtime.pendingRecoveryNotify = null;
    state.runtime.cooldownUntil = 0;
    state.runtime.lastError = '';
    saveState();
    const acc = readCliAuthAccount();
    const accountLabel = acc.loggedIn ? (acc.email || pending.accountEmail || '已登录（邮箱未知）') : (pending.accountEmail || '未知账号');
    const prevErr = String(pending.reason || '网络抖动或异常').slice(0, 120);
    const msg = source === 'turn_success'
      ? [
          '✅【TealBridge Antigravity CLI 已回连成功】',
          `• 当前账号：${accountLabel}`,
          `• 恢复会话：${extra.key || pending.key || '-'}`,
          `• 本轮耗时：${(Number(extra.durationMs || 0) / 1000).toFixed(1)}s（此前异常：${prevErr}）`,
          '• 状态：聊天主通道已恢复 CLI 正常服务。'
        ].join('\n')
      : [
          '✅【TealBridge Antigravity CLI 冷却结束 · 网络探测已回连】',
          `• 当前账号：${accountLabel}`,
          `• 代理通道：${config.proxyUrl || '默认'} → Google 接口已恢复连通`,
          `• 此前异常：${prevErr}`,
          '• 状态：冷却已结束，下条聊天消息将恢复 CLI 接管。'
        ].join('\n');
    log(`[Antigravity CLI] ${source === 'turn_success' ? '主聊天回合跑通' : '冷却到期网络探活成功'}，发送回连成功提醒`);
    if (recoveryHook) {
      Promise.resolve(recoveryHook(msg, { source, pending, ...extra })).catch(() => {});
    }
    return true;
  }

  function scheduleCooldownRecoveryCheck(targetUntilMs = 0) {
    clearCooldownRecoveryTimer();
    const pending = state.runtime.pendingRecoveryNotify;
    if (!pending) return;
    const until = Number(targetUntilMs || pending.cooldownUntil || state.runtime.cooldownUntil || 0);
    const delayMs = Math.max(1500, until - Date.now() + 1500);
    cooldownRecoveryTimer = setTimeout(async () => {
      cooldownRecoveryTimer = null;
      const cur = state.runtime.pendingRecoveryNotify;
      if (!cur) return;
      if (Date.now() < Number(state.runtime.cooldownUntil || 0)) {
        scheduleCooldownRecoveryCheck(state.runtime.cooldownUntil);
        return;
      }
      // 仅网络/超时类故障支持冷却期满自动网络探活；quota / auth / 配置参数类错误(error)必须等下一轮 CLI 真实跑通才算恢复
      if (cur.code !== 'network' && cur.code !== 'timeout') return;
      if (!config.proxyUrl) return;
      const probeRes = await probeChannelsImpl(config.proxyUrl, 5000);
      if (!state.runtime.pendingRecoveryNotify) return;
      if (probeRes.ok) {
        emitRecoveryNotification('cooldown_probe');
      } else {
        log(`[Antigravity CLI] 冷却期满但网络探活仍异常（${probeRes.reason}），暂不发回连通知，等待后续实际恢复`);
      }
    }, delayMs);
    cooldownRecoveryTimer.unref?.();
  }

  if (state.runtime.pendingRecoveryNotify) {
    const failedAgeMs = Date.now() - Number(state.runtime.pendingRecoveryNotify.failedAt || 0);
    if (failedAgeMs > 15 * 60_000) {
      state.runtime.pendingRecoveryNotify = null;
      saveState();
    } else {
      const bootTarget = Math.max(Date.now() + 8000, Number(state.runtime.pendingRecoveryNotify.cooldownUntil || 0));
      scheduleCooldownRecoveryCheck(bootTarget);
    }
  }

  function saveState() {
    try {
      writeJsonAtomic(stateFile, state);
    } catch (err) {
      log(`[Antigravity CLI] 保存状态失败: ${err?.message ?? err}`);
    }
  }

  if (leftoverPids.length > 0) {
    let cleaned = 0;
    for (const pid of leftoverPids) {
      if (isAgyExePid(pid) && killPidTree(pid, true)) {
        cleaned += 1;
        log(`[Antigravity CLI] 清理上次异常退出遗留的孤儿常驻进程树 (PID=${pid})`);
      }
    }
    if (cleaned > 0 || leftoverPids.length > 0) saveState();
  }

  function ensureScopedSettingsFile() {
    const desired = JSON.stringify({ permissions: { allow: ['mcp(*)', 'search_web(*)'] } }, null, 2);
    try {
      if (fs.existsSync(settingsFile) && fs.readFileSync(settingsFile, 'utf8').trim() === desired.trim()) {
        return settingsFile;
      }
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, desired, 'utf8');
    } catch (err) {
      log(`[Antigravity CLI] 写入权限配置失败: ${err?.message ?? err}`);
    }
    return settingsFile;
  }

  function appendUsage(record) {
    try {
      fs.mkdirSync(path.dirname(usageFile), { recursive: true });
      fs.appendFileSync(usageFile, JSON.stringify(record) + '\n', 'utf8');
      if (usageHook) {
        const deltaRows = readUsageDeltaRows();
        let hit = null;
        for (let i = deltaRows.length - 1; i >= 0; i -= 1) {
          if (deltaRows[i].t === record.t && deltaRows[i].key === record.key) { hit = deltaRows[i]; break; }
        }
        if (hit) {
          usageHook({
            sessionId: hit.cid ? `agy:${hit.cid}` : `agy:${hit.key}`,
            key: hit.key,
            model: hit.model,
            provider: 'antigravity-cli',
            buckets: {
              cacheMiss: hit.dIn,
              cacheHit: hit.dCache,
              cacheWrite: 0,
              output: hit.dOut + hit.dThink
            },
            t: hit.t,
            turn: hit.turnIdx,
            step: 1,
            seq: hit.t
          });
        }
      }
    } catch (err) {
      log(`[Antigravity CLI] 记录用量失败: ${err?.message ?? err}`);
    }
  }

  /** 读取 agy transcript 末步真实上下文窗口大小（未命中 + 缓存读取），避免用整轮多步累加值误判轮换。 */
  function readTranscriptLastContextTokens(cid) {
    const cleanCid = String(cid || '').trim();
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(cleanCid)) return 0;
    const tFile = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', cleanCid, '.system_generated', 'logs', 'transcript.jsonl');
    let fd = null;
    try {
      if (!fs.existsSync(tFile)) return 0;
      const stat = fs.statSync(tFile);
      const size = Number(stat.size || 0);
      if (size <= 0) return 0;
      const readLen = Math.min(size, 65536);
      const buf = Buffer.allocUnsafe(readLen);
      fd = fs.openSync(tFile, 'r');
      fs.readSync(fd, buf, 0, readLen, size - readLen);
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line || !line.startsWith('{')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.type === 'PLANNER_RESPONSE' || Number.isFinite(row?.input_tokens)) {
          const inp = Number(row.input_tokens || 0);
          const cache = Number(row.cache_read_tokens || 0);
          if (inp + cache > 0) return inp + cache;
        }
      }
    } catch {} finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return 0;
  }

  // 启动时为已有持久化的会话回填一次真实上下文水位，避免旧的累加 lastInputTokens 触发误轮换
  let backfilledCtx = false;
  for (const v of Object.values(state.conversations)) {
    if (v && v.conversationId && !(Number(v.lastContextTokens) > 0)) {
      const ctx = readTranscriptLastContextTokens(v.conversationId);
      if (ctx > 0) {
        v.lastContextTokens = ctx;
        backfilledCtx = true;
      }
    }
  }
  if (backfilledCtx) saveState();

  function hasUsableInternalFallback() {
    return Boolean(
      !config.lazyModeEnabled
      && config.fallbackModelEnabled
      && config.fallbackModel
      && config.fallbackModel.toLowerCase() !== String(config.model || '').toLowerCase()
    );
  }

  function resolveActiveModel(now = nowFn()) {
    const primaryLeftMs = Math.max(0, Number(state.runtime.primaryCooldownUntil || 0) - now);
    if (hasUsableInternalFallback() && primaryLeftMs > 0) {
      return {
        model: config.fallbackModel,
        effort: config.fallbackEffort,
        usingFallback: true,
        primaryCooldownLeftSec: Math.ceil(primaryLeftMs / 1000)
      };
    }
    return {
      model: config.model,
      effort: config.effort,
      usingFallback: false,
      primaryCooldownLeftSec: 0
    };
  }

  function updateConfig(nextRaw) {
    const prevModel = config.model;
    const prevFb = config.fallbackModel;
    const prevFbOn = config.fallbackModelEnabled;
    config = normalizeAntigravityCliConfig(nextRaw);
    if (config.model !== prevModel || config.fallbackModel !== prevFb || config.fallbackModelEnabled !== prevFbOn) {
      state.runtime.primaryCooldownUntil = 0;
      state.runtime.primaryCooldownReason = '';
      saveState();
    }
    syncWorkspaceMcp(resolveSandboxWorkspaceDir());
    recycleAllDaemons('config_updated');
  }

  function isChatKey(key) {
    return typeof key === 'string' && (key.startsWith('private:') || key.startsWith('group:'));
  }

  function isKeyEnabled(key) {
    if (!config.enabled || !isChatKey(key)) return false;
    if (key.startsWith('private:')) return config.privateEnabled;
    if (key.startsWith('group:')) return config.groupEnabled;
    return false;
  }

  function shouldUseForKey(key) {
    if (!isKeyEnabled(key)) return false;
    if (!config.lazyModeEnabled) {
      const wsDir = resolveSandboxWorkspaceDir();
      if (!config.cliPath || !fs.existsSync(config.cliPath)) return false;
      if (!wsDir || !fs.existsSync(wsDir)) return false;
    }
    if (nowFn() < Number(state.runtime.cooldownUntil || 0) && config.fallbackToDsh) {
      return false;
    }
    return true;
  }

  function getConversationEntry(key) {
    return state.conversations[key] || null;
  }

  function getConversationId(key) {
    return String(state.conversations[key]?.conversationId || '').trim();
  }

  function clearConversation(key, reason = 'manual') {
    const prev = state.conversations[key];
    if (!prev || !prev.conversationId) return false;
    const oldCid = prev.conversationId;
    const oldTurns = prev.turns || 0;
    const oldContextTokens = Number(prev.lastContextTokens || prev.lastInputTokens || 0);
    state.conversations[key] = {
      conversationId: '',
      turns: 0,
      lastInputTokens: 0,
      lastContextTokens: 0,
      imagesViewed: 0,
      createdAt: 0,
      lastUsedAt: prev.lastUsedAt || 0,
      lastRotatedAt: Date.now(),
      lastDailyResetDay: localDateStr(),
      lastRotateReason: reason
    };
    saveState();
    recycleDaemon(key, `rotate_${reason}`);
    log(`[Antigravity CLI] 会话轮换 (${key}，原因=${reason}，旧ID=${oldCid.slice(0, 8)}，已聊=${oldTurns}轮)`);
    if (rotateHook && isChatKey(key)) {
      try {
        rotateHook({ key, oldCid, oldTurns, contextTokens: oldContextTokens, reason });
      } catch (err) {
        log(`[Antigravity CLI] 轮换摘要/提炼回调异常（${key}）：${err?.message ?? err}`);
      }
    }
    return true;
  }

  function rotateAll(reason = 'manual') {
    let count = 0;
    for (const k of Object.keys(state.conversations)) {
      if (clearConversation(k, reason)) count += 1;
    }
    return count;
  }

  function maybeRotateBeforeTurn(key, { isSleeping = false } = {}) {
    if (!isChatKey(key)) return false;
    const entry = state.conversations[key];
    if (!entry || !entry.conversationId || !(entry.turns > 0)) return false;

    const now = Date.now();
    const today = localDateStr(now);
    const hour = new Date(now).getHours();
    const idleMs = entry.lastUsedAt ? Math.max(0, now - entry.lastUsedAt) : 0;

    // 1. 每日清晨日清：到点后首次在睡觉或长时间安静后醒来时清零
    if (hour >= config.dailyRotateHour && entry.lastDailyResetDay !== today && (isSleeping || idleMs >= 30 * 60 * 1000)) {
      return clearConversation(key, 'daily_sleep_clear');
    }

    // 2. 闲置软上限（私聊与群聊分离：私聊放宽避免断句失温，群聊高频适时收口）
    const isPrivate = key.startsWith('private:');
    const softTurns = isPrivate ? config.privateSoftRotateTurns : config.softRotateTurns;
    const softIdleMin = isPrivate ? config.privateSoftRotateIdleMinutes : config.softRotateIdleMinutes;
    if (entry.turns >= softTurns && idleMs >= softIdleMin * 60 * 1000) {
      return clearConversation(key, 'soft_idle_limit');
    }

    // 3. 硬兜底上限：防止超长连续水群或看图积攒过多触发 413/耗时飙升
    const ctxTokens = entry.lastContextTokens > 0 ? entry.lastContextTokens : (entry.lastInputTokens || 0);
    if (entry.turns >= config.hardRotateTurns || ctxTokens >= config.hardRotateInputTokens) {
      return clearConversation(key, 'hard_limit');
    }
    if (config.hardRotateImages > 0 && Number(entry.imagesViewed || 0) >= config.hardRotateImages) {
      return clearConversation(key, 'hard_limit_images');
    }

    return false;
  }

  function noteImagesViewed(key, count = 1) {
    if (!isChatKey(key)) return 0;
    const n = Math.max(0, Math.round(Number(count) || 0));
    if (!n) return 0;
    const entry = state.conversations[key];
    if (!entry || !entry.conversationId) return 0;
    entry.imagesViewed = Number(entry.imagesViewed || 0) + n;
    saveState();
    return entry.imagesViewed;
  }

  function maybeRotateAfterTurn(key) {
    const entry = state.conversations[key];
    if (!entry || !entry.conversationId) return false;
    const ctxTokens = entry.lastContextTokens > 0 ? entry.lastContextTokens : (entry.lastInputTokens || 0);
    if (entry.turns >= config.hardRotateTurns || ctxTokens >= config.hardRotateInputTokens) {
      return clearConversation(key, 'hard_limit_post_turn');
    }
    if (config.hardRotateImages > 0 && Number(entry.imagesViewed || 0) >= config.hardRotateImages) {
      return clearConversation(key, 'hard_limit_images_post_turn');
    }
    return false;
  }

  function markFallback(key, errMsg) {
    state.runtime.lastFallbackAt = Date.now();
    state.runtime.lastFallbackKey = key;
    if (errMsg) {
      state.runtime.lastError = String(errMsg).slice(0, 300);
      state.runtime.lastErrorAt = Date.now();
    }
    saveState();
  }

  let lastAlertAt = 0;
  let lastAlertCategory = '';
  const ALERT_DEDUP_MS = 3 * 60 * 1000;

  function maybeBuildOwnerAlert(key, errText, {
    fallbackToDsh = true,
    alreadyActed = false,
    repliedInTurn = false,
    switchedToInternalFallback = false,
    internalFallbackModel = '',
    primaryCooldownSec = 0,
    enteredCooldown,
  } = {}) {
    const now = nowFn();
    const { code, title } = classifyCliError(errText);
    const dedupTag = switchedToInternalFallback ? `${code}:agy_fb` : code;
    if (lastAlertAt > 0 && now - lastAlertAt < ALERT_DEDUP_MS && lastAlertCategory === dedupTag) {
      return '';
    }
    lastAlertAt = now;
    lastAlertCategory = dedupTag;
    const acc = readCliAuthAccount();
    const accountLabel = acc.loggedIn ? (acc.email || '已登录（邮箱未知）') : '未检测到登录账号';
    const cleanErr = String(errText || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 180);
    const hasCooldown = enteredCooldown !== undefined
      ? Boolean(enteredCooldown)
      : Number(state.runtime.cooldownUntil || 0) > now;
    const cooldownText = hasCooldown
      ? `CLI 冷却 ${Math.round(config.cooldownAfterErrorMs / 1000)} 秒`
      : '本轮未触发 CLI 冷却';
    let actionHint = '';
    if (switchedToInternalFallback) {
      const resetHint = primaryCooldownSec >= 60
        ? `约 ${Math.ceil(primaryCooldownSec / 60)} 分钟后`
        : `${Math.max(1, primaryCooldownSec)} 秒后`;
      const tailHint = fallbackToDsh ? '双额度都耗尽才会回落备用后端。' : '双额度都耗尽才会进入全局冷却。';
      actionHint = alreadyActed
        ? `本轮已${repliedInTurn ? '实际回复' : '标记已读/完成动作'}，未重复触发；已自动切入 AGY 内部顶班（${internalFallbackModel || config.fallbackModel}），主模型 ${resetHint}自动切回，${tailHint}`
        : `已自动切入 AGY 内部顶班（${internalFallbackModel || config.fallbackModel}），主模型 ${resetHint}自动切回；${tailHint}`;
    } else if (alreadyActed) {
      actionHint = repliedInTurn
        ? '本轮已实际回复，未重复触发回落；后续建议检查或切换账号。'
        : '本轮已标记已读/完成动作（未发重复消息），跳过本轮回落；后续新消息将按冷却策略处理。';
    } else if (fallbackToDsh) {
      actionHint = `已自动回落备用后端（${cfg?.dsh?.provider || 'dsh'}/${cfg?.dsh?.model || ''}）继续回复，${cooldownText}。`;
    } else {
      actionHint = `本轮未成功回复（${cooldownText}）；可在控制台开启「AGY 内部顶班」或备用 API 通道。`;
    }
    return `⚠️【TealBridge Antigravity 账号异常提醒】\n• 异常类型：${title}\n• 当前账号：${accountLabel}\n• 触发会话：${key}\n• 详情：${cleanErr}\n• 处理：${actionHint}`;
  }

  function isOwnerPcControlKey(key) {
    if (!config.pcControlEnabled) return false;
    const ownerQq = String(cfg?.ownerQQ || '').trim();
    if (!ownerQq) return false;
    // 安全底线：无论 ownerOnlyPcControl 设置如何，强制仅限主人私聊 key
    return key === `private:${ownerQq}`;
  }

  // 按会话 key 各自串行执行（私聊与群聊互不阻塞，避免群聊 120s 观察窗卡死私聊）
  const turnChains = new Map();
  const runningTurns = new Map();
  // 按会话 key 隔离的常驻进程池（不关 stdin，省 3~5s 冷启动，闲置自动回收，异常自动杀旧回落冷启）
  const persistentDaemons = new Map();
  const STALL_TIMEOUT_MS = 240000;
  const REUSED_NO_PROGRESS_TIMEOUT_MS = 90000;

  function syncActiveDaemonPids() {
    const pids = [];
    for (const slot of persistentDaemons.values()) {
      const pid = Math.trunc(Number(slot?.child?.pid || 0));
      if (pid > 0 && !slot.dead) pids.push(pid);
    }
    const prev = Array.isArray(state.runtime.activeDaemonPids) ? state.runtime.activeDaemonPids : [];
    if (pids.length === prev.length && pids.every((v, i) => v === prev[i])) return;
    state.runtime.activeDaemonPids = pids;
    saveState();
  }

  function resolveSpawnContext(key) {
    const allowHostControl = isOwnerPcControlKey(key);
    const spawnWorkspaceDir = allowHostControl ? ensureOwnerHostWorkspace() : resolveSandboxWorkspaceDir();
    if (!allowHostControl) syncWorkspaceMcp(spawnWorkspaceDir);
    return { allowHostControl, spawnWorkspaceDir };
  }

  function buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile, modelOverride = '', model = config.model, effort = config.effort }) {
    const chosenModel = String(modelOverride || model || config.model || '').trim() || config.model;
    const chosenEffort = String(effort || config.effort || '').trim().toLowerCase();
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', chosenModel
    ];
    // 带 -low/-medium/-high 等档位后缀的模型（如 gemini-helium-low）再传 --effort 会触发 CLI 报错并进入 120s 冷却
    if (chosenEffort && !modelHasEffortSuffix(chosenModel)) {
      args.push('--effort', chosenEffort);
    }
    if (allowHostControl) {
      // 主人私聊控电脑专属轨道：独立主人工作区 + 仅对 private:<ownerQQ> 放开本机命令与文件操作权限
      args.push('--dangerously-skip-permissions', '--settings', sFile);
    } else {
      // 所有群聊、其他私聊及后台 worker 一律死锁在沙箱工作区 + PreToolUse 白名单门禁内
      args.push('--sandbox', '--settings', sFile);
    }
    if (existingCid) args.push('--conversation', existingCid);
    const env = { ...process.env };
    // 禁用 agy.exe 冷启自动检查更新（--bg-updater 会派生 agy.exe --version 触发 Windows Terminal 闪黑框；实测仅 'true' 生效）
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    if (config.proxyUrl) {
      env.HTTP_PROXY = config.proxyUrl;
      env.HTTPS_PROXY = config.proxyUrl;
      env.ALL_PROXY = config.proxyUrl;
      env.http_proxy = config.proxyUrl;
      env.https_proxy = config.proxyUrl;
      env.all_proxy = config.proxyUrl;
    }
    return { args, env };
  }

  function getWorkspaceMcpSig(wsDir) {
    try {
      const st = fs.statSync(path.join(wsDir, '.agents', 'plugins', 'hakimi-qq', 'mcp_config.json'));
      return `${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      return '0:0';
    }
  }

  function getWorkspacePromptSig(wsDir, roleCard) {
    const statTag = (file) => {
      try {
        const st = fs.statSync(file);
        return `${st.size}:${Math.round(st.mtimeMs)}`;
      } catch {
        return '0:0';
      }
    };
    const agentsTag = statTag(path.join(wsDir, 'AGENTS.md'));
    const roleTag = roleCard ? statTag(path.resolve(stateDir, '..', 'roles', `${roleCard}.md`)) : 'none';
    return `${agentsTag}|${roleTag}`;
  }

  function commitTurnSuccess({ key, existingCid, initCid, resultObj, durationMs, model = config.model, effort = config.effort, usingFallback = false }) {
    const cid = String(resultObj.conversation_id || initCid || existingCid || '').trim();
    const usage = resultObj.usage || {};
    const now = nowFn();
    const usedModel = String(model || config.model || '').trim();
    const usedEffort = String(effort || config.effort || '').trim();
    const prev = state.conversations[key] || {};
    const realContextTokens = readTranscriptLastContextTokens(cid) || Number(usage.input_tokens || 0);
    state.conversations[key] = {
      conversationId: cid,
      turns: Number(prev.turns || 0) + 1,
      lastInputTokens: Number(usage.input_tokens || 0),
      lastOutputTokens: Number(usage.output_tokens || 0),
      lastContextTokens: realContextTokens,
      imagesViewed: prev.conversationId === cid ? Number(prev.imagesViewed || 0) : 0,
      createdAt: prev.conversationId === cid && prev.createdAt ? prev.createdAt : now,
      lastUsedAt: now,
      lastRotatedAt: prev.lastRotatedAt || 0,
      lastDailyResetDay: localDateStr(now),
      lastRotateReason: prev.lastRotateReason || ''
    };
    state.runtime.lastSuccessAt = now;
    state.runtime.lastDurationMs = durationMs;
    if (isChatKey(key)) {
      state.runtime.lastError = '';
      state.runtime.cooldownUntil = 0;
      // 主模型跑通时清空主模型冷却；内部顶班模型跑通时保留主模型冷却直到其重置时间到期
      if (!usingFallback && Number(state.runtime.primaryCooldownUntil || 0) > 0) {
        state.runtime.primaryCooldownUntil = 0;
        state.runtime.primaryCooldownReason = '';
      }
      if (state.runtime.pendingRecoveryNotify) {
        emitRecoveryNotification('turn_success', { key, durationMs });
      } else {
        saveState();
      }
    } else {
      state.runtime.workerCooldownUntil = 0;
      saveState();
    }

    appendUsage({
      t: now,
      key,
      cid,
      model: usedModel,
      effort: usedEffort,
      durationMs,
      inputTokens: Number(usage.input_tokens || 0),
      cacheReadTokens: Number(usage.cache_read_tokens || 0),
      contextTokens: realContextTokens,
      outputTokens: Number(usage.output_tokens || 0),
      thinkingTokens: Number(usage.thinking_tokens || 0),
      totalTokens: Number(usage.total_tokens || 0)
    });

    return {
      ok: true,
      conversationId: cid,
      response: String(resultObj.response || ''),
      durationMs,
      usage
    };
  }

  function clearTurnTimers(turn) {
    if (!turn) return;
    if (turn.hardTimer) { clearTimeout(turn.hardTimer); turn.hardTimer = null; }
    if (turn.stallTimer) { clearInterval(turn.stallTimer); turn.stallTimer = null; }
  }

  function disposeDaemonSlot(key, reason = 'dispose', forceKill = false) {
    const slot = persistentDaemons.get(key);
    if (!slot) return false;
    persistentDaemons.delete(key);
    slot.dead = true;
    syncActiveDaemonPids();
    if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
    if (slot.activeTurn && !slot.activeTurn.settled) {
      const t = slot.activeTurn;
      slot.activeTurn = null;
      t.settled = true;
      clearTurnTimers(t);
      runningTurns.delete(key);
      t.resolve({
        ok: false,
        hadProgress: t.hadProgress,
        reusedDaemon: slot.turnsServed > 0,
        error: `常驻 agy.exe 已回收 (${reason})`,
        durationMs: Date.now() - t.startedAt
      });
    }
    const ch = slot.child;
    if (ch) {
      try { ch.stdin?.end(); } catch {}
      if (forceKill) {
        if (!killPidTree(ch.pid, reason === 'bridge_exit' || reason === 'process_exit')) {
          try { ch.kill(); } catch {}
        }
      } else {
        const kf = setTimeout(() => {
          try {
            if (ch.exitCode === null && ch.signalCode === null) {
              if (!killPidTree(ch.pid, false)) ch.kill();
            }
          } catch {}
        }, 1500);
        kf.unref?.();
      }
    }
    return true;
  }

  function recycleDaemon(key, reason = 'manual') {
    const slot = persistentDaemons.get(key);
    if (!slot) return false;
    if (slot.activeTurn) {
      slot.retireAfterTurn = true;
      return true;
    }
    return disposeDaemonSlot(key, reason, false);
  }

  function recycleAllDaemons(reason = 'config_updated') {
    let n = 0;
    for (const k of [...persistentDaemons.keys()]) {
      if (recycleDaemon(k, reason)) n += 1;
    }
    return n;
  }

  function shutdownDaemons(reason = 'exit') {
    clearCooldownRecoveryTimer();
    for (const k of [...persistentDaemons.keys()]) {
      disposeDaemonSlot(k, reason, true);
    }
  }
  process.once('exit', () => shutdownDaemons('process_exit'));

  function scheduleDaemonIdleCheck(key, slot) {
    if (!slot || slot.dead || slot.activeTurn) return;
    if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
    const now = nowFn();
    const effectiveMin = resolveEffectivePersistentIdleMinutes(config, now);
    const effectiveMs = Math.max(60000, effectiveMin * 60000);
    const lastUsed = Number(slot.lastUsedAt || now);
    const elapsedMs = Math.max(0, now - lastUsed);
    const remainingMs = effectiveMs - elapsedMs;
    if (remainingMs <= 0) {
      log(`[Antigravity CLI] 会话常驻进程闲置超 ${effectiveMin} 分钟，自动回收 (${key}, PID=${slot.child?.pid || 0})`);
      disposeDaemonSlot(key, 'idle_ttl', false);
      return;
    }
    const nextBoundary = nextPersistentScheduleBoundaryMs(config, now);
    let waitMs = remainingMs;
    if (nextBoundary && nextBoundary > now) {
      waitMs = Math.min(waitMs, (nextBoundary - now) + 100);
    }
    slot.idleTimer = setTimeout(() => {
      const cur = persistentDaemons.get(key);
      if (cur === slot && !slot.activeTurn) {
        scheduleDaemonIdleCheck(key, slot);
      }
    }, Math.max(1000, waitMs));
    slot.idleTimer.unref?.();
  }

  function evictLruIdleDaemonIfFull(excludeKey) {
    const maxSlots = Math.max(1, Number(config.persistentMaxSlots || 3));
    while (persistentDaemons.size >= maxSlots) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, s] of persistentDaemons.entries()) {
        if (k === excludeKey || s.activeTurn) continue;
        if ((s.lastUsedAt || 0) < oldestAt) {
          oldestAt = s.lastUsedAt || 0;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      log(`[Antigravity CLI] 常驻进程池达上限 (${maxSlots})，释放最久未用会话 (${oldestKey})`);
      disposeDaemonSlot(oldestKey, 'lru_evict', false);
    }
  }

  function runSingleTurnNow({ key, promptText, timeoutOverrideMs = 0, modelOverride = '', model = config.model, effort = config.effort, usingFallback = false }) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const sFile = ensureScopedSettingsFile();
      const existingCid = getConversationId(key);
      const { allowHostControl, spawnWorkspaceDir } = resolveSpawnContext(key);
      const effectiveModel = String(modelOverride || model || config.model || '').trim() || config.model;
      const { args, env } = buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile, modelOverride, model: effectiveModel, effort });

      let child;
      try {
        child = spawnImpl(config.cliPath, args, {
          cwd: spawnWorkspaceDir,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (err) {
        resolve({ ok: false, error: `启动 agy.exe 失败: ${err?.message ?? err}` });
        return;
      }

      runningTurns.set(key, { key, startedAt, pid: child.pid });
      let stdoutBuf = '';
      let stderrBuf = '';
      let resultObj = null;
      let initCid = existingCid;
      let settled = false;
      let lastActivityAt = startedAt;
      let hadProgress = false;
      const hookAuditFile = path.join(spawnWorkspaceDir, 'logs', 'hook-audit.jsonl');

      const clearTimers = () => {
        clearTimeout(hardTimer);
        clearInterval(stallTimer);
      };

      const killWithTimeout = (reasonText) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try { child.kill(); } catch {}
        runningTurns.delete(key);
        resolve({ ok: false, timedOut: true, hadProgress, error: reasonText, durationMs: Date.now() - startedAt });
      };

      const effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : config.timeoutMs;
      const hardTimer = setTimeout(() => {
        killWithTimeout(`agy.exe 单轮总时长达上限（>${Math.round(effectiveTimeoutMs / 1000)}s）`);
      }, effectiveTimeoutMs);

      const stallTimer = setInterval(() => {
        if (settled) return;
        try {
          if (fs.existsSync(hookAuditFile)) {
            const mt = Number(fs.statSync(hookAuditFile).mtimeMs || 0);
            if (mt > lastActivityAt) {
              lastActivityAt = mt;
              hadProgress = true;
            }
          }
        } catch {}
        if (Date.now() - lastActivityAt >= STALL_TIMEOUT_MS) {
          killWithTimeout(`agy.exe 无响应卡死超时（>${Math.round(STALL_TIMEOUT_MS / 1000)}s 无工具或流活动）`);
        }
      }, 15000);

      function parseStdoutLines(chunkText) {
        lastActivityAt = Date.now();
        stdoutBuf += chunkText;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed?.event === 'init' && parsed.conversation_id) {
              initCid = String(parsed.conversation_id);
            } else if (parsed?.event === 'result' && parsed.result) {
              resultObj = parsed.result;
              hadProgress = true;
            } else if (parsed?.event) {
              hadProgress = true;
            }
          } catch {
            // 忽略非 JSON 杂散行
          }
        }
      }

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', parseStdoutLines);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 4000) stderrBuf += chunk;
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        runningTurns.delete(key);
        resolve({ ok: false, hadProgress, error: `agy.exe 进程错误: ${err?.message ?? err}` });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimers();
        runningTurns.delete(key);
        if (stdoutBuf.trim()) parseStdoutLines('\n');

        const durationMs = Date.now() - startedAt;
        if (!resultObj) {
          const errHint = stderrBuf.trim().split(/\r?\n/).slice(-3).join(' | ') || `exit code ${code}`;
          resolve({ ok: false, hadProgress, error: `agy.exe 未返回有效结果 (${errHint})`, durationMs });
          return;
        }

        const status = String(resultObj.status || '');
        if (status !== 'SUCCESS' || resultObj.error) {
          const errText = String(resultObj.error || stderrBuf.trim() || `status=${status}`);
          resolve({ ok: false, error: errText, durationMs, result: resultObj });
          return;
        }

        resolve(commitTurnSuccess({ key, existingCid, initCid, resultObj, durationMs, model: effectiveModel, effort, usingFallback }));
      });

      try {
        const inputLine = JSON.stringify({
          event: 'user',
          message: { role: 'user', content: String(promptText ?? '') }
        }) + '\n';
        child.stdin.write(inputLine, 'utf8');
        child.stdin.end();
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimers();
          runningTurns.delete(key);
          try { child.kill(); } catch {}
          resolve({ ok: false, hadProgress: false, error: `写入 stdin 失败: ${err?.message ?? err}` });
        }
      }
    });
  }

  function runPersistentTurnNow({ key, promptText, timeoutOverrideMs = 0, model = config.model, effort = config.effort, usingFallback = false }) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : config.timeoutMs;
      const sFile = ensureScopedSettingsFile();
      const existingCid = getConversationId(key);
      const { allowHostControl, spawnWorkspaceDir } = resolveSpawnContext(key);
      const staticSig = JSON.stringify({
        cliPath: config.cliPath,
        ws: spawnWorkspaceDir,
        hostCtrl: allowHostControl,
        model,
        effort,
        proxy: config.proxyUrl,
        sFile,
        mcp: getWorkspaceMcpSig(spawnWorkspaceDir),
        prompt: getWorkspacePromptSig(spawnWorkspaceDir, config.roleCard)
      });

      let slot = persistentDaemons.get(key);
      const canReuse = Boolean(
        slot &&
        !slot.dead &&
        !slot.retireAfterTurn &&
        slot.child &&
        slot.child.exitCode === null &&
        slot.child.signalCode === null &&
        slot.signature === staticSig &&
        (!existingCid || !slot.cid || slot.cid === existingCid)
      );
      if (slot && !canReuse) {
        disposeDaemonSlot(key, 'sig_or_cid_changed', true);
        slot = null;
      }

      if (!slot) {
        evictLruIdleDaemonIfFull(key);
        const { args, env } = buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile, model, effort });
        let child;
        try {
          child = spawnImpl(config.cliPath, args, {
            cwd: spawnWorkspaceDir,
            env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
          });
        } catch (err) {
          resolve({ ok: false, reusedDaemon: false, error: `启动常驻 agy.exe 失败: ${err?.message ?? err}` });
          return;
        }
        slot = {
          key,
          child,
          cid: existingCid,
          signature: staticSig,
          spawnWorkspaceDir,
          stdoutBuf: '',
          stderrBuf: '',
          turnsServed: 0,
          createdAt: startedAt,
          lastUsedAt: startedAt,
          idleTimer: null,
          dead: false,
          retireAfterTurn: false,
          activeTurn: null
        };
        child.stdin?.on?.('error', () => {});
        persistentDaemons.set(key, slot);
        syncActiveDaemonPids();
        log(`[Antigravity CLI] 启动会话常驻进程 (${key}, PID=${child.pid}, cid=${existingCid ? existingCid.slice(0, 8) : 'new'})`);

        const handleStdout = (chunkText) => {
          slot.stdoutBuf += chunkText;
          let idx;
          while ((idx = slot.stdoutBuf.indexOf('\n')) >= 0) {
            const line = slot.stdoutBuf.slice(0, idx).trim();
            slot.stdoutBuf = slot.stdoutBuf.slice(idx + 1);
            if (!line) continue;
            let parsed;
            try { parsed = JSON.parse(line); } catch { continue; }
            const turn = slot.activeTurn;
            if (!turn || turn.settled) continue;
            turn.lastActivityAt = Date.now();
            if (parsed?.event === 'init' && parsed.conversation_id) {
              turn.initCid = String(parsed.conversation_id);
              slot.cid = turn.initCid;
            } else if (parsed?.event === 'result' && parsed.result) {
              turn.settled = true;
              slot.activeTurn = null;
              clearTurnTimers(turn);
              runningTurns.delete(key);
              const durationMs = Date.now() - turn.startedAt;
              const rObj = parsed.result;
              const status = String(rObj.status || '');
              if (status !== 'SUCCESS' || rObj.error) {
                const errText = String(rObj.error || slot.stderrBuf.trim() || `status=${status}`);
                disposeDaemonSlot(key, 'result_error', true);
                turn.resolve({ ok: false, hadProgress: true, reusedDaemon: turn.reusedDaemon, error: errText, durationMs, result: rObj });
                return;
              }
              const rUsage = rObj.usage || {};
              const inTok = Number(rUsage.input_tokens || 0);
              const outTok = Number(rUsage.output_tokens || 0);
              const respText = String(rObj.response || '').trim();
              const prevConv = state.conversations[key] || {};
              const curCid = String(rObj.conversation_id || turn.initCid || turn.existingCid || '').trim();
              const sameUsageAsPrev = Boolean(
                turn.reusedDaemon
                && curCid
                && prevConv.conversationId === curCid
                && inTok > 0
                && inTok === Number(prevConv.lastInputTokens || 0)
                && (prevConv.lastOutputTokens === undefined || outTok === Number(prevConv.lastOutputTokens || 0))
              );
              if (turn.reusedDaemon && !respText && ((inTok === 0 && outTok === 0) || sameUsageAsPrev)) {
                disposeDaemonSlot(key, 'empty_zero_usage', true);
                turn.resolve({
                  ok: false,
                  hadProgress: false,
                  reusedDaemon: turn.reusedDaemon,
                  emptyZeroUsage: true,
                  error: '常驻 agy.exe 返回空结果且 token 无新增，判定为假成功空返',
                  durationMs,
                  result: rObj
                });
                return;
              }
              slot.turnsServed += 1;
              slot.lastUsedAt = nowFn();
              const committed = commitTurnSuccess({
                key,
                existingCid: turn.existingCid,
                initCid: turn.initCid,
                resultObj: rObj,
                durationMs,
                model: turn.model,
                effort: turn.effort,
                usingFallback: turn.usingFallback
              });
              slot.cid = committed.conversationId || slot.cid;
              if (slot.retireAfterTurn || slot.dead) {
                disposeDaemonSlot(key, 'retire_after_turn', false);
              } else {
                scheduleDaemonIdleCheck(key, slot);
              }
              turn.resolve({ ...committed, reusedDaemon: turn.reusedDaemon });
              return;
            } else if (parsed?.event) {
              turn.hadProgress = true;
            }
          }
        };

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', handleStdout);
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          slot.stderrBuf = (slot.stderrBuf + chunk).slice(-4000);
        });
        child.on('error', (err) => {
          const turn = slot.activeTurn;
          const reused = slot.turnsServed > 0;
          if (persistentDaemons.get(key) === slot) persistentDaemons.delete(key);
          slot.dead = true;
          syncActiveDaemonPids();
          if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
          if (turn && !turn.settled) {
            turn.settled = true;
            slot.activeTurn = null;
            clearTurnTimers(turn);
            runningTurns.delete(key);
            turn.resolve({ ok: false, reusedDaemon: reused, hadProgress: turn.hadProgress, error: `常驻 agy.exe 错误: ${err?.message ?? err}` });
          }
        });
        child.on('close', (code) => {
          const turn = slot.activeTurn;
          const reused = slot.turnsServed > 0;
          if (persistentDaemons.get(key) === slot) persistentDaemons.delete(key);
          slot.dead = true;
          syncActiveDaemonPids();
          if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
          if (turn && !turn.settled) {
            turn.settled = true;
            slot.activeTurn = null;
            clearTurnTimers(turn);
            runningTurns.delete(key);
            const errHint = slot.stderrBuf.trim().split(/\r?\n/).slice(-3).join(' | ') || `exit code ${code}`;
            turn.resolve({
              ok: false,
              reusedDaemon: reused,
              hadProgress: turn.hadProgress,
              error: `常驻 agy.exe 意外退出 (${errHint})`,
              durationMs: Date.now() - turn.startedAt
            });
          }
        });
      } else {
        if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
      }

      const hookAuditFile = path.join(slot.spawnWorkspaceDir || spawnWorkspaceDir, 'logs', 'hook-audit.jsonl');
      const reusedDaemon = slot.turnsServed > 0;
      slot.stderrBuf = '';
      const turn = {
        startedAt,
        lastActivityAt: startedAt,
        existingCid,
        initCid: existingCid,
        model,
        effort,
        usingFallback,
        hadProgress: false,
        settled: false,
        reusedDaemon,
        hardTimer: null,
        stallTimer: null,
        resolve
      };
      slot.activeTurn = turn;
      runningTurns.set(key, { key, startedAt, pid: slot.child.pid, persistent: true });

      const failTurnTimeout = (reasonText) => {
        if (turn.settled) return;
        turn.settled = true;
        slot.activeTurn = null;
        clearTurnTimers(turn);
        runningTurns.delete(key);
        disposeDaemonSlot(key, 'timeout', true);
        resolve({ ok: false, timedOut: true, reusedDaemon, hadProgress: turn.hadProgress, error: reasonText, durationMs: Date.now() - startedAt });
      };

      turn.hardTimer = setTimeout(() => {
        failTurnTimeout(`agy.exe 单轮总时长达上限（>${Math.round(effectiveTimeoutMs / 1000)}s）`);
      }, effectiveTimeoutMs);

      turn.stallTimer = setInterval(() => {
        if (turn.settled) return;
        try {
          if (fs.existsSync(hookAuditFile)) {
            const mt = Number(fs.statSync(hookAuditFile).mtimeMs || 0);
            if (mt > turn.lastActivityAt) {
              turn.lastActivityAt = mt;
              turn.hadProgress = true;
            }
          }
        } catch {}
        if (turn.reusedDaemon && !turn.hadProgress && Date.now() - turn.startedAt >= REUSED_NO_PROGRESS_TIMEOUT_MS) {
          failTurnTimeout(`常驻 agy.exe 复温后无首响超时（>${Math.round(REUSED_NO_PROGRESS_TIMEOUT_MS / 1000)}s 无流或工具活动）`);
          return;
        }
        if (Date.now() - turn.lastActivityAt >= STALL_TIMEOUT_MS) {
          failTurnTimeout(`agy.exe 无响应卡死超时（>${Math.round(STALL_TIMEOUT_MS / 1000)}s 无工具或流活动）`);
        }
      }, 15000);

      try {
        const inputLine = JSON.stringify({
          event: 'user',
          message: { role: 'user', content: String(promptText ?? '') }
        }) + '\n';
        slot.child.stdin.write(inputLine, 'utf8');
      } catch (err) {
        if (!turn.settled) {
          turn.settled = true;
          slot.activeTurn = null;
          clearTurnTimers(turn);
          runningTurns.delete(key);
          disposeDaemonSlot(key, 'stdin_write_err', true);
          resolve({ ok: false, reusedDaemon, hadProgress: false, error: `写入常驻 stdin 失败: ${err?.message ?? err}` });
        }
      }
    });
  }

  async function runClientLsTurnNow({ key, promptText, timeoutOverrideMs = 0 }) {
    const startedAt = Date.now();
    const existingCid = getConversationId(key);
    const allowHostControl = isOwnerPcControlKey(key);
    const effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : config.timeoutMs;
    runningTurns.set(key, { key, startedAt, pid: 0, lazyMode: true });
    try {
      const lsRes = await executeClientLsTurn({
        conversationId: existingCid,
        sessionKey: key,
        model: config.model,
        promptText: String(promptText ?? ''),
        allowHostControl,
        timeoutMs: effectiveTimeoutMs,
        log,
      });
      const durationMs = Date.now() - startedAt;
      return commitTurnSuccess({
        key,
        existingCid,
        initCid: lsRes.conversationId || existingCid,
        resultObj: {
          conversation_id: lsRes.conversationId || existingCid,
          status: 'SUCCESS',
          response: lsRes.response || '',
          usage: lsRes.usage || {},
        },
        durationMs,
      });
    } catch (err) {
      return {
        ok: false,
        timedOut: /超时/.test(String(err?.message || '')),
        hadProgress: false,
        error: err?.message ?? String(err),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      runningTurns.delete(key);
    }
  }

  function runTurn({ key, promptText, timeoutOverrideMs = 0, modelOverride = '', didActFn = null }) {
    const prevChain = turnChains.get(key) || Promise.resolve();
    const task = prevChain.then(async () => {
      if (config.lazyModeEnabled === true && isChatKey(key)) {
        const res = await runClientLsTurnNow({ key, promptText, timeoutOverrideMs });
        if (!res.ok) {
          const now = nowFn();
          const cleanErr = String(res.error || '未知错误').slice(0, 300);
          state.runtime.lastError = cleanErr;
          state.runtime.lastErrorAt = now;
          state.runtime.cooldownUntil = now + config.cooldownAfterErrorMs;
          saveState();
          log(`[Antigravity 懒人模式] ${key} 调用失败: ${cleanErr}`);
        }
        return res;
      }
      const usePersistent = Boolean(config.persistentEnabled && isChatKey(key) && !(timeoutOverrideMs > 0) && !modelOverride);
      let active = (isChatKey(key) && !modelOverride)
        ? resolveActiveModel(nowFn())
        : { model: modelOverride || config.model, effort: config.effort, usingFallback: false, primaryCooldownLeftSec: 0 };
      const executeOnce = (target, preferPersistent) => (
        preferPersistent
          ? runPersistentTurnNow({ key, promptText, timeoutOverrideMs, model: target.model, effort: target.effort, usingFallback: target.usingFallback })
          : runSingleTurnNow({ key, promptText, timeoutOverrideMs, modelOverride, model: target.model, effort: target.effort, usingFallback: target.usingFallback })
      );

      let res = await executeOnce(active, usePersistent);
      const cidMissing = !res.ok && !res.timedOut && isConversationNotFoundError(res.error) && Boolean(getConversationId(key));
      if (cidMissing) {
        const deadCid = getConversationId(key);
        log(`[Antigravity CLI] 检测到会话文件缺失 (${key}，cid=${deadCid.slice(0, 8)})，已自动清空失效会话 ID 并重开新会话重试一次: ${res.error}`);
        clearConversation(key, 'cid_not_found');
        if (usePersistent) disposeDaemonSlot(key, 'cid_not_found_retry', true);
        res = await executeOnce(active, false);
      }
      const transientNet = !res.ok && !res.timedOut && !res.hadProgress && isTransientNetworkCliError(res.error);
      if (!res.ok && !res.timedOut && !res.hadProgress && (res.reusedDaemon || transientNet)) {
        const waitMs = transientNet ? 1200 : 150;
        log(`[Antigravity CLI] ${transientNet ? '检测到网络瞬断' : '常驻进程未就绪/无首响'} (${key})，等待 ${waitMs}ms 自动重拉一次: ${res.error}`);
        if (usePersistent) disposeDaemonSlot(key, transientNet ? 'transient_net_retry' : 'auto_fallback_retry', true);
        await new Promise((r) => setTimeout(r, waitMs));
        res = await executeOnce(active, false);
      }

      // 二级兜底：仅当主模型明确触发“额度耗尽/需等待重置”（isChatQuotaExhausted）且配置了 AGY 内部备用模型时，
      // 才将主模型放入独立冷却并切入 AGY 内部顶班；普通 429 瞬时限流或容量波动不锁死主模型 10 分钟。
      let primaryCooldownSec = 0;
      let primaryQuotaErr = '';
      if (!res.ok && !res.timedOut && isChatKey(key) && !modelOverride && !active.usingFallback && hasUsableInternalFallback()) {
        if (isChatQuotaExhausted(res.error)) {
          const { code } = classifyCliError(res.error);
          primaryQuotaErr = String(res.error || '').slice(0, 300);
          const now = nowFn();
          const primaryWaitMs = parseQuotaResetDelayMs(res.error, Math.max(config.cooldownAfterErrorMs, 10 * 60 * 1000));
          primaryCooldownSec = Math.ceil(primaryWaitMs / 1000);
          state.runtime.primaryCooldownUntil = now + primaryWaitMs;
          state.runtime.primaryCooldownReason = primaryQuotaErr;
          saveState();
          if (usePersistent) disposeDaemonSlot(key, 'primary_quota_internal_fallback', true);
          const alreadyActedNow = Boolean(typeof didActFn === 'function' && didActFn());
          if (!alreadyActedNow) {
            log(`[Antigravity CLI] 主模型 ${config.model} 额度耗尽（${primaryCooldownSec}s 后恢复），本轮立即切换 AGY 内部顶班模型 ${config.fallbackModel}: ${primaryQuotaErr.slice(0, 180)}`);
            active = { model: config.fallbackModel, effort: config.fallbackEffort, usingFallback: true, primaryCooldownLeftSec: primaryCooldownSec };
            res = await executeOnce(active, false);
            if (!res.ok && !res.timedOut && isConversationNotFoundError(res.error) && Boolean(getConversationId(key))) {
              clearConversation(key, 'cid_not_found');
              res = await executeOnce(active, false);
            }
            if (res.ok) {
              res.model = active.model;
              res.usedInternalFallback = true;
              res.switchedToInternalFallback = true;
              res.internalFallbackModel = active.model;
              res.primaryCooldownSec = primaryCooldownSec;
              return res;
            }
            // 备用顶班也失败：保留主因与切换元数据，方便上层准确告警“主备双失败”
            res.switchedToInternalFallback = true;
            res.internalFallbackModel = active.model;
            res.primaryCooldownSec = primaryCooldownSec;
            res.primaryQuotaError = primaryQuotaErr;
          } else {
            log(`[Antigravity CLI] 主模型 ${config.model} 额度耗尽（${primaryCooldownSec}s 后恢复），本轮已执行动作不重放；下条消息起自动切入 AGY 内部顶班 (${config.fallbackModel})`);
            res.code = code;
            res.enteredCooldown = false;
            res.switchedToInternalFallback = true;
            res.internalFallbackModel = config.fallbackModel;
            res.primaryCooldownSec = primaryCooldownSec;
            return res;
          }
        }
      }

      if (!res.ok) {
        if (res.timedOut && res.hadProgress) {
          // 热闹群聊持续推进工具直到单轮总时长封顶，并非账号或网络故障，不进入全局冷却免误伤私聊
          res.enteredCooldown = false;
          log(`[Antigravity CLI] ${key} 活跃会话触发总时长保护退出（不进入冷却）: ${res.error}`);
        } else if (!isChatKey(key)) {
          const now = nowFn();
          res.enteredCooldown = false;
          state.runtime.workerCooldownUntil = now + config.cooldownAfterErrorMs;
          saveState();
          log(`[Antigravity CLI] 后台工蜂 ${key} 调用失败，仅后台工蜂冷却 ${Math.round(config.cooldownAfterErrorMs / 1000)}s（不连坐主聊天）: ${String(res.error || '未知错误').slice(0, 200)}`);
        } else {
          const now = nowFn();
          res.enteredCooldown = true;
          const cleanErr = String(res.error || '未知错误').slice(0, 300);
          const { code, title } = classifyCliError(cleanErr);
          res.code = code;
          const acc = readCliAuthAccount();
          const globalCooldownMs = code === 'quota'
            ? Math.min(config.cooldownAfterErrorMs * 5, parseQuotaResetDelayMs(cleanErr, config.cooldownAfterErrorMs))
            : config.cooldownAfterErrorMs;
          state.runtime.lastError = cleanErr;
          state.runtime.lastErrorAt = now;
          state.runtime.cooldownUntil = now + globalCooldownMs;
          state.runtime.pendingRecoveryNotify = {
            failedAt: now,
            cooldownUntil: state.runtime.cooldownUntil,
            key,
            code,
            title,
            reason: cleanErr,
            accountEmail: acc.loggedIn ? (acc.email || '') : ''
          };
          saveState();
          scheduleCooldownRecoveryCheck(state.runtime.cooldownUntil);
          const doubleNote = active.usingFallback ? `（主模型与 AGY 内部顶班 ${active.model} 双双失败）` : '';
          log(`[Antigravity CLI] ${key} 调用失败${doubleNote}，进入 ${Math.round(globalCooldownMs / 1000)}s 冷却: ${cleanErr}`);
        }
      } else {
        res.model = active.model;
        res.usedInternalFallback = active.usingFallback;
      }
      return res;
    });
    const tail = task.catch(() => {}).finally(() => {
      if (turnChains.get(key) === tail) turnChains.delete(key);
    });
    turnChains.set(key, tail);
    return task;
  }

  function readUsageDeltaRows() {
    const now = Date.now();
    let rows = usageCache.rows;
    try {
      if (fs.existsSync(usageFile)) {
        const st = fs.statSync(usageFile);
        if (st.size !== usageCache.size || st.mtimeMs !== usageCache.mtimeMs) {
          const keepSince = now - 35 * 86400000;
          const nextRows = [];
          const lines = fs.readFileSync(usageFile, 'utf8').split(/\r?\n/).filter(Boolean);
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line);
              if (Number(parsed?.t || 0) >= keepSince) nextRows.push(parsed);
            } catch {}
          }
          usageCache = { size: st.size, mtimeMs: st.mtimeMs, rows: nextRows };
          rows = nextRows;
        }
      } else {
        usageCache = { size: 0, mtimeMs: 0, rows: [] };
        rows = [];
      }
    } catch {
      rows = usageCache.rows || [];
    }

    const prevByCid = new Map();
    const cidSeq = new Map();
    const sortedRows = [...rows].sort((a, b) => Number(a?.t || 0) - Number(b?.t || 0));
    const out = [];
    for (const row of sortedRows) {
      const t = Number(row?.t || 0);
      if (!t) continue;
      const cid = String(row?.cid || '').trim();
      const rawIn = Number(row.inputTokens || 0);
      const rawCache = Number(row.cacheReadTokens || 0);
      const rawOut = Number(row.outputTokens || 0);
      const rawThink = Number(row.thinkingTokens || 0);
      const rawTotal = Number(row.totalTokens || 0);

      // agy stream-json 上报的 usage 为同会话累计值；按 cid 做单调差分以还原真实单轮增量（避免控制台叠加虚高）
      const prev = cid ? prevByCid.get(cid) : null;
      const isCumulative = Boolean(prev && rawIn >= prev.in && rawCache >= prev.cache && rawOut >= prev.out);
      const dIn = isCumulative ? (rawIn - prev.in) : rawIn;
      const dCache = isCumulative ? (rawCache - prev.cache) : rawCache;
      const dOut = isCumulative ? (rawOut - prev.out) : rawOut;
      const dThink = isCumulative && rawThink >= prev.think ? (rawThink - prev.think) : rawThink;
      const dTotal = isCumulative && rawTotal >= prev.total ? (rawTotal - prev.total) : (dIn + dOut + dThink);
      const seqKey = cid || String(row.key || 'unknown');
      const turnIdx = (cidSeq.get(seqKey) || 0) + 1;
      cidSeq.set(seqKey, turnIdx);
      if (cid) {
        prevByCid.set(cid, { in: rawIn, cache: rawCache, out: rawOut, think: rawThink, total: rawTotal });
      }
      out.push({
        t,
        key: String(row.key || ''),
        cid,
        turnIdx,
        model: String(row.model || config.model || 'gemini-4-hydrogen-low'),
        effort: String(row.effort || ''),
        durationMs: Number(row.durationMs || 0),
        dIn,
        dCache,
        dOut,
        dThink,
        dTotal
      });
    }
    return out;
  }

  function computeUsageStats({ date, hours } = {}) {
    const now = Date.now();
    const rollingStart = now - 5 * 60 * 60 * 1000;
    const todayDate = new Date(now);
    todayDate.setHours(0, 0, 0, 0);
    const todayStart = todayDate.getTime();
    const monthDate = new Date(now);
    monthDate.setDate(1);
    monthDate.setHours(0, 0, 0, 0);
    const monthStart = monthDate.getTime();

    const selWin = resolveUsageRangeWindow({ date: date || (hours ? undefined : 'today'), hours }, now);
    const emptyBucket = () => ({
      calls: 0,
      privateCalls: 0,
      groupCalls: 0,
      workerCalls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      promptTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      durationMsSum: 0
    });
    const buckets = { rolling5h: emptyBucket(), today: emptyBucket(), month: emptyBucket() };
    const selected = {
      ...emptyBucket(),
      mode: selWin.mode,
      date: selWin.date,
      hours: selWin.hours,
      label: selWin.label,
      byModel: [],
      byKey: [],
      recent: []
    };
    const byModelMap = new Map();
    const byKeyMap = new Map();
    const selectedRows = [];
    const dateSet = new Set();

    const addToBucket = (b, row) => {
      b.calls += 1;
      if (row.key.startsWith('private:')) b.privateCalls += 1;
      else if (row.key.startsWith('internal:')) b.workerCalls += 1;
      else b.groupCalls += 1;
      b.inputTokens += row.dIn;
      b.cacheReadTokens += row.dCache;
      b.promptTokens += row.dIn + row.dCache;
      b.outputTokens += row.dOut;
      b.thinkingTokens += row.dThink;
      b.totalTokens += row.dTotal;
      b.durationMsSum += row.durationMs;
    };

    const finalizeBucket = (b) => {
      b.avgDurationMs = b.calls ? Math.round(b.durationMsSum / b.calls) : 0;
      const totalPromptTokens = b.inputTokens + b.cacheReadTokens;
      b.cacheHitRate = totalPromptTokens > 0 ? Math.round((b.cacheReadTokens / totalPromptTokens) * 1000) / 10 : 0;
      return b;
    };

    for (const row of readUsageDeltaRows()) {
      dateSet.add(localDateStr(row.t));
      if (row.t >= monthStart) addToBucket(buckets.month, row);
      if (row.t >= todayStart) addToBucket(buckets.today, row);
      if (row.t >= rollingStart) addToBucket(buckets.rolling5h, row);
      if (selWin.mode === 'all' || (row.t >= selWin.start && row.t < selWin.end)) {
        addToBucket(selected, row);
        let m = byModelMap.get(row.model);
        if (!m) {
          m = { model: row.model, ...emptyBucket() };
          byModelMap.set(row.model, m);
        }
        addToBucket(m, row);
        const kName = row.key || '未归属';
        let k = byKeyMap.get(kName);
        if (!k) {
          k = { key: kName, ...emptyBucket() };
          byKeyMap.set(kName, k);
        }
        addToBucket(k, row);
        selectedRows.push(row);
      }
    }

    finalizeBucket(buckets.rolling5h);
    finalizeBucket(buckets.today);
    finalizeBucket(buckets.month);
    finalizeBucket(selected);
    selected.byModel = [...byModelMap.values()].map(finalizeBucket).sort((a, b) => (b.promptTokens + b.outputTokens) - (a.promptTokens + a.outputTokens));
    selected.byKey = [...byKeyMap.values()].map(finalizeBucket).sort((a, b) => (b.promptTokens + b.outputTokens) - (a.promptTokens + a.outputTokens)).slice(0, 50);
    selected.recent = selectedRows.slice(-60).reverse().map((row) => {
      const pTok = row.dIn + row.dCache;
      return {
        t: row.t,
        key: row.key,
        cid: row.cid,
        turnIdx: row.turnIdx,
        model: row.model,
        effort: row.effort,
        durationMs: row.durationMs,
        inputTokens: row.dIn,
        cacheReadTokens: row.dCache,
        promptTokens: pTok,
        cacheHitRate: pTok > 0 ? Math.round((row.dCache / pTok) * 1000) / 10 : 0,
        outputTokens: row.dOut,
        totalTokens: row.dTotal
      };
    });

    return {
      ...buckets,
      selected,
      availableDates: [...dateSet].sort((a, b) => b.localeCompare(a))
    };
  }

  const KEYRING_PS_SCRIPT = [
    "Add-Type @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class AgyCredReader {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  public struct CREDENTIAL {',
    '    public uint Flags; public uint Type; public string TargetName; public string Comment;',
    '    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
    '    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;',
    '    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;',
    '  }',
    '  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    '  public static extern bool CredRead(string target, uint type, int reservedFlag, out IntPtr credentialPtr);',
    '  [DllImport("advapi32.dll", SetLastError = true)]',
    '  public static extern void CredFree(IntPtr cred);',
    '  public static string ReadTarget(string target) {',
    '    IntPtr credPtr;',
    '    if (!CredRead(target, 1, 0, out credPtr)) return null;',
    '    try {',
    '      var cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));',
    '      if (cred.CredentialBlobSize <= 0 || cred.CredentialBlob == IntPtr.Zero) return null;',
    '      byte[] bytes = new byte[cred.CredentialBlobSize];',
    '      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);',
    '      long ft = ((long)cred.LastWritten.dwHighDateTime << 32) | (uint)cred.LastWritten.dwLowDateTime;',
    '      long ms = DateTimeOffset.FromFileTime(ft).ToUnixTimeMilliseconds();',
    '      string u8 = Encoding.UTF8.GetString(bytes);',
    '      string u16 = Encoding.Unicode.GetString(bytes);',
    '      string body = u8.TrimStart().StartsWith("{") ? u8 : (u16.TrimStart().StartsWith("{") ? u16 : u8);',
    '      return ms + "|" + body;',
    '    } finally { CredFree(credPtr); }',
    '  }',
    '}',
    "'@",
    '$raw = [AgyCredReader]::ReadTarget("gemini:antigravity")',
    'if ($raw) {',
    '  $idx = $raw.IndexOf("|")',
    '  $ms = $raw.Substring(0, $idx)',
    '  $jsonText = $raw.Substring($idx + 1).Trim([char]0).Trim()',
    '  $json = $jsonText | ConvertFrom-Json',
    '  $email = [string]$(if ($json.id_token_email) { $json.id_token_email } elseif ($json.email) { $json.email } else { "" })',
    '  if (-not $email -and $json.id_token -and ($json.id_token -split "\\.").Count -eq 3) {',
    '    $b64 = ($json.id_token -split "\\.")[1].Replace("-", "+").Replace("_", "/")',
    '    while ($b64.Length % 4 -ne 0) { $b64 += "=" }',
    '    $p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) | ConvertFrom-Json',
    '    $email = [string]$p.email',
    '  }',
    '  @{ loggedIn = [bool]($json.token -or $email); email = $email; authMethod = [string]$json.auth_method; updatedAt = [long]$ms; source = "keyring" } | ConvertTo-Json -Compress',
    '}'
  ].join('\n');

  let keyringAccountCache = { loggedIn: false, email: '', authMethod: '', updatedAt: 0, source: 'keyring' };
  let keyringCheckedAt = 0;
  let keyringRefreshing = false;

  function refreshKeyringAccountAsync() {
    if (process.platform !== 'win32' || keyringRefreshing) return;
    keyringRefreshing = true;
    const encoded = Buffer.from(KEYRING_PS_SCRIPT, 'utf16le').toString('base64');
    const psExe = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    execFile(psExe, ['-NoProfile', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
      keyringRefreshing = false;
      keyringCheckedAt = Date.now();
      if (err) {
        log(`[Antigravity CLI] 读取系统凭据账号信息失败: ${String(stderr || err.message || '').trim().slice(0, 160)}`);
        return;
      }
      const line = String(stdout || '').trim();
      if (!line) {
        keyringAccountCache = { loggedIn: false, email: '', authMethod: '', updatedAt: 0, source: 'keyring' };
        return;
      }
      try {
        const parsed = JSON.parse(line);
        keyringAccountCache = {
          loggedIn: parsed.loggedIn === true,
          email: String(parsed.email || '').trim(),
          authMethod: String(parsed.authMethod || 'oauth').trim(),
          updatedAt: Number(parsed.updatedAt || 0),
          source: 'keyring'
        };
      } catch {}
    });
  }

  refreshKeyringAccountAsync();

  function readCliAuthAccount() {
    const tokenPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    try {
      if (fs.existsSync(tokenPath)) {
        const stat = fs.statSync(tokenPath);
        const raw = fs.readFileSync(tokenPath, 'utf8');
        return {
          ...parseCliAuthTokenPayload(raw),
          updatedAt: Math.round(stat.mtimeMs || 0),
          source: 'file'
        };
      }
    } catch {}
    if (Date.now() - keyringCheckedAt > 30000) {
      refreshKeyringAccountAsync();
    }
    return keyringAccountCache;
  }

  function getSummary({ date, hours } = {}) {
    const now = nowFn();
    const cooldownLeftMs = Math.max(0, Number(state.runtime.cooldownUntil || 0) - now);
    const activeInfo = resolveActiveModel(now);
    const cliExists = Boolean(config.cliPath && fs.existsSync(config.cliPath));
    const effectiveWsDir = resolveSandboxWorkspaceDir();
    const wsExists = Boolean(effectiveWsDir && fs.existsSync(effectiveWsDir));
    const activeTurns = [...runningTurns.values()];
    const effectiveIdleMin = resolveEffectivePersistentIdleMinutes(config, now);
    const daytimeActive = isInPersistentDaytimeWindow(config, now);
    const nextBoundaryAt = nextPersistentScheduleBoundaryMs(config, now);
    return {
      config,
      osUser: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
      account: readCliAuthAccount(),
      ready: config.enabled && (config.lazyModeEnabled || (cliExists && wsExists)),
      lazyModeEnabled: config.lazyModeEnabled,
      cliExists,
      wsExists,
      effectiveWorkspaceDir: effectiveWsDir,
      runningTurn: activeTurns[0] || null,
      runningTurns: activeTurns,
      persistentSchedule: {
        enabled: Boolean(config.persistentEnabled),
        daytimeActive,
        effectiveIdleMinutes: effectiveIdleMin,
        daytimeEnabled: Boolean(config.persistentDaytimeEnabled),
        daytimeStartHour: config.persistentDaytimeStartHour,
        daytimeEndHour: config.persistentDaytimeEndHour,
        daytimeIdleMinutes: config.persistentDaytimeIdleMinutes,
        nightIdleMinutes: config.persistentIdleMinutes,
        maxSlots: config.persistentMaxSlots,
        nextBoundaryAt
      },
      daemons: [...persistentDaemons.values()]
        .filter((s) => !s.dead)
        .map((s) => {
          const lastUsed = Number(s.lastUsedAt || 0);
          const expiresAt = lastUsed > 0 ? (lastUsed + effectiveIdleMin * 60000) : 0;
          const idleLeftSec = expiresAt > 0 ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : 0;
          return {
            key: s.key,
            pid: s.child?.pid || 0,
            turnsServed: s.turnsServed,
            busy: Boolean(s.activeTurn),
            lastUsedAt: lastUsed,
            expiresAt,
            idleLeftSec
          };
        }),
      runtime: {
        ...state.runtime,
        inCooldown: cooldownLeftMs > 0,
        cooldownLeftSec: Math.ceil(cooldownLeftMs / 1000),
        usingInternalFallback: activeInfo.usingFallback && cooldownLeftMs <= 0,
        activeModel: activeInfo.model,
        activeEffort: activeInfo.effort,
        primaryCooldownLeftSec: activeInfo.primaryCooldownLeftSec
      },
      conversations: Object.entries(state.conversations).map(([key, v]) => ({
        key,
        conversationId: v.conversationId || '',
        turns: Number(v.turns || 0),
        lastInputTokens: Number(v.lastInputTokens || 0),
        lastContextTokens: Number(v.lastContextTokens || 0),
        lastUsedAt: Number(v.lastUsedAt || 0),
        lastRotatedAt: Number(v.lastRotatedAt || 0),
        lastRotateReason: v.lastRotateReason || ''
      })),
      usage: computeUsageStats({ date, hours })
    };
  }

  async function promptWorker(promptText, { timeoutMs = 120000, label = 'worker', model = '' } = {}) {
    const wsDir = resolveSandboxWorkspaceDir();
    if (!config.enabled || !config.cliPath || !fs.existsSync(config.cliPath) || !fs.existsSync(wsDir)) {
      return null;
    }
    if (nowFn() < Number(state.runtime.workerCooldownUntil || 0)) {
      return null;
    }
    const cleanModel = String(model || '').trim();
    const useOverride = cleanModel && cleanModel !== config.model ? cleanModel : '';
    const wKey = useOverride ? `internal:worker:${useOverride}` : 'internal:worker';
    const cur = getConversationEntry(wKey);
    if (cur && Number(cur.turns || 0) >= 24) {
      clearConversation(wKey, 'worker-rotate');
    }
    const res = await runTurn({ key: wKey, promptText: String(promptText ?? ''), timeoutOverrideMs: timeoutMs, modelOverride: useOverride });
    if (!res?.ok) {
      log(`⚠️ [${label}] Antigravity 后台工作回合未成功: ${res?.error || 'unknown'}`);
      return null;
    }
    return String(res.response || '');
  }

  let modelsCache = null;
  let modelsInFlight = null;

  async function listModels({ force = false, cacheTtlMs = 5 * 60 * 1000, minForceCooldownMs = 5000 } = {}) {
    const now = nowFn();
    const cacheKey = `${config.cliPath || ''}|${config.proxyUrl || ''}`;
    if (modelsCache && modelsCache.ok && modelsCache.cacheKey === cacheKey) {
      const age = now - modelsCache.fetchedAt;
      if ((!force && age < cacheTtlMs) || (force && age < minForceCooldownMs)) {
        return { ok: true, models: modelsCache.models, cached: true, fetchedAt: modelsCache.fetchedAt };
      }
    }
    const bin = String(config.cliPath || '').trim();
    if (!bin || !fs.existsSync(bin)) {
      return {
        ok: false,
        models: modelsCache?.cacheKey === cacheKey ? modelsCache.models : [],
        cached: false,
        stale: false,
        fetchedAt: 0,
        error: '未找到 agy.exe 可执行文件'
      };
    }
    if (execFileImpl === execFile && !/^agy(?:\.exe)?$/i.test(path.basename(bin))) {
      return { ok: false, models: [], cached: false, stale: false, fetchedAt: 0, error: 'cliPath 文件名必须为 agy 或 agy.exe' };
    }
    if (modelsInFlight && modelsInFlight.cacheKey === cacheKey) {
      return modelsInFlight.promise;
    }
    const env = { ...process.env };
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    if (config.proxyUrl) {
      env.HTTP_PROXY = config.proxyUrl;
      env.HTTPS_PROXY = config.proxyUrl;
      env.ALL_PROXY = config.proxyUrl;
      env.http_proxy = config.proxyUrl;
      env.https_proxy = config.proxyUrl;
      env.all_proxy = config.proxyUrl;
    }
    const runPromise = new Promise((resolve) => {
      execFileImpl(bin, ['models'], { windowsHide: true, timeout: 15000, env }, (err, stdout, stderr) => {
        const parsed = parseCliModelsOutput(stdout);
        if (err || !parsed.length) {
          const errMsg = String(err?.message || stderr || 'agy.exe models 未返回可用模型').trim().slice(0, 240);
          const fallbackModels = modelsCache?.cacheKey === cacheKey ? modelsCache.models : [];
          resolve({
            ok: false,
            models: fallbackModels,
            cached: false,
            stale: fallbackModels.length > 0,
            fetchedAt: modelsCache?.cacheKey === cacheKey ? modelsCache.fetchedAt : 0,
            error: errMsg
          });
          return;
        }
        const fetchedAt = nowFn();
        modelsCache = { ok: true, models: parsed, fetchedAt, cacheKey };
        resolve({ ok: true, models: parsed, cached: false, fetchedAt });
      });
    });
    modelsInFlight = { cacheKey, promise: runPromise };
    try {
      return await runPromise;
    } finally {
      if (modelsInFlight?.promise === runPromise) modelsInFlight = null;
    }
  }

  let quotaCache = null;
  let quotaInFlight = null;

  async function probeQuota({ force = false, cacheTtlMs = 45000 } = {}) {
    const now = Date.now();
    if (!force && quotaCache && quotaCache.ok && (now - quotaCache.fetchedAt) < cacheTtlMs) {
      return {
        ...quotaCache,
        cached: true,
        osUser: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
        localUsage: computeUsageStats()
      };
    }
    if (quotaInFlight) return quotaInFlight;
    quotaInFlight = (async () => {
      const osUser = (() => { try { return os.userInfo().username; } catch { return ''; } })();
      const summaryAccount = readCliAuthAccount();
      const res = await probeAntigravityQuota({
        cliPath: config.cliPath,
        workspaceDir: config.workspaceDir,
        proxyUrl: config.proxyUrl,
        log
      });
      const enriched = {
        ...res,
        cached: false,
        osUser,
        email: res.email || summaryAccount?.email || '',
        localUsage: computeUsageStats()
      };
      if (enriched.ok) {
        quotaCache = enriched;
      }
      return enriched;
    })();
    try {
      return await quotaInFlight;
    } finally {
      quotaInFlight = null;
    }
  }

  async function maybeCheckLowQuotaAlert({
    thresholdPct = 10,
    checkIntervalMs = 2 * 3600 * 1000,
    alertCooldownMs = 4 * 3600 * 1000
  } = {}) {
    if (!config.enabled || !config.cliPath || !fs.existsSync(config.cliPath)) return '';
    const now = Date.now();
    const hasFreshCache = Boolean(quotaCache && quotaCache.ok && (now - quotaCache.fetchedAt) < 300000);
    if (!hasFreshCache && (now - Number(state.runtime.lastLowQuotaCheckAt || 0)) < checkIntervalMs) {
      return '';
    }
    state.runtime.lastLowQuotaCheckAt = now;
    saveState();

    const res = await probeQuota({ force: false, cacheTtlMs: 300000 });
    if (!res?.ok) return '';

    const { hits, recoveredKeys } = evaluateLowQuota(res, { model: config.model, thresholdPct });
    const alertedMap = state.runtime.lowQuotaAlertedAt || {};
    let changed = false;
    for (const rk of recoveredKeys) {
      if (alertedMap[rk]) {
        delete alertedMap[rk];
        changed = true;
      }
    }

    const freshHits = [];
    for (const h of hits) {
      const prevAt = Number(alertedMap[h.bucketKey] || 0);
      if (!prevAt || (now - prevAt) >= alertCooldownMs) {
        freshHits.push(h);
        alertedMap[h.bucketKey] = now;
        changed = true;
      }
    }
    state.runtime.lowQuotaAlertedAt = alertedMap;
    if (changed) saveState();
    if (!freshHits.length) return '';

    const hitLines = freshHits.map((h) =>
      `• ${h.groupTitle} · ${h.windowLabel}：仅剩 ${Number(h.remainingPct).toFixed(1)}%（${h.statusText}）`
    );
    return [
      '⚠️【Antigravity 账号额度低水位预警】',
      `• 当前账号：${res.email || '未知邮箱'}（${res.osUser || '-'}）`,
      ...hitLines,
      '• 提示：客户端点「查额度」或私聊发 /额度 可查看完整明细；若彻底耗尽将自动回落备用通道。'
    ].join('\n');
  }

  return {
    updateConfig,
    isKeyEnabled,
    shouldUseForKey,
    isOwnerPcControlKey,
    getConversationEntry,
    getConversationId,
    clearConversation,
    rotateAll,
    noteImagesViewed,
    maybeRotateBeforeTurn,
    maybeRotateAfterTurn,
    markFallback,
    maybeBuildOwnerAlert,
    runTurn,
    promptWorker,
    getSummary,
    readUsageDeltaRows,
    listModels,
    probeQuota,
    probeProxy: (url = '') => scanAndProbeProxy(url),
    formatQuotaReport: formatQuotaReportText,
    maybeCheckLowQuotaAlert,
    recycleDaemon,
    recycleAllDaemons,
    shutdownDaemons
  };
}

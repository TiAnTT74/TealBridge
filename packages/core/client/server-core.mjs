// TealBridge（青桥）客户端 · 本地控制服务（2026-11-06）
//
// 它是什么：一个独立的、只在本机跑的极小服务（127.0.0.1:3199），给桌面窗口用。
// 它**不依赖桥接**——桥接挂了它照样能开，这正是"客户端里能启动 TealBridge 桥接"的前提。
//
// 设计取舍（为什么不嵌 Electron / 不引依赖）：
//   · 窗口用 Edge 的"应用模式"（--app），不打包浏览器，体积 0；
//   · 服务用 node 内置模块，零第三方依赖；
//   · 启停一律复用项目里已有的脚本（start.bat / start-tts.bat / stop-all.ps1…），
//     不复制命令，避免"两套启动逻辑各说各话"。
//
// 安全：只绑 127.0.0.1；写操作只收 JSON，并校验来源是本机页面。

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { resolveDataDir, setCodeRoot } from '../bridge/src/runtime-paths.js';
import {
  checkPluginUpdate,
  getLocalVersionInfo,
  performOnlineUpdate,
  finalizeDeferredBackupCleanup,
} from '../bridge/src/self-updater.js';
import { getDpapiConfigStatus } from '../bridge/src/ops/dpapi-secrets.js';
import { verifyModuleImportGraph } from '../bridge/src/ops/upgrade-manifest.js';
import { createClientSecurity, hardenTokenFileWin32, sanitizeBridgeProxyPath } from './client-http-guard.mjs';
import { stopBridgeWithIsolation, checkAndClearHoldBeforeStart } from './bridge-control.mjs';

export function startClientServer({ edition = 'agy', hereDir, createDiagnostics } = {}) {
const isDsh = edition === 'dsh';
const HERE = path.resolve(hereDir);
const ROOT_DIR = path.resolve(HERE, '..');
const DOCS_ROOT = path.resolve(ROOT_DIR, 'docs');
const BRIDGE = path.resolve(ROOT_DIR, 'bridge');
const CORE_CLIENT_DIR = path.resolve(ROOT_DIR, '..', 'packages', 'core', 'client');
const CORE_BRIDGE_DIR = path.resolve(ROOT_DIR, '..', 'packages', 'core', 'bridge');
const CORE_BRIDGE_PUBLIC_DIR = path.resolve(CORE_BRIDGE_DIR, 'public');
setCodeRoot(BRIDGE);
const DATA_DIR = resolveDataDir();
const PENDING_CLIENT_UPDATE_FILE = path.join(DATA_DIR, 'state', 'pending-client-update.json');
const GAME_DIR = '';
const PORT = Number(process.env.TQ_CLIENT_PORT || 3199);
const clientSec = createClientSecurity({ port: PORT, tokenFile: path.join(HERE, 'logs', '.client-token') });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveSnowlumaDir() {
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  const sl = cfg.snowluma || {};
  if (sl.homeDir && fs.existsSync(sl.homeDir)) return String(sl.homeDir);
  if (sl.launcherPath) {
    const dir = path.dirname(String(sl.launcherPath));
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(ROOT_DIR, 'snowluma');
}

function isVectorEnabled() {
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  return cfg?.mind?.vectorEnabled === true;
}

function readOneBotMode() {
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  return String(cfg?.onebot?.mode || 'ws-reverse');
}

// ── 服务清单（精简版：TealBridge 主进程 + OneBot + 可选 Ollama） ────────────────
function resolveOllamaStartScript() {
  const editionBat = path.join(BRIDGE, 'scripts', 'start-ollama.bat');
  if (fs.existsSync(editionBat)) return { bat: editionBat, cwd: path.dirname(editionBat) };
  const coreBat = path.join(CORE_BRIDGE_DIR, 'scripts', 'start-ollama.bat');
  return { bat: coreBat, cwd: path.dirname(coreBat) };
}

function getServicesList() {
  const slDir = resolveSnowlumaDir();
  const slBat = fs.existsSync(path.join(slDir, 'start-snowluma.bat'))
    ? path.join(slDir, 'start-snowluma.bat')
    : path.join(slDir, 'launcher.bat');
  const bridgePort = readBridgeConsolePort();
  const list = [
    { id: 'bridge', name: 'TealBridge 主进程', port: bridgePort, kind: 'bridge', desc: 'QQ 桥接 + 控制台' },
    ...(isDsh ? [{ id: 'dsh', name: 'DSH 中枢', port: 3080, kind: 'dsh', desc: 'DeepSeek Harness 推理中枢（关掉会断掉当前对话）', kill: ['DSH'] }] : []),
    { id: 'snowluma', name: 'SnowLuma 网关', port: 3001, extra: [3000], desc: 'QQ 消息的进出口（自备）',
      start: { bat: slBat, cwd: slDir }, kill: ['SnowLuma\\index.mjs', 'SnowLuma/index.mjs', 'snowluma\\index.mjs'] }
  ];
  if (isVectorEnabled()) {
    const ollamaStart = resolveOllamaStartScript();
    list.push({ id: 'ollama', name: '向量嵌入', port: 11434, desc: 'bge-m3 语义记忆',
      start: ollamaStart, kill: ['ollama.exe'] });
  }
  return list;
}

// ── 小工具 ────────────────────────────────────────────────────────────────
function probe(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => finish(true));
    try { sock.connect(port, '127.0.0.1'); } catch { finish(false); }
  });
}

// PowerShell 调用：统一 UTF-8，超时保护，失败返回空串而不是抛
function ps(script, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`], { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', () => { clearTimeout(timer); resolve({ out, err }); });
    child.on('error', () => { clearTimeout(timer); resolve({ out: '', err: 'powershell not found' }); });
  });
}

// 脱离当前进程树拉起一个命令（关掉客户端不会连带杀掉它起的服务）
// id 用来分文件存输出：以前 stdio 全丢，服务自己起不来时一点痕迹都没有
// （2026-11-07 生图点「启动」后无声无息没了，就是这么查不出来）。
const SERVICE_LOG_DIR = path.join(DATA_DIR, 'logs', 'services');
try { fs.mkdirSync(SERVICE_LOG_DIR, { recursive: true }); } catch {}
// 日志轮转（2026-11-09 体检加）：单文件超过 5MB 就挪成 .old（只留一代），
// 否则只追加不轮转，snowluma.log 两天就涨到 2MB 且永远不缩。
// 轮到正被打开的文件会失败（Windows 不给改名），那就下个服务再试，不影响写入。
const SERVICE_LOG_MAX = 5 * 1024 * 1024;
function rotateServiceLog(id) {
  try {
    const file = path.join(SERVICE_LOG_DIR, `${id}.log`);
    const st = fs.statSync(file);
    if (st.size < SERVICE_LOG_MAX) return;
    try { fs.unlinkSync(`${file}.old`); } catch {}
    fs.renameSync(file, `${file}.old`);
  } catch { }
}
const svcLogFds = new Map();
function serviceLogFd(id) {
  if (!id) return 'ignore';
  if (svcLogFds.has(id)) return svcLogFds.get(id);
  try {
    rotateServiceLog(id);
    const fd = fs.openSync(path.join(SERVICE_LOG_DIR, `${id}.log`), 'a');
    svcLogFds.set(id, fd);
    return fd;
  } catch { return 'ignore'; }
}

function spawnDetached(command, cwd, id) {
  // 隐藏窗口的三个前提（2026-11-06 第二次修，第一次的写法还会漏）：
  //   · 不要 detached: true —— Node 在 Windows 上把它翻成 DETACHED_PROCESS，
  //     而 windowsHide 用的 CREATE_NO_WINDOW 与它冲突、会被系统直接忽略，
  //     新进程于是又拿到一个可见控制台（Win11 默认终端是「Windows 终端」，
  //     表现就是一个带 cmd/node 标签页的终端窗口弹出来，还关不掉）；
  //   · 不要用 `start` —— `start /b` 想复用父进程的控制台，父进程没有控制台时
  //     它会自己再分一个（照样弹终端）；`start /min` 更是把窗口留着不关。
  //   · 直接 `cmd /c <命令>` + windowsHide: 整个 bat 跑在一个不可见的控制台里，
  //     客户端退出后服务照常活着（Windows 不会因为父进程退出就杀子进程）。
  const fd = serviceLogFd(id);
  if (fd !== 'ignore') {
    try { fs.writeSync(fd, `\n===== ${new Date().toISOString()} 启动 ${id}：${command} =====\n`); } catch {}
  }
  const child = spawn('cmd.exe', ['/c', command], {
    cwd, stdio: ['ignore', fd, fd], windowsHide: true
  });
  child.unref();
  return child.pid;
}

let procCache = { at: 0, rows: [] };
async function processes() {
  if (Date.now() - procCache.at < 1500) return procCache.rows;
  const { out } = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','python.exe','pythonw.exe','ollama.exe','cmd.exe','msedge.exe','mGBA.exe','WeFlow.exe') -or $_.Name -like '*DSH*' -or $_.Name -like 'DeepSeek Harness*' } | ` +
    `Select-Object ProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress`
  );
  let rows = [];
  try {
    const parsed = JSON.parse(out.trim() || '[]');
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch { rows = []; }
  procCache = { at: Date.now(), rows };
  return rows;
}

function findPids(rows, needles) {
  const list = [];
  for (const r of rows) {
    const cmd = String(r.CommandLine || '');
    const name = String(r.Name || '');
    if (!needles.some((n) => cmd.toLowerCase().includes(String(n).toLowerCase()) || name.toLowerCase().includes(String(n).toLowerCase()))) continue;
    list.push(Number(r.ProcessId));
  }
  return list;
}

async function killPids(pids, why) {
  const uniq = [...new Set(pids)].filter((p) => Number.isFinite(p) && p > 0 && p !== process.pid);
  if (!uniq.length) return 0;
  await ps(uniq.map((p) => `Stop-Process -Id ${p} -Force -ErrorAction SilentlyContinue`).join('; '));
  return uniq.length;
}

function pidsFor(svc, rows) {
  // 兼容旧版「DSH NEXT.exe」与官方版「DeepSeek Harness.exe」；不按命令行匹配防止误杀托管子进程
  if (svc.kind === 'dsh') return rows.filter((r) => {
    const n = String(r.Name || '').toLowerCase();
    return n.startsWith('dsh') || n.startsWith('deepseek harness');
  }).map((r) => Number(r.ProcessId));
  if (svc.kind === 'bridge') return rows.filter((r) => String(r.Name) === 'node.exe' && String(r.CommandLine || '').includes('src/bridge.js')).map((r) => Number(r.ProcessId));
  // SnowLuma 可能由 `node ./index.mjs` 相对路径起，额外按目录内 node.exe + index.mjs 兜底识别
  if (svc.id === 'snowluma') {
    const slLower = resolveSnowlumaDir().toLowerCase();
    const matched = rows.filter((r) => {
      if (String(r.Name || '').toLowerCase() !== 'node.exe') return false;
      const cmd = String(r.CommandLine || '').toLowerCase();
      const exe = String(r.ExecutablePath || '').toLowerCase();
      return (cmd.includes('index.mjs') && (cmd.includes('snowluma') || cmd.includes(slLower) || exe.startsWith(slLower)))
        || (svc.kill || []).some((n) => cmd.includes(String(n).toLowerCase()));
    }).map((r) => Number(r.ProcessId));
    return [...new Set(matched)];
  }
  // 桌宠是 pythonw -m pet，没有端口也没有专有进程名 —— 只能靠命令行特征认
  if (svc.kind === 'pet') return rows.filter((r) => /^python(w)?\.exe$/i.test(String(r.Name || ''))
    && /-m\s+pet(\s|$)/.test(String(r.CommandLine || ''))).map((r) => Number(r.ProcessId));
  // 游戏机是带窗口的模拟器，只用来显示"开没开"，不参与停止
  if (svc.kind === 'game') return rows.filter((r) => /mgba/i.test(String(r.Name || ''))).map((r) => Number(r.ProcessId));
  return findPids(rows, svc.kill || []);
}

function resolveSnowlumaWebUiPort() {
  const slDir = resolveSnowlumaDir();
  const rt = readJsonSafe(path.join(slDir, 'config', 'runtime.json')) || {};
  const port = Number(rt.webuiPort || 5099);
  return (Number.isInteger(port) && port > 0 && port < 65536) ? port : 5099;
}

async function isSnowlumaDaemonUp(svc) {
  const webUiPort = resolveSnowlumaWebUiPort();
  if (svc?.port && await probe(svc.port)) return { up: true, onebotUp: true, webUiPort };
  if (await probe(webUiPort)) return { up: true, onebotUp: false, webUiPort };
  procCache.at = 0;
  const rows = await processes();
  if (svc && pidsFor(svc, rows).length > 0) return { up: true, onebotUp: false, webUiPort };
  return { up: false, onebotUp: false, webUiPort };
}

// ── 桥接启停（含"守护窗口会重拉"与"独立本地账户计划任务 \TealBridge-Bridge"）────────
const BRIDGE_BOT_TASK = 'TealBridge-Bridge';
const WORKER_PS1 = fs.existsSync(path.join(HERE, 'bot-isolation-worker.ps1'))
  ? path.join(HERE, 'bot-isolation-worker.ps1')
  : path.join(CORE_CLIENT_DIR, 'bot-isolation-worker.ps1');
let isolationCache = { at: 0, data: null };

function runSchtasks(args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile('schtasks.exe', args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || ''), err: String(stderr || err?.message || '') });
    });
  });
}

async function getIsolationStatus({ force = false, chatBrain = null } = {}) {
  const now = Date.now();
  if (!force && isolationCache.data && (now - isolationCache.at) < 15000) {
    return chatBrain ? { ...isolationCache.data, bridgeOsUser: chatBrain.osUser || '', accountEmail: chatBrain.accountEmail || '', loggedIn: Boolean(chatBrain.loggedIn) } : isolationCache.data;
  }
  let currentOsUser = '';
  try { currentOsUser = os.userInfo().username || ''; } catch {}
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  const cliCfg = cfg.antigravityCli && typeof cfg.antigravityCli === 'object' ? cfg.antigravityCli : {};
  let taskExists = false;
  let taskUser = '';
  let taskRunning = false;
  let legacyTaskName = '';
  let legacyTaskUser = '';
  let legacyTaskRunning = false;
  const { out } = await ps(
    `$t = Get-ScheduledTask -TaskName '${BRIDGE_BOT_TASK}' -ErrorAction SilentlyContinue; `
    + `$leg = $null; foreach ($ln in @('TianQing-Bridge','Hakimi-Bridge')) { `
    + `if ($ln -eq '${BRIDGE_BOT_TASK}') { continue }; `
    + `$lt = Get-ScheduledTask -TaskName $ln -ErrorAction SilentlyContinue; `
    + `if ($lt) { $lu = [string]$lt.Principal.UserId; `
    + `if ($lu -match '^S-1-5-') { try { $lu = (New-Object System.Security.Principal.SecurityIdentifier($lu)).Translate([System.Security.Principal.NTAccount]).Value } catch {} }; `
    + `$leg = @{ name = $ln; state = [string]$lt.State; user = $lu }; break } }; `
    + `if ($t) { $u = [string]$t.Principal.UserId; `
    + `if ($u -match '^S-1-5-') { try { $u = (New-Object System.Security.Principal.SecurityIdentifier($u)).Translate([System.Security.Principal.NTAccount]).Value } catch {} }; `
    + `@{ exists = $true; state = [string]$t.State; user = $u; legacy = $leg } | ConvertTo-Json -Compress -Depth 3 } `
    + `else { @{ exists = $false; legacy = $leg } | ConvertTo-Json -Compress -Depth 3 }`,
    6000
  );
  try {
    const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).pop() || '{}');
    taskExists = parsed.exists === true;
    taskUser = String(parsed.user || '').trim().split('\\').pop();
    taskRunning = /running/i.test(String(parsed.state || ''));
    if (parsed.legacy && parsed.legacy.name) {
      legacyTaskName = String(parsed.legacy.name || '').trim();
      legacyTaskUser = String(parsed.legacy.user || '').trim().split('\\').pop();
      legacyTaskRunning = /running/i.test(String(parsed.legacy.state || ''));
    }
  } catch {}
  const base = {
    currentOsUser,
    taskName: BRIDGE_BOT_TASK,
    taskExists,
    taskUser,
    taskRunning,
    legacyTaskName,
    legacyTaskUser,
    legacyTaskRunning,
    proxyUrl: String(cliCfg.proxyUrl || '').trim(),
    cliPath: String(cliCfg.cliPath || '').trim(),
    workerExists: fs.existsSync(WORKER_PS1)
  };
  isolationCache = { at: now, data: base };
  return {
    ...base,
    bridgeOsUser: chatBrain?.osUser || '',
    accountEmail: chatBrain?.accountEmail || '',
    loggedIn: Boolean(chatBrain?.loggedIn)
  };
}

async function launchIsolationWizard({ action = 'setup', botUser = 'TealBridgeBot', proxyUrl = '' } = {}) {
  if (!fs.existsSync(WORKER_PS1)) throw new Error('找不到隔离向导脚本：' + WORKER_PS1);
  const act = action === 'switchback' ? 'SwitchBack' : 'Setup';
  const cleanUser = String(botUser || 'TealBridgeBot').trim();
  if (act === 'Setup' && !/^[A-Za-z0-9_-]{1,20}$/.test(cleanUser)) {
    throw new Error('用户名仅支持 1~20 位英文字母、数字、- 或 _');
  }
  const cleanProxy = String(proxyUrl || '').trim();
  if (cleanProxy && !/^https?:\/\/[A-Za-z0-9.:_-]+$/.test(cleanProxy)) {
    throw new Error('代理地址格式无效，例如 http://127.0.0.1:7890');
  }
  let ownerUser = '';
  try { ownerUser = os.userInfo().username || ''; } catch {}
  if (act === 'Setup' && ownerUser && cleanUser.toLowerCase() === ownerUser.toLowerCase()) {
    throw new Error(`隔离用户名不能与当前桌面账户（${ownerUser}）相同`);
  }

  const argsPayload = {
    Action: act,
    TaskName: BRIDGE_BOT_TASK,
    DataDir: DATA_DIR,
    BridgeDir: BRIDGE,
    ...(isDsh ? { SkipAgyLogin: true } : {}),
    ...(act === 'Setup' ? {
      BotUser: cleanUser,
      ...(ownerUser ? { OwnerUser: ownerUser } : {}),
      ...(cleanProxy ? { ProxyUrl: cleanProxy } : {}),
    } : {}),
  };
  const argsFile = path.join(SERVICE_LOG_DIR, `iso-args-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(argsFile, `${JSON.stringify(argsPayload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  hardenTokenFileWin32(argsFile);
  const quotePs = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const innerCmd = `-STA -NoProfile -ExecutionPolicy Bypass -File "${WORKER_PS1.replace(/"/g, '\\"')}" -ArgsFile "${argsFile.replace(/"/g, '\\"')}"`;
  const launchScript = `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Normal -PassThru -ArgumentList ${quotePs(innerCmd)}; Write-Output $p.Id`;
  let r;
  try {
    r = await ps(launchScript, 30000);
  } finally {
    // 若用户取消 UAC 或拉起失败，确保参数文件清理；若成功拉起且 worker 已启动，保留极短时间或由 worker 删除
    if (r?.err && !String(r?.out || '').trim()) {
      try { fs.rmSync(argsFile, { force: true }); } catch {}
    }
  }
  isolationCache.at = 0;
  if (r.err && !String(r.out || '').trim()) {
    throw new Error(r.err.includes('canceled') || r.err.includes('取消') ? '已取消管理员授权（UAC）' : r.err.trim());
  }
  return { ok: true, action: act, botUser: cleanUser };
}

function readBridgeConsolePort() {
  try {
    const cfgPath = fs.existsSync(path.join(DATA_DIR, 'config.json'))
      ? path.join(DATA_DIR, 'config.json')
      : path.join(BRIDGE, 'config.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const p = Number(raw?.consolePort);
    if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  } catch {}
  return 3100;
}

function readBridgeConsoleTokenSafe() {
  for (const p of [path.join(DATA_DIR, 'state', 'console-token'), path.join(BRIDGE, 'state', 'console-token')]) {
    try { if (fs.existsSync(p)) { const t = fs.readFileSync(p, 'utf8').trim(); if (t) return t; } } catch {}
  }
  return '';
}

async function stopBridge() {
  const bridgePort = readBridgeConsolePort();
  try {
    return await stopBridgeWithIsolation({
      primaryTask: BRIDGE_BOT_TASK,
      port: bridgePort,
      bridgeDir: BRIDGE,
      lockFile: path.join(DATA_DIR, 'state', 'bridge.lock'),
      consoleToken: readBridgeConsoleTokenSafe(),
      fetchBridgeJson,
      runSchtasks,
      processes,
      killPids,
      probePort: probe,
      sleep,
      getIsolationStatus,
      unlinkSync: fs.unlinkSync,
    });
  } finally {
    procCache.at = 0;
    isolationCache.at = 0;
  }
}

async function startBridge() {
  const bridgePort = readBridgeConsolePort();
  if (await probe(bridgePort)) return { already: true };
  checkAndClearHoldBeforeStart({ holdFile: path.join(DATA_DIR, 'state', '.watchdog-off') });
  const hasTask = (await runSchtasks(['/query', '/tn', BRIDGE_BOT_TASK])).ok;
  if (hasTask) {
    const r = await runSchtasks(['/run', '/tn', BRIDGE_BOT_TASK], 8000);
    if (!r.ok) throw new Error('启动隔离计划任务失败：' + (r.err || 'schtasks error'));
  } else {
    spawnDetached(path.join(BRIDGE, 'start.bat'), BRIDGE, 'bridge');
  }
  for (let i = 0; i < 60; i += 1) { await sleep(500); if (await probe(bridgePort)) { isolationCache.at = 0; return { up: true }; } }
  throw new Error(`桥接拉起来了但 ${bridgePort} 没响应：看 state\\bridge.log 有没有 EADDRINUSE`);
}

// ── 其它服务 ──────────────────────────────────────────────────────────────
async function startService(svc) {
  if (svc.id === 'snowluma') {
    const sl = await isSnowlumaDaemonUp(svc);
    if (sl.up) {
      if (sl.onebotUp) return;
      throw new Error(`SnowLuma 后台与 WebUI (${sl.webUiPort}) 已在线，正等待 QQ 登录或发消息激活 3001（请勿重复启动）`);
    }
    const slDir = resolveSnowlumaDir();
    const slBat = fs.existsSync(path.join(slDir, 'start-snowluma.bat'))
      ? path.join(slDir, 'start-snowluma.bat')
      : path.join(slDir, 'launcher.bat');
    if (!fs.existsSync(slBat)) throw new Error('找不到 SnowLuma 启动脚本：' + slBat);
    spawnDetached(slBat, slDir, svc.id);
    return;
  }
  if (svc.kind === 'dsh') {
    spawnDetached(path.join(HERE, 'start-dsh.cmd'), HERE, 'dsh');
    return;
  }
  if (svc.kind === 'bridge') return startBridge();
  if (svc.cmd) { spawnDetached(svc.cmd.line, svc.cmd.cwd, svc.id); return; }
  if (!svc.start || !fs.existsSync(svc.start.bat)) throw new Error('找不到启动脚本：' + (svc.start?.bat || ''));
  spawnDetached(svc.start.bat, svc.start.cwd, svc.id);
}

// ── 游戏机启动项（2026-11-07）─────────────────────────────────────────────
// 存在 settings.json 的 gameLaunchers 数组里，用户自己往里加：
//   [{ "name": "mGBA 0.10.5", "path": "D:\\...\\mGBA.exe", "args": "", "cwd": "" }]
// 点「启动」时如果有多项，客户端会弹出来让你选。
function gameLaunchers() {
  const s = readSettings();
  const list = Array.isArray(s.gameLaunchers) ? s.gameLaunchers : [];
  return list.filter((x) => x && typeof x.path === 'string' && x.path.trim());
}

async function launchGame(index) {
  const list = gameLaunchers();
  if (!list.length) {
    throw new Error('还没配启动项：点「配置」加一个');
  }
  const item = list[Number(index)] || list[0];
  if (!fs.existsSync(item.path)) throw new Error('找不到文件：' + item.path);
  // 直接启动 exe，**不要**套 `cmd /c "路径"`：
  //   ① cmd 会一直等着 GUI 程序退出，白留一个隐形的 cmd 进程挂在后台；
  //   ② Node 往 cmd 传参时会再转义一层引号，路径带引号时容易解析失败 ——
  //      表现就是"点了启动没反应"，而且 stdio 是 ignore，连错误都看不到（2026-11-07 踩过）。
  const rawArgs = String(item.args || '').trim();
  const argv = rawArgs ? (rawArgs.match(/"[^"]*"|\S+/g) || []).map((s) => s.replace(/^"|"$/g, '')) : [];
  const child = spawn(item.path, argv, {
    cwd: item.cwd || path.dirname(item.path),
    stdio: 'ignore',
    detached: true,         // 让它独立于客户端；GUI 程序不会因此弹控制台
    windowsHide: false
  });
  child.unref();
  return item;
}

async function stopService(svc) {
  const rows = await processes();
  if (svc.kind === 'bridge') return stopBridge();
  if (svc.kind === 'dsh') {
    await killPids(pidsFor(svc, rows), 'dsh');
    return;
  }
  if (svc.stopBat && fs.existsSync(svc.stopBat)) {
    spawnDetached(svc.stopBat, path.dirname(svc.stopBat), svc.id + '-stop');
  }
  const pids = findPids(rows, svc.kill || []);
  await killPids(pids, svc.id);
  if (svc.port) for (let i = 0; i < 20; i += 1) { if (!(await probe(svc.port))) break; await sleep(300); }
  procCache.at = 0;
}

// ── 启动即自动拉起 ──────────────────────────────────────────────────────
// 顺序有讲究：桥接最先（它决定回复与控制台入口），其次为可选网关与向量服务。
// 每一项都会先探端口：已经在跑的直接跳过，不会重复启动。
const HAS_LOCAL_SL = fs.existsSync(path.join(resolveSnowlumaDir(), 'launcher.bat')) || fs.existsSync(path.join(resolveSnowlumaDir(), 'start-snowluma.bat'));
const ORDER = [
  'bridge',
  ...((HAS_LOCAL_SL && readOneBotMode() !== 'ws-reverse') ? ['snowluma'] : []),
  ...(isVectorEnabled() ? ['ollama'] : []),
];
const WAIT_MS = { bridge: 60000, snowluma: 40000, ollama: 30000 };
const SETTINGS_FILE = path.join(HERE, 'settings.json');

const SETTINGS_EXAMPLE_FILE = path.join(CORE_CLIENT_DIR, 'settings.example.json');

function readSettings() {
  for (const f of [SETTINGS_FILE, SETTINGS_EXAMPLE_FILE]) {
    try {
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {}
  }
  return { autoStart: false };
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8'); } catch {}
  return next;
}

const autoStart = { enabled: readSettings().autoStart !== false, running: false, results: [], at: 0, total: ORDER.length };


async function runAutoStart() {
  if (!autoStart.enabled || autoStart.running) return;
  autoStart.running = true;
  autoStart.at = Date.now();
  autoStart.results = [];
  const curServices = getServicesList();
  for (const id of ORDER) {
    const svc = curServices.find((x) => x.id === id);
    if (!svc) continue;
    if (await probe(svc.port)) { autoStart.results.push({ id, state: '已经在跑' }); continue; }
    if (id === 'snowluma') {
      const sl = await isSnowlumaDaemonUp(svc);
      if (sl.up && !sl.onebotUp) {
        autoStart.results.push({ id, state: '后台已运行，待 QQ 登录/发消息激活' });
        continue;
      }
    }
    try { await startService(svc); } catch (e) {
      autoStart.results.push({ id, state: '启动失败：' + String(e && e.message || e) });
      continue;
    }
    const limit = WAIT_MS[id] || 40000;
    const t0 = Date.now();
    let up = false;
    while (Date.now() - t0 < limit) {
      await sleep(1000);
      if (await probe(svc.port)) { up = true; break; }
    }
    if (!up && id === 'snowluma') {
      const sl = await isSnowlumaDaemonUp(svc);
      if (sl.up) {
        autoStart.results.push({ id, state: '后台已运行，待 QQ 登录/发消息激活' });
        continue;
      }
    }
    autoStart.results.push({ id, state: up ? '已启动' : '超时没就绪' });
  }
  autoStart.running = false;
}

// ── 常驻看护（2026-11-06）──────────────────────────────────────────────────
// 为什么需要：DSH 重启会把它名下的服务（网关、语音、生图、嵌入）一起带走，而
// 「启动即拉起」只在客户端启动那一瞬间跑一次 —— 客户端一直开着时它根本不知情，
// 只能人工再点一遍。这里每 20 秒探一次端口，连续两轮都掉才动手：重启瞬间的抖动
// 不能当成掉线，否则会把正在起的东西反复打断。
// 用户手动点的「关闭」记进 suppressed，看护不碰它 —— 关掉省显存是用户的决定，不是故障。
const suppressed = new Set();
const downStreak = new Map();
const failCount = new Map();
const failUntil = new Map();
const WATCH_MS = 20000;
// 正在处理动作的服务：防止连点起两份（2026-11-07 生图双开就是没这个锁）
const acting = new Set();

/** 服务现在到底在不在跑（有端口探端口，没端口看进程）。 */
async function isServiceUp(svc) {
  if (svc.port) return probe(svc.port);
  procCache.at = 0;
  const rows = await processes();
  return pidsFor(svc, rows).length > 0;
}

/** 等它真的起来；起不来就返回 false，别让界面以为成功了。 */
async function waitForUp(svc, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await isServiceUp(svc)) return true;
    await sleep(600);
  }
  return false;
}

/** 等它真的关干净（端口不再监听）。 */
async function waitForDown(svc, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!(await isServiceUp(svc))) return true;
    await sleep(400);
  }
  return false;
}

// ── 桥接的「空闲省显存」标记 ──────────────────────────────────────────────
// 桥接（src/vram-idle.js）会把闲着的说话/唱歌引擎关掉省显存，并写这个文件。
// 读到就别去看护里把它们又拉回来——那是人家主动关的，不是掉线。
const SLEEP_FILE = path.join(DATA_DIR, 'state', 'vram-sleep.json');
function readSleepIds() {
  try {
    const obj = JSON.parse(fs.readFileSync(SLEEP_FILE, 'utf8'));
    const out = {};
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) if (v && typeof v === 'object') out[k] = true;
    }
    return out;
  } catch { return {}; }
}

/** 用户亲手点了「关闭/重启」：把桥接留的休眠标记清掉。
 *  不清的话，睡着的服务在界面上一直算「在线」，点关闭看起来毫无反应。 */
function clearSleepId(id) {
  try {
    const obj = JSON.parse(fs.readFileSync(SLEEP_FILE, 'utf8'));
    if (obj && typeof obj === 'object' && obj[id]) {
      delete obj[id];
      fs.writeFileSync(SLEEP_FILE, JSON.stringify(obj, null, 2));
    }
  } catch {}
}

const watchdogStats = { ticks: 0, lastTickAt: 0 }; // 看护到底有没有在跑，看这个
let snowlumaWaitLogAt = 0;

async function watchdogTick() {
  watchdogStats.ticks += 1;
  watchdogStats.lastTickAt = Date.now();
  if (!autoStart.enabled || autoStart.running) return;
  const sleepIds = readSleepIds();
  const curServices = getServicesList();
  for (const id of ORDER) {
    if (suppressed.has(id)) continue;
    if ((failUntil.get(id) || 0) > Date.now()) continue;
    const svc = curServices.find((x) => x.id === id);
    if (!svc || !svc.port) continue;
    if (await probe(svc.port)) { downStreak.delete(id); failCount.delete(id); continue; }
    if (sleepIds[id]) { downStreak.delete(id); failCount.delete(id); continue; }
    if (id === 'snowluma') {
      const sl = await isSnowlumaDaemonUp(svc);
      if (sl.up) {
        downStreak.delete(id);
        failCount.delete(id);
        failUntil.delete(id);
        if (Date.now() - snowlumaWaitLogAt > 300000) {
          snowlumaWaitLogAt = Date.now();
          console.log(`[看护] SnowLuma 进程/WebUI(${sl.webUiPort}) 已在线，正等待 QQ 登录或发消息激活 3001，跳过重复拉起`);
        }
        continue;
      }
    }
    const n = (downStreak.get(id) || 0) + 1;
    downStreak.set(id, n);
    if (n < 2) continue;
    downStreak.delete(id);
    console.log(`[看护] ${svc.name}(${svc.port}) 掉线，自动拉起`);
    try {
      await startService(svc);
      const limit = WAIT_MS[id] || 40000;
      const t0 = Date.now();
      let up = false;
      while (Date.now() - t0 < limit) { await sleep(1000); if (await probe(svc.port)) { up = true; break; } }
      if (!up && id === 'snowluma') {
        const slAfter = await isSnowlumaDaemonUp(svc);
        if (slAfter.up) {
          console.log(`[看护] SnowLuma 进程与 WebUI(${slAfter.webUiPort}) 已启动，等待 QQ 登录/发消息激活 3001`);
          failCount.delete(id);
          continue;
        }
      }
      if (!up) throw new Error('超时没就绪');
      console.log(`[看护] ${svc.name} 已恢复`);
      failCount.delete(id);
    } catch (e) {
      const errMsg = String(e?.message ?? e);
      const fails = (failCount.get(id) || 0) + 1;
      failCount.set(id, fails);
      console.log(`[看护] ${svc.name} 拉起失败（第 ${fails} 次）：${errMsg}`);
      if (fails >= 3 || errMsg.includes('找不到')) {
        failUntil.set(id, Date.now() + 300000);
        failCount.delete(id);
        console.log(`[看护] ${svc.name} 连续失败或缺少脚本，暂停 5 分钟再试`);
      }
    }
  }
}
setInterval(() => { watchdogTick().catch(() => {}); }, WATCH_MS);

// ── 状态 ──────────────────────────────────────────────────────────────────
function readJsonSafe(p) {
  try {
    let s = fs.readFileSync(p, 'utf8');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    return JSON.parse(s);
  } catch { return null; }
}

// 通用：向桥接实际控制台端口发起本地 GET JSON 请求（免密读取控制台态接口）
function fetchBridgeJson(reqPath, tok, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const bridgePort = readBridgeConsolePort();
      const req = http.get({
        host: '127.0.0.1',
        port: bridgePort,
        path: reqPath,
        headers: tok ? { 'x-console-token': tok } : {},
        timeout: timeoutMs
      }, (up) => {
        let raw = '';
        up.on('data', (c) => { raw += c; });
        up.on('end', () => {
          try {
            done(JSON.parse(raw || '{}'));
          } catch { done(null); }
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} done(null); });
      req.on('error', () => done(null));
    } catch { done(null); }
  });
}

// 汇总当前模型、控电脑与已接入 QQ 机器人名称/角色（单独展示）
function fetchBridgeStatus(tok) {
  return fetchBridgeJson('/api/status', tok, 800);
}

function fetchBridgeChatBrain(tok) {
  return fetchBridgeStatus(tok).then((j) => j?.chatBrain || null);
}

function readLocalRoleName() {
  const rs = readJsonSafe(path.join(DATA_DIR, 'state', 'current-role.json'));
  return String(rs?.role || '').trim();
}

let diagnosticsRunner = null;
function getDiagnostics() {
  if (!diagnosticsRunner) {
    diagnosticsRunner = createDiagnostics({
      hereDir: HERE,
      bridgeDir: BRIDGE,
      getServices: () => getServicesList(),
      probe,
      fetchBridgeJson,
      getIsolationStatus,
      readJsonSafe,
      appLabel: 'TealBridge'
    });
  }
  return diagnosticsRunner;
}

function formatDshProviderLabel(provider) {
  const p = String(provider || '').trim();
  const map = {
    workbuddy: 'WorkBuddy 国内版',
    'workbuddy-global': 'WorkBuddy 国际版',
    'deepseek-account': 'DeepSeek 官方账号',
    'opencode-go': 'OpenCode Go',
    'dsh-magpie-connect': 'Magpie 网关'
  };
  return map[p] || p || '默认渠道';
}

function resolveCurrentDshDesc(cfg) {
  const oai = cfg?.openaiCompat || {};
  const oaiActive = Boolean(oai.enabled && oai.apiKey && oai.privateEnabled !== false && oai.groupEnabled !== false);
  if (oaiActive) {
    return `DeepSeek Harness 推理中枢（当前主聊天走通用 API：${String(oai.model || 'deepseek-chat').trim()}）`;
  }
  const provLabel = formatDshProviderLabel(cfg?.dsh?.provider || 'workbuddy');
  return `DeepSeek Harness · ${provLabel}（关掉会断掉当前对话）`;
}

function buildDpapiStatusItem(cfg) {
  const st = getDpapiConfigStatus(cfg || {});
  if (!st.supported) {
    return { id: 'dpapi', label: '凭据加密', value: '仅 Windows 支持', tone: 'dim', detail: '当前系统不支持 Windows DPAPI 保险箱' };
  }
  if (st.dpapiEnabled) {
    if (st.plaintextCount > 0) {
      return {
        id: 'dpapi',
        label: '凭据加密',
        value: `DPAPI（${st.encryptedCount} 密文 / ${st.plaintextCount} 明文）`,
        tone: 'warn',
        detail: `已开启 Windows DPAPI，但仍有 ${st.plaintextCount} 项明文凭据待加密`,
      };
    }
    return {
      id: 'dpapi',
      label: '凭据加密',
      value: st.encryptedCount > 0 ? `DPAPI 已保护 (${st.encryptedCount}项)` : 'DPAPI 已启用',
      tone: 'ok',
      detail: 'Windows CurrentUser DPAPI 保险箱已启用，凭据密文绑定当前 Windows 账户',
    };
  }
  return {
    id: 'dpapi',
    label: '凭据加密',
    value: st.totalSensitiveFields > 0 ? `明文 (${st.totalSensitiveFields}项)` : '未启用',
    tone: 'dim',
    detail: '可在控制台「访问与安全」一键开启 Windows DPAPI 凭据加密',
  };
}

function readModuleModels({ chatBrain = null } = {}) {
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  const mind = cfg.mind || {};
  const dpapiItem = buildDpapiStatusItem(cfg);
  const embedItem = mind.vectorEnabled === true
    ? { id: 'embed', label: '向量嵌入', value: `Ollama · ${mind.embedModel || 'bge-m3'}`, tone: 'ok', detail: `${mind.ollamaHost || 'http://127.0.0.1:11434'} (${mind.embedModel || 'bge-m3'})` }
    : { id: 'embed', label: '向量嵌入', value: '已关闭 (BM25)', tone: 'dim', detail: '使用 SQLite 关键词 + BM25 检索（可选安装 Ollama 开启向量增强）' };

  if (isDsh) {
    const dsh = cfg.dsh || {};
    const dshProvider = String(dsh.provider || 'workbuddy').trim();
    const dshProviderLabel = formatDshProviderLabel(dshProvider);
    const dshModel = String(dsh.model || 'deepseek-v4.1-flash').trim();
    const dshEffort = String(dsh.reasoningEffort || '').trim();
    const dshFull = `${dshProvider}/${dshModel}${dshEffort ? ` (${dshEffort})` : ''}`;
    const cli = cfg.antigravityCli || {};
    const cliOn = cli.enabled === true;
    const cliModel = String(cli.model || 'deepseek-v4.1-flash').trim();
    const cliEffort = String(cli.effort || 'low').trim();
    const oai = cfg.openaiCompat || {};
    const oaiOn = Boolean(oai.enabled && oai.apiKey);
    const oaiModel = String(oai.model || 'deepseek-chat').trim();

    const chatSlot = (enabledKey, label) => {
      if (cliOn && cli[enabledKey] !== false) {
        return { id: enabledKey, label, value: cliModel, tone: 'ok', detail: `独立通道：${cliModel}（思考 ${cliEffort}）` };
      }
      if (oaiOn && oai[enabledKey] !== false) {
        return { id: enabledKey, label, value: oaiModel, tone: 'ok', detail: `通用 API 直连：${oai.baseUrl || 'https://api.deepseek.com/v1'} (${oaiModel})` };
      }
      return { id: enabledKey, label, value: dshModel, tone: 'ok', detail: `DSH 直连（${dshProviderLabel}）：${dshFull}` };
    };

    const dshAccountItem = oaiOn
      ? { id: 'dshBackend', label: '模型渠道', value: '通用 API 直连', tone: 'ok', detail: `通用 OpenAI 兼容接口（${oai.baseUrl || 'https://api.deepseek.com/v1'} · ${oaiModel}）；DSH 备用渠道：${dshProviderLabel} (${dshFull})` }
      : { id: 'dshBackend', label: '模型渠道', value: dshProviderLabel, tone: 'ok', detail: `DSH 端口 ${dsh.baseUrl || 'http://127.0.0.1:3080'} · 模型 ${dshFull} · 渠道 ${dshProviderLabel}` };

    return {
      badge: cliOn ? 'CLI 接管中' : (oaiOn ? '通用 API 直连' : '纯 DSH 模式'),
      badgeTone: 'ok',
      items: [
        dshAccountItem,
        chatSlot('privateEnabled', '私聊大脑'),
        chatSlot('groupEnabled', '群聊大脑'),
        { id: 'memoryMind', label: '记忆 / 心智', value: cliOn ? cliModel : (oaiOn ? oaiModel : dshModel), tone: 'ok', detail: cliOn ? `独立通道 (${cliModel})` : (oaiOn ? `通用 API 直连 (${oaiModel})` : `DSH 后台提炼与日记（${dshFull}）`) },
        dpapiItem,
        embedItem
      ]
    };
  }

  const cli = cfg.antigravityCli || {};
  const cliState = readJsonSafe(path.join(DATA_DIR, 'state', 'antigravity-cli-state.json')) || {};
  const cliOn = cli.enabled !== false;
  const cliModel = String(cli.model || 'gemini-4-hydrogen-low').trim();
  const cliEffort = String(cli.effort || 'low').trim();
  const cliFallbackModel = String(cli.fallbackModel || 'claude-sonnet-5-5-low').trim();
  const cliFallbackEnabled = cli.fallbackModelEnabled === true
    && Boolean(cliFallbackModel)
    && cliFallbackModel.toLowerCase() !== cliModel.toLowerCase();
  const cooldownUntil = Number(cliState?.runtime?.cooldownUntil || 0);
  const cooldownLeftSec = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
  const inCooldown = cooldownLeftSec > 0;
  const primaryCooldownUntil = Number(cliState?.runtime?.primaryCooldownUntil || 0);
  const primaryCooldownLeftSec = Math.max(0, Math.ceil((primaryCooldownUntil - Date.now()) / 1000));
  const inInternalFallback = !inCooldown && cliFallbackEnabled && primaryCooldownLeftSec > 0;
  const pcOn = cli.pcControlEnabled === true && Boolean(cfg.ownerQQ);

  const chatSlot = (enabledKey, label) => {
    if (cliOn && cli[enabledKey] !== false) {
      if (inCooldown) {
        return {
          id: enabledKey,
          label,
          value: `冷却中 (${cooldownLeftSec}s)`,
          tone: 'warn',
          detail: `Antigravity CLI 冷却中（余 ${cooldownLeftSec}s）`
        };
      }
      if (inInternalFallback) {
        return {
          id: enabledKey,
          label,
          value: `顶班 ${cliFallbackModel}`,
          tone: 'warn',
          detail: `AGY 内部顶班：${cliFallbackModel}（主模型 ${cliModel} 额度冷却余 ${primaryCooldownLeftSec}s；恢复后自动切回主模型）`
        };
      }
      const fbDetail = cliFallbackEnabled ? `；额度耗尽自动切 AGY 内部顶班 ${cliFallbackModel}` : '';
      return { id: enabledKey, label, value: cliModel, tone: 'ok', detail: `Antigravity CLI 接管：${cliModel}（思考 ${cliEffort}）${fbDetail}` };
    }
    return { id: enabledKey, label, value: '已停用', tone: 'dim', detail: '可在控制台开启 CLI 接管' };
  };

  let clientOsUser = '';
  try { clientOsUser = os.userInfo().username || ''; } catch {}
  const activeWinUser = String(chatBrain?.osUser || clientOsUser || '未知用户').trim();
  const activeEmail = String(chatBrain?.accountEmail || '').trim();
  const winUserFromBridge = Boolean(chatBrain?.osUser);
  const crossUserNote = (winUserFromBridge && clientOsUser && chatBrain.osUser !== clientOsUser)
    ? `（客户端窗口在 ${clientOsUser}，桥接在独立本地用户 ${activeWinUser} 隔离运行）`
    : '';
  const cliAccountItem = {
    id: 'cliAccount',
    label: 'CLI 本地归属',
    value: activeEmail ? `Win:${activeWinUser} · ${activeEmail}` : `Win:${activeWinUser}${winUserFromBridge ? '（未读到邮箱）' : '（主进程未启动）'}`,
    tone: activeEmail ? 'ok' : (winUserFromBridge ? 'warn' : 'dim'),
    detail: `运行 Windows 账户：${activeWinUser}${crossUserNote}；当前 Google 账号：${activeEmail || '未知'}（凭据按 Windows 本地账户物理隔离）`
  };

  return {
    badge: !cliOn ? '已暂停' : (inCooldown ? 'CLI 冷却中' : (inInternalFallback ? 'AGY 内部顶班' : '纯 CLI 模式')),
    badgeTone: !cliOn ? '' : ((inCooldown || inInternalFallback) ? 'warn' : 'cli'),
    items: [
      cliAccountItem,
      chatSlot('privateEnabled', '私聊大脑'),
      chatSlot('groupEnabled', '群聊大脑'),
      { id: 'memoryMind', label: '记忆 / 心智', value: cliModel, tone: 'ok', detail: `后台提炼与日记统一走 Antigravity CLI (${cliModel})` },
      { id: 'pcControl', label: 'QQ 控电脑', value: pcOn ? `私聊已授权` : '未开启', tone: pcOn ? 'ok' : 'dim', detail: pcOn ? `仅锁定 private:${cfg.ownerQQ} 可控制电脑` : '所有对话锁死在沙箱内（可在控制台开启）' },
      dpapiItem,
      embedItem
    ]
  };
}

function readGameSessionState() {
  return { active: false, enabled: false };
}

function callBridgeControl(action, tok) {
  return new Promise((resolve, reject) => {
    const bridgePort = readBridgeConsolePort();
    const payload = JSON.stringify({ action });
    const req = http.request({
      host: '127.0.0.1',
      port: bridgePort,
      path: `/api/games/pokemon/control${tok ? `?token=${encodeURIComponent(tok)}` : ''}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        origin: `http://127.0.0.1:${bridgePort}`
      },
      timeout: 5000
    }, (up) => {
      let raw = '';
      up.on('data', (c) => { raw += c; });
      up.on('end', () => {
        try {
          const j = JSON.parse(raw || '{}');
          if ((up.statusCode || 500) >= 400 || !j.ok) reject(new Error(j.error || `HTTP ${up.statusCode}`));
          else resolve(j);
        } catch { reject(new Error(`桥接返回无效响应（HTTP ${up.statusCode}）`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求桥接超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function state() {
  const rows = await processes();
  const sleepIds = readSleepIds();
  const gameSess = readGameSessionState();
  const currentCfg = isDsh ? (readJsonSafe(path.join(DATA_DIR, 'config.json')) || {}) : null;
  const curServices = getServicesList();
  const bridgePort = readBridgeConsolePort();
  const checks = await Promise.all(curServices.map(async (s) => {
    const pids = pidsFor(s, rows);
    // 有端口的探端口；没端口的（桌宠）看进程在不在
    const live = s.port ? await probe(s.port) : pids.length > 0;
    // 被桥接按「空闲省显存」关掉的不算掉线：托盘图标不该为此变黄
    const asleep = !live && Boolean(sleepIds[s.id]);
    const up = live || asleep;
    const extra = await Promise.all((s.extra || []).map((p) => probe(p)));
    // 游戏机：配了启动项才能"启动"，但关不归我们管（模拟器怎么关由用户决定）
    const canStart = s.kind === 'game' ? gameLaunchers().length > 0 : s.kind !== 'external';
    const canStop = s.kind === 'game' ? false : s.kind !== 'external';
    const desc = (isDsh && s.id === 'dsh') ? resolveCurrentDshDesc(currentCfg) : s.desc;
    const item = {
      id: s.id, name: s.name, port: s.port, extra: s.extra || [], desc,
      up, sleep: asleep, extraUp: extra, pids, canStart, canStop
    };
    if (s.id === 'game') {
      item.sessionActive = gameSess.active;
      item.sessionEnabled = gameSess.enabled;
      item.turnCount = gameSess.turnCount;
    }
    return item;
  }));
  let consoleUrl = '';
  let consoleTok = '';
  try {
    consoleTok = fs.readFileSync(path.join(DATA_DIR, 'state', 'console-token'), 'utf8').trim();
    if (consoleTok) consoleUrl = `http://127.0.0.1:${bridgePort}/?token=${encodeURIComponent(consoleTok)}`;
  } catch {}
  const statusJson = await fetchBridgeStatus(consoleTok);
  const chatBrain = statusJson?.chatBrain || null;
  const botInfo = {
    name: String(statusJson?.selfDisplayName || '').trim(),
    userId: String(statusJson?.selfUserId || '').trim(),
    role: String(statusJson?.role || readLocalRoleName() || '').trim(),
  };
  const isolation = await getIsolationStatus({ chatBrain });
  const livePkgVer = (() => {
    try { return String(JSON.parse(fs.readFileSync(path.join(BRIDGE, 'package.json'), 'utf8'))?.version || '').trim(); } catch { return ''; }
  })();
  const localVer = (updateState.local && (!livePkgVer || updateState.local.version === livePkgVer))
    ? updateState.local
    : getLocalVersionInfo(BRIDGE);
  if (updateState.local && livePkgVer && updateState.local.version !== livePkgVer) {
    updateState.local = localVer;
    updateState.hasUpdate = false;
  }
  return {
    at: new Date().toISOString(),
    consoleUrl,
    services: checks,
    autostart: autoStart,
    watchdog: watchdogStats,
    models: readModuleModels({ chatBrain }),
    isolation,
    botInfo,
    update: { ...updateState, local: localVer, proxy: sanitizeLocalProxyInput(readSettings().updateProxy || '') }
  };
}

function sanitizeLocalProxyInput(raw = '') {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{1,5}$/.test(s)) {
    const p = Number(s);
    return (p >= 1 && p <= 65535) ? `http://127.0.0.1:${p}` : '';
  }
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    const h = u.hostname.toLowerCase();
    if ((u.protocol === 'http:' || u.protocol === 'https:') && (h === '127.0.0.1' || h === 'localhost' || h === '[::1]')) {
      return u.origin;
    }
  } catch {}
  return '';
}

let updateState = {
  checking: false,
  updating: false,
  checkedAt: '',
  hasUpdate: false,
  local: null,
  remote: null,
  message: '',
  error: ''
};
let lastUpdateCheckAt = 0;

async function runClientUpdateCheck({ force = false, proxyUrl = undefined } = {}) {
  const now = Date.now();
  const savedProxy = proxyUrl !== undefined
    ? sanitizeLocalProxyInput(proxyUrl)
    : sanitizeLocalProxyInput(readSettings().updateProxy || '');
  if (!force && updateState.checkedAt && (now - lastUpdateCheckAt) < 10 * 60 * 1000) {
    return { ok: true, ...updateState, proxy: savedProxy, local: updateState.local || getLocalVersionInfo(BRIDGE) };
  }
  if (updateState.checking) return { ok: true, ...updateState, proxy: savedProxy };
  updateState.checking = true;
  const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
  const upd = cfg.updater && typeof cfg.updater === 'object' ? cfg.updater : {};
  try {
    const res = await checkPluginUpdate({
      codeRoot: BRIDGE,
      repo: String(upd.repo || '').trim(),
      branch: String(upd.branch || 'main').trim(),
      manifestUrl: String(upd.manifestUrl || '').trim(),
      allowedHosts: Array.isArray(upd.allowedHosts) ? upd.allowedHosts : [],
      proxyUrl: String(savedProxy || upd.proxyUrl || cfg.antigravityCli?.proxyUrl || '').trim()
    });
    lastUpdateCheckAt = Date.now();
    updateState = {
      checking: false,
      updating: updateState.updating,
      checkedAt: new Date(lastUpdateCheckAt).toISOString(),
      hasUpdate: Boolean(res?.hasUpdate),
      local: res?.local || getLocalVersionInfo(BRIDGE),
      remote: res?.remote || null,
      proxy: savedProxy,
      message: String(res?.message || ''),
      error: ''
    };
    return { ok: true, ...updateState };
  } catch (e) {
    lastUpdateCheckAt = Date.now();
    updateState = {
      checking: false,
      updating: updateState.updating,
      checkedAt: new Date(lastUpdateCheckAt).toISOString(),
      hasUpdate: false,
      local: getLocalVersionInfo(BRIDGE),
      remote: null,
      message: '',
      error: String(e?.message ?? e)
    };
    return { ok: false, ...updateState };
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}


// ── 文档同步检查（2026-11-07）─────────────────────────────────────────────
// 「代码改了、交接文档没跟着改」是必然会发生的疏忽。这里只比文件修改时间，
// 不去猜内容 —— 判断"该写什么"要靠人和 AI，脚本只负责提醒别忘了。
// ⚠️ 这张表是维护站 `ops/docs-sync-check.ps1` 的**第二份**（Node 版，给客户端「文档」页用）。
//    两处必须一起改：只改一边，命令行说"全绿"、客户端却报红（或反过来），查起来很费劲。
const DOC_CHECK_MAP = {
  '01-桥接': [
    'bridge/src/bridge.js',
    'bridge/src/antigravity-cli.js',
    'bridge/public/console.html',
    '../packages/core/bridge/src/bridge-core.js',
    '../packages/core/bridge/src/message-pipeline.js',
    '../packages/core/bridge/src/api',
    '../packages/core/bridge/src/health.js',
    '../packages/core/bridge/src/onebot-conn.js',
    '../packages/core/bridge/src/ops',
    '../packages/core/bridge/src/self-updater.js',
  ],
  '02-社交仿真': [
    '../packages/core/bridge/src/mcp-onebot-safe.js',
    '../packages/core/bridge/src/mcp-host-server.js',
    '../packages/core/bridge/src/memewiki.js',
    '../packages/core/bridge/src/silence-judge.js',
    '../packages/core/bridge/src/traffic-guard.js',
  ],
  '03-记忆': [
    '../packages/core/bridge/src/memory',
    '../packages/core/bridge/src/memory-core.js',
    '../packages/core/bridge/src/rotation-memory-ops.js',
  ],
  '04-心智': [
    '../packages/core/bridge/src/mind',
    '../packages/core/bridge/src/mind-core.js',
    '../packages/core/bridge/src/think-gate.js',
    '../packages/core/bridge/src/llm-guard.js',
    '../packages/core/bridge/src/gates',
  ],
  '09-客户端': [
    'client',
    '../packages/core/client',
  ]
};
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.py', '.lua', '.cs', '.ps1', '.bat', '.html', '.css', '.json', '.yml', '.yaml']);
// 运行时自己写的目录（data/logs/state/artifacts）不算"人改了代码"，否则天天误报
const CODE_SKIP = /node_modules|\\runtime\\|\\\.git\\|\\dist\\|\\build\\|browser-profile|\.plugin-manager|\\data\\|\\logs\\|\\state\\|\\artifacts\\|\.bak/i;

function newestCodeMs(absPaths) {
  let newest = 0;
  const walk = (p, depth) => {
    if (depth > 8) return;
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isFile()) {
      if (CODE_EXT.has(path.extname(p).toLowerCase()) && !CODE_SKIP.test(p) && st.mtimeMs > newest) newest = st.mtimeMs;
      return;
    }
    let items;
    try { items = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (it.name === 'node_modules' || it.name === '.git') continue;
      walk(path.join(p, it.name), depth + 1);
    }
  };
  for (const p of absPaths) walk(p, 0);
  return newest;
}

function docsSyncCheck() {
  const root = path.resolve(DOCS_ROOT, '..');   // .
  const GRACE = 5 * 60 * 1000;                  // 改完 5 分钟内不算漏（可能正在写）
  // 忽略清单：某模块正被外部 agent 改时，别让检查一直红着
  let ignore = [];
  try {
    ignore = fs.readFileSync(path.join(DOCS_ROOT, '.docs-sync-ignore'), 'utf8')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
  } catch {}                                    // 没有这个文件就是空清单，正常
  const fmt = (ms) => {
    const d = new Date(ms);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  };
  const rows = [];
  let bad = 0;
  for (const mod of Object.keys(DOC_CHECK_MAP)) {
    const codeMs = newestCodeMs(DOC_CHECK_MAP[mod].map((r) => path.join(root, r)));
    const hoFile = path.join(DOCS_ROOT, mod, '交接.md');
    let docMs = 0;
    try { docMs = fs.statSync(hoFile).mtimeMs; } catch {}
    if (ignore.includes(mod)) {
      rows.push({ module: mod, codeTime: codeMs ? fmt(codeMs) : '—', docTime: docMs ? fmt(docMs) : '—', state: 'ignored', staleBy: '' });
      continue;
    }
    let state = 'ok';
    let staleBy = '';
    if (!codeMs) {
      // 找不到代码 ≠ 没漏记：这张表里写的路径错了/目录被挪走时，这个模块的检查就等于没做。
      // 2026-11-08 就因此让 05-语音 一直"看起来没问题"。现在单独标出来，但不算漏记（bad）。
      state = 'none';
    } else if (!docMs) {
      state = 'missing';
      bad += 1;
    } else if (codeMs > docMs + GRACE) {
      const min = Math.round((codeMs - docMs) / 60000);
      staleBy = min >= 60 ? (min / 60).toFixed(1) + ' 小时' : min + ' 分钟';
      state = 'stale';
      bad += 1;
    }
    rows.push({ module: mod, codeTime: codeMs ? fmt(codeMs) : '—', docTime: docMs ? fmt(docMs) : '—', state, staleBy });
  }
  // noCode：这些模块一个代码文件都没匹配到，检查对它们是无效的（不是"已同步"）。
  // 单独返回，让界面和命令行都能提示，但不算进 bad/ok —— 漏记和"查不到"是两回事。
  const noCode = rows.filter((r) => r.state === 'none').map((r) => r.module);
  return { ok: bad === 0, bad, noCode, checkedAt: new Date().toISOString(), rows };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 65536) raw = raw.slice(0, 65536); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

function sameOrigin(req) {
  return clientSec.isAuthorizedWrite(req);
}

// ── 反代：把桥接控制台整个搬到 3199 的同源下 ────────────────────────────────
// 为什么要反代：客户端要做到"代替控制台"，最省事又不重复造 UI 的办法，是把
// console.html 原样嵌进来。但控制台的接口全是绝对路径 /api/...，如果直接 iframe
// 3100，就是跨源；反过来把它放在同源下，接口调用自然穿透到桥接。
function proxyToBridge(req, res, targetPath) {
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  if (!clientSec.sameOrigin(req, { allowBrowserNavigation: isRead })) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '只接受本机同源代理请求' }));
    return;
  }
  const hasConsoleCred = Boolean(
    req.headers['x-console-token']
    || /(?:^|;\s*)consoleToken=/.test(String(req.headers.cookie || ''))
    || /[?&]token=/.test(String(targetPath || ''))
  );
  if (!isRead && !hasConsoleCred && !clientSec.hasValidClientToken(req)) {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '代理写请求缺少身份令牌' }));
    return;
  }
  const safePath = sanitizeBridgeProxyPath(targetPath);
  if (!safePath) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '非法的代理路径' }));
    return;
  }
  const bridgePort = readBridgeConsolePort();
  const headers = { ...req.headers, host: `127.0.0.1:${bridgePort}` };
  delete headers.origin;
  const opts = { host: '127.0.0.1', port: bridgePort, path: safePath, method: req.method, headers };
  const upstream = http.request(opts, (up) => {
    // 桥接给控制台加了 X-Frame-Options: DENY（防点击劫持），浏览器会拒绝把它嵌进 iframe，
    // 表现就是"控制台看不到"、中间一个红色禁止图标。这里是同源（3199）代理，
    // 去掉这个头并放行 frame-ancestors 'self' 即可，别的安全头原样保留。
    const headers = { ...up.headers };
    delete headers['x-frame-options'];
    const csp = headers['content-security-policy'];
    if (typeof csp === 'string') {
      const cleaned = csp.replace(/frame-ancestors[^;]*;?/gi, '').trim().replace(/;\s*$/, '');
      headers['content-security-policy'] = (cleaned ? cleaned + '; ' : '') + "frame-ancestors 'self'";
    }
    res.writeHead(up.statusCode || 502, headers);
    up.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`桥接没在跑（${bridgePort} 连不上）`);
  });
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  // 1) 客户端自己的页面
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    if (!clientSec.sameOrigin(req, { allowBrowserNavigation: true })) {
      sendJson(res, 403, { ok: false, error: '只接受本机同源访问' });
      return;
    }
    try {
      const uiCandidates = [
        path.join(HERE, 'ui.custom.html'),
        path.join(CORE_CLIENT_DIR, 'ui.html'),
        path.join(HERE, 'ui.html'),
      ];
      const uiPath = uiCandidates.find((c) => fs.existsSync(c));
      if (!uiPath) throw new Error('missing ui.html');
      const rawHtml = fs.readFileSync(uiPath, 'utf8').replace(
        /<head\b[^>]*>/i,
        (m) => `${m}<script>window.__TEALBRIDGE_EDITION__=${JSON.stringify(edition)};</script>`
      );
      const html = clientSec.injectTokenHtml(rawHtml);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('缺 ui.html');
    }
    return;
  }

  if (req.method === 'GET' && p === '/icon.png') {
    for (const cand of [path.join(HERE, 'icon.png'), path.join(CORE_BRIDGE_PUBLIC_DIR, 'icon.png'), path.join(CORE_CLIENT_DIR, 'icon.png')]) {
      try {
        if (!fs.existsSync(cand)) continue;
        const buf = fs.readFileSync(cand);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(buf);
        return;
      } catch {}
    }
    res.writeHead(404);
    res.end();
    return;
  }

  if (req.method === 'GET' && p === '/icon.ico') {
    for (const cand of [path.join(HERE, 'icon.ico'), path.join(CORE_CLIENT_DIR, 'icon.ico')]) {
      try {
        if (!fs.existsSync(cand)) continue;
        const buf = fs.readFileSync(cand);
        res.writeHead(200, { 'content-type': 'image/x-icon', 'cache-control': 'no-store' });
        res.end(buf);
        return;
      } catch {}
    }
    res.writeHead(404);
    res.end();
    return;
  }

  if (req.method === 'GET' && p === '/client-manifest.json') {
    res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      name: 'TealBridge',
      short_name: 'TealBridge',
      start_url: '/',
      display: 'standalone',
      icons: [
        { src: '/icon.ico?v=catb2', sizes: '128x128', type: 'image/x-icon' },
        { src: '/icon.png?v=catb2', sizes: '512x512', type: 'image/png', purpose: 'any' },
      ],
    }, null, 2));
    return;
  }

  // 2) 客户端自己的接口：统一走 /client/api/*，避免和桥接的 /api/* 打架
  if (req.method === 'GET' && p === '/client/api/state') {
    try { sendJson(res, 200, await state()); }
    catch (e) { sendJson(res, 500, { error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/isolation/status') {
    try {
      let consoleTok = '';
      try { consoleTok = fs.readFileSync(path.join(DATA_DIR, 'state', 'console-token'), 'utf8').trim(); } catch {}
      const chatBrain = await fetchBridgeChatBrain(consoleTok);
      sendJson(res, 200, { ok: true, ...(await getIsolationStatus({ force: true, chatBrain })) });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/isolation/launch') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const body = await readBody(req);
      const r = await launchIsolationWizard(body || {});
      sendJson(res, 200, r);
    } catch (e) { sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/antigravity-cli/quota') {
    try {
      const bridgePort = readBridgeConsolePort();
      if (!(await probe(bridgePort))) {
        const iso = await getIsolationStatus();
        sendJson(res, 200, {
          ok: false,
          bridgeDown: true,
          isolation: iso,
          error: iso.taskExists
            ? `TealBridge 主进程（${bridgePort}）当前未运行；账户已隔离托管于 ${iso.taskUser}，请先启动主进程后再查询。`
            : `TealBridge 主进程（${bridgePort}）当前未运行，请先启动主进程后再查询。`
        });
        return;
      }
      let consoleTok = '';
      try { consoleTok = fs.readFileSync(path.join(DATA_DIR, 'state', 'console-token'), 'utf8').trim(); } catch {}
      const refresh = url.searchParams.get('refresh') === '1' ? '?refresh=1' : '';
      const data = await fetchBridgeJson(`/api/antigravity-cli/quota${refresh}`, consoleTok, 42000);
      if (!data) {
        sendJson(res, 200, { ok: false, error: `向 TealBridge 主进程（${bridgePort}）查询配额超时或无响应，请稍后重试` });
        return;
      }
      sendJson(res, 200, data);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/diagnostics/health-check') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try { sendJson(res, 200, await getDiagnostics().runEnvDiagnostics()); }
    catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/diagnostics/bundle') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try { sendJson(res, 200, await getDiagnostics().buildRedactedDiagBundle()); }
    catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/diagnostics/bundle.zip') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const built = await getDiagnostics().buildRedactedDiagZip();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="tealbridge-client-diag-${stamp}.zip"`,
        'Content-Length': String(built.bytes),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Redacted-Count': String(built.redactedCount),
      });
      res.end(built.zipBuffer);
    } catch (e) {
      const status = e?.code === 'E_DIAGNOSTIC_LEAK_DETECTED' ? 409 : 500;
      sendJson(res, status, { ok: false, error: String(e?.message ?? e), code: e?.code || 'DIAG_ZIP_ERROR' });
    }
    return;
  }

  // ── 游戏机启动项列表（2026-11-07）──────────────────────────────────────
  if (req.method === 'GET' && p === '/client/api/launchers') {
    try { sendJson(res, 200, { ok: true, items: gameLaunchers() }); }
    catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  // ── 游戏机启动项：增删 + 选文件（2026-11-07）────────────────────────────
  // 手写 settings.json 对用户不友好，所以给界面。选文件要弹 Windows 对话框 ——
  // 浏览器拿不到真实路径，只能让服务端代弹。
  if (req.method === 'POST' && p === '/client/api/launchers/add') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const file = String(body.path || '').trim();
      if (!file) { sendJson(res, 400, { ok: false, error: '路径不能为空' }); return; }
      if (!fs.existsSync(file)) { sendJson(res, 400, { ok: false, error: '文件不存在：' + file }); return; }
      const list = gameLaunchers();
      if (list.some((x) => String(x.path).toLowerCase() === file.toLowerCase())) {
        sendJson(res, 400, { ok: false, error: '这条已经加过了' });
        return;
      }
      list.push({
        name: name || path.basename(file),
        path: file,
        args: String(body.args || '').trim(),
        cwd: String(body.cwd || '').trim() || path.dirname(file)
      });
      writeSettings({ gameLaunchers: list });
      sendJson(res, 200, { ok: true, items: list });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/launchers/remove') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const body = await readBody(req);
      const idx = Number(body.index);
      const list = gameLaunchers();
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) { sendJson(res, 400, { ok: false, error: '序号不对' }); return; }
      list.splice(idx, 1);
      writeSettings({ gameLaunchers: list });
      sendJson(res, 200, { ok: true, items: list });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/pick-file') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      // 服务端没有窗口，得自己弹一个；ShowDialog 在无前台窗口时也能显示
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
        '$d = New-Object System.Windows.Forms.OpenFileDialog',
        "$d.Title = '选择模拟器程序'",
        "$d.Filter = '程序 (*.exe)|*.exe|所有文件 (*.*)|*.*'",
        "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }"
      ].join('; ');
      const { out } = await ps(script);
      const picked = String(out || '').trim().split('\n').pop().trim();
      sendJson(res, 200, { ok: Boolean(picked), path: picked });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  // ── 游戏机开/停时段（直接透传给桥接 /api/games/pokemon/control）───────────
  if (req.method === 'POST' && p === '/client/api/game-session') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const body = await readBody(req);
      const action = String(body.action || '').trim();
      if (!['start', 'stop'].includes(action)) {
        sendJson(res, 400, { ok: false, error: 'action 必须是 start 或 stop' });
        return;
      }
      const bridgePort = readBridgeConsolePort();
      if (!(await probe(bridgePort))) {
        sendJson(res, 409, { ok: false, error: `TealBridge 主进程（${bridgePort}）未运行，请先启动主进程` });
        return;
      }
      let tok = '';
      try { tok = fs.readFileSync(path.join(DATA_DIR, 'state', 'console-token'), 'utf8').trim(); } catch {}
      await callBridgeControl(action, tok);
      const gameUp = await probe(8889);
      sendJson(res, 200, { ok: true, action, sessionActive: action === 'start', gameUp });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  // ── 文档同步检查（2026-11-07）──────────────────────────────────────────
  // 对比「模块代码最后改动时间」与「该模块 交接.md 最后修改时间」：代码更新 = 文档漏了。
  // 逻辑与维护站 ops\docs-sync-check.ps1 一致；用 Node 再实现一遍，是为了让客户端
  // 点个按钮就能查 —— 这个机制的用处全在"方便"，要记命令就没人用了。
  if (req.method === 'GET' && p === '/client/api/docs-check') {
    try { sendJson(res, 200, docsSyncCheck()); }
    catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  // ── 文档（2026-11-06）──────────────────────────────────────────────────
  // 只读、只允许 .\docs 下面的 .md。
  // 安全要求：路径先 resolve 再比对前缀，挡掉 ../ 穿越；不做写入、不做删除，
  // 客户端是"看文档"的窗口，不是编辑器。
  if (req.method === 'GET' && p === '/client/api/docs') {
    try {
      const walk = (dir, base) => {
        const out = [];
        let items = [];
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
        // 按名字排（带数字感知），目录和文件混排 —— 靠 00-/01-/99- 这种前缀决定顺序。
        // 原来是"目录优先"，结果根目录的总册被九个模块文件夹挤到最下面，很反直觉。
        items.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
        for (const it of items) {
          if (it.name.startsWith('.')) continue;
          const full = path.join(dir, it.name);
          const rel = base ? base + '/' + it.name : it.name;
          if (it.isDirectory()) {
            const kids = walk(full, rel);
            if (kids.length) out.push({ type: 'dir', name: it.name, path: rel, children: kids });
          } else if (it.name.toLowerCase().endsWith('.md')) {
            let size = 0;
            try { size = fs.statSync(full).size; } catch {}
            out.push({ type: 'file', name: it.name, path: rel, size });
          }
        }
        return out;
      };
      sendJson(res, 200, { root: DOCS_ROOT, tree: walk(DOCS_ROOT, '') });
    } catch (e) { sendJson(res, 500, { error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/doc') {
    try {
      const rel = String(url.searchParams.get('path') || '');
      const abs = path.resolve(DOCS_ROOT, rel);
      // 必须是 docs 目录内、必须是 .md、必须真实存在
      if (!abs.startsWith(DOCS_ROOT + path.sep) || !abs.toLowerCase().endsWith('.md')) {
        sendJson(res, 400, { ok: false, error: '只允许读 docs 目录下的 .md' });
        return;
      }
      if (!fs.existsSync(abs)) { sendJson(res, 404, { ok: false, error: '文件不存在' }); return; }
      const realDocsRoot = fs.realpathSync(DOCS_ROOT);
      const realAbs = fs.realpathSync(abs);
      if (!realAbs.startsWith(realDocsRoot + path.sep)) {
        sendJson(res, 403, { ok: false, error: '禁止跨越符号链接读取 docs 外部文件' });
        return;
      }
      const st = fs.statSync(realAbs);
      sendJson(res, 200, {
        ok: true,
        path: rel,
        name: path.basename(abs),
        size: st.size,
        mtime: st.mtimeMs,
        text: fs.readFileSync(abs, 'utf8')
      });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/action') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    const body = await readBody(req);
    const id = String(body.id || '');
    const action = String(body.action || '');
    const svc = getServicesList().find((s) => s.id === id);
    if (!svc) { sendJson(res, 404, { ok: false, error: '没有这个服务' }); return; }
    if (!['start', 'stop', 'restart'].includes(action)) { sendJson(res, 400, { ok: false, error: '动作只能是 start/stop/restart' }); return; }
    // 同一个服务一次只处理一个动作：以前连点两下会起两份（生图双开就是这么来的）
    if (acting.has(id)) { sendJson(res, 409, { ok: false, error: '上一个动作还在进行，等它完' }); return; }
    acting.add(id);
    const t0 = Date.now();
    try {
      if (svc.kind === 'game') {
        // 游戏机只走"启动项"，且不提供停止（模拟器请自己关窗口）
        if (action !== 'start') throw new Error('游戏机只能启动，关闭请自己在模拟器里操作');
        procCache.at = 0;
        const existingPids = pidsFor(svc, await processes());
        const portUp = await isServiceUp(svc);
        if (portUp || existingPids.length > 0) {
          sendJson(res, 200, { ok: true, id, action, up: portUp, processUp: true, already: true, ms: Date.now() - t0 });
          return;
        }
        await launchGame(Number(body.launcher) || 0);
        await sleep(400);
        procCache.at = 0;
        const pidsAfter = pidsFor(svc, await processes());
        const upAfter = await isServiceUp(svc);
        sendJson(res, 200, { ok: true, id, action, up: upAfter, processUp: pidsAfter.length > 0, ms: Date.now() - t0 });
        return;
      } else if (action === 'start') {
        suppressed.delete(id);
        // 已经在跑就直接回报，不重复拉起（重复拉起对 ComfyUI 是致命的）
        if (await isServiceUp(svc)) {
          sendJson(res, 200, { ok: true, id, action, up: true, already: true, ms: Date.now() - t0 });
          return;
        }
        await startService(svc);
        await waitForUp(svc, WAIT_MS[id] || 40000);
      } else if (action === 'stop') {
        suppressed.add(id);
        downStreak.delete(id);
        clearSleepId(id);   // 用户要关，就别再挂着「省显存休眠」的牌子
        await stopService(svc);
        await waitForDown(svc, 15000);
      } else {
        suppressed.delete(id);
        failUntil.delete(id);
        clearSleepId(id);
        await stopService(svc);
        await waitForDown(svc, 15000);
        await startService(svc);
        await waitForUp(svc, WAIT_MS[id] || 40000);
      }
      procCache.at = 0;   // 刚起/刚停过，缓存必须作废，否则查回来的是动作之前的进程表
      const up = await isServiceUp(svc);
      sendJson(res, 200, { ok: true, id, action, up, ms: Date.now() - t0 });
    } catch (e) {
      sendJson(res, 500, { ok: false, id, action, error: String(e?.message ?? e), ms: Date.now() - t0 });
    } finally {
      acting.delete(id);
    }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/autostart') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    const body = await readBody(req);
    const enabled = body.enabled === true;
    writeSettings({ autoStart: enabled });
    autoStart.enabled = enabled;
    sendJson(res, 200, { ok: true, enabled });
    return;
  }

  if (req.method === 'POST' && p === '/client/api/stop-all') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    const t0 = Date.now();
    try {
      // 全部标记为「手动关」：否则看护 40 秒后会把它们一个个拉回来，
      // 与界面确认弹窗「都会关」的承诺矛盾（2026-11-09 体检修）。
      const curServices = getServicesList();
      for (const s of curServices) {
        suppressed.add(s.id);
        downStreak.delete(s.id);
        clearSleepId(s.id);
      }
      await stopService(curServices.find((s) => s.id === 'bridge'));
      const stopAllPs1 = path.join(BRIDGE, 'scripts', 'stop-all.ps1');
      if (fs.existsSync(stopAllPs1)) {
        spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stopAllPs1], { cwd: BRIDGE, stdio: 'ignore', windowsHide: true }).unref();
      } else {
        for (const s of curServices) {
          if (s.id === 'bridge' || s.kind === 'game') continue;
          try { await stopService(s); } catch {}
        }
      }
      sendJson(res, 200, { ok: true, ms: Date.now() - t0 });
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'GET' && p === '/client/api/update/status') {
    const livePkgVer = (() => {
      try { return String(JSON.parse(fs.readFileSync(path.join(BRIDGE, 'package.json'), 'utf8'))?.version || '').trim(); } catch { return ''; }
    })();
    const freshLocal = (updateState.local && (!livePkgVer || updateState.local.version === livePkgVer))
      ? updateState.local
      : getLocalVersionInfo(BRIDGE);
    if (updateState.local && livePkgVer && updateState.local.version !== livePkgVer) updateState.local = freshLocal;
    sendJson(res, 200, { ok: true, ...updateState, local: freshLocal });
    return;
  }

  if (req.method === 'POST' && p === '/client/api/update/check') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    try {
      const body = await readBody(req);
      let nextProxy = undefined;
      if (body && typeof body === 'object' && 'proxyUrl' in body) {
        const rawPx = String(body.proxyUrl || '').trim();
        nextProxy = sanitizeLocalProxyInput(rawPx);
        if (rawPx && !nextProxy) {
          sendJson(res, 400, { ok: false, error: '更新代理仅支持本机端口（如 7890）或 http://127.0.0.1:7890' });
          return;
        }
        writeSettings({ updateProxy: nextProxy });
      }
      const r = await runClientUpdateCheck({ force: true, proxyUrl: nextProxy });
      sendJson(res, 200, r);
    } catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }); }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/update/apply') {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    if (updateState.updating) { sendJson(res, 409, { ok: false, error: '正在升级中，请稍候' }); return; }
    const body = await readBody(req);
    let savedUiProxy = sanitizeLocalProxyInput(readSettings().updateProxy || '');
    if (body && typeof body === 'object' && 'proxyUrl' in body) {
      const rawPx = String(body.proxyUrl || '').trim();
      const cleanPx = sanitizeLocalProxyInput(rawPx);
      if (rawPx && !cleanPx) {
        sendJson(res, 400, { ok: false, error: '更新代理仅支持本机端口（如 7890）或 http://127.0.0.1:7890' });
        return;
      }
      savedUiProxy = cleanPx;
      writeSettings({ updateProxy: cleanPx });
    }
    updateState.updating = true;
    const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json')) || {};
    const upd = cfg.updater && typeof cfg.updater === 'object' ? cfg.updater : {};
    const bridgePort = readBridgeConsolePort();
    const wasBridgeUp = await probe(bridgePort);
    let updateSucceeded = false;
    try {
      if (wasBridgeUp) {
        await stopBridge();
      }
      const resUpd = await performOnlineUpdate({
        codeRoot: BRIDGE,
        repo: String(upd.repo || '').trim(),
        branch: String(upd.branch || 'main').trim(),
        manifestUrl: String(upd.manifestUrl || '').trim(),
        mirrorArchiveUrl: String(upd.mirrorArchiveUrl || '').trim(),
        expectedSha256: String(upd.expectedSha256 || '').trim(),
        allowedHosts: Array.isArray(upd.allowedHosts) ? upd.allowedHosts : [],
        proxyUrl: String(savedUiProxy || upd.proxyUrl || cfg.antigravityCli?.proxyUrl || '').trim(),
        deferBackupCleanup: true,
        verifyStatic: async (installedBridgeDir) => {
          const monoRoot = path.resolve(installedBridgeDir, '..', '..');
          const checkTargets = [
            path.join(installedBridgeDir, 'src', 'bridge.js'),
            path.join(monoRoot, 'pure-agy', 'bridge', 'src', 'bridge.js'),
            path.join(monoRoot, 'pure-dsh', 'bridge', 'src', 'bridge.js'),
            path.join(monoRoot, 'pure-agy', 'client', 'server.mjs'),
            path.join(monoRoot, 'pure-dsh', 'client', 'server.mjs'),
            path.join(monoRoot, 'packages', 'core', 'bridge', 'src', 'bridge-core.js'),
            path.join(monoRoot, 'packages', 'core', 'client', 'server-core.mjs'),
            path.join(HERE, 'server.mjs'),
          ];
          const seen = new Set();
          for (const f of checkTargets) {
            const abs = path.resolve(f);
            if (seen.has(abs) || !fs.existsSync(abs)) continue;
            seen.add(abs);
            const chk = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', windowsHide: true });
            if (chk.status !== 0) {
              throw new Error(`更新后语法校验失败 (${path.basename(abs)}): ${(chk.stderr || chk.stdout || '').slice(0, 200)}`);
            }
          }
          if (fs.existsSync(path.join(monoRoot, 'packages', 'core'))) {
            const graphRes = verifyModuleImportGraph(monoRoot);
            if (!graphRes.ok) {
              throw new Error(`更新后双端模块依赖校验失败: ${graphRes.detail}`);
            }
          }
        },
        verifyInstalled: async () => {
          // 在确认更新事务前完成重启与自定义端口健康探活；失败时停掉残余进程并抛出，触发 performOnlineUpdate 自动回滚
          if (wasBridgeUp) {
            const nextPort = readBridgeConsolePort();
            try {
              await startBridge();
              let alive = false;
              for (let i = 0; i < 20; i += 1) {
                if (await probe(nextPort)) { alive = true; break; }
                await new Promise((r) => setTimeout(r, 300));
              }
              if (!alive) {
                throw new Error(`桥接进程拉起后 ${nextPort} 端口健康探测未通过`);
              }
            } catch (bootErr) {
              let stopNote = '';
              try { await stopBridge(); } catch (se) { stopNote = `（停止残余新版进程失败：${se?.message ?? se}）`; }
              throw new Error(`新版桥接启动校验失败：${bootErr?.message ?? bootErr}${stopNote}`);
            }
          }
        },
      });
      // 跨进程持久化更新事务与备份目录：直到新版客户端真实监听成功后再清备份；若新客户端崩溃则由重启守卫自动回滚
      if (resUpd?.rollbackTransaction) {
        try {
          fs.mkdirSync(path.dirname(PENDING_CLIENT_UPDATE_FILE), { recursive: true });
          fs.writeFileSync(PENDING_CLIENT_UPDATE_FILE, JSON.stringify({
            ...resUpd.rollbackTransaction,
            wasBridgeUp,
          }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        } catch {}
      }
      updateSucceeded = true;
      lastUpdateCheckAt = 0;
      updateState.hasUpdate = false;
      updateState.local = getLocalVersionInfo(BRIDGE);
      updateState.error = '';
      updateState.message = '更新已写入，正在重启客户端完成最终健康验收';
      const { rollbackTransaction: _omitTx, ...safeResUpd } = resUpd || {};
      sendJson(res, 200, { ...safeResUpd, restartedBridge: wasBridgeUp, restartError: '', clientRestarting: true, backupPendingVerification: Boolean(resUpd?.rollbackTransaction) });
      setTimeout(() => {
        try { server.closeAllConnections?.(); } catch {}
        try { server.close(); } catch {}
        const logsDir = path.join(HERE, 'logs');
        try { fs.mkdirSync(logsDir, { recursive: true }); } catch {}
        const waiterScript = [
          "const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), { spawn } = require('node:child_process');",
          'const dir = process.argv[1], port = Number(process.argv[2] || 3199), txFile = process.argv[3] || "";',
          "const openLog = (name) => { try { return fs.openSync(path.join(dir, 'logs', name), 'a'); } catch { return 'ignore'; } };",
          'const appendErr = (msg) => { try { fs.appendFileSync(path.join(dir, "logs", "client.err.log"), `[update-guard] ${new Date().toISOString()} ${msg}\\n`, "utf8"); } catch {} };',
          'const checkPort = () => new Promise((resolve) => {',
          '  const s = net.connect({ host: "127.0.0.1", port });',
          '  let done = false;',
          '  const fin = (up) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(up); };',
          '  s.setTimeout(200); s.once("connect", () => fin(true)); s.once("timeout", () => fin(false)); s.once("error", () => fin(false));',
          '});',
          'const spawnServer = () => {',
          "  const child = spawn(process.execPath, ['server.mjs'], {",
          "    cwd: dir, detached: true, windowsHide: true, stdio: ['ignore', openLog('client.out.log'), openLog('client.err.log')],",
          '  });',
          '  child.unref();',
          '  return child;',
          '};',
          'const rollbackFromTx = () => {',
          '  if (!txFile || !fs.existsSync(txFile)) return false;',
          '  try {',
          '    const tx = JSON.parse(fs.readFileSync(txFile, "utf8"));',
          '    for (const rec of (tx.records || [])) {',
          '      if (!rec.existedBefore) { if (fs.existsSync(rec.targetPath)) fs.rmSync(rec.targetPath, { recursive: true, force: true }); }',
          '      else if (fs.existsSync(rec.bakDst)) { fs.cpSync(rec.bakDst, rec.targetPath, { recursive: true, force: true }); }',
          '    }',
          '    try { fs.rmSync(txFile, { force: true }); } catch {}',
          '    appendErr("新版客户端启动未通过健康探测，已依据持久化事务自动回滚旧版代码");',
          '    return true;',
          '  } catch (e) { appendErr("自动回滚异常: " + (e && e.message || e)); return false; }',
          '};',
          'const run = async () => {',
          '  for (let i = 0; i < 25; i += 1) { if (!(await checkPort())) break; await new Promise((r) => setTimeout(r, 180)); }',
          '  const child = spawnServer();',
          '  let exitedEarly = false;',
          '  child.once("exit", (code) => { if (code !== 0) exitedEarly = true; });',
          '  let healthy = false;',
          '  for (let i = 0; i < 40; i += 1) {',
          '    await new Promise((r) => setTimeout(r, 250));',
          '    if (await checkPort()) { healthy = true; break; }',
          '    if (exitedEarly) break;',
          '  }',
          '  if (!healthy) {',
          '    try { process.kill(child.pid); } catch {}',
          '    if (rollbackFromTx()) {',
          '      await new Promise((r) => setTimeout(r, 300));',
          '      spawnServer();',
          '    }',
          '  }',
          '  process.exit(0);',
          '};',
          'setTimeout(() => { run().catch(() => process.exit(1)); }, 180);',
        ].join('\n');
        const waiter = spawn(process.execPath, ['-e', waiterScript, HERE, String(PORT), PENDING_CLIENT_UPDATE_FILE], {
          cwd: HERE, detached: true, windowsHide: true, stdio: 'ignore',
        });
        waiter.unref();
        setTimeout(() => process.exit(0), 60);
      }, 180);
    } catch (e) {
      if (!updateSucceeded && wasBridgeUp) {
        try { await startBridge(); } catch {}
      }
      const rawErr = String(e?.message ?? e);
      const isLockErr = /\b(EPERM|EBUSY|EACCES)\b|access is denied|拒绝访问|被另一进程使用/i.test(rawErr);
      const hint = isLockErr
        ? '（提示：若已开启 Windows 独立账户隔离，请先在隔离向导或任务计划中以管理员权限停掉隔离桥接，再点击无损更新）'
        : '';
      sendJson(res, 400, { ok: false, error: `${rawErr}${hint}` });
    } finally {
      updateState.updating = false;
    }
    return;
  }

  if (req.method === 'POST' && p === '/client/api/shutdown') {
    // 让服务自己退出：exe 的 --stop 和界面上的「退出客户端」都走这里。
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '只接受本机页面' }); return; }
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 120);
    return;
  }

  // 3) 控制台：/console/* → 3100 的 /*（保留查询串，token 才能带进去）
  if (p === '/console' || p.startsWith('/console/')) {
    const rest = p.slice('/console'.length) || '/';
    proxyToBridge(req, res, rest + url.search);
    return;
  }

  // 4) 允许转发给桥接的白名单路径（/api/*、静态资源、图标、manifest）
  if (sanitizeBridgeProxyPath(req.url)) {
    proxyToBridge(req, res, req.url);
    return;
  }
  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

server.listen(PORT, '127.0.0.1', () => {
  try {
    fs.mkdirSync(path.join(HERE, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(HERE, 'logs', '.client-pid'), String(process.pid), 'utf8');
  } catch {}
  // 若存在上次自更新留下的跨进程事务，待新版客户端真实监听成功后再正式提交并清理旧备份
  try {
    if (fs.existsSync(PENDING_CLIENT_UPDATE_FILE)) {
      const tx = JSON.parse(fs.readFileSync(PENDING_CLIENT_UPDATE_FILE, 'utf8'));
      finalizeDeferredBackupCleanup(tx);
      fs.rmSync(PENDING_CLIENT_UPDATE_FILE, { force: true });
      console.log(`[TealBridge 客户端] 已确认新版客户端启动健康，已清理更新回滚备份（v${tx?.version || '?'}）`);
    }
  } catch {}
  console.log(`[TealBridge 客户端] 控制服务已启动：http://127.0.0.1:${PORT}`);
  setTimeout(() => { runAutoStart().catch(() => {}); }, 800);
  setTimeout(() => { runClientUpdateCheck({ force: false }).catch(() => {}); }, 10000).unref();
  setInterval(() => { runClientUpdateCheck({ force: true }).catch(() => {}); }, 24 * 60 * 60 * 1000).unref();
});

  return server;
}

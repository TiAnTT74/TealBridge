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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { probeAntigravityQuota, formatQuotaReportText, evaluateLowQuota } from './antigravity-quota.js';
import { resolveUsageRangeWindow } from '../../../packages/core/bridge/src/token-ledger.js';

const __CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE_DIR = path.resolve(__CLI_DIR, '..', '..', 'agy-workspace');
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
 * 将 Antigravity CLI 报错归类为 quota / auth / network / timeout / error，
 * 确保登录凭据失效与资格验证拦截（含 authentication failed or timed out）优先落入 auth。
 */
export function classifyCliError(errText) {
  const raw = String(errText || '').trim();
  const low = raw.toLowerCase();
  if (/429|resource_exhausted|quota|rate[\s_-]?limit|too many requests|capacity|exhausted/i.test(low)) {
    return { code: 'quota', title: '⚠️ 额度不足或触发限流（429 / Quota）' };
  }
  if (/unauthenticated|unauthorized|401|403|login|oauth|token|credential|not logged in|\bauthentication\b|auth[\s_-]?(?:failed|expired|required|error)|log back in|not eligible|verify your account/i.test(low)) {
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

export function normalizeAntigravityCliConfig(raw = {}) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const effortRaw = String(r.effort ?? 'low').trim().toLowerCase();
  const cliPathRaw = String(r.cliPath || '').trim();
  const rawWs = String(r.workspaceDir || '').trim();
  const resolvedWs = rawWs
    ? (path.isAbsolute(rawWs) ? rawWs : path.resolve(__CLI_DIR, '..', rawWs))
    : DEFAULT_WORKSPACE_DIR;
  const enabled = r.enabled !== false;
  return {
    enabled,
    cliPath: enabled ? (detectCliBinary(cliPathRaw) || cliPathRaw) : cliPathRaw,
    workspaceDir: resolvedWs,
    model: String(r.model || 'gemini-4-hydrogen-low').trim(),
    effort: VALID_EFFORTS.has(effortRaw) ? effortRaw : 'low',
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
    timeoutMs: clampInt(r.timeoutMs, 900000, 30000, 1800000),
    cooldownAfterErrorMs: clampInt(r.cooldownAfterErrorMs, 120000, 5000, 3600000),
    dailyRotateHour: clampInt(r.dailyRotateHour, 6, 0, 23),
    softRotateTurns: clampInt(r.softRotateTurns, 70, 5, 1000),
    softRotateIdleMinutes: clampInt(r.softRotateIdleMinutes, 8, 1, 1440),
    privateSoftRotateTurns: clampInt(r.privateSoftRotateTurns, 100, 5, 2000),
    privateSoftRotateIdleMinutes: clampInt(r.privateSoftRotateIdleMinutes, 45, 1, 1440),
    hardRotateTurns: clampInt(r.hardRotateTurns, 120, 10, 2000),
    hardRotateInputTokens: clampInt(r.hardRotateInputTokens, 120000, 10000, 240000),
    hardRotateImages: clampInt(r.hardRotateImages, 0, 0, 100)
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

export function createAntigravityCli({ cfg, stateDir, onRotate = null, onTurnUsage = null, spawnImpl = spawn, execFileImpl = execFile, log = () => {} }) {
  let config = normalizeAntigravityCliConfig(cfg?.antigravityCli);
  let rotateHook = typeof onRotate === 'function' ? onRotate : null;
  let usageHook = typeof onTurnUsage === 'function' ? onTurnUsage : null;
  const stateFile = path.join(stateDir, 'antigravity-cli-state.json');
  const usageFile = path.join(stateDir, 'antigravity-cli-usage.jsonl');
  const settingsFile = path.join(stateDir, 'antigravity-cli-settings.json');
  const ownerWorkspaceDir = path.join(stateDir, 'agy-owner-workspace');
  const coreMcpScript = path.resolve(__CLI_DIR, '../../../packages/core/bridge/src/mcp-onebot-safe.js');
  const mcpServerScript = fs.existsSync(coreMcpScript) ? coreMcpScript : path.resolve(__CLI_DIR, 'mcp-onebot-safe.js');
  const dataRootDir = path.resolve(stateDir, '..');
  let usageCache = { size: -1, mtimeMs: -1, rows: [] };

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
      const agentsSrc = path.join(config.workspaceDir, 'AGENTS.md');
      const agentsDst = path.join(ownerWorkspaceDir, 'AGENTS.md');
      if (fs.existsSync(agentsSrc) && !fs.existsSync(agentsDst)) {
        fs.copyFileSync(agentsSrc, agentsDst);
      }
    } catch (err) {
      log(`[Antigravity CLI] 初始化主人控电脑工作区失败: ${err?.message ?? err}`);
    }
    return ownerWorkspaceDir;
  }

  if (config.enabled) syncWorkspaceMcp(config.workspaceDir);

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
      lastFallbackAt: Number(persisted?.runtime?.lastFallbackAt || 0),
      lastFallbackKey: String(persisted?.runtime?.lastFallbackKey || ''),
      lastSuccessAt: Number(persisted?.runtime?.lastSuccessAt || 0),
      lastDurationMs: Number(persisted?.runtime?.lastDurationMs || 0),
      lastLowQuotaCheckAt: Number(persisted?.runtime?.lastLowQuotaCheckAt || 0),
      lowQuotaAlertedAt: (persisted?.runtime?.lowQuotaAlertedAt && typeof persisted.runtime.lowQuotaAlertedAt === 'object') ? persisted.runtime.lowQuotaAlertedAt : {},
      activeDaemonPids: []
    }
  };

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

  function updateConfig(nextRaw) {
    config = normalizeAntigravityCliConfig(nextRaw);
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
    if (!config.cliPath || !fs.existsSync(config.cliPath)) return false;
    if (!config.workspaceDir || !fs.existsSync(config.workspaceDir)) return false;
    if (Date.now() < Number(state.runtime.cooldownUntil || 0) && config.fallbackToDsh) {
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

  function maybeBuildOwnerAlert(key, errText, { fallbackToDsh = true, alreadyActed = false } = {}) {
    const now = Date.now();
    const { code, title } = classifyCliError(errText);
    if (lastAlertAt > 0 && now - lastAlertAt < ALERT_DEDUP_MS && lastAlertCategory === code) {
      return '';
    }
    lastAlertAt = now;
    lastAlertCategory = code;
    const acc = readCliAuthAccount();
    const accountLabel = acc.loggedIn ? (acc.email || '已登录（邮箱未知）') : '未检测到登录账号';
    const cleanErr = String(errText || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 180);
    const actionHint = alreadyActed
      ? '本轮已实际回复，未重复触发 DSH；后续建议检查或切换账号。'
      : (fallbackToDsh
        ? `已自动回落 DSH（${cfg?.dsh?.provider || 'dsh'}/${cfg?.dsh?.model || ''}）继续回复，CLI 冷却 ${Math.round(config.cooldownAfterErrorMs / 1000)} 秒。`
        : '未开启回落 DSH，本轮已跳过回复。');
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
    const spawnWorkspaceDir = allowHostControl ? ensureOwnerHostWorkspace() : config.workspaceDir;
    if (!allowHostControl) syncWorkspaceMcp(spawnWorkspaceDir);
    return { allowHostControl, spawnWorkspaceDir };
  }

  function buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile }) {
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', config.model
    ];
    // 带 -low/-medium/-high 等档位后缀的模型（如 gemini-helium-low）再传 --effort 会触发 CLI 报错并进入 120s 冷却
    if (config.effort && !modelHasEffortSuffix(config.model)) {
      args.push('--effort', config.effort);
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

  function commitTurnSuccess({ key, existingCid, initCid, resultObj, durationMs }) {
    const cid = String(resultObj.conversation_id || initCid || existingCid || '').trim();
    const usage = resultObj.usage || {};
    const now = Date.now();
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
    state.runtime.lastError = '';
    state.runtime.cooldownUntil = 0;
    saveState();

    appendUsage({
      t: now,
      key,
      cid,
      model: config.model,
      effort: config.effort,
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
    for (const k of [...persistentDaemons.keys()]) {
      disposeDaemonSlot(k, reason, true);
    }
  }
  process.once('exit', () => shutdownDaemons('process_exit'));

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

  function runSingleTurnNow({ key, promptText, timeoutOverrideMs = 0 }) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const sFile = ensureScopedSettingsFile();
      const existingCid = getConversationId(key);
      const { allowHostControl, spawnWorkspaceDir } = resolveSpawnContext(key);
      const { args, env } = buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile });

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

        resolve(commitTurnSuccess({ key, existingCid, initCid, resultObj, durationMs }));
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

  function runPersistentTurnNow({ key, promptText, timeoutOverrideMs = 0 }) {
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
        model: config.model,
        effort: config.effort,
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
        const { args, env } = buildSpawnArgsAndEnv({ allowHostControl, existingCid, sFile });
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
              slot.lastUsedAt = Date.now();
              const committed = commitTurnSuccess({
                key,
                existingCid: turn.existingCid,
                initCid: turn.initCid,
                resultObj: rObj,
                durationMs
              });
              slot.cid = committed.conversationId || slot.cid;
              if (slot.retireAfterTurn || slot.dead) {
                disposeDaemonSlot(key, 'retire_after_turn', false);
              } else {
                const idleMs = Math.max(60000, Number(config.persistentIdleMinutes || 60) * 60000);
                if (slot.idleTimer) clearTimeout(slot.idleTimer);
                slot.idleTimer = setTimeout(() => {
                  const cur = persistentDaemons.get(key);
                  if (cur === slot && !slot.activeTurn) {
                    log(`[Antigravity CLI] 会话常驻进程闲置超 ${config.persistentIdleMinutes} 分钟，自动回收 (${key}, PID=${child.pid})`);
                    disposeDaemonSlot(key, 'idle_ttl', false);
                  }
                }, idleMs);
                slot.idleTimer.unref?.();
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

  function runTurn({ key, promptText, timeoutOverrideMs = 0 }) {
    const prevChain = turnChains.get(key) || Promise.resolve();
    const task = prevChain.then(async () => {
      const usePersistent = Boolean(config.persistentEnabled && isChatKey(key) && !(timeoutOverrideMs > 0));
      let res = usePersistent
        ? await runPersistentTurnNow({ key, promptText, timeoutOverrideMs })
        : await runSingleTurnNow({ key, promptText, timeoutOverrideMs });
      const cidMissing = !res.ok && !res.timedOut && isConversationNotFoundError(res.error) && Boolean(getConversationId(key));
      if (cidMissing) {
        const deadCid = getConversationId(key);
        log(`[Antigravity CLI] 检测到会话文件缺失 (${key}，cid=${deadCid.slice(0, 8)})，已自动清空失效会话 ID 并重开新会话重试一次: ${res.error}`);
        clearConversation(key, 'cid_not_found');
        if (usePersistent) disposeDaemonSlot(key, 'cid_not_found_retry', true);
        res = await runSingleTurnNow({ key, promptText, timeoutOverrideMs });
      }
      if (!res.ok && res.reusedDaemon && !res.hadProgress) {
        log(`[Antigravity CLI] 常驻进程未就绪/无首响 (${key})，自动销毁并冷启重试一次: ${res.error}`);
        disposeDaemonSlot(key, 'auto_fallback_retry', true);
        res = await runSingleTurnNow({ key, promptText, timeoutOverrideMs });
      }
      if (!res.ok) {
        if (res.timedOut && res.hadProgress) {
          // 热闹群聊持续推进工具直到单轮总时长封顶，并非账号或网络故障，不进入全局冷却免误伤私聊
          log(`[Antigravity CLI] ${key} 活跃会话触发总时长保护退出（不进入冷却）: ${res.error}`);
        } else {
          const now = Date.now();
          state.runtime.lastError = String(res.error || '未知错误').slice(0, 300);
          state.runtime.lastErrorAt = now;
          state.runtime.cooldownUntil = now + config.cooldownAfterErrorMs;
          saveState();
          log(`[Antigravity CLI] ${key} 调用失败，进入 ${Math.round(config.cooldownAfterErrorMs / 1000)}s 冷却: ${state.runtime.lastError}`);
        }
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
    const now = Date.now();
    const cooldownLeftMs = Math.max(0, Number(state.runtime.cooldownUntil || 0) - now);
    const cliExists = Boolean(config.cliPath && fs.existsSync(config.cliPath));
    const wsExists = Boolean(config.workspaceDir && fs.existsSync(config.workspaceDir));
    const activeTurns = [...runningTurns.values()];
    return {
      config,
      osUser: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
      account: readCliAuthAccount(),
      ready: config.enabled && cliExists && wsExists,
      cliExists,
      wsExists,
      runningTurn: activeTurns[0] || null,
      runningTurns: activeTurns,
      daemons: [...persistentDaemons.values()]
        .filter((s) => !s.dead)
        .map((s) => ({
          key: s.key,
          pid: s.child?.pid || 0,
          turnsServed: s.turnsServed,
          busy: Boolean(s.activeTurn),
          lastUsedAt: s.lastUsedAt || 0
        })),
      runtime: {
        ...state.runtime,
        inCooldown: cooldownLeftMs > 0,
        cooldownLeftSec: Math.ceil(cooldownLeftMs / 1000)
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

  async function promptWorker(promptText, { timeoutMs = 120000, label = 'worker' } = {}) {
    if (!config.enabled || !config.cliPath || !fs.existsSync(config.cliPath) || !fs.existsSync(config.workspaceDir)) {
      return null;
    }
    const wKey = 'internal:worker';
    const cur = getConversationEntry(wKey);
    if (cur && Number(cur.turns || 0) >= 24) {
      clearConversation(wKey, 'worker-rotate');
    }
    const res = await runTurn({ key: wKey, promptText: String(promptText ?? ''), timeoutOverrideMs: timeoutMs });
    if (!res?.ok) {
      log(`⚠️ [${label}] Antigravity 后台工作回合未成功: ${res?.error || 'unknown'}`);
      return null;
    }
    return String(res.response || '');
  }

  let modelsCache = null;
  let modelsInFlight = null;

  async function listModels({ force = false, cacheTtlMs = 5 * 60 * 1000, minForceCooldownMs = 5000 } = {}) {
    const now = Date.now();
    const bin = String(config.cliPath || '').trim() || detectCliBinary('');
    const cacheKey = `${bin || ''}|${config.proxyUrl || ''}`;
    if (modelsCache && modelsCache.ok && modelsCache.cacheKey === cacheKey) {
      const age = now - modelsCache.fetchedAt;
      if ((!force && age < cacheTtlMs) || (force && age < minForceCooldownMs)) {
        return { ok: true, models: modelsCache.models, cached: true, fetchedAt: modelsCache.fetchedAt };
      }
    }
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
        const fetchedAt = Date.now();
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
    formatQuotaReport: formatQuotaReportText,
    maybeCheckLowQuotaAlert,
    recycleDaemon,
    recycleAllDaemons,
    shutdownDaemons
  };
}

/**
 * Antigravity 客户端内置引擎直连驱动（懒人模式 · 默认关闭）(src/client-ls-runner.js)
 *
 * 用途：
 * - 仅当用户在控制台/配置显式开启 `antigravityCli.lazyModeEnabled: true` 时启用；
 * - 免装独立 CLI，直接连接本机已打开的 Google Antigravity 桌面客户端 Language Server；
 * - 注意：懒人模式会使用当前桌面端登录账号的额度，且共享桌面会话环境，默认严格关闭。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAEMON_PRODUCT_DIRS = ['antigravity', 'antigravity-ide'];
const ENDPOINT_TTL_MS = 15_000;

let cachedEndpoint = null;
let cachedHomeDir = '';
let cachedAt = 0;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function clearClientLsEndpointCache() {
  cachedEndpoint = null;
  cachedHomeDir = '';
  cachedAt = 0;
}

export async function callClientLsRpc(endpoint, serviceMethod, body = {}, timeoutMs = 15_000, fetchImpl = fetch) {
  const addr = String(endpoint?.address || '').trim();
  const csrf = String(endpoint?.csrfToken || '').trim();
  if (!addr) throw new Error('未检测到运行中的 Google Antigravity 客户端');

  const url = /^https?:\/\//i.test(addr)
    ? `${addr.replace(/\/+$/, '')}/${serviceMethod}`
    : `http://${addr}/${serviceMethod}`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      ...(csrf ? { 'x-antigravity-csrf-token': csrf, 'x-codeium-csrf-token': csrf } : {}),
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  const trimmed = String(text || '').trim();
  let parsed = null;
  let parseErr = false;
  if (!trimmed) {
    parsed = {};
  } else {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parseErr = true;
      parsed = { raw: trimmed };
    }
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.error || trimmed || `HTTP ${res.status}`;
    const err = new Error(`Client LS RPC ${serviceMethod} (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }

  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (parseErr || contentType.includes('text/html') || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error(`Client LS RPC ${serviceMethod} returned non-JSON payload`);
    err.status = 502;
    err.code = 'invalid_ls_payload';
    throw err;
  }

  return parsed;
}

function extractConversationId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const fields = [
    payload?.conversation?.id,
    payload?.conversation?.conversationId,
    payload?.conversation?.cascadeId,
    payload?.id,
    payload?.conversationId,
    payload?.cascadeId,
    payload?.trajectory?.cascadeId,
  ];
  for (const val of fields) {
    if (typeof val === 'string') {
      const clean = val.trim();
      if (clean && clean.length <= 160 && !/\s/.test(clean)) return clean;
    }
  }
  return '';
}

function parseAvailableModelsFromError(errMessage) {
  const m = String(errMessage || '').match(/available models:\s*([^\n(]+)/i);
  if (!m) return [];
  const seen = new Set();
  const list = [];
  for (const raw of m[1].split(',')) {
    const id = raw.trim();
    if (!id || !/^[A-Za-z0-9._:/-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    list.push(id);
  }
  return list;
}

export function resolveCompatibleClientLsModel(requestedModel, availableIds = []) {
  const req = String(requestedModel || '').trim();
  const pool = Array.isArray(availableIds) ? availableIds.filter((x) => !/orchestrator/i.test(x)) : [];
  if (!req) return pool[0] || 'flash';
  const exact = pool.find((x) => x.toLowerCase() === req.toLowerCase());
  if (exact) return exact;
  if (!pool.length) return req;
  const wantEff = (req.toLowerCase().match(/-(low|medium|high|xhigh|max)$/)?.[1]) || 'low';
  const pick = (re) => pool.find((id) => re.test(id) && id.toLowerCase().endsWith(`-${wantEff}`))
    || pool.find((id) => re.test(id));
  if (/flash/i.test(req)) return pick(/flash/i) || pick(/hydrogen/i) || pool[0];
  if (/hydrogen|neon|carbon/i.test(req)) return pick(/hydrogen|neon|carbon/i) || pool[0];
  return pool.find((id) => id.toLowerCase().endsWith(`-${wantEff}`)) || pool[0];
}

export async function discoverClientLanguageServer({ force = false, fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  const now = Date.now();
  if (!force && cachedEndpoint && cachedHomeDir === homeDir && (now - cachedAt) < ENDPOINT_TTL_MS) {
    return cachedEndpoint;
  }

  const candidates = [];
  const seen = new Set();

  for (const prod of DAEMON_PRODUCT_DIRS) {
    const daemonDir = path.join(homeDir, '.gemini', prod, 'daemon');
    let files = [];
    try {
      if (fs.existsSync(daemonDir)) {
        files = fs.readdirSync(daemonDir)
          .filter((f) => /\.json$/i.test(f))
          .map((f) => {
            const full = path.join(daemonDir, f);
            let mtime = 0;
            try { mtime = fs.statSync(full).mtimeMs; } catch {}
            return { full, mtime, prod, isHub: /^hub_/i.test(f) ? 1 : 0 };
          })
          .sort((a, b) => (b.isHub - a.isHub) || (b.mtime - a.mtime));
      }
    } catch {}

    for (const item of files.slice(0, 16)) {
      try {
        const raw = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        const port = Number(raw?.httpPort);
        const csrfToken = String(raw?.csrfToken || '').trim();
        if (!Number.isInteger(port) || port <= 0 || !csrfToken) continue;
        if (raw?.pid && !isPidAlive(raw.pid)) continue;
        const address = `127.0.0.1:${port}`;
        if (seen.has(address)) continue;
        seen.add(address);
        candidates.push({ address, csrfToken, pid: Number(raw.pid) || null, lsVersion: String(raw.lsVersion || ''), product: item.prod, source: 'daemon' });
      } catch {}
    }
  }

  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const address = String(process.env.ANTIGRAVITY_LS_ADDRESS).trim();
    if (!seen.has(address)) {
      seen.add(address);
      candidates.push({ address, csrfToken: String(process.env.ANTIGRAVITY_CSRF_TOKEN).trim(), pid: null, lsVersion: '', product: 'antigravity', source: 'sidecar-env' });
    }
  }

  const verified = [];
  for (const cand of candidates) {
    try {
      const wsInfo = await callClientLsRpc(cand, 'exa.language_server_pb.LanguageServerService/GetWorkspaceInfos', {}, 2000, fetchImpl);
      if (wsInfo && typeof wsInfo === 'object' && !Object.prototype.hasOwnProperty.call(wsInfo, 'raw')) {
        verified.push(cand);
        if (candidates.length === 1) break;
      }
    } catch {}
  }

  const chosen = verified[0] || null;
  cachedEndpoint = chosen;
  cachedHomeDir = homeDir;
  cachedAt = chosen ? Date.now() : 0;
  return chosen;
}

function buildLazyEnvelope({ promptText, isFirstTurn, allowHostControl }) {
  const scopeGuard = allowHostControl
    ? '[QQ 客户端懒人模式 · 主人私聊控电脑已特批开启]'
    : '[QQ 客户端懒人模式 · 聊天沙箱约束：当前会话仅用于 QQ 回复，严禁读写本机工程源码或执行任意系统命令，请优先使用 OneBot QQ MCP 工具]';
  if (!isFirstTurn) return `${scopeGuard}\n\n${promptText}`;
  return `${scopeGuard}\n\n${promptText}`;
}

function readTranscriptTailResult(convId, homeDir) {
  for (const prod of DAEMON_PRODUCT_DIRS) {
    const f = path.join(homeDir, '.gemini', prod, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(f)) continue;
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
      let response = '';
      let inputTokens = 0;
      let cacheReadTokens = 0;
      let outputTokens = 0;
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.type === 'PLANNER_RESPONSE') {
          if (typeof row.content === 'string' && row.content) response = row.content;
          inputTokens += Number(row.input_tokens || 0);
          cacheReadTokens += Number(row.cache_read_tokens || 0);
          outputTokens += Number(row.output_tokens || 0);
        }
      }
      return { found: lines.length > 0, response, usage: { input_tokens: inputTokens, cache_read_tokens: cacheReadTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } };
    } catch {}
  }
  return { found: false, response: '', usage: null };
}

function extractTrajectoryText(steps = []) {
  let response = '';
  for (const s of Array.isArray(steps) ? steps : []) {
    const txt = s?.plannerResponse?.response || s?.plannerResponse?.modifiedResponse || s?.response || '';
    if (typeof txt === 'string' && txt.trim()) response = txt;
  }
  return response;
}

async function createClientConversation({ endpoint, title, requestedModel, firstTurnText, fetchImpl }) {
  let targetModel = resolveCompatibleClientLsModel(requestedModel);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const created = await callClientLsRpc(
        endpoint,
        'product.v1.ConversationService/CreateConversation',
        { title, ...(targetModel ? { model: targetModel } : {}), tags: ['hakimi-qq'], prompt: [{ text: firstTurnText }] },
        25_000,
        fetchImpl
      );
      const id = extractConversationId(created);
      if (id) return { convId: id, effectiveModel: targetModel || 'flash' };
      break;
    } catch (err) {
      const available = parseAvailableModelsFromError(err?.message);
      if (attempt === 0 && (err?.status === 400 || /unknown model|invalid_argument/i.test(String(err?.message || '')))) {
        targetModel = available.length > 0 ? resolveCompatibleClientLsModel(requestedModel, available) : '';
        continue;
      }
      break;
    }
  }

  const started = await callClientLsRpc(
    endpoint,
    'exa.language_server_pb.LanguageServerService/StartCascade',
    { source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT' },
    15_000,
    fetchImpl
  );
  const casId = extractConversationId(started);
  if (!casId) throw new Error('客户端内置引擎创建会话失败：未返回会话 ID');
  await callClientLsRpc(
    endpoint,
    'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
    { cascadeId: casId, items: [{ text: firstTurnText }] },
    20_000,
    fetchImpl
  );
  return { convId: casId, effectiveModel: targetModel || requestedModel || 'flash' };
}

async function archiveQuietly(endpoint, convId, fetchImpl) {
  try {
    await callClientLsRpc(endpoint, 'product.v1.ConversationService/UpdateConversation', { conversationId: convId, archived: true }, 4000, fetchImpl);
  } catch {}
}

export async function executeClientLsTurn({
  conversationId: existingConvId = '',
  sessionKey = '',
  model = 'flash',
  promptText = '',
  allowHostControl = false,
  timeoutMs = 600_000,
  fetchImpl = fetch,
  homeDir = os.homedir(),
  pollIntervalMs = 250,
  log = () => {},
} = {}) {
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir })
    || await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
  if (!endpoint) {
    throw new Error('懒人模式未检测到运行中的 Google Antigravity 桌面客户端（请先打开客户端，或关闭懒人模式改用独立 CLI）');
  }

  let convId = String(existingConvId || '').trim();
  let effectiveModel = model || 'flash';
  let isFresh = false;

  if (convId) {
    try {
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        { cascadeId: convId, items: [{ text: buildLazyEnvelope({ promptText, isFirstTurn: false, allowHostControl }) }] },
        20_000,
        fetchImpl
      );
    } catch (err) {
      if (err?.status === 404 || /not[_\s-]?found|unknown/i.test(String(err?.message || ''))) convId = '';
      else throw err;
    }
  }

  if (!convId) {
    isFresh = true;
    const title = sessionKey ? `[QQ] ${sessionKey}` : '[QQ] 会话';
    const created = await createClientConversation({
      endpoint,
      title,
      requestedModel: model,
      firstTurnText: buildLazyEnvelope({ promptText, isFirstTurn: true, allowHostControl }),
      fetchImpl,
    });
    convId = created.convId;
    effectiveModel = created.effectiveModel;
    log(`[client-ls] 已创建桌面端直连会话 (${sessionKey || 'default'}): ${convId}`);
    void archiveQuietly(endpoint, convId, fetchImpl);
  }

  const deadline = Date.now() + Math.max(15_000, Number(timeoutMs) || 600_000);
  let sawRunning = false;
  let idlePolls = 0;
  let lastSteps = [];

  while (Date.now() < deadline) {
    let runState = '';
    try {
      const st = await callClientLsRpc(endpoint, 'product.v1.ConversationService/GetConversation', { conversationId: convId }, 5000, fetchImpl);
      runState = String(st?.state?.runState || st?.conversation?.state?.runState || '');
    } catch {}

    try {
      const traj = await callClientLsRpc(endpoint, 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory', { cascadeId: convId }, 5000, fetchImpl);
      if (Array.isArray(traj?.trajectory?.steps)) lastSteps = traj.trajectory.steps;
      if (!runState) runState = String(traj?.status || traj?.trajectory?.status || '');
    } catch {}

    if (/RUNNING/i.test(runState)) {
      sawRunning = true;
      idlePolls = 0;
    } else if (/IDLE/i.test(runState) || (!runState && lastSteps.length > 0)) {
      if (sawRunning || idlePolls >= 4 || extractTrajectoryText(lastSteps)) break;
      idlePolls += 1;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  if (Date.now() >= deadline && !sawRunning && !lastSteps.length) {
    throw new Error(`客户端懒人模式回合超时 (${Math.round((Number(timeoutMs) || 600_000) / 1000)}s)`);
  }

  if (isFresh) void archiveQuietly(endpoint, convId, fetchImpl);

  const disk = readTranscriptTailResult(convId, homeDir);
  const response = disk.found && disk.response ? disk.response : extractTrajectoryText(lastSteps);
  return {
    conversationId: convId,
    model: effectiveModel,
    response,
    usage: disk.usage || undefined,
  };
}

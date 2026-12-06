import fs from 'node:fs';
import {
  discoverLocalOneBotConfig,
  inspectLocalOneBotConfigFile,
  normalizeOneBotConfig,
  probeOneBotConnection,
} from './onebot-client.js';

/**
 * Resolve unified OneBot v11 configuration from config object,
 * with transparent fallback to legacy `cfg.snowluma`.
 */
export function resolveOneBotSection(cfg = {}) {
  return normalizeOneBotConfig(cfg?.onebot, cfg?.snowluma);
}

/**
 * Discover and validate a working OneBot v11 connection on this machine.
 * Supports reverse WS, forward WS, and hybrid (WS + HTTP) across
 * NapCatQQ, LLOneBot, Lagrange.OneBot, OpenQQ, SnowLuma, and generic gateways.
 */
export async function discoverOneBotConnection({
  cfg = {},
  timeoutMs = 4000,
  customPath = '',
  preferredPreset = '',
} = {}) {
  const current = resolveOneBotSection(cfg);
  if (current.mode === 'ws-reverse') {
    return {
      ok: true,
      mode: 'ws-reverse',
      preset: current.preset,
      wsUrl: current.wsUrl,
      httpUrl: current.httpUrl,
      reversePath: current.reversePath,
      accessToken: current.accessToken,
      httpAccessToken: current.httpAccessToken,
      discovered: false,
    };
  }

  // 1. Probe currently configured endpoint first
  const direct = await probeOneBotConnection(current, null);
  if (direct.ok) {
    return {
      ok: true,
      mode: current.mode,
      preset: current.preset,
      wsUrl: current.wsUrl,
      httpUrl: current.httpUrl,
      reversePath: current.reversePath,
      accessToken: current.accessToken,
      httpAccessToken: current.httpAccessToken,
      self: direct.self || null,
      version: direct.version || null,
      httpReachable: direct.httpReachable ?? null,
      discovered: false,
    };
  }

  // 2. Auto-discover local OneBot v11 implementation configs (NapCat / LLOneBot / Lagrange / OpenQQ / legacy)
  const localCfg = await discoverLocalOneBotConfig(customPath, {
    preferredPreset: preferredPreset || current.preset,
  }).catch(() => inspectLocalOneBotConfigFile(customPath, {
    preferredPreset: preferredPreset || current.preset,
  }));

  if (!localCfg?.ok) {
    return {
      ok: false,
      mode: current.mode,
      wsUrl: current.wsUrl,
      httpUrl: current.httpUrl,
      error: direct.error || localCfg?.error || '未检测到可用的本地 OneBot v11 连接',
      timeoutMs,
    };
  }

  if (localCfg.mode === 'ws-reverse') {
    return {
      ok: true,
      discovered: true,
      framework: localCfg.framework,
      preset: localCfg.preset,
      mode: 'ws-reverse',
      wsUrl: localCfg.wsUrl || current.wsUrl,
      httpUrl: '',
      reversePath: localCfg.reversePath || current.reversePath,
      accessToken: localCfg.accessToken || current.accessToken,
      httpAccessToken: '',
    };
  }

  const candidate = normalizeOneBotConfig({
    ...current,
    ...localCfg,
    accessToken: localCfg.accessToken || current.accessToken,
    httpAccessToken: localCfg.httpAccessToken || current.httpAccessToken,
  });

  const probed = await probeOneBotConnection(candidate, null);
  if (probed.ok) {
    return {
      ok: true,
      discovered: true,
      framework: localCfg.framework,
      preset: candidate.preset,
      mode: candidate.mode,
      wsUrl: candidate.wsUrl,
      httpUrl: candidate.httpUrl,
      reversePath: candidate.reversePath,
      accessToken: candidate.accessToken,
      httpAccessToken: candidate.httpAccessToken,
      self: probed.self || null,
      version: probed.version || null,
      httpReachable: probed.httpReachable ?? null,
    };
  }

  return {
    ok: false,
    discovered: true,
    framework: localCfg.framework,
    mode: candidate.mode,
    wsUrl: candidate.wsUrl,
    httpUrl: candidate.httpUrl,
    accessToken: candidate.accessToken,
    error: probed.error || direct.error || 'OneBot 端点连接测试失败',
  };
}

/**
 * Persist confirmed OneBot v11 settings to config.json idempotently while preserving UTF-8 BOM.
 */
export function persistOneBotEndpoint(cfgPath, endpoint = {}) {
  let text = fs.readFileSync(cfgPath, 'utf8');
  const hadBom = text.charCodeAt(0) === 0xFEFF;
  if (hadBom) text = text.slice(1);
  const cfg = JSON.parse(text);
  const cur = { ...(cfg.snowluma ?? {}), ...(cfg.onebot ?? {}) };
  const next = { ...cur };
  const changed = {};

  const consider = (key, value, { allowEmpty = false } = {}) => {
    if (value === undefined || value === null) return;
    if (!allowEmpty && value === '') return;
    if (String(cur[key] ?? '') === String(value)) return;
    changed[key] = { from: cur[key] ?? null, to: value };
    next[key] = value;
  };

  consider('preset', endpoint.preset);
  consider('mode', endpoint.mode);
  consider('wsUrl', endpoint.wsUrl);
  consider('httpUrl', endpoint.httpUrl, { allowEmpty: true });
  consider('reversePath', endpoint.reversePath);
  consider('accessToken', endpoint.accessToken, { allowEmpty: endpoint.accessToken === '' });
  consider('httpAccessToken', endpoint.httpAccessToken, { allowEmpty: true });
  if (typeof endpoint.tokenInQuery === 'boolean' && Boolean(cur.tokenInQuery) !== endpoint.tokenInQuery) {
    changed.tokenInQuery = { from: Boolean(cur.tokenInQuery), to: endpoint.tokenInQuery };
    next.tokenInQuery = endpoint.tokenInQuery;
  }

  if (Object.keys(changed).length === 0) return { updated: false, changed: {} };
  cfg.onebot = next;
  if (cfg.snowluma && typeof cfg.snowluma === 'object') {
    cfg.snowluma = {
      ...cfg.snowluma,
      ...(next.wsUrl ? { wsUrl: next.wsUrl } : {}),
      ...(next.httpUrl !== undefined ? { httpUrl: next.httpUrl } : {}),
      ...(next.accessToken !== undefined ? { accessToken: next.accessToken } : {}),
    };
  }
  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  fs.writeFileSync(cfgPath, hadBom ? `\uFEFF${serialized}` : serialized, 'utf8');
  return { updated: true, changed };
}

export function persistOneBotToken(cfgPath, newToken) {
  let text = fs.readFileSync(cfgPath, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const parsed = JSON.parse(text);
  const old = String(parsed.onebot?.accessToken ?? parsed.snowluma?.accessToken ?? '');
  const r = persistOneBotEndpoint(cfgPath, { accessToken: newToken });
  return { updated: r.updated, from: old, to: newToken };
}

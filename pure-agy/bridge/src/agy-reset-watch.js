// AIHOT 额度重置公告自动播报器（Antigravity / Codex / Claude / MiniMax / Grok Bot）。
// 仅做只读 JSON 拉取与按源/按目标增量去重：0 Token 消耗、不碰账号登录态；
// 每个平台首次启动仅记录历史基线不刷屏，后续有官方预告（announced）或确认重置（confirmed）时同步发往指定 QQ 群与主人私聊。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { URL } from 'node:url';
import { decodeBodyStream, safeFetch } from '../../../packages/core/bridge/src/safe-fetch.js';

export const AIHOT_RESET_SOURCES = Object.freeze([
  Object.freeze({
    key: 'antigravity',
    label: 'Antigravity',
    url: 'https://aihot.news/api/v1/antigravity-resets'
  }),
  Object.freeze({
    key: 'codex',
    label: 'Codex',
    url: 'https://aihot.news/api/v1/codex-resets'
  }),
  Object.freeze({
    key: 'claude',
    label: 'Claude',
    url: 'https://aihot.news/api/v1/claude-resets'
  }),
  Object.freeze({
    key: 'minimax',
    label: 'MiniMax',
    url: 'https://aihot.news/api/v1/minimax-resets'
  }),
  Object.freeze({
    key: 'grok',
    label: 'Grok Bot',
    url: 'https://aihot.news/api/v1/grok-bot-resets'
  })
]);

export const DEFAULT_RESET_SOURCE_KEYS = Object.freeze(['antigravity', 'codex']);
const VALID_SOURCE_KEYS = new Set(AIHOT_RESET_SOURCES.map((s) => s.key));

/** 解析群号配置：支持单个群号、逗号/中文逗号/分号/空格分隔的多群字符串或字符串数组，自动去重。 */
export function parseResetGroupIds(raw) {
  const parts = Array.isArray(raw)
    ? raw.flatMap((v) => String(v ?? '').split(/[,，;；\s]+/))
    : String(raw ?? '').split(/[,，;；\s]+/);
  const out = [];
  const seen = new Set();
  for (const p of parts) {
    const id = p.trim();
    if (!/^\d{5,12}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 归一化已勾选的监控平台键列表（未传时默认 antigravity + codex；显式传空数组则保留空）。 */
export function normalizeResetSourceKeys(input) {
  if (!Array.isArray(input)) return [...DEFAULT_RESET_SOURCE_KEYS];
  const wanted = new Set(
    input
      .map((k) => String(k || '').trim().toLowerCase())
      .filter((k) => VALID_SOURCE_KEYS.has(k))
  );
  return AIHOT_RESET_SOURCES.map((s) => s.key).filter((k) => wanted.has(k));
}

const MAX_SEEN_IDS = 120;
const MAX_SEEN_TARGET_KEYS = 5000;
const SEEN_TARGET_TTL_MS = 30 * 3600 * 1000;
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 12000;
const STALE_ITEM_MAX_AGE_MS = 24 * 3600 * 1000;
const ERROR_LOG_THROTTLE_MS = 60 * 60 * 1000;
const MAX_PER_SOURCE_PER_TARGET = 2;

function createDecompressor(encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return null;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'deflate') return zlib.createInflate();
  if (enc === 'br') return zlib.createBrotliDecompress();
  return null;
}

function parseMs(raw) {
  if (!raw) return 0;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

function buildAudienceText(ev) {
  const parts = [];
  const p = ev?.presentation || {};
  for (const raw of [p.audienceZh, p.productsZh]) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (text && !parts.includes(text)) parts.push(text);
  }
  if (!parts.length) {
    const scope = String(ev?.scope || '').replace(/\s+/g, ' ').trim();
    if (scope) parts.push(scope);
  }
  return parts.join(' · ');
}

function extractScheduleText(ev) {
  const sched = ev?.schedule;
  if (typeof sched === 'string' && sched.trim()) return sched.replace(/\s+/g, ' ').trim();
  if (sched && typeof sched === 'object' && typeof sched.label === 'string' && sched.label.trim()) {
    return sched.label.replace(/\s+/g, ' ').trim();
  }
  const est = ev?.estimate?.label;
  if (typeof est === 'string' && est.trim()) return est.replace(/\s+/g, ' ').trim();
  return '';
}

function formatBeijingMinute(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date(ms));
    const pick = (t) => parts.find((p) => p.type === t)?.value || '';
    const y = pick('year');
    const m = pick('month');
    const d = pick('day');
    const h = pick('hour') === '24' ? '00' : pick('hour');
    const min = pick('minute');
    return y && m && d && h && min ? `${y}-${m}-${d} ${h}:${min}` : '';
  } catch {
    return '';
  }
}

function normalizeFullZhText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 解析 AIHOT 重置 API JSON 为按时间降序排列的事件数组（默认含预告 announced 与已确认 confirmed）。 */
export function parseAihotResetEvents(jsonText, sourceMeta = {}, { includeAnnounced = true } = {}) {
  const sourceKey = String(sourceMeta.key || 'unknown').trim();
  const sourceLabel = String(sourceMeta.label || sourceKey).trim();
  const data = JSON.parse(String(jsonText || ''));
  if (!data || typeof data !== 'object' || !Array.isArray(data.events)) {
    throw new Error(`AIHOT ${sourceLabel} 响应缺少 events 数组`);
  }
  const items = [];
  const seen = new Set();
  for (const ev of data.events) {
    if (!ev || typeof ev !== 'object') continue;
    const status = String(ev.status || '').trim();
    if (status !== 'confirmed' && !(includeAnnounced && status === 'announced')) continue;
    const rawId = String(ev.id || '').trim();
    if (!rawId) continue;
    // 以 id:status 区分阶段：同一事件先推预告，后续翻转为 confirmed 时仍能再推一次确认完成
    const id = `${rawId}:${status}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const latestPost = Array.isArray(ev.posts) && ev.posts.length ? ev.posts[0] : null;
    const label = String(ev.label || ev.displayLabel || '').replace(/\s+/g, ' ').trim();
    const title = String(ev.title || `${sourceLabel} 额度重置`).replace(/\s+/g, ' ').trim();
    const stage = String(latestPost?.stage || '').replace(/\s+/g, ' ').trim();
    const scheduleText = extractScheduleText(ev);
    const audience = buildAudienceText(ev);
    const summary = String(latestPost?.text || '').replace(/\s+/g, ' ').trim();
    const bodyZh = normalizeFullZhText(latestPost?.fullText) || summary;
    const author = String(latestPost?.author || '').replace(/^@+/, '').trim();
    const link = String(latestPost?.url || ev.url || '').replace(/\s+/g, '').trim();
    // 预告事件不使用 updatedAt（防止 AIHOT 事后修改旧标题导致旧预告被误判为新消息）
    const eventMs = status === 'confirmed'
      ? parseMs(ev.confirmedAt || latestPost?.publishedAt || ev.updatedAt || ev.createdAt)
      : parseMs(latestPost?.publishedAt || ev.createdAt);
    const timeZh = formatBeijingMinute(eventMs);

    items.push({
      id,
      eventId: rawId,
      status,
      stage,
      sourceKey,
      sourceLabel,
      label,
      title,
      scheduleText,
      audience,
      summary,
      bodyZh,
      author,
      timeZh,
      link,
      eventMs
    });
  }
  items.sort((a, b) => (b.eventMs || 0) - (a.eventMs || 0));
  return items;
}

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
  : null;

function truncateCodePoints(text, maxChars = 900) {
  const s = String(text || '');
  const units = GRAPHEME_SEGMENTER
    ? Array.from(GRAPHEME_SEGMENTER.segment(s), (seg) => seg.segment)
    : Array.from(s);
  if (units.length <= maxChars) return s;
  return `${units.slice(0, Math.max(0, maxChars - 3)).join('')}...`;
}

/** 将一条重置公告/预告格式化为适合 QQ 群/私聊发送的完整中文文本。 */
export function formatResetBroadcast(item) {
  const sourceLabel = String(item?.sourceLabel || item?.sourceKey || 'AI').trim();
  const isAnnounced = String(item?.status || '') === 'announced';
  const rawTitle = String(item?.title || `${sourceLabel} 额度重置`).trim();
  const baseTitle = isAnnounced && /已过预计|未核实/.test(rawTitle)
    ? (String(item?.stage || '').trim() || `${sourceLabel} 额度重置预告`)
    : rawTitle;
  const label = String(item?.label || '').trim();
  const titleLine = label && !baseTitle.includes(label) ? `${baseTitle}（${label}）` : baseTitle;
  const timeZh = String(item?.timeZh || '').trim() || formatBeijingMinute(Number(item?.eventMs || 0));
  const scheduleText = String(item?.scheduleText || '').trim();
  const audience = String(item?.audience || '').trim();
  const rawBody = normalizeFullZhText(item?.bodyZh || item?.summary || '');
  const bodyZh = truncateCodePoints(rawBody, 900);
  const author = String(item?.author || '').replace(/^@+/, '').trim();
  const link = String(item?.link || '').trim();

  const header = isAnnounced
    ? `⏳【${sourceLabel} 额度重置预告】`
    : `🔔【${sourceLabel} 额度重置】`;
  const lines = [header, `📌 ${titleLine}`];
  if (timeZh) lines.push(`🕒 时间：${timeZh}（北京时间）`);
  if (scheduleText && scheduleText !== timeZh) lines.push(isAnnounced ? `🕒 预计：${scheduleText}` : `🕒 计划：${scheduleText}`);
  if (audience) lines.push(`👥 范围：${audience}`);
  if (bodyZh) {
    lines.push('');
    lines.push('📝 原帖全文（中文）：');
    lines.push(bodyZh);
  }
  if (author || link) lines.push('');
  if (author) lines.push(`👤 @${author}`);
  if (link) lines.push(`🔗 ${link}`);
  return lines.join('\n');
}

function fetchViaHttpProxy(urlString, proxyUrl, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_FEED_BYTES) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(urlString);
      proxy = new URL(proxyUrl);
    } catch {
      reject(new Error('URL 或代理地址无效'));
      return;
    }
    if (target.protocol !== 'https:') {
      reject(new Error('代理抓取仅支持 HTTPS 地址'));
      return;
    }
    if (proxy.protocol !== 'http:') {
      reject(new Error('代理地址仅支持 HTTP 代理协议'));
      return;
    }
    let settled = false;
    let proxyReq;
    let httpsReq;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      finish(new Error(`代理抓取超时 (${timeoutMs}ms)`));
      proxyReq?.destroy();
      httpsReq?.destroy();
    }, timeoutMs);

    proxyReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      timeout: timeoutMs
    });
    proxyReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`代理 CONNECT HTTP ${res.statusCode}`));
        return;
      }
      httpsReq = https.request({
        socket,
        servername: target.hostname,
        host: target.host,
        port: Number(target.port) || 443,
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          'user-agent': 'qq-bridge-reset-watch/2.0',
          accept: 'application/json',
          // AIHOT 要求压缩传输（不带 gzip/br 会返回 406 compression_required）
          'accept-encoding': 'gzip, deflate, br'
        },
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (resp) => {
        const status = resp.statusCode || 0;
        if (status < 200 || status >= 300) {
          resp.destroy();
          finish(new Error(`HTTP ${status}`));
          return;
        }
        const decompressor = createDecompressor(resp.headers['content-encoding']);
        decodeBodyStream(resp, decompressor, maxBytes)
          .then((buf) => finish(null, Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '')))
          .catch((err) => finish(err));
      });
      httpsReq.on('timeout', () => {
        finish(new Error(`请求超时 (${timeoutMs}ms)`));
        httpsReq?.destroy();
      });
      httpsReq.on('error', (err) => finish(err));
      httpsReq.end();
    });
    proxyReq.on('timeout', () => {
      finish(new Error(`代理连接超时 (${timeoutMs}ms)`));
      proxyReq?.destroy();
    });
    proxyReq.on('error', (err) => finish(err));
    proxyReq.end();
  });
}

export async function fetchAihotJson(url, { proxyUrl = '', safeFetchImpl = safeFetch } = {}) {
  let lastErr = null;
  // 先走直连（AIHOT 国内走 EdgeOne，延迟更低且不依赖代理可用性），失败再回退代理
  try {
    const res = await safeFetchImpl(url, MAX_FEED_BYTES);
    if (res?.statusCode >= 200 && res?.statusCode < 300 && res?.body) {
      return { url, body: res.body };
    }
    lastErr = new Error(`HTTP ${res?.statusCode ?? 'unknown'}`);
  } catch (err) {
    lastErr = err;
  }
  if (proxyUrl) {
    try {
      const body = await fetchViaHttpProxy(url, proxyUrl, FETCH_TIMEOUT_MS, MAX_FEED_BYTES);
      if (body) return { url, body };
    } catch (proxyErr) {
      lastErr = proxyErr;
    }
  }
  throw lastErr ?? new Error(`拉取 AIHOT 接口失败：${url}`);
}

function readJsonSafe(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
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

function normalizeSourceState(raw, nowMs = Date.now()) {
  const seenTargetMap = {};
  if (raw?.seenTargetMap && typeof raw.seenTargetMap === 'object') {
    for (const [k, ts] of Object.entries(raw.seenTargetMap)) {
      const n = Number(ts);
      if (k && Number.isFinite(n) && nowMs - n <= SEEN_TARGET_TTL_MS) seenTargetMap[String(k)] = n;
    }
  }
  if (Array.isArray(raw?.seenTargetKeys)) {
    for (const k of raw.seenTargetKeys) {
      const ks = String(k || '');
      if (ks && !(ks in seenTargetMap)) seenTargetMap[ks] = nowMs;
    }
  }
  return {
    initializedAt: Number(raw?.initializedAt || 0),
    suppressThroughMs: Number(raw?.suppressThroughMs || 0),
    lastCheckedAt: Number(raw?.lastCheckedAt || 0),
    baselineIds: Array.isArray(raw?.baselineIds) ? raw.baselineIds.map(String).slice(-MAX_SEEN_IDS) : [],
    seenTargetMap,
    seenTargetKeys: Object.keys(seenTargetMap).slice(-MAX_SEEN_TARGET_KEYS),
    lastError: String(raw?.lastError || '')
  };
}

/**
 * 创建 AIHOT（Antigravity + Codex 等）额度重置自动播报器。
 */
export function createAgyResetWatch({
  stateDir,
  getConfig,
  sendGroupMessage = async () => false,
  sendPrivateMessage = async () => false,
  isMuted = () => false,
  log = () => {},
  fetchJsonImpl = null,
  sources = null,
  nowFn = Date.now
}) {
  const stateFile = path.join(stateDir, 'agy-reset-watch.json');
  const persisted = readJsonSafe(stateFile, null);
  const state = {
    version: 3,
    sources: {},
    lastActiveTargets: Array.isArray(persisted?.lastActiveTargets)
      ? persisted.lastActiveTargets.map(String)
      : null,
    targetWatermarks: (persisted?.targetWatermarks && typeof persisted.targetWatermarks === 'object')
      ? Object.fromEntries(
          Object.entries(persisted.targetWatermarks)
            .map(([k, v]) => [String(k), Number(v)])
            .filter(([k, v]) => k && Number.isFinite(v) && v > 0)
        )
      : {}
  };
  if (persisted?.version === 3 && persisted?.sources && typeof persisted.sources === 'object') {
    for (const [k, v] of Object.entries(persisted.sources)) {
      state.sources[k] = normalizeSourceState(v, nowFn());
    }
  } else if (persisted && typeof persisted === 'object' && (persisted.initializedAt || persisted.lastPubMs || Array.isArray(persisted.seenGuids))) {
    // 平滑迁移旧版无 version 状态：沿用旧 lastPubMs/initializedAt 作为严格抑制水位 suppressThroughMs，
    // 严格只放行晚于该水位的全新公告（绝不重播刚播过的旧公告，也不吞掉升级窗口内的新公告）
    const floorMs = Math.max(Number(persisted.lastPubMs || 0), Number(persisted.initializedAt || 0));
    state.sources.antigravity = normalizeSourceState({
      initializedAt: floorMs,
      suppressThroughMs: floorMs,
      lastCheckedAt: Number(persisted.lastCheckedAt || 0),
      baselineIds: Array.isArray(persisted.seenGuids) ? persisted.seenGuids : [],
    }, nowFn());
  }

  let timer = null;
  let bootTimer = null;
  let checking = false;
  const lastErrLogAtBySource = new Map();

  function getSourceState(key) {
    if (!state.sources[key]) state.sources[key] = normalizeSourceState(null, nowFn());
    return state.sources[key];
  }

  function pruneSeenTargetMap(srcState, now) {
    if (!srcState.seenTargetMap || typeof srcState.seenTargetMap !== 'object') srcState.seenTargetMap = {};
    const entries = Object.entries(srcState.seenTargetMap)
      .filter(([, ts]) => Number.isFinite(Number(ts)) && now - Number(ts) <= SEEN_TARGET_TTL_MS)
      .sort((a, b) => Number(a[1]) - Number(b[1]));
    const trimmed = entries.length > MAX_SEEN_TARGET_KEYS ? entries.slice(-MAX_SEEN_TARGET_KEYS) : entries;
    srcState.seenTargetMap = Object.fromEntries(trimmed);
    srcState.seenTargetKeys = trimmed.map(([k]) => k);
  }

  function saveState() {
    try {
      const now = nowFn();
      for (const s of Object.values(state.sources)) {
        s.baselineIds = s.baselineIds.slice(-MAX_SEEN_IDS);
        pruneSeenTargetMap(s, now);
      }
      writeJsonAtomic(stateFile, state);
    } catch (err) {
      log(`[agy-reset-watch] 保存状态失败: ${err?.message ?? err}`);
    }
  }

  function resolveTargets(cfg) {
    const targets = [];
    if (cfg.groupEnabled !== false) {
      const groupIds = parseResetGroupIds(cfg.groupIds ?? cfg.groupId);
      for (const gid of groupIds) {
        targets.push({ key: `group:${gid}`, kind: 'group', id: gid });
      }
    }
    const ownerQQ = String(cfg.ownerQQ || '').trim();
    if (cfg.privateEnabled !== false && ownerQQ) {
      targets.push({ key: `private:${ownerQQ}`, kind: 'private', id: ownerQQ });
    }
    return targets;
  }

  function resolveActiveSources(cfg) {
    if (Array.isArray(sources) && sources.length) return sources;
    const keys = normalizeResetSourceKeys(cfg?.sources);
    const keySet = new Set(keys);
    return AIHOT_RESET_SOURCES.filter((s) => keySet.has(s.key));
  }

  function syncTargetsFromConfig(cfgOverride = null) {
    const cfg = cfgOverride || (typeof getConfig === 'function' ? getConfig() : {}) || {};
    const now = nowFn();
    const targets = resolveTargets(cfg);
    const currentTargetKeys = cfg.enabled ? targets.map((t) => t.key) : [];
    if (state.lastActiveTargets !== null) {
      const prevSet = new Set(state.lastActiveTargets);
      for (const key of currentTargetKeys) {
        if (!prevSet.has(key)) {
          // 新启用/重开或新加入的目标：只接收启用之后的新公告，不补发历史旧公告
          state.targetWatermarks[key] = now;
        }
      }
    }
    const activeTargetsChanged = state.lastActiveTargets === null
      || state.lastActiveTargets.length !== currentTargetKeys.length
      || state.lastActiveTargets.some((k, idx) => k !== currentTargetKeys[idx]);
    state.lastActiveTargets = currentTargetKeys;
    return { cfg, now, targets, activeTargetsChanged };
  }

  function syncTargets() {
    const { activeTargetsChanged } = syncTargetsFromConfig();
    if (activeTargetsChanged) saveState();
    return activeTargetsChanged;
  }

  async function checkOnce() {
    if (checking) return { ok: true, skipped: 'busy' };
    checking = true;
    try {
      const { cfg, now, targets, activeTargetsChanged } = syncTargetsFromConfig();
      if (!cfg.enabled || !targets.length) {
        if (activeTargetsChanged) saveState();
        return { ok: true, skipped: 'disabled' };
      }

      const activeSources = resolveActiveSources(cfg);
      if (!activeSources.length) {
        if (activeTargetsChanged) saveState();
        return { ok: true, skipped: 'no_sources', sent: 0 };
      }
      let totalSent = 0;
      let anyError = false;
      const results = {};

      for (const src of activeSources) {
        const srcState = getSourceState(src.key);
        let body = '';
        try {
          const fetched = fetchJsonImpl
            ? await fetchJsonImpl(src.url, { proxyUrl: cfg.proxyUrl || '', source: src })
            : await fetchAihotJson(src.url, { proxyUrl: cfg.proxyUrl || '' });
          body = String(fetched?.body || '');
        } catch (err) {
          anyError = true;
          const msg = err?.message ?? String(err);
          srcState.lastCheckedAt = now;
          srcState.lastError = msg.slice(0, 200);
          results[src.key] = { ok: false, error: srcState.lastError };
          const lastAt = lastErrLogAtBySource.get(src.key) || 0;
          if (now - lastAt >= ERROR_LOG_THROTTLE_MS) {
            lastErrLogAtBySource.set(src.key, now);
            log(`[agy-reset-watch] 拉取 ${src.label} 失败（静默跳过，不影响聊天）: ${srcState.lastError}`);
          }
          continue;
        }

        let items = [];
        try {
          items = parseAihotResetEvents(body, src, { includeAnnounced: cfg.includeAnnounced !== false });
        } catch (err) {
          anyError = true;
          const msg = err?.message ?? String(err);
          srcState.lastCheckedAt = now;
          srcState.lastError = msg.slice(0, 200);
          results[src.key] = { ok: false, error: srcState.lastError };
          const lastAt = lastErrLogAtBySource.get(src.key) || 0;
          if (now - lastAt >= ERROR_LOG_THROTTLE_MS) {
            lastErrLogAtBySource.set(src.key, now);
            log(`[agy-reset-watch] 解析 ${src.label} 数据失败（静默跳过）: ${srcState.lastError}`);
          }
          continue;
        }

        srcState.lastCheckedAt = now;
        srcState.lastError = '';
        if (!items.length) {
          // 首次巡检为空列表（如仅确认模式下暂无记录）也必须建立空基线，避免后续第一条真实公告被当基线吞掉
          if (!srcState.initializedAt) srcState.initializedAt = now;
          results[src.key] = { ok: true, items: 0, sent: 0 };
          continue;
        }

        // 每个源首次初始化：仅登记历史基线，绝不把旧记录刷给群或私聊
        if (!srcState.initializedAt) {
          srcState.initializedAt = now;
          srcState.baselineIds = items.slice(0, MAX_SEEN_IDS).reverse().map((it) => it.id);
          results[src.key] = { ok: true, baseline: true, items: items.length, sent: 0 };
          log(`[agy-reset-watch] ${src.label} 首次基线就绪：已收录 ${items.length} 条记录（${cfg.includeAnnounced !== false ? '含预告+确认' : '仅确认'}），最新「${items[0].title}」`);
          continue;
        }

        pruneSeenTargetMap(srcState, now);
        const baselineSet = new Set(srcState.baselineIds);
        const seenTargetSet = new Set(Object.keys(srcState.seenTargetMap));
        let srcSent = 0;

        const deliveredZeroTsIds = new Set();
        for (const target of targets) {
          if (target.kind === 'group' && isMuted(target.id)) {
            continue;
          }
          const targetWatermark = Number(state.targetWatermarks?.[target.key] || 0);
          const freshItems = items
            .filter((it) => {
              if (baselineSet.has(it.id)) return false;
              if (seenTargetSet.has(`${it.id}|${target.key}`)) return false;
              if (it.eventMs <= 0) {
                if (targetWatermark > 0 || srcState.suppressThroughMs > 0) return false;
                return true;
              }
              if (srcState.suppressThroughMs > 0 && it.eventMs <= srcState.suppressThroughMs) return false;
              if (targetWatermark > 0 && it.eventMs <= targetWatermark) return false;
              if (it.eventMs <= srcState.initializedAt) return false;
              if (now - it.eventMs > STALE_ITEM_MAX_AGE_MS) return false;
              return true;
            })
            .slice(0, MAX_PER_SOURCE_PER_TARGET)
            .reverse();

          for (const item of freshItems) {
            const message = formatResetBroadcast(item);
            let delivered = false;
            try {
              delivered = target.kind === 'group'
                ? await sendGroupMessage(target.id, message, item)
                : await sendPrivateMessage(target.id, message, item);
            } catch (err) {
              log(`[agy-reset-watch] ${target.key} 发送异常（留待下次重试）: ${err?.message ?? err}`);
              delivered = false;
            }
            if (!delivered) {
              log(`[agy-reset-watch] ${target.key} 发送暂未成功，留待下次重试: ${src.label} · ${item.title}`);
              break;
            }
            srcSent += 1;
            totalSent += 1;
            const seenKey = `${item.id}|${target.key}`;
            srcState.seenTargetMap[seenKey] = now;
            srcState.seenTargetKeys.push(seenKey);
            seenTargetSet.add(seenKey);
            if (item.eventMs <= 0) deliveredZeroTsIds.add(item.id);
            log(`[agy-reset-watch] 已向 ${target.key} 播报 ${src.label} 重置：${item.title}`);
          }
        }
        for (const zid of deliveredZeroTsIds) {
          const doneForAllTargets = targets.every((t) => seenTargetSet.has(`${zid}|${t.key}`) || Number(state.targetWatermarks?.[t.key] || 0) > 0);
          if (doneForAllTargets && !baselineSet.has(zid)) {
            srcState.baselineIds.push(zid);
            baselineSet.add(zid);
          }
        }
        results[src.key] = { ok: true, sent: srcSent };
      }

      saveState();
      return { ok: !anyError || totalSent > 0, sent: totalSent, sources: results };
    } finally {
      checking = false;
    }
  }

  function start() {
    if (bootTimer || timer) return;
    const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {};
    const intervalMs = Math.max(5, Number(cfg.intervalMinutes) || 20) * 60_000;
    bootTimer = setTimeout(() => {
      bootTimer = null;
      void checkOnce();
    }, 60_000);
    bootTimer.unref?.();
    timer = setInterval(() => {
      void checkOnce();
    }, intervalMs);
    timer.unref?.();
    const targets = resolveTargets(cfg);
    const activeSources = resolveActiveSources(cfg);
    if (cfg.enabled && targets.length && activeSources.length) {
      const srcLabels = activeSources.map((s) => s.label).join('+');
      log(`[agy-reset-watch] 已启用（AIHOT · ${srcLabels}）：每 ${Math.round(intervalMs / 60_000)} 分钟巡检 → ${targets.map((t) => t.key).join(', ')}`);
    }
  }

  function stop() {
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    start,
    stop,
    checkOnce,
    syncTargets,
    getState: () => JSON.parse(JSON.stringify(state))
  };
}

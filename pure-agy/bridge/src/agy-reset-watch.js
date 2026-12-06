// Google Antigravity 全员额度重置中文 RSS（VanemKrAu/antigravity-reset-cn）自动播报器。
// 仅做只读 RSS 拉取与 <guid> 增量去重：0 Token 消耗、不碰账号登录态；
// 首次启动仅记录历史基线不刷屏，后续有新公告时再发往指定 QQ 群。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { URL } from 'node:url';
import { safeFetch } from '../../../packages/core/bridge/src/safe-fetch.js';

export const DEFAULT_FEED_URLS = Object.freeze([
  'https://antigravity-reset-cn.vanemwalker.workers.dev/feed.xml',
  'https://cdn.jsdelivr.net/gh/VanemKrAu/antigravity-reset-cn@main/feed.xml',
  'https://vanemkrau.github.io/antigravity-reset-cn/feed.xml'
]);

const MAX_SEEN_GUIDS = 80;
const MAX_FEED_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 12000;
const STALE_ITEM_MAX_AGE_MS = 24 * 3600 * 1000;
const ERROR_LOG_THROTTLE_MS = 60 * 60 * 1000;

function decodeXmlText(raw) {
  return String(raw ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function extractTag(block, tagName) {
  const m = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i').exec(block);
  return m ? decodeXmlText(m[1]).trim() : '';
}

function cleanDescriptionSummary(rawDesc, title) {
  let html = String(rawDesc ?? '');
  // 只保留中文译文主体，去掉底部的「原文：」「适用范围：」「查看原帖」尾注
  const cutMarkers = [/<p[^>]*>\s*原文[:：]/i, /<p[^>]*>\s*适用范围[:：]/i, /<p[^>]*>\s*<a\b/i];
  for (const re of cutMarkers) {
    const idx = html.search(re);
    if (idx >= 0) html = html.slice(0, idx);
  }
  const lines = html
    .replace(/<\/(?:p|div|li|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  // 首行常是加粗重复标题（如 "Gemini + Neon 额度重置 · 全体用户"），若与 title 重叠则跳过
  if (lines.length > 1 && title && (title.includes(lines[0].split('·')[0].trim()) || lines[0].includes('额度重置'))) {
    lines.shift();
  }
  return lines.join('\n').trim();
}

/** 解析 RSS XML 为按时间降序排列的条目数组。 */
export function parseRssFeed(xml) {
  const items = [];
  const seen = new Set();
  for (const match of String(xml ?? '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const title = extractTag(block, 'title').replace(/\s+/g, ' ').trim();
    const link = extractTag(block, 'link').replace(/\s+/g, '').trim();
    const guid = (extractTag(block, 'guid') || link || title).trim();
    const pubDate = extractTag(block, 'pubDate').trim();
    const rawDesc = extractTag(block, 'description');
    if (!guid || !title || seen.has(guid)) continue;
    seen.add(guid);
    const parsedMs = pubDate ? Date.parse(pubDate) : NaN;
    const pubMs = Number.isFinite(parsedMs) ? parsedMs : 0;
    const summary = cleanDescriptionSummary(rawDesc, title);
    items.push({ guid, title, link, pubDate, pubMs, summary });
  }
  items.sort((a, b) => (b.pubMs || 0) - (a.pubMs || 0));
  return items;
}

/** 将一条重置公告格式化为适合 QQ 群发送的紧凑文本。 */
export function formatResetBroadcast(item) {
  const title = String(item?.title || 'Antigravity 额度重置').trim();
  const rawSummary = String(item?.summary || '').trim();
  const summary = rawSummary.length > 240 ? `${rawSummary.slice(0, 237)}...` : rawSummary;
  const link = String(item?.link || '').trim();
  const lines = ['🔔【反重力额度重置公告】', `📌 ${title}`];
  if (summary) lines.push(`📝 ${summary}`);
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
          'user-agent': 'qq-bridge-reset-watch/1.0',
          accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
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
        const chunks = [];
        let size = 0;
        resp.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            resp.destroy();
            finish(new Error('RSS 响应体超过上限'));
            return;
          }
          chunks.push(chunk);
        });
        resp.on('error', (err) => finish(err));
        resp.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
      });
      httpsReq.on('error', (err) => finish(err));
      httpsReq.end();
    });
    proxyReq.on('timeout', () => finish(new Error(`代理连接超时 (${timeoutMs}ms)`)));
    proxyReq.on('error', (err) => finish(err));
    proxyReq.end();
  });
}

export async function fetchFeedWithFallback(urls, { proxyUrl = '', safeFetchImpl = safeFetch } = {}) {
  let lastErr = null;
  for (const url of urls) {
    if (proxyUrl) {
      try {
        const body = await fetchViaHttpProxy(url, proxyUrl, FETCH_TIMEOUT_MS, MAX_FEED_BYTES);
        if (body) return { url, body };
      } catch (proxyErr) {
        lastErr = proxyErr;
      }
    }
    try {
      const res = await safeFetchImpl(url, MAX_FEED_BYTES);
      if (res?.statusCode >= 200 && res?.statusCode < 300 && res?.body) {
        return { url, body: res.body };
      }
      lastErr = new Error(`HTTP ${res?.statusCode ?? 'unknown'}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('所有 RSS 订阅源均拉取失败');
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
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 创建 Antigravity 全员额度重置 RSS 自动播报器。
 */
export function createAgyResetWatch({
  stateDir,
  getConfig,
  sendGroupMessage,
  isMuted = () => false,
  log = () => {},
  fetchFeedImpl = null,
  nowFn = Date.now
}) {
  const stateFile = path.join(stateDir, 'agy-reset-watch.json');
  const persisted = readJsonSafe(stateFile, null);
  const state = {
    initializedAt: Number(persisted?.initializedAt || 0),
    lastCheckedAt: Number(persisted?.lastCheckedAt || 0),
    lastPubMs: Number(persisted?.lastPubMs || 0),
    seenGuids: Array.isArray(persisted?.seenGuids) ? persisted.seenGuids.map(String).slice(-MAX_SEEN_GUIDS) : [],
    lastError: String(persisted?.lastError || '')
  };

  let timer = null;
  let bootTimer = null;
  let checking = false;
  let lastErrLogAt = 0;

  function saveState() {
    try {
      state.seenGuids = state.seenGuids.slice(-MAX_SEEN_GUIDS);
      writeJsonAtomic(stateFile, state);
    } catch (err) {
      log(`[agy-reset-watch] 保存状态失败: ${err?.message ?? err}`);
    }
  }

  async function checkOnce() {
    if (checking) return { ok: true, skipped: 'busy' };
    checking = true;
    try {
      const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {};
      const groupId = String(cfg.groupId || '').trim();
      if (!cfg.enabled || !groupId) {
        return { ok: true, skipped: 'disabled' };
      }

      const urls = Array.isArray(cfg.feedUrls) && cfg.feedUrls.length ? cfg.feedUrls : DEFAULT_FEED_URLS;
      const now = nowFn();
      let xml = '';
      let sourceUrl = '';
      try {
        const fetched = fetchFeedImpl
          ? await fetchFeedImpl(urls, { proxyUrl: cfg.proxyUrl || '' })
          : await fetchFeedWithFallback(urls, { proxyUrl: cfg.proxyUrl || '' });
        xml = String(fetched?.body || '');
        sourceUrl = String(fetched?.url || urls[0] || '');
      } catch (err) {
        const msg = err?.message ?? String(err);
        state.lastCheckedAt = now;
        state.lastError = msg.slice(0, 200);
        if (now - lastErrLogAt >= ERROR_LOG_THROTTLE_MS) {
          lastErrLogAt = now;
          log(`[agy-reset-watch] 拉取订阅失败（静默跳过，不影响聊天）: ${state.lastError}`);
        }
        return { ok: false, error: state.lastError };
      }

      const items = parseRssFeed(xml);
      state.lastCheckedAt = now;
      state.lastError = '';
      if (!items.length) {
        saveState();
        return { ok: true, items: 0, sent: 0 };
      }

      // 首次初始化：仅登记历史基线，不刷屏播报旧公告
      if (!state.initializedAt) {
        state.initializedAt = now;
        const newestMs = Math.max(...items.map((it) => it.pubMs || 0), 0);
        state.lastPubMs = newestMs;
        state.seenGuids = items.slice(0, MAX_SEEN_GUIDS).reverse().map((it) => it.guid);
        saveState();
        log(`[agy-reset-watch] 首次基线就绪（来源 ${sourceUrl}）：已收录 ${items.length} 条历史公告，最新「${items[0].title}」`);
        return { ok: true, baseline: true, items: items.length, sent: 0 };
      }

      const seenSet = new Set(state.seenGuids);
      const freshItems = items
        .filter((it) => {
          if (seenSet.has(it.guid)) return false;
          if (it.pubMs > 0 && state.lastPubMs > 0 && it.pubMs < state.lastPubMs - 60_000) return false;
          if (it.pubMs > 0 && now - it.pubMs > STALE_ITEM_MAX_AGE_MS) return false;
          return true;
        })
        // 先发较早的新条目，最多连发 2 条防止源站重建 ID 时刷屏
        .slice(0, 2)
        .reverse();

      if (!freshItems.length) {
        saveState();
        return { ok: true, sent: 0 };
      }

      if (isMuted(groupId)) {
        return { ok: true, skipped: 'muted', pending: freshItems.length };
      }

      let sent = 0;
      for (const item of freshItems) {
        const message = formatResetBroadcast(item);
        const delivered = await sendGroupMessage(groupId, message, item);
        if (!delivered) {
          log(`[agy-reset-watch] 群 ${groupId} 发送暂未成功，留待下次重试: ${item.title}`);
          break;
        }
        sent += 1;
        state.seenGuids.push(item.guid);
        if (item.pubMs > state.lastPubMs) state.lastPubMs = item.pubMs;
        log(`[agy-reset-watch] 已向群 ${groupId} 播报重置公告：${item.title}`);
      }
      saveState();
      return { ok: true, sent };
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
    if (cfg.enabled && cfg.groupId) {
      log(`[agy-reset-watch] 已启用：每 ${Math.round(intervalMs / 60_000)} 分钟检查一次全员额度重置公告 → 群 ${cfg.groupId}`);
    }
  }

  function stop() {
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { start, stop, checkOnce, getState: () => ({ ...state, seenGuids: [...state.seenGuids] }) };
}

// 联网搜索（MCP `web_search` 的实现）。
//
// 设计目标：**优先复用 DSH 原本的联网搜索能力**，而不是自己抓 Bing 的搜索结果页。
//
// DSH 的 `web_search` 工具背后是 `@deepseek-ai/dsh-web-search-deepseek`：
// 向 DeepSeek 的 Anthropic 兼容 Messages 端点发一次带 `web_search_20250305`
// 服务端工具的请求，从 `web_search_tool_result` 里取结构化结果。本模块照同一
// 端点/模型/工具参数实现一份最小客户端，于是 QQ 里的 AI 和 DSH 里的 AI 拿到的是
// **同一路搜索结果**；搜索词只发给 DeepSeek（也就是本来就在处理这段对话的同一家），
// 不再把群聊里提炼出来的词发给 Bing。
//
// 凭据解析顺序与 DSH 一致：
//   1. config.json 的 `webSearch.apiKey`（不推荐，明文）
//   2. 环境变量 `DEEPSEEK_API_KEY`（可用 `webSearch.apiKeyEnv` 改）
//   3. DSH 的 `$DSH_HOME/.credentials.yaml` → `refs.<ref>`（DSH 的 Models 页写入的 key）
// 都没有时：回退 Bing（`cn.bing.com` 的 RSS，失败再退回 HTML），保证"永远有一个能用的搜索"。
//
// 安全边界：
// - API key 只发往**校验过**的 HTTPS 端点：必须是 https、必须解析到公网地址
//   （防止把 key 发到 localhost/内网），且禁止跟随重定向（`redirect: error`）。
// - key 永远不写日志、不进错误信息、不进返回结果。
// - 响应体有大小上限；请求有总超时；查询词在 MCP 层已清洗。
// - Bing 走 safe-fetch（SSRF 防护 + 多地址故障切换）。
import fs from 'node:fs';
import os from 'node:os';
import { readConfigDecryptedSync, isDpapiCiphertext, dpapiUnprotectString } from './ops/dpapi-secrets.js';
import path from 'node:path';
import https from 'node:https';
import { URL } from 'node:url';
import YAML from 'js-yaml';
import { resolveSafeAddresses, safeFetch } from './safe-fetch.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_API_VERSION = '2023-06-01';
const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
const DEFAULT_TIMEOUT_MS = 35000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;
// Anthropic 兼容响应里文本块/结果块都可能有；这里只要结构化结果。
const SEARCH_TOOL_TYPE = 'web_search_20250305';

const defaultConfig = Object.freeze({
  provider: 'auto',
  apiKey: '',
  apiKeyEnv: DEFAULT_API_KEY_ENV,
  baseURL: '',
  model: DEFAULT_MODEL,
  maxUses: 5,
  maxTokens: 4096,
  maxResults: 8,
  timeoutMs: DEFAULT_TIMEOUT_MS
});

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 读取 config.json 里的 webSearch 段（不存在就用默认值；自动透明解密 DPAPI 字段）。 */
export function loadSearchConfig(root) {
  const file = readConfigDecryptedSync(path.join(root, 'config.json'));
  const raw = file?.webSearch && typeof file.webSearch === 'object' && !Array.isArray(file.webSearch) ? file.webSearch : {};
  const provider = raw.provider === 'deepseek' || raw.provider === 'bing' || raw.provider === 'serper' ? raw.provider : 'auto';
  return {
    ...defaultConfig,
    provider,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    serperApiKey: typeof raw.serperApiKey === 'string' ? raw.serperApiKey.trim() : '',
    apiKeyEnv: typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : DEFAULT_API_KEY_ENV,
    baseURL: typeof raw.baseURL === 'string' ? raw.baseURL.trim().replace(/\/+$/, '') : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL,
    maxUses: num(raw.maxUses, defaultConfig.maxUses, 1, 5),
    maxTokens: num(raw.maxTokens, defaultConfig.maxTokens, 256, 8192),
    maxResults: num(raw.maxResults, defaultConfig.maxResults, 1, 20),
    timeoutMs: num(raw.timeoutMs, defaultConfig.timeoutMs, 5000, 120000)
  };
}

/** DSH home：与 dsh-client 的判定保持一致（`DSH_HOME` 优先）。 */
export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 从 DSH 的凭据文件里取 key。
 * 结构：`refs: { <名称>: <明文值> }`（实测；不是记录 id）。只看指定 ref，绝不遍历其它凭据。
 */
export function readDshCredential(ref) {
  const name = String(ref ?? '').trim();
  if (!name) return '';
  try {
    const doc = YAML.load(fs.readFileSync(path.join(resolveDshHome(), '.credentials.yaml'), 'utf8'));
    const value = doc?.refs?.[name];
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function unwrapKeySafely(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (!isDpapiCiphertext(s)) return s;
  try {
    const plain = dpapiUnprotectString(s).trim();
    return isDpapiCiphertext(plain) ? '' : plain;
  } catch {
    return '';
  }
}

/** 解析搜索用的 DeepSeek key；返回 { key, source } —— key 只在这里出现，不落日志，绝不将 dpapi 密文发往外网。 */
export function resolveSearchApiKey(config) {
  const literal = unwrapKeySafely(config?.apiKey);
  if (literal) return { key: literal, source: 'config' };
  const envName = String(config?.apiKeyEnv || DEFAULT_API_KEY_ENV);
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv && !isDpapiCiphertext(fromEnv)) return { key: fromEnv, source: 'env' };
  const fromDsh = readDshCredential(envName);
  if (fromDsh && !isDpapiCiphertext(fromDsh)) return { key: fromDsh, source: 'dsh-credentials' };
  return { key: '', source: 'none' };
}

function normalizeSearchUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  // DeepSeek 的结果 URL 会带 `#1` 这类"第几条"的锚点（不是页面真实片段），去掉更干净；
  // 但真实的 `#section` 也可能有意义，所以只去纯数字锚点。
  const cleaned = s.replace(/#\d+$/, '');
  try {
    const url = new URL(cleaned);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.username || url.password) return '';
    return url.toString();
  } catch {
    return '';
  }
}

/** 把 Anthropic Messages 响应映射成统一结果（参照 dsh-web-search-deepseek 的实现）。 */
export function mapDeepSeekResponse(response, maxResults = 8) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const resultBlocks = blocks.filter((block) => block?.type === 'web_search_tool_result');
  if (!resultBlocks.length) {
    throw Object.assign(new Error('DeepSeek 没有返回 web_search_tool_result（可能未触发联网搜索）'), { code: 'NO_RESULT_BLOCK' });
  }
  const snippets = new Map();
  for (const block of blocks) {
    if (block?.type !== 'text') continue;
    for (const cite of block.citations ?? []) {
      const url = normalizeSearchUrl(cite?.url);
      if (!url || snippets.has(url)) continue;
      const text = String(cite?.cited_text ?? '').trim();
      if (text) snippets.set(url, text);
    }
  }
  const seen = new Set();
  const results = [];
  for (const block of resultBlocks) {
    for (const item of block?.content ?? []) {
      if (item?.type !== 'web_search_result') continue;
      const url = normalizeSearchUrl(item.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = String(item.title ?? '').trim().slice(0, 200);
      const snippet = String(snippets.get(url) ?? '').trim().slice(0, 500);
      results.push({
        title,
        url,
        ...(snippet ? { snippet } : {}),
        ...(item.page_age ? { publishedAt: String(item.page_age).slice(0, 40) } : {})
      });
      if (results.length >= maxResults) return results;
    }
  }
  return results;
}

/** 校验搜索端点：https + 公网地址。返回 { url, addresses }。 */
async function validateSearchEndpoint(baseURL) {
  let url;
  try {
    url = new URL(String(baseURL ?? '').trim());
  } catch {
    throw new Error('webSearch.baseURL 无效');
  }
  if (url.protocol !== 'https:') throw new Error('webSearch.baseURL 必须是 https（API key 只能发给加密端点）');
  if (url.username || url.password) throw new Error('webSearch.baseURL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, addresses };
}

/**
 * 向搜索端点 POST JSON（单个已校验地址）。
 * 不复用 safeFetch（它只做 GET）：这里需要 POST、禁止重定向，并把 key 只交给校验过的地址。
 * 网络层失败（连接/超时/中断）由 postJson() 换地址重试；HTTP 状态是结果，不在这里重试。
 */
function postJsonOnce(url, address, { headers, body, timeoutMs, maxBytes = MAX_RESPONSE_BYTES, method = 'POST' }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`联网搜索请求超时（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, timeoutMs);
    try {
      req = https.request({
        hostname: address,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          host: url.host,
          ...(body ? { 'content-length': Buffer.byteLength(body) } : {})
        },
        // 证书校验用真实域名（SNI/Host 与站点一致），连接目标才是固定 IP。
        servername: url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (res) => {
        response = res;
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          finish(new Error(`联网搜索端点返回重定向（HTTP ${status}），已拒绝跟随`));
          res.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            finish(new Error('联网搜索响应体过大，已中止'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('联网搜索响应中断')));
        res.on('close', () => { if (!res.complete) finish(new Error('联网搜索响应中断')); });
        res.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, { status, text });
        });
      });
      req.on('timeout', () => {
        const error = new Error(`联网搜索请求超时（${Math.round(timeoutMs / 1000)}s）`);
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

/** 依次尝试前两个已校验地址（同一失败形态：DNS 先给 IPv6、本机没有 IPv6 出口）。 */
async function postJson(url, addresses, options) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error('没有任何可用地址');
  const deadline = Date.now() + options.timeoutMs;
  const attempts = Math.min(list.length, 2);
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 500) break;
    const budget = attempts === 1 ? options.timeoutMs : Math.min(remaining, Math.ceil(options.timeoutMs / 2));
    try {
      return await postJsonOnce(url, list[i], { ...options, timeoutMs: budget });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('联网搜索请求失败');
}

/** 搜索接口的站点根（专用搜索接口挂在 /v1/tools/search，不在 anthropic 兼容前缀下）。 */
function resolveApiOrigin(config) {
  const raw = String(config?.baseURL || process.env.DEEPSEEK_SEARCH_BASE_URL || DEFAULT_BASE_URL).trim();
  let origin;
  try {
    origin = new URL(raw).origin;
  } catch {
    throw new Error('webSearch.baseURL 无效');
  }
  return origin;
}

/** 把 HTTP 非 2xx 统一成带稳定 code 的错误（只回显状态与主体里的简短错误，绝不拼接请求头）。 */
function httpErrorFromResponse(response) {
  let detail = '';
  try {
    const parsed = JSON.parse(response.text);
    const message = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string') detail = message.slice(0, 200);
  } catch {}
  return Object.assign(
    new Error(`DeepSeek 搜索接口 HTTP ${response.status}${detail ? `：${detail}` : ''}`),
    { code: 'HTTP_ERROR', status: response.status }
  );
}

/**
 * 专用搜索接口 `/v1/tools/search` 的结果映射。
 * 与老的聊天端点相比：每条直接带摘要，不用先过一遍模型。
 */
export function mapToolsSearchResponse(payload, maxResults = 8) {
  const list = Array.isArray(payload?.results) ? payload.results : [];
  const seen = new Set();
  const results = [];
  for (const item of list) {
    const url = normalizeSearchUrl(item?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = String(item?.title ?? '').trim().slice(0, 200);
    const snippet = String(item?.snippet || item?.summary || '').trim().slice(0, 500);
    results.push({
      title: title || url,
      url,
      ...(snippet ? { snippet } : {}),
      ...(item?.date ? { publishedAt: String(item.date).slice(0, 40) } : {})
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

/**
 * DeepSeek 原生联网搜索。失败时抛出带稳定 code 的错误，由调用方决定是否回退。
 *
 * 走专用搜索接口 `POST /v1/tools/search`：实测约 0.5 秒、每条带摘要；
 * 老实现是聊天端点 + `web_search_20250305` 服务端工具，5~7 秒且摘要全空。
 */
export async function deepseekSearch(query, config = defaultConfig) {
  const { key } = resolveSearchApiKey(config);
  if (!key) {
    throw Object.assign(new Error('没有可用的 DeepSeek API key'), { code: 'NO_KEY' });
  }
  const { url, addresses } = await validateSearchEndpoint(resolveApiOrigin(config));
  const endpoint = new URL('/v1/tools/search', url);
  const body = JSON.stringify({
    query: String(query ?? '').trim(),
    count: Math.min(20, Math.max(1, Number(config.maxResults) || defaultConfig.maxResults)),
    need_content: false
  });
  const response = await postJson(endpoint, addresses, {
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'qq-bridge-web-search/0.3.0'
    },
    body,
    timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS
  });
  // 该 key/区域若没开通专用接口（404/405），退回老的聊天端点，别让整条链瘫掉。
  if (response.status === 404 || response.status === 405) {
    return deepseekSearchViaMessages(query, config, key);
  }
  if (response.status < 200 || response.status >= 300) {
    throw httpErrorFromResponse(response);
  }
  let parsed;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw Object.assign(new Error('DeepSeek 搜索接口返回了无法解析的响应'), { code: 'BAD_BODY' });
  }
  return mapToolsSearchResponse(parsed, config.maxResults || defaultConfig.maxResults);
}

/**
 * 只读查询搜索账户余额（DeepSeek `/user/balance`），给桥接的余额告警用。
 *
 * 为什么需要：搜索按成功请求计费（5 元 / 1000 次），余额见底时接口回 402，
 * 整条链会**静默退到 Bing** —— 群里看不出来，只有答案悄悄变差。
 * 所以要在掉到阈值时提前喊一声。
 *
 * @returns {Promise<{total:number, available:boolean, currency:string}>}
 */
export async function fetchSearchBalance(config = defaultConfig) {
  const { key } = resolveSearchApiKey(config);
  if (!key) throw Object.assign(new Error('没有可用的 DeepSeek API key'), { code: 'NO_KEY' });
  const { url, addresses } = await validateSearchEndpoint(resolveApiOrigin(config));
  const endpoint = new URL('/user/balance', url);
  const response = await postJson(endpoint, addresses, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'user-agent': 'qq-bridge-web-search/0.3.0'
    },
    timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS
  });
  if (response.status < 200 || response.status >= 300) throw httpErrorFromResponse(response);
  let parsed;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw Object.assign(new Error('余额接口返回了无法解析的响应'), { code: 'BAD_BODY' });
  }
  const info = Array.isArray(parsed?.balance_infos) ? parsed.balance_infos[0] : null;
  return {
    available: parsed?.is_available === true,
    total: Number(info?.total_balance ?? 0),
    currency: String(info?.currency ?? 'CNY')
  };
}

/** 老的聊天端点实现（仅作专用接口不可用时的兜底）。 */
async function deepseekSearchViaMessages(query, config, key) {
  const baseURL = config.baseURL || process.env.DEEPSEEK_SEARCH_BASE_URL || DEFAULT_BASE_URL;
  const { url, addresses } = await validateSearchEndpoint(baseURL);
  const endpoint = new URL(`${url.toString().replace(/\/+$/, '')}/messages`);
  const body = JSON.stringify({
    model: config.model || DEFAULT_MODEL,
    max_tokens: config.maxTokens || defaultConfig.maxTokens,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }]
    }],
    tools: [{
      type: SEARCH_TOOL_TYPE,
      name: 'web_search',
      max_uses: config.maxUses || defaultConfig.maxUses
    }]
  });
  const response = await postJson(endpoint, addresses, {
    headers: {
      'x-api-key': key,
      authorization: `Bearer ${key}`,
      'anthropic-version': DEFAULT_API_VERSION,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'qq-bridge-web-search/0.2.0'
    },
    body,
    timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS
  });
  if (response.status < 200 || response.status >= 300) {
    throw httpErrorFromResponse(response);
  }
  let parsed;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw Object.assign(new Error('DeepSeek 搜索接口返回了无法解析的响应'), { code: 'BAD_BODY' });
  }
  return mapDeepSeekResponse(parsed, config.maxResults || defaultConfig.maxResults);
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickTag(block, tag) {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return match ? decodeEntities(match[1]) : '';
}

/** Bing 的 RSS 结果（比 HTML 页面稳定：没有 JS、结构固定）。 */
export function parseBingRss(xml, maxResults = 8) {
  const results = [];
  const seen = new Set();
  for (const match of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const url = normalizeSearchUrl(pickTag(block, 'link'));
    if (!url || seen.has(url)) continue;
    const title = pickTag(block, 'title').slice(0, 200);
    const snippet = pickTag(block, 'description').slice(0, 500);
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

/** Bing 的 HTML 结果页（RSS 不可用时的兜底，保持旧实现的解析口径）。 */
export function parseBingHtml(html, maxResults = 8) {
  const results = [];
  const seen = new Set();
  const blocks = String(html ?? '').split('<li class="b_algo"').slice(1);
  for (const block of blocks) {
    const hrefMatch = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const url = normalizeSearchUrl(decodeEntities(hrefMatch[1]));
    if (!url || seen.has(url)) continue;
    const titleMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeEntities(titleMatch[1]).slice(0, 200) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 500) : '';
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

/**
 * Bing 引号阶梯：对收录不足的新词（新角色名/新梗），Bing 会退化成**单字匹配**
 * ——实测「群友 原神 立绘」无论普通词怎么组合，返回的全是"沃 字典/希沃白板"；
 * 而 `"群友"` 或 `"群友" "立绘"` 立刻返回百科/BWIKI/米游社（2026-10-30 实测）。
 * 且引号词之外再叠加任何普通词，结果就会崩——所以绝不能"引号+普通词"混合。
 * 阶梯策略（从紧到松，谁先出结果用谁）：
 *   ① 全部实词加引号（最精确；宽泛查询可能为 0）
 *   ② 只引号最长的辨识词、丢弃其余词（角色名/专有名词查询的王牌）
 *   ③ 原始查询（兜底，语义不变）
 */
function bingQueryLadder(query) {
  const terms = String(query ?? '').trim().split(/\s+/).filter(Boolean);
  const quotable = terms.filter((t) => t.length >= 2 && /[\u4e00-\u9fa5A-Za-z0-9]/.test(t));
  const ladder = [];
  if (quotable.length) {
    if (quotable.length > 1) ladder.push(quotable.map((t) => `"${t}"`).join(' '));
    const longest = quotable.reduce((a, b) => (b.length > a.length ? b : a));
    ladder.push(`"${longest}"`);
  }
  return ladder;
}

/** Bing 搜索（RSS 优先，HTML 兜底）。引号精确匹配优先，空结果回落无引号查询。 */
export async function bingSearch(query, config = defaultConfig) {
  const attempt = async (q) => {
    const maxResults = config.maxResults || defaultConfig.maxResults;
    const rss = new URL('https://cn.bing.com/search');
    rss.searchParams.set('q', q);
    rss.searchParams.set('format', 'rss');
    rss.searchParams.set('count', String(Math.min(20, maxResults)));
    rss.searchParams.set('setlang', 'zh-hans');
    rss.searchParams.set('cc', 'CN');
    try {
      const res = await safeFetch(rss.toString(), 512000);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const results = parseBingRss(res.body, maxResults);
        if (results.length) return results;
      }
    } catch {}
    const html = new URL('https://cn.bing.com/search');
    html.searchParams.set('q', q);
    html.searchParams.set('count', String(Math.min(20, maxResults)));
    html.searchParams.set('setlang', 'zh-hans');
    html.searchParams.set('cc', 'CN');
    const res = await safeFetch(html.toString(), 512000);
    if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`Bing 搜索 HTTP ${res.statusCode}`);
    return parseBingHtml(res.body, maxResults);
  };

  const rawQuery = String(query ?? '').trim();
  // 辨识词（最长的实词）：Bing 对新词会"退化成单字匹配但照样返回结果"——
  // 非空 ≠ 相关，必须校验结果里真的出现辨识词，否则「群友」的查询会被
  // 「沃 字典」这类垃圾顶掉（非空但全错，2026-10-30 实测）。
  const keyTerm = (() => {
    const quotable = rawQuery.split(/\s+/).filter((t) => t.length >= 2 && /[\u4e00-\u9fa5A-Za-z0-9]/.test(t));
    return quotable.length ? quotable.reduce((a, b) => (b.length > a.length ? b : a)) : '';
  })();
  for (const q of [...bingQueryLadder(rawQuery), rawQuery]) {
    try {
      const results = await attempt(q);
      if (!results.length) continue;
      if (keyTerm && q !== rawQuery) {
        const relevant = results.filter((r) => `${r.title || ''} ${r.url || ''} ${r.snippet || ''}`.includes(keyTerm));
        if (relevant.length) return relevant;
        continue; // 引号档返回的全是无关结果：当作失败，试下一档
      }
      return results;
    } catch {}
  }
  return [];
}

/**
 * Serper.dev 搜索（Google 引擎，Bing 空结果/抛错时的第三层兜底）。
 * 免费档 2500 次（一次性），key 在 config.webSearch.serperApiKey。
 * 返回结构与 bingSearch 对齐：{title, url, snippet}。
 */
export async function serperSearch(query, config = defaultConfig) {
  const key = unwrapKeySafely(config?.serperApiKey);
  if (!key) {
    const err = new Error('未配置 serperApiKey');
    err.code = 'NO_SERPER_KEY';
    throw err;
  }
  // 安全边界与 DeepSeek 通道同款：key 只发往校验过的固定 HTTPS 主机
  const endpoint = 'https://google.serper.dev/search';
  if (new URL(endpoint).hostname !== 'google.serper.dev') throw new Error('Serper 端点校验失败');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      q: String(query ?? '').trim(),
      num: Math.min(10, config.maxResults || defaultConfig.maxResults),
      hl: 'zh-cn',
      gl: 'cn'
    }),
    signal: AbortSignal.timeout(config.timeoutMs || defaultConfig.timeoutMs)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Serper HTTP ${res.status}：${text.slice(0, 120)}`);
  }
  const body = await res.json().catch(() => ({}));
  const organic = Array.isArray(body.organic) ? body.organic : [];
  return organic
    .slice(0, config.maxResults || defaultConfig.maxResults)
    .map((r) => ({ title: String(r.title || ''), url: String(r.link || ''), snippet: String(r.snippet || '') }))
    .filter((r) => r.title || r.url);
}

const cache = new Map(); // `${provider}|${query}` -> { at, value }

export function clearSearchCache() {
  cache.clear();
}

/**
 * 统一入口：按配置选择 provider；`auto` 先试 DeepSeek（与 DSH 同源），失败回退 Bing。
 * @returns {{query:string, provider:'deepseek'|'bing', results:object[], fallbackFrom?:string, note?:string}}
 */
export async function webSearch(query, options = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('查询词为空');
  const config = { ...loadSearchConfig(options.root ?? process.cwd()), ...(options.config ?? {}) };
  const wanted = options.provider ?? config.provider;
  const cacheKey = `${wanted}|${q}|${config.maxResults}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const attemptDeepSeek = async () => {
    const results = await deepseekSearch(q, config);
    return { query: q, provider: 'deepseek', results };
  };
  const attemptBing = async () => {
    const results = await bingSearch(q, config);
    return { query: q, provider: 'bing', results };
  };
  const attemptSerper = async () => {
    const results = await serperSearch(q, config);
    return { query: q, provider: 'serper', results };
  };

  let value;
  if (wanted === 'deepseek') {
    value = await attemptDeepSeek();
  } else if (wanted === 'bing') {
    value = await attemptBing();
  } else if (wanted === 'serper') {
    value = await attemptSerper();
  } else {
    try {
      value = await attemptDeepSeek();
    } catch (error) {
      const reason = error?.code === 'NO_KEY' ? '未配置 DeepSeek 搜索凭据' : `DeepSeek 搜索不可用：${error?.message ?? error}`;
      try {
        value = await attemptBing();
      } catch (bingError) {
        // Bing 也抛错：第三层 Serper(Google) 兜底；没配 key 则沿用原报错口径
        try {
          value = { ...(await attemptSerper()), fallbackFrom: 'bing', note: 'Bing 失败，已回退 Serper(Google)' };
        } catch (serperError) {
          const serperReason = serperError?.code === 'NO_SERPER_KEY' ? '未配置 serperApiKey' : serperError?.message ?? serperError;
          // 三个后端都失败时把**所有**原因都带出来，否则调用方只会看到最后一层的错。
          throw new Error(`${reason}；Bing 兜底也失败：${bingError?.message ?? bingError}；Serper 兜底不可用（${serperReason}）`);
        }
      }
      value = { ...value, fallbackFrom: 'deepseek', note: `${reason}，已回退 Bing` };
    }
  }
  // Bing 静默空结果（没抛错但 0 条，偶发验证页会这样）也用 Serper 补一层；
  // 没配 key 或 Serper 也空就维持原状（下面的空结果说明会接管）。
  if (wanted === 'auto' && config.serperApiKey && Array.isArray(value?.results) && value.results.length === 0 && value.provider === 'bing') {
    try {
      const serperValue = await attemptSerper();
      if (Array.isArray(serperValue.results) && serperValue.results.length) {
        value = { ...serperValue, fallbackFrom: 'bing', note: 'Bing 空结果，已回退 Serper(Google)' };
      }
    } catch {}
  }
  // 空结果必须显式说明：以前直接返回 `results: []`，模型分不清「真没搜到」和
  // 「搜索接口静默失效」，会一直换关键词重试（issue #17）。现在给出可操作的下一步。
  // ⚠️ 这段必须在 `cache.set` **之前**：note 走的是「新建对象」而不是原地改，
  // 而缓存里存的是**引用**。反过来写（先缓存、后加 note）时，5 分钟内的重复查询会命中
  // 那个没有 note 的旧对象 —— 恰好是模型最容易开始重试的场景（同一句 query 连着问）。
  if (Array.isArray(value.results) && value.results.length === 0) {
    value = { ...value, note: [value.note, '没有搜到结果（可换个说法/加限定词；仍为空就不要再重复搜索）'].filter(Boolean).join('；') };
  }
  cache.set(cacheKey, { at: Date.now(), value });
  if (cache.size > CACHE_MAX_ENTRIES) {
    for (const key of [...cache.keys()].slice(0, cache.size - CACHE_MAX_ENTRIES)) cache.delete(key);
  }
  return value;
}

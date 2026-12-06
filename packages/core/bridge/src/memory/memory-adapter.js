/**
 * 可插拔记忆框架适配器 (src/memory/memory-adapter.js)
 *
 * 为外接自研/第三方记忆引擎预留统一插槽：
 *   1. builtin       （默认）：完全走内置 HybridMemory（SQLite 实体 + Ollama 向量 + BM25）
 *   2. external-http （接管）：转发 retrieve / ingest / manage 到外部 HTTP 记忆服务，失败时可无感回退内置引擎
 *   3. hybrid-append （融合）：同时调用外部服务与内置 HybridMemory，并将外部召回结果追加到上下文
 */

import http from 'node:http';
import https from 'node:https';

export const MEMORY_ADAPTER_MODES = Object.freeze(['builtin', 'external-http', 'hybrid-append']);

export function normalizeMemoryAdapterConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = String(src.mode || 'builtin').trim();
  const mode = MEMORY_ADAPTER_MODES.includes(rawMode) ? rawMode : 'builtin';
  const enabled = src.enabled === true && mode !== 'builtin';
  const endpointRaw = String(src.endpoint || 'http://127.0.0.1:8710').trim();
  const endpoint = endpointRaw.replace(/\/+$/, '') || 'http://127.0.0.1:8710';
  const timeoutRaw = Number(src.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(15000, Math.max(300, Math.round(timeoutRaw))) : 2500;
  return {
    enabled,
    mode,
    endpoint,
    apiKey: String(src.apiKey || '').trim(),
    timeoutMs,
    fallbackToBuiltin: src.fallbackToBuiltin !== false,
  };
}

export function getMemoryAdapterContract() {
  return {
    protocol: 'tealbridge-memory-adapter-v1',
    endpoints: [
      {
        action: 'retrieve',
        method: 'POST',
        path: '/retrieve',
        request: {
          chatKey: 'group:123456 | private:987654',
          userId: '123456789',
          query: '当前触发检索的消息正文',
          rawUserText: '原始消息（可选）',
          maxChars: 1000,
          maxItems: 10,
          mode: 'light | deep | full',
        },
        response: {
          ok: true,
          promptText: '可直接拼进提示词的记忆文本（必填）',
          facts: ['可选：命中的事实文本数组'],
          personFacts: ['可选：命中人物印象文本数组'],
          timeFacts: ['可选：命中时间线回忆文本数组'],
          privateNotes: ['可选：私聊专属记忆原文（群聊出站防泄漏护栏用）'],
        },
      },
      {
        action: 'ingest',
        method: 'POST',
        path: '/ingest',
        request: {
          chatKey: 'group:123456 | private:987654',
          userId: '123456789',
          role: 'user | assistant',
          text: '待写入记忆的新鲜对话内容',
          meta: { messageId: '可选' },
        },
        response: { ok: true, stored: 1 },
      },
      {
        action: 'manage',
        method: 'POST',
        path: '/manage',
        request: {
          action: 'list | search | upsert | delete | clear',
          chatKey: '可选作用域',
          query: '可选搜索词',
          item: '可选写入/更新对象',
        },
        response: { ok: true, data: {} },
      },
    ],
  };
}

async function postJsonEndpoint(endpointUrl, pathname, payload, { apiKey = '', timeoutMs = 2500 } = {}) {
  const targetUrl = new URL(pathname, endpointUrl.endsWith('/') ? endpointUrl : `${endpointUrl}/`);
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error(`不支持的记忆接口协议: ${targetUrl.protocol}`);
  }
  const bodyStr = JSON.stringify(payload ?? {});
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(bodyStr),
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const client = targetUrl.protocol === 'https:' ? https : http;
  return await new Promise((resolve, reject) => {
    const req = client.request(
      targetUrl,
      { method: 'POST', headers, timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 2 * 1024 * 1024) {
            req.destroy(new Error('外部记忆响应超过 2MB 限制'));
          }
        });
        res.on('end', () => {
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : {}; } catch {
            reject(new Error(`外部记忆返回非 JSON (HTTP ${res.statusCode})`));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(parsed?.error || `外部记忆接口返回 HTTP ${res.statusCode}`));
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`外部记忆接口超时 (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

export function createMemoryAdapter({ builtin = null, getConfig = () => ({}), log = () => {} } = {}) {
  const stats = {
    externalCalls: 0,
    externalSuccess: 0,
    externalFailures: 0,
    fallbacks: 0,
    lastLatencyMs: null,
    lastError: '',
    lastCallAt: null,
  };

  function currentConfig() {
    return normalizeMemoryAdapterConfig(typeof getConfig === 'function' ? getConfig() : getConfig);
  }

  async function callBuiltinRetrieve(params) {
    if (!builtin || typeof builtin.retrieve !== 'function') {
      return {
        promptText: '',
        facts: [],
        personFacts: [],
        timeFacts: [],
        privateNotes: [],
        injectedItems: 0,
        injectedBareList: [],
      };
    }
    return await builtin.retrieve(params);
  }

  async function retrieve(params = {}) {
    const cfg = currentConfig();
    if (!cfg.enabled || cfg.mode === 'builtin') {
      const res = await callBuiltinRetrieve(params);
      return { ...res, engine: 'builtin', fallbackUsed: false };
    }

    const started = Date.now();
    stats.externalCalls += 1;
    stats.lastCallAt = started;

    let extRes = null;
    try {
      extRes = await postJsonEndpoint(cfg.endpoint, 'retrieve', {
        chatKey: String(params.chatKey || ''),
        userId: String(params.userId || ''),
        query: String(params.query || ''),
        rawUserText: String(params.rawUserText || params.query || ''),
        maxChars: Number(params.maxChars) || 1000,
        maxItems: Number(params.maxItems) || 10,
        mode: String(params.mode || 'full'),
        ...(typeof params.expandQuotes === 'boolean' ? { expandQuotes: params.expandQuotes } : {}),
        ...(params.skipBareTexts instanceof Set || Array.isArray(params.skipBareTexts)
          ? { skipBareTexts: Array.from(params.skipBareTexts).map(String) }
          : (typeof params.skipBareTexts === 'boolean' ? { skipBareTexts: params.skipBareTexts } : {})),
        ...(params.maxCoreItems != null && Number.isFinite(Number(params.maxCoreItems))
          ? { maxCoreItems: Number(params.maxCoreItems) }
          : {}),
      }, { apiKey: cfg.apiKey, timeoutMs: cfg.timeoutMs });

      stats.externalSuccess += 1;
      stats.lastLatencyMs = Date.now() - started;
      stats.lastError = '';
    } catch (error) {
      stats.externalFailures += 1;
      stats.lastLatencyMs = Date.now() - started;
      stats.lastError = error?.message ?? String(error);
      log(`[MemoryAdapter] 外部检索失败 (${cfg.endpoint}): ${stats.lastError}`);

      if (cfg.fallbackToBuiltin) {
        stats.fallbacks += 1;
        const fallbackRes = await callBuiltinRetrieve(params);
        return {
          ...fallbackRes,
          engine: 'builtin-fallback',
          fallbackUsed: true,
          externalError: stats.lastError,
        };
      }
      return {
        promptText: '',
        facts: [],
        personFacts: [],
        timeFacts: [],
        privateNotes: [],
        injectedItems: 0,
        injectedBareList: [],
        engine: 'external-error',
        fallbackUsed: false,
        externalError: stats.lastError,
      };
    }

    const extPrompt = String(extRes?.promptText || '').trim();
    const extItems = Array.isArray(extRes?.facts) ? extRes.facts : [];

    if (cfg.mode === 'hybrid-append') {
      const builtinRes = await callBuiltinRetrieve(params);
      const basePrompt = String(builtinRes?.promptText || '').trim();
      const combinedPrompt = [basePrompt, extPrompt].filter(Boolean).join('\n\n');
      return {
        ...builtinRes,
        promptText: combinedPrompt,
        facts: [...(builtinRes?.facts || []), ...extItems],
        personFacts: [...(builtinRes?.personFacts || []), ...(Array.isArray(extRes?.personFacts) ? extRes.personFacts : [])],
        timeFacts: [...(builtinRes?.timeFacts || []), ...(Array.isArray(extRes?.timeFacts) ? extRes.timeFacts : [])],
        privateNotes: [...(builtinRes?.privateNotes || []), ...(Array.isArray(extRes?.privateNotes) ? extRes.privateNotes : [])],
        injectedItems: (Number(builtinRes?.injectedItems) || 0) + (Number(extRes?.injectedItems) || extItems.length),
        engine: 'hybrid-append',
        fallbackUsed: false,
      };
    }

    return {
      promptText: extPrompt,
      facts: extItems,
      personFacts: Array.isArray(extRes?.personFacts) ? extRes.personFacts : [],
      timeFacts: Array.isArray(extRes?.timeFacts) ? extRes.timeFacts : [],
      privateNotes: Array.isArray(extRes?.privateNotes) ? extRes.privateNotes : [],
      injectedItems: Number(extRes?.injectedItems) || extItems.length || (extPrompt ? 1 : 0),
      injectedBareList: Array.isArray(extRes?.injectedBareList) ? extRes.injectedBareList : [],
      ...(extRes?.quoteExpandedCount !== undefined ? { quoteExpandedCount: Number(extRes.quoteExpandedCount) || 0 } : {}),
      ...(extRes?.foldedCount !== undefined ? { foldedCount: Number(extRes.foldedCount) || 0 } : {}),
      ...(extRes?.timeWindow !== undefined ? { timeWindow: extRes.timeWindow } : {}),
      engine: 'external-http',
      fallbackUsed: false,
    };
  }

  async function ingest(params = {}) {
    const cfg = currentConfig();
    const res = { ok: true, builtinStored: false, externalStored: false };
    if (builtin && typeof builtin.addMemories === 'function' && (!cfg.enabled || cfg.mode !== 'external-http')) {
      if (Array.isArray(params.memories) && params.memories.length) {
        await builtin.addMemories(params.memories);
        res.builtinStored = true;
      }
    }
    if (cfg.enabled && cfg.mode !== 'builtin') {
      try {
        const ext = await postJsonEndpoint(cfg.endpoint, 'ingest', params, {
          apiKey: cfg.apiKey,
          timeoutMs: cfg.timeoutMs,
        });
        res.externalStored = Boolean(ext?.ok !== false);
        res.external = ext;
      } catch (error) {
        stats.lastError = error?.message ?? String(error);
        log(`[MemoryAdapter] 外部写入失败: ${stats.lastError}`);
        if (!res.builtinStored && cfg.fallbackToBuiltin && builtin && typeof builtin.addMemories === 'function' && Array.isArray(params.memories)) {
          await builtin.addMemories(params.memories);
          res.builtinStored = true;
        }
      }
    }
    return res;
  }

  async function manage(params = {}) {
    const cfg = currentConfig();
    if (!cfg.enabled || cfg.mode === 'builtin') {
      return { ok: false, error: '当前为内置记忆模式，请在记忆页面开启外部记忆适配器后调用 manage' };
    }
    return await postJsonEndpoint(cfg.endpoint, 'manage', params, {
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
    });
  }

  function getStatus() {
    const cfg = currentConfig();
    return {
      config: {
        ...cfg,
        apiKey: '',
        hasApiKey: Boolean(cfg.apiKey),
      },
      stats: { ...stats },
      contract: getMemoryAdapterContract(),
    };
  }

  return {
    retrieve,
    ingest,
    manage,
    getStatus,
    getContract: getMemoryAdapterContract,
  };
}

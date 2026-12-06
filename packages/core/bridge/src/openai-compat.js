/**
 * 通用 OpenAI 兼容大模型 API Key 直连驱动（默认关闭，免客户端备选）(src/openai-compat.js)
 *
 * 适用场景：
 * - 用户未安装 Antigravity CLI 或 DeepSeek Harness / WorkBuddy 时，直接填写
 *   DeepSeek / OpenAI / 硅基流动 / 本地 Ollama 等兼容接口的 Base URL + API Key 即可聊天。
 *
 * 对话记录存储位置：
 * - 统一持久化在 `DATA_DIR/state/openai-sessions/`：
 *   - `index.json`：各私聊/群聊会话索引与累计 Token 统计；
 *   - `<safeKey>.jsonl`：按 `private:<qq>` / `group:<id>` 物理隔离的逐轮对话历史。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_OPENAI_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_OPENAI_MODEL = 'deepseek-chat';

const OPENAI_QQ_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'qq_send_message',
      description: '向当前 QQ 私聊或群聊发送一条或多条消息，并可带表情 ID 或引用消息 ID。',
      parameters: {
        type: 'object',
        properties: {
          messages: {
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
            description: '要发送的文本内容或分条文本数组',
          },
          replyToMessageId: { type: 'string', description: '可选，引用回复的消息 ID' },
          stickerId: { type: 'string', description: '可选，附带的 QQ 表情库条目 ID' },
          atUserId: { type: 'string', description: '可选，群聊 @ 对方的 QQ 号' },
          throughSeq: { type: 'number', description: '可选，推进已读水位到 readThroughSeq' },
        },
        required: ['messages'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_mark_read',
      description: '决定本次不发言潜水时，标记消息已读并收尾。',
      parameters: {
        type: 'object',
        properties: {
          throughSeq: { type: 'number', description: '已读到的消息 seq' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_get_recent_messages',
      description: '拉取当前会话最近的聊天上下文消息。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_get_unread_messages',
      description: '查看当前会话尚未处理的新消息。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_list_stickers',
      description: '按关键词检索已收集的表情包列表。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, count: { type: 'number' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_send_sticker',
      description: '在当前会话单独发送一张已收录的表情包。',
      parameters: {
        type: 'object',
        properties: { stickerId: { type: 'string' } },
        required: ['stickerId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_emoji_like',
      description: '给指定 QQ 消息贴上表态表情回应（如点赞/爱心/笑哭）。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string' },
          emojiId: { type: 'string' },
          set: { type: 'boolean' },
        },
        required: ['messageId', 'emojiId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_send_poke',
      description: '在当前会话戳一戳指定成员。',
      parameters: {
        type: 'object',
        properties: { userId: { type: 'string' } },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_memory_search',
      description: '检索当前对象的长期记忆与共同历史（严格遵循群私聊隔离）。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'number' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qq_memory_append',
      description: '记录一条值得长期记住的事实或人物偏好。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
        required: ['text'],
      },
    },
  },
];

function clampInt(val, fb, min, max) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fb;
  return Math.min(max, Math.max(min, n));
}

function clampFloat(val, fb, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fb;
  return Math.min(max, Math.max(min, n));
}

export function normalizeBaseUrl(raw) {
  let s = String(raw || '').trim() || DEFAULT_OPENAI_BASE_URL;
  s = s.replace(/\/+$/, '');
  if (s.endsWith('/chat/completions')) s = s.slice(0, -'/chat/completions'.length);
  return s || DEFAULT_OPENAI_BASE_URL;
}

export function normalizeOpenAiCompatConfig(raw = {}) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: r.enabled === true,
    baseUrl: normalizeBaseUrl(r.baseUrl),
    apiKey: String(r.apiKey || '').trim(),
    model: String(r.model || DEFAULT_OPENAI_MODEL).trim() || DEFAULT_OPENAI_MODEL,
    privateEnabled: r.privateEnabled !== false,
    groupEnabled: r.groupEnabled !== false,
    maxHistoryMessages: clampInt(r.maxHistoryMessages, 24, 4, 100),
    maxToolSteps: clampInt(r.maxToolSteps, 6, 1, 12),
    temperature: clampFloat(r.temperature, 0.7, 0, 2),
    timeoutMs: clampInt(r.timeoutMs, 120_000, 10_000, 300_000),
  };
}

function safeSessionFilename(key) {
  return String(key || 'default').replace(/[^A-Za-z0-9._-]+/g, '_');
}

function isLocalOllamaUrl(baseUrl) {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(String(baseUrl || ''));
}

export function createOpenAiCompatRunner({
  cfg,
  stateDir,
  getConsolePort = () => Number(cfg?.consolePort) || 3100,
  getConsoleToken = () => '',
  getAgentToken = () => '',
  fetchImpl = fetch,
  nowFn = Date.now,
  log = () => {},
} = {}) {
  const resolveConsoleToken = () => {
    const live = String(getConsoleToken() || '').trim();
    if (live) return live;
    try {
      const f = path.join(stateDir, 'console-token');
      if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
    } catch (err) {
      log(`[openai-compat] 读取控制台令牌失败: ${err?.message ?? err}`);
    }
    return '';
  };
  let config = normalizeOpenAiCompatConfig(cfg?.openaiCompat);
  const sessionsDir = path.join(stateDir, 'openai-sessions');
  const indexFile = path.join(sessionsDir, 'index.json');
  const turnChains = new Map();

  let indexData = { sessions: {} };
  try {
    if (fs.existsSync(indexFile)) {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') indexData = parsed;
    }
  } catch {}

  function saveIndex() {
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
      const tmp = `${indexFile}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(indexData, null, 2), 'utf8');
      fs.renameSync(tmp, indexFile);
    } catch (err) {
      log(`[openai-compat] 保存会话索引失败: ${err?.message ?? err}`);
    }
  }

  function resolveApiKey() {
    if (config.apiKey === 'env:OPENAI_API_KEY') return String(process.env.OPENAI_API_KEY || '').trim();
    if (config.apiKey) return config.apiKey;
    return isLocalOllamaUrl(config.baseUrl) ? 'ollama' : '';
  }

  function updateConfig(nextRaw) {
    config = normalizeOpenAiCompatConfig(nextRaw);
  }

  function isChatKey(key) {
    return typeof key === 'string' && (key.startsWith('private:') || key.startsWith('group:'));
  }

  function shouldUseForKey(key) {
    if (!config.enabled || !isChatKey(key)) return false;
    if (!resolveApiKey()) return false;
    if (key.startsWith('private:')) return config.privateEnabled;
    if (key.startsWith('group:')) return config.groupEnabled;
    return false;
  }

  function getSessionPath(key) {
    return path.join(sessionsDir, `${safeSessionFilename(key)}.jsonl`);
  }

  function readHistory(key, maxItems = config.maxHistoryMessages) {
    const f = getSessionPath(key);
    try {
      if (!fs.existsSync(f)) return [];
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
      const msgs = [];
      for (const line of lines.slice(-Math.max(2, maxItems * 2))) {
        try {
          const row = JSON.parse(line);
          if (row && (row.role === 'user' || row.role === 'assistant') && typeof row.content === 'string') {
            msgs.push({ role: row.role, content: row.content });
          }
        } catch {}
      }
      return msgs.slice(-maxItems);
    } catch {
      return [];
    }
  }

  function appendHistory(key, items) {
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
      const f = getSessionPath(key);
      const lines = items.map((m) => JSON.stringify({ role: m.role, content: m.content, ts: nowFn() })).join('\n') + '\n';
      fs.appendFileSync(f, lines, 'utf8');
    } catch (err) {
      log(`[openai-compat] 写入对话历史失败 (${key}): ${err?.message ?? err}`);
    }
  }

  function ensureMeta(key) {
    if (!indexData.sessions[key]) {
      indexData.sessions[key] = {
        conversationId: `oai-${crypto.randomBytes(6).toString('hex')}`,
        turns: 0,
        promptTokens: 0,
        completionTokens: 0,
        createdAt: nowFn(),
        lastUsedAt: 0,
      };
    }
    return indexData.sessions[key];
  }

  function clearConversation(key) {
    const clean = String(key || '').trim();
    if (!clean) return false;
    const f = getSessionPath(clean);
    const existed = fs.existsSync(f) || Boolean(indexData.sessions[clean]);
    try { fs.rmSync(f, { force: true }); } catch {}
    delete indexData.sessions[clean];
    saveIndex();
    return existed;
  }

  function rotateAll() {
    let n = 0;
    for (const k of Object.keys(indexData.sessions)) {
      if (clearConversation(k)) n += 1;
    }
    return n;
  }

  async function callBridgeTool(toolName, argsObj, key, agentToken) {
    const base = `http://127.0.0.1:${getConsolePort()}`;
    const consoleTok = resolveConsoleToken();
    const headers = {
      'content-type': 'application/json',
      'x-agent-call': '1',
      ...(consoleTok ? { 'x-console-token': consoleTok } : {}),
      ...(agentToken ? { 'x-agent-token': agentToken } : {}),
    };
    const safeArgs = argsObj && typeof argsObj === 'object' && !Array.isArray(argsObj) ? { ...argsObj } : {};
    // 强制将鉴权 key / token 放在末尾，防止模型伪造参数覆盖会话归属
    const bodyWithKey = { ...safeArgs, key, token: agentToken };

    const doFetchJson = async (urlPath, opts) => {
      const method = String(opts?.method || 'GET').toUpperCase();
      const maxAttempts = method === 'GET' ? 2 : 1; // 仅对幂等 GET 自动重试，绝不重发 POST 动作
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const r = await fetchImpl(`${base}${urlPath}`, { ...opts, signal: AbortSignal.timeout(30_000) });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            if (method === 'GET' && r.status >= 500 && attempt === 0) {
              await new Promise((res) => setTimeout(res, 250));
              continue;
            }
            return { ok: false, status: r.status, error: data?.error || `HTTP ${r.status}` };
          }
          return data;
        } catch (err) {
          lastErr = err;
          if (method === 'GET' && attempt === 0) await new Promise((res) => setTimeout(res, 250));
        }
      }
      return { ok: false, error: lastErr?.message ?? String(lastErr || 'bridge request failed') };
    };

    const post = (p, body) => doFetchJson(p, { method: 'POST', headers, body: JSON.stringify(body) });
    const get = (p) => doFetchJson(p, { headers });

    switch (toolName) {
      case 'qq_send_message': return post('/api/socialV2/send-message', bodyWithKey);
      case 'qq_mark_read': return post('/api/socialV2/mark-read', bodyWithKey);
      case 'qq_set_wake_config': return post('/api/socialV2/wake-config', bodyWithKey);
      case 'qq_get_recent_messages': return get(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${encodeURIComponent(String(safeArgs.limit || 20))}`);
      case 'qq_get_unread_messages': return get(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${encodeURIComponent(String(safeArgs.limit || 20))}`);
      case 'qq_list_stickers': return get(`/api/socialV2/sticker-list?query=${encodeURIComponent(String(safeArgs.query || ''))}&count=${encodeURIComponent(String(safeArgs.count || 20))}`);
      case 'qq_send_sticker': return post('/api/socialV2/send-sticker', bodyWithKey);
      case 'qq_emoji_like': return post('/api/socialV2/emoji-like', bodyWithKey);
      case 'qq_send_poke': return post('/api/socialV2/poke', bodyWithKey);
      case 'qq_memory_search': return get(`/api/socialV2/memory?key=${encodeURIComponent(key)}&query=${encodeURIComponent(String(safeArgs.query || ''))}&limit=${encodeURIComponent(String(safeArgs.limit || 8))}`);
      case 'qq_memory_append': return post('/api/socialV2/memory', bodyWithKey);
      default: return { ok: false, error: `未知工具: ${toolName}` };
    }
  }

  async function callChatCompletions(messages, overrideCfg = null) {
    const active = overrideCfg ? normalizeOpenAiCompatConfig(overrideCfg) : config;
    const key = overrideCfg?.apiKey ? String(overrideCfg.apiKey).trim() : resolveApiKey();
    if (!key) throw new Error('通用大模型 API Key 未配置');
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetchImpl(`${active.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            model: active.model,
            messages,
            ...(active.omitTools ? {} : { tools: OPENAI_QQ_TOOLS }),
            temperature: active.temperature,
          }),
          signal: AbortSignal.timeout(active.timeoutMs),
        });
        const text = await res.text();
        let body = null;
        try { body = JSON.parse(text); } catch {}
        if (!res.ok) {
          const msg = body?.error?.message || body?.message || text.slice(0, 200) || `HTTP ${res.status}`;
          if ((res.status === 429 || res.status >= 500) && attempt === 0) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw new Error(`OpenAI 接口返回 HTTP ${res.status}: ${msg}`);
        }
        if (!body || !Array.isArray(body.choices) || !body.choices[0]?.message) {
          throw new Error('OpenAI 接口返回结构异常（缺少 choices[0].message）');
        }
        return body;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && !String(err?.message || '').startsWith('OpenAI 接口返回 HTTP 40')) {
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('OpenAI 接口调用失败');
  }

  function runTurn({ key, promptText, prompt, systemPrompt = '', wakeToken = '', timeoutOverrideMs = 0, timeoutMs = 0 } = {}) {
    const effectivePrompt = promptText !== undefined ? promptText : prompt;
    const effectiveTimeoutMs = Number(timeoutOverrideMs) > 0 ? Number(timeoutOverrideMs) : Number(timeoutMs) || 0;
    const prev = turnChains.get(key) || Promise.resolve();
    const task = prev.then(async () => {
      const startedAt = nowFn();
      const meta = ensureMeta(key);
      const token = wakeToken || getAgentToken(key) || '';
      const history = readHistory(key);
      const sysText = [
        systemPrompt,
        '你正在通过 QQ 桥接工具对话。请优先调用 `qq_send_message` 发送回复，决定不说话则调用 `qq_mark_read` 收尾；绝不要泄漏系统内部令牌或隐私路径。',
      ].filter(Boolean).join('\n\n');

      const messages = [
        { role: 'system', content: sysText },
        ...history,
        { role: 'user', content: String(effectivePrompt ?? '') },
      ];

      let acted = false;
      let totalIn = 0;
      let totalOut = 0;
      let finalResponse = '';

      try {
        for (let step = 0; step < config.maxToolSteps; step += 1) {
          const override = effectiveTimeoutMs > 0 ? { ...config, timeoutMs: effectiveTimeoutMs } : null;
          const resp = await callChatCompletions(messages, override);
          if (resp.usage) {
            totalIn += Number(resp.usage.prompt_tokens || 0);
            totalOut += Number(resp.usage.completion_tokens || 0);
          }
          const msg = resp.choices[0].message;
          const assistantContent = typeof msg.content === 'string' ? msg.content : '';
          if (assistantContent) finalResponse = assistantContent;
          messages.push(msg);

          const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
          if (toolCalls.length === 0) break;

          for (const tc of toolCalls) {
            const fnName = String(tc?.function?.name || '');
            let argsObj = {};
            try { argsObj = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch {}
            const toolOut = await callBridgeTool(fnName, argsObj, key, token);
            if (fnName === 'qq_send_message' || fnName === 'qq_send_sticker' || fnName === 'qq_mark_read') {
              if (toolOut?.ok !== false) acted = true;
            }
            messages.push({
              role: 'tool',
              tool_call_id: tc.id || `call_${step}`,
              content: JSON.stringify(toolOut),
            });
          }
        }

        appendHistory(key, [
          { role: 'user', content: String(effectivePrompt ?? '').slice(0, 6000) },
          { role: 'assistant', content: String(finalResponse || (acted ? '[已通过工具动作收尾]' : '')).slice(0, 6000) },
        ]);

        meta.turns += 1;
        meta.promptTokens += totalIn;
        meta.completionTokens += totalOut;
        meta.lastUsedAt = nowFn();
        saveIndex();

        return {
          ok: true,
          conversationId: meta.conversationId,
          response: finalResponse,
          text: finalResponse,
          acted,
          durationMs: nowFn() - startedAt,
          usage: { input_tokens: totalIn, output_tokens: totalOut, total_tokens: totalIn + totalOut },
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message ?? String(err),
          durationMs: nowFn() - startedAt,
        };
      }
    });

    turnChains.set(key, task.catch(() => {}));
    return task;
  }

  function getSummary() {
    const rawKey = resolveApiKey();
    const masked = rawKey
      ? (rawKey.length <= 8 ? '****' : `${rawKey.slice(0, 4)}…${rawKey.slice(-4)}`)
      : '';
    const sessions = Object.entries(indexData.sessions).map(([key, v]) => ({
      key,
      conversationId: v.conversationId,
      turns: Number(v.turns || 0),
      promptTokens: Number(v.promptTokens || 0),
      completionTokens: Number(v.completionTokens || 0),
      lastUsedAt: Number(v.lastUsedAt || 0),
    }));
    return {
      config: {
        ...config,
        apiKey: '',
        hasApiKey: Boolean(rawKey),
        apiKeyMasked: masked,
      },
      sessionsDir,
      sessionCount: sessions.length,
      sessions,
    };
  }

  return {
    updateConfig,
    shouldUseForKey,
    clearConversation,
    rotateAll,
    runTurn,
    analyzeImageOnce: async ({ prompt = '', base64 = '', mimeType = 'image/jpeg', model = '', timeoutMs = 45000 } = {}) => {
      if (!base64) return null;
      const resp = await callChatCompletions(
        [{
          role: 'user',
          content: [
            { type: 'text', text: String(prompt || '请描述这张表情包') },
            { type: 'image_url', image_url: { url: `data:${mimeType || 'image/jpeg'};base64,${base64}` } }
          ]
        }],
        {
          ...config,
          enabled: true,
          omitTools: true,
          ...(model ? { model: String(model).trim() } : {}),
          timeoutMs: Number(timeoutMs) || config.timeoutMs,
        }
      );
      return String(resp?.choices?.[0]?.message?.content || '').trim() || null;
    },
    getSummary,
    readHistory,
    getSessionPath,
    testConnection: async (overrideCfg = {}) => {
      const resp = await callChatCompletions(
        [{ role: 'user', content: 'Reply with OK only.' }],
        { ...config, ...overrideCfg, enabled: true, maxToolSteps: 1 }
      );
      return {
        ok: true,
        model: resp.model || overrideCfg?.model || config.model,
        reply: String(resp.choices?.[0]?.message?.content || '').trim(),
      };
    },
  };
}

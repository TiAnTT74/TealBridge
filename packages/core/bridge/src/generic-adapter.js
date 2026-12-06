/**
 * 通用中立标准 Webhook / WebSocket 桥接通道 (src/generic-adapter.js)
 *
 * 设计原则：
 * 1. 100% 平台中立标准 JSON 协议（channelId / threadId / senderId / senderName / text / replyTo / isGroup），
 *    不含任何特定第三方平台的私有字段或逆向协议；
 * 2. 独立安全边界：使用专属 Bearer Token（与控制台 consoleToken 物理隔离），默认关闭（enabled: false）；
 *    外部接入端仅可收发受控纯文本与表情建议，绝无权触碰任何控制台管理接口；
 * 3. 零外部依赖：基于 Node.js 原生 crypto/socket 实现标准 RFC 6455 双向 WebSocket 升级与帧收发，
 *    同时原生支持同步 HTTP POST Webhook（POST /api/generic/v1/message）。
 */

import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 1024 * 1024; // 1 MiB 单帧安全上限

export const DEFAULT_GENERIC_CHANNEL_CONFIG = Object.freeze({
  enabled: false,
  token: '',
  wsPath: '/generic/v1/ws',
  allowChannels: [],
  allowAllChannels: false,
  maxRequestsPerMinute: 20,
  injectSharedMemoryPublic: true,
  replyTimeoutMs: 120000,
});

export function normalizeGenericChannelConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawPath = String(src.wsPath || DEFAULT_GENERIC_CHANNEL_CONFIG.wsPath).trim();
  const wsPath = (rawPath.startsWith('/') ? rawPath : `/${rawPath}`).replace(/\/+$/, '') || '/generic/v1/ws';
  const rawAllow = Array.isArray(src.allowChannels)
    ? src.allowChannels
    : (typeof src.allowChannels === 'string' ? src.allowChannels.split(/[,，\n\s]+/) : []);
  const allowChannels = [...new Set(rawAllow.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 200);
  const clamp = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  return {
    enabled: src.enabled === true,
    token: String(src.token || '').trim().slice(0, 128),
    wsPath,
    allowChannels,
    allowAllChannels: src.allowAllChannels === true,
    maxRequestsPerMinute: clamp(src.maxRequestsPerMinute, DEFAULT_GENERIC_CHANNEL_CONFIG.maxRequestsPerMinute, 1, 120),
    injectSharedMemoryPublic: src.injectSharedMemoryPublic !== undefined ? Boolean(src.injectSharedMemoryPublic) : true,
    replyTimeoutMs: clamp(src.replyTimeoutMs, DEFAULT_GENERIC_CHANNEL_CONFIG.replyTimeoutMs, 10000, 300000),
  };
}

function timingSafeTokenEq(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function cleanId(raw, maxLen = 64) {
  const s = String(raw ?? '').trim().replace(/[^\w.:-]/g, '_');
  return s.slice(0, maxLen);
}

function cleanSingleLine(raw, maxLen = 80) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function normalizeGenericMessagePayload(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('请求体必须是 JSON 对象');
  }
  const channelId = cleanId(body.channelId ?? body.channel_id ?? '', 64);
  if (!channelId) {
    throw new Error('channelId 不能为空（仅允许字母、数字、点、横线、冒号与下划线）');
  }
  const threadId = cleanId(body.threadId ?? body.thread_id ?? '', 64);
  const senderId = cleanId(body.senderId ?? body.sender_id ?? '', 64);
  const senderName = cleanSingleLine(body.senderName ?? body.sender_name ?? senderId ?? '外部用户', 64) || '外部用户';
  const replyTo = cleanId(body.replyTo ?? body.reply_to ?? '', 96);
  const text = String(body.text ?? body.message ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!text) {
    throw new Error('text 不能为空');
  }
  if (text.length > 4000) {
    throw new Error('text 长度不能超过 4000 字符');
  }
  const isGroup = body.isGroup !== undefined ? Boolean(body.isGroup) : true;
  const timeoutMsRaw = Number(body.timeoutMs ?? body.timeout_ms);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 5000
    ? Math.min(300000, Math.round(timeoutMsRaw))
    : 0;
  return {
    channelId,
    threadId,
    senderId,
    senderName,
    replyTo,
    text,
    isGroup,
    timeoutMs,
    sessionKey: threadId ? `ext:${channelId}:${threadId}` : `ext:${channelId}`,
  };
}

/** 编码 RFC 6455 服务端发往客户端的无掩码 WebSocket 帧 */
function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    return true;
  } catch {
    return false;
  }
}

/**
 * 创建通用标准桥接通道管理器（同时服务 HTTP Webhook 与双向 WebSocket）
 */
export function createGenericChannelAdapter({
  getConfig = () => DEFAULT_GENERIC_CHANNEL_CONFIG,
  onMessage = async () => ({ ok: false, error: '未绑定消息处理器' }),
  log = () => {},
} = {}) {
  const wsClients = new Set();
  const rateBuckets = new Map(); // channelId -> number[]

  function extractRequestToken(req, urlObj) {
    const auth = String(req?.headers?.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) {
      return auth.replace(/^Bearer\s+/i, '').trim();
    }
    const headerTok = String(req?.headers?.['x-channel-token'] || '').trim();
    if (headerTok) return headerTok;
    return String(urlObj?.searchParams?.get('token') || '').trim();
  }

  function authenticate(req, urlObj) {
    const cfg = normalizeGenericChannelConfig(getConfig());
    if (!cfg.enabled) {
      return { ok: false, status: 503, error: '通用标准桥接接口当前未启用，请在控制台「机器人接入」页开启' };
    }
    if (!cfg.token || cfg.token.length < 16) {
      return { ok: false, status: 503, error: '通用标准桥接接口尚未配置安全接入令牌（需至少 16 位）' };
    }
    const supplied = extractRequestToken(req, urlObj);
    if (!supplied || !timingSafeTokenEq(supplied, cfg.token)) {
      return { ok: false, status: 401, error: '未授权：请提供有效的 Bearer Token（Authorization: Bearer <token>）' };
    }
    return { ok: true, config: cfg };
  }

  function checkChannelAndRate(channelId, cfg) {
    if (!cfg.allowAllChannels) {
      const allowed = cfg.allowChannels.length > 0
        && cfg.allowChannels.some((rule) => channelId === rule || channelId.startsWith(`${rule}:`));
      if (!allowed) {
        return { ok: false, status: 403, error: `频道 "${channelId}" 未在 allowChannels 白名单内（默认 fail-closed 拦截）` };
      }
    }
    const now = Date.now();
    // 清理过期桶并检查全局总限流（防止攻击者不断更换 channelId 绕过单频道限流）
    if (rateBuckets.size > 256) {
      for (const [k, arr] of rateBuckets.entries()) {
        const alive = arr.filter((t) => now - t < 60_000);
        if (alive.length === 0) rateBuckets.delete(k);
        else rateBuckets.set(k, alive);
      }
    }
    const globalLimit = Math.max(cfg.maxRequestsPerMinute * 4, cfg.maxRequestsPerMinute);
    const globalBucket = (rateBuckets.get('sys:_global') || []).filter((t) => now - t < 60_000);
    if (globalBucket.length >= globalLimit) {
      return { ok: false, status: 429, error: `通用通道全局请求过于频繁（上限 ${globalLimit} 次/分钟）` };
    }
    const chBucketKey = `ch:${channelId}`;
    const bucket = (rateBuckets.get(chBucketKey) || []).filter((t) => now - t < 60_000);
    if (bucket.length >= cfg.maxRequestsPerMinute) {
      return { ok: false, status: 429, error: `频道 "${channelId}" 请求过于频繁（上限 ${cfg.maxRequestsPerMinute} 次/分钟）` };
    }
    globalBucket.push(now);
    rateBuckets.set('sys:_global', globalBucket);
    bucket.push(now);
    rateBuckets.set(chBucketKey, bucket);
    return { ok: true };
  }

  async function dispatchIncoming(rawBody, cfg) {
    const payload = normalizeGenericMessagePayload(rawBody);
    const gate = checkChannelAndRate(payload.channelId, cfg);
    if (!gate.ok) {
      return { ok: false, status: gate.status, error: gate.error };
    }
    const startedAt = Date.now();
    const res = await onMessage(payload, cfg);
    const elapsedMs = Date.now() - startedAt;
    if (!res || res.ok === false) {
      return {
        ok: false,
        status: Number(res?.status) || 500,
        error: String(res?.error || '处理外部消息失败'),
        elapsedMs,
      };
    }
    return {
      ok: true,
      status: 200,
      channelId: payload.channelId,
      threadId: payload.threadId || undefined,
      replyTo: payload.replyTo || undefined,
      replyText: String(res.replyText || ''),
      segments: Array.isArray(res.segments) ? res.segments : (res.replyText ? [String(res.replyText)] : []),
      silent: Boolean(res.silent),
      elapsedMs,
    };
  }

  /**
   * 处理 HTTP POST /api/generic/v1/message 同步请求
   */
  async function handleHttpMessage(req, res, urlObj, readBodyFn, sendJsonFn) {
    const auth = authenticate(req, urlObj);
    if (!auth.ok) {
      sendJsonFn({ ok: false, error: auth.error }, auth.status);
      return;
    }
    let body;
    try {
      body = await readBodyFn();
    } catch (err) {
      sendJsonFn({ ok: false, error: `JSON 解析失败: ${err?.message ?? err}` }, 400);
      return;
    }
    try {
      const result = await dispatchIncoming(body, auth.config);
      const { status, ...rest } = result;
      sendJsonFn(rest, status || (rest.ok ? 200 : 400));
    } catch (err) {
      sendJsonFn({ ok: false, error: err?.message ?? String(err) }, 400);
    }
  }

  /**
   * 处理 RFC 6455 双向标准 WebSocket 升级（默认路径 /generic/v1/ws）
   * @returns {boolean} 是否已接管该升级请求
   */
  function handleUpgrade(req, socket, head) {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return false;
    }
    const cfg = normalizeGenericChannelConfig(getConfig());
    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== cfg.wsPath) return false;

    const originHdr = String(req?.headers?.origin || '').trim();
    if (originHdr) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nForbidden Origin\r\n'); } catch {}
      socket.destroy();
      return true;
    }

    const auth = authenticate(req, urlObj);
    if (!auth.ok) {
      const statusText = auth.status === 401 ? 'Unauthorized' : 'Service Unavailable';
      try {
        socket.write(`HTTP/1.1 ${auth.status} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${auth.error}`);
      } catch {}
      socket.destroy();
      return true;
    }

    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (!wsKey) {
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nMissing Sec-WebSocket-Key'); } catch {}
      socket.destroy();
      return true;
    }

    const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    wsClients.add(socket);
    log(`[generic-ws] 外部标准桥接客户端已连入 (当前在线 ${wsClients.size})`);
    sendWsJson(socket, { type: 'connected', protocol: 'open-generic-v1', time: Date.now() });

    let recvBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

    const processFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_FRAME_BYTES) {
          socket.destroy();
          return;
        }

        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const rawPayload = Buffer.from(recvBuf.subarray(offset, offset + payloadLen));
        recvBuf = recvBuf.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < rawPayload.length; i += 1) {
            rawPayload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          try { socket.write(encodeWsFrame(0xa, rawPayload)); } catch {}
          continue;
        }
        if (opcode !== 0x1) continue;

        let msg;
        try {
          msg = JSON.parse(rawPayload.toString('utf8'));
        } catch {
          sendWsJson(socket, { type: 'error', ok: false, error: '无效的 JSON 消息体' });
          continue;
        }

        const reqId = msg?.requestId != null ? String(msg.requestId) : undefined;
        if (msg?.type === 'ping') {
          sendWsJson(socket, { type: 'pong', ...(reqId ? { requestId: reqId } : {}), time: Date.now() });
          continue;
        }
        if (msg?.type === 'message' || msg?.channelId || msg?.channel_id) {
          const liveCfg = normalizeGenericChannelConfig(getConfig());
          if (!liveCfg.enabled) {
            sendWsJson(socket, { type: 'reply', ...(reqId ? { requestId: reqId } : {}), ok: false, error: '通用标准桥接接口已关闭' });
            continue;
          }
          void dispatchIncoming(msg, liveCfg)
            .then((result) => {
              const { status: _st, ...rest } = result;
              sendWsJson(socket, { type: 'reply', ...(reqId ? { requestId: reqId } : {}), ...rest });
            })
            .catch((err) => {
              sendWsJson(socket, {
                type: 'reply',
                ...(reqId ? { requestId: reqId } : {}),
                ok: false,
                error: err?.message ?? String(err),
              });
            });
        }
      }
    };

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length > MAX_WS_FRAME_BYTES * 2) {
        socket.destroy();
        return;
      }
      processFrames();
    });
    const cleanup = () => {
      if (wsClients.delete(socket)) {
        log(`[generic-ws] 外部标准桥接客户端已断开 (当前在线 ${wsClients.size})`);
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    if (recvBuf.length > 0) processFrames();
    return true;
  }

  function closeAllClients() {
    for (const s of [...wsClients]) {
      try { s.destroy(); } catch {}
    }
    wsClients.clear();
  }

  return {
    handleHttpMessage,
    handleUpgrade,
    closeAllClients,
    getClientCount: () => wsClients.size,
  };
}

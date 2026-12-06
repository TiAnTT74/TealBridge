/**
 * 可插拔多协议渠道抽象层 (src/channel-adapter.js)
 *
 * 将「核心聊天大脑」与底层即时通讯传输协议解耦，支持四种渠道真实收发：
 * - onebot-v11      : 标准 OneBot v11（ws-reverse / ws / hybrid，适配 NapCat / Lagrange / LLOneBot / SnowLuma 等）
 * - generic-webhook : 中立标准 HTTP Webhook + RFC 6455 WebSocket
 * - satori-v1       : Satori v1 跨平台标准协议（入站 Webhook POST /api/channels/satori/webhook + 出站 POST /v1/message.create）
 * - qq-official     : 腾讯官方 QQ Bot OpenAPI v2（Ed25519 Challenge/验签 Webhook POST /api/channels/qqbot/webhook + AccessToken 出站发送）
 */

import crypto from 'node:crypto';
import { DEFAULT_GENERIC_CHANNEL_CONFIG, normalizeGenericChannelConfig } from './generic-adapter.js';

export const CHANNEL_PROTOCOLS = Object.freeze([
  'onebot-v11',
  'generic-webhook',
  'satori-v1',
  'qq-official',
]);

export const DEFAULT_CHANNELS_CONFIG = Object.freeze({
  activeProtocol: 'onebot-v11',
  satori: {
    enabled: false,
    apiBase: 'http://127.0.0.1:5500',
    token: '',
    webhookSecret: '',
    platform: 'qq',
    selfId: '',
    allowChannels: [],
  },
  qqOfficial: {
    enabled: false,
    appId: '',
    clientSecret: '',
    sandbox: false,
    allowChannels: [],
  },
});

export function normalizeChannelsConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const satoriRaw = src.satori && typeof src.satori === 'object' ? src.satori : {};
  const qqRaw = src.qqOfficial && typeof src.qqOfficial === 'object' ? src.qqOfficial : {};
  const parseAllowList = (v) => {
    const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,，\n\s]+/) : []);
    return [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 200);
  };
  return {
    activeProtocol: CHANNEL_PROTOCOLS.includes(src.activeProtocol) ? src.activeProtocol : 'onebot-v11',
    satori: {
      enabled: satoriRaw.enabled === true,
      apiBase: String(satoriRaw.apiBase || DEFAULT_CHANNELS_CONFIG.satori.apiBase).trim().replace(/\/+$/, ''),
      token: String(satoriRaw.token || '').trim().slice(0, 128),
      webhookSecret: String(satoriRaw.webhookSecret || '').trim().slice(0, 128),
      platform: String(satoriRaw.platform || 'qq').trim().slice(0, 32) || 'qq',
      selfId: String(satoriRaw.selfId || '').trim().slice(0, 64),
      allowChannels: parseAllowList(satoriRaw.allowChannels),
    },
    qqOfficial: {
      enabled: qqRaw.enabled === true,
      appId: String(qqRaw.appId || '').trim().slice(0, 64),
      clientSecret: String(qqRaw.clientSecret || '').trim().slice(0, 128),
      sandbox: qqRaw.sandbox === true,
      allowChannels: parseAllowList(qqRaw.allowChannels),
    },
  };
}

function timingSafeStrEq(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Ed25519 PKCS#8 DER prefix (RFC 8410) + 32-byte seed = 48-byte private key
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function deriveQqOfficialEd25519Keys(clientSecret) {
  const sec = String(clientSecret || '').trim();
  if (!sec) throw new Error('腾讯官方 QQ Bot 缺少 clientSecret');
  let seedStr = sec;
  while (Buffer.byteLength(seedStr, 'utf8') < 32) seedStr += sec;
  const seed = Buffer.from(seedStr, 'utf8').subarray(0, 32);
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

export function verifyQqOfficialWebhookChallenge(payload = {}, clientSecret = '') {
  const d = payload?.d && typeof payload.d === 'object' ? payload.d : payload;
  const plainToken = String(d?.plain_token || '').trim();
  const eventTs = String(d?.event_ts ?? '').trim();
  if (!plainToken || !eventTs) {
    throw new Error('缺少 plain_token 或 event_ts 参数');
  }
  const { privateKey } = deriveQqOfficialEd25519Keys(clientSecret);
  const msg = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  const signature = crypto.sign(null, msg, privateKey).toString('hex');
  return { plain_token: plainToken, signature };
}

export function verifyQqOfficialWebhookSignature(
  headers = {},
  rawBodyBuf,
  clientSecret = '',
  { maxSkewSec = 300, nowSec = Math.floor(Date.now() / 1000) } = {},
) {
  const sigHex = String(headers['x-signature-ed25519'] || '').trim();
  const ts = String(headers['x-signature-timestamp'] || '').trim();
  if (!sigHex || !ts || !/^[0-9a-fA-F]{128}$/.test(sigHex) || !/^\d{9,13}$/.test(ts)) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || (maxSkewSec > 0 && Math.abs(nowSec - tsNum) > maxSkewSec)) {
    return false;
  }
  try {
    const { publicKey } = deriveQqOfficialEd25519Keys(clientSecret);
    const bodyBuf = Buffer.isBuffer(rawBodyBuf) ? rawBodyBuf : Buffer.from(String(rawBodyBuf || ''), 'utf8');
    const msg = Buffer.concat([Buffer.from(ts, 'utf8'), bodyBuf]);
    return crypto.verify(null, msg, publicKey, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

/**
 * 将不同协议的原始事件归一化为统一消息模型：
 * { protocol, isGroup, channelId, groupId, userId, senderName, messageId, text, replyTo }
 */
export function normalizeChannelInbound(protocol, payload = {}) {
  const proto = String(protocol || 'onebot-v11').toLowerCase();
  if (proto === 'generic-webhook' || proto === 'generic') {
    const channelId = String(payload.channelId || payload.channel_id || '').trim();
    return {
      protocol: 'generic-webhook',
      isGroup: payload.isGroup !== undefined ? Boolean(payload.isGroup) : true,
      channelId,
      groupId: payload.isGroup !== false ? channelId : '',
      userId: String(payload.senderId || payload.sender_id || 'external').trim(),
      senderName: String(payload.senderName || payload.sender_name || '外部用户').trim(),
      messageId: String(payload.replyTo || payload.reply_to || '').trim(),
      text: String(payload.text || payload.message || '').trim(),
      raw: payload,
    };
  }
  if (proto === 'satori-v1' || proto === 'satori') {
    const ch = payload.channel && typeof payload.channel === 'object' ? payload.channel : {};
    const usr = payload.user && typeof payload.user === 'object' ? payload.user : {};
    const msg = payload.message && typeof payload.message === 'object' ? payload.message : {};
    const channelId = String(ch.id || payload.channelId || '').trim();
    const isGroup = Number(ch.type) !== 1; // Satori: 0=TEXT(group), 1=DIRECT
    const rawContent = String(msg.content || payload.content || payload.text || '');
    const cleanText = rawContent.replace(/<at\b[^>]*\/?>/gi, '').replace(/<\/at>/gi, '').trim();
    return {
      protocol: 'satori-v1',
      isGroup,
      channelId,
      groupId: isGroup ? channelId : '',
      userId: String(usr.id || payload.userId || '').trim(),
      senderName: String(usr.nick || usr.name || usr.id || 'Satori用户').trim(),
      messageId: String(msg.id || payload.messageId || '').trim(),
      text: cleanText,
      raw: payload,
    };
  }
  if (proto === 'qq-official') {
    const d = payload.d && typeof payload.d === 'object' ? payload.d : payload;
    const evType = String(payload?.t || '').toUpperCase();
    const targetType = d.group_openid
      ? 'group'
      : (evType === 'DIRECT_MESSAGE_CREATE'
          ? 'guild-dm'
          : (d.channel_id ? 'channel' : (d.guild_id ? 'guild-dm' : 'user')));
    const isGroup = targetType === 'group' || targetType === 'channel';
    const channelId = String(d.group_openid || d.channel_id || d.guild_id || d.author?.user_openid || d.author?.id || '').trim();
    const cleanText = String(d.content || '').replace(/<@![A-Za-z0-9_]+>/g, '').trim();
    return {
      protocol: 'qq-official',
      targetType,
      guildId: String(d.guild_id || '').trim(),
      isGroup,
      channelId,
      groupId: isGroup ? channelId : '',
      userId: String(d.author?.member_openid || d.author?.user_openid || d.author?.id || '').trim(),
      senderName: String(d.author?.username || d.author?.member_openid || d.author?.user_openid || 'QQ用户').trim(),
      messageId: String(d.id || '').trim(),
      text: cleanText,
      raw: payload,
    };
  }
  // 默认按标准 OneBot v11
  const isGroup = payload.message_type === 'group' || Boolean(payload.group_id);
  const channelId = String(isGroup ? (payload.group_id ?? '') : (payload.user_id ?? '')).trim();
  return {
    protocol: 'onebot-v11',
    isGroup,
    channelId,
    groupId: isGroup ? channelId : '',
    userId: String(payload.user_id ?? '').trim(),
    senderName: String(payload.sender?.card || payload.sender?.nickname || payload.user_id || '').trim(),
    messageId: payload.message_id != null ? String(payload.message_id) : '',
    text: String(payload.raw_message || '').trim(),
    raw: payload,
  };
}

/**
 * 创建多协议统一渠道管理器（真实收发 + 出站发送 + 状态测通）
 */
export function createChannelManager({
  getChannelsConfig = () => DEFAULT_CHANNELS_CONFIG,
  getGenericConfig = () => DEFAULT_GENERIC_CHANNEL_CONFIG,
  onebotClient = null,
  genericAdapter = null,
  onInbound = null,
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const qqTokenCache = new Map(); // `${appId}:${sandbox}` -> { token, expireAt }
  const seenQqEventIds = new Map(); // id -> seenAtMs
  const msgSeqMap = new Map(); // msgId -> lastSeq
  let challengeHits = [];
  let lastSatoriInboundAt = 0;
  let lastQqOfficialInboundAt = 0;

  function nextMsgSeq(msgId) {
    if (!msgId) return 1;
    const cur = msgSeqMap.get(msgId) || 0;
    const next = cur + 1;
    msgSeqMap.set(msgId, next);
    if (msgSeqMap.size > 2048) {
      const oldest = msgSeqMap.keys().next().value;
      if (oldest) msgSeqMap.delete(oldest);
    }
    return next;
  }

  async function fetchQqOfficialAccessToken(cfg) {
    const cacheKey = `${cfg.appId}:${cfg.sandbox ? 'sandbox' : 'prod'}`;
    const cached = qqTokenCache.get(cacheKey);
    const now = Date.now();
    if (cached && now < cached.expireAt) {
      return cached.token;
    }
    if (!cfg.appId || !cfg.clientSecret) {
      throw new Error('腾讯官方 QQ Bot 缺少 appId 或 clientSecret');
    }
    const resp = await fetchImpl('https://bots.qq.com/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: cfg.appId, clientSecret: cfg.clientSecret }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.access_token) {
      throw new Error(`获取 QQ 官方 AccessToken 失败: HTTP ${resp.status} ${data?.message || ''}`.trim());
    }
    const token = String(data.access_token);
    const ttlMs = Math.max(5_000, (Number(data.expires_in) || 7200) * 1000);
    const safetyMarginMs = Math.min(60_000, Math.floor(ttlMs * 0.2));
    qqTokenCache.set(cacheKey, { token, expireAt: now + Math.max(1_000, ttlMs - safetyMarginMs) });
    return token;
  }

  async function sendSatoriText({ channelId, content }, satoriCfg) {
    if (!satoriCfg.enabled) throw new Error('Satori v1 渠道未启用');
    let parsedBase;
    try { parsedBase = new URL(satoriCfg.apiBase); } catch { throw new Error('Satori apiBase URL 格式无效'); }
    if ((parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') || parsedBase.username || parsedBase.password) {
      throw new Error('Satori apiBase 仅支持无认证信息的 HTTP/HTTPS 地址');
    }
    const url = `${satoriCfg.apiBase}/v1/message.create`;
    const headers = {
      'content-type': 'application/json',
      ...(satoriCfg.token ? { authorization: `Bearer ${satoriCfg.token}` } : {}),
      ...(satoriCfg.platform ? { 'satori-platform': satoriCfg.platform, 'x-platform': satoriCfg.platform } : {}),
      ...(satoriCfg.selfId ? { 'satori-user-id': satoriCfg.selfId, 'x-self-id': satoriCfg.selfId } : {}),
    };
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel_id: String(channelId), content: String(content) }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Satori message.create 失败: HTTP ${resp.status} ${errText.slice(0, 120)}`);
    }
    return await resp.json().catch(() => ({ ok: true }));
  }

  async function sendQqOfficialText({ isGroup, targetType = '', guildId = '', channelId, content, msgId, msgSeq = 0 }, qqCfg) {
    if (!qqCfg.enabled) throw new Error('腾讯官方 QQ Bot OpenAPI 未启用');
    const token = await fetchQqOfficialAccessToken(qqCfg);
    const host = qqCfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
    const resolvedType = targetType || (isGroup ? 'group' : 'user');
    let targetPath;
    if (resolvedType === 'channel') {
      targetPath = `/channels/${encodeURIComponent(channelId)}/messages`;
    } else if (resolvedType === 'guild-dm') {
      targetPath = `/dms/${encodeURIComponent(guildId || channelId)}/messages`;
    } else if (resolvedType === 'group') {
      targetPath = `/v2/groups/${encodeURIComponent(channelId)}/messages`;
    } else {
      targetPath = `/v2/users/${encodeURIComponent(channelId)}/messages`;
    }
    const seqNum = msgId ? (Number(msgSeq) > 0 ? Number(msgSeq) : nextMsgSeq(msgId)) : 1;
    const resp = await fetchImpl(`${host}${targetPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `QQBot ${token}`,
      },
      body: JSON.stringify({
        content: String(content),
        msg_type: 0,
        ...(msgId ? { msg_id: String(msgId), ...(resolvedType === 'group' || resolvedType === 'user' ? { msg_seq: seqNum } : {}) } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(`QQ 官方发送失败: HTTP ${resp.status} ${data?.message || ''}`.trim());
    }
    return data;
  }

  async function sendMessage({ protocol = 'onebot-v11', isGroup = true, channelId, content, replyTo = '' }) {
    const chCfg = normalizeChannelsConfig(getChannelsConfig());
    const textBody = String(content ?? '').trim();
    if (!textBody) return { ok: false, error: '消息内容不能为空' };

    if (protocol === 'satori-v1') {
      const data = await sendSatoriText({ channelId, content: textBody }, chCfg.satori);
      return { ok: true, protocol, data };
    }
    if (protocol === 'qq-official') {
      const data = await sendQqOfficialText({ isGroup, channelId, content: textBody, msgId: replyTo }, chCfg.qqOfficial);
      return { ok: true, protocol, data };
    }
    if (protocol === 'onebot-v11') {
      if (!onebotClient || typeof onebotClient.call !== 'function') {
        throw new Error('OneBot 客户端未初始化');
      }
      const action = isGroup ? 'send_group_msg' : 'send_private_msg';
      const params = isGroup
        ? { group_id: Number(channelId) || channelId, message: [{ type: 'text', data: { text: textBody } }] }
        : { user_id: Number(channelId) || channelId, message: [{ type: 'text', data: { text: textBody } }] };
      const data = await onebotClient.call(action, params, { timeoutMs: 15000 });
      return { ok: true, protocol, data };
    }
    throw new Error(`协议 "${protocol}" 仅支持由接入端同步拉取响应`);
  }

  async function handleSatoriWebhook(req, res, readBody, sendJson) {
    const chCfg = normalizeChannelsConfig(getChannelsConfig());
    const sCfg = chCfg.satori;
    if (!sCfg.enabled) {
      sendJson({ ok: false, error: 'Satori v1 渠道未启用' }, 503);
      return;
    }
    const auth = String(req?.headers?.authorization || '').trim();
    const tokenProvided = /^Bearer\s+/i.test(auth)
      ? auth.replace(/^Bearer\s+/i, '').trim()
      : String(req?.headers?.['satori-token'] || '').trim();
    const expectedWebhookToken = sCfg.webhookSecret || sCfg.token;
    const hasProxyHeaders = Boolean(req?.headers?.['x-forwarded-for'] || req?.headers?.['x-real-ip'] || req?.headers?.forwarded);
    if (expectedWebhookToken) {
      if (!timingSafeStrEq(tokenProvided, expectedWebhookToken)) {
        sendJson({ ok: false, error: 'Satori Token 鉴权失败' }, 401);
        return;
      }
    } else {
      const remoteIp = String(req?.socket?.remoteAddress || '').trim();
      const isDirectLoopback = (remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1') && !hasProxyHeaders;
      if (!isDirectLoopback) {
        sendJson({ ok: false, error: '未设置 Satori Webhook 密钥时仅接受本机直连回环回调（已拒绝非回环/反代转发）' }, 403);
        return;
      }
    }

    let payload;
    try {
      payload = await readBody();
    } catch {
      sendJson({ ok: false, error: '请求体 JSON 解析失败' }, 400);
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.type) {
      sendJson({ ok: false, error: '缺少合法的 Satori 事件 type 字段' }, 400);
      return;
    }
    const evType = String(payload.type).toLowerCase();
    if (evType !== 'message-created') {
      sendJson({ ok: true, ignored: true, reason: `unsupported_event:${evType}` });
      return;
    }
    const norm = normalizeChannelInbound('satori-v1', payload);
    if (!norm.channelId || !norm.text) {
      sendJson({ ok: true, ignored: true, reason: 'empty_channel_or_text' });
      return;
    }
    if (sCfg.selfId && norm.userId && norm.userId === sCfg.selfId) {
      sendJson({ ok: true, ignored: true, reason: 'self_message' });
      return;
    }

    lastSatoriInboundAt = Date.now();
    if (typeof onInbound !== 'function') {
      sendJson({ ok: false, error: '消息处理器未就绪' }, 503);
      return;
    }
    const turn = await onInbound(norm);
    if (!turn?.ok) {
      sendJson({ ok: false, error: turn?.error || '模型生成失败' }, turn?.status || 500);
      return;
    }
    const sent = await sendSatoriText({ channelId: norm.channelId, content: turn.replyText }, sCfg);
    sendJson({ ok: true, protocol: 'satori-v1', replyText: turn.replyText, sent });
  }

  async function handleQqOfficialWebhook(req, res, readRawBody, sendJson) {
    const chCfg = normalizeChannelsConfig(getChannelsConfig());
    const qCfg = chCfg.qqOfficial;
    if (!qCfg.enabled) {
      sendJson({ ok: false, error: '腾讯官方 QQ Bot OpenAPI 未启用' }, 503);
      return;
    }
    if (!qCfg.clientSecret) {
      sendJson({ ok: false, error: '腾讯官方 QQ Bot 缺少 clientSecret，已按 Fail-Closed 拒绝 Webhook' }, 503);
      return;
    }

    let rawBuf;
    try {
      rawBuf = await readRawBody();
    } catch {
      sendJson({ ok: false, error: '读取请求体失败' }, 400);
      return;
    }
    let payload;
    try {
      payload = JSON.parse(rawBuf.toString('utf8') || '{}');
    } catch {
      sendJson({ ok: false, error: '请求体不是合法 JSON' }, 400);
      return;
    }

    const op = Number(payload?.op);
    if (op === 13) {
      const nowMs = Date.now();
      challengeHits = challengeHits.filter((t) => nowMs - t < 60_000);
      if (challengeHits.length >= 20) {
        sendJson({ ok: false, error: 'Op=13 Challenge 请求过于频繁' }, 429);
        return;
      }
      challengeHits.push(nowMs);
      try {
        const challengeRes = verifyQqOfficialWebhookChallenge(payload, qCfg.clientSecret);
        sendJson(challengeRes, 200);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return;
    }

    const sigValid = verifyQqOfficialWebhookSignature(req?.headers || {}, rawBuf, qCfg.clientSecret);
    if (!sigValid) {
      sendJson({ ok: false, error: 'QQ 官方 Webhook Ed25519 签名或时间戳校验失败' }, 401);
      return;
    }

    const evType = String(payload?.t || '').toUpperCase();
    const supportedEvents = new Set(['GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE', 'AT_MESSAGE_CREATE', 'DIRECT_MESSAGE_CREATE']);
    if (evType && !supportedEvents.has(evType)) {
      sendJson({ op: 12, ok: true, ignored: true, event: evType }, 200);
      return;
    }

    const norm = normalizeChannelInbound('qq-official', payload);
    if (!norm.channelId || !norm.text) {
      sendJson({ op: 12, ok: true, ignored: true, reason: 'empty_channel_or_text' }, 200);
      return;
    }

    // 防重放去重：相同事件 d.id 在 10 分钟内只处理一次
    const dedupId = norm.messageId || String(payload?.id || '');
    const now = Date.now();
    if (dedupId) {
      if (seenQqEventIds.has(dedupId)) {
        sendJson({ op: 12, ok: true, deduplicated: true }, 200);
        return;
      }
      seenQqEventIds.set(dedupId, now);
      if (seenQqEventIds.size > 2048) {
        for (const [eid, ts] of seenQqEventIds.entries()) {
          if (now - ts > 10 * 60_000 || seenQqEventIds.size > 1500) seenQqEventIds.delete(eid);
        }
      }
    }

    lastQqOfficialInboundAt = now;
    if (typeof onInbound !== 'function') {
      sendJson({ op: 12, ok: false, error: '消息处理器未就绪' }, 503);
      return;
    }
    const turn = await onInbound(norm);
    if (!turn?.ok) {
      sendJson({ op: 12, ok: false, error: turn?.error || '模型生成失败' }, turn?.status || 500);
      return;
    }
    const sent = await sendQqOfficialText({
      isGroup: norm.isGroup,
      targetType: norm.targetType,
      guildId: norm.guildId,
      channelId: norm.channelId,
      content: turn.replyText,
      msgId: norm.messageId,
    }, qCfg);
    sendJson({ op: 12, ok: true, protocol: 'qq-official', replyText: turn.replyText, sent }, 200);
  }

  async function testConnection(protocol) {
    const chCfg = normalizeChannelsConfig(getChannelsConfig());
    if (protocol === 'satori-v1') {
      const s = chCfg.satori;
      if (!s.apiBase) throw new Error('Satori apiBase 不能为空');
      const headers = {
        'content-type': 'application/json',
        ...(s.token ? { authorization: `Bearer ${s.token}` } : {}),
      };
      const resp = await fetchImpl(`${s.apiBase}/v1/login.get`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Satori /v1/login.get 返回 HTTP ${resp.status}`);
      const info = await resp.json().catch(() => ({}));
      return { ok: true, protocol: 'satori-v1', login: info };
    }
    if (protocol === 'qq-official') {
      const tok = await fetchQqOfficialAccessToken(chCfg.qqOfficial);
      return { ok: true, protocol: 'qq-official', hasToken: Boolean(tok), sandbox: chCfg.qqOfficial.sandbox };
    }
    throw new Error(`不支持测试的渠道协议: ${protocol}`);
  }

  function getStatusSnapshot(consolePort = 3100) {
    const chCfg = normalizeChannelsConfig(getChannelsConfig());
    const genCfg = normalizeGenericChannelConfig(getGenericConfig());
    const obConnected = typeof onebotClient?.isConnected === 'function' ? Boolean(onebotClient.isConnected()) : Boolean(onebotClient?.isConnected);
    const port = Number(consolePort) || 3100;
    return {
      activeProtocol: chCfg.activeProtocol,
      webhooks: {
        genericMessageUrl: `http://127.0.0.1:${port}/api/generic/v1/message`,
        genericWsUrl: `ws://127.0.0.1:${port}${genCfg.wsPath}`,
        satoriWebhookUrl: `http://127.0.0.1:${port}/api/channels/satori/webhook`,
        qqOfficialWebhookUrl: `http://127.0.0.1:${port}/api/channels/qqbot/webhook`,
      },
      adapters: [
        {
          id: 'onebot-v11',
          name: 'OneBot v11（标准兼容协议）',
          enabled: true,
          connected: obConnected,
          note: '兼容 Lagrange.OneBot / LuckyLilliaBot / SnowLuma / OpenQQ，支持 ws-reverse / ws / hybrid。',
        },
        {
          id: 'generic-webhook',
          name: '通用 Webhook / RFC 6455 WebSocket',
          enabled: genCfg.enabled,
          connected: (genericAdapter?.getClientCount?.() ?? 0) > 0,
          wsPath: genCfg.wsPath,
          wsClients: genericAdapter?.getClientCount?.() ?? 0,
          hasToken: Boolean(genCfg.token && genCfg.token.length >= 16),
          note: '100% 平台中立标准接口（默认关闭 + allowChannels 严格白名单），可在自建网页或外部脚本间收发。',
        },
        {
          id: 'satori-v1',
          name: 'Satori v1（跨平台 IM 标准协议）',
          enabled: chCfg.satori.enabled,
          connected: Boolean(chCfg.satori.enabled && chCfg.satori.apiBase),
          lastInboundAt: lastSatoriInboundAt,
          apiBase: chCfg.satori.apiBase,
          platform: chCfg.satori.platform,
          note: '标准 Satori v1 双向通道（Webhook POST /api/channels/satori/webhook + POST /v1/message.create 出站）。',
        },
        {
          id: 'qq-official',
          name: '腾讯官方 QQ Bot OpenAPI v2',
          enabled: chCfg.qqOfficial.enabled,
          connected: Boolean(chCfg.qqOfficial.enabled && chCfg.qqOfficial.appId && qqTokenCache.size > 0),
          lastInboundAt: lastQqOfficialInboundAt,
          sandbox: chCfg.qqOfficial.sandbox,
          hasCredentials: Boolean(chCfg.qqOfficial.appId && chCfg.qqOfficial.clientSecret),
          note: '支持 Ed25519 Webhook Challenge/验签回调（POST /api/channels/qqbot/webhook）与官方 OpenAPI v2 回复。',
        },
      ],
    };
  }

  log('[channel-adapter] 多协议渠道抽象层已就绪 (onebot-v11 / generic-webhook / satori-v1 / qq-official)');

  return {
    sendMessage,
    normalizeInbound: normalizeChannelInbound,
    handleSatoriWebhook,
    handleQqOfficialWebhook,
    testConnection,
    getStatusSnapshot,
    fetchQqOfficialAccessToken,
  };
}

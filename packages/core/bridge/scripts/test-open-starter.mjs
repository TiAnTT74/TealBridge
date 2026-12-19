#!/usr/bin/env node
/**
 * Offline unit & integration test suite for Hakimi QQ Bridge Open Starter.
 * Zero external test framework or live QQ account required (uses node:test + node:assert).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  OneBotClient,
  discoverLocalOneBotConfig,
  inspectLocalOneBotConfigFile,
  normalizeOneBotConfig,
  parseCqCodeToSegments,
  probeOneBotConnection,
  text,
} from '../src/onebot-client.js';
import { SENSITIVE_RE } from '../src/sensitive.js';
import { createSilenceJudge, normalizeSilenceJudgeConfig } from '../src/silence-judge.js';
import { CODE_ROOT, isPathInside, resolveDataDir, ensureRuntimeInitialized } from '../src/runtime-paths.js';
import { createLlmTrafficGuard } from '../src/traffic-guard.js';
import { createBotPermissionsManager } from '../src/bot-permissions.js';
import zlib from 'node:zlib';
import { rankByBm25 } from '../src/bm25-search.js';
import { createSharedMemoryStore } from '../src/shared-memory.js';
import {
  normalizeChannelInbound,
  deriveQqOfficialEd25519Keys,
  verifyQqOfficialWebhookChallenge,
  verifyQqOfficialWebhookSignature,
  createChannelManager,
} from '../src/channel-adapter.js';
import {
  normalizeGenericMessagePayload,
  createGenericChannelAdapter,
} from '../src/generic-adapter.js';
import {
  applyLocalArchiveUpdate,
  extractTarGzBufferSync,
  assertSafeUpdateUrl,
  performOnlineUpdate,
} from '../src/self-updater.js';
import { createOpenAiCompatRunner, normalizeOpenAiCompatConfig } from '../src/openai-compat.js';
import { createMemoryAdapter, normalizeMemoryAdapterConfig } from '../src/memory/memory-adapter.js';
import { extractBalancedJsonArray } from '../src/style-learner.js';
import {
  hasInheritedPermissionAce,
  hasPermissiveTrustee,
  hasPermissionGrant,
  manualDirCommand,
} from '../src/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = CODE_ROOT;

function makeTempDir(prefix = 'hakimi-open-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function wsAcceptHeader(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function encodeClientWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, 0x80 | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

function decodeServerWsFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b1 = buf[off + 1];
    let len = b1 & 0x7f;
    let hdr = 2;
    if (len === 126) { len = buf.readUInt16BE(off + 2); hdr = 4; }
    if (off + hdr + len > buf.length) break;
    frames.push(buf.slice(off + hdr, off + hdr + len).toString('utf8'));
    off += hdr + len;
  }
  return frames;
}

test('config.example.json enforces safe open-source defaults', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'config.example.json'), 'utf8'));
  assert.equal(raw.allowAllWhenEmpty, false);
  assert.equal(raw.security?.autoBlock, true);
  assert.equal(raw.antigravityCli?.pcControlEnabled, false);
  assert.equal(raw.antigravityCli?.ownerOnlyPcControl, true);
  assert.equal(raw.onebot?.mode, 'ws-reverse');
  assert.equal(raw.socialV2?.silenceJudge?.mode, 'shadow');
  assert.equal(raw.socialV2?.sticker?.collect?.onlyExplicitSticker, true);
  assert.equal(raw.socialV2?.sticker?.cloudSyncEnabled, false);
  assert.equal(raw.trafficGuard?.enabled, true);
  assert.equal(raw.memoryAdapter?.enabled, false);
  assert.equal(raw.memoryAdapter?.mode, 'builtin');
  assert.equal('snowluma' in raw, false);
});

test('runtime-paths initializes separated DATA_DIR without mutating CODE_ROOT', () => {
  const sandbox = makeTempDir('hakimi-rp-');
  try {
    const prevEnv = process.env.HAKIMI_DATA_DIR;
    process.env.HAKIMI_DATA_DIR = sandbox;
    try {
      const resolved = resolveDataDir();
      assert.equal(resolved, sandbox);
      const init = ensureRuntimeInitialized(resolved);
      assert.equal(init.codeRoot, CODE_ROOT);
      assert.ok(fs.existsSync(path.join(sandbox, 'config.json')));
      assert.ok(fs.existsSync(path.join(sandbox, 'state', 'mode.json')));
      assert.ok(fs.existsSync(path.join(sandbox, 'roles', '哈基米-默认模板.md')));
      assert.equal(fs.existsSync(path.join(CODE_ROOT, 'config.json')), false);

      // Idempotency check: custom user edits in DATA_DIR must survive re-init
      const customCfg = JSON.parse(fs.readFileSync(path.join(sandbox, 'config.json'), 'utf8'));
      customCfg.ownerQQ = '999888777';
      fs.writeFileSync(path.join(sandbox, 'config.json'), JSON.stringify(customCfg, null, 2));
      ensureRuntimeInitialized(resolved);
      const after = JSON.parse(fs.readFileSync(path.join(sandbox, 'config.json'), 'utf8'));
      assert.equal(after.ownerQQ, '999888777');
    } finally {
      if (prevEnv === undefined) delete process.env.HAKIMI_DATA_DIR;
      else process.env.HAKIMI_DATA_DIR = prevEnv;
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('sensitive.js blocks direct, NFKC, zero-width, and strict base64 payloads without over-blocking 32-hex', () => {
  assert.equal(SENSITIVE_RE.test('C:\\Users\\demo\\secret.txt'), true);
  assert.equal(SENSITIVE_RE.test('/home/demo/id_rsa'), true);
  assert.equal(SENSITIVE_RE.test('api_key: sk-1234567890abcdef'), true);
  // Zero-width obfuscation
  assert.equal(SENSITIVE_RE.test('to\u200bken = abc12345'), true);
  // Fullwidth NFKC obfuscation
  assert.equal(SENSITIVE_RE.test('ｔｏｋｅｎ：ｍｙｓｅｃｒｅｔ９９'), true);
  // Strict base64 payload
  const b64Path = Buffer.from('C:\\Users\\alice\\config.json', 'utf8').toString('base64');
  assert.equal(SENSITIVE_RE.test(`look at this: ${b64Path}`), true);
  // Normal chat & 32-hex sticker MD5 must pass
  assert.equal(SENSITIVE_RE.test('哈哈今天吃什么，我觉得牛肉面不错 MD5=d41d8cd98f00b204e9800998ecf8427e'), false);
});

test('silence-judge respects shadow vs active and never blocks direct mentions', () => {
  const sjShadow = createSilenceJudge({ mode: 'shadow', threshold: 0.45 });
  const r1 = sjShadow.evaluate({ key: 'group:1001', reason: 'probability', text: '+1', isDirect: false });
  assert.equal(r1.speak, true);
  assert.equal(r1.wouldSkip, true);

  const sjActive = createSilenceJudge({ mode: 'active', threshold: 0.45 });
  const r2 = sjActive.evaluate({ key: 'group:1001', reason: 'probability', text: '哈哈哈哈', isDirect: false });
  assert.equal(r2.speak, false);
  assert.equal(r2.blocked, true);

  // Direct mention / private always allowed even if text is short (explicit and implicit)
  const r3 = sjActive.evaluate({ key: 'group:1001', reason: 'atMention', text: '在吗', isDirect: true });
  assert.equal(r3.speak, true);
  const r3Implicit = sjActive.evaluate({ key: 'group:1001', reason: 'atMention', text: '哈哈哈' });
  assert.equal(r3Implicit.speak, true);
  assert.equal(r3Implicit.bypassed, true);
  const r3Name = sjActive.evaluate({ key: 'group:1001', reason: 'nameMention', text: '哈哈' });
  assert.equal(r3Name.speak, true);
  assert.equal(r3Name.bypassed, true);
  const r4 = sjActive.evaluate({ key: 'private:10001', reason: 'private', text: '嗯', isDirect: false });
  assert.equal(r4.speak, true);

  assert.deepEqual(normalizeSilenceJudgeConfig({ mode: 'invalid', threshold: 9 }), { mode: 'shadow', threshold: 0.95 });
});

test('discoverLocalOneBotConfig parses NapCat, OpenQQ, Lagrange, and legacy onebot configs', async () => {
  const dir = makeTempDir('hakimi-ob-cfg-');
  try {
    const ncDir = path.join(dir, 'napcat');
    fs.mkdirSync(path.join(ncDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(ncDir, 'config', 'onebot11_123456.json'), JSON.stringify({
      network: {
        websocketClients: [{ enable: true, url: 'ws://127.0.0.1:3100/onebot/v11/ws', token: 'nc-secret-token' }],
      },
    }));
    const ncRes = await discoverLocalOneBotConfig(ncDir, { preferredPreset: 'napcat-reverse' });
    assert.equal(ncRes.ok, true);
    assert.equal(ncRes.mode, 'ws-reverse');
    assert.equal(ncRes.accessToken, 'nc-secret-token');

    const oqDir = path.join(dir, 'openqq');
    fs.mkdirSync(path.join(oqDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(oqDir, 'config', 'openqq.json'), JSON.stringify({
      version: 1,
      ws: { enabled: true, host: '127.0.0.1', port: 3005 },
      accessToken: 'oq-token-value-16',
    }));
    const oqRes = inspectLocalOneBotConfigFile(oqDir, { preferredPreset: 'openqq-forward' });
    assert.equal(oqRes.ok, true);
    assert.equal(oqRes.accessToken, 'oq-token-value-16');
    assert.match(oqRes.wsUrl, /3005/);

    const lgDir = path.join(dir, 'lagrange');
    fs.mkdirSync(lgDir, { recursive: true });
    fs.writeFileSync(path.join(lgDir, 'appsettings.json'), JSON.stringify({
      Implementations: [{ Type: 'ForwardWebSocket', Host: '127.0.0.1', Port: 8081, AccessToken: 'lg-tok' }],
    }));
    const lgRes = inspectLocalOneBotConfigFile(lgDir);
    assert.equal(lgRes.ok, true);
    assert.equal(lgRes.accessToken, 'lg-tok');
    assert.match(lgRes.wsUrl, /8081/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OneBotClient ws-reverse rejects bad token, accepts valid token, and executes RPC + events', async () => {
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: 'test-secret-123',
    reconnect: false,
  });
  bot.on('error', () => {});

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  let clientSock = null;
  try {
    // 1. Unauthorized attempt must get 401
    const badStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/onebot/v11/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
          Authorization: 'Bearer wrong-token',
        },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badStatus, 401);

    // 2. Authorized upgrade & bidirectional echo RPC + event dispatch
    const seenMessages = [];
    bot.onGroupMessage((ev) => seenMessages.push(ev));

    clientSock = await new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/onebot/v11/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          Authorization: 'Bearer test-secret-123',
          'X-Self-ID': '888000111',
          'X-Client-Role': 'Universal',
        },
      });
      req.on('upgrade', (res, sock) => {
        assert.equal(res.headers['sec-websocket-accept'], wsAcceptHeader(key));
        resolve(sock);
      });
      req.on('error', reject);
      req.end();
    });

    clientSock.on('data', (chunk) => {
      for (const frame of decodeServerWsFrames(chunk)) {
        const msg = JSON.parse(frame);
        if (msg.action === 'get_login_info') {
          clientSock.write(encodeClientWsTextFrame(JSON.stringify({
            status: 'ok', retcode: 0, data: { user_id: 888000111, nickname: 'OpenBot' }, echo: msg.echo,
          })));
        } else if (msg.action === 'get_version_info') {
          clientSock.write(encodeClientWsTextFrame(JSON.stringify({
            status: 'ok', retcode: 0, data: { app_name: 'MockOneBot', app_version: '1.0.0' }, echo: msg.echo,
          })));
        } else if (msg.action === 'get_status') {
          clientSock.write(encodeClientWsTextFrame(JSON.stringify({
            status: 'ok', retcode: 0, data: { online: true, good: true }, echo: msg.echo,
          })));
        } else if (msg.action === 'send_group_msg') {
          clientSock.write(encodeClientWsTextFrame(JSON.stringify({
            status: 'ok', retcode: 0, data: { message_id: 42, message: '[CQ:at,qq=10001] hello' }, echo: msg.echo,
          })));
        }
      }
    });

    const probe = await probeOneBotConnection(normalizeOneBotConfig({ mode: 'ws-reverse', reversePath: '/onebot/v11/ws' }), bot);
    assert.equal(probe.ok, true);
    assert.equal(probe.self.user_id, 888000111);
    assert.equal(probe.version.app_name, 'MockOneBot');

    const sent = await bot.sendGroupMessage(10001, text('hello openbot'));
    assert.equal(sent.message_id, 42);
    assert.equal(Array.isArray(sent.message), true);

    clientSock.write(encodeClientWsTextFrame(JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      group_id: 10001,
      user_id: 555666,
      self_id: 888000111,
      raw_message: 'ping',
      message: [{ type: 'text', data: { text: 'ping' } }],
    })));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(seenMessages.length, 1);
    assert.equal(seenMessages[0].raw_message, 'ping');
  } finally {
    try { clientSock?.destroy(); } catch {}
    bot.close();
    await new Promise((r) => server.close(r));
  }
});

test('pre-tool-guard sandbox allows onebot-safe and blocks shell/file tools when present', () => {
  const guardPath = path.resolve(BRIDGE_DIR, '..', 'agy-workspace', '.agents', 'scripts', 'pre-tool-guard.mjs');
  if (!fs.existsSync(guardPath)) return;
  const logsDir = path.resolve(BRIDGE_DIR, '..', 'agy-workspace', 'logs');
  const hadLogs = fs.existsSync(logsDir);

  const evalGuard = (payload) => {
    const out = execFileSync(process.execPath, [guardPath], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return JSON.parse(out.trim());
  };

  try {
    assert.equal(evalGuard({ toolCall: { name: 'mcp__onebot-safe__qq_send_message', args: {} } }).decision, 'allow');
    assert.equal(evalGuard({ toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } } }).decision, 'deny');
    assert.equal(evalGuard({ toolCall: { name: 'write_to_file', args: { TargetFile: 'C:\\evil.txt' } } }).decision, 'deny');
  } finally {
    if (!hadLogs && fs.existsSync(logsDir)) {
      fs.rmSync(logsDir, { recursive: true, force: true });
    }
  }
});

test('traffic-guard throttles big-group @ flood, bypasses owner/private, and trips circuit on 429', async () => {
  const tg = createLlmTrafficGuard({
    getConfig: () => ({
      enabled: true,
      groupAntiFlood: true,
      applyToAtMentions: true,
      perUserCooldownMs: 20000,
      perUserMaxWakes10Min: 2,
      perGroupWakeCooldownMs: 12000,
      perGroupMaxWakes5Min: 3,
      baseCircuitCooldownMs: 60000,
      maxCircuitCooldownMs: 300000,
    }),
  });
  const t0 = 1_700_000_000_000;
  // Owner & private always bypass
  assert.equal(tg.evaluateInboundWakeRate({ key: 'private:1001', userId: '1001', isOwner: true, now: t0 }).allow, true);
  assert.equal(tg.evaluateInboundWakeRate({ key: 'group:200', userId: '1001', isOwner: true, reason: 'atMention', now: t0 }).allow, true);

  // First group user allowed, then hits user cooldown 1s later
  assert.equal(tg.evaluateInboundWakeRate({ key: 'group:200', userId: '3001', isOwner: false, reason: 'atMention', now: t0 }).allow, true);
  tg.recordInboundWakeScheduled({ key: 'group:200', userId: '3001', isOwner: false, now: t0 });
  const r2 = tg.evaluateInboundWakeRate({ key: 'group:200', userId: '3001', isOwner: false, reason: 'atMention', now: t0 + 1000 });
  assert.equal(r2.allow, false);
  assert.equal(r2.action, 'defer');

  // Circuit trips on 429 / unusual traffic and blocks non-owner group wakes until reset (owner turn slot stays open)
  const trip = tg.recordLlmOutcome({ ok: false, errorText: 'HTTP 429 Too Many Requests / unusual traffic detected' });
  assert.equal(trip.tripped, true);
  assert.equal(tg.evaluateInboundWakeRate({ key: 'group:200', userId: '3002', isOwner: false, reason: 'atMention', now: t0 + 5000 }).reason, 'circuit_open');
  const blockedSlot = await tg.acquireTurnSlot({ key: 'group:200', isOwner: false });
  assert.equal(blockedSlot.ok, false);
  assert.equal(blockedSlot.reason, 'circuit_open');
  const ownerSlot = await tg.acquireTurnSlot({ key: 'private:1001', isOwner: true });
  assert.equal(ownerSlot.ok, true);
  ownerSlot.release();
  tg.resetCircuit();
  assert.equal(tg.evaluateInboundWakeRate({ key: 'group:200', userId: '3002', isOwner: false, reason: 'atMention', now: t0 + 5000 }).allow, true);

  // Generic ext:* channel rate limiting
  let extBlocked = 0;
  for (let i = 0; i < 21; i += 1) {
    const r = tg.evaluateInboundWakeRate({ key: 'ext:web-x', userId: 'visitor-1', isOwner: false, reason: 'generic' });
    if (r.allow) tg.recordInboundWakeScheduled({ key: 'ext:web-x', userId: 'visitor-1', isOwner: false });
    else extBlocked += 1;
  }
  assert.equal(extBlocked >= 1, true);
});

test('bot-permissions enforces global/group overrides and poke cooldown', () => {
  const dir = makeTempDir('hakimi-perm-');
  try {
    const bp = createBotPermissionsManager({ stateDir: dir });
    bp.setConfig({
      global: { sendImage: true, sendPoke: false },
      groups: { '888': { sendPoke: true } },
      limits: { maxImagesPerTurn: 1, pokeCooldownSec: 30 },
    });
    assert.equal(bp.checkAction({ action: 'sendPoke', groupId: '777', role: 'member' }).allowed, false);
    assert.equal(bp.checkAction({ action: 'sendPoke', groupId: '888', role: 'member' }).allowed, true);
    assert.equal(bp.consumeImageQuota('group:888', 1).allowed, true);
    assert.equal(bp.consumeImageQuota('group:888', 1).allowed, false);
    bp.resetTurnImages('group:888');
    assert.equal(bp.consumeImageQuota('group:888', 1).allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bm25-search ranks Chinese topics and shared-memory isolates owner layer from group layer', () => {
  const docs = [
    { text: '主人喜欢喝乌龙茶和拿铁咖啡' },
    { text: '明天下午三点要去医院体检' },
  ];
  const hits = rankByBm25(docs, '明天 体检', { getText: (d) => d.text });
  assert.equal(hits.length > 0, true);
  assert.ok(hits[0].item.text.includes('体检'));

  const dir = makeTempDir('hakimi-sm-');
  try {
    const sm = createSharedMemoryStore({ filePath: path.join(dir, 'shared-memory.json') });
    sm.upsert({ content: '我的私人桌面密码记在备忘录', visibility: 'owner', source: 'private:owner', canWriteOwner: true });
    sm.upsert({ content: '周末群里约了打羽毛球', visibility: 'public', category: 'group_fun', source: 'group:123', canWriteOwner: false });

    const ownerView = sm.query({ canReadOwner: true });
    assert.equal(ownerView.items.length, 2);
    const groupView = sm.query({ canReadOwner: false });
    assert.equal(groupView.items.length, 1);
    assert.equal(groupView.items[0].visibility, 'public');
    assert.throws(() => sm.upsert({ content: 'C:\\Users\\secret\\token.txt', visibility: 'public', canWriteOwner: false }));

    // Identical public content across different groups preserves distinct source records
    sm.upsert({ content: '周五群里一起联机打副本', visibility: 'public', category: 'group_fun', source: 'group:111', canWriteOwner: false });
    sm.upsert({ content: '周五群里一起联机打副本', visibility: 'public', category: 'group_fun', source: 'group:222', canWriteOwner: false });
    const multiGroup = sm.query({ canReadOwner: true, category: 'group_fun' }).items.filter((x) => x.content === '周五群里一起联机打副本');
    assert.equal(multiGroup.length, 2);
    assert.deepEqual(multiGroup.map((x) => x.source).sort(), ['group:111', 'group:222']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-adapter & generic-adapter normalize multi-protocol payloads safely', () => {
  const p = normalizeGenericMessagePayload({ channelId: 'web-1', senderName: '访客A', text: '你好呀', isGroup: true });
  assert.equal(p.sessionKey, 'ext:web-1');
  assert.equal(normalizeChannelInbound('satori-v1', { channel: { id: 'c1', type: 1 }, user: { id: 'u1', nick: 'Alice' }, message: { id: 'm1', content: 'hi' } }).isGroup, false);
  assert.equal(normalizeChannelInbound('qq-official', { group_openid: 'G1', author: { member_openid: 'U1' }, content: '/hello', id: 'msg1' }).groupId, 'G1');
});

test('self-updater pure-Node ZIP extractor handles UTF-8 filenames while preserving DATA_DIR files', async () => {
  const codeRoot = makeTempDir('hakimi-upd-');
  try {
    fs.writeFileSync(path.join(codeRoot, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    fs.writeFileSync(path.join(codeRoot, 'config.json'), JSON.stringify({ ownerQQ: '123456' }));
    fs.mkdirSync(path.join(codeRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(codeRoot, 'src', 'hello.js'), 'old');

    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (const b of buf) {
        c ^= b;
        for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const buildZip = (entries) => {
      const localParts = [];
      const cdParts = [];
      let offset = 0;
      for (const [nameStr, textStr] of entries) {
        const fn = Buffer.from(nameStr, 'utf8');
        const fd = Buffer.from(textStr, 'utf8');
        const crc = crc32(fd);
        const lfh = Buffer.alloc(30 + fn.length);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0x0800, 6);
        lfh.writeUInt32LE(crc, 14);
        lfh.writeUInt32LE(fd.length, 18);
        lfh.writeUInt32LE(fd.length, 22);
        lfh.writeUInt16LE(fn.length, 26);
        fn.copy(lfh, 30);
        const cd = Buffer.alloc(46 + fn.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(fd.length, 20);
        cd.writeUInt32LE(fd.length, 24);
        cd.writeUInt16LE(fn.length, 28);
        cd.writeUInt32LE(offset, 42);
        fn.copy(cd, 46);
        localParts.push(lfh, fd);
        cdParts.push(cd);
        offset += lfh.length + fd.length;
      }
      const cdBuf = Buffer.concat(cdParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    const zipBuf = buildZip([
      ['demo-repo-main/package.json', JSON.stringify({ name: 'test', version: '1.0.1' })],
      ['demo-repo-main/src/bridge.js', '// updated bridge\n'],
      ['demo-repo-main/src/onebot-client.js', '// onebot\n'],
      ['demo-repo-main/src/runtime-paths.js', '// runtime\n'],
      ['demo-repo-main/public/console.html', '<h1>ok</h1>\n'],
      ['demo-repo-main/src/你好.js', 'export const ok = true;\n'],
    ]);
    const res = await applyLocalArchiveUpdate({ archiveBuffer: zipBuf, archiveType: 'zip', codeRoot });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(codeRoot, 'src', '你好.js')), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(codeRoot, 'config.json'), 'utf8')).ownerQQ, '123456');

    // Verify tar.gz symlink entries are explicitly rejected (H-8)
    const tarHeader = Buffer.alloc(512, 0);
    Buffer.from('demo/evil-link', 'utf8').copy(tarHeader, 0);
    Buffer.from('0000777\0', 'ascii').copy(tarHeader, 100);
    Buffer.from('0000000\0', 'ascii').copy(tarHeader, 108);
    Buffer.from('0000000\0', 'ascii').copy(tarHeader, 116);
    Buffer.from('00000000000\0', 'ascii').copy(tarHeader, 124);
    Buffer.from('00000000000\0', 'ascii').copy(tarHeader, 136);
    Buffer.from('        ', 'ascii').copy(tarHeader, 148);
    tarHeader[156] = '2'.charCodeAt(0); // symlink
    Buffer.from('/etc/passwd', 'utf8').copy(tarHeader, 157);
    Buffer.from('ustar', 'ascii').copy(tarHeader, 257);
    let csum = 0;
    for (let i = 0; i < 512; i += 1) csum += tarHeader[i];
    Buffer.from(`${csum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(tarHeader, 148);
    const badGz = zlib.gzipSync(Buffer.concat([tarHeader, Buffer.alloc(1024, 0)]));
    assert.throws(() => extractTarGzBufferSync(badGz, codeRoot), /链接条目/);

    // Verify sibling client/ sync & settings.json preservation (H-7)
    const editionDir = path.join(codeRoot, 'pure-agy');
    const brDir = path.join(editionDir, 'bridge');
    const clDir = path.join(editionDir, 'client');
    fs.mkdirSync(path.join(brDir, 'src'), { recursive: true });
    fs.mkdirSync(clDir, { recursive: true });
    fs.writeFileSync(path.join(brDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    fs.writeFileSync(path.join(clDir, 'settings.json'), JSON.stringify({ custom: true }));
    fs.writeFileSync(path.join(clDir, 'ui.html'), '<h1>old</h1>');
    const clientZip = buildZip([
      ['repo-main/pure-agy/bridge/package.json', JSON.stringify({ name: 'test', version: '1.0.2' })],
      ['repo-main/pure-agy/bridge/src/bridge.js', '// br\n'],
      ['repo-main/pure-agy/bridge/src/onebot-client.js', '// ob\n'],
      ['repo-main/pure-agy/bridge/src/runtime-paths.js', '// rp\n'],
      ['repo-main/pure-agy/bridge/public/console.html', '<h1>ok</h1>\n'],
      ['repo-main/pure-agy/client/ui.html', '<h1>new</h1>'],
      ['repo-main/pure-agy/client/settings.json', JSON.stringify({ custom: false })],
    ]);
    const res2 = await applyLocalArchiveUpdate({ archiveBuffer: clientZip, archiveType: 'zip', codeRoot: brDir });
    assert.equal(res2.ok, true);
    assert.equal(fs.readFileSync(path.join(clDir, 'ui.html'), 'utf8'), '<h1>new</h1>');
    assert.equal(JSON.parse(fs.readFileSync(path.join(clDir, 'settings.json'), 'utf8')).custom, true);
  } finally {
    fs.rmSync(codeRoot, { recursive: true, force: true });
  }
});

test('state-acl helpers detect Mandatory Label, S-1-5-11 SID, empty DACL, and extractBalancedJsonArray skips [tags]', () => {
  assert.equal(hasInheritedPermissionAce('Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)\n  NT AUTHORITY\\SYSTEM:(F)'), false);
  assert.equal(hasPermissiveTrustee('S-1-5-11:(RX)'), true);
  assert.equal(hasPermissionGrant('Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'), false);
  assert.equal(hasPermissionGrant('DESKTOP\\user:(F)'), true);
  const cmd = manualDirCommand('D:\\TestState');
  if (process.platform === 'win32') {
    assert.ok(cmd.indexOf('/grant') < cmd.indexOf('/inheritance:r'));
  } else {
    assert.equal(cmd, 'chmod -R go-rwx "D:\\TestState"');
  }

  const parsed = extractBalancedJsonArray('[标签A] 这里是分析 [{"name":"Alice","text":"喜欢[猫猫]"}] 收尾[ok]');
  assert.equal(Array.isArray(parsed), true);
  assert.equal(parsed[0].name, 'Alice');
});

test('client-ls-runner lazy mode defaults OFF, rejects HTML port traps, and completes mocked LS turn', async () => {
  const runnerPath = path.join(BRIDGE_DIR, 'src', 'client-ls-runner.js');
  const cliPath = path.join(BRIDGE_DIR, 'src', 'antigravity-cli.js');
  if (!fs.existsSync(runnerPath) || !fs.existsSync(cliPath)) return;
  const runnerUrl = pathToFileURL(runnerPath);
  const cliUrl = pathToFileURL(cliPath);

  const { normalizeAntigravityCliConfig, createAntigravityCli } = await import(cliUrl.href);
  assert.equal(normalizeAntigravityCliConfig({}).lazyModeEnabled, false);
  assert.equal(normalizeAntigravityCliConfig({ lazyModeEnabled: true }).lazyModeEnabled, true);

  // Verify plugin/standalone installs auto-provision DATA_DIR/state/agy-sandbox-workspace when sibling ../agy-workspace is absent
  const sbxDataDir = makeTempDir('hakimi-sbx-');
  const sbxStateDir = path.join(sbxDataDir, 'state');
  try {
    const cli = createAntigravityCli({
      cfg: { antigravityCli: { enabled: true, workspaceDir: path.join(sbxDataDir, 'missing-ws') } },
      stateDir: sbxStateDir,
    });
    const summary = cli.getSummary();
    assert.equal(summary.wsExists, true);
    const fallbackWs = path.join(sbxStateDir, 'agy-sandbox-workspace');
    assert.equal(fs.existsSync(path.join(fallbackWs, 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(fallbackWs, '.agents', 'plugins', 'hakimi-qq', 'mcp_config.json')), true);
  } finally {
    fs.rmSync(sbxDataDir, { recursive: true, force: true });
  }

  const {
    clearClientLsEndpointCache,
    discoverClientLanguageServer,
    executeClientLsTurn,
    resolveCompatibleClientLsModel,
  } = await import(runnerUrl.href);

  assert.equal(resolveCompatibleClientLsModel('gemini-4-hydrogen-low', ['gemini-4-hydrogen-low', 'gemini-3.8-flash']), 'gemini-4-hydrogen-low');

  const fakeHome = makeTempDir('hakimi-ls-');
  const archivedIds = [];
  const htmlTrap = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>not json</html>');
  });
  const lsMock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.endsWith('GetWorkspaceInfos')) {
        res.end(JSON.stringify({ workspaceInfos: [{ workspaceUri: 'file:///demo' }] }));
      } else if (req.url.endsWith('CreateConversation')) {
        res.end(JSON.stringify({ conversation: { id: 'ls-conv-001' } }));
      } else if (req.url.endsWith('GetConversation')) {
        res.end(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }));
      } else if (req.url.endsWith('GetCascadeTrajectory')) {
        res.end(JSON.stringify({
          status: 'RUN_STATE_IDLE',
          trajectory: { steps: [{ plannerResponse: { response: 'hello from lazy client' } }] },
        }));
      } else if (req.url.endsWith('UpdateConversation')) {
        if (body?.archived) archivedIds.push(body.conversationId);
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });

  try {
    await new Promise((r) => htmlTrap.listen(0, '127.0.0.1', r));
    await new Promise((r) => lsMock.listen(0, '127.0.0.1', r));
    const daemonDir = path.join(fakeHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, 'hub_trap.json'), JSON.stringify({ httpPort: htmlTrap.address().port, csrfToken: 't1', pid: process.pid }));
    fs.writeFileSync(path.join(daemonDir, 'hub_real.json'), JSON.stringify({ httpPort: lsMock.address().port, csrfToken: 't2', pid: process.pid }));

    clearClientLsEndpointCache();
    const ep = await discoverClientLanguageServer({ force: true, homeDir: fakeHome });
    assert.equal(ep.address, `127.0.0.1:${lsMock.address().port}`);

    const turnRes = await executeClientLsTurn({
      sessionKey: 'private:1001',
      model: 'flash',
      promptText: 'ping',
      homeDir: fakeHome,
      pollIntervalMs: 20,
    });
    assert.equal(turnRes.conversationId, 'ls-conv-001');
    assert.equal(turnRes.response, 'hello from lazy client');
    assert.equal(archivedIds.includes('ls-conv-001'), true);
  } finally {
    clearClientLsEndpointCache();
    htmlTrap.close();
    lsMock.close();
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('openai-compat runner defaults OFF, executes tool calls via bridge API, and persists per-session JSONL in DATA_DIR', async () => {
  assert.equal(normalizeOpenAiCompatConfig({}).enabled, false);
  const oaiData = makeTempDir('hakimi-oai-');
  const sentMessages = [];
  let chatCalls = 0;

  const mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/chat/completions') {
        chatCalls += 1;
        if (chatCalls === 1) {
          res.end(JSON.stringify({
            id: 'c1',
            model: 'deepseek-chat',
            usage: { prompt_tokens: 100, completion_tokens: 20 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'qq_send_message', arguments: JSON.stringify({ messages: '你好呀，我是直连模式' }) } }],
              },
            }],
          }));
        } else {
          res.end(JSON.stringify({
            id: 'c2',
            model: 'deepseek-chat',
            usage: { prompt_tokens: 140, completion_tokens: 10 },
            choices: [{ message: { role: 'assistant', content: '已完成回复。' } }],
          }));
        }
      } else if (req.url === '/api/socialV2/send-message') {
        sentMessages.push(body);
        res.end(JSON.stringify({ ok: true, sent: 1 }));
      } else {
        res.end(JSON.stringify({ ok: false }));
      }
    });
  });

  try {
    await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;
    const stateDir = path.join(oaiData, 'state');
    const runner = createOpenAiCompatRunner({
      cfg: {
        consolePort: port,
        openaiCompat: { enabled: true, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key-demo', model: 'deepseek-chat' },
      },
      stateDir,
      getConsolePort: () => port,
      getAgentToken: () => 'agent-tok-1',
    });

    assert.equal(runner.shouldUseForKey('private:9001'), true);
    const res = await runner.runTurn({ key: 'private:9001', promptText: '在吗？' });
    assert.equal(res.ok, true);
    assert.equal(res.acted, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].messages, '你好呀，我是直连模式');

    const sessionFile = path.join(stateDir, 'openai-sessions', 'private_9001.jsonl');
    assert.equal(fs.existsSync(sessionFile), true);
    assert.equal(runner.readHistory('private:9001').length, 2);
    assert.equal(runner.getSummary().sessionCount, 1);

    assert.equal(runner.clearConversation('private:9001'), true);
    assert.equal(fs.existsSync(sessionFile), false);
  } finally {
    mockServer.close();
    fs.rmSync(oaiData, { recursive: true, force: true });
  }
});

test('memory-adapter supports builtin, external-http, hybrid-append and silent fallback', async () => {
  assert.equal(normalizeMemoryAdapterConfig({}).mode, 'builtin');
  const builtinStub = {
    retrieve: async ({ query }) => ({ promptText: `BUILTIN:${query}`, facts: ['f1'], injectedItems: 1 }),
  };

  // 1. builtin default
  const builtinOnly = createMemoryAdapter({ builtin: builtinStub, getConfig: () => ({ mode: 'builtin', enabled: false }) });
  const r1 = await builtinOnly.retrieve({ chatKey: 'group:1', query: 'hi' });
  assert.equal(r1.engine, 'builtin');
  assert.equal(r1.promptText, 'BUILTIN:hi');

  // 2. external-http + hybrid-append + error fallback
  let shouldFail = false;
  let lastAuth = '';
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      lastAuth = req.headers.authorization || '';
      if (shouldFail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'ext down' }));
        return;
      }
      const b = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, promptText: `EXT:${b.query}`, facts: ['ext-fact'] }));
    });
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let modeCfg = { enabled: true, mode: 'external-http', endpoint: `http://127.0.0.1:${port}`, apiKey: 'secret-tok', fallbackToBuiltin: true };
    const adapter = createMemoryAdapter({ builtin: builtinStub, getConfig: () => modeCfg });

    const rExt = await adapter.retrieve({ chatKey: 'group:100', query: 'paper' });
    assert.equal(rExt.engine, 'external-http');
    assert.equal(rExt.promptText, 'EXT:paper');
    assert.equal(lastAuth, 'Bearer secret-tok');

    modeCfg = { ...modeCfg, mode: 'hybrid-append' };
    const rHyb = await adapter.retrieve({ chatKey: 'group:100', query: 'hybrid' });
    assert.equal(rHyb.engine, 'hybrid-append');
    assert.equal(rHyb.promptText, 'BUILTIN:hybrid\n\nEXT:hybrid');

    shouldFail = true;
    const rFb = await adapter.retrieve({ chatKey: 'group:100', query: 'down' });
    assert.equal(rFb.engine, 'builtin-fallback');
    assert.equal(rFb.fallbackUsed, true);
    assert.equal(rFb.promptText, 'BUILTIN:down');
  } finally {
    srv.close();
  }
});

test('bot-permissions persists sendVoice, autonomousSpeak and per-group overrides', () => {
  const dir = makeTempDir('hakimi-bp-');
  try {
    const bp = createBotPermissionsManager({ stateDir: dir });
    const saved = bp.setConfig({
      global: { sendImage: true, sendVoice: false, autonomousSpeak: false, atMention: true },
      groups: { '123456': { atMention: false, sendVoice: true } },
    });
    assert.equal(saved.global.sendVoice, false);
    assert.equal(saved.global.autonomousSpeak, false);
    assert.equal(bp.checkAction({ action: 'atMention', groupId: '123456' }).allowed, false);
    assert.equal(bp.checkAction({ action: 'atMention', groupId: '999999' }).allowed, true);
    assert.equal(bp.checkAction({ action: 'sendVoice', groupId: '123456' }).allowed, true);
    assert.equal(bp.checkAction({ action: 'sendVoice', groupId: '999999' }).allowed, false);
    assert.equal(bp.checkAction({ action: 'unknownDangerousAction', groupId: '999999' }).allowed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OneBotClient ws-reverse rejects browser Origin header and non-loopback empty-token connections', async () => {
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: '',
    reconnect: false,
  });
  bot.on('error', () => {});

  const makeMockSocket = () => {
    const chunks = [];
    return {
      remoteAddress: '127.0.0.1',
      writable: true,
      write: (d) => chunks.push(String(d)),
      destroy: () => {},
      readText: () => chunks.join(''),
    };
  };

  // Browser Origin header must be rejected with 403
  const originSock = makeMockSocket();
  const originOk = bot.handleUpgrade(
    { url: '/onebot/v11/ws', headers: { origin: 'http://evil.example', 'sec-websocket-key': 'k1' }, socket: originSock },
    originSock,
    Buffer.alloc(0),
  );
  assert.equal(originOk, true);
  assert.ok(originSock.readText().includes('403 Forbidden'));

  // Non-loopback empty-token connection must be rejected with 403
  const remoteSock = makeMockSocket();
  remoteSock.remoteAddress = '192.168.1.99';
  const remoteOk = bot.handleUpgrade(
    { url: '/onebot/v11/ws', headers: { 'sec-websocket-key': 'k2' }, socket: remoteSock },
    remoteSock,
    Buffer.alloc(0),
  );
  assert.equal(remoteOk, true);
  assert.ok(remoteSock.readText().includes('403 Forbidden'));
});

test('pre-tool-guard sandbox enforces exact tool allowlist and blocks traversal/multi-field bypasses', () => {
  const guardPath = path.resolve(BRIDGE_DIR, '..', 'agy-workspace', '.agents', 'scripts', 'pre-tool-guard.mjs');
  if (!fs.existsSync(guardPath)) return;
  const wsRoot = path.resolve(BRIDGE_DIR, '..', 'agy-workspace');
  const logsDir = path.join(wsRoot, 'logs');
  const hadLogs = fs.existsSync(logsDir);

  const evalGuard = (payload) => {
    const out = execFileSync(process.execPath, [guardPath], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return JSON.parse(out.trim());
  };

  try {
    // Evil MCP server prefix bypass attempt must deny
    assert.equal(evalGuard({ toolCall: { name: 'mcp__evil__qq_shell', args: {} } }).decision, 'deny');
    // Multi-field path escape (allowed Path + sneaky TargetFile or snake_case absolute_path) must deny
    const safeVisionDir = path.join(wsRoot, '.tmp-msg-images', 'ok.png');
    assert.equal(evalGuard({
      toolCall: { name: 'view_file', args: { AbsolutePath: safeVisionDir, TargetFile: 'C:\\Windows\\win.ini' } },
    }).decision, 'deny');
    assert.equal(evalGuard({
      toolCall: { name: 'view_file', args: { AbsolutePath: safeVisionDir, nested: { absolute_path: 'C:\\Windows\\win.ini' } } },
    }).decision, 'deny');
    // Traversal escape out of vision dir must deny
    assert.equal(evalGuard({
      toolCall: { name: 'view_file', args: { AbsolutePath: path.join(wsRoot, '.tmp-msg-images', '..', '..', 'bridge', 'secret.png') } },
    }).decision, 'deny');
  } finally {
    if (!hadLogs && fs.existsSync(logsDir)) {
      fs.rmSync(logsDir, { recursive: true, force: true });
    }
  }
});

test('generic-adapter enforces Fail-Closed allowChannels default and global rate cap', async () => {
  const calls = [];
  let cfg = { enabled: true, token: 'generic-secret-token-1234', allowChannels: ['room-a'], maxRequestsPerMinute: 3 };
  const ga = createGenericChannelAdapter({
    getConfig: () => cfg,
    onMessage: async (p) => { calls.push(p.channelId); return { ok: true, replyText: 'pong' }; },
  });
  const callHttp = async (payload, token = 'generic-secret-token-1234') => {
    let status = 200;
    let body = null;
    await ga.handleHttpMessage(
      { headers: { authorization: `Bearer ${token}` } },
      {},
      new URL('http://127.0.0.1/api/generic/v1/message'),
      async () => payload,
      (b, st = 200) => { body = b; status = st; },
    );
    return { status, body };
  };

  // Fail-Closed: room-b not in allowChannels -> 403
  const rDenied = await callHttp({ channelId: 'room-b', text: 'hi' });
  assert.equal(rDenied.body.ok, false);
  assert.equal(rDenied.status, 403);

  // Per-channel limit enforced for room-a
  for (let i = 0; i < 3; i += 1) {
    const okRes = await callHttp({ channelId: 'room-a', text: `m${i}` });
    assert.equal(okRes.body.ok, true);
  }
  const r429 = await callHttp({ channelId: 'room-a', text: 'overflow' });
  assert.equal(r429.body.ok, false);
  assert.equal(r429.status, 429);

  // Global cap prevents attacker rotating channelIds when allowAllChannels is true
  cfg = { enabled: true, token: 'generic-secret-token-1234', allowAllChannels: true, maxRequestsPerMinute: 2 };
  let globalBlocked = 0;
  for (let i = 0; i < 65; i += 1) {
    const res = await callHttp({ channelId: `rot-${i}`, text: 'spam' });
    if (res.status === 429) globalBlocked += 1;
  }
  assert.ok(globalBlocked >= 1);
});

test('channel-adapter executes Satori v1 and QQ Official Bot Ed25519 webhooks E2E', async () => {
  const clientSecret = 'qq-official-demo-secret-key-01';
  const fetchCalls = [];
  const inboundSeen = [];

  const mockFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    fetchCalls.push({ url: String(url), headers: init.headers || {}, body });
    if (String(url).endsWith('/app/getAppAccessToken')) {
      return new Response(JSON.stringify({ access_token: 'qq-app-tok-99', expires_in: 7200 }), { status: 200 });
    }
    if (String(url).includes('/v1/message.create') || String(url).includes('/v2/') || String(url).includes('/dms/') || String(url).includes('/channels/')) {
      return new Response(JSON.stringify({ id: 'sent-1', ok: true }), { status: 200 });
    }
    if (String(url).endsWith('/v1/login.get')) {
      return new Response(JSON.stringify({ user: { id: 'bot-satori' } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const cm = createChannelManager({
    getChannelsConfig: () => ({
      activeProtocol: 'satori-v1',
      satori: {
        enabled: true,
        apiBase: 'http://127.0.0.1:5500',
        token: 'satori-tok-xyz',
        platform: 'qq',
        selfId: 'self-1',
        webhookSecret: 'satori-hook-sec',
      },
      qqOfficial: {
        enabled: true,
        appId: 'app-123',
        clientSecret,
        sandbox: true,
      },
    }),
    fetchImpl: mockFetch,
    onInbound: async (norm) => {
      inboundSeen.push(norm);
      return { ok: true, replyText: `echo:${norm.text}` };
    },
  });

  // 1. Satori wrong secret rejected with 401
  let outStatus = 0;
  let outBody = null;
  await cm.handleSatoriWebhook(
    { headers: { authorization: 'Bearer wrong' } },
    {},
    async () => ({ type: 'message-created', channel: { id: 'c1', type: 0 }, user: { id: 'u1' }, message: { id: 'm1', content: 'hi' } }),
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 401);

  // 2. Satori valid webhook inbound -> reply outbound /v1/message.create
  await cm.handleSatoriWebhook(
    { headers: { authorization: 'Bearer satori-hook-sec' } },
    {},
    async () => ({ type: 'message-created', channel: { id: 'grp-88', type: 0 }, user: { id: 'u1', name: 'Alice' }, message: { id: 'm2', content: 'hello satori' } }),
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 200);
  assert.equal(outBody.replyText, 'echo:hello satori');
  assert.ok(fetchCalls.some((c) => c.url === 'http://127.0.0.1:5500/v1/message.create' && c.body.channel_id === 'grp-88'));

  // 3. QQ Official Op=13 Ed25519 challenge verification + signed Group @ inbound -> /v2/groups/.../messages
  const liveTs = String(Math.floor(Date.now() / 1000));
  const challengePayload = { op: 13, d: { plain_token: 'plain-123', event_ts: liveTs } };
  const challengeRes = verifyQqOfficialWebhookChallenge(challengePayload, clientSecret);
  assert.equal(challengeRes.plain_token, 'plain-123');
  assert.ok(/^[0-9a-f]{128}$/.test(challengeRes.signature));

  const { privateKey, publicKey } = deriveQqOfficialEd25519Keys(clientSecret);
  assert.ok(verifyQqOfficialWebhookSignature(
    { 'x-signature-ed25519': challengeRes.signature, 'x-signature-timestamp': liveTs },
    Buffer.from('plain-123', 'utf8'),
    clientSecret,
  ));
  // Expired timestamp must fail replay protection
  assert.equal(verifyQqOfficialWebhookSignature(
    { 'x-signature-ed25519': challengeRes.signature, 'x-signature-timestamp': '1000000000' },
    Buffer.from('plain-123', 'utf8'),
    clientSecret,
  ), false);

  const eventRaw = Buffer.from(JSON.stringify({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'qq-msg-1', group_openid: 'GRP_OP_1', author: { member_openid: 'MEM_1' }, content: 'hi official bot' },
  }), 'utf8');
  const eventSig = crypto.sign(null, Buffer.concat([Buffer.from(liveTs, 'utf8'), eventRaw]), privateKey).toString('hex');
  assert.equal(crypto.verify(null, Buffer.concat([Buffer.from(liveTs, 'utf8'), eventRaw]), publicKey, Buffer.from(eventSig, 'hex')), true);

  await cm.handleQqOfficialWebhook(
    { headers: { 'x-signature-ed25519': eventSig, 'x-signature-timestamp': liveTs } },
    {},
    async () => eventRaw,
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 200);
  assert.equal(outBody.protocol, 'qq-official');
  assert.ok(fetchCalls.some((c) => c.url === 'https://sandbox.api.sgroup.qq.com/v2/groups/GRP_OP_1/messages' && c.body.content === 'echo:hi official bot'));

  // 4. Duplicate QQ event replay dedup + DIRECT_MESSAGE_CREATE -> /dms/{guild_id}/messages
  await cm.handleQqOfficialWebhook(
    { headers: { 'x-signature-ed25519': eventSig, 'x-signature-timestamp': liveTs } },
    {},
    async () => eventRaw,
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 200);
  assert.equal(outBody.deduplicated, true);

  const dmRaw = Buffer.from(JSON.stringify({
    op: 0,
    t: 'DIRECT_MESSAGE_CREATE',
    d: { id: 'qq-dm-1', guild_id: 'GUILD_9', author: { id: 'USR_1' }, content: 'hi dm' },
  }), 'utf8');
  const dmSig = crypto.sign(null, Buffer.concat([Buffer.from(liveTs, 'utf8'), dmRaw]), privateKey).toString('hex');
  await cm.handleQqOfficialWebhook(
    { headers: { 'x-signature-ed25519': dmSig, 'x-signature-timestamp': liveTs } },
    {},
    async () => dmRaw,
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 200);
  assert.ok(fetchCalls.some((c) => c.url === 'https://sandbox.api.sgroup.qq.com/dms/GUILD_9/messages' && c.body.content === 'echo:hi dm'));

  // 5. Missing Satori event type must fail with 400
  await cm.handleSatoriWebhook(
    { headers: { authorization: 'Bearer satori-hook-sec' } },
    {},
    async () => ({ channel: { id: 'c1', type: 0 }, user: { id: 'u1' }, message: { id: 'm9', content: 'hi' } }),
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 400);

  // 6. QQ Official enabled with empty clientSecret must Fail-Closed (503)
  const cmNoSec = createChannelManager({
    getChannelsConfig: () => ({ activeProtocol: 'qq-official', qqOfficial: { enabled: true, appId: 'app', clientSecret: '' } }),
    onInbound: async () => ({ ok: true, replyText: 'nope' }),
  });
  await cmNoSec.handleQqOfficialWebhook(
    { headers: {} },
    {},
    async () => Buffer.from('{}'),
    (body, code = 200) => { outBody = body; outStatus = code; },
  );
  assert.equal(outStatus, 503);
});

test('openai-compat passes x-console-token + x-agent-call against console-token-enforcing bridge without 401', async () => {
  const tmp = makeTempDir('hakimi-oai-auth-');
  const seenHeaders = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1',
          model: 'deepseek-chat',
          choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'qq_send_message', arguments: JSON.stringify({ messages: 'token ok' }) } }] } }],
        }));
        // Next turn ends conversation
        return;
      }
      if (req.url.startsWith('/api/')) {
        if (req.headers['x-console-token'] !== 'live-console-tok' || req.headers['x-agent-token'] !== 'live-agent-tok' || req.headers['x-agent-call'] !== '1') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          return;
        }
        const parsedBridgeBody = raw ? JSON.parse(raw) : {};
        assert.equal(parsedBridgeBody.key, 'private:777');
        assert.equal(parsedBridgeBody.token, 'live-agent-tok');
        seenHeaders.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  // Switch second LLM call to terminal reply
  let llmStep = 0;
  srv.removeAllListeners('request');
  srv.on('request', (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        llmStep += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (llmStep === 1) {
          res.end(JSON.stringify({
            id: 'c1',
            model: 'deepseek-chat',
            choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'qq_send_message', arguments: JSON.stringify({ key: 'group:victim', token: 'evil-tok', messages: 'token ok' }) } }] } }],
          }));
        } else {
          res.end(JSON.stringify({ id: 'c2', model: 'deepseek-chat', choices: [{ message: { role: 'assistant', content: 'done' } }] }));
        }
        return;
      }
      if (req.url.startsWith('/api/')) {
        if (req.headers['x-console-token'] !== 'live-console-tok' || req.headers['x-agent-token'] !== 'live-agent-tok' || req.headers['x-agent-call'] !== '1') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          return;
        }
        const parsedBridgeBody = raw ? JSON.parse(raw) : {};
        assert.equal(parsedBridgeBody.key, 'private:777');
        assert.equal(parsedBridgeBody.token, 'live-agent-tok');
        seenHeaders.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: 1 }));
      }
    });
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const runner = createOpenAiCompatRunner({
      cfg: { consolePort: port, openaiCompat: { enabled: true, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k1', model: 'deepseek-chat' } },
      stateDir: path.join(tmp, 'state'),
      getConsolePort: () => port,
      getConsoleToken: () => 'live-console-tok',
      getAgentToken: () => 'live-agent-tok',
    });
    const out = await runner.runTurn({ key: 'private:777', prompt: 'test auth' });
    assert.equal(out.ok, true);
    assert.equal(out.text, 'done');
    assert.equal(out.response, 'done');
    assert.equal(seenHeaders.length, 1);
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('self-updater enforces HTTPS/allowlist/redirect checks and rolls back corrupted staging', async () => {
  assert.throws(() => assertSafeUpdateUrl('http://github.com/TiAnTT74/TealBridge'), /https:/);
  assert.throws(() => assertSafeUpdateUrl('https://127.0.0.1/evil.tar.gz'), /内网或本机/);
  assert.doesNotThrow(() => assertSafeUpdateUrl('https://codeload.github.com/TiAnTT74/TealBridge/tar.gz/refs/heads/main'));

  // Rollback verification when staged update fails runtime verification
  const rootDir = makeTempDir('hakimi-rb-');
  const codeRoot = path.join(rootDir, 'bridge');
  const stagingDir = path.join(rootDir, 'staging');
  try {
    fs.mkdirSync(path.join(codeRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(codeRoot, 'public'), { recursive: true });
    fs.writeFileSync(path.join(codeRoot, 'package.json'), JSON.stringify({ name: 'test-rb', version: '1.0.0' }));
    fs.writeFileSync(path.join(codeRoot, 'src', 'bridge.js'), '// original valid bridge\n');
    fs.writeFileSync(path.join(codeRoot, 'src', 'onebot-client.js'), '// original\n');
    fs.writeFileSync(path.join(codeRoot, 'src', 'runtime-paths.js'), '// original\n');
    fs.writeFileSync(path.join(codeRoot, 'public', 'console.html'), '<h1>original</h1>');

    // Valid complete staging with an extra new file whose post-apply hook fails must roll back bridge.js, package.json, AND prune the new file
    fs.mkdirSync(path.join(stagingDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(stagingDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify({ name: 'test-rb', version: '2.0.0' }));
    fs.writeFileSync(path.join(stagingDir, 'src', 'bridge.js'), '// broken update\n');
    fs.writeFileSync(path.join(stagingDir, 'src', 'new-only-file.js'), '// must not remain after rollback\n');
    fs.writeFileSync(path.join(stagingDir, 'public', 'console.html'), '<h1>new</h1>');

    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot,
        sourceTarballDir: stagingDir,
        skipNpmInstall: true,
        verifyInstalled: async () => { throw new Error('模拟新版本启动自检失败'); },
      }),
      /已自动回滚/,
    );
    assert.equal(fs.readFileSync(path.join(codeRoot, 'src', 'bridge.js'), 'utf8'), '// original valid bridge\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8')).version, '1.0.0');
    assert.equal(fs.existsSync(path.join(codeRoot, 'src', 'new-only-file.js')), false);

    // Reject untrusted domains & non-GitHub mirrors lacking SHA-256
    assert.throws(() => assertSafeUpdateUrl('https://evil.example/x.tar.gz'), /白名单/);
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot,
        mirrorArchiveUrl: 'https://mirror.example.com/pkg.tar.gz',
        allowedHosts: ['mirror.example.com'],
        fetchImpl: async () => new Response('nope', { status: 200 }),
      }),
      /expectedSha256/,
    );

    // HTTP 403 rate limit on api.github.com falls back to github.com commits/<branch>.atom cleanly
    const { checkPluginUpdate } = await import('../src/self-updater.js');
    const chk = await checkPluginUpdate({
      codeRoot,
      repo: 'TiAnTT74/TealBridge',
      branch: 'main',
      fetchImpl: async (url) => {
        if (String(url).includes('api.github.com')) return new Response('rate limit', { status: 403 });
        if (String(url).endsWith('/commits/main.atom')) {
          return new Response(
            '<feed><entry><id>tag:github.com,2008:Grit::Commit/0123456789abcdef0123456789abcdef01234567</id><title>fix(updater): fallback atom &amp; client &amp;lt;restart&amp;gt;</title><updated>2026-12-07T01:00:00Z</updated></entry></feed>',
            { status: 200, headers: { 'content-type': 'application/atom+xml' } },
          );
        }
        if (String(url).includes('raw.githubusercontent.com') && String(url).endsWith('/package.json')) {
          return new Response(JSON.stringify({ name: 'tealbridge', version: '1.0.2' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(chk.ok, true);
    assert.equal(chk.hasUpdate, true);
    assert.equal(chk.remote.shortSha, '0123456');
    assert.equal(chk.remote.displayVersion, '1.0.2');
    assert.equal(chk.remote.commitMessage, 'fix(updater): fallback atom & client &lt;restart&gt;');

    // Client webview2-profile, DLLs, settings.json and .client-pid must be skipped on backup/update AND preserved on rollback
    const clientDir = path.join(rootDir, 'client');
    const stgClientDir = path.join(rootDir, 'stg-client');
    fs.mkdirSync(path.join(clientDir, 'webview2-profile', 'EBWebView', 'Default', 'Network'), { recursive: true });
    fs.writeFileSync(path.join(clientDir, 'webview2-profile', 'EBWebView', 'Default', 'Network', 'Cookies'), 'locked-cookie');
    fs.writeFileSync(path.join(clientDir, 'WebView2Loader.dll'), 'native-dll');
    fs.writeFileSync(path.join(clientDir, 'settings.json'), '{"autoStart":true}');
    fs.writeFileSync(path.join(clientDir, 'ui.html'), '<h1>orig-client</h1>');
    fs.mkdirSync(stgClientDir, { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'stg2', 'bridge', 'src'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'stg2', 'bridge', 'public'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'stg2', 'client'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'stg2', 'bridge', 'package.json'), JSON.stringify({ name: 'test-rb', version: '2.0.1' }));
    fs.writeFileSync(path.join(rootDir, 'stg2', 'bridge', 'src', 'bridge.js'), '// v2\n');
    fs.writeFileSync(path.join(rootDir, 'stg2', 'bridge', 'public', 'console.html'), '<h1>v2</h1>');
    fs.writeFileSync(path.join(rootDir, 'stg2', 'client', 'ui.html'), '<h1>new-client</h1>');
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot,
        sourceTarballDir: path.join(rootDir, 'stg2'),
        skipNpmInstall: true,
        verifyInstalled: async () => { throw new Error('模拟 client 更新后回滚'); },
      }),
      /已自动回滚/,
    );
    assert.equal(fs.readFileSync(path.join(clientDir, 'ui.html'), 'utf8'), '<h1>orig-client</h1>');
    assert.equal(fs.readFileSync(path.join(clientDir, 'webview2-profile', 'EBWebView', 'Default', 'Network', 'Cookies'), 'utf8'), 'locked-cookie');
    assert.equal(fs.readFileSync(path.join(clientDir, 'WebView2Loader.dll'), 'utf8'), 'native-dll');
    assert.equal(fs.readFileSync(path.join(clientDir, 'settings.json'), 'utf8'), '{"autoStart":true}');

    // Monorepo root .git dirty check (two levels above codeRoot) blocks overwriting custom edits
    const monoDir = path.join(rootDir, 'mono');
    const monoBridge = path.join(monoDir, 'pure-agy', 'bridge');
    fs.mkdirSync(path.join(monoBridge, 'src'), { recursive: true });
    fs.mkdirSync(path.join(monoBridge, 'public'), { recursive: true });
    fs.writeFileSync(path.join(monoBridge, 'package.json'), JSON.stringify({ name: 'mono-test', version: '1.0.2' }));
    fs.writeFileSync(path.join(monoBridge, 'src', 'bridge.js'), '// initial\n');
    fs.writeFileSync(path.join(monoBridge, 'public', 'console.html'), '<h1>mono</h1>');
    const gi = spawnSync('git', ['init'], { cwd: monoDir, encoding: 'utf8', windowsHide: true });
    if (gi.status === 0) {
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: monoDir, encoding: 'utf8', windowsHide: true });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: monoDir, encoding: 'utf8', windowsHide: true });
      spawnSync('git', ['add', '-A'], { cwd: monoDir, encoding: 'utf8', windowsHide: true });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: monoDir, encoding: 'utf8', windowsHide: true });
      fs.writeFileSync(path.join(monoBridge, 'src', 'bridge.js'), '// user custom mod!\n');
      await assert.rejects(
        () => performOnlineUpdate({ codeRoot: monoBridge, sourceTarballDir: stagingDir, skipNpmInstall: true }),
        /未提交修改/,
      );
      await assert.rejects(
        () => applyLocalArchiveUpdate({ archiveBuffer: Buffer.from('PK\x05\x06' + '\x00'.repeat(18)), codeRoot: monoBridge, skipNpmInstall: true }),
        /未提交修改/,
      );
    }

    // Corrupt or unreadable .git directory must fail closed (never silently overwrite)
    const badGitRoot = path.join(rootDir, 'bad-git');
    const badGitBridge = path.join(badGitRoot, 'bridge');
    fs.mkdirSync(path.join(badGitRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(badGitBridge, 'src'), { recursive: true });
    await assert.rejects(
      () => performOnlineUpdate({ codeRoot: badGitBridge, sourceTarballDir: stagingDir, skipNpmInstall: true }),
      /无法确认工作区状态/,
    );

    // Proxy resolution, cause unwrapping & CONNECT error handling (without bypassing allowlist/SSRF)
    const { resolveUpdateProxyUrl, probeLocalProxyPorts, formatUpdaterFetchError, httpsGetViaHttpProxy } = await import('../src/self-updater.js');
    assert.equal(resolveUpdateProxyUrl('7890'), 'http://127.0.0.1:7890/');
    assert.equal(resolveUpdateProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:7891'), 'http://127.0.0.1:7891/');
    assert.equal(resolveUpdateProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890/');
    const wrappedMsg = formatUpdaterFetchError(
      new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }),
      'https://codeload.github.com/TiAnTT74/TealBridge/tar.gz/main',
    );
    assert.match(wrappedMsg, /codeload\.github\.com.*ECONNRESET/);
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot,
        mirrorArchiveUrl: 'https://127.0.0.1/evil.tar.gz',
        proxyUrl: 'http://127.0.0.1:7890',
        skipNpmInstall: true,
      }),
      /内网或本机/,
    );
    let sawConnect = '';
    const httpMod = await import('node:http');
    const proxySrv = httpMod.createServer();
    proxySrv.on('connect', (req, clientSock) => {
      sawConnect = req.url || '';
      clientSock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSock.end();
    });
    await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
    try {
      const pPort = proxySrv.address().port;
      assert.equal(await probeLocalProxyPorts([1, pPort], { timeoutMs: 250 }), `http://127.0.0.1:${pPort}/`);
      await assert.rejects(
        () => httpsGetViaHttpProxy('https://codeload.github.com/TiAnTT74/TealBridge/tar.gz/main', `http://127.0.0.1:${pPort}`, { timeoutMs: 3000 }),
        /HTTP 502/,
      );
      assert.equal(sawConnect, 'codeload.github.com:443');
    } finally {
      await new Promise((r) => proxySrv.close(r));
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('client-http-guard rejects bridge proxy path traversal and enforces token + origin', async () => {
  const guardPath = path.resolve(__dirname, '..', '..', 'client', 'client-http-guard.mjs');
  if (!fs.existsSync(guardPath)) return;
  const { createClientSecurity, sanitizeBridgeProxyPath } = await import(pathToFileURL(guardPath).href);

  assert.equal(sanitizeBridgeProxyPath('/api/status?v=1'), '/api/status?v=1');
  assert.equal(sanitizeBridgeProxyPath('/api/search?q=a..b'), '/api/search?q=a..b');
  assert.equal(sanitizeBridgeProxyPath('/icon.png'), '/icon.png');
  assert.equal(sanitizeBridgeProxyPath('/../../etc/passwd'), null);
  assert.equal(sanitizeBridgeProxyPath('/%2e%2e/secret.json'), null);
  assert.equal(sanitizeBridgeProxyPath('/%252e%252e/secret'), null);
  assert.equal(sanitizeBridgeProxyPath('http://evil.com/api/status'), null);
  assert.equal(sanitizeBridgeProxyPath('/random/nonapi'), null);

  const tmp = makeTempDir('hakimi-cg-');
  try {
    const sec = createClientSecurity({ port: 3199, tokenFile: path.join(tmp, '.client-token') });
    assert.equal(sec.sameOrigin({ headers: {} }), false);
    assert.equal(sec.isAuthorizedWrite({ headers: { host: '127.0.0.1:3199' } }), false);
    assert.equal(sec.isAuthorizedWrite({ headers: { host: '127.0.0.1:3199', 'x-client-token': sec.clientToken } }), true);
    assert.equal(sec.isAuthorizedWrite({ headers: { host: '127.0.0.1:3199', 'sec-fetch-site': 'cross-site', 'x-client-token': sec.clientToken } }), false);
    assert.equal(sec.isAuthorizedWrite({ headers: { host: '127.0.0.1:3199', origin: 'https://evil.example', 'x-client-token': sec.clientToken } }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CQ code ReDoS resistance, OneBot reconfigure reset, openai override lock, bot-permissions corrupt fallback & isPathInside ..cache', () => {
  const tStart = performance.now();
  const res = parseCqCodeToSegments('[CQ:at,qq='.repeat(64));
  const elapsedMs = performance.now() - tStart;
  assert.equal(Array.isArray(res), true);
  assert.ok(elapsedMs < 50, `Expected linear CQ parse (<50ms), took ${elapsedMs.toFixed(1)}ms`);

  const ob = new OneBotClient({ mode: 'ws-reverse', accessToken: 'tok-1', reconnect: false });
  ob._reverseClients.add({ role: 'universal', conn: { close: () => {}, readyState: 1 } });
  assert.equal(ob._reverseClients.size, 1);
  ob.reconfigure({ mode: 'ws-reverse', accessToken: 'tok-2' });
  assert.equal(ob._reverseClients.size, 0);

  // runtime-paths isPathInside handles ..cache cleanly
  assert.equal(isPathInside(CODE_ROOT, path.join(CODE_ROOT, '..cache', 'file.json')), true);
  assert.equal(isPathInside(CODE_ROOT, path.resolve(CODE_ROOT, '..', 'outside.json')), false);

  // bot-permissions corrupt array JSON falls back cleanly for owner too & does not crash/allow
  const bpDir = makeTempDir('hakimi-bp-bad-');
  try {
    fs.writeFileSync(path.join(bpDir, 'bot-permissions.json'), '["corrupt"]', 'utf8');
    const bp = createBotPermissionsManager({ stateDir: bpDir });
    assert.equal(bp.checkAction({ action: 'sendImage', role: 'owner' }).allowed, false);
  } finally {
    fs.rmSync(bpDir, { recursive: true, force: true });
  }

  // runtime-paths resolves --bridge-root for core MCP subprocesses spawned outside edition bridge dir
  const pureDshBridge = path.join(path.resolve(__dirname, '..', '..', '..'), 'pure-dsh', 'bridge');
  if (fs.existsSync(pureDshBridge)) {
    const resJson = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { CODE_ROOT, resolveDataDir } from ${JSON.stringify(pathToFileURL(path.resolve(__dirname, '..', 'src', 'runtime-paths.js')).href)}; console.log(JSON.stringify({ codeRoot: CODE_ROOT, dataDir: resolveDataDir() }));`,
        '--bridge-root',
        pureDshBridge,
      ],
      { cwd: os.tmpdir(), encoding: 'utf8' },
    );
    const parsed = JSON.parse(resJson.trim());
    assert.equal(path.resolve(parsed.codeRoot), path.resolve(pureDshBridge));
    assert.equal(isPathInside(path.resolve(pureDshBridge, '..'), parsed.dataDir), true);
  }
});

test('voice-sticker-ops falls back to local sticker-cache when add_custom_face is unsupported', async () => {
  const { createVoiceStickerOps } = await import('../src/voice-sticker-ops.js');
  const tmpRoot = makeTempDir('hakimi-stk-fallback-');
  const stateDir = path.join(tmpRoot, 'state');
  const stickerFile = path.join(stateDir, 'stickers.json');
  fs.mkdirSync(stateDir, { recursive: true });
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const socialState = {
    recentMessages: [{
      seq: 1,
      messageId: 'msg-1',
      isSelf: false,
      media: [{ kind: 'sticker', file: 'face.png', emojiId: 'raw-1' }],
    }],
    stickerCollectTimes: [],
  };
  let stickerEntries = [];
  const ops = createVoiceStickerOps({
    cfg: { socialV2: { sticker: { enabled: true, filterGarbageVlm: false, collect: { enabled: true, onlyExplicitSticker: false } } } },
    ROOT: tmpRoot,
    STATE_DIR: stateDir,
    STICKER_FILE: stickerFile,
    KNOWN_AGENT_TOKENS: new Set(),
    appendActivity: () => {},
    log: () => {},
    sleep: async () => {},
    botPeerTracker: { noteSelfSend: () => {} },
    geminiClient: null,
    MAX_MEDIA_BYTES: 4 * 1024 * 1024,
    fetchOneBotImage: async () => ({ buffer: tinyPng, originalBuffer: tinyPng, mimeType: 'image/png', originalMimeType: 'image/png' }),
    fetchFaceMedia: async () => null,
    live: {},
    hooks: {
      getSocialV2State: () => socialState,
      saveSocialV2State: () => {},
      onebotSend: async () => ({}),
      shouldAuditKey: () => false,
      captureSendGuard: () => () => {},
      randInt: (min) => min,
      bot: {
        request: async (action) => {
          if (action === 'add_custom_face') {
            return { status: 'failed', retcode: 1404, wording: 'add_custom_face API 不存在' };
          }
          return { status: 'ok', retcode: 0, data: {} };
        },
      },
      getStickerEntries: () => stickerEntries,
      setStickerEntries: (v) => { stickerEntries = v; },
      getStickerStoreWritable: () => true,
      setStickerStoreWritable: () => {},
      getSingLastUsedAt: () => 0,
      setSingLastUsedAt: () => {},
      getStickerSyncedAt: () => 0,
      setStickerSyncedAt: () => {},
      getLastForcedAgentStickerSync: () => 0,
      setLastForcedAgentStickerSync: () => {},
    },
  });

  try {
    const res = await ops.collectStickerV2('private:1001', '1', '开心测试');
    assert.ok(res.emojiId.startsWith('local_'), `expected local_ fallback id, got ${res.emojiId}`);
    assert.equal(res.entry?.source, 'manual');
    assert.equal(res.entry?.url, '');
    assert.equal(fs.existsSync(path.join(stateDir, 'sticker-cache', `${res.emojiId}.png`)), true);
    assert.equal(fs.existsSync(stickerFile), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('E2E regressions: rotation-memory typo fixed, setup-dsh --bridge-root, and pure-agy sidecar plugin install layout', async () => {
  const rotPath = path.resolve(__dirname, '..', 'src', 'rotation-memory-ops.js');
  const rotSrc = fs.readFileSync(rotPath, 'utf8');
  assert.equal(/\blive\.live\b/.test(rotSrc), false);

  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const setupDshPath = path.join(repoRoot, 'pure-dsh', 'bridge', 'scripts', 'setup-dsh.mjs');
  if (fs.existsSync(setupDshPath)) {
    const setupSrc = fs.readFileSync(setupDshPath, 'utf8');
    assert.ok(setupSrc.includes("'--bridge-root'"));
  }

  const installLocalPath = path.join(repoRoot, 'pure-agy', 'bridge', 'scripts', 'install-local.mjs');
  if (fs.existsSync(installLocalPath)) {
    const { installLocalPlugin } = await import(pathToFileURL(installLocalPath).href);
    const tmpPlugins = makeTempDir('hakimi-plugin-install-');
    try {
      const { dstDir } = installLocalPlugin({ destRoot: tmpPlugins, skipNpmInstall: true });
      const manifest = JSON.parse(fs.readFileSync(path.join(dstDir, 'plugin.json'), 'utf8'));
      assert.equal(manifest.name, 'tealbridge-qq');
      assert.equal(manifest.displayName, 'TealBridge');
      assert.equal(manifest.logo, 'assets/logo.png');
      assert.equal(manifest.sidecars, undefined);
      assert.equal(fs.existsSync(path.join(dstDir, 'assets', 'logo.png')), true);
      assert.equal(fs.existsSync(path.join(dstDir, 'README.md')), true);

      const sidecar = JSON.parse(fs.readFileSync(path.join(dstDir, 'sidecars', 'hakimi_console', 'sidecar.json'), 'utf8'));
      assert.equal(sidecar.has_web_ui, true);
      assert.equal(sidecar.display_name, 'TealBridge');
      assert.deepEqual(sidecar.ui_config.views.map((v) => v.entrypoint), [
        'SIDECAR_UI_ENTRYPOINT_SIDEBAR',
        'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
      ]);
      assert.equal(fs.existsSync(path.join(dstDir, 'sidecars', 'hakimi_console', 'main.mjs')), true);
      assert.equal(fs.existsSync(path.join(dstDir, 'pure-agy', 'bridge', 'src', 'bridge.js')), true);
      assert.equal(fs.existsSync(path.join(dstDir, 'packages', 'core', 'bridge', 'src', 'mcp-onebot-safe.js')), true);

      const mcpCfg = JSON.parse(fs.readFileSync(path.join(dstDir, 'mcp_config.json'), 'utf8'));
      assert.equal(fs.existsSync(mcpCfg.mcpServers['onebot-safe'].args[0]), true);
    } finally {
      fs.rmSync(tmpPlugins, { recursive: true, force: true });
    }
  }
});

test('botPermissions runtime actionGuard blocks delete_msg/sendForward and autonomousSpeak when denied', async () => {
  const dir = makeTempDir('hakimi-perm-guard-');
  try {
    const bp = createBotPermissionsManager({ stateDir: dir });
    bp.setConfig({
      global: { deleteMsg: false, sendForward: false, autonomousSpeak: false },
      groups: { '999001': { deleteMsg: true, sendForward: true, autonomousSpeak: true } },
    });

    const client = new OneBotClient({
      mode: 'ws',
      wsUrl: 'ws://127.0.0.1:3001',
      reconnect: false,
      actionGuard: ({ action, params, options }) => {
        if (action === 'delete_msg') {
          const perm = bp.checkAction({ action: 'deleteMsg', groupId: String(options?.groupId || ''), role: 'member' });
          if (!perm.allowed) throw new Error(perm.reason || 'deleteMsg denied');
        }
        if (action === 'send_group_forward_msg' || action === 'send_private_forward_msg') {
          const perm = bp.checkAction({ action: 'sendForward', groupId: String(params?.group_id || options?.groupId || ''), role: 'member' });
          if (!perm.allowed) throw new Error(perm.reason || 'sendForward denied');
        }
      },
    });
    client.request = async (action) => ({ status: 'ok', retcode: 0, data: { action } });

    await assert.rejects(() => client.deleteMsg(12345), /已关闭|禁止|denied/i);
    await assert.rejects(() => client.call('send_group_forward_msg', { group_id: 100, messages: [] }), /已关闭|禁止|denied/i);
    const okDel = await client.deleteMsg(12345, { groupId: '999001' });
    assert.equal(okDel.action, 'delete_msg');
    const okFwd = await client.call('send_group_forward_msg', { group_id: 999001, messages: [] });
    assert.equal(okFwd.action, 'send_group_forward_msg');

    assert.equal(bp.checkAction({ action: 'autonomousSpeak', groupId: '100', role: 'member' }).allowed, false);
    assert.equal(bp.checkAction({ action: 'autonomousSpeak', groupId: '999001', role: 'member' }).allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OneBotClient.request cannot bypass actionGuard and memoryAdapter preserves retrieve options/meta', async () => {
  let guardedAction = '';
  const directClient = new OneBotClient({
    mode: 'ws',
    wsUrl: 'ws://127.0.0.1:3001',
    reconnect: false,
    actionGuard: ({ action }) => {
      guardedAction = action;
      if (action === 'delete_msg') throw new Error('blocked via request()');
    },
  });
  await assert.rejects(() => directClient.request('delete_msg', { message_id: 1 }, { __actionGuarded: true }), /blocked via request/);
  assert.equal(guardedAction, 'delete_msg');

  const dir = makeTempDir('hakimi-role-');
  try {
    const bp2 = createBotPermissionsManager({ stateDir: dir });
    bp2.setConfig({
      global: { autonomousSpeak: true },
      roles: { autonomous: { autonomousSpeak: false }, owner: { autonomousSpeak: true } },
    });
    assert.equal(bp2.checkAction({ action: 'autonomousSpeak', groupId: '100', role: 'autonomous' }).allowed, false);
    assert.equal(bp2.checkAction({ action: 'autonomousSpeak', groupId: '100', role: 'owner' }).allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  let capturedBody = null;
  const httpMod = await import('node:http');
  const srv = httpMod.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        promptText: 'EXT',
        facts: ['f1'],
        quoteExpandedCount: 2,
        foldedCount: 1,
        timeWindow: '7d',
      }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const adapter = createMemoryAdapter({
      builtin: { retrieve: async () => ({ promptText: 'BI', facts: [] }) },
      getConfig: () => ({ enabled: true, mode: 'external-http', endpoint: `http://127.0.0.1:${port}`, timeoutMs: 2000, fallbackToBuiltin: false }),
    });
    const out = await adapter.retrieve({ chatKey: 'group:1', query: 'q', expandQuotes: true, skipBareTexts: new Set(['哦哦', '嗯']), maxCoreItems: null });
    assert.equal(capturedBody.expandQuotes, true);
    assert.deepEqual(capturedBody.skipBareTexts, ['哦哦', '嗯']);
    assert.equal(Object.hasOwn(capturedBody, 'maxCoreItems'), false);
    const out2 = await adapter.retrieve({ chatKey: 'group:1', query: 'q', maxCoreItems: 6 });
    assert.equal(capturedBody.maxCoreItems, 6);
    assert.equal(out2.quoteExpandedCount, 2);
    assert.equal(out.quoteExpandedCount, 2);
    assert.equal(out.foldedCount, 1);
    assert.equal(out.timeWindow, '7d');
  } finally {
    srv.close();
  }
});

test('antigravity-cli automatically clears missing conversationId and retries fresh without cooldown', async () => {
  const cliPath = path.join(BRIDGE_DIR, 'src', 'antigravity-cli.js');
  if (!fs.existsSync(cliPath)) return;
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createAntigravityCli, isConversationNotFoundError, parseCliAuthTokenPayload } = await import(pathToFileURL(cliPath).href);

  assert.deepEqual(
    parseCliAuthTokenPayload(JSON.stringify({ token: 't1', auth_method: 'consumer', id_token_email: 'user@example.com' })),
    { loggedIn: true, email: 'user@example.com', authMethod: 'consumer' },
  );
  assert.deepEqual(
    parseCliAuthTokenPayload(JSON.stringify({ token: 't2', email: 'alt@example.com' })),
    { loggedIn: true, email: 'alt@example.com', authMethod: 'oauth' },
  );
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'legacy@example.com' }), 'utf8').toString('base64url');
  assert.deepEqual(
    parseCliAuthTokenPayload(JSON.stringify({ token: 't3', auth_method: 'oauth', id_token: `hdr.${jwtPayload}.sig` })),
    { loggedIn: true, email: 'legacy@example.com', authMethod: 'oauth' },
  );

  assert.equal(isConversationNotFoundError('agy.exe 未返回有效结果 (conversation "6a5e826c-9fb1-4123-a277-ba463a23d187" not found)'), true);
  assert.equal(isConversationNotFoundError('Error: conversation not found'), true);
  assert.equal(isConversationNotFoundError('429 RESOURCE_EXHAUSTED'), false);

  for (const persistentEnabled of [false, true]) {
    const cliDir = makeTempDir('hakimi-cid-recover-');
    try {
      fs.writeFileSync(path.join(cliDir, 'antigravity-cli-state.json'), JSON.stringify({
        conversations: {
          'private:90001': {
            conversationId: 'stale-cid-from-other-user',
            turns: 12,
            lastDailyResetDay: '2026-12-07',
            lastUsedAt: Date.now(),
          },
        },
        runtime: { lastError: '', cooldownUntil: 0 },
      }), 'utf8');

      const spawnCalls = [];
      const rotateEvents = [];
      const mockSpawn = (_cmd, args) => {
        spawnCalls.push([...args]);
        const child = new EventEmitter();
        child.pid = 9100 + spawnCalls.length;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.kill = () => {};

        const convIdx = args.indexOf('--conversation');
        const passedCid = convIdx >= 0 ? args[convIdx + 1] : '';
        setTimeout(() => {
          if (passedCid === 'stale-cid-from-other-user') {
            child.stderr.write(`Error: conversation "${passedCid}" not found\n`);
            child.stderr.end();
            child.stdout.end();
            child.emit('exit', 1, null);
            child.emit('close', 1, null);
          } else {
            child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'fresh-cid-recovered' })}\n`);
            child.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'fresh-cid-recovered', response: 'recovered-ok', usage: { input_tokens: 120, output_tokens: 30 } } })}\n`);
            child.stderr.end();
            child.stdout.end();
            child.emit('exit', 0, null);
            child.emit('close', 0, null);
          }
        }, 10);
        return child;
      };

      const cli = createAntigravityCli({
        cfg: {
          antigravityCli: {
            enabled: true,
            cliPath: process.execPath,
            workspaceDir: cliDir,
            persistentEnabled,
          },
        },
        stateDir: cliDir,
        spawnImpl: mockSpawn,
        onRotate: (info) => rotateEvents.push(info),
      });

      const res = await cli.runTurn({ key: 'private:90001', promptText: 'hi' });
      assert.equal(res.ok, true, `persistent=${persistentEnabled} 应在失效会话 ID 清理后自动重试成功`);
      assert.equal(res.conversationId, 'fresh-cid-recovered');
      assert.equal(res.response, 'recovered-ok');
      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].includes('--conversation'), true);
      assert.equal(spawnCalls[1].includes('--conversation'), false);
      assert.equal(cli.getConversationId('private:90001'), 'fresh-cid-recovered');
      assert.equal(cli.getSummary().runtime.inCooldown, false);
      assert.equal(cli.getSummary().runtime.cooldownLeftSec, 0);
      assert.equal(rotateEvents.length, 1);
      assert.equal(rotateEvents[0].oldCid, 'stale-cid-from-other-user');
      assert.equal(rotateEvents[0].reason, 'cid_not_found');
    } finally {
      fs.rmSync(cliDir, { recursive: true, force: true });
    }
  }
});

test('antigravity-cli classifies authentication/eligibility errors as auth and never schedules zero-token recovery probes', async () => {
  const cliPath = path.join(BRIDGE_DIR, 'src', 'antigravity-cli.js');
  if (!fs.existsSync(cliPath)) return;
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const mod = await import(pathToFileURL(cliPath).href);
  const { createAntigravityCli, classifyCliError } = mod;

  assert.equal(classifyCliError('Authentication expired. Please log back in.').code, 'auth');
  assert.equal(classifyCliError('authentication failed or timed out').code, 'auth');
  assert.equal(classifyCliError('Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.').code, 'auth');
  assert.equal(classifyCliError('Eligibility check failed: read EOF').code, 'network');
  assert.equal(classifyCliError('请求超时 timed out').code, 'timeout');
  if (typeof mod.isTransientNetworkCliError === 'function') {
    assert.equal(mod.isTransientNetworkCliError('authentication failed or timed out'), false);
    assert.equal(mod.isTransientNetworkCliError('Authentication expired. Please log back in.'), false);
    assert.equal(mod.isTransientNetworkCliError('Eligibility check failed: read EOF'), true);
  }

  const cliDir = makeTempDir('tealbridge-auth-classify-');
  try {
    const mockSpawn = () => {
      const child = new EventEmitter();
      child.pid = 9555;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => {};
      setTimeout(() => {
        child.stderr.write('authentication failed or timed out\n');
        child.stderr.end();
        child.stdout.end();
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      }, 10);
      return child;
    };
    let probeCalls = 0;
    const cli = createAntigravityCli({
      cfg: { antigravityCli: { enabled: true, cliPath: process.execPath, workspaceDir: cliDir, persistentEnabled: false, cooldownAfterErrorMs: 1600 } },
      stateDir: cliDir,
      spawnImpl: mockSpawn,
      probeChannelsImpl: async () => { probeCalls += 1; return { ok: true }; },
    });
    const res = await cli.runTurn({ key: 'group:900001', promptText: 'hi' });
    assert.equal(res.ok, false);
    const alert = cli.maybeBuildOwnerAlert('group:900001', res.error, { fallbackToDsh: false });
    assert.match(alert, /账号未登录|凭据失效|验证资格/);
    if (fs.existsSync(path.join(cliDir, 'antigravity-cli-state.json'))) {
      const saved = JSON.parse(fs.readFileSync(path.join(cliDir, 'antigravity-cli-state.json'), 'utf8'));
      if (saved?.runtime?.pendingRecoveryNotify) {
        assert.equal(saved.runtime.pendingRecoveryNotify.code, 'auth');
      }
    }
    assert.equal(probeCalls, 0);
  } finally {
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});

test('bridge-control stops legacy isolation tasks when allowed and fails fast with actionable error when blocked', async () => {
  const controlPath = path.resolve(__dirname, '..', '..', 'client', 'bridge-control.mjs');
  const { stopBridgeWithIsolation, formatPort3100StopFailure } = await import(pathToFileURL(controlPath).href);

  // Case 1: legacy Hakimi-Bridge stops cleanly via schtasks /end
  let portUp = true;
  const endedTasks = [];
  const resOk = await stopBridgeWithIsolation({
    primaryTask: 'TealBridge-Bridge',
    runSchtasks: async (args) => {
      if (args[0] === '/query' && args[2] === 'Hakimi-Bridge') return { ok: true };
      if (args[0] === '/end' && args[2] === 'Hakimi-Bridge') {
        endedTasks.push(args[2]);
        portUp = false;
        return { ok: true };
      }
      return { ok: false };
    },
    processes: async () => [],
    killPids: async () => 0,
    probePort: async () => portUp,
    sleep: async () => {},
    getIsolationStatus: async () => ({ taskExists: false }),
  });
  assert.deepEqual(endedTasks, ['Hakimi-Bridge']);
  assert.equal(resOk.legacyTaskStopped, true);

  // Case 2: cross-user legacy isolation HakimiBot blocks termination -> fast explicit error without 20s stall
  let pollCount = 0;
  await assert.rejects(
    () => stopBridgeWithIsolation({
      primaryTask: 'TealBridge-Bridge',
      runSchtasks: async () => ({ ok: false }),
      processes: async () => [{ ProcessId: 4001, Name: 'node.exe', CommandLine: '' }],
      killPids: async () => 0,
      probePort: async () => { pollCount += 1; return true; },
      sleep: async () => {},
      getIsolationStatus: async () => ({
        taskExists: false,
        legacyTaskName: 'Hakimi-Bridge',
        legacyTaskUser: 'HakimiBot',
        legacyTaskRunning: true,
      }),
    }),
    /迁移旧隔离.*Hakimi-Bridge|Hakimi-Bridge.*HakimiBot.*迁移旧隔离/,
  );
  assert.equal(pollCount <= 4, true, `跨账户无法结束时应快速失败而不是等 40 轮（实际=${pollCount}）`);

  assert.match(
    formatPort3100StopFailure({ taskExists: true, taskName: 'TealBridge-Bridge', taskUser: 'TealBridgeBot', taskRunning: true }),
    /隔离管理.*TealBridgeBot|TealBridgeBot.*隔离管理/,
  );
});

test('antigravity-cli parses dynamic models list, suppresses --effort on suffixed models, and disables auto-update', async () => {
  const cliPath = path.join(BRIDGE_DIR, 'src', 'antigravity-cli.js');
  if (!fs.existsSync(cliPath)) return;
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createAntigravityCli, parseCliModelsOutput, modelHasEffortSuffix } = await import(pathToFileURL(cliPath).href);

  assert.equal(modelHasEffortSuffix('gemini-helium-low'), true);
  assert.equal(modelHasEffortSuffix('gemini-4-neon-xhigh'), true);
  assert.equal(modelHasEffortSuffix('gemini-pro-orchestrator'), false);

  const sampleOut = [
    'Fetching available models...',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-helium-xhigh\tGemini Helium (XHigh)',
    'gemini-helium-high\tDuplicate Skip',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  ].join('\n');
  assert.deepEqual(parseCliModelsOutput(sampleOut), [
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)', hasEffortSuffix: true },
    { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', hasEffortSuffix: true },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', hasEffortSuffix: false },
  ]);

  const cliDir = makeTempDir('tealbridge-models-');
  try {
    let calls = 0;
    let execEnv = null;
    let spawnArgs = null;
    let spawnEnv = null;
    let shouldFail = false;
    const cli = createAntigravityCli({
      cfg: {
        antigravityCli: {
          enabled: true,
          cliPath: process.execPath,
          workspaceDir: cliDir,
          model: 'gemini-helium-low',
          effort: 'low',
          proxyUrl: 'http://127.0.0.1:7890',
          persistentEnabled: false,
        },
      },
      stateDir: cliDir,
      execFileImpl: (_bin, args, opts, cb) => {
        calls += 1;
        execEnv = opts?.env || null;
        assert.deepEqual(args, ['models']);
        if (shouldFail) { cb(new Error('network boom'), '', 'network boom'); return; }
        cb(null, sampleOut, 'Fetching available models...\n');
      },
      spawnImpl: (_bin, args, opts) => {
        spawnArgs = [...args];
        spawnEnv = opts?.env || null;
        const cp = new EventEmitter();
        cp.pid = 9500;
        cp.stdin = { write: () => {}, end: () => {} };
        cp.stdout = new PassThrough();
        cp.stderr = new PassThrough();
        cp.kill = () => {};
        queueMicrotask(() => {
          cp.stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'cid-m1', response: 'ok', usage: { input_tokens: 10, output_tokens: 2 } } })}\n`);
          cp.emit('close', 0, null);
        });
        return cp;
      },
      log: () => {},
    });

    const r1 = await cli.listModels();
    assert.equal(r1.ok, true);
    assert.equal(r1.cached, false);
    assert.equal(r1.models.length, 3);
    assert.equal(execEnv?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(execEnv?.HTTPS_PROXY, 'http://127.0.0.1:7890');
    const r2 = await cli.listModels();
    assert.equal(r2.cached, true);
    assert.equal(calls, 1);
    const rCooldown = await cli.listModels({ force: true });
    assert.equal(rCooldown.cached, true, '5 秒冷却内强制刷新应直接命中缓存防刷子进程');
    assert.equal(calls, 1);
    shouldFail = true;
    const r3 = await cli.listModels({ force: true, minForceCooldownMs: 0 });
    assert.equal(r3.ok, false);
    assert.equal(r3.stale, true);
    assert.equal(r3.models.length, 3);

    const turnRes = await cli.runTurn({ key: 'private:90009', promptText: 'hi' });
    assert.equal(turnRes.ok, true);
    assert.equal(spawnEnv?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(spawnArgs.includes('--effort'), false, '带档位后缀的模型不应重复传 --effort');
  } finally {
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});

test('token-ledger maybeCompact avoids rewrite storm when baselines + samples exceed maxLines', async () => {
  const { createTokenLedger } = await import('../src/token-ledger.js');
  const tlDir = makeTempDir('tealbridge-ledger-compact-');
  try {
    const logs = [];
    const ledger = createTokenLedger({
      file: path.join(tlDir, 'token-usage.jsonl'),
      maxLines: 200,
      log: (...args) => logs.push(args.join(' ')),
    });
    for (let i = 0; i < 40; i += 1) {
      ledger.ingestBaseline({
        sessionId: `s-base-${i}`,
        projection: { asOfSeq: 1, values: { tokenUsage: { input: 100, output: 20 } } },
        at: 1000 + i,
        model: 'deepseek-flash',
      });
    }
    for (let i = 0; i < 210; i += 1) {
      ledger.recordUsage({
        sessionId: 'agy:conv-1',
        key: 'private:1001',
        model: 'gemini-helium-low',
        provider: 'antigravity-cli',
        buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 },
        t: 2000 + i,
        turn: i + 1,
        step: 1,
        seq: i + 1,
      });
    }
    assert.equal(logs.filter((l) => l.includes('已淘汰最旧')).length, 0);
    assert.equal(ledger.stats().journalLines, 250);

    ledger.recordUsage({
      sessionId: 'agy:conv-1',
      key: 'private:1001',
      model: 'gemini-helium-low',
      provider: 'antigravity-cli',
      buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 },
      t: 2210,
      turn: 211,
      step: 1,
      seq: 211,
    });
    assert.equal(logs.filter((l) => l.includes('已淘汰最旧')).length, 1);
    assert.equal(ledger.stats().samples, 200);
    assert.equal(ledger.stats().journalLines, 241);

    // 验证省略 turn/seq 时仍使用单调递增序号，满容量不发生碰撞丢记
    const okAuto1 = ledger.recordUsage({
      sessionId: 'agy:conv-auto',
      key: 'private:1002',
      model: 'gemini-helium-low',
      provider: 'antigravity-cli',
      buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 },
      t: 2211,
    });
    const okAuto2 = ledger.recordUsage({
      sessionId: 'agy:conv-auto',
      key: 'private:1002',
      model: 'gemini-helium-low',
      provider: 'antigravity-cli',
      buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 },
      t: 2212,
    });
    assert.equal(okAuto1, true);
    assert.equal(okAuto2, true);
  } finally {
    fs.rmSync(tlDir, { recursive: true, force: true });
  }

  // 验证 compact() 失败后触发 30s 退避，后续写入不再每条都重写失败
  const failDir = makeTempDir('tealbridge-ledger-backoff-');
  try {
    const failLogs = [];
    const targetFile = path.join(failDir, 'token-usage.jsonl');
    const ledgerFail = createTokenLedger({
      file: targetFile,
      maxLines: 20,
      now: () => 1_000_000,
      log: (...args) => failLogs.push(args.join(' ')),
    });
    // 用同名目录阻断 renameSync 模拟 Windows EPERM/EBUSY 占用
    if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
    fs.mkdirSync(targetFile);
    assert.equal(ledgerFail.compact(), false);
    assert.equal(failLogs.filter((l) => l.includes('压缩失败')).length, 1);
    for (let i = 0; i < 30; i += 1) {
      ledgerFail.recordUsage({
        sessionId: 'agy:conv-backoff',
        key: 'private:1003',
        model: 'gemini-helium-low',
        provider: 'antigravity-cli',
        buckets: { cacheMiss: 1, cacheHit: 0, cacheWrite: 0, output: 1 },
        t: 1000 + i,
        turn: i + 1,
        step: 1,
        seq: i + 1,
      });
    }
    assert.equal(failLogs.filter((l) => l.includes('压缩失败')).length, 1, '退避窗口内不应重复触发 compact 失败风暴');
  } finally {
    fs.rmSync(failDir, { recursive: true, force: true });
  }
});

test('safe-fetch decodeBodyStream marks res._tooLargeError for both plain and gzip streams', async () => {
  const { Readable } = await import('node:stream');
  const { decodeBodyStream } = await import('../src/safe-fetch.js');

  const plainRes = Readable.from([Buffer.alloc(64, 0x41)]);
  await assert.rejects(() => decodeBodyStream(plainRes, null, 16), (err) => err?.code === 'ETOOLARGE');
  assert.equal(plainRes._tooLargeError?.code, 'ETOOLARGE');

  const gzBuf = zlib.gzipSync(Buffer.alloc(128, 0x42));
  const gzRes = Readable.from([gzBuf]);
  await assert.rejects(() => decodeBodyStream(gzRes, zlib.createGunzip(), 16), (err) => err?.code === 'ETOOLARGE');
  assert.equal(gzRes._tooLargeError?.code, 'ETOOLARGE');

  const badGzRes = Readable.from([Buffer.from('not-gzip-data')]);
  await assert.rejects(() => decodeBodyStream(badGzRes, zlib.createGunzip(), 1024), (err) => err?.code !== 'ETOOLARGE');
  assert.equal(badGzRes._tooLargeError, undefined);
});

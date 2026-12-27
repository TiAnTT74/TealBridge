// src/api/routes/onebot-routes.js
// Standard OneBot v11 onboarding wizard, connection test, local config import,
// safe read-only proxy, silence judge controls, and runtime path inspection.

import {
  ONEBOT_PRESETS,
  discoverLocalOneBotConfig,
  normalizeOneBotConfig,
  probeOneBotConnection,
} from '../../onebot-client.js';
import { persistOneBotEndpoint, resolveOneBotSection } from '../../onebot-conn.js';
import { normalizeTrafficGuardConfig } from '../../traffic-guard.js';
import {
  applyLocalArchiveUpdate,
  checkPluginUpdate,
  getLocalVersionInfo,
  performOnlineUpdate,
} from '../../self-updater.js';
import { normalizeGenericChannelConfig } from '../../generic-adapter.js';
import { normalizeChannelsConfig } from '../../channel-adapter.js';
import { normalizeSharedMemoryConfig } from '../../shared-memory.js';
import { normalizeOpenAiCompatConfig } from '../../openai-compat.js';
import { writeConfigPreservingDpapi, maskSecretValue } from '../../ops/dpapi-secrets.js';

function redactOneBotSection(section = {}) {
  const s = section && typeof section === 'object' ? section : {};
  const acc = String(s.accessToken || '');
  const httpAcc = String(s.httpAccessToken || '');
  return {
    ...s,
    accessToken: '',
    httpAccessToken: '',
    accessTokenMasked: maskSecretValue(acc),
    httpAccessTokenMasked: maskSecretValue(httpAcc),
    hasAccessToken: Boolean(acc),
    hasHttpAccessToken: Boolean(httpAcc),
  };
}

const SAFE_READ_ACTIONS = new Set([
  'get_login_info',
  'get_group_list',
  'get_group_msg_history',
]);

export function registerOneBotRoutes(add, deps) {
  const { cfg, fs, path, ROOT, CODE_ROOT, bot, log, allowed, silenceJudge, trafficGuard, botPermissions, sharedMemory, genericAdapter, channelManager, openAiCompat } = deps;

  const persistConfigSection = (patchFn) => {
    const cfgFile = path.join(ROOT, 'config.json');
    if (!fs.existsSync(cfgFile)) return;
    writeConfigPreservingDpapi(cfgFile, patchFn);
  };

  const isAgentCall = (req) => Boolean(req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined);

  add({
    method: 'GET',
    path: '/api/onebot/presets',
    desc: '获取 OneBot v11 预设与当前连接摘要',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      sendJson({
        ok: true,
        presets: ONEBOT_PRESETS,
        current: redactOneBotSection(resolveOneBotSection(cfg)),
        transport: bot?.activeTransportSummary ?? null,
        connected: Boolean(bot?.isConnected),
        self: bot?.selfInfo ?? null,
        implementation: bot?.peerImplementation ?? null,
        consolePort: Number(cfg.consolePort) || 3100,
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/onebot/import-local',
    desc: '扫描并读取本机 OneBot 实现（NapCat/LLOneBot/Lagrange/OpenQQ/SnowLuma）配置',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = await readBody();
      const customPath = String(body?.path ?? '').trim();
      const preferredPreset = String(body?.preset ?? '').trim();
      const found = await discoverLocalOneBotConfig(customPath, { preferredPreset });
      sendJson(found);
    },
  });

function resolveOneBotPayloadWithSecrets(body, curSec) {
  const mergedBody = { ...(body || {}) };
  if (!mergedBody.clearAccessToken) {
    const incomingAcc = String(mergedBody.accessToken ?? '').trim();
    if (!incomingAcc || incomingAcc.includes('****')) mergedBody.accessToken = curSec.accessToken || '';
  } else {
    mergedBody.accessToken = '';
  }
  if (!mergedBody.clearHttpAccessToken) {
    const incomingHttpAcc = String(mergedBody.httpAccessToken ?? '').trim();
    if (!incomingHttpAcc || incomingHttpAcc.includes('****')) mergedBody.httpAccessToken = curSec.httpAccessToken || '';
  } else {
    mergedBody.httpAccessToken = '';
  }
  return normalizeOneBotConfig(mergedBody, curSec);
}

  add({
    method: 'POST',
    path: '/api/onebot/test',
    desc: '探测指定或当前 OneBot v11 连接状态',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = await readBody();
      const curSec = resolveOneBotSection(cfg);
      const candidate = body?.useActive
        ? curSec
        : { ...resolveOneBotPayloadWithSecrets(body, curSec), clearAccessToken: Boolean(body?.clearAccessToken) };
      const result = await probeOneBotConnection(candidate, bot, curSec);
      sendJson(result);
    },
  });

  add({
    method: 'POST',
    path: '/api/onebot/config',
    desc: '保存 OneBot v11 配置并立即热重连（免重启）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = await readBody();
      const curSec = resolveOneBotSection(cfg);
      const next = resolveOneBotPayloadWithSecrets(body, curSec);
      // 先原子持久化到磁盘，写盘成功后再更新运行期 cfg 与热重连，避免写盘失败污染内存状态
      try {
        const cfgFile = path.join(ROOT, 'config.json');
        persistOneBotEndpoint(cfgFile, next);
      } catch (err) {
        sendJson({ ok: false, error: `写入 config.json 失败：${err?.message ?? err}` }, 500);
        return;
      }
      cfg.onebot = {
        ...next,
        followDiscoveredEndpoint: body?.followDiscoveredEndpoint !== false,
      };
      if (cfg.snowluma && typeof cfg.snowluma === 'object') {
        cfg.snowluma = {
          ...cfg.snowluma,
          wsUrl: next.wsUrl,
          httpUrl: next.httpUrl,
          accessToken: next.httpAccessToken || next.accessToken,
        };
      }
      let transport = null;
      if (bot && typeof bot.reconfigure === 'function') {
        transport = await bot.reconfigure(next);
      }
      log?.(`[onebot] 配置已热更新并重连：mode=${next.mode}, preset=${next.preset}`);
      sendJson({
        ok: true,
        saved: true,
        onebot: redactOneBotSection(next),
        transport,
      });
    },
  });

  add({
    method: 'GET',
    path: '/api/onebot/contacts',
    desc: '拉取已登录 QQ 的群列表与好友列表，用于接入向导一键勾选白名单',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!bot || !bot.isConnected) {
        sendJson({ ok: false, error: 'OneBot 尚未连接，请先完成第 1~2 步并确认状态显示已连接' });
        return;
      }
      const allowGroups = new Set((cfg.allow?.groups ?? []).map(String));
      const allowPrivate = new Set((cfg.allow?.private ?? []).map(String));
      let groups = [];
      let friends = [];
      try {
        const gl = await bot.getGroupList({ timeoutMs: 8000 });
        if (Array.isArray(gl)) {
          groups = gl.map((g) => ({
            group_id: String(g.group_id ?? ''),
            group_name: String(g.group_name || g.group_id || ''),
            member_count: Number(g.member_count || 0),
            allowed: allowGroups.has(String(g.group_id ?? '')),
          })).filter((g) => g.group_id);
        }
      } catch {}
      try {
        const fl = await bot.getFriendList({ timeoutMs: 8000 });
        if (Array.isArray(fl)) {
          friends = fl.map((f) => ({
            user_id: String(f.user_id ?? ''),
            nickname: String(f.remark || f.nickname || f.user_id || ''),
            allowed: allowPrivate.has(String(f.user_id ?? '')),
          })).filter((f) => f.user_id);
        }
      } catch {}
      sendJson({
        ok: true,
        groups,
        friends,
        allowGroups: [...allowGroups],
        allowPrivate: [...allowPrivate],
        allowAllWhenEmpty: cfg.allowAllWhenEmpty === true,
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/onebot/safe-read',
    desc: '供受限 MCP 调用的只读白名单 OneBot 代理（支持 ws-reverse / ws / hybrid）',
    handler: async ({ req, readBody, sendJson }) => {
      const body = await readBody();
      const action = String(body?.action || '').trim();
      const params = (body?.params && typeof body.params === 'object') ? body.params : {};
      if (!SAFE_READ_ACTIONS.has(action)) {
        sendJson({ ok: false, error: `只读安全代理不允许动作: ${action}` }, 403);
        return;
      }
      if (!bot) {
        sendJson({ ok: false, error: 'OneBot 客户端未初始化' }, 503);
        return;
      }
      if (action === 'get_group_msg_history') {
        const g = String(params.group_id ?? '').trim();
        if (!g || (typeof allowed === 'function' && !allowed('group', g, cfg))) {
          sendJson({ ok: false, error: `拒绝：群 ${g || '?'} 不在允许读取的白名单内` }, 403);
          return;
        }
      }
      try {
        const data = await bot.call(action, params, { timeoutMs: 15000 });
        if (action === 'get_group_list' && Array.isArray(data) && typeof allowed === 'function') {
          const filtered = data
            .filter((g) => allowed('group', String(g?.group_id ?? ''), cfg))
            .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
          sendJson({ ok: true, data: filtered });
          return;
        }
        sendJson({ ok: true, data });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 502);
      }
    },
  });

  add({
    method: 'GET',
    path: '/api/silence-judge',
    desc: '获取沉默轮旁路判官配置与省流统计',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!silenceJudge) {
        sendJson({ ok: true, config: { mode: 'off', threshold: 0.45 }, stats: null });
        return;
      }
      sendJson({
        ok: true,
        config: silenceJudge.getConfig(),
        stats: silenceJudge.getStats(),
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/silence-judge',
    desc: '更新沉默轮旁路判官配置并持久化',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = await readBody();
      if (body?.resetStats === true && silenceJudge) {
        silenceJudge.resetStats();
      }
      const updated = silenceJudge
        ? silenceJudge.updateConfig(body || {})
        : { mode: 'off', threshold: 0.45 };
      cfg.silenceJudge = { ...updated };
      if (cfg.socialV2 && typeof cfg.socialV2 === 'object') {
        cfg.socialV2.silenceJudge = { ...updated };
      }
      try {
        const cfgFile = path.join(ROOT, 'config.json');
        if (fs.existsSync(cfgFile)) {
          let rawText = fs.readFileSync(cfgFile, 'utf8');
          const hadBom = rawText.charCodeAt(0) === 0xFEFF;
          if (hadBom) rawText = rawText.slice(1);
          const disk = JSON.parse(rawText);
          disk.socialV2 = disk.socialV2 && typeof disk.socialV2 === 'object' ? disk.socialV2 : {};
          disk.socialV2.silenceJudge = { ...updated };
          const serialized = JSON.stringify(disk, null, 2) + '\n';
          fs.writeFileSync(cfgFile, hadBom ? `\uFEFF${serialized}` : serialized, 'utf8');
        }
      } catch (err) {
        sendJson({ ok: false, error: `保存失败：${err?.message ?? err}` }, 500);
        return;
      }
      sendJson({ ok: true, config: updated, stats: silenceJudge?.getStats?.() ?? null });
    },
  });

  add({
    method: 'GET',
    path: '/api/traffic-guard',
    desc: '查看防大群高频 @ 与全局异常流量风控状态',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      sendJson({
        ok: true,
        status: trafficGuard?.getStatus?.() ?? null,
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/traffic-guard',
    desc: '更新大群 @ 限频与异常流量熔断阈值并持久化',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = await readBody();
      if (body?.resetCircuit === true && trafficGuard?.resetCircuit) {
        trafficGuard.resetCircuit();
      }
      const next = normalizeTrafficGuardConfig({ ...(cfg.trafficGuard || {}), ...(body || {}) });
      cfg.trafficGuard = next;
      try {
        const cfgFile = path.join(ROOT, 'config.json');
        if (fs.existsSync(cfgFile)) {
          let rawText = fs.readFileSync(cfgFile, 'utf8');
          const hadBom = rawText.charCodeAt(0) === 0xFEFF;
          if (hadBom) rawText = rawText.slice(1);
          const disk = JSON.parse(rawText);
          disk.trafficGuard = next;
          const serialized = JSON.stringify(disk, null, 2) + '\n';
          fs.writeFileSync(cfgFile, hadBom ? `\uFEFF${serialized}` : serialized, 'utf8');
        }
      } catch (err) {
        sendJson({ ok: false, error: `保存失败：${err?.message ?? err}` }, 500);
        return;
      }
      sendJson({ ok: true, status: trafficGuard?.getStatus?.() ?? { config: next } });
    },
  });

  add({
    method: 'GET',
    path: '/api/bot-permissions',
    desc: '获取三维（全局/身份/单群）动作权限矩阵',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      sendJson({
        ok: true,
        config: botPermissions?.getConfig?.() ?? null,
        labels: botPermissions?.PERMISSION_ACTION_LABELS ?? {},
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/bot-permissions',
    desc: '保存三维动作权限矩阵配置（支持部分合并与按群覆盖/移除）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = (await readBody()) || {};
      if (!botPermissions) { sendJson({ ok: false, error: '权限矩阵未初始化' }, 503); return; }
      const cur = botPermissions.getConfig?.() || {};
      const nextGroups = body.groups && typeof body.groups === 'object'
        ? { ...(cur.groups || {}), ...body.groups }
        : { ...(cur.groups || {}) };
      if (body.removeGroup) {
        const cleanRemove = String(body.removeGroup).replace(/\D/g, '');
        if (cleanRemove) delete nextGroups[cleanRemove];
      }
      const merged = {
        ...cur,
        ...(body.global && typeof body.global === 'object' ? { global: { ...(cur.global || {}), ...body.global } } : {}),
        ...(body.roles && typeof body.roles === 'object' ? { roles: { ...(cur.roles || {}), ...body.roles } } : {}),
        ...(body.limits && typeof body.limits === 'object' ? { limits: { ...(cur.limits || {}), ...body.limits } } : {}),
        groups: nextGroups,
      };
      const saved = botPermissions.setConfig(merged);
      sendJson({ ok: true, config: saved });
    },
  });

  add({
    method: 'GET',
    path: '/api/updater/status',
    desc: '获取本地代码版本与代码/数据分离状态',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const info = getLocalVersionInfo(CODE_ROOT || ROOT);
      sendJson({ ok: true, local: info, codeRoot: CODE_ROOT || ROOT, dataDir: ROOT });
    },
  });

  add({
    method: 'POST',
    path: '/api/updater/check',
    desc: '检查远程仓库或自定义镜像清单是否有新版代码',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      try {
        const body = await readBody();
        const st = await checkPluginUpdate({
          codeRoot: CODE_ROOT || ROOT,
          repo: String(body?.repo || cfg.updater?.repo || '').trim(),
          branch: String(body?.branch || cfg.updater?.branch || 'main').trim(),
          manifestUrl: String(body?.manifestUrl || cfg.updater?.manifestUrl || '').trim(),
          allowedHosts: Array.isArray(cfg.updater?.allowedHosts) ? cfg.updater.allowedHosts : [],
        });
        sendJson(st);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 502);
      }
    },
  });

  add({
    method: 'POST',
    path: '/api/updater/apply',
    desc: '从配置的仓库或镜像压缩包执行无损代码更新（保留 DATA_DIR 不动）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      try {
        const body = await readBody();
        const res = await performOnlineUpdate({
          codeRoot: CODE_ROOT || ROOT,
          repo: String(body?.repo || cfg.updater?.repo || '').trim(),
          branch: String(body?.branch || cfg.updater?.branch || 'main').trim(),
          manifestUrl: String(body?.manifestUrl || cfg.updater?.manifestUrl || '').trim(),
          mirrorArchiveUrl: String(body?.mirrorArchiveUrl || cfg.updater?.mirrorArchiveUrl || '').trim(),
          expectedSha256: String(body?.expectedSha256 || cfg.updater?.expectedSha256 || '').trim(),
          allowedHosts: Array.isArray(cfg.updater?.allowedHosts) ? cfg.updater.allowedHosts : [],
        });
        sendJson(res);
      } catch (err) {
        const msg = err?.message ?? String(err);
        const hint = (err?.code === 'EPERM' || err?.code === 'EACCES')
          ? '（提示：当前桥接可能正运行在低权限独立隔离账户下，无权覆盖共享内核或客户端目录；请在桌面控制面板 3199 点击更新，或在主账户终端执行升级）'
          : '';
        sendJson({ ok: false, error: `${msg}${hint}` }, 500);
      }
    },
  });

  add({
    method: 'POST',
    path: '/api/updater/apply-zip',
    desc: '导入本地 .zip 或 .tar.gz 更新包无损升级代码目录（保留配置与记忆）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      try {
        const body = await readBody();
        const b64 = String(body?.base64 || '').trim();
        const localPath = String(body?.path || '').trim();
        let buf;
        let archiveType = String(body?.archiveType || '').trim().toLowerCase();
        if (b64) {
          if (b64.length > 40 * 1024 * 1024) { sendJson({ ok: false, error: '上传更新包超过 30MB 限制' }, 413); return; }
          buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64');
          if (!archiveType) archiveType = 'zip';
        } else if (localPath) {
          const resolved = path.resolve(localPath);
          if (!fs.existsSync(resolved)) { sendJson({ ok: false, error: `文件不存在：${resolved}` }, 404); return; }
          buf = fs.readFileSync(resolved);
          if (!archiveType) archiveType = /\.tar\.gz$|\.tgz$/i.test(resolved) ? 'tar.gz' : 'zip';
        } else {
          sendJson({ ok: false, error: '请提供更新包 base64 内容或本机 path 路径' }, 400);
          return;
        }
        const res = await applyLocalArchiveUpdate({
          archiveBuffer: buf,
          archiveType,
          codeRoot: CODE_ROOT || ROOT,
        });
        sendJson(res);
      } catch (err) {
        const msg = err?.message ?? String(err);
        const hint = (err?.code === 'EPERM' || err?.code === 'EACCES')
          ? '（提示：当前桥接可能正运行在低权限独立隔离账户下，无权覆盖共享内核或客户端目录；请在桌面控制面板 3199 点击更新，或在主账户终端执行升级）'
          : '';
        sendJson({ ok: false, error: `${msg}${hint}` }, 500);
      }
    },
  });

  add({
    method: 'GET',
    path: '/api/runtime-paths',
    desc: '查看代码目录与可写用户数据目录的分离状态',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const code = CODE_ROOT || ROOT;
      const separated = Boolean(code && ROOT && path.resolve(code).toLowerCase() !== path.resolve(ROOT).toLowerCase());
      sendJson({
        ok: true,
        codeRoot: code,
        dataDir: ROOT,
        separated,
      });
    },
  });

  add({
    method: 'GET',
    path: '/api/generic/config',
    desc: '获取通用中立标准 Webhook / WebSocket 通道配置（不返回完整密钥）',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const gc = normalizeGenericChannelConfig(cfg.genericChannel);
      sendJson({
        ok: true,
        config: {
          ...gc,
          token: '',
          hasToken: Boolean(gc.token && gc.token.length >= 16),
          tokenPreview: gc.token ? `${gc.token.slice(0, 4)}****${gc.token.slice(-4)}` : '',
        },
        wsClients: genericAdapter?.getClientCount?.() ?? 0,
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/generic/config',
    desc: '更新并保存通用中立标准通道配置',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = (await readBody()) || {};
      const cur = normalizeGenericChannelConfig(cfg.genericChannel);
      const nextToken = body.clearToken === true
        ? ''
        : (typeof body.token === 'string' && body.token.trim() ? body.token.trim() : cur.token);
      const next = normalizeGenericChannelConfig({ ...cur, ...body, token: nextToken });
      if (next.enabled && (!next.token || next.token.length < 16)) {
        sendJson({ ok: false, error: '启用通用标准通道前，请配置至少 16 位接入令牌' }, 400);
        return;
      }
      cfg.genericChannel = next;
      try {
        persistConfigSection((disk) => { disk.genericChannel = next; });
      } catch (err) {
        sendJson({ ok: false, error: `保存失败：${err?.message ?? err}` }, 500);
        return;
      }
      sendJson({
        ok: true,
        config: { ...next, token: '', hasToken: Boolean(next.token && next.token.length >= 16) },
      });
    },
  });

  add({
    method: 'GET',
    path: '/api/channels/status',
    desc: '获取可插拔多协议渠道适配器（OneBot / 通用标准 / Satori / 官方 QQ Bot）状态',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      sendJson({
        ok: true,
        ...(channelManager?.getStatusSnapshot?.(Number(cfg.consolePort) || 3100) ?? { activeProtocol: 'onebot-v11', adapters: [] }),
        channelsConfig: (() => {
          const ch = normalizeChannelsConfig(cfg.channels);
          return {
            ...ch,
            satori: { ...ch.satori, token: '', hasToken: Boolean(ch.satori.token) },
            qqOfficial: { ...ch.qqOfficial, clientSecret: '', hasSecret: Boolean(ch.qqOfficial.clientSecret) },
          };
        })(),
      });
    },
  });

  add({
    method: 'POST',
    path: '/api/channels/test',
    desc: '测通 Satori v1 或腾讯官方 QQ Bot OpenAPI 连接与凭据',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      try {
        const body = (await readBody()) || {};
        const proto = String(body.protocol || '').trim();
        const r = await channelManager.testConnection(proto);
        sendJson(r);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
    },
  });

  add({
    method: 'POST',
    path: '/api/channels/config',
    desc: '更新多协议渠道配置（Satori v1 / 官方 QQ Bot / 活动协议）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      const body = (await readBody()) || {};
      const cur = normalizeChannelsConfig(cfg.channels);
      const next = normalizeChannelsConfig({
        activeProtocol: body.activeProtocol || cur.activeProtocol,
        satori: {
          ...cur.satori,
          ...(body.satori || {}),
          token: body.satori?.token ? String(body.satori.token) : cur.satori.token,
        },
        qqOfficial: {
          ...cur.qqOfficial,
          ...(body.qqOfficial || {}),
          clientSecret: body.qqOfficial?.clientSecret ? String(body.qqOfficial.clientSecret) : cur.qqOfficial.clientSecret,
        },
      });
      cfg.channels = next;
      try {
        persistConfigSection((disk) => { disk.channels = next; });
      } catch (err) {
        sendJson({ ok: false, error: `保存失败：${err?.message ?? err}` }, 500);
        return;
      }
      sendJson({ ok: true, status: channelManager?.getStatusSnapshot?.() ?? null });
    },
  });

  add({
    method: 'GET',
    path: '/api/shared-memory',
    desc: '查看跨端共享记忆账本（严格区分控制台/主人层与群聊公开层）',
    handler: async ({ req, url, sendJson }) => {
      if (!sharedMemory) { sendJson({ ok: false, error: '共享记忆模块未初始化' }, 503); return; }
      const canReadOwner = !isAgentCall(req) && url.searchParams.get('scope') !== 'public';
      const res = sharedMemory.query({
        canReadOwner,
        visibility: url.searchParams.get('visibility') || 'all',
        category: url.searchParams.get('category') || 'all',
        keyword: url.searchParams.get('keyword') || '',
        limit: Number(url.searchParams.get('limit') || 50),
      });
      sendJson({ ok: true, canReadOwner, config: normalizeSharedMemoryConfig(cfg.sharedMemory), ...res });
    },
  });

  add({
    method: 'POST',
    path: '/api/shared-memory',
    desc: '新增或更新跨端共享记忆（控制台/主人可写入 owner 或 public 层）',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!sharedMemory) { sendJson({ ok: false, error: '共享记忆模块未初始化' }, 503); return; }
      try {
        const body = (await readBody()) || {};
        if (body.config && typeof body.config === 'object') {
          const nextCfg = normalizeSharedMemoryConfig({ ...cfg.sharedMemory, ...body.config });
          cfg.sharedMemory = nextCfg;
          persistConfigSection((disk) => { disk.sharedMemory = nextCfg; });
          if (!body.content) { sendJson({ ok: true, config: nextCfg }); return; }
        }
        const res = sharedMemory.upsert({
          content: body.content,
          visibility: body.visibility || 'owner',
          category: body.category || 'note',
          source: body.source || 'console',
          pinned: Boolean(body.pinned),
          canWriteOwner: true,
        });
        sendJson(res);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
    },
  });

  add({
    method: 'DELETE',
    path: '/api/shared-memory',
    desc: '删除单条共享记忆或清空指定层',
    handler: async ({ req, url, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!sharedMemory) { sendJson({ ok: false, error: '共享记忆模块未初始化' }, 503); return; }
      try {
        const id = url.searchParams.get('id');
        if (id) {
          const res = sharedMemory.removeById(id, { canWriteOwner: true });
          sendJson(res, res.ok ? 200 : 404);
          return;
        }
        const res = sharedMemory.clear({
          visibility: url.searchParams.get('visibility') || 'all',
          category: url.searchParams.get('category') || 'all',
          canWriteOwner: true,
        });
        sendJson(res);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
    },
  });

  add({
    method: 'GET',
    path: '/api/openai-compat',
    desc: '读取通用 OpenAI 兼容 API Key 直连状态与会话记录位置',
    handler: async ({ req, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!openAiCompat) { sendJson({ ok: false, error: 'openAiCompat 模块未初始化' }, 503); return; }
      sendJson({ ok: true, ...openAiCompat.getSummary() });
    },
  });

  add({
    method: 'POST',
    path: '/api/openai-compat/config',
    desc: '热更新通用 OpenAI 兼容 API Key 配置',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!openAiCompat) { sendJson({ ok: false, error: 'openAiCompat 模块未初始化' }, 503); return; }
      try {
        const body = (await readBody()) || {};
        const prev = cfg.openaiCompat || {};
        const nextInput = {
          ...prev,
          ...(body && typeof body === 'object' ? body : {}),
        };
        if (typeof body?.apiKey === 'string' && !body.apiKey.trim() && body.clearApiKey !== true) {
          nextInput.apiKey = prev.apiKey || '';
        }
        const next = normalizeOpenAiCompatConfig(nextInput);
        cfg.openaiCompat = next;
        openAiCompat.updateConfig(next);
        persistConfigSection((disk) => { disk.openaiCompat = next; });
        sendJson({ ok: true, ...openAiCompat.getSummary() });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
    },
  });

  add({
    method: 'POST',
    path: '/api/openai-compat/reset',
    desc: '清空指定或全部 OpenAI 直连本地对话历史',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!openAiCompat) { sendJson({ ok: false, error: 'openAiCompat 模块未初始化' }, 503); return; }
      const body = (await readBody()) || {};
      const key = typeof body?.key === 'string' ? body.key.trim() : '';
      const cleared = key ? (openAiCompat.clearConversation(key) ? 1 : 0) : openAiCompat.rotateAll();
      sendJson({ ok: true, cleared, ...openAiCompat.getSummary() });
    },
  });

  add({
    method: 'POST',
    path: '/api/openai-compat/test',
    desc: '测试通用 OpenAI 兼容 API 连通性',
    handler: async ({ req, readBody, sendJson }) => {
      if (isAgentCall(req)) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
      if (!openAiCompat) { sendJson({ ok: false, error: 'openAiCompat 模块未初始化' }, 503); return; }
      try {
        const body = (await readBody()) || {};
        const res = await openAiCompat.testConnection(body && typeof body === 'object' ? body : {});
        sendJson(res);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
    },
  });
}

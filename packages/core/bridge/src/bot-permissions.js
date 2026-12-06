/**
 * 三维细粒度 QQ 动作权限矩阵 (src/bot-permissions.js)
 *
 * 控制维度：
 *   1. 全局总开关（global）
 *   2. 触发者身份分级（roles: owner / member / autonomous）
 *   3. 单群独立覆写（groups[groupId]）
 * 解析优先级：单群覆写 > 身份级开关 > 全局开关（高危如 atAll 默认关闭）。
 *
 * 内置硬护栏：单轮发图上限（maxImagesPerTurn）、单条 @ 上限（maxAtsPerMessage）、戳一戳冷却（pokeCooldownSec）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const PERMISSION_ACTIONS = Object.freeze([
  'sendText',
  'atMention',
  'atAll',
  'sendSticker',
  'sendImage',
  'sendVoice',
  'sendPoke',
  'emojiLike',
  'deleteMsg',
  'sendForward',
  'webSearch',
  'autonomousSpeak',
]);

export const PERMISSION_ACTION_LABELS = Object.freeze({
  sendText: '发送文本消息',
  atMention: '@ 提及群友',
  atAll: '@ 全体成员（高危）',
  sendSticker: '发送收藏表情',
  sendImage: '发送 / 生成图片',
  sendVoice: '发送语音消息',
  sendPoke: '发送 QQ 拍一拍',
  emojiLike: '消息贴表情回应',
  deleteMsg: '撤回自发消息',
  sendForward: '打包合并转发',
  webSearch: '只读联网搜索',
  autonomousSpeak: '群内主动插话',
});

export const DEFAULT_BOT_PERMISSIONS = Object.freeze({
  global: {
    sendText: true,
    atMention: true,
    atAll: false,
    sendSticker: true,
    sendImage: true,
    sendVoice: true,
    sendPoke: true,
    emojiLike: true,
    deleteMsg: true,
    sendForward: true,
    webSearch: true,
    autonomousSpeak: true,
  },
  roles: {
    owner: { atAll: false },
    member: { atAll: false },
    autonomous: { atAll: false },
  },
  groups: {},
  limits: {
    maxImagesPerTurn: 2,
    maxAtsPerMessage: 3,
    pokeCooldownSec: 60,
  },
});

function pickActionMap(raw, fallback = {}) {
  const out = {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const act of PERMISSION_ACTIONS) {
    if (typeof src[act] === 'boolean') out[act] = src[act];
    else if (typeof fallback[act] === 'boolean') out[act] = fallback[act];
  }
  return out;
}

function normalizeScopeId(raw) {
  return String(raw ?? '').trim().replace(/[^\w.:-]/g, '').slice(0, 96);
}

export function normalizeBotPermissions(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clamp = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const globalMap = pickActionMap(src.global, DEFAULT_BOT_PERMISSIONS.global);
  const rawRoles = src.roles && typeof src.roles === 'object' ? src.roles : {};
  const roles = {
    owner: pickActionMap(rawRoles.owner, DEFAULT_BOT_PERMISSIONS.roles.owner),
    member: pickActionMap(rawRoles.member, DEFAULT_BOT_PERMISSIONS.roles.member),
    autonomous: pickActionMap(rawRoles.autonomous, DEFAULT_BOT_PERMISSIONS.roles.autonomous),
  };
  const groups = Object.create(null);
  const rawGroups = src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups) ? src.groups : {};
  for (const [gid, gVal] of Object.entries(rawGroups)) {
    const cleanGid = normalizeScopeId(gid);
    if (!cleanGid) continue;
    const picked = pickActionMap(gVal, {});
    if (Object.keys(picked).length > 0) groups[cleanGid] = picked;
  }
  const rawLim = src.limits && typeof src.limits === 'object' ? src.limits : {};
  return {
    global: globalMap,
    roles,
    groups,
    limits: {
      maxImagesPerTurn: clamp(rawLim.maxImagesPerTurn, DEFAULT_BOT_PERMISSIONS.limits.maxImagesPerTurn, 0, 20),
      maxAtsPerMessage: clamp(rawLim.maxAtsPerMessage, DEFAULT_BOT_PERMISSIONS.limits.maxAtsPerMessage, 0, 20),
      pokeCooldownSec: clamp(rawLim.pokeCooldownSec, DEFAULT_BOT_PERMISSIONS.limits.pokeCooldownSec, 0, 3600),
    },
  };
}

export function createBotPermissionsManager({ stateDir = '', atomicWriteJson = null } = {}) {
  const filePath = stateDir ? path.join(stateDir, 'bot-permissions.json') : '';
  let config = normalizeBotPermissions({});
  const lastPokeByGroup = new Map();
  const imageCountBySession = new Map();

  let loadFailed = false;
  const conservativeMatrix = {
    sendText: true,
    atMention: false,
    atAll: false,
    sendSticker: false,
    sendImage: false,
    sendVoice: false,
    sendPoke: false,
    emojiLike: false,
    deleteMsg: false,
    sendForward: false,
    webSearch: false,
    autonomousSpeak: false,
  };
  function load() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      let raw = fs.readFileSync(filePath, 'utf8');
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('权限配置顶层必须是 JSON 对象');
      }
      config = normalizeBotPermissions(parsed);
      loadFailed = false;
    } catch (err) {
      loadFailed = true;
      console.error(`[bot-permissions] 权限配置文件解析失败，已进入保守降级模式: ${err?.message ?? err}`);
      config = normalizeBotPermissions({
        global: { ...conservativeMatrix },
        roles: {
          owner: { ...conservativeMatrix },
          member: { ...conservativeMatrix },
          autonomous: { ...conservativeMatrix },
        },
      });
    }
  }

  function save(force = false) {
    if (!filePath || (loadFailed && !force)) return;
    try {
      if (typeof atomicWriteJson === 'function') {
        atomicWriteJson(filePath, config);
      } else {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      }
    } catch {}
  }

  load();

  function checkAction({ action, groupId = '', role = 'member' } = {}) {
    if (!PERMISSION_ACTIONS.includes(action)) {
      return {
        allowed: false,
        source: 'unknown_action',
        reason: `未知动作 "${String(action || '')}" 已被安全权限矩阵默认拒绝 (fail-closed)`,
      };
    }
    const cleanGroupId = normalizeScopeId(groupId);
    if (cleanGroupId && Object.hasOwn(config.groups || {}, cleanGroupId) && typeof config.groups[cleanGroupId][action] === 'boolean') {
      const allowed = config.groups[cleanGroupId][action];
      return {
        allowed,
        source: `group:${cleanGroupId}`,
        reason: allowed ? '' : `本群(${cleanGroupId})管理员设置已关闭「${PERMISSION_ACTION_LABELS[action] || action}」权限`,
      };
    }
    const rMap = config.roles?.[role];
    if (rMap && typeof rMap[action] === 'boolean') {
      const allowed = rMap[action];
      return {
        allowed,
        source: `role:${role}`,
        reason: allowed ? '' : `当前会话身份(${role})无「${PERMISSION_ACTION_LABELS[action] || action}」权限`,
      };
    }
    const gAllowed = config.global?.[action] !== false;
    return {
      allowed: gAllowed,
      source: 'global',
      reason: gAllowed ? '' : `全局动作开关已关闭「${PERMISSION_ACTION_LABELS[action] || action}」`,
    };
  }

  function checkPokeCooldown(groupId) {
    const scope = normalizeScopeId(groupId) || 'global';
    const rawCd = config.limits?.pokeCooldownSec ?? 60;
    const cd = Number(rawCd);
    if (!Number.isFinite(cd) || cd < 0) {
      return { allowed: false, reason: '拍一拍冷却配置无效（已按 Fail-Closed 拒绝）' };
    }
    if (cd === 0) return { allowed: true };
    const last = lastPokeByGroup.get(scope) || 0;
    const elapsed = Math.floor((Date.now() - last) / 1000);
    if (elapsed < cd) {
      return {
        allowed: false,
        remainingSec: cd - elapsed,
        reason: `拍一拍冷却中（还需 ${cd - elapsed} 秒后再试，避免刷屏触发风控）`,
      };
    }
    return { allowed: true };
  }

  function recordPoke(groupId) {
    lastPokeByGroup.set(normalizeScopeId(groupId) || 'global', Date.now());
  }

  function resetTurnImages(sessionKey) {
    if (sessionKey) imageCountBySession.delete(String(sessionKey));
  }

  function consumeImageQuota(sessionKey, count = 1) {
    const limit = Number(config.limits?.maxImagesPerTurn ?? 2);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { allowed: false, reason: '发图上限配置无效或已设为 0（禁止发图）' };
    }
    const inc = Number(count);
    if (!Number.isFinite(inc) || inc <= 0) {
      return { allowed: false, reason: '发图计数无效（已按 Fail-Closed 拒绝）' };
    }
    const key = String(sessionKey || 'default');
    const cur = imageCountBySession.get(key) || 0;
    if (cur + inc > limit) {
      return {
        allowed: false,
        reason: `本轮发送图片数已达上限（${cur}/${limit} 张），请减少刷图`,
      };
    }
    imageCountBySession.set(key, cur + inc);
    return { allowed: true, used: cur + inc, limit };
  }

  function setConfig(nextRaw) {
    config = normalizeBotPermissions(nextRaw);
    loadFailed = false;
    save(true);
    return config;
  }

  function getConfig() {
    return config;
  }

  return {
    getConfig,
    setConfig,
    checkAction,
    checkPokeCooldown,
    recordPoke,
    resetTurnImages,
    consumeImageQuota,
    PERMISSION_ACTIONS,
    PERMISSION_ACTION_LABELS,
  };
}

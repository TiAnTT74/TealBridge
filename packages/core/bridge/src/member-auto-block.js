// src/member-auto-block.js
// 群成员自动屏蔽检测、同步记录存储与管理员通知格式化
import fs from 'node:fs';
import path from 'node:path';

const MAX_RECORDS = 200;

const DEFAULT_SELF_NAMES = ['哈基米', '大肥鱼'];

const PLAYFUL_RE = /(?:哈哈+|嘿嘿+|嘻嘻+|开玩笑|逗你|闹着玩|🐶|\[表情[:：]?[^\]]*狗头)/i;
const SELF_DEPRECATE_RE = /(?:^|[\s，。！？,.!?])(?:我|俺|本人|自己)(?:真|实在)?(?:是|就是|算)?(?:个|只)?(?:傻逼|煞笔|沙比|sb|脑瘫|智障|弱智|废物|垃圾)/i;
const THIRD_PARTY_TARGET_RE = /(?:傻逼|煞笔|沙比|sb|脑瘫|智障|弱智|垃圾|废物)(?:的)?\s*(?:策划|游戏|官方|公司|老板|领导|甲方|队友|对手|boss|怪|系统|代码|bug|电脑|手机|网络|服务器|题目|考试|作业|老师|物业|外卖|快递|司机|天气|设计|设定|机制|关卡|匹配|排位|抽卡)/i;
const THIRD_PARTY_SUBJECT_RE = /(?:这|那个?)?(?:策划|游戏|官方|公司|老板|领导|甲方|队友|对手|boss|系统|代码|bug|电脑|手机|网络|服务器|题目|考试|作业|老师|物业|外卖|快递|司机|天气|机制|匹配|排位|抽卡)(?:真|太|简直|好)?(?:是)?(?:个)?\s*(?:傻逼|煞笔|沙比|sb|脑瘫|智障|弱智|垃圾|废物)/i;

// 直言要求机器人不要和他说话 / 别理他 / 逐客令
const REJECT_CHAT_PATTERNS = [
  /(?:以后|今后|以后都|以后再)?(?:别|不要|不用|别再|不要再|不想让你|不许|禁止|少)(?:再|一直|老是|总是)?(?:跟|和|对|朝|向)我(?:说话|讲话|搭话|搭腔|聊天|瞎聊|哔哔|bb|废话|插嘴|回话)/i,
  /(?:以后|今后|以后都)?(?:别|不要|不用|别再|不要再|不想让你|不许|少)(?:再|一直|老是|总是)?(?:回我|回复我|理我|搭理我|找我说话|找我聊|@我|艾特我|叫我|吵我|烦我)/i,
  /(?:以后|今后)?(?:我说话|我聊天|我发言)(?:的时候)?(?:你)?(?:别|不要|别再|少)(?:插嘴|插话|接话|回我|搭理)/i,
  /(?:请你|你给我|你)?(?:离我远点|滚远点|滚出去|滚出群|给我闭嘴|闭嘴吧你)/i
];

// 严重恶意辱骂（不收日常口癖脏话如 卧槽/妈的/艹/牛逼）
const SEVERE_ABUSE_RE = /(?:操你妈|肏你妈|草泥马|草你妈|日你妈|妈死了|死妈|死全家|nmsl|cnm|你妈逼|去死吧|给爷死|死一边去|滚蛋|滚粗)/i;
const DIRECT_ABUSE_RE = /(?:傻逼|煞笔|沙比|傻比|sb玩意|纯sb|大sb|脑瘫|智障|弱智|低能儿?|废物东西|蠢猪|蠢狗|母狗|贱人|贱货|婊子|妓女|畜生|杂种|野种|孤儿|垃圾东西|破烂玩意|人机东西)/i;
const STANDALONE_SB_RE = /(?:^|[\s，。！？,.!?@])(?:你(?:就是|真是|真是个?|这个|个)?\s*|哈基米|大肥鱼)(?:就是|真是|真是个?|这个|个)?\s*sb(?:$|[\s，。！？,.!?~啊吧呢了嘛])/i;
const TARGETED_DEGRADE_RE = /你(?:就是个?|真是个?|这个|个|这只?|破)\s*(?:废物|垃圾|蠢货|智障|脑瘫|傻逼|煞笔|沙比|sb)/i;

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripMessageTags(raw) {
  return String(raw || '')
    .replace(/\[CQ:[^\]]+\]/g, ' ')
    .replace(/\[(?:图片|表情|语音|视频|转发)[^\]]*\]/g, ' ')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mentionsSelf(clean, selfNickname = '') {
  const names = [...DEFAULT_SELF_NAMES];
  const nick = String(selfNickname || '').trim();
  if (nick.length >= 2 && !names.includes(nick)) names.push(nick);
  const nameRe = new RegExp(`(?:${names.map(escapeRegExp).join('|')})`, 'i');
  if (nameRe.test(clean)) return true;
  if (/(?:你这|破|蠢|傻逼|煞笔|垃圾|死)?(?:机器人|bot)/i.test(clean)) return true;
  return false;
}

/**
 * 判断一条群聊消息是否触发「被明显辱骂 / 对方直言让机器人不要和他说话」自动屏蔽规则。
 * 返回 null 或 { category: 'abuse' | 'reject_chat', reason: string, source: 'auto-rule', matched: string, excerpt: string }
 */
export function detectAutoBlockTrigger({
  plainText = '',
  textContent = '',
  atSelf = false,
  quoteTargetIsSelf = false,
  selfNickname = '',
  isGroup = false,
  isOwner = false,
  isBotPeer = false,
  recentlyAddressedBySelf = false
} = {}) {
  if (!isGroup || isOwner || isBotPeer) return null;
  const raw = String(plainText || textContent || '').trim();
  if (!raw) return null;
  const clean = stripMessageTags(raw);
  if (!clean) return null;

  const addressedToSelf = Boolean(
    atSelf
    || quoteTargetIsSelf
    || recentlyAddressedBySelf
    || mentionsSelf(clean, selfNickname)
  );
  if (!addressedToSelf) return null;

  const excerpt = clean.slice(0, 120);
  const isPlayful = PLAYFUL_RE.test(clean);

  // 1. 极端恶意辱骂（即便带有笑脸/符号也拦截）
  const severeHit = SEVERE_ABUSE_RE.exec(clean);
  if (severeHit && !SELF_DEPRECATE_RE.test(clean)) {
    return {
      category: 'abuse',
      reason: '明显辱骂',
      source: 'auto-rule',
      matched: severeHit[0],
      excerpt
    };
  }

  // 2. 明显人身辱骂（排除自嘲、吐槽第三方策划/游戏/bug、以及纯玩笑语气）
  const isThirdPartyComplaint = (THIRD_PARTY_TARGET_RE.test(clean) || THIRD_PARTY_SUBJECT_RE.test(clean))
    && !TARGETED_DEGRADE_RE.test(clean)
    && !STANDALONE_SB_RE.test(clean);
  if (!SELF_DEPRECATE_RE.test(clean) && !isThirdPartyComplaint) {
    const abuseHit = DIRECT_ABUSE_RE.exec(clean)
      || STANDALONE_SB_RE.exec(clean)
      || TARGETED_DEGRADE_RE.exec(clean);
    if (abuseHit && (!isPlayful || TARGETED_DEGRADE_RE.test(clean))) {
      return {
        category: 'abuse',
        reason: '明显辱骂',
        source: 'auto-rule',
        matched: abuseHit[0].trim(),
        excerpt
      };
    }
  }

  // 3. 对方直言让机器人不要和他说话（排除明显开玩笑语气）
  if (!isPlayful) {
    for (const re of REJECT_CHAT_PATTERNS) {
      const m = re.exec(clean);
      if (m) {
        return {
          category: 'reject_chat',
          reason: '直言要求不要和他说话',
          source: 'auto-rule',
          matched: m[0],
          excerpt
        };
      }
    }
  }

  return null;
}

function recordsFilePath(stateDir) {
  return path.join(stateDir, 'member-block-records.json');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadMemberBlockRecords(stateDir) {
  try {
    const fp = recordsFilePath(stateDir);
    if (!fs.existsSync(fp)) return { records: [] };
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const list = Array.isArray(parsed?.records) ? parsed.records : [];
    return {
      records: list.filter((r) => r && /^\d+$/.test(String(r.userId ?? '')))
    };
  } catch {
    return { records: [] };
  }
}

function sortRecords(list) {
  return [...list].sort((a, b) => {
    const aActive = a.active ? 1 : 0;
    const bActive = b.active ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const ta = Date.parse(a.blockedAt || '') || 0;
    const tb = Date.parse(b.blockedAt || '') || 0;
    return tb - ta;
  });
}

export function recordMemberBlocked(stateDir, entry = {}) {
  const userId = String(entry.userId ?? '').trim();
  if (!/^\d+$/.test(userId)) return null;
  const nowIso = entry.blockedAt || new Date().toISOString();
  const data = loadMemberBlockRecords(stateDir);
  const idx = data.records.findIndex((r) => String(r.userId) === userId);
  const prev = idx >= 0 ? data.records[idx] : null;
  const next = {
    userId,
    nickname: String(entry.nickname || prev?.nickname || '').trim().slice(0, 60),
    groupId: String(entry.groupId || prev?.groupId || '').trim(),
    category: String(entry.category || 'abuse').trim(),
    reason: String(entry.reason || '明显辱骂').trim().slice(0, 120),
    source: String(entry.source || 'auto-rule').trim(),
    excerpt: String(entry.excerpt || '').trim().slice(0, 160),
    blockedAt: nowIso,
    unblockedAt: null,
    active: true
  };
  if (idx >= 0) data.records.splice(idx, 1);
  data.records.unshift(next);
  if (data.records.length > MAX_RECORDS) {
    data.records = sortRecords(data.records).slice(0, MAX_RECORDS);
  }
  try {
    writeJsonAtomic(recordsFilePath(stateDir), { records: data.records });
  } catch {}
  return next;
}

export function recordMemberUnblocked(stateDir, userIdRaw) {
  const userId = String(userIdRaw ?? '').trim();
  if (!/^\d+$/.test(userId)) return false;
  const data = loadMemberBlockRecords(stateDir);
  let changed = false;
  const nowIso = new Date().toISOString();
  for (const r of data.records) {
    if (String(r.userId) === userId && r.active) {
      r.active = false;
      r.unblockedAt = nowIso;
      changed = true;
    }
  }
  if (changed) {
    try {
      writeJsonAtomic(recordsFilePath(stateDir), { records: data.records });
    } catch {}
  }
  return changed;
}

export function syncRecordsWithDenyMembers(stateDir, denyMembers = []) {
  const memberSet = new Set(
    (Array.isArray(denyMembers) ? denyMembers : [])
      .map((x) => String(x ?? '').trim())
      .filter((s) => /^\d+$/.test(s))
  );
  const data = loadMemberBlockRecords(stateDir);
  const nowIso = new Date().toISOString();
  let changed = false;

  const activeInFile = new Set();
  for (const r of data.records) {
    const uid = String(r.userId);
    if (r.active) {
      if (!memberSet.has(uid)) {
        r.active = false;
        r.unblockedAt = nowIso;
        changed = true;
      } else {
        activeInFile.add(uid);
      }
    }
  }

  for (const uid of memberSet) {
    if (!activeInFile.has(uid)) {
      const idx = data.records.findIndex((r) => String(r.userId) === uid);
      const existing = idx >= 0 ? data.records[idx] : null;
      const item = {
        userId: uid,
        nickname: existing?.nickname || '',
        groupId: existing?.groupId || '',
        category: 'manual',
        reason: '控制台/配置手动屏蔽',
        source: 'manual',
        excerpt: '',
        blockedAt: nowIso,
        unblockedAt: null,
        active: true
      };
      if (idx >= 0) data.records.splice(idx, 1);
      data.records.unshift(item);
      changed = true;
    }
  }

  const sorted = sortRecords(data.records).slice(0, MAX_RECORDS);
  if (changed) {
    try {
      writeJsonAtomic(recordsFilePath(stateDir), { records: sorted });
    } catch {}
  }
  return sorted;
}

export function formatOwnerAutoBlockNotice({
  userId,
  nickname = '',
  groupId = '',
  reason = '明显辱骂',
  source = 'auto-rule',
  excerpt = ''
} = {}) {
  const sourceLabel = source === 'auto-ai' ? '对话自主判定' : '桥接规则拦截';
  const whoLabel = nickname && String(nickname) !== String(userId)
    ? `${nickname}（QQ：${userId}）`
    : `QQ：${userId}`;
  const lines = [
    '🛡️ 已自动屏蔽群成员',
    groupId ? `• 所在群：${groupId}` : null,
    `• 成员：${whoLabel}`,
    `• 触发方式：${sourceLabel}`,
    `• 屏蔽原因：${reason}`,
    excerpt ? `• 触发原话：「${String(excerpt).slice(0, 100)}」` : null,
    '已同步加入成员黑名单（deny.members），之后他在群里发消息和拍一拍都会被直接忽略。',
    `可在控制台「权限」页查看同步记录，或私聊发 /unblock ${userId} 解除屏蔽。`
  ].filter(Boolean);
  return lines.join('\n');
}

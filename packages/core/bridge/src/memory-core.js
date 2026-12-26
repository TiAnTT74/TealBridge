// 哈基米长期记忆库（⑤ 记忆增强升级版）。
//
// 设计约束（用户守则：零第三方依赖、轻量）：
//   - 存储用 node:sqlite（Node 22.5+ 内置，零依赖），FTS5 做中文辅助检索
//   - 中文短句走「按字/短语 LIKE + FTS5 双通道」
//   - 升级项（2026-10-24）：
//     1. 智能关键词提取（免依赖抽取实体词/短语，过滤停用助词，避免整长句 LIKE 失效）
//     2. 权重排序与访问强化：importance (1~5) + recallCount 强化 + 访问频次统计
//     3. 人物画像绑定（targetUser）：支持群内特定人物记忆定向召回与跨场景识别
//     4. 幂等与动态平滑迁移：兼容旧版 memory.db，自动补齐字段。
//
// 本模块不 import 任何项目内文件，保持可独立测试。
import { DatabaseSync } from 'node:sqlite';
import { absolutizeRelativeTime } from './memory/time-abs.js';
import {
  ensureEdgesSchema,
  autoLinkTimelineEdges,
  linkSupersededMemory,
  resolveSupersedingForIds,
  getLinkedMemoryIdSet,
  getEdgeHintsForItems,
  linkMemories,
  listEdgesForMemory,
  extractAllEntityGrams,
} from './memory/edges.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,              -- 所属会话（group:xxx / private:xxx / '*' 全局）
  kind TEXT NOT NULL DEFAULT 'event',  -- event=事件梗概 | gist=人物/关系 | gem=金句/名场面
  text TEXT NOT NULL,             -- 记忆正文（第一人称，有味道）
  source TEXT,                    -- 来源标注：rotation/daily/backfill
  createdAt INTEGER NOT NULL,     -- 记忆对应的发生时间（毫秒）
  writtenAt INTEGER NOT NULL,     -- 写入时间
  importance INTEGER NOT NULL DEFAULT 1, -- 重要度：1(琐事) ~ 5(核心承诺/生辰/重要关系)
  recallCount INTEGER NOT NULL DEFAULT 0, -- 成功被召回唤起的次数
  targetUser TEXT,                -- 关联目标用户QQ号/身份，可为空
  -- 私密等级（2026-10-26 新增，为「私聊/群聊记忆互通」服务）：
  --   0 = 可在群里提起（群聊产生的内容，本来就公开）
  --   1 = 只能在私聊提起（私聊产生的内容，绝不在群里说）
  -- 老库迁移时，所有 key 以 private: 开头的记忆一律置 1。
  privateOnly INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_memories_key_time ON memories(key, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_memories_target ON memories(targetUser);
CREATE INDEX IF NOT EXISTS idx_memories_private ON memories(privateOnly);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  text, key UNINDEXED, kind UNINDEXED, content='memories', content_rowid='id',
  tokenize='unicode61'
);
-- 全量重建触发器：memories 增删改同步进 fts
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text, key, kind) VALUES (new.id, new.text, new.key, new.kind);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text, key, kind) VALUES ('delete', old.id, old.text, old.key, old.kind);
END;
`;

/**
 * 轻量实体与关键词提取器（零依赖）：
 * 从用户的聊天长句或话题中剔除常见废话助词，抽取 2~6 字的关键实体短语和切片。
 */
export function extractMemoryKeywords(text, { maxTerms = 8 } = {}) {
  if (!text || typeof text !== 'string') return [];
  let raw = text.replace(/\[CQ:[^\]]+\]/g, ' ').trim();
  if (!raw) return [];

  // 1. 过滤常见口头禅、询问助词、代词
  const STOP_PHRASES = [
    '哈基米', '小鲸鱼', '机器人', 'bot',
    '你还记得', '还记得', '记得', '想起', '想起来',
    '上次', '昨天', '昨晚', '昨早', '昨儿', '前天', '大前天', '那天', '之前', '刚才',
    '今天', '今晚', '今早', '今儿', '今日', '明天', '明晚', '后天', 'today',
    '怎么回事', '到底怎么', '你知道', '知道', '是不是', '对不对', '好不好', '好吧',
    '什么', '怎么', '为什么', '哪里', '哪个', '怎样', '如何',
    '的事吗', '的事呢', '的事吧', '的事呀', '的事啊', '的事',
    '吗', '呢', '吧', '啊', '呀', '哦', '哈', '啦', '哇', '哒', '嘛'
  ];

  for (const phrase of STOP_PHRASES) {
    if (raw.includes(phrase)) {
      raw = raw.replaceAll(phrase, ' ');
    }
  }

  // 2. 按各类标点符号切分
  const segments = raw.split(/[\s,，.。!！?？~～:：;；、()（）[\]【】"“'”\-_/\\+]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  const terms = new Set();
  for (const seg of segments) {
    // 英文/数字连续词直接保留
    if (/^[A-Za-z0-9_#]+$/.test(seg)) {
      terms.add(seg);
      continue;
    }

    // 较短有意义实体短语（2~5字），直接保留
    if (seg.length <= 5) {
      terms.add(seg);
      continue;
    }

    // 较长片段：保留首尾 3~4 字核心，并提取 2~3 字切片
    terms.add(seg.slice(0, 4));
    terms.add(seg.slice(-4));
    for (let i = 0; i <= seg.length - 2; i++) {
      const sub = seg.slice(i, i + 2);
      if (!/^\d+$/.test(sub)) {
        terms.add(sub);
      }
    }
  }

  return [...terms]
    .filter((t) => t.length >= 2 && t.length <= 12)
    .sort((a, b) => b.length - a.length)
    .slice(0, maxTerms);
}

/**
 * 来源权重（2026-11-04）：
 * 用户给的优先级是「优先记得和她真实聊的内容 + 她自己的经历」，
 * 所以轮换/每日提炼/对话/游戏这类活来源加分；历史回填不惩罚，只不鼓励。
 */
const SOURCE_BOOST = { rotation: 2, daily: 2, dialog: 2.5, game: 2.5, manual: 2, 'identity-merge': 2 };
function sourceScore(row) {
  let boost = SOURCE_BOOST[String(row?.source || '')] ?? 0;
  // 私聊里发生的事（含回填的老私聊）比群聊更贴「和她聊的内容」，少量加权。
  if (String(row?.key || '').startsWith('private:')) boost += 1;
  return boost;
}

export function createMemoryStore({ file, autoLinkEdges = true, linkSupersedes = true, log = () => {} } = {}) {
  if (!file) throw new Error('createMemoryStore: file is required');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');

  // 先确保表结构存在
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'event',
      text TEXT NOT NULL,
      source TEXT,
      createdAt INTEGER NOT NULL,
      writtenAt INTEGER NOT NULL
    );
  `);

  // 动态迁移：保证旧表也拥有 importance, recallCount, targetUser, privateOnly 字段
  try {
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
    if (!cols.includes('importance')) {
      db.exec('ALTER TABLE memories ADD COLUMN importance INTEGER NOT NULL DEFAULT 1;');
    }
    if (!cols.includes('recallCount')) {
      db.exec('ALTER TABLE memories ADD COLUMN recallCount INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.includes('targetUser')) {
      db.exec('ALTER TABLE memories ADD COLUMN targetUser TEXT;');
    }
    if (!cols.includes('privateOnly')) {
      db.exec('ALTER TABLE memories ADD COLUMN privateOnly INTEGER NOT NULL DEFAULT 0;');
      // 关键的一次性回填：老库里的私聊记忆全部标成「只能私聊提起」。
      // 不做这一步，互通一上线就会把历史私聊内容漏到群里 —— 这是不可接受的。
      const r = db.prepare("UPDATE memories SET privateOnly = 1 WHERE key LIKE 'private:%'").run();
      log(`[memory] 迁移：${r.changes} 条私聊记忆已标记为「仅私聊」`);
    }
    // 2026-11-04：记录「最近一次被想起」的时间，给召回强化做新鲜度衰减用。
    // 没有它时 recallCount 只增不减，几十天前刷出来的次数会永久压住新记忆。
    if (!cols.includes('lastRecallAt')) {
      db.exec('ALTER TABLE memories ADD COLUMN lastRecallAt INTEGER NOT NULL DEFAULT 0;');
    }
    // 2026-11-10：冷存储。系统/流程味的噪音条目不删，但默认不参与检索。
    if (!cols.includes('cold')) {
      db.exec('ALTER TABLE memories ADD COLUMN cold INTEGER NOT NULL DEFAULT 0;');
    }
    // 2026-11-18：原句锚点、来源引用、6h 防回声标记（B1 保真度升级）
    if (!cols.includes('quote')) {
      db.exec('ALTER TABLE memories ADD COLUMN quote TEXT;');
    }
    if (!cols.includes('sourceRefs')) {
      db.exec('ALTER TABLE memories ADD COLUMN sourceRefs TEXT;');
    }
    if (!cols.includes('echoOf')) {
      db.exec('ALTER TABLE memories ADD COLUMN echoOf INTEGER;');
    }
  } catch (err) {
    log(`[memory] schema migration notice: ${err.message}`);
  }

  // 执行索引与 FTS 触发器定义
  db.exec(SCHEMA);
  ensureEdgesSchema(db);

  const ins = db.prepare(
    'INSERT INTO memories (key, kind, text, source, createdAt, writtenAt, importance, recallCount, targetUser, privateOnly, quote, sourceRefs, echoOf) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const hasFact = db.prepare("SELECT id FROM memories WHERE key = ? AND text = ?");
  const countAll = db.prepare('SELECT COUNT(*) AS n FROM memories');
  const touchRecall = db.prepare('UPDATE memories SET recallCount = recallCount + 1, lastRecallAt = ? WHERE id = ?');

  function bigramDice(a, b) {
    const s1 = String(a || '').replace(/\s+/g, '');
    const s2 = String(b || '').replace(/\s+/g, '');
    if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0;
    const g1 = new Set();
    for (let i = 0; i <= s1.length - 2; i += 1) g1.add(s1.slice(i, i + 2));
    const g2 = new Set();
    for (let i = 0; i <= s2.length - 2; i += 1) g2.add(s2.slice(i, i + 2));
    let inter = 0;
    for (const x of g1) if (g2.has(x)) inter += 1;
    return inter / (g1.size + g2.size - inter || 1);
  }

  const ECHO_WINDOW_MS = 6 * 3600 * 1000;
  function findRecentEcho(key, text, createdAt) {
    try {
      const rows = db.prepare(
        'SELECT id, text, createdAt FROM memories WHERE key = ? AND cold = 0 AND createdAt >= ? AND createdAt <= ? ORDER BY createdAt DESC LIMIT 25'
      ).all(key, Number(createdAt) - ECHO_WINDOW_MS, Number(createdAt) + ECHO_WINDOW_MS);
      for (const r of rows) {
        if (bigramDice(r.text, text) >= 0.72) return Number(r.id);
      }
    } catch {}
    return null;
  }

  /**
   * 写入一批记忆。entries: [{ key, kind, text, source, createdAt, importance, targetUser, privateOnly, quote, sourceRefs, echoOf }]；按 (key+text) 幂等，并执行 6h 防回声。
   * 返回 { added, accepted }：accepted 里是真正落库的条目（带 index 与 id）。
   */
  function addMemoriesDetailed(entries) {
    const accepted = [];
    const now = Date.now();
    const list = entries ?? [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      // 写入时就把「昨天/前天」换成绝对日期（2026-11-06）。
      const rawText = String(e?.text ?? '').trim();
      if (!rawText) continue;
      const createdAt = Number(e?.createdAt) || now;
      const text = absolutizeRelativeTime(rawText, createdAt);
      const key = String(e?.key ?? '*');
      if (hasFact.get(key, text)) continue; // 幂等：同会话同内容不重复写

      // 6 小时内近重复防回声（未显式传 bypassEcho 时启用）
      let echoOf = e?.echoOf ? Number(e.echoOf) : null;
      if (!e?.bypassDedupe && !e?.bypassEcho) {
        const recentDupId = findRecentEcho(key, text, createdAt);
        if (recentDupId) continue;
      }

      const kind = String(e?.kind ?? 'event');
      const source = String(e?.source ?? '');
      const importance = Math.max(1, Math.min(5, Number(e?.importance) || (kind === 'gist' ? 3 : 1)));
      const targetUser = e?.targetUser ? String(e.targetUser).trim() : null;
      const privateOnly = e?.privateOnly !== undefined
        ? (e.privateOnly ? 1 : 0)
        : (key.startsWith('private:') ? 1 : 0);
      const quote = e?.quote ? String(e.quote).trim().slice(0, 240) : null;
      const sourceRefs = e?.sourceRefs
        ? (typeof e.sourceRefs === 'string' ? e.sourceRefs : JSON.stringify(e.sourceRefs))
        : null;

      const info = ins.run(key, kind, text, source, createdAt, now, importance, 0, targetUser, privateOnly, quote, sourceRefs, echoOf);
      const id = Number(info.lastInsertRowid);
      if (autoLinkEdges && source !== 'diary' && text.length >= 10) {
        try {
          autoLinkTimelineEdges(db, { id, key, text, targetUser, privateOnly, createdAt, extractKeywords: extractMemoryKeywords });
        } catch {}
      }
      if (linkSupersedes && e?.supersedes && source !== 'diary') {
        try {
          const supRes = linkSupersededMemory(db, {
            id, key, kind, text, supersedes: e.supersedes, targetUser, privateOnly, createdAt
          });
          if (supRes?.toId) {
            log(`[memory:supersede] #${id} 关联旧态 #${supRes.toId}（${String(e.supersedes).slice(0, 32)}）`);
          }
        } catch {}
      }
      accepted.push({ index: i, id, key, kind, text, source, createdAt, importance, targetUser, privateOnly, quote, sourceRefs, echoOf });
    }
    return { added: accepted.length, accepted };
  }

  function addMemories(entries) {
    return addMemoriesDetailed(entries).added;
  }

  /**
   * 检索：智能多维召回。
   *   ① 实体与关键词 LIKE 子串（主力）：长词优先匹配；
   *   ② 关联人（targetUser）专属条目定向注入；
   *   ③ FTS5 兜底：对英文/多词精准匹配；
   *   ④ 综合加权打分排序：Score = (importance * 3) + log2(recallCount + 1)*2 + 时间加分；
   *   ⑤ 唤醒命中项自动累加 recallCount（强化长期记忆深度）。
   *
   * 私聊/群聊记忆互通（2026-10-26）：
   *   · 私聊里检索：本会话 + 所有群聊记忆（这样她知道群里发生了什么，不会"像两个人"）
   *   · 群聊里检索：本群 + 全局，**排除所有 privateOnly 条目**
   *     （私聊说的任何事，绝不因为关键词撞上就在群里被复述出来）
   *   互通是单向的：群 → 私聊可以，私聊 → 群永远不行。
   */
  function search(key, queryTerms, { limit = 6, targetUser = null, touch = true, crossSession = true, excludeGroups = [] } = {}) {
    // 支持直接传长句，自动切片为高质关键词
    let terms = [];
    if (Array.isArray(queryTerms)) {
      for (const item of queryTerms) {
        const extracted = extractMemoryKeywords(String(item));
        if (extracted.length) terms.push(...extracted);
        else if (String(item).trim()) terms.push(String(item).trim());
      }
    } else {
      terms = extractMemoryKeywords(String(queryTerms ?? ''));
    }
    terms = [...new Set(terms)].filter((t) => t.length >= 1).slice(0, 10);

    const isPrivate = String(key || '').startsWith('private:');
    const isGameCtx = String(key || '').startsWith('game:');
    // 互通开启且当前是私聊时，允许把群聊记忆也召回
    const allowGroupRecall = crossSession && isPrivate;

    // 彻底屏蔽的群：这些群号的记忆永不参与召回（无论私聊还是群聊）。
    // 与 privateOnly 的区别：privateOnly 解决"私聊别泄漏到群里"，
    // excludeGroups 解决"这个群当她不知道存在"。后者在 Sql 层直接排除，
    // 不依赖上层调用方记得过滤 —— 少一处遗漏就少一次泄漏。
    const blocked = (Array.isArray(excludeGroups) ? excludeGroups : [])
      .map((g) => String(g).trim())
      .filter((g) => /^\d+$/.test(g));
    const blockedSql = blocked.length
      ? ` AND key NOT IN (${blocked.map(() => '?').join(',')})`
      : '';
    const blockedParams = blocked.map((g) => `group:${g}`);

    // 范围条件：本会话 + 全局；私聊额外放开所有群聊。群聊永远排除 privateOnly。
    const scopeSql = isPrivate
      ? (allowGroupRecall
          ? "(key = ? OR key = '*' OR key LIKE 'group:%')"
          : "(key = ? OR key = '*')")
      : "(key = ? OR key = '*')";
    // 私密闸门：群聊语境下，privateOnly=1 的一律不召回
    const privacySql = isPrivate ? '' : ' AND privateOnly = 0';
    // 游戏日志只进 game: 会话，在 SQL 层直接隔离
    const gameSql = isGameCtx ? '' : " AND key NOT LIKE 'game:%' AND source != 'game'";
    // 屏蔽群闸门：拼在 privacySql 之后，两条都要过；冷存储默认不召回。
    const guardSql = `${privacySql}${gameSql}${blockedSql} AND cold = 0`;

    const results = new Map();
    const tryQuery = (sql, params) => {
      try {
        for (const row of db.prepare(sql).all(...params)) {
          if (!results.has(row.id)) results.set(row.id, row);
        }
      } catch { /* 查询异常静默跳过 */ }
    };

    // 0. 关联人物定向召回：若指定了发言人/目标用户，先拉取其专属事实
    if (targetUser) {
      tryQuery(
        `SELECT * FROM memories WHERE targetUser = ? AND ${scopeSql}${guardSql}
         ORDER BY importance DESC, createdAt DESC LIMIT ?`,
        [String(targetUser), key, ...blockedParams, Math.min(limit, 5)]
      );
    }

    // 1. 主通道：关键词 LIKE 子串。长词优先
    for (const t of [...terms].sort((a, b) => b.length - a.length)) {
      tryQuery(
        `SELECT * FROM memories WHERE ${scopeSql}${guardSql} AND text LIKE ?
         ORDER BY createdAt DESC LIMIT ?`,
        [key, ...blockedParams, `%${t.replace(/[%_]/g, '!!') || t}%`, limit]
      );
    }

    // 2. FTS 兜底（对含空格/英数的条目有效）
    if (results.size < limit) {
      for (const t of terms) {
        if (!/\s/.test(t) && !/[a-zA-Z]/.test(t)) continue;
        tryQuery(
          `SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
           WHERE memories_fts MATCH ? AND ${scopeSql}${guardSql}
           ORDER BY m.createdAt DESC LIMIT ?`,
          [`"${t.replace(/"/g, '""')}"`, key, ...blockedParams, limit]
        );
      }
    }

    // 3. 高鲜度高权重往事兜底：当关键词为空（如日常短问候“早”、“在吗”）或召回不足时，
    // 自动拉取本会话/群聊最近发生的高重要度鲜活事件记忆，确保跨天/闲置后永远心中有数
    if (results.size < limit) {
      tryQuery(
        `SELECT * FROM memories WHERE ${scopeSql}${guardSql} AND source != 'diary' AND kind IN ('event', 'gist')
         ORDER BY createdAt DESC LIMIT ?`,
        [key, ...blockedParams, limit - results.size]
      );
    }

    if (!results.size) return [];

    // 3. 智能权重评分与重排（2026-11-04 升级；2026-11-18 增加连边记忆免受时间衰减）
    const now = Date.now();
    const linkedIds = getLinkedMemoryIdSet(db);
    const scored = [...results.values()].map((row) => {
      const imp = Number(row.importance) || 1;
      const rec = Number(row.recallCount) || 0;
      const daysAgo = Math.max(0, (now - (Number(row.createdAt) || now)) / (1000 * 86400));
      const baseRecency = Math.max(0, 5 - Math.min(daysAgo * 0.12, 5));
      // 连过边（timeline_prev / settle / related）的记忆给予适度加分（+1.2，封顶 5），不再永久保底 4.0 压过近期新事
      const recencyBoost = linkedIds.has(Number(row.id)) ? Math.min(5, baseRecency + 1.2) : baseRecency;
      const lastRecall = Number(row.lastRecallAt) || 0;
      const sinceRecallDays = lastRecall ? (now - lastRecall) / (1000 * 86400) : Infinity;
      const recallFreshness = sinceRecallDays <= 7 ? 1 : (sinceRecallDays <= 30 ? 0.5 : 0.2);
      const recallAgeDecay = daysAgo > 21 ? Math.exp(-(daysAgo - 21) / 30) : 1;
      const userBoost = (targetUser && String(row.targetUser || '') === String(targetUser)) ? 2.5 : 0;
      const rawScore = (imp * 3) + (Math.log2(rec + 1) * 2 * recallFreshness * recallAgeDecay) + recencyBoost + sourceScore(row) + userBoost;
      const rowKey = String(row.key || '');
      const score = (isPrivate && rowKey.startsWith('group:')) ? rawScore * 0.72 : rawScore;
      return { ...row, _score: score };
    });

    scored.sort((a, b) => b._score - a._score);
    const topHits = scored.slice(0, limit);

    // 4. 唤醒强化（touch）：命中项 recallCount + 1
    if (touch) {
      for (const hit of topHits) {
        try { touchRecall.run(now, hit.id); } catch {}
      }
    }

    return topHits;
  }

  /** 构造共享的跨群/私密/游戏/屏蔽群 SQL 过滤子句，消除多通道重复拼接。 */
  function buildScopeGuard(key, { excludeGroups = [], crossSession = true } = {}) {
    const isPrivate = String(key || '').startsWith('private:');
    const isGameCtx = String(key || '').startsWith('game:');
    const allowGroupRecall = crossSession && isPrivate;
    const blocked = (Array.isArray(excludeGroups) ? excludeGroups : [])
      .map((g) => String(g).trim()).filter((g) => /^\d+$/.test(g));
    const blockedSql = blocked.length ? ` AND key NOT IN (${blocked.map(() => '?').join(',')})` : '';
    const blockedParams = blocked.map((g) => `group:${g}`);
    const scopeSql = isPrivate
      ? (allowGroupRecall ? "(key = ? OR key = '*' OR key LIKE 'group:%')" : "(key = ? OR key = '*')")
      : "(key = ? OR key = '*')";
    const privacySql = isPrivate ? '' : ' AND privateOnly = 0';
    const gameSql = isGameCtx ? '' : " AND key NOT LIKE 'game:%' AND source != 'game'";
    return { isPrivate, scopeSql, privacySql, gameSql, blockedSql, blockedParams };
  }

  function topCore(key, { limit = 4, excludeGroups = [], crossSession = true } = {}) {
    const g = buildScopeGuard(key, { excludeGroups, crossSession });
    try {
      return db.prepare(
        `SELECT * FROM memories WHERE importance >= 4 AND cold = 0 AND source != 'diary' AND ${g.scopeSql}${g.privacySql}${g.gameSql}${g.blockedSql} ` +
        `ORDER BY (CASE WHEN key LIKE 'private:%' THEN 0 ELSE 1 END), importance DESC, createdAt DESC LIMIT ?`
      ).all(key, ...g.blockedParams, Math.max(1, Math.min(100, Math.round(limit))));
    } catch {
      return [];
    }
  }

  function searchByTime(key, { start, end, limit = 8, excludeGroups = [], crossSession = true } = {}) {
    const g = buildScopeGuard(key, { excludeGroups, crossSession });
    try {
      return db.prepare(
        `SELECT * FROM memories WHERE createdAt >= ? AND createdAt < ? AND cold = 0 AND ${g.scopeSql}${g.privacySql}${g.gameSql}${g.blockedSql} ` +
        `ORDER BY (source = 'diary') ASC, importance DESC, createdAt DESC LIMIT ?`
      ).all(Number(start), Number(end), key, ...g.blockedParams, Math.max(1, Math.min(20, Math.round(limit))));
    } catch {
      return [];
    }
  }

  /** 近 3 天候选池（B3 轮换补位槽使用），按未最近唤醒优先轮转。 */
  function searchRecentPool(key, { days = 3, limit = 8, excludeGroups = [], crossSession = true } = {}) {
    const g = buildScopeGuard(key, { excludeGroups, crossSession });
    const since = Date.now() - Math.max(1, Number(days) || 3) * 86400000;
    try {
      return db.prepare(
        `SELECT * FROM memories WHERE createdAt >= ? AND cold = 0 AND source != 'diary' AND ${g.scopeSql}${g.privacySql}${g.gameSql}${g.blockedSql} ` +
        `ORDER BY COALESCE(lastRecallAt, 0) ASC, importance DESC, createdAt DESC LIMIT ?`
      ).all(since, key, ...g.blockedParams, Math.max(1, Math.min(30, Math.round(limit))));
    } catch {
      return [];
    }
  }

  /** B4 两段式主动翻找：Stage 1 列表摘要 + quote 校验匹配数，Stage 2 按 ID 查原文与邻接边。 */
  function browse(key, { query = '', limit = 8, offset = 0, excludeGroups = [], crossSession = true } = {}) {
    const g = buildScopeGuard(key, { excludeGroups, crossSession });
    const lim = Math.max(1, Math.min(20, Number(limit) || 8));
    const off = Math.max(0, Number(offset) || 0);
    const rawTerms = [...new Set([
      ...extractMemoryKeywords(String(query || ''), { maxTerms: 6 }),
      ...extractAllEntityGrams(String(query || '')),
    ])].slice(0, 10);
    const terms = rawTerms;
    const whereTerms = terms.length
      ? ' AND (' + terms.map(() => "(text LIKE ? OR COALESCE(quote, '') LIKE ?)").join(' OR ') + ')'
      : '';
    const termParams = terms.flatMap((t) => [`%${t}%`, `%${t}%`]);
    try {
      const rows = db.prepare(
        `SELECT * FROM memories WHERE cold = 0 AND ${g.scopeSql}${g.privacySql}${g.gameSql}${g.blockedSql}${whereTerms} ` +
        `ORDER BY importance DESC, createdAt DESC LIMIT ? OFFSET ?`
      ).all(key, ...g.blockedParams, ...termParams, lim, off);
      return rows.map((r) => {
        const q = String(r.quote || '');
        const quoteMatches = q ? terms.filter((t) => q.includes(t)).length : 0;
        const edges = listEdgesForMemory(db, r.id, { isPrivate: g.isPrivate, limit: 4 });
        return {
          id: r.id,
          key: r.key,
          kind: r.kind,
          snippet: String(r.text || '').slice(0, 80),
          text: r.text,
          quote: r.quote || null,
          sourceRefs: r.sourceRefs || null,
          importance: r.importance,
          createdAt: r.createdAt,
          privateOnly: r.privateOnly,
          quoteMatches,
          edges,
        };
      });
    } catch {
      return [];
    }
  }

  function getById(id, { key = '', isPrivate } = {}) {
    const memId = Number(id);
    if (!Number.isInteger(memId) || memId <= 0) return null;
    const priv = isPrivate !== undefined ? Boolean(isPrivate) : String(key || '').startsWith('private:');
    try {
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId);
      if (!row) return null;
      if (!priv && Number(row.privateOnly) === 1) return null;
      const edges = listEdgesForMemory(db, memId, { isPrivate: priv, limit: 10 });
      return { ...row, edges };
    } catch {
      return null;
    }
  }

  function setColdByText(text, cold = 1) {
    try {
      const r = db.prepare('UPDATE memories SET cold = ? WHERE text = ?').run(cold ? 1 : 0, String(text || ''));
      return r.changes;
    } catch {
      return 0;
    }
  }

  function stats() {
    const n = countAll.get()?.n ?? 0;
    const byKey = db.prepare('SELECT key, COUNT(*) AS n FROM memories GROUP BY key ORDER BY n DESC').all();
    let gists = 0;
    let events = 0;
    let gems = 0;
    let edges = 0;
    try {
      for (const row of db.prepare('SELECT kind, COUNT(*) AS n FROM memories GROUP BY kind').all()) {
        if (row.kind === 'gist') gists = Number(row.n) || 0;
        else if (row.kind === 'gem') gems = Number(row.n) || 0;
        else events += Number(row.n) || 0;
      }
      edges = db.prepare('SELECT COUNT(*) AS n FROM memory_edges').get()?.n ?? 0;
    } catch {}
    return { total: n, byKey, gists, events, gems, edges };
  }

  function coldTexts() {
    try {
      return new Set(db.prepare('SELECT text FROM memories WHERE cold = 1').all().map((r) => String(r.text)));
    } catch {
      return new Set();
    }
  }

  /**
   * 批量按正文回查详情（id / createdAt / quote / sourceRefs / privateOnly），
   * 供向量与 BM25 通道命中项补全原话与旧态折叠信息，严格执行群聊隐私与屏蔽群隔离。
   */
  function getDetailsByTexts(texts, { key = '', isPrivate, excludeGroups = [], crossSession = true } = {}) {
    const out = new Map();
    const list = [...new Set((Array.isArray(texts) ? texts : []).map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 80);
    if (!list.length) return out;
    const priv = isPrivate !== undefined ? Boolean(isPrivate) : String(key || '').startsWith('private:');
    const isGameCtx = String(key || '').startsWith('game:');
    const allowGroup = priv && crossSession !== false;
    const scopeSql = key
      ? (priv
          ? (allowGroup ? "(key = ? OR key = '*' OR key LIKE 'group:%')" : "(key = ? OR key = '*')")
          : "(key = ? OR key = '*')")
      : '1=1';
    const privacySql = priv ? '' : ' AND privateOnly = 0';
    const gameSql = isGameCtx ? '' : " AND key NOT LIKE 'game:%' AND source != 'game'";
    const blocked = (Array.isArray(excludeGroups) ? excludeGroups : [])
      .map((g) => String(g).trim())
      .filter((g) => /^\d+$/.test(g));
    const blockedSql = blocked.length ? ` AND key NOT IN (${blocked.map(() => '?').join(',')})` : '';
    const blockedParams = blocked.map((g) => `group:${g}`);
    const placeholders = list.map(() => '?').join(',');
    const params = [...list, ...(key ? [String(key)] : []), ...blockedParams];
    try {
      const rows = db.prepare(
        `SELECT id, key, kind, text, createdAt, quote, sourceRefs, privateOnly FROM memories ` +
        `WHERE text IN (${placeholders}) AND cold = 0 AND ${scopeSql}${privacySql}${gameSql}${blockedSql} ` +
        `ORDER BY createdAt DESC, id DESC`
      ).all(...params);
      for (const r of rows) {
        const t = String(r.text || '').trim();
        if (!t || out.has(t)) continue;
        if (!priv && Number(r.privateOnly) === 1) continue;
        out.set(t, r);
      }
    } catch {}
    return out;
  }

  function close() { try { db.close(); } catch {} }

  return {
    addMemories,
    addMemoriesDetailed,
    search,
    searchByTime,
    searchRecentPool,
    browse,
    getById,
    getDetailsByTexts,
    topCore,
    setColdByText,
    coldTexts,
    stats,
    close,
    extractKeywords: extractMemoryKeywords,
    rawDb: () => db,
    link: (opts) => linkMemories(db, opts),
    getEdgesFor: (id, opts) => listEdgesForMemory(db, id, opts),
    getEdgeHints: (rows, opts) => getEdgeHintsForItems(db, rows, opts),
    resolveSuperseding: (ids, opts) => resolveSupersedingForIds(db, ids, opts),
    _db: db,
  };
}

/**
 * Mnemon 运行时记忆的注入消息（2026-11-15）。
 *
 * DSH 的 mnemon 插件会把 `[MNEMON] …` 路由提示和整份
 * `MNEMON RUNTIME MEMORY SNAPSHOT …`（USER.md / MEMORY.md）作为 user/message
 * 写进会话文件。它不是群友/主人说的话，而是宿主的开发者记忆：
 *   - 提炼时会把「开发者工作守则」误当成聊天事实（实测 worker 输入里混着 USER.md）；
 *   - 回填/摘要也会把这份快照算进对话，白白多几千 token。
 * 关掉 DSH 的 mnemon 生命周期只能阻止**新**注入，归档会话里的旧快照还在，
 * 所以读取会话时统一过滤。只匹配开头，避免误删正常聊到 Mnemon 的消息。
 */
export function isMnemonInjection(text) {
  return /^\s*(?:\[MNEMON\]|MNEMON RUNTIME MEMORY SNAPSHOT|MNEMON VIEW ROUTES)(?:\s|$)/i.test(String(text || ''));
}

/**
 * 从会话 zstd 文件解出「对话文本行」。
 * 格式：多帧 zstd 拼接（帧魔法 28 B5 2F FD），每行一个 JSON 事件。
 * 只抽 user/message 与 assistant/message 的文本，返回 [{ role, text, time, senderId }]。
 *
 * 2026-11-20 修复回声室 Bug：
 *   reserved2 会话的每条 user/message 前面带 1~2 万字注入提示词（昨日日记、时间线、召回旧记忆），
 *   旧版 clean().slice(0, 2000) 把末尾的【本次消息快照】完全切掉，导致提炼器一直在重抽旧记忆，
 *   且 assistant 的 type==='text' 只是收尾汇报而非发上 QQ 的真话。
 *   现在对 reserved2 会话只从【本次消息快照】.messages、tool/result.newMessages 与
 *   成功发出的 qq_send_* / qq_reply 工具调用中提取真实对话。
 */
const V2_SEND_TOOLS = new Set([
  'mcp__snowluma__qq_send_message',
  'mcp__snowluma__qq_send_burst',
  'mcp__snowluma__qq_reply',
  'mcp__snowluma__qq_send_group_message',
  'mcp__snowluma__qq_send_private_message',
]);

function extractSnapshotJson(rawText) {
  const marker = '【本次消息快照】';
  const idx = rawText.indexOf(marker);
  if (idx < 0) return null;
  const start = rawText.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  const endMarker = rawText.indexOf('\n以上消息已提供', start);
  const slice = endMarker > start ? rawText.slice(start, endMarker).trim() : rawText.slice(start).trim();
  try {
    return JSON.parse(slice);
  } catch {
    return null;
  }
}

function stripInjectedPromptBlocks(rawText) {
  // 非 reserved2 会话偶发混入的记忆/日记块剥除（保留内部工具会话首句）
  return String(rawText || '')
    .replace(/【(?:最近一篇深夜日记|更早的记忆时间线|上次会话摘要|关于对方的印象|记得的事|一直记着的事|哈基米深海心境与状态|可用表情包|绘画与自拍能力)[^】]*】[\s\S]*?(?=\n【(?!今天是)|$)/g, '')
    .trim();
}

export function extractConversationFromSessionFile(file) {
  const raw = fs.readFileSync(file);
  const magic = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]);
  const offsets = [];
  let idx = 0;
  while ((idx = raw.indexOf(magic, idx)) !== -1) { offsets.push(idx); idx += 4; }
  if (!offsets.length) return [];
  let text = '';
  for (let i = 0; i < offsets.length; i++) {
    const end = i + 1 < offsets.length ? offsets[i + 1] : raw.length;
    try {
      const chunk = zlib.zstdDecompressSync(raw.subarray(offsets[i], end)).toString('utf8');
      if (chunk) text += chunk.endsWith('\n') ? chunk : chunk + '\n';
    } catch { /* 单帧损坏跳过 */ }
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { continue; }
  }

  const isV2Session = events.some((j) =>
    (j.type === 'session' && (j.agentPreset === 'qq-chat-v2' || j.data?.agentPreset === 'qq-chat-v2'))
    || (j.type === 'user/message' && /【本次消息快照】|【会话令牌】/.test(extractTextRaw(j.data)))
    || (j.type === 'tool/call' && /^mcp__snowluma__qq_/.test(String(j.data?.name || '')))
  );

  if (isV2Session) {
    const out = [];
    const seenMsgKeys = new Set();
    const pendingSendCalls = new Map();

    const pushV2Msg = (m, fallbackTime) => {
      if (!m || typeof m !== 'object') return;
      const body = clean(m.plain || m.text || '');
      if (!body) return;
      const dedupeKey = m.seq != null
        ? `seq:${m.seq}`
        : (m.messageId ? `id:${m.messageId}` : `${m.isSelf ? 'S' : 'U'}:${m.at || ''}:${body.slice(0, 80)}`);
      if (seenMsgKeys.has(dedupeKey)) return;
      seenMsgKeys.add(dedupeKey);
      const t = Number(m.time) || fallbackTime || 0;
      if (m.isSelf) {
        out.push({ role: 'assistant', text: body, time: t });
        return;
      }
      const rawSender = String(m.sender || '').replace(/[（(][^）)]*[）)]/g, '').trim();
      const formatted = (rawSender && !rawSender.startsWith('私聊')) ? `${rawSender}: ${body}` : body;
      out.push({
        role: 'user',
        text: formatted,
        time: t,
        senderId: m.userId || m.senderId || null
      });
    };

    for (const j of events) {
      const evTime = Number(j.time) || 0;
      if (j.type === 'user/message') {
        const rawMsg = extractTextRaw(j.data);
        if (!rawMsg || isMnemonInjection(rawMsg)) continue;
        const snap = extractSnapshotJson(rawMsg);
        if (snap && Array.isArray(snap.messages)) {
          for (const m of snap.messages) pushV2Msg(m, evTime);
        }
      } else if (j.type === 'tool/call') {
        const name = String(j.data?.name || '');
        if (!V2_SEND_TOOLS.has(name)) continue;
        let args = j.data?.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = null; }
        }
        if (!args || typeof args !== 'object') continue;
        let msgs = [];
        if (Array.isArray(args.messages)) msgs = args.messages;
        else if (typeof args.messages === 'string') {
          try {
            const parsed = JSON.parse(args.messages);
            msgs = Array.isArray(parsed) ? parsed : [args.messages];
          } catch {
            msgs = [args.messages];
          }
        } else if (args.text || args.message) {
          msgs = [String(args.text || args.message)];
        }
        const joined = clean(msgs.map((s) => String(s || '').trim()).filter(Boolean).join(' '));
        if (joined && j.data?.callId) {
          pendingSendCalls.set(j.data.callId, { text: joined, time: evTime });
        }
      } else if (j.type === 'tool/result') {
        const callId = j.data?.callId || j.data?.message?.toolCallId;
        const rawRes = j.data?.message?.content?.[0]?.text || '';
        let resObj = null;
        if (typeof rawRes === 'string' && rawRes.trim().startsWith('{')) {
          try { resObj = JSON.parse(rawRes); } catch {}
        }
        if (callId && pendingSendCalls.has(callId)) {
          const call = pendingSendCalls.get(callId);
          pendingSendCalls.delete(callId);
          const isErr = Boolean(j.data?.isError || j.data?.message?.isError || resObj?.ok === false || resObj?.preempted);
          if (!isErr && call.text) {
            out.push({ role: 'assistant', text: call.text, time: call.time || evTime });
          }
        }
        if (Array.isArray(resObj?.newMessages)) {
          for (const m of resObj.newMessages) pushV2Msg(m, evTime);
        }
      }
    }
    return out;
  }

  const out = [];
  for (const j of events) {
    if (j.type === 'user/message') {
      const rawMsg = extractTextRaw(j.data);
      const t = clean(stripInjectedPromptBlocks(rawMsg));
      const senderId = j.data?.sender?.user_id || j.data?.user_id || null;
      // 宿主注入的 Mnemon 快照不是对话内容（见 isMnemonInjection 注释）。
      if (t && !isMnemonInjection(t)) out.push({ role: 'user', text: t, time: Number(j.time) || 0, senderId });
    } else if (j.type === 'assistant/message') {
      const t = extractText(j.data);
      if (t) out.push({ role: 'assistant', text: t, time: Number(j.time) || 0 });
    }
  }
  return out;
}

function extractTextRaw(data) {
  const c = data?.message?.content ?? data?.content ?? data;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((p) => p && typeof p.text === 'string' && (!p.type || p.type === 'text'))
      .map((p) => p.text)
      .join(' ');
  }
  if (typeof c === 'object' && typeof c.text === 'string') return c.text;
  return '';
}

/** 从事件 data 里抽纯文本（桥接侧 segmentsToText 的简化版，避免循环依赖）。
 *
 * 2026-11-08 修两个坑（都是实测出来的）：
 *  ① 形状不同：`user/message` 的正文在 `data.content`，而 `assistant/message` 在
 *     `data.message.content` —— 原来只认前者，于是**她自己的回复一条都没被解出来**，
 *     提炼时只看得到群友/主人说的话，记忆全是单方面的。
 *  ② 过滤类型：assistant 的 content 里混着 `reasoning`（她的英文思考过程）和
 *     `tool-call`。原来只判 `typeof p.text === 'string'`，会把思考过程当成她的话写进记忆。
 *     这里只取 `type === 'text'` 的片段。
 */
function extractText(data) {
  return clean(extractTextRaw(data));
}
function clean(s) { return String(s).replace(/\s+/g, ' ').trim().slice(0, 2000); }

/**
 * 扫描 DSH 会话目录，返回桥接建过的 QQ 会话（session-* 子目录）及其完整历史。
 */
export function listArchivedConversations(sessionsDir) {
  const out = [];
  let subs = [];
  try { subs = fs.readdirSync(sessionsDir).filter((s) => s.startsWith('session-')); } catch { return out; }
  for (const sub of subs) {
    const file = path.join(sessionsDir, sub, 'session.v4.jsonl.zstd');
    try {
      if (!fs.existsSync(file)) continue;
      const messages = extractConversationFromSessionFile(file);
      if (messages.length >= 4) out.push({ id: sub, file, messages });
    } catch { /* 单个会话损坏跳过 */ }
  }
  return out;
}

/**
 * 从 Antigravity CLI (agy.exe) 落盘的 transcript.jsonl 提取真实对话，供轮换提炼长期记忆使用。
 */
export function extractConversationFromAgyTranscript(file) {
  if (!file) return [];
  // agy.exe 会把精简版 transcript.jsonl 的 USER_INPUT.content 截断到约 2300 字符，
  // 导致【本次消息快照】里的 user 消息全部丢失；优先升级读取同目录的 transcript_full.jsonl。
  let targetFile = file;
  if (path.basename(file) === 'transcript.jsonl') {
    const fullCandidate = path.join(path.dirname(file), 'transcript_full.jsonl');
    if (fs.existsSync(fullCandidate)) targetFile = fullCandidate;
  }
  if (!fs.existsSync(targetFile)) return [];
  const raw = fs.readFileSync(targetFile, 'utf8');
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { continue; }
  }
  const out = [];
  const seenMsgKeys = new Set();

  const pushV2Msg = (m, fallbackTime) => {
    if (!m || typeof m !== 'object') return;
    const body = clean(m.plain || m.text || '');
    if (!body) return;
    const dedupeKey = m.seq != null
      ? `seq:${m.seq}`
      : (m.messageId ? `id:${m.messageId}` : `${m.isSelf ? 'S' : 'U'}:${m.at || ''}:${body.slice(0, 80)}`);
    if (seenMsgKeys.has(dedupeKey)) return;
    seenMsgKeys.add(dedupeKey);
    const t = Number(m.time) || fallbackTime || 0;
    if (m.isSelf) {
      out.push({ role: 'assistant', text: body, time: t });
      return;
    }
    const rawSender = String(m.sender || '').replace(/[（(][^）)]*[）)]/g, '').trim();
    const formatted = (rawSender && !rawSender.startsWith('私聊')) ? `${rawSender}: ${body}` : body;
    out.push({
      role: 'user',
      text: formatted,
      time: t,
      senderId: m.userId || m.senderId || null
    });
  };

  const unquote = (v) => {
    let s = String(v || '').trim();
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try { const p = JSON.parse(s); if (typeof p === 'string') s = p.trim(); } catch {}
    }
    return s;
  };
  const AGY_SEND_TOOLS = new Set([
    'qq_send_message', 'qq_send_group_message', 'qq_send_private_message',
    'qq_send_burst', 'qq_reply', 'qq_send_speech'
  ]);
  const pendingCalls = [];

  for (const row of events) {
    const evTime = Date.parse(row?.created_at || '') || 0;
    if (row?.type === 'USER_INPUT') {
      pendingCalls.length = 0;
      const snap = extractSnapshotJson(String(row.content || ''));
      if (snap && Array.isArray(snap.messages)) {
        for (const m of snap.messages) pushV2Msg(m, evTime);
      }
      continue;
    }
    if (row?.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        if (tc?.name !== 'call_mcp_tool') {
          pendingCalls.push(null);
          continue;
        }
        const toolName = unquote(tc.args?.ToolName ?? tc.args?.toolName);
        if (!AGY_SEND_TOOLS.has(toolName)) {
          pendingCalls.push(null);
          continue;
        }
        let argsObj = tc.args?.Arguments;
        if (typeof argsObj === 'string') {
          try { argsObj = JSON.parse(argsObj); } catch { argsObj = null; }
        }
        if (!argsObj || typeof argsObj !== 'object') {
          pendingCalls.push(null);
          continue;
        }
        let msgs = [];
        if (Array.isArray(argsObj.messages)) msgs = argsObj.messages;
        else if (argsObj.text || argsObj.message) msgs = [String(argsObj.text || argsObj.message)];
        const joined = clean(msgs.map((s) => String(s || '').trim()).filter(Boolean).join(' '));
        pendingCalls.push(joined ? { text: joined, time: evTime } : null);
      }
      continue;
    }
    if (row?.type === 'GENERIC') {
      const content = String(row.content || '');
      const jsonIdx = content.lastIndexOf('\n{');
      let resObj = null;
      const jsonSlice = jsonIdx >= 0 ? content.slice(jsonIdx + 1).trim() : (content.trim().startsWith('{') ? content.trim() : '');
      if (jsonSlice) {
        try { resObj = JSON.parse(jsonSlice); } catch {}
      }
      if (pendingCalls.length) {
        const sent = pendingCalls.shift();
        const failed = String(row.status || '').toUpperCase() !== 'DONE' || resObj?.ok === false || resObj?.preempted;
        if (!failed && sent?.text) {
          out.push({ role: 'assistant', text: sent.text, time: sent.time || evTime });
        }
      }
      if (Array.isArray(resObj?.messages)) {
        for (const m of resObj.messages) pushV2Msg(m, evTime);
      }
      if (Array.isArray(resObj?.newMessages)) {
        for (const m of resObj.newMessages) pushV2Msg(m, evTime);
      }
    }
  }
  return out;
}

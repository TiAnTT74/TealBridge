// src/memory/edges.js
// 记忆关系边引擎（B2 + A6）：
//   - timeline_prev：72h 跨期对照（同一话题/对象更早的说法，「真实变化/矛盾」注入时带 `↳ 更早：…`）
//   - follow_up / settle / related：对话或联想主动连线；连过边的记忆免受时间降权。
//
// 隐私铁律：
//   - privateOnly = 0（公开/群聊）的记忆，永远不生成指向 privateOnly = 1（私聊）的边，
//     读取邻接时在非私聊语境也强制过滤 privateOnly = 0，绝不经关系边把私聊内容带进群聊。

const VALID_EDGE_KINDS = new Set(['timeline_prev', 'follow_up', 'settle', 'related', 'contradicts']);
const TIMELINE_WINDOW_MS = 72 * 3600 * 1000;
const STOP_BIGRAMS = new Set(['今天', '昨天', '前天', '明天', '刚才', '现在', '后来', '原本', '本来', '已经', '早就', '其实', '不是', '没有', '打算', '计划', '改成', '换成', '取消', '还是', '因为', '所以', '如果', '这个', '那个', '什么', '怎么', '自己', '我们', '他们', '主人', '群里', '私聊']);

/** 提取用于跨期对比/联想的全部实词 2-gram 与英文数字词（不受 maxTerms=6 截断影响）。 */
export function extractAllEntityGrams(text) {
  const s = String(text || '').replace(/\[CQ:[^\]]+\]/g, ' ');
  const grams = new Set();
  for (const m of s.matchAll(/[A-Za-z0-9_#]{2,}/g)) {
    const tok = m[0].toLowerCase();
    // 排除纯日期数字片段（如 2026-11-18 拆出的 2026 / 11 / 18），防止同月无关记忆仅凭年份+月份被误连边
    if (/^(?:20\d{2}|[0-3]?\d)$/.test(tok)) continue;
    grams.add(tok);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i <= run.length - 2; i += 1) {
      const g = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(g)) grams.add(g);
    }
  }
  return grams;
}

export function ensureEdgesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fromId INTEGER NOT NULL,
      toId INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'related',
      note TEXT,
      createdAt INTEGER NOT NULL,
      UNIQUE(fromId, toId, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_edges_from ON memory_edges(fromId);
    CREATE INDEX IF NOT EXISTS idx_edges_to ON memory_edges(toId);
  `);
}

export function normalizeEdgeKind(kind) {
  const k = String(kind || 'related').trim().toLowerCase();
  return VALID_EDGE_KINDS.has(k) ? k : 'related';
}

/** 建立两条记忆之间的有向边（禁止自环；公开记忆不得指向私密记忆）。 */
export function linkMemories(db, { fromId, toId, kind = 'related', note = '', createdAt = Date.now() } = {}) {
  const a = Number(fromId);
  const b = Number(toId);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0 || a === b) {
    return { ok: false, error: 'invalid_ids' };
  }
  ensureEdgesSchema(db);
  const rowA = db.prepare('SELECT id, privateOnly, text FROM memories WHERE id = ?').get(a);
  const rowB = db.prepare('SELECT id, privateOnly, text FROM memories WHERE id = ?').get(b);
  if (!rowA || !rowB) return { ok: false, error: 'memory_not_found' };
  // 防止公开记忆通过关系边反引私密记忆
  if (Number(rowA.privateOnly) === 0 && Number(rowB.privateOnly) === 1) {
    return { ok: false, error: 'privacy_violation' };
  }
  const edgeKind = normalizeEdgeKind(kind);
  const cleanNote = String(note || '').trim().slice(0, 160);
  const info = db.prepare(
    'INSERT OR IGNORE INTO memory_edges (fromId, toId, kind, note, createdAt) VALUES (?, ?, ?, ?, ?)'
  ).run(a, b, edgeKind, cleanNote, Number(createdAt) || Date.now());
  return {
    ok: true,
    inserted: info.changes > 0,
    edge: { fromId: a, toId: b, kind: edgeKind, note: cleanNote }
  };
}

/** 检测两段记忆文本共享的关键字重合数，辅助自动连 72h 跨期边。 */
export function autoLinkTimelineEdges(db, {
  id,
  key,
  text,
  targetUser = null,
  privateOnly = 0,
  createdAt = Date.now(),
} = {}) {
  const selfId = Number(id);
  if (!Number.isInteger(selfId) || selfId <= 0 || !text) return null;
  ensureEdgesSchema(db);
  const terms = extractAllEntityGrams(text);
  if (!terms.size && !targetUser) return null;

  const isPrivEntry = Number(privateOnly) === 1;
  const winStart = Number(createdAt) - TIMELINE_WINDOW_MS;
  const privacyClause = isPrivEntry ? '' : ' AND privateOnly = 0';
  const scopeClause = String(key || '').startsWith('private:')
    ? "(key = ? OR key = '*' OR key LIKE 'group:%')"
    : "(key = ? OR key = '*')";

  let candidates = [];
  try {
    candidates = db.prepare(
      `SELECT id, text, targetUser, createdAt, privateOnly FROM memories
       WHERE id != ? AND cold = 0 AND source != 'diary'
         AND createdAt >= ? AND createdAt < ?
         AND ${scopeClause}${privacyClause}
       ORDER BY createdAt DESC LIMIT 36`
    ).all(selfId, winStart, Number(createdAt), String(key || '*'));
  } catch {
    return null;
  }

  let best = null;
  let bestScore = 0;
  const changeMarkers = /后来|改成|换成|取消|不买了|不住|已经|早就|不是|其实|原本|现在|解决|弄好/;
  const isUpdateCue = changeMarkers.test(text);

  for (const cand of candidates) {
    const candText = String(cand.text || '');
    if (!candText || candText === text) continue;
    const candTerms = extractAllEntityGrams(candText);
    let hits = 0;
    for (const t of terms) {
      if (candTerms.has(t)) hits += 1;
    }
    const sameUser = targetUser && cand.targetUser && String(targetUser) === String(cand.targetUser);
    if (hits < 2 && !(sameUser && hits >= 1)) continue;
    const score = hits * 2 + (sameUser ? 1.5 : 0) + (isUpdateCue ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  if (!best) return null;

  const kind = isUpdateCue ? 'settle' : 'timeline_prev';
  const note = isUpdateCue ? '状态更新/变化' : '72h 跨期衔接';
  const res = linkMemories(db, { fromId: selfId, toId: best.id, kind, note, createdAt });
  return res.ok ? { ...res.edge, targetText: best.text } : null;
}

/** 查询带边记忆的 ID 集合（检索评分可豁免时间降权）。 */
export function getLinkedMemoryIdSet(db) {
  const ids = new Set();
  try {
    ensureEdgesSchema(db);
    for (const r of db.prepare('SELECT fromId, toId FROM memory_edges').all()) {
      ids.add(Number(r.fromId));
      ids.add(Number(r.toId));
    }
  } catch {}
  return ids;
}

/** 根据记忆 ID 或正文查关联的更早/邻接记忆，严格遵守群聊 privateOnly=0 与屏蔽群过滤。 */
export function getEdgeHintsForItems(db, memoryRows, { isPrivate = false, excludeGroups = [], maxPerItem = 1 } = {}) {
  const hints = new Map();
  if (!Array.isArray(memoryRows) || !memoryRows.length) return hints;
  ensureEdgesSchema(db);
  const blocked = new Set((Array.isArray(excludeGroups) ? excludeGroups : []).map((g) => `group:${String(g).trim()}`));
  const privacyClause = isPrivate ? '' : ' AND m.privateOnly = 0';

  const qStmt = db.prepare(`
    SELECT e.kind, e.note, m.id, m.key, m.text, m.createdAt, m.privateOnly
    FROM memory_edges e
    JOIN memories m ON m.id = e.toId
    WHERE e.fromId = ? AND m.cold = 0${privacyClause}
    ORDER BY e.createdAt DESC LIMIT ?
  `);

  for (const row of memoryRows) {
    const id = Number(row?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    try {
      const neighbors = qStmt.all(id, maxPerItem + 2).filter((nb) => !blocked.has(String(nb.key || '')));
      if (neighbors.length) {
        hints.set(id, neighbors.slice(0, maxPerItem));
      }
    } catch {}
  }
  return hints;
}

export function listEdgesForMemory(db, memoryId, { isPrivate = true, limit = 10 } = {}) {
  const id = Number(memoryId);
  if (!Number.isInteger(id) || id <= 0) return [];
  ensureEdgesSchema(db);
  const privacyClause = isPrivate ? '' : ' AND m.privateOnly = 0';
  try {
    return db.prepare(`
      SELECT e.id AS edgeId, e.fromId, e.toId, e.kind, e.note, e.createdAt AS edgeAt,
             m.id AS targetId, m.key, m.kind AS memoryKind, m.text, m.createdAt, m.privateOnly
      FROM memory_edges e
      JOIN memories m ON m.id = CASE WHEN e.fromId = ? THEN e.toId ELSE e.fromId END
      WHERE (e.fromId = ? OR e.toId = ?) AND m.cold = 0${privacyClause}
      ORDER BY e.createdAt DESC LIMIT ?
    `).all(id, id, id, Math.max(1, Math.min(30, Number(limit) || 10)));
  } catch {
    return [];
  }
}

const SUPERSEDE_BLOCK_TEXT_RE = /^【(?:故事|假设|转述|不确定)】/;
const SUPERSEDE_JOKE_RE = /开玩笑|立个?flag|立flag|骗你的|随便说说|口嗨|吹牛|再也不熬夜|再也不吃|梦里/i;
const SUPERSEDE_WINDOW_MS = 180 * 24 * 3600 * 1000;

/**
 * 五道保险锁 · 写端显式旧态关联（2026-11-27）：
 * 仅当提炼器明确输出 supersedes（且非故事/假设/玩笑）时，在同隐私域 180 天内的历史记录中
 * 按高门槛寻找被替代的旧状态/旧计划/旧进度，建立 `settle` 边（绝不删旧记录、绝不打冷）。
 */
export function linkSupersededMemory(db, {
  id,
  key,
  kind = 'fact',
  text = '',
  supersedes = '',
  targetUser = null,
  privateOnly = 0,
  createdAt = Date.now(),
} = {}) {
  const selfId = Number(id);
  const sup = String(supersedes || '').trim();
  const newText = String(text || '').trim();
  if (!Number.isInteger(selfId) || selfId <= 0 || sup.length < 3 || !newText) return null;
  if (kind === 'gem' || SUPERSEDE_BLOCK_TEXT_RE.test(newText) || SUPERSEDE_JOKE_RE.test(newText) || SUPERSEDE_JOKE_RE.test(sup)) {
    return null;
  }
  ensureEdgesSchema(db);
  const supGrams = extractAllEntityGrams(sup);
  const newGrams = extractAllEntityGrams(newText);
  if (!supGrams.size && sup.length < 4) return null;

  const isPrivEntry = Number(privateOnly) === 1;
  const winStart = Number(createdAt) - SUPERSEDE_WINDOW_MS;
  const privacyClause = isPrivEntry ? '' : ' AND privateOnly = 0';
  const scopeClause = String(key || '').startsWith('private:')
    ? "(key = ? OR key = '*' OR key LIKE 'group:%')"
    : "(key = ? OR key = '*')";

  let candidates = [];
  try {
    candidates = db.prepare(
      `SELECT id, kind, text, targetUser, createdAt, privateOnly FROM memories
       WHERE id != ? AND cold = 0 AND source != 'diary'
         AND key NOT LIKE 'game:%' AND source != 'game'
         AND kind != 'gem'
         AND createdAt >= ? AND createdAt < ?
         AND ${scopeClause}${privacyClause}
       ORDER BY createdAt DESC LIMIT 220`
    ).all(selfId, winStart, Number(createdAt), String(key || '*'));
  } catch {
    return null;
  }

  let best = null;
  let bestScore = 0;
  for (const cand of candidates) {
    const candText = String(cand.text || '').trim();
    if (!candText || candText === newText) continue;
    // 锁 1：故事/假设/不确定条目不作为被覆盖旧状态
    if (SUPERSEDE_BLOCK_TEXT_RE.test(candText)) continue;
    // 若候选是纯历史经历（kind === 'event'）且没有【计划】前缀，要求更高的 supersedes 直接命中门槛
    const isPlainEvent = cand.kind === 'event' && !candText.startsWith('【计划】');
    const candGrams = extractAllEntityGrams(candText);
    let supHits = 0;
    for (const g of supGrams) if (candGrams.has(g)) supHits += 1;
    let newHits = 0;
    for (const g of newGrams) if (candGrams.has(g)) newHits += 1;
    const directSub = sup.length >= 4 && candText.includes(sup);

    const passed = directSub
      || (isPlainEvent ? (supHits >= 3 || (supHits >= 2 && newHits >= 2)) : (supHits >= 2 || (supHits >= 1 && newHits >= 2)));
    if (!passed) continue;

    const sameUser = targetUser && cand.targetUser && String(targetUser) === String(cand.targetUser);
    const planBonus = candText.startsWith('【计划】') ? 1.5 : 0;
    const score = (directSub ? 6 : 0) + supHits * 2.5 + Math.min(4, newHits) * 0.8 + (sameUser ? 1.2 : 0) + planBonus;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  if (!best) return null;

  const res = linkMemories(db, {
    fromId: selfId,
    toId: best.id,
    kind: 'settle',
    note: `supersedes:${sup.slice(0, 120)}`,
    createdAt,
  });
  return res.ok ? { ...res.edge, targetText: best.text, score: bestScore } : null;
}

/**
 * 五道保险锁 · 读端旧态解析（2026-11-27）：
 * 给定本轮召回候选的 memory ID 列表，查找是否存在更晚且同隐私域的 `settle`/`contradicts` 替代条目。
 * 返回 Map<oldId, { newId, newText, newCreatedAt, newQuote, newSourceRefs, newPrivateOnly, note, kind }>。
 */
export function resolveSupersedingForIds(db, ids, { isPrivate = false, excludeGroups = [], key = '', crossSession = true } = {}) {
  const out = new Map();
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!cleanIds.length) return out;
  ensureEdgesSchema(db);

  const isGameCtx = String(key || '').startsWith('game:');
  const blocked = new Set((Array.isArray(excludeGroups) ? excludeGroups : []).map((g) => `group:${String(g).trim()}`));
  const privacyClause = isPrivate ? '' : ' AND m_new.privateOnly = 0';
  const gameClause = isGameCtx ? '' : " AND m_new.key NOT LIKE 'game:%' AND m_new.source != 'game'";
  const allowGroup = isPrivate && crossSession !== false;
  const scopeClause = isPrivate
    ? (allowGroup ? "(m_new.key = ? OR m_new.key = '*' OR m_new.key LIKE 'group:%')" : "(m_new.key = ? OR m_new.key = '*')")
    : "(m_new.key = ? OR m_new.key = '*')";

  const placeholders = cleanIds.map(() => '?').join(',');
  try {
    const rows = db.prepare(`
      SELECT e.fromId AS newId, e.toId AS oldId, e.kind AS edgeKind, e.note,
             m_new.key AS newKey, m_new.kind AS newKind, m_new.text AS newText,
             m_new.createdAt AS newCreatedAt, m_new.quote AS newQuote,
             m_new.sourceRefs AS newSourceRefs, m_new.privateOnly AS newPrivateOnly,
             m_old.kind AS oldKind, m_old.text AS oldText, m_old.createdAt AS oldCreatedAt
      FROM memory_edges e
      JOIN memories m_new ON m_new.id = e.fromId
      JOIN memories m_old ON m_old.id = e.toId
      WHERE e.toId IN (${placeholders})
        AND e.kind IN ('settle', 'contradicts')
        AND COALESCE(e.note, '') != '状态更新/变化'
        AND (e.kind = 'contradicts' OR e.note LIKE 'supersedes:%' OR length(trim(COALESCE(e.note, ''))) >= 2)
        AND m_new.cold = 0
        AND m_new.source != 'diary'
        AND m_new.createdAt >= m_old.createdAt
        AND ${scopeClause}${privacyClause}${gameClause}
      ORDER BY m_new.createdAt DESC, e.fromId DESC
    `).all(...cleanIds, String(key || '*'));

    for (const r of rows) {
      const oldId = Number(r.oldId);
      if (out.has(oldId)) continue;
      if (String(r.note || '').trim() === '状态更新/变化') continue;
      if (blocked.has(String(r.newKey || ''))) continue;
      if (!isPrivate && Number(r.newPrivateOnly) === 1) continue;
      // 锁 1 兜底：故事/假设/名场面不被折叠，且新条目本身不能是故事/假设/不确定
      if (r.oldKind === 'gem' || SUPERSEDE_BLOCK_TEXT_RE.test(String(r.oldText || ''))) continue;
      if (SUPERSEDE_BLOCK_TEXT_RE.test(String(r.newText || ''))) continue;
      out.set(oldId, {
        newId: Number(r.newId),
        newText: String(r.newText || ''),
        newCreatedAt: Number(r.newCreatedAt) || 0,
        newQuote: r.newQuote || null,
        newSourceRefs: r.newSourceRefs || null,
        newPrivateOnly: Number(r.newPrivateOnly) || 0,
        note: String(r.note || ''),
        kind: String(r.edgeKind || 'settle'),
      });
    }
  } catch {}
  return out;
}

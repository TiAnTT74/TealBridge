// src/memory/assoc.js
// A6 · 记忆空闲联想引擎（Association Runner）：
//   在对话空闲或独立定时巡检时，从同隐私域的长期记忆中抽样两条跨越时间的记忆，
//   发现实体/人物重合却尚未建边的隐藏关联，落为 memory_edges(kind='related')。
//   严格单向隐私：privateOnly=1 只与同源私聊池配对，绝不和群聊公开记忆互相污染。

import fs from 'node:fs';
import path from 'node:path';
import { ensureEdgesSchema, linkMemories, extractAllEntityGrams } from './edges.js';

const DEFAULT_COOLDOWN_MS = 2 * 3600 * 1000;
const MIN_AGE_GAP_MS = 24 * 3600 * 1000;

export class AssociationEngine {
  constructor({ dataDir, sqliteStore, cooldownMs = DEFAULT_COOLDOWN_MS, log = () => {} } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.sqliteStore = sqliteStore || null;
    this.cooldownMs = Math.max(60 * 1000, Number(cooldownMs) || DEFAULT_COOLDOWN_MS);
    this.log = log;
    this.logFile = path.join(this.dataDir, 'assoc-log.jsonl');
    this.lastRunAt = 0;
  }

  /** 执行一次轻量化跨记忆联想配对，返回发现的关联条数与明细。 */
  runOnce({ now = Date.now(), force = false, maxLinks = 2 } = {}) {
    if (!this.sqliteStore || typeof this.sqliteStore.rawDb !== 'function') {
      return { ok: false, skipped: 'no_db', created: [] };
    }
    if (!force && this.lastRunAt && (now - this.lastRunAt) < this.cooldownMs) {
      return { ok: true, skipped: 'cooldown', created: [] };
    }
    this.lastRunAt = now;
    const db = this.sqliteStore.rawDb();
    ensureEdgesSchema(db);

    let rows = [];
    try {
      rows = db.prepare(`
        SELECT id, key, kind, text, targetUser, privateOnly, createdAt, importance
        FROM memories
        WHERE cold = 0 AND source != 'diary' AND length(text) >= 12
        ORDER BY createdAt DESC LIMIT 160
      `).all();
    } catch (e) {
      return { ok: false, error: e?.message ?? String(e), created: [] };
    }
    if (rows.length < 2) return { ok: true, skipped: 'few_memories', created: [] };

    const existing = new Set();
    try {
      for (const r of db.prepare('SELECT fromId, toId FROM memory_edges').all()) {
        existing.add(`${r.fromId}:${r.toId}`);
        existing.add(`${r.toId}:${r.fromId}`);
      }
    } catch {}

    const indexed = rows.map((r) => ({
      row: r,
      terms: extractAllEntityGrams(r.text),
    }));

    const candidates = [];
    for (let i = 0; i < indexed.length; i += 1) {
      const a = indexed[i];
      for (let j = i + 1; j < indexed.length; j += 1) {
        const b = indexed[j];
        // 严格隔离：私密记忆不与公开记忆跨池连边
        if (Number(a.row.privateOnly) !== Number(b.row.privateOnly)) continue;
        // 若属不同群，暂不跨群乱联；私聊可连同隐私域
        if (String(a.row.key).startsWith('group:') && String(b.row.key).startsWith('group:') && a.row.key !== b.row.key) {
          continue;
        }
        if (existing.has(`${a.row.id}:${b.row.id}`)) continue;
        if (Math.abs(Number(a.row.createdAt) - Number(b.row.createdAt)) < MIN_AGE_GAP_MS) continue;

        const shared = [];
        for (const t of a.terms) {
          if (t.length >= 2 && b.terms.has(t)) shared.push(t);
        }
        const sameTarget = a.row.targetUser && a.row.targetUser === b.row.targetUser;
        if (shared.length < 2 && !(sameTarget && shared.length >= 1)) continue;

        const score = shared.length * 2 + (sameTarget ? 1.5 : 0) + (Number(a.row.importance || 1) + Number(b.row.importance || 1)) * 0.2;
        candidates.push({ a: a.row, b: b.row, shared, score });
      }
    }

    candidates.sort((x, y) => y.score - x.score);
    const created = [];
    for (const c of candidates.slice(0, Math.max(1, maxLinks))) {
      // 新记忆指向旧记忆，保持方向一致
      const [newer, older] = Number(c.a.createdAt) >= Number(c.b.createdAt) ? [c.a, c.b] : [c.b, c.a];
      const note = c.shared.length ? `联想共现：${c.shared.slice(0, 3).join(' / ')}` : '同人跨期联想';
      const res = linkMemories(db, { fromId: newer.id, toId: older.id, kind: 'related', note, createdAt: now });
      if (res.ok && res.inserted) {
        created.push({ fromId: newer.id, toId: older.id, note, shared: c.shared });
      }
    }

    if (created.length) {
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
        for (const item of created) {
          fs.appendFileSync(this.logFile, JSON.stringify({ at: now, ...item }) + '\n', 'utf8');
        }
      } catch {}
      this.log(`[assoc] 空闲联想新增 ${created.length} 条记忆连边`);
    }
    return { ok: true, created };
  }

  recentLogs(limit = 20) {
    try {
      if (!fs.existsSync(this.logFile)) return [];
      const lines = fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean);
      return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {
      return [];
    }
  }
}

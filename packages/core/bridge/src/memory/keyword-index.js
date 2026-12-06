// src/memory/keyword-index.js
// 通道 C：BM25 字面检索（2026-11-06 加）
//
// 为什么加这一路：通道 A（向量）认意思，但认不准"精确的字"——具体的号码、端口、
// 型号、时间点、专有名词，一旦被语义相近的句子挤掉就再也捞不回来；通道 B（SQLite）
// 走的是 SQL 匹配，没有「这个词有多罕见」的加权，常见词会淹没关键信息。
//
// 为什么自己做中文切分：SQLite 自带的 unicode61 分词器对中文不按词切，实测
// `MATCH '下班'` 直接返回空集；trigram 分词器能用，但要求查询至少 3 个字，
// "下班""腰疼""咖啡"这种两字词全部失效。所以这里先把中文切成**双字滑窗**
// （"主人下班" → 主人 哥下 下班），入库和查询用同一套切法，两字词就能精确命中。
//
// 设计约束（跟项目其它地方保持一致）：
//   · 独立索引文件 data/memory-fts.db，不动 memory.db，坏了删掉重建即可；
//   · 纯 node:sqlite，零额外依赖；
//   · 任何一步失败都只退化这一路，绝不影响主链路（调用方负责兜）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CJK_RANGE = /[\u4e00-\u9fff]/;
// 中文连续段 / 英文数字串（端口、型号、时间、下划线标识符都算一个整词）
const SEGMENT = /[\u4e00-\u9fff]+|[A-Za-z0-9][A-Za-z0-9:_\-.]*/g;

/**
 * 把一段文本切成 BM25 用的 token。
 *
 * 中文：双字滑窗（单字段落退化为单字，保证不丢内容）
 * 英文/数字：整词小写（"snowluma"、"3500"、"19:30" 保持完整，不被拆碎）
 */
export function tokenizeForFts(input) {
  const text = String(input || '');
  const out = [];
  for (const seg of text.match(SEGMENT) || []) {
    if (CJK_RANGE.test(seg)) {
      if (seg.length === 1) { out.push(seg); continue; }
      for (let i = 0; i < seg.length - 1; i += 1) out.push(seg.slice(i, i + 2));
    } else {
      out.push(seg.toLowerCase());
    }
  }
  return out;
}

/** 把查询词拼成 FTS5 表达式：token 之间用 OR，命中越多 bm25 分越好。 */
export function buildMatchExpr(query, maxTokens = 24) {
  const toks = tokenizeForFts(query).slice(0, maxTokens);
  if (!toks.length) return '';
  return toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

/** 时间字段可能是毫秒数，也可能是 ISO 字符串 —— 两种都要认，否则记忆会丢掉时间感。 */
function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : 0;
}

export class KeywordIndex {
  /**
   * @param {Object} options
   * @param {string} options.dataDir  data 目录（facts.jsonl / people.jsonl 所在）
   * @param {Function} [options.log]
   */
  constructor({ dataDir, log = () => {} } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.dbFile = path.join(this.dataDir, 'memory-fts.db');
    this.log = log;
    this.db = null;
    this.ready = false;
    this.factsFile = path.join(this.dataDir, 'facts.jsonl');
    this.peopleFile = path.join(this.dataDir, 'people.jsonl');
  }

  /** 打开（必要时重建）索引。失败返回 false，调用方应当继续跑其它通道。 */
  ensureReady() {
    if (this.ready && this.db) return true;
    try {
      this.db = new DatabaseSync(this.dbFile);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS doc (
          rowid       INTEGER PRIMARY KEY,
          text        TEXT NOT NULL,
          chat_key    TEXT,
          kind        TEXT,
          user_id     TEXT,
          private_only INTEGER DEFAULT 0,
          created_at  INTEGER DEFAULT 0
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(tokens, tokenize='unicode61');
      `);
      this.ready = true;
      this.#rebuildIfStale();
      return true;
    } catch (e) {
      this.log(`[keyword] 索引打不开（这一路跳过，不影响其它检索）: ${e?.message ?? e}`);
      this.db = null;
      this.ready = false;
      return false;
    }
  }

  /** 已索引条数 */
  #count() {
    try { return Number(this.db.prepare('SELECT COUNT(*) AS n FROM doc').get()?.n || 0); } catch { return 0; }
  }

  /** 统计 jsonl 的行数（只数字节里的换行，不解析 JSON，快） */
  #lineCount(file) {
    try {
      const buf = fs.readFileSync(file);
      let n = 0;
      for (let i = 0; i < buf.length; i += 1) if (buf[i] === 10) n += 1;
      return n;
    } catch { return 0; }
  }

  /** 索引条数和源文件行数对不上就整库重建 —— 5000 条量级，重建只要几秒。 */
  #rebuildIfStale() {
    const expected = this.#lineCount(this.factsFile) + this.#lineCount(this.peopleFile);
    const have = this.#count();
    if (expected === 0) return;
    if (have === expected) return;
    this.log(`[keyword] 索引重建：现有 ${have} 条，源文件 ${expected} 条`);
    this.rebuild();
  }

  /** 全量重建（同步，几秒内完成；启动时一次） */
  rebuild() {
    if (!this.db) return 0;
    const ins = this.db.prepare(
      `INSERT INTO doc (text, chat_key, kind, user_id, private_only, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insFts = this.db.prepare(`INSERT INTO doc_fts (rowid, tokens) VALUES (?, ?)`);
    let added = 0;
    try {
      this.db.exec('BEGIN');
      this.db.exec('DELETE FROM doc; DELETE FROM doc_fts;');
      const feed = (file, kind) => {
        let raw;
        try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
        for (const line of raw.split('\n')) {
          const s = line.trim();
          if (!s) continue;
          let rec;
          try { rec = JSON.parse(s); } catch { continue; }
          const text = String(rec?.text || '').trim();
          if (!text) continue;
          const tokens = tokenizeForFts(text).join(' ');
          if (!tokens) continue;
          try {
            const info = ins.run(
              text,
              String(rec.chat_key || rec.user_id || ''),
              kind,
              rec.user_id ? String(rec.user_id) : null,
              Number(rec.privateOnly || 0) ? 1 : 0,
              parseTime(rec.created_at)
            );
            insFts.run(info.lastInsertRowid, tokens);
            added += 1;
          } catch { /* 单条失败不影响整批 */ }
        }
      };
      feed(this.factsFile, 'fact');
      feed(this.peopleFile, 'person');
      this.db.exec('COMMIT');
      this.log(`[keyword] 索引重建完成：${added} 条`);
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      this.log(`[keyword] 重建失败: ${e?.message ?? e}`);
    }
    return added;
  }

  /** 增量写入一条（新记忆落盘时调用） */
  add({ text, chatKey = '', kind = 'fact', userId = null, privateOnly = 0, createdAt = 0 } = {}) {
    if (!this.ensureReady()) return false;
    const body = String(text || '').trim();
    if (!body) return false;
    const tokens = tokenizeForFts(body).join(' ');
    if (!tokens) return false;
    try {
      const info = this.db.prepare(
        `INSERT INTO doc (text, chat_key, kind, user_id, private_only, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(body, String(chatKey || ''), kind, userId ? String(userId) : null, privateOnly ? 1 : 0, Number(createdAt) || Date.now());
      this.db.prepare(`INSERT INTO doc_fts (rowid, tokens) VALUES (?, ?)`).run(info.lastInsertRowid, tokens);
      return true;
    } catch (e) {
      this.log(`[keyword] 写入失败: ${e?.message ?? e}`);
      return false;
    }
  }

  /**
   * BM25 检索（B3 升级：b = 0 关闭文档长度惩罚，防止极短句霸榜或长细节条目被压分）。
   * 先由 FTS5 MATCH 候选筛选，再用标准 Okapi BM25(k1=1.2, b=0) × 新近度加权返回。
   * 同步对齐 memory-core 的会话域隔离（privateOnly / game: / blockedGroups / cold）。
   * @returns {Array<{text, chat_key, kind, user_id, private_only, created_at, score, bm25}>}
   */
  search(query, {
    limit = 8,
    chatKey = '',
    kind = '',
    crossSession = true,
    excludeGroups = [],
    coldTexts = null,
    now = Date.now(),
  } = {}) {
    if (!this.ensureReady()) return [];
    const qTokens = [...new Set(tokenizeForFts(query).slice(0, 24))];
    if (!qTokens.length) return [];
    const expr = qTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    const keyStr = String(chatKey || '');
    const isPrivateCtx = keyStr.startsWith('private:');
    const isGameCtx = keyStr.startsWith('game:');
    const where = ['doc_fts MATCH ?'];
    const params = [expr];
    if (kind) { where.push('d.kind = ?'); params.push(kind); }
    // 与 memory-core 同口径：群聊不召回私聊；非 game 会话不召回 game:；按会话限定范围
    if (!isPrivateCtx) where.push('d.private_only = 0');
    if (!isGameCtx) where.push("d.chat_key NOT LIKE 'game:%'");
    if (keyStr) {
      if (isPrivateCtx) {
        if (crossSession) {
          where.push("(d.chat_key = ? OR d.chat_key = '*' OR d.chat_key LIKE 'group:%' OR d.chat_key = '' OR d.kind = 'person')");
        } else {
          where.push("(d.chat_key = ? OR d.chat_key = '*' OR d.kind = 'person')");
        }
        params.push(keyStr);
      } else {
        where.push("(d.chat_key = ? OR d.chat_key = '*' OR d.chat_key = '' OR d.kind = 'person')");
        params.push(keyStr);
      }
    }
    const blocked = (Array.isArray(excludeGroups) ? excludeGroups : [])
      .map((g) => String(g).trim()).filter((g) => /^\d+$/.test(g));
    if (blocked.length) {
      where.push(`d.chat_key NOT IN (${blocked.map(() => '?').join(',')})`);
      for (const g of blocked) params.push(`group:${g}`);
    }
    const outLimit = Math.max(1, Math.min(50, Number(limit) || 8));
    const fetchLimit = Math.max(outLimit * 6, 48);
    params.push(fetchLimit);
    try {
      const rows = this.db.prepare(
        `SELECT d.text, d.chat_key, d.kind, d.user_id, d.private_only, d.created_at,
                doc_fts.tokens AS fts_tokens
           FROM doc_fts JOIN doc d ON d.rowid = doc_fts.rowid
          WHERE ${where.join(' AND ')}
          LIMIT ?`
      ).all(...params);
      const filteredRows = coldTexts?.size
        ? rows.filter((r) => !coldTexts.has(String(r.text || '')))
        : rows;
      if (!filteredRows.length) return [];

      const N = Math.max(1, this.#count());
      const k1 = 1.2;
      const docTokenMaps = filteredRows.map((r) => {
        const tf = new Map();
        for (const tok of String(r.fts_tokens || '').split(' ').filter(Boolean)) {
          tf.set(tok, (tf.get(tok) || 0) + 1);
        }
        return tf;
      });
      const df = new Map();
      for (const q of qTokens) {
        let count = 0;
        for (const tf of docTokenMaps) if (tf.has(q)) count += 1;
        df.set(q, Math.max(1, count));
      }
      const scored = filteredRows.map((r, idx) => {
        const tfMap = docTokenMaps[idx];
        let bm25 = 0;
        for (const q of qTokens) {
          const tf = tfMap.get(q) || 0;
          if (!tf) continue;
          const nq = df.get(q) || 1;
          const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
          // b = 0: 分母固定为 tf + k1，彻底关闭长度归一化
          bm25 += idf * ((tf * (k1 + 1)) / (tf + k1));
        }
        const createdMs = parseTime(r.created_at);
        const ageDays = createdMs > 0 ? Math.max(0, (now - createdMs) / 86400_000) : 0;
        // 新近度柔权：防止 30 天前闲聊仅凭关键词重叠压过近期事件（当 created_at=0 时保持 1.0 不伤纯单测）
        const recencyWeight = createdMs > 0 ? (0.72 + 0.28 * Math.exp(-ageDays / 21)) : 1.0;
        const groupWeight = (isPrivateCtx && crossSession && String(r.chat_key || '').startsWith('group:')) ? 0.85 : 1.0;
        const rankScore = bm25 * recencyWeight * groupWeight;
        return {
          text: r.text,
          chat_key: r.chat_key,
          kind: r.kind,
          user_id: r.user_id,
          private_only: r.private_only,
          created_at: r.created_at,
          score: -rankScore,
          bm25,
          _rankScore: rankScore,
        };
      });
      scored.sort((a, b) => b._rankScore - a._rankScore);
      return scored.slice(0, outLimit).map(({ _rankScore, ...rest }) => rest);
    } catch (e) {
      this.log(`[keyword] 检索失败: ${e?.message ?? e}`);
      return [];
    }
  }

  stats() {
    if (!this.ensureReady()) return { ready: false, docs: 0 };
    return { ready: true, docs: this.#count() };
  }

  close() {
    try { this.db?.close(); } catch {}
    this.db = null;
    this.ready = false;
  }
}

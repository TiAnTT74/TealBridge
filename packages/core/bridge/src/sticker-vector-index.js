// src/sticker-vector-index.js
// 表情包本地增量语义向量索引（复用 Ollama bge-m3 + Float32Array 内存点积，ms 级预召回）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VectorStore } from './memory/vector-store.js';
import { isStickerBlocked } from './sticker-lib.js';

/**
 * 拼接供向量化使用的表情文本；描述、本地笔记、标签和用法任一变化都会触发单条重算。
 */
export function stickerEmbeddingText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const parts = [
    entry.desc,
    entry.localNote,
    ...(Array.isArray(entry.tags) ? entry.tags : []),
    entry.usage
  ]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  return [...new Set(parts)].join(' | ').slice(0, 400);
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12);
}

function toUnitFloat32(vec) {
  if (!Array.isArray(vec) || !vec.length) return null;
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const n = Math.sqrt(sum);
  if (!(n > 0)) return null;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / n;
  return out;
}

function float32ToB64(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function b64ToFloat32(b64, expectedDim = 0) {
  if (typeof b64 !== 'string' || !b64) return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
    if (expectedDim > 0 && buf.byteLength !== expectedDim * 4) return null;
    const aligned = new Uint8Array(buf.byteLength);
    aligned.set(buf);
    return new Float32Array(aligned.buffer);
  } catch {
    return null;
  }
}

export class StickerVectorIndex {
  constructor(options = {}) {
    this.indexFile = options.indexFile || '';
    this.enabled = options.enabled !== false;
    this.model = options.embedModel || options.model || 'bge-m3';
    this.ollamaHost = options.ollamaHost || 'http://127.0.0.1:11434';
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.queryTimeoutMs = Math.max(300, Number(options.queryTimeoutMs) || 1200);
    this.batchTimeoutMs = Math.max(5000, Number(options.batchTimeoutMs) || 15000);
    this.batchSize = Math.max(8, Math.min(96, Number(options.batchSize) || 48));

    this.queryStore = new VectorStore({
      ollamaHost: this.ollamaHost,
      model: this.model,
      timeoutMs: this.queryTimeoutMs,
      keepAlive: -1
    });
    this.batchStore = new VectorStore({
      ollamaHost: this.ollamaHost,
      model: this.model,
      timeoutMs: this.batchTimeoutMs,
      keepAlive: -1
    });

    this.dim = 0;
    this.items = new Map(); // id -> { h: string, unit: Float32Array, b64: string }
    this.loaded = false;
    this.cooldownUntil = 0;
    this.syncPromise = null;
    this.pendingEntries = null;
  }

  /** 允许配置热重载后更新模型与开关 */
  updateConfig(options = {}) {
    if (options.enabled !== undefined) this.enabled = options.enabled !== false;
    const nextHost = options.ollamaHost || this.ollamaHost;
    const nextModel = options.embedModel || options.model || this.model;
    if (nextHost !== this.ollamaHost || nextModel !== this.model) {
      this.ollamaHost = nextHost;
      this.model = nextModel;
      this.queryStore.host = nextHost;
      this.queryStore.model = nextModel;
      this.batchStore.host = nextHost;
      this.batchStore.model = nextModel;
      this.cooldownUntil = 0;
    }
  }

  load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.indexFile || !fs.existsSync(this.indexFile)) return;
    try {
      const raw = fs.readFileSync(this.indexFile, 'utf8');
      const doc = JSON.parse(raw);
      if (!doc || typeof doc !== 'object') return;
      if (doc.model && doc.model !== this.model) {
        // 模型换了需要重算，避免维度或语义空间混用
        this.log(`[sticker-vec] 检测到嵌入模型变更 (${doc.model} -> ${this.model})，将后台增量重建索引`);
        return;
      }
      this.dim = Math.max(0, Number(doc.dim) || 0);
      const mapObj = doc.items && typeof doc.items === 'object' ? doc.items : {};
      for (const [id, rec] of Object.entries(mapObj)) {
        if (!rec || typeof rec !== 'object' || !rec.h || !rec.v) continue;
        const unit = b64ToFloat32(rec.v, this.dim);
        if (!unit || !unit.length) continue;
        if (!this.dim) this.dim = unit.length;
        this.items.set(id, { h: String(rec.h), unit, b64: String(rec.v) });
      }
    } catch (err) {
      this.log(`[sticker-vec] 读取缓存索引失败（将后台重建）: ${err?.message ?? err}`);
      this.items.clear();
      this.dim = 0;
    }
  }

  save() {
    if (!this.indexFile) return;
    try {
      const dir = path.dirname(this.indexFile);
      fs.mkdirSync(dir, { recursive: true });
      const itemsObj = {};
      for (const [id, rec] of this.items.entries()) {
        itemsObj[id] = { h: rec.h, v: rec.b64 };
      }
      const payload = JSON.stringify({
        version: 1,
        model: this.model,
        dim: this.dim,
        updatedAt: new Date().toISOString(),
        items: itemsObj
      });
      const tmp = `${this.indexFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.indexFile);
    } catch (err) {
      this.log(`[sticker-vec] 保存索引失败: ${err?.message ?? err}`);
    }
  }

  /**
   * 增量同步表情向量索引：仅对新增、改备注或未建索引的条目调用 Ollama embedBatch。
   * 并发触发会自动合并排队，Ollama 未启动时静默跳过。
   */
  syncEntries(entries) {
    if (!this.enabled) return Promise.resolve({ skipped: 'disabled', added: 0, total: this.items.size });
    const list = Array.isArray(entries) ? entries : [];
    if (this.syncPromise) {
      this.pendingEntries = list;
      return this.syncPromise;
    }
    this.syncPromise = this._runSync(list).finally(() => {
      this.syncPromise = null;
      const queued = this.pendingEntries;
      this.pendingEntries = null;
      if (queued) void this.syncEntries(queued);
    });
    return this.syncPromise;
  }

  async _runSync(entries) {
    this.load();
    const list = Array.isArray(entries) ? entries : [];
    const activeIds = new Set();
    const toEmbed = [];

    for (const e of list) {
      if (!e || !e.id) continue;
      if (isStickerBlocked(e)) continue;
      const id = String(e.id);
      const text = stickerEmbeddingText(e);
      if (!text) continue;
      activeIds.add(id);
      const h = hashText(text);
      const cached = this.items.get(id);
      if (!cached || cached.h !== h) {
        toEmbed.push({ id, h, text });
      }
    }

    let pruned = 0;
    if (list.length >= 10) {
      for (const id of [...this.items.keys()]) {
        if (!activeIds.has(id)) {
          this.items.delete(id);
          pruned += 1;
        }
      }
    }

    if (!toEmbed.length) {
      if (pruned > 0) this.save();
      return { added: 0, pruned, total: this.items.size };
    }

    if (Date.now() < this.cooldownUntil) {
      if (pruned > 0) this.save();
      return { added: 0, pruned, skipped: 'cooldown', total: this.items.size };
    }

    let added = 0;
    let batchesSinceSave = 0;
    for (let i = 0; i < toEmbed.length; i += this.batchSize) {
      const chunk = toEmbed.slice(i, i + this.batchSize);
      const vecs = await this.batchStore.embedBatch(chunk.map((c) => c.text));
      let chunkHits = 0;
      for (let j = 0; j < chunk.length; j++) {
        const unit = toUnitFloat32(vecs[j]);
        if (!unit) continue;
        if (!this.dim) this.dim = unit.length;
        if (unit.length !== this.dim) continue;
        this.items.set(chunk[j].id, { h: chunk[j].h, unit, b64: float32ToB64(unit) });
        added += 1;
        chunkHits += 1;
      }
      if (chunkHits === 0) {
        // Ollama 未开启或异常：停止本轮以免卡住或刷屏，已有进度照常落盘
        this.cooldownUntil = Date.now() + 60_000;
        break;
      }
      batchesSinceSave += 1;
      if (batchesSinceSave >= 5) {
        this.save();
        batchesSinceSave = 0;
      }
    }

    if (added > 0 || pruned > 0) {
      this.save();
      this.log(`[sticker-vec] 增量同步完成：新增/更新 ${added} 条${pruned ? `，清理 ${pruned} 条` : ''}（有效向量 ${this.items.size} 条）`);
    }
    return { added, pruned, total: this.items.size };
  }

  /**
   * 用输入对话语境向量检索最贴合的表情 ID 列表（降序）。
   * 若索引尚未就绪或 Ollama 不可用，立即返回空数组由关键词策略兜底。
   */
  async query(queryText, options = {}) {
    if (!this.enabled) return [];
    this.load();
    if (!this.items.size || !this.dim) return [];
    if (Date.now() < this.cooldownUntil) return [];

    const clean = String(queryText || '').replace(/\s+/g, ' ').trim();
    if (clean.length < 2) return [];

    const rawVec = await this.queryStore.embed(clean.slice(0, 400));
    const qUnit = toUnitFloat32(rawVec);
    if (!qUnit || qUnit.length !== this.dim) {
      this.cooldownUntil = Date.now() + 60_000;
      return [];
    }

    const k = Math.max(1, Math.min(40, Number(options.topK) || 12));
    const minScore = Number.isFinite(options.minScore) ? options.minScore : 0.28;
    const excludeSet = new Set(Array.isArray(options.excludeIds) ? options.excludeIds.map(String) : []);
    const isAllowed = typeof options.isAllowed === 'function' ? options.isAllowed : null;

    const hits = [];
    const dim = this.dim;
    for (const [id, rec] of this.items.entries()) {
      if (excludeSet.has(id)) continue;
      if (isAllowed && !isAllowed(id)) continue;
      const u = rec.unit;
      if (!u || u.length !== dim) continue;
      let dot = 0;
      for (let i = 0; i < dim; i++) dot += u[i] * qUnit[i];
      if (dot >= minScore) hits.push({ id, score: dot });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, k);
  }
}

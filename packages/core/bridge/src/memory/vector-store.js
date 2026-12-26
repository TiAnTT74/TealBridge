// src/memory/vector-store.js
// 本地向量语义记忆检索核心 (基于 bge-m3 + 本地点积极速匹配)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function norm(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s);
  return s > 0 ? s : 1;
}

/** 预归一化：加载时将向量转换为单位向量，存入 Float64Array，检索时只需纯点积并释放原数组省内存 */
function preNormalize(items) {
  for (const it of items) {
    if (it._unit) {
      if (it.embedding) delete it.embedding;
      continue;
    }
    const e = it.embedding;
    if (!Array.isArray(e) || !e.length) continue;
    const n = norm(e);
    const u = new Float64Array(e.length);
    for (let i = 0; i < e.length; i++) u[i] = e[i] / n;
    it._unit = u;
    delete it.embedding;
  }
}

/** 纯点积相似度检索 */
function topK(items, qvec, k, minScore, filterFn) {
  if (!items.length || !qvec.length) return [];
  const qn = norm(qvec);
  const dim = qvec.length;
  const hits = [];

  for (const it of items) {
    if (filterFn && !filterFn(it)) continue;
    const u = it._unit;
    if (!u || u.length !== dim) continue;
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += u[i] * qvec[i];
    const score = dot / qn;
    if (score >= minScore) hits.push({ score, item: it });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, k);
}

export class VectorStore {
  constructor(options = {}) {
    this.host = options.ollamaHost || 'http://127.0.0.1:11434';
    this.model = options.model || 'bge-m3';
    this.timeoutMs = Number(options.timeoutMs) || 5000;
    this.keepAlive = options.keepAlive ?? -1; // -1: 常驻显存，响应只需 ~30ms
    this.cache = new Map(); // filePath -> { mtime, items }
  }

  /** 通过本地 Ollama 生成单条文本的向量 */
  embed(text) {
    return new Promise((resolve) => {
      let url;
      try {
        url = new URL('/api/embed', this.host);
      } catch {
        return resolve(null);
      }

      const body = JSON.stringify({
        model: this.model,
        input: [String(text || '').slice(0, 500)],
        keep_alive: this.keepAlive
      });

      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
          },
          timeout: this.timeoutMs
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return resolve(null);
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const vec = data?.embeddings?.[0] || data?.embedding;
              resolve(Array.isArray(vec) && vec.length ? vec : null);
            } catch {
              resolve(null);
            }
          });
        }
      );

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.write(body);
      req.end();
    });
  }

  /** 批量取向量：一次请求多条，避免逐条往返。失败返回与输入等长的 null 数组。 */
  embedBatch(texts) {
    const list = Array.isArray(texts) ? texts : [];
    if (!list.length) return Promise.resolve([]);
    return new Promise((resolve) => {
      let url;
      try {
        url = new URL('/api/embed', this.host);
      } catch {
        return resolve(list.map(() => null));
      }

      const body = JSON.stringify({
        model: this.model,
        input: list.map((t) => String(t || '').slice(0, 500)),
        keep_alive: this.keepAlive
      });

      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
          },
          // 批量比单条慢，给足预算
          timeout: Math.max(this.timeoutMs, 15000)
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return resolve(list.map(() => null));
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const vecs = Array.isArray(data?.embeddings) ? data.embeddings : [];
              resolve(list.map((_, i) => {
                const v = vecs[i];
                return Array.isArray(v) && v.length ? v : null;
              }));
            } catch {
              resolve(list.map(() => null));
            }
          });
        }
      );

      req.on('error', () => resolve(list.map(() => null)));
      req.on('timeout', () => {
        req.destroy();
        resolve(list.map(() => null));
      });
      req.write(body);
      req.end();
    });
  }

  /**
   * 加载 jsonl 向量文件（带缓存与预归一化）。
   *
   * 2026-11-08 改增量：原来只要文件变了就整份重读——实测 facts.jsonl 3749 条
   * 读+解析+归一化要 215ms、people.jsonl 76ms，而每写一条新记忆都会改 mtime，
   * 于是下一次检索又要重算一遍，全压在唤醒主链路上。
   * 现在只追加不重写时，只读新增的那一段（从上次最后一条完整行的字节偏移开始）。
   */
  loadItems(filePath) {
    if (!fs.existsSync(filePath)) return [];
    const sha1Buf = (b) => crypto.createHash('sha1').update(b).digest('hex');
    const readRangeSync = (fd, start, len) => {
      if (len <= 0) return Buffer.alloc(0);
      const out = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = fs.readSync(fd, out, got, len - got, start + got);
        if (n <= 0) break;
        got += n;
      }
      return got === len ? out : out.subarray(0, got);
    };
    const buildAnchorsFromBuf = (buf, consumedSize) => {
      const headLen = Math.min(512, consumedSize);
      const tailLen = Math.min(256, consumedSize);
      const tailStart = Math.max(0, consumedSize - tailLen);
      return {
        headLen,
        headHash: headLen > 0 ? sha1Buf(buf.subarray(0, headLen)) : '',
        tailStart,
        tailLen,
        tailHash: tailLen > 0 ? sha1Buf(buf.subarray(tailStart, tailStart + tailLen)) : '',
      };
    };
    try {
      const stat = fs.statSync(filePath);
      const cached = this.cache.get(filePath);
      if (
        cached
        && cached.mtime === stat.mtimeMs
        && cached.size === stat.size
        && cached.ino === stat.ino
        && cached.dev === stat.dev
      ) {
        return cached.items;
      }

      // 增量路径：仅当文件身份 (dev/ino) 一致、且文件头部与上次结尾锚点指纹均未变化时，才按字节偏移只读新增尾巴；
      // 否则（如 deleteFact 原子重写后又追加到比旧 size 更大）一律走全量重载，彻底杜绝已删旧向量幽灵复活。
      if (
        cached
        && cached.items.length
        && cached.size > 0
        && stat.size > cached.size
        && cached.ino === stat.ino
        && cached.dev === stat.dev
      ) {
        const fd = fs.openSync(filePath, 'r');
        try {
          const curHead = readRangeSync(fd, 0, cached.headLen || 0);
          const curTail = readRangeSync(fd, cached.tailStart || 0, cached.tailLen || 0);
          const prefixUnchanged = curHead.length === (cached.headLen || 0)
            && curTail.length === (cached.tailLen || 0)
            && sha1Buf(curHead) === cached.headHash
            && sha1Buf(curTail) === cached.tailHash;

          if (prefixUnchanged) {
            const delta = stat.size - cached.size;
            const sliceBuf = readRangeSync(fd, cached.size, delta);
            const lastNl = sliceBuf.lastIndexOf(0x0a);
            if (lastNl >= 0) {
              const added = [];
              for (const line of sliceBuf.subarray(0, lastNl).toString('utf8').split('\n')) {
                const s = line.trim();
                if (!s) continue;
                try {
                  const obj = JSON.parse(s);
                  if (obj && Array.isArray(obj.embedding)) added.push(obj);
                } catch {}
              }
              preNormalize(added);
              const items = added.length ? cached.items.concat(added) : cached.items;
              const newSize = cached.size + lastNl + 1;
              const newTailLen = Math.min(256, newSize);
              const newTailStart = Math.max(0, newSize - newTailLen);
              const newTailBuf = readRangeSync(fd, newTailStart, newTailLen);
              this.cache.set(filePath, {
                mtime: stat.mtimeMs,
                size: newSize,
                ino: stat.ino,
                dev: stat.dev,
                headLen: cached.headLen,
                headHash: cached.headHash,
                tailStart: newTailStart,
                tailLen: newTailBuf.length,
                tailHash: sha1Buf(newTailBuf),
                items,
              });
              return items;
            }
            // 没有完整的追加行（写了一半）：先用旧数据，下次再看
            return cached.items;
          }
        } finally {
          fs.closeSync(fd);
        }
      }

      // 全量路径：首次加载，或文件被原子替换/重写/变短/锚点不一致
      const buf = fs.readFileSync(filePath);
      const items = [];
      for (const line of buf.toString('utf8').split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const obj = JSON.parse(s);
          if (obj && Array.isArray(obj.embedding)) items.push(obj);
        } catch {}
      }
      preNormalize(items);
      // 只把"最后一条完整行"的结尾记为下次的起点，避免半行被当成已消费
      const lastNl = buf.lastIndexOf(0x0a);
      const consumedSize = lastNl >= 0 ? lastNl + 1 : 0;
      const anchors = buildAnchorsFromBuf(buf, consumedSize);
      this.cache.set(filePath, {
        mtime: stat.mtimeMs,
        size: consumedSize,
        ino: stat.ino,
        dev: stat.dev,
        ...anchors,
        items,
      });
      return items;
    } catch {
      return [];
    }
  }

  /**
   * 检索群事实。
   *
   * 2026-10-26 起支持私聊/群聊互通：
   *   · 私聊（chatKey 以 private: 开头）且 crossSession=true 时，把**所有群聊**的事实
   *     一起纳入检索 —— 这样她在私聊里知道群里发生了什么，不会「像两个人」。
   *   · 群聊时严格按 chatKey 物理隔离，并且排除 privateOnly 标记的条目
   *     （私聊产生的内容绝不在群里被复述）。
   */
  async searchFacts(filePath, chatKey, query, { k = 3, minScore = 0.55, crossSession = true, excludeGroups = [], now = Date.now() } = {}) {
    if (!chatKey || !query) return [];
    const items = this.loadItems(filePath);
    if (!items.length) return [];

    const qvec = await this.embed(query);
    if (!qvec) return [];

    const isPrivate = String(chatKey).startsWith('private:');
    const isGameCtx = String(chatKey).startsWith('game:');
    const allowGroupRecall = crossSession && isPrivate;
    // 彻底屏蔽的群：向量轨同样一个都不返回
    const blockedKeys = new Set(
      (Array.isArray(excludeGroups) ? excludeGroups : [])
        .map((g) => `group:${String(g).trim()}`)
    );

    const fetchK = Math.max(k * 4, k);
    const hits = topK(items, qvec, fetchK, minScore, (it) => {
      const itemKey = String(it.chat_key || it.chatKey || '');
      if (blockedKeys.has(itemKey)) return false;
      if (!isGameCtx && itemKey.startsWith('game:')) return false;
      // 私密闸门：群聊语境下，任何标记 privateOnly 的条目一律不可见
      if (!isPrivate && Number(it.privateOnly) === 1) return false;
      // '*' 是全局记忆（知识库资料夹走这里）；SQLite 那边本来就放行，向量轨以前漏了。
      if (itemKey === String(chatKey) || itemKey === '*') return true;
      // 私聊里额外允许召回群聊事实
      if (allowGroupRecall && itemKey.startsWith('group:')) return true;
      return false;
    });

    if (hits.length <= 1) return hits.slice(0, k);
    // 新近度柔权 + 群聊互通降权（0.78）：私聊 84% 存量在群里，且无时间衰减时陈年闲聊易盖过近期生活
    return hits
      .map((h) => {
        const itemKey = String(h.item?.chat_key || h.item?.chatKey || '');
        const createdMs = Date.parse(h.item?.created_at || h.item?.createdAt || '') || Number(h.item?.created_at || h.item?.createdAt || 0);
        const ageDays = Number.isFinite(createdMs) && createdMs > 0 ? Math.max(0, (now - createdMs) / 86400_000) : 0;
        const recencyWeight = 0.65 + 0.35 * Math.exp(-ageDays / 14);
        const groupWeight = (allowGroupRecall && itemKey.startsWith('group:')) ? 0.78 : 1.0;
        return { ...h, _rank: h.score * groupWeight * recencyWeight };
      })
      .sort((a, b) => b._rank - a._rank)
      .slice(0, k)
      .map(({ _rank, ...rest }) => rest);
  }

  /**
   * 用现成的查询向量检索（2026-11-10，写入前去重用）。
   * 和 searchFacts 的区别：不再把文本 embed 一次 —— 调用方刚生成过这条记忆的向量，
   * 直接拿来比，省一次 Ollama 往返。
   */
  searchByVector(filePath, qvec, { k = 1, minScore = 0.9, filterFn } = {}) {
    if (!Array.isArray(qvec) || !qvec.length) return [];
    const items = this.loadItems(filePath);
    if (!items.length) return [];
    return topK(items, qvec, k, minScore, filterFn);
  }

  /** 检索人物档案（跨群全局匹配指定 user_id） */
  async searchPerson(filePath, userId, query, { k = 2, minScore = 0.50, isPrivate = true } = {}) {
    if (!userId) return [];
    const items = this.loadItems(filePath);
    if (!items.length) return [];

    // 私密闸门：群聊语境下排除 privateOnly 的画像条目
    const visible = isPrivate ? items : items.filter((it) => Number(it.privateOnly) !== 1);

    // 如果没有给出 query，直接提取该人最新的 k 条属性画像
    if (!query) {
      const matched = visible.filter((it) => String(it.user_id || it.userId || '') === String(userId));
      return matched.slice(-k).map((item) => ({ score: 1.0, item }));
    }

    const qvec = await this.embed(query);
    if (!qvec) {
      const matched = visible.filter((it) => String(it.user_id || it.userId || '') === String(userId));
      return matched.slice(-k).map((item) => ({ score: 1.0, item }));
    }

    return topK(visible, qvec, k, minScore, (it) => {
      return String(it.user_id || it.userId || '') === String(userId);
    });
  }

  /** 一键踢出模型，立即释放显存 */
  unload(model = this.model) {
    return new Promise((resolve) => {
      try {
        const url = new URL('/api/generate', this.host);
        const body = JSON.stringify({ model, keep_alive: 0, prompt: '' });
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port || 80,
            path: url.pathname,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            timeout: 5000
          },
          (res) => { res.resume(); resolve(res.statusCode === 200); }
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.write(body);
        req.end();
      } catch {
        resolve(false);
      }
    });
  }

  /** 预加载并常驻显存 */
  preload(model = this.model) {
    return new Promise((resolve) => {
      try {
        const url = new URL('/api/embed', this.host);
        const body = JSON.stringify({ model, input: [' '], keep_alive: this.keepAlive });
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port || 80,
            path: url.pathname,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            timeout: 10000
          },
          (res) => { res.resume(); resolve(res.statusCode === 200); }
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.write(body);
        req.end();
      } catch {
        resolve(false);
      }
    });
  }

  /** 查询当前加载在显存中的模型与 VRAM 占用情况 */
  getVramStatus() {
    return new Promise((resolve) => {
      try {
        const url = new URL('/api/ps', this.host);
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port || 80,
            path: url.pathname,
            method: 'GET',
            timeout: 3000
          },
          (res) => {
            if (res.statusCode !== 200) { res.resume(); return resolve({ running: false, models: [] }); }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              try {
                const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const models = data?.models || [];
                const bge = models.find(m => m.name?.startsWith(this.model) || m.model?.startsWith(this.model));
                const vramBytes = bge ? (bge.size_vram || bge.size || 0) : 0;
                resolve({
                  running: true,
                  loaded: !!bge,
                  vramBytes,
                  vramGb: Number((vramBytes / 1e9).toFixed(2)),
                  models
                });
              } catch {
                resolve({ running: false, models: [] });
              }
            });
          }
        );
        req.on('error', () => resolve({ running: false, models: [] }));
        req.on('timeout', () => { req.destroy(); resolve({ running: false, models: [] }); });
        req.end();
      } catch {
        resolve({ running: false, models: [] });
      }
    });
  }
}

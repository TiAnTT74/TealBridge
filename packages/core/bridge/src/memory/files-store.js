// src/memory/files-store.js
// 本地记忆文件安全持久化存储管理器 (原子写入 + 群事实/人物档案分流)

import fs from 'node:fs';
import path from 'node:path';

export class MemoryFilesStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.factsFile = path.join(dataDir, 'facts.jsonl');
    this.peopleFile = path.join(dataDir, 'people.jsonl');
    this.progressFile = path.join(dataDir, 'extract-progress.json');
    this.ensureDir();
  }

  ensureDir() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch {}
  }

  /** 原子化将对象追加写入 JSONL 文件 */
  append(filePath, record) {
    try {
      this.ensureDir();
      const line = JSON.stringify(record) + '\n';
      fs.appendFileSync(filePath, line, 'utf8');
      return true;
    } catch (e) {
      console.error(`[MemoryStore] 追加写入失败 ${filePath}:`, e);
      return false;
    }
  }

  /** 原子安全替换整写文件 (写入 tmp 再 rename) */
  atomicWriteJson(filePath, data) {
    const tmp = `${filePath}.tmp.${Date.now()}`;
    try {
      this.ensureDir();
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
      return true;
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      console.error(`[MemoryStore] 原子写入失败 ${filePath}:`, e);
      return false;
    }
  }

  appendFact({ chatKey, text, evidence = '', embedding = [], privateOnly, createdAt }) {
    const key = String(chatKey);
    return this.append(this.factsFile, {
      chat_key: key,
      text: String(text).trim(),
      evidence: String(evidence).trim(),
      embedding: Array.isArray(embedding) ? embedding : [],
      // 私密标记：私聊产生的记忆不可在群里被召回。向量检索按这个字段过滤。
      privateOnly: privateOnly !== undefined ? (privateOnly ? 1 : 0) : (key.startsWith('private:') ? 1 : 0),
      // createdAt 允许调用方传逻辑时间（基准回放用）；不传时保持原来的真实写入时间。
      created_at: Number(createdAt) > 0 ? new Date(Number(createdAt)).toISOString() : new Date().toISOString()
    });
  }

  appendPersonFact({ userId, name = '', text, evidence = '', embedding = [], privateOnly = 0, createdAt }) {
    return this.append(this.peopleFile, {
      user_id: String(userId),
      name: String(name),
      text: String(text).trim(),
      evidence: String(evidence).trim(),
      embedding: Array.isArray(embedding) ? embedding : [],
      privateOnly: privateOnly ? 1 : 0,
      created_at: Number(createdAt) > 0 ? new Date(Number(createdAt)).toISOString() : new Date().toISOString()
    });
  }

  /** 读取历史容量统计 */
  getStats() {
    let factsCount = 0;
    let peopleCount = 0;
    try {
      if (fs.existsSync(this.factsFile)) {
        factsCount = fs.readFileSync(this.factsFile, 'utf8').split('\n').filter(Boolean).length;
      }
      if (fs.existsSync(this.peopleFile)) {
        peopleCount = fs.readFileSync(this.peopleFile, 'utf8').split('\n').filter(Boolean).length;
      }
    } catch {}
    return { factsCount, peopleCount };
  }

  readAll(filePath) {
    try {
      if (!fs.existsSync(filePath)) return [];
      return fs.readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l, idx) => {
          try {
            const obj = JSON.parse(l);
            obj._idx = idx;
            return obj;
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  listFacts({ limit = 100, query = '' } = {}) {
    let rows = this.readAll(this.factsFile);
    if (query) {
      const q = String(query).toLowerCase();
      rows = rows.filter((r) => (r.text && r.text.toLowerCase().includes(q)) || (r.chat_key && r.chat_key.includes(q)));
    }
    return rows.slice(-limit).reverse();
  }

  deleteFact(index) {
    const rows = this.readAll(this.factsFile);
    const targetIdx = Number(index);
    const remaining = rows.filter((r) => r._idx !== targetIdx);
    if (remaining.length === rows.length) return false;
    const lines = remaining.map((r) => {
      const copy = { ...r };
      delete copy._idx;
      delete copy._unit;
      return JSON.stringify(copy);
    });
    fs.writeFileSync(this.factsFile, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
    return true;
  }

  listPeople({ limit = 100, query = '' } = {}) {
    let rows = this.readAll(this.peopleFile);
    if (query) {
      const q = String(query).toLowerCase();
      rows = rows.filter((r) => (r.text && r.text.toLowerCase().includes(q)) || (r.name && r.name.toLowerCase().includes(q)) || (r.user_id && r.user_id.includes(q)));
    }
    return rows.slice(-limit).reverse();
  }
}

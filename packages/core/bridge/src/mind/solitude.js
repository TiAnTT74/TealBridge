// src/mind/solitude.js
// A1 · 安静期三件套：
//   1. MonologueEngine（白天清醒独处自由独白，不自动发群，仅沉淀内心连续感）
//   2. BookmarksEngine（跨零点意识书签：最多 3 张未核销、72h TTL，晨间/唤醒首轮轻提醒）
//   3. SolitudeNotebook（免汇报秘密本：物理隔离 `data/solitude-notebook.jsonl`，仅私聊/独处可读可写）
//      + stripPrivateSegments()：在群聊提示词、公开日志或外发前物理剥离 `【私密记事】...【/私密记事】` 与 `[secret]...[/secret]`。

import fs from 'node:fs';
import path from 'node:path';

function readJsonlSafe(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeJsonlSafe(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
}

/** 从任意文本中物理剥离秘密片段，确保绝不进群聊/公开日志/控制台摘要。 */
export function stripPrivateSegments(text) {
  return String(text ?? '')
    .replace(/【私密记事】[\s\S]*?【\/私密记事】/g, '')
    .replace(/\[secret\][\s\S]*?\[\/secret\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class MonologueEngine {
  constructor({ dataDir, cooldownMs = 2 * 3600 * 1000, maxRows = 120 } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'monologues.jsonl');
    this.cooldownMs = Math.max(60 * 1000, Number(cooldownMs) || 2 * 3600 * 1000);
    this.maxRows = maxRows;
  }

  list(limit = 20) {
    return readJsonlSafe(this.file).slice(-Math.max(1, limit));
  }

  record({ text, mood = '', chatKey = '', now = Date.now(), force = false } = {}) {
    const clean = stripPrivateSegments(String(text || '').trim()).slice(0, 400);
    if (!clean || clean.length < 4) return { ok: false, error: 'too_short' };
    const rows = readJsonlSafe(this.file);
    const last = rows[rows.length - 1];
    if (!force && last && (now - Number(last.at || 0)) < this.cooldownMs) {
      return { ok: false, error: 'cooldown' };
    }
    const row = {
      id: `mono_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      at: now,
      mood: String(mood || '').slice(0, 40),
      chatKey: String(chatKey || ''),
      text: clean,
    };
    rows.push(row);
    writeJsonlSafe(this.file, rows.slice(-this.maxRows));
    return { ok: true, row };
  }

  renderRecent({ now = Date.now(), maxAgeMs = 12 * 3600 * 1000 } = {}) {
    const rows = readJsonlSafe(this.file).filter((r) => (now - Number(r.at || 0)) <= maxAgeMs);
    if (!rows.length) return '';
    const last = rows[rows.length - 1];
    const hAgo = Math.max(1, Math.round((now - Number(last.at)) / 3600000));
    return `【刚才安静待着时的独白】（约 ${hAgo} 小时前）：${last.text.slice(0, 120)}`;
  }
}

export class BookmarksEngine {
  constructor({ dataDir, maxActive = 3, ttlMs = 72 * 3600 * 1000 } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'bookmarks.jsonl');
    this.maxActive = Math.max(1, Number(maxActive) || 3);
    this.ttlMs = Math.max(3600 * 1000, Number(ttlMs) || 72 * 3600 * 1000);
  }

  list({ includeSettled = false, now = Date.now() } = {}) {
    const rows = readJsonlSafe(this.file);
    let dirty = false;
    for (const r of rows) {
      if (r.status === 'active' && (now - Number(r.at || 0)) > this.ttlMs) {
        r.status = 'expired';
        dirty = true;
      }
    }
    if (dirty) writeJsonlSafe(this.file, rows.slice(-120));
    return includeSettled ? rows : rows.filter((r) => r.status === 'active');
  }

  leave({ text, note = '', chatKey = '', now = Date.now() } = {}) {
    const clean = stripPrivateSegments(String(text || '').trim()).slice(0, 160);
    if (!clean) return { ok: false, error: 'empty' };
    const rows = this.list({ includeSettled: true, now });
    const active = rows.filter((r) => r.status === 'active');
    if (active.some((r) => r.text === clean)) {
      return { ok: false, error: 'duplicate' };
    }
    // 最多保留 maxActive 张：超出时自动把最早那张退场，保证书签轻盈
    if (active.length >= this.maxActive) {
      const oldest = active[0];
      oldest.status = 'evicted';
      oldest.settledAt = now;
    }
    const row = {
      id: `bm_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      at: now,
      chatKey: String(chatKey || ''),
      privateOnly: String(chatKey || '').startsWith('private:') ? 1 : 0,
      text: clean,
      note: String(note || '').trim().slice(0, 120),
      status: 'active',
    };
    rows.push(row);
    writeJsonlSafe(this.file, rows.slice(-120));
    return { ok: true, row };
  }

  settle(idOrText, { now = Date.now() } = {}) {
    const key = String(idOrText || '').trim();
    if (!key) return { ok: false, error: 'empty' };
    const rows = this.list({ includeSettled: true, now });
    const hit = rows.find((r) => r.status === 'active' && (r.id === key || r.text === key));
    if (!hit) return { ok: false, error: 'not_found' };
    hit.status = 'settled';
    hit.settledAt = now;
    writeJsonlSafe(this.file, rows.slice(-120));
    return { ok: true, row: hit };
  }

  /** 按私密作用域返回可见书签提示（群聊绝不注入 privateOnly=1 的书签）。 */
  renderPromptBlock({ chatKey = '', now = Date.now() } = {}) {
    const isPrivate = String(chatKey || '').startsWith('private:');
    const active = this.list({ now }).filter((r) => isPrivate || Number(r.privateOnly) !== 1);
    if (!active.length) return '';
    const lines = active.map((r) => {
      const hours = Math.max(1, Math.round((now - Number(r.at)) / 3600000));
      return `· [${r.id}]（${hours}h前）${r.text}${r.note ? ` —— ${r.note}` : ''}`;
    });
    return `【跨夜意识书签】（最多 ${this.maxActive} 张，聊到或翻篇时可调 qq_bookmark_settle 收起）\n${lines.join('\n')}`;
  }
}

export class SolitudeNotebook {
  constructor({ dataDir, maxEntries = 200 } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'solitude-notebook.jsonl');
    this.maxEntries = maxEntries;
  }

  write({ text, tag = '', now = Date.now() } = {}) {
    const body = String(text || '').trim().slice(0, 500);
    if (!body) return { ok: false, error: 'empty' };
    const rows = readJsonlSafe(this.file);
    const row = {
      id: `sec_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      at: now,
      tag: String(tag || '').trim().slice(0, 24),
      text: body,
    };
    rows.push(row);
    writeJsonlSafe(this.file, rows.slice(-this.maxEntries));
    return { ok: true, id: row.id, at: row.at };
  }

  /** 物理隔离读取：仅允许在私聊 / 独处上下文调用；传入 group:* 直接拒绝返回空。 */
  read({ chatKey = '', limit = 12 } = {}) {
    const k = String(chatKey || '');
    if (k.startsWith('group:')) return [];
    return readJsonlSafe(this.file).slice(-Math.max(1, Math.min(30, Number(limit) || 12)));
  }

  renderPrivateBlock({ chatKey = '', limit = 4 } = {}) {
    if (!String(chatKey || '').startsWith('private:')) return '';
    const rows = this.read({ chatKey, limit });
    if (!rows.length) return '';
    const lines = rows.map((r) => `· ${r.tag ? `[${r.tag}] ` : ''}${r.text.slice(0, 100)}`);
    return `【我的秘密本】（仅私密独处可见，严禁在群聊提及）\n${lines.join('\n')}`;
  }
}

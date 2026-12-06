// src/memory/seen.js
// A7 · 看过的视频 / 网页「余温 + 记忆沉淀」模块：
//   - 对齐 `herframe/src/memory/seen.mjs`：保留最近看过的链接/视频余温（默认 30 分钟渐隐）
//   - 同步以 kind='seen' 记入长期记忆（尊重 privateOnly，不把私聊看的链接泄入群聊）

import fs from 'node:fs';
import path from 'node:path';

const MAX_RECORDS = 120;
const DEFAULT_AFTERGLOW_MS = 30 * 60 * 1000;

export class SeenMemoryStore {
  constructor({ dataDir, memory = null, log = () => {} } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'seen.jsonl');
    this.memory = memory;
    this.log = log;
  }

  readAll() {
    try {
      if (!fs.existsSync(this.file)) return [];
      return fs.readFileSync(this.file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async record({ chatKey, url = '', title = '', summary = '', kind = 'link', now = Date.now(), persistLongTerm = true } = {}) {
    const cleanTitle = String(title || '').trim().slice(0, 120);
    const cleanSummary = String(summary || '').trim().slice(0, 260);
    const cleanUrl = String(url || '').trim().slice(0, 300);
    if (!cleanTitle && !cleanSummary) return { ok: false, error: 'empty' };

    const key = String(chatKey || '*');
    const privateOnly = key.startsWith('private:') ? 1 : 0;
    const entry = {
      at: Number(now) || Date.now(),
      chatKey: key,
      kind: String(kind || 'link'),
      url: cleanUrl,
      title: cleanTitle,
      summary: cleanSummary,
      privateOnly,
    };

    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const prev = this.readAll();
      const deduped = prev.filter((x) => !(x.chatKey === key && x.url && x.url === cleanUrl && (entry.at - x.at) < 3600 * 1000));
      deduped.push(entry);
      const trimmed = deduped.slice(-MAX_RECORDS);
      fs.writeFileSync(this.file, trimmed.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    } catch (e) {
      this.log(`[seen] 写入失败: ${e?.message ?? e}`);
    }

    if (persistLongTerm && this.memory && typeof this.memory.addMemories === 'function') {
      const memText = cleanTitle && cleanSummary
        ? `看过的${kind === 'video' ? '视频' : '内容'}《${cleanTitle}》：${cleanSummary}`
        : `看过${kind === 'video' ? '视频' : '页面'}：${cleanTitle || cleanSummary}`;
      try {
        await this.memory.addMemories([{
          key,
          kind: 'seen',
          text: memText.slice(0, 260),
          quote: cleanSummary.slice(0, 120),
          source: 'seen',
          importance: 2,
          privateOnly,
          createdAt: entry.at,
        }]);
      } catch (e) {
        this.log(`[seen] 长期记忆沉淀失败: ${e?.message ?? e}`);
      }
    }
    return { ok: true, entry };
  }

  /** 渲染仍处于余温期的内容提示，私聊可见本私聊+公开，群聊严格屏蔽 privateOnly=1。 */
  renderAfterglow({ chatKey, now = Date.now(), ttlMs = DEFAULT_AFTERGLOW_MS, limit = 2 } = {}) {
    const isPrivate = String(chatKey || '').startsWith('private:');
    const rows = this.readAll().filter((x) => {
      if (!x || (now - Number(x.at || 0)) > ttlMs || Number(x.at || 0) > now) return false;
      if (!isPrivate && Number(x.privateOnly) === 1) return false;
      if (!isPrivate && x.chatKey !== String(chatKey)) return false;
      return true;
    });
    if (!rows.length) return '';
    const latest = rows.slice(-limit).reverse().map((x) => {
      const minAgo = Math.max(1, Math.round((now - Number(x.at)) / 60000));
      const head = x.title ? `《${x.title}》` : (x.url || '一条内容');
      return `· ${minAgo}分钟前看过 ${head}${x.summary ? `：${x.summary.slice(0, 90)}` : ''}`;
    });
    return `【刚才看过的余温】（聊到时自然接一句就行，不硬背）\n${latest.join('\n')}`;
  }
}

// src/mind/slang-know.js
// A5 · 生词 / 黑话隐式默查引擎（填补 Hakimi `know-cache.jsonl` 历史空缺）：
//   收到群聊/对话时提取潜在生词 →
//   1. 先零成本扫近 N 条本群消息，看群友自己是否已经解释过（如「XX就是YY」「XX指的是YY」）
//   2. 再查 data/know-cache.jsonl 本地缓存 + 已有 memewiki（不联网兜底）
//   3. 命中后输出轻量 `【黑话随查】` 提示，不占模型工具调用轮次；可记录新词到缓存。

import fs from 'node:fs';
import path from 'node:path';

const ASK_SLANG_RE = /(?:什么是|啥是|啥意思|什么意思|不懂)\s*([A-Za-z0-9]{2,12}|[\u4e00-\u9fff]{2,10})(?:[啊呀呢嘛吧吗]|$|\s)|([A-Za-z0-9]{2,12}|[\u4e00-\u9fff]{2,10})(?:是什么梗|啥意思|什么意思)/;
const EXPLAIN_PATTERNS = [
  /([A-Za-z0-9]{2,12}|[\u4e00-\u9fff]{2,10})\s*(?:其实就是|就是|指的是|意思是|简称是)\s*([^。！？\n]{3,60})/,
  /([^。！？\n]{4,50})\s*(?:简称为|缩写成|简称)\s*([A-Za-z0-9]{2,12}|[\u4e00-\u9fff]{2,10})/,
];

export class SlangKnowEngine {
  constructor({ dataDir, memewiki = null, maxCache = 500, cacheTtlMs = 30 * 86400 * 1000 } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'know-cache.jsonl');
    this.memewiki = memewiki;
    this.maxCache = maxCache;
    this.cacheTtlMs = cacheTtlMs;
  }

  readCache(now = Date.now()) {
    try {
      if (!fs.existsSync(this.file)) return [];
      return fs.readFileSync(this.file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((x) => x && x.term && (!x.at || (now - Number(x.at)) <= this.cacheTtlMs));
    } catch {
      return [];
    }
  }

  saveCacheEntry({ term, explain, source = 'chat', now = Date.now() } = {}) {
    const cleanTerm = String(term || '').trim().slice(0, 24);
    const cleanExplain = String(explain || '').trim().slice(0, 140);
    if (cleanTerm.length < 2 || cleanExplain.length < 3) return false;
    const rows = this.readCache(now).filter((r) => r.term.toLowerCase() !== cleanTerm.toLowerCase());
    rows.push({ term: cleanTerm, explain: cleanExplain, source, at: now });
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.file, rows.slice(-this.maxCache).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return true;
  }

  /** 从消息历史免费扫描并沉淀解释句（上限 800 条），查出指定生词解释。 */
  scanLocalHistory(term, messages = [], now = Date.now()) {
    const needle = String(term || '').trim().toLowerCase();
    if (needle.length < 2 || !Array.isArray(messages)) return null;
    const slice = messages.slice(-800);
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const txt = String(slice[i]?.text || slice[i]?.content || '');
      if (!txt || !txt.toLowerCase().includes(needle)) continue;
      for (const re of EXPLAIN_PATTERNS) {
        const m = txt.match(re);
        if (!m) continue;
        const candidate = (m[1]?.toLowerCase() === needle) ? m[2] : (m[2]?.toLowerCase() === needle ? m[1] : null);
        if (candidate && candidate.trim().length >= 3) {
          this.saveCacheEntry({ term, explain: candidate.trim(), source: 'history', now });
          return candidate.trim();
        }
      }
    }
    return null;
  }

  /** 对触发文本进行隐式默查：聊天历史 -> 本地缓存 -> 可选 memewiki（不占工具轮）。 */
  lookupHint(triggerText, recentMessages = [], now = Date.now()) {
    const raw = String(triggerText || '').trim();
    if (!raw) return '';
    const candidates = new Set();
    const ask = raw.match(ASK_SLANG_RE);
    if (ask) {
      const term = (ask[1] || ask[2] || '').trim();
      if (term.length >= 2) candidates.add(term);
    }
    // 兼收英文/数字混拼缩写（如 yysy/nsdd/xswl/233 等 2~10 字符词）
    for (const token of raw.match(/\b[a-zA-Z]{2,8}\b/g) || []) {
      candidates.add(token);
    }
    if (!candidates.size) return '';

    const cache = this.readCache(now);
    const hits = [];
    for (const term of candidates) {
      const cached = cache.find((c) => c.term.toLowerCase() === term.toLowerCase());
      if (cached) {
        hits.push(`·「${term}」：${cached.explain}`);
        continue;
      }
      const fromHist = this.scanLocalHistory(term, recentMessages, now);
      if (fromHist) {
        hits.push(`·「${term}」：${fromHist}（群聊自解释）`);
        continue;
      }
      if (this.memewiki && typeof this.memewiki.searchText === 'function') {
        try {
          const found = this.memewiki.searchText(term);
          if (found?.definition) {
            this.saveCacheEntry({ term, explain: String(found.definition).slice(0, 120), source: 'memewiki', now });
            hits.push(`·「${term}」：${String(found.definition).slice(0, 120)}`);
          }
        } catch {}
      }
      if (hits.length >= 2) break;
    }
    if (!hits.length) return '';
    return `【黑话默查】（已帮你悄悄扫过近聊与缓存，聊到时心中有数）\n${hits.join('\n')}`;
  }
}

// 影子对照：现有召回照常跑，旁边静默跑一遍分层召回，只记账不改提示词。
//
// 开关：存在 state/layered-shadow.on 才启用（删掉就彻底停，不用改代码）。
// 账本：data/memory-shadow.jsonl，一行一次唤醒。
import fs from 'node:fs';
import path from 'node:path';
import { rebuild, contextOf, BOT_ID, OWNER_ID } from './adapt.js';
import { LayeredMemoryStore } from './layered-memory.js';

const DAY = 86400000;

export function createLayeredShadow({ root, log = () => {} }) {
  const dbFile = path.join(root, 'state', 'memory.db');
  const outDir = path.join(root, 'data', 'layered-memory');
  const flagFile = path.join(root, 'state', 'layered-shadow.on');
  const ledger = path.join(root, 'data', 'memory-shadow.jsonl');

  let store = null;
  let dbMtime = 0;
  let builtAt = 0;
  let busy = false;
  const stats = { runs: 0, skipped: 0, oldChars: 0, newChars: 0, oldHits: 0, newHits: 0, overlap: 0 };

  /** 后台预建：把 0.8 秒的建索引成本挪出唤醒路径。 */
  let preTimer = null;
  function startPrebuild() {
    if (preTimer) return;
    const tick = () => { try { if (enabled() || isPrimary()) ensure(); } catch { /* 失败下次再来 */ } };
    setTimeout(tick, 8000).unref?.();
    // 60 秒刷一次：刚写进来的记忆要尽快进卡片索引。
    // 原来 5 分钟，实测开主召回后有三分之一的唤醒因为"索引里还没有这条"回落旧路径。
    preTimer = setInterval(tick, 60 * 1000);
    preTimer.unref?.();
  }

  function enabled() {
    try { return fs.existsSync(flagFile); } catch { return false; }
  }

  /** 库没变就直接用内存里的索引；变了（新记忆写进来）才重建。 */
  function ensure() {
    // 库还没建（首次启动 / 被移走）时不要抛：给一个空 store，调用方拿不到东西自然回落。
    if (!fs.existsSync(dbFile)) {
      if (!store) {
        store = new LayeredMemoryStore(outDir);
        // 绑定必须建上，否则所有查询都会被 #binding 拒掉
        try { store.reconcile([], { botId: BOT_ID, ownerId: OWNER_ID }); } catch { /* 绑不上就保持空 */ }
      }
      return store;
    }
    const mtime = fs.statSync(dbFile).mtimeMs;
    if (store && mtime === dbMtime) return store;
    const built = rebuild({ dbFile, outDir });
    store = built.store;
    dbMtime = mtime;
    builtAt = Date.now();
    log(`[layered] 索引重建：${built.summary.total} 张卡 / ${built.ms}ms`);
    return store;
  }

  function line(text, max = 14) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  /** 老的召回块长这样：「- 正文\n」。也兼容「· 正文」「1. 正文」，都没有就退回数非空行。 */
  function countOldHits(oldText) {
    const lines = String(oldText || '').split('\n').map((row) => row.trim()).filter(Boolean);
    const bullet = lines.filter((row) => /^[-·•*]\s/.test(row) || /^\d+[.、]\s?/.test(row));
    return bullet.length || lines.filter((row) => !/^【.*】$/.test(row)).length;
  }

  function record({ chatKey, query, oldText = '' }) {
    if (!enabled()) { stats.skipped += 1; return null; }
    if (busy) return null;
    busy = true;
    const started = Date.now();
    try {
      const active = ensure();
      const ctx = contextOf(chatKey);
      const { cards } = active.search(String(query || ''), ctx, { limit: 8, includeCold: false });
      const newText = cards.map((card) => `- ${card.summary}`).join('\n');
      const oldLines = String(oldText || '').split('\n').filter((row) => row.trim());
      const overlap = cards.filter((card) => oldLines.some((row) => row.includes(line(card.summary, 10)))).length;
      const row = {
        at: new Date().toISOString(),
        chat: String(chatKey || ''),
        q: String(query || '').slice(0, 60),
        oldChars: String(oldText || '').length,
        newChars: newText.length,
        oldHits: countOldHits(oldText),
        newHits: cards.length,
        overlap,
        statuses: cards.map((card) => card.proposed_status),
        sample: cards.slice(0, 3).map((card) => line(card.summary, 40)),
        ms: Date.now() - started
      };
      fs.mkdirSync(path.dirname(ledger), { recursive: true });
      fs.appendFileSync(ledger, `${JSON.stringify(row)}\n`, 'utf8');
      stats.runs += 1;
      stats.oldChars += row.oldChars;
      stats.newChars += row.newChars;
      stats.oldHits += row.oldHits;
      stats.newHits += row.newHits;
      stats.overlap += overlap;
      return row;
    } catch (error) {
      stats.skipped += 1;
      log(`[layered] 影子对照失败：${error?.message ?? error}`);
      return null;
    } finally {
      busy = false;
    }
  }

  function status() {
    let cards = 0;
    try { cards = store ? store.summary().total : 0; } catch { cards = 0; }
    return { enabled: enabled(), builtAt, cards, ...stats };
  }

  /** 给控制台的星网视图用：直接读索引文件，不建 store（只读、无副作用）。 */  function viewCards({ limit = 3000 } = {}) {
    const file = path.join(outDir, 'memory-index.json');
    if (!fs.existsSync(file)) return [];
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = Date.now();
    return (index.cards || [])
      .slice()
      .sort((a, b) => (b.event_at || b.recorded_at || 0) - (a.event_at || a.recorded_at || 0))
      .slice(0, limit)
      .map((card) => {
      const base = card.last_confirmed_at ?? card.event_at ?? card.recorded_at;
      const days = base == null ? null : Math.max(0, (now - base) / DAY);
      const retention = days == null ? null : 2 ** (-days / card.stability_days);
      return {
        id: card.id,
        text: card.summary,
        pinned: !!card.protected,
        createdAt: card.event_at || card.recorded_at || null,
        tags: [card.scope, card.type, ...(card.entity_ids || [])].filter(Boolean),
        scope: card.scope,
        retention,
        status: card.protected ? 'protected' : retention == null ? 'unknown' : retention >= 0.5 ? 'hot' : retention >= 0.125 ? 'warm' : 'cold'
      };
    });
  }

  /** 主召回开关：存在 state/layered-primary.on 时，记忆块改由卡片渲染。 */
  function isPrimary() {
    try { return fs.existsSync(path.join(root, 'state', 'layered-primary.on')); } catch { return false; }
  }

  function ageTag(at) {
    const ms = Number(at);
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const days = Math.floor((Date.now() - ms) / DAY);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 30) return `${days}天前`;
    const d = new Date(ms);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  /**
   * 卡片版召回块。
   * sourceIds 给了就按它排（配合哈基米自己的向量/关键词召回，卡片只负责"摘要 + 预算"）；
   * 没给才退回纯字面检索。
   */
  function renderPrimary({ chatKey, query = '', limit = 8, maxChars = 1200, sourceIds = null } = {}) {
    const active = ensure();
    const result = active.search(String(query || ''), contextOf(chatKey), { limit: Math.max(limit, 20), includeCold: false });
    let cards = result.cards;
    if (Array.isArray(sourceIds) && sourceIds.length) {
      // 只留下"旧召回也选中"的卡片，并按它的顺序排；卡片层负责压成摘要
      const order = new Map(sourceIds.map((id, index) => [String(id), index]));
      const picked = cards
        .filter((card) => order.has(String(card.detail_ref?.source_id || '')))
        .sort((a, b) => order.get(String(a.detail_ref.source_id)) - order.get(String(b.detail_ref.source_id)));
      // 一条都对不上就交还旧路径——宁可多花字，也不要拿"看起来像"的卡片糊上去
      if (!picked.length) return '';
      cards = picked;
    } else {
      // 原句整体命中的排前面：n-gram 打分只看片段，容易被"今天"这种词带偏
      const exact = String(query || '').trim();
      if (exact.length >= 2) {
        cards.sort((a, b) => Number(String(b.summary).includes(exact)) - Number(String(a.summary).includes(exact)));
      }
    }
    if (!cards.length) return '';
    const lines = [];
    let used = 0;
    for (const card of cards) {
      const line = `- （${ageTag(card.event_at)}）${String(card.summary).replace(/\s+/g, ' ').trim()}`;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length;
    }
    return lines.length ? `【想起来的旧事（分层记忆）】\n${lines.join('\n')}\n\n` : '';
  }

  /** 控制台改一条卡片：置顶 / 状态 / 纠错。 */
  function patchCard(id, patch) {
    return ensure().managePatch(String(id), contextOf('owner-private'), patch);
  }

  /** 控制台「影子对照」面板：统计 + 最近若干行账本。 */
  function shadowReport({ limit = 20 } = {}) {
    const rows = [];
    try {
      const text = fs.readFileSync(ledger, 'utf8').trim();
      if (text) {
        for (const line of text.split('\n').slice(-integer(limit, 20, 200))) {
          try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
        }
      }
    } catch { /* 账本还没生成 */ }
    const avg = (a, b) => (b ? Math.round(a / b) : 0);
    return {
      enabled: enabled(), primary: isPrimary(), builtAt, cards: store ? store.summary().total : 0,
      runs: stats.runs, averageOldChars: avg(stats.oldChars, stats.runs), averageNewChars: avg(stats.newChars, stats.runs),
      averageOldHits: (stats.oldHits / Math.max(1, stats.runs)).toFixed(1),
      averageNewHits: (stats.newHits / Math.max(1, stats.runs)).toFixed(1),
      rows
    };
  }

  function integer(value, fallback, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : fallback;
  }

  /** 读一条卡片的全文（星网里点开用）。 */
  function readCard(id, { offset = 0, limit = 4000 } = {}) {
    return ensure().manageRead(String(id), contextOf('owner-private'), { offset, limit });
  }

  startPrebuild();

  return { record, status, ensure, viewCards, renderPrimary, patchCard, isPrimary, shadowReport, readCard };
}

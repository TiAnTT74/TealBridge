// 分层记忆自检：建索引 → 打印分层统计 → 跑几条真实检索 → 影子分布。
// 用法：node src/memory/layered/selftest.mjs
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rebuild, contextOf } from './adapt.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const dbFile = path.join(root, 'state', 'memory.db');
const outDir = path.join(root, 'data', 'layered-memory');

const built = rebuild({ dbFile, outDir });
console.log(`[build] 行=${built.rows} 卡片=${built.summary.total} 用时=${built.ms}ms`);
console.log('[build] 分层:', JSON.stringify({
  hot: built.summary.byStatus?.hot ?? 0,
  warm: built.summary.byStatus?.warm ?? 0,
  cold: built.summary.byStatus?.cold ?? 0,
  protected: built.summary.protected,
  details: built.summary.availableDetails
}));
console.log('[build] 范围:', JSON.stringify(built.summary.byScope));
console.log('[build] 类型:', JSON.stringify(built.summary.byType));
for (const name of ['memory-index.json', 'memory-overlay.json']) {
  const file = path.join(outDir, name);
  if (fs.existsSync(file)) console.log(`[size] ${name} ${(fs.statSync(file).size / 1048576).toFixed(2)}MB`);
}

const ctx = contextOf('private:0000000000');
const queries = ['主人 加班 下班', '咖啡', '腰疼', '唱歌'];
for (const query of queries) {
  const began = performance.now();
  const { cards, trace } = built.store.search(query, ctx, { limit: 5, includeCold: false });
  const ms = (performance.now() - began).toFixed(1);
  console.log(`\n[query] "${query}" 候选=${trace.permitted_candidates} 命中=${trace.matched} 用时=${ms}ms`);
  for (const card of cards) {
    const age = card.event_at ? Math.floor((Date.now() - card.event_at) / 86400000) : '?';
    console.log(`  · [${card.proposed_status}${card.protected ? '/保护' : ''}] R=${(card.retention ?? 0).toFixed(3)} ${age}天前 ` +
      `${card.summary.replace(/\s+/g, ' ').slice(0, 60)}`);
  }
}

const shadow = built.store.shadow(ctx);
console.log('\n[shadow] 只算不改:', JSON.stringify(shadow.counts));
const cold = shadow.cards.filter((c) => c.proposed_status === 'cold').slice(0, 3);
for (const card of cold) console.log(`  · 冷档 ${card.days?.toFixed(0)}天 R=${card.retention?.toFixed(4)}`);

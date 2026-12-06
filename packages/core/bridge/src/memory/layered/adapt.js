// 哈基米 ↔ 分层记忆 的适配层。
//
// 原则：**内核一行不重写**，直接 import 原版 LayeredMemoryStore；
// 这里只干三件事：
//   1. 把 state/memory.db 的行翻译成原版要的条目形状（type / pinned / event_at …）
//   2. 固定 botId / ownerId 绑定（哈基米只有一个主人）
//   3. 把哈基米的会话 key（group:x / private:x / *）翻成原版的 ctx.chatId
import { DatabaseSync } from 'node:sqlite';
import { LayeredMemoryStore } from './layered-memory.js';

export const BOT_ID = 'hakimi';
export const OWNER_ID = '0000000000';

/** 哈基米 key → 原版 ctx。'*' 没有对应概念，落成主人私聊。 */
export function contextOf(chatKey) {
  const chat = String(chatKey || '').trim();
  return { botId: BOT_ID, ownerId: OWNER_ID, chatId: chat === '*' || !chat ? 'owner-private' : chat };
}

export function readRows(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(`SELECT id, key, kind, text, importance, recallCount, createdAt, writtenAt, targetUser, privateOnly
                       FROM memories ORDER BY createdAt ASC`).all();
  } finally {
    db.close();
  }
}

// 哈基米的三个 kind → 原版认识的七个 type；稳定期跟着变（关系/知识 90 天，事件 30 天）
const TYPE_OF = { gist: 'relationship', gem: 'knowledge', event: 'event' };

/** DB 行 → 原版条目。字段名严格按 reconcile() 读的那几个。 */
export function rowsToEntries(rows) {
  const entries = [];
  for (const row of rows) {
    const text = String(row.text || '').trim();
    if (!text) continue;
    const key = String(row.key || '*');
    const privateOnly = Number(row.privateOnly) === 1;
    const type = TYPE_OF[String(row.kind || 'event')] || 'event';
    entries.push({
      id: `db:${row.id}`,
      text,
      type,
      chat_id: key,
      tags: row.targetUser ? [`user:${row.targetUser}`] : [],
      importance: Math.min(1, (Number(row.importance) || 1) / 5),
      pinned: Number(row.importance) >= 5,
      event_at: Number(row.createdAt) || null,
      recorded_at: Number(row.writtenAt || row.createdAt) || null,
      provenance: 'self-report',
      source: 'dialog',
      // 群聊产生的记忆，私聊里也应该想得起来（哈基米原有 crossSession 语义）
      cross_session: privateOnly === false && key.startsWith('group:')
    });
  }
  return entries;
}

/** 建索引（启动时跑一次，4 千多条几秒内）。 */
export function rebuild({ dbFile, outDir }) {
  const started = Date.now();
  const rows = readRows(dbFile);
  const store = new LayeredMemoryStore(outDir);
  const result = store.reconcile(rowsToEntries(rows), { botId: BOT_ID, ownerId: OWNER_ID });
  return { store, summary: result, ms: Date.now() - started, rows: rows.length };
}

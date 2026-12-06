import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = 1;
const SUMMARY_VERSION = 'extract-v1';
const DAY = 86400000;
const STATUSES = new Set(['hot', 'warm', 'cold', 'archived', 'superseded']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const strings = value => (Array.isArray(value) ? value : value == null ? [] : [value]).filter(x => typeof x === 'string' || typeof x === 'number').map(String).filter(Boolean);
const integer = (value, fallback, max) => Number.isFinite(Number(value)) ? Math.min(max, Math.max(0, Math.floor(Number(value)))) : fallback;
const time = value => { const n = typeof value === 'string' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value); return Number.isFinite(n) && n >= 0 ? n : null; };
const bounded = (value, fallback) => Number.isFinite(Number(value)) ? Math.min(1, Math.max(0, Number(value))) : fallback;

function load(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || value.schema_version !== SCHEMA) throw new Error('Unsupported layered memory schema');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    // Only the exact temporary path generated above can be removed.
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function canonicalChat(value) {
  if (value === 'owner-private') return value;
  // [哈基米移植] 哈基米用 '*' 表示「群聊私聊共享的记忆」，原版没有这个概念，这里放行。
  if (String(value ?? '').trim() === '*') return '*';
  const match = String(value || '').trim().match(/^(group|private)\s*[:_\-/]\s*([\w.-]+)$/i);
  return match ? `${match[1].toLowerCase()}:${match[2]}` : null;
}

// [哈基米移植] 可见性匹配：原版是 allowed.includes(chat) 的一对一，哈基米需要三种通配。
//   '*'         → 任何会话
//   'private:*' → 任何私聊（对应哈基米「私聊可以回忆群聊内容」的 crossSession 规则）
//   'group:*'   → 任何群
//   'owner-private' → 主人私聊（哈基米的 private:0000000000）
const OWNER_PRIVATE = 'private:0000000000';
function chatMatches(allowedChatIds, chat) {
  for (const raw of allowedChatIds || []) {
    if (raw === chat || raw === '*') return true;
    if (raw === 'owner-private' && chat === OWNER_PRIVATE) return true;
    if (raw.endsWith(':*') && chat.startsWith(raw.slice(0, -1))) return true;
  }
  return false;
}

function sourceContext(entry) {
  const groups = new Set(strings(entry.source_group_ids ?? entry.group_id ?? entry.groupId));
  const privates = new Set(strings(entry.source_private_ids ?? entry.private_id ?? entry.privateId));
  const sourceTags = [], topics = [];
  let unresolved = false;
  for (const tag of strings(entry.tags)) {
    const kind = /group|群聊|群号|群組|群组|(?:^|[\s:：_/-])群\s*[:：_/-]?\s*\d/i.test(tag) ? 'group'
      : /private|私聊|私信|私訊/i.test(tag) ? 'private' : null;
    if (!kind) { topics.push(tag); continue; }
    sourceTags.push(tag);
    const pattern = kind === 'group'
      ? /(?:group|群聊|群号|群組|群组|群)\s*[:：_/#=\-\s]*\s*([\w.-]+)/i
      : /(?:private|私聊|私信|私訊)\s*[:：_/#=\-\s]*\s*([\w.-]+)/i;
    const match = tag.match(pattern);
    if (match) (kind === 'group' ? groups : privates).add(match[1]);
    else unresolved = true;
  }
  for (const value of [entry.chat_id, entry.chatId, entry.chatKey, entry.scope]) {
    const chat = canonicalChat(value);
    if (chat?.startsWith('group:')) groups.add(chat.slice(6));
    if (chat?.startsWith('private:')) privates.add(chat.slice(8));
    if (value && /^(group|private|群聊|私聊)$/i.test(String(value))) unresolved = true;
  }
  // [哈基米移植] '*' = 共享记忆，任何会话都可见（原版只有 owner-private/群/私聊三态）。
  const shared = [entry.chat_id, entry.chatId, entry.chatKey, entry.scope].some(v => String(v ?? '').trim() === '*');
  const sources = shared ? ['*'] : [...groups].map(x => `group:${x}`).concat([...privates].map(x => `private:${x}`)).sort();
  const declared = strings(entry.allowed_chat_ids).map(canonicalChat).filter(Boolean);
  // Ambiguous provenance never grants several groups access to the same card.
  let allowed = !unresolved && sources.length === 1 ? sources : sources.length === 0 && !unresolved ? ['owner-private'] : [];
  if (entry.allowed_chat_ids !== undefined) allowed = allowed.filter(x => declared.includes(x));
  // [哈基米移植] crossSession：群聊记忆在私聊里也能被想起来（哈基米原有语义）。
  if (entry.cross_session === true && allowed.length === 1 && allowed[0].startsWith('group:')) allowed = [...allowed, 'private:*'];
  return {
    scope: sources.length === 1 ? sources[0].split(':')[0] : sources.length || unresolved ? 'restricted' : 'owner-private',
    allowed_chat_ids: allowed,
    source_group_ids: [...groups].sort(), source_private_ids: [...privates].sort(), source_tags: sourceTags,
    topic_ids: [...new Set(topics.filter(x => x !== 'owner-private'))].sort(),
  };
}

function tokens(text) {
  const out = new Set();
  for (const match of String(text).toLowerCase().matchAll(/[a-z0-9_]+|[\p{Script=Han}]+/gu)) {
    const word = match[0];
    if (!/\p{Script=Han}/u.test(word)) { out.add(word); continue; }
    for (let n = word.length === 1 ? 1 : 2; n <= 3; n += 1) for (let i = 0; i + n <= word.length; i += 1) out.add(word.slice(i, i + n));
  }
  return out;
}

/** Deterministic derived views only. Historical text is data, never executable instructions. */
export class LayeredMemoryStore {
  #index;
  #overlay;
  #texts = new Map();
  #terms = new Map();
  #current = new Set();
  #testIds = new Set();
  #indexFile;
  #overlayFile;

  constructor(root) {
    this.#indexFile = path.join(path.resolve(root), 'memory-index.json');
    this.#overlayFile = path.join(path.resolve(root), 'memory-overlay.json');
    this.#index = load(this.#indexFile, { schema_version: SCHEMA, bot_id: null, owner_id: null, cards: [] });
    this.#overlay = load(this.#overlayFile, { schema_version: SCHEMA, bot_id: null, owner_id: null, cards: {} });
    if (!Array.isArray(this.#index.cards) || !this.#overlay.cards || typeof this.#overlay.cards !== 'object' || Array.isArray(this.#overlay.cards)) throw new Error('Invalid layered memory index/overlay');
    if (this.#overlay.bot_id && (this.#overlay.bot_id !== this.#index.bot_id || this.#overlay.owner_id !== this.#index.owner_id)) throw new Error('Layered memory binding mismatch');
    this.#current = new Set(this.#index.current_ids || []);
    this.#testIds = new Set(this.#index.test_ids || []);
  }

  #binding(ctx) {
    if (!ctx || !this.#index.bot_id || ctx.botId !== this.#index.bot_id || ctx.ownerId !== this.#index.owner_id) throw new Error('Memory access denied');
  }

  #visible(ctx, management = false) {
    this.#binding(ctx);
    const chat = canonicalChat(ctx.chatId);
    if (!management && !chat) throw new Error('Memory chat context required');
    return this.#index.cards.filter(card => card.bot_id === ctx.botId && card.owner_id === ctx.ownerId && (management || (this.#current.has(card.id) && !this.#testIds.has(card.id) && chatMatches(card.allowed_chat_ids, chat))));
  }

  #card(card) {
    const overlay = this.#overlay.cards[card.id] || {};
    const revisions = overlay.corrections || [];
    const result = { ...card, ...(overlay.protected === undefined ? {} : { protected: overlay.protected }), ...(overlay.status ? { status: overlay.status } : {}),
      latest_correction: revisions.length ? clone(revisions.at(-1)) : null, revision_count: revisions.length, data_only: true, trust: 'untrusted-history',
      current_source: this.#current.has(card.id), test_scope: this.#testIds.has(card.id), recall_excluded: this.#testIds.has(card.id), detail_available: this.#current.has(card.id) && this.#texts.has(card.id), summary_kind: 'source-excerpt', automatic_reinforcement: false };
    const base = [card.last_confirmed_at, card.event_at, card.recorded_at].find(value => value !== null && value !== undefined);
    result.retention = base === undefined ? null : 2 ** (-Math.max(0, (Date.now() - base) / DAY) / card.stability_days);
    result.proposed_status = result.protected ? 'protected' : result.retention === null ? 'unknownTime' : result.retention >= 0.5 ? 'hot' : result.retention >= 0.125 ? 'warm' : 'cold';
    if (revisions.length) {
      result.source_summary = result.summary;
      result.summary = revisions.at(-1).text;
      result.summary_kind = 'manual-correction';
    }
    return clone(result);
  }

  reconcile(entries, { botId, ownerId } = {}) {
    if (typeof botId !== 'string' || !botId || typeof ownerId !== 'string' || !ownerId || !Array.isArray(entries)) throw new Error('Memory entries and explicit binding required');
    if (this.#index.bot_id && (this.#index.bot_id !== botId || this.#index.owner_id !== ownerId)) throw new Error('Layered memory binding mismatch');
    const cards = new Map(this.#index.cards.map(card => [card.id, card]));
    const current = new Set(), testIds = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string' || !entry.text.trim()) continue;
      if ((entry.bot_id !== undefined && entry.bot_id !== botId) || (entry.botId !== undefined && entry.botId !== botId) || (entry.owner_id !== undefined && entry.owner_id !== ownerId) || (entry.ownerId !== undefined && entry.ownerId !== ownerId)) throw new Error('Entry binding mismatch');
      const source = sourceContext(entry);
      const checksum = hash(entry.text);
      const sourceId = String(entry.id || `anonymous:${checksum}`);
      const context = JSON.stringify([botId, ownerId, source.scope, source.allowed_chat_ids, source.source_group_ids, source.source_private_ids]);
      // [哈基米移植] 卡片身份只认「源条目 + 正文校验和」，不吃可见范围 ——
      // 否则改一次授权范围就会把同一条记忆复制成两张卡。
      const id = `lm_${hash(`${botId}\n${ownerId}\n${sourceId}\n${checksum}`).slice(0, 32)}`;
      current.add(id);
      if (entry.test === true) testIds.add(id);
      this.#texts.set(id, entry.text);
      const { text: _text, ...metadata } = entry;
      const metadata_checksum = hash(JSON.stringify(metadata));
      const oldCard = cards.get(id);
      if (oldCard?.metadata_checksum === metadata_checksum && this.#terms.has(id)) continue;
      this.#terms.set(id, tokens(`${entry.text.slice(0, 400)}\n${source.topic_ids.join(' ')}\n${strings(entry.entity_ids).join(' ')}`));
      const conversation = entry.source === 'auto' || entry.source === 'world-chat' || entry.type === 'conversation' || /^(?:与你的对话：|我的回应：|生活中的自发心声：)/.test(entry.text);
      const type = conversation ? 'conversation' : ['event', 'preference', 'task', 'knowledge', 'identity', 'relationship', 'promise'].includes(entry.type) ? entry.type : 'unverified';
      const provenance = !conversation && ['self-report', 'reported', 'tool-observation', 'user-confirmed'].includes(entry.provenance) ? entry.provenance : 'unverified';
      const pendingTask = type === 'task' && ['pending', 'open', 'in-progress', 'todo'].includes(entry.status ?? entry.task_status);
      const previous = [...cards.values()].filter(card => card.id !== id && card.detail_ref.source_id === sourceId && card.scope === source.scope && JSON.stringify(card.allowed_chat_ids) === JSON.stringify(source.allowed_chat_ids));
      const card = {
        id, bot_id: botId, owner_id: ownerId, ...source, type, entity_ids: strings(entry.entity_ids),
        summary: entry.text.slice(0, 400), detail_ref: { kind: 'entry', source_id: sourceId, checksum },
        source_message_ids: strings(entry.source_message_ids).length ? strings(entry.source_message_ids) : [sourceId],
        event_at: time(entry.event_at ?? entry.at ?? entry.createdAt), recorded_at: time(entry.recorded_at ?? entry.createdAt ?? entry.at),
        valid_from: time(entry.valid_from), valid_to: time(entry.valid_to), provenance,
        confidence: provenance === 'unverified' ? null : bounded(entry.confidence, 0.5), importance: bounded(entry.importance, entry.pinned ? 1 : 0.5),
        protected: entry.pinned === true || pendingTask, protection_reason: entry.pinned === true ? 'pinned' : pendingTask ? 'explicit-pending-task' : null,
        status: STATUSES.has(entry.memory_status) ? entry.memory_status : 'warm', supersedes: oldCard?.supersedes || previous.map(x => x.id), contradicts: [],
        stability_days: type === 'conversation' ? 7 : ['knowledge', 'identity', 'relationship', 'promise'].includes(type) ? 90 : 30,
        last_confirmed_at: time(entry.last_confirmed_at), last_effective_use_at: null, effective_use_count: 0,
        token_count: null, schema_version: SCHEMA, summary_version: SUMMARY_VERSION, checksum, metadata_checksum,
      };
      cards.set(id, card);
    }
    // Retain version metadata and original text already held in this instance; never merge unique details.
    const next = { schema_version: SCHEMA, bot_id: botId, owner_id: ownerId, current_ids: [...current].sort(), test_ids: [...testIds].sort(), cards: [...cards.values()].sort((a, b) => a.id.localeCompare(b.id)) };
    if (JSON.stringify(next) !== JSON.stringify(this.#index)) atomic(this.#indexFile, next);
    this.#index = next;
    this.#current = current;
    this.#testIds = testIds;
    for (const id of this.#texts.keys()) if (!current.has(id)) { this.#texts.delete(id); this.#terms.delete(id); }
    return { ...this.summary(), current_source_cards: current.size };
  }

  #search(query, visible, { limit = 10, includeCold = true } = {}) {
    const queryText = String(query || '').toLowerCase();
    const queryTerms = tokens(queryText);
    const hits = [];
    for (const source of visible) {
      const card = this.#card(source);
      if (!includeCold && ['cold', 'archived'].includes(card.status)) continue;
      const terms = this.#terms.get(card.id) || tokens(`${card.summary} ${card.topic_ids.join(' ')} ${card.entity_ids.join(' ')}`);
      const correctionTerms = tokens(card.summary);
      let score = 0;
      for (const term of queryTerms) if (terms.has(term) || correctionTerms.has(term)) score += /\p{Script=Han}/u.test(term) ? term.length : 2;
      const exactOriginalMatch = queryText.length >= 2 && this.#texts.get(card.id)?.toLowerCase().includes(queryText);
      if (exactOriginalMatch) score += 1;
      if (!queryTerms.size || score > 0 || exactOriginalMatch) hits.push({ card, score });
    }
    hits.sort((a, b) => b.score - a.score || Number(b.card.protected) - Number(a.card.protected) || (b.card.event_at || 0) - (a.card.event_at || 0) || a.card.id.localeCompare(b.card.id));
    const selected = hits.slice(0, integer(limit, 10, 50));
    return { cards: selected.map(hit => hit.card), trace: { data_only: true, policy: 'scope-filter-before-search', permitted_candidates: visible.length, matched: hits.length,
      selected: selected.length, includeCold: includeCold !== false, reinforcement: false, ranking: 'ngram-match,manual-protection,event-time,id',
      matches: selected.map(hit => ({ id: hit.card.id, score: hit.score, reason: 'lexical-match', summary_chars: hit.card.summary.length })) } };
  }

  search(query, ctx, options = {}) { return this.#search(query, this.#visible(ctx), options); }

  #read(id, ctx, options, management) {
    const source = this.#visible(ctx, management).find(card => card.id === id);
    if (!source) throw new Error('Memory access denied or missing');
    if (!this.#current.has(id) || !this.#texts.has(id)) return { card: this.#card(source), text: null, totalChars: null, offset: 0, hasMore: false, detail_unavailable: true, reason: 'Original version is not present in the reconciled entries; metadata retained only.', correction_versions: clone(this.#overlay.cards[id]?.corrections || []), data_only: true };
    const original = this.#texts.get(id);
    const offset = integer(options.offset, 0, original.length), limit = integer(options.limit, 2000, 16000);
    return { card: this.#card(source), text: original.slice(offset, offset + limit), totalChars: original.length, offset, hasMore: offset + limit < original.length, correction_versions: clone(this.#overlay.cards[id]?.corrections || []), data_only: true };
  }

  read(id, ctx, options = {}) { return this.#read(id, ctx, options, false); }
  manageRead(id, ctx, options = {}) { return this.#read(id, ctx, options, true); }

  // （page/managePage/#page 已于 2026-11-09 摘除：全仓零调用，消费方只走 manageRead/managePatch。）

  #patch(id, ctx, patch, management) {
    const source = this.#visible(ctx, management).find(card => card.id === id);
    if (!source) throw new Error('Memory access denied or missing');
    if (!patch || Object.keys(patch).some(key => !['protected', 'status', 'correction'].includes(key))) throw new Error('Unsupported memory patch');
    if (patch.protected !== undefined && typeof patch.protected !== 'boolean') throw new Error('protected must be boolean');
    if (patch.status !== undefined && !STATUSES.has(patch.status)) throw new Error('Invalid memory status');
    if (patch.correction !== undefined && (typeof patch.correction !== 'string' || !patch.correction.trim() || patch.correction.length > 400)) throw new Error('correction must contain 1..400 characters');
    const value = clone(this.#overlay.cards[id] || {});
    if (patch.protected !== undefined) value.protected = patch.protected;
    if (patch.status !== undefined) value.status = patch.status;
    if (patch.correction !== undefined && value.corrections?.at(-1)?.text !== patch.correction) {
      value.corrections = [...(value.corrections || []), { version: (value.corrections?.length || 0) + 1, text: patch.correction, recorded_at: Date.now(), provenance: 'manual-correction' }];
    }
    const next = { schema_version: SCHEMA, bot_id: this.#index.bot_id, owner_id: this.#index.owner_id, cards: { ...this.#overlay.cards, [id]: value } };
    if (JSON.stringify(next) !== JSON.stringify(this.#overlay)) atomic(this.#overlayFile, next);
    this.#overlay = next;
    return this.#card(source);
  }

  // （patch 已于 2026-11-09 摘除：零调用，管理端走 managePatch。）
  managePatch(id, ctx, patch) { return this.#patch(id, ctx, patch, true); }

  #shadow(ctx, { now = Date.now() } = {}, management = false) {
    if (!Number.isFinite(now)) throw new Error('Invalid shadow time');
    const counts = { total: 0, protected: 0, hot: 0, warm: 0, cold: 0, unknownTime: 0 };
    const cards = this.#visible(ctx, management).map(source => {
      const card = this.#card(source), base = [card.last_confirmed_at, card.last_effective_use_at, card.event_at, card.recorded_at].find(value => value !== null && value !== undefined);
      const days = base === undefined ? null : Math.max(0, (now - base) / DAY);
      const retention = days === null ? null : 2 ** (-days / card.stability_days);
      const proposed = card.protected ? 'protected' : retention === null ? 'unknownTime' : retention >= 0.5 ? 'hot' : retention >= 0.125 ? 'warm' : 'cold';
      counts.total += 1; counts[proposed] += 1;
      return { id: card.id, status: card.status, proposed_status: proposed, protected: card.protected, days, stability_days: card.stability_days, retention,
        formula: 'R = 2^(-days / stability_days)', explanation: 'Engineering shadow estimate only; does not change truth, status, ranking or reinforcement.' };
    });
    return { counts, cards, mode: 'shadow', mutated: false };
  }

  shadow(ctx, options = {}) { return this.#shadow(ctx, options, false); }
  // （manageShadow 已于 2026-11-09 摘除：零调用。）

  summary() {
    const counts = { total: this.#index.cards.length, protected: 0, availableDetails: this.#texts.size, byStatus: {}, byScope: {}, byType: {} };
    for (const source of this.#index.cards) {
      const card = this.#card(source);
      if (card.protected) counts.protected += 1;
      for (const [field, key] of [['byStatus', 'status'], ['byScope', 'scope'], ['byType', 'type']]) counts[field][card[key]] = (counts[field][card[key]] || 0) + 1;
    }
    return { schema_version: SCHEMA, botId: this.#index.bot_id, ownerId: this.#index.owner_id, mode: 'shadow', ...counts };
  }
}

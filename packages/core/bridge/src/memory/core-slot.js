// 核心记忆槽：一小撮"每轮都在"的记忆，不参与检索竞争。
//
// 为什么单独做：规矩、边界、称呼、作息这类东西，靠检索抢名额是不靠谱的——
// 抽不到就等于她忘了。但它们又最怕写错，所以每条都带 id、来源、最后确认时间和有效期，
// 控制台能一条条改、停用、删除；整个槽还有一个文件开关。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { unigramSimilarity } from './distill.js';

const MAX_ITEMS = 8;
const MAX_CHARS = 400;
const MAX_TEXT = 120;

export function createCoreSlot({ file, log = null, autoApprove = false }) {
  const note = (message) => { try { log?.(message); } catch {} };
  const load = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data?.items) ? data.items : [];
    } catch { return []; }
  };
  const save = (items) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
    fs.renameSync(temp, file);
  };

  const alive = (item, now = Date.now()) => item && item.enabled !== false && (!item.expiresAt || Number(item.expiresAt) > now);
  // 隐私可见性门禁：仅显式标记 visibility==='shared' 的条目允许进入群聊；
  // 历史未标记条目与 private 条目默认仅限私聊（fail-closed）。
  const itemVisible = (item, { isPrivate = false } = {}) => (isPrivate ? true : item?.visibility === 'shared');

  // ── 候选区：自动提炼的稳定事实先排队，等人点采纳 ──────────────────
  const candidateFile = file.replace(/core-memory\.json$/, 'core-candidates.json');
  const loadCandidates = () => {
    try {
      const data = JSON.parse(fs.readFileSync(candidateFile, 'utf8'));
      return Array.isArray(data?.items) ? data.items : [];
    } catch { return []; }
  };
  const saveCandidates = (items) => {
    fs.mkdirSync(path.dirname(candidateFile), { recursive: true });
    const temp = `${candidateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
    fs.renameSync(temp, candidateFile);
  };
  const norm = (text) => String(text || '').replace(/\s+/g, '').toLowerCase();

  // 忽略过的候选：别让同一条事实天天回来烦人（只记归一化后的文本，留最近 200 条）
  const ignoredFile = file.replace(/core-memory\.json$/, 'core-ignored.json');
  const loadIgnored = () => {
    try {
      const data = JSON.parse(fs.readFileSync(ignoredFile, 'utf8'));
      return Array.isArray(data?.items) ? data.items : [];
    } catch { return []; }
  };
  const saveIgnored = (items) => {
    fs.mkdirSync(path.dirname(ignoredFile), { recursive: true });
    const temp = `${ignoredFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
    fs.renameSync(temp, ignoredFile);
  };

  // 稳定事实的主题与正负极性（2026-11-10）：用来做候选冲突提示。
  // 只在"同一个主题 + 极性相反"时判冲突，宁可漏判也不误判。
  const STABLE_TOPICS = [
    { topic: 'sleep', re: /作息|熬夜|早睡|晚睡|睡觉|起床|很晚|深夜|凌晨/ },
    { topic: 'work', re: /上班|下班|加班|大小周|通勤|工作|周末/ },
    { topic: 'health', re: /过敏|腰|胃|头疼|身体|生病|药/ },
    { topic: 'place', re: /住|家|公司|城市/ },
    { topic: 'date', re: /生日|纪念日/ }
  ];
  // 否定词要排除「不同 / 不少 / 差不多 / 不错 / 不过」这类不是否定的词。
  const NEGATIVE_RE = /(?:不|没|从不|很少|讨厌|别|勿|禁止)(?!同|少|差|错|过)/;
  const topicsOf = (text) => STABLE_TOPICS.filter((t) => t.re.test(String(text || ''))).map((t) => t.topic);
  const polarityOf = (text) => (NEGATIVE_RE.test(String(text || '')) ? -1 : 1);
  const isStableFact = (text) => topicsOf(text).length > 0;
  // 核心槽里已经有近似说法（换词复述）就不再加一条，也不占候选位。
  const isCovered = (text, items) => items.some((item) => unigramSimilarity(item.text, text) >= 0.62);

  /** 和核心槽里已有的条目冲突吗？同主题、极性相反才算。 */
  function findConflict(text, coreItems) {
    const mine = new Set(topicsOf(text));
    if (!mine.size) return null;
    const polarity = polarityOf(text);
    for (const item of coreItems) {
      const theirs = topicsOf(item.text);
      if (theirs.some((t) => mine.has(t)) && polarityOf(item.text) !== polarity) return item;
    }
    return null;
  }

  /** 自动提炼的事实进候选：和核心、候选、忽略过的一起去重，最多留 20 条。
   *  2026-11-10：稳定的主人事实（作息/工作/喜好/健康/住处/生日）没有冲突就直接进核心槽，
   *  有冲突的留在候选并打 conflict 标记，等人裁决。每次最多自动采纳 2 条。 */
  function addCandidates(texts) {
    const coreItems = load();
    const core = new Set(coreItems.map((item) => norm(item.text)));
    const ignored = new Set(loadIgnored());
    const items = loadCandidates();
    const known = new Set(items.map((item) => norm(item.text)));
    let added = 0;
    let autoApproved = 0;
    const conflicts = [];
    for (const raw of texts || []) {
      const val = (raw && typeof raw === 'object') ? (raw.text ?? raw.fact ?? raw.content ?? '') : raw;
      const text = String(val || '').trim().slice(0, MAX_TEXT);
      const key = norm(text);
      if (!key || key.length < 4 || text === '[object Object]') continue;
      if (core.has(key) || known.has(key) || ignored.has(key)) continue;
      if (isCovered(text, coreItems)) continue;
      const conflict = findConflict(text, coreItems);
      if (conflict) {
        conflicts.push({ text, with: conflict.text });
        note(`[core] 候选与已有核心记忆冲突：「${text}」 vs 「${conflict.text}」，留待人工裁决`);
      }
      // 默认关闭自动采纳（autoApprove=false）：私聊事实仅进候选队列待人工审核，
      // 避免“私聊事实 → 日记提炼 → 核心槽 → 群聊”无审核自动入库。
      if (autoApprove === true && !conflict && isStableFact(text) && autoApproved < 2 && coreItems.filter((x) => alive(x)).length < MAX_ITEMS) {
        try {
          const created = upsert({ text, source: 'auto', visibility: 'private' });
          coreItems.push(created);
          core.add(key);
          autoApproved += 1;
          note(`[core] 自动采纳核心记忆：「${text}」`);
          continue;
        } catch { /* 落不下就退回候选 */ }
      }
      items.push({
        id: `k_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        text,
        source: 'ownerFact',
        createdAt: Date.now(),
        ...(conflict ? { conflict: { with: conflict.text } } : {})
      });
      known.add(key);
      added += 1;
    }
    if (added) saveCandidates(items.slice(-20));
    if (autoApproved) note(`[core] 本轮自动采纳 ${autoApproved} 条，候选 ${items.length} 条`);
    return added;
  }

  /**
   * 重新评估已有候选（2026-11-10）：稳定的、无冲突的、核心槽有空位的直接采纳；
   * 有冲突的留在候选并打 conflict 标记。启动时跑一次，免得候选永远躺着。
   */
  function reevaluateCandidates() {
    const coreItems = load();
    const items = loadCandidates();
    const kept = [];
    let approved = 0;
    for (const item of items) {
      const text = String(item?.text || '').trim();
      if (!text) continue;
      if (isCovered(text, coreItems)) {
        note(`[core] 候选已覆盖，丢弃：「${text}」`);
        continue;
      }
      const conflict = findConflict(text, coreItems);
      if (autoApprove === true && !conflict && isStableFact(text) && approved < 3 && coreItems.filter((x) => alive(x)).length < MAX_ITEMS) {
        try {
          const created = upsert({ text, source: 'auto', visibility: 'private' });
          coreItems.push(created);
          approved += 1;
          note(`[core] 候选自动采纳：「${text}」`);
          continue;
        } catch { /* 落不下就继续留在候选 */ }
      }
      kept.push(conflict ? { ...item, conflict: { with: conflict.text } } : item);
    }
    if (approved || kept.length !== items.length) saveCandidates(kept);
    return { approved, kept: kept.length };
  }

  const listCandidates = () => loadCandidates();
  function approveCandidate(id) {
    const items = loadCandidates();
    const item = items.find((x) => x.id === id);
    if (!item) throw new Error('没有这条候选');
    const created = upsert({ text: item.text });
    saveCandidates(items.filter((x) => x.id !== id));
    return created;
  }
  function ignoreCandidate(id) {
    const items = loadCandidates();
    const next = items.filter((x) => x.id !== id);
    if (next.length === items.length) throw new Error('没有这条候选');
    const dropped = items.find((x) => x.id === id);
    saveCandidates(next);
    if (dropped) saveIgnored([...loadIgnored(), norm(dropped.text)].slice(-200));
    return { removed: id };
  }

  function list() { return load(); }

  /** 供群聊出站防泄密检查使用：返回全部非 shared 的私密核心条目文本。 */
  function privateItems({ now = Date.now() } = {}) {
    return load()
      .filter((item) => alive(item, now) && item?.visibility !== 'shared')
      .map((item) => String(item.text || '').trim())
      .filter(Boolean);
  }

  /** 每轮注入的那一小段。非私聊会话仅注入显式标为 shared 的条目（fail-closed）。 */
  function render({ now = Date.now(), chatKey = '', isPrivate } = {}) {
    const priv = typeof isPrivate === 'boolean' ? isPrivate : String(chatKey || '').startsWith('private:');
    const items = load().filter((item) => alive(item, now) && itemVisible(item, { isPrivate: priv })).slice(0, MAX_ITEMS);
    if (!items.length) return '';
    const lines = [];
    let used = 0;
    for (const item of items) {
      const line = `- ${String(item.text).slice(0, MAX_TEXT)}`;
      if (used + line.length > MAX_CHARS) break;
      lines.push(line);
      used += line.length;
    }
    return lines.length ? `【一直记着的事】（背景常识，心里有数即可；对方没主动提起时，不要每天反复拿来当早晚安问候或例行叮嘱）\n${lines.join('\n')}\n\n` : '';
  }

  function upsert({ id, text, expiresAt, enabled, source, visibility }) {
    const items = load();
    const clean = String(text || '').trim().slice(0, MAX_TEXT);
    if (id) {
      const item = items.find((x) => x.id === id);
      if (!item) throw new Error('没有这条核心记忆');
      if (clean) item.text = clean;
      if (expiresAt !== undefined) item.expiresAt = expiresAt ? Number(expiresAt) : null;
      if (enabled !== undefined) item.enabled = enabled !== false;
      if (visibility === 'shared' || visibility === 'private') item.visibility = visibility;
      item.updatedAt = Date.now();
      save(items);
      return item;
    }
    if (!clean) throw new Error('内容不能为空');
    if (items.filter((x) => alive(x)).length >= MAX_ITEMS) throw new Error(`核心记忆最多 ${MAX_ITEMS} 条，先停用或删掉一条`);
    const item = {
      id: `c_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      text: clean,
      enabled: true,
      visibility: visibility === 'shared' ? 'shared' : 'private',
      source: source || 'manual',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastConfirmedAt: Date.now(),
      expiresAt: expiresAt ? Number(expiresAt) : null
    };
    items.push(item);
    save(items);
    return item;
  }

  function remove(id) {
    const items = load();
    const next = items.filter((x) => x.id !== id);
    if (next.length === items.length) throw new Error('没有这条核心记忆');
    save(next);
    return { removed: id };
  }

  function seedIfEmpty(seeds) {
    const items = load();
    if (items.length) return items;
    const now = Date.now();
    const seeded = seeds.map((entry) => {
      const isObj = entry && typeof entry === 'object';
      const rawText = isObj ? entry.text : entry;
      const vis = isObj && entry.visibility === 'shared' ? 'shared' : 'private';
      return {
        id: `c_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        text: String(rawText || '').slice(0, MAX_TEXT),
        enabled: true,
        visibility: vis,
        source: 'seed',
        createdAt: now,
        updatedAt: now,
        lastConfirmedAt: now,
        expiresAt: null
      };
    });
    save(seeded);
    return seeded;
  }

  return { list, render, privateItems, upsert, remove, seedIfEmpty, alive, MAX_ITEMS, addCandidates, listCandidates, approveCandidate, ignoreCandidate, reevaluateCandidates };
}

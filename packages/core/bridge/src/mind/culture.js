// src/mind/culture.js
// A3 · 个人文化库与五维连续动力学（与 style-learner 个人风格、memewiki 静态词典互补）：
//   四类条目：habit（口癖）/ meme（群梗）/ moniker（外号）/ allusion（典故）
//   生命周期：candidate -> active（经 msg_ref 原句校验 + qualification 判定）
//   五维连续动力学：
//     - envEnergy（10 天半衰期）
//     - prompted（上确界 0.30：`next = cur + eta * (0.30 - cur)`，彻底防自激复读！）
//     - spont（60 天半衰期）
//     - aversion（45 天半衰期，被嫌烦时降权但保留知情权）
//     - 45 分钟同族冷却（usedRecoveryMin = 45）

import fs from 'node:fs';
import path from 'node:path';

export const CULTURE_KINDS = new Set(['habit', 'meme', 'moniker', 'allusion']);
const PROMPTED_CAP = 0.30;
const HALF_LIFE_MS = {
  env: 10 * 86400 * 1000,
  spont: 60 * 86400 * 1000,
  aversion: 45 * 86400 * 1000,
  prompted: 6 * 3600 * 1000,
};
const FAMILY_COOLDOWN_MS = 45 * 60 * 1000;
const AVERSION_RE = /(?:别说|别老用|少说|烦死|好尬|别刷|闭嘴|别叫|难听|腻了|别提这梗)/;

function decayVal(val, dtMs, halfLifeMs) {
  if (!val || dtMs <= 0) return Number(val) || 0;
  return Number(val) * Math.pow(0.5, dtMs / halfLifeMs);
}

export function classifyReactionFromQuote(text) {
  const s = String(text || '');
  if (!s) return 'neutral';
  if (AVERSION_RE.test(s)) return 'averse';
  if (/哈哈哈|笑死|确实|懂了|好活|666|草/.test(s)) return 'positive';
  return 'neutral';
}

export class CultureEngine {
  constructor({ dataDir, log = () => {} } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'culture-v2.json');
    this.log = log;
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return { items: [] };
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { items: Array.isArray(j?.items) ? j.items : [] };
    } catch {
      return { items: [] };
    }
  }

  save(store) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  /** 推进时间半衰期并计算有效权重与同族冷却态。 */
  scoreItem(item, now = Date.now()) {
    const dt = Math.max(0, now - Number(item.updatedAt || item.createdAt || now));
    const env = decayVal(item.envEnergy || 0, dt, HALF_LIFE_MS.env);
    const prompted = Math.min(PROMPTED_CAP, decayVal(item.prompted || 0, dt, HALF_LIFE_MS.prompted));
    const spont = decayVal(item.spont || 0, dt, HALF_LIFE_MS.spont);
    const aversion = decayVal(item.aversion || 0, dt, HALF_LIFE_MS.aversion);
    const lastUsedAt = Number(item.lastUsedAt || 0);
    const cooling = lastUsedAt > 0 && (now - lastUsedAt) < FAMILY_COOLDOWN_MS;
    const raw = (env * 0.45 + spont * 0.40 + prompted * 0.15) * (cooling ? 0.25 : 1);
    const weight = Math.max(0.02, raw * Math.max(0.1, 1 - aversion * 0.75));
    return { env, prompted, spont, aversion, cooling, weight };
  }

  /**
   * 登记或强化一条文化条目（带原句核验 msgRef）。
   */
  record({ phrase, kind = 'meme', family = '', meaning = '', msgRef = '', scope = '*', chatKey = '', promote = false, now = Date.now() } = {}) {
    const p = String(phrase || '').trim().slice(0, 40);
    if (p.length < 2) return { ok: false, error: 'phrase_too_short' };
    const k = CULTURE_KINDS.has(kind) ? kind : 'meme';
    const cleanRef = String(msgRef || '').trim().slice(0, 120);
    const qualification = cleanRef.length >= 4 ? (promote ? 'qualified' : 'tentative') : 'tentative';
    const fam = String(family || `fam_${p}`).slice(0, 48);

    const store = this.load();
    let item = store.items.find((x) => x.phrase === p && x.kind === k);
    if (!item) {
      item = {
        id: `cul_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        phrase: p,
        kind: k,
        family: fam,
        meaning: String(meaning || '').trim().slice(0, 140),
        msgRef: cleanRef,
        scope: String(scope || chatKey || '*'),
        privateOnly: String(chatKey || scope || '').startsWith('private:') ? 1 : 0,
        status: qualification === 'qualified' ? 'active' : 'candidate',
        qualification,
        envEnergy: 0.45,
        prompted: 0,
        spont: 0.2,
        aversion: 0,
        hits: 1,
        lastUsedAt: 0,
        createdAt: now,
        updatedAt: now,
      };
      store.items.push(item);
    } else {
      const s = this.scoreItem(item, now);
      item.envEnergy = Math.min(1, s.env + 0.22);
      item.spont = s.spont;
      item.aversion = s.aversion;
      item.prompted = s.prompted;
      item.hits = (Number(item.hits) || 0) + 1;
      if (meaning && !item.meaning) item.meaning = String(meaning).trim().slice(0, 140);
      if (cleanRef && !item.msgRef) item.msgRef = cleanRef;
      if (item.hits >= 3 && item.msgRef) {
        item.qualification = 'qualified';
        item.status = 'active';
      }
      item.updatedAt = now;
    }
    if (store.items.length > 200) {
      store.items.sort((a, b) => (b.hits || 0) - (a.hits || 0));
      store.items = store.items.slice(0, 200);
    }
    this.save(store);
    return { ok: true, item };
  }

  /** 记录消息流中的自然命中与厌烦反馈。 */
  observeTurn({ userText = '', replyText = '', chatKey = '', now = Date.now() } = {}) {
    const store = this.load();
    if (!store.items.length) return;
    let changed = false;
    const isPrivate = String(chatKey || '').startsWith('private:');
    const reaction = classifyReactionFromQuote(userText);

    for (const item of store.items) {
      if (!isPrivate && Number(item.privateOnly) === 1) continue;
      if (userText && userText.includes(item.phrase)) {
        const s = this.scoreItem(item, now);
        item.envEnergy = Math.min(1, s.env + 0.18);
        item.prompted = s.prompted;
        item.spont = s.spont;
        item.aversion = reaction === 'averse' ? Math.min(1, s.aversion + 0.35) : s.aversion;
        item.hits = (Number(item.hits) || 0) + 1;
        if (item.hits >= 3 && item.msgRef) {
          item.qualification = 'qualified';
          item.status = 'active';
        }
        item.updatedAt = now;
        changed = true;
      } else if (replyText && replyText.includes(item.phrase)) {
        const s = this.scoreItem(item, now);
        // 渐近线逼近 prompted 上确界 0.30，防止 AI 自说自话无限自激
        item.prompted = Math.min(PROMPTED_CAP, s.prompted + 0.35 * (PROMPTED_CAP - s.prompted));
        item.spont = Math.min(1, s.spont + 0.08);
        item.envEnergy = s.env;
        item.aversion = s.aversion;
        item.lastUsedAt = now;
        item.updatedAt = now;
        changed = true;
      } else if (reaction === 'averse' && item.lastUsedAt && (now - Number(item.lastUsedAt)) < 5 * 60 * 1000) {
        const s = this.scoreItem(item, now);
        item.aversion = Math.min(1, s.aversion + 0.40);
        item.updatedAt = now;
        changed = true;
      }
    }
    if (changed) this.save(store);
  }

  list({ chatKey = '', includeCandidates = false } = {}) {
    const isPrivate = String(chatKey || '').startsWith('private:');
    const store = this.load();
    return store.items
      .filter((x) => (isPrivate || Number(x.privateOnly) !== 1))
      .filter((x) => includeCandidates || x.status === 'active');
  }

  /** 为提示词余光层生成紧凑文化氛围，避开冷却和高度厌烦条目（但保留被嫌弃提示供知情避坑）。 */
  renderPromptBlock({ chatKey = '', now = Date.now(), limit = 6 } = {}) {
    const items = this.list({ chatKey });
    if (!items.length) return '';
    const ranked = items
      .map((item) => ({ item, dyn: this.scoreItem(item, now) }))
      .sort((a, b) => b.dyn.weight - a.dyn.weight)
      .slice(0, limit);
    if (!ranked.length) return '';
    const lines = ranked.map(({ item, dyn }) => {
      const hint = dyn.aversion >= 0.45 ? '（对方有点嫌腻，少用但知道什么意思）' : (dyn.cooling ? '（刚用过，先歇会儿）' : '');
      return `· [${item.kind}]「${item.phrase}」${item.meaning ? `：${item.meaning}` : ''}${hint}`;
    });
    return `【个人文化感】（知道即可，不硬拗，避免自激复读）\n${lines.join('\n')}`;
  }
}

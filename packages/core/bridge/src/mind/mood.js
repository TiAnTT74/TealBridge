// src/mind/mood.js
// PAD 三层情绪动力学模型 (L1 实时情绪 45min -> L2 心境 12h -> L3 灵魂底色 7d)
// 铁律：群友只能在 L1 激起涟漪，唯有主人的互动能撼动 L3 底色

import fs from 'node:fs';
import path from 'node:path';

const MOOD_DIMS = ['P', 'A', 'D']; // Pleasure(愉悦度), Arousal(激活/兴奋度), Dominance(支配/安全体面度)

function clamp(v, min, max) {
  return Math.min(Math.max(Number(v) || 0, min), max);
}

function round(v, n = 2) {
  const f = Math.pow(10, n);
  return Math.round(v * f) / f;
}

function halfLifeDecay(current, target, dtMs, halfLifeMs) {
  if (halfLifeMs <= 0 || dtMs <= 0) return target;
  const factor = Math.pow(0.5, dtMs / halfLifeMs);
  return target + (current - target) * factor;
}

export class MoodEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'mood-layers.json');
    this.historyFile = path.join(this.dataDir, 'mood-history.jsonl');
    this.eventsFile = path.join(this.dataDir, 'mood-events.jsonl');

    // 半衰期参数 (毫秒)
    this.hl1 = (Number(options.moodHalfLife1Min) || 45) * 60000;    // L1: 45 分钟
    this.hl2 = (Number(options.moodHalfLife2Min) || 720) * 60000;   // L2: 12 小时
    this.hl3 = (Number(options.moodHalfLife3Days) || 7) * 86400000; // L3: 7 天
    this.eventGain = Number(options.moodEventGain) || 12;

    this.ensureDir();
  }

  ensureDir() {
    try {
      if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
    } catch {}
  }

  defaultState() {
    return {
      at: new Date().toISOString(),
      L1: { P: 50, A: 50, D: 50 }, // 实时情绪
      L2: { P: 50, A: 50, D: 50 }, // 心境
      L3: { P: 50, A: 50, D: 50 }, // 性格底色基线 (50 为中性)
      owner: {
        safety: 50, // 对主人的安心度
        care: 50    // 亲密度
      }
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return this.defaultState();
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      return data || this.defaultState();
    } catch {
      return this.defaultState();
    }
  }

  save(st) {
    try {
      this.ensureDir();
      fs.writeFileSync(this.file, JSON.stringify(st, null, 2), 'utf8');
    } catch {}
  }

  /** 惰性时间衰减推进 */
  decay(st, nowMs = Date.now()) {
    const last = Date.parse(st.at) || nowMs;
    const dt = Math.max(0, nowMs - last);
    if (dt < 1000) return st;

    for (const d of MOOD_DIMS) {
      // L1 向 L2 衰减；L2 向 L3 衰减；L3 向基准线 50 衰减
      st.L1[d] = clamp(halfLifeDecay(st.L1[d], st.L2[d], dt, this.hl1), 0, 100);
      st.L2[d] = clamp(halfLifeDecay(st.L2[d], st.L3[d], dt, this.hl2), 0, 100);
      st.L3[d] = clamp(halfLifeDecay(st.L3[d], 50, dt, this.hl3), 0, 100);
    }

    // 主仆安心度极慢回归 50
    st.owner.safety = clamp(halfLifeDecay(st.owner.safety, 50, dt, this.hl3 * 2), 0, 100);
    st.owner.care = clamp(halfLifeDecay(st.owner.care, 50, dt, this.hl3 * 2), 0, 100);

    st.at = new Date(nowMs).toISOString();
    return st;
  }

  /** 边际递减应用增量 */
  applyDelta(st, layer, dim, delta) {
    const cur = st[layer][dim];
    const room = delta >= 0 ? (100 - cur) / 100 : cur / 100;
    const actual = delta * room;
    st[layer][dim] = clamp(cur + actual, 0, 100);
    return actual;
  }

  /**
   * 应用一次情绪事件
   * @param {Object} ev
   * @param {string} ev.name 事件名称/标签
   * @param {Object} ev.dims { P: 1, A: 0, D: -1 } 等方差方向
   * @param {number} ev.intensity 强度 0.1~1.0
   * @param {boolean} ev.isOwner 是否是主人亲自触发
   * @param {string} ev.objectiveText 客观原话
   * @param {string} ev.subjectiveIdea 主观心里想的
   */
  applyEvent(ev, nowMs = Date.now()) {
    const st = this.decay(this.load(), nowMs);
    const intensity = clamp(Number(ev?.intensity) || 0.3, 0.1, 1.0);
    const dims = ev?.dims || {};
    const touched = {};

    for (const d of MOOD_DIMS) {
      const dir = Number(dims[d]);
      if (!Number.isFinite(dir) || dir === 0) continue;
      const baseDelta = dir * intensity * this.eventGain;

      const a1 = this.applyDelta(st, 'L1', d, baseDelta);
      const a2 = this.applyDelta(st, 'L2', d, baseDelta * 0.25);
      let a3 = 0;
      // 唯有主人的互动能影响 L3
      if (ev?.isOwner) {
        a3 = this.applyDelta(st, 'L3', d, baseDelta * 0.05);
      }
      touched[d] = { L1: round(a1, 2), L2: round(a2, 2), L3: round(a3, 2) };
    }

    if (ev?.isOwner) {
      if (dims.P > 0) st.owner.safety = clamp(st.owner.safety + 1.2 * intensity, 0, 100);
      else if (dims.P < 0) st.owner.safety = clamp(st.owner.safety - 1.5 * intensity, 0, 100);
    }

    this.save(st);

    // 留痕记录
    try {
      const eventLog = {
        at: new Date(nowMs).toISOString(),
        name: ev?.name || '未知事件',
        isOwner: !!ev?.isOwner,
        intensity,
        objective: ev?.objectiveText || '',
        subjective: ev?.subjectiveIdea || '',
        touched,
        stateSnapshot: {
          L1: { ...st.L1 },
          L2: { ...st.L2 },
          L3: { ...st.L3 },
          safety: st.owner.safety
        }
      };
      fs.appendFileSync(this.eventsFile, JSON.stringify(eventLog) + '\n', 'utf8');
    } catch {}

    return st;
  }

  /** 获取注入提示词的一段话 */
  renderPromptLine() {
    const st = this.decay(this.load());
    const p = Math.round(st.L1.P);
    const a = Math.round(st.L1.A);
    const d = Math.round(st.L1.D);

    let moodWord = '平静';
    if (p > 65) moodWord = a > 60 ? '兴奋雀跃' : '心情愉悦';
    else if (p < 35) moodWord = a > 60 ? '有点炸毛委屈' : '低落蔫蔫的';
    else if (a > 65) moodWord = '精力充沛有些亢奋';
    else if (a < 35) moodWord = '慵懒犯困';

    let dominanceWord = d > 60 ? '很有底气与傲娇' : (d < 40 ? '小心翼翼微有防备' : '放松随意');

    return `【此刻的心境】心情：${moodWord}，状态：${dominanceWord}（愉悦 ${p} / 活力 ${a} / 安心度 ${Math.round(st.owner.safety)}）`;
  }
}

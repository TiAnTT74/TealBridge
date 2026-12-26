// src/mind/mood.js
// PAD 三层情绪动力学模型：升级为 4×4 矩阵指数临界阻尼二阶弹簧振子 (DLO) + ALMA 同向情绪推拉
// (L1 实时情绪 + 速度惯性 V1 45min -> L2 心境 12h -> L3 灵魂底色 7d)
// 铁律：群友只能在 L1/L2 激起涟漪，唯有主人的互动能撼动 L3 底色；100% 向后兼容旧版 mood-layers.json

import fs from 'node:fs';
import path from 'node:path';

const MOOD_DIMS = ['P', 'A', 'D']; // Pleasure(愉悦度), Arousal(激活/兴奋度), Dominance(支配/安全体面度)
const CRIT_DAMP_HALF = 1.67834699; // 临界阻尼二阶系统半衰常数 (1 + x)e^-x = 0.5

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

function matMul4(A, B) {
  const C = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (let i = 0; i < 4; i += 1) {
    for (let k = 0; k < 4; k += 1) {
      const aik = A[i][k];
      if (!aik) continue;
      for (let j = 0; j < 4; j += 1) C[i][j] += aik * B[k][j];
    }
  }
  return C;
}

/** Scaling-and-Squaring + 14 阶泰勒展开精确求解 exp(M * dt) */
export function matExp4(M, dt) {
  const I = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  if (!Number.isFinite(dt) || dt <= 0) return I;
  let norm = 0;
  for (let i = 0; i < 4; i += 1) {
    let rowSum = 0;
    for (let j = 0; j < 4; j += 1) {
      const m = M?.[i]?.[j];
      if (!Number.isFinite(m)) throw new RangeError('matExp4 matrix contains non-finite entry');
      const v = Math.abs(m * dt);
      if (!Number.isFinite(v)) throw new RangeError('matExp4 norm overflow');
      rowSum += v;
    }
    if (rowSum > norm) norm = rowSum;
  }
  if (norm > 1e12) {
    throw new RangeError(`matExp4 norm (${norm}) exceeds double-precision safe scaling limit`);
  }
  const s = norm > 0.25 ? Math.ceil(Math.log2(norm / 0.25)) : 0;
  const scale = Math.pow(2, -s) * dt;
  const A = M.map((r) => r.map((v) => v * scale));
  let res = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  let term = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  for (let n = 1; n <= 14; n += 1) {
    term = matMul4(term, A).map((r) => r.map((v) => v / n));
    for (let i = 0; i < 4; i += 1) {
      for (let j = 0; j < 4; j += 1) res[i][j] += term[i][j];
    }
  }
  for (let k = 0; k < s; k += 1) res = matMul4(res, res);
  return res;
}

/** 临界阻尼二阶线性振子 + 三层 PAD 精确演进（dtMin 单位为分钟） */
export function moodStepDlo4({ L1 = 50, V1 = 0, L2 = 50, L3 = 50, mu = 50 } = {}, dtMin = 0, opts = {}) {
  const safeMu = Number.isFinite(Number(mu)) ? clamp(Number(mu), 0, 100) : 50;
  const sL1 = Number.isFinite(Number(L1)) ? clamp(Number(L1), 0, 100) : safeMu;
  const sV1 = Number.isFinite(Number(V1)) ? clamp(Number(V1), -5, 5) : 0;
  const sL2 = Number.isFinite(Number(L2)) ? clamp(Number(L2), 0, 100) : safeMu;
  const sL3 = Number.isFinite(Number(L3)) ? clamp(Number(L3), 0, 100) : safeMu;

  if (Number.isNaN(dtMin) || dtMin <= 0) return { L1: sL1, V1: sV1, L2: sL2, L3: sL3 };
  // 离线超 1 年（含 +Infinity）直接映射到 1 年上限 525600 分钟，平滑衰减至稳态
  const safeDt = dtMin === Infinity ? 525600 : Math.min(dtMin, 525600);
  const hl1Min = Math.max(1, Number(opts.hl1Min) || 45);
  const hl2Min = Math.max(10, Number(opts.hl2Min) || 720);
  const hl3Days = Math.max(0.5, Number(opts.hl3Days) || 7);
  const zeta = clamp(Number(opts.zeta) || 1.0, 0.7, 2.5);
  const kappa12 = clamp(Number(opts.kappa12 ?? 0.0012), 0, 0.05);
  const w1 = CRIT_DAMP_HALF / hl1Min;
  const lam2 = Math.LN2 / hl2Min;
  const lam3 = Math.LN2 / (hl3Days * 1440);
  const M = [
    [0, 1, 0, 0],
    [-w1 * w1, -2 * zeta * w1, w1 * w1, 0],
    [kappa12, 0, -(lam2 + kappa12), lam2],
    [0, 0, 0, -lam3],
  ];
  const E = matExp4(M, safeDt);
  const y = [sL1 - safeMu, sV1, sL2 - safeMu, sL3 - safeMu];
  const ny = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) ny[i] += E[i][j] * y[j];
  }
  let nextL1 = safeMu + ny[0];
  let nextV1 = ny[1];
  if (nextL1 <= 0) { nextL1 = 0; if (nextV1 < 0) nextV1 = 0; }
  else if (nextL1 >= 100) { nextL1 = 100; if (nextV1 > 0) nextV1 = 0; }
  return {
    L1: clamp(nextL1, 0, 100),
    V1: clamp(nextV1, -5, 5),
    L2: clamp(safeMu + ny[2], 0, 100),
    L3: clamp(safeMu + ny[3], 0, 100),
  };
}

/** ALMA 情绪一致性推拉系数：事件方向与当前 L2 心境同向时放大至 1.18x，反向时阻尼至 0.84x */
function almaCongruenceGain(l2Value, delta) {
  const num = Number(l2Value ?? 50);
  const offset = (Number.isFinite(num) ? num : 50) - 50;
  if (Math.abs(offset) < 3 || !delta) return 1.0;
  return (offset * delta > 0) ? 1.18 : 0.84;
}

export class MoodEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'mood-layers.json');
    this.historyFile = path.join(this.dataDir, 'mood-history.jsonl');
    this.eventsFile = path.join(this.dataDir, 'mood-events.jsonl');

    // 半衰期参数 (毫秒)
    this.hl1Min = Number(options.moodHalfLife1Min) || 45;
    this.hl2Min = Number(options.moodHalfLife2Min) || 720;
    this.hl3Days = Number(options.moodHalfLife3Days) || 7;
    this.hl1 = this.hl1Min * 60000;    // L1: 45 分钟
    this.hl2 = this.hl2Min * 60000;    // L2: 12 小时
    this.hl3 = this.hl3Days * 86400000; // L3: 7 天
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
      V1: { P: 0, A: 0, D: 0 },    // L1 情绪惯性速度（DLO 二阶振子）
      L2: { P: 50, A: 50, D: 50 }, // 心境
      L3: { P: 50, A: 50, D: 50 }, // 性格底色基线 (50 为中性)
      owner: {
        safety: 50, // 对主人的安心度
        care: 50    // 亲密度
      }
    };
  }

  normalizeState(raw) {
    const def = this.defaultState();
    if (!raw || typeof raw !== 'object') return def;
    const safeNum = (v, fallback, lo, hi) => {
      if (typeof v !== 'number' && typeof v !== 'string') return fallback;
      if (typeof v === 'string' && v.trim() === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
    };
    const normLayer = (obj, fallback, lo, hi) => {
      const src = obj && typeof obj === 'object' ? obj : {};
      return {
        P: safeNum(src.P, fallback, lo, hi),
        A: safeNum(src.A, fallback, lo, hi),
        D: safeNum(src.D, fallback, lo, hi),
      };
    };
    const ownerSrc = raw.owner && typeof raw.owner === 'object' ? raw.owner : {};
    return {
      at: (typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at))) ? raw.at : def.at,
      L1: normLayer(raw.L1, 50, 0, 100),
      V1: normLayer(raw.V1, 0, -5, 5),
      L2: normLayer(raw.L2, 50, 0, 100),
      L3: normLayer(raw.L3, 50, 0, 100),
      owner: {
        safety: safeNum(ownerSrc.safety, 50, 0, 100),
        care: safeNum(ownerSrc.care, 50, 0, 100),
      },
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return this.defaultState();
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      return this.normalizeState(data);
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

  /** 惰性时间演进：使用 4×4 矩阵指数精确推进临界阻尼弹簧振子 */
  decay(st, nowMs = Date.now()) {
    const safeSt = this.normalizeState(st);
    Object.assign(st, safeSt);
    const last = Date.parse(st.at) || nowMs;
    const dt = Math.max(0, nowMs - last);
    if (dt < 1000) return st;
    const dtMin = dt / 60000;

    for (const d of MOOD_DIMS) {
      const next = moodStepDlo4({
        L1: st.L1[d],
        V1: st.V1[d],
        L2: st.L2[d],
        L3: st.L3[d],
        mu: 50,
      }, dtMin, { hl1Min: this.hl1Min, hl2Min: this.hl2Min, hl3Days: this.hl3Days });
      st.L1[d] = next.L1;
      st.V1[d] = next.V1;
      st.L2[d] = next.L2;
      st.L3[d] = next.L3;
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
   * 应用一次情绪事件（带 ALMA 同向推拉 + 二阶速度脉冲 V1）
   */
  applyEvent(ev, nowMs = Date.now()) {
    const st = this.decay(this.load(), nowMs);
    if (!st.V1 || typeof st.V1 !== 'object') st.V1 = { P: 0, A: 0, D: 0 };
    const intensity = clamp(Number(ev?.intensity) || 0.3, 0.1, 1.0);
    const dims = ev?.dims || {};
    const touched = {};

    for (const d of MOOD_DIMS) {
      const dir = Number(dims[d]);
      if (!Number.isFinite(dir) || dir === 0) continue;
      const baseDelta = dir * intensity * this.eventGain;
      const almaGain = almaCongruenceGain(st.L2[d], baseDelta);

      const a1 = this.applyDelta(st, 'L1', d, baseDelta);
      // 注入小幅速度脉冲 V1，让真实情绪具备自然“余波”而非生硬阶跃
      st.V1[d] = clamp(Number(st.V1[d] || 0) + a1 * 0.015, -5, 5);
      const a2 = this.applyDelta(st, 'L2', d, baseDelta * 0.25 * almaGain);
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

// src/mind/life.js
// 自主生命节律与日常行为中枢（升级：Borbély 双过程睡眠模型 + 7 日睡债 + 1.32× 起床气睡眠惯性）
// 严格保留 2026-12-09 跨夜休眠 01:00 锚定防白天锁睡与幂等结算逻辑。

import fs from 'node:fs';
import path from 'node:path';

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

function clamp01(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

/**
 * Borbély Process C（二次谐波昼夜清醒节律）：返回 [-1, +1]，凌晨 ~03:00–04:00 为谷底（负），傍晚 ~18:00 为清醒高峰（正）。
 */
export function computeCircadianAlertness(nowMs = Date.now()) {
  const safeMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const d = new Date(safeMs);
  const hour = d.getHours() + d.getMinutes() / 60;
  const w = (2 * Math.PI) / 24;
  // 平滑二次谐波：主波谷在凌晨 ~03:04，主清醒峰在傍晚 ~17:56
  const c1 = 0.80 * Math.cos(w * (hour - 16.5));
  const c2 = 0.20 * Math.cos(2 * w * (hour - 19.5));
  return Math.max(-1, Math.min(1, c1 + c2));
}

/**
 * 计算醒后睡眠惯性（起床气/脑子沉）：约 35 分钟指数衰减；被强行叫醒比自然醒多 1.32 倍惯性。
 */
export function computeSleepInertia(st, nowMs = Date.now()) {
  if (!st || st.sleeping) return 0;
  const wokeMs = Date.parse(st.lastWokenAt || '') || 0;
  if (!wokeMs || nowMs < wokeMs) return 0;
  const elapsedMin = (nowMs - wokeMs) / 60000;
  if (elapsedMin > 90) return 0;
  const calledBoost = (st.wokenReason && st.wokenReason !== 'natural') ? 1.32 : 1.0;
  const base = 0.55 * calledBoost * Math.exp(-elapsedMin / 22);
  return clamp01(base);
}

export class LifeEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.sleepFile = path.join(this.dataDir, 'sleep.json');
    this.silenceFile = path.join(this.dataDir, 'silence.jsonl');
    this.knowCacheFile = path.join(this.dataDir, 'know-cache.jsonl');
  }

  _readSleepStateRaw() {
    return readJson(this.sleepFile, {
      sleeping: false,
      at: null,
      until: null,
      why: '',
      lastWokenAt: null, // 昼夜弧线起点（wakeUp 写入）
      fatigue: 0.1,      // 0~1 疲倦度
      energy: 0.9,       // 0~1 精力值
      sleepDebtHours: 0, // 7 日滚动睡眠债（正=欠觉，负=睡眠银行微储备，范围 [-2, 12]）
      inertia: 0         // 0~1 醒后睡眠惯性（起床气）
    });
  }

  /** 统一计算清醒态融合疲劳/精力（供常规读取与自动入睡前结算共用，保证稀疏读取与高频读取一致） */
  _computeAwakeStateAt(st, wakeMs, targetMs, arcEnd, { includeInertia = true } = {}) {
    const t = (targetMs - wakeMs) / Math.max(1, arcEnd - wakeMs);
    const awakeHours = Math.max(0, (targetMs - wakeMs) / 3600000);
    const residual = clamp01(st.wakeResidualFatigue ?? 0);
    const processS = 1 - (1 - residual) * Math.exp(-awakeHours / 18.2);
    const circadian = computeCircadianAlertness(targetMs);
    const debt = Math.max(-2, Math.min(12, Number(st.sleepDebtHours || 0)));
    const debtShift = debt > 0 ? Math.min(0.18, debt * 0.025) : Math.max(-0.06, debt * 0.02);
    const inertia = includeInertia ? computeSleepInertia(st, targetMs) : 0;
    const linearFatigue = clamp01(residual + (1 - residual) * clamp01(t));
    const blendedFatigue = clamp01(
      0.55 * linearFatigue + 0.45 * processS - 0.08 * circadian + debtShift + inertia * 0.15
    );
    return {
      fatigue: blendedFatigue,
      energy: Math.max(0.1, Math.min(0.95, 0.95 - blendedFatigue * 0.85)),
      inertia: Number(inertia.toFixed(3)),
      circadian: Number(circadian.toFixed(3)),
      sleepDebtHours: Number(debt.toFixed(2)),
    };
  }

  /** 按本地日历寻找不晚于 now 的最近一次凌晨 01:00（免疫夏令时 23h/25h 偏移） */
  _latestOneAmAnchor(arcEnd, now) {
    const anchor = new Date(arcEnd);
    anchor.setHours(1, 0, 0, 0);
    const approxDays = Math.max(0, Math.floor((now - anchor.getTime()) / 86400000));
    if (approxDays > 0) anchor.setDate(anchor.getDate() + approxDays);
    while (true) {
      const next = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1, 1, 0, 0, 0);
      if (next.getTime() <= now) anchor.setTime(next.getTime());
      else break;
    }
    while (anchor.getTime() > now) {
      anchor.setDate(anchor.getDate() - 1);
      anchor.setHours(1, 0, 0, 0);
    }
    return anchor.getTime();
  }

  getSleepState(now = Date.now()) {
    let st = this._readSleepStateRaw();
    if (st.sleeping && st.until) {
      const untilMs = Date.parse(st.until) || 0;
      if (untilMs > 0 && now >= untilMs) {
        // 到达自然醒时间：以预计醒来时刻结算苏醒与精力恢复，再继续补算醒后昼夜弧线
        st = this.wakeUp('natural', 'self', untilMs);
      } else {
        st.inertia = 0;
        return st;
      }
    }
    if (st.sleeping) {
      st.inertia = 0;
      return st;
    }

    // 昼夜弧线 + Borbély Process S/C 柔和融合（保留凌晨 1:00 自动入睡锚定，防止休眠过夜次日白天锁睡）
    let wakeMs = Date.parse(st.lastWokenAt) || Date.parse(st.at) || 0;
    if (wakeMs > 0) {
      let arcEnd = this._nextOneAm(wakeMs);
      let t = (now - wakeMs) / Math.max(1, arcEnd - wakeMs);
      if (t >= 1) {
        const sleepHours = 7;
        const durationMs = sleepHours * 3600000;
        const anchoredAtMs = this._latestOneAmAnchor(arcEnd, now);
        const anchoredUntilMs = anchoredAtMs + durationMs;
        // 自动入睡前先按 anchoredAtMs 结算清醒疲劳，避免稀疏读取导致入睡疲劳停留在早上的低值
        const preSleep = this._computeAwakeStateAt(st, wakeMs, anchoredAtMs, arcEnd, { includeInertia: false });
        st.fatigue = preSleep.fatigue;
        st.energy = preSleep.energy;
        st.circadian = preSleep.circadian;
        st.sleepDebtHours = preSleep.sleepDebtHours;
        st.inertia = 0;
        this.saveSleepState(st);

        const settled = this.putToSleep({
          durationHours: sleepHours,
          why: '昼夜节律到顶，自己犯困睡着了',
          atMs: anchoredAtMs
        });
        if (now < anchoredUntilMs) {
          settled.inertia = 0;
          return settled;
        }
        st = this.wakeUp('natural', 'self', anchoredUntilMs);
        wakeMs = Date.parse(st.lastWokenAt) || anchoredUntilMs;
        arcEnd = this._nextOneAm(wakeMs);
        t = (now - wakeMs) / Math.max(1, arcEnd - wakeMs);
      }

      // Borbély Process S（清醒稳态睡压，τ_wake = 18.2h，从醒后残余疲劳 wakeResidualFatigue 接续累算）
      const metrics = this._computeAwakeStateAt(st, wakeMs, now, arcEnd, { includeInertia: true });
      const prevFatigue = Number(st.fatigue || 0);
      const prevEnergy = Number(st.energy || 0);
      st.fatigue = metrics.fatigue;
      st.energy = metrics.energy;
      st.inertia = metrics.inertia;
      st.circadian = metrics.circadian;
      st.sleepDebtHours = metrics.sleepDebtHours;
      if (Math.abs(st.fatigue - prevFatigue) >= 0.01 || Math.abs(st.energy - prevEnergy) >= 0.01) {
        this.saveSleepState(st);
      }
    } else {
      st.inertia = computeSleepInertia(st, now);
    }
    return st;
  }

  /** 醒来之后的下一个凌晨 1:00；距醒来不足 4 小时（半夜刚醒）时顺延到次日 1 点，避免弧线过短瞬间满值 */
  _nextOneAm(wakeMs) {
    const target = new Date(wakeMs);
    target.setHours(1, 0, 0, 0);
    if (target.getTime() <= wakeMs) target.setDate(target.getDate() + 1);
    if (target.getTime() - wakeMs < 4 * 3600000) target.setDate(target.getDate() + 1);
    return target.getTime();
  }

  saveSleepState(st) {
    writeJson(this.sleepFile, st);
  }

  /** 让她睡下。幂等：同一周期内重复哄睡不叠加、不重置计时 */
  putToSleep({ durationHours = 7, why = '困了，沉入深海睡一觉', source = 'self', atMs = Date.now() } = {}) {
    const st = this._readSleepStateRaw();
    if (st.sleeping) {
      st.lastWriter = `${source}（重复，已忽略）`;
      this.saveSleepState(st);
      return st;
    }
    const startMs = Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
    const safeHours = (Number.isFinite(Number(durationHours)) && Number(durationHours) > 0) ? Number(durationHours) : 7;
    const until = new Date(startMs + safeHours * 3600000).toISOString();
    st.sleeping = true;
    st.at = new Date(startMs).toISOString();
    st.until = until;
    st.why = why;
    st.cycleId = `cyc_${startMs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    st.settleId = null;
    st.lastWriter = source;
    st.inertia = 0;
    this.saveSleepState(st);
    return st;
  }

  /** 醒来结算疲劳、睡债与起床气惯性。幂等：settleId=当前周期 cycleId（兼容旧数据回退 at） */
  wakeUp(reason = 'woken_by_call', source = 'self', now = Date.now()) {
    const st = this._readSleepStateRaw();
    if (!st.sleeping) return st;
    const wokeMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const cycleKey = st.cycleId || st.at;
    if (st.settleId && st.settleId === cycleKey) {
      st.sleeping = false;
      st.lastWriter = `${source}（重复唤醒，沿用上次结算）`;
      this.saveSleepState(st);
      return st;
    }

    const sleptMs = Math.max(0, wokeMs - (Date.parse(st.at) || wokeMs));
    const sleptHours = sleptMs / 3600000;

    // Borbély 睡眠清除：τ_sleep = 4.2h 指数清除睡压（睡满 7h 完整夜觉则彻底清零，短小憩保留真实残余疲劳）；
    // 同时更新 7 日滚动睡眠债（基线与默认 7.0h 自动入睡对齐，避免永久慢性漂移）
    const clearance = Math.max(1 - Math.exp(-sleptHours / 4.2), Math.min(1, sleptHours / 7));
    const residualFatigue = clamp01(Number(st.fatigue || 0) * Math.max(0, 1 - clearance));
    st.wakeResidualFatigue = Number(residualFatigue.toFixed(4));
    st.fatigue = residualFatigue;
    st.energy = Math.max(0.1, Math.min(0.95, 0.95 - residualFatigue * 0.85));

    const prevDebt = Number(st.sleepDebtHours || 0);
    // 只有持续 >= 1.5h 的主睡眠周期才结算睡债（短小憩仅小幅偿还，不误记欠觉）
    const nextDebt = sleptHours >= 1.5
      ? (prevDebt * 0.82 + (7.0 - sleptHours) * 0.65)
      : (prevDebt - sleptHours * 0.35);
    st.sleepDebtHours = Number(Math.max(-2, Math.min(12, nextDebt)).toFixed(2));

    st.sleeping = false;
    st.wokenReason = reason;
    st.lastWokenAt = new Date(wokeMs).toISOString();
    st.settleId = cycleKey;
    st.inertia = computeSleepInertia(st, wokeMs);
    st.lastWriter = `${source}(${reason}, 睡了 ${sleptHours.toFixed(1)}h)`;
    this.saveSleepState(st);
    return st;
  }

  accrueFatigue() {
    return this.getSleepState();
  }

  recordSilence({ chatKey, who, rawText = '', why = '傲娇不想理' }) {
    const st = this.getSleepState();
    const record = {
      at: new Date().toISOString(),
      chatKey,
      who,
      rawText: String(rawText).slice(0, 160),
      why,
      stateSnapshot: {
        sleeping: st.sleeping,
        fatigue: st.fatigue,
        energy: st.energy
      }
    };

    try {
      fs.mkdirSync(path.dirname(this.silenceFile), { recursive: true });
      fs.appendFileSync(this.silenceFile, JSON.stringify(record) + '\n', 'utf8');
    } catch {}
  }
}

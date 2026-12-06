// src/mind/life.js
// 自主生命节律与日常行为中枢
// 包含：昼夜睡眠疲劳模型、真实的沉默权与静默留痕、生词查证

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

export class LifeEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.sleepFile = path.join(this.dataDir, 'sleep.json');
    this.silenceFile = path.join(this.dataDir, 'silence.jsonl');
    this.knowCacheFile = path.join(this.dataDir, 'know-cache.jsonl');
  }

  // ── 睡眠与疲劳度模型 (Sleep & Fatigue) ────────────────────────────────────
  // 2026-11-04 改回纯时间驱动（用户定版）：疲劳/精力只由"醒来时刻 → 次日凌晨 1 点"
  // 的时间弧线决定，说话回合不再额外加速。聊多聊少、聊不聊都不影响涨落速度。
  _readSleepStateRaw() {
    return readJson(this.sleepFile, {
      sleeping: false,
      at: null,
      until: null,
      why: '',
      lastWokenAt: null, // 昼夜弧线起点（wakeUp 写入）
      fatigue: 0.1, // 0~1 疲倦度
      energy: 0.9   // 0~1 精力值
    });
  }

  getSleepState() {
    const st = this._readSleepStateRaw();
    if (st.sleeping && st.until) {
      const now = Date.now();
      const untilMs = Date.parse(st.until) || 0;
      if (untilMs > 0 && now >= untilMs) {
        // 到达自然醒时间：自动结算苏醒与精力恢复，解除死锁
        return this.wakeUp('natural');
      }
      return st;
    }
    // 昼夜弧线：醒来 0% → 次日凌晨 1:00 满值（线性），精力反向。每次读取即时计算。
    const wakeMs = Date.parse(st.lastWokenAt) || Date.parse(st.at) || 0;
    if (wakeMs > 0) {
      const arcEnd = this._nextOneAm(wakeMs);
      const t = (Date.now() - wakeMs) / Math.max(1, arcEnd - wakeMs);
      const timeFatigue = Math.max(0, Math.min(1, t));
      const prevFatigue = Number(st.fatigue || 0);
      const prevEnergy = Number(st.energy || 0);
      st.fatigue = timeFatigue;
      st.energy = Math.max(0.1, Math.min(0.95, 0.95 - st.fatigue * 0.85));
      // 疲劳到顶：自己沉入深海入睡（与面板哄睡同一状态，睡满 7 小时自然醒）
      if (st.fatigue >= 1) {
        return this.putToSleep({ durationHours: 7, why: '昼夜节律到顶，自己犯困睡着了' });
      }
      // 变化满 1% 才落盘，避免每条消息都触发写盘
      if (Math.abs(st.fatigue - prevFatigue) >= 0.01 || Math.abs(st.energy - prevEnergy) >= 0.01) {
        this.saveSleepState(st);
      }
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

  /** 让她睡下。幂等：同一周期内重复哄睡（面板连点/她自己开口与自动入睡撞车）不叠加、不重置计时 */
  putToSleep({ durationHours = 7, why = '困了，沉入深海睡一觉', source = 'self' } = {}) {
    const st = this._readSleepStateRaw();
    if (st.sleeping) {
      // 已在睡：只留痕不覆盖，保证 at/until（=结算基准）不被第二次调用漂移
      st.lastWriter = `${source}（重复，已忽略）`;
      this.saveSleepState(st);
      return st;
    }
    const now = Date.now();
    const until = new Date(now + durationHours * 3600000).toISOString();
    st.sleeping = true;
    st.at = new Date(now).toISOString();
    st.until = until;
    st.why = why;
    st.cycleId = `cyc_${now.toString(36)}`; // 幂等戳：结算/恢复事件都以它去重
    st.lastWriter = source;
    this.saveSleepState(st);
    return st;
  }

  /** 醒来结算疲劳与精神。幂等：settleId=入睡时刻，同一周期重复唤醒不会二次扣/抬 */
  wakeUp(reason = 'woken_by_call', source = 'self') {
    const st = this._readSleepStateRaw();
    if (!st.sleeping) return st;
    if (st.settleId && st.settleId === st.at) {
      // 这一周期已经结算过（重启后定时器与面板同时补叫的竞态），直接翻面不再重算
      st.sleeping = false;
      st.lastWriter = `${source}（重复唤醒，沿用上次结算）`;
      this.saveSleepState(st);
      return st;
    }

    const sleptMs = Math.max(0, Date.now() - (Date.parse(st.at) || Date.now()));
    const sleptHours = sleptMs / 3600000;

    // 睡满 7 小时疲劳清零；睡 2 小时按比例打折
    st.fatigue = Math.max(0, Number(st.fatigue || 0) * (1 - Math.min(1, sleptHours / 7)));
    // 精力恢复
    const recoveredEnergy = Math.min(0.95, 0.4 + (sleptHours / 7) * 0.55);
    st.energy = Math.max(Number(st.energy || 0.1), recoveredEnergy);

    st.sleeping = false;
    st.wokenReason = reason;
    st.lastWokenAt = new Date().toISOString();
    st.settleId = st.at; // 结算完成的凭据（= 本周期入睡时刻）
    st.lastWriter = `${source}(${reason}, 睡了 ${sleptHours.toFixed(1)}h)`;
    this.saveSleepState(st);
    return st;
  }

  /** 回合钩子（2026-11-04 改回纯时间驱动）：说话不再额外加疲劳，只按钟点刷新一次状态。
   *  保留此方法是为了不打断 mind.afterResponse 的调用链，内部已无累加逻辑。 */
  accrueFatigue() {
    return this.getSleepState();
  }

  // ── 沉默权与静默留痕 (Silence Trace) ──────────────────────────────────────
  /**
   * 记录一次选择沉默的原因
   * @param {Object} params
   * @param {string} params.chatKey 会话
   * @param {string} params.who 发言人
   * @param {string} params.rawText 对方说的话 (截断160字)
   * @param {string} params.why 为什么不接
   */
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

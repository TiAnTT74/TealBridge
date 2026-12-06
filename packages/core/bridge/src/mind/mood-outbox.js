// src/mind/mood-outbox.js
// 心情出口：把「此刻的 PAD 心情 + 安心度」写成桌宠能读的小文件。
//
// 为什么要单独写一份，而不是让桌宠直接读 mood-layers.json：
//  1. 那个文件是 qq-bridge 的内部状态，字段随时可能变（L1/L2/L3/owner 多层），
//     让桌宠去解析它等于把内部结构变成对外契约；
//  2. 桌宠真正需要的只有三个数 + 安心度，写一份扁平的、稳定的格式更省事；
//  3. 这份文件可以随时改，不影响任何既有逻辑。
//
// 两个文件都会写（同一份内容，不同路径）：
//  - <bridge data>/pet-mood.json          ：给源版桌宠（默认找这里）
//  - <pet 数据目录>/pet-mood-live.json    ：给 exe 版桌宠（写在自己的数据目录，最稳）
//
// 写入策略：值没变就不写盘（心情是慢变量，避免无谓 IO）。

import fs from 'node:fs';
import path from 'node:path';

export class MoodOutbox {
  constructor(options = {}) {
    this.targets = [];
    const extra = Array.isArray(options.targets) ? options.targets : [];
    for (const p of extra) {
      if (typeof p === 'string' && p.trim()) this.targets.push(path.resolve(p.trim()));
    }
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : '';
    this.intervalMs = Math.max(5000, Number(options.intervalMs) || 15000);
    this.log = options.log || (() => {});
    this.mind = options.mind || null;
    this._timer = null;
    this._lastSig = '';
    this._lastWriteAt = 0;
  }

  /** 计算当前该写什么；返回 null 表示此刻不写（比如心智被暂停）。 */
  _snapshot() {
    if (!this.mind) return null;
    let st;
    try {
      st = this.mind.mood.decay(this.mind.mood.load());
    } catch {
      return null;
    }
    if (!st || !st.L1) return null;
    const off = this.mind.isPaused ? 'paused' : 'active';
    let sleeping = false;
    try {
      sleeping = !!this.mind.life.getSleepState().sleeping;
    } catch {}
    const round = (v) => Math.round(Number(v) * 100) / 100;
    return {
      schema: 1,
      at: new Date().toISOString(),
      P: round(st.L1.P),
      A: round(st.L1.A),
      D: round(st.L1.D),
      L2: { P: round(st.L2?.P), A: round(st.L2?.A), D: round(st.L2?.D) },
      L3: { P: round(st.L3?.P), A: round(st.L3?.A), D: round(st.L3?.D) },
      safety: round(st.owner?.safety),
      care: round(st.owner?.care),
      sleeping,
      state: off,
      source: 'qq-bridge'
    };
  }

  _paths() {
    const out = [...this.targets];
    if (this.dataDir) out.push(path.join(this.dataDir, 'pet-mood.json'));
    return [...new Set(out)];
  }

  tick(force = false) {
    const snap = this._snapshot();
    if (!snap) return false;
    // 只关心会改变动画选择的字段；其余变化不必触发写盘
    const sig = `${Math.round(snap.P)}|${Math.round(snap.A)}|${Math.round(snap.D)}|${snap.sleeping}|${snap.state}`;
    if (!force && sig === this._lastSig) return false;

    const body = JSON.stringify(snap, null, 2);
    let wrote = 0;
    for (const file of this._paths()) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, body, 'utf8');
        fs.renameSync(tmp, file);
        wrote += 1;
      } catch {
        // 目标目录不可写（比如桌宠装在别处）不该影响桥接：静默跳过
      }
    }
    if (wrote) {
      this._lastSig = sig;
      this._lastWriteAt = Date.now();
    }
    return wrote > 0;
  }

  start() {
    if (this._timer) return;
    const first = this.tick(true);
    this.log(`[mood-outbox] 已启动（每 ${Math.round(this.intervalMs / 1000)}s 检查一次）`
      + `${first ? '，首包已写出' : '，首包未写（无心情数据或目标不可写）'}`
      + `，目标 ${this._paths().length} 处`);
    this._timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        this.log(`[mood-outbox] 写盘异常: ${e?.message ?? e}`);
      }
    }, this.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}

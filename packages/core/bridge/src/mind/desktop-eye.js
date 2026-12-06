// src/mind/desktop-eye.js
// 桌面眼：把桌宠「主动识屏」的结果读进来，让 QQ 上的哈基米知道自己此刻在不在桌面上。
//
// 设计边界（非常重要）：
//  - 只用「读日志」这一种方式，不改桌宠、不抓屏、不调模型；桌宠关了这里就自然静默。
//  - 她不是持续"看着"屏幕，只是被拍了一下。所有措辞都必须体现"偶尔瞥一眼"，不能写成"一直盯着"。
//  - 识屏原文带着桌宠自己的人格口吻（"我在你桌面上呢，哇…"），这里只取事实部分，
//    绝不当成哈基米自己说的话原样塞进群聊提示词，避免她把桌宠的台词复述出去。
//
// 在线判定两条尺度（都是"日志多久没更新"，桌宠运行时会定时写心跳行）：
//  - 说话尺度（默认 2 分钟）：只在这么近有动静时，才允许她说"我在桌面上"。
//  - 控制台尺度（默认 10 分钟）：按钮、状态展示用，容忍短暂重启。

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_LOG_DIR = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'),
  'dsh-pet-standalone-webm-chat'
);

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),(\d{3})\s+INFO\s+主动识屏回复全文:\s*前台进程=(.*?)\s+活动=(.*?)\s*\|\s*([\s\S]*)$/;
const TAIL_BYTES = 512 * 1024;

function parseTs(dateStr, ms) {
  const t = Date.parse(`${dateStr.replace(' ', 'T')}.${ms}`);
  return Number.isFinite(t) ? t : 0;
}

export class DesktopEye {
  constructor(options = {}) {
    // 显式配置了才固定目录；留空则按名字前缀自动发现（见 _logDirs）。
    this.logDir = String(options.logDir || '').trim() || null;
    this.onlineWindowMs = (Number(options.onlineWindowMin) || 10) * 60000;
    this.speechWindowMs = (Number(options.speechWindowMin) || 2) * 60000;
    this.lookFreshMs = (Number(options.lookFreshMin) || 30) * 60000;
    this.stateFile = options.stateFile || null;
    this.log = options.log || (() => {});
    this.disabled = options.enabled === false;

    this._dirsCache = null;
    this._dirsCacheAt = 0;
    this._state = this._load();
    this._cache = null;
    this._cacheAt = 0;
  }

  _load() {
    const base = { forcedRoomUntil: 0, lastPhase: null, lastPhaseAt: 0 };
    if (!this.stateFile) return base;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return { ...base, ...raw };
    } catch {
      return base;
    }
  }

  _save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this._state, null, 2), 'utf8');
    } catch {}
  }

  /** 最新的一份桌宠日志（按修改时间，跨所有候选目录找） */
  _newestLog() {
    let best = null;
    for (const dir of this._logDirs()) {
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((f) => /^pet-\d+\.log$/.test(f));
      } catch {
        continue; // 目录不存在：跳过，不算错误
      }
      for (const name of names) {
        const file = path.join(dir, name);
        try {
          const st = fs.statSync(file);
          if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs, size: st.size };
        } catch {}
      }
    }
    return best;
  }

  /**
   * 候选日志目录。
   *
   * 桌宠有两套数据目录名：源码版是 ``dsh-pet-standalone``，打包版是
   * ``dsh-pet-standalone-webm-chat`` 之类的带变体后缀的名字。以前这里只认
   * 写死的旧名字，换成源码版跑之后就永远读不到日志、状态卡在"在房间里"。
   * 改为：显式配置的目录优先，其余按名字前缀扫描 AppData/Roaming。
   */
  _logDirs() {
    if (this._dirsCache && Date.now() - this._dirsCacheAt < 30000) return this._dirsCache;
    const out = [];
    if (this.logDir) out.push(this.logDir);
    const roaming = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
    try {
      for (const name of fs.readdirSync(roaming)) {
        if (!/^dsh-pet-standalone/.test(name)) continue;
        const full = path.join(roaming, name);
        try {
          if (!fs.statSync(full).isDirectory()) continue;
        } catch {
          continue;
        }
        if (!out.includes(full)) out.push(full);
      }
    } catch {}
    this._dirsCache = out;
    this._dirsCacheAt = Date.now();
    return out;
  }

  /** 从日志尾部找最近一次识屏结果；顺带返回日志自身的最后写入时间 */
  _readTail(info) {
    const out = { mtimeMs: info.mtimeMs, lastLook: null };
    let text = '';
    try {
      const size = info.size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      const fd = fs.openSync(info.file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, start);
      } finally {
        fs.closeSync(fd);
      }
      text = buf.toString('utf8');
      if (start > 0) {
        // 起始行可能被切断，丢掉第一行
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      }
    } catch {
      return out;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = LINE_RE.exec(lines[i].trim());
      if (!m) continue;
      const at = parseTs(m[1], m[2]);
      out.lastLook = {
        at,
        process: String(m[3] || '').trim(),
        activity: String(m[4] || '').trim(),
        reply: String(m[5] || '').trim()
      };
      break;
    }
    return out;
  }

  /**
   * 当前状态。
   * phase: 'desktop'（她在桌面上）/ 'room'（回房间了）/ 'unknown'（从来没连过）
   */
  getStatus(nowMs = Date.now()) {
    const base = { phase: 'unknown', running: false, lastLook: null, justArrived: false, justLeft: false, forcedRoom: false };
    if (this.disabled) return { ...base, forcedRoom: this._isForcedRoom(nowMs) };

    // 2 秒内复用，避免一次提示词组装里反复读盘
    if (this._cache && nowMs - this._cacheAt < 2000) return this._cache;

    const info = this._newestLog();
    let status = { ...base };

    if (info) {
      const tail = this._readTail(info);
      const quietMs = Math.max(0, nowMs - tail.mtimeMs);
      status.running = quietMs <= this.onlineWindowMs;
      status.quietMs = quietMs;
      if (tail.lastLook && nowMs - tail.lastLook.at <= this.lookFreshMs) {
        status.lastLook = tail.lastLook;
      }
      if (quietMs <= this.speechWindowMs) status.phase = 'desktop';
      else if (quietMs > this.onlineWindowMs) status.phase = 'room';
      else status.phase = 'unknown'; // 中间地带：既不宣称在桌面，也不宣称已回去
    } else {
      status.phase = 'room';
    }

    // 手动「回房间」压制期：优先级最高
    if (this._isForcedRoom(nowMs)) {
      status.forcedRoom = true;
      status.phase = 'room';
    }

    // 过渡：只在发生切换的头几分钟提示一次，之后不再重复
    const prev = this._state.lastPhase;
    if (prev !== status.phase && status.phase !== 'unknown') {
      const arrived = status.phase === 'desktop';
      status.justArrived = arrived;
      status.justLeft = !arrived;
      this._state.lastPhase = status.phase;
      this._state.lastPhaseAt = nowMs;
      this._save();
    } else if (status.phase === 'desktop' && prev === 'desktop') {
      // 保持"刚到位"的余韵 5 分钟
      status.justArrived = nowMs - (this._state.lastPhaseAt || 0) < 5 * 60000;
    } else if (status.phase === 'room' && prev === 'room') {
      status.justLeft = nowMs - (this._state.lastPhaseAt || 0) < 5 * 60000;
    }

    this._cache = status;
    this._cacheAt = nowMs;
    return status;
  }

  _isForcedRoom(nowMs) {
    const until = Number(this._state.forcedRoomUntil) || 0;
    return until > nowMs;
  }

  /** 控制台「回房间」：压制一段时间，期间任何心跳都不算数 */
  forceRoom(minutes = 30, nowMs = Date.now()) {
    this._state.forcedRoomUntil = nowMs + Math.max(1, Number(minutes) || 30) * 60000;
    this._save();
    this._cache = null;
    return this._state.forcedRoomUntil;
  }

  /** 撤销「回房间」压制 */
  clearForceRoom() {
    this._state.forcedRoomUntil = 0;
    this._save();
    this._cache = null;
  }

  /** 把识屏原文里的事实部分抽出来（去掉桌宠自己的人格开场） */
  static summarizeLook(look) {
    if (!look) return '';
    let reply = String(look.reply || '')
      .replace(/^[^，。！？]{0,12}你桌面上呢[，,]?/, '')
      .replace(/^[^，。！？]{0,10}桌面上呢[，,]?/, '')
      .trim();
    if (!reply) reply = String(look.reply || '').trim();
    // 去掉句尾标点，由调用方自己收尾，避免"…呀？。"
    return reply.replace(/[。！？!?，,、；;：:]+$/, '');
  }

  /** 注入提示词的一段话（她说"我在不在桌面"时用） */
  renderPromptLine(nowMs = Date.now()) {
    const st = this.getStatus(nowMs);
    if (st.phase === 'room') {
      if (st.justLeft) {
        return '【你现在在哪】你刚从主人的桌面上被收起来，回到房间里了。这件事刚发生，聊天时可以自然带一句（不用郑重宣布）。';
      }
      return '';
    }
    if (st.phase !== 'desktop') return '';

    const parts = [];
    parts.push(st.justArrived
      ? '【你现在在哪】你刚从房间里出来，被主人摆到了他的电脑桌面上。'
      : '【你现在在哪】你此刻在主人的电脑桌面上（不在房间里）。');

    const look = st.lastLook;
    if (look) {
      const desc = DesktopEye.summarizeLook(look);
      const ageMin = Math.round((nowMs - look.at) / 60000);
      const when = ageMin <= 1 ? '刚才' : `${ageMin} 分钟前`;
      const proc = look.process ? `（前台是 ${look.process.replace(/\.exe$/i, '')}）` : '';
      parts.push(
        `你${when}瞥了一眼屏幕${proc}：${desc}。` +
        '注意：这只是偶尔瞥一眼，不是你在一直盯着看——别提"我一直看着你"这种话，也不要把屏幕上的细节说得比这更具体。'
      );    } else {
      parts.push('（你还没看清屏幕上是什么，别凭空描述主人在做什么。）');
    }
    return parts.join('\n');
  }
}

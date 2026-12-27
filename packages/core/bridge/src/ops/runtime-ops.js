// src/ops/runtime-ops.js
// A8 + B6 · 运行期工程可观测与守卫中枢：
//   1. InjectBillTracker：逐段审计每次发送给模型的提示词 `【...】` 段落分布及无标题散行字数
//   2. ToolHealthTracker：记录工具连续失败与模型空/截断（finish=length）次数，>=2 warn, >=3 degraded
//   3. PrivacyLock：HTTP 423 排障/隐私锁（开启期间阻断识屏/桌宠敏感信息透出）
//   4. DrainController：POST /admin/drain 优雅排空（停止接新唤醒，等待在途回合完成后落盘退出）

import fs from 'node:fs';
import path from 'node:path';
import { classifyDiagnosticError } from './diagnostics-zip.js';

/** 解析提示词各 `【标题】` 段落体积及无标题散行体积。 */
export function computePromptBill(promptText) {
  const src = String(promptText || '');
  const sections = [];
  let currentTitle = '__untitled__';
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (!body) return;
    sections.push({ title: currentTitle, chars: body.length });
    buf = [];
  };
  for (const line of src.split('\n')) {
    const m = /^\s*(【[^】\n]{1,36}】)/.exec(line);
    if (m) {
      flush();
      currentTitle = m[1];
      buf.push(line);
    } else {
      buf.push(line);
    }
  }
  flush();
  const untitledChars = sections
    .filter((s) => s.title === '__untitled__')
    .reduce((sum, s) => sum + s.chars, 0);
  return {
    totalChars: src.length,
    untitledChars,
    sectionCount: sections.filter((s) => s.title !== '__untitled__').length,
    sections,
  };
}

export function createInjectBillTracker({ maxHistory = 40 } = {}) {
  const history = [];
  function record({ chatKey = '', promptText = '', at = Date.now() } = {}) {
    const bill = computePromptBill(promptText);
    const entry = { at, chatKey: String(chatKey || ''), ...bill };
    history.push(entry);
    if (history.length > maxHistory) history.shift();
    return entry;
  }
  function summary() {
    const latest = history[history.length - 1] || null;
    const avgChars = history.length
      ? Math.round(history.reduce((s, x) => s + x.totalChars, 0) / history.length)
      : 0;
    const maxUntitled = history.reduce((m, x) => Math.max(m, x.untitledChars || 0), 0);
    return { count: history.length, avgChars, maxUntitled, latest, recent: history.slice(-10) };
  }
  return { record, summary };
}

export function createToolHealthTracker({ dataDir, log = () => {} } = {}) {
  const streaks = new Map(); // name -> { consecutiveFails, totalCalls, totalFails, lastError, lastAt, status }
  const modelAnomalies = []; // { at, key, reason, finishReason }
  const file = dataDir ? path.join(dataDir, 'toolhealth.jsonl') : '';

  function appendEvent(ev) {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(ev) + '\n', 'utf8');
    } catch {}
  }

  function report(name, ok, error = '') {
    const k = String(name || 'unknown');
    const cur = streaks.get(k) || { name: k, consecutiveFails: 0, totalCalls: 0, totalFails: 0, lastError: '', lastErrorCategory: 'none', lastAt: 0, status: 'ok' };
    cur.totalCalls += 1;
    cur.lastAt = Date.now();
    if (ok) {
      cur.consecutiveFails = 0;
      cur.status = 'ok';
      cur.lastError = '';
      cur.lastErrorCategory = 'none';
    } else {
      cur.consecutiveFails += 1;
      cur.totalFails += 1;
      cur.lastError = String(error || '').slice(0, 160);
      cur.lastErrorCategory = classifyDiagnosticError(error);
      cur.status = cur.consecutiveFails >= 3 ? 'bad' : (cur.consecutiveFails >= 2 ? 'warn' : 'ok');
      appendEvent({ at: cur.lastAt, type: 'tool_fail', name: k, streak: cur.consecutiveFails, status: cur.status, errorCategory: cur.lastErrorCategory });
      if (cur.consecutiveFails >= 2) {
        log(`[tool-health] 工具 ${k} 连续失败 ${cur.consecutiveFails} 次（${cur.status}，category=${cur.lastErrorCategory}）`);
      }
    }
    streaks.set(k, cur);
    return cur;
  }

  /** B6：记录模型空回复或 finishReason=length（推理预算吃满被截断导致零输出） */
  function reportModelAnomaly({ key = '', reason = '', finishReason = '', emptyOutput = false } = {}) {
    const ev = {
      at: Date.now(),
      type: 'model_anomaly',
      key: String(key || ''),
      reason: String(reason || ''),
      reasonCategory: classifyDiagnosticError(reason),
      finishReason: String(finishReason || ''),
      emptyOutput: !!emptyOutput,
    };
    modelAnomalies.push(ev);
    if (modelAnomalies.length > 50) modelAnomalies.shift();
    appendEvent({ at: ev.at, type: ev.type, reasonCategory: ev.reasonCategory, finishReason: ev.finishReason, emptyOutput: ev.emptyOutput });
    log(`⚠️ [model-health] ${ev.key || 'session'} 异常完成（category=${ev.reasonCategory || ev.finishReason || '?'}，empty=${ev.emptyOutput}）`);
    return ev;
  }

  function snapshot() {
    const tools = [...streaks.values()];
    const degraded = tools.filter((t) => t.status === 'bad' || t.status === 'warn');
    return {
      ok: !tools.some((t) => t.status === 'bad'),
      degradedCount: degraded.length,
      tools,
      modelAnomalies: modelAnomalies.slice(-10),
    };
  }

  /** 专供脱敏诊断包导出的结构化快照：严禁包含自由错误文本、会话键或业务详情 */
  function diagSnapshot() {
    const tools = [...streaks.values()].map((t) => ({
      name: t.name,
      status: t.status,
      consecutiveFails: t.consecutiveFails,
      totalCalls: t.totalCalls,
      totalFails: t.totalFails,
      lastAt: t.lastAt,
      lastErrorCategory: t.status === 'ok' && t.consecutiveFails === 0 ? 'none' : (t.lastErrorCategory || 'none'),
    }));
    const degraded = tools.filter((t) => t.status === 'bad' || t.status === 'warn');
    return {
      ok: !tools.some((t) => t.status === 'bad'),
      degradedCount: degraded.length,
      tools,
      modelAnomalies: modelAnomalies.slice(-10).map((ev) => ({
        at: ev.at,
        type: ev.type,
        reasonCategory: ev.reasonCategory || classifyDiagnosticError(ev.reason),
        finishReason: ev.finishReason || '',
        emptyOutput: Boolean(ev.emptyOutput),
      })),
    };
  }

  return { report, reportModelAnomaly, snapshot, diagSnapshot };
}

export function createPrivacyLock() {
  let state = { locked: false, reason: '', lockedAt: 0, untilAt: 0 };

  function isLocked(now = Date.now()) {
    if (!state.locked) return false;
    if (state.untilAt > 0 && now >= state.untilAt) {
      state = { locked: false, reason: '', lockedAt: 0, untilAt: 0 };
      return false;
    }
    return true;
  }

  function lock(reason = '用户已开启隐私排障锁', ttlMinutes = 60, now = Date.now()) {
    const mins = Math.max(0, Number(ttlMinutes) || 0);
    state = {
      locked: true,
      reason: String(reason || '隐私排障锁定中').slice(0, 120),
      lockedAt: now,
      untilAt: mins > 0 ? now + mins * 60000 : 0,
    };
    return status();
  }

  function unlock() {
    state = { locked: false, reason: '', lockedAt: 0, untilAt: 0 };
    return status();
  }

  function status(now = Date.now()) {
    const locked = isLocked(now);
    return { ...state, locked };
  }

  function rejectIfLocked(sendJson, now = Date.now()) {
    if (!isLocked(now)) return false;
    sendJson({ ok: false, error: '当前处于隐私排障锁定（HTTP 423）', reason: state.reason, untilAt: state.untilAt }, 423);
    return true;
  }

  return { isLocked, lock, unlock, status, rejectIfLocked };
}

export function createDrainController({ log = () => {} } = {}) {
  let draining = false;
  let drainStartedAt = 0;
  let drainReason = '';

  function begin(reason = 'admin drain') {
    if (!draining) {
      draining = true;
      drainStartedAt = Date.now();
      drainReason = String(reason || 'admin drain');
      log(`[drain] 进入优雅排空模式：${drainReason}`);
    }
    return status();
  }

  async function execute({ getActiveCount = () => 0, onFlush = async () => {}, onExit = () => {}, timeoutMs = 15000 } = {}) {
    begin('admin drain');
    const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 15000);
    while (Date.now() < deadline) {
      const active = Number(getActiveCount() || 0);
      if (active <= 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    try { await onFlush(); } catch {}
    const waitedMs = Date.now() - drainStartedAt;
    const remaining = Number(getActiveCount() || 0);
    log(`[drain] 排空完成（等待 ${waitedMs}ms，剩余在途 ${remaining}）`);
    if (typeof onExit === 'function') setTimeout(onExit, 300);
    return { ok: true, waitedMs, remaining };
  }

  function status() {
    return { draining, startedAt: drainStartedAt, reason: drainReason };
  }

  return { begin, execute, status, isDraining: () => draining };
}

// src/mind/bridge-file.js
// 纯文件 IPC 通道适配器 (对接桌面面板「月盒 MoonBox」)
// 协议：通过 <dataDir>/bridge/in 与 out 目录以原子文件方式进行指令与数据交换，零侵入宿主

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ALLOWED_ACTIONS = new Set([
  'sleepStatus',
  'sleepAct',
  'unlock',
  'console',
  'heartbeat',
  'boundary',
  'status'
]);

const MAX_BYTES = 128 * 1024;
const STALE_MS = 10 * 60 * 1000;
const KEEP_OUT = 200;

function readOrGenerateKey(dir) {
  const f = path.join(dir, 'key.txt');
  try {
    const v = fs.readFileSync(f, 'utf8').trim();
    if (v) return v;
  } catch {}
  const v = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(f, v + '\n', 'utf8');
  } catch {}
  return v;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function createFileBridge(options = {}) {
  const dataDir = options.dataDir || options.bridgeDir || path.resolve(process.cwd(), 'data');
  const mind = options.mind || options.mindOrchestrator;
  const log = options.log || (() => {});
  const intervalMs = options.intervalMs || 1500;

  const dir = path.join(dataDir, 'bridge');
  const inDir = path.join(dir, 'in');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const key = readOrGenerateKey(dir);

  let stopped = false;
  let timer = null;
  let busy = false;
  let lastHandledAt = 0; // 最近一次真正处理外部指令的时间，供「是否已连接」判定

  async function dispatch({ action, body = {} }) {
    if (action === 'status') {
      const sleep = mind.life.getSleepState();
      const mood = mind.mood.load();
      return {
        ok: true,
        sleeping: sleep.sleeping,
        fatigue: sleep.fatigue,
        energy: sleep.energy,
        L1: mood.L1,
        L2: mood.L2,
        L3: mood.L3,
        safety: mood.owner.safety
      };
    }
    if (action === 'sleepStatus') {
      return { ok: true, data: mind.life.getSleepState() };
    }
    if (action === 'sleepAct') {
      if (body.act === 'sleep') mind.life.putToSleep({ durationHours: body.hours || 7, source: '面板' });
      else if (body.act === 'wake') mind.life.wakeUp('panel_wake', '面板');
      return { ok: true, data: mind.life.getSleepState() };
    }
    if (action === 'console') {
      const mood = mind.mood.load();
      return {
        ok: true,
        mood
      };
    }
    return { ok: true };
  }

  async function handleOne(name) {
    const src = path.join(inDir, name);
    let cmd = null;
    try {
      const st = fs.statSync(src);
      if (st.size > MAX_BYTES) throw new Error('指令过大');
      cmd = JSON.parse(fs.readFileSync(src, 'utf8'));
      lastHandledAt = Date.now();
    } catch {
      try { fs.unlinkSync(src); } catch {}
      return;
    }

    const id = String(cmd?.id || name.replace(/\.json$/i, ''));
    const out = { id, at: Date.now(), ok: false };

    try {
      if (String(cmd?.key || '') !== key) throw new Error('密钥不匹配');
      const at = Number(cmd?.at || 0);
      if (!at || Math.abs(Date.now() - at) > STALE_MS) throw new Error('指令已过期');
      const action = String(cmd?.action || '');
      if (!ALLOWED_ACTIONS.has(action)) throw new Error(`未授权的指令：${action}`);

      const data = await dispatch({ action, body: cmd?.body || {} });
      out.ok = data?.ok !== false;
      out.data = data ?? null;
    } catch (e) {
      out.ok = false;
      out.message = String(e?.message ?? e);
      try { log(`[文件通道] 指令 ${id} 失败: ${out.message}`); } catch {}
    }

    try { writeAtomic(path.join(outDir, `${id}.json`), JSON.stringify(out)); } catch {}
    try { fs.unlinkSync(src); } catch {}
  }

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      let names = [];
      try {
        names = fs.readdirSync(inDir).filter((f) => f.endsWith('.json')).sort().slice(0, 5);
      } catch {}
      for (const n of names) {
        if (stopped) break;
        await handleOne(n);
      }
    } catch {} finally {
      busy = false;
    }
  }

  timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  try { timer.unref?.(); } catch {}

  // 「已连接」的证据不是「目录建好了」（建目录是这里自己做的，恒真），
  // 而是真的有一次外部进程往里投过指令。没有这条证据就如实报未连接。
  // 启动头 2 分钟算「已就绪」（面板可能还没发出第一条指令），之后只认真实投递。
  const declaredAt = Date.now();
  const probe = setInterval(() => {
    let connected = false;
    try {
      if (Date.now() - declaredAt < 120000) {
        connected = true;
      } else {
        connected = fs.readdirSync(inDir).some((f) => f.endsWith('.json'))
          || Date.now() - lastHandledAt < 10 * 60 * 1000;
      }
    } catch {}
    try { mind.setBridgeFileConnected?.(connected); } catch {}
  }, Math.max(1000, intervalMs * 2));
  try { probe.unref?.(); } catch {}

  return {
    key,
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (probe) clearInterval(probe);
      try { mind.setBridgeFileConnected?.(false); } catch {}
    }
  };
}

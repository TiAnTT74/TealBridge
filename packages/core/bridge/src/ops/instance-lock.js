// src/ops/instance-lock.js
// 运维铁三角底座：
//   1. 升级版单实例写锁：JSON 携带 pid/instanceId/startedAt/bootEpochMs/port/Ed25519 verifyKey，
//      支持跨重启 PID 复用检测（os.uptime()）、EPERM 跨权限防误判、以及带 30s TTL 的 .reclaim 锁（根治断电永久死锁）
//   2. Ed25519 挑战-响应实例验身（signChallenge / verifyChallenge），绝不按端口盲杀进程
//   3. 归属急停标记 .watchdog-off（「停机并保持」vs「仅排空退出」），客户端启动仅清除自己写的标记

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RECLAIM_TTL_MS = 30_000;

export function currentBootEpochMs(now = Date.now()) {
  return Math.round(now - os.uptime() * 1000);
}

/** 判断锁文件记录的启动时间是否早于本次系统开机（跨重启 PID 复用防护） */
export function isLockFromPreviousBoot(lockInfo, now = Date.now(), toleranceMs = 10_000) {
  const startedAt = Number(lockInfo?.startedAt || 0);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return false;
  const bootMs = currentBootEpochMs(now);
  return startedAt < (bootMs - toleranceMs);
}

/** 解析锁文件：同时兼容新版 JSON 与旧版纯数字 PID */
export function parseLockContent(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 0 ? { pid, legacy: true } : null;
  }
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object') return null;
    const pid = Number(obj.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      instanceId: String(obj.instanceId || ''),
      startedAt: Number(obj.startedAt) || 0,
      bootEpochMs: Number(obj.bootEpochMs) || 0,
      port: Number(obj.port) || 0,
      verifyKey: String(obj.verifyKey || ''),
      legacy: false,
    };
  } catch {
    return null;
  }
}

/** 生成本进程一次性 Ed25519 身份密钥对与 instanceId */
export function createInstanceIdentity({ port = 3100, now = Date.now() } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const verifyKey = Buffer.from(spkiDer).toString('base64');
  const instanceId = `tq_${now.toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const startedAt = now;
  const bootEpochMs = currentBootEpochMs(now);

  function signChallenge(challenge, extra = {}) {
    const ch = String(challenge || '').trim();
    if (!/^[a-fA-F0-9]{8,128}$/.test(ch)) {
      throw new Error('challenge 必须是 8~128 位十六进制随机串');
    }
    const payload = {
      v: 1,
      challenge: ch,
      instanceId,
      pid: process.pid,
      port: Number(port) || 3100,
      startedAt,
      ...extra,
    };
    const canonical = JSON.stringify(payload);
    const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64');
    return { payload, signature: sig, verifyKey };
  }

  return {
    instanceId,
    pid: process.pid,
    port: Number(port) || 3100,
    startedAt,
    bootEpochMs,
    verifyKey,
    signChallenge,
  };
}

/** 客户端/运维侧独立验签：确认 3100 端口监听者确实是锁文件登记的那个进程 */
export function verifyInstanceChallenge({ payload, signature, verifyKey, expectedChallenge = '', expectedInstanceId = '', expectedPid = 0 } = {}) {
  try {
    if (!payload || typeof payload !== 'object' || !signature || !verifyKey) return { ok: false, reason: 'missing_fields' };
    if (expectedChallenge && String(payload.challenge) !== String(expectedChallenge)) return { ok: false, reason: 'challenge_mismatch' };
    if (expectedInstanceId && String(payload.instanceId) !== String(expectedInstanceId)) return { ok: false, reason: 'instance_mismatch' };
    if (expectedPid && Number(payload.pid) !== Number(expectedPid)) return { ok: false, reason: 'pid_mismatch' };
    const pubObj = crypto.createPublicKey({
      key: Buffer.from(String(verifyKey), 'base64'),
      format: 'der',
      type: 'spki',
    });
    const canonical = JSON.stringify(payload);
    const valid = crypto.verify(null, Buffer.from(canonical, 'utf8'), pubObj, Buffer.from(String(signature), 'base64'));
    return valid ? { ok: true } : { ok: false, reason: 'bad_signature' };
  } catch (err) {
    return { ok: false, reason: err?.message || 'verify_error' };
  }
}

/** 带 30s TTL 自动回收的抢锁子锁（修复断电残留 .reclaim 导致永久无法启动的坑） */
function withReclaimGuard(lockFile, fn, now = Date.now()) {
  const reclaimFile = `${lockFile}.reclaim`;
  const token = `${process.pid}_${now}_${crypto.randomBytes(6).toString('hex')}`;
  const tryGrab = () => {
    try {
      const fd = fs.openSync(reclaimFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now, token }), null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (e) {
      if (e?.code === 'EEXIST') return false;
      throw e;
    }
  };

  let grabbed = tryGrab();
  if (!grabbed) {
    // 检查 .reclaim 是否已超 30s（上次抢锁瞬间断电/强杀的僵尸子锁）
    try {
      const st = fs.statSync(reclaimFile);
      let recordedAt = st.mtimeMs;
      let staleToken = '';
      try {
        const parsed = JSON.parse(fs.readFileSync(reclaimFile, 'utf8'));
        if (Number.isFinite(Number(parsed?.at))) recordedAt = Number(parsed.at);
        staleToken = String(parsed?.token || '');
      } catch {}
      if ((now - recordedAt) > RECLAIM_TTL_MS) {
        // 仅当再次读取仍为同一过期 token 时才清理，避免双进程并发误删刚创建的新锁
        try {
          const recheck = JSON.parse(fs.readFileSync(reclaimFile, 'utf8'));
          if (!staleToken || String(recheck?.token || '') === staleToken) fs.unlinkSync(reclaimFile);
        } catch {
          try { fs.unlinkSync(reclaimFile); } catch {}
        }
        grabbed = tryGrab();
      }
    } catch {
      grabbed = tryGrab();
    }
  }
  if (!grabbed) return { reclaimed: false, reason: 'reclaim_busy' };
  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(reclaimFile, 'utf8'));
      if (String(cur?.token || '') === token) fs.unlinkSync(reclaimFile);
    } catch {}
  }
}

/**
 * 获取单实例写锁。
 * 返回 { ok: true, lockData } 或 { ok: false, reason, existing }（不直接 process.exit，便于单测）。
 */
export function acquireInstanceLock({
  lockFile,
  identity,
  portInUse = () => false,
  probePid = (pid) => { process.kill(pid, 0); },
  now = Date.now(),
} = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payloadObj = {
    pid: process.pid,
    instanceId: identity?.instanceId || `tq_${now.toString(36)}`,
    startedAt: identity?.startedAt || now,
    bootEpochMs: identity?.bootEpochMs || currentBootEpochMs(now),
    port: Number(identity?.port) || 3100,
    verifyKey: identity?.verifyKey || '',
  };
  const payloadText = JSON.stringify(payloadObj);

  const tryCreate = () => {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, payloadText, null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code === 'EEXIST') return false;
      throw err;
    }
  };

  if (tryCreate()) return { ok: true, lockData: payloadObj };

  // 锁已存在：分析是否过期
  let raw = '';
  try { raw = fs.readFileSync(lockFile, 'utf8'); } catch (e) {
    return { ok: false, reason: 'read_error', error: e?.message || String(e) };
  }
  const existing = parseLockContent(raw);
  let staleReason = '';

  if (!existing) {
    staleReason = 'empty_or_corrupt';
  } else {
    const prevBoot = isLockFromPreviousBoot(existing, now);
    try {
      probePid(existing.pid);
      // 即便时钟算成 previous_boot（防 NTP 校时前跳 >10s 误判），只要原 PID 存活且端口被占，绝不盗锁
      if (!portInUse()) {
        staleReason = prevBoot ? 'previous_boot' : 'pid_reused_port_free';
      } else if (prevBoot) {
        return { ok: false, reason: 'alive_boot_skew', existing };
      }
    } catch (err) {
      if (err?.code === 'ESRCH') {
        staleReason = prevBoot ? 'previous_boot' : 'pid_dead';
      } else if (err?.code === 'EPERM') {
        // EPERM 表示存在受保护/跨账户进程：若端口仍被占则严判存活，端口空闲则判过期
        if (portInUse()) {
          return { ok: false, reason: 'alive_eperm', existing };
        }
        staleReason = prevBoot ? 'previous_boot' : 'eperm_port_free';
      } else {
        return { ok: false, reason: 'probe_error', existing, error: err?.message || String(err) };
      }
    }
  }

  if (!staleReason) {
    return { ok: false, reason: 'alive', existing };
  }

  // 带 TTL 的原子回收，回收前二次比对原文件内容防并发误删新锁
  const res = withReclaimGuard(lockFile, () => {
    try {
      const latestRaw = fs.readFileSync(lockFile, 'utf8');
      if (latestRaw !== raw) return { reclaimed: false, reason: 'lock_changed_concurrently' };
      fs.unlinkSync(lockFile);
    } catch {}
    if (tryCreate()) return { reclaimed: true };
    return { reclaimed: false, reason: 'race_lost' };
  }, now);

  if (res.reclaimed) {
    return { ok: true, lockData: payloadObj, reclaimedFrom: staleReason };
  }
  return { ok: false, reason: res.reason || 'reclaim_failed', existing };
}

/** 释放写锁（仅当锁文件里的 pid/instanceId 属于本进程时才删） */
export function releaseInstanceLock(lockFile, identity = null) {
  try {
    if (!fs.existsSync(lockFile)) return false;
    const existing = parseLockContent(fs.readFileSync(lockFile, 'utf8'));
    if (!existing || existing.pid !== process.pid) return false;
    if (identity?.instanceId && existing.instanceId && existing.instanceId !== identity.instanceId) return false;
    fs.unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  }
}

// ── 「停机并保持」归属急停标记 (.watchdog-off) ──────────────────────────────

export function readHoldMarker(holdFile) {
  try {
    if (!fs.existsSync(holdFile)) return null;
    const raw = fs.readFileSync(holdFile, 'utf8').trim();
    if (!raw) return { by: 'manual', at: 0, reason: '手动急停文件' };
    try {
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : { by: 'manual', at: 0, reason: raw.slice(0, 120) };
    } catch {
      return { by: 'manual', at: 0, reason: raw.slice(0, 120) };
    }
  } catch {
    return null;
  }
}

export function writeHoldMarker(holdFile, { by = 'console', instanceId = '', pid = process.pid, reason = '停机并保持' } = {}) {
  fs.mkdirSync(path.dirname(holdFile), { recursive: true });
  const rec = { by: String(by || 'console'), instanceId: String(instanceId || ''), pid: Number(pid) || 0, at: Date.now(), reason: String(reason || '').slice(0, 160) };
  const tmp = `${holdFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, holdFile);
  return rec;
}

/**
 * 仅清除归属匹配（如 by='client'）的急停标记；用户手动建的急停（by='manual'）不被自动覆盖。
 */
export function clearHoldMarker(holdFile, { by = 'client', force = false } = {}) {
  const cur = readHoldMarker(holdFile);
  if (!cur) return { cleared: false, existed: false };
  if (!force && cur.by !== by) {
    return { cleared: false, existed: true, owner: cur.by, reason: `急停标记归属 ${cur.by}，未强行覆盖` };
  }
  try {
    fs.unlinkSync(holdFile);
    return { cleared: true, existed: true, owner: cur.by };
  } catch (err) {
    return { cleared: false, existed: true, error: err?.message || String(err) };
  }
}

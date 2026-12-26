import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  parseLockContent,
  verifyInstanceChallenge,
  readHoldMarker,
  clearHoldMarker,
} from '../bridge/src/ops/instance-lock.js';

export const LEGACY_ISOLATION_TASKS = ['Hakimi-Bridge', 'TianQing-Bridge', 'TealBridge-Bridge'];

export function checkAndClearHoldBeforeStart({ holdFile = '' } = {}) {
  if (!holdFile) return { ok: true };
  const holdRec = readHoldMarker(holdFile);
  if (!holdRec) return { ok: true };
  if (holdRec.by !== 'client' && holdRec.by !== 'console') {
    throw new Error(`检测到非客户端急停标记（state/.watchdog-off，by=${holdRec.by || 'unknown'}），已阻止自动拉起。确认恢复后请先清除该标记再启动。`);
  }
  clearHoldMarker(holdFile, { by: holdRec.by });
  return { ok: true, clearedBy: holdRec.by };
}

/**
 * 当桥接端口在停止尝试后仍在线时，结合当前隔离托管状态生成明确可操作的中文提示。
 */
export function formatPort3100StopFailure(iso, { primaryTask = 'TealBridge-Bridge', port = 3100, fallbackHint = '' } = {}) {
  if (iso && !iso.taskExists && iso.legacyTaskName) {
    const legUser = iso.legacyTaskUser || '独立隔离账户';
    return `无法关闭：端口 ${port} 正由旧隔离任务「\\${iso.legacyTaskName}」（账户 ${legUser}）在后台运行，当前桌面账户无权直接结束。请点卡片右上角「迁移旧隔离」按钮绑定新版（向导会用管理员权限自动停掉旧进程），或以管理员身份运行「任务计划程序」停止并禁用 \\${iso.legacyTaskName}`;
  }
  if (iso && iso.taskExists && (iso.taskRunning || iso.taskUser)) {
    const taskName = iso.taskName || primaryTask;
    const taskUser = iso.taskUser || '独立隔离账户';
    return `无法关闭：端口 ${port} 正运行在隔离账户「${taskUser}」（任务 \\${taskName}）下，当前窗口无权直接结束。请点卡片右上角「隔离管理」通过管理员向导处理，或以管理员身份在「任务计划程序」/「任务管理器」结束旧的 node.exe 后重试`;
  }
  const extra = String(fallbackHint || '').trim();
  return extra || `旧桥接进程 (端口 ${port}) 仍在运行且当前客户端无权关闭（可能以管理员权限或另一账户启动）。请以管理员身份在「任务管理器」结束旧的 node.exe / cmd.exe 后再重试`;
}

/**
 * 停止桥接进程及关联 Windows 隔离计划任务：
 * 1. 若提供 consoleToken + fetchBridgeJson，先经 Ed25519 挑战-响应验身并走 POST /api/admin/drain { hold: true, by: 'client' } 优雅停机；
 *    明确验身不匹配时立即中止，绝不盲杀或误删锁文件。
 * 2. 回落停止计划任务与守护/节点进程。
 */
export async function stopBridgeWithIsolation({
  primaryTask = 'TealBridge-Bridge',
  port = 3100,
  bridgeDir = '',
  lockFile = '',
  consoleToken = '',
  fetchBridgeJson = null,
  runSchtasks,
  processes,
  killPids,
  probePort,
  sleep,
  getIsolationStatus,
  unlinkSync = null,
}) {
  // 1) 优先走 Ed25519 验身 + 「停机并保持」优雅排空
  if (consoleToken && await probePort(port)) {
    let verifiedInstanceId = '';
    try {
      const lockInfo = lockFile && fs.existsSync(lockFile) ? parseLockContent(fs.readFileSync(lockFile, 'utf8')) : null;
      if (lockInfo?.verifyKey && lockInfo?.instanceId && typeof fetchBridgeJson === 'function') {
        const challenge = crypto.randomBytes(16).toString('hex');
        const inst = await fetchBridgeJson(`/api/admin/instance?challenge=${challenge}`, consoleToken, 1500);
        if (inst?.ok && inst.payload && inst.signature) {
          const v = verifyInstanceChallenge({
            payload: inst.payload,
            signature: inst.signature,
            verifyKey: lockInfo.verifyKey,
            expectedChallenge: challenge,
            expectedInstanceId: lockInfo.instanceId,
            expectedPid: lockInfo.pid,
          });
          if (!v.ok) {
            throw new Error(`桥接实例电子身份证验身失败（${v.reason || 'signature_mismatch'}），为防误杀其他实例已中止强停；请核对 state/bridge.lock 后处理`);
          }
          verifiedInstanceId = lockInfo.instanceId;
        }
      }
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/drain`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': consoleToken },
        body: JSON.stringify({
          hold: true,
          by: 'client',
          reason: '客户端点击关闭（停机并保持）',
          timeoutMs: 4500,
          ...(verifiedInstanceId ? { expectedInstanceId: verifiedInstanceId } : {}),
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (r.ok) {
        for (let i = 0; i < 12; i += 1) {
          if (!(await probePort(port))) break;
          await sleep(350);
        }
      }
    } catch (err) {
      if (String(err?.message || '').includes('验身失败')) throw err;
    }
  }

  const queryAndEndTask = async (taskName) => {
    const q = await runSchtasks(['/query', '/tn', taskName]);
    if (!q?.ok) return { exists: false, stopped: false };
    const endRes = await runSchtasks(['/end', '/tn', taskName], 8000);
    return { exists: true, stopped: Boolean(endRes?.ok) };
  };

  const primaryRes = await queryAndEndTask(primaryTask);
  let legacyTaskStopped = false;
  for (const legacyTask of LEGACY_ISOLATION_TASKS) {
    if (legacyTask === primaryTask) continue;
    const legRes = await queryAndEndTask(legacyTask);
    if (legRes.stopped) legacyTaskStopped = true;
  }

  const normBridgeDir = String(bridgeDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const lockPid = (() => {
    try {
      if (!lockFile || !fs.existsSync(lockFile)) return 0;
      const info = parseLockContent(fs.readFileSync(lockFile, 'utf8'));
      return Number(info?.pid || 0);
    } catch { return 0; }
  })();
  const matchesThisInstall = (cmdLower, pid) => {
    if (lockPid > 0 && Number(pid) === lockPid) return true;
    if (!normBridgeDir) return true;
    return cmdLower.includes(normBridgeDir);
  };

  const rows = await processes();
  const guardPids = rows.filter((r) => {
    const cmd = String(r.CommandLine || '').replace(/\\/g, '/');
    const cmdLower = cmd.toLowerCase();
    return String(r.Name).toLowerCase() === 'cmd.exe'
      && cmdLower.includes('start.bat')
      && !cmdLower.includes('restart.bat')
      && !cmdLower.includes('1199')
      && matchesThisInstall(cmdLower, r.ProcessId);
  }).map((r) => Number(r.ProcessId));
  await killPids(guardPids, 'guard');

  const bridgePids = rows.filter((r) => {
    const cmd = String(r.CommandLine || '').replace(/\\/g, '/');
    const cmdLower = cmd.toLowerCase();
    return String(r.Name).toLowerCase() === 'node.exe'
      && cmdLower.includes('src/bridge.js')
      && matchesThisInstall(cmdLower, r.ProcessId);
  }).map((r) => Number(r.ProcessId));
  await killPids(bridgePids, 'bridge');

  const actedOnAnything = guardPids.length + bridgePids.length > 0 || primaryRes.stopped || legacyTaskStopped;
  const maxPolls = actedOnAnything ? 40 : 3;
  const pollDelayMs = actedOnAnything ? 500 : 400;
  for (let i = 0; i < maxPolls; i += 1) {
    if (!(await probePort(port))) break;
    await sleep(pollDelayMs);
  }

  if (await probePort(port)) {
    const iso = getIsolationStatus ? await getIsolationStatus({ force: true }).catch(() => null) : null;
    throw new Error(formatPort3100StopFailure(iso, { primaryTask, port }));
  }

  if (lockFile && unlinkSync) {
    try { unlinkSync(lockFile); } catch {}
  }
  return {
    killed: guardPids.length + bridgePids.length,
    taskStopped: primaryRes.exists,
    legacyTaskStopped,
  };
}

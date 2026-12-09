export const LEGACY_ISOLATION_TASKS = ['Hakimi-Bridge', 'TianQing-Bridge', 'TealBridge-Bridge'];

/**
 * 当端口 3100 在停止尝试后仍在线时，结合当前隔离托管状态生成明确可操作的中文提示。
 * @param {object|null} iso - 隔离状态对象（含 taskExists / taskUser / taskRunning / legacyTaskName / legacyTaskUser）。
 * @param {object} [opts]
 * @param {string} [opts.primaryTask] - 当前版本计划任务名。
 * @param {string} [opts.fallbackHint] - 通用兜底解决建议。
 * @returns {string}
 */
export function formatPort3100StopFailure(iso, { primaryTask = 'TealBridge-Bridge', fallbackHint = '' } = {}) {
  if (iso && !iso.taskExists && iso.legacyTaskName) {
    const legUser = iso.legacyTaskUser || '独立隔离账户';
    return `无法关闭：端口 3100 正由旧隔离任务「\\${iso.legacyTaskName}」（账户 ${legUser}）在后台运行，当前桌面账户无权直接结束。请点卡片右上角「迁移旧隔离」按钮绑定新版（向导会用管理员权限自动停掉旧进程），或以管理员身份运行「任务计划程序」停止并禁用 \\${iso.legacyTaskName}`;
  }
  if (iso && iso.taskExists && (iso.taskRunning || iso.taskUser)) {
    const taskName = iso.taskName || primaryTask;
    const taskUser = iso.taskUser || '独立隔离账户';
    return `无法关闭：端口 3100 正运行在隔离账户「${taskUser}」（任务 \\${taskName}）下，当前窗口无权直接结束。请点卡片右上角「隔离管理」通过管理员向导处理，或以管理员身份在「任务计划程序」/「任务管理器」结束旧的 node.exe 后重试`;
  }
  const extra = String(fallbackHint || '').trim();
  return extra || '旧桥接进程 (端口 3100) 仍在运行且当前客户端无权关闭（可能以管理员权限或另一账户启动）。请以管理员身份在「任务管理器」结束旧的 node.exe / cmd.exe 后再重试';
}

/**
 * 停止桥接进程及关联 Windows 隔离计划任务（含旧版 Hakimi-Bridge / TianQing-Bridge），
 * 并在跨账户或提权进程无法关闭时快速显式报错，避免静默等满 20 秒假装已关闭。
 * @param {object} deps
 */
export async function stopBridgeWithIsolation({
  primaryTask = 'TealBridge-Bridge',
  lockFile = '',
  runSchtasks,
  processes,
  killPids,
  probePort,
  sleep,
  getIsolationStatus,
  unlinkSync = null,
}) {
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

  // 先杀守护窗口：只杀 node 会被 start.bat 的循环 5 秒后重拉，两个实例抢 3100
  const rows = await processes();
  const guardPids = rows.filter((r) => {
    const cmd = String(r.CommandLine || '').replace(/\\/g, '/');
    return String(r.Name) === 'cmd.exe'
      && cmd.includes('start.bat')
      && !cmd.includes('restart.bat')
      && !cmd.includes('1199');
  }).map((r) => Number(r.ProcessId));
  await killPids(guardPids, 'guard');

  const bridgePids = rows.filter((r) => {
    const cmd = String(r.CommandLine || '').replace(/\\/g, '/');
    return String(r.Name) === 'node.exe' && cmd.includes('src/bridge.js');
  }).map((r) => Number(r.ProcessId));
  await killPids(bridgePids, 'bridge');

  const actedOnAnything = guardPids.length + bridgePids.length > 0 || primaryRes.stopped || legacyTaskStopped;
  const maxPolls = actedOnAnything ? 40 : 3;
  const pollDelayMs = actedOnAnything ? 500 : 400;
  for (let i = 0; i < maxPolls; i += 1) {
    if (!(await probePort(3100))) break;
    await sleep(pollDelayMs);
  }

  if (await probePort(3100)) {
    const iso = getIsolationStatus ? await getIsolationStatus({ force: true }).catch(() => null) : null;
    throw new Error(formatPort3100StopFailure(iso, { primaryTask }));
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

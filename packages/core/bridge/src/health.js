// src/health.js
// 接线体检（只读）。
//
// 为什么要有它：这套代码里出现过不止一次"写了但没人调用"的死接线——
// 2026-10-26 体检抓出 14 处（心智注入只有旧路径在调、向量恒为空、日记恒为模板…），
// 2026-11-03 又抓到 cfg.mind 整段静默失效。症状全都一样：不报错、不崩溃、日志干净，
// 就是某个功能永远不生效。所以这里不按"代码里有没有"判断，按"能不能观察到它真的在动"判断。
//
// 四态（口径借鉴溟月生态的诊断页）：
//   ok   正常
//   warn 可疑：配置没登记、数据长期不动
//   err  开着却连不上
//   na   按设计不含、功能关闭、或还没到该产生数据的时候 —— 不是故障
//
// 铁律：本模块只读、不写盘、不改任何全局状态；每一项各自兜错，任何异常都降级成 warn，
// 绝不让体检本身拖垮聊天，也绝不因为体检失败去动业务逻辑。

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DAY = 86400000;

// 这些段虽然不在 cfg 里，但由别的模块直接读 config.json 自己解析 —— 不算"漏登记"。
// 新增这类模块时记得往这里加一行，否则体检会误报。
const DIRECT_READ = new Set([
  'webSearch', // src/web-search.js 自己读 config.json 的 webSearch 段
]);

function statFile(p) {
  try {
    const s = fs.statSync(p);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

function ageText(st) {
  if (!st) return '不存在';
  const d = (Date.now() - st.mtimeMs) / DAY;
  if (d < 1 / 24) return '刚刚';
  if (d < 1) return `${Math.round(d * 24)} 小时前`;
  return `${Math.round(d)} 天前`;
}

function localDay() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 端口探活：只判断"能不能连上"，不发任何协议数据，不碰对端状态。
function probePort(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('error', () => done(false));
    sock.once('connect', () => done(true));
    try {
      sock.connect(port, host);
    } catch {
      done(false);
    }
  });
}

/**
 * 收集一次体检结果。
 * @param {object} deps
 * @param {object} deps.cfg            运行时配置对象（已过 loadConfig）
 * @param {string} deps.root           工程根目录（读 config.json）
 * @param {string} deps.dataDir        data 目录
 * @param {string} deps.stateDir       state 目录
 * @param {boolean} deps.dshReady      DSH 中枢是否就绪
 * @param {object|null} deps.snowluma  snowlumaHealthSnapshot() 的结果
 * @param {boolean} deps.localDrawEnabled 本地生图服务是否启用
 * @returns {Promise<{at:string, ok:boolean, checks:Array}>}
 */
export async function collectHealth(deps) {
  const { cfg = {}, root, codeRoot, dataDir, stateDir, dshReady, antigravityCliReady, onebot, snowluma, localDrawEnabled, toolHealth, privacyLock } = deps || {};
  const checks = [];
  const add = (id, name, state, detail, hint = '') => {
    checks.push({ id, name, state, detail: String(detail ?? ''), hint: String(hint ?? '') });
  };

  // ⓪ 运行环境与代码/数据分离检查
  {
    const parts = process.versions.node.split('.').map(Number);
    const verOk = parts[0] > 22 || (parts[0] === 22 && parts[1] >= 13);
    add('node', 'Node.js 运行时', verOk ? 'ok' : 'err', `v${process.versions.node}`,
      verOk ? '' : '需要 Node.js >= 22.13.0，请升级 Node.js。');
  }
  {
    const separated = Boolean(codeRoot && root && path.resolve(codeRoot).toLowerCase() !== path.resolve(root).toLowerCase());
    add('datadir', '代码/数据分离', separated ? 'ok' : 'na',
      separated ? `代码与数据已分离 (${root})` : `便携同目录模式 (${root || '-'})`,
      separated ? '' : '当前直接读取代码目录内的 config.json；如需跨升级保留数据，可运行 node scripts/set-datadir.mjs 迁移。');
  }

  // ① 配置登记 —— 高压电线 #1：config.json 新建一级段却没在 loadConfig 登记，
  // 代码读到 undefined，用 ?. 兜住后不报错、不崩溃、日志无异常，就是永远不生效。
  try {
    let text = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const raw = JSON.parse(text);
    const keys = Object.keys(raw).filter((k) => !k.startsWith('_'));
    const missing = keys.filter((k) => !(k in cfg) && !DIRECT_READ.has(k));
    if (missing.length) {
      add('config', '配置登记', 'warn',
        `${missing.length} 个顶层段没在 loadConfig 登记：${missing.join('、')}`,
        '不登记等于没写：代码读到的是 undefined，不报错也不生效。补一行即可。');
    } else {
      add('config', '配置登记', 'ok', `${keys.length} 个顶层段全部已登记`);
    }
  } catch (e) {
    add('config', '配置登记', 'warn', `读不到 config.json：${e?.message ?? e}`);
  }

  // ② 心智状态：情绪/睡眠文件有没有在动。
  //    超过 7 天不动才报黄——她本来就可能几天没情绪事件，别把"安静"当"坏了"。
  {
    const mood = statFile(path.join(dataDir, 'mood-layers.json'));
    const sleep = statFile(path.join(dataDir, 'sleep.json'));
    if (!mood && !sleep) {
      add('mind', '心智状态', 'na', '还没产生情绪/睡眠数据（刚启动或还没聊过天）');
    } else {
      const stale = [];
      if (!mood || Date.now() - mood.mtimeMs > 7 * DAY) stale.push('情绪');
      if (!sleep || Date.now() - sleep.mtimeMs > 7 * DAY) stale.push('睡眠');
      add('mind', '心智状态', stale.length ? 'warn' : 'ok',
        `情绪 ${ageText(mood)} / 睡眠 ${ageText(sleep)}`,
        stale.length ? '超过 7 天没更新，可能没接上；也可能只是她这些天没有情绪事件，看到这条先翻一眼日志再动手。' : '');
    }
  }

  // ③ 记忆库：SQLite 主库 + 向量事实库。
  {
    const db = statFile(path.join(stateDir, 'memory.db'));
    const facts = statFile(path.join(dataDir, 'facts.jsonl'));
    const parts = [];
    if (db) parts.push(`主库 ${(db.size / 1024 / 1024).toFixed(1)}MB`);
    if (facts) parts.push(`事实库 ${(facts.size / 1024).toFixed(0)}KB`);
    if (!db && !facts) {
      add('memory', '记忆库', 'warn', '主库和事实库都不存在', '记忆写入路径可能没接上；跑一轮对话再看。');
    } else {
      add('memory', '记忆库', 'ok', parts.join(' / '));
    }
  }

  // ④ 今日账本：有今天的账，说明"回合真的在跑"；没有多半是今天还没聊天，不是坏。
  {
    const day = localDay();
    const st = statFile(path.join(dataDir, 'ledger', `${day}.jsonl`));
    if (st && st.size > 0) add('ledger', '今日账本', 'ok', `${day} 已记账 ${(st.size / 1024).toFixed(0)}KB`);
    else add('ledger', '今日账本', 'na', `${day} 还没有账（今天没聊过天就正常）`);
  }

  // ⑤ AI 对话引擎（Antigravity CLI 或 DSH 中枢，按当前配置启用项检查）
  {
    const cliEnabled = cfg?.antigravityCli?.enabled === true;
    if (cliEnabled) {
      const cliReady = antigravityCliReady === true;
      add('ai-engine', 'Antigravity CLI', cliReady ? 'ok' : 'err',
        cliReady ? 'agy.exe 与工作区已就绪' : '未就绪（检查 antigravityCli.cliPath 与 workspaceDir）',
        cliReady ? '' : '确认配置了本机 agy.exe 路径且已完成账号登录。');
    } else {
      add('ai-engine', 'DSH / 模型中枢', dshReady ? 'ok' : 'warn',
        dshReady ? '已连接模型后端' : '尚未连接模型后端（或仅运行离线模式）',
        dshReady ? '' : '如使用 DSH 国内版，请检查 DSH 服务与 authToken；如用 AGY，请在控制台开启 Antigravity CLI。');
    }
  }

  // ⑥ 标准 OneBot v11 QQ 网关
  const obHealth = onebot ?? snowluma;
  const obMode = cfg?.onebot?.mode || 'ws-reverse';
  const obReversePath = cfg?.onebot?.reversePath || '/onebot/v11/ws';
  if (!obHealth) {
    add('onebot', 'OneBot v11 网关', 'na', '还没拿到网关状态');
  } else if (obHealth.degraded) {
    add('onebot', 'OneBot v11 网关', 'err', obHealth.hint || '网关自报异常或长时间没动静');
  } else if (!obHealth.connected) {
    const detail = obMode === 'ws-reverse'
      ? `等待客户端连入 (${obReversePath})`
      : `未连上 ${cfg?.onebot?.wsUrl || cfg?.snowluma?.wsUrl || 'OneBot WS'}`;
    const hint = obMode === 'ws-reverse'
      ? `请在 NapCat / LLOneBot / Lagrange / OpenQQ 中填写反向 WS 地址：ws://127.0.0.1:${Number(cfg?.consolePort) || 3100}${obReversePath}`
      : '请检查 OneBot 框架是否已启动、端口与 Access Token 是否一致（可在控制台「接入向导」一键导入或测试）。';
    add('onebot', 'OneBot v11 网关', 'err', detail, hint);
  } else {
    const ago = obHealth.lastPacketAgoMs;
    const modeLabel = obMode === 'ws-reverse' ? '反向WS' : (obMode === 'hybrid' ? '正向WS+HTTP' : '正向WS');
    add('onebot', 'OneBot v11 网关', 'ok',
      ago == null ? `已连接 (${modeLabel})` : `已连接 (${modeLabel})，最后事件 ${Math.round(ago / 1000)} 秒前`);
  }

  // ⑥+ 安全基线检查（白名单放行风险提示）
  {
    const allowGroups = Array.isArray(cfg?.allow?.groups) ? cfg.allow.groups.length : 0;
    const allowPrivate = Array.isArray(cfg?.allow?.private) ? cfg.allow.private.length : 0;
    if (cfg?.allowAllWhenEmpty === true) {
      add('whitelist', '会话白名单护栏', 'warn', '⚠️ allowAllWhenEmpty=true（空名单放行全部群）',
        '公网/多人环境极度危险！请立即将 allowAllWhenEmpty 设为 false，并仅勾选信任群聊。');
    } else if (allowGroups === 0 && allowPrivate === 0) {
      add('whitelist', '会话白名单护栏', 'warn', '白名单为空（安全拒收全部陌生消息）',
        '请在控制台「接入向导」或「QQ 白名单」中添加你信任的群号/QQ 号后再开聊。');
    } else {
      add('whitelist', '会话白名单护栏', 'ok', `安全白名单已生效（${allowGroups} 群 / ${allowPrivate} 私聊）`);
    }
  }

  // ⑦ 向量嵌入（可选 Ollama bge-m3）
  const probes = [];
  probes.push(
    cfg?.mind?.vectorEnabled
      ? probePort(11434).then((ok) => add('embed', '向量嵌入 11434', ok ? 'ok' : 'warn',
        ok ? 'Ollama 在（bge-m3）' : '连不上 11434',
        ok ? '' : '语义联想已自动退化为关键词 + BM25 检索，记忆照样能用。'))
      : Promise.resolve(add('embed', '向量嵌入 11434', 'na', '未启用（当前使用 BM25 + 关键词记忆）'))
  );

  await Promise.all(probes);

  // ⑧ 主人私聊控电脑开关状态
  {
    const pcOn = cfg?.antigravityCli?.pcControlEnabled === true && Boolean(cfg?.ownerQQ);
    add('pc-control', '主人控电脑', pcOn ? 'ok' : 'na',
      pcOn ? `已启用（严格锁定仅 private:${cfg.ownerQQ}）` : '未开启（所有会话均为沙箱模式）');
  }

  // ⑫ 运行期工具健康与隐私锁（A8）
  if (toolHealth) {
    const snap = toolHealth;
    add('tool-health', '工具健康度', snap.ok ? (snap.degradedCount ? 'warn' : 'ok') : 'warn',
      snap.degradedCount ? `${snap.degradedCount} 个工具近期连续失败` : `运行正常（异常回合 ${snap.modelAnomalies?.length ?? 0}）`,
      snap.degradedCount ? '在 /api/ops/tool-health 查看具体连续失败的 MCP 工具。' : '');
  }
  if (privacyLock?.locked) {
    add('privacy-lock', '隐私排障锁', 'warn', `HTTP 423 锁定中：${privacyLock.reason || '已屏蔽识屏与敏感透出'}`);
  }

  const ok = checks.every((c) => c.state === 'ok' || c.state === 'na');
  return { at: new Date().toISOString(), ok, checks };
}

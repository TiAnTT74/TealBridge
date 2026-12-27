// 客户端环境自检与脱敏诊断包生成器（零第三方依赖，TealBridge 客户端共用）。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  redactDiagnosticText,
  buildRedactedDiagnosticsZip,
  sanitizeBridgeLogForDiag,
  classifyDiagnosticError,
  anonymizeOsAccount,
} from '../../packages/core/bridge/src/ops/diagnostics-zip.js';
import { resolveDataDir } from '../../packages/core/bridge/src/runtime-paths.js';

function probeHostPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => finish(true));
    try { sock.connect(port, host); } catch { finish(false); }
  });
}

function parseNodeMajorMinor(ver) {
  const m = String(ver || '').match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return { major: 0, minor: 0, patch: 0 };
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function tailLinesSafe(filePath, maxLines = 25) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    const readBytes = Math.min(st.size, 32768);
    if (readBytes <= 0) return [];
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readBytes);
      fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
      return lines.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function whereExeExists(exeName) {
  return new Promise((resolve) => {
    execFile('where.exe', [exeName], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err) { resolve(''); return; }
      const first = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
      resolve(first);
    });
  });
}

function queryRegValue(regKey, valueName) {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', regKey, '/v', valueName], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
      if (err) { resolve(''); return; }
      const lines = String(stdout || '').split(/\r?\n/);
      for (const line of lines) {
        const idx = line.indexOf('REG_');
        if (idx === -1) continue;
        const m = line.slice(idx).match(/^REG_[A-Z_]+\s+(.+)$/);
        if (m) { resolve(m[1].trim()); return; }
      }
      resolve('');
    });
  });
}

function parseQqVersionTuple(raw) {
  const m = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)(?:[-.](\d+))?/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), build: Number(m[4] || 0), raw: String(raw || '').trim() };
}

function isQqVersionRisky(verStr) {
  const t = parseQqVersionTuple(verStr);
  if (!t) return false;
  if (t.major !== 9) return t.major > 9;
  if (t.minor !== 9) return t.minor > 9;
  return t.patch >= 37;
}

async function detectQqntInfo(readJsonSafe) {
  const [hkcuInstall, hkcuVer, wowIcon, wowLoc, hklmIcon, hklmLoc] = await Promise.all([
    queryRegValue('HKCU\\Software\\Tencent\\QQNT', 'Install'),
    queryRegValue('HKCU\\Software\\Tencent\\QQNT', 'version'),
    queryRegValue('HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ', 'DisplayIcon'),
    queryRegValue('HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ', 'InstallLocation'),
    queryRegValue('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ', 'DisplayIcon'),
    queryRegValue('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ', 'InstallLocation')
  ]);
  const dirFromIcon = (icon) => {
    const clean = String(icon || '').replace(/,\d+$/, '').replace(/^"|"$/g, '').trim();
    return clean ? path.dirname(clean) : '';
  };
  const candidates = [
    hkcuInstall,
    wowLoc,
    hklmLoc,
    dirFromIcon(wowIcon),
    dirFromIcon(hklmIcon),
    'D:\\QQ\\qq',
    'C:\\Program Files\\Tencent\\QQNT',
    'C:\\Program Files (x86)\\Tencent\\QQNT',
    'D:\\Program Files\\Tencent\\QQNT',
    'D:\\Tencent\\QQNT'
  ].map((s) => String(s || '').trim()).filter(Boolean);

  const qqRoot = candidates.find((dir) => fs.existsSync(path.join(dir, 'versions', 'config.json')) || fs.existsSync(path.join(dir, 'QQ.exe'))) || '';
  if (!qqRoot) return { found: false, regVersion: hkcuVer };

  const versionsDir = path.join(qqRoot, 'versions');
  const vCfg = readJsonSafe(path.join(versionsDir, 'config.json')) || null;
  const curVersion = String(vCfg?.curVersion || '').trim();
  const readyVersion = String(vCfg?.readyVersion || '').trim();
  const readyInstaller = String(vCfg?.readyInstaller || '').trim();
  const curDirExists = curVersion ? fs.existsSync(path.join(versionsDir, curVersion)) : false;

  const extraRiskEntries = [];
  try {
    for (const ent of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      const name = ent.name;
      if (name === curVersion) continue;
      if (isQqVersionRisky(name)) extraRiskEntries.push(name);
    }
  } catch {}

  return {
    found: true,
    qqRoot,
    regVersion: hkcuVer,
    hasConfig: Boolean(vCfg),
    curVersion,
    curDirExists,
    readyVersion,
    readyInstaller,
    extraRiskEntries
  };
}

function collectSecretValues(cfg = {}, bridgeDir = '') {
  const secrets = new Set();
  try {
    const tokFile = path.join(bridgeDir, 'state', 'console-token');
    if (fs.existsSync(tokFile)) {
      const t = fs.readFileSync(tokFile, 'utf8').trim();
      if (t.length >= 6) secrets.add(t);
    }
  } catch {}
  const walk = (obj, keyHint = '') => {
    if (!obj) return;
    if (typeof obj === 'string') {
      if (obj.length >= 6 && /(?:token|secret|password|passwd|apikey|api_key|cookie|auth|credential)/i.test(keyHint)) {
        secrets.add(obj);
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) walk(item, keyHint);
      return;
    }
    if (typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) walk(v, k);
    }
  };
  walk(cfg);
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function createRedactor({ cfg = {}, bridgeDir = '' } = {}) {
  const literalSecrets = collectSecretValues(cfg, bridgeDir);
  const currentUser = (() => { try { return os.userInfo().username || ''; } catch { return ''; } })();
  return function redactText(input) {
    let text = String(input || '');
    let count = 0;
    for (const sec of literalSecrets) {
      if (text.includes(sec)) {
        text = text.split(sec).join('[REDACTED]');
        count++;
      }
    }
    text = text.replace(/((?:Authorization\s*[:=]\s*)?)Bearer\s+[A-Za-z0-9._\-+/=]{6,}/gi, (_m, pfx) => { count++; return `${pfx}Bearer [REDACTED]`; });
    text = text.replace(
      /((?:console[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|password|passwd|secret|authorization|cookie|session[_-]?id)["']?\s*[:=：]\s*["']?)([^\s"'`,;}\]\n]{3,})/gi,
      (_m, prefix, val) => {
        if (val === 'Bearer' || val === '[REDACTED]') return `${prefix}${val}`;
        count++;
        return `${prefix}[REDACTED]`;
      }
    );
    if (currentUser) {
      const escapedUser = currentUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(`([A-Za-z]:\\\\Users\\\\)${escapedUser}(?=\\\\|$)`, 'gi'), '$1<USER>');
    }
    return { text, count };
  };
}

function readTextHeadTailSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function inspectCliRuntimeChecks({ cfg = {}, bridgeDir = '', iso = {}, readJsonSafe }) {
  const cliCfg = cfg?.antigravityCli || {};
  const wakeCfg = cfg?.socialV2?.wake || {};
  const model = String(cliCfg.model || 'gemini-4-hydrogen-low').trim();
  const effort = String(cliCfg.effort || 'low').trim();
  const hardRotateTok = Number(cliCfg.hardRotateInputTokens ?? 120000);
  const batchWin = Number(wakeCfg.batchWindowMs ?? 3500);

  // 1. 档位与防呆阈值
  const tuningWarnings = [];
  if (/^(high|xhigh|max)$/i.test(effort) || /pro|opus|sonnet/i.test(model)) {
    tuningWarnings.push(`模型/推理偏重(${model}/${effort})`);
  }
  if (hardRotateTok > 0 && hardRotateTok < 80000) {
    tuningWarnings.push(`hardRotateInputTokens=${hardRotateTok} 过小(CLI 走 --conversation 服务端缓存，过小会频发失忆并增加首轮全量重建开销)`);
  }
  if (batchWin > 0 && batchWin < 1200) {
    tuningWarnings.push(`batchWindowMs=${batchWin}ms 过短(易将连发消息拆成多轮冷启动)`);
  }
  const tuningItem = tuningWarnings.length
    ? {
        name: 'CLI 档位与防呆阈值',
        status: 'warn',
        detail: tuningWarnings.join('；'),
        fixHint: '日常推荐 model=gemini-4-hydrogen-low、effort=low、hardRotateInputTokens=120000、batchWindowMs=1500~3500。'
      }
    : {
        name: 'CLI 档位与防呆阈值',
        status: 'pass',
        detail: `${model}/${effort} | 硬轮换 ${hardRotateTok} tok | 防抖 ${batchWin}ms`,
        fixHint: ''
      };

  // 2. 全局 .gemini 插件/MCP 负担
  const targetUser = iso?.taskExists && iso?.taskUser ? String(iso.taskUser) : '';
  const targetHome = targetUser ? path.join(path.dirname(os.homedir()), targetUser) : os.homedir();
  const pluginsDir = path.join(targetHome, '.gemini', 'config', 'plugins');
  const globalMcpFile = path.join(targetHome, '.gemini', 'config', 'mcp_config.json');
  let plugins = [];
  let pluginAccess = 'missing';
  try {
    if (fs.existsSync(pluginsDir)) {
      plugins = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      pluginAccess = 'ok';
    }
  } catch (err) {
    pluginAccess = err?.code || 'restricted';
  }
  const mcpObj = readJsonSafe(globalMcpFile, null);
  const globalMcpCount = mcpObj?.mcpServers && typeof mcpObj.mcpServers === 'object'
    ? Object.keys(mcpObj.mcpServers).length
    : 0;
  const pluginItem = (!iso?.taskExists && (plugins.length > 0 || globalMcpCount > 0))
    ? {
        name: 'CLI 全局插件负载',
        status: 'warn',
        detail: `同账号直跑检测到全局插件 ${plugins.length} 个 [${plugins.join(', ')}]、全局 MCP ${globalMcpCount} 个，每轮冷启 agy.exe 都会加载`,
        fixHint: '如感首字较慢，建议用「账户隔离 / 隔离管理」隔离桌面个人插件，或停用非必要全局插件。'
      }
    : {
        name: 'CLI 全局插件负载',
        status: 'pass',
        detail: iso?.taskExists
          ? `隔离用户 ${targetUser}（${pluginAccess === 'ok' || pluginAccess === 'missing' ? `插件 ${plugins.length} 个 / 全局 MCP ${globalMcpCount} 个` : '受系统隔离保护'}）`
          : `宿主环境干净（全局插件 0 个 / 全局 MCP 0 个）`,
        fixHint: ''
      };

  // 3. 历史耗时统计 + 核心门禁补丁校验
  const usageTail = tailLinesSafe(path.join(bridgeDir, 'state', 'antigravity-cli-usage.jsonl'), 60);
  const privDurs = [];
  let lastPrivDur = 0;
  let lastPrivCtx = 0;
  for (const ln of usageTail) {
    try {
      const row = JSON.parse(ln);
      if (String(row?.key || '').startsWith('private:') && Number(row?.durationMs) > 0) {
        privDurs.push(Number(row.durationMs));
        lastPrivDur = Number(row.durationMs);
        lastPrivCtx = Number(row.contextTokens || 0);
      }
    } catch {}
  }
  privDurs.sort((a, b) => a - b);
  const privMin = privDurs[0] || 0;
  const privP50 = privDurs.length ? privDurs[Math.floor(privDurs.length / 2)] : 0;
  const usageSummaryText = privDurs.length
    ? `私聊近${privDurs.length}轮 最快=${(privMin / 1000).toFixed(1)}s 中位=${(privP50 / 1000).toFixed(1)}s 末轮=${(lastPrivDur / 1000).toFixed(1)}s(ctx=${lastPrivCtx})`
    : '尚无私聊耗时记录';

  const coreBridgeDir = path.resolve(bridgeDir, '..', '..', 'packages', 'core', 'bridge');
  const stickerSrc = readTextHeadTailSafe(path.join(coreBridgeDir, 'src', 'voice-sticker-ops.js'))
    || readTextHeadTailSafe(path.join(bridgeDir, 'src', 'voice-sticker-ops.js'));
  const cliSrc = readTextHeadTailSafe(path.join(bridgeDir, 'src', 'antigravity-cli.js'))
    || readTextHeadTailSafe(path.join(coreBridgeDir, 'src', 'antigravity-cli.js'));
  const missingGuards = [];
  if (stickerSrc && !/VLM防垃圾拦截|VLM未就绪/.test(stickerSrc)) missingGuards.push('表情包 VLM Fail-Closed 门禁');
  if (cliSrc && !/if\s*\(\s*rotateHook\s*&&\s*isChatKey\s*\(\s*key\s*\)\s*\)/.test(cliSrc)) missingGuards.push('clearConversation isChatKey 守卫');

  const runtimeGateItem = missingGuards.length
    ? {
        name: 'CLI 底层门禁与耗时基线',
        status: 'warn',
        detail: `缺少安全门禁 [${missingGuards.join('、')}] | ${usageSummaryText}`,
        fixHint: '请执行 npm run update 或恢复 packages/core/bridge/src/voice-sticker-ops.js；排查耗时可跑 node bridge/scripts/agy-cli-selfcheck.mjs --bench。'
      }
    : {
        name: 'CLI 底层门禁与耗时基线',
        status: 'pass',
        detail: `核心门禁就绪 | ${usageSummaryText}`,
        fixHint: ''
      };

  return {
    items: [tuningItem, pluginItem, runtimeGateItem],
    usageSummaryText,
    pluginSummaryText: `plugins=${plugins.length}, globalMcp=${globalMcpCount}`
  };
}

export function createDiagnostics({
  hereDir,
  bridgeDir,
  getServices = () => [],
  probe,
  fetchBridgeJson,
  getIsolationStatus,
  readJsonSafe,
  appLabel = 'TealBridge'
}) {
  function resolveClientDataDir() {
    try {
      return resolveDataDir('', { codeRoot: bridgeDir });
    } catch {
      if (fs.existsSync(path.join(bridgeDir, 'config.json'))) return bridgeDir;
      return path.resolve(bridgeDir, '..', 'data');
    }
  }

  async function runEnvDiagnostics() {
    const items = [];
    const dataDir = resolveClientDataDir();
    const cfg = readJsonSafe(path.join(dataDir, 'config.json')) || readJsonSafe(path.join(bridgeDir, 'config.json')) || null;

    // 1. Node.js 版本
    const ver = parseNodeMajorMinor(process.version);
    if (ver.major > 22 || (ver.major === 22 && ver.minor >= 13)) {
      items.push({ name: 'Node.js 运行版本', status: 'pass', detail: `${process.version}（符合 >= 22.13 要求）`, fixHint: '' });
    } else if (ver.major >= 20) {
      items.push({ name: 'Node.js 运行版本', status: 'warn', detail: `${process.version}（建议升级至 Node 22.13+）`, fixHint: '如遇语法或依赖报错，请安装最新 Node 22 LTS。' });
    } else {
      items.push({ name: 'Node.js 运行版本', status: 'fail', detail: `${process.version}（版本过低）`, fixHint: '请先安装 Node 22.13 及以上版本。' });
    }

    // 2. 桥接配置与 node_modules 依赖
    const hasNm = fs.existsSync(path.join(bridgeDir, 'node_modules'));
    if (!cfg) {
      items.push({ name: '桥接配置与依赖', status: 'fail', detail: '未找到或无法解析 config.json', fixHint: '先启动一次桥接自动生成 data/config.json，或检查编码是否为 UTF-8。' });
    } else if (!hasNm) {
      items.push({ name: '桥接配置与依赖', status: 'fail', detail: '缺少 bridge/node_modules 依赖目录', fixHint: '请在 bridge 目录运行 npm install。' });
    } else {
      items.push({ name: '桥接配置与依赖', status: 'pass', detail: `config.json (${dataDir === bridgeDir ? '同目录' : '已分离 data 目录'}) 与依赖就绪`, fixHint: '' });
    }

    // 3. Antigravity CLI 可执行文件与工作区
    const cliCfg = cfg?.antigravityCli || {};
    const cliCandidates = [
      String(cliCfg.cliPath || '').trim(),
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app', 'bin', 'agy.exe'),
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'agy.exe')
    ].filter(Boolean);
    const resolvedCli = cliCandidates.find((p) => fs.existsSync(p)) || '';
    const wsDir = String(cliCfg.workspaceDir || '').trim();
    const wsOk = wsDir ? fs.existsSync(wsDir) : false;
    if (cliCfg.enabled === false) {
      items.push({ name: 'Antigravity CLI 通道', status: 'pass', detail: '纯 DSH 模式（已关闭 CLI 通道，无需配置）', fixHint: '' });
    } else if (!resolvedCli) {
      items.push({ name: 'Antigravity CLI 程序', status: 'fail', detail: `未找到 agy.exe（配置：${cliCfg.cliPath || '默认路径'}）`, fixHint: '确认已安装 Antigravity 或在 config.json 写对 cliPath。' });
    } else if (wsDir && !wsOk) {
      items.push({ name: 'Antigravity 工作区目录', status: 'fail', detail: `沙箱目录不存在：${wsDir}`, fixHint: '先创建该工作区文件夹或核对 antigravityCli.workspaceDir。' });
    } else {
      items.push({ name: 'Antigravity CLI 与工作区', status: 'pass', detail: `已就位（${path.basename(resolvedCli)}）`, fixHint: '' });
    }

    // 4. 代理端口连通性（仅启用 Antigravity CLI 时需要检测）
    if (cliCfg.enabled !== false) {
      const proxyUrl = String(cliCfg.proxyUrl ?? 'http://127.0.0.1:7890').trim();
      if (proxyUrl) {
        try {
          const u = new URL(proxyUrl);
          const pHost = u.hostname || '127.0.0.1';
          const pPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
          const proxyUp = await probeHostPort(pHost, pPort, 900);
          items.push(proxyUp
            ? { name: '本地代理端口', status: 'pass', detail: `${pHost}:${pPort} 已连通`, fixHint: '' }
            : { name: '本地代理端口', status: 'fail', detail: `${pHost}:${pPort} 连不上`, fixHint: '先打开代理软件的 HTTP/混合端口（注意日常别长期开 TUN）。' }
          );
        } catch {
          items.push({ name: '本地代理端口', status: 'warn', detail: `代理地址格式异常：${proxyUrl}`, fixHint: '请写成类似 http://127.0.0.1:7890 的格式。' });
        }
      } else {
        items.push({ name: '本地代理端口', status: 'warn', detail: '当前未配置代理（direct 直连）', fixHint: '国内网络访问 Google 模型通常需要配置本地代理端口。' });
      }
    }

    // 5. 主进程（3100）+ 标准 OneBot v11 网关 + 账号归属与冷却态
    let consoleTok = '';
    try { consoleTok = fs.readFileSync(path.join(dataDir, 'state', 'console-token'), 'utf8').trim(); } catch {}
    if (!consoleTok) {
      try { consoleTok = fs.readFileSync(path.join(bridgeDir, 'state', 'console-token'), 'utf8').trim(); } catch {}
    }
    const obCfg = { ...(cfg?.snowluma || {}), ...(cfg?.onebot || {}) };
    const obMode = obCfg.mode || 'ws-reverse';
    let obPort = 3001;
    try {
      if (obCfg.wsUrl) obPort = Number(new URL(obCfg.wsUrl).port) || 3001;
    } catch {}
    const consolePort = Number(cfg?.consolePort) || 3100;
    const [bridgeUp, obForwardUp] = await Promise.all([probe(consolePort), obMode === 'ws-reverse' ? Promise.resolve(false) : probe(obPort)]);
    const statusJson = bridgeUp ? await fetchBridgeJson('/api/status', consoleTok, 1200) : null;
    const cliSummary = bridgeUp ? await fetchBridgeJson('/api/antigravity-cli', consoleTok, 1200) : null;
    const iso = await getIsolationStatus({ force: true, chatBrain: statusJson?.chatBrain || null });

    if (!bridgeUp) {
      items.push({ name: `${appLabel}主进程 (3100)`, status: 'fail', detail: '端口 3100 未运行', fixHint: `请在左侧「${appLabel}主进程」卡片点击启动。` });
    } else if (cliCfg.enabled === false) {
      const oaiReady = Boolean(cfg?.openaiCompat?.enabled && cfg?.openaiCompat?.apiKey);
      const dshPort = Number(new URL(cfg?.dsh?.baseUrl || 'http://127.0.0.1:3080').port) || 3080;
      const dshUp = await probe(dshPort);
      if (dshUp || statusJson?.dshReady) {
        items.push({ name: '主进程与推理中枢', status: 'pass', detail: `${appLabel} (3100) + DSH (${dshPort}) 就绪 · 模型 ${cfg?.dsh?.model || 'deepseek-v4.1-flash'}`, fixHint: '' });
      } else if (oaiReady) {
        items.push({ name: '主进程与通用接口', status: 'pass', detail: `${appLabel} (3100) + 通用 OpenAI 接口已启用（${cfg?.openaiCompat?.model || 'deepseek-chat'}）`, fixHint: '' });
      } else {
        items.push({ name: '推理中枢 (DSH 3080)', status: 'warn', detail: `主进程 (3100) 在线，但 DSH (${dshPort}) 未连接且未启用通用 API Key`, fixHint: '请启动左侧「DSH 中枢」，或在控制台「运行总览 → 通用 OpenAI/DeepSeek 接口」填入 Key。' });
      }
    } else {
      const acc = cliSummary?.account || {};
      const cooldown = cliSummary?.runtime?.inCooldown;
      if (!acc.loggedIn) {
        items.push({ name: 'Google 小号登录态', status: 'fail', detail: `主进程运行于 ${cliSummary?.osUser || iso.bridgeOsUser || '-'}，但未检测到已登录凭据`, fixHint: '点「账户隔离 / 隔离管理」走向导完成 Google 登录，并回复一句 hi 后再关窗。' });
      } else if (cooldown) {
        items.push({ name: 'Google 小号运行态', status: 'warn', detail: `${acc.email || '已登录'} 当前处于异常冷却（剩 ${cliSummary.runtime.cooldownLeftSec}s）：${String(cliSummary.runtime.lastError || '').slice(0, 80)}`, fixHint: '可点「查额度」确认是否限额或代理异常；冷却结束后自动恢复。' });
      } else {
        items.push({ name: 'Google 小号与主进程', status: 'pass', detail: `在线 · ${iso.bridgeOsUser || cliSummary?.osUser || '-'} · ${acc.email || '已登录'}`, fixHint: '' });
      }
    }

    const sl = statusJson?.onebot || statusJson?.snowluma || null;
    const botOk = Boolean(sl?.connected && sl?.accountOnline !== false);
    if (obMode === 'ws-reverse') {
      if (!bridgeUp) {
        items.push({ name: 'OneBot v11 反向WS', status: 'fail', detail: '主进程未运行，无法接收机器人连入', fixHint: '先启动桥接主进程，再在 NapCat / LLOneBot / Lagrange / OpenQQ 中填入反向 WS 地址。' });
      } else if (sl && !botOk) {
        items.push({ name: 'OneBot v11 反向WS', status: 'warn', detail: `正在监听 ws://127.0.0.1:${consolePort}${obCfg.reversePath || '/onebot/v11/ws'}，等待机器人连入`, fixHint: '请在控制台「OneBot 接入向导」复制反向地址到你的机器人框架并保存启用。' });
      } else {
        const nick = statusJson?.selfNickname || '';
        items.push({ name: 'OneBot v11 反向WS', status: 'pass', detail: nick ? `已连接（QQ：${nick}）` : '反向 WebSocket 已建立连接', fixHint: '' });
      }
    } else if (!obForwardUp && !botOk) {
      items.push({ name: `OneBot v11 网关 (${obPort})`, status: 'fail', detail: `端口 ${obPort} 未监听`, fixHint: '请先启动你的 OneBot 框架（NapCat / LLOneBot / Lagrange / OpenQQ）并在接入向导测试连接。' });
    } else if (bridgeUp && sl && !botOk) {
      items.push({ name: `OneBot v11 网关 (${obPort})`, status: 'warn', detail: sl.hint || sl.goodError || '网关端口在线，但尚未完成握手（或刚启动重连中）', fixHint: '检查 Access Token 是否一致，或在控制台「OneBot 接入向导」点测试连接。' });
    } else if (bridgeUp && sl && sl.degraded) {
      items.push({ name: `OneBot v11 网关 (${obPort})`, status: 'warn', detail: sl.hint || sl.goodError || '网关接收链路存在降级警告', fixHint: '可在 QQ 发“在吗”确认实时收发。' });
    } else {
      const nick = statusJson?.selfNickname || statusJson?.chatBrain?.qqNickname || '';
      const src = sl?.goodSource ? ` · ${sl.goodSource}正常` : '';
      items.push({ name: `OneBot v11 网关 (${obPort})`, status: 'pass', detail: nick ? `已连接（QQ：${nick}${src}）` : `端口 ${obPort} 与桥接握手正常${src}`, fixHint: '' });
    }

    // 5.5 QQNT 版本检测（仅作为信息提示，不强绑定单一框架）
    const qqInfo = await detectQqntInfo(readJsonSafe);
    if (qqInfo.found && qqInfo.hasConfig) {
      const ver = qqInfo.curVersion || qqInfo.regVersion || '';
      if (qqInfo.curVersion && !qqInfo.curDirExists) {
        items.push({
          name: 'QQ 客户端完整性',
          status: 'warn',
          detail: `versions\\config.json 指向 ${qqInfo.curVersion}，但对应目录缺失`,
          fixHint: '如正在使用桌面 QQNT，建议确认安装目录完整。'
        });
      } else if (ver) {
        items.push({ name: 'QQ 客户端版本', status: 'pass', detail: `检测到本机 QQNT ${ver}`, fixHint: '' });
      }
    }

    // 5.6 客户端服务看护开关检查
    const clientSettings = readJsonSafe(path.join(hereDir, 'settings.json'))
      || readJsonSafe(path.join(hereDir, '..', '..', 'packages', 'core', 'client', 'settings.example.json'))
      || {};
    if (clientSettings.autoStart === false) {
      items.push({
        name: '客户端服务看护',
        status: 'warn',
        detail: '当前处于关闭状态（autoStart=false），服务掉线后不会自动补起',
        fixHint: '点击客户端左侧「运行概览 → 服务看护」开关打开即可。'
      });
    }

    // 6. 隔离态一致性 & ffmpeg 可用性
    if (iso.taskExists) {
      const matched = !bridgeUp || !iso.bridgeOsUser || iso.bridgeOsUser.toLowerCase() === String(iso.taskUser || '').toLowerCase();
      items.push(matched
        ? { name: 'Windows 独立账户隔离', status: 'pass', detail: `已开启（计划任务用户 ${iso.taskUser}）`, fixHint: '' }
        : { name: 'Windows 独立账户隔离', status: 'warn', detail: `计划任务为 ${iso.taskUser}，但当前 3100 运行在 ${iso.bridgeOsUser}`, fixHint: '点击主进程「关闭」再「启动」，切回隔离账户托管运行。' }
      );
    }

    const ffCfg = String(cfg?.socialV2?.voice?.ffmpegPath || '').trim();
    if (ffCfg) {
      const ffExists = fs.existsSync(ffCfg);
      const inPrivateProfile = iso.taskExists && /^[A-Za-z]:\\Users\\([^\\]+)/i.test(ffCfg)
        && !ffCfg.toLowerCase().includes(`\\users\\${String(iso.taskUser || '').toLowerCase()}\\`);
      if (!ffExists) {
        items.push({ name: '音视频工具 ffmpeg', status: 'warn', detail: `配置路径不存在：${ffCfg}`, fixHint: '核对 socialV2.voice.ffmpegPath 或重跑隔离向导授权。' });
      } else if (inPrivateProfile) {
        items.push({ name: '音视频工具 ffmpeg', status: 'warn', detail: '路径位于宿主个人目录，隔离账户需有只读权限（已由向导/环境注入兜底时可正常用）', fixHint: '若发语音/压表情包报 ENOENT，重跑一次「隔离管理」自动授 RX 权。' });
      } else {
        items.push({ name: '音视频工具 ffmpeg', status: 'pass', detail: `就绪（${path.basename(ffCfg)}）`, fixHint: '' });
      }
    } else {
      const sysFf = await whereExeExists('ffmpeg.exe');
      items.push(sysFf
        ? { name: '音视频工具 ffmpeg', status: 'pass', detail: '系统 PATH 中存在 ffmpeg', fixHint: '' }
        : { name: '音视频工具 ffmpeg', status: 'pass', detail: '未配置语音转码工具（纯文字聊天版可忽略）', fixHint: '' }
      );
    }

    if (cfg && cliCfg.enabled !== false) {
      const cliChecks = inspectCliRuntimeChecks({ cfg, bridgeDir, iso, readJsonSafe });
      items.push(...cliChecks.items);
    }

    let passCount = 0;
    let warnCount = 0;
    let failCount = 0;
    for (const it of items) {
      if (it.status === 'pass') passCount++;
      else if (it.status === 'warn') warnCount++;
      else failCount++;
    }
    return {
      ok: true,
      checkedAt: new Date().toISOString(),
      passCount,
      warnCount,
      failCount,
      items
    };
  }

  async function buildRedactedDiagBundle() {
    const dataDir = resolveClientDataDir();
    const cfg = readJsonSafe(path.join(dataDir, 'config.json')) || readJsonSafe(path.join(bridgeDir, 'config.json')) || {};
    const redact = createRedactor({ cfg, bridgeDir });
    const envCheck = await runEnvDiagnostics();
    const svcs = getServices();
    const svcStatus = await Promise.all(svcs.map(async (s) => ({
      id: s.id,
      name: s.name,
      port: s.port || null,
      up: s.port ? await probe(s.port) : null
    })));

    let consoleTok = '';
    try { consoleTok = fs.readFileSync(path.join(dataDir, 'state', 'console-token'), 'utf8').trim(); } catch {}
    if (!consoleTok) {
      try { consoleTok = fs.readFileSync(path.join(bridgeDir, 'state', 'console-token'), 'utf8').trim(); } catch {}
    }
    const bridgeUp = svcStatus.find((x) => x.id === 'bridge')?.up;
    const [statusJson, cliSummary, iso] = await Promise.all([
      bridgeUp ? fetchBridgeJson('/api/status', consoleTok, 1000) : null,
      bridgeUp ? fetchBridgeJson('/api/antigravity-cli', consoleTok, 1000) : null,
      getIsolationStatus({ force: true })
    ]);

    const extraUsernames = [iso?.taskUser, iso?.bridgeOsUser, iso?.currentOsUser].filter(Boolean);
    const lines = [
      `=== ${appLabel}客户端 · 脱敏诊断摘要 ===`,
      `生成时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      `系统环境: ${process.platform} ${os.release()} | Node ${process.version}`,
      `账户隔离: taskExists=${Boolean(iso.taskExists)} taskUser=${anonymizeOsAccount(iso.taskUser, iso.currentOsUser)} bridgeOsUser=${anonymizeOsAccount(iso.bridgeOsUser, iso.currentOsUser)} currentOsUser=${anonymizeOsAccount(iso.currentOsUser, iso.currentOsUser)}`,
      '',
      '--- 服务端口状态 ---',
      ...svcStatus.map((s) => `- ${s.name}${s.port ? ` (${s.port})` : ''}: ${s.up === null ? '无端口' : (s.up ? '在线' : '离线')}`),
      '',
      `--- 环境自检汇总 (通过 ${envCheck.passCount} / 提醒 ${envCheck.warnCount} / 失败 ${envCheck.failCount}) ---`,
      ...envCheck.items.map((it) => `- [${it.status.toUpperCase()}] ${it.name}: ${it.detail}${it.fixHint ? ` | 建议: ${it.fixHint}` : ''}`),
      ''
    ];

    if (cliSummary) {
      const u5 = cliSummary.usage?.rolling5h || {};
      const ut = cliSummary.usage?.today || {};
      lines.push('--- Antigravity CLI 运行态 ---');
      lines.push(`- model=${cliSummary.config?.model}/${cliSummary.config?.effort} | ready=${cliSummary.ready} | account=${cliSummary.account?.email ? 'signed-in' : '-'} | roleMode=${statusJson?.roleMode || '-'}`);
      lines.push(`- 冷却=${cliSummary.runtime?.inCooldown ? `${cliSummary.runtime.cooldownLeftSec}s` : '否'} | lastErrorCategory=${classifyDiagnosticError(cliSummary.runtime?.lastError)}`);
      lines.push(`- 5h统计: ${u5.calls ?? 0}轮 / ${u5.totalTokens ?? 0} tok (命中 ${u5.cacheHitRate ?? 0}%) | 今日: ${ut.calls ?? 0}轮 / ${ut.totalTokens ?? 0} tok`);
      const cliBundleInfo = inspectCliRuntimeChecks({ cfg, bridgeDir, iso, readJsonSafe });
      lines.push(`- CLI基线: ${cliBundleInfo.usageSummaryText} | ${cliBundleInfo.pluginSummaryText}`);
      lines.push('');
    }

    const bridgeTailRaw = tailLinesSafe(path.join(dataDir, 'state', 'bridge.log'), 20).join('\n')
      || tailLinesSafe(path.join(bridgeDir, 'state', 'bridge.log'), 20).join('\n');
    const bridgeTail = bridgeTailRaw ? sanitizeBridgeLogForDiag(bridgeTailRaw).split('\n').filter(Boolean) : [];
    if (bridgeTail.length) {
      lines.push('--- 桥接最近日志 (脱敏摘要，最后 20 行) ---', ...bridgeTail, '');
    }
    const clientErrRaw = tailLinesSafe(path.join(hereDir, 'logs', 'client.err.log'), 12).join('\n');
    const clientErrTail = clientErrRaw ? sanitizeBridgeLogForDiag(clientErrRaw).split('\n').filter(Boolean) : [];
    if (clientErrTail.length) {
      lines.push('--- 客户端错误日志 (脱敏摘要，最后 12 行) ---', ...clientErrTail, '');
    }

    const r1 = redact(lines.join('\n'));
    const r2 = redactDiagnosticText(r1.text, {
      knownPaths: { DATA_DIR: dataDir, CODE_DIR: bridgeDir, CLIENT_DIR: hereDir },
      extraUsernames,
    });
    const text = r2.text;
    const count = r1.count + r2.count;
    return {
      ok: true,
      text,
      lineCount: text.split('\n').length,
      redactedCount: count,
      extraUsernames,
    };
  }

  async function buildRedactedDiagZip() {
    const dataDir = resolveClientDataDir();
    const bundle = await buildRedactedDiagBundle();
    const cfg = readJsonSafe(path.join(dataDir, 'config.json'), null)
      || readJsonSafe(path.join(bridgeDir, 'config.json'), {});
    const extraSecrets = [];
    for (const tokPath of [path.join(dataDir, 'state', 'console-token'), path.join(bridgeDir, 'state', 'console-token')]) {
      try { if (fs.existsSync(tokPath)) extraSecrets.push(fs.readFileSync(tokPath, 'utf8').trim()); } catch {}
    }
    const rawBridgeTail = tailLinesSafe(path.join(dataDir, 'state', 'bridge.log'), 120).join('\n')
      || tailLinesSafe(path.join(bridgeDir, 'state', 'bridge.log'), 120).join('\n');
    const entries = [
      { name: 'client-diag-summary.txt', content: bundle.text || '' },
      { name: 'bridge-log-tail.txt', content: rawBridgeTail ? sanitizeBridgeLogForDiag(rawBridgeTail) : '(无日志)' },
      { name: 'client-err-tail.txt', content: sanitizeBridgeLogForDiag(tailLinesSafe(path.join(hereDir, 'logs', 'client.err.log'), 60).join('\n')) || '(无日志)' },
    ];
    return buildRedactedDiagnosticsZip(entries, {
      cfg,
      extraSecrets,
      extraUsernames: bundle.extraUsernames || [],
      knownPaths: { DATA_DIR: dataDir, CODE_DIR: bridgeDir, CLIENT_DIR: hereDir },
    });
  }

  return { runEnvDiagnostics, buildRedactedDiagBundle, buildRedactedDiagZip };
}

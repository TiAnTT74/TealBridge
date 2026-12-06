// bridge/scripts/agy-cli-selfcheck.mjs
// Antigravity CLI 运行底层与性能防呆一键自检（只读诊断，支持 --bench 实测裸冷启耗时，--json 输出机器格式）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDataDir, setCodeRoot } from '../../../packages/core/bridge/src/runtime-paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(__dirname, '..');
setCodeRoot(BRIDGE_DIR);
const DATA_DIR = resolveDataDir();
const STATE_DIR = path.join(DATA_DIR, 'state');

const args = new Set(process.argv.slice(2));
const RUN_BENCH = args.has('--bench');
const JSON_OUT = args.has('--json');

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function resolveCliBinary(cfgCliPath) {
  const candidates = [
    String(cfgCliPath || '').trim(),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app', 'bin', 'agy.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity', 'agy.exe')
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    const hit = execFileSync('where.exe', ['agy.exe'], { encoding: 'utf8', windowsHide: true, timeout: 2500 })
      .split(/\r?\n/)[0]?.trim();
    if (hit && fs.existsSync(hit)) return hit;
  } catch {}
  return '';
}

function detectIsolatedTaskUser() {
  for (const taskName of ['TealBridge-Bridge', 'Hakimi-Bridge']) {
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue).Principal.UserId`],
        { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out) {
        const shortUser = out.includes('\\') ? out.split('\\').pop() : out;
        return { taskName, user: shortUser };
      }
    } catch {}
  }
  return { taskName: '', user: '' };
}

function inspectUserGeminiLoad(targetUser) {
  const userHome = targetUser
    ? path.join(path.dirname(os.homedir()), targetUser)
    : os.homedir();
  const pluginsDir = path.join(userHome, '.gemini', 'config', 'plugins');
  const mcpFile = path.join(userHome, '.gemini', 'config', 'mcp_config.json');
  const rulesFile = path.join(userHome, '.gemini', 'AGENTS.md');
  const altRulesFile = path.join(userHome, '.gemini', 'config', 'AGENTS.md');

  let plugins = [];
  let pluginsAccess = 'missing';
  try {
    if (fs.existsSync(pluginsDir)) {
      plugins = fs.readdirSync(pluginsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      pluginsAccess = 'ok';
    }
  } catch (err) {
    pluginsAccess = err?.code || 'error';
  }

  let globalMcpCount = 0;
  let globalMcpNames = [];
  const mcpObj = readJsonSafe(mcpFile, null);
  if (mcpObj?.mcpServers && typeof mcpObj.mcpServers === 'object') {
    globalMcpNames = Object.keys(mcpObj.mcpServers);
    globalMcpCount = globalMcpNames.length;
  }

  const globalAgentsBytes = fs.existsSync(altRulesFile)
    ? fs.statSync(altRulesFile).size
    : (fs.existsSync(rulesFile) ? fs.statSync(rulesFile).size : 0);

  return { userHome, plugins, pluginsAccess, globalMcpCount, globalMcpNames, globalAgentsBytes };
}

function median(sorted) {
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function inspectUsageStats() {
  const usageFile = path.join(STATE_DIR, 'antigravity-cli-usage.jsonl');
  if (!fs.existsSync(usageFile)) return null;
  const lines = readTextSafe(usageFile).trim().split(/\r?\n/).filter(Boolean).slice(-200);
  const rows = [];
  for (const ln of lines) {
    try { rows.push(JSON.parse(ln)); } catch {}
  }
  if (!rows.length) return null;

  const summarize = (subset) => {
    const durs = subset.map((r) => Number(r.durationMs) || 0).filter((n) => n > 0).sort((a, b) => a - b);
    const ctxs = subset.map((r) => Number(r.contextTokens) || 0).filter((n) => n > 0);
    const last = subset[subset.length - 1] || null;
    return {
      count: subset.length,
      minMs: durs[0] || 0,
      p50Ms: median(durs),
      maxMs: durs[durs.length - 1] || 0,
      lastDurationMs: Number(last?.durationMs) || 0,
      lastContextTokens: Number(last?.contextTokens) || 0,
      maxContextTokens: ctxs.length ? Math.max(...ctxs) : 0
    };
  };

  return {
    totalRows: rows.length,
    privateStats: summarize(rows.filter((r) => String(r.key || '').startsWith('private:'))),
    groupStats: summarize(rows.filter((r) => String(r.key || '').startsWith('group:')))
  };
}

function inspectHookAudit(wsDir) {
  if (!wsDir) return null;
  const auditFile = path.join(wsDir, 'logs', 'hook-audit.jsonl');
  if (!fs.existsSync(auditFile)) return null;
  const lines = readTextSafe(auditFile).trim().split(/\r?\n/).filter(Boolean).slice(-80);
  const entries = [];
  for (const ln of lines) {
    try { entries.push(JSON.parse(ln)); } catch {}
  }
  if (!entries.length) return null;
  const toolCounts = {};
  let denyCount = 0;
  for (const e of entries) {
    const name = e.mcpTool || e.toolName || 'unknown';
    toolCounts[name] = (toolCounts[name] || 0) + 1;
    if (e.decision === 'deny') denyCount += 1;
  }
  return {
    sampled: entries.length,
    denyCount,
    waitCalls: toolCounts.qq_wait_for_messages || 0,
    sendCalls: (toolCounts.qq_send_message || 0) + (toolCounts.qq_send_sticker || 0),
    topTools: Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).slice(0, 6)
  };
}

function inspectCodeParity(wsDir) {
  const stickerOpsSrc = readTextSafe(path.join(BRIDGE_DIR, 'src', 'voice-sticker-ops.js'));
  const cliSrc = readTextSafe(path.join(BRIDGE_DIR, 'src', 'antigravity-cli.js'));
  const bridgeSrc = readTextSafe(path.join(BRIDGE_DIR, 'src', 'bridge.js'));
  const guardPath = wsDir ? path.join(wsDir, '.agents', 'scripts', 'pre-tool-guard.mjs') : '';
  const guardSrc = guardPath ? readTextSafe(guardPath) : '';

  const hasStickerFailClosed = /VLM防垃圾拦截|VLM未就绪/.test(stickerOpsSrc);
  const hasCliVisionFallback = /analyzeImageViaCli/.test(stickerOpsSrc) && /analyzeImageViaCli/.test(bridgeSrc);
  const hasIsChatKeyGuard = /if\s*\(\s*rotateHook\s*&&\s*isChatKey\s*\(\s*key\s*\)\s*\)/.test(cliSrc);
  const hasVisionTmpWhitelist = /\.tmp-vision-worker/.test(guardSrc);
  const hasSimPresetBlock = /simPresetBlock/.test(bridgeSrc);

  return {
    hasStickerFailClosed,
    hasCliVisionFallback,
    hasIsChatKeyGuard,
    hasVisionTmpWhitelist,
    hasSimPresetBlock
  };
}

function runBench(cliBin, wsDir, cliCfg) {
  const model = String(cliCfg.model || 'gemini-4-hydrogen-low');
  const effort = String(cliCfg.effort || 'low');
  const proxyUrl = String(cliCfg.proxyUrl || '').trim();
  const env = { ...process.env };
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.ALL_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.all_proxy = proxyUrl;
  }
  const t0 = Date.now();
  const res = spawnSync(
    cliBin,
    ['-p', '只回一个字：好', '--model', model, '--effort', effort, '--sandbox'],
    {
      cwd: wsDir && fs.existsSync(wsDir) ? wsDir : BRIDGE_DIR,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000
    }
  );
  const durationMs = Date.now() - t0;
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    durationMs,
    stdoutSample: String(res.stdout || '').trim().slice(0, 80),
    error: res.error ? String(res.error.message || res.error) : String(res.stderr || '').trim().slice(0, 160)
  };
}

const cfg = readJsonSafe(path.join(DATA_DIR, 'config.json'), {}) || readJsonSafe(path.join(BRIDGE_DIR, 'config.json'), {});
const cliCfg = cfg.antigravityCli || {};
const wakeCfg = cfg.socialV2?.wake || {};
const wsRaw = String(cliCfg.workspaceDir || '../agy-workspace').trim();
const wsDir = wsRaw
  ? (fs.existsSync(path.resolve(DATA_DIR, wsRaw)) ? path.resolve(DATA_DIR, wsRaw) : path.resolve(BRIDGE_DIR, wsRaw))
  : '';
const cliBin = resolveCliBinary(cliCfg.cliPath);
const iso = detectIsolatedTaskUser();
const currentOsUser = os.userInfo().username;
const targetOsUser = iso.user || currentOsUser;
const geminiLoad = inspectUserGeminiLoad(iso.user ? iso.user : '');
const usage = inspectUsageStats();
const hooks = inspectHookAudit(wsDir);
const code = inspectCodeParity(wsDir);

const roleName = String(cliCfg.roleCard || '').trim();
const rolePath = roleName ? path.join(BRIDGE_DIR, 'roles', `${roleName}.md`) : '';
const roleBytes = rolePath && fs.existsSync(rolePath) ? fs.statSync(rolePath).size : 0;

const checks = [];
const add = (status, item, detail, hint = '') => checks.push({ status, item, detail, hint });

// 1. 基础运行与模型档位
if (cliCfg.enabled === false) {
  add('WARN', 'CLI 总开关', 'antigravityCli.enabled=false，当前未走 Antigravity CLI', '');
} else if (!cliBin) {
  add('FAIL', 'agy.exe 可执行文件', `未找到 agy.exe（配置：${cliCfg.cliPath || '默认'}）`, '检查 Antigravity 安装路径或填写 bridge/config.json 的 cliPath');
} else {
  add('PASS', 'agy.exe 与工作区', `${cliBin} | 工作区=${wsDir && fs.existsSync(wsDir) ? wsDir : '缺失'}`, wsDir && fs.existsSync(wsDir) ? '' : '确认 workspaceDir 存在');
}

const model = String(cliCfg.model || 'gemini-4-hydrogen-low');
const effort = String(cliCfg.effort || 'low');
if (/^(high|xhigh|max)$/i.test(effort) || /pro|opus|sonnet/i.test(model)) {
  add('WARN', '模型与推理档位', `当前 ${model} / effort=${effort}，重推理会显著拉长首字响应`, '日常聊天推荐 gemini-4-hydrogen-low + effort=low');
} else {
  add('PASS', '模型与推理档位', `${model} / effort=${effort}`, '');
}

// 2. 防呆阈值检查（反误优化红线）
const hardRotateTok = Number(cliCfg.hardRotateInputTokens ?? 120000);
if (hardRotateTok > 0 && hardRotateTok < 80000) {
  add('WARN', '上下文硬轮换阈值', `hardRotateInputTokens=${hardRotateTok} 偏低（CLI 传 --conversation 走服务端缓存，不每次重传历史；过低会导致频繁失忆与首轮冷重构）`, '建议维持 100000~120000');
} else {
  add('PASS', '上下文硬轮换阈值', `hardRotateInputTokens=${hardRotateTok}`, '');
}

const batchWin = Number(wakeCfg.batchWindowMs ?? 3500);
if (batchWin > 0 && batchWin < 1200) {
  add('WARN', '消息防抖合包窗口', `batchWindowMs=${batchWin}ms 过短，极易把连发两句话拆成 2 轮冷启动（总耗时翻倍）`, '建议保持 1500~3500ms');
} else {
  add('PASS', '消息防抖合包窗口', `batchWindowMs=${batchWin}ms`, '');
}

if (roleBytes > 16384) {
  add('WARN', '人设卡体积', `${roleName}.md 达 ${(roleBytes / 1024).toFixed(1)} KB，会增大首轮冷启动推理负担`, '建议精简至 4~10 KB 内');
} else {
  add('PASS', '人设卡体积', roleName ? `${roleName}（${(roleBytes / 1024).toFixed(1)} KB）` : '未指定专属 roleCard', '');
}

// 3. 全局 .gemini 插件/MCP 负担（共账号直跑极易忽略）
if (!iso.user && (geminiLoad.plugins.length > 0 || geminiLoad.globalMcpCount > 0)) {
  add('WARN', '共账号全局 .gemini 负担', `当前跑在宿主账号 ${targetOsUser}，检测到全局插件 ${geminiLoad.plugins.length} 个 [${geminiLoad.plugins.join(', ')}]、全局 MCP ${geminiLoad.globalMcpCount} 个（每次 QQ 冷启都会被加载）`, '如感首字极慢，建议使用客户端「账户隔离」隔离个人桌面插件，或关闭冗余全局插件');
} else if (iso.user) {
  const detail = (geminiLoad.pluginsAccess === 'ok' || geminiLoad.pluginsAccess === 'missing')
    ? `隔离用户 ${iso.user}（插件 ${geminiLoad.plugins.length} 个 / 全局 MCP ${geminiLoad.globalMcpCount} 个）`
    : `已开启独立账户隔离 ${iso.user}（目录已受系统隐私隔离）`;
  add('PASS', '账号隔离与插件负荷', detail, '');
} else {
  add('PASS', '全局插件与 MCP 负荷', `宿主用户 ${targetOsUser} 全局插件 0 个 / 全局 MCP 0 个，环境干净`, '');
}

// 4. 底层代码一致性与核心防呆门禁
const missingGates = [];
if (!code.hasStickerFailClosed) missingGates.push('表情包 VLM Fail-Closed 门禁');
if (!code.hasCliVisionFallback) missingGates.push('analyzeImageViaCli 视觉回落');
if (!code.hasIsChatKeyGuard) missingGates.push('clearConversation isChatKey 守卫');
if (!code.hasVisionTmpWhitelist) missingGates.push('pre-tool-guard .tmp-vision-worker 白名单');

if (missingGates.length) {
  add('WARN', 'CLI 底层防呆门禁检查', `缺失：${missingGates.join('、')}`, '请执行 npm run update 或恢复 packages/core/bridge/src/voice-sticker-ops.js、bridge/src/antigravity-cli.js 与 pre-tool-guard.mjs');
} else {
  add('PASS', 'CLI 底层防呆门禁检查', '表情包 VLM Fail-Closed、CLI 视觉回落、isChatKey 守卫、沙箱读图白名单全部就绪', '');
}

if (code.hasSimPresetBlock) {
  add('INFO', '首轮预设注入形态', '当前 bridge.js 首轮含 simPresetBlock（兼容默认短模板）；若确认当前人设卡本身规则完整，可按需移除以减少首轮 ~7.5 KB 文本', '');
} else {
  add('PASS', '首轮预设注入形态', '已与精简基线对齐（无冗余 simPresetBlock 重复注入）', '');
}

// 5. 账本耗时 & 工具高频统计
if (usage) {
  const p = usage.privateStats;
  const g = usage.groupStats;
  add(
    'INFO',
    '真实对话耗时账本',
    `私聊(${p.count}轮) 最快=${(p.minMs / 1000).toFixed(1)}s 中位=${(p.p50Ms / 1000).toFixed(1)}s 末轮=${(p.lastDurationMs / 1000).toFixed(1)}s(ctx=${p.lastContextTokens}) | 群聊(${g.count}轮) 最快=${(g.minMs / 1000).toFixed(1)}s 中位=${(g.p50Ms / 1000).toFixed(1)}s`,
    '若单个私聊超过 40s 且 contextTokens 并不导致慢，请检查是否多余调用了 qq_wait_for_messages 或代理抖动'
  );
} else {
  add('INFO', '真实对话耗时账本', '尚无 antigravity-cli-usage.jsonl 记录', '');
}

if (hooks) {
  add(
    hooks.waitCalls > hooks.sendCalls ? 'WARN' : 'INFO',
    '近 80 次沙箱工具调用分布',
    `发消息=${hooks.sendCalls}次, 等静默(qq_wait)=${hooks.waitCalls}次, 拦截=${hooks.denyCount}次 | Top: ${hooks.topTools.map(([k, v]) => `${k}(${v})`).join(', ')}`,
    hooks.waitCalls > hooks.sendCalls ? 'qq_wait_for_messages 偏高会显著拉长每轮耗时，私聊完整提问可直接回复后 qq_mark_read' : ''
  );
}

let bench = null;
if (RUN_BENCH && cliBin) {
  bench = runBench(cliBin, wsDir, cliCfg);
  add(
    bench.ok ? (bench.durationMs > 28000 ? 'WARN' : 'PASS') : 'FAIL',
    '裸 agy.exe 冷启动基准 (--bench)',
    bench.ok ? `单字响应耗时 ${(bench.durationMs / 1000).toFixed(2)}s（回复: ${bench.stdoutSample || 'ok'}）` : `基准执行失败（${(bench.durationMs / 1000).toFixed(2)}s）: ${bench.error}`,
    bench.ok && bench.durationMs > 28000 ? '纯冷启已超 28s，说明瓶颈在代理节点或全局插件加载，请优先检查代理与账号隔离' : ''
  );
}

const report = {
  ok: checks.every((c) => c.status !== 'FAIL'),
  checkedAt: new Date().toISOString(),
  bridgeDir: BRIDGE_DIR,
  isolatedTask: iso,
  geminiLoad: {
    pluginsCount: geminiLoad.plugins.length,
    plugins: geminiLoad.plugins,
    globalMcpCount: geminiLoad.globalMcpCount,
    globalAgentsBytes: geminiLoad.globalAgentsBytes
  },
  usage,
  hooks,
  code,
  bench,
  checks
};

if (JSON_OUT) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  console.log('════ Antigravity CLI 底层与性能防呆自检报告 ════');
  console.log(`目录: ${BRIDGE_DIR} | 运行用户: ${targetOsUser}${iso.taskName ? ` (计划任务 ${iso.taskName})` : ' (未独立隔离)'}`);
  console.log('');
  for (const c of checks) {
    console.log(`[${c.status.padEnd(4)}] ${c.item}: ${c.detail}`);
    if (c.hint) console.log(`       ↳ 建议: ${c.hint}`);
  }
  if (!RUN_BENCH) {
    console.log('\n提示：如需实测纯 agy.exe + 当前代理冷启动物理耗时，可加 --bench 重跑：');
    console.log('  node bridge/scripts/agy-cli-selfcheck.mjs --bench');
  }
}

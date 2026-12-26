// src/owner-commands.js
// 管理员（ownerQQ）私聊遥控菜单与只读状态/账号/模型/环境体检报告生成（本机与分发包共用）。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export function formatCompactTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function withSoftTimeout(promise, ms, fallback = null) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

function probeTcpPort(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => finish(true));
    try { sock.connect(port, host); } catch { finish(false); }
  });
}

export function buildOwnerHelpMenu({ botLabel = 'TealBridge' } = {}) {
  return [
    `【${botLabel}管理员手机遥控指令】`,
    '• /menu 或 /菜单（/help）：显示本遥控菜单',
    '• /quota 或 /额度 或 /余额 [刷新]：查 Antigravity 额度/积分与账号余额',
    '• /account 或 /账号：查隔离账户、Google 登录态、冷却与今日消耗',
    '• /models 或 /模型：查各模块当前使用模型与回落状态',
    '• /check 或 /体检（/health）：跑环境体检（端口/代理/QQ版本/服务健康）',
    '• /status 或 /状态：查二代仿真、人设、静默模式与心情精力',
    '• /pause / /resume：暂停或恢复自动唤醒与回复',
    '• /proactive 或 /冒泡：立即在当前会话主动冒泡一次',
    '• /silent / /active：群聊静默（仅回你）或恢复正常回复所有人',
    '• /unblock [QQ号]：查看或解除已屏蔽的群成员（/解封）',
    '• /role [角色名|clear]：切换或清除角色人设',
    '• /reset 或 /重置：重置当前会话为全新上下文'
  ].join('\n');
}

export async function buildQuotaExtraLines({
  ROOT,
  openCodeGoLedger = null,
  fetchSearchBalance = null,
  loadSearchConfig = null,
  force = false
} = {}) {
  const tasks = [];

  if (typeof fetchSearchBalance === 'function' && typeof loadSearchConfig === 'function' && ROOT) {
    tasks.push((async () => {
      try {
        const scfg = loadSearchConfig(ROOT);
        const bal = await withSoftTimeout(fetchSearchBalance(scfg), 2500, null);
        if (bal && Number.isFinite(Number(bal.total))) {
          return `• DeepSeek 搜索余额：${Number(bal.total).toFixed(2)} ${bal.currency || '元'}（${bal.available ? '可用' : '已耗尽'}）`;
        }
      } catch {}
      return '';
    })());
  }

  if (openCodeGoLedger && typeof openCodeGoLedger.summary === 'function') {
    tasks.push((async () => {
      try {
        const oc = await withSoftTimeout(openCodeGoLedger.summary({ scope: 'cycle', refresh: force }), 2500, null);
        const q = oc?.quota;
        if (oc?.ok && q && (q.rolling || q.weekly || q.monthly)) {
          const rPct = q.rolling?.percent ?? '-';
          const wPct = q.weekly?.percent ?? '-';
          const mPct = q.monthly?.percent ?? '-';
          const errNote = q.error ? `（离线缓存）` : '';
          return `• OpenCode Go 已用${errNote}：5h ${rPct}% ｜ 周 ${wPct}% ｜ 月 ${mPct}%`;
        }
      } catch {}
      return '';
    })());
  }

  if (!tasks.length) return [];
  const results = await Promise.all(tasks);
  return results.filter(Boolean);
}

export async function buildAccountReport({
  cfg = {},
  antigravityCli = null,
  ROOT = '',
  openCodeGoLedger = null,
  fetchSearchBalance = null,
  loadSearchConfig = null
} = {}) {
  const summary = antigravityCli && typeof antigravityCli.getSummary === 'function'
    ? antigravityCli.getSummary()
    : null;
  const dshLabel = `${cfg?.dsh?.provider || 'workbuddy'}/${cfg?.dsh?.model || '-'}${cfg?.dsh?.reasoningEffort ? ` (${cfg.dsh.reasoningEffort})` : ''}`;
  const lines = ['【账号与运行态总览】'];

  if (summary) {
    const c = summary.config || {};
    const acc = summary.account || {};
    const rt = summary.runtime || {};
    const today = summary.usage?.today || {};
    const r5 = summary.usage?.rolling5h || {};
    const daemons = Array.isArray(summary.daemons) ? summary.daemons : [];
    const running = Array.isArray(summary.runningTurns) ? summary.runningTurns : [];

    const loginText = acc.loggedIn
      ? `✅ 已登录（${acc.email || '邮箱未读出'}）`
      : '❌ 未检测到登录凭据';
    lines.push(`• 系统运行账户：Win:${summary.osUser || '-'}`);
    lines.push(`• Google 账号：${loginText}`);
    lines.push(`• CLI 接管：${c.enabled ? `开启（私聊:${c.privateEnabled ? '开' : '关'} / 群聊:${c.groupEnabled ? '开' : '关'} / 异常回落DSH:${c.fallbackToDsh ? '开' : '关'}）` : '已关闭（全部走 DSH）'}`);
    lines.push(`• 代理端口：${c.proxyUrl || 'direct 直连'}`);

    if (!c.enabled) {
      lines.push('• CLI 状态：⚪ 未启用');
    } else if (!summary.cliExists || !summary.wsExists) {
      lines.push(`• CLI 状态：❌ ${!summary.cliExists ? '缺少 agy.exe' : '缺少沙箱工作区'}`);
    } else if (rt.inCooldown) {
      lines.push(`• CLI 状态：⚠️ 异常冷却回落 DSH 中（剩 ${rt.cooldownLeftSec || 0}s）`);
      if (rt.lastError) lines.push(`  └ 最近报错：${String(rt.lastError).slice(0, 120)}`);
    } else {
      const procTag = running.length
        ? `思考中 ${running.length} 路`
        : (daemons.length ? `在线 · 常驻 ${daemons.length} 路` : '在线待命');
      lines.push(`• CLI 状态：🟢 ${procTag}`);
      if (rt.lastError) lines.push(`  └ 历史末次报错：${String(rt.lastError).slice(0, 100)}`);
    }

    const convs = (summary.conversations || []).filter((x) => x.key && !String(x.key).startsWith('internal:'));
    if (convs.length) {
      const convText = convs
        .map((x) => `${x.key}(${x.turns || 0}轮/${formatCompactTokens(x.lastContextTokens || x.lastInputTokens)} tok)`)
        .join('、');
      lines.push(`• 活跃上下文：${convText}`);
    }

    lines.push(`• 今日消耗：${today.calls || 0} 轮 · ${formatCompactTokens(today.totalTokens)} tok · 缓存命中 ${Number(today.cacheHitRate || 0).toFixed(1)}%`);
    lines.push(`• 5 小时滚动：${r5.calls || 0} 轮 · ${formatCompactTokens(r5.totalTokens)} tok · 缓存命中 ${Number(r5.cacheHitRate || 0).toFixed(1)}%`);
  } else {
    lines.push('• Antigravity CLI：未初始化');
  }

  lines.push(`• DSH 备用/后台：${dshLabel}`);

  const extraLines = await buildQuotaExtraLines({
    ROOT,
    openCodeGoLedger,
    fetchSearchBalance,
    loadSearchConfig,
    force: false
  });
  for (const el of extraLines) lines.push(el);

  lines.push('💡 发 /额度 可实时探测官方 5h/每周剩余百分比');
  return lines.join('\n');
}

export function buildModelsReport({ cfg = {}, antigravityCli = null, ROOT = '' } = {}) {
  const cli = cfg.antigravityCli || {};
  const summary = antigravityCli && typeof antigravityCli.getSummary === 'function'
    ? antigravityCli.getSummary()
    : null;
  const rt = summary?.runtime || {};
  const cliOn = cli.enabled === true;
  const inCooldown = Boolean(rt.inCooldown && cli.fallbackToDsh !== false);

  const dshProvider = String(cfg.dsh?.provider || 'workbuddy').trim();
  const dshModel = String(cfg.dsh?.model || '—').trim();
  const dshEffort = String(cfg.dsh?.reasoningEffort || '').trim();
  const dshFull = `${dshProvider}/${dshModel}${dshEffort ? ` (${dshEffort})` : ''}`;

  const cliModel = String(cli.model || 'gemini-4-hydrogen-low').trim();
  const cliEffort = String(cli.effort || 'low').trim();
  const usingInternalFb = Boolean(rt.usingInternalFallback && rt.activeModel);
  const fbEnabled = cli.fallbackModelEnabled === true
    && Boolean(String(cli.fallbackModel || '').trim())
    && String(cli.fallbackModel || '').trim().toLowerCase() !== cliModel.toLowerCase();

  const chatSlotText = (enabledKey) => {
    if (cliOn && cli[enabledKey] !== false) {
      if (inCooldown) {
        return cli.fallbackToDsh === true
          ? `⚠️ 回落 ${dshFull}（CLI 冷却余 ${rt.cooldownLeftSec || 0}s）`
          : `⚠️ CLI 冷却中（余 ${rt.cooldownLeftSec || 0}s）`;
      }
      if (usingInternalFb) {
        return `🟡 AGY 内部顶班 · ${rt.activeModel}（主模型 ${cliModel} 冷却余 ${rt.primaryCooldownLeftSec || 0}s）`;
      }
      const fbChain = fbEnabled ? `额度耗尽顶班 ${cli.fallbackModel}` : (cli.fallbackToDsh === true ? `异常回落 ${dshModel}` : '单模型');
      return `🟢 CLI · ${cliModel}（思考 ${cliEffort}｜${fbChain}）`;
    }
    return `DSH · ${dshFull}`;
  };

  let modeTag = 'DSH 主控';
  if (cliOn && (cli.privateEnabled !== false || cli.groupEnabled !== false)) {
    modeTag = inCooldown
      ? (cli.fallbackToDsh === true ? '⚠️ CLI 冷却回落中' : '⚠️ CLI 冷却中')
      : (usingInternalFb ? '🟡 AGY 内部顶班中' : '🟢 CLI 接管中');
  }

  const lines = [
    `【各模块使用模型】（${modeTag}）`,
    `• 私聊大脑：${chatSlotText('privateEnabled')}`,
    `• 群聊大脑：${chatSlotText('groupEnabled')}`,
    `• 记忆 / 心智：${dshFull}`
  ];

  const hasGamesDir = ROOT ? fs.existsSync(path.join(ROOT, 'src', 'games')) : false;
  if (hasGamesDir || cfg.games?.pokemon) {
    const gameCfg = cfg.games?.pokemon || {};
    if (gameCfg.enabled === false) {
      lines.push('• 宝可梦大脑：⚪ 已禁用');
    } else {
      const gm = String(gameCfg.brainModel || '').trim();
      const gp = String(gameCfg.brainProvider || dshProvider).trim();
      const ge = String(gameCfg.brainEffort || '').trim();
      const gBrainText = gm ? `${gp}/${gm}${ge ? ` (${ge})` : ''}` : `同 DSH (${dshModel})`;
      const gvp = String(gameCfg.visionProvider || '').trim();
      const gVisText = gvp === 'self'
        ? '游戏大脑直看'
        : (gvp === 'opencode-go' ? `opencode-go/${gameCfg.opencodeVisionModel || 'deepseek-v4.1-flash'}` : `智谱 ${gameCfg.zhipuModel || 'glm-4v-flash'}`);
      lines.push(`• 宝可梦大脑：${gBrainText}`);
      lines.push(`• 游戏视觉：${gVisText}`);
    }
  }

  const gem = cfg.gemini || {};
  lines.push(`• 聊天看图：${gem.enabled === true ? `原生 + ${gem.provider || 'zhipu'}/${gem.model || 'glm-4v'}` : '对话模型原生直看'}`);

  const drawParts = [];
  if (cfg.flow?.enabled === true) drawParts.push(`Flow · ${cfg.flow.model || 'Nano Banana 2.1'}`);
  if (cfg.localDraw?.enabled === true) drawParts.push(`ComfyUI · ${String(cfg.localDraw.checkpoint || 'SDXL').replace(/\.safetensors$/i, '')}`);
  if (cfg.jimeng?.enabled === true) drawParts.push(`即梦 · ${cfg.jimeng.imageModel || 'Seedream'}`);
  lines.push(`• 生图引擎：${drawParts.length ? drawParts.join(' + ') : '⚪ 未启用'}`);

  const tts = cfg.tts || {};
  const ttsEng = String(tts.engine || 'gpt_sovits').trim();
  const ttsName = tts.enabled === false
    ? '已关'
    : (ttsEng === 'gpt_sovits' ? 'GPT-SoVITS v2Pro+' : (ttsEng === 'edge' ? `Edge ${tts.edge?.voice || ''}` : ttsEng));
  lines.push(`• 说话 / 听写：TTS ${ttsName} · 识别 Paraformer`);

  const mindCfg = cfg.mind || {};
  lines.push(`• 向量嵌入：${mindCfg.vectorEnabled === false ? '⚪ 已关闭' : `Ollama · ${mindCfg.embedModel || 'bge-m3'}`}`);

  return lines.join('\n');
}

export async function buildHealthCheckReport({
  cfg = {},
  antigravityCli = null,
  healthSnapshot = null,
  clientPort = 3199
} = {}) {
  const iconOf = (status) => {
    if (status === 'pass' || status === 'ok') return '✅';
    if (status === 'warn') return '⚠️';
    if (status === 'fail' || status === 'err') return '❌';
    return '⚪';
  };

  // 优先向本地 TealBridge 客户端 (3199) 拉取完整 12 项环境体检（含 Node/QQ版本/隔离/插件负载/耗时基线）
  try {
    const res = await fetch(`http://127.0.0.1:${clientPort}/client/api/diagnostics/health-check`, {
      signal: AbortSignal.timeout(4500)
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.ok && Array.isArray(data.items) && data.items.length) {
        const lines = [`【环境体检报告】（✅${data.passCount ?? 0} · ⚠️${data.warnCount ?? 0} · ❌${data.failCount ?? 0}）`];
        for (const it of data.items) {
          lines.push(`${iconOf(it.status)} ${it.name}：${it.detail || ''}`);
          if ((it.status === 'warn' || it.status === 'fail') && it.fixHint) {
            lines.push(`   └ 建议：${it.fixHint}`);
          }
        }
        return lines.join('\n');
      }
    }
  } catch {}

  // 客户端未开时，由桥接自身做轻量探测兜底
  const items = [];
  if (typeof healthSnapshot === 'function') {
    try {
      const snap = await healthSnapshot();
      for (const c of snap?.checks || []) {
        items.push({ name: c.name, status: c.state, detail: c.detail, fixHint: c.hint });
      }
    } catch {}
  }

  const cliCfg = cfg.antigravityCli || {};
  const proxyUrl = String(cliCfg.proxyUrl || '').trim();
  if (proxyUrl) {
    try {
      const u = new URL(proxyUrl);
      const pHost = u.hostname || '127.0.0.1';
      const pPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      const up = await probeTcpPort(pHost, pPort, 1000);
      items.push({
        name: '本地代理端口',
        status: up ? 'pass' : 'fail',
        detail: `${pHost}:${pPort} ${up ? '已连通' : '连不上'}`,
        fixHint: up ? '' : '请打开代理软件混合/HTTP端口'
      });
    } catch {
      items.push({ name: '本地代理端口', status: 'warn', detail: `地址无效：${proxyUrl}`, fixHint: '' });
    }
  }

  const cliSummary = antigravityCli && typeof antigravityCli.getSummary === 'function'
    ? antigravityCli.getSummary()
    : null;
  if (cliSummary) {
    const acc = cliSummary.account || {};
    const rt = cliSummary.runtime || {};
    const status = !cliSummary.config?.enabled
      ? 'na'
      : (!cliSummary.cliExists || !cliSummary.wsExists || !acc.loggedIn)
        ? 'fail'
        : (rt.inCooldown ? 'warn' : 'pass');
    const detail = !cliSummary.config?.enabled
      ? 'CLI 接管未开启'
      : (!acc.loggedIn
        ? `Win:${cliSummary.osUser || '-'} 未登录 Google 账号`
        : (rt.inCooldown
          ? `冷却中(${rt.cooldownLeftSec}s)：${rt.lastError || ''}`
          : `在线 · Win:${cliSummary.osUser || '-'} · ${acc.email || '已登录'}`));
    items.push({ name: 'Antigravity CLI', status, detail, fixHint: '' });
  }

  if (!items.length) {
    return '⚠️ 暂未获取到体检项目（桥接与客户端接口均无返回）。';
  }

  const passN = items.filter((x) => x.status === 'pass' || x.status === 'ok').length;
  const warnN = items.filter((x) => x.status === 'warn').length;
  const failN = items.filter((x) => x.status === 'fail' || x.status === 'err').length;
  const lines = [`【环境体检报告（桥接直查）】（✅${passN} · ⚠️${warnN} · ❌${failN}）`];
  for (const it of items) {
    lines.push(`${iconOf(it.status)} ${it.name}：${it.detail || ''}`);
    if ((it.status === 'warn' || it.status === 'fail') && it.fixHint) {
      lines.push(`   └ 建议：${it.fixHint}`);
    }
  }
  return lines.join('\n');
}

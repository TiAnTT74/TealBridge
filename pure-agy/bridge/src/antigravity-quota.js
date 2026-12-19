// 官方 Antigravity CLI（agy.exe）只读配额与积分探测器。
// 通过 Windows ConPTY 隐藏伪终端执行只读交互指令 `/usage` 与 `/credits`，
// 不发起对话请求、不消耗 Token、也不依赖桌面会话提权（由桥接进程自身账户免密执行）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'agy-quota-probe.ps1');

/**
 * 将 ConPTY 原始 VT 流清洗为可读文本（保留换行结构以便解析多栏限额）。
 */
export function cleanConPtyText(raw = '') {
  const s = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // 保留颜色文字拼合，仅移除 SGR 与私有模式切换
    .replace(/\x1b\[[0-9;?]*m/g, '')
    // 绝对定位与行移动序列替换为换行或空格，防止多列文案黏连
    .replace(/\x1b\[(?:\d+;)?\d*[HfG]/g, '\n')
    .replace(/\x1b\[\d*[ABE]/g, '\n')
    .replace(/\x1b\[\d*[CD]/g, ' ')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b./g, '');
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function parseLimitBlock(text, kindRegex) {
  const m = text.match(
    new RegExp(`${kindRegex}\\s*(?:\\[\\s*[█░\\s]+\\s*\\])?\\s*(\\d+(?:\\.\\d+)?)%\\s*([^\\n│]*)`, 'i')
  );
  if (!m) return null;
  const pct = Number(m[1]);
  const statusRaw = String(m[2] || '').trim();
  // 截掉同行尾部误黏上的下一标题或交互提示
  const status = statusRaw
    .split(/(?:Five Hour Limit|Weekly Limit|Gemini 4 Argon|CLAUDE AND GPT|GEMINI MODELS|Scroll|↑\/↓|\(1–)/i)[0]
    .trim();
  return {
    remainingPct: Number.isFinite(pct) ? pct : null,
    usedPct: Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round((100 - pct) * 100) / 100)) : null,
    statusText: status || (pct >= 99.9 ? 'Quota available' : '')
  };
}

/**
 * 解析 Antigravity CLI `/usage` + `/credits` ConPTY 抓取输出。
 */
export function parseQuotaTranscript({ headerRaw = '', usageRaw = '', creditsRaw = '' } = {}) {
  const headerText = cleanConPtyText(headerRaw);
  const usageFull = cleanConPtyText(usageRaw);
  const creditsFull = cleanConPtyText(creditsRaw);

  const versionMatch = headerText.match(/Antigravity CLI\s+([0-9.]+[^\s]*)/i);
  const cliVersion = versionMatch ? versionMatch[1] : '';

  const usageIdx = usageFull.lastIndexOf('Models & Quota');
  const usagePanel = usageIdx >= 0 ? usageFull.slice(usageIdx) : usageFull;
  const flatUsage = usagePanel.replace(/\n+/g, ' ');

  const accountMatch =
    usagePanel.match(/Account:\s*([^\s()]+@[^\s()]+)/i) ||
    headerText.match(/([^\s()]+@[^\s()]+)/i);
  const email = accountMatch ? accountMatch[1].trim() : '';

  const bannerText = `${headerText}\n${usageFull}\n${creditsFull}`;
  const planMatch = bannerText.match(/[^\s()]+@[^\s()]+\s*\(([^()\n]+)\)/i);
  const planTier = planMatch ? planMatch[1].trim() : '';

  const groups = [];
  const headings = [
    { key: 'gemini', title: 'Gemini 系列模型', rawTitle: 'GEMINI MODELS' },
    { key: 'claude_gpt', title: 'Claude & GPT 系列模型', rawTitle: 'CLAUDE AND GPT MODELS' },
    { key: 'argon', title: 'Gemini 4 Argon 专属配额', rawTitle: 'GEMINI 4 ARGON' }
  ];

  // 找到所有在平铺文本中出现的大类标题，按出现顺序切分
  const found = [];
  for (const h of headings) {
    const pos = flatUsage.indexOf(h.rawTitle);
    if (pos >= 0) found.push({ ...h, pos });
  }
  found.sort((a, b) => a.pos - b.pos);

  for (let i = 0; i < found.length; i++) {
    const cur = found[i];
    const nextPos = i + 1 < found.length ? found[i + 1].pos : flatUsage.length;
    const chunk = flatUsage.slice(cur.pos + cur.rawTitle.length, nextPos);
    const modelsMatch = chunk.match(/Models within this group:\s*(.+?)(?=\s*(?:Weekly Limit|Five Hour Limit|$))/i);
    const noteMatch = !modelsMatch
      ? chunk.match(/^\s*(.+?)(?=\s*(?:Gemini 4 Argon Weekly Limit|Weekly Limit|Five Hour Limit|$))/i)
      : null;
    const weekly = parseLimitBlock(chunk, '(?:Gemini 4 Argon )?Weekly Limit(?: Remaining)?');
    const fiveHour = parseLimitBlock(chunk, 'Five Hour Limit(?: Remaining)?');
    if (weekly || fiveHour) {
      groups.push({
        key: cur.key,
        title: cur.title,
        rawTitle: cur.rawTitle,
        models: modelsMatch ? modelsMatch[1].trim() : '',
        note: noteMatch ? noteMatch[1].trim() : '',
        fiveHour,
        weekly
      });
    }
  }

  const creditsIdx = creditsFull.lastIndexOf('Model AI Credits');
  const creditsPanel = creditsIdx >= 0 ? creditsFull.slice(creditsIdx) : creditsFull;
  const creditsFlat = creditsPanel.replace(/\n+/g, ' ');
  const remMatch = creditsFlat.match(/Remaining AI Credits\s*:\s*(.+?)(?=\s*(?:Actions|Get More AI Credits|See Activity|Keyboard|Exited|$))/i);
  const creditsRawValue = remMatch ? remMatch[1].trim() : '';
  const creditsDisabled = /not enabled|未开启|disabled/i.test(creditsRawValue);
  const creditsAmountMatch = creditsRawValue.match(/([+-]?\$?\s*[\d,]+(?:\.\d+)?)/);

  const cleanRawUsage = usagePanel
    .split('\n')
    .filter((l) => !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+$/.test(l))
    .join('\n')
    .trim();

  return {
    cliVersion,
    email,
    planTier,
    groups,
    credits: {
      rawText: creditsRawValue,
      enabled: Boolean(creditsRawValue) && !creditsDisabled,
      balanceText: !creditsDisabled && creditsAmountMatch ? creditsAmountMatch[1].replace(/\s+/g, '') : ''
    },
    rawPanels: {
      usage: cleanRawUsage,
      credits: creditsPanel.trim()
    }
  };
}

/**
 * 在当前进程所属 Windows 账户上下文下，通过 ConPTY 只读探测一次 `/usage` 与 `/credits`。
 */
export function probeAntigravityQuota({
  cliPath,
  workspaceDir,
  proxyUrl = '',
  timeoutMs = 45000,
  log = () => {}
} = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, status: 'unsupported_os', error: '仅支持在 Windows 上执行 Antigravity CLI 配额探测' });
      return;
    }
    if (!cliPath || !fs.existsSync(cliPath)) {
      resolve({ ok: false, status: 'missing_cli', error: `未找到 agy.exe：${cliPath || '(未配置)'}` });
      return;
    }
    if (!fs.existsSync(PROBE_SCRIPT_PATH)) {
      resolve({ ok: false, status: 'missing_script', error: `缺少配额探测脚本：${PROBE_SCRIPT_PATH}` });
      return;
    }
    const workDir = workspaceDir && fs.existsSync(workspaceDir) ? workspaceDir : path.dirname(cliPath);
    const psExe = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';

    const env = { ...process.env, TQ_AGY_PATH: cliPath, TQ_AGY_WORKDIR: workDir, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
    const cleanProxy = String(proxyUrl || '').trim();
    if (cleanProxy) {
      env.HTTP_PROXY = cleanProxy;
      env.HTTPS_PROXY = cleanProxy;
      env.ALL_PROXY = cleanProxy;
      env.http_proxy = cleanProxy;
      env.https_proxy = cleanProxy;
      env.all_proxy = cleanProxy;
    }

    const startedAt = Date.now();
    execFile(
      psExe,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PROBE_SCRIPT_PATH],
      { env, windowsHide: true, timeout: Math.max(10000, Number(timeoutMs) || 45000), maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        if (err && !String(stdout || '').trim()) {
          const msg = String(stderr || err.message || '执行配额探测失败').trim();
          log(`[Antigravity CLI] 配额探测异常: ${msg.slice(0, 200)}`);
          resolve({ ok: false, status: 'exec_error', durationMs, error: msg.slice(0, 400) });
          return;
        }
        try {
          let line = String(stdout || '').trim();
          const lastBrace = line.lastIndexOf('{');
          if (lastBrace > 0) line = line.slice(lastBrace);
          const payload = JSON.parse(line);
          if (!payload.ok) {
            const needLogin = payload.status === 'need_login';
            const headerTail = cleanConPtyText(payload.headerRaw || '')
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !/^[\u2800-\u28ff\s▄▀─]+$/.test(l))
              .slice(-4)
              .join(' / ')
              .slice(0, 180);
            const friendly = needLogin
              ? '当前账号尚未登录 Antigravity CLI，请先在账户隔离向导或 CLI 中完成登录'
              : (String(payload.error || '未能获取 /usage 面板') + (headerTail ? `（当前屏幕：${headerTail}）` : ''));
            resolve({
              ok: false,
              status: payload.status || 'probe_failed',
              needLogin,
              durationMs,
              error: friendly
            });
            return;
          }
          const parsed = parseQuotaTranscript({
            headerRaw: payload.headerRaw,
            usageRaw: payload.usageRaw,
            creditsRaw: payload.creditsRaw
          });
          resolve({
            ok: true,
            status: 'ok',
            durationMs,
            fetchedAt: Date.now(),
            ...parsed
          });
        } catch (parseErr) {
          log(`[Antigravity CLI] 解析配额输出失败: ${parseErr.message}`);
          resolve({
            ok: false,
            status: 'parse_error',
            durationMs,
            error: `解析配额结果失败：${parseErr.message}`
          });
        }
      }
    );
  });
}

function fmtCompactTok(n) {
  const v = Number(n || 0);
  if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function fmtResetDurationCn(durStr, fetchedAt = 0) {
  const s = String(durStr || '').trim();
  const mDay = s.match(/(\d+)\s*d(?:ays?)?/i);
  const mHr = s.match(/(\d+)\s*h(?:r|ours?)?/i);
  const mMin = s.match(/(\d+)\s*m(?:in(?:s|utes?)?)?/i);
  const mSec = s.match(/(\d+)\s*s(?:ec(?:s|onds?)?)?/i);
  if (!mDay && !mHr && !mMin && !mSec) return `${s} 后重置`;
  const totalSec = (Number(mDay?.[1] || 0) * 86400)
    + (Number(mHr?.[1] || 0) * 3600)
    + (Number(mMin?.[1] || 0) * 60)
    + Number(mSec?.[1] || 0);
  if (totalSec <= 0) return '即将重置';
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0 || (days > 0 && mins > 0)) parts.push(`${hours}小时`);
  if (mins > 0) parts.push(`${mins}分`);
  if (!parts.length && secs > 0) parts.push(`${secs}秒`);
  const durLabel = parts.join('') + (!days && !hours && mins > 0 ? '钟' : '');
  if (days > 0) {
    const baseMs = Number(fetchedAt) > 0 ? Number(fetchedAt) : Date.now();
    const abs = new Date(baseMs + totalSec * 1000).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    return `${durLabel}后重置 (${abs})`;
  }
  return `${durLabel}后重置`;
}

function fmtResetCn(s, fetchedAt = 0) {
  const text = String(s || '').trim();
  if (!text || /^quota available$/i.test(text)) return '充足';
  const m = text.match(/^(?:Refreshes|Resets) in\s+(.+)$/i);
  if (m) return fmtResetDurationCn(m[1], fetchedAt);
  return text;
}

/**
 * 将结构化配额结果格式化为适合 QQ 私聊发送的紧凑纯文本报告。
 */
export function formatQuotaReportText(res) {
  if (!res || !res.ok) {
    return `⚠️ 查询 Antigravity 额度失败：${String(res?.error || '未知错误')}`;
  }
  const lines = [
    '📊【Antigravity 账号剩余额度】',
    `• 绑定邮箱：${res.email || '未读取'}${res.planTier ? ` (${res.planTier})` : ''}`,
    `• 执行账户：${res.osUser || '-'}（${res.cached ? '缓存' : `${((res.durationMs || 0) / 1000).toFixed(1)}s 实时`}）`
  ];
  for (const g of res.groups || []) {
    const parts = [];
    if (g.fiveHour && g.fiveHour.remainingPct !== null) {
      parts.push(`5小时剩 ${Number(g.fiveHour.remainingPct).toFixed(1)}%（${fmtResetCn(g.fiveHour.statusText, res.fetchedAt)}）`);
    }
    if (g.weekly && g.weekly.remainingPct !== null) {
      parts.push(`本周剩 ${Number(g.weekly.remainingPct).toFixed(1)}%（${fmtResetCn(g.weekly.statusText, res.fetchedAt)}）`);
    }
    if (parts.length) {
      lines.push(`• ${g.title || g.rawTitle}：${parts.join('｜')}`);
    }
  }
  const cred = res.credits || {};
  lines.push(`• 额外积分：${cred.enabled ? (cred.balanceText || cred.rawText) : '未开启'}`);
  const u = res.localUsage || {};
  if (u.rolling5h || u.today) {
    lines.push(`• 本地统计：5h ${u.rolling5h?.calls ?? 0}轮 / ${fmtCompactTok(u.rolling5h?.totalTokens)} · 今日 ${fmtCompactTok(u.today?.totalTokens)}（缓存 ${u.today?.cacheHitRate ?? 0}%）`);
  }
  return lines.join('\n');
}

/**
 * 评估当前主用模型组是否跌破低水位阈值，供桥接异步私聊预警复用。
 */
export function evaluateLowQuota(res, { model = '', thresholdPct = 10, recoverPct = 25 } = {}) {
  if (!res || !res.ok || !Array.isArray(res.groups)) {
    return { hits: [], recoveredKeys: [] };
  }
  const m = String(model || '').toLowerCase();
  const activeKey = (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('gpt'))
    ? 'claude_gpt'
    : (m.includes('argon') ? 'argon' : 'gemini');

  const hits = [];
  const recoveredKeys = [];
  for (const g of res.groups) {
    if (g.key !== activeKey && g.key !== 'gemini') continue;
    const windows = [
      ['fiveHour', '5小时限额', g.fiveHour],
      ['weekly', '本周限额', g.weekly]
    ];
    for (const [winKey, winLabel, obj] of windows) {
      if (!obj || !Number.isFinite(obj.remainingPct)) continue;
      const bucketKey = `${g.key}:${winKey}`;
      if (obj.remainingPct <= thresholdPct) {
        hits.push({
          bucketKey,
          groupTitle: g.title || g.rawTitle,
          windowLabel: winLabel,
          remainingPct: obj.remainingPct,
          statusText: fmtResetCn(obj.statusText, res.fetchedAt),
          isPrimaryModelGroup: g.key === activeKey
        });
      } else if (obj.remainingPct >= recoverPct) {
        recoveredKeys.push(bucketKey);
      }
    }
  }
  return { hits, recoveredKeys };
}

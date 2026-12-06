import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function vaultBase() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'workbuddy-vault');
}
const CACHE_TTL_MS = 60 * 1000; // 60s 缓存
let creditsCache = { global: null, cn: null, lastFetch: { global: 0, cn: 0 } };
let modelsCache = { global: null, cn: null, lastFetch: { global: 0, cn: 0 } };

/** 读取某个区域 vault 内的全部凭据账号 */
export function getVaultAccounts(region = 'global') {
  const dir = path.join(vaultBase(), region);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('.'));
  const accounts = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      accounts.push({
        id: data.accountId || path.basename(f, '.json'),
        nickname: data.account?.nickname || data.auth?.name || '未命名账号',
        email: data.auth?.email || '',
        domain: data.auth?.domain || 'www.workbuddy.ai',
        uid: data.account?.uid || '',
        accessToken: data.auth?.accessToken || '',
        lastRefreshTime: data.auth?.lastRefreshTime || 0
      });
    } catch {}
  }
  return accounts;
}

/** 查询单个账号的实时剩余积分 */
async function fetchUserResource(acc) {
  if (!acc.accessToken) return 0;
  const now = new Date();
  const format = (date) => [
    date.getFullYear().toString().padStart(4, "0"),
    (date.getMonth() + 1).toString().padStart(2, "0"),
    date.getDate().toString().padStart(2, "0")
  ].join("-") + " " + [
    date.getHours().toString().padStart(2, "0"),
    date.getMinutes().toString().padStart(2, "0"),
    date.getSeconds().toString().padStart(2, "0")
  ].join(":");

  const endpoint = acc.domain.includes('codebuddy.cn') || acc.domain.includes('workbuddy.cn') || acc.domain.includes('tencent.com')
    ? 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource'
    : 'https://www.workbuddy.ai/v2/billing/meter/get-user-resource';

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${acc.accessToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'X-User-Id': acc.uid
      },
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: "p_tcaca",
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
      }),
      signal: AbortSignal.timeout(6000)
    });
    const envelope = await res.json();
    const rawAccounts = envelope.data?.Response?.Data?.Accounts || [];
    let sum = 0;
    for (const a of rawAccounts) {
      sum += parseFloat(a.CapacityRemainPrecise || a.CapacityRemain || 0);
    }
    return sum;
  } catch {
    return 0;
  }
}

/** 查询指定区域的积分看板详情 */
export async function getCreditOverview(region = 'global', forceRefresh = false) {
  const now = Date.now();
  const lastAt = Number(creditsCache.lastFetch?.[region] || 0);
  if (!forceRefresh && creditsCache[region] && (now - lastAt < CACHE_TTL_MS)) {
    return creditsCache[region];
  }

  const accounts = getVaultAccounts(region);
  const accountCards = [];
  let totalCredits = 0;

  for (const acc of accounts) {
    const credits = await fetchUserResource(acc);
    totalCredits += credits;
    accountCards.push({
      id: acc.id,
      nickname: acc.nickname,
      email: acc.email,
      credits: credits.toFixed(2)
    });
  }

  const result = {
    region,
    totalCredits: totalCredits.toFixed(2),
    accounts: accountCards,
    fetchedAt: now
  };

  creditsCache[region] = result;
  creditsCache.lastFetch[region] = now;
  return result;
}

/** 常用内置模型清单（保底 fallback） */
const KNOWN_GLOBAL_MODELS = [
  { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', credits: 'x0.03', badge: '新加坡专线·推荐', desc: 'DeepSeek 旗舰闪电模型，专线低延迟秒回' },
  { id: 'step-5-preview', name: 'Step-5-Preview', credits: 'x0.00', badge: '限免·免费秒回', desc: '阶跃星辰独家限免模型' },
  { id: 'hy3', name: 'Hy3', credits: 'x0.00', badge: '限免·免费', desc: '腾讯混元大模型' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', credits: 'x0.06', badge: '智谱极速', desc: '智谱 GLM 旗舰闪电模型' },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', credits: 'x0.52', badge: '长文本', desc: '月之暗面 Kimi 长上下文模型' },
  { id: 'gemini-3.5-flash', name: 'Gemini-3.5-Flash', credits: 'x0.99', badge: 'Google 闪电', desc: 'Google Gemini 闪电推理模型' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.00', badge: '通用免费·当前拥堵', desc: '公共免费集群，早高峰易出现 14003 排队' }
];

const KNOWN_CN_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11', badge: '国服积分专线', desc: 'DeepSeek 旗舰闪电模型（国内低延迟集群，x0.11 积分倍率）' },
  { id: 'step-5-preview', name: 'Step-5-Preview', credits: 'x0.00', badge: '独家限免·推荐', desc: '阶跃星辰独家限免模型' },
  { id: 'hy3', name: 'Hy3', credits: 'x0.00', badge: '限时免费', desc: '腾讯混元免费版' },
  { id: 'hy4-preview', name: 'Hy4 preview', credits: 'x0.29', badge: '夜间免费(23-8点)', desc: '混元 4 代预览版' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', credits: 'x0.06', badge: '智谱闪电', desc: '智谱 GLM' },
  { id: 'kimi-k3', name: 'Kimi-K3', credits: 'x1.62', badge: 'Kimi旗舰', desc: 'Kimi 旗舰模型' }
];

/** 获取当前区域支持的模型清单与倍率 */
export async function getModelListWithRates(region = 'global') {
  if (region === 'cn') return KNOWN_CN_MODELS;
  const accounts = getVaultAccounts(region);
  const token = accounts[0]?.accessToken;
  if (!token) {
    return region === 'global' ? KNOWN_GLOBAL_MODELS : KNOWN_CN_MODELS;
  }

  try {
    const res = await fetch('https://www.workbuddy.ai/v3/config', {
      headers: {
        'Authorization': `Bearer ${token}`,
        'User-Agent': 'WorkBuddy/4.7.0'
      },
      signal: AbortSignal.timeout(4000)
    });
    const body = await res.json();
    const rawModels = body.data?.models || body.models;
    if (Array.isArray(rawModels) && rawModels.length > 0) {
      return rawModels.map(m => {
        let badge = '';
        if (m.id === 'deepseek-v4.1-flash-sg') badge = '新加坡专线·推荐';
        else if (m.id === 'deepseek-v4.1-flash') badge = '通用·易拥堵';
        else if (m.id === 'step-5-preview' || m.id === 'hy3') badge = '限免·推荐';
        else if (m.credits === 'x0.00') badge = '免费';

        return {
          id: m.id,
          name: m.name || m.id,
          credits: m.credits || (m.creditMultiplier !== undefined ? `x${m.creditMultiplier.toFixed(2)}` : '标准'),
          badge,
          description: m.descriptionZh || m.descriptionEn || ''
        };
      }).sort((a, b) => {
        // 推荐和低倍率排在最前面
        if (a.id === 'deepseek-v4.1-flash-sg') return -1;
        if (b.id === 'deepseek-v4.1-flash-sg') return 1;
        if (a.id === 'step-5-preview') return -1;
        if (b.id === 'step-5-preview') return 1;
        return 0;
      });
    }
  } catch {}

  return region === 'global' ? KNOWN_GLOBAL_MODELS : KNOWN_CN_MODELS;
}

// Generic OneBot v11 gateway status MCP server (stdio).
// Read-only health check via bridge /api/onebot/test or direct OneBot HTTP get_login_info.

import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolveDataDir } from './runtime-paths.js';
import { readConfigDecryptedSync, isDpapiCiphertext } from './ops/dpapi-secrets.js';

const DATA_DIR = resolveDataDir();

function getConfig() {
  return readConfigDecryptedSync(path.join(DATA_DIR, 'config.json'));
}

function readConsoleToken() {
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    return fs.readFileSync(path.join(DATA_DIR, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function getHostConfig() {
  const c = getConfig();
  const ob = { ...(c.snowluma ?? {}), ...(c.onebot ?? {}) };
  const httpUrl = String(ob.httpUrl ?? '').trim().replace(/\/+$/, '');
  const rawToken = String(ob.httpAccessToken || ob.accessToken || '').trim();
  return {
    mode: ob.mode || 'ws-reverse',
    wsUrl: ob.wsUrl || 'ws://127.0.0.1:3001',
    httpUrl,
    token: isDpapiCiphertext(rawToken) ? '' : rawToken,
    consolePort: Number(c.consolePort) || 3100,
  };
}

async function gatewayInfo() {
  const hc = getHostConfig();
  const token = readConsoleToken();
  try {
    const bridgeRes = await fetch(`http://127.0.0.1:${hc.consolePort}/api/onebot/test`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-console-token': token } : {}),
      },
      body: JSON.stringify({ useActive: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (bridgeRes.ok) {
      const b = await bridgeRes.json().catch(() => null);
      if (b && typeof b === 'object') {
        return {
          reachable: Boolean(b.ok),
          online: Boolean(b.ok),
          mode: b.mode || hc.mode,
          user_id: b.self?.user_id ?? null,
          nickname: b.self?.nickname ?? '',
          version: b.version || null,
          ...(b.hint ? { hint: b.hint } : {}),
          ...(b.error ? { error: b.error } : {}),
        };
      }
    }
  } catch {}

  if (!hc.httpUrl) {
    return {
      reachable: false,
      mode: hc.mode,
      error: 'OneBot 桥接未就绪，且未配置 httpUrl 可供直连探测',
    };
  }

  try {
    const res = await fetch(`${hc.httpUrl}/get_login_info`, {
      headers: hc.token ? { Authorization: `Bearer ${hc.token}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：onebot.httpUrl 可能指向了 WebSocket 端口，请改为 OneBot HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error) };
  }
}

const server = new McpServer({ name: 'onebot-host', version: '1.0.0' });

server.tool(
  'onebot_status',
  '检查 OneBot v11 网关是否在线（只读探活 get_login_info）。返回连接模式、网关可达性、QQ 在线状态与账号信息。',
  {},
  async () => {
    const hc = getHostConfig();
    const info = await gatewayInfo();
    const payload = { ...info };
    if (info.reachable === false && !payload.hint) {
      payload.hint = `OneBot v11 (${hc.mode}) 尚未连上，请检查你的 OneBot 框架（NapCat / LLOneBot / Lagrange / OpenQQ）是否已启动并配置正确。`;
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

await server.connect(new StdioServerTransport());

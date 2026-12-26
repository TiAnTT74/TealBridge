#!/usr/bin/env node
/**
 * Antigravity 客户端永不退出型无状态 Sidecar 守护代理 (sidecars/hakimi_console/main.mjs)
 *
 * 特点：
 * - 不注册任何全局 PreToolUse 钩子，绝不干扰日常编程工作区；
 * - 兼容 Monorepo 源码目录与 `~/.gemini/config/plugins/tealbridge-qq` 已安装插件目录；
 * - 代理转发至后台 bridge.js（默认 127.0.0.1:3100），桥接热更新重启时面板不断连；
 * - 在 Antigravity Sidecar 网关模式下剥离 X-Frame-Options/CSP 以便原生侧边栏与副面板内嵌展示。
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeDir = path.resolve(__dirname, '..', '..');
const runtimePathsFile = [
  path.join(bridgeDir, 'packages', 'core', 'bridge', 'src', 'runtime-paths.js'),
  path.join(bridgeDir, 'src', 'runtime-paths.js'),
  path.resolve(bridgeDir, '..', '..', 'packages', 'core', 'bridge', 'src', 'runtime-paths.js'),
].find((p) => fs.existsSync(p));
if (!runtimePathsFile) {
  throw new Error(`[sidecar] 未找到 runtime-paths.js (checked under ${bridgeDir})`);
}
const { ensureRuntimeInitialized, resolveDataDir, setCodeRoot } = await import(pathToFileURL(runtimePathsFile).href);
const dpapiSecretsFile = [
  path.join(bridgeDir, 'packages', 'core', 'bridge', 'src', 'ops', 'dpapi-secrets.js'),
  path.join(bridgeDir, 'src', 'ops', 'dpapi-secrets.js'),
  path.resolve(bridgeDir, '..', '..', 'packages', 'core', 'bridge', 'src', 'ops', 'dpapi-secrets.js'),
].find((p) => fs.existsSync(p));
const dpapiMod = dpapiSecretsFile ? await import(pathToFileURL(dpapiSecretsFile).href).catch(() => null) : null;

setCodeRoot(bridgeDir);

function resolveBridgeEntry() {
  return [
    path.join(bridgeDir, 'src', 'bridge.js'),
    path.resolve(bridgeDir, '..', '..', 'packages', 'core', 'bridge', 'src', 'bridge.js'),
  ].find((p) => fs.existsSync(p));
}

const sidecarPortRaw = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_PORT || process.env.PORT || '',
  10,
);
const sidecarPort = Number.isFinite(sidecarPortRaw) && sidecarPortRaw > 0 ? sidecarPortRaw : 0;

if (!sidecarPort) {
  ensureRuntimeInitialized(resolveDataDir());
  const bridgeEntry = resolveBridgeEntry();
  if (!bridgeEntry) {
    throw new Error(`[sidecar] 未找到 bridge.js (checked under ${bridgeDir})`);
  }
  await import(pathToFileURL(bridgeEntry).href);
} else {
  startProxy();
}

function readCandidateDataDirs() {
  const dirs = [];
  const envDir = String(process.env.TEALBRIDGE_DATA_DIR || process.env.HAKIMI_DATA_DIR || '').trim();
  if (envDir) dirs.push(path.resolve(envDir));
  try { dirs.push(resolveDataDir()); } catch {}
  try {
    for (const mcpCfgPath of [
      path.join(bridgeDir, 'mcp_config.json'),
      path.resolve(bridgeDir, '..', '..', 'mcp_config.json'),
    ]) {
      if (!fs.existsSync(mcpCfgPath)) continue;
      const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8').replace(/^\uFEFF/, ''));
      const br = String(mcpCfg?.mcpServers?.['onebot-safe']?.env?.TEALBRIDGE_BRIDGE_ROOT || '').trim();
      if (br) dirs.push(path.resolve(br, '..', 'data'));
    }
  } catch {}
  dirs.push(path.resolve(bridgeDir, '..', 'data'));
  return [...new Set(dirs.filter(Boolean))];
}

function resolvePreferredDataDir() {
  const cands = readCandidateDataDirs();
  for (const d of cands) {
    if (fs.existsSync(path.join(d, 'state', 'console-token')) || fs.existsSync(path.join(d, 'config.json'))) {
      return d;
    }
  }
  return cands[0] || resolveDataDir();
}

function readBridgePort() {
  for (const d of readCandidateDataDirs()) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
      const p = Number(cfg?.consolePort);
      if (Number.isInteger(p) && p > 0) return p;
    } catch {}
  }
  return 3100;
}

function readBridgeConsoleToken() {
  for (const d of readCandidateDataDirs()) {
    try {
      const cfgPath = path.join(d, 'config.json');
      const cfg = dpapiMod?.readConfigDecryptedSync
        ? dpapiMod.readConfigDecryptedSync(cfgPath)
        : JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      const t = String(cfg?.consoleToken || '').trim();
      if (/^[A-Za-z0-9_-]{16,128}$/.test(t)) return t;
    } catch {}
    try {
      const t = fs.readFileSync(path.join(d, 'state', 'console-token'), 'utf8').trim();
      if (t) return t;
    } catch {}
  }
  return '';
}

function readSidecarPreloadJs() {
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity-insiders', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch {}
  }
  return '/* TealBridge sidecar preload noop */\n';
}

function isPortOpen(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

function startProxy() {
  let child = null;
  let bootPromise = null;
  let lastChildErr = '';
  const preloadJs = readSidecarPreloadJs();
  const sidecarUiToken = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();

  const ensureAlive = async () => {
    const port = readBridgePort();
    if (await isPortOpen(port)) return port;
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      try {
        if (!child || child.exitCode !== null) {
          const curDir = resolvePreferredDataDir();
          ensureRuntimeInitialized(curDir);
          const bridgeEntry = resolveBridgeEntry();
          if (!bridgeEntry) {
            throw new Error(`[sidecar] 未找到 bridge.js (checked under ${bridgeDir})`);
          }
          lastChildErr = '';
          child = spawn(process.execPath, [bridgeEntry], {
            cwd: curDir,
            env: {
              ...process.env,
              TEALBRIDGE_BRIDGE_ROOT: bridgeDir,
              HAKIMI_DATA_DIR: curDir,
              TEALBRIDGE_DATA_DIR: curDir,
              HAKIMI_SIDECAR_MODE: '1',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
          });
          child.stderr?.on('data', (chunk) => {
            lastChildErr = `${lastChildErr}${chunk.toString('utf8')}`.slice(-800);
          });
          child.on('exit', () => { child = null; });
        }
        for (let i = 0; i < 50; i += 1) {
          await new Promise((r) => setTimeout(r, 200));
          if (await isPortOpen(port)) return port;
        }
        return port;
      } finally {
        bootPromise = null;
      }
    })();
    return bootPromise;
  };

  void ensureAlive();
  const timer = setInterval(() => { void ensureAlive(); }, 5000);
  timer.unref?.();

  const server = http.createServer(async (req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      urlObj = new URL('/', 'http://127.0.0.1');
    }
    if (urlObj.pathname === '/preload.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(preloadJs);
      return;
    }

    if ((req.method || 'GET').toUpperCase() !== 'GET' && sidecarUiToken) {
      const provided = String(req.headers['x-sidecar-token'] || urlObj.searchParams.get('token') || '').trim();
      if (provided !== sidecarUiToken) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
    }

    const bridgeToken = readBridgeConsoleToken();
    const forwardUrl = new URL(`${urlObj.pathname}${urlObj.search || ''}`, 'http://127.0.0.1');
    if (bridgeToken && sidecarUiToken && forwardUrl.searchParams.get('token') === sidecarUiToken) {
      forwardUrl.searchParams.delete('token');
    }
    const forwardPath = (urlObj.pathname === '/sidebar' || urlObj.pathname === '/pane')
      ? '/'
      : `${forwardUrl.pathname}${forwardUrl.search || ''}`;

    const port = await ensureAlive();
    const proxyHeaders = { ...req.headers, host: `127.0.0.1:${port}` };
    delete proxyHeaders['x-sidecar-token'];
    if (bridgeToken) {
      proxyHeaders['x-console-token'] = bridgeToken;
    }
    if (proxyHeaders.origin && /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|vscode-webview:|null)$/i.test(String(proxyHeaders.origin).trim())) {
      proxyHeaders.origin = `http://127.0.0.1:${port}`;
    }
    if (proxyHeaders.referer) {
      proxyHeaders.referer = `http://127.0.0.1:${port}/`;
    }
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port,
      path: forwardPath || '/',
      method: req.method || 'GET',
      headers: proxyHeaders,
    }, (proxyRes) => {
      const headers = { ...proxyRes.headers };
      // Antigravity Sidecar 运行在内部网关/iframe 中；移除独立浏览器的 X-Frame-Options/CSP 防止侧边栏白屏拦截
      delete headers['x-frame-options'];
      delete headers['content-security-policy'];
      const contentType = String(headers['content-type'] || '').toLowerCase();
      if (contentType.includes('text/html') && (!headers['content-encoding'] || headers['content-encoding'] === 'identity')) {
        const chunks = [];
        proxyRes.on('data', (c) => chunks.push(c));
        proxyRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          const inject = [
            '<script src="/preload.js"></script>',
            '<script>(function(){',
            'try{',
            'var f=window.fetch;',
            'var cfg=window.__ANTIGRAVITY_SIDECAR_CONFIG__;',
            'var tok=(cfg&&cfg.token)||new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__||window.location.search||"").get("token")||"";',
            'if(f&&tok){window.fetch=function(u,o){var opts=Object.assign({},o||{});var h=new Headers(opts.headers||{});if(!h.has("X-Sidecar-Token"))h.set("X-Sidecar-Token",tok);opts.headers=h;return f.call(window,u,opts);};}',
            '}catch(e){}',
            'function isDarkColor(c){',
            'if(!c||typeof c!=="string")return null;',
            'var s=c.trim();var r,g,b;',
            'var m=s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);',
            'if(m){var hex=m[1];if(hex.length===3)hex=hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2];r=parseInt(hex.slice(0,2),16);g=parseInt(hex.slice(2,4),16);b=parseInt(hex.slice(4,6),16);}',
            'else if((m=s.match(/^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i))){r=+m[1];g=+m[2];b=+m[3];}',
            'else return null;',
            'return (0.299*r+0.587*g+0.114*b)<128;',
            '}',
            'var cleaningStyle=false;',
            'function resetHostInlineTheme(vars){',
            'if(cleaningStyle)return;cleaningStyle=true;',
            'try{',
            'var st=document.documentElement.style;',
            'var bg=(vars&&vars["--background"])||st.getPropertyValue("--background");',
            'if(bg){var dk=isDarkColor(bg);if(dk!==null&&!localStorage.getItem("qq-console-theme")){document.documentElement.dataset.theme=dk?"dark":"light";}}',
            'if(vars&&typeof vars==="object"){Object.keys(vars).forEach(function(k){st.removeProperty(k);});}',
            'else if(document.documentElement.hasAttribute("style")){document.documentElement.removeAttribute("style");}',
            'if(document.body){document.body.style.background="";document.body.style.color="";document.body.style.fontFamily="";}',
            '}catch(e){}finally{cleaningStyle=false;}',
            '}',
            'new MutationObserver(function(){if(document.documentElement.hasAttribute("style"))resetHostInlineTheme(null);}).observe(document.documentElement,{attributes:true,attributeFilter:["style"]});',
            'window.addEventListener("message",function(ev){if(ev&&ev.data&&ev.data.type==="theme-change"){resetHostInlineTheme(ev.data.payload&&ev.data.payload.cssVariables);}});',
            'document.addEventListener("DOMContentLoaded",function(){resetHostInlineTheme(null);});',
            '})();</script>',
          ].join('');
          html = /<head[^>]*>/i.test(html)
            ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${inject}`)
            : `${inject}\n${html}`;
          delete headers['content-length'];
          res.writeHead(proxyRes.statusCode || 200, headers);
          res.end(html, 'utf8');
        });
        return;
      }
      res.writeHead(proxyRes.statusCode || 502, headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (err) => {
      const accept = String(req.headers.accept || '').toLowerCase();
      if (accept.includes('text/html') || urlObj.pathname === '/' || urlObj.pathname === '/sidebar' || urlObj.pathname === '/pane') {
        const detail = lastChildErr ? `<pre style="white-space:pre-wrap;font-size:12px;color:#b42318;background:#fff5f5;padding:10px;border-radius:8px;max-width:480px">${lastChildErr.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre>` : '';
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>TealBridge</title></head><body style="font-family:system-ui,sans-serif;padding:24px;color:#333;background:#fafafa"><h3 style="margin:0 0 8px">TealBridge 正在唤醒控制台…</h3><p style="font-size:13px;color:#666">等待本地服务 127.0.0.1:${port} 就绪（${err.code || err.message}），2 秒后自动重试。</p>${detail}</body></html>`);
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `Sidecar 代理连接失败：${err.message}` }));
    });
    req.pipe(proxyReq);
  });

  server.listen(sidecarPort, '127.0.0.1', () => {
    console.log(`[sidecar] hakimi_console proxy listening on http://127.0.0.1:${sidecarPort}`);
  });
}

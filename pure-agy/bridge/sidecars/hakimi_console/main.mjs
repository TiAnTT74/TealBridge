#!/usr/bin/env node
/**
 * Antigravity 客户端永不退出型无状态 Sidecar 守护代理 (sidecars/hakimi_console/main.mjs)
 *
 * 特点：
 * - 不注册任何全局 PreToolUse 钩子，绝不干扰日常编程工作区；
 * - 代理转发至后台 bridge.js（默认 127.0.0.1:3100），桥接热更新重启时面板不断连。
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_ROOT, ensureRuntimeInitialized, resolveDataDir, setCodeRoot } from '../../../../packages/core/bridge/src/runtime-paths.js';

setCodeRoot(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
ensureRuntimeInitialized(resolveDataDir());

const sidecarPortRaw = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_PORT || process.env.PORT || '',
  10,
);
const sidecarPort = Number.isFinite(sidecarPortRaw) && sidecarPortRaw > 0 ? sidecarPortRaw : 0;

if (!sidecarPort) {
  await import('../../src/bridge.js');
} else {
  startProxy();
}

function readBridgePort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(resolveDataDir(), 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const p = Number(cfg?.consolePort);
    if (Number.isInteger(p) && p > 0) return p;
  } catch {}
  return 3100;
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

  const ensureAlive = async () => {
    const port = readBridgePort();
    if (await isPortOpen(port)) return port;
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      try {
        if (!child || child.exitCode !== null) {
          const curDir = resolveDataDir();
          child = spawn(process.execPath, [path.join(CODE_ROOT, 'src', 'bridge.js')], {
            cwd: curDir,
            env: { ...process.env, HAKIMI_DATA_DIR: curDir, HAKIMI_SIDECAR_MODE: '1' },
            stdio: 'ignore',
            windowsHide: true,
          });
          child.on('exit', () => { child = null; });
        }
        for (let i = 0; i < 30; i += 1) {
          await new Promise((r) => setTimeout(r, 150));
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
    const port = await ensureAlive();
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port,
      path: req.url || '/',
      method: req.method || 'GET',
      headers: req.headers,
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `Sidecar 代理连接失败：${err.message}` }));
    });
    req.pipe(proxyReq);
  });

  server.listen(sidecarPort, '127.0.0.1', () => {
    console.log(`[sidecar] hakimi_console proxy listening on http://127.0.0.1:${sidecarPort}`);
  });
}

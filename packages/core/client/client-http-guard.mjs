import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function hardenTokenFileWin32(filePath) {
  if (process.platform !== 'win32' || !filePath) return;
  try {
    const user = process.env.USERNAME || '';
    if (!user) return;
    execFileSync(
      'icacls.exe',
      [filePath, '/inheritance:r', '/grant:r', `${user}:F`, '/grant:r', '*S-1-5-18:F', '/grant:r', '*S-1-5-32-544:F', '/Q'],
      { windowsHide: true, stdio: 'ignore', timeout: 3000 },
    );
  } catch {}
}

export function createClientSecurity({ port = 3199, tokenFile = '' } = {}) {
  const clientToken = crypto.randomBytes(24).toString('hex');
  if (tokenFile) {
    try {
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
      fs.writeFileSync(tokenFile, `${clientToken}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tokenFile, 0o600); } catch {}
      hardenTokenFileWin32(tokenFile);
    } catch {}
  }

  function sameOrigin(req, { allowBrowserNavigation = false } = {}) {
    const hostHeader = String(req?.headers?.host || '').toLowerCase();
    const validHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    if (!validHosts.has(hostHeader)) return false;

    const origin = req?.headers?.origin;
    if (!origin) {
      const sfs = String(req?.headers?.['sec-fetch-site'] || '').toLowerCase();
      if (!sfs || sfs === 'same-origin') return true;
      if (allowBrowserNavigation && sfs === 'none') return true;
      return false;
    }
    try {
      const h = new URL(origin).host.toLowerCase();
      return validHosts.has(h);
    } catch {
      return false;
    }
  }

  function hasValidClientToken(req) {
    const auth = String(req?.headers?.authorization || '').trim();
    const bearer = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
    const supplied = String(req?.headers?.['x-client-token'] || bearer || '').trim();
    if (!supplied) return false;
    const a = Buffer.from(supplied, 'utf8');
    const b = Buffer.from(clientToken, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function isAuthorizedWrite(req) {
    return sameOrigin(req) && hasValidClientToken(req);
  }

  function injectTokenHtml(htmlText) {
    return String(htmlText || '').replaceAll('__TB_CLIENT_TOKEN__', clientToken);
  }

  return { clientToken, sameOrigin, hasValidClientToken, isAuthorizedWrite, injectTokenHtml };
}

const SAFE_STATIC_EXT_RE = /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:css|js|png|jpg|jpeg|gif|webp|mp3|wav|ogg|webm)$/i;

export function sanitizeBridgeProxyPath(rawUrl) {
  const raw = String(rawUrl || '/');
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  const endIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : (qIdx >= 0 ? qIdx : hIdx);
  const rawPath = endIdx >= 0 ? raw.slice(0, endIdx) : raw;
  if (/\\|\0|\.\.|%2e|%2f|%5c|%25/i.test(rawPath)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(raw, 'http://127.0.0.1');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://127.0.0.1') return null;
  let decoded;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (/\\|\0|%2e|%25/i.test(decoded) || decoded.startsWith('//') || /(?:^|\/)\.\.(?:\/|$)/.test(decoded)) {
    return null;
  }
  const normalized = path.posix.normalize(decoded);
  if (!normalized.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
    return null;
  }
  const allowed =
    normalized === '/' ||
    normalized === '/icon.png' ||
    normalized === '/apple-touch-icon.png' ||
    normalized === '/favicon.ico' ||
    normalized === '/manifest.json' ||
    normalized.startsWith('/api/') ||
    SAFE_STATIC_EXT_RE.test(normalized);
  if (!allowed) return null;
  return `${normalized}${parsed.search || ''}`;
}

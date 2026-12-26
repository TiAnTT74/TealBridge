#!/usr/bin/env node
/**
 * Open-starter privacy & compliance scanner.
 * Scans for forbidden runtime files, secret keys, hardcoded local user/disk paths,
 * optional local untracked privacy rules (.privacy-hashes.local.json / data/privacy-words.txt),
 * and leftover proprietary SDK imports.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const BRANCH_ROOT = fs.existsSync(path.join(REPO_ROOT, 'packages', 'core')) ? REPO_ROOT : path.resolve(__dirname, '..', '..');
const WITH_HISTORY = process.argv.includes('--history');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'tmp', 'backups']);
const TEXT_EXT_RE = /\.(m?js|cjs|json|ya?ml|md|txt|ps1|bat|cmd|sh|py|toml|ini|conf|html|css|cs|ts|vbs)$/i;
const EXTRA_TEXT_FILENAMES = new Set(['.gitignore', '.npmrc', '.gitattributes']);
const SELF_RULE_FILES = new Set(['privacy-words.txt', '.privacy-hashes.local.json']);
const FORBIDDEN_FILENAMES = new Set([
  'config.json',
  'settings.json',
  'console-token',
  'client-token',
  'sessions.json',
  '.env',
  '.env.local',
  'tealbridge-datadir.json',
]);
const FORBIDDEN_EXT_RE = /\.(?:pem|key)$/i;

function sha256Hex(text, salt = '') {
  const input = salt ? `${salt}:${String(text || '').toLowerCase()}` : String(text || '').toLowerCase();
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

// Optional untracked local rules (never committed to repo)
const EXTRA_LOCAL_WORDS = [];
const EXTRA_LOCAL_HASHES = []; // { salt: string, hashes: Set<string> }

for (const cand of [
  path.join(REPO_ROOT, 'data', 'privacy-words.txt'),
  path.join(REPO_ROOT, 'pure-agy', 'data', 'privacy-words.txt'),
  path.join(REPO_ROOT, 'pure-dsh', 'data', 'privacy-words.txt'),
]) {
  try {
    if (fs.existsSync(cand)) {
      for (const rawLine of fs.readFileSync(cand, 'utf8').split(/\r?\n/)) {
        const w = rawLine.trim();
        if (w && !w.startsWith('#')) EXTRA_LOCAL_WORDS.push(w.toLowerCase());
      }
    }
  } catch {}
}

for (const cand of [
  path.join(REPO_ROOT, '.privacy-hashes.local.json'),
  path.join(REPO_ROOT, 'data', '.privacy-hashes.local.json'),
]) {
  try {
    if (fs.existsSync(cand)) {
      const parsed = JSON.parse(fs.readFileSync(cand, 'utf8'));
      const salt = String(parsed?.salt || '');
      const list = Array.isArray(parsed?.hashes) ? parsed.hashes : (Array.isArray(parsed) ? parsed : []);
      if (list.length > 0) EXTRA_LOCAL_HASHES.push({ salt, hashes: new Set(list.map((h) => String(h).toLowerCase())) });
    }
  } catch {}
}

if (process.env.TEALBRIDGE_PRIVACY_HASHES) {
  const list = process.env.TEALBRIDGE_PRIVACY_HASHES.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.length > 0) {
    EXTRA_LOCAL_HASHES.push({ salt: String(process.env.TEALBRIDGE_PRIVACY_SALT || ''), hashes: new Set(list) });
  }
}

if (process.env.TEALBRIDGE_PRIVACY_WORDS) {
  for (const w of process.env.TEALBRIDGE_PRIVACY_WORDS.split(/[\r\n,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    EXTRA_LOCAL_WORDS.push(w);
  }
}

const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{24,}|AIza[A-Za-z0-9_-]{30,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----)/;
const PRIVATE_EMAIL_RE = /\b(?!10001000\d)[1-9]\d{5,10}@qq\.com\b/i;
const USER_PATH_RE = /(?:[A-Z]:[\\\/]+Users[\\\/]+|\/(?:Users|home)\/)(?!(?:<|用户名|username|yourname|your_user|user|admin|default|public|demo|alice|bob|secret|example|test|runner)[>\\\/\s"'])(?!12345)[A-Za-z0-9_.-]{2,}/i;
const WORKTREE_LOCAL_FILE_URI_RE = /file:\/\/\/[A-Za-z]:\//i;
const WORKTREE_LOCAL_WORKSPACE_RE = /[A-Za-z]:[\\\/]+(?:TianQing|Ai\s+Work)(?:[\\\/]|$)/i;
const FORBIDDEN_SDK_RE = new RegExp('@snowluma' + '/(sdk|mcp)|patch-snowluma' + '-sdk\\.mjs', 'i');

function matchLocalHashes(token) {
  for (const bucket of EXTRA_LOCAL_HASHES) {
    if (bucket.hashes.has(sha256Hex(token, bucket.salt))) return true;
  }
  return false;
}

function matchPrivateToken(line) {
  if (!line) return false;
  if (PRIVATE_EMAIL_RE.test(line)) return true;
  if (USER_PATH_RE.test(line)) return true;

  const lower = line.toLowerCase();
  for (const w of EXTRA_LOCAL_WORDS) {
    if (lower.includes(w)) return true;
  }

  if (EXTRA_LOCAL_HASHES.length > 0) {
    for (const m of line.matchAll(/\d{5,11}/g)) {
      if (matchLocalHashes(m[0])) return true;
    }
    for (const m of lower.matchAll(/[a-z]{4,16}/g)) {
      if (matchLocalHashes(m[0])) return true;
    }
    for (const m of line.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
      const seg = m[0];
      for (let len = 2; len <= Math.min(4, seg.length); len += 1) {
        for (let i = 0; i <= seg.length - len; i += 1) {
          if (matchLocalHashes(seg.slice(i, i + len))) return true;
        }
      }
    }
    for (const m of lower.matchAll(/[a-z]:[\\\/]+[^\s"'`<>|*?]+/g)) {
      const segs = m[0].split(/[\\\/]+/).filter(Boolean);
      if (segs.length >= 2 && matchLocalHashes(`${segs[0]}\\${segs[1]}`)) return true;
    }
  }
  return false;
}

const findings = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(REPO_ROOT, full);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name === 'logs') {
        findings.push(`[forbidden-dir] ${rel}`);
        continue;
      }
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SELF_RULE_FILES.has(entry.name)) continue;
    if (FORBIDDEN_FILENAMES.has(entry.name) || FORBIDDEN_EXT_RE.test(entry.name) || /\.bak-/i.test(entry.name)) {
      findings.push(`[forbidden-file] ${rel}`);
      continue;
    }
    if (!TEXT_EXT_RE.test(entry.name) && !EXTRA_TEXT_FILENAMES.has(entry.name)) continue;
    let raw;
    try {
      raw = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    const isSelfScanner = /privacy-scan\.mjs$/i.test(rel);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!isSelfScanner && matchPrivateToken(line)) {
        findings.push(`[private-hit] ${rel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && (WORKTREE_LOCAL_FILE_URI_RE.test(line) || WORKTREE_LOCAL_WORKSPACE_RE.test(line))) {
        findings.push(`[local-path-hit] ${rel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && SECRET_RE.test(line)) {
        findings.push(`[secret-hit] ${rel}:${i + 1} (redacted)`);
      }
      // Check active code/config files for forbidden proprietary SDK usage (allow historical mention in NOTICE/README/docs)
      if (!/^(?:NOTICE|README|AGENTS|SECURITY)\.md$|docs[\\/]/i.test(rel) && !/dual-dsh-agy/i.test(rel)) {
        if (FORBIDDEN_SDK_RE.test(line)) {
          findings.push(`[proprietary-sdk] ${rel}:${i + 1}`);
        }
      }
    }
  }
}

walk(REPO_ROOT);

let historyNote = '';
if (WITH_HISTORY) {
  const gitDir = path.join(REPO_ROOT, '.git');
  if (!fs.existsSync(gitDir)) {
    historyNote = ' (history skipped: no .git repo yet)';
  } else {
    const countRaw = execFileSync('git', ['rev-list', '--all', '--count'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
    const commitCount = Number(countRaw) || 0;
    if (commitCount === 0) {
      historyNote = ' (history clean: 0 commits)';
    } else {
      const logText = execFileSync('git', ['log', '--all', '-p', '--no-color'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      });
      let currentCommit = 'unknown';
      let currentFile = '';
      // 历史预发布提交中已公开的旧文档相对链接遗留（不重写公开主分支历史以避免破坏老用户 git pull），透明记为 warning；任何新提交命中本机路径仍直接判 FAIL
      const LEGACY_LOCAL_PATH_COMMITS = new Set(['52cf75211218', 'a2293646509c']);
      let legacyPathWarnings = 0;
      for (const line of logText.split(/\r?\n/)) {
        if (line.startsWith('commit ')) currentCommit = line.slice(7, 19);
        else if (line.startsWith('+++ b/')) currentFile = line.slice(6);
        else if (line.startsWith('+') && !line.startsWith('+++')) {
          if (/privacy-scan\.mjs$/i.test(currentFile)) continue;
          const body = line.slice(1);
          if (matchPrivateToken(body)) findings.push(`[history-private-hit] ${currentCommit} ${currentFile}`);
          if (SECRET_RE.test(body)) findings.push(`[history-secret-hit] ${currentCommit} ${currentFile}`);
          if (WORKTREE_LOCAL_FILE_URI_RE.test(body) || WORKTREE_LOCAL_WORKSPACE_RE.test(body)) {
            if (LEGACY_LOCAL_PATH_COMMITS.has(currentCommit)) {
              legacyPathWarnings += 1;
            } else {
              findings.push(`[history-local-path-hit] ${currentCommit} ${currentFile}`);
            }
          }
        }
      }
      historyNote = ` (history scanned: ${commitCount} commits${legacyPathWarnings > 0 ? `, legacy pre-V2 doc-link warnings: ${legacyPathWarnings}` : ''})`;
    }
  }
}

if (findings.length > 0) {
  console.error(`privacy-scan FAILED (${findings.length} findings):`);
  for (const f of findings.slice(0, 40)) console.error('  -', f);
  process.exit(1);
}

console.log(`privacy-scan PASS: 0 findings across ${REPO_ROOT}${historyNote}`);

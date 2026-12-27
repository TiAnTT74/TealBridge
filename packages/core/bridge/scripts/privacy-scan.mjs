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

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build']);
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
const FORBIDDEN_EXT_RE = /\.(?:pem|key|log|sqlite|sqlite3|db|db-wal|db-shm|bak)$/i;
const FORBIDDEN_RUNTIME_DIRS = new Set(['logs', 'backups', 'tmp']);
const RUNTIME_DATA_DIRS = new Set(['state', 'data']);
// 仓库内允许存在的极少量模板/骨架文件（其余落入 state/ 或 data/ 的运行态数据一律阻断）
const ALLOWED_RUNTIME_FILES = new Set([
  '.gitkeep',
  'README.md',
  'readme.md',
]);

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
// 真实 Cookie/凭据赋值特征（排除代码变量名、占位符和已脱敏 [REDACTED]）
const COOKIE_OR_CRED_ASSIGN_RE = /(?:(?:^|[\s;,"'`])(?:MUSIC_U|p_skey|pt4_token|__Secure-1PSID|__Secure-3PSID)\s*=\s*(?!<|\[REDACTED|your_|example|dummy|sample|test|placeholder)[A-Za-z0-9._\-+/=%]{10,}|(?:^|[\s"'`])(?:Cookie|Set-Cookie)\s*[:=]\s*(?!<|\[REDACTED|your_|example|dummy|sample|test|placeholder|""|''|;)(?:[A-Za-z0-9_.-]+=[^;\s"'`]{6,};?\s*){1,})/i;
const PRIVATE_EMAIL_RE = /\b(?!10001000\d)[1-9]\d{5,10}@qq\.com\b/i;
// 显式标注的 QQ 号 / 群号（排除常见演示/单测占位号如 10000、123456、12345678、10001000x、999999 等）
const LABELED_QQ_GROUP_RE = /(?:QQ群?号?|群号|主人QQ|管理员QQ|机器人QQ|ownerQQ|botQQ)\s*[:=：]\s*["'`]?([1-9]\d{5,11})\b/i;
const PLACEHOLDER_ID_RE = /^(?:10000|10001|10001000\d|12345\d*|98765\d*|11111\d*|22222\d*|33333\d*|55555\d*|66666\d*|77777\d*|88888\d*|99999\d*|20000\d*|30000\d*|100000\d*|80000\d*)$/;
const USER_PATH_RE = /(?:[A-Z]:[\\\/]+Users[\\\/]+|\/(?:Users|home)\/)(?!(?:<|用户名|username|yourname|your_user|user|admin|default|public|demo|alice|bob|secret|example|test|runner|administrator|tealbridgebot)[>\\\/\s"'])(?!12345)[A-Za-z0-9_.-]{2,}/i;
const WORKTREE_LOCAL_FILE_URI_RE = /file:\/\/\/[A-Za-z]:\//i;
const WORKTREE_LOCAL_WORKSPACE_RE = /[A-Za-z]:[\\\/]+(?:TianQing|Ai\s+Work)(?:[\\\/]|$)/i;
// 通用本机盘符工作路径（仅放行明确文档/代码占位与系统标准安装目录，拦截其余真实工作盘路径如 D:\MyWork\...、E:\Projects\...）
const GENERIC_LOCAL_DRIVE_PATH_RE = /(?:^|[\s"'`(\[=,])([C-Z]:(?:\\\\|\\|\/)(?![\\\/])(?!(?:Users(?:\\\\|\\|\/)|Windows(?:\\\\|\\|\/)|Program\s+Files|ProgramData|TealBridge|MyTealBridge|Data(?:\\\\|\\|\/)TealBridge|Apps?(?:\\\\|\\|\/)TealBridge|QQBot|QQ(?:\\\\|\\|\/)qq\b|Tencent(?:\\\\|\\|\/)QQNT|Bot(?:\\\\|\\|\/)|NapCat|LLOneBot|Lagrange|Tools(?:\\\\|\\|\/)|path(?:\\\\|\\|\/)|\.\.\.|<|你的|旧|示例|demo|example|test|temp|tmp))[^\s"'`<>|*?,;}\])\r\n]{3,})/i;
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

export function scanDirectoryForPrivacy(scanRoot, { withHistory = false } = {}) {
  const rootDir = path.resolve(scanRoot);
  const findings = [];
  const visitedRel = new Set();

  function inspectFile(full, rel) {
    const normRel = rel.replace(/\\/g, '/');
    if (visitedRel.has(normRel)) return;
    visitedRel.add(normRel);
    const base = path.basename(full);
    const segs = normRel.split('/').filter(Boolean);
    const lowerSegs = segs.map((s) => s.toLowerCase());

    if (SELF_RULE_FILES.has(base)) return;

    // 禁止进入仓库的运行态/备份目录（即使被放进 backups/ 或 tmp/ 也不放过）
    for (let idx = 0; idx < lowerSegs.length - 1; idx += 1) {
      if (FORBIDDEN_RUNTIME_DIRS.has(lowerSegs[idx])) {
        findings.push(`[forbidden-dir-file] ${normRel}`);
        return;
      }
      if (RUNTIME_DATA_DIRS.has(lowerSegs[idx]) && !ALLOWED_RUNTIME_FILES.has(base)) {
        findings.push(`[forbidden-runtime-data] ${normRel}`);
        return;
      }
    }

    if (FORBIDDEN_FILENAMES.has(base) || FORBIDDEN_EXT_RE.test(base) || /\.bak(?:-|$)/i.test(base)) {
      findings.push(`[forbidden-file] ${normRel}`);
      return;
    }
    if (!TEXT_EXT_RE.test(base) && !EXTRA_TEXT_FILENAMES.has(base)) return;

    let raw;
    try {
      raw = fs.readFileSync(full, 'utf8');
    } catch {
      return;
    }
    const lines = raw.split(/\r?\n/);
    const isSelfScanner = /privacy-scan\.mjs$/i.test(normRel);
    const isTestFile = /(?:^|\/)test-[^/]+\.m?js$/i.test(normRel);
    const isDocFile = /\.md$/i.test(normRel);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!isSelfScanner && matchPrivateToken(line)) {
        findings.push(`[private-hit] ${normRel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && (WORKTREE_LOCAL_FILE_URI_RE.test(line) || WORKTREE_LOCAL_WORKSPACE_RE.test(line))) {
        findings.push(`[local-path-hit] ${normRel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && !isTestFile && GENERIC_LOCAL_DRIVE_PATH_RE.test(line)) {
        // 排除常见正则/代码里的盘符模式（如 [A-Z]:\\）与 URL
        if (!/\[[A-Za-z]-[A-Za-z]\]:/.test(line)) {
          findings.push(`[local-drive-path-hit] ${normRel}:${i + 1} (redacted)`);
        }
      }
      if (!isSelfScanner && SECRET_RE.test(line)) {
        findings.push(`[secret-hit] ${normRel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && !isTestFile && COOKIE_OR_CRED_ASSIGN_RE.test(line)) {
        findings.push(`[cookie-hit] ${normRel}:${i + 1} (redacted)`);
      }
      if (!isSelfScanner && !isTestFile && isDocFile) {
        const qqMatch = LABELED_QQ_GROUP_RE.exec(line);
        if (qqMatch && !PLACEHOLDER_ID_RE.test(qqMatch[1])) {
          findings.push(`[labeled-id-hit] ${normRel}:${i + 1} (redacted)`);
        }
      }
      // Check active code/config files for forbidden proprietary SDK usage (allow historical mention in NOTICE/README/docs)
      if (!/^(?:NOTICE|README|AGENTS|SECURITY)\.md$|docs[\\/]/i.test(normRel) && !/dual-dsh-agy/i.test(normRel)) {
        if (FORBIDDEN_SDK_RE.test(line)) {
          findings.push(`[proprietary-sdk] ${normRel}:${i + 1}`);
        }
      }
    }
  }

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (FORBIDDEN_RUNTIME_DIRS.has(entry.name.toLowerCase())) {
          findings.push(`[forbidden-dir] ${rel.replace(/\\/g, '/')}`);
          continue;
        }
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      inspectFile(full, rel);
    }
  }

  // 若处于 Git 仓库中，基于「已纳入 Git 跟踪的文件 + 未被 .gitignore 忽略的新增文件」清单扫描，
  // 既彻底杜绝 backups/ 等目录内的已入库文件漏检，又避免误报本机已 gitignore 的运行态数据；
  // 非 Git 目录（如解压后的发布包/临时测试夹具）则全量递归扫描。
  const gitDir = path.join(rootDir, '.git');
  let usedGitFileList = false;
  if (fs.existsSync(gitDir)) {
    try {
      const trackedRaw = execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const untrackedRaw = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const allRels = [...new Set([
        ...trackedRaw.split('\0').filter(Boolean),
        ...untrackedRaw.split('\0').filter(Boolean),
      ])];
      for (const rel of allRels) {
        const full = path.join(rootDir, rel);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          inspectFile(full, rel);
        }
      }
      usedGitFileList = true;
    } catch {}
  }

  if (!usedGitFileList) {
    walk(rootDir);
  }

  let historyNote = '';
  if (withHistory) {
    if (!fs.existsSync(gitDir)) {
      historyNote = ' (history skipped: no .git repo yet)';
    } else {
      const countRaw = execFileSync('git', ['rev-list', '--all', '--count'], { cwd: rootDir, encoding: 'utf8', windowsHide: true }).trim();
      const commitCount = Number(countRaw) || 0;
      if (commitCount === 0) {
        historyNote = ' (history clean: 0 commits)';
      } else {
        const logText = execFileSync('git', ['log', '--all', '-p', '--no-color'], {
          cwd: rootDir,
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

  return { ok: findings.length === 0, findings, historyNote };
}

const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCliEntry) {
  const res = scanDirectoryForPrivacy(REPO_ROOT, { withHistory: WITH_HISTORY });
  if (!res.ok) {
    console.error(`privacy-scan FAILED (${res.findings.length} findings):`);
    for (const f of res.findings.slice(0, 40)) console.error('  -', f);
    process.exit(1);
  }
  console.log(`privacy-scan PASS: 0 findings across ${REPO_ROOT}${res.historyNote}`);
}

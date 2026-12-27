/**
 * Runtime path & Code/Data separation module (TealBridge Monorepo)
 *
 * Design:
 *   - CODE_ROOT: edition bridge dir (<repo>/<edition>/bridge)
 *   - CORE_ROOT: shared core bridge dir (<repo>/packages/core/bridge)
 *   - DATA_DIR:  writable user data (config.json, state/, roles/, audio/, data/)
 *
 * Resolution order for DATA_DIR:
 *   1. Explicit argument
 *   2. Env var TEALBRIDGE_DATA_DIR / HAKIMI_DATA_DIR / QQ_BRIDGE_DATA_DIR / QQ_CAT_DATA_DIR
 *   3. Pointer file ~/.gemini/tealbridge-datadir.json (or legacy ~/.gemini/hakimi-qq-datadir.json)
 *   4. Portable fallback: CODE_ROOT if CODE_ROOT/config.json already exists
 *   5. Plugin fallback: ~/.gemini/tealbridge-qq (or legacy ~/.gemini/hakimi-qq) if running under ~/.gemini/config/plugins/
 *   6. Default separated sibling directory: <CODE_ROOT>/../data
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CORE_ROOT = path.resolve(__dirname, '..');

function isEditionBridgeDir(dir) {
  if (!dir) return false;
  const resolved = path.resolve(dir);
  if (resolved === CORE_ROOT) return false;
  return fs.existsSync(path.join(resolved, 'package.json'))
    && (fs.existsSync(path.join(resolved, 'config.example.json')) || fs.existsSync(path.join(resolved, 'src', 'bridge.js')));
}

function readCliFlag(flagName) {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const cur = String(args[i] || '');
    if (cur === flagName && i + 1 < args.length) return String(args[i + 1] || '').trim();
    if (cur.startsWith(`${flagName}=`)) return cur.slice(flagName.length + 1).trim();
  }
  return '';
}

function findEditionBridgeRoot() {
  const cliRoot = readCliFlag('--bridge-root');
  if (cliRoot && isEditionBridgeDir(cliRoot)) return path.resolve(cliRoot);

  const envRoot = String(process.env.TEALBRIDGE_BRIDGE_ROOT || '').trim();
  if (envRoot && isEditionBridgeDir(envRoot)) return path.resolve(envRoot);

  const probes = [];
  if (process.argv[1]) {
    let cur = path.dirname(path.resolve(process.argv[1]));
    for (let i = 0; i < 6; i += 1) {
      probes.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const cwd = process.cwd();
  const cwdIsMonorepoRoot = fs.existsSync(path.join(cwd, 'packages', 'core'));
  probes.push(cwd);
  if (!cwdIsMonorepoRoot) {
    probes.push(path.join(cwd, 'bridge'), path.resolve(cwd, '..', 'bridge'));
  }

  for (const cand of probes) {
    if (isEditionBridgeDir(cand)) return path.resolve(cand);
  }
  return CORE_ROOT;
}

export let CODE_ROOT = findEditionBridgeRoot();

export function getCurrentEditionName(codeRoot = CODE_ROOT) {
  const base = path.basename(path.dirname(path.resolve(codeRoot || CORE_ROOT))).toLowerCase();
  if (base === 'pure-agy' || base === 'pure-dsh') return base;
  if (fs.existsSync(path.join(codeRoot, 'scripts', 'setup-dsh.mjs'))) return 'pure-dsh';
  if (fs.existsSync(path.join(codeRoot, 'src', 'antigravity-cli.js'))) return 'pure-agy';
  return 'default';
}

export function setCodeRoot(dir) {
  if (dir && fs.existsSync(dir)) {
    CODE_ROOT = path.resolve(dir);
  }
  return CODE_ROOT;
}

function safeReal(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    let cur = resolved;
    const tail = [];
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {}
    }
  }
}

export function isPathInside(parentDir, targetPath) {
  const parent = safeReal(parentDir);
  const target = safeReal(targetPath);
  const rel = path.relative(parent, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function readDataDirRedirect(homeDir = os.homedir(), edition = getCurrentEditionName()) {
  const candidates = [
    path.join(homeDir, '.gemini', 'tealbridge-datadir.json'),
    path.join(homeDir, '.gemini', 'hakimi-qq-datadir.json'),
  ];
  for (const pointerFile of candidates) {
    try {
      if (!fs.existsSync(pointerFile)) continue;
      const raw = JSON.parse(fs.readFileSync(pointerFile, 'utf8').replace(/^\uFEFF/, ''));
      const byEd = raw?.byEdition && typeof raw.byEdition === 'object' ? String(raw.byEdition[edition] || '').trim() : '';
      if (byEd) return path.resolve(byEd);
      const target = String(raw?.dataDir || '').trim();
      if (target) return path.resolve(target);
    } catch {}
  }
  return '';
}

export function resolveDataDir(explicitDir = '', { codeRoot = CODE_ROOT } = {}) {
  const effectiveCodeRoot = codeRoot ? path.resolve(codeRoot) : CODE_ROOT;
  const edition = getCurrentEditionName(effectiveCodeRoot);
  const repoRoot = effectiveCodeRoot !== CORE_ROOT
    ? path.resolve(CORE_ROOT, '..', '..', '..')
    : path.resolve(CORE_ROOT, '..');
  const guardSafeDataDir = (cand) => {
    const resolved = path.resolve(cand);
    if (isPathInside(CORE_ROOT, resolved) || isPathInside(resolved, CORE_ROOT) || isPathInside(resolved, effectiveCodeRoot)) {
      throw new Error(`拒绝将 DATA_DIR 指向代码目录内部或代码祖目录: ${resolved}`);
    }
    if (fs.existsSync(path.join(repoRoot, 'packages', 'core')) && path.resolve(resolved) === path.resolve(repoRoot)) {
      throw new Error(`拒绝将 DATA_DIR 指向 Monorepo 根目录: ${resolved}`);
    }
    return resolved;
  };

  const fromArg = String(explicitDir || '').trim();
  if (fromArg) return guardSafeDataDir(fromArg);

  const fromEnv = String(
    process.env.TEALBRIDGE_DATA_DIR || process.env.HAKIMI_DATA_DIR || process.env.QQ_BRIDGE_DATA_DIR || process.env.QQ_CAT_DATA_DIR || ''
  ).trim();
  if (fromEnv) return guardSafeDataDir(fromEnv);

  const redirected = readDataDirRedirect(os.homedir(), edition);
  if (redirected) return guardSafeDataDir(redirected);

  if (fs.existsSync(path.join(effectiveCodeRoot, 'config.json'))) {
    return effectiveCodeRoot;
  }

  const normalizedRoot = effectiveCodeRoot.replace(/\\/g, '/').toLowerCase();
  if (normalizedRoot.includes('/.gemini/config/plugins/')) {
    const legacyDir = path.join(os.homedir(), '.gemini', 'hakimi-qq');
    if (fs.existsSync(legacyDir)) return legacyDir;
    return path.join(os.homedir(), '.gemini', 'tealbridge-qq');
  }

  return path.resolve(effectiveCodeRoot, '..', 'data');
}

function copyMissingFiles(srcDir, dstDir, filterFn = () => true) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyMissingFiles(src, dst, filterFn);
    } else if (entry.isFile() && filterFn(entry.name)) {
      try {
        fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
    }
  }
}

/**
 * Idempotently initialize writable DATA_DIR without overwriting existing user files.
 */
export function ensureRuntimeInitialized(dataDir = resolveDataDir(), explicitCodeRoot = '') {
  if (explicitCodeRoot) setCodeRoot(explicitCodeRoot);
  fs.mkdirSync(dataDir, { recursive: true });
  const stateDir = path.join(dataDir, 'state');
  const rolesDir = path.join(dataDir, 'roles');
  const audioDir = path.join(dataDir, 'audio');
  const innerDataDir = path.join(dataDir, 'data');

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rolesDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(innerDataDir, { recursive: true });

  const cfgPath = path.join(dataDir, 'config.json');
  const examplePath = fs.existsSync(path.join(CODE_ROOT, 'config.example.json'))
    ? path.join(CODE_ROOT, 'config.example.json')
    : path.join(CORE_ROOT, 'config.example.json');
  if (!fs.existsSync(cfgPath) && fs.existsSync(examplePath)) {
    const raw = JSON.parse(fs.readFileSync(examplePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw.consolePort) raw.consolePort = 3100;
    fs.writeFileSync(cfgPath, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  for (const base of [CODE_ROOT, CORE_ROOT]) {
    copyMissingFiles(path.join(base, 'roles'), rolesDir, (name) => !name.startsWith('.'));
    copyMissingFiles(path.join(base, 'state'), stateDir, (name) => name.endsWith('.json'));
  }

  const modePath = path.join(stateDir, 'mode.json');
  if (!fs.existsSync(modePath)) {
    fs.writeFileSync(modePath, `${JSON.stringify({ mode: 'reserved2' }, null, 2)}\n`, 'utf8');
  }
  const currentRolePath = path.join(stateDir, 'current-role.json');
  if (!fs.existsSync(currentRolePath)) {
    const roleFiles = fs.existsSync(rolesDir)
      ? fs.readdirSync(rolesDir).filter((name) => name.endsWith('.md') && !name.startsWith('.')).sort()
      : [];
    const defaultRole = roleFiles.includes('哈基米-默认模板.md')
      ? '哈基米-默认模板'
      : (roleFiles[0] ? roleFiles[0].replace(/\.md$/i, '') : '哈基米-默认模板');
    fs.writeFileSync(currentRolePath, `${JSON.stringify({ role: defaultRole }, null, 2)}\n`, 'utf8');
  }

  return {
    codeRoot: CODE_ROOT,
    coreRoot: CORE_ROOT,
    dataDir,
    configPath: cfgPath,
    stateDir,
    rolesDir,
    audioDir,
    innerDataDir,
  };
}

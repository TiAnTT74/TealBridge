import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const AUDIT_LOG = path.join(WORKSPACE_ROOT, 'logs', 'hook-audit.jsonl');

// 严格枚举 mcp-onebot-safe.js 实际暴露的 37 个安全工具名（禁止宽松通配符）
const ALLOWED_QQ_TOOLS = new Set([
  'qq_list_groups',
  'qq_get_group_members',
  'qq_get_group_history',
  'qq_get_unread_messages',
  'qq_get_recent_messages',
  'qq_mark_read',
  'qq_set_wake_config',
  'qq_send_message',
  'qq_send_poke',
  'qq_emoji_like',
  'qq_block_member',
  'qq_wait_for_messages',
  'qq_get_message_detail',
  'qq_get_active_members',
  'qq_memory_append',
  'qq_memory_query',
  'qq_memory_link',
  'qq_bookmark_leave',
  'qq_bookmark_settle',
  'qq_secret_write',
  'qq_secret_read',
  'qq_self_book_read',
  'qq_self_rules_edit',
  'qq_memory_remove',
  'qq_memory_clear',
  'qq_submit_persona_draft',
  'qq_search_meme',
  'qq_get_message_images',
  'qq_list_stickers',
  'qq_get_sticker_image',
  'qq_send_sticker',
  'qq_collect_sticker',
  'qq_get_self_image',
  'qq_sticker_note',
  'qq_set_sticker_remark',
  'qq_get_forward_msg',
  'qq_web_search',
]);

const ALLOWED_BUILTIN_SEARCH_TOOL = 'search_web';
const ALLOWED_MCP_SERVER_RE = /^(?:hakimi-qq_)?(?:onebot-safe|snowluma-safe)$/i;
const DIRECT_MCP_TOOL_RE = /^mcp__((?:hakimi-qq_)?(?:onebot-safe|snowluma-safe))__(qq_[a-z0-9_]+)$/i;

const HOME_DIR = os.homedir();
const ALLOWED_SCHEMA_DIRS = [
  path.join(HOME_DIR, '.gemini', 'antigravity', 'mcp', 'onebot-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'mcp', 'hakimi-qq_onebot-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'mcp', 'snowluma-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'mcp', 'hakimi-qq_snowluma-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'mcp', 'onebot-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'mcp', 'hakimi-qq_onebot-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'mcp', 'snowluma-safe'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'mcp', 'hakimi-qq_snowluma-safe'),
];

const ALLOWED_VISION_DIRS = [
  path.join(WORKSPACE_ROOT, '.tmp-vision-worker'),
  path.join(WORKSPACE_ROOT, '.tmp-sticker-retag'),
  path.join(WORKSPACE_ROOT, '.tmp-msg-images'),
];
const ALLOWED_CLI_IMAGE_DIRS = [
  path.join(HOME_DIR, '.gemini', 'antigravity', 'brain'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'mcp'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'tmp'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'brain'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'mcp'),
  path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'tmp'),
];
const ALLOWED_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const ALLOWED_SCHEMA_EXT_RE = /\.(?:json|md)$/i;

function normalizeArgString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed.trim();
    } catch {}
  }
  return s;
}

function safeRealPath(targetPath) {
  const resolved = path.resolve(WORKSPACE_ROOT, targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Target might not exist yet: resolve deepest existing parent to defeat parent symlink escapes
    let cur = resolved;
    const tail = [];
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...tail);
      } catch {}
    }
  }
}

function isInsideDir(baseDir, candidatePath, { singleLevelOnly = false } = {}) {
  const realBase = safeRealPath(baseDir);
  const realTarget = safeRealPath(candidatePath);
  const rel = path.relative(realBase, realTarget);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (singleLevelOnly && rel.includes(path.sep)) return false;
  return true;
}

const PATH_ARG_KEY_RE = /(?:path|file|dir|uri|target|src|dest|root|folder|location)/i;

function collectCandidatePaths(args = {}) {
  const vals = [];
  const visit = (node, keyHint = '', depth = 0) => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const cleaned = normalizeArgString(node);
      if (cleaned && (PATH_ARG_KEY_RE.test(keyHint) || /^[a-zA-Z]:[\\/]|^\\\\|^\/|^\.\.?[\\/]/.test(cleaned))) {
        vals.push(cleaned);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, keyHint, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        visit(v, k, depth + 1);
      }
    }
  };
  visit(args);
  return vals;
}

function isAllowedSchemaPath(targetPath) {
  if (!targetPath || !ALLOWED_SCHEMA_EXT_RE.test(targetPath)) return false;
  return ALLOWED_SCHEMA_DIRS.some((dir) => isInsideDir(dir, targetPath, { singleLevelOnly: true }));
}

function isAllowedVisionTempFile(targetPath) {
  if (!targetPath || !ALLOWED_IMAGE_EXT_RE.test(targetPath)) return false;
  if (ALLOWED_VISION_DIRS.some((dir) => isInsideDir(dir, targetPath, { singleLevelOnly: true }))) {
    return true;
  }
  return ALLOWED_CLI_IMAGE_DIRS.some((dir) => isInsideDir(dir, targetPath, { singleLevelOnly: false }));
}

function appendAudit(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_LOG), { recursive: true });
    fs.appendFileSync(AUDIT_LOG, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // Fail closed without breaking stdout JSON
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function evaluateToolCall(toolName, args) {
  if (!toolName) {
    return { decision: 'deny', reason: 'Blocked by TealBridge sandbox guard: missing tool name.' };
  }

  const lowerTool = toolName.toLowerCase();
  if (ALLOWED_QQ_TOOLS.has(lowerTool)) {
    return { decision: 'allow', reason: `Allowed QQ tool: ${toolName}` };
  }

  const directMcpMatch = toolName.match(DIRECT_MCP_TOOL_RE);
  if (directMcpMatch && ALLOWED_QQ_TOOLS.has(directMcpMatch[2].toLowerCase())) {
    return { decision: 'allow', reason: `Allowed QQ MCP tool: ${toolName}` };
  }

  if (toolName === ALLOWED_BUILTIN_SEARCH_TOOL) {
    return { decision: 'allow', reason: 'Allowed built-in search tool: search_web' };
  }

  if (toolName === 'call_mcp_tool') {
    const serverName = normalizeArgString(args?.ServerName ?? args?.serverName ?? args?.server_name);
    const mcpTool = normalizeArgString(args?.ToolName ?? args?.toolName ?? args?.tool_name).toLowerCase();
    if (ALLOWED_MCP_SERVER_RE.test(serverName) && ALLOWED_QQ_TOOLS.has(mcpTool)) {
      return { decision: 'allow', reason: `Allowed QQ MCP call: ${serverName}/${mcpTool}` };
    }
    return {
      decision: 'deny',
      reason: `Blocked non-QQ MCP call in TealBridge sandbox: ${serverName || '(unknown)'}/${mcpTool || '(unknown)'}`
    };
  }

  if (toolName === 'read_file' || toolName === 'view_file') {
    const paths = collectCandidatePaths(args);
    if (paths.length === 0) {
      return { decision: 'deny', reason: 'Blocked file read without path in TealBridge sandbox.' };
    }
    // Every path field present must be inside an allowed sandbox location (prevents multi-field override bypass)
    const allSchema = paths.every((p) => isAllowedSchemaPath(p));
    if (allSchema) {
      return { decision: 'allow', reason: `Allowed read of OneBot MCP schema: ${path.basename(paths[0])}` };
    }
    const allVision = paths.every((p) => isAllowedVisionTempFile(p));
    if (allVision) {
      return { decision: 'allow', reason: `Allowed read of temporary vision image: ${path.basename(paths[0])}` };
    }
  }

  return {
    decision: 'deny',
    reason: `Blocked non-QQ tool in TealBridge sandbox: ${toolName}`
  };
}

async function main() {
  let decision = 'deny';
  let reason = 'Blocked by TealBridge sandbox guard (fail-closed).';

  try {
    const raw = await readStdin();
    const payload = JSON.parse(raw || '{}');
    const toolName = String(payload?.toolCall?.name || '').trim();
    const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};

    const evaluated = evaluateToolCall(toolName, args);
    decision = evaluated.decision;
    reason = evaluated.reason;

    appendAudit({
      ts: new Date().toISOString(),
      hookEventName: payload?.hookEventName || 'PreToolUse',
      conversationId: payload?.conversationId || '',
      toolName: toolName || '(unknown)',
      serverName: toolName === 'call_mcp_tool' ? normalizeArgString(args?.ServerName ?? args?.serverName) : undefined,
      mcpTool: toolName === 'call_mcp_tool' ? normalizeArgString(args?.ToolName ?? args?.toolName) : undefined,
      decision
    });
  } catch (err) {
    decision = 'deny';
    reason = `Blocked by TealBridge sandbox guard due to parse error: ${err?.message ?? err}`;
  }

  process.stdout.write(JSON.stringify({ decision, reason }) + '\n');
}

main();

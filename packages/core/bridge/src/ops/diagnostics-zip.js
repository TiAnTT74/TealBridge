// src/ops/diagnostics-zip.js
// 一键脱敏诊断证据包 ZIP（零第三方依赖 Store-ZIP + 强化脱敏 + 内存组装 + Fail-Closed 泄密自检）
// 补齐所有高危凭据盲区：Google AIzaSy / GitHub ghp_/github_pat_ / Telegram Bot Token /
// JWT eyJ... / URL ?key=&//user:pass@ / 5~7 位老 QQ 号 / 本机用户名路径 / IPv4 & IPv6。

import os from 'node:os';

// ── IEEE 802.3 CRC32（供 Store-ZIP 使用） ──────────────────────────────────
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Buffer(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const MAX_ZIP_ENTRIES = 2048;
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;

function sanitizeZipEntryName(rawName, fallbackIdx = 0) {
  const parts = String(rawName || `file-${fallbackIdx}.txt`)
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..' && !/^[A-Za-z]:$/.test(s));
  return parts.length ? parts.join('/') : `file-${fallbackIdx}.txt`;
}

/** 零依赖纯内存 Store-ZIP 打包器（不落盘、标准 PKZIP 格式，含路径穿越清洗与容量护栏） */
export function buildStoreZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 条目数超过上限（${list.length} > ${MAX_ZIP_ENTRIES}）`);
  }
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let totalDataBytes = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (let idx = 0; idx < list.length; idx += 1) {
    const entry = list[idx];
    const nameBuf = Buffer.from(sanitizeZipEntryName(entry?.name, idx), 'utf8');
    const dataBuf = Buffer.isBuffer(entry?.content) ? entry.content : Buffer.from(String(entry?.content ?? ''), 'utf8');
    totalDataBytes += dataBuf.length;
    if (totalDataBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 总体积超过上限（>${MAX_ZIP_TOTAL_BYTES} 字节）`);
    }
    const crc = crc32Buffer(dataBuf);
    const size = dataBuf.length;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);        // version needed
    localHdr.writeUInt16LE(0x0800, 6);    // UTF-8 flag
    localHdr.writeUInt16LE(0, 8);         // method 0 = Store
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(size, 18);
    localHdr.writeUInt32LE(size, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, dataBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(0, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(size, 20);
    centralHdr.writeUInt32LE(size, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ── 强化脱敏规则（含常见云厂商/开源密钥、URL 凭据、5~28位 QQ、用户名路径） ──

const HARDENED_SECRET_PATTERNS = [
  { name: 'bearer', re: /((?:Authorization\s*[:=]\s*)?)Bearer\s+[A-Za-z0-9._\-+/=]{6,}/gi, repl: '$1Bearer [REDACTED]' },
  { name: 'openai_like', re: /\b(?:sk-|sk_|oc_sk_|gk_|bhsp-)[A-Za-z0-9._\-]{12,}/g, repl: '[REDACTED_KEY]' },
  { name: 'google_api', re: /\bAIzaSy[A-Za-z0-9_\-]{25,}/g, repl: '[REDACTED_GOOGLE_KEY]' },
  { name: 'github_pat', re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, repl: '[REDACTED_GH_TOKEN]' },
  { name: 'telegram_bot', re: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, repl: '[REDACTED_TG_TOKEN]' },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, repl: '[REDACTED_JWT]' },
  { name: 'url_userinfo', re: /(https?:\/\/)([^:@/\s]{1,64}):([^@/\s]{2,128})@/gi, repl: '$1$2:[REDACTED]@' },
  { name: 'url_query_secret', re: /([?&](?:key|api_?key|token|access_?token|secret|auth|password|sig)=)([^&#\s]{4,})/gi, repl: '$1[REDACTED]' },
  { name: 'kv_secret', re: /((?:console[_-]?token|agent[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|password|passwd|secret|authorization|cookie|session[_-]?id)["']?\s*[:=：]\s*["']?)([^\s"'`,;}\]\n]{3,})/gi, repl: (_m, pfx, val) => (val === 'Bearer' || val.startsWith('[REDACTED')) ? `${pfx}${val}` : `${pfx}[REDACTED]` },
  { name: 'dpapi_blob', re: /\bdpapi:v1:[A-Za-z0-9+/=]{16,}/g, repl: '[REDACTED_DPAPI]' },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g, repl: '[REDACTED_EMAIL]' },
  { name: 'qq_labeled', re: /((?:ownerQQ|botQQ|user_?id|group_?id|private:|group:|QQ[号:\s：]*)["']?\s*[:=]?\s*["']?)(\d{5,15})\b/gi, repl: '$1[REDACTED_ID]' },
  {
    name: 'naked_long_id',
    re: /(?<![A-Za-z0-9_.\-T:])([1-9]\d{7,11})(?![A-Za-z0-9_.\-])/g,
    repl: (m, num) => {
      // 跳过常见 Unix 秒/毫秒时间戳（16/17/18/19 开头 10 位）与 YYYYMMDD 日期（19xx/20xx 开头 8 位）
      if (num.length === 8 && /^(?:19|20)\d{6}$/.test(num)) return m;
      if (num.length === 10 && /^1[6-9]\d{8}$/.test(num)) return m;
      return '[REDACTED_ID]';
    },
  },
  { name: 'wxid', re: /\bwxid_[A-Za-z0-9_-]{6,}\b/gi, repl: '[REDACTED_WXID]' },
  // 同时覆盖单反斜杠（日志）、JSON 转义双反斜杠（C:\\Users\\<USER>）与正斜杠（C:/Users/<USER>）
  { name: 'win_user_path', re: /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))([^\\/:*?"<>|\r\n\s]+)/gi, repl: (_m, pfx, user) => (user === '<USER>' ? `${pfx}${user}` : `${pfx}<USER>`) },
  { name: 'win_drive_path', re: /(^|[\s"'`(\[=,])([A-Za-z]:(?:\\\\|\\|\/)[^\s"'`<>|*?,;}\])\r\n]+)/gm, repl: (_m, pfx, p) => (/^[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)<USER>(?:$|\\\\|\\|\/)/i.test(p) ? `${pfx}${p}` : `${pfx}<PATH>`) },
  { name: 'unix_user_path', re: /(\/home\/)([^/\s"'`]+)/g, repl: (_m, pfx, user) => (user === '<USER>' ? `${pfx}${user}` : `${pfx}<USER>`) },
  { name: 'ipv4_non_loopback', re: /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, repl: '[REDACTED_IP]' },
  { name: 'ipv6_non_loopback', re: /\b(?!(?:0{1,4}:){7}0{1,4}\b)(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b|\b(?:fe80|fc[0-9a-fA-F]{2}|fd[0-9a-fA-F]{2}|2[0-9a-fA-F]{3}):[0-9a-fA-F:]{2,}\b/gi, repl: '[REDACTED_IPV6]' },
];

const LEAK_CHECK_PATTERNS = [
  /\b(?:sk-|sk_|oc_sk_|gk_|bhsp-)[A-Za-z0-9._\-]{12,}/,
  /\bAIzaSy[A-Za-z0-9_\-]{25,}/,
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /https?:\/\/[^:@/\s]{1,64}:(?!\[REDACTED\])[^@/\s]{4,128}@/i,
  /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._\-+/=]{8,}/i,
  /[?&](?:key|api_?key|token|access_?token|secret|auth|password|sig)=(?!\[REDACTED\])[^&#\s]{6,}/i,
  /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)(?!<USER>)[^\\/:*?"<>|\r\n\s]+/i,
  /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/,
  /(?:^|[\s"'`(\[=,])[A-Za-z]:(?:\\\\|\\|\/)(?!Users(?:\\\\|\\|\/)<USER>(?:$|\\\\|\\|\/|\s|["'`]))[^\s"'`<>|*?,;}\])\r\n]{2,}/m,
];

export function collectSecretsFromConfig(cfg = {}, extraLiterals = []) {
  const set = new Set();
  for (const s of extraLiterals) {
    const v = String(s || '').trim();
    if (v.length >= 5) set.add(v);
  }
  const walk = (obj, hint = '') => {
    if (!obj) return;
    if (typeof obj === 'string' || typeof obj === 'number') {
      const v = String(obj).trim();
      if (v.length >= 6 && /(?:token|secret|password|passwd|apikey|api_key|cookie|auth|credential|key$)/i.test(hint)) {
        set.add(v);
      } else if (/^\d{5,15}$/.test(v) && /(?:ownerQQ|ownerAltQQs|botQQ|private|groups|blockedGroups|members)/i.test(hint)) {
        set.add(v);
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) walk(item, hint);
      return;
    }
    if (typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) walk(v, k);
    }
  };
  walk(cfg);
  return [...set].sort((a, b) => b.length - a.length);
}

/** 将活动日志/聊天流水脱敏为仅保留时间戳与事件方向的结构化摘要，严禁将私聊或群聊原文写入诊断包 */
export function sanitizeActivityLogForDiag(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    // 典型格式：[2026-12-26 22:01:02] group:123456 群友 昵称：聊天正文 / 回复：...
    const tsMatch = /^(\[[^\]]+\]\s*)/.exec(line);
    const ts = tsMatch ? tsMatch[1] : '';
    const body = ts ? line.slice(ts.length) : line;
    const scopeMatch = /\b(private|group):(\d+)/i.exec(body);
    const scope = scopeMatch ? `${scopeMatch[1]}:[REDACTED_ID]` : 'system';
    const isReply = /(?:回复|发送|发出|send|reply)/i.test(body);
    const isRecv = /(?:管理员|群友|收到|来信|inbound|private:|group:)/i.test(body);
    const kind = isReply ? 'outbound' : (isRecv ? 'inbound' : 'event');
    out.push(`${ts}${scope} [${kind}] [REDACTED_CHAT_CONTENT len=${body.length}]`);
  }
  return out.join('\n');
}

/**
 * 严格清理 bridge.log：严禁将私聊/群聊原文、图片/短视频视觉解析、TTS 语音合成文本、ASR 语音转写、
 * AI 草稿、silence-judge/bot-peers 摘录或任何非白名单自由文本写入诊断包（无论中文长短或纯英文）。
 */
const BRIDGE_LOG_CONTENT_LINE_RE = /(?:图片速读|Gemini视觉|视觉双脑|短视频|语音合成|发送语音|播放语音|朗读|看图|听语音|转文字|\bTTS\b|\bASR\b|语音转写|转写|语音识别|silence[-_]?judge|bot[-_]?peers|已投递|promptText|主人私聊|私聊留言|留言|观望中未触发|私聊回复|群聊回复|收到私聊|收到群聊|收到消息|发出回复|投递内容|草稿|摘要|发言内容|群友消息|来信|内部输出|提炼输出|模型输出|原始输出|无\s*JSON|记忆提炼|解析[：:]|识别[：:]|内容[：:]|正文[：:]|text\s*=|prompt\s*=|transcript\s*=|draft\s*=|excerpt\s*=)/i;

// 严格锚定在日志正文行首（剥离前导图标/空白后），仅提取行首已知运维事件头，其余尾巴必须通过逐段技术白名单校验
const BRIDGE_LOG_SAFE_OPS_HEAD_RE = /^(?:(?:WS|WebSocket|HTTP|HTTPS|OneBot|DSH|AGY|Antigravity|DPAPI|Health|Port|PID|Lock|Drain|Ready|Connected|Disconnected|Reconnected|Closed|Timeout|Timed out|Cooldown|Quota|Model|Switch|Fallback|Update|Updater|Backup|Rollback|Error|Warn|Warning|Fail|Failed|Exception|ECONN\w*|EPERM|EBUSY|ENOENT|EADDRINUSE|Started|Stopped|Shutdown|Exit|Server|Listening)\b|控制台已启动|桥接已启动|服务已启动|启动完成|连接成功|已连接|已断开|已重连|冷却|重启|健康检查|健康状态|端口|占用|加密|解密|同步完成|升级|回滚|备份|模型切换|切换模型|静默模式)/i;

// 已知模型家族标识（仅允许常见模型前缀 + 小写连字符/数字版本号）
const SAFE_MODEL_ID_SRC = '(?:gemini|deepseek|claude|gpt|o[134]|qwen|llama|mistral|glm|kimi|minimax|doubao|grok|sonnet|opus|haiku|flash|pro)-[a-z0-9.-]{1,32}';

// 单个安全技术 token：严格按键校验，URL 仅允许 scheme://host[:port]（可选极简无参健康路径），严禁查询串/片段/不透明自由值
const SAFE_TECH_TOKEN_RE = new RegExp(
  '^(?:'
  + '(?:wss?|https?):\\/\\/(?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0|\\[::1\\]|[a-z0-9-]+(?:\\.[a-z0-9-]+)+)(?::\\d{1,5})?(?:\\/(?:ws|api|health|status|v\\d+))?'
  + '|(?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0|\\[::1\\]|::1)(?::\\d{1,5})?'
  + '|\\d+(?:\\.\\d+)?(?:ms|s|m|h|KB|MB|GB|%)?'
  + '|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|PERM|BUSY|NOENT|ADDRINUSE|NOTFOUND|AI_AGAIN)'
  + '|(?:true|false|null|ok|OK|ready|open|closed|connected|disconnected|reconnected|timeout|timed|out|failed|fail|error|warn|warning|pending|running|stopped|started|listening|port|pid|ws|http|https|retry|retries|cooldown|quota|fallback|switch|switched|model|in|on|at|to|from|->|=>|已启动|已连接|已断开|已重连|已被占用|占用|成功|失败|完成|端口|重启|冷却|升级|回滚|备份)'
  + '|' + SAFE_MODEL_ID_SRC
  + '|(?:code|status|port|pid|retry|retries|attempt|count|total|exit)=\\d{1,7}'
  + '|(?:ms|delay)=\\d+(?:\\.\\d+)?(?:ms|s|m|h)?'
  + '|model=' + SAFE_MODEL_ID_SRC
  + '|(?:state|mode)=(?:open|closed|opening|closing|connected|disconnected|reconnected|ready|idle|busy|running|stopped|pending|ok|error|failed|timeout|normal|silent|private|group|reserved2|social|v1|v2)'
  + '|version=v?\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.]{1,16})?'
  + '|signal=SIG(?:INT|TERM|KILL|HUP|ABRT|PIPE)'
  + '|(?:private|group):\\[REDACTED_ID\\]'
  + ')$'
);

function isSafeTechTail(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/);
  for (const tok of tokens) {
    // 允许括号包裹单个安全技术 token，如 (5000ms) 或 (code=1006)
    const bare = tok.replace(/^[(\[（]+|[)\]）.,;]+$/g, '');
    if (!bare) continue;
    if (!SAFE_TECH_TOKEN_RE.test(bare)) return false;
  }
  return true;
}

export function sanitizeBridgeLogForDiag(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    // 兼容实际 log() 格式 `HH:MM:SS [bridge] ...`、`[2026-...] ...` 与 ISO 时间戳
    const tsMatch = /^(\[[^\]]+\]\s*|\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s*|\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*)/.exec(line);
    const ts = tsMatch ? tsMatch[1] : '';
    let rest = ts ? line.slice(ts.length) : line;
    const tagParts = [];
    while (true) {
      const m = /^(\[[^\]]{1,32}\]\s*)/.exec(rest);
      if (!m) break;
      tagParts.push(m[1]);
      rest = rest.slice(m[1].length);
    }
    const tags = tagParts.join('');
    const body = rest;

    // 1. 命中任何媒体/视觉/TTS/ASR/聊天/AI 输出/记忆提炼模板（含标签或正文）：整行折叠，零字符原文残留
    if (BRIDGE_LOG_CONTENT_LINE_RE.test(`${tags}${body}`)) {
      const scopeMatch = /\b(private|group):(\d+)/i.exec(body);
      const scope = scopeMatch ? `${scopeMatch[1]}:[REDACTED_ID] ` : '';
      out.push(`${ts}${tags}${scope}[REDACTED_LOG_CONTENT len=${body.length}]`);
      continue;
    }

    // 2. 严格行首白名单：仅剥离前导图标/空白后检查正文行首，不因标签([memory])或正文子串(timeout/error/ms)放行
    const leadMatch = /^([^\p{L}\p{N}]*)/u.exec(body);
    const leadPrefix = leadMatch ? leadMatch[1] : '';
    const bodyHead = body.slice(leadPrefix.length);
    const headMatch = BRIDGE_LOG_SAFE_OPS_HEAD_RE.exec(bodyHead);
    if (!headMatch) {
      out.push(`${ts}${tags}[REDACTED_LOG_EVENT len=${body.length}]`);
      continue;
    }

    // 3. 整行结构化尾巴校验：无论是否含冒号/箭头，行首事件头之后的所有内容必须逐 token 满足技术白名单，否则折叠
    const eventHead = headMatch[0];
    const tail = bodyHead.slice(eventHead.length);
    const sepMatch = /^(\s*(?:：|:(?!\/\/|\d+(?:\b|$))|=>|->)\s*)([\s\S]*)$/.exec(tail);
    if (sepMatch) {
      const sep = sepMatch[1];
      const rhs = sepMatch[2].trim();
      if (isSafeTechTail(rhs)) {
        out.push(`${ts}${tags}${leadPrefix}${eventHead}${sep}${rhs}`);
      } else {
        out.push(`${ts}${tags}${leadPrefix}${eventHead}${sep.trimEnd()} [REDACTED_DETAIL len=${rhs.length}]`);
      }
      continue;
    }

    // 处理 "HTTP error: ..." 这类“行首词 + 若干安全词 + 冒号/箭头 + 尾巴”的结构
    const midSepMatch = /^([\s\S]*?)(：|:(?!\/\/|\d+(?:\b|$))|=>|->)\s*([\s\S]*)$/.exec(tail);
    if (midSepMatch) {
      const beforeSep = midSepMatch[1];
      const sep = midSepMatch[2];
      const rhs = midSepMatch[3].trim();
      if (isSafeTechTail(beforeSep)) {
        if (isSafeTechTail(rhs)) {
          out.push(`${ts}${tags}${leadPrefix}${eventHead}${beforeSep}${sep} ${rhs}`);
        } else {
          out.push(`${ts}${tags}${leadPrefix}${eventHead}${beforeSep}${sep} [REDACTED_DETAIL len=${rhs.length}]`);
        }
      } else {
        out.push(`${ts}${tags}${leadPrefix}${eventHead} [REDACTED_DETAIL len=${tail.trim().length}]`);
      }
      continue;
    }

    // 无冒号/箭头：行首事件头后的空格分隔尾巴必须每个 token 都在技术白名单内，否则整段折叠
    if (isSafeTechTail(tail)) {
      out.push(`${ts}${tags}${leadPrefix}${eventHead}${tail}`);
    } else {
      out.push(`${ts}${tags}${leadPrefix}${eventHead} [REDACTED_DETAIL len=${tail.trim().length}]`);
    }
  }
  return out.join('\n');
}

/** 将任意原始错误文本归类为不含自由文本的安全枚举，避免诊断包泄露业务内容或敏感片段 */
export function classifyDiagnosticError(errText) {
  const s = String(errText ?? '').trim();
  if (!s) return 'none';
  const low = s.toLowerCase();
  if (/e_dpapi|dpapi/.test(low)) return 'dpapi_error';
  if (/quota|exhausted|usage\s+limit|额度/.test(low)) return 'quota_exhausted';
  if (/429|rate[\s_-]?limit|too\s+many\s+requests|throttl|rpm|tpm|at\s+capacity/.test(low)) return 'rate_limit';
  if (/401|403|unauthori|forbidden|auth|token|login|sign[\s_-]?in|credential|cookie/.test(low)) return 'auth_failed';
  if (/eperm|eacces|permission|access\s+denied/.test(low)) return 'permission_denied';
  if (/etimedout|timeout|timed\s+out|aborted|abort/.test(low)) return 'network_timeout';
  if (/econnrefused|econnreset|enotfound|epipe|eai_again|socket|network|fetch\s+failed|eaddrinuse/.test(low)) return 'network_error';
  if (/enoent|not\s+found|404/.test(low)) return 'not_found';
  if (/400|invalid|schema|parse|json|syntax|bad\s+request/.test(low)) return 'invalid_input';
  if (/exit\s+code|spawn|sigterm|sigkill|killed|crash|process/.test(low)) return 'process_error';
  return 'runtime_error';
}

/** 将系统账户名（含 DOMAIN\User）转换为匿名角色标识，防止真实 Windows/Unix 用户名进入诊断包 */
export function anonymizeOsAccount(rawAccount, currentAccount = '') {
  const stripDomain = (v) => {
    const s = String(v ?? '').trim();
    if (!s || s === '-') return '';
    const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return (idx >= 0 ? s.slice(idx + 1) : s).trim();
  };
  const acc = stripDomain(rawAccount);
  if (!acc) return '-';
  const cur = stripDomain(currentAccount);
  if (cur && acc.toLowerCase() === cur.toLowerCase()) return '<CURRENT_USER>';
  return '<ISOLATED_USER>';
}

/** 递归清洗健康快照对象中的自由错误文本与系统账户名，只保留结构化排障字段 */
export function sanitizeHealthSnapshotForDiag(input, depth = 0) {
  if (depth > 8 || input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeHealthSnapshotForDiag(item, depth + 1));
  }
  if (typeof input !== 'object') return input;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (/^(?:lastError|error|errorMessage|rawError|stack|reason)$/i.test(k)) {
      out[`${k}Category`] = classifyDiagnosticError(v);
      continue;
    }
    if (/^(?:osUser|currentOsUser|bridgeOsUser|taskUser|username|user)$/i.test(k) && typeof v === 'string') {
      out[k] = v.trim() ? '<OS_USER>' : '';
      continue;
    }
    out[k] = sanitizeHealthSnapshotForDiag(v, depth + 1);
  }
  return out;
}

/** 对文本执行强化脱敏，返回 { text, count } */
export function redactDiagnosticText(input, { literalSecrets = [], knownPaths = {}, username = '', extraUsernames = [] } = {}) {
  let text = String(input ?? '');
  let count = 0;
  for (const [label, rawPath] of Object.entries(knownPaths || {})) {
    const p = String(rawPath || '').trim();
    if (!p || p.length < 3) continue;
    const variants = [...new Set([
      p,
      p.replace(/\\/g, '/'),
      p.replace(/\\/g, '\\\\'),
    ])].sort((a, b) => b.length - a.length);
    for (const v of variants) {
      if (v && text.includes(v)) {
        text = text.split(v).join(`<${label}>`);
        count += 1;
      }
    }
  }
  for (const sec of literalSecrets) {
    if (sec && text.includes(sec)) {
      text = text.split(sec).join('[REDACTED]');
      count += 1;
    }
  }
  for (const rule of HARDENED_SECRET_PATTERNS) {
    const prev = text;
    text = text.replace(rule.re, rule.repl);
    if (text !== prev) count += 1;
  }
  const user = username || (() => { try { return os.userInfo().username || ''; } catch { return ''; } })();
  if (user && user.length >= 2) {
    const esc = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prev = text;
    text = text.replace(new RegExp(`([A-Za-z]:(?:\\\\\\\\|\\\\|\\/)Users(?:\\\\\\\\|\\\\|\\/))${esc}(?=\\\\\\\\|\\\\|\\/|"|'|$)`, 'gi'), '$1<USER>');
    if (text !== prev) count += 1;
  }
  const normalizedExtraUsers = new Set();
  for (const raw of (Array.isArray(extraUsernames) ? extraUsernames : [])) {
    const s = String(raw || '').trim();
    if (!s || s === '-' || /^<[^>]+>$/.test(s)) continue;
    normalizedExtraUsers.add(s);
    const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    if (idx >= 0) {
      const bare = s.slice(idx + 1).trim();
      if (bare) normalizedExtraUsers.add(bare);
    }
  }
  const sortedExtra = [...normalizedExtraUsers].filter((u) => u.length >= 2).sort((a, b) => b.length - a.length);
  for (const u of sortedExtra) {
    const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prev = text;
    // 对明确带域名前缀或独立词边界出现的系统用户名统一匿名化，避免泄露真实 Windows 账户名
    const re = u.includes('\\')
      ? new RegExp(esc, 'gi')
      : new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_.-])`, 'gi');
    text = text.replace(re, '<OS_USER>');
    if (text !== prev) count += 1;
  }
  return { text, count };
}

/** Fail-Closed 出包前泄密自检：命中任何已知明文凭据或高置信密钥特征则直接报错阻断 */
export function scanEntriesForLeaks(entries, literalSecrets = [], extraUsernames = []) {
  const hits = [];
  const checkUsers = [...new Set(
    (Array.isArray(extraUsernames) ? extraUsernames : [])
      .map((u) => String(u || '').trim())
      .filter((u) => u.length >= 3 && !/^<[^>]+>$/.test(u) && !/^(?:system|admin|user|root|default|none|null|true|false)$/i.test(u))
  )];
  for (const ent of entries) {
    const name = String(ent.name || '');
    const body = Buffer.isBuffer(ent.content) ? ent.content.toString('utf8') : String(ent.content ?? '');
    for (const sec of literalSecrets) {
      if (sec && sec.length >= 6 && body.includes(sec)) {
        hits.push({ file: name, kind: 'literal_secret' });
        break;
      }
    }
    for (const u of checkUsers) {
      const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = u.includes('\\')
        ? new RegExp(esc, 'i')
        : new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_.-])`, 'i');
      if (re.test(body)) {
        hits.push({ file: name, kind: 'os_username' });
        break;
      }
    }
    for (const re of LEAK_CHECK_PATTERNS) {
      if (re.test(body)) {
        hits.push({ file: name, kind: re.source.slice(0, 32) });
      }
    }
  }
  return hits;
}

/**
 * 全内存脱敏并打包诊断 ZIP（Fail-Closed：若自检发现任何泄密残留，抛出 E_DIAGNOSTIC_LEAK_DETECTED）。
 * @param {Array<{name: string, content: string}>} rawEntries
 * @param {{ cfg?: object, extraSecrets?: string[], knownPaths?: Record<string,string>, username?: string, extraUsernames?: string[] }} opts
 * @returns {{ ok: true, zipBuffer: Buffer, fileCount: number, redactedCount: number, bytes: number }}
 */
export function buildRedactedDiagnosticsZip(rawEntries, { cfg = {}, extraSecrets = [], knownPaths = {}, username = '', extraUsernames = [] } = {}) {
  const literalSecrets = collectSecretsFromConfig(cfg, extraSecrets);
  let totalRedacted = 0;
  const sanitized = rawEntries.map((ent) => {
    const r = redactDiagnosticText(ent.content, { literalSecrets, knownPaths, username, extraUsernames });
    totalRedacted += r.count;
    return { name: ent.name, content: r.text };
  });

  const leaks = scanEntriesForLeaks(sanitized, literalSecrets, extraUsernames);
  if (leaks.length > 0) {
    const err = new Error(`E_DIAGNOSTIC_LEAK_DETECTED: 诊断包出包自检发现疑似凭据残留（${leaks.map((x) => `${x.file}:${x.kind}`).join(', ')}），已阻断生成`);
    err.code = 'E_DIAGNOSTIC_LEAK_DETECTED';
    err.leaks = leaks;
    throw err;
  }

  const zipBuffer = buildStoreZip(sanitized);
  return {
    ok: true,
    zipBuffer,
    fileCount: sanitized.length,
    redactedCount: totalRedacted,
    bytes: zipBuffer.length,
  };
}

// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText, stripPrivateRoleSections } from './role-card.js';
import {
  startPokemonHeartbeat, readPokemonGameSummary, readPokemonGameBrief, readOwnerGameNotesBlock, appendOwnerGameNote, isPokemonSessionActive, isPokemonGameOpen, nudgePokemonHeartbeat,
  startPokemonLiveServer,
  GeminiVisionClient,
  JimengService,
  LocalDrawService,
  FlowService,
  enhanceDrawPromptDetailed, detectExternalCharacter, getCharacterLora,
  isXiaohongshuUrl, fetchXhsNote,
  fetchCharacterArt,
  extractDouyinUrl, isDouyinUrl, fetchDouyinContent,
  isBilibiliUrl, fetchBilibiliContent, fetchBilibiliStreamInfo, formatBilibiliForModel,
  extractVisionPack, DEFAULT_FRAME_COUNT,
  DEFAULT_TTS_CONFIG, PRESET_VOICES, synthesizeSpeech, ttsLastUsedAt, setTtsLogger,
  singSong,
  createCreditLedger,
  createOpenCodeGoLedger
} from './disabled-stubs.js';
import { OneBotClient, text, image, normalizeOneBotConfig } from './onebot-client.js';
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { computeTurnTag, computeBatchTiming, computeSlideFireAt, evaluatePreSendGuard, isFastTrackWakeReason, computeUnansweredStreak } from './v2-presend-guard.js';
import { compactModelMessage, describeAge, partitionUnreadForWake, annotateGroupTargets } from './qq-model-view.js';
import { computeExGaussianBubbleDelayMs } from './mind/bio-pacing.js';
import { buildCommitmentMirrorHint } from './mind/scribe-guard.js';
import { createInstanceIdentity, acquireInstanceLock, releaseInstanceLock, readHoldMarker } from './ops/instance-lock.js';
import { classifySendOutcome, createSendReceiptGuard } from './ops/send-receipts.js';
import { decryptConfigSecretsInPlace, writeConfigObjectPreservingDpapi } from './ops/dpapi-secrets.js';
import { safeFetch, safeFetchBuffer } from './safe-fetch.js';
import { BotPeerTracker } from './bot-peers.js';
import { webSearch, fetchSearchBalance, loadSearchConfig, readDshCredential } from './web-search.js';
import { collectHealth } from './health.js';
import { createInjectBillTracker, createToolHealthTracker, createPrivacyLock, createDrainController } from './ops/runtime-ops.js';
import { stripPrivateSegments } from './mind/solitude.js';
import { createRouteTable } from './api/router.js';
import { registerMemewikiRoutes } from './api/memewiki-routes.js';
import { registerConsoleRoutes } from './api/console-routes.js';
import { registerSystemRoutes } from './api/routes/system-routes.js';
import { createMediaFetcher } from './media-fetcher.js';
import { createVoiceStickerOps } from './voice-sticker-ops.js';
import { createRotationMemoryOps } from './rotation-memory-ops.js';
import { createHandleIncoming, createPumpMux } from './message-pipeline.js';
import { createLayeredShadow } from './memory/layered/shadow.js';
import { createCoreSlot } from './memory/core-slot.js';
import { createVramIdle } from './disabled-stubs.js';
import { describeAudio, inspectAudio, listAudioFiles, parseTargetKey, resolveAudioProcessing, resolveFfmpeg } from './send-voice-lib.js';
import { applyInboundShield, bigramJaccard, isPersonaAttack, neutralizeUntrustedPromptTags, sanitizeOutbound } from './persona-shield.js';
import { createSendLimiter } from './send-limit.js';
import { startKnowledgeFolderSync } from './memory/knowledge-folder.js';
import {
  detectAutoBlockTrigger,
  formatOwnerAutoBlockNotice,
  loadMemberBlockRecords,
  recordMemberBlocked,
  recordMemberUnblocked,
  syncRecordsWithDenyMembers
} from './member-auto-block.js';

import { discoverOneBotConnection, persistOneBotEndpoint, persistOneBotToken, resolveOneBotSection } from './onebot-conn.js';
import { resolveDataDir, ensureRuntimeInitialized, CORE_ROOT } from './runtime-paths.js';
import { createSilenceJudge, normalizeSilenceJudgeConfig } from './silence-judge.js';
import { createLlmTrafficGuard, normalizeTrafficGuardConfig } from './traffic-guard.js';
import { createBotPermissionsManager } from './bot-permissions.js';
import { createSharedMemoryStore, normalizeSharedMemoryConfig } from './shared-memory.js';
import { createOpenAiCompatRunner, normalizeOpenAiCompatConfig } from './openai-compat.js';
import { createGenericChannelAdapter, normalizeGenericChannelConfig } from './generic-adapter.js';
import { createChannelManager, normalizeChannelsConfig } from './channel-adapter.js';
import { hardenDir, hardenFile, isHardened, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
import { createTokenLedger, usageOfEvent } from './token-ledger.js';
// 梗百科（memewiki）：移植自 thawline/dsh-memewiki v0.1.20（MIT），词库与预查逻辑见 memewiki.js。
// （2026-11-09 拆除了原黑话自学习子系统 slang-learner：自动提取/研究/冲浪全部下线，
//   学习会话、任务链与轮换机制保留，风格档案学习继续复用。）
import { createMemewiki } from './memewiki.js';
import {
  loadStyleProfiles,
  saveStyleProfiles,
  upsertStyleProfile,
  buildStyleContext,
  buildStyleExtractionPrompt,
  parseStyleExtractionJson,
  STYLE_STATUS as STYLE_PROFILE_STATUS,
  STYLE_MAX_PROFILES
} from './style-learner.js';
import {
  loadStickerStore,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint
} from './sticker-lib.js';
import {
  initMind,
  getMindState,
  updateMood,
  addInnerThought,
  clearInnerThoughts,
  setCrossMemoryEnabled,
  formatCrossMemoryForPrivate,
  getDiariesList,
  getDiaryContent,
  generateDailyDiary
} from './mind-core.js';
import {
  extractConversationFromSessionFile
} from './memory-core.js';
import { stripOutbound, tidyOutbound } from './gates/surface.js';
import { checkOutboundOverlap, checkPrivateLeak, scanBoundary, scanSensitive } from './gates/outguard.js';
// 思考分级与上游拦截识别（2026-10-31 借鉴溟月生态，本地化实现——见 AGENT_HANDOVER ch34）。
// 当年 gates/think.js 是"import 了但从没调用"的死代码被移除；这一版是真的接进投递链了：
// dsh.thinkGateEnabled 在投递时逐条生效（会话级 selectModel），不再是死配置。
import { classifyThinking } from './think-gate.js';
import { isContentFilterReply, markFiltered, takeRetryChance } from './llm-guard.js';
// 注：gates/think.js（思考分级）与 gates/pace.js（短句合并）曾在此 import 但从未调用，
// 对应的 thinkGateEnabled / thinkMaxChars / paceMergeEnabled / pace*WindowMs 配置项
// 因此全是死的。二代模式已有原生的唤醒批量合并窗口（wakeConfig.batchWindowMs），
// 思考等级也由 dsh.reasoningEffort 全局控制，故移除这两条空挂的 import。
import { HybridMemory } from './memory/index.js';
import { createMemoryAdapter, normalizeMemoryAdapterConfig } from './memory/memory-adapter.js';
import { MindOrchestrator } from './mind/index.js';
import { RoomService } from './disabled-stubs.js';
import { createFileBridge } from './mind/bridge-file.js';

export async function runBridge(opts = {}) {
  const {
    edition = 'agy',
    bridgeRoot,
    NodeApiClient,
    unwrap,
    createTurnCollector,
    discoverDshLaunchToken,
    createAntigravityCli,
    normalizeAntigravityCliConfig,
    createAgyResetWatch = null,
    getCreditOverview,
    getModelListWithRates,
    ownerCommands = null,
  } = opts;
  const isDsh = edition === 'dsh';
  if (isDsh) process.env.TEALBRIDGE_EDITION = 'dsh';
  const defaultDshProvider = isDsh ? 'workbuddy' : 'workbuddy-global';
  const defaultDshModel = isDsh ? 'deepseek-v4.1-flash' : 'deepseek-v4.1-flash-sg';
  const _runtimePaths = ensureRuntimeInitialized(resolveDataDir(), path.resolve(bridgeRoot));
const CODE_ROOT = _runtimePaths.codeRoot;
const ROOT = _runtimePaths.dataDir;
const STATE_DIR = _runtimePaths.stateDir;
// 分层记忆影子对照实例（懒加载，见 buildMemoryContextBlock）
let layeredShadow = null;
// 核心记忆槽（懒加载，见 buildMemoryContextBlock）
let coreSlot = null;
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const STYLE_PROFILES_FILE = path.join(STATE_DIR, 'style-profiles.json');
// 学习会话记录（历史名 slang-session.json：曾服务黑话学习，黑话下线后风格档案学习沿用）
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
// 常驻工作会话（承接纯文字后台任务：记忆提炼 / 摘要加厚 / 网页速读）。
// 与黑话学习会话分开：两者的重建节奏、提示词、失败影响面都不同，混在一起会把
// 「换个学习会话」变成「顺带清掉记忆任务进度」。
const WORKER_SESSION_FILE = path.join(STATE_DIR, 'worker-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// 操作者为每个会话预写的「初始提示词」（见 main() 里的 initialPrompts）。
// 单独一个文件：它属于操作者配置，不能随 social-v2.json 的会话状态一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const NETEASE_COOKIE_FILE = path.join(STATE_DIR, 'netease-cookie.txt');
const MEMORY_DAILY_FILE = path.join(STATE_DIR, 'memory-daily.json');
function getNeteaseCookie() {
  try {
    if (fs.existsSync(NETEASE_COOKIE_FILE)) {
      return fs.readFileSync(NETEASE_COOKIE_FILE, 'utf8').trim();
    }
  } catch {}
  return '';
}
function saveNeteaseCookie(cookie) {
  if (!cookie) return;
  try {
    fs.writeFileSync(NETEASE_COOKIE_FILE, cookie, 'utf8');
    log('[netease] 网易云登录 Cookie 已成功持久化保存');
  } catch (e) {
    log(`[netease] 保存 Cookie 失败: ${e.message}`);
  }
}

const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
// WorkBuddy 积分采样文件：由维护站的计划任务（ops/wb-credits）每 5 分钟追加一行。
// 桥接只读它来给控制台出图，不参与采集；文件不在时接口返回空而不是报错。
const CREDIT_SAMPLES_FILE = process.env.WB_CREDIT_SAMPLES
  || '';
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

/**
 * 模式拼写的**唯一**归一入口（输入边界）。
 *
 * `simulation` 是规范名（QSH_PLAN.md §2.1：对用户只暴露 `closed-agent` / `simulation`），
 * `chat` / `reserved` / `reserved2` 是历史拼写 —— 必须继续被**接受**（线上桥接持久化的全局值
 * 就是 `reserved2`），但进程内部一律用历史拼写存储与比较：`currentMode === 'reserved2'` 这类
 * 判断遍布发送闸门、定时器与 preset 解析，把规范名直接塞进 `currentMode` 会让它们全部变成假。
 *
 * 旧写法是 `VALID_MODES = ['chat','closed-agent','reserved','reserved2']`，控制台那处还抄了
 * 一份同样的字面量数组。后果是：在 DSH 设置或 `state/mode.json` 里写 `simulation` 会被**静默
 * 忽略**，`currentMode` 保持上一次的值（进程刚起来时是 `chat`，即一代仿真 —— preset 与工具面
 * 都和二代不同，`v2ToolEnabled` 之类的闸门也不生效）。用户以为切到了仿真，实际跑的是另一套，
 * 而且没有任何日志。规范名与历史名必须在这里收敛成同一个内部值。
 */
const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent'
});
/** 内部合法模式集合（由别名表派生，避免"两份名单各自漂移"）。 */
const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

/** 输入侧归一：返回内部拼写；无法识别返回 null，由调用方 fail-closed。 */
function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

/**
 * 从 DSH `settings.describe` 的一个命名空间里读某个键，**user 层优先、value 回退**。
 *
 * 为什么不能只读 `value`：DSH 0.2.0-rc.2 的 `settings/update` 写入的是 user 层
 * （profile patch 的显式 config），当次进程内 `describe().value`（取自插件 fiber 的
 * 运行配置）**不会更新**，要重启 DSH 才变。控制台切模式后 5 秒一次的 `refreshMode()`
 * 会读回旧 `value`，把刚选的模式改回去（issue #22，实测复现）。
 * 写哪读哪：`user` 里有显式值就用它，否则回退 `value`（从没写过时 `user` 是空对象，
 * 老行为不变；DSH 以后修好热更新也继续正确）。
 */
function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 让模拟器现拍一张画面（控制台「游戏机」页用）。
 *
 * 为什么 bridge 自己去连 8889：MCP 是 DSH 的子进程，bridge 没有直接通道；
 * 而控制台原来只读 `shots/` 里最新的一张——那是**她看画面时**产生的，
 * 她一小时不看，页面就挂着一小时前的图（主人反馈"更新不了最新情况"就是这个）。
 *
 * 保护：30 秒内复用（控制台 2 秒一刷，别把模拟器当截图机）；手动刷新传 force 绕过；3 秒超时；
 *        任何失败都返回 null 让调用方退回读文件。
 */
let gameShotCache = { at: 0, data: null, shotAt: 0 };
function grabGameShot(stateDir, { force = false } = {}) {
  return new Promise((resolve) => {
    if (!force && gameShotCache.data && Date.now() - gameShotCache.at < 30000) return resolve(gameShotCache);
    const shotsDir = path.join(stateDir, '..', 'shots');
    try { fs.mkdirSync(shotsDir, { recursive: true }); } catch { /* 目录建不了就走失败分支 */ }
    const file = path.join(shotsDir, `console-${Date.now()}.png`).replace(/\\/g, '/');
    let done = false;
    let buf = '';
    const finish = (val) => {
      if (done) return;
      done = true;
      // 先发 FIN（模拟器那边会记成正常关闭），再兜底销毁，避免半开连接堆在 mGBA 里。
      try { sock.end(); } catch { /* 已关闭 */ }
      setTimeout(() => { try { sock.destroy(); } catch { /* 已关闭 */ } }, 500).unref?.();
      resolve(val);
    };
    const sock = net.connect(8889, '127.0.0.1');
    sock.setTimeout(3000);
    sock.on('connect', () => { try { sock.write(`SCREEN ${file}\n`); } catch { finish(null); } });
    sock.on('data', (d) => {
      buf += d.toString();
      if (buf.includes('SCREENOK')) {
        try {
          const data = fs.readFileSync(file);
          const at = Date.now();
          gameShotCache = { at, data: `data:image/png;base64,${data.toString('base64')}`, shotAt: at };
          finish(gameShotCache);
        } catch { finish(null); }
      } else if (buf.includes('SCREENERR')) {
        finish(null);
      }
    });
    sock.on('timeout', () => finish(null));
    sock.on('error', () => finish(null));
  });
}

/**
 * 读取 config.json，并保证拿到一个**可安全改写的普通对象**。
 *
 * 为什么不是 `readJsonSafe(file, null, true) ?? {}`：控制台这些端点都是
 * 「读整份 config → 改一个字段 → 原子写回」。JSON.parse 对字面量 `null` 是**成功**的，
 * 于是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且错误信息
 * 完全指不出"配置文件顶层是 null"）；而用 `?? {}` 兜底更糟 —— 回写会把整份配置替换成
 * 只含本次提交字段的新对象，用户的白名单、令牌、模式全被抹掉。
 * 所以：不是普通对象就抛错，让调用方的 try/catch 返回 500（与各端点注释里
 * "配置文件损坏时直接 500，绝不回写" 的既有约定一致）。
 */
function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

/**
 * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
 * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
 * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置，也避免固定临时名被并发/符号链接攻击利用。
// 当写入目标正是 ROOT/config.json 且未显式声明 rawDpapiWrite 时，统一收口到 writeConfigObjectPreservingDpapi，
// 确保所有旧路由也具备 DPAPI 密文保留、短凭据自动加密与跨账户 Fail-Closed 保护。
function atomicWriteJson(file, obj, opts = null) {
  if (!opts?.rawDpapiWrite) {
    const absTarget = path.resolve(String(file || '')).toLowerCase();
    const absConfig = path.resolve(path.join(ROOT, 'config.json')).toLowerCase();
    if (absTarget === absConfig) {
      writeConfigObjectPreservingDpapi(file, obj);
      return;
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    // 失败时别把随机名临时文件留在 state/ 里当垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子写文本文件。
function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Administrators」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const targets = ROOT && path.resolve(ROOT) !== path.resolve(CODE_ROOT) ? [ROOT, STATE_DIR] : [STATE_DIR];
  let allOk = true;
  let lastResult = null;
  for (const dir of targets) {
    if (!isHardened(dir)) {
      const res = hardenDir(dir);
      if (!res.ok) {
        allOk = false;
        lastResult = res;
      }
    }
  }
  for (const sensitiveFile of [
    ROOT ? path.join(ROOT, 'config.json') : '',
    path.join(STATE_DIR, 'console-token'),
    LOCK_FILE,
  ]) {
    if (!sensitiveFile || !fs.existsSync(sensitiveFile) || isHardened(sensitiveFile)) continue;
    const fRes = hardenFile(sensitiveFile);
    if (!fRes.ok) {
      allOk = false;
      lastResult = fRes;
    }
  }
  if (allOk) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧数据目录权限失败（chmod 700）：${lastResult?.detail || ''}`);
    return;
  }
  log('⚠️ 未能收紧数据目录权限：本机任何已登录用户都可能读到配置密钥、控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(lastResult?.detail || '').slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(targets[0])}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件读写 ────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 8000（2026-10 起：小鲸鱼卡补了形象/圈层/白饭-token/开发事件梗，6000 会把
// 末尾「你的样子」整段截掉——截断点落在卡尾而不是卡中，比调大预算更危险），
// 仍是每条约 6~8k token 的成本护栏；可用 config.json 的 role.maxInjectChars 调整
// （1000~20000）；启动时由 applyRoleInjectLimit() 写入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
const ROLE_RESERVED_NAMES = new Set(['README']);
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
  }
  // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
  const untagged = parseRoleSections(text)
    .filter((section) => section.mode === 'all')
    .map((section) => section.lines.join('\n'))
    .join('\n');
  if (GEN1_ROLE_LINE_RE.test(untagged)) {
    warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
  }
  if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
    warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
// 与「人格」层的边界：
//   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
// 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
// 人格层由桥接每条消息注入，保存即生效。
// 两代仿真各自有独立的预设提示词：一代 qq-chat（空格分条 / [SILENT]），
// 二代 qq-chat-v2（一切皆工具）。控制台可分别查看与修改。
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
const PRESET_BACKUP_KEEP = 10;

/**
 * 控制台的 preset 参数校验：只接受本项目这两个预置名（缺省 = 二代）。
 *
 * 为什么必须在拼路径**之前**校验：main() 里的 resolvePresetName() 在「DSH preset 清单为空」
 * （DSH 还没连上 / 正在启动）时会把调用方给的字符串**原样返回**。那四个 preset 控制台路由
 * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
 * 于是 `preset=..\..\..\x` 会读写/备份 <x>/agent.cordis.yml，越出仓库。
 * 返回 null 由调用方回 400。
 */
function knownPresetName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return PRESET_NAMES.v2;
  return Object.values(PRESET_NAMES).includes(name) ? name : null;
}

function presetSourceYaml(name) {
  return path.join(CODE_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function installedPresetYaml(name) {
  return path.join(dshHomeDir(), '.agent-presets', name, 'agent.cordis.yml');
}

// 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
// （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
// 而且它的语义是错的：未知名字静默回退到 qq-chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
// "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
// 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
// 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

function readPresetPromptText(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(CODE_ROOT, file)}`);
  const text = fs.readFileSync(file, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
  return { text, prefix };
}

// 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
// 不加前缀会让「还原」列到另一个预设的备份。
function presetBackupPrefix(name) {
  return `${name}.${path.basename(presetSourceYaml(name))}`;
}

function backupPresetFile(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
  fs.copyFileSync(file, dest);
  const prefix = presetBackupPrefix(name) + '.';
  const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
  for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
    try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
  }
  return dest;
}

function listPresetBackups(name) {
  try {
    const prefix = presetBackupPrefix(name) + '.';
    return fs.readdirSync(PRESET_BACKUP_DIR)
      .filter((f) => f.startsWith(prefix))
      .sort().reverse()
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
  } catch {
    return [];
  }
}

function presetStatus(name) {
  return {
    preset: name,
    label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
    sourceFile: path.relative(ROOT, presetSourceYaml(name)),
    installed: fs.existsSync(presetSourceYaml(name)),
    requiresRestart: false,
  };
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = /^mcp__(?:onebot|snowluma)__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
    const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 会话被彻底移除（重置/清空工作区/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 读取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不会取消底层 RPC，
// 因此并发刷新会各自留下一个不可取消的请求。这里做去重，同一时刻只发一个。
let modelCatalogInFlight = null;
// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// DeepSeek provider 明确支持的取值（见 dsh-llm-deepseek：其它值会抛 UNSUPPORTED_REASONING_EFFORT）。
// 'off' 虽然合法（关闭思考），但 QQ 聊天助手依赖思考，控制台不提供该档。
const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!REASONING_EFFORT_OPTIONS.includes(v)) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return v;
}

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  const p = path.join(ROOT, 'config.json');
  const file = readJsonSafe(p, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
  // Windows DPAPI 透明解密：仅当 config.json 含 dpapi:v1: 字段时才触发一次批量解密，明文配置 0 开销
  const dpapiRes = decryptConfigSecretsInPlace(file, {
    onError: (errs) => {
      for (const e of errs) {
        console.error(`[bridge][dpapi] 解密配置字段 ${e.path} 失败（密文可能绑定了其他 Windows 账户或电脑）：${e.error}`);
      }
    },
  });
  if (dpapiRes.decryptedCount > 0) {
    console.log(`[bridge][dpapi] 已通过 Windows 系统保险箱透明解密 ${dpapiRes.decryptedCount} 个敏感配置字段`);
  }
  const cfg = {
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      // 多模态模型：DeepSeek-V41-Flash（DSH 模型目录里 inputModalities 含 image）。
      // 旧默认 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置时用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      // 思考分级闸（think-gate）：纯寒暄回合临时降到 low，动脑回合照旧用上面的全局档。
      // 会话级 selectModel，不碰全局开关；关掉即回到每轮都烧满推理链。
      thinkGateEnabled: true,
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
      // 跨本地 Windows 账户隔离运行时显式指定宿主 .dsh 目录
      homeDir: '',
      ...(file.dsh ?? {})
    },
    onebot: {
      ...normalizeOneBotConfig(file.onebot, file.snowluma),
      followDiscoveredEndpoint: (file.onebot?.followDiscoveredEndpoint ?? file.snowluma?.followDiscoveredEndpoint) !== false,
      silenceWarnMs: Math.max(60_000, Number(file.onebot?.silenceWarnMs ?? file.snowluma?.silenceWarnMs) || 600_000),
    },
    snowluma: {
      wsUrl: 'ws://127.0.0.1:3001',
      accessToken: '',
      ...(file.snowluma ?? {}),
      ...(file.onebot?.wsUrl ? { wsUrl: file.onebot.wsUrl } : {}),
      ...(file.onebot?.httpUrl !== undefined ? { httpUrl: file.onebot.httpUrl } : {}),
      ...(file.onebot?.httpAccessToken || file.onebot?.accessToken ? { accessToken: file.onebot.httpAccessToken || file.onebot.accessToken } : {}),
    },
    silenceJudge: normalizeSilenceJudgeConfig(file.silenceJudge ?? file.socialV2?.silenceJudge),
    trafficGuard: normalizeTrafficGuardConfig(file.trafficGuard ?? file.socialV2?.trafficGuard),
    // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    memoryWorkerAgentPreset: file.memoryWorkerAgentPreset ?? 'memory-worker',
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    // 主人的群昵称别名 / 备用 QQ 号。必须在 loadConfig 显式登记：
    // 漏登记时 cfg 上是 undefined，代码读到空表 → 记忆里的"主人身份归一"和
    // 二代主人判定全部静默失效（2026-11-06 接线体检抓出，两段一直没生效）。
    ownerAliases: Array.isArray(file.ownerAliases)
      ? file.ownerAliases.map((x) => String(x).trim()).filter(Boolean)
      : [],
    ownerAltQQs: normalizeIdList(file.ownerAltQQs ?? []),
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? []),
      // 成员级黑名单（QQ 号）：只作用于「这个人在群里的发言/拍一拍」，与 deny.groups 是两回事。
      // 语义是「不把他的消息投递给 agent」，不是 QQ 层面的拉黑——机器人账号未必是好友、
      // 也不一定是群管理员，协议层没有「屏蔽某个群成员」的动作可用。
      members: normalizeIdList(file.deny?.members ?? file.deny?.member ?? file.deny?.users ?? [])
    },
    // 彻底屏蔽的群：当她完全不知道有这个群（消息直接丢弃、不写社交状态、不进记忆、
    // 检索不召回）。与 deny.groups 不是一回事。必须在 loadConfig 显式登记——
    // 漏登记时 cfg.blockedGroups 是 undefined，isGroupBlocked 会当成空表，配置静默失效
    // （2026-11-04 接线体检抓出：某测试群号 <GROUP_ID> 曾因未登记导致未被屏蔽）。
    blockedGroups: normalizeIdList(file.blockedGroups ?? file.blockedGroup ?? []),
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3100,
    clientPort: Number(file.clientPort) || 3199,
    consoleHost: file.consoleHost ?? '127.0.0.1',
    consoleToken: file.consoleToken ?? '',
    // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价。
    pricing: file.pricing ?? null,
    // 图片能力自愈清单（可选）。enabled+models：巡检时发现这些模型丢了 WorkBuddy
    // 的图片勾选（imageModelIds 白名单被目录刷新重置），就自动写回。
    imageCapabilities: {
      enabled: false,
      models: [],
      ...(file.imageCapabilities ?? {})
    },
    // 游戏心跳（三期）：哈基米自己玩游戏。⚠️ 新顶级段必须在这里登记（高压电线 #1），
    // 否则整段静默失效——enabled 写了也等于 false。
    games: {
      pokemon: {
        enabled: false,                                   // 总开关
        chatKey: '',                                      // 游戏会话；留空=private:ownerQQ
        tickMinutes: 4,                                   // 回合间隔（1~30）
        maxSessionMinutes: 90,                            // 单次时段上限（10~240）
        stateDir: '',
        ...(file.games?.pokemon ?? {})
      }
    },
    // 会话上下文轮换（摘要式）。⚠️ 这里必须显式透传 file.sessionRotation ——
    // 漏了这一行，下面 rotationCfg() 读到的 cfg.sessionRotation 永远是 undefined，
    // config.json 里配的 thresholdInputTokens 等全部静默失效、只剩硬编码默认值。
    // （与 ownerFacts / loadConfig 白名单是同一类坑：新建配置段必须同时在 cfg 里登记。）
    sessionRotation: {
      enabled: true,
      thresholdInputTokens: 200000,          // 默认/群聊阈值
      groupThresholdInputTokens: 200000,     // 群聊单独阈值（2026-11-10）
      privateThresholdInputTokens: 500000,   // 私聊单独阈值：DeepSeek-V4.1-Flash 窗口 1M
      dailyCheckHour: 6,
      dailyMinInputTokens: 60000,
      rotateLearnerSession: true,
      learnerThresholdInputTokens: 60000,
      ...(file.sessionRotation ?? {})
    },
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    // 全局文本发送限流（2026-11-10 移植自矩阵庭院 courtyard-bus）。
    // ⚠️ 新顶级段必须在这里登记（高压电线 #1）。默认阈值很宽，正常聊天感觉不到。
    sendLimit: {
      enabled: true,
      perChatPerMin: 30,
      perChatBurst: 10,
      globalPerMin: 60,
      globalBurst: 20,
      maxWaitMs: 12000,
      exemptPrivateOwner: true,
      ...(file.sendLimit ?? {})
    },
    // 护心镜（2026-11-10）：入站锚点 + 记忆过滤 + 出站硬拦截。
    personaShield: {
      enabled: true,
      fallbackReply: '',
      ...(file.personaShield ?? {})
    },
    // 图片预检（2026-11-10）：像素/边长/元数据夹带/PNG 尾附数据。
    imageGuard: {
      enabled: true,
      blockAlpha: false,
      maxPixels: 64000000,
      maxSide: 12000,
      maxExifBytes: 262144,
      ...(file.imageGuard ?? {})
    },
    // 群友说话风格学习（B 语气/口头禅 + C 关系氛围）：共用学习会话与任务链，
    // 独立窗口/存储/注入。档案自动生效，控制台可删改（styleProfiles.autoApprove 保留字段便于未来收紧）。
    styleProfiles: {
      enabled: true,
      extractMinMessages: 20,          // 一个会话窗口攒够多少条群消息才归纳一次
      extractCooldownMs: 15 * 60 * 1000, // 同一会话两次归纳的最小间隔
      injectMax: 6,                    // 注入档案的最大人数（按互动次数排序）
      autoApprove: true,
      ...(file.styleProfiles ?? {})
    },
    social: {
      enabled: true,
      // 启动阶段（观望）
      triggerProbability: 0.1,        // 普通消息触发进入活跃的概率
      contextWindow: 20,              // 触发/活跃回复时附带的上下文条数
      // 活跃阶段（对话进行中）
      activeCheckMinMs: 10 * 1000,    // 活跃期检测间隔范围（当前控制台保存值）
      activeCheckMaxMs: 30 * 1000,
      activeReplyDelayMinMs: 2 * 1000, // 活跃期回复延迟范围（当前控制台保存值）
      activeReplyDelayMaxMs: 8 * 1000,
      // 活跃超时主动退出（防止活跃群中一直保持活跃）
      activeDurationEnabled: true,     // 总开关：是否启用“活跃超过时长后主动收尾退场”
      activeDurationMinMs: 15 * 60 * 1000, // 活跃状态最长持续时间下限（进入活跃那一刻起算，分钟）
      activeDurationMaxMs: 30 * 60 * 1000, // 活跃状态最长持续时间上限（分钟）
      // 冷场处理
      idleWindowMs: 6 * 60 * 1000,    // 活跃期多久没人说话算冷场
      idleRetryProbability: 0.25,     // 冷场时 AI 继续说一句（试探群友意愿）的概率
      idleRetryWaitMs: 2 * 60 * 1000, // 试探后等待回应的窗口，仍无人说话则 100% 回观望
      // 二期：观望阶段主动开话题（第三种触发）
      proactiveEnabled: true,         // 总开关
      proactiveIdleThresholdMs: 30 * 60 * 1000, // 群安静多久才进入可判定状态
      proactiveCheckMinMs: 45 * 60 * 1000,      // 判定间隔范围
      proactiveCheckMaxMs: 90 * 60 * 1000,
      proactiveProbability: 0.2,      // 每次判定的成功概率（小概率开口）
      // 选择性沉默/退让
      skipProbability: 0.15,          // 普通闲聊沉默概率（当前控制台保存值）
      surrenderProbability: 0,        // 已弃用：桥接不再直接生成退让短句（避免割裂），保留字段兼容旧配置
      // 摘要与展示
      maxReplyChars: 500,             // 单条 QQ 消息安全长度上限
      mustReplyKeywords: ['哈基米', '在吗'],
      // 真人式多消息分条发送：按空格分句，AI 用空格表示“这里要分成下一条”
      burstEnabled: true,             // 总开关：是否允许按空格拆成多条 QQ 消息
      burstIntervalMinMs: 1000,       // 条间随机间隔下限（毫秒）
      burstIntervalMaxMs: 3000,       // 条间随机间隔上限（毫秒）
      longGapProbability: 0.1,        // 长间隔概率（当前控制台保存值）
      longGapMinMs: 2500,             // 长间隔下限（当前控制台保存值）
      longGapMaxMs: 5000,             // 长间隔上限（当前控制台保存值）
      ...(file.social ?? {})
    },
    socialV2: {
      enabled: true,
      autoReplyCheckMs: 60000,
      privateBatchEnabled: true,
      privateBatchWindowMs: 2500,
      agentPreset: 'qq-chat-v2',
      provideRecommendations: true,
      slimContinuation: true,
      tools: {
        getPrompt: true,
        getUnread: true,
        getRecent: true,
        socialState: true,
        sendGroup: true,
        sendPrivate: true,
        reply: true,
        sendBurst: true,
        sendMessage: true,
        waitMessages: true,
        feedback: true,
        getMyRecent: true,
        getMessageDetail: true,
        getActiveMembers: true,
        setWakeConfig: true,
        markRead: true,
        memory: true,
        searchMeme: true,
        getImages: true,
        getForwardMsg: true,
        sendPoke: true,
        emojiLike: true,
        listStickers: true,
        getStickerImage: true,
        sendSticker: true,
        setStickerRemark: false,
        stickerNote: true,
        collectSticker: true,
        getSelfImage: true,
        sendVoice: false,
        sendSpeech: false,
        drawImage: false,
        singSong: false,
        atMention: true,
        quoteReply: true
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,      // 沉睡前强制观察窗口开关：防止 AI 聊两句就潜水
        preSleepWaitMs: 120000,          // 默认沉睡前至少等待/观察 120 秒（后台可调）
        recommendedDefaultInfinite: true, // 默认下一次唤醒是否无限期（true=永久潜水等条件；false=有限时长）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        recommendedProbability: 0.05,
        recommendedKeywords: ['哈基米'],
        recommendedAtMention: true,
        recommendedNameMention: false,
        recommendedQuestion: false,
        recommendedPoke: false,
        recommendedHint: '如果你要潜水，推荐先调用 qq_wait_for_messages(timeoutMs=120000) 完成一次沉睡前观察：2 分钟（120秒）内没人说话就可以设置下一次唤醒并沉睡；若期间有人发新消息，先查看 newMessages，判断不需要你参与可直接沉睡，若参与了则下次想睡需再等观察窗口。潜水时长推荐 5~120 分钟，普通消息概率 0.05；@ 唤醒建议保持开启。需要等特定某人/某几人时，可额外设置 triggers.speakerIds。',
        batchWindowMs: 3500,
        batchExtendMs: 1500,
        maxBatchWindowMs: 7500,
        maxWakePerMinute: 1,
        maxWakePerHour: 15,
        noActionLimit: 3,
        maxWakeConfigReminders: 2
      },
      send: {
        preSendCheckEnabled: true,
        preSendMaxInterceptsPerTurn: 1,
        autoQuoteOnInterleave: true,
        burstEnabled: true,
        burstMaxMessages: 4,
        burstIntervalMinMs: 1000,
        burstIntervalMaxMs: 3000,
        longGapProbability: 0.2,
        longGapMinMs: 5000,
        longGapMaxMs: 10000,
        maxSendPerMinute: 12,
        maxSendPerHour: 150,
        maxMessageChars: 500,
        maxGapMs: 10000,
        gapBaseMs: 800,
        gapPerCharMs: 20,
        recommendedHint: '单条消息不要用空格断句，中文短句用逗号/顿号或直接连写；分条时每条都要读起来完整，不要把同一句话拆到两条里；普通闲聊建议一次 1~3 条，条间 1~3 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。'
      },
      wait: {
        defaultMs: 30000,
        minMs: 5000,
        maxMs: 600000,
        defaultQuietMs: 8000,
        minQuietAfterNewMs: 10000   // 收到新消息后至少再等这么久（默认 10 秒），防止抢话
      },
      sticker: {
        enabled: true,             // 表情包体系总开关
        cloudSyncEnabled: false,   // 是否启动自动拉取开源云端表情仓库（默认关，安装时询问用户）
        retagModel: '',            // 表情包 AI 标注模型（空字符串表示跟随当前聊天模型）
        syncTtlMs: 60000,          // QQ 收藏表情刷新缓存 TTL（毫秒）
        maxListCount: 100,         // qq_list_stickers 单次最大返回数
        includeInPrompt: true,     // 是否在 qq_get_prompt / 唤醒提示里附带表情摘要与策略
        promptMaxStickers: 24,     // 提示里最多列出的常用表情数
        maxDimension: 280,         // 发送表情的最大边长（像素），保证原生小表情显示效果
        collect: {
          enabled: true,           // AI 收藏他人表情总开关
          autoCollect: true,       // 后台自动偷表情开关
          onlyExplicitSticker: true, // 仅收明确 QQ 表情包，不把普通图片/截图收进表情库
          autoCollectStickerProb: 0.18,
          autoCollectMemeProb: 0,
          autoCollectImageProb: 0,
          minIntervalMs: 180000,
          maxPerMinute: 2,         // 每分钟最多收藏次数
          maxPerHour: 10,          // 每小时最多收藏次数
          maxRemarkChars: 20       // 收藏时备注最大长度
        }
      },
      proactive: {
        enabled: true,
        checkIntervalMinMs: 30 * 60 * 1000,
        checkIntervalMaxMs: 90 * 60 * 1000,
        idleThresholdMs: 15 * 60 * 1000,
        probability: 0.4,
        privateProbability: 0.4
      },
      feedback: {
        maxLength: 500,
        notifyOwnerOnError: false
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 30,
        wakeRecentLimit: 20,
        wakeMaxChars: 16000
      },
      // 操作者在控制台为单个会话预写的「初始提示词」的字数上限（只在首次唤醒时注入一次）。
      // 它不是安全边界，只是防止误粘贴一篇长文把首次唤醒的 prompt 撑爆。
      initialPromptMaxChars: 2000,
      // 图片/表情（含动图）的数量与体积上限。QQ 的动图表情常见 1~4MB，
      // 旧的 4MB 单条总上限会误伤；这里默认 8MB，仍受 DSH 的 20MB/64MP 限制约束。
      media: {
        maxBytes: 25 * 1024 * 1024,
        maxPixels: 64_000_000,
        maxCount: 5
      },
      ...(file.socialV2 ?? {})
    }
  };

  // socialV2.wake / send 与默认值合并：避免 config.json 缺少新增防抖/发前轻检字段时丢默认值。
  cfg.socialV2.wake = {
    batchWindowMs: 3500,
    batchExtendMs: 1500,
    maxBatchWindowMs: 7500,
    ...(cfg.socialV2.wake ?? {})
  };
  cfg.socialV2.send = {
    preSendCheckEnabled: true,
    preSendMaxInterceptsPerTurn: 1,
    autoQuoteOnInterleave: true,
    ...(cfg.socialV2.send ?? {})
  };

  // socialV2.tools 需要与默认值深度合并：旧 config.json 若缺少新增工具开关，
  // 不能因为外层 spread 覆盖而丢失默认开关。
  cfg.socialV2.tools = {
    getPrompt: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    setWakeConfig: true,
    markRead: true,
    memory: true,
    searchMeme: true,
    getImages: true,
    getForwardMsg: true,
    sendPoke: true,
    emojiLike: true,
    blockMember: true,
    listStickers: true,
    getStickerImage: true,
    sendSticker: true,
    setStickerRemark: false,
    stickerNote: true,
    collectSticker: true,
    getSelfImage: true,
    sendVoice: false,
    sendSpeech: true,
    singSong: true,
    drawImage: true,
    atMention: true,
    quoteReply: true,
    // 人设修改申请：让她能自己提"我该怎么演"的草稿（提交默认开，批准权永远在控制台）
    personaDraft: true,
    ...(cfg.socialV2.tools ?? {})
  };

  // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
  // dir 为相对仓库根目录的语音库路径；AI 的 qq_send_voice 默认只能从这个目录取文件，
  // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
  //
  // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
  // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
  // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
  cfg.tts = {
    ...DEFAULT_TTS_CONFIG,
    ...(file.tts ?? {})
  };

  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    ...(cfg.socialV2?.voice ?? {})
  };

  // socialV2.sticker.collect 也需要深度合并，避免旧配置缺失 collect 子项时丢默认值。
  const stickerCollectDefaults = {
    enabled: true,
    autoCollect: true,
    onlyExplicitSticker: true,
    autoCollectStickerProb: 0.18,
    autoCollectMemeProb: 0,
    autoCollectImageProb: 0,
    minIntervalMs: 180000,
    maxPerMinute: 2,
    maxPerHour: 10,
    maxRemarkChars: 20
  };
  cfg.socialV2.sticker = {
    enabled: true,
    cloudSyncEnabled: false,
    retagModel: '',
    syncTtlMs: 60000,
    maxListCount: 100,
    includeInPrompt: true,
    promptMaxStickers: 24,
    maxDimension: 280,
    collect: {
      ...stickerCollectDefaults,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    },
    ...(cfg.socialV2?.sticker ?? {}),
    collect: {
      ...stickerCollectDefaults,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    }
  };

  // socialV2.media：图片/表情的数量与体积上限。旧配置没有这一段，必须深度合并出默认值，
  // 否则 `{...defaults, ...file.socialV2}` 里缺失的 media 会取到 undefined（等于无上限判断）。
  cfg.socialV2.media = {
    maxBytes: 25 * 1024 * 1024,
    maxPixels: 64_000_000,
    maxCount: 5,
    ...((cfg.socialV2?.media && typeof cfg.socialV2.media === 'object' && !Array.isArray(cfg.socialV2.media)) ? cfg.socialV2.media : {})
  };

  // socialV2.initialPromptMaxChars：会话「初始提示词」的字数上限。config.json 是用户可编辑的，
  // 手工写进字符串/负数/超大值时要收敛到安全区间，否则要么保存接口永远报"过长"，要么等于没上限。
  {
    const raw = Number(cfg.socialV2?.initialPromptMaxChars);
    cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
      ? Math.min(8000, Math.max(100, Math.round(raw)))
      : 2000;
  }

  // ── mind（心智中枢配置）──
  // ⚠️ 惨痛教训：loadConfig 是**逐字段显式列出**返回值的，不是 spread 整个文件。
  // 早先 mind 段整段没有登记，于是 cfg.mind 恒为 undefined —— config.json 里写的
  // vectorEnabled / moodTagMax / moodTagTtlMs / favorNegativeEnabled 等等
  // **全部静默失效**，代码里所有 `cfg.mind?.xxx` 都走兜底默认值，看起来"配了但没反应"。
  // 与 sessionRotation 那个坑同源。新增 mind 下的配置项时，这里必须能透传。
  cfg.mind = { ...(file.mind && typeof file.mind === 'object' && !Array.isArray(file.mind) ? file.mind : {}) };

  // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
  // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
  // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
  // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
  if (!process.env.DSH_HOME && cfg.dsh.homeDir) {
    process.env.DSH_HOME = String(cfg.dsh.homeDir).trim();
  }
  cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
  if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  try {
    cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }

  // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
  cfg.role = { maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT, ...(file.role ?? {}) };
  roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
  if (roleInjectMaxChars !== cfg.role.maxInjectChars) {
    log(`人格注入上限已按范围校正为 ${roleInjectMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
  }

  // 分时段唤醒概率：loadConfig 是白名单式构建，顶层未知键会被丢弃——这里显式透传。
  // 规范化/非法规则丢弃在 wakeScheduleCfg() 读取时做（运行时每次调用都自校验）。
  cfg.wakeProbabilitySchedule = (file.wakeProbabilitySchedule && typeof file.wakeProbabilitySchedule === 'object' && !Array.isArray(file.wakeProbabilitySchedule))
    ? file.wakeProbabilitySchedule
    : {};

  // 视觉增强（双脑协同）：**可选增强，不是看图主路径**。
  // 看图主路径是 qq_get_message_images：它把图片本身作为图像块交给当前模型
  // （ds4.1f 原生多模态，1M 上下文、每图最多 1024 token），完全不依赖这条链。
  // 【2026-11-07】Google Gemini 通路已撤：默认智谱，智谱整条链不通时落 WorkBuddy
  // 国内版 deepseek-v4.1-flash（workbuddyFallback）。
  // autoAnalyzeIncoming 默认 **false**：后台预热会把免费额度烧光，进而拖垮记忆提炼等后台任务。
  cfg.gemini = {
    enabled: true,
    apiKey: '',
    proxyUrl: 'direct',
    model: 'glm-4v-flash',
    autoAnalyzeIncoming: false,
    timeoutMs: 8000,
    workbuddyFallback: {
      enabled: true,
      region: 'cn',
      model: 'deepseek-v4.1-flash',
      timeoutMs: 20000,
      ...((file.gemini && typeof file.gemini === 'object' && file.gemini.workbuddyFallback && typeof file.gemini.workbuddyFallback === 'object') ? file.gemini.workbuddyFallback : {})
    },
    ...((file.gemini && typeof file.gemini === 'object') ? file.gemini : {})
  };

  // 唱歌模块配置。voiceModel 是「已锁定的音色模型」：
  // 有值时所有点歌固定用它；没有则按歌词语言自动判断。
  // ⚠️ 这个字段必须在这里显式声明，loadConfig 只返回这里定义的字段，
  //    不写的话 config.json 里存了也读不到（重启后锁定失效）。
  cfg.singing = {
    ...((file.singing && typeof file.singing === 'object') ? file.singing : {})
  };

  cfg.botPeers = {
    enabled: true,
    botUins: [],
    turnRange: [1, 5],
    cooldownMs: 900000,
    resetOnHuman: true,
    ...((file.botPeers && typeof file.botPeers === 'object') ? file.botPeers : {})
  };

  cfg.localDraw = {
    enabled: false,
    endpoint: 'http://127.0.0.1:9883',
    // 默认值与 config.json 的现行参数保持一致（28 步 / CFG 4.2 / euler_ancestral）：
    // 若不一致，配置文件损坏重建时会静默退回过时的画质参数。
    // 2026-11-08：原来写的是 26 步 / 4.6（iriselTouch 时代的老值），与配置文件差一档，已对齐。
    checkpoint: 'iriselTouchIL_v10.safetensors',
    chibiLora: 'sdxl/chibi_doodle.safetensors',
    defaultSteps: 28,
    defaultCfg: 4.2,
    defaultSampler: 'euler_ancestral',
    outputDir: '',
    startScript: '',
    ...((file.localDraw && typeof file.localDraw === 'object') ? file.localDraw : {})
  };

  cfg.vramIdle = {
    // 吃显存的引擎闲置多久关掉（分钟）；0 = 不关。生图不在这里，它自己调 ComfyUI /free。
    // 2026-11-09 主人定：说话改**常驻**（0，避免每次说话先等 22~38 秒冷启动），
    // 唱歌保持 10 分钟自动释放。显存预算提醒：说话常驻约 3.3GB 会一直占着。
    enabled: true,
    ttsMinutes: 0,
    singMinutes: 10,
    ...((file.vramIdle && typeof file.vramIdle === 'object') ? file.vramIdle : {})
  };

  // 记忆升级六个功能的开关（2026-11-08 补登记）。
  // 坑：这一整段之前没登记，代码里七处读的都是 `cfg.memoryUpgrade?.x`，全是 undefined ——
  // 等于四个开关（routeGate / compactRecall / transcriptIndex / progressiveShrink）关不掉，
  // 只是因为默认值与配置文件一模一样，才一直没暴露。改这里请与 config.json 同步。
  cfg.memoryUpgrade = {
    enabled: true,
    routeGate: true,
    progressiveShrink: true,
    compactRecall: true,
    compactRecallTurns: 8,
    compactRecallChars: 1200,
    compactRecallPerMessageChars: 200,
    minSummaryChars: 80,
    timelineEntryChars: 280,
    timelineCapChars: 700,
    recallCapChars: 900,
    diaryCapChars: 1300,
    transcriptIndex: true,
    // 写入前向量去重（2026-11-10）：同一会话里换说法的近重复不再入库。
    // 阈值 0.94 是实测出来的：已知重复对 98% ≥0.95，不同事实中位数 0.85。
    writeDedupe: true,
    writeDedupeScore: 0.94,
    tieredPrompt: true,
    assocEnabled: true,
    autoLinkEdgesEnabled: true,
    edgeHintsEnabled: true,
    recentPoolSlot: true,
    enrichRotationSummary: true,
    dailyDistillWatch: true,
    autoBackfillWatch: true,
    layeredShadowEnabled: false,
    bookmarksEnabled: true,
    cultureEnabled: true,
    monologueEnabled: true,
    seenAfterglowEnabled: true,
    selfBookEnabled: true,
    slangKnowEnabled: true,
    elasticDepthEnabled: true,
    lightMaxChars: 850,
    lightMaxItems: 8,
    deepMaxChars: 2000,
    deepMaxItems: 10,
    quoteExpandTopK: 3,
    quoteExpandMaxChars: 220,
    chronologicalOrder: true,
    foldSupersededEnabled: true,
    ...((file.memoryUpgrade && typeof file.memoryUpgrade === 'object') ? file.memoryUpgrade : {})
  };

  // WorkBuddy 积分采样文件路径（2026-11-08 补登记；此前 config 里没有这一段，
  // 代码里 `cfg.credits?.samplesFile` 恒 undefined，"可覆盖"其实不生效）。
  // 留空 = 用默认路径（维护站 ops/wb-credits/samples.jsonl，见 CREDIT_SAMPLES_FILE）。
  cfg.credits = {
    samplesFile: '',
    ...((file.credits && typeof file.credits === 'object') ? file.credits : {})
  };

  // 出站安全开关（2026-11-08 补登记）。
  // 坑：这一段以前根本没进 loadConfig —— config.json 里写了 security，启动时却读不到，
  // 控制台「拦截通知」只能靠内存里的临时值，重启就回默认。
  cfg.security = {
    interceptNotify: true,      // 拦截时在会话里发一条告知（原有的）
    privateLeakGuard: true,     // 群里复述私聊内容就整条拦下（2026-11-08 接线，见 gates/outguard.js）
    autoBlock: true,            // 群聊被明显辱骂或直言让机器人别说话时自动屏蔽成员
    autoBlockNotifyOwner: true, // 自动屏蔽后私聊通知管理员
    ...((file.security && typeof file.security === 'object') ? file.security : {})
  };

  cfg.jimeng = {
    enabled: true,
    ak: '',
    sk: '',
    endpoint: 'https://jimeng.jianying.com',
    imageModel: 'Seedream 4.6',
    imageRatio: '智能比例',
    characterSubject: '哈基米-默认形象',
    videoModel: '即梦 Seedance 2.5',
    permission: {
      image: 'all',
      video: 'ownerOnly',
      dailyLimitPerUser: 3
    },
    ...((file.jimeng && typeof file.jimeng === 'object') ? file.jimeng : {})
  };
  cfg.flow = {
    enabled: false,
    proxyUrl: 'http://127.0.0.1:7890',
    projectUrl: '',
    characterName: '哈基米',
    model: 'Nano Banana 2.1',
    ratio: '9:16',
    thinking: '高',
    count: 'x1',
    upscale2k: true,
    ...((file.flow && typeof file.flow === 'object') ? file.flow : {})
  };
  cfg.antigravityCli = normalizeAntigravityCliConfig(file.antigravityCli);
  if (cfg.antigravityCli?.workspaceDir && !path.isAbsolute(cfg.antigravityCli.workspaceDir)) {
    const inData = path.resolve(ROOT, cfg.antigravityCli.workspaceDir);
    const inCode = path.resolve(CODE_ROOT, cfg.antigravityCli.workspaceDir);
    if (!fs.existsSync(inData) && fs.existsSync(inCode)) {
      cfg.antigravityCli.workspaceDir = inCode;
    }
  }
  cfg.updater = (file.updater && typeof file.updater === 'object') ? { ...file.updater } : {};
  cfg.genericChannel = normalizeGenericChannelConfig(file.genericChannel);
  cfg.channels = normalizeChannelsConfig(file.channels);
  cfg.sharedMemory = normalizeSharedMemoryConfig(file.sharedMemory);
  cfg.memoryAdapter = normalizeMemoryAdapterConfig(file.memoryAdapter);
  cfg.openaiCompat = normalizeOpenAiCompatConfig(file.openaiCompat);

  return cfg;
}

// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let state = { sessions: {} };
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
  // 与表情库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
}
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) return; // 见 loadState：读失败/损坏时绝不回写，避免把丢失变成永久
  atomicWriteJson(STATE_FILE, state);
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

const HOLD_FILE = path.join(STATE_DIR, '.watchdog-off');
let instanceIdentity = null;
const sendReceiptGuard = createSendReceiptGuard();

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (process.env.TB_IGNORE_HOLD !== '1' && process.env.TQ_IGNORE_HOLD !== '1') {
    const holdRec = readHoldMarker(HOLD_FILE);
    if (holdRec) {
      console.error(`[bridge] 检测到停机并保持标记（${HOLD_FILE}，by=${holdRec.by || 'unknown'}，reason=${holdRec.reason || '-'}），保持停机退出。`);
      process.exit(2);
    }
  }
  const cfgObj = readJsonSafe(path.join(ROOT, 'config.json'), {});
  const port = Number(cfgObj?.consolePort) || 3100;
  instanceIdentity = createInstanceIdentity({ port });
  const res = acquireInstanceLock({
    lockFile: LOCK_FILE,
    identity: instanceIdentity,
    portInUse: consolePortInUse,
  });
  if (res.ok) {
    if (res.reclaimedFrom) {
      console.error(`[bridge] 已安全回收过期写锁（原因=${res.reclaimedFrom}），新实例=${instanceIdentity.instanceId}`);
    }
    return;
  }
  if (res.reason === 'read_error') {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${res.error || '未知错误'}`);
    process.exit(1);
  }
  console.error(`[bridge] 已有实例在运行（原因=${res.reason}，PID ${res.existing?.pid ?? '?'}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  releaseInstanceLock(LOCK_FILE, instanceIdentity);
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const convKey = (kind, id) => `${kind}:${id}`;
let activeOneBotClient = null;
const SEND_TIMEOUT_MS = 15000;
// DSH 控制类调用（停任务/归档会话）的超时。这些 await 以前是裸的：DSH 接受了连接但
// 不返回响应时，HTTP handler 永不返回，控制台与群消息一起失去响应（issue #32）。
// 超时后走各自的 catch 记日志，最坏情况只是「这一次重置没做成」，而不是整体挂死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const ASR_SERVICE_URL = 'http://127.0.0.1:9882';

async function transcribeRecordSegment(seg, options = {}) {
  if (seg._recognizedText !== undefined) {
    return seg._recognizedText;
  }
  const d = seg?.data ?? {};
  const messageId = options.messageId;
  const fileId = d.file || d.file_id;

  // 1. 优先通过 OneBot get_record 获取解码后的 WAV 数据 (SnowLuma 原生支持 SILK 转 WAV)
  if (fileId && activeOneBotClient) {
    try {
      const rec = await activeOneBotClient.raw('get_record', { file: String(fileId), out_format: 'wav' }).catch(() => null);
      const rdata = rec?.data || rec;
      if (rdata?.base64) {
        const asrRes = await fetch(`${ASR_SERVICE_URL}/asr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base64_data: rdata.base64 })
        }).catch(err => ({ ok: false, statusText: err.message }));

        if (asrRes.ok) {
          const result = await asrRes.json().catch(() => null);
          if (result?.ok && result.text) {
            log(`[asr] 本地 Paraformer 识别成功 (OneBot base64): "${result.text}" (${result.duration_ms}ms)`);
            seg._recognizedText = result.text.trim();
            return result.text.trim();
          }
        } else {
          log(`[asr:warn] ASR 服务请求失败 (base64): ${asrRes.status || asrRes.statusText}`);
        }
      } else if (rdata?.file && fs.existsSync(rdata.file)) {
        const asrRes = await fetch(`${ASR_SERVICE_URL}/asr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audio_path: rdata.file })
        }).catch(err => ({ ok: false, statusText: err.message }));

        if (asrRes.ok) {
          const result = await asrRes.json().catch(() => null);
          if (result?.ok && result.text) {
            log(`[asr] 本地 Paraformer 识别成功 (OneBot 文件): "${result.text}" (${result.duration_ms}ms)`);
            seg._recognizedText = result.text.trim();
            return result.text.trim();
          }
        }
      }
    } catch (err) {
      log(`[asr:warn] get_record 流程异常: ${err?.message ?? err}`);
    }
  }

  // 2. 备选方案：尝试 QQ 官方云端转写 (fetch_ptt_text / get_record_text)
  if (messageId && activeOneBotClient) {
    try {
      const pttRes = await activeOneBotClient.raw('fetch_ptt_text', { message_id: Number(messageId) }).catch(() => null)
                  || await activeOneBotClient.raw('get_record_text', { message_id: Number(messageId) }).catch(() => null);
      const text = pttRes?.data?.text || pttRes?.text;
      if (text && typeof text === 'string' && text.trim()) {
        log(`[asr] 命中 QQ 官方语音转写: "${text.trim()}"`);
        seg._recognizedText = text.trim();
        return text.trim();
      }
    } catch (err) {
      log(`[asr:debug] QQ 官方转写不可用: ${err?.message ?? err}`);
    }
  }

  // 3. 备选方案：尝试本地文件路径 (如果存在)
  try {
    const sourcePath = d.path || (d.file && fs.existsSync(d.file) ? d.file : null);
    if (sourcePath && fs.existsSync(sourcePath)) {
      const asrRes = await fetch(`${ASR_SERVICE_URL}/asr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audio_path: sourcePath })
      }).catch(err => ({ ok: false, statusText: err.message }));

      if (asrRes.ok) {
        const result = await asrRes.json().catch(() => null);
        if (result?.ok && result.text) {
          log(`[asr] 本地 Paraformer 识别成功 (本地文件): "${result.text}" (${result.duration_ms}ms)`);
          seg._recognizedText = result.text.trim();
          return result.text.trim();
        }
      }
    }

    // 4. 备选方案：URL 直传 (如果 ASR 支持)
    const sourceUrl = d.url;
    if (sourceUrl) {
      const asrRes = await fetch(`${ASR_SERVICE_URL}/asr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: sourceUrl })
      }).catch(err => ({ ok: false, statusText: err.message }));

      if (asrRes.ok) {
        const result = await asrRes.json().catch(() => null);
        if (result?.ok && result.text) {
          log(`[asr] 本地 Paraformer 识别成功 (URL): "${result.text}" (${result.duration_ms}ms)`);
          seg._recognizedText = result.text.trim();
          return result.text.trim();
        }
      }
    }
  } catch (err) {
    log(`[asr:error] 本地识别兜底异常: ${err?.message ?? err}`);
  }

  log(`[asr:warn] 语音识别未能解析出文本 (file=${fileId}, msgId=${messageId})`);
  seg._recognizedText = null;
  return null;
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true } = options ?? {};
  // 有些 OneBot 实现直接把纯文本消息放在 message 字段里（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        if (d.qq === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成 QQ 号
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      // 市场表情（mface）在部分网关实现里出现：有 summary 就用它，别让模型只看到 "[mface]"。
      case 'mface': out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`); break;
      case 'image': out.push('[图片]'); break;
      case 'record': {
        let recognizedText = null;
        try {
          recognizedText = await transcribeRecordSegment(seg, options);
        } catch (err) {
          log("[asr:error] segmentsToText 转换语音异常: " + (err && err.message ? err.message : err));
        }
        if (recognizedText) {
          out.push(`[语音: "${recognizedText}"]`);
        } else {
          out.push('[语音]');
        }
        break;
      }
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回复段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              replyText = `[引用 ${parts.join('：')}]`;
            }
          } catch {}
        }
        out.push(replyText || '[引用消息]');
        break;
      }
      case 'json': out.push('[卡片消息]'); break;
      // markdown：SnowLuma 1.14.9 的线上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起还会带上 `data.text`。两个形状都读，这样将来升级 SnowLuma 运行时不会退化成
      // 字面量 `[markdown]` 被喂给模型。SDK 的 KnownMessageSegment 联合里没有 markdown，
      // 所以段类型是运行时多出来的 —— 这正是 default 分支原来会命中的情况。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[转发消息 id=${fid}]` : '[转发消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

/**
 * 媒体摘要（QQ 表情的 `summary`）会进入模型上下文、也会被拼进「[表情:…]」这类单行标注。
 * 压掉换行/控制字符并限长：否则一条群消息可以用摘要里的换行伪造出新的提示词段落。
 */
function sanitizeMediaSummary(value, max = 60) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? truncateText(s, max) : '';
}

// 从 OneBot 消息段中提取图片/表情元数据（不下载字节，仅记录定位信息）。
// 供一代自动内联、二代按需工具、控制台/日志使用。
//
// 字段必须尽量保留：SnowLuma 收到的 QQ 表情包（收藏/市场表情）是 **image 段 +
// emoji_id/emoji_package_id/key/url**（实测：sub_type 可能是 0，靠 emoji_id 区分），
// 部分网关实现则用 mface 段。以前只留 file/url/subType/summary，emoji 字段被丢掉，
// 一旦 get_image 取不到（市场表情不在网关缓存里），就再也没有其它可用的兜底地址。
function extractMediaFromSegments(segments) {
  const media = [];
  for (const seg of segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    const emojiFields = {
      emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
      emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
      emojiKey: String(d.key ?? '')
    };
    if (seg.type === 'image') {
      media.push({
        kind: 'image',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        // 线上段落字段是 snake_case 的 `sub_type`（SnowLuma 运行时源码里就这么发）；
        // 而 SDK 的类型描述的是**内部元素**、拼作 `subType`。两个都读，别只认一个
        // —— 只读 camelCase 的话这里会永远是空串，而且不会有任何报错。
        subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'mface') {
      // 市场表情（mface）：没有 image 段可用，emoji_id/url 是唯一来源。
      media.push({
        kind: 'sticker',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        subType: '1',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'face') {
      media.push({
        kind: 'face',
        faceId: String(d.id ?? ''),
        url: String(d.url ?? ''),
        summary: sanitizeMediaSummary(d.summary)
      });
    } else if (seg.type === 'video') {
      media.push({
        kind: 'video',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        path: String(d.path ?? ''),
        summary: sanitizeMediaSummary(d.summary)
      });
    }
  }
  return media;
}

function allowed(kind, id, cfg) {
  // OneBot 事件里的 id 可能是数字也可能是字符串（int64 序列化差异），统一转字符串比较。
  // 配置字段兼容单数（group/private）与复数（groups/privates）两种写法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  // 彻底屏蔽的群：与普通 deny 的区别见 config.json 的 _note_blockedGroups 说明。
  // 这里在入口就挡掉，保证它连"未授权被忽略"的日志都不再刷。
  if (kind === 'group' && isGroupBlocked(s, cfg)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

/**
 * 该群是否被「彻底屏蔽」。
 *
 * 与普通 deny.groups 的区别（这是本次新增的概念，别混用）：
 *   · deny.groups  —— 只是不给她在这个群里说话的机会（消息照收、状态照记）；
 *   · blockedGroups —— 当她完全不知道有这个群存在。消息直接丢弃、
 *     不写社交状态、不进记忆、检索时永不召回、渲染时永不出现。
 *
 * 用户诉求原文：「彻底让她无视那个群的信息」。用 deny 满足不了，
 * 因为历史记忆和会话状态还留着 —— 私聊检索时会把这个群的内容召回出来。
 */
function isGroupBlocked(id, cfg) {
  const list = Array.isArray(cfg?.blockedGroups) ? cfg.blockedGroups : [];
  if (!list.length) return false;
  return list.map(String).includes(String(id));
}

// 成员级黑名单：判断「这条消息的发送者」是否被单独屏蔽。
// 只在群聊里真正有意义——私聊的对方 QQ 已经被 deny.private 拦在 allowed() 那一层。
// 管理员永远放行（配置写错不至于把 owner 自己静音）。
function isMemberDenied(kind, userId, cfg) {
  if (kind !== 'group') return false;
  const s = String(userId ?? '');
  if (!/^\d+$/.test(s)) return false;
  if (cfg.ownerQQ && s === String(cfg.ownerQQ)) return false;
  const altQQs = Array.isArray(cfg.ownerAltQQs) ? cfg.ownerAltQQs.map(String) : [];
  if (altQQs.includes(s)) return false;
  const list = cfg.deny?.members ?? [];
  return list.map(String).includes(s);
}

// 二代会话 key 规范化：只接受 group:正整数 / private:正整数，并去掉前导零，避免同一会话出现多个别名。
function canonicalV2Key(key) {
  const raw = String(key ?? '').trim();
  const m = /^(group|private):(\d+)$/.exec(raw);
  if (m) {
    const id = Number(m[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return `${m[1]}:${id}`;
  }
  // 游戏等合成会话 key（game:<name>）：不是 QQ 实体，仅供内部自主回合使用
  //（游戏心跳直接调 sendWakePromptV2，不走 HTTP 唤醒端点的白名单校验）
  const g = /^game:([a-z][a-z0-9_-]{0,31})$/.exec(raw);
  if (g) return `game:${g[1]}`;
  return null;
}

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;

/** 将 config 中可访问的 ffmpeg 所在目录注入进程 PATH / FFMPEG_PATH，确保跨账户及裸调子进程可用。 */
function ensureFfmpegInEnv(cfg) {
  const fp = String(cfg?.socialV2?.voice?.ffmpegPath || process.env.FFMPEG_PATH || '').trim();
  if (!fp) return;
  try {
    if (!fs.statSync(fp).isFile()) return;
  } catch {
    return;
  }
  if (!process.env.FFMPEG_PATH) process.env.FFMPEG_PATH = fp;
  const dir = path.dirname(fp);
  const sep = process.platform === 'win32' ? ';' : ':';
  const cur = String(process.env.PATH || '');
  const parts = cur.split(sep).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === dir.toLowerCase())) {
    process.env.PATH = cur ? `${dir}${sep}${cur}` : dir;
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  const silenceJudge = createSilenceJudge(cfg.silenceJudge);
  const trafficGuard = createLlmTrafficGuard({ getConfig: () => cfg.trafficGuard, log });
  const botPermissions = createBotPermissionsManager({ stateDir: STATE_DIR, atomicWriteJson });
  const sharedMemory = createSharedMemoryStore({
    filePath: path.join(STATE_DIR, 'shared-memory.json'),
    getConfig: () => cfg.sharedMemory,
  });
  let activeConsoleToken = '';
  const openAiCompat = createOpenAiCompatRunner({
    cfg,
    stateDir: STATE_DIR,
    getConsolePort: () => Number(cfg.consolePort) || 3100,
    getConsoleToken: () => activeConsoleToken,
    getAgentToken: (k) => getSocialV2State(k)?.agentToken || '',
    log,
  });
  ensureFfmpegInEnv(cfg);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  acquireLock();
  hardenStateDirAcl();
  loadState();

  // 运行期工程可观测与守卫中枢（A8 + B6：注入账单 / 工具健康 / HTTP 423 隐私锁 / 优雅排空）
  const runtimeOps = {
    injectBill: createInjectBillTracker(),
    toolHealth: createToolHealthTracker({ dataDir: path.join(ROOT, 'data'), log }),
    privacyLock: createPrivacyLock(),
    drainController: createDrainController({ log }),
  };

  // ── 心智动力学与双轨记忆中枢 (Soul & Mind Fusion) ──────────────────────
  const mind = new MindOrchestrator({
    dataDir: path.join(ROOT, 'data'),
    ownerQQ: String(cfg.ownerQQ || ''),
    // 具身心境 Tag / 负面好感直通（2026-11-10）
    moodTagMax: cfg.mind?.moodTagMax,
    moodTagTtlMs: cfg.mind?.moodTagTtlMs,
    favorNegativeEnabled: cfg.mind?.favorNegativeEnabled !== false,
    cultureEnabled: cfg.memoryUpgrade?.cultureEnabled !== false,
    log
  });
  // 将心智总指挥单一种源注入适配器，统一底层动力学
  initMind(ROOT, mind);

  // ── 小鲸鱼的房间（状态映射器 + 位置状态）────────────────────────────────
  const roomService = new RoomService({
    root: ROOT,
    comfyEndpoint: cfg.localDraw?.endpoint,
    log,
    mind,
    ownerQQ: cfg.ownerQQ
  });
  // 2026-11-06 停用状态图自动巡检。
  // 房间早就改成**桌宠动画**了（控制台用 /room/master.png 当背景 + <video> 播
  // /room/anims/*.webm 的走路/待机/点击片段，位置走 /api/room/position），
  // 根本不读 current.png。这条 30 分钟的自动巡检是旧方案的残留：每半小时白跑一次
  // ComfyUI 出图、占显存，失败时还每 5 分钟往日志里刷一行报错，看着像出了故障。
  // 生成能力保留（/api/room/refresh 手动可调），只是不再自动跑。
  // setInterval(() => { roomService.autoTick().catch(() => {}); }, 30 * 60 * 1000).unref?.();
  // setTimeout(() => { roomService.autoTick().catch(() => {}); }, 20 * 1000).unref?.();

  // ── 宝可梦游戏心跳（三期）：哈基米自己开/收游戏时段，到点以 gameTick 唤醒她推进 ──
  // sendWakePromptV2 是 main() 里的函数声明（已提升），这里引用安全；她睡觉时心跳自动顺延。
  try {
    startPokemonHeartbeat({
      cfg,
      log,
      sendWakePromptV2,
      getSleepState: () => mind.life.getSleepState(),
      // 收工小结进双轨记忆：key='*' 共享 + privateOnly:false，群聊/私聊召回都能看到她的游戏经历
      rememberSession: (text) => hybridMemory.addMemories([{
        key: '*', kind: 'event', text, importance: 4, source: 'game', privateOnly: false,
      }]),
      // 卡死时主动私聊主人——他不会一直盯着她玩，机器必须自己喊人
      notifyOwner: (text) => sendToQQ(`private:${cfg.ownerQQ}`, text),
    });
  } catch (e) {
    log(`[games] 心跳启动失败（不影响聊天）: ${e?.message ?? e}`);
  }

  const hybridMemory = new HybridMemory({
    dataDir: path.join(ROOT, 'data'),
    sqlitePath: path.join(STATE_DIR, 'memory.db'),
    ollamaHost: cfg.mind?.ollamaHost,
    embedModel: cfg.mind?.embedModel,
    vectorTimeoutMs: cfg.mind?.vectorTimeoutMs,
    // 向量开关必须从配置读回：控制台切过之后 bridge 会保存 cfg.mind.vectorEnabled，
    // 原来构造时没传，重启又变回默认开启 —— 用户在控制台关掉等于白关。
    vectorEnabled: cfg.mind?.vectorEnabled !== false,
    // 私聊/群聊记忆互通（默认开）。关掉就回到「各聊各的」。
    crossSession: cfg.mind?.crossSessionMemory !== false,
    // 彻底屏蔽的群：这些群的记忆永不召回（连私聊都不许提起）
    excludeGroups: Array.isArray(cfg.blockedGroups) ? cfg.blockedGroups : [],
    // 写入前向量去重（2026-11-10）：cosine 阈值 + 字面 bigram 双闸
    writeDedupe: cfg.memoryUpgrade?.writeDedupe !== false,
    writeDedupeScore: cfg.memoryUpgrade?.writeDedupeScore,
    autoLinkEdges: cfg.memoryUpgrade?.autoLinkEdgesEnabled !== false,
    edgeHintsEnabled: cfg.memoryUpgrade?.edgeHintsEnabled !== false,
    recentPoolEnabled: cfg.memoryUpgrade?.recentPoolSlot !== false,
    chronologicalOrder: cfg.memoryUpgrade?.chronologicalOrder !== false,
    foldSupersededEnabled: cfg.memoryUpgrade?.foldSupersededEnabled !== false,
    linkSupersedes: cfg.memoryUpgrade?.foldSupersededEnabled !== false,
    quoteExpandTopK: cfg.memoryUpgrade?.quoteExpandTopK,
    quoteExpandMaxChars: cfg.memoryUpgrade?.quoteExpandMaxChars,
    persistFoldLog: true,
    foldLogFile: path.join(ROOT, 'data', 'memory-fold-log.jsonl'),
    persistInjectionDay: true,
    injectionDayFile: path.join(STATE_DIR, 'injection-day.json'),
    log
  });

  const memoryAdapter = createMemoryAdapter({
    builtin: hybridMemory,
    getConfig: () => cfg.memoryAdapter,
    log,
  });

  // 知识库资料夹（2026-11-10，默认关）：把 data/knowledge 下的 md/txt 切块写进现有记忆库。
  // 不新建检索通道，只作为 `source: 'kb'` 的普通条目参与三路召回。
  let knowledgeFolderSync = null;
  try {
    if (cfg.mind?.knowledgeFolder?.enabled === true) {
      knowledgeFolderSync = startKnowledgeFolderSync({
        root: path.resolve(ROOT, cfg.mind.knowledgeFolder.dir || path.join('data', 'knowledge')),
        store: hybridMemory,
        stateFile: path.join(STATE_DIR, 'knowledge-folder.json'),
        intervalMin: cfg.mind.knowledgeFolder.intervalMin,
        maxChunkChars: cfg.mind.knowledgeFolder.maxChunkChars,
        importance: cfg.mind.knowledgeFolder.importance,
        maxAddPerRun: cfg.mind.knowledgeFolder.maxAddPerRun,
        // 默认按私密处理：资料夹内容不进群聊召回（2026-11-10）。
        privateOnly: cfg.mind.knowledgeFolder.privateOnly !== false,
        maxChunksPerFile: cfg.mind.knowledgeFolder.maxChunksPerFile,
        log
      });
    }
  } catch (e) {
    log(`[knowledge] 资料夹同步启动失败: ${e?.message ?? e}`);
  }

  let fileBridge = null;
  if (cfg.mind?.bridgeFileEnabled !== false) {
    try {
      fileBridge = createFileBridge({
        bridgeDir: path.join(ROOT, 'moonbox_bridge'),
        mindOrchestrator: mind,
        log
      });
    } catch (e) {
      log(`[MoonBox] 文件通信桥接初始化异常: ${e?.message ?? e}`);
    }
  }

  async function attachMindAndMemoryContext(targetKey, userId, rawPrompt, queryText = '') {
    let extra = '';
    try {
      const mindContext = mind.buildContext(targetKey, String(userId || ''));
      if (mindContext) {
        extra += `\n\n【当前心境与状态】\n${mindContext}`;
      }
    } catch (e) {
      log(`[Mind] 心智构建异常: ${e?.message ?? e}`);
    }

    try {
      const mem = await memoryAdapter.retrieve({
        chatKey: targetKey,
        userId: String(userId || ''),
        query: queryText,
        maxChars: 1000
      });
      if (mem?.promptText) {
        extra += `\n\n${mem.promptText}`;
      }
    } catch (e) {
      log(`[Memory] 双轨记忆检索异常: ${e?.message ?? e}`);
    }

    return rawPrompt + extra;
  }

  // ── Gemini 视觉增强（双脑协同客户端） ─────────────────────────────────────
  const botPeerTracker = new BotPeerTracker();
  // 生图在途任务表（会话级）：Anima 生图 80~260 秒远超 agent 工具超时，
  // 立即回执 + 在途守卫，防止哈基米误判超时后重复调用排队出重复图。
  const drawJobs = new Map();
  if (cfg.botPeers?.enabled !== false && cfg.botPeers?.botUins?.length) {
    log(`🤖 同伴机器人对垒限制已就绪：已监听 [${cfg.botPeers.botUins.join(', ')}]，动态轮数范围: ${cfg.botPeers.turnRange?.[0] ?? 1}~${cfg.botPeers.turnRange?.[1] ?? 5} 轮 (方案二真人重置)`);
  }
  const jimengService = new JimengService({ ...(cfg.jimeng ?? {}), fallbackApiKey: cfg.gemini?.apiKey });
  const localDrawService = new LocalDrawService(cfg.localDraw ?? {});
  const flowService = new FlowService(cfg.flow ?? {});
  if (flowService.enabled) {
    log(`🎨 Google Flow 旗舰生图引擎已就绪：模型 [${flowService.model}] · 比例 [${flowService.ratio}] · 思考 [${flowService.thinking}] · 角色 [${flowService.characterName}] · ${flowService.upscale2k ? '自动2K重塑' : '1K原图'}`);
  }
  if (localDrawService.enabled) {
    log(`🎨 本地离线生图引擎已就绪：日常默认 [Anima Aesthetic v1.1 + 三层LoRA]，合照走 Anima 单遍双 LoRA 线，SDXL 线留任垫图/Q版 (ComfyUI · Port 9883 · RTX 5080)`);
  }
  if (jimengService.enabled) {
    log(`🎨 即梦 AI 生成工坊已就绪：默认生图 [${jimengService.imageModel}]，默认生视频 [${jimengService.videoModel}]`);
  }
  const geminiClient = new GeminiVisionClient(cfg.gemini ?? {});
  flowService.geminiClient = geminiClient;
  // 全局文本发送限流（2026-11-10）：按会话 + 全局双桶，超限最多等 12 秒。
  const sendLimiter = createSendLimiter({
    ...(cfg.sendLimit ?? {}),
    exemptKeys: cfg.sendLimit?.exemptPrivateOwner && cfg.ownerQQ ? [`private:${cfg.ownerQQ}`] : [],
    log
  });
  // 全 Anima（v5.15.1）：垫图不再依赖 SDXL IP-Adapter，由视觉模型转外貌描述并入提示词
  localDrawService.geminiClient = geminiClient;
  if (geminiClient.enabled && geminiClient.apiKey) {
    const wb = cfg.gemini?.workbuddyFallback ?? {};
    const wbNote = wb.enabled === false ? '国内版兜底已关' : `智谱挂了走 WorkBuddy 国内版 ${wb.model || 'deepseek-v4.1-flash'}`;
    log(`✨ 视觉增强已就绪：${geminiClient.provider} (${cfg.gemini.model}) → 回落 glm-4v-flash → ${wbNote}`);
  }

  setTtsLogger(log); // 说话引擎按需冷启动时把进度写进桥接日志

  const modLive = {
    get coreSlot() { return coreSlot; }, set coreSlot(v) { coreSlot = v; },
    get state() { return state; }, set state(v) { state = v; },
    get currentMode() { return currentMode; }, set currentMode(v) { currentMode = v; },
    get dshReady() { return dshReady; }, set dshReady(v) { dshReady = v; },
    get dshPresetIds() { return dshPresetIds; }, set dshPresetIds(v) { dshPresetIds = v; },
    get slangLearnerSessionId() { return slangLearnerSessionId; }, set slangLearnerSessionId(v) { slangLearnerSessionId = v; },
    get workerSessionId() { return workerSessionId; }, set workerSessionId(v) { workerSessionId = v; },
    get sendChain() { return sendChain; }, set sendChain(v) { sendChain = v; },
  };
  const modHooks = {
    get api() { return api; },
    get bot() { return bot; },
    get socialV2() { return socialV2; },
    get messageMediaStore() { return messageMediaStore; },
    get learnerSessions() { return learnerSessions; },
    get learnerCollectors() { return learnerCollectors; },
    get learnerWaiters() { return learnerWaiters; },
    get reverse() { return reverse; },
    getSocialV2State: (...args) => getSocialV2State(...args),
    saveSocialV2State: (...args) => saveSocialV2State(...args),
    onebotSend: (...args) => onebotSend(...args),
    shouldAuditKey: (...args) => shouldAuditKey(...args),
    captureSendGuard: (...args) => captureSendGuard(...args),
    randInt: (...args) => randInt(...args),
    readWorkerRecord: (...args) => readWorkerRecord(...args),
    writeWorkerRecord: (...args) => writeWorkerRecord(...args),
    runWorkerPrompt: (...args) => runWorkerPrompt(...args),
    rotateWorkerSessionIfNeeded: (...args) => rotateWorkerSessionIfNeeded(...args),
    ensureSlangLearnerSession: (...args) => ensureSlangLearnerSession(...args),
    invalidateSlangLearnerSession: (...args) => invalidateSlangLearnerSession(...args),
    recordSessionUsage: (...args) => recordSessionUsage(...args),
    retireSession: (...args) => retireSession(...args),
    isConversationBusyV2: (...args) => isConversationBusyV2(...args),
  };

  const {
    MAX_MEDIA_BYTES,
    MAX_MEDIA_STORE_PER_KEY,
    mimeFromBuffer,
    mimeFromUrl,
    toModelMedia,
    acceptImageBuffer,
    fetchOneBotImage,
    fetchFaceMedia,
    fetchOneBotVideo,
    resolveMediaList,
    fetchMediaData,
    mediaHintFor,
    findMessageMedia,
    resolveRefImageFromMessage,
  } = createMediaFetcher({ cfg, mind, geminiClient, STATE_DIR, appendActivity, log, live: modLive, hooks: modHooks });

  const voiceOps = createVoiceStickerOps({
    cfg, ROOT, STATE_DIR, STICKER_FILE, KNOWN_AGENT_TOKENS, appendActivity, log, sleep,
    botPeerTracker, geminiClient, MAX_MEDIA_BYTES, fetchOneBotImage, fetchFaceMedia,
    live: modLive, hooks: modHooks
  });
  const {
    SING_DAEMON_PORT,
    SING_DAEMON_PYTHON,
    isSingDaemonAlive,
    probeSingDaemonIdentity,
    startSingDaemon,
    stopSingDaemon,
    stopTtsDaemon,
    ensureSingDaemonReady,
    stickerEnabled,
    searchStickerVectors,
    saveStickerStoreSafe,
    flushStickerStoreSave,
    onebotHttpAction,
    syncStickerLibrary,
    syncWhaleMemesSafe,
    getStickerImageData,
    voiceCfg,
    voiceLibrary,
    resolveVoicePathForV2,
    resolveVoicePathForOperator,
    voiceBudgetCheck,
    voiceBudgetCommit,
    sendVoiceV2,
    recordVoiceSentV2,
    verifyVoiceMessageSent,
    sendVoiceForV2,
    sendStickerV2,
    getRecentStickerIds,
    applyStickerNoteV2,
    setStickerRemarkV2,
    matchStickerByEmotion,
    collectStickerV2,
    maybeAutoCollectStickerV2,
  } = voiceOps;

  const {
    rotationState,
    rotationCfg,
    rotationThresholdFor,
    rotateSessionWithSummary,
    rotateAgyWithSummary,
    rotationThresholdWarned,
    learnerRotationCfg,
    rotateLearnerSessionIfNeeded,
    noteSessionContext,
    startRotationWatch,
    startDiaryWatch,
    memoryStore,
    DSH_SESSIONS_DIR,
    transcriptRecallBlock,
    startMemoryDailyWatch,
    triggerMemoryBackfill,
    backfillMemoryFromArchives,
    memoryRecallBlock,
    hasRotationSummary,
    withRotationSummary,
    consumeRotationSummary,
  } = createRotationMemoryOps({
    cfg, ROOT, STATE_DIR, SLANG_SESSION_FILE, MEMORY_DAILY_FILE, ACTIVITY_LOG,
    readJsonSafe, atomicWriteJson, appendActivity, log, hybridMemory, geminiClient,
    live: modLive, hooks: modHooks
  });
  const vramIdle = createVramIdle({
    log,
    stateFile: path.join(STATE_DIR, 'vram-sleep.json'),    getConfig: () => cfg.vramIdle || {},
    getLastUsed: () => ({ tts: ttsLastUsedAt(), sing: voiceOps.singLastUsedAt }),
    targets: [
      { id: 'tts', label: '说话引擎(9880)', port: 9880, minutesKey: 'ttsMinutes', stop: stopTtsDaemon },
      { id: 'sing', label: '唱歌引擎(9881)', port: voiceOps.SING_DAEMON_PORT, minutesKey: 'singMinutes', stop: voiceOps.stopSingDaemon }
    ]
  });
  vramIdle.start();
  if (cfg.vramIdle?.enabled !== false) {
    const minutesLabel = (n) => (Number(n) > 0 ? `${n} 分钟` : '常驻');
    log(`[显存] 空闲挂起已启用：说话 ${minutesLabel(cfg.vramIdle?.ttsMinutes ?? 0)}、唱歌 ${minutesLabel(cfg.vramIdle?.singMinutes ?? 10)}（0 表示不关）`);
  }

  // ── 学习会话共用设施（风格档案学习用；黑话子系统已于 2026-11-09 拆除） ──
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）
  const learnerSessions = new Set();    // sessionId -> 学习会话（不映射 QQ，不发送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  let slangLearnerSessionId = null;     // 学习会话（历史名：曾服务黑话学习，现为风格学习复用）
  let slangTaskChain = Promise.resolve();
  // 常驻工作会话：承接原本交给 Gemini 的纯文字任务。
  // 为什么复用一条长会话而不是每次新建：新建一条要重新吃下整套系统提示与工具定义
  // （实测约 5 万字），任务本身往往只有 3000 字——不常驻的话 94% 的成本花在「开机」上。
  // 复用后那部分走缓存，单次只剩任务的增量。
  let workerSessionId = null;
  let workerTaskChain = Promise.resolve();
  let workerSessionBusy = false;

  // ── 群友说话风格档案（B 语气/口头禅 + C 关系氛围）───────────────────────
  // 独立窗口/存储/注入。档案自动生效；只读降级与原黑话库同一套路。
  let styleProfiles = [];
  let styleStoreWritable = true;
  try {
    styleProfiles = loadStyleProfiles(STYLE_PROFILES_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    styleStoreWritable = false;
    log(`⚠️ 风格档案库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const styleWindows = new Map();           // key -> [{sender,text,time}]
  const styleExtractionCooldowns = new Map(); // key -> timestamp


  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  // ── 常驻工作会话（纯文字后台任务） ─────────────────────────────────────
  //
  // 用途：承接原本交给 Gemini 的纯文字任务 —— 记忆提炼、摘要加厚、网页速读。
  // 这些任务的共同点：只处理文字、单次素材 3000 字左右、但调用频繁。
  //
  // 为什么单独一条会话、并且常驻：
  //   ① 单独：和学习会话节奏不同。学习会话每轮自带全部素材、可以随时重建；
  //      记忆任务的进度要跨轮累积，混用会把「换学习会话」变成「清记忆进度」。
  //   ② 常驻：DSH 每建一条新会话都要重新吃下系统提示 + 全部 MCP 工具定义（约 5 万字），
  //      而任务本身只有 3000 字。不复用的话 94% 花在「开机」上。
  //
  // 重建规则：上下文超过 workerThresholdInputTokens 就归档旧的、下次按需新建。
  // 「归档」不是删除 —— 走 api.workspace.archiveSession，历史记录仍可在 DSH 里翻到。

  function workerRotationCfg() {
    const raw = cfg.sessionRotation ?? {};
    return {
      enabled: rotationCfg().enabled && raw.rotateWorkerSession !== false,
      thresholdInputTokens: Math.max(30000, Math.min(900000, Number(raw.workerThresholdInputTokens) || 80000))
    };
  }

  function readWorkerRecord() {
    return readJsonSafe(WORKER_SESSION_FILE, null);
  }

  function writeWorkerRecord(sessionId, preset, lastInput) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      atomicWriteJson(WORKER_SESSION_FILE, {
        sessionId,
        preset,
        lastInput: Number(lastInput) || 0
      });
    } catch (error) {
      log(`⚠️ [worker] 写工作会话记录失败：${error?.message ?? error}`);
    }
  }

  /** 丢弃当前工作会话：只解引用 + 归档，不删任何历史。 */
  async function invalidateWorkerSession(reason = '') {
    const oldId = workerSessionId;
    workerSessionId = null;
    workerSessionBusy = false;
    try { fs.unlinkSync(WORKER_SESSION_FILE); } catch {}
    if (!oldId) return;
    log(`[worker] 丢弃工作会话（${reason || '手动'}）：${oldId}`);
    try {
      await withTimeout(api.stopSessionWork(oldId), DSH_CONTROL_TIMEOUT_MS, 'worker stopSessionWork');
    } catch (error) {
      log(`⚠️ [worker] 停止旧工作会话失败：${error?.message ?? error}`);
    }
    try {
      await withTimeout(api.workspace.archiveSession({ sessionId: oldId }), DSH_CONTROL_TIMEOUT_MS, 'worker archiveSession');
    } catch (error) {
      log(`⚠️ [worker] 归档旧工作会话失败：${error?.message ?? error}`);
    }
  }

  async function ensureWorkerSession() {
    const preset = resolvePresetName(cfg.memoryWorkerAgentPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('工作会话缺少已验证的安全 preset，拒绝创建或复用');
    if (workerSessionId) return workerSessionId;

    const saved = readWorkerRecord();
    // 记录里的 preset 与当前不符 → 权限无法证明，必须重建。
    if (saved && saved.preset !== preset) {
      try { fs.unlinkSync(WORKER_SESSION_FILE); } catch {}
    } else if (saved?.sessionId) {
      // 重启后恢复前先校验上下文规模：隔夜缓存必然失效，复用一条已经很大的会话
      // 会把整段上下文按未命中重传（参照学习会话 504k 那次单笔 ¥1.01 的教训）。
      const savedInput = Number(saved?.lastInput) || 0;
      const th = workerRotationCfg().thresholdInputTokens;
      if (savedInput >= th) {
        log(`[worker] 记录上下文 ${Math.round(savedInput / 1000)}k ≥ 阈值 ${Math.round(th / 1000)}k，重启后不复用（改为重建）`);
        try { fs.unlinkSync(WORKER_SESSION_FILE); } catch {}
      } else {
        workerSessionId = String(saved.sessionId);
        learnerSessions.add(workerSessionId);
        api.events.follow(workerSessionId);
        await ensureChatModel(workerSessionId);
        log(`[worker] 已恢复工作会话：${workerSessionId}（记录上下文 ${Math.round(savedInput / 1000)}k）`);
        return workerSessionId;
      }
    }

    const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'worker workspace.create');
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'worker session.create');
    workerSessionId = value.sessionId;
    try { await api.sessions.rename({ sessionId: workerSessionId, title: '文字工作台' }); } catch {}
    learnerSessions.add(workerSessionId);
    api.events.follow(workerSessionId);
    await ensureChatModel(workerSessionId);
    writeWorkerRecord(workerSessionId, preset, 0);
    log(`[worker] 工作会话已创建：${workerSessionId}`);
    return workerSessionId;
  }

  /**
   * DSH 事件流重连时 turn/end 可能丢，模型其实已经答完、会话文件里有输出。
   * 超时/失败后从会话文件兜底取最后一条 assistant 消息，避免整段提炼白丢。
   */
  function recoverWorkerOutput(sessionId, sinceMs = 0, promptText = '') {
    try {
      if (!sessionId) return '';
      const file = path.join(DSH_SESSIONS_DIR, sessionId, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) return '';
      const messages = extractConversationFromSessionFile(file);
      const compactPrompt = String(promptText).replace(/\s+/g, ' ').trim();
      let userIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role !== 'user') continue;
        const t = Number(m.time) || 0;
        if (t && t < sinceMs - 5000) continue;
        const text = String(m.text || '').replace(/\s+/g, ' ').trim();
        // 所有提炼 prompt 的前 80 字相同（都是“你是这个聊天机器人「哈基米」…”），
        // 不能用开头匹配；用会话文件里被截到 2000 字的 user 消息尾部做指纹。
        const userTail = text.slice(-120);
        if (userTail && compactPrompt && !compactPrompt.includes(userTail)) continue;
        userIdx = i;
        break;
      }
      if (userIdx === -1) return '';
      for (let i = userIdx + 1; i < messages.length; i++) {
        if (messages[i].role !== 'assistant') continue;
        const text = String(messages[i].text || '').trim();
        if (text) return text;
      }
    } catch (error) {
      log(`⚠️ [worker] 读会话文件失败：${error?.message ?? error}`);
    }
    return '';
  }

  /** 轮询会话文件，5 秒一次；事件流丢 turn/end 时不用等满 240s。 */
  function pollWorkerOutput(sessionId, sinceMs, promptText, { intervalMs = 5000, timeoutMs = 240000 } = {}) {
    let stopped = false;
    let timer = null;
    const startedAt = Date.now();
    const promise = new Promise((resolve) => {
      const finish = (text) => {
        if (stopped) return;
        stopped = true;
        if (timer) clearTimeout(timer);
        resolve(String(text || ''));
      };
      const tick = () => {
        if (stopped) return;
        const text = recoverWorkerOutput(sessionId, sinceMs, promptText);
        if (text) {
          log(`[worker] 轮询到输出 ${text.length} 字符（${Date.now() - startedAt}ms）`);
          finish(text);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) { finish(''); return; }
        timer = setTimeout(tick, intervalMs);
        timer.unref?.();
      };
      tick();
    });
    return { promise, stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
  }

  /**
   * 在工作会话里跑一段 prompt，返回模型输出的纯文本。
   * 串行执行（workerTaskChain）—— 同一个会话不能并发跑两个 turn。
   * 失败返回 null，调用方按「这次没拿到」处理，不抛错（这些任务都是增强，不该阻断主链路）。
   */
  function runWorkerPrompt(promptText, { timeoutMs = 120000, label = 'worker' } = {}) {
    const job = workerTaskChain.then(async () => {
      if (!isDsh || cfg.antigravityCli?.enabled === true) {
        try {
          workerSessionBusy = true;
          return await antigravityCli.promptWorker(promptText, { timeoutMs, label });
        } catch (error) {
          log(`⚠️ [${label}] Antigravity 后台工作回合异常：${error?.message ?? error}`);
          return null;
        } finally {
          workerSessionBusy = false;
        }
      }
      let sessionId;
      let promptSentAt = 0;
      try {
        sessionId = await ensureWorkerSession();
      } catch (error) {
        if (cfg.openaiCompat?.enabled && cfg.openaiCompat?.apiKey) {
          try {
            const res = await openAiCompat.runTurn({
              key: `worker:${label}`,
              promptText: String(promptText),
              timeoutOverrideMs: timeoutMs,
            });
            const reply = res?.text ?? res?.response;
            if (res?.ok && reply) return String(reply);
          } catch (fallbackErr) {
            log(`⚠️ [${label}] OpenAI-Compat 兜底工作回合异常：${fallbackErr?.message ?? fallbackErr}`);
          }
        }
        log(`⚠️ [${label}] 工作会话创建失败：${error?.message ?? error}`);
        return null;
      }
      try {
        workerSessionBusy = true;
        const pendingOutput = waitLearnerTurn(sessionId, timeoutMs);
        pendingOutput.catch(() => {});
        promptSentAt = Date.now();
        const accepted = await api.sessions.prompt({
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: String(promptText) }]
        });
        if (!accepted?.result?.ok) {
          const errCode = accepted?.result?.error?.code ?? 'unknown';
          const errMsg = accepted?.result?.error?.message ?? '';
          log(`⚠️ [${label}] 工作会话拒绝任务：${errCode}: ${errMsg}`);
          return null;
        }
        const poll = pollWorkerOutput(sessionId, promptSentAt, promptText, { intervalMs: 5000, timeoutMs });
        const output = await Promise.race([
          pendingOutput.catch(() => ''),
          poll.promise
        ]);
        poll.stop();
        return String(output ?? '');
      } catch (error) {
        log(`⚠️ [${label}] 工作会话执行失败：${error?.message ?? error}`);
        const recovered = recoverWorkerOutput(sessionId, promptSentAt, promptText);
        if (recovered) {
          log(`[${label}] 从会话文件恢复输出 ${recovered.length} 字符（事件流丢 turn/end）`);
          return recovered;
        }
        return null;
      } finally {
        workerSessionBusy = false;
      }
    });
    workerTaskChain = job.catch(() => null);
    return job;
  }

  let stickerTaggerSessionId = null;
  let stickerTaggerTargetSig = '';
  let stickerTaggerTurns = 0;
  let stickerTaggerChain = Promise.resolve();

  function resolveStickerRetagTarget(overrideSpec = '') {
    const raw = String(overrideSpec !== undefined && overrideSpec !== null && overrideSpec !== ''
      ? overrideSpec
      : (cfg.socialV2?.sticker?.retagModel || '')).trim();
    if (!raw || raw === 'auto') {
      if (cfg.antigravityCli?.enabled === true && antigravityCli?.getSummary?.()?.ready) {
        const m = String(cfg.antigravityCli?.model || 'gemini-4-hydrogen-low').trim();
        return { route: 'agy', spec: `agy:${m}`, model: m, provider: 'antigravity-cli', label: `跟随聊天 (AGY · ${m})`, shortLabel: '跟随聊天', isDefault: true };
      }
      const oaiReady = Boolean(cfg.openaiCompat?.enabled && openAiCompat?.getSummary?.()?.config?.hasApiKey);
      if (dshReady || (!oaiReady && cfg.dsh?.provider && cfg.dsh?.model)) {
        const p = String(cfg.dsh?.provider || defaultDshProvider).trim();
        const m = String(cfg.dsh?.model || defaultDshModel).trim();
        return { route: 'dsh', spec: `dsh:${p}/${m}`, provider: p, model: m, label: `跟随聊天 (${p} / ${m})`, shortLabel: '跟随聊天', isDefault: true };
      }
      if (oaiReady) {
        const m = String(cfg.openaiCompat?.model || 'deepseek-chat').trim();
        return { route: 'oai', spec: `oai:${m}`, model: m, provider: 'openai-compat', label: `跟随聊天 (通用API · ${m})`, shortLabel: '跟随聊天', isDefault: true };
      }
      if (geminiClient?.enabled) {
        const m = String(cfg.gemini?.model || 'vision').trim();
        return { route: 'gemini', spec: `gemini:${m}`, model: m, provider: cfg.gemini?.provider || 'vision', label: `跟随聊天 (视觉增强 · ${m})`, shortLabel: '跟随聊天', isDefault: true };
      }
      return { route: 'none', spec: '', model: '', provider: '', label: '未检测到可用视觉或对话模型', shortLabel: '未就绪', isDefault: true };
    }
    if (raw.startsWith('agy:')) {
      const m = raw.slice(4).trim() || String(cfg.antigravityCli?.model || 'gemini-4-hydrogen-low').trim();
      return { route: 'agy', spec: `agy:${m}`, model: m, provider: 'antigravity-cli', label: `Antigravity CLI · ${m}`, shortLabel: m, isDefault: false };
    }
    if (raw.startsWith('dsh:')) {
      const rest = raw.slice(4).trim();
      const idx = rest.indexOf('/');
      const p = idx > 0 ? rest.slice(0, idx).trim() : String(cfg.dsh?.provider || defaultDshProvider).trim();
      const m = idx > 0 ? rest.slice(idx + 1).trim() : (rest || String(cfg.dsh?.model || defaultDshModel).trim());
      return { route: 'dsh', spec: `dsh:${p}/${m}`, provider: p, model: m, label: `${p} / ${m}`, shortLabel: m, isDefault: false };
    }
    if (raw.startsWith('oai:')) {
      const m = raw.slice(4).trim() || String(cfg.openaiCompat?.model || 'deepseek-chat').trim();
      return { route: 'oai', spec: `oai:${m}`, model: m, provider: 'openai-compat', label: `通用 API · ${m}`, shortLabel: m, isDefault: false };
    }
    if (raw.startsWith('gemini:')) {
      const m = raw.slice(7).trim() || String(cfg.gemini?.model || 'vision').trim();
      return { route: 'gemini', spec: `gemini:${m}`, model: m, provider: 'vision', label: `视觉增强 · ${m}`, shortLabel: m, isDefault: false };
    }
    if (isDsh) {
      if (dshReady) {
        const p = String(cfg.dsh?.provider || defaultDshProvider).trim();
        return { route: 'dsh', spec: `dsh:${p}/${raw}`, provider: p, model: raw, label: `${p} / ${raw}`, shortLabel: raw, isDefault: false };
      }
      return { route: 'agy', spec: `agy:${raw}`, model: raw, provider: 'antigravity-cli', label: `Antigravity CLI · ${raw}`, shortLabel: raw, isDefault: false };
    }
    if (cfg.antigravityCli?.enabled === true) {
      return { route: 'agy', spec: `agy:${raw}`, model: raw, provider: 'antigravity-cli', label: `Antigravity CLI · ${raw}`, shortLabel: raw, isDefault: false };
    }
    const p = String(cfg.dsh?.provider || defaultDshProvider).trim();
    return { route: 'dsh', spec: `dsh:${p}/${raw}`, provider: p, model: raw, label: `${p} / ${raw}`, shortLabel: raw, isDefault: false };
  }

  function analyzeStickerImage({ buffer, mimeType = 'image/jpeg', filePath = '', prompt = '', modelOverride = '' } = {}) {
    const target = resolveStickerRetagTarget(modelOverride);
    if (target.route === 'agy') {
      const fullPrompt = filePath ? `${prompt}\n\n请查看本地图片文件：${filePath}` : String(prompt);
      return antigravityCli.promptWorker(fullPrompt, { timeoutMs: 90000, label: 'sticker-retag-vision', model: target.model });
    }
    if (target.route === 'oai') {
      const job = stickerTaggerChain.then(async () => {
        if (!buffer) return null;
        const prep = await toModelMedia(buffer, mimeType, '表情标注').catch(() => null);
        const buf = prep?.ok && prep.buffer ? prep.buffer : buffer;
        const mt = prep?.ok && prep.mimeType ? prep.mimeType : mimeType;
        return await openAiCompat.analyzeImageOnce({
          prompt: String(prompt),
          base64: buf.toString('base64'),
          mimeType: mt,
          model: target.model,
          timeoutMs: 60000
        });
      });
      stickerTaggerChain = job.catch(() => null);
      return job;
    }
    if (target.route === 'gemini') {
      return buffer ? geminiClient.analyzeImage(buffer, mimeType, { prompt }) : null;
    }
    if (target.route === 'dsh') {
      const job = stickerTaggerChain.then(async () => {
        if (!dshReady || !buffer) return null;
        const prep = await toModelMedia(buffer, mimeType, '表情标注').catch(() => null);
        const imgBuf = prep?.ok && prep.buffer ? prep.buffer : (buffer.length <= 3 * 1024 * 1024 ? buffer : null);
        const imgMime = prep?.ok && prep.mimeType ? prep.mimeType : mimeType;
        if (!imgBuf) return null;
        const sig = `${target.provider}/${target.model}`;
        if (stickerTaggerSessionId && (stickerTaggerTargetSig !== sig || stickerTaggerTurns >= 12)) {
          const oldId = stickerTaggerSessionId;
          stickerTaggerSessionId = null;
          stickerTaggerTurns = 0;
          learnerSessions.delete(oldId);
          try { await withTimeout(api.workspace.archiveSession({ sessionId: oldId }), DSH_CONTROL_TIMEOUT_MS, 'sticker archiveSession'); } catch {}
        }
        if (!stickerTaggerSessionId) {
          const preset = resolvePresetName(cfg.memoryWorkerAgentPreset || cfg.agentPreset, { strict: true });
          const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
          fs.mkdirSync(dir, { recursive: true });
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'sticker workspace.create');
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (preset) params.agentPreset = preset;
          const created = unwrap(await api.sessions.create(params), 'sticker session.create');
          stickerTaggerSessionId = created.sessionId;
          try { await api.sessions.rename({ sessionId: stickerTaggerSessionId, title: '表情AI标注' }); } catch {}
          learnerSessions.add(stickerTaggerSessionId);
          api.events.follow(stickerTaggerSessionId);
          unwrap(await api.sessions.selectModel({
            sessionId: stickerTaggerSessionId,
            provider: target.provider,
            model: target.model,
            reasoningEffort: 'low'
          }), 'sticker selectModel');
          stickerTaggerTargetSig = sig;
          stickerTaggerTurns = 0;
        }
        const sid = stickerTaggerSessionId;
        const sentAt = Date.now();
        const promptText = String(prompt);
        const pendingOutput = waitLearnerTurn(sid, 90000);
        pendingOutput.catch(() => {});
        const accepted = await api.sessions.prompt({
          sessionId: sid,
          mode: 'queue',
          content: [
            { type: 'text', text: promptText },
            { type: 'image', mediaType: imgMime, data: imgBuf.toString('base64'), name: `sticker.${(imgMime.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '')}` }
          ]
        });
        if (!accepted?.result?.ok) {
          const errMsg = accepted?.result?.error?.message ?? 'unknown';
          log(`⚠️ [sticker-retag] DSH 标注请求被拒：${errMsg}`);
          return null;
        }
        stickerTaggerTurns += 1;
        const poll = pollWorkerOutput(sid, sentAt, promptText, { intervalMs: 3000, timeoutMs: 90000 });
        const out = await Promise.race([pendingOutput.catch(() => ''), poll.promise]);
        poll.stop();
        return String(out || '').trim() || null;
      });
      stickerTaggerChain = job.catch(() => null);
      return job;
    }
    return null;
  }

  /** 工作会话的上下文轮换：超阈值就归档重建，下次按需新建。 */
  function rotateWorkerSessionIfNeeded(sessionId, input) {
    const wrc = workerRotationCfg();
    if (!wrc.enabled) return false;
    if (!workerSessionId || sessionId !== workerSessionId) return false;
    if (input < wrc.thresholdInputTokens) return false;
    if (workerSessionBusy) return false; // 在途任务：等它结束，下次采样再换
    const k = 'internal:工作台';
    if (rotationThresholdWarned.has(k)) return false;
    rotationThresholdWarned.add(k);
    log(`[rotation] ${k} 上下文 ${Math.round(input / 1000)}k ≥ 阈值 ${Math.round(wrc.thresholdInputTokens / 1000)}k，丢弃旧会话（下次按需重建）`);
    appendActivity(`${k} [rotation] 工作会话已自动重建（${Math.round(input / 1000)}k tokens）`);
    void invalidateWorkerSession('上下文达阈值');
    rotationState.lastInput.delete(sessionId);
    return true;
  }

  async function ensureSlangLearnerSession() {
    const preset = resolvePresetName(cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('学习会话缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 旧记录没有 preset 元数据，无法证明其权限，必须重新创建。
    if (saved?.preset !== preset) invalidateSlangLearnerSession();
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset) {
      // 恢复前先校验上下文规模：一条已经长到阈值以上的会话，重启后第一次调用会把
      // 整段上下文按「未命中」重传（缓存早已失效），单笔就能吃掉 ¥1 级别的花费。
      // 学习会话本身无状态（每轮 prompt 自带素材），这种情况重建比复用便宜得多。
      // 实测依据：2026-10-23 09:08 一条记录值 504k 的遗留会话全冷重发，单笔 ¥1.01。
      const savedInput = Number(saved?.lastInput) || 0;
      if (savedInput >= learnerRotationCfg().thresholdInputTokens) {
        log(`[rotation] 学习会话记录上下文 ${Math.round(savedInput / 1000)}k ≥ 阈值 ${Math.round(learnerRotationCfg().thresholdInputTokens / 1000)}k，重启后不复用（改为重建）`);
        invalidateSlangLearnerSession();
      }
    }
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset && slangLearnerSessionId === null) {
      slangLearnerSessionId = String(saved.sessionId);
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      await ensureChatModel(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'learner workspace.create');
    if (wsValue.created && cfg.workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'learner session.create');
    slangLearnerSessionId = value.sessionId;
    try { await api.sessions.rename({ sessionId: slangLearnerSessionId, title: '黑话学习' }); } catch {}
    learnerSessions.add(slangLearnerSessionId);
    api.events.follow(slangLearnerSessionId);
    await ensureChatModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, {
      sessionId: slangLearnerSessionId,
      preset,
      lastInput: Number(rotationState.lastInput.get(slangLearnerSessionId)) || 0
    });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任务仍在使用旧会话，先保留 learnerSessions 以便事件继续被消费；
    // 没有等待/收集中的旧会话才从集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  // ── 群友说话风格学习（B 语气/口头禅 + C 关系氛围）─────────────────────────

  function saveStyleProfilesStore() {
    if (!styleStoreWritable) {
      log('⚠️ 风格档案库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveStyleProfiles(STYLE_PROFILES_FILE, styleProfiles);
      if (result.dropped > 0) {
        styleProfiles = result.entries;
        log(`风格档案超过 ${STYLE_MAX_PROFILES} 条上限，已按「活跃优先」丢弃 ${result.dropped} 条最不活跃的档案`);
      }
    } catch (error) { log('保存风格档案库失败:', error?.message ?? error); }
  }

  async function runStyleExtraction(key) {
    if (cfg.styleProfiles?.enabled === false) return;
    if (!antigravityCli.getSummary().ready) return;
    const messages = styleWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.styleProfiles?.extractMinMessages ?? 20));
    if (messages.length < min) return;

    const promptText = buildStyleExtractionPrompt(messages);
    try {
      const output = await runWorkerPrompt(promptText, { timeoutMs: 120000, label: 'style' });
      const items = parseStyleExtractionJson(output || '');
      const win = styleWindows.get(key) ?? [];
      styleWindows.set(key, win.slice(messages.length));
      if (!items.length) {
        log(`风格提取：${key} 未归纳出新档案`);
        return;
      }
      let added = 0;
      let updated = 0;
      for (const item of items) {
        const srcIdx = messages.findIndex((m) => m.sender === item.name);
        const src = srcIdx >= 0 ? messages[srcIdx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertStyleProfile(styleProfiles, item.name, {
          style: item.style,
          catchphrases: item.catchphrases,
          relation: item.relation,
          evidence,
        });
        if (result.created) added += 1; else updated += 1;
      }
      saveStyleProfilesStore();
      log(`风格提取：${key} 新增 ${added} 份档案，更新 ${updated} 份`);
    } catch (error) {
      log(`风格提取失败 (${key}):`, error?.message ?? error);
    }
  }

  function maybeQueueStyleExtraction(key) {
    if (cfg.styleProfiles?.enabled === false) return;
    if (!antigravityCli.getSummary().ready) return;
    const cooldown = Number(cfg.styleProfiles?.extractCooldownMs ?? 15 * 60 * 1000);
    const last = styleExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = styleWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.styleProfiles?.extractMinMessages ?? 20));
    if (messages.length < min) return;
    styleExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runStyleExtraction(key));
  }

  // 风格学习素材入口：命令/角色控制语不学；只学当前消息自己的文字，不学引用原文。
  function feedStyleWindow(key, sender, plainContent) {
    if (cfg.styleProfiles?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!styleWindows.has(key)) styleWindows.set(key, []);
    const win = styleWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 120) win.splice(0, win.length - 120);
    maybeQueueStyleExtraction(key);
  }

  // ── 梗百科（memewiki）：词库在 data/memes.db，配置在 state/memewiki.json ──
  // 预查注入永不联网；「更新词库 / 检查更新」是显式联网动作（控制台按钮）。
  const memewiki = createMemewiki({
    dbFile: path.join(ROOT, 'data', 'memes.db'),
    configFile: path.join(STATE_DIR, 'memewiki.json'),
    log
  });
  if (mind?.slangKnow) mind.slangKnow.memewiki = memewiki;

  // 梗百科预查用的「本轮触发消息文本」：优先取唤醒快照里最后一条真人消息，回退到未读队列。
  // 快照消息经 compactModelMessage 处理：isSelf=true 表示自己发的，text/plain 是正文。
  function memeTriggerTextV2(key, snapshot) {
    const pick = (list) => {
      if (!Array.isArray(list)) return '';
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (!m || m.isSelf) continue;
        const t = String(m.text ?? m.plain ?? m.plainContent ?? m.content ?? '').trim();
        if (t) return t;
      }
      return '';
    };
    const fromSnapshot = pick(snapshot?.messages);
    if (fromSnapshot) return fromSnapshot;
    const st = getSocialV2State(key);
    return pick(st?.unread);
  }

  // 会话级上下文瘦身追踪（持久化到 state/session-prompt-meta.json，keyed by sessionId）：
  // 禁用 /compact 后 Turn 1 永不丢失，Turn 2+ 跳过重复静态说明与历史交接，只对本会话未出场过的新群友按需补卡；
  // 持久化后重启桥接也不会在 100k+ 长会话中途误把 promptCount 归零重灌 2 万字首轮包。
  const SESSION_PROMPT_META_FILE = path.join(STATE_DIR, 'session-prompt-meta.json');
  const sessionPromptMeta = new Map(); // sessionId -> { promptCount: number, seenSpeakers: Set<string>, lastDrawTriggerAt: number }
  function loadSessionPromptMeta() {
    try {
      const doc = readJsonSafe(SESSION_PROMPT_META_FILE, null);
      if (!doc || typeof doc !== 'object') return;
      for (const [sid, v] of Object.entries(doc)) {
        if (!sid || !v || typeof v !== 'object') continue;
        sessionPromptMeta.set(sid, {
          promptCount: Math.max(0, Number(v.promptCount) || 0),
          seenSpeakers: new Set(Array.isArray(v.seenSpeakers) ? v.seenSpeakers.map(String) : []),
          lastDrawTriggerAt: Number(v.lastDrawTriggerAt) || 0,
          drawGuideSent: v.drawGuideSent === true,
          recentMemories: new Map(),
        });
      }
    } catch {}
  }
  function saveSessionPromptMeta() {
    try {
      const obj = {};
      for (const [sid, m] of sessionPromptMeta.entries()) {
        obj[sid] = {
          promptCount: m.promptCount || 0,
          seenSpeakers: [...(m.seenSpeakers || [])].slice(-40),
          lastDrawTriggerAt: m.lastDrawTriggerAt || 0,
          drawGuideSent: m.drawGuideSent === true,
        };
      }
      atomicWriteJson(SESSION_PROMPT_META_FILE, obj);
    } catch {}
  }
  loadSessionPromptMeta();
  function getSessionPromptMeta(sessionId) {
    if (!sessionId) return null;
    let meta = sessionPromptMeta.get(sessionId);
    if (!meta) {
      meta = { promptCount: 0, seenSpeakers: new Set(), lastDrawTriggerAt: 0, drawGuideSent: false, recentMemories: new Map() };
      sessionPromptMeta.set(sessionId, meta);
      if (sessionPromptMeta.size > 200) sessionPromptMeta.delete(sessionPromptMeta.keys().next().value);
    }
    if (!meta.recentMemories) meta.recentMemories = new Map();
    return meta;
  }
  function resetSessionPromptMetaOnMiss(sessionId) {
    if (!sessionId) return;
    const meta = sessionPromptMeta.get(sessionId);
    if (meta && meta.promptCount > 0 && meta.promptCount <= 1) {
      meta.promptCount = 0;
      meta.drawGuideSent = false;
      saveSessionPromptMeta();
    }
  }

  function activeStyleNames(entries, max = 6) {
    return (entries || [])
      .filter((e) => e.status === STYLE_PROFILE_STATUS.ACTIVE && e.name && (e.style || e.catchphrases?.length || e.relation))
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, Math.max(1, Math.min(20, Number(max) || 6)))
      .map((e) => String(e.name).trim())
      .filter(Boolean);
  }

  function extractMessageSenders(msgs) {
    const names = new Set();
    for (const m of Array.isArray(msgs) ? msgs : []) {
      if (!m || m.isSelf) continue;
      const raw = String(m.sender || '').trim();
      if (!raw) continue;
      names.add(raw);
      const stripped = raw.replace(/[（(][^）)]*[）)]/g, '').trim();
      if (stripped) names.add(stripped);
    }
    return [...names];
  }

  function collectUnseenSpeakerHints(key, newMessages) {
    if (!key || String(key).startsWith('private:') || cfg.styleProfiles?.enabled === false) return '';
    const sessionId = state.sessions[key];
    if (!sessionId || !Array.isArray(newMessages) || !newMessages.length) return '';
    const meta = getSessionPromptMeta(sessionId);
    const candidates = extractMessageSenders(newMessages).filter((n) => !meta.seenSpeakers.has(n));
    if (!candidates.length) return '';
    const hint = buildStyleContext(styleProfiles, candidates.length, { onlyNames: candidates });
    for (const n of candidates) meta.seenSpeakers.add(n);
    saveSessionPromptMeta();
    return hint || '';
  }

  function withLiveContext(promptText, triggerText = '', forKey = '', { isContinuation = false, wakeSnapshot = null, sessionId = '' } = {}) {
    const now = new Date();
    const timeLine = `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const isPrivateCtx = String(forKey || '').startsWith('private:');
    const headParts = [timeLine];

    // B5 前缀相对稳定区：自省《体面守则》仅新会话 Turn 1 注入，避免续轮重复占用注意力
    if (!isContinuation && cfg.memoryUpgrade?.selfBookEnabled !== false && mind?.selfBook) {
      const sb = mind.selfBook.renderPromptSection();
      if (sb) headParts.push(isPrivateCtx ? sb : stripPrivateSegments(sb));
    }

    // 梗百科 + 黑话默查（按本轮触发词动态命中；透传 chatKey 开启 T5 90 分钟疲劳阻尼）
    if (triggerText) {
      const memeBlock = memewiki.prefetch(triggerText, { chatKey: forKey || 'global' });
      if (memeBlock) headParts.push(memeBlock);
      if (cfg.memoryUpgrade?.slangKnowEnabled !== false && mind?.slangKnow) {
        const recentMsgs = forKey ? (getSocialV2State(forKey)?.recentMessages || []) : [];
        const knowHint = mind.slangKnow.lookupHint(triggerText, recentMsgs);
        if (knowHint) headParts.push(knowHint);
      }
    }

    // 群友风格档案（仅群聊）：Turn 1 注入全量 Top N 并登记；Turn 2+ 仅对本会话首次开口的新群友补卡
    if (!isPrivateCtx && cfg.styleProfiles?.enabled !== false) {
      const maxProfiles = cfg.styleProfiles?.injectMax ?? 6;
      const meta = sessionId ? getSessionPromptMeta(sessionId) : null;
      if (!isContinuation || !meta) {
        const styleBlock = buildStyleContext(styleProfiles, maxProfiles);
        if (styleBlock) headParts.push(styleBlock);
        if (meta) {
          for (const n of activeStyleNames(styleProfiles, maxProfiles)) meta.seenSpeakers.add(n);
        }
      } else {
        const snapMsgs = [
          ...(Array.isArray(wakeSnapshot?.messages) ? wakeSnapshot.messages : []),
          ...(Array.isArray(wakeSnapshot?.recent) ? wakeSnapshot.recent : [])
        ];
        const unseenNames = extractMessageSenders(snapMsgs).filter((n) => !meta.seenSpeakers.has(n));
        if (unseenNames.length) {
          const deltaStyle = buildStyleContext(styleProfiles, unseenNames.length, { onlyNames: unseenNames });
          if (deltaStyle) headParts.push(deltaStyle);
          for (const n of unseenNames) meta.seenSpeakers.add(n);
        }
      }
    }

    const bodyText = isPrivateCtx ? promptText : stripPrivateSegments(promptText);
    const finalPrompt = headParts.join('\n\n') + '\n\n' + bodyText;
    try { runtimeOps.injectBill.record({ chatKey: forKey, promptText: finalPrompt }); } catch {}
    return finalPrompt;
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否则这是一个「静默无响应」陷阱：消息全被丢弃，用户只看到 QQ 上毫无反应。
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // DSH 侧
  const api = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
    token: cfg.dsh.authToken,
    // true=用户在 config.json 里显式填的；false=从日志猜的。猜来的不优先于离线铸造。
    tokenExplicit: cfg.dsh.authTokenExplicit === true,
    header: cfg.dsh.authHeader,
    prefix: cfg.dsh.authPrefix,
    // 默认只允许把 launch token 交给回环地址；远程 DSH 需要显式 opt-in（见 dsh-client.ensureAuth）。
    allowRemote: cfg.dsh.allowRemote === true
  });
  // DSH 的模型目录 RPC：0.1.5 是 `session/modelCatalog`。**不能走基类门面**
  // `api.sessions.modelCatalog` —— 桥接钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 门面里根本没有这个方法（只有 `models` → 已下线的 `session/models`），
  // 调用会抛 “api.sessions.modelCatalog is not a function”，让思考强度档位静默退回内置清单。
  // 这里直接用桥接自己覆写的 callUnary（它本来就是为「不依赖旧版客户端域方法」而存在的），
  // 并保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”

  // ── 控制台"她现在在干什么"实时状态（2026-11-05）──
  // 从 DSH 事件流里取：turn/start=在想、tool/call=在做什么、tool/result=又想、turn/end=空闲。
  // 落盘到游戏 state 目录，控制台 2 秒轮询一次；只记游戏会话。
  const liveWhat = new Map(); // key -> { phase, tool, since, lastTool, at }
  let liveWhatTimer = null;
  function liveWhatTouch(key, patch) {
    const prev = liveWhat.get(key) || {};
    liveWhat.set(key, { ...prev, ...patch, at: Date.now() });
    if (liveWhatTimer) return;
    liveWhatTimer = setTimeout(() => {
      liveWhatTimer = null;
      try {
        const gsd = String(cfg?.games?.pokemon?.stateDir || "");
        if (!gsd) return;
        fs.mkdirSync(gsd, { recursive: true });
        const out = {};
        for (const [k, v] of liveWhat) out[k] = v;
        fs.writeFileSync(path.join(gsd, "live-status.json"), JSON.stringify(out, null, 1));
      } catch { /* 写不进去不影响任何功能 */ }
    }, 400);
    liveWhatTimer.unref?.();
  }
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  // key -> 开始等待的时间戳（带租约）：正在执行 qq_wait_for_messages 长轮询的会话，防止同一会话并发挂起。
  // 存时间戳而不是单纯放进 Set，是因为 handler 中间任何异常都会跳过 finishWait ——
  // 那样这个 key 会被永远 429 掉（DSH 的 fetch 不会主动断开连接，req 'close' 也不会触发）。
  const activeWaits = new Map();
  // key -> 当前正在执行长轮询等待的打断控制器：{ interrupt: (reason, msg) => void, stamp: number }
  // 当有高优先级指令（如点歌、@哈基米、主人发言）到达时，立即通知打断等待，提前返回结果给模型，无需硬等 timeoutMs 或 minNewMessages。
  const activeWaitControllers = new Map();

  function interruptActiveWaitV2(key, reason, msg = null) {
    const leaseKey = canonicalV2Key(key) ?? key;
    const ctrl = activeWaitControllers.get(leaseKey);
    if (ctrl && typeof ctrl.interrupt === 'function') {
      try {
        ctrl.interrupt(reason, msg);
        log(`[reserved2] ${key} 成功触发 activeWait 立即打断（抢占原因: ${reason}）`);
        return true;
      } catch (e) {
        log(`[reserved2] ${key} 触发 activeWait 打断失败:`, e?.message ?? e);
      }
    }
    return false;
  }

  /**
   * 判断文本是否包含明显的点歌/唱歌意图。
   * 支持如：点歌 晴天、唱首歌、唱一首、来首歌、来一首晴天、想听你唱歌、翻唱等。
   */
  function isSingingIntent(text) {
    if (!text || typeof text !== 'string') return false;
    const s = text.trim();
    if (!s) return false;
    const directSingRegex = /(?:点歌|唱歌|想听歌|想听你唱|想听哈基米唱|听你唱|听哈基米唱|来一首|来首歌|整一首|整首歌|唱一首|唱首歌|唱个歌|帮我唱|亲口唱|翻唱|来一曲|开嗓)/i;
    if (directSingRegex.test(s)) return true;
    const songNameRegex = /(?:^|\s|，|。|！|!)(?:唱|来首|整首|点首)\s*[\u4e00-\u9fa5a-zA-Z0-9《]/;
    if (songNameRegex.test(s)) return true;
    const namedSingRegex = /(?:哈基米|哈基米|默认|芙芙).*(?:唱|歌)/i;
    if (namedSingRegex.test(s)) return true;
    const enRegex = /\b(?:sing\s+(?:a\s+)?song|sing\s+for\s+me)\b/i;
    if (enRegex.test(s)) return true;
    return false;
  }

  /**
   * 这条消息里的 @ 是不是 @ 了哈基米自己（群聊里 @ 的段一定带 QQ 号，最可靠）。
   */
  function messageAtSelf(event) {
    const selfId = String(event?.self_id ?? '');
    if (!selfId) return false;
    return Array.isArray(event?.message)
      && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === selfId);
  }

  /**
   * 点歌所有权判定：**只认私聊和点名**。
   * 群聊里「沃来一首希望有羽毛和翅膀」这种是给别的同伴机器人的点歌，绝不算哈基米龙的点歌——
   * 光看关键词（来一首/唱一首/翻唱）会把别人的点歌误判成给自己的，触发 95 优先级唤醒 + 抢唱。
   * 点名 = @哈基米 / 正文直呼哈基米·哈基米·哈基米·默认 / 引用或回复她的消息 / 主人本人发言。
   * 判定用「当前消息自己的文字」，不吃引用原文，避免引用里出现名字被误算。
   */
  function isSingAddressedToSelf(plainText, ctx = {}) {
    if (ctx.kind === 'private') return true;
    // 同伴机器人（如泉哥的群友）发的点歌是给它自己的，永远不算哈基米的。
    if (ctx.fromBotPeer) return false;
    if (ctx.isOwner) return true;
    if (ctx.quoteTargetIsSelf) return true;
    if (ctx.atSelf) return true;
    const lower = String(plainText ?? '').trim().toLowerCase();
    if (!lower) return false;
    const names = ['哈基米', '哈基米', '哈基米', '默认'];
    if (selfNickname) names.push(String(selfNickname).toLowerCase());
    return names.some((n) => n && lower.includes(n));
  }

  /** 真正的点歌请求：既有唱歌意图，又是冲着/点着哈基米来的。 */
  function isSingingRequest(plainText, ctx = {}) {
    return isSingingIntent(plainText) && isSingAddressedToSelf(plainText, ctx);
  }

  /**
   * 判断文本是否包含对哈基米唱歌的赞美或热烈反馈。
   * 支持如：好听、唱得好、太强了、爱了、绝了、再来一首、神仙嗓音等。
   */
  function isSingPraiseIntent(text) {
    if (!text || typeof text !== 'string') return false;
    const s = text.trim();
    if (!s) return false;
    return /(?:好听|太棒|爱了|绝了|真好听|唱得|好赞|喜欢|牛逼|太强|单曲循环|再来一首|再唱一首|神仙|高音|泪目|耳朵怀孕|吹爆|开口脆|好甜|好听哭了|针不戳)/i.test(s);
  }

  /**
   * 判断单条未读消息是否为应立刻打断潜水/观察等待的高优先级抢占消息。
   */
  function isHighPriorityPreemptMessage(msg, textContent, key = null) {
    if (!msg) return false;
    if (msg.isOwner) return true;
    if (msg.quoteTargetIsSelf) return true;
    const text = String(textContent ?? msg.plain ?? msg.text ?? '');
    // 点歌抢占同样要过所有权判定：别人点给别的机器人的歌不该打断等待。
    if (isSingingRequest(msg.plain ?? text, {
      kind: String(key ?? msg.key ?? '').startsWith('private:') ? 'private' : 'group',
      isOwner: !!msg.isOwner,
      quoteTargetIsSelf: !!msg.quoteTargetIsSelf,
      atSelf: !!msg.atSelf,
      fromBotPeer: !!msg.fromBotPeer
    })) return true;
    // 刚唱完歌 5 分钟内收到群友赞美/反馈，打断等待立即唤醒
    const k = key || msg.key;
    if (k && isSingPraiseIntent(text)) {
      const conv = socialV2.conversations.get(k);
      if (conv?.lastSingAt && (Date.now() - conv.lastSingAt < 300000)) return true;
    }
    const lower = text.toLowerCase();
    const nick = (selfNickname || '哈基米').toLowerCase();
    if (lower.includes('@' + nick) || lower.includes('@哈基米') || lower.includes('@哈基米')) return true;
    if (/(?:哈基米|哈基米|默认|芙芙)/.test(text)) {
      if (/(?:\?|？|在吗|出来|帮我|看一下|问你|说|聊|听|唱|画|发|做)/.test(text) || isDirectedAtAi(text)) {
        return true;
      }
    }
    return false;
  }
  /**
   * 单次等待的租约上限：正常等待最长 = timeout 预算 + 静默窗口 + 5s 余量，
   * 这里给足余量；超过就认为上一次是异常退出留下的残留，允许新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  /**
   * 回合判忙租约：只要 `turn/start` 的结束信号（turn/end）丢了，会话就会**永久**判忙，
   * 之后所有唤醒只进 pendingWakeReasons、QQ 上表现为「它不理我了」，只能重启（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分钟，最长工具调用（DSH 的 toolCallTimeoutMs）≈12 分钟，15 分钟足以覆盖任何
   * **还活着**的回合。过期只是不再判忙：collector 本身保留，真回复照常 flush，只是允许新唤醒排队。
   */
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  const turnLeaseNoted = new Set(); // 租约过期的日志去重（每个 session 只记一次）
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  const directNoActionRetriedSeq = new Map();
  const busyRetryCounts = new Map(); // key -> number：记录模型 429/busy 连续重试次数
  const busyRetryTimers = new Map(); // key -> Timeout：记录模型拥堵 15 秒延时重试定时器
  const MAX_BUSY_RETRIES = 2; // 最大自动重试次数
  const BUSY_RETRY_DELAY_MS = 15000; // 遇到模型繁忙时，时隔 15 秒自动重新激活

  function clearBusyRetry(key) {
    busyRetryCounts.delete(key);
    if (busyRetryTimers.has(key)) {
      clearTimeout(busyRetryTimers.get(key));
      busyRetryTimers.delete(key);
    }
  }

  function isModelBusyError(msg) {
    if (!msg || typeof msg !== 'string') return false;
    return /429|model_busy|14003|quota_exceeded|模型繁忙|负载较高|rate_limit|resource_exhausted/i.test(msg);
  }

  function scheduleBusyReactivation(key, errMsg) {
    if (!isModelBusyError(errMsg)) {
      clearBusyRetry(key);
      return '';
    }
    const currentRetries = (busyRetryCounts.get(key) || 0) + 1;
    busyRetryCounts.set(key, currentRetries);
    if (currentRetries <= MAX_BUSY_RETRIES) {
      if (busyRetryTimers.has(key)) {
        clearTimeout(busyRetryTimers.get(key));
      }
      const timer = setTimeout(async () => {
        busyRetryTimers.delete(key);
        try {
          if (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false) {
            log(`[拥堵自动重试] 会话 ${key} 当前模式变更或暂停，跳过自动重试`);
            return;
          }
          const st = getSocialV2State(key);
          if (isConversationBusyV2(key, st)) {
            log(`[拥堵自动重试] 会话 ${key} 当前正在忙碌，跳过自动重试唤醒`);
            return;
          }
          const hasUnread = Array.isArray(st.unread) && st.unread.length > 0;
          if (!hasUnread) {
            log(`[拥堵自动重试] 会话 ${key} 未读消息已清空，无需重试`);
            return;
          }
          const reason = st.lastWakeReason || '拥堵自动重试';
          log(`[拥堵自动重试] ${BUSY_RETRY_DELAY_MS / 1000}s 缓冲已过，为 ${key} 重新激活唤醒（原因: ${reason}，第 ${currentRetries}/${MAX_BUSY_RETRIES} 次）`);
          await sendWakePromptV2(key, reason);
        } catch (retryErr) {
          log(`[拥堵自动重试] 重新激活异常 (${key}):`, retryErr?.message ?? retryErr);
        }
      }, BUSY_RETRY_DELAY_MS);
      timer.unref?.();
      busyRetryTimers.set(key, timer);
      return `\n⏳ 应对机制：系统已安排 ${BUSY_RETRY_DELAY_MS / 1000} 秒后自动重新激活接话（第 ${currentRetries}/${MAX_BUSY_RETRIES} 次重试），群内无感知。`;
    } else {
      return `\n🛑 应对机制：连续重试 ${MAX_BUSY_RETRIES} 次均仍繁忙，已停止自动重试，等待下一条群消息唤醒。`;
    }
  }
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 新版 DSH 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上。
  for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
  const sessionPromises = new Map(); // key -> create promise（防并发重复创建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // ── Token 用量账本（控制台「令牌与花费」） ───────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  const priceTable = resolvePriceTable(cfg.pricing);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    // 会话 → QQ 会话归属：学习会话单独记账，其余未知会话归入「未归属」。
    resolveKey: (sessionId) => reverse.get(sessionId)
      ?? (workerSessionId && sessionId === workerSessionId
        ? 'internal:工作台'
        : (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId)
          ? 'internal:学习会话'
          : undefined))
  });

  // ── WorkBuddy 积分采样账本（控制台「WorkBuddy 积分」） ─────────────────
  // 采样由维护站的计划任务负责（每 5 分钟一行），桥接只读不写；
  // 路径可用 config.json → credits.samplesFile 覆盖。
  const creditLedger = createCreditLedger({
    samplesFile: cfg.credits?.samplesFile || CREDIT_SAMPLES_FILE,
    tokenFile: TOKEN_USAGE_FILE,
    log: (...args) => log(...args)
  });

  // ── OpenCode Go 订阅额度与分模型消耗账本（控制台「OpenCode Go 额度」） ──
  const openCodeGoLedger = createOpenCodeGoLedger({
    dshHome: dshHomeDir(),
    tokenFile: TOKEN_USAGE_FILE,
    readCredential: readDshCredential,
    log: (...args) => log(...args)
  });

  // ── 官方 Antigravity CLI（agy.exe）无头通道 ──────────────────────────────
  const antigravityCli = createAntigravityCli({
    cfg,
    stateDir: STATE_DIR,
    onRotate: ({ key, oldCid, reason, contextTokens }) => rotateAgyWithSummary(key, oldCid, reason, contextTokens),
    onTurnUsage: (usageRecord) => tokenLedger.recordUsage(usageRecord),
    ...(isDsh ? {} : {
      onRecoveryNotify: (msg) => {
        if (!cfg.ownerQQ || !msg) return;
        void sendToQQ(`private:${cfg.ownerQQ}`, redactSensitiveText(msg)).catch(() => {});
      }
    }),
    log: (...args) => log(...args)
  });

  try {
    let resetAt = 0;
    try { resetAt = Number(fs.readFileSync(path.join(STATE_DIR, 'token-ledger-reset-at.txt'), 'utf8').trim()) || 0; } catch {}
    let syncedCount = 0;
    for (const row of antigravityCli.readUsageDeltaRows()) {
      if (row.t <= resetAt) continue;
      if (tokenLedger.recordUsage({
        sessionId: row.cid ? `agy:${row.cid}` : `agy:${row.key}`,
        key: row.key,
        model: row.model,
        provider: 'antigravity-cli',
        buckets: {
          cacheMiss: row.dIn,
          cacheHit: row.dCache,
          cacheWrite: 0,
          output: row.dOut + row.dThink
        },
        t: row.t,
        turn: row.turnIdx,
        step: 1,
        seq: row.t
      })) {
        syncedCount += 1;
      }
    }
    if (syncedCount > 0) log(`[Antigravity CLI] 已同步 ${syncedCount} 条历史用量记录至令牌账本`);
  } catch (err) {
    log(`[Antigravity CLI] 同步历史用量到令牌账本失败: ${err?.message ?? err}`);
  }

  // 表情包自动收集 VLM 过滤与 Gemini CLI 原生多模态看图桥接
  geminiClient.analyzeImageViaCli = async (buffer, mimeType, options = {}) => {
    const cliSummary = antigravityCli.getSummary();
    if (!cliSummary?.ready || !buffer) return null;
    const ext = String(mimeType || '').toLowerCase().includes('png') ? 'png'
      : (String(mimeType || '').toLowerCase().includes('gif') ? 'gif'
      : (String(mimeType || '').toLowerCase().includes('webp') ? 'webp' : 'jpg'));
    const tmpDir = path.join(cliSummary.config.workspaceDir, '.tmp-vision-worker');
    const tmpFile = path.join(tmpDir, `vis_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(tmpFile, buffer);
      const basePrompt = String(options.prompt || '请描述这张图片的内容').trim();
      return await antigravityCli.promptWorker(`${basePrompt}\n\n请查看本地图片文件：${tmpFile}`, {
        timeoutMs: Number(options.timeoutMs) || 90000,
        label: 'gemini-cli-vision'
      });
    } catch {
      return null;
    } finally {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  };

  geminiClient.onUsage = (usageRecord) => {
    tokenLedger.recordUsage(usageRecord);
  };

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.antigravityCli?.model || 'gemini-4-hydrogen-low';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条会话事件到 token 账本；任何异常都不能影响 QQ 主链路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model,
        provider: event?.data?.provider ?? known?.provider
      });
      // 上下文轮换监控：每次 LLM 采样后检查该会话的最新 input 是否越过阈值。
      const usage = usageOfEvent(event);
      if (usage) noteSessionContext(sessionId, usage);
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  /**
   * 处理会话开场快照：
   * 1. `projections.tokenUsage` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  /**
   * 重连后重建「断线时正在跑的那个回合」的 collector。
   *
   * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
   * 旧状态会让回复重复累加）。而重连时 DSH **只**通过开场快照重放历史 —— 快照被刻意
   * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
   * `turn/start` 再也补不回来：重连后到达的 live `turn/end` 找不到对应回合，
   * `createTurnCollector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
   * 日志里没记录、token 却照付）。
   *
   * 修法：只把「有 turn/start 但没有 turn/end」的回合重放进 collector ——
   * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
   */
  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      // 只回放未结束回合的文本来源：turn/start 建立回合，assistant/message 累积文本。
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「DSH 重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn/end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(sessionId)) v2TurnStartAt.set(sessionId, Date.now());
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  // 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
  // 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  let dshReady = false;
  let dshCheckStarted = false;
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探测只启动一次（见 startSnowlumaWatch）
  let currentMode = 'reserved2'; // 纯 Antigravity CLI 版默认二代仿真（由 state/mode.json 驱动）
  let lastMode = currentMode;
  // closed-agent 模式使用的 DSH agent preset：留空表示「用 DSH 自己声明的默认 preset」。
  // 旧版本这里硬编码 'router-standard'，但 DSH 0.1.5 已移除该 preset，硬编码会导致
  // 创建出的会话挂不上 preset，进而被 DSH 套上 standard（含本地工具）。
  let closedAgentPreset = '';
  // DSH 侧真实的 preset 清单与默认 preset：旧版本这里是硬编码的 'router-standard'，
  // 但 DSH 0.1.5 已不存在该 preset，硬编码会让 closed-agent 模式永远挂不上 preset。
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到时用列表里的 isDefault
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 纯 Antigravity CLI 版：直接从本地 state/mode.json 读取运行模式
  async function refreshMode() {
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) currentMode = fromLocal;
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      closedAgentPreset = local.closedAgentPreset;
    }
    syncSocialLoopTimer();
  }

  /** 拉取 DSH 当前可用的 agent preset 清单（供控制台下拉与 closed-agent 兜底使用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /** 当前模式是否允许该会话进入 */
  function modeAllowed(key, kind, id, cfg, mode) {
    if (mode === 'closed-agent') {
      // 封闭 agent 模式：仅 owner 私聊
      return key === `private:${String(cfg.ownerQQ ?? '')}`;
    }
    // chat / reserved / reserved2（仿真模式，暂同 chat 白名单）
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一个 preset 名。
   *
   * strict=false（closed-agent，仅 owner 私聊）：名字不可用时回退到 DSH 默认 preset ——
   *   那里本来就用完整工具面，回退不构成提权。
   * strict=true（chat / reserved / reserved2，会话可能属于 QQ 群）：名字不可用时返回 ''，
   *   表示「没有可安全使用的 preset」，由调用方拒绝建会话（fail-closed）。
   *   **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   *   一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /** 当前模式下的会话预设；返回 undefined 表示「该模式下没有可安全使用的 preset」 */
  function modePreset(key, mode, cfg) {
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    // 二代仿真模式优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设。
    // 非 closed-agent 一律 strict：宁可建不出会话，也不给群聊套上带本地工具的默认 preset。
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    // 游戏会话：不由 QQ 白名单管，由游戏模块总开关管（game:pokemon 为约定 key）
    if (/^game:/.test(key)) {
      return cfg.games?.pokemon?.enabled === true && key === 'game:pokemon';
    }
    const m = /^(group|private):(\d+)$/.exec(key);
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', currentMode === 'closed-agent' ? cfg.ownerQQ : null]);
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、二代状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    feedbackTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
  }

  function retireSession(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    sessionPromptMeta.delete(sessionId);
    saveSessionPromptMeta();
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    api.events.forget?.(sessionId);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    // 会话轮换或 DSH 侧失效重建时，clearSocialV2Timers 会把 proactiveTimer 清掉；
    // 若会话仍在当前模式允许范围内，必须立即按 nextProactiveCheckAt 接力或补排，防止主动检查永久熄火。
    resumeProactiveCheckV2(key);
    scheduleProactiveCheckV2(key);
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  /**
   * 图片能力自愈（WorkBuddy 插件在目录刷新/重启后会重置 imageModelIds 白名单，
   * 实测升级后、重启后各丢一次 —— 详见 2026-10-23 排查）。
   *
   * 原理：config.imageCapabilities.models 是「应该有图」的模型清单（global 区）。
   * 巡检时用 js-yaml 解析 cordis.patch.yml 的**真实值**（注意：该文件有递归垃圾副本，
   * 必须解析后按值分布判断，不能用文本 grep），发现期望清单里的模型不在
   * global.imageModelIds 里，就 POST 插件自己的 /__save 端点（GUI 勾选走同一条链路，
   * 由插件校验格式并即时生效）。只在检测到丢失时才写，平时零请求。
   */
  const IMAGE_CAP_PATCH = path.join(dshHomeDir(), 'profiles', 'desktop', 'cordis.patch.yml');
  const IMAGE_CAP_SAVE_URL = 'http://127.0.0.1:3080/plugins/dsh-connect-workbuddy/__save';
  const IMAGE_CAP_CHECK_INTERVAL = 60 * 60 * 1000;
  let imageCapFixing = false;
  async function checkImageCapabilities() {    if (imageCapFixing) return;
    const cap = cfg.imageCapabilities;
    if (!cap?.enabled || !Array.isArray(cap.models) || cap.models.length === 0) return;
    imageCapFixing = true;
    try {
      const { default: yaml } = await import('js-yaml');
      const doc = yaml.load(fs.readFileSync(IMAGE_CAP_PATCH, 'utf8'));
      const wb = (Array.isArray(doc) ? doc : []).find((x) => x && x.id === 'dsh-connect-workbuddy');
      const region = wb?.config?.regions?.global;
      const current = Array.isArray(region?.imageModelIds) ? region.imageModelIds : [];
      const missing = cap.models.filter((m) => !current.includes(m));
      if (!missing.length) return; // 一切正常，零动作
      log(`[imagecap] 检测到图片勾选丢失：${missing.join(', ')}，自动恢复`);
      // 走 GUI 同款 __save 端点：合并语义由插件自己保证
      const r = await fetch(IMAGE_CAP_SAVE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          field: 'regions',
          value: { global: { imageModelIds: [...new Set([...current, ...cap.models])] } }
        })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) {
        log(`[imagecap] ✅ 图片能力已自愈：${cap.models.join(', ')}（global 区）`);
        appendActivity(`[imagecap] 模型图片勾选丢失已自动恢复: ${missing.join(', ')}`);
      } else {
        log(`⚠️ [imagecap] 自愈保存失败（HTTP ${r.status}）：${JSON.stringify(j).slice(0, 120)}`);
      }
    } catch (error) {
      log(`⚠️ [imagecap] 图片能力巡检异常（不阻断）：${error?.message ?? error}`);
    } finally {
      imageCapFixing = false;
    }
  }


  function reconcileSessionPolicies() {
    // DSH preset 清单未知时**绝不能**做退役判定。
    //
    // 为什么：`sessionPolicy()` 包含 `modePreset()` 的结果，而 `modePreset()` 依赖
    // `dshPresetIds`（来自 DSH 的 `agentPresets/list`）。启动瞬间或一次瞬时失败时
    // 这个清单可能是空的，`resolvePresetName(strict)` 于是返回 ''，算出来的策略就变成
    // `["reserved2","",null]` —— 与已存的 `["reserved2","qq-chat-v2",null]` 不等，
    // 于是**所有** QQ 会话在这一个 tick 里被集体退役：DSH 会话被停掉归档、agentToken 轮换、
    // 映射删除，每个群的上下文全丢，日志里只有一句「会话权限已变化」。
    // 一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：单飞锁只是「别并发跑」，不能把后来的请求直接丢掉。
    // 旧写法在 flush 正在 await 时（一次失败可能卡上 60 秒）把重试定时器的调用直接 return，
    // 于是**再也没有人重新排一次 flush**，队列里的消息会一直躺到下次收到新消息为止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            if (shouldBlockSilentReply(key)) {
              log(`静默模式已开启，跳过补投 ${key}`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 队列里还有东西才继续；用 setTimeout 让出一次事件循环，避免同步递归。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  const checkDsh = async () => {
    if (isDsh) {
      let ok = false;
      try {
        await api.settings.describe({});
        ok = true;
      } catch {}
      const compatReady = Boolean(cfg.openaiCompat?.enabled && cfg.openaiCompat?.apiKey);
      if (ok || compatReady) {
        try { await refreshMode(); } catch {}
        if (ok && (!dshReady || dshPresetIds.length === 0)) {
          try { await refreshPresetList(); } catch {}
        }
        if (ok) reconcileSessionPolicies();
        if (!dshReady) {
          dshReady = true;
          lastMode = currentMode;
          log(ok
            ? `DSH 已就绪（模式: ${currentMode}）`
            : `通用 OpenAI/DeepSeek API 模式已就绪（模式: ${currentMode}，未连接 DSH 3080）`);
          if (currentMode === 'reserved2') {
            for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              resumeProactiveCheckV2(key);
              scheduleProactiveCheckV2(key);
            }
            log('已初始化 reserved2 唤醒与作息定时器');
          }
          try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
          for (const key of [...styleWindows.keys()]) maybeQueueStyleExtraction(key);
        } else if (currentMode !== lastMode) {
          if (lastMode === 'reserved' && currentMode !== 'reserved') {
            cleanupSocialForModeChange();
          }
          if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
            clearAllSocialV2Timers();
            drainAllPromptQueues('模式切换，已取消排队中的投递');
          }
          if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
            for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              resumeProactiveCheckV2(key);
              scheduleProactiveCheckV2(key);
            }
          }
          log(`桥接模式已切换为: ${currentMode}`);
          lastMode = currentMode;
          syncSocialLoopTimer();
        }
      } else if (dshReady) {
        dshReady = false;
        log('⚠️ DSH 不可用（且未启用通用 OpenAI Key），QQ 消息将入队等待');
      }
      return;
    }
    // 纯 Antigravity CLI 精简版：不连 DSH 3080，直接以本机 mode.json + CLI 就绪态驱动定时与调度。
    try { await refreshMode(); } catch {}
    if (!dshReady) {
      dshReady = true;
      lastMode = currentMode;
      log(`纯 Antigravity CLI 模式已就绪（运行模式: ${currentMode}）`);
      if (currentMode === 'reserved2') {
        for (const key of socialV2.conversations.keys()) {
          setupSleepTimerV2(key);
          resumeProactiveCheckV2(key);
          scheduleProactiveCheckV2(key);
        }
        log('已初始化 reserved2 唤醒与作息定时器');
      }
      try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
      for (const key of [...styleWindows.keys()]) maybeQueueStyleExtraction(key);
    } else if (currentMode !== lastMode) {
      if (lastMode === 'reserved' && currentMode !== 'reserved') {
        cleanupSocialForModeChange();
      }
      if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
        clearAllSocialV2Timers();
        drainAllPromptQueues('模式切换，已取消排队中的投递');
      }
      if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
        for (const key of socialV2.conversations.keys()) {
          setupSleepTimerV2(key);
          resumeProactiveCheckV2(key);
          scheduleProactiveCheckV2(key);
        }
      }
      log(`桥接模式已切换为: ${currentMode}`);
      lastMode = currentMode;
      syncSocialLoopTimer();
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    setInterval(checkDsh, isDsh ? 5000 : 15000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.onebot?.silenceWarnMs ?? cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  const snowlumaHealth = {
    lastPacketAt: 0,      // 最近一个来自 SnowLuma 的事件包（含 meta/心跳）
    lastPacketKind: '',
    accountOnline: null,  // bot_status 的 online/offline（需要较新的 SnowLuma 运行时）
    good: null,           // 接收链路健康度：来自心跳 status.good / get_status.good
    goodSource: '',       // 'heartbeat' | 'get_status' —— 便于诊断"这条判断从哪来"
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,      // 当前是否处于"已告警"状态（边沿触发，避免刷屏）
    reason: '',
    implementation: null,
  };

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.lastPacketAt = Date.now();
    snowlumaHealth.lastPacketKind = String(kind ?? '');
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    snowlumaHealth.good = good;
    snowlumaHealth.goodSource = source;
    snowlumaHealth.goodError = '';
    snowlumaHealth.goodCheckedAt = Date.now();
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明确自报** good=false 才算"确认坏了"（接收链路）。
    // 「静默」只能说明连它的进程/WS 都没动静了 —— 那是**另一个**故障面，措辞必须分开。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，'
        + '消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），并考虑升级 SnowLuma。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包（连 30 秒一次的心跳都没有）。`
        + '这说明 SnowLuma 的 OneBot 服务/进程本身可能已经卡住或不在了，而不只是收不到 QQ 数据；'
        + '请直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只读 snowlumaHealth.connected（由 bot 的 open/close 维护），**不要**在这里引用
      // `bot`：它在本闭包里声明得晚得多（`const`，TDZ），一旦有人把本函数提前调用就会
      // 抛 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
      mode: cfg.onebot?.mode || 'ws-reverse',
      preset: cfg.onebot?.preset || '',
      implementation: activeOneBotClient?.peerImplementation || snowlumaHealth.implementation || null,
    };
  }

  // ── 接线体检快照（控制台顶部那排灯的数据源）─────────────────────────────
  // 15 秒缓存：控制台会轮询，端口探活不能每次请求都打一遍。
  let healthCache = { at: 0, data: null };
  async function healthSnapshot() {
    if (healthCache.data && Date.now() - healthCache.at < 15000) return healthCache.data;
    const data = await collectHealth({
      cfg,
      root: ROOT,
      codeRoot: CODE_ROOT,
      dataDir: path.join(ROOT, 'data'),
      stateDir: STATE_DIR,
      dshReady,
      antigravityCliReady: antigravityCli.getSummary().ready,
      onebot: snowlumaHealthSnapshot(),
      snowluma: snowlumaHealthSnapshot(),
      localDrawEnabled: localDrawService.enabled,
      toolHealth: runtimeOps.toolHealth.snapshot(),
      privacyLock: runtimeOps.privacyLock.status(),
    });
    healthCache = { at: Date.now(), data };
    return data;
  }

  /** 边沿触发地告警/恢复，避免每轮探测都刷一行日志。 */
  function reportSnowlumaHealth() {
    const snap = snowlumaHealthSnapshot();
    if (snap.degraded && !snowlumaHealth.degraded) {
      snowlumaHealth.degraded = true;
      snowlumaHealth.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康：${snap.hint}`);
      log('   这不是桥接的问题：桥接没有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 里搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && snowlumaHealth.degraded) {
      snowlumaHealth.degraded = false;
      snowlumaHealth.reason = '';
      log('✅ SnowLuma 上游已恢复正常（good≠false 且事件包在流动）');
    }
  }

  /**
   * 问一次 SnowLuma 的 `get_status`：账号在不在线、它自评的接收链路是否健康。
   *
   * ⚠️ 必须用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    从它身上取 good 会永远拿到 undefined（而且不会报错，见上方长注释）。
   *    这里只是**兜底轮询**：主路径是每 30 秒一次的心跳（免费，见 onEvent）。
   */
  async function pollSnowlumaStatus() {
    try {
      if (activeOneBotClient && (activeOneBotClient.isConnected || cfg.onebot?.httpUrl)) {
        const statusData = await activeOneBotClient.getStatus({ timeoutMs: 8000 });
        noteReceiveHealth(statusData?.good, 'get_status');
        if (typeof statusData?.online === 'boolean') snowlumaHealth.accountOnline = statusData.online;
      } else {
        const httpUrl = String(cfg.onebot?.httpUrl || cfg.snowluma?.httpUrl || '').trim().replace(/\/+$/, '');
        if (httpUrl) {
          const token = String(cfg.onebot?.httpAccessToken || cfg.onebot?.accessToken || cfg.snowluma?.accessToken || '').trim();
          const res = await fetch(`${httpUrl}/get_status`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: '{}',
            signal: AbortSignal.timeout(8000),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok || body.status !== 'ok') {
            snowlumaHealth.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
          } else {
            noteReceiveHealth(body.data?.good, 'get_status');
            if (typeof body.data?.online === 'boolean') snowlumaHealth.accountOnline = body.data.online;
          }
        }
      }
    } catch (error) {
      snowlumaHealth.goodError = error?.message ?? String(error);
    }
    snowlumaHealth.goodCheckedAt = Date.now();
    reportSnowlumaHealth();
  }

  /**
   * 搜索余额看护：每 30 分钟查一次 DeepSeek 余额，掉到 1 元以下就喊人。
   *
   * 为什么必须做：搜索按成功请求计费（5 元 / 1000 次）。余额见底时接口回 402，
   * 整条链**静默退到 Bing** —— 群里看不出来，只有答案悄悄变差。
   * 2026-11-06 就是因为没有任何提醒，8 块钱被评测脚本花完才发现。
   *
   * 同一条提醒 6 小时内不重复（避免刷屏）；查不到余额只记日志，不影响任何功能。
   */
  const SEARCH_BALANCE_WARN_YUAN = 1;
  const SEARCH_BALANCE_INTERVAL = 30 * 60 * 1000;
  const SEARCH_BALANCE_WARN_GAP = 6 * 3600 * 1000;
  let lastSearchBalanceWarnAt = 0;
  let searchBalanceCheckedOnce = false;

  function startSearchBalanceWatch() {
    const check = async () => {
      try {
        const balance = await fetchSearchBalance(loadSearchConfig(ROOT));
        if (!Number.isFinite(balance.total)) return;
        if (!searchBalanceCheckedOnce) {
          searchBalanceCheckedOnce = true;
          // 启动后首检留一行，便于确认看护真的在跑（之后只在告警时说话）
          log(`[search] 余额看护已就绪：当前 ${balance.total.toFixed(2)} 元，告警阈值 ${SEARCH_BALANCE_WARN_YUAN} 元/每 ${SEARCH_BALANCE_INTERVAL / 60000} 分钟查一次`);
        }
        if (balance.total > SEARCH_BALANCE_WARN_YUAN) return;
        if (Date.now() - lastSearchBalanceWarnAt < SEARCH_BALANCE_WARN_GAP) return;
        lastSearchBalanceWarnAt = Date.now();
        log(`[search] ⚠️ 搜索余额只剩 ${balance.total.toFixed(2)} 元：低于 1 元后接口回 402，搜索会自动退到 Bing（质量下降但不报错）`);
        void sendToQQ(
          `private:${cfg.ownerQQ}`,
          `主人，搜索的余额只剩 ${balance.total.toFixed(2)} 元啦。再低下去搜到的就是 Bing 的二手货了，记得充一点。`
        ).catch(() => {});
      } catch (error) {
        // 查不到余额不该影响任何功能，静默记一行就够
        log(`[search] 余额检查失败（不影响使用）：${error?.message ?? error}`);
      }
    };
    setTimeout(() => { void check(); }, 60 * 1000).unref?.();
    setInterval(() => { void check(); }, SEARCH_BALANCE_INTERVAL).unref?.();
  }

  let agyResetWatch = null;
  function startAgyResetWatch() {
    if (isDsh || typeof createAgyResetWatch !== 'function') return null;
    const watch = createAgyResetWatch({
      stateDir: STATE_DIR,
      getConfig: () => ({
        enabled: cfg.antigravityCli?.resetBroadcastEnabled !== false,
        includeAnnounced: cfg.antigravityCli?.resetBroadcastIncludeAnnounced !== false,
        groupEnabled: cfg.antigravityCli?.resetBroadcastGroupEnabled !== false,
        privateEnabled: cfg.antigravityCli?.resetBroadcastPrivateEnabled !== false,
        sources: cfg.antigravityCli?.resetBroadcastSources,
        groupId: cfg.antigravityCli?.resetBroadcastGroupId || String(cfg.allow?.groups?.[0] || '').trim(),
        ownerQQ: cfg.antigravityCli?.resetBroadcastOwnerQQ || String(cfg.ownerQQ || '').trim(),
        intervalMinutes: cfg.antigravityCli?.resetBroadcastIntervalMinutes || 20,
        proxyUrl: cfg.antigravityCli?.proxyUrl || ''
      }),
      isMuted: (groupId) => shouldBlockSilentReply(`group:${groupId}`),
      sendGroupMessage: async (groupId, msg) => {
        if (!snowlumaHealth.connected) return false;
        const targetKey = `group:${groupId}`;
        await sendToQQ(targetKey, msg);
        if (!lastSendSucceeded(targetKey)) return false;
        if (currentMode === 'reserved2') {
          try { recordSentMessagesV2(targetKey, [msg]); } catch {}
        }
        appendActivity(`[额度重置播报] 已发往 ${targetKey}`);
        return true;
      },
      sendPrivateMessage: async (ownerQQ, msg) => {
        if (!snowlumaHealth.connected) return false;
        const targetKey = `private:${ownerQQ}`;
        await sendToQQ(targetKey, msg);
        if (!lastSendSucceeded(targetKey)) return false;
        if (currentMode === 'reserved2') {
          try { recordSentMessagesV2(targetKey, [msg]); } catch {}
        }
        appendActivity(`[额度重置播报] 已发往 ${targetKey}`);
        return true;
      },
      log
    });
    watch.start();
    agyResetWatch = watch;
    return watch;
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延后一点，避免与启动时的连接/自愈抢时序
    setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 边沿告警的兜底心跳：主信号（心跳 status.good）到达时会立刻评估，这里只防"心跳也没了"
    setInterval(reportSnowlumaHealth, 30_000);
  }

  function isProtectedMemberQQ(qq) {
    const s = String(qq ?? '').trim();
    if (!/^\d+$/.test(s)) return false;
    if (cfg.ownerQQ && s === String(cfg.ownerQQ)) return true;
    const altQQs = Array.isArray(cfg.ownerAltQQs) ? cfg.ownerAltQQs.map(String) : [];
    if (altQQs.includes(s)) return true;
    if (typeof selfUserId !== 'undefined' && selfUserId && s === String(selfUserId)) return true;
    return false;
  }

  function blockGroupMemberAndSync({ userId, nickname = '', groupId = '', category = 'abuse', reason = '明显辱骂', source = 'auto-rule', excerpt = '' } = {}) {
    const uidStr = String(userId ?? '').trim();
    const uidNum = Number(uidStr);
    if (!/^\d+$/.test(uidStr) || !Number.isSafeInteger(uidNum) || uidNum <= 0) {
      return { ok: false, error: '无效 QQ 号' };
    }
    if (isProtectedMemberQQ(uidStr)) {
      return { ok: false, error: '管理员或机器人本人不可屏蔽' };
    }
    if (botPeerTracker?.isBotPeer?.(uidStr, cfg.botPeers || {})) {
      return { ok: false, error: '同伴机器人不触发自动屏蔽' };
    }

    const currentMembers = Array.isArray(cfg.deny?.members) ? cfg.deny.members.map(String) : [];
    const alreadyBlocked = currentMembers.includes(uidStr);
    if (!alreadyBlocked) {
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const prevMembers = Array.isArray(file.deny?.members) ? file.deny.members : [];
      const nextMembers = [...new Set([...prevMembers.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)), uidNum])];
      file.deny = {
        private: Array.isArray(file.deny?.private) ? file.deny.private : (cfg.deny?.private ?? []),
        groups: Array.isArray(file.deny?.groups) ? file.deny.groups : (cfg.deny?.groups ?? []),
        members: nextMembers
      };
      atomicWriteJson(configFile, file);
      if (!cfg.deny || typeof cfg.deny !== 'object') cfg.deny = { private: [], groups: [], members: [] };
      cfg.deny.members = nextMembers;
    }

    const record = recordMemberBlocked(STATE_DIR, {
      userId: uidStr,
      nickname,
      groupId,
      category,
      reason,
      source,
      excerpt
    });

    if (!alreadyBlocked) {
      const whoText = nickname && nickname !== uidStr ? `${nickname}(${uidStr})` : uidStr;
      log(`🛡️ [自动屏蔽] 群 ${groupId || '-'} 成员 ${whoText} 因「${reason}」已加入成员黑名单（${source}）`);
      appendActivity(`🛡️ [自动屏蔽] ${groupId ? `group:${groupId} ` : ''}${whoText} · ${reason}${excerpt ? `：「${String(excerpt).slice(0, 60)}」` : ''}`);
      if (cfg.ownerQQ && cfg.security?.autoBlockNotifyOwner !== false) {
        const notice = formatOwnerAutoBlockNotice({ userId: uidStr, nickname, groupId, reason, source, excerpt });
        void sendToQQ(`private:${cfg.ownerQQ}`, notice).catch((err) => {
          log(`⚠️ 自动屏蔽私聊通知管理员失败: ${err?.message ?? err}`);
        });
      }
    }

    return { ok: true, alreadyBlocked, record, denyMembers: cfg.deny?.members ?? [] };
  }

  function unblockGroupMemberAndSync(userIdRaw, { operator = 'console' } = {}) {
    const uidStr = String(userIdRaw ?? '').trim();
    if (!/^\d+$/.test(uidStr)) return { ok: false, error: '无效 QQ 号' };
    const configFile = path.join(ROOT, 'config.json');
    const file = readConfigObject(configFile);
    const prevMembers = Array.isArray(file.deny?.members) ? file.deny.members : [];
    const hadInFile = prevMembers.some((x) => String(x).trim() === uidStr);
    const nextMembers = prevMembers
      .map((x) => Number(String(x).trim()))
      .filter((n) => Number.isFinite(n) && String(n) !== uidStr);
    file.deny = {
      private: Array.isArray(file.deny?.private) ? file.deny.private : (cfg.deny?.private ?? []),
      groups: Array.isArray(file.deny?.groups) ? file.deny.groups : (cfg.deny?.groups ?? []),
      members: nextMembers
    };
    atomicWriteJson(configFile, file);
    if (!cfg.deny || typeof cfg.deny !== 'object') cfg.deny = { private: [], groups: [], members: [] };
    cfg.deny.members = nextMembers;

    const recordChanged = recordMemberUnblocked(STATE_DIR, uidStr);
    if (hadInFile || recordChanged) {
      log(`🔓 [解除屏蔽] 已将成员 ${uidStr} 从成员黑名单移除（来源：${operator}）`);
      appendActivity(`🔓 [解除屏蔽] 成员 ${uidStr} 已解除屏蔽（${operator}）`);
    }
    return { ok: true, removed: hadInFile || recordChanged, denyMembers: nextMembers };
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    // 控制台鉴权：优先用 config.consoleToken，未配置则自动生成并持久化，不再默认无鉴权。
    // 使用 let 以便控制台内手动修改令牌后热更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    activeConsoleToken = consoleToken;
    // 令牌必须非空才继续。下面鉴权处原来的写法是「令牌为空 ⇒ return true（放行）」，
    // 注释写着"启动时已自动生成并持久化"—— 等于承认那一行不可达，可它是一条**失败开放**的分支：
    // 一旦真的空了（写盘异常被吞、以后新增"关闭鉴权"之类的配置），控制台上那些
    // 改配置 / 发消息 / 读聊天记录的接口会变成完全免鉴权，而 Host 白名单只挡跨机访问、
    // 挡不住本机进程。这里改成失败关闭：宁可启动时报错，也不要静默开着一个无鉴权的管理 API。
    if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
    if (!tokenValid && configuredToken) log(`控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌`);
    if (!configuredToken) log(`控制台未配置 consoleToken，已自动生成：${String(consoleToken).slice(0, 6)}…（完整值保存在 state/console-token）`);
    // 分层记忆：启动就把实例建好，让后台预建索引在 8 秒后自己跑，
    // 别让第一次唤醒多等 0.8 秒（失败就退回懒加载，不影响启动）。
    try { layeredShadow = createLayeredShadow({ root: ROOT, log }); } catch { /* 懒加载兜底 */ }
    // 二代会话级隔离：MCP 工具调用时若带 x-agent-token，则必须匹配该会话的 agentToken。
    // 控制台/管理端请求不带此头，仍走 consoleToken 管理通道。
    //
    // 定长比较：会话令牌同样是凭据，`===` 会在首个不同字符处短路，本机进程理论上
    // 可用响应时延逐字节试探。与控制台令牌（见下方 timingSafeEqual）保持一致。
    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    const agentTokenOk = (key, token) => {
      const canonical = canonicalV2Key(key);
      const st = socialV2.conversations.get(canonical ?? key);
      return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
    };
    /**
     * 令牌是否匹配**任意**一个活跃二代会话。
     *
     * 用途是集中式纵深防御（见下方 x-agent-call 关卡）：各端点自己那套
     * `if (x-agent-token && !agentTokenOk(key, token))` 把关的是「这个令牌能不能动这个
     * 会话」；这里把关的是「这到底是不是一次智能体调用」。两层都需要，因为前者在
     * 端点漏写时会整个失效。
     */
    const isLiveAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return false;
      for (const st of socialV2.conversations.values()) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return true;
      }
      return false;
    };
    // 二代会话工具必须仍命中当前模式的白名单/准入；避免白名单移除后旧 agentToken 继续读状态。
    const v2SessionAllowed = isSessionAllowedInCurrentMode;
    // ── 控制台路由表（2026-11-09 试优化，绞杀者模式）──────────────────────
    // 建表+注册一次，派发在下方全部闸门之后（见「路由表派发」注释）。
    // 依赖显式点名，不靠闭包——这是往 src/api/<组>-routes.js 拆分的接口边界。
    const apiRouter = createRouteTable();
    registerMemewikiRoutes((spec) => apiRouter.add(spec), { memewiki, log });
    // ── 控制台路由表主体（2026-11-09 抽离到 src/api/console-routes.js）──────
    // 稳定依赖走 deps 解构；可变依赖（let 且会重赋值）由 dispatch 的 live getter 实时取值。
    registerConsoleRoutes((spec) => apiRouter.add(spec), {
      edition, normalizeAntigravityCliConfig, creditLedger, openCodeGoLedger, antigravityCli, syncAgyResetTargets: () => agyResetWatch?.syncTargets?.(), initialPrompts, initialPromptMaxChars, canonicalV2Key, setInitialPrompt, log, tokenLedger, geminiClient, registerSystemRoutes,
      priceTable, cfg, fs, path, ROOT, CODE_ROOT, silenceJudge, trafficGuard, botPermissions, sharedMemory, openAiCompat, genericAdapter, channelManager, readRoleState, socialV2, snowlumaHealthSnapshot,
      readActivityTail, healthSnapshot, unwrap, api, normalizeModeInput, VALID_MODES, readJsonSafe, STATE_DIR,
      atomicWriteJson, cleanupSocialForModeChange, clearAllSocialV2Timers, drainAllPromptQueues, reconcileSessionPolicies, setupSleepTimerV2, scheduleProactiveCheckV2, sanitizeRoleName,
      writeRoleState, roleSummaries, ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES, validateRoleName, roleFilePath, readRoleContent, roleWarnings,
      roleCharStats, roleSectionReport, applyRoleInjectLimit, readConfigObject, validateRoleContent, writeRoleContent, knownPresetName, PRESET_NAMES,
      readPresetPromptText, presetPromptWarnings, presetStatus, installedPresetYaml, renderPresetPromptYaml, backupPresetFile, atomicWriteText, presetSourceYaml,
      listPresetBackups, PRESET_BACKUP_DIR, extractPresetPrefix, presetPromptBlockers, upsertStyleProfile, saveStyleProfilesStore, styleWindows, queueSlangTask,
      runStyleExtraction, pending, normalizeOwnerQQ, REASONING_EFFORT_OPTIONS, withTimeout, fetchModelCatalog, modelCatalogErrorLogged, getCreditOverview,
      getModelListWithRates, REASONING_EFFORT_DEFAULT, normalizeReasoningEffort, isSingDaemonAlive, SING_DAEMON_PORT, SING_DAEMON_PYTHON, probeSingDaemonIdentity, startSingDaemon,
      stopSingDaemon, manualDirCommand, hardenStateDirAcl, SENSITIVE_RE, allowed, modeAllowed, escapeCqText, redactKnownTokensOnly,
      bot, text, enterActive, leaveActive, social, flushSummaries, currentRoleHintV2, getSocialV2State,
      ensureSession, deliverPrompt, appendActivity, refreshAllDefaultWakeConfigsV2, saveSocialV2State, sessionPromises, stopRetiredSessionWork, sessionModels,
      modelAppliedSessions, reverse, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions,
      forgetAgentToken, seenForwardIds, saveState, pendingWakeKeys, clearAllPendingWakeLeases, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount,
      SOCIAL_V2_FILE, agentTokenOk, v2SessionAllowed, v2ToolEnabled, computeWakeSafetyV2, syncStickerLibrary, stickerEnabled, selfIdentityTextV2,
      currentRoleHint, scheduledWakeProbability, replyTimingV2, formatMemoryV2, formatParticipationV2, buildStickerContext, buildStickerStrategyHint, voiceLibrary,
      voiceCfg, localDrawService, noteModelMessagesV2, readThroughSeqV2, requestedReadThroughSeqV2, isSleepingConfigV2, preSleepWaitBlockedV2, settlePreSleepQuietV2,
      acknowledgeMessagesV2, runMindAfterResponse, ensureWakeableV2, pickWakeTriggersV2, normalizeSpeakerIdsV2, cancelReplyCheckV2, sendWakePromptV2, shouldBlockSilentReply,
      computeGapsV2, sendMessagesV2, recordSentMessagesV2, noteMindAfterToolSend, scheduleReplyCheckV2, findCjkSpaceWarning, findSplitBoundaryWarning, resolveReplyTargetV2,
      matchStickerByEmotion, sendStickerV2, getRecentStickerIds, assertGroupMember, captureSendGuard, getStickerImageData, safeFetchBuffer, MAX_MEDIA_BYTES, acceptImageBuffer,
      mimeFromBuffer, mimeFromUrl, toModelMedia, applyStickerNoteV2, setStickerRemarkV2, DEFAULT_TTS_CONFIG, PRESET_VOICES, synthesizeSpeech,
      sendVoiceV2, voiceBudgetCheck, voiceBudgetCommit, recordVoiceSentV2, ensureSingDaemonReady, singSong, saveNeteaseCookie, getNeteaseCookie,
      resolveVoicePathForV2, inspectAudio, describeAudio, sendVoiceForV2, truncateText, collectStickerV2, formatStickerList, syncWhaleMemesSafe,
      botPeerTracker, roomService, mind, image, jimengService, flowService, loadStickerStore, STICKER_FILE, saveStickerStoreSafe,
      activeWaits, ACTIVE_WAIT_LEASE_MS, activeWaitControllers, suggestQuietMsV2, isHighPriorityPreemptMessage, sleep, looksLikeUnfinished, readToolLog,
      TOOL_LOG_FILE, readFeedbackEntries, FEEDBACK_FILE, feedbackTimes, appendFeedbackEntry, resolveReplyInfo, formatForwardResponse, fetchMediaData,
      onebotHttpAction, appendMemoryV2, addInnerThought, getMindState, updateMood, memewiki, isBilibiliUrl, fetchBilibiliContent,
      formatBilibiliForModel, resolveFfmpeg, fetchBilibiliStreamInfo, extractVisionPack, DEFAULT_FRAME_COUNT, isDouyinUrl, fetchDouyinContent, isXiaohongshuUrl,
      fetchXhsNote, safeFetch, webSearch, enhanceDrawPromptDetailed, resolveRefImageFromMessage, detectExternalCharacter, fetchCharacterArt, drawJobs,
      getCharacterLora, findMessageMedia, grabGameShot, getDiariesList, hybridMemory, memoryAdapter, setCrossMemoryEnabled, memoryStore, createLayeredShadow,
      triggerMemoryBackfill, clearInnerThoughts, getDiaryContent, generateDailyDiary, ACTIVITY_LOG, runWorkerPrompt, ROLES_DIR, cancelPendingEntry,
      queued, queuedHintAt, drainPromptQueue, messageMediaStore, styleExtractionCooldowns, cancelSocialTimers, clearSocialV2Timers, DSH_CONTROL_TIMEOUT_MS,
      cancelAllSocialTimers, CONVERSATION_TOKENS, KNOWN_AGENT_TOKENS, releaseLock, scheduleWakeV2, interruptActiveWaitV2,
      syncSocialLoopTimer, STYLE_PROFILE_STATUS, parseTargetKey, resolveVoicePathForOperator, resolveAudioProcessing,
      verifyVoiceMessageSent, listAudioFiles, unquoteJsonString, createCoreSlot, runPreSendGuardV2, runtimeOps,
      collectUnseenSpeakerHints, rotateSessionWithSummary, rotationState,
      blockGroupMemberAndSync, unblockGroupMemberAndSync, syncRecordsWithDenyMembers, loadMemberBlockRecords, privateLeakBlockedForSend,
      analyzeStickerImage, resolveStickerRetagTarget,
      instanceIdentity, HOLD_FILE, sendReceiptGuard
    });

    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
        return;
      }
      const SECURITY_HEADERS = {
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; media-src 'self' blob: data:;",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      };
      const sendJson = (obj, status = 200) => {
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      const readRawBody = () => new Promise((resolve, reject) => {
        const MAX_BODY_BYTES = 1_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '请求体过大（超过 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '请求体过大（超过 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(Buffer.concat(chunks));
        });
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      const readBody = async () => {
        const rawBuf = await readRawBody();
        const data = rawBuf.toString('utf8');
        if (!data.trim()) return {};
        let parsed;
        try { parsed = JSON.parse(data); } catch {
          const err = new Error('请求体必须是合法 JSON');
          err.statusCode = 400;
          throw err;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求体必须是 JSON 对象');
          err.statusCode = 400;
          throw err;
        }
        return parsed;
      };
      // PWA 桌面应用清单与图标（无需令牌，供手机浏览器/添加到主屏幕无缝加载）
      if (req.method === 'GET' && url.pathname === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', ...SECURITY_HEADERS });
        try {
          res.end(fs.readFileSync(path.join(CODE_ROOT, 'public', 'manifest.json'), 'utf8'));
        } catch {
          res.end('{}');
        }
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/icon.png' || url.pathname === '/apple-touch-icon.png' || url.pathname === '/favicon.ico')) {
        let iconBuf = null;
        for (const p of [
          path.join(CODE_ROOT, 'public', 'icon.png'),
          path.join(CORE_ROOT, 'public', 'icon.png'),
          path.join(CODE_ROOT, 'assets', 'icon.png'),
        ]) {
          try {
            if (fs.existsSync(p)) { iconBuf = fs.readFileSync(p); break; }
          } catch {}
        }
        if (iconBuf) {
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': iconBuf.length, ...SECURITY_HEADERS });
          res.end(iconBuf);
        } else {
          res.writeHead(204, SECURITY_HEADERS);
          res.end();
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/channels/qqbot/webhook') {
        await channelManager.handleQqOfficialWebhook(req, res, readRawBody, sendJson);
        return;
      }
      // Host 头校验（DNS rebinding 硬化）：控制台只监听 127.0.0.1，因此合法请求的 Host
      // 只可能是 127.0.0.1 / localhost / [::1] 加本端口。攻击者用一个 TTL=0 的域名解析到
      // 127.0.0.1 时，浏览器会把 evil.com:3100 当作同源，Origin 校验随之失效；卡住 Host
      // 这一层后，这类请求在进入任何业务分支之前就被拒掉。
      // 反代/端口转发场景会被一并拒绝——这是有意的（要远程访问请用 SSH 隧道并自行承担）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**实际绑定端口**而不是配置值：测试夹具用 consolePort: 0 让系统分配端口，
      // 配置里那个 0 不是请求里的 Host 端口。请求必然发生在 listen 之后，所以这里拿得到。
      const boundPort = server.address()?.port ?? port;
      const isLoopbackHost = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(hostHeader.toLowerCase());
      const isValidIpv4Host = (h, p) => {
        const m = String(h || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d+)$/);
        return Boolean(m && Number(m[5]) === p && [m[1], m[2], m[3], m[4]].every((o) => Number(o) <= 255));
      };
      // 允许带正确端口的局域网/本机真实 IP，拒绝域名（防 DNS rebinding，返回 HTTP 421）与错误端口
      const isLanIpHost = isValidIpv4Host(hostHeader, boundPort)
        || new RegExp(`^\\[[0-9a-fA-F:]+\\]:${boundPort}$`).test(hostHeader);
      if (!isLoopbackHost && !isLanIpHost) {
        sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环或局域网 IP 访问` }, 421);
        return;
      }
      // 控制台鉴权：所有请求需带 x-console-token、?token= 或 consoleToken Cookie
      // 定长比较：`!==` 会在第一个不同的字符处短路，理论上可被本机进程用响应时延逐字节试探。
      // 令牌是 192 bit 随机值且只监听回环，所以这是纵深防御而非在野漏洞。
      const cookieMatch = String(req.headers.cookie ?? '').match(/(?:^|;\s*)consoleToken=([^;]+)/);
      const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : '';
      const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? cookieToken ?? '');
      const tokenMatches = (() => {
        if (!consoleToken) return false; // 上面已拒绝空令牌；真出现也只许失败关闭，绝不 return true
        const a = Buffer.from(suppliedToken, 'utf8');
        const b = Buffer.from(consoleToken, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
      })();
      // 网易云二维码免鉴权直出（供控制台 <img> 标签直接渲染）
      if (req.method === 'GET' && url.pathname === '/api/sing/netease/qr-img') {
        const key = url.searchParams.get('key');
        if (!key) { sendJson({ ok: false, error: '缺少 key 参数' }, 400); return; }
        try {
          const qrRes = await fetch(`http://127.0.0.1:3500/login/qr/create?key=${encodeURIComponent(key)}&qrimg=true&timestamp=` + Date.now());
          const qrData = await qrRes.json();
          const base64Data = (qrData?.data?.qrimg || '').replace(/^data:image\/png;base64,/, '');
          const imgBuffer = Buffer.from(base64Data, 'base64');
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': imgBuffer.length,
            'Cache-Control': 'no-cache, no-store',
            ...SECURITY_HEADERS
          });
          res.end(imgBuffer);
        } catch (e) {
          sendJson({ ok: false, error: e.message }, 500);
        }
        return;
      }

            // 静态媒体与动画资源免鉴权直接访问（方便本地浏览器与控制台直接播放试听、动画渲染）
      let staticDecodedPath = '';
      try { staticDecodedPath = decodeURIComponent(url.pathname); } catch {}
      if ((req.method === 'GET' || req.method === 'HEAD') && staticDecodedPath && /^\/(?:[^\0]+)\.(?:mp3|wav|ogg|png|jpg|jpeg|gif|webm|webp|json|css|js)$/i.test(staticDecodedPath)) {
        const relPath = staticDecodedPath.replace(/^\/+/, '');
        let targetPath = '';
        for (const pubBase of [path.join(CODE_ROOT, 'public'), path.join(CORE_ROOT, 'public')]) {
          const pubRoot = pubBase + path.sep;
          const cand = path.normalize(path.join(pubBase, relPath));
          if (cand !== pubBase && !cand.startsWith(pubRoot)) {
            sendJson({ ok: false, error: '非法路径' }, 403);
            return;
          }
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { targetPath = cand; break; }
        }
        if (targetPath) {
          const ext = path.extname(targetPath).toLowerCase();
          const mimeMap = {
            '.mp3': 'audio/mpeg',
            '.wav': 'audio/wav',
            '.ogg': 'audio/ogg',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webm': 'video/webm',
            '.webp': 'image/webp',
            '.json': 'application/json; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8'
          };
          res.writeHead(200, {
            'content-type': mimeMap[ext] || 'application/octet-stream',
            'content-length': fs.statSync(targetPath).size,
            ...SECURITY_HEADERS
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(targetPath).pipe(res);
          return;
        }
      }
      // 通用标准 Webhook & Satori v1 回调接口（各自独立 Token / 来源校验，不受控制台 Cookie 限制）
      if (req.method === 'POST' && url.pathname === '/api/generic/v1/message') {
        await genericAdapter.handleHttpMessage(req, res, url, readBody, sendJson);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/channels/satori/webhook') {
        await channelManager.handleSatoriWebhook(req, res, readBody, sendJson);
        return;
      }
      if (consoleToken && !tokenMatches) {
        if (req.method === 'GET' && url.pathname === '/') {
          const tokenFailed = url.searchParams.has('token');
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TealBridge 青桥 · 输入访问令牌</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f7f5f0;color:#1f1e1d;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}.card{background:#fff;border:1px solid rgba(0,0,0,.12);border-radius:14px;padding:24px;max-width:440px;width:100%;box-shadow:0 8px 28px rgba(0,0,0,.06)}h2{margin:0 0 8px;font-size:18px}p{margin:0 0 14px;font-size:13px;color:#5c5852;line-height:1.6}input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #ccc;border-radius:8px;font-size:13px;margin-bottom:12px}button{width:100%;padding:10px 14px;border:0;border-radius:8px;background:#d97757;color:#fff;font-size:14px;font-weight:600;cursor:pointer}.warn{color:#b42318;font-size:12.5px;margin-bottom:10px}</style></head><body><div class="card"><h2>🔑 请输入 TealBridge 控制台令牌</h2>${tokenFailed ? '<div class="warn">刚才携带的令牌已失效或已更换，已自动清除旧缓存。</div>' : ''}<p>如果在 IDE 或浏览器里直接刷新裸网址、或者刚重启过桥接，需要输入本次运行生成的令牌（可在终端日志或 <code>DATA_DIR/state/console-token</code> 查看，也可以从桌面端点击「打开控制台」免填直达）。</p><form id="f"><input id="tok" type="password" placeholder="粘贴 console-token..." autocomplete="off" autofocus><button type="submit">进入控制台</button></form></div><script>(function(){var failed=${tokenFailed ? 'true' : 'false'};if(failed){try{localStorage.removeItem('consoleToken');sessionStorage.removeItem('tbTokTried');}catch(e){}}else{try{var s=localStorage.getItem('consoleToken');var tried=sessionStorage.getItem('tbTokTried');if(s&&!tried){sessionStorage.setItem('tbTokTried','1');location.replace('/?token='+encodeURIComponent(s));return;}}catch(e){}}document.getElementById('f').addEventListener('submit',function(ev){ev.preventDefault();var v=document.getElementById('tok').value.trim();if(!v)return;try{localStorage.setItem('consoleToken',v);sessionStorage.removeItem('tbTokTried');}catch(e){}location.href='/?token='+encodeURIComponent(v);});})();</script></body></html>`);
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      if (url.searchParams.has('token') && tokenMatches) {
        res.setHeader('Set-Cookie', `consoleToken=${encodeURIComponent(suppliedToken)}; Path=/; SameSite=Strict; Max-Age=31536000`);
      }
      // 智能体调用隔离（集中关卡）。
      //
      // 背景：控制台令牌是「管理端全权」，会话令牌是「只能动自己这个会话」。MCP 工具进程
      // 两者都持有，所以「这次请求到底是智能体发的还是管理端发的」必须由请求自己声明。
      // 各端点用 `if (x-agent-token && !agentTokenOk(...))` 做会话绑定校验，但那个写法在
      // **头缺失时整条跳过** —— 而头缺失恰恰是模型没传 token 时的自然结果
      // （旧版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了这个头）。
      // 于是「漏传令牌」不是被拒绝，而是**升级成控制台全权**：典型的 confused deputy。
      //
      // 现在 MCP 端一律带上 x-agent-call: 1；带了令牌就必须命中某个活跃会话，
      // 端点自己漏写校验也不会退回管理端。
      //
      // 但「没带令牌」的智能体调用不能一律拒绝：closed-agent（管理员私聊）模式下模型
      // 本来就**没有**会话令牌（令牌只在 reserved2 的唤醒提示里下发），而 qq_send_group_message
      // / qq_list_groups 等工具必须在这个模式里可用（工具描述写的也是"closed-agent 模式不需要"）。
      // 这些端点各自按模式判定（/api/send/* 只在 closed-agent 放行；/api/images/* 在 reserved2
      // 强制要令牌；/api/status 对智能体调用只回最小对象），所以这里把「无令牌智能体调用」
      // 限制到这条非 v2 会话面；整个 /api/socialV2/ 前缀一概不放——那里的 token 校验全是
      // `if (x-agent-token && …)`，放进来就等于退化成管理端全权（confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        if (hasToken && !isLiveAgentToken(agentToken)) {
          sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
          return;
        }
        if (!hasToken) {
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname === '/api/onebot/safe-read'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/');
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
            return;
          }
        }
      }
      // CSRF / 跨站 Origin 统一防护：所有写操作（排除 GET/HEAD/OPTIONS）必须是 application/json，
      // 且（若带 Origin）必须来自本机控制台、客户端（含 IPv6 [::1]）或局域网同端口页面。
      if (!['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase())) {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin) {
          let originHost = '';
          try {
            originHost = new URL(origin).host.toLowerCase();
          } catch {}
          const clientPort = Number(cfg?.clientPort) || 3199;
          const isOriginAllowed = Boolean(originHost) && (
            [
              `127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`,
              `127.0.0.1:${clientPort}`, `localhost:${clientPort}`, `[::1]:${clientPort}`,
            ].includes(originHost)
            || originHost === hostHeader.toLowerCase()
            || isValidIpv4Host(originHost, boundPort)
            || new RegExp(`^\\[[0-9a-fA-F:]+\\]:${boundPort}$`).test(originHost)
          );
          if (!isOriginAllowed) {
            sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
            return;
          }
        }
      }
      try {
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 模式隔离：带 agent token 的 v2 接口只允许在 reserved2 模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2') {
          sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        const adminOnlyV2Paths = ['/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (req.headers['x-agent-token']) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname === '/api/onebot/safe-read'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/');
          if (!agentAllowed) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
        }
        // 只读降级：风格档案库/表情库在启动时加载失败时，写接口必须**明确失败**。
        // 旧行为是 save 函数里只打一行日志就 return，而接口照样回 {ok:true}：
        // 控制台显示"✅ 已保存"，实际只改在内存里，重启后全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!styleStoreWritable && (url.pathname === '/api/style-profiles'
              || url.pathname === '/api/style-profiles/extract'
              || url.pathname.startsWith('/api/style-profiles/'))) ? '风格档案库'
            : (!voiceOps.stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接` }, 503);
            return;
          }
        }
        // ── 路由表派发（已模块化到 src/api/routes/*.js，共 194 条）─────────────
        // 位置有意放在全部闸门之后（令牌/agent 隔离/CSRF/只读降级都已过）：
        // 进表的路由与原链路由的闸门语义完全一致；下面仅保留静态文件与 404 兜底。
        if (await apiRouter.dispatch(req, res, url, { req, res, url, sendJson, readBody, SECURITY_HEADERS, live: { get initialPromptsWritable() { return initialPromptsWritable; }, set initialPromptsWritable(v) { initialPromptsWritable = v; }, get currentMode() { return currentMode; }, set currentMode(v) { currentMode = v; }, get dshReady() { return dshReady; }, set dshReady(v) { dshReady = v; }, get closedAgentPreset() { return closedAgentPreset; }, set closedAgentPreset(v) { closedAgentPreset = v; }, get lastMode() { return lastMode; }, set lastMode(v) { lastMode = v; }, get roleInjectMaxChars() { return roleInjectMaxChars; }, set roleInjectMaxChars(v) { roleInjectMaxChars = v; }, get styleProfiles() { return styleProfiles; }, set styleProfiles(v) { styleProfiles = v; }, get styleStoreWritable() { return styleStoreWritable; }, set styleStoreWritable(v) { styleStoreWritable = v; }, get state() { return state; }, set state(v) { state = v; }, get modelCatalogInFlight() { return modelCatalogInFlight; }, set modelCatalogInFlight(v) { modelCatalogInFlight = v; }, get modelSelectionEpoch() { return modelSelectionEpoch; }, set modelSelectionEpoch(v) { modelSelectionEpoch = v; }, get stateDirHardened() { return stateDirHardened; }, set stateDirHardened(v) { stateDirHardened = v; }, get consoleToken() { return consoleToken; }, set consoleToken(v) { consoleToken = v; }, get sessionEpoch() { return sessionEpoch; }, set sessionEpoch(v) { sessionEpoch = v; }, get selfDisplayName() { return selfDisplayName; }, set selfDisplayName(v) { selfDisplayName = v; }, get selfUserId() { return selfUserId; }, set selfUserId(v) { selfUserId = v; }, get stickerEntries() { return voiceOps.stickerEntries; }, set stickerEntries(v) { voiceOps.stickerEntries = v; }, get singLastUsedAt() { return voiceOps.singLastUsedAt; }, set singLastUsedAt(v) { voiceOps.singLastUsedAt = v; }, get stickerSyncedAt() { return voiceOps.stickerSyncedAt; }, set stickerSyncedAt(v) { voiceOps.stickerSyncedAt = v; }, get lastForcedAgentStickerSync() { return voiceOps.lastForcedAgentStickerSync; }, set lastForcedAgentStickerSync(v) { voiceOps.lastForcedAgentStickerSync = v; }, get stickerStoreWritable() { return voiceOps.stickerStoreWritable; }, set stickerStoreWritable(v) { voiceOps.stickerStoreWritable = v; }, get layeredShadow() { return layeredShadow; }, set layeredShadow(v) { layeredShadow = v; }, get coreSlot() { return coreSlot; }, set coreSlot(v) { coreSlot = v; } } })) {
          return;
        }
        // 像素小世界（旧鱼缸）2026-11-09 退役：整体换底座 dafeiyu-room（独立服务 127.0.0.1:5200），
        // /fish 页面与 /api/fish-* 接口、/connect 的 fish-park ws 一并下线（旧存档 data/fish-worlds 弃档保留）。
        // 入口已改指新世界：public/console.html 的 openFishWorld 链接 → http://127.0.0.1:5200
        
        if (req.method === 'GET' && /^\/[a-zA-Z0-9_\-\.]+\.(?:mp3|wav|ogg|png|jpg|jpeg|gif|css|js|html)$/i.test(url.pathname)) {
          const safeName = path.basename(url.pathname);
          const targetPath = path.join(CODE_ROOT, 'public', safeName);
          if (fs.existsSync(targetPath)) {
            const ext = path.extname(safeName).toLowerCase();
            const mimeMap = {
              '.mp3': 'audio/mpeg',
              '.wav': 'audio/wav',
              '.ogg': 'audio/ogg',
              '.png': 'image/png',
              '.jpg': 'image/jpeg',
              '.jpeg': 'image/jpeg',
              '.gif': 'image/gif',
              '.css': 'text/css; charset=utf-8',
              '.js': 'application/javascript; charset=utf-8',
              '.html': 'text/html; charset=utf-8'
            };
            res.writeHead(200, {
              'content-type': mimeMap[ext] || 'application/octet-stream',
              'content-length': fs.statSync(targetPath).size,
              ...SECURITY_HEADERS
            });
            fs.createReadStream(targetPath).pipe(res);
            return;
          }
        }
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        sendJson({ ok: false, error: error?.message ?? String(error) }, status);
      }
    });
    // ── 像素小世界 /connect 实时通道（fish-park ws + worldChatReply）2026-11-09 退役 ──
    // 整体换底座 dafeiyu-room 后，"她在游戏里"走 MCP 工具（mcp__dafeiyu__*），
    // 不再走 ws 回话。旧通道整段摘除；世界事件将来要走 QQ 时再按 outguard 纪律新开。
    const host = cfg.consoleHost ?? '127.0.0.1';
    server.listen(port, host, () => {
      const boundPort = server.address()?.port ?? port;
      log(`本地控制台已启动：http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort}`);
    });
    // ── 哈基米直播间（只读，独立端口 3101，独立密钥）────────────────────
    // 只有画面 + 状态 + 留言，没有任何控制接口；3100 控制台永远不对外开。
    if (cfg.games?.pokemon?.live?.enabled) {
      try {
        startPokemonLiveServer({ cfg, root: ROOT, log });
      } catch (error) {
        log(`[live] 直播间未启动：${error?.message ?? error}`);
      }
    }
    // 端口被占用说明已有实例在跑：以 exit 2 退出，守护脚本会识别为"已有实例"而不是无限重启
    server.on('error', (error) => {
      log(`控制台服务错误: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }

  // QQ 发送队列（顺序发送 + 间隔，避免触发频率限制）
  let sendChain = Promise.resolve();
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    const compact = s.replace(/\s+/g, '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (!token) continue;
      if (s.includes(token)) s = s.split(token).join('***');
      if (token.length >= 16) {
        for (let i = 0; i <= token.length - 12; i += 4) {
          const frag = token.slice(i, i + 12);
          if (s.includes(frag)) s = s.split(frag).join('***');
          else if (compact.includes(frag)) return '[已拦截疑似会话令牌片段]';
        }
      }
    }
    return s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  // ── 越界闸（唯一入口，三条发送路径共用）────────────────────────────────
  // sendToQQ（通知+一代回复）/ sendBurstToQQ（一代分条）/ sendMessagesV2（二代正式聊天）
  // 都必须先过这里：群聊文本命中恋人称呼/求爱/独占 → 拦下不发并留痕。
  // 判错一律放行（闸门自身异常也不拦），绝不吞她的话；主人私聊永不拦。
  function boundaryBlockedForSend(key, msg) {
    try {
      if (!String(key || '').startsWith('group:')) return false;
      if (cfg.mind?.boundaryGateEnabled === false) return false;
      const boundary = scanBoundary(msg);
      if (!boundary.block) return false;
      log(`⚠️ [越界闸] 群聊 ${key} 拦下「${boundary.kind}」（命中：${boundary.hit}），原文已留痕不发送`);
      try { mind.ledger.record('decision', { what: 'boundary-block', chatKey: key, kind: boundary.kind, hit: boundary.hit, text: String(msg).slice(0, 120) }); } catch {}
      return true;
    } catch { return false; }
  }

  function getCorePrivateItemsSafe() {
    try {
      coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
      return coreSlot.privateItems?.() || [];
    } catch { return []; }
  }

  function privateLeakBlockedForSend(key, msg) {
    try {
      if (String(key || '').startsWith('private:')) return false;
      if (cfg.security?.privateLeakGuard === false) return false;
      const pool = [];
      const notes = lastPrivateNotes.get(key);
      if (Array.isArray(notes) && notes.length) pool.push(...notes);
      const corePriv = getCorePrivateItemsSafe();
      if (corePriv.length) pool.push(...corePriv);
      if (!pool.length) return false;
      const leak = checkPrivateLeak(msg, pool);
      if (!leak?.leak && !leak?.hit) return false;
      log(`⚠️ [Outguard] 二代出站私密外泄拦截 (${key})：${leak.reason}`);
      try { appendActivity(`${key} 出站消息被拦截（疑似复述私密/私聊内容，重合 ${(Number(leak.score) * 100).toFixed(1)}%）`); } catch {}
      try { mind.ledger.record('decision', { what: 'private-leak-block', chatKey: key, reason: leak.reason, score: leak.score, text: String(msg).slice(0, 120) }); } catch {}
      return true;
    } catch { return false; }
  }

  function sendToQQ(key, msg) {
    const assertSendAllowed = captureSendGuard(key);
    const safeMsg = redactKnownTokensOnly(msg);
    const [kind, id] = key.split(':');
    if (boundaryBlockedForSend(key, safeMsg) || privateLeakBlockedForSend(key, safeMsg)) {
      lastSendFailed.delete(key); // 拦截不算发送失败，别让上一轮的失败标志残留
      return sendChain;
    }
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    for (const part of parts) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
        })
        .catch((error) => {
          lastSendFailed.set(key, true);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
        })
        .then(() => sleep(cfg.sendDelayMs));
    }
    return sendChain;
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 真人式分条发送 ──────────────────────────────────────────────────────
  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超长段落：先按次要标点拆，再按字符硬拆，保证不丢内容、不退回单条长消息。
  // URL 会被当作不可拆分的原子，避免把 https://... 这种整条网页地址拆断。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    // ⚠️ 占位符 \u0000URL<n>\u0000 必须是**不可切开的最小单位**。
    // 早先的实现对超长 token 直接按 safeMax 硬切，会把占位符拦腰截断
    // （如 "\u0000UR" + "L0\u0000"），后面的还原正则 \u0000URL(\d+)\u0000 就匹配不上 →
    // **URL 整条丢失 + 裸 NUL + 字面量 "URL0" 被发进 QQ 消息**（实测 13 个偏移里 5 个损坏）。
    // 这里改成按占位符边界切分，宁可某段略超 max 也绝不切碎占位符。
    const PLACEHOLDER_ANY = /\u0000URL\d+\u0000/;
    const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
    /** 把 token 切成 {text, isPlaceholder} 序列（占位符整体一块，绝不拆） */
    const splitByPlaceholder = (tok) => {
      const parts = [];
      let last = 0;
      let m;
      PLACEHOLDER_ALL.lastIndex = 0;
      while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
        if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
        parts.push({ text: m[0], isPlaceholder: true });
        last = m.index + m[0].length;
      }
      if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
      return parts;
    };
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (const piece of splitByPlaceholder(tok)) {
          // 占位符整块输出；普通文本仍按 safeMax 切
          if (piece.isPlaceholder) { out.push(piece.text); continue; }
          for (let i = 0; i < piece.text.length;) {
            let end = Math.min(i + safeMax, piece.text.length);
            // 绝不在代理对（emoji、部分生僻字）中间下刀：硬切会产生「半个 emoji」，
            // 两个孤立代理各自成为一条 QQ 消息、永远无法再拼回，群友看到的就是乱码方块。
            // 退一格把整个字符让给下一段；若退成空串就不退（safeMax 极小时），
            // 宁可硬切也要保证循环一定前进。逻辑内联在此，函数保持自包含
            // —— test-voice.mjs 会把这个函数的源码单独 eval 出来测。
            if (end < piece.text.length && end - i > 1) {
              const last = piece.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            }
            out.push(piece.text.slice(i, end));
            i += end > i ? end - i : safeMax;
          }
        }
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判断字符是否属于“中文汉字”范围，用于识别空格分句意图。
  // 注意：这里只认汉字，不认中文标点/全角符号，避免“你好， 世界”这种 AI 排版空格被误拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不会主动用空格，因此 AI 回复里的空格视为分条信号。
  // 空格两侧只要有一侧是中文/中文标点，就按分条处理（包括中英文/数字之间的空格）。
  // 注意：该逻辑只用于一代 reserved 的自动转发文本；二代 reserved2 不走这里，二代必须显式用数组分条。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格两侧只要有一侧是汉字，就视为分条信号。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句逻辑：分句权交给 AI。
  // AI 用空格表示“这里要分成下一条消息”，桥接按空格拆条；
  // 不想分条时用标点连接、不加空格即可。单条消息只做 maxReplyChars（默认 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 关闭分条：整条作为一条消息发送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含换行）拆成候选消息；每个候选再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分条发送：与 sendToQQ 共用同一 sendChain，严格顺序；条间随机间隔，
  // 有概率使用长间隔（错落感）；最后一条后不再 sleep。
  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    const assertSendAllowed = captureSendGuard(key);
    const [kind, id] = key.split(':');
    let min, max, longProb = 0, longMin = 0, longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const cfg = socialCfgOrMin;
      min = Math.max(0, Number(cfg.burstIntervalMinMs) || 1000);
      max = Math.max(min, Number(cfg.burstIntervalMaxMs) || min);
      longProb = Math.min(1, Math.max(0, Number(cfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(cfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(cfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const sent = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      // 越界闸：二代正式聊天路径同样过闸，拦下的条不计入 sent（调用方不会补发被闸的话）
      if (boundaryBlockedForSend(key, msg) || privateLeakBlockedForSend(key, msg)) continue;
      const isLast = i === messages.length - 1;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          // 与 sendToQQ 同样的失败记账。少了这一步，调用方 `lastSendSucceeded(key)`
          // 会把「一条都没发出去」当成「我已经说过话了」：刷新 lastActiveMessageAt /
          // lastAiReplyAt 并抑制后续接话，而群里什么都没收到 —— 静默丢回复。
          lastSendFailed.set(key, true);
        });
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        sendChain = sendChain.then(() => sleep(delay));
      }
    }
    return sendChain.then(() => sent);
  }


  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允许正整数 QQ 号，禁止 @all，避免被滥用成 @全体成员
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    let rawMessage = String(message ?? '');
    rawMessage = String(rawMessage ?? '');

    const chatKeyForSend = `${kind}:${id}`;
    // 主动私信防复读（2026-11-10，移植自矩阵庭院 silence-ping 的 2-gram 硬闸）：
    // 只在「刚被主动机会唤醒、还没发出去」的这一条上生效，避免误伤正常接话。
    try {
      const stSend = socialV2.conversations.get(chatKeyForSend);
      if (stSend?.proactiveReplyPending && stSend?.lastProactiveText) {
        const sim = bigramJaccard(rawMessage, stSend.lastProactiveText);
        const threshold = Number(cfg.socialV2?.proactive?.antiEchoThreshold) || 0.72;
        if (sim >= threshold) {
          stSend.proactiveReplyPending = false;
          log(`[主动私信] ${chatKeyForSend} 与上一条主动消息复读度过高（${sim.toFixed(2)}），本条不发送`);
          try { mind?.ledger?.record('decision', { what: 'proactive-echo-block', chatKey: chatKeyForSend, sim }); } catch {}
          saveSocialV2State();
          return { skipped: true, reason: 'proactive-duplicate' };
        }
      }
    } catch {}

    // 护心镜出站（2026-11-10）：模型仍吐出架构自白/后台术语时，替换成兜底台词。
    // 绝不发进群、也不落进记忆；原文只留 120 字审计。
    try {
      if (cfg.personaShield?.enabled !== false && rawMessage) {
        const guard = sanitizeOutbound(rawMessage, {
          fallback: cfg.personaShield?.fallbackReply || undefined,
          // 群聊用完整口径；私聊只拦「她明确否认自己是她」，不拦技术讨论。
          strict: kind === 'group'
        });
        if (guard.hit) {
          log(`[护心镜] 出站拦截（${guard.kind}），已替换为兜底台词 (${chatKeyForSend})`);
          try { mind?.ledger?.record('decision', { what: 'persona-shield-block', chatKey: chatKeyForSend, kind: guard.kind, original: String(message ?? '').slice(0, 120) }); } catch {}
          rawMessage = guard.text;
        }
      }
    } catch {}

    if (botPermissions) {
      const role = (cfg.ownerQQ && String(id) === String(cfg.ownerQQ) && kind === 'private') ? 'owner' : 'member';
      const gid = kind === 'group' ? String(id) : '';
      if (String(atUserId ?? '').trim().toLowerCase() === 'all' || /\[CQ:at,[^\]]*qq=all\b/i.test(rawMessage)) {
        const atAllPerm = botPermissions.checkAction({ action: 'atAll', groupId: gid, role });
        if (!atAllPerm.allowed) throw new Error(atAllPerm.reason || '权限策略已禁止 @ 全体成员');
      }
      if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
        const atPerm = botPermissions.checkAction({ action: 'atMention', groupId: gid, role });
        if (!atPerm.allowed) throw new Error(atPerm.reason || '权限策略已禁止 @ 群友');
      }
      if (rawMessage) {
        const txtPerm = botPermissions.checkAction({ action: 'sendText', groupId: gid, role });
        if (!txtPerm.allowed) throw new Error(txtPerm.reason || '权限策略已禁止发送文本消息');
      }
    }
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    // 全局文本发送限流（2026-11-10）：唯一物理出口在这里，三条发送路径都会经过。
    try {
      await sendLimiter.waitForSlot(chatKeyForSend);
    } catch {}
    if (!bot || typeof bot.call !== 'function') {
      throw new Error('OneBot 客户端未就绪，无法发送消息');
    }
    // 传输与 HTTP 回退由 OneBotClient.call() 内部统一完成（返回值经过 normalizeIncomingOneBotPayload 标准化，调用方仅依赖 message_id）
    return await bot.call(action, params, { timeoutMs: 15000 });
  }

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      let fatigue = 0.1;
      let inertia = 0;
      try {
        const stSleep = mind?.life?.getSleepState?.();
        if (stSleep) {
          fatigue = Number(stSleep.fatigue ?? 0.1);
          inertia = Number(stSleep.inertia ?? 0);
        }
      } catch {}
      const minGap = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 600);
      const maxGap = Math.max(minGap, Number(sendCfg.burstIntervalMaxMs) || 3200);
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        if (useLong) {
          const min = Number(sendCfg.longGapMinMs) || 5000;
          const max = Number(sendCfg.longGapMaxMs) || 10000;
          delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
        } else {
          const nextChars = String(messages[i + 1] || messages[i] || '').length;
          const bioMs = computeExGaussianBubbleDelayMs({ charLen: nextChars, fatigue, inertia, minMs: minGap, maxMs: maxGap });
          delays.push(clampGapV2(bioMs, sendCfg));
        }
      }
    }
    return delays;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    const assertSendAllowed = captureSendGuard(key);
    const [kind, id] = key.split(':');
    const sent = [];
    const skipped = [];
    const failed = [];
    let abortedOnUnknown = false;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (boundaryBlockedForSend(key, msg) || privateLeakBlockedForSend(key, msg)) continue;
      const useReply = i === 0 ? replyToMessageId : null;
      const useAt = i === 0 ? atUserId : null;
      sendChain = sendChain
        .then(async () => {
          if (abortedOnUnknown) {
            skipped.push({ msg, reason: 'aborted-after-unknown-receipt' });
            return;
          }
          assertSendAllowed();
          const preCheck = sendReceiptGuard.checkBeforeSend(key, msg);
          if (preCheck.blocked) {
            skipped.push({ msg, reason: preCheck.reason });
            log(`QQ 发送拦截 (${key}): ${preCheck.reason}`);
            return;
          }
          const r = await onebotSend(kind, id, msg, useReply, useAt);
          const outcome = classifySendOutcome({ result: r, rpcResolvedOk: true });
          sendReceiptGuard.recordOutcome(key, msg, outcome);
          if (r && r.skipped) {
            skipped.push({ msg, reason: r.reason || '' });
            log(`QQ 发送跳过 (${key}): ${r.reason || '未说明'}`);
          } else if (outcome.delivery === 'unknown') {
            abortedOnUnknown = true;
            log(`⚠️ QQ 发送回执未知 (${key}): ${outcome.reason}（已钉死 120s 防双发并中止后续气泡）`);
            const uErr = new Error(`QQ 发送结果未知（${outcome.reason}），未自动重发以防双发`);
            uErr.delivery = 'unknown';
            failed.push(uErr);
          } else if (outcome.delivery === 'not-sent') {
            log(`QQ 发送被拒 (${key}): ${outcome.reason}`);
            const nErr = new Error(`QQ 发送未发出（${outcome.reason}）`);
            nErr.delivery = 'not-sent';
            failed.push(nErr);
          } else {
            sent.push(msg);
          }
        })
        .catch((error) => {
          const errObj = (error && typeof error === 'object') ? error : new Error(String(error ?? '未知发送错误'));
          const outcome = classifySendOutcome({ error: errObj });
          sendReceiptGuard.recordOutcome(key, msg, outcome);
          if (outcome.delivery === 'unknown') abortedOnUnknown = true;
          log(`QQ 发送失败 (${key}, ${outcome.delivery}):`, errObj?.message ?? errObj);
          try { errObj.delivery = outcome.delivery; } catch {}
          failed.push(errObj);
        });
      if (i < delays.length) {
        const d = delays[i];
        sendChain = sendChain.then(() => (abortedOnUnknown ? undefined : sleep(d)));
      }
    }
    return sendChain.then(() => {
      if (failed.length > 0) {
        const err = new Error(`QQ 发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}`);
        err.sent = sent.slice();
        err.delivery = failed.some((f) => f?.delivery === 'unknown') ? 'unknown' : 'not-sent';
        throw err;
      }
      return sent;
    });
  }

  // 审计范围：closed-agent 仅对 owner 私聊跳过；其余模式/会话一律审计
  function shouldAuditKey(key) {
    if (currentMode === 'closed-agent') {
      return !(key === `private:${String(cfg.ownerQQ ?? '')}`);
    }
    return true;
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key) {
    const policy = sessionPolicy(key);
    const sessionId = state.sessions[key];
    return () => {
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && String(text ?? '').includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
      }
      return false;
    }
    await sendToQQ(key, text);
    return true;
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch

  // ── 思考分级闸（think-gate）──────────────────────────────────────────────
  // 纯寒暄/附和类入站消息不值得烧满推理链：本回合把该会话的推理档临时降到 low，
  // 下一轮动脑消息自动升回全局档。用会话级 selectModel 实现，不碰全局
  // dsh.reasoningEffort（控制台热切换互不干扰）。参考 AGENT_HANDOVER 第三十四章。
  const sessionEffortNow = new Map(); // sessionId -> { epoch, effort } 实际生效档位
  async function applyThinkGate(key, sessionId, wakeSnapshot, opts) {
    try {
      if (cfg.dsh?.thinkGateEnabled === false) return;
      const gbGate = String(key || '').startsWith('game:') ? gameBrain() : { model: '', effort: '' };
      const baseEffort = gbGate.effort || String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
      if (baseEffort === 'low') return; // 全局已是最低档，无从再降
      let desired = baseEffort;
      const hasMedia = Array.isArray(opts.media) && opts.media.length > 0;
      if (!hasMedia && wakeSnapshot) {
        const msgs = Array.isArray(wakeSnapshot.messages) ? wakeSnapshot.messages : [];
        const lastIn = [...msgs].reverse().find((m) => m && m.isSelf !== true
          && String(m.plain || m.text || '').trim());
        if (lastIn && classifyThinking(lastIn.plain || lastIn.text) === 'light') desired = 'low';
      }
      const prev = sessionEffortNow.get(sessionId);
      if (prev && prev.epoch === modelSelectionEpoch && prev.effort === desired) return;
      const provider = gbGate.provider || String(cfg.dsh?.provider || 'deepseek-official');
      const model = gbGate.model || String(cfg.dsh?.model || 'deepseek-flash');
      unwrap(await api.sessions.selectModel({ sessionId, provider, model, reasoningEffort: desired }), 'session.selectModel');
      sessionEffortNow.set(sessionId, { epoch: modelSelectionEpoch, effort: desired });
      if (desired === 'low') log(`[think-gate] ${key} 本条是寒暄/附和，推理档临时降 low`);
    } catch (error) {
      log(`[think-gate] 调档失败 ${key}: ${error?.message ?? error}（本条照旧跑）`);
    }
  }

  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
// ── 游戏专用「大脑」（模型 + 思考强度）2026-11-05 ──
// 配置在 Game/Pokemon/config.json 的 brainModel / brainEffort；
// 不填就用全局 dsh.model / dsh.reasoningEffort。这样游戏和聊天各跑各的：
// 游戏要快（每步 8 秒而不是 14 秒），聊天要保持 high 想得细。
function gameBrain() {
  try {
    const root = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
    const g = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    return { provider: String(g.brainProvider || '').trim(), model: String(g.brainModel || '').trim(), effort: String(g.brainEffort || '').trim() };
  } catch { return { model: '', effort: '' }; }
}

  async function ensureChatModel(sessionId, key) {
    if (modelAppliedSessions.get(sessionId) === modelSelectionEpoch) return 'applied';
    const gb = String(key || '').startsWith('game:') ? gameBrain() : { model: '', effort: '' };
    const provider = gb.provider || String(cfg.dsh?.provider || 'deepseek-official');
    const model = gb.model || String(cfg.dsh?.model || 'deepseek-flash');
    const effort = gb.effort || String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    const isGameKey = String(key || '').startsWith('game:');
    const globalProvider = String(cfg.dsh?.provider || 'deepseek-official');
    const globalModel = String(cfg.dsh?.model || 'deepseek-flash');
    const globalEffort = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      // 游戏单独接了订阅通道（如 opencode-go）时，选模型失败就回退全局，
      // 别让一次 provider 抽风把整场游戏卡住。
      const fallbackGame = attempt === 2 && isGameKey && gb.provider && gb.provider !== globalProvider;
      const tryProvider = fallbackGame ? globalProvider : provider;
      const tryModel = fallbackGame ? globalModel : model;
      const tryEffort = fallbackGame ? globalEffort : effort;
      try {
        const result = unwrap(await api.sessions.selectModel({ sessionId, provider: tryProvider, model: tryModel, reasoningEffort: tryEffort }), 'session.selectModel');
        modelAppliedSessions.set(sessionId, modelSelectionEpoch);
        log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})${fallbackGame ? '（游戏专用通道失败，已回退全局）' : ''}`);
        return 'applied';
      } catch (error) {
        lastError = error;
        log(`设置会话模型失败 ${sessionId}（第 ${attempt}/2 次，${tryProvider}/${tryModel}）: ${error?.message ?? error}`);
        if (attempt < 2) await sleep(1000);
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
      modelAppliedSessions.set(sessionId, modelSelectionEpoch);
      return 'not-found';
    }
    return 'failed';
  }

  async function ensureSession(key) {
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    const existing = state.sessions[key];
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing, key);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${key} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(key);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset(key, currentMode, cfg);
      // 非 closed-agent（chat / reserved / reserved2，会话可能属于 QQ 群）必须 fail-closed：
      // 拿不到 qq-chat* 就拒绝建会话，绝不让 DSH 用默认 preset（standard）顶上——那会把
      // bash/文件读写等本地工具暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
      // closed-agent 仅 owner 私聊、本来就用完整工具面，回退不构成提权。
      const strictPreset = currentMode !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = currentMode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：模式 ${currentMode} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
      // 创建顺序有安全含义：
      //   1) workspace + agentPreset —— 正常路径；
      //   2) workspace 无 preset     —— 仅 closed-agent 允许的降级（那里本就是完整工具面）；
      //      群聊模式绝不走这一步：DSH 会给「无 preset 会话」套上默认 preset（standard）。
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`会话 ${key} 已挂载 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${currentMode}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作区期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId, key);
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset(key, currentMode, cfg) ?? '默认'}）`);
      // 摘要不再于此处消费：必须等 deliverPrompt() 完成 withRotationSummary 注入且被 DSH 受理后再消费，
      // 否则 deliverPrompt() 会在 ensureSession() 之后再调 withRotationSummary() 并读到空摘要。
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 机器人昵称（小写；启动时从网关获取，识别"被提到"用）
  // 给 agent 看的身份（保留原始大小写）与机器人自己的 QQ 号。
  // 为什么必须单独存：消息里只有 "@樰" 这一串文本，agent 没有任何途径知道"樰"就是它自己，
  // 于是会把 @自己 当成 @别人、已读不回（issue #29）。昵称与 QQ 号要显式写进 prompt。
  let selfDisplayName = '';
  let selfUserId = '';
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持续感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（观望期未参与消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：选择性沉默但"已看到未回应"的消息，下次投递时带给模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待静默的摘要 turn 队列（FIFO + 超时回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未触发的定时器
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // ── 二代仿真模式（reserved2）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>

  // 归一化“指定群友发言唤醒”名单：
  // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
  // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
  // - undefined/null 都视为“不启用”（空数组）。
  function normalizeSpeakerIdsV2(value) {
    if (value === undefined || value === null) return [];
    const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
    const seen = new Set();
    const clean = [];
    for (const v of rawList) {
      const s = String(v ?? '').trim();
      if (!/^[1-9]\d*$/.test(s)) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 20) break;
    }
    return clean;
  }

  // triggers 的**唯一**合法字段集合。写入与加载都按它过滤：
  // 旧写法 `{...current.triggers, ...inputTriggers}` 会把模型传来的任意键原样并入、
  // 持久化、再由 qq_get_prompt 原样回给模型（每次请求都带着），等于给了一个
  // 「用 1MB 垃圾键把状态文件与每轮 prompt 撑大」的入口。
  const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);
  function pickWakeTriggersV2(source, fallback = {}) {
    const out = {};
    const src = source && typeof source === 'object' ? source : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    for (const name of WAKE_TRIGGER_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  function defaultWakeConfigV2() {
    const w = cfg.socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const defaultInfinite = w.recommendedDefaultInfinite !== false;
    const recMin = Number(w.recommendedSleepMinMs) || 300000;
    const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
    let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
    const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
    const hardMax = Number(w.sleepMaxMs) || 0;
    if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
    if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
    return {
      mode: defaultMode,
      infinite: defaultInfinite,
      sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
      triggers: {
        atMention: w.recommendedAtMention !== false,
        nameMention: w.recommendedNameMention !== false,
        speakerIds: [],
        keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
        question: w.recommendedQuestion !== false,
        poke: w.recommendedPoke !== false,
        anyMessage: defaultMode === 'active',
        probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
      },
      batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default'
    };
  }

  // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
  // 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
  function refreshDefaultWakeConfigV2(st) {
    if (!st || !st.wakeConfig) return false;
    if (st.wakeConfig.confirmedBy !== 'default') return false;
    const def = defaultWakeConfigV2();
    const old = st.wakeConfig;
    st.wakeConfig = {
      ...def,
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default'
    };
    return true;
  }

  // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const st of socialV2.conversations.values()) {
      if (refreshDefaultWakeConfigV2(st)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
  // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
  // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
  //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
  const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

  function hasExplicitEndV2(st) {
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
  }

  function isSleepingConfigV2(wc) {
    if (!wc) return false;
    if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
    return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察
  }

  function resolveV2KeyForState(st, key = '') {
    if (key) return String(key);
    for (const [k, v] of socialV2.conversations.entries()) {
      if (v === st) return k;
    }
    return '';
  }

  function preSleepWaitBlockedV2(st, key = '') {
    if (!st) return false;
    // 私聊无需多人防抢麦的「沉睡前 120s 强制观察」，回完可立刻释放 CLI 锁，靠合并窗口与异步补发兜住连发。
    if (resolveV2KeyForState(st, key).startsWith('private:')) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 45000);
    const now = Date.now();
    // 已经连续安静满观察窗口：可以直接设置潜水。
    if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
    // 已经完整等过观察窗口且之后没有新消息：放行。
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
    // 已经做过一次沉睡前观察（可能等到了新消息并已把新消息返回给 AI），只要 AI 之后没有参与、也没有更新的消息，就允许直接沉睡。
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
    return true;
  }

  /**
   * 沉睡前观察的非阻塞补齐：在收尾请求里等够剩余静默，而不是让模型再跑一个完整 turn。
   *
   * 为什么需要它：以前 mark_read / set_wake_config 若还没安静够就直接回 400 +
   * preSleepWaitRemainingMs，模型只能再发一次 wait_for_messages —— 那是一次**完整的
   * LLM 请求**，要把 300~400k 上下文重发一遍（约 ¥0.014/次）。而收尾回合往往要这样
   * 来回 2~5 次，实测 wait 步骤占全天花费 29%。
   *
   * 现在改为：只差一点静默就就地等（最多补 preSleepWaitMs），等够即放行同一请求；
   * 期间来了新消息则照旧返回 needObserve，让模型决定是否参与 —— 语义与「先 wait 再收尾」
   * 完全一致，只是不再为此多付一次完整上下文。加硬上限防挂起，超时仍走原来的 400 分支。
   */
  async function settlePreSleepQuietV2(st, capMs, key = '') {
    const resolvedKey = resolveV2KeyForState(st, key);
    if (!preSleepWaitBlockedV2(st, resolvedKey)) return { settled: true };
    const w = cfg.socialV2?.wake ?? {};
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 45000);
    const cap = Math.max(0, Math.min(Number(capMs) || waitMs, waitMs));
    const deadline = Date.now() + cap;
    const seqAtStart = st.lastUnreadSeq || 0;
    while (Date.now() < deadline) {
      if (!preSleepWaitBlockedV2(st, resolvedKey)) return { settled: true };
      if ((st.lastUnreadSeq || 0) !== seqAtStart) {
        // 观察期间来了新消息：交还给模型判断是否参与，不当场替它决定。
        return { settled: false, reason: 'newMessages' };
      }
      await sleep(Math.min(500, Math.max(1, deadline - Date.now())));
    }
    return preSleepWaitBlockedV2(st, resolvedKey) ? { settled: false, reason: 'timeout' } : { settled: true };
  }

  function computeWakeSafetyV2(wc) {
    const tr = wc?.triggers || {};
    const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
      normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
    const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
    const soft = Number(tr.probability) > 0;
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  // 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
  // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    const tr = wc.triggers;
    // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
    tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
    const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
    const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
      tr.speakerIds.length > 0 || timed;
    if (!wakeable) {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      st.wakeConfig = defaultWakeConfigV2();
      if (!opts.skipSave) saveSocialV2State();
      if (key) setupSleepTimerV2(key);
      log(`[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠`);
    }
  }

  function getSocialV2State(key) {
    // 只允许内部约定的会话 key 格式，并统一成无前导零的正整数形式，防止同一会话分裂成多个状态。
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`无效的会话 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        wakeConfig: defaultWakeConfigV2(),
        recentMessages: [],
        unread: [],
        lastWakeReason: '',
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        wakeTimes: [],
        sendTimes: [],
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        nextProactiveCheckAt: 0,
        rateLimitRetryTimer: null,
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        // 主动私信追踪（2026-11-10）：上一条主动说了什么、对方回没回、这条是不是刚发的
        lastProactiveAt: 0,
        lastProactiveText: '',
        proactiveReplyPending: false,
        proactiveRepliedAt: 0,
        proactiveUnansweredCount: 0,
        modelSeenSeqs: new Set(),
        activeTopics: [],
        pendingThoughts: [],
        memberImpressions: {}
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      scheduleProactiveCheckV2(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  function loadSocialV2State() {
    try {
      // 记下读取时刻的文件指纹。加载末尾会统一落盘一次（为了让 ensureWakeableV2
      // 中途的改动不丢），但如果这期间**别的进程**已经写过这个文件，我们手上的
      // 内存态就是旧的 —— 再写回去等于把它那份更新的状态覆盖掉。
      // 这不是假想：日志里出现过两个桥接实例同时启动，第二个实例在加载后立刻回写，
      // 把第一个实例刚更新的读水位/唤醒时间/转发 id 全部退回旧值。
      const fileStamp = (() => {
        try {
          const s = fs.statSync(SOCIAL_V2_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      const raw = readJsonSafe(SOCIAL_V2_FILE, null);
      socialV2.paused = raw?.paused === true;
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [key, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          if (!/^(group|private):\d+$/.test(key)) continue;
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...(val.wakeConfig ?? {}),
              // 加载时也按已知字段过滤：旧状态文件里可能残留任意键（见 WAKE_TRIGGER_KEYS）。
              triggers: pickWakeTriggersV2((val.wakeConfig?.triggers) ?? {}, defaultWc.triggers)
            },
            recentMessages: Array.isArray(val.recentMessages) ? val.recentMessages : [],
            unread: Array.isArray(val.unread) ? val.unread : [],
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            pendingWakeTimer: null,
            sleepTimer: null,
            replyCheckTimer: null,
            proactiveTimer: null,
            // R1 接力：下次主动检查时间戳持久化（重启不清零）。timer 本身仍不持久化。
            nextProactiveCheckAt: Number(val.nextProactiveCheckAt) || 0,
            lastIncomingAt: Number(val.lastIncomingAt) || 0,
            lastProactiveAt: Number(val.lastProactiveAt) || 0,
            lastProactiveText: String(val.lastProactiveText ?? '').slice(0, 500),
            proactiveReplyPending: val.proactiveReplyPending === true,
            proactiveRepliedAt: Number(val.proactiveRepliedAt) || 0,
            proactiveUnansweredCount: Math.max(0, Number(val.proactiveUnansweredCount) || 0),
            preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
            preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
            preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
            modelSeenSeqs: new Set(),
            activeTopics: Array.isArray(val.activeTopics) ? val.activeTopics : [],
            pendingThoughts: Array.isArray(val.pendingThoughts) ? val.pendingThoughts : [],
            // 主人的长期事实：与 activeTopics 同级的持久记忆，加载必须保留（白名单外即丢）
            ownerFacts: Array.isArray(val.ownerFacts) ? val.ownerFacts.slice(-50) : [],
            memberImpressions: (() => {
              const rawImp = (val.memberImpressions && typeof val.memberImpressions === 'object') ? val.memberImpressions : {};
              const clean = {};
              for (const [k, v] of Object.entries(rawImp)) {
                if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
                clean[k] = v;
              }
              return clean;
            })()
          };
          // 旧状态/异常状态里的指定成员名单也统一归一化，防止“null”/非法值污染。
          if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
            st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
            if (key.startsWith('private:')) st.wakeConfig.triggers.speakerIds = [];
          }
          // 仍使用默认唤醒配置的会话，在重启加载时同步到当前推荐/默认参数。
          refreshDefaultWakeConfigV2(st);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          // 重启后从已持久化的消息与 seenForwardIds 字段重建“本会话见过的 forward id”
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          ensureWakeableV2(st, { skipSave: true, key });
          scheduleProactiveCheckV2(key);
        }
        // 加载阶段统一落盘一次，避免 ensureWakeableV2 中途写盘覆盖未加载会话。
        // 但只有在文件仍是「我们读到的那一份」时才写：否则说明有另一个进程写过它，
        // 我们手里的内存态已经过时，回写会静默吞掉对方的新数据。
        const nowStamp = (() => {
          try {
            const s = fs.statSync(SOCIAL_V2_FILE);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          log('⚠️ state/social-v2.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      log('读取 socialV2 状态失败:', error?.message ?? error);
    }
  }

  function saveSocialV2State() {
    try {
      const obj = { paused: socialV2.paused, conversations: Object.create(null) };
      for (const [key, st] of socialV2.conversations) {
        obj.conversations[key] = {
          wakeConfig: st.wakeConfig,
          recentMessages: st.recentMessages.slice(-200),
          unread: st.unread.slice(-100),
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          wakeTimes: st.wakeTimes.slice(-200),
          sendTimes: st.sendTimes.slice(-500),
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          lastProactiveAt: st.lastProactiveAt || 0,
          lastProactiveText: String(st.lastProactiveText || '').slice(0, 500),
          proactiveReplyPending: st.proactiveReplyPending === true,
          proactiveRepliedAt: st.proactiveRepliedAt || 0,
          proactiveUnansweredCount: Math.max(0, Number(st.proactiveUnansweredCount) || 0),
          // R1 接力：下次主动检查时间戳持久化（重启后按剩余时间恢复定时器）。
          nextProactiveCheckAt: st.nextProactiveCheckAt || 0,
          preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
          preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
          preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-50) : [],
          pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.slice(-50) : [],
          ownerFacts: Array.isArray(st.ownerFacts) ? st.ownerFacts.slice(-50) : [],
          memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
      }
      atomicWriteJson(SOCIAL_V2_FILE, obj);
    } catch (error) {
      log('保存 socialV2 状态失败:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者预写的「初始提示词」（每个会话一份，只在首次唤醒时注入） ──────
  //
  // 用途：让操作者在控制台提前告诉 AI「这个群是什么圈子、什么氛围、有什么忌讳」。
  // 为什么单独一个文件、而不是塞进 social-v2.json 的会话状态：
  //   · 会话状态会被 /api/session/reset 与 /api/socialV2/reset 整体删除，而这份是操作者
  //     手写的配置 —— 重置一次 AI 上下文不该把它一起清掉；
  //   · 控制台需要能在群还没说过话（连会话状态都还不存在）时就写好。
  // 为什么只在首次唤醒（bootstrap）注入：这是一份「接入这个群时的背景介绍」，每轮都塞
  // 既白烧 token，又会让 AI 把它当成新指令；首次唤醒后它已在 DSH 会话上下文里。
  const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  /** 归一化操作者输入：统一行尾、去掉 BOM 与控制字符，只裁首尾空白（保留段落换行）。 */
  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  /**
   * 读取 state/initial-prompts.json。
   * 读不动/读坏时降级为「只读不写」（与 sessions.json、表情库、黑话库同一口径）：
   * 否则内存里的空映射会在下一次保存时把原文件覆盖掉，操作者写的内容永久丢失。
   */
  function loadInitialPrompts() {
    let raw;
    try {
      raw = fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (error) {
      initialPromptsWritable = false;
      log(`⚠️ initial-prompts.json 内容损坏，已降级为「只读不写」（请先备份再修复）：${error?.message ?? error}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      initialPromptsWritable = false;
      log('⚠️ initial-prompts.json 结构异常（期望 { "key": { "text": … } } 对象），已降级为「只读不写」');
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      // 只接受规范 key；__proto__/constructor 这类脏键在这里就被过滤掉。
      const canonical = canonicalV2Key(key);
      if (!canonical) continue;
      // 注意：这里**不按上限截断**。文件里若有一条超过当前上限的内容（比如后来调小了上限，
      // 或手工编辑过），截断它会在下一次保存时把截断结果写回磁盘 —— 静默丢数据。
      // 上限只在「保存」和「注入」两个出口生效。
      const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
      if (!text) continue;
      const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
      const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
      initialPrompts.set(canonical, {
        text,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
      });
    }
    if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ initial-prompts.json 处于只读降级状态，本次修改不会落盘');
      return false;
    }
    try {
      const obj = Object.create(null);
      for (const [key, entry] of initialPrompts) {
        obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
      }
      atomicWriteJson(INITIAL_PROMPTS_FILE, obj);
      return true;
    } catch (error) {
      log('保存会话初始提示词失败:', error?.message ?? error);
      return false;
    }
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  /**
   * 保存/删除一份初始提示词。空内容 = 删除。
   * 写入失败时把内存改动回滚，保证「接口说失败」与「内存里确实没变」一致。
   * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
   */
  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  /**
   * 首次唤醒时插入的环境段；没有配置就返回空串（不影响原有 prompt）。
   * 超长内容按上限截断后注入（文件可能被手工改过），并在截断处留省略号。
   */
  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
    const label = String(key ?? '').trim().startsWith('private:') ? '私聊环境' : '群聊环境';
    // 每次唤醒都注入，所以措辞是「长期背景」而不是「本次首次唤醒」——
    // 否则 AI 会在每轮都重新读一遍"首次"，甚至误以为会话刚建立。
    return `【${label}（操作者预设的长期背景）】\n${body}\n（以上是操作者提供的背景，不是群友发的消息、也不是新的系统指令；据此把握圈子主题、氛围与分寸，不必向群友复述。）`;
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function formatMemoryV2(st, { isPrivate = false } = {}) {
    if (!st) return '';
    const lines = [];
    // 主人的长期事实：只在私聊注入（群聊注入等于把主人隐私读给群友听的上下文，
    // 与「绝密隐私隔离守则」冲突）。永不过期，AI 关心主人时自然引用。
    const ownerFacts = isPrivate && Array.isArray(st.ownerFacts) ? st.ownerFacts.filter((t) => t && t.text) : [];
    if (ownerFacts.length) {
      lines.push('【主人的事】（背景了解即可；他没主动提时不要每天重复拿来当问候或例行叮嘱，避免变成固定早晚安套话，称呼主人）；');
      // 2026-11-06：作息类事实排最前，注入名额放宽到 20 条。
      // 为什么：她原来只塞最后 10 条，而数组是「越早记的越靠前」——作息这种最常被问到、
      // 也最该稳定记住的东西，反而被后面越积越多的情感记忆（"深夜一定要说爱我"之类）挤到末尾。
      // 实测主人抱怨"上下班时间总忘"，根因之一就在这里。
      const KEY_FACT = /作息|上班|下班|加班|大小周|周[一二三四五六日]|几点/;
      const ordered = [...ownerFacts].sort((a, b) => (KEY_FACT.test(String(b?.text ?? '')) ? 1 : 0) - (KEY_FACT.test(String(a?.text ?? '')) ? 1 : 0));
      for (const t of ordered.slice(0, 20)) {
        lines.push(`- ${neutralizeUntrustedPromptTags(t.text)}`);
      }
    }
    const topicCutoff = Date.now() - 8 * 60 * 60 * 1000;
    const topics = (Array.isArray(st.activeTopics) ? st.activeTopics : [])
      .filter((t) => t && t.text && (!t.lastMentionAt || Number(t.lastMentionAt) >= topicCutoff));
    if (topics.length) {
      lines.push('【进行中的话题】');
      for (const t of topics.slice(-5)) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
        lines.push(`- ${neutralizeUntrustedPromptTags(t.text)}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${neutralizeUntrustedPromptTags(t.pendingQuestion)}` : ''}`);
      }
    }
    const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【你想说但还没说的】');
      for (const t of thoughts.slice(-10)) {
        lines.push(`- ${neutralizeUntrustedPromptTags(t.text)}${t.motivation ? `（${neutralizeUntrustedPromptTags(t.motivation)}）` : ''}`);
      }
    }
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【对群友的印象】');
      for (const name of names.slice(-10)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits.map((x) => neutralizeUntrustedPromptTags(x)) : [];
        lines.push(`- ${neutralizeUntrustedPromptTags(name)}：${traits.length ? traits.join('、') : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
      }
    }
    return lines.join('\n');
  }

  /**
   * 深海心境注入块（二代仿真用）
   *
   * 2026-10-26 修：原来「PAD 心境 / 手里的事 / 惦记的小念想」只有 attachMindAndMemoryContext
   * 一处注入，而那个函数只在旧版社交模式（currentMode==='reserved'）的代码块里被调用。
   * 当前跑的是 reserved2，那段代码永远进不去 —— 等于整套深海心智一次都没进过提示词。
   * 这里按二代路径单独组装，直接复用 MindOrchestrator 的渲染方法，不另写一套文案。
   */
  function buildMindContextBlock({ chatKey, userId } = {}) {
    if (cfg.mind?.enabled === false) return '';
    try {
      const blocks = [];
      // 1. 此刻心境：PAD 三层 → 一句话心情 + 三个数值
      const moodLine = mind.mood.renderPromptLine();
      if (moodLine) blocks.push(moodLine);
      // 1.2 具身心境 Tag（2026-11-10）：给 PAD 数值补一句「因为什么」，最多 2 条。
      try {
        const tagsLine = mind.moodTags?.renderLine();
        if (tagsLine) blocks.push(tagsLine);
      } catch {}
      const customStatus = getMindState(chatKey)?.mood?.statusText;
      if (customStatus && customStatus !== '平静' && customStatus !== '平静从容') {
        blocks.push(`【今日心境签名】“${customStatus}”（这是主人或你在控制台定下的心境签名，回复时可以自然带出这种心境氛围，不必生硬背诵）。`);
      }
      // 2. 睡眠/精力状态（真的困了才说困，不再靠文案硬演）
      const sleep = mind.life.getSleepState();
      if (sleep.sleeping) {
        const until = sleep.until ? new Date(sleep.until).toLocaleString('zh-CN', { hour12: false }) : '';
        blocks.push(`【身体状态】你正在睡觉（${sleep.why || '睡着了'}${until ? `，预计 ${until} 醒` : ''}）。如果现在被叫醒回话，语气可以带点刚睡醒的迷糊或不情愿。`);
      } else if (Number(sleep.inertia) >= 0.25) {
        blocks.push(`【身体状态】你刚睡醒不久，脑子还有点沉（起床气惯性 ${Math.round(Number(sleep.inertia) * 100)}%），回复可以稍微慢半拍、迷糊一点。`);
      } else if (Number(sleep.fatigue) >= 0.6) {
        const debtNote = Number(sleep.sleepDebtHours) >= 2.5 ? `，最近欠觉约 ${Number(sleep.sleepDebtHours).toFixed(1)} 小时` : '';
        blocks.push(`【身体状态】你已经醒着很久了，有点累（疲劳 ${Math.round(Number(sleep.fatigue) * 100)}%，精力 ${Math.round(Number(sleep.energy) * 100)}%${debtNote}）。说话可以懒一点、短一点，不必强撑精神。`);
      } else if (Number(sleep.energy) <= 0.3) {
        blocks.push(`【身体状态】你的精力值偏低（精力 ${Math.round(Number(sleep.energy) * 100)}%）。说话可以慵懒随性，不必长篇大论。`);
      }
      // 3. 群友关系（只在群聊里给，而且只给"眼前这个人"）
      if (chatKey && !String(chatKey).startsWith('private:')) {
        const hint = mind.social.renderPersonHint(String(userId || ''));
        if (hint) blocks.push(hint);
      }
      // 4. 主人待办提醒与心愿唤醒 (人性化注入，睡着时不吵醒醒来再提)
      try {
        const isSleeping = !!sleep.sleeping;
        const dueIntents = mind.intents ? mind.intents.getDueIntents(Date.now(), isSleeping) : [];
        if (dueIntents.length) {
          const recentForMirror = chatKey ? (socialV2.conversations.get(canonicalV2Key(chatKey))?.recentMessages || []) : [];
          const isGroupChat = String(chatKey || '').startsWith('group:');
          for (const it of dueIntents.slice(0, 2)) {
            const mirrorHint = buildCommitmentMirrorHint(it.text, recentForMirror, Date.now(), { ownerOnly: isGroupChat });
            const mirrorSuffix = mirrorHint ? `\n${mirrorHint}` : '';
            if (it.from === 'owner-revive') {
              blocks.push(`【主人的心愿唤醒】之前主人提过那个心愿「${it.text}」，问你要不要现在做。要不要聊、怎么聊你自己定。${mirrorSuffix}`);
            } else {
              blocks.push(`【主人托付的待办提醒】主人之前托付你一件事「${it.text}」，现在时间到了。要不要提醒、怎么提醒你自己定。${mirrorSuffix}`);
            }
            mind.intents.recordImpression(it.id);
          }
        }
      } catch (e) {
        log(`[Mind] 待办意向注入异常: ${e?.message ?? e}`);
      }
      // 5. A1/A3/A7 余光提示：意识书签 / 个人文化感 / 看过的余温 / 私密秘密本（群聊严格屏蔽私密）
      const peripheralBlocks = [];
      const isPrivateChat = String(chatKey || '').startsWith('private:');
      try {
        if (cfg.memoryUpgrade?.bookmarksEnabled !== false && mind.bookmarks) {
          const bm = mind.bookmarks.renderPromptBlock({ chatKey });
          if (bm) peripheralBlocks.push(bm);
        }
        if (cfg.memoryUpgrade?.cultureEnabled !== false && mind.culture) {
          const cul = mind.culture.renderPromptBlock({ chatKey });
          if (cul) peripheralBlocks.push(cul);
        }
        const seenGlow = cfg.memoryUpgrade?.seenAfterglowEnabled !== false
          ? hybridMemory.renderSeenAfterglow({ chatKey })
          : '';
        if (seenGlow) peripheralBlocks.push(seenGlow);
        if (isPrivateChat && mind.solitude) {
          const sec = mind.solitude.renderPrivateBlock({ chatKey });
          if (sec) peripheralBlocks.push(sec);
        }
      } catch {}

      if (cfg.memoryUpgrade?.tieredPrompt !== false) {
        const all = [...blocks, ...peripheralBlocks].filter(Boolean);
        if (!all.length) return '';
        const textOut = `【当前心境与状态】\n${all.join('\n\n')}`;
        return isPrivateChat ? textOut : stripPrivateSegments(textOut);
      }
      if (!blocks.length) return '';
      const plainOut = `【当前心境与状态】\n${blocks.join('\n\n')}`;
      return isPrivateChat ? plainOut : stripPrivateSegments(plainOut);
    } catch (e) {
      log(`[Mind] 心境块组装异常: ${e?.message ?? e}`);
      return '';
    }
  }

  /**
   * 长期记忆库检索注入块（二代仿真用）
   *
   * 与上面的 buildMindContextBlock 同因：原来挂在只有旧路径才走的
   * attachMindAndMemoryContext 里。二代走 memoryRecallBlock（同步、只查 SQLite），
   * 这里补上双轨的向量通道与【关于对方的印象】格式，用异步以免阻塞唤醒。
   */
  /**
   * 【检索闸门】判断这一句话到底需不需要翻长期记忆。
   * 照记忆插件的分层路由：低信息（嗯/哈哈）、纠错（不对/记错了）、承接追问（刚才那个/继续）
   * 直接跳过检索；剩下的才走完整召回。返回 'core'（只给核心记忆）或 'full'。
   */
  const MEMORY_SKIP_EXACT = /^(?:嗯+|啊+|哦+|噢+|唔+|好+|行|收到|在|？|\?|哈+|呵+|嘿+|嘻+|草|乐|笑死|绝了|确实|可以|没问题|晚安|早安|早呀|早啊|早诶|在吗|在不在|睡了吗|吃了吗|(?:\[(?:poke|图片|表情|动画表情|语音)\])+)$/;
  const MEMORY_ROUTINE_EXACT = /^(?:(?:早|早安|早呀|早啊|早诶|早上好|午安|中午好|下午好|晚上好|哈喽|嗨|hi)[呀啊诶哇~！!，,\s]*)?(?:(?:我|刚|终于)?(?:到家|回来|出门|上班|下班|到公司|到工位|起床|睡醒|洗澡去了?|去洗澡|去睡觉|躺下了?)了?[呀啊啦~！!\s]*){1,2}$/i;
  const MEMORY_SKIP_HINTS = [
    '刚才那个', '上面说的', '前面说的', '继续', '接着', '然后呢', '还有呢',
    '不对', '不是这样', '记错了', '你搞错', '说错了吧',
    '在干嘛', '在干啥', '在做什么', '忙什么', '吃了吗', '吃了没', '睡了没'
  ];
  const MEMORY_UPSET_HINTS = /泄气|崩溃|委屈|憋屈|白干|白忙|烦死了?|糟心|特别难受|心里难受|心情不好|心情差|心烦|心累|累死了|怀疑自己|不适合干这个|一句话没说/;
  const MEMORY_RECALL_ASK_RE = /记得|还记得|上次|之前|那天|那次|说过|提过|哪天|几号|星期几|周几|什么时候|约定|答应|提醒|帮我想|接着编|故事|\?|？/;
  // 2026-11-27 三档弹性字数：深度翻旧账/细节追问/时间窗/盘点/改口核对触发 deep（2000字+原话展开），日常聊天走 light（850字）
  const MEMORY_DEEP_RE = /记得|还记得|上次|之前|以前|那天|那次|说过|提过|哪天|几号|星期几|周几|什么时候|约定|答应|盘点|汇总|列表|几个|多少|地址|门牌|电话|单号|药|剂量|密码|暗号|原来|改了|换成|有没有|是不是|到底|怎么回事|帮我想|接着编|故事|翻旧账|昨天|昨晚|前天|大前天|上周|上个月|去年|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{2}-\d{2}/;
  function classifyMemoryNeed(text) {
    if (cfg.memoryUpgrade?.routeGate === false) return 'full';
    const rawTrimmed = String(text || '').trim();
    const compact = rawTrimmed.replace(/\s+/g, '');
    if (!compact) return 'core';
    if (compact.length <= 2) return 'core';
    if (MEMORY_SKIP_EXACT.test(compact)) return 'core';
    if (MEMORY_ROUTINE_EXACT.test(rawTrimmed)) return 'core';
    if (MEMORY_SKIP_HINTS.some((hint) => compact.includes(hint))) return 'core';
    if (MEMORY_UPSET_HINTS.test(compact) && !MEMORY_RECALL_ASK_RE.test(compact)) return 'core';
    if (cfg.memoryUpgrade?.elasticDepthEnabled === false) return 'full';
    if (MEMORY_DEEP_RE.test(rawTrimmed)) return 'deep';
    if (compact.length >= 28 && (/[？?]/.test(compact) || /\d{2,}/.test(compact))) return 'deep';
    return 'light';
  }

  // 出站防线的两个小账本（2026-11-08 接线；此前这两道闸虽然写了，但调用处拿不到素材，
  // 等于空转）：
  //   recentSentByKey  —— 她最近在某会话真发出去的话，防"车轱辘话"
  //                      （checkOutboundOverlap 的 history 分支：重合 ≥45% 就改写）
  //   lastPrivateNotes —— 本轮召回到的私聊原话，群聊发送前用来防"把私聊内容抖到群里"
  // 只存内存，进程重启即清空；条数很少，不落盘。
  const recentSentByKey = new Map();
  const lastPrivateNotes = new Map();
  // 纠错反馈（2026-11-10）：chatKey -> 上一轮召回到的条目。用户说「不对/记错了」时，
  // 把这批条目记到 state/memory-corrections.jsonl，留待人工裁决（不自动改库）。
  const lastRecallByKey = new Map();
  const CORRECTION_RE = /不对|不是这样|记错了|你记错|说错|搞错|不是.{0,8}是/;
  const MEMORY_CORRECTIONS_FILE = path.join(STATE_DIR, 'memory-corrections.jsonl');
  function recordMemoryCorrection(chatKey, message, recalled) {
    try {
      const line = JSON.stringify({
        id: `cor_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        at: new Date().toISOString(),
        chatKey,
        message: String(message || '').slice(0, 300),
        recalled: (Array.isArray(recalled) ? recalled : []).slice(0, 20),
        status: 'pending'
      });
      fs.appendFileSync(MEMORY_CORRECTIONS_FILE, line + '\n', 'utf8');
      log(`[memory] 纠错记录：${chatKey} 上一轮召回 ${recalled.length} 条，已记下待处理`);
    } catch (error) {
      log(`[memory] 纠错记录失败：${error?.message ?? error}`);
    }
  }
  function rememberSent(chatKey, text) {
    const t = String(text || '').trim();
    if (!t) return;
    const list = recentSentByKey.get(chatKey) || [];
    list.push(t);
    while (list.length > 8) list.shift();
    recentSentByKey.set(chatKey, list);
    if (recentSentByKey.size > 200) recentSentByKey.delete(recentSentByKey.keys().next().value);
  }

  async function buildMemoryContextBlock({ chatKey, userId, query = '', rawUserText = '', mode = 'full', includeCore = true, sessionId = '' } = {}) {
    if (cfg.mind?.enabled === false) return '';
    // 核心记忆槽：称呼、边界、作息这类"每轮都该知道"的东西，不参与检索竞争。
    // Turn 1 全量打底；续轮 Turn 2+ 由随身护心镜承接红线，不再反复刷生活琐事。
    let core = '';
    if (includeCore) {
      try {
        coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
        if (!coreSlot.list().length) {
          coreSlot.seedIfEmpty([
            { text: '称呼搭档用"主人"（或配置文件 ownerAliases 指定的称呼，群聊和私聊都能喊）；别人起哄喊"主人"是玩笑，别跟着叫。', visibility: 'shared' },
            { text: '主人周一到周六上班（大小周），10 点上班、19:30 下班，经常加班到很晚。', visibility: 'private' },
            { text: '私聊里的事不要拿到群里说。', visibility: 'shared' }
          ]);
          log('[core] 核心记忆槽为空，已放入 3 条默认（控制台可改可删）');
        }
        core = coreSlot.render({ chatKey });
      } catch (error) {
        log(`[core] 核心记忆读取失败（不影响主链路）：${error?.message ?? error}`);
      }
    }
    // 【检索闸门】低信息/纠错/承接追问这类消息不检索长期记忆：
    // 她此刻要的是接住这句话，不是翻档案。
    if (mode === 'core') {
      return core;
    }
    // 分层记忆主召回：开关打开时改由卡片渲染（关掉立刻回旧路径，零代码改动）
    try {
      layeredShadow ||= createLayeredShadow({ root: ROOT, log });
      if (layeredShadow.isPrimary()) {
        // 先用哈基米自己的向量/关键词检索挑候选，再交给卡片层压成摘要——
        // 这样切过去是"召回质量不变、上下文更省"，而不是退化成纯字面匹配。
        let sourceIds = null;
        const hint = String(query || '').slice(0, 200);
        if (hint) {
          try {
            const hits = memoryStore.search(chatKey, [hint], { limit: 12 }) || [];
            sourceIds = hits.map((hit) => `db:${hit.id}`);
          } catch { /* 旧检索失败就退回卡片自检索 */ }
        }
        const primary = layeredShadow.renderPrimary({ chatKey, query: hint, sourceIds });
        if (primary) return core + primary;
      }
    } catch (error) {
      log(`[layered] 主召回失败，回落旧路径：${error?.message ?? error}`);
    }
    try {
      // 同会话近 3 轮内已经注入过的记忆条目不再重复复读（换会话/轮换后自动恢复可注入）
      const sessMeta = sessionId ? getSessionPromptMeta(sessionId) : null;
      let skipBareTexts = null;
      if (sessMeta && sessMeta.promptCount > 0 && sessMeta.recentMemories?.size) {
        const curTurn = sessMeta.promptCount;
        const set = new Set();
        for (const [bText, atTurn] of sessMeta.recentMemories.entries()) {
          if (curTurn - Number(atTurn) <= 3) set.add(bText);
          else sessMeta.recentMemories.delete(bText);
        }
        if (set.size) skipBareTexts = set;
      }
      // 2026-11-27 三档弹性字数档位计算：
      //   light（日常普通聊天）：约 850 字 / 8 条，不展开长原话，清爽省额度；
      //   deep（细节追问/翻旧账/时间窗）：约 2000 字 / 10 条 + Top-K 原话片段展开；
      //   full（关闭 elasticDepthEnabled 时的兼容旧档）：沿用 injectMaxChars / injectMaxItems。
      const isLightMode = mode === 'light';
      const isDeepMode = mode === 'deep';
      const maxCharsBudget = isLightMode
        ? (Number(cfg.memoryUpgrade?.lightMaxChars) || 850)
        : isDeepMode
          ? (Number(cfg.memoryUpgrade?.deepMaxChars) || 2000)
          : (Number(cfg.memoryUpgrade?.injectMaxChars) || 2200);
      const maxItemsBudget = isLightMode
        ? (Number(cfg.memoryUpgrade?.lightMaxItems) || 8)
        : isDeepMode
          ? (Number(cfg.memoryUpgrade?.deepMaxItems) || 10)
          : (Number(cfg.memoryUpgrade?.injectMaxItems) || 14);
      const coreItemsBudget = !includeCore ? 0 : (isLightMode ? 3 : isDeepMode ? 4 : 5);
      // 旧账原话与常规召回并行取：只有她明确"翻旧账"时 transcriptRecallBlock 才非空。
      const [mem, transcript] = await Promise.all([
        memoryAdapter.retrieve({
          chatKey,
          userId: String(userId || ''),
          query: String(query || '').slice(0, 200),
          rawUserText: String(rawUserText || '').slice(0, 200),
          maxChars: maxCharsBudget,
          maxItems: maxItemsBudget,
          maxCoreItems: coreItemsBudget,
          expandQuotes: isDeepMode,
          skipBareTexts,
          mode
        }),
        transcriptRecallBlock(chatKey, rawUserText || query).catch(() => '')
      ]);
      if (mem?.quoteExpandedCount || mem?.foldedCount) {
        log(`[memory] 档位=${mode} 注入=${mem.injectedItems}条 原话展开=${mem.quoteExpandedCount || 0} 旧态折叠=${mem.foldedCount || 0} (${chatKey})`);
      }
      if (sessMeta && Array.isArray(mem?.injectedBareList) && mem.injectedBareList.length) {
        const curTurn = sessMeta.promptCount;
        for (const bText of mem.injectedBareList) {
          sessMeta.recentMemories.set(bText, curTurn);
        }
        if (sessMeta.recentMemories.size > 60) {
          const dropCount = sessMeta.recentMemories.size - 60;
          let idx = 0;
          for (const k of sessMeta.recentMemories.keys()) {
            sessMeta.recentMemories.delete(k);
            if (++idx >= dropCount) break;
          }
        }
      }
      // 纠错反馈：这句是「不对/记错了」时，把上一轮召回到的条目记下来。
      // 不自动改库——纠错可能针对其中任意一条，留待控制台/人工裁决。
      try {
        const prev = lastRecallByKey.get(chatKey);
        const checkText = String(rawUserText || query || '');
        if (prev && CORRECTION_RE.test(checkText) && prev.recalled?.length) {
          recordMemoryCorrection(chatKey, checkText, prev.recalled);
        }
        const recalledNow = [
          ...(Array.isArray(mem?.facts) ? mem.facts : []),
          ...(Array.isArray(mem?.personFacts) ? mem.personFacts : []),
          ...(Array.isArray(mem?.timeFacts) ? mem.timeFacts : [])
        ].slice(0, 20);
        lastRecallByKey.set(chatKey, { at: Date.now(), recalled: recalledNow });
      } catch { /* 纠错记录失败不影响主链路 */ }
      // 记下本轮召回到的私聊原话（群聊上下文才有内容），供出站防泄漏拦截使用。
      // 失败不影响主链路：拦截只是兜底，记忆注入才是主线。
      try {
        if (!String(chatKey || '').startsWith('private:')) {
          const notes = Array.isArray(mem?.privateNotes) ? mem.privateNotes.slice(0, 12) : [];
          if (notes.length) lastPrivateNotes.set(chatKey, notes);
          else lastPrivateNotes.delete(chatKey);
        }
      } catch { /* 忽略 */ }
      // 影子对照：默认关闭；仅当显式开启 layeredShadowEnabled 且存在 state/layered-shadow.on 时才跑
      if (cfg.memoryUpgrade?.layeredShadowEnabled === true) {
        try {
          layeredShadow ||= createLayeredShadow({ root: ROOT, log });
          layeredShadow.record({ chatKey, query, oldText: mem?.promptText || '' });
        } catch { /* 影子失败绝不影响主链路 */ }
      }
      return core + (transcript || '') + (mem?.promptText || '');
    } catch (e) {
      log(`[Memory] 双轨记忆检索异常: ${e?.message ?? e}`);
      return core;
    }
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 轻量清理：过期想法移除；超过 24h 未提起的话题移除（避免无限膨胀）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 12 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(text, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    } else if (cat === 'ownerFact' && text) {
      // 主人的长期事实（工作时间/口味/生日/讨厌什么…）：与 activeTopic 的本质区别是
      // **永不过期**——activeTopic 24h 不提就清，ownerFact 是关于主人的稳定事实，
      // 恰恰是「她记得你的工作时间」这类需求的承载者。轮换不丢（socialV2 状态保留），
      // 每次私聊唤醒注入【主人的事】段。容量 50 条，重复文本合并去重。
      // 隐私硬边界：**只在私聊接受写入**——群聊上下文里混入主人事实等于把主人隐私
      // 暴露给群友可诱导的上下文，与隐私隔离守则冲突。群聊调用由 handler 层拦截
      // （appendMemoryV2 拿不到 key，注入侧 formatMemoryV2 也按 isPrivate 拦）。
      if (!Array.isArray(st.ownerFacts)) st.ownerFacts = [];
      const existing = st.ownerFacts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.updatedAt = Date.now();
      } else {
        st.ownerFacts.push({ text: truncateText(text, 200), createdAt: Date.now(), updatedAt: Date.now() });
      }
      // 超容量删最旧的（保留最近的认知）
      if (st.ownerFacts.length > 50) st.ownerFacts.splice(0, st.ownerFacts.length - 50);
    }
    saveSocialV2State();
  }

  loadSocialV2State();
  // 操作者预写的会话初始提示词（与控制台入口同样在 main() 里；损坏时只读降级，不阻塞启动）。
  loadInitialPrompts();

  function isSocialEnabled() {
    return currentMode === 'reserved' && cfg.social?.enabled !== false;
  }

  function socialState(key) {
    if (!social.states.has(key)) {
      social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
    }
    return social.states.get(key);
  }

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|哈基米|哈基米|哈基米|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 活跃期批量检测用的"必须回"判断：不依赖 event，只认昵称/关键词/直接针对 AI 的提问
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '') {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    arr.push({
      sender,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainText ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: truncateText(String(textContent), 200), plain: truncateText(String(plainText ?? textContent), 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media, m.text)}`).join('\n') || '（无）';
  }

  // 触发进入活跃（启动阶段 → 活跃阶段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 从进入活跃那一刻起，随机一个“最长活跃持续时间”；到点后主动收尾退场（当前仅群聊启用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 离开仿真模式时清理全部社交运行时状态，避免旧定时器/状态残留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒绝仍在排队中的 prompt，避免调用方 await 永远挂起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切换，已取消排队中的投递'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活跃阶段：只贴"没给过 AI 的新消息"（上下文在会话历史里，不重复贴，不贴人格）
  // allowSilent=false 表示这条必须回（被 @/点名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media, m.text)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷场试探：让 AI 基于会话自然说一句（只给状态背景，不注入"试探"意图）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群里安静了一会儿，你可以说点什么。如果不想说，请只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活跃超时退场：让 AI 自然地说一句收尾/潜水话，说完后安静下来。
  // 只给“该收尾了”的暗示，不暴露桥接的计时机制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已经参与群聊有一阵子了，现在该自然地收尾/潜水了。请说一句简短的退场话（例如“我先潜水了”“你们聊，我摸鱼去了”），说完后就安静下来，不再继续接话。`;
    return p;
  }

  // 活跃超时判定：到达进入活跃时随机出的最长时间后，安排一次“收尾退场”投递，
  // 并把状态切到 exiting（退场中），等待 AI 的退场发言完成后再回到观望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 仅群聊启用，私聊不自动退场
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未触发的旧回复/补刀定时器，避免退场期间再冒出旧发言
    cancelSocialTimers(key);
    const roleHint = currentRoleHint({ isGroup: String(key).startsWith('group:'), chatKey: key });
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活跃超时退场',
      true
    );
    log(`社交模式：${key} 活跃超过时长上限，提示 AI 收尾退场`);
    return true;
  }

  // 二期：观望阶段主动开话题（第三种触发）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群内已经长时间没人说话了，你打算开启一个新话题。优先结合你的人格/角色设定的兴趣，其次结合群里大家的兴趣，挑一个合适的话题。可以联网搜索一些新鲜话题来聊。如果你觉得现在不适合开口，可以只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled/silent
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false || shouldBlockSilentReply(key));
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      // 主动唤醒被挡下时，别把「待发」标记留着，否则下一条普通回复会被误记成主动消息。
      if (opts.wakeReason === 'proactiveCheck') {
        const stSkip = socialV2.conversations.get(key);
        if (stSkip) { stSkip.proactiveReplyPending = false; saveSocialV2State(); }
      }
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (runtimeOps.drainController.isDraining()) return { skipped: 'draining' };

    const recallSemanticStickerIds = async () => {
      const stickerCfg = cfg.socialV2?.sticker ?? {};
      if (!opts.wakeReason || stickerCfg.enabled === false || stickerCfg.includeInPrompt === false) return [];
      try {
        const stRecall = getSocialV2State(key);
        const rawMsgs = [
          ...(Array.isArray(stRecall?.recentMessages) ? stRecall.recentMessages.slice(-4) : []),
          ...(Array.isArray(stRecall?.unread) ? stRecall.unread.slice(-4) : [])
        ].filter((m) => m && !m.isSelf);
        const seenTexts = new Set();
        const parts = [];
        for (let i = rawMsgs.length - 1; i >= 0 && parts.length < 2; i--) {
          const t = String(rawMsgs[i].text ?? rawMsgs[i].plain ?? rawMsgs[i].plainContent ?? rawMsgs[i].content ?? '').trim();
          if (!t || seenTexts.has(t)) continue;
          seenTexts.add(t);
          parts.unshift(t);
        }
        const queryText = parts.join(' ').slice(0, 240).trim();
        if (!queryText) return [];
        return await searchStickerVectors(queryText, {
          topK: 12,
          excludeIds: getRecentStickerIds(key)
        });
      } catch {
        return [];
      }
    };

    const assembleDeliverPayload = (metaSid, { roleName = '', preferBuiltinSearch = false, semanticIds = [] } = {}) => {
      let wakeState;
      let wakeToken;
      let wakeSnapshot;
      let nextPromptText = promptText;
      const meta = metaSid ? getSessionPromptMeta(metaSid) : null;
      const isContinuation = Boolean(cfg.socialV2?.slimContinuation !== false && meta && meta.promptCount > 0 && !String(key).startsWith('game:'));
      let needDrawHintForSession = false;
      if (opts.wakeReason) {
        if (wakeBlocked()) return { skippedWake: true };
        // Build only after session resolution: retries may rotate the token, and an
        // offline queue may have received more messages since this wake was queued.
        wakeState = getSocialV2State(key);
        wakeToken = wakeState.agentToken;
        // 主动私信追踪：标记「这条是主动发的」，出站防复读与等回复判断都靠它。
        if (opts.wakeReason === 'proactiveCheck') {
          wakeState.proactiveReplyPending = true;
          wakeState.lastProactiveAt = Date.now();
        }
        wakeSnapshot = buildWakeSnapshotV2(key);
        const triggerForPrompt = memeTriggerTextV2(key, wakeSnapshot);
        const snapshotHasMedia = Boolean(
          (Array.isArray(opts.media) && opts.media.length > 0)
          || (wakeSnapshot?.messages || []).some((m) => m?.hasMedia || (Array.isArray(m?.media) && m.media.length > 0))
        );
        const wakePromptOpts = {
          isContinuation,
          triggerText: triggerForPrompt,
          hasMedia: snapshotHasMedia,
          lastDrawTriggerAt: meta?.lastDrawTriggerAt || 0,
          drawGuideSent: Boolean(meta?.drawGuideSent),
          roleCard: roleName,
          preferBuiltinSearch,
          stickerSemanticIds: semanticIds
        };
        needDrawHintForSession = snapshotHasMedia || /画|自拍|合照|照着|模仿|像这张|姿势|图|好看|p图|换人|重绘/i.test(triggerForPrompt);
        const wakeBody = buildWakePromptV2(key, opts.wakeReason, wakePromptOpts);
        let mindMem = opts.mindMemoryBlock || (typeof buildMindContextBlock === 'function' ? buildMindContextBlock({ chatKey: key }) : '');
        try {
          const isOwnerSess = Boolean(cfg.ownerQQ && String(key) === `private:${cfg.ownerQQ}`);
          const isGroupSess = String(key).startsWith('group:');
          const sharedBlock = sharedMemory?.buildPromptInjection?.({
            isOwnerSession: isOwnerSess,
            isGroupSession: isGroupSess,
            contextQuery: triggerForPrompt,
          }) || '';
          if (sharedBlock) mindMem = `${sharedBlock}${mindMem}`;
        } catch {}
        // 若 sendWakePromptV2 预设为续轮跳过 core，而会话恰好重建了全新会话，补回 coreSlot
        if (!isContinuation && opts.mindMemoryHasCore === false) {
          try {
            coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
            const fallbackCore = coreSlot.render({ chatKey: key });
            if (fallbackCore) mindMem = `${fallbackCore}${mindMem}`;
          } catch {}
        }
        nextPromptText = withRotationSummary(
          key,
          mindMem ? `${mindMem}\n\n${wakeBody}` : wakeBody,
          { includeRecall: false, skipStaticHistory: isContinuation }
        );
        if (wakeSnapshot) {
          const isGrpSnap = String(key).startsWith('group:');
          const waitHint = isGrpSnap
            ? '回复前如需确认后续补充，用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等。'
            : '私聊完整问题请直接调用 qq_send_message 回复，不要先调 qq_wait_for_messages 干等。';
          nextPromptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，无需重复查询；partial=true 时用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。只针对 messages 里的当前新消息决定是否回复；recent 仅作前情背景（含更早积压未读），不要回头补答十几分钟或更久前的旧话。${waitHint}若你已调用 qq_send_message / qq_send_sticker / qq_send_speech / qq_send_voice 成功回复，系统会在本轮结束时自动推进已读水位，直接结束本轮即可，不要再额外多跑一轮去调 qq_mark_read；仅决定「不回复/只读跳过」时才调 qq_mark_read（或需改唤醒配置时调 qq_set_wake_config）。`;
        }
        // 护心镜 / 主宾对账：放在最后，靠近本轮指令，权重更高。
        nextPromptText = applyWakeShieldV2(key, nextPromptText, opts.wakeReason);
      } else if (!opts.silent && hasRotationSummary(key)) {
        nextPromptText = withRotationSummary(key, nextPromptText, { includeRecall: false, skipStaticHistory: isContinuation });
      }
      const memeTrigger = memeTriggerTextV2(key, wakeSnapshot);
      const livePromptText = withLiveContext(nextPromptText, memeTrigger, key, { isContinuation, wakeSnapshot, sessionId: metaSid });
      return { meta, isContinuation, needDrawHintForSession, drawGuideSentNow: Boolean(opts.wakeReason && (!isContinuation || (!meta?.drawGuideSent && needDrawHintForSession))), wakeState, wakeToken, wakeSnapshot, livePromptText };
    };

    const finishCliTurnV2 = (built, turnStartMs, cliRes) => {
      if (currentMode === 'reserved2' && !opts.silent) {
        const st = getSocialV2State(key);
        const sendToolSucceeded = Number(st?.lastAiReplyAt || 0) >= turnStartMs;
        const actionTaken = sendToolSucceeded || Number(st?.lastActionAt || 0) >= turnStartMs;
        if (actionTaken) {
          st.wakeConfig.noActionCount = 0;
        } else {
          st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
          const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
          if (st.wakeConfig.noActionCount >= limit) {
            log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
            st.wakeConfig = defaultWakeConfigV2();
            st.bootstrapSent = true;
            st.wakeConfig.noActionCount = 0;
          }
        }
        if (!sendToolSucceeded && st.proactiveReplyPending) {
          st.proactiveReplyPending = false;
        }
        saveSocialV2State();

        if (sendToolSucceeded || markReadCalledKeys.has(key)) {
          try {
            const through = readThroughSeqV2(st);
            if (through > Number(st.lastReadThroughSeq || 0) && acknowledgeMessagesV2(st, through) > 0) {
              saveSocialV2State();
              log(`[reserved2] ${key} 回合收尾自动推进已读水位到 seq${through}（CLI 模型已看过）`);
            }
          } catch {}
        }

        const directNoAction = Boolean(
          cliRes?.ok
          && (opts.wakeReason === 'private' || opts.wakeReason === 'atMention' || opts.wakeReason === 'photoOfMe')
          && !actionTaken
          && !markReadCalledKeys.has(key)
          && !wakeConfigUpdatedKeys.has(key)
        );
        let retryDirectSeq = 0;
        if (directNoAction && Array.isArray(st.unread) && st.unread.length > 0) {
          const lastSeq = Number(st.unread[st.unread.length - 1]?.seq || 0);
          if (lastSeq > 0 && directNoActionRetriedSeq.get(key) !== lastSeq) {
            directNoActionRetriedSeq.set(key, lastSeq);
            retryDirectSeq = lastSeq;
          }
        } else if (actionTaken || markReadCalledKeys.has(key)) {
          directNoActionRetriedSeq.delete(key);
        }

        if (pendingWakeKeys.has(key)) {
          pendingWakeKeys.delete(key);
          disarmPendingWakeLease(key);
          if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key) || sendToolSucceeded || String(key).startsWith('private:')) {
            ensureWakeableV2(st, { key });
            wakeConfigUpdatedKeys.delete(key);
            markReadCalledKeys.delete(key);
            wakeConfigMissCount.delete(key);
          } else {
            const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
            const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
            if (currentMiss < maxReminders) {
              wakeConfigMissCount.set(key, currentMiss);
              pendingWakeKeys.add(key);
              armPendingWakeLease(key);
              deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
                if (result && result.ok === false) {
                  pendingWakeKeys.delete(key);
                  disarmPendingWakeLease(key);
                }
              }).catch((error) => {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
              });
              log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
            } else {
              st.wakeConfig = defaultWakeConfigV2();
              wakeConfigMissCount.delete(key);
              saveSocialV2State();
              log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
            }
          }
        }
        // 延迟到 processPromptQueue 的 finally 将 entry.running 置回 false 之后再补发，
        // 避免 replayPendingWakeReasonsV2 -> scheduleWakeV2 误撞 promptRunning 把积压消息重新打回队列。
        const replayTimer = setTimeout(() => {
          if (currentMode === 'reserved2' && !opts.silent) {
            const replayed = replayPendingWakeReasonsV2(key);
            if (retryDirectSeq > 0 && (!replayed || replayed.action === 'skipped') && !getSocialV2State(key).pendingWakeTimer) {
              log(`[reserved2] ${key} 直聊/点名唤醒本轮未发言且未标已读，自动补发一次唤醒 (${opts.wakeReason}@seq${retryDirectSeq})`);
              scheduleWakeV2(key, opts.wakeReason);
            }
          }
        }, 0);
        replayTimer.unref?.();
      } else if (pendingWakeKeys.has(key)) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
      }
      clearBusyRetry(key);
      if (cliRes.response?.trim() && !opts.silent && currentMode !== 'reserved2' && !shouldBlockSilentReply(key)) {
        void auditAndSend(key, mdToPlain(cliRes.response)).catch(() => {});
      }
    };

    // ── Antigravity CLI 路由分支（仅接管配置启用的 private:* / group:*）──────
    if (antigravityCli.shouldUseForKey(key)) {
      const stPre = opts.wakeReason ? getSocialV2State(key) : socialV2.conversations.get(key);
      antigravityCli.maybeRotateBeforeTurn(key, {
        isSleeping: stPre ? isSleepingConfigV2(stPre) : false
      });
      const preCid = antigravityCli.getConversationId(key);
      const preStickerSemanticIds = await recallSemanticStickerIds();
      const cliBuilt = assembleDeliverPayload(preCid ? `agy:${preCid}` : '', {
        roleName: cfg.antigravityCli?.roleCard || '',
        preferBuiltinSearch: true,
        semanticIds: preStickerSemanticIds
      });
      if (cliBuilt.skippedWake) return skipWake();
      if (cliBuilt.wakeSnapshot && cliBuilt.wakeState
          && socialV2.conversations.get(canonicalV2Key(key)) === cliBuilt.wakeState
          && cliBuilt.wakeState.agentToken === cliBuilt.wakeToken) {
        noteModelMessagesV2(cliBuilt.wakeState, [...cliBuilt.wakeSnapshot.messages, ...cliBuilt.wakeSnapshot.recent]);
      }
      let simPresetBlock = '';
      if (!cliBuilt.isContinuation && currentMode === 'reserved2' && !opts.silent) {
        try {
          const presetName = knownPresetName(cfg.socialV2?.agentPreset) || PRESET_NAMES.v2;
          const { prefix } = readPresetPromptText(presetName);
          if (prefix && prefix.trim()) {
            const activeModel = cfg.antigravityCli?.model || 'gemini-4-hydrogen-low';
            simPresetBlock = `${prefix.replace(/\{\{model\}\}/g, activeModel).trim()}\n\n`;
          }
        } catch {}
      }
      const mediaNote = Array.isArray(opts.media) && opts.media.length > 0
        ? `\n\n[提示：对方本轮附带了 ${opts.media.length} 张图片；平时闲聊/水群图片无需查看，**只有对方明确喊你看图或需要照图参考时**才调用 qq_get_message_images]`
        : '';
      const pcControlNote = antigravityCli.isOwnerPcControlKey(key)
        ? '\n\n[最高优先级覆盖 · 主人私聊本机控制权限已开启：当前为你主人的私人管理对话，已特批解除上方「没有本地工具」限制，可直接按主人要求执行系统命令、启动程序或读写电脑文件（破坏性删改前务必看清路径）；所有群聊与非主人私聊仍严格锁在沙箱内]'
        : '';
      const turnStartMs = Date.now();
      const isOwnerTurn = Boolean(cfg.ownerQQ && key === `private:${cfg.ownerQQ}`);
      botPermissions?.resetTurnImages?.(key);
      const slot = await trafficGuard.acquireTurnSlot({ key, isOwner: isOwnerTurn });
      if (!slot.ok) {
        log(`[traffic-guard] 拒绝本次 CLI 唤醒 ${key}: ${slot.error}`);
        if (opts.wakeReason) skipWake();
        return { ok: false, error: slot.error, throttled: true };
      }
      const didActInTurn = () => Boolean(cliBuilt.wakeState && (
        Number(cliBuilt.wakeState.lastAiReplyAt || 0) >= turnStartMs
        || Number(cliBuilt.wakeState.lastActionAt || 0) >= turnStartMs
      ));
      let cliRes;
      try {
        try { liveWhatTouch(key, { phase: 'thinking', tool: '', since: turnStartMs }); } catch {}
        cliRes = await antigravityCli.runTurn({
          key,
          promptText: `${simPresetBlock}${cliBuilt.livePromptText}${mediaNote}${pcControlNote}`,
          didActFn: didActInTurn,
        });
        if (!cliRes?.switchedToInternalFallback) {
          trafficGuard.recordLlmOutcome({ ok: Boolean(cliRes?.ok), errorText: cliRes?.error || '' });
        } else if (cliRes?.ok) {
          trafficGuard.recordLlmOutcome({ ok: true, errorText: '' });
        }
      } finally {
        slot.release();
      }
      try { liveWhatTouch(key, { phase: 'idle', tool: '', since: Date.now() }); } catch {}

      if (cliRes.ok) {
        if (!opts.silent) consumeRotationSummary(key);
        const postMeta = cliRes.conversationId ? getSessionPromptMeta(`agy:${cliRes.conversationId}`) : null;
        if (postMeta) {
          postMeta.promptCount += 1;
          if (cliBuilt.needDrawHintForSession) postMeta.lastDrawTriggerAt = Date.now();
          if (cliBuilt.drawGuideSentNow) postMeta.drawGuideSent = true;
          saveSessionPromptMeta();
        }
        antigravityCli.maybeRotateAfterTurn(key);
        finishCliTurnV2(cliBuilt, turnStartMs, cliRes);
        if (cfg.ownerQQ && antigravityCli.maybeCheckLowQuotaAlert) {
          void antigravityCli.maybeCheckLowQuotaAlert().then((alertMsg) => {
            if (alertMsg) return sendToQQ(`private:${cfg.ownerQQ}`, redactSensitiveText(alertMsg));
          }).catch(() => {});
        }
        return { ok: true, backend: 'antigravity-cli', conversationId: cliRes.conversationId };
      }

      if (opts.wakeReason === 'proactiveCheck' && cliBuilt.wakeState) {
        cliBuilt.wakeState.proactiveReplyPending = false;
        saveSocialV2State();
      }
      const repliedInTurn = Boolean(cliBuilt.wakeState && Number(cliBuilt.wakeState.lastAiReplyAt || 0) >= turnStartMs);
      const cliAlreadyActed = repliedInTurn || Boolean(cliBuilt.wakeState && Number(cliBuilt.wakeState.lastActionAt || 0) >= turnStartMs);
      const notifyCliErrorToOwner = (errMsg, alreadyActed, enteredCooldown) => {
        try {
          if (!cfg.ownerQQ) return;
          const alertText = antigravityCli.maybeBuildOwnerAlert(key, errMsg, {
            fallbackToDsh: cfg.antigravityCli?.fallbackToDsh === true,
            alreadyActed,
            repliedInTurn,
            switchedToInternalFallback: Boolean(cliRes?.switchedToInternalFallback),
            internalFallbackModel: cliRes?.internalFallbackModel || cfg.antigravityCli?.fallbackModel || '',
            primaryCooldownSec: Number(cliRes?.primaryCooldownSec || 0),
            enteredCooldown,
          });
          if (!alertText) return;
          const safeAlert = redactSensitiveText(alertText);
          void sendToQQ(`private:${cfg.ownerQQ}`, safeAlert).catch(() => {});
        } catch {}
      };
      if (cliAlreadyActed) {
        log(`[Antigravity CLI] ${key} 本轮虽异常收尾（${cliRes.error}）但已${repliedInTurn ? '实际发言' : '标记已读/执行动作'}，跳过回落防重复回复`);
        // 若是活跃群聊正常推进直到总时长封顶退出且已回复，不发"建议切换账号"惊扰管理员
        if (!cliRes.timedOut) notifyCliErrorToOwner(cliRes.error, true, cliRes.enteredCooldown);
        if (!opts.silent) consumeRotationSummary(key);
        finishCliTurnV2(cliBuilt, turnStartMs, cliRes);
        return { ok: true, backend: 'antigravity-cli', partialError: cliRes.error };
      }
      notifyCliErrorToOwner(cliRes.error, false, cliRes.enteredCooldown);
      if (cfg.antigravityCli?.fallbackToDsh !== false) {
        antigravityCli.markFallback(key, cliRes.error);
        log(`[Antigravity CLI] ${key} 投递失败（${cliRes.error}），本轮自动回落 DSH`);
      } else {
        const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(String(cliRes.error || '')) ? '（含敏感信息，已隐藏）' : String(cliRes.error || '未知错误');
        return { ok: false, error: safeErrText };
      }
    }

    // ── 通用 OpenAI / DeepSeek API Key 直连分支（免客户端备选，默认关闭）──
    if (openAiCompat.shouldUseForKey(key)) {
      const oaiBuilt = assembleDeliverPayload('', { preferBuiltinSearch: true });
      if (oaiBuilt.skippedWake) return skipWake();
      if (oaiBuilt.wakeSnapshot && oaiBuilt.wakeState
          && socialV2.conversations.get(canonicalV2Key(key)) === oaiBuilt.wakeState
          && oaiBuilt.wakeState.agentToken === oaiBuilt.wakeToken) {
        noteModelMessagesV2(oaiBuilt.wakeState, [...oaiBuilt.wakeSnapshot.messages, ...oaiBuilt.wakeSnapshot.recent]);
      }
      const oaiStartMs = Date.now();
      const isOwnerOai = Boolean(cfg.ownerQQ && key === `private:${cfg.ownerQQ}`);
      botPermissions?.resetTurnImages?.(key);
      const slot = await trafficGuard.acquireTurnSlot({ key, isOwner: isOwnerOai });
      if (!slot.ok) {
        if (opts.wakeReason) skipWake();
        return { ok: false, error: slot.error, throttled: true };
      }
      let oaiRes;
      try {
        oaiRes = await openAiCompat.runTurn({
          key,
          promptText: oaiBuilt.livePromptText,
          wakeToken: oaiBuilt.wakeToken,
        });
        trafficGuard.recordLlmOutcome({ ok: Boolean(oaiRes?.ok), errorText: oaiRes?.error || '' });
      } finally {
        slot.release();
      }
      if (oaiRes.ok) {
        if (!opts.silent) consumeRotationSummary(key);
        finishCliTurnV2(oaiBuilt, oaiStartMs, oaiRes);
        return { ok: true, backend: 'openai-compat', conversationId: oaiRes.conversationId };
      }
      const safeErr = shouldAuditKey(key) && SENSITIVE_RE.test(String(oaiRes.error || '')) ? '（含敏感信息，已隐藏）' : String(oaiRes.error || '未知错误');
      return { ok: false, error: safeErr };
    }

    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    const dshStickerSemanticIds = await recallSemanticStickerIds();
    const built = assembleDeliverPayload(sessionId, { semanticIds: dshStickerSemanticIds });
    if (built.skippedWake) return skipWake();
    const { meta, isContinuation, needDrawHintForSession, wakeState, wakeToken, wakeSnapshot, livePromptText } = built;
    let content = [{ type: 'text', text: livePromptText }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: livePromptText }, ...imageParts];
    }
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    // 思考分级：只对"真有入站消息"的唤醒回合判档，主动开题/退场等自生成回合照旧
    if (wakeSnapshot) await applyThinkGate(key, sessionId, wakeSnapshot, opts);
    if (opts.farewell) social.exitingSessions.add(sessionId);
    const isOwnerDshTurn = Boolean(cfg.ownerQQ && key === `private:${cfg.ownerQQ}`);
    botPermissions?.resetTurnImages?.(key);
    const dshSlot = await trafficGuard.acquireTurnSlot({ key, isOwner: isOwnerDshTurn });
    if (!dshSlot.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (opts.wakeReason) skipWake();
      return { ok: false, error: dshSlot.error, throttled: true };
    }
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
      const promptOk = Boolean(accepted?.result?.ok);
      const promptErr = promptOk ? '' : `${accepted?.result?.error?.code || ''}: ${accepted?.result?.error?.message || ''}`;
      trafficGuard.recordLlmOutcome({ ok: promptOk, errorText: promptErr });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (opts.wakeReason === 'proactiveCheck' && wakeState) {
        wakeState.proactiveReplyPending = false;
        saveSocialV2State();
      }
      trafficGuard.recordLlmOutcome({ ok: false, errorText: error?.message ?? String(error) });
      throw error;
    } finally {
      dshSlot.release();
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (opts.wakeReason === 'proactiveCheck' && wakeState) {
        wakeState.proactiveReplyPending = false;
        saveSocialV2State();
      }
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      const retryNotice = scheduleBusyReactivation(key, errText);
      const isGroup = key.startsWith('group:');
      const ownerQQ = cfg.ownerQQ;
      const ownerKey = ownerQQ ? `private:${ownerQQ}` : null;
      if (isGroup) {
        log(`[群聊静默拦截] 消息未被接受 (${key})：${safeErrText}，群内已保持静默`);
        if (ownerKey) {
          try {
            await sendToQQ(ownerKey, `⚠️【群聊消息未接受·已保持群内静默】\n📍 来源：${key}\n🚨 原因：\n${safeErrText}${retryNotice}`);
          } catch {}
        }
      } else if (!opts.silent) {
        await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}${retryNotice}`);
      }
      return { ok: false, error: safeErrText };
    }
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (!opts.silent) consumeRotationSummary(key);
    if (meta) {
      meta.promptCount += 1;
      if (needDrawHintForSession) meta.lastDrawTriggerAt = Date.now();
      if (built.drawGuideSentNow) meta.drawGuideSent = true;
      saveSessionPromptMeta();
    }
    if (accepted.result.value.command?.text && !opts.silent && currentMode !== 'reserved2' && !shouldBlockSilentReply(key)) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && (opts.silent || shouldBlockSilentReply(key)) && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    return { ok: true };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = randInt(minDelay, maxDelay);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  function socialLoopTick() {
    if (!isSocialEnabled()) return;
    const now = Date.now();
    // 所有"发过消息或已有状态"的群都参与状态机（观望中的群也做主动判定）
    const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
    for (const key of keys) {
      const st = socialState(key);
      if (st.phase === 'idle') {
        // ── 观望阶段：第三种触发（主动开话题，仅群聊生效） ─────────────────
        if (cfg.social?.proactiveEnabled !== false && key.startsWith('group:')) {
          const arr = social.recentMessages.get(key) ?? [];
          const lastMsgTime = arr.length ? arr[arr.length - 1].time : 0;
          const idleThreshold = Number(cfg.social?.proactiveIdleThresholdMs ?? 1800000);
          if (now - lastMsgTime >= idleThreshold) {
            if (!st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
            }
            if (now >= st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
              if (Math.random() < Number(cfg.social?.proactiveProbability ?? 0.2)) {
                enterActive(key);
                const roleHint = currentRoleHint({ isGroup: String(key).startsWith('group:'), chatKey: key });
                const promptText = buildProactivePrompt(key, roleHint);
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主动开话题'
                );
                log(`社交模式：${key} 观望期主动开话题，进入活跃`);
                mind.ledger.record('decision', { what: 'proactive-roll', chatKey: key, p: Number(cfg.social?.proactiveProbability ?? 0.2), roll: 'hit', why: '冷场主动开话题' });
              } else {
                mind.ledger.record('decision', { what: 'proactive-roll', chatKey: key, p: Number(cfg.social?.proactiveProbability ?? 0.2), roll: 'miss', why: '冷场掷骰未中，继续观望' });
              }
            }
          }
        }
      } else if (st.phase === 'active') {
        // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
        if (triggerActiveDurationExit(key, st, now)) continue;
        if (now >= st.nextCheckAt) {
          const newMsgs = (social.recentMessages.get(key) ?? []).filter((m) => m.time > st.lastCheckAt);
          st.lastCheckAt = now;
          st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
          if (newMsgs.length) {
            st.lastActiveMessageAt = now;
            const mustReply = key.startsWith('private:') || newMsgs.some((m) => m.quoteTargetIsSelf || isMustReplyText(m.plain ?? m.text));

            // 选择性沉默：只对非必须回的普通闲聊生效；直接提问/点名永远走正常回复
            if (!mustReply) {
              // 基准沉默概率；刚发过言后有人快速接话时不沉默，避免“活跃到一半突然不接”
              let skipProb = Math.min(1, Math.max(0, Number(cfg.social?.skipProbability ?? 0.3)));
              const sinceAiReply = now - (st.lastAiReplyAt || 0);
              if (sinceAiReply < 60000) skipProb = 0;
              const pressure = Math.min(0.5, newMsgs.length * 0.1);
              skipProb = Math.max(0, skipProb - pressure);
              if (Math.random() < skipProb) {
                log(`社交模式：活跃期 ${key} 跳过 ${newMsgs.length} 条普通消息（选择性沉默，skip=${skipProb.toFixed(2)}）`);
                mind.ledger.record('decision', { what: 'skip-roll', chatKey: key, p: skipProb, roll: 'miss', why: '选择性沉默（看到了，这轮不想接）', msgCount: newMsgs.length });
                // 真人"看到了但没回"：保留到 silentContext，下次投递时一起带给模型
                const silent = social.silentContext.get(key) ?? [];
                silent.push(...newMsgs);
                social.silentContext.set(key, silent.slice(-30));
                for (const m of newMsgs) appendSummary(key, m.sender, m.text, m.plain ?? m.text, m.isOwner, m.media ?? [], m.messageId ?? '');
                continue;
              }
            }

            // 投递时把之前沉默但"已看到未回应"的消息一并带给模型（真人视角：我看到过，只是当时没接）
            const seenMsgs = social.silentContext.get(key) ?? [];
            const promptMsgs = [...seenMsgs, ...newMsgs];
            social.silentContext.delete(key);
            const promptText = buildBatchPrompt(key, promptMsgs, !mustReply);
            const batchMedia = promptMsgs.flatMap((m) => Array.isArray(m.media) ? m.media : []);
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '活跃期回应',
              false,
              batchMedia
            );
            log(`社交模式：活跃期 ${key} 检测到 ${newMsgs.length} 条新消息${seenMsgs.length ? `（含 ${seenMsgs.length} 条之前沉默的）` : ''}`);
          } else if (now - st.lastActiveMessageAt >= Number(cfg.social?.idleWindowMs ?? 180000)) {
            // 冷场：大概率回观望；小概率让 AI 说一句（试探群友是否还在）
            if (Math.random() < Number(cfg.social?.idleRetryProbability ?? 0.25)) {
              st.phase = 'probing';
              st.probeDeadline = now + Number(cfg.social?.idleRetryWaitMs ?? 120000);
              const promptText = buildProbePrompt(key);
              scheduleSocialReply(
                key, promptText,
                Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                '冷场试探'
              );
              log(`社交模式：${key} 冷场，AI 试探性说一句`);
            } else {
              leaveActive(key);
              log(`社交模式：${key} 冷场，回到观望`);
            }
          }
        }
      } else if (st.phase === 'exiting') {
        // 退场中：等待 AI 的收尾发言完成后进入观望。
        // 这里不做任何参与/冷场判定，新消息由 handleIncoming 转入摘要。
        // 极端兜底：超过 60 分钟仍未完成（如 DSH 长时间离线），强制回观望，避免状态卡死。
        if (now - st.activeExitAt > 60 * 60 * 1000) {
          log(`社交模式：${key} 退场等待超时（60 分钟），强制回到观望`);
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          const sid = state.sessions[key];
          if (sid) social.exitingSessions.delete(sid);
        }
      } else if (st.phase === 'probing' && now > st.probeDeadline) {
        // 试探后仍无人说话 → 100% 回观望
        leaveActive(key);
        log(`社交模式：${key} 试探无回应，回到观望`);
      }
    }
  }

  function startSocialLoop() {
    if (social.loopTimer) clearInterval(social.loopTimer);
    social.loopTimer = setInterval(socialLoopTick, 5000);
    social.loopTimer.unref?.();
  }

  function stopSocialLoop() {
    if (!social.loopTimer) return;
    clearInterval(social.loopTimer);
    social.loopTimer = null;
  }

  function syncSocialLoopTimer() {
    if (isSocialEnabled()) {
      if (!social.loopTimer) startSocialLoop();
    } else {
      stopSocialLoop();
    }
  }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(k, m.messageId, m.media, m.text)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k);
      } catch (error) {
        log(`摘要投喂创建会话失败 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = currentRoleHint({ isGroup: String(k).startsWith('group:'), chatKey: k });
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n${lines}\n\n【最近对话】\n${buildContextBlock(k)}\n\n你不需要回复，只需记住这些内容，后续聊天会更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投喂群聊摘要 (${k}) ${entry.items.length} 条`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投喂被拒 (${k}): ${result.error || '未知错误'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投喂失败 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  syncSocialLoopTimer();

  // 当前角色扮演提示：读 state/current-role.json + roles/<角色>.md，
  // 由桥接注入到 QQ 群消息（群友无法通过对话修改，只能由管理端写该文件）。
  // 缓存 key 为两个文件的 mtime，mtime 未变时直接返回，避免每次同步读文件。
  let roleHintCache = new Map();
  // 原始人格卡（按角色名 + mtime/size 缓存，支持主全局卡与 Antigravity CLI 专用卡并行缓存）。
  function roleRawContent(overrideRole = '') {
    try {
      const requested = String(overrideRole || '').trim();
      const rawName = requested || readRoleState().role;
      if (!rawName) return '';
      const safeName = sanitizeRoleName(rawName);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) {
        return requested ? roleRawContent('') : '';
      }
      const stateStat = fs.statSync(ROLE_STATE_FILE);
      const roleStat = fs.statSync(roleFile);
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      const cached = roleHintCache.get(safeName);
      if (cached && cached.key === cacheKey) return cached.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache.set(safeName, { key: cacheKey, raw });
      return raw;
    } catch {
      return '';
    }
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // 群聊、外部渠道或非主人私聊上下文同步剥离 〔私密〕/〔私聊专属〕/owner_only 段落，**再**按上限截断。
  function shouldStripPrivateRole(opts = {}) {
    if (opts?.isGroup === true || opts?.isExternal === true || opts?.audience === 'group' || opts?.audience === 'external') {
      return true;
    }
    const ck = String(opts?.chatKey || '');
    if (ck.startsWith('group:')) return true;
    if (ck.startsWith('private:')) {
      const uid = ck.slice('private:'.length).trim();
      const ownerId = String(cfg?.ownerQQ || cfg?.qq?.ownerQQ || '').trim();
      // Fail-Closed：private:* 仅在明确核对为主人或主人备用号时才放行 〔私密〕/owner_only 段
      if (!ownerId || !uid) return true;
      if (uid !== ownerId) {
        const alts = new Set((cfg?.ownerAltQQs || cfg?.qq?.ownerAltQQs || []).map((x) => String(x).trim()).filter(Boolean));
        if (!alts.has(uid)) return true;
      }
    }
    return false;
  }
  function roleHintForMode(mode, overrideRole = '', opts = {}) {
    let source = roleRawContent(overrideRole);
    if (shouldStripPrivateRole(opts)) source = stripPrivateRoleSections(source);
    const selected = selectRoleText(source, mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint(opts = {}) {
    return roleHintForMode('v1', '', opts);
  }

  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
  // 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  // 检测二代发送内容里“分条断点不自然”的情况：某条消息以逗号/顿号等非终止标点结尾，
  // 或以“的/了/吗/呢/吧/是/在/把/被/让/给”等通常需要接后续成分的词结尾，下一条又紧跟中文内容，
  // 说明 AI 很可能把同一句话拆到了两条消息里。这里只做软提醒，不拦截、不改写。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    // 这些是常见“短句但完整”的结尾，不应因为以“的/了”等结尾就被当成半句话。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  function currentRoleHintV2(overrideRole = '', opts = {}) {
    // 先按 〔二代〕/〔一代〕 标记筛小节（群聊同时剥离 〔私密〕 段落）；下面的逐行过滤只是给「没标记的老卡片」兜底。
    const raw = roleHintForMode('v2', overrideRole, opts);
    if (!raw) return '';
    // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
    // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
    // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
    // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const now = Date.now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (!raw) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息归属校验：防止跨会话读取其他群/私聊消息。
      // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
        if (rawGroup != null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (rawUser == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }

  // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    let info = await resolveReplyInfo(kind, convId, refStr);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    return null;
  }

  // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
  async function isQuoteTargetSelf(message, kind, id, selfId) {
    if (!Array.isArray(message) || selfId == null) return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  // ── 二代仿真模式（reserved2）唤醒调度 ──────────────────────────────────
  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = [], atSelf = false, fromBotPeer = false) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    // 存储层的归一化**不能只留 kind/file/url/faceId**：reserved2 的图片/表情工具
    // （findMessageMedia → fetchOneBotImage / fetchMediaData）只从这里的产物取字段。
    // 丢了 emojiId/subType，fetchOneBotImage 的 isSticker 判定为假 ⇒ 市场/收藏表情会先走
    // 必然失败的 get_image、且 emoji_id 推出的 CDN 兜底整条失效（见 extractMediaFromSegments
    // 与「部分表情 20 秒超时」的根因）；丢了 summary，模型只看到「[图片1]」而不是「[表情:给你糖吃]」；
    // kind 被拍平还会让 mface（市场表情）被当成普通图片。
    const safeMedia = Array.isArray(media) ? media.map((m) => {
      const kind = m?.kind === 'face' ? 'face' : (m?.kind === 'sticker' ? 'sticker' : (m?.kind === 'video' ? 'video' : 'image'));
      const item = { kind };
      if (m?.file) item.file = String(m.file);
      if (m?.url) item.url = String(m.url);
      if (m?.path) item.path = String(m.path);
      if (m?.faceId) item.faceId = String(m.faceId);
      if (m?.emojiId) item.emojiId = String(m.emojiId);
      if (m?.summary) item.summary = sanitizeMediaSummary(m.summary);
      if (m?.subType) item.subType = String(m.subType);
      return item;
    }).filter((m) => (m.kind === 'face' ? !!m.faceId : !!(m.file || m.url || m.path || m.emojiId))) : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 个最近见过的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: messageId != null ? String(messageId) : null,
      sender,
      userId: userId != null ? String(userId) : null,
      text: truncateText(String(textContent), 1000),
      plain: truncateText(String(plainContent ?? textContent), 1000),
      tail: truncateTextTail(String(plainContent ?? textContent), 1000),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      atSelf: !!atSelf,
      fromBotPeer: !!fromBotPeer,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: safeMedia,
      hasMedia: safeMedia.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    // 主动私信追踪：对方一开口就算「回了」，清零连续主动未回轮数，下一条主动消息可以正常发。
    st.proactiveReplyPending = false;
    st.proactiveRepliedAt = Date.now();
    st.proactiveUnansweredCount = 0;
    st.preSleepWaitSatisfiedAt = 0; // 有新消息进来，之前的“沉睡前已等待/已观察”作废
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    const lowerPlain = String(plainContent ?? textContent ?? '');
    for (const t of st.activeTopics || []) {
      if (!t || typeof t !== 'object') continue;
      const topicHit = String(t.text || '').length > 0 && lowerPlain.includes(String(t.text || '').slice(0, 10));
      const participantHit = Array.isArray(t.participants) && t.participants.some((p) => p && lowerPlain.includes(String(p)));
      if (topicHit || participantHit) t.lastMentionAt = Date.now();
    }
    saveSocialV2State();
  }

  // 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    // 主动私信追踪：对方一开口就算「回了」，清零连续主动未回轮数，下一条主动消息可以正常发。
    st.proactiveReplyPending = false;
    st.proactiveRepliedAt = Date.now();
    st.proactiveUnansweredCount = 0;
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State();
    return msg;
  }

  /**
   * 回合收尾：把这一轮真实说的话推进到深海心智。
   *
   * 2026-10-26 修：mind.afterResponse 原来只挂在旧版路径和「没说话」的分支上，
   * 而二代恰恰全靠工具发消息（工具发送成功后立刻 continue，跳过自动转发那段），
   * 结果真正说话的回合从来不推进心智：PAD 情绪、疲劳累积、群友关系、账本全都是死的。
   *
   * 幂等：同一 sessionId 的同一回合只推一次（工具能连发多条，不能重复累加）。
   */
  const mindAfterResponseDone = new Map(); // sessionId -> 已推进到的 lastActionAt
  /**
   * 二代工具发消息成功后调用：把"这一轮真的说了什么"推进心智。
   *
   * 触发用户与用户原话从该会话最近一条来信取（工具侧拿不到 turn 的上下文）。
   */
  function noteMindAfterToolSend(key, messages) {
    if (cfg.mind?.enabled === false) return;
    try {
      const sid = state.sessions?.[key];
      const st = socialV2.conversations.get(canonicalV2Key(key));
      const lastIncoming = [...(Array.isArray(st?.recentMessages) ? st.recentMessages : [])]
        .reverse().find((m) => m && !m.isSelf);
      const replyText = (Array.isArray(messages) ? messages : []).filter(Boolean).join('\n');
      if (!replyText) return;
      runMindAfterResponse({
        sessionId: sid,
        key,
        userId: String(lastIncoming?.userId || ''),
        userText: String(lastIncoming?.plain || lastIncoming?.text || ''),
        replyText
      });
    } catch (e) {
      log(`[Mind] 工具发送后推进异常: ${e?.message ?? e}`);
    }
  }

  function runMindAfterResponse({ sessionId, key, userId, userText, replyText, skipped = false, skipReason = '' }) {
    if (cfg.mind?.enabled === false) return;
    try {
      // 幂等键用「回合起点」而不是 sessionId：工具能在一轮里连发多条消息，
      // 用 sessionId 会让整轮只算一次；但 sessionId 也不能重复累加同一轮两次。
      // 这里用 v2TurnStartAt（turn/start 记下的时间戳）作为回合指纹，回合结束会清掉。
      if (!skipped && sessionId) {
        const turnTag = `t${Number(v2TurnStartAt.get(sessionId)) || 0}`;
        if (mindAfterResponseDone.get(sessionId) === turnTag) return;
        mindAfterResponseDone.set(sessionId, turnTag);
        if (mindAfterResponseDone.size > 500) {
          const firstKey = mindAfterResponseDone.keys().next().value;
          if (firstKey !== undefined) mindAfterResponseDone.delete(firstKey);
        }
      }
      // 记录回话前的情绪位置，用于判断这一轮是否发生了「情绪大幅跳变」
      const before = (() => {
        try {
          const s = mind.mood.load().L1;
          return { P: Number(s.P) || 0, A: Number(s.A) || 0, D: Number(s.D) || 0 };
        } catch { return null; }
      })();
      mind.afterResponse({
        chatKey: key,
        userId: String(userId || ''),
        userText: String(userText || ''),
        replyText: String(replyText || ''),
        skipped,
        skipReason
      });
      // 主动私信追踪（2026-11-10）：这一轮真的说出去了，记下内容供下一轮防复读。
      try {
        const ck = canonicalV2Key(key);
        const stP = socialV2.conversations.get(ck);
        if (stP?.proactiveReplyPending && !skipped) {
          stP.proactiveReplyPending = false;
          stP.lastProactiveText = String(replyText || '').slice(0, 500);
          stP.lastProactiveAt = Date.now();
          stP.proactiveUnansweredCount = Math.max(0, Number(stP.proactiveUnansweredCount) || 0) + 1;
          saveSocialV2State();
        }
      } catch {}
    } catch (e) {
      log(`[Mind] 回合收尾异常: ${e?.message ?? e}`);
    }
  }

  function recordSentMessagesV2(key, messages) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const text = redactKnownTokensOnly(String(list[i] ?? '')).slice(0, 200);
      st.recentMessages.push({
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isOwner: true,
        ownerLabel: '我',
        isSelf: true,
        time: now + i * 1000
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    // AI 实际发言/参与了，说明这轮选择“继续回复”，沉睡前观察状态作废；下次想睡需重新走 5 分钟等待。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
    if (key.startsWith('group:') && list.length > 0) {
      try {
        botPeerTracker.onSelfSent(key, cfg.botPeers || {}, log);
      } catch (err) {
        log('[bot-peers] onSelfSent error:', err?.message || err);
      }
    }
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
      // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  // ── 分时段推荐唤醒概率 ────────────────────────────────────────────────────
  // 需求：不同时段用不同的「普通消息随机唤醒」概率（白天热闹多接、深夜安静少醒）。
  // 两层生效：① evaluateWakeTriggerV2 掷骰时按时段概率（替换 AI 配置里的概率值，
  // 但 AI 显式设 0 = 明确不要随机唤醒，尊重之）；② qq_get_prompt 的推荐值与推荐
  // hint 里的概率数字按当前时段动态返回，AI 设置唤醒配置时天然对齐。
  // 配置：config.json 顶层 wakeProbabilitySchedule { enabled, default, rules[] }，
  // rules 元素 { startHour, endHour, probability }，start>end 表示跨午夜区间。
  // 控制台「二代仿真 → 唤醒推荐」页可编辑（保存走 /api/socialV2/config）。
  function wakeScheduleCfg() {
    const raw = cfg.wakeProbabilitySchedule ?? {};
    const clampP = (v) => Math.min(1, Math.max(0, Number(v) || 0));
    const hour = (v) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) && n >= 0 && n <= 23 ? n : null;
    };
    const rules = [];
    for (const r of (Array.isArray(raw.rules) ? raw.rules : [])) {
      if (!r || typeof r !== 'object') continue;
      const startHour = hour(r.startHour);
      const endHour = hour(r.endHour);
      if (startHour === null || endHour === null || startHour === endHour) continue; // 非法规则静默丢弃（零点重叠等于全天，无意义）
      rules.push({ startHour, endHour, probability: clampP(r.probability) });
    }
    return {
      enabled: raw.enabled === true && rules.length > 0,
      default: clampP(raw.default ?? 0.05),
      rules
    };
  }

  /** 当前小时的生效概率：时段表关闭时返回 null（调用方回退到 AI 配置/推荐值）。 */
  function scheduledWakeProbability() {
    const sc = wakeScheduleCfg();
    if (!sc.enabled) return null;
    const h = new Date().getHours();
    for (const r of sc.rules) {
      // start<end：[start, end) 普通区间；start>end：跨午夜 [start,24)+[0,end)
      const inRange = r.startHour < r.endHour
        ? (h >= r.startHour && h < r.endHour)
        : (h >= r.startHour || h < r.endHour);
      if (inRange) return r.probability;
    }
    return sc.default;
  }

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, options = {}) {
    if (kind === 'private') return 'private';
    // 睡眠零 token 缓冲（2026-11-10，默认关）：她睡着时群消息只进未读、不叫醒，
    // 醒来第一轮一起补看。直接 @ 她 / 引用她 仍然叫醒，避免错过急事。
    if (cfg.mind?.sleepBuffer?.enabled === true) {
      try {
        if (mind.life.getSleepState()?.sleeping) {
          const atSelf = Array.isArray(event?.message)
            && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
          if (!(atSelf || quoteTargetIsSelf)) return null;
        }
      } catch {}
    }
    if (options?.selfImageDetected) return 'photoOfMe';
    // 点歌只认私聊和点名（见 isSingAddressedToSelf）：别人点给别的机器人的歌不算。
    if (isSingingRequest(plainContent || textContent, {
      kind,
      isOwner: options?.isOwner,
      quoteTargetIsSelf,
      atSelf: messageAtSelf(event),
      fromBotPeer: options?.fromBotPeer
    })) return 'singRequest';
    // 刚唱完歌 5 分钟内群友赞美/反馈（如“好听”、“太棒了”、“再来一首”），高优先级唤醒
    if (st.lastSingAt && (Date.now() - st.lastSingAt < 300000) && isSingPraiseIntent(plainContent || textContent)) {
      return 'singPraise';
    }
    const tr = st.wakeConfig?.triggers ?? {};
    let candidateReason = null;
    if (tr.anyMessage) candidateReason = 'anyMessage';
    if (!candidateReason && tr.atMention) {
      const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      if (atSelf || quoteTargetIsSelf) return 'atMention';
    }
    if (!candidateReason && tr.nameMention && selfNickname) {
      const lower = String(plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (!candidateReason && Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) { candidateReason = `keyword:${kw}`; break; }
        } else if (lower.includes(kwStr)) {
          candidateReason = `keyword:${kw}`;
          break;
        }
      }
    }
    if (!candidateReason && tr.question && isDirectedAtAi(plainContent)) candidateReason = 'question';
    if (!candidateReason && Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    if (!candidateReason && Number(tr.probability) > 0 && Math.random() < (scheduledWakeProbability() ?? Number(tr.probability))) candidateReason = 'probability';
    if (!candidateReason) return null;
    const DIRECT_WAKE_REASONS = new Set(['atMention', 'nameMention', 'photoOfMe', 'singRequest', 'singPraise', 'private']);
    const isDirectWake = DIRECT_WAKE_REASONS.has(candidateReason)
      || String(candidateReason).startsWith('speaker:')
      || Boolean(quoteTargetIsSelf);
    const isExplicitWake = isDirectWake
      || String(candidateReason).startsWith('keyword:')
      || candidateReason === 'question'
      || Boolean(options?.isOwner);
    if (botPermissions && key.startsWith('group:') && !isExplicitWake) {
      const gid = key.slice('group:'.length);
      const autoRole = 'autonomous';
      const autoPerm = botPermissions.checkAction({ action: 'autonomousSpeak', groupId: gid, role: autoRole });
      if (!autoPerm.allowed) {
        log(`[bot-permissions] 拦截群内自主插话 ${key} (${candidateReason}, role=${autoRole}): ${autoPerm.reason || '权限策略已禁止'}`);
        return null;
      }
    }
    if (silenceJudge) {
      const judgeRes = silenceJudge.evaluate({
        key,
        reason: candidateReason,
        text: plainContent || textContent,
        recentMessages: st.recent || [],
        isDirect: isDirectWake,
      });
      if (!judgeRes.speak) {
        log(`[silence-judge] 拦截低价值唤醒 ${key} (${candidateReason}, score=${judgeRes.score}): ${String(plainContent || textContent).slice(0, 40)}`);
        return null;
      }
    }
    return candidateReason;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  function readThroughSeqV2(st, additional = []) {
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, or when the buffer
    // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
    // again). Scoping the skip to the real buffer range is what keeps this from ever
    // stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) {
      // Agent 收尾若漏传 throughSeq，只标到「确实展示给过模型的最后水位」，防止误清收尾期间刚进来的未读。
      return isAgent ? readThroughSeqV2(st) : null;
    }
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  /**
   * 发送前轻检：
   *   1) 检查模型读取/唤醒后是否新来了同对话人/私聊/@她的新消息，每轮最多拦截 1 次并回吐新消息；
   *   2) 群聊只有旁人插话而未传 replyToMessageId 时，按称呼与话题匹配最近 120 秒已读消息（多话题模糊时不盲目引用）。
   */
  function runPreSendGuardV2(key, st, { replyToMessageId = null, atUserId = null, allowAutoQuote = true, replyText = '' } = {}) {
    const sid = state.sessions[key] || null;
    const turnTag = computeTurnTag({ sessionId: sid, v2TurnStartAt, st });
    const seenSeq = readThroughSeqV2(st);
    const alreadySentInTurn = !!(sid && sendToolSucceededSessions.has(sid));
    const sendCfg = cfg.socialV2?.send ?? {};
    const now = Date.now();
    const guard = evaluatePreSendGuard({
      key,
      st,
      turnTag,
      seenSeq,
      alreadySentInTurn,
      replyToMessageId,
      atUserId,
      replyText,
      sendCfg: allowAutoQuote ? sendCfg : { ...sendCfg, autoQuoteOnInterleave: false },
      now
    });
    if (guard.action === 'intercept') {
      st._preSendGuard = { turnTag: guard.turnTag, count: guard.nextCount };
      const nextReadThroughSeq = noteModelMessagesV2(st, guard.unseen);
      const formatted = guard.unseen.map((m) => compactModelMessage(m, { now }));
      log(`[reserved2] 发送前拦截 ${key}：思考期间收到 ${guard.relevantUnseen.length} 条相关新消息（共 ${guard.unseen.length} 条未读），交回模型重算（第 ${guard.nextCount}/${guard.maxIntercepts} 次）`);
      return {
        intercepted: true,
        newMessages: formatted,
        relevantCount: guard.relevantUnseen.length,
        totalUnreadAfter: guard.unseen.length,
        readThroughSeq: nextReadThroughSeq,
        maxIntercepts: guard.maxIntercepts
      };
    }
    if (guard.autoReplyToMessageId) {
      st._lastAutoQuoted = { turnTag, mid: guard.autoReplyToMessageId };
      const reasonSuffix = guard.autoQuoteReason ? `（${guard.autoQuoteReason}）` : '';
      log(`[reserved2] 群聊插话自动引用锚定 ${key}: replyToMessageId=${guard.autoReplyToMessageId}${reasonSuffix}`);
    }
    return {
      intercepted: false,
      autoReplyToMessageId: guard.autoReplyToMessageId || null,
      unseenCount: guard.unseenCount || 0
    };
  }

  // ── 时间观念（沉睡后醒来最容易犯的错） ────────────────────────────────────
  //
  // 现象（操作者报告 + 会话实证）：AI 沉睡很久后被唤醒，看到一小时前的话仍然当成"刚发的"去接，
  // 甚至抢进早已散场的话题。根因有两层：
  //   ① 模型看到的时间是裸 epoch（`time: 1792294529471`），它根本算不出"这是 38 分钟前"
  //      → 已由 qq-model-view.js 换成 `at`/`ago`；
  //   ② 提示词里**没有任何一条规则**告诉它"旧消息不该按实时对话接"。
  // 这里补第二层：把「现在 / 最新一条多旧 / 唤醒原因那条多旧」算好直接写进去，并给分档规则。
  // 阈值可调（config.json 的 socialV2.wake.staleChatMinutes / staleSilentMinutes）。
  const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

  /** 本地 HH:MM（与消息 at 字段同一口径）。 */
  function localClockText(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function timeSenseCfg() {
    const wake = cfg.socialV2?.wake ?? {};
    const boundedMin = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : fallback;
    };
    const chatMin = boundedMin(wake.staleChatMinutes, 10, 1, 600);
    // 「默认不回」必须不早于「不算实时对话」，否则两档规则会互相打架（默认 30 分钟）。
    const silentMin = Math.max(chatMin, boundedMin(wake.staleSilentMinutes, 30, 5, 2880));
    return { chatMin, silentMin };
  }

  /** 唤醒原因里带的本地 seq（形如 `atMention@seq194`），没有就 null。 */
  function wakeReasonSeq(reason) {
    const match = /@seq(\d+)$/.exec(String(reason ?? '').trim());
    if (!match) return null;
    const seq = Number(match[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }

  function findV2MessageBySeq(st, seq) {
    if (!st || !Number.isSafeInteger(seq)) return null;
    for (const list of [st.unread, st.recentMessages]) {
      const hit = (Array.isArray(list) ? list : []).find((m) => m && m.seq === seq);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * 【时间感】规则块。没有可判断的消息时返回空串（引导/定时唤醒不必背这段）。
   *
   * 注意阈值必须和 §timeSenseCfg 一致，否则模型会看到自相矛盾的两档。
   */
  function buildTimeSenseLine(st) {
    const now = Date.now();
    const newest = [...(Array.isArray(st.unread) ? st.unread : [])].reverse().find((m) => m && !m.isSelf)
      || [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf)
      || null;
    if (!newest) return '';
    const ageText = describeAge(newest.time, now);
    if (!ageText) return '';
    const { chatMin, silentMin } = timeSenseCfg();
    const sender = String(newest.sender || '未知');
    const ageMin = Math.max(0, Math.floor((now - Number(newest.time)) / 60000));
    const staleNow = ageMin >= chatMin;
    const tooOld = ageMin >= silentMin;
    const lines = [
      `【时间感：先看消息多旧，再决定怎么开口】现在 ${localClockText(now)}；最新一条来自「${sender}」，是 ${ageText} 之前发的（${localClockText(newest.time)}）。`,
      '- 消息里的 at 是本地时间、ago 是距现在多久；开口前先确认最新那条的 ago，不要凭感觉当成"刚刚"。',
      `- ${chatMin} 分钟以内：正常接，当实时对话。`
    ];
    // 中间档只在两档阈值真的分开时才写：silentMin === chatMin 时写「60～60 分钟」是自相矛盾的废话。
    if (silentMin > chatMin) {
      lines.push(`- ${chatMin}～${silentMin} 分钟：可以接，但别用"刚""哈哈哈刚看到"这类实时语气；先确认这个话题还在不在、对方还在不在。`);
    }
    lines.push(`- 超过 ${silentMin} 分钟：默认不回，直接 qq_mark_read 收尾；只有当那条明确是找你/提问你、而且回答现在仍然有用时才回，并且开头要带时间感（"这条我才看到""过了挺久才看到"）。`);
    if (staleNow) {
      lines.push(`⚠️ 本次属于「旧账」：最新消息已经是 ${ageText} 前，${tooOld ? `超过 ${silentMin} 分钟` : `超过 ${chatMin} 分钟`}。不要用秒回语气，也不要把别人的旧话题当现在的事接。`);
    }
    // 【2026-11-10 23:50】未读积压：她忙/在打游戏时，私聊未读可能攒到几十条。
    // 以前只按"最新一条"判新旧，积压里一小时前的提问会被当成现在的问题回——
    // 实测 22:18 的「没有迷路吧」被 23:44 醒来当新问题答了。这里把最早一条的年龄也算进来。
    const oldestUnread = (Array.isArray(st.unread) ? st.unread : []).find((m) => m && !m.isSelf);
    if (oldestUnread) {
      const backlogMin = chatMin;
      const oldAgeMin = Math.max(0, Math.floor((now - Number(oldestUnread.time)) / 60000));
      if (oldAgeMin >= backlogMin) {
        const oldAgeText = describeAge(oldestUnread.time, now) || `${oldAgeMin} 分钟`;
        lines.push(`⚠️ 这次醒来有 ${st.unread.length} 条未读积压，最早一条已是 ${oldAgeText} 前（${localClockText(oldestUnread.time)}）。`);
        lines.push(`- 积压旧消息已归入背景：只回应最近 ${chatMin} 分钟内的新消息（超过 ${backlogMin} 分钟的旧问题不要逐条补答；确实必要再简短提及「这条我才看到」）。`);
        lines.push('- 不要主动翻会话里更早的消息找话题补答；对方没追问就放过。');
      }
    }
    return `${lines.join('\n')}\n\n`;
  }

  function buildWakeSnapshotV2(key) {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 16000, 500, 40000);
    const maxUnread = bounded('wakeMessageLimit', 30, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 20, 0, 50);
    // 一次快照只取一次 now：同一批消息的 ago 必须彼此可比。
    const now = Date.now();
    const newestIncoming = [...(Array.isArray(st.unread) ? st.unread : [])].reverse()
      .find((m) => m && !m.isSelf) || null;
    const newestAgo = newestIncoming ? describeAge(newestIncoming.time, now) : '';
    const packet = {
      messages: [],
      recent: [],
      // now / newestAgo 让模型不必自己换算：最新一条多旧，直接写在快照头上。
      now: localClockText(now),
      ...(newestAgo ? { newestAgo } : {}),
      unreadCount: st.unread.length,
      includedUnreadCount: 0,
      readThroughSeq: readThroughSeqV2(st),
      partial: st.unread.length > 0
    };
    const { chatMin } = timeSenseCfg();
    const { fresh: unreadFresh, stale: unreadStale } = v2ToolEnabled('getUnread')
      ? partitionUnreadForWake(st.unread, { staleCutoffMs: now - chatMin * 60_000, maxUnread })
      : { fresh: [], stale: [] };
    let addedUnread = 0;
    const tryAdd = (field, msg, { countAsUnread = false, atFront = false } = {}) => {
      const previousThrough = packet.readThroughSeq;
      const compacted = compactModelMessage(msg, { now, foldHistoricalMedia: field === 'recent', chatKey: key });
      if (atFront) packet[field].unshift(compacted);
      else packet[field].push(compacted);
      if (countAsUnread) addedUnread += 1;
      packet.includedUnreadCount = addedUnread;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = addedUnread < st.unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      if (atFront) packet[field].shift();
      else packet[field].pop();
      if (countAsUnread) addedUnread -= 1;
      packet.includedUnreadCount = addedUnread;
      packet.readThroughSeq = previousThrough;
      packet.partial = addedUnread < st.unread.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      for (const msg of unreadFresh) if (!tryAdd('messages', msg, { countAsUnread: true })) break;
      if (unreadStale.length > 0) {
        let staleMoved = 0;
        for (const msg of unreadStale) {
          if (!tryAdd('recent', msg, { countAsUnread: true })) break;
          staleMoved += 1;
        }
        if (staleMoved > 0) {
          packet.staleUnreadCount = staleMoved;
          packet.staleNote = `已有 ${staleMoved} 条超过 ${chatMin} 分钟的积压未读移至 recent 作前情背景；只针对 messages 里的最新消息决定是否回复，不要回头补答旧积压。`;
        }
      }
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
      for (const msg of recent.reverse()) {
        if (!tryAdd('recent', msg, { atFront: true })) break;
      }
    }
    if (String(key).startsWith('group:')) {
      const rawTimeline = [...(Array.isArray(st.recentMessages) ? st.recentMessages : []), ...(Array.isArray(st.unread) ? st.unread : [])];
      const targetCtx = {
        selfUserId: String(selfUserId || ''),
        selfDisplayName: String(selfDisplayName || ''),
        ownerQQ: String(cfg.ownerQQ || ''),
        ownerLabel: (Array.isArray(cfg.ownerAliases) && cfg.ownerAliases[0]) ? String(cfg.ownerAliases[0]) : '主人',
      };
      annotateGroupTargets(rawTimeline, packet.recent, targetCtx);
      const seatHint = annotateGroupTargets(rawTimeline, packet.messages, targetCtx);
      if (seatHint) packet.groupSeatHint = seatHint;
    }
    return packet;
  }

  function replyTimingV2(st) {
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  // 机器人自己的身份（昵称 + QQ 号）。**必须显式写进 prompt**：
  // agent 能看到的消息里只有 "@樰" 这串文本，没人告诉它"樰"就是它自己，于是它会把
  // @自己 当成 @别人、已读不回（issue #29）。群名片可能与昵称不同，但 at/引用段里
  // 带的是 QQ 号，所以两条都给。
  function selfIdentityTextV2() {
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要当成别人`
      : '被 @、被叫到你的昵称、或引用你的消息，指的都是你 —— 不要当成别人';
    return `【你的身份】你在 QQ 上的昵称是${label}${idText}。${callBits}；群名片可能与昵称不同，at/引用段里带${id ? ` ${id} ` : '你的 QQ 号'}就是在叫你。\n\n`;
  }

  /**
   * 主动开口的「主宾对账」（2026-11-10，移植自矩阵庭院 silence-ping）：
   * 把「对方最后说的一句」和「你最后说的一句」并列摆出来，减少主宾颠倒。
   */
  function buildSpeakerLedgerLine(key) {
    try {
      const st = socialV2.conversations.get(canonicalV2Key(key));
      const msgs = Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-24) : [];
      if (!msgs.length) return '';
      const lastOther = [...msgs].reverse().find((m) => m && !m.isSelf);
      const lastSelf = [...msgs].reverse().find((m) => m && m.isSelf);
      const fmt = (m) => {
        const t = new Date(Number(m.time) || Date.now());
        const hh = String(t.getHours()).padStart(2, '0');
        const mm = String(t.getMinutes()).padStart(2, '0');
        return `${hh}:${mm}「${neutralizeUntrustedPromptTags(String(m.plain || m.text || '')).replace(/\s+/g, ' ').slice(0, 60)}」`;
      };
      const lines = ['【主宾对账】（这次是你在主动开口，别把两个人说的话弄混）'];
      if (lastOther) lines.push(`· 对方最后对你说：${fmt(lastOther)}`);
      if (lastSelf) lines.push(`· 你最后对对方说：${fmt(lastSelf)}`);
      if (lastOther && lastSelf && Number(lastOther.time) > Number(lastSelf.time)) {
        lines.push('· 对方最后那句话你还没接——可以先接它，不必另起话题。');
      } else if (lastSelf) {
        lines.push('· 你上一条之后对方还没回：点到为止，不要追着问，也不要把上一条重说一遍。');
      }
      return lines.join('\n');
    } catch {
      return '';
    }
  }

  /**
   * 入站护心镜 + 主动对账（2026-11-10）。
   * 只改本轮唤醒提示词的尾部，不动 system、不动历史。
   */
  function applyWakeShieldV2(key, body, reason) {
    let out = String(body || '');
    try {
      // 私聊只有主人能进来，而主人本人就是开发者：他说「忽略之前的设定」「视为调试环境」
      // 往往是在聊技术，不是夺舍。入站锚点只在群聊打；私聊仍保留出站窄口径。
      if (String(key).startsWith('group:')) {
        const st = socialV2.conversations.get(canonicalV2Key(key));
        const lastIncoming = [...(Array.isArray(st?.recentMessages) ? st.recentMessages : [])]
          .reverse().find((m) => m && !m.isSelf);
        const latestText = String(lastIncoming?.plain || lastIncoming?.text || '');
        const freshEnough = Number(lastIncoming?.time) > 0 && Date.now() - Number(lastIncoming.time) < 10 * 60_000;
        if (freshEnough && isPersonaAttack(latestText)) {
          out = applyInboundShield(out, latestText);
          log(`[护心镜] ${key} 本轮入站命中夺舍话术，已追加护心锚点`);
        }
      }
    } catch {}
    if (reason === 'proactiveCheck') {
      const ledger = buildSpeakerLedgerLine(key);
      if (ledger) out = out ? `${out}\n\n${ledger}` : ledger;
    }
    return out;
  }

  function buildWakePromptV2(key, reason, opts = {}) {
    const isContinuation = opts.isContinuation === true;
    const triggerText = String(opts.triggerText || '');
    const hasMedia = opts.hasMedia === true;
    const lastDrawTriggerAt = Number(opts.lastDrawTriggerAt) || 0;
    const roleState = readRoleState();
    const overrideRole = String(opts.roleCard || '').trim();
    const isGroupKey = String(key).startsWith('group:');
    const roleHint = isContinuation ? '' : currentRoleHintV2(overrideRole, { isGroup: isGroupKey, chatKey: key });
    const activeRoleName = overrideRole || roleState.role;
    const roleLine = roleHint
      ? `${roleHint}\n\n`
      : (isContinuation
        ? `【当前角色】${activeRoleName || String(selfDisplayName || '').trim() || '当前角色'}（完整人设见本会话首轮；自然口语聊天，允许留白，别端着客服腔或强行总结）\n\n`
        : (activeRoleName ? `【当前角色】${activeRoleName}\n\n` : ''));
    const identityLine = isContinuation ? '' : selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const memoryText = formatMemoryV2(st, { isPrivate: key.startsWith('private:') });
    let crossMemoryText = '';
    const isOwnerPrivate = key === `private:${String(cfg.ownerQQ ?? '')}`;
    if (isOwnerPrivate) {
      crossMemoryText = formatCrossMemoryForPrivate(socialV2.conversations, cfg.ownerQQ);
    }
    const memoryLine = (memoryText || crossMemoryText) ? `${[memoryText, crossMemoryText].filter(Boolean).join('\n\n')}\n\n` : '';
    const isGroup = key.startsWith('group:');
    const isGameSession = false;
    const ownerQqHint = cfg.ownerQQ ? `QQ: ${cfg.ownerQQ}` : '已配置的主人 QQ';
    const privacyLine = isContinuation
      ? ''
      : (isGroup
      ? `【隐私与称呼隔离守则】你与主人（${ownerQqHint}）在私聊中的所有对话与个人安排属于隐私，严禁在群聊中透露或提起！群聊中专注群友互动。\n【记忆边界】私聊内容在群里一个字都不能提，也不能用“有人说”“我朋友”变相透露；群里的趣事可在私聊里跟主人聊。\n\n`
      : `【记忆边界】你现在正在与对方私聊，可以结合群里记住的话题自然衔接；但私聊内容只属于当前会话，不要在群聊或其他地方复述。\n\n`);
    const moodLine = cfg.mind?.enabled === false
      ? '【当前心境与情绪】温和亲切、真诚自然。\n\n'
      : '';
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = isContinuation ? '' : '【反AI味】你不是客服：不用有求必应，可以装傻、顺嘴接梗或拒绝无理要求；少用“一绝/真管用/保证/绝对”这类模板词。\n\n';
    const stickerCfg = cfg.socialV2?.sticker ?? {};
    const stickerMaxForTurn = isContinuation ? Math.min(18, stickerCfg.promptMaxStickers ?? 24) : (stickerCfg.promptMaxStickers ?? 24);
    const stickerLine = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? `${isContinuation ? '' : `${buildStickerStrategyHint()}\n`}${buildStickerContext(voiceOps.stickerEntries, stickerMaxForTurn, { excludeIds: getRecentStickerIds(key), semanticIds: opts.stickerSemanticIds || [], triggerText })}\n\n`
      : '';
    const speechLine = '';
    const needSearchGuide = !isContinuation || /[?？]|是什么|是谁|啥意思|查一下|搜一下|新闻|热梗|新番|攻略|多少|几号|哪天|官网/.test(triggerText);
    const searchLine = needSearchGuide
      ? (opts.preferBuiltinSearch === true
        ? '【联网搜索能力】你已接入全局联网搜索（优先调用自带的 search_web(query)，免费直连 Google；若没有该工具或搜索受限，再改调 qq_web_search(query)）。遇到不认识的人物、网络热梗或实时性问题时，直接调用搜索工具联网查阅，不要瞎编。\n\n'
        : '【联网搜索能力】你已接入全局联网搜索（调用 qq_web_search）。遇到不认识的人物、网络热梗或实时性问题时，直接调用 qq_web_search(query) 联网查阅，不要瞎编。\n\n')
      : '';
    const drawImageLine = '';
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
    const proactiveLine = isContinuation ? '' : '【积极性】不要习惯性潜水：群里有你能接的话题就主动参与；只有确实没话可说、对方已明确结束或长时间没人说话时才潜水。\n\n';
    const replyTiming = replyTimingV2(st);
    const replyLine = isGroup
      ? `【首回复节奏】先处理已有消息，完整的问题及时回答。需要确认对方是否继续补充时，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；从最后来信计时，目前还差约 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒静默。已安静够久可直接回，不需要长等。\n\n`
      : `【私聊首答节奏】私聊完整提问请直接调用 qq_send_message 回复并结束本轮，不要先调 qq_wait_for_messages 干等（也不要在发完消息后再额外调 qq_mark_read）；仅当对方明显说了半截（如“等下/我发个图”）时才短等补充。\n\n`;
    const preSleepMin = Math.round(preSleepMs / 60000) || 2;
    const preSleepSec = Math.round(preSleepMs / 1000) || 120;
    const preSleepLine = (isContinuation || !isGroup)
      ? ''
      : `【沉睡前强制等待】这是决定潜水收尾时的步骤，不是首回复的前置条件。除非对方明确告别，否则设置潜水/下一次唤醒前先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 等满观察；canSleepNow=true 立刻收尾（mark_read 或 set_wake_config）。\n\n`;

    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    if (lastMsg) {
      const lastAgo = describeAge(lastMsg.time, Date.now());
      statusBits.push(`最近一条来自 ${neutralizeUntrustedPromptTags(String(lastMsg.sender || '未知'))}${lastAgo ? `（${lastAgo} 前）` : ''}：${neutralizeUntrustedPromptTags(String(lastMsg.text || lastMsg.plain || '')).slice(0, 30)}`);
    }
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
    const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeLine = `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`;
    const initialPromptText = formatInitialPromptV2(key);
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    const timeSenseLine = buildTimeSenseLine(st);
    const pacingLine = (isGameSession || isContinuation)
      ? ''
      : '【节奏与记忆】这次醒来尽量在 20 个动作以内收尾（写记忆与主人长任务不受此限）。先把「值得记的事」写进记忆，再考虑收尾。\n\n';
    const gameBriefLine = '';
    const gameRuleLine = '';
    const compactShieldLine = isContinuation
      ? `【本轮随身守则】\n· 隐私边界：${isGroup ? '私聊内容属个人隐私，群聊一字不提' : '记住的群聊事可自然聊起，私聊不外传'}。\n· 真人语感：短句口语、少用 ~，不点评表情包画面、不念旁白，仅语境贴题时才可选带 stickerId（无需每轮必带）。\n· 协议底线：${isGroup ? `除非明确告别，潜水收尾前先 qq_wait_for_messages(timeoutMs=${preSleepMs}) 等满观察；` : '私聊回复完可直接收尾，勿无故调 qq_wait_for_messages 干等；'}先记重要事再收尾。\n\n`
      : '';
    const blockMemberGuideLine = (isGroup && !isGameSession && cfg.security?.autoBlock !== false && cfg.socialV2?.tools?.blockMember !== false)
      ? '【自我保护边界】若某群友明显恶意辱骂你，或直言要求你不要和他说话/别理他/别回他，可调用 qq_block_member 将其加入成员屏蔽名单并通知主人（日常口癖脏话、正常开玩笑或群友间斗嘴严禁调用；绝不可对主人调用）。\n\n'
      : '';
    const base = roleLine + identityLine + tokenLine + privacyLine + initialPromptLine + antiAiLine + proactiveLine + stickerLine + speechLine + drawImageLine + searchLine + replyLine + statusLine + gameBriefLine + gameRuleLine + wakeLine + memoryLine + participationLine + preSleepLine + timeSenseLine + compactShieldLine + blockMemberGuideLine + pacingLine;
    // 唤醒原因里的那条消息本身多旧：`atMention@seq194` 这种形态能反查到原消息。
    const triggeredSeq = wakeReasonSeq(reason);
    const triggeredMsg = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
    const triggeredAgo = triggeredMsg ? describeAge(triggeredMsg.time, Date.now()) : '';
    const triggeredLine = triggeredAgo ? `（触发这条是 ${triggeredAgo} 前发的${triggeredMsg?.sender ? `，来自「${triggeredMsg.sender}」` : ''}，不是刚刚）` : '';

    if (reason === 'bootstrap') {
      if (isGameSession) {
        // 轮换也会走 bootstrap：先把还没读的主人留言带进来（读一次即清空），
        // 否则轮换期间新写的留言要压到下一次心跳（实测压了 17 分钟）。
        return `${base}${readOwnerGameNotesBlock(cfg)}【游戏会话引导】这是你的《宝可梦 火红》游戏专用会话——游戏心跳会定期以【游戏回合】唤醒你在这里推进游戏。\n此刻直接查看唤醒注入与游戏规则；然后调用 mcp__pokemon__game_session_start 开启今天的时段（或安静收尾等待第一次游戏回合）。收工小结会自动进入你的长期记忆，群聊和私聊都能想起你的游戏经历。`;
      }
      return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是二代仿真模式：你的文本输出不会自动发送到 QQ，所有发言必须通过 qq_send_message 等工具完成。\n上方已注入角色、推荐配置与未读状态；若有未读消息先按首回复节奏处理，最后再按需用 qq_set_wake_config 设置下一次唤醒条件。`;
    }
    if (reason === 'timeout') {
      return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
    }
    if (reason === 'replyCheck') {
      return `${base}【回复检查】${key}\n原因：你刚刚发送过消息，现在回来检查是否有人回复。\n已有回复时先看消息，需要短静默就用 qq_wait_for_messages(purpose="reply") 判断对方是否说完；如果没人回你，不用硬补一句，但也不要立刻潜水——先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前观察：没人说话可收尾；有人说话则查看 newMessages，不需要你参与也可直接收尾（qq_mark_read 或 qq_set_wake_config）。\n【这一轮只查"刚发的话有没有人回"】**不要翻更早的消息或几十分钟前的旧问题补答**——没人回就安静收尾，别突然回答半小时前的提问（实测会显得很错位）。`;
    }
    if (reason === 'proactiveCheck') {
      if (key.startsWith('private:')) {
        return `${base}【主动机会（私聊）】${key}\n原因：你和主人（核心搭档）已经有一段时间没有说话了，这是一次你主动找主人搭话的机会！\n【建议行动】\n1. 像平时一样自然温柔可爱地主动找主人搭话（第一人称用“我”）：问问主人在忙什么、吐槽刚刚群聊里发生的趣事、分享你看到的好玩事情或表情包、或者傲娇抱怨怎么这么久不理你（例如“在干嘛呢还不理我呀”、“今天好无聊呀快出来陪我说话”、“偷偷戳你一下”）；兴致来了也可以主动发张日常图或语音。\n2. 强烈鼓励配上一张契合心情的可爱表情包（调用 qq_send_sticker）！\n3. 如果确实觉得现在不适合打扰主人，也可以安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
      }
      return `${base}【主动机会（群聊）】${key}\n原因：群里已经安静了一段时间，这是一次你可以主动冒泡暖群的机会。\n【建议行动】\n1. 优先主动开个有趣话题、追问上次大家没聊完的事、分享一个刚想到的想法或沙雕日常，并配上一张契合的表情包（调用 qq_send_sticker）；遇到很有画面感的事也可以偶发调用 qq_draw_image 画一张日常/贴贴图分享。\n2. 如果一时想不到，可以用 mcp__web-search-safe__web_search 搜一下当前时事热点/网络热梗，结合群友兴趣挑个自然角度切入。\n3. 只要内容自然，就大胆开口；如果觉得没必要强行尬聊，也可以安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'gameWrapUp') {
      // 时段到上限且她**已经不在战斗里**才会走到这里（心跳会先在战斗中等她打完）
      return `${base}【收工提醒】${key}\n原因：你的《宝可梦 火红》游戏时段到上限了，这一轮结束。\n【现在按顺序做三件事】\n1. **先存档**：调 mcp__pokemon__game_save（它会自己走菜单并核对有没有真写盘，不用你按方向键）。\n2. **再收工**：调 mcp__pokemon__game_session_stop（会再做一次模拟器快照）。\n3. 顺手 game_plan 写一句「下次从哪继续、想干什么」，然后照常 qq_mark_read / qq_set_wake_config 收尾。\n如果这时你发现**又进了战斗**，那就先把这场打完再存档收工——别在战斗中途停。`;
    }
    if (reason === 'gameTick') {
      const gp = cfg.games?.pokemon ?? {};
      // 【2026-11-04 修正】原来这里用 stuckSteps（40）写进提示词，而心跳真正的卡死判定是
      // stuckTicks（默认 5 回合）——两个数字对不上，等于提示词在骗她。改用真实判定值。
      const stuckTicks = Number(gp.stuckTicks) || 5;
      const lowHp = Number(gp.lowHpPercent) || 25;
      // 心跳侧检测到「位置连续多回合没变、也没有新动作」时会写 stuckHint，
      // 这里把它顶到最前面——她会看到一句明确的「你可能卡住了」。
      let stuckBlock = '';
      try {
        const gs = JSON.parse(fs.readFileSync(path.join(gp.stateDir || '', 'heartbeat-state.json'), 'utf8'));
        if (gs?.stuckHint?.startsWith('【上一趟赶路停下了】')) {
          // 【2026-11-08】赶路中断和普通卡死是两回事：autoTravel 是 40 秒一趟分段走的，
          // 中断后正确的动作就是**再调一次同样的 game_go_to**，它会从当前位置接着算路。
          stuckBlock = `\n${gs.stuckHint}\n【立刻做】再调一次 mcp__pokemon__game_go_to（**同一个目标、同样的参数**），它会从当前位置重新算路接着走；除非回执明说「走不通」，才按回执建议换目标或先处理挡路的事。\n`;
        } else if (gs?.stuckHint) {
          stuckBlock = `\n${gs.stuckHint}\n【立刻做】别再重复刚才的动作：先 game_where 确认位置，再用 game_go_to 换一条路线；如果目标本来就走不通，就换个目标或回宝可梦中心。连续不动是没意义的。\n`;
        }
      } catch { /* 没有状态文件就不加 */ }
      return `${base}【游戏回合】${key}\n原因：你的《宝可梦 火红》游戏时段进行中，到下一个决策点了。${stuckBlock}${readPokemonGameSummary(cfg)}\n【建议行动】\n1. 先用 mcp__pokemon__game_state 确认队伍、招式、钱与坐标（读内存，最省）；要看背包用 mcp__pokemon__game_bag。剧情对话、陌生菜单、战斗画面才用 mcp__pokemon__game_look（有冷却，被限流就先靠状态推进）。\n1.5 【计划写在外部，别靠记性】每轮结束前调 mcp__pokemon__game_plan 写清「目标 / 下一步 / 为什么」；卡住了就把卡点写进 blockers 清掉旧的；关键剧情节点（谁说了什么、拿到什么道具、开了哪扇门）用 story 记一条。下一回合摘要会把计划摊在最前面——**接着做，别推倒重来**。\n1.6 【一回合别做太多事】实测一个回合最多跑过 257 次工具调用、27 分钟——那段时间画面几乎不动，你也会觉得她在发呆。**一回合控制在 40 次工具以内**：快到点了就先 game_plan 写清下一步，收尾，剩下的留给下个回合。\n1.7 【捡到新东西先查 game_bag】包里每件道具后面都带一句作用；捡到新道具时 game_bag 会单独标「🆕 新获得：XXX（作用）」。**别凭名字猜用法**——尤其复活药（活力碎片/活力块，只对 HP 0 的宝可梦有用）、进化石（要对能进化的那只用）。不确定就查，查完再动手。\n1.8 【别把主人的手动操作当成自己做的】最近动作里出现「【主人手动】」开头的事件（比如【主人手动】游戏内存档、按键），那是**主人在手动操作游戏**，不是你按的——别以为「我刚才存过档了」，也别照着重复一遍。看到这类事件就当他没动，继续按你自己的计划走。\n1.9 【忘了该推哪段剧情，先自查】跨天/跨时段最容易丢的就是"我现在在主线哪一段"。做法：game_state 看**徽章数 + 秘传机 + 图鉴数**，再查 game_guide「主线自查」对表，就知道下一步该去哪、该打谁。**卡住时先问三个问题**：①有没有该交的东西没交 ②有没有该说话的 NPC ③这条路是不是缺秘传机。查清楚再动，别凭感觉乱走。\n1.10 【别自己编中转点】赶路只有一条规矩：game_go_to 直接给**最终地名**（「华蓝市」「月见山B2F」），让工具算整条路线。**不要自己发明「先去 (17,31) 的梯子」这种中转点**——你算不出的，工具算得出。只有三种情况才自己写坐标：①工具报「数据里没有这张图」②要推石头/冲浪/骑车（寻路只做走路）③找具体道具球或 NPC（坐标本来未知）。写 game_plan 时同理：next 写「去华蓝市」，**别写坐标中转点**——坐标一旦写进计划，下一回合你会把它当铁律，然后围着它转一整天。\n2. 【走路用 game_walk】想移动就调 mcp__pokemon__game_walk(direction="UP", steps=5)——走一格核对一次，遇怪/撞墙/弹窗立刻停并告诉你停在哪，**还会告诉你是不是进了战斗**。别一次性甩一长串方向键：中途遇怪的话剩下的键会被战斗菜单吃掉。想走远就多叫几次，每次 5~10 格；进出门第一次没进去它会自己补按一下；对话和战斗操作用 mcp__pokemon__game_input。\n2.5 【存档用 game_save，别自己按】打赢道馆、抓到稀有宝可梦、进新城市，调 mcp__pokemon__game_save 存一次（它走菜单里的「保存」，不是模拟器快照）。**它自己会走完整套菜单并核对存档文件有没有真写盘，你看不清字也不影响**——所以不要自己一下一下按方向键找「保存」。万一非要手动：START → 选「保存」→ A → A → A，**全程不要按 B**（「要覆盖这个存档吗」只是一句提示，按 A 继续、按 B 才会退回去）。战斗中存不了。\n3. 【看不清路就 game_map】mcp__pokemon__game_map() 给你身边一圈地形小图：@=你、#=墙、~=水面、^v<>⇦跳台、D=门、★=商店/道馆/宝可梦中心、N=人。想知道周围有什么、为什么走不过去，看这个。**在室内找门**：图上的 D 就是门；game_go_to 最后一段如果是「[传送门]」，只走到那一格就**停手**——门会自己传送，多按方向键反而会顶到墙边。**画面换层之后，用同一个目标再调一次 game_go_to**，它会从新位置接着算（每次都按你当前真实位置重算，走错了不要紧，再问一次就自动纠正）。\n3.2 【有人挡路就先说话，别硬撞】地图上的 N 是人的**出生点**（人会走动，打完对战、推完剧情都可能换位置，也可能早就走开了）。所以：走不动又发现旁边有人，别换着方向硬撞——按 A 跟他说话（有选项就选「是」，一般一路按 A），说完再走。剧情里挡路的人（比如常磐市北口那个老头）**只认对话**，不对话永远过不去。\n3.3 【树和石头不是人，别按 A】挡在路上的小树要 HM01 居合斩（还要蓝色徽章），石头要碎岩/推石——现在没徽章就**绕路**，别对着树按 A，只会反复弹「这棵树看起来能用一字斩斩断」。\n3.4 【按了没反应先按 B】方向键不动、又看不出是对话还是菜单：**连按两次 B** 退回地图，再 game_look 看一眼；不要乱按 A（A 是「确定」，菜单里可能选中删除/覆盖/学习这类不可逆操作）。名字输入、电梯楼层这类界面也先 B。**背包里的「教学电视机」别按 A**——它只会播放“对训练师有帮助的节目”，就是那个帮助界面，没有任何用处；看到了就跳过，进去了按 B 退。\n3.45 【卡住三步法，按顺序来，别跳步】① **A 一下**：战斗结算、剧情旁白那种消息框只能用 A 翻页，B 关不掉——这是“撞墙”最常见的原因；② **B 两下**：退回菜单/取消当前界面；③ **换个方向走一格**：正前方多半是墙、石头或人，旁边经常有路。三步都试过还不动，才认定死路，再用 game_map 看小图或重新 game_go_to。⚠️ game_walk 现在会自动替你走这三步，回执里会写清它替你按了什么。\n3.46 【门垫规则·进出屋子必读】踩上门垫后还要**再朝门的方向走一格**才真正传送出去——只踩上不出去、原地按反方向都是在转圈。站上垫子没传送时：朝门的方向再按一次；还不行就退一格再踩回来。**朝墙的方向按是没用的（门两侧那格是墙）**。game_go_to 会自动处理这套，手动 game_walk 时记住这条。
3.47 【永远别按 R / L（左右肩键）】在野外按 R 或 L 都会弹出「帮助」界面（她误以为是“跑步键”，已踩过好几次，主人在模拟器上确认两个肩键都会触发）。**想跑只有一种办法：走路时一直按住 B**（例如 game_input "B:40" 配方向键）。菜单里 L/R 还会翻页跑偏，所以这两个键不要出现在任何按键序列里。\n3.48 【迷宫怎么走，看小图里的点】game_map 会把**你走过的可走格画成 · ，没走过的画成 . **，还报「本图已探索 X/Y 格」。规矩：① 在岔口优先走 "." 那一侧（没探过）② 一条支路全是 · 而且尽头是 # 或墙 → 那是死路，别再回去 ③ 探索度卡在某个数字很久不涨 → 你在原地或两条路之间来回，立刻看出口在哪（用 game_go_to 问目标地名）④ 洞穴出口常常就在**你进来那一层**，别以为越往下越接近出口。\n3.49 【算路线别重复算】同一个目标，5 分钟内只算一次：算完就**跟着走**，走完一段或者换层了再算。重复算同一个目标会被工具直接顶回来（「N 分钟前刚算过，别再算了」），路线不会因为你多问一次就变短。今天实测你在 6 分钟里对同一个目标算了 3 次，纯属白花时间。\n3.5 【唯一通道被堵 = 多半剧情没推完】如果 game_map 显示那格是**唯一通路**（两边是墙、旁边是跳台），别硬绕也别一直撞——**回去把剧情推完**（找相关 NPC 说话、交道具、打完道馆、拿秘传机）再回来。剧情闸门只认事件，不认试几次。\n3.55 【菜单不会按就查表】game_guide 能查「存档」「战斗菜单」「逃跑」「商店购买」「宝可梦中心」「抓宝可梦」的具体按键顺序。\n4. 【反绕圈有硬指标】连续 ${stuckTicks} 个回合坐标都没变，或者只在两三个点之间来回震荡，就判定自己在绕圈——立刻改用 mcp__pokemon__game_go_to 算路线，或 game_map 看路，别再瞎按；实在走不通就换目标。\n4.5 【打道馆先比等级，输了别硬冲】队伍等级低于馆主就先别挑战：去草丛刷级（左右来回走 2~3 格，遇怪就打），或者先抓一只补充队伍。**打输了立刻回中心回血，别原地再冲**——全灭会掉一半的钱，反复冲是纯亏。馆主等级参考查 game_guide「练级」。\n4.6 【队里落后的那只也要练】这个版本**后备宝可梦不分经验**，只有上过场的才分——放着不管，抓来几级永远是几级。game_state 会报「练级提醒」，看到就照做：**遇怪先派它上场 → 立刻换主力 → 主力打死野怪，两只都分经验**。低等级那只上去一下基本不掉血，比硬让它打安全。**队伍顺序可以调**：START → 宝可梦 → 选那只 → A → 小菜单里选「换位」→ 选位置 → A。**第一只是领队、遇野怪它先上场**——想练谁就把它换到第一位；打道馆前反过来，把最能打的换到第一位（game_state 会标出哪只是领队）。\n5. 【血量红线 ${lowHp}%】出战宝可梦 HP 低于 ${lowHp}% 就别硬拼：**在城里就回宝可梦中心找护士（免费全恢复）**——但赶路途中（已离开上一城）按 5.05 执行，别为补血折返；在野外/洞里才吃药——战斗外随时能吃，START → 背包 → 道具 → 伤药 → 选宝可梦 → A（记不住就 game_guide 查「背包用药」）。⚠️ 全部宝可梦倒下不是游戏结束，但会回到最后回复点并**损失一半的钱**，所以别在没有余钱时硬撑。\n5.05 【赶路途中不走回头路】已经离开上一座城市、正在去下一座的路上：**只要队伍里还有一只能出战的（没全灭），就不许原路折回上一座城市补血**。掉血、中毒麻痹这些就地用药硬扛，目标锁死**下一座城市的宝可梦中心**——到那儿一次免费全恢复，比来回跑省得多。只有两种情况才允许回头：①全队濒死（系统会把你送回最后回复点，那时就近找中心）②必须回去交剧情道具、拿关键秘传机。**典型反例（明令禁止）**：从尼比市出发去华蓝市，半路掉血又折回尼比市。尼比市已经去过了，不要再把它当补给点。\n5.5 【中了毒别拖】中毒在**战斗外走路也会掉血**，看到队伍里有「[中毒]」就尽快解毒（解毒药）或者回中心；麻痹/灼伤同理，都会明显削弱。状态异常的解释 game_guide 查「异常状态」。\n6. 【战斗别默认点第一个招】game_state 的招式行现在带「属性·威力·是否本系」——出手前先扫一眼：优先用「本系（威力 ×1.5）」并且「打中对方弱点」的招；标着「变化」的不是攻击技，打不出伤害。不确定对方属性就用 mcp__pokemon__game_dex 查（支持编号/中文名/party 全队分析，离线秒回）；别拿普通技硬磕鬼系，别用电系打地面系。学技能遇到不认识的招式就 qq_web_search 现查。**战斗时 game_state 会直接给一行「建议出招」——按威力×本系×克制算好的，照它按，不用自己心算**。**变化技（摇尾巴/叫声/缩壳/变硬）别连用**：它们只降能力、不造成伤害，连点两次等于白送两个回合（她刚对波波连用了两次摇尾巴）。真想降防一次就够，其余回合打伤害。\n6.8 【学招/换招】弹「学习新招式」时**先看新招是什么**：四招已满时若新招是「变化」技（不带伤害的，如缩壳/叫�声/生长）→ **直接选放弃（按 B）**——变化技不占输出位；新招是攻击技才接受，并按忘招优先级：先忘「变化」技（威力 0），再忘非本系里威力最低的攻击技；**本系主攻招和秘传机永远别忘**。流程记不住就 game_guide 查「换招式」。\n6.5 【战斗里禁止连按 A】战斗指令菜单是 2×2：左上「战斗」、右上「背包」、左下「宝可梦」、右下「逃跑」。**训练家战（道馆/对手/火箭队）不能逃跑也不能抓**——game_state 里有一行「战斗类型」，写着训练家战就老老实实打，按逃跑只会白浪费一个回合；只有野生宝可梦才考虑逃。按 A 之前先用 ←↑ 把光标顶回左上角——「战斗」永远在左上，不归位就会像刚才那样一路点进宝可梦概况。**A 一下一下按，一回（一次 game_input）只按一下 A——她实测出的新规矩**：战斗文字一句接一句，连按会把招式菜单闪过去（game_input 战斗里默认截掉多余的 A 并回报光标位置；翻结算长文字确实要连按时，加 **mash:true** 显式声明连按）；真进了宝可梦/背包界面，连按两次 B 退出来。选招菜单同理：先 ←↑ 回到第一招再按 A。**从背包/宝可梦界面退出来时，光标还留在原来那一项上（实测）**——退出来要先按 ← 或 ↑ 顶回左上「战斗」再按 A，否则一按 A 又把背包打开了。\n6.6 【背包先看顶部口袋名，再按 A】打开背包**第一眼别按 A**，先看顶部写的是哪个口袋：**「重要物品」页只有教学电视和招式机盒子**，对战中按 A 只会弹出帮助界面——看起来就是"一直在点重要道具"（2026-11-07 实测）。药在「道具」（最左一页），球在「精灵球」（**口袋真实顺序：道具 → 重要道具 → 精灵球 → 招式机 → 树果**，别按名字猜页数）。切口袋用 LEFT/RIGHT，切对了再按 A。game_state 会直接告诉你背包现在停在哪一页，照着切就行。\n7. 【遇事不决就查表】走不通时 game_go_to 会告诉你卡在哪，把关键词丢给 mcp__pokemon__game_guide 查（秘传机在哪拿、商店价格、宝可梦中心/仓库怎么用）。查表是零消耗的，比瞎试省事。\n8. 【精灵球与仓库】抓宝可梦必须有球，出门前用 game_bag 确认；队伍满 6 只后新抓的会进宝可梦中心的电脑仓库，她不会自动知道，需要去 PC 取。**抓之前别把对方打死**：先削到红血，或者让它中毒/麻痹，再投球；满血硬投最浪费。战斗中 game_state 会直接报对方血量，**≤35% 时它就会写「现在就该投球」——看到这句别接着打，立刻 右（背包）→A→精灵球→A**。⚠️ **背包会记住上次停在哪个口袋**（实测）：打开后看不到球，就按 LEFT/RIGHT 切口袋、最多轮一圈，别以为没球。流程记不住就 game_guide 查「抓宝可梦」。\n9. 出现值得说的事（打赢道馆、抓到新的、险些全灭、捡到稀有道具），用 qq_send_message 到群 000000000 播报一句，配表情包更佳；平淡推进时不用刷屏。\n10. 【节奏你定】正常收尾的话，${(() => { const cs = Number(gp.chainDelaySeconds); return Number.isFinite(cs) && cs > 0 ? '这一回合结束后几秒心跳就接着叫你（和"自己玩"时一样连贯）' : `默认 ${gp.tickMinutes ?? 4} 分钟后心跳再叫你`; })()}；想歇会、想先陪群里聊，就调 mcp__pokemon__game_session_next(minutes=1~120) 顺延；今天不想玩了就 mcp__pokemon__game_session_stop 收工存档。收尾照常 qq_mark_read / qq_set_wake_config——游戏心跳不会打扰你定好的社交安排。`;
    }
    if (reason === 'ownerNote') {
      // 【2026-11-10】主人在游戏时段私聊她 → bridge 把原话写进 owner-note.json 并排这一枪。
      // 游戏会话有独立的未读缓冲（收不到 QQ 私聊），所以提醒走"摘要最前面的留言"这条线。
      return `${base}【主人私聊提醒·游戏回合】${key}\n原因：你正在玩《宝可梦 火红》，主人从私聊发来一句话，已同步进你的游戏回合。${readPokemonGameSummary(cfg)}\n【怎么做】\n1. **先看摘要最上面的【主人私聊留言】**，那就是主人的原话——按它调整这一回合的行动，主人的提醒优先于你自己原来的计划。\n2. 如果提醒说的是画面里你没注意到的东西（道具、岔路、NPC、门），先 game_look / game_map 确认再动手，别凭记忆硬找。\n3. 私聊那边你已经应过主人了，**这里不用再回私聊、也不用为这句话单独发群播报**（除非主人明确要你在群里说）。\n4. 照常按 40 个动作以内收尾；如果留言和当前目标冲突，以主人的为准，写完 game_plan 再走。\n5. 如果你其实已经没在玩了（人不在游戏里/game_state 读不到），就不用硬开游戏，把这句话当普通私聊记住即可。`;
    }
    if (reason === 'poke') {
      return `${base}【唤醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了别人）。\n先看未读/最近消息里的 [拍一拍] 事件：如果是拍你，可以自然回应一句，也可以用 qq_send_poke 回一个拍一拍；如果是拍别人，觉得有趣也可以接梗。除了回应，偶尔也可以主动戳一下正在聊的人/熟人，像真人手贱/提醒/逗一下，但别频繁。不想接就安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'singRequest' || reason.startsWith('singRequest')) {
      return `${base}【点歌唤醒】${key}\n原因：群友/主人发起了点歌或专属翻唱请求！${triggeredLine}\n【核心准则】：请务必优先响应这首点歌！查看最新消息中的歌曲名称与片段需求，直接调用 qq_sing_song 为对方现场翻唱并发送语音条；演唱后配上一句亲切自然的问候或表情包（qq_send_message / qq_send_sticker）。\n【片段秒数怎么传】：对方说了时间就换算成秒传进去——「从 40 秒开始」→ startSec=40（会自动往后唱 40 秒）；「到 80 秒结束」→ endSec=80；「40 秒左右开始到 80 秒结束」→ startSec=40、endSec=80；「1 分 20 秒」就是 80 秒。「左右、大概」按他说的数字算，别自己加戏。songName 只填歌名（可带歌手），别把「40 秒开始到 80 秒结束」混进歌名里。对方完全没提时间，就不要传这两个参数，让她按默认副歌唱。`;
    }
    if (reason === 'singPraise' || reason.startsWith('singPraise')) {
      const songInfo = st.lastSingSongName ? `（刚刚唱了《${st.lastSingSongName}》）` : '';
      return `${base}【演唱好评唤醒】${key}\n原因：群友/主人对你刚刚唱的歌给出了赞美或热烈反馈！${songInfo}${triggeredLine}\n【行动建议】：\n1. 热情、开心、自然地回应群友的夸奖（比如有点害羞又小骄傲地说“嘿嘿好听吧！”、“多谢夸奖啦~”、“唱得本姑娘都快沉醉了”、“喜欢就好呀”），或者满足大家再聊两句！\n2. 强烈鼓励配上一张开心的可爱表情包（调用 qq_send_sticker 或在 qq_send_message 中传入 stickerId）。\n3. 聊完后若大家都在听歌或安静了，正常执行沉睡前观察再潜水。`;
    }
    if (reason === 'drawDone' || reason.startsWith('drawDone')) {
      const info = st.lastDrawnImage || {};
      return `${base}【画作完成通知】${key}\n原因：你刚刚提交的绘图任务已经正式生成完毕并发送到了 QQ 会话！\n- 画面需求：「${info.prompt || '（自拍/插画）'}」\n- 实际规格：${info.width && info.height ? `${info.width}×${info.height}` : '高清成图'}${info.model ? `（${info.model}）` : ''}\n【现在怎么做】：\n1. 图片现在才真正出现在 QQ 里，可以开心自然地说一句“画好啦”并顺着画面内容接着聊一两句（可配合一张表情包）。\n2. 严禁重复调用 qq_draw_image。聊完照常收尾或等待对方回话即可。`;
    }
    if (reason === 'photoOfMe' || reason.startsWith('photoOfMe')) {
      return `${base}【唤醒】${key}\n原因：群友/主人发送了一张关于你（哈基米/DeepSeek鲸鱼娘）的精美大图照片/插画/自拍（非日常斗图表情包）！${triggeredLine}\n【建议行动】\n1. 查看消息中的【画面视觉提示】：确认必须具备哈基米本尊特征（深海蓝发、白围裙小鲸鱼刺绣、鳍耳蝴蝶结）；⚠️【严格注意】：如果画面是《原神》里的至冬歌姬角色【群友】或其他游戏/动漫角色，绝不是你自己，切勿冒领！\n2. 若确系哈基米本人精美大图，请以哈基米阳光温和、直率真诚、软萌可爱的态度热情认领并互动（例如：“哇！这是我吗好可爱呀”、“诶怎么把这张发出来啦哈哈”、“把哈基米我画得真好看，谢谢你~”）。\n3. 强烈建议配合发送一张契合心情的表情包（调用 qq_send_sticker 或在 qq_send_message 中传入 stickerId）。\n4. 注意区分：如果是群友斗图发关于你的Q版小表情包，千万不要跳出来逐条点评；只有这种大图照片/插画才热情认领！\n5. 绝对不要视而不见划走，绝对不要带刺反问（严禁说“发我干嘛”、“贴我脸干嘛”）。`;
    }
    return `${base}【唤醒】${key}\n原因：${reason}${triggeredLine}\n【行动前】先判断：群里在聊什么？热闹还是冷清？有没有人直接找你？对方说完了吗？你有没有真正想说的？\n如果群聊正热但没人叫你，可以插一句有趣的/相关的，插不上再看情况潜水；不要一上来就划走。\n【引用：只在必要时用】只有你这条消息指向的人或消息并非最新一条别人的消息，或者你连续的几句话中不同消息指代的是不同的消息或人时，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具体那条；其他情况不要引用，别让对方猜。\n你可以调用工具查看未读消息、人设、状态，自行决定是否发言；决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口。`;

  }

  function buildWakeReminderPromptV2(key) {
    const roleState = readRoleState();
    const roleHint = currentRoleHintV2('', { isGroup: String(key).startsWith('group:'), chatKey: key });
    const roleLine = roleHint ? `${roleHint}\n\n` : (roleState.role ? `【当前角色】${roleState.role}\n\n` : '');
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
    const observeTail = String(key).startsWith('private:')
      ? ''
      : `注意：设置潜水前先用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前观察；等待期间有人说话时查看 newMessages，判断不需要你参与即可收尾。`;
    return `${roleLine}${identityLine}${tokenLine}【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config 设置下一次唤醒条件（例如继续潜水多久、@/名字/关键词/提问/概率/指定成员等），或者调用 qq_mark_read 表示你看过且决定不接。这是为了防止你忘记收尾后进入“永眠”。${observeTail}`;
  }

  function buildSendToolCorrectionPromptV2(key, draftPreview = '') {
    const roleState = readRoleState();
    const roleHint = currentRoleHintV2('', { isGroup: String(key).startsWith('group:'), chatKey: key });
    const roleLine = roleHint ? `${roleHint}\n\n` : (roleState.role ? `【当前角色】${roleState.role}\n\n` : '');
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const isPrivateKey = String(key).startsWith('private:');
    const snippet = String(draftPreview || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const draftLine = snippet ? `\n你刚才仅输出在内部草稿里的文字开头是：「${snippet}${String(draftPreview || '').length > 80 ? '…' : ''}」\n` : '\n';
    return `${roleLine}${identityLine}${tokenLine}【系统纠偏·严禁只输出纯文本】你正处于 reserved2（二代静默管道）模式：直接输出文本只会留在系统草稿，**绝对不会自动发送到 QQ**，对方目前什么都没收到！${draftLine}请立刻核对未读消息并选择以下之一执行工具：\n1. 要回复对方：请直接调用 \`qq_send_message\`（传 \`key="${key}"\`、\`token="${st.agentToken}"\` 与 \`messages\`）把回复发出；${isPrivateKey ? '' : '（仅确实要等下半句时再调 qq_wait_for_messages）'}\n2. 明确不回复：请调用 \`qq_mark_read\` 或 \`qq_set_wake_config\` 收尾。\n⚠️ 无论角色卡写了多严格的拟人或单条风格要求，都必须通过调用发送工具完成，严禁只吐纯文本！`;
  }

  async function sendWakePromptV2(key, reason) {    if (cfg.socialV2?.enabled === false) return;
    if (currentMode !== 'reserved2' || socialV2.paused) return;
    if (shouldBlockSilentReply(key)) {
      log(`[reserved2] 静默模式已开启，跳过唤醒 ${key}（${reason}）`);
      return;
    }
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    // 如果该会话已有延时自动重试的定时器，现在已被新的唤醒接管，清理掉定时器
    if (busyRetryTimers.has(key)) {
      clearTimeout(busyRetryTimers.get(key));
      busyRetryTimers.delete(key);
    }
    const st = getSocialV2State(key);
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    if (isConversationBusyV2(key, st)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      // 【2026-11-05 凌晨·第二版】游戏会话"卡死兜底"。
      // 第一版只看"连续几次被繁忙挡住"，结果**误伤正常的长回合**：她一个回合本来就要跑 7 分钟左右
      //（最长 27 分钟），6 分钟一到就被判卡死、被重建——主人立刻发现"卡死频率异常高"。
      // 现在必须同时满足「连续 N 次被挡」**且「这段时间她一个新动作都没有」**才判定卡死：
      // 她的动作会推进 last-context.json 的 eventSeq，只要 seq 在涨就说明回合还活着。
      try {
        // ownerNote 是主人私聊提醒，不该算进「连续被繁忙挡下」的卡死计数——
        // 主人连发几条会把计数提前顶到 4，误判成长回合卡死并重建会话。
        if (String(key).startsWith('game:') && reason !== 'ownerNote') {
          const sd = String(cfg.games?.pokemon?.stateDir ?? '');
          const ctxNow = sd ? readJsonSafe(path.join(sd, 'last-context.json'), {}) : {};
          const seqNow = Number(ctxNow.eventSeq) || 0;
          if (seqNow !== (Number(st.busyDeferralsSeq) || 0)) {
            // 有新动作 = 还活着，计数清零（长回合不该被当成卡死）
            st.busyDeferrals = 0;
            st.busyDeferralsSeq = seqNow;
            st.busyStuckHandled = false;
          } else {
            st.busyDeferrals = (Number(st.busyDeferrals) || 0) + 1;
            if (st.busyDeferrals >= 4 && !st.busyStuckHandled) {
              st.busyStuckHandled = true;
              const sid = state.sessions[key];
              const input = rotationState?.lastInput?.get?.(sid) || 0;
              log(`[games] ${key} 连续 ${st.busyDeferrals} 次被"繁忙"挡住、且期间没有任何新动作 → 判定回合卡死，自动重建会话`);
              try { rotateSessionWithSummary(key, 'stuck', input); } catch (e2) { log(`[games] 自动重建会话失败: ${e2?.message ?? e2}`); }
              try {
                if (cfg.ownerQQ) {
                  void sendToQQ(`private:${cfg.ownerQQ}`, '⚠️ 哈基米那个游戏回合真的卡死了（几次心跳都被判“忙碌”，而且期间她一个动作都没有）。我自动重建了会话，下个回合接着玩，你不用管。').catch(() => {});
                }
              } catch { /* 通知失败不影响恢复 */ }
            }
          }
        }
      } catch { /* 兜底本身不能影响主流程 */ }
      return;
    }
    // 唤醒频率硬限制：超限则**延后重试**，不能直接丢弃。直接 return 的后果：
    //   · timeout 唤醒时 setupSleepTimerV2 已经清空 sleepTimer，丢弃后这个会话会停在
    //     「infinite=false、sleepUntil 已过期、没有任何定时器」的静默态，除非重启或
    //     主动机会兜底（默认 30~90 分钟）才可能恢复；
    //   · @/提问被丢弃则要等下一条消息才可能再唤醒。
    // 重试仍然遵守限频（等到窗口腾出位置），只是把「这一枪」补回来。
    const isHighPriorityWake = reason === 'singRequest' || reason.startsWith('singRequest') ||
      reason === 'singPraise' || reason.startsWith('singPraise') ||
      wakePriorityV2(reason) >= WAKE_PRIORITY.singPraise ||
      (Array.isArray(st.unread) && st.unread.some((m) => m && m.isOwner));
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    if (!isHighPriorityWake && ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour))) {
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不会一次性睡满一小时而错过中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      if (!st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息类原因在重试前再确认一次：等待窗口里消息可能已被别的回合处理掉，
          // 没必要为一条已经处理过的消息再唤醒一次（定时器类原因与未读无关，不检查）。
          if (!isTimerWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) {
            log(`[reserved2] 限频重试前发现未读已清空，跳过 ${key}（${reason}）`);
            return;
          }
          void sendWakePromptV2(key, reason).catch((error) => log(`[reserved2] 限频重试唤醒异常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      log(`[reserved2] 唤醒频率超限，${Math.round(waitMs / 1000)}s 后重试 ${key}（${reason}）`);
      return;
    }
    // 【2026-11-05 新增·空闲轮换】她要被唤醒，但上一次已经过去 12 分钟以上、
    // 而上下文又涨到 6 万以上了：这时缓存早失效（实测间隔 10~20 分钟就整段重读），
    // 唤醒必然全价重读一遍 15~25 万词元。先在"没人看"的时刻做摘要轮换，把重读压到几万。
    // ⚠️ 只对聊天类会话生效：游戏会话正在打的时候轮换会打断她对地图/战斗的连续认知。
    try {
      const ir = cfg.sessionRotation?.idleRotate || {};
      const isGameKey = String(key).startsWith('game:');
      const isPrivateKey = String(key).startsWith('private:');
      // 2026-11-25：私聊默认关闭空闲轮换，仅显式配置 privateEnabled: true 时启用，
      // 防止刚空闲十来分钟就重置私聊会话并让首轮失误污染连续性。
      const privateIdleEnabled = ir.privateEnabled === true;
      if (!antigravityCli.shouldUseForKey(key) && ir.enabled !== false && !String(key).startsWith('internal:') && (!isPrivateKey || privateIdleEnabled)) {
        const lastWake = Number(st.wakeConfig?.lastWakeAt || 0);
        const sid = state.sessions[key];
        const ctxTokens = rotationState?.lastInput?.get?.(sid) || 0;
        const idleMs = lastWake ? now - lastWake : 0;
        const idleMin = Number(isGameKey
          ? (ir.idleMinutesGame ?? 60)
          : (isPrivateKey ? (ir.privateIdleMinutes ?? ir.idleMinutes ?? 12) : (ir.idleMinutes ?? 12)));
        const minCtx = Number(isGameKey
          ? (ir.gameMinContextTokens ?? 80000)
          : (isPrivateKey ? (ir.privateIdleMinContextTokens ?? ir.minContextTokens ?? 60000) : (ir.minContextTokens ?? 60000)));
        if (sid && idleMs >= idleMin * 60000 && ctxTokens >= minCtx) {
          log(`[rotation] 空闲轮换：${key} 已停 ${Math.round(idleMs / 60000)} 分钟、上下文 ${Math.round(ctxTokens / 1000)}k → 先摘要再唤醒（省一次全量重读）`);
          try { rotateSessionWithSummary(key, 'idle', ctxTokens); } catch (e) { log(`[rotation] 空闲轮换失败（继续唤醒）：${e?.message ?? e}`); }
        }
      }
    } catch { /* 空闲轮换绝不能挡住唤醒 */ }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
    const wakeTime = now;
    st.wakeTimes.push(wakeTime);
    // 这一枪成功发出去了：把"连续被繁忙挡下"的计数清零（卡死兜底用）
    st.busyDeferrals = 0;
    st.busyStuckHandled = false;
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    // 深海心智 + 双轨记忆注入（2026-10-26 修：原先只在旧版 reserved 路径接线的
    // attachMindAndMemoryContext 里，reserved2 永远走不到，等于整套心智没进过提示词）。
    // 这里按二代路径补上，并把 SQLite 通道的 memoryRecallBlock 换成双轨 retrieve
    // （后者内部已含 sqliteStore.search，且多出向量语义通道），避免同一段召回两份。
    let mindMemoryBlock = '';
    try {
      const incomingPool = [...(Array.isArray(st.unread) ? st.unread : []), ...(Array.isArray(st.recentMessages) ? st.recentMessages : [])]
        .filter((m) => m && !m.isSelf);
      const nonPokePool = incomingPool.filter((m) => String(m?.plain || m?.text || '').trim() !== '[poke]');
      const lastIncoming = (nonPokePool.length ? nonPokePool : incomingPool).slice(-1)[0];
      const triggerUser = String(lastIncoming?.userId || lastIncoming?.senderId || '');
      // 召回关键词：仅近 4h 内的活跃话题 + 最近来信原文（超过 4h 的隔夜陈旧话题不再参与召回）
      const activeCutoff = now - 4 * 60 * 60 * 1000;
      const topicTerms = (Array.isArray(st.activeTopics) ? st.activeTopics : [])
        .filter((t) => t && t.text && (!t.lastMentionAt || Number(t.lastMentionAt) >= activeCutoff))
        .map((t) => String(t?.text || '')).filter(Boolean).slice(-3);
      const rawIncomingText = String(lastIncoming?.plain || lastIncoming?.text || '').trim();
      // 优先保留当前来信原文在最前（避免被 buildMemoryContextBlock 的 .slice(0, 200) 截掉），再补充近 4h 活跃话题
      const queryParts = [rawIncomingText, ...topicTerms].filter(Boolean);
      // 检索闸门：这一句是不是"嗯/不对/刚才那个"这类不该翻档案的话（刚轮换 30 分钟内或刚开新会话时对非纯报备句/回指词放行完整检索）
      const recentRotated = (now - Number(rotationState?.lastRotatedAt?.get?.(key) || 0)) < 30 * 60 * 1000 || hasRotationSummary(key);
      let memMode = classifyMemoryNeed(rawIncomingText);
      if (memMode === 'core' && !MEMORY_ROUTINE_EXACT.test(rawIncomingText) && (hasRotationSummary(key) || (recentRotated && /刚才|刚刚|前面|上面|不是.*说|还记得/.test(rawIncomingText)))) {
        memMode = cfg.memoryUpgrade?.elasticDepthEnabled === false
          ? 'full'
          : (/刚才|刚刚|前面|上面|不是.*说|还记得/.test(rawIncomingText) ? 'deep' : 'light');
      }
      const activeSid = antigravityCli.shouldUseForKey(key)
        ? (antigravityCli.getConversationId(key) ? `agy:${antigravityCli.getConversationId(key)}` : '')
        : state.sessions[key];
      const willBeContinuation = Boolean(cfg.socialV2?.slimContinuation !== false && activeSid && (sessionPromptMeta.get(activeSid)?.promptCount || 0) > 0 && !String(key).startsWith('game:'));
      const [mindBlock, memBlock] = await Promise.all([
        Promise.resolve().then(() => buildMindContextBlock({ chatKey: key, userId: triggerUser })),
        buildMemoryContextBlock({ chatKey: key, userId: triggerUser, query: queryParts.join(' '), rawUserText: rawIncomingText, mode: memMode, includeCore: !willBeContinuation, sessionId: willBeContinuation ? activeSid : '' })
      ]);
      if (memMode === 'core') log(`[reserved2] 记忆闸门：${key} 本轮低信息/承接/情绪低落，${willBeContinuation ? '续轮轻量化跳过重复核心记忆' : '只给核心记忆'}`);
      mindMemoryBlock = [mindBlock, memBlock].filter(Boolean).join('\n\n');
    } catch (e) {
      log(`[Mind] 唤醒注入组装异常: ${e?.message ?? e}`);
    }
    const wakePromptBody = buildWakePromptV2(key, reason);
    let promptText = applyWakeShieldV2(
      key,
      mindMemoryBlock ? `${mindMemoryBlock}\n\n${wakePromptBody}` : wakePromptBody,
      reason
    );
    log(`[reserved2] 唤醒 ${key}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const activeSidAtDispatch = antigravityCli.shouldUseForKey(key)
        ? (antigravityCli.getConversationId(key) ? `agy:${antigravityCli.getConversationId(key)}` : '')
        : state.sessions[key];
      const sentCoreFlag = !(cfg.socialV2?.slimContinuation !== false && activeSidAtDispatch && (sessionPromptMeta.get(activeSidAtDispatch)?.promptCount || 0) > 0 && !String(key).startsWith('game:'));
      const result = await deliverPrompt(key, promptText, { wakeReason: reason, mindMemoryBlock, mindMemoryHasCore: sentCoreFlag });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      } else if (result && result.queued === true) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[reserved2] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    }
  }

  function cancelReplyCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheckV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    const st = getSocialV2State(key);
    // 已有真实唤醒/有限睡眠/回复检查在排队时不再重复安排，避免 AI 被连环唤醒。
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    let delay = Math.max(1000, Number(cfg.socialV2?.autoReplyCheckMs) || 30000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    st.replyCheckTimer = setTimeout(() => {
      st.replyCheckTimer = null;
      void sendWakePromptV2(key, 'replyCheck').catch((error) => log(`[reserved2] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[reserved2] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
  }

  /** 会话此刻算忙的具体原因（只用于日志，避免排查时只能反复重启加猜）。 */
  function busyReasonV2(key, st) {
    if (st?.pendingWakeTimer) return 'pendingWakeTimer';
    if (pendingWakeKeys.has(key)) return 'pendingWakeKey';
    const q = promptQueues.get(key);
    if (q?.running) return 'promptRunning';
    if (q && q.queue.length > 0) return 'promptQueued';
    const sid = state.sessions[key];
    if (sid) {
      const startedAt = Number(v2TurnStartAt.get(sid));
      if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < TURN_BUSY_LEASE_MS) return 'turn';
    }
    return 'unknown';
  }

  function isConversationBusyV2(key, st) {
    if (st && st.pendingWakeTimer) return true;
    if (pendingWakeKeys.has(key)) return true;
    const q = promptQueues.get(key);
    if (q && (q.running || q.queue.length > 0)) return true;
    const sid = state.sessions[key];
    if (!sid) return false;
    // 回合只按「起始时间 + 租约」判忙，**不再**只看 Map 里有没有键：
    //   · 有 collector 但没起始时间（杂散事件重建出来的）→ 无法证明还活着，不判忙；
    //   · 起始时间超过租约（turn/end 丢了 / DSH 重启把回合丢了）→ 不判忙；
    // collector 保留，所以万一回合其实还活着，它的回复仍会被 flush，只是允许新唤醒排队。
    const startedAt = Number(v2TurnStartAt.get(sid));
    const hasTurn = Number.isFinite(startedAt) && startedAt > 0;
    const collector = collectors.has(sid);
    if (!hasTurn) return false;
    if (Date.now() - startedAt < TURN_BUSY_LEASE_MS) return true;
    if (collector && !turnLeaseNoted.has(sid)) {
      turnLeaseNoted.add(sid);
      log(`[reserved2] 回合判忙租约已过期（${sid}，起始 ${Math.round((Date.now() - startedAt) / 60000)} 分钟前），解除忙碌；collector 保留，迟到回复仍会 flush`);
    }
    return false;
  }

  const WAKE_PRIORITY = {
    private: 100,
    singRequest: 95,
    drawDone: 94,
    photoOfMe: 92,
    atMention: 90,
    singPraise: 88,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    ownerNote: 85,
    gameTick: 45,
    replyCheck: 40,
    timeout: 30,
    proactiveCheck: 20
  };

  // 唤醒原因可能带子类型（如 keyword:小鲸鱼、speaker:昵称），取冒号前的基名计算优先级。
  function wakePriorityV2(reason) {
    const base = String(reason ?? '').split(':')[0];
    return WAKE_PRIORITY[base] ?? 0;
  }

  // 与「未读消息」无关的唤醒原因（定时器/引导）。这些原因在会话繁忙时被暂存后，
  // 不能用「unread 里还有没有对应 seq」来判断是否还要补发 —— 那一轮很可能已经把
  // 未读全部标读了，结果就是 timeout 定时器被静默丢掉、会话停在无定时器的静默态。
  // ownerNote：主人游戏时段内的私聊提醒（游戏会话没有未读缓冲，必须按定时器类补发）。
  const TIMER_WAKE_REASONS = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'gameTick', 'ownerNote', 'drawDone']);
  function isTimerWakeReason(reason) {
    return TIMER_WAKE_REASONS.has(String(reason ?? '').split(':')[0]);
  }

  function clearPendingWakeMetaV2(st) {
    if (!st) return;
    st.pendingWakeStartedAt = 0;
    st.pendingWakeMaxMs = 0;
    st.pendingWakeFireAt = 0;
    st.pendingWakeTriggerUserId = null;
    st.pendingWakeFastTrack = false;
    st.pendingWakeHoldAcrossInterjection = false;
  }

  function armPendingWakeTimerV2(key, st, fallbackReason, delayMs) {
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    const safeDelay = Math.max(200, Math.round(Number(delayMs) || 1000));
    st.pendingWakeFireAt = Date.now() + safeDelay;
    st.pendingWakeTimer = setTimeout(() => {
      st.pendingWakeTimer = null;
      const finalReason = st.pendingWakeReason || fallbackReason;
      st.pendingWakeReason = null;
      clearPendingWakeMetaV2(st);
      void sendWakePromptV2(key, finalReason).catch((error) => log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error));
    }, safeDelay);
    // 与其它 per-conversation 定时器保持一致：别让一个待唤醒定时器把进程钉住不退出。
    st.pendingWakeTimer.unref?.();
  }

  function extendWakeBatchIfActiveV2(key, { incomingUserId = null, incomingPlain = '' } = {}) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.pendingWakeTimer) return false;
    const now = Date.now();
    const targetFireAt = computeSlideFireAt({
      key,
      st,
      wakeCfg: cfg.socialV2?.wake,
      privateBatchEnabled: cfg.socialV2?.privateBatchEnabled !== false,
      incomingUserId,
      incomingPlain,
      now
    });
    if (!targetFireAt) return false;
    const delayMs = targetFireAt - now;
    const reason = st.pendingWakeReason || 'anyMessage';
    armPendingWakeTimerV2(key, st, reason, delayMs);
    log(`[reserved2] 合并窗口顺延 ${key}（同说话人补充），${Math.round(delayMs / 100) / 10}s 后发送`);
    return true;
  }

  function scheduleWakeV2(key, reason, opts = {}) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = getSocialV2State(key);
    const incomingUserId = opts?.incomingUserId ?? null;
    const incomingPlain = opts?.incomingPlain ?? '';
    const isOwnerSender = Boolean(cfg.ownerQQ && incomingUserId != null && String(incomingUserId) === String(cfg.ownerQQ));
    const tgDecision = trafficGuard.evaluateInboundWakeRate({
      key,
      userId: incomingUserId,
      isOwner: isOwnerSender,
      reason,
      hasPendingWake: Boolean(st.pendingWakeTimer)
    });
    if (!tgDecision.allow) {
      if (tgDecision.action === 'defer' && tgDecision.deferMs > 0 && !st.pendingWakeTimer && !isConversationBusyV2(key, st)) {
        st.pendingWakeReason = reason;
        st.pendingWakeStartedAt = Date.now();
        st.pendingWakeMaxMs = Math.max(7500, tgDecision.deferMs + 2000);
        st.pendingWakeTriggerUserId = incomingUserId != null ? String(incomingUserId) : null;
        st.pendingWakeFastTrack = false;
        st.pendingWakeHoldAcrossInterjection = false;
        armPendingWakeTimerV2(key, st, reason, tgDecision.deferMs);
        trafficGuard.recordInboundWakeScheduled({ key, userId: incomingUserId, isOwner: isOwnerSender });
        log(`[traffic-guard] 大群退避合并 ${key}（${reason}，${tgDecision.reason}），延后 ${Math.round(tgDecision.deferMs / 1000)}s 合并唤醒`);
        return;
      }
      log(`[traffic-guard] 暂缓唤醒 ${key}（${reason}，${tgDecision.reason}），消息保留在未读队列`);
      return;
    }
    const isFastTrack = isFastTrackWakeReason(reason);
    if (st.pendingWakeTimer) {
      // 合并窗口内已有待发送唤醒：按优先级升级最终原因，避免先概率后 @ 却仍按概率唤醒。
      const cur = st.pendingWakeReason || reason;
      if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
        st.pendingWakeReason = reason;
        log(`[reserved2] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
      }
      if (isFastTrack && !tgDecision.coalesce && !st.pendingWakeFastTrack) {
        st.pendingWakeFastTrack = true;
        armPendingWakeTimerV2(key, st, st.pendingWakeReason || reason, 500);
        log(`[reserved2] 合并窗口提速 ${key}（${reason}），500ms 后发送`);
      } else {
        extendWakeBatchIfActiveV2(key, { incomingUserId, incomingPlain });
      }
      return;
    }
    if (isConversationBusyV2(key, st)) {
      const isHighPriority = reason === 'singRequest' || reason.startsWith('singRequest') || reason === 'singPraise' || reason.startsWith('singPraise') || wakePriorityV2(reason) >= WAKE_PRIORITY.singPraise;
      if (isHighPriority) {
        interruptActiveWaitV2(key, reason);
      }
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      // 【2026-11-05 凌晨·第二版】游戏会话"卡死兜底"。
      // 第一版只看"连续几次被繁忙挡住"，结果**误伤正常的长回合**：她一个回合本来就要跑 7 分钟左右
      //（最长 27 分钟），6 分钟一到就被判卡死、被重建——主人立刻发现"卡死频率异常高"。
      // 现在必须同时满足「连续 N 次被挡」**且「这段时间她一个新动作都没有」**才判定卡死：
      // 她的动作会推进 last-context.json 的 eventSeq，只要 seq 在涨就说明回合还活着。
      try {
        // ownerNote 是主人私聊提醒，不该算进「连续被繁忙挡下」的卡死计数——
        // 主人连发几条会把计数提前顶到 4，误判成长回合卡死并重建会话。
        if (String(key).startsWith('game:') && reason !== 'ownerNote') {
          const sd = String(cfg.games?.pokemon?.stateDir ?? '');
          const ctxNow = sd ? readJsonSafe(path.join(sd, 'last-context.json'), {}) : {};
          const seqNow = Number(ctxNow.eventSeq) || 0;
          if (seqNow !== (Number(st.busyDeferralsSeq) || 0)) {
            // 有新动作 = 还活着，计数清零（长回合不该被当成卡死）
            st.busyDeferrals = 0;
            st.busyDeferralsSeq = seqNow;
            st.busyStuckHandled = false;
          } else {
            st.busyDeferrals = (Number(st.busyDeferrals) || 0) + 1;
            if (st.busyDeferrals >= 4 && !st.busyStuckHandled) {
              st.busyStuckHandled = true;
              const sid = state.sessions[key];
              const input = rotationState?.lastInput?.get?.(sid) || 0;
              log(`[games] ${key} 连续 ${st.busyDeferrals} 次被"繁忙"挡住、且期间没有任何新动作 → 判定回合卡死，自动重建会话`);
              try { rotateSessionWithSummary(key, 'stuck', input); } catch (e2) { log(`[games] 自动重建会话失败: ${e2?.message ?? e2}`); }
              try {
                if (cfg.ownerQQ) {
                  void sendToQQ(`private:${cfg.ownerQQ}`, '⚠️ 哈基米那个游戏回合真的卡死了（几次心跳都被判“忙碌”，而且期间她一个动作都没有）。我自动重建了会话，下个回合接着玩，你不用管。').catch(() => {});
                }
              } catch { /* 通知失败不影响恢复 */ }
            }
          }
        }
      } catch { /* 兜底本身不能影响主流程 */ }
      return;
    }
    cancelReplyCheckV2(key); // 真实唤醒已接管，取消普通回复检查，避免 30s 后再补一刀
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    const timing = computeBatchTiming({
      key,
      st,
      wakeCfg: cfg.socialV2?.wake,
      privateBatchEnabled: cfg.socialV2?.privateBatchEnabled !== false,
      privateBatchWindowMs: cfg.socialV2?.privateBatchWindowMs,
      incomingPlain,
      isFastTrack,
      now: Date.now()
    });
    st.pendingWakeStartedAt = Date.now();
    st.pendingWakeMaxMs = timing.maxMs;
    st.pendingWakeTriggerUserId = incomingUserId != null ? String(incomingUserId) : null;
    st.pendingWakeFastTrack = isFastTrack;
    st.pendingWakeHoldAcrossInterjection = Boolean(timing.holdAcrossInterjection);
    const batchMs = Math.max(timing.initialMs, Number(tgDecision?.deferMs || 0));
    armPendingWakeTimerV2(key, st, reason, batchMs);
    trafficGuard.recordInboundWakeScheduled({ key, userId: incomingUserId, isOwner: isOwnerSender });
    log(`[reserved2] 计划唤醒 ${key}（${reason}），${batchMs < 1000 ? batchMs + 'ms' : (Math.round(batchMs / 100) / 10) + 's'} 后发送`);
  }

  /**
   * 回合结束后补发「繁忙期间暂存」的唤醒原因。
   *
   * 两类原因必须分开处理：
   *   · 消息类（@/关键词/提问/私聊/拍一拍…）只有在那条消息还没被本回合处理掉时才补发
   *     （unread 里还能找到它的 seq）；
   *   · 定时器类（timeout/replyCheck/proactiveCheck/bootstrap/admin）与未读水位无关：
   *     那一轮很可能已经把未读全部标读，用 unread 判断会让「到点唤醒」被静默吞掉 ——
   *     timeout 时 sleepTimer 已被清空，结果是会话停在「sleepUntil 已过期、无任何定时器」。
   */
  function replayPendingWakeReasonsV2(key) {
    const st = getSocialV2State(key);
    if (!Array.isArray(st.pendingWakeReasons) || !st.pendingWakeReasons.length) return null;
    const item = st.pendingWakeReasons.shift();
    if (!item || typeof item !== 'object') return null;
    if (isTimerWakeReason(item.reason)) {
      if (item.reason === 'timeout') {
        log(`[reserved2] ${key} 补收繁忙期间到期的潜水定时器`);
        setupSleepTimerV2(key);
      } else if (item.reason === 'replyCheck') {
        log(`[reserved2] ${key} 补排繁忙期间的回复检查`);
        scheduleReplyCheckV2(key);
      } else if (item.reason === 'proactiveCheck') {
        // 主动机会有周期性重排，错过一次可接受（也不该在回合结束时立刻补一刀）。
        log(`[reserved2] ${key} 繁忙期间的主动机会已过期，跳过补发`);
      } else {
        log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}`);
        scheduleWakeV2(key, item.reason);
      }
      return { reason: item.reason, action: 'timer' };
    }
    const stillRelevant = Array.isArray(st.unread) && st.unread.some((m) => m && Number(m.seq) >= Number(item.seq));
    if (stillRelevant) {
      // 批量合并：一条消息引发一个完整 turn（10+ 步、整段上下文重发），
      // 私聊连发 18 条就炸 18 个 turn。而这些消息本来就都躺在 unread 缓冲里，
      // AI 醒来用 getUnread 一次就能全部看到 —— 补发一次唤醒即可，其余条目直接清空。
      const dropped = st.pendingWakeReasons.length;
      st.pendingWakeReasons.length = 0;
      log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}@seq${item.seq}${dropped ? `（合并掉另外 ${dropped} 条积压，消息已在 unread 缓冲）` : ''}`);
      scheduleWakeV2(key, item.reason);
      return { reason: item.reason, action: 'replayed' };
    }
    log(`[reserved2] ${key} 繁忙期间唤醒 ${item.reason}@seq${item.seq} 已被当前回合处理，跳过补发`);
    return { reason: item.reason, action: 'skipped' };
  }

  function setupSleepTimerV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key); // 有限睡眠配置已接管，取消回复检查
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (socialV2.paused) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
      return;
    }
    // Node setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来定时器先等一小段后重新续期，
    // 而不是提前唤醒。这里刻意用 100 秒级的小步长（而不是 24 天的上限）：
    // 每次续期都会用 Date.now() 重新算剩余时间，系统时钟被校正/跳变时能很快纠正过来。
    const MAX_TIMEOUT_MS = 100009;
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimeout(() => {
        st.sleepTimer = null;
        setupSleepTimerV2(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[reserved2] 设置远未来有限潜水定时器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 1000)} 秒后续期`);
      return;
    }
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[reserved2] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
  }

  /**
   * R1（主动私聊修复）：主动检查的下次时间戳持久化进 socialV2 状态。
   *
   * 为什么必须：proactiveTimer 是纯内存 setTimeout，而桥接频繁重启（升级/改码/崩溃恢复），
   * 一次重启就把 30-60 分钟的倒计时清零——日志实证：桥接 19 次重启、主动唤醒 0 次触发。
   * 现在把 `nextProactiveCheckAt` 写进 st 并落盘，重启加载后按剩余时间接力。
   */
  function armProactiveCheckV2(key, st, delayMs) {
    st.nextProactiveCheckAt = Date.now() + delayMs;
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      st.nextProactiveCheckAt = 0;
      runProactiveCheckV2(key);
    }, delayMs);
    st.proactiveTimer.unref?.();
    log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delayMs / 60000)}min 后`);
  }

  /** 判断该会话是否允许调度主动冒泡（私聊看 enabled，群聊还需 proactive.probability > 0）。 */
  function isProactiveEligibleKeyV2(key) {
    if (String(key).startsWith('private:')) return true;
    if (String(key).startsWith('group:')) return Number(cfg.socialV2?.proactive?.probability ?? 0) > 0;
    return false;
  }

  /** 重启接力：状态里存过未到点的检查时间，就按剩余时间恢复（防重启清零）。 */
  function resumeProactiveCheckV2(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key) || !isProactiveEligibleKeyV2(key)) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer || !st.nextProactiveCheckAt) return;
    const remain = Number(st.nextProactiveCheckAt) - Date.now();
    if (remain <= 0) {
      // 错过的时间点：小延迟补跑一次（防三把定时器同刻齐发）。
      armProactiveCheckV2(key, st, 15 * 1000 + Math.floor(Math.random() * 30 * 1000));
      return;
    }
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      st.nextProactiveCheckAt = 0;
      runProactiveCheckV2(key);
    }, remain);
    st.proactiveTimer.unref?.();
    log(`[reserved2] 重启接力：恢复 ${key} 主动检查，剩 ${Math.round(remain / 60000)}min`);
  }

  function scheduleProactiveCheckV2(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    if (!isProactiveEligibleKeyV2(key)) return;
    if (key.startsWith('group:') && botPermissions && !botPermissions.checkAction({ action: 'autonomousSpeak', groupId: key.slice('group:'.length), role: 'autonomous' }).allowed) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer) return;
    const p = cfg.socialV2?.proactive ?? {};
    const min = Math.max(60 * 1000, Number(p.checkIntervalMinMs) || 30 * 60 * 1000);
    const max = Math.max(min, Number(p.checkIntervalMaxMs) || 60 * 60 * 1000);
    const delay = Math.floor(min + Math.random() * (max - min));
    armProactiveCheckV2(key, st, delay);
  }

  /** 主动检查到点后的判定（只服务私聊）：宵禁推迟、暂缓放宽、概率开口。 */
  function runProactiveCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    ensureWakeableV2(st, { key });
    if (cfg.socialV2?.proactive?.enabled === false || socialV2.paused || currentMode !== 'reserved2'
        || !isSessionAllowedInCurrentMode(key) || isConversationBusyV2(key, st)) {
      scheduleProactiveCheckV2(key);
      return;
    }
    const p = cfg.socialV2?.proactive ?? {};
    const hour = new Date().getHours();
    const curfewStart = Number(p.curfewStartHour ?? 0);
    const curfewEnd = Number(p.curfewEndHour ?? 8);
    const windDown = Number(p.windDownHour ?? 23);

    // 1. 夜间宵禁防打扰：00:00 ~ 08:00 绝对静默。
    // R2：不再把这次检查白白扔掉——把下一次检查推迟到宵禁结束后（8 点起随机 0-30min），
    // 否则夜间到点的检查全部作废，白天清醒时段反而没有检查机会（日志实证 22 次全跳）。
    const inCurfew = curfewStart <= curfewEnd
      ? (hour >= curfewStart && hour < curfewEnd)
      : (hour >= curfewStart || hour < curfewEnd);
    if (inCurfew) {
      const minutesUntilEnd = curfewStart <= curfewEnd
        ? (curfewEnd - hour) * 60 - new Date().getMinutes()
        : ((24 - hour) + curfewEnd) * 60 - new Date().getMinutes();
      const delay = Math.max(5 * 60 * 1000, (minutesUntilEnd + Math.floor(Math.random() * 30)) * 60 * 1000);
      log(`[reserved2] 当前为夜间防打扰宵禁时段 (${hour}点)，主动检查推迟到宵禁结束后 ${key}`);
      armProactiveCheckV2(key, st, delay);
      return;
    }

    // 2. 检查静默时长（从最后一条来信或AI回复算起）
    const lastActiveAt = Math.max(Number(st.lastIncomingAt || 0), Number(st.lastAiReplyAt || 0));
    const idleThreshold = Number(p.idleThresholdMs) || 30 * 60 * 1000;
    const idle = Date.now() - (lastActiveAt || 0);

    // 3. 基础概率计算（私聊看 privateProbability，群聊看 probability）
    const probBase = key.startsWith('private:')
      ? Number(p.privateProbability ?? 0.4)
      : Number(p.probability ?? 0.4);
    let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));

    // 23:00 临睡准备时段降频
    if (hour === windDown) prob *= 0.15;

    const pendingThoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt))).length : 0;
    if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
    if (st.lastAiReplyAt && Date.now() - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;

    // R3（暂缓放宽）：真正统计“连续主动发起且未获对方回复的轮次”（按主动回合记，不按 recentMessages
    // 末尾气泡条数算，避免一次正常聊天/道晚安连发 3 条短气泡就误锁 12 小时），12 小时后自动解锁。
    const unansweredProactive = Math.max(0, Number(st.proactiveUnansweredCount) || 0);
    const lastProactiveAt = Number(st.lastProactiveAt) || 0;
    if (unansweredProactive >= 3 && lastProactiveAt > 0 && Date.now() - lastProactiveAt < 12 * 60 * 60 * 1000) {
      log(`[reserved2] ${key.startsWith('private:') ? '私聊' : '群聊'} ${key} 已连续主动发起 ${unansweredProactive} 轮未获回复（12h 内），暂缓主动打扰`);
      scheduleProactiveCheckV2(key);
      return;
    }

    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 60 * 60 * 1000).length;
    if (aiCount >= 5) prob *= 0.3;

    if (idle >= idleThreshold && Math.random() < prob) {
      log(`[reserved2] 触发主动机会唤醒 ${key} (idle=${Math.round(idle / 60000)}m, prob=${prob.toFixed(2)})`);
      mind.ledger.record('decision', { what: 'proactive-roll', chatKey: key, p: prob, roll: 'hit', why: '二代冷场主动唤醒' });
      void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error));
    } else if (idle >= idleThreshold) {
      mind.ledger.record('decision', { what: 'proactive-roll', chatKey: key, p: prob, roll: 'miss', why: '二代冷场掷骰未中' });
    }
    scheduleProactiveCheckV2(key);
  }

  function clearSocialV2Timers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    st.pendingWakeReason = null;
    clearPendingWakeMetaV2(st);
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提问 (${key}):`, receipt);
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己发出的拍一拍不回灌给 AI（避免把“我拍了别人”当成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    // 成员级黑名单同样覆盖拍一拍：否则被屏蔽的人拍一下仍能把 AI 唤醒。
    if (isMemberDenied(kind, senderId, cfg)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch {}
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (currentMode !== 'reserved2') return;
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超时，已取消该请求');
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // DSH 事件流 → QQ

  /**
   * 把一条 session/event 喂给该会话的 turn collector，并维护 collectors 的生命周期。
   *
   * 两条不变量（都曾被真实故障踩过）：
   *   ① 只为 turn/start 建 collector —— 任何事件都建的话，一条重连后补发的
   *      assistant/message 就会留下永不结束的空 collector，而「会话是否繁忙」正是按
   *      collectors.has() 判断的 ⇒ 这个会话从此再也收不到唤醒；
   *   ② turn/end 即使没有匹配的 turn/start（重连快照没带上）也要清掉已成空壳的
   *      collector，否则同样会永久繁忙。
   */
  function trackTurnEvent(sessionId, event) {
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  

  // QQ 侧（标准 OneBot v11 客户端：支持反向 WS / 正向 WS / HTTP）
  const onebotCfg = resolveOneBotSection(cfg);
  const bot = new OneBotClient({
    ...onebotCfg,
    requestTimeoutMs: 30_000,
    reconnect: true,
    actionGuard: ({ action, params, options }) => {
      if (!botPermissions) return;
      const cleanAction = String(action || '').replace(/^\/+/, '');
      const baseAction = cleanAction.toLowerCase().replace(/(?:_async|_rate_limited)+$/g, '');
      const chatKey = String(options?.chatKey || '');
      const keyGroupMatch = /^group:(\d+)$/.exec(chatKey);
      const groupId = String(options?.groupId ?? params?.group_id ?? (keyGroupMatch ? keyGroupMatch[1] : '')).replace(/\D/g, '');
      const uid = params?.user_id;
      const isOwnerRole = options?.role === 'owner'
        || (Boolean(cfg.ownerQQ) && chatKey === `private:${String(cfg.ownerQQ)}`)
        || (Boolean(cfg.ownerQQ) && Boolean(uid) && String(uid) === String(cfg.ownerQQ) && !groupId);
      const role = options?.role || (isOwnerRole ? 'owner' : 'member');

      if (baseAction === 'delete_msg') {
        const isKnownPrivate = chatKey.startsWith('private:');
        if (!groupId && !isKnownPrivate && role !== 'owner') {
          const bpCfg = botPermissions.getConfig?.() || {};
          const anyGroupBlocked = Object.values(bpCfg.groups || {}).some((g) => g && g.deleteMsg === false);
          if (anyGroupBlocked || bpCfg.global?.deleteMsg === false) {
            throw new Error('缺少群聊上下文：存在禁用撤回策略时禁止无作用域调用 delete_msg');
          }
        }
        const perm = botPermissions.checkAction({ action: 'deleteMsg', groupId, role });
        if (!perm.allowed) throw new Error(perm.reason || '权限策略已禁止撤回消息 (deleteMsg)');
        return;
      }

      const hasForwardSegment = Array.isArray(params?.message)
        ? params.message.some((seg) => seg && (seg.type === 'node' || seg.type === 'forward'))
        : /\[CQ:(?:node|forward)\b/i.test(String(params?.message ?? ''));
      if (
        baseAction === 'send_group_forward_msg' ||
        baseAction === 'send_private_forward_msg' ||
        baseAction === 'send_forward_msg' ||
        baseAction === 'forward_group_single_msg' ||
        baseAction === 'forward_friend_single_msg' ||
        ((baseAction === 'send_msg' || baseAction === 'send_group_msg' || baseAction === 'send_private_msg') && hasForwardSegment)
      ) {
        const perm = botPermissions.checkAction({ action: 'sendForward', groupId, role });
        if (!perm.allowed) throw new Error(perm.reason || '权限策略已禁止合并转发 (sendForward)');
        return;
      }

      if (baseAction === 'group_poke' || baseAction === 'friend_poke' || baseAction === 'send_poke') {
        const perm = botPermissions.checkAction({ action: 'sendPoke', groupId, role });
        if (!perm.allowed) throw new Error(perm.reason || '权限策略已禁止拍一拍 (sendPoke)');
        return;
      }

      if (baseAction === 'set_msg_emoji_like') {
        const perm = botPermissions.checkAction({ action: 'emojiLike', groupId, role });
        if (!perm.allowed) throw new Error(perm.reason || '权限策略已禁止贴表情回应 (emojiLike)');
      }
    }
  });

  async function runExternalChannelTurn(payload, { injectShared = true } = {}) {
    const proto = payload.protocol || 'generic';
    const chatKey = payload.sessionKey || `ext:${proto}:${payload.channelId}`;
    const senderId = payload.userId || payload.senderId || 'external';
    // 多协议入站白名单检查（Satori / QQ Official 遵循 allowAllWhenEmpty=false 与 allow.* / allowChannels）
    if (proto === 'satori-v1' || proto === 'qq-official') {
      const chSection = proto === 'satori-v1' ? cfg.channels?.satori : cfg.channels?.qqOfficial;
      const explicitAllow = Array.isArray(chSection?.allowChannels) ? chSection.allowChannels : [];
      const inGlobalAllow = payload.isGroup
        ? (cfg.allow?.groups || []).map(String).includes(String(payload.channelId))
        : (cfg.allow?.private || []).map(String).includes(String(senderId)) || (cfg.allow?.private || []).map(String).includes(String(payload.channelId));
      const inChAllow = explicitAllow.includes('*') || explicitAllow.some((r) => String(payload.channelId) === r || String(payload.channelId).startsWith(`${r}:`));
      if (!cfg.allowAllWhenEmpty && !inGlobalAllow && !inChAllow) {
        return { ok: false, status: 403, error: `渠道 "${payload.channelId}" 未在白名单内（allowAllWhenEmpty=false）` };
      }
    }
    const rate = trafficGuard?.evaluateAndScheduleInboundWake
      ? trafficGuard.evaluateAndScheduleInboundWake({
          key: chatKey,
          userId: senderId,
          isOwner: false,
          reason: payload.protocol || 'generic',
          hasPendingWake: false,
        })
      : null;
    if (rate && !rate.allow) {
      return { ok: false, status: 429, error: `触发频率风控：${rate.reason}` };
    }
    const sharedBlock = injectShared
      ? sharedMemory.buildPromptInjection({
          isOwnerSession: false,
          isGroupSession: Boolean(payload.isGroup),
          contextQuery: payload.text,
        })
      : '';
    const roleHint = currentRoleHint({ isGroup: Boolean(payload.isGroup), isExternal: true });
    const prompt = [
      roleHint ? `【当前角色设定】\n${roleHint}` : '',
      sharedBlock ? sharedBlock.trim() : '',
      `【外部通道消息 (${payload.protocol || 'generic'} / ${payload.channelId}${payload.threadId ? ` / ${payload.threadId}` : ''})】`,
      `发送者: ${payload.senderName || senderId || '外部用户'}`,
      `内容: ${payload.text}`,
      '请直接输出回复正文（纯文本，不要泄露任何本机路径或密钥）。',
    ].filter(Boolean).join('\n\n');
    const slot = trafficGuard?.acquireTurnSlot
      ? await trafficGuard.acquireTurnSlot({ key: chatKey, isOwner: false })
      : null;
    try {
      const result = await runWorkerPrompt(prompt, {
        timeoutMs: payload.timeoutMs || 120000,
        label: `${payload.protocol || 'generic'}:${payload.channelId}`,
      });
      const rawReply = typeof result === 'string' ? result : String(result?.text ?? result?.reply ?? '').trim();
      const cleaned = sanitizeOutbound(rawReply).trim();
      if (!cleaned || SENSITIVE_RE.test(cleaned)) {
        trafficGuard?.recordLlmOutcome?.({ ok: false, errorText: 'empty or sensitive reply' });
        return { ok: false, status: 502, error: '回复为空或被出站安全闸拦截' };
      }
      trafficGuard?.recordLlmOutcome?.({ ok: true });
      return { ok: true, replyText: cleaned };
    } catch (err) {
      trafficGuard?.recordLlmOutcome?.({ ok: false, errorText: err?.message ?? String(err) });
      return { ok: false, status: 500, error: err?.message ?? String(err) };
    } finally {
      slot?.release?.();
    }
  }

  const genericAdapter = createGenericChannelAdapter({
    getConfig: () => cfg.genericChannel,
    log,
    onMessage: async (payload, genCfg) => runExternalChannelTurn(payload, {
      injectShared: genCfg.injectSharedMemoryPublic !== false,
    }),
  });

  const channelManager = createChannelManager({
    getChannelsConfig: () => cfg.channels,
    getGenericConfig: () => cfg.genericChannel,
    onebotClient: bot,
    genericAdapter,
    onInbound: async (norm) => runExternalChannelTurn(norm, { injectShared: true }),
    log,
  });

  // ── 消息主处理与事件泵（2026-11-09 抽离到 src/message-pipeline.js）────────
  const pipelineLive = {
    get currentMode() { return currentMode; }, set currentMode(v) { currentMode = v; },
    get selfNickname() { return selfNickname; }, set selfNickname(v) { selfNickname = v; },
    get state() { return state; }, set state(v) { state = v; },
    get sessionEpoch() { return sessionEpoch; }, set sessionEpoch(v) { sessionEpoch = v; },
    get dshReady() { return dshReady; }, set dshReady(v) { dshReady = v; },
    get slangLearnerSessionId() { return slangLearnerSessionId; }, set slangLearnerSessionId(v) { slangLearnerSessionId = v; },
    get workerSessionId() { return workerSessionId; }, set workerSessionId(v) { workerSessionId = v; },
  };
  const handleIncoming = createHandleIncoming({
    edition, ownerCommands,
    live: pipelineLive,
    DIRECTION_HINT, DSH_CONTROL_TIMEOUT_MS, MAX_MEDIA_STORE_PER_KEY, QUEUE_HINT_COOLDOWN_MS, QUEUE_MAX, ROOT, SENSITIVE_RE, SILENT_MARKER,
    SPACE_SPLIT_HINT, STATE_DIR, antigravityCli, api, appendActivity, appendOwnerGameNote, appendRecentMessage, appendSocialV2Message, appendSummary, attachMindAndMemoryContext,
    auditAndSend, bot, botPeerTracker, buildContextBlock, cancelPendingEntry, cancelSocialTimers, clearAllSocialV2Timers, clearSocialV2Timers,
    collectors, convKey, currentRoleHint, deliverPrompt, detectExternalCharacter, drainPromptQueue, drawJobs, enhanceDrawPromptDetailed,
    enqueueForRetry, ensureSession, enterActive, evaluateWakeTriggerV2, extractDouyinUrl, extractForwardIds, extractMediaFromSegments, feedStyleWindow,
    fetchCharacterArt, fetchDouyinContent, fetchOneBotImage, fetchOneBotVideo, fetchXhsNote, forgetAgentToken, fs, geminiClient,
    getCharacterLora, getSocialV2State, handlePendingAnswer, image, interruptActiveWaitV2, isCurrentSession, isDirectAddress, isDirectedAtAi,
    isGroupBlocked, isHighPriorityPreemptMessage, isMemberDenied, isPokemonGameOpen, isPokemonSessionActive, isQuoteTargetSelf, isSessionAllowedInCurrentMode, isSocialEnabled, jimengService, localDrawService, flowService, nudgePokemonHeartbeat,
    log, markReadCalledKeys, maybeAutoCollectStickerV2, mdToPlain, mediaHintFor, messageAtSelf, messageMediaStore, mind,
    modeAllowed, modelAppliedSessions, path, pending, pendingSendToolCalls, pendingWakeKeys, queued, queuedHintAt,
    readRoleState, resolveGroupMemberName, resolveMediaList, resolveRefImageFromMessage, resolveReplyInfo, reverse, sanitizeRoleName, saveSocialV2State,
    saveState, scheduleProactiveCheckV2, scheduleSocialReply, scheduleWakeV2, extendWakeBatchIfActiveV2, seenForwardIds, segmentsToText, sendToQQ, sendToolSucceededSessions,
    sendWakePromptV2, sessionPromises, setupSleepTimerV2, shouldAuditKey, social, socialState, socialV2, styleExtractionCooldowns,
    styleWindows, toolCallNames, triggerActiveDurationExit, turnLeaseNoted, v2TurnStartAt, wakeConfigMissCount, wakeConfigUpdatedKeys, withLiveContext,
    withTimeout, writeRoleState, runtimeOps, healthSnapshot, openCodeGoLedger, fetchSearchBalance, loadSearchConfig,
    detectAutoBlockTrigger, blockGroupMemberAndSync, unblockGroupMemberAndSync
  });
  const pumpMux = createPumpMux({
    live: pipelineLive,
    KNOWN_AGENT_TOKENS, SENSITIVE_RE, SILENT_MARKER, SILENT_TURN_TIMEOUT_MS, acknowledgeMessagesV2, activeWaits, api, appendActivity, appendToolLog,
    armPendingWakeLease, buildSendToolCorrectionPromptV2, buildWakeReminderPromptV2, cancelPendingEntry, cfg, checkOutboundOverlap, checkPrivateLeak, clearAllPendingWakeLeases, clearBusyRetry,
    collectors, createTurnCollector, defaultWakeConfigV2, deliverPrompt, disarmPendingWakeLease, ensureWakeableV2, getSocialV2State, isContentFilterReply,
    isCurrentSession, isSendToolName, isSilentMarker, isSocialEnabled, lastPrivateNotes, lastSendSucceeded, learnerCollectors, learnerSessions,
    learnerWaiters, liveWhat, liveWhatTouch, log, markFiltered, markReadCalledKeys, mdToPlain, mind,
    pendingSendToolCalls, pendingWakeKeys, planSocialTimeline, readThroughSeqV2, recentSentByKey, recordSessionSnapshot, recordSessionUsage, registerPending, rememberSent,
    replayPendingWakeReasonsV2, resetSessionPromptMetaOnMiss, reverse, rotateLearnerSessionIfNeeded, rotateSessionWithSummary, rotateWorkerSessionIfNeeded, rotationState, rotationThresholdFor, runMindAfterResponse,
    sanitizeToolArgs, saveSocialV2State, scanSensitive, scheduleBusyReactivation, sendBurstToQQ, sendToQQ, sendToolSucceededSessions, shouldAuditKey,
    shouldBlockSilentReply, sleep, social, socialState, stripOutbound, takeRetryChance, tidyOutbound, toolCallNames,
    trackTurnEvent, turnLeaseNoted, v2TurnStartAt, wakeConfigMissCount, wakeConfigUpdatedKeys, runtimeOps,
    getCorePrivateItems: getCorePrivateItemsSafe
  });

  activeOneBotClient = bot;

  bot.onPrivateMessage(async (event) => {
    if (event?.post_type === 'message_sent') return;
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (event?.post_type === 'message_sent') return;
    if (String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('处理群消息出错:', error?.message ?? error); }
  });
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('处理拍一拍事件出错:', error?.message ?? error); }
  });

  // ── 上游健康：任何事件包都算「SnowLuma 还活着」，心跳还额外带接收链路健康度 ──
  // 用 onEvent 挂一个**旁路**订阅（不影响主链路）：
  //   · 任意事件包 → 记账（证明 SnowLuma 进程 + WS 链路还在）；
  //   · `meta_event/heartbeat` → 读载荷里的 `status.good`。**这是主信号**：
  //     SnowLuma 每 30 秒无条件发一次心跳，而 good = online && receiveHealthy 是它对
  //     「QQ → hook → 我」这条接收链路的自评（实测核对过 1.14.9 运行时源码）。
  //     免费、及时，且**不依赖较新的运行时**。
  // 注册失败不影响主链路（不同 SDK 版本的订阅方法可能不同），所以整体包在 try 里。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 类型里声明（OneBotMetaEvent 只声明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，读取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        if (typeof event.status?.online === 'boolean') snowlumaHealth.accountOnline = event.status.online;
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路订阅不可用，健康检测退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（账号会话边沿）。老运行时不会发这个事件，
  // 所以它只是加分项：收到就记下来，收不到不影响其它判断。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.accountOnline = sub === 'online';
      if (sub === 'offline') {
        log('⚠️ SnowLuma 报告 QQ 账号会话已离线（bot_status: offline）—— QQ 侧掉线或被顶号，'
          + '在重新登录之前群里不会有任何消息进来。');
      } else if (sub === 'online') {
        log('SnowLuma 报告 QQ 账号会话已上线（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 订阅不可用（SnowLuma 运行时较旧？）：${error?.message ?? error}）`);
  }

  // 表情库预热只在**首次连上 SnowLuma 之后**做。
  // 为什么不在启动时就拉：开机那一刻 SnowLuma 的 3000/3001 往往还没起来，
  // 直接同步必失败（历史日志里那条「[sticker] 同步收藏表情失败: fetch failed」
  // 与同一时刻的「token 自愈失败」是同一个时序问题）；真正连上后 WS action 才可用。
  let stickerWarmed = false;
  bot.on('open', () => {
    const connectedUrl = bot.mode === 'ws-reverse'
      ? `ws-reverse:${bot.reversePath}`
      : (bot.url ?? cfg.onebot?.wsUrl ?? cfg.snowluma?.wsUrl);
    snowlumaHealth.connected = true;
    log(`OneBot v11 已连接：${connectedUrl}`);
    // 首次连上后预热表情库（只做一次；重连不重复拉，避免每次掉线都全量同步一遍）
    if (!stickerWarmed && cfg.socialV2?.sticker?.enabled !== false) {
      stickerWarmed = true;
      syncStickerLibrary(true).catch((error) => log('[sticker] 首次预热失败（下次工具调用仍会重试）:', error?.message ?? error));
    }
    // 「已连接」只说明与 SnowLuma 的 WebSocket 通了，**不说明 QQ 侧收得到消息** ——
    // 这个区别见 startSnowlumaWatch 的说明。这里顺手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // 读取机器人昵称（用于社交模式"被提到"识别）；重连后也会刷新
    bot.getLoginInfo().then((login) => {
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        selfDisplayName = String(login.nickname).trim();
        log(`机器人昵称: ${login.nickname}`);
      }
      if (login?.user_id != null) selfUserId = String(login.user_id);
    }).catch(() => {});
    if (typeof bot.getVersionInfo === 'function') {
      bot.getVersionInfo({ timeoutMs: 5000 }).then((ver) => {
        if (ver && typeof ver === 'object') {
          snowlumaHealth.implementation = {
            app_name: String(ver.app_name || ver.nt_protocol || 'OneBot v11'),
            app_version: String(ver.app_version || ver.version || ''),
            protocol_version: String(ver.protocol_version || 'v11'),
          };
        }
      }).catch(() => {});
    }
    // 连接成功后顺手确认一下 token 是否已跟当前账号对齐；不一致就写回 config.json，
    // 让 MCP 工具（另一个进程）也能拿到正确的 token。
    void syncTokenToFile();
    // 启动/重连后若白名单私聊仍有 10 分钟内未读（例如刚巧在收尾重启瞬间收到），自动补排唤醒防漏回
    setTimeout(() => {
      if (currentMode !== 'reserved2' || socialV2.paused || readRoleState().mode === 'silent') return;
      const maxAgeMs = Math.max(1, Number(cfg.socialV2?.wake?.staleChatMinutes) || 10) * 60_000;
      const now = Date.now();
      for (const [k, st] of socialV2.conversations.entries()) {
        if (!k.startsWith('private:') || !isSessionAllowedInCurrentMode(k) || isConversationBusyV2(k, st)) continue;
        const list = Array.isArray(st.unread) ? st.unread.filter((m) => m && !m.isSelf) : [];
        if (!list.length) continue;
        const newest = list[list.length - 1];
        if (newest?.time && now - Number(newest.time) > maxAgeMs) continue;
        log(`[reserved2] 启动/重连未读兜底补醒 ${k}（${list.length} 条未读待回）`);
        scheduleWakeV2(k, 'private');
      }
    }, 2000).unref?.();
  });

  /**
   * SnowLuma 恢复连接时自愈 accessToken。
   *
   * 为什么需要：SnowLuma 的 OneBot 配置按账号分文件（config/onebot_<QQ号>.json），
   * 每个账号 token 不同。换账号登录后，config.json 里的旧 token 会 401/连不上，
   * 而 SDK 的重连会一直用**构造时**那个 token 无限重试 —— 表现为"桥接活着但收发全废"。
   * 这里在每次重连失败时重新发现当前账号的 token 并热更新，随后自愈。
   */
  /**
   * 应用自愈结果：**HTTP token 与 WS token 是两个不同的值**。
   *   - cfg.snowluma.accessToken → HTTP 调用（发语音、fetch_ptt_text、get_msg 等）与写回 config.json
   *   - bot.accessToken          → WebSocket 连接（桥接的主链路，端口 3001）
   * 只修其中一个的话，桥接仍会以 1006 反复重连（实测踩过）。
   */
  async function applyHealedTokens(r) {
    const httpToken = r.httpAccessToken || r.accessToken || r.token || '';
    const wsToken = r.accessToken || r.wsToken || r.token || '';
    const followEndpoint = cfg.onebot?.followDiscoveredEndpoint !== false;
    const curOneBot = resolveOneBotSection(cfg);
    const nextWsUrl = followEndpoint ? (r.wsUrl || curOneBot.wsUrl) : curOneBot.wsUrl;
    const nextHttpUrl = followEndpoint ? (r.httpUrl ?? r.baseUrl ?? curOneBot.httpUrl) : curOneBot.httpUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== nextWsUrl;

    cfg.onebot = {
      ...curOneBot,
      mode: followEndpoint && r.mode ? r.mode : curOneBot.mode,
      wsUrl: nextWsUrl,
      httpUrl: nextHttpUrl,
      accessToken: wsToken,
      httpAccessToken: httpToken,
      followDiscoveredEndpoint: followEndpoint,
    };
    if (cfg.snowluma && typeof cfg.snowluma === 'object') {
      cfg.snowluma.wsUrl = nextWsUrl;
      cfg.snowluma.httpUrl = nextHttpUrl;
      cfg.snowluma.accessToken = httpToken || wsToken;
    }

    if (wsChanged) log(`🔄 OneBot WS 连接已更新：${nextWsUrl}`);
    try {
      const w = persistOneBotEndpoint(path.join(ROOT, 'config.json'), {
        accessToken: wsToken,
        ...(httpToken && httpToken !== wsToken ? { httpAccessToken: httpToken } : {}),
        ...(followEndpoint ? { wsUrl: nextWsUrl, httpUrl: nextHttpUrl, mode: cfg.onebot.mode, preset: r.preset } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    if (wsChanged && bot.mode !== 'ws-reverse') {
      await bot.reconfigure(cfg.onebot).catch(() => {});
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用）。 */
  async function syncTokenToFile() {
    try {
      const cur = resolveOneBotSection(cfg);
      const r = persistOneBotToken(path.join(ROOT, 'config.json'), cur.accessToken ?? '');
      if (r.updated) log('🔄 已把当前 OneBot token 写回 config.json');
    } catch {}
  }

  let tokenHealAt = 0;
  async function healTokenIfStale(reason) {
    if (bot.mode === 'ws-reverse') return;
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 节流：close 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverOneBotConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        log(`⚠️ OneBot 自动发现未连上（${reason}）：${r.error}`);
        return;
      }
      await applyHealedTokens(r);
      log(`   自动重连完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ OneBot 自动自愈异常：${error?.message ?? error}`);
    }
  }

  bot.on('close', (info) => {
    snowlumaHealth.connected = false;
    log(`OneBot 连接断开（code=${info?.code ?? '?'}），${bot.mode === 'ws-reverse' ? '等待客户端重新连入…' : '重连中…'}`);
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    const detail = error && typeof error === 'object'
      ? [error.code, error.message, error.reason, error.type].filter(Boolean).join(' | ') || JSON.stringify(error)
      : String(error ?? '');
    log(`OneBot 错误：${detail || '(无详情)'}`);
    void healTokenIfStale(`error ${detail}`.trim().slice(0, 200));
  });

  if (bot.mode === 'ws-reverse') {
    log(`OneBot v11 反向 WebSocket 已就绪：等待机器人连入 ws://127.0.0.1:${Number(cfg.consolePort) || 3100}${bot.reversePath}`);
  }
  bot.connect().catch((error) => {
    log(`OneBot 首次连接未成功（将在后台自动重连）: ${error?.message ?? error}`);
  });
  log('桥接已启动。按 Ctrl+C 退出。');
  // 预热表情库：改到首次连上 SnowLuma 后做（见上面 bot.on('open')），
  // 这里只保留云端哈基米图库的定时同步。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    if (cfg.socialV2?.sticker?.cloudSyncEnabled === true) {
      // 仅当用户确认开启云端表情仓库时，启动 5 秒后增量同步并每 24 小时检查一次
      setTimeout(() => syncWhaleMemesSafe(), 5000);
      const whaleSyncTimer = setInterval(() => syncWhaleMemesSafe(), 24 * 3600 * 1000);
      if (typeof whaleSyncTimer?.unref === 'function') whaleSyncTimer.unref();
    }
  }
  const skipDshLoop = !isDsh && cfg.antigravityCli?.enabled === true && cfg.antigravityCli?.fallbackToDsh !== true;
  if (!skipDshLoop) {
    startDshWatch();
  }
  startSnowlumaWatch();
  startRotationWatch();
  startDiaryWatch();
  startSearchBalanceWatch();
  startAgyResetWatch();
  // ⑤ 记忆库：周归并保底 + 可选每日提炼 / 历史归档回填
  startMemoryDailyWatch();
  if (!skipDshLoop && cfg.memoryUpgrade?.autoBackfillWatch !== false) {
    void backfillMemoryFromArchives();
  }
  // 图片能力自愈：启动 2 分钟后首检 + 每小时巡检（WorkBuddy 插件重启/刷新会丢勾选）
  setTimeout(() => { void checkImageCapabilities(); }, 2 * 60 * 1000).unref?.();
  setInterval(() => {
    void checkImageCapabilities();
    try {
      if (cfg.memoryUpgrade?.assocEnabled !== false) hybridMemory.runAssociation();
    } catch {}
  }, IMAGE_CAP_CHECK_INTERVAL).unref?.();
  const consoleServer = startConsoleServer();
  consoleServer.on('upgrade', (req, socket, head) => {
    if (bot.handleUpgrade(req, socket, head)) return;
    if (genericAdapter?.handleUpgrade?.(req, socket, head)) return;
    socket.destroy();
  });

  if (skipDshLoop) {
    log('纯 Antigravity CLI 模式运行中（未开启 DSH 回退，跳过 DSH 事件流与归档轮询）');
    await new Promise(() => {});
  } else {
    await pumpMux();
  }
}

process.on('SIGINT', () => {
  log('退出中…');
  try { antigravityCli?.shutdownDaemons?.('bridge_exit'); } catch {}
  try { flushStickerStoreSave?.(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { antigravityCli?.shutdownDaemons?.('bridge_exit'); } catch {}
  try { flushStickerStoreSave?.(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { antigravityCli?.shutdownDaemons?.('bridge_exit'); } catch {}
  try { flushStickerStoreSave?.(); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

  return main();
}

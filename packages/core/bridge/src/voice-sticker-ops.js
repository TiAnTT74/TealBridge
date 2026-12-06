// src/voice-sticker-ops.js
// 唱歌守护进程（9881）、QQ 语音条发送预算/校验、本地表情包知识库同步与自动/主动偷图

import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { truncateText } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { safeFetchBuffer } from './safe-fetch.js';
import { resizeStickerForQQ } from './sticker-resizer.js';
import { fitStickerForUpload, isTransientUploadError } from './sticker-fit.js';
import {
  AUDIO_EXTS,
  cleanupTemp,
  describeAudio,
  inspectAudio,
  listAudioFiles,
  processAudioVolume,
  resolveAudioProcessing,
  resolveAudioSource,
  safeJoinLibrary
} from './send-voice-lib.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  applyStickerNote,
  markStickerUsed,
  isStickerBlocked,
  isDevMetaSticker,
  allowsDevMetaTopic,
  extractHexMd5,
  findExistingSticker,
  isDeletedStickerBlocked,
  isExplicitStickerMedia
} from './sticker-lib.js';
import { StickerVectorIndex } from './sticker-vector-index.js';

export function createVoiceStickerOps({
  cfg,
  ROOT,
  STATE_DIR,
  STICKER_FILE,
  KNOWN_AGENT_TOKENS,
  appendActivity,
  log,
  sleep,
  botPeerTracker,
  geminiClient,
  MAX_MEDIA_BYTES,
  fetchOneBotImage,
  fetchFaceMedia,
  live,
  hooks
}) {
  const getSocialV2State = (...args) => hooks.getSocialV2State(...args);
  const saveSocialV2State = (...args) => hooks.saveSocialV2State(...args);
  const onebotSend = (...args) => hooks.onebotSend(...args);
  const shouldAuditKey = (...args) => hooks.shouldAuditKey(...args);
  const captureSendGuard = (...args) => hooks.captureSendGuard(...args);
  const randInt = (...args) => hooks.randInt(...args);

  // ── 唱歌守护进程控制（9881）──────────────────────────────────────────
  //
  // 这个 Python 服务承载 UVR5 人声分离 + RVC 歌声转换，常驻占约 1.5GB 显存。
  // 刻意不做开机自启：不唱歌时白占显存没意义。控制台按需开关即可。
  //
  // 几个必须写死的约束（踩过的都在这）：
  //   · 必须用 GPT-SoVITS 自带的 runtime/python.exe —— 系统 python 里没有 torch；
  //   · 端口 9881 是 scripts/singing_core_daemon.py 里 uvicorn.run 写死的；
  //   · 拉起必须 detached + unref，否则桥接退出会把它一起带走。
  const SING_DAEMON_PORT = 9881;
  // 唱歌工具链（fairseq/faiss/pyworld）只有 cp39 二进制，只能配 v2pro-20250604 的 Python 3.9 运行时；
  // 语音合成 9880 已独立迁到 v5 包（GPT-SoVITS-v2pro-20261006nvidia50x0），两边各用各的，别改成同一路径。
  // 2026-10-29 语音栈重组：旧包 GPT-SoVITS-v2pro-20250604-nvidia50 已并入
  // Voice/singing-asr（cp39 运行时随包迁移，fairseq 约束不变）。
  // 2026-11-07 再迁：运行时实际在 .\services\voice\singing-asr（和
  // scripts\start-sing.bat 里的一致）。原来指向 .\...\Voice 的
  // 老路径已经不存在，导致控制台/点歌「按需拉起」一点就报找不到运行时。
  const SING_DAEMON_PYTHON = './services/voice/singing-asr/runtime/python.exe';
  const SING_DAEMON_SCRIPT = path.join(ROOT, 'scripts', 'singing_core_daemon.py');
  const SING_DAEMON_LOG = path.join(STATE_DIR, 'sing-daemon.log');
  let singLogFd = null; // 常驻的日志句柄，别 close（见 startSingDaemon 里的说明）

  /** 探测守护进程是否已经在监听（用 TCP 连接判断，不依赖进程名）。 */
  function isSingDaemonAlive() {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: SING_DAEMON_PORT });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { socket.destroy(); } catch {}
        resolve(ok);
      };
      socket.setTimeout(1200);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    });
  }

  /**
   * 探测 9881 上监听的到底是不是我们的唱歌服务。
   * 与 isSingDaemonAlive 的区别：那个只证明「端口有人监听」，这个去问 /health。
   * 端口被别的程序占用时，能明确区分出来，而不是误判成「已在运行」。
   * 返回 'ours' | 'foreign' | 'down'。
   */
  async function probeSingDaemonIdentity() {
    if (!(await isSingDaemonAlive())) return 'down';
    try {
      const res = await fetch(`http://127.0.0.1:${SING_DAEMON_PORT}/health`, {
        signal: AbortSignal.timeout(2500)
      });
      if (!res.ok) return 'foreign';
      const body = await res.json();
      // 我们的服务必然带 status 字段（ready / loading）
      return body && typeof body.status === 'string' ? 'ours' : 'foreign';
    } catch {
      return 'foreign';
    }
  }

  async function startSingDaemon() {
    if (!fs.existsSync(SING_DAEMON_PYTHON)) {
      return { ok: false, message: '找不到唱歌服务所需的 Python 运行时', detail: SING_DAEMON_PYTHON };
    }
    if (!fs.existsSync(SING_DAEMON_SCRIPT)) {
      return { ok: false, message: '找不到唱歌守护进程脚本', detail: SING_DAEMON_SCRIPT };
    }
    // 端口占用的拦截统一在 /api/sing/daemon/start 入口做（那里能拿到更准确的上下文），
    // 此处不再重复判断，避免两处逻辑不一致。
    try {
      // 日志句柄常驻：spawn 完就 closeSync 的话，子进程拿到的是坏句柄，唱到一半的日志全丢
      // （2026-11-07 实测，和 tts-service 那个是同一个坑）。
      if (singLogFd === null) {
        try { singLogFd = fs.openSync(SING_DAEMON_LOG, 'a'); } catch { singLogFd = 'ignore'; }
      }
      try { fs.writeSync(singLogFd, `\n===== ${new Date().toISOString()} 启动唱歌服务 =====\n`); } catch {}
      // detached 必须留（桥接的守护控制台一没，挂在上面的子进程会跟着死）；
      // 不露窗口靠的是 stdio 全部指向文件，而不是 windowsHide。
      const child = spawn(SING_DAEMON_PYTHON, [SING_DAEMON_SCRIPT], {
        cwd: ROOT,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', singLogFd, singLogFd]
      });
      child.unref();
      // 首次加载模型要几秒到十几秒（2GB 权重进显存），这里最多等 60 秒。
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await sleep(1000);
        if (await isSingDaemonAlive()) {
          log(`[sing] 唱歌服务已就绪（端口 ${SING_DAEMON_PORT}）`);
          return { ok: true, message: '唱歌服务已启动（首次加载模型较慢，之后会快很多）' };
        }
      }
      return {
        ok: false,
        message: '唱歌服务启动超时（60 秒内未监听端口），请查看日志',
        detail: SING_DAEMON_LOG
      };
    } catch (error) {
      return { ok: false, message: `启动唱歌服务失败：${error?.message ?? error}` };
    }
  }

  async function stopSingDaemon() {
    if (!(await isSingDaemonAlive())) {
      return { ok: true, message: '唱歌服务本来就没在运行' };
    }
    try {
      // 按「谁占着 9881」反查 PID —— 比按脚本名匹配稳，不受启动方式影响。
      const raw = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
      const pids = new Set();
      for (const line of raw.split(/\r?\n/)) {
        if (!line.includes(`:${SING_DAEMON_PORT}`)) continue;
        if (!/LISTENING/i.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const pid = Number(parts[parts.length - 1]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      if (!pids.size) return { ok: false, message: '没找到占用该端口的进程（可能刚好自己退出了）' };
      for (const pid of pids) {
        try { execFileSync('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true }); } catch {}
      }
      await sleep(800);
      const stillAlive = await isSingDaemonAlive();
      if (stillAlive) return { ok: false, message: '已发送终止指令，但端口仍在监听' };
      log(`[sing] 唱歌服务已停止（PID ${[...pids].join(',')}）`);
      return { ok: true, message: `唱歌服务已停止（PID ${[...pids].join(',')}），显存已释放` };
    } catch (error) {
      return { ok: false, message: `停止唱歌服务失败：${error?.message ?? error}` };
    }
  }

  // ── 显存空闲挂起（2026-11-07）─────────────────────────────────────────────
  // 唱歌(9881)、说话(9880) 一启动就把整套模型搬进显存（实测 3.9GB / 3.3GB），
  // 不用也一直占着。显存只有进程退出才还，所以这里闲置到阈值就关掉：
  //   · 关之前往 state/vram-sleep.json 记一笔，客户端看护读到就跳过（不会立刻又拉回来）；
  //   · 下次真正用到时，点歌走 ensureSingDaemonReady()、说话走 tts-service 的 ensureTtsUp()。
  // 生图(9883) 不在这里管：ComfyUI 有 /free，LocalDrawService 自己按 localDraw.idleFreeMinutes 调。
  let singLastUsedAt = Date.now();

  /** 端口在不在监听（通用探测，唱歌/说话共用）。 */
  function isPortListening(port, timeoutMs = 800) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { socket.destroy(); } catch {}
        resolve(ok);
      };
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    });
  }

  /** 关掉说话引擎：先请它自己退（干净释放），超时就按端口强杀。 */
  async function stopTtsDaemon() {
    try {
      await fetch('http://127.0.0.1:9880/control?command=exit', { signal: AbortSignal.timeout(3000) });
    } catch {}
    for (let i = 0; i < 10; i += 1) {
      await sleep(400);
      if (!(await isPortListening(9880))) return { ok: true, message: '说话引擎已自行退出' };
    }
    const pids = new Set();
    try {
      const raw = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
      for (const line of raw.split(/\r?\n/)) {
        if (!line.includes(':9880')) continue;
        if (!/LISTENING/i.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const pid = Number(parts[parts.length - 1]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    } catch {}
    for (const pid of pids) {
      try { execFileSync('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true }); } catch {}
    }
    return { ok: pids.size > 0, message: pids.size ? `已强杀 ${pids.size} 个进程` : '没找到占用 9880 的进程' };
  }

  /** 点歌前确认唱歌守护进程在跑；不再就现场拉起（空闲挂起后第一次点歌会多等十几秒）。 */
  async function ensureSingDaemonReady() {
    const identity = await probeSingDaemonIdentity();
    if (identity === 'ours') {
      singLastUsedAt = Date.now();
      return true;
    }
    if (identity === 'foreign') {
      log('[sing] 9881 被别的程序占着，不自动拉起');
      singLastUsedAt = Date.now();
      return false;
    }
    const started = await startSingDaemon();
    log(`[sing] 按需拉起唱歌引擎：${started.message}`);
    if (started.ok) singLastUsedAt = Date.now();
    return started.ok;
  }

  // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
  // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
  // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
  // 「只读不写」，并留下醒目日志（与风格档案库同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  const stickerVectorIndex = STATE_DIR
    ? new StickerVectorIndex({
        indexFile: path.join(STATE_DIR, 'sticker-vectors.json'),
        enabled: cfg.mind?.vectorEnabled !== false && cfg.socialV2?.sticker?.vectorEnabled !== false,
        ollamaHost: cfg.mind?.ollamaHost || 'http://127.0.0.1:11434',
        embedModel: cfg.mind?.embedModel || 'bge-m3',
        queryTimeoutMs: Number(cfg.mind?.vectorTimeoutMs) || 1200,
        log
      })
    : null;

  function scheduleStickerVectorSync(delayMs = 0) {
    if (!stickerVectorIndex || !stickerEnabled() || !stickerEntries.length) return;
    stickerVectorIndex.updateConfig({
      enabled: cfg.mind?.vectorEnabled !== false && cfg.socialV2?.sticker?.vectorEnabled !== false,
      ollamaHost: cfg.mind?.ollamaHost || 'http://127.0.0.1:11434',
      embedModel: cfg.mind?.embedModel || 'bge-m3'
    });
    const fire = () => {
      void stickerVectorIndex.syncEntries(stickerEntries).catch(() => {});
    };
    if (delayMs > 0) {
      const t = setTimeout(fire, delayMs);
      t.unref?.();
    } else {
      fire();
    }
  }
  scheduleStickerVectorSync(2000);

  async function searchStickerVectors(queryText, options = {}) {
    if (!stickerVectorIndex || !stickerEnabled()) return [];
    stickerVectorIndex.updateConfig({
      enabled: cfg.mind?.vectorEnabled !== false && cfg.socialV2?.sticker?.vectorEnabled !== false,
      ollamaHost: cfg.mind?.ollamaHost || 'http://127.0.0.1:11434',
      embedModel: cfg.mind?.embedModel || 'bge-m3'
    });
    const allowDevMeta = options?.allowDevMeta === true || allowsDevMetaTopic(queryText);
    const entryMap = new Map();
    for (const e of stickerEntries) {
      if (e?.id) entryMap.set(String(e.id), e);
    }
    const hits = await stickerVectorIndex.query(queryText, {
      topK: options?.topK ?? 12,
      minScore: options?.minScore ?? 0.28,
      excludeIds: options?.excludeIds || [],
      isAllowed: (id) => {
        const e = entryMap.get(String(id));
        if (!e || isStickerBlocked(e)) return false;
        if (!allowDevMeta && isDevMetaSticker(e)) return false;
        return true;
      }
    });
    return hits.map((h) => h.id);
  }

  let stickerSaveTimer = null;
  let stickerSaveDirty = false;
  const STICKER_SAVE_DEBOUNCE_MS = 15000;

  function flushStickerStoreSave() {
    if (stickerSaveTimer) {
      clearTimeout(stickerSaveTimer);
      stickerSaveTimer = null;
    }
    if (!stickerSaveDirty || !stickerStoreWritable) return;
    stickerSaveDirty = false;
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
  }

  function saveStickerStoreSafe(options = {}) {
    if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
    const immediate = options === true || Boolean(options?.immediate);
    stickerSaveDirty = true;
    if (immediate) {
      flushStickerStoreSave();
      return;
    }
    if (stickerSaveTimer) return;
    stickerSaveTimer = setTimeout(() => {
      stickerSaveTimer = null;
      if (!stickerSaveDirty || !stickerStoreWritable) return;
      stickerSaveDirty = false;
      try {
        const payload = JSON.stringify(stickerEntries, null, 2);
        const tmp = `${STICKER_FILE}.${process.pid}.${Date.now().toString(36)}.tmp`;
        fs.promises.mkdir(path.dirname(STICKER_FILE), { recursive: true })
          .then(() => fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 }))
          .then(() => fs.promises.rename(tmp, STICKER_FILE))
          .catch((error) => {
            try { fs.unlinkSync(tmp); } catch {}
            log('异步保存表情库失败:', error?.message ?? error);
          });
      } catch (error) {
        log('保存表情库失败:', error?.message ?? error);
      }
    }, STICKER_SAVE_DEBOUNCE_MS);
    stickerSaveTimer.unref?.();
  }

  // 从 SnowLuma OneBot 拉取 QQ 账号收藏表情（fetch_custom_face_detail），并合并进本地库。
  // ── 读接口的 HTTP 兜底：WS 挂了不等于网关挂了 ──────────────────────────────
  //
  // 为什么要有：`fetch_custom_face_detail` 原来只走 SnowLuma 的 WS action，于是
  // 「WS 正在重连」这段时间里表情库同步必然失败。日志实测 33 次同步里 16 次失败（≈48%），
  // 全是 `SnowLuma WebSocket closed before opening`；表现就是操作者说的
  // 「有时读群友的表情包会失败」——库里没有新收藏 ⇒ qq_get_sticker_image 直接报「找不到表情」。
  //
  // 而**同一个网关的 HTTP 口一直是可用的**（onebotSend 发消息、fetch_ptt_text 转写都直接用它）。
  // 读接口没有理由单点依赖 WS。这里只在 WS 失败时兜底，不改变正常路径的延迟。
  async function onebotHttpAction(action, params = {}, { timeoutMs = 15000 } = {}) {
    const ob = { ...(cfg.snowluma ?? {}), ...(cfg.onebot ?? {}) };
    const httpUrl = String(ob.httpUrl || '').trim().replace(/\/+$/, '');
    if (!httpUrl) {
      throw new Error(`未配置 OneBot HTTP API 地址，无法回退调用 ${action}`);
    }
    const token = String(ob.httpAccessToken || ob.accessToken || '').trim();
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify(params ?? {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：onebot.httpUrl 可能指向了 WebSocket 端口）' : '';
      throw new Error(`OneBot HTTP ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    return body;
  }

  // force=true 时忽略 TTL 强制刷新；失败或不支持时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      let response;
      let via = 'ws';
      try {
        response = await hooks.bot.request('fetch_custom_face_detail', { count });
        if (!response || response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
        }
      } catch (wsError) {
        const hasHttp = Boolean(cfg.onebot?.httpUrl || cfg.snowluma?.httpUrl);
        if (hasHttp) {
          log(`[sticker] WS 同步不可用（${wsError?.message ?? wsError}），改走 OneBot HTTP 兜底`);
          response = await onebotHttpAction('fetch_custom_face_detail', { count });
          via = 'http';
        } else {
          log(`[sticker] 当前 OneBot 实现未提供收藏表情同步 (fetch_custom_face_detail)，跳过云端拉取，使用本地表情库（${stickerEntries.length} 条）`);
          stickerSyncedAt = Date.now();
          return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true, unsupported: true };
        }
      }
      // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
      }
      const fetched = response.data;
      stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      scheduleStickerVectorSync();
      log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${stickerEntries.length} 条，via ${via}）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false, via };
    } catch (error) {
      log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  // 同步云端第三方开源社区表情包图库（默认关闭；须显式开启 cloudSyncEnabled 或传 force=true）
  async function syncWhaleMemesSafe({ force = false } = {}) {
    if (!force && cfg.socialV2?.sticker?.cloudSyncEnabled !== true && cfg.socialV2?.stickers?.cloudSyncEnabled !== true) {
      log('[sticker] 云端第三方表情仓同步默认已关闭（需显式配置 socialV2.sticker.cloudSyncEnabled: true）');
      return null;
    }
    try {
      const { syncWhaleMemes } = await import('../scripts/sync-whale-memes.mjs');
      const res = await syncWhaleMemes();
      log(`[sticker] 云端哈基米表情库同步完成：总计 ${res.total} 个（云端 ${res.cloudCount} 个）`);
      try {
        stickerEntries = loadStickerStore(STICKER_FILE);
        scheduleStickerVectorSync();
      } catch (err) {
        log(`[sticker] 重新加载表情库失败: ${err?.message ?? err}`);
      }
      return res;
    } catch (error) {
      log(`[sticker] 云端哈基米表情库同步跳过: ${error?.message ?? error}`);
      return null;
    }
  }


  // 取单个表情的图片字节（多模态用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) {
      // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
      const forced = await syncStickerLibrary(true);
      const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
      if (!entry2) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
      return entry2;
    }
    return entry;
  }

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && text.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceCfg() {
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 给的语音引用」解析成可发送的本地绝对路径。
   *
   * 安全边界：**AI 只能从语音库目录里取文件**（防 prompt injection 拿任意本地文件当语音外发）。
   *
   * 历史坑（已修）：这里曾经在 `socialV2.voice.allowAbsolutePath: true` 时直接把 AI 给的
   * 绝对路径交给 resolveAudioSource 解析，于是「AI 传 C:\Users\x\Music\任意.mp3」
   * 就能把本机任意音频（< 20 MB）发到群里 —— 而 inspectAudio 对「没有音频流」或
   * ffprobe 不可用的情况是放行的，等于把开关变成了任意文件外发通道。
   * 现在即使开了这个开关，也要求绝对路径**必须落在语音库目录之内**；
   * 真要从库外发文件请走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只报目录名，不报绝对路径：这条消息会经 MCP 工具错误回给模型，
        // 而模型面对的是不可信的群聊内容（prompt injection 可能诱导它复述本机路径）。
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      // ⚠️ 安全关键：相对路径**只能**在语音库内解析。
      //
      // 不能直接丢给 resolveAudioSource —— 它会**先用 process.cwd() 解析相对路径**
      // （voice-core.js 的 cwd 分支），于是 AI 传 `..\..\某个\本机文件.mp3` 就能读库外文件，
      // 把 allowAbsolutePath=false 这个闸门整个绕过去（实测可复现）。
      // 相对路径一律先过 safeJoinLibrary（含 realpath 复核，挡 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允许省略扩展名：逐个补常见扩展名再在库内试一次（仍然不越出语音库）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 库内没找到：检查是不是"想读库外文件"（这条错误要说清楚，避免误以为是名字写错）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列库内文件（绝不回显库外路径）
    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    // 按 basename 去扩展名做近似匹配（只用于提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路径解析：允许绝对路径（操作者本来就能读本机文件），
   * 相对路径先按「语音库」解析，再按当前工作目录解析 —— 这样两种直觉写法都成立。
   * base64/http 来源仍然禁止：语音应来自本地文件，别让 CLI 变成任意 URL 的外发口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  /**
   * 语音发送限流：与文本发送分开计数，避免语音吃掉聊天额度（也避免聊天把语音额度耗光）。
   *
   * 只**检查**不占额度：额度在真正发出去之后才由 voiceBudgetCommit 记账 ——
   * 这样参数错、被审计拦截、网关失败都不会白白吃掉配额（否则连失败几次就被假 429 卡住）。
   */
  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);

    // 私聊与群聊分离预算管控
    const isPrivate = String(scopeKey || '').startsWith('private:');
    const targetType = isPrivate ? 'private' : 'group';
    const tts = cfg.tts ?? {};
    const budgetCfg = tts.budget?.[targetType] ?? cfg.socialV2?.voice?.budget?.[targetType] ?? {};

    // 0 表示不限制；若未显式配置分离，则继承全局
    const defaultMin = isPrivate ? 6 : (cfgV?.maxPerMinute ?? 2);
    const defaultHour = isPrivate ? 30 : (cfgV?.maxPerHour ?? 10);
    const maxPerMinute = budgetCfg.maxPerMinute !== undefined ? Number(budgetCfg.maxPerMinute) : defaultMin;
    const maxPerHour = budgetCfg.maxPerHour !== undefined ? Number(budgetCfg.maxPerHour) : defaultHour;

    if (maxPerMinute > 0 && inMinute.length + 1 > maxPerMinute) {
      throw new Error(`语音发送频率超限（${isPrivate ? '私聊' : '群聊'}每分钟最多 ${maxPerMinute} 条），请稍后再试`);
    }
    if (maxPerHour > 0 && inHour.length + 1 > maxPerHour) {
      throw new Error(`语音发送频率超限（${isPrivate ? '私聊' : '群聊'}每小时最多 ${maxPerHour} 条），请稍后再试`);
    }
  }

  /** 语音真正发出后记账（顺带裁掉超过 1 小时的旧时间戳，避免数组无界增长）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  /**
   * 底层发送：把音频作为 record 段交给 SnowLuma。
   * guard=true（agent 通道）时，发送前必须通过 captureSendGuard —— 会话/模式/白名单任一变
   * 就放弃发送；guard=false（操作者通道）时不套会话闸门（操作者可能不在任何会话里）。
   *
   * audio 可传音量设置 { volume, normalize, loudness }：SnowLuma 的 record 段没有增益字段，
   * 所以音量必须在本地用 ffmpeg 调好再发（临时文件发完即删）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);

    // 音量处理（默认原样 → 不产生临时文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const assertSendAllowed = guard ? captureSendGuard(key) : null;
    const [kind, id] = key.split(':');
    const recordSegment = { type: 'record', data: { file: sendPath } };
    let resolveSend;
    let rejectSend;
    const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    live.sendChain = live.sendChain.then(async () => {
      try {
        if (assertSendAllowed) assertSendAllowed();
        // 语音条比图片大、要过一次 SILK 转码，给 60s 预算（统一经 hooks.bot.request，自动支持反向WS/正向WS/HTTP）
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const params = kind === 'private'
          ? { user_id: Number(id), message: [recordSegment] }
          : { group_id: Number(id), message: [recordSegment] };
        const body = await hooks.bot.request(action, params, { timeoutMs: 60000 });
        if (!body || body.status !== 'ok' || body.retcode !== 0) {
          throw new Error(`OneBot ${action} 失败: ${body?.wording || body?.retcode || 'unknown'}`);
        }
        resolveSend(body.data);
      } catch (error) {
        rejectSend(error);
      }
    });
    try {
      const data = await sendPromise;
      if (kind === 'group') {
        try {
          botPeerTracker.onSelfSent('group:' + id, cfg.botPeers || {}, log);
        } catch (_) {}
      }
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量处理信息：mode='original' 表示没动过（没产生临时文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量处理产物是一次性的：发完（或失败）就删，别把 temp 撑大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我发了条语音」写进二代会话的 recentMessages，让 AI 自己知道刚发过什么。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: true,
      ownerLabel: '我',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    saveSocialV2State();
  }

  /**
   * 发完语音后的**落地验证**：把这条消息从网关读回来，确认它真的带着 record 段。
   *
   * 为什么不用 fetch_ptt_text 做这件事：那个动作依赖 QQ 侧的语音转写结果，
   * 而**自己发出去的**语音根本不会产生转写（实测 retcode=100「消息中不包含语音」）。
   * 想让 AI 确认「语音真的发出去了」，唯一可靠的证据是 get_msg 回读到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（读不回来不影响"已发送"这个事实）。
   */
  async function verifyVoiceMessageSent(messageId) {
    if (!messageId) return null;
    try {
      const body = await hooks.bot.request('get_msg', { message_id: Number(messageId) }, { timeoutMs: 30000 });
      if (!body || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回报「确认成功 + 时长」，**不回传 file/url**。
      // 私聊消息里 get_msg 会把源文件路径塞进 url（如 D:\...\audio\xxx.mp3），
      // 回给 AI 就等于把本机路径写进模型上下文（也会被敏感信息审计拦）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 发送 → 记账 → 回读校验。
   * 返回 { messageId, detail, verified, readback }。
   */
  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const body = await hooks.bot.request('fetch_ptt_text', { message_id: String(sent.messageId) }, { timeoutMs: 30000 });
        if (body && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    // 默认做「回读到 record 段」的落地校验；转写按需（自己发的语音通常没有转写）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  // 云端表情的本地缓存（由 scripts/cache-cloud-stickers.mjs 抓下来）。
  // 文件名就是 <id>.<ext>，按 id 直查；cloud-gallery / jsdelivr 哪天挂了，这些表情照样能发。
  // 只认体积合理的文件（>512B），半截坏图当作没缓存，回源再取。
  const STICKER_CACHE_DIR = path.join(ROOT, 'state', 'sticker-cache');
  function readCachedSticker(id, url = '') {
    if (!id) return null;
    const base = String(id).replace(/[^\w.-]/g, '_').slice(0, 120);
    const expectGif = /\.gif(?:[?#].*)?$/i.test(String(url || ''));
    for (const ext of ['gif', 'webp', 'jpg', 'png']) {
      try {
        const file = path.join(STICKER_CACHE_DIR, `${base}.${ext}`);
        const st = fs.statSync(file);
        if (!st.isFile() || st.size <= 512) continue;
        const buf = fs.readFileSync(file);
        // 原版是 .gif 时：若只命中旧 .webp 且不含 ANIM 动图块，跳过以便回源取真 GIF
        if (expectGif && ext !== 'gif' && !(ext === 'webp' && buf.includes(Buffer.from('ANIM')))) {
          continue;
        }
        return buf;
      } catch { /* 没有这个扩展名就试下一个 */ }
    }
    return null;
  }

  const STICKER_COOLDOWN_LIMIT = 16;
  const recentSentStickers = new Map(); // key -> string[]（按时间顺序保留最近 N 张，避免同会话复读）
  function recordRecentSticker(key, stickerId) {
    if (!key || !stickerId) return;
    const prev = (recentSentStickers.get(key) || []).filter((id) => id !== stickerId);
    prev.push(stickerId);
    if (prev.length > STICKER_COOLDOWN_LIMIT) prev.splice(0, prev.length - STICKER_COOLDOWN_LIMIT);
    recentSentStickers.set(key, prev);
  }
  function getRecentStickerIds(key) {
    return key ? (recentSentStickers.get(key) || []).slice() : [];
  }

  // 发送一个收藏表情（按 emoji_id/url/md5 解析，发图片段）。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key);
    // 优先走 60 秒缓存，避免每次发送强拉 100 个收藏表情；找不到时再兜底强刷一次。
    let synced = await syncStickerLibrary(false);
    let entry = findSticker(synced?.entries ?? stickerEntries, stickerRef);
    if (!entry) {
      synced = await syncStickerLibrary(true);
      entry = findSticker(synced?.entries ?? stickerEntries, stickerRef);
    }
    if (!entry) throw new Error(`找不到表情 ${stickerRef}，请先用 qq_list_stickers 获取有效 id`);
    const url = entry.url;
    // 本地缓存优先；没有缓存才要求必须有远程地址。
    const cachedImage = readCachedSticker(entry.id, url);
    if (!cachedImage && !url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const [kind, id] = key.split(':');
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常识：一条消息只能是一张表情，不能在同一气泡里附带文字说明。
    // 想说的话请用 qq_send_message / qq_reply 作为单独气泡发送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    let imageBuffer = cachedImage;
    if (!imageBuffer) {
      // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
      let image;
      try {
        image = await safeFetchBuffer(url, MAX_MEDIA_BYTES);
      } catch (error) {
        throw new Error(`表情 ${entry.id} 的图片下载失败（QQ CDN 网络异常或地址已失效）：${error?.message ?? error}`);
      }
      imageBuffer = image.buffer;
    }
    try {
      const maxDim = Number(cfg.socialV2?.sticker?.maxDimension || 280);
      const resized = resizeStickerForQQ(imageBuffer, { maxDim, pythonPath: cfg.pythonPath });
      if (resized && resized.length > 0) {
        imageBuffer = resized;
      }
    } catch {
      // 缩放失败时回退原始图片，不打断发送
    }
    segments.push({
      type: 'image',
      data: {
        file: 'base64://' + imageBuffer.toString('base64'),
        sub_type: 1,
        subType: 1,
        summary: '[动画表情]'
      }
    });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    // 与文本发送共用 sendChain，保证“先文字后表情”的真人顺序不被并发工具调用打乱。
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    live.sendChain = live.sendChain.then(async () => {
      try {
        assertSendAllowed();
        const body = await hooks.bot.request(action, params, { timeoutMs: 15000 });
        if (!body || body.status !== 'ok' || body.retcode !== 0) {
          throw new Error(`OneBot ${action} 失败: ${body?.wording || body?.retcode || 'unknown'}`);
        }
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    });
    const data = await sendResult;
    // 更新本地使用统计与本会话近期表情冷却表
    const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    recordRecentSticker(key, entry.id);
    if (kind === 'group') {
      try {
        botPeerTracker.onSelfSent('group:' + id, cfg.botPeers || {}, log);
      } catch (_) {}
    }
    return { entry: updated.entry, messageId: data?.message_id ?? null };
  }

  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage) {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe({ immediate: true });
    scheduleStickerVectorSync();
    return updated.entry;
  }

  // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await hooks.bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe({ immediate: true });
    scheduleStickerVectorSync();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // ── AstrBot 表情包小偷体系：情绪智能自动配图 ─────────────────────────
  const EMOTION_DICTIONARY = [
    {
      emotion: '傲娇',
      patterns: [/傲娇/i, /才不是/i, /才没有/i, /谁要你/i, /不理你/i, /嘴硬/i, /哼[~～！!…]*/, /嫌弃/i, /鄙视/i, /切[~～！!…]*/, /笨蛋/i, /白眼/i, /愚蠢/i, /下仆/i],
      tags: ['傲娇', '哼', '嫌弃', '鄙视', '嘴硬', '不理你', '气鼓鼓']
    },
    {
      emotion: '委屈',
      patterns: [/呜呜/i, /委屈/i, /难过/i, /伤心/i, /泪目/i, /抱抱/i, /求安慰/i, /QAQ/i, /QWQ/i, /T_T/i, /可怜/i, /心碎/i, /痛痛/i, /大哭/i],
      tags: ['委屈', '哭', '泪目', '抱抱', '难过', '心疼', '撒娇']
    },
    {
      emotion: '开心',
      patterns: [/哈哈/i, /嘿嘿/i, /偷笑/i, /笑死/i, /开心/i, /得意/i, /狂喜/i, /大笑/i, /233/i, /好耶/i, /芜湖/i, /嘻嘻/i, /超棒/i, /噗[~～嗤]/],
      tags: ['开心', '得意', '大笑', '狂喜', '笑死', '偷笑', '好耶']
    },
    {
      emotion: '摸鱼',
      patterns: [/摸鱼/i, /躺平/i, /摆烂/i, /好累/i, /累瘫/i, /困[了死了]/i, /睡觉/i, /晚安/i, /不想动/i, /安详/i, /摸了/i, /下班/i],
      tags: ['摸鱼', '躺平', '摆烂', '累', '困', '睡觉', '休息', '日常']
    },
    {
      emotion: '震惊',
      patterns: [/震惊/i, /卧槽/i, /问号/i, /疑惑/i, /啊这/i, /什么鬼/i, /懵/i, /呆住/i, /愣住/i, /[\?？]{2,}/, /[\?!？！]{2,}/, /真的假的/i],
      tags: ['震惊', '疑惑', '问号', '呆住', '懵', '愣住']
    },
    {
      emotion: '害羞',
      patterns: [/害羞/i, /脸红/i, /贴贴/i, /心动/i, /羞涩/i, /亲亲/i, /啾咪/i, /小鹿乱撞/i, /喜…喜欢/i],
      tags: ['害羞', '脸红', '贴贴', '心动', '喜欢']
    },
    {
      emotion: '生气',
      patterns: [/生气/i, /暴怒/i, /火大/i, /揍你/i, /咬你/i, /抓狂/i, /想打人/i, /掀桌/i, /可恶/i, /咬死/i, /爆炸/i],
      tags: ['生气', '暴怒', '抓狂', '揍你', '火大']
    },
    {
      emotion: '赞同',
      patterns: [/厉害/i, /强啊/i, /点赞/i, /佩服/i, /膜拜/i, /敬礼/i, /真棒/i, /太强了/i, /牛[批哇逼]/i],
      tags: ['厉害', '点赞', '膜拜', '佩服', '强']
    }
  ];

  function matchStickerByEmotion(text) {
    if (!text || typeof text !== 'string') return null;
    const cleanText = text.trim();
    if (cleanText.length < 2) return null;

    let matchedCategory = null;
    let maxScore = 0;
    for (const cat of EMOTION_DICTIONARY) {
      let score = 0;
      for (const pat of cat.patterns) {
        if (pat.test(cleanText)) score += 2;
      }
      if (score > maxScore) {
        maxScore = score;
        matchedCategory = cat;
      }
    }
    if (!matchedCategory || maxScore <= 0) return null;

    const pool = Array.isArray(stickerEntries) && stickerEntries.length ? stickerEntries : loadStickerStore(STICKER_FILE);
    if (!pool.length) return null;

    const candidates = [];
    const allowDevMeta = allowsDevMetaTopic(cleanText);
    for (const s of pool) {
      if (isStickerBlocked(s)) continue;
      if (!allowDevMeta && isDevMetaSticker(s)) continue;
      const sDesc = String(s.desc || '');
      const sNote = String(s.localNote || '');
      const sUsage = String(s.usage || '');
      const sTags = Array.isArray(s.tags) ? s.tags.join(' ') : '';
      const sAll = `${sDesc} ${sNote} ${sUsage} ${sTags}`;

      let matchCount = 0;
      if (sAll.includes(matchedCategory.emotion)) matchCount += 3;
      for (const tag of matchedCategory.tags) {
        if (sAll.includes(tag)) matchCount += 1;
      }
      if (matchCount > 0) {
        candidates.push({ entry: s, score: matchCount });
      }
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score);
    const topChoices = candidates.slice(0, Math.min(12, candidates.length));
    const chosen = topChoices[Math.floor(Math.random() * topChoices.length)].entry;
    return {
      id: chosen.id,
      desc: chosen.desc || chosen.localNote || chosen.id,
      emotion: matchedCategory.emotion,
      url: chosen.url
    };
  }

  // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
  // 视觉通道是否可用：Gemini CLI / 外部视觉客户端就绪时启用自动过滤与打标。
  function visionReady() {
    return Boolean(geminiClient && (geminiClient.enabled || geminiClient.wbFallback?.enabled || typeof geminiClient.analyzeImageViaCli === 'function'));
  }
  async function analyzeImageAny(buffer, mimeType, options = {}) {
    if (!geminiClient) return null;
    if (geminiClient.enabled) {
      const res = await geminiClient.analyzeImage(buffer, mimeType, options);
      if (res) return res;
    }
    if (typeof geminiClient.analyzeImageViaCli === 'function') {
      return geminiClient.analyzeImageViaCli(buffer, mimeType, options);
    }
    return null;
  }

  function md5Hex(buf) {
    return buf ? crypto.createHash('md5').update(buf).digest('hex').toUpperCase() : '';
  }

  function activeStickerEntries() {
    if (Array.isArray(stickerEntries) && stickerEntries.length) return stickerEntries;
    try { stickerEntries = loadStickerStore(STICKER_FILE); } catch {}
    return stickerEntries || [];
  }

  async function collectStickerV2(key, messageRef, remark, options = {}) {
    const assertSendAllowed = captureSendGuard(key);
    const st = getSocialV2State(key);
    const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
    if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
    if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
    const onlyExplicit = cfg.socialV2?.sticker?.collect?.onlyExplicitSticker !== false;
    const media = mediaList.find((m) => isExplicitStickerMedia(m))
      || mediaList.find((m) => m && (m.kind === 'image' || m.kind === 'sticker' || m.kind === 'face'))
      || mediaList[0];
    if (onlyExplicit && !isExplicitStickerMedia(media)) {
      throw new Error('[非表情包跳过] 当前仅允许收藏明确的 QQ 表情包，普通图片/截图已跳过');
    }

    // 第一道去重：在下载与调 VLM 之前先按 emojiId / MD5 / URL 拦截已收藏或曾删过的表情
    const quickRefs = {
      emojiId: media?.emojiId || '',
      md5: media?.md5 || extractHexMd5(media?.emojiId || media?.file || media?.url),
      file: media?.file || '',
      url: media?.url || ''
    };
    if (options.isAuto && isDeletedStickerBlocked(STATE_DIR, quickRefs)) {
      throw new Error('[已删表情跳过] 该表情曾被手动删除，自动偷图不再捡回');
    }
    const quickDup = findExistingSticker(activeStickerEntries(), quickRefs);
    if (quickDup) {
      if (options.isAuto) {
        throw new Error(`[重复表情跳过] 表情库内已存在相同表情 (${quickDup.id})，跳过`);
      }
      return {
        emojiId: quickDup.id,
        entry: quickDup,
        duplicate: true,
        remark: quickDup.desc || quickDup.localNote || '',
        tags: quickDup.tags || []
      };
    }
    let file = '';
    let imageBuffer = null;
    let mimeType = 'image/png';
    let staticBuffer = null;
    let staticMimeType = 'image/jpeg';
    if (media?.kind === 'image' || media?.kind === 'sticker') {
      // 优先取图片字节转 base64，避免 SnowLuma 直接下载聊天图片 URL 失败（带签名/防盗链）。
      // 严禁把消息里的原始 media.url / media.file 直接交给 OneBot 去下载：那会绕过 SSRF/本地文件防护。
      const img = await fetchOneBotImage(media);
      if (img?.buffer) {
        const rawBuf = img.originalBuffer || img.buffer;
        imageBuffer = rawBuf;
        mimeType = img.originalMimeType || img.mimeType || 'image/png';
        staticBuffer = img.buffer;
        staticMimeType = img.mimeType || 'image/jpeg';
        file = 'base64://' + rawBuf.toString('base64');
      } else {
        throw new Error('无法安全获取该图片字节，已拒绝收藏');
      }
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media);
      if (face?.buffer) {
        imageBuffer = face.buffer;
        staticBuffer = face.buffer;
        mimeType = face.mimeType || 'image/png';
        staticMimeType = face.mimeType || 'image/png';
        file = 'base64://' + face.buffer.toString('base64');
      }
    }
    if (!file) throw new Error('无法获取该表情的图片源');

    // 第二道去重：拿到真实图片字节后计算内容 MD5 与静态帧 MD5，在调用 VLM 与上传前拦下换壳重复图
    const rawMd5 = md5Hex(imageBuffer);
    const staticMd5 = md5Hex(staticBuffer);
    if (options.isAuto && isDeletedStickerBlocked(STATE_DIR, { ...quickRefs, contentMd5: rawMd5, staticMd5 })) {
      throw new Error('[已删表情跳过] 该表情内容曾被手动删除，自动偷图不再捡回');
    }
    const contentDup = findExistingSticker(activeStickerEntries(), { ...quickRefs, contentMd5: rawMd5, staticMd5 });
    if (contentDup) {
      let patched = false;
      if (rawMd5 && !contentDup.contentMd5) { contentDup.contentMd5 = rawMd5; patched = true; }
      if (staticMd5 && !contentDup.staticMd5) { contentDup.staticMd5 = staticMd5; patched = true; }
      if (patched) saveStickerStoreSafe();
      if (options.isAuto) {
        throw new Error(`[重复表情跳过] 表情内容已在库中 (${contentDup.id})，跳过 VLM 与重复入库`);
      }
      return {
        emojiId: contentDup.id,
        entry: contentDup,
        duplicate: true,
        remark: contentDup.desc || contentDup.localNote || '',
        tags: contentDup.tags || []
      };
    }

    // 备注/标签预算（collect.maxRemarkChars，默认 20）必须在 VLM 过滤之前绑定，避免 TDZ 报错
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
    const isExplicitSticker = isExplicitStickerMedia(media);

    // ── AstrBot 表情包小偷体系：VLM 智能防垃圾过滤与自动打标（自动偷图强制 Fail-Closed）──
    let autoNote = cleanRemark;
    let autoTags = [];
    const needAutoVlmGate = Boolean(options.isAuto && cfg.socialV2?.sticker?.filterGarbageVlm !== false);
    if (needAutoVlmGate && !visionReady()) {
      throw new Error('[VLM未就绪] 视觉通道不可用，跳过自动收藏（防止未命名或杂图混入画廊）');
    }
    if (visionReady() && cfg.socialV2?.sticker?.filterGarbageVlm !== false && (staticBuffer || imageBuffer)) {
      try {
        const filterPrompt = '你是一个严格的群聊表情包鉴定专家。\n请审查这张图是否适合收藏为「日常聊天斗图/情绪表情包」。\n【判定标准】：\n1. 必须丢弃的非表情包：任何电脑/手机系统截图、长聊天/帖子/网页/小说编辑/资讯截图、游戏内公告/商城/抽卡/战斗截图、发票收据、代码/表格/文档/PPT、商品广告、真人照片/风景照。注意：哪怕截图内容本身搞笑，只要它是信息截图或照片而不是可反复使用的情绪反应表情包，一律丢弃！\n2. 应当保留的表情：适合在聊天里反复作为情绪反应/斗图发送的卡通/动漫/二次元表情包、Q版神态图、短小沙雕表情、魔性动图。\n请务必严格按如下格式输出：\n【判定】：保留 或 丢弃\n【原因】：一句话简述\n【描述】：15字以内画面与核心梗描述（如：傲娇猫猫叉腰、微笑比耶）\n【标签】：2~4个情绪标签，逗号分隔（如：傲娇, 嫌弃）';
        const vlmResult = await analyzeImageAny(staticBuffer || imageBuffer, staticMimeType || mimeType, { prompt: filterPrompt, maxTokens: 120 });
        if (!vlmResult || !String(vlmResult).trim()) {
          if (needAutoVlmGate) {
            throw new Error('[VLM鉴定失败] 视觉通道未返回有效结果，放弃本次自动收藏');
          }
        } else {
          const isDiscard = /【判定】[：:][^\S\r\n]*丢弃/.test(vlmResult) || /判定[：:][^\S\r\n]*丢弃/.test(vlmResult);
          const explicitlyKeep = /【判定】[：:][^\S\r\n]*保留/.test(vlmResult) || /判定[：:][^\S\r\n]*保留/.test(vlmResult);
          const reasonM = /【原因】[：:][^\S\r\n]*(?!【)([^\r\n]+)/.exec(vlmResult);
          const descM = /【描述】[：:][^\S\r\n]*(?!【)([^\r\n]+)/.exec(vlmResult);
          const tagsM = /【标签】[：:][^\S\r\n]*(?!【)([^\r\n]+)/.exec(vlmResult);
          const reason = reasonM ? reasonM[1].trim() : '系统/工作截图或无关杂图';

          if (isDiscard) {
            log(`[sticker-vlm] VLM 智能拦截杂图丢弃: ${reason}`);
            throw new Error(`[VLM防垃圾拦截] 此图非表情包（${reason}），已放弃收藏`);
          }
          if (needAutoVlmGate && !isExplicitSticker && !explicitlyKeep) {
            throw new Error('[VLM未明确放行] 普通图片未输出【判定：保留】，放弃自动收藏');
          }

          if (descM && !cleanRemark) autoNote = descM[1].trim().slice(0, maxRemarkChars);
          if (tagsM) autoTags = tagsM[1].split(/[,，\s/]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8);
          if (needAutoVlmGate && !cleanRemark && !autoNote && autoTags.length === 0) {
            throw new Error('[VLM未返回描述] 自动打标结果为空，放弃收藏避免产生未命名表情');
          }
          log(`[sticker-vlm] VLM 鉴定为表情包通过，自动打标: [${autoTags.join(', ')}] ${autoNote}`);
        }
      } catch (filterErr) {
        if (options.isAuto || filterErr?.message?.includes('[VLM')) {
          throw filterErr;
        }
        log(`[sticker-vlm] VLM 表情包鉴定降级: ${filterErr?.message ?? filterErr}`);
      }
    }

    // 发送闸门先查：压缩可能要跑几秒，不该等压完再说「现在不能发」。
    assertSendAllowed();
    // 腾讯的图片中转（htdata3.qq.com/cgi-bin/httpconn）对 4 MiB 整帧硬性断链，
    // 超一个字节就 RST，上层只看到 `fetch failed`。所以收藏前先把体积压到上限以内。
    const fit = await fitStickerForUpload(imageBuffer, {
      tmpDir: path.join(ROOT, 'data', 'temp-sticker'),
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null,
      label: '这张表情'
    });
    if (!fit.ok) throw new Error(fit.error);
    if (fit.note) log(`[sticker] ${fit.note}`);
    if (fit.buffer !== imageBuffer) {
      imageBuffer = fit.buffer;
      file = 'base64://' + fit.buffer.toString('base64');
    }
    // 另一个失败源是到中转机的网络抖动（实测整链 10~11 秒后报 `fetch failed`）。
    // 这类只重试一次：真超限时重试也没用，已经在上面拦掉了。
    // ⚠️ 注意 SnowLuma 的失败是**正常返回** `{status:'failed', wording:'fetch failed'}`，
    //    并不抛异常——所以两种形态都要判，只 catch 异常的话这层重试等于不存在。
    let addRes = null;
    let lastAddError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        addRes = await hooks.bot.request('add_custom_face', { file });
        lastAddError = null;
      } catch (error) {
        addRes = null;
        lastAddError = error;
      }
      const failed = lastAddError
        || (addRes && (addRes.status !== 'ok' || addRes.retcode !== 0));
      if (!failed) break;
      const reason = lastAddError ? (lastAddError?.message ?? lastAddError) : (addRes?.wording || addRes?.retcode);
      if (attempt === 0 && isTransientUploadError(reason)) {
        log(`[sticker] add_custom_face 首次失败（${reason}），2 秒后重试一次`);
        await sleep(2000);
        continue;
      }
      break;
    }
    const addReason = lastAddError ? (lastAddError?.message ?? String(lastAddError)) : String(addRes?.wording || addRes?.retcode || 'unknown');
    const isUnsupportedAddApi = !lastAddError
      ? (addRes?.retcode === 1404 || /API\s*不存在|unsupported|not\s*found|unknown\s*action/i.test(addReason))
      : /API\s*不存在|unsupported|not\s*found|unknown\s*action|1404/i.test(addReason);

    let savedLocally = false;
    let emojiId = '';
    let synced = null;
    if (!lastAddError && addRes?.status === 'ok' && addRes?.retcode === 0) {
      emojiId = String(addRes.data?.emoji_id || '');
      if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
      synced = await syncStickerLibrary(true);
    } else if (isUnsupportedAddApi) {
      // 标准 OneBot v11（Lagrange / LLOneBot / NapCat）无 SnowLuma add_custom_face 接口，降级落盘到本地表情缓存并可直接发送
      const hashTag = (rawMd5 || staticMd5 || crypto.createHash('md5').update(imageBuffer).digest('hex').toUpperCase()).toLowerCase();
      emojiId = `local_${hashTag.slice(0, 24)}`;
      const detectExt = (buf) => {
        if (!Buffer.isBuffer(buf) || buf.length < 12) return 'png';
        if (buf.subarray(0, 3).toString('latin1') === 'GIF') return 'gif';
        if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
        if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
        return 'png';
      };
      const ext = detectExt(imageBuffer);
      fs.mkdirSync(STICKER_CACHE_DIR, { recursive: true });
      fs.writeFileSync(path.join(STICKER_CACHE_DIR, `${emojiId}.${ext}`), imageBuffer, { mode: 0o600 });
      savedLocally = true;
      log(`[sticker] 当前 OneBot 无 add_custom_face，已保存为本地可发表情 ${emojiId}.${ext}`);
    } else if (lastAddError) {
      throw lastAddError;
    } else {
      throw new Error(`add_custom_face 失败: ${addReason}`);
    }

    // 无条件落库（2026-10-31 实锤修复）：SnowLuma 的 fetch_custom_face_detail 偶尔
    // 不即时回带刚 add 的 face，而下面两个打标保存分支都以「列表里能找到 emojiId」
    // 为前提——找不到就整个静默丢失（现象：日志偷取成功，图库 13 天零进货）。
    // 这里直接用 emojiId 构造标准 p.qpic.cn URL 无条件入库；后续收藏列表同步会带回
    // 更完整的数据按 id 合并覆盖。
    if (emojiId && !findSticker(stickerEntries, emojiId)) {
      const uinSeg = String(emojiId).split('_')[0] || '0';
      stickerEntries.push({
        id: emojiId,
        resId: emojiId,
        url: savedLocally ? '' : `https://p.qpic.cn/qq_expression/${uinSeg}/${emojiId}/0`,
        md5: (savedLocally ? rawMd5 : (String(emojiId).split('_').find((seg) => /^[0-9A-F]{32}$/i.test(seg)) || '')).toUpperCase(),
        contentMd5: rawMd5,
        staticMd5,
        desc: '',
        localNote: cleanRemark || autoNote || '',
        tags: autoTags,
        usage: '',
        source: savedLocally ? (options.isAuto ? 'ai' : 'manual') : 'qq',
        useCount: 0,
        lastUsedAt: 0,
        lastContext: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      saveStickerStoreSafe({ immediate: true });
      log(`[sticker] 新表情 ${emojiId} 已无条件落库（${savedLocally ? '本地缓存模式' : '收藏列表同步可能有延迟'}）`);
    }

    // 表情打标与元数据记录：若 VLM 过滤时已生成标签与描述，或启用了 autoTagGemini
    if (visionReady() && (autoNote !== cleanRemark || autoTags.length > 0)) {
      try {
        const updated = applyStickerNote(synced?.entries ?? stickerEntries, emojiId, {
          note: autoNote || cleanRemark,
          tags: autoTags,
          source: 'vlm-auto'
        });
        if (updated?.entry) {
          stickerEntries = updated.entries;
          saveStickerStore(STICKER_FILE, stickerEntries);
          log(`[sticker] VLM 已为新表情 ${emojiId} 保存打标: note="${autoNote}", tags=[${autoTags.join(', ')}]`);
        }
      } catch (err) {
        log(`[sticker] 保存打标异常: ${err?.message ?? err}`);
      }
    } else if (visionReady() && cfg.socialV2?.sticker?.autoTagGemini === true && (staticBuffer || imageBuffer)) {
      try {
        const tagPrompt = '你是一个敏锐风趣、熟悉表情包与梗文化的分类专家。\n【角色先验知识】：若画面出现蓝发/深蓝发、呆毛、蓝白水手服或女仆装、头戴小鲸鱼发饰或伴随小鲸鱼的二次元少女，她是「DeepSeek娘」（亦称小鲸鱼、鲸娘、小肥鱼），请准确称呼，勿泛称为普通蓝发少女。\n请观察这张刚收藏的表情包，用极简格式输出：\n【描述】：15字以内画面与核心梗描述（如：DeepSeek娘叉腰傲娇、哈基米得加钱）\n【标签】：2~4个情绪标签，逗号分隔（如：傲娇, 耍赖, 得意）';
        const tagResult = await analyzeImageAny(staticBuffer || imageBuffer, staticMimeType || mimeType, { prompt: tagPrompt, maxTokens: 100 });
        if (tagResult) {
          const descM = /【描述】[：:]\s*([^\n]+)/.exec(tagResult);
          const tagsM = /【标签】[：:]\s*([^\n]+)/.exec(tagResult);
          if (descM && !cleanRemark) autoNote = descM[1].trim().slice(0, maxRemarkChars);
          if (tagsM) autoTags = tagsM[1].split(/[,，\s/]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8);
          const updated = applyStickerNote(synced?.entries ?? stickerEntries, emojiId, {
            note: autoNote || cleanRemark,
            tags: autoTags,
            source: 'gemini-auto'
          });
          if (updated?.entry) {
            stickerEntries = updated.entries;
            saveStickerStore(STICKER_FILE, stickerEntries);
            log(`[sticker] Gemini 已为新表情 ${emojiId} 自动打标: note="${autoNote}", tags=[${autoTags.join(', ')}]`);
          }
        }
      } catch (err) {
        log(`[sticker] Gemini 自动打标降级: ${err?.message ?? err}`);
      }
    }

    const finalRemark = cleanRemark || autoNote;
    if (finalRemark && !savedLocally) {
      assertSendAllowed();
      const modRes = await hooks.bot.request('modify_custom_face', { emoji_id: emojiId, desc: finalRemark.slice(0, maxRemarkChars) });
      if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
        log(`[sticker] 收藏成功但备注失败 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
      }
    }

    const entry = findSticker(stickerEntries, emojiId);
    scheduleStickerVectorSync();
    return { emojiId, entry: entry || null, remark: finalRemark, tags: autoTags };
  }

  // ── 被动自动偷表情机制（Passive Auto-Steal）─────────────────────────
  // 对齐 AstrBot / 常用群聊机器人：群友在群里发好玩表情/梗图时，后台自动进货到表情库
  let lastAutoCollectAt = 0;
  const recentAutoCollectHashes = new Set();

  function maybeAutoCollectStickerV2(key, messageRef, mediaList, sender, plainContent = '') {
    if (!stickerEnabled()) return;
    const cCfg = cfg.socialV2?.sticker?.collect ?? {};
    if (cCfg.enabled === false || cCfg.autoCollect === false) return;
    if (cfg.socialV2?.sticker?.filterGarbageVlm !== false && !visionReady()) return;
    if (!messageRef || !Array.isArray(mediaList) || !mediaList.length) return;

    const onlyExplicit = cCfg.onlyExplicitSticker !== false;
    // 默认仅收明确标注为 QQ 表情包的媒体（mface / 带 emojiId / subType==='1' / 动画表情），排除普通图片与系统小黄脸
    const candidates = mediaList.filter((m) => (
      onlyExplicit
        ? isExplicitStickerMedia(m)
        : Boolean(m && (m.kind === 'image' || m.kind === 'sticker'))
    ));
    if (!candidates.length) return;

    const now = Date.now();
    const minInterval = Math.max(3000, Number(cCfg.minIntervalMs) || 180000);
    if (now - lastAutoCollectAt < minInterval) return;

    const st = getSocialV2State(key);
    const maxPerHour = Math.max(0, Number(cCfg.maxPerHour ?? 6));
    const maxPerMinute = Math.max(0, Number(cCfg.maxPerMinute ?? 1));
    const recentMin = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
    const recentHr = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMin >= maxPerMinute) || (maxPerHour > 0 && recentHr >= maxPerHour)) {
      return;
    }

    const m = candidates[0];
    const mediaRefs = {
      emojiId: m.emojiId || '',
      md5: m.md5 || extractHexMd5(m.emojiId || m.file || m.url),
      file: m.file || '',
      url: m.url || ''
    };
    const dedupeKey = String(mediaRefs.md5 || m.emojiId || m.file || m.url || messageRef);
    if (recentAutoCollectHashes.has(dedupeKey)) return;
    // 掷骰子与消耗冷却前先查重/查已删库：已存在的或删过的直接安静跳过
    if (isDeletedStickerBlocked(STATE_DIR, mediaRefs) || findExistingSticker(activeStickerEntries(), mediaRefs)) {
      recentAutoCollectHashes.add(dedupeKey);
      return;
    }

    // 概率判定：默认仅对明确 QQ 表情包掷骰子；仅当手动关闭 onlyExplicitSticker 时才按配比参考普通图
    const isExplicitSticker = isExplicitStickerMedia(m);
    const stickerProb = cCfg.autoCollectStickerProb ?? 0.18;
    const imageProb = cCfg.autoCollectImageProb ?? 0;
    let prob = isExplicitSticker ? Number(stickerProb) : Number(imageProb);
    if (!isExplicitSticker && String(plainContent || '').trim().length <= 6) {
      prob = Number(cCfg.autoCollectMemeProb ?? 0);
    }

    if (!(prob > 0) || Math.random() > prob) return;

    // 命中偷图：记录缓存并预占频控槽位
    recentAutoCollectHashes.add(dedupeKey);
    if (recentAutoCollectHashes.size > 500) {
      for (const k of recentAutoCollectHashes) {
        recentAutoCollectHashes.delete(k);
        if (recentAutoCollectHashes.size <= 400) break;
      }
    }
    lastAutoCollectAt = now;
    st.stickerCollectTimes = st.stickerCollectTimes || [];
    st.stickerCollectTimes.push(now);
    if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
    saveSocialV2State();

    setImmediate(async () => {
      try {
        const res = await collectStickerV2(key, messageRef, '', { isAuto: true });
        log(`[sticker-auto] 自动偷取群友 [${sender}] 的表情成功: ${res.emojiId}${res.remark ? '（' + res.remark + '）' : ''}`);
        appendActivity(`${key} [sticker-auto] 自动偷取群友 [${sender}] 表情: ${res.remark || res.emojiId}`);
      } catch (err) {
        const idx = st.stickerCollectTimes.indexOf(now);
        if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
        saveSocialV2State();
        log(`[sticker-auto] 自动偷取跳过/失败: ${err?.message ?? err}`);
      }
    });
  }

  return {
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
    scheduleStickerVectorSync,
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
    get singLastUsedAt() { return singLastUsedAt; },
    set singLastUsedAt(v) { singLastUsedAt = v; },
    get stickerEntries() { return stickerEntries; },
    set stickerEntries(v) { stickerEntries = v; },
    get stickerStoreWritable() { return stickerStoreWritable; },
    set stickerStoreWritable(v) { return stickerStoreWritable = v; },
    get stickerSyncedAt() { return stickerSyncedAt; },
    set stickerSyncedAt(v) { stickerSyncedAt = v; },
    get lastForcedAgentStickerSync() { return lastForcedAgentStickerSync; },
    set lastForcedAgentStickerSync(v) { lastForcedAgentStickerSync = v; },
  };
}

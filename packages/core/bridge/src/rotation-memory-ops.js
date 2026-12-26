// src/rotation-memory-ops.js
// 摘要式会话轮换、每日私密日记、短期/长期记忆提炼、每周归并、历史回填与注入总预算

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncateText } from './md-to-plain.js';
import { createCoreSlot } from './memory/core-slot.js';
import { buildDistillPrompt, parseDistillEntries } from './memory/distill-prompt.js';
import { normalizeUsage } from './model-prices.js';
import { getDiariesList, getDiaryContent, generateDailyDiary } from './mind-core.js';
import { listArchivedConversations, extractConversationFromSessionFile, extractConversationFromAgyTranscript, isMnemonInjection } from './memory-core.js';
import { isDevNoise, isNamingRestatement } from './memory/index.js';
import { buildDistillChunks, dedupeEntries, formatLocalDate, formatLocalDateTime, isNearDuplicate } from './memory/distill.js';
import { absolutizeRelativeTime } from './memory/time-abs.js';

export function createRotationMemoryOps({
  cfg,
  ROOT,
  STATE_DIR,
  SLANG_SESSION_FILE,
  MEMORY_DAILY_FILE,
  ACTIVITY_LOG,
  readJsonSafe,
  atomicWriteJson,
  appendActivity,
  log,
  hybridMemory,
  geminiClient,
  live,
  hooks
}) {
  const readWorkerRecord = (...args) => hooks.readWorkerRecord(...args);
  const writeWorkerRecord = (...args) => hooks.writeWorkerRecord(...args);
  const runWorkerPrompt = (...args) => hooks.runWorkerPrompt(...args);
  const rotateWorkerSessionIfNeeded = (...args) => hooks.rotateWorkerSessionIfNeeded(...args);
  const ensureSlangLearnerSession = (...args) => hooks.ensureSlangLearnerSession(...args);
  const invalidateSlangLearnerSession = (...args) => hooks.invalidateSlangLearnerSession(...args);
  const recordSessionUsage = (...args) => hooks.recordSessionUsage(...args);
  const retireSession = (...args) => hooks.retireSession(...args);
  const saveSocialV2State = (...args) => hooks.saveSocialV2State(...args);
  const isConversationBusyV2 = (...args) => hooks.isConversationBusyV2(...args);

  // ── 摘要式会话轮换（上下文治理） ──────────────────────────────────────────
  //
  // 背景：DSH 内核的 compaction 当前不可用——①自动压缩从不触发（触发线 = 模型窗口
  // ×0.8，v4.1-flash 窗口 96 万，永不达标）；②手动压缩能跑（adapter 补丁后实测成功）
  // 但压缩后的下一个 turn 写会话历史必炸 SessionFormatError（内核
  // dsh-session-format-v3-to-v4 的行准入校验，2026-10-21 实测，群会话因此死过一次）。
  // 所以「上下文治理」只能在桥接侧做：**不用内核压缩，直接轮换会话**。
  //
  // 原理：LLM 每次调用的 input（cacheHit+cacheMiss）≈ 当前会话上下文大小（token 账本
  // 里现成有采样）。越过阈值就：①把 socialV2 的 activeTopics/memberImpressions/
  // pendingThoughts 拼成「上次会话摘要」存盘；②复用 retireSession 归档旧会话
  // （它保留 socialV2 状态、置 bootstrapSent=false）→ 下条消息自动重建新会话；
  // ③摘要经 withRotationSummary 并进唤醒 prompt 的「长期背景」段。群友无感知，
  // 上下文归零，映射/风格档案（每次注入或独立存储）全部无损。
  const ROTATION_SUMMARY_FILE = path.join(STATE_DIR, 'session-summaries.json');
  // 纯媒体消息（[图片]/[表情]/[语音]…）不进"最后几轮原话"，否则摘要里全是占位符
  const MEDIA_ONLY_RE = /^(\[(图片|表情|动画表情|语音|视频|文件|闪照)\])+$/;
  const rotationSummaries = new Map(); // key -> { text, rotatedAt, turns, reason }
  const rotationTimeline = new Map();  // key -> [{ text, rotatedAt, turns, reason }]（④ 记忆时间线，最多 5 份）
  const rotationState = {
    timers: new Map(),      // key -> daily timer（10 点检查）
    lastDailyRun: 0,        // 去重：当天 10 点检查只跑一次
    lastInput: new Map(),   // sessionId -> 最新调用的 input tokens（监控用）
    // key -> 最近一次摘要轮换的时间。摘要会在新会话建好后被 consumeRotationSummary()
    // 删掉，不能再拿 rotationSummaries 当“上次轮换时间”；这个 Map 不随消费消失。
    lastRotatedAt: new Map()
  };

  function rotationCfg() {
    const raw = cfg.sessionRotation ?? {};
    return {
      enabled: raw.enabled !== false,
      thresholdInputTokens: Math.max(20000, Math.min(900000, Number(raw.thresholdInputTokens) || 150000)),
      dailyCheckHour: Math.max(0, Math.min(23, Number(raw.dailyCheckHour) ?? 10)),
      dailyMinInputTokens: Math.max(10000, Number(raw.dailyMinInputTokens) || 60000)
    };
  }

  // 游戏会话（game:<name>）单独一个轮换阈值。
  // 为什么：游戏会话上下文一路涨到 16 万也不换（全局阈值 25 万够不到），
  // 而每次模型请求都要重发这一整段——账单里"缓存命中"那块就是这么堆起来的。
  // 配置：config.json → games.<name>.contextRotateTokens（缺省用全局阈值）。
  function rotationThresholdFor(key) {
    const rc = rotationCfg();
    const k = String(key || '');
    // 2026-11-10：群聊和私聊分开。群聊 200k（省钱、群聊不需要那么长记忆），
    // 私聊 500k（DeepSeek-V4.1-Flash 的 contextWindow 是 1M，留出输出余量）。
    const perKind = k.startsWith('private:')
      ? Number(cfg.sessionRotation?.privateThresholdInputTokens)
      : (k.startsWith('group:') ? Number(cfg.sessionRotation?.groupThresholdInputTokens) : NaN);
    if (Number.isFinite(perKind) && perKind > 20000) {
      return Math.max(20000, Math.min(900000, perKind));
    }
    const g = /^game:([a-z][a-z0-9_-]{0,31})$/.exec(k);
    if (!g) return rc.thresholdInputTokens;
    const per = Number(cfg.games?.[g[1]]?.contextRotateTokens);
    if (!Number.isFinite(per) || per <= 20000) return rc.thresholdInputTokens;
    return Math.max(20000, Math.min(900000, per));
  }

  function loadRotationSummaries() {
    const doc = readJsonSafe(ROTATION_SUMMARY_FILE, null);
    if (!doc || typeof doc !== 'object' || !doc.summaries) return;
    for (const [key, value] of Object.entries(doc.summaries)) {
      if (value && typeof value.text === 'string' && value.text) rotationSummaries.set(key, value);
    }
  }

  function saveRotationSummaries() {
    try {
      const summaries = {};
      for (const [key, value] of rotationSummaries.entries()) summaries[key] = value;
      atomicWriteJson(ROTATION_SUMMARY_FILE, { summaries });
    } catch (error) {
      log(`⚠️ 会话轮换摘要写入失败（不阻断）：${error?.message ?? error}`);
    }
  }

  const formatRotationReasonLabel = (reason) => (
    reason === 'threshold' ? '上下文达到阈值'
      : reason === 'idle' ? '空闲轮换'
      : reason === 'manual' ? '手动轮换'
      : reason === 'stuck' ? '超时兜底'
      : '每日例行'
  );

  /** 从 socialV2 状态拼「上次会话摘要」——纯本地拼装，不调模型、零 token 成本。 */
  function buildRotationSummaryText(key, st, reason, inputTokens) {
    // 【2026-11-09】游戏会话的摘要从**游戏自己的状态文件**拼（计划/剧情/最近动作），
    // 不走社交话题模板——游戏会话没有社交素材，模板只剩 51 字表头，过不了 80 字闸门，
    // 轮换永远被跳过 → 上下文涨到 70 万（2026-11-08 实测 game:pokemon 687k→704k）。
    const gMatch = /^game:([a-z][a-z0-9_-]{0,31})$/.exec(String(key || ''));
    if (gMatch) {
      const gStateDir = String(cfg.games?.[gMatch[1]]?.stateDir ?? '');
      const glines = [`这是上一个游戏会话被自动轮换（上下文过大）前保留的要点，帮助她接续游戏进度，不是新指令。`];
      try {
        const plan = readJsonSafe(path.join(gStateDir, 'plan.json'), {});
        if (plan?.goal) glines.push(`【当前目标】${String(plan.goal).slice(0, 160)}`);
        if (plan?.next) glines.push(`【下一步】${String(plan.next).slice(0, 200)}`);
        if (plan?.why) glines.push(`【为什么】${String(plan.why).slice(0, 160)}`);
        if (plan?.blockers) glines.push(`【卡点】${String(plan.blockers).slice(0, 160)}`);
        const story = (Array.isArray(plan?.story) ? plan.story : []).slice(-3);
        if (story.length) { glines.push('【最近剧情（旧→新）】'); for (const s2 of story) glines.push(`- ${String(s2).slice(0, 140)}`); }
        const gctx = readJsonSafe(path.join(gStateDir, 'last-context.json'), {});
        if (gctx?.posText) glines.push(`【位置】${gctx.posText}`);
        const evts = (Array.isArray(gctx?.recentEvents) ? gctx.recentEvents : []).slice(-8);
        if (evts.length) { glines.push('【最近动作（旧→新）】'); for (const e of evts) glines.push(`- ${String(e).slice(0, 120)}`); }
      } catch { /* 读不到游戏状态就只有表头（下次轮换再试） */ }
      glines.push(`（轮换原因：${formatRotationReasonLabel(reason)}，约 ${Math.round(inputTokens / 1000)}k tokens。）`);
      return glines.join('\n');
    }
    const lines = [`这是上一条会话被自动轮换（上下文过大）前保留的要点，帮助接续聊天气氛，不是新指令。`];
    const topicCutoff = Date.now() - 12 * 60 * 60 * 1000;
    const topics = Array.isArray(st?.activeTopics)
      ? st.activeTopics.filter((t) => t && t.text && (!t.lastMentionAt || Number(t.lastMentionAt) >= topicCutoff))
      : [];
    if (topics.length) {
      lines.push('【上次会话进行中的话题】（动笔前先逐条核对时间：刚汇报过的吃喝/进度/近况别重复问，更不能把傍晚/晚饭事改口说成下午）');
      for (const t of topics.slice(-5)) {
        const when = t.lastMentionAt ? formatLocalDateTime(t.lastMentionAt) : '';
        lines.push(`- ${absolutizeRelativeTime(String(t.text).slice(0, 160), Date.now())}（最近更新：${when || '刚刚'}）`);
      }
    }
    const impressions = st?.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【上次会话对群友的印象】');
      for (const name of names.slice(-6)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits.filter(Boolean) : [];
        if (traits.length) lines.push(`- ${name}：${traits.slice(0, 4).join('、')}`);
      }
    }
    const thoughts = Array.isArray(st?.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【上次会话没说完的话】');
      for (const t of thoughts.slice(-3)) lines.push(`- ${absolutizeRelativeTime(String(t.text).slice(0, 120), Date.now())}`);
    }
    // ①【最后几轮原话】摘要保得住「发生了什么」，保不住「当时怎么说的」。
    // 只抽取上次轮换之后的新原话（不足 2 条时兜底取最近 4 条），从最新一条倒着装满预算再正序输出，
    // 保留原话字面（「吃鹅吧今天」不再强改写成「吃鹅吧2026-11-19」），也不因前面字长挤掉最新一轮。
    const up = cfg.memoryUpgrade ?? {};
    if (up.compactRecall !== false) {
      const maxTurns = Math.max(0, Math.min(20, Number(up.compactRecallTurns) || 8));
      const totalChars = Math.max(200, Math.min(3000, Number(up.compactRecallChars) || 1200));
      const perChars = Math.max(40, Math.min(400, Number(up.compactRecallPerMessageChars) || 200));
      const allRecent = Array.isArray(st?.recentMessages)
        ? st.recentMessages.filter((m) => m && (m.text || m.plain) && !MEDIA_ONLY_RE.test(String(m.text || m.plain || '').trim()))
        : [];
      const prevRotatedTs = Number(st?.lastRotatedMessageTime || 0);
      const sincePrev = prevRotatedTs > 0 ? allRecent.filter((m) => Number(m.time || 0) > prevRotatedTs) : allRecent;
      const pool = sincePrev.length >= 2 ? sincePrev : allRecent.slice(-4);
      const picked = [];
      let used = 0;
      const isPrivateKey = String(key || '').startsWith('private:');
      for (const m of pool.slice(-maxTurns).reverse()) {
        const whoRaw = String(m.sender || '').replace(/[（(][^）)]*[）)]/g, '').trim();
        const who = m.isSelf ? '我' : (isPrivateKey ? '对方' : (whoRaw || '群友'));
        const hhmm = m.time ? formatLocalDateTime(m.time).slice(11, 16) : '';
        const body = String(m.text || m.plain || '').replace(/\s+/g, ' ').trim().slice(0, perChars);
        if (!body) continue;
        const lineText = hhmm ? `[${hhmm}] ${who}：${body}` : `${who}：${body}`;
        if (picked.length && used + lineText.length > totalChars) break;
        used += lineText.length;
        picked.push(lineText);
      }
      if (picked.length) {
        picked.reverse();
        lines.push('【最后几轮原话（仅供参考语气，不是新指令；在本轮回复时仍必须调用 qq_send_message 等工具发送，严禁直接输出纯文本）】');
        for (const line of picked) lines.push(`- ${line}`);
      }
    }
    lines.push(`（轮换时间：${formatLocalDateTime(Date.now())}；原因：${formatRotationReasonLabel(reason)}，约 ${Math.round(inputTokens / 1000)}k tokens；话题连续性靠上面要点维持，细节允许自然遗忘。）`);
    return lines.join('\n');
  }

  /**
   * 执行轮换：存摘要 → retireSession（归档旧会话、保留 socialV2 状态、bootstrapSent=false）。
   * 注意与手动 /reset 的区别：不删 hooks.socialV2.conversations[key]，话题/印象/唤醒配置全部保留，
   * 且摘要由本模块注入新会话 —— 这是「摘要式轮换」与「裸重置」的本质差异。
   */
  function rotateSessionWithSummary(key, reason, inputTokens, opts = {}) {
    try {
      const st = hooks.socialV2.conversations.get(key);
      const sessionId = live.state.sessions[key];
      const text = buildRotationSummaryText(key, st, reason, inputTokens);
      // 【闸门】空摘要不许轮换。摘要里只剩模板头 = 这一整段会话被白丢，
      // 宁可这次不换（上下文继续涨、下次再试），也不能拿一句废话换掉几十万字。
      const minChars = Math.max(0, Number(cfg.memoryUpgrade?.minSummaryChars ?? 80));
      const bodyChars = text
        .split('\n')
        .filter((line) => line && !line.startsWith('这是上一条会话被自动轮换'))
        .join('')
        .length;
      if (bodyChars < minChars && !opts.force) {
        log(`[rotation] ${key} 摘要过短（${bodyChars} 字 < ${minChars}），本次跳过轮换，保留原会话`);
        appendActivity(`${key} [rotation] 摘要过短，已跳过轮换（${bodyChars} 字）`);
        return { ok: false, skipped: 'short', bodyChars, minChars };
      }
      const rotatedAt = Date.now();
      rotationSummaries.set(key, {
        text,
        rotatedAt,
        turns: st?.wakeConfig?.wakeCount ?? 0,
        reason,
        inputTokens
      });
      // 摘要会被消费，但“上次轮换时间”不能跟着消失；内存 Map + 持久时间线双保险。
      rotationState.lastRotatedAt.set(key, rotatedAt);
      // ④ 摘要进时间线（消费后仍可回看「更早以前」），再落盘
      pushRotationTimeline(key, rotationSummaries.get(key));
      saveRotationSummaries();
      if (!sessionId) {
        log(`[rotation] ${key} 无活跃会话映射，仅记录摘要`);
        return { ok: false, skipped: 'no-session', summaryChars: text.length };
      }
      log(`[rotation] 轮换 ${key}（${reason}，input ${Math.round(inputTokens / 1000)}k tokens）：归档 ${sessionId.slice(0, 24)}…，摘要 ${text.length} 字符`);
      appendActivity(`${key} [rotation] 会话已${reason === 'manual' ? '手动' : '自动'}轮换（${reason}，${Math.round(inputTokens / 1000)}k tokens）`);
      // ⑥ 旧账可查：把最后几轮原话连同向量写进 transcript 库（异步、失败静默）。
      // 这是「有损摘要」变「可回查索引」的关键一步：摘要做目录，原话做底档。
      void appendTranscriptChunks(key, st);
      retireSession(key);
      // 2026-11-19 修：保留最近 12 条原话给【本次消息快照】.recent（不再一刀砍成 3 条导致前两句话丢失），
      // 改用 lastRotatedMessageTime 标记已摘要水位，防止下次轮换重复拼接同一段旧对话。
      if (st) {
        const list = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        const newestTime = list.reduce((mx, m) => Math.max(mx, Number(m?.time || 0)), 0);
        st.lastRotatedMessageTime = newestTime || rotatedAt;
        st.recentMessages = list.slice(-12);
        st.activeTopics = [];
        st.pendingThoughts = [];
        saveSocialV2State();
      }
      // ⑤ 记忆库：从刚归档的会话提炼长期记忆（异步，免费通道，失败静默）
      void distillFromRotation(key, sessionId);
      // ② 摘要加厚（可通过 memoryUpgrade.enrichRotationSummary=false 关闭，直接用本地结构化摘要）
      if (cfg.memoryUpgrade?.enrichRotationSummary !== false) {
        enrichRotationSummary(key, text, reason).catch((error) => {
          log(`⚠️ [rotation] 摘要加厚失败（保留本地版）：${error?.message ?? error}`);
        });
      }
      return { ok: true, oldSessionId: sessionId, summaryChars: text.length };
    } catch (error) {
      log(`⚠️ [rotation] 轮换 ${key} 失败（不阻断，下次检查重试）：${error?.message ?? error}`);
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * Antigravity CLI 会话轮换收口：保留话题/印象/最近原话摘要进新会话，并异步触发 transcript.jsonl 长期记忆提炼。
   */
  function rotateAgyWithSummary(key, oldCid, reason = 'manual', inputTokens = 0) {
    try {
      const st = hooks.socialV2.conversations.get(key);
      const text = buildRotationSummaryText(key, st, reason, inputTokens);
      const minChars = Math.max(0, Number(cfg.memoryUpgrade?.minSummaryChars ?? 80));
      const bodyChars = text
        .split('\n')
        .filter((line) => line && !line.startsWith('这是上一条会话被自动轮换'))
        .join('')
        .length;
      const forceSummary = reason === 'manual' || reason === 'hard_limit' || reason === 'hard_limit_post_turn';
      const rotatedAt = Date.now();
      if (bodyChars >= minChars || forceSummary) {
        rotationSummaries.set(key, {
          text,
          rotatedAt,
          turns: st?.wakeConfig?.wakeCount ?? 0,
          reason,
          inputTokens
        });
        rotationState.lastRotatedAt.set(key, rotatedAt);
        pushRotationTimeline(key, rotationSummaries.get(key));
        saveRotationSummaries();
      }
      void appendTranscriptChunks(key, st);
      if (st) {
        const list = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        const newestTime = list.reduce((mx, m) => Math.max(mx, Number(m?.time || 0)), 0);
        st.lastRotatedMessageTime = newestTime || rotatedAt;
        st.recentMessages = list.slice(-12);
        st.activeTopics = [];
        st.pendingThoughts = [];
        saveSocialV2State();
      }
      if (oldCid) {
        void distillFromRotation(key, `agy:${oldCid}`);
      }
      if (cfg.memoryUpgrade?.enrichRotationSummary !== false && (bodyChars >= minChars || forceSummary)) {
        enrichRotationSummary(key, text, reason).catch((error) => {
          log(`⚠️ [rotation] CLI 摘要加厚失败（保留本地版）：${error?.message ?? error}`);
        });
      }
      log(`[rotation] CLI 轮换已收口 ${key}（${reason}，摘要 ${text.length} 字，旧ID=${String(oldCid || '').slice(0, 8)}）`);
      return { ok: true, summaryChars: text.length };
    } catch (error) {
      log(`⚠️ [rotation] CLI 轮换摘要失败（不阻断）：${error?.message ?? error}`);
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * Gemini 免费通道的带重试封装：瞬时失败（限流/安全拦截/网络抖动）会返回 null，
   * 实测一次重试即可成功。共试 attempts 次，间隔指数退避；全失败返回 null。
   * 仅用于记忆增强这类非关键路径 —— 绝不用于主链路。
   *
   * ⚠️ 必须传 timeoutMs：geminiClient 默认 8s，而 5k 中文 prompt + 思考型模型
   * 的生成时间经常 >8s —— 超时被 catch 吞成 null，重试也救不了（每次都打满 8s）。
   * 实测这是「历史回填 0 条」的真正根因（桥接外同 prompt 全成功）。
   */
  async function generateTextWithRetry(prompt, options = {}, attempts = 3) {
    const opts = { timeoutMs: 240000, ...options };
    // 首选：常驻工作会话（本地 DSH 会话，走 ds4.1f）。
    // 为什么改到这里：Gemini 免费层只有一个模型 20 次/天的额度，而这些纯文字任务
    // 调用频繁，会把额度烧光、连带拖垮真正需要多模态的视频理解。
    // 工作会话不占 Gemini 配额、也不需要代理。
    const viaWorker = await runWorkerPrompt(prompt, {
      timeoutMs: opts.timeoutMs,
      label: 'memory'
    }).catch(() => null);
    if (viaWorker && String(viaWorker).trim()) return String(viaWorker).trim();
    // 2026-11-14：Gemini/智谱视觉客户端已关闭，记忆文本只走 WorkBuddy 工作会话。
    // 不再静默回落到视觉客户端；失败就明确放弃，下一次维护再重试。
    if (cfg.gemini?.textFallbackEnabled !== true || !geminiClient?.enabled || !geminiClient?.apiKey) {
      log('⚠️ [memory] 工作会话未产出，备用文本通道未启用，本次放弃（下次维护重试）');
      return null;
    }
    log(`⚠️ [memory] 工作会话未产出，回落到备用文本通道（gemini 配置段，provider=${geminiClient.provider || 'unknown'}）`);
    for (let i = 1; i <= attempts; i++) {
      const result = await geminiClient.generateText(prompt, {
        ...opts,
        debugCallback: (kind, info) => log(`⚠️ [memory] 备用文本通道 ${kind}: ${JSON.stringify(info).slice(0, 260)}`)
      });
      if (result) return result;
      // 诊断：result 为 null/空时打印类型与缓存态，定位是入口短路、HTTP 失败还是空 candidates
      log(`⚠️ [memory] generateText 第${i}次返回 ${result === null ? 'null' : typeof result + ':' + String(result).slice(0, 60)}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
    return null;
  }

  /** ② 用 Gemini 把轮换摘要重写成 ~300 字的第一人称回忆（免费通道，失败静默）。 */
  async function enrichRotationSummary(key, localText, reason) {
    // 原来这里要求 Gemini 必须开启；现在摘要加厚走工作会话，Gemini 只是回落项，
    // 所以只要「工作会话可用 或 Gemini 可用」就应当继续，不能因为关掉 Gemini 就整段跳过。
    const workerOk = Boolean(live.dshReady);
    if (!workerOk && (!geminiClient?.enabled || !geminiClient.apiKey)) return;
    const st = hooks.socialV2.conversations.get(key);
    const prompt = [
      '你是这个 QQ 机器人「哈基米」本人。刚刚你的一段会话因为上下文太长被自动轮换了。',
      '下面是即将带进新会话的记忆要点（结构化、干巴巴）。请把它改写成一段 **200~300 字**的第一人称回忆，',
      '保持你温和真诚的语气，保留全部事实（人名、事件、梗、未尽话题），不要编造没有的事，不要说教，不要分点。',
      '文中涉及时间请严格按原话时段（例如中午的事不要写成晚上），用具体日期或小时表述；不要把当顿饭或已发生的事擅自改写成“以后还没兑现的约定”。',
      '这段文字之后会被原样塞进你的新会话开头，作为「上一段时光的记忆」。',
      '',
      `轮换原因：${reason === 'daily' ? '每日例行' : '上下文达到阈值'}`,
      '',
      '记忆要点：',
      localText,
      '',
      '直接输出回忆正文，不要任何前后缀。'
    ].join('\n');
    const result = await generateTextWithRetry(prompt, { temperature: 0.6, maxTokens: 700 });
    // generateText 返回的是纯字符串（不是 {text} 对象 —— 那是 analyzeImage 的形状）
    const rawEnriched = String(result ?? '').trim();
    if (!rawEnriched || rawEnriched.length < 60 || rawEnriched.length > 900) {
      log(`⚠️ [rotation] 摘要加厚输出异常（长度 ${rawEnriched.length}），保留本地版`);
      return;
    }
    const text = absolutizeRelativeTime(rawEnriched, Date.now());
    // ① 时间线先更新：摘要被"消费"（新会话已经建好）不代表加厚没用——时间线是每轮都注入的。
    // 原来这里先 `if (!entry) return`，而空闲轮换是唤醒前一刻做的、紧接着就建会话消费摘要，
    // 于是聊天会话的加厚 100% 赶不上：每次轮换白付一次模型调用，产出直接扔掉。
    const arr = rotationTimeline.get(key);
    let timelineUpdated = false;
    if (Array.isArray(arr)) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] && arr[i].text === localText) {
          arr[i].text = text;
          arr[i].enriched = true;
          timelineUpdated = true;
          break;
        }
      }
      if (timelineUpdated) saveRotationTimeline();
    }
    const entry = rotationSummaries.get(key);
    if (!entry) {
      // 期间又被轮换/消费了：不覆盖新状态，但时间线已经吃到加厚版了
      if (timelineUpdated) log(`[rotation] 摘要已加厚 ${text.length} 字符（${key}，新会话已开，只更新时间线）`);
      return;
    }
    entry.text = text;
    entry.enriched = true;
    rotationSummaries.set(key, entry);
    saveRotationSummaries();
    log(`[rotation] 摘要已加厚为 ${text.length} 字符（${key}）`);
  }

  /**
   * LLM 采样后的阈值监控（挂在 recordSessionUsage 上）。
   * busy 的会话推迟：截断正在响应的回合会丢当轮内容；等 turn/end 后的下一次采样
   * 仍然超阈值（上下文只增不减），那时再换。日志去重：同一次越限只警告一次。
   */
  const rotationThresholdWarned = new Set();
  /**
   * 学习会话（风格学习用，历史服务过黑话/冲浪）的上下文轮换。
   *
   * 为什么不走 rotateSessionWithSummary：那条路径要吃 socialV2 状态拼摘要、并靠
   * live.state.sessions[key] 归档 —— 学习会话既不在 socialV2 里、也不在 QQ 映射里。
   * 但学习会话本身是**无状态**的：每轮 prompt 自带窗口素材（群消息/候选词），
   * 不依赖上文；真正需要的只是「别让一条会话无限长下去」。所以直接丢弃旧会话、
   * 让下次 ensureSlangLearnerSession() 重建即可，不需要摘要。
   *
   * 实测依据：学习会话平均 ctx 370k，占全天花费 34%（单次调用 ¥0.033，
   * 是群会话的 2.4 倍），且因提取冷却 15 分钟，天然反复冷启动、整段缓存失效。
   */
  function learnerRotationCfg() {
    const raw = cfg.sessionRotation ?? {};
    return {
      enabled: rotationCfg().enabled && raw.rotateLearnerSession !== false,
      thresholdInputTokens: Math.max(20000, Math.min(900000, Number(raw.learnerThresholdInputTokens) || 60000))
    };
  }

  /** 学习会话是否正在进行中（有等待者/收集器就不能换，会丢掉在途 turn）。 */
  function learnerSessionBusy(sessionId) {
    return (hooks.learnerWaiters.get(sessionId)?.length ?? 0) > 0 || hooks.learnerCollectors.has(sessionId);
  }

  function rotateLearnerSessionIfNeeded(sessionId, input) {
    const lrc = learnerRotationCfg();
    if (!lrc.enabled) return false;
    if (sessionId !== live.slangLearnerSessionId) return false; // 只轮换当前在用的那条
    if (input < lrc.thresholdInputTokens) return false;
    if (learnerSessionBusy(sessionId)) return false; // 在途任务：等它结束，下次采样再换
    const k = 'internal:学习会话';
    if (rotationThresholdWarned.has(k)) return false;
    rotationThresholdWarned.add(k);
    log(`[rotation] ${k} 上下文 ${Math.round(input / 1000)}k ≥ 学习会话阈值 ${Math.round(lrc.thresholdInputTokens / 1000)}k，丢弃旧会话（下次按需重建）`);
    appendActivity(`${k} [rotation] 学习会话已自动重建（${Math.round(input / 1000)}k tokens）`);
    invalidateSlangLearnerSession();
    rotationState.lastInput.delete(sessionId);
    return true;
  }

  function noteSessionContext(sessionId, usage) {
    try {
      const rc = rotationCfg();
      if (!rc.enabled) return;
      // usage 字段名有两套（DeepSeek: cacheHit/cacheMiss；workbuddy: inputTokens/cacheReadTokens）。
      // 不手写字段名——走 normalizeUsage（与账本同一条归一化路径，自动兼容两套命名）。
      // 输入 = miss + hit + write（不含 output）。
      const nb = normalizeUsage(usage);
      const input = nb.cacheMiss + nb.cacheHit + nb.cacheWrite;
      if (!Number.isFinite(input) || input <= 0) return;
      rotationState.lastInput.set(sessionId, input);
      // 学习会话：独立阈值、独立轮换方式（见上文注释）。
      if (hooks.learnerSessions.has(sessionId) || sessionId === live.slangLearnerSessionId) {
        // 把当前上下文规模落盘：进程被强杀时，`slang-session.json` 里留的仍是最新值，
        // 下次启动才判断得出「这条会话已经太大、不该复用」。
        if (sessionId === live.workerSessionId) {
          try {
            const wdoc = readWorkerRecord();
            if (wdoc?.sessionId === sessionId && (Number(wdoc.lastInput) || 0) !== input) {
              writeWorkerRecord(sessionId, wdoc.preset, input);
            }
          } catch {}
        }
        if (sessionId === live.slangLearnerSessionId) {
          try {
            const doc = readJsonSafe(SLANG_SESSION_FILE, null);
            if (doc?.sessionId === sessionId && (Number(doc.lastInput) || 0) !== input) {
              atomicWriteJson(SLANG_SESSION_FILE, { sessionId, preset: doc.preset, lastInput: input });
            }
          } catch {}
        }
        if (input < (learnerRotationCfg().thresholdInputTokens)) rotationThresholdWarned.delete('internal:学习会话');
        else rotateLearnerSessionIfNeeded(sessionId, input);
        return;
      }
      const key = hooks.reverse.get(sessionId);
      if (!key) return;
      const threshold = rotationThresholdFor(key);
      if (input < threshold) {
        // 越限解除（新会话从零开始）时清警告标记，让下一次越限能再触发轮换。
        rotationThresholdWarned.delete(key);
        return;
      }
      if (isConversationBusyV2(key, hooks.socialV2.conversations.get(key))) return; // busy：推迟到回合结束
      if (rotationThresholdWarned.has(key)) return;
      rotationThresholdWarned.add(key);
      log(`[rotation] ${key} 上下文 ${Math.round(input / 1000)}k tokens ≥ 阈值 ${Math.round(threshold / 1000)}k，执行轮换`);
      rotateSessionWithSummary(key, 'threshold', input);
    } catch (error) {
      log(`⚠️ [rotation] 监控异常（不阻断）：${error?.message ?? error}`);
    }
  }

  /** 每天 dailyCheckHour 点检查：input ≥ dailyMinInputTokens 且超过 20h 未轮换的会话换掉。 */
  function dailyRotationCheck() {
    try {
      const rc = rotationCfg();
      if (!rc.enabled) return;
      const now = new Date();
      if (now.getHours() !== rc.dailyCheckHour) return;
      const dayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      if (rotationState.lastDailyRun === dayKey) return;
      rotationState.lastDailyRun = dayKey;
      const keys = new Set(Object.keys(live.state.sessions));
      let rotated = 0;
      for (const key of keys) {
        const sessionId = live.state.sessions[key];
        if (!sessionId) continue;
        const input = rotationState.lastInput.get(sessionId) ?? 0;
        // 2026-11-15：rotationSummaries 会在新会话建好后被 consumeRotationSummary() 删掉，
        // 不能再拿它当“上次轮换时间”（10:03/10:11 八分钟双转就是这么来的）。
        // 内存 Map 优先，重启后用持久化的 rotationTimeline 兜底。
        const lastRotated =
          rotationState.lastRotatedAt.get(key)
          ?? rotationTimeline.get(key)?.at(-1)?.rotatedAt
          ?? rotationSummaries.get(key)?.rotatedAt
          ?? 0;
        if (now.getTime() - lastRotated < 20 * 3600 * 1000) continue;
        if (input >= rc.dailyMinInputTokens) {
          rotateSessionWithSummary(key, 'daily', input);
          rotated++;
        }
      }
      if (rotated) log(`[rotation] 每日检查完成：轮换 ${rotated} 个会话`);
    } catch (error) {
      log(`⚠️ [rotation] 每日检查异常（不阻断）：${error?.message ?? error}`);
    }
  }

  function startRotationWatch() {
    loadRotationSummaries();
    loadRotationTimeline();
    // 每小时 tick 一次，dailyRotationCheck 内部自己比对小时与当天去重。
    setInterval(dailyRotationCheck, 3600 * 1000).unref?.();
    setTimeout(dailyRotationCheck, 30 * 1000).unref?.(); // 启动后半分钟跑一次（跨重启的当天去重靠 lastDailyRun）
    // 阈值兜底 tick（60s）：busy 期间错过采样瞬间触发、turn/end 补查又还没跑的会话，
    // 由这里兜住——凡 lastInput ≥ 阈值且当前不 busy，立即轮换。幂等：轮换后 lastInput
    // 由新会话的低采样自然覆盖，warned 标记也会在新会话低采样时清除。
    setInterval(() => {
      try {
        if (!rotationCfg().enabled) return;
        for (const [sessionId, input] of rotationState.lastInput) {
          // 2026-11-10 修：key 原来声明在下面、却在上面就被用了，tick 每分钟必抛
          // `Cannot access 'key' before initialization`，整段兜底轮换从未生效。
          const key = hooks.reverse.get(sessionId);
          // 学习会话走自己的阈值与重建方式（它不在 reverse/live.state.sessions 里）。
          if (live.workerSessionId && sessionId === live.workerSessionId) {
            if (rotateWorkerSessionIfNeeded(sessionId, input)) break;
            continue;
          }
          if (hooks.learnerSessions.has(sessionId) || sessionId === live.slangLearnerSessionId) {
            if (rotateLearnerSessionIfNeeded(sessionId, input)) break;
            continue;
          }
          if (!key) continue;
          if (input < rotationThresholdFor(key)) continue;
          if (input < rotationThresholdFor(key)) continue;
          if (isConversationBusyV2(key, hooks.socialV2.conversations.get(key))) continue;
          if (live.state.sessions[key] !== sessionId) continue; // 已被轮换/重建，等新采样
          log(`[rotation] 兜底 tick：${key} 上下文 ${Math.round(input / 1000)}k ≥ 阈值，执行轮换`);
          rotateSessionWithSummary(key, 'threshold', input);
          break; // 一轮 tick 只换一个，避免连锁
        }
      } catch (error) {
        log(`⚠️ [rotation] 兜底 tick 异常：${error?.message ?? error}`);
      }
    }, 60 * 1000).unref?.();
  }

  // ── 私密日记自动生成（每天凌晨 2 点，总结当天） ──────────────────────────
  // 过去的日记是 ensureTodayDiaryExists 每天复制的硬编码故事（「主人吃捞面」），
  // 用户看穿「一直没更新」的根源。现在凌晨 2 点自动调 generateDailyDiary：
  // Gemini 按当天真实活动日志 + 心事写正式日记；失败回退到如实汇总的模板。
  const diaryState = { lastRunDay: '' };
  function dailyDiaryCheck() {
    try {
      const now = new Date();
      if (now.getHours() !== 2) return; // 凌晨 2 点档
      const dayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      if (diaryState.lastRunDay === dayKey) return;
      diaryState.lastRunDay = dayKey;
      void (async () => {
        try {
          const res = await generateDailyDiary({
            geminiClient,
            activityLogPath: ACTIVITY_LOG,
            ownerQQ: cfg.ownerQQ,
            // 只喂群聊部分的活动日志。
            // 原因：日记会被 yesterdayDiaryBlock 注入到「私聊」提示词里（群聊已禁用），
            // 而日记本身是全局文件。若写的时候混进私聊原话，等于把私聊内容存进了一个
            // 仍可能被带到别的上下文里的载体。宁可日记少写几句私聊细节，也不留这个口子。
            includePrivateLog: false,
            // 工作会话优先：Gemini 关着也能写出真日记，不再退化成「等 Gemini 有空再补」的模板
            generateText: (prompt) => runWorkerPrompt(prompt, { timeoutMs: 120000, label: 'diary' })
          });
          if (res?.ok) log(`[diary] 今日私密日记已生成（${res.by}，${res.date}）`);
          else log(`[diary] 日记生成未成功：${res?.error ?? '未知原因'}`);
          // 日记环节顺带提取的「主人的事实」：并入 owner 私聊的 ownerFacts（去重，永不过期）。
          if (res?.ok && Array.isArray(res.ownerFacts) && res.ownerFacts.length && cfg.ownerQQ) {
            const ownerKey = `private:${cfg.ownerQQ}`;
            const st = hooks.socialV2.conversations.get(ownerKey);
            if (st) {
              if (!Array.isArray(st.ownerFacts)) st.ownerFacts = [];
              let added = 0;
              const freshFacts = [];
              for (const fact of res.ownerFacts) {
                const raw = (fact && typeof fact === 'object') ? (fact.text ?? fact.fact ?? fact.content ?? '') : fact;
                const text = truncateText(String(raw ?? '').trim(), 200);
                if (!text || text === '[object Object]') continue;
                if (st.ownerFacts.some((t) => t && String(t.text || '') === text)) continue;
                st.ownerFacts.push({ text, createdAt: Date.now(), updatedAt: Date.now() });
                freshFacts.push(text);
                added++;
              }
              if (st.ownerFacts.length > 50) st.ownerFacts.splice(0, st.ownerFacts.length - 50);
              // 新提炼的稳定事实先当"核心槽候选"，等人点采纳——不让它自己偷偷常驻
              if (freshFacts.length) {
                try {
                  live.coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
                  const queued = live.coreSlot.addCandidates(freshFacts);
                  if (queued) log(`[core] ${queued} 条主人事实进入核心记忆候选，等确认`);
                } catch (error) { log(`[core] 候选写入失败：${error?.message ?? error}`); }
              }
              if (added) {
                saveSocialV2State();
                log(`[diary] 从当天私聊提取主人事实 ${added} 条（现共 ${st.ownerFacts.length} 条）`);
              }
            }
          }
          // 日记摘要沉淀（<=220字纯摘要 + 正确挂载到 recordDate），避免把完整 Markdown 当成金句压检索。
          // 独立于 res.ownerFacts 是否非空，否则没有新主人事实的日子整篇日记都会漏存进记忆库。
          if (res?.ok && res?.content && cfg.ownerQQ) {
            const ownerKey = `private:${cfg.ownerQQ}`;
            try {
              const recDate = res.recordDate || res.date;
              const recTs = new Date(`${recDate}T22:00:00`).getTime() || Date.now();
              const dayText = String(res.content)
                .replace(/^#.*$/gm, '')
                .replace(/###\s*[^\n]+/g, '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 220);
              if (dayText) {
                const written = await hybridMemory.addMemories([{
                  key: ownerKey, kind: 'gist', text: `（${recDate} 深夜日记摘要）${dayText}`,
                  source: 'diary', importance: 2, privateOnly: 1, createdAt: recTs
                }]);
                if (written) log(`[diary] 当天日记摘要已沉淀为长期记忆（1 条，归属 ${recDate}）`);
              }
            } catch (error) { log(`[diary] 日记沉淀失败：${error?.message ?? error}`); }
          }
        } catch (error) {
          log(`⚠️ [diary] 日记自动生成失败（明晚 2 点重试）：${error?.message ?? error}`);
        }
      })();
    } catch (error) {
      log(`⚠️ [diary] 日记定时检查异常：${error?.message ?? error}`);
    }
  }

  function startDiaryWatch() {
    setInterval(dailyDiaryCheck, 30 * 60 * 1000).unref?.();  // 每半小时看一眼是否到凌晨 2 点档
    setTimeout(dailyDiaryCheck, 60 * 1000).unref?.();       // 启动 1 分钟后先试一次（桥接若在凌晨档启动也能补上）
  }

  /**
   * ① 记忆增强：昨日日记注入唤醒 prompt（只读，绝不写日记文件）。
   *
   * 日记每天凌晨 2 点由 Gemini 按当天真实活动写成（generateDailyDiary），是目前
   * 最有「她自己味道」的长期记忆，但一直在文件里睡大觉。现在每次唤醒带一份，
   * 让她「每天醒来记得昨天」。当天日记要等凌晨才生成，所以注入的是昨天的。
   * 读取失败/文件不存在时静默跳过——记忆是增强，不是主链路依赖。
   *
   * @param {string} forKey 观察者会话。**群聊语境下不注入日记。**
   *   原因：日记是「她自己的私密记录」，写的时候会看到私聊的活动日志，
   *   内容里可能带私聊原话。它可以进私聊（那是她和主人的私密空间），
   *   但绝不能进群聊 —— 这是「私人完全不允许流入群聊」的一部分。
   */
  function yesterdayDiaryBlock(forKey = '') {
    try {
      const isPrivate = !forKey || String(forKey).startsWith('private:');
      const list = typeof getDiariesList === 'function' ? getDiariesList() : [];
      let text = '';
      let targetDate = '';
      for (const d of list) {
        const content = getDiaryContent(d);
        if (content && !content.includes('这一天的日记还没写') && content.length > 100) {
          text = content;
          targetDate = d;
          break;
        }
      }
      if (!text) return '';
      // 日记是凌晨 2 点写的，记的是刚过去的这一天；标签里写清「记录哪一天」，
      // 避免模型把 11-14 凌晨写的日记当成 11-14 白天发生的事。
      let recordDate = targetDate;
      try {
        const rd = new Date(`${targetDate}T12:00:00`);
        rd.setDate(rd.getDate() - 1);
        recordDate = `${rd.getFullYear()}-${String(rd.getMonth() + 1).padStart(2, '0')}-${String(rd.getDate()).padStart(2, '0')}`;
      } catch {}

      // 历史日记兼容防护：彻底剥离残留的 ===OWNER_FACTS=== 段，避免原始 JSON 漏进聊天上下文并误伤开发会话检测
      const cleanRaw = text.replace(/\s*===OWNER_FACTS===[\s\S]*$/m, '').trim();
      if (!cleanRaw) return '';

      if (isPrivate) {
        // 私聊：注入完整日记（含私密碎碎念、对主人的小心思、群观察）
        const body = cleanRaw.slice(0, 1500);
        return `【最近一篇深夜日记（${targetDate} 凌晨写，记录 ${recordDate} 这一天；她自己写的真实生活记录）】\n${body}${cleanRaw.length > 1500 ? '…' : ''}\n\n`;
      } else {
        // 群聊：安全隔离，只提取公开的「群里的小观察」，绝不带私聊原话，同时赋予群聊连贯的跨天往事记忆！
        const match = /###\s*💬\s*群里的小观察([\s\S]*?)(?=###|$)/i.exec(cleanRaw);
        if (match && match[1].trim()) {
          const groupObservation = match[1].trim().slice(0, 500);
          return `【昨天群里的小观察（${targetDate} 凌晨写，记录 ${recordDate}）】\n${groupObservation}\n（注：这是昨天群聊大家聊过的热闹或梗，相关时可自然带出，不刻意生搬硬套）\n\n`;
        }
        return '';
      }
    } catch (error) {
      return '';
    }
  }

  /**
   * ④ 记忆时间线：保留最近 N 份轮换摘要（旧的先归档进时间线，再消费掉最新一份），
   * 让「换本子」不是断崖 —— 她能看到「最近几次换本子之前都在发生什么」。
   */
  const ROTATION_TIMELINE_MAX = 5;
  function pushRotationTimeline(key, entry) {
    try {
      const arr = rotationTimeline.get(key) ?? [];
      const last = arr[arr.length - 1];
      if (last && isNearDuplicate(last.text, entry.text, { threshold: 0.72 })) {
        last.text = entry.text;
        last.rotatedAt = entry.rotatedAt;
        last.turns = entry.turns;
        last.reason = entry.reason;
      } else {
        arr.push({ text: entry.text, rotatedAt: entry.rotatedAt, turns: entry.turns, reason: entry.reason });
      }
      while (arr.length > ROTATION_TIMELINE_MAX) arr.shift();
      rotationTimeline.set(key, arr);
      saveRotationTimeline();
    } catch (error) {
      log(`⚠️ 记忆时间线写入失败（不阻断）：${error?.message ?? error}`);
    }
  }
  function rotationTimelineBlock(key, { skipNewest = false } = {}) {
    const arr = rotationTimeline.get(key) ?? [];
    if (!arr.length) return '';
    // 若外层已附带当前刚出炉的【上次会话摘要】，时间线仅展示更早的几条，避免首轮双份重复占用预算
    const pool = skipNewest ? arr.slice(0, -1) : arr;
    if (!pool.length) return '';
    const baseChars = Math.max(80, Math.min(600, Number(cfg.memoryUpgrade?.timelineEntryChars) || 280));
    const items = pool.slice(-3).reverse().map((e, idx) => {
      const stamp = e.rotatedAt ? formatLocalDateTime(e.rotatedAt) : '';
      const cleaned = String(e.text || '')
        .replace(/^这是上一条会话被自动轮换[^\n]*\n?/, '')
        .replace(/\s+/g, ' ')
        .trim();
      const limit = idx === 0 ? Math.max(baseChars, 550) : baseChars;
      return `- [${stamp ? `归档于 ${stamp}` : '更早归档'}] ${cleaned.slice(0, limit)}`;
    });
    return `【更早的记忆时间线（历次会话摘要，按新到旧）】\n${items.join('\n')}\n\n`;
  }
  const ROTATION_TIMELINE_FILE = path.join(STATE_DIR, 'rotation-timeline.json');
  function saveRotationTimeline() {
    try {
      const obj = {};
      for (const [k, arr] of rotationTimeline.entries()) obj[k] = arr;
      atomicWriteJson(ROTATION_TIMELINE_FILE, { timelines: obj });
    } catch (error) {
      log(`⚠️ 记忆时间线落盘失败（不阻断）：${error?.message ?? error}`);
    }
  }
  function loadRotationTimeline() {
    try {
      const doc = readJsonSafe(ROTATION_TIMELINE_FILE, null);
      if (!doc || typeof doc !== 'object' || !doc.timelines) return;
      for (const [k, arr] of Object.entries(doc.timelines)) {
        if (Array.isArray(arr) && arr.length) rotationTimeline.set(k, arr);
      }
    } catch (error) {
      log(`⚠️ 记忆时间线读取失败（不阻断）：${error?.message ?? error}`);
    }
  }

  /**
   * ⑤ 长期记忆库：SQLite FTS（node:sqlite 零依赖），存「有她自己味道」的记忆条目。
   *
   * 写入三路：轮换时摘要时间线之外再提炼几条事实性记忆；每日凌晨随日记流程提炼；
   * 一次性回填归档会话（让她「找回过去」）。检索按当前会话 + 全局，注入唤醒 prompt。
   * 免费通道（Gemini）提炼，失败静默 —— 与日记同一依赖级别。
   */
  // 记忆单一种源：直接复用 HybridMemory 底层 SQLite 实例，避免双重打开数据库句柄与资源浪费
  const memoryStore = hybridMemory.sqliteStore;
  const DSH_SESSIONS_DIR = path.join(
    process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    'sessions',
    '--F-Ai~0020Work-DeepSeek~0020Harness--'
  );

  /** 从对话文本提炼记忆条目（Gemini 免费通道；不抛错）。 */
  /**
   * 这段对话像不像「主人在电脑前干活」，而不是哈基米在 QQ 里跟人聊天（2026-11-06）。
   *
   * 为什么需要：历史回填会把 DSH 里的**所有**会话都提炼成"她的经历"，包括主人和别的
   * AI 一起改代码、重启服务、修配置的过程。它不是亲历者，却被写成
   * 「今天陪主人折腾了一整天电脑」这种第一人称记忆，实测积了 103 条。
   * 这些条目在语义上和"聊到某件事"高度相似，检索时最容易把真正的回忆挤掉。
   *
   * 判据刻意保守（宁可漏判，不能误删真聊天）：技术标记**过半**才算开发会话。
   * 主人自己就是程序员，群里聊技术很正常，所以不能见到一个 `node` 就判死。
   */
  function looksLikeDevSession(messages) {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length < 4) return false;
    // 先剥离宿主注入的运行时快照与日记分隔符 ===OWNER_FACTS===，只检测真实对话部分，避免 QQ 聊天误判成开发会话
    const TECH = /[A-Za-z]:\\[^\s]*|\/(src|data|state|client|scripts|ops)\/|\.(mjs|cjs|js|py|ps1|bat|json|ya?ml)\b|\bfunction\s|\bconst\s|\bimport\s|\bexport\s|=>|\s===\s|\bnode\s|\bnpm\s|\bpnpm\s|\bgit\s(commit|push|status|diff)|\bpowershell\b|\bpwsh\b|Error:|Traceback|报错|堆栈|命令行|终端|端口占用|重启成功|语法检查/i;
    let hits = 0;
    let checked = 0;
    for (const m of list) {
      const raw = String(m?.text ?? '');
      if (/^\s*Current runtime context\.\s+This snapshot supersedes/i.test(raw)) continue;
      // 带【引导唤醒】/【本次消息快照】的 QQ 包装消息，只抽快照后的正文或剥掉日记 ===OWNER_FACTS=== 再判
      const cleaned = raw.replace(/\s*===OWNER_FACTS===[\s\S]*$/m, '');
      checked += 1;
      if (TECH.test(cleaned)) hits += 1;
    }
    return checked >= 4 && hits / checked >= 0.5;
  }

  /**
   * 单段提炼：一段（≤40 条 / 5000 字）对话 → 0~6 条记忆。
   * 2026-11-10 从 distillMemories 拆出，供分段滑窗逐段调用。
   */
  async function distillChunk(key, chunk, source) {
    // prompt 控制在 ~6k 字符：实测接近 12k 字符时免费通道 3 连拒（大会话 5 个全 NULL），
    // 5k 以内成功率 100%。分段由 buildDistillChunks 保证，这里只做最后一道兜底。
    const lastTime = chunk[chunk.length - 1]?.time;
    const today = Number.isFinite(lastTime) && lastTime > 0 ? formatLocalDate(lastTime) : '';
    // 2026-11-11：原子事实版提炼（可在 config.memoryUpgrade.atomicFacts 回退）。
    const variant = cfg.memoryUpgrade?.atomicFacts === false ? 'baseline' : 'atomic';
    const prompt = buildDistillPrompt(chunk, { userLabel: '群友/主人', variant, today });
    const result = await generateTextWithRetry(prompt, { temperature: 0.5, maxTokens: 900 });
    // generateText 返回纯字符串（同上，不是 {text} 对象）
    const text = String(result ?? '');
    const m = text.match(/\[[\s\S]*\]/);
    if (!m) {
      // 模型有时不按 JSON 输出，而是用英文/中文说“没有值得记的事实”。
      // 这不是硬失败，按空产出 [] 处理；只有空输出/超时/无法判断才返回 null。
      if (/no substantive|no memorable|no facts|nothing (?:worth|to) remember|nothing (?:substantive|durable|memorable)|no durable|no new (?:facts|information)|没有值得记|没有可记|无实质|没有新的事实|无长期记忆/i.test(text)) {
        log(`[memory] 模型明确说无内容（无 JSON），按空产出处理（${source}）`);
        return [];
      }
      log(`⚠️ [memory] 提炼输出无 JSON（${source}，输出 ${text.length} 字符）`);
      return null;
    }
    const entries = parseDistillEntries(text, {
      key,
      source,
      createdAt: lastTime || Date.now(),
      ownerQQ: cfg.ownerQQ,
      ownerAliases: Array.isArray(cfg.ownerAliases) ? cfg.ownerAliases : [],
      variant,
      chunk,
      // 群聊一次性闲聊多，单段最多 4 条；私聊保留 8 条，别把群聊噪音塞满工作会话。
      maxEntries: String(key).startsWith('group:') ? 4 : 8,
    });
    if (!entries) { log(`⚠️ [memory] 提炼 JSON 解析失败（${source}）`); return null; }
    return entries;
  }

  async function distillMemories(key, messages, source) {
    // 同上：改为「工作会话可用 或 Gemini 可用」。否则关掉 Gemini 后记忆提炼会全部静默跳过。
    const workerOk = Boolean(live.dshReady);
    if (!workerOk && (!geminiClient?.enabled || !geminiClient.apiKey)) return [];
    if (!Array.isArray(messages) || messages.length < 4) return [];
    // Mnemon 快照与 DSH Runtime Context 快照都是宿主注入的，不是聊天内容；提炼前统一剔除。
    const cleanMessages = messages.filter((m) => m && !isMnemonInjection(m.text) && !/^\s*Current runtime context\.\s+This snapshot supersedes/i.test(String(m.text || '')));
    if (cleanMessages.length !== messages.length) {
      log(`[memory] 过滤 ${messages.length - cleanMessages.length} 条宿主注入（${source}，${key}）`);
    }
    if (cleanMessages.length < 4) return [];
    // 开发会话不提炼（仅限历史回填或非 QQ 会话；实聊 private:/group: 在 rotation 时禁止整段误杀，交由读写侧 isDevNoise 逐条过滤）。
    const isRealChatKey = String(key || '').startsWith('private:') || String(key || '').startsWith('group:');
    if (!(source === 'rotation' && isRealChatKey) && looksLikeDevSession(cleanMessages)) {
      log(`[memory] 跳过疑似开发会话（${source}，${cleanMessages.length} 条，技术内容过半）`);
      return [];
    }
    // 2026-11-10：原来只提炼最后 40 条 / 5000 字，长会话大半内容永远进不了长期记忆。
    // 现在按消息边界分段、逐段提炼，段与段之间再做一次近重复合并。
    const { chunks, totalChunks, skippedChunks, skippedMessages } = buildDistillChunks(cleanMessages);
    if (!chunks.length) return [];
    if (totalChunks > 1) {
      log(`[memory] 提炼分段：${source} ${key} ${cleanMessages.length} 条 → ${chunks.length} 段${skippedChunks ? `（较早 ${skippedChunks} 段 / ${skippedMessages} 条超出单次上限，未提炼）` : ''}`);
    }
    const all = [];
    let hardFailures = 0;
    for (let i = 0; i < chunks.length; i++) {
      try {
        const entries = await distillChunk(key, chunks[i], source);
        if (entries === null) {
          hardFailures += 1;
          continue;
        }
        if (!entries.length && chunks.length > 1) log(`[memory] 提炼第 ${i + 1}/${chunks.length} 段为空（${source}，${key}）`);
        all.push(...entries);
      } catch (error) {
        // 单段硬失败不能当成“模型说没内容”：计入 hardFailures，整段会话返回 null，
        // 让轮换重试 / 回填下次再试，而不是直接标记 done。
        hardFailures += 1;
        log(`⚠️ [memory] 提炼第 ${i + 1}/${chunks.length} 段失败（${source}，${key}）：${error?.message ?? error}`);
      }
    }
    if (hardFailures > 0) {
      log(`⚠️ [memory] 提炼有 ${hardFailures}/${chunks.length} 段硬失败（超时/无输出），整段返回 null 等待重试（${source}，${key}）`);
      return null;
    }
    const deduped = dedupeEntries(all);
    if (deduped.length !== all.length) log(`[memory] 提炼跨段去重：${all.length} → ${deduped.length} 条（${source}，${key}）`);
    // 单次轮换最多写 12 条：优先保留重要度 >= 4 的核心事实（至多 6 条），其余名额留给最新发生的对话（而不是从旧到新截断把结尾段丢掉）。
    if (deduped.length <= 12) return deduped;
    const pickedIdx = new Set();
    const highImp = [];
    for (let i = 0; i < deduped.length; i++) {
      if ((Number(deduped[i]?.importance) || 1) >= 4) highImp.push(i);
    }
    for (const idx of highImp.slice(-6)) pickedIdx.add(idx);
    for (let i = deduped.length - 1; i >= 0 && pickedIdx.size < 12; i--) pickedIdx.add(i);
    return [...pickedIdx].sort((a, b) => a - b).map((i) => deduped[i]);
  }

  /** 轮换时提炼：拿刚归档会话的完整历史（从 DSH 会话文件解出），写入记忆库。 */
  // 提炼串行队列（2026-11-08 改）：原来是 `if (rotatingNow) return` —— 一个提炼在跑时，
  // 另一个会话轮换的提炼直接丢掉，连日志都没有（私聊和群聊同一分钟轮换就会丢一段）。
  // 现在排队，一个跑完接着跑下一个。
  const distillQueue = [];
  let distilling = false;
  // ── 旧账可查（transcript 向量库）──────────────────────────────────────────
  // 轮换会丢掉整段原文，只留摘要。这里把最后几轮原话切成小块、连同 bge-m3 向量
  // 追加进 data/transcript.jsonl；平时不参与召回，只有用户明确"翻旧账"时才查。
  // 复用现成的向量检索（searchFacts 接受任意文件路径），不新增通道实现。
  const TRANSCRIPT_FILE = path.join(ROOT, 'data', 'transcript.jsonl');
  const TRANSCRIPT_RECALL_RE = /上次|之前|以前|那天|那次|还记得|记不记得|说过|答应|那个|当时|翻旧账/;

  async function appendTranscriptChunks(key, st) {
    if (cfg.memoryUpgrade?.transcriptIndex === false) return;
    try {
      const recent = Array.isArray(st?.recentMessages)
        ? st.recentMessages.filter((m) => m && (m.text || m.plain)
          && !isMnemonInjection(m.text || m.plain)
          && !MEDIA_ONLY_RE.test(String(m.text || m.plain || '').trim()))
        : [];
      if (recent.length < 4) return;
      const chunks = [];
      let buf = [];
      let chars = 0;
      const isPrivateKey = String(key || '').startsWith('private:');
      for (const m of recent.slice(-20)) {
        const whoRaw = String(m.sender || '').replace(/[（(][^）)]*[）)]/g, '').trim();
        const who = m.isSelf ? '我' : (isPrivateKey ? '对方' : (whoRaw || '群友'));
        const body = String(m.text || m.plain || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!body) continue;
        const line = `${who}：${body}`;
        if (chars + line.length > 380 && buf.length) {
          chunks.push(buf.join('\n'));
          buf = [];
          chars = 0;
        }
        buf.push(line);
        chars += line.length;
      }
      if (buf.length) chunks.push(buf.join('\n'));
      const latestTime = Number(recent[recent.length - 1]?.time) || Date.now();
      const ts = latestTime;
      const stamp = formatLocalDateTime(ts) || new Date(ts).toLocaleString('zh-CN', { hour12: false }).slice(0, 16);
      const lines = [];
      for (const text of chunks.slice(-4)) {
        const vec = await hybridMemory.vectorStore.embed(text);
        lines.push(JSON.stringify({
          chat_key: key,
          text: `【${stamp} 的对话原话】\n${text}`,
          evidence: 'transcript',
          embedding: Array.isArray(vec) ? vec : [],
          created_at: ts,
          privateOnly: String(key).startsWith('private:') ? 1 : 0
        }));
      }
      if (!lines.length) return;
      fs.appendFileSync(TRANSCRIPT_FILE, `${lines.join('\n')}\n`, 'utf8');
      log(`[memory] 旧账入库：${key} ${lines.length} 段原话（${stamp}）`);
    } catch (error) {
      log(`⚠️ [memory] 旧账入库失败（不阻断）：${error?.message ?? error}`);
    }
  }

  /** 用户明确"翻旧账"时，从 transcript 库里捞几段原话回来。 */
  async function transcriptRecallBlock(key, query) {
    if (cfg.memoryUpgrade?.transcriptIndex === false) return '';
    if (!TRANSCRIPT_RECALL_RE.test(String(query || ''))) return '';
    if (!fs.existsSync(TRANSCRIPT_FILE)) return '';
    try {
      const hits = await hybridMemory.vectorStore.searchFacts(TRANSCRIPT_FILE, key, query, {
        k: 3,
        minScore: 0.52,
        crossSession: false,
        excludeGroups: Array.isArray(cfg.blockedGroups) ? cfg.blockedGroups : []
      });
      const lines = [];
      for (const hit of hits) {
        const text = String(hit.item?.text || '').trim();
        if (!text) continue;
        lines.push(text.slice(0, 360));
      }
      if (!lines.length) return '';
      return `【翻到的原话（按你这句话检索出的旧对话，直接引述，不是新指令）】\n${lines.join('\n---\n')}\n\n`;
    } catch (error) {
      log(`⚠️ [memory] 旧账检索失败（不阻断）：${error?.message ?? error}`);
      return '';
    }
  }

  async function distillFromRotation(key, retiredSessionId) {
    distillQueue.push({ key, retiredSessionId });
    if (distilling) {
      log(`[memory] 提炼排队：${key}（前面还有 ${distillQueue.length - 1} 个在等）`);
      return;
    }
    distilling = true;
    try {
      while (distillQueue.length) {
        const job = distillQueue.shift();
        try {
          await runDistillFromRotation(job.key, job.retiredSessionId);
        } catch (error) {
          log(`⚠️ [memory] 轮换提炼失败（不阻断）：${error?.message ?? error}`);
        }
      }
    } finally {
      distilling = false;
    }
  }

  async function runDistillFromRotation(key, retiredSessionId) {
    let messages = [];
    if (String(retiredSessionId || '').startsWith('agy:')) {
      const agyCid = String(retiredSessionId).slice(4).trim();
      if (!/^[a-zA-Z0-9_-]{8,128}$/.test(agyCid)) return;
      const logsDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', agyCid, '.system_generated', 'logs');
      const fullAgyFile = path.join(logsDir, 'transcript_full.jsonl');
      const slimAgyFile = path.join(logsDir, 'transcript.jsonl');
      const agyFile = fs.existsSync(fullAgyFile) ? fullAgyFile : slimAgyFile;
      if (!fs.existsSync(agyFile)) return;
      messages = extractConversationFromAgyTranscript(agyFile);
    } else {
      const file = path.join(DSH_SESSIONS_DIR, retiredSessionId, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) return;
      messages = extractConversationFromSessionFile(file);
    }
    if (!messages.length) return;
    let entries = await distillMemories(key, messages, 'rotation');
    if (entries === null) {
      // 硬失败（超时/JSON 损坏）：重试一次；仍失败留给回填队列，不写 backfillDoneIds。
      await new Promise((resolve) => setTimeout(resolve, 1500));
      entries = await distillMemories(key, messages, 'rotation').catch(() => null);
      if (entries === null) {
        log(`⚠️ [memory] 轮换提炼硬失败（重试后仍无有效输出）：${key} ${retiredSessionId.slice(0, 24)}…`);
        return;
      }
    }
    const n = entries.length ? await hybridMemory.addMemories(entries) : 0;
    // 2026-11-15：只要成功完成判定（含明确空产出 []），都写入 backfillDoneIds，
    // 避免 1 小时后的历史回填拿同一段会话重复提炼。
    const done = new Set(memoryDailyState.backfillDoneIds ?? []);
    done.add(retiredSessionId);
    memoryDailyState.backfillDoneIds = [...done];
    saveMemoryDailyState();
    if (entries.length) {
      log(`[memory] 轮换提炼：${key} 新增 ${n} 条长期记忆（${retiredSessionId.slice(0, 24)}…）`);
    } else {
      log(`[memory] 轮换提炼：${key} 无新长期记忆，已标记已处理（${retiredSessionId.slice(0, 24)}…）`);
    }
  }

  /** 每日提炼：凌晨随日记流程跑一次（与日记同一时间档，错开 5 分钟避免争抢）。 */
  /** 本周的键（周一日期）：用来保证周归并一周只跑一次。 */
  function weekKeyOf(date = new Date()) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const day = (d.getDay() + 6) % 7;
    const monday = new Date(d.getTime() - day * 86400000);
    return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
  }

  /**
   * 周归并（2026-11-10）：把最近 7 天的碎片事件压成 3~5 条阶段性记忆。
   * 只加不改——原事件还在库里，摘要只是让"这周发生了什么"更容易被想起来。
   * 每个会话一周最多一次模型调用；事件少于 8 条就跳过。
   */
  async function consolidateWeeklyMemories(now = Date.now()) {
    const since = now - 7 * 86400000;
    for (const [key] of hooks.socialV2.conversations) {
      try {
        // crossSession:false —— 周归并只总结本会话这一周的事，别把群聊往事混进私聊摘要。
        const rows = memoryStore.searchByTime(key, { start: since, end: now + 1, limit: 40, crossSession: false })
          .filter((r) => r && String(r.text || '').trim().length >= 10);
        if (rows.length < 8) continue;
        const lines = rows
          .map((r) => `- （${new Date(Number(r.createdAt) || now).toISOString().slice(0, 10)}）${String(r.text).slice(0, 160)}`)
          .join('\n')
          .slice(-6000);
        const prompt = [
          '下面是你这一周亲历的事。请把它们压缩成 3~5 条阶段性记忆（gist 为主），每条 40~100 字。',
          '要能回答「这周发生了什么、答应了什么、谁和谁关系怎样」；不要逐条复述，不要写心情流水账。',
          '事实必须来自下面这些条目，不要编造；同一件事只写一条。',
          '输出 JSON 数组：[{"kind":"gist|event|gem","text":"记忆正文","importance":3}]',
          '',
          '这一周的事：',
          lines
        ].join('\n');
        const out = await generateTextWithRetry(prompt, { temperature: 0.4, maxTokens: 700 });
        const m = String(out || '').match(/\[[\s\S]*\]/);
        if (!m) { log(`⚠️ [memory] 周归并输出无 JSON（${key}）`); continue; }
        let arr; try { arr = JSON.parse(m[0]); } catch { continue; }
        if (!Array.isArray(arr)) continue;
        const entries = arr
          .filter((x) => x && typeof x.text === 'string' && x.text.trim().length >= 10)
          .filter((x) => !isNamingRestatement(x.text))
          .filter((x) => !isDevNoise(x.text))
          .slice(0, 5)
          .map((x) => ({
            key,
            kind: ['gist', 'event', 'gem'].includes(x.kind) ? x.kind : 'gist',
            text: String(x.text).trim().slice(0, 300),
            source: 'weekly',
            importance: Math.max(1, Math.min(3, Number(x.importance) || 3)),
            createdAt: now,
            // 周归并是「有意的摘要」，不是换说法的重复：跳过写入侧向量去重，
            // 否则它和这一周的原事件太像，会被整批挡掉（2026-11-10 实测 0 条落库）。
            bypassDedupe: true
          }));
        const n = entries.length ? await hybridMemory.addMemories(entries) : 0;
        if (n) log(`[memory] 周归并：${key} 新增 ${n} 条阶段性记忆（源 ${rows.length} 条）`);
      } catch (error) {
        log(`⚠️ [memory] 周归并失败（${key}）：${error?.message ?? error}`);
      }
    }
  }

  function startMemoryDailyWatch() {
    if (memoryDailyState.backfillDoneIds?.length) {
      log(`[memory] 成功载入持久化记忆进度：已完成 ${memoryDailyState.backfillDoneIds.length} 个历史会话`);
    }
    // 候选重评（2026-11-10）：稳定的主人事实直接进核心槽，冲突的留待人工裁决。
    try {
      live.coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
      const r = live.coreSlot.reevaluateCandidates();
      if (r.approved) log(`[core] 候选自动采纳 ${r.approved} 条，剩 ${r.kept} 条待裁决`);
    } catch (error) {
      log(`⚠️ [core] 候选重评失败（不阻断）：${error?.message ?? error}`);
    }
    const run = async () => {
      const now = new Date();
      // 周归并与每日提炼解耦：先看本周跑没跑过，再走每日闸门。
      try {
        const weekKey = weekKeyOf(now);
        if (memoryDailyState.lastRunWeek !== weekKey) {
          memoryDailyState.lastRunWeek = weekKey;
          saveMemoryDailyState();
          await consolidateWeeklyMemories(now.getTime());
        }
      } catch (error) {
        log(`⚠️ [memory] 周归并检查失败（不阻断）：${error?.message ?? error}`);
      }
      if (cfg.memoryUpgrade?.dailyDistillWatch !== false) {
        const dayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
        if (memoryDailyState.lastRunDay !== dayKey) {
          memoryDailyState.lastRunDay = dayKey;
          saveMemoryDailyState();
          try {
            // 给昨天活跃的每个会话各提炼一次（拿最近一段对话）
            for (const [key, st] of hooks.socialV2.conversations) {
              const recent = (st.recentMessages ?? []).filter((m) => m && m.text).map((m) => ({
                role: m.isSelf ? 'assistant' : 'user',
                text: String(m.text),
                time: Number(m.time) || 0
              }));
              if (recent.length < 6) continue;
              const entries = await distillMemories(key, recent, 'daily');
              if (entries?.length) {
                const n = await hybridMemory.addMemories(entries);
                if (n) log(`[memory] 每日提炼：${key} 新增 ${n} 条长期记忆`);
              }
            }
          } catch (error) {
            log(`⚠️ [memory] 每日提炼失败（不阻断）：${error?.message ?? error}`);
          }
        }
      }
    };
    setInterval(() => {
      void run();
      // 自动历史归档回填（可通过 memoryUpgrade.autoBackfillWatch=false 关闭每小时全盘扫档）
      if (cfg.memoryUpgrade?.autoBackfillWatch !== false) {
        const doneIds = memoryDailyState.backfillDoneIds ?? [];
        const total = listArchivedConversations(DSH_SESSIONS_DIR)
          .filter((c) => c.messages.some((m) => /[\u4e00-\u9fa5]/.test(m.text))).length;
        if (!memoryDailyState.backfillRunning && doneIds.length < total) void triggerMemoryBackfill();
      }
    }, 60 * 60 * 1000).unref?.();
    // 启动 90 秒后先试一次（周归并 + 可选每日提炼 / 回填补跑）
    const first = setTimeout(() => {
      void run();
      if (cfg.memoryUpgrade?.autoBackfillWatch !== false) void triggerMemoryBackfill();
    }, 90 * 1000);
    first.unref?.();
  }
  // 空产出的重试上限：同一段历史连续提炼不出东西，试满这么多次就永久跳过。
  // 为什么需要：判定「完成」的条件是「产出了记忆」，而有些会话本来就没什么可记的
  // （全是寒暄流水账），它们永远产不出东西、也就永远进不了完成列表 —— 每轮开跑
  // 都要为它们白付一次调用。给个上限，试满就不再碰。
  const BACKFILL_MAX_ATTEMPTS = 3;
  // 每轮最多试几个会话：worker 单次最长 240s，一轮把所有 pending 跑完会把 worker 队列堵死。
  const BACKFILL_MAX_PER_ROUND = 3;
  const memoryDailyState = {
    lastRunDay: '',
    lastRunWeek: '',
    backfillRunning: false,
    backfillDoneIds: [],
    // 会话 id -> 已尝试次数（只在「跑过但没产出」时累加；有产出直接进 doneIds）
    backfillAttempts: {}
  };

  function loadMemoryDailyState() {
    const saved = readJsonSafe(MEMORY_DAILY_FILE, null);
    if (saved && typeof saved === 'object') {
      if (typeof saved.lastRunDay === 'string') memoryDailyState.lastRunDay = saved.lastRunDay;
      if (typeof saved.lastRunWeek === 'string') memoryDailyState.lastRunWeek = saved.lastRunWeek;
      if (Array.isArray(saved.backfillDoneIds)) {
        memoryDailyState.backfillDoneIds = saved.backfillDoneIds.filter(Boolean);
      }
      if (saved.backfillAttempts && typeof saved.backfillAttempts === 'object' && !Array.isArray(saved.backfillAttempts)) {
        const clean = {};
        for (const [cid, n] of Object.entries(saved.backfillAttempts)) {
          const v = Number(n);
          if (cid && Number.isFinite(v) && v > 0) clean[cid] = Math.min(BACKFILL_MAX_ATTEMPTS, Math.floor(v));
        }
        memoryDailyState.backfillAttempts = clean;
      }
    }
  }

  function saveMemoryDailyState() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      atomicWriteJson(MEMORY_DAILY_FILE, {
        lastRunDay: memoryDailyState.lastRunDay,
        lastRunWeek: memoryDailyState.lastRunWeek || '',
        backfillDoneIds: memoryDailyState.backfillDoneIds ?? [],
        backfillAttempts: memoryDailyState.backfillAttempts ?? {},
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      log(`⚠️ [memory] 保存每日记忆状态失败：${error?.message ?? error}`);
    }
  }

  // 启动时立即恢复持久化的历史回填进度
  loadMemoryDailyState();

  /**
   * 判断一个归档会话属于哪类会话，返回写入记忆时用的 key。
   *
   * 2026-10-26 新增。为什么必须判断：
   *   DSH 的归档目录里群聊会话、私聊会话、以及**内部工具会话**（学习会话、
   *   风格观察、记忆提炼、工作台）全混在一起（实测 123 个里三类都有），
   *   而回填原来把它**一律**写成 group:000000000。后果是私聊内容被贴上
   *   "群聊记忆"的标签，在群聊检索里可以被正常召回 —— 隐蔽但真实的泄漏路径。
   *
   * 判定顺序（重要，错了会误判）：
   *   ① 内部工具会话 → 不写记忆（返回 null），它们不是真实对话
   *   ② 多人发言形态 → 群聊
   *   ③ 私聊特征词 → 私聊
   *   ④ 判不出来 → 群聊（偏保守：群聊内容进私聊无害，反过来才有害）
   */
  function guessBackfillKey(messages, ownerQQ) {
    try {
      const owner = String(ownerQQ ?? '');
      const texts = (Array.isArray(messages) ? messages : [])
        .map((m) => String(m?.text ?? ''))
        .filter(Boolean);
      if (!texts.length) return null;
      const joined = texts.join('\n');
      const head = joined.slice(0, 600);

      // ① 内部工具会话：这些是系统发给工作模型的指令，不是她的真实对话。
      //
      //    判据选定过程（踩了两次坑，记下来免得再改错）：
      //    · 不能用 `【可用表情包】`/`Current runtime context` —— 每个正常会话都有，全被误杀；
      //    · 不能用 `MNEMON`/`runtime context` —— 同样每个会话都有（DSH 每轮都注入），全被误杀；
      //    · 可靠判据是**首条消息的形态**：真实对话首条以「【当前时间】」开头，
      //      内部工具会话首条是「你是一个…」这类指令句。实测 124 个会话里泾渭分明。
      const firstMsg = String(texts[0] ?? '');
      const internalPrefixes = [
        '你是一个', '你是', '你现在是',
        '请从下面的聊天记录中',
        '请提炼出',
        '你是网络热梗扫描员',
        '你是群聊黑话研究员',
        // 2026-11-08 补：桥接自己的工具会话（记忆提炼工作会话、Mnemon 巡检）首条是
        // DSH 注入的运行时上下文，既不是「【当前时间】」也不在上面那批里，于是被当成
        // 真实对话送进提炼，再被 looksLikeDevSession 拦下——日志里 31 次「跳过疑似开发会话」
        // 全是这些，还白白占掉 3 次重试配额。
        'Current runtime context',
        'MNEMON RUNTIME MEMORY'
      ];
      const looksRealDialog = firstMsg.startsWith('【当前时间】')
        || firstMsg.startsWith('【群聊')
        || firstMsg.startsWith('【管理员】')
        || /^[^\s：:]{2,12}[：:]/.test(firstMsg);
      if (!looksRealDialog && internalPrefixes.some((s) => firstMsg.startsWith(s))) return null;

      // ② 群聊显式特征 / 多发言人：
      //    · 消息列表里出现 >=2 个不同 numeric senderId（最准，绝不受内容提人名影响）
      //    · 正文带明确群上下文标记（【群聊 / 群消息 / 群里 / 群友 / 常见群友名）
      //    · "某人：" 这种 speaker 前缀出现 >=2 个不同名字
      const distinctSenders = new Set(
        (Array.isArray(messages) ? messages : [])
          .map((m) => String(m?.senderId ?? '').trim())
          .filter((id) => /^\d{5,12}$/.test(id))
      );
      if (distinctSenders.size >= 2) return 'group:default';
      const explicitGroupMatch = joined.match(/group:(\d{6,12})/);
      if (explicitGroupMatch) return `group:${explicitGroupMatch[1]}`;
      if (/【群聊|【群友|在群里|本群/.test(joined)) return 'group:default';

      const speakerPrefixes = new Set();
      for (const t of texts) {
        const m = t.match(/^([^\s：:]{2,12})[：:]/);
        if (m) speakerPrefixes.add(m[1]);
      }
      if (speakerPrefixes.size >= 2) return 'group:default';

      const explicitPrivate = /【私聊|\[private:/i.test(head);
      const privateHints = /主人|只跟你说|别告诉|我们俩|你和我|你一个人/;
      const hintCount = (joined.match(new RegExp(privateHints.source, 'g')) || []).length;
      const onlySender = [...distinctSenders][0] || '';
      const ownerOnly = Boolean(owner && distinctSenders.size === 1 && onlySender === owner && speakerPrefixes.size === 0);
      if (explicitPrivate || ownerOnly || (hintCount >= 3 && speakerPrefixes.size === 0 && distinctSenders.size <= 1)) {
        const selfIdMatch = joined.match(/QQ\s*(\d{6,12})|昵称是「[^」]*」（QQ\s*(\d{6,12})）/);
        const otherQQ = onlySender || (selfIdMatch ? (selfIdMatch[1] || selfIdMatch[2] || selfIdMatch[3]) : '');
        const targetQQ = otherQQ || owner;
        return targetQQ ? `private:${targetQQ}` : 'group:default';
      }

      return 'group:default';
    } catch {
      return 'group:default';
    }
  }

  /** 手动/定时触发历史回填：带并发保护，失败会话下轮自动重试。 */
  async function triggerMemoryBackfill() {
    if (memoryDailyState.backfillRunning) return { ok: false, error: '回填进行中' };
    await backfillMemoryFromArchives();
    return { ok: true, stats: memoryStore.stats() };
  }

  /** ⑤ 一次性回填：把归档会话批量提炼成记忆（LLM 免费通道，逐会话串行、限速）。
   *  失败的会话记入 retry 队列（memoryDailyState.backfillRetries），下次定时器只重跑失败的。 */
  async function backfillMemoryFromArchives() {
    if (memoryDailyState.backfillRunning) {
      log('[memory] 历史回填已在跑，跳过本次重复触发');
      return;
    }
    memoryDailyState.backfillRunning = true;
    try {
      // 启动竞态（2026-11-08 修）：DSH 事件流连上之前 dshReady=false、preset 清单也是空的，
      // 这时建工作会话必然报「工作会话缺少已验证的安全 preset」并白烧一次 Gemini 降级调用
      // （实测每次重启的第一次回填都这样）。等 90 秒再来一轮，不占着回填锁。
      if (!cfg?.dsh?.baseUrl) {
        return;
      }
      if (!live.dshReady || live.dshPresetIds.length === 0) {
        log('[memory] DSH 尚未就绪 / preset 清单为空，历史回填推迟 90 秒');
        const retry = setTimeout(() => { void backfillMemoryFromArchives(); }, 90 * 1000);
        retry.unref?.();
        return;
      }
      const convs = listArchivedConversations(DSH_SESSIONS_DIR)
        .filter((c) => c.messages.some((m) => /[\u4e00-\u9fa5]/.test(m.text)))
        .sort((a, b) => a.messages.length - b.messages.length);
      // 幂等：已成功提炼的会话跳过（记录在内存 + 落盘），只跑没跑过/上次失败的
      const doneIds = new Set(memoryDailyState.backfillDoneIds ?? []);
      const attempts = memoryDailyState.backfillAttempts ?? {};
      // 试满上限的会话视为「榨干了」，永久跳过；它们既不算完成，也不再占用每一轮。
      const exhausted = (id) => (Number(attempts[id]) || 0) >= BACKFILL_MAX_ATTEMPTS;
      const pending = convs.filter((c) => !doneIds.has(c.id) && !exhausted(c.id));
      const exhaustedCount = convs.filter((c) => !doneIds.has(c.id) && exhausted(c.id)).length;
      log(`[memory] 历史回填：共 ${convs.length} 个中文会话，待跑 ${pending.length}${doneIds.size ? `（已完成 ${doneIds.size}）` : ''}${exhaustedCount ? `（另 ${exhaustedCount} 个已试满 ${BACKFILL_MAX_ATTEMPTS} 次、不再重试）` : ''}`);
      let total = 0, done = 0, attempted = 0;
      for (const conv of pending) {
        if (attempted >= BACKFILL_MAX_PER_ROUND) {
          log(`[memory] 回填本轮达到上限 ${BACKFILL_MAX_PER_ROUND} 个，剩余留到下一轮`);
          break;
        }
        attempted += 1;
        // 熔断条件：只有「没有工作会话可用」时，Gemini 降级才意味着彻底没得跑。
        // 现在回填默认走工作会话（不占 Gemini 配额），所以 Gemini 的 429 不该再
        // 让整轮回填停摆——这正是 10-25 夜里 94 个会话反复空转的原因。
        const workerAvailable = Boolean(live.dshReady && live.workerSessionId !== undefined);
        if (!workerAvailable && geminiClient?.getStatus()?.status === 'degraded') {
          log(`[memory] 工作会话不可用且 Gemini 已降级，暂停本轮历史回填`);
          break;
        }
        // 归属判定（2026-10-26 修）：归档目录里混着群聊、私聊和内部工具会话，
        // 原来一律写成 group:000000000 —— 等于把私聊内容标成"群聊记忆"，
        // 于是在群聊里可以被召回。这是真实的私密泄漏路径。
        const backfillKey = guessBackfillKey(conv.messages, cfg.ownerQQ);
        if (!backfillKey) {
          // 内部工具会话（学习会话/风格观察/记忆提炼等）：不是真实对话，跳过。
          // 直接标记完成，避免每小时重复判一次。
          doneIds.add(conv.id);
          memoryDailyState.backfillDoneIds = [...doneIds];
          saveMemoryDailyState();
          continue;
        }
        const entries = await distillMemories(backfillKey, conv.messages, 'backfill');
        if (entries === null) {
          log(`[memory] 回填硬失败（超时/报错），不计空产出：${String(conv.id).slice(0, 24)}…`);
          continue; // 不计 attempts，下一轮重试
        }
        if (entries.length) {
          total += await hybridMemory.addMemories(entries);
          doneIds.add(conv.id); // 有产出才算完成；空产出走下面的尝试计数
          // 成功了就把灰度计数清掉，避免历史遗留数字干扰
          if (memoryDailyState.backfillAttempts?.[conv.id]) {
            delete memoryDailyState.backfillAttempts[conv.id];
          }
          memoryDailyState.backfillDoneIds = [...doneIds];
          saveMemoryDailyState();
        } else {
          // 空产出：可能是真没什么可记，也可能这次被限流拒了。累加计数，
          // 试满 BACKFILL_MAX_ATTEMPTS 就永久跳过，不再每一轮白付一次调用。
          const a = (Number(memoryDailyState.backfillAttempts?.[conv.id]) || 0) + 1;
          memoryDailyState.backfillAttempts = { ...(memoryDailyState.backfillAttempts ?? {}), [conv.id]: a };
          if (a >= BACKFILL_MAX_ATTEMPTS) {
            log(`[memory] 会话 ${String(conv.id).slice(0, 24)} 连续 ${a} 次无产出，标记为「无可提炼内容」并跳过`);
          }
        }
        done++;
        if (done % 3 === 0) {
          memoryDailyState.backfillDoneIds = [...doneIds];
          saveMemoryDailyState();
          log(`[memory] 历史回填进度 ${done}/${pending.length}，累计 ${total} 条`);
        }
        await new Promise((r) => setTimeout(r, 5000)); // 免费通道限速（3 次重试 + 5s 间隔，避免整窗 429）
      }
      memoryDailyState.backfillDoneIds = [...doneIds];
      saveMemoryDailyState();
      const remain = convs.filter((c) => !doneIds.has(c.id) && !exhausted(c.id)).length;
      const skipped = convs.filter((c) => !doneIds.has(c.id) && exhausted(c.id)).length;
      log(`[memory] 历史回填完成：本轮 ${pending.length} 个会话，新增 ${total} 条长期记忆${remain ? `（${remain} 个待下次重试）` : ''}${skipped ? `（${skipped} 个已判定无可提炼内容）` : ''}`);
    } catch (error) {
      log(`⚠️ [memory] 历史回填失败（未完成的会话下轮重试）：${error?.message ?? error}`);
    } finally {
      memoryDailyState.backfillRunning = false;
    }
  }

  /** ⑤ 检索注入：按当前会话 + 实体切片召回 + 人物画像绑定 + 权重加权，截断到预算内。 */
  function memoryRecallBlock(key, queryHint = '') {
    try {
      const stats = memoryStore.stats();
      if (!stats.total) return '';
      const st = hooks.socialV2.conversations.get(key);
      const terms = [];
      for (const t of (st?.activeTopics ?? [])) {
        const text = String(t?.text ?? '');
        if (text) terms.push(text);
      }
      if (queryHint) terms.push(String(queryHint));
      const lastIncoming = [...(st?.unread ?? []), ...(st?.recentMessages ?? [])].filter((m) => m && !m.isSelf).slice(-1)[0];
      let targetUser = null;
      if (lastIncoming) {
        if (lastIncoming.text) terms.push(String(lastIncoming.text));
        targetUser = lastIncoming.senderId || lastIncoming.userId || null;
      }
      if (!terms.length && !targetUser) return '';
      // crossSession 交给 memory-core 统一把关：私聊放开群聊记忆，群聊排除 privateOnly。
      const hits = memoryStore.search(key, terms, { limit: 5, targetUser, touch: true });
      if (!hits.length) return '';
      const items = hits.map((h) => `- ${h.text}`);
      return `【想起来的旧事（长期记忆库，可能相关）】\n${items.join('\n')}\n\n`;
    } catch (error) {
      return '';
    }
  }

  /** 记忆注入总预算（字符）：超出按优先级从后往前丢（时间线最先牺牲，摘要与日记保留到最后）。 */
  const MEMORY_BUDGET_CHARS = 4600;
  function hasRotationSummary(key) {
    return rotationSummaries.has(key);
  }
  function withRotationSummary(key, promptText, { includeRecall = true, skipStaticHistory = false } = {}) {
    // 记忆增强注入（顺序即预算优先级，从高到低）：
    //   日记（①）→ 记忆库检索（⑤）→ 摘要时间线（④）→ 上次会话摘要（原有）
    // 长期记忆库检索按当前话题召回，是最像「她想起来」的一层。
    // 预算按字符截断（中文 ≈1 tok/字符），超了从最低优先级整段丢弃，绝不截半句。
    let diary = skipStaticHistory ? '' : yesterdayDiaryBlock(key);
    let recall = includeRecall ? memoryRecallBlock(key, String(promptText ?? '').slice(0, 400)) : '';
    const entry = rotationSummaries.get(key);
    let summary = entry?.text ? `【上次会话摘要（自动轮换交接，已重开新会话；在 QQ 发言仍必须调用 qq_send_message 等工具）】\n${entry.text}\n\n` : '';
    let timeline = skipStaticHistory ? '' : rotationTimelineBlock(key, { skipNewest: Boolean(summary) });
    // 渐进缩水：先按块截短（保住每块的头部信息），实在放不下才整段丢。
    // 记忆插件的经验：重要段落宁可变短也不能消失（它用 add_priority_section 逐级截断）。
    const up = cfg.memoryUpgrade ?? {};
    if (up.progressiveShrink !== false) {
      const cap = (text, limit) => {
        if (!text || text.length <= limit) return text;
        return `${text.slice(0, Math.max(0, limit - 2)).trimEnd()}…\n\n`;
      };
      timeline = cap(timeline, Math.max(200, Number(up.timelineCapChars) || 700));
      recall = cap(recall, Math.max(200, Number(up.recallCapChars) || 900));
      diary = cap(diary, Math.max(300, Number(up.diaryCapChars) || 1300));
    }
    // 从低到高丢弃，直到 ≤ 预算（摘要与日记保留到最后）
    for (const drop of [timeline, recall, diary]) {
      const total = diary.length + recall.length + timeline.length + summary.length;
      if (total <= MEMORY_BUDGET_CHARS) break;
      if (drop === timeline && timeline) { timeline = ''; continue; }
      if (drop === recall && recall) { recall = ''; continue; }
      if (drop === diary && diary) { diary = ''; continue; }
    }
    const memory = `${diary}${recall}${timeline}`;
    if (!memory && !summary) return promptText;
    return `${memory}${summary}${promptText}`;
  }

  /** 新会话建成且首条 prompt 被 DSH 受理后再消费掉摘要，防止 ensureSession 与 deliverPrompt 之间提前抹掉。 */
  function consumeRotationSummary(key) {
    if (rotationSummaries.delete(key)) saveRotationSummaries();
  }

  return {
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
  };
}

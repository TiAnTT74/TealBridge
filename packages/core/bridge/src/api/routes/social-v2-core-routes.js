// src/api/routes/social-v2-core-routes.js
// 二代仿真核心路由（状态/唤醒/消息发送/反馈）
import { normalizeSendMessagesInput } from '../../qq-model-view.js';

export function registerSocialV2CoreRoutes(add, deps) {
  const { initialPrompts, initialPromptMaxChars, canonicalV2Key, setInitialPrompt, log, cfg, fs, path, ROOT, readRoleState, socialV2, api, atomicWriteJson, clearAllSocialV2Timers, drainAllPromptQueues, setupSleepTimerV2, scheduleProactiveCheckV2, readConfigObject, pending, SENSITIVE_RE, allowed, modeAllowed, bot, text, currentRoleHintV2, getSocialV2State, appendActivity, refreshAllDefaultWakeConfigsV2, saveSocialV2State, sessionPromises, stopRetiredSessionWork, sessionModels, modelAppliedSessions, reverse, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions, forgetAgentToken, seenForwardIds, saveState, pendingWakeKeys, clearAllPendingWakeLeases, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount, SOCIAL_V2_FILE, agentTokenOk, v2SessionAllowed, v2ToolEnabled, computeWakeSafetyV2, syncStickerLibrary, stickerEnabled, selfIdentityTextV2, currentRoleHint, scheduledWakeProbability, replyTimingV2, formatMemoryV2, formatParticipationV2, buildStickerContext, buildStickerStrategyHint, voiceLibrary, voiceCfg, localDrawService, noteModelMessagesV2, readThroughSeqV2, requestedReadThroughSeqV2, isSleepingConfigV2, preSleepWaitBlockedV2, settlePreSleepQuietV2, acknowledgeMessagesV2, runMindAfterResponse, ensureWakeableV2, pickWakeTriggersV2, normalizeSpeakerIdsV2, cancelReplyCheckV2, sendWakePromptV2, shouldBlockSilentReply, computeGapsV2, sendMessagesV2, recordSentMessagesV2, noteMindAfterToolSend, scheduleReplyCheckV2, findCjkSpaceWarning, findSplitBoundaryWarning, resolveReplyTargetV2, matchStickerByEmotion, sendStickerV2, getRecentStickerIds, assertGroupMember, captureSendGuard, singSong, truncateText, botPeerTracker, flowService, activeWaits, ACTIVE_WAIT_LEASE_MS, activeWaitControllers, suggestQuietMsV2, isHighPriorityPreemptMessage, sleep, looksLikeUnfinished, readToolLog, TOOL_LOG_FILE, readFeedbackEntries, FEEDBACK_FILE, feedbackTimes, appendFeedbackEntry, unquoteJsonString, runPreSendGuardV2, collectUnseenSpeakerHints, blockGroupMemberAndSync, privateLeakBlockedForSend, botPermissions } = deps;

  function applyPreSendGuardResponse(key, st, opts, sendJson) {
    if (typeof runPreSendGuardV2 !== 'function') return null;
    const guard = runPreSendGuardV2(key, st, opts);
    if (!guard?.intercepted) return guard;
    const speakerHints = typeof collectUnseenSpeakerHints === 'function' ? collectUnseenSpeakerHints(key, guard.newMessages) : '';
    sendJson({
      ok: false,
      preempted: true,
      key,
      error: `发送前检测到对方刚补发了 ${guard.relevantCount} 条新消息（本次拦截不消耗发送次数，消息尚未发出）。请先看 newMessages 再决定：改写后重发、引用回复（传 replyToMessageId），或若对方已取消/无需再回则直接用 qq_mark_read(throughSeq=${guard.readThroughSeq}) 收尾。本轮最多拦截 ${guard.maxIntercepts} 次，下次发送将直接发出。`,
      newMessages: guard.newMessages,
      ...(speakerHints ? { speakerHints } : {}),
      relevantCount: guard.relevantCount,
      totalUnreadAfter: guard.totalUnreadAfter,
      readThroughSeq: guard.readThroughSeq
    }, 409);
    return guard;
  }

  add({ method: ['GET','POST'], path: '/api/socialV2/initial-prompt', desc: '初始提示词（首次唤醒注入）',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) {
              const entries = [...initialPrompts.entries()]
                .map(([entryKey, entry]) => ({
                  key: entryKey,
                  chars: entry.text.length,
                  createdAt: entry.createdAt || 0,
                  updatedAt: entry.updatedAt || 0,
                  preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: live.initialPromptsWritable });
              return;
            }
            const canonical = canonicalV2Key(key);
            if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const entry = initialPrompts.get(canonical) ?? null;
            sendJson({
              ok: true,
              key: canonical,
              exists: !!entry,
              text: entry?.text ?? '',
              createdAt: entry?.createdAt || 0,
              updatedAt: entry?.updatedAt || 0,
              maxChars: initialPromptMaxChars(),
              writable: live.initialPromptsWritable
            });
            return;
          }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const explicitDelete = body.delete === true;
          // 只接受 { key, text: string } 或 { key, delete: true }：
          // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
          if (!explicitDelete && typeof body.text !== 'string') {
            sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
            return;
          }
          const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
          log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
          sendJson({
            ok: true,
            key: result.key,
            deleted: result.deleted,
            chars: result.chars,
            exists: !!result.entry,
            updatedAt: result.entry?.updatedAt || 0,
            maxChars: initialPromptMaxChars()
          });
          return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const base = (cfg.socialV2 && typeof cfg.socialV2 === 'object' && !Array.isArray(cfg.socialV2)) ? cfg.socialV2 : {};
            // 顶层 wakeProbabilitySchedule 需一并带回控制台，防止打开页面读空后下次保存把规则清空。
            const wakeProbabilitySchedule = (cfg.wakeProbabilitySchedule && typeof cfg.wakeProbabilitySchedule === 'object' && !Array.isArray(cfg.wakeProbabilitySchedule))
              ? cfg.wakeProbabilitySchedule
              : null;
            sendJson({ ok: true, config: { ...base, wakeProbabilitySchedule } });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            // current 必须是「当前**生效**的 socialV2」，而不是文件里恰好写着的那一份。
            //
            // config.json 里没有 socialV2 段（或该段不是普通对象）时，旧写法 current={} 会让下面所有
            // `current.xxx ?? 默认` 的兜底全部落空，并把只剩本次提交字段的段落盘。最危险的一处是工具开关
            // 归一化：`typeof merged.tools[k] !== 'boolean'` 时写的是 `current.tools?.[k] !== false` ——
            // current 为空 → undefined !== false → true，于是**一次控制台保存就把默认关闭的
            // setStickerRemark / sendVoice 静默打开**（它们默认 false 是有意的：一个是风险操作，
            // 一个是需要先准备语音库的强表达）。cfg.socialV2 是「文件 + 默认值」深度合并后的运行时配置，
            // 用它兜底才和真正生效的设置一致（也就不会再出现"文件里没有 → 保存一次就变了"）。
            const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
              ? file.socialV2
              : null;
            const current = fileV2 ?? ((cfg.socialV2 && typeof cfg.socialV2 === 'object') ? cfg.socialV2 : {});
            const merged = { ...current, ...body };
            // 子对象必须是非 null 对象；null/数组/基本类型会覆盖默认值导致工具开关被绕过，这里直接保留当前值。
            for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context']) {
              if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
                merged[sub] = current[sub] ?? {};
              }
            }
            if (merged.autoReplyCheckMs !== undefined) {
              const n = Number(merged.autoReplyCheckMs);
              merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
            }
            // 私聊防抖开关与合并窗口：控制台按「秒」填（支持 0.5s 步长），这里统一成毫秒并夹到 0.5 秒 ~ 1 小时
            if (merged.privateBatchEnabled !== undefined) {
              merged.privateBatchEnabled = merged.privateBatchEnabled !== false;
            }
            if (merged.privateBatchWindowMs !== undefined) {
              const n = Number(merged.privateBatchWindowMs);
              merged.privateBatchWindowMs = Number.isFinite(n) && n > 0
                ? Math.max(500, Math.min(3600000, Math.round(n)))
                : (current.privateBatchWindowMs ?? 2500);
            }
            // 分时段唤醒概率（顶层键，与 socialV2 平级）：提交即整体替换并规范化。
            // 2026-11-08 修：原来写进 merged（= socialV2 段），而 loadConfig 只读**顶层**
            // `file.wakeProbabilitySchedule` —— 控制台改完保存等于白改（"调了概率没反应"）。
            // 现在真正落到顶层，同时把 socialV2 里那份历史残留删掉，避免又出现两份。
            let nextWp;
            if (body.wakeProbabilitySchedule !== undefined) {
              const wp = body.wakeProbabilitySchedule;
              if (wp === null || typeof wp !== 'object' || Array.isArray(wp)) {
                nextWp = null;
              } else {
                const clampP = (v) => Math.min(1, Math.max(0, Number(v) || 0));
                const hourOf = (v) => {
                  const n = Math.round(Number(v));
                  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : null;
                };
                const rules = [];
                for (const r of (Array.isArray(wp.rules) ? wp.rules : [])) {
                  if (!r || typeof r !== 'object') continue;
                  const startHour = hourOf(r.startHour);
                  const endHour = hourOf(r.endHour);
                  if (startHour === null || endHour === null || startHour === endHour) continue;
                  rules.push({ startHour, endHour, probability: clampP(r.probability) });
                }
                nextWp = {
                  enabled: wp.enabled === true && rules.length > 0,
                  default: clampP(wp.default ?? 0.05),
                  rules
                };
              }
              delete merged.wakeProbabilitySchedule;
            }
            // tools：只接受布尔开关
            const toolFlags = ['getPrompt', 'getUnread', 'getRecent', 'socialState', 'sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'waitMessages', 'feedback', 'getMyRecent', 'getMessageDetail', 'getActiveMembers', 'setWakeConfig', 'markRead', 'memory', 'searchMeme', 'getImages', 'getForwardMsg', 'sendPoke', 'emojiLike', 'listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker', 'getSelfImage', 'sendVoice', 'sendSpeech', 'singSong', 'drawImage'];
            if (body.tools && typeof body.tools === 'object') {
              merged.tools = { ...(current.tools ?? {}), ...body.tools };
              for (const k of toolFlags) {
                if (typeof merged.tools[k] !== 'boolean') merged.tools[k] = current.tools?.[k] !== false;
              }
            }
            // wake：数值与字符串数组归一化
            if (body.wake && typeof body.wake === 'object') {
              merged.wake = { ...(current.wake ?? {}), ...body.wake };
              for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'batchExtendMs', 'maxBatchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs']) {
                if (merged.wake[k] !== undefined) {
                  const n = Number(merged.wake[k]);
                  merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
                  // 毫秒/次数类字段统一非负取整；概率字段单独 clamp。
                  if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
                }
              }
              if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
              if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
              if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
              if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
              if (merged.wake.recommendedKeywords !== undefined) {
                merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
              }
              if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
              if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
            }
            // send：数值归一化
            if (body.send && typeof body.send === 'object') {
              merged.send = { ...(current.send ?? {}), ...body.send };
              for (const k of ['preSendMaxInterceptsPerTurn', 'burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
                if (merged.send[k] !== undefined) {
                  const n = Number(merged.send[k]);
                  merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
                  // 次数/毫秒/字符数统一非负取整；概率字段单独 clamp。
                  if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
                }
              }
              if (merged.send.preSendCheckEnabled !== undefined) merged.send.preSendCheckEnabled = merged.send.preSendCheckEnabled === true;
              if (merged.send.autoQuoteOnInterleave !== undefined) merged.send.autoQuoteOnInterleave = merged.send.autoQuoteOnInterleave === true;
              if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
              if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
              if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
            }
            // wait：数值归一化
            if (body.wait && typeof body.wait === 'object') {
              merged.wait = { ...(current.wait ?? {}), ...body.wait };
              for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
                if (merged.wait[k] !== undefined) {
                  const n = Number(merged.wait[k]);
                  merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
                }
              }
            }
            // proactive：主动机会参数
            if (body.proactive && typeof body.proactive === 'object') {
              merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
              for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability', 'privateProbability', 'curfewStartHour', 'curfewEndHour', 'windDownHour']) {
                if (merged.proactive[k] !== undefined) {
                  const n = Number(merged.proactive[k]);
                  merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
                  // 毫秒类与时段类字段统一非负取整；概率字段单独 clamp。
                  if (!['probability', 'privateProbability'].includes(k)) merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
                }
              }
              if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
              if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
              if (merged.proactive.privateProbability !== undefined) merged.proactive.privateProbability = Math.min(1, Math.max(0, Number(merged.proactive.privateProbability) || 0));
              if (merged.proactive.curfewStartHour !== undefined) merged.proactive.curfewStartHour = Math.min(23, Math.max(0, Math.round(Number(merged.proactive.curfewStartHour) || 0)));
              if (merged.proactive.curfewEndHour !== undefined) merged.proactive.curfewEndHour = Math.min(23, Math.max(0, Math.round(Number(merged.proactive.curfewEndHour) || 8)));
              if (merged.proactive.windDownHour !== undefined) merged.proactive.windDownHour = Math.min(23, Math.max(0, Math.round(Number(merged.proactive.windDownHour) || 23)));
            }
            // sticker：表情包体系参数归一化
            if (body.sticker && typeof body.sticker === 'object') {
              merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
              if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
              for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers', 'maxDimension']) {
                if (merged.sticker[k] !== undefined) {
                  const n = Number(merged.sticker[k]);
                  merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
                }
              }
              if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
              if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
              if (merged.sticker.maxDimension !== undefined) merged.sticker.maxDimension = Math.min(800, Math.max(120, merged.sticker.maxDimension || 280));
              if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
              if (body.sticker.collect && typeof body.sticker.collect === 'object') {
                merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
                if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
                for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
                  if (merged.sticker.collect[k] !== undefined) {
                    const n = Number(merged.sticker.collect[k]);
                    merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
                  }
                }
              }
            }
            // feedback：数值/布尔归一化
            if (body.feedback && typeof body.feedback === 'object') {
              merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
              if (merged.feedback.maxLength !== undefined) {
                const n = Number(merged.feedback.maxLength);
                merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
              }
              if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
            }
            // context：数值归一化
            if (body.context && typeof body.context === 'object') {
              merged.context = { ...(current.context ?? {}), ...body.context };
              for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
                if (merged.context[k] !== undefined) {
                  const n = Number(merged.context[k]);
                  merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
                }
              }
              for (const [name, fallback, min, max] of [['wakeMessageLimit', 30, 1, 100], ['wakeRecentLimit', 20, 0, 50], ['wakeMaxChars', 16000, 500, 50000]]) {
                const n = Number(merged.context[name] ?? fallback);
                merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
              }
              if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
            }
            if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
            if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
            if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
            file.socialV2 = merged;
            // 唤醒概率落到顶层（见上面注释）；null = 显式清空
            if (nextWp !== undefined) {
              if (nextWp === null) {
                delete file.wakeProbabilitySchedule;
                cfg.wakeProbabilitySchedule = {};
              } else {
                file.wakeProbabilitySchedule = nextWp;
                cfg.wakeProbabilitySchedule = { ...nextWp };
              }
            }
            atomicWriteJson(configFile, file);
            cfg.socialV2 = { ...(cfg.socialV2 ?? {}), ...merged };
            // 仅当“会影响默认唤醒配置”的字段变化时，才同步到仍使用默认配置的现有会话。
            // 避免只改发送/等待/工具开关时，意外重置正在等待的潜水/唤醒计划。
            const WAKE_DEFAULT_KEYS = [
              'defaultMode', 'recommendedDefaultInfinite',
              'recommendedSleepMinMs', 'recommendedSleepMaxMs',
              'recommendedProbability', 'recommendedKeywords',
              'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
              'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
            ];
            const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
              WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
            if (wakeDefaultChanged) refreshAllDefaultWakeConfigsV2();
            log('控制台：二代仿真配置已更新');
            sendJson({ ok: true, config: cfg.socialV2 });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/activity', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, paused: socialV2.paused });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/activity', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const paused = body.paused === true;
            socialV2.paused = paused;
            if (paused) {
              clearAllSocialV2Timers();
              log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
            } else {
              log('控制台：二代 AI 已恢复');
              for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              scheduleProactiveCheckV2(key);
            }
            }
            saveSocialV2State();
            sendJson({ ok: true, paused: socialV2.paused });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/reset', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            live.sessionEpoch++;
            sessionPromises.clear();
            clearAllSocialV2Timers();
            drainAllPromptQueues('二代状态已重置');
            for (const key of [...socialV2.conversations.keys()]) {
              const sid = live.state.sessions[key];
              if (sid) {
                delete live.state.sessions[key];
                // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
                // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
                // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
                stopRetiredSessionWork(sid, key);
                sessionModels.delete(sid);
                modelAppliedSessions.delete(sid);
                reverse.delete(sid);
                collectors.delete(sid);
                v2TurnStartAt.delete(sid);
                turnLeaseNoted.delete(sid);
                toolCallNames.delete(sid);
                pendingSendToolCalls.delete(sid);
                sendToolSucceededSessions.delete(sid);
                // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
                api.events.forget?.(sid);
              }
              delete live.state.sessionPolicies[key];
              forgetAgentToken(key);
              socialV2.conversations.delete(key);
              seenForwardIds.delete(key);
            }
            saveState();
            pendingWakeKeys.clear();
            clearAllPendingWakeLeases();
            wakeConfigUpdatedKeys.clear();
            markReadCalledKeys.clear();
            wakeConfigMissCount.clear();
            socialV2.paused = false;
            try { atomicWriteJson(SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { log('重置二代状态：写空状态文件失败:', error?.message ?? error); }
            log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
            sendJson({ ok: true });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/state', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('socialState')) { sendJson({ ok: false, error: '工具未启用：qq_social_state' }, 403); return; }
            const st = getSocialV2State(key);
            sendJson({
              ok: true,
              key,
              wakeConfig: st.wakeConfig,
              wakeSafety: computeWakeSafetyV2(st.wakeConfig),
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              lastWakeReason: st.lastWakeReason,
              lastAiReplyAt: st.lastAiReplyAt
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/prompt', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return; }
            const st = getSocialV2State(key);
            // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
            if (cfg.socialV2?.sticker?.enabled !== false) {
              try { await syncStickerLibrary(false); } catch {}
            }
            const roleState = readRoleState();
            const toolMap = {
              getUnread: 'qq_get_unread_messages',
              getRecent: 'qq_get_recent_messages',
              sendMessage: 'qq_send_message',
              waitMessages: 'qq_wait_for_messages',
              getMessageDetail: 'qq_get_message_detail',
              getActiveMembers: 'qq_get_active_members',
              setWakeConfig: 'qq_set_wake_config',
              markRead: 'qq_mark_read',
              memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
              searchMeme: 'qq_search_meme',
              getImages: 'qq_get_message_images',
              getForwardMsg: 'qq_get_forward_msg',
              sendPoke: 'qq_send_poke',
              emojiLike: 'qq_emoji_like',
              listStickers: 'qq_list_stickers',
              getStickerImage: 'qq_get_sticker_image',
              sendSticker: 'qq_send_sticker',
              setStickerRemark: 'qq_set_sticker_remark',
              stickerNote: 'qq_sticker_note',
              collectSticker: 'qq_collect_sticker',
              getSelfImage: 'qq_get_self_image',
              sendVoice: 'qq_send_voice / qq_list_voices',
              sendSpeech: 'qq_send_speech',
              singSong: 'qq_sing_song',
              drawImage: 'qq_draw_image'
            };
            const tools = cfg.socialV2?.tools ?? {};
            const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
            const enabledTools = [];
            for (const [flag, name] of Object.entries(toolMap)) {
              if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !stickerEnabled())) enabledTools.push(name);
            }
            sendJson({
              ok: true,
              key,
              time: new Date().toISOString(),
              // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
              self: {
                nickname: live.selfDisplayName || null,
                userId: live.selfUserId || null,
                line: selfIdentityTextV2().trim() || null
              },
              role: {
                name: roleState.role ?? null,
                hint: live.currentMode === 'reserved2'
                  ? currentRoleHintV2('', { isGroup: String(key).startsWith('group:'), chatKey: key })
                  : currentRoleHint({ isGroup: String(key).startsWith('group:'), chatKey: key }),
              },
              recommended: cfg.socialV2?.provideRecommendations === false ? null : {
                // 推荐概率/hint 按当前时段动态化：AI 设置唤醒配置时天然对齐分时段策略。
                wake: (() => {
                  const w = { ...(cfg.socialV2?.wake ?? {}) };
                  const p = scheduledWakeProbability();
                  if (p !== null) {
                    w.recommendedProbability = p;
                    // hint 里的示例数字同步替换（原文案写死「普通消息概率 0.05」一类）。
                    if (typeof w.recommendedHint === 'string' && w.recommendedHint) {
                      w.recommendedHint = w.recommendedHint.replace(/普通消息概率\s*[0-9.]+/, `普通消息概率 ${p}`);
                    }
                  }
                  return w;
                })(),
                send: cfg.socialV2?.send ?? {},
                wait: cfg.socialV2?.wait ?? {},
                proactive: cfg.socialV2?.proactive ?? {}
              },
              enabledTools,
              replyTiming: replyTimingV2(st),
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              currentWakeConfig: st.wakeConfig,
              wakeSafety: computeWakeSafetyV2(st.wakeConfig),
              memory: formatMemoryV2(st, { isPrivate: key.startsWith('private:') }),
              participation: formatParticipationV2(st),
              stickers: {
                enabled: cfg.socialV2?.sticker?.enabled !== false,
                total: live.stickerEntries.length,
                context: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerContext(live.stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 24, { excludeIds: getRecentStickerIds?.(key) || [] }) : '',
                strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : ''
              },
              // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
              voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
                enabled: true,
                total: voiceLibrary().length,
                names: voiceLibrary().slice(0, 12).map((v) => v.name),
                speech: cfg.tts?.enabled === false ? { enabled: false } : {
                enabled: true,
                engine: cfg.tts?.engine || 'edge',
                hint: '遇到傲娇反驳、打闹抗议、早晚问候时，可用 qq_send_speech 发送 2~15 字语音短消息'
              },
              maxSeconds: voiceCfg().maxSeconds,
                hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
              },
              draw: (flowService?.enabled || localDrawService.enabled || cfg.jimeng?.enabled !== false) ? {
                enabled: true,
                engine: flowService?.enabled ? 'google-flow' : (localDrawService.enabled ? 'local-anima' : 'jimeng'),
                hint: '遇到主人或群友让你画画、发自拍、看看你时，可用 qq_draw_image 生成并发送哈基米/哈基米自拍或插画'
              } : { enabled: false }
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/unread', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return; }
            const afterRaw = url.searchParams.get('afterSeq');
            const afterSeq = afterRaw === null ? null : Number(afterRaw);
            if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
              sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
              return;
            }
            const st = getSocialV2State(key);
            // Preserve the old tail read by default; cursor paging lets a backlog
            // larger than one response be read completely, even outside recent.
            const messages = afterSeq === null ? st.unread.slice(-limit)
              : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
            const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
            sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/recent', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return; }
            const st = getSocialV2State(key);
            const start = Math.max(0, st.recentMessages.length - offset - limit);
            const end = Math.max(0, st.recentMessages.length - offset);
            const messages = st.recentMessages.slice(start, end);
            const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
            sendJson({ ok: true, key, messages, readThroughSeq });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/mark-read', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：qq_mark_read' }, 403); return; }
            const st = getSocialV2State(key);
            // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
            // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
            // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
            const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
            // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
            // C 方案：差一点静默就就地补齐（同一请求内），不再逼模型多发一个 turn；
            // 只有补不齐（期间来新消息/超时）才回 400，让模型自己决定是否参与。
            if (isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st, key)) {
              const settled = await settlePreSleepQuietV2(st, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 45000, key);
              if (!settled.settled) {
                const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 45000);
                const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
                const remainSec = Math.ceil(remaining / 1000);
                const freshUnread = settled.reason === 'newMessages'
                  ? (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > readThroughSeqV2(st)).slice(-8)
                  : [];
                sendJson({
                  ok: false,
                  needObserve: true,
                  reason: settled.reason,
                  ...(freshUnread.length ? { newMessages: freshUnread } : {}),
                  error: settled.reason === 'newMessages'
                    ? '沉睡前观察期间来了新消息（已附在 newMessages）：判断要不要参与；不需要参与的话用更新后的水位再收尾一次即可。'
                    : `还不能通过 qq_mark_read 直接回到潜水：还需等待约 ${remainSec} 秒无新消息。`,
                  preSleepWaitMs: preSleepMs,
                  preSleepWaitRemainingMs: remaining
                }, 400);
                return;
              }
            }
            const markedCount = acknowledgeMessagesV2(st, throughSeq);
            if (markedCount > 0) {
              try {
                const lastIncoming = [...(Array.isArray(st?.recentMessages) ? st.recentMessages : [])]
                  .reverse().find((m) => m && !m.isSelf);
                runMindAfterResponse({
                  sessionId: live.state.sessions?.[key],
                  key,
                  userId: String(lastIncoming?.userId || ''),
                  userText: String(lastIncoming?.plain || lastIncoming?.text || ''),
                  replyText: '',
                  skipped: true,
                  skipReason: '已读潜水不回复'
                });
              } catch {}
            }
            st.lastActionAt = Date.now();
            st.wakeConfig.noActionCount = 0;
            // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
            if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
              st.wakeConfig.infinite = true;
            }
            ensureWakeableV2(st, { key });
            st.wakeConfig.confirmedAt = Date.now();
            st.wakeConfig.confirmedBy = 'mark_read';
            markReadCalledKeys.add(key);
            saveSocialV2State();
            log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
            sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/wake-config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：qq_set_wake_config' }, 403); return; }
            const st = getSocialV2State(key);
            const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
            const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
            const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
            const current = st.wakeConfig;
            const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
            const normalizeTriggerBool = (name, fallback) => {
              if (name in inputTriggers) return inputTriggers[name] === true;
              return fallback;
            };
            const rawKeywords = inputTriggers.keywords;
            const nextKeywords = rawKeywords !== undefined
              ? (Array.isArray(rawKeywords)
                  ? rawKeywords.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
                  : [])
              : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
            const next = {
              ...current,
              mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
              infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
              sleepUntil: current.sleepUntil,
              triggers: {
                // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
                ...pickWakeTriggersV2(inputTriggers, current.triggers),
                atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
                nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
                question: normalizeTriggerBool('question', current.triggers.question === true),
                anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
                poke: normalizeTriggerBool('poke', current.triggers.poke === true),
                keywords: nextKeywords
              },
              batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
                ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
                : current.batchWindowMs
            };
            // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
            if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
              next.triggers.anyMessage = false;
            }
            if (next.mode === 'active') {
              next.infinite = true;
              next.sleepUntil = null;
              next.triggers.anyMessage = true;
            }
            if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
            if (next.infinite) {
              next.sleepUntil = null;
            } else if (input.sleepUntil) {
              const d = new Date(String(input.sleepUntil));
              if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
            } else if (Number.isFinite(Number(input.sleepMs))) {
              let ms = Math.max(0, Math.round(Number(input.sleepMs)));
              const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
              const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
              if (ms < minMs) ms = minMs;
              if (maxMs > 0 && ms > maxMs) ms = maxMs;
              next.sleepUntil = new Date(Date.now() + ms).toISOString();
            } else if (!next.sleepUntil && !next.infinite) {
              // 既没有无限也没有时间：使用推荐默认有限时长
              const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
              const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
              const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
              next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
            }
            // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
            if (!next.infinite && next.sleepUntil) {
              const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
              const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
              let until = Date.parse(next.sleepUntil);
              if (Number.isFinite(until)) {
                if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
                if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
                next.sleepUntil = new Date(until).toISOString();
              }
            }
            // 归一化概率
            if (next.triggers.probability !== undefined) {
              next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
            }
            // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
            if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
              next.triggers.poke = input.triggers.poke === true;
            }
            // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
            // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
            next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
            // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
            if (key.startsWith('private:')) {
              next.triggers.speakerIds = [];
            }
            // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件
            if (next.infinite) {
              const tr = next.triggers ?? {};
              const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
              if (!hasTrigger) {
                sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
                return;
              }
            }
            // 沉睡前强制观察窗口：除非对方明确结束、或已经安静/等待足够时间，否则不允许 AI 聊两句就设置潜水。
            // C 方案同上：差一点就就地补齐，补不齐才拒绝。
            if (isSleepingConfigV2(next) && preSleepWaitBlockedV2(st, key)) {
              const settled = await settlePreSleepQuietV2(st, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 45000, key);
              if (!settled.settled) {
                const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 45000);
                const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
                const remainSec = Math.ceil(remaining / 1000);
                const freshUnread = settled.reason === 'newMessages'
                  ? (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > readThroughSeqV2(st)).slice(-8)
                  : [];
                sendJson({
                  ok: false,
                  needObserve: true,
                  reason: settled.reason,
                  ...(freshUnread.length ? { newMessages: freshUnread } : {}),
                  error: settled.reason === 'newMessages'
                    ? '沉睡前观察期间来了新消息（已附在 newMessages）：判断要不要参与；不需要参与的话再设置一次即可。'
                    : `还不能立刻设置潜水/下一次唤醒：还需等待约 ${remainSec} 秒无新消息。`,
                  preSleepWaitMs: preSleepMs,
                  preSleepWaitRemainingMs: remaining
                }, 400);
                return;
              }
            }
            const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
            st.wakeConfig = next;
            st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
            st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
            st.wakeConfig.noActionCount = 0;
            st.wakeConfig.confirmedAt = Date.now();
            st.wakeConfig.confirmedBy = 'set_wake_config';
            st.lastActionAt = Date.now();
            // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 5 分钟观察。
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            wakeConfigUpdatedKeys.add(key);
            wakeConfigMissCount.delete(key);
            if (st.pendingWakeTimer) {
              clearTimeout(st.pendingWakeTimer);
              st.pendingWakeTimer = null;
            }
            cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
            setupSleepTimerV2(key);
            log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
            sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next) });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/states', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const list = [];
            for (const [key, st] of socialV2.conversations) {
              list.push({
                key,
                wakeConfig: st.wakeConfig,
                unreadCount: st.unread.length,
                recentCount: st.recentMessages.length,
                lastWakeReason: st.lastWakeReason,
                lastAiReplyAt: st.lastAiReplyAt,
                noActionCount: st.wakeConfig.noActionCount || 0
              });
            }
            sendJson({ ok: true, conversations: list });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/wake', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const reason = String(body.reason ?? 'admin').trim() || 'admin';
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            const st = getSocialV2State(key);
            if (st.pendingWakeTimer) {
              clearTimeout(st.pendingWakeTimer);
              st.pendingWakeTimer = null;
            }
            // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
            // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
            // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
            const firstWake = !st.bootstrapSent;
            if (firstWake) st.bootstrapSent = true;
            const effectiveReason = firstWake ? 'bootstrap' : reason;
            saveSocialV2State();
            // 和其它唤醒入口保持一致：sendWakePromptV2 是异步的，这里不 await（不能让 HTTP 回复
            // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
            // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
            // 表面上"唤醒成功"，实际上谁也不知道它失败了。
            void sendWakePromptV2(key, effectiveReason).catch((error) => log(`[reserved2] 手动唤醒异常 ${key}:`, error?.message ?? error));
            log(`控制台：手动唤醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
            sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-burst', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const normalized = normalizeSendMessagesInput(body.messages);
            if (!normalized.ok) {
              sendJson({ ok: false, error: normalized.error }, 400);
              return;
            }
            const messages = normalized.messages;
            const replyToMessageId = body.replyToMessageId;
            if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
              sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
              return;
            }
            if (!key || !messages.length) {
              sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
              return;
            }
            const sendCfgBurst = cfg.socialV2?.send ?? {};
            if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
              sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
              return;
            }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return; }
            if (live.currentMode !== 'reserved2') {
              sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
              return;
            }
            if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) {
              sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
              return;
            }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            if (shouldBlockSilentReply(key)) {
              sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
              return;
            }
            const sendCfg = cfg.socialV2?.send ?? {};
            const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
            const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
            if (messages.length > maxMsgs) {
              sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
              return;
            }
            for (const msg of messages) {
              if (msg.length > maxChars) {
                sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
                return;
              }
              if (SENSITIVE_RE.test(msg)) {
                sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
                return;
              }
              if (privateLeakBlockedForSend?.(key, msg)) {
                sendJson({ ok: false, error: '消息疑似复述私聊或主人私密信息，已阻止发送到群聊' }, 403);
                return;
              }
            }
            const st = getSocialV2State(key);
            const preSendGuard = applyPreSendGuardResponse(key, st, { allowAutoQuote: false }, sendJson);
            if (preSendGuard?.intercepted) return;
            const now = Date.now();
            try {
              const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
              const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
              const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
              const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
              const isSingFollowup = !!(st.lastSingAt && (now - st.lastSingAt < 180000));
              if (!isSingFollowup) {
                if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              } else {
                const followupMaxPerMinute = Math.max(maxPerMinute, 15);
                if (followupMaxPerMinute > 0 && recentMinute + messages.length > followupMaxPerMinute) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              }
              // 先预占发送额度，避免并发绕过限频
              for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
              const sentMessages = await sendMessagesV2(key, messages, delays);
              recordSentMessagesV2(key, sentMessages);
              // 深海心智推进（工具发送 = 这一轮真的说话了，原来这里直接 continue 导致心智全死）
              if (sentMessages.length > 0) noteMindAfterToolSend(key, sentMessages);
              st.lastAiReplyAt = now;
              st.lastActionAt = now;
              st.wakeConfig.noActionCount = 0;
              saveSocialV2State();
              log(`[reserved2] 工具分条发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
              appendActivity(`${key} [reserved2] 工具分条发送：成功 ${sentMessages.length}/${messages.length} 条`);
              if (sentMessages.length > 0) scheduleReplyCheckV2(key);
              const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
              const spaceWarn = findCjkSpaceWarning(messages);
              const splitWarn = findSplitBoundaryWarning(messages);
              sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
            } catch (error) {
              if (error?.sent?.length) {
                recordSentMessagesV2(key, error.sent);
                log(`[reserved2] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
              }
              // 失败/未发出的消息回滚预占的发送额度，避免假 429。
              const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
              const failedCount = Math.max(0, messages.length - sentCount);
              for (let i = 0; i < failedCount; i++) {
                const idx = st.sendTimes.indexOf(now);
                if (idx >= 0) st.sendTimes.splice(idx, 1);
              }
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              saveSocialV2State();
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-message', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const normalized = normalizeSendMessagesInput(body.messages);
            if (!normalized.ok) {
              sendJson({ ok: false, error: normalized.error }, 400);
              return;
            }
            const messages = normalized.messages;
            const replyToMessageId = body.replyToMessageId;
            const atUserId = body.atUserId ?? null;
            const stickerIdRaw = String(body.stickerId ?? '').trim();
            // ⚠️ 必须是 let：下面情绪自动配表情那段会往里写（原来是 const，一命中就抛
            // "Assignment to constant variable."，而消息已经发出去了 → 模型收到失败 →
            // 重试同一条 → 用户看到重复三遍。2026-11-07 实锤）
            let stickerId = stickerIdRaw;
            // 二代不再按空格自动分条：字符串就是一条消息，数组模式原样使用调用方间隔。
            // 旧写法是 `(isRawString && messages.length > 1) ? 'auto' : ...` —— 上面 messages 的构造
            // 保证 isRawString 为真时 length 恒为 1，这个分支永远不可达，留着只会让人以为
            // "字符串多段时有特殊间隔策略"。
            const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
            const gapMs = Number(body.gapMs);
            const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
            if (!key || !messages.length) {
              sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
              return;
            }
            const sendCfgBurst = cfg.socialV2?.send ?? {};
            if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
              sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
              return;
            }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            if (kind === 'private' && atUserId) {
              sendJson({ ok: false, error: '私聊不需要 @' }, 400);
              return;
            }
            const quoteToolEnabled = v2ToolEnabled('quoteReply');
            const atToolEnabled = v2ToolEnabled('atMention');
            if (req.headers['x-agent-token'] && atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '' && !atToolEnabled) {
              sendJson({ ok: false, error: '工具特性已关闭：群内 @ 群友（atMention）' }, 403);
              return;
            }
            if (req.headers['x-agent-token'] && replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !quoteToolEnabled) {
              sendJson({ ok: false, error: '工具特性已关闭：引用回复消息（quoteReply）' }, 403);
              return;
            }
            if (shouldBlockSilentReply(key)) {
              sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
              return;
            }
            if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
              sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
              return;
            }
            const sendCfg = cfg.socialV2?.send ?? {};
            const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
            const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
            if (messages.length > maxMsgs) {
              sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
              return;
            }
            for (const msg of messages) {
              if (msg.length > maxChars) {
                sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
                return;
              }
              if (SENSITIVE_RE.test(msg)) {
                sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
                return;
              }
              if (privateLeakBlockedForSend?.(key, msg)) {
                sendJson({ ok: false, error: '消息疑似复述私聊或主人私密信息，已阻止发送到群聊' }, 403);
                return;
              }
            }
            const delays = computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
            // 先做发送频率检查并预占额度，再解析引用目标，避免未限流的引用查询打爆 OneBot。
            const st = getSocialV2State(key);
            const preSendGuard = applyPreSendGuardResponse(key, st, { replyToMessageId, atUserId, allowAutoQuote: quoteToolEnabled, replyText: messages.join('\n') }, sendJson);
            if (preSendGuard?.intercepted) return;
            const now = Date.now();
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const totalItems = messages.length + (stickerId ? 1 : 0);
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + totalItems > maxPerMinute) || (maxPerHour > 0 && recentHour + totalItems > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            // 先预占发送额度，避免并发绕过限频
            for (let i = 0; i < totalItems; i++) st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            let quotedInfo = null;
            const isExplicitReply = replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '';
            let actualReplyToMessageId = isExplicitReply ? replyToMessageId : (preSendGuard?.autoReplyToMessageId ?? null);
            if (actualReplyToMessageId !== undefined && actualReplyToMessageId !== null && String(actualReplyToMessageId).trim() !== '') {
              const resolved = await resolveReplyTargetV2(st, kind, id, String(actualReplyToMessageId).trim());
              if (!resolved) {
                if (isExplicitReply) {
                  // 引用解析失败：回滚已预占的发送额度
                  for (let i = 0; i < totalItems; i++) {
                    const idx = st.sendTimes.indexOf(now);
                    if (idx >= 0) st.sendTimes.splice(idx, 1);
                  }
                  saveSocialV2State();
                  sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
                  return;
                }
                actualReplyToMessageId = null;
              } else {
                quotedInfo = resolved.info;
                actualReplyToMessageId = resolved.messageId;
              }
            }
            try {
              const sentMessages = await sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId);
              recordSentMessagesV2(key, sentMessages);
              // 深海心智推进（同上：工具发送 = 这一轮真的说话了）
              if (sentMessages.length > 0) noteMindAfterToolSend(key, sentMessages);
              st.lastAiReplyAt = now;
              st.lastActionAt = now;
              st.wakeConfig.noActionCount = 0;

              let sentStickerInfo = null;
              // 表情挑选在文字发完当场锁定情绪与 stickerId，随后放到后台异步发送，
              // 避免拖住工具回执和模型收尾回合；即使表情发送失败也不影响已发文字。
              try {
                if (!stickerId && cfg.socialV2?.sticker?.autoMatchEmotion !== false && stickerEnabled()) {
                  const autoStk = matchStickerByEmotion(messages.join(' '));
                  const rawProb = Number(cfg.socialV2?.sticker?.autoMatchProb);
                  const matchProb = Number.isFinite(rawProb) ? rawProb : 0.25;
                  if (autoStk && Math.random() < matchProb) {
                    stickerId = autoStk.id;
                    log(`[sticker-emotion] 工具统一发送自动匹配到情绪表情 [${autoStk.emotion}]: ${autoStk.desc}`);
                  }
                }
                if (stickerId) {
                  const targetStickerId = stickerId;
                  sentStickerInfo = { id: targetStickerId, ok: true, async: true };
                  void sendStickerV2(key, targetStickerId, {
                    replyToMessageId: null,
                    atUserId: null
                  }).then(() => {
                    log(`[reserved2] 工具附带表情发送成功 ${key}: ${targetStickerId}`);
                    appendActivity(`${key} [reserved2] 附带表情发送成功：${targetStickerId}`);
                  }).catch((stkErr) => {
                    log(`[reserved2] 工具附带表情发送失败 ${key} (${targetStickerId}):`, stkErr?.message ?? stkErr);
                  });
                }
              } catch (stickerErr) {
                log(`[reserved2] 表情装配异常（消息已发出，不影响结果）: ${stickerErr?.message ?? stickerErr}`);
              }

              saveSocialV2State();
              log(`[reserved2] 工具统一发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条${sentStickerInfo?.ok ? ' + 附带表情(后台)' : ''}`);
              appendActivity(`${key} [reserved2] 工具统一发送：成功 ${sentMessages.length}/${messages.length} 条${sentStickerInfo?.ok ? ' + 表情' : ''}`);
              if (sentMessages.length > 0) scheduleReplyCheckV2(key);
              const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
              const spaceWarn = findCjkSpaceWarning(messages);
              const splitWarn = findSplitBoundaryWarning(messages);
              sendJson({
                ok: true,
                key,
                sent: sentMessages.length,
                failed: messages.length - sentMessages.length,
                delays,
                quoted: quotedInfo,
                sticker: sentStickerInfo,
                ...(burstHint ? { hint: burstHint } : {}),
                ...(spaceWarn ? { warn: spaceWarn } : {}),
                ...(splitWarn ? { splitWarn } : {})
              });
            } catch (error) {
              if (error?.sent?.length) {
                recordSentMessagesV2(key, error.sent);
                log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
              }
              // 失败/未发出的消息回滚预占的发送额度，避免假 429；
              // 若回执状态为 unknown（可能已发出），保留 1 条占位并明示模型严禁换词重发防双发。
              const isUnknown = error?.delivery === 'unknown';
              const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
              const failedCount = Math.max(0, totalItems - sentCount - (isUnknown ? 1 : 0));
              for (let i = 0; i < failedCount; i++) {
                const idx = st.sendTimes.indexOf(now);
                if (idx >= 0) st.sendTimes.splice(idx, 1);
              }
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              saveSocialV2State();
              sendJson({
                ok: false,
                delivery: error?.delivery || 'not-sent',
                error: error?.message ?? String(error),
                ...(isUnknown ? { hint: '发送回执未知（消息可能已经发出），已锁定 120 秒防重复发送，严禁换词或自动重发。' } : {}),
              }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-poke', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return; }
            if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：qq_send_poke' }, 403); return; }
            if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
              return;
            }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
            if (botPermissions) {
              const perm = botPermissions.checkAction({ action: 'sendPoke', groupId: kind === 'group' ? String(id) : '', role: (kind === 'private' && cfg.ownerQQ && String(id) === String(cfg.ownerQQ)) ? 'owner' : 'member' });
              if (!perm.allowed) { sendJson({ ok: false, error: perm.reason || '动作权限策略已禁止拍一拍' }, 403); return; }
              const cd = botPermissions.checkPokeCooldown(kind === 'group' ? String(id) : key);
              if (!cd.allowed) { sendJson({ ok: false, error: cd.reason }, 429); return; }
            }
            if (kind === 'group' && !targetUserId) {
              sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
              return;
            }
            if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
              sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
              return;
            }
            // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
            if (kind === 'group') {
              const memberError = await assertGroupMember(id, targetUserId);
              if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
            }
            const st = getSocialV2State(key);
            const sendCfg = cfg.socialV2?.send ?? {};
            const now = Date.now();
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
            // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
            const sendGuard = captureSendGuard(key);
            try {
              sendGuard();
              if (shouldBlockSilentReply(key)) {
                const blocked = new Error('静默模式已开启，当前不允许拍一拍');
                blocked.statusCode = 403;
                throw blocked;
              }
              const actionOpts = {
                chatKey: key,
                groupId: kind === 'group' ? String(id) : '',
                role: (kind === 'private' && cfg.ownerQQ && String(id) === String(cfg.ownerQQ)) ? 'owner' : 'member',
              };
              if (kind === 'group') {
                await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) }, actionOpts);
              } else {
                // 私聊拍一拍：send_poke 自动路由到当前私聊对象
                await bot.raw('send_poke', { user_id: id }, actionOpts);
              }
              botPermissions?.recordPoke?.(kind === 'group' ? String(id) : key);
              st.lastActionAt = now;
              st.lastAiReplyAt = now;
              st.wakeConfig.noActionCount = 0;
              const pokeText = kind === 'group'
                ? `[拍一拍] 我拍了拍 ${targetUserId}`
                : '[拍一拍] 我拍了拍你';
              st.recentMessages.push({
                messageId: null,
                sender: '我',
                text: pokeText,
                plain: pokeText,
                tail: pokeText,
                kind: 'poke',
                quoteTargetIsSelf: false,
                isOwner: true,
                ownerLabel: '我',
                isSelf: true,
                media: [],
                hasMedia: false,
                forwardIds: [],
                hasForward: false,
                poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
                time: Date.now()
              });
              const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
              if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
              st.preSleepWaitSatisfiedAt = 0;
              st.preSleepWaitObservedAt = 0;
              st.preSleepWaitAccumMs = 0;
              saveSocialV2State();
              log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
              appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
              sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
            } catch (error) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
              sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
            }
            return;
          }
        } });

  const EMOJI_LIKE_ALIASES = {
    like: '76', '赞': '76', '点赞': '76', '棒': '76', '👍': '76',
    heart: '66', love: '66', '爱心': '66', '心': '66', '❤️': '66', '❤': '66',
    '比心': '319',
    laugh: '182', lol: '182', '笑哭': '182', '😂': '182', '哈哈': '182',
    '抱抱': '49', '拥抱': '49',
    '吃瓜': '269',
    '震惊': '110', '惊讶': '110',
    '害羞': '20',
    '酷': '16', '墨镜': '16',
    '加油': '307',
    '666': '297',
    '玫瑰': '63', '花': '63',
    '哭': '5', '呜呜': '5',
  };

  add({ method: 'POST', path: '/api/socialV2/emoji-like', desc: '为指定最近消息贴上或取消 QQ 表情回应',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const rawMsgRef = String(body.messageId ?? '').trim();
            const rawEmoji = String(body.emojiId ?? '').trim();
            const setFlag = body.set !== false;
            if (!key || !rawMsgRef || !rawEmoji) {
              sendJson({ ok: false, error: 'key、messageId 和 emojiId 不能为空' }, 400);
              return;
            }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式贴表情回应必须携带 agent token' }, 403); return; }
            if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (!v2ToolEnabled('emojiLike')) { sendJson({ ok: false, error: '工具未启用：qq_emoji_like' }, 403); return; }
            if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能贴表情回应' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
              return;
            }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许贴表情回应' }, 403); return; }
            if (botPermissions) {
              const perm = botPermissions.checkAction({ action: 'emojiLike', groupId: kind === 'group' ? String(id) : '', role: (kind === 'private' && cfg.ownerQQ && String(id) === String(cfg.ownerQQ)) ? 'owner' : 'member' });
              if (!perm.allowed) { sendJson({ ok: false, error: perm.reason || '动作权限策略已禁止贴表情回应' }, 403); return; }
            }
            const mappedEmoji = EMOJI_LIKE_ALIASES[rawEmoji.toLowerCase()] || EMOJI_LIKE_ALIASES[rawEmoji] || rawEmoji;
            if (!/^\d{1,6}$/.test(mappedEmoji)) {
              sendJson({ ok: false, error: `不支持的 emojiId「${rawEmoji}」，请传常用表情词（如 赞/爱心/笑哭/吃瓜/比心/抱抱）或 QQ 数字表情 ID` }, 400);
              return;
            }
            const st = getSocialV2State(key);
            const pool = [...(Array.isArray(st.unread) ? st.unread : []), ...(Array.isArray(st.recentMessages) ? st.recentMessages : [])];
            const matchedMsg = pool.find((m) => m && (String(m.messageId || '') === rawMsgRef || String(m.seq || '') === rawMsgRef));
            const resolvedMsgId = matchedMsg?.messageId ? String(matchedMsg.messageId) : '';
            if (!resolvedMsgId) {
              sendJson({ ok: false, error: '该 messageId 不在当前会话最近可见消息中，或该消息无真实 QQ messageId，拒绝跨会话贴表情' }, 404);
              return;
            }
            const sendCfg = cfg.socialV2?.send ?? {};
            const now = Date.now();
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '操作频率超限，请稍后再试' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sendGuard = captureSendGuard(key);
            try {
              sendGuard();
              if (shouldBlockSilentReply(key)) {
                const blocked = new Error('静默模式已开启，当前不允许贴表情回应');
                blocked.statusCode = 403;
                throw blocked;
              }
              await bot.raw('set_msg_emoji_like', {
                message_id: Number.isSafeInteger(Number(resolvedMsgId)) ? Number(resolvedMsgId) : resolvedMsgId,
                emoji_id: mappedEmoji,
                set: setFlag
              }, {
                chatKey: key,
                groupId: kind === 'group' ? String(id) : '',
                role: (kind === 'private' && cfg.ownerQQ && String(id) === String(cfg.ownerQQ)) ? 'owner' : 'member',
              });
              st.lastActionAt = now;
              st.wakeConfig.noActionCount = 0;
              saveSocialV2State();
              log(`[reserved2] 工具贴表情回应 ${key}: msg=${resolvedMsgId}, emoji=${mappedEmoji}, set=${setFlag}`);
              appendActivity(`${key} [reserved2] 工具贴表情回应：msg=${resolvedMsgId} emoji=${mappedEmoji}${setFlag ? '' : '（取消）'}`);
              sendJson({ ok: true, key, messageId: resolvedMsgId, emojiId: mappedEmoji, set: setFlag });
            } catch (error) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              log(`[reserved2] 工具贴表情回应失败 ${key}:`, error?.message ?? error);
              sendJson({ ok: false, error: `贴表情回应失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/bot-peers', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({
              ok: true,
              config: cfg.botPeers || {
                enabled: true,
                botUins: ['0000000000'],
                turnRange: [1, 5],
                cooldownMs: 900000,
                resetOnHuman: true
              },
              summary: botPeerTracker.getSummary()
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/bot-peers', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);

            const enabled = body.enabled !== false;
            let botUins = Array.isArray(body.botUins)
              ? body.botUins.map(String).map((s) => s.trim()).filter(Boolean)
              : (typeof body.botUins === 'string'
                ? body.botUins.split(/[,，\r\n\s]+/).map((s) => s.trim()).filter(Boolean)
                : ['0000000000']);
            if (!botUins.length) botUins = ['0000000000'];

            const minTurns = Math.max(1, Number(body.turnRange?.[0] ?? body.minTurns) || 1);
            const maxTurns = Math.max(minTurns, Number(body.turnRange?.[1] ?? body.maxTurns) || 5);
            const cooldownMs = Math.max(1000, Number(body.cooldownMs ?? (Number(body.cooldownSec) * 1000)) || 900000);
            const resetOnHuman = body.resetOnHuman !== false;

            const updated = {
              enabled,
              botUins,
              turnRange: [minTurns, maxTurns],
              cooldownMs,
              resetOnHuman
            };

            cfg.botPeers = updated;
            file.botPeers = updated;
            atomicWriteJson(configFile, file);

            log(`[bot-peers] 控制台已更新同伴机器人限制配置：${JSON.stringify(updated)}`);
            sendJson({ ok: true, config: updated, summary: botPeerTracker.getSummary() });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/wait', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
              sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
              return;
            }
            const replyWait = body.purpose === 'reply';
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未启用：qq_wait_for_messages' }, 403); return; }
            if (socialV2.paused) {
              const st = getSocialV2State(key);
              sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length });
              return;
            }
            const waitCfg = cfg.socialV2?.wait ?? {};
            const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
            const defaultMs = Number(waitCfg.defaultMs) || 30000;
            const minMs = Math.max(100, Number(waitCfg.minMs) || 5000);
            const maxMs = Math.max(minMs, Number(waitCfg.maxMs) || 600000);
            const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
            const st = getSocialV2State(key);
            // 同一会话只允许一个长轮询等待，避免并发挂起耗尽 HTTP handler。
            // 租约按**归一后的** key 记账：`group:0123` 与 `group:123` 是同一个会话，
            // 用原始 key 会给出两个租约槽（同一会话并发多个 5~10 分钟等待、互相踩水位）。
            // 租约过期则视为残留（handler 异常退出没清干净），允许接管而不是永久 429。
            const leaseKey = canonicalV2Key(key) ?? key;
            if (activeWaits.has(leaseKey) && Date.now() - activeWaits.get(leaseKey) < ACTIVE_WAIT_LEASE_MS) {
              sendJson({ ok: false, error: '该会话已有一个等待中的 qq_wait_for_messages，请等待它结束' }, 429);
              return;
            }
            const leaseStamp = Date.now();
            activeWaits.set(leaseKey, leaseStamp);
            let interrupted = false;
            let interruptReason = null;
            let interruptMsg = null;
            const interruptWait = (r, m) => {
              interrupted = true;
              interruptReason = r;
              interruptMsg = m;
            };
            activeWaitControllers.set(leaseKey, { interrupt: interruptWait, stamp: leaseStamp });
            // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
            const finishWait = () => {
              if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey);
              if (activeWaitControllers.get(leaseKey)?.stamp === leaseStamp) activeWaitControllers.delete(leaseKey);
            };
            req.on('close', finishWait);
            // 响应关闭也兜底清租约：handler 中途抛错时由外层 catch 回一个 JSON，
            // 那条路径不会经过下面的 finishWait()，会留下 15 分钟的假 429。
            res.on('close', finishWait);
            const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
            const suggestedQuietMs = Math.max(suggestQuietMsV2(st), minQuietAfterNewMs);
            const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
            // 收到新消息后至少再等 minQuietAfterNewMs（默认 10 秒），防止抢话；
            // 即使 AI 传了 quietMs=0，也会被抬升到最小静默窗口。
            // 同时给 quietMs 加上限，避免被模型/群友诱导导致 HTTP handler 长时间挂起。
            const maxQuietMs = Math.max(minQuietAfterNewMs, Math.min(120000, Number(waitCfg.maxMs) || 600000));
            const quietMs = Math.min(maxQuietMs, Math.max(minQuietAfterNewMs, Math.round(rawQuietMs) || 0));
            if (st.pendingWakeTimer) {
              clearTimeout(st.pendingWakeTimer);
              st.pendingWakeTimer = null;
            }
            cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
            // A reply wait must also include messages received while the model
            // was reading/thinking after its snapshot, before this HTTP request.
            const requestSeq = st.lastUnreadSeq || 0;
            const baseline = replyWait && (v2ToolEnabled('getUnread') || v2ToolEnabled('getRecent')) ? readThroughSeqV2(st) : requestSeq;
            const start = Date.now();
            let arrived = false;
            let lastNewAt = 0;
            let aborted = false;
            req.on('close', () => { aborted = true; });

            // ── 抢占检查：启动时若已经有未读的高优先级指令（点歌/@哈基米/主人），绝不进入挂起（仅限近期消息，跳过陈旧未读防止重启后死锁） ──
            const watermarkBeforeWait = readThroughSeqV2(st);
            const preemptWindowMs = Math.max(1, Number(cfg.socialV2?.wake?.staleChatMinutes) || 10) * 60_000;
            const preemptCutoff = Date.now() - preemptWindowMs;
            const unreadPreemptList = (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > watermarkBeforeWait && (!Number(m.time) || Number(m.time) >= preemptCutoff) && isHighPriorityPreemptMessage(m, undefined, key));
            if (unreadPreemptList.length > 0) {
              log(`[reserved2] ${key} qq_wait_for_messages 启动时检测到已有未读高优先级指令（点歌/@哈基米/主人），立即抢占返回，不进入挂起等待`);
              arrived = true;
              interrupted = true;
            }
            if (replyWait) {
              const incomingAt = () => {
                const value = Number(st.lastIncomingAt);
                return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
              };
              lastNewAt = incomingAt();
              let observedSeq = st.lastUnreadSeq || 0;
              // Batch delay and model reading time already count towards quiet.
              // New arrivals restart quiet, but timeoutMs remains a hard budget.
              while (!aborted && !interrupted && Date.now() - start < timeoutMs) {
                if ((st.lastUnreadSeq || 0) !== observedSeq) {
                  observedSeq = st.lastUnreadSeq || 0;
                  lastNewAt = incomingAt();
                  const checkArrivals = (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > baseline);
                  if (checkArrivals.some((m) => isHighPriorityPreemptMessage(m, undefined, key))) {
                    log(`[reserved2] ${key} qq_wait_for_messages(purpose=reply) 检测到高优先级抢占消息，立即跳出`);
                    interrupted = true;
                    break;
                  }
                }
                const remaining = quietMs - (Date.now() - lastNewAt);
                if (remaining <= 0) break;
                await sleep(Math.max(1, Math.min(100, remaining, timeoutMs - (Date.now() - start))));
              }
              // A message may arrive during the final sleep, exactly at timeout.
              // Its timestamp must still invalidate the previous quiet window.
              lastNewAt = incomingAt();
              arrived = (st.lastUnreadSeq || 0) > baseline || interrupted;
            } else {
              while (Date.now() - start < timeoutMs && !aborted && !interrupted) {
                let nowSeq = st.lastUnreadSeq || 0;
                if (interrupted) {
                  arrived = true;
                  break;
                }
                if (nowSeq > baseline) {
                  const newArrivals = (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > baseline);
                  if (newArrivals.some((m) => isHighPriorityPreemptMessage(m, undefined, key))) {
                    log(`[reserved2] ${key} qq_wait_for_messages 检测到高优先级指令（点歌/@哈基米/主人），立即抢占打断等待（跳过 minNewMessages=${minNew} 与 quietMs）`);
                    arrived = true;
                    interrupted = true;
                    break;
                  }
                  if (nowSeq - baseline >= minNew) {
                    arrived = true;
                    lastNewAt = Date.now();
                    // 已等到新消息：继续等到“最后一条新消息之后 quietMs 内不再有新消息”再返回。
                    // 这里不再受原始 timeoutMs 限制，确保对方可能连续发消息时不会抢话。
                    while (Date.now() - lastNewAt < quietMs && Date.now() - start < timeoutMs + maxQuietMs + 5000 && !aborted && !interrupted) {
                      if ((st.lastUnreadSeq || 0) > nowSeq) {
                        nowSeq = st.lastUnreadSeq || 0;
                        lastNewAt = Date.now();
                        const checkArrivals = (st.unread || []).filter((m) => m && !m.isSelf && (m.seq || 0) > baseline);
                        if (checkArrivals.some((m) => isHighPriorityPreemptMessage(m, undefined, key))) {
                          log(`[reserved2] ${key} qq_wait_for_messages 在静默期间收到高优先级抢占消息，立即结束等待`);
                          interrupted = true;
                          break;
                        }
                      }
                      await sleep(200);
                    }
                    break;
                  }
                }
                await sleep(200);
              }
            }
            const waitedMs = Date.now() - start;
            if (socialV2.conversations.get(canonicalV2Key(key)) !== st ||
                (req.headers['x-agent-token'] && (live.currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
                  || !agentTokenOk(key, req.headers['x-agent-token']) || !v2SessionAllowed(key) || !v2ToolEnabled('waitMessages')))) {
              finishWait();
              sendJson({ ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' }, 403);
              return;
            }
            const preSleepWaitMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 45000);
            // 闸门状态只算一次：既用于 preSleepWaitRemainingMs，也用于下面直接告诉模型"现在能不能收尾"。
            const preSleepBlocked = preSleepWaitBlockedV2(st, key);
            const preSleepRemainingMs = preSleepBlocked
              ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
              : 0;
            // 这次等待「算不算沉睡前观察」：闸门只认单次 timeoutMs ≥ 观察窗口的调用。
            // 实测踩过：模型用 timeoutMs=90000 等了 90 秒，以为完成了观察，结果闸门不认，
            // 只能再补一次 180 秒 —— 白花一轮。所以要在返回里把这件事说破，而不是让它自己悟。
            const preSleepCountsAsObservation = !replyWait && timeoutMs >= preSleepWaitMs;
            const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
            // 判断这次等待是否是“沉睡前观察尝试”：AI 明确请求等满观察窗口（默认 5 分钟）。
            // 只有这种尝试里等到新消息，才会把“已观察并看到新消息”标记下来，允许 AI 看过新消息后直接决定不参与并沉睡。
            const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
            // 只有“没等到新消息且总时长达到观察窗口”或“最后一条新消息之后安静满了观察窗口”才算满足沉睡前等待；
            // 不能因为总时长到了但最后一条消息才刚过 10 秒就误判满足。
            const preSleepSatisfiedNow = !replyWait && (!arrived
              ? waitedMs >= preSleepWaitMs
              : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
            if (preSleepSatisfiedNow) {
              st.preSleepWaitSatisfiedAt = Date.now();
              st.preSleepWaitObservedAt = 0;
              st.preSleepWaitAccumMs = 0;
            } else if (!replyWait && !arrived) {
              // 短等待不累计：必须单次等满观察窗口（或实际安静时间已足够时由 preSleepWaitBlockedV2 放行）
              st.preSleepWaitAccumMs = 0;
            } else if (!replyWait) {
              // 等待期间有新消息：
              // - 如果这是一次 5 分钟沉睡前观察尝试，则标记“已观察”，AI 看过 newMessages 后可自行决定是否参与；
              // - 否则只清空累计，不算完成沉睡前观察。
              if (preSleepAttempt) {
                st.preSleepWaitObservedAt = Date.now();
              }
              st.preSleepWaitAccumMs = 0;
            }
            if (!replyWait) saveSocialV2State();
            // Each buffer is governed by its own tool switch: the unread buffer by
            // getUnread, the recent buffer by getRecent. A disabled switch must not leak
            // through either newMessages or the watermark, so the buffer is dropped
            // before arrival is judged -- not filtered afterwards.
            const history = replyWait
              ? [...(v2ToolEnabled('getUnread') ? st.unread : []),
                ...(v2ToolEnabled('getRecent') ? st.recentMessages : [])]
              : (Array.isArray(st.recentMessages) ? st.recentMessages : []);
            // ── 漏消息窗口（2026-10-18 修）──────────────────────────────────
            //
            // 旧实现按 `seq > baseline` 取"本次等待期间新到的"，而 baseline 对普通等待是
            // **请求开始时的 lastUnreadSeq**。于是「模型思考/发消息那几秒里到达的消息」
            // 永远落在窗口外：本次不返回、下次请求的 baseline 已经越过它们 ⇒ 既没展示给模型，
            // 也没进 readThroughSeq（连续游标）⇒ 水位从此卡死。
            // 实测：会话末段 readThroughSeq 钉在 185，可模型已经看过 205，
            // 之后每次等待都要多读一次 unread 才能收尾；期间有人 @ 也完全没进本回合。
            //
            // 现在按**已读过水位**取：凡是没有进入 readThroughSeq 的消息，一律补给它。
            // `arrived` 仍按 requestSeq 判（"有没有新动静"语义不变），所以等待不会变成忙轮询；
            // 只要这次确实返回了，返回的就是「从水位起连续的一段」，模型据此能正常推进水位。
            const watermarkAtRequest = readThroughSeqV2(st);
            const pendingFloor = Math.min(baseline, watermarkAtRequest);
            const fullPending = [...new Map(history
              .filter((m) => m && !m.isSelf && (m.seq || 0) > pendingFloor)
              .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
            // 有上限：一次倒 30 条旧账会把上下文挤爆。**必须从最老的开始取**（连续，
            // 水位才推得动）；被截断时 partial=true，提示模型用 unread 工具续读。
            const waitCap = Math.min(50, Math.max(12, Number(cfg.socialV2?.context?.unreadLimit) || 30));
            const pending = fullPending.length > waitCap ? fullPending.slice(0, waitCap) : fullPending;
            const pendingTruncated = fullPending.length > pending.length;
            // `arrived` is recomputed against what this request may actually hand over,
            // so a suppressed buffer cannot report an arrival it is not allowed to show.
            const newMessages = replyWait ? pending : (arrived ? pending : []);
            const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
            const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
              : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
            const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
            finishWait();
            sendJson({
              ok: true,
              key,
              purpose: replyWait ? 'reply' : 'messages',
              arrived,
              interrupted,
              ...(interruptReason ? { interruptReason } : {}),
              ...(interruptMsg ? { systemNotice: interruptMsg } : {}),
              quiet: interrupted ? true : quiet,
              quietMs,
              suggestedQuietMs,
              speakerLikelyDone: interrupted ? true : quiet,
              lastMessageUnfinished: interrupted ? false : lastMessageUnfinished,
              timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
              waitedMs,
              preSleepWaitSatisfied: preSleepSatisfiedNow,
              preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
              // 补发被上限截断时告诉模型「还有更老的没给」，它才知道要用 unread(afterSeq=readThroughSeq) 续读。
              ...(pendingTruncated ? { partial: true } : {}),
              // A reply check has no sleep countdown; showing one here suggests
              // the model should complete sleep observation before its first reply.
              ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
              // ── 直接说「现在能不能收尾、该怎么收」 ────────────────────────────
              //
              // 为什么不能只给 preSleepWaitRemainingMs 让模型自己解读：实测它会用一次
              // timeoutMs=90000 的等待去凑 180 秒的观察窗口（闸门根本不认），然后再补一次 180 秒，
              // 白花一轮。这里把闸门的判断结果和**该发的参数**直接写给它，
              // 并且**只在闸门真的放行时**才说「可以收尾」——绝不诱导它提前设置潜水
              // （那会被桥接 400 拒绝，反而更慢）。
              ...(!replyWait ? {
                canSleepNow: !preSleepBlocked,
                countsAsObservation: preSleepCountsAsObservation,
                hint: preSleepBlocked
                  ? `还不能收尾：还需约 ${Math.ceil(preSleepRemainingMs / 1000)} 秒没有新消息。要完成沉睡前观察，请用 qq_wait_for_messages(timeoutMs=${preSleepWaitMs}) 一次等满——更短的 timeoutMs 不算观察，满足不了闸门（本次 ${Math.round(timeoutMs)}ms ${preSleepCountsAsObservation ? '达标' : '不达标'}）。`
                  : '现在可以直接收尾：qq_mark_read(throughSeq=已读水位) 或 qq_set_wake_config(throughSeq=已读水位, config=…)。不用再等一轮。'
              } : {}),
              newMessages,
              ...(typeof collectUnseenSpeakerHints === 'function' ? (() => { const h = collectUnseenSpeakerHints(key, newMessages); return h ? { speakerHints: h } : {}; })() : {}),
              readThroughSeq,
              unreadCount: st.unread.length
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/tool-log', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            sendJson({ ok: true, entries: readToolLog(limit) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/tool-log/clear', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
            try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
            log('控制台：工具调用日志已清空');
            sendJson({ ok: true });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/feedback', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, entries: readFeedbackEntries() });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/feedback-clear', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
            atomicWriteJson(FEEDBACK_FILE, []);
            log('控制台：清空 AI 反馈');
            sendJson({ ok: true });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/feedback', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
            const rawMessage = String(body.message ?? '').trim();
            if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：qq_report_feedback' }, 403); return; }
            // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
            const fNow = Date.now();
            const fTimes = feedbackTimes.get(key) || [];
            const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
            const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
            if (fRecentMinute >= 5 || fRecentHour >= 20) {
              sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
              return;
            }
            fTimes.push(fNow);
            feedbackTimes.set(key, fTimes.slice(-100));
            const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
            const message = truncateText(rawMessage, maxLength);
            appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
            log(`[reserved2] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
            appendActivity(`${key} [reserved2] AI 反馈 [${level}]：${message.slice(0, 80)}`);
            if (cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && cfg.ownerQQ) {
              log(`[reserved2] 错误级反馈，可通知 owner ${cfg.ownerQQ}（当前仅记录日志）`);
            }
            sendJson({ ok: true, key, level, message });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/my-recent', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getMyRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_my_recent_messages' }, 403); return; }
            const st = getSocialV2State(key);
            const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
            sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
            return;
          }
        } });

  for (const sendPath of ['/api/send/group', '/api/send/private', '/api/send/reply']) {
    add({ method: 'POST', path: sendPath, desc: 'MCP 发送 QQ 消息/回复',
          handler: async ({ live, url, sendJson, readBody }) => {
            const body = await readBody();
            const token = String(body.token ?? '').trim();
            const isPrivate = url.pathname === '/api/send/private';
            const isReply = url.pathname === '/api/send/reply';
            const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
            const message = unquoteJsonString(String(body.message ?? '').trim());
            const replyToMessageId = body.replyToMessageId;
            const atUserId = body.atUserId ?? null;
            const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
            if (live.currentMode === 'chat' || live.currentMode === 'reserved') {
              sendJson({ ok: false, error: '发送工具仅限 closed-agent / reserved2 模式使用' }, 403);
              return;
            }
            if (socialV2.paused && token) {
              sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
              return;
            }
            if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return; }
            if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
            if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
              sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
              return;
            }
            if (live.currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            if (token && !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
            if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
            const quoteToolEnabled = v2ToolEnabled('quoteReply');
            const atToolEnabled = v2ToolEnabled('atMention');
            if (token && atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '' && !atToolEnabled) {
              sendJson({ ok: false, error: '工具特性已关闭：群内 @ 群友（atMention）' }, 403);
              return;
            }
            if (token && replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !quoteToolEnabled) {
              sendJson({ ok: false, error: '工具特性已关闭：引用回复消息（quoteReply）' }, 403);
              return;
            }
            if (shouldBlockSilentReply(key)) {
              sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
              return;
            }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
              sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
              return;
            }
            const st = getSocialV2State(key);
            const preSendGuard = live.currentMode === 'reserved2'
              ? applyPreSendGuardResponse(key, st, { replyToMessageId, atUserId, allowAutoQuote: !isReply && quoteToolEnabled, replyText: message }, sendJson)
              : null;
            if (preSendGuard?.intercepted) return;
            let quotedInfo = null;
            const isExplicitReply = replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '';
            let actualReplyToMessageId = isExplicitReply ? replyToMessageId : (preSendGuard?.autoReplyToMessageId ?? null);
            if (actualReplyToMessageId !== undefined && actualReplyToMessageId !== null && String(actualReplyToMessageId).trim() !== '') {
              const resolved = await resolveReplyTargetV2(st, kind, id, String(actualReplyToMessageId).trim());
              if (!resolved) {
                if (isExplicitReply) {
                  sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
                  return;
                }
                actualReplyToMessageId = null;
              } else {
                quotedInfo = resolved.info;
                actualReplyToMessageId = resolved.messageId;
              }
            }
            const sendCfg = cfg.socialV2?.send ?? {};
            const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
            if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return; }
            if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
            const now = Date.now();
            try {
              const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
              const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
              const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
              const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
              const isSingFollowup = !!(st.lastSingAt && (now - st.lastSingAt < 180000));
              if (!isSingFollowup) {
                if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              } else {
                const followupMaxPerMinute = Math.max(maxPerMinute, 15);
                if (followupMaxPerMinute > 0 && recentMinute + 1 > followupMaxPerMinute) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              }
              st.sendTimes.push(now);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              const sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
              recordSentMessagesV2(key, sentMessages);
              st.lastAiReplyAt = now;
              st.lastActionAt = now;
              st.wakeConfig.noActionCount = 0;

              let autoStkId = body.stickerId || null;
              if (!autoStkId && cfg.socialV2?.sticker?.autoMatchEmotion !== false && stickerEnabled()) {
                const matchedStk = matchStickerByEmotion(message);
                const rawProb = Number(cfg.socialV2?.sticker?.autoMatchProb);
                const matchProb = Number.isFinite(rawProb) ? rawProb : 0.25;
                if (matchedStk && Math.random() < matchProb) {
                  autoStkId = matchedStk.id;
                  log(`[sticker-emotion] /api/send 自动匹配到情绪表情 [${matchedStk.emotion}]: ${matchedStk.desc}`);
                }
              }
              if (autoStkId) {
                void sendStickerV2(key, autoStkId).catch((stkErr) => {
                  log(`[send] 附带表情失败:`, stkErr?.message ?? stkErr);
                });
              }

              saveSocialV2State();
              log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 条`);
              appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 条：${message.slice(0, 80)}`);
              if (sentMessages.length > 0) scheduleReplyCheckV2(key);
              sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo });
            } catch (error) {
              if (error?.sent?.length) {
                recordSentMessagesV2(key, error.sent);
                log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
              }
              const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
              const failedCount = Math.max(0, 1 - sentCount);
              for (let i = 0; i < failedCount; i++) {
                const idx = st.sendTimes.indexOf(now);
                if (idx >= 0) st.sendTimes.splice(idx, 1);
              }
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              saveSocialV2State();
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
          } });

  add({ method: 'POST', path: '/api/socialV2/block-member', desc: '自主拉黑恶意辱骂或明确逐客的群成员',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const userId = String(body.userId ?? '').trim();
            const category = String(body.category ?? 'abuse').trim() === 'reject_chat' ? 'reject_chat' : 'abuse';
            const reasonRaw = String(body.reason ?? '').trim();
            const excerpt = String(body.excerpt ?? '').trim().slice(0, 160);
            if (!key || !userId) {
              sendJson({ ok: false, error: 'key 和 userId 不能为空' }, 400);
              return;
            }
            if (live.currentMode !== 'reserved2') {
              sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
              return;
            }
            if (!req.headers['x-agent-token']) {
              sendJson({ ok: false, error: 'reserved2 模式调用必须携带 agent token' }, 403);
              return;
            }
            if (!agentTokenOk(key, req.headers['x-agent-token'])) {
              sendJson({ ok: false, error: 'agent token 无效' }, 403);
              return;
            }
            if (!v2SessionAllowed(key)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            if (!v2ToolEnabled('blockMember')) {
              sendJson({ ok: false, error: '工具未启用：qq_block_member' }, 403);
              return;
            }
            if (cfg.security?.autoBlock === false) {
              sendJson({ ok: false, error: '管理员已在控制台关闭自动屏蔽功能' }, 403);
              return;
            }
            const keyMatch = /^group:(\d+)$/.exec(key);
            if (!keyMatch) {
              sendJson({ ok: false, error: '仅群聊会话（group:群号）支持屏蔽群成员' }, 400);
              return;
            }
            if (!/^\d+$/.test(userId)) {
              sendJson({ ok: false, error: 'userId 必须是合法的 QQ 号数字' }, 400);
              return;
            }
            const st = getSocialV2State(key);
            const recentMsgs = [...(st.unread || []), ...(st.recentMessages || [])];
            const matchedMsg = [...recentMsgs].reverse().find((m) => m && !m.isSelf && String(m.userId || '') === userId);
            if (!matchedMsg) {
              sendJson({ ok: false, error: '该 QQ 最近未在本群发言，拒绝越界屏蔽' }, 403);
              return;
            }
            if (typeof blockGroupMemberAndSync !== 'function') {
              sendJson({ ok: false, error: '屏蔽处理器未初始化' }, 500);
              return;
            }
            const reason = reasonRaw || (category === 'reject_chat' ? '直言要求不要和他说话' : '明显辱骂');
            const finalExcerpt = excerpt || String(matchedMsg.plain || matchedMsg.text || '').slice(0, 120);
            const result = blockGroupMemberAndSync({
              userId,
              nickname: String(matchedMsg.sender || userId),
              groupId: keyMatch[1],
              category,
              reason,
              source: 'auto-ai',
              excerpt: finalExcerpt
            });
            if (!result?.ok) {
              sendJson({ ok: false, error: result?.error || '屏蔽失败' }, 403);
              return;
            }
            sendJson({
              ok: true,
              key,
              userId,
              alreadyBlocked: Boolean(result.alreadyBlocked),
              message: result.alreadyBlocked
                ? `成员 ${userId} 已在屏蔽名单中`
                : `已将 ${matchedMsg.sender || userId}（${userId}）加入屏蔽名单，已通知主人并同步控制台。`
            });
            return;
          }
        } });
  }
}

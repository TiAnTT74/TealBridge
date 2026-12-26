// src/message-pipeline.js
// QQ 消息主处理（handleIncoming）与 DSH 事件流泵（pumpMux）—— 2026-11-09 从 bridge.js main() 抽离。
//
// 用法：bridge.js 在 bot 创建之后调用 createHandleIncoming(deps) / createPumpMux(deps)，
// 传入 118 / 77 个稳定依赖（函数/const，解构）与一个 live 对象（可变绑定 getter/setter，
// 访问时取当刻值，写回时落到原变量）。函数体逐字保留，行为不变。

export function createHandleIncoming(deps) {
  const { edition = 'agy', ownerCommands = null, DIRECTION_HINT, DSH_CONTROL_TIMEOUT_MS, MAX_MEDIA_STORE_PER_KEY, QUEUE_HINT_COOLDOWN_MS, QUEUE_MAX, ROOT, SENSITIVE_RE, SILENT_MARKER, SPACE_SPLIT_HINT, STATE_DIR, antigravityCli, api, appendActivity, appendOwnerGameNote, appendRecentMessage, appendSocialV2Message, appendSummary, attachMindAndMemoryContext, auditAndSend, blockGroupMemberAndSync, bot, botPeerTracker, buildContextBlock, cancelPendingEntry, cancelSocialTimers, clearAllSocialV2Timers, clearSocialV2Timers, collectors, convKey, currentRoleHint, deliverPrompt, detectAutoBlockTrigger, detectExternalCharacter, drainPromptQueue, drawJobs, enhanceDrawPromptDetailed, enqueueForRetry, ensureSession, enterActive, evaluateWakeTriggerV2, extractDouyinUrl, extractForwardIds, extractMediaFromSegments, feedStyleWindow, fetchCharacterArt, fetchDouyinContent, fetchOneBotImage, fetchOneBotVideo, fetchSearchBalance, fetchXhsNote, forgetAgentToken, fs, geminiClient, getCharacterLora, getSocialV2State, handlePendingAnswer, healthSnapshot, image, interruptActiveWaitV2, isCurrentSession, isDirectAddress, isDirectedAtAi, isGroupBlocked, isHighPriorityPreemptMessage, isMemberDenied, isPokemonGameOpen, isPokemonSessionActive, isQuoteTargetSelf, nudgePokemonHeartbeat, isSessionAllowedInCurrentMode, isSocialEnabled, jimengService, loadSearchConfig, localDrawService, flowService, log, markReadCalledKeys, maybeAutoCollectStickerV2, mdToPlain, mediaHintFor, messageAtSelf, messageMediaStore, mind, modeAllowed, modelAppliedSessions, openCodeGoLedger, path, pending, pendingSendToolCalls, pendingWakeKeys, queued, queuedHintAt, readRoleState, readThroughSeqV2, resolveGroupMemberName, resolveMediaList, resolveRefImageFromMessage, resolveReplyInfo, reverse, sanitizeRoleName, saveSocialV2State, saveState, scheduleProactiveCheckV2, scheduleSocialReply, scheduleWakeV2, extendWakeBatchIfActiveV2, seenForwardIds, segmentsToText, sendToQQ, sendToolSucceededSessions, sendWakePromptV2, sessionPromises, setupSleepTimerV2, shouldAuditKey, social, socialState, socialV2, styleExtractionCooldowns, styleWindows, toolCallNames, triggerActiveDurationExit, turnLeaseNoted, unblockGroupMemberAndSync, v2TurnStartAt, wakeConfigMissCount, wakeConfigUpdatedKeys, withLiveContext, withTimeout, writeRoleState, live } = deps;
  return async function handleIncoming(kind, id, event, cfg) {
      const key = convKey(kind, id);
      // 彻底屏蔽的群：在最前面静默丢弃。
      // 放在 modeAllowed 之前，是为了连「忽略未授权会话」这行日志都不产生 ——
      // 那个日志本身就是在提醒"她注意到了这个群"，用户要的是完全无视。
      // 不写活动日志、不进社交状态、不进记忆、不触发任何唤醒。
      if (kind === 'group' && isGroupBlocked(id, cfg)) {
        return;
      }
      if (deps.runtimeOps?.drainController?.isDraining?.()) {
        return;
      }
      if (!modeAllowed(key, kind, id, cfg, live.currentMode)) {
        log(`忽略未授权会话 ${key}（当前模式 ${live.currentMode}，来自 ${event.user_id}）`);
        return;
      }
      // 成员级黑名单：整条消息直接丢弃，不进 AI 上下文、不触发唤醒、不算进社交消息池。
      // 管理员（ownerQQ）不受此名单约束，避免误配把自己静音。
      if (isMemberDenied(kind, event?.user_id ?? event?.sender?.user_id, cfg)) {
        log(`成员黑名单：丢弃 ${key} 中 ${event.user_id} 的消息`);
        return;
      }
      const resolveAtName = async (qq) => {
        // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
        if (kind !== 'group') return null;
        return resolveGroupMemberName(event.group_id, qq);
      };
      const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id);
      // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
      // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
      let textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply, messageId: event.message_id });
      let plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false, messageId: event.message_id });

      // 同伴机器人防对垒死锁与无限刷屏拦截（方案二）
      const senderId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      const botPeerCfg = cfg.botPeers || {};
      if (kind === 'group' && botPeerCfg.enabled !== false) {
        if (botPeerTracker.isBotPeer(senderId, botPeerCfg)) {
          if (botPeerTracker.isBotInCooldown(key, senderId, botPeerCfg)) {
            const s = botPeerTracker.getState(key);
            const remainSec = Math.ceil((s.inCooldownUntil - Date.now()) / 1000);
            log(`[bot-peers] 忽略同伴机器人 ${senderId} 消息（处于冷却期，剩余 ${remainSec}s）：${plainContent.slice(0, 40)}`);
            return;
          } else {
            botPeerTracker.onBotMessage(key, senderId, botPeerCfg, log);
          }
        } else if (senderId && senderId !== String(event?.self_id ?? '')) {
          // 真人群友发言：方案二即时重置
          botPeerTracker.onHumanMessage(key, botPeerCfg, log);
        }
      }
      const mediaList = extractMediaFromSegments(event.message ?? []);
      const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
      const seqRef = event.message_seq != null ? String(event.message_seq) : '';
      const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
      if (refsToStore.length > 0 && mediaList.length > 0) {
        let mediaByRef = messageMediaStore.get(key);
        if (!mediaByRef) {
          mediaByRef = new Map();
          messageMediaStore.set(key, mediaByRef);
        }
        for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
        // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
        while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
          const oldestKey = mediaByRef.keys().next().value;
          if (oldestKey === undefined) break;
          mediaByRef.delete(oldestKey);
        }
      }
      let selfImageDetected = false;
      if (geminiClient?.enabled) {
        // 1. 若含有抖音短视频链接，立即执行智能速读并将画面看点直接附加在消息后，让 AI 免工具直接“看懂”视频
        const douyinUrl = extractDouyinUrl(plainContent);
        if (douyinUrl) {
          try {
            const dyContent = await fetchDouyinContent(douyinUrl, { downloadTimeoutMs: 15000 }).catch(() => null);
            if (dyContent?.ok) {
              const dySummary = await geminiClient.summarizeDouyin(dyContent).catch(() => null);
              if (dySummary) {
                textContent += `\n${dySummary}`;
                plainContent += `\n${dySummary}`;
                log(`👁️ [Gemini双脑] 抖音短视频已自动解析入库: ${dyContent.title || douyinUrl}`);
                appendActivity(`👁️ [双脑协同] 抖音视频自动解析: ${(dyContent.title || douyinUrl).slice(0, 40)}`);
              }
            }
          } catch (err) {
            log(`[Gemini] 抖音解析异常: ${err?.message ?? err}`);
          }
        }

        // 2. 若含有 QQ 原生短视频，拉取视频内容并调用 Gemini 视觉速读，直接附加在消息后
        const videoMedia = mediaList.find((m) => m.kind === 'video');
        if (videoMedia) {
          try {
            const videoData = await fetchOneBotVideo(videoMedia).catch(() => null);
            if (videoData?.buffer) {
              const videoAnalysis = await geminiClient.analyzeVideo(videoData.buffer, videoData.mimeType, {
                prompt: '你是一个敏锐风趣、熟悉网络热梗与短视频的群聊观察员“哈基米”。这是QQ群友分享的原生短视频，请提炼其核心看点、发生了什么事情、主角动作、笑点或情绪氛围。用1~2句话精炼总结，直接输出看点，严禁客套。'
              }).catch(() => null);
              if (videoAnalysis) {
                const summaryText = `\n【QQ短视频·看点】\n👀 画面看点：${videoAnalysis}`;
                textContent += summaryText;
                plainContent += summaryText;
                log(`👁️ [Gemini双脑] QQ原生短视频已自动解析入库`);
                appendActivity(`👁️ [双脑协同] QQ视频自动解析: ${videoAnalysis.slice(0, 40)}`);
              }
            }
          } catch (err) {
            log(`[Gemini] QQ原生短视频解析异常: ${err?.message ?? err}`);
          }
        }

        // 3. 智能视觉速读与自拍/本尊大图识别（前台毫秒级速读，严格过滤表情包，仅大图照片唤醒）
        const imageMedia = mediaList.find((m) => m.kind === 'image') || mediaList.find((m) => m.kind === 'sticker');
        if (imageMedia) {
          try {
            const isExplicitSticker = imageMedia.kind === 'sticker' || imageMedia.subType === '1' || String(imageMedia.summary || '').includes('动画表情');
            const img = await fetchOneBotImage(imageMedia).catch(() => null);
            if (img?.buffer) {
              const selfDetectorPrompt = `用简短两行总结这张图片：
  【形式类型: 表情包/照片插画】
  【简要看点: 20字以内画面主要内容】`;

              const isCallToLook = kind === 'private' || isDirectedAtAi(plainContent) || (live.selfNickname && plainContent.toLowerCase().includes(live.selfNickname.toLowerCase())) || /哈基米/.test(plainContent);

              const analysis = await Promise.race([
                geminiClient.analyzeImage(img.buffer, img.mimeType, { prompt: selfDetectorPrompt, maxTokens: 100 }),
                new Promise((resolve) => setTimeout(() => resolve(null), 5000))
              ]).catch(() => null);

              if (analysis) {
                const isStickerType = isExplicitSticker || /【形式类型:\s*表情包】|形式类型[：:]\s*表情包/i.test(analysis);
                const lookMatch = /【简要看点:\s*([^】]+)】|简要看点[：:]\s*(.+)/i.exec(analysis);
                const lookDetail = (lookMatch ? (lookMatch[1] || lookMatch[2]) : analysis).trim().slice(0, 50);

                if (isCallToLook) {
                  const visualNote = `\n【画面视觉提示】：${kind === 'private' ? '对方' : '群友'}发送了一张${isStickerType ? '表情包' : '图片'}。画面看点：${lookDetail}`;
                  textContent += visualNote;
                  plainContent += visualNote;
                  log(`👁️ [图片速读] 解析: ${lookDetail}`);
                  appendActivity(`👁️ [图片速读] ${lookDetail.slice(0, 40)}`);
                } else {
                  // 普通群聊且未特意 @/呼叫看图：坚决不主动唤醒评价，保持安静！
                  log(`👁️ [Gemini双脑] 群聊图片未特意 @/呼叫哈基米看图，遵循铁律保持安静、不主动评价（看点: ${lookDetail}）`);
                }
              }
            }
          } catch (err) {
            log(`[Gemini] 图片视觉识别异常: ${err?.message ?? err}`);
          }
        }
      }
      // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
      // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
      const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id);
      if (!isSessionAllowedInCurrentMode(key)) return;
      if (!plainContent && !quoteTargetIsSelf && !selfImageDetected) return;
      const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
      // 群聊自动屏蔽：被明显辱骂或对方直言让机器人不要和他说话时，立即写入 deny.members、私聊通知管理员并同步控制台
      if (kind === 'group' && cfg.security?.autoBlock !== false && typeof detectAutoBlockTrigger === 'function' && typeof blockGroupMemberAndSync === 'function') {
        const senderQq = String(event?.user_id ?? event?.sender?.user_id ?? '');
        const ownerAltList = Array.isArray(cfg.ownerAltQQs) ? cfg.ownerAltQQs.map(String) : [];
        const isOwnerAny = isOwner || (senderQq && ownerAltList.includes(senderQq));
        const isPeerBot = Boolean(senderQq && botPeerTracker.isBotPeer(senderQq, cfg.botPeers || {}));
        if (!isOwnerAny && !isPeerBot && senderQq) {
          const stAuto = live.currentMode === 'reserved2' ? getSocialV2State(key) : null;
          const recentList = Array.isArray(stAuto?.recentMessages) ? stAuto.recentMessages : [];
          const lastRecent = recentList.length ? recentList[recentList.length - 1] : null;
          const recentlyAddressedBySelf = Boolean(
            lastRecent?.isSelf && (Date.now() - Number(lastRecent.time || 0) <= 90_000)
          );
          const autoHit = detectAutoBlockTrigger({
            plainText: plainContent,
            textContent,
            atSelf: messageAtSelf(event),
            quoteTargetIsSelf,
            selfNickname: live.selfNickname || '',
            isGroup: true,
            isOwner: isOwnerAny,
            isBotPeer: isPeerBot,
            recentlyAddressedBySelf
          });
          if (autoHit) {
            const senderName = String(event.sender?.card || event.sender?.nickname || senderQq).trim();
            blockGroupMemberAndSync({
              userId: senderQq,
              nickname: senderName,
              groupId: String(id),
              category: autoHit.category,
              reason: autoHit.reason,
              source: autoHit.source,
              excerpt: autoHit.excerpt
            });
            return;
          }
        }
      }
      const roleState = readRoleState();

      // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
      // 审批只有管理员消息会被消费；群友消息不能因为“审批挂起”而被吞掉，应继续走正常处理。
      const p = pending.get(key);
      if (p && (p.kind === 'question' || isOwner)) {
        await handlePendingAnswer(p, plainContent, key, isOwner);
        return;
      }

      // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
      if (roleState.mode === 'silent' && !isOwner) {
        appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
        log(`静默模式，忽略群友消息 ${key}`);
        return;
      }

      // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
      if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
        await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
        return;
      }

      // 本地优先 AI 绘图指令拦截：优先调度本地 RTX 5080 (SDXL)，免配额私密极速出图
      if (/^\/(?:画图|生图|即梦|抽卡|绘图|draw)\b/i.test(plainContent)) {
        const rawPrompt = plainContent.replace(/^\/(?:画图|生图|即梦|抽卡|绘图|draw)\s*/i, '').trim();
        if (!rawPrompt) {
          await sendToQQ(key, '🎨 AI 绘图工坊使用方式：\n/画图 [画面描述]\n例如：/画图 哈基米在海边吃西瓜\n支持指定三视图版本：\n/画图 大少女 哈基米在星空下唱歌\n/画图 Q版 哈基米在打瞌睡\n支持合照与特定人物：\n/画图 哈基米和群友在天台自拍合照');
          return;
        }
        if (!flowService?.enabled && !localDrawService.enabled && !jimengService.enabled) {
          await sendToQQ(key, edition === 'dsh'
            ? '⚠️ 本纯 DSH 精简版未接入生图引擎（生图功能已默认关闭）'
            : '⚠️ 生图功能当前已在控制台关闭（可在控制台 AI 创作工坊中随时一键开启 Google Flow / 本地 GPU / 即梦）');
          return;
        }
        if (!flowService?.enabled && !localDrawService.enabled && jimengService.enabled) {
          const perm = jimengService.checkPermission(event.user_id, isOwner, 'image');
          if (!perm.allowed) {
            await sendToQQ(key, `⚠️ 无法生成：${perm.reason}`);
            return;
          }
        }
        const isFlow = Boolean(flowService?.enabled);
        const engineName = isFlow
          ? `Google Flow (${flowService.model})`
          : (localDrawService.enabled ? '本地 RTX 5080 (Anima/Illustrious)' : '即梦 Seedream 4.6');
        await sendToQQ(key, `🎨 正在调度 ${engineName} 模型极速创作中，请稍候片刻～`);
        let version = 'young_girl';
        let cleanPrompt = rawPrompt;
        if (cfg.jimeng?.characterSubject) {
          if (cfg.jimeng.characterSubject.includes('成女')) version = 'teen_girl';
          else if (cfg.jimeng.characterSubject.includes('Q版')) version = 'chibi';
        }
        if (/大少女|御姐|知性|成女/.test(cleanPrompt)) {
          version = 'teen_girl';
          cleanPrompt = cleanPrompt.replace(/大少女|御姐|知性|成女/g, '').trim();
        } else if (/Q版|萌版|小表情|表情包/.test(cleanPrompt)) {
          version = 'chibi';
          cleanPrompt = cleanPrompt.replace(/Q版|萌版|小表情|表情包/g, '').trim();
        }

        let ratioMatch = /\b(1:1|9:16|16:9|3:4|4:3)\b/.exec(cleanPrompt);
        if (ratioMatch) {
          cleanPrompt = cleanPrompt.replace(/\b(1:1|9:16|16:9|3:4|4:3)\b/, '').trim();
        }

        const enhanced = isFlow ? null : await enhanceDrawPromptDetailed(cleanPrompt, {
          isSelf: /哈基米|哈基米|你自己|自拍|鲸鱼娘/.test(cleanPrompt) || !/(主人|猫|狗|风景|汽车)/.test(cleanPrompt),
          version,
          root: ROOT,
          geminiClient
        });
        const finalPrompt = isFlow
          ? cleanPrompt
          : ((typeof enhanced === 'string' && enhanced.length > 5) ? enhanced : (enhanced?.prompt || cleanPrompt));
        const naturalSentence = enhanced?.sentence || cleanPrompt;
        const ratio = ratioMatch ? ratioMatch[1] : (isFlow ? flowService.ratio : '9:16');

        // 提取群友/主人附带或引用的图片（“照着画”、“见图画图”支持）
        let externalRefImage = null;
        let refKind = 'self'; // 垫图来源：'user'=用户给的图 / 'external'=外部角色官方立绘 / 'self'=哈基米三视图（决定 IP-Adapter 分场景权重）
        if (Array.isArray(event.message)) {
          const imgSeg = event.message.find(s => s.type === 'image');
          if (imgSeg?.data?.url || imgSeg?.data?.file) {
            externalRefImage = imgSeg.data.url || imgSeg.data.file;
            refKind = 'user';
          }
        } else if (typeof event.raw_message === 'string') {
          const cqMatch = /\[CQ:image,[^\]]*?url=([^,\]]+)/.exec(event.raw_message);
          if (cqMatch) { externalRefImage = cqMatch[1]; refKind = 'user'; }
        }

        if (!externalRefImage && event.source?.id) {
          const mediaList = messageMediaStore.get(key)?.get(String(event.source.id));
          if (Array.isArray(mediaList) && mediaList.length > 0) {
            // messageMediaStore 的媒体对象字段是 kind（不是消息段的 type），写错永远取不到引用图
            const img = mediaList.find(m => m.kind === 'image' && (m.url || m.file));
            if (img) { externalRefImage = img.url || img.file; refKind = 'user'; }
          }
        }

        // 小红书分享链接垫图：「/画图 照着这篇笔记画 <xhs链接>」
        // 分享链接自带 xsec_token 匿名可开，抽首图当 IP-Adapter 参考图。
        if (!externalRefImage) {
          const xhsMatch = /(https?:\/\/(?:www\.xiaohongshu\.com\/discovery\/item\/[^>\s]+|xhslink\.com\/[^\s]+))/i.exec(plainContent);
          if (xhsMatch) {
            try {
              const note = await fetchXhsNote(xhsMatch[1], { cacheDir: path.join(STATE_DIR, 'xhs-cache'), maxImages: 1 });
              if (note.images.length) {
                externalRefImage = note.images[0];
                refKind = 'user';
                log(`[draw] 已从小红书笔记提取垫图: ${path.basename(externalRefImage)}`);
              }
            } catch (e) {
              log(`[draw] 小红书垫图提取失败: ${e?.message ?? e}`);
            }
          }
        }

        // 引用消息垫图：「回复一张图 + /画图 照着这张画」——取被引用消息里的原图
        if (!externalRefImage && Array.isArray(event.message)) {
          const replyId = event.message.find((s) => s?.type === 'reply')?.data?.id;
          if (replyId) {
            externalRefImage = await resolveRefImageFromMessage(key, replyId);
            if (externalRefImage) { refKind = 'user'; log(`[draw] 已从引用消息提取垫图: ${path.basename(externalRefImage)}`); }
          }
        }

        // 外部角色强制图生图：非 Flow 引擎预先抓立绘；Flow 优先拉云端角色卡，没有再联网抓立绘。
        const externalCharName = detectExternalCharacter(cleanPrompt);
        if (!externalRefImage && externalCharName) {
          refKind = 'external';
          if (!isFlow) {
            const art = await fetchCharacterArt(externalCharName, { cacheDir: path.join(STATE_DIR, 'character-art'), log });
            if (art) {
              externalRefImage = art;
              log(`[draw] 外部角色「${externalCharName}」已自动获取官方立绘垫图: ${path.basename(art)}`);
            } else {
              await sendToQQ(key, `⚠️ 没找到「${externalCharName}」的官方立绘（B站wiki未收录或网络不可达）。画外部角色必须图生图：直接发一张该角色的图片再说"照着这张画"，或贴一条小红书笔记链接。`);
              return;
            }
          }
        }

        const filename = version === 'teen_girl' ? 'teen_girl_front.png' : (version === 'chibi' ? 'chibi_front.png' : 'young_girl_turnaround.png');
        const turnaroundFile = path.join(ROOT, 'assets', 'character', 'default', filename);
        const isDrawingSelf = /哈基米|哈基米|你自己|自拍|鲸鱼娘/.test(cleanPrompt)
          || (!externalRefImage && !/(主人|猫|狗|风景|汽车)/.test(cleanPrompt));
        const chosenRef = externalRefImage || (isDrawingSelf ? turnaroundFile : undefined);

        let imageUrl = undefined;
        if ((!isFlow || refKind === 'user') && chosenRef && fs.existsSync(chosenRef)) {
          try {
            const buf = fs.readFileSync(chosenRef);
            imageUrl = `data:image/png;base64,${buf.toString('base64')}`;
          } catch {}
        } else if (typeof chosenRef === 'string' && chosenRef !== turnaroundFile) {
          imageUrl = chosenRef;
        }
        try {
          // 在途守卫：同一会话一张图没画完前不接受新的画图指令（防连点排队重复生成）
          if (drawJobs.has(key)) {
            const startedAt = drawJobs.get(key);
            await sendToQQ(key, `⏳ 上一张图还在生成中（已进行 ${Math.round((Date.now() - startedAt) / 1000)} 秒），画完会自动发出来，先别急哦～`);
            return;
          }
          drawJobs.set(key, Date.now());
          const subjectName = version === 'teen_girl' ? '哈基米-成女三视图-DeepSeek鲸鱼娘' : (version === 'chibi' ? '哈基米-Q版三视图-DeepSeek鲸鱼娘' : '哈基米-默认形象');
          const drawEngine = isFlow ? flowService : (localDrawService.enabled ? localDrawService : jimengService);
          // 本地 SDXL 绘哈基米时采用原生顶级高透光管线，避免三视图降维压硬；外部图则正常注入
          const actualLocalRef = externalRefImage || (isDrawingSelf ? turnaroundFile : undefined);
          const genRes = await drawEngine.generateImage(finalPrompt, {
            rawPrompt: cleanPrompt,
            rawSentence: naturalSentence,
            ratio,
            explicitRatio: Boolean(ratioMatch) || version === 'chibi',
            imageUrl,
            isSelf: isDrawingSelf,
            version,
            // 画到外部角色时放宽负向词里的花饰/帽子禁用（见 local-draw-service）
            isExternalCharacter: Boolean(externalCharName),
            externalCharacterName: externalCharName || '',
            refKind,
            characterLora: getCharacterLora(externalCharName || ''),
            characterSubject: subjectName,
            refImagePath: (drawEngine === localDrawService) ? actualLocalRef : (chosenRef === turnaroundFile ? undefined : chosenRef),
            resolveExternalArt: isFlow ? ((name) => fetchCharacterArt(name, { cacheDir: path.join(STATE_DIR, 'character-art'), log })) : undefined
          });
          if (drawEngine === jimengService) {
            jimengService.recordUsage(event.user_id);
          }
          const sendTarget = (genRes.fullPath && fs.existsSync(genRes.fullPath))
            ? genRes.fullPath
            : (genRes.url.startsWith('/') ? path.join(ROOT, 'public', genRes.url.replace(/^\//, '')) : genRes.url);
          const [kKind, kId] = key.split(':');
          if (kKind === 'private') {
            await bot.sendPrivateMessage(Number(kId), image(sendTarget));
          } else {
            await bot.sendGroupMessage(Number(kId), image(sendTarget));
          }
          log(`🎨 指令画图成功并已发送 (${key}): ${genRes.url || sendTarget}`);
          drawJobs.delete(key);
        } catch (err) {
          log(`🎨 指令画图失败 (${key}): ${err.message || err}`);
          drawJobs.delete(key);
          await sendToQQ(key, `呜呜，画图失败了：${err.message || err}`);
        }
        return;
      }

      // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
      if (plainContent.startsWith('/')) {
        if (!isOwner) {
          await sendToQQ(key, '管理命令仅管理员可用。');
          return;
        }
        if (plainContent === '/reset' || plainContent === '/new') {
          const old = live.state.sessions[key];
          if (old) {
            live.sessionEpoch++;
            delete live.state.sessions[key];
            modelAppliedSessions.delete(old);
            delete live.state.sessionPolicies[key];
            reverse.delete(old);
            collectors.delete(old);
            sendToolSucceededSessions.delete(old);
            pendingSendToolCalls.delete(old);
            v2TurnStartAt.delete(old);
            turnLeaseNoted.delete(old);
            toolCallNames.delete(old);
            social.silentTurns.delete(old);
            social.exitingSessions.delete(old);
            const pe = pending.get(key);
            if (pe) {
              clearTimeout(pe.timer);
              cancelPendingEntry(pe).catch(() => {});
            }
            pending.delete(key);
            queued.delete(key);
            queuedHintAt.delete(key);
            sessionPromises.delete(key);
            drainPromptQueue(key, '会话已重置');
            social.recentMessages.delete(key);
            messageMediaStore.delete(key);
            social.pendingSummaries.delete(key);
            social.states.delete(key);
            social.silentContext.delete(key);
            styleWindows.delete(key);
            styleExtractionCooldowns.delete(key);
            cancelSocialTimers(key);
            clearSocialV2Timers(key);
            pendingWakeKeys.delete(key);
            wakeConfigUpdatedKeys.delete(key);
            markReadCalledKeys.delete(key);
            wakeConfigMissCount.delete(key);
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
            saveSocialV2State();
            saveState();
            // 与 retireSession 一致：先终止 DSH 侧排队的工作，再归档（归档只隐藏会话）。
            try { await withTimeout(api.stopSessionWork(old), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
            catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
            try { await withTimeout(api.workspace.archiveSession({ sessionId: old }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
            await sendToQQ(key, '已重置会话，下次消息将开新上下文');
          }
          return;
        }
        if (ownerCommands ? /^\/(?:help|帮助|menu|菜单)$/i.test(plainContent) : (plainContent === '/help' || plainContent === '/帮助')) {
          await sendToQQ(key, ownerCommands
            ? ownerCommands.buildOwnerHelpMenu({ botLabel: 'TealBridge' })
            : '【TealBridge 管理员手机遥控指令】\n/status 或 /状态 : 查看桥接、二代、Gemini与人设状态\n/quota 或 /额度 : 查询 Antigravity 账号剩余额度与积分（加 刷新 可强制重查）\n/pause 或 /暂停 : 暂停二代（停止自动唤醒与回复）\n/resume 或 /恢复 : 恢复二代正常运行\n/proactive 或 /冒泡 : 立即在当前会话主动冒泡一次\n/silent 或 /静默 : 群友消息不回复，仅回复你\n/active 或 /正常 : 退出静默，正常回复所有人\n/role [角色名] : 切换角色人设（/role clear 清除）\n/reset 或 /重置 : 重置当前会话为全新上下文');
          return;
        }
        if (/^\/(?:quota|额度|余额)(?:\s+(?:refresh|刷新|1))?$/i.test(plainContent)) {
          if (!antigravityCli || typeof antigravityCli.probeQuota !== 'function') {
            await sendToQQ(key, '⚠️ Antigravity CLI 配额探测模块未就绪。');
            return;
          }
          const force = /\s+(?:refresh|刷新|1)$/i.test(plainContent);
          try {
            if (ownerCommands) {
              const [qRes, extraLines] = await Promise.all([
                antigravityCli.probeQuota({ force }),
                ownerCommands.buildQuotaExtraLines({ ROOT, openCodeGoLedger, fetchSearchBalance, loadSearchConfig, force })
              ]);
              const baseMsg = antigravityCli.formatQuotaReport ? antigravityCli.formatQuotaReport(qRes) : JSON.stringify(qRes);
              const msg = extraLines.length ? `${baseMsg}\n\n【其他账户 / 订阅余额】\n${extraLines.join('\n')}` : baseMsg;
              await sendToQQ(key, msg);
            } else {
              const qRes = await antigravityCli.probeQuota({ force });
              const msg = antigravityCli.formatQuotaReport ? antigravityCli.formatQuotaReport(qRes) : JSON.stringify(qRes);
              await sendToQQ(key, msg);
            }
          } catch (err) {
            await sendToQQ(key, `⚠️ 查询 Antigravity 额度出错：${err?.message ?? err}`);
          }
          return;
        }
        if (ownerCommands && /^\/(?:account|账号|账户)$/i.test(plainContent)) {
          const msg = await ownerCommands.buildAccountReport({
            cfg,
            antigravityCli,
            ROOT,
            openCodeGoLedger,
            fetchSearchBalance,
            loadSearchConfig
          });
          await sendToQQ(key, msg);
          return;
        }
        if (ownerCommands && /^\/(?:models|model|模型)$/i.test(plainContent)) {
          const msg = ownerCommands.buildModelsReport({ cfg, antigravityCli, ROOT });
          await sendToQQ(key, msg);
          return;
        }
        if (ownerCommands && /^\/(?:check|health|diag|体检)$/i.test(plainContent)) {
          const msg = await ownerCommands.buildHealthCheckReport({ cfg, antigravityCli, healthSnapshot });
          await sendToQQ(key, msg);
          return;
        }
        if (plainContent === '/status' || plainContent === '/状态') {
          const rs = readRoleState();
          const v2Status = live.currentMode === 'reserved2' ? (socialV2.paused || mind.isPaused ? '⏸️ 暂停中' : '🟢 运行中') : `模式:${live.currentMode}`;
          const geminiStatus = geminiClient?.enabled ? `🟢 Gemini在线(${geminiClient.model})` : '⚪ Gemini未开启';
          const roleName = rs.role || '默认人格';
          const modeName = rs.mode === 'silent' ? '🤫 静默模式' : '🗣️ 正常模式';
          const p = cfg.socialV2?.proactive || {};
          const curfewInfo = p.enabled ? `宵禁${p.curfewStartHour ?? 0}点~${p.curfewEndHour ?? 8}点` : '主动未开启';

          let mindExtra = '';
          try {
            const mr = mind.getStatusReport();
            const moodStr = `P:${mr.mood.pleasure.toFixed(2)} A:${mr.mood.arousal.toFixed(2)} D:${mr.mood.dominance.toFixed(2)}`;
            const lifeStr = `精力:${(mr.life.energy * 100).toFixed(0)}% 疲劳:${(mr.life.fatigue * 100).toFixed(0)}% ${mr.life.sleeping ? '🌙睡眠' : '☀️清醒'}`;
            const moonboxStr = mr.bridgeFile ? '🟢已握手桌面月盒' : '⚪未连接月盒';
            mindExtra = `\n- 情绪动力: ${moodStr}\n- 生命节律: ${lifeStr}\n- 桌面月盒: ${moonboxStr}`;
          } catch {}

          await sendToQQ(key, `【TealBridge 系统状态汇报】\n- 二代仿真: ${v2Status}\n- 角色人设: ${roleName}\n- 回复模式: ${modeName}\n- 双脑神眼: ${geminiStatus}\n- 主动冒泡: ${curfewInfo}${mindExtra}`);
          return;
        }
        if (plainContent === '/pause' || plainContent === '/暂停') {
          socialV2.paused = true;
          mind.pause('管理员指令暂停');
          clearAllSocialV2Timers();
          saveSocialV2State();
          await sendToQQ(key, '⏸️ 已暂停自动唤醒与回复。随时发 /resume 或 /恢复 唤醒。');
          return;
        }
        if (plainContent === '/resume' || plainContent === '/恢复') {
          socialV2.paused = false;
          mind.resume();
          for (const k of socialV2.conversations.keys()) {
            setupSleepTimerV2(k);
            scheduleProactiveCheckV2(k);
          }
          saveSocialV2State();
          await sendToQQ(key, '▶️ 已恢复正常运转！');
          return;
        }
        if (plainContent === '/proactive' || plainContent === '/冒泡') {
          void sendWakePromptV2(key, 'proactiveCheck');
          await sendToQQ(key, `🕊️ 已向 ${key} 投递主动机会！稍等片刻就会主动响应啦～`);
          return;
        }
        if (plainContent === '/role' || plainContent.startsWith('/role ') || plainContent === '/人设' || plainContent.startsWith('/人设 ')) {
          const prefixLen = plainContent.startsWith('/人设') ? (plainContent.startsWith('/人设 ') ? 4 : 3) : (plainContent.startsWith('/role ') ? 6 : 5);
          const name = sanitizeRoleName(plainContent.slice(prefixLen).trim());
          if (!name || name === 'off' || name === 'clear' || name === '清除') {
            writeRoleState(null, roleState.mode);
            await sendToQQ(key, '已清除角色，恢复正常人格。');
          } else {
            const roleFile = path.join(ROOT, 'roles', name + '.md');
            if (!fs.existsSync(roleFile)) {
              await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目录。`);
            } else {
              writeRoleState(name, roleState.mode);
              await sendToQQ(key, `已切换角色：${name}。`);
            }
          }
          return;
        }
        if (plainContent === '/silent' || plainContent === '/quiet' || plainContent === '/静默') {
          writeRoleState(roleState.role, 'silent');
          await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
          return;
        }
        if (plainContent === '/active' || plainContent === '/speak' || plainContent === '/正常') {
          writeRoleState(roleState.role, 'active');
          await sendToQQ(key, '已退出静默模式，恢复正常回复。');
          return;
        }
        if (/^\/(?:unblock|解封|取消屏蔽)(?:\s+(\d+))?$/i.test(plainContent)) {
          const m = /^\/(?:unblock|解封|取消屏蔽)(?:\s+(\d+))?$/i.exec(plainContent);
          const targetQq = m?.[1] || '';
          if (!targetQq) {
            const cur = Array.isArray(cfg.deny?.members) ? cfg.deny.members : [];
            await sendToQQ(key, cur.length ? `当前成员黑名单（${cur.length} 人）：${cur.join(', ')}\n发送 /unblock QQ号 即可解除屏蔽。` : '当前成员黑名单为空。');
          } else if (typeof unblockGroupMemberAndSync === 'function') {
            const res = unblockGroupMemberAndSync(targetQq, { operator: 'owner-cmd' });
            await sendToQQ(key, res.ok ? (res.removed ? `🔓 已解除对成员 ${targetQq} 的屏蔽，并已同步控制台。` : `ℹ️ 成员 ${targetQq} 本就不在屏蔽名单中。`) : `❌ 解除屏蔽失败：${res.error}`);
          }
          return;
        }
        // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
      }

      // 静默模式（仅允许管理员私聊）：上面已放行管理员斜杠指令（如 /active、/status），
      // 其余群聊消息/队列一律不投递、不排队、也不发"系统服务重启中"提示。
      if (readRoleState().mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`) {
        log(`静默模式，拦截群聊投递 ${key}`);
        return;
      }

      // 二代仿真模式（reserved2）：唤醒调度
      if (live.currentMode === 'reserved2') {
        const ownerAltQQList = Array.isArray(cfg.ownerAltQQs) ? cfg.ownerAltQQs.map(String) : [];
        const ownerAliasList = Array.isArray(cfg.ownerAliases) ? cfg.ownerAliases.filter(Boolean) : [];
        const cardName = event.sender?.card || '';
        const nickName = event.sender?.nickname || '';
        const senderQq = String(event.user_id ?? '');
        // 2026-11-06（接线体检 · ownerAliases 登记）：
        // 别名只用来给**主人自己**的消息打标，不能当"主人凭证"。
        // 否则任何人把群昵称改成主人别名就会被当成主人（主人线、唤醒优先级、记忆归属全跟过去）。
        // 备用 QQ 是用户自己显式配置的账号，可以直接认。
        const isAliasHit = ownerAliasList.includes(cardName) || ownerAliasList.includes(nickName);
        const isOwnerAlt = ownerAltQQList.includes(senderQq) ||
          (senderQq === String(cfg.ownerQQ ?? '') && isAliasHit);
        const isOwnerEff = isOwner || isOwnerAlt;
        const ownerTag = isOwnerAlt && !isOwner ? '（主人本人）' : (isAliasHit && senderQq === String(cfg.ownerQQ ?? '') ? '（这是主人的群昵称，就是主人本人）' : '');
        const sender = (kind === 'group' ? (cardName || nickName || String(event.user_id)) : '私聊') + ownerTag;
        const botPeerSender = kind === 'group' && botPeerTracker.isBotPeer(String(event.user_id ?? ''), cfg.botPeers || {});
        appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwnerEff, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []), messageAtSelf(event), botPeerSender);
        // 二代同样收集群友说话风格素材（B 语气/口头禅 + C 关系氛围）
        if (kind === 'group') feedStyleWindow(key, sender, plainContent);
        // 后台被动自动偷表情（对齐 AstrBot/常见群聊机器人：群友在群里发好玩表情/梗图时自动进货并由 Gemini 打标）
        if (kind === 'group' && mediaList.length > 0) {
          maybeAutoCollectStickerV2(key, event.message_id ?? event.msg_id ?? null, mediaList, sender, plainContent);
        }
        if (socialV2.paused) {
          appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
          return;
        }
        // 【2026-11-10】主人在游戏时段里私聊她：同步进游戏留言板并叫醒游戏会话。
        // 以前私聊只唤醒 private:<QQ>，游戏里的那个她看不到，主人没法在她打游戏时提醒她。
        // 只认主人（主人/备用号），群聊消息不转；斜杠命令（/model 等）不转。
        if (kind === 'private' && isOwnerEff) {
          const noteText = String(plainContent || '').trim();
          if (noteText && !noteText.startsWith('/')) {
            try {
              const live = isPokemonSessionActive(cfg);
              // 她暂时没动但游戏机开着：先存留言，等她下次进游戏回合再看（2026-11-10 主人定）
              const gameOpen = live ? false : await isPokemonGameOpen(cfg);
              if (live || gameOpen) {
                appendOwnerGameNote(cfg, noteText);
                const gameKey = String(cfg.games?.pokemon?.chatKey || 'game:pokemon');
                if (live) {
                  scheduleWakeV2(gameKey, 'ownerNote');
                  log(`[games] 主人私聊提醒已写进游戏留言板并排醒 ${gameKey}：${noteText.slice(0, 60)}`);
                } else {
                  log(`[games] 游戏机开着但她暂时没动，提醒先存进留言板（等她下次游戏回合看）：${noteText.slice(0, 60)}`);
                }
              }
            } catch (e) {
              log(`[games] 私聊提醒转发游戏失败（不影响聊天）: ${e?.message ?? e}`);
            }
          }
        }
        const st = getSocialV2State(key);
        if (!st.bootstrapSent) {
          st.bootstrapSent = true;
          saveSocialV2State();
          scheduleWakeV2(key, 'bootstrap');
        } else {
          const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, {
            selfImageDetected,
            isOwner: isOwnerEff,
            // 同伴机器人（群友等）的点歌是给它自己的，不能让哈基米抢唱。
            fromBotPeer: botPeerSender
          });
          if (reason) {
            if (reason === 'singRequest' || reason === 'singPraise' || isHighPriorityPreemptMessage({ plain: plainContent, text: textContent, quoteTargetIsSelf, isOwner: isOwnerEff, key, atSelf: messageAtSelf(event), fromBotPeer: botPeerSender }, plainContent, key)) {
              interruptActiveWaitV2(key, reason, { text: textContent, sender });
            }
            scheduleWakeV2(key, reason, { incomingUserId: event.user_id, incomingPlain: plainContent });
          } else if (st.pendingWakeTimer) {
            extendWakeBatchIfActiveV2?.(key, { incomingUserId: event.user_id, incomingPlain: plainContent });
          }
        }
        appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
        return;
      }

      if (kind === 'group') {
        // 群友说话风格素材（B 语气/口头禅 + C 关系氛围）
        feedStyleWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
      }

      // 角色扮演提示注入（仅注入给 agent，不影响群友之间的正常对话语义；群聊/非主人私聊剥离 〔私密〕 小节）
      const roleHint = currentRoleHint({ isGroup: kind === 'group', chatKey: key });

      // 群聊里带发送者信息，私聊不用；角色提示注入到消息开头（agent 可见）；
      // 管理员消息带身份标记（供 agent 识别，但其权限仍受工具面硬限制）
      const promptText = (roleHint ? roleHint + '\n\n' : '')
        + (isOwner ? '【管理员】' : '')
        + (kind === 'group'
          ? `${event.sender?.card || event.sender?.nickname || String(event.user_id)}：${textContent}`
          : textContent)
        + mediaHintFor(key, messageRef, mediaList, textContent);

      appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

      // 仿真群友模式：reserved 走状态机（观望/活跃/试探/退场）
      if (isSocialEnabled()) {
        const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
        appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始终感知
        const st = socialState(key);

        // 退场中：收尾发言发出前不再接话，新消息进入摘要
        if (st.phase === 'exiting') {
          appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
          log(`社交模式：${key} 退场中，新消息转入摘要`);
          return;
        }

        // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
        if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
          appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
          log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
          return;
        }

        // 活跃 / 试探中：有新消息 → 保持活跃（或从试探回到活跃）
        if (st.phase === 'active' || st.phase === 'probing') {
          st.phase = 'active';
          st.lastActiveMessageAt = Date.now();
          st.probeDeadline = 0;
          // 私聊：发给你就是叫你，直接即时投递，不等轮询、不参与沉默
          if (kind === 'private') {
            const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList, textContent)}`;
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '私聊即时回应',
              false,
              mediaList
            );
            log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
            return;
          }
          log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
          return;
        }

        // 启动阶段（观望）：触发条件 ① 明确对 AI 说（含引用机器人自己） ② 普通消息小概率
        // 指向性判断只基于当前消息自己的文字，不把引用原文算作“在叫 AI”
        const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
        const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
        if (!direct && !randomTrigger) {
          appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
          log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
          return;
        }

        // 触发成功：进入活跃，贴最近上下文 + 当前消息 + 人格（仅此一次），让 AI 回复
        enterActive(key);
        const roleHint = currentRoleHint({ isGroup: kind === 'group', chatKey: key });
        const currentLine = (isOwner && kind === 'private') ? `【管理员】${sender}：${textContent}` : `${sender}：${textContent}`;
        const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
        const replyInstruction = direct
          ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
          : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
        let promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList, textContent)}\n\n${replyInstruction}`;
        promptText = await attachMindAndMemoryContext(key, event?.user_id ?? event?.sender?.user_id, promptText, plainContent);
        if (isOwner && kind === 'private') {
          log(`社交模式：管理员私聊触发，立即投递 ${key}`);
          await deliverPrompt(key, promptText, { media: mediaList });
        } else {
          scheduleSocialReply(
            key, promptText,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '触发进入活跃',
            false,
            mediaList
          );
        }
        return;
      }

      // DSH 重启容错：DSH 不可用时消息入队（不丢），恢复后自动补投
      if (!live.dshReady) {
        const items = queued.get(key) ?? [];
        if (items.length >= QUEUE_MAX) {
          items.shift();
          log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
        }
        items.push({ promptText, media: mediaList });
        queued.set(key, items);
        const now = Date.now();
        if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
          queuedHintAt.set(key, now);
          await sendToQQ(key, '⏳ 系统服务重启中，消息已排队，恢复后自动处理。');
        }
        log(`DSH 不可用，消息入队 (${key})`);
        return;
      }

      let sessionId;
      try {
        sessionId = await ensureSession(key);
      } catch (error) {
        if (String(error?.message ?? error).includes('会话创建期间已重置')) {
          enqueueForRetry(key, promptText, { media: mediaList });
          return;
        }
        throw error;
      }
      let content = [{ type: 'text', text: withLiveContext(promptText, plainContent) }];
      if (Array.isArray(mediaList) && mediaList.length > 0) {
        const imageParts = await resolveMediaList(mediaList);
        content = [{ type: 'text', text: withLiveContext(promptText, plainContent) }, ...imageParts];
      }
      if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
      const accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content
      });
      if (!accepted.result.ok) {
        const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
        const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
        const isGroup = key.startsWith('group:');
        const ownerQQ = cfg.ownerQQ;
        const ownerKey = ownerQQ ? `private:${ownerQQ}` : null;
        if (isGroup) {
          log(`[群聊静默拦截] 消息未被接受 (${key})：${safeErrText}，群内已保持静默`);
          if (ownerKey) {
            try {
              await sendToQQ(ownerKey, `⚠️【群聊消息未接受·已保持群内静默】\n📍 来源：${key}\n🚨 原因：\n${safeErrText}`);
            } catch {}
          }
        } else {
          await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
        }
        return;
      }
      if (accepted.result.value.command) {
        // 斜杠命令直接有结果，不走模型
        if (accepted.result.value.command.text) await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
        return;
      }
      if (cfg.ackMessage && live.currentMode !== 'reserved2') await sendToQQ(key, cfg.ackMessage);
      log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);

  };
}

/**
 * reserved2（二代静默管道）下 DSH 回合收尾自愈：
 * 当模型有未读消息却未调用任何发送工具/未标已读，尤其是直接输出了内部草稿纯文本时，
 * 同一批未读最多触发 1 次原地纠偏重试；若仍连续仅输出纯文本，则强制轮换净化后再兜底拉回一次。
 */
export function tryAutoRecoverReserved2NoSendTurn({
  key,
  sessionId,
  currentMode,
  isSilentTurn,
  ended,
  turnStartMs,
  sendToolSucceeded,
  markReadCalled,
  wakeConfigUpdated,
  pendingWakeQueued,
  replayedAction,
  st,
  mdToPlain,
  isSilentMarker,
  dshNoSendRetriedSeq,
  dshPlainMissStreak,
  dshPlainRotateAt,
  resetSessionPromptMetaOnMiss,
  buildSendToolCorrectionPromptV2,
  deliverPrompt,
  rotateSessionWithSummary,
  rotationInputTokens,
  log,
  now = Date.now(),
}) {
  if (currentMode !== 'reserved2' || !key || isSilentTurn) return { action: 'skip', reason: 'mode_or_silent' };
  if (String(key).startsWith('game:') || String(key).startsWith('internal:')) return { action: 'skip', reason: 'special_key' };

  if (sendToolSucceeded || markReadCalled) {
    dshNoSendRetriedSeq.delete(key);
    dshPlainMissStreak.delete(key);
    return { action: 'clear', reason: 'sent_or_marked_read' };
  }

  if (ended?.reason?.kind !== 'completed') return { action: 'skip', reason: 'not_completed' };

  const unread = Array.isArray(st?.unread) ? st.unread : [];
  const lastSeq = unread.length > 0 ? Number(unread[unread.length - 1]?.seq || 0) : 0;
  if (unread.length === 0 || lastSeq <= 0) return { action: 'skip', reason: 'no_unread' };

  const rawPlain = ended?.text?.trim() ? String(mdToPlain(ended.text) || '').trim() : '';
  const hasDraftPlainOutput = Boolean(rawPlain && !isSilentMarker(rawPlain));
  const actionTaken = Boolean(turnStartMs > 0 && Number(st?.lastActionAt || 0) >= turnStartMs);
  const privateSilentNoAction = Boolean(String(key).startsWith('private:') && !actionTaken && !wakeConfigUpdated);

  if (!hasDraftPlainOutput && !privateSilentNoAction) return { action: 'skip', reason: 'normal_wait_or_empty' };

  let streak = 0;
  if (hasDraftPlainOutput) {
    const prevStreak = dshPlainMissStreak.get(key);
    streak = (prevStreak && prevStreak.sessionId === sessionId) ? (prevStreak.count + 1) : 1;
    dshPlainMissStreak.set(key, { count: streak, sessionId });
  }

  if (pendingWakeQueued || (replayedAction && replayedAction !== 'skipped')) {
    return { action: 'deferred_to_replay', reason: 'replay_active', streak };
  }

  const prevRetry = dshNoSendRetriedSeq.get(key);
  const sameBatchRetried = Boolean(prevRetry && prevRetry.seq === lastSeq);
  const rotateCooldownOk = (now - (dshPlainRotateAt.get(key) || 0)) >= 5 * 60_000;
  const shouldRotatePurge = Boolean(
    hasDraftPlainOutput
    && rotateCooldownOk
    && !prevRetry?.rotated
    && (streak >= 2 || sameBatchRetried)
  );

  const correctionPrompt = typeof buildSendToolCorrectionPromptV2 === 'function'
    ? buildSendToolCorrectionPromptV2(key, rawPlain)
    : `【系统纠偏】请调用 qq_send_message（或 qq_mark_read）处理 ${key} 的未读消息，严禁只输出纯文本。`;

  if (shouldRotatePurge) {
    dshPlainRotateAt.set(key, now);
    dshPlainMissStreak.delete(key);
    dshNoSendRetriedSeq.set(key, { seq: lastSeq, rotated: true });
    try {
      rotateSessionWithSummary?.(key, 'plain_text_loop', Number(rotationInputTokens || 0), { force: true });
    } catch (err) {
      log?.(`[reserved2] ${key} 连续纯文本轮换净化失败: ${err?.message ?? err}`);
    }
    Promise.resolve(deliverPrompt(key, correctionPrompt, { correctionRetry: true })).catch((err) => {
      log?.(`[reserved2] ${key} 轮换后纠偏投递失败: ${err?.message ?? err}`);
    });
    log?.(`[reserved2] ${key} 检测到连续仅输出纯文本未调发送工具（streak=${streak}, seq=${lastSeq}），已强制轮换净化并补投纠偏`);
    return { action: 'rotate_and_retry', seq: lastSeq, streak };
  }

  if (sameBatchRetried) {
    return { action: 'skip', reason: 'already_retried_seq', seq: lastSeq, streak };
  }

  dshNoSendRetriedSeq.set(key, { seq: lastSeq, rotated: false });
  resetSessionPromptMetaOnMiss?.(sessionId);
  Promise.resolve(deliverPrompt(key, correctionPrompt, { correctionRetry: true })).catch((err) => {
    log?.(`[reserved2] ${key} 纯文本漏发纠偏投递失败: ${err?.message ?? err}`);
  });
  log?.(`[reserved2] ${key} ${hasDraftPlainOutput ? '仅输出内部纯文本未调 qq_send_message' : '私聊有未读且无动作'}（seq=${lastSeq}），自动补投一次纠偏重试`);
  return { action: 'retry', seq: lastSeq, streak, hasDraftPlainOutput };
}

export function createPumpMux(deps) {
  const { KNOWN_AGENT_TOKENS, SENSITIVE_RE, SILENT_MARKER, SILENT_TURN_TIMEOUT_MS, acknowledgeMessagesV2, activeWaits, api, appendActivity, appendToolLog, armPendingWakeLease, buildSendToolCorrectionPromptV2, buildWakeReminderPromptV2, cancelPendingEntry, cfg, checkOutboundOverlap, checkPrivateLeak, clearAllPendingWakeLeases, clearBusyRetry, collectors, createTurnCollector, defaultWakeConfigV2, deliverPrompt, disarmPendingWakeLease, ensureWakeableV2, getSocialV2State, isContentFilterReply, isCurrentSession, isSendToolName, isSilentMarker, isSocialEnabled, lastPrivateNotes, lastSendSucceeded, learnerCollectors, learnerSessions, learnerWaiters, liveWhat, liveWhatTouch, log, markFiltered, markReadCalledKeys, mdToPlain, mind, pendingSendToolCalls, pendingWakeKeys, planSocialTimeline, recentSentByKey, recordSessionSnapshot, recordSessionUsage, registerPending, rememberSent, replayPendingWakeReasonsV2, resetSessionPromptMetaOnMiss, reverse, rotateLearnerSessionIfNeeded, rotateSessionWithSummary, rotateWorkerSessionIfNeeded, rotationState, rotationThresholdFor, runMindAfterResponse, runtimeOps, sanitizeToolArgs, saveSocialV2State, scanSensitive, scheduleBusyReactivation, sendBurstToQQ, sendToQQ, sendToolSucceededSessions, shouldAuditKey, shouldBlockSilentReply, sleep, social, socialState, stripOutbound, takeRetryChance, tidyOutbound, toolCallNames, trackTurnEvent, turnLeaseNoted, v2TurnStartAt, wakeConfigMissCount, wakeConfigUpdatedKeys, getCorePrivateItems, live } = deps;
  const dshNoSendRetriedSeq = new Map();
  const dshPlainMissStreak = new Map();
  const dshPlainRotateAt = new Map();
  return async function pumpMux() {
      // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
      // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
      let retryMs = 3000;
      let failureStreak = 0;
      for (;;) {
        let framesThisStream = 0;
        try {
          log('连接 DSH 事件流…');
          for await (const envelope of api.events.mux({})) {
            framesThisStream += 1;
            const frame = envelope.payload;
            // 会话开场快照：只喂 token 账本。它含**历史** turn/end，绝不能让它们走
            // session/event 通道 —— 否则桥接会把早已结束的回合当成新回合去发 QQ 回复。
            if (frame.type === 'session/snapshot') {
              recordSessionSnapshot(frame.sessionId, frame.snapshot);
              continue;
            }
            if (frame.type === 'session/event') {
              // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
              // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
              recordSessionUsage(frame.sessionId, frame.event);
              const key = reverse.get(frame.sessionId);
              if (!key) {
                // 学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
                if (learnerSessions.has(frame.sessionId)) {
                  // 与主 collector 同样的道理（issue #26 的补充）：**只有 turn/start 才建** collector。
                  // 迟到事件（session/end-seed、session/title、model/selection…）不会有 turn/end，
                  // 若在这里顺手建一个，它会永远留在 learnerCollectors 里并吞掉后续 turn 事件，
                  // 等待者要么拿不到结果、要么拿到错位的文本。
                  let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
                  if (!learnerCollector && frame.event.type === 'turn/start') {
                    learnerCollector = createTurnCollector();
                    learnerCollectors.set(frame.sessionId, learnerCollector);
                  }
                  const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
                  if (learnerEnded) {
                    learnerCollectors.delete(frame.sessionId);
                    const waiters = learnerWaiters.get(frame.sessionId) ?? [];
                    const waiter = waiters.shift();
                    if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
                    if (waiter) {
                      clearTimeout(waiter.timer);
                      if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                        waiter.resolve(learnerEnded.text);
                      } else {
                        waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
                      }
                    }
                    // 旧学习会话 turn 结束后从集合移除，避免残留。
                    // ⚠️ 但「当前在用的」必须留住 —— 原来只放过了 slangLearnerSessionId，
                    // 于是工作会话跑完第一个回合就被踢出集合，此后它的事件全部不再被收集：
                    // 等待者只能等满超时，而任务其实早已成功（实测 7 个回合全 completed，
                    // 桥接却报 4 次超时）。这里把 workerSessionId 一并作为「在用」保留。
                    if (frame.sessionId !== live.slangLearnerSessionId && frame.sessionId !== live.workerSessionId) learnerSessions.delete(frame.sessionId);
                    // 回合结束：学习会话的上下文轮换补查。
                    // 采样时刻会话还是 busy（collector 未清），noteSessionContext 会推迟到这里。
                    // 放在 collector 删除之后，busy 判定才会是 false。
                    try {
                      const li = rotationState.lastInput.get(frame.sessionId) ?? 0;
                      if (li > 0) {
                        if (!(live.workerSessionId && frame.sessionId === live.workerSessionId)) {
                          rotateLearnerSessionIfNeeded(frame.sessionId, li);
                        } else {
                          rotateWorkerSessionIfNeeded(frame.sessionId, li);
                        }
                      }
                    } catch (e) { log(`[rotation:dbg2] 会话补查异常: ${e?.message ?? e}`); }
                  }
                }
                continue;
              }
              // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
              if (!isCurrentSession(key, frame.sessionId)) continue;
              // 【2026-11-05 新增】控制台"她现在在干什么"实时状态：回合开始=在想，工具调用=在做什么，回合结束=空闲。
              // 只写游戏会话（面板就是给她做的），由 live-status.json 供控制台 2 秒轮询。
              if (String(key).startsWith('game:')) {
                try {
                  if (frame.event.type === 'turn/start') liveWhatTouch(key, { phase: 'thinking', tool: '', since: Date.now() });
                  else if (frame.event.type === 'tool/call') liveWhatTouch(key, { phase: 'tool', tool: String(frame.event.data?.name ?? ''), since: Date.now() });
                  else if (frame.event.type === 'tool/result') liveWhatTouch(key, { phase: 'thinking', tool: '', lastTool: String(liveWhat.get(key)?.tool || ''), since: Date.now() });
                  else if (frame.event.type === 'turn/end') liveWhatTouch(key, { phase: 'idle', tool: '', since: Date.now() });
                } catch { /* 实时状态绝不能影响主流程 */ }
              }
              // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
              if (frame.event.type === 'turn/start') {
                sendToolSucceededSessions.delete(frame.sessionId);
                pendingSendToolCalls.delete(frame.sessionId);
                v2TurnStartAt.set(frame.sessionId, Date.now());
                turnLeaseNoted.delete(frame.sessionId);
              }
              if (frame.event.type === 'tool/call') {
                const toolName = String(frame.event.data?.name ?? '');
                const callId = frame.event.data?.callId;
                const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
                appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
                if (callId != null) {
                  if (isSendToolName(toolName)) {
                    let pending = pendingSendToolCalls.get(frame.sessionId);
                    if (!pending) {
                      pending = new Set();
                      pendingSendToolCalls.set(frame.sessionId, pending);
                    }
                    pending.add(callId);
                  }
                  let nameMap = toolCallNames.get(frame.sessionId);
                  if (!nameMap) {
                    nameMap = new Map();
                    toolCallNames.set(frame.sessionId, nameMap);
                  }
                  nameMap.set(String(callId), toolName);
                }
              }
              if (frame.event.type === 'tool/result') {
                const callId = frame.event.data?.message?.source?.callId;
                const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
                const resultBlock = frame.event.data?.message?.content?.[0];
                const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
                const errorText = resultError ? String(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '') : '';
                appendToolLog({
                  type: 'result',
                  time: new Date().toISOString(),
                  key,
                  sessionId: frame.sessionId,
                  tool: toolName,
                  ok: !resultError,
                  error: errorText ? sanitizeToolArgs(errorText) : null
                });
                if (toolName && runtimeOps?.toolHealth) {
                  runtimeOps.toolHealth.report(toolName, !resultError, errorText);
                }
                if (callId != null) {
                  toolCallNames.get(frame.sessionId)?.delete(String(callId));
                  const pending = pendingSendToolCalls.get(frame.sessionId);
                  if (pending?.has(callId)) {
                    pending.delete(callId);
                    if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                    if (!resultError) {
                      sendToolSucceededSessions.add(frame.sessionId);
                    }
                  }
                }
              }
              // collector 生命周期见 trackTurnEvent()：只为 turn/start 建、空壳 turn/end 即清。
              const { ended } = trackTurnEvent(frame.sessionId, frame.event);
              if (ended) {
                if (ended.reason?.kind === 'length' && !ended.text?.trim()) {
                  log(`⚠️ [DSH Guard] 会话 ${key} 回合因思考超长被截断（finish_reason=length 且正文为空），已做截断拦截`);
                  runtimeOps?.toolHealth?.reportModelAnomaly({
                    key,
                    reason: 'length_truncated_empty',
                    finishReason: 'length',
                    emptyOutput: true,
                  });
                } else if (ended.reason?.kind === 'completed' && !ended.text?.trim() && !sendToolSucceededSessions.has(frame.sessionId)) {
                  runtimeOps?.toolHealth?.reportModelAnomaly({
                    key,
                    reason: 'empty_completion',
                    finishReason: 'completed',
                    emptyOutput: true,
                  });
                }
                // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
                // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
                const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
                const isSilentTurn = silentQueueNow.length > 0;
                if (live.currentMode === 'reserved2' && key && !isSilentTurn) {
                  const st = getSocialV2State(key);
                  const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                  const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                  // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
                  // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
                  if (turnStart > 0 || sendToolHit) {
                    const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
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
                    saveSocialV2State();
                  } else {
                    log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                  }
                }
                const turnStartMs = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const markReadCalled = markReadCalledKeys.has(key);
                const wakeConfigUpdated = wakeConfigUpdatedKeys.has(key);
                v2TurnStartAt.delete(frame.sessionId);
                collectors.delete(frame.sessionId);
                turnLeaseNoted.delete(frame.sessionId);
                const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
                sendToolSucceededSessions.delete(frame.sessionId);
                pendingSendToolCalls.delete(frame.sessionId);
                toolCallNames.delete(frame.sessionId);
                // 若本轮是主动唤醒（proactiveReplyPending）但 AI 最终未发言收尾，清除待回标记以免串染下一轮。
                if (live.currentMode === 'reserved2' && key && !sendToolSucceeded) {
                  try {
                    const stTurn = socialV2.conversations.get(key);
                    if (stTurn?.proactiveReplyPending) {
                      stTurn.proactiveReplyPending = false;
                      saveSocialV2State();
                    }
                  } catch {}
                }
                // 【2026-11-11】回合收尾自动推进已读水位：她常常忘了 qq_mark_read，
                // 看过的消息就一直躺在未读里，下一次唤醒又被当成新问题答一遍
                // （实测 23:40 答过的「交通宠」，00:23 又答了一次）。
                // 只在这轮真的发过消息或标过已读时推进，且只推进"模型确实看过"的水位。
                if (live.currentMode === 'reserved2' && key && (sendToolSucceeded || markReadCalledKeys.has(key))) {
                  try {
                    const stAck = getSocialV2State(key);
                    const through = readThroughSeqV2(stAck);
                    if (through > Number(stAck.lastReadThroughSeq || 0) && acknowledgeMessagesV2(stAck, through) > 0) {
                      saveSocialV2State();
                      log(`[reserved2] ${key} 回合收尾自动推进已读水位到 seq${through}（模型已看过）`);
                    }
                  } catch { /* 自动推进失败不影响回合 */ }
                }
                // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
                const isFarewell = social.exitingSessions.has(frame.sessionId);
                if (isFarewell) social.exitingSessions.delete(frame.sessionId);
                // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
                // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
                const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
                const silentNow = Date.now();
                while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
                if (silentQueue.length > 0) {
                  silentQueue.shift();
                  if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                  else social.silentTurns.delete(frame.sessionId);
                  log(`摘要投喂 turn 结束，静默 (${key})`);
                  continue;
                }
                // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
                // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默/后台提醒回合已在上方 continue，不触发。
                if (pendingWakeKeys.has(key)) {
                  pendingWakeKeys.delete(key);
                  disarmPendingWakeLease(key);
                  if (ended.reason.kind === 'error') {
                    // 回合本身报错（如 429 模型繁忙），不要发送唤醒配置提醒（避免向繁忙模型发起新请求造成恶性循环）
                    ensureWakeableV2(getSocialV2State(key), { key });
                    wakeConfigUpdatedKeys.delete(key);
                    markReadCalledKeys.delete(key);
                  } else if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key) || sendToolSucceeded || String(key).startsWith('private:')) {
                    ensureWakeableV2(getSocialV2State(key), { key });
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
                      const st = getSocialV2State(key);
                      st.wakeConfig = defaultWakeConfigV2();
                      wakeConfigMissCount.delete(key);
                      saveSocialV2State();
                      log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
                    }
                  }
                }
                // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次（定时器类与消息类语义不同，
                // 详见 replayPendingWakeReasonsV2 的注释）。
                const replayed = replayPendingWakeReasonsV2(key);
                // 【2026-11-11】游戏会话正常收尾后立刻接力下一回合。
                // 她"自己玩"时是一回合接一回合；时段模式原来要等 tickMinutes（2 分钟），
                // 主人的体感就是"每回合操作完要干等很久"。默认 6 秒后接上；她自己
                // game_session_next 顺延过的话 nudge 会尊重（selfPacedUntil）。
                if (key && String(key).startsWith('game:') && ended.reason?.kind === 'completed') {
                  const cd = Number(cfg.games?.pokemon?.chainDelaySeconds);
                  // 默认 0 = 关闭：2 分钟一回合是有意的 token 节流（主人 2026-11-11 确认）
                  if (Number.isFinite(cd) && cd > 0) {
                    try { nudgePokemonHeartbeat(cfg, cd); } catch { /* 不影响主流程 */ }
                  }
                }
                // 回合结束 = 不再 busy：阈值轮换若因 busy 被推迟，此刻补查。
                // 拿 turn 期间最后一次采样（noteSessionContext 在 busy 时也记录了 lastInput）。
                let lastInputForEnd = 0;
                try {
                  lastInputForEnd = rotationState.lastInput.get(frame.sessionId) ?? 0;
                  const threshold = rotationThresholdFor(key);
                  log(`[rotation:dbg2] turn/end ${key}: lastInput=${Math.round(lastInputForEnd / 1000)}k, threshold=${Math.round(threshold / 1000)}k, reason=${ended.reason?.kind ?? '?'}`);
                  if (lastInputForEnd >= threshold) {
                    log(`[rotation] 回合结束补查：${key} 上下文 ${Math.round(lastInputForEnd / 1000)}k ≥ 阈值，执行轮换`);
                    rotateSessionWithSummary(key, 'threshold', lastInputForEnd);
                  }
                } catch (e) { log(`[rotation:dbg2] 补查异常: ${e?.message ?? e}`); }
                if (ended.reason.kind === 'completed') {
                  clearBusyRetry(key);
                }
                try {
                  tryAutoRecoverReserved2NoSendTurn({
                    key,
                    sessionId: frame.sessionId,
                    currentMode: live.currentMode,
                    isSilentTurn,
                    ended,
                    turnStartMs,
                    sendToolSucceeded,
                    markReadCalled,
                    wakeConfigUpdated,
                    pendingWakeQueued: pendingWakeKeys.has(key),
                    replayedAction: replayed?.action,
                    st: getSocialV2State(key),
                    mdToPlain,
                    isSilentMarker,
                    dshNoSendRetriedSeq,
                    dshPlainMissStreak,
                    dshPlainRotateAt,
                    resetSessionPromptMetaOnMiss,
                    buildSendToolCorrectionPromptV2,
                    deliverPrompt,
                    rotateSessionWithSummary,
                    rotationInputTokens: lastInputForEnd,
                    log,
                  });
                } catch (e) { log(`[reserved2] 自愈纠偏检测异常 (${key}): ${e?.message ?? e}`); }
                if (ended.reason.kind === 'completed' && ended.text.trim()) {
                  // 0. 上游内容过滤识别（llm-guard）：英文拒绝句不能当她的回复发出去。
                  //    根因透传 + 同坑 120s 内降档重试一次，重试轮再被拦就换人话收尾，绝不死循环。
                  if (isContentFilterReply(ended.text)) {
                    log(`⚠️ [llm-guard] ${key} 本轮回复是上游内容过滤文案（被拦截），不发送原文`);
                    mind.afterResponse({
                      chatKey: key, userId: '', userText: '',
                      replyText: '', skipped: true, skipReason: '上游内容过滤'
                    });
                    if (takeRetryChance(key)) {
                      log(`[llm-guard] ${key} 120s 窗口内降档重试一次（要求换含蓄说法）`);
                      deliverPrompt(key, '【系统提示】你上一条回复被上游安全拦截了，没能发出去。请把刚才想说的意思用更含蓄、更稳妥的方式重新表达（可以绕开敏感点，也可以只回应情绪不展开细节）。不要再解释自己被拦截这件事。').catch(() => {});
                    } else {
                      markFiltered(key);
                      log(`[llm-guard] ${key} 重试窗口已用，本轮以留痕收尾`);
                    }
                    continue;
                  }

                  // 1. 出站卫生清洗（剥离心声/内心OS/代码块，保留动作括号）
                  const sanitized = stripOutbound(ended.text);
                  let plain = mdToPlain(sanitized.text);

                  // 2. 纯 Markdown/空白输出按“无文本”处理
                  if (!plain.trim()) {
                    log(`agent 回复为空（仅格式/空白/心声已清洗）(${key})`);
                    mind.afterResponse({
                      chatKey: key,
                      userId: '',
                      userText: '',
                      replyText: '',
                      skipped: true,
                      skipReason: '纯空白/心声已清洗'
                    });
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 空退场回合，回到观望`);
                      }
                    }
                    continue;
                  }

                  // 3. 4-gram 出口重合度审查与自然化
                  // 2026-11-08：以前这里传的是 `{}`，参考集永远是空的 → 覆盖率恒 0 → 这道闸从来没拦过任何东西。
                  // 现在把"她最近真发出去的话"喂进去，命中就改写成自然口语（不丢内容，只打散复读）。
                  if (cfg.mind?.outguardOverlapCheck !== false) {
                    const checkRes = checkOutboundOverlap(plain, {
                      recentSentHistory: recentSentByKey.get(key) || []
                    });
                    if (checkRes.hit) {
                      log(`⚠️ [Outguard] 4-gram 出口重合度拦截: ${checkRes.reason}`);
                      plain = tidyOutbound(plain);
                    }
                  }

                  // 3.5 私聊内容外泄拦截（2026-11-08 接线）
                  // 群聊里她会「知道」主人私聊说过的事，但知道 ≠ 能说。命中就整条不发，并告知管理员。
                  // 只在群聊生效；私聊不需要（那儿本来就能说）。配置 security.privateLeakGuard=false 可关。
                  if (!String(key || '').startsWith('private:') && cfg.security?.privateLeakGuard !== false) {
                    const notes = [
                      ...(lastPrivateNotes.get(key) || []),
                      ...(typeof getCorePrivateItems === 'function' ? (getCorePrivateItems() || []) : [])
                    ];
                    const leak = checkPrivateLeak(plain, notes);
                    if (leak?.leak || leak?.hit) {
                      log(`⚠️ [Outguard] 私聊内容外泄拦截 (${key})：${leak.reason}`);
                      appendActivity(`${key} agent 回复被拦截（疑似复述私聊内容，重合 ${(Number(leak.score) * 100).toFixed(1)}%）`);
                      // 故意不在群里发提示：那等于当众说"有条私聊的事差点漏出来"，反而更显眼。
                      // 只在日志与活动记录里留痕，必要时私聊告诉主人。
                      if (isFarewell) {
                        const st = socialState(key);
                        if (st.phase === 'exiting') {
                          st.phase = 'idle';
                          st.activeDeadlineAt = 0;
                          st.activeExitAt = 0;
                          log(`社交模式：${key} 退场发言被拦（私聊外泄），回到观望`);
                        }
                      }
                      continue;
                    }
                  }

                  // 4. 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
                  if (isSilentMarker(plain)) {
                    log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
                    mind.afterResponse({
                      chatKey: key,
                      userId: '',
                      userText: '',
                      replyText: '',
                      skipped: true,
                      skipReason: 'AI主动潜水/不接话'
                    });
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 退场选择静默，回到观望`);
                      }
                    }
                    continue;
                  }
                  // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                  if (sendToolSucceeded) {
                    log(`工具已发送消息，跳过自动转发 (${key})`);
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 工具发送后退场完成，回到观望`);
                      }
                    }
                    continue;
                  }
                  // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                  const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && plain.includes(t));
                  // scanSensitive 补进同一道闸（2026-11-08）：它查的是本机路径 / 密钥 / 密码口令
                  // （`gates/outguard.js` 的 E_RULES），与上面的 SENSITIVE_RE 互补。此前后者被调用、它没有。
                  if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken || !!scanSensitive(plain))) {
                    log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                    appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                    if (cfg.security?.interceptNotify !== false) {
                      await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
                    }
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 退场发言被拦截，回到观望`);
                      }
                    }
                    continue;
                  }
                  // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
                  if (isSocialEnabled()) {
                    if (shouldBlockSilentReply(key)) {
                      log(`静默模式，拦截在途回复 (${key})`);
                      appendActivity(`${key} 静默模式，拦截在途回复`);
                      if (isFarewell) {
                        const st = socialState(key);
                        if (st.phase === 'exiting') {
                          st.phase = 'idle';
                          st.activeDeadlineAt = 0;
                          st.activeExitAt = 0;
                          log(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
                        }
                      }
                      continue;
                    }
                    const timeline = planSocialTimeline(plain, cfg.social);
                    const messages = timeline.main;
                    log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
                    appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
                    if (messages.length > 1) {
                      await sendBurstToQQ(key, messages, cfg.social);
                    } else {
                      await sendToQQ(key, messages[0]);
                    }
                    // 记进"最近说过的话"，供下一轮的复读检测（checkOutboundOverlap history 分支）
                    rememberSent(key, messages.join(''));
                    try {
                      runMindAfterResponse({
                        sessionId: frame.sessionId,
                        key,
                        userId: '',
                        userText: '',
                        replyText: plain,
                        skipped: false
                      });
                    } catch {}
                    // 发言后刷新活跃时间，并调度可能的二次补刀
                    const st = socialState(key);
                    if (isFarewell) {
                      // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言完成，进入观望`);
                    } else if (st.phase === 'exiting') {
                      // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
                      log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
                    } else {
                      if (lastSendSucceeded(key)) {
                        st.lastActiveMessageAt = Date.now();
                        st.lastAiReplyAt = Date.now();
                        log(`社交模式：发言完成，刷新活跃时间 (${key})`);
                      } else {
                        // 发送其实失败了（网关报错/超时/被限流）。旧代码照样刷新时间戳，
                        // 于是「我说过话了」这个判断被写进状态：主动发言概率被压低、
                        // 活跃调度往前走，而群里根本没收到消息。这里不刷新，让下一轮照常补上。
                        log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
                      }
                    }
                  } else if (live.currentMode === 'reserved2') {
                    log(`[reserved2] AI 内部输出（不自动转发）(${key})，${plain.length} 字`);
                    appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  } else {
                    if (shouldBlockSilentReply(key)) {
                      log(`静默模式，拦截在途回复 (${key})`);
                      appendActivity(`${key} 静默模式，拦截在途回复`);
                      continue;
                    }
                    log(`agent 回复 (${key}) ${plain.length} 字`);
                    appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                    await sendToQQ(key, plain);
                    rememberSent(key, plain);
                    try {
                      runMindAfterResponse({
                        sessionId: frame.sessionId,
                        key,
                        userId: '',
                        userText: '',
                        replyText: plain,
                        skipped: false
                      });
                    } catch {}
                  }
                } else if (ended.reason.kind === 'error') {
                  const msg = ended.reason.error?.message ?? '未知错误';
                  const safeMsg = shouldAuditKey(key) && SENSITIVE_RE.test(msg) ? '（含敏感信息，已隐藏）' : msg.slice(0, 500);
                  log(`⚠️ agent 处理出错 (${key})：${safeMsg}`);
                  appendActivity(`${key} agent 处理出错：${safeMsg.slice(0, 80)}`);

                  const retryNotice = scheduleBusyReactivation(key, msg);

                  const isChannelReject = /11128|渠道校验|unapproved channel/i.test(msg);
                  if (isChannelReject) {
                    log(`[rotation] 检测到 WorkBuddy 渠道校验拦截 (11128)，自动轮换会话以净化上下文: ${key}`);
                    try { rotateSessionWithSummary(key, 'channel_reject', 0); } catch (e) { log(`[rotation] 自动轮换异常: ${e?.message ?? e}`); }
                  }

                  const isGroup = key.startsWith('group:');
                  const ownerQQ = cfg.ownerQQ;
                  const ownerKey = ownerQQ ? `private:${ownerQQ}` : null;

                  if (isGroup) {
                    // 群聊静默：不向群内发送任何报错提示，直接私聊通知管理员 QQ
                    log(`[群聊静默拦截] 群聊 ${key} 遇到错误，群内已保持静默，转发私聊通知管理员 (${ownerKey})`);
                    if (ownerKey) {
                      try {
                        await sendToQQ(ownerKey, `⚠️【群聊报错拦截·已保持群内静默】\n📍 来源群：${key}\n🚨 错误详情：\n${safeMsg}${retryNotice}`);
                      } catch (notifyErr) {
                        log(`[群聊静默拦截] 管理员私聊通知失败:`, notifyErr?.message ?? notifyErr);
                      }
                    }
                  } else {
                    const displayErr = isChannelReject 
                      ? 'WorkBuddy 上游网关触发了渠道特征校验（code 11128，已自动重置并净化会话上下文），宝宝你直接发新消息即可继续对话啦～'
                      : safeMsg;
                    await sendToQQ(key, `⚠️ agent 处理出错：${displayErr}${retryNotice}`);
                  }

                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言出错，回到观望`);
                    }
                  }
                } else if (ended.reason.kind === 'aborted') {
                  log(`⏹️ 回合被中止 (${key})`);
                  await sendToQQ(key, '⏹️ 已停止');
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言中止，回到观望`);
                    }
                  }
                } else if (!ended.text.trim()) {
                  // completed 但没文本（纯工具调用回合）
                  log(`回合完成但无文本 (${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场回合无文本，回到观望`);
                    }
                  }
                }
              }
            } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
              // 学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
              try {
                if (frame.type === 'question/requested') {
                  await api.respond({
                    clientId: frame.clientId,
                    eventId: frame.eventId,
                    outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
                  });
                } else {
                  await api.respond({
                    clientId: frame.clientId,
                    eventId: frame.eventId,
                    outcome: { kind: 'result', value: 'rejected' }
                  });
                }
                log('学习会话自动跳过提问/审批');
              } catch (error) {
                log('自动响应学习会话提问/审批失败:', error?.message ?? error);
              }
            } else if (frame.type === 'question/requested') {
              const key = reverse.get(frame.sessionId);
              if (!key) continue;
              if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
              const lines = frame.questions.map((q, i) => {
                const qText = String(q.question ?? '');
                const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
                if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
                const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
                let s = `${i + 1}. ${safeQuestion}`;
                if (q.options?.length) {
                  const opts = q.options.map((o) => {
                    const label = String(o.label ?? '');
                    const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                    if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
                    return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
                  });
                  s += '\n   ' + opts.join(' ');
                }
                return s;
              });
              await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
              await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
            } else if (frame.type === 'approval/requested') {
              const key = reverse.get(frame.sessionId);
              if (!key) continue;
              if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
              const rawReason = frame.reason ?? '';
              const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
              if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
              const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
              const reason = safeReason ? `\n理由：${safeReason}` : '';
              const rawToolName = frame.toolName ?? '';
              const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
              if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
              const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
              await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
              await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
            } else if (frame.type === 'stream/error') {
              log('事件流错误:', frame.error);
            }
          }
          // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
          // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
          log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
        } catch (error) {
          log('事件流中断:', error?.message ?? error);
        } finally {
          // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
          // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
          collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
          social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
          sendToolSucceededSessions.clear();
          pendingSendToolCalls.clear();
          v2TurnStartAt.clear();
          toolCallNames.clear();
          pendingWakeKeys.clear();
          clearAllPendingWakeLeases();
          social.exitingSessions.clear();
          wakeConfigUpdatedKeys.clear();
          markReadCalledKeys.clear();
          wakeConfigMissCount.clear();
          dshNoSendRetriedSeq.clear();
          dshPlainMissStreak.clear();
          // 长轮询（qq_wait_for_messages）的租约也要清：它的 req.on('close') 在事件流
          // 断开时不一定触发，残留租约会用 429 卡住该会话最长 15 分钟的等待工具。
          activeWaits.clear();
        }
        if (framesThisStream > 0) {
          failureStreak = 0;
          retryMs = 3000;
        } else {
          failureStreak += 1;
          retryMs = Math.min(30000, retryMs * 2);
          if (failureStreak === 3) {
            log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 侧事件流协议/版本不匹配'
              + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
          }
        }
        await sleep(retryMs);
      }

  };
}


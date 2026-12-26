// 二代仿真模式：入口合包防抖顺延 + 发送前轻检（每轮最多拦一次、只盯同人/私聊/@）+ 群聊插话自动引用锚定。
import { looksLikeUnfinished, estimateTrpCompletion } from './v2-wait.js';

/** 统计近 45 秒内对方连发消息条数（爆发度），用于自适应拉宽合批窗口。 */
export function computeBurstiness45s(st, now = Date.now()) {
  const list = [...(Array.isArray(st?.recentMessages) ? st.recentMessages : []), ...(Array.isArray(st?.unread) ? st.unread : [])];
  if (!list.length) return 0;
  const cutoff = now - 45_000;
  const seen = new Set();
  let count = 0;
  for (const m of list) {
    if (!m || m.isSelf) continue;
    const t = Number(m.time || 0);
    if (t < cutoff) continue;
    const k = m.seq ?? m.messageId ?? `${t}:${m.userId || ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    count += 1;
  }
  return count;
}

/** U1 防骚扰：统计当前会话末尾机器人连续发出而用户尚未回复的条数。 */
export function computeUnansweredStreak(messages = []) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  let streak = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.isSelf) streak += 1;
    else break;
  }
  return streak;
}

/**
 * 生成当前回合的幂等指纹（与 bridge.js 中 runMindAfterResponse 口径一致）。
 */
export function computeTurnTag({ sessionId, v2TurnStartAt, st }) {
  const started = sessionId ? Number(v2TurnStartAt?.get?.(sessionId)) || 0 : 0;
  if (started > 0) return `t${started}`;
  return `w${Number(st?.wakeConfig?.lastWakeAt) || 0}`;
}

/**
 * 仅非人类连发聊天类的实时回调走 500ms 入口快轨；私聊、群 @ 与照片唤醒保留合批防抖与同人顺延。
 */
export function isFastTrackWakeReason(reason) {
  const base = String(reason ?? '').split(':')[0];
  return base === 'singRequest' || base === 'singPraise' || base === 'drawDone' || base === 'drawFailed';
}

/**
 * 计算唤醒合包窗口时长与顺延策略。
 */
export function computeBatchTiming({ key, st, wakeCfg, privateBatchEnabled = true, privateBatchWindowMs, incomingPlain, isFastTrack, now = Date.now() }) {
  const cfgBatchMs = Math.max(1000, Number(wakeCfg?.batchWindowMs) || 3500);
  const stBatchMs = Number(st?.wakeConfig?.batchWindowMs) || 0;
  const rawBatchMs = Math.max(cfgBatchMs, stBatchMs);

  const isPrivate = String(key).startsWith('private:');
  if (isPrivate && privateBatchEnabled === false) {
    return { baseMs: 0, maxMs: 0, initialMs: 50 };
  }
  const privMs = Number(privateBatchWindowMs);
  const baseMs = isPrivate && Number.isFinite(privMs) && privMs >= 500
    ? Math.min(3600000, Math.round(privMs))
    : rawBatchMs;

  const maxGroupMs = Math.max(baseMs, Number(wakeCfg?.maxBatchWindowMs) || 7500);
  const maxPrivateMs = Math.max(baseMs, Number(wakeCfg?.maxPrivateBatchWindowMs) || 12000);
  const maxMs = isPrivate ? maxPrivateMs : maxGroupMs;

  const trp = estimateTrpCompletion(incomingPlain);
  const burst = computeBurstiness45s(st, now);
  let initialMs = isFastTrack ? Math.min(baseMs, 500) : baseMs;
  if (!isFastTrack) {
    if (trp.unfinished) {
      const extra = trp.pTrp < 0.2 ? 2200 : 1500;
      initialMs = Math.min(maxMs, initialMs + extra);
    }
    if (burst >= 3) {
      initialMs = Math.min(maxMs, initialMs + Math.min(1800, (burst - 2) * 500));
    }
  }
  const holdAcrossInterjection = !isPrivate && !isFastTrack && trp.unfinished;

  return { baseMs, maxMs, initialMs, trp, burst, holdAcrossInterjection };
}

/**
 * 定时器已在倒计时时，同一说话人（或私聊）连续发话可温和顺延触发时刻，带上限防饥饿；
 * 若群聊中触发者在等半截话（holdAcrossInterjection），他人中途插嘴也温和顺延防打断原发言人。
 */
export function computeSlideFireAt({ key, st, wakeCfg, privateBatchEnabled = true, incomingUserId, incomingPlain, now = Date.now() }) {
  if (!st || !st.pendingWakeTimer || st.pendingWakeFastTrack) return null;
  const isPrivate = String(key).startsWith('private:');
  if (isPrivate && privateBatchEnabled === false) return null;
  const sameSpeaker = incomingUserId && st.pendingWakeTriggerUserId
    && String(incomingUserId) === String(st.pendingWakeTriggerUserId);
  const holdInterject = !isPrivate && !sameSpeaker && st.pendingWakeHoldAcrossInterjection === true;
  if (!isPrivate && !sameSpeaker && !holdInterject) return null;

  const startedAt = Number(st.pendingWakeStartedAt) || now;
  const maxMs = Number(st.pendingWakeMaxMs) || (isPrivate ? 12000 : 7500);
  const capAt = startedAt + maxMs;

  const extendBaseMs = Math.max(500, Number(wakeCfg?.batchExtendMs) || 1500);
  const trp = estimateTrpCompletion(incomingPlain);
  const extendMs = holdInterject
    ? Math.min(extendBaseMs, 1200)
    : (trp.unfinished ? Math.max(extendBaseMs, trp.pTrp < 0.2 ? 2800 : 2500) : extendBaseMs);
  const targetFireAt = Math.min(capAt, now + extendMs);
  const curFireAt = Number(st.pendingWakeFireAt) || 0;
  if (targetFireAt <= Math.max(now + 150, curFireAt + 100)) return null;
  return targetFireAt;
}

function findMessageByRef(list, ref) {
  if (!Array.isArray(list) || !ref) return null;
  const refStr = String(ref).trim();
  if (!refStr) return null;
  return list.find((m) => m && (String(m.messageId ?? '') === refStr || String(m.seq ?? '') === refStr)) || null;
}

const QUOTE_FILLER_TOKENS = new Set([
  '哈基米', '哈基米', '青青', '肥鱼', '哈哈', '呵呵', '嘿嘿', '嘻嘻', '确实', '什么', '怎么', '为什么',
  '这个', '那个', '这样', '那样', '这么', '那么', '今天', '明天', '昨天', '现在', '时候', '刚才',
  '感觉', '好像', '已经', '有点', '看看', '大家', '知道', '觉得', '还是', '但是', '不过', '所以',
  '因为', '如果', '然后', '可以', '真的', '就是', '不是', '没有', '一个', '一下', '一起', '不吃',
  '想吃', '要吃', '吃了', '吃啥', '这是', '那是', '我要', '你也', '我也', '你这', '我这', '好笑'
]);

const MEDIA_REF_RE = /(?:这(?:张|个)?图|那(?:张|个)?图|图里|画得|截图|表情包|照片|好笑|搞笑)/;

function stripQuoteAndAtPrefix(raw) {
  return String(raw || '')
    .replace(/^\[引用\s+[^\]]*\]\s*/g, '')
    .replace(/(?:^|\s)@[^\s]+/g, ' ')
    .replace(/\[(?:图片|表情|语音|视频|CQ:[^\]]+)\]/g, ' ')
    .trim();
}

function extractTopicTokens(raw) {
  const clean = stripQuoteAndAtPrefix(raw).toLowerCase();
  const tokens = new Set();
  for (const w of clean.match(/[a-z0-9_]{2,}/g) || []) {
    if (!QUOTE_FILLER_TOKENS.has(w)) tokens.add(w);
  }
  for (const run of clean.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!QUOTE_FILLER_TOKENS.has(bg)) tokens.add(bg);
    }
  }
  return tokens;
}

const UNSAFE_SHORT_ALIASES = new Set([
  '非常', '特别', '赶紧', '赶快', '继续', '可能', '应该', '一定', '本来', '原本',
  '超级', '十分', '完全', '绝对', '开心', '快乐', '可爱', '温柔', '聪明', '厉害',
  '笨蛋', '傻瓜', '大佬', '老板', '同学', '朋友', '先生', '女士', '小姐'
]);

function extractSpeakerAliases(candidate) {
  const aliases = [];
  const rawSender = String(candidate?.sender || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  if (rawSender) {
    for (const part of rawSender.split(/[@_\-\s/|·]+/)) {
      const p = part.trim();
      if (!p) continue;
      if (/^[\u4e00-\u9fff]$/.test(p)) {
        aliases.push(p + p, `${p}哥`, `${p}姐`, `阿${p}`, `@${p}`);
      } else if (p.length >= 2) {
        aliases.push(p);
        if (/^[\u4e00-\u9fff]{3,}$/.test(p)) {
          const p2 = p.slice(0, 2);
          const isUnsafePrefix = QUOTE_FILLER_TOKENS.has(p2) || UNSAFE_SHORT_ALIASES.has(p2) || /^(.)\1$/.test(p2);
          if (isUnsafePrefix) {
            aliases.push(`@${p2}`, `${p2}哥`, `${p2}姐`);
          } else {
            aliases.push(p2);
          }
        }
      }
    }
  }
  if (candidate?.isOwner === true) {
    aliases.push('主人', '笨蛋主人');
  }
  return [...new Set(aliases.filter(Boolean))];
}

function selectAutoQuoteCandidate({ eligible, replyText, turnTag, alreadySentInTurn, lastAutoQuoted }) {
  if (!eligible.length) return null;
  const deduped = eligible.filter(
    (c) => !(lastAutoQuoted && lastAutoQuoted.turnTag === turnTag && String(lastAutoQuoted.mid) === c.mid)
  );
  if (!deduped.length) return null;

  const speakerKey = (c) => String(c.userId ?? c.sender ?? '').trim();
  const distinctSpeakers = new Set(deduped.map(speakerKey).filter(Boolean));
  const replyStr = String(replyText || '').trim();

  if (!replyStr) {
    if (distinctSpeakers.size <= 1) {
      const direct = [...deduped].reverse().find((c) => c.atSelf || c.quoteTargetIsSelf);
      const picked = direct || deduped[deduped.length - 1];
      return { mid: picked.mid, reason: '单一发言人无文本兼容' };
    }
    const directCandidates = deduped.filter((c) => c.atSelf || c.quoteTargetIsSelf);
    const directSpeakers = new Set(directCandidates.map(speakerKey).filter(Boolean));
    if (directSpeakers.size === 1) {
      const picked = directCandidates[directCandidates.length - 1];
      return { mid: picked.mid, reason: '唯一@提及兜底' };
    }
    return null;
  }

  const replyLower = replyStr.toLowerCase();
  const replyTokens = extractTopicTokens(replyStr);
  const mentionsMedia = MEDIA_REF_RE.test(replyStr);

  const scored = deduped.map((c, idx) => {
    const rawBody = String(c.plain || c.text || '');
    const bodyTokens = extractTopicTokens(rawBody);
    let lexicalHits = 0;
    for (const tok of replyTokens) {
      if (bodyTokens.has(tok)) lexicalHits += 1;
    }
    const lexicalScore = Math.min(12, lexicalHits * 3);

    const aliases = extractSpeakerAliases(c);
    const hasSpeakerHit = aliases.some((a) => replyLower.includes(a.toLowerCase()));
    const speakerScore = hasSpeakerHit ? 5 : 0;

    const hasMedia = c.hasMedia === true
      || (Array.isArray(c.media) && c.media.length > 0)
      || /\[(?:图片|表情)/.test(rawBody);
    const mediaScore = mentionsMedia && hasMedia ? 2 : 0;

    const matchScore = speakerScore + lexicalScore + mediaScore;
    const directBonus = (c.atSelf || c.quoteTargetIsSelf) ? 0.5 : 0;
    // 话题/说话人匹配决定主次；同分优先选带话题词的较早起头或最新同话
    const totalScore = matchScore + directBonus + (idx / Math.max(1, deduped.length)) * 0.05;
    return { c, speaker: speakerKey(c), matchScore, speakerScore, lexicalScore, mediaScore, totalScore };
  }).sort((a, b) => b.totalScore - a.totalScore);

  const best = scored[0];
  if (!best || best.matchScore < 2) {
    if (distinctSpeakers.size === 1 && !alreadySentInTurn) {
      const direct = [...deduped].reverse().find((c) => c.atSelf || c.quoteTargetIsSelf);
      const picked = direct || deduped[deduped.length - 1];
      return { mid: picked.mid, reason: '单一发言人兜底' };
    }
    return null;
  }

  const competingOther = scored.find(
    (s) => s.speaker !== best.speaker && s.matchScore >= Math.max(2, best.matchScore - 1)
  );
  if (competingOther) {
    return null;
  }

  const tags = [];
  if (best.speakerScore > 0) tags.push('称呼匹配');
  if (best.lexicalScore > 0) tags.push('话题词重合');
  if (best.mediaScore > 0) tags.push('看图指代');
  return { mid: best.c.mid, reason: tags.join('+') || '语义匹配' };
}

/**
 * 发送前轻检：
 * 1. 比对 st.unread 中模型尚未见过（seq > seenSeq）的新消息；
 * 2. 仅当新消息来自私聊、本轮对话对象（同说话人/被引用人/被@人）或新 @/引用 哈基米时才拦截，
 *    且同一回合最多拦截 preSendMaxInterceptsPerTurn（默认 1）次；
 * 3. 群聊中若只有无关群友插话导致未拦截，且未主动传 replyToMessageId/atUserId，
 *    根据称呼与话题重合从最近 120 秒已读消息中选择明确对应目标（宁缺毋滥，多话题模糊时不盲目引用）。
 */
export function evaluatePreSendGuard({
  key,
  st,
  turnTag,
  seenSeq,
  alreadySentInTurn = false,
  replyToMessageId = null,
  atUserId = null,
  replyText = '',
  sendCfg = {},
  now = Date.now()
}) {
  const unread = Array.isArray(st?.unread) ? st.unread : [];
  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  const unseen = unread.filter((m) => m && !m.isSelf && Number.isSafeInteger(m.seq) && m.seq > seenSeq);
  if (unseen.length === 0) {
    return { action: 'allow', unseenCount: 0 };
  }

  const isPrivate = String(key).startsWith('private:');
  const relevantUserIds = new Set();
  if (atUserId != null && String(atUserId).trim()) {
    relevantUserIds.add(String(atUserId).trim());
  }
  const replyRef = replyToMessageId != null ? String(replyToMessageId).trim() : '';
  if (replyRef) {
    const quoted = findMessageByRef(unread, replyRef) || findMessageByRef(recent, replyRef);
    if (quoted?.userId != null) relevantUserIds.add(String(quoted.userId));
  }

  const seenIncomingFromUnread = unread.filter(
    (m) => m && !m.isSelf && (!Number.isSafeInteger(m.seq) || m.seq <= seenSeq)
  );
  const seenIncoming = seenIncomingFromUnread.length > 0
    ? seenIncomingFromUnread
    : recent.filter((m) => m && !m.isSelf && (!Number.isSafeInteger(m.seq) || m.seq <= seenSeq));

  for (const m of seenIncoming.slice(-3)) {
    if (m?.userId != null) relevantUserIds.add(String(m.userId));
  }

  const relevantUnseen = isPrivate
    ? unseen
    : unseen.filter((m) => (m.userId != null && relevantUserIds.has(String(m.userId)))
      || m.atSelf === true
      || m.quoteTargetIsSelf === true);

  const enabled = sendCfg?.preSendCheckEnabled !== false;
  const maxIntercepts = Math.max(1, Number(sendCfg?.preSendMaxInterceptsPerTurn) || 1);
  const prevGuard = st?._preSendGuard && st._preSendGuard.turnTag === turnTag
    ? st._preSendGuard
    : { turnTag, count: 0 };

  if (enabled && !alreadySentInTurn && prevGuard.count < maxIntercepts && relevantUnseen.length > 0) {
    return {
      action: 'intercept',
      turnTag,
      nextCount: prevGuard.count + 1,
      maxIntercepts,
      unseen,
      relevantUnseen
    };
  }

  let autoReplyToMessageId = null;
  let autoQuoteReason = null;
  if (!isPrivate && sendCfg?.autoQuoteOnInterleave !== false && !replyRef && !(atUserId != null && String(atUserId).trim())) {
    const eligible = [];
    for (const candidate of seenIncoming.slice(-10)) {
      const mid = candidate?.messageId != null ? String(candidate.messageId).trim() : '';
      if (!/^-?[1-9]\d*$/.test(mid)) continue;
      const ageMs = now - Number(candidate.time || 0);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 120_000) {
        eligible.push({ ...candidate, mid });
      }
    }
    const chosen = selectAutoQuoteCandidate({
      eligible,
      replyText,
      turnTag,
      alreadySentInTurn,
      lastAutoQuoted: st?._lastAutoQuoted || null
    });
    if (chosen) {
      autoReplyToMessageId = chosen.mid;
      autoQuoteReason = chosen.reason;
    }
  }

  return {
    action: 'allow',
    unseenCount: unseen.length,
    skippedOtherTopic: relevantUnseen.length === 0,
    ...(autoReplyToMessageId ? { autoReplyToMessageId, autoQuoteReason } : {})
  };
}

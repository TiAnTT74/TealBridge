/**
 * 同伴机器人对垒与对聊限制跟踪器（防双机死锁与无限刷屏 · 方案二 + 动态随机轮数）
 */
export class BotPeerTracker {
  constructor() {
    this.states = new Map(); // key -> { consecutiveTurns, targetTurns, inCooldownUntil, lastTurnRecordedAt, lastSelfSentAt, lastBotSender }
  }

  getState(key) {
    let s = this.states.get(key);
    if (!s) {
      s = {
        consecutiveTurns: 0,
        targetTurns: null,
        inCooldownUntil: 0,
        lastTurnRecordedAt: 0,
        lastSelfSentAt: 0,
        lastBotSender: null
      };
      this.states.set(key, s);
    }
    return s;
  }

  isBotPeer(uin, config) {
    if (!config || config.enabled === false) return false;
    const list = Array.isArray(config.botUins) ? config.botUins.map((x) => String(x).trim()) : [];
    return list.includes(String(uin).trim());
  }

  // 检查名单内机器人在该群是否处于冷却期
  isBotInCooldown(key, botUin, config) {
    if (!this.isBotPeer(botUin, config)) return false;
    const s = this.getState(key);
    return s.inCooldownUntil > Date.now();
  }

  // 当收到名单内机器人发言（且不在冷却期内）
  onBotMessage(key, botUin, config, logger = console.log) {
    if (!this.isBotPeer(botUin, config)) return;
    const s = this.getState(key);
    const now = Date.now();

    // 如果距离上一轮对话已超过 3 分钟（180s），说明上一段对垒早已自然停止，开启全新对垒
    if (s.lastTurnRecordedAt > 0 && now - s.lastTurnRecordedAt > 180000) {
      s.consecutiveTurns = 0;
      s.targetTurns = null;
    }

    // 若开启一段全新对话（尚未设定目标轮数），动态 roll 目标轮数
    if (s.targetTurns === null) {
      const min = Math.max(1, Number(config.turnRange?.[0]) || 1);
      const max = Math.max(min, Number(config.turnRange?.[1]) || 5);
      s.targetTurns = Math.floor(Math.random() * (max - min + 1)) + min;
      s.consecutiveTurns = 0;
      s.lastBotSender = String(botUin).trim();
      s.lastTurnRecordedAt = now;
      logger(`[bot-peers] 开启与机器人 ${botUin} 的新对话，群 ${key} 本次随机对垒上限: ${s.targetTurns} 轮 (范围: ${min}~${max})`);
    }
  }

  // 当真人群友在群里发言（方案二核心逻辑）
  onHumanMessage(key, config, logger = console.log) {
    if (!config || config.enabled === false) return;
    if (config.resetOnHuman !== false) {
      const s = this.getState(key);
      // 只有在处于静默冷却期时，群友发言打破冷场才提前解除冷却
      // 绝不在对垒进行中途随意清零，避免围观群友发言导致机器对垒计数器永远无法达标
      if (s.inCooldownUntil > Date.now()) {
        s.inCooldownUntil = 0;
        s.consecutiveTurns = 0;
        s.targetTurns = null;
        s.lastBotSender = null;
        logger(`[bot-peers] 收到真人群友发言打破冷场，群 ${key} 的双机静默冷却提前解除`);
      }
    }
  }

  // 当哈基米向群内发送了消息（完成一次问答回路）
  onSelfSent(key, config, logger = console.log) {
    if (!config || config.enabled === false) return;
    const s = this.getState(key);
    // 只有在正处于对垒对话中（targetTurns 已设定）才计入轮数
    if (s.targetTurns !== null) {
      const now = Date.now();
      // 防连发抖动：5 秒内的哈基米连续气泡合并为 1 轮
      if (now - (s.lastSelfSentAt || 0) < 5000) return;
      s.lastSelfSentAt = now;
      s.lastTurnRecordedAt = now;
      s.consecutiveTurns++;
      logger(`[bot-peers] 与机器人 ${s.lastBotSender || ''} 对垒进展: 第 ${s.consecutiveTurns}/${s.targetTurns} 轮`);
      if (s.consecutiveTurns >= s.targetTurns) {
        const cooldownMs = Number(config.cooldownMs) || 900000;
        s.inCooldownUntil = now + cooldownMs;
        const target = s.targetTurns;
        s.consecutiveTurns = 0;
        s.targetTurns = null;
        logger(`[bot-peers] 与机器人对垒已达本轮随机上限 (${target} 轮)，群 ${key} 进入静默冷却 ${(cooldownMs / 1000).toFixed(0)}s 直至真人群友插话或超时。`);
      }
    }
  }

  // 获取当前所有会话的运行状态，供控制台查询
  getSummary() {
    const list = [];
    const now = Date.now();
    for (const [key, s] of this.states.entries()) {
      const inCooldown = s.inCooldownUntil > now;
      if (s.consecutiveTurns > 0 || inCooldown) {
        list.push({
          key,
          consecutiveTurns: s.consecutiveTurns,
          targetTurns: s.targetTurns,
          inCooldown,
          cooldownRemainingSec: inCooldown ? Math.ceil((s.inCooldownUntil - now) / 1000) : 0,
          lastBotSender: s.lastBotSender
        });
      }
    }
    return list;
  }
}

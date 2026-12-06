// src/mind/social.js
// 群友关系网、归属消歧与同伴认知引擎
// 包含：FSRS 幂律衰减关系网、指代归属消歧、串位防乱认主

import fs from 'node:fs';
import path from 'node:path';

// 可选：同群其他友方机器人档案（默认空，由管理员按需补充）
const PEER_BOTS = [];

export class SocialEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.relationsFile = path.join(this.dataDir, 'relations-people.jsonl');
    // 好感变更流水（2026-11-10 移植自矩阵庭院 favor-core 的审计口径）：
    // 记「谁 / 因为什么 / 加减多少 / 前后值」，只追加，不参与检索。
    this.auditFile = path.join(this.dataDir, 'relations-audit.jsonl');
    this.ownerQQ = String(options.ownerQQ || '');
    // 负向调整的进程内频率表：userId -> { lastAt, hourKey, hourNeg }
    this.adjustLog = new Map();
    // 审计流水轮转：单文件长到 8MB 就滚成 .1（只留一代），避免永久增长。
    this.auditRotateBytes = Math.max(1024 * 1024, Number(options.auditRotateBytes) || 8 * 1024 * 1024);
    this.auditWrites = 0;
  }

  /** 追加一条好感变更流水；写失败静默。 */
  appendAudit(entry) {
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true });
      fs.appendFileSync(this.auditFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
      this.auditWrites += 1;
      // 每 500 条查一次大小，避免每条都 stat。
      if (this.auditWrites % 500 === 0) this.maybeRotateAudit();
    } catch {}
  }

  maybeRotateAudit() {
    try {
      const st = fs.statSync(this.auditFile);
      if (st.size <= this.auditRotateBytes) return;
      const old = `${this.auditFile}.1`;
      try { fs.rmSync(old, { force: true }); } catch {}
      fs.renameSync(this.auditFile, old);
    } catch {}
  }

  /**
   * 负向/额外好感调整（矩阵庭院「负向直通」的轻量版）。
   * ⚠️ 与表格里的原方案有差异：这里不额外调一次模型判断，只由桥接侧的关键词规则触发，
   *    目的是零额外 token。规则触发点在 MindOrchestrator.afterResponse。
   * @param {string} userId
   * @param {Object} opts { delta, reason, source, name }
   */
  adjustPerson(userId, { delta = 0, reason = '', source = 'rule', name = '' } = {}) {
    if (!userId || (this.ownerQQ && String(userId) === this.ownerQQ)) return null;
    const d = Math.max(-5, Math.min(2, Number(delta) || 0));
    if (!d) return null;
    const now = Date.now();
    const hourKey = new Date(now).toISOString().slice(0, 13);
    const rec = this.adjustLog.get(String(userId)) || { lastAt: 0, hourKey, hourNeg: 0 };
    if (rec.hourKey !== hourKey) { rec.hourKey = hourKey; rec.hourNeg = 0; }
    // 5 分钟冷静期 + 每小时负向总额 10 分：防模型/规则滥用
    if (d < 0 && now - rec.lastAt < 5 * 60_000) return null;
    if (d < 0 && rec.hourNeg + Math.abs(d) > 10) return null;

    const all = this.loadRelations();
    const idx = all.findIndex((r) => r && r.userId === String(userId));
    let row = idx >= 0 ? { ...this.decayRow(all[idx]) } : null;
    if (!row) {
      row = {
        userId: String(userId),
        name: String(name || userId),
        interactions: 0,
        closeness: 10,
        stability: 1.0,
        lastSeenAt: new Date(now).toISOString(),
        peerNote: this.checkPeerFish(userId)?.note || null,
        suspect: false
      };
      all.push(row);
    } else {
      all[idx] = row;
    }
    const before = Number(row.closeness) || 10;
    const after = Math.max(10, Math.min(78, before + d));
    if (after === before) return null;
    row.closeness = after;
    row.lastAdjustAt = new Date(now).toISOString();
    if (!row.name && name) row.name = String(name);
    this.saveRelations(all);
    rec.lastAt = now;
    if (d < 0) rec.hourNeg += Math.abs(d);
    this.adjustLog.set(String(userId), rec);
    this.appendAudit({
      userId: String(userId),
      name: String(row.name || ''),
      before,
      after,
      delta: after - before,
      reason: String(reason || '').slice(0, 120),
      source
    });
    return row;
  }

  loadRelations() {
    try {
      if (!fs.existsSync(this.relationsFile)) return [];
      return fs.readFileSync(this.relationsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  saveRelations(rows) {
    try {
      fs.mkdirSync(path.dirname(this.relationsFile), { recursive: true });
      fs.writeFileSync(this.relationsFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    } catch {}
  }

  /**
   * 检查是否属于赛博同类鱼生态
   */
  checkPeerFish(userId) {
    return PEER_BOTS.find((b) => b.qq === String(userId)) || null;
  }

  /**
   * 串位冒认检测：群友是否在冒用主人的亲昵词或把主人的专属互动张冠李戴
   */
  looksMisattributed(text, userId) {
    if (this.ownerQQ && String(userId) === this.ownerQQ) return false;
    const s = String(text || '');
    // 提到主人专属亲昵
    if (/老公|亲爱的|宝贝|心疼我|护着我|把我当/.test(s)) {
      return { suspect: true, reason: '群友出现主人专属亲昵动作，已打可疑标记' };
    }
    return { suspect: false };
  }

  /**
   * 关系自然衰减（FSRS 幂律 + 稳定性决定半衰）：
   * 几天不聊自然回落、聊一次回升一点。半衰期 = 3 + 记忆稳定性(1~30) 天，
   * 底线是初始好感 10——她会淡忘，但不会把认识过的人彻底归零。
   * 只在展示与写入时计算，读路径不落盘，避免每条消息都写文件。
   */
  decayRow(row, nowMs = Date.now()) {
    if (!row || !row.lastSeenAt) return row;
    const days = (nowMs - (Date.parse(row.lastSeenAt) || nowMs)) / 86400000;
    if (days <= 0.5) return row;
    const halfLifeDays = 3 + Math.max(1, Math.min(30, Number(row.stability) || 1)) * 0.9;
    const factor = Math.pow(0.5, days / halfLifeDays);
    return { ...row, closeness: Math.max(10, 10 + ((Number(row.closeness) || 10) - 10) * factor) };
  }

  /**
   * 更新群友互动触碰 (FSRS 幂律衰减体系)
   */
  touchPerson(userId, { name = '', text = '', deltaAffection = 1 } = {}) {
    if (!userId || (this.ownerQQ && String(userId) === this.ownerQQ)) {
      // 主人完全排除在群友表之外
      return null;
    }

    const all = this.loadRelations();
    const idx = all.findIndex((r) => r.userId === String(userId));
    // 先按停联时长自然衰减，再在衰减后的底子上累加本次互动
    let row = idx >= 0 ? { ...this.decayRow(all[idx]) } : null;
    const now = Date.now();
    const beforeCloseness = row ? (Number(row.closeness) || 10) : 10;

    if (!row) {
      row = {
        userId: String(userId),
        name: String(name || userId),
        interactions: 1,
        closeness: 10,     // 初始好感度
        stability: 1.0,    // 记忆稳定性 S
        lastSeenAt: new Date(now).toISOString(),
        peerNote: this.checkPeerFish(userId)?.note || null,
        suspect: false
      };
      all.push(row);
    } else {
      all[idx] = row;
      row.interactions = (row.interactions || 0) + 1;
      row.name = name || row.name;

      // 稳定性增长：互动越多，忘得越慢
      row.stability = Math.min(30.0, (row.stability || 1.0) + 0.2);

      // 好感度增加，封顶 78（最多到普通朋友，深层信任只归主人）
      row.closeness = Math.min(78, (row.closeness || 10) + deltaAffection);
      row.lastSeenAt = new Date(now).toISOString();

      // 串位安全复核
      const mis = this.looksMisattributed(text, userId);
      if (mis.suspect) row.suspect = true;
    }

    this.saveRelations(all);
    // 2026-11-10：每笔互动也进流水，方便复盘「好感为什么涨/为什么不涨」
    const afterCloseness = Number(row.closeness) || 10;
    if (afterCloseness !== beforeCloseness || idx < 0) {
      this.appendAudit({
        userId: String(userId),
        name: String(row.name || ''),
        before: beforeCloseness,
        after: afterCloseness,
        delta: afterCloseness - beforeCloseness,
        reason: String(text || '').slice(0, 80),
        source: 'interaction'
      });
    }
    return row;
  }

  /** 获取当前面对群友的相处提醒行 */
  renderPersonHint(userId) {
    if (!userId || (this.ownerQQ && String(userId) === this.ownerQQ)) {
      return '';
    }

    const peer = this.checkPeerFish(userId);
    if (peer) {
      return `【相处特别注意】对方是「${peer.nickname}」：${peer.note}`;
    }

    const all = this.loadRelations();
    const row = this.decayRow(all.find((r) => r.userId === String(userId)));
    if (!row) return '';

    let tag = '陌生';
    if (row.closeness > 50) tag = '挺熟的群友';
    else if (row.closeness > 25) tag = '经常见面的群友';
    else if (row.interactions > 3) tag = '说过几句话';

    return `【眼前这个人】${row.name}（互动关系：${tag}，好感度 ${Math.round(row.closeness)}/78）${row.suspect ? ' [注意：曾有越界称呼，保持礼貌距离]' : ''}`;
  }
}

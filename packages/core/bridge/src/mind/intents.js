// src/mind/intents.js
// 主人待办与意向驱动引擎 (Intents & Owner Reminders Engine)
// 包含两大核心能力：
//   1. 主人定时待办 (Owner Reminders)：到点后她以自己的人格与口吻主动提起；睡眠时不吵醒，醒来后再提醒
//   2. 心愿唤醒 (Owner Revive Promise)：主人在控制台点击“我想捡起来”，通过 promise 通道注入，让她在后续私聊中主动找主人开启该话题

import fs from 'node:fs';
import path from 'node:path';
import { replyMentionsIntent } from './scribe-guard.js';

function readJsonl(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeJsonl(file, rows) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  } catch {}
}

export class IntentsEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.intentsFile = path.join(this.dataDir, 'intents.jsonl');
    this.ownerQQ = String(options.ownerQQ || '');
  }

  getIntents() {
    return readJsonl(this.intentsFile);
  }

  getPendingIntents() {
    return this.getIntents().filter((it) => it && it.status === 'pending');
  }

  /**
   * 添加一条意向或待办提醒
   * @param {Object} param0
   * @param {string} param0.text 待办内容或心愿文本
   * @param {number} [param0.dueAt] 提醒时间戳（ms），默认为当前
   * @param {'owner'|'owner-revive'} [param0.from] 来源：owner (主人安排待办) / owner-revive (心愿唤醒)
   * @param {string} [param0.toPerson] 提醒对象，默认为主人
   */
  addIntent({ text, dueAt = Date.now(), from = 'owner', toPerson = '' }) {
    const t = String(text || '').trim();
    if (!t) return null;

    const all = this.getIntents();
    const intent = {
      id: `it_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text: t.slice(0, 120),
      dueAt: Number(dueAt) || Date.now(),
      from: ['owner', 'owner-revive'].includes(from) ? from : 'owner',
      toPerson: toPerson || this.ownerQQ,
      status: 'pending', // 'pending' | 'done' | 'cancelled' | 'shelved'
      tries: 0,
      createdAt: new Date().toISOString()
    };

    all.push(intent);
    if (all.length > 300) all.splice(0, all.length - 300);
    writeJsonl(this.intentsFile, all);
    return intent;
  }

  /** 撤回/取消待办提醒 */
  cancelIntent(intentId) {
    const all = this.getIntents();
    const it = all.find((x) => x && x.id === intentId);
    if (!it) return false;
    it.status = 'cancelled';
    it.cancelledAt = new Date().toISOString();
    writeJsonl(this.intentsFile, all);
    return true;
  }

  /**
   * 获取当前到期、需要提醒的待办事项
   * 遵循人性化生命节律：
   * 1. 若哈基米当前正在睡觉，返回空数组，不诈尸吵醒！等醒来后再自然提起
   * 2. 超过 6 小时未触发的待办自动标记为 shelved（封存搁置），防止陈旧过期提醒突然诈尸
   */
  getDueIntents(now = Date.now(), isSleeping = false) {
    if (isSleeping) {
      return []; // 睡觉时不吵醒，醒来后再提醒
    }

    const all = this.getIntents();
    let changed = false;
    const dueList = [];

    for (const it of all) {
      if (!it || it.status !== 'pending') continue;
      const due = Number(it.dueAt) || 0;
      if (!due || due > now) continue;

      // 超过 6 小时已过期：归档并封存
      if (now - due > 6 * 3600 * 1000) {
        it.status = 'shelved';
        it.shelvedAt = new Date(now).toISOString();
        changed = true;
        continue;
      }

      dueList.push(it);
    }

    if (changed) writeJsonl(this.intentsFile, all);
    return dueList;
  }

  /** 记录一次提示注入，超过 5 轮仍未真正提及则暂搁置而非误判已履约 */
  recordImpression(intentId) {
    const all = this.getIntents();
    const it = all.find((x) => x && x.id === intentId);
    if (!it) return;
    it.tries = (Number(it.tries) || 0) + 1;
    it.lastImpressedAt = Date.now();
    if (it.tries >= 5) {
      it.status = 'shelved';
      it.shelvedAt = new Date().toISOString();
    }
    writeJsonl(this.intentsFile, all);
  }

  /** B7 原句核销：仅当近期注入过的待办被回复正文实际提及，才标记 done。 */
  settleFromReply(replyText, now = Date.now()) {
    const rep = String(replyText || '').trim();
    if (!rep) return [];
    const all = this.getIntents();
    const settled = [];
    for (const it of all) {
      if (!it || it.status !== 'pending' || !it.lastImpressedAt) continue;
      if ((now - Number(it.lastImpressedAt)) > 15 * 60 * 1000) continue;
      if (replyMentionsIntent(rep, it.text)) {
        it.status = 'done';
        it.doneAt = new Date(now).toISOString();
        it.settledByReply = true;
        settled.push(it.id);
      }
    }
    if (settled.length) writeJsonl(this.intentsFile, all);
    return settled;
  }
}

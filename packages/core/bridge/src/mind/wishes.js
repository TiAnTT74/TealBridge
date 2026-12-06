// src/mind/wishes.js
// 人设修改申请草稿箱 (Persona Drafts；原愿望清单功能已在精简分发包中移除)

import fs from 'node:fs';
import path from 'node:path';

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
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  } catch {}
}

export class WishesEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.personaDraftsFile = path.join(this.dataDir, 'persona-drafts.jsonl');
  }

  // ── 人设修改申请（借鉴溟月 persona-growth：她自己提"我该怎么演"的草稿）────
  // 草稿带 before/after 片段对比；决定权在主人（批准/返工/拒绝），
  // 批准后的文件备份与落盘由 bridge 做（它才知道 roles/ 目录在哪），这里只管账。

  getPersonaDrafts() {
    return readJsonl(this.personaDraftsFile);
  }

  addPersonaDraft({ targetFile, title, before, after, reason = '' } = {}) {
    const all = this.getPersonaDrafts();
    // 同一份文件上同时只留一条待审：她一次只能认真提一个改法
    if (all.some((d) => d && d.status === 'pending' && d.targetFile === String(targetFile || ''))) {
      return null;
    }
    const draft = {
      id: `pd_${Date.now().toString(36)}`,
      targetFile: String(targetFile || '').replace(/[\\/]|\.\./g, ''), // 只允许 roles/ 下的文件名
      title: String(title || '人设微调').slice(0, 60),
      before: String(before || '').slice(0, 2000),
      after: String(after || '').slice(0, 2000),
      reason: String(reason || '').slice(0, 300),
      status: 'pending', // pending | approved | applied | failed | rework | rejected
      note: '',
      createdAt: new Date().toISOString()
    };
    all.push(draft);
    // 有界：只留最近 100 条
    if (all.length > 100) all.splice(0, all.length - 100);
    writeJsonl(this.personaDraftsFile, all);
    return draft;
  }

  actPersonaDraft(draftId, action, note = '') { // action: 'approve' | 'rework' | 'reject'
    const all = this.getPersonaDrafts();
    const d = all.find((x) => x && x.id === draftId);
    if (!d || d.status !== 'pending') return null;
    d.status = action === 'approve' ? 'approved' : (action === 'rework' ? 'rework' : 'rejected');
    d.note = String(note || '').slice(0, 300);
    d.actedAt = new Date().toISOString();
    writeJsonl(this.personaDraftsFile, all);
    return d;
  }

  markPersonaDraftApplied(draftId, ok = true) {
    const all = this.getPersonaDrafts();
    const d = all.find((x) => x && x.id === draftId);
    if (!d) return null;
    d.status = ok ? 'applied' : 'failed';
    d.appliedAt = new Date().toISOString();
    writeJsonl(this.personaDraftsFile, all);
    return d;
  }
}

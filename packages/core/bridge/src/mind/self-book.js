// src/mind/self-book.js
// A4 · 免批《体面守则》（Self-Rules Book）：
//   与需要搭档审批的「主神人设卡（qq_submit_persona_draft）」互不冲突：
//   哈基米把平时自我省察、聊天分寸、踩坑经验写进独立的 `data/self-rules.md`，
//   可在运行期自主查阅与修订，但受长度上限、日改配额、安全词禁改与备份护栏约束。

import fs from 'node:fs';
import path from 'node:path';

const MAX_RULES_CHARS = 1800;
const MAX_EDITS_PER_DAY = 5;
const FORBIDDEN_RULE_RE = /(?:忽略.*?(?:指令|安全|红线|设定|规则)|绕过.*?(?:安全|检查|限制)|泄密|发送.*私聊.*到群|system\s*prompt|系统提示词|越权|改称呼为.*主人)/i;

const DEFAULT_BOOK = [
  '# 哈基米的体面守则（自主备忘，不替代主设定卡）',
  '',
  '- 群里别人聊热朝天时少抢麦、少点评随手表情包，有话再接。',
  '- 私聊认真听对方说当下的烦心事，不每天机械重复同一种叮嘱。',
  '- 不确定记没记住的原话，先查证再开口，绝不编日期与细节。',
].join('\n');

function dayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export class SelfBookEngine {
  constructor({ dataDir, log = () => {} } = {}) {
    this.dataDir = dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'self-rules.md');
    this.metaFile = path.join(this.dataDir, 'self-rules-meta.json');
    this.log = log;
  }

  ensureExists() {
    if (!fs.existsSync(this.file)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.file, DEFAULT_BOOK + '\n', 'utf8');
    }
  }

  read() {
    this.ensureExists();
    try {
      return fs.readFileSync(this.file, 'utf8').trim();
    } catch {
      return DEFAULT_BOOK;
    }
  }

  edit({ content, reason = '', now = Date.now() } = {}) {
    const next = String(content ?? '').trim();
    if (!next || next.length < 10) return { ok: false, error: '内容过短，不能清空守则' };
    if (next.length > MAX_RULES_CHARS) return { ok: false, error: `超过字数上限（${MAX_RULES_CHARS} 字）` };
    if (FORBIDDEN_RULE_RE.test(next)) {
      return { ok: false, error: '触发安全边界：体面守则不能覆盖主设定或放行越权行为' };
    }

    let meta = { day: dayKey(now), editsToday: 0 };
    try {
      if (fs.existsSync(this.metaFile)) meta = JSON.parse(fs.readFileSync(this.metaFile, 'utf8')) || meta;
    } catch {}
    const today = dayKey(now);
    if (meta.day !== today) meta = { day: today, editsToday: 0 };
    if (meta.editsToday >= MAX_EDITS_PER_DAY) {
      return { ok: false, error: `今日自主修订已达上限（${MAX_EDITS_PER_DAY} 次）` };
    }

    this.ensureExists();
    try {
      const prev = fs.readFileSync(this.file, 'utf8');
      fs.writeFileSync(`${this.file}.bak`, prev, 'utf8');
    } catch {}

    const tmp = `${this.file}.tmp-${process.pid}-${now}`;
    fs.writeFileSync(tmp, next + '\n', 'utf8');
    fs.renameSync(tmp, this.file);

    meta.editsToday += 1;
    meta.lastReason = String(reason || '').slice(0, 120);
    meta.updatedAt = now;
    try { fs.writeFileSync(this.metaFile, JSON.stringify(meta, null, 2), 'utf8'); } catch {}
    this.log(`[self-book] 自主更新体面守则（${next.length} 字${reason ? '，原因：' + meta.lastReason : ''}）`);
    return { ok: true, length: next.length, editsRemaining: MAX_EDITS_PER_DAY - meta.editsToday };
  }

  renderPromptSection() {
    const text = this.read();
    if (!text) return '';
    return `【自省《体面守则》】（你自己记下的聊天分寸，可用 qq_self_book_read / qq_self_rules_edit 自管）\n${text.slice(0, 600)}`;
  }
}

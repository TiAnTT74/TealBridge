// src/mind/ledger.js
// 统一决策与流水账本 (Decision & Operational Ledger)
// 一天一文件：<dataDir>/ledger/YYYY-MM-DD.jsonl
// 记录系统决策、回复、情绪变化与动作，查账一清二楚

import fs from 'node:fs';
import path from 'node:path';

function dayKey(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export class Ledger {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.ledgerDir = path.join(this.dataDir, 'ledger');
    this.ensureDir();
  }

  ensureDir() {
    try {
      if (!fs.existsSync(this.ledgerDir)) fs.mkdirSync(this.ledgerDir, { recursive: true });
    } catch {}
  }

  /** 记录一条流水 */
  record(kind, data = {}) {
    const file = path.join(this.ledgerDir, `${dayKey()}.jsonl`);
    const line = JSON.stringify({
      at: new Date().toISOString(),
      kind, // 'decision' | 'send' | 'mood' | 'act' | 'silence'
      ...data
    }) + '\n';

    try {
      this.ensureDir();
      fs.appendFileSync(file, line, 'utf8');
    } catch {}
  }
}

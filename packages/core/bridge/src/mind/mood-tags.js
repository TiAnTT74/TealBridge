// 具身心境 Tag（mood-tags）
//
// 来源：矩阵庭院 sleep-mood 的「具身情境心境」思路（MIT），按哈基米的心智结构重写。
// 它不替代 PAD 数值，只补上 PAD 缺的那一句「因为什么」：
//   PAD 说「愉悦 62」，Tag 说「因为主人刚才夸了你」。
//
// 设计约束：
//   · 最多 2 个活跃 Tag，带 why 和过期时间；过期惰性清理，不另起定时器；
//   · 只影响提示词里一行语气，不参与任何数值计算；
//   · 落 data/mood-tags.json，读取方只有 MindOrchestrator 和 bridge 的注入块；
//   · 写盘失败静默——心智状态坏了也不能影响聊天。

import fs from 'node:fs';
import path from 'node:path';

const MAX_ACTIVE = 2;

export class MoodTagsEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'mood-tags.json');
    this.maxActive = Math.min(4, Math.max(1, Number(options.maxActive) || MAX_ACTIVE));
    this.defaultTtlMs = Math.max(60_000, Number(options.defaultTtlMs) || 90 * 60_000);
    this.log = typeof options.log === 'function' ? options.log : () => {};
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return { at: 0, tags: [] };
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        at: Number(raw?.at) || 0,
        tags: Array.isArray(raw?.tags)
          ? raw.tags.filter((t) => t && typeof t === 'object' && t.id && t.why)
          : []
      };
    } catch {
      return { at: 0, tags: [] };
    }
  }

  save(st) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log(`[mood-tags] 写盘失败: ${e?.message ?? e}`);
    }
  }

  prune(st, now = Date.now()) {
    const tags = (Array.isArray(st?.tags) ? st.tags : [])
      .filter((t) => t && t.id && t.why && Number(t.expiresAt) > now);
    // 最多留 maxActive：权重高的优先，权重相同看谁先过期（更近的优先）
    tags.sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0)
      || (Number(a.expiresAt) || 0) - (Number(b.expiresAt) || 0));
    st.tags = tags.slice(0, this.maxActive);
    st.at = now;
    return st;
  }

  /**
   * 加一个心境余韵。
   * @param {Object} tag {id, why, weight, ttlMs, source}
   */
  add({ id, why, weight = 1, ttlMs, source = '' } = {}) {
    const tid = String(id || '').trim();
    const twhy = String(why || '').trim();
    if (!tid || !twhy) return null;
    const now = Date.now();
    const st = this.prune(this.load(), now);
    const ttl = Math.max(60_000, Number(ttlMs) || this.defaultTtlMs);
    const existing = st.tags.find((t) => t.id === tid);
    if (existing) {
      // 同一件事反复发生：只刷新过期时间与措辞，不堆两条
      existing.why = twhy;
      existing.weight = Math.max(Number(existing.weight) || 0, Number(weight) || 1);
      existing.expiresAt = now + ttl;
      existing.source = source || existing.source || '';
      existing.updatedAt = now;
    } else {
      st.tags.push({
        id: tid,
        why: twhy,
        weight: Number(weight) || 1,
        source: String(source || ''),
        createdAt: now,
        updatedAt: now,
        expiresAt: now + ttl
      });
    }
    const pruned = this.prune(st, now);
    this.save(pruned);
    return pruned.tags.find((t) => t.id === tid) || null;
  }

  active(now = Date.now()) {
    return this.prune(this.load(), now).tags;
  }

  /** 提示词里的一行；没有活跃 Tag 时返回空串。 */
  renderLine(now = Date.now()) {
    const tags = this.active(now);
    if (!tags.length) return '';
    const parts = tags.map((t) => {
      const leftMin = Math.max(1, Math.round((Number(t.expiresAt) - now) / 60000));
      return `${t.why}（还会持续约 ${leftMin} 分钟）`;
    });
    return `【此刻心境·余韵】${parts.join('；')}`;
  }
}

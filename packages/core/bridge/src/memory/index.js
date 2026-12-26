// src/memory/index.js
// 哈基米双轨记忆引擎中枢 (Hybrid Memory Engine)
// 融合：通道 A (bge-m3 向量语义检索) + 通道 B (node:sqlite 实体关键词画像)
// 保证：零依赖可独立运行，本地 Ollama 挂掉时静默优雅降级

import fs from 'node:fs';
import path from 'node:path';
import { VectorStore } from './vector-store.js';
import { MemoryFilesStore } from './files-store.js';
import { KeywordIndex } from './keyword-index.js';
import { AssociationEngine } from './assoc.js';
import { SeenMemoryStore } from './seen.js';
import { createMemoryStore, extractMemoryKeywords } from '../memory-core.js';
import { absolutizeRelativeTime } from './time-abs.js';
import { unigramSimilarity, datesConflict } from './distill.js';
import { parseTimeWindow } from './time-window.js';
import { isPoisonedMemory, neutralizeUntrustedPromptTags } from '../persona-shield.js';
import { rankByBm25 } from '../bm25-search.js';

const DAY_MS = 86400000;

/**
 * 把时间点变成绝对日期「2026-11-06」。
 *
 * 2026-11-06 改：原来是「今天/昨天/3天前/10月26日」。相对词对模型没用——
 * 它不知道"今天"是哪天，更算不出"3天前说的那件事到底几号"。
 * 评测里时间题 13%、相对日期 11%，根因就在这；改成绝对日期后分别到 69%/70%。
 * 日期只用来让她自己算清楚，提示词里另外交代了"不必主动报具体日期"，
 * 免得聊天变成念日历。
 */
const WEEKDAYS_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function ageTag(at) {
  const ms = typeof at === 'string' ? Date.parse(at) : Number(at);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function weekdayTag(at) {
  const ms = typeof at === 'string' ? Date.parse(at) : Number(at);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return WEEKDAYS_CN[new Date(ms).getDay()] || '';
}

function withAge(text, at) {
  const tag = ageTag(at);
  return tag ? '（' + tag + '）' + text : String(text);
}

/** 两个向量的余弦相似度（写入前去重用，0~1） */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

// 开发/环境类记忆（2026-11-04 加，2026-11-06 扩充）。
// 历史回填把「她和主人一起折腾机器」的会话也提炼成了她的经历，实测 631 条（13.8%），
// 其中重要度 ≥4 的 164 条 —— 而核心段正是优先注入重要度 ≥4 的条目，
// 结果 NODE_USE_ENV_PROXY、C 盘存储洁癖这类东西常年占着"她最看重的事"。
// 处理方式：核心段先不注入；数据一条没删，按话题真聊到时仍可召回。
//
// 2026-11-06 扩充原因：主人反馈"私聊里总忘记正事"，实测检索结果被这批开发记忆挤满
// （"主人在提到开发者工作守则时…""运行时内存…"），原来只挡具体技术词，挡不住
// 「开发者工作守则」「存储洁癖」「运行时」这类概括说法 —— 补上，并扩散到全部三路检索。
const STRONG_DEV_NOISE = /NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|FlClash|Antigravity|WorkBuddy|插件市场|node:https|开发者工作守则|存储洁癖|DeepSeek Harness|proxy\.ps1|会话轮换|上下文压缩|桥接进程|守护脚本|runtime context|MNEMON RUNTIME/i;
const DEV_NOISE = /NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|FlClash|Antigravity|WorkBuddy|插件市场|node:https|C ?盘|MCP|GitHub|仓库|部署|编译|代理端口|会话轮换|上下文压缩|开发者工作守则|存储洁癖|运行上下文|运行时|全局代理|极简克制|工作目录|DeepSeek Harness|proxy\.ps1|不污染/i;

// 2026-11-15 收紧：强开发术语（proxy/Antigravity/WorkBuddy/存储洁癖等）即使带「主人/主人」也一律拦；
// 软开发词仍保留真正的情绪/约定豁免，避免误伤日常相处里的承诺。
const RELATIONAL = /陪着|陪我|答应|承诺|约定|抱抱|摸摸|想你|心疼|感动|谢谢|对不起|辛苦|晚安/;
export function isDevNoise(text) {
  const s = String(text || '');
  // 资料夹是用户主动放进来的知识，技术内容也是内容；不受开发噪音规则拦截。
  // 旧版 kb 条目走 kb:<文件> 键，主检索根本看不见；这里连同键一起改掉（2026-11-10）。
  if (s.startsWith('【资料夹·')) return false;
  if (STRONG_DEV_NOISE.test(s)) return true;
  return DEV_NOISE.test(s) && !RELATIONAL.test(s);
}

// 称呼类记忆的注入闸门：称呼规则统一锁死在配置层。
const NAME_RULE = /(必须|只能|绝不能|绝对不能|严禁|不要|别跟|记牢|规矩|铁律|禁止|才能|才可以|不许|切记).{0,14}(叫|称呼|喊)/;
const NAME_MAP = /((?<!其实)就是|即|又叫|也叫|绰号|外号|昵称)/;
const NAME_ALIAS = /主人/i;
const NOT_ONLY_NAME = /抽卡|游戏|宝可梦|原神|卡池|上班|吐槽|喜欢|性格|说话|短句|表情|唱歌|画画|代码|服务器|话题|人设|自嘲|互动|写成|怪|烦/;
const QQ_NO = /\d{6,12}/;
export function isNamingRestatement(text) {
  const s = String(text || '');
  if (!s || s.length > 140) return false;
  if (s.startsWith('【资料夹·')) return false;
  if (NOT_ONLY_NAME.test(s)) return false;
  if (NAME_ALIAS.test(s) && NAME_RULE.test(s)) return true;
  if (NAME_ALIAS.test(s) && NAME_MAP.test(s) && (QQ_NO.test(s) || /外号|绰号|别名/.test(s))) return true;
  return false;
}

// 旧称呼/旧人设与系统自白噪音过滤（2026-11-20 补齐与注释对齐：拦截本鱼/哈基米/笨蛋主人/热梗扫描员与收尾汇报）
const OLD_PERSONA_RE = /(?:本大?肥?鱼|哈基米|笨蛋主人|必须叫.{0,6}主人|最喜欢叫.{0,6}主人|称呼.{0,6}主人|叫(?:他|我)主人|网络热梗扫描员)/;
const SYSTEM_NOISE_RE = /(?:已读状态提交|确认了未来的唤醒配置|顺手收尾潜水|观察到没人继续接话|继续潜水等反馈|已读收尾|按键体检测试条目|档案明确标注(?:这|他)就是主人|独立判断.*严禁迎合|严禁迎合)/;
export function isFilteredMemoryNoise(text) {
  const s = String(text || '');
  if (!s) return false;
  return isNamingRestatement(s) || isDevNoise(s) || OLD_PERSONA_RE.test(s) || SYSTEM_NOISE_RE.test(s);
}

export class HybridMemory {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.sqlitePath = options.sqlitePath || path.join(this.dataDir, 'memory.db');
    this.vectorEnabled = options.vectorEnabled ?? true;
    this.logLine = options.log || null;
    // 私聊/群聊记忆互通总开关（默认开）。关闭后回到「各聊各的」旧行为。
    this.crossSession = options.crossSession !== false;
    // 彻底屏蔽的群：这些群的记忆永不召回、永不注入（见 bridge 的 isGroupBlocked）
    this.excludeGroups = Array.isArray(options.excludeGroups) ? options.excludeGroups.map(String) : [];
    // 写入前向量去重（2026-11-10）：同一会话里「换个说法讲同一件事」不再入库。
    this.writeDedupe = options.writeDedupe !== false;
    this.writeDedupeScore = Math.min(1, Math.max(0.8, Number(options.writeDedupeScore) || 0.94));
    this.edgeHintsEnabled = options.edgeHintsEnabled !== false;
    this.recentPoolEnabled = options.recentPoolEnabled !== false;
    this.autoLinkEdges = options.autoLinkEdges !== false;

    // 2026-11-27 记忆四项升级开关（默认开启，均可在 config.json → memoryUpgrade 独立回退）
    this.chronologicalOrder = options.chronologicalOrder !== false;
    this.foldSupersededEnabled = options.foldSupersededEnabled !== false;
    this.linkSupersedes = options.linkSupersedes !== false;
    this.quoteExpandTopK = Number.isFinite(Number(options.quoteExpandTopK))
      ? Math.max(0, Math.min(8, Number(options.quoteExpandTopK)))
      : 3;
    this.quoteExpandMaxChars = Number.isFinite(Number(options.quoteExpandMaxChars))
      ? Math.max(60, Math.min(400, Number(options.quoteExpandMaxChars)))
      : 220;
    this.persistFoldLog = options.persistFoldLog === true;
    this.foldLogFile = options.foldLogFile || path.join(this.dataDir, 'memory-fold-log.jsonl');
    
    // 通道 A：向量语义检索器
    this.vectorStore = new VectorStore({
      ollamaHost: options.ollamaHost || 'http://127.0.0.1:11434',
      model: options.embedModel || 'bge-m3',
      timeoutMs: Number(options.vectorTimeoutMs) || 5000,
    });

    // 向量文件管理 (facts.jsonl / people.jsonl)
    this.filesStore = new MemoryFilesStore(this.dataDir);

    // 通道 B：SQLite 关键词实体存储器
    this.sqliteStore = createMemoryStore({
      file: this.sqlitePath,
      autoLinkEdges: this.autoLinkEdges,
      linkSupersedes: this.linkSupersedes,
      log: options.log || (() => {})
    });

    // 通道 D：BM25 字面检索（2026-11-06 加；2026-11-18 升级 b=0）。
    this.keywordIndex = new KeywordIndex({
      dataDir: this.dataDir,
      log: options.log || (() => {})
    });

    // 近 5 轮防复读记录：chatKey -> Array<Set<string>>
    this.recentRecalledByKey = new Map();
    // 跨重启单日注入计数（可选落盘，默认关闭以免污染纯单元测试；桥接开启）
    this.persistInjectionDay = options.persistInjectionDay === true;
    this.injectionDayFile = options.injectionDayFile || path.join(this.dataDir, 'injection-day.json');
    this._injectionDayCache = null;

    // 空闲联想与看过内容余温（A6 + A7）
    this.assoc = new AssociationEngine({
      dataDir: this.dataDir,
      sqliteStore: this.sqliteStore,
      log: options.log || (() => {})
    });
    this.seen = new SeenMemoryStore({
      dataDir: this.dataDir,
      memory: this,
      log: options.log || (() => {})
    });
  }

  /** 读取或滚动刷新当日注入计数器（仅当 persistInjectionDay=true 时启用） */
  getInjectionDayCounts(chatKey, now = Date.now()) {
    if (!this.persistInjectionDay) return null;
    const day = ageTag(now) || ageTag(Date.now());
    if (!this._injectionDayCache || this._injectionDayCache.day !== day) {
      let loaded = { day, chats: {} };
      try {
        if (fs.existsSync(this.injectionDayFile)) {
          const parsed = JSON.parse(fs.readFileSync(this.injectionDayFile, 'utf8'));
          if (parsed && parsed.day === day && parsed.chats && typeof parsed.chats === 'object') {
            loaded = parsed;
          }
        }
      } catch {}
      this._injectionDayCache = loaded;
    }
    const k = String(chatKey || '');
    return this._injectionDayCache.chats[k] || {};
  }

  bumpInjectionDay(chatKey, bareTexts, now = Date.now()) {
    if (!this.persistInjectionDay || !bareTexts?.size) return;
    const day = ageTag(now) || ageTag(Date.now());
    this.getInjectionDayCounts(chatKey, now);
    const k = String(chatKey || '');
    const bucket = (this._injectionDayCache.chats[k] ||= {});
    for (const raw of bareTexts) {
      const key = String(raw || '').slice(0, 160);
      if (!key) continue;
      bucket[key] = (Number(bucket[key]) || 0) + 1;
    }
    // 防止单键无限涨大
    const keys = Object.keys(bucket);
    if (keys.length > 300) {
      for (const oldKey of keys.slice(0, keys.length - 300)) delete bucket[oldKey];
    }
    try {
      fs.mkdirSync(path.dirname(this.injectionDayFile), { recursive: true });
      fs.writeFileSync(this.injectionDayFile, JSON.stringify(this._injectionDayCache), 'utf8');
    } catch {}
  }

  async setVectorEnabled(enabled) {
    this.vectorEnabled = !!enabled;
    if (!this.vectorEnabled) {
      await this.vectorStore.unload();
    } else {
      void this.vectorStore.preload();
    }
  }

  /**
   * 检索并组装记忆上下文
   * @param {Object} params
   * @param {string} params.chatKey 会话唯一标识 (group:xxx 或 private:xxx)
   * @param {string} params.userId 说话人 QQ 号
   * @param {string} params.query 用户当前说的那句话
   * @param {number} params.maxChars 注入硬预算 (默认 1000 字符)
   * @returns {Promise<{ facts: string[], personFacts: string[], promptText: string }>}
   */
  async retrieve({
    chatKey,
    userId,
    query = '',
    rawUserText = '',
    maxChars = 2800,
    maxItems = 14,
    now = Date.now(),
    includeFacts = true,
    includePerson = true,
    maxCoreItems = 6,
    skipBareTexts = null,
    expandQuotes = false,
    quoteExpandTopK = this.quoteExpandTopK,
    quoteExpandMaxChars = this.quoteExpandMaxChars,
    chronologicalOrder = this.chronologicalOrder,
    foldSuperseded = this.foldSupersededEnabled
  }) {
    const factsResults = [];
    const personResults = [];
    const coreResults = [];
    const timeResults = [];
    const seenTexts = new Set();
    const isPrivateCtx = String(chatKey || '').startsWith('private:');
    const coldSet = this.sqliteStore.coldTexts?.() ?? new Set();

    // ── 通道 E 预解析：优先基于用户当前原话解析时间窗，避免被拼接的旧话题挤掉或误触发 ──
    let timeWindow = null;
    let searchQuery = String(query || '');
    const timeSourceText = String(rawUserText || query || '');
    try {
      timeWindow = parseTimeWindow(timeSourceText, now, { requireQuestion: true });
      if (timeWindow?.label) {
        const stripped = searchQuery.split(timeWindow.label).join(' ').replace(/\s+/g, ' ').trim();
        if (stripped.replace(/[？?吗呢了的啊呀，,\s]/g, '').length >= 2) {
          searchQuery = stripped;
        }
      }
      if (timeWindow) {
        const rows = this.sqliteStore.searchByTime(chatKey, {
          start: timeWindow.start,
          end: timeWindow.end,
          limit: 8,
          excludeGroups: this.excludeGroups,
          crossSession: this.crossSession !== false
        });
        for (const row of rows) {
          const text = row.text;
          if (!text || seenTexts.has(text)) continue;
          if (isFilteredMemoryNoise(text)) continue;
          seenTexts.add(text);
          timeResults.push(withAge(text, row.createdAt));
        }
      }
    } catch (e) {
      // 时间窗召回失败不影响其他通道
    }

    // 群聊上下文里，额外记下"这次召回到的、来自私聊的原话"，供桥接侧做外泄拦截
    const privateNotes = [];

    // ── B3 升级：三路异构 RRF 融合池 + 近 5 轮防复读降权 + 3 天轮换补位槽 ──
    const rrfMap = new Map(); // rawText -> { text, createdAt, rowId, score }
    const addRrf = (rawText, createdAt, rank, weight, rowId = null) => {
      const t = String(rawText || '').trim();
      if (!t || coldSet.has(t) || isFilteredMemoryNoise(t)) return;
      const contrib = weight / (60 + rank);
      const prev = rrfMap.get(t);
      if (prev) {
        prev.score += contrib;
        if (!prev.createdAt && createdAt) prev.createdAt = createdAt;
        if (!prev.rowId && rowId) prev.rowId = rowId;
      } else {
        rrfMap.set(t, { text: t, createdAt, rowId, score: contrib });
      }
    };

    // ── 通道 A：向量语义检索 ────────
    if (this.vectorEnabled && (includeFacts || includePerson)) {
      try {
        const isPrivate = String(chatKey || '').startsWith('private:');
        const [vecFacts, vecPerson] = await Promise.all([
          includeFacts
            ? this.vectorStore.searchFacts(this.filesStore.factsFile, chatKey, searchQuery, {
                k: isPrivate ? 6 : 5, minScore: 0.55, crossSession: this.crossSession !== false, excludeGroups: this.excludeGroups, now
              })
            : Promise.resolve([]),
          includePerson
            ? this.vectorStore.searchPerson(this.filesStore.peopleFile, userId, searchQuery, {
                k: 4, minScore: 0.50, isPrivate
              })
            : Promise.resolve([])
        ]);

        if (includeFacts) {
          const seenVec = new Set();
          let vecRank = 0;
          for (const hit of vecFacts) {
            const t = String(hit.item?.text || '').trim();
            if (!t || seenVec.has(t) || coldSet.has(t) || isFilteredMemoryNoise(t)) continue;
            seenVec.add(t);
            vecRank += 1;
            addRrf(t, hit.item?.created_at, vecRank, 1.1);
          }
          // 显式追问假前提保底（Sovereign Floor = 2）：
          // 当用户明确追问旧事（如「还记得上次…」「不是说过…吗」），即便记错细节导致
          // 常规 0.55 门槛有效命中不足 2 条，也放松至 0.36 保底捞出 2 条最接近真记忆用于纠偏。
          const isExplicitRecall = /(?:还记得|记不记得|记得吗|不是说|有没有说|说过.*吗|聊过|哪天|几号|啥时候|什么时候)/.test(timeSourceText)
            || (/(?:上次|之前|以前|那次|那天)/.test(timeSourceText) && /[?？]|吗|呢|啥|什么|哪|谁/.test(timeSourceText));
          if (isExplicitRecall && vecRank < 2) {
            try {
              const rescueHits = await this.vectorStore.searchFacts(this.filesStore.factsFile, chatKey, searchQuery, {
                k: 4, minScore: 0.36, crossSession: this.crossSession !== false, excludeGroups: this.excludeGroups, now
              });
              for (const hit of rescueHits) {
                if (vecRank >= 2) break;
                const t = String(hit.item?.text || '').trim();
                if (!t || seenVec.has(t) || coldSet.has(t) || isFilteredMemoryNoise(t)) continue;
                seenVec.add(t);
                vecRank += 1;
                addRrf(t, hit.item?.created_at, vecRank, 0.95);
              }
            } catch {}
          }
        }

        if (includePerson) {
          for (const hit of vecPerson) {
            const text = hit.item?.text;
            if (!text || coldSet.has(text) || isFilteredMemoryNoise(text)) continue;
            if (!seenTexts.has(text)) {
              seenTexts.add(text);
              personResults.push(withAge(text, hit.item?.created_at));
            }
          }
        }
      } catch {
        // 向量检索异常静默放行，降级走 SQLite
      }
    }

    // ── 通道 B：SQLite 关键词精准与画像检索 ──────────────────────────────
    const idByRawText = new Map();
    if (includeFacts || includePerson) {
      try {
        const sqlMemories = this.sqliteStore.search(chatKey, searchQuery, {
          limit: 8,
          targetUser: userId,
          touch: true,
          crossSession: this.crossSession !== false,
          excludeGroups: this.excludeGroups
        });

        let sqlRank = 0;
        const seenSql = new Set();
        for (const m of sqlMemories) {
          const text = m.text;
          if (!text || isFilteredMemoryNoise(text)) continue;
          if (m.id) idByRawText.set(text, Number(m.id));
          if (!isPrivateCtx && privateNotes.length < 12 && String(m.key || '').startsWith('private:')) {
            privateNotes.push(text);
          }
          if (m.kind === 'gist' && m.targetUser) {
            if (includePerson && !seenTexts.has(text)) {
              seenTexts.add(text);
              personResults.push(withAge(text, m.createdAt));
            }
          } else if (includeFacts) {
            const t = String(text).trim();
            if (!t || seenSql.has(t)) continue;
            seenSql.add(t);
            sqlRank += 1;
            addRrf(t, m.createdAt, sqlRank, 1.0, m.id);
          }
        }
      } catch {
        // SQLite 检索保护
      }
    }

    // ── 通道 D：BM25 (b=0) 字面精确匹配 ───────────────────────
    if (includeFacts) {
      try {
        const kwHits = this.keywordIndex.search(searchQuery, {
          limit: 5,
          chatKey,
          crossSession: this.crossSession !== false,
          excludeGroups: this.excludeGroups,
          coldTexts: coldSet,
          now,
        });
        let kwRank = 0;
        const seenKw = new Set();
        for (const hit of kwHits) {
          const t = String(hit.text || '').trim();
          if (!t || seenKw.has(t)) continue;
          seenKw.add(t);
          kwRank += 1;
          addRrf(t, hit.created_at, kwRank, 0.95);
        }
      } catch {
        // 字面检索失败不影响主路
      }
    }

    // ── 通道 D2：零 Ollama / 零 FTS 轻量纯 JS BM25 兜底召回 ──────────────────────
    if (includeFacts && (!this.vectorEnabled || rrfMap.size === 0)) {
      try {
        const excludedSet = new Set((Array.isArray(this.excludeGroups) ? this.excludeGroups : []).map(String));
        const crossAllowed = this.crossSession !== false;
        const rows = this.filesStore.readAll(this.filesStore.factsFile);
        const candidates = [];
        for (const r of rows) {
          const t = String(r?.text || '').trim();
          if (!t || coldSet.has(t) || isFilteredMemoryNoise(t)) continue;
          const rk = String(r?.chat_key || '');
          const isPrivateRow = Boolean(r?.privateOnly) || rk.startsWith('private:');
          if (!isPrivateCtx && isPrivateRow) continue;
          if (!crossAllowed && rk && rk !== String(chatKey || '')) continue;
          if (rk.startsWith('group:') && excludedSet.has(rk.slice(6))) continue;
          candidates.push(r);
        }
        const bm25Hits = rankByBm25(candidates, searchQuery, {
          getText: (r) => `${r.text || ''} ${r.evidence || ''}`,
          minScore: 0.10,
        }).slice(0, 6);
        let bmRank = 0;
        const seenBm = new Set();
        for (const hit of bm25Hits) {
          const t = String(hit.item?.text || '').trim();
          if (!t || seenBm.has(t)) continue;
          seenBm.add(t);
          bmRank += 1;
          addRrf(t, hit.item?.created_at, bmRank, 0.90);
        }
      } catch {
        // 轻量 BM25 兜底失败不影响主路
      }
    }

    // 近 5 轮防复读降权（×0.55） + 跨重启单日多次注入降权，避免同一条旧事反复刷屏
    const recentWindows = this.recentRecalledByKey.get(String(chatKey || '')) || [];
    const recentlyUsed = new Set();
    for (const w of recentWindows) for (const t of w) recentlyUsed.add(t);
    const dayCounts = this.getInjectionDayCounts(chatKey, now);

    // 提取问句实词与精确数字，供多维确定性重排与通道 C 共用
    const queryTerms = extractMemoryKeywords(String(searchQuery || query || '')).slice(0, 10);
    const queryNums = [...new Set(String(searchQuery || query || '').match(/\d{2,}/g) || [])].slice(0, 4);
    const overlapOf = (text) => {
      if (!queryTerms.length) return 0;
      const s = String(text || '');
      let hit = 0;
      for (const term of queryTerms) if (s.includes(term)) hit += 1;
      return hit / queryTerms.length;
    };

    if (includeFacts) {
      const pool = [...rrfMap.values()];
      // 确定性稀有词 IDF + 精确数字对齐重排（灵感源自 memlang/fuse.py：0 额外模型调用）
      const termDf = new Map();
      if (pool.length > 1 && queryTerms.length) {
        for (const term of queryTerms) {
          let df = 0;
          for (const item of pool) if (item.text.includes(term)) df += 1;
          termDf.set(term, df);
        }
      }
      const totalDocs = Math.max(1, pool.length);
      const fused = pool
        .map((item) => {
          let rerankBoost = 0;
          if (queryTerms.length) {
            let idfWeightSum = 0;
            let idfHitSum = 0;
            for (const term of queryTerms) {
              const df = termDf.get(term) || 0;
              const idf = Math.log(1 + (totalDocs + 0.5) / (df + 0.5));
              idfWeightSum += idf;
              if (item.text.includes(term)) idfHitSum += idf;
            }
            const qcovIdf = idfWeightSum > 0 ? idfHitSum / idfWeightSum : 0;
            rerankBoost += qcovIdf * 0.012;
          }
          if (queryNums.length) {
            let numHit = 0;
            for (const num of queryNums) if (item.text.includes(num)) numHit += 1;
            rerankBoost += (numHit / queryNums.length) * 0.006;
          }
          let penalty = recentlyUsed.has(item.text) ? 0.55 : 1.0;
          if (dayCounts) {
            const c = Number(dayCounts[String(item.text).slice(0, 160)]) || 0;
            if (c >= 4) penalty *= 0.40;
            else if (c >= 2) penalty *= 0.65;
          }
          return {
            ...item,
            score: (item.score + Math.min(0.018, rerankBoost)) * penalty,
          };
        })
        .sort((a, b) => b.score - a.score);

      for (const item of fused) {
        if (!seenTexts.has(item.text)) {
          seenTexts.add(item.text);
          factsResults.push(withAge(item.text, item.createdAt));
        }
      }

      // 3 天轮换补位槽（默认可配关闭，避免无关对话被强塞冷门旧事）
      if (this.recentPoolEnabled) {
        try {
          const recentPool = this.sqliteStore.searchRecentPool?.(chatKey, {
            days: 3,
            limit: 6,
            excludeGroups: this.excludeGroups,
            crossSession: this.crossSession !== false
          }) || [];
          for (const row of recentPool) {
            const t = String(row?.text || '').trim();
            if (!t || seenTexts.has(t) || recentlyUsed.has(t)) continue;
            if (isFilteredMemoryNoise(t)) continue;
            if (row.id) idByRawText.set(t, Number(row.id));
            seenTexts.add(t);
            factsResults.push(withAge(t, row.createdAt));
            break;
          }
        } catch {}
      }
    }

    // ── 通道 C：核心记忆（保留重要度主序，微倾向当前话题相关条目以减少无关旁白） ────────────────
    if (maxCoreItems > 0) {
      try {
        const coreRows = this.sqliteStore.topCore(chatKey, {
          limit: 40,
          excludeGroups: this.excludeGroups,
          crossSession: this.crossSession !== false
        });
        const eligible = [];
        for (let idx = 0; idx < coreRows.length; idx += 1) {
          const row = coreRows[idx];
          const text = row?.text;
          if (!text || seenTexts.has(text)) continue;
          if (isFilteredMemoryNoise(text)) continue;
          eligible.push({ row, idx });
        }
        if (queryTerms.length && eligible.length > 1) {
          const n = eligible.length;
          eligible.sort((a, b) => {
            const sa = 0.65 * (1 - a.idx / n) + 0.35 * overlapOf(a.row.text) + (Number(a.row.importance) >= 5 ? 0.12 : 0);
            const sb = 0.65 * (1 - b.idx / n) + 0.35 * overlapOf(b.row.text) + (Number(b.row.importance) >= 5 ? 0.12 : 0);
            return sb - sa;
          });
        }
        for (const { row } of eligible) {
          if (coreResults.length >= maxCoreItems) break;
          const text = row.text;
          if (row.id) idByRawText.set(text, Number(row.id));
          seenTexts.add(text);
          coreResults.push(withAge(text, row.createdAt));
        }
      } catch {}
    }

    // 通道 E 已于前方预解析完成（见上方时间窗召回）。

    // ── 格式化为注入文本块（2026-11-04：三段独立预算）─────────────────────
    // 以前只有一个总预算，谁先撞上算谁的 —— 人物段一长，往事段直接被整段丢弃。
    // 现在人物/往事/核心各分一块，互不侵占。
    // 有时间窗时多一段【那几天的事】：从人物/往事/核心里各让一点，总预算不变。
    const budget = timeWindow
      ? {
          time: Math.round(maxChars * 0.30),
          person: Math.round(maxChars * 0.22),
          facts: Math.round(maxChars * 0.30),
          core: Math.max(200, Math.round(maxChars * 0.18))
        }
      : {
          person: Math.round(maxChars * 0.32),
          facts: Math.round(maxChars * 0.42),
          core: Math.max(200, Math.round(maxChars * 0.26))
        };
    // 注：这里原本有一层"打分重排"（BM25 + 时间衰减 + 名次奖励，抄自记忆插件）。
    // 2026-11-06 夜里用本地探针量过：被它挤出前 8 名的条目里 79% 是"只有向量通道召回、
    // 字面不重合"的命中——也就是把她三路融合最值钱的那部分按字面分压了下去。
    // 所以撤掉重排，保留下面只做去重的 MMR：排序仍由三条通道自己负责。
    const sections = [];
    // MMR 重排（2026-11-06，抄自记忆插件 retrieval._mmr_diversify）：
    // 库里常有「同一件事的多种说法」，八条里五条讲一件事，预算全被吃掉。
    // 做法是贪心重排——每步在"还相关"和"别和已选的重复"之间折中（λ=0.84），
    // 只影响这一轮注入的顺序，不删数据、不改库。
    const stripDateTag = (text) => String(text || '').replace(/^（\d{4}-\d{2}-\d{2}）/, '');
    const featuresOf = (text) => {
      const compact = stripDateTag(text).replace(/\s+/g, '');
      const set = new Set();
      for (let i = 0; i + 2 <= compact.length; i += 1) set.add(compact.slice(i, i + 2));
      for (const word of compact.match(/[a-z0-9_]{2,}/g) || []) set.add(word);
      return set;
    };
    const jaccard = (a, b) => {
      let inter = 0;
      for (const x of a) if (b.has(x)) inter += 1;
      return inter / (a.size + b.size - inter || 1);
    };
    const containment = (a, b) => {
      const small = a.size <= b.size ? a : b;
      const large = a.size <= b.size ? b : a;
      if (small.size < 8) return 0;
      let inter = 0;
      for (const x of small) if (large.has(x)) inter += 1;
      return inter / small.size;
    };
    const MMR_LAMBDA = 0.84;
    // 轻量重排（2026-11-11）：在保留各通道原有顺序的前提下，给「和当前问句
    // 字面重合」的条目一点加分（复用上方已提取的 queryTerms / overlapOf）。
    const mmrReorder = (items) => {
      if (items.length < 2) return items;
      const pool = items.map((text, index) => ({ text, index, features: featuresOf(text) }));
      const rankRel = (item) => 0.7 * (1 - item.index / pool.length) + 0.3 * overlapOf(item.text);
      const picked = [pool.shift()];
      while (pool.length) {
        let best = 0, bestValue = -Infinity;
        for (let i = 0; i < pool.length; i += 1) {
          let redundancy = 0;
          for (const chosen of picked) redundancy = Math.max(redundancy, jaccard(pool[i].features, chosen.features));
          const value = MMR_LAMBDA * rankRel(pool[i]) - (1 - MMR_LAMBDA) * redundancy;
          if (value > bestValue) { bestValue = value; best = i; }
        }
        picked.push(pool.splice(best, 1)[0]);
      }
      return picked.map((item) => item.text);
    };
    const dedupe = (items, threshold = 0.62) => {
      const kept = [];
      const keptFeatures = [];
      for (const text of mmrReorder(items)) {
        const f = featuresOf(text);
        const dup = keptFeatures.some((kf) => jaccard(f, kf) > threshold || containment(f, kf) >= 0.78);
        if (dup) continue;
        kept.push(text);
        keptFeatures.push(f);
      }
      return kept;
    };
    // 注入契约（2026-11-11）：总条数硬上限 14；核心段预留 5 条，避免时间窗/人物
    // 段把「重要往事」挤光。段内条数也各自封顶——多而杂不如少而准。
    let totalItems = 0;
    const injectedBareTexts = new Set();
    const allInjectedBare = [];
    const packedBareTexts = new Set();
    const packedFeatures = [];

    // 护心镜（2026-11-10）：已经入库的「破功自白」不再注入。
    // 不改库、不删原文——只在读路径丢掉，保留可审计；被污染的历史靠下一轮锚点拉回来。
    // 口径已收窄为 SELF_DISCLAIMER_RE：不再因为「系统提示词 / 架构文档」这类
    // 技术讨论词就把正常记忆从所有会话里静默删掉（主人是开发者，这是误伤重灾区）。
    let poisonedDropped = 0;
    for (const arr of [factsResults, personResults, coreResults, timeResults]) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (isPoisonedMemory(arr[i])) { arr.splice(i, 1); poisonedDropped += 1; }
      }
    }
    if (poisonedDropped) this.logLine?.(`[护心镜] 记忆注入过滤 ${poisonedDropped} 条疑似破功记忆`);

    // 游戏进程记忆不进私聊/群聊（2026-11-14）：game 源条目写的是「按键 A:20 / 赶路到
    // 玉虹市」这类动作日志，importance 4 会占核心位；只在 game: 会话里可见。
    const isGameCtx = String(chatKey || '').startsWith('game:');
    if (!isGameCtx) {
      let gameDropped = 0;
      const GAME_RE = /【宝可梦|【游戏|宝可梦|精灵球|道馆|火箭队|训练家|卡咪龟|皮卡丘|超音蝠|mGBA|存档点|金黄市|玉虹市/;
      for (const arr of [factsResults, personResults, coreResults, timeResults]) {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (GAME_RE.test(String(arr[i]))) { arr.splice(i, 1); gameDropped += 1; }
        }
      }
      if (gameDropped) this.logLine?.(`[memory] 游戏记忆注入过滤 ${gameDropped} 条（仅 game: 会话可见）`);
    }

    // 旧称呼/旧人设与系统流水噪音过滤（2026-11-20 补齐与注释对齐）
    let oldPersonaDropped = 0;
    for (const arr of [factsResults, personResults, coreResults, timeResults]) {
      for (let i = arr.length - 1; i >= 0; i--) {
        const s = String(arr[i]);
        if (OLD_PERSONA_RE.test(s) || SYSTEM_NOISE_RE.test(s)) { arr.splice(i, 1); oldPersonaDropped += 1; }
      }
    }
    if (oldPersonaDropped) this.logLine?.(`[memory] 旧人设/系统噪音过滤 ${oldPersonaDropped} 条`);

    // 冷记忆统一过滤（2026-11-14）：SQLite 三路自己带 cold=0，但向量/BM25 两路不看 cold，
    // 被纠错标冷的旧说法仍可能从这两路被召回。这里按正文统一再挡一次。
    let coldDropped = 0;
    if (coldSet.size) {
      for (const arr of [factsResults, personResults, coreResults, timeResults]) {
        for (let i = arr.length - 1; i >= 0; i--) {
          const text = stripDateTag(arr[i]);
          if (coldSet.has(text)) { arr.splice(i, 1); coldDropped += 1; }
        }
      }
    }
    if (coldDropped) this.logLine?.(`[memory] 冷记忆注入过滤 ${coldDropped} 条（向量/BM25 补漏）`);

    // ── 2026-11-27 批量详情水合（为向量/BM25 命中补齐 id / createdAt / quote / sourceRefs） ──
    const allCandidateBares = [];
    for (const arr of [timeResults, personResults, factsResults, coreResults]) {
      for (const item of arr) {
        const b = stripDateTag(item);
        if (b) allCandidateBares.push(b);
      }
    }
    const detailByBareText = typeof this.sqliteStore.getDetailsByTexts === 'function' && allCandidateBares.length
      ? this.sqliteStore.getDetailsByTexts(allCandidateBares, {
          key: chatKey,
          isPrivate: isPrivateCtx,
          excludeGroups: this.excludeGroups,
          crossSession: this.crossSession !== false,
        })
      : new Map();
    for (const [bText, row] of detailByBareText.entries()) {
      if (row?.id && !idByRawText.has(bText)) idByRawText.set(bText, Number(row.id));
    }

    // ── 2026-11-27 升级 ③：五道保险锁 · 读端旧态同场折叠（不删库、历史问句豁免、带注脚防误杀） ──
    const HISTORY_QUERY_RE = /以前|原来|最初|曾经|之前说过|当初|最早|一开始|改之前|换之前|以前是不是|原本打算/;
    const foldedFootnoteByNewBare = new Map();
    const foldEvents = [];
    if (foldSuperseded && !HISTORY_QUERY_RE.test(timeSourceText) && typeof this.sqliteStore.resolveSuperseding === 'function') {
      const candidateIds = [...new Set([...idByRawText.values()].filter((n) => Number.isInteger(n) && n > 0))];
      if (candidateIds.length) {
        const supersededMap = this.sqliteStore.resolveSuperseding(candidateIds, {
          isPrivate: isPrivateCtx,
          excludeGroups: this.excludeGroups,
          key: chatKey,
          crossSession: this.crossSession !== false,
        });
        if (supersededMap && supersededMap.size) {
          const allBareInPool = new Set(allCandidateBares);
          const GAME_CHECK_RE = /【宝可梦|【游戏|宝可梦|精灵球|道馆|火箭队|训练家|卡咪龟|皮卡丘|超音蝠|mGBA|存档点|金黄市|玉虹市/;
          for (const arr of [timeResults, personResults, factsResults, coreResults]) {
            for (let i = arr.length - 1; i >= 0; i -= 1) {
              const bareOld = stripDateTag(arr[i]);
              const oldId = idByRawText.get(bareOld);
              if (!oldId || !supersededMap.has(oldId)) continue;
              const succ = supersededMap.get(oldId);
              if (!succ || !succ.newText) continue;
              if (!isPrivateCtx && Number(succ.newPrivateOnly) === 1) continue;
              if (coldSet.has(succ.newText) || isFilteredMemoryNoise(succ.newText) || isPoisonedMemory(succ.newText)) continue;
              if (!isGameCtx && GAME_CHECK_RE.test(succ.newText)) continue;

              const oldShort = bareOld.length > 42 ? bareOld.slice(0, 42) + '…' : bareOld;
              if (!foldedFootnoteByNewBare.has(succ.newText) && !succ.newText.includes(oldShort.slice(0, 12))) {
                foldedFootnoteByNewBare.set(succ.newText, oldShort);
              }
              foldEvents.push({
                at: new Date(now).toISOString(),
                chatKey: String(chatKey || ''),
                oldId,
                oldText: bareOld.slice(0, 80),
                newId: succ.newId,
                newText: succ.newText.slice(0, 80),
                note: succ.note || '',
              });
              if (allBareInPool.has(succ.newText)) {
                arr.splice(i, 1);
              } else {
                arr[i] = withAge(succ.newText, succ.newCreatedAt);
                allBareInPool.add(succ.newText);
                idByRawText.set(succ.newText, succ.newId);
                detailByBareText.set(succ.newText, {
                  id: succ.newId,
                  text: succ.newText,
                  createdAt: succ.newCreatedAt,
                  quote: succ.newQuote,
                  sourceRefs: succ.newSourceRefs,
                  privateOnly: succ.newPrivateOnly,
                });
              }
            }
          }
        }
      }
    }
    if (foldEvents.length) {
      this.logLine?.(`[memory:fold] 本轮折叠 ${foldEvents.length} 条旧态（${foldEvents.map((e) => `#${e.oldId}->#${e.newId}`).join(', ')}）`);
      if (this.persistFoldLog && this.foldLogFile) {
        try {
          fs.mkdirSync(path.dirname(this.foldLogFile), { recursive: true });
          fs.appendFileSync(this.foldLogFile, foldEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
        } catch {}
      }
    }

    // 预查关系边注释（B2 跨期 `↳ 更早：…`）：可通过 edgeHintsEnabled=false 关闭
    let edgeHintsMap = new Map();
    if (this.edgeHintsEnabled) {
      try {
        const rowsForEdges = [...idByRawText.values()].map((id) => ({ id }));
        if (rowsForEdges.length && typeof this.sqliteStore.getEdgeHints === 'function') {
          edgeHintsMap = this.sqliteStore.getEdgeHints(rowsForEdges, {
            isPrivate: isPrivateCtx,
            excludeGroups: this.excludeGroups,
            maxPerItem: 1,
          });
        }
      } catch {}
    }

    // ── 2026-11-27 升级 ①（原话展开）与 ②（时间正序排）辅助函数 ──
    const parseTimestampMs = (item, bare) => {
      const fromDb = Number(detailByBareText.get(bare)?.createdAt) || 0;
      if (fromDb > 0) return fromDb;
      const m = String(item || '').match(/^（(\d{4}-\d{2}-\d{2})）/);
      if (m) {
        const ts = Date.parse(`${m[1]}T00:00:00`);
        if (Number.isFinite(ts) && ts > 0) return ts;
      }
      return 0;
    };

    const extractQuoteSnippet = (bare, maxLen) => {
      const row = detailByBareText.get(bare);
      if (!row) return '';
      // 隐私双保险：群聊严禁展开任何 privateOnly=1 的原话
      if (!isPrivateCtx && Number(row.privateOnly) === 1) return '';
      let raw = '';
      if (row.sourceRefs) {
        try {
          const refs = typeof row.sourceRefs === 'string' ? JSON.parse(row.sourceRefs) : row.sourceRefs;
          if (refs && typeof refs.rawContext === 'string' && refs.rawContext.trim().length >= 6) {
            raw = refs.rawContext.trim();
          }
        } catch {}
      }
      if (!raw && typeof row.quote === 'string' && row.quote.trim().length >= 6) {
        const q = row.quote.trim();
        if (!bare.includes(q)) raw = q;
      }
      if (!raw) return '';
      const clean = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!clean) return '';
      return clean.length > maxLen ? clean.slice(0, Math.max(24, maxLen - 1)) + '…' : clean;
    };

    let quoteExpandedCount = 0;
    const maxQuoteExpands = expandQuotes ? Math.max(0, Number(quoteExpandTopK) || 0) : 0;
    const maxQuoteLen = Math.max(60, Number(quoteExpandMaxChars) || 220);

    const packSection = (head, rawItems, budgetChars, sectionMax = 6, reserve = 0, trackRepeat = false, allowQuoteExpand = false) => {
      const items = dedupe(rawItems);
      if (!items.length) return;
      const chosen = [];
      let used = head.length;
      let sectionItems = 0;
      const perAnchor = new Map();
      for (const item of items) {
        if (totalItems >= maxItems - reserve) break;
        if (sectionItems >= sectionMax) break;
        const bare = stripDateTag(item);
        if (skipBareTexts && skipBareTexts.has(bare)) continue;
        const itemFeat = featuresOf(bare);
        // 跨段去重：若不同通道（如 facts 与 core）拉出近重复/包含关系条目，只保留先出场的
        if (packedBareTexts.has(bare) || packedFeatures.some((pf) => jaccard(itemFeat, pf) > 0.62 || containment(itemFeat, pf) >= 0.78)) {
          continue;
        }
        const anchor = (String(item).match(/\d{5,12}/) || [])[0] || '';
        if (anchor) {
          const seen = (perAnchor.get(anchor) || 0) + 1;
          if (seen > 2) continue;
          perAnchor.set(anchor, seen);
        }
        const rowId = idByRawText.get(bare);
        const linked = rowId ? edgeHintsMap.get(rowId) : null;
        let line = '· ' + neutralizeUntrustedPromptTags(item);
        // 锁 4：被折叠旧态缩成简短注脚，保留来龙去脉同时防止新旧打架
        const oldFootnote = foldedFootnoteByNewBare.get(bare);
        if (oldFootnote && used + line.length + oldFootnote.length + 10 <= budgetChars) {
          line += `（此前曾是：${neutralizeUntrustedPromptTags(oldFootnote)}）`;
        }
        // 升级 ①：深度档对 Top-K 高置信命中展开当时原始对话片段
        if (allowQuoteExpand && quoteExpandedCount < maxQuoteExpands) {
          const availForQuote = budgetChars - used - line.length - 16;
          if (availForQuote >= 48) {
            const snippet = extractQuoteSnippet(bare, Math.min(maxQuoteLen, availForQuote));
            if (snippet) {
              line += `\n  ↳ 当时原话参考：${neutralizeUntrustedPromptTags(snippet)}`;
              quoteExpandedCount += 1;
            }
          }
        }
        if (linked && linked.length && used + line.length + 96 <= budgetChars) {
          const nb = linked[0];
          const nbFull = String(nb.text || '');
          const nbDate = ageTag(nb.createdAt);
          const prefix = nb.kind === 'settle' ? '变化对照' : '更早';
          const nbText = nbFull.slice(0, 72);
          // 若邻接条目尚未在本轮输出过，则作为子注挂在当前条下并记入 packedBareTexts，后续遇到同条自动跳过，避免同轮复读
          const alreadyListed = !nbFull || nbFull === bare || packedBareTexts.has(nbFull) || coldSet.has(nbFull) || isFilteredMemoryNoise(nbFull);
          if (nbText && !alreadyListed) {
            line += `\n  ↳ ${prefix}：${nbDate ? `（${nbDate}）` : ''}${neutralizeUntrustedPromptTags(nbText)}`;
            packedBareTexts.add(nbFull);
          }
        }
        if (used + line.length + 1 > budgetChars) break;
        chosen.push({
          line,
          createdAt: parseTimestampMs(item, bare),
          origIdx: chosen.length,
        });
        packedBareTexts.add(bare);
        packedFeatures.push(itemFeat);
        if (bare) allInjectedBare.push(bare);
        if (trackRepeat && bare) injectedBareTexts.add(bare);
        used += line.length + 1;
        totalItems += 1;
        sectionItems += 1;
      }
      if (chosen.length) {
        // 升级 ②：保序注入——选定条目后按发生时间从早到晚排队，减少大模型把时间线读串
        if (chronologicalOrder && chosen.length > 1) {
          chosen.sort((a, b) => (a.createdAt - b.createdAt) || (a.origIdx - b.origIdx));
        }
        sections.push(head + '\n' + chosen.map((c) => c.line).join('\n'));
      }
    };

    const coreReserve = Math.max(0, Math.min(5, Number(maxCoreItems) || 0));
    if (timeWindow && timeResults.length) {
      packSection(`【${timeWindow.label}的事】（你问的那段时间里发生的，按时间先后排）`, timeResults, budget.time, 5, coreReserve, false, true);
    }
    packSection('【关于对方的印象】', personResults, budget.person, 3, coreReserve, false, false);
    // 措辞按语境区分：私聊里召回的多是群聊往事（单向互通的产物），
    // 说成「群里的往事」才准确；群聊里只说本群。
    packSection(
      isPrivateCtx
        ? `【记得的事】（${this.crossSession ? '群里的往事' : '以前的往事'}，相关时自然带出，不刻意生搬硬套）`
        : '【记得的事】（本群往事回忆，相关时自然带出，不刻意生搬硬套）',
      factsResults,
      budget.facts,
      6,
      coreReserve,
      true,
      true
    );
    packSection('【重要往事】（长久记着的关键事，相关时自然带出）', coreResults, budget.core, coreReserve, 0, false, false);

    if (injectedBareTexts.size) {
      const k = String(chatKey || '');
      const win = this.recentRecalledByKey.get(k) || [];
      win.push(injectedBareTexts);
      if (win.length > 5) win.shift();
      this.recentRecalledByKey.set(k, win);
      this.bumpInjectionDay(k, injectedBareTexts, now);
    }

    const wd = weekdayTag(now);
    const todayLabel = wd ? `${ageTag(now)} ${wd}` : ageTag(now);
    const quoteNote = quoteExpandedCount > 0
      ? '标有「↳ 当时原话参考」的是当时原始对话片段，仅用于核对人名、数字、约定与原话细节，回复时仍按正常规则发言。'
      : '';
    const promptText = sections.length
      ? [
        `【今天是 ${todayLabel}】下面旧事按发生时间从早到晚排列，前面括的是那天的日期，用来算清“哪天、周几、多久以前”（不必主动背日期，算不准别硬猜星期）。${quoteNote}【底线防编造】只有下方记录或最近对话里明确写过的具体细节（日期、时间、数字、约定、别人说过的话或往事画面）才能当作确定旧事来讲；提“谁犯错/谁帮谁/说过某话”前先核清主语与方向，拿不准就略过，不要颠倒角色也不要凭印象捏造“你前天/上次还说过……”之类的原话引述，更不要把顺嘴脑补出的画面、情绪或习惯说成“你之前说过/我也说过/记得当时…”，记不清或没翻到时如实说记不太清或顺着眼前正常聊天即可。`,
        ...sections
      ].join('\n\n')
      : '';
    return {
      facts: factsResults,
      personFacts: personResults,
      timeFacts: timeResults,
      timeWindow,
      promptText,
      injectedItems: (promptText.match(/^· /gm) || []).length,
      injectedBareList: allInjectedBare,
      foldedCount: foldEvents.length,
      quoteExpandedCount,
      privateNotes
    };
  }

  /**
   * 写入一批记忆（主写入路径）
   *
   * 2026-10-26 修：桥接的轮换提炼 / 每日提炼 / 历史回填走的是 memoryStore.addMemories()
   * 直连 SQLite，完全绕过了 remember() —— 所以即便 remember() 补了 embedding，
   * 真正写记忆的那三条路仍然不会进向量轨（VectorStore 只收带 embedding 的条目）。
   * 这里提供统一的批量入口：SQLite + 向量文件一起写。
   *
   * @param {Array<{key,kind,text,source,importance,targetUser,createdAt}>} entries
   * @param {{detail?:boolean}} [opts] detail=true 时返回 {added, accepted[]}（供资料夹只记真正入库的块）
   * @returns {Promise<number|{added:number,accepted:string[]}>} 默认实际新增条数（SQLite 幂等判定后的结果）
   */
  async addMemories(entries, { detail = false } = {}) {
    const now = Date.now();
    // 与 memory-core 同一口径：入库前先把「昨天」换成绝对日期。
    // 向量文件和 SQLite 里的正文必须一致，否则同一句话在两条轨上会比不到一起。
    const list = (Array.isArray(entries) ? entries : [])
      .filter((e) => e && String(e.text || '').trim())
      .map((e) => ({
        ...e,
        text: absolutizeRelativeTime(String(e.text).trim(), Number(e.createdAt) || now)
      }));
    if (!list.length) return detail ? { added: 0, accepted: [] } : 0;

    let embeddings = [];
    if (this.vectorEnabled) {
      try {
        embeddings = await this.vectorStore.embedBatch(list.map((e) => e.text));
      } catch {
        embeddings = [];
      }
    }

    // 写入前向量去重（2026-11-10）。两道信号同时满足才判重：
    //   ① bge-m3 cosine ≥ writeDedupeScore（默认 0.94）
    //   ② 字面 unigram ≥ 0.60
    // 只看 cosine 会把「同主题不同事实」也吃掉；只看字面会漏掉改写幅度大的复述
    //（「摆好了 / 摆定了」bigram 只有 0.61，unigram 0.77）。日期不同的不合并。
    const accepted = [];
    const acceptedVecs = [];
    let skipped = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const vec = Array.isArray(embeddings[i]) && embeddings[i].length ? embeddings[i] : null;
      if (vec && this.writeDedupe && !e.bypassDedupe) {
        const dup = this.findWriteDuplicate(e, vec, accepted, acceptedVecs);
        if (dup) {
          skipped++;
          this.logLine?.(`[memory] 写入去重：跳过近重复（cos ${dup.score.toFixed(3)}）「${e.text.slice(0, 28)}…」`);
          continue;
        }
      }
      accepted.push(e);
      acceptedVecs.push(vec);
    }
    if (skipped) this.logLine?.(`[memory] 写入去重：本批 ${list.length} 条，跳过 ${skipped} 条`);
    if (!accepted.length) return detail ? { added: 0, accepted: [] } : 0;

    // SQLite 还会按 (key,text) 幂等挡一次；只给真正落库的条目补向量文件，
    // 否则被挡掉的重复条目会永远留在向量轨里（老 bug，2026-11-10 一并修）。
    const { added: n, accepted: inserted } = this.sqliteStore.addMemoriesDetailed(accepted);
    if (n === 0) return detail ? { added: 0, accepted: [] } : 0;
    const insertedIdx = new Set(inserted.map((x) => x.index));

    try {
      // 先确保 KeywordIndex 在追加 facts/people jsonl 之前完成首轮对齐，避免首条新写入触发 rebuild 后再 add 重复入表
      try { this.keywordIndex.ensureReady(); } catch {}
      for (let i = 0; i < accepted.length; i++) {
        if (!insertedIdx.has(i)) continue;
        const e = accepted[i];
        const text = String(e.text || '').trim();
        if (!text) continue;
        const embedding = Array.isArray(acceptedVecs[i]) ? acceptedVecs[i] : [];
        const isPerson = e.kind === 'gist' && e.targetUser;
        // 私密标记与 SQLite 同口径：私聊来的内容不可在群里被召回
        const key = String(e.key || '*');
        const privateOnly = e.privateOnly !== undefined
          ? (e.privateOnly ? 1 : 0)
          : (key.startsWith('private:') ? 1 : 0);
        if (isPerson) {
          this.filesStore.appendPersonFact({ userId: e.targetUser, text, evidence: e.quote || text, embedding, privateOnly, createdAt: e.createdAt });
        } else {
          this.filesStore.appendFact({ chatKey: key, text, evidence: e.quote || text, embedding, privateOnly, createdAt: e.createdAt });
        }
        // 字面索引同一口径落一份，否则新记忆永远进不了通道 D（索引只在启动时按行数对账）。
        try {
          this.keywordIndex.add({
            text,
            chatKey: key,
            kind: isPerson ? 'person' : 'fact',
            userId: isPerson ? e.targetUser : null,
            privateOnly,
            createdAt: Number(e.createdAt) || Date.now()
          });
        } catch { /* 索引写失败不影响主链路 */ }
      }
    } catch (err) {
      // 向量轨失败不能影响主链路；SQLite 已经写进去了
      try { this.logLine?.(`[memory] 向量写入失败（不影响检索）: ${err?.message ?? err}`); } catch {}
    }
    if (detail) {
      const acceptedTexts = inserted
        .map((x) => String(accepted[x.index]?.text || ''))
        .filter(Boolean);
      return { added: n, accepted: acceptedTexts };
    }
    return n;
  }

  /**
   * 找写入侧的近重复：先比本批已接受的，再比同会话已落库的向量。
   * 只比同 key（群/私聊/全局可见范围不同，不跨会话合并）；日期冲突的不算重复。
   */
  findWriteDuplicate(entry, vec, accepted, acceptedVecs) {
    const text = String(entry.text || '');
    const key = String(entry.key || '*');
    const TEXT_MIN = 0.60;
    for (let i = 0; i < accepted.length; i++) {
      const other = accepted[i];
      if (String(other.key || '*') !== key) continue;
      if (!acceptedVecs[i]) continue;
      if (datesConflict(other.text, text)) continue;
      if (unigramSimilarity(other.text, text) < TEXT_MIN) continue;
      const score = cosineSimilarity(vec, acceptedVecs[i]);
      if (score >= this.writeDedupeScore) return { score, other };
    }
    const isPerson = entry.kind === 'gist' && entry.targetUser;
    const file = isPerson ? this.filesStore.peopleFile : this.filesStore.factsFile;
    const filterFn = isPerson
      ? (it) => String(it.user_id || it.userId || '') === String(entry.targetUser)
      : (it) => String(it.chat_key || it.chatKey || '') === key;
    const hits = this.vectorStore.searchByVector(file, vec, {
      k: 5,
      minScore: this.writeDedupeScore,
      filterFn
    });
    for (const hit of hits) {
      const otherText = String(hit.item.text || '');
      if (datesConflict(otherText, text)) continue;
      if (unigramSimilarity(otherText, text) < TEXT_MIN) continue;
      return { score: hit.score, other: hit.item };
    }
    return null;
  }

  /**
   * 记录一条新记忆
   *
   * 2026-10-26 修：原来往 filesStore 追加时 embedding 恒为空数组，而 VectorStore
   * 只收带 embedding 的条目 → 通道 A（向量语义联想）实际上一条都没索引过，
   * facts.jsonl / people.jsonl 也从来没被创建。现在写入时顺手向本机 bge-m3 取一次
   * 向量（几十毫秒）；Ollama 不可用时退回空数组，不影响 SQLite 通道。
   */
  async remember({ chatKey, text, kind = 'event', targetUser = null, importance = 1, source = 'dialog', quote = null }) {
    return this.addMemories([{ key: chatKey, kind, text, targetUser, importance, source, quote }]);
  }

  /** A6 主动记忆连边 */
  linkMemories({ fromId, toId, kind = 'related', note = '' } = {}) {
    return this.sqliteStore.link({ fromId, toId, kind, note });
  }

  /** B4 两段式主动翻找 */
  browseMemories(chatKey, opts = {}) {
    return this.sqliteStore.browse(chatKey, {
      ...opts,
      excludeGroups: this.excludeGroups,
      crossSession: this.crossSession !== false,
    });
  }

  getMemoryById(id, { chatKey = '' } = {}) {
    return this.sqliteStore.getById(id, { key: chatKey });
  }

  runAssociation(opts = {}) {
    return this.assoc.runOnce(opts);
  }

  async recordSeen(opts = {}) {
    return this.seen.record(opts);
  }

  renderSeenAfterglow(opts = {}) {
    return this.seen.renderAfterglow(opts);
  }

  async getFullStats() {
    const fileStats = this.filesStore.getStats();
    let sqlStats = { total: 0, gists: 0, events: 0 };
    try {
      sqlStats = this.sqliteStore.stats();
    } catch {}

    let vram = { running: false, loaded: false, vramGb: 0 };
    try {
      vram = await this.vectorStore.getVramStatus();
    } catch {}

    const ollamaOnline = !!(vram && vram.running);

    return {
      vectorEnabled: this.vectorEnabled,
      ollamaOnline,
      vram,
      vectorModel: this.vectorStore.model,
      factsCount: fileStats.factsCount,
      peopleCount: fileStats.peopleCount,
      sqlite: sqlStats
    };
  }

  close() {
    try { this.sqliteStore.close(); } catch {}
    try { this.keywordIndex?.close(); } catch {}
  }
}

// src/mind/index.js
// 哈基米心智中枢调度器 (Mind Orchestrator)
// 统一管理：情绪动力学、生命节律、群友关系网、人设申请与账本（精简版：已移除随笔/心声/念想；desktop-eye.js 与 wishes.js 保留文件但默认关闭，wishes 仅承载 personaDrafts 人设草稿）

import path from 'node:path';
import { MoodEngine } from './mood.js';
import { LifeEngine } from './life.js';
import { SocialEngine } from './social.js';
import { WishesEngine } from './wishes.js';
import { IntentsEngine } from './intents.js';
import { Ledger } from './ledger.js';
import { DesktopEye } from './desktop-eye.js';
import { MoodTagsEngine } from './mood-tags.js';
import { BookmarksEngine, SolitudeNotebook } from './solitude.js';
import { CultureEngine } from './culture.js';
import { SelfBookEngine } from './self-book.js';
import { SlangKnowEngine } from './slang-know.js';

export class MindOrchestrator {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.ownerQQ = String(options.ownerQQ || '');
    this.isPaused = false; // 原生内存维护暂停状态，零延迟零超时 (修复 Bug 4)

    // 装配各大心智子引擎
    this.mood = new MoodEngine({ dataDir: this.dataDir });
    this.life = new LifeEngine({ dataDir: this.dataDir });
    this.social = new SocialEngine({ dataDir: this.dataDir, ownerQQ: this.ownerQQ });
    this.wishes = new WishesEngine({ dataDir: this.dataDir }); // 仅承载 personaDrafts 人设修改申请
    this.intents = new IntentsEngine({ dataDir: this.dataDir, ownerQQ: this.ownerQQ });
    this.ledger = new Ledger({ dataDir: this.dataDir });

    // 具身心境 Tag（2026-11-10）：给 PAD 数值补一句「因为什么」。
    // 只影响提示词一行，不参与数值；配置走 cfg.mind 整段透传。
    this.moodTags = new MoodTagsEngine({
      dataDir: this.dataDir,
      maxActive: options.moodTagMax,
      defaultTtlMs: options.moodTagTtlMs,
      log: options.log
    });
    this.favorNegativeEnabled = options.favorNegativeEnabled !== false;
    this.cultureEnabled = options.cultureEnabled !== false;

    // 桌面眼已在 2026-11-23 下线精简：默认不再启用，仅显式 desktopEyeEnabled===true 时才构造
    this.desktopEye = options.desktopEyeEnabled === true
      ? new DesktopEye({
          enabled: true,
          logDir: options.petLogDir,
          onlineWindowMin: options.desktopOnlineWindowMin,
          speechWindowMin: options.desktopSpeechWindowMin,
          stateFile: path.join(this.dataDir, 'desktop-eye.json'),
          log: options.log
        })
      : null;

    // 心情出口已停用（桌宠已移除，不再定时写 data/pet-mood.json）
    this.moodOutbox = null;

    // 书签 + 物理隔离秘密本（白天独白/心声已在精简分发包中移除）
    this.bookmarks = new BookmarksEngine({ dataDir: this.dataDir });
    this.solitude = new SolitudeNotebook({ dataDir: this.dataDir });

    // 个人文化库与五维连续动力学（A3）
    this.culture = new CultureEngine({ dataDir: this.dataDir, log: options.log });

    // 免批《体面守则》（A4）
    this.selfBook = new SelfBookEngine({ dataDir: this.dataDir, log: options.log });

    // 生词 / 黑话隐式默查（A5：激活 know-cache.jsonl 链路）
    this.slangKnow = new SlangKnowEngine({
      dataDir: this.dataDir,
      memewiki: options.memewiki || null,
    });
  }

  setPaused(paused, why = '') {
    this.isPaused = !!paused;
    this.ledger.record('act', { what: this.isPaused ? 'paused' : 'resumed', why });
  }

  pause(why = '') {
    this.setPaused(true, why);
  }

  resume() {
    this.setPaused(false, 'resumed');
  }

  /** 获取心智中枢全景状态快照汇报 (供控制台 API 调用) */
  getStatusReport() {
    const sleep = this.life.getSleepState();
    const moodState = this.mood.decay(this.mood.load());

    return {
      paused: this.isPaused,
      mood: {
        pleasure: moodState.L1.P,
        arousal: moodState.L1.A,
        dominance: moodState.L1.D,
        safety: moodState.owner.safety,
        L1: moodState.L1,
        L2: moodState.L2,
        L3: moodState.L3
      },
      moodTags: (() => {
        try { return this.moodTags?.active() || []; } catch { return []; }
      })(),
      life: {
        sleeping: sleep.sleeping,
        fatigue: sleep.fatigue,
        energy: sleep.energy,
        until: sleep.until,
        why: sleep.why || ''
      },
      intents: this.intents.getIntents(),
      pendingIntentsCount: this.intents.getPendingIntents().length,
      // 桌面眼：默认已下线
      desktop: (() => {
        try {
          if (!this.desktopEye) return { phase: 'disabled', running: false, forcedRoom: false };
          const st = this.desktopEye.getStatus();
          return {
            phase: st.phase,
            running: st.running,
            forcedRoom: st.forcedRoom,
            lastLookAt: st.lastLook?.at || null,
            lastLookProcess: st.lastLook?.process || '',
            lastLookText: st.lastLook ? DesktopEye.summarizeLook(st.lastLook) : ''
          };
        } catch {
          return { phase: 'unknown', running: false, forcedRoom: false };
        }
      })(),
      bridgeFile: this.bridgeFileConnected === true,
      bookmarksActive: this.bookmarks.list().length,
      cultureActiveCount: this.culture.list().length,
      selfBookChars: this.selfBook.read().length
    };
  }

  /** 由 bridge-file.js 在收件箱轮询启动/停止时回写，供 /status 如实汇报。 */
  setBridgeFileConnected(connected) {
    this.bridgeFileConnected = !!connected;
  }

  /**
   * 组装心智上下文 (在请求大模型前调用)
   * 自适应参数：支持 buildContext({ chatKey, userId, userText }) 或 buildContext(chatKey, userId, userText)
   * 返回格式化后的提示词文本块
   */
  buildContext(arg1, arg2, arg3) {
    let chatKey = '';
    let userId = '';
    let userText = '';

    if (arg1 && typeof arg1 === 'object') {
      chatKey = String(arg1.chatKey || '');
      userId = String(arg1.userId || '');
      userText = String(arg1.userText || '');
    } else {
      chatKey = String(arg1 || '');
      userId = String(arg2 || '');
      userText = String(arg3 || '');
    }

    const isOwner = this.ownerQQ && String(userId) === this.ownerQQ;
    const blocks = [];

    // 1. 心情与精神状态
    const moodLine = this.mood.renderPromptLine();
    if (moodLine) blocks.push(moodLine);

    // 1.2 心境余韵（因为什么）：最多 2 条，只影响语气
    try {
      const tagsLine = this.moodTags?.renderLine();
      if (tagsLine) blocks.push(tagsLine);
    } catch {}

    // 1.5 桌面眼（默认已下线，仅显式开启时才注入）
    if (this.desktopEye?.enabled) {
      try {
        const desktopLine = this.desktopEye.renderPromptLine();
        if (desktopLine) blocks.push(desktopLine);
      } catch {}
    }

    // 2. 面对当前人的相处注意与画像 (群聊时注入)
    if (!chatKey.startsWith('private:')) {
      const hint = this.social.renderPersonHint(userId);
      if (hint) blocks.push(hint);
    }

    return blocks.join('\n\n');
  }

  /**
   * 响应后生命周期钩子 (After Response) —— 【治本修复 Bug 1】
   * 在每一次回话完成或决定沉默后，100% 触发状态累加、关系网络推进与留痕！
   */
  afterResponse({ chatKey, userId, userText = '', replyText = '', skipped = false, skipReason = '' }) {
    const isOwner = this.ownerQQ && String(userId) === this.ownerQQ;

    // 0. 负面好感直通（2026-11-10）：群友明显带敌意时，不等「回复后 +1」那套，
    //    直接扣一点并把原因写进 relations-audit.jsonl。只在群友身上生效，主人永不扣。
    //    ⚠️ 这是关键词规则，不是模型判断——零额外 token，代价是换措辞会漏。
    try {
      if (!isOwner && this.favorNegativeEnabled) {
        const hit = detectHostile(userText);
        if (hit) {
          this.social.adjustPerson(userId, {
            delta: -hit.delta,
            reason: `群友敌意：${hit.word}`,
            source: 'rule'
          });
        }
      }
    } catch {}

    // 1. 如果本轮选择了沉默 / 未发消息
    if (skipped || !replyText) {
      this.life.recordSilence({
        chatKey,
        who: userId,
        rawText: userText,
        why: skipReason || '选择沉默'
      });
      this.ledger.record('silence', { chatKey, userId, why: skipReason });
      return;
    }

    // 2. 累积清醒时长疲劳度
    this.life.accrueFatigue();

    // 3. 更新群友互动触碰与亲近度 (FSRS 幂律衰减系统)
    if (!isOwner) {
      this.social.touchPerson(userId, { text: userText });
    }

    // 4. 触发轻微情绪事件 (回话后的自然心理波动)
    const intensity = userText.length > 50 ? 0.3 : 0.15;
    this.mood.applyEvent({
      name: isOwner ? '与主人对话' : '群聊交流',
      dims: { P: 0.2, A: 0.1, D: 0.1 },
      intensity,
      isOwner,
      objectiveText: userText,
      subjectiveIdea: '接了一句话'
    });

    // 4.2 心境余韵：把「因为什么」记成带 TTL 的 Tag（最多 2 条）
    try {
      this.applyMoodTags({ isOwner, userId, userText });
    } catch {}

    // 4.4 个人文化动力学（A3）& 意向回复实锤核销（B7）
    try {
      if (this.cultureEnabled) this.culture?.observeTurn({ userText, replyText, chatKey });
    } catch {}
    try {
      this.intents?.settleFromReply(replyText);
    } catch {}

    // 5. 记账
    this.ledger.record('send', { chatKey, userId, textLength: replyText.length });
  }

  /**
   * 把这一轮里值得记住的「因果」写成一个带过期时间的心境 Tag。
   * 只做两件事：主人夸/凶、群友越界称呼。别扩张成事件词典——那是另一个工程。
   */
  applyMoodTags({ isOwner, userId, userText }) {
    const text = String(userText || '');
    if (!text) return;
    if (isOwner) {
      // 刻意不收「谢谢 / 辛苦 / 乖」：主人每句客套都会刷新 Tag，余韵会变成常驻，
      // 「因为什么」就没有信息量了。只认明确夸赞（2026-11-10 收窄）。
      if (/(?:真棒|好棒|厉害|好看|可爱|喜欢你|夸你|做得对)/.test(text)) {
        this.moodTags?.add({
          id: 'owner-praise',
          why: '主人刚才夸了你，心里有点飘',
          weight: 2,
          ttlMs: 60 * 60_000,
          source: 'chat'
        });
      }
      if (/(?:滚开|滚蛋|闭嘴|别烦我|讨厌你|你真笨|你真傻)/.test(text)) {
        this.moodTags?.add({
          id: 'owner-harsh',
          why: '主人刚才语气有点重，你还有点在意',
          weight: 2,
          ttlMs: 45 * 60_000,
          source: 'chat'
        });
      }
      return;
    }
    try {
      const mis = this.social.looksMisattributed(text, userId);
      if (mis?.suspect) {
        this.moodTags?.add({
          id: 'group-boundary',
          why: '刚才群里的称呼越界了，你有点警惕',
          weight: 1,
          ttlMs: 45 * 60_000,
          source: 'group'
        });
      }
    } catch {}
  }
}

/** 群友敌意规则（关键词，零模型调用）。命中就扣 1~3 点，5 分钟冷静期由 social 把关。 */
function detectHostile(text) {
  const s = String(text || '');
  if (!s) return null;
  const rules = [
    // 去掉「滚吧/滚啊」：日常里“滚去睡觉”是玩笑，不是敌意。
    { re: /(?:滚开|滚蛋)/, word: '滚', delta: 2 },
    { re: /(?:闭嘴|别烦我|烦死你了|你烦死了)/, word: '闭嘴/别烦', delta: 2 },
    { re: /(?:讨厌你|你真笨|你真傻|蠢货|废物)/, word: '贬低', delta: 2 },
    // 去掉「妈的」：它绝大多数是无指向的感叹（“妈的今天好热”），不该算冲她来的。
    { re: /(?:傻逼|操你|去死)/, word: '辱骂', delta: 3 }
  ];
  for (const r of rules) if (r.re.test(s)) return { word: r.word, delta: r.delta };
  return null;
}

// src/mind-core.js
// 统一心智核心适配器 (Mind Core Adapter)
// 将原有的 mood/innerThoughts 统一收敛代理至 MindOrchestrator，实现单一种源（Single Source of Truth）
import fs from 'node:fs';
import path from 'node:path';
import { verifyScribeEntry } from './mind/scribe-guard.js';
import { stripPrivateSegments } from './mind/solitude.js';
import { neutralizeUntrustedPromptTags } from './persona-shield.js';

let stateDir = '';
let mindFile = '';
let diaryDir = '';
let activeOrchestrator = null;

let localMindState = {
  mood: {
    energy: 70,
    happiness: 70,
    tsundere: 45,
    statusText: '平静',
    lastUpdated: Date.now()
  },
  innerThoughts: [],
  crossMemory: {
    enabled: true
  }
};

export function initMind(rootDir, orchestrator = null) {
  stateDir = path.join(rootDir, 'state');
  mindFile = path.join(stateDir, 'mind.json');
  diaryDir = path.join(stateDir, 'diaries');
  activeOrchestrator = orchestrator;

  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  if (!fs.existsSync(diaryDir)) {
    fs.mkdirSync(diaryDir, { recursive: true });
  }

  loadMindState();
  ensureTodayDiaryExists();
}

function loadMindState() {
  try {
    if (fs.existsSync(mindFile)) {
      const data = JSON.parse(fs.readFileSync(mindFile, 'utf8'));
      if (data && typeof data === 'object') {
        localMindState = {
          mood: { ...localMindState.mood, ...(data.mood || {}) },
          innerThoughts: Array.isArray(data.innerThoughts) ? data.innerThoughts : localMindState.innerThoughts,
          crossMemory: { ...localMindState.crossMemory, ...(data.crossMemory || {}) }
        };
      }
    } else {
      saveMindState();
    }
  } catch (error) {
    console.error('[mind-core] 读取 mind.json 失败:', error);
  }
}

export function saveMindState() {
  try {
    if (!mindFile) return;
    fs.writeFileSync(mindFile, JSON.stringify(localMindState, null, 2), 'utf8');
  } catch (error) {
    console.error('[mind-core] 保存 mind.json 失败:', error);
  }
}

/** 读最近一次情绪事件的时间（毫秒）。没有事件日志就返回 0。 */
function lastMoodEventAt() {
  try {
    if (!activeOrchestrator) return 0;
    const file = activeOrchestrator.mood.eventsFile;
    if (!fs.existsSync(file)) return 0;
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    // 只看最后几条，事件日志是追加写，末尾即最新
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
      try {
        const o = JSON.parse(lines[i]);
        const t = Date.parse(o?.at);
        if (Number.isFinite(t)) return t;
      } catch {}
    }
    return 0;
  } catch {
    return 0;
  }
}

function deriveStatusText(p, a, d, sleeping) {
  if (sleeping) return '熟睡中';
  if (p >= 70 && a >= 60) return '兴高采烈';
  if (p >= 60) return '心情愉悦';
  if (p <= 35 && d <= 35) return '委屈自闭';
  if (p <= 40) return '有些低落';
  if (a >= 75) return '兴奋敏锐';
  if (a <= 30) return '懒洋洋放空';
  if (d >= 70) return '傲气满满';
  return '平静从容';
}

/**
 * 读取心智状态。
 *
 * @param {string} [forKey] 可选：该状态的观察者会话（group:xxx / private:xxx）。
 *   不传 = 不过滤（控制台总览用，看全部）。
 *   传了 = 按会话过滤心事/念想：群聊里看不到私聊来源的心事。
 *   为什么需要：innerThoughts 里每条都带 source（private/group），
 *   但汇总时不区分。若不过滤，私聊记下的心事（可能含私聊内容）会出现在群聊提示词里。
 */
export function getMindState(forKey = '') {
  if (activeOrchestrator) {
    try {
      const moodState = activeOrchestrator.mood.decay(activeOrchestrator.mood.load());
      const sleepState = activeOrchestrator.life.getSleepState();
      const p = Math.round(moodState.L1?.P ?? 50);
      const a = Math.round(moodState.L1?.A ?? 50);
      const d = Math.round(moodState.L1?.D ?? 50);
      const safety = Math.round(moodState.owner?.safety ?? 50);
      const rawEnergy = Number(sleepState.energy ?? 0.7);
      const energy = Math.max(0, Math.min(100, Math.round(rawEnergy <= 1 ? rawEnergy * 100 : rawEnergy)));
      const tsundere = Math.max(20, Math.min(80, Math.round(100 - safety)));
      let statusText = deriveStatusText(p, a, d, sleepState.sleeping);

      // 手动签名优先：控制台「保存心境签名」写下的文字，在被真实情绪事件冲刷之前一直有效。
      // 原来的问题是这里恒用 deriveStatusText 覆盖，写进去的签名立刻被盖掉、界面上永远看不见，
      // 也进不了提示词。
      //
      // 判据不能用 mood-layers.json 的 mtime：updateMood() 自己保存这个文件时也会刷新 mtime，
      // 等于签名一写进去判据立刻成立、马上被清掉（第一版就是这么错的，实测无效）。
      // 改成比对「最近一次情绪事件的时间」——只有 applyEvent 真的产生了情绪波动才作废旧签名。
      const overrideAt = Number(localMindState.mood.statusOverrideAt) || 0;
      if (overrideAt && localMindState.mood.statusText) {
        if (overrideAt >= lastMoodEventAt()) {
          statusText = localMindState.mood.statusText;
        } else {
          // 之后已经发生过新的情绪事件：签名过期，回到 PAD 推导
          try {
            localMindState.mood.statusOverrideAt = 0;
            saveMindState();
          } catch {}
        }
      }

      return {
        mood: {
          energy,
          happiness: p,
          tsundere,
          statusText,
          lastUpdated: Date.now()
        },
        innerThoughts: [],
        crossMemory: localMindState.crossMemory
      };
    } catch (e) {
      // 容错降级返回本地状态
    }
  }
  // 无 orchestrator 时的原有回退逻辑（如单元测试）：按时间做懒衰减
  const now = Date.now();
  const last = localMindState.mood.lastUpdated || now;
  const diffHours = (now - last) / 3600000;
  if (diffHours >= 1) {
    let energy = localMindState.mood.energy;
    let tsundere = localMindState.mood.tsundere;
    const cursor = new Date(last);
    let remaining = diffHours;
    while (remaining > 0) {
      const stepHours = Math.min(remaining, 1);
      const hour = cursor.getHours();
      if (hour >= 0 && hour < 8) {
        energy += stepHours * 8;
        tsundere += stepHours * 0.2;
      } else {
        energy -= stepHours * 1.5;
        tsundere += stepHours * 0.2;
      }
      remaining -= stepHours;
      cursor.setHours(cursor.getHours() + 1);
    }
    const baseTsundere = 45;
    localMindState.mood.energy = Math.max(20, Math.min(100, Math.round(energy)));
    localMindState.mood.tsundere = Math.max(20, Math.min(80, Math.round(Math.min(tsundere, Math.max(localMindState.mood.tsundere, baseTsundere)))));
    localMindState.mood.lastUpdated = now;
    saveMindState();
  }
  return localMindState;
}

export function updateMood(patch = {}) {
  if (activeOrchestrator) {
    try {
      const moodState = activeOrchestrator.mood.load();
      if (patch.happiness !== undefined) {
        moodState.L1.P = Math.max(0, Math.min(100, Number(patch.happiness)));
      }
      if (patch.tsundere !== undefined) {
        moodState.owner.safety = Math.max(0, Math.min(100, 100 - Number(patch.tsundere)));
      }
      activeOrchestrator.mood.save(moodState);
    } catch {}
  }

  localMindState.mood = {
    ...localMindState.mood,
    ...patch,
    lastUpdated: Date.now()
  };
  // 手动写了签名时打时间戳，getMindState 据此让它优先于 PAD 自动推导（见那里的注释）。
  if (typeof patch.statusText === 'string' && patch.statusText.trim()) {
    localMindState.mood.statusText = patch.statusText.trim();
    localMindState.mood.statusOverrideAt = Date.now();
  }
  saveMindState();
  return getMindState().mood;
}

export function addInnerThought() {
  return null;
}

export function clearInnerThoughts() {
  localMindState.innerThoughts = [];
  saveMindState();
}

export function setCrossMemoryEnabled(enabled) {
  localMindState.crossMemory.enabled = !!enabled;
  saveMindState();
  return localMindState.crossMemory.enabled;
}

export function isCrossMemoryEnabled() {
  return localMindState.crossMemory.enabled !== false;
}

export function formatCrossMemoryForPrivate(conversations, ownerQQ) {
  if (!isCrossMemoryEnabled()) return '';
  if (!conversations || !(conversations instanceof Map)) return '';

  const groupTopics = [];
  const memberImpressions = [];
  const recentGroupSnippets = [];

  for (const [key, st] of conversations.entries()) {
    if (!key.startsWith('group:')) continue;
    
    if (Array.isArray(st.activeTopics)) {
      for (const t of st.activeTopics.slice(-4)) {
        const cleanTopic = t && t.text ? neutralizeUntrustedPromptTags(t.text) : '';
        if (cleanTopic && !groupTopics.includes(cleanTopic)) {
          groupTopics.push(cleanTopic);
        }
      }
    }
    if (st.memberImpressions && typeof st.memberImpressions === 'object') {
      for (const [name, im] of Object.entries(st.memberImpressions).slice(-5)) {
        const traits = Array.isArray(im?.traits) && im.traits.length
          ? im.traits.map((x) => neutralizeUntrustedPromptTags(x)).join('、')
          : '活跃群友';
        memberImpressions.push(`${neutralizeUntrustedPromptTags(name)}（${traits}）`);
      }
    }
    if (Array.isArray(st.recentMessages)) {
      const msgs = st.recentMessages.filter(m => m && !m.isSelf).slice(-3);
      for (const m of msgs) {
        const sender = neutralizeUntrustedPromptTags(m.sender || '群友');
        const txt = neutralizeUntrustedPromptTags(m.text || m.plain || '').replace(/\s+/g, ' ').slice(0, 35);
        if (txt) recentGroupSnippets.push(`${sender}: ${txt}`);
      }
    }
  }

  if (!groupTopics.length && !memberImpressions.length && !recentGroupSnippets.length) {
    return '';
  }

  const lines = ['【群聊动态与八卦（仅主人私聊可见）】'];
  lines.push('你正在与主人（QQ: ' + (ownerQQ || '已配置') + '）私聊。你在群聊中观察到的动态如下，可自然衔接聊聊群里趣事：');
  if (groupTopics.length) {
    lines.push(`- 群里正在聊的话题：${groupTopics.join('、')}`);
  }
  if (memberImpressions.length) {
    lines.push(`- 群友最新印象：${memberImpressions.join('；')}`);
  }
  if (recentGroupSnippets.length) {
    lines.push(`- 最近群里动静：${recentGroupSnippets.join(' | ')}`);
  }
  lines.push('【隐私隔离守则】私聊里主人告诉你的个人事项与安排属于隐私，严禁在任何 QQ 群聊中泄露！\n');

  return lines.join('\n');
}

export function getDiariesList() {
  if (!fs.existsSync(diaryDir)) return [];
  try {
    const files = fs.readdirSync(diaryDir)
      .filter(f => f.endsWith('.md'))
      .sort()
      .reverse();
    return files.map(f => f.replace(/\.md$/, ''));
  } catch (error) {
    return [];
  }
}

export function getDiaryContent(dateStr) {
  const file = path.join(diaryDir, `${dateStr}.md`);
  if (!fs.existsSync(file)) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    return null;
  }
}

function ensureTodayDiaryExists() {
  const d = new Date();
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const file = path.join(diaryDir, `${dateStr}.md`);
  if (!fs.existsSync(file)) {
    const mood = getMindState().mood;
    const placeholder = `# ${dateStr} 每日私密日记 ✨\n\n**今日心情状态**：${mood.statusText || '平静'}（能量值 ${mood.energy}% | 快乐值 ${mood.happiness}% | 傲娇度 ${mood.tsundere}%）\n\n（这一天的日记还没写——通常会在凌晨 2 点回想当天发生的事，把它写成正式日记。如果这个占位页还在，说明生成还没跑到或失败了。）\n`;
    try {
      fs.writeFileSync(file, placeholder, 'utf8');
    } catch {}
  }
}

/**
 * 生成当天私密日记。
 *
 * 2026-10-26 修：原来只有 Gemini 一条路 —— Gemini 一关就永远退化成模板，日记里
 * 写着「这一段等 Gemini 有空的时候再补」，实际永远补不上。记忆提炼那边早已改成
 * 「工作会话优先、Gemini 回落」，日记漏了同样的回落。现在由调用方注入 generateText
 * （bridge 传 runWorkerPrompt），Gemini 只作为次选。
 */
export async function generateDailyDiary({ geminiClient, activityLogPath, ownerQQ, generateText = null, includePrivateLog = true }) {
  const d = new Date();
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const y = new Date(d);
  y.setDate(y.getDate() - 1);
  const yesterdayStr = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
  const file = path.join(diaryDir, `${dateStr}.md`);

  let logSnippets = [];
  if (activityLogPath && fs.existsSync(activityLogPath)) {
    try {
      const content = fs.readFileSync(activityLogPath, 'utf8');
      let lines = content.split('\n').filter(Boolean);
      // 活动日志是全局的（群聊 + 私聊混在一起）。日记是「她自己的私密记录」，
      // 写的时候可以看全部；但如果这份日记之后会被注入群聊，就不能让它承载私聊原话。
      // includePrivateLog=false 时只喂群聊部分（当前所有调用都传 false，因为日记
      // 会被 yesterdayDiaryBlock 注入到任何会话，见 bridge.js 的守卫）。
      if (!includePrivateLog) {
        lines = lines.filter((l) => !l.includes('private:'));
      }
      // 只取记录目标日（yesterdayStr）及今天凌晨（dateStr）的日志，避免冷清时把几周前的旧账拉进日记
      const dayLines = lines.filter((l) => l.includes(yesterdayStr) || l.includes(dateStr));
      logSnippets = (dayLines.length ? dayLines : lines).slice(-40);
    } catch {}
  }

  const state = getMindState();
  // 2026-11-15 收紧：innerThoughts 只取最近 28 小时（昨日+今日凌晨），并格式化为本地时间；
  // 更早的心事不是昨天/今天的事，不参与日记。
  const nowMs = Date.now();
  const fmtLocal = (ms) => {
    const dt = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
  };
  const recentThoughts = (state.innerThoughts || []).filter((t) => {
    const ts = Number(t?.time) || 0;
    return ts > 0 && nowMs - ts <= 28 * 3600 * 1000;
  });
  const thoughtsText = recentThoughts.length
    ? recentThoughts.map((t) => `- [${fmtLocal(Number(t.time))}] [${t.emotion}] ${t.text}`).join('\n')
    : '- 这一天没有新的心事。';
  const mood = state.mood;

  const hasGemini = !!(geminiClient && geminiClient.enabled && geminiClient.apiKey);
  // 关键：只要有工作会话通道就能写日记，不再被「Gemini 没开」挡在门外。
  if (hasGemini || typeof generateText === 'function') {
    const prompt = `请以当前激活 QQ 机器人角色的性格与第一人称（“我”）视角（随和、真诚、有生活感），
在 ${dateStr} 凌晨写刚刚过去的这一天（${yesterdayStr}）的 200~400 字【深夜私密日记】。
标题保持 # ${dateStr} 每日私密日记；正文开头注明「（记录 ${yesterdayStr} 这一天）」；正文里指这一天时用「昨天/昨晚」或绝对日期，不要用「今天/今晚」。
当前心情数值：能量 ${mood.energy}%, 快乐 ${mood.happiness}%, 傲娇度 ${mood.tsundere}%。当前状态签名：“${mood.statusText}”。
参考聊天记录摘要：
${logSnippets.join('\n')}
心里藏着的悄悄话（仅列最近 28 小时）：
${thoughtsText}

硬要求：只写刚刚过去的这一天（${yesterdayStr}）及刚才凌晨发生的事。

日记格式要求：
# ${dateStr} 每日私密日记 ✨
（记录 ${yesterdayStr} 这一天）
**这一天的心情**：...
### 🌸 这一天的碎碎念
（描写 ${yesterdayStr} 与主人的日常互动）
### 💬 群里的小观察
（描写群友的有趣发言或互动）
### 🔒 只属于自己的小心思
（简短记录个人感受，第一人称用“我”）

直接输出 Markdown 正文，严禁解释。

【额外任务】写完日记后，另起一行输出分隔符 ===OWNER_FACTS===，其后输出 JSON 数组（可为空 []）：从今天聊天记录里提取「主人告诉你的关于他本人的长期事实」（如作息/口味喜好/习惯等），每条一句简洁陈述，最多 5 条。没有就输出 []。严禁解释。`;

    try {
      // 工作会话优先（不烧 Gemini 免费额度、不需要代理），Gemini 只作次选。
      let generated = null;
      let by = 'gemini';
      if (typeof generateText === 'function') {
        generated = await generateText(prompt).catch((e) => {
          console.warn('[mind-core] 工作会话生成日记失败，回退 Gemini:', e?.message || e);
          return null;
        });
        if (generated) by = 'worker';
      }
      if (!generated && hasGemini) {
        generated = await geminiClient.generateText(prompt, { temperature: 0.6, maxTokens: 1024 });
        by = 'gemini';
      }
      if (generated && generated.length > 50) {
        const sep = generated.indexOf('===OWNER_FACTS===');
        const rawDiaryBody = (sep !== -1 ? generated.slice(0, sep) : generated).trim();
        const cleanDiary = stripPrivateSegments(rawDiaryBody);
        fs.writeFileSync(file, cleanDiary, 'utf8');
        let ownerFacts = [];
        if (sep !== -1) {
          const transcriptEvidence = [...logSnippets, ...recentThoughts.map((t) => String(t?.text || ''))].join('\n');
          try {
            const arr = JSON.parse(generated.slice(sep + '===OWNER_FACTS==='.length).trim());
            if (Array.isArray(arr)) {
              ownerFacts = arr
                .map((x) => {
                  if (typeof x === 'string') return { text: x.trim(), quote: '' };
                  if (x && typeof x === 'object') {
                    return {
                      text: String(x.text ?? x.fact ?? x.content ?? '').trim(),
                      quote: String(x.quote ?? '').trim()
                    };
                  }
                  return { text: '', quote: '' };
                })
                .filter((item) => item.text && item.text !== '[object Object]')
                .filter((item) => verifyScribeEntry({ text: item.text, quote: item.quote, transcript: transcriptEvidence }).ok)
                .map((item) => stripPrivateSegments(item.text))
                .filter(Boolean)
                .slice(0, 5);
            }
          } catch {}
        }
        return {
          ok: true,
          date: dateStr,
          recordDate: yesterdayStr,
          content: stripPrivateSegments(generated.slice(0, sep !== -1 ? sep : generated.length).trim()),
          by,
          ownerFacts
        };
      }
    } catch (e) {
      console.warn('[mind-core] 生成日记失败，回退到模板生成:', e?.message || e);
    }
  }

  const thoughtLines = recentThoughts.slice(0, 8).map(t => {
    const when = t.source === 'private' ? '私聊时' : '群里';
    return `- [${t.emotion}] ${when}想到：${t.text}`;
  });
  const chatCount = logSnippets.length;
  const diaryText = `# ${dateStr} 每日私密日记 ✨
（记录 ${yesterdayStr} 这一天）

**这一天的心情**：${mood.statusText}（能量值 ${mood.energy}% | 快乐值 ${mood.happiness}% | 傲娇度 ${mood.tsundere}%）

### 💭 这一天的心事
${thoughtLines.length ? thoughtLines.join('\n') : '- 这一天没什么特别的心事，平平淡淡地过去了。'}

### 📊 这一天的互动
记了 ${chatCount} 条互动动态。${chatCount > 20 ? '昨天是热闹的一天。' : chatCount > 5 ? '中等热度的一天。' : '昨天是安静的一天。'}

### 🔒 只属于主人的小心思
（昨晚太晚啦，这一段先用如实记录占着，下次再补写给主人看。）
`;
  fs.writeFileSync(file, diaryText, 'utf8');
  return { ok: true, date: dateStr, recordDate: yesterdayStr, content: diaryText, by: 'template' };
}

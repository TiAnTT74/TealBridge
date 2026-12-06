#!/usr/bin/env node
// sync-whale-memes.mjs — 自动同步开源社区「大肥鱼/DeepSeek娘」表情包云端图库
// 数据源：
// 1. EDMOK/blue-fish-archive (蓝色大肥鱼档案馆 - 高清透明底贴纸)
// 2. aigengtu.com / deepseek-chan-meme-pack (梗鲸图库 - 2000+ 带名场面台词梗图)

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveDataDir } from '../src/runtime-paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = resolveDataDir();
const STICKER_FILE = path.join(ROOT, 'state', 'stickers.json');

// 敏感词黑名单过滤，确保表情库 100% 绿色合规、安全适合 QQ 群聊
const SENSITIVE_WORDS = [
  '性关系', '擦边', '裸', '暴露', '胸部', '18禁', '色情', '同人志', '本子', '未成年', '做爱', '援交', '内衣'
];

// 常见情绪与关键词特征映射表
const EMOTION_MAP = [
  { match: /干饭|米饭|吃(?!瓜)|饿|投喂|夜宵|零食|面|烤肉/i, tag: '干饭' },
  { match: /委屈|哭|眼泪|哭泣|泪目|不要嘲笑/i, tag: '委屈' },
  { match: /傲娇|哼|便宜货|豆包|不理你|才没有/i, tag: '傲娇' },
  { match: /气鼓鼓|气呼呼|生气|愤怒|炸毛|发火/i, tag: '生气' },
  { match: /得意|嘿嘿|挑衅|太会了|叉腰|聪明/i, tag: '得意' },
  { match: /开心|笑|眉开眼笑|欢呼|ciallo|打招呼/i, tag: '开心' },
  { match: /崩溃|把钱还我|完蛋|救命|怒了|手忙脚乱/i, tag: '崩溃' },
  { match: /疑惑|问号|不解|大师|看不懂|这啥/i, tag: '疑惑' },
  { match: /加钱|得加钱|数钱|谈价|预算/i, tag: '加钱' },
  { match: /摸头|乖巧|贴贴|可爱|卖萌/i, tag: '卖萌' },
  { match: /摸鱼|摆烂|下班|不想动|躺平|睡觉|晚安/i, tag: '摸鱼' },
  { match: /梁文锋|开源|圣人|大模型|外行/i, tag: 'DeepSeek梗' },
  { match: /称王|迎接你们的王|霸气|占领/i, tag: '霸气' },
  { match: /服了|无语|膜拜|跪了|小的去了/i, tag: '认输' },
  { match: /嘘|禁言|保密|别说/i, tag: '保密' },
  { match: /吃瓜|窥屏|吃瓜围观|灵魂发问|大烧货/i, tag: '吃瓜' }
];

function extractTags(text) {
  const tags = new Set(['反应表情', '梗图']);
  const lower = String(text || '').toLowerCase();
  for (const { match, tag } of EMOTION_MAP) {
    if (match.test(lower)) tags.add(tag);
  }
  return Array.from(tags).slice(0, 8);
}

function isSafeText(text) {
  const lower = String(text || '').toLowerCase();
  return !SENSITIVE_WORDS.some((w) => lower.includes(w));
}

function isGifUrl(url) {
  return /\.gif(?:[?#].*)?$/i.test(String(url || '').trim());
}

// 原版是 GIF 动图时优先取 original，避免拿到单帧静态 preview 缩略图；静态图仍优先用轻量的 preview
function pickCloudMediaUrl(original, preview, prefix = '') {
  const orig = String(original || '').trim();
  const prev = String(preview || '').trim();
  const chosen = isGifUrl(orig) ? orig : (prev || orig);
  return chosen ? `${prefix}${chosen}` : '';
}

// blue-fish 条目的本地 id 生成规则：文件名去掉扩展名、截 24 字符。
// 入库和事后对账必须共用这一个函数，否则两处规则一漂移就会误删/误留。
function bfaIdFor(filename) {
  const stem = String(filename || '').trim().replace(/\.[^.]+$/, '');
  return stem ? `whale_bfa_${stem.slice(0, 24)}` : '';
}

export async function syncWhaleMemes() {
  console.log('[sync-whale-memes] 开始同步云端大肥鱼表情包仓库…');
  
  // 1. 读取本地已有表情库（保留现存 QQ 收藏表情与手动表情）
  let existing = [];
  try {
    if (fs.existsSync(STICKER_FILE)) {
      existing = JSON.parse(fs.readFileSync(STICKER_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn('[sync-whale-memes] 读取已有表情库失败，将新建:', err.message);
  }

  const existingMap = new Map();
  for (const item of existing) {
    if (item && item.id) existingMap.set(item.id, item);
  }

  const cloudEntries = [];

  // 2. 同步源 1: aigengtu.com / deepseek-chan-meme-pack
  try {
    console.log('[sync-whale-memes] 正在拉取 aigengtu 梗鲸图库索引…');
    const resp = await fetch('https://aigengtu.com/gallery-index.json', { signal: AbortSignal.timeout(15000) });
    if (resp.ok) {
      const data = await resp.json();
      const images = data?.gallery?.['DeepSeek娘']?.images || [];
      console.log(`[sync-whale-memes] 成功获取 DeepSeek娘 表情包 ${images.length} 张`);

      for (let i = 0; i < images.length; i++) {
        const item = images[i];
        const name = String(item.name || '').trim();
        const alt = String(item.alt || '').trim();
        // aigengtu 上游索引的 name 字段存在串行错位，alt 才与实际图片一致；只从 alt 生成描述与情绪标签，避免误导模型选图
        if (!isSafeText(`${name} ${alt}`)) continue;

        const numMatch = (item.original || item.preview || '').match(/meme\/(\d+)\./);
        const numId = numMatch ? numMatch[1] : String(i + 1).padStart(4, '0');
        const id = `whale_agt_${numId}`;
        const mediaUrl = pickCloudMediaUrl(item.original, item.preview);
        if (!mediaUrl) continue;

        const canonicalText = alt || name || `大肥鱼表情包 #${numId}`;
        const tags = extractTags(canonicalText);
        const desc = canonicalText;
        const localNote = canonicalText;

        const old = existingMap.get(id);
        cloudEntries.push({
          id,
          resId: id,
          url: mediaUrl,
          md5: `AGT_${numId}`,
          desc: desc.slice(0, 100),
          localNote: localNote.slice(0, 150),
          tags,
          usage: `适合表达：${tags.filter(t => t !== '大肥鱼' && t !== '小鲸鱼').join('、') || '日常聊天'}`,
          source: 'cloud',
          useCount: old?.useCount || 0,
          lastUsedAt: old?.lastUsedAt || 0,
          lastContext: old?.lastContext || '',
          createdAt: old?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      }
    }
  } catch (err) {
    console.warn('[sync-whale-memes] 拉取 aigengtu 失败 (跳过):', err.message);
  }

  // 3. 同步源 2: EDMOK/blue-fish-archive (透明底高清贴纸)
  //
  // 这里额外记住「线上清单里现在有哪些 id」：仓库改过一次文件命名（哈希名 → 有意义的名字），
  // 而合并逻辑只会「本地没有就加」，于是旧名字全留在库里变成了 404 死链
  // （2026-11-07 实测 269 条），靠下面合并阶段的对账清掉。
  let bfaManifestIds = null;
  try {
    console.log('[sync-whale-memes] 正在拉取 blue-fish-archive 蓝色大肥鱼档案馆清单…');
    const resp = await fetch('https://raw.githubusercontent.com/EDMOK/blue-fish-archive/main/stickers/manifest.json', { signal: AbortSignal.timeout(15000) });
    if (resp.ok) {
      const manifest = await resp.json();
      // 必须是数组才允许对账：半截坏响应就把整批贴纸当"已失效"清空，比留着死链糟糕得多。
      if (!Array.isArray(manifest)) throw new Error('manifest 不是数组，已放弃本轮同步');
      bfaManifestIds = new Set(manifest.map((item) => bfaIdFor(item?.filename)).filter(Boolean));
      console.log(`[sync-whale-memes] 成功获取 blue-fish-archive 表情贴纸 ${manifest.length} 张`);

      for (const item of manifest) {
        const filename = String(item.filename || '').trim();
        if (!filename) continue;
        const stem = filename.replace(/\.[^.]+$/, '');
        const id = bfaIdFor(filename);
        const cdnUrl = pickCloudMediaUrl(item.original, item.preview, 'https://fastly.jsdelivr.net/gh/EDMOK/blue-fish-archive@main/');
        if (!cdnUrl) continue;

        const desc = `大肥鱼高清贴纸：${item.alt || stem}`;
        const tags = extractTags(item.alt || stem);
        tags.push('高清贴纸');

        const old = existingMap.get(id);
        cloudEntries.push({
          id,
          resId: id,
          url: cdnUrl,
          md5: `BFA_${stem.slice(0, 16)}`,
          desc: desc.slice(0, 100),
          localNote: (item.alt || desc).slice(0, 150),
          tags,
          usage: `大肥鱼专属透明贴纸，适合：${tags.filter(t => t !== '大肥鱼' && t !== '小鲸鱼' && t !== '高清贴纸').join('、') || '日常卖萌'}`,
          source: 'cloud',
          useCount: old?.useCount || 0,
          lastUsedAt: old?.lastUsedAt || 0,
          lastContext: old?.lastContext || '',
          createdAt: old?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      }
    }
  } catch (err) {
    console.warn('[sync-whale-memes] 拉取 blue-fish-archive 失败 (跳过):', err.message);
  }

  // 4. 合并与落盘（本地 QQ 表情绝对置顶优先，云端大肥鱼增量追加）
  const finalMap = new Map();
  // 先放已有表情（尤其是 source === 'qq' 的本地收藏，绝不能被丢掉）。
  //
  // blue-fish 这批顺便对账：线上清单里已经没有的 id 视为死链，直接丢。
  // 只有在清单成功拉取、且确认是数组时才丢（bfaManifestIds 为 null 就原样保留），
  // 一次网络抖动不该把整批贴纸清空。aigengtu 不做对账——它的图库数量会小幅波动，
  // 按"清单里没有"去删会误杀。
  let prunedBfa = 0;
  for (const item of existing) {
    if (!item || !item.id) continue;
    if (bfaManifestIds && item.source === 'cloud' && item.id.startsWith('whale_bfa_') && !bfaManifestIds.has(item.id)) {
      prunedBfa++;
      continue;
    }
    finalMap.set(item.id, item);
  }
  // 再追加或纠偏更新云端表情（同步刷新错误的 name 串行残留，同时保留本地禁用标记与历史计数）
  let added = 0;
  let updated = 0;
  for (const item of cloudEntries) {
    const old = finalMap.get(item.id);
    if (!old) {
      finalMap.set(item.id, item);
      added++;
    } else if (old.source === 'cloud') {
      const hasBanFlag = /禁止发送|擦边/.test(String(old.localNote || ''));
      const nextNote = hasBanFlag ? old.localNote : item.localNote;
      const changed = old.desc !== item.desc
        || old.localNote !== nextNote
        || old.url !== item.url
        || old.usage !== item.usage
        || JSON.stringify(old.tags || []) !== JSON.stringify(item.tags || []);
      if (changed) {
        finalMap.set(item.id, {
          ...old,
          url: item.url,
          desc: item.desc,
          localNote: nextNote,
          tags: item.tags,
          usage: item.usage,
          updatedAt: item.updatedAt,
        });
        updated++;
      }
    }
  }

  const merged = Array.from(finalMap.values());
  fs.writeFileSync(STICKER_FILE, JSON.stringify(merged, null, 2), 'utf8');
  console.log(`[sync-whale-memes] 同步完成！当前本地表情库共有 ${merged.length} 张表情（云端大肥鱼图库 ${cloudEntries.length} 张，本次新增 ${added} 张，纠偏更新 ${updated} 张${prunedBfa ? `，清掉已失效的 blue-fish 旧条目 ${prunedBfa} 条` : ''}）`);

  // 新增的云端条目顺手补本地缓存：后台静默跑，不阻塞同步本身。
  // 脚本是幂等的（已缓存的全跳过），所以每天跑一次也只下载新进来的那几张。
  // 直接 spawn node，不套 cmd.exe：`cmd /c "带引号的完整命令"` 会被 cmd 啃掉引号，
  // 报"不是内部或外部命令"（2026-11-07 实测），而且 stdio:'ignore' 把错误也吞了，很难查。
  try {
    spawn(process.execPath, [path.join(__dirname, 'cache-cloud-stickers.mjs')], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true
    }).unref();
  } catch { /* 缓存补货失败不影响同步结果 */ }

  return { total: merged.length, cloudCount: cloudEntries.length, added, updated, prunedBfa };
}

// CLI 直接运行支持
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  syncWhaleMemes()
    .then((res) => {
      console.log('✅ 同步执行完毕:', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ 同步异常:', err);
      process.exit(1);
    });
}

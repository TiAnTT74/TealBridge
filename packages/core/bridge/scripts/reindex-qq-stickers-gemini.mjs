import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { resolveDataDir } from '../src/runtime-paths.js';

const ROOT = resolveDataDir();
const STICKER_FILE = path.join(ROOT, 'state', 'stickers.json');

const PROMPT = `你是一个敏锐风趣、精通中文互联网梗文化与二次元的专家。
请仔细观察这张表情包，用精准、生动且口语化的中文进行打标，严格按如下格式输出（不要多余解释）：
【描述】：15字以内精准画面与核心神态梗（如：傲娇猫猫叉腰、微笑比耶、抱着碗干饭）
【情绪标签】：2~4个核心情绪词，逗号分隔（如：傲娇, 嫌弃, 嘴硬 / 崩溃, 头大, 烦躁 / 开心, 大笑, 得意）
【适用场景】：一句话说明什么时候用（如：被戳穿嘴硬时用 / 遇到离谱事情心态崩溃时用）`;

function downloadImage(url) {
  return new Promise((resolve) => {
    if (!url || !/^https?:\/\//i.test(url)) return resolve(null);
    const mod = url.startsWith('https://') ? https : http;
    const req = mod.get(url, { timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          buffer: Buffer.concat(chunks),
          mimeType: res.headers['content-type'] || 'image/jpeg'
        });
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      resolve(null);
    });
  });
}

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('gif')) return 'gif';
  if (m.includes('webp')) return 'webp';
  return 'jpg';
}

export async function reindexQqStickers({ stickerFile = '', analyzeImageFn, workspaceDir, onlyUnlabeled = true, onProgress = () => {} } = {}) {
  const targetFile = stickerFile ? path.resolve(stickerFile) : STICKER_FILE;
  if (!fs.existsSync(targetFile)) {
    return { total: 0, success: 0, skipped: 0, failed: 0 };
  }
  if (typeof analyzeImageFn !== 'function') {
    throw new Error('未提供 AI 视觉识别函数（analyzeImageFn）');
  }

  const stickers = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
  const allQqStickers = stickers.filter((s) => s && s.source === 'qq');
  const qqStickers = onlyUnlabeled
    ? allQqStickers.filter((s) => !(String(s.localNote || '').trim()) || !Array.isArray(s.tags) || s.tags.length === 0)
    : allQqStickers;
  console.log(`[reindex] QQ 收藏表情共 ${allQqStickers.length} 张，待 AI 标注 ${qqStickers.length} 张（onlyUnlabeled=${onlyUnlabeled}）…`);

  const tmpDir = path.join(workspaceDir || path.dirname(targetFile), '.tmp-sticker-retag');
  fs.mkdirSync(tmpDir, { recursive: true });

  let success = 0;
  let skipped = 0;
  let failed = 0;

  try {
    for (let i = 0; i < qqStickers.length; i++) {
      const s = qqStickers[i];
      const progressText = `[${i + 1}/${qqStickers.length}]`;
      if (!s.url) {
        skipped++;
        continue;
      }

      let tmpFile = '';
      try {
        const img = await downloadImage(s.url);
        if (!img || !img.buffer || img.buffer.length < 50) {
          console.log(`${progressText} 下载失败跳过: ${s.id}`);
          skipped++;
          continue;
        }

        const safeId = String(s.id || `stk_${i}`).replace(/[^a-zA-Z0-9_-]/g, '_');
        tmpFile = path.join(tmpDir, `${safeId}.${extFromMime(img.mimeType)}`);
        fs.writeFileSync(tmpFile, img.buffer);

        const reply = await analyzeImageFn({
          filePath: tmpFile,
          buffer: img.buffer,
          mimeType: img.mimeType,
          prompt: `${PROMPT}\n\n请查看本地图片文件：${tmpFile}`
        });

        if (!reply) {
          console.log(`${progressText} AI 标注返回空: ${s.id}`);
          failed++;
          continue;
        }

        const descM = /【描述】[：:]\s*([^\n]+)/.exec(reply);
        const tagsM = /【情绪标签】[：:]\s*([^\n]+)/.exec(reply) || /【标签】[：:]\s*([^\n]+)/.exec(reply);
        const usageM = /【适用场景】[：:]\s*([^\n]+)/.exec(reply) || /【用法】[：:]\s*([^\n]+)/.exec(reply);

        const oldNote = s.localNote || s.desc || '(无)';
        if (descM) s.localNote = descM[1].trim();
        if (tagsM) {
          s.tags = tagsM[1].split(/[,，\s/]+/).map((t) => t.trim()).filter(Boolean).slice(0, 8);
        }
        if (usageM) s.usage = usageM[1].trim();
        s.updatedAt = new Date().toISOString();

        success++;
        console.log(`${progressText} ✅ ${s.localNote} | 标签: [${(s.tags || []).join(', ')}] (旧备注: ${oldNote})`);
        onProgress({ current: i + 1, total: qqStickers.length, item: s });
      } catch (err) {
        console.error(`${progressText} ❌ 识别异常 ${s.id}:`, err?.message || err);
        failed++;
      } finally {
        if (tmpFile) {
          try { fs.rmSync(tmpFile, { force: true }); } catch {}
        }
      }

      if ((i + 1) % 5 === 0 || i === qqStickers.length - 1) {
        fs.writeFileSync(targetFile, JSON.stringify(stickers, null, 2), 'utf8');
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  console.log(`[reindex] AI 表情标注完成！成功: ${success}, 跳过: ${skipped}, 失败: ${failed}`);
  return { total: qqStickers.length, success, skipped, failed };
}

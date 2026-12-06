#!/usr/bin/env node
// cache-cloud-stickers.mjs — 把云端表情（aigengtu / blue-fish）的图片抓到本地一份。
//
// 为什么：这两批图都挂在第三方域名上（img.aigengtu.com / jsdelivr），站点或 CDN 哪天挂了、
// 或者图被删了，她发这些表情就只会报"图片下载失败"。本地留一份副本，来源挂了也还能发。
//
// 设计：
// - 文件名就用表情 id（形如 whale_agt_001.webp），按 id 直查，不改 stickers.json。
// - 幂等：已经存在且体积正常就跳过，可反复跑。
// - 先写 .part 再改名，中断不会留下半张坏图。
// - 只抓云端（source === 'cloud'），QQ 收藏的表情在腾讯那边，抓不了也不需要抓。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STICKER_FILE = path.join(ROOT, 'state', 'stickers.json');
const CACHE_DIR = path.join(ROOT, 'state', 'sticker-cache');
const CONCURRENCY = 5;
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

/** 认图片格式（只认魔数，不信 content-type 和扩展名）。 */
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (buf.subarray(0, 3).toString('latin1') === 'GIF') return 'gif';
  return null;
}

function safeName(id) {
  return String(id || '').replace(/[^\w.-]/g, '_').slice(0, 120);
}

const CACHE_EXTS = ['gif', 'webp', 'jpg', 'png'];

function isGifUrl(url) {
  return /\.gif(?:[?#].*)?$/i.test(String(url || '').trim());
}

/** 已缓存就直接返回路径（只认体积合理的真图；若条目原图是 .gif 则必须已有 .gif 缓存才算命中）。 */
function existingFile(id, preferGif = false) {
  const base = safeName(id);
  if (!base) return null;
  const exts = preferGif ? ['gif'] : CACHE_EXTS;
  for (const ext of exts) {
    const file = path.join(CACHE_DIR, `${base}.${ext}`);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 512) return file;
    } catch { /* 不存在就继续 */ }
  }
  return null;
}

function removeOtherExtCaches(base, keepExt) {
  for (const ext of CACHE_EXTS) {
    if (ext === keepExt) continue;
    try { fs.unlinkSync(path.join(CACHE_DIR, `${base}.${ext}`)); } catch { /* 忽略 */ }
  }
}

async function downloadOnce(url, timeoutMs = 90000) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 512) throw new Error(`体积异常 ${buf.length}B`);
  return buf;
}

async function main() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
  const store = JSON.parse(fs.readFileSync(STICKER_FILE, 'utf8'));
  const cloud = store.filter((s) => s && s.source === 'cloud');
  console.log(`[cache] 云端表情 ${cloud.length} 条，缓存目录 ${CACHE_DIR}`);

  let skipped = 0;
  const todo = [];
  for (const s of cloud) {
    if (existingFile(s.id, isGifUrl(s.url))) skipped++;
    else todo.push(s);
  }
  console.log(`[cache] 已有 ${skipped} 条，需要下载 ${todo.length} 条`);

  let done = 0;
  let failed = 0;
  const failures = [];
  let cursor = 0;

  async function worker() {
    while (cursor < todo.length) {
      const entry = todo[cursor++];
      const url = entry.url;
      if (!url) { failed++; failures.push(`${entry.id}: 没有 url`); continue; }
      let ok = false;
      let lastErr = '';
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          const buf = await downloadOnce(url);
          const ext = sniff(buf);
          if (!ext) throw new Error('不是可识别的图片');
          const base = safeName(entry.id);
          const tmp = path.join(CACHE_DIR, `${base}.part`);
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, path.join(CACHE_DIR, `${base}.${ext}`));
          removeOtherExtCaches(base, ext);
          ok = true;
        } catch (error) {
          lastErr = error?.message ?? String(error);
          if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (ok) done++;
      else { failed++; failures.push(`${entry.id}: ${lastErr}`); }
      const total = done + failed;
      if (total % 100 === 0) console.log(`[cache] 进度 ${total}/${todo.length}（成功 ${done} / 失败 ${failed}）`);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  let bytes = 0;
  let files = 0;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    try { bytes += fs.statSync(path.join(CACHE_DIR, f)).size; files++; } catch { /* 略过 */ }
  }
  console.log(`[cache] 完成：本次下载 ${done}，失败 ${failed}，跳过 ${skipped}`);
  console.log(`[cache] 缓存目录现有 ${files} 个文件 / ${(bytes / 1024 / 1024).toFixed(1)} MB`);
  // 留一张"上次跑过"的凭据：同步脚本是后台静默调用的，没有它就没法确认到底跑没跑。
  try {
    fs.writeFileSync(path.join(ROOT, 'state', '.sticker-cache-last-run.json'), JSON.stringify({
      at: new Date().toISOString(), downloaded: done, failed, skipped, files, bytes
    }, null, 2), 'utf8');
  } catch { /* 写不了就算了，不影响缓存本身 */ }
  if (failures.length) {
    const listFile = path.join(CACHE_DIR, '..', '.sticker-cache-failures.txt');
    fs.writeFileSync(listFile, failures.join('\n'), 'utf8');
    console.log(`[cache] 失败清单写到 ${listFile}（前 10 条）：`);
    for (const f of failures.slice(0, 10)) console.log('   ', f);
  }
  return { done, failed, skipped, bytes };
}

main()
  .then((res) => {
    console.log('✅ 缓存执行完毕', res);
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ 缓存异常:', err);
    process.exit(1);
  });

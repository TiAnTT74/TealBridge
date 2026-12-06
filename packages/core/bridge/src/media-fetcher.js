// src/media-fetcher.js
// QQ 媒体（图片/动图/表情/短视频）抓取、尺寸与体积归一化及消息引用还原

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { normalizeImageForModel, sniffImage } from './media-normalize.js';
import { convertGifToJpeg } from './gif-converter.js';
import { extractDouyinUrl } from './disabled-stubs.js';
import { inspectImage } from './image-guard.js';

export function createMediaFetcher({ cfg, mind, geminiClient, STATE_DIR, appendActivity, log, live, hooks }) {
  const getSocialV2State = (...args) => hooks.getSocialV2State(...args);

  // ── 图片/表情字节解析（供一代自动内联与二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常见图片宽高（PNG/JPEG/GIF；WebP 暂不解析返回 null）。
  // 用于限制“图片炸弹”的解码像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 纯 base64（允许少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒体上限（config.json 可调，但必须收敛到安全区间）：
  //   maxBytes  —— 单条消息里图片/表情的总字节上限。8MB 能覆盖绝大多数动图表情；
  //                太大会让 base64 常驻内存（×1.33）并拖慢 DSH 上传。
  //   maxPixels —— 单张图解码像素上限（防图片炸弹），与 DSH 的 64MP 默认一致。
  //   maxCount  —— 单条消息最多处理几张（防止一次 @ 带 20 张图把模型上下文撑爆）。
  const maxMediaBytesLimit = (() => {
    const n = Number(cfg.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(30 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 25 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfg.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MAX_MEDIA_BYTES = maxMediaBytesLimit; // 单条消息图片总字节上限
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfg.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })(); // 单张图片像素上限，防止“图片炸弹”解码拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  // ── 喂给模型的那一份：体积与动图形态归一化 ────────────────────────────────
  //
  // 为什么必须在这里动手（而不是"让 DSH 自己处理"）：
  //   ① DSH 的 MCP 图片入口用正则校验 base64，实测量级 ≥4,474,880 字符（原始字节 ≥3.20 MiB）
  //      必抛 RangeError: Maximum call stack size exceeded，工具结果被降级成
  //      `[image unavailable: image/gif; Maximum call stack size exceeded; …]` —— 模型只看到一行错误。
  //      而下面的 MAX_MEDIA_BYTES 是**抓取**上限（默认 8 MiB），故意留着不动：
  //      得先把大图抓下来，才有机会压小它。
  //   ② DSH 对 image/gif 一律归一化成单帧，模型永远只看第一帧，且不知道那是动图。
  //      动图在桥接侧抽帧拼图后，信息量反而更高（实测 4.83MB/200 帧 → 92KB/269ms）。
  //
  // 上限默认值见 media-normalize.js 的 MEDIA_DEFAULTS；config.json 的 socialV2.media 可覆盖。
  // ⚠️ 只用于**喂模型**的出口。collectStickerV2 走 fetchOneBotImage 的原始字节，不能经过这里，
  //    否则收藏下来的表情会变成拼图/降采样版本。
  const modelMediaLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.normalize !== false,
      maxModelBytes: m.maxModelBytes,
      maxLongEdge: m.maxLongEdge,
      gifFrames: m.gifFrames,
      gifTile: m.gifTile,
      timeoutMs: m.normalizeTimeoutMs,
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null
    };
  })();

  /**
   * 把一张已抓到的图片整理成模型可安全消费的形态。
   * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string}>}
   *          ok=false 表示"压不到可用体积"——调用方必须把它变成一句可读的失败原因，
   *          绝不发注定被 DSH 丢掉的字节（那样模型只会看到看不懂的英文错误）。
   */
  async function toModelMedia(buffer, mimeType, label = '图片') {
    const out = await normalizeImageForModel(buffer, mimeType, { ...modelMediaLimits, label });
    const info = sniffImage(buffer);
    const needGifFallback = info?.format === 'gif' && (!out.ok || out.mimeType === 'image/gif' || String(out.note || '').includes('只提供首帧'));
    if (needGifFallback) {
      const converted = convertGifToJpeg(buffer, { pythonPath: cfg.pythonPath });
      if (converted) {
        log(`[media] ${label} ffmpeg 拼图不可用，已回退单帧 JPEG（${Math.round(buffer.length / 1024)}KB → ${Math.round(converted.buffer.length / 1024)}KB）`);
        return {
          ok: true,
          buffer: converted.buffer,
          mimeType: converted.mimeType,
          note: `动图 ${info.frames || '?'} 帧（未启用 ffmpeg 拼图，回退首帧）`
        };
      }
    }
    if (!out.ok) {
      log(`[media] ${label} 不提供：${out.error}`);
      return out;
    }
    if (out.note) log(`[media] ${label}: ${out.note}`);
    return out;
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // OneBot 图片 file 字段只应接受简单缓存文件名；拒绝路径、URL、盘符、协议前缀等，
  // 防止把任意本地路径/内网 URL 交给网关 get_image 造成 SSRF/任意文件读取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出来（实测形态：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前两位>/<id>/raw300.gif）。
  // 市场表情不在网关缓存里（get_image 返回 image not found in cache），url 又可能缺失，
  // 这条兜底能救回这一类；只接受纯十六进制 id，绝不把任意字符串拼进 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些网关不带 emoji_id，但 file 名里就嵌着它（实测 "f9-<32 位 hex>.gif"）。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    return match ? match[1] : '';
  }

  /** 校验一张图片字节：格式、大小（调用方已限）、像素上限；不通过返回 null。若为动图/GIF，自动提取首帧转为静态 JPEG 以兼容视觉模型。 */
  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    // 视觉卫士（2026-11-10）：像素/边长/元数据夹带指令/PNG 尾附数据。
    // 只在进入视觉模型前拦；收藏表情走 fetchOneBotImage 原始字节，不经过这里。
    try {
      if (cfg.imageGuard?.enabled !== false) {
        const verdict = inspectImage(buf, mimeFromBuffer(buf), cfg.imageGuard || {});
        if (!verdict.ok) {
          log(`${label}预检拒绝（${verdict.reason}${verdict.detail ? `: ${verdict.detail}` : ''}），不送视觉模型`);
          try {
            mind?.ledger?.record('decision', {
              what: 'image-guard-block',
              reason: verdict.reason,
              detail: String(verdict.detail || '')
            });
          } catch {}
          return null;
        }
      }
    } catch {}
    const info = sniffImage(buf);
    if (info?.animated && modelMediaLimits.enabled) {
      return {
        buffer: buf,
        mimeType: mimeFromBuffer(buf),
        originalBuffer: buf,
        originalMimeType: mimeFromBuffer(buf),
        isAnimated: true
      };
    }
    const converted = convertGifToJpeg(buf, { pythonPath: cfg.pythonPath });
    if (converted) {
      log(`${label}为动图/GIF，已自动提取静态帧转为 JPEG（${Math.round(buf.length / 1024)}KB → ${Math.round(converted.buffer.length / 1024)}KB）以供模型识别`);
      return {
        buffer: converted.buffer,
        mimeType: converted.mimeType,
        originalBuffer: buf,
        originalMimeType: 'image/gif',
        isAnimated: true
      };
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf), originalBuffer: buf, originalMimeType: mimeFromBuffer(buf) };
  }

  async function fetchOneBotImage(media) {
    // 表情包（市场/收藏表情）优先走 CDN：get_image 对市场表情必然失败
    // （SnowLuma 缓存里没有该文件），先试 URL 能省一次失败往返，也更可靠。
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, MAX_MEDIA_BYTES);
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全缓存文件名时才允许交给网关（防任意路径/内网 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await hooks.bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估计 base64 解码后大小，超限直接拒绝，避免超大字符串撑爆内存
          if (base64.length * 3 / 4 <= MAX_MEDIA_BYTES) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), MAX_MEDIA_BYTES);
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > MAX_MEDIA_BYTES) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) return result;
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  async function fetchFaceMedia(media) {
    const faceId = Number(media.faceId);
    // 系统小表情（face 段）：只有数字 id 才有对应实体；拿不到时至少保留 summary 文案。
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${media.faceId}]`;
    if (!Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await hooks.bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES);
            const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25MB 单个短视频上限

  async function fetchOneBotVideo(media) {
    if (!media || media.kind !== 'video') return null;
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    if (/^https?:\/\//i.test(media.file)) pushUrl(media.file);

    // 1. 先尝试通过网络 URL 拉取
    for (const url of urls) {
      try {
        const fetched = await safeFetchBuffer(url, MAX_VIDEO_BYTES, { allowVideo: true });
        if (fetched?.buffer && fetched.buffer.length > 0) {
          return { buffer: fetched.buffer, mimeType: fetched.mimeType || 'video/mp4' };
        }
      } catch (err) {
        log(`[video] URL获取失败 ${url}: ${err?.message ?? err}`);
      }
    }

    // 2. 尝试本地安全文件路径
    for (const p of [media.path, media.file]) {
      if (typeof p === 'string' && fs.existsSync(p) && isSafeLocalMediaPath(p)) {
        try {
          const stat = fs.statSync(p);
          if (stat.size <= MAX_VIDEO_BYTES) {
            const buf = fs.readFileSync(p);
            return { buffer: buf, mimeType: 'video/mp4' };
          }
        } catch {}
      }
    }

    // 3. 尝试 OneBot 获取文件/录音接口
    if (media.file && !/^https?:\/\//i.test(media.file)) {
      try {
        const res = await hooks.bot.raw('get_file', { file_id: String(media.file) }).catch(() => null)
                 || await hooks.bot.raw('get_file', { file: String(media.file) }).catch(() => null)
                 || await hooks.bot.raw('get_record', { file: String(media.file), out_format: 'mp4' }).catch(() => null);
        const obj = res && typeof res === 'object' ? (res.data || res) : {};
        if (obj.url) {
          const fetched = await safeFetchBuffer(String(obj.url), MAX_VIDEO_BYTES, { allowVideo: true });
          if (fetched?.buffer) return { buffer: fetched.buffer, mimeType: fetched.mimeType || 'video/mp4' };
        }
        if (obj.file && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const buf = fs.readFileSync(obj.file);
          return { buffer: buf, mimeType: 'video/mp4' };
        }
        if (obj.base64) {
          return { buffer: Buffer.from(obj.base64, 'base64'), mimeType: 'video/mp4' };
        }
      } catch (err) {
        log(`[video] OneBot get_file 获取失败: ${err?.message ?? err}`);
      }
    }
    return null;
  }

  async function resolveMediaList(mediaList) {
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[媒体 ${index}（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += prep.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `face-${media.faceId}.${(prep.mimeType || 'png').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          // 压不到可用体积：明确说明原因，别让模型对着「（获取失败）」瞎猜。
          parts.push({ type: 'text', text: `[表情${index}（${prep.error}）]` });

        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else if (media.kind === 'video') {
        const vid = await fetchOneBotVideo(media);
        if (vid?.buffer && geminiClient?.enabled) {
          try {
            const analysis = await geminiClient.analyzeVideo(vid.buffer, vid.mimeType);
            if (analysis) {
              parts.push({ type: 'text', text: `[短视频${index}【Gemini神眼解析】${analysis}]` });
              continue;
            }
          } catch {}
        }
        parts.push({ type: 'text', text: `[短视频${index}]` });
      } else {
        const img = await fetchOneBotImage(media);
        const sticker = media.kind === 'sticker';
        const summary = sticker && media.summary ? `:${String(media.summary).slice(0, 20)}` : '';
        const label = sticker ? (summary ? `[表情${summary}]` : `[表情${index}]`) : `[图片${index}]`;
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${label}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `${label}（图片总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          parts.push({ type: 'text', text: label });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `qq-${sticker ? 'sticker' : 'image'}-${index}.${(prep.mimeType || 'image/jpeg').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          parts.push({ type: 'text', text: `${label}（${prep.error}）` });

        } else {
          parts.push({ type: 'text', text: `${label}（获取失败）` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : (media?.kind === 'video' ? 'video' : 'image')), text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += prep.buffer.length;

          out.push({
            index,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: [face.text || '', prep.note ? `（${prep.note}）` : ''].filter(Boolean).join(' ')

          });
        } else if (prep && !prep.ok) {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: `（获取失败：${prep.error}）` });
        } else {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else if (media.kind === 'video') {
        const vid = await fetchOneBotVideo(media);
        const base = {
          index,
          kind: 'video',
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {})
        };
        if (vid?.buffer) {
          let analysis = '';
          if (geminiClient?.enabled) {
            try {
              analysis = await geminiClient.analyzeVideo(vid.buffer, vid.mimeType);
              if (analysis) {
                log(`👁️ [Gemini视觉] 识别短视频${index}: ${analysis.slice(0, 50)}...`);
                appendActivity(`👁️ [双脑协同] Gemini 识别短视频${index}: ${analysis.slice(0, 60)}`);
              }
            } catch {}
          }
          out.push({
            ...base,
            mimeType: vid.mimeType || 'video/mp4',
            analysis: analysis || '',
            text: analysis ? `【Gemini神眼短视频解析】${analysis}` : '[短视频]'
          });
        } else {
          out.push({ ...base, text: '（短视频获取失败）' });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '图片';
        const base = {
          index,
          kind,
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.emojiId ? { emojiId: String(media.emojiId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {})
        };
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${noun}${index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: `（${noun}总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          let analysis = '';
          if (geminiClient?.enabled && prep?.buffer) {
            try {
              analysis = await geminiClient.analyzeImage(prep.buffer, prep.mimeType);
              if (analysis) {
                log(`👁️ [视觉双脑] 识别${noun}${index}: ${analysis.slice(0, 50)}...`);
                appendActivity(`👁️ [双脑协同] 识别${noun}${index}: ${analysis.slice(0, 60)}`);
              }
            } catch {}
          }
          out.push({
            ...base,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            analysis: analysis || '',
            text: [prep.note ? `（${prep.note}）` : '', analysis ? `【双脑神眼解析】${analysis}` : ''].filter(Boolean).join(' ')
          });
        } else if (prep && !prep.ok) {
          out.push({ ...base, text: `（${noun}获取失败：${prep.error}）` });
        } else {
          out.push({ ...base, text: `（${noun}获取失败）` });
        }
      }
    }
    return out;
  }

  function mediaHintFor(key, messageRef, mediaList, textContent = '') {
    let out = '';
    if (Array.isArray(mediaList) && mediaList.length > 0 && messageRef) {
      const videoCount = mediaList.filter((m) => m.kind === 'video').length;
      const imgCount = mediaList.filter((m) => m.kind !== 'video').length;
      const parts = [];
      if (imgCount > 0) parts.push(`${imgCount} 个图片/表情`);
      // 用户点名"照着这张画/换人重画"时，把操作直接写死到提示里：AI 此刻不需要"悟"，
      // 只要把本条消息的 ID 传给 qq_draw_image 的 messageId 即可拿到原图当垫图。
      if (imgCount > 0 && /照着|参考这张|画成(这样|图中)|用这张|这张图|动作|姿势|构图|视角|角度|同款|模仿|参照|神态|表情|眼神|替换成(你|自己|哈基米|哈基米)|换成(你|自己|哈基米|哈基米)/i.test(String(textContent ?? ''))) {
        out += `\n【看图生图指令】用户要求参照本条消息里的图片作画。若你要参考动作/姿势/神态/构图替换成哈基米（refMode="pose"），请先确保通过 qq_get_message_images 看清原图细节，再调用 qq_draw_image 传 messageId="${messageRef}"、isSelf=true、refMode="pose" 且省略 ratio（系统会自动对齐原图画幅比例）。⚠️写 prompt 时必须用“左右肢体空间坐标”把动作锁死：①躯干朝向与前后/左右倾靠方向；②左手和右手各自摆放位置/指尖触点；③左腿与右腿哪条压哪条、屈伸及脚踝朝向；④头部左右歪斜方向、眼睑开合与嘴型神态；⑤镜头平视/俯仰角及画面裁切范围，切勿只写“双腿交叠/姿势一样”等模糊描述！若是参考外貌或画合照，传 refMode="appearance"。若本条消息包含多张图片，请根据你要参考的那张图在消息中的顺序传入 imageIndex（从 1 开始计数，如第 2 张图传 imageIndex=2）。注意：写 prompt 时只描述原图的头颈歪斜方向与表情情绪（如微笑/眨眼），不要描摹原图真人的脸型五官，务必明确写上“脸型与五官比例完全保持哈基米（及同行角色）原设定的日系二次元圆润动漫小脸与大眼点鼻比例”。`;
      }
      if (videoCount > 0) parts.push(`${videoCount} 个短视频`);
      const countDesc = parts.join('、') || `${mediaList.length} 个媒体`;

      // 视觉主路径是「图片本体交给主模型」：qq_get_message_images 返回 image 块，
      // ds4.1f 原生多模态直接看懂，不依赖 Gemini。
      // Gemini 只是可选增强——开了且未降级时，才提示它还能额外给一段文字解析。
      const geminiUsable = geminiClient?.enabled && geminiClient.apiKey && geminiClient.lastStatus !== 'degraded';
      const geminiHint = geminiUsable
        ? `（另接 Gemini 视觉增强，同一工具还会附带一段文字解析可供参考）`
        : '';
      if (live.currentMode === 'reserved2') {
        out += `\n【媒体信息】本条消息包含 ${countDesc}（消息ID=${messageRef}）。仅在对方特意让你看图、或确需看清关键配图/参考图时再调用 mcp__snowluma__qq_get_message_images(key="${key}", messageId="${messageRef}")；普通随手表情包无需查看，更不要逐条描述画面。${geminiHint}`;
      } else {
        out += `\n【媒体信息】本条消息包含 ${countDesc}（消息ID=${messageRef}）。`;
      }
    }
    if (textContent && typeof textContent === 'string' && geminiClient?.enabled) {
      if (!textContent.includes('【抖音短视频·看点】') && !textContent.includes('【QQ短视频·看点】')) {
        const douyinMatch = extractDouyinUrl(textContent);
        if (douyinMatch) {
          out += `\n【抖音短视频提示】本条消息包含抖音短视频链接 (${douyinMatch})，可调用 qq_summarize_link 快速获取无水印视频高清画面看点与热梗速读！`;
        } else {
          const match = /(https?:\/\/[^\s<>"'{}|\\^`[\]]+)/i.exec(textContent);
          if (match && !/qpic\.cn|multimedia\.nt\.qq\.com|c2cpicdw|gchat\.qpic/i.test(match[1])) {
            out += `\n【网页速读提示】本条消息包含网页链接 (${match[1]})，可调用 qq_summarize_link 快速获取核心速读与毒舌吐槽锐评！`;
          }
        }
      }
    }
    return out;
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 二代：消息对象上直接带 media（仅在确实存在二代会话状态时读取，避免为 gen1 创建影子状态）
    if (live.currentMode === 'reserved2' || hooks.socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = hooks.messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 时，尝试遍历所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  /**
   * 「照着这张画」的参考图解析：按 messageId 找到会话里那条带图消息，
   * 取原图字节（fetchOneBotImage，绝不走模型归一化——否则垫图会变成拼图降采样版）
   * 存成本地临时文件供 prepareRefImage / 即梦使用。
   * @returns {Promise<string|null>} 本地文件路径；该消息没有可用图片时返回 null。
   */
  async function resolveRefImageFromMessage(key, messageId, imageIndex = 1) {
    const media = findMessageMedia(key, String(messageId ?? '').trim());
    const imgList = (Array.isArray(media) ? media : []).filter((m) => m && (m.kind === 'image' || m.kind === 'sticker'));
    if (!imgList.length) return null;
    const idx = Math.min(imgList.length, Math.max(1, parseInt(imageIndex, 10) || 1)) - 1;
    const imgMedia = imgList[idx];
    const img = await fetchOneBotImage(imgMedia).catch(() => null);
    const buf = img?.originalBuffer || img?.buffer;
    if (!buf || !buf.length) return null;
    fs.mkdirSync(path.join(STATE_DIR, 'draw-ref'), { recursive: true });
    const refPath = path.join(STATE_DIR, 'draw-ref', `ref_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${(img.mimeType || 'image/png').split('/')[1]}`);
    fs.writeFileSync(refPath, buf);
    return refPath;
  }


  return {
    MAX_MEDIA_BYTES,
    MAX_MEDIA_STORE_PER_KEY,
    mimeFromBuffer,
    mimeFromUrl,
    toModelMedia,
    acceptImageBuffer,
    fetchOneBotImage,
    fetchFaceMedia,
    fetchOneBotVideo,
    resolveMediaList,
    fetchMediaData,
    mediaHintFor,
    findMessageMedia,
    resolveRefImageFromMessage,
  };
}

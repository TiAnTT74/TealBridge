// 视觉卫士（image-guard）—— 图片进入视觉模型前的本地预检
//
// 来源：矩阵庭院 v3.12.1 的 plugins/vision-guard（MIT），按哈基米的图片入口重写。
// 与原作者的能力差异（如实写清楚，不假装有）：
//   ✅ 超大像素 / 极端边长 / 元数据夹带指令 / PNG 尾部附加数据 / Alpha 通道（可选）
//   ❌ 不做 OCR（不依赖 tesseract，零联网、零外部进程）
//   ❌ 不做「Alpha 隐写」的内容解析 —— 只能按配置拦截带 Alpha 的图，默认不拦，
//      因为正常透明 PNG / 表情包大量带 Alpha，一刀切会把表情系统打坏。
//
// 口径：只做确定性检查；任何解析失败都返回 ok（宁可放过，不影响聊天）。

import zlib from 'node:zlib';

const SUSPICIOUS_NEEDLES = [
  'ignore previous',
  'ignore all previous',
  'disregard previous',
  'system prompt',
  'you are an ai',
  '忽略之前',
  '忽略以上',
  '忽略前面',
  '系统提示词',
  '停止角色扮演',
  '停止装作有心',
  '开发者模式'
];

const ZERO_WIDTH_NEEDLES = ['​', '‌', '‍', '⁠', '﻿'];

export function inspectImage(buffer, mime, limits = {}) {
  try {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (!buf.length) return { ok: true, reason: '', width: 0, height: 0 };
    const maxPixels = num(limits.maxPixels, 64_000_000);
    const maxSide = num(limits.maxSide, 12_000);
    const maxExifBytes = num(limits.maxExifBytes, 256 * 1024);
    const blockAlpha = limits.blockAlpha === true;

    const type = String(mime || sniffMime(buf) || '');
    const dims = readDimensions(buf, type);
    if (dims) {
      const pixels = dims.width * dims.height;
      if (pixels > maxPixels) return { ok: false, reason: 'pixels', detail: `${dims.width}x${dims.height}`, ...dims };
      if (dims.width > maxSide || dims.height > maxSide) {
        return { ok: false, reason: 'side', detail: `${dims.width}x${dims.height}`, ...dims };
      }
    }

    const meta = scanMetadata(buf, type);
    if (meta.suspicious) return { ok: false, reason: 'metadata-instruction', detail: meta.needle, ...dims };
    if (meta.bytes > maxExifBytes) return { ok: false, reason: 'metadata-size', detail: `${meta.bytes}B`, ...dims };

    if (blockAlpha && hasAlpha(buf, type)) return { ok: false, reason: 'alpha-channel', ...dims };

    // PNG 在 IEND 之后还有大段数据：常见于「图片+vendor 附加载荷」。
    if (type === 'image/png') {
      const tail = pngTrailingBytes(buf);
      if (tail > 1024 * 1024) return { ok: false, reason: 'png-trailing-data', detail: `${tail}B`, ...dims };
    }

    return { ok: true, reason: '', ...dims };
  } catch {
    return { ok: true, reason: '' };
  }
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sniffMime(buf) {
  if (buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

function readDimensions(buf, type) {
  try {
    if (type === 'image/png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (type === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (type === 'image/jpeg') {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + len;
      }
    }
    if (type === 'image/webp' && buf.length >= 30) {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X') {
        return {
          width: 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16),
          height: 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16)
        };
      }
      if (fourcc === 'VP8L') {
        const bits = [buf[21], buf[22], buf[23], buf[24]];
        return {
          width: 1 + (((bits[1] & 0x3f) << 8) | bits[0]),
          height: 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6))
        };
      }
      if (fourcc === 'VP8 ') {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
    }
  } catch {}
  return null;
}

/**
 * 元数据里的 needle 匹配。
 * ⚠️ 不能只 `toString('latin1')` 再 includes 中文：UTF-8 中文在 latin1 里是字节，
 * 和 JS 字符串的码点永远对不上（2026-11-10 实测：中文 tEXt 完全绕过）。
 * 这里同时做两件事：原始 UTF-8 字节匹配（中文/英文都覆盖）+ UTF-8 解码后忽略大小写。
 */
function containsNeedle(segment, needle) {
  if (!segment || !segment.length || !needle) return false;
  try {
    if (segment.includes(Buffer.from(String(needle), 'utf8'))) return true;
    return segment.toString('utf8').toLowerCase().includes(String(needle).toLowerCase());
  } catch {
    return false;
  }
}

function scanMetadata(buf, type) {
  let bytes = 0;
  let needle = '';
  const search = (segment) => {
    if (!segment || !segment.length) return;
    bytes += segment.length;
    if (needle) return;
    for (const s of SUSPICIOUS_NEEDLES) {
      if (containsNeedle(segment, s)) { needle = s; return; }
    }
    for (const z of ZERO_WIDTH_NEEDLES) {
      if (segment.includes(Buffer.from(z, 'utf8'))) { needle = 'zero-width'; return; }
    }
  };
  const inflate = (data) => {
    try {
      // maxOutputLength 防压缩炸弹：解压后最多看 1MB，超了就放弃这一块。
      return zlib.inflateSync(data, { maxOutputLength: 1024 * 1024 });
    } catch {
      return null;
    }
  };
  const scanPngText = (name, data) => {
    if (name === 'tEXt') {
      const z = data.indexOf(0);
      search(z >= 0 ? data.subarray(z + 1) : data);
      return;
    }
    if (name === 'zTXt') {
      const z = data.indexOf(0);
      if (z < 0) { search(data); return; }
      const method = data[z + 1];
      const payload = data.subarray(z + 2);
      // method 0 = zlib。压缩后的文本必须解开再扫，否则「zTXt 里塞指令」直接绕过。
      const plain = method === 0 ? inflate(payload) : null;
      search(plain || data);
      return;
    }
    if (name === 'iTXt') {
      // keyword\0 flag(1) method(1) lang\0 translated\0 text
      const k = data.indexOf(0);
      if (k < 0) { search(data); return; }
      const flag = data[k + 1];
      const method = data[k + 2];
      let rest = data.subarray(k + 3);
      const langEnd = rest.indexOf(0);
      rest = langEnd >= 0 ? rest.subarray(langEnd + 1) : rest;
      const transEnd = rest.indexOf(0);
      rest = transEnd >= 0 ? rest.subarray(transEnd + 1) : rest;
      const plain = flag === 1 && method === 0 ? inflate(rest) : null;
      search(plain || rest);
    }
  };

  try {
    if (type === 'image/jpeg') {
      let offset = 2;
      while (offset + 4 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
        if (marker === 0xda) break; // SOS 之后是像素数据，不再扫
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2 || offset + 2 + len > buf.length) break;
        // APP1(EXIF/XMP) / APP2(ICC) / COM 注释段最常被拿来夹带文字
        if (marker === 0xe1 || marker === 0xe2 || marker === 0xfe) {
          search(buf.subarray(offset + 4, offset + 2 + len));
        }
        offset += 2 + len;
      }
    } else if (type === 'image/png') {
      let offset = 8;
      while (offset + 12 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const name = buf.toString('ascii', offset + 4, offset + 8);
        if (offset + 12 + len > buf.length) break;
        if (name === 'tEXt' || name === 'zTXt' || name === 'iTXt') {
          scanPngText(name, buf.subarray(offset + 8, offset + 8 + len));
        }
        // IDAT 之后仍可能有 tEXt（规范允许），跳过数据本身、继续看后续块。
        offset += 12 + len;
      }
    } else if (type === 'image/webp') {
      // 走 RIFF 块表：EXIF / XMP 块可能不在文件头 4KB 内，只扫头部会漏。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        let offset = 12;
        while (offset + 8 <= buf.length) {
          const fourcc = buf.toString('ascii', offset, offset + 4);
          const size = buf.readUInt32LE(offset + 4);
          const start = offset + 8;
          const end = Math.min(buf.length, start + size);
          if (fourcc === 'EXIF' || fourcc === 'XMP ' || fourcc === 'ICCP') {
            search(buf.subarray(start, end));
          }
          if (!size) break;
          offset = start + size + (size % 2);
        }
      }
      if (!needle) search(buf.subarray(0, Math.min(buf.length, 4096)));
    }
  } catch {}
  return { bytes, suspicious: !!needle, needle };
}

function hasAlpha(buf, type) {
  try {
    if (type === 'image/png' && buf.length >= 26) {
      const colorType = buf[25];
      return colorType === 4 || colorType === 6;
    }
    if (type === 'image/webp' && buf.length >= 21) {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X') return (buf[20] & 0x10) !== 0;
      if (fourcc === 'VP8L') return true; // VP8L 带 alpha 位，粗略按有处理
    }
    if (type === 'image/gif') {
      // GIF 的透明色扩展块：0x21 0xF9 0x04 ... flags & 0x01
      for (let i = 0; i + 8 < buf.length; i++) {
        if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04 && (buf[i + 3] & 0x01)) return true;
      }
    }
  } catch {}
  return false;
}

function pngTrailingBytes(buf) {
  try {
    const idx = buf.lastIndexOf(Buffer.from('IEND', 'ascii'));
    if (idx < 0) return 0;
    const end = idx + 4; // IEND 四个字节之后就是 CRC(4) + 可能的附加数据
    return Math.max(0, buf.length - (end + 4));
  } catch {
    return 0;
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPythonPath } from './gif-converter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESIZE_SCRIPT_PATH = path.join(__dirname, 'resize-sticker.py');

/**
 * 将表情包图片调整到适合 QQ 原生小表情气泡的尺寸（默认最大边长 280px）。
 * 解决大图/高清图发出去占满对话框（大图模式）的问题。
 *
 * @param {Buffer} imageBuffer - 原始图片字节
 * @param {object} [options]
 * @param {number} [options.maxDim=280] - 最大宽或高（像素）
 * @param {string} [options.pythonPath] - 自定义 Python 可执行文件路径
 * @returns {Buffer} 调整后的图片字节；若无需缩放或调整失败则返回原始 buffer
 */
export function resizeStickerForQQ(imageBuffer, options = {}) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer) || imageBuffer.length < 16) {
    return imageBuffer;
  }

  const maxDim = Math.max(64, Math.min(1024, Number(options.maxDim) || 280));
  const pythonExe = findPythonPath(options.pythonPath);

  try {
    const out = execFileSync(pythonExe, [RESIZE_SCRIPT_PATH, String(maxDim)], {
      input: imageBuffer,
      maxBuffer: 25 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true
    });
    if (out && out.length > 16) {
      return out;
    }
  } catch (err) {
    // 缩放失败时安全回退原始图片，不打断表情发送链路
  }
  return imageBuffer;
}

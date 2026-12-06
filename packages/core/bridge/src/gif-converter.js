import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT_PATH = path.join(__dirname, 'convert-gif.py');

let cachedPythonPath = null;

export function findPythonPath(configuredPath) {
  if (cachedPythonPath) return cachedPythonPath;
  const candidates = [
    configuredPath,
    path.resolve(process.execPath, '../../../python/python.exe'),
    '.\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\python\\python.exe',
    'python.exe',
    'python3.exe',
    'python'
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (path.isAbsolute(p) && fs.existsSync(p)) {
        cachedPythonPath = p;
        return p;
      }
    } catch {}
  }
  cachedPythonPath = candidates[0] || 'python';
  return cachedPythonPath;
}

/**
 * 将 GIF 动图/表情提取第一帧并转为优化后的 JPEG 静态图。
 * 解决大模型与网关无法接收动图、大图超时报错（upstream stream failed mid-flight）的问题。
 *
 * @param {Buffer} gifBuffer - 原始图片字节
 * @param {object} [options] - 配置选项（如 pythonPath）
 * @returns {{ buffer: Buffer, mimeType: string } | null} 成功返回 JPEG，不是 GIF 或转换失败返回 null
 */
export function convertGifToJpeg(gifBuffer, options = {}) {
  if (!gifBuffer || gifBuffer.length < 12) return null;
  const isGif = gifBuffer.toString('ascii', 0, 6) === 'GIF87a' || gifBuffer.toString('ascii', 0, 6) === 'GIF89a';
  if (!isGif) return null;

  const pythonExe = findPythonPath(options.pythonPath);
  try {
    const out = execFileSync(pythonExe, [SCRIPT_PATH], {
      input: gifBuffer,
      maxBuffer: 50 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true
    });
    if (out && out.length > 4 && out[0] === 0xff && out[1] === 0xd8) {
      return { buffer: out, mimeType: 'image/jpeg' };
    }
  } catch (err) {
    // 转换出错返回 null，由调用方回退原图
  }
  return null;
}

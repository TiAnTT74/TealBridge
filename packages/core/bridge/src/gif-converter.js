import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT_PATH = path.join(__dirname, 'convert-gif.py');

let cachedPythonPath = null;

export function findPythonPath(configuredPath) {
  if (cachedPythonPath) return cachedPythonPath;
  const candidates = [
    configuredPath,
    process.env.PYTHON_PATH,
    path.resolve(process.execPath, '../../../python/python.exe'),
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

/**
 * 异步版本：在子进程中将 GIF 提取首帧转为 JPEG，避免阻塞 Node.js 主事件循环。
 * 供 async 路径（如 toModelMedia）优先调用。
 */
export function convertGifToJpegAsync(gifBuffer, options = {}) {
  if (!gifBuffer || gifBuffer.length < 12) return Promise.resolve(null);
  const isGif = gifBuffer.toString('ascii', 0, 6) === 'GIF87a' || gifBuffer.toString('ascii', 0, 6) === 'GIF89a';
  if (!isGif) return Promise.resolve(null);

  const pythonExe = findPythonPath(options.pythonPath);
  return new Promise((resolve) => {
    const child = execFile(pythonExe, [SCRIPT_PATH], {
      encoding: 'buffer',
      maxBuffer: 50 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true
    }, (err, stdout) => {
      if (!err && stdout && stdout.length > 4 && stdout[0] === 0xff && stdout[1] === 0xd8) {
        resolve({ buffer: stdout, mimeType: 'image/jpeg' });
        return;
      }
      resolve(null);
    });
    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(gifBuffer);
    } catch {
      resolve(null);
    }
  });
}

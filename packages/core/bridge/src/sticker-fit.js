// 收藏表情「上传前」的体积适配。
//
// 为什么单独一层：SnowLuma 的 add_custom_face 会把整张图一次性 POST 到腾讯图片中转
// （htdata3.qq.com 的 /cgi-bin/httpconn）。实测这条通道对 4 MiB 整帧**硬性断链**：
// 4,194,304 字节返回 200，4,194,305 字节服务器直接 RST，上层只看到 `fetch failed`。
// 而群友发的动图表情常常 5~8 MB，于是收藏必失败，错误信息还完全看不出原因。
//
// 与 media-normalize.js 的区别（两者不可混用）：
//   · media-normalize 给**模型看**，动图会被抽帧拼成一张网格图 → 收藏下来就成拼图了；
//   · 这里给**QQ 存**，必须保住动图本身，所以只会降分辨率/帧率后重新编码成 GIF。
// 压不下去就明确拒绝，绝不发注定被断链的字节。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { sniffImage } from './media-normalize.js';
import { resolveFfmpeg } from './voice-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 默认上限：4 MiB 减去 64 KiB，留给协议头与 highway 帧壳（9 字节头 + 头长度 + 1 字节尾）。 */
export const STICKER_UPLOAD_MAX_BYTES = 4 * 1024 * 1024 - 64 * 1024;

const TIMEOUT_MS = 25000;

/** 跑一次 ffmpeg：输入输出都走文件，stdio 全 ignore（受限沙箱里 pipe 会 EPERM，见 voice-core 说明）。 */
function runFfmpeg(ffmpeg, args, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}` });
      return;
    }
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    child.on('error', (error) => settle({ ok: false, error: `ffmpeg 不可用：${error?.message ?? error}` }));
    child.on('close', (code) => settle(code === 0 ? { ok: true } : { ok: false, error: `ffmpeg 退出码 ${code}` }));
  });
}

function makeWorkspace(tmpDir) {
  const base = tmpDir ? path.resolve(tmpDir) : path.join(ROOT, 'data', 'temp-sticker');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'fit-'));
}

function readIfExists(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    return fs.readFileSync(file);
  } catch { return null; }
}

/** 按长边求等比缩放后的宽高（高取偶数，GIF/JPEG 编码器都更稳）。纯函数。 */
function scaleTo(info, edge) {
  const longEdge = Math.max(info.width, info.height);
  const width = Math.max(2, Math.min(info.width, Math.round(info.width * (edge / longEdge)))) & ~1;
  const height = Math.max(2, Math.min(info.height, Math.round(info.height * (edge / longEdge)))) & ~1;
  return { width, height };
}

/**
 * 把一张图压到上传上限以内。
 *
 * @param {Buffer} buffer 原始图片字节
 * @param {object} [options]
 * @param {number} [options.maxBytes]   目标上限（默认 STICKER_UPLOAD_MAX_BYTES）
 * @param {string} [options.ffmpegPath] ffmpeg 路径
 * @param {string} [options.tmpDir]     临时目录（默认 data/temp-sticker）
 * @param {string} [options.label]      日志用称呼
 * @returns {Promise<{ok:boolean, buffer?:Buffer, note?:string, error?:string}>}
 */
export async function fitStickerForUpload(buffer, options = {}) {
  const label = options.label || '表情';
  const bytes = Buffer.isBuffer(buffer) ? buffer.length : 0;
  if (!bytes) return { ok: false, error: `${label}字节为空` };

  const rawLimit = Number(options.maxBytes);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(STICKER_UPLOAD_MAX_BYTES, Math.max(256 * 1024, Math.round(rawLimit)))
    : STICKER_UPLOAD_MAX_BYTES;
  if (bytes <= limit) return { ok: true, buffer, note: '' };

  const sizeText = `${(bytes / 1024 / 1024).toFixed(2)}MB`;
  const info = sniffImage(buffer);
  if (!info) {
    return { ok: false, error: `${label} ${sizeText} 超过 4MB 上传上限，且图片格式无法识别，无法自动压缩` };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: options.ffmpegPath ?? null });
  const dir = makeWorkspace(options.tmpDir);
  const inExt = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
  const inFile = path.join(dir, `in${inExt}`);
  let lastError = '';

  try {
    fs.writeFileSync(inFile, buffer);

    if (info.animated) {
      // 动图：降尺寸 + 降帧率后重新编码成 GIF（保住动画，不做抽帧拼图）。
      const durationMs = info.durationMs > 0 ? info.durationMs : info.frames * 100;
      const srcFps = Math.max(1, Math.round(info.frames / Math.max(0.2, durationMs / 1000)));
      const srcEdge = Math.max(info.width, info.height);
      const plans = [
        { edge: Math.min(srcEdge, 320), fps: Math.min(15, srcFps) },
        { edge: Math.min(srcEdge, 240), fps: Math.min(12, srcFps) },
        { edge: Math.min(srcEdge, 180), fps: Math.min(10, srcFps) },
        { edge: Math.min(srcEdge, 140), fps: Math.min(8, srcFps) }
      ];
      for (const plan of plans) {
        const fps = Math.max(4, plan.fps);
        const { width, height } = scaleTo(info, plan.edge);
        const outFile = path.join(dir, `out-${width}-${fps}.gif`);
        const filter = `[0:v]fps=${fps},scale=${width}:${height}:flags=lanczos,split[a][b];` +
          '[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5[out]';
        const run = await runFfmpeg(ffmpeg, [
          '-v', 'error', '-y', '-i', inFile,
          '-filter_complex', filter, '-map', '[out]', '-loop', '0', outFile
        ], options.timeoutMs);
        if (!run.ok) { lastError = run.error; continue; }
        const out = readIfExists(outFile);
        if (out && out.length <= limit) {
          return {
            ok: true,
            buffer: out,
            note: `收藏表情 ${sizeText}（${info.width}×${info.height} ${info.frames}帧）超过 4MB 上传上限，` +
              `已压成 ${width}×${height} ${fps}fps ${(out.length / 1024 / 1024).toFixed(2)}MB`
          };
        }
        lastError = out ? '压缩后仍超限' : '压缩输出为空';
      }
    } else {
      // 静态图：降尺寸 + 降质量（有 alpha 转 PNG，否则转 JPEG 省得多）。
      const outExt = info.alpha ? '.png' : '.jpg';
      const srcEdge = Math.max(info.width, info.height);
      const plans = [
        { edge: Math.min(srcEdge, 720), quality: 4 },
        { edge: Math.min(srcEdge, 480), quality: 7 },
        { edge: Math.min(srcEdge, 320), quality: 10 },
        { edge: Math.min(srcEdge, 200), quality: 14 }
      ];
      for (const plan of plans) {
        const { width, height } = scaleTo(info, plan.edge);
        const outFile = path.join(dir, `out-${width}${outExt}`);
        const args = ['-v', 'error', '-y', '-i', inFile, '-vf', `scale=${width}:${height}:flags=lanczos`];
        if (outExt === '.jpg') args.push('-q:v', String(plan.quality));
        args.push(outFile);
        const run = await runFfmpeg(ffmpeg, args, options.timeoutMs);
        if (!run.ok) { lastError = run.error; continue; }
        const out = readIfExists(outFile);
        if (out && out.length <= limit) {
          return {
            ok: true,
            buffer: out,
            note: `收藏表情 ${sizeText}（${info.width}×${info.height}）超过 4MB 上传上限，` +
              `已压成 ${width}×${height} ${(out.length / 1024).toFixed(0)}KB`
          };
        }
        lastError = out ? '压缩后仍超限' : '压缩输出为空';
      }
    }
    return { ok: false, error: `${label} ${sizeText} 超过 4MB 上传上限，压缩后仍超限（${lastError}）` };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** 判断一次 add_custom_face 的失败像不像「网络抖了一下」（值得重试）。 */
export function isTransientUploadError(error) {
  const text = String(error?.message ?? error ?? '');
  return /fetch failed|timed out|timeout|ECONNRESET|EPIPE|socket|network|closed/i.test(text);
}

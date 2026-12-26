// src/mind/bio-pacing.js
// 0-Token Ex-Gaussian（外高斯右偏分布）多气泡打字节奏引擎
// 原理：人类敲字发送间隔 = 高斯核心(μ, σ) + 指数右偏长尾(τ)，并随字数、困意与起床气自然拉伸。

function clamp(v, min, max) {
  return Math.min(Math.max(Number(v) || 0, min), max);
}

/** Box-Muller 标准正态采样 N(0, 1) */
function sampleGaussian(rng = Math.random) {
  let u1 = 0;
  let tries = 0;
  while (u1 <= 1e-12 && tries < 8) { u1 = Number(rng()); tries += 1; }
  if (!(u1 > 1e-12 && u1 <= 1)) u1 = 0.5;
  const u2 = Number(rng());
  const safeU2 = Number.isFinite(u2) ? u2 : 0.5;
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * safeU2);
}

/** 指数分布采样 Exp(mean = tau) */
function sampleExponential(tau, rng = Math.random) {
  if (!(tau > 0)) return 0;
  let u = 0;
  let tries = 0;
  while (u <= 1e-12 && tries < 8) { u = Number(rng()); tries += 1; }
  if (!(u > 1e-12 && u <= 1)) u = 0.5;
  return -tau * Math.log(u);
}

/**
 * 计算一条气泡发出后到下一条气泡之间的拟人停顿（毫秒）。
 * @param {object} opts
 * @param {number} [opts.charLen=12] 下一条（或当前条）文字长度
 * @param {number} [opts.fatigue=0.1] 疲劳度 0~1（来自 LifeEngine）
 * @param {number} [opts.inertia=0] 起床气/睡眠惯性 0~1
 * @param {number} [opts.minMs=400] 下限
 * @param {number} [opts.maxMs=4500] 上限
 * @param {Function} [opts.rng=Math.random] 随机数源（便于单测确定性验证）
 */
export function computeExGaussianBubbleDelayMs({
  charLen = 12,
  fatigue = 0.1,
  inertia = 0,
  minMs = 400,
  maxMs = 4500,
  rng = Math.random,
} = {}) {
  const len = Math.max(1, Math.min(180, Number(charLen) || 1));
  const sleepiness = clamp(Number(fatigue) || 0, 0, 1) * 0.75 + clamp(Number(inertia) || 0, 0, 1) * 0.5;
  const paceScale = 1 + sleepiness * 0.65; // 犯困或刚被叫醒时自然变慢最多 ~1.65x

  // 高斯均值 μ：基础起手 480ms + 字数阅读/打字耗时
  const mu = (480 + Math.min(len, 60) * 26) * paceScale;
  const sigma = (140 + Math.min(len, 40) * 4) * paceScale;
  // 指数长尾 τ：模拟真人突然停一下想措辞的右偏停顿
  const tau = (260 + sleepiness * 420);

  const raw = mu + sigma * sampleGaussian(rng) + sampleExponential(tau, rng);
  const lo = Math.max(150, Number(minMs) || 400);
  const hi = Math.max(lo, Number(maxMs) || 4500);
  return Math.round(clamp(raw, lo, hi));
}

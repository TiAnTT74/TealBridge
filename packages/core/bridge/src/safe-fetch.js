// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { pipeline, Writable } from 'node:stream';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

function isClashFakeIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  if (!family || h.includes('%')) return false;
  if (family === 6) {
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) h = embedded;
    else {
      const m = h.match(/^fc00:([0-9a-f]{1,4}):/i);
      return Boolean(m && parseInt(m[1], 16) < 0x4000);
    }
  }
  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
  }
  return false;
}

function queryDoHOnce(dohIp, hostname, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(list);
    };
    const timer = setTimeout(() => {
      finish(new Error(`DoH 超时(${dohIp})`));
      req?.destroy();
    }, timeoutMs);
    let req;
    try {
      req = https.request({
        hostname: dohIp,
        port: 443,
        path: `/resolve?name=${encodeURIComponent(hostname)}&type=1`,
        method: 'GET',
        headers: { accept: 'application/dns-json' },
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (res) => {
        if ((res.statusCode || 0) !== 200) {
          res.resume();
          finish(new Error(`DoH HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > 65536) {
            res.destroy();
            finish(new Error('DoH 响应过大'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const answers = Array.isArray(data?.Answer) ? data.Answer : [];
            const ips = [];
            for (const ans of answers) {
              const addr = String(ans?.data || '').trim();
              if (Number(ans?.type) === 1 && net.isIP(addr) === 4 && !ips.includes(addr)) {
                ips.push(addr);
              }
            }
            finish(null, ips);
          } catch (e) {
            finish(e);
          }
        });
        res.on('error', (e) => finish(e));
      });
      req.on('error', (e) => finish(e));
      req.end();
    } catch (e) {
      finish(e);
    }
  });
}

/** 仅当系统 DNS 被 Clash/TUN Fake-IP (198.18.0.0/15) 劫持时，改用公网 DoH（直连 IP）取回真实公网 IP。 */
export async function resolveViaDoH(hostname) {
  for (const dohIp of ['223.5.5.5', '1.12.12.12']) {
    try {
      const ips = await queryDoHOnce(dohIp, hostname, 2500);
      if (ips.length > 0) return ips;
    } catch {}
  }
  return [];
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  const hasBlocked = addresses.some(({ address }) => isPrivateIp(address));
  if (hasBlocked) {
    // 若系统 DNS 全量返回 Clash/TUN Fake-IP (198.18.0.0/15 或 fc00::/18)，
    // 通过直连公网 DoH 复核真实 A 记录后再逐一经过 isPrivateIp 黑名单检查（不放松 SSRF 防线）。
    if (addresses.every(({ address }) => isClashFakeIp(address))) {
      const dohIps = await resolveViaDoH(h);
      if (dohIps.length > 0 && dohIps.every((addr) => !isPrivateIp(addr))) {
        return dohIps;
      }
    }
    throw new Error('域名解析到内网/本机地址，已阻止');
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}

const REQUEST_TIMEOUT_MS = 20000;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// 解压后正文的硬上限。作用面是**压缩炸弹**：limit 之类的字符限额算在解压**后**，
// 但解压过程本身可能瞬间产出几个 GB（一个 1 MB 的 gzip 能膨胀到 1000 倍）。
// 所以在流式解压时再叠一道字节闸，超了立刻断开，绝不把内存交给攻击者。
const DECOMPRESSED_MAX_BYTES = 8 * 1024 * 1024;

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

/**
 * 按 content-encoding 造一个解压流。
 *
 * 为什么必须有这一步：服务端回了 `content-encoding: gzip` 时，socket 里拿到的是
 * **压缩后的二进制**。本文件此前把响应体一律当 UTF-8 解码，于是 B 站/知乎这类站点
 * 返回的 gzip 流被当成文本 → 拿到一串乱码（首字节 1f 8b 08 就是 gzip 魔数），
 * 标题/正文全部丢失。见 issue「哈基米读取不到 B 站链接：这链接我点开是一片乱码」。
 *
 * @returns 解压流；encoding 为空或 identity 时返回 null（正文就是明文）。
 * @throws  不支持的编码（如 zstd）：宁可明确报错，也不要把压缩字节当文本喂出去。
 */
function decompressorFor(contentEncoding) {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return null;
  // 多段编码（如 "gzip, br"）按相反顺序解，这里只认最常见的单段形式；
  // 出现多段说明不是我们主动要求的结果（我们只声明 gzip/deflate/br），按不认识的编码处理。
  switch (enc) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      throw new Error(`不支持的 Content-Encoding：${enc}`);
  }
}

/**
 * 把响应流（可能带压缩）解成**解压后的字节**，带上限保护。
 *
 * 用 pipeline 而不是手动 on('data') 转接，是为了让解压流的 error 事件有归属：
 * 手工 `readable.pipe(gunzip)` 时 gunzip 出错会变成**未捕获异常**直接带走进程
 * （本文件是被桥接和 MCP server 共用的热路径，绝对不能抛到顶层）。
 */
export function decodeBodyStream(res, decompressor, byteLimit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    // 收集器：pipeline 把解压（或原始）字节写进来。用 Writable 而不是在 pipeline
    // 回调里累加，是因为 pipeline(source, asyncFn) 会把**流对象**本身当第一块数据传进来。
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > byteLimit) {
          const error = new Error(`响应体解压后超过大小限制（${byteLimit} 字节）`);
          error.code = 'ETOOLARGE';
          res._tooLargeError = error;
          callback(error);
          return;
        }
        chunks.push(chunk);
        callback();
      },
    });
    const streams = decompressor ? [res, decompressor, sink] : [res, sink];
    pipeline(streams, (error) => {
      // 无论成败都要把源头关掉，避免残留连接把 keep-alive 池占满。
      decompressor?.destroy();
      res.destroy();
      if (error) {
        reject(res._tooLargeError || error);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}


/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS）。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 */
function attemptOnce(url, address, limit, binary, budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      fail(error, true);
      req?.destroy(error);
      response?.destroy();
    }, budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          host: url.host,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          // 只对文本正文声明压缩；图片/视频等二进制**不要**压缩（本文件不解压 binary 分支）。
          // 不回退到「不发送」是因为 Node 的 http 客户端在缺省时也**不会**自动解压：
          // 只要服务端选择压缩（B站/知乎/大量现代站点会），旧代码就会把压缩流当文本读成乱码。
          ...(binary ? {} : { 'accept-encoding': 'gzip, deflate, br' }),
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: budgetMs,
      }, (res) => {
        response = res;
        res.on('error', (error) => {
          const err = res._tooLargeError || error;
          const isTooLarge = err?.code === 'ETOOLARGE';
          fail(err, !isTooLarge);
        });
        res.on('aborted', () => {
          if (res._tooLargeError) fail(res._tooLargeError, false);
          else fail(new Error('响应体读取中断'), true);
        });
        res.on('close', () => {
          if (res._tooLargeError) fail(res._tooLargeError, false);
          else if (!res.complete) fail(new Error('响应体读取中断'), true);
        });
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        // ── 正文解码 ────────────────────────────────────────────────────────
        // 文本分支先按 content-encoding 解压，再按 UTF-8 解码（压缩流直接当文本读 = 乱码）。
        // 二进制分支（图片/视频）不参与解压：它们本来就不压缩，且带签名校验，
        // 中间插一层解压只会破坏字节。
        let decompressor = null;
        if (!binary) {
          try {
            decompressor = decompressorFor(res.headers['content-encoding']);
          } catch (error) {
            // 不认识的编码是策略性失败（换地址也还是同一个编码），不重试。
            fail(error, false);
            res.destroy();
            return;
          }
        }
        const byteLimit = binary ? limit : DECOMPRESSED_MAX_BYTES;
        decodeBodyStream(res, decompressor, byteLimit).then((buffer) => {
          if (settled) return;
          if (binary) {
            done({ statusCode, buffer });
            return;
          }
          // 解压后的明文再按字符上限截断（limit 是**字符**数，不是字节数）。
          const text = buffer.toString('utf8');
          const points = Array.from(text);
          const body = points.length > limit ? points.slice(0, limit).join('') : text;
          done({ statusCode, body, truncated: points.length > limit });
        }, (error) => {
          if (settled) return;
          // 解压/读取阶段的失败：超限属于策略性拒绝，其余（截断、连接中断）可换地址重试。
          if (error?.code === 'ETOOLARGE') fail(error, false);
          else fail(error, true);
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个 20 秒总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有地址都失败时抛最后一个错误（保留原始错误文案，便于日志排查）。
 */
async function requestOnce(url, addresses, limit, binary = false) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = list.length === 1
      ? REQUEST_TIMEOUT_MS
      : Math.min(ATTEMPT_TIMEOUT_MS, remaining);
    const outcome = await attemptOnce(url, list[i], limit, binary, budget);
    if (outcome.ok) return outcome.result;
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

export async function safeFetch(urlString, maxChars = 50000) {
  validateLimit(maxChars, 'maxChars');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/** 仅接受常见视频格式：MP4/MOV/WebM/MKV/AVI/FLV。 */
export function looksLikeVideoBuffer(buf) {
  if (!buf || buf.length < 8) return false;
  // MP4 / MOV: 'ftyp' at offset 4
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return true;
  // WEBM / MKV: 0x1A 0x45 0xDF 0xA3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  // AVI: RIFF .... AVI 
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') return true;
  // FLV: FLV
  if (buf.toString('ascii', 0, 3) === 'FLV') return true;
  // MPEG transport stream: 0x47
  if (buf[0] === 0x47) return true;
  return false;
}

/** 抓取媒体字节并返回 Buffer（带 SSRF 防护，默认校验图片；可通过 options.allowVideo 允许视频）。 */
export async function safeFetchBuffer(urlString, maxBytes = 25 * 1024 * 1024, options = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const allowVideo = options?.allowVideo === true;
  const checkImage = typeof options === 'boolean' ? options : (options?.checkImage !== false);
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`媒体抓取失败：HTTP ${result.statusCode}`);
    }
    if (checkImage) {
      const isImg = looksLikeImageBuffer(result.buffer);
      const isVid = allowVideo && looksLikeVideoBuffer(result.buffer);
      if (!isImg && !isVid) {
        throw new Error(allowVideo ? `抓取内容不是有效媒体（图片/视频）` : `抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
      }
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}

// src/api/router.js
// 控制台路由表（2026-11-09 试优化落地，绞杀者模式）。
//
// 为什么要有它：startConsoleServer 的请求处理器是一条 6,600 行的 if/else 链，
// 200+ 条路由按代码顺序逐个试。三个实际代价：
//   1) 加端点要在巨链里找插入点，插错位置匹配顺序就变；
//   2) 审计只能靠正则猜路由，孤儿端点只能人肉盘点（2026-11-09 体检盘出 30 个）；
//   3) 派发逻辑与业务体搅在一起，读一条路由要先跳过一堆闸门。
// 本文件只做「匹配 + 派发」，**鉴权一律不经过这里**——所有闸（控制台令牌 /
// agent 隔离 / CSRF / 只读降级）都在 bridge.js 的原链里、派发点之前，
// 所以迁进表的路由闸门语义分毫不变。
//
// 迁移纪律：每组路由一个 src/api/<组>-routes.js，用 add({method, path, handler, desc})
// 注册；handler 体从原链**逐字**搬来（只把 if 包裹换成解构参数），不引任何闭包；
// 没迁移的路由留在原链、原链照常兜底 404。哪天全迁完，原链就能整段退役。

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

/**
 * 建一张路由表。
 * @returns {{
 *   add(spec: {method: string|string[], path?: string, prefix?: string, handler: Function, desc?: string}): void,
 *   dispatch(req: import('http').IncomingMessage, res: import('http').ServerResponse,
 *            url: URL, perReq: object): Promise<boolean>,
 *   size(): number,
 *   list(): Array<{methods: string[], path: string, desc: string}>
 * }}
 */
export function createRouteTable() {
  const entries = [];

  function add(spec) {
    const { method, path, prefix, handler, desc = '' } = spec || {};
    if (!method || (!path && !prefix) || typeof handler !== 'function') {
      throw new Error(`route.add 参数不完整：${JSON.stringify({ method, path, prefix })}`);
    }
    const methods = Array.isArray(method) ? method : [method];
    for (const m of methods) {
      if (!HTTP_METHODS.has(m)) throw new Error(`route.add 非法 method：${m}（${path ?? prefix}）`);
    }
    if (path && !path.startsWith('/')) throw new Error(`route.add 路径必须以 / 开头：${path}`);
    if (prefix && !prefix.startsWith('/')) throw new Error(`route.add 前缀必须以 / 开头：${prefix}`);
    entries.push({ methods, path: path || null, prefix: prefix || null, handler, desc });
  }

  // 返回 true = 已派发（调用方直接 return）；false = 表里没有这条路，落回原链。
  // 支持精确匹配（path）与前缀匹配（prefix）；handler 抛错不在这里吞，
  // 原样冒泡给 bridge.js 外层 try/catch，与原链路由抛错同一条路。
  async function dispatch(req, res, url, perReq) {
    for (const e of entries) {
      if (e.prefix ? !url.pathname.startsWith(e.prefix) : url.pathname !== e.path) continue;
      if (!e.methods.includes(req.method)) continue;
      await e.handler({ req, res, url, ...perReq });
      return true;
    }
    return false;
  }

  return {
    add,
    dispatch,
    size: () => entries.length,
    list: () => entries.map(({ methods, path, prefix, desc }) => ({ methods, path: path ?? `${prefix}*`, desc })),
  };
}

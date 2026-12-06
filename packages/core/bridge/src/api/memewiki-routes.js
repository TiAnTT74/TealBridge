// src/api/memewiki-routes.js
// 梗百科控制台管理端（9 条）——路由表化试优化的第一组搬迁（2026-11-09）。
// handler 体从 bridge.js 原链逐字搬来，只把 if 包裹换成解构参数；
// 依赖显式注入：memewiki/log 注册期传入，sendJson/readBody/req/res/url 每请求传入。
// 不引用 bridge.js 任何闭包——这是「main 拆分」要推广的形态样板。

export function registerMemewikiRoutes(add, deps) {
  const { memewiki, log } = deps;

  add({
    method: 'GET', path: '/api/memewiki/state', desc: '梗百科状态（启用/词条数）',
    async handler({ sendJson }) {
      const m = memewiki.meta();
      const config = memewiki.config();
      sendJson({
        ok: true,
        total: m.total,
        builtAt: m.builtAt,
        dbAvailable: m.dbAvailable,
        version: '0.1.20-bridge',
        enabled: config.enabled !== false,
        autoPrefetch: config.autoPrefetch !== false,
        memeScaleEnabled: config.memeScaleEnabled === true,
        memeScale: Math.max(0, Math.min(100, Math.round(Number(config.memeScale) || 0)))
      });
    }
  });

  add({
    method: 'GET', path: '/api/memewiki/list', desc: '梗百科词条列表',
    async handler({ url, sendJson }) {
      sendJson(memewiki.listEntries(url.searchParams.get('q'), url.searchParams.get('limit'), url.searchParams.get('offset')));
    }
  });

  add({
    method: 'GET', path: '/api/memewiki/get', desc: '查看单条词条',
    async handler({ url, sendJson }) {
      const row = memewiki.getEntry(url.searchParams.get('title'));
      if (!row) { sendJson({ ok: false, error: '没有这个词条' }, 404); return; }
      sendJson({ ok: true, item: row });
    }
  });

  add({
    method: 'POST', path: '/api/memewiki/config', desc: '保存梗百科开关配置',
    async handler({ req, sendJson, readBody }) {
      const body = await readBody();
      const next = memewiki.patchConfig(body || {});
      log(`梗百科配置改了：enabled=${next.enabled} autoPrefetch=${next.autoPrefetch} 串子=${next.memeScaleEnabled}/${next.memeScale}`);
      sendJson({ ok: true, ...next });
    }
  });

  add({
    method: 'POST', path: '/api/memewiki/save', desc: '保存词条',
    async handler({ sendJson, readBody }) {
      const body = await readBody();
      const r = memewiki.saveEntry(body || {});
      sendJson(r, r.ok ? 200 : 400);
    }
  });

  add({
    method: 'POST', path: '/api/memewiki/delete', desc: '删除词条',
    async handler({ sendJson, readBody }) {
      const body = await readBody();
      const r = memewiki.removeEntry(String(body?.title ?? ''));
      sendJson(r, r.ok ? 200 : 400);
    }
  });

  add({
    method: 'GET', path: '/api/memewiki/sync', desc: '词库同步（GET 预检）',
    async handler({ sendJson }) {
      sendJson(memewiki.syncState());
    }
  });

  add({
    method: 'POST', path: '/api/memewiki/sync', desc: '词库同步（POST 执行）',
    async handler({ sendJson }) {
      const r = memewiki.startSync();
      sendJson(r, r.ok ? 200 : 409);
    }
  });

  add({
    method: 'GET', path: '/api/memewiki/check-update', desc: '检查上游词库更新',
    async handler({ sendJson }) {
      sendJson(await memewiki.checkUpdate());
    }
  });
}

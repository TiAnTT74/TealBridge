// 核心记忆槽的控制台交互：列 / 加 / 改 / 停用 / 删。
// 每轮都会注入，所以必须让人看得见、改得动。
(function () {
  const listBox = document.getElementById('coreList');
  if (!listBox) return;
  const summary = document.getElementById('coreSummary');
  const statusEl = document.getElementById('coreStatus');
  const input = document.getElementById('coreNew');
  const corrCard = document.getElementById('correctionCard');
  const corrList = document.getElementById('correctionList');
  const corrSummary = document.getElementById('correctionSummary');

  const token = () => localStorage.getItem('consoleToken') || '';
  const call = async (method, body, url = '/api/memory/core') => {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...(token() ? { 'x-console-token': token() } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '请求失败');
    return data;
  };

  function row(item) {
    const line = document.createElement('div');
    line.style.cssText = 'display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-top:1px solid var(--border-subtle)';
    const text = document.createElement('span');
    text.style.cssText = 'flex:1;line-height:1.6;' + (item.enabled === false ? 'opacity:.45;text-decoration:line-through' : '');
    text.textContent = item.text;

    const edit = document.createElement('button');
    edit.className = 'small'; edit.textContent = '改';
    edit.onclick = async () => {
      const next = prompt('改成什么？', item.text);
      if (!next || next.trim() === item.text) return;
      try { await call('POST', { id: item.id, text: next.trim() }); load(); } catch (e) { statusEl.textContent = '改失败：' + e.message; }
    };

    const toggle = document.createElement('button');
    toggle.className = 'small'; toggle.textContent = item.enabled === false ? '启用' : '停用';
    toggle.onclick = async () => {
      try { await call('POST', { id: item.id, enabled: item.enabled === false }); load(); } catch (e) { statusEl.textContent = '操作失败：' + e.message; }
    };

    const del = document.createElement('button');
    del.className = 'small'; del.textContent = '删';
    del.onclick = async () => {
      if (!confirm('删掉这条核心记忆？')) return;
      try { await call('POST', { action: 'remove', id: item.id }); load(); } catch (e) { statusEl.textContent = '删除失败：' + e.message; }
    };

    line.append(text, edit, toggle, del);
    return line;
  }

  function candidateRow(item) {
    const line = document.createElement('div');
    line.style.cssText = 'display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-top:1px dashed var(--border-subtle)';
    const text = document.createElement('span');
    text.style.cssText = 'flex:1;line-height:1.6;color:var(--text-secondary)';
    text.textContent = item.text;
    const take = document.createElement('button');
    take.className = 'small'; take.textContent = '采纳';
    take.onclick = async () => {
      try { await call('POST', { action: 'approve', id: item.id }); statusEl.textContent = '已采纳，下一轮生效'; load(); }
      catch (e) { statusEl.textContent = '采纳失败：' + e.message; }
    };
    const drop = document.createElement('button');
    drop.className = 'small'; drop.textContent = '忽略';
    drop.onclick = async () => {
      try { await call('POST', { action: 'ignore', id: item.id }); load(); }
      catch (e) { statusEl.textContent = '操作失败：' + e.message; }
    };
    line.append(text, take, drop);
    return line;
  }

  // ── 待纠错：用户说「不对/记错了」时记下的上一轮召回 ──────────────────
  function correctionRow(rec) {
    const box = document.createElement('div');
    box.style.cssText = 'padding:8px 0;border-top:1px dashed var(--border-subtle)';
    const head = document.createElement('div');
    head.className = 'meta';
    head.style.cssText = 'margin-bottom:6px;line-height:1.6';
    const when = rec.at ? new Date(rec.at).toLocaleString('zh-CN') : '';
    head.textContent = `${when} · ${rec.chatKey || ''} · 你说：${rec.message || ''}`;
    box.append(head);

    const recId = rec.id || `${rec.at}|${rec.chatKey}`;
    const recalled = Array.isArray(rec.recalled) ? rec.recalled : [];
    for (const text of recalled.slice(0, 20)) {
      const line = document.createElement('div');
      line.style.cssText = 'display:flex;gap:8px;align-items:flex-start;padding:4px 0';
      const span = document.createElement('span');
      span.style.cssText = 'flex:1;line-height:1.6;color:var(--text-secondary)';
      span.textContent = text;

      const wrong = document.createElement('button');
      wrong.className = 'small'; wrong.textContent = '记错了';
      wrong.onclick = async () => {
        const next = prompt('这条的正确内容是什么？', text);
        if (!next || !next.trim()) return;
        try {
          await call('POST', { id: recId, action: 'replace', oldText: text, newText: next.trim() }, '/api/memory/corrections/resolve');
          statusEl.textContent = '已改写：旧的标冷停用，新的进库';
          loadCorrections(); load();
        } catch (e) { statusEl.textContent = '处理失败：' + e.message; }
      };

      const disable = document.createElement('button');
      disable.className = 'small'; disable.textContent = '停用';
      disable.onclick = async () => {
        if (!confirm('停用这条记忆？')) return;
        try {
          await call('POST', { id: recId, action: 'disable', oldText: text }, '/api/memory/corrections/resolve');
          statusEl.textContent = '已停用这条';
          loadCorrections(); load();
        } catch (e) { statusEl.textContent = '处理失败：' + e.message; }
      };

      line.append(span, wrong, disable);
      box.append(line);
    }

    const foot = document.createElement('div');
    foot.style.cssText = 'display:flex;gap:8px;margin-top:6px';
    const done = document.createElement('button');
    done.className = 'small'; done.textContent = '完成';
    done.onclick = async () => {
      try {
        await call('POST', { id: recId, action: 'done' }, '/api/memory/corrections/resolve');
        statusEl.textContent = '这条纠错已处理完';
        loadCorrections();
      } catch (e) { statusEl.textContent = '操作失败：' + e.message; }
    };
    const ignore = document.createElement('button');
    ignore.className = 'small'; ignore.textContent = '忽略这次纠错';
    ignore.onclick = async () => {
      try {
        await call('POST', { id: recId, action: 'ignore' }, '/api/memory/corrections/resolve');
        statusEl.textContent = '已忽略';
        loadCorrections();
      } catch (e) { statusEl.textContent = '操作失败：' + e.message; }
    };
    foot.append(done, ignore);
    box.append(foot);
    return box;
  }

  async function loadCorrections() {
    if (!corrList) return;
    try {
      const data = await call('GET', null, '/api/memory/corrections');
      const pending = (data.items || []).filter((x) => (x.status || 'pending') === 'pending');
      if (corrCard) corrCard.style.display = pending.length ? '' : 'none';
      if (corrSummary) corrSummary.textContent = pending.length ? `${pending.length} 条待处理` : '没有待处理';
      corrList.replaceChildren(...pending.map(correctionRow));
    } catch { /* 纠错列表失败不影响核心记忆 */ }
  }

  async function load() {
    try {
      const data = await call('GET');
      const items = data.items || [];
      const live = items.filter((x) => x.enabled !== false && (!x.expiresAt || x.expiresAt > Date.now())).length;
      if (summary) summary.textContent = `${live} / ${data.max || 8} 条生效`;
      listBox.replaceChildren(...(items.length ? items.map(row) : [Object.assign(document.createElement('p'), { textContent: '还没有核心记忆。', className: 'meta' })]));

      const candidates = data.candidates || [];
      if (candidates.length) {
        const title = document.createElement('p');
        title.className = 'meta';
        title.style.margin = '10px 0 0';
        title.textContent = `待确认（${candidates.length} 条，来自她自动提炼的主人事实）`;
        listBox.append(title, ...candidates.map(candidateRow));
      }
    } catch (error) {
      listBox.textContent = '读取失败：' + error.message;
    }
  }

  document.getElementById('coreAdd')?.addEventListener('click', async () => {
    const text = (input?.value || '').trim();
    if (!text) return;
    try {
      await call('POST', { text });
      input.value = '';
      statusEl.textContent = '已加，下一轮就生效';
      load();
    } catch (error) { statusEl.textContent = '加失败：' + error.message; }
  });

  load();
  loadCorrections();
})();

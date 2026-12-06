/* ==========================================================================
   TealBridge 控制台 · Apple UI Kit（分级提示 / 抽屉 / Ctrl+K 命令面板 / 折叠记忆）
   ========================================================================== */
(function () {
  if (window.tqUI) return;

  function prefersReduced() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function closeWithAnim(mask, done) {
    if (!mask || mask.classList.contains('closing')) return;
    mask.classList.add('closing');
    setTimeout(() => {
      try { mask.remove(); } catch {}
      if (done) done();
    }, prefersReduced() ? 0 : 140);
  }

  // ── 1. Toast（轻反馈，不打断操作）───────────────────────────────────────
  let toastEl = null;
  let toastTimer = null;
  function toast(msg, kind) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'tq-toast';
      toastEl.setAttribute('role', 'status');
      document.body.appendChild(toastEl);
    }
    const text = String(msg ?? '');
    const inferredErr = !kind && (/^(❌|失败|异常|错误)/.test(text) || /失败[:：]|出错|无法/.test(text));
    const inferredOk = !kind && /^(✅|已|保存成功)/.test(text);
    const cls = kind === 'err' || inferredErr ? ' err' : (kind === 'ok' || inferredOk ? ' ok' : '');
    toastEl.textContent = text;
    toastEl.className = 'tq-toast show' + cls;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.className = 'tq-toast';
    }, 3600);
  }

  // ── 2. Modal Confirm（重要/不可逆决策，语义化按钮文案）─────────────────
  function confirmModal(opts) {
    const spec = typeof opts === 'string'
      ? { title: '请确认操作', desc: opts, okText: '继续执行', cancelText: '取消', danger: false }
      : (opts || {});
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'tq-mask';
      const box = document.createElement('div');
      box.className = 'tq-modal';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');

      const h = document.createElement('h3');
      h.className = 'tq-modal-title';
      h.textContent = spec.title || '请确认';
      const p = document.createElement('p');
      p.className = 'tq-modal-desc';
      p.textContent = spec.desc || '';

      const acts = document.createElement('div');
      acts.className = 'tq-modal-acts';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = spec.cancelText || '取消';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = spec.danger ? 'danger-solid' : 'primary';
      ok.textContent = spec.okText || '确认';

      const finish = (val) => {
        document.removeEventListener('keydown', onKey);
        closeWithAnim(mask, () => resolve(val));
      };
      const onKey = (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      };
      document.addEventListener('keydown', onKey);
      cancel.onclick = () => finish(false);
      ok.onclick = () => finish(true);
      mask.onclick = (ev) => { if (ev.target === mask) finish(false); };

      acts.append(cancel, ok);
      box.append(h, p, acts);
      mask.appendChild(box);
      document.body.appendChild(mask);
      cancel.focus();
    });
  }

  // ── 3. Drawer（右侧抽屉：看长文/详情时保留背景列表上下文）───────────────
  const drawer = {
    open(spec) {
      const s = spec || {};
      const mask = document.createElement('div');
      mask.className = 'tq-drawer-mask';
      const panel = document.createElement('aside');
      panel.className = 'tq-drawer';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');

      const head = document.createElement('div');
      head.className = 'tq-drawer-head';
      const titles = document.createElement('div');
      const h = document.createElement('h3');
      h.className = 'tq-drawer-title';
      h.textContent = s.title || '详情';
      titles.appendChild(h);
      if (s.subtitle) {
        const sub = document.createElement('div');
        sub.className = 'tq-drawer-sub';
        sub.textContent = s.subtitle;
        titles.appendChild(sub);
      }
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'small';
      closeBtn.textContent = '关闭';
      head.append(titles, closeBtn);

      const body = document.createElement('div');
      body.className = 'tq-drawer-body';
      if (s.node) {
        body.appendChild(s.node);
      } else if (s.preText !== undefined) {
        const pre = document.createElement('pre');
        pre.className = 'tq-drawer-pre';
        pre.textContent = s.preText;
        body.appendChild(pre);
      } else {
        body.textContent = s.text || '';
      }

      const close = () => {
        document.removeEventListener('keydown', onKey);
        closeWithAnim(mask);
      };
      const onKey = (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); close(); }
      };
      document.addEventListener('keydown', onKey);
      closeBtn.onclick = close;
      mask.onclick = (ev) => { if (ev.target === mask) close(); };

      panel.append(head, body);
      mask.appendChild(panel);
      document.body.appendChild(mask);
      closeBtn.focus();
      return { close };
    }
  };

  // ── 4. Ctrl+K / Cmd+K 命令面板 ─────────────────────────────────────────
  function openCmdPalette() {
    if (document.querySelector('.tq-cmd-mask')) return;
    const mask = document.createElement('div');
    mask.className = 'tq-mask tq-cmd-mask';
    const box = document.createElement('div');
    box.className = 'tq-cmd-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const row = document.createElement('div');
    row.className = 'tq-cmd-input-row';
    const inp = document.createElement('input');
    inp.className = 'tq-cmd-input';
    inp.type = 'search';
    inp.placeholder = '跳转到页面、功能或设置项…（↑↓ 选择，Enter 打开，Esc 关闭）';
    row.appendChild(inp);

    const list = document.createElement('div');
    list.className = 'tq-cmd-list';
    box.append(row, list);
    mask.appendChild(box);
    document.body.appendChild(mask);

    // 汇总并去重：15 个页面 + 页面内功能索引
    const items = [];
    const seen = new Set();
    const pushItem = (item) => {
      const k = item.page + '::' + item.label;
      if (seen.has(k)) return;
      seen.add(k);
      items.push(item);
    };
    if (typeof consolePages === 'object' && consolePages) {
      Object.entries(consolePages).forEach(([page, meta]) => {
        pushItem({ page, label: `进入「${meta[0]}」`, sub: meta[2] || '页面', target: null });
      });
    }
    if (Array.isArray(window.featureIndex || (typeof featureIndex !== 'undefined' ? featureIndex : null))) {
      const idx = typeof featureIndex !== 'undefined' ? featureIndex : window.featureIndex;
      idx.forEach((e) => {
        const pageName = (typeof consolePages === 'object' && consolePages[e.page]) ? consolePages[e.page][0] : e.page;
        pushItem({ page: e.page, label: e.label, sub: pageName, target: e.target });
      });
    }

    let sel = 0;
    let current = [];

    function jump(item) {
      close();
      if (typeof setConsolePage === 'function') setConsolePage(item.page, { focus: !item.target });
      if (item.target) {
        let anc = item.target.closest('details');
        while (anc) { anc.open = true; anc = anc.parentElement.closest('details'); }
        const isSection = item.target.tagName === 'SECTION';
        item.target.scrollIntoView({ block: isSection ? 'start' : 'center', behavior: 'instant' });
        if (!isSection) {
          if (!item.target.hasAttribute('tabindex') && !item.target.matches('input,textarea,select,button,summary')) {
            item.target.tabIndex = -1;
          }
          item.target.focus({ preventScroll: true });
          item.target.classList.add('search-highlight');
          setTimeout(() => item.target.classList.remove('search-highlight'), 1800);
        }
      }
    }

    function paint() {
      const q = inp.value.trim().toLowerCase();
      current = (q
        ? items.filter((it) => (it.label + ' ' + it.sub + ' ' + it.page).toLowerCase().includes(q))
        : items.slice(0, 15)
      ).slice(0, 14);
      if (sel >= current.length) sel = 0;
      list.replaceChildren();
      if (!current.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:18px;text-align:center;font-size:12.5px;color:var(--muted)';
        empty.textContent = '没有匹配的功能或页面';
        list.appendChild(empty);
        return;
      }
      current.forEach((it, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tq-cmd-item' + (i === sel ? ' sel' : '');
        const left = document.createElement('span');
        left.textContent = it.label;
        const right = document.createElement('small');
        right.textContent = it.sub;
        btn.append(left, right);
        btn.onclick = () => jump(it);
        list.appendChild(btn);
      });
    }

    function close() {
      document.removeEventListener('keydown', onKey);
      closeWithAnim(mask);
    }
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); if (current.length) { sel = (sel + 1) % current.length; paint(); } }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); if (current.length) { sel = (sel - 1 + current.length) % current.length; paint(); } }
      else if (ev.key === 'Enter' && current[sel]) { ev.preventDefault(); jump(current[sel]); }
    };

    inp.addEventListener('input', () => { sel = 0; paint(); });
    document.addEventListener('keydown', onKey);
    mask.onclick = (ev) => { if (ev.target === mask) close(); };
    paint();
    inp.focus();
  }

  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      openCmdPalette();
    }
  });

  // ── 5. 统一矢量图标、折叠状态记忆 & 接管 showConsoleToast ───────────────────
  const NAV_ICONS = {
    overview: '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
    sessions: '<path d="M21 12a8.5 8.5 0 0 1-12.5 7.5L4 21l1.5-4.3A8.5 8.5 0 1 1 21 12z"/>',
    persona: '<circle cx="12" cy="8" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/>',
    mind: '<path d="M3 12h3.5l2.2-5 3.6 10 2.5-5H21"/>',
    memory: '<path d="M12 3 3 7.5 12 12l9-4.5L12 3z"/><path d="M3 12l9 4.5 9-4.5"/><path d="M3 16.5 12 21l9-4.5"/>',
    'voice-system': '<rect x="9" y="3" width="6" height="10" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/>',
    'social-v2': '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9.5" r="2.2"/><path d="M16 19h4.5a3.8 3.8 0 0 0-3-3.7"/>',
    'draw-studio': '<path d="m14.5 5.5 4 4L8 20H4v-4L14.5 5.5z"/><path d="m12 8 4 4"/>',
    fish: '<path d="M3 12c2.8-4 7.2-5.5 11.5-3.2 2.2 1.2 3.8 3.2 3.8 3.2s-1.6 2-3.8 3.2C10.2 17.5 5.8 16 3 12z"/><path d="M18.3 12 21 9.5v5L18.3 12z"/><circle cx="8" cy="11.2" r=".9" fill="currentColor" stroke="none"/>',
    games: '<rect x="3" y="7" width="18" height="10" rx="4.5"/><path d="M8 10v4M6 12h4"/><circle cx="15.5" cy="11" r=".9" fill="currentColor" stroke="none"/><circle cx="17.5" cy="13" r=".9" fill="currentColor" stroke="none"/>',
    stickers: '<rect x="4" y="4" width="16" height="16" rx="3.2"/><circle cx="9.2" cy="9.5" r="1.2" fill="currentColor" stroke="none"/><path d="m20 15.5-4.5-4-6.5 6.5"/>',
    usage: '<path d="M5 19V11M12 19V5M19 19v-7"/>',
    access: '<path d="M12 3 5 6v5.5c0 4.5 3 7.8 7 9.5 4-1.7 7-5 7-9.5V6l-7-3z"/>',
    operations: '<path d="m5 8 4 4-4 4"/><path d="M12 16h7"/>',
    reference: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v18H6.5A2.5 2.5 0 0 0 4 18.5V5.5z"/><path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v18h5.5a2.5 2.5 0 0 1 2.5-2.5V5.5z"/>'
  };

  function syncThemeBtnIcon() {
    const themeBtn = document.getElementById('themeToggle');
    if (!themeBtn) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    const sunSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
    const moonSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a7.5 7.5 0 1 0 11 11z"/></svg>';
    themeBtn.innerHTML = dark ? sunSvg : moonSvg;
  }

  function upgradeChromeIcons() {
    const brandMark = document.querySelector('.brand-mark');
    if (brandMark && !brandMark.querySelector('img')) {
      brandMark.innerHTML = '<img src="icon.png?v=catb1" alt="TealBridge" style="width:30px;height:30px;border-radius:8px;display:block;object-fit:cover;">';
    }
    document.querySelectorAll('#mainNav .nav-item[data-view]').forEach((btn) => {
      const view = btn.getAttribute('data-view');
      const iconEl = btn.querySelector('.nav-icon');
      if (iconEl && NAV_ICONS[view]) {
        iconEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${NAV_ICONS[view]}</svg>`;
      }
    });
    const refreshBtn = document.getElementById('refreshConsole');
    if (refreshBtn) {
      refreshBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
    }
    syncThemeBtnIcon();
    new MutationObserver(() => syncThemeBtnIcon()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme']
    });
    [
      ['#botPeersGroup > summary > span:first-child', 'companions', '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2M20 14h2M15 13v2M9 13v2"/>'],
      ['#memeWikiGroup > summary > span:first-child', 'memewiki', NAV_ICONS.reference]
    ].forEach(([sel, _tag, pathSvg]) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const clean = el.textContent.replace(/^[\u{1F300}-\u{1FAFF}\u2600-\u27BF\s]+/u, '').trim();
      el.style.display = 'inline-flex';
      el.style.alignItems = 'center';
      el.style.gap = '7px';
      el.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);flex:none" aria-hidden="true">${pathSvg}</svg><span></span>`;
      el.querySelector('span').textContent = clean;
    });
  }

  function initFoldsAndHooks() {
    upgradeChromeIcons();

    // 记忆有 id 的 settings-group 展开状态
    document.querySelectorAll('details.settings-group[id]').forEach((det) => {
      const key = 'tq.console.fold.' + det.id;
      try {
        const saved = localStorage.getItem(key);
        if (saved === '1') det.open = true;
        else if (saved === '0') det.open = false;
      } catch {}
      det.addEventListener('toggle', () => {
        try { localStorage.setItem(key, det.open ? '1' : '0'); } catch {}
      });
    });

    const cmdBtn = document.getElementById('cmdPaletteBtn');
    if (cmdBtn) cmdBtn.addEventListener('click', openCmdPalette);

    // 接管原 showConsoleToast，统一走轻量居中胶囊 Toast
    window.showConsoleToast = (msg) => toast(msg);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFoldsAndHooks);
  } else {
    initFoldsAndHooks();
  }

  window.tqUI = { toast, confirm: confirmModal, drawer, openCmdPalette };
})();

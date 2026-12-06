// 记忆星网（移植自 Agent Chat 2.5.1 的 brain-network.js，MIT，作者 Kondius）
// 只换数据来源：/api/memory/star 返回分层卡片，其余渲染与交互整段保留。

// 卡片管理（置顶 / 状态 / 纠错）——本套件新增的一层，原版没有
function starManage(node, box) {
  const cardId = String(node.id || '').replace(/^memory:/, '');
  if (!cardId) return;
  const wrap = document.createElement('div');
  wrap.className = 'brain-manage';
  const line1 = document.createElement('label');
  const pin = document.createElement('input');
  pin.type = 'checkbox';
  pin.checked = !!node.pinned;
  line1.append(pin, document.createTextNode(' 置顶（不会被冷落淘汰）'));
  const line2 = document.createElement('select');
  for (const [value, label] of [['hot', '热'], ['warm', '温'], ['cold', '冷'], ['archived', '归档']]) {
    const option = document.createElement('option');
    option.value = value; option.textContent = '状态：' + label;
    line2.append(option);
  }
  line2.value = node.status || 'warm';
  const line3 = document.createElement('input');
  line3.placeholder = '写一句纠错（覆盖摘要，1~400 字）';
  line3.maxLength = 400;
  const save = document.createElement('button');
  save.type = 'button'; save.textContent = '保存这一条';
  const tip = document.createElement('span');
  save.onclick = async () => {
    const patch = {};
    if (pin.checked !== !!node.pinned) patch.protected = pin.checked;
    if (line2.value !== (node.status || 'warm')) patch.status = line2.value;
    if (line3.value.trim()) patch.correction = line3.value.trim();
    if (!Object.keys(patch).length) { tip.textContent = '没改动'; return; }
    save.disabled = true; tip.textContent = '保存中…';
    try {
      const token = localStorage.getItem('consoleToken') || '';
      const res = await fetch('/api/memory/star/patch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
        body: JSON.stringify({ id: cardId, patch })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '保存失败');
      tip.textContent = '已保存，刷新后会显示新摘要';
      line3.value = '';
    } catch (error) {
      tip.textContent = '失败：' + error.message;
    } finally {
      save.disabled = false;
    }
  };
  const full = document.createElement('button');
  full.type = 'button'; full.textContent = '看全文';
  const fullBox = document.createElement('pre');
  fullBox.style.cssText = 'display:none;white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto;font-size:12px;line-height:1.7;margin:6px 0 0;color:var(--text-secondary)';
  full.onclick = async () => {
    if (fullBox.style.display !== 'none') { fullBox.style.display = 'none'; full.textContent = '看全文'; return; }
    full.disabled = true;
    try {
      const token = localStorage.getItem('consoleToken') || '';
      const res = await fetch('/api/memory/star/read?id=' + encodeURIComponent(cardId), { headers: token ? { 'x-console-token': token } : {} });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '读取失败');
      fullBox.textContent = data.text || '（原文已不在当前索引里，只剩摘要）';
      fullBox.style.display = 'block';
      full.textContent = '收起';
    } catch (error) {
      fullBox.textContent = '读取失败：' + error.message;
      fullBox.style.display = 'block';
    } finally {
      full.disabled = false;
    }
  };
  wrap.append(line1, line2, line3, full, save, tip, fullBox);
  box.append(wrap);
}

(function () {
  const host = document.getElementById('starView');
  if (!host) return;
  const label = (tag) => ({ '*': '共享', group: '群聊', private: '私聊', shared: '共享', 'owner-private': '主人私有',
    event: '事件', knowledge: '知识', relationship: '关系' }[tag] || (String(tag).length > 8 ? '成员' : tag));

  async function load() {
    host.textContent = '正在读取分层记忆…';
    try {
      const token = localStorage.getItem('consoleToken') || '';
      const res = await fetch('/api/memory/star', { headers: token ? { 'x-console-token': token } : {} });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '读取失败');
      const entries = (data.cards || []).map((card) => ({
        id: card.id, text: card.text, tags: card.tags || [], pinned: !!card.pinned, createdAt: card.createdAt
      }));
      const directory = { normalize: (t) => String(t), label };
      const model = buildApiBotBrainModel(entries, [], directory);
      createApiBotBrainView(host, model);
      const badge = document.getElementById('starSummary');
      if (badge) badge.textContent = `${entries.length} 张卡片 · ${model.groups.length} 个分区`;
    } catch (error) {
      host.textContent = '读取失败：' + error.message;
    }
  }

  document.getElementById('starReload')?.addEventListener('click', load);
  load();
})();
// 球面按分区直接定位；没有力导向迭代，也没有常驻动画循环。
function buildApiBotBrainModel(entries, skills, directory = buildAgentChatDirectory()) {
  const palette = ['#4b91ed', '#35b99a', '#ae83ef', '#e4a94f', '#ea7c9b', '#40acc8', '#8896ed'];
  const frequencies = new Map();
  for (const entry of entries) for (const tag of new Set((entry.tags || []).map(directory.normalize))) frequencies.set(tag, (frequencies.get(tag) || 0) + 1);
  const topTags = [...frequencies].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([tag]) => tag);
  const groups = [];
  const groupMap = new Map();
  const add = (id, name, kind, color) => {
    const group = { id, name, kind, color, nodes: [] };
    groups.push(group); groupMap.set(id, group); return group;
  };
  if (entries.some(e => e.pinned)) add('pinned', '重要记忆', 'memory', '#e4a94f');
  topTags.forEach((tag, i) => add('tag:' + tag, directory.label(tag), 'memory', palette[i]));
  const nodes = entries.map(entry => {
    const tag = topTags.find(t => (entry.tags || []).map(directory.normalize).includes(t));
    const groupId = entry.pinned ? 'pinned' : tag ? 'tag:' + tag : (entry.tags || []).length ? 'other' : 'untagged';
    const group = groupMap.get(groupId) || add(groupId, groupId === 'other' ? '其他主题' : '日常记忆', 'memory', '#8295ad');
    const node = { ...entry, id: 'memory:' + entry.id, kind: 'memory', title: entry.text || '', groupId, color: group.color };
    group.nodes.push(node); return node;
  });
  if (skills.length) {
    const group = add('skills', '技能分区', 'skill', '#ab83f0');
    for (const skill of skills) {
      const node = { ...skill, id: 'skill:' + skill.id, kind: 'skill', title: skill.name || '', tags: [], groupId: group.id, color: group.color };
      nodes.push(node); group.nodes.push(node);
    }
  }
  for (let i = groups.length - 1; i >= 0; i--) if (!groups[i].nodes.length) groups.splice(i, 1);
  const normalize = p => { const length = Math.hypot(p.x, p.y, p.z) || 1; return { x: p.x / length, y: p.y / length, z: p.z / length }; };
  groups.forEach((group, i) => {
    const y = 1 - 2 * (i + 0.5) / groups.length, radius = Math.sqrt(1 - y * y), angle = i * 2.3999632297;
    group.position = { x: Math.sin(angle) * radius, y, z: Math.cos(angle) * radius };
    const a = group.position;
    const u = normalize({ x: a.z, y: 0, z: -a.x });
    const v = { x: a.y * u.z, y: a.z * u.x - a.x * u.z, z: -a.y * u.x };
    group.nodes.forEach((node, j) => {
      const spread = Math.min(0.6, 1.2 / Math.sqrt(groups.length));
      const r = spread * Math.sqrt((j + 0.5) / group.nodes.length), theta = j * 2.3999632297;
      const du = r * Math.cos(theta), dv = r * Math.sin(theta);
      node.position = normalize({ x: a.x + du * u.x + dv * v.x, y: a.y + du * u.y + dv * v.y, z: a.z + du * u.z + dv * v.z });
    });
  });
  // 搜索字符串只构建一次，输入时不重复拼接全部正文。
  for (const node of nodes) { node.displayTags = (node.tags || []).map(directory.label); node.search = [node.title, node.description, node.prompt, ...node.displayTags, ...(node.tags || []), groupMap.get(node.groupId)?.name].filter(Boolean).join(' ').toLocaleLowerCase(); }
  return { nodes, groups };
}

async function mountApiBotBrain(body, bot) {
  const loading = document.createElement('p'); loading.className = 'muted'; loading.textContent = '正在读取记忆与技能…'; body.replaceChildren(loading);
  try {
    const base = '/api/apibots/' + encodeURIComponent(bot.id);
    const [memory, skills, directory] = await Promise.all([api(base + '/memory'), api(base + '/skills'), readAgentChatDirectory()]);
    if (!loading.isConnected) return;
    const model = buildApiBotBrainModel(memory.entries || [], skills.skills || [], directory);
    createApiBotBrainView(body, model);
  } catch (error) { if (loading.isConnected) loading.textContent = '网络读取失败：' + error.message; }
}

function createApiBotBrainView(body, model) {
  const root = document.createElement('section'); root.className = 'brain-explorer';
  root.innerHTML = `
    <header class="brain-heading"><div><span class="brain-eyebrow">COGNITIVE ATLAS</span><h3>记忆与技能星球</h3><p>按主题归区，探索每一条记忆与技能</p></div><div class="brain-totals"></div></header>
    <div class="brain-toolbar"><label class="brain-search"><span>搜索</span><input type="search" aria-label="搜索记忆、标签与技能" placeholder="搜索记忆、标签、技能…"></label><div class="brain-modes" aria-label="内容类型"><button type="button" data-kind="all">全部</button><button type="button" data-kind="memory">记忆</button><button type="button" data-kind="skill">技能</button></div></div>
    <div class="brain-workspace"><div class="brain-map-column"><div class="brain-viewport"><canvas tabindex="0" aria-label="球形记忆网络。拖动旋转，滚轮缩放，方向键旋转，加减键缩放，Home 复位。也可用右侧列表选择内容。"></canvas><div class="brain-map-caption"><span class="brain-live-dot"></span>球形分区视图 <small>拖动旋转 · 滚轮缩放</small></div><div class="brain-hover" hidden></div><div class="brain-map-empty" hidden></div><div class="brain-map-controls"><button type="button" data-view="in" aria-label="放大">＋</button><button type="button" data-view="out" aria-label="缩小">−</button><button type="button" data-view="reset">复位</button></div><div class="brain-map-status" aria-live="polite"></div></div><div class="brain-zones" aria-label="分区筛选"></div><p class="brain-footnote">分区按已有标签归类；重要记忆单列，技能独立展示。球面聚合展示，完整内容均可搜索。</p></div>
    <aside class="brain-rail"><section class="brain-detail" aria-live="polite"></section><section class="brain-results"><div class="brain-results-heading"><b>内容索引</b><span></span></div><div class="brain-result-list"></div><div class="brain-pagination"><button type="button" data-page="prev" aria-label="上一页">上一页</button><span></span><button type="button" data-page="next" aria-label="下一页">下一页</button></div></section></aside></div>`;
  body.replaceChildren(root);
  const q = selector => root.querySelector(selector);
  const canvas = q('canvas'), ctx = canvas.getContext('2d');
  const viewport = q('.brain-viewport'), search = q('input');
  const pageSize = 8, drawLimit = 180;
  let kind = 'all', zone = '', query = '', page = 0, selected = null, hovered = null;
  let matches = model.nodes, shown = [], shownGroups = [], hitTargets = [];
  let yaw = 0.2, pitch = -0.12, zoom = 1, width = 640, height = 530, frame = 0, disposed = false, searchTimer;
  const pointers = new Map(); let gesture = null;
  const memoryCount = model.nodes.filter(n => n.kind === 'memory').length;
  q('.brain-totals').innerHTML = `<span><b>${memoryCount}</b> 记忆</span><span><b>${model.nodes.length - memoryCount}</b> 技能</span><span><b>${model.groups.length}</b> 分区</span>`;
  const requestPaint = () => { if (!disposed && !frame && !document.hidden) frame = requestAnimationFrame(paint); };
  const focusPosition = p => { yaw = -Math.atan2(p.x, p.z); pitch = Math.atan2(p.y, Math.hypot(p.x, p.z)); requestPaint(); };
  const groupById = new Map(model.groups.map(g => [g.id, g]));
  const text = (tag, content, className) => { const el = document.createElement(tag); el.textContent = content; if (className) el.className = className; return el; };

  function showDetail(node) {
    const box = q('.brain-detail'); box.replaceChildren();
    if (!node) {
      box.append(text('span', '探索指南', 'brain-detail-kicker'), text('h4', '从一个分区开始'), text('p', '点击分区查看主题，选择球面节点或下方索引，阅读完整内容。背面的节点可通过旋转查看。'));
      return;
    }
    box.append(text('span', node.kind === 'skill' ? '技能详情' : node.pinned ? '重要记忆' : '记忆详情', 'brain-detail-kicker'), text('h4', node.kind === 'skill' ? node.title : groupById.get(node.groupId).name));
    const content = text('div', node.kind === 'skill' ? node.description || '暂无描述' : node.text, 'brain-detail-content');
    box.append(content);
    if (node.kind === 'skill') {
      box.append(text('p', `${node.active ? '主动技能' : '按需技能'} · 已使用 ${node.uses || 0} 次`, 'brain-detail-meta'));
      if (node.prompt) { const more = document.createElement('details'); more.append(text('summary', '查看技能提示词'), text('div', node.prompt, 'brain-detail-content')); box.append(more); }
    } else {
      const tags = document.createElement('div'); tags.className = 'brain-detail-tags';
      for (const tag of node.displayTags || node.tags || []) tags.append(text('span', '#' + tag));
      box.append(tags);
    }
    if (node.kind === 'memory' && typeof starManage === 'function') starManage(node, box);
    if (node.createdAt) box.append(text('p', new Date(node.createdAt).toLocaleString(), 'brain-detail-meta'));
  }

  function choose(node) {
    selected = node; showDetail(node);
    const index = matches.indexOf(node); if (index >= 0) page = Math.floor(index / pageSize);
    updateDrawNodes(); renderList(); focusPosition(node.position);
  }

  function renderList() {
    const list = q('.brain-result-list'); list.replaceChildren();
    q('.brain-results-heading span').textContent = `${matches.length} 条`;
    for (const node of matches.slice(page * pageSize, (page + 1) * pageSize)) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'brain-result' + (selected === node ? ' selected' : '');
      button.style.setProperty('--zone-color', node.color); button.setAttribute('aria-pressed', String(selected === node));
      button.append(text('b', node.title.slice(0, 90) || '未命名'), text('small', `${node.kind === 'skill' ? '技能' : '记忆'} · ${groupById.get(node.groupId).name}`));
      button.onclick = () => choose(node); list.append(button);
    }
    if (!matches.length) list.append(text('p', model.nodes.length ? '没有匹配内容，试试其他关键词或分区。' : '还没有内容。在「记忆」或「技能」中添加后即可查看。', 'brain-no-results'));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    q('.brain-pagination span').textContent = `${page + 1} / ${pages}`;
    q('[data-page="prev"]').disabled = page === 0; q('[data-page="next"]').disabled = page >= pages - 1;
  }

  function updateDrawNodes() {
    shownGroups = model.groups.filter(g => matches.some(n => n.groupId === g.id));
    // 分区轮询取样，防止一个大分区挤掉其他主题；索引始终包含全部结果。
    const buckets = new Map(shownGroups.map(g => [g.id, []]));
    for (const node of matches) buckets.get(node.groupId).push(node);
    const quotas = new Map(shownGroups.map(g => [g.id, 0]));
    let remaining = Math.min(drawLimit, matches.length);
    while (remaining > 0) for (const group of shownGroups) {
      if (remaining && quotas.get(group.id) < buckets.get(group.id).length) { quotas.set(group.id, quotas.get(group.id) + 1); remaining--; }
    }
    shown = [];
    for (const group of shownGroups) {
      const bucket = buckets.get(group.id), quota = quotas.get(group.id);
      for (let i = 0; i < quota; i++) shown.push(bucket[Math.floor(i * bucket.length / quota)]);
    }
    if (selected && matches.includes(selected) && !shown.includes(selected)) shown[shown.length - 1] = selected;
    q('.brain-map-status').textContent = matches.length > shown.length ? `球面 ${shown.length} / ${matches.length} 条 · 完整内容见右侧索引` : `${shown.length} 条内容 · ${shownGroups.length} 个分区`;
    const empty = q('.brain-map-empty'); empty.hidden = matches.length > 0; empty.textContent = model.nodes.length ? '没有匹配的记忆或技能' : '你的记忆星球，等待第一条记忆';
    requestPaint();
  }

  function renderZones() {
    const box = q('.brain-zones'); box.replaceChildren();
    const groups = model.groups.filter(g => kind === 'all' || g.kind === kind);
    const add = (id, name, count, color) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'brain-zone' + (zone === id ? ' active' : '');
      button.setAttribute('aria-pressed', String(zone === id)); button.style.setProperty('--zone-color', color);
      button.append(text('i', ''), text('span', name), text('small', count));
      button.onclick = () => { zone = id; applyFilters(); if (id) focusPosition(groupById.get(id).position); }; box.append(button);
    };
    add('', '全部分区', model.nodes.filter(n => kind === 'all' || n.kind === kind).length, '#7193be');
    groups.forEach(g => add(g.id, g.name, g.nodes.length, g.color));
  }

  function applyFilters() {
    matches = model.nodes.filter(n => (kind === 'all' || n.kind === kind) && (!zone || n.groupId === zone) && (!query || n.search.includes(query)));
    page = 0; hovered = null; q('.brain-hover').hidden = true;
    if (selected && !matches.includes(selected)) { selected = null; showDetail(null); }
    q('.brain-detail').classList.toggle('has-selection', !!selected);
    root.querySelectorAll('[data-kind]').forEach(b => { const active = b.dataset.kind === kind; b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); });
    renderZones(); updateDrawNodes(); renderList();
  }

  // 球体参考线预计算，旋转时只做坐标投影。
  const wires = [];
  for (let lat = -2; lat <= 2; lat++) {
    const line = [], phi = lat * Math.PI / 6;
    for (let i = 0; i <= 64; i++) { const a = i * Math.PI / 32; line.push({ x: Math.cos(phi) * Math.sin(a), y: Math.sin(phi), z: Math.cos(phi) * Math.cos(a) }); }
    wires.push(line);
  }
  for (let lon = 0; lon < 6; lon++) {
    const line = [], a = lon * Math.PI / 6;
    for (let i = 0; i <= 64; i++) { const p = i * Math.PI / 32; line.push({ x: Math.sin(p) * Math.sin(a), y: Math.cos(p), z: Math.sin(p) * Math.cos(a) }); }
    wires.push(line);
  }

  function paint() {
    frame = 0; if (disposed || !root.isConnected || document.hidden) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cx = Math.cos(pitch), sx = Math.sin(pitch);
    const radius = Math.min(width * 0.37, height * 0.36) * zoom;
    const project = p => {
      const x = cy * p.x + sy * p.z, z = -sy * p.x + cy * p.z;
      const y = cx * p.y - sx * z, depth = sx * p.y + cx * z, scale = 3 / (3 - depth);
      return { x: width / 2 + radius * x * scale, y: height / 2 + radius * y * scale, z: depth, scale };
    };
    ctx.clearRect(0, 0, width, height);
    const glow = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, Math.max(1, radius * 1.6));
    glow.addColorStop(0, dark ? 'rgba(66,119,185,.14)' : 'rgba(94,152,232,.10)'); glow.addColorStop(1, 'rgba(94,152,232,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
    ctx.lineWidth = 0.7;
    for (const wire of wires) {
      const points = wire.map(project);
      for (const front of [false, true]) {
        ctx.beginPath(); let started = false;
        for (const p of points) { if ((p.z >= 0) !== front) { started = false; continue; } if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y); }
        ctx.strokeStyle = dark ? `rgba(129,171,227,${front ? 0.16 : 0.05})` : `rgba(91,135,193,${front ? 0.19 : 0.06})`; ctx.stroke();
      }
    }
    const hubs = new Map(shownGroups.map(g => [g.id, { ...project(g.position), group: g }]));
    const points = shown.map(node => ({ ...project(node.position), node })).sort((a, b) => a.z - b.z);
    hitTargets = [];
    for (const p of points) {
      const hub = hubs.get(p.node.groupId), emphasis = selected === p.node || hovered === p.node.id;
      if (!selected || selected.groupId === p.node.groupId) {
        ctx.globalAlpha = p.z < 0 ? 0.08 : emphasis ? 0.7 : 0.2; ctx.strokeStyle = p.node.color; ctx.lineWidth = emphasis ? 1.5 : 0.6;
        ctx.beginPath(); ctx.moveTo(hub.x, hub.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      }
      ctx.globalAlpha = p.z < 0 ? 0.32 : selected && selected.groupId !== p.node.groupId ? 0.35 : 0.95;
      const r = (emphasis ? 6 : p.node.pinned ? 3.7 : 2.8) * p.scale;
      ctx.fillStyle = p.node.color; ctx.beginPath();
      if (p.node.kind === 'skill') ctx.rect(p.x - r, p.y - r, r * 2, r * 2); else ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
      if (emphasis) { ctx.globalAlpha = 0.75; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2); ctx.strokeStyle = p.node.color; ctx.stroke(); }
      hitTargets.push({ ...p, r: Math.max(9, r + 3), type: 'node' });
    }
    const labels = [];
    for (const hub of [...hubs.values()].sort((a, b) => a.z - b.z)) {
      const group = hub.group, r = (zone === group.id ? 12 : 9) * hub.scale;
      ctx.globalAlpha = hub.z < 0 ? 0.45 : 1;
      ctx.beginPath(); ctx.arc(hub.x, hub.y, r + 7, 0, Math.PI * 2); ctx.fillStyle = group.color; ctx.globalAlpha *= 0.1; ctx.fill();
      ctx.globalAlpha = hub.z < 0 ? 0.5 : 1; ctx.beginPath(); ctx.arc(hub.x, hub.y, r, 0, Math.PI * 2); ctx.fillStyle = dark ? '#18283e' : '#fff'; ctx.fill(); ctx.strokeStyle = group.color; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = group.color; ctx.beginPath(); ctx.arc(hub.x, hub.y, 3, 0, Math.PI * 2); ctx.fill();
      hitTargets.push({ ...hub, r: r + 5, type: 'group' });
      const label = group.name.slice(0, 12) + (group.name.length > 12 ? '…' : '') + ' · ' + group.nodes.length;
      ctx.font = '12px "Microsoft YaHei", sans-serif';
      const tw = ctx.measureText(label).width + 16, tx = Math.max(4, Math.min(width - tw - 4, hub.x - tw / 2)), ty = hub.y + r + 9;
      if (labels.some(b => tx < b.x + b.w && tx + tw > b.x && ty < b.y + 24 && ty + 24 > b.y)) continue;
      labels.push({ x: tx, y: ty, w: tw });
      ctx.fillStyle = dark ? 'rgba(17,29,46,.9)' : 'rgba(255,255,255,.94)'; ctx.fillRect(tx, ty, tw, 24);
      ctx.fillStyle = dark ? '#d6e4f6' : '#354b67'; ctx.textAlign = 'left'; ctx.fillText(label, tx + 8, ty + 16);
    }
    ctx.globalAlpha = 1;
    hitTargets.sort((a, b) => a.z - b.z);
  }

  function resize() {
    width = Math.max(1, viewport.clientWidth); height = Math.max(1, viewport.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); requestPaint();
  }
  const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(viewport);
  const themeObserver = new MutationObserver(requestPaint); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  function dispose() {
    if (disposed) return; disposed = true; cancelAnimationFrame(frame); clearTimeout(searchTimer);
    resizeObserver.disconnect(); themeObserver.disconnect(); detachObserver.disconnect(); document.removeEventListener('visibilitychange', visibility);
  }
  const detachObserver = new MutationObserver(() => { if (!root.isConnected) dispose(); });
  detachObserver.observe(body, { childList: true }); if (body.parentElement) detachObserver.observe(body.parentElement, { childList: true });
  function visibility() { if (document.hidden) { cancelAnimationFrame(frame); frame = 0; } else requestPaint(); }
  document.addEventListener('visibilitychange', visibility);
  const locate = event => { const r = canvas.getBoundingClientRect(); return { x: event.clientX - r.left, y: event.clientY - r.top }; };
  const pick = p => [...hitTargets].reverse().find(t => Math.hypot(p.x - t.x, p.y - t.y) < t.r);
  const setZoom = value => { zoom = Math.max(0.65, Math.min(2.4, value)); requestPaint(); };
  canvas.onpointerdown = event => {
    if (event.button !== 0) return;
    canvas.focus({ preventScroll: true }); canvas.setPointerCapture(event.pointerId);
    const p = locate(event); pointers.set(event.pointerId, p);
    if (pointers.size === 1) gesture = { start: p, last: p, moved: false };
    else { gesture.moved = true; gesture.distance = Math.hypot(...['x', 'y'].map(k => [...pointers.values()][0][k] - [...pointers.values()][1][k])); }
    canvas.classList.add('dragging'); q('.brain-hover').hidden = true;
  };
  canvas.onpointermove = event => {
    const p = locate(event);
    if (!pointers.has(event.pointerId)) {
      const hit = pick(p), id = hit?.node?.id || hit?.group?.id || null;
      if (hovered !== id) { hovered = id; const tip = q('.brain-hover'); tip.hidden = !hit; tip.textContent = hit ? hit.type === 'node' ? hit.node.title.slice(0, 80) : hit.group.name + ' · ' + hit.group.nodes.length + ' 条' : ''; requestPaint(); }
      return;
    }
    pointers.set(event.pointerId, p);
    if (pointers.size > 1) {
      const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (gesture.distance > 0) setZoom(zoom * distance / gesture.distance); gesture.distance = distance; gesture.moved = true; return;
    }
    if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 5) gesture.moved = true;
    if (gesture.moved) { yaw += (p.x - gesture.last.x) * 0.007; pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + (p.y - gesture.last.y) * 0.007)); requestPaint(); }
    gesture.last = p;
  };
  const endPointer = event => {
    if (!pointers.has(event.pointerId)) return;
    const click = event.type === 'pointerup' && pointers.size === 1 && !gesture.moved;
    pointers.delete(event.pointerId); if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    if (click) { const hit = pick(locate(event)); if (hit?.type === 'node') choose(hit.node); else if (hit) { zone = hit.group.id; applyFilters(); focusPosition(hit.group.position); } }
    if (pointers.size) { const p = [...pointers.values()][0]; gesture = { start: p, last: p, moved: true }; } else { gesture = null; canvas.classList.remove('dragging'); }
  };
  canvas.onpointerup = endPointer; canvas.onpointercancel = endPointer; canvas.onlostpointercapture = endPointer;
  canvas.onpointerleave = () => { hovered = null; q('.brain-hover').hidden = true; requestPaint(); };
  canvas.addEventListener('wheel', event => { event.preventDefault(); setZoom(zoom * Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.002)); }, { passive: false });
  canvas.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', 'Home'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowLeft') yaw -= 0.12; if (event.key === 'ArrowRight') yaw += 0.12;
    if (event.key === 'ArrowUp') pitch = Math.max(-Math.PI / 2, pitch - 0.12); if (event.key === 'ArrowDown') pitch = Math.min(Math.PI / 2, pitch + 0.12);
    if (['+', '='].includes(event.key)) setZoom(zoom * 1.15); if (event.key === '-') setZoom(zoom / 1.15);
    if (event.key === 'Home') { yaw = 0.2; pitch = -0.12; zoom = 1; } requestPaint();
  };
  root.querySelectorAll('[data-view]').forEach(button => { button.onclick = () => { if (button.dataset.view === 'reset') { yaw = 0.2; pitch = -0.12; zoom = 1; requestPaint(); } else setZoom(zoom * (button.dataset.view === 'in' ? 1.15 : 1 / 1.15)); }; });
  root.querySelectorAll('[data-kind]').forEach(button => { button.onclick = () => { kind = button.dataset.kind; zone = ''; applyFilters(); }; });
  search.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { query = search.value.trim().toLocaleLowerCase(); applyFilters(); }, 100); };
  q('[data-page="prev"]').onclick = () => { page--; renderList(); };
  q('[data-page="next"]').onclick = () => { page++; renderList(); };
  showDetail(null); applyFilters(); resize();
  return dispose;
}

// 影子对照面板：只读展示新旧召回的差异，不做任何切换
(function () {
  const host = document.getElementById('shadowRows');
  if (!host) return;
  const summary = document.getElementById('shadowSummary');
  async function load() {
    host.textContent = '正在读取…';
    try {
      const token = localStorage.getItem('consoleToken') || '';
      const res = await fetch('/api/memory/shadow', { headers: token ? { 'x-console-token': token } : {} });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '读取失败');
      if (summary) {
        summary.textContent = data.enabled
          ? `已记录 ${data.runs} 次 · 旧 ${data.averageOldChars} 字/新 ${data.averageNewChars} 字`
          : '影子未开启（缺 state/layered-shadow.on）';
      }
      if (!data.rows.length) { host.textContent = data.enabled ? '还没有记录——她下次被唤醒时开始记。' : ''; return; }
      const table = document.createElement('table');
      table.style.cssText = 'width:100%;border-collapse:collapse';
      table.innerHTML = '<thead><tr style="text-align:left;color:var(--text-muted)"><th>时间</th><th>会话</th><th>旧</th><th>新</th><th>重合</th></tr></thead>';
      const tbody = document.createElement('tbody');
      for (const row of data.rows.slice().reverse()) {
        const tr = document.createElement('tr');
        const cells = [
          new Date(row.at).toLocaleTimeString('zh-CN', { hour12: false }),
          String(row.chat || '').slice(0, 18),
          `${row.oldHits} 条 / ${row.oldChars} 字`,
          `${row.newHits} 条 / ${row.newChars} 字`,
          String(row.overlap)
        ];
        for (const value of cells) {
          const td = document.createElement('td');
          td.style.cssText = 'padding:4px 6px;border-top:1px solid var(--border-subtle)';
          td.textContent = value;
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      host.replaceChildren(table);
    } catch (error) {
      host.textContent = '读取失败：' + error.message;
    }
  }
  document.getElementById('shadowReload')?.addEventListener('click', load);
  load();
})();

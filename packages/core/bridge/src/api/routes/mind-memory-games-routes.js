// src/api/routes/mind-memory-games-routes.js
// 心智、双轨/核心记忆与游戏（宝可梦）路由

import { isPokemonSessionActive, readOwnerTips } from '../../disabled-stubs.js';
import { readDshCredential } from '../../web-search.js';
import { validateRoleWithBaseline } from '../../role-card.js';
import { normalizeMemoryAdapterConfig } from '../../memory/memory-adapter.js';
import { writeConfigPreservingDpapi } from '../../ops/dpapi-secrets.js';

export function registerMindMemoryGamesRoutes(add, deps) {
  const { log, geminiClient, cfg, fs, path, ROOT, readRoleState, socialV2, api, readJsonSafe, STATE_DIR, atomicWriteJson, validateRoleName, roleFilePath, readConfigObject, writeRoleContent, pending, REASONING_EFFORT_OPTIONS, REASONING_EFFORT_DEFAULT, text, social, appendActivity, reverse, agentTokenOk, v2SessionAllowed, v2ToolEnabled, mind, image, sleep, addInnerThought, getMindState, updateMood, grabGameShot, getDiariesList, hybridMemory, memoryAdapter, setCrossMemoryEnabled, memoryStore, createLayeredShadow, triggerMemoryBackfill, clearInnerThoughts, getDiaryContent, generateDailyDiary, ACTIVITY_LOG, runWorkerPrompt, ROLES_DIR, createCoreSlot } = deps;

  add({ method: 'GET', path: '/api/games/pokemon/status', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const pcfg = cfg.games?.pokemon ?? {};
            const stateDir = String(pcfg.stateDir ?? '');
            const hb = stateDir ? readJsonSafe(path.join(stateDir, 'heartbeat-state.json'), {}) : {};
            const ctx = stateDir ? readJsonSafe(path.join(stateDir, 'last-context.json'), {}) : {};
            let screenshot = null;
            let screenshotAt = 0;
            // 控制台轮询带 live=1：先让模拟器现拍（30 秒内复用），拍不到再退回最新历史截图。
            // 历史截图是她"看画面"时留下的，她一小时不看就会挂着一张旧图——这就是原来看不到最新情况的原因。
            // 手动点「刷新」会带 force=1，绕过缓存马上重拍。
            if (stateDir && /(?:^|[?&])live=1/.test(String(req.url || ''))) {
              const force = /(?:^|[?&])force=1/.test(String(req.url || ''));
              const live = await grabGameShot(stateDir, { force });
              if (live?.data) { screenshot = live.data; screenshotAt = live.shotAt; }
            }
            if (!screenshot) {
              try {
                const shotsDir = path.join(stateDir, '..', 'shots');
                const files = fs.readdirSync(shotsDir).filter((f) => f.endsWith('.png')).sort((a, b) => b.localeCompare(a));
                if (files.length) {
                  const ts = files[0].match(/(\d{13})/);
                  screenshotAt = ts ? Number(ts[1]) : 0;
                  const buf = fs.readFileSync(path.join(shotsDir, files[0]));
                  if (buf.length < 800 * 1024) screenshot = `data:image/png;base64,${buf.toString('base64')}`;
                }
              } catch { /* shots 目录不存在或读取失败就没有截图 */ }
            }
            // 视觉额度/模型/key 来源：MCP 每次看画面会写一份统计，控制台直接读，不用问模型。
            const vision = stateDir ? readJsonSafe(path.join(stateDir, 'vision-stats.json'), {}) : {};
            const plan = stateDir ? readJsonSafe(path.join(stateDir, 'plan.json'), {}) : {};
            sendJson({
              ok: true,
              enabled: pcfg.enabled === true,
              // 必须与 pokemon-heartbeat.js 的回落一致（game:pokemon），
              // 否则控制台显示的是私聊 key，而心跳实际用的是游戏会话 key，会让人误解记忆串了。
              chatKey: String(pcfg.chatKey || 'game:pokemon'),
              // 0 = 不限制（chainDelaySeconds>0），控制台滑块据此显示「不限制」
              tickMinutes: Number(pcfg.chainDelaySeconds) > 0 ? 0 : pcfg.tickMinutes,
              chainDelaySeconds: Number(pcfg.chainDelaySeconds) || 0,
              maxSessionMinutes: pcfg.maxSessionMinutes,
              heartbeat: hb,
              lastContext: ctx,
              // 她此刻的身体状态：控制台要能一眼看出「是她在睡觉所以没动」，别当成卡死
              sleep: (() => {
                try {
                  const s = mind.life.getSleepState();
                  return { sleeping: !!s.sleeping, why: s.why || '', until: s.until || null, energy: s.energy ?? null };
                } catch { return null; }
              })(),
              // 当前视觉模型配置（控制台的下拉框用它回填，改完走 /api/games/pokemon/vision）
              visionConfig: (() => {
                try {
                  const gameRoot = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
                  const g = JSON.parse(fs.readFileSync(path.join(gameRoot, 'config.json'), 'utf8'));
                  const vp = String(g.visionProvider || 'zhipu');
                  const model = vp === 'self' ? 'self'
                    : vp === 'opencode-go' ? 'deepseek-v4.1-flash'
                    : (g.zhipuModel || 'glm-4v-flash');
                  return { provider: vp, model, zhipuModel: g.zhipuModel || 'glm-4v-flash', fallbacks: Array.isArray(g.zhipuFallbackModels) ? g.zhipuFallbackModels : [] };
                } catch { return null; }
              })(),
              // 游戏专用大脑（模型/思考强度），控制台回填用
              brain: (() => {
                try {
                  const gr = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
                  const g = JSON.parse(fs.readFileSync(path.join(gr, 'config.json'), 'utf8'));
                  return { provider: g.brainProvider || '', model: g.brainModel || '', effort: g.brainEffort || '', globalProvider: String(cfg.dsh?.provider || ''), globalModel: String(cfg.dsh?.model || ''), globalEffort: String(cfg.dsh?.reasoningEffort || '') };
                } catch { return null; }
              })(),
              // 她此刻"正在干什么"：turn/start=在想、tool/call=在做什么、turn/end=空闲。
              // 由 DSH 事件流实时写进 live-status.json，控制台 2 秒轮询一次。
              live: (() => {
                try {
                  const gsd = String(cfg.games?.pokemon?.stateDir || '');
                  if (!gsd) return null;
                  const all = JSON.parse(fs.readFileSync(path.join(gsd, 'live-status.json'), 'utf8'));
                  const ck = String(cfg.games?.pokemon?.chatKey || 'game:pokemon');
                  return all[ck] || all['game:pokemon'] || null;
                } catch { return null; }
              })(),
              screenshot,
              screenshotAt,
              vision,
              plan,
              // 【2026-11-10】主人私聊提醒：现在能不能转给她 + 待读留言 + 最近流水。
              // 她玩的方式不一定是正式时段（控制台 stop 后长回合还在跑也算），所以用同一个在玩判定。
              playingNow: (() => { try { return isPokemonSessionActive(cfg); } catch { return false; } })(),
              liveWindowMinutes: Math.max(1, Number(pcfg.liveWindowMinutes) || 10),
              ownerNotes: (() => {
                try {
                  if (!stateDir) return { pending: [], history: [], tips: [] };
                  const now = Date.now();
                  const raw = readJsonSafe(path.join(stateDir, 'owner-note.json'), null) || {};
                  const pending = (Array.isArray(raw.notes) ? raw.notes : [])
                    .filter((n) => n && n.text && (!n.until || now < Number(n.until)))
                    .map((n) => ({ text: String(n.text), at: Number(n.at) || 0 }));
                  if (raw.text && (!raw.until || now < Number(raw.until))) {
                    pending.push({ text: String(raw.text), at: Number(raw.at) || 0 });
                  }
                  let history = [];
                  try {
                    const lines = fs.readFileSync(path.join(stateDir, 'owner-notes.jsonl'), 'utf8').trim().split('\n').slice(-5);
                    history = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
                  } catch { /* 还没有流水 */ }
                  // 长期常识（owner-tips.jsonl）：不随回合清空，游戏回合每回合会重念最近 8 条
                  const tips = stateDir ? readOwnerTips(stateDir, 12) : [];
                  return { pending, history, tips };
                } catch { return { pending: [], history: [], tips: [] }; }
              })(),
              emulatorHint: 'mGBA 需开着 ROM 且 Scripting 已加载 game-server.lua，她才能玩',
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/games/pokemon/achievements', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const pcfg = cfg.games?.pokemon ?? {};
            const stateDir = String(pcfg.stateDir ?? '');
            const doc = stateDir ? readJsonSafe(path.join(stateDir, 'achievements.json'), { games: {} }) : { games: {} };
            const embed = (e) => {
              if (!e) return null;
              let img = null;
              try {
                const b = fs.readFileSync(path.join(stateDir, 'achievements', String(e.shot)));
                if (b.length < 800 * 1024) img = `data:image/png;base64,${b.toString('base64')}`;
              } catch { /* 截图文件没了就只给文字 */ }
              return { label: e.label, at: e.at, img };
            };
            const games = {};
            for (const [gname, gd] of Object.entries(doc.games || {})) {
              games[gname] = {
                badges: Object.fromEntries(Object.entries(gd.badges || {}).map(([k, v]) => [k, embed(v)])),
                elite4: Object.fromEntries(Object.entries(gd.elite4 || {}).map(([k, v]) => [k, embed(v)])),
                champion: embed(gd.champion),
                hallOfFame: embed(gd.hallOfFame),
              };
            }
            sendJson({ ok: true, games });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/games/pokemon/brain', desc: '游戏专用大脑：模型 + 思考强度，写进 Game/Pokemon/config.j on，下条消息生效',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            // 游戏专用大脑：模型 + 思考强度，写进 Game/Pokemon/config.json，下条消息生效
            const body = await readBody();
            const model = String(body.model ?? '').trim();
            const effort = String(body.effort ?? '').trim();
            const provider = String(body.provider ?? '').trim();
            // EFFORTS 在桥接抽离成 console-routes.js 时漏带了（运行时 ReferenceError：
            // 「设置失败：EFFORTS is not defined」）。这里直接用 DSH 的档位常量，并允许空=跟随全局。
            const EFFORTS = [...REASONING_EFFORT_OPTIONS, ''];
            // 模型不限死：不同 provider 的 id 完全不同（magpie 是 antigravity/xxx，workbuddy 是 deepseek-xxx）
            if (model && (model.length > 80 || /\s/.test(model))) { sendJson({ ok: false, error: `模型 id 不合法：${model}` }, 400); return; }
            if (!EFFORTS.includes(effort)) { sendJson({ ok: false, error: `不认识的思考强度：${effort}（可选 ${EFFORTS.filter(Boolean).join(' / ')} / 空=跟随全局）` }, 400); return; }
            const PROVIDERS = ['workbuddy-global', 'workbuddy', 'opencode-go', ''];
            if (!PROVIDERS.includes(provider)) { sendJson({ ok: false, error: `不认识的提供方：${provider}` }, 400); return; }
            const gameRoot = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
            const cfgPath = path.join(gameRoot, 'config.json');
            try {
              let g = {};
              try { g = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { g = {}; }
              g.brainProvider = provider;
              g.brainModel = model;
              g.brainEffort = effort;
              fs.writeFileSync(cfgPath, JSON.stringify(g, null, 2));
              live.modelSelectionEpoch += 1; // 让所有会话下一条消息重新应用模型
              log(`[games] 控制台把游戏大脑设为 ${provider || '(跟随全局)'} / ${model || '(跟随全局)'} / ${effort || '(跟随全局)'}；下次消息生效`);
              sendJson({ ok: true, provider, model, effort });
            } catch (e) { sendJson({ ok: false, error: e?.message ?? String(e) }, 500); }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/games/pokemon/vision', desc: '控制台选视觉模型：直接改 Game/Pokemon/config.j on',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            // 控制台选视觉模型：直接改 Game/Pokemon/config.json
            //（MCP 每次调用都现读这个文件，所以改完立即生效，不用重启）
            const body = await readBody();
            const model = String(body.model ?? '').trim();
            const ALLOWED = ['self', 'opencode-go', 'glm-4.6v-flash', 'glm-4v-flash', 'glm-4.5v', 'glm-4v-plus', 'glm-4.1v-thinking-flash'];
            if (!ALLOWED.includes(model)) {
              sendJson({ ok: false, error: `不认识的模型：${model}（可选 ${ALLOWED.join(' / ')}）` }, 400);
              return;
            }
            const gameRoot = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
            const cfgPath = path.join(gameRoot, 'config.json');
            try {
              let g = {};
              try { g = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { g = {}; }
              if (model === 'self') {
                // 「她自己看」：不走任何外部视觉接口，截图直接交给她自己的多模态大脑（WorkBuddy 国内版 DS4.1）。
                g.visionProvider = 'self';
              } else {
                g.visionProvider = 'zhipu';
                g.zhipuModel = model;
              }
              const fb = (Array.isArray(g.zhipuFallbackModels) ? g.zhipuFallbackModels : ['glm-4v-flash', 'glm-4.5v'])
                .filter((m) => m && m !== model);
              if (!fb.length) fb.push('glm-4v-flash');
              g.zhipuFallbackModels = Array.from(new Set(fb)).slice(0, 3);
              fs.writeFileSync(cfgPath, JSON.stringify(g, null, 2));
              log(`[games] 控制台把视觉主模型改成 ${model}（备用：${g.zhipuFallbackModels.join('、')}）`);
              sendJson({ ok: true, model: g.zhipuModel, fallbacks: g.zhipuFallbackModels });
            } catch (e) {
              sendJson({ ok: false, error: e?.message ?? String(e) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/games/pokemon/vision/test', desc: '「测试连接」：拿当前选中的视觉模型真打一次，返回通不通、多快、读没读出字。',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            // 「测试连接」：拿当前选中的视觉模型真打一次，返回通不通、多快、读没读出字。
            // 测试图用 shots 里最近一张现成截图——桥接的设计铁则是不碰模拟器。
            const body = await readBody();
            const model = String(body.model ?? '').trim();
            const gameRoot = path.dirname(String(cfg.games?.pokemon?.stateDir ?? ''));
            let g = {};
            try { g = JSON.parse(fs.readFileSync(path.join(gameRoot, 'config.json'), 'utf8')); } catch { g = {}; }
            if (model === 'self') {
              sendJson({
                ok: true, kind: 'self', model, ms: 0,
                note: `不调外部视觉接口：截图直接交给她的游戏会话模型（${g.brainProvider || cfg.dsh?.provider || 'workbuddy'} / ${g.brainModel || cfg.dsh?.model || 'deepseek-v4.1-flash'}）`,
              });
              return;
            }
            let shot = null;
            try {
              const dir = path.join(gameRoot, 'shots');
              const newest = fs.readdirSync(dir)
                .filter((f) => f.toLowerCase().endsWith('.png'))
                .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
                .sort((a, b) => b.m - a.m)[0];
              if (newest) shot = path.join(dir, newest.f);
            } catch { shot = null; }
            if (!shot) {
              sendJson({ ok: false, model, error: 'shots 目录里没有截图可测，先让她 game_look 看一次再来测' });
              return;
            }
            // OpenCode Go 视觉：key 从 DSH 凭据读；必须带 x-opencode-session（实测缺了直接 400）
            if (model === 'opencode-go') {
              const ocKey = readDshCredential('OPENCODE_API_KEY');
              if (!ocKey) { sendJson({ ok: false, model, error: '没有 OPENCODE_API_KEY（DSH 凭据里未配置 opencode-go）' }); return; }
              const t0o = Date.now();
              try {
                const png = fs.readFileSync(shot).toString('base64');
                const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${ocKey}`,
                    'x-opencode-session': 'hakimi-game-vision',
                    'user-agent': 'hakimi-game/1.0',
                  },
                  body: JSON.stringify({
                    model: 'deepseek-v4.1-flash',
                    max_tokens: 800,
                    temperature: 0.1,
                    messages: [{
                      role: 'user',
                      content: [
                        { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
                        { type: 'text', text: '一句话说出这张宝可梦游戏截图上能看到的文字或场景。' },
                      ],
                    }],
                  }),
                  signal: AbortSignal.timeout(25000),
                });
                const ms = Date.now() - t0o;
                if (!r.ok) {
                  const t = await r.text().catch(() => '');
                  log(`[games] 视觉测试 opencode-go：HTTP ${r.status} ${t.slice(0, 100)}`);
                  sendJson({ ok: false, model, ms, status: r.status, error: t.slice(0, 160), shot: path.basename(shot) });
                  return;
                }
                const j = await r.json();
                const preview = String(j?.choices?.[0]?.message?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
                log(`[games] 视觉测试 opencode-go：通，${ms}ms`);
                sendJson({ ok: true, model, ms, preview, shot: path.basename(shot) });
              } catch (e) {
                log(`[games] 视觉测试 opencode-go：${e?.message ?? e}`);
                sendJson({ ok: false, model, ms: Date.now() - t0o, error: String(e?.message ?? e).slice(0, 160) });
              }
              return;
            }
            const key = String(g.zhipuKey || cfg.gemini?.apiKey || '').trim();
            if (!key) {
              sendJson({ ok: false, model, error: '没有 key：游戏 config.json 的 zhipuKey 和主 config 的 gemini.apiKey 都是空的' });
              return;
            }
            const t0 = Date.now();
            try {
              const png = fs.readFileSync(shot).toString('base64');
              const r = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                body: JSON.stringify({
                  model,
                  max_tokens: 300,
                  temperature: 0.1,
                  messages: [{
                    role: 'user',
                    content: [
                      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
                      { type: 'text', text: '一句话说出这张宝可梦游戏截图上能看到的文字或场景。' },
                    ],
                  }],
                }),
                signal: AbortSignal.timeout(20000),
              });
              const ms = Date.now() - t0;
              if (!r.ok) {
                const t = await r.text().catch(() => '');
                let code = '';
                let msg = t.slice(0, 200);
                try {
                  const j = JSON.parse(t);
                  code = String(j?.error?.code ?? '');
                  msg = String(j?.error?.message ?? msg);
                } catch { /* 非 JSON 错误体，保留原文 */ }
                log(`[games] 视觉测试 ${model}：HTTP ${r.status} ${code} ${msg.slice(0, 80)}`);
                sendJson({ ok: false, model, ms, status: r.status, code, error: msg.slice(0, 160), shot: path.basename(shot) });
                return;
              }
              const j = await r.json();
              const preview = String(j?.choices?.[0]?.message?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
              log(`[games] 视觉测试 ${model}：通，${ms}ms`);
              sendJson({ ok: true, model, ms, preview, shot: path.basename(shot) });
            } catch (e) {
              log(`[games] 视觉测试 ${model}：${e?.message ?? e}`);
              sendJson({ ok: false, model, ms: Date.now() - t0, error: String(e?.message ?? e).slice(0, 160) });
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/games/pokemon/control', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const action = String(body.action ?? '').trim();
            if (!['start', 'stop'].includes(action)) { sendJson({ ok: false, error: 'action 必须是 start/stop' }, 400); return; }
            const stateDir = String(cfg.games?.pokemon?.stateDir ?? '');
            if (!stateDir) { sendJson({ ok: false, error: '未配置 games.pokemon.stateDir' }, 400); return; }
            try {
              fs.mkdirSync(stateDir, { recursive: true });
              const tmp = path.join(stateDir, 'session-control.json.tmp');
              fs.writeFileSync(tmp, JSON.stringify({ action, at: Date.now(), source: 'console' }, null, 2));
              fs.renameSync(tmp, path.join(stateDir, 'session-control.json'));
              sendJson({ ok: true, action });
            } catch (e) {
              sendJson({ ok: false, error: e?.message ?? String(e) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/games/pokemon/tick', desc: '游戏回合间隔（分钟，0=不限制/连续）：写回 bridge config.json 并热更新内存',
        handler: async ({ readBody, sendJson }) => {
          {
            const body = await readBody();
            const n = Number(body.minutes);
            if (!Number.isFinite(n) || n < 0 || n > 30) { sendJson({ ok: false, error: '回合间隔必须是 0~30 分钟（0=不限制/连续）' }, 400); return; }
            const minutes = Math.round(n);
            try {
              const p = path.join(ROOT, 'config.json');
              const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
              raw.games = raw.games && typeof raw.games === 'object' ? raw.games : {};
              raw.games.pokemon = raw.games.pokemon && typeof raw.games.pokemon === 'object' ? raw.games.pokemon : {};
              // 0 = 不限制：不开无穷小定时器，而是打开"回合接力"（回合结束约 2 秒接下一回合）；
              // 空闲兜底仍是 tickMinutes（2 分钟），防止没收到 turn/end 时停摆。
              if (minutes === 0) {
                raw.games.pokemon.chainDelaySeconds = 2;
              } else {
                raw.games.pokemon.tickMinutes = minutes;
                raw.games.pokemon.chainDelaySeconds = 0;
              }
              fs.writeFileSync(p, JSON.stringify(raw, null, 2));
              // 心跳的 pcfg 指向这个对象；改了属性，下一次就用新值，不用重启
              if (cfg.games?.pokemon) {
                if (minutes === 0) cfg.games.pokemon.chainDelaySeconds = 2;
                else {
                  cfg.games.pokemon.tickMinutes = minutes;
                  cfg.games.pokemon.chainDelaySeconds = 0;
                }
              }
              log(minutes === 0
                ? '[games] 控制台把回合间隔设为「不限制」（回合结束约 2 秒接下一回合；空闲兜底 2 分钟）'
                : `[games] 控制台把回合间隔改为 ${minutes} 分钟（下一次心跳生效）`);
              sendJson({ ok: true, minutes, mode: minutes === 0 ? 'continuous' : 'interval' });
            } catch (e) {
              sendJson({ ok: false, error: e?.message ?? String(e) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/mind/status', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            let silenceLogs = [];
            try {
              if (fs.existsSync(mind.life.silenceFile)) {
                silenceLogs = fs.readFileSync(mind.life.silenceFile, 'utf8')
                  .split('\n').filter(Boolean)
                  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
                  .filter(Boolean).slice(-30).reverse();
              }
            } catch {}
            sendJson({
              ok: true,
              mind: getMindState(),
              diaries: getDiariesList(),
              deepMind: mind.getStatusReport(),
              intents: mind.intents ? mind.intents.getIntents() : [],
              // 展示口径与相处提醒一致：先按停联时长自然衰减
              relations: mind.social.loadRelations().map((r) => mind.social.decayRow(r)),
              people: hybridMemory.filesStore.listPeople({ limit: 100 }),
              styleProfiles: Array.isArray(live.styleProfiles) ? live.styleProfiles : [],
              silenceLogs,
              // 闸门状态一览（think-gate / 越界闸 / 当前推理档）
              gates: {
                thinkGate: cfg.dsh?.thinkGateEnabled !== false,
                boundaryGate: cfg.mind?.boundaryGateEnabled !== false,
                reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT)
              },
              personaDrafts: mind.wishes.getPersonaDrafts()
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/mind/intents', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, intents: mind.intents ? mind.intents.getIntents() : [] });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/intents/add', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const text = String(body.text || '').trim();
            if (!text) { sendJson({ ok: false, error: '待办内容不能为空' }, 400); return; }
            const dueAt = Number(body.dueAt) || Date.now();
            const intent = mind.intents ? mind.intents.addIntent({ text, dueAt, from: 'owner' }) : null;
            sendJson({ ok: !!intent, intent, intents: mind.intents ? mind.intents.getIntents() : [] });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/intents/cancel', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const ok = mind.intents ? mind.intents.cancelIntent(String(body.id || '')) : false;
            sendJson({ ok, intents: mind.intents ? mind.intents.getIntents() : [] });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/sleep/act', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            // act/action 都收：控制台与月盒文件桥字段名不同，写错字段会静默无效果
            const act = String(body.act || body.action || '');
            if (act === 'sleep') {
              mind.life.putToSleep({ durationHours: Number(body.hours) || 7, why: String(body.why || '主人哄睡'), source: '控制台哄睡' });
            } else if (act === 'wake') {
              mind.life.wakeUp('panel_wake', '控制台唤醒');
            }
            sendJson({ ok: true, sleep: mind.life.getSleepState() });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/mood', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const mood = updateMood(body);
            sendJson({ ok: true, mood });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/cross-memory', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const enabled = setCrossMemoryEnabled(body.enabled !== false);
            sendJson({ ok: true, enabled });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/gates', desc: '切换心智越界闸/思考分级闸门并持久化到 config.json',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
          const body = (await readBody()) || {};
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          if (typeof body.boundaryGateEnabled === 'boolean') {
            if (!cfg.mind || typeof cfg.mind !== 'object') cfg.mind = {};
            cfg.mind.boundaryGateEnabled = body.boundaryGateEnabled;
            file.mind = { ...(file.mind ?? {}), boundaryGateEnabled: body.boundaryGateEnabled };
          }
          if (typeof body.thinkGateEnabled === 'boolean') {
            if (!cfg.dsh || typeof cfg.dsh !== 'object') cfg.dsh = {};
            cfg.dsh.thinkGateEnabled = body.thinkGateEnabled;
            file.dsh = { ...(file.dsh ?? {}), thinkGateEnabled: body.thinkGateEnabled };
          }
          try {
            atomicWriteJson(configFile, file);
          } catch (error) {
            sendJson({ ok: false, error: `配置写入失败：${error?.message ?? error}` }, 500);
            return;
          }
          sendJson({
            ok: true,
            gates: {
              thinkGate: cfg.dsh?.thinkGateEnabled !== false,
              boundaryGate: cfg.mind?.boundaryGateEnabled !== false,
              reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
            },
          });
        } });

  add({ method: 'GET', path: '/api/memory/adapter', desc: '获取可插拔记忆适配器状态与接口契约',
        handler: async ({ req, sendJson }) => {
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
          sendJson({
            ok: true,
            ...(memoryAdapter ? memoryAdapter.getStatus() : { config: normalizeMemoryAdapterConfig(cfg.memoryAdapter), stats: {} }),
          });
        } });

  add({ method: 'POST', path: '/api/memory/adapter', desc: '保存可插拔记忆适配器配置并热生效',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
          const body = (await readBody()) || {};
          const prev = cfg.memoryAdapter || {};
          const keepApiKey = body.apiKey === undefined || body.apiKey === '';
          const mergedRaw = {
            ...prev,
            ...body,
            apiKey: keepApiKey ? (prev.apiKey || '') : String(body.apiKey || ''),
          };
          const normalized = normalizeMemoryAdapterConfig(mergedRaw);
          cfg.memoryAdapter = normalized;
          const configFile = path.join(ROOT, 'config.json');
          try {
            writeConfigPreservingDpapi(configFile, (disk) => {
              disk.memoryAdapter = { ...normalized };
            });
          } catch (error) {
            sendJson({ ok: false, error: `配置保存失败：${error?.message ?? error}` }, 500);
            return;
          }
          sendJson({
            ok: true,
            ...(memoryAdapter ? memoryAdapter.getStatus() : { config: { ...normalized, apiKey: '', hasApiKey: Boolean(normalized.apiKey) } }),
          });
        } });

  add({ method: 'POST', path: '/api/memory/adapter/test', desc: '测试可插拔记忆适配器检索连通性',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
          const body = (await readBody()) || {};
          if (!memoryAdapter) { sendJson({ ok: false, error: '记忆适配器未初始化' }, 503); return; }
          const query = String(body.query || '还记得我们聊过什么吗').trim();
          const chatKey = String(body.chatKey || 'group:000000000');
          const userId = String(body.userId || cfg.ownerQQ || '');
          const started = Date.now();
          const result = await memoryAdapter.retrieve({ chatKey, userId, query, maxChars: 600 });
          sendJson({
            ok: true,
            elapsedMs: Date.now() - started,
            engine: result?.engine || 'builtin',
            fallbackUsed: Boolean(result?.fallbackUsed),
            externalError: result?.externalError || '',
            promptPreview: String(result?.promptText || '').slice(0, 400),
          });
        } });

  add({ method: 'GET', path: '/api/hybrid-memory/stats', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const stats = await hybridMemory.getFullStats();
            sendJson({ ok: true, stats });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/hybrid-memory/toggle-vector', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const targetEnabled = body.enabled !== undefined ? !!body.enabled : !hybridMemory.vectorEnabled;
            await hybridMemory.setVectorEnabled(targetEnabled);
            if (!cfg.mind) cfg.mind = {};
            cfg.mind.vectorEnabled = targetEnabled;
            try {
              const configFile = path.join(ROOT, 'config.json');
              const file = readConfigObject(configFile);
              file.mind = { ...(file.mind ?? {}), vectorEnabled: targetEnabled };
              atomicWriteJson(configFile, file);
            } catch (error) {
              log(`⚠️ [hybrid-memory] 向量开关持久化失败（本次仅内存生效）：${error?.message ?? error}`);
            }
            const stats = await hybridMemory.getFullStats();
            sendJson({ ok: true, enabled: targetEnabled, stats });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/hybrid-memory/unload-vram', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            await hybridMemory.vectorStore.unload();
            const stats = await hybridMemory.getFullStats();
            sendJson({ ok: true, stats, message: '已成功向 Ollama 发送模型卸载指令，显存已清空释放' });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/hybrid-memory/test-retrieve', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const query = String(body.query || '');
            const chatKey = String(body.chatKey || 'group:000000000');
            const userId = String(body.userId || cfg.ownerQQ || '');
            const result = memoryAdapter
              ? await memoryAdapter.retrieve({ chatKey, userId, query, maxChars: 1000 })
              : await hybridMemory.retrieve({ chatKey, userId, query, maxChars: 1000 });
            sendJson({ ok: true, query, result });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/hybrid-memory/facts', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const query = String(url.searchParams.get('q') || '');
            const facts = hybridMemory.filesStore.listFacts({ query, limit: 100 });
            sendJson({ ok: true, facts });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/hybrid-memory/facts/add', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const chatKey = String(body.chatKey || '*');
            const text = String(body.text || '').trim();
            const kind = String(body.kind || 'event');
            const targetUser = body.targetUser ? String(body.targetUser) : null;
            if (!text) { sendJson({ ok: false, error: '记忆文本不能为空' }, 400); return; }
            // remember 现在是异步的（要顺路取向量），必须 await，否则前端拿到的是旧文件列表
            await hybridMemory.remember({ chatKey, text, kind, targetUser, importance: Number(body.importance) || 3 });
            sendJson({ ok: true, facts: hybridMemory.filesStore.listFacts({ limit: 100 }) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/hybrid-memory/facts/delete', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const ok = hybridMemory.filesStore.deleteFact(body.index);
            sendJson({ ok, facts: hybridMemory.filesStore.listFacts({ limit: 100 }) });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/hybrid-memory/people', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const query = String(url.searchParams.get('q') || '');
            const people = hybridMemory.filesStore.listPeople({ query, limit: 100 });
            sendJson({ ok: true, people });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/memory/stats', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, ...memoryStore.stats() });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/memory/corrections', desc: '记忆纠错记录（用户说「不对/记错了」时记下的上一轮召回）',
        handler: async ({ sendJson }) => {
          {
            let items = [];
            try {
              const file = path.join(STATE_DIR, 'memory-corrections.jsonl');
              const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
              items = text.split('\n').filter(Boolean).slice(-100)
                .map((line) => { try { return JSON.parse(line); } catch { return null; } })
                .filter(Boolean).reverse();
            } catch { /* 文件坏了就当没有 */ }
            sendJson({ ok: true, items });
          }
        } });

  add({ method: 'POST', path: '/api/memory/corrections/resolve', desc: '处理一条纠错候选（ignore / disable / replace）',
        handler: async ({ sendJson, readBody }) => {
          {
            const body = await readBody();
            const id = String(body.id || '');
            const action = String(body.action || '');
            const oldText = String(body.oldText || '').trim();
            const newText = String(body.newText || '').trim();
            if (!['ignore', 'disable', 'replace', 'done'].includes(action)) {
              sendJson({ ok: false, error: 'action 只能是 ignore / disable / replace / done' });
              return;
            }
            if (action !== 'ignore' && action !== 'done' && !oldText) {
              sendJson({ ok: false, error: '缺少 oldText（要处理哪一条记忆）' });
              return;
            }
            if (action === 'replace' && !newText) {
              sendJson({ ok: false, error: '缺少 newText（正确内容）' });
              return;
            }
            const file = path.join(STATE_DIR, 'memory-corrections.jsonl');
            let items = [];
            try {
              items = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
                .map((line) => { try { return JSON.parse(line); } catch { return null; } })
                .filter(Boolean);
            } catch { /* 没有记录文件 */ }
            const rec = items.find((x) => (x.id && x.id === id) || (!x.id && id && `${x.at}|${x.chatKey}` === id));
            if (!rec) {
              sendJson({ ok: false, error: '没有这条纠错记录' });
              return;
            }
            let changed = 0;
            try {
              if (action === 'disable' || action === 'replace') {
                // 记错的那条不删，标冷（默认不再参与检索，控制台还能看到）。
                changed = memoryStore.setColdByText(oldText, 1);
              }
              if (action === 'replace') {
                // 正确内容按一条新记忆写入；bypassDedupe 防止它被那条错记忆的向量挡掉。
                await hybridMemory.addMemories([{
                  key: rec.chatKey || '*',
                  kind: 'gist',
                  text: newText,
                  source: 'correction',
                  importance: 3,
                  bypassDedupe: true
                }]);
              }
            } catch (error) {
              sendJson({ ok: false, error: `处理失败：${error?.message ?? error}` });
              return;
            }
            // disable / replace 只处理单条记忆，记录保持 pending，等用户点「完成」；
            // ignore / done 才把整条纠错记录收尾。
            rec.status = action === 'ignore' ? 'ignored' : (action === 'done' ? 'resolved' : 'pending');
            rec.lastAction = { action, oldText: oldText || null, newText: newText || null, changed, at: new Date().toISOString() };
            if (action === 'ignore' || action === 'done') rec.resolvedAt = rec.lastAction.at;
            rec.actions = [...(Array.isArray(rec.actions) ? rec.actions : []), rec.lastAction].slice(-20);
            try {
              const tmp = `${file}.tmp`;
              fs.writeFileSync(tmp, items.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
              fs.renameSync(tmp, file);
            } catch (error) {
              sendJson({ ok: false, error: `写回纠错记录失败：${error?.message ?? error}` });
              return;
            }
            sendJson({ ok: true, item: rec, changed });
          }
        } });

  add({ method: 'GET', path: '/api/memory/star', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            try {
              live.layeredShadow ||= createLayeredShadow({ root: ROOT, log });
              sendJson({ ok: true, cards: live.layeredShadow.viewCards({ limit: 3000 }) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/memory/shadow', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            try {
              live.layeredShadow ||= createLayeredShadow({ root: ROOT, log });
              sendJson({ ok: true, ...live.layeredShadow.shadowReport({ limit: 30 }) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/memory/star/read', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            try {
              live.layeredShadow ||= createLayeredShadow({ root: ROOT, log });
              const id = String(url.searchParams.get('id') || '');
              const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
              sendJson({ ok: true, ...live.layeredShadow.readCard(id, { offset }) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/memory/star/patch', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            try {
              const body = await readBody();
              live.layeredShadow ||= createLayeredShadow({ root: ROOT, log });
              sendJson({ ok: true, card: live.layeredShadow.patchCard(body.id, body.patch || {}) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/memory/backfill', desc: '手动触发历史回填（并发安全：进行中时返回提示）',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            // 手动触发历史回填（并发安全：进行中时返回提示）
            void triggerMemoryBackfill().then((r) => log(`[memory] 手动回填触发完成：${JSON.stringify(r.stats ?? r)}`));
            sendJson({ ok: true, started: true });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/mind/diary', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const date = String(url.searchParams.get('date') || '').trim();
            if (!date) { sendJson({ ok: false, error: '缺少 date 参数' }, 400); return; }
            const content = getDiaryContent(date);
            if (content === null) { sendJson({ ok: false, error: '日记不存在' }, 404); return; }
            sendJson({ ok: true, date, content });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/generate-diary', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const res = await generateDailyDiary({
                geminiClient,
                activityLogPath: ACTIVITY_LOG,
                ownerQQ: cfg.ownerQQ,
                // 同上：日记是全局文件，不写私聊原话进去
                includePrivateLog: false,
                generateText: (prompt) => runWorkerPrompt(prompt, { timeoutMs: 90000, label: 'diary' })
              });
              sendJson({ ok: true, ...res, diaries: getDiariesList() });
            } catch (err) {
              sendJson({ ok: false, error: err?.message || String(err) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/mind/persona-drafts', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, drafts: mind.wishes.getPersonaDrafts() });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/persona-drafts/submit', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (!v2ToolEnabled('personaDraft')) { sendJson({ ok: false, error: '工具未启用：qq_submit_persona_draft' }, 403); return; }
            if (!String(body.after || '').trim()) { sendJson({ ok: false, error: 'after（想改成什么样）不能为空' }, 400); return; }
            const draft = mind.wishes.addPersonaDraft({
              targetFile: String(body.targetFile || readRoleState().role || '人设卡哈基米'),
              title: body.title,
              before: body.before,
              after: body.after,
              reason: body.reason
            });
            if (!draft) { sendJson({ ok: false, error: '这份人设上已有一条待审草稿，等主人裁决后再提' }, 409); return; }
            log(`[人设申请] 收到草稿《${draft.title}》→ roles/${draft.targetFile}.md（待审）`);
            mind.ledger.record('decision', { what: 'persona-draft', chatKey: key, title: draft.title, why: draft.reason });
            sendJson({ ok: true, draft });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mind/persona-drafts/act', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const id = String(body.id || '');
            const action = String(body.action || '');
            if (!['approve', 'rework', 'reject'].includes(action)) { sendJson({ ok: false, error: 'action 只能是 approve/rework/reject' }, 400); return; }
            if (action !== 'approve') {
              const draft = mind.wishes.actPersonaDraft(id, action, String(body.note || ''));
              if (!draft) { sendJson({ ok: false, error: '草稿不存在或已裁决过' }, 404); return; }
              log(`[人设申请] ${action === 'rework' ? '返工' : '拒绝'}《${draft.title}》`);
              sendJson({ ok: true, draft });
              return;
            }
            const pendingDraft = (mind.wishes.listPersonaDrafts?.() || []).find((d) => d && d.id === id && d.status === 'pending');
            if (!pendingDraft) { sendJson({ ok: false, error: '草稿不存在或已裁决过' }, 404); return; }
            try {
              const roleName = pendingDraft.targetFile;
              const roleFile = roleFilePath(validateRoleName(roleName));
              if (!fs.existsSync(roleFile)) throw new Error(`人格文件不存在：roles/${roleName}.md`);
              const content = fs.readFileSync(roleFile, 'utf8');
              if (pendingDraft.before && !content.includes(pendingDraft.before)) {
                throw new Error('原文片段已不在现版人设里（可能人设改过版），为防错位没有落盘，请手工处理');
              }
              const next = pendingDraft.before ? content.replace(pendingDraft.before, pendingDraft.after) : content + '\n\n' + pendingDraft.after;
              const baselineFile = path.join(STATE_DIR, 'role-contract-baseline.json');
              const lockCheck = validateRoleWithBaseline({ baselineFile, roleName, beforeText: content, afterText: next });
              if (!lockCheck.ok) {
                throw new Error(`触碰了人设卡锁定区（${lockCheck.violations.join('、')}），禁止覆盖核心契约段`);
              }
              const backupDir = path.join(ROLES_DIR, 'backup');
              fs.mkdirSync(backupDir, { recursive: true });
              const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
              fs.writeFileSync(path.join(backupDir, `${roleName}.${stamp}.md`), content, 'utf8');
              writeRoleContent(roleName, next);
              const draft = mind.wishes.actPersonaDraft(id, 'approve', String(body.note || ''));
              const applied = mind.wishes.markPersonaDraftApplied(draft.id, true);
              log(`[人设申请] 已批准并应用《${draft.title}》→ roles/${roleName}.md（原版备份于 roles/backup/）`);
              sendJson({ ok: true, draft: applied, applied: true });
            } catch (error) {
              log(`[人设申请] 校验或应用失败《${pendingDraft.title}》: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `批准拦截：${error?.message ?? error}` }, 400);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/mind/outbound-log', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const dayKey = (ms) => {
              const d = new Date(ms);
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            };
            const kinds = new Set(['decision', 'silence', 'send']);
            const rows = [];
            for (const offset of [0, 86400000]) {
              const file = path.join(ROOT, 'data', 'ledger', `${dayKey(Date.now() - offset)}.jsonl`);
              try {
                const text = fs.readFileSync(file, 'utf8');
                for (const line of text.split('\n')) {
                  if (!line) continue;
                  try { const row = JSON.parse(line); if (kinds.has(row.kind)) rows.push(row); } catch {}
                }
              } catch {}
            }
            rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
            sendJson({ ok: true, rows: rows.slice(0, 80) });
            return;
          }
        } });

  add({ method: ['GET', 'POST'], path: '/api/memory/core', desc: '核心记忆槽读写管理',
        handler: async ({ live, req, sendJson, readBody }) => {
          try {
            live.coreSlot ||= createCoreSlot({ file: path.join(STATE_DIR, 'core-memory.json'), log });
            if (req.method === 'GET') {
              if (!live.coreSlot.list().length) {
                live.coreSlot.seedIfEmpty([
                  { text: '群里按系统配置称呼他，私聊才叫主人；别人起哄喊"主人"是玩笑，别跟着叫。', visibility: 'shared' },
                  { text: '主人周一到周六上班（大小周），10 点上班、19:30 下班，经常加班到很晚。', visibility: 'private' },
                  { text: '私聊里的事不要拿到群里说。', visibility: 'shared' }
                ]);
              }
              sendJson({ ok: true, items: live.coreSlot.list(), candidates: live.coreSlot.listCandidates(), max: live.coreSlot.MAX_ITEMS });
              return;
            }
            const body = await readBody();
            if (body.action === 'remove') live.coreSlot.remove(String(body.id));
            else if (body.action === 'approve') live.coreSlot.approveCandidate(String(body.id));
            else if (body.action === 'ignore') live.coreSlot.ignoreCandidate(String(body.id));
            else live.coreSlot.upsert({ id: body.id, text: body.text, visibility: body.visibility, expiresAt: body.expiresAt, enabled: body.enabled });
            sendJson({ ok: true, items: live.coreSlot.list(), candidates: live.coreSlot.listCandidates(), max: live.coreSlot.MAX_ITEMS });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
        } });

  // ── B4 + A6：记忆主动连线、两段翻找与空闲联想 ─────────────────────────────
  add({ method: 'POST', path: '/api/memory/link', desc: '建立两条记忆的关联边（A6）',
        handler: async ({ req, sendJson, readBody }) => {
          const body = await readBody();
          const key = String(body.key || '').trim();
          if (req.headers['x-agent-token'] && (!key || !agentTokenOk(key, req.headers['x-agent-token']))) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const fromId = Number(body.fromId);
          const toId = Number(body.toId);
          if (key && !key.startsWith('private:')) {
            const a = hybridMemory.getMemoryById(fromId, { chatKey: key });
            const b = hybridMemory.getMemoryById(toId, { chatKey: key });
            if (!a || !b) {
              sendJson({ ok: false, error: '记忆不存在或群聊无权跨越私密边界连边' }, 403);
              return;
            }
          }
          const res = hybridMemory.linkMemories({ fromId, toId, kind: body.kind || 'related', note: body.note || '' });
          sendJson(res, res.ok ? 200 : 400);
        } });

  add({ method: 'GET', path: '/api/memory/browse', desc: '两段式记忆检索与详情（B4）',
        handler: async ({ url, sendJson }) => {
          const key = String(url.searchParams.get('key') || 'private:*').trim();
          const id = Number(url.searchParams.get('id') || 0);
          if (id > 0) {
            const item = hybridMemory.getMemoryById(id, { chatKey: key });
            sendJson(item ? { ok: true, item } : { ok: false, error: 'not_found' }, item ? 200 : 404);
            return;
          }
          const q = String(url.searchParams.get('query') || '').trim();
          const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') || 8)));
          const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
          const items = hybridMemory.browseMemories(key, { query: q, limit, offset });
          sendJson({ ok: true, key, count: items.length, items });
        } });

  add({ method: 'POST', path: '/api/memory/assoc', desc: '触发空闲跨记忆联想（A6）',
        handler: async ({ sendJson, readBody }) => {
          const body = await readBody().catch(() => ({}));
          const res = hybridMemory.runAssociation({ force: body.force !== false });
          sendJson(res, res.ok ? 200 : 500);
        } });

  // ── A1：安静期三件套（独白 / 书签 / 物理隔离秘密本）──────────────────────
  add({ method: ['GET', 'POST'], path: '/api/mind/bookmarks', desc: '跨夜意识书签（最多 3 张，72h）',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.method === 'GET') {
            sendJson({ ok: true, items: mind.bookmarks.list({ includeSettled: false }) });
            return;
          }
          const body = await readBody();
          const key = String(body.key || '').trim();
          if (req.headers['x-agent-token'] && (!key || !agentTokenOk(key, req.headers['x-agent-token']))) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const action = String(body.action || 'leave');
          const res = action === 'settle'
            ? mind.bookmarks.settle(body.id || body.text)
            : mind.bookmarks.leave({ text: body.text, note: body.note, chatKey: key });
          sendJson(res, res.ok ? 200 : 400);
        } });

  add({ method: ['GET', 'POST'], path: '/api/mind/solitude', desc: '物理隔离秘密本（严禁群聊读取）',
        handler: async ({ req, url, sendJson, readBody }) => {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') || 'private:owner');
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) {
              sendJson({ ok: false, error: 'agent token 无效' }, 403);
              return;
            }
            if (key.startsWith('group:')) {
              sendJson({ ok: false, error: '秘密本在群聊作用域物理锁定，不可读取' }, 403);
              return;
            }
            sendJson({ ok: true, items: mind.solitude.read({ chatKey: key, limit: 20 }) });
            return;
          }
          const body = await readBody();
          const key = String(body.key || 'private:owner');
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          if (key.startsWith('group:')) {
            sendJson({ ok: false, error: '秘密本禁止在群聊上下文写入' }, 403);
            return;
          }
          const res = mind.solitude.write({ text: body.text, tag: body.tag });
          sendJson(res, res.ok ? 200 : 400);
        } });

  // ── A3：个人文化库与五维动力学 ────────────────────────────────────────────
  add({ method: ['GET', 'POST'], path: '/api/mind/culture', desc: '个人文化库 CRUD 与五维动力学',
        handler: async ({ req, url, sendJson, readBody }) => {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') || 'private:*');
            const includeCandidates = url.searchParams.get('all') === '1';
            sendJson({ ok: true, items: mind.culture.list({ chatKey: key, includeCandidates }) });
            return;
          }
          const body = await readBody();
          const res = mind.culture.record(body);
          sendJson(res, res.ok ? 200 : 400);
        } });

  // ── A4：免批《体面守则》自省自改 ─────────────────────────────────────────
  add({ method: ['GET', 'POST'], path: '/api/mind/self-book', desc: '免批《体面守则》读写',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.method === 'GET') {
            sendJson({ ok: true, content: mind.selfBook.read() });
            return;
          }
          const body = await readBody();
          const key = String(body.key || '').trim();
          if (req.headers['x-agent-token'] && (!key || !agentTokenOk(key, req.headers['x-agent-token']))) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const res = mind.selfBook.edit({ content: body.content, reason: body.reason });
          sendJson(res, res.ok ? 200 : 400);
        } });
}

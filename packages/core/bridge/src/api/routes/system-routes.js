// src/api/routes/system-routes.js
// 系统状态、模式、角色、风格档案、白名单、DSH 模型与房间控制路由
import { readHoldMarker, writeHoldMarker, clearHoldMarker } from '../../ops/instance-lock.js';
import {
  buildRedactedDiagnosticsZip,
  classifyDiagnosticError,
  sanitizeActivityLogForDiag,
  sanitizeBridgeLogForDiag,
  sanitizeHealthSnapshotForDiag,
} from '../../ops/diagnostics-zip.js';
import { saveContractBaseline, validateRoleWithBaseline } from '../../role-card.js';
import {
  getDpapiConfigStatus,
  encryptConfigSecretsClone,
  decryptConfigSecretsClone,
  isDpapiCiphertext,
  maskSecretValue,
  writeConfigPreservingDpapi,
} from '../../ops/dpapi-secrets.js';

export function registerSystemRoutes(add, deps) {
  const { edition = 'agy', normalizeAntigravityCliConfig, creditLedger, openCodeGoLedger, antigravityCli, openAiCompat, log, tokenLedger, geminiClient, priceTable, cfg, fs, path, ROOT, CODE_ROOT, readRoleState, socialV2, snowlumaHealthSnapshot, readActivityTail, healthSnapshot, unwrap, api, normalizeModeInput, VALID_MODES, readJsonSafe, STATE_DIR, atomicWriteJson, cleanupSocialForModeChange, clearAllSocialV2Timers, drainAllPromptQueues, reconcileSessionPolicies, setupSleepTimerV2, scheduleProactiveCheckV2, sanitizeRoleName, writeRoleState, roleSummaries, ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES, validateRoleName, roleFilePath, readRoleContent, roleWarnings, roleCharStats, roleSectionReport, applyRoleInjectLimit, readConfigObject, validateRoleContent, writeRoleContent, knownPresetName, PRESET_NAMES, readPresetPromptText, presetPromptWarnings, presetStatus, installedPresetYaml, renderPresetPromptYaml, backupPresetFile, atomicWriteText, presetSourceYaml, listPresetBackups, PRESET_BACKUP_DIR, extractPresetPrefix, presetPromptBlockers, upsertStyleProfile, saveStyleProfilesStore, styleWindows, queueSlangTask, runStyleExtraction, pending, normalizeOwnerQQ, REASONING_EFFORT_OPTIONS, withTimeout, fetchModelCatalog, modelCatalogErrorLogged, getCreditOverview, getModelListWithRates, REASONING_EFFORT_DEFAULT, normalizeReasoningEffort, manualDirCommand, hardenStateDirAcl, SENSITIVE_RE, allowed, modeAllowed, escapeCqText, redactKnownTokensOnly, bot, text, enterActive, leaveActive, social, flushSummaries, currentRoleHintV2, getSocialV2State, ensureSession, deliverPrompt, appendActivity, saveSocialV2State, sessionPromises, modelAppliedSessions, reverse, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions, forgetAgentToken, seenForwardIds, saveState, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount, localDrawService, roomService, mind, image, ACTIVITY_LOG, cancelPendingEntry, queued, queuedHintAt, drainPromptQueue, messageMediaStore, styleExtractionCooldowns, cancelSocialTimers, clearSocialV2Timers, DSH_CONTROL_TIMEOUT_MS, cancelAllSocialTimers, CONVERSATION_TOKENS, KNOWN_AGENT_TOKENS, releaseLock, syncSocialLoopTimer, STYLE_PROFILE_STATUS, runtimeOps, rotateSessionWithSummary, rotationState, blockGroupMemberAndSync, unblockGroupMemberAndSync, syncRecordsWithDenyMembers, instanceIdentity, HOLD_FILE, sendReceiptGuard } = deps;
  const isDsh = edition === 'dsh';
  const defaultDshProvider = isDsh ? 'workbuddy' : 'workbuddy-global';
  const defaultDshModel = isDsh ? 'deepseek-v4.1-flash' : 'deepseek-v4.1-flash-sg';
  const CODE_DIR = CODE_ROOT || ROOT;
  const rejectAgentOnly = (req, sendJson) => {
    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return true;
    }
    return false;
  };

  add({ method: 'GET', path: '/api/credits/summary', desc: 'WorkBuddy 积分汇总',
        handler: async ({ req, url, sendJson }) => {
          {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7));
          const date = String(url.searchParams.get('date') || '').trim() || null;
          sendJson(creditLedger.summary({ days, date }));
          }
        } });

  add({ method: 'GET', path: '/api/opencode-go/summary', desc: 'OpenCode Go 额度与分模型消耗汇总',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const scope = String(url.searchParams.get('scope') || 'cycle').trim();
          const refresh = url.searchParams.get('refresh') === '1';
          sendJson(await openCodeGoLedger.summary({ scope, refresh }));
        } });

  add({ method: 'GET', path: '/api/antigravity-cli', desc: 'Antigravity CLI（agy.exe）路由、会话与用量汇总',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli) { sendJson({ ok: false, error: 'antigravityCli 未初始化' }, 500); return; }
          const date = String(url.searchParams.get('date') || '').trim() || undefined;
          const hoursRaw = url.searchParams.get('hours');
          const hours = hoursRaw !== null && hoursRaw !== '' ? Number(hoursRaw) : undefined;
          sendJson({ ok: true, ...antigravityCli.getSummary({ date, hours }) });
        } });

  add({ method: 'GET', path: '/api/antigravity-cli/quota', desc: '只读探测 Antigravity CLI 官方配额（/usage）与 AI 积分（/credits）',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli || typeof antigravityCli.probeQuota !== 'function') {
            sendJson({ ok: false, error: 'antigravityCli 配额探测未就绪' }, 500);
            return;
          }
          const force = url.searchParams.get('refresh') === '1';
          const result = await antigravityCli.probeQuota({ force });
          sendJson(result);
        } });

  add({ method: 'GET', path: '/api/antigravity-cli/models', desc: '实时抓取 Antigravity CLI（agy.exe models）可用模型列表',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli || typeof antigravityCli.listModels !== 'function') {
            sendJson({ ok: false, error: 'antigravityCli 模型列表接口未就绪' }, 500);
            return;
          }
          const force = url.searchParams.get('refresh') === '1';
          const result = await antigravityCli.listModels({ force });
          sendJson(result);
        } });

  add({ method: 'POST', path: '/api/antigravity-cli/config', desc: '热更新 Antigravity CLI 路由与模型配置',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli) { sendJson({ ok: false, error: 'antigravityCli 未初始化' }, 500); return; }
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const merged = normalizeAntigravityCliConfig({
            ...(cfg.antigravityCli ?? {}),
            ...(file.antigravityCli ?? {}),
            ...(body && typeof body === 'object' ? body : {})
          });
          if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'roleCard') && merged.roleCard) {
            const cleanRole = sanitizeRoleName(merged.roleCard);
            if (!fs.existsSync(roleFilePath(cleanRole))) {
              sendJson({ ok: false, error: `角色「${cleanRole}」不存在（roles/${cleanRole}.md）` }, 400);
              return;
            }
            merged.roleCard = cleanRole;
          }
          writeConfigPreservingDpapi(configFile, (disk) => {
            disk.antigravityCli = merged;
          });
          cfg.antigravityCli = merged;
          antigravityCli.updateConfig(merged);
          if (isDsh) {
            log(`控制台：Antigravity CLI 配置已热更新（enabled=${merged.enabled}, 私聊=${merged.privateEnabled}, 群聊=${merged.groupEnabled}, 模型=${merged.model}/${merged.effort}, 代理=${merged.proxyUrl || 'direct'}）`);
          } else {
            const dayNote = merged.persistentDaytimeEnabled
              ? `白天${String(merged.persistentDaytimeStartHour).padStart(2, '0')}:00~${String(merged.persistentDaytimeEndHour).padStart(2, '0')}:00=${merged.persistentDaytimeIdleMinutes}m/夜间=${merged.persistentIdleMinutes}m`
              : `闲置=${merged.persistentIdleMinutes}m`;
            const srcList = Array.isArray(merged.resetBroadcastSources) ? merged.resetBroadcastSources.join('+') : '';
            const broadcastNote = merged.resetBroadcastEnabled
              ? `[${srcList || '无平台'}]→${merged.resetBroadcastGroupId || '自动首个白名单群'}${merged.resetBroadcastPrivateEnabled !== false ? '+主人私聊' : ''}${merged.resetBroadcastIncludeAnnounced !== false ? '(含预告)' : '(仅确认)'}`
              : '关';
            const fbNote = merged.fallbackModelEnabled && merged.fallbackModel
              ? `，AGY内部顶班=${merged.fallbackModel}/${merged.fallbackEffort}`
              : '，AGY内部顶班=关';
            log(`控制台：Antigravity CLI 配置已热更新（enabled=${merged.enabled}, 私聊=${merged.privateEnabled}, 群聊=${merged.groupEnabled}, 常驻=${merged.persistentEnabled ? dayNote : '关'}, 重置播报=${broadcastNote}, 模型=${merged.model}/${merged.effort}${fbNote}, 代理=${merged.proxyUrl || 'direct'}）`);
          }
          sendJson({ ok: true, ...antigravityCli.getSummary() });
        } });

  add({ method: 'POST', path: '/api/antigravity-cli/rotate', desc: '手动立即轮换 Antigravity CLI 对话',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli) { sendJson({ ok: false, error: 'antigravityCli 未初始化' }, 500); return; }
          const body = await readBody();
          const key = typeof body?.key === 'string' ? body.key.trim() : '';
          const rotated = key ? (antigravityCli.clearConversation(key, 'manual') ? 1 : 0) : antigravityCli.rotateAll('manual');
          sendJson({ ok: true, rotated, ...antigravityCli.getSummary() });
        } });

  add({ method: 'POST', path: '/api/antigravity-cli/probe-proxy', desc: '自动扫描本机代理端口并测试 Google CLI 连通性（0 Token）',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (!antigravityCli || typeof antigravityCli.probeProxy !== 'function') {
            sendJson({ ok: false, error: '当前版本未启用代理探测函数' }, 501);
            return;
          }
          const body = await readBody().catch(() => ({}));
          const scan = body?.scan === true;
          const url = scan ? '' : String(body?.proxyUrl ?? '').trim();
          const res = await antigravityCli.probeProxy(url);
          sendJson(res);
        } });

  add({ method: 'GET', path: '/api/tokens/summary', desc: 'token 用量汇总（控制台专用，支持按日期/时间窗过滤）',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          const date = String(url.searchParams.get('date') || '').trim() || undefined;
          const hoursRaw = url.searchParams.get('hours');
          const hours = hoursRaw !== null && hoursRaw !== '' ? Number(hoursRaw) : undefined;
          sendJson({
            ...tokenLedger.summary({ limit, date, hours }),
            gemini: geminiClient ? geminiClient.getStatus()?.usage : null,
            ledger: tokenLedger.stats()
          });
        } });

  add({ method: 'GET', path: '/api/tokens/series', desc: '用量时序',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
          const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
          const date = url.searchParams.get('date') || undefined;
          sendJson(tokenLedger.series({ hours, maxBuckets, date }));
        } });

  add({ method: 'GET', path: '/api/tokens/turns', desc: '单会话 turn 明细（支持按日期/时间窗过滤）',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          const date = String(url.searchParams.get('date') || '').trim() || undefined;
          const hoursRaw = url.searchParams.get('hours');
          const hours = hoursRaw !== null && hoursRaw !== '' ? Number(hoursRaw) : undefined;
          const detail = tokenLedger.conversation(key, { turnLimit: limit, date, hours });
          if (!detail) { sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404); return; }
          sendJson(detail);
        } });

  add({ method: 'GET', path: '/api/tokens/recent', desc: '最近记录（支持按日期/时间窗与模型过滤）',
        handler: async ({ req, url, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
          const date = String(url.searchParams.get('date') || '').trim() || undefined;
          const hoursRaw = url.searchParams.get('hours');
          const hours = hoursRaw !== null && hoursRaw !== '' ? Number(hoursRaw) : undefined;
          const model = String(url.searchParams.get('model') || '').trim() || undefined;
          sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit, { date, hours, model }) });
        } });

  add({ method: 'POST', path: '/api/tokens/reset', desc: '清空账本',
        handler: async ({ req, sendJson }) => {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          tokenLedger.reset();
          try { fs.writeFileSync(path.join(STATE_DIR, 'token-ledger-reset-at.txt'), String(Date.now()), 'utf8'); } catch {}
          log('控制台：token 用量账本已重置');
          sendJson({ ok: true });
        } });

  add({ method: 'GET', path: '/', desc: '',
        handler: async ({ req, res, url, sendJson, readBody, SECURITY_HEADERS }) => {
          {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
            try {
              res.end(fs.readFileSync(path.join(CODE_DIR, 'public', 'console.html'), 'utf8'));
            } catch {
              res.end('控制台页面缺失：bridge/public/console.html');
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/status', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const rs = readRoleState();
            // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
            // activity 是**全局**收发摘要（含其它群的发言片段与告警），ownerQQ/白名单属于管理信息，
            // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
            // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
            // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
            // —— ownerQQ / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
            // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
            if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
              sendJson({
                mode: live.currentMode,
                role: rs.role ?? null,
                roleMode: rs.mode ?? 'active',
                dshReady: live.dshReady,
                socialV2Paused: socialV2.paused,
              });
              return;
            }
            sendJson({
              mode: live.currentMode,
              closedAgentPreset: live.closedAgentPreset,
              role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              selfDisplayName: live.selfDisplayName || '',
              selfUserId: live.selfUserId || '',
              dshReady: live.dshReady,
              ownerQQ: cfg.ownerQQ ?? null,
              allowGroups: cfg.allow?.groups ?? [],
              allowPrivate: cfg.allow?.private ?? [],
              socialV2Paused: socialV2.paused,
              // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
              // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
              onebot: snowlumaHealthSnapshot(),
              snowluma: snowlumaHealthSnapshot(),
              gemini: geminiClient ? geminiClient.getStatus() : null,
              chatBrain: antigravityCli ? (() => {
                const s = antigravityCli.getSummary();
                return {
                  enabled: !!s.config?.enabled,
                  ready: !!s.ready,
                  privateEnabled: s.config?.privateEnabled !== false,
                  groupEnabled: s.config?.groupEnabled !== false,
                  fallbackToDsh: s.config?.fallbackToDsh !== false,
                  model: s.config?.model || '',
                  inCooldown: !!s.runtime?.inCooldown,
                  cooldownLeftSec: Number(s.runtime?.cooldownLeftSec || 0),
                  accountEmail: s.account?.email || '',
                  osUser: s.osUser || '',
                  loggedIn: !!s.account?.loggedIn,
                  dshModel: `${cfg.dsh?.provider || 'dsh'}/${cfg.dsh?.model || ''}`
                };
              })() : null,
              openAiCompat: openAiCompat ? (() => {
                const c = openAiCompat.getSummary()?.config || {};
                return {
                  enabled: !!c.enabled,
                  hasApiKey: !!c.hasApiKey,
                  privateEnabled: c.privateEnabled !== false,
                  groupEnabled: c.groupEnabled !== false,
                  baseUrl: c.baseUrl || '',
                  model: c.model || '',
                };
              })() : null,
              activity: readActivityTail(100)
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/health', desc: '接线体检：只给操作者看（智能体调用拿不到，它对本机服务/路径没有知情必要）。',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            // 接线体检：只给操作者看（智能体调用拿不到，它对本机服务/路径没有知情必要）。
            // 只读、不写盘；单项失败降级成 warn，绝不 500。
            sendJson(await healthSnapshot());
            return;
          }
        } });

  add({ method: 'GET', path: '/api/presets', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            let presets = [];
            try {
              const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
              presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
            } catch {}
            sendJson({ presets });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/mode', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            // 规范名与历史名都接受，落盘的始终是内部拼写（见 MODE_INPUT_ALIASES）。
            const requestedMode = normalizeModeInput(body.mode);
            if (!requestedMode) {
              sendJson({ ok: false, error: `mode 必须是 ${VALID_MODES.join(' / ')}（simulation 为 reserved2 的规范名）` }, 400);
              return;
            }
            const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
            const next = {
              mode: requestedMode,
              // 未显式传 preset 时保留原值；原值也没有就留空（= 用 DSH 默认 preset）。
              ...(body.closedAgentPreset !== undefined
                ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
                : { closedAgentPreset: String(existing.closedAgentPreset ?? '') })
            };
            atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
            // 用字符串判断而非真值判断：空串是「显式清空 preset」，也要生效。
            live.closedAgentPreset = next.closedAgentPreset;
            // 写穿到 DSH 设置。refreshMode() 每 5 秒跑一次且以 DSH 的值为准（插件的 base 保证
            // 该命名空间永远有值），所以只写本地 state/mode.json 会在下一次轮询时被静默回滚。
            // 写穿的是**内部拼写**（`simulation` 会写成 `reserved2`）：DSH 里那份值会被 refreshMode
            // 读回来当 `currentMode` 用，存规范名会让下游那些 `=== 'reserved2'` 判断失效。
            let dshSynced = false;
            try {
              // unwrap() 在 result.ok 为 false 时直接抛错，所以能执行到下一行即代表写穿已成功
              // （不要在这里再判断 updated?.ok —— 解包后的值恒为真，那样的分支是死代码）。
              unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
              dshSynced = true;
            } catch (error) {
              log(`控制台：模式写穿 DSH 设置失败（${error?.message ?? error}）；本次仅写本地，下次 DSH 轮询会覆盖回滚`);
            }
            // 下面这两个判断比较的是「模式真的变了吗」。必须用归一后的值：拿 `body.mode` 比，
            // 把 `simulation` 与 `reserved2` 当成两种模式，会在模式其实没变时清掉二代定时器与排队投递。
            if (live.currentMode === 'reserved' && requestedMode !== 'reserved') {
              cleanupSocialForModeChange();
              log('控制台：模式离开一代仿真模式，清理社交状态');
            }
            if (live.currentMode === 'reserved2' && requestedMode !== 'reserved2') {
              clearAllSocialV2Timers();
              drainAllPromptQueues('模式切换，已取消排队中的投递');
              log('控制台：模式离开二代仿真模式，清理 reserved2 定时器与排队投递');
            }
            live.currentMode = requestedMode;
            live.lastMode = requestedMode;
            reconcileSessionPolicies();
            syncSocialLoopTimer();
            if (requestedMode === 'reserved2') {
              for (const key of socialV2.conversations.keys()) {
                setupSleepTimerV2(key);
                scheduleProactiveCheckV2(key);
              }
              log('控制台：模式进入二代仿真模式，重建有限睡眠定时器');
            }
            log(`控制台：模式已设置为 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [仅本地，DSH 未同步]'}`);
            sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/role', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const rs = readRoleState();
            if (body.role && typeof body.role === 'string') {
              const name = sanitizeRoleName(body.role);
              if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
                sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
                return;
              }
              writeRoleState(name, rs.mode);
              log(`控制台：角色已设置为 ${name}`);
              sendJson({ ok: true, role: name });
            } else {
              writeRoleState(null, rs.mode);
              log('控制台：角色已清除');
              sendJson({ ok: true, role: null });
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/role-mode', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const rs = readRoleState();
            const mode = body.mode === 'silent' ? 'silent' : 'active';
            writeRoleState(rs.role, mode);
            log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
            sendJson({ ok: true, roleMode: mode });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/roles', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const rs = readRoleState();
            const summaries = roleSummaries();
            sendJson({
              // roles 保持「人格名字符串数组」的既有契约（scripts/test-console.mjs 等调用方依赖它）；
              // 富信息放在 summaries 里，新老调用方互不影响。
              roles: summaries.map((role) => role.name),
              summaries,
              current: rs.role ?? null,
              cliEnabled: cfg.antigravityCli?.enabled === true,
              cliRoleCard: cfg.antigravityCli?.enabled === true ? String(cfg.antigravityCli.roleCard || '').trim() : '',
              limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: live.roleInjectMaxChars },
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/roles/content', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            let name;
            try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
            const content = readRoleContent(name);
            sendJson({
              ok: true,
              name,
              content,
              chars: content.length,
              bytes: Buffer.byteLength(content, 'utf8'),
              warnings: roleWarnings(content),
              limits: { injectMaxChars: live.roleInjectMaxChars },
              stats: roleCharStats(content),
              // 每个小节在各模式下是否会被注入，供控制台预览「这条规则到底生不生效」
              sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/roles/limit', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const next = applyRoleInjectLimit(body.maxInjectChars);
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            file.role = { ...(file.role ?? {}), maxInjectChars: next };
            atomicWriteJson(configFile, file);
            cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
            live.roleInjectMaxChars = next;
            log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
            sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/roles/create', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let name; let content;
            try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
            catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
            writeRoleContent(name, content);
            try { saveContractBaseline(path.join(STATE_DIR, 'role-contract-baseline.json'), name, content); } catch {}
            log(`控制台：创建人格「${name}」（${content.length} 字符）`);
            sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/roles/update', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let name; let content;
            try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
            catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
            const baselineFile = path.join(STATE_DIR, 'role-contract-baseline.json');
            const isAgentCall = Boolean(req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined);
            const confirmBaselineReset = body.confirmBaselineReset === true && !isAgentCall;
            if (!confirmBaselineReset) {
              const beforeText = readRoleContent(name);
              const lockCheck = validateRoleWithBaseline({
                baselineFile,
                roleName: name,
                beforeText,
                afterText: content,
              });
              if (!lockCheck.ok) {
                sendJson({
                  ok: false,
                  code: 'ROLE_LOCKED_SECTION_VIOLATION',
                  violations: lockCheck.violations,
                  error: `受锁人设安全红线段落不允许直接篡改（命中：${lockCheck.violations.join('、')}）；如需管理员主动重建基线请显式传入 confirmBaselineReset: true`,
                }, 403);
                return;
              }
            }
            writeRoleContent(name, content);
            if (confirmBaselineReset) {
              try { saveContractBaseline(baselineFile, name, content); } catch {}
            }
            log(`控制台：更新人格「${name}」（${content.length} 字符${confirmBaselineReset ? '，已重建契约基线' : ''}）`);
            sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/roles/rename', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let from; let to;
            try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
            catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
            if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
            if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
            fs.renameSync(roleFilePath(from), roleFilePath(to));
            try { saveContractBaseline(path.join(STATE_DIR, 'role-contract-baseline.json'), to, readRoleContent(to)); } catch {}
            const rs = readRoleState();
            const switched = rs.role === from;
            if (switched) writeRoleState(to, rs.mode);
            log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
            sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/roles/delete', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let name;
            try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
            fs.rmSync(roleFilePath(name));
            const rs = readRoleState();
            const cleared = rs.role === name;
            if (cleared) writeRoleState(null, rs.mode);
            log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
            sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/preset/sim-prompt', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const preset = knownPresetName(url.searchParams.get('preset'));
            if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
            try {
              const { prefix } = readPresetPromptText(preset);
              sendJson({
                ok: true,
                content: prefix,
                chars: prefix.length,
                bytes: Buffer.byteLength(prefix, 'utf8'),
                warnings: presetPromptWarnings(prefix),
                status: presetStatus(preset),
                presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
              });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: presetStatus(preset) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/preset/sim-prompt', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const preset = knownPresetName(body.preset);
            if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
            let nextText;
            try {
              const { text, prefix } = readPresetPromptText(preset);
              // 内容没变就不要写：写回会把折叠块规整成字面量块（值不变但排版变化），
              // 让一次"打开又保存"把整个提示词块变成全删全加的 diff，失去可复审性。
              const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
              if (normalized === prefix) {
                sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: fs.existsSync(installedPresetYaml(preset)), requiresRestart: false, status: presetStatus(preset) });
                return;
              }
              nextText = renderPresetPromptYaml(text, body.content, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? '校验失败' }, 400);
              return;
            }
            const warnings = presetPromptWarnings(body.content);
            let sourceBackup = null;
            try {
              sourceBackup = backupPresetFile(preset);
              atomicWriteText(presetSourceYaml(preset), nextText);
              // 同步到 DSH 实际读取的安装目录。
              // 注意：安装副本**不做仓库内备份**——它的内容与刚写好的源文件一致，
              // 备份它等于把含本机绝对路径的快照塞进仓库工作区，没有额外价值。
              const installed = installedPresetYaml(preset);
              if (fs.existsSync(installed)) {
                fs.copyFileSync(presetSourceYaml(preset), installed);
              }
            } catch (error) {
              // 尽力回滚源文件，避免留下半截状态
              if (sourceBackup && fs.existsSync(sourceBackup)) {
                try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch {}
              }
              sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
              return;
            }
            log(`控制台：${preset} 仿真提示词已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 条警告` : ''}；新开或轮换后的会话生效`);
            sendJson({
              ok: true,
              chars: String(body.content ?? '').length,
              warnings,
              synced: true,
              requiresRestart: false,
              status: presetStatus(preset),
            });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/preset/sim-prompt/backups', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const preset = knownPresetName(url.searchParams.get('preset'));
            if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
            try {
              sendJson({ ok: true, backups: listPresetBackups(preset) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? '读取备份失败' }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/preset/sim-prompt/restore', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const preset = knownPresetName(body.preset);
            if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
            try {
              const requested = String(body.file ?? '').trim();
              const candidates = listPresetBackups(preset).map((b) => b.file);
              const target = requested || candidates[0];
              // 只允许还原本预设目录下的备份文件，拒绝任何路径穿越
              if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return; }
              const backupPath = path.join(PRESET_BACKUP_DIR, target);
              const restored = fs.readFileSync(backupPath, 'utf8');
              const restoredPrefix = extractPresetPrefix(restored);
              if (restoredPrefix === null) { sendJson({ ok: false, error: '备份内容不是有效的预设文件' }, 400); return; }
              // 还原路径必须与保存路径同样严格：旧备份可能来自安全基线加入之前，
              // 直接还原会把弱化版提示词（缺「你没有本地工具」等不变量）写回去。
              // 不变量清单**按预设取**：一代本来就没有「你没有本地工具」这类工具面表述。
              const blockers = presetPromptBlockers(restoredPrefix, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
              if (blockers.length) {
                sendJson({ ok: false, error: `该备份不满足当前的安全不变量，拒绝还原：${blockers.join('；')}` }, 400);
                return;
              }
              backupPresetFile(preset);
              atomicWriteText(presetSourceYaml(preset), restored);
              const installed = installedPresetYaml(preset);
              if (fs.existsSync(installed)) fs.copyFileSync(presetSourceYaml(preset), installed);
              log(`控制台：${preset} 仿真提示词已还原自备份 ${target}；新开或轮换后的会话生效`);
              sendJson({ ok: true, restoredFrom: target, requiresRestart: false });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/style-profiles', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            sendJson({ profiles: live.styleProfiles, config: cfg.styleProfiles, writable: live.styleStoreWritable });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/style-profiles', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const name = String(body.name ?? '').trim();
            if (!name) { sendJson({ ok: false, error: '群友名字不能为空' }, 400); return; }
            const result = upsertStyleProfile(live.styleProfiles, name, {
              style: String(body.style ?? '').trim(),
              catchphrases: Array.isArray(body.catchphrases) ? body.catchphrases.map(String) : [],
              relation: String(body.relation ?? '').trim(),
              evidence: [],
            });
            if (result.created) result.entry.source = 'manual';
            saveStyleProfilesStore();
            log(`控制台：${result.created ? '新增' : '更新'}风格档案「${name}」`);
            sendJson({ ok: true, entry: result.entry, created: result.created });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/style-profiles/extract', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (cfg.styleProfiles?.enabled === false) { sendJson({ ok: false, error: '风格学习已关闭（styleProfiles.enabled=false）' }, 400); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (key && styleWindows.has(key)) {
              queueSlangTask(() => runStyleExtraction(key));
              sendJson({ ok: true, key });
            } else {
              const firstKey = styleWindows.keys().next().value;
              if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习的风格消息窗口' }, 400); return; }
              queueSlangTask(() => runStyleExtraction(firstKey));
              sendJson({ ok: true, key: firstKey });
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/style-profiles/config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            const merged = { ...(file.styleProfiles ?? {}), ...body };
            if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
            else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
            if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
            if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
            if (merged.injectMax !== undefined) merged.injectMax = Math.min(20, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
            if (merged.autoApprove !== undefined) merged.autoApprove = merged.autoApprove === true;
            file.styleProfiles = merged;
            atomicWriteJson(configFile, file);
            cfg.styleProfiles = { ...cfg.styleProfiles, ...merged };
            log('控制台：风格学习配置已更新');
            sendJson({ ok: true, config: cfg.styleProfiles });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/sessions', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const list = [];
            for (const [key, sessionId] of Object.entries(live.state.sessions)) {
              list.push({ key, sessionId, owner: key === `private:${String(cfg.ownerQQ ?? '')}` });
            }
            const targets = [];
            const seenT = new Set();
            const addTarget = (key, label, owner = false) => {
              if (!key || seenT.has(key)) return;
              seenT.add(key);
              targets.push({ key, label, owner, active: Boolean(live.state.sessions[key]) });
            };
            const ownerQQ = String(cfg.ownerQQ ?? '').trim();
            if (ownerQQ) addTarget(`private:${ownerQQ}`, `私聊 · ${ownerQQ}（管理员）`, true);
            for (const s of list) {
              const isP = s.key.startsWith('private:');
              addTarget(s.key, isP ? `私聊 · ${s.key.slice(8)}${s.owner ? '（管理员）' : ''}` : `群聊 · ${s.key.slice(6)}`, s.owner);
            }
            for (const q of (cfg.allow?.private || [])) {
              const sq = String(q).trim();
              if (sq) addTarget(`private:${sq}`, `私聊 · ${sq}${sq === ownerQQ ? '（管理员）' : ''}`, sq === ownerQQ);
            }
            for (const g of (cfg.allow?.groups || [])) {
              const sg = String(g).trim();
              if (sg) addTarget(`group:${sg}`, `群聊 · ${sg}`, false);
            }
            sendJson({ sessions: list, targets });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/pending', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const list = [];
            for (const [key, p] of pending.entries()) {
              list.push({
                key,
                kind: p.kind,
                sessionId: p.sessionId,
                ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
                ...(p.kind === 'question' ? { questions: p.questions } : {})
              });
            }
            sendJson({ pending: list });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/whitelist', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const deny = cfg.deny ?? { private: [], groups: [], members: [] };
            const blockRecords = typeof syncRecordsWithDenyMembers === 'function'
              ? syncRecordsWithDenyMembers(STATE_DIR, deny.members ?? [])
              : [];
            sendJson({
              allow: cfg.allow ?? { private: [], groups: [] },
              deny,
              ownerQQ: cfg.ownerQQ ?? null,
              autoBlock: cfg.security?.autoBlock !== false,
              autoBlockNotifyOwner: cfg.security?.autoBlockNotifyOwner !== false,
              blockRecords
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/whitelist', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const toNum = (arr) => Array.isArray(arr) ? [...new Set(arr.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)))] : undefined;
            const configFile = path.join(ROOT, 'config.json');
            // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 allow/deny/ownerQQ
            const file = readConfigObject(configFile);
            const allow = {
              private: toNum(body.allow?.private) ?? (file.allow?.private ?? []),
              groups: toNum(body.allow?.groups) ?? (file.allow?.groups ?? [])
            };
            const deny = {
              private: toNum(body.deny?.private) ?? (file.deny?.private ?? []),
              groups: toNum(body.deny?.groups) ?? (file.deny?.groups ?? []),
              members: toNum(body.deny?.members) ?? (file.deny?.members ?? [])
            };
            // 管理员 QQ 可在控制台输入；空值=清除管理员（fail-closed），非法值拒绝写入。
            let ownerQQ = cfg.ownerQQ ?? null;
            if (body.ownerQQ !== undefined) {
              try {
                ownerQQ = normalizeOwnerQQ(body.ownerQQ);
              } catch (error) {
                sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
                return;
              }
            }
            file.allow = allow;
            file.deny = deny;
            file.ownerQQ = ownerQQ;
            atomicWriteJson(configFile, file);
            cfg.allow = { private: allow.private, groups: allow.groups };
            cfg.deny = { private: deny.private, groups: deny.groups, members: deny.members };
            cfg.ownerQQ = ownerQQ;
            reconcileSessionPolicies();
            const blockRecords = typeof syncRecordsWithDenyMembers === 'function'
              ? syncRecordsWithDenyMembers(STATE_DIR, deny.members)
              : [];
            log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，成员黑名单: ${deny.members.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
            sendJson({ ok: true, allow, deny, ownerQQ, blockRecords });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/whitelist/unblock-member', desc: '从成员黑名单移除指定群成员并同步屏蔽记录',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const userId = String(body.userId ?? '').trim();
            if (!userId) {
              sendJson({ ok: false, error: 'userId 不能为空' }, 400);
              return;
            }
            if (typeof unblockGroupMemberAndSync !== 'function') {
              sendJson({ ok: false, error: '解除屏蔽处理器未初始化' }, 500);
              return;
            }
            const resObj = unblockGroupMemberAndSync(userId, { operator: 'console' });
            if (!resObj?.ok) {
              sendJson({ ok: false, error: resObj?.error || '解除屏蔽失败' }, 400);
              return;
            }
            const blockRecords = typeof syncRecordsWithDenyMembers === 'function'
              ? syncRecordsWithDenyMembers(STATE_DIR, resObj.denyMembers ?? [])
              : [];
            sendJson({ ok: true, userId, removed: resObj.removed, denyMembers: resObj.denyMembers, blockRecords });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/dsh/model', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const provider = String(url.searchParams.get('provider') || cfg.dsh?.provider || defaultDshProvider);
            const isActiveProvider = provider === String(cfg.dsh?.provider || '');
            let model = String(url.searchParams.get('model') || (isActiveProvider ? (cfg.dsh?.model || defaultDshModel) : '')).trim();
            const region = provider.includes('global') ? 'global' : 'cn';
            let options = REASONING_EFFORT_OPTIONS.slice();
            let labels = {};
            let providerDefault = null;
            let catalogSource = 'fallback';
            let catalog = null;
            try {
              if (!live.modelCatalogInFlight) {
                live.modelCatalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog')
                  .finally(() => { live.modelCatalogInFlight = null; });
              }
              catalog = unwrap(await live.modelCatalogInFlight, 'session/modelCatalog');
              const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
              if (!model && Array.isArray(group?.models) && group.models[0]?.id) {
                model = String(group.models[0].id);
              }
              const entry = (group?.models ?? []).find((m) => m?.id === model);
              const efforts = entry?.reasoning?.efforts ?? [];
              const advertised = efforts.map((e) => String(e?.id ?? '')).filter((id) => REASONING_EFFORT_OPTIONS.includes(id));
              if (advertised.length) {
                options = advertised;
                labels = Object.fromEntries(efforts.map((e) => [String(e.id), { name: e.name ?? '', description: e.description ?? '' }]));
                providerDefault = entry.reasoning.defaultEffort ?? null;
                catalogSource = 'dsh';
              }
            } catch (error) {
              const reason = String(error?.message ?? error);
              if (!modelCatalogErrorLogged.has(reason)) {
                modelCatalogErrorLogged.add(reason);
                log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
              }
            }

            // 模型清单按供应商区分：
            //   凡是 DSH 模型目录里有的分组（magpie / opencode-go / workbuddy*）-> 用该分组的模型清单，
            //   同时 WorkBuddy 系列按倍率补全提示并始终并行查询 CN/Global 账号剩余积分；
            //   目录里没有的 workbuddy* -> 沿用 WorkBuddy 内置清单（带倍率）。
            const isWorkBuddy = provider === 'workbuddy' || provider === 'workbuddy-global';
            const [cnCredits, globalCredits, rateModels] = await Promise.all([
              getCreditOverview('cn').catch(() => null),
              getCreditOverview('global').catch(() => null),
              (isWorkBuddy ? getModelListWithRates(region).catch(() => []) : Promise.resolve([]))
            ]);
            const rateById = new Map((Array.isArray(rateModels) ? rateModels : []).map((rm) => [String(rm.id), rm]));
            let creditOverview = region === 'cn' ? cnCredits : globalCredits;
            let models = [];
            const catalogGroup = (catalog?.groups ?? []).find((g) => g?.id === provider) || null;
            if (catalogGroup?.models?.length) {
              models = catalogGroup.models.map((m) => {
                const id = String(m?.id ?? '');
                const rm = rateById.get(id);
                return {
                  id,
                  name: String(m?.name ?? id ?? ''),
                  credits: rm?.credits || null,
                  badge: rm?.badge || '',
                  description: rm?.description || rm?.desc || '',
                  rate: rm?.credits || null,
                };
              }).filter((m) => m.id);
            } else if (provider === 'dsh-magpie-connect') {
              models = [];
            } else {
              models = Array.isArray(rateModels) ? rateModels : [];
            }

            const PROVIDER_LABELS = isDsh
              ? {
                  workbuddy: 'WorkBuddy (国内版)',
                  'workbuddy-global': 'WorkBuddy Global (国际版)',
                  'deepseek-account': 'DeepSeek 官方账号',
                  'opencode-go': 'OpenCode Go',
                  'dsh-magpie-connect': 'Magpie 网关（Antigravity 订阅）'
                }
              : {
                  'dsh-magpie-connect': 'Magpie 网关（Antigravity 订阅）',
                  'workbuddy-global': 'WorkBuddy Global (国际版 · 专线推荐)',
                  workbuddy: 'WorkBuddy (国内版)',
                  'opencode-go': 'OpenCode Go（DSH 已接入 · 订阅额度）',
                  'deepseek-account': 'DeepSeek 官方账号'
                };
            const routableSet = new Set(Array.isArray(catalog?.routableProviders) ? catalog.routableProviders.map(String) : []);
            const catalogGroups = Array.isArray(catalog?.groups) ? catalog.groups : [];
            const providers = [];
            const seenProviders = new Set();
            for (const g of catalogGroups) {
              const id = String(g?.id || '').trim();
              if (!id || seenProviders.has(id)) continue;
              const hasModels = Array.isArray(g?.models) && g.models.length > 0;
              if (!hasModels && routableSet.size > 0 && !routableSet.has(id)) continue;
              seenProviders.add(id);
              const rawName = String(g?.name || '').trim();
              providers.push({
                id,
                name: PROVIDER_LABELS[id] || (rawName && rawName !== id ? `${rawName} (${id})` : id)
              });
            }
            if (!providers.length) {
              const fallbackList = isDsh
                ? [{ id: 'workbuddy', name: 'WorkBuddy (国内版)' }]
                : [
                    { id: 'dsh-magpie-connect', name: 'Magpie 网关（Antigravity 订阅）' },
                    { id: 'workbuddy-global', name: 'WorkBuddy Global (国际版 · 专线推荐)' },
                    { id: 'workbuddy', name: 'WorkBuddy (国内版)' },
                    { id: 'opencode-go', name: 'OpenCode Go（DSH 已接入 · 订阅额度）' }
                  ];
              for (const fb of fallbackList) {
                providers.push(fb);
                seenProviders.add(fb.id);
              }
            }
            for (const keepId of [String(cfg.dsh?.provider || '').trim(), provider]) {
              if (keepId && !seenProviders.has(keepId)) {
                seenProviders.add(keepId);
                providers.push({ id: keepId, name: PROVIDER_LABELS[keepId] || keepId });
              }
            }

            sendJson({
              provider,
              model,
              current: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
              reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
              providers,
              models,
              creditOverview,
              creditRegions: { cn: cnCredits, global: globalCredits },
              options,
              labels,
              default: REASONING_EFFORT_DEFAULT,
              providerDefault,
              catalogSource,
              globalSideEffect: true,
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/dsh/model', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const nextProvider = typeof body.provider === 'string' && body.provider ? body.provider.trim() : (cfg.dsh?.provider || defaultDshProvider);
            const nextModel = typeof body.model === 'string' && body.model ? body.model.trim() : (cfg.dsh?.model || defaultDshModel);
            let effort = cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT;
            if (body.reasoningEffort) {
              try { effort = normalizeReasoningEffort(body.reasoningEffort); }
              catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
            }
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            file.dsh = { ...(file.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: effort };
            atomicWriteJson(configFile, file);
            cfg.dsh = { ...(cfg.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: effort };
            live.modelSelectionEpoch += 1;
            log(`控制台：DSH 模型配置已设为 ${nextProvider}/${nextModel} (${effort})（对已有会话于下一条消息生效）`);
            sendJson({ ok: true, provider: nextProvider, model: nextModel, reasoningEffort: effort });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/dsh/effort', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let effort;
            try { effort = normalizeReasoningEffort(body.reasoningEffort); }
            catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
            atomicWriteJson(configFile, file);
            cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
            live.modelSelectionEpoch += 1;
            log(`控制台：DSH 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
            sendJson({ ok: true, reasoningEffort: effort });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/gemini', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const rawKey = String(cfg.gemini?.apiKey ?? '');
            sendJson({
              ok: true,
              gemini: {
                ...(cfg.gemini ?? {}),
                ...geminiClient.getStatus(),
                apiKey: maskSecretValue(rawKey),
                hasApiKey: Boolean(rawKey.trim()),
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/gemini', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const prevRuntimeKey = String(cfg.gemini?.apiKey ?? '').trim();
            const incomingKey = body?.apiKey !== undefined ? String(body.apiKey).trim() : undefined;
            const keepKey = body?.clearApiKey !== true
              && (incomingKey === undefined || incomingKey === '' || incomingKey.includes('****'));
            const resolvedRuntimeKey = body?.clearApiKey === true ? '' : (keepKey ? prevRuntimeKey : incomingKey);
            const nextRuntime = {
              ...(cfg.gemini ?? {}),
              ...(body && typeof body === 'object' ? body : {}),
              apiKey: resolvedRuntimeKey,
            };
            delete nextRuntime.clearApiKey;
            delete nextRuntime.hasApiKey;
            if (typeof nextRuntime.enabled === 'boolean') nextRuntime.enabled = nextRuntime.enabled;
            if (nextRuntime.proxyUrl !== undefined) nextRuntime.proxyUrl = String(nextRuntime.proxyUrl).trim();
            if (nextRuntime.model !== undefined) nextRuntime.model = String(nextRuntime.model).trim();
            if (typeof nextRuntime.autoAnalyzeIncoming === 'boolean') nextRuntime.autoAnalyzeIncoming = nextRuntime.autoAnalyzeIncoming;
            writeConfigPreservingDpapi(configFile, (disk) => {
              disk.gemini = { ...(disk.gemini ?? {}), ...nextRuntime };
            });
            cfg.gemini = nextRuntime;
            geminiClient.updateConfig(cfg.gemini);
            log(`控制台：Gemini 视觉辅助配置已更新（enabled=${cfg.gemini.enabled}, model=${cfg.gemini.model}, proxy=${cfg.gemini.proxyUrl}）`);
            sendJson({
              ok: true,
              gemini: {
                ...cfg.gemini,
                ...geminiClient.getStatus(),
                apiKey: maskSecretValue(cfg.gemini.apiKey),
                hasApiKey: Boolean(cfg.gemini.apiKey),
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/gemini/test', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const res = await geminiClient.testConnection(body);
            sendJson(res, res.ok ? 200 : 400);
            return;
          }
        } });

  add({ method: 'GET', path: '/api/security', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            sendJson({
              security: cfg.security ?? { interceptNotify: true },
              // state/ 的 ACL 收紧结果：Windows 上改 ACL 需要管理员权限，未提权时会失败。
              // 控制台据此显示警告与可复制的命令（而不是让用户以为已经安全）。
              // 命令必须取自 state-acl 的**安全**版本：把 (OI)(CI) 授权和 /T 混在一句里
              // 会把子文件 DACL 清空，用户照抄就会把自己的 state/ 弄坏。
              stateDir: {
                hardened: live.stateDirHardened,
                path: STATE_DIR,
                manualCommand: process.platform === 'win32'
                  ? manualDirCommand(STATE_DIR)
                  : `chmod 700 "${STATE_DIR}"`
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/security', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            // 支持从控制台**重试**收紧 state/ 权限（用户在管理员终端里配好了权限/换了启动方式后）。
            if (body.rehardenStateDir === true) {
              live.stateDirHardened = null;
              hardenStateDirAcl();
              sendJson({ ok: live.stateDirHardened === true, hardened: live.stateDirHardened, path: STATE_DIR });
              return;
            }
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            const next = { ...(file.security ?? {}), ...body };
            if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
            else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
            if (typeof next.autoBlock === 'boolean') next.autoBlock = next.autoBlock;
            else if (next.autoBlock !== undefined) next.autoBlock = Boolean(next.autoBlock);
            if (typeof next.autoBlockNotifyOwner === 'boolean') next.autoBlockNotifyOwner = next.autoBlockNotifyOwner;
            else if (next.autoBlockNotifyOwner !== undefined) next.autoBlockNotifyOwner = Boolean(next.autoBlockNotifyOwner);
            file.security = next;
            atomicWriteJson(configFile, file);
            cfg.security = { ...(cfg.security ?? {}), ...next };
            log(`控制台：安全设置已更新（interceptNotify=${cfg.security.interceptNotify}, autoBlock=${cfg.security.autoBlock !== false}, autoBlockNotifyOwner=${cfg.security.autoBlockNotifyOwner !== false}）`);
            sendJson({ ok: true, security: cfg.security });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/console/token', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            let newToken = String(body.token ?? '').trim();
            const generated = !newToken;
            if (generated) {
              newToken = crypto.randomBytes(24).toString('hex');
            }
            if (newToken.length < 16) {
              sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
              return;
            }
            if (newToken.length > 128) {
              sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
              return;
            }
            if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
              sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
              return;
            }
            const configFile = path.join(ROOT, 'config.json');
            // 手动令牌写入 config.json（若已开启 DPAPI 则自动加密落盘）；随机令牌写入 state/console-token 并清空 config 中的手动值。
            writeConfigPreservingDpapi(configFile, (disk) => {
              disk.consoleToken = generated ? '' : newToken;
            });
            cfg.consoleToken = generated ? '' : newToken;
            atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
            live.consoleToken = newToken;
            log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
            sendJson({ ok: true, token: newToken, generated });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/test-send', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const kind = body.kind === 'private' ? 'private' : 'group';
            const id = Number(body.id);
            const message = String(body.message ?? '').trim();
            if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目标 id 无效' }, 400); return; }
            if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
            if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
            if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目标不在白名单内（${kind} ${id}），请先加入白名单` }, 403); return; }
            if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, live.currentMode)) { sendJson({ ok: false, error: `当前模式（${live.currentMode}）不允许向 ${kind}:${id} 发送测试消息` }, 403); return; }
            try {
              const safeMessage = escapeCqText(redactKnownTokensOnly(message));
              const result = kind === 'private'
                ? await bot.sendPrivateMessage(id, text(safeMessage))
                : await bot.sendGroupMessage(id, text(safeMessage));
              log(`控制台：测试发送 ${kind}:${id} 成功`);
              sendJson({ ok: true, kind, id, message_id: result?.message_id ?? result });
            } catch (error) {
              sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/social/state', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            const phase = body.phase;
            if (phase === 'active') {
              // 手动进入活跃：相当于第四种触发方式，之后按正常活跃流程跑
              enterActive(key);
              log(`控制台：手动将 ${key} 设为活跃`);
              sendJson({ ok: true, key, phase: 'active' });
            } else if (phase === 'idle') {
              leaveActive(key);
              log(`控制台：手动将 ${key} 设为观望`);
              sendJson({ ok: true, key, phase: 'idle' });
            } else {
              sendJson({ ok: false, error: 'phase 必须是 active 或 idle' }, 400);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/social', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const stats = {};
            for (const [k, e] of social.pendingSummaries.entries()) stats[k] = e.items.length;
            const states = {};
            const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
            for (const k of keys) {
              const st = social.states.get(k);
              states[k] = { phase: st?.phase ?? 'idle' };
            }
            sendJson({ config: cfg.social, pendingSummaries: stats, states });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/social', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 social
            const file = readConfigObject(configFile);
            const merged = { ...(file.social ?? {}), ...body };
            // 新分句逻辑不再使用旧字段：保存时统一清理，避免旧配置残留
            for (const k of ['burstProbability', 'burstMaxMessages', 'followUpEnabled', 'followUpProbability', 'followUpDelayMinMs', 'followUpDelayMaxMs', 'followUpCooldownMs']) {
              delete merged[k];
            }
            for (const k of ['triggerProbability', 'activeCheckMinMs', 'activeCheckMaxMs', 'activeReplyDelayMinMs', 'activeReplyDelayMaxMs', 'activeDurationMinMs', 'activeDurationMaxMs', 'idleWindowMs', 'idleRetryProbability', 'idleRetryWaitMs', 'proactiveIdleThresholdMs', 'proactiveCheckMinMs', 'proactiveCheckMaxMs', 'proactiveProbability', 'maxReplyChars', 'contextWindow', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
              if (merged[k] !== undefined) {
                const n = Number(merged[k]);
                if (Number.isFinite(n) && n >= 0) merged[k] = n;
              }
            }
            // 分条间隔 clamp 到非负
            for (const k of ['burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
              if (merged[k] !== undefined) merged[k] = Math.max(0, Number(merged[k]) || 0);
            }
            // 概率字段 clamp 到 0~1
            for (const k of ['triggerProbability', 'idleRetryProbability', 'proactiveProbability', 'skipProbability', 'surrenderProbability', 'longGapProbability']) {
              if (merged[k] !== undefined) merged[k] = Math.min(1, Math.max(0, Number(merged[k])));
            }
            // contextWindow 限制 1~100
            if (merged.contextWindow !== undefined) {
              merged.contextWindow = Math.min(100, Math.max(1, Math.round(Number(merged.contextWindow))));
            }
            // 布尔字段
            for (const k of ['activeDurationEnabled', 'proactiveEnabled', 'burstEnabled']) {
              if (merged[k] !== undefined) merged[k] = Boolean(merged[k]);
            }
            // 范围字段保证 min <= max
            for (const [minK, maxK] of [['activeCheckMinMs', 'activeCheckMaxMs'], ['activeReplyDelayMinMs', 'activeReplyDelayMaxMs'], ['activeDurationMinMs', 'activeDurationMaxMs'], ['proactiveCheckMinMs', 'proactiveCheckMaxMs'], ['burstIntervalMinMs', 'burstIntervalMaxMs'], ['longGapMinMs', 'longGapMaxMs']]) {
              if (merged[minK] !== undefined && merged[maxK] !== undefined && Number(merged[minK]) > Number(merged[maxK])) {
                [merged[minK], merged[maxK]] = [merged[maxK], merged[minK]];
              }
            }
            if (Array.isArray(body.mustReplyKeywords)) merged.mustReplyKeywords = body.mustReplyKeywords.map(String);
            file.social = merged;
            atomicWriteJson(configFile, file);
            cfg.social = { ...cfg.social, ...merged };
            log('控制台：社交配置已更新');
            sendJson({ ok: true, config: cfg.social });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/social/flush', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            await flushSummaries(body.key || null);
            sendJson({ ok: true });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/console/notify-ai', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
                  const body = await readBody();
                  const key = String(body.key ?? '').trim();
                  const message = String(body.message ?? '').trim();
                  if (!key || !message) {
                    sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
                    return;
                  }
                  const keyMatch = /^(group|private):(\d+)$/.exec(key);
                  if (!keyMatch) {
                    sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
                    return;
                  }
                  const kind = keyMatch[1];
                  const id = Number(keyMatch[2]);
                  if (!Number.isFinite(id) || id <= 0) {
                    sendJson({ ok: false, error: 'id 无效' }, 400);
                    return;
                  }
                  if (!modeAllowed(key, kind, id, cfg, live.currentMode)) {
                    sendJson({ ok: false, error: `该会话不在当前模式（${live.currentMode}）允许范围内` }, 403);
                    return;
                  }
                  if (!live.state.sessions[key] && !allowed(kind, id, cfg)) {
                    sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
                    return;
                  }
                  const useCli = Boolean(antigravityCli?.shouldUseForKey(key));
                  const cliReady = Boolean(antigravityCli?.getSummary?.()?.ready);
                  if (useCli ? !cliReady : !live.dshReady) {
                    sendJson({ ok: false, error: useCli ? 'Antigravity CLI 当前未就绪，请检查 cliPath 与账号登录' : '当前运行后端不可用，请稍后再试' }, 503);
                    return;
                  }
                  const isV2 = live.currentMode === 'reserved2';
                  const roleState = readRoleState();
                  const roleHint = currentRoleHintV2('', { isGroup: kind === 'group', chatKey: key });
            const roleLine = roleHint ? `${roleHint}\n\n` : (roleState.role ? `【当前角色】${roleState.role}\n\n` : '');
                  // 二代必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
                  let tokenLine = '';
                  if (isV2) {
                    const stV2 = getSocialV2State(key);
                    tokenLine = `【会话令牌】${stV2.agentToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
                  }
                  const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${isV2 ? '当前是二代仿真模式：你的文本输出不会自动发送到 QQ；如果需要在群里发言，请使用发送工具（qq_send_message / qq_reply）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群里发言，请不要输出会发到 QQ 的内容。'}`;
                  let sessionId = null;
                  let popSilent = null;
                  try {
                    if (useCli) {
                      const existingCid = antigravityCli.getConversationId(key);
                      sessionId = existingCid ? `agy:${existingCid}` : `agy:${key}`;
                    } else {
                      sessionId = await ensureSession(key);
                    }
                    const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
                    const arr = social.silentTurns.get(sessionId) ?? [];
                    social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
                    popSilent = () => {
                      const list = social.silentTurns.get(sessionId) ?? [];
                      const next = list.filter((x) => x.id !== silentId);
                      if (next.length > 0) social.silentTurns.set(sessionId, next);
                      else social.silentTurns.delete(sessionId);
                    };
                    const result = await deliverPrompt(key, promptText, { silent: true });
                    if (result.ok) {
                      log(`控制台：已向 ${key} 发送后台提醒`);
                      appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
                      sendJson({ ok: true, key, sessionId: result.conversationId ? `agy:${result.conversationId}` : sessionId });
                    } else {
                      popSilent();
                      sendJson({ ok: false, error: result.error || '投递失败' }, 500);
                    }
                  } catch (error) {
                    if (popSilent) popSilent();
                    sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
                  }
                  return;
          }
        } });

  add({ method: 'POST', path: '/api/console/task-session', desc: '从控制台主动开启新对话或下发对话任务',
        handler: async ({ live, sendJson, readBody }) => {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const message = String(body.message ?? '').trim();
          const rotateFirst = body.rotateFirst !== false;
          const replyMode = body.replyMode === 'silent' ? 'silent' : 'qq';
          if (!key || !message) {
            sendJson({ ok: false, error: '请选择目标会话并填写对话任务内容' }, 400);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: '目标会话格式应为 group:群号 或 private:QQ号' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0) {
            sendJson({ ok: false, error: '目标号码无效' }, 400);
            return;
          }
          if (!modeAllowed(key, kind, id, cfg, live.currentMode)) {
            sendJson({ ok: false, error: `该会话不在当前模式（${live.currentMode}）允许范围内` }, 403);
            return;
          }
          if (!live.state.sessions[key] && !allowed(kind, id, cfg)) {
            sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
            return;
          }
          const useCli = Boolean(antigravityCli?.shouldUseForKey(key));
          const cliReady = Boolean(antigravityCli?.getSummary?.()?.ready);
          if (useCli ? !cliReady : !live.dshReady) {
            sendJson({ ok: false, error: useCli ? 'Antigravity CLI 当前未就绪，请检查 cliPath 与账号登录' : '当前运行后端不可用，请稍后再试' }, 503);
            return;
          }
          let rotated = false;
          if (rotateFirst) {
            if (useCli && antigravityCli.getConversationId(key)) {
              if (antigravityCli.clearConversation(key, 'manual')) rotated = true;
            } else if (live.state.sessions[key]) {
              if (sessionPromises.has(key)) {
                sendJson({ ok: false, error: '该会话当前正在处理消息，请稍后再开启新对话' }, 409);
                return;
              }
              if (typeof rotateSessionWithSummary === 'function') {
                const oldId = live.state.sessions[key];
                const inputTokens = Number(rotationState?.lastInput?.get?.(oldId) || 0);
                const rot = rotateSessionWithSummary(key, 'manual', inputTokens, { force: true });
                if (rot?.ok) rotated = true;
              }
            }
          }
          const isV2 = live.currentMode === 'reserved2';
          const roleState = readRoleState();
          const roleHint = currentRoleHintV2('', { isGroup: kind === 'group', chatKey: key });
          const roleLine = roleHint ? `${roleHint}\n\n` : (roleState.role ? `【当前角色】${roleState.role}\n\n` : '');
          let tokenLine = '';
          if (isV2) {
            const stV2 = getSocialV2State(key);
            tokenLine = `【会话令牌】${stV2.agentToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
          }
          const deliveryRule = replyMode === 'silent'
            ? '这是主人在后台为你开启的静默任务，请仅在内部执行与思考，不要向 QQ 群或私聊发送消息。'
            : (isV2
              ? '这是主人从控制台主动为你开启的新对话任务。当前为二代仿真模式：纯文本输出不会自动发出，如需向该会话反馈或发起对话，请主动调用发送工具（qq_send_message / qq_reply）。'
              : '这是主人从控制台主动为你开启的新对话任务，请据此开始处理并自然回复。');
          const promptText = `${roleLine}${tokenLine}【主人主动开启的新对话任务】\n${message}\n\n${deliveryRule}`;
          let sessionId = null;
          let popSilent = null;
          const useSilentPipe = isV2 || replyMode === 'silent';
          try {
            if (useCli) {
              const existingCid = antigravityCli.getConversationId(key);
              sessionId = existingCid ? `agy:${existingCid}` : `agy:${key}`;
            } else {
              sessionId = await ensureSession(key);
            }
            if (useSilentPipe) {
              const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
              const arr = social.silentTurns.get(sessionId) ?? [];
              social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
              popSilent = () => {
                const list = social.silentTurns.get(sessionId) ?? [];
                const next = list.filter((x) => x.id !== silentId);
                if (next.length > 0) social.silentTurns.set(sessionId, next);
                else social.silentTurns.delete(sessionId);
              };
            }
            const result = await deliverPrompt(key, promptText, { silent: useSilentPipe });
            if (result.ok) {
              log(`控制台：已主动开启对话任务 ${key}${rotated ? '（已摘要轮换开新会话）' : ''} → ${sessionId}`);
              appendActivity(`${key} 主动开启新对话任务：${message.slice(0, 80)}`);
              sendJson({ ok: true, key, sessionId, rotated });
            } else {
              popSilent();
              sendJson({ ok: false, error: result.error || '投递失败' }, 500);
            }
          } catch (error) {
            if (popSilent) popSilent();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
        } });

  add({ method: 'GET', path: '/api/room', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const state = roomService.getState();
              const meta = roomService.readMeta();
              sendJson({
                ok: true,
                state,
                imageUrl: meta ? `/room/${path.basename(meta.file)}?v=${encodeURIComponent(meta.generatedAt)}` : null,
                generatedAt: meta?.generatedAt || null,
                comfyRunning: await localDrawService.isAlive()
              });
            } catch (err) {
              sendJson({ ok: false, error: err.message || String(err) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/room/push', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const body = await readBody();
              let sendFile = null;
              if (body && typeof body.image === 'string' && body.image.startsWith('data:image/')) {
                // 网页实时快照（母版+精灵合成）优先；扩展名跟随实际格式
                const b64 = body.image.slice(body.image.indexOf(',') + 1);
                const ext = body.image.slice(5, body.image.indexOf(';')) === 'image/jpeg' ? 'jpg' : 'png';
                sendFile = path.join(STATE_DIR, 'room-snapshot.' + ext);
                fs.writeFileSync(sendFile, Buffer.from(b64, 'base64'));
              } else {
                const meta = roomService.readMeta();
                if (!meta || !fs.existsSync(meta.file)) { sendJson({ ok: false, error: '还没有状态图，请先刷新生成' }, 400); return; }
                sendFile = meta.file;
              }
              const target = String(body?.target || `private:${cfg.ownerQQ}`);
              const [kind, id] = target.split(':');
              if (kind === 'private') await bot.sendPrivateMessage(Number(id), image(sendFile));
              else await bot.sendGroupMessage(Number(id), image(sendFile));
              log(`[room] 房间状态图已推送: ${target} → ${sendFile}`);
              sendJson({ ok: true });
            } catch (err) {
              sendJson({ ok: false, error: err.message || String(err) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/session/reset', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '');
            if (!key || (!live.state.sessions[key] && !antigravityCli?.getConversationId?.(key))) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
            try { antigravityCli?.clearConversation?.(key, 'console-reset'); } catch {}
            live.sessionEpoch++;
            const oldSessionId = live.state.sessions[key] || '';
            if (oldSessionId) {
              delete live.state.sessions[key];
              modelAppliedSessions.delete(oldSessionId);
              delete live.state.sessionPolicies[key];
              reverse.delete(oldSessionId);
              collectors.delete(oldSessionId);
              sendToolSucceededSessions.delete(oldSessionId);
              pendingSendToolCalls.delete(oldSessionId);
              v2TurnStartAt.delete(oldSessionId);
              turnLeaseNoted.delete(oldSessionId);
              toolCallNames.delete(oldSessionId);
              social.silentTurns.delete(oldSessionId);
              social.exitingSessions.delete(oldSessionId);
            }
            const pe = pending.get(key);
            if (pe) {
              clearTimeout(pe.timer);
              cancelPendingEntry(pe).catch(() => {});
            }
            pending.delete(key);
            queued.delete(key);
            queuedHintAt.delete(key);
            sessionPromises.delete(key);
            drainPromptQueue(key, '会话已重置');
            social.recentMessages.delete(key);
            messageMediaStore.delete(key);
            social.pendingSummaries.delete(key);
            social.states.delete(key);
            social.silentContext.delete(key);
            social.silentTurns.delete(oldSessionId);
            social.exitingSessions.delete(oldSessionId);
            styleWindows.delete(key);
            styleExtractionCooldowns.delete(key);
            cancelSocialTimers(key);
            clearSocialV2Timers(key);
            pendingWakeKeys.delete(key);
            wakeConfigUpdatedKeys.delete(key);
            markReadCalledKeys.delete(key);
            wakeConfigMissCount.delete(key);
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
            saveSocialV2State();
            saveState();
            // 归档只隐藏会话，不终止 DSH 侧排队的工作；先清队列并取消当前回合。
            try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
            catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
            try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
            log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
            sendJson({ ok: true, key, archived: oldSessionId });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/session/rotate', desc: '手动摘要式会话轮换（保留话题/近况并提炼长期记忆）',
        handler: async ({ live, sendJson, readBody }) => {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const cliCid = key ? antigravityCli?.getConversationId?.(key) : '';
          const oldSessionId = (key ? live.state.sessions[key] : '') || (cliCid ? `agy:${cliCid}` : '');
          if (!key || !oldSessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          if (cliCid) {
            const ok = antigravityCli.clearConversation(key, 'manual');
            if (!ok) { sendJson({ ok: false, error: 'CLI 会话轮换失败' }, 500); return; }
            log(`控制台：已手动轮换 Antigravity CLI 会话 ${key}（旧ID ${cliCid}）`);
            sendJson({ ok: true, key, oldSessionId, summaryChars: 0 });
            return;
          }
          if (sessionPromises.has(key)) { sendJson({ ok: false, error: '当前会话正在执行中，请稍后再轮换' }, 409); return; }
          if (typeof rotateSessionWithSummary !== 'function') { sendJson({ ok: false, error: '轮换服务尚未就绪' }, 503); return; }
          const inputTokens = Number(rotationState?.lastInput?.get?.(oldSessionId) || 0);
          const result = rotateSessionWithSummary(key, 'manual', inputTokens, { force: body.force === true });
          if (!result?.ok) {
            sendJson({ ok: false, key, oldSessionId, inputTokens, ...result }, result?.skipped === 'short' ? 409 : 500);
            return;
          }
          log(`控制台：已手动摘要轮换 ${key}（归档 ${oldSessionId}，摘要 ${result.summaryChars} 字）`);
          sendJson({ ok: true, key, oldSessionId, inputTokens, summaryChars: result.summaryChars });
        } });

  add({ method: 'POST', path: '/api/workspace/reset', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            live.sessionEpoch++;
            let archivedCount = 0;
            let stoppedCount = 0;
            try {
              // 新版 DSH 不再提供 workspace.list；改为扫描本桥接创建的会话目录并归档。
              // 只处理 cwd 位于 qq-bridge state/ 下的根会话；子代理会话由父会话管理，不能误归档。
              const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
              const stateDir = path.resolve(STATE_DIR);
              const statePrefix = path.normalize(stateDir + path.sep);
              const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
              const isUnderState = (cwd) => process.platform === 'win32'
                ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
                : cwd.startsWith(statePrefix);
              for (const item of list.items ?? []) {
                if (item.origin === 'subagent' || item.parentSessionId) continue;
                const cwd = normPath(item.cwd);
                if (isUnderState(cwd)) {
                  // 归档只隐藏会话；必须先把 DSH 侧排队的工作清掉并取消当前回合。
                  try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
                  catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
                  try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
                }
              }
            } catch {}
            for (const entry of pending.values()) {
              clearTimeout(entry.timer);
              cancelPendingEntry(entry).catch(() => {});
            }
            pending.clear();
            queued.clear();
            queuedHintAt.clear();
            sessionPromises.clear();
            drainAllPromptQueues('工作区已清空');
            social.states.clear();
            social.recentMessages.clear();
            messageMediaStore.clear();
            seenForwardIds.clear();
            social.pendingSummaries.clear();
            social.silentContext.clear();
            social.silentTurns.clear();
            social.exitingSessions.clear();
            styleWindows.clear();
            styleExtractionCooldowns.clear();
            cancelAllSocialTimers();
            clearAllSocialV2Timers();
            // 清空工作区 = 所有会话连同 token 一起作废，两张表整体清掉（比逐会话摘除更不容易漏）。
            socialV2.conversations.clear();
            CONVERSATION_TOKENS.clear();
            KNOWN_AGENT_TOKENS.clear();
            saveSocialV2State();
            live.state.sessions = {};
            live.state.sessionPolicies = {};
            reverse.clear();
            collectors.clear();
            sendToolSucceededSessions.clear();
            pendingSendToolCalls.clear();
            v2TurnStartAt.clear();
            toolCallNames.clear();
            saveState();
            try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
            log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
            sendJson({ ok: true, archivedCount, stoppedCount });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/restart', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
            setTimeout(() => {
              log('控制台：重启桥接');
              // 退出前落盘：SIGINT/SIGTERM 的收尾路径会 saveState()/saveSocialV2State()，
              // 而重启这条路径以前直接 process.exit，500ms 窗口内改动的唤醒配置/计数器会丢。
              try { saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
              try { saveSocialV2State(); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
              releaseLock();
              process.exit(0);
            }, 500);
            return;
          }
        } });

  add({ method: 'PATCH', prefix: '/api/style-profiles/', desc: '更新群友风格档案',
        handler: async ({ req, res, url, sendJson, readBody, live }) => {
          const id = decodeURIComponent(url.pathname.slice('/api/style-profiles/'.length));
          const idx = live.styleProfiles.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '风格档案不存在' }, 404); return; }
          const body = await readBody();
          const entry = { ...live.styleProfiles[idx] };
          if (body.name !== undefined) entry.name = String(body.name ?? '').trim();
          if (body.style !== undefined) entry.style = String(body.style ?? '').trim();
          if (body.catchphrases !== undefined) entry.catchphrases = Array.isArray(body.catchphrases) ? body.catchphrases.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
          if (body.relation !== undefined) entry.relation = String(body.relation ?? '').trim();
          if (body.status !== undefined && [STYLE_PROFILE_STATUS.ACTIVE, STYLE_PROFILE_STATUS.HIDDEN].includes(body.status)) entry.status = body.status;
          if (!entry.name) { sendJson({ ok: false, error: '群友名字不能为空' }, 400); return; }
          entry.updatedAt = new Date().toISOString();
          live.styleProfiles[idx] = entry;
          saveStyleProfilesStore();
          log(`控制台：更新风格档案「${entry.name}」`);
          sendJson({ ok: true, entry });
        } });

  add({ method: 'DELETE', prefix: '/api/style-profiles/', desc: '删除群友风格档案',
        handler: async ({ req, res, url, sendJson, live }) => {
          const id = decodeURIComponent(url.pathname.slice('/api/style-profiles/'.length));
          const idx = live.styleProfiles.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '风格档案不存在' }, 404); return; }
          const [removed] = live.styleProfiles.splice(idx, 1);
          saveStyleProfilesStore();
          log(`控制台：删除风格档案「${removed.name}」`);
          sendJson({ ok: true, removed });
        } });

  // ── 运维铁三角：Ed25519 实例验身 + 停机并保持排空 + 脱敏诊断 ZIP + DPAPI 保险箱 ──
  add({ method: 'GET', path: '/api/admin/instance', desc: 'Ed25519 挑战-响应实例验身',
        handler: async ({ req, url, sendJson }) => {
          if (rejectAgentOnly(req, sendJson)) return;
          if (!instanceIdentity) { sendJson({ ok: false, error: '实例身份未初始化' }, 503); return; }
          const challenge = String(url.searchParams.get('challenge') || '').trim().slice(0, 128);
          const signed = instanceIdentity.signChallenge(challenge);
          sendJson({ ok: true, ...signed, holdMarker: HOLD_FILE ? readHoldMarker(HOLD_FILE) : null });
        } });

  async function handleDrain({ req, sendJson, readBody }) {
    if (rejectAgentOnly(req, sendJson)) return;
    if (req.method === 'GET') {
      sendJson({
        ok: true,
        ...runtimeOps.drainController.status(),
        activeTurns: collectors?.size || 0,
        instanceId: instanceIdentity?.instanceId || '',
        holdMarker: HOLD_FILE ? readHoldMarker(HOLD_FILE) : null,
        sendReceipts: sendReceiptGuard ? sendReceiptGuard.snapshot() : null,
      });
      return;
    }
    const body = await readBody().catch(() => ({}));
    if (body.clearHold === true && HOLD_FILE) {
      const cleared = clearHoldMarker(HOLD_FILE, { by: String(body.by || 'console'), force: body.force === true });
      sendJson({ ok: true, ...cleared });
      return;
    }
    if (body.expectedInstanceId && instanceIdentity?.instanceId && String(body.expectedInstanceId) !== instanceIdentity.instanceId) {
      sendJson({ ok: false, error: `实例标识不匹配（期望 ${body.expectedInstanceId}，当前 ${instanceIdentity.instanceId}）` }, 409);
      return;
    }
    const noExit = body.noExit === true;
    const hold = body.hold === true;
    let holdMarker = null;
    if (hold && HOLD_FILE) {
      holdMarker = writeHoldMarker(HOLD_FILE, {
        by: String(body.by || 'console'),
        instanceId: instanceIdentity?.instanceId || '',
        pid: process.pid,
        reason: String(body.reason || '停机并保持'),
      });
    }
    clearAllSocialV2Timers();
    cancelAllSocialTimers();
    drainAllPromptQueues(hold ? '服务进入停机并保持排空窗口' : '服务进入排空窗口，停止新投递');
    const result = await runtimeOps.drainController.execute({
      getActiveCount: () => collectors?.size || 0,
      timeoutMs: Number(body.timeoutMs) || 8000,
      onFlush: () => {
        try { saveState(); } catch {}
        try { saveSocialV2State(); } catch {}
      },
      onExit: noExit ? null : () => {
        try { antigravityCli?.shutdownDaemons?.('bridge_drain'); } catch {}
        try { releaseLock(); } catch {}
        process.exit(0);
      }
    });
    sendJson({ ...result, hold, holdMarker, instanceId: instanceIdentity?.instanceId || '' });
  }
  add({ method: ['GET', 'POST'], path: '/admin/drain', desc: '优雅排空防写坏（支持停机并保持）', handler: handleDrain });
  add({ method: ['GET', 'POST'], path: '/api/admin/drain', desc: '优雅排空防写坏（支持停机并保持）', handler: handleDrain });

  add({ method: 'GET', path: '/api/diagnostics/bundle.zip', desc: '一键全内存脱敏诊断证据包 ZIP（Fail-Closed 自检）',
        handler: async ({ req, res, sendJson }) => {
          if (rejectAgentOnly(req, sendJson)) return;
          try {
            const readTail = (file, maxBytes = 48 * 1024) => {
              try {
                if (!fs.existsSync(file)) return '(文件不存在)';
                const st = fs.statSync(file);
                const size = Math.min(st.size, maxBytes);
                if (size <= 0) return '(空文件)';
                const fd = fs.openSync(file, 'r');
                try {
                  const buf = Buffer.allocUnsafe(size);
                  fs.readSync(fd, buf, 0, size, st.size - size);
                  return buf.toString('utf8');
                } finally { fs.closeSync(fd); }
              } catch (e) { return `(读取失败: ${e?.message || e})`; }
            };
            const healthObj = typeof healthSnapshot === 'function' ? await healthSnapshot().catch(() => ({})) : {};
            const extraSecrets = [];
            try {
              const tokPath = path.join(STATE_DIR, 'console-token');
              if (fs.existsSync(tokPath)) extraSecrets.push(fs.readFileSync(tokPath, 'utf8').trim());
            } catch {}
            for (const tok of (KNOWN_AGENT_TOKENS || [])) extraSecrets.push(String(tok));
            if (CONVERSATION_TOKENS && typeof CONVERSATION_TOKENS.values === 'function') {
              for (const tok of CONVERSATION_TOKENS.values()) extraSecrets.push(String(tok));
            }
            const holdRaw = HOLD_FILE ? readHoldMarker(HOLD_FILE) : null;
            const holdSafe = holdRaw ? {
              active: Boolean(holdRaw.active ?? true),
              at: holdRaw.at || holdRaw.updatedAt || null,
              reasonCategory: classifyDiagnosticError(holdRaw.reason || ''),
            } : null;
            const entries = [
              {
                name: 'summary.txt',
                content: [
                  `TealBridge 脱敏诊断包`,
                  `生成时间: ${new Date().toISOString()}`,
                  `Node: ${process.version} | Platform: ${process.platform} | PID: ${process.pid}`,
                  `InstanceId: ${instanceIdentity?.instanceId || '-'}`,
                  `HoldMarker: ${JSON.stringify(holdSafe)}`,
                ].join('\n'),
              },
              { name: 'health.json', content: JSON.stringify(sanitizeHealthSnapshotForDiag(healthObj), null, 2) },
              { name: 'ops-observability.json', content: JSON.stringify({
                toolHealth: typeof runtimeOps.toolHealth.diagSnapshot === 'function'
                  ? runtimeOps.toolHealth.diagSnapshot()
                  : runtimeOps.toolHealth.snapshot(),
                injectBill: runtimeOps.injectBill.summary(),
                drain: runtimeOps.drainController.status(),
                sendReceipts: sendReceiptGuard ? sendReceiptGuard.snapshot() : null,
              }, null, 2) },
              { name: 'bridge-log-tail.txt', content: sanitizeBridgeLogForDiag(readTail(path.join(STATE_DIR, 'bridge.log'), 48 * 1024)) },
              { name: 'activity-summary.txt', content: sanitizeActivityLogForDiag(readTail(ACTIVITY_LOG, 24 * 1024)) },
            ];
            const built = buildRedactedDiagnosticsZip(entries, {
              cfg,
              extraSecrets,
              knownPaths: { DATA_DIR: ROOT, CODE_DIR: CODE_ROOT || ROOT, STATE_DIR },
            });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            res.writeHead(200, {
              'Content-Type': 'application/zip',
              'Content-Disposition': `attachment; filename="tealbridge-diag-${stamp}.zip"`,
              'Content-Length': String(built.bytes),
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'X-Redacted-Count': String(built.redactedCount),
            });
            res.end(built.zipBuffer);
          } catch (err) {
            const status = err?.code === 'E_DIAGNOSTIC_LEAK_DETECTED' ? 409 : 500;
            sendJson({ ok: false, error: err?.message || '诊断包生成失败', code: err?.code || 'DIAG_ERROR' }, status);
          }
        } });

  add({ method: 'GET', path: '/api/security/dpapi-status', desc: '查询 config.json 的 Windows DPAPI 保险箱加密状态',
        handler: async ({ req, sendJson }) => {
          if (rejectAgentOnly(req, sendJson)) return;
          try {
            const rawObj = readJsonSafe(path.join(ROOT, 'config.json'), {}, true);
            sendJson({ ok: true, ...getDpapiConfigStatus(rawObj) });
          } catch (e) {
            sendJson({ ok: false, error: e?.message || '读取配置失败' }, 500);
          }
        } });

  add({ method: 'POST', path: '/api/security/dpapi-protect', desc: '在桥接当前运行账户下加密或还原 config.json 敏感字段（Windows DPAPI）',
        handler: async ({ req, sendJson, readBody }) => {
          if (rejectAgentOnly(req, sendJson)) return;
          const body = await readBody().catch(() => ({}));
          const action = String(body.action || 'encrypt').trim();
          if (!['encrypt', 'decrypt'].includes(action)) { sendJson({ ok: false, error: 'action 只能是 encrypt 或 decrypt' }, 400); return; }
          try {
            const cfgPath = path.join(ROOT, 'config.json');
            const rawObj = readJsonSafe(cfgPath, null, true);
            if (!rawObj || typeof rawObj !== 'object') { sendJson({ ok: false, error: '无法解析 config.json' }, 500); return; }
            if (action === 'encrypt') {
              const res = encryptConfigSecretsClone(rawObj);
              if (res.encryptedCount === 0 && !res.enabledChanged) {
                sendJson({ ok: true, action, encryptedCount: 0, paths: [], dpapiEnabled: true });
                return;
              }
              atomicWriteJson(cfgPath, res.config, { rawDpapiWrite: true });
              log(`[security][dpapi] 已加密 ${res.encryptedCount} 个敏感配置字段并持久化 dpapiEnabled 开关（已原子落盘，无明文备份残留）`);
              sendJson({ ok: true, action, encryptedCount: res.encryptedCount, paths: res.paths, dpapiEnabled: true });
            } else {
              const res = decryptConfigSecretsClone(rawObj);
              if (res.decryptedCount === 0 && !res.enabledChanged) {
                sendJson({ ok: true, action, decryptedCount: 0, dpapiEnabled: false });
                return;
              }
              atomicWriteJson(cfgPath, res.config, { rawDpapiWrite: true });
              log(`[security][dpapi] 已还原 ${res.decryptedCount} 个 DPAPI 配置字段为明文并关闭 dpapiEnabled 开关`);
              sendJson({ ok: true, action, decryptedCount: res.decryptedCount, dpapiEnabled: false });
            }
          } catch (e) {
            sendJson({ ok: false, error: e?.message || 'DPAPI 操作失败' }, 500);
          }
        } });

  add({ method: 'GET', path: '/api/ops/inject-bill', desc: '提示词段落与无标题散行账单审计（A8）',
        handler: async ({ sendJson }) => {
          sendJson({ ok: true, ...runtimeOps.injectBill.summary() });
        } });

  add({ method: 'GET', path: '/api/ops/tool-health', desc: '工具连续失败与模型空回复监控（A8+B6）',
        handler: async ({ sendJson }) => {
          sendJson({ ok: true, ...runtimeOps.toolHealth.snapshot() });
        } });

  add({ method: ['GET', 'POST'], path: '/api/admin/privacy-lock', desc: 'HTTP 423 隐私排障锁（A8）',
        handler: async ({ req, sendJson, readBody }) => {
          if (req.method === 'GET') {
            sendJson({ ok: true, ...runtimeOps.privacyLock.status() });
            return;
          }
          if (req.headers['x-agent-call'] !== undefined) {
            sendJson({ ok: false, error: '隐私锁只能由控制台管理' }, 403);
            return;
          }
          const body = await readBody().catch(() => ({}));
          const st = body.locked === false
            ? runtimeOps.privacyLock.unlock()
            : runtimeOps.privacyLock.lock(body.reason || '手动开启隐私锁', body.ttlMinutes ?? 60);
          sendJson({ ok: true, ...st });
        } });
}

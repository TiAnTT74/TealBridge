// src/api/routes/social-v2-tools-routes.js
// 二代仿真信息检索、转发媒体、记忆笔记与链接摘要路由
import { neutralizeUntrustedPromptTags } from '../../persona-shield.js';

export function registerSocialV2ToolsRoutes(add, deps) {
  const { botPermissions, log, geminiClient, cfg, path, ROOT, socialV2, api, STATE_DIR, allowed, modeAllowed, redactKnownTokensOnly, bot, text, getSocialV2State, appendActivity, saveSocialV2State, seenForwardIds, agentTokenOk, v2SessionAllowed, v2ToolEnabled, formatMemoryV2, truncateText, resolveReplyInfo, formatForwardResponse, fetchMediaData, onebotHttpAction, appendMemoryV2, addInnerThought, getMindState, updateMood, memewiki, hybridMemory, safeFetch, webSearch } = deps;

  add({ method: 'GET', path: '/api/socialV2/message-detail', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const messageId = String(url.searchParams.get('messageId') ?? '').trim();
            if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getMessageDetail')) { sendJson({ ok: false, error: '工具未启用：qq_get_message_detail' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            try {
              const st = getSocialV2State(key);
              const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
              const forwardFields = found ? {
                forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
                hasForward: !!found.hasForward
              } : {};
              let info = null;
              // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
              if (found && found.messageId && String(found.messageId) !== messageId) {
                info = {
                  sender: String(found.sender || ''),
                  text: String(found.text || found.plain || '').slice(0, 200),
                  userId: found.userId ? String(found.userId) : null,
                  messageId: String(found.messageId),
                  seq: found.seq
                };
              } else {
                info = await resolveReplyInfo(kind, id, messageId);
                if (!info && found) {
                  info = {
                    sender: String(found.sender || ''),
                    text: String(found.text || found.plain || '').slice(0, 200),
                    userId: found.userId ? String(found.userId) : null,
                    messageId: found.messageId ? String(found.messageId) : null,
                    seq: found.seq
                  };
                }
              }
              // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
              if (info && found) Object.assign(info, forwardFields);
              // 正文本就是 200 字符预览；显式告知截断，避免模型把预览当成全文。
              if (info) info.textTruncated = String(info.text ?? '').length >= 200;
              sendJson({ ok: true, key, messageId, info });
            } catch (error) {
              sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/forward-message', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const id = String(url.searchParams.get('id') ?? '').trim();
            const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return; }
            if (live.currentMode !== 'reserved2') {
              sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
              return;
            }
            if (!agentToken) {
              sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
              return;
            }
            if (!agentTokenOk(key, agentToken)) {
              sendJson({ ok: false, error: 'agent token 无效' }, 403);
              return;
            }
            const kind = keyMatch[1];
            const num = Number(keyMatch[2]);
            if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
              return;
            }
            if (!v2ToolEnabled('getForwardMsg')) {
              sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
              return;
            }
            // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
            const st = getSocialV2State(key);
            const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
            const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
            const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
            if (!seenInRecent && !seenInUnread && !seenInMemory) {
              sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
              return;
            }
            try {
              const data = await bot.raw('get_forward_msg', { id });
              const formatted = formatForwardResponse(data);
              const remember = (fid) => {
                if (!fid) return;
                let set = seenForwardIds.get(key);
                if (!set) {
                  set = new Set();
                  seenForwardIds.set(key, set);
                }
                set.add(fid);
                if (set.size > 1000) {
                  for (const old of set) {
                    set.delete(old);
                    if (set.size <= 1000) break;
                  }
                }
              };
              // 把本层出现的嵌套 forward id 登记为“本会话已见过”，AI 后续可直接再次读取。
              for (const m of formatted.messages || []) {
                for (const fid of m.nestedForwardIds || []) remember(fid);
              }
              // 抓取嵌套转发的前几条作为预览，让 AI 不需要二次调用也能先看到内容。
              const nestedPreviews = [];
              const nestedIds = [];
              const seenNested = new Set();
              for (const m of formatted.messages || []) {
                for (const fid of m.nestedForwardIds || []) {
                  if (!seenNested.has(fid) && nestedIds.length < 5) {
                    seenNested.add(fid);
                    nestedIds.push(fid);
                  }
                }
              }
              for (const fid of nestedIds) {
                try {
                  const ndata = await bot.raw('get_forward_msg', { id: fid });
                  const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
                  for (const nm of nfmt.messages || []) {
                    for (const nfid of nm.nestedForwardIds || []) remember(nfid);
                  }
                  nestedPreviews.push({ id: fid, ...nfmt });
                } catch (error) {
                  log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
                  nestedPreviews.push({ id: fid, error: error?.message ?? '嵌套转发读取失败' });
                }
              }
              sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
            } catch (error) {
              log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/forward-media', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const media = Array.isArray(body.media) ? body.media : [];
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getForwardMsg')) { sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return; }
            if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
            try {
              const images = await fetchMediaData(media);
              sendJson({ ok: true, key, media, images });
            } catch (error) {
              log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
              sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/active-members', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_active_members' }, 403); return; }
            const st = getSocialV2State(key);
            const map = new Map();
            for (const m of st.recentMessages) {
              if (!m || m.isSelf) continue;
              const uid = m.userId ? String(m.userId) : '';
              const key2 = uid || String(m.sender || '未知');
              const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
              if (!cur.userId && uid) cur.userId = uid;
              cur.count += 1;
              if (m.time > cur.lastTime) cur.lastTime = m.time;
              if (m.isOwner) cur.isOwner = true;
              map.set(key2, cur);
            }
            const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
            sendJson({ ok: true, key, members });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/group-members', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            const groupMatch = /^group:(\d+)$/.exec(key);
            if (!groupMatch) { sendJson({ ok: false, error: '群成员只能按 group:群号 查询' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            // ⚠️ 白名单/模式判定**不能**挂在「有令牌」条件里：closed-agent 的代理调用本来就不带令牌
            // （它走的是操作者路径），只按 header 判断会让它拿任意群号去枚举成员 ——
            // 那正是旧 qq_get_group_members 明确防住的事（先 legacyReadToolAllowed 再 isAllowed）。
            //
            // 也不能直接用 v2SessionAllowed：它的 closed-agent 分支只放行 `private:<ownerQQ>`，
            // 于是「管理员在私聊里让 AI 看看某群成员」会 403 —— 那是旧工具本来支持的能力，
            // 属于这次改动不该带走的回归。所以 closed-agent 下按**同样严格的白名单**放行群读取。
            const groupMembersAllowed = live.currentMode === 'closed-agent'
              ? allowed('group', Number(groupMatch[1]), cfg)
              : v2SessionAllowed(key);
            if (!groupMembersAllowed) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getGroupMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_group_members' }, 403); return; }
            const groupId = Number(groupMatch[1]);
            try {
              let response;
              try {
                response = await bot.request('get_group_member_list', { group_id: groupId });
              } catch (wsError) {
                // 与表情库同步同一条原则：WS 挂了不代表网关挂了，读接口走 HTTP 兜底。
                response = await onebotHttpAction('get_group_member_list', { group_id: groupId });
              }
              const payload = response && typeof response === 'object' && response.data !== undefined ? response.data : response;
              const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
              if (!raw) { sendJson({ ok: false, error: '网关返回的成员列表格式异常，已拒绝' }, 502); return; }
              const members = raw.slice(0, limit).map((m) => ({
                userId: m?.user_id != null ? String(m.user_id) : '',
                nickname: truncateText(String(m?.nickname ?? ''), 40),
                card: truncateText(String(m?.card ?? ''), 40),
                ...(m?.role ? { role: String(m.role) } : {})
              })).filter((m) => m.userId);
              sendJson({ ok: true, key, count: raw.length, returned: members.length, truncated: raw.length > members.length, members });
            } catch (error) {
              log(`群成员查询失败 ${key}: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `获取群成员失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/memory-append', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const category = String(body.category ?? '').trim();
            const content = String(body.content ?? '').trim();
            const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
            if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return; }
            if (!['activeTopic', 'pendingThought', 'memberImpression', 'ownerFact'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression / ownerFact' }, 400); return; }
            if (category === 'ownerFact' && !key.startsWith('private:')) { sendJson({ ok: false, error: 'ownerFact 只能在私聊记录（主人隐私）' }, 400); return; }
            if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_append' }, 403); return; }
            const st = getSocialV2State(key);
            appendMemoryV2(st, category, content, extra);
            if (category === 'pendingThought') {
              addInnerThought(content, key.startsWith('private:') ? 'private' : 'group', String(extra.motivation || '小心思'));
              // 心境随心事自然演化：记下心事说明"心里有波动"。方向由内容里的情绪词粗判，
              // 幅度小且带随机——心境是长期漂移，不是单事件剧烈反转。
              // 三条曲线各有性格：energy/happiness 是资源池（事件涨落），
              // tsundere 是性格倾向（被夸软化 −3、被怼防御 +2；时间回归在 getMindState）。
              try {
                const t = String(content);
                let dEnergy = (Math.random() * 3 - 1);        // -1 ~ +2
                let dHappy = (Math.random() * 3 - 1);
                let dTsundere = 0;
                if (/开心|高兴|喜欢|有趣|好玩|笑|暖|感谢|夸/.test(t)) { dHappy += 2; dEnergy += 1; }
                if (/难过|累|烦|无聊|生气|委屈|心疼|担心|想哭/.test(t)) { dHappy -= 2; dEnergy -= 1; }
                // 傲娇事件词：主人的温柔让它破防（软化），冷落/被怼让壳变厚（防御）
                if (/夸|可爱|温柔|喜欢|摸头|抱|宠|谢谢|在乎/.test(t)) dTsundere -= 3;
                if (/不理|冷落|嫌弃|怼|笨蛋|讨厌|凶/.test(t)) dTsundere += 2;
                const cur = getMindState().mood;
                updateMood({
                  energy: Math.max(20, Math.min(100, Math.round(cur.energy + dEnergy))),
                  happiness: Math.max(20, Math.min(100, Math.round(cur.happiness + dHappy))),
                  tsundere: Math.max(20, Math.min(80, Math.round(cur.tsundere + dTsundere))),
                  // statusText 不自动覆盖：那是 AI/操作者表达的"当前状态签名"
                });
              } catch {}
            }
            sendJson({ ok: true, key, category, content, memory: formatMemoryV2(st, { isPrivate: key.startsWith('private:') }) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/memory-update', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const category = String(body.category ?? '').trim();
            const oldContent = String(body.oldContent ?? '').trim();
            const target = redactKnownTokensOnly(String(body.target ?? '').trim());
            const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
            const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
            const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
            const cleanNewExtra = {
              ...newExtra,
              pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
              participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
              motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
              target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
            };
            if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
            if (!['activeTopic', 'pendingThought', 'memberImpression', 'ownerFact'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
            if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return; }
            if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_*' }, 403); return; }
            const st = getSocialV2State(key);
            if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
              const idx = st.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
              if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeTopic' }, 404); return; }
              if (newContent !== undefined) st.activeTopics[idx].text = newContent.slice(0, 200);
              if (cleanNewExtra.pendingQuestion !== undefined) st.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
              if (Array.isArray(cleanNewExtra.participants)) st.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
            } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
              const idx = st.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
              if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingThought' }, 404); return; }
              if (newContent !== undefined) st.pendingThoughts[idx].text = newContent.slice(0, 200);
              if (cleanNewExtra.motivation !== undefined) st.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
              if (cleanNewExtra.expiresAtMs !== undefined) st.pendingThoughts[idx].expiresAt = Date.now() + Math.max(0, Number(cleanNewExtra.expiresAtMs) || 0);
            } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
              const oldTarget = target;
              if (['__proto__', 'constructor', 'prototype'].includes(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
              // 必须命中**已有**条目（own property）：否则任意 target 都能凭空建一条，
              // 而 'toString'/'valueOf' 这类名字会从 Object.prototype 上取到继承来的函数，
              // 往函数对象上写 traits —— JSON.stringify 又会把它整个丢掉（静默数据丢失）。
              if (!Object.prototype.hasOwnProperty.call(st.memberImpressions, oldTarget)) {
                sendJson({ ok: false, error: '找不到要编辑的群友印象（新印象请用 qq_memory_append 添加）' }, 404);
                return;
              }
              const im = st.memberImpressions[oldTarget];
              const newTarget = String(cleanNewExtra.target || oldTarget).trim().slice(0, 64);
              if (!newTarget || ['__proto__', 'constructor', 'prototype'].includes(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
              if (newContent !== undefined) {
                im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
              }
              if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
              if (newTarget !== oldTarget) delete st.memberImpressions[oldTarget];
              st.memberImpressions[newTarget] = im;
              // 与控制台/AI 的 append 路径保持一致：条目数上限 50，超了按 lastSeenAt 淘汰最旧，
              // 否则 memory-update 能无限塞名字（每次 1MB 请求 → 状态文件与每轮 prompt 一起膨胀）。
              const impressionEntries = Object.entries(st.memberImpressions);
              if (impressionEntries.length > 50) {
                impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
                for (let i = 0; i < impressionEntries.length - 50; i += 1) delete st.memberImpressions[impressionEntries[i][0]];
              }
            }
            saveSocialV2State();
            sendJson({ ok: true, key, category, memory: formatMemoryV2(st, { isPrivate: key.startsWith('private:') }) });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/memory', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const category = String(url.searchParams.get('category') ?? '').trim();
            const groupId = String(url.searchParams.get('groupId') ?? '').trim();
            const query = String(url.searchParams.get('query') ?? '').trim();
            const detailId = Number(url.searchParams.get('detailId') || 0);
            const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
            const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') || 8)));
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_query' }, 403); return; }
            const isOwnerPrivate = key === `private:${String(cfg.ownerQQ ?? '')}`;
            if (category === 'crossGroup' || groupId) {
              if (!isOwnerPrivate) {
                sendJson({ ok: false, error: '跨群近况查询仅限主人私聊使用' }, 403);
                return;
              }
              const targetKey = groupId ? `group:${groupId.replace(/^group:/, '')}` : '';
              const qLow = query.toLowerCase();
              const groups = [];
              const convMap = socialV2?.conversations instanceof Map ? socialV2.conversations : new Map();
              for (const [gKey, gState] of convMap.entries()) {
                if (!String(gKey).startsWith('group:')) continue;
                if (targetKey && gKey !== targetKey) continue;
                const topics = (Array.isArray(gState?.activeTopics) ? gState.activeTopics : [])
                  .slice(-6)
                  .map((t) => neutralizeUntrustedPromptTags(t?.text || ''))
                  .filter(Boolean);
                const impressions = [];
                if (gState?.memberImpressions && typeof gState.memberImpressions === 'object') {
                  for (const [mName, im] of Object.entries(gState.memberImpressions).slice(-8)) {
                    const traits = Array.isArray(im?.traits) ? im.traits.map((x) => neutralizeUntrustedPromptTags(x)).filter(Boolean) : [];
                    impressions.push({ name: neutralizeUntrustedPromptTags(mName), traits });
                  }
                }
                const recentAll = (Array.isArray(gState?.recentMessages) ? gState.recentMessages : [])
                  .filter((m) => m && (m.text || m.plain))
                  .slice(-24)
                  .map((m) => ({
                    sender: m.isSelf ? '我' : neutralizeUntrustedPromptTags(m.sender || m.userId || '群友'),
                    text: neutralizeUntrustedPromptTags(String(m.plain || m.text || '')).replace(/\s+/g, ' ').slice(0, 120),
                    time: Number(m.time) || 0
                  }));
                const filteredMsgs = qLow
                  ? recentAll.filter((m) => m.text.toLowerCase().includes(qLow) || m.sender.toLowerCase().includes(qLow)).slice(-12)
                  : recentAll.slice(-12);
                if (!qLow || filteredMsgs.length || topics.some((t) => t.toLowerCase().includes(qLow))) {
                  groups.push({ groupKey: gKey, topics, impressions, recentMessages: filteredMsgs });
                }
              }
              sendJson({ ok: true, key, category: 'crossGroup', ...(groupId ? { groupId } : {}), ...(query ? { query } : {}), crossGroupRecap: groups });
              return;
            }
            // B4 Stage 2：按 id 调取长期记忆全文 + quote + 关系边（严格校私密隔离）
            if (detailId > 0 && hybridMemory) {
              const detail = hybridMemory.getMemoryById(detailId, { chatKey: key });
              if (!detail) { sendJson({ ok: false, error: '未找到该记忆或当前会话无权查看' }, 404); return; }
              sendJson({ ok: true, key, mode: 'detail', detail });
              return;
            }
            const st = getSocialV2State(key);
            const raw = {
              activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-20) : [],
              pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20) : [],
              memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
              // 主人的长期事实：只在私聊查询返回（群聊查询不带，与注入的隐私边界一致）
              ownerFacts: key.startsWith('private:') && Array.isArray(st.ownerFacts) ? st.ownerFacts.slice(-20) : []
            };
            if (category === 'activeTopic') {
              raw.pendingThoughts = [];
              raw.memberImpressions = {};
            } else if (category === 'pendingThought') {
              raw.activeTopics = [];
              raw.memberImpressions = {};
            } else if (category === 'memberImpression') {
              raw.activeTopics = [];
              raw.pendingThoughts = [];
            }
            const longTermHits = (query && hybridMemory)
              ? hybridMemory.browseMemories(key, { query, offset, limit })
              : [];
            sendJson({
              ok: true,
              key,
              category,
              query: query || undefined,
              formatted: formatMemoryV2({ ...st, ...raw }, { isPrivate: key.startsWith('private:') }),
              raw,
              longTermHits,
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/memory-remove', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const category = String(body.category ?? '').trim();
            const content = String(body.content ?? '').trim();
            const target = String(body.target ?? '').trim();
            if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
            if (!['activeTopic', 'pendingThought', 'memberImpression', 'ownerFact'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
            if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return; }
            if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_remove' }, 403); return; }
            const st = getSocialV2State(key);
            if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
              st.activeTopics = st.activeTopics.filter((t) => String(t?.text ?? '') !== content);
            } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
              st.pendingThoughts = st.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
            } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
              delete st.memberImpressions[target];
            } else if (category === 'ownerFact' && Array.isArray(st.ownerFacts)) {
              // 2026-11-06 补：这里原本漏了 ownerFact 分支 —— 校验放行了 ownerFact，
              // 删除却落到空处，接口照样回 ok:true。表现是「她说记住了会删掉」，
              // 而主人的事实一条都没动，越积越多还占着每轮 10 条的注入名额。
              st.ownerFacts = st.ownerFacts.filter((t) => String(t?.text ?? '') !== content);
            }
            saveSocialV2State();
            sendJson({ ok: true, key, category, memory: formatMemoryV2(st, { isPrivate: key.startsWith('private:') }) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/memory-clear', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const category = String(body.category ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (category && !['activeTopic', 'pendingThought', 'memberImpression', 'ownerFact'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_clear' }, 403); return; }
            const st = getSocialV2State(key);
            if (!category || category === 'activeTopic') st.activeTopics = [];
            if (!category || category === 'pendingThought') st.pendingThoughts = [];
            if (!category || category === 'memberImpression') st.memberImpressions = {};
            // 同上：ownerFact 也要能清，否则只能增不能减。
            if (category === 'ownerFact') st.ownerFacts = [];
            saveSocialV2State();
            sendJson({ ok: true, key, category: category || 'all', memory: formatMemoryV2(st, { isPrivate: key.startsWith('private:') }) });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/meme/search', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const q = String(url.searchParams.get('q') ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('searchMeme')) { sendJson({ ok: false, error: '工具未启用：qq_search_meme' }, 403); return; }
            if (!q) { sendJson({ ok: false, error: 'q 不能为空' }, 400); return; }
            sendJson({ ok: true, key, query: q, text: memewiki.searchText(q) });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/summarize-link', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const targetUrl = String(body.url ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (!targetUrl) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
            if (!geminiClient?.enabled) {
              sendJson({ ok: false, error: 'Gemini 未开启，无法速读链接' }, 503);
              return;
            }
            try {
              const fetched = await safeFetch(targetUrl, 40000);
              if (!fetched?.body || fetched.statusCode < 200 || fetched.statusCode >= 400) {
                sendJson({ ok: false, error: `网页抓取失败: HTTP ${fetched?.statusCode ?? 'err'}` }, 502);
                return;
              }
              const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(fetched.body);
              const title = titleMatch ? titleMatch[1].trim() : '';
              const textOnly = fetched.body
                .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
                .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
              // ── 兜底：正文为空时改用 meta 描述 ────────────────────────────────
              // 大量现代站点（SPA/富媒体站）的正文是 JS 渲染的，正则剥完标签后**一个字都不剩**，
              // 过去这种情况下 Gemini 只拿到一个标题就要它总结，结果只能是瞎编。
              // og:description / meta description 是服务端也会给的摘要，虽短但准确。
              const metaDescription =
                /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i.exec(fetched.body)?.[1]
                || /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(fetched.body)?.[1]
                || /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i.exec(fetched.body)?.[1]
                || '';
              const ogTitle =
                /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i.exec(fetched.body)?.[1] || '';
              const effectiveTitle = title || ogTitle;
              const decodeEntities = (s) => String(s)
                .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
                .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                .replace(/&nbsp;/g, ' ')
                .replace(/&amp;/g, '&');
              // 正文太短（<120 字）就认为「没抓到实质内容」，用 meta 描述补上。
              let contentForModel = textOnly;
              if (textOnly.length < 120 && metaDescription) {
                contentForModel = `${decodeEntities(metaDescription).trim()}\n${textOnly}`.trim();
              }
              if (contentForModel.length < 20) {
                sendJson({ ok: false, error: '该网页没有可读正文（可能需要登录或被反爬拦截）' }, 502);
                return;
              }
              const cleanTitle = decodeEntities(effectiveTitle).trim();
              // 超时余量：实测 Gemini flash-lite 处理网页速读在 16~22 秒波动，
              // 而 config 里的 gemini.timeoutMs 默认 25000 —— 余量太薄，慢一点就整条失败。
              // 这里单独给网页速读放宽到 40 秒（多帧视频分析另走 analyzeFrames 自己的预算）。
              const summary = await geminiClient.summarizeWebpage(cleanTitle, contentForModel, {
                timeoutMs: Math.max(40000, Number(cfg.gemini?.timeoutMs) || 0),
              });
              if (!summary) {
                sendJson({ ok: false, error: 'Gemini 生成速读文本失败' }, 502);
                return;
              }
              log(`[link-summary] Gemini 已生成网页速读「${cleanTitle || targetUrl.slice(0, 30)}」(${key})`);
              sendJson({ ok: true, url: targetUrl, title: cleanTitle, summary });
            } catch (error) {
              sendJson({ ok: false, error: `速读失败: ${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/web-search', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const query = String(body.query ?? '').trim();
            if (!query) { sendJson({ ok: false, error: 'query 不能为空' }, 400); return; }
            const keyStr = String(body.key ?? '').trim();
            if (req.headers['x-agent-token'] && !agentTokenOk(keyStr, req.headers['x-agent-token'])) {
              sendJson({ ok: false, error: 'agent token 无效' }, 403);
              return;
            }
            if (botPermissions?.checkAction) {
              const km = /^(group|private):(.+)$/.exec(keyStr);
              const role = (km?.[1] === 'private' && cfg.ownerQQ && km[2] === String(cfg.ownerQQ)) ? 'owner' : 'member';
              const wp = botPermissions.checkAction({ action: 'webSearch', groupId: km?.[1] === 'group' ? km[2] : '', role });
              if (!wp.allowed) {
                sendJson({ ok: false, error: wp.reason || '权限策略已禁止联网搜索' }, 403);
                return;
              }
            }
            try {
              const r = await webSearch(query, { root: ROOT });
              sendJson({ ok: true, provider: r.provider, results: r.results ?? [], note: r.note });
            } catch (error) {
              log(`[web-search] 搜索失败: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `搜索失败：${error?.message ?? error}` }, 502);
            }
            return;
          }
        } });
}

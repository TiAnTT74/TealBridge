// src/api/routes/media-draw-routes.js
// 语音、唱歌、表情包与生图（LocalDraw / 即梦 / Google Flow）路由

import { recordDeletedStickerRef } from '../../sticker-lib.js';
import { pathToFileURL } from 'node:url';
import { CORE_ROOT } from '../../runtime-paths.js';
import { maskSecretValue, writeConfigPreservingDpapi } from '../../ops/dpapi-secrets.js';

export function registerMediaDrawRoutes(add, deps) {
  const { antigravityCli, botPermissions, log, geminiClient, cfg, fs, path, ROOT, CODE_ROOT, socialV2, api, STATE_DIR, atomicWriteJson, readConfigObject, isSingDaemonAlive, SING_DAEMON_PORT, SING_DAEMON_PYTHON, probeSingDaemonIdentity, startSingDaemon, stopSingDaemon, allowed, modeAllowed, bot, text, getSocialV2State, appendActivity, saveSocialV2State, agentTokenOk, v2SessionAllowed, v2ToolEnabled, syncStickerLibrary, stickerEnabled, voiceCfg, localDrawService, shouldBlockSilentReply, scheduleReplyCheckV2, resolveReplyTargetV2, sendStickerV2, getStickerImageData, safeFetchBuffer, MAX_MEDIA_BYTES, acceptImageBuffer, mimeFromBuffer, mimeFromUrl, toModelMedia, applyStickerNoteV2, setStickerRemarkV2, DEFAULT_TTS_CONFIG, PRESET_VOICES, synthesizeSpeech, sendVoiceV2, voiceBudgetCheck, voiceBudgetCommit, recordVoiceSentV2, ensureSingDaemonReady, singSong, saveNeteaseCookie, getNeteaseCookie, resolveVoicePathForV2, inspectAudio, describeAudio, sendVoiceForV2, truncateText, collectStickerV2, formatStickerList, syncWhaleMemesSafe, image, jimengService, flowService, loadStickerStore, STICKER_FILE, saveStickerStoreSafe, fetchMediaData, enhanceDrawPromptDetailed, resolveRefImageFromMessage, detectExternalCharacter, fetchCharacterArt, drawJobs, getCharacterLora, findMessageMedia, queued, scheduleWakeV2, interruptActiveWaitV2, parseTargetKey, resolveVoicePathForOperator, resolveAudioProcessing, verifyVoiceMessageSent, listAudioFiles, analyzeStickerImage, resolveStickerRetagTarget, fetchModelCatalog, withTimeout, unwrap, openAiCompat } = deps;
  const checkPerm = (action, key) => {
    if (!botPermissions?.checkAction) return null;
    const m = /^(group|private):(.+)$/.exec(String(key || ''));
    const kind = m ? m[1] : '';
    const id = m ? m[2] : '';
    const role = (kind === 'private' && cfg.ownerQQ && id === String(cfg.ownerQQ)) ? 'owner' : 'member';
    const r = botPermissions.checkAction({ action, groupId: kind === 'group' ? id : '', role });
    return r && !r.allowed ? r : null;
  };
  const CODE_DIR = CODE_ROOT || ROOT;

  const SING_DEFAULTS = {
        section: 'chorus',
        pitch: 'auto',
        accompaniment: 'true',
        voiceModel: 'auto',
        target: '',
      };

  function readSingingConfig() {
        const s = cfg?.singing ?? {};
        const out = { ...SING_DEFAULTS };
        for (const k of Object.keys(SING_DEFAULTS)) {
          if (s[k] !== undefined && s[k] !== null && s[k] !== '') out[k] = String(s[k]);
        }
        return out;
      }

  add({ method: 'GET', path: '/api/sing/config', desc: '唱歌配置读取',
        handler: async ({ req, sendJson }) => {
          const cur = readSingingConfig();
          sendJson({
            ok: true,
            config: cur,
            locked: {
              // 这些字段有存过就是「已锁定」，没存过走默认/自动
              voiceModel: !!(cfg?.singing?.voiceModel && cfg.singing.voiceModel !== 'auto'),
            },
            options: {
              voiceModel: [
                { value: 'auto', label: '自动（日语歌用日配，其余用中配）' },
                { value: 'new', label: '中配 钱琛（40kHz）' },
                { value: 'jp', label: '日配（48kHz·唱日语更自然）' },
                { value: 'cn', label: '旧国配（回滚备用）' },
              ],
            },
          });
        } });

  add({ method: 'GET', path: '/api/sing/daemon/status', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const alive = await isSingDaemonAlive();
            sendJson({
              ok: true,
              running: alive,
              port: SING_DAEMON_PORT,
              pythonPath: SING_DAEMON_PYTHON
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/sing/daemon/start', desc: '注意：这里不能只判断「端口有没有人监听」——端口被别的程序占用时，',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            // 注意：这里不能只判断「端口有没有人监听」——端口被别的程序占用时，
            // 那样会误报「已在运行」，用户以为启动了实际用的是别人的进程。
            // 必须先确认监听者是我们的服务（有 /health 且带 status 字段）。
            const identity = await probeSingDaemonIdentity();
            if (identity === 'ours') {
              sendJson({ ok: true, running: true, message: '唱歌服务已在运行，无需重复启动' });
              return;
            }
            if (identity === 'foreign') {
              log(`[sing] 端口 ${SING_DAEMON_PORT} 被其他程序占用，拒绝启动`);
              sendJson({
                ok: false,
                running: false,
                message: `端口 ${SING_DAEMON_PORT} 已被其他程序占用，无法启动唱歌服务。请先在任务管理器结束占用该端口的进程，或重启电脑后再试。`,
                detail: `端口在监听，但 http://127.0.0.1:${SING_DAEMON_PORT}/health 不是唱歌服务的响应`
              }, 409);
              return;
            }
            const started = await startSingDaemon();
            sendJson({ ok: started.ok, running: started.ok, message: started.message, detail: started.detail }, started.ok ? 200 : 500);
            return;
          }
        } });

  add({ method: 'POST', path: '/api/sing/daemon/stop', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const stopped = await stopSingDaemon();
            sendJson({ ok: stopped.ok, running: false, message: stopped.message, detail: stopped.detail }, stopped.ok ? 200 : 500);
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/sticker-image', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const key = String(url.searchParams.get('key') ?? '').trim();
            const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
            if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return; }
            try {
              const entry = await getStickerImageData(stickerId);
              const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES);
              const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
              if (!accepted) {
                sendJson({ ok: false, error: '表情图片无效或像素超限' }, 400);
                return;
              }
              const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
              const prep = await toModelMedia(fetched.buffer, mimeType, `收藏表情 ${entry.id}`);
              if (!prep.ok) {
                sendJson({ ok: false, error: `表情图片无法提供给模型：${prep.error}` }, 413);
                return;

              }
              sendJson({
                ok: true,
                key,
                sticker: {
                  id: entry.id,
                  desc: entry.desc || '',
                  localNote: entry.localNote || '',
                  tags: entry.tags || [],
                  url: entry.url,
                  md5: entry.md5
                },
                image: { mimeType: prep.mimeType, data: prep.buffer.toString('base64') },
                ...(prep.note ? { note: prep.note } : {})

              });
            } catch (error) {
              sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/self-image', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return; }
            const selfPath = path.join(CODE_DIR, 'assets', 'deepseek娘.png');
            try {
              if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
              const buf = fs.readFileSync(selfPath);
              const mimeType = mimeFromBuffer(buf) || 'image/png';
              sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
            } catch (error) {
              sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/sticker-note', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const stickerId = String(body.stickerId ?? '').trim();
            if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return; }
            const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
            const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
            const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
            const entry = applyStickerNoteV2(stickerId, note, tags, usage);
            if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
            log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
            sendJson({ ok: true, key, sticker: entry });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/sticker-remark', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const stickerId = String(body.stickerId ?? '').trim();
            if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return; }
            try {
              const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
              log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
              sendJson({ ok: true, key, sticker: entry });
            } catch (error) {
              sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/tts/config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const t = cfg.tts ?? DEFAULT_TTS_CONFIG;
            const mask = (s) => (s && s.length > 8 ? `${s.slice(0, 4)}****${s.slice(-4)}` : (s ? '****' : ''));
            sendJson({
              ok: true,
              tts: {
                ...t,
                openai: { ...(t.openai ?? {}), apiKey: mask(t.openai?.apiKey) },
                customRaw: { ...(t.customRaw ?? {}), apiKey: mask(t.customRaw?.apiKey) }
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/tts/config', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const current = cfg.tts ?? DEFAULT_TTS_CONFIG;
            const merged = { ...current, ...body };
            if (body.openai?.apiKey && body.openai.apiKey.includes('****')) {
              merged.openai = { ...(merged.openai ?? {}), apiKey: current.openai?.apiKey || '' };
            }
            if (body.customRaw?.apiKey && body.customRaw.apiKey.includes('****')) {
              merged.customRaw = { ...(merged.customRaw ?? {}), apiKey: current.customRaw?.apiKey || '' };
            }
            writeConfigPreservingDpapi(configFile, (disk) => {
              disk.tts = JSON.parse(JSON.stringify(merged));
            });
            cfg.tts = merged;
            log('[tts] 控制台更新了 TTS 语音合成配置');
            sendJson({ ok: true, message: 'TTS 配置已保存' });
            return;
          }
        } });

  add({ method: 'GET', path: '/api/tts/voices', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({ ok: true, voices: PRESET_VOICES });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/tts/synthesize', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const testText = String(body.text || '主人，我可没在想你哦，别自恋了！').trim();
            const testCfg = {
              ...(cfg.tts ?? DEFAULT_TTS_CONFIG),
              ...(body.config || {})
            };
            try {
              const res = await synthesizeSpeech(testText, testCfg);
              sendJson({
                ok: true,
                filename: res.filename,
                audioUrl: `/api/tts/audio/${res.filename}`
              });
            } catch (error) {
              sendJson({ ok: false, error: error?.message || String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/tts/test-send', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const targetKey = String(body.target || '').trim();
            const testText = String(body.text || '主人，测试一下哈基米语音发送！').trim();
            if (!targetKey) { sendJson({ ok: false, error: '目标 target 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
            const testCfg = {
              ...(cfg.tts ?? DEFAULT_TTS_CONFIG),
              ...(body.config || {})
            };
            try {
              const res = await synthesizeSpeech(testText, testCfg);
              const sent = await sendVoiceV2(targetKey, res.filePath, { guard: false, audit: true });
              log(`[tts] 控制台向 ${targetKey} 试发语音: "${testText}"`);
              sendJson({ ok: true, targetKey, messageId: sent.messageId, detail: sent.detail });
            } catch (error) {
              sendJson({ ok: false, error: error?.message || String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-speech', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
            const key = String(body.key ?? body.target ?? '').trim();
            const text = String(body.text ?? '').trim();
            const tts = cfg.tts ?? DEFAULT_TTS_CONFIG;
            if (tts.enabled === false) { sendJson({ ok: false, error: '语音合成功能已关闭' }, 403); return; }
            if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
            if (!text) { sendJson({ ok: false, error: '语音文本不能为空' }, 400); return; }
            if (text.length > (tts.maxChars || 150)) { sendJson({ ok: false, error: `语音文本过长，限 ${tts.maxChars || 150} 字以内` }, 400); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (!v2ToolEnabled('sendSpeech')) { sendJson({ ok: false, error: '工具未启用：qq_send_speech' }, 403); return; }
            const voicePermDenied = checkPerm('sendVoice', key);
            if (voicePermDenied) { sendJson({ ok: false, error: voicePermDenied.reason }, 403); return; }
            if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }

            const vc = voiceCfg();
            try {
              voiceBudgetCheck(key, vc);
              const synthesized = await synthesizeSpeech(text, { ...tts, emotion: body.emotion, isPrivate: key.startsWith('private:') });
              const sent = await sendVoiceV2(key, synthesized.filePath, { guard: true, audit: true });
              voiceBudgetCommit(key);
              recordVoiceSentV2(key, sent, body.label || text);
              log(`[tts] ${key} 发送语音合成: "${text}" (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
              appendActivity(`${key} [tts] 说: "${text}" (${sent.detail})`);
              sendJson({
                ok: true,
                key,
                text,
                messageId: sent.messageId,
                file: synthesized.filename,
                detail: sent.detail,
                verified: sent.verification?.confirmed === true
              });
            } catch (error) {
              sendJson({ ok: false, error: `语音合成发送失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/sing-song', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
            const key = String(body.key ?? body.target ?? '').trim();
            const songName = String(body.songName ?? body.name ?? '').trim();
            const section = String(body.section ?? 'chorus').trim();
            const pitch = body.pitch ?? 'auto';
            // 手动秒数截取（2026-11-07）：给了就按秒切，不给仍走智能选段
            const startSec = body.startSec ?? body.start ?? null;
            const endSec = body.endSec ?? body.end ?? null;
            // auto=按歌词语言自动选（默认）| jp=强制日配 | cn=旧国配 | new=强制中配
            const voiceModel = String(body.model ?? body.voiceModel ?? 'auto').trim();

            if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
            if (!songName) { sendJson({ ok: false, error: '歌曲名称不能为空' }, 400); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (!v2ToolEnabled('singSong')) { sendJson({ ok: false, error: '工具未启用：qq_sing_song' }, 403); return; }
            if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }

            const vc = voiceCfg();
            try {
              voiceBudgetCheck(key, vc);
              const accompaniment = body.accompaniment !== undefined
                ? (body.accompaniment === true || body.accompaniment === "true")
                : (cfg?.singing?.accompaniment !== undefined ? (cfg.singing.accompaniment === true || cfg.singing.accompaniment === "true") : true);
              log(`[singing] ${key} 开始制作歌曲翻唱: "${songName}" (片段: ${section}, 模式: ${accompaniment ? '伴奏版' : '纯清唱版'}, 音色: ${voiceModel})`);
              // 空闲挂起省显存后，唱歌引擎可能不在；先叫醒（第一次点歌会多等十几秒）
              await ensureSingDaemonReady();
              live.singLastUsedAt = Date.now();
              const cover = await singSong({ songName, section, pitch, accompaniment, model: voiceModel, startSec, endSec });
              const sent = await sendVoiceV2(key, cover.outputPath, { guard: true, audit: true });
              voiceBudgetCommit(key);
              const modeTag = cover.accompaniment ? '伴奏' : '清唱';
              recordVoiceSentV2(key, sent, `[${modeTag}] ${cover.songName}`);
              const st = getSocialV2State(key);
              if (st) {
                st.lastSingAt = Date.now();
                st.lastSingSongName = cover.songName;
              }
              log(`[singing] ${key} 成功发送歌曲翻唱: "${cover.songName}" (${modeTag}, ${sent.detail}, messageId=${sent.messageId ?? '?'})`);
              appendActivity(`${key} [唱歌] 为主人献唱(${modeTag}): "${cover.songName}" (${cover.matchedLyric})`);
              sendJson({
                ok: true,
                key,
                songName: cover.songName,
                artist: cover.artist,
                sectionType: cover.sectionType,
                matchedLyric: cover.matchedLyric,
                startSec: cover.startSec,
                endSec: cover.endSec,
                durationSec: cover.durationSec,
                manualRange: cover.manualRange === true,
                usedCover: cover.usedCover === true,
                coverOfArtist: cover.coverOfArtist,
                originBlocked: cover.originBlocked === true,
                originalBlockedArtist: cover.originalBlockedArtist,
                messageId: sent.messageId,
                file: path.basename(cover.outputPath),
                detail: sent.detail,
                verified: sent.verification?.confirmed === true
              });
            } catch (error) {
              log(`[singing] ${key} 翻唱失败: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `唱歌翻唱制作失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/sing/cover', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const songName = String(body.songName ?? body.name ?? '').trim();
            // 请求里没带的字段，回落到「已保存的点歌配置」，这样控制台保存一次就一直生效
            const saved = cfg?.singing ?? {};
            const section = String(body.section ?? saved.section ?? 'chorus').trim();
            const pitch = body.pitch ?? saved.pitch ?? 'auto';
            // 手动秒数截取（2026-11-07）：控制台填了就按秒切，留空仍走智能选段
            const startSec = body.startSec ?? null;
            const endSec = body.endSec ?? null;
            const targetKey = String(body.target ?? body.key ?? saved.target ?? '').trim();
            // 音色模型：已锁定的优先（config.json 的 singing.voiceModel），
            // 没锁定才用请求里的临时值，最后兜底 auto（按歌词自动判断）
            const lockedModel = saved.voiceModel;
            const voiceModel = String(lockedModel || body.model || body.voiceModel || 'auto').trim();
            // 伴奏模式同理（默认伴奏版 true）
            const accRaw = body.accompaniment !== undefined ? body.accompaniment : (saved.accompaniment !== undefined ? saved.accompaniment : 'true');

            if (!songName) { sendJson({ ok: false, error: '歌曲名称不能为空' }, 400); return; }
            try {
              const accompaniment = (accRaw === true || accRaw === 'true');
              await ensureSingDaemonReady();
              live.singLastUsedAt = Date.now();
              const cover = await singSong({ songName, section, pitch, accompaniment, model: voiceModel, startSec, endSec });
              let sentInfo = null;
              if (targetKey) {
                const sent = await sendVoiceV2(targetKey, cover.outputPath, { guard: false, audit: true });
                sentInfo = { messageId: sent.messageId, detail: sent.detail };
                log(`[singing] 控制台向 ${targetKey} 试发翻唱: "${cover.songName}" (${accompaniment ? '伴奏版' : '纯清唱版'})`);
              }
              sendJson({
                ok: true,
                songName: cover.songName,
                artist: cover.artist,
                sectionType: cover.sectionType,
                matchedLyric: cover.matchedLyric,
                startSec: cover.startSec,
                endSec: cover.endSec,
                durationSec: cover.durationSec,
                manualRange: cover.manualRange === true,
                usedCover: cover.usedCover === true,
                coverOfArtist: cover.coverOfArtist,
                originBlocked: cover.originBlocked === true,
                originalBlockedArtist: cover.originalBlockedArtist,
                finalPitch: cover.finalPitch,
                voiceModel: cover.voiceModel,
                voiceModelReason: cover.voiceModelReason,
                audioUrl: `/api/sing/audio/${path.basename(cover.outputPath)}`,
                sent: sentInfo
              });
            } catch (error) {
              sendJson({ ok: false, error: error?.message || String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/sing/netease/qr-init', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const keyRes = await fetch('http://127.0.0.1:3500/login/qr/key?timestamp=' + Date.now());
              const keyData = await keyRes.json();
              const unikey = keyData?.data?.unikey;
              if (!unikey) throw new Error('获取扫码 key 失败');

              const qrRes = await fetch(`http://127.0.0.1:3500/login/qr/create?key=${unikey}&qrimg=true&timestamp=` + Date.now());
              const qrData = await qrRes.json();
              sendJson({ ok: true, unikey, qrimg: qrData?.data?.qrimg });
            } catch (e) {
              sendJson({ ok: false, error: e.message }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/sing/netease/qr-check', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const key = url.searchParams.get('key');
            if (!key) { sendJson({ ok: false, error: '缺少 key 参数' }, 400); return; }
            try {
              const checkRes = await fetch(`http://127.0.0.1:3500/login/qr/check?key=${key}&timestamp=` + Date.now());
              const checkData = await checkRes.json();
              if (checkData.code === 803 && checkData.cookie) {
                saveNeteaseCookie(checkData.cookie);
              }
              sendJson({ ok: true, code: checkData.code, message: checkData.message, cookie: checkData.cookie });
            } catch (e) {
              sendJson({ ok: false, error: e.message }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/sing/netease/status', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const cookie = getNeteaseCookie();
              if (!cookie) {
                sendJson({ ok: true, isLogin: false, nickname: '未登录', vipType: 0 });
                return;
              }
              const statusRes = await fetch('http://127.0.0.1:3500/login/status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cookie })
              });
              const statusData = await statusRes.json();
              const profile = statusData?.data?.profile;
              const account = statusData?.data?.account;
              const isLogin = !!profile && !account?.anonimousUser;
              sendJson({
                ok: true,
                isLogin: isLogin,
                nickname: profile?.nickname || (isLogin ? '已登录网易云用户' : '未登录'),
                avatarUrl: profile?.avatarUrl || '',
                vipType: profile?.vipType || account?.vipType || (isLogin ? 1 : 0)
              });
            } catch (e) {
              sendJson({ ok: false, error: e.message }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-voice', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
            const key = String(body.key ?? body.target ?? '').trim();
            const voice = voiceCfg();
            if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
            if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
            const voicePermDenied = checkPerm('sendVoice', key);
            if (voicePermDenied) { sendJson({ ok: false, error: voicePermDenied.reason }, 403); return; }
            if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
            let resolved;
            try {
              resolved = resolveVoicePathForV2(body.voice ?? body.file ?? '');
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
              return;
            }
            try {
              voiceBudgetCheck(key, voice);
              if (body.dryRun === true) {
                const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
                sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
                return;
              }
              const sent = await sendVoiceForV2(key, body.voice ?? body.file, {
                label: body.label ? String(body.label).slice(0, 100) : '',
                verify: body.verify,
                readback: body.readback === true,
                // AI 也可以调音量（默认走 config 的 defaultVolume）
                audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
                  ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
                  : null
              });
              sendJson({
                ok: true,
                key,
                messageId: sent.messageId,
                file: path.basename(sent.file),
                detail: sent.detail,
                audioProcessing: sent.audioProcessing,
                // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
                verified: sent.verification?.confirmed === true,
                readback: sent.readback,
                warnings: sent.warnings
              });
            } catch (error) {
              // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/send-sticker', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const stickerId = String(body.stickerId ?? '').trim();
            const caption = String(body.message ?? body.caption ?? '').trim();
            const replyToMessageId = body.replyToMessageId;
            const atUserId = body.atUserId ?? null;
            if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
            // 仿真常识：表情消息只能是一张表情，不能在同一气泡里附带文字说明。
            if (caption) {
              sendJson({ ok: false, error: '表情消息不能附带文字；请先用 qq_send_message / qq_reply 把想说的话作为单独气泡发送，再单独 qq_send_sticker 发表情' }, 400);
              return;
            }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未启用：qq_send_sticker' }, 403); return; }
            const stickerPermDenied = checkPerm('sendSticker', key);
            if (stickerPermDenied) { sendJson({ ok: false, error: stickerPermDenied.reason }, 403); return; }
            if (live.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
            if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
              return;
            }
            if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
            if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
            if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
              sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
              return;
            }
            let quotedInfo = null;
            let actualReplyToMessageId = replyToMessageId;
            if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
              const stForReply = getSocialV2State(key);
              const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
              if (!resolved) {
                sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
                return;
              }
              quotedInfo = resolved.info;
              actualReplyToMessageId = resolved.messageId;
            }
            const sendCfg = cfg.socialV2?.send ?? {};
            const now = Date.now();
            try {
              const st = getSocialV2State(key);
              const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
              const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
              const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
              const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
              const isSingFollowup = !!(st.lastSingAt && (now - st.lastSingAt < 180000));
              if (!isSingFollowup) {
                if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              } else {
                const followupMaxPerMinute = Math.max(maxPerMinute, 15);
                if (followupMaxPerMinute > 0 && recentMinute + 1 > followupMaxPerMinute) {
                  sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
                  return;
                }
              }
              st.sendTimes.push(now);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              const sent = await sendStickerV2(key, stickerId, {
                replyToMessageId: actualReplyToMessageId,
                atUserId
              });
              // 记录到二代会话的 recentMessages，让 AI 知道自己发过这个表情
              const label = sent.entry?.desc || sent.entry?.localNote || '表情包';
              const text = `[表情包:${label}]`;
              st.recentMessages.push({
                messageId: sent.messageId ? String(sent.messageId) : null,
                sender: '我',
                text: truncateText(text, 200),
                plain: truncateText(text, 200),
                quoteTargetIsSelf: false,
                isOwner: true,
                ownerLabel: '我',
                isSelf: true,
                media: [],
                hasMedia: false,
                forwardIds: [],
                hasForward: false,
                sticker: { id: sent.entry?.id || stickerId, desc: sent.entry?.desc || '', localNote: sent.entry?.localNote || '' },
                time: Date.now()
              });
              const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
              if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
              st.lastAiReplyAt = now;
              st.lastActionAt = now;
              st.wakeConfig.noActionCount = 0;
              st.preSleepWaitSatisfiedAt = 0;
              st.preSleepWaitObservedAt = 0;
              st.preSleepWaitAccumMs = 0;
              saveSocialV2State();
              scheduleReplyCheckV2(key);
              log(`[sticker] 工具发送表情 ${key}: ${sent.entry?.id || stickerId}`);
              appendActivity(`${key} [sticker] 工具发送表情：${label}`);
              sendJson({ ok: true, key, sticker: sent.entry, sent: 1, failed: 0, quoted: quotedInfo });
            } catch (error) {
              const st = getSocialV2State(key);
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
              if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
              saveSocialV2State();
              log(`[sticker] 工具发送表情失败 ${key}: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `发送表情失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/collect-sticker', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const messageRef = String(body.messageId ?? body.seq ?? '').trim();
            const remark = String(body.remark ?? '').trim();
            if (!key || !messageRef) { sendJson({ ok: false, error: 'key 和 messageId/seq 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：qq_collect_sticker' }, 403); return; }
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const st = getSocialV2State(key);
            const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
            if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return; }
            const now = Date.now();
            const maxPerMinute = Math.max(0, Number(collectCfg.maxPerMinute) || 0);
            const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
            const recentMinute = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '收藏表情太频繁了，请过一会儿再偷图' }, 429);
              return;
            }
            // 先预占收藏次数，避免并发调用绕过限频；失败时回滚。
            st.stickerCollectTimes = st.stickerCollectTimes || [];
            st.stickerCollectTimes.push(now);
            if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
            try {
              const result = await collectStickerV2(key, messageRef, remark);
              saveSocialV2State();
              log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.remark ? '（备注：' + result.remark + '）' : ''}`);
              appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
              sendJson({ ok: true, key, sticker: result.entry, emojiId: result.emojiId, remark: result.remark });
            } catch (error) {
              const idx = st.stickerCollectTimes.indexOf(now);
              if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
              if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
              saveSocialV2State();
              log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/socialV2/sticker-list', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const key = String(url.searchParams.get('key') ?? '').trim();
            const query = String(url.searchParams.get('query') ?? '').trim();
            const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
            const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
            // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
            // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
            // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
            const force = false;
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
            try {
              const synced = await syncStickerLibrary(force);
              const list = formatStickerList(synced?.entries ?? live.stickerEntries, query, count);
              sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? live.stickerSyncedAt, fromCache: synced?.fromCache ?? false });
            } catch (error) {
              sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/sticker-list', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const query = String(body.query ?? '').trim();
            const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
            const count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
            let force = body.refresh === true;
            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
            // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
            if (req.headers['x-agent-token'] && force) {
              const now = Date.now();
              if (now - live.lastForcedAgentStickerSync < 10000) force = false;
              else live.lastForcedAgentStickerSync = now;
            }
            try {
              const synced = await syncStickerLibrary(force);
              const list = formatStickerList(synced?.entries ?? live.stickerEntries, query, count);
              sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? live.stickerSyncedAt, fromCache: synced?.fromCache ?? false });
            } catch (error) {
              sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/stickers', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const query = String(url.searchParams.get('query') ?? '').trim();
            const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
            const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
            // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
            try {
              const synced = await syncStickerLibrary(false);
              const list = formatStickerList(synced?.entries ?? live.stickerEntries, query, count);
              sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? live.stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: live.stickerStoreWritable });
            } catch (error) {
              sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  async function handleStickerSync({ live, sendJson, syncQq, syncCloud, forceCloud = false }) {
    try {
      const cloudAllowed = cfg.socialV2?.sticker?.cloudSyncEnabled === true || cfg.socialV2?.stickers?.cloudSyncEnabled === true;
      if (syncCloud && !cloudAllowed && !forceCloud) {
        sendJson({ ok: false, error: '第三方云端表情仓库默认已关闭（非自有仓库）。如确认要拉取，请先开启 socialV2.sticker.cloudSyncEnabled: true 或传 confirm=1' }, 403);
        return;
      }
      const synced = syncQq ? await syncStickerLibrary(true) : null;
      const cloudRes = syncCloud ? await syncWhaleMemesSafe({ force: forceCloud }) : null;
      if (syncCloud && !syncQq && !cloudRes) {
        sendJson({ ok: false, error: '云端表情仓库同步失败或被跳过，请检查网络与日志' }, 502);
        return;
      }
      sendJson({
        ok: true,
        total: cloudRes?.total ?? live.stickerEntries?.length ?? synced?.entries?.length ?? 0,
        syncedAt: synced?.syncedAt ?? live.stickerSyncedAt,
        cloud: cloudRes
      });
    } catch (error) {
      sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
    }
  }

  add({ method: 'POST', path: '/api/stickers/sync', desc: '',
        handler: async ({ live, url, sendJson, readBody }) => {
          const cloudParam = url.searchParams.get('cloud');
          const whaleParam = url.searchParams.get('whale');
          const body = await readBody().catch(() => ({}));
          const forceCloud = url.searchParams.get('confirm') === '1' || body?.confirm === true;
          const cloudOnly = cloudParam === 'only';
          const includeCloud = cloudOnly || cloudParam === '1' || whaleParam === '1';
          await handleStickerSync({ live, sendJson, syncQq: !cloudOnly, syncCloud: includeCloud, forceCloud });
        } });

  add({ method: 'POST', path: '/api/stickers/sync-cloud', desc: '',
        handler: async ({ live, url, sendJson, readBody }) => {
          const body = await readBody().catch(() => ({}));
          const forceCloud = url.searchParams.get('confirm') === '1' || body?.confirm === true;
          await handleStickerSync({ live, sendJson, syncQq: false, syncCloud: true, forceCloud });
        } });

  add({ method: 'GET', path: '/api/localdraw', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            sendJson({
              ok: true,
              // running = ComfyUI 进程是否真的在跑（按需拉起，没生图时是待机 0 显存）
              running: await localDrawService.isAlive(),
              config: cfg.localDraw || {
                enabled: true,
                endpoint: 'http://127.0.0.1:9883',
                checkpoint: 'waiIllustriousSDXL_v160.safetensors',
                chibiLora: 'sdxl/chibi_doodle.safetensors',
                defaultSteps: 20,
                defaultCfg: 6.5,
                defaultSampler: 'euler_ancestral',
                outputDir: '',
                startScript: ''
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/localdraw/free', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const r = await localDrawService.freeMemory();
            sendJson({ ok: r.ok, message: r.message });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/localdraw', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            // fail-fast：配置损坏时直接 500，绝不回写（与 /api/dsh/effort 同一套路）。
            // 原来这里调用了不存在的 readConfigFile()/writeConfigAtomic()，保存必然 ReferenceError。
            const file = readConfigObject(configFile);
            // 合并写入：保留 selfLora / anima 等控制台未编辑的键（整体替换会把它们清掉）
            file.localDraw = {
              ...file.localDraw,
              enabled: body.enabled === true || body.enabled === 'true' || body.enabled === 1,
              endpoint: String(body.endpoint || 'http://127.0.0.1:9883').trim(),
              checkpoint: String(body.checkpoint || 'iriselTouchIL_v10.safetensors').trim(),
              chibiLora: String(body.chibiLora || 'sdxl/chibi_doodle.safetensors').trim(),
              defaultSteps: Number(body.defaultSteps) || 26,
              defaultCfg: Number(body.defaultCfg) || 4.6,
              defaultSampler: String(body.defaultSampler || 'euler_ancestral').trim(),
              outputDir: String(body.outputDir || '').trim(),
              startScript: String(body.startScript || '').trim(),
              // 分场景 IP-Adapter 权重（见 local-draw-service）：控制台保存时不能丢
              ipAdapterWeight: Number(body.ipAdapterWeight) || 0.5,
              ipAdapterWeightSolo: Number(body.ipAdapterWeightSolo) || 0.8,
              ipAdapterEndAtSolo: Number(body.ipAdapterEndAtSolo) || 0.75,
              ipAdapterWeightGroup: Number(body.ipAdapterWeightGroup) || 0.6,
              ipAdapterEndAtGroup: Number(body.ipAdapterEndAtGroup) || 0.6
            };
            cfg.localDraw = file.localDraw;
            atomicWriteJson(configFile, file);
            localDrawService.updateConfig(file.localDraw);
            log(`[localDraw] 控制台已更新本地生图配置：底模 [${file.localDraw.checkpoint}]，状态: ${file.localDraw.enabled ? '启用' : '关闭'}`);
            sendJson({ ok: true, message: '本地生图配置已保存并即时生效' });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/localdraw/test', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const testRes = await localDrawService.testConnection();
              sendJson(testRes);
            } catch (err) {
              sendJson({ ok: false, error: err.message || err }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/jimeng', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const cur = cfg.jimeng || {
              enabled: true,
              ak: '',
              sk: '',
              endpoint: 'https://jimeng.jianying.com',
              imageModel: 'Seedream 4.6',
              imageRatio: '智能比例',
              characterSubject: '哈基米-默认形象',
              videoModel: '即梦 Seedance 2.5',
              permission: {
                image: 'all',
                video: 'ownerOnly',
                dailyLimitPerUser: 3
              }
            };
            sendJson({
              ok: true,
              config: {
                ...cur,
                ak: maskSecretValue(cur.ak),
                sk: maskSecretValue(cur.sk),
                hasAk: Boolean(String(cur.ak || '').trim()),
                hasSk: Boolean(String(cur.sk || '').trim()),
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/jimeng', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const configFile = path.join(ROOT, 'config.json');
            const prev = cfg.jimeng || {};
            const rawAk = String(body.ak ?? '').trim();
            const rawSk = String(body.sk ?? '').trim();
            const resolvedAk = body.clearCredentials === true ? '' : ((!rawAk || rawAk.includes('****')) ? String(prev.ak || '') : rawAk);
            const resolvedSk = body.clearCredentials === true ? '' : ((!rawSk || rawSk.includes('****')) ? String(prev.sk || '') : rawSk);

            const updated = {
              enabled: body.enabled !== false,
              ak: resolvedAk,
              sk: resolvedSk,
              endpoint: String(body.endpoint || 'https://jimeng.jianying.com').replace(/\/+$/, ''),
              imageModel: String(body.imageModel || 'Seedream 4.6'),
              imageRatio: String(body.imageRatio || '智能比例'),
              characterSubject: String(body.characterSubject || '哈基米-默认形象'),
              videoModel: String(body.videoModel || '即梦 Seedance 2.5'),
              permission: {
                image: body.permission?.image || 'all',
                video: body.permission?.video || 'ownerOnly',
                dailyLimitPerUser: Math.max(1, Number(body.permission?.dailyLimitPerUser) || 3)
              }
            };

            cfg.jimeng = updated;
            writeConfigPreservingDpapi(configFile, (disk) => {
              disk.jimeng = updated;
            });
            jimengService.updateConfig(updated);

            log(`[jimeng] 控制台已更新即梦 AI 配置：生图 [${updated.imageModel}]，视频 [${updated.videoModel}]`);
            sendJson({
              ok: true,
              config: {
                ...updated,
                ak: maskSecretValue(updated.ak),
                sk: maskSecretValue(updated.sk),
                hasAk: Boolean(updated.ak),
                hasSk: Boolean(updated.sk),
              }
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/jimeng/test', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            try {
              const body = await readBody();
              if (body.ak) jimengService.ak = String(body.ak).trim();
              if (body.sk) jimengService.sk = String(body.sk).trim();
              if (body.endpoint) jimengService.endpoint = String(body.endpoint).replace(/\/+$/, '');
              const testResult = await jimengService.testConnection();
              sendJson(testResult);
            } catch (e) {
              sendJson({ ok: false, message: e.message || String(e) }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/flow', desc: '获取 Google Flow 网页生图配置',
        handler: async ({ sendJson }) => {
          sendJson({
            ok: true,
            config: cfg.flow || {
              enabled: false,
              proxyUrl: 'http://127.0.0.1:7890',
              projectUrl: '',
              characterName: '哈基米',
              model: 'Nano Banana 2.1',
              ratio: '9:16',
              thinking: '高',
              count: 'x1',
              upscale2k: true
            }
          });
          return;
        } });

  add({ method: 'POST', path: '/api/flow', desc: '更新 Google Flow 网页生图配置',
        handler: async ({ sendJson, readBody }) => {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const prev = (cfg.flow && typeof cfg.flow === 'object') ? cfg.flow : {};
          const patchFields = {
            enabled: body.enabled !== false,
            proxyUrl: String(body.proxyUrl ?? prev.proxyUrl ?? 'http://127.0.0.1:7890').trim(),
            projectUrl: String(body.projectUrl || prev.projectUrl || '').trim(),
            characterName: String(body.characterName || prev.characterName || '哈基米').trim(),
            model: String(body.model || prev.model || 'Nano Banana 2.1').trim(),
            ratio: String(body.ratio || prev.ratio || '9:16').trim(),
            thinking: String(body.thinking || prev.thinking || '高').trim(),
            count: String(body.count || prev.count || 'x1').trim(),
            upscale2k: body.upscale2k !== undefined ? Boolean(body.upscale2k) : (prev.upscale2k !== false)
          };
          const hasStylePreset = typeof body.stylePreset === 'string';
          const hasNegativePreset = typeof body.negativePreset === 'string';
          const spVal = hasStylePreset ? body.stylePreset.trim() : '';
          const npVal = hasNegativePreset ? body.negativePreset.trim() : '';

          try {
            // 仅基于磁盘原 flow 对象增量合并本次编辑字段，保护任何历史扩展凭据密文不被运行态对象覆写或清空
            writeConfigPreservingDpapi(configFile, (diskNext) => {
              const diskPrev = (diskNext.flow && typeof diskNext.flow === 'object') ? diskNext.flow : {};
              const nextFlow = { ...diskPrev, ...patchFields };
              if (hasStylePreset) {
                if (spVal) nextFlow.stylePreset = spVal;
                else delete nextFlow.stylePreset;
              }
              if (hasNegativePreset) {
                if (npVal) nextFlow.negativePreset = npVal;
                else delete nextFlow.negativePreset;
              }
              diskNext.flow = nextFlow;
            });
          } catch (err) {
            const status = err?.code === 'E_DPAPI_CROSS_ACCOUNT_READONLY' ? 409 : 500;
            sendJson({ ok: false, error: err?.message || '保存 Google Flow 配置失败', code: err?.code || 'CONFIG_SAVE_FAILED' }, status);
            return;
          }

          const updated = { ...prev, ...patchFields };
          if (hasStylePreset) {
            if (spVal) updated.stylePreset = spVal;
            else delete updated.stylePreset;
          }
          if (hasNegativePreset) {
            if (npVal) updated.negativePreset = npVal;
            else delete updated.negativePreset;
          }
          cfg.flow = updated;
          flowService.updateConfig(updated);

          log(`[flow] 控制台已更新 Google Flow 配置：启用=${updated.enabled} · 模型[${updated.model}] · 比例[${updated.ratio}] · 思考[${updated.thinking}] · 2K=${updated.upscale2k}`);
          sendJson({ ok: true, config: updated });
          return;
        } });

  add({ method: 'POST', path: '/api/flow/test', desc: '检测 Google Flow 登录态与控件连通性',
        handler: async ({ sendJson, readBody }) => {
          try {
            const body = await readBody();
            if (body.proxyUrl !== undefined) flowService.proxyUrl = String(body.proxyUrl).trim();
            if (body.projectUrl) flowService.projectUrl = String(body.projectUrl).trim();
            if (body.characterName) flowService.characterName = String(body.characterName).trim();
            const testResult = await flowService.testConnection();
            sendJson(testResult);
          } catch (e) {
            sendJson({ ok: false, message: e.message || String(e) }, 500);
          }
          return;
        } });

  const stickerRetagState = {
    running: false,
    current: 0,
    total: 0,
    success: 0,
    skipped: 0,
    failed: 0,
    targetLabel: '',
    startedAt: 0,
    finishedAt: 0,
    error: ''
  };

  async function buildStickerRetagChoices() {
    const defaultTarget = typeof resolveStickerRetagTarget === 'function'
      ? resolveStickerRetagTarget('auto')
      : { route: 'none', spec: '', label: '未就绪', shortLabel: '未就绪' };
    const choices = [
      {
        spec: '',
        label: defaultTarget.route === 'none'
          ? '跟随当前聊天模型（暂未检测到可用模型）'
          : `跟随当前聊天模型（默认 · ${defaultTarget.label.replace(/^跟随聊天\s*\(/, '').replace(/\)$/, '')}）`,
        group: '默认策略'
      }
    ];
    const seen = new Set(['']);
    const pushChoice = (spec, label, group) => {
      if (!spec || seen.has(spec)) return;
      seen.add(spec);
      choices.push({ spec, label, group });
    };

    const agySum = antigravityCli?.getSummary?.();
    if (cfg.antigravityCli?.enabled === true || agySum?.ready) {
      const agyModels = [
        cfg.antigravityCli?.model,
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-high',
        'gemini-4-carbon-low',
        'gemini-4-carbon-medium',
        'gemini-4-neon-low',
        'gemini-4-neon-high'
      ].filter(Boolean);
      for (const m of agyModels) {
        pushChoice(`agy:${m}`, `Antigravity CLI · ${m}`, 'Antigravity CLI');
      }
    }

    try {
      if (typeof fetchModelCatalog === 'function' && typeof withTimeout === 'function' && typeof unwrap === 'function') {
        const catalog = unwrap(await withTimeout(fetchModelCatalog(), 2500, 'sticker/modelCatalog'), 'sticker/modelCatalog');
        for (const g of (catalog?.groups || [])) {
          const gid = String(g?.id || '').trim();
          const gname = String(g?.name || gid).trim();
          for (const m of (g?.models || [])) {
            const mid = String(m?.id || '').trim();
            if (!gid || !mid) continue;
            pushChoice(`dsh:${gid}/${mid}`, `${gname} · ${m?.name || mid}`, `DSH · ${gname}`);
          }
        }
      }
    } catch {}

    if (cfg.dsh?.provider && cfg.dsh?.model) {
      pushChoice(`dsh:${cfg.dsh.provider}/${cfg.dsh.model}`, `DSH 当前配置 · ${cfg.dsh.provider}/${cfg.dsh.model}`, 'DSH 当前配置');
    }

    const oaiSum = openAiCompat?.getSummary?.();
    if (cfg.openaiCompat?.enabled || oaiSum?.config?.hasApiKey) {
      const om = String(cfg.openaiCompat?.model || oaiSum?.config?.model || 'deepseek-chat').trim();
      pushChoice(`oai:${om}`, `通用 API Key · ${om}`, '通用 OpenAI 接口');
    }

    const savedSpec = String(cfg.socialV2?.sticker?.retagModel || '').trim();
    if (savedSpec && !seen.has(savedSpec)) {
      pushChoice(savedSpec, `已自定义 · ${savedSpec}`, '当前已选');
    }

    return { choices, defaultTarget };
  }

  add({ method: 'GET', path: '/api/stickers/retag-config', desc: '获取表情包 AI 标注模型配置与可用模型清单',
        handler: async ({ sendJson }) => {
          const { choices, defaultTarget } = await buildStickerRetagChoices();
          const retagModel = String(cfg.socialV2?.sticker?.retagModel || '').trim();
          const target = typeof resolveStickerRetagTarget === 'function' ? resolveStickerRetagTarget() : defaultTarget;
          sendJson({
            ok: true,
            retagModel,
            target,
            defaultTarget,
            choices,
            status: stickerRetagState
          });
        } });

  add({ method: 'POST', path: '/api/stickers/retag-config', desc: '保存表情包 AI 标注模型配置',
        handler: async ({ readBody, sendJson }) => {
          const body = await readBody().catch(() => ({}));
          const nextModel = String(body?.model ?? '').trim();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.socialV2 = file.socialV2 && typeof file.socialV2 === 'object' ? file.socialV2 : {};
          file.socialV2.sticker = file.socialV2.sticker && typeof file.socialV2.sticker === 'object' ? file.socialV2.sticker : {};
          file.socialV2.sticker.retagModel = nextModel;
          atomicWriteJson(configFile, file);
          cfg.socialV2 = cfg.socialV2 && typeof cfg.socialV2 === 'object' ? cfg.socialV2 : {};
          cfg.socialV2.sticker = cfg.socialV2.sticker && typeof cfg.socialV2.sticker === 'object' ? cfg.socialV2.sticker : {};
          cfg.socialV2.sticker.retagModel = nextModel;
          const target = typeof resolveStickerRetagTarget === 'function'
            ? resolveStickerRetagTarget()
            : { route: 'none', spec: '', label: nextModel || '跟随聊天', shortLabel: nextModel || '跟随聊天' };
          log(`[sticker] 控制台已更新表情包 AI 标注模型：${target.label}`);
          sendJson({ ok: true, retagModel: nextModel, target });
        } });

  const handleGeminiStickerRetag = async ({ live, readBody, sendJson }) => {
    try {
      if (stickerRetagState.running) {
        sendJson({ ok: false, error: `表情包 AI 标注正在进行中（${stickerRetagState.current}/${stickerRetagState.total}），请稍候查看结果`, status: stickerRetagState }, 409);
        return;
      }
      const body = await readBody().catch(() => ({}));
      const modelOverride = String(body?.model ?? '').trim();
      const target = typeof resolveStickerRetagTarget === 'function'
        ? resolveStickerRetagTarget(modelOverride)
        : { route: 'none', label: '未初始化' };
      if (!target || target.route === 'none' || typeof analyzeStickerImage !== 'function') {
        sendJson({ ok: false, error: '当前未检测到可用于表情标注的 AI 模型（请确认 Antigravity CLI、DSH 或通用 API Key 已连通）；你也可以在下方卡片上手动编辑备注与标签。' }, 503);
        return;
      }
      const onlyUnlabeled = body?.mode !== 'all';
      const scriptUrl = pathToFileURL(path.join(CORE_ROOT, 'scripts', 'reindex-qq-stickers-gemini.mjs'));
      const { reindexQqStickers } = await import(`${scriptUrl.href}?t=${Date.now()}`);
      const wsDir = target.route === 'agy' ? antigravityCli?.getSummary?.()?.config?.workspaceDir : undefined;

      Object.assign(stickerRetagState, {
        running: true,
        current: 0,
        total: 0,
        success: 0,
        skipped: 0,
        failed: 0,
        targetLabel: target.label,
        startedAt: Date.now(),
        finishedAt: 0,
        error: ''
      });

      setImmediate(async () => {
        try {
          const summary = await reindexQqStickers({
            stickerFile: STICKER_FILE,
            workspaceDir: wsDir,
            onlyUnlabeled,
            onProgress: ({ current, total }) => {
              stickerRetagState.current = current;
              stickerRetagState.total = total;
            },
            analyzeImageFn: (args) => analyzeStickerImage({ ...args, modelOverride })
          });
          Object.assign(stickerRetagState, {
            running: false,
            total: summary?.total ?? stickerRetagState.total,
            success: summary?.success ?? 0,
            skipped: summary?.skipped ?? 0,
            failed: summary?.failed ?? 0,
            finishedAt: Date.now()
          });
          live.stickerEntries = loadStickerStore(STICKER_FILE);
          log(`[sticker] AI 视觉表情标注完成（${target.label}，成功 ${summary?.success ?? 0} / 总 ${summary?.total ?? 0}）`);
        } catch (e) {
          stickerRetagState.running = false;
          stickerRetagState.finishedAt = Date.now();
          stickerRetagState.error = String(e?.message ?? e);
          log('[sticker] AI 视觉表情标注异常: ' + stickerRetagState.error);
        }
      });
      sendJson({
        ok: true,
        onlyUnlabeled,
        target,
        message: `${onlyUnlabeled ? '未打标表情 AI 补充标注' : '全量表情 AI 重新标注'}已在后台启动（使用模型：${target.label}）`
      });
    } catch (e) {
      sendJson({ ok: false, error: e?.message ?? String(e) }, 500);
    }
  };

  add({ method: 'POST', path: '/api/stickers/retag-gemini', desc: '使用选定 AI 模型识别并标注个人表情包', handler: handleGeminiStickerRetag });
  add({ method: 'POST', path: '/api/stickers/retag-zhipu', desc: '兼容别名：转向 AI 表情包标注', handler: handleGeminiStickerRetag });
  add({ method: 'POST', path: '/api/stickers/retag', desc: '使用选定 AI 模型标注表情包', handler: handleGeminiStickerRetag });

  add({ method: 'GET', path: '/api/stickers/gallery', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
            const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '36', 10)));
            const q = (url.searchParams.get('query') || '').trim().toLowerCase();
            const emotion = (url.searchParams.get('emotion') || '').trim();
            const sort = String(url.searchParams.get('sort') || 'newest').trim();

            let list = Array.isArray(live.stickerEntries) && live.stickerEntries.length ? live.stickerEntries : loadStickerStore(STICKER_FILE);

            if (q) {
              list = list.filter((s) => {
                const text = [s.id, s.desc, s.localNote, s.usage, ...(s.tags || [])].join(' ').toLowerCase();
                return text.includes(q);
              });
            }

            if (emotion && emotion !== '全部') {
              list = list.filter((s) => {
                const text = [s.desc, s.localNote, s.usage, ...(s.tags || [])].join(' ');
                return text.includes(emotion);
              });
            }

            // 复制后排序，避免原地修改 live.stickerEntries；默认按入库时间从新到旧，确保新表情出现在第 1 页
            const indexed = list.map((s, idx) => ({ s, idx, ts: Date.parse(s.createdAt || '') || 0 }));
            if (sort === 'used') {
              indexed.sort((a, b) => (b.s.useCount || 0) - (a.s.useCount || 0) || b.ts - a.ts || b.idx - a.idx);
            } else if (sort !== 'oldest') {
              indexed.sort((a, b) => b.ts - a.ts || b.idx - a.idx);
            }
            list = indexed.map((item) => item.s);

            const total = list.length;
            const totalPages = Math.ceil(total / limit) || 1;
            const startIndex = (page - 1) * limit;
            const items = list.slice(startIndex, startIndex + limit).map((s) => ({
              id: s.id,
              resId: s.resId,
              url: s.url,
              md5: s.md5,
              source: s.source || 'qq',
              desc: s.desc || '',
              localNote: s.localNote || '',
              tags: Array.isArray(s.tags) ? s.tags : [],
              usage: s.usage || '',
              useCount: s.useCount || 0,
              lastUsedAt: s.lastUsedAt || null,
              createdAt: s.createdAt || null
            }));

            sendJson({
              ok: true,
              total,
              page,
              limit,
              totalPages,
              sort,
              stickers: items
            });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/stickers/delete', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const id = String(body.id || '').trim();
            if (!id) {
              sendJson({ ok: false, error: '未提供表情 id' }, 400);
              return;
            }
            let entries = Array.isArray(live.stickerEntries) && live.stickerEntries.length ? live.stickerEntries : loadStickerStore(STICKER_FILE);
            const removed = entries.filter((e) => !(e.id !== id && e.resId !== id && e.md5 !== id));
            const beforeLen = entries.length;
            entries = entries.filter((e) => e.id !== id && e.resId !== id && e.md5 !== id);
            if (entries.length === beforeLen) {
              sendJson({ ok: false, error: '未找到指定表情包' }, 404);
              return;
            }
            live.stickerEntries = entries;
            saveStickerStoreSafe();
            for (const r of (removed.length ? removed : [id])) recordDeletedStickerRef(STATE_DIR, r);

            // 尝试通知 QQ 远端删除
            try {
              bot?.request('delete_custom_face', { emoji_id: id }).catch(() => {});
            } catch (_) {}

            log(`[sticker] 控制台画廊删除了表情包: ${id}`);
            sendJson({ ok: true, id, total: live.stickerEntries.length, message: '表情包已从知识库中成功移除' });
            return;
          }
        } });

  add({ method: 'POST', path: '/api/socialV2/draw-image', desc: '',
        handler: async ({ req, res, url, sendJson, readBody }) => {
          {
            const body = await readBody();
            const key = String(body.key ?? '').trim();
            const prompt = String(body.prompt ?? '').trim();
            const isSelf = body.isSelf !== false;
            const refMode = String(body.refMode || 'auto').trim();
            let version = String(body.version || 'young_girl').trim();
            // 意图归一化：若提示词明确提及 Q版/二头身，强制切到 chibi；若明确提及成女/大少女，强制切到 teen_girl
            if (/Q版|q版|二头身|2头身|团子|包子脸|表情包|chibi/i.test(prompt)) {
              version = 'chibi';
            } else if (/大少女|成女|成熟|优雅|大鲸鱼娘/i.test(prompt)) {
              version = 'teen_girl';
            }
            const isFlow = Boolean(flowService?.enabled);
            const ratio = String(body.ratio || (version === 'chibi' ? '1:1' : (isFlow ? (flowService.ratio || '9:16') : '3:4'))).trim();

            if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (req.headers['x-agent-token'] && !v2ToolEnabled('drawImage')) { sendJson({ ok: false, error: '未启用：qq_draw_image' }, 403); return; }
            const imgPermDenied = checkPerm('sendImage', key);
            if (imgPermDenied) { sendJson({ ok: false, error: imgPermDenied.reason }, 403); return; }
            const imgQuota = botPermissions?.consumeImageQuota?.(key, 1);
            if (imgQuota && !imgQuota.allowed) { sendJson({ ok: false, error: imgQuota.reason }, 429); return; }
            if (!prompt) { sendJson({ ok: false, error: 'prompt 不能为空' }, 400); return; }

            const [kind, id] = key.split(':');
            const userId = String(body.userId || cfg.ownerQQ || '');
            const isOwner = userId === String(cfg.ownerQQ);

            // 引擎优先级：Google Flow（云端 2K 海报旗舰） > 本地 RTX 5080 > 即梦
            if (!isFlow && !localDrawService.enabled && !jimengService.enabled) {
              log(`🎨 生图拒绝：本开源精简版未接入重型生图引擎 会话=${key}`);
              sendJson({ ok: false, error: '本开源精简版未接入重型生图引擎（如需扩展可通过 MCP 自行挂载）' }, 403);
              return;
            }
            if (!isFlow && !localDrawService.enabled && jimengService.enabled) {
              const perm = jimengService.checkPermission(userId, isOwner, 'image');
              if (!perm.allowed) {
                sendJson({ ok: false, error: perm.reason }, 403);
                return;
              }
            }

            // 智能提示词增强：Google Flow 直传中文自然描述 + 预设画风；本地/即梦走 Danbooru+Qwen3 翻译
            const enhanced = isFlow ? null : await enhanceDrawPromptDetailed(prompt, {
              isSelf,
              version,
              root: ROOT,
              geminiClient
            });
            const finalPrompt = isFlow
              ? prompt
              : ((typeof enhanced === 'string' && enhanced.length > 5) ? enhanced : (enhanced?.prompt || prompt));
            const naturalSentence = enhanced?.sentence || prompt;

            // 「照着这张画」：AI 传 messageId，取那条消息里的原图当垫图（优先级最高的显式参考）
            let refFromMessage = null;
            const imageIndex = Math.max(1, parseInt(body.imageIndex ?? '1', 10) || 1);
            if (!body.refImagePath && !body.imageUrl && !body.image && !body.ref_image && body.messageId) {
              refFromMessage = await resolveRefImageFromMessage(key, body.messageId, imageIndex);
              if (!refFromMessage) {
                sendJson({ ok: false, error: `消息 ${body.messageId} 里没有可用的图片（可能不是带图消息，或图片已过期）。请确认 messageId 对应的是带图消息，或改传 imageUrl。` }, 422);
                return;
              }
              log(`[draw] 已从消息 ${body.messageId} 提取看图生图垫图 (第${imageIndex}张): ${path.basename(refFromMessage)}`);
            }
            const customRef = body.refImagePath || body.imageUrl || body.image || body.ref_image || refFromMessage;
            const rawExternalInput = String(body.externalCharacter || body.externalCharacterName || '').trim();
            const externalCharName = detectExternalCharacter(prompt) || (rawExternalInput ? (detectExternalCharacter(rawExternalInput) || rawExternalInput) : null);
            const turnaroundFilename = version === 'teen_girl' ? 'teen_girl_front.png' : (version === 'chibi' ? 'chibi_front.png' : 'young_girl_turnaround.png');
            const turnaroundFile = path.join(CODE_DIR, 'assets', 'character', 'default', turnaroundFilename);

            // 垫图优先级：显式传入的参考图 > 外部角色（Flow优先拉云端角色卡，没有再联网抓立绘） > 哈基米三视图
            let chosenRef;
            if (customRef) {
              chosenRef = customRef;
            } else if (externalCharName && !isFlow) {
              const art = await fetchCharacterArt(externalCharName, { cacheDir: path.join(STATE_DIR, 'character-art'), log });
              if (!art) {
                // 外部角色绝不允许静默退化成纯文字——那必然跑样。明确失败并给出补救路径。
                sendJson({ ok: false, error: `没找到「${externalCharName}」的官方立绘（B站wiki未收录或网络不可达）。画外部角色必须图生图：请直接发一张该角色的图片并说"照着这张画"，或贴一条小红书笔记链接再画。` }, 422);
                return;
              }
              chosenRef = art;
              log(`[draw] 外部角色「${externalCharName}」已自动获取官方立绘垫图: ${path.basename(art)}`);
            } else if (isSelf !== false) {
              chosenRef = turnaroundFile;
            }

            let imageUrl = undefined;
            if ((!isFlow || customRef) && chosenRef && fs.existsSync(chosenRef)) {
              try {
                const buf = fs.readFileSync(chosenRef);
                imageUrl = `data:image/png;base64,${buf.toString('base64')}`;
              } catch {}
            } else if (typeof chosenRef === 'string' && chosenRef !== turnaroundFile) {
              imageUrl = chosenRef;
            }

            const drawEngine = isFlow ? flowService : (localDrawService.enabled ? localDrawService : jimengService);
            const engineTag = isFlow
              ? `Google Flow (${flowService.model}${flowService.upscale2k ? ' · 2K' : ''})`
              : (localDrawService.enabled ? '本地 Anima/SDXL (Port 9883 · RTX 5080)' : '即梦 Seedream');
            try {
              const subjectName = version === 'teen_girl' ? '哈基米-成女三视图-DeepSeek鲸鱼娘' : (version === 'chibi' ? '哈基米-Q版三视图-DeepSeek鲸鱼娘' : '哈基米-默认形象');
              // 本地 SDXL 绘哈基米时采用原生顶级高透光管线，避免三视图降维压硬；外部图则正常注入
              const actualLocalRef = customRef || (isSelf !== false ? turnaroundFile : undefined);
              // 生图耗时 80~260 秒，远超 agent 工具调用超时：先立即回执「已受理」，
              // 图片完成后由桥接直接发到会话；否则哈基米会误判超时并重复调用，排队出重复图。
              if (drawJobs.has(key)) {
                const startedAt = drawJobs.get(key);
                sendJson({ ok: false, busy: true, error: `同一会话已有一张图在生成中（已进行 ${Math.round((Date.now() - startedAt) / 1000)} 秒），完成后会直接发送到会话。请勿重复调用；可以告诉用户耐心等待，图到了会自动出现。` });
                return;
              }
              drawJobs.set(key, Date.now());
              log(`🎨 ${engineTag}生图开始: [${finalPrompt.slice(0, 60)}] 会话=${key}`);
              sendJson({
                ok: true,
                queued: true,
                message: isFlow
                  ? '生图任务已受理：Google Flow 云端渲染并重塑 2K 高清大图中（约 60~100 秒）。图片画完后桥接会直接发送到会话，无需你转发；请勿重复调用本工具，也不要向用户表示生成失败或超时。'
                  : '生图任务已受理：本地引擎绘制中（单人约80秒，合照约4分钟）。图片画完后桥接会直接发送到会话，无需你转发；请勿重复调用本工具，也不要向用户表示生成失败或超时。'
              });
              let genRes;
              try {
                genRes = await drawEngine.generateImage(finalPrompt, {
                  rawPrompt: prompt,
                  rawSentence: naturalSentence,
                  ratio,
                  explicitRatio: Boolean(body.ratio) || version === 'chibi',
                  imageUrl,
                  isSelf,
                  refMode,
                  version,
                  // 画到外部角色时放宽负向词里的花饰/帽子禁用（见 local-draw-service）
                  isExternalCharacter: Boolean(externalCharName),
                  externalCharacterName: externalCharName || '',
                  refKind: customRef ? 'user' : (externalCharName ? 'external' : 'self'),
                  characterLora: getCharacterLora(externalCharName || ''),
                  characterSubject: subjectName,
                  refImagePath: (drawEngine === localDrawService) ? actualLocalRef : (chosenRef === turnaroundFile ? undefined : chosenRef),
                  resolveExternalArt: isFlow ? ((name) => fetchCharacterArt(name, { cacheDir: path.join(STATE_DIR, 'character-art'), log })) : undefined
                });
              } catch (genErr) {
                // HTTP 回执已发出，失败只能走 QQ 文本告知
                log(`🎨 ${engineTag}生图失败: ${genErr.message || genErr}`);
                try {
                  const failMsg = `❌ 生图失败了：${String(genErr.message || genErr).slice(0, 120)}。可以让我再试一次～`;
                  if (kind === 'private') await bot.sendPrivateMessage(Number(id), text(failMsg));
                  else await bot.sendGroupMessage(Number(id), text(failMsg));
                } catch (notifyErr) {
                  log(`⚠️ [draw] 失败通知发送也失败: ${notifyErr.message || notifyErr}`);
                }
                return;
              } finally {
                drawJobs.delete(key);
              }
              const imgUrl = genRes.url;
              if (drawEngine === jimengService) {
                jimengService.recordUsage(userId);
              }

              const sendTarget = (genRes.fullPath && fs.existsSync(genRes.fullPath))
                ? genRes.fullPath
                : (imgUrl.startsWith('/') ? path.join(CODE_DIR, 'public', imgUrl.replace(/^\//, '')) : imgUrl);

              let sentToQQ = false;
              let sendError = null;
              try {
                if (kind === 'private') {
                  await bot.sendPrivateMessage(Number(id), image(sendTarget));
                } else {
                  await bot.sendGroupMessage(Number(id), image(sendTarget));
                }
                sentToQQ = true;
                log(`🎨 ${engineTag}生图成功并已发送至 QQ (${key}): ${sendTarget}`);
              } catch (qqErr) {
                sendError = qqErr?.message || String(qqErr);
                log(`⚠️ [draw] 图片已生成但 QQ 发送超时或失败: ${sendError}，尝试重新补发一次...`);
                try {
                  await new Promise((r) => setTimeout(r, 1000));
                  if (kind === 'private') {
                    await bot.sendPrivateMessage(Number(id), image(sendTarget));
                  } else {
                    await bot.sendGroupMessage(Number(id), image(sendTarget));
                  }
                  sentToQQ = true;
                  log(`🎨 ${engineTag}生图补发成功并已发送至 QQ (${key}): ${sendTarget}`);
                } catch (retryErr) {
                  log(`❌ [draw] QQ 补发仍未成功: ${retryErr?.message || retryErr}`);
                }
              }

              log(`🎨 ${engineTag}生图回执已受理并完成 (${key}) sentToQQ=${sentToQQ}${sendError ? ' sendError=' + sendError : ''}`);
              if (sentToQQ) {
                try {
                  const st = getSocialV2State(key);
                  st.lastDrawnImage = {
                    prompt,
                    model: genRes.model || (isFlow ? flowService.model : ''),
                    width: genRes.width || 0,
                    height: genRes.height || 0,
                    url: genRes.url || '',
                    finishedAt: Date.now()
                  };
                  saveSocialV2State();
                  const interruptedWait = interruptActiveWaitV2(key, 'drawDone', {
                    text: `🎨 你刚刚绘制的图片已经正式生成完成并发送到 QQ 会话（画面内容：「${prompt}」，${genRes.width ? `${genRes.width}x${genRes.height}` : '高清'}）。现在图片已经真正发出来了，可以立刻跟对方说“画好啦”并接着图片聊一两句（严禁重复调用 qq_draw_image）。`,
                    sender: '系统'
                  });
                  if (!interruptedWait) {
                    scheduleWakeV2(key, 'drawDone');
                  }
                } catch (wakeErr) {
                  log(`⚠️ [draw] 触发出图完成唤醒失败 (${key}): ${wakeErr?.message || wakeErr}`);
                }
              }
            } catch (err) {
              // 回执（sendJson）可能已发出，此时只能记日志；发出前的校验错误仍正常返回 500
              log(`🎨 ${engineTag}生图流程异常: ${err.message || err}`);
              try { sendJson({ ok: false, error: err.message || err }, 500); } catch {}
            } finally {
              // 消息垫图是一次性临时文件：生成结束（成功或失败）即清理，别把 draw-ref 撑大
              if (refFromMessage) { try { fs.unlinkSync(refFromMessage); } catch {} }
            }
            return;
          }
        } });

  add({ method: 'GET', path: '/api/images/message', desc: '',
        handler: async ({ live, req, res, url, sendJson, readBody }) => {
          {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const messageId = String(url.searchParams.get('messageId') ?? '').trim();
            const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
            const keyMatch = /^(group|private):(\d+)$/.exec(key);
            if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
            if (live.currentMode === 'reserved2' && !agentToken) {
              sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
              return;
            }
            if (live.currentMode === 'chat' || live.currentMode === 'reserved') {
              sendJson({ ok: false, error: '一代 chat/reserved 模式图片已自动内联，按需图片工具仅 reserved2 模式可用' }, 403);
              return;
            }
            if (agentToken && !agentTokenOk(key, agentToken)) {
              sendJson({ ok: false, error: 'agent token 无效' }, 403);
              return;
            }
            const kind = keyMatch[1];
            const id = Number(keyMatch[2]);
            if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
              sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
              return;
            }
            if (agentToken && !v2ToolEnabled('getImages')) {
              sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
              return;
            }
            if (!agentToken && live.currentMode === 'closed-agent' && !v2ToolEnabled('getImages')) {
              sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
              return;
            }
            const media = findMessageMedia(key, messageId);
            if (!media.length) {
              sendJson({ ok: true, messageId, media: [], images: [], note: '该消息没有可读取的图片/表情元数据' });
              return;
            }
            try {
              const images = await fetchMediaData(media);
              const imgCount = Array.isArray(images) ? images.filter((x) => x && x.data).length : 0;
              if (imgCount > 0) antigravityCli?.noteImagesViewed?.(key, imgCount);
              sendJson({ ok: true, messageId, media, images });
            } catch (error) {
              log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
              sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
        } });

  add({ method: 'GET', prefix: '/api/tts/audio/', desc: '读取 TTS 临时音频',
        handler: async ({ url, res }) => {
          const filename = path.basename(url.pathname);
          const filePath = path.join(ROOT, 'data', 'temp_tts', filename);
          if (!fs.existsSync(filePath)) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Audio not found');
            return;
          }
          const stat = fs.statSync(filePath);
          res.writeHead(200, {
            'content-type': 'audio/mpeg',
            'content-length': stat.size,
            'cache-control': 'public, max-age=300'
          });
          fs.createReadStream(filePath).pipe(res);
        } });

  for (const voiceSendPath of ['/api/voice/send', '/api/send/voice']) {
    add({ method: 'POST', path: voiceSendPath, desc: '操作者通道发送语音',
          handler: async ({ live, req, url, sendJson, readBody }) => {
            const body = await readBody();
            const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
            const voice = voiceCfg();
            if (url.pathname === '/api/send/voice' && agentToken) {
              sendJson({
                ok: false,
                error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
              }, 403);
              return;
            }
            const key = String(body.target ?? body.key ?? '').trim();
            const parsedTarget = parseTargetKey(key);
            if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, live.currentMode)) {
              const a = cfg.allow ?? {};
              sendJson({
                ok: false,
                error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
              }, 403);
              return;
            }
            let resolved;
            try {
              resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
              return;
            }
            try {
              resolveAudioProcessing({
                volume: body.volume ?? voice.defaultVolume,
                normalize: body.normalize === true,
                loudness: body.loudness ?? voice.loudness
              });
            } catch (error) {
              sendJson({ ok: false, error: error.message }, 400);
              return;
            }
            const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
            if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
            const preview = {
              key,
              file: resolved.path,
              via: resolved.via,
              bytes: probe.size,
              duration: probe.duration,
              codec: probe.codec,
              detail: describeAudio(probe),
              warnings: probe.warnings ?? [],
              limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
            };
            if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
            const now = Date.now();
            try {
              voiceBudgetCheck('operator:cli', voice);
              const sent = await sendVoiceV2(key, resolved.path, {
                guard: false,
                audit: true,
                audio: {
                  volume: body.volume ?? voice.defaultVolume,
                  normalize: body.normalize === true,
                  loudness: body.loudness ?? voice.loudness
                }
              });
              voiceBudgetCommit('operator:cli', now);
              log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
              appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
              const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
              let readbackText = null;
              if (body.readback === true && sent.messageId) {
                try {
                  const rb = await bot.request('fetch_ptt_text', { message_id: String(sent.messageId) }, { timeoutMs: 30000 });
                  if (rb && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
                } catch (error) {
                  log(`[voice] 转写回读失败：${error?.message ?? error}`);
                }
              }
              sendJson({
                ok: true,
                ...preview,
                messageId: sent.messageId,
                verified: verification?.confirmed === true,
                readback: readbackText,
                audioProcessing: sent.audioProcessing,
                volume: sent.volume,
                loudness: sent.loudness
              });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
            }
          } });
  }

  add({ method: 'GET', prefix: '/api/sing/audio/', desc: '读取翻唱音频文件',
        handler: async ({ url, res, sendJson }) => {
          const filename = path.basename(url.pathname);
          const filePath = path.join(ROOT, 'audio', 'singing', filename);
          if (!fs.existsSync(filePath)) {
            sendJson({ ok: false, error: '音频文件不存在或已清理' }, 404);
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': fs.statSync(filePath).size,
            'Cache-Control': 'no-cache'
          });
          fs.createReadStream(filePath).pipe(res);
        } });

  for (const voiceListPath of ['/api/socialV2/voices', '/api/voice/list']) {
    add({ method: 'GET', path: voiceListPath, desc: '列出语音库音频',
          handler: async ({ req, url, sendJson }) => {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const voice = voiceCfg();
            const agentCall = Boolean(req.headers['x-agent-token']);
            if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
            if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
            if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
            if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
            if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
            const wantProbe = url.searchParams.get('probe') !== '0';
            try {
              const files = listAudioFiles(voice.dir);
              const items = [];
              for (const f of files.slice(0, 100)) {
                const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
                if (wantProbe) {
                  const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                  entry.ok = info.ok;
                  entry.bytes = info.size;
                  entry.detail = info.ok ? describeAudio(info) : null;
                  entry.seconds = info.duration ?? null;
                  if (!info.ok) entry.error = info.error;
                }
                items.push(entry);
              }
              sendJson({
                ok: true,
                key: key || null,
                dir: agentCall ? undefined : voice.dir,
                count: items.length,
                voices: items,
                limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
                hint: items.length
                  ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
                  : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
              });
            } catch (error) {
              sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
            }
          } });
  }
}

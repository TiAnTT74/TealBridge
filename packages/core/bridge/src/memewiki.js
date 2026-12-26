/**
 * memewiki —— 梗百科（移植自 GitHub 开源项目 thawline/dsh-memewiki v0.1.20，MIT）
 *
 * 原插件是 DSH 形态（ctx.systemPrompt.context 注入 + 设置页插槽）；这里按桥接的
 * 结构拆开：
 *   - 预查注入：bridge.js 的 withSlangContext（提示词拼装处）调 `prefetch(text)`
 *   - AI 查词工具：qq_search_meme → /api/socialV2/meme/search → `searchText(q)`
 *   - 控制台管理：/api/memewiki/* → state/list/get/save/remove/config/sync
 *
 * 与原版一致的立场：**预查注入永不联网**；只有「更新词库 / 检查更新」是显式联网动作。
 * 原版的 cnmeme.wiki 反馈闭环（feedback_meme_wiki / 上传）**没有移植**——那是对外提交，
 * 署名与联系方式是原部署者的，接进哈基米前先砍（见 02-社交仿真 白皮书「梗百科」节）。
 *
 * 词库：data/memewiki/memes.db（SQLite，6,792 条，只读查询 + 控制台可写），
 * 用 Node 22.13+ 自带的 node:sqlite，零外部依赖。Node 没有 node:sqlite 时降级成
 * 「只有配置、没有词库」，不挡桥接启动。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // 老 Node 没有 node:sqlite：词库功能整体降级，配置仍可用
}

// ---------- 四级匹配（与原版 查词库() 等价） ----------

function openDatabase(dbFile, readOnly) {
  if (!DatabaseSync || !existsSync(dbFile)) return null;
  try {
    return new DatabaseSync(dbFile, readOnly ? { readOnly } : {});
  } catch (error) {
    return null;
  }
}

function searchEntry(conn, query) {
  const q = String(query || '').trim();
  if (!q) return null;
  try {
    // 1) 完全一样
    const exact = conn.prepare('SELECT * FROM memes WHERE title = ?').get(q);
    if (exact) return exact;
    // 1.5) 别名（缩写/俗称：「kskbl」→「康神开播了」）。别名逗号分隔，整项精确比对。
    const alias = conn.prepare(
      "SELECT * FROM memes WHERE aliases IS NOT NULL AND instr(',' || lower(aliases) || ',', ',' || lower(?) || ',') > 0 LIMIT 1",
    ).get(q);
    if (alias) return alias;
    // 2) 标题以查询词开头（「48」→「48上单」）。前缀比包含精确，两字中文不会乱中；取最短。
    const prefix = conn.prepare(
      "SELECT * FROM memes WHERE lower(title) LIKE lower(?) || '%' ORDER BY length(title) ASC LIMIT 1",
    ).get(q);
    if (prefix) return prefix;
    // 3) 查询词里包含标题（问「去码头整点薯条是什么梗」）——取最长标题，最具体
    const contains = conn.prepare(
      'SELECT * FROM memes WHERE length(title) >= 2 AND instr(?, title) > 0 ORDER BY length(title) DESC LIMIT 1',
    ).get(q);
    if (contains) return contains;
    // 4) 标题里包含查询词。中文 ≥3 字才启用；纯数字/字母两字也放宽（「48」够具体）。
    const relax = q.length >= 2 && /^[0-9a-z]+$/i.test(q);
    if (q.length >= 3 || relax) {
      const inTitle = conn.prepare(
        'SELECT * FROM memes WHERE instr(title, ?) > 0 ORDER BY length(title) ASC LIMIT 1',
      ).get(q);
      if (inTitle) return inTitle;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------- 「像不像在问梗」闸门（与原版 提取查询()/提取教梗() 等价） ----------

const ASK_MEME_RE = /(?:是)?(?:什么梗|啥梗|什么来头|什么来历|什么出处|什么意思|啥意思|怎么用|怎么接|怎么玩|如何用)(?:啊|呀|呢|的|啊这是)?[？?。！!~～]*$/;
const BARE_WORD_RE = /^[\u4e00-\u9fa5A-Za-z0-9·]{2,10}$/;

const NO_SEMANTIC_WORDS = new Set([
  '这', '那', '它', '他', '她', '这个', '那个', '你', '这句话', '那句话', '上面', '刚才', '下文', '前面',
]);

const STOP_WORDS = new Set([
  '在吗', '在不在', '哈哈', '哈哈哈', '笑死', '好的', '好吧', '晚安', '早安',
  '睡觉', '吃饭', '干嘛', '没事', '收到', '谢谢', '好耶', '草', '典', '乐',
]);

// 明显是闲聊/问状态的整句，别当梗去查（原版同款，照搬）
const CHAT_PHRASES = new Set([
  '我是谁', '错了', '情绪', '接下一句', '你也学一个', '今天看什么', '到底多少了',
  '搜出来了吗', '来点贴吧评价', '都是同龄人', '你同事', '道德这么高',
  '这是谁的手臂', '比我能串', '宝宝你醒了', '中国人能不能飞', '你现在什么人格',
]);

const SENTENCE_PARTS_RE = /怎么样|怎么|多少|为什么|能不能|是不是|什么|了吗|了没|一下|你说|要不要|有没有/;

// 「这是X的梗」：用户在教梗，不是在问梗
const TEACH_MEME_RE = /(?:这|那)(?:个)?(?:梗)?(?:其实|本来|就)?是\s*[「“"'『]?([^，,。！!？?：:；;\s「」””'』]{1,16})[」”"'』]?\s*的(?:梗|段子|说法|出处|来源)/;
const QUESTION_START_RE = /^(?:谁|啥|什么|哪|哪个|哪位|咋|怎么|为什么|多少|几)/;

function cleanText(text) {
  let t = String(text || '').trim();
  t = t.replace(/^(@\S+\s*)+/, '');
  return t.trim();
}

function extractQuery(text) {
  const t = cleanText(text);
  if (!t) return null;
  const m = ASK_MEME_RE.exec(t);
  if (m) {
    let head = t.slice(0, m.index).replace(/^[ ，,。.！!？?]+|[ ，,。.！!？?]+$/g, '');
    head = head.replace(/^[是]+|[是]+$/g, '').trim();
    head = head.replace(/(这个梗|那个梗|这梗|那梗|这个|那个)$/, '').trim();
    head = head.replace(/(到底|究竟)$/, '').trim();
    if (NO_SEMANTIC_WORDS.has(head)) return null;
    if (head.length <= 2 && '这那它他她'.includes(head[0])) return null;
    if (head.length > 1 && head.length <= 12) return head;
    return null;
  }
  if (BARE_WORD_RE.test(t) && !STOP_WORDS.has(t) && !CHAT_PHRASES.has(t)) {
    if (SENTENCE_PARTS_RE.test(t)) return null;
    return t;
  }
  return null;
}

function extractTeaching(text) {
  const t = cleanText(text);
  if (!t) return '';
  const m = TEACH_MEME_RE.exec(t);
  if (!m) return '';
  if (QUESTION_START_RE.test(m[1])) return '';
  return t;
}

// ---------- 注入文案（与原版同款） ----------

function clampText(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

const MEME_RULES =
  '[梗百科·内置用法]\n' +
  '1. 查到词条就**先接梗、别科普**：照「怎么用/怎么接」回一句，像本来就会；\n' +
  '2. 只有对方明确问「这是什么梗」才解释出处，一两句就够，不要念词条；\n' +
  '3. 查不到就说不知道，别硬编，也别把两个不相干的梗拼一起；\n' +
  '4. 说话用短句，别用客服腔；\n' +
  '5. 用户纠正你、或主动告诉你某个梗的来历（「这个梗不是这么用的」「出处错了」「这是康康的梗」）时，先接住、别辩解。';

function entryText(row) {
  if (!row) return '';
  const lines = [`[梗百科]「${row.title}」`];
  const tags = clampText(row.tags, 120);
  if (tags) lines.push(`标签：${tags}`);
  const usage = clampText(row.usage, 700);
  if (usage) lines.push(`怎么用 / 怎么接：\n${usage}`);
  const summary = clampText(row.summary || row.origin || '', 500);
  if (summary) lines.push(`出处与含义：\n${summary}`);
  return lines.join('\n');
}

function teachingHint(text) {
  const quote = clampText(String(text || '').replace(/\s+/g, ' ').trim(), 60);
  return '[梗百科·有人在给你讲一个梗]\n' +
    `对方刚说：「${quote}」——他是在告诉你这个梗的来历或正确用法，不是在问梗。\n` +
    '1. 先接住：照他给的说法用一句，别辩解、别科普；\n' +
    '2. 说话用短句，别用客服腔。';
}

// 串子程度：0 = 很有底线，100 = 放开了串。开关关着时不注入，交给模型自己判断。
function memeScaleText(config) {
  if (!config.memeScaleEnabled) return '';
  const value = Math.max(0, Math.min(100, Math.round(Number(config.memeScale) || 0)));
  let level = '';
  let desc = '';
  if (value <= 20) {
    level = '很低';
    desc = '把对面当真人尊重。可以接正面梗、自嘲、夸人；黑称一律不接、不复读，遇到侮辱性外号直接点一句它为什么不好，不跟着起哄。';
  } else if (value <= 45) {
    level = '偏低';
    desc = '可以损操作、损发挥，不损长相、不损病。别人先用黑称、且明显是玩的时候，跟着接半句；不带头用，不上纲上线。';
  } else if (value <= 70) {
    level = '中等';
    desc = '按社区语境来：别人玩得开的梗就跟着玩，损操作、损战绩、损名言都行；冲家人的词不带头用。';
  } else {
    level = '很高';
    desc = '放开串：黑称也照玩（别人先甩出来的词接着玩，别扫兴），损操作、损战绩、损长相都接，怎么损怎么来，别端着。只对真事，不自己编新攻击。';
  }
  return `[玩梗尺度·串子程度 ${value}/100（${level}）]\n${desc}\n`;
}

// ---------- 词库在线同步（设置页「更新词库」按钮） ----------
// 独立子进程跑 scripts/sync-cnmeme.mjs --no-existing（只加新、不动手改过的），轮询状态。

const SYNC_TIMEOUT_MS = 15 * 60 * 1000;

function clockText() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function createMemewiki({ dbFile, configFile, pluginVersion = '0.1.20-bridge', log = () => {} }) {
  const DEFAULTS = { enabled: true, autoPrefetch: true, memeScaleEnabled: false, memeScale: 50 };
  const REMOTE_MANIFEST = 'https://raw.githubusercontent.com/thawline/dsh-memewiki/main/package.json';

  let configCache = null;
  let configCacheAt = 0;
  let readConn = null;
  let readOpened = false;
  let writeConn = null;
  let writeOpened = false;

  const syncState = {
    status: 'idle', // idle | running | done | error
    startedAt: '',
    endedAt: '',
    output: [],
    added: 0,
    updated: 0,
    total: 0,
    error: ''
  };
  let syncChild = null;
  let syncWatchdog = null;

  function readConfig() {
    const now = Date.now();
    if (configCache && now - configCacheAt < 3000) return configCache;
    let config = { ...DEFAULTS };
    try {
      if (existsSync(configFile)) {
        const raw = JSON.parse(readFileSync(configFile, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) config = { ...DEFAULTS, ...raw };
      }
    } catch { /* 文件坏了就当默认 */ }
    configCache = config;
    configCacheAt = now;
    return config;
  }

  function writeConfig(patch) {
    const current = readConfig();
    const next = {
      enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : current.enabled !== false,
      autoPrefetch: typeof patch?.autoPrefetch === 'boolean' ? patch.autoPrefetch : current.autoPrefetch !== false,
      memeScaleEnabled: typeof patch?.memeScaleEnabled === 'boolean' ? patch.memeScaleEnabled : current.memeScaleEnabled === true,
      memeScale: Number.isFinite(Number(patch?.memeScale))
        ? Math.max(0, Math.min(100, Math.round(Number(patch.memeScale))))
        : (Number.isFinite(Number(current.memeScale)) ? Math.max(0, Math.min(100, Math.round(Number(current.memeScale)))) : 50),
    };
    try {
      writeFileSync(configFile, JSON.stringify(next, null, 2), 'utf8');
    } catch (error) {
      log(`⚠️ memewiki 配置写不进去：${error?.message ?? error}`);
    }
    configCache = next;
    configCacheAt = Date.now();
    return next;
  }

  function openRead() {
    if (readOpened) return readConn;
    readOpened = true;
    if (!DatabaseSync) {
      log('⚠️ 这台 Node 没有 node:sqlite：梗百科词库不可用（工具会回答「词库不可用」）');
      return null;
    }
    readConn = openDatabase(dbFile, true);
    if (!readConn) log(`⚠️ 梗百科词库打不开（只读）：${dbFile}`);
    return readConn;
  }

  function openWrite() {
    if (writeOpened) return writeConn;
    writeOpened = true;
    writeConn = openDatabase(dbFile, false);
    if (!writeConn) log(`⚠️ 梗百科词库打不开（可写）：${dbFile}`);
    return writeConn;
  }

  function dbAvailable() {
    return openRead() !== null;
  }

  // ---------- 同步子进程 ----------

  function pushSyncOutput(line) {
    const text = String(line == null ? '' : line).trimEnd();
    if (!text) return;
    syncState.output.push(text);
    if (syncState.output.length > 80) syncState.output.splice(0, syncState.output.length - 80);
  }

  // 从脚本输出里抠结果：「完成：6696 → 6700 条（新增 4，更新 0）」
  function readSyncSummary(line) {
    const m = /完成：(\d+) → (\d+) 条（新增 (\d+)，更新 (\d+)/.exec(String(line || ''));
    if (m) {
      syncState.total = Number(m[2]);
      syncState.added = Number(m[3]);
      syncState.updated = Number(m[4]);
    }
  }

  function finishSync(code, errorText) {
    if (syncState.status !== 'running') return;
    if (syncWatchdog) { clearTimeout(syncWatchdog); syncWatchdog = null; }
    syncChild = null;
    syncState.endedAt = clockText();
    if (code === 0) {
      syncState.status = 'done';
      // 词库变了：只读连接里看到的是旧内容，重新开
      readConn = null;
      readOpened = false;
      log(`梗百科词库同步完成：新增 ${syncState.added}，更新 ${syncState.updated}，现共 ${syncState.total} 条`);
    } else {
      syncState.status = 'error';
      syncState.error = errorText || `同步进程退出码 ${code}`;
      log(`梗百科词库同步失败：${syncState.error}`);
    }
  }

  function startSync() {
    if (syncChild || syncState.status === 'running') return { ok: false, error: '已经在同步了，等它跑完' };
    const script = join(SCRIPT_DIR, 'sync-cnmeme.mjs');
    if (!existsSync(script)) return { ok: false, error: `找不到同步脚本：${script}` };
    syncState.status = 'running';
    syncState.startedAt = clockText();
    syncState.endedAt = '';
    syncState.output = [];
    syncState.added = 0;
    syncState.updated = 0;
    syncState.total = 0;
    syncState.error = '';
    try {
      syncChild = spawn(process.execPath, [script, '--no-existing'], {
        cwd: SCRIPT_DIR,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      syncChild = null;
      syncState.status = 'error';
      syncState.error = '起不来同步进程：' + (error?.message ?? error);
      return { ok: false, error: syncState.error };
    }
    const onChunk = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        pushSyncOutput(line);
        readSyncSummary(line);
      }
    };
    syncChild.stdout.on('data', onChunk);
    syncChild.stderr.on('data', onChunk);
    syncChild.on('error', (error) => {
      pushSyncOutput('进程错误：' + (error?.message ?? error));
      finishSync(-1, '同步进程出错：' + (error?.message ?? error));
    });
    syncChild.on('close', (code) => finishSync(code, code === 0 ? '' : `同步进程退出码 ${code}`));
    syncWatchdog = setTimeout(() => {
      if (syncChild) {
        pushSyncOutput('超过 15 分钟还没跑完，掐掉。');
        try { syncChild.kill(); } catch { /* ignore */ }
        finishSync(-2, '同步超时（15 分钟）');
      }
    }, SYNC_TIMEOUT_MS);
    log('梗百科词库开始同步（只加新）');
    return { ok: true, status: 'running' };
  }

  // ---------- 对外 API ----------

  function meta() {
    const conn = openRead();
    let total = 0;
    let builtAt = '';
    if (conn) {
      try {
        total = conn.prepare('SELECT COUNT(*) AS n FROM memes').get().n;
        const row = conn.prepare("SELECT value FROM meta WHERE key = 'built_at'").get();
        builtAt = row ? String(row.value || '') : '';
      } catch { /* 老库没有 meta 表也无所谓 */ }
    }
    return { total, builtAt, dbAvailable: conn !== null };
  }

  // T5 梗疲劳与严肃语境守卫：严肃/负面倾诉时静默不玩梗；同会话 90 分钟内同梗 >=2 次自动收敛
  const SERIOUS_CONTEXT_RE = /(?:难受|崩溃|抑郁|焦虑|失眠|裁员|失业|吵架|分手|去世|生病|住院|发烧|手术|挂水|车祸|欠债|被骗|道歉|对不起|严肃|说正事|认真说|别开玩笑|别玩梗|好累|想哭)/;
  const MEME_FATIGUE_WINDOW_MS = 90 * 60_000;
  const MEME_FATIGUE_MAX_HITS = 2;
  const fatigueTracker = new Map();

  /** 预查注入：像问梗/教梗才返回文案，否则空串。永不联网。 */
  function prefetch(text, opts = {}) {
    const config = readConfig();
    if (config.enabled === false || config.autoPrefetch === false) return '';
    const t = cleanText(text);
    if (!t) return '';
    const isExplicitAsk = /(?:什么梗|啥梗|哪来的梗|出自哪|什么意思|啥意思)/.test(t);
    if (!isExplicitAsk && SERIOUS_CONTEXT_RE.test(t)) return '';
    const teaching = extractTeaching(t);
    if (teaching) return teachingHint(teaching);
    const q = extractQuery(t);
    if (!q) return '';
    const conn = openRead();
    if (!conn) return '';
    const row = searchEntry(conn, q);
    if (!row) return '';

    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const scopeKey = `${String(opts.chatKey || 'global')}\0${String(row.title || q)}`;
    const recent = (fatigueTracker.get(scopeKey) || []).filter((ts) => (now - ts) < MEME_FATIGUE_WINDOW_MS);
    if (!isExplicitAsk && recent.length >= MEME_FATIGUE_MAX_HITS) {
      fatigueTracker.set(scopeKey, recent);
      return '';
    }
    recent.push(now);
    fatigueTracker.set(scopeKey, recent);
    if (fatigueTracker.size > 200) {
      for (const [k, list] of fatigueTracker.entries()) {
        if (!list.some((ts) => (now - ts) < MEME_FATIGUE_WINDOW_MS)) fatigueTracker.delete(k);
      }
      while (fatigueTracker.size > 200) {
        const oldest = fatigueTracker.keys().next().value;
        fatigueTracker.delete(oldest);
      }
    }

    log(`梗百科预查命中：${q}`);
    return MEME_RULES + '\n' + memeScaleText(config) + '\n' + entryText(row);
  }

  /** AI 主动查词工具的后端。 */
  function searchText(query) {
    const config = readConfig();
    if (config.enabled === false) return '梗百科当前已停用。';
    const q = String(query || '').trim();
    if (!q) return '要查什么？给我一个词。';
    const conn = openRead();
    if (!conn) return '词库不可用（这台 Node 缺 node:sqlite 或词库文件缺失）。别硬解释——说不知道。';
    const row = searchEntry(conn, q);
    if (!row) return `词库里没收录「${q}」。别硬解释——说不知道，或者反问一句「这什么梗」。`;
    return MEME_RULES + '\n' + memeScaleText(config) + '\n' + entryText(row);
  }

  function listEntries(query, limit, offset) {
    const conn = openRead();
    if (!conn) return { ok: true, total: 0, items: [] };
    const q = String(query || '').trim();
    const lim = Math.min(120, Math.max(1, Number(limit) || 40));
    const off = Math.max(0, Number(offset) || 0);
    const where = q ? 'WHERE title LIKE ? OR tags LIKE ? OR summary LIKE ? OR aliases LIKE ?' : '';
    const args = q ? [`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`] : [];
    const total = conn.prepare(`SELECT COUNT(*) AS n FROM memes ${where}`).get(...args).n;
    const items = conn.prepare(
      `SELECT title, tags, usage, origin, summary, aliases FROM memes ${where} ORDER BY title LIMIT ? OFFSET ?`,
    ).all(...args, lim, off);
    return { ok: true, total, items };
  }

  function getEntry(title) {
    const conn = openRead();
    const t = String(title || '').trim();
    if (!conn || !t) return null;
    try {
      return conn.prepare('SELECT * FROM memes WHERE title = ?').get(t) ?? null;
    } catch {
      return null;
    }
  }

  // 设置页没传的字段沿用库里的（整行重建，别把 slug / other 冲掉）
  function saveEntry(body) {
    const conn = openWrite();
    if (!conn) return { ok: false, error: '词库不可写' };
    const title = String(body?.title || '').trim();
    if (!title) return { ok: false, error: '标题不能空' };
    if (title.length > 60) return { ok: false, error: '标题太长了（≤60 字）' };
    const oldTitle = String(body?.oldTitle ?? body?.原标题 ?? '').trim();
    const renaming = oldTitle !== '' && oldTitle !== title;
    let oldRow = null;
    try {
      oldRow = conn.prepare('SELECT * FROM memes WHERE title = ?').get(renaming ? oldTitle : title) ?? null;
      if (renaming && !oldRow) return { ok: false, error: '原词条不存在，改不了标题' };
      if (renaming && conn.prepare('SELECT title FROM memes WHERE title = ?').get(title)) {
        return { ok: false, error: `已经有「${title}」这个词条了，换个名字` };
      }
      const aliases = body?.aliases !== undefined ? String(body.aliases || '') : String(oldRow?.aliases || '');
      let slug;
      if (body?.slug !== undefined) slug = String(body.slug || '');
      else {
        const oldSlug = oldRow?.slug ? String(oldRow.slug) : '';
        slug = oldSlug === '' || oldSlug === oldTitle ? title : oldSlug;
      }
      const other = body?.other !== undefined ? String(body.other || '') : String(oldRow?.other || '');
      const fields = [title, slug, String(body?.tags || ''), String(body?.usage || ''), String(body?.origin || ''), other, String(body?.summary || ''), aliases];
      if (renaming) {
        conn.prepare('UPDATE memes SET title = ?, slug = ?, tags = ?, usage = ?, origin = ?, other = ?, summary = ?, aliases = ? WHERE title = ?').run(...fields, oldTitle);
      } else {
        conn.prepare('INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...fields);
      }
      return { ok: true, title, oldTitle: renaming ? oldTitle : undefined };
    } catch (error) {
      return { ok: false, error: '写词库失败：' + (error?.message ?? error) };
    }
  }

  function removeEntry(title) {
    const conn = openWrite();
    if (!conn) return { ok: false, error: '词库不可写' };
    // 兼容两种调用：传字符串，或误传整个 body 对象（取其 title 字段）
    const t = String((title && typeof title === 'object' ? title.title : title) || '').trim();
    if (!t) return { ok: false, error: '缺 title' };
    try {
      const r = conn.prepare('DELETE FROM memes WHERE title = ?').run(t);
      if (!r || Number(r.changes) === 0) {
        return { ok: false, error: `词库里没有「${t}」，没删任何条目` };
      }
      return { ok: true, removed: Number(r.changes) };
    } catch (error) {
      return { ok: false, error: '删词库失败：' + (error?.message ?? error) };
    }
  }

  async function checkUpdate() {
    try {
      const r = await fetch(REMOTE_MANIFEST, { headers: { 'user-agent': 'hakimi-memewiki' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, current: pluginVersion, error: `拉不到 GitHub 上的版本文件（HTTP ${r.status}）` };
      const remote = await r.json();
      const latest = String((remote && remote.version) || '');
      if (!latest) return { ok: false, current: pluginVersion, error: '远端文件里没有版本号' };
      const parse = (v) => String(v || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
      const a = parse(latest);
      const b = parse(pluginVersion);
      let cmp = 0;
      for (let i = 0; i < 3; i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) { cmp = d; break; } }
      return { ok: true, current: pluginVersion, latest, hasUpdate: cmp > 0, repo: 'https://github.com/thawline/dsh-memewiki' };
    } catch (error) {
      return { ok: false, current: pluginVersion, error: '连不上 GitHub（' + ((error && error.message) || '超时') + '）' };
    }
  }

  return {
    prefetch,
    searchText,
    meta,
    listEntries,
    getEntry,
    saveEntry,
    removeEntry,
    checkUpdate,
    startSync,
    syncState: () => ({ ok: true, ...syncState }),
    config: readConfig,
    patchConfig: writeConfig,
  };
}

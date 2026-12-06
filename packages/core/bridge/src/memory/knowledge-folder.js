// 知识库资料夹（knowledge-folder）
//
// 来源：矩阵庭院 knowledge-base 的「丢个 txt/md 进去就会用」思路（MIT），
// 按哈基米的 HybridMemory 结构重写：不新建检索通道，只把资料切块写进现有记忆库。
//
// 用法：config.json → mind.knowledgeFolder:
//   { "enabled": true, "dir": "", "intervalMin": 10, "maxChunkChars": 600,
//     "importance": 5, "maxAddPerRun": 20, "privateOnly": true, "maxChunksPerFile": 1000 }
//   · dir 留空 = <ROOT>/data/knowledge
//   · privateOnly 默认 true：资料块不进群聊召回（key 是全局 '*'，靠这个标记隔离）
//   · 默认关闭：开着会让资料进入每轮检索，先确认内容质量再开。
//
// 行为边界：
//   · 只读用户文件，不改、不删；
//   · 文件删了不会删记忆（记忆库没有可靠的反向索引），只会停止新增；
//   · 状态落 state/knowledge-folder.json，记录每个文件已入库的块哈希；
//   · 任何异常都只打日志，不影响桥接主流程。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SUPPORTED = new Set(['.md', '.markdown', '.txt']);
const MAX_FILE_BYTES = 1024 * 1024;

export function startKnowledgeFolderSync(options = {}) {
  const root = path.resolve(options.root || path.resolve(process.cwd(), 'data', 'knowledge'));
  const stateFile = path.resolve(options.stateFile || path.resolve(process.cwd(), 'state', 'knowledge-folder.json'));
  const store = options.store;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const intervalMs = Math.max(60_000, Number(options.intervalMin || 10) * 60_000);
  const maxChunkChars = Math.min(2000, Math.max(200, Number(options.maxChunkChars) || 600));
  const importance = Math.min(5, Math.max(1, Number(options.importance) || 5));
  const maxAddPerRun = Math.min(100, Math.max(1, Number(options.maxAddPerRun) || 20));
  // 资料夹默认按「私密」处理：group 会话永远不召回，避免私人笔记从群里漏出去。
  const privateOnly = options.privateOnly !== false;
  // 单文件块上限只防病态大文件；超过时明确记日志，不再静默截断。
  const maxChunksPerFile = Math.min(5000, Math.max(50, Number(options.maxChunksPerFile) || 1000));
  const KB_PREFIX = '【资料夹·';
  const kbText = (rel, chunk) => `${KB_PREFIX}${rel}】${chunk}`;
  let running = false;
  let timer = null;
  let firstTimer = null;

  function readState() {
    try {
      if (!fs.existsSync(stateFile)) return { version: 1, files: {} };
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return {
        version: 1,
        files: raw && typeof raw.files === 'object' && raw.files ? raw.files : {}
      };
    } catch {
      return { version: 1, files: {} };
    }
  }

  function writeState(st) {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (e) {
      log(`[knowledge] 状态写盘失败: ${e?.message ?? e}`);
    }
  }

  function walk(dir, out, depth = 0) {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // 固定顺序，保证每轮切片（maxAddPerRun）的先后稳定，状态可复现。
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, out, depth + 1);
      } else if (ent.isFile() && SUPPORTED.has(path.extname(ent.name).toLowerCase())) {
        out.push(full);
      }
    }
  }

  function splitChunks(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const chunks = [];
    let buf = '';
    let heading = '';
    const flush = () => {
      const body = buf.trim();
      if (body) chunks.push(heading && !body.startsWith(heading) ? `${heading}\n${body}` : body);
      buf = '';
    };
    for (const line of lines) {
      if (/^#{1,6}\s+/.test(line)) {
        flush();
        heading = line.trim();
        continue;
      }
      if (!line.trim()) {
        // 空行：段落边界；当前块够长就切
        if (buf.trim().length >= Math.floor(maxChunkChars * 0.6)) flush();
        else buf += '\n';
        continue;
      }
      if ((buf + line).length > maxChunkChars) flush();
      buf += line + '\n';
    }
    flush();
    return chunks
      .map((c) => c.trim())
      .filter((c) => c.length >= 12)
      .slice(0, maxChunksPerFile);
  }

  async function run() {
    if (running || !store || typeof store.addMemories !== 'function') return;
    running = true;
    try {
      if (!fs.existsSync(root)) return;
      const files = [];
      walk(root, files);
      if (!files.length) return;
      const st = readState();
      const pending = [];
      for (const file of files) {
        let stat;
        try { stat = fs.statSync(file); } catch { continue; }
        if (!stat.isFile()) continue;
        const rel = path.relative(root, file).replace(/\\/g, '/');
        if (stat.size > MAX_FILE_BYTES) {
          if (st.files[rel]?.skipped !== 'too-large') log(`[knowledge] 跳过 ${rel}：${Math.round(stat.size / 1024)}KB 超过 1MB 上限`);
          st.files[rel] = { skipped: 'too-large', size: stat.size, mtime: stat.mtimeMs };
          continue;
        }
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const chunks = splitChunks(text);
        if (chunks.length >= maxChunksPerFile) {
          log(`[knowledge] ${rel} 达到单文件块上限 ${maxChunksPerFile}，后面的内容本轮不处理`);
        }
        const old = st.files[rel] || { chunks: [] };
        const known = new Set(Array.isArray(old.chunks) ? old.chunks : []);
        const failed = old && typeof old.failed === 'object' && old.failed ? { ...old.failed } : {};
        const fresh = [];
        for (const chunk of chunks) {
          const full = kbText(rel, chunk);
          const hash = crypto.createHash('sha1').update(full).digest('hex').slice(0, 16);
          if (known.has(hash)) continue;
          if ((Number(failed[hash]) || 0) >= 3) continue; // 三次都没入库就不再每 10 分钟重试
          fresh.push({ hash, text: full });
        }
        if (!fresh.length) {
          st.files[rel] = { mtime: stat.mtimeMs, size: stat.size, chunks: [...known], failed };
          continue;
        }
        pending.push({ rel, fresh, known, failed, stat });
      }

      let added = 0;
      for (const item of pending) {
        if (added >= maxAddPerRun) break;
        const slice = item.fresh.slice(0, maxAddPerRun - added);
        const entries = slice.map((c) => ({
          // 关键：必须是全局 '*'，不能用 kb:<文件>。检索的可见范围只认
          // 「当前会话 + 全局 + 私聊语境下的 group:%」，kb:xxx 三路都看不见。
          key: '*',
          kind: 'fact',
          text: c.text,
          source: 'kb',
          importance,
          privateOnly
        }));
        try {
          const res = await store.addMemories(entries, { detail: true });
          const detail = res && typeof res === 'object' ? res : { added: Number(res) || 0, accepted: null };
          const accepted = detail.accepted ? new Set(detail.accepted) : null;
          added += Number(detail.added) || 0;
          for (const c of slice) {
            // detail.accepted 是「真正写进库」的文本；被去重/过滤的块不记 known，
            // 留到下一轮重试（最多 3 次），否则会像旧版一样被永久标成已处理。
            if (!accepted || accepted.has(c.text)) {
              item.known.add(c.hash);
              delete item.failed[c.hash];
            } else {
              item.failed[c.hash] = (Number(item.failed[c.hash]) || 0) + 1;
            }
          }
          item.stats = { mtime: item.stat.mtimeMs, size: item.stat.size, chunks: [...item.known], failed: item.failed };
          log(`[knowledge] ${item.rel} 新增 ${detail.added} 条（本次共 ${added}）`);
        } catch (e) {
          for (const c of slice) item.failed[c.hash] = (Number(item.failed[c.hash]) || 0) + 1;
          item.stats = { mtime: item.stat.mtimeMs, size: item.stat.size, chunks: [...item.known], failed: item.failed };
          log(`[knowledge] ${item.rel} 入库失败: ${e?.message ?? e}`);
        }
        st.files[item.rel] = item.stats;
      }
      writeState(st);
    } catch (e) {
      log(`[knowledge] 扫描异常: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  }

  // 启动后 20 秒先跑一次（避开启动高峰），之后按 interval。
  firstTimer = setTimeout(() => { void run(); }, 20_000);
  firstTimer.unref?.();
  timer = setInterval(() => { void run(); }, intervalMs);
  timer.unref?.();
  log(`[knowledge] 资料夹同步已启动：${root}（每 ${Math.round(intervalMs / 60000)} 分钟）`);

  return {
    run,
    stop() {
      if (timer) clearInterval(timer);
      if (firstTimer) clearTimeout(firstTimer);
      timer = null;
      firstTimer = null;
    }
  };
}

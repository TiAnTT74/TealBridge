# 分层记忆（移植自 Agent Chat）

**来源**：Agent Chat 2.5.1 `src/platform-layered-memory.js`，MIT，作者 Kondius。
**原则**：内核整份照抄，只动 6 处，每处都带 `[哈基米移植]` 注释标好原因。不重写、不"优化"。

## 文件

| 文件 | 是什么 |
| --- | --- |
| `layered-memory.js` | 原版内核（`LayeredMemoryStore`）。卡片=400 字摘要 + 原文引用、保留曲线、分区、纠错、影子 |
| `adapt.js` | 哈基米适配：SQLite 行 → 原版条目；固定 botId/ownerId；key → ctx |
| `shadow.js` | 影子对照：现有召回照常跑，旁边静默跑一遍新召回，只记账 |
| `selftest.mjs` | 自检：建索引 → 打印分层 → 跑几条真查询 |

## 与原版的 6 处差异

1. `canonicalChat` 放行 `'*'`——哈基米用 `*` 表示群聊私聊共享的记忆。
2. `sourceContext` 认 `'*'` 为 `sources=['*']`，整条记忆对所有会话可见。
3. 新增 `chatMatches()`：支持 `*`、`private:*`、`group:*`、`owner-private` 四种通配。
4. `#visible` 改用 `chatMatches()`（原版是一对一 `includes`）。
5. `crossSession`：群聊记忆自动追加 `private:*`，对应哈基米"私聊能想起群里的事"。
6. 卡片 id 只吃「源条目 + 正文校验和」，不吃可见范围——否则改一次授权就复制一份卡。

## 用法

```bash
# 自检（只读 state/memory.db，索引写 data/layered-memory/）
node src/memory/layered/selftest.mjs

# 影子总开关：有这个文件才跑，删掉就停（不需要改代码）
type nul > state/layered-shadow.on

# 账本（一行一次唤醒）
data/memory-shadow.jsonl
```

账本字段：`oldChars` 现有召回的字符数、`newChars` 新召回的字符数、`oldHits`/`newHits`
条数、`overlap` 两边重合几条、`statuses` 分层、`ms` 耗时。

## 实测基线（2026-11-06，4856 条真实记忆）

- 建索引：**389~758 ms**，索引 7.68 MB
- 分层候选：私聊 4856 张（含跨会话群聊记忆）、群聊 4405 张
- 保留曲线：事件 30 天、关系/知识 90 天；`R = 2^(-天数/稳定期)`
- 单次检索：**50~60 ms**（全量打分，未建倒排）
- 8 张卡片约 480~580 字，现有召回预算 2800 字

## 星网视图

- 页面：控制台「记忆」页里的「记忆星网」卡片（`public/memory-star.js` + `memory-star.css`）
- 渲染器：整段复用 Agent Chat 的 `brain-network.js`（球面布局、拖拽旋转、缩放、分区、索引分页），只换了数据来源
- 接口：`GET /api/memory/star`（带 `x-console-token`）→ 最近 3000 张卡片，约 0.72 MB
- 卡片标签：`群聊 / 私聊 / 共享 / 主人私有 + 事件 / 关系 / 知识`，星网按这些标签自动分区

## 索引与性能

- 启动即建实例，**8 秒后在后台预建索引**，之后每 5 分钟检查一次库有没有变。
  实测 4873 张卡 / 819 ms，现在不在唤醒路径上。
- 唤醒时才读索引，正常情况下是内存命中，几十毫秒。

## 影子面板

控制台「记忆」页 →「影子对照」：显示已记录次数、新旧召回的平均字数与条数，以及每次唤醒的对比表
（时间 / 会话 / 旧 / 新 / 重合条数）。数据来自 `GET /api/memory/shadow`，只读。

## 三个开关（都是文件，删掉就回默认，不用改代码）

| 文件 | 作用 |
| --- | --- |
| `state/layered-shadow.on` | 影子对照：新旧两套召回并行，只记账 `data/memory-shadow.jsonl` |
| `state/layered-primary.on` | **主召回切换**：打开后记忆块改由卡片渲染（≤1200 字），关掉立刻回旧路径 |
| `data/layered-memory/memory-overlay.json` | 置顶/状态/纠错的覆盖层（控制台写，内核读） |

## 卡片管理

控制台「记忆」页 → 记忆星网 → 点任意一颗星，右侧详情下方有：置顶、状态（热/温/冷/归档）、
写一句纠错。走 `POST /api/memory/star/patch`，写进覆盖层，下一次召回就按新摘要走。

## 已知差异与待办

- `owner-private` 卡片映射到 `private:0000000000`（硬编码主人号，换主人要改常量）。
- 首次检索会同步建索引（约 0.8 秒），应改成启动后后台预建。
- 检索是字面 n-gram，不走向量；将来把向量通道的候选喂给卡片层，才是真正的"三路 + 卡片"。
- 影子目前只记字符与条数，还没做"这条新召回老路径漏了"的逐条比对。

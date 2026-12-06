# Antigravity CLI (`agy`) 接入 QQ 机器人 · Agent 架构分析与适配实施规范

> **Document Purpose**: 本规范专供阅读目标仓库的 **AI Coding Agent** 使用。  
> **Critical Constraint**: 本规范提炼自一套高度定制化的 QQ Bot 桥接系统，**严禁直接复用原文中的路径、配置字段名、工具名或脚本**。接入前必须先执行 **Phase 0 项目审计**，按目标仓库的真实架构重新映射与改造。  
> **Account Risk Notice**: 尽管采用官方 CLI 途径，高频无头运行与代理链路仍无法保证 100% 零风控风险；**务必明确提示用户优先使用专门的 Google 小号/副号进行隔离登录与配额消耗，避免绑定主力/核心资产账号**。

---

## Phase 0 · 接入前强制仓库审计（禁止跳过写代码）

在创建或修改任何文件前，Agent 必须先通读目标仓库并向用户对齐以下边界（存在模糊处先提问确认）：

1. **QQ 协议层与出站模式**
   - 协议端类型（OneBot v11 / NapCat / Lagrange / Go-CQHTTP / 自研网关等）与连接方式（WS / HTTP）。
   - 消息流控机制：是否有批处理合批窗（batch window）、静默等待（observation wait）、防重复发言守卫、引用的 `message_id` / 本地 `seq` 游标。
   - 回复载体：Agent 直接返回纯文本由网关代发，还是通过 MCP 工具主动发信（如 `send_message` / `mark_read`）。
2. **现有 AI 调用与会话治理**
   - 原主链路如何调用模型（OpenAI REST / SDK / 内部 Daemon）及是否有备用通道（用于 fallback 兜底）。
   - 会话键（session key）设计：是否按 `private:<uid>` 与 `group:<gid>` 分离、是否存在私聊信息防泄露到群聊的安全边界。
   - 上下文/记忆方案：是否有独立记忆库（SQLite / Vector / Markdown）、会话轮换与历史提炼机制。
3. **运行环境与账密前提**
   - 宿主 OS（Windows vs Linux/macOS：影响 `CreateProcess` 32KB 限制与系统凭据库机制）。
   - **Node.js 运行时**：检查 `node -v` 是否 `>= 22.13.0`（跨账户与原生 `node:sqlite` 均需此版本）；若缺失或偏旧，优先用 `winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements` 安装到公共目录 `C:\Program Files\nodejs\` 并刷新 `PATH` 复检，或指引下载官方 `.msi` 安装包。
   - **PowerShell 7 (`pwsh`) 环境**：部署阶段优先检测是否已安装完整版 PowerShell 7（如 `C:\Program Files\PowerShell\7\pwsh.exe`，须排除 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` 商店假别名）；未安装则建议先通过 `winget install --id Microsoft.PowerShell -e --source winget` 安装，安装后后续部署与运维脚本默认优先使用 `pwsh`（UTF-8 中文更稳）。
   - 用户本机可用代理端口（HTTP/HTTPS/SOCKS 端口及支持地区节点）与小号登录状态；**并在动工前停下来向用户明确确认 Google 小号的隔离策略**（二选一：① 当前 Windows 用户固定保持桌面端登录小号、不切主力号——补充提醒用户：若主桌面长期也登**同一个**号通常不会互踢下线，但会**共享同一套 5 小时滚动额度池**且勿在桌面主动撤销授权；② 主桌面需常切主力大号时，新建独立 Windows 本地用户物理隔离小号凭据，代理可复用 `127.0.0.1:<端口>`，并询问是否帮用户配好「保存密码、后台按小号用户身份运行」的计划任务）。
   - **双开 QQ 身份核对（防主号误注入）**：指导用户「日常主号走原版 QQ 快捷方式，只有机器人小号走协议端/SnowLuma 注入」；接入后须调 `get_login_info` 回显当前绑定 `user_id` 与 `nickname` 请用户确认，若检测到 `user_id === ownerQQ` 须立即阻断并提示切换。
   - **全局定制冲突检查**：宿主用户全局配置目录（如 `~/.gemini/config/` 下的全局 Rules/Skills）是否含面向开发者自身的编程规范或个人记忆；若有，须提示用户迁移到编程工作区级别，避免污染纯对话 Bot 人格。
4. **废弃僵尸功能清理与 CLI 工具面自主精简（强制执行，禁止照搬全量工具）**：
   - **强制剔除 4 项停滞/废弃模块**：若目标仓库存在以下功能，接入/升级时**必须主动清理下线**（从 `mcp_config` / 工具注册、`bridge.js` / `config.json` 与控制台界面一并剔除）：
     1. **行愿 (`xingyuan`)**：`qq_wish_open`、`qq_wish_close`、`qq_wish_list`、`qq_wish_read_artifact` 及 `xingyuan` 路由/配置/面板；
     2. **鱼缸世界 (`fishWorld` / `dafeiyu-room` `5200`)**：轮询客户端、`worldLine` 提示词注入、`fishWorld` 配置与对应控制台/客户端页签卡片（除非用户本人正在活跃魔改自用 5200 世界）；
     3. **桌面眼 (`desktop-eye`)**：默认关闭并剥离 `desktopEye` 上下文注入；
     4. **AI 反馈 (`qq_report_feedback`)**：停滞工具与对应 `feedback` 面板参数。
     （注：若目标分支还包含 **愿望 (`wishes`/`qq_add_wish`)、随笔 (`essays`/`qq_write_essay`)、心声 (`MonologueEngine`/`qq_write_thought`)、念想 (`hearts`/`desires`/`qq_add_desire`)** 且用户并不在私用或未开 DSH 后台托管，也建议一并从 CLI 工具、控制台卡片与提示词里剔除。）
   - **强制优化全场景必冗余的 10 个工具**（任何分支都应直接收口或移除，避免每轮多烧数千 Schema Token 且误导模型）：
     - 将 `qq_reply`、`qq_send_burst`、`qq_send_group_message`、`qq_send_private_message` **全部统一收口到单一 `qq_send_message`**（支持单条/分条 `messages` 数组 + `replyToMessageId` 引用 + `stickerId` 表情包），在 `reserved2` / CLI 侧彻底不注册这 4 个旧发送工具；
     - 彻底移除已被唤醒快照/上下文直接喂入的 **`qq_get_prompt`、`qq_social_state`、`qq_get_my_recent_messages`、`qq_status`、`qq_report_feedback`**，以及空烧一轮调用的 **`qq_essay_skip`**（随笔提示词改为“不想写直接跳过”，不调工具）。
   - **按目标仓库实况由 Agent 自主判断进一步精简 CLI 工具（Critical）**：
     - 绝不能把另一套项目的 40~59 个工具原封不动挂给 Antigravity CLI！接入前必须先盘点目标用户的 **`config.json` 启用项** 与 **历史工具调用习惯**：
       - **未启用的重功能直接不注册**（例如没配 TTS/GPT-SoVITS 就删 `qq_send_speech`/`qq_send_voice`/`qq_list_voices`；没开唱歌不挂 `qq_sing_song`；没接 ComfyUI/即梦不挂 `qq_draw_image`；没启用向量/日记随笔则不挂对应写工具）；
       - **只在后台 DSH/Worker 跑的功能从 CLI 摘除**：若用户保留 DSH 在后台自动处理随笔、内心独白/秘密本、体面守则、记忆归并/删库、梗词联想或链接解析，则为 MCP Server 增加注册期白名单（如 `--cli-slim` 启动参数 + `CLI_SLIM_TOOLS` 白名单），**仅向 `agy` 工作区的 `mcp_config.json` 暴露前端一线聊天真实需要的工具**（通常精简至 `15~19` 个，如发信/发表情/拍一拍/等消息/设唤醒/标已读/查未读最近详情/转发/按需看图/记查轻量记忆/按需联网/按需语音生图），把后勤工具留给无 `--cli-slim` 的 DSH；若用户完全纯 CLI 运行且明确想保留某些扩展（如随笔/梗百科），则在核实用户意愿后仅保留其真正开启的项，并同步给用户确认清单。

---

## Phase 1 · `agy` 无头运行时协议与真实行为契约（Verified Specs）

以下行为已在 `agy.exe`（Antigravity CLI v1.5+）实测确认，适配代码时可直接依赖其契约：

### 1. 调用参数与流式投递（规避命令行长度上限）
Windows `CreateProcess` 命令行上限约 32KB，**严禁**使用 `-p "<大段prompt>"`。统一采用 `stdin` NDJSON 流模式：

```text
agy --input-format stream-json --output-format stream-json \
  --model <model_id> --effort <low|medium|high|xhigh|max> \
  --sandbox --settings <temp_settings_json_path> \
  [--conversation <existing_conversation_id>]
```

- **写入 `stdin`**（单行 JSON + 换行，写完立即 `stdin.end()`）：
  ```json
  {"event":"user","message":{"role":"user","content":"<完整的提示词与本轮上下文>"}}
  ```
- **解析 `stdout`**（按行 JSON 解析，忽略杂散非 JSON 行）：
  - `parsed.event === "init"`：`parsed.conversation_id` 为新/续会话 ID，持久化到 `[key -> conversationId]` 映射表。
  - `parsed.event === "result"`：`parsed.result.status === "SUCCESS"` 判定成功；取 `parsed.result.conversation_id`、`parsed.result.response`、`parsed.result.usage`。
- **会话级 `--settings` 文件**：写入临时 JSON（最小授权）：
  ```json
  { "permissions": { "allow": ["mcp(*)", "search_web(*)"] } }
  ```
  作用：无头状态下跳过 MCP 工具及内置只读联网搜索 `search_web` 的人工交互确认，同时**禁止**使用 `--dangerously-skip-permissions` 或修改用户全局权限配置。

### 2. 代理与 OAuth 登录凭据机制
- **运行期代理（局部注入，严禁全局污染）**：只在 `spawn(agy, ...)` 的子进程 `env` 写入 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 及小写变体 `http_proxy`、`https_proxy`、`all_proxy`（指向同一本地 HTTP 代理端口，如 `http://127.0.0.1:7890`）。绝不将该代理写入 Bridge 主进程或连接本地引擎（TTS/Ollama/内网服务）的请求中。
- **登录期 OAuth 陷阱**：若终端未设置上述代理环境变量，`agy` 完成浏览器授权后在换取 token 时会因直连超时报错 `couldn't log in: token exchange failed: Post "https://oauth2.googleapis.com/token": dial tcp ...`。登录前必须在同一终端注入代理环境变量。节点需为支持地区（遇到 `location is not supported` 需切换出口节点）。
- **账号凭据存储位置与独立切号**：
  - Windows v1.5+ 默认存入 **Windows 凭据管理器（Credential Manager）**，TargetName 为 `gemini:antigravity`（JSON 含 `token`、`auth_method`、`id_token`、`id_token_email`）；部分旧版/非 Win 环境使用 `~/.gemini/antigravity-cli/antigravity-oauth-token`。
  - **账号凭据与桌面端同步坑（2026-11 实测更新）**：同 Windows 登录用户下，新版 Antigravity 桌面端（如 `2.34.0` 的 `language_server.exe`）在切换或刷新登录态时，会以 `auth_method: "consumer"` + `writer_id` **覆盖写入系统凭据管理器的 `gemini:antigravity`**。因此同 Windows 用户下无法长期做到“桌面端挂大号、CLI 挂小号互不干扰”——桌面端切号会连带把 CLI 一起顶过去。**真要强隔离（桌面主力与 Bot 小号完全独立），必须使用独立 Windows 本地用户**（Windows Credential Manager 按系统用户 SID 隔离；而本机 `127.0.0.1:<端口>` 代理可同机跨用户直接复用）。**注意**：`AGY_ACCOUNT` 环境变量仅针对插件生态多账号路由，不控制无头 `agy` 二进制进程切号。
  - **账号可观测**：Windows 下可通过调用 `advapi32.dll` (`CredRead("gemini:antigravity", 1, 0, ...)`) 解析 `id_token_email` 或 JWT `id_token` payload，在后台/日志实时校验当前消耗的是小号额度，避免误烧主号。
  - **Windows 静默调用防闪框铁律（禁止命中 `WindowsApps\pwsh.exe`）**：如果目标电脑未装完整版 PowerShell 7，裸调 `pwsh` / `pwsh.exe` 会命中 Microsoft Store 应用执行别名（`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`），**即便 `execFile` 传了 `windowsHide: true` 或由 `wscript`/`VBS` 传参 `0` 隐藏，每 30 秒定时调用依然会闪一次黑框**！后台读凭据及静默巡检只允许：① 先确认存在真实 `pwsh.exe`（非 `WindowsApps` 路径）后再调用，或 ② 统一回落到系统完整路径 **`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`**（加 `-NoProfile`，且保持 PS 5.1 语法兼容）。

### 3. 可用模型参考（可通过 `agy models` 实时查询）
- **低延迟高性价比主力推荐**：`gemini-4-hydrogen-low`（`--effort low`）
- **其它可选档位**：`gemini-4-hydrogen-{medium|high|xhigh}`、`gemini-4-carbon-{low|medium|high}`、`gemini-4-neon-{low|medium|high|xhigh}`、`gemini-pro-orchestrator*`、`claude-sonnet-5-5-{low|medium|high}`、`claude-opus-5-5-{low|medium|high}`（注：旧版 `gemini-3.8-flash-*` 已下线）

### 4. `usage` 统计与上下文窗口口径陷阱（必避）
`result.usage` 存在两个反直觉行为，按常规 OpenAI 口径计算一定会出错：
1. **`input_tokens` 不含 `cache_read_tokens`**：`usage.input_tokens` 仅代表未命中缓存的新增输入。
   - **错误公式**：`cacheReadTokens / inputTokens`（会算出 >100% 如 `519%`）。
   - **正确公式**：`cacheHitRate = cacheReadTokens / (inputTokens + cacheReadTokens)`。
2. **`result.usage.input_tokens` 是单轮内所有 LLM 子步骤的累加值**：一轮内若有多次工具调用（发送 + 拉取未读 + 观察等待），该值会成倍累加（例如真实上下文仅 37k，累加却显示 103k）。
   - **后果**：若直接用它与轮换阈值（如 120k）对比，会误判上下文已满并频繁重建会话、清空热缓存。
   - **正确上下文水位读取**：在轮次结束后，从 CLI 自动落盘的转录文件 tail（最后 64KB 即可）：
     `<user_home>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
     向后查找最后一条 `type === "PLANNER_RESPONSE"`（或含 `input_tokens` 字段）记录，计算：
     `realContextTokens = Number(row.input_tokens || 0) + Number(row.cache_read_tokens || 0)`。

---

## Phase 2 · 必须落地的安全隔离与工具沙箱（Invariants）

### 1. 专用沙箱工作区（禁止指向业务代码仓库）
为 Bot 创建完全独立的最小目录作为 `spawn` 的 `cwd`（例如 `<bot_root>/agy-workspace/`），目录内仅放：
- `AGENTS.md`（Bot 人格约束 + 隔离铁律 + 高频 MCP 工具精确参数速查）
- `.agents/plugins/<bot-mcp>/plugin.json` 与 `mcp_config.json`（只挂载封装好鉴权/脱敏/白名单的 QQ MCP Server；**绝不挂载** shell、任意文件读写、记忆库直写/删库、内部运维等高危工具）
- `.agents/hooks.json` + `PreToolUse` 守卫脚本

### 2. Fail-Closed `PreToolUse` Hook 白名单门禁
配置 `.agents/hooks.json`：
```json
{
  "bot-sandbox-guard": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "node ./scripts/pre-tool-guard.mjs", "timeout": 5 }
        ]
      }
    ]
  }
}
```
钩子脚本逻辑（**Fail-Closed：解析失败或未显式命中白名单一律 `deny`**）：
- 允许：QQ MCP Server 命名空间下的安全 `qq_*` 工具（兼顾直连名与 `call_mcp_tool` 封装形态，注意兼容参数字符串外层可能带双引号 JSON 转义的情况）；
- 按需最小放行：仅允许内置只读 Google 搜索 `search_web`（不放行 `read_url_content`），以及 `read_file`/`view_file` 读取 `.gemini/antigravity(-cli)?/mcp/<qq_mcp_server>/*.(json|md)` 描述文件；
- 拒绝并审计：`run_command`、任意磁盘读写、其它 MCP Server、子 Agent 派发等全部返回 `{"decision":"deny","reason":"..."}` 并记录到 `logs/hook-audit.jsonl`。

### 3. `AGENTS.md` 高频工具参数小抄（性能关键优化）
`agy` 对较大规模的 MCP Server 往往延迟加载详细参数 schema。若不在工作区 `AGENTS.md` 预先提供核心工具的紧凑 JSON 参数模板：
- 模型会在首轮因盲猜参数触发 `-32602 Invalid arguments`，或主动多花一轮调 `read_file` 查看 schema `.json`，平白拖慢 5~10 秒；
- 将最常用的工具（发消息、等消息、标已读、看图、主动检索记忆、发语音/生图等，限 8 个以内、每个 1 行示例）直接写入机器人工作区 `AGENTS.md`，可实现收到输入后 **1 秒级别零报错直接调参发信**。同时保持 `AGENTS.md` 精简稳定，不频繁改动，以保护 Prompt Cache 前缀复用率。

---

## Phase 3 · 运行调度、容灾与记忆闭环架构

### 1. 按会话 Key 隔离并发（禁止全局并发=1）
- 维护 `turnChains = new Map<key, Promise>()` 与 `runningTurns = new Map<key, meta>()`：
  - 同一会话 `key`（如 `group:xxx` 或 `private:yyy`）内严格串行，防止乱序回复；
  - 不同 `key` 之间完全并行、各自持有独立 `conversationId`，彻底解决“群聊进入 30~120s 观察等待期拖死私聊响应”的问题；
  - 严格实行“群私聊隔离”：除产品明确需要单向记忆（群 -> 私）并配出站泄露拦截外，上下文会话禁止跨 `key` 复用。

### 2. 活跃进度感知超时（替代一刀切进程 Kill）
若聊天轮内包含多轮连续对话 + 120s 观察等待，单一固定壁钟超时（如 `300s`）极易在活跃聊天收尾前硬杀健康进程。应实现双定时器机制：
- **总时长上限 `timeoutMs`**：给足长聊空间（建议默认 `900000` ms = 15 分钟）。
- **无进展卡死守卫 `stallTimeoutMs`**：定期检查 `lastActivityAt`（每次收到 `stdout` 数据 **或** 工作区 `hook-audit.jsonl` 的 `mtimeMs` 更新即刷新 `lastActivityAt` 并将 `hadProgress = true`）；仅当连续超过 `stallTimeoutMs`（必须严格大于最长 MCP 等待窗，如等待窗 120s 则设 `240s`）既无流输出也无任何工具活动时才判定卡死并 kill。
- **冷却判定区分**：若在 `hadProgress === true` 情况下触及单轮总时长封顶退出，说明账号/网络完全健康，**绝不触发全局账号冷却**，以免连坐冻结其它会话。

### 3. 防双发护栏与自动回落容灾
- **防双发判定（Critical）**：发起 CLI Turn 前记录 `turnStartAt = Date.now()`；每次 QQ MCP 实际发出消息/语音成功时由 Bridge 更新 `lastActionAt` / `lastReplyAt`。若 CLI 异常或超时退出但检测到 `lastReplyAt >= turnStartAt`，**严禁**回落到备用 LLM 再回复一次（直接收尾记日志即可）。
- **错误分类、冷却回落与去重告警**：
  - 将错误分类为 `quota` (429/exhausted)、`auth` (401/403/oauth/token)、`network` (proxy/dial tcp/location)、`timeout`、`error`。
  - 触发真实全局故障（非活跃超时）后置入短期冷却（如 `120s`），冷却期内平滑回落到备用 LLM 引擎；向管理员发送脱敏（先过滤 Key/Token）且按故障类型时间窗去重（如 3 分钟同错只报 1 次）的告警私聊（标明当前账号邮箱与处置动作）。
- **分脑路由**：非拟人高实时对话类任务（记忆提炼、每日总结、情绪数值计算、异步巡检、纯脚本 Worker）留在原轻量模型执行，CLI 配额只服务核心聊天入口。

### 4. 三段式平滑轮换与「摘要 + 长期记忆提炼」闭环
不要裸清空 `conversationId`（会导致对话失忆且长期记忆库停更），应在轮换触发时执行统一回调 `onRotate({ key, oldCid, oldTurns, contextTokens, reason })`：
1. **三段式触发条件**：
   - 清晨睡眠/静默日清（到达日清小时数 + 当天未清 + 处于休眠或空闲 >=30min）；
   - 闲置软上限（**私聊与群聊分离**：如群聊 70 轮且静默 8min，私聊放宽至 100 轮且静默 45min 以保护热缓存连续性）；
   - 硬上限兜底（真实 `lastContextTokens >= 120k` 或满 `120` 轮）。
2. **无缝衔接与记忆闭环**：
   - **交接摘要**：清零 `conversationId` 前从会话运行态提取活跃话题、群友印象与最近 N 轮真实原文拼成结构化交接摘要，在新会话 Turn 1 开头注入；
   - **异步长期记忆提炼**：编写专门的 `transcript.jsonl` 解析器（从 `USER_INPUT` 消息快照及 `PLANNER_RESPONSE` 中状态为成功且非抢跑拦截的发送工具调用与 `GENERIC` `newMessages` 中提取纯净对话行，**严格剥除注入提示词防止自激回声**），交给后台 Worker 提炼入长期记忆库。

### 5. 续轮提示词瘦身与单会话记忆冷却
在复用同一 CLI `conversationId` 的 Turn 2+（`isContinuation = true`）：
- **静默精简**：跳过首轮已注入过的静态长人设、核心记忆槽、长期规则块；对重型能力说明书（如上千字生图规范）在首次注入后置标记 `drawGuideSent=true`，同会话后续仅保留 1~2 行精简提示；减少常用表情示例数量。
- **同会话记忆冷却去重（`skipBareTexts`）**：维护当前活跃 `conversationId` 近 N 轮（如 3 轮）已注入过的记忆正文集合；同一热会话内跳过近几轮刚注入过的相同记忆条（轮换/新开会话自动重置可召回），同时降低 input token 与复读概率。

- **私聊免长时间死等与三层防丢兜底（2026-11-22 实测补丁）**：
  - **禁止在 CLI 进程内对私聊强加 120s 沉睡前观察**：在 headless 单轮子进程架构下，AI 在 `qq_wait_for_messages` 挂起会长期占用会话锁，导致第二句消息干等甚至撞车；私聊应由外层桥接用 `3~4s` 合并窗口处理连发，AI 回复后直接 `qq_mark_read` 退出（群聊可缩至 `45s`），并引导“对留白/接梗类消息直接接茬，勿干等”。
  - **异步收尾补发防 `promptRunning` 自锁**：CLI 回合结束 `finishCliTurnV2()` 内重放积压唤醒 `replayPendingWakeReasonsV2(key)` 时，必须通过 `setTimeout(..., 0)` 延后到 `processPromptQueue()` 的 `finally { entry.running = false }` 之后执行，否则会被自身残留的 `promptRunning` 原地驳回导致未读永久滞留。
  - **`throughSeq` 严格兜底与重启未读补醒**：`requestedReadThroughSeqV2` 在 Agent 漏传 `throughSeq` 时最多只标至已展示水位 `readThroughSeqV2(st)`，严禁清空未展示新消息；同时在网关 `open` 建立连接后扫描白名单私聊的近期未读（如 10 分钟内）自动补排唤醒，避免在收尾重启瞬间遗漏最后一条消息。
- **跨本地 Windows 用户隔离与代理/TUN 实操规范（2026-11-22 补全）**：
  - 若使用独立本地 Windows 用户运行桥接计划任务，须注意：① 以 UTF-8 显式读 `config.json`（避开 PS 5.1 GBK 吃引号）；② `PasswordNeverExpires=True` + `SeBatchLogonRight`（`LsaAddAccountRights`）；③ 通过 `CreateProcessWithLogonW(..., LOGON_WITH_PROFILE, CREATE_NEW_CONSOLE)` + `-EncodedCommand` 避开 `System32` 并注入隔离用户 `HKCU` 系统代理完成 OAuth（不切桌面不断远程）；④ 计划任务动作变量避开脚本参数 `$Action` 重名（否则触 `ValidateSet` 异常），并给桌面普通用户授予 SDDL `(A;;FA;;;$ownerSid)` 启停权；⑤ **若开启代理 TUN / Fake-IP（`198.18.x.x`）仅限隔离浏览器 OAuth 登录那一刻临时开启，完成后务必立刻关掉 TUN**，否则 `safe-fetch` SSRF 防护会拦截解析到 `198.18.x.x` 的 QQ 图床拉图请求。
  - **跨账户扩展/挂载新模块规范（2026-11-22 补全）**：
  - 隔离子账户下跑桥接时，**读取不到主桌面用户的 `User PATH` 与 `C:\Users\<主用户>\AppData\` 私有路径**（如 WinGet 装的 `ffmpeg`、`AppData\Roaming` 下的状态文件均会 `ENOENT`/`EPERM`）。若接入或新增 TTS/ASR/唱歌/生图/桌宠等外部模块：① 运行时、权重与共享二进制应放在非个人盘公共目录并确认 `Users` / 隔离账户具有 `RX`/`M` 权限，避免配置指向宿主私有 `%USERPROFILE%`；② 对 `ffmpeg`/`ffprobe` 等通用工具，在 `bridge` 启动读完配置后通过 `ensureFfmpegInEnv()` 将配置路径所在目录注入当前进程 `PATH`，让内部裸调及桥接拉起的子进程统一继承（隔离向导 `[2/5]` 亦应自动探测并为宿主侧 `ffmpeg` 授 `RX` 权）；③ 由桥接按需冷启动的本地 GPU 服务（如 `9880` 语音合成），首次推理常含 CUDA Graph 等一次性编译，须确保单次 HTTP 超时与 MCP 工具 `timeoutMs` 大于「冷启动 + 首轮推理」之和；④ 非管理员身份在主桌面运行的看护/客户端对隔离子账户拉起的子进程只可探测端口、通常无权 `Stop-Process`，此类进程应由桥接内部生命周期/空闲释放自管。
- **必装实施：免密查额度、`/额度` 私聊指令与低水位预警（无论是否装配套客户端，均须落地）**：
  - **累计用量按 `cid` 单调差分**：`agy --output-format stream-json` 返回的 `result.usage` 为同一 `conversationId` 生命周期的**累计总量**，汇总 `5h / 今日 / 本月` 用量账本时必须按时间顺序跟踪同 `cid` 上一轮累计值做增量差分，严禁逐行直接相加导致虚高；
  - **直接参考/移植标准查额度模块**：可参考同仓库 `../pure-agy/bridge/` 下的 `src/antigravity-quota.js` 与 `scripts/agy-quota-probe.ps1`（用 Windows `CreatePseudoConsole` + `STARTUPINFOEX` 设 `STARTF_USESTDHANDLES` 配 NULL 句柄隔离管道，通过 `-File` 执行避免超过 32KB `CreateProcess` 命令行上限），挂到目标桥接的 `GET /api/antigravity-cli/quota`（支持 `?refresh=1`，45 秒缓存 + 单飞去重）；
  - **主人 QQ 私聊直查 `/额度` & 低水位预警**：仅限主人私聊放行 `/quota`、`/额度`、`/余额`（可附带 `刷新` 强制重查）直接回复纯文本额度摘要并同步写进 `/help`；在 CLI 正常聊天回合完成后挂接异步低水位检查（持久化 2 小时扫描间隔与 4 小时同分组冷却），当主用模型组或 Gemini 组剩余额度 `<= 10%` 时私聊提前提醒管理员。
- **SnowLuma、QQ 版本检测与防损坏安全规范（2026-11-22 踩坑补全）**：
  - **SnowLuma WebUI 密码禁止瞎猜**：WebUI（默认 `127.0.0.1:5099`，端口看 `<SnowLuma>/config/runtime.json`）的 `config/webui.json` 只存加盐哈希 `passwordHash`，`onebot_*.json` 的 `accessToken` **不是** WebUI 密码；且 `mustChangePassword === true` 时每次重启都会重新随机生成新密码并作废旧密码。只能查当前在跑这一轮进程的 stdout/最后一段日志，或停掉后备份删除 `config/webui.json` 重生新密码；
  - **禁止在 `等待登录` 时死循环重拉 SnowLuma**：QQ 刚开处于静默期时 `SnowLuma` 已运行在 `5099` 并注入成功，但 `3001` 端口要等 QQ 发包/登录才亮；切勿仅凭 `3001` 未监听反复多开 `index.mjs`（引导用户在小号 QQ 发句消息即可激活 `3001`）；
  - **主动校验 QQNT 版本与目录完整性 + 严禁损坏 QQ 文件**：部署时核查 `<QQ安装目录>\versions\config.json`（`curVersion`、`readyVersion`、`onErrorVersions` 与对应目录存在性），若 `curVersion >= 9.9.37` 且收发异常应**主动报错**建议先彻底退出 QQ 后降级 **`QQNT 9.9.36-53644`**；封锁更新前必须彻底退出 QQ 并备份 `config.json`，**严禁设只读、严禁修改/删除在用版本文件或改权限锁死目录**（会导致 QQ 自检报损坏），正确做法是清空 `readyVersion`/`readyInstaller`、将高版本加入 `onErrorVersions` 并移走已下载的高版本目录/zip；
  - **单账号 `userinfo: EOF` / `Model unavailable` / 工具健康度排障提示**：`Get ".../userinfo": EOF` 多为代理断流、TUN 干扰或凭据需重刷（切勿误判多号互踢，检查端口代理/关 TUN/必要时 `cmdkey /delete:gemini:antigravity` 挂代理重登）；控制台出现「工具健康度可疑」优先查 `/api/ops/tool-health` 定位具体失败工具，勿盲目重装。

---

## Phase 3.5 · 强烈推荐：为已有部署适配安装或升级配套桌面客户端

> **严禁盲目覆盖目录**：老版本用户的磁盘盘符、端口清单（是否启用语音 `9880`/唱歌 `9881`/生图 `9883`/网易云 `3500`/Ollama `11434`/鱼缸 `5200`/游戏机 `8889`）以及是否已装旧客户端各不相同；Agent 须先审计目标仓库现状，再以同仓库内的 `../pure-agy/client/` 为参考模板做本地化适配：

1. **先盘点现有项目与端口**：
   - 若目标项目**已有 `client/`**（如旧版 `server.mjs` + `ui.html` + 已编译 `.exe`）：保留其现有的全部自定义服务清单、启动脚本与页签，原地备份（`*.bak-YYYYMMDD`）后增量并入以下能力（参考 `pure-agy/client/`）：
     - `server.mjs`：`fetchBridgeJson()` + `GET /client/api/antigravity-cli/quota` + 接入 `diagnostics.mjs` 的 `/client/api/diagnostics/health-check` 与 `/client/api/diagnostics/bundle`，**并同步并入 OneBot 网关防重复拉起守护（检查 WebUI 端口 `5099` 与进程存在性，处于待 QQ 激活态时跳过 `watchdogTick` 重拉，防止无限卡循环）**；
     - `ui.html`：主进程卡片「**查额度**」可视化弹窗（含顶部「刷新额度 | 关闭」与 `/额度` 私聊提示）、「账户隔离 / 隔离管理」向导、左侧「运行概览」底部「**环境体检**」（含 QQ 版本与完整性检测、服务看护检测）「**复制诊断**」按钮，以及顶栏保留 `↻` 内部刷新语义 + 右侧 `强刷客户端 Ctrl+F5` 快捷提示（`@media (max-width: 960px)` 改为流式 `.tabs` 防窄窗碰撞）。
   - 若目标项目**尚未部署客户端**：向用户确认安装轻量桌面控制端；确认后从 `../pure-agy/client/` 复制全套零依赖源码（含 `server.mjs`、`ui.html`、`diagnostics.mjs`、`settings.json`、`bot-isolation-worker.ps1`、`open-client.vbs`、`start-hidden.vbs`、`start-client.bat`、`client.ps1`、`icon.ico`、`icon.png`）与配套 `bridge/src/antigravity-quota.js`、`bridge/scripts/agy-quota-probe.ps1`，**逐项按目标电脑真实目录与已安装服务改写 `getServicesList()` / `SERVICES`（没装的服务绝不硬写进列表）**；如目标库内已有独立 `docs/` 目录且需「文档」页签检查同步，一并对齐 `DOCS_ROOT` 与 `DOC_CHECK_MAP`。
2. **「服务看护」默认开启与 Windows 开机自启看护（必核查！）**：
   - 无论新建还是升级旧版客户端，**必须核查 `<client>/settings.json` 包含 `"autoStart": true`**（防止旧配置留存 `false` 导致「运行概览 → 服务看护」开关默认关闭）；
   - 询问用户是否需要**开机自启看护**：若需要，帮用户在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` 创建快捷方式指向 `wscript.exe //B //NoLogo "<client>\start-hidden.vbs"`，让重启电脑后自动静默拉起 `3199` 看护及核心服务。
3. **重启与桌面快捷方式规范**：
   - 切勿仅在受限终端/作业对象内直接 `node server.mjs`，应通过 `wscript.exe //B //NoLogo client\open-client.vbs` 或 WMI（`Win32_Process.Create`）脱离启动 `127.0.0.1:3199` 并拉起 Edge `--app` 独立应用窗口；可按需为其创建桌面带图标快捷方式（`target=wscript.exe //B //NoLogo ...`）。

---

## Phase 3.6 · 可选扩展：标准 MCP 多媒体能力挂载

> 开源精简模板默认保持零爬虫/零重依赖，已移除 Google Flow 网页爬虫指引。若用户在自己私有环境中需要扩展画图、语音等功能，只需通过标准 `mcp_config.json` 挂载对应的生图 / TTS MCP 服务即可（开源模板默认留空扩展口，不绑死特定第三方网站）。

---

## Phase 4 · 验收测试清单（交付前必须逐项实测）

Agent 在目标仓库完成改造并重启相关服务后，须全部通过以下实测才算完成交付：

1. **沙箱越权压测（Fail-Closed）**：在受限工作区模拟或观察钩子审计，确认 `run_command`、读取工作区外磁盘文件、未授权 MCP 调用全部被拦截并返回 `deny`。
2. **账号与代理验证**：确认后台可准确读取当前活跃账号邮箱（为小号而非主号），断网/限流模拟可触发 `cooldownUntil` 并正确回落备用模型且推送脱敏私聊告警。
3. **双窗并发隔离验证**：让群聊触发长耗时等待工具（如 30s~120s），期间同时向私聊发消息，验证私聊在数秒内独立响应、不被群聊队列阻塞，且双方上下文无串线。
4. **防双发护栏验证**：验证本轮 CLI 已成功发出回复但收尾异常/超时的场景下，不会触发备用通道重复发消息。
5. **指标口径核对**：检查用量接口返回 `cacheHitRate <= 100%` 且同 `cid` 按单调增量统计不虚高；真实活跃聊天 `lastContextTokens` 读取自 `transcript.jsonl` 末步真实窗口而非整轮累加和。
6. **轮换与提炼验证**：触发一次手动/条件轮换，确认 ① 下轮新会话开头带有交接摘要；② `transcript.jsonl` 解析器能无噪音抽取出干净的 user/assistant 对话数组；③ 回归测试与语法检查全部绿灯。
7. **配额、客户端看护与 QQ 版本闭环验证（必测）**：实测 `GET /api/antigravity-cli/quota`（及 `?refresh=1`）免密返回真实限额与 AI Credits，并实测主人私聊 `/额度` 回复正常；检查 `GET /client/api/state` 确认 `autostart.enabled === true`（服务看护默认开）、`SnowLuma` 等待激活时不重复拉起卡循环；实测 `GET /client/api/diagnostics/health-check`（含 QQNT 版本与完整性、CLI 防呆与全局插件负荷检查）通过、`GET /client/api/diagnostics/bundle` 正确打码敏感令牌/密钥/本机用户路径。
8. **CLI 底层一致性与性能防呆自检（禁踩 4 条误优化红线）**：
   - 若直接复用或移植 `pure-agy/bridge/scripts/agy-cli-selfcheck.mjs`（支持 `--bench` 测裸冷启延迟），须通过档位、防抖、插件负荷与耗时基线自检；
   - **禁止 4 类常见 Agent 误判调参**：① 误以为 `--conversation` 每次通过代理上传全部历史而把 `hardRotateInputTokens` 砍到 5~6 万（服务端走缓存，砍太低只会频繁失忆并加重首轮冷重构）；② 把 `batchWindowMs` 压到 `1200ms` 以下（会将连发两句拆成两轮冷启反而慢一倍）；③ 未拦截 `add_custom_face` 前的 VLM Fail-Closed 却在落库分支手写假 Fallback 备注（会把截屏杂图继续偷进 QQ 收藏夹）；④ 忽略宿主桌面端 `.gemini/config/plugins` 在未账号隔离时被每轮 `agy.exe` 重复加载的问题。

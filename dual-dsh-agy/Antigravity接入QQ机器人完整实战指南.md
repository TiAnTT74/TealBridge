# 如何将官方 Antigravity CLI（`agy`）接入 QQ 机器人：完整架构与避坑实战手册

> ⚠️ **使用前必读（重要声明）**  
> 1. **必须先结合自身项目分析改造**：本套接入方案是挂载在我自己**深度魔改过的个人 QQ 机器人项目**上打磨并跑通的，每个人的协议网关、会话状态机、MCP 工具定义和记忆库结构都不一样。**请勿直接生搬硬套里面的目录路径、配置字段或代码片段！** 请务必先把这份文档连同你自己的项目仓库一起**交给你的 Agent 做一次完整项目分析**，结合自身架构适配后再使用。  
> 2. **务必优先使用小号 / 副号**：虽然本方案尽量采用官方 CLI 途径，但高频无头挂机与网络代理环境依然无法保证 100% 零封号或零风控风险，**切勿拿重要主力大号或绑定关键资产的 Google 账号直接测试/长期挂机，请务必优先使用小号（见下文第三节隔离切号方法）**。

> 面向群友与开发者的一站式工程实践总结。  
> 本文档说明如何把官方 **Antigravity CLI（`agy.exe`）无头模式** 安全、低延迟、低消耗地接入 QQ 机器人（OneBot / NapCat / SnowLuma 等协议端 + Bridge 桥接架构），涵盖**整体框架、代理与 OAuth 登录、独立账号额度切换、并发与安全隔离、记忆/轮换衔接，以及实际踩坑汇总**。

---

## 一、整体框架：为什么选官方 CLI 路线，而不是逆向中转？

很多人第一步会想到用第三方的 API 逆向面板把 Antigravity 转成 OpenAI 接口塞给机器人，但长期挂机跑 QQ 机器人时会遇到三个硬伤：
1. **号与协议风险高**：逆向协议易随上游更新失效，且缺乏官方客户端上下文管理。
2. **丢掉原生 Prompt Cache 与完整 Tool Use**：聊天机器人每轮要带几万 token 的群规、人设、近期聊天和记忆，没有官方原生的原生上下文缓存（实测日常缓存命中率可稳定在 **80%~85%** 左右），额度几下就见底。
3. **缺少本地 MCP 生态与安全 Hook 控制**：无法像原生 Agent 一样直接调用封装好的防越权 QQ 工具。

### 推荐架构：Bridge（事件网关） + 无头 `agy.exe` + 独立沙箱工作区

```text
QQ 群 / 私聊消息
   │
   ▼
[QQ 协议端：NapCat / OneBot / SnowLuma]
   │  (收消息 / 去重 / 冷却 / 管理员权限判定)
   ▼
[Bridge 桥接服务 (Node.js)]
   ├─ 分脑路由：只把「私聊 / 群聊」交给 Antigravity CLI；记忆提炼/心智/游戏等仍走低成本 Worker
   ├─ 会话锁队列：按 private:<QQ号> / group:<群号> 各自维护独立队列 & 独立 conversationId（互不阻塞、绝不串线）
   ├─ 拼装上下文包：人设 + 近期聊天 + 未读消息 + 记忆召回 + 会话签名 Token
   │
   │  通过 stdin 注入 stream-json（绕开 Windows 32KB 命令行长度限制）
   │  局部注入 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，加上 --sandbox 与临时 --settings
   ▼
[官方 Antigravity CLI (agy.exe) · 独立工作区 D:\Bot\agy-workspace]
   ├─ AGENTS.md：纯人格约束 + 高频 MCP 工具参数速查表（直接消除猜参数报错，首轮 1s 内直调发消息）
   ├─ .agents/plugins/<qq-mcp>/：仅挂载脱敏 QQ MCP 工具
   └─ .agents/hooks.json：PreToolUse 白名单门禁（除 QQ MCP 外，run_command/任意读盘全拒绝 + 审计日志）
   │
   ├─ 正常完成 ──▶ 调用 qq_send_message / qq_mark_read 发送消息并结算上下文水位、记录用量账本
   └─ 报错/429 ──▶ 防双发检查 ──▶ 进入短暂冷却 + 自动回落备用大模型通道 + 给管理员 QQ 发脱敏告警私聊
```

**为什么这套架构能稳跑？**  
因为桥接层只负责“收发调度、防泄漏白名单、上下文拼装与兜底容灾”，把真正的思考和调用 QQ MCP 工具的权力放给官方 `agy.exe`，同时又用工作区沙箱和 `PreToolUse` Hook 把它关在笼子里——**它能聊得像真人一样灵活，但碰不到你硬盘上的任何其它文件或终端命令。**

---

## 二、网络代理怎么做？（含最常见的 OAuth 登录卡死排查）

国内网络环境下直连 Google OAuth 与 Antigravity 服务端几乎必败，但**千万不要把代理配成全机或整个 Bridge 进程环境变量**，否则可能会把本机连接其它国产大模型、本地向量服务（Ollama）、本地语音引擎（TTS/ASR）的请求一并拖进代理引起异常。

### 1. 运行期：仅给 `agy.exe` 子进程局部注入代理

在 Bridge `spawn(agy.exe, ...)` 时，只为该子进程的 `env` 单独附加大小写全套代理环境变量（Go / gRPC / Node 混合网络栈对大小写与 `ALL_PROXY` 各有偏好，建议 6 个全配）：

```js
const env = { ...process.env };
if (proxyUrl) {
  // 例如 http://127.0.0.1:7890（注意与你的代理软件 HTTP 混合端口一致）
  env.HTTP_PROXY = proxyUrl;
  env.HTTPS_PROXY = proxyUrl;
  env.ALL_PROXY = proxyUrl;
  env.http_proxy = proxyUrl;
  env.https_proxy = proxyUrl;
  env.all_proxy = proxyUrl;
}
```

### 2. 登录期：终端 OAuth 换取 Token 时最常踩的坑

第一次或换号登录时，很多人会在浏览器里顺利完成 Google 授权并拿到 `4/0A...` 授权码，但粘贴回终端后报错：

```text
couldn't log in: token exchange failed: Post "https://oauth2.googleapis.com/token":
dial tcp 64.233.x.x:443: connectex: A connection attempt failed...
```

- **原因**：你的浏览器走了代理，但当前终端（PowerShell / CMD）里没有设置代理环境变量，`agy.exe` 拿授权码去向 `oauth2.googleapis.com` 换 Token 时在直连超时。
- **正确登录命令（PowerShell 示例，端口换成你自己的代理端口）**：

```powershell
$env:HTTP_PROXY="http://127.0.0.1:7890"
$env:HTTPS_PROXY="http://127.0.0.1:7890"
$env:ALL_PROXY="http://127.0.0.1:7890"
& "你的路径\agy.exe"
```

> **节点地区踩坑提醒**：如果遇到 `location is not supported` / `FAILED_PRECONDITION`，说明代理出口地区不支持 Antigravity，切到美、日、新、台等可用节点即可（尽量避开香港及高风控免费节点）。

---

## 三、如何单独使用另一个账号的额度（不跟主力 IDE 混用 / 防误烧额度）

很多群友电脑上自己平时也在用 Antigravity IDE 写代码，希望机器人**单独跑在一个副号的额度上**，甚至需要后台随时能看到“现在到底挂着哪个邮箱”。这里有三个核心真相要知道：

### 1. `agy.exe` 的凭据究竟存在哪？

在 Windows 上，新版 Antigravity CLI（v1.5+）默认把 OAuth 登录态存放在 **Windows 凭据管理器（Credential Manager）** 里，而不是用户目录的明文文件：
- **Windows 凭据 Target 名称**：`gemini:antigravity`
- 里面保存了 JSON 结构的 `token`、`auth_method`、`id_token`（含 `id_token_email`）。
- 只有部分旧版或特定平台才会落在 `~/.gemini/antigravity-cli/antigravity-oauth-token`。

### 2. 单独用另一个号的三套方案

| 方案 | 适用场景 | 具体做法与效果 |
| :--- | :--- | :--- |
| **方案 A：同一 Windows 用户临时切号（⚠️ 已知会联动覆盖）** | 桌面端固定不切主力号（或主桌面本就登**同一个**号） | 在终端用 `cmdkey /delete:gemini:antigravity` 清掉旧凭据后挂代理重登小号。**注意（2026-11 实测更新）**：新版 Antigravity 桌面端（`2.34.0+`）也会以 `consumer + writer_id` 同步改写 `gemini:antigravity`；一旦切到别的号 CLI 会跟着切过去。若两边一直登**同一个账号**一般不会互踢下线，但会**共用同一个 5 小时额度池**且切勿在桌面主动点撤销授权。 |
| **方案 B：Windows 本地多用户硬隔离（唯一彻底隔离方案）** | 桌面端要常切主力号，同时 Bot 24h 锁死小号 | 新建独立 Windows 本地账户专门登录 Bot 小号；Windows Credential Manager 按系统用户 SID 物理隔离，`gemini:antigravity` 绝不会互相覆盖。**实用补充**：① 本机 `127.0.0.1:<端口>` 代理整机互通，新用户那边**无需重装代理软件**（只要主力桌面开着代理即可，仅首次登小号时给终端临时挂一次环境变量）；② 若希望重启电脑或重启服务都不用再切过去桌面，把 Bridge 配置成用「保存新用户密码 + 不管是否登录都在后台运行」的 Windows 计划任务起停，你的主桌面照常用 QQ、桌宠、客户端和主力 IDE 即可。 |
| **双 QQ 防挂错提醒（主号 vs 小号）** | 电脑同时开自己大号 QQ 和 Bot 小号 QQ | 口诀：**主力号点桌面原生 QQ 图标，只有小号走 SnowLuma 启动/注入**（清理多余 `onebot_<大号>.json`）。接入后让 Agent 调 `/get_login_info` 回显当前挂载 QQ 号和昵称确认不是自己大号（`user_id !== ownerQQ`）。 |
| **方案 C：避坑说明——别混用 IDE 插件环境变量** | 常有人搜到 `AGY_ACCOUNT` 变量 | **注意**：`AGY_ACCOUNT` 是给 Antigravity 宿主环境的多账号插件体系用的，直接调用独立二进制 `agy.exe` 无头子进程切号时仍认 `gemini:antigravity` 凭据库，以方案 A/B 为准。 |

### 3. 建议加上“实时账号监控”，防止误切后白烧主力号

既然凭据在系统凭据管理器里，你的 Bridge 后台完全可以通过一小段 PowerShell 调 `advapi32.dll` 的 `CredRead("gemini:antigravity")`（带 30 秒缓存异步刷新），解出当前 `id_token_email` 展示在控制台卡片上：
- 一眼确认当前活跃邮箱是不是你想喂给机器人的那个号；
- 收到 `429` 或账号失效报错时，也能连同当前账号邮箱一起发 QQ 私聊通知你。
- ⚠️ **Windows PowerShell 7 & 防闪黑框避坑**：
  - 部署与日常维护推荐先安装完整版 **PowerShell 7**（`winget install --id Microsoft.PowerShell -e`）并默认优先使用 `pwsh`（UTF-8 中文编码更稳，也能覆盖系统默认假别名）；
  - 但代码里由 Node 每 30 秒静默跑脚本读凭据（或 VBS 定时巡检）时，**千万不要盲目写裸命令 `pwsh` / `pwsh.exe`**。若某台电脑没装完整 PowerShell 7，裸调 `pwsh.exe` 会命中 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` 商店应用执行别名，导致哪怕加了 `windowsHide: true` 也每隔几十秒闪一下命令框；代码中请先探测真实 `Program Files\PowerShell\7\pwsh.exe`，找不到时回落系统完整路径 **`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`**（加 `-NoProfile` 并保持 PS 5.1 语法兼容）。

---

## 四、把通用 Coding Agent 改造成“安全、不卡、省流” QQ 引擎的关键设计

直接 `exec("agy -p ...")` 上线会立刻崩掉，生产可用必须做好以下 **5 件事**：

### 1. 用 `stream-json` 走 `stdin` 传参，绕过 32KB 命令行长度限制

Windows `CreateProcess` 的命令行参数上限约 32KB。群聊稍微积攒几十条上下文 + 人设 + 记忆，拼在 `-p "..."` 后就会直接报命令行过长失败。

**正确启动参数**：
```text
agy.exe --input-format stream-json --output-format stream-json \
  --model gemini-4-hydrogen-low --effort low \
  --sandbox --settings <临时权限json路径> [--conversation <已有的conversationId>]
```
启动后向 `child.stdin` 写入一行 NDJSON 并调用 `stdin.end()`：
```json
{"event":"user","message":{"role":"user","content":"<你的完整提示词与上下文>"}}
```
随后持续按行解析 `child.stdout`，收集 `event === "init"`（拿到新 `conversation_id` 持久化保存）与 `event === "result"`（拿到状态与 `usage`）。

### 2. 独立工作区 + 三道沙箱门禁（绝对防越权 / 防 Prompt 注入）

**红线：永远不要把你的业务源码目录或包含私有文件的目录当成机器人 CLI 的工作区！**

请单独建一个干净目录作为 `agy.exe` 的 `cwd`（例如 `D:\Bot\agy-workspace\`），并在里面铺设三道锁：

1. **第一道锁：官方 `--sandbox` + 会话级 `--settings`**
   - 临时 `--settings` 文件内容只写最小工具权限：
     ```json
     { "permissions": { "allow": ["mcp(*)", "search_web(*)"] } }
     ```
   - 作用：避免无头进程在调用 MCP 工具及内置只读搜索 `search_web` 时弹交互确认卡死，同时**禁止全局配置里的其它任意批准策略带进来**。
2. **第二道锁：工作区局部挂载 QQ MCP（`.agents/plugins/<插件名>/mcp_config.json`）**
   - 只把脱敏过的 QQ MCP 挂载到这个专用工作区，**不挂载终端工具、记忆库写工具、游戏工具、文件系统工具**。
3. **第三道锁：`.agents/hooks.json` + Fail-Closed 白名单钩子脚本**
   - 配置 `PreToolUse` 事件拦截所有工具调用：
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
   - 脚本原则采用 **Fail-Closed（默认全拒绝，仅精确放行）**：
     - 放行 `call_mcp_tool` 且 `serverName` 为 QQ MCP、`toolName` 以 `qq_` 开头；
     - 仅放行内置只读 Google 搜索 `search_web`（不放行 `read_url_content`），以及 `read_file`/`view_file` 读取该 QQ MCP 自己的 `.json` / `.md` schema 描述文件；
     - 其它一切 `run_command`、读硬盘任意路径、其它 MCP Server **全部返回 `{"decision":"deny", ...}`**，并写入本地审计日志 `logs/hook-audit.jsonl`。

### 3. 避开“全局 Rules 污染”，顺便把首轮响应压到 1 秒

- **别让个人编程规则污染机器人**：如果你电脑用户目录下装着写代码用的全局 Rules / 个人记忆 Skill，一定要把它们迁移到你具体写代码的工作区目录下（`.agents/`），留给机器人工作区一个完全纯净的 `AGENTS.md`（只写“你是谁、说话风格、怎么用 QQ 工具、不该泄露什么”），否则机器人聊着聊着就会突然冒出工程师术语或调用你个人路径。
- **高频工具参数速查（超级实用，直接提速 6~7 秒）**：
  - `agy.exe` 对工具较多的 MCP 会启用懒加载（只给工具名不给详细 JSON Schema）。
  - 如果不在工作区 `AGENTS.md` 里提前教它参数格式，模型要么直接盲猜参数导致 `-32602 Invalid arguments` 重试一轮，要么先花一轮去 `read_file` 看 schema json 再发 QQ 消息。
  - **实战优化**：把你最高频的核心工具（比如发消息、等消息、标已读、设唤醒）以及关键能力工具（看聊天图片、查长期记忆、发语音、画图、联网搜索）的**精确参数示例 + 默认推荐工具**直接写进机器人工作区 `AGENTS.md`。实测改造后，模型接到用户输入 **1 秒内就直接精准发起发消息调用，零参数报错、零读文件延时**！
  - **续轮减重**：在同一个长会话的续轮（Turn 2+）中，不必把长篇的生图指南、全量表情列表和前几轮刚刚注入过的同一批长期记忆反复塞进新消息（可做单会话 3 轮记忆冷却去重与重文档单次标记），能大幅省流并防止模型复读旧事。

### 4. 按会话独立并发队列（彻底解决群聊拖死私聊）

- **千万别写全局串行锁（全局并发 = 1）**！
  - 在仿真类 QQ 机器人中，群聊经常会在发言后调用 `qq_wait_for_messages` 或 `qq_mark_read` 进入长达 30~120 秒的“沉睡前安静观察窗”。
  - 如果是全局单队列，群里在等那 2 分钟时，管理员发来的私聊会被死死堵在队列后面 2 分钟才开始响应。
- **正确做法**：
  - 使用 `Map<sessionKey, Promise>` 按会话 `key` 各自串行排队（例如 `private:123456` 一条链、`group:654321` 一条链）；
  - 同一个群内部消息不乱序，**私聊与不同群之间完全并行、互不卡顿**，且每个 `key` 绑定各自独立的 `conversationId`，彻底物理隔离私聊与群聊记忆上下文。

---

## 五、你可能没想到的 7 个高价值细节与踩坑总结

### 1. 千万做好“防双发护栏”：CLI 已回复但中途超时怎么办？
假设 CLI 在第 5 秒成功调用了 `qq_send_message` 把话发出去了，但在随后的 `qq_mark_read` 观察窗等待时因为网络波动或超长聊天超时失败退出。  
**如果不做判断就直接回落 DSH / 备用接口重试，群里就会出现“机器人用同一个意思说两遍、精神分裂”！**  
- **解法**：Bridge 内部维护每个会话的 `lastReplyActionAt`。开启 CLI 前记录起始时间戳 `turnStartAt`，CLI 哪怕报错返回，只要检查到 `lastReplyActionAt >= turnStartAt`，说明这轮其实已经把话说出口了——此时只报警不回落重发！

### 2. Token 与缓存命中率的统计大坑（别被假数字误导轮换！）
这是实机跑通后非常容易忽略的坑：
- **坑 A（缓存命中率算出 >100%）**：`agy.exe` 在 `stream-json` 最终 `result.usage` 返回的 `input_tokens` **并不包含 `cache_read_tokens`**，它只是“未命中缓存的新增输入”。如果你按 `cacheReadTokens / inputTokens` 计算，面板上会出现 `519%` 这种离谱数字；**正确分母是 `inputTokens + cacheReadTokens`**（实测正常聊天可达 `80%~85%`）。
- **坑 B（把多步累加 Token 当成上下文大小，触发误轮换）**：当一轮对话里用户连发好几句、Bot 连续调了好几次发送/拉取工具，最终 `result.usage.input_tokens` 是这一整轮里 **几十次 LLM 子调用未命中输入的累加之和**（比如真实上下文只有 `3.7 万`，累加值却显示 `10.3 万`）。如果你拿它对比 `12 万` 自动轮换阈值，Bot 刚聊两轮热闹天就会被系统强行清空会话重建，导致热缓存作废、失忆、首字重新变慢！
- **解法**：单轮结束后，去 `agy` 自动落盘的会话转录文件 `transcript.jsonl` 末尾读取最后一条 `PLANNER_RESPONSE` 记录，用 `input_tokens + cache_read_tokens` 才等于**此时此刻模型脑子里的真实上下文窗口大小**。

### 3. 三段式平滑会话轮换（兼顾连贯感、不失忆与长期记忆沉淀）
死等 context 撑爆才轮换体验很差，但“裸清空 `conversationId`”会直接失忆、断掉长期记忆。建议做好三件事：
1. **私聊与群聊区分节奏**：比如群聊高并发水群可设为 70 轮 + 安静 8 分钟平滑轮换；私聊追求连续陪伴与 84%+ 热缓存，应放宽软轮换（例如 100 轮 + 安静 45 分钟，或主要靠清晨 6 点睡眠日清 + `120k` 真实上下文硬兜底）。
2. **轮换前必须生成交接摘要**：清空 `conversationId` 前先把当前活跃话题、群友印象和最后几轮原话拼成本地摘要，在新会话 Turn 1 开头无缝注入。
3. **轮换后触发 `transcript.jsonl` 记忆提炼**：很多项目只盯着原来的后端归档目录提炼长期记忆，切到 `agy.exe` 后旧目录不再写入，记忆库就悄悄停更了。一定要在 CLI 轮换时回调记忆提炼管道，直接解析 `transcript.jsonl` 写入长期记忆库（里面自带精确的 `USER_INPUT` 与已成功的工具发信 JSON，提取质量反而更高）。

### 3.5 热闹聊天别用固定 300s 进程超时直接一刀切死！
在仿真机器人里，一次 `agy.exe` 调用可能在群聊里连续接话好几分钟，最后再进入 `120 秒` 沉睡前安静观察窗——热闹时单次过程突破 `300 秒` 非常正常。  
- **反面踩坑**：如果只在启动时挂一个 300 秒死定时器，进程往往会在聊天刚推进完毕准备收尾的那一秒被硬杀，还连带触发“进入 120s 冷却回落”和误报“账号超时异常”。
- **正确做法**：拆成 **「无进度卡死守卫（如 240s 既无 stdout 流也无 hook/工具审计活动才杀）」 + 「较宽松的单轮总时长封顶（如 900s / 15 分钟）」**；如果活跃会话在已经成功回复推进后触及总时长上限，也不应把它惩罚进全局账号冷却期。

### 4. 模型怎么选？耗额度和体感差多少？
实测可以通过 `agy.exe models` 拉取可用模型清单，常见适合接入聊天的档位有：
- **日常主力推荐：`gemini-4-hydrogen-low`（`--effort low`）**
  - 响应快、配合热缓存（80%+ 命中）额度消耗温和，日常高频水群完全够用（旧版 `gemini-3.8-flash-*` 已下线，请勿再配置）。
- **高推理备选：`gemini-4-hydrogen-medium` / `high`、`gemini-4-carbon-low`、`gemini-4-neon-low`、`claude-sonnet-5-5-low`**
  - 逻辑与文风上限更高，但**单轮消耗额度和平均响应耗时通常会比 Flash 高数倍以上**；更适合做成控制台里的下拉热切开关——平时挂 Flash 省流，需要深聊或做复杂任务时免重启一键切过去。

> **小提示（分辨“真慢”还是“假慢”）**：如果统计面板看到“某轮总耗时 200 秒”，别先怪模型！先看是不是包含 Bot 在工具内静默等待群友回复的那 `120 秒` 观察窗口；模型真正的首字决策速度要看“收到输入 → 发出首条工具调用”的间隔（调优后通常在 **1~5 秒**）。

### 5. 异常自动冷却回落 + 实时私聊报警（防无人值守装死）
QQ 机器人最怕夜里或上班时账号限流/断代理后直接“失联”。建议配套做三件事：
1. **分类识别报错**：用正则将错误归类为 `quota(429/额度耗尽)`、`auth(OAuth失效/未登录)`、`network(代理端口未通/地区受限)`、`timeout(超时)`。
2. **冷却 + 回落备用通道**：触发错误立刻进入例如 `120 秒` 冷却期，冷却期间新消息直接顺滑落回你备用的低成本 API/本地网关继续陪聊，冷却到期自动探测恢复。
3. **带去重的实时私聊告警**：同一类异常在比如 `3 分钟` 内只给管理员发一次 QQ 私聊提醒（内容标明异常类型、当前登录账号邮箱、触发会话与回落状态，且**务必先走敏感词/Token 脱敏过滤**再发出！）。

### 6. 别忘了“分脑路由”：好钢用在刀刃上
如果你除了陪聊，还有记忆提炼（总结历史对话）、情绪状态机更新、挂机小游戏、图库自动打标等后台任务：**不要全喂给 Antigravity CLI！**  
只有最看重拟人感与多工具协调的 **实时聊天入口（私聊/群聊）** 值得上 `agy.exe`，其它低频后台 Worker 继续走各自独立的小上下文会话，才能把 CLI 账号额度榨出最高性价比。

### 7. 控制台状态整合、可视化查额度与客户端“跨桌面隐身坑”（Windows 特有！）
- **双维状态卡片**：在控制台同时显示「当前谁在接管聊天（CLI 接管中 / 冷却回落备用 / 已关闭）」和「实时登录账号邮箱」，避免改了开关却不知道消息进了哪条线。
- **免密只读官方 `/usage` & `/credits` 可视化查额度（V0.3 新增）**：官方 `agy.exe` 目前没有 `--json` 查额参数，可在后台桥接进程自身账户上下文里用 Windows `CreatePseudoConsole`（`STARTUPINFOEX` 配 `STARTF_USESTDHANDLES` + NULL 句柄隔离父进程管道，脚本走 `-File` 避开 32KB 限制）隐身打开 `/usage` 与 `/credits` 抓出百分比、重置倒计时和 AI Credits；配合主人私聊指令 `/额度` 及低水位（`<= 10%`）持久化冷却提醒，不用弹黑框、不用输密码、也不消耗对话 Token。
- **配套桌面客户端适配建议**：如果你是已有旧版桥接部署的老用户，也想补上「一键账户隔离向导 / 可视化查额度 / 含 QQ 版本检视的环境体检 / 一键复制脱敏诊断」，可以把隔壁 `pure-agy/client/` 当成标准模板，让你的 Agent 先盘点本机已有目录和实际端口，再增量融合或按本机服务清单改好 `SERVICES` 装入你的仓库，同时确认 `client\settings.json` 里 `"autoStart": true`（服务看护默认开启）且可按需把 `start-hidden.vbs` 放进开机自启（切记：客户端右上角 `↻` 仅刷新内部状态，更新外壳页面请按 **`Ctrl+F5`**）。
- **如果通过桌面客户端管理服务重启（Windows 隐形坑）**：如果控制客户端是在特殊受限终端或隐式环境里拉起的 `server.mjs`，再由它去点“启动模拟器/有界面程序”，子进程可能继承到不可见桌面导致任务栏没图标。桌面端服务重启建议通过 `WMI (Win32_Process.Create)` + `.vbs` 脱离发起，让进程正常落在当前交互桌面下。

---

## 六、常见报错 1 分钟速查表

| 现象 / 报错信息 | 90% 的真实原因 | 排查与解决 |
| :--- | :--- | :--- |
| `token exchange failed: dial tcp 64.233.x.x:443` | 终端本身未挂代理环境变量 | 先在当前终端 `export` / `$env:HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 再登录 |
| 单账号报 `Get ".../userinfo": EOF` / 认证失败 | 代理断流、TUN 干扰 TLS 握手或旧 OAuth 凭据需刷新（非多号互踢） | 核对代理端口连通并关掉常驻 TUN；必要时 `cmdkey /delete:gemini:antigravity` 挂代理重登并在黑窗发一句 `hi` 后再关 |
| `location is not supported` / `Model unavailable` | 代理节点地区受限、节点风控或模型上游瞬时不可用 | 切换美/日/新/台等支持节点，或暂在控制台切其他备用模型档位 |
| 切了账号，后台或工具仍用旧账号额度 | Windows 凭据管理器里旧的 `gemini:antigravity` 没删 | 执行 `cmdkey /delete:gemini:antigravity` 后重新挂代理登录新号 |
| SnowLuma WebUI 登录密码提示错误 | `config/webui.json` 存的是哈希，且 `mustChangePassword: true` 每次重启会重置 16 位随机密码；`onebot_*.json` 的 `accessToken` 不是 WebUI 密码 | **严禁瞎猜或抄旧日志**，只看当前正运行这一轮进程日志最后几行，或停掉 SnowLuma 后备份删除 `config/webui.json` 重启取新密码 |
| SnowLuma 显示「等待登录」且被反复重拉崩溃卡循环 | QQ 刚开处于静默期尚未发包，`3001` 暂不监听；客户端若仅探 `3001` 误判掉线会每 40 秒重开第二个实例撞死 `5099` 端口 | 让客户端同时探 WebUI 端口（默认 `5099`）与 `index.mjs` 进程避免重拉；在 QQ 点开任意聊天或发句消息即可激活 `3001` |
| QQ 表面在线但收不到消息，或改完防更新后报「文件损坏」 | 使用了 `>= 9.9.37` 的新 QQNT；或在 QQ 运行中修改文件 / 把 `versions\config.json` 设成只读 / 删改在用目录 | 用客户端「环境体检」主动核查 `versions\config.json`；**先彻底退出 QQ** 再降级到 **`QQNT 9.9.36-53644`**，备份 `config.json` 后安全清空 `readyVersion` 并把高版本加入 `onErrorVersions` |
| 首轮总报 `-32602` 参数错，或先读半天 `.json` 文件 | MCP 工具懒加载，模型不知道精确入参名 | 把高频 3~4 个核心工具的 JSON 参数示例直接写进工作区 `AGENTS.md`，并让 Hook 放行该插件的 schema `.json` |
| CLI 无头运行卡死不动、无 stdout 输出 | 工具确认弹窗阻塞，或未关闭 `stdin` | 传入 `--settings` 放行 `mcp(*)`（及只读 `search_web(*)`），并在写完 `stream-json` 行后立刻调用 `child.stdin.end()` |
| ConPTY 探测 `/usage` 时返回空白或报 `ENAMETOOLONG` | 未配 `STARTF_USESTDHANDLES`（被父管道劫持），或 `-EncodedCommand` 超 32KB 上限 | `STARTUPINFOEX` 设 `STARTF_USESTDHANDLES` 配 NULL 句柄绑定 ConPTY，PowerShell 改用 `-File <ps1>` 执行 |
| 群里一安静等观察窗，私聊跟着卡两分钟 | 误用了全局单并发锁 | 改为按 `key` 独立的 `Map` 队列，私聊与各群各自串行、跨窗口并发 |
| 缓存命中率显示 >100% / 用量虚高数倍 | 把多步/单会话 `usage` 累计值按行相加，或分母没算 `cacheRead` | 命中率分母用 `input + cacheRead`；按 `cid` 做前后单调差分；窗口水位从 `transcript.jsonl` 末步读取 |
| 客户端「运行概览 → 服务看护」默认关着，或重启不开 | 老配置 `settings.json` 写着 `autoStart: false` 或未加开机自启 | 核查 `client\settings.json` 为 `"autoStart": true`，并按需把 `start-hidden.vbs` 加入 Windows 启动目录 |
| 客户端点右上角 `↻` 后新版网页界面仍未出现 | 右上角 `↻` 仅刷新内部服务状态与内嵌页 | 在客户端窗口内直接按 **`Ctrl+F5`** 强刷整个客户端外壳 |
| 桌面每隔几十秒/几分钟闪一下黑框后消失 | 后台凭据巡检或 VBS 隐藏任务调用了裸名 `pwsh.exe`，未装 PS 7 时命中 `WindowsApps\pwsh.exe` 商店别名绕过 `windowsHide: true` 弹窗 | 装好完整版 PowerShell 7（`winget install --id Microsoft.PowerShell -e`），同时后台脚本只认真实路径或回落 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（加 `-NoProfile`，保留 PS 5.1 语法兼容） |

---

> 整理自实际可运行的多模态 QQ Bridge × Antigravity CLI 无头架构实战经验（所有配置项与密钥已作通用化与脱敏处理，可放心转发给同好群友参考）。

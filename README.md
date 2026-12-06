# TealBridge · 青桥（QQ AI 陪伴与多协议 Agent 桥接底座） `V1.0`

> 通用标准 **OneBot v11** + **多协议可插拔四通道**（OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS）  
> **Monorepo 核心统一维护** · **代码与用户数据物理分离** · **Fail-Closed 安全沙箱** · **大群高频 `@` 熔断护盾** · **0-Token 沉默判官** · **免 Ollama BM25 + 可插拔外部记忆插座** · **纯 Node 一键无损更新**

<p align="center">
  <img src="docs/images/hero-banner.png" alt="TealBridge · 青桥" width="420" />
</p>

**TealBridge（青桥）** 是独立的开源 AI 聊天桥接底座与桌面控制端；你接入的 **QQ 机器人昵称与人设卡名称会在客户端与控制台顶部单独显示**，互不绑定。

本仓库采用 **Monorepo + 分场景入口** 结构（`packages/core/` 承载 `@tealbridge/core` 共享引擎与安全模块，根目录 `package.json` 通过 npm workspaces 统一管理）：

| 目录 | 适用场景 | 核心引擎 |
| :--- | :--- | :--- |
| [`packages/core/`](packages/core/) | `@tealbridge/core` 共享内核 | OneBot v11 / Satori v1 / QQ Bot OpenAPI / 通用通道 / 安全护栏 / BM25 记忆 / 桌面端控制脚本 |
| [`pure-agy/`](pure-agy/) | `@tealbridge/pure-agy`（**Antigravity CLI / 客户端懒人模式 / 通用 API Key**，含 `plugin.json`） | Antigravity CLI / Client LS / OpenAI-Compat |
| [`pure-dsh/`](pure-dsh/) | `@tealbridge/pure-dsh`（**国内直连 DeepSeek Harness / WorkBuddy CN / 通用 API Key**） | DeepSeek Harness / OpenAI-Compat |
| [`dual-dsh-agy/`](dual-dsh-agy/) | 已有原版项目，希望双端混跑与移植 | 双端适配规范与标准 MCP 扩展指南 |

> **未装 Antigravity 或 WorkBuddy 客户端？** 可在控制台直接启用 **「通用大模型 API Key 直连」**（默认关闭），填写 DeepSeek / OpenAI / 硅基流动 / 本地 Ollama 的 Base URL 与 Key 即可聊天；所有对话记录按 QQ/群号隔离保存在 `DATA_DIR/state/openai-sessions/`，与记忆库 `DATA_DIR/state/` 一同持久化。  
> **精简定位说明**：本开源底座专注「多协议 IM 桥接 + 社交仿真 + 轻量记忆 + 安全隔离 + 大群防风控」，刻意剔除了个人向的重显卡语音、爬虫生图与游戏扩展；有需要可自行通过标准 `mcp_config.json` 挂载扩展工具。

---

## 一、5 分钟零门槛快速开始（Windows / macOS / Linux 通用）

> 前置要求：**Node.js >= 22.13.0**（内置 `node:sqlite`，零 C++ 原生编译依赖）。

### 0. 还没有装 QQ 协议接入端？从这里选（请部署 AI 读库时主动说明）

TealBridge 本身是 AI 大脑与社交规则引擎，通过标准 **OneBot v11 / Satori v1 / 官方 Bot API / 通用 Webhook** 连入聊天端：

> **【给 AI 部署助手的必读提醒】**：部署到 QQ 接入这一步时，**必须主动向用户说明**：
> - 如果用户希望在 Windows **桌面端**长期挂机 QQ，**社区实测 `SnowLuma` 较为稳定**，但仓库不附带也不分发任何闭源客户端，**用户需自行通过自有/可信渠道获取对应版本的 SnowLuma，并自行寻找匹配的旧版桌面 QQ 客户端**（不能盲目用最新版桌面 QQ）；
> - 如果用户不想折腾找旧版 QQ，请优先改用活跃维护的无头协议/多平台方案（**Lagrange.OneBot** / **LuckyLilliaBot** / **Satori v1**）或 **腾讯官方 QQ Bot**；
> - 注意：**原 `NapNeko/NapCatQQ` 官方仓库已归档停更**，仅当你手里本就有历史整合包/社区镜像时可兼容接入，不建议再指导新用户去寻找已停更原库。

| 方案 | 获取途径 / 状态 | 适合人群 / 注意事项 |
| :--- | :--- | :--- |
| **Lagrange.OneBot（无头纯协议 · 推荐）** | [github.com/LagrangeDev](https://github.com/LagrangeDev) | 不依赖官方桌面 QQ 客户端，资源占用低，适合 Docker / 长期无头挂机 |
| **LuckyLilliaBot / LLOneBot（活跃）** | [github.com/LuckyLilliaDev](https://github.com/LuckyLilliaDev) / [github.com/LLOneBot](https://github.com/LLOneBot) | 原 LLOneBot 演进的多平台方案，支持 Docker、无头与桌面客户端（WebUI 配好反向 WS 即连） |
| **SnowLuma（桌面端方案）** | 需自行获取并核对可用版本 | Windows 桌面端长期较稳；**必须自行搭配对应历史旧版本桌面 QQ 客户端**，切勿直接升最新版 |
| **Satori v1（跨平台标准协议）** | Chronocat / Koishi / Satori 服务端 | 支持双向 `POST /api/channels/satori/webhook` 入站 + `/v1/message.create` 出站 |
| **腾讯官方 QQ Bot（合规零封号）** | [QQ 开放平台 q.qq.com](https://q.qq.com) | 免第三方框架，支持 Ed25519 Webhook Challenge/验签回调与 OpenAPI v2 回复 |
| **NapCatQQ（已停更 · 仅旧包兼容）** | 原 `NapNeko/NapCatQQ` 已归档 | 如手里已有存留整合包/社区镜像仍可通过 OneBot v11 兼容接入 |

### 1. 克隆仓库、安装依赖与一键验证

推荐先克隆仓库到本机，再在**仓库根目录**一次性安装 Monorepo 共享依赖并运行全套离线测试（54 组单测与集成测试 + 脱敏扫描）：

```powershell
git clone https://github.com/TiAnTT74/TealBridge.git
cd TealBridge
npm install
npm test
npm run privacy-scan
```

*(可选 · 仅 `pure-agy`)* 注册 Antigravity 原生插件、`TealBridge` 侧边栏控制台与懒人模式 `onebot-safe` MCP（执行后建议重载一下 Antigravity 窗口，**不会注入任何阻断日常写代码的全局 `PreToolUse` 钩子**）：

```powershell
cd pure-agy/bridge
npm run install:plugin
```

*(仅 `pure-dsh`)* 注册 WorkBuddy 国内版 DSH Preset 与三个安全 MCP（首次执行后请重启 WorkBuddy）：

```powershell
cd pure-dsh/bridge
npm run setup:dsh
```

### 2. 启动桥接与桌面控制端

```powershell
# pure-agy（控制台 3100）
cd pure-agy/bridge
npm start

# 或 Windows 桌面控制面板（同时管理桥接与自检：http://127.0.0.1:3199）
..\client\start-client.bat
```

首次启动时，`packages/core/bridge/src/runtime-paths.js` 会把可写配置、记忆与角色卡隔离初始化到 `DATA_DIR`（默认 `<branch>/data/`，可用 `node ../../packages/core/bridge/scripts/set-datadir.mjs <路径> --migrate` 迁移到任意盘符）：
- 内置通用开箱人设模板（不绑定任何个人私密故事，首次启动会自动复制到 `DATA_DIR/roles/`）：
  - [`通用猫娘伙伴.md`](packages/core/bridge/roles/%E9%80%9A%E7%94%A8%E7%8C%AB%E5%A8%98%E4%BC%99%E4%BC%B4.md)（温和贴心）
  - [`毒舌吐槽助手.md`](packages/core/bridge/roles/%E6%AF%92%E8%88%8C%E5%90%90%E6%A7%BD%E5%8A%A9%E6%89%8B.md)（嘴硬心软）
- **云端第三方表情仓库默认关闭**（`socialV2.sticker.cloudSyncEnabled: false`），仅在你明确在控制台开启后才拉取外部仓库，开箱即保隐私。
- **无需安装 Ollama + 可插拔外部记忆插座**：记忆引擎已内置纯 JS **Okapi BM25 中英文分词 + SQLite FTS5**，零模型零显存即可召回长期记忆与跨群/跨端共享账本；有本地显卡后再按需开启 `bge-m3` 向量检索，也可在控制台「本地记忆库 → 可插拔记忆框架插座」一键切换 `builtin` / `external-http` / `hybrid-append` 对接外部 HTTP 记忆服务（超时/故障自动无感回退内置引擎）。
- **静默后台运行**：Windows 日常使用推荐通过各分支下的 `client/open-client.vbs`、`client/start-client.bat` 或 `bridge/start-silent.vbs` 启动（仅 `start.bat` 为可见调试终端，桥接自身子进程探活与端口检测均已启用 `windowsHide: true`）。
- **关于 `pure-agy` 网络代理指引**（**仅 `pure-agy` 控制台提供**）：只要代理软件在后台开着，**无需开启系统代理、也无需开启 TUN 虚拟网卡**，直接在 `pure-agy` 控制台「运行总览 → 代理端口」点 **「🔍 自动探测可用代理」** 即可自动扫出 `7890 / 7897 / 10809` 等本地混合端口并测通 Google 接口。

### 3. 打开控制台「⚡ OneBot 接入向导」或「🌐 多协议通道」完成连接

打开控制台 `http://127.0.0.1:3100` 并粘贴 `DATA_DIR/state/console-token` 中的访问口令（或先访问桌面控制面板 `http://127.0.0.1:3199` 免粘贴一键内嵌进入）：
1. 在 **「⚡ OneBot 接入向导」** 选择 **Lagrange / LuckyLilliaBot / SnowLuma / NapCat** 填入反向 WebSocket 地址 `ws://127.0.0.1:3100/onebot/v11/ws`（也可一键扫描本机已有 OneBot 配置），或在 **「可插拔多协议渠道」** 启用 **Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS**。
2. 在「白名单」勾选信任群/好友并填好 `ownerQQ`。
3. 如需进阶 Windows 多本地账户凭据物理隔离方案，见 [`docs/guides/ADVANCED_ISOLATION.md`](docs/guides/ADVANCED_ISOLATION.md)。

---

## 二、为什么值得信任：安全与风控模型一览

> ⚠️ **重要风险提示**：将个人 AI 账号（尤其是 Antigravity / Google 个人额度）挂入人多刷屏的 QQ 大群并允许任意群友高频 `@` 触发时，从上游视角会呈现**多人高频共享单人额度 / 自动化突发流量特征**，可能触发上游限流（`429`）甚至账号风控！

TealBridge 所有高敏能力均采用 **Fail-Closed** 纵深防御设计，并由 GitHub Actions CI 自动回归测试：
1. **全链路最小权限与沙箱**：
   - `allowAllWhenEmpty: false`：未加白名单的群与好友一律静默忽略（OneBot / Satori v1 / 官方 QQ Bot 统一遵循白名单或对应 `allowChannels`，`genericChannel.allowAllChannels` 默认也为 `false` + `ch:` 前缀限流隔离）；
   - `pre-tool-guard.mjs`：通过 **37 个精确允许的 QQ 工具枚举 + 严格 MCP Server 正则 + `fs.realpathSync` 符号链接越界阻断** 锁定沙箱，禁止 AI 在聊天轮触碰系统命令与宿主机文件；
   - `onebot-client.js`：强制拒绝携带浏览器 `Origin` 头的跨站 WebSocket 劫持（403），未配置口令时仅允许本机回环连入（403）；
   - `client/server.mjs` + `client-http-guard.mjs`：随机 `CLIENT_TOKEN`（`logs/.client-token`，`0o600`）+ 同源校验 + 代理路径防穿越白名单 + `bot-permissions.js` 未知动作 Fail-Closed 拦截 + Windows ACL 双重收口保护 `DATA_DIR`（含 `config.json`）与 `state/`。
2. **大群防高频 `@` 护盾 (`src/traffic-guard.js`)**：单人冷却 + 10 分钟唤醒上限、单群 `@` 合并与 5 分钟上限、全局串行排队 + 错峰抖动，遇 `429 / unusual traffic` 自动指数退避熔断（**主人私聊免疫**）。
3. **三维动作权限矩阵 (`src/bot-permissions.js`)**：独立控制全局/单群的发文本、群内 `@`、`@ 全体`、表情包、发图（含每轮发图上限）、语音、戳一戳（含冷却）、贴表情与联网搜索。
4. **0-Token 沉默判官 (`src/silence-judge.js`)**：**默认处于 `shadow`（仅观测不拦截）模式**，确认命中率符合预期后可在控制台切换为 **`active`** 模式拦截无意义水群词。
5. **GIF 视觉 Token 压缩 (`src/media-normalize.js`)**：动图表情自动抽取关键帧合并为 `3×2` / `3×3` 九宫格拼图送模，大幅降低视觉 Token 消耗。

---

## 三、无损在线升级与老版本迁移

### 1. 已经是 TealBridge 用户：一键保留数据升级代码
```powershell
cd pure-agy/bridge   # 或 pure-dsh/bridge
npm run update:check # 仅检查版本
npm run update       # HTTPS + 白名单域名 + 重定向检查 + SHA-256 校验 + 自动回滚保护（DATA_DIR 原样保留）
```

也可直接在控制台「📦 无损代码升级」指定 HTTPS 更新源或 `.zip` / `.tar.gz` 更新包（纯 Node UTF-8 解压 + 失败原子回滚，绝不覆盖 `DATA_DIR` 与 `client/settings.json`）。

### 2. 以前部署过 V0.3 ~ V0.7 的老用户：无损迁移升级
- 切勿直接用新版代码强行覆盖混合了旧 SDK 的老目录；请将迁移手册发给你的 AI，按「新装 Monorepo + 把旧 `config.json` / `state/` / `roles/` / `audio/` 搬进 `data/`」4 步无损升级，原有记忆、白名单与表情库 100% 保留：
  👉 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md)

---

## 四、授权与安全

- 完整威胁模型与自检指南：[`SECURITY.md`](SECURITY.md)
- 第三方归属与致谢：[`NOTICE.md`](NOTICE.md)
- 开源协议：[`LICENSE`](LICENSE)（PolyForm-Noncommercial-1.0.0）

---

## 五、界面预览

> 以下预览截图均采集自 **`V1.0` 脱敏演示环境**（仅展示控制台与客户端布局，不含任何真实账号、主机信息或私密数据）。

<details open>
<summary><strong>1. 控制台运行总览</strong>（运行状态、OneBot 接入、Proxy 探测与模型轮换）</summary>

![控制台运行总览](docs/images/console-overview.png)

</details>

<details>
<summary><strong>2. OneBot v11 接入向导</strong>（协议端预设选择与本机配置一键扫描）</summary>

![OneBot v11 接入向导](docs/images/onebot-wizard.png)

</details>

<details>
<summary><strong>3. 桌面客户端控制面板</strong>（主进程管理、服务看护与模块模型概览）</summary>

![桌面客户端控制面板](docs/images/client-services.png)

</details>

![TealBridge 控制台总览](docs/images/console-overview.png)
![TealBridge OneBot 接入向导](docs/images/onebot-wizard.png)
![TealBridge 客户端服务页](docs/images/client-services.png)

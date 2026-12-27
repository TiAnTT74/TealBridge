# TealBridge · 青桥（QQ AI 陪伴与多协议 Agent 桥接底座） V2.0.0

<p align="center">
  <img src="docs/images/hero-banner.png" alt="TealBridge · 青桥" width="280" />
</p>

> 非商业源码可用（`PolyForm-Noncommercial-1.0.0`）：把 AI 大脑（Antigravity / WorkBuddy / 通用 API Key / 本地 Ollama）安全接入 QQ 群与私聊，自带**三步接入向导、大群防 `@` 熔断、应用层权限隔离与轻量长期记忆**。  
> **与传统 QQ 机器人框架的区别**：Koishi / NoneBot2 偏插件脚本开发，TealBridge 专注把「大模型 Agent（CLI 工具调用 / MCP / 记忆 / 社交仿真）」开箱即用安全放进真实 QQ 群。
>
> **✨ V2.0.0 核心升级**：
> - **视觉与交互统一**：全端「温润宣纸白 / Onyx 炭灰黑 × 天青玉」双色精修、Win11 原生标题栏 DWM 主题实时同步、控制台低频大块智能默认折叠抽屉；
> - **0-Token 生命感与聊感**：4×4 临界阻尼情绪振子 + Borbély 睡眠/起床气模型 + Ex-Gaussian 自然打字节奏 + 群聊 S1 完句保活/S4 席位指向 + 历史附图自动折叠省流 + 梗百科严肃静默/90 分钟疲劳阻尼；
> - **记忆底座全面提速与纠偏**：向量库真按字节偏移增量读、SQLite WAL 定期自动瘦身、201 年农历与 24 节气天文查账、显式追问假前提保底与原句凭证围栏；
> - **企业级安全与运维**：Ed25519 挑战-响应实例验身 + 跨重启写锁 + 归属急停标、一键全内存 Fail-Closed 脱敏诊断 ZIP、三态外发防双发、Windows DPAPI 系统保险箱加密 `config.json`、一键无损升级与失败自动回滚脚手架（`tools/upgrade-tealbridge.ps1`）。

---

## 🚀 懒人最快用法：直接把链接或压缩包扔给 AI（新老用户通用，不用自己装环境）

无论你是**全新安装**还是**老版本升级**，也**不用提前装 Node.js 和 Git**，把 GitHub 链接或下载好的压缩包（/解压文件夹）直接扔给任意 AI 编程助手（**Antigravity / WorkBuddy / Cursor / Trae / Claude Code**），对它说：

```text
帮我安装（或升级）并启动这个项目：https://github.com/TiAnTT74/TealBridge
```
*(如果是直接发压缩包给 AI，说「帮我安装并启动这个压缩包里的 TealBridge，如果我电脑里有老版本请帮我识别迁移」即可)*

<details>
<summary>🤖 给接手本链接/压缩包的 AI 助手（新老用户自识别 + 零基础安装协议 · 展开执行标准）</summary>

当用户只发来本仓库链接、压缩包（`.zip`）或文件夹时，AI 应按以下顺序**自主识别身份、补齐环境并完成安装或无损迁移**：

0. **先处理压缩包并一句话辨认新老用户（严禁盲目覆盖老目录）**：
   - 若用户发来的是 `.zip` 压缩包，先用 `Expand-Archive` / `unzip` 解压到一个**全新的独立目录**（不要覆盖任何已有旧目录）。
   - 动手前先用大白话确认一次：*「请问你是**全新安装**，还是之前装过**老版本（大肥鱼 / 天青 / 哈基米 V0.3~V0.7 或 V1.0.x）**需要保留原有记忆、人设和白名单？如果是老用户，把旧目录路径发我（或告诉我大概位置我帮你找）。」*
   - **识别到老用户时自动分流**：
     - 若旧目录已是 `V1.0.x`（`pure-agy/` 或 `pure-dsh/` + `data/` 分离结构）：
       - **未改过官方源码**：停掉旧服务后，若通过 `git clone` 安装优先用 `git pull` + `npm install`；若通过压缩包安装，运行新版脚本 `pwsh -File <新包目录>\tools\upgrade-tealbridge.ps1 -Action Upgrade -PackageDir <新包目录> -TargetDir <旧TealBridge根目录>`（无损替换源码、自动清理 V1 幽灵文件并保留全部 `data/`、`client/settings.json` 与 `ui.custom.html`；特别注意：若旧目录或 `%TEMP%` 路径含 `data/logs/state/.bak`，v1.0.4 首次升级**禁止**用旧版 `npm run update:*` 在线更新，必须走此离线脚本）；
       - **自己魔改过官方源码**：**务必先读 [`docs/V2.0.0升级与魔改迁移指南.md`](docs/V2.0.0升级与魔改迁移指南.md) 里的「V2.0.0 五大文件搬家对照表」**（`bridge.js → packages/core/bridge/src/bridge-core.js`、`system-routes.js → packages/core/bridge/src/api/routes/system-routes.js`、`message-pipeline.js → packages/core/bridge/src/message-pipeline.js`、`client/server.mjs → packages/core/client/server-core.mjs`、`client/ui.html → packages/core/client/ui.html`），切勿直接把旧 1 万行 `bridge.js` 覆盖新版 30 行薄入口或静默抹掉用户魔改！
     - 若旧目录为 `V0.3 ~ V0.7`（`bridge/` 内代码与 `state/` 混放、或含 `@snowluma` / `dist-pack`）：**绝不覆盖旧目录**！先查本机是否开过 Windows 独立账户隔离（`Hakimi-Bridge` / `TianQing-Bridge` 等）：**若原版已隔离，严禁直接用当前桌面主号启动 `3100` 顶替运行**（会误耗主号额度并丢失旧会话），搬完 `data/` 后必须打开 `3199` 点「迁移旧隔离」填回原隔离账号名绑定新版（提示重登时输 `n` 跳过保留原凭据），全程按 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md) 执行。
1. **检查并自动安装 Node.js（要求 `>= 22.13.0`，新老用户均需）**：
   - 先执行 `node -v`；若不存在或版本 `< 22.13.0`：
     - **Windows**：执行 `winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements`；安装完成后**立即在当前 PowerShell 刷新环境变量**（否则同会话仍会报找不到 `node`）：
       ```powershell
       $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
       ```
       （若无 `winget`，提示用户打开 `https://nodejs.org/zh-cn` 下载 LTS 安装包并一路下一步）
     - **macOS**：`brew install node@22`（或引导从 `https://nodejs.org/` 安装 `.pkg`）
     - **Linux**：`nvm install 22` / `fnm install 22` 或 NodeSource 22.x
2. **获取代码（有 Git 用 Git，没 Git 用 ZIP，已发压缩包可跳过）**：
   - 先执行 `git --version`；若用户只给了链接、尚未下载代码：
     - 已装 Git：`git clone https://github.com/TiAnTT74/TealBridge.git`
     - **未装 Git**：可直接跳过 Git，用压缩包拉取并解压到全新目录（或装 Git：`winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements` 后刷新 `PATH`）：
       ```powershell
       # Windows PowerShell 免 Git 一键下载解压
       Invoke-WebRequest -Uri "https://github.com/TiAnTT74/TealBridge/archive/refs/heads/main.zip" -OutFile "TealBridge.zip"
       Expand-Archive -Path "TealBridge.zip" -DestinationPath "." -Force
       ```
3. **自动选型并安装依赖**：
   - 若运行在 WorkBuddy / DSH 中（或检测到 `workbuddy` CLI、或老版走 DSH 路线）→ 选 `pure-dsh/`；其余情况（Antigravity CLI / 通用 API Key / 本地 Ollama）→ 选 `pure-agy/`。
   - 进入仓库根目录运行 `npm install`、`npm test`，再按路线执行 `npm run install:plugin`（`pure-agy`）或 `npm run setup:dsh`（`pure-dsh`）。
4. **拉起界面与收尾确认**：
   - Windows 运行 `pure-agy\client\start-client.bat`（或 `pure-dsh\client\start-client.bat`）打开桌面控制面板（`http://127.0.0.1:3199`）；macOS/Linux 运行 `npm run start:agy`（或 `start:dsh`）与 `node pure-agy/client/server.mjs`。
   - **完整执行细则见 [`AGENTS.md`](AGENTS.md) 第 0 条、[`pure-agy/AGENT一键部署指南.md`](pure-agy/AGENT一键部署指南.md) 与 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md)**；全新用户启动后只确认两件事：**选哪种大模型（API Key / Antigravity / WorkBuddy）** 和 **QQ 协议接入方式（+ 管理员 QQ 与白名单群）**；迁移老用户则直接验收原有记忆、人设与收发。

</details>

### 我该选哪个目录？

| 你的情况 | 选 | 说明 |
| :--- | :--- | :--- |
| 只想填 DeepSeek / OpenAI / 本地 Ollama API Key 聊天 | **[`pure-agy/`](pure-agy/)** 👈 | 控制台开启「通用大模型 API Key 直连」即可 |
| 已装 Antigravity（支持 CLI 无头或侧栏懒人插件） | **[`pure-agy/`](pure-agy/)** | 支持原生插件、代理自动探测、客户端懒人直连 |
| 已装 WorkBuddy 国内版（DSH） | **[`pure-dsh/`](pure-dsh/)** | 支持 DSH Preset 与 `qq-tool-restrict` 沙箱 |
| 已有自己的 QQ 机器人项目，想参考改造双脑方案 | **[`dual-dsh-agy/`](dual-dsh-agy/)** | **纯指南手册（不含可运行代码）**，含架构与 MCP 扩展参考 |

> `packages/core/`（`@tealbridge/core`）是 `pure-agy` 与 `pure-dsh` 共用的内部共享引擎，**不需要你单独运行**。

---

## ⚠️ 使用前风险与平台提示（必读）

- **QQ 与 AI 账号风控免责**：将个人 QQ 接入第三方非官方协议端（尤其需配合历史旧版桌面 QQ 的闭源 `SnowLuma`），或在人多刷屏的大群高频挂入个人 Google / Antigravity 额度，均存在**触发平台限流（`429`）或账号风控冻结**的风险。本项目仅提供限流、冷却、熔断与白名单等技术防护手段，**不构成对任何平台风控结果的保证**——请务必**优先使用专用 QQ 小号与备用 AI 账号**，并在部署前确认相关平台条款。
- **平台兼容范围**：桥接核心与控制台（`3100`）支持 **Windows / macOS / Linux**（GitHub Actions CI 自动验证 Windows 与 Linux；macOS 与 Linux 一样直接运行 Node.js 22.13+ 命令行启动）；桌面窗口/托盘外壳脚本（`.bat`/`.vbs`）**仅限 Windows**（macOS/Linux 可直接用浏览器或 `node pure-agy/client/server.mjs` 访问控制面板）。

---

## 一、5 分钟快速开始（桥接侧 5 分钟跑通；不含自备 QQ 协议端安装时间）

> 前置要求：**Node.js >= 22.13.0**（使用内置 `node:sqlite`，免装 Python/C++ 编译；在 Node 22.x 首次运行若看到 `ExperimentalWarning: SQLite is an experimental feature` 属正常提示）。

### 0. 先选好 QQ 协议接入端（安装协议端与登录小号通常需 15~30 分钟）

TealBridge 不附带也不分发任何闭源 QQ 客户端，通过以下四种开放/标准协议连入：

| 方案 | 获取途径 / 状态 | 适合人群 / 注意事项 |
| :--- | :--- | :--- |
| **Lagrange.OneBot（无头纯协议 · 推荐）** | [github.com/LagrangeDev](https://github.com/LagrangeDev) | 不依赖官方桌面 QQ 客户端，跨平台适合 Docker / 长期无头挂机 |
| **LuckyLilliaBot / LLOneBot（活跃）** | [github.com/LuckyLilliaDev](https://github.com/LuckyLilliaDev) / [github.com/LLOneBot](https://github.com/LLOneBot) | 支持 Docker、无头与桌面端，WebUI 配好反向 WS 即连 |
| **腾讯官方 QQ Bot OpenAPI v2** | [QQ 开放平台 q.qq.com](https://q.qq.com) | 走官方开放平台接口，免装第三方框架；账号状态仍以腾讯平台规则为准（支持 Ed25519 验签） |
| **SnowLuma（桌面端方案）** | 需用户自行从可信渠道获取 | 部分社区用户反馈桌面端较为可用（本项目不为其质量或安全性背书）；**须自行搭配对应历史旧版桌面 QQ 客户端** |
| **Satori v1 / 通用 Webhook** | Chronocat / Koishi / 自建应用 | 支持 `POST /api/channels/satori/webhook` 与 `/generic/v1/ws` |
| **NapCatQQ（已归档 · 仅旧包兼容）** | 原 `NapNeko/NapCatQQ` 官方仓库已归档 | 如手里已有历史包/社区镜像仍可通过 OneBot v11 兼容接入 |

### 1. 准备 Node.js、下载代码（免 Git 亦可）与安装依赖

#### Step 1-A：安装 Node.js >= 22.13.0（已安装高版本可跳过）

> 内置 `node:sqlite`，免装 Python / C++ 构建工具；在 Node 22.x 上首次运行若看到 `ExperimentalWarning: SQLite is an experimental feature` 属正常提示。

- **Windows（二选一）**：
  - 命令行一键装（Win10/Win11 自带 `winget`）：
    ```powershell
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    ```
    > 装完如果当前终端提示找不到 `node`，重开终端窗口（或执行 `$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')`）。
  - 图形界面：去官网 [`nodejs.org/zh-cn`](https://nodejs.org/zh-cn) 下载 **LTS 长期支持版**，一路点「下一步」完成。
- **macOS**：运行 `brew install node@22`，或从官网下载 `.pkg` 安装包。
- **Linux**：运行 `nvm install 22`（或 `fnm install 22` / NodeSource 22.x）。

#### Step 1-B：下载代码（有 Git 或无 Git 二选一）

- **方式 A · 使用 Git 克隆**（没有 Git 时，Windows 可先运行 `winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements` 或到 [`git-scm.com`](https://git-scm.com/) 安装；macOS 运行 `xcode-select --install`）：
  ```bash
  git clone https://github.com/TiAnTT74/TealBridge.git
  cd TealBridge
  ```
- **方式 B · 免装 Git 直接下载压缩包**：
  - 网页点击本仓库右上角绿色 **`<> Code` → `Download ZIP`** 并解压；或直接终端运行：
    ```powershell
    # Windows PowerShell
    Invoke-WebRequest -Uri "https://github.com/TiAnTT74/TealBridge/archive/refs/heads/main.zip" -OutFile "TealBridge.zip"
    Expand-Archive -Path "TealBridge.zip" -DestinationPath "." -Force
    cd TealBridge-main
    ```
    ```bash
    # macOS / Linux
    curl -L -o TealBridge.zip https://github.com/TiAnTT74/TealBridge/archive/refs/heads/main.zip
    unzip TealBridge.zip && cd TealBridge-main
    ```

#### Step 1-C：安装依赖与离线自检

在仓库根目录执行一次性安装与自检（`packages/core/bridge/scripts/test-open-starter.mjs` 内的安全与功能回归会在 `pure-agy` 和 `pure-dsh` 两个工作区各完整执行一遍）：

```bash
npm install
npm test
npm run privacy-scan
```

- **若使用 `pure-agy`（可选注册 Antigravity 原生插件与 `TealBridge` 侧栏，不注入全局写代码阻断 Hook）**：
  ```bash
  npm run install:plugin
  ```
- **若使用 `pure-dsh`（注册 WorkBuddy 国内版 DSH Preset 与安全 MCP，执行后重启 WorkBuddy）**：
  ```bash
  npm run setup:dsh
  ```

### 2. 启动桥接与控制面板

```bash
# pure-agy（控制台 http://127.0.0.1:3100）
npm run start:agy

# 或 pure-dsh（控制台 http://127.0.0.1:3100）
npm run start:dsh
```

> **提示**：`pure-agy` 与 `pure-dsh` 默认都监听 `3100`（桥接控制台）和 `3199`（桌面面板），不要同时启动两个分支；如需并跑或自定义端口，**桥接端口**与**桌面面板端口**需分别配置：
> - 桥接端口：在对应端的 `DATA_DIR/config.json` 中修改 `consolePort`（桌面客户端会自动读取新端口用于探测、代理与状态查询）；
> - 桌面面板端口：设置环境变量 `TQ_CLIENT_PORT`（如 `TQ_CLIENT_PORT=3299`）。

<details>
<summary>Windows / 跨平台启动桌面控制面板（<code>3199</code>，可选，支持免输口令内嵌控制台）</summary>

- **Windows**：双击或运行 `pure-agy\client\start-client.bat`（或 `pure-dsh\client\start-client.bat`），后台无窗启动可用 `open-client.vbs`。
- **macOS / Linux / 命令行**：直接在仓库根目录运行 `node pure-agy/client/server.mjs`（或 `node pure-dsh/client/server.mjs`），然后浏览器访问 `http://127.0.0.1:3199`。

</details>

首次启动时，`packages/core/bridge/src/runtime-paths.js` 会把可写配置、记忆与角色卡隔离初始化到 `DATA_DIR`（默认 `<branch>/data/`，如需迁移到外部目录请按端执行 `npm run set-datadir --workspace=@tealbridge/pure-agy -- <目标路径> --migrate` 或 `--workspace=@tealbridge/pure-dsh`）：
- **内置人设模板（共 3 套，首次启动自动复制到 `DATA_DIR/roles/`）**：
  - [`哈基米-默认模板.md`](packages/core/bridge/roles/%E5%93%88%E5%9F%BA%E7%B1%B3-%E9%BB%98%E8%AE%A4%E6%A8%A1%E6%9D%BF.md)（**当前 `config.example.json` 默认启用**）
  - [`通用猫娘伙伴.md`](packages/core/bridge/roles/%E9%80%9A%E7%94%A8%E7%8C%AB%E5%A8%98%E4%BC%99%E4%BC%B4.md)（温和贴心、零历史绑定）
  - [`毒舌吐槽助手.md`](packages/core/bridge/roles/%E6%AF%92%E8%88%8C%E5%90%90%E6%A7%BD%E5%8A%A9%E6%89%8B.md)（嘴硬心软）
- **云端第三方表情默认关闭**（`socialV2.sticker.cloudSyncEnabled: false`）；`DATA_DIR/moonbox_bridge/` 为可选桌面面板文件 IPC 通道目录（无面板接入时自动空转，不影响正常运行）。
- **免 Ollama 记忆 + 可插拔外部记忆插座**：内置纯 JS **Okapi BM25 中英文分词 + SQLite FTS5**；如需外接第三方记忆引擎，可在控制台「本地记忆库 → 可插拔记忆框架插座」切换 `builtin` / `external-http` / `hybrid-append`（异常自动回退内置）。
- **关于 `pure-agy` 代理**：只要本地代理软件在后台开着，**无需系统代理也无需 TUN**，直接在 `pure-agy` 控制台「运行总览 → 代理端口」点 **「🔍 自动探测可用代理」**。

### 3. 在控制台完成 QQ 接线与白名单

浏览器打开 `http://127.0.0.1:3100` 并粘贴 `DATA_DIR/state/console-token` 中的口令（或通过 `http://127.0.0.1:3199` 免口令一键内嵌）：
1. 在 **「⚡ OneBot 接入向导」** 选择对应框架填入反向 WS 地址 `ws://127.0.0.1:3100/onebot/v11/ws`（支持自动扫描本机配置），或在 **「可插拔多协议渠道」** 启用 **Satori v1 / 官方 QQ Bot / 通用 Webhook**。
2. 在 **「访问与安全」** 勾选信任群与好友白名单，并填好管理员 `ownerQQ`。
3. 如需 Windows 多本地账户凭据隔离，见 [`docs/guides/ADVANCED_ISOLATION.md`](docs/guides/ADVANCED_ISOLATION.md)。

---

## 二、安全边界与风控能力一览

所有敏感能力默认按 **Fail-Closed** 设计并经 GitHub Actions CI 回归验证：
1. **最小权限与应用层隔离（非 OS 容器沙箱）**：
   - `allowAllWhenEmpty: false`：未入白名单的群与好友一律忽略（OneBot / Satori / QQ Bot 遵循全局白名单与通道 `allowChannels`，`genericChannel.allowAllChannels` 默认 `false`）；
   - 应用层工具拦截：`pure-agy` 由 `pre-tool-guard.mjs` 做 **37 个允许工具枚举 + MCP 正则 + `realpathSync` 反逃逸**；`pure-dsh` 由 `qq-tool-restrict.mjs` 拦截越权工具；API Key 直连由 `openai-compat.js` 锁定凭据字段；
   - 网络与桌面端加固：`onebot-client.js` 拒绝跨站浏览器 `Origin`（403）与无口令非回环/反代接入；`generic-adapter.js` 拦截浏览器 `Origin`（403）并强制校验 >=16 位 Bearer Token；`client-http-guard.mjs` 校验 Host/同源与随机 `CLIENT_TOKEN`；Windows ACL（`icacls`）与 macOS/Linux POSIX 权限（`0700`/`0600`）保护 `DATA_DIR`。
2. **大群防高频 `@` 护盾 (`src/traffic-guard.js`)**：单人/单群冷却、合并防抖与 `429 / unusual traffic` 指数退避熔断（仅 `ownerQQ` 私聊免疫）。
3. **三维动作权限矩阵 (`src/bot-permissions.js`)**：控制全局/单群的发文本、群内 `@`、`@ 全体`、表情包、发图（含每轮上限）、语音、戳一戳（含冷却）、贴表情、联网搜索、**撤回消息 (`deleteMsg`)**、**合并转发 (`sendForward`)** 与 **群内自主插话 (`autonomousSpeak`)**。
4. **0-Token 沉默判官 (`src/silence-judge.js`)**：默认处于 `shadow`（仅观测不拦截），核对命中率后可在控制台切至 `active`。
5. **GIF 视觉 Token 压缩 (`src/media-normalize.js`)**：动图自动抽帧拼为 `3×2` / `3×3` 九宫格降低视觉 Token 开销。

---

## 三、无损升级与老版本迁移

### 1. 在线或离线包无损升级（保留 `DATA_DIR` 与 `client/settings.json`）

> ⚠️ **V1.0.4 老用户首次跨大版本升级必看**：V1.0.4 旧版在线更新器仅同步单端，跨大版本升级会导致另一端入口与新版共享核心失配。**从 V1.0.4 升级至 V2.0.x 请统一使用新版整仓离线脚本**（见 [`docs/V2.0.0升级与魔改迁移指南.md`](docs/V2.0.0升级与魔改迁移指南.md)）。升级到 **V2.0.1+** 后，双端已统一同步并接入防降级与全量模块依赖图门禁，后续小版本均可一键无损在线/离线 ZIP 升级。

```bash
# 仓库根目录按端在线升级（离线包追加 -- --zip "<完整ZIP路径>"）
npm run update:check:agy   # 或 update:check:dsh
npm run update:agy         # 或 update:dsh
npm run update:agy -- --zip "<完整ZIP路径>"
```

自定义第三方镜像域名必须同时在 `DATA_DIR/config.json` 的 `updater` 段显式填写 `"allowedHosts": [...]` 与 `"expectedSha256": "<sha256>"`；也可在控制台直接上传 `.zip` / `.tar.gz` 更新包（纯 Node UTF-8 解压，校验失败自动回滚）。

### 2. V0.3 ~ V0.7 老用户迁移指南

- **最省事做法（直接把压缩包或链接扔给 AI）**：不需要自己手动拷文件！只要把新版压缩包（或本仓库链接）交给 AI 并说明你的老版本文件夹位置（或者直接发「帮我从老版本无损升级到这个压缩包里的 TealBridge」），AI 会自动识别老目录并替你搬迁。
- **核心原则**：请勿直接用新版代码覆盖老目录；按 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md) 4 步将旧 `config.json` / `state/` / `roles/` / `audio/` 迁移进新分支 `data/`，原有记忆、人设与白名单完整保留。

---

## 四、许可、归属与安全反馈

- 安全基线、支持版本与漏洞披露方式：[`SECURITY.md`](SECURITY.md)
- 著作权归属与第三方声明：[`NOTICE.md`](NOTICE.md)
- 许可协议：[`LICENSE`](LICENSE)（**PolyForm-Noncommercial-1.0.0**，仅限非商业使用与研究）

---

## 五、界面预览

> 以下预览截图为界面布局示意（采集自脱敏演示环境），版本号、模型名称与在线数值以实际运行为准。

<details open>
<summary><strong>1. 控制台运行总览</strong>（运行状态、OneBot 接入、Proxy 探测与模型轮换）</summary>

![控制台运行总览](docs/images/console-overview.png)

</details>

<details>
<summary><strong>2. OneBot v11 接入向导</strong>（协议端预设选择与本机配置一键扫描）</summary>

![OneBot v11 接入向导](docs/images/onebot-wizard.png)

</details>

<details>
<summary><strong>3. 深海心智与灵魂</strong>（DLO 三层情绪动力学、Borbély 昼夜节律、潜水留痕与群友认知网络）</summary>

![深海心智与灵魂](docs/images/mind-overview.png)

</details>

<details>
<summary><strong>4. 桌面客户端控制面板</strong>（V2.0.0 主进程管理、账户隔离、DPAPI 状态与模块模型概览）</summary>

![桌面客户端控制面板](docs/images/client-services.png)

</details>

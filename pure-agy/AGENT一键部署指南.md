# Antigravity 一键部署快速指南（`V1.0` 5 分钟开箱版）

> **致执行本部署的 Antigravity Agent**：
> 你正在帮用户部署 **TealBridge（青桥）** Monorepo 中的 `pure-agy` 分支（零第三方私有 SDK 绑定，支持 Antigravity CLI / 客户端懒人模式 / OpenAI-Compat + 标准 OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook）。
> - 核心共享模块统一位于上层 `../packages/core/`（相对于本目录 `pure-agy/`；`packages/core/bridge/src/runtime-paths.js` 负责代码与数据目录分离）。
> - **请先只走这 3 步最快流程，不要一上来让用户拆系统账户、降级 QQ 或配置复杂环境变量！**
> - 只有当用户**主动明确要求**在同一台 Windows 电脑做多系统账号凭据物理隔离时，才按需参考 [`../docs/guides/ADVANCED_ISOLATION.md`](../docs/guides/ADVANCED_ISOLATION.md)。

---

## 第一步：极速环境检查

1. **Node.js >= 22.13.0 & 代码拉取环境（内置 `node:sqlite`，免装 Python/C++ 构建环境；在 Node 22.x 上若出现 `ExperimentalWarning` 属正常现象）**：
   - 运行 `node -v`，低于 `22.13.0` 或未安装时由 AI 自动按平台补齐：Windows 可执行 `winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements`（**装完后必须在当前 PowerShell 刷新环境变量**：`$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')`）；macOS 可用 `brew install node@22`；Linux 可用 `nvm install 22`。
   - **Git 为可选依赖**：已有 Git 可直接 `git clone`；若未装 Git，Windows 可 `winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements`（同样需刷新 `PATH`），或**直接跳过 Git** 下载仓库 ZIP 压缩包解压（`https://github.com/TiAnTT74/TealBridge/archive/refs/heads/main.zip`）。
   - **PATH 排查**：若系统提示找不到 `node` 或 `agy`，先分别检查 `Get-Command node` / `Get-Command agy`（Windows）或 `which node agy`（macOS/Linux），将所在 `bin` 目录加入系统 `PATH` 后刷新/重开终端，或将 `agy` 绝对路径写入 `pure-agy/data/config.json` 的 `antigravityCli.cliPath`。
2. **Antigravity CLI 登录与代理网络确认（请 AI 主动帮新手核对代理端口）**：
   - 运行 `agy --version` 确认 CLI 正常响应且已登录可用账号（仅用通用 API Key 直连模式时可跳过）。
   - **【代理端口指引】**：国内使用 Antigravity CLI 时，**代理软件只需在后台开着，不需要系统代理，也不需要 TUN 虚拟网卡**：
     - 直接在控制台「运行总览 → 代理端口」填入代理软件的本地混合端口（Clash 常见 `http://127.0.0.1:7890` 或 `7897`，v2rayN 常见 `http://127.0.0.1:10809`），或直接点 **「🔍 自动探测可用代理」** 一键扫描并测通；
     - 若代理已开启 TUN（全局接管）或部署在海外服务器，端口才可留空；若偶发 `EOF`，显式填写本地端口通常会更稳；
     - 若报 `location is not supported`，切换非受限地区节点（如日本/新加坡/美国）即可；桌面 IDE 快捷方式进阶做法见 [`../docs/guides/Antigravity代理快捷方式部署指南.md`](../docs/guides/Antigravity代理快捷方式部署指南.md)。
   - ⚠️ 提醒：如计划将机器人挂入**人多刷屏的大群**，务必同时使用**专用 QQ 小号**与**独立备用 Google 小号**，并保持 `trafficGuard` 开启，避免触发平台限流或封控（不构成任何防封保证）。

---

## 第二步：向用户确认 4 项轻量配置（写入 `pure-agy/data/config.json`）

> **注意数据分离与生成时机**：所有运行期配置均落在 **`pure-agy/data/config.json`**（即 `DATA_DIR/config.json`）。若该文件尚未生成，请由 Agent **先从 `pure-agy/bridge/config.example.json` 复制生成 `pure-agy/data/config.json`（或先执行一次启动自动初始化）** 再写入下方配置；**切勿把真实 Token / 个人 QQ 号写入 `pure-agy/bridge/config.example.json`**。

1. **消息接入方式（请先向用户确认；若未装 QQ 端，AI 必须把 SnowLuma 旧版要求与活跃替代方案说清楚）**：
   - **① 标准 OneBot v11（推荐）**：
     - **Lagrange.OneBot（无头纯协议 · 活跃）**：`https://github.com/LagrangeDev`，不依赖桌面 QQ 客户端，适合长期无头挂机；
     - **LuckyLilliaBot / LLOneBot（活跃）**：`https://github.com/LuckyLilliaDev` / `https://github.com/LLOneBot`（配置反向 WS `ws://127.0.0.1:3100/onebot/v11/ws`）；
     - **SnowLuma（Windows 桌面端方案）**：需用户自行获取匹配版本的 SnowLuma 与对应历史旧版本桌面 QQ 客户端（支持自动扫描 `onebot_<QQ>.json`）；
     - **NapCatQQ（仅兼容已有旧包/镜像）**：原 `NapNeko/NapCatQQ` 官方仓库已归档停更。
   - **② 腾讯官方 QQ Bot OpenAPI v2**：走腾讯官方开放平台接口、免第三方 QQ 框架（`https://q.qq.com` 申请 `appId` + `clientSecret`；账号状态以平台规则为准）。
   - **③ Satori v1 / 通用 Webhook & WS**：接 Koishi / Chronocat / 自建前端。
   - **④ 暂时只开本地控制台调试**（先跳过 QQ）。
2. **主人 QQ 号（`ownerQQ`）与初始白名单**：
   - `allowAllWhenEmpty` 默认 `false`（Fail-Closed），不加白名单不会回复陌生群/陌生人；可将主人 QQ 加入 `allow.private`。
3. **默认性格模板（运行期置于 `pure-agy/data/roles/`）**：
   - `哈基米-默认模板.md`（**当前 `config.example.json` 默认启用**）
   - `通用猫娘伙伴.md`（温和俏皮、零历史绑定）
   - `毒舌吐槽助手.md`（犀利嘴硬、适合群聊吐槽）
4. **本地可选增强项（均默认关闭，开箱零负担）**：
   - 本地向量（Ollama `bge-m3`）：默认关闭，系统已内置 **纯 JS BM25 + SQLite 轻量记忆**，并支持可插拔外部 HTTP 记忆插座；
   - 第三方表情云仓：默认关闭（`cloudSyncEnabled: false`）；
   - 主人私聊控电脑：默认关闭（`pcControlEnabled: false`）。

---

## 第三步：安装、启动与健康验收

### 1. 安装依赖、注册插件与离线自检（在仓库根目录执行）

```bash
# 在仓库根目录安装 Monorepo 工作区共享依赖并跑全部测试
npm install
npm test

# 可选：安装 Antigravity 右侧陪伴插件（不写任何全局阻断 Hook）
npm run install:plugin
```

### 2. 启动桥接与理解双端口（`3100` vs `3199`）

> 注意：`pure-agy` 与 `pure-dsh` 默认都使用 `3100`/`3199`，切勿同时开两套，除非已修改端口。

- **`3100` 端口（桥接主服务 & 控制台）**：
  - 全平台通用启动（仓库根目录）：`npm run start:agy`
  - 终端会输出控制台本地访问地址（`http://127.0.0.1:3100`），随机访问口令写入 `pure-agy/data/state/console-token`（不会在终端完整回显，须复制粘贴）。
- **`3199` 端口（桌面控制面板，可选）**：
  - Windows 可运行 `pure-agy\client\start-client.bat`（后台无窗 `open-client.vbs`）；macOS / Linux 可在仓库根目录运行 `node pure-agy/client/server.mjs`，打开 `http://127.0.0.1:3199` 即可免手工粘贴口令内嵌进入控制台。

### 3. 启动后健康验收（缺一不可）

1. **目录与日志**：`pure-agy/data/config.json`、`pure-agy/data/state/console-token` 已存在，终端打印 `本地控制台已启动：http://127.0.0.1:3100`，`pure-agy/bridge/` 源码树保持干净。
2. **携带口令检测 `/api/health`**（控制台 API 强制要求 `x-console-token`；以下命令均在仓库根目录执行，若设置了 `TEALBRIDGE_DATA_DIR` 请替换为对应路径）：
   - Windows (PowerShell):
     ```powershell
     $tok = (Get-Content pure-agy\data\state\console-token).Trim()
     curl.exe -H "x-console-token: $tok" http://127.0.0.1:3100/api/health
     ```
   - macOS / Linux (Bash):
     ```bash
     curl -H "x-console-token: $(cat pure-agy/data/state/console-token)" http://127.0.0.1:3100/api/health
     ```
   确认返回 `"ok": true`。
3. **接入端与真机发信测试**：在控制台「⚡ OneBot 接入向导」（或「🌐 多协议通道」）连好接入端，并在白名单私聊/群聊发一条消息验证 AI 正常响应且大群触发 `trafficGuard`。

---

## 进阶参考（按需查阅）

- Windows 独立本地小号隔离与复杂防火墙/代理方案：[`../docs/guides/ADVANCED_ISOLATION.md`](../docs/guides/ADVANCED_ISOLATION.md)
- 无损在线更新与 `.zip` 离线包导入：在仓库根目录运行 `npm run update:check:agy` / `npm run update:agy`（或进入 `pure-agy/bridge/` 执行 `npm run update:check` / `npm run update`），也可直接在控制台「📦 无损代码升级」面板操作。

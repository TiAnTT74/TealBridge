# Antigravity 一键部署快速指南（`V1.0` 5 分钟开箱版）

> **致执行本部署的 Antigravity Agent**：
> 你正在帮用户部署 **TealBridge（青桥）** Monorepo 中的 `pure-agy` 分支（零第三方私有 SDK 绑定，支持 Antigravity CLI / 客户端懒人模式 / OpenAI-Compat + 标准 OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook）。
> - 核心共享模块统一位于上层 `../../packages/core/`（零私有 SDK 与本地补丁脚本，直接使用标准 Node.js / OneBot v11 协议通信）。
> - **请先只走这 3 步最快流程，不要一上来让用户拆系统账户、降级 QQ 或配置复杂环境变量！**
> - 只有当用户**主动明确要求**在同一台 Windows 电脑做多系统账号凭据物理隔离时，才按需参考 [`../docs/guides/ADVANCED_ISOLATION.md`](../docs/guides/ADVANCED_ISOLATION.md)。

---

## 第一步：极速环境检查

1. **Node.js >= 22.13.0**（内置 `node:sqlite`，免装 Python/C++ 构建环境）：
   - 运行 `node -v`，低于 `22.13.0` 时用 `winget install OpenJS.NodeJS.LTS`（Windows）或 Homebrew / nvm（macOS/Linux）安装。
   - **PATH 排查**：若系统提示找不到 `node` 或 `agy`，先分别检查 `Get-Command node` 与 `Get-Command agy`（Windows）或 `which node agy`（macOS/Linux），将所在 `bin` 目录加入系统 `PATH` 后重启终端，或将 `agy` 绝对路径写入 `data/config.json` 的 `antigravityCli.cliPath`。
2. **Antigravity CLI 登录与代理网络确认（请 AI 主动帮新手核对代理端口）**：
   - 运行 `agy --version` 确认 CLI 正常响应且已登录可用账号。
   - **【代理端口指引】**：国内使用 Antigravity CLI 时，**代理软件只需在后台开着，不需要系统代理，也不需要 TUN 虚拟网卡**：
     - 直接在控制台「运行总览 → 代理端口」填入代理软件的本地混合端口（Clash 常见 `http://127.0.0.1:7890` 或 `7897`，v2rayN 常见 `http://127.0.0.1:10809`），或直接点 **「🔍 自动探测可用代理」** 一键扫描并测通；
     - 若代理已开启 TUN（全局接管）或部署在海外服务器，端口才可留空；若偶发 `EOF`，显式填写本地端口通常会更稳；
     - 若报 `location is not supported`，切换非受限地区节点（如日本/新加坡/美国）即可；桌面 IDE 快捷方式进阶做法见 [`../docs/guides/Antigravity代理快捷方式部署指南.md`](../docs/guides/Antigravity代理快捷方式部署指南.md)。
   - ⚠️ 提醒：如计划将机器人挂入**人多刷屏的大群**，务必使用**独立备用 Google 小号**，并保持 `trafficGuard` 开启，避免高频突发触发 `429`。

---

## 第二步：向用户确认 4 项轻量配置（写入 `pure-agy/data/config.json`）

> **注意数据分离位置**：所有用户运行期配置均落在 **`pure-agy/data/config.json`**（即 `DATA_DIR/config.json`），首次运行 `npm start` 后由 `src/runtime-paths.js` 自动从 `bridge/config.example.json` 初始化；**切勿把真实 Token / 个人 QQ 号写入 `bridge/config.example.json`**。

1. **消息接入方式（请先向用户确认；若未装 QQ 端，AI 必须把 SnowLuma 旧版要求与活跃替代方案说清楚）**：
   - **① 标准 OneBot v11（推荐）**：
     - **Lagrange.OneBot（无头纯协议 · 活跃）**：`https://github.com/LagrangeDev`，不依赖桌面 QQ 客户端，适合长期无头挂机；
     - **LuckyLilliaBot / LLOneBot（活跃）**：`https://github.com/LuckyLilliaDev` / `https://github.com/LLOneBot`（配置反向 WS `ws://127.0.0.1:3100/onebot/v11/ws`）；
     - **SnowLuma（Windows 桌面端方案）**：需用户自行获取匹配版本的 SnowLuma 与对应历史旧版本桌面 QQ 客户端（支持自动扫描 `onebot_<QQ>.json`）；
     - **NapCatQQ（仅兼容已有旧包/镜像）**：原 `NapNeko/NapCatQQ` 官方仓库已归档停更。
   - **② 腾讯官方 QQ Bot OpenAPI v2**：零封号合规方案（`https://q.qq.com` 申请 `appId` + `clientSecret`），免装第三方 QQ 框架。
   - **③ Satori v1 / 通用 Webhook & WS**：接 Koishi / Chronocat / 自建前端。
   - **④ 暂时只开本地控制台调试**（先跳过 QQ）。
2. **主人 QQ 号（`ownerQQ`）与初始白名单**：
   - `allowAllWhenEmpty` 默认 `false`（Fail-Closed），不加白名单不会回复陌生群/陌生人；可将主人 QQ 加入 `allow.private`。
3. **默认性格模板（运行期置于 `pure-agy/data/roles/`）**：
   - `通用猫娘伙伴.md`（温和俏皮、零绑定）
   - `毒舌吐槽助手.md`（犀利嘴硬、适合群聊吐槽）
   - `哈基米-默认模板.md`（经典预设）
4. **本地可选增强项（均默认关闭，开箱零负担）**：
   - 本地向量（Ollama `bge-m3`）：默认关闭，系统已内置 **纯 JS BM25 + SQLite 轻量记忆**；
   - 第三方表情云仓：默认关闭（`cloudSyncEnabled: false`）；
   - 主人私聊控电脑：默认关闭（`pcControlEnabled: false`）。

---

## 第三步：安装、启动与健康验收

### 1. 安装依赖与离线自检（推荐在仓库根目录执行）

```powershell
# 在仓库根目录安装 Monorepo 工作区共享依赖并跑全部测试
npm install
npm test

# 进入 pure-agy/bridge（可选安装 Antigravity 右侧陪伴插件，不写任何全局阻断 Hook）
cd pure-agy/bridge
npm run install:plugin
```

### 2. 启动桥接与理解双端口（`3100` vs `3199`）

- **`3100` 端口（桥接主服务 & 控制台）**：
  - Windows / macOS / Linux 通用启动：`cd pure-agy/bridge && npm start`
  - 终端会输出控制台本地访问地址（如 `http://127.0.0.1:3100`），并自动将随机控制台访问口令写入 `pure-agy/data/state/console-token`（安全起见不会在终端日志回显完整口令）。
- **`3199` 端口（Windows 桌面控制面板，可选）**：
  - 双击或运行 `pure-agy/client/start-client.bat`（后台无窗运行可用 `open-client.vbs`），浏览器打开 `http://127.0.0.1:3199`，可一屏管理 3100 主进程、自动拉起、健康体检，并**免手动粘贴口令直接内嵌打开控制台**。
  - macOS / Linux 用户直接运行 `npm start` 后，打开浏览器访问 `http://127.0.0.1:3100` 并粘贴 `pure-agy/data/state/console-token` 中的口令即可进入控制台。

### 3. 启动后健康验收（缺一不可）

1. **目录与日志**：`pure-agy/data/config.json`、`pure-agy/data/state/console-token` 已自动生成，终端打印 `本地控制台已启动：http://127.0.0.1:3100`，`bridge/` 源码树保持干净。
2. **携带口令检测 `/api/health`**（控制台 API 强制要求 `x-console-token`）：
   - Windows (PowerShell):
     ```powershell
     $tok = (Get-Content ..\data\state\console-token).Trim()
     curl.exe -H "x-console-token: $tok" http://127.0.0.1:3100/api/health
     ```
   - macOS / Linux (Bash):
     ```bash
     curl -H "x-console-token: $(cat ../data/state/console-token)" http://127.0.0.1:3100/api/health
     ```
   确认返回 `"ok": true`。
3. **接入端与真机发信测试**：在控制台「⚡ OneBot 接入向导」（或「🌐 多协议通道」）连好接入端，并在白名单私聊/群聊发一条消息验证 AI 正常响应且大群触发 `trafficGuard`。

---

## 进阶参考（按需查阅）

- Windows 独立本地小号隔离与复杂防火墙/代理方案：[`../docs/guides/ADVANCED_ISOLATION.md`](../docs/guides/ADVANCED_ISOLATION.md)
- 无损在线更新与 `.zip` 离线包导入：`npm run update:check` / `npm run update` 或控制台「📦 无损代码升级」面板。

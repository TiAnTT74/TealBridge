# TealBridge（青桥）· AI Agent 协作与安全规范

当用户将本仓库目录、压缩包（`.zip`）或仅把 GitHub 仓库链接交给 Antigravity / DSH / Cursor 等 AI Agent 执行安装、老版本升级、排错或二次开发时，请严格遵守以下规则：

0. **新老用户自识别与零基础一键接管协议（当用户只扔给你链接或压缩包时必须执行）**：
   - **先辨认新老用户（绝不盲目覆盖老目录）**：
     - 若用户递来的是 `.zip` 压缩包，先解压到一个**全新的独立目录**；先向用户确认一句（并主动查看同级/用户提供的旧路径）：**是全新安装，还是之前用过 V0.3~V0.7（旧版大肥鱼/天青/哈基米）或 V1.0.x 需要无损升级？**
     - **情况 A（已是 `V1.0.x` 分离架构）**：
       - 未魔改官方源码：停服务后，`git clone` 安装优先用 `git pull` + `npm install`；压缩包安装优先运行新版脚本 `pwsh -File <新包目录>\tools\upgrade-tealbridge.ps1 -Action Upgrade -PackageDir <新包目录> -TargetDir <旧TealBridge根目录>`（自动即时构建校验清单、清理 V1 幽灵文件并保留 `data/`、`settings.json` 与 `ui.custom.html`；⚠️ 若旧安装路径或 `%TEMP%` 含 `data/logs/state/.bak`，v1.0.4 首次升级严禁使用旧版在线更新器，必须走此离线脚本）。
       - **魔改过官方源码**：务必先读 [`docs/V2.0.0升级与魔改迁移指南.md`](docs/V2.0.0升级与魔改迁移指南.md) 的「V2.0.0 五大文件搬家对照表」（`bridge.js / system-routes.js / message-pipeline.js / client/server.mjs / client/ui.html` 已合并至 `packages/core/`），严禁把旧版 1 万行 `bridge.js` 直接覆盖新版薄入口或丢弃用户魔改。
     - **情况 B（`V0.3 ~ V0.7` 旧版混放结构）**：**严禁覆盖旧目录**！先检查本机是否开过独立账户隔离（如计划任务 `Hakimi-Bridge` / `TianQing-Bridge` + `HakimiBot`）：**若原版已开启隔离，严禁因当前会话无管理员权限就用主人桌面账号直接启动 `3100` 顶替运行（会误烧主人主号额度并导致旧会话 `conversation not found`）**。严格按 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md) 在新目录补环境并迁移旧 `bridge/` 下的 `config.json`、`state/`、`roles/`、`audio/` 至新版 `DATA_DIR`，然后拉起 `3199` 面板引导用户点「迁移旧隔离 / 账户隔离」填入原隔离用户名（向导问是否重登时输 `n` 跳过即可保留原登录与会话）！
     - **情况 C（全新安装）**：按下方环境补齐与启动步骤一气呵成跑通。
   - **禁止**因为系统缺少 `node`、`npm` 或 `git` 就直接中断并让小白用户自己折腾；Agent 应先替用户把前置环境补齐再继续。
   - **Node.js `>= 22.13.0` 检查与自动安装**：先执行 `node -v`。若未安装或低于 `22.13.0`：
     - Windows：执行 `winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements`；安装后**立即在当前 PowerShell 刷新 `PATH`**（`$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')`），再复核 `node -v`；若无 `winget` 则引导去 `https://nodejs.org/` 下载 LTS 安装包。
     - macOS / Linux：使用 `brew install node@22` 或 `nvm install 22` / `fnm install 22`。
   - **Git 检查与免 Git 兜底**：若用户只给了链接且尚未下载代码，先查 `git --version`；有 Git 用 `git clone https://github.com/TiAnTT74/TealBridge.git`；**无 Git 时无需强迫用户先装 Git**，可直接用 PowerShell（`Invoke-WebRequest ...archive/refs/heads/main.zip` + `Expand-Archive`）或 `curl` + `unzip` 拉取并解压（如确需 Git 亦可 `winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements` 后刷新 `PATH`）。
   - **自动选分支、装依赖、拉面板**：WorkBuddy / DSH 环境优先 `pure-dsh/`，其余（Antigravity / 通用 API Key / 本地 Ollama）默认 `pure-agy/`；执行 `npm install`、`npm test` 及 `npm run install:plugin`（`pure-agy`）或 `npm run setup:dsh`（`pure-dsh`）；Windows 运行 `<branch>\client\start-client.bat`（跨平台运行 `npm run start:agy` / `start:dsh` + `node <branch>/client/server.mjs`），最后用大白话向用户确认模型路线、QQ 协议端与白名单（迁移老用户则验收旧记忆与收发）。
1. **按需选择分支，禁止跨目录混改**：
   - `packages/core/`：共享 Monorepo 核心 workspace（`@tealbridge/core`，包含统一共享主引擎 `bridge/src/bridge-core.js`、`message-pipeline.js`、`api/routes/system-routes.js`、`client/server-core.mjs`、`client/ui.html` 与公共模块），由根 `package.json` 的 npm workspaces 统一挂载，改后需回归两套分支；双端 `src/bridge.js` 与 `client/server.mjs` 为极简薄入口，`public/console.html` 为分支独立控制台。
   - `pure-agy/`（`@tealbridge/pure-agy`）：仅 Antigravity CLI；工作区在 `pure-agy/agy-workspace/`，安全钩子在 `.agents/scripts/pre-tool-guard.mjs`，MCP `onebot-safe` 指向 `packages/core/bridge/src/mcp-onebot-safe.js`（启动时由 `antigravity-cli.js` 自动写入工作区/沙箱的 `mcp_config.json`；`hakimi-qq*` 目录名仅为历史升级兼容保留）。
   - `pure-dsh/`（`@tealbridge/pure-dsh`）：仅 DeepSeek Harness (WorkBuddy CN)；MCP 由 `pure-dsh/bridge/scripts/setup-dsh.mjs`（可在 `pure-dsh/bridge` 运行 `npm run setup:dsh`）管理（`mcp-onebot`、`mcp-onebot-host`、`mcp-web-search-safe`）。修改 `dsh/agent-presets/<name>/agent.cordis.yml` 后必须运行 `node scripts/build-agent-preset-patches.mjs` 同步产物。
   - `dual-dsh-agy/`：仅双端混跑文档指南。
   - `docs/archive/`：仅历史内部版本（V0.3–V0.5）归档参考，**禁止 AI Agent 按归档文件执行部署**；老版本升级请看 `docs/guides/MIGRATION_FROM_LEGACY.md`。
2. **代码与用户数据严格分离（`src/runtime-paths.js`）**：
   - **代码根目录 `CODE_ROOT`**：`<branch>/bridge/`（静态网页 `public/`、资产 `assets/`、代码 `src/`、`scripts/`、`dsh/`）。
   - **可写数据目录 `DATA_DIR`**：默认 `<branch>/data/`（可通过 `TEALBRIDGE_DATA_DIR` / `HAKIMI_DATA_DIR` 环境变量或 `node scripts/set-datadir.mjs` 重定向）。`config.json`、`state/`、`roles/`、`data/`、`audio/` 一律落在 `DATA_DIR`，**严禁**把真实令牌或隐私状态写入 `bridge/` 源码树。
3. **`loadConfig()` 显式白名单铁律**：
   - `packages/core/bridge/src/bridge-core.js` 的 `loadConfig()` 采用显式逐字段登记。凡是在 `config.json` 新增顶级字段，必须在 `loadConfig()` 中同步登记，否则运行期静默失效并在 `health.js` 告警。
4. **控制台 `section[data-page]` 首行铁律**：
   - 在 `bridge/public/console.html` 新增 `<section data-page="...">` 时，第一个子标签必须是 `<h2>...</h2>`。
5. **`.bat` 批处理纯 ASCII**：
   - 任何 `.bat` 文件只能包含 ASCII / 英文字符，避免 Windows GBK/UTF-8 编码错乱。
6. **无外部专有 QQ SDK**：
   - 禁止重新引入 `@snowluma/sdk`、`@snowluma/mcp` 或任何 `postinstall` 原生补丁；所有 QQ 协议扩展经由 `src/onebot-client.js` 标准 OneBot v11 封装并在扩展动作（如 `fetch_custom_face_detail`、`fetch_ptt_text`）缺失时优雅降级。
7. **修改后必跑验证与文档协作约定**：
   - 在仓库根目录（推荐一次性跑全量 Monorepo 测试与脱敏扫描）或对应分支 `bridge/` 下运行：
     ```powershell
     npm test
     npm run privacy-scan
     ```
   - **文档先读后改与演进约定**：动工前先查阅当前分支 `docs/` 下已有文档（`pure-dsh/` 含模块化 `docs/<模块>/白皮书.md` 与 `交接.md`，`pure-agy/` 含 `docs/00-总览.md` 等说明）；凡修改代码、配置或新增功能，**务必同步更新或新建对应模块文档与交接记录**（若客户端「文档 → 检查同步」提示红灯，说明代码改动尚未补充交接记录，请主动补齐，不要靠人工提醒）。

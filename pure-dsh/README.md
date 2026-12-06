# TealBridge（青桥）· 纯 DSH（WorkBuddy 国内版）QQ AI 助手 V1.0

> **懒人最快用法**：没装 Node.js / Git 也不用自己配，直接把仓库链接扔给 WorkBuddy / AI 助手，它会按根目录 [`../AGENTS.md`](../AGENTS.md) 全自动安装环境并拉起控制面板。
>
> **快速上手（桥接侧约 5 分钟跑通；不含自备 QQ 协议端安装与账号准备，该步通常需 15~30 分钟）**：
> 1. **环境前置**：安装 **Node.js >= 22.13**、登录 **DSH 客户端（WorkBuddy 国内版）**（并在「DSH 设置 → WorkBuddy → 国内版 → 模型列表」给默认模型 `deepseek-v4.1-flash` 勾上 **图片** 复选框，否则 QQ 发图模型看不到），并选好 QQ 接入方式（建议使用专用 QQ 小号）：
>    - **无头/多平台端（推荐）**：活跃维护的 **Lagrange.OneBot**（`github.com/LagrangeDev`） / **LuckyLilliaBot**（`github.com/LuckyLilliaDev`）、**Satori v1**，或免框架 **腾讯官方 QQ Bot**（`q.qq.com`，账号状态以平台规则为准）；
>    - **Windows 桌面端**：部分社区用户反馈 **SnowLuma** 在桌面端较为可用，但**须自行寻找并搭配对应历史旧版桌面 QQ 客户端**（关闭自动更新）；原 `NapNeko/NapCatQQ` 已归档停更仅兼容旧包。
> 2. **安装与注册 MCP**（在仓库根目录执行）：
>    ```bash
>    npm install && npm test
>    npm run setup:dsh
>    ```
>    **首次执行 `setup:dsh` 后请重启一次 WorkBuddy 客户端**使其加载 Preset 与三个安全 MCP。
> 3. **启动使用**（在仓库根目录执行）：
>    ```bash
>    npm run start:dsh        # 控制台 http://127.0.0.1:3100（口令在 pure-dsh/data/state/console-token）
>    ```
>    Windows 可运行 [`client/start-client.bat`](client/start-client.bat) 打开桌面控制面板（`http://127.0.0.1:3199`；非 Windows 可执行 `node pure-dsh/client/server.mjs`）。也可让 DSH AI 阅读 [`AGENTS.md`](AGENTS.md) 与根目录 [`../AGENTS.md`](../AGENTS.md) 协助配白名单。
>    - 注意：`pure-dsh` 与 `pure-agy` 默认均使用 `3100`/`3199` 端口，若两套并跑请先修改其中一个的 `consolePort` 与 `TQ_CLIENT_PORT`。

---

## 本分支预设特性

- **引擎路线**：纯 DSH（WorkBuddy 国内版 `workbuddy`）驱动，**无需安装 Antigravity，也无需系统代理**；默认模型 **`deepseek-v4.1-flash`**（`low` 思考），同时内置默认关闭的 **通用 OpenAI / DeepSeek API Key 直连**。
- **代码/数据物理分离**：所有运行期 `config.json`、记忆库、`roles/` 与状态均写入 **`pure-dsh/data/`**（`DATA_DIR`），不污染 `bridge/` 源码树。
- **多协议、安全与可插拔记忆**：完整支持 **OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS**，内置 `allowAllWhenEmpty: false`、`qq-tool-restrict.mjs` 应用层拦截、大群防高频 `@` 熔断、0-Token 沉默判官（默认 `shadow`）、BM25 + SQLite FTS5 免 Ollama 记忆及 `builtin` / `external-http` / `hybrid-append` 可插拔记忆插座，配套 **28 项安全回归测试（全仓双工作区合计 56 次通过）**。

---

## 目录结构

- [`AGENTS.md`](AGENTS.md)：纯 DSH 分支入口说明与开发文档规范
- [`bridge/`](bridge/)：桥接服务入口（`src/bridge.js`）与 DSH Preset 模板（`dsh/`）
- [`packages/core/`](../packages/core/)：共享内核模块、3 套内置角色模板（[`roles/`](../packages/core/bridge/roles/)）与自检测试
- [`client/`](client/)：桌面控制面板（`3199` 端口，含 [`start-client.bat`](client/start-client.bat) / [`stop-client.bat`](client/stop-client.bat) / [`open-client.vbs`](client/open-client.vbs)）
- [`check-dsh-workbuddy.ps1`](check-dsh-workbuddy.ps1)：Windows 下 `workbuddy` 环境与插件版本自检脚本
- [`docs/`](docs/)：模块化开发白皮书与交接记录（[`00-总项目白皮书.md`](docs/00-总项目白皮书.md)）

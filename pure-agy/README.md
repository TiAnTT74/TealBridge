# TealBridge（青桥）· `pure-agy`（Antigravity / 通用 API 路线）V1.0

> **懒人最快用法**：没装 Node.js / Git 也不用自己配，直接把仓库链接扔给 Antigravity / AI 助手，它会按根目录 [`../AGENTS.md`](../AGENTS.md) 全自动安装环境并拉起控制面板。
>
> **快速上手（桥接侧约 5 分钟跑通；不含自备 QQ 协议端安装与小号准备，该步通常需 15~30 分钟）**：
> 1. **环境前置**：安装 **Node.js >= 22.13**；准备 QQ 协议端（推荐无头 **Lagrange.OneBot** / **LuckyLilliaBot**、**Satori v1**，或免框架 **腾讯官方 QQ Bot**；若使用闭源 **SnowLuma**，须自行备妥匹配的历史旧版桌面 QQ 客户端；`NapNeko/NapCatQQ` 已归档停更仅兼容旧包）。
> 2. **安装依赖与可选插件**（在仓库根目录执行）：
>    ```bash
>    npm install && npm test
>    npm run install:plugin   # 可选：注册 Antigravity 侧栏控制台与懒人 MCP，不写全局阻断 Hook
>    ```
> 3. **启动使用**（在仓库根目录执行）：
>    ```bash
>    npm run start:agy        # 全平台启动控制台 http://127.0.0.1:3100（口令在 pure-agy/data/state/console-token）
>    ```
>    Windows 可选运行 `pure-agy\client\start-client.bat` 打开桌面面板 `http://127.0.0.1:3199`（macOS/Linux 可执行 `node pure-agy/client/server.mjs`）；或直接按 [`AGENT一键部署指南.md`](AGENT一键部署指南.md) 让 Antigravity 全自动引导完成部署。

---

## 本分支预设特性

- **多种大脑路线自由切换**：
  - **Antigravity CLI 无头接管**：支持按会话自动池化常驻、代理自动探测（控制台「🔍 自动探测可用代理」免开系统代理/TUN）、Windows 本地账户凭据隔离；
  - **Antigravity 客户端直连（懒人模式）** 与 **通用 OpenAI / DeepSeek / 本地 Ollama API Key 直连**（默认关闭）。
- **严格隔离护栏**：运行期 `config.json`、`state/`、记忆库与人设卡统一写入 `pure-agy/data/`（`DATA_DIR`）；`agy-workspace/` 沙箱通过 `pre-tool-guard.mjs` 做应用层工具枚举与路径越界拦截。
- **多协议 + 可插拔记忆**：支持 **OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS**，内置 BM25 + SQLite 记忆及 `builtin` / `external-http` / `hybrid-append` 可插拔记忆插座，配套 **28 项安全回归测试（双工作区合计执行 56 次通过）**。

---

## 入口文档与目录结构

- [`你看的 README，另一个给Antigravity看.md`](%E4%BD%A0%E7%9C%8B%E7%9A%84%20README%EF%BC%8C%E5%8F%A6%E4%B8%80%E4%B8%AA%E7%BB%99Antigravity看.md)：极简 3 步人类上手说明
- [`AGENT一键部署指南.md`](AGENT一键部署指南.md)：交给 Antigravity 全自动执行的一键部署剧本
- [`bridge/`](bridge/)：`pure-agy` 桥接入口（`src/bridge.js`）、`npm run install:plugin` 脚本与控制台前端
- [`client/`](client/)：桌面控制面板（`3199` 端口，Windows 含 `start-client.bat` / `stop-client.bat`，跨平台可 `node client/server.mjs`）
- [`agy-workspace/`](agy-workspace/)：Antigravity CLI 专用隔离工作区模板（含人设约束与 QQ MCP 沙箱钩子）
- [`packages/core/`](../packages/core/)：共享内核引擎与 3 套内置角色模板（[`roles/`](../packages/core/bridge/roles/)）
- [`docs/`](docs/)：架构说明与开发文档（[`00-总览.md`](docs/00-%E6%80%BB%E8%A7%88.md)）

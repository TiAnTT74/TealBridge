# TealBridge（青桥）· `pure-agy`（Antigravity CLI / 通用 API 路线）`V1.0`

> **快速上手（5 分钟跑通）**：
> 1. **环境前置**：安装 **Node.js >= 22.13**；准备一个 QQ 协议接入端（推荐活跃维护的无头 **Lagrange.OneBot** / **LuckyLilliaBot**、**Satori v1**，或免框架 **腾讯官方 QQ Bot**；若在 Windows 桌面端使用 **SnowLuma**，须自行寻找并搭配对应历史旧版桌面 QQ 客户端；注：原 `NapNeko/NapCatQQ` 已归档停更）。
> 2. **注册插件与依赖验证**：在仓库根目录执行 `npm install && npm test`，再进入 `pure-agy/bridge` 运行 `npm run install:plugin` 注册 Antigravity 原生侧栏插件与懒人模式 `onebot-safe` MCP（注册后重载一次 Antigravity 窗口）。
> 3. **启动使用**：运行 `npm start`（控制台 `http://127.0.0.1:3100`）或运行 Windows 桌面控制面板 [`client/start-client.bat`](client/start-client.bat)（`http://127.0.0.1:3199`）；也可以直接打开仓库，按 [`AGENT一键部署指南.md`](AGENT一键部署指南.md) 让 Antigravity 全自动引导完成代理探测、小号隔离与白名单配置。

---

## 本分支预设特性

- **多种大脑路线自由切换**：
  - **Antigravity CLI 无头接管**：支持按会话自动池化常驻、代理自动探测（控制台「🔍 自动探测可用代理」免开系统代理/TUN）、Windows 本地账户凭据隔离；
  - **Antigravity 客户端直连（懒人模式）** 与 **通用 OpenAI / DeepSeek API Key 直连**（默认关闭，支持兼容 OpenAI 协议的任意服务或本地 Ollama）。
- **严格隔离护栏**：运行期 `config.json`、`state/`、记忆库与人设卡统一写入 `pure-agy/data/`（`DATA_DIR`）；`agy-workspace/` 沙箱通过 `pre-tool-guard.mjs` 白名单阻断越权读盘与命令执行。
- **多协议 + 可插拔记忆**：支持 **OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS**，内置 BM25 + SQLite 记忆及 `builtin` / `external-http` / `hybrid-append` 可插拔记忆框架插座。

---

## 入口文档与目录结构

- [`你看的 README，另一个给Antigravity看.md`](%E4%BD%A0%E7%9C%8B%E7%9A%84%20README%EF%BC%8C%E5%8F%A6%E4%B8%80%E4%B8%AA%E7%BB%99Antigravity看.md)：极简 3 步人类上手说明
- [`AGENT一键部署指南.md`](AGENT一键部署指南.md)：交给 Antigravity 全自动执行的一键部署剧本
- [`bridge/`](bridge/)：`pure-agy` 桥接入口（`src/bridge.js`）、`npm run install:plugin` 脚本与控制台前端
- [`client/`](client/)：Windows 桌面控制面板（`3199` 端口，含 `start-client.bat` / `stop-client.bat`）
- [`agy-workspace/`](agy-workspace/)：Antigravity CLI 专用隔离工作区模板（含人设约束与 QQ MCP 沙箱钩子）
- [`packages/core/`](../packages/core/)：共享内核引擎、内置角色模板（[`roles/`](../packages/core/bridge/roles/)）与 27 项安全回归测试
- [`docs/`](docs/)：架构说明与开发文档（[`00-总览.md`](docs/00-%E6%80%BB%E8%A7%88.md)）

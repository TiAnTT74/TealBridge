# TealBridge（青桥）· 纯 DSH（WorkBuddy 国内版）QQ AI 助手 `V1.0`

> **快速上手（5 分钟跑通）**：
> 1. **环境前置**：安装 **Node.js >= 22.13**、**DSH 客户端（WorkBuddy 国内版）**，并选好 QQ 接入方式：
>    - **Windows 桌面端**：**SnowLuma** 在桌面端长期较稳，但**必须自行寻找并搭配对应历史旧版本桌面 QQ 客户端**（关闭自动更新）；
>    - **不想找旧版 QQ**：推荐活跃维护的无头/多平台端（**Lagrange.OneBot** `github.com/LagrangeDev` / **LuckyLilliaBot** `github.com/LuckyLilliaDev`）、**Satori v1**，或免框架 **腾讯官方 QQ Bot**；注：原 `NapNeko/NapCatQQ` 已归档停更，仅限手里已有旧包/镜像兼容。
> 2. **安装与注册 MCP**：在仓库根目录执行 `npm install && npm test` 后，在当前目录进入 `bridge/` 执行 `npm run setup:dsh` 注册 WorkBuddy Preset 与 MCP；**首次注册后请重启一次 WorkBuddy 客户端**使其加载配置。
> 3. **启动使用**：运行 `npm start`（控制台 `http://127.0.0.1:3100`）或双击 [`client/start-client.bat`](client/start-client.bat) 打开桌面控制面板（`http://127.0.0.1:3199`）。也可直接让 DSH AI 阅读 [`AGENTS.md`](AGENTS.md) 与根目录 [`../AGENTS.md`](../AGENTS.md) 协助完成白名单与接入配置。

---

## 本分支预设特性

- **引擎路线**：纯 DSH（WorkBuddy 国内版 `workbuddy`）驱动，**无需安装 Antigravity，也无需系统代理**；默认模型 **`deepseek-v4.1-flash`**（`low` 思考），同时内置默认关闭的 **通用 OpenAI / DeepSeek API Key 直连**。
- **代码/数据物理分离**：所有运行期 `config.json`、记忆库、`roles/` 与状态均写入 **`pure-dsh/data/`**（`DATA_DIR`），不污染 `bridge/` 源码与 Git 工作树。
- **多协议与安全护盾**：完整支持 **OneBot v11 / Satori v1 / 腾讯官方 QQ Bot OpenAPI v2 / 通用 Webhook & WS**，内置 `allowAllWhenEmpty: false`、大群防高频 `@` 熔断、0-Token 沉默判官（默认 `shadow`）、BM25 + SQLite FTS5 免 Ollama 记忆。

---

## 目录结构

- [`AGENTS.md`](AGENTS.md)：纯 DSH 分支入口说明与开发文档规范
- [`bridge/`](bridge/)：桥接服务入口（`src/bridge.js`）与 DSH Preset 模板（`dsh/`）
- [`packages/core/`](../packages/core/)：共享内核模块、内置角色模板（[`roles/`](../packages/core/bridge/roles/)）与自检测试
- [`client/`](client/)：桌面控制面板（`3199` 端口，含 [`start-client.bat`](client/start-client.bat) / [`stop-client.bat`](client/stop-client.bat) / [`open-client.vbs`](client/open-client.vbs)）
- [`check-dsh-workbuddy.ps1`](check-dsh-workbuddy.ps1)：Windows 下 `workbuddy` 环境与插件版本自检脚本
- [`docs/`](docs/)：模块化开发白皮书与交接记录（[`00-总项目白皮书.md`](docs/00-总项目白皮书.md)）

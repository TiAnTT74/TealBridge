# TealBridge · 青桥（QQ AI 陪伴与多协议 Agent 桥接底座） V1.0

<p align="center">
  <img src="docs/images/hero-banner.png" alt="TealBridge · 青桥" width="280" />
</p>

> 非商业源码可用（`PolyForm-Noncommercial-1.0.0`）：把 AI 大脑（Antigravity / WorkBuddy / 通用 API Key / 本地 Ollama）安全接入 QQ 群与私聊，自带**三步接入向导、大群防 `@` 熔断、应用层权限隔离与轻量长期记忆**。  
> **与传统 QQ 机器人框架的区别**：Koishi / NoneBot2 偏插件脚本开发，TealBridge 专注把「大模型 Agent（CLI 工具调用 / MCP / 记忆 / 社交仿真）」开箱即用安全放进真实 QQ 群。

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

### 1. 克隆仓库、安装依赖与离线自检

推荐在仓库根目录一次性安装 Monorepo 共享依赖并运行验证（`packages/core/bridge/scripts/test-open-starter.mjs` 内的 **28 项安全与功能回归**会在 `pure-agy` 和 `pure-dsh` 两个工作区各完整执行一遍，合计 56 次通过）：

```bash
git clone https://github.com/TiAnTT74/TealBridge.git
cd TealBridge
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

> **提示**：`pure-agy` 与 `pure-dsh` 默认都监听 `3100`（控制台）和 `3199`（桌面面板），不要同时启动两个分支；如需并跑请在 `DATA_DIR/config.json` 修改 `consolePort` 或设置环境变量 `TQ_CLIENT_PORT`。

<details>
<summary>Windows / 跨平台启动桌面控制面板（<code>3199</code>，可选，支持免输口令内嵌控制台）</summary>

- **Windows**：双击或运行 `pure-agy\client\start-client.bat`（或 `pure-dsh\client\start-client.bat`），后台无窗启动可用 `open-client.vbs`。
- **macOS / Linux / 命令行**：直接在仓库根目录运行 `node pure-agy/client/server.mjs`（或 `node pure-dsh/client/server.mjs`），然后浏览器访问 `http://127.0.0.1:3199`。

</details>

首次启动时，`packages/core/bridge/src/runtime-paths.js` 会把可写配置、记忆与角色卡隔离初始化到 `DATA_DIR`（默认 `<branch>/data/`，可用 `node packages/core/bridge/scripts/set-datadir.mjs <路径> --migrate` 迁移）：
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

```bash
cd pure-agy/bridge   # 或 pure-dsh/bridge
npm run update:check
npm run update
```

自定义第三方镜像域名必须同时在 `DATA_DIR/config.json` 的 `updater` 段显式填写 `"allowedHosts": [...]` 与 `"expectedSha256": "<sha256>"`；也可在控制台直接上传 `.zip` / `.tar.gz` 更新包（纯 Node UTF-8 解压，校验失败自动回滚）。

### 2. V0.3 ~ V0.7 老用户迁移指南

请勿直接用新版代码覆盖老目录；按 [`docs/guides/MIGRATION_FROM_LEGACY.md`](docs/guides/MIGRATION_FROM_LEGACY.md) 4 步将旧 `config.json` / `state/` / `roles/` / `audio/` 迁移进新分支 `data/`，原有记忆与白名单完整保留。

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
<summary><strong>3. 桌面客户端控制面板</strong>（主进程管理、服务看护与模块模型概览）</summary>

![桌面客户端控制面板](docs/images/client-services.png)

</details>

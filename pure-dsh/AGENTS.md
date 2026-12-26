# TealBridge（青桥 · 纯 DSH + WorkBuddy 国内版）· 套件内入口说明

> **请直接遵循上一级根目录的 [`../AGENTS.md`](../AGENTS.md) 执行全部协作规范！当前版本：`V2.0.0`。**
> **V1.0.x 升级 / 魔改合并必读**：`bridge.js / system-routes.js / message-pipeline.js / client/server.mjs / client/ui.html` 已在 V2.0.0 合并至 `../packages/core/`，合并前请先读 [`../docs/V2.0.0升级与魔改迁移指南.md`](../docs/V2.0.0升级与魔改迁移指南.md)。
> 1. **双工作区隔离**：日常维护/改代码与更新文档请留在项目源码目录；QQ 机器人对话与学习任务请新建独立目录（如 `../bot-workspace`）并写入可写数据目录 `pure-dsh/data/config.json`（`DATA_DIR/config.json`）的 `sessionCwd` 字段，不要和源码树混在一起。
> 2. **模型引擎**：固定使用 `workbuddy`（WorkBuddy 国内版）+ `deepseek-v4.1-flash`（部署阶段用 `high` 思考，日常聊天用 `low` 思考，严禁设为 `off` 或 `workbuddy-global`）。也可按需在控制台开启标准 `openaiCompat`（API Key 直连）。
> 3. **部署初始化**：在仓库根目录执行 `npm install` 后，进入 `pure-dsh/bridge` 执行 `npm run setup:dsh` 自动注册 DSH Preset 与三个安全 MCP（首次注册后需重启一次 WorkBuddy 生效）。
> 4. **默认角色预设**：`../packages/core/bridge/roles/哈基米-默认模板.md`（实际运行期拷贝/编辑至 `data/roles/`，若用户改了自定义名字/人设，同步重命名并更新 `data/config.json` 中的 `roleCard`）。
> 5. **安全默认规则**：二代仿真预设 `qq-chat-v2`、`crossMemory`（群聊动态流入私聊）默认开启、群聊无人说话主动开口默认关闭、`allowAllWhenEmpty: false`、`maxWakePerHour: 15`。

## 模块文档与日常维护红线（每次改代码必做）

- **改前先读**：动工前先看 [`./docs/00-总项目白皮书.md`](./docs/00-总项目白皮书.md) 及受影响模块的 `docs/<模块>/白皮书.md`、`交接.md`（目录：`01-桥接`、`02-社交仿真`、`03-记忆`、`04-心智`、`09-客户端`）。
- **改后主动更新（无需用户提醒）**：凡修改 `bridge/` 或 `client/` 下的源码、配置、脚本，必须在结束任务前主动在对应模块 `docs/<模块>/交接.md` **最顶部**追加一节（改了什么 / 为什么 / 验证边界 / 下一步）；若新增功能、改端口/接口或改默认策略，同步更新 `白皮书.md`，并可在客户端「文档」页确认文档同步状态。

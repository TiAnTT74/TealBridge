# TealBridge（青桥 · Pure AGY 版）· Agent 入口规范

> **请务必保留完整仓库根目录**（本分支依赖上层 `../packages/core/` 共享核心，无法把 `pure-agy/` 单独拆出独立运行），并优先配合根目录 [`../AGENTS.md`](../AGENTS.md) 执行部署或升级：

1. **若用户是从零全新部署**：完整阅读并严格按 [`./AGENT一键部署指南.md`](./AGENT一键部署指南.md) 执行（`node >= 22.13`、默认极简 3 步开箱、问清配置项、未通过实测不得宣称完成）。
2. **若用户电脑已有 V1.0.x（尤其是魔改过源码）需要升级到 V2.0.0**：先读 [`../docs/V2.0.0升级与魔改迁移指南.md`](../docs/V2.0.0升级与魔改迁移指南.md) 的「五大文件搬家对照表」（`bridge.js / system-routes.js / message-pipeline.js / client/server.mjs / client/ui.html` 已合并进 `packages/core/`），严禁误把旧 1 万行 `bridge.js` 覆回薄入口或丢弃用户魔改。
3. **若用户电脑已有 V0.3 ~ V0.7 老版本需要升级**：完整阅读并严格按 [`../docs/guides/MIGRATION_FROM_LEGACY.md`](../docs/guides/MIGRATION_FROM_LEGACY.md) 执行（新目录装精简依赖 + 无损搬迁旧 `config.json`、`state/`、`roles/`、`audio/` 到 `data/`，严禁丢失用户资产）。
4. **架构约定**：本分支已彻底剥离 `@snowluma/*`，通过 `../packages/core/bridge/src/bridge-core.js`、原生标准 OneBot v11（`../packages/core/bridge/src/onebot-client.js`）与 `../packages/core/bridge/src/mcp-onebot-safe.js` 运行，支持可插拔多协议渠道、`traffic-guard` 大群防风控与 `silence-judge` 沉默判官。
5. **文档先读后改与同步校验规范（无需用户提醒）**：
   - 改动源码或配置前，先阅读 [`./docs/`](./docs/) 下对应模块的 `白皮书.md` 与 `交接.md`（已按客户端「检查同步」对齐分栏：`01-桥接`、`02-社交仿真`、`03-记忆`、`04-心智`、`09-客户端`，以及 `00-总览.md`）。
   - 改动代码、配置、界面或脚本后，必须在对应模块 `docs/<模块>/交接.md` **最顶部**追加一条交接记录（改了什么 / 为什么 / 验证范围 / 下一步）；若新增功能或变更接口/配置字段，同步更新 `白皮书.md`。
   - 改完后可调用桌面客户端「文档 → 检查同步」（`GET /client/api/docs-check`）确认全绿无漏记。

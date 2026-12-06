# NOTICE

本文件说明 **TealBridge（青桥）** QQ Bridge（下称「本软件」）的著作权归属、非商业源码可用许可（PolyForm Noncommercial 1.0.0）与第三方组件声明。
完整许可条款以仓库根目录的 [`LICENSE`](LICENSE) 为准。

---

## 一、著作权与许可

- 基础架构与核心代码著作权由 **Derpyu520 and TealBridge contributors** 享有（GitHub 维护仓库与发布主页：[`https://github.com/TiAnTT74/TealBridge`](https://github.com/TiAnTT74/TealBridge)，`Derpyu520` 为仓库作者 `TiAnTT74` 的历史开发署名）。
- 本软件整体依据 **PolyForm Noncommercial License 1.0.0**（`PolyForm-Noncommercial-1.0.0`）授权，仅限非商业目的（个人学习、研究、实验、业余爱好及非商业机构使用），**禁止任何形式的商业售卖、付费代搭或托管服务**。
- 依据许可要求保留声明：
  > Copyright 2026 Derpyu520 and TealBridge contributors

---

## 二、已彻底移除的专有组件声明

本公开发布版已**完全剥离** `@snowluma/sdk`、`@snowluma/mcp`、`ws`（改为 Node.js 原生 RFC 6455 实现）以及所有 `postinstall` 原生补丁脚本：
- 仓库不包含任何第三方 QQ 客户端闭源二进制、DLL 注入模块或未公开协议实现。
- OneBot v11 通信协议由 `packages/core/bridge/src/onebot-client.js` 基于 Node.js 标准库（`node:http`、`node:net`、`node:crypto`）按照公开的 OneBot v11 规范独立实现，适配 Lagrange.OneBot、LuckyLilliaBot、SnowLuma、NapCatQQ 等兼容实现。

---

## 三、协议规范参考与运行时开源依赖致谢

### 协议规范参考（核心适配器均为独立 clean-room 实现）
- **OneBot v11**（`github.com/botuniverse/onebot-11`）— `packages/core/bridge/src/onebot-client.js` 标准通信实现参考
- **Satori Protocol v1**（`github.com/satorijs/satori`）— `packages/core/bridge/src/channel-adapter.js` Satori 双向网关实现参考
- **QQ Bot OpenAPI v2**（`bot.q.qq.com/wiki`）— `packages/core/bridge/src/channel-adapter.js` Ed25519 Challenge/验签与 OpenAPI v2 实现参考

### 开源组件与思路致谢
- `@modelcontextprotocol/sdk` (MIT) — MCP 本地安全服务协议通信
- `js-yaml` (MIT) — DSH Preset YAML 规则与提示词配置解析
- `zod` (MIT) — MCP 工具入参 Schema 校验
- `thawline/dsh-memewiki` (MIT) — 梗百科与自然语言记忆检索引擎理念参考
- `Agent Chat` 桌面多渠道会话交互思路参考
- `pure-dsh/` 可选兼容组件：`@deepseek-ai/dsh-host-apiproxy`、`@deepseek-ai/schemastery`（随 DSH 本地工作流使用）

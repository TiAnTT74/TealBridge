# 01 · 桥接与 OneBot 接入

- **主入口**：`pure-agy/bridge/src/bridge.js`（装配共享内核与 Antigravity CLI 调度）
- **CLI 引擎**：`pure-agy/bridge/src/antigravity-cli.js`
- **OneBot 自动发现与标准网关**：`../../packages/core/bridge/src/onebot-client.js` 与 `onebot-conn.js`（零私有 SDK、零构建补丁，原生支持 OneBot v11 反向/正向 WS、Satori v1、官方 QQ Bot OpenAPI 与通用 Webhook，可扫描本机 Lagrange / LuckyLilliaBot / SnowLuma / OpenQQ 配置）
- **数据分离位置**：运行期配置文件为 **`pure-agy/data/config.json`**（即 `DATA_DIR/config.json`，`loadConfig()` 采用显式白名单枚举加载）
- **QQ 桌面端（仅限自行选用 SnowLuma 时）**：优先实测当前 QQ 是否正常；若出现“端口连通但收不到消息”，多为桌面 QQ 过新导致 Hook 失效，建议改用活跃的无头协议 **Lagrange.OneBot / LuckyLilliaBot**，或按兼容性换回 **`QQNT 9.9.36-53644`** 并关闭自动更新。

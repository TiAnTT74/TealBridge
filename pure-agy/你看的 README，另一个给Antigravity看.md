# TealBridge（青桥）· 极简上手说明

只需要自己做前 **2 步**，剩下的全部交给你的 **Antigravity** 自动完成：

1. **自备并登录 QQ 接入端（三选一）**
   - **方案 A（推荐无头纯协议）**：使用活跃维护的 **Lagrange.OneBot** 或 **LuckyLilliaBot** 扫码登录 QQ 小号，并在其 WebUI 开启反向 WebSocket（地址填 `ws://127.0.0.1:3100/onebot/v11/ws`）；优点是**不用折腾找旧版桌面 QQ**，也支持 macOS / Linux。
   - **方案 B（Windows 桌面端）**：如果你已自行备妥 **SnowLuma (`sl`)** 与对应的**历史旧版本桌面 QQ 客户端**（注意关闭 QQ 自动更新），打开登录 QQ 小号并确认其 OneBot HTTP (`3000`) / WebSocket (`3001`) 端口已开启。
   - **方案 C（官方零封号）**：在 `https://q.qq.com` 申请 QQ 官方机器人 `appId` + `clientSecret`，部署后直接在控制台「多协议通道」填写。
2. **登录 Antigravity（强烈建议用 Google 小号 + 配好代理）**
   - 强烈建议专门准备一个 **Google 小号** 喂给 QQ 助手，避免日常额度撞车或风控波及主力大号；且注意同一 Windows 用户下桌面端切号会顶掉 CLI 账号——如果你平时要用当前电脑的 Antigravity 桌面端切主力号写代码，部署时可直接选让 Antigravity 帮你配“独立 Windows 本地用户物理隔离”（代理端口不用重装）。
   - 若你平时需要本地代理软件（如 Clash / v2rayN），记住它的本地 **HTTP 代理端口**（常见如 `7890`、`7897`、`10809`），一会儿在控制台点 **「🔍 自动探测可用代理」** 或直接告诉 Antigravity，**不要把 QQ 流量走代理**。
3. **把整个仓库交给 Antigravity 一键部署**
   - 用 Antigravity 打开仓库根目录，直接发给它这句话：
     > **请严格按 `pure-agy/AGENT一键部署指南.md`，依次向我确认配置项后帮我一键部署并验证 TealBridge（青桥）。**

启动后：
- **桥接控制台 (`3100`)**：`cd pure-agy/bridge && npm start`（终端日志会输出带口令的本机访问地址，配置文件保存在 `pure-agy/data/config.json`）；
- **Windows 桌面控制面板 (`3199`)**：运行 [`client/start-client.bat`](client/start-client.bat) 访问 `http://127.0.0.1:3199` 即可一屏管理服务与白名单；以后想改机器人名字和说话风格，修改 `pure-agy/data/roles/` 下的人设模板（默认来自 [`packages/core/bridge/roles/哈基米-默认模板.md`](../packages/core/bridge/roles/%E5%93%88%E5%9F%BA%E7%B1%B3-%E9%BB%98%E8%AE%A4%E6%A8%A1%E6%9D%BF.md)）即可。

# TealBridge（青桥）安全基线与威胁模型

本文件说明 TealBridge 公开发布版（非商业源码可用，PolyForm-Noncommercial-1.0.0）QQ AI 桥接底座的安全边界、默认防御开关、漏洞披露方式以及发布前自检要求。

## 支持版本与漏洞反馈

| 版本 | 状态 | 说明 |
| :--- | :--- | :--- |
| `V1.0` (`main` 分支) | ✅ 活跃维护 | 接收全部安全补丁与回归校验 |
| `V0.3 ~ V0.7` 历史包 | ❌ 已停止维护 | 请按 `docs/guides/MIGRATION_FROM_LEGACY.md` 迁至 `V1.0` |

- **漏洞反馈渠道**：发现安全漏洞请勿直接发公开 Issue 暴露利用细节；请优先通过 GitHub **Private Vulnerability Reporting**（仓库页面 `Security -> Advisories -> Report a vulnerability`）提交，或联系维护者 `@TiAnTT74`。收到报告后将在 72 小时内确认并评估修复。

---

## 一、威胁模型与防线

| 威胁来源 | 风险场景 | 已落实的防线 |
| :--- | :--- | :--- |
| **大群刷屏 `@` 导致上游风控与额度耗尽** | 群友多人密集 `@` 机器人，造成个人 Google / AI 账号出现多用户共享高频自动化请求特征，引发 `429` 或异常流量封号风控 | `src/traffic-guard.js` 默认启用单人冷却/10分钟上限、单群唤醒冷却+合并+5分钟上限、全局排队错峰抖动与 `429/403/unusual traffic` 指数退避熔断（仅 `ownerQQ` 免疫）；控制台与 `allowAllWhenEmpty: false` 双重门禁 |
| **陌生群 / 陌生私聊骚扰与注入** | 任意群友 `@` 机器人诱导越权执行系统命令或套取主人信息 | `allowAllWhenEmpty: false` 默认全拒（OneBot / Satori / QQ Official / Generic 统一走白名单与 `deny.members`）；跨端共享记忆 `src/shared-memory.js` 按 `owner` vs `public` 在服务端物理隔离 |
| **提示词注入诱导越权调用工具** | 诱导模型调用 Shell、读写文件或跨群发消息 | 属于**应用层工具与路径边界拦截（非 OS 容器沙箱）**：`pure-agy` 由 `pre-tool-guard.mjs` 做 Fail-Closed 工具拦截（精确 37 个 QQ 工具枚举 + 严格 MCP Server 正则 + `realpathSync` 反逃逸 + 全路径参数字段校验）；`pure-dsh` 由 `qq-tool-restrict.mjs` 拦截非白名单工具；`openai-compat.js` 将系统 `key`/`token` 放在参数展开末尾防模型覆写 |
| **输出隐写与凭据外泄** | 模型回复被诱导拼接本机路径、Cookie/Token、全角/零宽/Base64 变形串 | `src/sensitive.js` 进行 NFKC + 零宽剥离 + 紧缩扫描 + 严格 Base64 往返解码；`redactKnownTokensOnly()` 支持精确与 12 字符片段脱敏 |
| **WebSocket / 客户端 CSRF 与代理越权** | 恶意网页跨站劫持 `ws-reverse` 或桌面端 `3199` 代理路由 | `onebot-client.js` 拦截带浏览器 `Origin` 的跨站 WS 升级（403）且禁止无口令非回环/反代转发接入；`generic-adapter.js` 拦截带浏览器 `Origin` 的跨站 WS 升级（403）且无 >=16 位 Bearer Token 一律 503/401 拒收；`client-http-guard.mjs` 强制缺失 `Host` 直接拒绝、写操作需同源 + 随机 `CLIENT_TOKEN`（`logs/.client-token`）、代理入口先截断路径再拦截 `%2e/%2f/%5c/%25/..` |
| **内网探测与供应链劫持 (SSRF / Updater)** | 诱导下载器或自更新器访问 `127.0.0.1`、元数据 IP、DNS Rebinding 或非受信任域名 | `safe-fetch.js` 与 `self-updater.js` 强制 HTTPS、默认仅信任 GitHub 官方域名（自定义域名须显式加入 `updater.allowedHosts` + 提供 `expectedSha256`）、`redirect: 'manual'` 逐跳核验、`dns.lookup` 校验解析后真实 IP 防 DNS 重绑定、流式字节上限与失败自动清残余+快照回滚 |
| **Windows / POSIX 私有数据目录未收口** | `config.json`、`console-token` 被同机其他用户读取 | 先 `acquireLock()` 后执行 `hardenStateDirAcl()`（Windows 通过三步安全 `icacls` 收紧目录及敏感文件并保留写入口令检查；POSIX 递归 `0700`/`0600`） |
| **第三方表情云仓隐私与版权误同步** | 初装即自动从非官方外部仓库下载梗图 | `socialV2.sticker.cloudSyncEnabled` 默认锁定 `false`，且 `/api/stickers/sync*` 默认拒绝，除非主动开启或显式传 `confirm: true` |

---

## 二、多协议通道鉴权与限流语义

1. **OneBot v11 (`onebot-client.js`)**：
   - `parseCqCodeToSegments()` 使用线性 $O(N)$ 扫描与 64KB 截断上限防止正则回溯 DoS。
   - Token 轮换调用 `reconfigure()` 时无条件切断全部旧 `_reverseClients` 会话；无 Token 模式下拒绝携带 `x-forwarded-for` / `x-real-ip` 等反代转发头的接入，且禁止未鉴权连接覆盖活跃的 API 发送通道。
2. **Satori v1 (`channel-adapter.js`)**：
   - 入站 `POST /api/channels/satori/webhook` 优先校验 `webhookSecret`（未单独设置时回落 `token`），均为空时仅允许本机无反代头的直连回环；严格要求 `payload.type === 'message-created'`，畸形或缺失 `type` 一律拒绝/忽略；`apiBase` 限制为无嵌入认证的 HTTP/HTTPS URL。
3. **腾讯官方 QQ Bot OpenAPI v2 (`channel-adapter.js`)**：
   - **空密钥 Fail-Closed**：启用官方通道但未配置 `clientSecret` 时直接返回 `503`，绝不跳过验签。
   - **Ed25519 Challenge & 请求验签**：使用 `seed` 扩展规则（重复填充至 32 字节 PKCS#8 DER）与官方 Go 实现对齐；`Op=13` 限频保护（20 次/分）；正式事件强制校验 `x-signature-timestamp` 位于 **±300 秒**时间窗内，并按 `d.id` 在 10 分钟内去重防重放；按群 / 私信 / 文字子频道 / 频道私信路由对应 OpenAPI v2 端点并按 `msg_id` 递增 `msg_seq`。
4. **通用 Webhook / WS (`generic-adapter.js`) & 动作权限 (`bot-permissions.js`)**：
   - `genericChannel.allowAllChannels` 默认 `false`，限流键以 `ch:` 前缀与系统全局桶 `sys:_global` 隔离。
   - 未知动作名及非数字冷却配置按 Fail-Closed 拒绝；将显式限额 `pokeCooldownSec` 设为 `0` 表示明确关闭冷却限制，将 `maxImagesPerTurn` 设为 `0` 表示禁止发图。

---

## 三、部署者安全检查清单

1. **保持 `allowAllWhenEmpty` 为 `false`**：切勿开启空名单全放行；请只在信任的小群/私聊启用，避免将个人主账号挂入千人水群。
2. **启用并微调 `trafficGuard`**：挂入大于 20 人的群聊时，保持 `trafficGuard.enabled: true`、`groupAntiFlood: true`、`applyToAtMentions: true`。
3. **谨慎开启 `pcControlEnabled`**：默认关闭（`false`）；若开启务必保持 `ownerOnlyPcControl: true` 且正确设定 `ownerQQ`。
4. **独立 Token 隔离**：分别为 OneBot (`accessToken`)、Satori (`webhookSecret` / `token`)、通用通道 (`genericChannel.token`) 与控制台 (`consoleToken`) 保留独立 16+ 位随机密钥，绝不混用。
5. **切勿将端口 `3100` / `3199` 直接暴露公网**：远程管理请使用 SSH 本地隧道或内网 VPN。

---

## 四、离线验证

```powershell
# 仓库根目录运行全部 workspace 测试与脱敏扫描
npm test
npm run privacy-scan
```

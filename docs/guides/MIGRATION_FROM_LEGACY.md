# 老版本（V0.3 ~ V0.7）无损迁移升级到 TealBridge（青桥）指南（Agent 执行版）

> **致执行本迁移升级的 AI Agent（Antigravity / WorkBuddy / DSH）**：
> 用户以前曾由 AI 在旧目录中部署过 **V0.3 ~ V0.7**（使用旧 `dist-pack` 结构、`@snowluma/sdk` 或代码/数据混放结构），现在要无损升级到当前开源版 **`TealBridge`** Monorepo（`pure-agy/` 或 `pure-dsh/`）。
>
> **核心铁律**：
> 1. **不要直接用新版代码强行覆盖旧目录**（旧版含有 `@snowluma/*`、`patch-snowluma-sdk.mjs`、旧 `mcp-snowluma-safe.js` 及旧 `node_modules`）；
> 2. 正确做法是：**新目录装精简依赖 + 把 4 样个人资产原样搬进新版 `DATA_DIR`**；
> 3. **严禁覆盖或丢失用户原有的 `config.json`、`state/`（记忆/表情库/会话映射）、`roles/`（人设卡）与 `audio/`**；未跑通第 4 步实测前不要宣称迁移完成。

---

## 一、快速分流：帮用户选对新版目标分支

| 用户原来使用的引擎 | 对应的新版目标目录 |
| :--- | :--- |
| **Antigravity CLI（`agy.exe`）** | `TealBridge/pure-agy/` |
| **DeepSeek Harness / WorkBuddy CN** | `TealBridge/pure-dsh/` |

---

## 二、4 步无损迁移执行流程

### 第一步：先停旧桥接、保留个人备份
1. 停掉旧版桌面客户端（`3199`）与旧桥接主进程（`3100`）：
   - 若用户曾开启 Windows 独立本地账户隔离（计划任务如 `Hakimi-Bridge` 等），先用管理员权限执行 `Stop-ScheduledTask -TaskName '<旧桥接计划任务名>'`，确保 `3100` 端口释放；
   - **QQ 客户端与既有协议端（SnowLuma / NapCat 等）无需卸载或重装**。
2. 确认旧部署根目录 `$OLD_DIR`（包含 `bridge\config.json`、`bridge\state\`、`bridge\roles\`）。

### 第二步：准备新版目录并安装精简依赖
1. 确定全新放置路径 `$NEW_DIR`（例如用户选取的 `pure-agy` 或 `pure-dsh` 副本目录）。
2. 检查 Node.js 版本 `node -v` 须 `>= 22.13.0`。
3. 先在仓库根目录 `$NEW_REPO_ROOT` 安装共享依赖并跑全量离线自检，再按需检查对应分支：
   ```powershell
   cd "<NEW_REPO_ROOT>"
   npm install
   npm test
   ```

### 第三步：无损搬迁 4 样个人资产进新版 `DATA_DIR`
新版默认将可写用户数据存放在 **`<NEW_DIR>\data\`**（也可通过 `node scripts/set-datadir.mjs <自定义数据目录>` 指定独立盘符）。

执行前先在旧目录留时间戳备份，再将 4 样个人文件复制到新版 `<NEW_DIR>\data\`（`config.json`、`state`、`roles`、`audio`；如使用新版桌面客户端可从 `packages\core\client\settings.example.json` 初始化 `client\settings.json` 保留 `autoStart` 等偏好）：

```powershell
$OLD_BRIDGE = "<旧版本>\bridge"
$NEW_DATA   = "<NEW_DIR>\data"

New-Item -ItemType Directory -Force -Path $NEW_DATA | Out-Null

# 1. 原地备份旧 config.json
if (Test-Path "$OLD_BRIDGE\config.json") {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  Copy-Item "$OLD_BRIDGE\config.json" "$OLD_BRIDGE\config.json.bak-pre-openstarter-$stamp" -Force
  Copy-Item "$OLD_BRIDGE\config.json" "$NEW_DATA\config.json" -Force
}

# 2. 迁移核心个人资产（记忆库、表情库、对话状态、人设卡、语音）
foreach ($dir in @('state', 'roles', 'audio')) {
  $src = Join-Path $OLD_BRIDGE $dir
  $dst = Join-Path $NEW_DATA $dir
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination $dst -Recurse -Force
  }
}
```

#### ⚠️ 搬迁后必须核对的 4 项兼容点（Agent 逐条核实）
1. **QQ 协议平滑兼容（不用重写旧连接配置）**：
   - 新版 `onebot-conn.js` 原生向下兼容旧 `config.json` 中的 `snowluma`（`wsUrl` / `httpUrl` / `accessToken`）以及原有 `ownerQQ`、`allow.private`、`allow.groups` 白名单；若用户计划后续改用 NapCatQQ / LLOneBot / 官方 QQ Bot，启动后直接在控制台「⚡ OneBot 接入向导」或「多协议渠道」切换即可。
2. **新护栏安全默认值自动生效**：
   - 旧 `config.json` 中缺失的 `trafficGuard`（大群防高频 `@` 与 `429` 熔断）、`silenceJudge`（默认 `shadow` 仅观测不拦截）、`sharedMemory` 字段均由 `loadConfig()` 自动补齐安全默认值；
   - 第三方表情云仓同步在新版代码默认关闭（`cloudSyncEnabled: false`），如用户确有需要可自行在 `data\config.json` 打开。
3. **沙箱工作区与 MCP 配置切换（`pure-agy` 必查）**：
   - 新版桥接已移除 `mcp-snowluma-safe.js`，统一改用 **`packages/core/bridge/src/mcp-onebot-safe.js`**；
   - `antigravity-cli.js` 启动时会自动同步 `agy-workspace`（或插件模式下的 `data/state/agy-sandbox-workspace`）的 MCP 指向。如果用户以前在全局 `~/.gemini/config/plugins/` 或旧工作区手动注册过指向旧 `mcp-snowluma-safe.js` 的插件，请帮忙清理或更新为新路径（若使用插件面板，在新版运行 `npm run install:plugin` 即可）。
4. **独立 Windows 小号任务迁移（仅曾启用账户隔离的用户）**：
   - 若用户以前建过 Windows 计划任务在后台隔离启动旧 `bridge`，提醒并协助把计划任务的启动目录 / 执行路径更新到新版 `<NEW_DIR>\bridge\`（或通过新版客户端「账户隔离」向导重新生成任务；详见 [`ADVANCED_ISOLATION.md`](ADVANCED_ISOLATION.md)）。

### 第四步：开机实测验收（全部打勾才算完成）
1. 在 `<NEW_DIR>\bridge` 启动：`npm start`（或通过新版 `client\` 启动客户端）。
2. 检查启动日志与状态：
   - [ ] 控制台监听在 `http://127.0.0.1:3100`，`GET /api/health` 检查通过；
   - [ ] 日志正常连上 OneBot / 既有 SnowLuma 端口；
   - [ ] 打开控制台确认原有的**记忆条数、QQ 收藏表情数、人设卡、白名单好友/群**全部完好；
   - [ ] 在白名单私聊或群发一条真实测试消息，确认能正常收到并回复。
3. **告知用户后续升级方式**：从这一次迁移到代码/数据分离架构后，以后遇到版本更新再也不需要“搬家”了——直接在控制台点 **「📦 无损代码升级」**，或在仓库根目录执行 `npm run update:agy` / `npm run update:dsh`（也可进入 `<NEW_DIR>/bridge/` 执行 `npm run update` 或 `npm run update -- --zip <新包>`），只会替换程序源码，`data/` 内的记忆和配置永久无损保留。

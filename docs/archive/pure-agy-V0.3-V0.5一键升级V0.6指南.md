# 哈基米 QQ 助手 · V0.3 ~ V0.6.1 一键无损升级到 V0.7 历史指南（Agent 执行版）

> 🔔 **提示：如果你正在把老版本升级到当前最新开源版（Open-Starter，标准 OneBot v11 + 代码/数据分离 + 无损热升级）**：
> 请直接改用新迁移指南 👉 **[`../../docs/guides/MIGRATION_FROM_LEGACY.md`](../../docs/guides/MIGRATION_FROM_LEGACY.md)**，不要再用下方针对旧 `V0.7` 目录结构的原地覆盖脚本。
> 下方内容仅作 V0.3~V0.7 历史变更记录保留备查。

> **致执行本升级的 Antigravity Agent**：
> 用户当前已有正常运行的 **V0.3 / V0.4 / V0.5 / V0.6 / V0.6.1** 版本（`hakimi-starter` 部署目录），现在需要原地无损升级到 **V0.7**。
> **核心原则**：**只备份并覆盖程序、脚本与前端文件，严禁覆盖用户的配置文件、人设卡、历史记忆、表情库、Token 与本地状态！**
> 请严格按下面 4 个步骤顺序执行；未通过第 4 步实测前不要宣称升级成功。

---

## V0.7 相对 V0.3 ~ V0.6.1 的核心升级清单

> **🚨 强制升级与清理警示（所有已安装 V0.1 ~ V0.4 的老版本必读；V0.5 ~ V0.6.1 升级也请顺手复核）**：
> 旧版默认暴露了 53 个 MCP 工具且残留行愿/鱼缸/桌面眼/AI 反馈及愿望/随笔/心声/念想等低效或僵尸模块，每轮多占大量 Schema Token 并容易误导模型调错工具。**升级到 V0.7 时，Agent 必须同步确认以下强制剔除与清理**：
> 1. **剔除已下线/停滞与精简模块**：彻底移除 **行愿 (`xingyuan` / 4 个 `qq_wish_*` 工具)**、**鱼缸世界 (`fishWorld` / 5200 残留卡片)**、**AI 反馈 (`qq_report_feedback`)**，以及分发包统一精简的 **随笔 (`essays` / `qq_write_essay`)、心声 (`MonologueEngine` / `qq_write_thought`) 与念想 (`hearts` / `desires` / `qq_add_desire`)**（含运行接线、客户端控制面板卡片、源码文件 `essays.js`/`hearts.js` 与旧配置键）；**桌面眼 (`desktop-eye.js`) 与愿望/人设草稿模块 (`wishes.js`) 保留文件但默认关闭**（`mind/index.js` 需保持引入，仅保留人设修改草稿流转，不暴露 `qq_add_wish` 工具与桌面识屏）；
> 2. **收口冗余工具**：`mcp-snowluma-safe.js` 已彻底移除 `qq_reply`、`qq_send_burst`、`qq_send_group_message`、`qq_send_private_message`（统一用 `qq_send_message` 含数组分条与 `replyToMessageId` 引用）、`qq_get_prompt`、`qq_social_state`、`qq_get_my_recent_messages`、`qq_status`、`qq_report_feedback`、`qq_essay_skip`，并在 V0.7 新增 **`qq_emoji_like`（消息贴 QQ 表情回应）**；
> 3. **按需再做 CLI 工具面精简**：已集成或自主扩展了语音/生图/后台能力的老用户，可向 MCP 传入 `--cli-slim`（或让 Agent 根据 `config.json` 实际开启项裁剪 CLI 仅保留一线聊天必需工具，通常控制在 16~20 个内）。

0a. **【V0.7】长期记忆 4 项精度升级 + 消息贴表情回应 `qq_emoji_like` + CLI 节点抗抖与恢复提醒**：
   - **长期记忆 4 项升级**：深度查询展开当时原始对话片段（`rawContext`）、选定条目按发生时间从早到晚保序注入（`chronologicalOrder`）、五道保险锁旧态同场折叠（`supersedes` 显式替代，`note='状态更新/变化'` 普通变更绝不误折）、弹性三档预算路由（`core` / `light` 850 字 / `deep` 2000 字）。
   - **消息贴表情回应 (`qq_emoji_like`)**：模型可调 `qq_emoji_like` 给指定消息贴 QQ 表情回应（赞/爱心/比心/笑哭/吃瓜/666 等）或取消回应，不刷屏更拟真；控制台工具开关可一键启停。
   - **CLI 两道抗抖 + 120s 冷却恢复主动提醒**：`antigravity-cli.js` 在 `runTurn` 遇到瞬态断连/EOF 自动重试 1 次、每个常驻 Worker 独立跟踪 `workerCooldownUntil`、冷却恢复后首次对话成功主动触发一次恢复私聊通知。
   - **客户端版本更新**：服务页左下角升级为 **`版本号 V0.7`**；`docs/V0.3-V0.5一键升级V0.6指南.md` 同步补全完整代码同步清单（覆盖 `persona-shield.js`、`qq-model-view.js`、`memory\index.js`、`owner-commands.js`、`sticker-lib.js`、`social-v2-tools-routes.js` 等 V0.6/V0.7 新增模块）。
0b. **【V0.6.1】白天空闲自省提速 & 记忆回填补齐**：
   - 白天空闲无事自省节流与提示精简，客户端与控制台体验同步修复。
0. **【V0.6】回复全面提速 + 表情后台异步发送 + 防吞话漏回双保险 + 常驻保活 60 分钟**：
   - **表情提速异步化**：`voice-sticker-ops.js` 删掉发送表情前 `0.8 至 2 秒` 人为停顿、改优先走 60 秒缓存（找不到再强刷）与 15 秒后台防抖异步写盘；`social-v2-core-routes.js` 发完文字锁定情绪 `stickerId` 后立即回执收工，附带表情在后台接力发送。
   - **防漏回与快轨修复**：修复 `private` / `atMention` 误走 `500ms` 快轨问题；常驻进程返回“空回复且 token 零新增”自动冷启重投，直聊/`@` 整轮无动作且未标已读自动补发 1 次唤醒；`antigravityCli.persistentIdleMinutes` 默认放宽至 `60` 分钟。
   - **控制台校准与防呆**：修正「沉睡前强制等待」单位为秒（默认 `45s`）并同步 `socialV2` 默认兜底；`safe-fetch.js` 支持 Clash Fake-IP 公网 DoH 真 IP 复核；客户端左下角升级为 **`版本号 V0.6`**。
1. **【V0.5】CLI 底层与性能防呆一键自检 + 私聊提速 & 2.5s 可开关防抖（客户端「环境体检」增强 + `agy-cli-selfcheck.mjs`）**：
   - 客户端「环境体检 / 复制诊断」与独立脚本 `bridge\scripts\agy-cli-selfcheck.mjs`（支持 `--bench` 裸测 `agy.exe` 冷启延迟）内置检查：模型档位、`hardRotateInputTokens` 与 `batchWindowMs` 防呆红线、宿主全局 `.gemini\config\plugins` 负载、私聊/群聊耗时基线以及表情包 VLM Fail-Closed 门禁完整度。
   - **私聊响应提速 & 防抖开关**：`qq_send_message` 成功发送后自动推进已读水位，模型收尾不再多跑一趟云端调 `qq_mark_read`；私聊防抖默认为 `2.5s`（`privateBatchEnabled: true, privateBatchWindowMs: 2500`）并在控制台「自主社交仿真」新增「启用私聊防抖」一键开关。
2. **【V0.5】每轮工具 Schema 强制瘦身 & 废弃模块清理**：
   - 直接剔除行愿 `qq_wish_*`（4 个）、`qq_report_feedback` 与其余 9 个全场景冗余工具，`reserved2` 模式下默认仅暴露核心聊天工具，并支持 `--cli-slim` 模式进一步砍掉后台自言自语/低频工具。
3. **【V0.4】控制台双按钮人格切换 + 令牌页 CLI 消耗与「刷新额度」**（含每周重置换算为剩余天数+日期时间）：
   - 「人格与角色」拆出「切换 CLI 接管人格 / 切换 DSH 接管人格」；「令牌与花费」同步 CLI 用量（订阅归集为 `¥0`）与顶部「刷新额度」。
4. **【V0.4】客户端「服务看护」默认开 + SnowLuma 等待期防重拉卡循环 + QQ 版本主动体检**：
   - `client/settings.json` 预置 `"autoStart": true`；`SnowLuma` 处于 `5099` 待 QQ 激活期间不再重复拉起崩溃；主动检测 QQNT `9.9.37+` 高风险版本及待热更新包。
5. **【V0.4】表情包 VLM Fail-Closed 门禁**：
   - 无视觉通道 / VLM 无响应 / 非表情杂图一律在进 QQ `add_custom_face` 前拦截放弃，彻底杜绝满屏「未命名表情」。

---

## 第一步：确认目录与绝不覆盖文件清单

1. 确认两个路径：
   - **`OLD_DIR`**：用户当前在用的 V0.3 ~ V0.6.1 部署根目录（内含 `bridge\`、`client\`、`agy-workspace\`）；
   - **`V06_DIR`**（即新版包目录）：新版 `反重力接入QQ方案 V0.7` 中的 `从0开始纯粹 AGY 客户端看这\hakimi-starter` 目录。
2. **绝对禁止覆盖的 5 类个人资产（升级前后必须完整保留）**：
   - `bridge\config.json`
   - `bridge\state\`（所有记忆、表情库 `stickers.json`、令牌账本、`console-token` 等）
   - `bridge\roles\`（用户人设卡）
   - `bridge\node_modules\`（无新增 npm 依赖，无需重装）
   - `client\settings.json` 与 `agy-workspace\.agents\plugins\hakimi-qq\mcp_config.json`

---

## 第二步：停服与原地备份

1. 停掉旧版客户端（`3199`）与桥接主进程（`3100`；若开启了独立账户隔离，用管理员 PowerShell 运行 `Stop-ScheduledTask -TaskName 'Hakimi-Bridge'` 确保旧桥接彻底退出；`SnowLuma` 与 `Ollama` 可不停）。
2. 在 `OLD_DIR` 根目录执行原地时间戳备份（自动备份 `client\`、`bridge\src\`、`bridge\public\`、`bridge\scripts\`、`bridge\dsh\` 与 `agy-workspace\AGENTS.md` / `pre-tool-guard.mjs`）：
   ```powershell
   $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
   $bak = Join-Path (Get-Location) "backups\upgrade-to-v07-$stamp"
   foreach ($dir in @('bridge\src', 'bridge\public', 'bridge\scripts', 'bridge\dsh', 'client')) {
     if (Test-Path -LiteralPath $dir) {
       $dstDir = Join-Path $bak $dir
       New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
       Copy-Item -Path (Join-Path $dir '*') -Destination $dstDir -Recurse -Force -Exclude 'settings.json'
     }
   }
   foreach ($single in @('agy-workspace\.agents\scripts\pre-tool-guard.mjs', 'agy-workspace\AGENTS.md')) {
     if (Test-Path -LiteralPath $single) {
       $dst = Join-Path $bak $single
       New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
       Copy-Item -LiteralPath $single -Destination $dst -Force
     }
   }
   Write-Output "备份完成: $bak"
   ```

---

## 第三步：全量程序文件同步 + 清理旧字段/核查防呆参数

1. **执行完整程序与前端文件同步**（将 `$V06_DIR` 与 `$OLD_DIR` 替换为实际路径；涵盖 `bridge\src` 全部源码及所有 V0.4~V0.7 新增模块如 `persona-shield.js`、`qq-model-view.js`、`owner-commands.js`、`message-pipeline.js`、`rotation-memory-ops.js`、`sticker-lib.js`、`sticker-vector-index.js`、`social-v2-tools-routes.js`、`memory\*` 等）：
   ```powershell
   $V06_DIR = '<替换为 V0.7 的 ...\hakimi-starter>'
   $OLD_DIR = '<替换为现有 V0.3~V0.6.1 部署目录>'

   $syncFiles = @(
     'client\diagnostics.mjs',
     'client\server.mjs',
     'client\ui.html',
     'client\bot-isolation-worker.ps1',
     'client\client.ps1',
     'client\launcher.cs',
     'client\tray.cs',
     'client\open-client.vbs',
     'client\start-client.bat',
     'client\start-hidden.vbs',
     'client\stop-client.bat',
     'bridge\config.example.json',
     'bridge\public\console.html',
     'bridge\dsh\agent-presets\qq-chat-v2\agent.cordis.yml',
     'bridge\dsh\agent-presets\qq-chat-v2\preset.yml',
     'bridge\scripts\agy-cli-selfcheck.mjs',
     'bridge\scripts\agy-quota-probe.ps1',
     'bridge\scripts\cache-cloud-stickers.mjs',
     'bridge\scripts\patch-snowluma-sdk.mjs',
     'bridge\scripts\reindex-qq-stickers-gemini.mjs',
     'bridge\scripts\sync-whale-memes.mjs',
     'bridge\src\antigravity-cli.js',
     'bridge\src\agy-reset-watch.js',
     'bridge\src\antigravity-quota.js',
     'bridge\src\api\console-routes.js',
     'bridge\src\api\memewiki-routes.js',
     'bridge\src\api\router.js',
     'bridge\src\api\routes\media-draw-routes.js',
     'bridge\src\api\routes\mind-memory-games-routes.js',
     'bridge\src\api\routes\social-v2-core-routes.js',
     'bridge\src\api\routes\social-v2-tools-routes.js',
     'bridge\src\api\routes\system-routes.js',
     'bridge\src\bot-peers.js',
     'bridge\src\bridge.js',
     'bridge\src\disabled-stubs.js',
     'bridge\src\dsh-client.js',
     'bridge\src\forward.js',
     'bridge\src\gates\outguard.js',
     'bridge\src\gates\surface.js',
     'bridge\src\gif-converter.js',
     'bridge\src\health.js',
     'bridge\src\image-guard.js',
     'bridge\src\llm-guard.js',
     'bridge\src\mcp-host-server.js',
     'bridge\src\mcp-snowluma-safe.js',
     'bridge\src\mcp-web-search-safe.js',
     'bridge\src\md-to-plain.js',
     'bridge\src\media-fetcher.js',
     'bridge\src\media-normalize.js',
     'bridge\src\memewiki.js',
     'bridge\src\memory\assoc.js',
     'bridge\src\memory\core-slot.js',
     'bridge\src\memory\distill.js',
     'bridge\src\memory\distill-prompt.js',
     'bridge\src\memory\edges.js',
     'bridge\src\memory\files-store.js',
     'bridge\src\memory\index.js',
     'bridge\src\memory\keyword-index.js',
     'bridge\src\memory\knowledge-folder.js',
     'bridge\src\memory\layered\adapt.js',
     'bridge\src\memory\layered\layered-memory.js',
     'bridge\src\memory\layered\selftest.mjs',
     'bridge\src\memory\layered\shadow.js',
     'bridge\src\memory\seen.js',
     'bridge\src\memory\time-abs.js',
     'bridge\src\memory\time-window.js',
     'bridge\src\memory\vector-store.js',
     'bridge\src\memory-core.js',
     'bridge\src\member-auto-block.js',
     'bridge\src\message-pipeline.js',
     'bridge\src\mind\bridge-file.js',
     'bridge\src\mind\culture.js',
     'bridge\src\mind\desktop-eye.js',
     'bridge\src\mind\index.js',
     'bridge\src\mind\intents.js',
     'bridge\src\mind\ledger.js',
     'bridge\src\mind\life.js',
     'bridge\src\mind\mood.js',
     'bridge\src\mind\mood-outbox.js',
     'bridge\src\mind\mood-tags.js',
     'bridge\src\mind\scribe-guard.js',
     'bridge\src\mind\self-book.js',
     'bridge\src\mind\slang-know.js',
     'bridge\src\mind\social.js',
     'bridge\src\mind\solitude.js',
     'bridge\src\mind\wishes.js',
     'bridge\src\mind-core.js',
     'bridge\src\model-prices.js',
     'bridge\src\ops\runtime-ops.js',
     'bridge\src\owner-commands.js',
     'bridge\src\persona-shield.js',
     'bridge\src\preset-prompt.js',
     'bridge\src\qq-model-view.js',
     'bridge\src\role-card.js',
     'bridge\src\rotation-memory-ops.js',
     'bridge\src\safe-fetch.js',
     'bridge\src\send-limit.js',
     'bridge\src\send-voice-lib.js',
     'bridge\src\sensitive.js',
     'bridge\src\snowluma-conn.js',
     'bridge\src\state-acl.mjs',
     'bridge\src\sticker-fit.js',
     'bridge\src\sticker-lib.js',
     'bridge\src\sticker-resizer.js',
     'bridge\src\sticker-vector-index.js',
     'bridge\src\style-learner.js',
     'bridge\src\think-gate.js',
     'bridge\src\token-ledger.js',
     'bridge\src\v2-presend-guard.js',
     'bridge\src\v2-wait.js',
     'bridge\src\voice-core.js',
     'bridge\src\voice-sticker-ops.js',
     'bridge\src\web-search.js',
     'agy-workspace\.agents\hooks.json',
     'agy-workspace\.agents\plugins\hakimi-qq\plugin.json',
     'agy-workspace\.agents\scripts\pre-tool-guard.mjs',
     'agy-workspace\AGENTS.md'
   )
   foreach ($r in $syncFiles) {
     $src = Join-Path $V06_DIR $r
     $dst = Join-Path $OLD_DIR $r
     if (-not (Test-Path -LiteralPath $src)) { throw "源包缺少文件: $src" }
     New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
     Copy-Item -LiteralPath $src -Destination $dst -Force
     Write-Output "已更新: $r"
   }
   # 移除已在 V0.5/V0.6 精简分发包彻底删除的旧模块源码
   foreach ($obsolete in @('bridge\src\mind\essays.js', 'bridge\src\mind\hearts.js')) {
     $op = Join-Path $OLD_DIR $obsolete
     if (Test-Path -LiteralPath $op) { Remove-Item -LiteralPath $op -Force; Write-Output "已删除旧模块: $obsolete" }
   }
   ```

2. **补齐客户端「服务看护」与开机自启快捷方式**：
   - 核查 `$OLD_DIR\client\settings.json`：确保存在且 `"autoStart": true`。
   - 检查用户启动目录是否已有 `HakimiWatchdog.lnk`，若缺失且用户同意，执行：
     ```powershell
     $ws = New-Object -ComObject WScript.Shell
     $startup = [Environment]::GetFolderPath('Startup')
     $lnk = $ws.CreateShortcut((Join-Path $startup 'HakimiWatchdog.lnk'))
     $clientDir = (Resolve-Path (Join-Path $OLD_DIR 'client')).Path
     $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
     $lnk.Arguments = "//B //NoLogo `"$clientDir\start-hidden.vbs`""
     $lnk.WorkingDirectory = $clientDir
     $lnk.Description = '哈基米客户端服务看护开机自启'
     $lnk.Save()
     ```

3. **【必做】无损清理旧版 `bridge\config.json` 中的废弃字段 + 核查防呆参数**：
   - 备份现有 `$OLD_DIR\bridge\config.json` 为 `config.json.bak-pre-v07` 后，原地删除以下已在 V0.5/V0.6 彻底下线的配置字段（其余个人配置如白名单、代理、人设、`ownerQQ` 原封保留）：
     - 顶层移除：`"xingyuan"`、`"fishWorld"`；
     - `mind` 内移除：`"desktopEyeEnabled"`、`"essayEnabled"`、`"essayWriteEnabled"`、`"essayCooldownMs"`、`"essayTtlMs"`、`"essayMoodJump"`、`"autoDesireEnabled"`、`"autoDesireDailyCap"`；
     - `socialV2` 内移除：`"feedback"`，以及 `socialV2.tools` 中的旧键（`getPrompt`、`socialState`、`sendGroup`、`sendPrivate`、`reply`、`sendBurst`、`feedback`、`getMyRecent`、`essay`、`innerThought`、`wishes`、`desires`），并确保 `"emojiLike": true`（若未配置可按需开启）；
     - `memoryUpgrade` 内移除：`"monologueEnabled"`（V0.7 新增的 `elasticDepthEnabled`、`chronologicalOrder`、`foldSupersededEnabled` 等均已在 `loadConfig()` 默认开启，无需强改 `config.json`）；
   - 若 `antigravityCli.persistentIdleMinutes` 未显式设置或仍为 `15`，建议调整为 `60`（1 小时热保活，减少日常冷启动）；
   - 如 `$OLD_DIR\client\` 或旧部署残余了「鱼缸世界 (`5200` / `dafeiyu`)」看护项，一并从 `client\server.mjs` / `client\ui.html` 移除；
   - 若用户曾手动调小 `hardRotateInputTokens`（< 80000）或 `batchWindowMs`（< 1200），向用户说明原因并确认恢复为推荐基线（`hardRotateInputTokens: 120000`、`batchWindowMs: 1500~3500`、`privateBatchEnabled: true`、`privateBatchWindowMs: 2500`）；
   - 若开启了独立 Windows 账户隔离，复核隔离账户对新覆盖文件的读执行权限（`icacls`）。

---

## 第四步：静态校验、CLI 自检与验收（必测）

1. **全量 JS/MJS 语法检查 + 一键 CLI 防呆自检**（在 `$OLD_DIR` 执行）：
   ```powershell
   $jsFiles = @('client', 'bridge\src', 'bridge\scripts', 'agy-workspace\.agents\scripts') | ForEach-Object {
     Get-ChildItem (Join-Path $OLD_DIR $_) -Recurse -File -Include '*.js','*.mjs' -ErrorAction SilentlyContinue
   }
   foreach ($f in $jsFiles) {
     node --check $f.FullName
     if ($LASTEXITCODE -ne 0) { throw "语法检查失败: $($f.FullName)" }
   }
   Write-Output "语法检查全部通过 ($($jsFiles.Count) 个文件)"
   node (Join-Path $OLD_DIR 'bridge\scripts\agy-cli-selfcheck.mjs')
   ```
   （如用户感觉首字慢，追加 `node (Join-Path $OLD_DIR 'bridge\scripts\agy-cli-selfcheck.mjs') --bench` 实测裸冷启耗时并排查全局 `.gemini\config\plugins` 拖累。）

2. **拉起服务并按 `Ctrl+F5` 强刷浏览器缓存**：
   - 隔离模式先 `Start-ScheduledTask -TaskName 'Hakimi-Bridge'`，随后运行 `wscript.exe //B //NoLogo "$OLD_DIR\client\open-client.vbs"`；打开界面按 **`Ctrl+F5`** 强刷。

3. **逐一实测通过才可宣称升级完成**：
   - [ ] **客户端版本与看护**：服务页左下角显示 **`版本号 V0.7`**；「服务看护」绿灯开启；主进程（`3100`）和 SnowLuma（`3001`）在线。
   - [ ] **新版环境体检**：点左下角「环境体检」，确认同时包含 QQNT 版本检查 与 CLI 档位防呆 / 全局插件负载检查项且无 `fail`。
   - [ ] **人格双按钮 & 贴表情开关**：控制台「人格与角色」可切换人格，「工具开关」可见 `qq_emoji_like`。
   - [ ] **令牌同步 + 刷新额度**：控制台「令牌与花费」能看到 CLI 用量分布与「刷新额度」结果。
   - [ ] **QQ `/额度` 指令**：主人 QQ 私聊发送 `/额度` 正常回传配额明细。

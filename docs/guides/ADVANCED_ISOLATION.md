# 进阶指南：Windows 多账户物理隔离与网络代理排障

> 本指南面向**需要在同一台 Windows 主机上同时高频使用个人 Antigravity 主号、且让 QQ 机器人长期挂独立 Google 小号**的高级用户。  
> 一般用户直接按根目录 [`README.md`](../../README.md) 使用标准启动方式即可，**无需折腾本文内容**。

---

## 一、为什么需要 Windows 独立小号用户？

在同一 Windows 用户下，Antigravity 桌面端切换/退出 Google 账号时会覆盖当前用户的系统凭据管理器（`gemini:antigravity`）。如果你主桌面需要频繁切个人号写代码，同时又要挂着机器人小号：

1. 将整个开源版目录放在**非个人桌面路径**（如 `D:\TealBridge\`），不要放在 `C:\Users\<用户名>\Desktop\`。
2. 新建一个专门跑机器人的 Windows 本地普通账户（如 `tealbridge_bot`），为项目目录与可写 `DATA_DIR` 赋予读写执行权（内置 `src/state-acl.mjs` 已处理「先授全权、再断继承」的正确顺序，避免目录自锁）。
3. `bridge` 后台进程以该独立账户启动时，会在启动参数与子进程环境里注入 `HTTP_PROXY` / `HTTPS_PROXY`（如 `http://127.0.0.1:7890`），无需长期打开系统级 TUN 虚拟网卡。

---

## 二、常见进阶排障要点

1. **外部依赖路径**：独立账户读不到主桌面用户的 `User PATH` 与 `AppData\Local`。如果安装了 `ffmpeg`（用于 GIF 3×2 / B站视频拼图）或 `yt-dlp`，请将其安装在公共目录（如 `D:\Tools\ffmpeg\bin\ffmpeg.exe`），并在 `config.json` 的 `socialV2.voice.ffmpegPath` 写明绝对路径。
2. **仅 OAuth 网页登录时临时开 TUN**：独立账户首次打开浏览器完成 Google OAuth 时，如果本地浏览器未吃进代理，可临时开启代理软件 TUN 模式完成一次授权，看到登录成功并收发一次测试消息后再关掉 TUN（日常挂机不要长期开 TUN，避免影响 OneBot / QQ 客户端直连）。
3. **切勿暴力锁死 QQ 客户端文件**：如使用传统桌面端 OneBot 注入插件，只可在软件内部「设置」关闭更新或备份后编辑 JSON 状态字段，严禁给 `config.json` 设只读或恶意破坏版本校验目录。
4. **排查 `state-acl` 权限异常**：可运行 `node -e "import('./src/state-acl.mjs').then(m => console.log(m.manualDirCommand('data')))"` 查看准确授权命令；工具已适配中文 Windows `Builtin\Users`、`S-1-5-11` 与 `Mandatory Label` 行过滤。

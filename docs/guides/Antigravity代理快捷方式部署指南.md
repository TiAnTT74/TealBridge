# Antigravity 桌面无感代理快捷方式部署指南（防更新覆盖版）

> **适用对象**：AI Agent（含 Gemini 3.8 Flash）或 Windows 用户  
> **任务目标**：在当前 Windows 电脑桌面上新增一个**无感静默、不会被 Antigravity 更新覆盖**的专属端口代理快捷方式 `Antigravity (代理模式).lnk`。

## 执行前必读规则（禁止自由发挥）

1. **禁止写死安装路径与代理端口**：先执行第 1 步探测脚本，获取当前电脑真实的 `Antigravity.exe` 路径与本地代理端口。
2. **脚本禁止放在安装目录**：`%LOCALAPPDATA%\Programs\antigravity\` 会随更新被清空，脚本必须存放在 `%USERPROFILE%\.gemini\antigravity\launcher\antigravity-proxy.vbs`。
3. **快捷方式必须独立命名**：桌面快捷方式必须命名为 **`Antigravity (代理模式).lnk`**，禁止覆盖原版 `Antigravity.lnk`（安装/更新器会同名重置它）。
4. **无感静默 + 兼容中文路径 + 全链路代理**：
   - 快捷方式目标为 `wscript.exe`（启动无黑框）；
   - `.vbs` 必须以 **UTF-16LE（`[System.Text.Encoding]::Unicode`）** 编码写入，确保中文用户名或中文安装路径不乱码；
   - 必须同时注入 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 环境变量与 `--proxy-server` 参数，并附带 `--remote-debugging-port=0`（兼容 Antigravity `2.33.0+` 主题与插件）。
5. **禁止私自强杀正在运行的 Antigravity 进程**。

---

## 第 1 步：自动探测 `Antigravity.exe` 真实路径与本地代理端口

在 PowerShell 中运行以下只读探测脚本：

```powershell
$ErrorActionPreference = 'SilentlyContinue'

# 1. 自动寻找 Antigravity.exe（运行进程 -> 现有快捷方式 -> 卸载注册表 -> 常见默认路径）
$exeCandidates = @()
$procExe = (Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Select-Object -First 1).Path
if ($procExe) { $exeCandidates += $procExe }

$sh = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Desktop'), "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")) {
    if (Test-Path $dir) {
        Get-ChildItem $dir -Filter "*Antigravity*.lnk" -Recurse | ForEach-Object {
            $t = $sh.CreateShortcut($_.FullName).TargetPath
            if ($t -match 'Antigravity\.exe$') { $exeCandidates += $t }
        }
    }
}

Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
    Where-Object { $_.DisplayName -like '*Antigravity*' } | ForEach-Object {
        if ($_.InstallLocation) { $exeCandidates += (Join-Path $_.InstallLocation 'Antigravity.exe') }
        if ($_.DisplayIcon) { $exeCandidates += (($_.DisplayIcon -split ',')[0]).Trim('"') }
    }

$exeCandidates += @(
    "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe",
    "$env:ProgramFiles\antigravity\Antigravity.exe",
    "${env:ProgramFiles(x86)}\antigravity\Antigravity.exe"
)

$detectedExe = $exeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -Unique -First 1

# 2. 自动探测本机代理端口（系统代理设置 -> 环境变量 -> 常见代理端口监听探测）
$portCandidates = @()
$inet = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if ($inet.ProxyEnable -eq 1 -and $inet.ProxyServer -match '(?:127\.0\.0\.1|localhost):(\d{2,5})') {
    $portCandidates += [int]$Matches[1]
}
foreach ($envVal in @($env:HTTP_PROXY, $env:HTTPS_PROXY, $env:ALL_PROXY)) {
    if ($envVal -match '(?:127\.0\.0\.1|localhost):(\d{2,5})') { $portCandidates += [int]$Matches[1] }
}
$listening = Get-NetTCPConnection -State Listen | Select-Object -ExpandProperty LocalPort -Unique
foreach ($commonPort in @(7890, 7897, 10809, 10808, 7891, 1081, 2080, 1080, 8080)) {
    if ($listening -contains $commonPort) { $portCandidates += $commonPort }
}
$detectedPorts = @($portCandidates | Select-Object -Unique)

[PSCustomObject]@{
    DetectedExePath = $detectedExe
    DetectedPorts   = ($detectedPorts -join ', ')
    DesktopPath     = [Environment]::GetFolderPath('Desktop')
    UserProfile     = $env:USERPROFILE
} | Format-List
```

### 判断分支（不可跳过）
- 若 `DetectedExePath` 为空：**停下来询问用户** `Antigravity.exe` 的安装位置；
- 若 `DetectedPorts` 为空，或有多个不同候选端口且无法确定代理软件实际使用哪一个：**停下来询问用户**代理端口号；
- 若两项都唯一明确，将结果填入第 2 步的 `$ExePath` 和 `$ProxyPort` 后执行。

---

## 第 2 步：生成 `.vbs` 启动器与桌面快捷方式并回读验收

```powershell
$ErrorActionPreference = 'Stop'
$ExePath   = "<替换为第1步探测到的真实 Antigravity.exe 完整路径>"
$ProxyPort = 7890  # <替换为第1步确认好的本地代理端口号>

if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { throw "未找到文件: $ExePath" }

$launcherDir = Join-Path $env:USERPROFILE ".gemini\antigravity\launcher"
New-Item -ItemType Directory -Path $launcherDir -Force | Out-Null
$vbsPath = Join-Path $launcherDir "antigravity-proxy.vbs"

$vbsTemplate = @'
Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")

objShell.Environment("Process")("HTTP_PROXY") = "http://127.0.0.1:__PORT__"
objShell.Environment("Process")("HTTPS_PROXY") = "http://127.0.0.1:__PORT__"
objShell.Environment("Process")("ALL_PROXY") = "socks5://127.0.0.1:__PORT__"
objShell.Environment("Process")("NO_PROXY") = "localhost,127.0.0.1,::1"

exePath = "__EXE_PATH__"
If Not objFSO.FileExists(exePath) Then
    localApp = objShell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
    candidates = Array(_
        localApp & "\Programs\antigravity\Antigravity.exe",_
        objShell.ExpandEnvironmentStrings("%ProgramFiles%") & "\antigravity\Antigravity.exe",_
        objShell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\antigravity\Antigravity.exe"_
    )
    exePath = ""
    For Each p In candidates
        If objFSO.FileExists(p) Then
            exePath = p
            Exit For
        End If
    Next
End If

If exePath = "" Then
    MsgBox "Cannot find Antigravity.exe", 16, "Antigravity Launcher Error"
    WScript.Quit 1
End If

args = " --proxy-server=""http://127.0.0.1:__PORT__"" --proxy-bypass-list=""<loopback>;127.0.0.1;localhost"" --remote-debugging-port=0"
For i = 0 To WScript.Arguments.Count - 1
    args = args & " """ & WScript.Arguments(i) & """"
Next

objShell.Run """" & exePath & """" & args, 1, False
'@

$vbsContent = $vbsTemplate.Replace('__PORT__', [string]$ProxyPort).Replace('__EXE_PATH__', $ExePath)
# 使用 UTF-16LE (Unicode) 写入，彻底兼容任意中文用户名或中文安装路径
[System.IO.File]::WriteAllText($vbsPath, $vbsContent, [System.Text.Encoding]::Unicode)

$lnkPath = Join-Path ([Environment]::GetFolderPath('Desktop')) "Antigravity (代理模式).lnk"
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$lnk.Arguments = "`"$vbsPath`""
$lnk.WorkingDirectory = Split-Path -Parent $ExePath
$lnk.IconLocation = "$ExePath,0"
$lnk.Save()

# 第 3 步：回读校验
$verify = $sh.CreateShortcut($lnkPath)
[PSCustomObject]@{
    ProxyPortOpen    = (Test-NetConnection 127.0.0.1 -Port $ProxyPort -WarningAction SilentlyContinue).TcpTestSucceeded
    VbsExists        = Test-Path -LiteralPath $vbsPath
    ShortcutPath     = $verify.FullName
    TargetPath       = $verify.TargetPath
    Arguments        = $verify.Arguments
    WorkingDirectory = $verify.WorkingDirectory
    IconLocation     = $verify.IconLocation
} | Format-List
```

---

## 第 3 步：验收与收尾提醒

- 回读输出必须满足：
  - `VbsExists` = `True`
  - `TargetPath` 指向 `wscript.exe`
  - `Arguments` 指向 `.gemini\antigravity\launcher\antigravity-proxy.vbs`
  - `IconLocation` 指向 `Antigravity.exe,0`
- 完成后向用户汇报上述回读结果，并提醒用户：**以后从桌面的 `Antigravity (代理模式).lnk` 启动即可（若当前已有未带代理的 Antigravity 在运行，需先完全退出后再双击该图标才会生效）**。

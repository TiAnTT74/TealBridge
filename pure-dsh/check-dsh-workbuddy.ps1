param(
  [string]$Profile = '',
  [switch]$UpgradePlugin
)

$ErrorActionPreference = 'Stop'
Write-Host '════ 纯 DSH + WorkBuddy 国内版 · 环境体检与插件自动升级 ════' -ForegroundColor Cyan

# 1. Node.js >= 22.13.0
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host '[✗] 未检测到 Node.js（需要 >= 22.13.0）' -ForegroundColor Red
} else {
  $verRaw = (& node -v).Trim()
  $m = [regex]::Match($verRaw, '^v?(\d+)\.(\d+)\.(\d+)')
  $okNode = $m.Success -and ([int]$m.Groups[1].Value -gt 22 -or ([int]$m.Groups[1].Value -eq 22 -and [int]$m.Groups[2].Value -ge 13))
  Write-Host ("[{0}] Node.js: {1} ({2})" -f $(if ($okNode) {'✓'} else {'✗'}), $verRaw, $nodeCmd.Source) -ForegroundColor $(if ($okNode) {'Green'} else {'Red'})
}

# 2. PowerShell 7
$pwshExe = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
$pwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
if ($PSVersionTable.PSVersion.Major -ge 7) {
  Write-Host ("[✓] PowerShell 7: v{0}" -f $PSVersionTable.PSVersion) -ForegroundColor Green
} elseif (Test-Path $pwshExe) {
  Write-Host ("[✓] PowerShell 7: {0}" -f $pwshExe) -ForegroundColor Green
} elseif ($pwshCmd -and ($pwshCmd.Source -notlike '*\WindowsApps\*')) {
  Write-Host ("[✓] PowerShell 7: {0}" -f $pwshCmd.Source) -ForegroundColor Green
} else {
  Write-Host '[!] 未检测到正式版 PowerShell 7 (建议 winget install Microsoft.PowerShell)' -ForegroundColor Yellow
}

# 3. DSH 与 ~/.dsh 目录识别
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$dshCmd = Get-Command dsh -ErrorAction SilentlyContinue
$dshDesktopDir = Join-Path $env:LOCALAPPDATA 'Programs\DSH Desktop'
if ($dshCmd) {
  Write-Host ("[✓] DSH CLI: {0}" -f $dshCmd.Source) -ForegroundColor Green
} elseif (Test-Path $dshDesktopDir) {
  Write-Host ("[✓] DSH 桌面端目录存在: {0}" -f $dshDesktopDir) -ForegroundColor Green
} else {
  Write-Host '[!] 未检测到 DSH CLI 或 DSH Desktop，请先安装并启动一次 DSH' -ForegroundColor Yellow
}

if (-not $Profile) {
  if (Test-Path (Join-Path $dshHome 'profiles\desktop')) { $Profile = 'desktop' }
  elseif (Test-Path (Join-Path $dshHome 'profiles\web')) { $Profile = 'web' }
  else { $Profile = 'desktop' }
}
$profileDir = Join-Path $dshHome "profiles\$Profile"
Write-Host ("[i] DSH_HOME={0} | 目标 profile={1}" -f $dshHome, $Profile)

# 4. 查询 npm 最新版 dsh-connect-workbuddy
$latestVer = ''
try {
  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
  if ($npmCmd) {
    $latestVer = ((& npm view dsh-connect-workbuddy version 2>$null) -join '').Trim()
  }
} catch {}
if ($latestVer) {
  Write-Host ("[i] npm 官方最新 dsh-connect-workbuddy: v{0}" -f $latestVer) -ForegroundColor Cyan
} else {
  Write-Host '[!] 未能连网查询 npm 最新版本号（仍会校验本地版本 >= 5.14.0）' -ForegroundColor Yellow
}

$wbPkgPath = Join-Path $profileDir 'node_modules\dsh-connect-workbuddy\package.json'
$curVer = ''
if (Test-Path $wbPkgPath) {
  $curVer = [string](Get-Content $wbPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
}

function Compare-SemVerStr([string]$a, [string]$b) {
  $ma = [regex]::Match($a, '^(\d+)\.(\d+)\.(\d+)')
  $mb = [regex]::Match($b, '^(\d+)\.(\d+)\.(\d+)')
  if (-not $ma.Success -or -not $mb.Success) { return $null }
  for ($i = 1; $i -le 3; $i++) {
    $va = [int]$ma.Groups[$i].Value; $vb = [int]$mb.Groups[$i].Value
    if ($va -lt $vb) { return -1 }
    if ($va -gt $vb) { return 1 }
  }
  return 0
}

$needUpgrade = (-not $curVer) -or ($latestVer -and (Compare-SemVerStr $curVer $latestVer) -lt 0)

# 5. 自动升级到 npm 最新版（传 -UpgradePlugin 时执行）
if ($UpgradePlugin -and $needUpgrade) {
  $targetSpec = if ($latestVer) { "dsh-connect-workbuddy@$latestVer" } else { 'dsh-connect-workbuddy@latest' }
  if ($dshCmd) {
    Write-Host "[→] 通过 dsh CLI 安装/升级 $targetSpec ..." -ForegroundColor Cyan
    & dsh plugin --profile $Profile add $targetSpec
    if ($LASTEXITCODE -ne 0) { throw "dsh plugin add 返回退出码 $LASTEXITCODE" }
  } else {
    $pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
    if (-not $pnpmCmd) {
      throw '未找到 dsh CLI 与 pnpm，请由 DSH 内 Agent 调用 plugin_manager 或在 DSH 插件市场更新 dsh-connect-workbuddy'
    }
    if (-not (Test-Path $profileDir)) { New-Item -ItemType Directory -Path $profileDir -Force | Out-Null }
    $pkgFile = Join-Path $profileDir 'package.json'
    $lockFile = Join-Path $profileDir 'pnpm-lock.yaml'
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    if (Test-Path $pkgFile) { Copy-Item $pkgFile "$pkgFile.bak-upwb-$stamp" -Force }
    if (Test-Path $lockFile) { Copy-Item $lockFile "$lockFile.bak-upwb-$stamp" -Force }

    Write-Host "[→] 通过 pnpm 升级 $targetSpec（绕过 24h 等待期）..." -ForegroundColor Cyan
    Push-Location $profileDir
    try {
      & pnpm add $targetSpec --config.minimum-release-age=0
      if ($LASTEXITCODE -ne 0) { throw "pnpm add 返回退出码 $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
    if (Test-Path $pkgFile) {
      $pj = Get-Content $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if (-not $pj.dsh) { $pj | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) }
      if (-not $pj.dsh.profile) { $pj.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{ bundles = @() }) }
      $bundles = @($pj.dsh.profile.bundles)
      if ($bundles -notcontains 'dsh-connect-workbuddy') {
        $pj.dsh.profile.bundles = @($bundles + 'dsh-connect-workbuddy')
        $pj | ConvertTo-Json -Depth 10 | Set-Content -Path $pkgFile -Encoding UTF8
      }
    }
  }
  if (Test-Path $wbPkgPath) {
    $curVer = [string](Get-Content $wbPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
  }
}

if ($curVer) {
  $okMin = (Compare-SemVerStr $curVer '5.14.0') -ge 0
  $isLatest = (-not $latestVer) -or ((Compare-SemVerStr $curVer $latestVer) -ge 0)
  Write-Host ("[{0}] dsh-connect-workbuddy 当前版本: v{1} | 最新检查: {2}" -f $(if ($okMin -and $isLatest) {'✓'} else {'!'}), $curVer, $(if ($isLatest) {'已是最新'} else {"有新版 v$latestVer，请加 -UpgradePlugin 更新"})) -ForegroundColor $(if ($okMin -and $isLatest) {'Green'} else {'Yellow'})
} else {
  Write-Host ("[✗] profile={0} 尚未安装 dsh-connect-workbuddy（可加 -UpgradePlugin 自动安装）" -f $Profile) -ForegroundColor Red
}

# 6. 检查 WorkBuddy 国内版/国际版凭据目录状态（只数文件数，绝不读内容）
$cnVault = Join-Path $dshHome 'workbuddy-vault\cn'
$glVault = Join-Path $dshHome 'workbuddy-vault\global'
$cnCount = if (Test-Path $cnVault) { (Get-ChildItem $cnVault -File -ErrorAction SilentlyContinue).Count } else { 0 }
$glCount = if (Test-Path $glVault) { (Get-ChildItem $glVault -File -ErrorAction SilentlyContinue).Count } else { 0 }
Write-Host ("[{0}] WorkBuddy 国内版缓存凭证: {1} 个 | 国际版缓存凭证: {2} 个" -f $(if ($cnCount -gt 0) {'✓'} else {'!'}), $cnCount, $glCount) -ForegroundColor $(if ($cnCount -gt 0) {'Green'} else {'Yellow'})
if ($glCount -gt 0) {
  Write-Host '    ⚠️ 注意：检测到存在国际版缓存，请务必通知用户在 DSH「设置 → WorkBuddy → 国际版」取消勾选启用！' -ForegroundColor Yellow
}

# 7. 检查本机 QQNT 安装版本（排查 9.9.37+ 收不到消息坑）
foreach ($regPath in @('HKCU:\Software\Tencent\QQNT', 'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT', 'HKLM:\SOFTWARE\Tencent\QQNT')) {
  if (Test-Path $regPath) {
    $installDir = (Get-ItemProperty $regPath -ErrorAction SilentlyContinue).Install
    if ($installDir) {
      $verCfg = Join-Path $installDir 'versions\config.json'
      if (Test-Path $verCfg) {
        $vc = Get-Content $verCfg -Raw -Encoding UTF8 | ConvertFrom-Json
        $qqVer = [string]$vc.curVersion
        $warnVer = ($qqVer -match '^9\.9\.(3[7-9]|[4-9]\d)') -or ($qqVer -match '^9\.9\.9\d')
        Write-Host ("[{0}] 本机 QQNT curVersion: {1}" -f $(if ($warnVer) {'!'} else {'✓'}), $qqVer) -ForegroundColor $(if ($warnVer) {'Yellow'} else {'Green'})
        if ($warnVer) {
          Write-Host '    ⚠️ 提醒：9.9.37+ 存在 Hook 假在线风险，若后续收不到消息需退回 QQNT 9.9.36-53644 并关自动更新！' -ForegroundColor Yellow
        }
      }
      break
    }
  }
}

# 8. 检查 DSH 3080 端口
try {
  $tcp = Test-NetConnection -ComputerName '127.0.0.1' -Port 3080 -InformationLevel Quiet -WarningAction SilentlyContinue
  Write-Host ("[{0}] DSH 端口 127.0.0.1:3080 {1}" -f $(if ($tcp) {'✓'} else {'!'}), $(if ($tcp) {'已监听'} else {'未监听（请先启动 DSH）'})) -ForegroundColor $(if ($tcp) {'Green'} else {'Yellow'})
} catch {}

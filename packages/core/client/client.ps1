# TealBridge client launcher (ASCII-only on purpose: Windows PowerShell 5.1
# reads BOM-less scripts as ANSI, so non-ASCII here would be mangled.)
#   client.ps1          -> start control service if needed, then open the app window
#   client.ps1 -Stop    -> ask the service to exit (bridge keeps running)
#
# Prefers native WebView2 window (TealBridgeClient.exe + WebView2Loader.dll) for crisp
# high-DPI taskbar icons without Edge --app white box borders, falling back to Edge --app
# if WebView2Loader.dll or .NET csc.exe is unavailable.

param([switch]$Stop, [string]$ClientDir = '')

$ErrorActionPreference = 'Stop'
$coreClientDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$here = if ($ClientDir -and (Test-Path $ClientDir)) { (Resolve-Path $ClientDir).Path } else { $coreClientDir }
Set-Location $here

function Test-ClientPort {
  try { return [bool](Get-NetTCPConnection -LocalPort 3199 -State Listen -ErrorAction SilentlyContinue) } catch { return $false }
}

if ($Stop) {
  try {
    $tokFile = Join-Path $here 'logs\.client-token'
    $hdrs = @{}
    if (Test-Path $tokFile) {
      $tok = (Get-Content -LiteralPath $tokFile -Raw -Encoding UTF8).Trim()
      if ($tok) { $hdrs['x-client-token'] = $tok }
    }
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3199/client/api/shutdown' -Headers $hdrs -ContentType 'application/json' -Body '{}' -TimeoutSec 3 | Out-Null
  } catch {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object {
        $_.CommandLine -like '*server.mjs*' -and (
          $_.CommandLine -like "*$here*" -or
          $_.CommandLine -like '*pure-agy*' -or
          $_.CommandLine -like '*pure-dsh*' -or
          $_.CommandLine -like '*TealBridge*'
        )
      } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Get-Process -Name 'TealBridgeClient','HakimiClient','TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Write-Host 'client service stopped (TealBridge bridge keeps running)'
  exit 0
}

$logs = Join-Path $here 'logs'
if (-not (Test-Path $logs)) { New-Item -ItemType Directory -Path $logs | Out-Null }

function Get-ClientPortPid {
  try {
    $c = Get-NetTCPConnection -LocalPort 3199 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return [int]$c.OwningProcess }
  } catch { }
  return 0
}

$portPid = Get-ClientPortPid
if ($portPid -gt 0) {
  $pidFile = Join-Path $logs '.client-pid'
  $expectedPid = 0
  if (Test-Path $pidFile) {
    try { $expectedPid = [int]((Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8).Trim()) } catch { $expectedPid = 0 }
  }
  if ($expectedPid -le 0 -or $portPid -ne $expectedPid) {
    $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$portPid" -ErrorAction SilentlyContinue
    if ($procInfo -and $procInfo.CommandLine -like '*server.mjs*') {
      Write-Host "stopping old/other client on 3199 (PID $portPid) before launching current edition..."
      Stop-Process -Id $portPid -Force -ErrorAction SilentlyContinue
      Get-Process -Name 'TealBridgeClient','HakimiClient','TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
      for ($w = 0; $w -lt 20; $w++) {
        Start-Sleep -Milliseconds 150
        if (-not (Test-ClientPort)) { break }
      }
    }
  }
}

if (-not (Test-ClientPort)) {
  Write-Host 'starting control service on 127.0.0.1:3199 ...'
  Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory $here `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logs 'client.out.log') `
    -RedirectStandardError (Join-Path $logs 'client.err.log')
  $up = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 400
    if (Test-ClientPort) { $up = $true; break }
  }
  if (-not $up) {
    Write-Host 'control service did not start. see logs\client.err.log'
    Read-Host 'press Enter to close'
    exit 1
  }
}

$cscExe = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$icoPath = Join-Path $here 'icon.ico'
if (-not (Test-Path $icoPath)) { $icoPath = Join-Path $coreClientDir 'icon.ico' }

function Test-NeedsBuild([string]$exePath, [string[]]$deps) {
  if (-not (Test-Path $exePath)) { return $true }
  $exeTime = (Get-Item $exePath).LastWriteTimeUtc
  foreach ($d in $deps) {
    if ($d -and (Test-Path $d) -and ((Get-Item $d).LastWriteTimeUtc -gt $exeTime)) {
      return $true
    }
  }
  return $false
}

# Build / refresh TealBridgeTray.exe when source or icon changed.
$trayExe = Join-Path $here 'TealBridgeTray.exe'
$trayCs = Join-Path $coreClientDir 'tray.cs'
if (-not (Test-Path $trayCs)) { $trayCs = Join-Path $here 'tray.cs' }
if ((Test-Path $trayCs) -and (Test-Path $cscExe) -and (Test-NeedsBuild $trayExe @($trayCs, $icoPath))) {
  Get-Process -Name 'TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 200
  try {
    $cscArgs = @('/nologo', '/target:winexe', '/codepage:65001', "/out:$trayExe")
    if (Test-Path $icoPath) { $cscArgs += "/win32icon:$icoPath" }
    $cscArgs += @('/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', $trayCs)
    & $cscExe @cscArgs 2>&1 | Out-Null
  } catch { }
}
if (-not (Test-Path $trayExe)) {
  $legacyTray = Join-Path $here 'HakimiTray.exe'
  if (Test-Path $legacyTray) { $trayExe = $legacyTray }
}

# Ensure signed WebView2Loader.dll (win-x64) is present for native crisp window mode.
$loaderLocal = Join-Path $here 'WebView2Loader.dll'
$loaderCore = Join-Path $coreClientDir 'WebView2Loader.dll'
if ((-not (Test-Path $loaderLocal)) -and (Test-Path $loaderCore)) {
  try { Copy-Item -LiteralPath $loaderCore -Destination $loaderLocal -Force } catch { }
}
if ((-not (Test-Path $loaderLocal)) -and [Environment]::Is64BitOperatingSystem) {
  $expectedSha256 = '37996D81F0F3A13E93549F74F722FCE25D70B00E93E4A470C34B75D7231BFD1D'
  $tmpZip = Join-Path $logs "_tmp_wv2_$PID.zip"
  $tmpDll = Join-Path $logs "_tmp_wv2_$PID.dll"
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    Invoke-WebRequest -Uri 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg' -OutFile $tmpZip -TimeoutSec 15 -UseBasicParsing
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $za = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
    try {
      $entry = $za.Entries | Where-Object { $_.FullName -eq 'runtimes/win-x64/native/WebView2Loader.dll' } | Select-Object -First 1
      if ($entry) {
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $tmpDll, $true)
      }
    } finally {
      $za.Dispose()
    }
    if (Test-Path $tmpDll) {
      $sig = Get-AuthenticodeSignature -FilePath $tmpDll
      $hash = (Get-FileHash -LiteralPath $tmpDll -Algorithm SHA256).Hash
      if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -like '*Microsoft*' -and $hash -eq $expectedSha256) {
        try { Copy-Item -LiteralPath $tmpDll -Destination $loaderCore -Force } catch { }
        Copy-Item -LiteralPath $tmpDll -Destination $loaderLocal -Force
      }
    }
  } catch { }
  finally {
    Remove-Item -LiteralPath $tmpZip, $tmpDll -Force -ErrorAction SilentlyContinue
  }
}

# Build / refresh TealBridgeClient.exe (native WebView2 host) when source or icon changed.
$clientExe = Join-Path $here 'TealBridgeClient.exe'
$launcherCs = Join-Path $coreClientDir 'launcher.cs'
if (-not (Test-Path $launcherCs)) { $launcherCs = Join-Path $here 'launcher.cs' }
if ((Test-Path $loaderLocal) -and (Test-Path $launcherCs) -and (Test-Path $cscExe) -and (Test-NeedsBuild $clientExe @($launcherCs, $icoPath))) {
  Get-Process -Name 'TealBridgeClient','HakimiClient' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 200
  try {
    $cscArgs = @('/nologo', '/target:winexe', '/codepage:65001', '/platform:x64', "/out:$clientExe")
    if (Test-Path $icoPath) { $cscArgs += "/win32icon:$icoPath" }
    $cscArgs += $launcherCs
    & $cscExe @cscArgs 2>&1 | Out-Null
  } catch { }
}

if ((Test-Path $clientExe) -and (Test-Path $loaderLocal)) {
  Start-Process -FilePath $clientExe -WorkingDirectory $here
  exit 0
}

# Fallback: Edge/Chrome app mode when native WebView2 host cannot be compiled/loaded.
$edge = @(
  (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

$profileDir = Join-Path $here 'browser-profile'
$argList = @('--app=http://127.0.0.1:3199/', '--window-size=1240,840', '--no-first-run', '--no-default-browser-check', "--user-data-dir=$profileDir")
$pageTitle = 'TealBridge'
$existing = Get-Process msedge, chrome -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim() -eq $pageTitle }
if ($existing) {
  try {
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.Interaction]::AppActivate($existing[0].Id) | Out-Null
  } catch { }
  Write-Host 'client window already open - brought to front'
} else {
  if ($edge) {
    Start-Process -FilePath $edge -ArgumentList $argList
  } else {
    Start-Process 'http://127.0.0.1:3199/'
  }
}

if (Test-Path $trayExe) {
  if (-not (Get-Process -Name 'TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $trayExe -WorkingDirectory $here
  }
}

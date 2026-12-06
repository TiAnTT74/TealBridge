# TealBridge client launcher (ASCII-only on purpose: Windows PowerShell 5.1
# reads BOM-less scripts as ANSI, so non-ASCII here would be mangled.)
#   client.ps1          -> start control service if needed, then open the app window
#   client.ps1 -Stop    -> ask the service to exit (bridge keeps running)
#
# The window uses its own browser profile (client-profile\) so it never fights
# with the user's normal Edge instance (elevation mismatch -> "Edge not responding").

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
  # Shutting the control service down means the whole client is going away --
  # take the tray with it. A red leftover icon only makes people think something broke.
  Get-Process -Name 'TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue | Stop-Process -Force
  Write-Host 'client service stopped (TealBridge bridge keeps running)'
  exit 0
}

$logs = Join-Path $here 'logs'
if (-not (Test-Path $logs)) { New-Item -ItemType Directory -Path $logs | Out-Null }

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

$edge = @(
  (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

$profileDir = Join-Path $here 'browser-profile'
# 2026-11-09 aligned with launcher.cs: removed --disable-gpu (WebGL falls back to
# SwiftShader software rendering, fish-tank 3D becomes a slideshow). The old
# --disable-features=MouseGestureEnabled did nothing: MouseGestureEnabled is an
# Edge policy, not a feature. The real per-profile switch is
# edge://settings/appearance/browserBehavior -> "Enable mouse gestures" and is
# already off in this profile.
$argList = @('--app=http://127.0.0.1:3199/', '--window-size=1180,820', '--no-first-run', '--no-default-browser-check', "--user-data-dir=$profileDir")

# Single window: Edge/Chrome do NOT dedupe --app windows, every launch opens a new one.
# Look for an existing client window (its title equals the page title) and just focus it.
# The title is built from code points so this file stays pure ASCII (PS 5.1 reads
# BOM-less files as ANSI, so a literal Chinese title here would be mangled).
$pageTitle = 'TealBridge ' + [string][char]0x00B7 + ' ' + [string][char]0x9752 + [char]0x6865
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

# Same as TealBridgeClient.exe: make sure the tray is there once the window is up.
# It is what brings the window back after you close it.
# Build TealBridgeTray.exe on first launch if missing and .NET Framework csc.exe exists.
$trayExe = Join-Path $here 'TealBridgeTray.exe'
$trayCs = Join-Path $coreClientDir 'tray.cs'
if (-not (Test-Path $trayCs)) { $trayCs = Join-Path $here 'tray.cs' }
$cscExe = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if ((-not (Test-Path $trayExe)) -and (Test-Path $trayCs) -and (Test-Path $cscExe)) {
  try {
    $cscArgs = @('/nologo', '/target:winexe', '/codepage:65001', "/out:$trayExe")
    $icoPath = Join-Path $coreClientDir 'icon.ico'
    if (-not (Test-Path $icoPath)) { $icoPath = Join-Path $here 'icon.ico' }
    if (Test-Path $icoPath) { $cscArgs += "/win32icon:$icoPath" }
    $cscArgs += @('/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', $trayCs)
    & $cscExe @cscArgs 2>&1 | Out-Null
  } catch { }
}
if (-not (Test-Path $trayExe)) {
  $legacyTray = Join-Path $here 'HakimiTray.exe'
  if (Test-Path $legacyTray) { $trayExe = $legacyTray }
}
if (Test-Path $trayExe) {
  if (-not (Get-Process -Name 'TealBridgeTray','HakimiTray' -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $trayExe -WorkingDirectory $here
  }
}

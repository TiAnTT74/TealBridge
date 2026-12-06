# Windows local account isolation wizard helper (Admin elevated, pure ASCII)
# Usage:
#   bot-isolation-worker.ps1 -Action Setup -BotUser TealBridgeBot [-ProxyUrl http://127.0.0.1:7890] [-DshHostHome ...] [-AgyExe ...] [-AgyWorkDir ...]
#   bot-isolation-worker.ps1 -Action SwitchBack

param(
  [ValidateSet('Setup', 'SwitchBack')]
  [string]$Action = 'Setup',
  [string]$BotUser = 'TealBridgeBot',
  [string]$OwnerUser = '',
  [string]$ProxyUrl = '',
  [string]$DshHostHome = '',
  [string]$AgyExe = '',
  [string]$AgyWorkDir = '',
  [string]$DataDir = '',
  [string]$TaskName = 'TealBridge-Bridge',
  [int]$Port = 3100,
  [switch]$SkipAgyLogin,
  [string]$ArgsFile = '',
  [string]$BridgeDir = ''
)

$ErrorActionPreference = 'Stop'
if ($ArgsFile -and (Test-Path -LiteralPath $ArgsFile)) {
  try {
    $argObj = Get-Content -LiteralPath $ArgsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($argObj.Action) { $Action = [string]$argObj.Action }
    if ($argObj.BotUser) { $BotUser = [string]$argObj.BotUser }
    if ($argObj.OwnerUser) { $OwnerUser = [string]$argObj.OwnerUser }
    if ($argObj.ProxyUrl) { $ProxyUrl = [string]$argObj.ProxyUrl }
    if ($argObj.DshHostHome) { $DshHostHome = [string]$argObj.DshHostHome }
    if ($argObj.AgyExe) { $AgyExe = [string]$argObj.AgyExe }
    if ($argObj.AgyWorkDir) { $AgyWorkDir = [string]$argObj.AgyWorkDir }
    if ($argObj.DataDir) { $DataDir = [string]$argObj.DataDir }
    if ($argObj.TaskName) { $TaskName = [string]$argObj.TaskName }
    if ($argObj.BridgeDir) { $BridgeDir = [string]$argObj.BridgeDir }
    if ($argObj.Port) { $Port = [int]$argObj.Port }
    if ($argObj.SkipAgyLogin) { $SkipAgyLogin = $true }
  } catch {
    throw "Failed to parse ArgsFile ($ArgsFile): $($_.Exception.Message)"
  } finally {
    Remove-Item -LiteralPath $ArgsFile -Force -ErrorAction SilentlyContinue
  }
}
if ($Action -notin @('Setup', 'SwitchBack')) { throw "Invalid Action: $Action" }
if ($Port -lt 1 -or $Port -gt 65535) { throw "Invalid Port: $Port" }
if (-not ($BotUser -match '^[A-Za-z0-9_.-]{1,20}$')) { throw "Invalid BotUser: $BotUser" }

$clientDir = $PSScriptRoot
$bridgeDir = if ($BridgeDir -and (Test-Path -LiteralPath $BridgeDir)) { [IO.Path]::GetFullPath($BridgeDir) } else { Join-Path (Split-Path $clientDir -Parent) 'bridge' }
$rootDir = Split-Path $bridgeDir -Parent

function Resolve-EffectiveDataDir([string]$Explicit) {
  if ($Explicit -and $Explicit.Trim()) { return [IO.Path]::GetFullPath($Explicit.Trim()) }
  foreach ($ev in @($env:TEALBRIDGE_DATA_DIR, $env:HAKIMI_DATA_DIR, $env:QQ_BRIDGE_DATA_DIR, $env:QQ_CAT_DATA_DIR)) {
    if ($ev -and $ev.Trim()) { return [IO.Path]::GetFullPath($ev.Trim()) }
  }
  $portableCfg = Join-Path $bridgeDir 'config.json'
  if (Test-Path $portableCfg) { return $bridgeDir }
  return (Join-Path $rootDir 'data')
}
$resolvedDataDir = Resolve-EffectiveDataDir $DataDir

function Assert-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '[ERROR] Administrator privileges required.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
  }
}

function Pause-Exit([int]$Code) {
  Write-Host ''
  Read-Host 'Press Enter to close this window'
  exit $Code
}

trap {
  Write-Host ('[ERROR] ' + $_.Exception.Message) -ForegroundColor Red
  Pause-Exit 1
}

function Ensure-LsaBatchHelper {
  if ('LsaBatchHelper' -as [type]) { return }
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class LsaBatchHelper {
  [StructLayout(LayoutKind.Sequential)]
  private struct LSA_UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct LSA_OBJECT_ATTRIBUTES {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [DllImport("advapi32.dll", SetLastError = true, PreserveSig = true)]
  private static extern uint LsaOpenPolicy(
    IntPtr SystemName,
    ref LSA_OBJECT_ATTRIBUTES ObjectAttributes,
    uint DesiredAccess,
    out IntPtr PolicyHandle);

  [DllImport("advapi32.dll", SetLastError = true, PreserveSig = true)]
  private static extern uint LsaAddAccountRights(
    IntPtr PolicyHandle,
    byte[] AccountSid,
    LSA_UNICODE_STRING[] UserRights,
    uint CountOfRights);

  [DllImport("advapi32.dll")]
  private static extern uint LsaClose(IntPtr ObjectHandle);

  [DllImport("advapi32.dll")]
  private static extern uint LsaNtStatusToWinError(uint status);

  public static uint GrantBatchLogon(byte[] sidBytes) {
    var attr = new LSA_OBJECT_ATTRIBUTES();
    attr.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
    IntPtr policy;
    uint st = LsaOpenPolicy(IntPtr.Zero, ref attr, 0x000F0FFF, out policy);
    if (st != 0) return LsaNtStatusToWinError(st);
    try {
      string right = "SeBatchLogonRight";
      var lus = new LSA_UNICODE_STRING();
      lus.Length = (ushort)(right.Length * 2);
      lus.MaximumLength = (ushort)((right.Length + 1) * 2);
      lus.Buffer = Marshal.StringToHGlobalUni(right);
      try {
        st = LsaAddAccountRights(policy, sidBytes, new[] { lus }, 1);
        return st == 0 ? 0 : LsaNtStatusToWinError(st);
      } finally {
        Marshal.FreeHGlobal(lus.Buffer);
      }
    } finally {
      LsaClose(policy);
    }
  }
}
"@
}

function Ensure-WinLogonRunner {
  if ('WinLogonRunner' -as [type]) { return }
  Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WinLogonRunner {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CreateProcessWithLogonW(
    string lpUsername,
    string lpDomain,
    string lpPassword,
    uint dwLogonFlags,
    string lpApplicationName,
    string lpCommandLine,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  public static int RunAndWait(string user, string domain, string password, string commandLine, string workDir, string title) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpTitle = title;
    PROCESS_INFORMATION pi;
    bool ok = CreateProcessWithLogonW(user, domain, password, 1u, null, commandLine, 0x00000010u, IntPtr.Zero, workDir, ref si, out pi);
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      WaitForSingleObject(pi.hProcess, 0xFFFFFFFFu);
      return pi.dwProcessId;
    } finally {
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
    }
  }
}
"@
}

function Stop-RunningBridge {
  try { & schtasks.exe /end /tn $TaskName 2>$null | Out-Null } catch {}
  $guards = Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*start.bat*' -and $_.CommandLine -notlike '*restart.bat*' }
  foreach ($g in $guards) { Stop-Process -Id $g.ProcessId -Force -ErrorAction SilentlyContinue }
  $live = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*src/bridge.js*' -or $_.CommandLine -like '*src\bridge.js*' }
  foreach ($n in $live) { Stop-Process -Id $n.ProcessId -Force -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 30; $i++) {
    $busy = $false
    try {
      $c = New-Object Net.Sockets.TcpClient
      $iar = $c.BeginConnect('127.0.0.1', $Port, $null, $null)
      if ($iar.AsyncWaitHandle.WaitOne(200)) { $c.EndConnect($iar); $busy = $true }
      $c.Close()
    } catch {}
    if (-not $busy) { break }
    Start-Sleep -Milliseconds 300
  }
  $lock = Join-Path $resolvedDataDir 'state\bridge.lock'
  if (Test-Path $lock) { Remove-Item $lock -Force -ErrorAction SilentlyContinue }
}

function Wait-BridgePort([int]$TimeoutSec = 30) {
  $loops = $TimeoutSec * 2
  for ($i = 0; $i -lt $loops; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $c = New-Object Net.Sockets.TcpClient
      $iar = $c.BeginConnect('127.0.0.1', $Port, $null, $null)
      if ($iar.AsyncWaitHandle.WaitOne(250)) {
        $c.EndConnect($iar)
        $c.Close()
        return $true
      }
      $c.Close()
    } catch {}
  }
  return $false
}

function Find-AgyExe([string]$Hint) {
  if ($Hint -and (Test-Path $Hint)) { return $Hint }
  $probe = Join-Path $rootDir 'agy-probe\agy.exe'
  if (Test-Path $probe) { return $probe }
  $cmd = Get-Command 'agy.exe' -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $cmd2 = Get-Command 'agy' -ErrorAction SilentlyContinue
  if ($cmd2) { return $cmd2.Source }
  return ''
}

function Grant-AclSafe([string]$TargetPath, [string]$Account, [string]$Rights, [switch]$Recursive) {
  if (-not (Test-Path $TargetPath)) { return }
  if ($Recursive) {
    & icacls $TargetPath /T /C /grant "${Account}:R" 2>$null | Out-Null
  }
  & icacls $TargetPath /grant "${Account}:$Rights" 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "icacls failed on $TargetPath for $Account ($Rights)"
  }
}

Assert-Admin

if ($Action -eq 'SwitchBack') {
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host "  Switch Bridge Back to Desktop User ($env:USERNAME)" -ForegroundColor Cyan
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host '[1/2] Removing Scheduled Task and stopping isolated bridge...'
  Stop-RunningBridge
  try {
    $svc = New-Object -ComObject 'Schedule.Service'
    $svc.Connect()
    $svc.GetFolder('\').DeleteTask($TaskName, 0)
    Write-Host "  OK: Deleted task \$TaskName" -ForegroundColor Green
  } catch {
    Write-Host "  Info: Task \$TaskName not present" -ForegroundColor DarkGray
  }
  Write-Host '[2/2] Starting bridge under desktop user...'
  $vbs = Join-Path $bridgeDir 'start-silent.vbs'
  $bat = Join-Path $bridgeDir 'start.bat'
  if (Test-Path $vbs) {
    Start-Process -FilePath 'wscript.exe' -ArgumentList "//B `"$vbs`"" -WorkingDirectory $bridgeDir | Out-Null
  } elseif (Test-Path $bat) {
    Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$bat`"" -WorkingDirectory $bridgeDir -WindowStyle Hidden | Out-Null
  }
  if (Wait-BridgePort 30) {
    Write-Host "  OK: Bridge is back online on 127.0.0.1:$Port" -ForegroundColor Green
    Pause-Exit 0
  } else {
    Write-Host "  [WARN] Bridge did not answer within 30s; you can click Start in Client UI." -ForegroundColor Yellow
    Pause-Exit 1
  }
}

# === Setup Flow ===
if ($BotUser -notmatch '^[A-Za-z0-9_-]{1,20}$') {
  Write-Host "[ERROR] Invalid BotUser name: $BotUser (allowed: letters, digits, - and _)" -ForegroundColor Red
  Pause-Exit 1
}

$computer = $env:COMPUTERNAME
if (-not $OwnerUser) { $OwnerUser = "$computer\$env:USERNAME" }
elseif ($OwnerUser -notmatch '\\') { $OwnerUser = "$computer\$OwnerUser" }
$ownerShort = ($OwnerUser -split '\\')[-1]
if ($BotUser -ieq $ownerShort) {
  Write-Host "[ERROR] Isolated account ($BotUser) cannot be the same as desktop user ($ownerShort)." -ForegroundColor Red
  Pause-Exit 1
}

$nodeCmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $nodeExe)) {
  Write-Host "[ERROR] Node.js not found: $nodeExe" -ForegroundColor Red
  Pause-Exit 1
}

$botFull = "$computer\$BotUser"
$cfgPath = Join-Path $resolvedDataDir 'config.json'
if (-not (Test-Path $cfgPath)) {
  Write-Host "[ERROR] Bridge config.json not found: $cfgPath" -ForegroundColor Red
  Pause-Exit 1
}

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "  Windows Local Account Isolation Wizard -> $botFull" -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

# [1/5] Password & Account
$existingUser = Get-LocalUser -Name $BotUser -ErrorAction SilentlyContinue
if ($existingUser) {
  Write-Host "[1/5] Local user $BotUser already exists. Enter its Windows password (also used to sync/register background task):" -ForegroundColor Yellow
  $secPwd = Read-Host "Password for $BotUser" -AsSecureString
  if ($secPwd.Length -eq 0) {
    Write-Host '[ERROR] Empty password is not allowed for Windows background tasks.' -ForegroundColor Red
    Pause-Exit 1
  }
  & net.exe user $BotUser | Out-Null
} else {
  Write-Host "[1/5] Create local Windows account '$BotUser'. Set a password (will NOT disconnect UU Remote):" -ForegroundColor Yellow
  $secPwd = Read-Host "New password for $BotUser" -AsSecureString
  if ($secPwd.Length -eq 0) {
    Write-Host '[ERROR] Empty password is not allowed.' -ForegroundColor Red
    Pause-Exit 1
  }
  $secPwd2 = Read-Host "Confirm password for $BotUser" -AsSecureString
  $b1 = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
  $b2 = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd2)
  $p1 = [Runtime.InteropServices.Marshal]::PtrToStringAuto($b1)
  $p2 = [Runtime.InteropServices.Marshal]::PtrToStringAuto($b2)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b1)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b2)
  if ($p1 -cne $p2) {
    $p1 = $null; $p2 = $null
    Write-Host '[ERROR] Passwords did not match.' -ForegroundColor Red
    Pause-Exit 1
  }
  $p2 = $null
  New-LocalUser -Name $BotUser -Password $secPwd -Description 'TealBridge QQ Bridge isolated account' -PasswordNeverExpires -ErrorAction Stop | Out-Null
  $p1 = $null
  Write-Host "  OK: Created local user $botFull (PasswordNeverExpires=True)" -ForegroundColor Green
}

try {
  Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True AND Name='$BotUser'" -ErrorAction SilentlyContinue |
    Set-CimInstance -Property @{ PasswordNeverExpires = $true } -ErrorAction SilentlyContinue | Out-Null
} catch {}

# Ensure working directory & agy.exe
$cfgObj = [IO.File]::ReadAllText($cfgPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$hasAgySection = ($null -ne $cfgObj.PSObject.Properties['antigravityCli'])
if ($hasAgySection -and $cfgObj.antigravityCli) {
  if (-not $AgyExe -and $cfgObj.antigravityCli.cliPath) { $AgyExe = [string]$cfgObj.antigravityCli.cliPath }
  if (-not $ProxyUrl -and $cfgObj.antigravityCli.proxyUrl) { $ProxyUrl = [string]$cfgObj.antigravityCli.proxyUrl }
  if (-not $AgyWorkDir -and $cfgObj.antigravityCli.workspaceDir) {
    $wdRaw = [string]$cfgObj.antigravityCli.workspaceDir
    $AgyWorkDir = if ([IO.Path]::IsPathRooted($wdRaw)) { $wdRaw } else { [IO.Path]::GetFullPath((Join-Path $bridgeDir $wdRaw)) }
  }
}
$resolvedAgy = if ($hasAgySection -and -not $SkipAgyLogin) { Find-AgyExe $AgyExe } else { '' }
if (-not $AgyWorkDir) {
  $sib = Join-Path $rootDir 'agy-TealBridge'
  $sib2 = Join-Path $rootDir 'agy-workspace'
  if (Test-Path $sib) { $AgyWorkDir = $sib }
  elseif (Test-Path $sib2) { $AgyWorkDir = $sib2 }
  else { $AgyWorkDir = $bridgeDir }
}
if (-not (Test-Path $AgyWorkDir)) { New-Item -ItemType Directory -Path $AgyWorkDir -Force | Out-Null }

# [2/5] ACLs, SeBatchLogonRight & config.json
Write-Host '[2/5] Granting least-privilege ACLs & SeBatchLogonRight...' -ForegroundColor Cyan
$stateDir = Join-Path $resolvedDataDir 'state'
if (-not (Test-Path $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }

# Grant bot read/modify on bridge, separated DATA_DIR & workspace (keeps host .gemini and client/ logs private)
& icacls $bridgeDir /grant "${botFull}:(OI)(CI)M" 2>$null | Out-Null
$monorepoRoot = Split-Path $rootDir -Parent
$coreDir = if ($monorepoRoot) { Join-Path $monorepoRoot 'packages\core' } else { '' }
if ($coreDir -and (Test-Path -LiteralPath $coreDir)) {
  & icacls $coreDir /grant "${botFull}:(OI)(CI)RX" 2>$null | Out-Null
  $rootModules = Join-Path $monorepoRoot 'node_modules'
  if (Test-Path -LiteralPath $rootModules) {
    & icacls $rootModules /grant "${botFull}:(OI)(CI)RX" 2>$null | Out-Null
  }
  $rootPkg = Join-Path $monorepoRoot 'package.json'
  if (Test-Path -LiteralPath $rootPkg) {
    & icacls $rootPkg /grant "${botFull}:R" 2>$null | Out-Null
  }
}
if ($resolvedDataDir -and ($resolvedDataDir -ne $bridgeDir)) {
  & icacls $resolvedDataDir /grant "${botFull}:(OI)(CI)M" 2>$null | Out-Null
}
if ($AgyWorkDir -and ($AgyWorkDir -ne $bridgeDir)) {
  & icacls $AgyWorkDir /grant "${botFull}:(OI)(CI)M" 2>$null | Out-Null
}
Grant-AclSafe $cfgPath $botFull 'F'
& icacls $stateDir /T /C /grant "${botFull}:F" 2>$null | Out-Null
Grant-AclSafe $stateDir $botFull '(OI)(CI)F'

if ($resolvedAgy -and (Test-Path $resolvedAgy)) {
  $agyDir = Split-Path $resolvedAgy -Parent
  & icacls $agyDir /grant "${botFull}:(OI)(CI)RX" 2>$null | Out-Null
}

$ffmpegCand = if ($cfgObj.socialV2 -and $cfgObj.socialV2.voice) { [string]$cfgObj.socialV2.voice.ffmpegPath } else { '' }
if (-not $ffmpegCand -or -not (Test-Path $ffmpegCand)) {
  $ffCmd = Get-Command 'ffmpeg.exe' -ErrorAction SilentlyContinue
  if ($ffCmd) { $ffmpegCand = $ffCmd.Source }
}
if ($ffmpegCand -and (Test-Path $ffmpegCand)) {
  $ffDir = Split-Path $ffmpegCand -Parent
  if ($env:USERPROFILE -and $ffDir.StartsWith($env:USERPROFILE, [StringComparison]::OrdinalIgnoreCase)) {
    & icacls $ffDir /grant "${botFull}:(OI)(CI)RX" 2>$null | Out-Null
  }
  & $nodeExe -e "
    const fs = require('fs');
    const c = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    if (!c.socialV2?.voice?.ffmpegPath) {
      c.socialV2 = c.socialV2 || {};
      c.socialV2.voice = c.socialV2.voice || {};
      c.socialV2.voice.ffmpegPath = process.argv[2];
      fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2) + '\n', 'utf8');
    }
  " $cfgPath $ffmpegCand
}

if (-not $DshHostHome) {
  $cand = Join-Path $env:USERPROFILE '.dsh'
  if (Test-Path $cand) { $DshHostHome = $cand }
}
if ($DshHostHome -and (Test-Path $DshHostHome)) {
  Grant-AclSafe $DshHostHome $botFull '(OI)(CI)R'
  & $nodeExe -e "
    const fs = require('fs');
    const p = process.argv[1];
    const dsh = process.argv[2];
    const px = process.argv[3];
    const c = JSON.parse(fs.readFileSync(p, 'utf8'));
    c.dsh = c.dsh || {};
    c.dsh.homeDir = dsh;
    if (px && c.antigravityCli && !c.antigravityCli.proxyUrl) c.antigravityCli.proxyUrl = px;
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n', 'utf8');
  " $cfgPath $DshHostHome $ProxyUrl
  Write-Host "  OK: Linked host DSH home (read-only): $DshHostHome" -ForegroundColor Green
} elseif ($ProxyUrl) {
  & $nodeExe -e "
    const fs = require('fs');
    const p = process.argv[1];
    const px = process.argv[2];
    const c = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (px && c.antigravityCli && !c.antigravityCli.proxyUrl) {
      c.antigravityCli.proxyUrl = px;
      fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n', 'utf8');
    }
  " $cfgPath $ProxyUrl
}

Ensure-LsaBatchHelper
$ownerSidObj = ([System.Security.Principal.NTAccount]$OwnerUser).Translate([System.Security.Principal.SecurityIdentifier])
$botSidObj = ([System.Security.Principal.NTAccount]$botFull).Translate([System.Security.Principal.SecurityIdentifier])
$ownerSid = $ownerSidObj.Value
$botSid = $botSidObj.Value
$botSidBytes = New-Object byte[] ($botSidObj.BinaryLength)
$botSidObj.GetBinaryForm($botSidBytes, 0)

$lsaErr = [LsaBatchHelper]::GrantBatchLogon($botSidBytes)
if ($lsaErr -ne 0) {
  Write-Host "[ERROR] Failed to grant SeBatchLogonRight to $botFull (Win32=$lsaErr)" -ForegroundColor Red
  Pause-Exit 1
}
Write-Host "  OK: ACLs & SeBatchLogonRight ready for $botFull" -ForegroundColor Green

# [3/5] Google OAuth Login in isolated user context (without switching desktop)
Write-Host ''
if ($SkipAgyLogin -or (-not $hasAgySection)) {
  Write-Host '[3/5] Non-AGY mode detected; skipping Google OAuth popup.' -ForegroundColor DarkGray
  $doLogin = 'N'
} else {
  Write-Host '[3/5] Isolated Google OAuth Login (UU Remote stays connected!)' -ForegroundColor Yellow
  $doLogin = 'Y'
  if (Test-Path "C:\Users\$BotUser") {
    $ans = Read-Host "Launch isolated login window for $BotUser now? [Y/n] (enter 'n' if already logged in)"
    if ($ans -match '^[nN]') { $doLogin = 'N' }
  }
}

if ($doLogin -eq 'Y') {
  if (-not $resolvedAgy) {
    Write-Host '[WARN] agy.exe not found automatically; opening isolated PowerShell so you can run agy manually.' -ForegroundColor Yellow
  } else {
    Write-Host "  Opening isolated window for $botFull..." -ForegroundColor Cyan
    Write-Host '  Guide inside popup window:' -ForegroundColor White
    Write-Host '    1) Press Enter on [1. Google OAuth] and finish sign-in in browser' -ForegroundColor Gray
    Write-Host '       (If browser cannot open Google, turn ON proxy TUN mode for login, then turn it OFF)' -ForegroundColor DarkGray
    Write-Host '    2) On Color scheme / Terms screens, press Enter to accept defaults' -ForegroundColor Gray
    Write-Host '    3) On workspace trust prompt, choose [Yes, I trust this folder]' -ForegroundColor Gray
    Write-Host '    4) Then close that popup window (or type exit) to continue!' -ForegroundColor Gray
  }

  Ensure-WinLogonRunner
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
  $plainForProc = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)

  $loginScript = Join-Path $AgyWorkDir '_isolated-login-tmp.ps1'
  try {
    $escapedAgy = $resolvedAgy -replace "'", "''"
    $proxyPrefix = if ($ProxyUrl) {
      $ep = $ProxyUrl -replace "'", "''"
      $winInetVal = ''
      try {
        $u = [Uri]$ProxyUrl
        $hp = if ($u.Port -gt 0) { "$($u.Host):$($u.Port)" } else { $u.Host }
        $winInetVal = if ($u.Scheme -like 'socks*') { "socks=$hp" } else { $hp }
      } catch {}
      $winInetCmd = if ($winInetVal) {
        $ew = $winInetVal -replace "'", "''"
        "`$rk='HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'; if(-not (Test-Path `$rk)){New-Item -Path `$rk -Force|Out-Null}; Set-ItemProperty -Path `$rk -Name ProxyEnable -Value 1 -Type DWord -Force; Set-ItemProperty -Path `$rk -Name ProxyServer -Value '$ew' -Type String -Force; Set-ItemProperty -Path `$rk -Name ProxyOverride -Value '<local>' -Type String -Force; "
      } else { '' }
      "`$env:HTTP_PROXY='$ep'; `$env:HTTPS_PROXY='$ep'; `$env:ALL_PROXY='$ep'; $winInetCmd"
    } else { '' }
    $launchCmd = if ($resolvedAgy) { "& '$escapedAgy'" } else { 'Write-Host "Run agy login here, then type exit"' }
    # Write a temp .ps1 in $AgyWorkDir instead of -EncodedCommand: CreateProcessWithLogonW caps lpCommandLine at 1024 chars.
    $inner = "$proxyPrefix`r`nWrite-Host '=== Isolated Login ($botFull) ==='`r`n$launchCmd`r`n"
    [IO.File]::WriteAllText($loginScript, $inner, [Text.UTF8Encoding]::new($true))
    $psExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $cmdLine = "`"$psExe`" -NoProfile -ExecutionPolicy Bypass -NoExit -File `"$loginScript`""
    Write-Host '  Waiting for you to finish Google login and close the popup window...' -ForegroundColor Yellow
    [void][WinLogonRunner]::RunAndWait($BotUser, $computer, $plainForProc, $cmdLine, $AgyWorkDir, "Isolated Login ($botFull)")
  } catch {
    Write-Host "[ERROR] Could not launch login window as $botFull (check password/permissions): $($_.Exception.Message)" -ForegroundColor Red
    Pause-Exit 1
  } finally {
    $plainForProc = $null
    if (Test-Path -LiteralPath $loginScript) {
      Remove-Item -LiteralPath $loginScript -Force -ErrorAction SilentlyContinue
    }
  }
  Write-Host '  OK: Login window closed, continuing...' -ForegroundColor Green
}

# [4/5] Stop old bridge & register Scheduled Task
Write-Host "[4/5] Stopping old bridge & registering Scheduled Task \$TaskName..." -ForegroundColor Cyan
Stop-RunningBridge
foreach ($legName in @('Hakimi-Bridge', 'TianQing-Bridge')) {
  if ($legName -ieq $TaskName) { continue }
  $legTask = Get-ScheduledTask -TaskName $legName -ErrorAction SilentlyContinue
  if ($legTask -and ([string]$legTask.State -ne 'Disabled')) {
    try { & schtasks.exe /end /tn $legName 2>$null | Out-Null } catch {}
    try {
      Disable-ScheduledTask -TaskName $legName -ErrorAction SilentlyContinue | Out-Null
      Write-Host "  Info: Disabled legacy task \$legName to prevent port $Port conflict (definition kept)." -ForegroundColor Yellow
    } catch {}
  }
}

$sddl = "D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;$ownerSid)(A;;FRFX;;;$botSid)"
$svc = New-Object -ComObject 'Schedule.Service'
$svc.Connect()
$rootFolder = $svc.GetFolder('\')
try { $rootFolder.DeleteTask($TaskName, 0) } catch {}

$td = $svc.NewTask(0)
$td.RegistrationInfo.Description = "TealBridge QQ Bridge running isolated under $botFull"
$td.RegistrationInfo.Author = $OwnerUser
$td.Principal.UserId = $botFull
$td.Principal.LogonType = 1
$td.Principal.RunLevel = 0
$td.Settings.Enabled = $true
$td.Settings.AllowDemandStart = $true
$td.Settings.DisallowStartIfOnBatteries = $false
$td.Settings.StopIfGoingOnBatteries = $false
$td.Settings.ExecutionTimeLimit = 'PT0S'
$td.Settings.MultipleInstances = 2
$td.Settings.RestartInterval = 'PT1M'
$td.Settings.RestartCount = 999
$td.Settings.Hidden = $true

$trigger = $td.Triggers.Create(8)
$trigger.Enabled = $true

$taskAction = $td.Actions.Create(0)
$taskAction.Path = $nodeExe
$defaultSiblingData = Join-Path $rootDir 'data'
if ($resolvedDataDir -and ($resolvedDataDir -ne $defaultSiblingData) -and ($resolvedDataDir -ne $bridgeDir)) {
  $cleanDataArg = $resolvedDataDir.TrimEnd('\')
  $escData = $cleanDataArg.Replace('"', '\"')
  $taskAction.Arguments = "-e `"process.env.TEALBRIDGE_DATA_DIR=process.argv[1];import('./src/bridge.js')`" `"$escData`""
} else {
  $taskAction.Arguments = 'src/bridge.js'
}
$taskAction.WorkingDirectory = $bridgeDir

$bstrTask = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
$plainPwd = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrTask)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrTask)

try {
  $rootFolder.RegisterTaskDefinition($TaskName, $td, 6, $botFull, $plainPwd, 1, $sddl) | Out-Null
} finally {
  $plainPwd = $null
  [GC]::Collect()
}
Write-Host "  OK: Registered \$TaskName (non-admin control granted to $OwnerUser)" -ForegroundColor Green

# [5/5] Start & verify
Write-Host "[5/5] Starting bridge under $botFull and verifying 127.0.0.1:$Port..." -ForegroundColor Cyan
& wevtutil.exe sl 'Microsoft-Windows-TaskScheduler/Operational' /e:true 2>$null | Out-Null
Start-ScheduledTask -TaskName $TaskName

if (-not (Wait-BridgePort 30)) {
  $ti = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
  $hex = if ($ti) { ('0x{0:X8}' -f ([uint32]$ti.LastTaskResult)) } else { 'unknown' }
  Write-Host "[ERROR] Task started but 127.0.0.1:$Port did not answer within 30s (LastTaskResult=$hex)" -ForegroundColor Red
  Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 15 -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -like "*$TaskName*" } |
    Select-Object -First 5 TimeCreated, Id, Message | Format-List
  Pause-Exit 1
}

try {
  $tok = [IO.File]::ReadAllText((Join-Path $stateDir 'console-token'), [Text.Encoding]::UTF8).Trim()
  $st = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/status" -Headers @{ 'x-console-token' = $tok } -TimeoutSec 4
  Write-Host ("  OK: osUser=" + $st.chatBrain.osUser + " | accountEmail=" + $st.chatBrain.accountEmail + " | dshReady=" + $st.dshReady) -ForegroundColor Green
} catch {
  Write-Host "  OK: Port $Port is live! Refresh Client UI to view account details." -ForegroundColor Green
}

Pause-Exit 0

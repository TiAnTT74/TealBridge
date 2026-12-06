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
  [string]$BridgeDir = '',
  [switch]$NoGui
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

$script:progForm = $null
$script:consoleHidden = $false
$script:traceLog = Join-Path (Join-Path $clientDir 'logs') 'isolation-wizard.log'

function Write-WizardTrace([string]$Msg) {
  try {
    $ld = Split-Path $script:traceLog -Parent
    if (-not (Test-Path -LiteralPath $ld)) { New-Item -ItemType Directory -Path $ld -Force | Out-Null }
    $line = ("[{0}] pid={1} {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $PID, $Msg)
    [IO.File]::AppendAllText($script:traceLog, $line + "`r`n", [Text.Encoding]::UTF8)
  } catch {}
}

Write-WizardTrace ("launched Action={0} BotUser={1} NoGui={2}" -f $Action, $BotUser, $NoGui)

function Write-WizardStep([int]$Pct, [string]$StatusText, [string]$LogLine, [string]$Color = 'White') {
  if ($LogLine) { Write-Host $LogLine -ForegroundColor $Color }
  if ($null -ne $script:progForm) {
    try { $script:progForm.UpdateProgress($Pct, $StatusText, $LogLine) } catch {}
  }
}

function Pause-Exit([int]$Code) {
  if ($null -ne $script:progForm) {
    try {
      $script:progForm.Finish($Code -eq 0)
      exit $Code
    } catch {}
  }
  if ($script:consoleHidden -and ('IsolationUiHelper' -as [type])) {
    try { [IsolationUiHelper]::ShowConsoleWindow() } catch {}
  }
  Write-Host ''
  Read-Host 'Press Enter to close this window'
  exit $Code
}

trap {
  $msg = '[ERROR] ' + $_.Exception.Message
  Write-Host $msg -ForegroundColor Red
  if ($null -ne $script:progForm) {
    try {
      $script:progForm.UpdateProgress(-1, $msg, $msg)
      $script:progForm.Finish($false)
      exit 1
    } catch {}
  }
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
using System.Threading.Tasks;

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
    si.dwFlags = 1;
    si.wShowWindow = 1;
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

  public static Task<int> StartAsync(string user, string domain, string password, string commandLine, string workDir, string title) {
    return Task<int>.Factory.StartNew(delegate {
      return RunAndWait(user, domain, password, commandLine, workDir, title);
    }, TaskCreationOptions.LongRunning);
  }
}
"@
}

function Ensure-IsolationUiHelper {
  if ('IsolationUiHelper' -as [type]) { return }
  Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Security;
using System.Text.RegularExpressions;
using System.Windows.Forms;

public sealed class IsolationSetupResult {
  public bool Confirmed;
  public string BotUser;
  public string ProxyUrl;
  public bool DoLogin;
  public SecureString Password;
}

public sealed class IsolationProgressForm : Form {
  private readonly Label lblStatus;
  private readonly ProgressBar bar;
  private readonly TextBox txtLog;
  private readonly Button btnClose;
  private bool finished;

  public IsolationProgressForm(string botFull) {
    this.Text = "\u6b63\u5728\u914d\u7f6e\u8d26\u6237\u9694\u79bb\u4e0e\u91cd\u65b0\u767b\u5f55";
    this.StartPosition = FormStartPosition.CenterScreen;
    this.FormBorderStyle = FormBorderStyle.Sizable;
    this.MaximizeBox = false;
    this.ShowInTaskbar = true;
    this.BackColor = Color.White;
    this.Font = new Font("Microsoft YaHei UI", 9.5f);
    float s = 1.0f;
    using (var g = this.CreateGraphics()) { s = Math.Max(1.0f, g.DpiX / 96f); }
    int w = (int)Math.Round(600 * s);
    int h = (int)Math.Round(440 * s);
    this.Size = new Size(w, h);
    this.MinimumSize = new Size((int)Math.Round(500 * s), (int)Math.Round(360 * s));

    var tlp = new TableLayoutPanel();
    tlp.Dock = DockStyle.Fill;
    tlp.ColumnCount = 1;
    tlp.RowCount = 5;
    tlp.Padding = new Padding((int)Math.Round(18 * s), (int)Math.Round(14 * s), (int)Math.Round(18 * s), (int)Math.Round(14 * s));
    tlp.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
    tlp.RowStyles.Add(new RowStyle(SizeType.AutoSize));
    tlp.RowStyles.Add(new RowStyle(SizeType.AutoSize));
    tlp.RowStyles.Add(new RowStyle(SizeType.AutoSize));
    tlp.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));
    tlp.RowStyles.Add(new RowStyle(SizeType.AutoSize));

    var lblHead = new Label();
    lblHead.Text = "\u76ee\u6807\u9694\u79bb\u8d26\u6237\uff1a" + botFull;
    lblHead.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold);
    lblHead.AutoSize = true;
    lblHead.Margin = new Padding(0, 0, 0, (int)Math.Round(6 * s));
    tlp.Controls.Add(lblHead, 0, 0);

    this.lblStatus = new Label();
    this.lblStatus.Text = "\u51c6\u5907\u5f00\u59cb...";
    this.lblStatus.ForeColor = Color.FromArgb(40, 72, 130);
    this.lblStatus.AutoSize = true;
    this.lblStatus.Margin = new Padding(0, 0, 0, (int)Math.Round(8 * s));
    tlp.Controls.Add(this.lblStatus, 0, 1);

    this.bar = new ProgressBar();
    this.bar.Dock = DockStyle.Fill;
    this.bar.Height = (int)Math.Round(18 * s);
    this.bar.Minimum = 0;
    this.bar.Maximum = 100;
    this.bar.Value = 5;
    this.bar.Margin = new Padding(0, 0, 0, (int)Math.Round(10 * s));
    tlp.Controls.Add(this.bar, 0, 2);

    this.txtLog = new TextBox();
    this.txtLog.Multiline = true;
    this.txtLog.ReadOnly = true;
    this.txtLog.ScrollBars = ScrollBars.Vertical;
    this.txtLog.BackColor = Color.FromArgb(247, 249, 252);
    this.txtLog.Font = new Font("Consolas", 9f);
    this.txtLog.Dock = DockStyle.Fill;
    this.txtLog.Margin = new Padding(0, 0, 0, (int)Math.Round(12 * s));
    tlp.Controls.Add(this.txtLog, 0, 3);

    this.btnClose = new Button();
    this.btnClose.Text = "\u6b63\u5728\u6267\u884c\uff0c\u8bf7\u52ff\u5173\u95ed...";
    this.btnClose.Enabled = false;
    this.btnClose.AutoSize = true;
    this.btnClose.MinimumSize = new Size((int)Math.Round(150 * s), (int)Math.Round(34 * s));
    this.btnClose.Padding = new Padding((int)Math.Round(12 * s), (int)Math.Round(4 * s), (int)Math.Round(12 * s), (int)Math.Round(4 * s));
    this.btnClose.Anchor = AnchorStyles.Right;
    this.btnClose.Click += delegate { this.Close(); };
    tlp.Controls.Add(this.btnClose, 0, 4);
    this.Controls.Add(tlp);

    this.FormClosing += delegate(object sender, FormClosingEventArgs e) {
      if (!this.finished && e.CloseReason == CloseReason.UserClosing) e.Cancel = true;
    };
    this.Shown += delegate {
      this.TopMost = true;
      this.Activate();
      this.BringToFront();
      var t = new Timer();
      t.Interval = 280;
      t.Tick += delegate { t.Stop(); t.Dispose(); if (!this.IsDisposed) this.TopMost = false; };
      t.Start();
    };
  }

  public void SetAlwaysTopTemp(bool onTop) {
    if (this.IsDisposed) return;
    this.TopMost = onTop;
    if (!onTop) {
      try { this.SendToBack(); } catch {}
    } else {
      try { this.Activate(); this.BringToFront(); } catch {}
    }
    Application.DoEvents();
  }

  public void UpdateProgress(int pct, string status, string logLine) {
    if (this.IsDisposed) return;
    if (pct >= 0 && pct <= 100) this.bar.Value = pct;
    if (!string.IsNullOrEmpty(status)) this.lblStatus.Text = status;
    if (!string.IsNullOrEmpty(logLine)) {
      this.txtLog.AppendText(logLine + "\r\n");
      this.txtLog.SelectionStart = this.txtLog.TextLength;
      this.txtLog.ScrollToCaret();
    }
    Application.DoEvents();
  }

  public void Finish(bool ok) {
    if (this.IsDisposed) return;
    this.finished = true;
    this.bar.Value = ok ? 100 : Math.Max(10, this.bar.Value);
    this.lblStatus.ForeColor = ok ? Color.FromArgb(18, 128, 66) : Color.FromArgb(196, 43, 28);
    this.lblStatus.Text = ok
      ? "\u914d\u7f6e\u6210\u529f\uff01\u70b9\u51fb [\u5b8c\u6210\u5e76\u5173\u95ed] \u9000\u51fa\u5411\u5bfc\u3002"
      : "\u6267\u884c\u672a\u5b8c\u6210\uff0c\u8bf7\u67e5\u770b\u4e0a\u65b9\u65e5\u5fd7\u8be6\u60c5\u3002";
    this.btnClose.Text = "\u5b8c\u6210\u5e76\u5173\u95ed";
    this.btnClose.Enabled = true;
    this.btnClose.BackColor = ok ? Color.FromArgb(22, 119, 255) : Color.FromArgb(196, 43, 28);
    this.btnClose.ForeColor = Color.White;
    this.btnClose.FlatStyle = FlatStyle.Flat;
    this.TopMost = true;
    this.Activate();
    this.BringToFront();
    this.TopMost = false;
    while (!this.IsDisposed && this.Visible) {
      Application.DoEvents();
      System.Threading.Thread.Sleep(50);
    }
  }
}

public static class IsolationUiHelper {
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetConsoleWindow();

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool LogonUserW(
    string lpszUsername,
    string lpszDomain,
    string lpszPassword,
    int dwLogonType,
    int dwLogonProvider,
    out IntPtr phToken);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  public static void ForceForeground(Form f, bool keepTopMost) {
    if (f == null || f.IsDisposed) return;
    try {
      if (f.WindowState == FormWindowState.Minimized) f.WindowState = FormWindowState.Normal;
      f.TopMost = true;
      ShowWindow(f.Handle, 9);
      SetWindowPos(f.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
      f.Activate();
      f.BringToFront();
      SetForegroundWindow(f.Handle);
      if (!keepTopMost) {
        SetWindowPos(f.Handle, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
        f.TopMost = false;
      }
    } catch {}
  }

  public static void HideConsoleWindow() {
    IntPtr h = GetConsoleWindow();
    if (h != IntPtr.Zero) ShowWindow(h, 0);
  }

  public static void ShowConsoleWindow() {
    IntPtr h = GetConsoleWindow();
    if (h != IntPtr.Zero) {
      ShowWindow(h, 9);
      SetForegroundWindow(h);
    }
  }

  public static bool ValidateLocalPassword(string user, string domain, string password, out int win32Err) {
    win32Err = 0;
    IntPtr tok = IntPtr.Zero;
    bool ok = LogonUserW(user, domain, password, 2, 0, out tok);
    if (!ok) {
      win32Err = Marshal.GetLastWin32Error();
      if (win32Err == 1385) {
        IntPtr tokNet = IntPtr.Zero;
        if (LogonUserW(user, domain, password, 3, 0, out tokNet)) {
          CloseHandle(tokNet);
          win32Err = 0;
          return true;
        }
        win32Err = Marshal.GetLastWin32Error();
        if (win32Err == 1385) { win32Err = 0; return true; }
      }
      return false;
    }
    if (tok != IntPtr.Zero) CloseHandle(tok);
    return true;
  }

  public static IsolationProgressForm OpenProgressForm(string botFull) {
    Application.EnableVisualStyles();
    var f = new IsolationProgressForm(botFull);
    f.Show();
    Application.DoEvents();
    return f;
  }

  public static IsolationSetupResult ShowSetupDialog(
    string defaultUser,
    string ownerShort,
    string defaultProxy,
    string[] existingUsers,
    bool allowLoginChoice,
    bool defaultDoLogin
  ) {
    Application.EnableVisualStyles();
    var res = new IsolationSetupResult();
    res.Confirmed = false;
    var existingSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    if (existingUsers != null) {
      foreach (string u in existingUsers) {
        if (!string.IsNullOrEmpty(u)) existingSet.Add(u.Trim());
      }
    }

    var form = new Form();
    form.Text = "Windows \u72ec\u7acb\u8d26\u6237\u9694\u79bb\u4e0e\u91cd\u65b0\u767b\u5f55\u5411\u5bfc";
    form.FormBorderStyle = FormBorderStyle.FixedDialog;
    form.MaximizeBox = false;
    form.MinimizeBox = true;
    form.StartPosition = FormStartPosition.CenterScreen;
    form.ShowInTaskbar = true;
    form.BackColor = Color.White;
    form.Font = new Font("Microsoft YaHei UI", 9.5f);
    form.AutoSize = true;
    form.AutoSizeMode = AutoSizeMode.GrowAndShrink;

    float s = 1.0f;
    using (var g = form.CreateGraphics()) { s = Math.Max(1.0f, g.DpiX / 96f); }
    int colRightW = (int)Math.Round(390 * s);
    int fullSpanW = (int)Math.Round(530 * s);
    int padH = (int)Math.Round(22 * s);
    int padV = (int)Math.Round(18 * s);
    int gapSm = (int)Math.Round(6 * s);
    int gapMd = (int)Math.Round(10 * s);

    var tlp = new TableLayoutPanel();
    tlp.AutoSize = true;
    tlp.AutoSizeMode = AutoSizeMode.GrowAndShrink;
    tlp.ColumnCount = 2;
    tlp.Padding = new Padding(padH, padV, padH, padV);
    tlp.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
    tlp.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

    var lblTitle = new Label();
    lblTitle.Text = "Windows \u72ec\u7acb\u8d26\u6237\u9694\u79bb\u4e0e\u91cd\u65b0\u767b\u5f55\u5411\u5bfc";
    lblTitle.Font = new Font("Microsoft YaHei UI", 11.5f, FontStyle.Bold);
    lblTitle.AutoSize = true;
    lblTitle.MaximumSize = new Size(fullSpanW, 0);
    lblTitle.Margin = new Padding(0, 0, 0, gapSm);
    tlp.Controls.Add(lblTitle, 0, 0);
    tlp.SetColumnSpan(lblTitle, 2);

    var lblSub = new Label();
    lblSub.Text = "\u5207\u6362/\u65b0\u5efa\u72ec\u7acb\u672c\u5730\u8d26\u6237\uff0c\u5e76\u53ef\u91cd\u65b0\u767b\u5f55 Google \u8d26\u53f7\uff08\u5bc6\u7801\u4ec5\u5185\u5b58\u4f20\u9012\u3001\u7edd\u4e0d\u843d\u76d8\uff09";
    lblSub.ForeColor = Color.FromArgb(95, 105, 120);
    lblSub.Font = new Font("Microsoft YaHei UI", 8.8f);
    lblSub.AutoSize = true;
    lblSub.MaximumSize = new Size(fullSpanW, 0);
    lblSub.Margin = new Padding(0, 0, 0, gapMd);
    tlp.Controls.Add(lblSub, 0, 1);
    tlp.SetColumnSpan(lblSub, 2);

    var lblUser = new Label();
    lblUser.Text = "\u9694\u79bb\u672c\u5730\u8d26\u6237\uff1a";
    lblUser.AutoSize = true;
    lblUser.Anchor = AnchorStyles.Left;
    lblUser.Margin = new Padding(0, gapSm, gapMd, gapSm);
    tlp.Controls.Add(lblUser, 0, 2);

    var pnlUser = new FlowLayoutPanel();
    pnlUser.AutoSize = true;
    pnlUser.WrapContents = false;
    pnlUser.Margin = new Padding(0, 2, 0, 2);

    var cmbUser = new ComboBox();
    cmbUser.DropDownStyle = ComboBoxStyle.DropDown;
    cmbUser.Width = (int)Math.Round(240 * s);
    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    if (!string.IsNullOrEmpty(defaultUser)) {
      cmbUser.Items.Add(defaultUser);
      seen.Add(defaultUser);
    }
    if (existingUsers != null) {
      foreach (string u in existingUsers) {
        if (!string.IsNullOrEmpty(u) && seen.Add(u.Trim())) cmbUser.Items.Add(u.Trim());
      }
    }
    cmbUser.Text = defaultUser ?? "";
    pnlUser.Controls.Add(cmbUser);

    var btnSwitchUser = new Button();
    btnSwitchUser.Text = "\u5207\u6362 / \u65b0\u5efa\u8d26\u6237";
    btnSwitchUser.AutoSize = true;
    btnSwitchUser.MinimumSize = new Size((int)Math.Round(132 * s), (int)Math.Round(28 * s));
    btnSwitchUser.Margin = new Padding(gapSm, 0, 0, 0);
    pnlUser.Controls.Add(btnSwitchUser);
    tlp.Controls.Add(pnlUser, 1, 2);

    var lblUserHint = new Label();
    lblUserHint.Font = new Font("Microsoft YaHei UI", 8.5f);
    lblUserHint.AutoSize = true;
    lblUserHint.MaximumSize = new Size(colRightW, 0);
    lblUserHint.Margin = new Padding(0, 0, 0, gapMd);
    tlp.Controls.Add(lblUserHint, 1, 3);

    var lblProxy = new Label();
    lblProxy.Text = "\u4ee3\u7406\u5730\u5740\uff08\u9009\u586b\uff09\uff1a";
    lblProxy.AutoSize = true;
    lblProxy.Anchor = AnchorStyles.Left;
    lblProxy.Margin = new Padding(0, gapSm, gapMd, gapSm);
    tlp.Controls.Add(lblProxy, 0, 4);

    var txtProxy = new TextBox();
    txtProxy.Text = defaultProxy ?? "";
    txtProxy.Width = colRightW;
    txtProxy.Margin = new Padding(0, 2, 0, gapMd);
    tlp.Controls.Add(txtProxy, 1, 4);

    var lblPwd = new Label();
    lblPwd.Text = "Windows \u5bc6\u7801\uff1a";
    lblPwd.AutoSize = true;
    lblPwd.Anchor = AnchorStyles.Left;
    lblPwd.Margin = new Padding(0, gapSm, gapMd, gapSm);
    tlp.Controls.Add(lblPwd, 0, 5);

    var pnlPwd = new FlowLayoutPanel();
    pnlPwd.AutoSize = true;
    pnlPwd.WrapContents = false;
    pnlPwd.Margin = new Padding(0, 2, 0, gapMd);

    var txtPwd = new TextBox();
    txtPwd.UseSystemPasswordChar = true;
    txtPwd.Width = (int)Math.Round(270 * s);
    pnlPwd.Controls.Add(txtPwd);

    var chkShow = new CheckBox();
    chkShow.Text = "\u663e\u793a\u5bc6\u7801";
    chkShow.AutoSize = true;
    chkShow.Margin = new Padding(gapSm, (int)Math.Round(4 * s), 0, 0);
    chkShow.CheckedChanged += delegate {
      txtPwd.UseSystemPasswordChar = !chkShow.Checked;
    };
    pnlPwd.Controls.Add(chkShow);
    tlp.Controls.Add(pnlPwd, 1, 5);

    var lblPwd2 = new Label();
    lblPwd2.Text = "\u786e\u8ba4\u65b0\u5bc6\u7801\uff1a";
    lblPwd2.AutoSize = true;
    lblPwd2.Anchor = AnchorStyles.Left;
    lblPwd2.Margin = new Padding(0, gapSm, gapMd, gapSm);
    tlp.Controls.Add(lblPwd2, 0, 6);

    var txtPwd2 = new TextBox();
    txtPwd2.UseSystemPasswordChar = true;
    txtPwd2.Width = (int)Math.Round(270 * s);
    txtPwd2.Margin = new Padding(0, 2, 0, gapMd);
    chkShow.CheckedChanged += delegate {
      txtPwd2.UseSystemPasswordChar = !chkShow.Checked;
    };
    tlp.Controls.Add(txtPwd2, 1, 6);

    var lblLoginNote = new Label();
    lblLoginNote.Text = "\u63d0\u793a\uff1a\u70b9\u51fb [\u53bb\u767b\u5f55 / \u5207\u6362 Google \u8d26\u53f7] \u540e\u4f1a\u5f39\u51fa\u7ec8\u7aef\u767b\u5f55\u7a97\uff1b\u82e5\u91cc\u9762\u9ed8\u8ba4\u8fd8\u662f\u65e7\u53f7\uff0c\u53ef\u8f93\u5165 /login \u6216\u5728\u83dc\u5355\u91cc\u5207\u6362\u65b0\u7684 Google \u8d26\u53f7\u3002";
    lblLoginNote.ForeColor = Color.FromArgb(65, 80, 105);
    lblLoginNote.Font = new Font("Microsoft YaHei UI", 8.5f);
    lblLoginNote.AutoSize = true;
    lblLoginNote.MaximumSize = new Size(fullSpanW, 0);
    lblLoginNote.Visible = allowLoginChoice;
    lblLoginNote.Margin = new Padding(0, 0, 0, gapSm);
    tlp.Controls.Add(lblLoginNote, 0, 7);
    tlp.SetColumnSpan(lblLoginNote, 2);

    var lblErr = new Label();
    lblErr.ForeColor = Color.FromArgb(196, 43, 28);
    lblErr.Font = new Font("Microsoft YaHei UI", 8.8f);
    lblErr.AutoSize = true;
    lblErr.MaximumSize = new Size(fullSpanW, 0);
    lblErr.Margin = new Padding(0, 2, 0, gapMd);
    tlp.Controls.Add(lblErr, 0, 8);
    tlp.SetColumnSpan(lblErr, 2);

    var pnlBtns = new FlowLayoutPanel();
    pnlBtns.FlowDirection = FlowDirection.RightToLeft;
    pnlBtns.Dock = DockStyle.Fill;
    pnlBtns.AutoSize = true;
    pnlBtns.WrapContents = false;
    pnlBtns.Margin = new Padding(0, gapSm, 0, 0);

    var btnCancel = new Button();
    btnCancel.Text = "\u53d6\u6d88";
    btnCancel.AutoSize = true;
    btnCancel.MinimumSize = new Size((int)Math.Round(80 * s), (int)Math.Round(34 * s));
    btnCancel.Padding = new Padding((int)Math.Round(10 * s), 0, (int)Math.Round(10 * s), 0);
    btnCancel.DialogResult = DialogResult.Cancel;
    pnlBtns.Controls.Add(btnCancel);

    var btnConfigOnly = new Button();
    btnConfigOnly.Text = allowLoginChoice
      ? "\u4ec5\u5207\u6362 / \u4fdd\u5b58\u672c\u5730\u8d26\u6237"
      : "\u786e\u8ba4\u5207\u6362 / \u4fdd\u5b58\u8d26\u6237";
    btnConfigOnly.AutoSize = true;
    btnConfigOnly.MinimumSize = new Size((int)Math.Round(150 * s), (int)Math.Round(34 * s));
    btnConfigOnly.Padding = new Padding((int)Math.Round(12 * s), 0, (int)Math.Round(12 * s), 0);
    btnConfigOnly.Margin = new Padding(0, 0, gapSm, 0);
    if (!allowLoginChoice) {
      btnConfigOnly.BackColor = Color.FromArgb(22, 119, 255);
      btnConfigOnly.ForeColor = Color.White;
      btnConfigOnly.FlatStyle = FlatStyle.Flat;
    }
    pnlBtns.Controls.Add(btnConfigOnly);

    var btnGoLogin = new Button();
    btnGoLogin.Text = "\u53bb\u767b\u5f55 / \u5207\u6362 Google \u8d26\u53f7";
    btnGoLogin.BackColor = Color.FromArgb(22, 119, 255);
    btnGoLogin.ForeColor = Color.White;
    btnGoLogin.FlatStyle = FlatStyle.Flat;
    btnGoLogin.AutoSize = true;
    btnGoLogin.MinimumSize = new Size((int)Math.Round(190 * s), (int)Math.Round(34 * s));
    btnGoLogin.Padding = new Padding((int)Math.Round(14 * s), 0, (int)Math.Round(14 * s), 0);
    btnGoLogin.Margin = new Padding(0, 0, gapSm, 0);
    btnGoLogin.Visible = allowLoginChoice;
    if (allowLoginChoice) pnlBtns.Controls.Add(btnGoLogin);

    tlp.Controls.Add(pnlBtns, 0, 9);
    tlp.SetColumnSpan(pnlBtns, 2);
    form.Controls.Add(tlp);

    form.AcceptButton = allowLoginChoice ? btnGoLogin : btnConfigOnly;
    form.CancelButton = btnCancel;

    MethodInvoker syncMode = delegate {
      string u = (cmbUser.Text ?? "").Trim();
      bool isExisting = !string.IsNullOrEmpty(u) && existingSet.Contains(u);
      lblPwd2.Visible = !isExisting;
      txtPwd2.Visible = !isExisting;
      if (isExisting) {
        lblUserHint.ForeColor = Color.FromArgb(22, 119, 255);
        lblUserHint.Text = "\u5df2\u5b58\u5728\u672c\u5730\u8d26\u6237\uff1a\u8bf7\u8f93\u5165\u8be5\u8d26\u6237\u7684 Windows \u767b\u5f55\u5bc6\u7801\uff08\u5207\u6362\u6216\u91cd\u767b\u5747\u9700\u6821\u9a8c\uff09";
      } else {
        lblUserHint.ForeColor = Color.FromArgb(180, 95, 6);
        lblUserHint.Text = "\u5c06\u65b0\u5efa\u672c\u5730\u8d26\u6237\uff1a\u8bf7\u8bbe\u7f6e\u767b\u5f55\u5bc6\u7801\u5e76\u518d\u8f93\u4e00\u6b21\u786e\u8ba4\uff08\u5bc6\u7801\u6c38\u4e0d\u8fc7\u671f\uff09";
      }
    };
    cmbUser.TextChanged += delegate { syncMode(); };
    cmbUser.SelectedIndexChanged += delegate { syncMode(); };
    syncMode();

    btnSwitchUser.Click += delegate {
      string cur = (cmbUser.Text ?? "").Trim();
      if (cmbUser.Items.Count > 1) {
        int curIdx = -1;
        for (int i = 0; i < cmbUser.Items.Count; i++) {
          if (string.Equals(Convert.ToString(cmbUser.Items[i]), cur, StringComparison.OrdinalIgnoreCase)) { curIdx = i; break; }
        }
        int nextIdx = (curIdx + 1) % cmbUser.Items.Count;
        cmbUser.Text = Convert.ToString(cmbUser.Items[nextIdx]);
      } else {
        string baseName = string.IsNullOrEmpty(defaultUser) ? "TianQing" : defaultUser;
        cmbUser.Text = string.Equals(cur, baseName, StringComparison.OrdinalIgnoreCase) ? (baseName + "2") : baseName;
      }
      cmbUser.Focus();
      cmbUser.SelectAll();
    };

    Action<bool> handleSubmit = delegate(bool wantLogin) {
      lblErr.Text = "";
      string u = (cmbUser.Text ?? "").Trim();
      string px = (txtProxy.Text ?? "").Trim();
      string p1 = txtPwd.Text ?? "";
      string p2 = txtPwd2.Text ?? "";
      if (!Regex.IsMatch(u, "^[A-Za-z0-9_-]{1,20}$")) {
        lblErr.Text = "\u7528\u6237\u540d\u4ec5\u652f\u6301 1~20 \u4f4d\u82f1\u6587\u5b57\u6bcd\u3001\u6570\u5b57\u3001- \u6216 _";
        cmbUser.Focus();
        return;
      }
      if (!string.IsNullOrEmpty(ownerShort) && string.Equals(u, ownerShort, StringComparison.OrdinalIgnoreCase)) {
        lblErr.Text = "\u9694\u79bb\u8d26\u6237\u4e0d\u80fd\u4e0e\u5f53\u524d\u684c\u9762\u8d26\u6237\u76f8\u540c\uff1a" + ownerShort;
        cmbUser.Focus();
        return;
      }
      if (!string.IsNullOrEmpty(px) && !Regex.IsMatch(px, "^https?://[A-Za-z0-9.:_-]+$")) {
        lblErr.Text = "\u4ee3\u7406\u5730\u5740\u683c\u5f0f\u65e0\u6548\uff0c\u4f8b\u5982 http://127.0.0.1:7890";
        txtProxy.Focus();
        return;
      }
      if (string.IsNullOrEmpty(p1)) {
        lblErr.Text = "Windows \u767b\u5f55\u5bc6\u7801\u4e0d\u80fd\u4e3a\u7a7a\uff08\u540e\u53f0\u6258\u7ba1\u4efb\u52a1\u5fc5\u987b\u6709\u5bc6\u7801\uff09";
        txtPwd.Focus();
        return;
      }
      bool isExisting = existingSet.Contains(u);
      if (isExisting) {
        int errCode;
        if (!ValidateLocalPassword(u, Environment.MachineName, p1, out errCode)) {
          lblErr.Text = errCode == 1326
            ? "Windows \u5bc6\u7801\u4e0d\u6b63\u786e\uff0c\u8bf7\u6838\u5bf9\u540e\u91cd\u8f93\uff08\u9519\u8bef\u7801 1326\uff09"
            : ("\u672c\u5730\u8d26\u6237\u9a8c\u8bc1\u5931\u8d25\uff08Win32=" + errCode + "\uff09");
          txtPwd.SelectAll();
          txtPwd.Focus();
          return;
        }
      } else {
        if (!string.Equals(p1, p2, StringComparison.Ordinal)) {
          lblErr.Text = "\u4e24\u6b21\u8f93\u5165\u7684\u65b0\u5bc6\u7801\u4e0d\u4e00\u81f4\uff0c\u8bf7\u6838\u5bf9\u540e\u91cd\u8f93";
          txtPwd2.SelectAll();
          txtPwd2.Focus();
          return;
        }
      }

      var sec = new SecureString();
      foreach (char ch in p1) sec.AppendChar(ch);
      sec.MakeReadOnly();
      res.Confirmed = true;
      res.BotUser = u;
      res.ProxyUrl = px;
      res.DoLogin = allowLoginChoice && wantLogin;
      res.Password = sec;
      txtPwd.Text = "";
      txtPwd2.Text = "";
      form.DialogResult = DialogResult.OK;
      form.Close();
    };

    btnGoLogin.Click += delegate { handleSubmit(true); };
    btnConfigOnly.Click += delegate { handleSubmit(false); };

    form.Shown += delegate {
      Rectangle wa = Screen.FromControl(form).WorkingArea;
      form.Location = new Point(wa.Left + Math.Max(0, (wa.Width - form.Width) / 2), wa.Top + Math.Max(0, (wa.Height - form.Height) / 2));
      ForceForeground(form, true);
      HideConsoleWindow();
      txtPwd.Focus();
    };

    form.ShowDialog();
    txtPwd.Text = "";
    txtPwd2.Text = "";
    form.Dispose();
    return res;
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

$cfgObj = [IO.File]::ReadAllText($cfgPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$hasAgySection = ($null -ne $cfgObj.PSObject.Properties['antigravityCli'])
if ($hasAgySection -and $cfgObj.antigravityCli) {
  if (-not $ProxyUrl -and $cfgObj.antigravityCli.proxyUrl) { $ProxyUrl = [string]$cfgObj.antigravityCli.proxyUrl }
}
$allowLoginChoice = ($hasAgySection -and (-not $SkipAgyLogin))

$useGui = $false
if (-not $NoGui) {
  try {
    Ensure-IsolationUiHelper
    $useGui = $true
    Write-WizardTrace 'Ensure-IsolationUiHelper OK'
  } catch {
    $useGui = $false
    Write-WizardTrace ('Ensure-IsolationUiHelper FAILED: ' + $_.Exception.Message)
  }
}

$doLoginChoice = if ($allowLoginChoice) { 'Y' } else { 'N' }
$secPwd = $null
if ($useGui) {
  $candidateUsers = @(
    Get-LocalUser -ErrorAction SilentlyContinue |
      Where-Object { $_.Enabled -and $_.Name -notin @('Administrator', 'Guest', 'DefaultAccount', 'WDAGUtilityAccount', $ownerShort) } |
      Select-Object -ExpandProperty Name
  )
  Write-WizardTrace ('Opening ShowSetupDialog candidates=' + ($candidateUsers -join ','))
  $dlgRes = [IsolationUiHelper]::ShowSetupDialog($BotUser, $ownerShort, $ProxyUrl, [string[]]$candidateUsers, $allowLoginChoice, $allowLoginChoice)
  $script:consoleHidden = $true
  Write-WizardTrace ('ShowSetupDialog closed confirmed=' + [bool]($dlgRes -and $dlgRes.Confirmed))
  if (-not $dlgRes -or -not $dlgRes.Confirmed) {
    exit 0
  }
  $BotUser = $dlgRes.BotUser
  $ProxyUrl = $dlgRes.ProxyUrl
  $secPwd = $dlgRes.Password
  $doLoginChoice = if ($dlgRes.DoLogin) { 'Y' } else { 'N' }
  $botFull = "$computer\$BotUser"
  $script:progForm = [IsolationUiHelper]::OpenProgressForm($botFull)
  Write-WizardStep 10 '[1/5] Checking/creating isolated local account...' "Target isolated account: $botFull" 'Cyan'
} else {
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host "  Windows Local Account Isolation Wizard -> $botFull" -ForegroundColor Cyan
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host ''
}

# [1/5] Password & Account
$existingUser = Get-LocalUser -Name $BotUser -ErrorAction SilentlyContinue
if ($existingUser) {
  if (-not $useGui) {
    Write-Host "[1/5] Local user $BotUser already exists. Enter its Windows password (also used to sync/register background task):" -ForegroundColor Yellow
    $secPwd = Read-Host "Password for $BotUser" -AsSecureString
    if ($secPwd.Length -eq 0) {
      Write-Host '[ERROR] Empty password is not allowed for Windows background tasks.' -ForegroundColor Red
      Pause-Exit 1
    }
  }
  & net.exe user $BotUser | Out-Null
  Write-WizardStep 22 "[1/5] Verified existing user $botFull" "  OK: Existing user $botFull verified" 'Green'
} else {
  if (-not $useGui) {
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
    $p1 = $null
  }
  New-LocalUser -Name $BotUser -Password $secPwd -Description 'TealBridge QQ Bridge isolated account' -PasswordNeverExpires -ErrorAction Stop | Out-Null
  Write-WizardStep 25 "[1/5] Created local user $botFull" "  OK: Created local user $botFull (PasswordNeverExpires=True)" 'Green'
}

try {
  Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True AND Name='$BotUser'" -ErrorAction SilentlyContinue |
    Set-CimInstance -Property @{ PasswordNeverExpires = $true } -ErrorAction SilentlyContinue | Out-Null
} catch {}

# Ensure working directory & agy.exe
if ($hasAgySection -and $cfgObj.antigravityCli) {
  if (-not $AgyExe -and $cfgObj.antigravityCli.cliPath) { $AgyExe = [string]$cfgObj.antigravityCli.cliPath }
  if (-not $AgyWorkDir -and $cfgObj.antigravityCli.workspaceDir) {
    $wdRaw = [string]$cfgObj.antigravityCli.workspaceDir
    $AgyWorkDir = if ([IO.Path]::IsPathRooted($wdRaw)) { $wdRaw } else { [IO.Path]::GetFullPath((Join-Path $bridgeDir $wdRaw)) }
  }
}
$resolvedAgy = if ($allowLoginChoice) { Find-AgyExe $AgyExe } else { '' }
if (-not $AgyWorkDir) {
  $sib = Join-Path $rootDir 'agy-TealBridge'
  $sib2 = Join-Path $rootDir 'agy-workspace'
  if (Test-Path $sib) { $AgyWorkDir = $sib }
  elseif (Test-Path $sib2) { $AgyWorkDir = $sib2 }
  else { $AgyWorkDir = $bridgeDir }
}
if (-not (Test-Path $AgyWorkDir)) { New-Item -ItemType Directory -Path $AgyWorkDir -Force | Out-Null }

# [2/5] ACLs, SeBatchLogonRight & config.json
Write-WizardStep 36 '[2/5] Granting least-privilege ACLs & SeBatchLogonRight...' '[2/5] Granting least-privilege ACLs & SeBatchLogonRight...' 'Cyan'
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
  Write-WizardStep -1 "[ERROR] Failed to grant SeBatchLogonRight to $botFull (Win32=$lsaErr)" "[ERROR] Failed to grant SeBatchLogonRight to $botFull (Win32=$lsaErr)" 'Red'
  Pause-Exit 1
}
Write-WizardStep 50 '[2/5] ACLs & SeBatchLogonRight ready' "  OK: ACLs & SeBatchLogonRight ready for $botFull" 'Green'

# [3/5] Google OAuth Login in isolated user context (without switching desktop)
Write-Host ''
if (-not $allowLoginChoice) {
  Write-WizardStep 70 '[3/5] Non-AGY mode: skipped Google OAuth popup' '[3/5] Non-AGY mode detected; skipping Google OAuth popup.' 'DarkGray'
  $doLogin = 'N'
} elseif ($useGui) {
  $doLogin = $doLoginChoice
} else {
  Write-Host '[3/5] Isolated Google OAuth Login (UU Remote stays connected!)' -ForegroundColor Yellow
  $doLogin = 'Y'
  if (Test-Path "C:\Users\$BotUser") {
    $ans = Read-Host "Launch isolated login window for $BotUser now? [Y/n] (enter 'n' if already logged in)"
    if ($ans -match '^[nN]') { $doLogin = 'N' }
  }
}

if ($doLogin -eq 'Y') {
  Write-WizardStep 58 '[3/5] Waiting for Google OAuth login window to finish...' "  Opening isolated login window for $botFull..." 'Cyan'
  if (-not $resolvedAgy) {
    Write-Host '[WARN] agy.exe not found automatically; opening isolated PowerShell so you can run agy manually.' -ForegroundColor Yellow
  } else {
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
    if ($useGui) {
      if ($null -ne $script:progForm) { $script:progForm.SetAlwaysTopTemp($false) }
      $t = [WinLogonRunner]::StartAsync($BotUser, $computer, $plainForProc, $cmdLine, $AgyWorkDir, "Isolated Login ($botFull)")
      while (-not $t.IsCompleted) {
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 60
      }
      if ($t.IsFaulted) { throw $t.Exception.GetBaseException() }
      [void]$t.Result
    } else {
      [void][WinLogonRunner]::RunAndWait($BotUser, $computer, $plainForProc, $cmdLine, $AgyWorkDir, "Isolated Login ($botFull)")
    }
  } catch {
    $errMsg = "[ERROR] Could not launch login window as $botFull (check password/permissions): $($_.Exception.Message)"
    Write-WizardStep -1 $errMsg $errMsg 'Red'
    Pause-Exit 1
  } finally {
    $plainForProc = $null
    if (Test-Path -LiteralPath $loginScript) {
      Remove-Item -LiteralPath $loginScript -Force -ErrorAction SilentlyContinue
    }
  }
  Write-WizardStep 72 '[3/5] Google login window closed' '  OK: Login window closed, continuing...' 'Green'
} elseif ($allowLoginChoice) {
  Write-WizardStep 70 '[3/5] Skipped interactive Google OAuth popup' '  Info: Skipped interactive Google OAuth popup.' 'DarkGray'
}

# [4/5] Stop old bridge & register Scheduled Task
Write-WizardStep 78 "[4/5] Registering Scheduled Task \$TaskName..." "[4/5] Stopping old bridge & registering Scheduled Task \$TaskName..." 'Cyan'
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
Write-WizardStep 88 "[4/5] Scheduled Task \$TaskName registered" "  OK: Registered \$TaskName (non-admin control granted to $OwnerUser)" 'Green'

# [5/5] Start & verify
Write-WizardStep 92 "[5/5] Starting bridge and verifying 127.0.0.1:$Port..." "[5/5] Starting bridge under $botFull and verifying 127.0.0.1:$Port..." 'Cyan'
& wevtutil.exe sl 'Microsoft-Windows-TaskScheduler/Operational' /e:true 2>$null | Out-Null
Start-ScheduledTask -TaskName $TaskName

if (-not (Wait-BridgePort 30)) {
  $ti = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
  $hex = if ($ti) { ('0x{0:X8}' -f ([uint32]$ti.LastTaskResult)) } else { 'unknown' }
  $errPort = "[ERROR] Task started but 127.0.0.1:$Port did not answer within 30s (LastTaskResult=$hex)"
  Write-WizardStep -1 $errPort $errPort 'Red'
  Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 15 -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -like "*$TaskName*" } |
    Select-Object -First 5 TimeCreated, Id, Message | Format-List
  Pause-Exit 1
}

try {
  $tok = [IO.File]::ReadAllText((Join-Path $stateDir 'console-token'), [Text.Encoding]::UTF8).Trim()
  $st = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/status" -Headers @{ 'x-console-token' = $tok } -TimeoutSec 4
  $okLine = "  OK: osUser=" + $st.chatBrain.osUser + " | accountEmail=" + $st.chatBrain.accountEmail + " | dshReady=" + $st.dshReady
  Write-WizardStep 100 $okLine $okLine 'Green'
} catch {
  $okLine = "  OK: Port $Port is live! Refresh Client UI to view account details."
  Write-WizardStep 100 $okLine $okLine 'Green'
}

Pause-Exit 0

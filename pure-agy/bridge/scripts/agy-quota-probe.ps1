$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$agyPath = $env:TQ_AGY_PATH
$workDir = $env:TQ_AGY_WORKDIR
if (-not $agyPath -or -not (Test-Path -LiteralPath $agyPath)) {
  @{ ok = $false; status = 'missing_cli'; error = "CLI binary not found: $agyPath" } | ConvertTo-Json -Compress
  exit 0
}
if (-not $workDir -or -not (Test-Path -LiteralPath $workDir)) {
  $workDir = Split-Path -Parent $agyPath
}

$cs = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class TqAgyConPty {
    [StructLayout(LayoutKind.Sequential)]
    public struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEX {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;

    static string StripQuick(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        string step1 = Regex.Replace(s, @"\x1b\[[0-9;?]*m", "");
        string step2 = Regex.Replace(step1, @"\x1b\[[0-9;]*[HfGABE]", "\n");
        string step3 = Regex.Replace(step2, @"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.", " ");
        return step3;
    }

    static bool HasAny(string haystack, string[] needles) {
        if (string.IsNullOrEmpty(haystack)) return false;
        foreach (string n in needles) {
            if (haystack.IndexOf(n, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    public static string[] Run(string agyPath, string workDir) {
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = false };
        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Exception("CreatePipe(in) failed: " + Marshal.GetLastWin32Error());
        if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Exception("CreatePipe(out) failed: " + Marshal.GetLastWin32Error());

        IntPtr hPC = IntPtr.Zero;
        int hr = CreatePseudoConsole(new COORD { X = 140, Y = 80 }, inRead, outWrite, 0, out hPC);
        if (hr != 0) throw new Exception("CreatePseudoConsole failed hr=" + hr);

        inRead.Dispose();
        outWrite.Dispose();

        IntPtr lpSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
        IntPtr attrList = Marshal.AllocHGlobal(lpSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize))
            throw new Exception("InitAttr failed: " + Marshal.GetLastWin32Error());
        if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
            throw new Exception("UpdateAttr failed: " + Marshal.GetLastWin32Error());

        var si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        si.StartupInfo.dwFlags = 0x00000100;
        si.lpAttributeList = attrList;

        PROCESS_INFORMATION pi;
        string cmdLine = "\"" + agyPath + "\"";
        bool ok = CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, workDir, ref si, out pi);
        int createErr = Marshal.GetLastWin32Error();

        DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);

        if (!ok) {
            ClosePseudoConsole(hPC);
            inWrite.Dispose();
            outRead.Dispose();
            return new string[] { "spawn_failed", "CreateProcessW failed err=" + createErr, "", "", "" };
        }

        var ms = new MemoryStream();
        var readerFs = new FileStream(outRead, FileAccess.Read, 4096, false);
        var writerFs = new FileStream(inWrite, FileAccess.Write, 4096, false);
        bool stopRead = false;

        var readerThread = new Thread(() => {
            byte[] buf = new byte[4096];
            while (!stopRead) {
                try {
                    int n = readerFs.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    lock (ms) { ms.Write(buf, 0, n); }
                    string chunk = Encoding.UTF8.GetString(buf, 0, n);
                    if (chunk.Contains("\x1b[6n")) {
                        byte[] resp = Encoding.ASCII.GetBytes("\x1b[1;1R");
                        try { writerFs.Write(resp, 0, resp.Length); writerFs.Flush(); } catch {}
                    }
                } catch {
                    break;
                }
            }
        });
        readerThread.IsBackground = true;
        readerThread.Start();

        string status = "ok";
        string errMsg = "";
        string headerRaw = "";
        string usageRaw = "";
        string creditsRaw = "";

        try {
            string[] readyMarkers = new string[] { "? for shortcuts", "Shortcuts", "Type a message", "Ask anything" };
            string[] loginMarkers = new string[] { "Select login method", "Sign in with Google", "Choose authentication", "Enter authorization code", "Authenticate with Google", "Please log in" };
            string[] trustMarkers = new string[] { "Yes, I trust this folder", "Do you trust the contents" };

            bool ready = false;
            bool needLogin = false;
            bool confirmedTrust = false;

            for (int i = 0; i < 52; i++) {
                Thread.Sleep(450);
                string cur;
                lock (ms) { cur = StripQuick(Encoding.UTF8.GetString(ms.ToArray())); }
                if (HasAny(cur, loginMarkers)) {
                    needLogin = true;
                    break;
                }
                if (!confirmedTrust && HasAny(cur, trustMarkers)) {
                    confirmedTrust = true;
                    writerFs.Write(new byte[] { 0x0d }, 0, 1);
                    writerFs.Flush();
                    continue;
                }
                if (HasAny(cur, readyMarkers)) {
                    Thread.Sleep(600);
                    ready = true;
                    break;
                }
                if (WaitForSingleObject(pi.hProcess, 0) == 0) break;
            }

            int usageStart = 0;
            lock (ms) {
                usageStart = (int)ms.Length;
                headerRaw = Encoding.UTF8.GetString(ms.ToArray());
            }

            if (needLogin) {
                status = "need_login";
                errMsg = "Antigravity CLI is not logged in for current OS user.";
            } else if (!ready) {
                status = "startup_timeout";
                errMsg = "Antigravity CLI did not reach interactive prompt within timeout.";
            } else {
                byte[] cmdUsage = Encoding.UTF8.GetBytes("/usage");
                writerFs.Write(cmdUsage, 0, cmdUsage.Length);
                writerFs.Flush();
                Thread.Sleep(420);
                writerFs.Write(new byte[] { 0x0d }, 0, 1);
                writerFs.Flush();

                int usageEnd = usageStart;
                for (int i = 0; i < 26; i++) {
                    Thread.Sleep(450);
                    string slice;
                    lock (ms) {
                        usageEnd = (int)ms.Length;
                        slice = StripQuick(Encoding.UTF8.GetString(ms.ToArray(), usageStart, usageEnd - usageStart));
                    }
                    int idx = slice.LastIndexOf("Models & Quota", StringComparison.Ordinal);
                    if (idx >= 0) {
                        string tail = slice.Substring(idx);
                        if (Regex.IsMatch(tail, @"\d+(?:\.\d+)?%")) {
                            Thread.Sleep(850);
                            break;
                        }
                    }
                    if (WaitForSingleObject(pi.hProcess, 0) == 0) break;
                }
                lock (ms) {
                    usageEnd = (int)ms.Length;
                    usageRaw = Encoding.UTF8.GetString(ms.ToArray(), usageStart, usageEnd - usageStart);
                }

                writerFs.Write(new byte[] { 0x1b }, 0, 1);
                writerFs.Flush();
                Thread.Sleep(450);

                int creditsStart = 0;
                lock (ms) { creditsStart = (int)ms.Length; }

                byte[] cmdCredits = Encoding.UTF8.GetBytes("/credits");
                writerFs.Write(cmdCredits, 0, cmdCredits.Length);
                writerFs.Flush();
                Thread.Sleep(420);
                writerFs.Write(new byte[] { 0x0d }, 0, 1);
                writerFs.Flush();

                int creditsEnd = creditsStart;
                for (int i = 0; i < 16; i++) {
                    Thread.Sleep(450);
                    string slice;
                    lock (ms) {
                        creditsEnd = (int)ms.Length;
                        slice = StripQuick(Encoding.UTF8.GetString(ms.ToArray(), creditsStart, creditsEnd - creditsStart));
                    }
                    if (HasAny(slice, new string[] { "Remaining AI Credits", "Model AI Credits", "Get More AI Credits" })) {
                        Thread.Sleep(600);
                        break;
                    }
                    if (WaitForSingleObject(pi.hProcess, 0) == 0) break;
                }
                lock (ms) {
                    creditsEnd = (int)ms.Length;
                    creditsRaw = Encoding.UTF8.GetString(ms.ToArray(), creditsStart, creditsEnd - creditsStart);
                }

                writerFs.Write(new byte[] { 0x1b }, 0, 1);
                writerFs.Flush();
                Thread.Sleep(300);
                byte[] cmdExit = Encoding.UTF8.GetBytes("/exit\r");
                writerFs.Write(cmdExit, 0, cmdExit.Length);
                writerFs.Flush();
                Thread.Sleep(450);
                writerFs.Write(new byte[] { 0x0d }, 0, 1);
                writerFs.Flush();
            }
        } finally {
            uint w = WaitForSingleObject(pi.hProcess, 1500);
            if (w != 0) TerminateProcess(pi.hProcess, 0);
            stopRead = true;
            ClosePseudoConsole(hPC);
            try { writerFs.Dispose(); } catch {}
            readerThread.Join(800);
            try { readerFs.Dispose(); } catch {}
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }

        return new string[] { status, errMsg, headerRaw, usageRaw, creditsRaw };
    }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp
$res = [TqAgyConPty]::Run($agyPath, $workDir)
@{
  ok = ($res[0] -eq 'ok')
  status = $res[0]
  error = $res[1]
  headerRaw = $res[2]
  usageRaw = $res[3]
  creditsRaw = $res[4]
} | ConvertTo-Json -Compress

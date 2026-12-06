// TealBridge 客户端启动器（C# 5 语法，用系统自带 csc 编译，不引第三方包）
//   HakimiClient.exe            启动控制服务（若未跑）+ 打开应用窗口
//   HakimiClient.exe --stop     让控制服务自己退出（TealBridge 桥接本身不动）
//
// 两个刻意的设计：
//   1. 窗口用 Edge/Chrome 的「应用模式 + 独立配置目录」：
//      不抢用户正在用的浏览器实例，也避开「现有实例以提升权限运行」的冲突弹窗。
//   2. 停服务不枚举进程（受限上下文里 WMI 只能看到一部分进程），
//      改为请求 /client/api/shutdown 让服务自己退出。
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Launcher
{
    const int PORT = 3199;

    // ── 单窗口支持（2026-11-08 加）──────────────────────────────────────
    // 为什么要自己找窗口：Edge/Chrome 的 --app 模式**不会**对同一个 URL 去重，
    // 每执行一次就多开一个窗口。所以双击几次快捷方式，就叠出几个客户端。
    // 做法：启动前先枚举顶层窗口，找标题等于「TealBridge · 青桥」且进程是 msedge/chrome 的那个，
    // 找到就把它还原+置前，不再开新窗口。
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);

    // 「TealBridge · 青桥」写成转义，避免依赖 -codepage:65001（launcher 的编译命令历来没带这个参数）
    const string PAGE_TITLE = "TealBridge \u00B7 \u9752\u6865";

    static IntPtr FindClientWindow()
    {
        IntPtr found = IntPtr.Zero;
        try
        {
            EnumWindows(delegate(IntPtr h, IntPtr lp)
            {
                if (!IsWindowVisible(h)) return true;
                var sb = new StringBuilder(512);
                GetWindowTextW(h, sb, sb.Capacity);
                string title = sb.ToString().Trim();
                if (title.Length == 0) return true;
                // 严格等于页面标题（应用窗口标题＝页面标题）。
                // 用「等于」而不是「包含」，是为了不误认普通 Edge 窗口里那个叫「TealBridge 青桥控制台」的标签页。
                if (!string.Equals(title, PAGE_TITLE, StringComparison.Ordinal)) return true;
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                if (pid == 0) return true;
                try
                {
                    string name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
                    if (name == "msedge" || name == "chrome") { found = h; return false; }
                }
                catch { }
                return true;
            }, IntPtr.Zero);
        }
        catch { }
        return found;
    }

    static void FocusWindow(IntPtr h)
    {
        try
        {
            if (IsIconic(h)) ShowWindow(h, 9);   // SW_RESTORE：最小化的先还原
            else ShowWindow(h, 5);               // SW_SHOW
            SetForegroundWindow(h);
        }
        catch { }
    }

    static void Log(string msg)
    {
        try
        {
            string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logs");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "launcher.log"),
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + msg + Environment.NewLine);
        }
        catch { }
    }

    static bool PortOpen()
    {
        try
        {
            using (var c = new TcpClient())
            {
                var ar = c.BeginConnect("127.0.0.1", PORT, null, null);
                bool ok = ar.AsyncWaitHandle.WaitOne(300);
                if (ok) c.EndConnect(ar);
                return ok;
            }
        }
        catch { return false; }
    }

    static string FindNode()
    {
        string pf = Environment.GetEnvironmentVariable("ProgramFiles");
        string pfx = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        string[] candidates = new string[] {
            Path.Combine(pf ?? "", @"nodejs\node.exe"),
            Path.Combine(pfx ?? "", @"nodejs\node.exe"),
        };
        foreach (var p in candidates) { try { if (p.Length > 0 && File.Exists(p)) return p; } catch { } }
        return "node.exe";
    }

    static string FindBrowser()
    {
        string pf = Environment.GetEnvironmentVariable("ProgramFiles");
        string pfx = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        string[] candidates = new string[] {
            Path.Combine(pfx ?? "", @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pf ?? "", @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pfx ?? "", @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(pf ?? "", @"Google\Chrome\Application\chrome.exe"),
        };
        foreach (var p in candidates) { try { if (p.Length > 0 && File.Exists(p)) return p; } catch { } }
        return "";
    }

    static bool RequestShutdown()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + PORT + "/client/api/shutdown");
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 3000;
            req.ReadWriteTimeout = 3000;
            byte[] body = System.Text.Encoding.UTF8.GetBytes("{}");
            req.ContentLength = body.Length;
            using (var s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            using (var resp = (HttpWebResponse)req.GetResponse()) { return (int)resp.StatusCode == 200; }
        }
        catch { return false; }
    }

    // 托盘是"窗口关掉之后的手"。每次开客户端都确认一下它在跑 ——
    // 已经有一个就跳过（exe 自己也有 Mutex 单实例保护，这里先探测只是为了少起一个进程）。
    static void EnsureTray(string here)
    {
        try
        {
            Mutex probe;
            if (Mutex.TryOpenExisting(@"Local\TealBridgeTray", out probe) || Mutex.TryOpenExisting(@"Local\HakimiTray", out probe))
            {
                probe.Dispose();
                Log("tray already running");
                return;
            }
        }
        catch (Exception) { }

        try
        {
            string tray = Path.Combine(here, "TealBridgeTray.exe");
            if (!File.Exists(tray)) tray = Path.Combine(here, "HakimiTray.exe");
            if (!File.Exists(tray)) { Log("tray exe missing: " + tray); return; }
            var psi = new ProcessStartInfo(tray);
            psi.WorkingDirectory = here;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process.Start(psi);
            Log("tray started");
        }
        catch (Exception ex) { Log("tray start failed: " + ex.Message); }
    }

    [STAThread]
    static int Main(string[] args)
    {
        string here = AppDomain.CurrentDomain.BaseDirectory;
        bool stop = args.Length > 0 && args[0] == "--stop";
        Log("start here=" + here + " args=" + string.Join(" ", args) + " stop=" + stop);

        if (stop)
        {
            if (!PortOpen()) return 0;
            RequestShutdown();
            for (int i = 0; i < 25 && PortOpen(); i++) Thread.Sleep(200);
            return 0;
        }

        if (!PortOpen())
        {
            try
            {
                var psi = new ProcessStartInfo(FindNode(), "server.mjs");
                psi.WorkingDirectory = here;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
            }
            catch { }

            for (int i = 0; i < 40 && !PortOpen(); i++) Thread.Sleep(400);
        }

        if (!PortOpen())
        {
            MessageBox.Show(
                "\u63a7\u5236\u670d\u52a1\u6ca1\u542f\u6765\uff08\u7aef\u53e3 3199\uff09\u3002\n" +
                "\u8bf7\u770b logs\\client.err.log\uff0c\u6216\u786e\u8ba4 node \u5df2\u5b89\u88c5\u3002",
                "TealBridge \u5ba2\u6237\u7aef", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        // 已经有窗口就把它叫到前面，别再开一个（Edge 不会自己去重）
        IntPtr existing = FindClientWindow();
        if (existing != IntPtr.Zero)
        {
            Log("existing client window found, focus it");
            FocusWindow(existing);
            EnsureTray(here);
            return 0;
        }

        string url = "http://127.0.0.1:" + PORT + "/";
        // 配置目录放在客户端自己的目录下：由 Edge 以用户身份创建，避免权限/属主不一致
        // （换成别的目录时踩过：受限身份建的目录，正常身份写不进去 -> 白屏）
        // 纯 ASCII、且由本程序在用户身份下创建：
        //   · 中文路径 Edge 有时直接退出；
        //   · 别的身份预建的目录，Edge 会报「锁文件拒绝访问」然后白屏。
        string profile = @".\client\browser-profile";
        string browser = FindBrowser();
        try
        {
            if (browser.Length > 0)
            {
                // 2026-11-09 摘掉 --disable-gpu：它让 WebGL 退化成 SwiftShader 软件渲染，
                // 鱼缸世界的 3D（Three.js）全靠 CPU 画，帧率极低。当年的白屏问题如果复发，
                // 优先排查配置目录权限（见上），不要把这个 flag 加回来。
                // 2026-11-09 晚：MouseGestureEnabled 是 Edge 策略名，不是 Chromium feature，
                // 所以 --disable-features=MouseGestureEnabled 一直被静默忽略。真正的开关是
                // edge://settings/appearance/browserBehavior 里的「启用鼠标手势」
                // （pref 名 edge_mouse_gesture.enabled），只作用于当前 profile，已在本机 profile 关闭。
                // 不要再把这个无效 flag 加回来。
                string arg = "--app=" + url + " --window-size=1180,820 --no-first-run --no-default-browser-check" +
                             " --user-data-dir=" + profile;
                var psi = new ProcessStartInfo(browser, arg);
                // 经 shell 启动：浏览器用用户自己的身份跑，不继承本程序可能的受限上下文
                // （继承受限身份时，Edge 会在配置目录上撞 "Lock file can not be created / 拒绝访问"）
                psi.UseShellExecute = true;
                Log("launch browser: " + browser + " args=" + arg);
                Process.Start(psi);
                Log("browser started");
            }
            else
            {
                Process.Start(url);
            }
        }
        catch (Exception ex)
        {
            Log("browser launch failed: " + ex.GetType().Name + " " + ex.Message);
            try { Process.Start(url); Log("opened default browser instead"); } catch (Exception ex2) { Log("fallback failed: " + ex2.Message); }
        }
        EnsureTray(here);
        return 0;
    }
}

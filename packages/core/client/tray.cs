// TealBridge 托盘 —— 窗口关掉以后，从右下角把客户端叫回来。
//
// 为什么单独一个 exe，不并进 HakimiClient.exe：
//   · 开窗口是"一次性动作"，托盘是"常驻动作"。混在一起会变成"双击两次开两个窗"；
//   · 职责分开以后各自干净：
//       HakimiClient.exe -> 起服务 + 开窗口 + 确保托盘在跑
//       HakimiTray.exe   -> 常驻；服务没跑时由它负责拉起来（以后的开机自启就靠它）
//
// 为什么用 C# 而不是 PowerShell：
//   托盘要常驻一整天。PowerShell 版要拖一个 60~100 MB 的解释器，还慢一秒；
//   这个 exe 用系统自带的 .NET 编译，约 20 MB 内存、零依赖、不装运行时。
//
// 编译（C# 5 语法，系统自带 csc，不引第三方包）：
//   & "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" -nologo -target:winexe `
//     -codepage:65001 -win32icon:.\client\icon.ico `
//     -out:.\client\HakimiTray.exe `
//     -reference:System.Windows.Forms.dll -reference:System.Drawing.dll `
//     -reference:System.Web.Extensions.dll .\client\tray.cs
//
// 注意 -codepage:65001：csc 默认按本地 ANSI 代码页读源文件，本文件是无 BOM 的 UTF-8，
// 不加这个参数，所有中文字符串都会变成乱码。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// ── /client/api/state 的返回结构（只取托盘要用的字段）─────────────────────
class TrayService
{
    public string id { get; set; }
    public string name { get; set; }
    public int port { get; set; }
    public bool up { get; set; }
    public bool canStart { get; set; }
    public bool canStop { get; set; }
}

class TrayAutostart
{
    public bool enabled { get; set; }
}

class TrayState
{
    public string consoleUrl { get; set; }
    public List<TrayService> services { get; set; }
    public TrayAutostart autostart { get; set; }
}

class HiddenPumpForm : Form
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern uint RegisterWindowMessage(string lpString);

    readonly uint msgTaskbarCreated = RegisterWindowMessage("TaskbarCreated");
    public Action OnTaskbarCreated;

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00000080;  // WS_EX_TOOLWINDOW: 从 Alt+Tab 切换列表隐藏
            cp.ExStyle &= ~0x00040000; // 移除 WS_EX_APPWINDOW
            return cp;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (msgTaskbarCreated != 0 && m.Msg == (int)msgTaskbarCreated && OnTaskbarCreated != null)
        {
            try { OnTaskbarCreated(); } catch { }
        }
        base.WndProc(ref m);
    }

    protected override void SetVisibleCore(bool value)
    {
        if (!IsHandleCreated) CreateHandle();
        base.SetVisibleCore(false);
    }
}

class TrayApp
{
    const int PORT = 3199;
    const string MUTEX_NAME = "Local\\TealBridgeTray";

    static readonly string here = AppDomain.CurrentDomain.BaseDirectory;

    // 判断"绿灯还是黄灯"只看这 6 个 —— 和客户端自动拉起的核心底座保持一致。
    // 生图 / 唱歌 / 游戏机 / 桌宠本来就是按需才起，拿它们算的话图标会一直是黄的，
    // 那样等于没有状态可言。
    static readonly string[] CORE = new string[] {
        "bridge", "snowluma", "ollama", "tts", "asr", "netease"
    };

    HiddenPumpForm pump;       // 只为拿一个消息泵和 Invoke 目标，屏幕外 1x1，看不见
    NotifyIcon icon;
    ContextMenuStrip menu;
    System.Threading.Timer timer;
    TrayState state;
    int busy;                  // 正在启停某个服务时置 1，避免轮询把提示语覆盖掉
    int lastUp = -1;           // 上一次的在线数，用来识别状态跃迁（只在这时写日志）
    DateTime lastOpen = DateTime.MinValue;

    Icon iconOk, iconWarn, iconDown;

    public Form Pump { get { return pump; } }

    public TrayApp()
    {
        BuildIcons();

        pump = new HiddenPumpForm();
        pump.Text = "TealBridgeTray";
        pump.ShowInTaskbar = false;
        pump.FormBorderStyle = FormBorderStyle.FixedToolWindow;
        pump.StartPosition = FormStartPosition.Manual;
        pump.Location = new Point(-4000, -4000);
        pump.Size = new Size(1, 1);
        pump.Opacity = 0;
        IntPtr _pumpHandle = pump.Handle; // 预建消息泵句柄，确保 BeginInvoke 立即可用且永不显示窗口

        menu = new ContextMenuStrip();
        menu.Opening += delegate { RebuildMenu(); };

        icon = new NotifyIcon();
        icon.Icon = iconDown;
        icon.Text = "TealBridge · 正在连接…";
        icon.ContextMenuStrip = menu;
        icon.Visible = true;
        pump.OnTaskbarCreated = delegate
        {
            try { icon.Visible = false; icon.Visible = true; } catch { }
        };
        // 左键单击 / 双击都开窗口；OpenClient 里有 1.2 秒防抖，
        // 否则双击会连着触发 click、click、doubleclick，开出三个窗口。
        icon.MouseClick += delegate(object s, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left) OpenClient();
        };
        icon.DoubleClick += delegate { OpenClient(); };

        // 15 秒一次，不是 8 秒：/client/api/state 内部要跑一次 PowerShell 拉进程表，
        // 界面本身已经在每 3 秒查一次，托盘再挤进去只是白烧 CPU。
        // 托盘只需要"大概知道谁在线"，真要立刻反映状态的是点完启停那一下 ——
        // Toggle 里已经手动 Poll 过一次了。
        timer = new System.Threading.Timer(Poll, null, 400, 15000);
        ThreadPool.QueueUserWorkItem(delegate { Bootstrap(); });
        Log("托盘启动 pid=" + Process.GetCurrentProcess().Id);
    }

    // ── 图标：原图标右下角加一颗状态点 ────────────────────────────────────
    // 托盘在场时窗口是关着的，图标就是唯一的状态指示，所以值得画。
    void BuildIcons()
    {
        int size = Math.Max(32, SystemInformation.SmallIconSize.Width * 2);
        Icon baseIcon = SystemIcons.Application;
        try
        {
            string p = Path.Combine(here, "icon.ico");
            if (!File.Exists(p))
            {
                string coreP = Path.GetFullPath(Path.Combine(here, "..", "..", "packages", "core", "client", "icon.ico"));
                if (File.Exists(coreP)) p = coreP;
            }
            if (File.Exists(p)) baseIcon = new Icon(p, size, size);
        }
        catch { }

        iconOk = WithDot(baseIcon, Color.FromArgb(46, 204, 113), size);   // 绿：全在线
        iconWarn = WithDot(baseIcon, Color.FromArgb(241, 196, 15), size); // 黄：部分掉线
        iconDown = WithDot(baseIcon, Color.FromArgb(231, 76, 60), size);  // 红：服务没跑
    }

    static Icon WithDot(Icon src, Color dot, int size)
    {
        Bitmap bmp = new Bitmap(size, size);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            try { g.DrawIcon(src, new Rectangle(0, 0, size, size)); }
            catch { g.Clear(Color.Transparent); }

            int d = Math.Max(12, (int)Math.Round(size * 0.36));
            Rectangle outer = new Rectangle(size - d - 1, size - d - 1, d, d);
            using (SolidBrush b = new SolidBrush(dot)) g.FillEllipse(b, outer);
            using (Pen pen = new Pen(Color.White, Math.Max(1.5f, size / 16f))) g.DrawEllipse(pen, outer);
        }
        // 句柄不显式销毁：整进程只建 3 个，进程退出时系统一并回收。
        return Icon.FromHandle(bmp.GetHicon());
    }

    // ── 启动：服务没跑就拉起来 ────────────────────────────────────────────
    // 这条路径是给"开机自启"准备的：托盘点开时代服务不在，它自己把 server.mjs 起起来。
    // 从 HakimiClient.exe 进来时服务一定已经在了，这里直接跳过。
    void Bootstrap()
    {
        if (PortOpen()) { Log("启动：服务已在跑"); Poll(null); return; }

        Log("启动：服务没跑，正在拉起 server.mjs");
        SetTip("TealBridge · 正在启动服务…");
        StartService();
        for (int i = 0; i < 40 && !PortOpen(); i++) Thread.Sleep(400);
        Log("启动：拉起结果 port3199=" + PortOpen());
        Poll(null);
    }

    void StartService()
    {
        try
        {
            string node = FindNode();
            ProcessStartInfo psi = new ProcessStartInfo(node, "server.mjs");
            psi.WorkingDirectory = here;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            Balloon("控制服务没起来：" + ex.Message + "\n看 logs\\client.err.log");
        }
    }

    static string FindNode()
    {
        string pf = Environment.GetEnvironmentVariable("ProgramFiles");
        string pfx = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        string[] c = new string[] {
            Path.Combine(pf ?? "", @"nodejs\node.exe"),
            Path.Combine(pfx ?? "", @"nodejs\node.exe"),
        };
        foreach (string p in c) { try { if (p.Length > 0 && File.Exists(p)) return p; } catch { } }
        return "node.exe";
    }

    static bool PortOpen()
    {
        try
        {
            using (TcpClient c = new TcpClient())
            {
                IAsyncResult ar = c.BeginConnect("127.0.0.1", PORT, null, null);
                bool ok = ar.AsyncWaitHandle.WaitOne(300);
                if (ok) c.EndConnect(ar);
                return ok;
            }
        }
        catch { return false; }
    }

    // ── 轮询状态（后台线程，8 秒一次）─────────────────────────────────────
    void Poll(object arg)
    {
        TrayState st = null;
        string json = HttpGet("/client/api/state", 3000);
        if (json.Length > 0)
        {
            try { st = new JavaScriptSerializer().Deserialize<TrayState>(json); }
            catch { st = null; }
        }
        try { pump.BeginInvoke((MethodInvoker)delegate { Apply(st); }); }
        catch { }
    }

    void Apply(TrayState st)
    {
        state = st;
        if (st == null || st.services == null)
        {
            icon.Icon = iconDown;
            if (busy == 0) icon.Text = "TealBridge · 服务没在跑（右键可启动）";
            if (lastUp != -2) { Log("状态：控制服务连不上"); lastUp = -2; }
            return;
        }

        int up = 0;
        foreach (TrayService s in st.services) if (s.up) up++;
        int total = st.services.Count;

        // 图标只反映"核心 7 个"，桥接算是命门，它挂了一律红灯
        int coreUp = 0, coreTotal = 0;
        bool bridgeDown = false;
        foreach (TrayService s in st.services)
        {
            if (s.id == "bridge" && !s.up) bridgeDown = true;
            if (Array.IndexOf(CORE, s.id) >= 0)
            {
                coreTotal++;
                if (s.up) coreUp++;
            }
        }

        if (bridgeDown || coreUp == 0) icon.Icon = iconDown;
        else if (coreUp == coreTotal) icon.Icon = iconOk;
        else icon.Icon = iconWarn;

        // 只在"在线数变了"的时候记一行，避免 8 秒一条把日志刷满
        if (up != lastUp)
        {
            string downs = "";
            foreach (TrayService s in st.services)
                if (!s.up) downs += (downs.Length > 0 ? ", " : "") + s.name;
            Log("状态：" + up + "/" + total + " 在线（核心 " + coreUp + "/" + coreTotal + "）" +
                (downs.Length > 0 ? "，离线：" + downs : ""));
            lastUp = up;
        }

        if (busy == 0) SetTip("TealBridge · 核心 " + coreUp + "/" + coreTotal + " 在线");
    }

    // ── 右键菜单：每次打开都重建，保证是当前状态 ─────────────────────────
    void RebuildMenu()
    {
        menu.Items.Clear();

        bool alive = state != null && state.services != null;
        ToolStripMenuItem open = new ToolStripMenuItem(alive ? "打开客户端" : "启动客户端");
        open.Font = new Font(menu.Font, FontStyle.Bold);
        open.Click += delegate { OpenClient(); };
        menu.Items.Add(open);

        menu.Items.Add(new ToolStripSeparator());

        // 服务清单
        string head;
        if (alive)
        {
            int up = 0;
            foreach (TrayService s in state.services) if (s.up) up++;
            head = "服务 · " + up + "/" + state.services.Count + " 在线";
        }
        else head = "服务 · 没连上";

        ToolStripMenuItem svcRoot = new ToolStripMenuItem(head);
        if (alive)
        {
            foreach (TrayService s in state.services)
            {
                TrayService captured = s;
                string label = (s.up ? "✓  " : "✗  ") + s.name;
                if (s.port > 0) label += "   " + s.port;
                ToolStripMenuItem item = new ToolStripMenuItem(label);
                item.Enabled = s.up ? s.canStop : s.canStart;
                item.Click += delegate { Toggle(captured); };
                svcRoot.DropDownItems.Add(item);
            }
            svcRoot.DropDownItems.Add(new ToolStripSeparator());
            ToolStripMenuItem hint = new ToolStripMenuItem("点一项 = 起 / 停");
            hint.Enabled = false;
            svcRoot.DropDownItems.Add(hint);
        }
        else
        {
            ToolStripMenuItem item = new ToolStripMenuItem("控制服务（3199）没在跑");
            item.Enabled = false;
            svcRoot.DropDownItems.Add(item);
            ToolStripMenuItem start = new ToolStripMenuItem("现在启动");
            start.Click += delegate { ThreadPool.QueueUserWorkItem(delegate { Bootstrap(); }); };
            svcRoot.DropDownItems.Add(start);
        }
        menu.Items.Add(svcRoot);

        // 服务看护开关
        bool watchOn = !(alive && state.autostart != null && !state.autostart.enabled);
        ToolStripMenuItem watch = new ToolStripMenuItem("服务看护");
        watch.Checked = watchOn;
        watch.Enabled = alive;
        watch.Click += delegate { ToggleWatch(watchOn); };
        menu.Items.Add(watch);

        menu.Items.Add(new ToolStripSeparator());

        ToolStripMenuItem quitClient = new ToolStripMenuItem("退出客户端");
        quitClient.Click += delegate { QuitClient(); };
        menu.Items.Add(quitClient);

        ToolStripMenuItem quitTray = new ToolStripMenuItem("只关托盘（服务继续跑）");
        quitTray.Click += delegate { QuitTray(); };
        menu.Items.Add(quitTray);
    }

    // ── 动作 ──────────────────────────────────────────────────────────────
    void Toggle(TrayService s)
    {
        bool stopping = s.up;
        if (stopping && !s.canStop) { Balloon("「" + s.name + "」不能从这里停"); return; }
        if (!stopping && !s.canStart) { Balloon("「" + s.name + "」不能从这里启动"); return; }

        // 会断人的两个先问一句，别的直接动
        if (stopping && s.id == "bridge")
        {
            if (!Confirm("停 TealBridge 主进程", "停了 QQ 就不回消息了。\n要再起来，从托盘点一次就行 —— 确定停？")) return;
        }
        if (stopping && s.id == "dsh")
        {
            if (!Confirm("停 DSH 中枢", "当前这个对话就跑在 3080 上，停了这边会断。\n确定停？")) return;
        }

        string action = stopping ? "stop" : "start";
        Log("动作：" + action + " " + s.id + "（" + s.name + "）");
        Interlocked.Exchange(ref busy, 1);
        SetTip("TealBridge · 正在" + (stopping ? "停 " : "起 ") + s.name + "…");

        ThreadPool.QueueUserWorkItem(delegate
        {
            HttpPostJson("/client/api/action",
                "{\"id\":\"" + s.id + "\",\"action\":\"" + action + "\"}", 180000);
            Thread.Sleep(400);
            Interlocked.Exchange(ref busy, 0);
            Poll(null);
            Balloon(s.name + (stopping ? " 已停" : " 已启动"));
        });
    }

    void ToggleWatch(bool currentlyOn)
    {
        Interlocked.Exchange(ref busy, 1);
        ThreadPool.QueueUserWorkItem(delegate
        {
            HttpPostJson("/client/api/autostart",
                "{\"enabled\":" + (currentlyOn ? "false" : "true") + "}", 5000);
            Thread.Sleep(200);
            Interlocked.Exchange(ref busy, 0);
            Poll(null);
        });
    }

    void OpenClient()
    {
        // 双击时 Windows 会先给两次 MouseClick，再给 DoubleClick —— 不防抖就是三个窗口
        if ((DateTime.Now - lastOpen).TotalMilliseconds < 1200) return;
        lastOpen = DateTime.Now;

        try
        {
            string exe = Path.Combine(here, "TealBridgeClient.exe");
            if (!File.Exists(exe)) exe = Path.Combine(here, "HakimiClient.exe");
            if (File.Exists(exe))
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe);
                psi.WorkingDirectory = here;
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            else
            {
                Process.Start("http://127.0.0.1:" + PORT + "/");
            }
        }
        catch (Exception ex) { Balloon("打不开客户端：" + ex.Message); }
    }

    void QuitClient()
    {
        if (!Confirm("退出客户端", "会关掉控制服务（3199），托盘一起退出。\nTealBridge 桥接和 QQ 侧都不受影响。")) return;
        Log("退出客户端（停 3199）");
        HttpPostJson("/client/api/shutdown", "{}", 3000);
        Thread.Sleep(200);
        QuitTray();
    }

    void QuitTray()
    {
        Log("退出托盘");
        try { icon.Visible = false; } catch { }
        try { timer.Dispose(); } catch { }
        Application.Exit();
    }

    // ── 小工具 ────────────────────────────────────────────────────────────
    // 托盘没有窗口，出问题没地方看，所以关键节点写一份日志。
    // 只记"动作"和"状态跃迁"，不记每次轮询 —— 一天下来也就几十行。
    static void Log(string msg)
    {
        try
        {
            string dir = Path.Combine(here, "logs");
            Directory.CreateDirectory(dir);
            string f = Path.Combine(dir, "tray.log");
            // 超过 256 KB 就从空开始，不留一堆历史把磁盘慢慢吃掉
            try
            {
                FileInfo fi = new FileInfo(f);
                if (fi.Exists && fi.Length > 262144) File.WriteAllText(f, "");
            }
            catch { }
            File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + msg + Environment.NewLine);
        }
        catch { }
    }

    void SetTip(string text)
    {
        // NotifyIcon.Text 上限 63 个字符，超了会直接抛异常
        if (text.Length > 63) text = text.Substring(0, 63);
        try
        {
            pump.BeginInvoke((MethodInvoker)delegate { try { icon.Text = text; } catch { } });
        }
        catch { }
    }

    void Balloon(string msg)
    {
        try
        {
            pump.BeginInvoke((MethodInvoker)delegate
            {
                try { icon.ShowBalloonTip(3000, "TealBridge", msg, ToolTipIcon.Info); } catch { }
            });
        }
        catch { }
    }

    bool Confirm(string title, string text)
    {
        return MessageBox.Show(text, title, MessageBoxButtons.OKCancel,
            MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.OK;
    }

    static string ReadClientToken()
    {
        try
        {
            string p = Path.Combine(here, "logs", ".client-token");
            if (File.Exists(p))
            {
                string tok = File.ReadAllText(p, System.Text.Encoding.UTF8).Trim();
                if (tok.Length > 0) return tok;
            }
        }
        catch { }
        return "";
    }

    // Proxy 显式置空：本机回环绝对不能走系统代理（用户开着 FlClash，
    // 个别情况下系统代理会把 127.0.0.1 也卷进去，然后就一直超时）。
    static HttpWebRequest MakeReq(string path, int timeoutMs)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + PORT + path);
        req.Timeout = timeoutMs;
        req.ReadWriteTimeout = timeoutMs;
        req.Proxy = null;
        req.KeepAlive = false;
        string tok = ReadClientToken();
        if (tok.Length > 0) req.Headers["x-client-token"] = tok;
        return req;
    }

    static string HttpGet(string path, int timeoutMs)
    {
        try
        {
            using (HttpWebResponse resp = (HttpWebResponse)MakeReq(path, timeoutMs).GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream(), System.Text.Encoding.UTF8))
                return sr.ReadToEnd();
        }
        catch { return ""; }
    }

    static string HttpPostJson(string path, string body, int timeoutMs)
    {
        try
        {
            HttpWebRequest req = MakeReq(path, timeoutMs);
            req.Method = "POST";
            req.ContentType = "application/json";
            byte[] raw = System.Text.Encoding.UTF8.GetBytes(body);
            req.ContentLength = raw.Length;
            using (Stream s = req.GetRequestStream()) s.Write(raw, 0, raw.Length);
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream(), System.Text.Encoding.UTF8))
                return sr.ReadToEnd();
        }
        catch (Exception ex) { return "ERR:" + ex.Message; }
    }

    // ── 入口 ──────────────────────────────────────────────────────────────
    [STAThread]
    static void Main()
    {
        bool created = false;
        using (Mutex mtx = new Mutex(true, MUTEX_NAME, out created))
        {
            if (!created) return;   // 已经有一个托盘了，安静退出
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            TrayApp app = new TrayApp();
            Application.Run();
            GC.KeepAlive(app);
            GC.KeepAlive(mtx);
        }
    }
}

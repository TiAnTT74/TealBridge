// TealBridge 客户端启动器（C# 5 语法，用系统自带 csc 编译，零第三方托管依赖）
//   TealBridgeClient.exe            启动控制服务（若未跑）+ 原生 WebView2 窗口打开（失败自动回退浏览器）
//   TealBridgeClient.exe --stop     让控制服务自己退出（TealBridge 桥接本身不动）
//
// 设计要点：
//   1. 原生 WinForms + WebView2（COM Interop 调用同目录 WebView2Loader.dll）：
//      彻底摆脱 Edge --app= 模式强塞 32px 白底小图造成的任务栏图标模糊与白边，
//      使用 128x128/32x32 注入图标与 EXE 内嵌高清多分辨率图标，按屏幕 DPI 等比适配默认窗口并记忆尺寸，
//      同时保留 GPU/WebGL 渲染能力（若缺少 WebView2Loader.dll 或 Runtime 自动回退浏览器模式）。
//   2. 单窗口：枚举现有 TealBridgeClient / HakimiClient（及回退浏览器）顶层窗口，已打开则还原置前。
//   3. 停服务不枚举进程（受限上下文里 WMI 只能看到一部分进程），
//      改为请求 /client/api/shutdown 让控制服务自己退出。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Launcher
{
    const int PORT = 3199;
    const string PAGE_TITLE = "TealBridge";
    const string APP_ID = "TealBridge.DesktopClient";

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int awareness);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SetCurrentProcessExplicitAppUserModelID(string appID);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("WebView2Loader.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    static extern int CreateCoreWebView2EnvironmentWithOptions(
        string browserExecutableFolder,
        string userDataFolder,
        IntPtr environmentOptions,
        ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler environmentCreatedHandler);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int left;
        public int top;
        public int right;
        public int bottom;

        public RECT(int l, int t, int r, int b)
        {
            left = l; top = t; right = r; bottom = b;
        }
    }

    [ComImport, Guid("4e8a3389-c9d8-4bd2-b6b5-124fee6cc14d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
    {
        [PreserveSig] int Invoke(int errorCode, ICoreWebView2Environment createdEnvironment);
    }

    [ComImport, Guid("6c4819f3-c9b7-4260-8127-c9f5bde7f68c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
    {
        [PreserveSig] int Invoke(int errorCode, ICoreWebView2Controller createdController);
    }

    [ComImport, Guid("b96d755e-0319-4e92-a296-23436f46a1fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Environment
    {
        [PreserveSig] int CreateCoreWebView2Controller(IntPtr parentWindow, ICoreWebView2CreateCoreWebView2ControllerCompletedHandler handler);
    }

    [ComImport, Guid("4d00c0d1-9434-4eb6-8078-8697a560334f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Controller
    {
        [PreserveSig] int get_IsVisible(out int isVisible);
        [PreserveSig] int put_IsVisible(int isVisible);
        [PreserveSig] int get_Bounds(out RECT bounds);
        [PreserveSig] int put_Bounds(RECT bounds);
        [PreserveSig] int get_ZoomFactor(out double zoomFactor);
        [PreserveSig] int put_ZoomFactor(double zoomFactor);
        [PreserveSig] int add_ZoomFactorChanged(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_ZoomFactorChanged(long token);
        [PreserveSig] int SetBoundsAndZoomFactor(RECT bounds, double zoomFactor);
        [PreserveSig] int MoveFocus(int reason);
        [PreserveSig] int add_MoveFocusRequested(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_MoveFocusRequested(long token);
        [PreserveSig] int add_GotFocus(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_GotFocus(long token);
        [PreserveSig] int add_LostFocus(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_LostFocus(long token);
        [PreserveSig] int add_AcceleratorKeyPressed(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_AcceleratorKeyPressed(long token);
        [PreserveSig] int get_ParentWindow(out IntPtr parentWindow);
        [PreserveSig] int put_ParentWindow(IntPtr parentWindow);
        [PreserveSig] int NotifyParentWindowPositionChanged();
        [PreserveSig] int Close();
        [PreserveSig] int get_CoreWebView2(out ICoreWebView2 coreWebView2);
    }

    [ComImport, Guid("76eceacb-0462-4d94-ac83-423a6793775e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2
    {
        [PreserveSig] int get_Settings(out ICoreWebView2Settings settings);
        [PreserveSig] int get_Source(out IntPtr uri);
        [PreserveSig] int Navigate([MarshalAs(UnmanagedType.LPWStr)] string uri);
        [PreserveSig] int NavigateToString([MarshalAs(UnmanagedType.LPWStr)] string htmlContent);
        [PreserveSig] int add_NavigationStarting(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_NavigationStarting(long token);
        [PreserveSig] int add_ContentLoading(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_ContentLoading(long token);
        [PreserveSig] int add_SourceChanged(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_SourceChanged(long token);
        [PreserveSig] int add_HistoryChanged(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_HistoryChanged(long token);
        [PreserveSig] int add_NavigationCompleted(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_NavigationCompleted(long token);
        [PreserveSig] int add_FrameNavigationStarting(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_FrameNavigationStarting(long token);
        [PreserveSig] int add_FrameNavigationCompleted(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_FrameNavigationCompleted(long token);
        [PreserveSig] int add_ScriptDialogOpening(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_ScriptDialogOpening(long token);
        [PreserveSig] int add_PermissionRequested(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_PermissionRequested(long token);
        [PreserveSig] int add_ProcessFailed(IntPtr eventHandler, out long token);
        [PreserveSig] int remove_ProcessFailed(long token);
        [PreserveSig] int AddScriptToExecuteOnDocumentCreated([MarshalAs(UnmanagedType.LPWStr)] string javaScript, IntPtr handler);
        [PreserveSig] int RemoveScriptToExecuteOnDocumentCreated([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int ExecuteScript([MarshalAs(UnmanagedType.LPWStr)] string javaScript, IntPtr handler);
        [PreserveSig] int CapturePreview(int imageFormat, IntPtr imageStream, IntPtr handler);
        [PreserveSig] int Reload();
        [PreserveSig] int PostWebMessageAsJson([MarshalAs(UnmanagedType.LPWStr)] string webMessageAsJson);
        [PreserveSig] int PostWebMessageAsString([MarshalAs(UnmanagedType.LPWStr)] string webMessageAsString);
        [PreserveSig] int add_WebMessageReceived(ICoreWebView2WebMessageReceivedEventHandler eventHandler, out long token);
        [PreserveSig] int remove_WebMessageReceived(long token);
        [PreserveSig] int CallDevToolsProtocolMethod([MarshalAs(UnmanagedType.LPWStr)] string methodName, [MarshalAs(UnmanagedType.LPWStr)] string parametersAsJson, IntPtr handler);
        [PreserveSig] int get_BrowserProcessId(out uint value);
        [PreserveSig] int get_CanGoBack(out int canGoBack);
        [PreserveSig] int get_CanGoForward(out int canGoForward);
        [PreserveSig] int GoBack();
        [PreserveSig] int GoForward();
        [PreserveSig] int GetDevToolsProtocolEventReceiver([MarshalAs(UnmanagedType.LPWStr)] string eventName, out IntPtr receiver);
        [PreserveSig] int Stop();
        [PreserveSig] int add_NewWindowRequested(ICoreWebView2NewWindowRequestedEventHandler eventHandler, out long token);
        [PreserveSig] int remove_NewWindowRequested(long token);
    }

    [ComImport, Guid("e562e4f0-d7fa-43ac-8d71-c05150499f00"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Settings
    {
        [PreserveSig] int get_IsScriptEnabled(out int isScriptEnabled);
        [PreserveSig] int put_IsScriptEnabled(int isScriptEnabled);
        [PreserveSig] int get_IsWebMessageEnabled(out int isWebMessageEnabled);
        [PreserveSig] int put_IsWebMessageEnabled(int isWebMessageEnabled);
        [PreserveSig] int get_AreDefaultScriptDialogsEnabled(out int areDefaultScriptDialogsEnabled);
        [PreserveSig] int put_AreDefaultScriptDialogsEnabled(int areDefaultScriptDialogsEnabled);
        [PreserveSig] int get_IsStatusBarEnabled(out int isStatusBarEnabled);
        [PreserveSig] int put_IsStatusBarEnabled(int isStatusBarEnabled);
        [PreserveSig] int get_AreDevToolsEnabled(out int areDevToolsEnabled);
        [PreserveSig] int put_AreDevToolsEnabled(int areDevToolsEnabled);
        [PreserveSig] int get_AreDefaultContextMenusEnabled(out int enabled);
        [PreserveSig] int put_AreDefaultContextMenusEnabled(int enabled);
    }

    [ComImport, Guid("d4c185fe-c81c-4989-97af-2d3fa7ab5651"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2NewWindowRequestedEventHandler
    {
        [PreserveSig] int Invoke(ICoreWebView2 sender, ICoreWebView2NewWindowRequestedEventArgs args);
    }

    [ComImport, Guid("34acb11c-fc37-4418-9132-f9c21d1eafb9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2NewWindowRequestedEventArgs
    {
        [PreserveSig] int get_Uri(out IntPtr uri);
        [PreserveSig] int put_NewWindow(ICoreWebView2 newWindow);
        [PreserveSig] int get_NewWindow(out ICoreWebView2 newWindow);
        [PreserveSig] int put_Handled(int handled);
    }

    [ComImport, Guid("57213f19-00e6-49fa-8e07-898ea01ecbd2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2WebMessageReceivedEventHandler
    {
        [PreserveSig] int Invoke(ICoreWebView2 sender, ICoreWebView2WebMessageReceivedEventArgs args);
    }

    [ComImport, Guid("0f99a40c-e962-4207-9e92-e3d542eff849"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2WebMessageReceivedEventArgs
    {
        [PreserveSig] int get_Source(out IntPtr source);
        [PreserveSig] int get_WebMessageAsJson(out IntPtr webMessageAsJson);
        [PreserveSig] int TryGetWebMessageAsString(out IntPtr webMessageAsString);
    }

    sealed class EnvCompletedHandler : ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
    {
        readonly ClientForm _form;
        public EnvCompletedHandler(ClientForm form) { _form = form; }
        public int Invoke(int errorCode, ICoreWebView2Environment createdEnvironment)
        {
            _form.OnEnvironmentCreated(errorCode, createdEnvironment);
            return 0;
        }
    }

    sealed class CtrlCompletedHandler : ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
    {
        readonly ClientForm _form;
        public CtrlCompletedHandler(ClientForm form) { _form = form; }
        public int Invoke(int errorCode, ICoreWebView2Controller createdController)
        {
            _form.OnControllerCreated(errorCode, createdController);
            return 0;
        }
    }

    sealed class NewWindowHandler : ICoreWebView2NewWindowRequestedEventHandler
    {
        public int Invoke(ICoreWebView2 sender, ICoreWebView2NewWindowRequestedEventArgs args)
        {
            IntPtr uriPtr = IntPtr.Zero;
            try
            {
                if (args.get_Uri(out uriPtr) == 0 && uriPtr != IntPtr.Zero)
                {
                    string uri = Marshal.PtrToStringUni(uriPtr) ?? "";
                    if (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                        uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        args.put_Handled(1);
                        Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
                    }
                }
            }
            catch { }
            finally
            {
                if (uriPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(uriPtr);
            }
            return 0;
        }
    }

    sealed class WebMessageHandler : ICoreWebView2WebMessageReceivedEventHandler
    {
        readonly ClientForm _form;
        public WebMessageHandler(ClientForm form) { _form = form; }
        public int Invoke(ICoreWebView2 sender, ICoreWebView2WebMessageReceivedEventArgs args)
        {
            IntPtr msgPtr = IntPtr.Zero;
            try
            {
                if (args.TryGetWebMessageAsString(out msgPtr) == 0 && msgPtr != IntPtr.Zero)
                {
                    string msg = Marshal.PtrToStringUni(msgPtr) ?? "";
                    if (msg == "theme:dark") _form.ApplyThemeChrome(true, true);
                    else if (msg == "theme:light") _form.ApplyThemeChrome(false, true);
                }
            }
            catch { }
            finally
            {
                if (msgPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(msgPtr);
            }
            return 0;
        }
    }

    sealed class ClientForm : Form
    {
        const int WM_SETICON = 0x0080;
        const int DWMWA_USE_IMMERSIVE_DARK_MODE_OLD = 19;
        const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        const int DWMWA_BORDER_COLOR = 34;
        const int DWMWA_CAPTION_COLOR = 35;
        const int DWMWA_TEXT_COLOR = 36;

        readonly string _url;
        readonly string _profileDir;
        readonly string _boundsFile;
        readonly string _themeFile;
        ICoreWebView2Environment _env;
        ICoreWebView2Controller _controller;
        ICoreWebView2 _webview;
        EnvCompletedHandler _envHandler;
        CtrlCompletedHandler _ctrlHandler;
        NewWindowHandler _newWinHandler;
        WebMessageHandler _webMsgHandler;
        long _newWinToken;
        long _webMsgToken;
        Icon _bigIcon;
        Icon _smallIcon;
        bool _wasMaximized;
        bool _inDpiChange;
        bool _isDark;

        public bool WebViewFailed { get; private set; }

        public ClientForm(string url, string here)
        {
            _url = url;
            _profileDir = Path.Combine(here, "webview2-profile");
            _boundsFile = Path.Combine(here, "logs", "window-bounds.txt");
            _themeFile = Path.Combine(here, "logs", "window-theme.txt");
            _isDark = ReadInitialDarkTheme(_themeFile);
            Text = PAGE_TITLE;
            StartPosition = FormStartPosition.CenterScreen;
            InitWindowBounds();
            BackColor = _isDark ? Color.FromArgb(20, 21, 24) : Color.FromArgb(246, 244, 239);

            ApplyCrispIcons(here);
        }

        static bool ReadInitialDarkTheme(string themeFile)
        {
            try
            {
                if (File.Exists(themeFile))
                {
                    string saved = File.ReadAllText(themeFile).Trim().ToLowerInvariant();
                    if (saved == "dark") return true;
                    if (saved == "light") return false;
                }
            }
            catch { }
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object v = key.GetValue("AppsUseLightTheme");
                        if (v is int && (int)v == 0) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        void ApplyDwmTheme(bool dark)
        {
            if (!IsHandleCreated) return;
            try
            {
                int useDark = dark ? 1 : 0;
                if (DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref useDark, Marshal.SizeOf(typeof(int))) != 0)
                {
                    DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE_OLD, ref useDark, Marshal.SizeOf(typeof(int)));
                }
                int captionColor = dark ? 0x00181514 : 0x00EFF4F6;
                int textColor = dark ? 0x00ECE7E6 : 0x001D1E1F;
                int borderColor = dark ? 0x00302A28 : 0x00D8DFE2;
                DwmSetWindowAttribute(Handle, DWMWA_CAPTION_COLOR, ref captionColor, Marshal.SizeOf(typeof(int)));
                DwmSetWindowAttribute(Handle, DWMWA_TEXT_COLOR, ref textColor, Marshal.SizeOf(typeof(int)));
                DwmSetWindowAttribute(Handle, DWMWA_BORDER_COLOR, ref borderColor, Marshal.SizeOf(typeof(int)));
            }
            catch { }
        }

        public void ApplyThemeChrome(bool dark, bool persist)
        {
            if (IsDisposed) return;
            _isDark = dark;
            BackColor = dark ? Color.FromArgb(20, 21, 24) : Color.FromArgb(246, 244, 239);
            ApplyDwmTheme(dark);
            if (persist)
            {
                try
                {
                    string dir = Path.GetDirectoryName(_themeFile);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(_themeFile, dark ? "dark" : "light");
                }
                catch { }
            }
        }

        void InitWindowBounds()
        {
            float scale = 1.0f;
            try
            {
                using (Graphics g = CreateGraphics())
                {
                    if (g.DpiX > 0) scale = Math.Max(1.0f, g.DpiX / 96.0f);
                }
            }
            catch { }

            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int minW = Math.Min((int)Math.Round(960 * scale), (int)(wa.Width * 0.85));
            int minH = Math.Min((int)Math.Round(640 * scale), (int)(wa.Height * 0.85));
            MinimumSize = new Size(Math.Max(640, minW), Math.Max(460, minH));

            int defW = Math.Min((int)Math.Round(1240 * scale), (int)(wa.Width * 0.90));
            int defH = Math.Min((int)Math.Round(840 * scale), (int)(wa.Height * 0.90));
            defW = Math.Max(MinimumSize.Width, defW);
            defH = Math.Max(MinimumSize.Height, defH);

            bool maximized = false;
            try
            {
                if (File.Exists(_boundsFile))
                {
                    string[] parts = File.ReadAllText(_boundsFile).Trim().Split(',');
                    int savedW, savedH, savedMax;
                    if (parts.Length >= 2 &&
                        int.TryParse(parts[0], out savedW) &&
                        int.TryParse(parts[1], out savedH) &&
                        savedW >= MinimumSize.Width && savedH >= MinimumSize.Height)
                    {
                        defW = Math.Min(savedW, (int)(wa.Width * 0.96));
                        defH = Math.Min(savedH, (int)(wa.Height * 0.96));
                    }
                    if (parts.Length >= 3 && int.TryParse(parts[2], out savedMax) && savedMax == 1)
                    {
                        maximized = true;
                    }
                }
            }
            catch { }

            Size = new Size(defW, defH);
            _wasMaximized = maximized;
            if (maximized) WindowState = FormWindowState.Maximized;
        }

        void SaveWindowBounds()
        {
            try
            {
                string dir = Path.GetDirectoryName(_boundsFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                bool isMax = WindowState == FormWindowState.Maximized || (WindowState == FormWindowState.Minimized && _wasMaximized);
                int maxFlag = isMax ? 1 : 0;
                Size sz = WindowState == FormWindowState.Normal ? Size : RestoreBounds.Size;
                if (sz.Width >= 400 && sz.Height >= 300)
                {
                    File.WriteAllText(_boundsFile, sz.Width + "," + sz.Height + "," + maxFlag);
                }
            }
            catch { }
        }

        void ApplyCrispIcons(string here)
        {
            try
            {
                string ico = Path.Combine(here, "icon.ico");
                if (!File.Exists(ico))
                {
                    string coreIco = Path.GetFullPath(Path.Combine(here, "..", "..", "packages", "core", "client", "icon.ico"));
                    if (File.Exists(coreIco)) ico = coreIco;
                }
                if (!File.Exists(ico)) return;
                _bigIcon = new Icon(ico, 128, 128);
                _smallIcon = new Icon(ico, 32, 32);
                Icon = _smallIcon;
            }
            catch (Exception ex)
            {
                Log("load icon failed: " + ex.Message);
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                if (_bigIcon != null) SendMessage(Handle, WM_SETICON, new IntPtr(1), _bigIcon.Handle);
                if (_smallIcon != null) SendMessage(Handle, WM_SETICON, IntPtr.Zero, _smallIcon.Handle);
            }
            catch { }
            ApplyDwmTheme(_isDark);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                _envHandler = new EnvCompletedHandler(this);
                int hr = CreateCoreWebView2EnvironmentWithOptions(null, _profileDir, IntPtr.Zero, _envHandler);
                Log("CreateCoreWebView2EnvironmentWithOptions hr=0x" + hr.ToString("X8"));
                if (hr < 0) HandleInitFailure("CreateEnvironment hr=0x" + hr.ToString("X8"));
            }
            catch (Exception ex)
            {
                HandleInitFailure(ex.GetType().Name + ": " + ex.Message);
            }
        }

        public void OnEnvironmentCreated(int errorCode, ICoreWebView2Environment env)
        {
            if (IsDisposed)
            {
                if (env != null) { try { Marshal.ReleaseComObject(env); } catch { } }
                return;
            }
            if (errorCode < 0 || env == null)
            {
                HandleInitFailure("OnEnvironmentCreated hr=0x" + errorCode.ToString("X8"));
                return;
            }
            _env = env;
            try
            {
                _ctrlHandler = new CtrlCompletedHandler(this);
                int hr = _env.CreateCoreWebView2Controller(Handle, _ctrlHandler);
                if (hr < 0) HandleInitFailure("CreateController hr=0x" + hr.ToString("X8"));
            }
            catch (Exception ex)
            {
                HandleInitFailure(ex.GetType().Name + ": " + ex.Message);
            }
        }

        public void OnControllerCreated(int errorCode, ICoreWebView2Controller ctrl)
        {
            if (IsDisposed)
            {
                if (ctrl != null)
                {
                    try { ctrl.Close(); } catch { }
                    try { Marshal.ReleaseComObject(ctrl); } catch { }
                }
                return;
            }
            if (errorCode < 0 || ctrl == null)
            {
                HandleInitFailure("OnControllerCreated hr=0x" + errorCode.ToString("X8"));
                return;
            }
            _controller = ctrl;
            try
            {
                SyncWebViewBounds();
                _controller.put_IsVisible(1);

                ICoreWebView2 wv;
                if (_controller.get_CoreWebView2(out wv) == 0 && wv != null)
                {
                    _webview = wv;
                    ICoreWebView2Settings settings;
                    if (_webview.get_Settings(out settings) == 0 && settings != null)
                    {
                        settings.put_IsStatusBarEnabled(0);
                        settings.put_IsWebMessageEnabled(1);
                        Marshal.ReleaseComObject(settings);
                    }
                    _newWinHandler = new NewWindowHandler();
                    _webview.add_NewWindowRequested(_newWinHandler, out _newWinToken);
                    _webMsgHandler = new WebMessageHandler(this);
                    _webview.add_WebMessageReceived(_webMsgHandler, out _webMsgToken);
                    int navHr = _webview.Navigate(_url);
                    Log("WebView2 navigated url=" + _url + " hr=0x" + navHr.ToString("X8"));
                }
            }
            catch (Exception ex)
            {
                HandleInitFailure(ex.GetType().Name + ": " + ex.Message);
            }
        }

        void SyncWebViewBounds()
        {
            if (_controller == null) return;
            try
            {
                int hr = _controller.put_Bounds(new RECT(0, 0, Math.Max(1, ClientSize.Width), Math.Max(1, ClientSize.Height)));
                if (hr < 0) Log("put_Bounds hr=0x" + hr.ToString("X8"));
            }
            catch (Exception ex)
            {
                Log("put_Bounds ex=" + ex.Message);
            }
        }

        void HandleInitFailure(string reason)
        {
            Log("WebView2 init failed: " + reason);
            WebViewFailed = true;
            try { Close(); } catch { }
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == 0x02E0 && !_inDpiChange) // WM_DPICHANGED
            {
                _inDpiChange = true;
                try
                {
                    int newDpi = (int)(m.WParam.ToInt64() & 0xFFFF);
                    Rectangle suggestedRect = Rectangle.Empty;
                    if (m.LParam != IntPtr.Zero)
                    {
                        RECT suggested = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
                        suggestedRect = Rectangle.FromLTRB(suggested.left, suggested.top, suggested.right, suggested.bottom);
                    }
                    Screen targetScreen = !suggestedRect.IsEmpty ? Screen.FromRectangle(suggestedRect) : Screen.FromHandle(Handle);
                    MinimumSize = Size.Empty;
                    if (!suggestedRect.IsEmpty && WindowState == FormWindowState.Normal)
                    {
                        Bounds = suggestedRect;
                    }
                    if (newDpi > 0)
                    {
                        float scale = Math.Max(1.0f, newDpi / 96.0f);
                        Rectangle wa = targetScreen.WorkingArea;
                        int minW = Math.Min((int)Math.Round(960 * scale), (int)(wa.Width * 0.85));
                        int minH = Math.Min((int)Math.Round(640 * scale), (int)(wa.Height * 0.85));
                        MinimumSize = new Size(Math.Max(640, minW), Math.Max(460, minH));
                    }
                }
                catch { }
                finally { _inDpiChange = false; }
                SyncWebViewBounds();
            }
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (WindowState != FormWindowState.Minimized)
            {
                _wasMaximized = (WindowState == FormWindowState.Maximized);
            }
            SyncWebViewBounds();
        }

        protected override void OnMove(EventArgs e)
        {
            base.OnMove(e);
            if (_controller != null)
            {
                try { _controller.NotifyParentWindowPositionChanged(); } catch { }
            }
        }

        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            if (_controller != null)
            {
                try { _controller.MoveFocus(0); } catch { }
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            if (!WebViewFailed) SaveWindowBounds();
            try
            {
                if (_webview != null)
                {
                    if (_newWinToken != 0)
                    {
                        try { _webview.remove_NewWindowRequested(_newWinToken); } catch { }
                        _newWinToken = 0;
                    }
                    if (_webMsgToken != 0)
                    {
                        try { _webview.remove_WebMessageReceived(_webMsgToken); } catch { }
                        _webMsgToken = 0;
                    }
                    Marshal.ReleaseComObject(_webview);
                    _webview = null;
                }
                if (_controller != null)
                {
                    try { _controller.Close(); } catch { }
                    Marshal.ReleaseComObject(_controller);
                    _controller = null;
                }
                if (_env != null)
                {
                    Marshal.ReleaseComObject(_env);
                    _env = null;
                }
            }
            catch { }
        }

        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            if (disposing)
            {
                try { if (_bigIcon != null) { _bigIcon.Dispose(); _bigIcon = null; } } catch { }
                try { if (_smallIcon != null) { _smallIcon.Dispose(); _smallIcon = null; } } catch { }
            }
        }
    }

    static void EnableDpiAwareness()
    {
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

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
                if (!string.Equals(title, PAGE_TITLE, StringComparison.Ordinal)) return true;
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                if (pid == 0) return true;
                try
                {
                    string name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
                    if (name == "tealbridgeclient" || name == "hakimiclient" || name == "tianqingclient" || name == "msedge" || name == "chrome")
                    {
                        found = h;
                        return false;
                    }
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
            if (IsIconic(h)) ShowWindow(h, 9);
            else ShowWindow(h, 5);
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

    static string ReadClientToken(string here)
    {
        try
        {
            string p = Path.Combine(here, "logs", ".client-token");
            if (File.Exists(p))
            {
                string tok = File.ReadAllText(p, Encoding.UTF8).Trim();
                if (tok.Length > 0) return tok;
            }
        }
        catch { }
        return "";
    }

    static bool RequestShutdown()
    {
        try
        {
            string here = AppDomain.CurrentDomain.BaseDirectory;
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + PORT + "/client/api/shutdown");
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Proxy = null;
            req.Timeout = 3000;
            req.ReadWriteTimeout = 3000;
            string tok = ReadClientToken(here);
            if (tok.Length > 0) req.Headers["x-client-token"] = tok;
            byte[] body = Encoding.UTF8.GetBytes("{}");
            req.ContentLength = body.Length;
            using (var s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            using (var resp = (HttpWebResponse)req.GetResponse()) { return (int)resp.StatusCode == 200; }
        }
        catch { return false; }
    }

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

    static void LaunchFallbackBrowser(string here, string url)
    {
        string profile = Path.Combine(here, "browser-profile");
        string browser = FindBrowser();
        try
        {
            if (browser.Length > 0)
            {
                string arg = "--app=" + url + " --window-size=1240,840 --no-first-run --no-default-browser-check" +
                             " --user-data-dir=" + profile;
                var psi = new ProcessStartInfo(browser, arg);
                psi.UseShellExecute = true;
                Log("fallback browser: " + browser + " args=" + arg);
                Process.Start(psi);
            }
            else
            {
                Process.Start(url);
            }
        }
        catch (Exception ex)
        {
            Log("fallback launch failed: " + ex.Message);
            try { Process.Start(url); } catch { }
        }
    }

    [STAThread]
    static int Main(string[] args)
    {
        string here = AppDomain.CurrentDomain.BaseDirectory;
        bool stop = args.Length > 0 && args[0] == "--stop";
        Log("start here=" + here + " args=" + string.Join(" ", args) + " stop=" + stop + " arch=" + (IntPtr.Size * 8));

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
                PAGE_TITLE, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        IntPtr existing = FindClientWindow();
        if (existing != IntPtr.Zero)
        {
            Log("existing client window found, focus it");
            FocusWindow(existing);
            EnsureTray(here);
            return 0;
        }

        bool createdMutex = false;
        using (var singleInstance = new Mutex(true, @"Local\TealBridgeClientMain", out createdMutex))
        {
            if (!createdMutex)
            {
                for (int i = 0; i < 10; i++)
                {
                    existing = FindClientWindow();
                    if (existing != IntPtr.Zero)
                    {
                        FocusWindow(existing);
                        EnsureTray(here);
                        return 0;
                    }
                    Thread.Sleep(100);
                }
            }

            EnsureTray(here);

            string url = "http://127.0.0.1:" + PORT + "/";
            bool canNative = IntPtr.Size == 8 && File.Exists(Path.Combine(here, "WebView2Loader.dll"));
            if (!canNative)
            {
                Log("native WebView2 unavailable (arch=" + (IntPtr.Size * 8) + ", loader=" + File.Exists(Path.Combine(here, "WebView2Loader.dll")) + "), fallback");
                LaunchFallbackBrowser(here, url);
                return 0;
            }

            EnableDpiAwareness();
            try { SetCurrentProcessExplicitAppUserModelID(APP_ID); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool fallback = false;
            using (var form = new ClientForm(url, here))
            {
                Application.Run(form);
                fallback = form.WebViewFailed;
            }

            if (fallback) LaunchFallbackBrowser(here, url);
        }
        return 0;
    }
}

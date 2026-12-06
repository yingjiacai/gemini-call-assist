using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Interop.UIAutomationClient;

internal static class UiaInspector
{
    private const int UIA_Window_WindowOpenedEventId = 20016;
    private const int UIA_ControlType_Button = 50000;
    private const int UIA_InvokePatternId = 10000;
    private const int UIA_TogglePatternId = 10015;
    private const int UIA_WindowPatternId = 10009;

    private static readonly string[] ToastAutomationIds =
    {
        "NormalToastView",
        "FlexibleNormalToastView",
        "PriorityToastView",
        "ToastView",
        "VerbButton",
        "DismissButton",
    };

    private static readonly string[] CallButtonKeywords =
    {
        "accept", "answer", "decline", "reject", "dismiss", "end",
        "接听", "接受", "拒绝", "拒接", "挂断", "忽略",
    };

    private static readonly HashSet<string> ShellProcessNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "PhoneExperienceHost",
        "YourPhone",
        "ShellExperienceHost",
        "ShellHost",
        "explorer",
        "ApplicationFrameHost",
        "ScreenClippingHost",
        "StartMenuExperienceHost",
    };

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindWindowExW(IntPtr hWndParent, IntPtr hWndChildAfter, string? lpszClass, string? lpszWindow);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    public static int RunInspect(string[] args)
    {
        bool watch = false;
        int durationSec = 60;
        int maxDepth = 8;
        string? outFile = null;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--watch":
                    watch = true;
                    break;
                case "--duration" when i + 1 < args.Length:
                    durationSec = int.Parse(args[++i]);
                    break;
                case "--max-depth" when i + 1 < args.Length:
                    maxDepth = int.Parse(args[++i]);
                    break;
                case "--out" when i + 1 < args.Length:
                    outFile = args[++i];
                    break;
            }
        }

        Console.OutputEncoding = Encoding.UTF8;

        var uia = new CUIAutomation8();
        uia.ConnectionTimeout = 1500;
        uia.TransactionTimeout = 1500;

        var root = uia.GetRootElement();
        var rawWalker = uia.RawViewWalker;
        var controlWalker = uia.ControlViewWalker;

        // Sanity check: ensure we can see the real interactive desktop
        int topCount = CountDirectChildren(rawWalker, root);
        if (topCount == 0)
        {
            Console.Error.WriteLine("⚠️ 检测到当前终端处于无桌面窗口可见的沙盒会话 (UIA3 TopWindows=0)，请在本机桌面 PowerShell / Windows 终端运行本命令！");
            return 2;
        }

        StreamWriter? writer = null;
        object logLock = new();
        if (!string.IsNullOrWhiteSpace(outFile))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outFile))!);
            writer = new StreamWriter(outFile, append: false, new UTF8Encoding(false)) { AutoFlush = true };
        }

        void Log(string text)
        {
            lock (logLock)
            {
                Console.WriteLine(text);
                writer?.WriteLine(text);
            }
        }

        try
        {
            Log("============================================================");
            Log($"  Phone Link & Windows 11 Toast UIA3 (CUIAutomation8) 探查工具");
            Log($"  Desktop RawView TopWindows: {topCount} | Watch={watch} | Duration={durationSec}s");
            if (!string.IsNullOrWhiteSpace(outFile))
            {
                Log($"  Output: {outFile}");
            }
            Log("============================================================");

            // Always dump an inventory of shell/PhoneLink windows on startup
            Log(BuildShellInventory(uia, rawWalker, root));

            if (!watch)
            {
                var snap = CaptureFullSnapshot(uia, rawWalker, controlWalker, root, 1, maxDepth);
                Log(snap.Text);
                return 0;
            }

            // Register real-time UIA3 WindowOpened event handler on desktop Subtree!
            var eventHandler = new WindowOpenedHandler(uia, controlWalker, maxDepth, Log);
            try
            {
                uia.AddAutomationEventHandler(
                    UIA_Window_WindowOpenedEventId,
                    root,
                    TreeScope.TreeScope_Subtree,
                    null,
                    eventHandler);
                Log("✅ 已挂载 UIA3 WindowOpened 实时事件监听（可即时捕捉来电通知弹窗）");
            }
            catch (Exception ex)
            {
                Log($"⚠️ 挂载 WindowOpened 事件失败（将继续使用轮询模式）: {ex.Message}");
            }

            Log($"👀 正在持续监测（持续 {durationSec} 秒，按 Ctrl+C 随时停止）...");

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(durationSec));
            Console.CancelKeyPress += (_, e) =>
            {
                e.Cancel = true;
                cts.Cancel();
            };

            string lastSig = "__INIT__";
            int round = 0;
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    round++;
                    var snap = CaptureFullSnapshot(uia, rawWalker, controlWalker, root, round, maxDepth);
                    if (snap.Signature != lastSig)
                    {
                        lastSig = snap.Signature;
                        Log(snap.Text);
                    }
                    Thread.Sleep(400);
                }
            }
            finally
            {
                try
                {
                    uia.RemoveAutomationEventHandler(UIA_Window_WindowOpenedEventId, root, eventHandler);
                }
                catch
                {
                    // ignore
                }
            }

            Log("✅ 监测结束。");
            return 0;
        }
        finally
        {
            writer?.Dispose();
        }
    }

    private static int CountDirectChildren(IUIAutomationTreeWalker walker, IUIAutomationElement parent)
    {
        int n = 0;
        try
        {
            var child = walker.GetFirstChildElement(parent);
            while (child != null && n < 500)
            {
                n++;
                child = walker.GetNextSiblingElement(child);
            }
        }
        catch
        {
            // ignore
        }
        return n;
    }

    private static string GetProcessNameSafe(int pid)
    {
        try
        {
            return Process.GetProcessById(pid).ProcessName;
        }
        catch
        {
            return $"pid:{pid}";
        }
    }

    private static string Clean(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        return s.Replace('\r', ' ').Replace('\n', ' ').Trim();
    }

    private static string FormatRect(tagRECT r)
    {
        int w = r.right - r.left;
        int h = r.bottom - r.top;
        if (w <= 0 && h <= 0) return "(empty)";
        return $"({r.left},{r.top} {w}x{h})";
    }

    private static string ControlTypeName(int id) => id switch
    {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => $"Type({id})",
    };

    private static string BuildShellInventory(CUIAutomation8 uia, IUIAutomationTreeWalker rawWalker, IUIAutomationElement root)
    {
        var sb = new StringBuilder();
        sb.AppendLine("--- [Startup Inventory: Shell / PhoneLink / Toast Candidate HWNDs] ---");

        var seenHwnds = new HashSet<IntPtr>();
        try
        {
            var child = rawWalker.GetFirstChildElement(root);
            while (child != null)
            {
                try
                {
                    int pid = child.CurrentProcessId;
                    string proc = GetProcessNameSafe(pid);
                    string cls = Clean(child.CurrentClassName);
                    string name = Clean(child.CurrentName);
                    IntPtr hwnd = child.CurrentNativeWindowHandle;
                    if (ShellProcessNames.Contains(proc) ||
                        cls.Contains("CoreWindow", StringComparison.OrdinalIgnoreCase) ||
                        cls.Contains("Xaml", StringComparison.OrdinalIgnoreCase) ||
                        cls.Contains("Toast", StringComparison.OrdinalIgnoreCase) ||
                        name.Contains("notification", StringComparison.OrdinalIgnoreCase) ||
                        name.Contains("通知", StringComparison.OrdinalIgnoreCase))
                    {
                        seenHwnds.Add(hwnd);
                        bool vis = hwnd != IntPtr.Zero && IsWindowVisible(hwnd);
                        sb.AppendLine($"  [UIA3-Raw] HWND=0x{hwnd.ToInt64():X} Vis={vis} Proc={proc}({pid}) Class=\"{cls}\" Name=\"{name}\" Rect={FormatRect(child.CurrentBoundingRectangle)}");
                    }
                }
                catch
                {
                    // ignore transient element
                }
                child = rawWalker.GetNextSiblingElement(child);
            }
        }
        catch
        {
            // ignore
        }

        // Also probe Win32 FindWindowEx for CoreWindow & XamlExplorerHostIslandWindow directly
        foreach (string probeClass in new[] { "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow", "Xaml_WindowedPopupClass", "WinUIDesktopWin32WindowClass" })
        {
            IntPtr h = IntPtr.Zero;
            while ((h = FindWindowExW(IntPtr.Zero, h, probeClass, null)) != IntPtr.Zero)
            {
                if (seenHwnds.Contains(h)) continue;
                seenHwnds.Add(h);
                GetWindowThreadProcessId(h, out uint pid);
                string proc = GetProcessNameSafe((int)pid);
                var titleBuf = new StringBuilder(256);
                GetWindowTextW(h, titleBuf, titleBuf.Capacity);
                bool vis = IsWindowVisible(h);
                sb.AppendLine($"  [Win32-Find] HWND=0x{h.ToInt64():X} Vis={vis} Proc={proc}({pid}) Class=\"{probeClass}\" Title=\"{Clean(titleBuf.ToString())}\"");
            }
        }

        return sb.ToString().TrimEnd();
    }

    private sealed class SnapshotResult
    {
        public string Signature { get; init; } = "";
        public string Text { get; init; } = "";
    }

    private static SnapshotResult CaptureFullSnapshot(
        CUIAutomation8 uia,
        IUIAutomationTreeWalker rawWalker,
        IUIAutomationTreeWalker controlWalker,
        IUIAutomationElement root,
        int round,
        int maxDepth)
    {
        var candidates = new List<(IUIAutomationElement El, string Tag, string Proc, int Pid, string ClassName, string Name, string Rect)>();
        var seenHwnds = new HashSet<IntPtr>();

        void TryAddCandidate(IUIAutomationElement el, string tag)
        {
            try
            {
                IntPtr hwnd = el.CurrentNativeWindowHandle;
                if (hwnd != IntPtr.Zero && !seenHwnds.Add(hwnd))
                {
                    return;
                }
                int pid = el.CurrentProcessId;
                string proc = GetProcessNameSafe(pid);
                string cls = Clean(el.CurrentClassName);
                string name = Clean(el.CurrentName);
                var rect = el.CurrentBoundingRectangle;
                int w = rect.right - rect.left;
                int h = rect.bottom - rect.top;

                bool isPhoneLink = proc.Equals("PhoneExperienceHost", StringComparison.OrdinalIgnoreCase)
                                || proc.Equals("YourPhone", StringComparison.OrdinalIgnoreCase);
                bool isToastWin = (cls.Contains("CoreWindow", StringComparison.OrdinalIgnoreCase)
                                || cls.Contains("XamlExplorerHostIslandWindow", StringComparison.OrdinalIgnoreCase)
                                || cls.Contains("Xaml_WindowedPopupClass", StringComparison.OrdinalIgnoreCase)
                                || name.Contains("notification", StringComparison.OrdinalIgnoreCase)
                                || name.Contains("通知", StringComparison.OrdinalIgnoreCase))
                               && (ShellProcessNames.Contains(proc) || isPhoneLink);

                // Skip zero-size/hidden shell hosts unless they are PhoneExperienceHost
                if (!isPhoneLink && !isToastWin) return;
                if (!isPhoneLink && (w <= 0 || h <= 0)) return;
                if (!isPhoneLink && hwnd != IntPtr.Zero && !IsWindowVisible(hwnd)) return;

                // Skip huge desktop taskbar/background explorer windows unless they actually contain a toast
                if (proc.Equals("explorer", StringComparison.OrdinalIgnoreCase) &&
                    !cls.Contains("CoreWindow", StringComparison.OrdinalIgnoreCase) &&
                    !cls.Contains("XamlExplorerHostIslandWindow", StringComparison.OrdinalIgnoreCase) &&
                    !cls.Contains("Xaml_WindowedPopupClass", StringComparison.OrdinalIgnoreCase))
                {
                    return;
                }

                // For ShellExperienceHost / ShellHost / XamlExplorerHostIslandWindow, filter out empty/taskbar flyouts
                // unless they have visible buttons or toast automation IDs
                if (!isPhoneLink)
                {
                    bool hasToastOrCall = ContainsToastOrCallElements(uia, el);
                    if (!hasToastOrCall) return;
                }

                candidates.Add((el, tag, proc, pid, cls, name, FormatRect(rect)));
            }
            catch
            {
                // ignore transient UI elements
            }
        }

        // 1. Walk UIA3 RawView direct children of Desktop
        try
        {
            var child = rawWalker.GetFirstChildElement(root);
            while (child != null)
            {
                TryAddCandidate(child, "RawView");
                child = rawWalker.GetNextSiblingElement(child);
            }
        }
        catch
        {
            // ignore
        }

        // 2. Also explicitly probe CoreWindow & XamlExplorerHostIslandWindow via Win32 FindWindowEx -> ElementFromHandle
        foreach (string probeClass in new[] { "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow", "Xaml_WindowedPopupClass" })
        {
            IntPtr h = IntPtr.Zero;
            while ((h = FindWindowExW(IntPtr.Zero, h, probeClass, null)) != IntPtr.Zero)
            {
                if (!IsWindowVisible(h)) continue;
                try
                {
                    var el = uia.ElementFromHandle(h);
                    if (el != null)
                    {
                        TryAddCandidate(el, "Win32Handle");
                    }
                }
                catch
                {
                    // ignore
                }
            }
        }

        var lines = new List<string>();
        var sigParts = new List<string>();
        var ts = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff");

        lines.Add("============================================================");
        lines.Add($"Snapshot #{round} @ {ts} | Matched Windows: {candidates.Count}");
        lines.Add("============================================================");

        foreach (var c in candidates)
        {
            // Skip dumping the huge main Phone Link window repeatedly if it's just the idle main window (>1600px wide)
            // Dump full tree for: ANY toast window, ANY compact/call popup window (<1400px), or Round 1
            bool isMainIdlePhoneLink =
                c.Proc.Equals("PhoneExperienceHost", StringComparison.OrdinalIgnoreCase) &&
                c.Name.Equals("Phone Link", StringComparison.OrdinalIgnoreCase) &&
                (c.El.CurrentBoundingRectangle.right - c.El.CurrentBoundingRectangle.left) > 1400;

            if (isMainIdlePhoneLink && round > 1)
            {
                sigParts.Add($"MAIN:{c.Proc}:{c.Rect}");
                continue;
            }

            var buttons = new List<string>();
            var texts = new List<string>();
            lines.Add("");
            lines.Add($"--- [{c.Tag}] Process={c.Proc} (PID={c.Pid}) Name=\"{c.Name}\" Class=\"{c.ClassName}\" Rect={c.Rect} ---");
            DumpTree(controlWalker, c.El, 1, maxDepth, lines, buttons, texts);

            if (buttons.Count > 0)
            {
                lines.Add(">>> 可点击控件汇总 (Button / Invoke):");
                lines.AddRange(buttons);
            }

            sigParts.Add($"{c.Proc}|{c.ClassName}|{c.Name}|{c.Rect}|{string.Join(",", buttons)}|{string.Join(",", texts.Take(6))}");
        }

        return new SnapshotResult
        {
            Signature = string.Join("||", sigParts),
            Text = string.Join(Environment.NewLine, lines),
        };
    }

    private static bool ContainsToastOrCallElements(CUIAutomation8 uia, IUIAutomationElement root)
    {
        try
        {
            string rootName = Clean(root.CurrentName);
            if (rootName.Contains("New notification", StringComparison.OrdinalIgnoreCase) ||
                rootName.Contains("新通知", StringComparison.OrdinalIgnoreCase) ||
                rootName.Contains("Incoming", StringComparison.OrdinalIgnoreCase) ||
                rootName.Contains("来电", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            // Check well-known toast AutomationIds
            foreach (var aid in ToastAutomationIds)
            {
                var cond = uia.CreatePropertyCondition(30011 /* UIA_AutomationIdPropertyId */, aid);
                var hit = root.FindFirst(TreeScope.TreeScope_Subtree, cond);
                if (hit != null) return true;
            }

            // Check any Button whose Name matches call actions
            var btnCond = uia.CreatePropertyCondition(30003 /* UIA_ControlTypePropertyId */, UIA_ControlType_Button);
            var btns = root.FindAll(TreeScope.TreeScope_Subtree, btnCond);
            if (btns != null)
            {
                int count = Math.Min(btns.Length, 30);
                for (int i = 0; i < count; i++)
                {
                    var b = btns.GetElement(i);
                    string bn = Clean(b.CurrentName);
                    foreach (var kw in CallButtonKeywords)
                    {
                        if (bn.Contains(kw, StringComparison.OrdinalIgnoreCase))
                        {
                            return true;
                        }
                    }
                }
            }
        }
        catch
        {
            // ignore
        }
        return false;
    }

    private static void DumpTree(
        IUIAutomationTreeWalker walker,
        IUIAutomationElement el,
        int depth,
        int maxDepth,
        List<string> lines,
        List<string> buttons,
        List<string> texts)
    {
        if (el == null || depth > maxDepth) return;
        try
        {
            string indent = new string(' ', depth * 2);
            int ct = el.CurrentControlType;
            string ctName = ControlTypeName(ct);
            string name = Clean(el.CurrentName);
            string autoId = Clean(el.CurrentAutomationId);
            string cls = Clean(el.CurrentClassName);
            string rect = FormatRect(el.CurrentBoundingRectangle);

            var pats = new List<string>();
            if (HasPattern(el, UIA_InvokePatternId)) pats.Add("Invoke");
            if (HasPattern(el, UIA_TogglePatternId)) pats.Add("Toggle");
            if (HasPattern(el, UIA_WindowPatternId)) pats.Add("Window");
            string patStr = pats.Count > 0 ? $" Patterns=[{string.Join(",", pats)}]" : "";

            lines.Add($"{indent}[{ctName}] Name=\"{name}\" AutomationId=\"{autoId}\" Class=\"{cls}\" Rect={rect}{patStr}");

            if (ct == UIA_ControlType_Button || pats.Contains("Invoke"))
            {
                buttons.Add($"  -> [{ctName}] Name=\"{name}\" AutomationId=\"{autoId}\" Class=\"{cls}\" Rect={rect}{patStr}");
            }
            if (ct == 50020 && !string.IsNullOrEmpty(name))
            {
                texts.Add(name);
            }

            if (depth < maxDepth)
            {
                var child = walker.GetFirstChildElement(el);
                int count = 0;
                while (child != null && count < 80)
                {
                    DumpTree(walker, child, depth + 1, maxDepth, lines, buttons, texts);
                    child = walker.GetNextSiblingElement(child);
                    count++;
                }
            }
        }
        catch
        {
            // element vanished mid-walk
        }
    }

    private static bool HasPattern(IUIAutomationElement el, int patternId)
    {
        try
        {
            return el.GetCurrentPattern(patternId) != null;
        }
        catch
        {
            return false;
        }
    }

    private sealed class WindowOpenedHandler : IUIAutomationEventHandler
    {
        private readonly CUIAutomation8 _uia;
        private readonly IUIAutomationTreeWalker _controlWalker;
        private readonly int _maxDepth;
        private readonly Action<string> _log;

        public WindowOpenedHandler(
            CUIAutomation8 uia,
            IUIAutomationTreeWalker controlWalker,
            int maxDepth,
            Action<string> log)
        {
            _uia = uia;
            _controlWalker = controlWalker;
            _maxDepth = maxDepth;
            _log = log;
        }

        public void HandleAutomationEvent(IUIAutomationElement sender, int eventId)
        {
            try
            {
                int pid = sender.CurrentProcessId;
                string proc = GetProcessNameSafe(pid);
                string cls = Clean(sender.CurrentClassName);
                string name = Clean(sender.CurrentName);
                string autoId = Clean(sender.CurrentAutomationId);
                string rect = FormatRect(sender.CurrentBoundingRectangle);
                string ts = DateTime.Now.ToString("HH:mm:ss.fff");

                bool interesting =
                    ShellProcessNames.Contains(proc) ||
                    cls.Contains("CoreWindow", StringComparison.OrdinalIgnoreCase) ||
                    cls.Contains("Toast", StringComparison.OrdinalIgnoreCase) ||
                    cls.Contains("Xaml", StringComparison.OrdinalIgnoreCase) ||
                    name.Contains("notification", StringComparison.OrdinalIgnoreCase) ||
                    name.Contains("通知", StringComparison.OrdinalIgnoreCase) ||
                    name.Contains("Call", StringComparison.OrdinalIgnoreCase) ||
                    name.Contains("Phone", StringComparison.OrdinalIgnoreCase) ||
                    name.Contains("来电", StringComparison.OrdinalIgnoreCase);

                if (proc.Equals("chrome", StringComparison.OrdinalIgnoreCase) ||
                    proc.Equals("wetype_renderer", StringComparison.OrdinalIgnoreCase) ||
                    proc.Equals("wetype_update", StringComparison.OrdinalIgnoreCase))
                {
                    return;
                }

                if (!interesting)
                {
                    _log($"[UIA3 WindowOpened-Other @ {ts}] Process={proc}({pid}) Name=\"{name}\" AutoId=\"{autoId}\" Class=\"{cls}\" Rect={rect}");
                    return;
                }

                var lines = new List<string>
                {
                    "",
                    $"*** [UIA3 WindowOpened @ {ts}] Process={proc}({pid}) Name=\"{name}\" AutoId=\"{autoId}\" Class=\"{cls}\" Rect={rect} ***"
                };
                var buttons = new List<string>();
                var texts = new List<string>();
                DumpTree(_controlWalker, sender, 1, _maxDepth, lines, buttons, texts);
                if (buttons.Count > 0)
                {
                    lines.Add(">>> [WindowOpened] 可点击控件:");
                    lines.AddRange(buttons);
                }
                _log(string.Join(Environment.NewLine, lines));
            }
            catch
            {
                // ignore
            }
        }
    }
}

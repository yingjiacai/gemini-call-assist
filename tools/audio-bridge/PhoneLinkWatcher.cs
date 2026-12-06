using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using UIAutomationClient = Interop.UIAutomationClient;

internal static class PhoneLinkWatcher
{
    private const int UIA_Window_WindowOpenedEventId = 20016;
    private const int UIA_AutomationIdPropertyId = 30011;
    private const int UIA_ControlTypePropertyId = 30003;
    private const int UIA_ControlType_Button = 50000;
    private const int UIA_ControlType_Text = 50020;
    private const int UIA_InvokePatternId = 10000;

    private static readonly string[] ToastViewIds =
    {
        "PriorityToastView",
        "NormalToastView",
        "FlexibleNormalToastView",
    };

    private static readonly string[] AcceptLabels =
    {
        "Accept on PC",
        "Accept",
        "Answer",
        "在电脑上接听",
        "接听",
        "接受",
    };

    private static readonly object StdoutLock = new();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindWindowExW(
        IntPtr hWndParent,
        IntPtr hWndChildAfter,
        string? lpszClass,
        string? lpszWindow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    private sealed class IncomingCallInfo
    {
        public string Caller { get; init; } = "";
        public string Sender { get; init; } = "";
        public string Attribution { get; init; } = "";
        public string AcceptLabel { get; init; } = "";
        public UIAutomationClient.IUIAutomationElement? AcceptButton { get; init; }
    }

    private sealed class ActiveCallInfo
    {
        public string Caller { get; init; } = "";
        public string Mode { get; init; } = "";
        public UIAutomationClient.IUIAutomationElement? EndButton { get; init; }
    }

    public static int RunWatch(string[] args)
    {
        int pollMs = 350;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--poll-ms" && i + 1 < args.Length)
            {
                pollMs = Math.Clamp(int.Parse(args[++i]), 150, 2000);
            }
        }

        Console.OutputEncoding = new UTF8Encoding(false);

        var uia = new UIAutomationClient.CUIAutomation8
        {
            ConnectionTimeout = 1500,
            TransactionTimeout = 1500,
        };
        var root = uia.GetRootElement();
        var rawWalker = uia.RawViewWalker;

        int topCount = CountDirectChildren(rawWalker, root);
        if (topCount == 0)
        {
            Emit(new
            {
                @event = "unavailable",
                reason = "desktop_isolated",
                detail = "当前进程处于无桌面可见的会话中 (UIA3 TopWindows=0)，无法监听 Phone Link 窗口",
            });
            return 0;
        }

        using var stopCts = new CancellationTokenSource();
        using var wakeSignal = new AutoResetEvent(false);

        var cmdQueue = new System.Collections.Concurrent.ConcurrentQueue<string>();

        // Read commands from parent Node process; exit immediately when stdin closes (parent crash/exit)
        _ = Task.Run(() =>
        {
            try
            {
                while (Console.In.ReadLine() is string line)
                {
                    var cmd = line.Trim().ToLowerInvariant();
                    if (cmd == "stop" || cmd == "exit")
                    {
                        stopCts.Cancel();
                        wakeSignal.Set();
                        break;
                    }
                    if (!string.IsNullOrEmpty(cmd))
                    {
                        cmdQueue.Enqueue(cmd);
                        wakeSignal.Set();
                    }
                }
            }
            catch
            {
                // stdin closed
            }
            finally
            {
                stopCts.Cancel();
                wakeSignal.Set();
            }
        });

        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            stopCts.Cancel();
            wakeSignal.Set();
        };

        var openedHandler = new WakeOnWindowOpenedHandler(wakeSignal);
        bool handlerRegistered = false;
        try
        {
            uia.AddAutomationEventHandler(
                UIA_Window_WindowOpenedEventId,
                root,
                UIAutomationClient.TreeScope.TreeScope_Subtree,
                null,
                openedHandler);
            handlerRegistered = true;
        }
        catch
        {
            // Fall back to pure polling if event registration fails
        }

        Emit(new { @event = "ready", topWindows = topCount, eventHook = handlerRegistered });

        bool wasRinging = false;
        string lastRingingCaller = "";
        int ringingMissCount = 0;

        bool wasActive = false;
        string lastActiveCaller = "";
        string lastActiveMode = "";
        int activeMissCount = 0;

        try
        {
            while (!stopCts.IsCancellationRequested)
            {
                // 1. Handle any queued commands from Node first
                while (cmdQueue.TryDequeue(out string? cmd))
                {
                    if (cmd == "accept")
                    {
                        HandleAcceptCommand(uia);
                    }
                    else if (cmd == "hangup")
                    {
                        HandleHangupCommand(uia, rawWalker, root);
                    }
                }

                // 2. Scan incoming call toast (ShellExperienceHost CoreWindow -> PriorityToastView)
                var incoming = FindIncomingCallToast(uia);
                if (incoming != null)
                {
                    ringingMissCount = 0;
                    if (!wasRinging || incoming.Caller != lastRingingCaller)
                    {
                        wasRinging = true;
                        lastRingingCaller = incoming.Caller;
                        Emit(new
                        {
                            @event = "incoming_ring",
                            caller = incoming.Caller,
                            sender = incoming.Sender,
                            attribution = incoming.Attribution,
                            acceptLabel = incoming.AcceptLabel,
                        });
                    }
                }
                else if (wasRinging)
                {
                    ringingMissCount++;
                    if (ringingMissCount >= 2)
                    {
                        wasRinging = false;
                        lastRingingCaller = "";
                        ringingMissCount = 0;
                        Emit(new { @event = "incoming_cleared" });
                    }
                }

                // 3. Scan active Phone Link call window (PhoneExperienceHost with MiniEndButton)
                var active = FindActiveCallWindow(uia, rawWalker, root);
                if (active != null)
                {
                    activeMissCount = 0;
                    if (!wasActive || active.Mode != lastActiveMode ||
                        (!string.IsNullOrEmpty(active.Caller) && active.Caller != lastActiveCaller))
                    {
                        wasActive = true;
                        if (!string.IsNullOrEmpty(active.Caller))
                        {
                            lastActiveCaller = active.Caller;
                        }
                        lastActiveMode = active.Mode;
                        Emit(new
                        {
                            @event = "call_active",
                            caller = lastActiveCaller,
                            mode = active.Mode,
                        });
                    }
                }
                else if (wasActive)
                {
                    activeMissCount++;
                    if (activeMissCount >= 2)
                    {
                        wasActive = false;
                        lastActiveCaller = "";
                        lastActiveMode = "";
                        activeMissCount = 0;
                        Emit(new { @event = "call_ended" });
                    }
                }

                wakeSignal.WaitOne(pollMs);
            }
        }
        finally
        {
            if (handlerRegistered)
            {
                try
                {
                    uia.RemoveAutomationEventHandler(UIA_Window_WindowOpenedEventId, root, openedHandler);
                }
                catch
                {
                    // ignore
                }
            }
        }

        return 0;
    }

    private static void HandleAcceptCommand(UIAutomationClient.CUIAutomation8 uia)
    {
        try
        {
            var incoming = FindIncomingCallToast(uia);
            if (incoming?.AcceptButton == null)
            {
                Emit(new
                {
                    @event = "answer_result",
                    ok = false,
                    error = "未找到 Phone Link 来电接听按钮 (Accept on PC)",
                });
                return;
            }

            if (incoming.AcceptButton.GetCurrentPattern(UIA_InvokePatternId) is UIAutomationClient.IUIAutomationInvokePattern invoke)
            {
                invoke.Invoke();
                Emit(new
                {
                    @event = "answer_result",
                    ok = true,
                    caller = incoming.Caller,
                    acceptLabel = incoming.AcceptLabel,
                });
                return;
            }

            Emit(new
            {
                @event = "answer_result",
                ok = false,
                error = "接听按钮不支持 UIA InvokePattern",
            });
        }
        catch (Exception ex)
        {
            Emit(new
            {
                @event = "answer_result",
                ok = false,
                error = ex.Message,
            });
        }
    }

    private static void HandleHangupCommand(
        UIAutomationClient.CUIAutomation8 uia,
        UIAutomationClient.IUIAutomationTreeWalker rawWalker,
        UIAutomationClient.IUIAutomationElement root)
    {
        try
        {
            var active = FindActiveCallWindow(uia, rawWalker, root);
            if (active?.EndButton == null)
            {
                Emit(new
                {
                    @event = "hangup_result",
                    ok = true,
                    detail = "通话窗口已关闭，无需重复点击挂断",
                });
                return;
            }

            if (active.EndButton.GetCurrentPattern(UIA_InvokePatternId) is UIAutomationClient.IUIAutomationInvokePattern invoke)
            {
                invoke.Invoke();
                Emit(new { @event = "hangup_result", ok = true });
                return;
            }

            Emit(new
            {
                @event = "hangup_result",
                ok = false,
                error = "挂断按钮 MiniEndButton 不支持 InvokePattern",
            });
        }
        catch (Exception ex)
        {
            Emit(new
            {
                @event = "hangup_result",
                ok = false,
                error = ex.Message,
            });
        }
    }

    private static IncomingCallInfo? FindIncomingCallToast(UIAutomationClient.CUIAutomation8 uia)
    {
        foreach (string probeClass in new[] { "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow" })
        {
            IntPtr h = IntPtr.Zero;
            while ((h = FindWindowExW(IntPtr.Zero, h, probeClass, null)) != IntPtr.Zero)
            {
                if (!IsWindowVisible(h)) continue;
                GetWindowThreadProcessId(h, out uint pid);
                string proc = GetProcessNameSafe((int)pid);
                if (!proc.Equals("ShellExperienceHost", StringComparison.OrdinalIgnoreCase) &&
                    !proc.Equals("ShellHost", StringComparison.OrdinalIgnoreCase) &&
                    !proc.Equals("explorer", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                try
                {
                    var win = uia.ElementFromHandle(h);
                    if (win == null) continue;
                    var rect = win.CurrentBoundingRectangle;
                    if (rect.right - rect.left <= 0 || rect.bottom - rect.top <= 0) continue;

                    foreach (string toastId in ToastViewIds)
                    {
                        var toastCond = uia.CreatePropertyCondition(UIA_AutomationIdPropertyId, toastId);
                        var toastEl = win.FindFirst(UIAutomationClient.TreeScope.TreeScope_Subtree, toastCond);
                        if (toastEl == null) continue;

                        string sender = GetDescendantTextByAutoId(uia, toastEl, "SenderName");
                        string title = GetDescendantTextByAutoId(uia, toastEl, "Title");
                        string message = GetDescendantTextByAutoId(uia, toastEl, "MessageText");
                        string attribution = GetDescendantTextByAutoId(uia, toastEl, "Attribution");
                        string toastName = Clean(toastEl.CurrentName);

                        bool isPhoneLinkAttribution =
                            attribution.Contains("Phone Link", StringComparison.OrdinalIgnoreCase) ||
                            attribution.Contains("手机连接", StringComparison.OrdinalIgnoreCase) ||
                            toastName.Contains("Phone Link", StringComparison.OrdinalIgnoreCase) ||
                            toastName.Contains("手机连接", StringComparison.OrdinalIgnoreCase);

                        bool isIncomingCall =
                            message.Contains("Incoming Call", StringComparison.OrdinalIgnoreCase) ||
                            message.Contains("来电", StringComparison.OrdinalIgnoreCase) ||
                            sender.Equals("Calls", StringComparison.OrdinalIgnoreCase) ||
                            sender.Equals("通话", StringComparison.OrdinalIgnoreCase);

                        if (!isPhoneLinkAttribution || !isIncomingCall)
                        {
                            continue;
                        }

                        var (acceptBtn, acceptLabel) = FindAcceptButton(uia, toastEl);
                        if (acceptBtn == null)
                        {
                            continue;
                        }

                        return new IncomingCallInfo
                        {
                            Caller = string.IsNullOrWhiteSpace(title) ? "未知来电" : title,
                            Sender = sender,
                            Attribution = attribution,
                            AcceptLabel = acceptLabel,
                            AcceptButton = acceptBtn,
                        };
                    }
                }
                catch
                {
                    // Transient toast animation
                }
            }
        }
        return null;
    }

    private static (UIAutomationClient.IUIAutomationElement? Button, string Label) FindAcceptButton(
        UIAutomationClient.CUIAutomation8 uia,
        UIAutomationClient.IUIAutomationElement toastEl)
    {
        var btnCond = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ControlType_Button);
        var btns = toastEl.FindAll(UIAutomationClient.TreeScope.TreeScope_Subtree, btnCond);
        if (btns == null) return (null, "");

        for (int i = 0; i < btns.Length; i++)
        {
            try
            {
                var btn = btns.GetElement(i);
                string autoId = Clean(btn.CurrentAutomationId);
                string name = Clean(btn.CurrentName);
                if (!string.Equals(autoId, "VerbButton", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(autoId))
                {
                    continue;
                }

                // Prefer exact / known Accept labels (never match Decline/Message/Dismiss)
                foreach (var label in AcceptLabels)
                {
                    if (name.Equals(label, StringComparison.OrdinalIgnoreCase) ||
                        name.StartsWith(label, StringComparison.OrdinalIgnoreCase))
                    {
                        return (btn, name);
                    }
                }
            }
            catch
            {
                // ignore
            }
        }
        return (null, "");
    }

    private static ActiveCallInfo? FindActiveCallWindow(
        UIAutomationClient.CUIAutomation8 uia,
        UIAutomationClient.IUIAutomationTreeWalker rawWalker,
        UIAutomationClient.IUIAutomationElement root)
    {
        try
        {
            var child = rawWalker.GetFirstChildElement(root);
            while (child != null)
            {
                try
                {
                    string proc = GetProcessNameSafe(child.CurrentProcessId);
                    if (proc.Equals("PhoneExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                        proc.Equals("YourPhone", StringComparison.OrdinalIgnoreCase))
                    {
                        var endCond = uia.CreatePropertyCondition(UIA_AutomationIdPropertyId, "MiniEndButton");
                        var endBtn = child.FindFirst(UIAutomationClient.TreeScope.TreeScope_Subtree, endCond);
                        if (endBtn != null)
                        {
                            string mode = GetDescendantTextByAutoId(uia, child, "TitleTextBlock");
                            string caller = ExtractCallerFromActiveWindow(uia, child);
                            return new ActiveCallInfo
                            {
                                Caller = caller,
                                Mode = string.IsNullOrEmpty(mode) ? "Call on PC" : mode,
                                EndButton = endBtn,
                            };
                        }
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
        return null;
    }

    private static string ExtractCallerFromActiveWindow(
        UIAutomationClient.CUIAutomation8 uia,
        UIAutomationClient.IUIAutomationElement callWin)
    {
        try
        {
            var scrollCond = uia.CreatePropertyCondition(UIA_AutomationIdPropertyId, "MiniScrollViewer");
            var scope = callWin.FindFirst(UIAutomationClient.TreeScope.TreeScope_Subtree, scrollCond) ?? callWin;

            var textCond = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ControlType_Text);
            var texts = scope.FindAll(UIAutomationClient.TreeScope.TreeScope_Subtree, textCond);
            if (texts != null)
            {
                int count = Math.Min(texts.Length, 16);
                for (int i = 0; i < count; i++)
                {
                    string t = Clean(texts.GetElement(i).CurrentName);
                    if (string.IsNullOrEmpty(t)) continue;
                    if (t.Equals("Call on PC", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Call on mobile device", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Transfer to phone", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Transfer to PC", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Mute", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Keypad", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("Hold", StringComparison.OrdinalIgnoreCase) ||
                        t.Equals("End", StringComparison.OrdinalIgnoreCase) ||
                        t.Contains(" - Call on ", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    return t;
                }
            }
        }
        catch
        {
            // ignore
        }
        return "";
    }

    private static string GetDescendantTextByAutoId(
        UIAutomationClient.CUIAutomation8 uia,
        UIAutomationClient.IUIAutomationElement root,
        string autoId)
    {
        try
        {
            var cond = uia.CreatePropertyCondition(UIA_AutomationIdPropertyId, autoId);
            var el = root.FindFirst(UIAutomationClient.TreeScope.TreeScope_Subtree, cond);
            return el != null ? Clean(el.CurrentName) : "";
        }
        catch
        {
            return "";
        }
    }

    private static int CountDirectChildren(
        UIAutomationClient.IUIAutomationTreeWalker walker,
        UIAutomationClient.IUIAutomationElement parent)
    {
        int n = 0;
        try
        {
            var c = walker.GetFirstChildElement(parent);
            while (c != null && n < 500)
            {
                n++;
                c = walker.GetNextSiblingElement(c);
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
            return "";
        }
    }

    private static string Clean(string? s)
    {
        return string.IsNullOrEmpty(s) ? "" : s.Replace('\r', ' ').Replace('\n', ' ').Trim();
    }

    private static void Emit(object payload)
    {
        string json = JsonSerializer.Serialize(payload);
        lock (StdoutLock)
        {
            Console.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private sealed class WakeOnWindowOpenedHandler : UIAutomationClient.IUIAutomationEventHandler
    {
        private readonly AutoResetEvent _wake;

        public WakeOnWindowOpenedHandler(AutoResetEvent wake)
        {
            _wake = wake;
        }

        public void HandleAutomationEvent(UIAutomationClient.IUIAutomationElement sender, int eventId)
        {
            try
            {
                string autoId = Clean(sender.CurrentAutomationId);
                string cls = Clean(sender.CurrentClassName);
                if (autoId.Contains("Toast", StringComparison.OrdinalIgnoreCase) ||
                    cls.Contains("Toast", StringComparison.OrdinalIgnoreCase) ||
                    cls.Contains("CoreWindow", StringComparison.OrdinalIgnoreCase) ||
                    cls.Contains("WinUIDesktopWin32WindowClass", StringComparison.OrdinalIgnoreCase))
                {
                    _wake.Set();
                }
            }
            catch
            {
                // ignore
            }
        }
    }
}

using System.Runtime.InteropServices;
using System.Text.Json;

internal sealed class SavedDefaultEndpoints
{
    public string RenderId { get; set; } = "";
    public string RenderName { get; set; } = "";
    public string CaptureId { get; set; } = "";
    public string CaptureName { get; set; } = "";
    public string SavedAt { get; set; } = "";
}

internal static class AudioPolicyInterop
{
    private const string DEVINTERFACE_AUDIO_RENDER = "{e6327cad-dcec-4949-ae8a-991e976a79d2}";
    private const string DEVINTERFACE_AUDIO_CAPTURE = "{2eef81be-33fa-4800-9670-1cd474972c3f}";

    private static readonly Guid CLSID_PolicyConfigClient = new("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9");
    private static readonly Guid IID_AudioPolicyConfigFactory_21H2 = new("ab3d4648-e242-459f-b02f-541c70306324");
    private static readonly Guid IID_AudioPolicyConfigFactory_Legacy = new("2a59116d-6c4f-45e0-a74f-707e3fef9258");

    // =========================================================================
    // 1. IPolicyConfig — Global Default Playback / Recording Switching
    // =========================================================================
    [ComImport]
    [Guid("F8679F50-850A-41CF-9C72-430F290290C8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPolicyConfig
    {
        [PreserveSig] int GetMixFormat(IntPtr a, IntPtr b);
        [PreserveSig] int GetDeviceFormat(IntPtr a, int b, IntPtr c);
        [PreserveSig] int ResetDeviceFormat(IntPtr a);
        [PreserveSig] int SetDeviceFormat(IntPtr a, IntPtr b, IntPtr c);
        [PreserveSig] int GetProcessingPeriod(IntPtr a, int b, IntPtr c, IntPtr d);
        [PreserveSig] int SetProcessingPeriod(IntPtr a, IntPtr b);
        [PreserveSig] int GetShareMode(IntPtr a, IntPtr b);
        [PreserveSig] int SetShareMode(IntPtr a, IntPtr b);
        [PreserveSig] int GetPropertyValue(IntPtr a, int b, IntPtr c, IntPtr d);
        [PreserveSig] int SetPropertyValue(IntPtr a, int b, IntPtr c, IntPtr d);
        [PreserveSig]
        int SetDefaultEndpoint(
            [In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId,
            [In] WasapiInterop.ERole eRole);
        [PreserveSig] int SetEndpointVisibility(IntPtr a, int b);
    }

    // =========================================================================
    // 2. IAudioPolicyConfigFactory (Win10 21H2+ / Win11) — Per-Process Routing
    //    Explicit IInspectable slots (3..5) + 19 preceding methods (6..24)
    //    so InterfaceIsIUnknown works reliably on .NET 9 without WinRT projection.
    // =========================================================================
    [ComImport]
    [Guid("ab3d4648-e242-459f-b02f-541c70306324")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioPolicyConfigFactory21H2
    {
        // IInspectable (vtable slots 3, 4, 5)
        [PreserveSig] int GetIids(out int iidCount, out IntPtr iids);
        [PreserveSig] int GetRuntimeClassName(out IntPtr className);
        [PreserveSig] int GetTrustLevel(out int trustLevel);

        // Preceding 19 internal methods (vtable slots 6..24)
        [PreserveSig] int _Stub01();
        [PreserveSig] int _Stub02();
        [PreserveSig] int _Stub03();
        [PreserveSig] int _Stub04();
        [PreserveSig] int _Stub05();
        [PreserveSig] int _Stub06();
        [PreserveSig] int _Stub07();
        [PreserveSig] int _Stub08();
        [PreserveSig] int _Stub09();
        [PreserveSig] int _Stub10();
        [PreserveSig] int _Stub11();
        [PreserveSig] int _Stub12();
        [PreserveSig] int _Stub13();
        [PreserveSig] int _Stub14();
        [PreserveSig] int _Stub15();
        [PreserveSig] int _Stub16();
        [PreserveSig] int _Stub17();
        [PreserveSig] int _Stub18();
        [PreserveSig] int _Stub19();

        // Slot 25
        [PreserveSig]
        int SetPersistedDefaultAudioEndpoint(
            uint processId,
            WasapiInterop.EDataFlow flow,
            WasapiInterop.ERole role,
            IntPtr deviceIdHString);

        // Slot 26
        [PreserveSig]
        int GetPersistedDefaultAudioEndpoint(
            uint processId,
            WasapiInterop.EDataFlow flow,
            WasapiInterop.ERole role,
            out IntPtr deviceIdHString);

        // Slot 27
        [PreserveSig]
        int ClearAllPersistedApplicationDefaultEndpoints();
    }

    [ComImport]
    [Guid("2a59116d-6c4f-45e0-a74f-707e3fef9258")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioPolicyConfigFactoryLegacy
    {
        // IInspectable
        [PreserveSig] int GetIids(out int iidCount, out IntPtr iids);
        [PreserveSig] int GetRuntimeClassName(out IntPtr className);
        [PreserveSig] int GetTrustLevel(out int trustLevel);

        // Preceding 19 internal methods
        [PreserveSig] int _Stub01();
        [PreserveSig] int _Stub02();
        [PreserveSig] int _Stub03();
        [PreserveSig] int _Stub04();
        [PreserveSig] int _Stub05();
        [PreserveSig] int _Stub06();
        [PreserveSig] int _Stub07();
        [PreserveSig] int _Stub08();
        [PreserveSig] int _Stub09();
        [PreserveSig] int _Stub10();
        [PreserveSig] int _Stub11();
        [PreserveSig] int _Stub12();
        [PreserveSig] int _Stub13();
        [PreserveSig] int _Stub14();
        [PreserveSig] int _Stub15();
        [PreserveSig] int _Stub16();
        [PreserveSig] int _Stub17();
        [PreserveSig] int _Stub18();
        [PreserveSig] int _Stub19();

        [PreserveSig]
        int SetPersistedDefaultAudioEndpoint(
            uint processId,
            WasapiInterop.EDataFlow flow,
            WasapiInterop.ERole role,
            IntPtr deviceIdHString);

        [PreserveSig]
        int GetPersistedDefaultAudioEndpoint(
            uint processId,
            WasapiInterop.EDataFlow flow,
            WasapiInterop.ERole role,
            out IntPtr deviceIdHString);

        [PreserveSig]
        int ClearAllPersistedApplicationDefaultEndpoints();
    }

    [DllImport("combase.dll", CharSet = CharSet.Unicode)]
    private static extern int WindowsCreateString(string sourceString, uint length, out IntPtr hstring);

    [DllImport("combase.dll")]
    private static extern int WindowsDeleteString(IntPtr hstring);

    [DllImport("combase.dll")]
    private static extern IntPtr WindowsGetStringRawBuffer(IntPtr hstring, out uint length);

    [DllImport("combase.dll")]
    private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManagerW(string? lpMachineName, string? lpDatabaseName, uint dwDesiredAccess);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenServiceW(IntPtr hSCManager, string lpServiceName, uint dwDesiredAccess);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatusEx(
        IntPtr hService,
        int InfoLevel,
        out SERVICE_STATUS_PROCESS lpBuffer,
        uint cbBufSize,
        out uint pcbBytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr hSCObject);

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_STATUS_PROCESS
    {
        public uint dwServiceType;
        public uint dwCurrentState;
        public uint dwControlsAccepted;
        public uint dwWin32ExitCode;
        public uint dwServiceSpecificExitCode;
        public uint dwCheckPoint;
        public uint dwWaitHint;
        public uint dwProcessId;
        public uint dwServiceFlags;
    }

    public static uint GetServiceProcessId(string serviceName)
    {
        const uint SC_MANAGER_CONNECT = 0x0001;
        const uint SERVICE_QUERY_STATUS = 0x0004;
        const int SC_STATUS_PROCESS_INFO = 0;

        IntPtr scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (scm == IntPtr.Zero) return 0;
        try
        {
            IntPtr svc = OpenServiceW(scm, serviceName, SERVICE_QUERY_STATUS);
            if (svc == IntPtr.Zero) return 0;
            try
            {
                if (QueryServiceStatusEx(
                        svc,
                        SC_STATUS_PROCESS_INFO,
                        out var status,
                        (uint)Marshal.SizeOf<SERVICE_STATUS_PROCESS>(),
                        out _))
                {
                    return status.dwProcessId;
                }
                return 0;
            }
            finally
            {
                CloseServiceHandle(svc);
            }
        }
        finally
        {
            CloseServiceHandle(scm);
        }
    }

    public static void SetSystemDefaultEndpoint(string deviceId)
    {
        if (string.IsNullOrWhiteSpace(deviceId))
        {
            throw new ArgumentException("Device ID cannot be empty.", nameof(deviceId));
        }

        var type = Type.GetTypeFromCLSID(CLSID_PolicyConfigClient)
            ?? throw new InvalidOperationException("Failed to resolve PolicyConfigClient CLSID.");
        var policy = (IPolicyConfig)(Activator.CreateInstance(type)
            ?? throw new InvalidOperationException("Failed to instantiate PolicyConfigClient."));
        try
        {
            // BTAGService reads eConsole; setting all 3 roles keeps Windows UI & apps consistent
            Marshal.ThrowExceptionForHR(policy.SetDefaultEndpoint(deviceId, WasapiInterop.ERole.eConsole));
            Marshal.ThrowExceptionForHR(policy.SetDefaultEndpoint(deviceId, WasapiInterop.ERole.eMultimedia));
            Marshal.ThrowExceptionForHR(policy.SetDefaultEndpoint(deviceId, WasapiInterop.ERole.eCommunications));
        }
        finally
        {
            Marshal.ReleaseComObject(policy);
        }
    }

    public static SavedDefaultEndpoints CaptureCurrentDefaults()
    {
        var enumerator = WasapiInterop.CreateEnumerator();
        try
        {
            string renderId = "";
            string renderName = "";
            if (enumerator.GetDefaultAudioEndpoint(WasapiInterop.EDataFlow.eRender, WasapiInterop.ERole.eConsole, out var rDev) == 0 && rDev != null)
            {
                try
                {
                    rDev.GetId(out renderId);
                    renderName = WasapiInterop.GetFriendlyName(rDev);
                }
                finally
                {
                    Marshal.ReleaseComObject(rDev);
                }
            }

            string captureId = "";
            string captureName = "";
            if (enumerator.GetDefaultAudioEndpoint(WasapiInterop.EDataFlow.eCapture, WasapiInterop.ERole.eConsole, out var cDev) == 0 && cDev != null)
            {
                try
                {
                    cDev.GetId(out captureId);
                    captureName = WasapiInterop.GetFriendlyName(cDev);
                }
                finally
                {
                    Marshal.ReleaseComObject(cDev);
                }
            }

            return new SavedDefaultEndpoints
            {
                RenderId = renderId ?? "",
                RenderName = renderName ?? "",
                CaptureId = captureId ?? "",
                CaptureName = captureName ?? "",
                SavedAt = DateTime.UtcNow.ToString("O")
            };
        }
        finally
        {
            Marshal.ReleaseComObject(enumerator);
        }
    }

    public static void SaveRestoreFile(string? path, SavedDefaultEndpoints saved)
    {
        if (string.IsNullOrWhiteSpace(path)) return;
        try
        {
            string full = Path.GetFullPath(path);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            string tmp = $"{full}.{Environment.ProcessId}.tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(saved, new JsonSerializerOptions { WriteIndented = true }));
            File.Move(tmp, full, overwrite: true);
        }
        catch
        {
            // best effort
        }
    }

    public static SavedDefaultEndpoints? TryLoadRestoreFile(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return null;
        try
        {
            return JsonSerializer.Deserialize<SavedDefaultEndpoints>(File.ReadAllText(path));
        }
        catch
        {
            return null;
        }
    }

    public static void DeleteRestoreFile(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return;
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // ignore
        }
    }

    private static string BuildDeviceInterfacePath(string endpointId, WasapiInterop.EDataFlow flow)
    {
        if (string.IsNullOrWhiteSpace(endpointId)) return "";
        if (endpointId.StartsWith(@"\\?\SWD#MMDEVAPI#", StringComparison.OrdinalIgnoreCase))
        {
            return endpointId;
        }
        string iface = flow == WasapiInterop.EDataFlow.eRender
            ? DEVINTERFACE_AUDIO_RENDER
            : DEVINTERFACE_AUDIO_CAPTURE;
        return $@"\\?\SWD#MMDEVAPI#{endpointId}#{iface}";
    }

    private static string ExtractEndpointIdFromDeviceInterfacePath(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return "";
        const string prefix = @"\\?\SWD#MMDEVAPI#";
        if (path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            string rest = path.Substring(prefix.Length);
            int hashIdx = rest.IndexOf('#');
            return hashIdx > 0 ? rest.Substring(0, hashIdx) : rest;
        }
        return path;
    }

    /// <summary>
    /// Programmatically sets the Windows 10/11 per-application audio endpoint (same backing store as Settings -> Volume Mixer).
    /// Pass empty/null endpointId to reset to System Default.
    /// </summary>
    public static (bool Ok, string Detail) SetProcessDefaultEndpoint(
        uint processId,
        WasapiInterop.EDataFlow flow,
        string? endpointId)
    {
        if (processId == 0)
        {
            return (false, "Invalid processId=0");
        }

        string className = "Windows.Media.Internal.AudioPolicyConfig";
        int hr = WindowsCreateString(className, (uint)className.Length, out IntPtr classHStr);
        if (hr != 0)
        {
            return (false, $"WindowsCreateString(class) failed: 0x{hr:X8}");
        }

        IntPtr deviceHStr = IntPtr.Zero;
        IntPtr factoryPtr = IntPtr.Zero;
        try
        {
            if (!string.IsNullOrWhiteSpace(endpointId))
            {
                string ifacePath = BuildDeviceInterfacePath(endpointId, flow);
                hr = WindowsCreateString(ifacePath, (uint)ifacePath.Length, out deviceHStr);
                if (hr != 0)
                {
                    return (false, $"WindowsCreateString(device) failed: 0x{hr:X8}");
                }
            }

            // Try Windows 10 21H2+ / Windows 11 IID first
            Guid iid21H2 = IID_AudioPolicyConfigFactory_21H2;
            hr = RoGetActivationFactory(classHStr, ref iid21H2, out factoryPtr);
            if (hr == 0 && factoryPtr != IntPtr.Zero)
            {
                var factory = (IAudioPolicyConfigFactory21H2)Marshal.GetObjectForIUnknown(factoryPtr);
                try
                {
                    int hr1 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eConsole, deviceHStr);
                    int hr2 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eMultimedia, deviceHStr);
                    int hr3 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eCommunications, deviceHStr);
                    if (hr1 == 0 && hr2 == 0)
                    {
                        return (true, $"21H2+ bound pid={processId} flow={flow} (commHr=0x{hr3:X8})");
                    }
                    return (false, $"SetPersistedDefaultAudioEndpoint(21H2) hr=0x{hr1:X8}/0x{hr2:X8}/0x{hr3:X8}");
                }
                finally
                {
                    Marshal.ReleaseComObject(factory);
                }
            }

            // Fallback to pre-21H2 Windows 10 IID
            Guid iidLegacy = IID_AudioPolicyConfigFactory_Legacy;
            hr = RoGetActivationFactory(classHStr, ref iidLegacy, out factoryPtr);
            if (hr == 0 && factoryPtr != IntPtr.Zero)
            {
                var factory = (IAudioPolicyConfigFactoryLegacy)Marshal.GetObjectForIUnknown(factoryPtr);
                try
                {
                    int hr1 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eConsole, deviceHStr);
                    int hr2 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eMultimedia, deviceHStr);
                    int hr3 = factory.SetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eCommunications, deviceHStr);
                    if (hr1 == 0 && hr2 == 0)
                    {
                        return (true, $"Legacy bound pid={processId} flow={flow} (commHr=0x{hr3:X8})");
                    }
                    return (false, $"SetPersistedDefaultAudioEndpoint(Legacy) hr=0x{hr1:X8}/0x{hr2:X8}/0x{hr3:X8}");
                }
                finally
                {
                    Marshal.ReleaseComObject(factory);
                }
            }

            return (false, $"RoGetActivationFactory failed: 0x{hr:X8}");
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
        finally
        {
            if (factoryPtr != IntPtr.Zero) Marshal.Release(factoryPtr);
            if (deviceHStr != IntPtr.Zero) WindowsDeleteString(deviceHStr);
            WindowsDeleteString(classHStr);
        }
    }

    public static string GetProcessDefaultEndpoint(uint processId, WasapiInterop.EDataFlow flow)
    {
        if (processId == 0) return "";

        string className = "Windows.Media.Internal.AudioPolicyConfig";
        if (WindowsCreateString(className, (uint)className.Length, out IntPtr classHStr) != 0)
        {
            return "";
        }

        IntPtr factoryPtr = IntPtr.Zero;
        IntPtr outHStr = IntPtr.Zero;
        try
        {
            Guid iid21H2 = IID_AudioPolicyConfigFactory_21H2;
            if (RoGetActivationFactory(classHStr, ref iid21H2, out factoryPtr) == 0 && factoryPtr != IntPtr.Zero)
            {
                var factory = (IAudioPolicyConfigFactory21H2)Marshal.GetObjectForIUnknown(factoryPtr);
                try
                {
                    if (factory.GetPersistedDefaultAudioEndpoint(processId, flow, WasapiInterop.ERole.eConsole, out outHStr) == 0
                        && outHStr != IntPtr.Zero)
                    {
                        IntPtr raw = WindowsGetStringRawBuffer(outHStr, out uint len);
                        if (raw != IntPtr.Zero && len > 0)
                        {
                            string s = Marshal.PtrToStringUni(raw, (int)len) ?? "";
                            return ExtractEndpointIdFromDeviceInterfacePath(s);
                        }
                    }
                }
                finally
                {
                    Marshal.ReleaseComObject(factory);
                }
            }
        }
        catch
        {
            // ignore
        }
        finally
        {
            if (outHStr != IntPtr.Zero) WindowsDeleteString(outHStr);
            if (factoryPtr != IntPtr.Zero) Marshal.Release(factoryPtr);
            WindowsDeleteString(classHStr);
        }
        return "";
    }
}

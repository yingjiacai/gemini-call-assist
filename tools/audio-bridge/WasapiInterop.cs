using System.Runtime.InteropServices;

internal sealed class AudioEndpointInfo
{
    public string Id { get; init; } = "";
    public string Name { get; init; } = "";
    public string Flow { get; init; } = ""; // "render" | "capture"
    public bool IsDefault { get; init; }
    public bool IsDefaultComm { get; init; }
    public bool IsVirtual { get; init; }
    public bool IsBluetooth { get; init; }
    public bool IsCallAssist { get; init; }
}

internal static class WasapiInterop
{
    public const string VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK = "VAD\\Process_Loopback";
    public const int AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
    public const int PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;
    public const int PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1;

    public const ushort VT_EMPTY = 0;
    public const ushort VT_LPWSTR = 31;
    public const ushort VT_BLOB = 65;

    public const ushort WAVE_FORMAT_PCM = 1;
    public const ushort WAVE_FORMAT_IEEE_FLOAT = 3;
    public const ushort WAVE_FORMAT_EXTENSIBLE = 0xFFFE;

    public const int AUDCLNT_SHAREMODE_SHARED = 0;
    public const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    public const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    public const uint AUDCLNT_STREAMFLAGS_NOPERSIST = 0x00080000;
    public const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    public const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;

    public const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

    public const uint DEVICE_STATE_ACTIVE = 0x00000001;
    public const uint STGM_READ = 0x00000000;
    public const uint CLSCTX_ALL = 23;

    public static readonly Guid CLSID_MMDeviceEnumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E");
    public static readonly Guid IID_IMMDeviceEnumerator = new("A95664D2-9614-4F35-A746-DE8DB63617E6");
    public static readonly Guid IID_IAudioClient = new("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
    public static readonly Guid IID_IAudioCaptureClient = new("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
    public static readonly Guid IID_IAudioRenderClient = new("F294ACFC-3146-4483-A7BF-ADDCA7C260E2");

    public static readonly PROPERTYKEY PKEY_Device_FriendlyName = new()
    {
        fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"),
        pid = 14
    };

    public static readonly PROPERTYKEY PKEY_DeviceInterface_FriendlyName = new()
    {
        fmtid = new Guid("026E516E-B814-414B-83CD-856D6FEF4822"),
        pid = 2
    };

    public enum EDataFlow
    {
        eRender = 0,
        eCapture = 1,
        eAll = 2
    }

    public enum ERole
    {
        eConsole = 0,
        eMultimedia = 1,
        eCommunications = 2
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROPERTYKEY
    {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
    {
        public uint TargetProcessId;
        public int ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public int ActivationType;
        public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BLOB
    {
        public uint cbSize;
        public IntPtr pBlobData;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    public struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr ptrVal;
        [FieldOffset(8)] public BLOB blob;
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90")]
    public interface IAgileObject
    {
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
    public interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(
            [Out] out int activateResult,
            [Out, MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
    public interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    public interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint cProps);
        [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT propvar);
        [PreserveSig] int Commit();
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    public interface IMMDevice
    {
        [PreserveSig]
        int Activate(
            [MarshalAs(UnmanagedType.LPStruct)] Guid iid,
            uint dwClsCtx,
            IntPtr pActivationParams,
            [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);

        [PreserveSig]
        int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);

        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);

        [PreserveSig]
        int GetState(out uint pdwState);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
    public interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out uint pcDevices);
        [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    public interface IMMDeviceEnumerator
    {
        [PreserveSig]
        int EnumAudioEndpoints(EDataFlow dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);

        [PreserveSig]
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice ppEndpoint);

        [PreserveSig]
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);

        [PreserveSig]
        int RegisterEndpointNotificationCallback(IntPtr pClient);

        [PreserveSig]
        int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")]
    public interface IAudioClient
    {
        [PreserveSig]
        int Initialize(
            int ShareMode,
            uint StreamFlags,
            long hnsBufferDuration,
            long hnsPeriodicity,
            ref WAVEFORMATEX pFormat,
            IntPtr AudioSessionGuid);

        [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig] int GetStreamLatency(out long phnsLatency);
        [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
        [PreserveSig] int IsFormatSupported(int ShareMode, ref WAVEFORMATEX pFormat, IntPtr ppClosestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);

        [PreserveSig]
        int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")]
    public interface IAudioCaptureClient
    {
        [PreserveSig]
        int GetBuffer(
            out IntPtr ppData,
            out uint pNumFramesToRead,
            out uint pdwFlags,
            out ulong pu64DevicePosition,
            out ulong pu64QPCPosition);

        [PreserveSig] int ReleaseBuffer(uint NumFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2")]
    public interface IAudioRenderClient
    {
        [PreserveSig] int GetBuffer(uint NumFramesRequested, out IntPtr ppData);
        [PreserveSig] int ReleaseBuffer(uint NumFramesWritten, uint dwFlags);
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    public static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        ref PROPVARIANT activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    [DllImport("ole32.dll")]
    public static extern int PropVariantClear(ref PROPVARIANT pvar);

    [DllImport("ole32.dll")]
    public static extern void CoTaskMemFree(IntPtr pv);

    [DllImport("winmm.dll")]
    public static extern uint timeBeginPeriod(uint uPeriod);

    [DllImport("winmm.dll")]
    public static extern uint timeEndPeriod(uint uPeriod);

    [ComVisible(true)]
    public sealed class ActivateCompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        private readonly TaskCompletionSource<IAudioClient> _tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation)
        {
            try
            {
                activateOperation.GetActivateResult(out int hr, out object unk);
                Marshal.ThrowExceptionForHR(hr);
                _tcs.TrySetResult((IAudioClient)unk);
            }
            catch (Exception ex)
            {
                _tcs.TrySetException(ex);
            }
        }

        public IAudioClient WaitForClient(TimeSpan timeout)
        {
            if (!_tcs.Task.Wait(timeout))
            {
                throw new TimeoutException("Timed out activating Windows Process Loopback audio interface.");
            }
            return _tcs.Task.GetAwaiter().GetResult();
        }
    }

    public static IMMDeviceEnumerator CreateEnumerator()
    {
        var type = Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator)
            ?? throw new InvalidOperationException("Failed to resolve MMDeviceEnumerator CLSID.");
        return (IMMDeviceEnumerator)(Activator.CreateInstance(type)
            ?? throw new InvalidOperationException("Failed to instantiate MMDeviceEnumerator."));
    }

    public static string? GetDefaultDeviceId(IMMDeviceEnumerator enumerator, EDataFlow flow, ERole role = ERole.eConsole)
    {
        try
        {
            int hr = enumerator.GetDefaultAudioEndpoint(flow, role, out var dev);
            if (hr != 0 || dev == null) return null;
            try
            {
                hr = dev.GetId(out string id);
                return hr == 0 ? id : null;
            }
            finally
            {
                Marshal.ReleaseComObject(dev);
            }
        }
        catch
        {
            return null;
        }
    }

    public static string GetFriendlyName(IMMDevice device)
    {
        try
        {
            int hr = device.OpenPropertyStore(STGM_READ, out var store);
            if (hr != 0 || store == null) return "";
            try
            {
                var key = PKEY_Device_FriendlyName;
                hr = store.GetValue(ref key, out var pv);
                if (hr == 0)
                {
                    try
                    {
                        if (pv.vt == VT_LPWSTR && pv.ptrVal != IntPtr.Zero)
                        {
                            return Marshal.PtrToStringUni(pv.ptrVal) ?? "";
                        }
                    }
                    finally
                    {
                        PropVariantClear(ref pv);
                    }
                }
            }
            finally
            {
                Marshal.ReleaseComObject(store);
            }
        }
        catch
        {
            // ignore
        }
        return "";
    }

    public static List<AudioEndpointInfo> EnumerateActiveEndpoints(EDataFlow flow)
    {
        var result = new List<AudioEndpointInfo>();
        var enumerator = CreateEnumerator();
        try
        {
            string? defConsole = GetDefaultDeviceId(enumerator, flow, ERole.eConsole);
            string? defComm = GetDefaultDeviceId(enumerator, flow, ERole.eCommunications);

            int hr = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, out var collection);
            if (hr != 0 || collection == null) return result;
            try
            {
                collection.GetCount(out uint count);
                for (uint i = 0; i < count; i++)
                {
                    if (collection.Item(i, out var dev) != 0 || dev == null) continue;
                    try
                    {
                        if (dev.GetId(out string id) != 0 || string.IsNullOrEmpty(id)) continue;
                        string name = GetFriendlyName(dev);
                        if (string.IsNullOrWhiteSpace(name)) name = id;

                        bool isCallAssist = name.Contains("CallAssist", StringComparison.OrdinalIgnoreCase);
                        bool isVirtual = isCallAssist
                            || name.Contains("Voicemeeter", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("VB-Audio", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("CABLE", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("Virtual", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("Steam Streaming", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("Sonar", StringComparison.OrdinalIgnoreCase);
                        bool isBluetooth = name.Contains("Hands-Free", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("Bluetooth", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("BTH", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("AFCD", StringComparison.OrdinalIgnoreCase);

                        result.Add(new AudioEndpointInfo
                        {
                            Id = id,
                            Name = name,
                            Flow = flow == EDataFlow.eRender ? "render" : "capture",
                            IsDefault = string.Equals(id, defConsole, StringComparison.OrdinalIgnoreCase),
                            IsDefaultComm = string.Equals(id, defComm, StringComparison.OrdinalIgnoreCase),
                            IsVirtual = isVirtual,
                            IsBluetooth = isBluetooth,
                            IsCallAssist = isCallAssist,
                        });
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(dev);
                    }
                }
            }
            finally
            {
                Marshal.ReleaseComObject(collection);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(enumerator);
        }
        return result;
    }

    public static IMMDevice? ResolveDevice(IMMDeviceEnumerator enumerator, EDataFlow flow, string? idOrNameQuery)
    {
        if (string.IsNullOrWhiteSpace(idOrNameQuery))
        {
            return enumerator.GetDefaultAudioEndpoint(flow, ERole.eConsole, out var defDev) == 0 ? defDev : null;
        }

        // 1. Exact WASAPI Endpoint ID lookup (e.g. "{0.0.0.00000000}.{...}")
        if (idOrNameQuery.StartsWith("{", StringComparison.Ordinal)
            && enumerator.GetDevice(idOrNameQuery, out var exactDev) == 0
            && exactDev != null)
        {
            if (exactDev.GetState(out uint state) == 0 && state == DEVICE_STATE_ACTIVE)
            {
                return exactDev;
            }
            Marshal.ReleaseComObject(exactDev);
        }

        // 2. Friendly name exact or substring fallback (backwards compatible with legacy config)
        if (enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, out var col) != 0 || col == null)
        {
            return null;
        }
        try
        {
            col.GetCount(out uint count);
            IMMDevice? partialMatch = null;
            for (uint i = 0; i < count; i++)
            {
                if (col.Item(i, out var dev) != 0 || dev == null) continue;
                string name = GetFriendlyName(dev);
                if (name.Equals(idOrNameQuery, StringComparison.OrdinalIgnoreCase))
                {
                    if (partialMatch != null) Marshal.ReleaseComObject(partialMatch);
                    return dev;
                }
                if (partialMatch == null && name.Contains(idOrNameQuery, StringComparison.OrdinalIgnoreCase))
                {
                    partialMatch = dev;
                }
                else
                {
                    Marshal.ReleaseComObject(dev);
                }
            }
            return partialMatch;
        }
        finally
        {
            Marshal.ReleaseComObject(col);
        }
    }

    public static WAVEFORMATEX CreateFloatMonoFormat(int sampleRate = 48000)
    {
        const ushort channels = 1;
        const ushort bits = 32;
        ushort blockAlign = (ushort)(channels * (bits / 8));
        return new WAVEFORMATEX
        {
            wFormatTag = WAVE_FORMAT_IEEE_FLOAT,
            nChannels = channels,
            nSamplesPerSec = (uint)sampleRate,
            nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
            nBlockAlign = blockAlign,
            wBitsPerSample = bits,
            cbSize = 0
        };
    }

    public static WAVEFORMATEX CreateFloatStereoFormat(int sampleRate = 48000)
    {
        const ushort channels = 2;
        const ushort bits = 32;
        ushort blockAlign = (ushort)(channels * (bits / 8));
        return new WAVEFORMATEX
        {
            wFormatTag = WAVE_FORMAT_IEEE_FLOAT,
            nChannels = channels,
            nSamplesPerSec = (uint)sampleRate,
            nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
            nBlockAlign = blockAlign,
            wBitsPerSample = bits,
            cbSize = 0
        };
    }

    public static WAVEFORMATEX CreatePcm16MonoFormat(int sampleRate = 24000)
    {
        const ushort channels = 1;
        const ushort bits = 16;
        ushort blockAlign = (ushort)(channels * (bits / 8));
        return new WAVEFORMATEX
        {
            wFormatTag = WAVE_FORMAT_PCM,
            nChannels = channels,
            nSamplesPerSec = (uint)sampleRate,
            nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
            nBlockAlign = blockAlign,
            wBitsPerSample = bits,
            cbSize = 0
        };
    }

    public static IAudioClient ActivateProcessLoopbackClient(uint targetPid, bool includeTree = true, int timeoutSec = 10)
    {
        var activationParams = new AUDIOCLIENT_ACTIVATION_PARAMS
        {
            ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            ProcessLoopbackParams = new AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
            {
                TargetProcessId = targetPid,
                ProcessLoopbackMode = includeTree
                    ? PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                    : PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
            }
        };

        IntPtr paramsPtr = Marshal.AllocHGlobal(Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>());
        try
        {
            Marshal.StructureToPtr(activationParams, paramsPtr, false);
            var propVariant = new PROPVARIANT
            {
                vt = VT_BLOB,
                blob = new BLOB
                {
                    cbSize = (uint)Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>(),
                    pBlobData = paramsPtr
                }
            };

            var handler = new ActivateCompletionHandler();
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                IID_IAudioClient,
                ref propVariant,
                handler,
                out _);

            return handler.WaitForClient(TimeSpan.FromSeconds(timeoutSec));
        }
        finally
        {
            Marshal.FreeHGlobal(paramsPtr);
        }
    }
}

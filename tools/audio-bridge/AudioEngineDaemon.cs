using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

internal static class AudioEngineDaemon
{
    private const int EngineSampleRate = 48000;
    private const int FrameChunkSamples = 480; // 10ms @ 48kHz
    private const int WriteChunkCap = 1920;    // 40ms catch-up cap per pump tick
    private const int PrebufferSamples = 960;  // 20ms jitter pre-buffer
    private const int FadeOutSamples = 960;    // 20ms smooth barge-in fade-out

    private static readonly object StdoutLock = new();
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private static void EmitJson(object payload)
    {
        string json = JsonSerializer.Serialize(payload, JsonOpts);
        lock (StdoutLock)
        {
            Console.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private sealed class FloatRingBuffer
    {
        private readonly float[] _buf;
        private readonly int _maxBuffered;
        private readonly int _prebuffer;
        private int _readPos;
        private int _writePos;
        private int _count;
        private bool _primed;
        private readonly object _lock = new();

        public FloatRingBuffer(int capacity = 48000, int maxBuffered = 9600, int prebuffer = PrebufferSamples) // cap latency at 200ms, 20ms jitter pre-buffer
        {
            _buf = new float[capacity];
            _maxBuffered = Math.Min(capacity - 1, Math.Max(1920, maxBuffered));
            _prebuffer = Math.Min(_maxBuffered / 2, Math.Max(0, prebuffer));
            _primed = _prebuffer == 0;
        }

        public int Count
        {
            get { lock (_lock) { return _count; } }
        }

        public bool IsPrimedAndNonEmpty
        {
            get
            {
                lock (_lock)
                {
                    if (!_primed && _count >= _prebuffer)
                    {
                        _primed = true;
                    }
                    return _primed && _count > 0;
                }
            }
        }

        public void Clear()
        {
            lock (_lock)
            {
                _readPos = 0;
                _writePos = 0;
                _count = 0;
                _primed = _prebuffer == 0;
            }
        }

        public void Write(ReadOnlySpan<float> src)
        {
            lock (_lock)
            {
                for (int i = 0; i < src.Length; i++)
                {
                    _buf[_writePos] = src[i];
                    _writePos = (_writePos + 1) % _buf.Length;
                    if (_count < _buf.Length)
                    {
                        _count++;
                    }
                    else
                    {
                        _readPos = (_readPos + 1) % _buf.Length;
                    }
                }
                // Trim stale excess latency so live voice never drifts over long calls
                if (_count > _maxBuffered)
                {
                    int drop = _count - _maxBuffered;
                    _readPos = (_readPos + drop) % _buf.Length;
                    _count -= drop;
                }
                if (!_primed && _count >= _prebuffer)
                {
                    _primed = true;
                }
            }
        }

        public int Read(Span<float> dst)
        {
            lock (_lock)
            {
                if (!_primed)
                {
                    if (_count < _prebuffer)
                    {
                        dst.Clear();
                        return 0;
                    }
                    _primed = true;
                }
                if (_count == 0)
                {
                    _primed = _prebuffer == 0;
                    dst.Clear();
                    return 0;
                }

                int toRead = Math.Min(dst.Length, _count);
                for (int i = 0; i < toRead; i++)
                {
                    dst[i] = _buf[_readPos];
                    _readPos = (_readPos + 1) % _buf.Length;
                }
                _count -= toRead;
                if (_count == 0)
                {
                    _primed = _prebuffer == 0;
                }
                if (toRead < dst.Length)
                {
                    dst.Slice(toRead).Clear();
                }
                return toRead;
            }
        }
    }

    private sealed class WasapiCaptureStream : IDisposable
    {
        private WasapiInterop.IAudioClient? _client;
        private WasapiInterop.IAudioCaptureClient? _capture;
        private readonly int _channels;
        private readonly bool _isFloat;
        private bool _disposed;

        private WasapiCaptureStream(WasapiInterop.IAudioClient client, WasapiInterop.IAudioCaptureClient capture, int channels, bool isFloat)
        {
            _client = client;
            _capture = capture;
            _channels = channels;
            _isFloat = isFloat;
        }

        public static WasapiCaptureStream OpenProcessLoopback(uint pid, bool includeTree = true)
        {
            var client = WasapiInterop.ActivateProcessLoopbackClient(pid, includeTree, timeoutSec: 8);
            var fmt = WasapiInterop.CreateFloatMonoFormat(EngineSampleRate);
            uint flags = WasapiInterop.AUDCLNT_STREAMFLAGS_LOOPBACK
                       | WasapiInterop.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | WasapiInterop.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            int hr = client.Initialize(
                WasapiInterop.AUDCLNT_SHAREMODE_SHARED,
                flags,
                1_000_000, // 100ms
                0,
                ref fmt,
                IntPtr.Zero);
            if (hr != 0)
            {
                Marshal.ReleaseComObject(client);
                Marshal.ThrowExceptionForHR(hr);
            }

            hr = client.GetService(WasapiInterop.IID_IAudioCaptureClient, out object capObj);
            if (hr != 0)
            {
                Marshal.ReleaseComObject(client);
                Marshal.ThrowExceptionForHR(hr);
            }

            hr = client.Start();
            if (hr != 0)
            {
                Marshal.ReleaseComObject(capObj);
                Marshal.ReleaseComObject(client);
                Marshal.ThrowExceptionForHR(hr);
            }
            return new WasapiCaptureStream(client, (WasapiInterop.IAudioCaptureClient)capObj, 1, isFloat: true);
        }

        public static WasapiCaptureStream OpenEndpoint(string? deviceIdOrName, bool loopback)
        {
            var enumerator = WasapiInterop.CreateEnumerator();
            try
            {
                var flow = loopback ? WasapiInterop.EDataFlow.eRender : WasapiInterop.EDataFlow.eCapture;
                var dev = WasapiInterop.ResolveDevice(enumerator, flow, deviceIdOrName)
                    ?? throw new InvalidOperationException($"Audio capture endpoint not found: '{deviceIdOrName}'");
                try
                {
                    int hr = dev.Activate(WasapiInterop.IID_IAudioClient, WasapiInterop.CLSCTX_ALL, IntPtr.Zero, out object clientObj);
                    Marshal.ThrowExceptionForHR(hr);
                    var client = (WasapiInterop.IAudioClient)clientObj;

                    var fmt = WasapiInterop.CreateFloatMonoFormat(EngineSampleRate);
                    uint flags = (loopback ? WasapiInterop.AUDCLNT_STREAMFLAGS_LOOPBACK : 0u)
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                    hr = client.Initialize(
                        WasapiInterop.AUDCLNT_SHAREMODE_SHARED,
                        flags,
                        1_000_000,
                        0,
                        ref fmt,
                        IntPtr.Zero);
                    if (hr != 0)
                    {
                        // Fallback to stereo float if mono auto-convert is rejected by a driver
                        fmt = WasapiInterop.CreateFloatStereoFormat(EngineSampleRate);
                        hr = client.Initialize(
                            WasapiInterop.AUDCLNT_SHAREMODE_SHARED,
                            flags,
                            1_000_000,
                            0,
                            ref fmt,
                            IntPtr.Zero);
                        if (hr != 0)
                        {
                            Marshal.ReleaseComObject(client);
                            Marshal.ThrowExceptionForHR(hr);
                        }
                    }

                    hr = client.GetService(WasapiInterop.IID_IAudioCaptureClient, out object capObj);
                    if (hr != 0)
                    {
                        Marshal.ReleaseComObject(client);
                        Marshal.ThrowExceptionForHR(hr);
                    }

                    hr = client.Start();
                    if (hr != 0)
                    {
                        Marshal.ReleaseComObject(capObj);
                        Marshal.ReleaseComObject(client);
                        Marshal.ThrowExceptionForHR(hr);
                    }

                    return new WasapiCaptureStream(client, (WasapiInterop.IAudioCaptureClient)capObj, fmt.nChannels, isFloat: true);
                }
                finally
                {
                    Marshal.ReleaseComObject(dev);
                }
            }
            finally
            {
                Marshal.ReleaseComObject(enumerator);
            }
        }

        public unsafe int ReadInto(FloatRingBuffer target, out float rms, FloatRingBuffer? secondaryCopy = null)
        {
            rms = 0f;
            if (_disposed || _capture == null) return 0;

            int totalFrames = 0;
            double sumSq = 0;
            float[] scratch = Array.Empty<float>();

            int hr = _capture.GetNextPacketSize(out uint packetFrames);
            if (hr != 0) return 0;

            while (packetFrames > 0)
            {
                hr = _capture.GetBuffer(out IntPtr dataPtr, out uint numFrames, out uint flags, out _, out _);
                if (hr != 0) break;

                int frames = (int)numFrames;
                if (frames > 0)
                {
                    if (scratch.Length < frames)
                    {
                        scratch = new float[frames];
                    }

                    bool silent = (flags & WasapiInterop.AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == IntPtr.Zero;
                    if (silent)
                    {
                        Array.Clear(scratch, 0, frames);
                    }
                    else if (_isFloat)
                    {
                        float* fp = (float*)dataPtr;
                        if (_channels == 1)
                        {
                            for (int i = 0; i < frames; i++)
                            {
                                float s = fp[i];
                                scratch[i] = s;
                                sumSq += s * s;
                            }
                        }
                        else
                        {
                            float invCh = 1.0f / _channels;
                            for (int i = 0; i < frames; i++)
                            {
                                float acc = 0f;
                                int baseIdx = i * _channels;
                                for (int c = 0; c < _channels; c++) acc += fp[baseIdx + c];
                                float s = acc * invCh;
                                scratch[i] = s;
                                sumSq += s * s;
                            }
                        }
                    }

                    var span = scratch.AsSpan(0, frames);
                    target.Write(span);
                    secondaryCopy?.Write(span);
                    totalFrames += frames;
                }

                _capture.ReleaseBuffer(numFrames);
                hr = _capture.GetNextPacketSize(out packetFrames);
                if (hr != 0) break;
            }

            if (totalFrames > 0)
            {
                rms = (float)Math.Sqrt(sumSq / totalFrames);
            }
            return totalFrames;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try { _client?.Stop(); } catch { }
            if (_capture != null) { try { Marshal.ReleaseComObject(_capture); } catch { } _capture = null; }
            if (_client != null) { try { Marshal.ReleaseComObject(_client); } catch { } _client = null; }
        }
    }

    private sealed class WasapiRenderStream : IDisposable
    {
        private WasapiInterop.IAudioClient? _client;
        private WasapiInterop.IAudioRenderClient? _render;
        private readonly uint _bufferFrames;
        private readonly int _channels;
        private bool _disposed;

        public string DeviceId { get; }
        public string DeviceName { get; }

        private WasapiRenderStream(
            WasapiInterop.IAudioClient client,
            WasapiInterop.IAudioRenderClient render,
            uint bufferFrames,
            int channels,
            string deviceId,
            string deviceName)
        {
            _client = client;
            _render = render;
            _bufferFrames = bufferFrames;
            _channels = channels;
            DeviceId = deviceId;
            DeviceName = deviceName;
        }

        public int BufferFrames => (int)_bufferFrames;

        public static WasapiRenderStream OpenEndpoint(string? deviceIdOrName, long bufferDurationHns = 1_000_000) // 100ms glitch-free shared buffer
        {
            var enumerator = WasapiInterop.CreateEnumerator();
            try
            {
                var dev = WasapiInterop.ResolveDevice(enumerator, WasapiInterop.EDataFlow.eRender, deviceIdOrName)
                    ?? throw new InvalidOperationException($"Audio render endpoint not found: '{deviceIdOrName}'");
                try
                {
                    dev.GetId(out string id);
                    string name = WasapiInterop.GetFriendlyName(dev);

                    int hr = dev.Activate(WasapiInterop.IID_IAudioClient, WasapiInterop.CLSCTX_ALL, IntPtr.Zero, out object clientObj);
                    Marshal.ThrowExceptionForHR(hr);
                    var client = (WasapiInterop.IAudioClient)clientObj;

                    uint flags = WasapiInterop.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_NOPERSIST;

                    var fmt = WasapiInterop.CreateFloatStereoFormat(EngineSampleRate);
                    hr = client.Initialize(WasapiInterop.AUDCLNT_SHAREMODE_SHARED, flags, bufferDurationHns, 0, ref fmt, IntPtr.Zero);
                    if (hr != 0)
                    {
                        fmt = WasapiInterop.CreateFloatMonoFormat(EngineSampleRate);
                        hr = client.Initialize(WasapiInterop.AUDCLNT_SHAREMODE_SHARED, flags, bufferDurationHns, 0, ref fmt, IntPtr.Zero);
                        if (hr != 0)
                        {
                            Marshal.ReleaseComObject(client);
                            Marshal.ThrowExceptionForHR(hr);
                        }
                    }

                    Marshal.ThrowExceptionForHR(client.GetBufferSize(out uint bufFrames));
                    hr = client.GetService(WasapiInterop.IID_IAudioRenderClient, out object renderObj);
                    if (hr != 0)
                    {
                        Marshal.ReleaseComObject(client);
                        Marshal.ThrowExceptionForHR(hr);
                    }

                    // Pre-fill 20ms silence so initial start has zero glitch without adding 100ms fixed delay
                    var render = (WasapiInterop.IAudioRenderClient)renderObj;
                    uint prefill = Math.Min(bufFrames, 960u);
                    if (prefill > 0 && render.GetBuffer(prefill, out IntPtr initPtr) == 0)
                    {
                        render.ReleaseBuffer(prefill, WasapiInterop.AUDCLNT_BUFFERFLAGS_SILENT);
                    }

                    hr = client.Start();
                    if (hr != 0)
                    {
                        Marshal.ReleaseComObject(render);
                        Marshal.ReleaseComObject(client);
                        Marshal.ThrowExceptionForHR(hr);
                    }

                    return new WasapiRenderStream(client, render, bufFrames, fmt.nChannels, id ?? "", name);
                }
                finally
                {
                    Marshal.ReleaseComObject(dev);
                }
            }
            finally
            {
                Marshal.ReleaseComObject(enumerator);
            }
        }

        public int GetAvailableFrames()
        {
            if (_disposed || _client == null) return 0;
            if (_client.GetCurrentPadding(out uint padding) != 0) return 0;
            return _bufferFrames > padding ? (int)(_bufferFrames - padding) : 0;
        }

        public unsafe bool WriteMono(ReadOnlySpan<float> samples)
        {
            if (_disposed || _render == null || samples.Length == 0) return false;
            int hr = _render.GetBuffer((uint)samples.Length, out IntPtr dataPtr);
            if (hr != 0 || dataPtr == IntPtr.Zero) return false;

            float* dst = (float*)dataPtr;
            if (_channels == 1)
            {
                for (int i = 0; i < samples.Length; i++)
                {
                    dst[i] = samples[i];
                }
            }
            else if (_channels == 2)
            {
                for (int i = 0; i < samples.Length; i++)
                {
                    float s = samples[i];
                    dst[i * 2] = s;
                    dst[i * 2 + 1] = s;
                }
            }
            else
            {
                for (int i = 0; i < samples.Length; i++)
                {
                    float s = samples[i];
                    int b = i * _channels;
                    for (int c = 0; c < _channels; c++) dst[b + c] = s;
                }
            }

            _render.ReleaseBuffer((uint)samples.Length, 0);
            return true;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try { _client?.Stop(); } catch { }
            if (_render != null) { try { Marshal.ReleaseComObject(_render); } catch { } _render = null; }
            if (_client != null) { try { Marshal.ReleaseComObject(_client); } catch { } _client = null; }
        }
    }

    private sealed class GreetingMemoryBuffer
    {
        private readonly object _lock = new();
        private float[] _samples = Array.Empty<float>();
        private string _sourcePath = "";
        private int _cursor;
        private bool _playing;
        private int _fadeRemaining = -1;
        private long _startedAtTicks;

        public bool IsLoaded
        {
            get { lock (_lock) { return _samples.Length > 0; } }
        }

        public bool IsPlaying
        {
            get { lock (_lock) { return _playing; } }
        }

        public double DurationSec
        {
            get { lock (_lock) { return (double)_samples.Length / EngineSampleRate; } }
        }

        public string SourcePath
        {
            get { lock (_lock) { return _sourcePath; } }
        }

        public (bool Ok, double DurationSec, string Error) LoadFromWav(string wavPath)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(wavPath) || !File.Exists(wavPath))
                {
                    lock (_lock)
                    {
                        _samples = Array.Empty<float>();
                        _sourcePath = "";
                        _playing = false;
                        _cursor = 0;
                        _fadeRemaining = -1;
                    }
                    return (false, 0, $"WAV file not found: {wavPath}");
                }

                float[] resampled = DecodeWavTo48kMonoFloat(wavPath);
                lock (_lock)
                {
                    _samples = resampled;
                    _sourcePath = wavPath;
                    _playing = false;
                    _cursor = 0;
                    _fadeRemaining = -1;
                }
                return (true, Math.Round((double)resampled.Length / EngineSampleRate, 3), "");
            }
            catch (Exception ex)
            {
                return (false, 0, ex.Message);
            }
        }

        public bool StartPlayback()
        {
            lock (_lock)
            {
                if (_samples.Length == 0) return false;
                _cursor = 0;
                _fadeRemaining = -1;
                _playing = true;
                _startedAtTicks = Environment.TickCount64;
                return true;
            }
        }

        public void StopPlayback(bool immediate = false)
        {
            lock (_lock)
            {
                if (!_playing) return;
                if (immediate)
                {
                    _playing = false;
                    _fadeRemaining = -1;
                    return;
                }
                if (_fadeRemaining < 0)
                {
                    _fadeRemaining = FadeOutSamples;
                }
            }
        }

        public bool MixInto(Span<float> target, out bool justFinished, out long elapsedMs)
        {
            justFinished = false;
            elapsedMs = 0;
            lock (_lock)
            {
                if (!_playing || _samples.Length == 0)
                {
                    return false;
                }

                for (int i = 0; i < target.Length; i++)
                {
                    if (_cursor >= _samples.Length)
                    {
                        _playing = false;
                        _fadeRemaining = -1;
                        justFinished = true;
                        elapsedMs = Math.Max(0, Environment.TickCount64 - _startedAtTicks);
                        break;
                    }

                    float s = _samples[_cursor++];
                    if (_fadeRemaining >= 0)
                    {
                        float gain = (float)_fadeRemaining / FadeOutSamples;
                        s *= gain;
                        _fadeRemaining--;
                        if (_fadeRemaining <= 0)
                        {
                            _playing = false;
                            _fadeRemaining = -1;
                            justFinished = true;
                            elapsedMs = Math.Max(0, Environment.TickCount64 - _startedAtTicks);
                            break;
                        }
                    }

                    target[i] += s;
                }
                return true;
            }
        }
    }

    private sealed class EngineState
    {
        public string RestoreFilePath { get; init; } = "";
        public GreetingMemoryBuffer Greeting { get; } = new();

        public string SilentSinkId { get; set; } = "";
        public string AiMicRenderId { get; set; } = "";
        public string AiMicCaptureId { get; set; } = "";
        public string PhoneMicRenderId { get; set; } = "";
        public string PhoneMicCaptureId { get; set; } = "";
        public string MonitorRenderId { get; set; } = "";
        public string SimCaptureId { get; set; } = "";

        public bool DefaultsTakenOver { get; set; }
        public SavedDefaultEndpoints? SavedDefaults { get; set; }

        public volatile bool MonitorEnabled;
        public volatile float MonitorVolume = 0.8f;
        public volatile bool MonitorIncludeCaller = true;
        public volatile bool MonitorIncludeAi = true;

        public ActiveRouteRunner? ActiveRoute { get; set; }
    }

    private sealed class ActiveRouteRunner : IDisposable
    {
        private readonly EngineState _state;
        private readonly string _mode; // "phone" | "simulation"
        private readonly uint _agyPid;
        private readonly uint _btagPid;
        private readonly bool _speakerEchoGuard;
        private readonly string _downlinkSourceMode; // "process_loopback" | "endpoint_loopback"
        private readonly CancellationTokenSource _cts = new();
        private readonly Thread _thread;

        private readonly FloatRingBuffer _downlinkRing = new(48000, 3840);
        private readonly FloatRingBuffer _uplinkAiRing = new(48000, 3840);
        private readonly FloatRingBuffer _monitorCallerRing = new(48000, 3840);
        private readonly FloatRingBuffer _monitorAiRing = new(48000, 3840);

        public string Mode => _mode;
        public string EffectivePathSummary { get; private set; } = "";

        public ActiveRouteRunner(
            EngineState state,
            string mode,
            uint agyPid,
            uint btagPid,
            bool speakerEchoGuard,
            string downlinkSourceMode)
        {
            _state = state;
            _mode = mode;
            _agyPid = agyPid;
            _btagPid = btagPid;
            _speakerEchoGuard = speakerEchoGuard;
            _downlinkSourceMode = downlinkSourceMode;

            _thread = new Thread(PumpLoop)
            {
                IsBackground = true,
                Name = "CallAssist-WASAPI-Router",
                Priority = ThreadPriority.AboveNormal,
            };
            _thread.Start();
        }

        private void PumpLoop()
        {
            WasapiInterop.timeBeginPeriod(1);

            WasapiCaptureStream? downlinkCap = null;
            WasapiRenderStream? aiMicRender = null;
            WasapiCaptureStream? agyCap = null;
            WasapiRenderStream? uplinkRender = null;
            WasapiRenderStream? monitorRender = null;

            bool useVirtualRouting = _mode == "phone"
                || (!string.IsNullOrWhiteSpace(_state.AiMicRenderId) && !string.IsNullOrWhiteSpace(_state.SilentSinkId));

            var summaryParts = new List<string>();
            try
            {
                // 1. Setup Downlink (Caller -> AI Mic, or Sim Physical Mic -> AI Mic)
                if (useVirtualRouting && !string.IsNullOrWhiteSpace(_state.AiMicRenderId))
                {
                    if (_mode == "phone")
                    {
                        if (_downlinkSourceMode == "direct_virtual")
                        {
                            // BTAGService renders straight to aiMicRenderId (e.g. Voicemeeter Input -> Out B1 -> agy mic)
                            if (!string.IsNullOrWhiteSpace(_state.AiMicCaptureId))
                            {
                                try
                                {
                                    downlinkCap = WasapiCaptureStream.OpenEndpoint(_state.AiMicCaptureId, loopback: false);
                                }
                                catch (Exception ex)
                                {
                                    EmitJson(new { @event = "route_warning", stage = "downlink_direct_meter", detail = ex.Message });
                                }
                            }
                            summaryParts.Add($"Downlink(Direct): BTAGService -> {_state.AiMicCaptureId} (零中转直连)");
                        }
                        else
                        {
                            aiMicRender = WasapiRenderStream.OpenEndpoint(_state.AiMicRenderId);
                            if (_downlinkSourceMode != "endpoint_loopback" && _btagPid > 0)
                            {
                                try
                                {
                                    downlinkCap = WasapiCaptureStream.OpenProcessLoopback(_btagPid, includeTree: true);
                                    summaryParts.Add($"Downlink: BTAGService(PID={_btagPid}) ProcessLoopback -> {aiMicRender.DeviceName}");
                                }
                                catch (Exception ex)
                                {
                                    EmitJson(new { @event = "route_warning", stage = "downlink_process_loopback", detail = ex.Message });
                                }
                            }

                            if (downlinkCap == null && !string.IsNullOrWhiteSpace(_state.SilentSinkId))
                            {
                                downlinkCap = WasapiCaptureStream.OpenEndpoint(_state.SilentSinkId, loopback: true);
                                summaryParts.Add($"Downlink: EndpointLoopback(SilentSink) -> {aiMicRender.DeviceName}");
                            }
                        }
                    }
                    else
                    {
                        aiMicRender = WasapiRenderStream.OpenEndpoint(_state.AiMicRenderId);
                        string simCapId = !string.IsNullOrWhiteSpace(_state.SimCaptureId)
                            ? _state.SimCaptureId
                            : (_state.SavedDefaults?.CaptureId ?? "");
                        downlinkCap = WasapiCaptureStream.OpenEndpoint(simCapId, loopback: false);
                        summaryParts.Add($"Downlink(Sim): PhysicalMic -> {aiMicRender.DeviceName}");
                    }
                }

                // 2. Setup Uplink (AI + Greeting -> Phone Mic, or -> Physical Speaker in Simulation)
                if (_mode == "phone")
                {
                    if (!string.IsNullOrWhiteSpace(_state.PhoneMicRenderId))
                    {
                        uplinkRender = WasapiRenderStream.OpenEndpoint(_state.PhoneMicRenderId);
                    }
                    else
                    {
                        throw new InvalidOperationException("Phone mode requires phoneMicRenderId to be configured.");
                    }

                    if (_agyPid > 0)
                    {
                        try
                        {
                            agyCap = WasapiCaptureStream.OpenProcessLoopback(_agyPid, includeTree: true);
                            summaryParts.Add($"Uplink: agy(PID={_agyPid}) + Greeting -> {uplinkRender.DeviceName}");
                        }
                        catch (Exception ex)
                        {
                            EmitJson(new { @event = "route_warning", stage = "uplink_process_loopback", detail = ex.Message });
                        }
                    }
                }
                else
                {
                    // Simulation mode: play to physical speaker (saved default or configured monitor speaker)
                    string targetSpeaker = !string.IsNullOrWhiteSpace(_state.MonitorRenderId)
                        ? _state.MonitorRenderId
                        : (_state.SavedDefaults?.RenderId ?? "");
                    uplinkRender = WasapiRenderStream.OpenEndpoint(targetSpeaker);

                    if (useVirtualRouting && _agyPid > 0)
                    {
                        try
                        {
                            agyCap = WasapiCaptureStream.OpenProcessLoopback(_agyPid, includeTree: true);
                            summaryParts.Add($"Uplink(Sim): agy(PID={_agyPid}) + Greeting -> {uplinkRender.DeviceName}");
                        }
                        catch (Exception ex)
                        {
                            EmitJson(new { @event = "route_warning", stage = "sim_uplink_process_loopback", detail = ex.Message });
                        }
                    }
                    else
                    {
                        summaryParts.Add($"Uplink(DirectSim): Greeting -> {uplinkRender.DeviceName}");
                    }
                }

                EffectivePathSummary = string.Join(" | ", summaryParts);
                EmitJson(new
                {
                    @event = "route_started",
                    mode = _mode,
                    useVirtualRouting,
                    summary = EffectivePathSummary
                });

                float[] mixBuf = new float[2048];
                float[] auxBuf = new float[2048];
                long lastTelemetryAt = Environment.TickCount64;
                float peakDownRms = 0f;
                float peakUpRms = 0f;

                while (!_cts.IsCancellationRequested)
                {
                    bool wantMonitor = _mode == "phone" && _state.MonitorEnabled;

                    // Hot-open or hot-close physical Monitor speaker mid-call
                    if (wantMonitor && monitorRender == null)
                    {
                        try
                        {
                            string monId = ResolveSafeMonitorDeviceId();
                            if (!string.IsNullOrWhiteSpace(monId))
                            {
                                monitorRender = WasapiRenderStream.OpenEndpoint(monId);
                                _monitorCallerRing.Clear();
                                _monitorAiRing.Clear();
                            }
                        }
                        catch (Exception ex)
                        {
                            _state.MonitorEnabled = false;
                            string hint = ex.Message.Contains("0x8889000A", StringComparison.OrdinalIgnoreCase)
                                ? " (设备正被 Voicemeeter 等软件以 WDM 独占占用；请将 Voicemeeter A1 改为 MME 或用 Voicemeeter 面板点亮 A1 旁听)"
                                : "";
                            EmitJson(new { @event = "route_warning", stage = "monitor_open", detail = ex.Message + hint });
                        }
                    }
                    else if (!wantMonitor && monitorRender != null)
                    {
                        monitorRender.Dispose();
                        monitorRender = null;
                        _monitorCallerRing.Clear();
                        _monitorAiRing.Clear();
                    }

                    // A. Capture Downlink (BTAGService, Direct AI Mic tap, or Sim Physical Mic)
                    if (downlinkCap != null)
                    {
                        if (aiMicRender != null)
                        {
                            var monCopy = (monitorRender != null && _state.MonitorIncludeCaller) ? _monitorCallerRing : null;
                            downlinkCap.ReadInto(_downlinkRing, out float dRms, monCopy);
                            if (dRms > peakDownRms) peakDownRms = dRms;
                        }
                        else
                        {
                            var targetRing = (monitorRender != null && _state.MonitorIncludeCaller) ? _monitorCallerRing : _downlinkRing;
                            downlinkCap.ReadInto(targetRing, out float dRms);
                            if (targetRing == _downlinkRing) _downlinkRing.Clear();
                            if (dRms > peakDownRms) peakDownRms = dRms;
                        }
                    }

                    // B. Render Downlink -> AI Mic
                    if (aiMicRender != null)
                    {
                        int avail = aiMicRender.GetAvailableFrames();
                        int n = Math.Min(avail, WriteChunkCap);
                        if (n > 0)
                        {
                            if (mixBuf.Length < n) mixBuf = new float[n];
                            var span = mixBuf.AsSpan(0, n);
                            _downlinkRing.Read(span);

                            // Software speaker echo gate in simulation mode while greeting plays
                            if (_mode == "simulation" && _speakerEchoGuard && _state.Greeting.IsPlaying)
                            {
                                span.Clear();
                            }

                            aiMicRender.WriteMono(span);
                        }
                    }

                    // C. Capture Uplink AI (agy.exe Process Loopback)
                    if (agyCap != null)
                    {
                        agyCap.ReadInto(_uplinkAiRing, out _);
                    }

                    // D. Mix Uplink (AI + Greeting) -> Phone Mic (or Sim Physical Speaker)
                    if (uplinkRender != null)
                    {
                        int avail = uplinkRender.GetAvailableFrames();
                        int n = Math.Min(avail, WriteChunkCap);
                        if (n > 0)
                        {
                            if (mixBuf.Length < n) mixBuf = new float[n];
                            var span = mixBuf.AsSpan(0, n);

                            if (agyCap != null)
                            {
                                _uplinkAiRing.Read(span);
                            }
                            else
                            {
                                span.Clear();
                            }

                            _state.Greeting.MixInto(span, out bool greetFinished, out long greetElapsed);
                            if (greetFinished)
                            {
                                EmitJson(new { @event = "greeting_finished", elapsedMs = greetElapsed });
                            }

                            double sumSq = 0;
                            for (int i = 0; i < n; i++)
                            {
                                float s = SoftClip(span[i]);
                                span[i] = s;
                                sumSq += s * s;
                            }
                            float uRms = (float)Math.Sqrt(sumSq / n);
                            if (uRms > peakUpRms) peakUpRms = uRms;

                            uplinkRender.WriteMono(span);

                            if (monitorRender != null && _state.MonitorIncludeAi)
                            {
                                _monitorAiRing.Write(span);
                            }
                        }
                    }

                    // E. Render Monitor (Optional Live Eavesdrop on Physical Speaker — clock-drift safe)
                    if (monitorRender != null)
                    {
                        int avail = monitorRender.GetAvailableFrames();
                        bool useCaller = _state.MonitorIncludeCaller && _monitorCallerRing.IsPrimedAndNonEmpty;
                        bool useAi = _state.MonitorIncludeAi && _monitorAiRing.IsPrimedAndNonEmpty;

                        int readyFrames = int.MaxValue;
                        if (useCaller) readyFrames = Math.Min(readyFrames, _monitorCallerRing.Count);
                        if (useAi) readyFrames = Math.Min(readyFrames, _monitorAiRing.Count);

                        int n = 0;
                        if (useCaller || useAi)
                        {
                            n = Math.Min(avail, Math.Min(WriteChunkCap, readyFrames));
                        }
                        else if (avail > monitorRender.BufferFrames - PrebufferSamples)
                        {
                            // Keep a minimum 20ms silent cushion when idle so speaker never underruns
                            n = Math.Min(avail - (monitorRender.BufferFrames - PrebufferSamples), FrameChunkSamples);
                        }

                        if (n > 0)
                        {
                            if (mixBuf.Length < n) mixBuf = new float[n];
                            if (auxBuf.Length < n) auxBuf = new float[n];
                            var outSpan = mixBuf.AsSpan(0, n);
                            var tmpSpan = auxBuf.AsSpan(0, n);
                            outSpan.Clear();

                            if (useCaller)
                            {
                                _monitorCallerRing.Read(tmpSpan);
                                for (int i = 0; i < n; i++) outSpan[i] += tmpSpan[i];
                            }
                            if (useAi)
                            {
                                _monitorAiRing.Read(tmpSpan);
                                for (int i = 0; i < n; i++) outSpan[i] += tmpSpan[i];
                            }

                            float vol = Math.Clamp(_state.MonitorVolume, 0f, 1.5f);
                            for (int i = 0; i < n; i++)
                            {
                                outSpan[i] = SoftClip(outSpan[i] * vol);
                            }
                            monitorRender.WriteMono(outSpan);
                        }
                    }

                    // F. Emit VU meter telemetry every ~100ms
                    long now = Environment.TickCount64;
                    if (now - lastTelemetryAt >= 100)
                    {
                        lastTelemetryAt = now;
                        EmitJson(new
                        {
                            @event = "levels",
                            downlinkRms = Math.Round(peakDownRms, 4),
                            uplinkRms = Math.Round(peakUpRms, 4),
                            greetingPlaying = _state.Greeting.IsPlaying,
                            monitorEnabled = monitorRender != null,
                        });
                        peakDownRms = 0f;
                        peakUpRms = 0f;
                    }

                    Thread.Sleep(2);
                }
            }
            catch (Exception ex)
            {
                EmitJson(new { @event = "route_error", mode = _mode, error = ex.Message });
            }
            finally
            {
                _state.Greeting.StopPlayback(immediate: true);
                monitorRender?.Dispose();
                uplinkRender?.Dispose();
                agyCap?.Dispose();
                aiMicRender?.Dispose();
                downlinkCap?.Dispose();
                WasapiInterop.timeEndPeriod(1);
                EmitJson(new { @event = "route_stopped", mode = _mode });
            }
        }

        private string ResolveSafeMonitorDeviceId()
        {
            string candidate = !string.IsNullOrWhiteSpace(_state.MonitorRenderId)
                ? _state.MonitorRenderId
                : (_state.SavedDefaults?.RenderId ?? "");

            // Prevent feedback/blackhole if candidate points to one of our virtual sinks
            if (string.Equals(candidate, _state.SilentSinkId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(candidate, _state.AiMicRenderId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(candidate, _state.PhoneMicRenderId, StringComparison.OrdinalIgnoreCase))
            {
                var renders = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eRender);
                var phys = renders.FirstOrDefault(r => !r.IsVirtual && !r.IsBluetooth)
                        ?? renders.FirstOrDefault(r => !r.IsVirtual);
                return phys?.Id ?? "";
            }
            return candidate;
        }

        private static float SoftClip(float x)
        {
            if (x > 0.95f) return 0.95f + 0.05f * MathF.Tanh((x - 0.95f) * 4f);
            if (x < -0.95f) return -0.95f + 0.05f * MathF.Tanh((x + 0.95f) * 4f);
            return x;
        }

        public void Dispose()
        {
            _cts.Cancel();
            try
            {
                _thread.Join(1500);
            }
            catch
            {
                // ignore
            }
            _cts.Dispose();
        }
    }

    public static int RunDaemon(string[] args)
    {
        string restoreFile = "";
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--restore-file" && i + 1 < args.Length)
            {
                restoreFile = args[++i];
            }
        }

        Console.OutputEncoding = new UTF8Encoding(false);
        Console.InputEncoding = new UTF8Encoding(false);

        var state = new EngineState { RestoreFilePath = restoreFile };

        // Crash recovery: if a previous run died while defaults were taken over, restore physical endpoints now!
        var orphaned = AudioPolicyInterop.TryLoadRestoreFile(restoreFile);
        if (orphaned != null)
        {
            TryRestoreSavedDefaults(orphaned, restoreFile, emitEvent: true, reason: "crash_recovery");
        }

        EmitJson(new
        {
            @event = "ready",
            pid = Environment.ProcessId,
            btagPid = AudioPolicyInterop.GetServiceProcessId("BTAGService"),
            recoveredOrphanDefaults = orphaned != null,
        });

        try
        {
            while (Console.In.ReadLine() is string line)
            {
                string trimmed = line.Trim().TrimStart('\uFEFF');
                if (string.IsNullOrEmpty(trimmed)) continue;

                string reqId = "";
                try
                {
                    using var doc = JsonDocument.Parse(trimmed);
                    var root = doc.RootElement;
                    if (root.TryGetProperty("id", out var idEl))
                    {
                        reqId = idEl.ValueKind == JsonValueKind.String ? (idEl.GetString() ?? "") : idEl.GetRawText();
                    }
                    string cmd = root.TryGetProperty("cmd", out var cmdEl) ? (cmdEl.GetString() ?? "") : "";
                    if (cmd.Equals("shutdown", StringComparison.OrdinalIgnoreCase) || cmd.Equals("exit", StringComparison.OrdinalIgnoreCase))
                    {
                        RespondOk(reqId, new { shuttingDown = true });
                        break;
                    }

                    HandleCommand(state, reqId, cmd, root);
                }
                catch (Exception ex)
                {
                    RespondError(reqId, ex.Message);
                }
            }
        }
        finally
        {
            // Guaranteed cleanup on normal exit OR parent Node crash (stdin EOF)
            state.ActiveRoute?.Dispose();
            state.ActiveRoute = null;

            if (state.DefaultsTakenOver && state.SavedDefaults != null)
            {
                TryRestoreSavedDefaults(state.SavedDefaults, state.RestoreFilePath, emitEvent: false, reason: "daemon_exit");
                state.DefaultsTakenOver = false;
                state.SavedDefaults = null;
            }
        }

        return 0;
    }

    private static void HandleCommand(EngineState state, string reqId, string cmd, JsonElement root)
    {
        switch (cmd.ToLowerInvariant())
        {
            case "list_devices":
            {
                var renders = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eRender);
                var captures = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eCapture);
                uint btagPid = AudioPolicyInterop.GetServiceProcessId("BTAGService");
                RespondOk(reqId, new
                {
                    render = renders,
                    capture = captures,
                    btagPid,
                    defaultsTakenOver = state.DefaultsTakenOver,
                    savedDefaults = state.SavedDefaults,
                });
                break;
            }

            case "set_endpoints":
            {
                state.SilentSinkId = GetStr(root, "silentSinkId", state.SilentSinkId);
                state.AiMicRenderId = GetStr(root, "aiMicRenderId", state.AiMicRenderId);
                state.AiMicCaptureId = GetStr(root, "aiMicCaptureId", state.AiMicCaptureId);
                state.PhoneMicRenderId = GetStr(root, "phoneMicRenderId", state.PhoneMicRenderId);
                state.PhoneMicCaptureId = GetStr(root, "phoneMicCaptureId", state.PhoneMicCaptureId);
                state.MonitorRenderId = GetStr(root, "monitorRenderId", state.MonitorRenderId);
                state.SimCaptureId = GetStr(root, "simCaptureId", state.SimCaptureId);
                RespondOk(reqId, new { updated = true });
                break;
            }

            case "load_greeting":
            {
                string wavPath = GetStr(root, "path", "");
                var (ok, dur, err) = state.Greeting.LoadFromWav(wavPath);
                if (!ok)
                {
                    RespondOk(reqId, new { loaded = false, durationSec = 0.0, detail = err });
                }
                else
                {
                    RespondOk(reqId, new { loaded = true, durationSec = dur, path = wavPath });
                }
                break;
            }

            case "bind_process":
            {
                uint pid = GetUInt(root, "pid", 0);
                string renderId = GetStr(root, "renderId", state.SilentSinkId);
                string captureId = GetStr(root, "captureId", state.AiMicCaptureId);

                var (rOk, rDetail) = AudioPolicyInterop.SetProcessDefaultEndpoint(
                    pid,
                    WasapiInterop.EDataFlow.eRender,
                    renderId);
                var (cOk, cDetail) = AudioPolicyInterop.SetProcessDefaultEndpoint(
                    pid,
                    WasapiInterop.EDataFlow.eCapture,
                    captureId);

                RespondOk(reqId, new
                {
                    pid,
                    renderOk = rOk,
                    renderDetail = rDetail,
                    captureOk = cOk,
                    captureDetail = cDetail,
                });
                break;
            }

            case "get_process_binding":
            {
                uint pid = GetUInt(root, "pid", 0);
                string renderId = AudioPolicyInterop.GetProcessDefaultEndpoint(pid, WasapiInterop.EDataFlow.eRender);
                string captureId = AudioPolicyInterop.GetProcessDefaultEndpoint(pid, WasapiInterop.EDataFlow.eCapture);
                RespondOk(reqId, new { pid, renderId, captureId });
                break;
            }

            case "takeover_defaults":
            {
                string renderId = GetStr(root, "renderId", state.SilentSinkId);
                string captureId = GetStr(root, "captureId", state.PhoneMicCaptureId);

                if (string.IsNullOrWhiteSpace(renderId) || string.IsNullOrWhiteSpace(captureId))
                {
                    RespondError(reqId, "takeover_defaults requires both renderId and captureId.");
                    return;
                }

                if (!state.DefaultsTakenOver)
                {
                    var current = AudioPolicyInterop.CaptureCurrentDefaults();
                    // Only snapshot if not already pointing at our own virtual target
                    if (!string.Equals(current.RenderId, renderId, StringComparison.OrdinalIgnoreCase)
                        || !string.Equals(current.CaptureId, captureId, StringComparison.OrdinalIgnoreCase))
                    {
                        state.SavedDefaults = current;
                        AudioPolicyInterop.SaveRestoreFile(state.RestoreFilePath, current);
                    }
                }

                AudioPolicyInterop.SetSystemDefaultEndpoint(renderId);
                AudioPolicyInterop.SetSystemDefaultEndpoint(captureId);
                state.DefaultsTakenOver = true;

                EmitJson(new
                {
                    @event = "defaults_changed",
                    takenOver = true,
                    savedRenderId = state.SavedDefaults?.RenderId ?? "",
                    savedRenderName = state.SavedDefaults?.RenderName ?? "",
                    savedCaptureId = state.SavedDefaults?.CaptureId ?? "",
                    savedCaptureName = state.SavedDefaults?.CaptureName ?? "",
                });

                RespondOk(reqId, new
                {
                    takenOver = true,
                    savedDefaults = state.SavedDefaults,
                });
                break;
            }

            case "restore_defaults":
            {
                var toRestore = state.SavedDefaults ?? AudioPolicyInterop.TryLoadRestoreFile(state.RestoreFilePath);
                bool restored = false;
                if (toRestore != null)
                {
                    restored = TryRestoreSavedDefaults(toRestore, state.RestoreFilePath, emitEvent: true, reason: "requested");
                }
                else
                {
                    // Fallback: if user explicitly clicks "restore defaults" while stuck on a virtual device, pick first physical device
                    var renders = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eRender);
                    var captures = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eCapture);
                    var defRender = renders.FirstOrDefault(d => d.IsDefault);
                    var defCapture = captures.FirstOrDefault(d => d.IsDefault);
                    if (defRender != null && defRender.IsVirtual)
                    {
                        var physR = renders.FirstOrDefault(d => !d.IsVirtual && !d.IsBluetooth) ?? renders.FirstOrDefault(d => !d.IsVirtual);
                        if (physR != null)
                        {
                            AudioPolicyInterop.SetSystemDefaultEndpoint(physR.Id);
                            restored = true;
                        }
                    }
                    if (defCapture != null && defCapture.IsVirtual)
                    {
                        var physC = captures.FirstOrDefault(d => !d.IsVirtual && !d.IsBluetooth) ?? captures.FirstOrDefault(d => !d.IsVirtual);
                        if (physC != null)
                        {
                            AudioPolicyInterop.SetSystemDefaultEndpoint(physC.Id);
                            restored = true;
                        }
                    }
                    EmitJson(new
                    {
                        @event = "defaults_changed",
                        takenOver = false,
                        restored,
                        reason = "fallback_physical",
                    });
                }
                state.DefaultsTakenOver = false;
                state.SavedDefaults = null;
                RespondOk(reqId, new { takenOver = false, restored });
                break;
            }

            case "start_route":
            {
                state.ActiveRoute?.Dispose();
                state.ActiveRoute = null;

                string mode = GetStr(root, "mode", "simulation");
                uint agyPid = GetUInt(root, "agyPid", 0);
                uint btagPid = GetUInt(root, "btagPid", 0);
                if (btagPid == 0 && mode == "phone")
                {
                    btagPid = AudioPolicyInterop.GetServiceProcessId("BTAGService");
                }

                if (root.TryGetProperty("monitorEnabled", out var meEl) && (meEl.ValueKind == JsonValueKind.True || meEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorEnabled = meEl.GetBoolean();
                }
                if (root.TryGetProperty("monitorVolume", out var mvEl) && mvEl.TryGetSingle(out float mv))
                {
                    state.MonitorVolume = Math.Clamp(mv, 0f, 1.5f);
                }
                if (root.TryGetProperty("monitorIncludeCaller", out var micEl) && (micEl.ValueKind == JsonValueKind.True || micEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorIncludeCaller = micEl.GetBoolean();
                }
                if (root.TryGetProperty("monitorIncludeAi", out var miaEl) && (miaEl.ValueKind == JsonValueKind.True || miaEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorIncludeAi = miaEl.GetBoolean();
                }

                bool speakerEchoGuard = GetBool(root, "speakerEchoGuard", true);
                string downlinkSourceMode = GetStr(root, "downlinkSourceMode", "process_loopback");

                // Update endpoints if supplied inline
                state.SilentSinkId = GetStr(root, "silentSinkId", state.SilentSinkId);
                state.AiMicRenderId = GetStr(root, "aiMicRenderId", state.AiMicRenderId);
                state.AiMicCaptureId = GetStr(root, "aiMicCaptureId", state.AiMicCaptureId);
                state.PhoneMicRenderId = GetStr(root, "phoneMicRenderId", state.PhoneMicRenderId);
                state.PhoneMicCaptureId = GetStr(root, "phoneMicCaptureId", state.PhoneMicCaptureId);
                state.MonitorRenderId = GetStr(root, "monitorRenderId", state.MonitorRenderId);
                state.SimCaptureId = GetStr(root, "simCaptureId", state.SimCaptureId);

                state.ActiveRoute = new ActiveRouteRunner(
                    state,
                    mode,
                    agyPid,
                    btagPid,
                    speakerEchoGuard,
                    downlinkSourceMode);

                RespondOk(reqId, new
                {
                    started = true,
                    mode,
                    agyPid,
                    btagPid,
                });
                break;
            }

            case "stop_route":
            {
                state.Greeting.StopPlayback(immediate: true);
                state.ActiveRoute?.Dispose();
                state.ActiveRoute = null;
                RespondOk(reqId, new { stopped = true });
                break;
            }

            case "play_greeting":
            {
                long t0 = Environment.TickCount64;
                if (root.TryGetProperty("path", out var pEl) && pEl.ValueKind == JsonValueKind.String)
                {
                    string p = pEl.GetString() ?? "";
                    if (!string.IsNullOrWhiteSpace(p) && !string.Equals(p, state.Greeting.SourcePath, StringComparison.OrdinalIgnoreCase))
                    {
                        state.Greeting.LoadFromWav(p);
                    }
                }
                bool started = state.Greeting.StartPlayback();
                if (started)
                {
                    long latency = Math.Max(0, Environment.TickCount64 - t0);
                    EmitJson(new { @event = "greeting_started", latencyMs = latency, durationSec = state.Greeting.DurationSec });
                }
                RespondOk(reqId, new { playing = started, durationSec = state.Greeting.DurationSec });
                break;
            }

            case "stop_greeting":
            {
                bool immediate = GetBool(root, "immediate", false);
                state.Greeting.StopPlayback(immediate);
                RespondOk(reqId, new { stopping = true, immediate });
                break;
            }

            case "set_monitor":
            {
                if (root.TryGetProperty("enabled", out var enEl) && (enEl.ValueKind == JsonValueKind.True || enEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorEnabled = enEl.GetBoolean();
                }
                if (root.TryGetProperty("volume", out var volEl) && volEl.TryGetSingle(out float vol))
                {
                    state.MonitorVolume = Math.Clamp(vol, 0f, 1.5f);
                }
                if (root.TryGetProperty("includeCaller", out var icEl) && (icEl.ValueKind == JsonValueKind.True || icEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorIncludeCaller = icEl.GetBoolean();
                }
                if (root.TryGetProperty("includeAi", out var iaEl) && (iaEl.ValueKind == JsonValueKind.True || iaEl.ValueKind == JsonValueKind.False))
                {
                    state.MonitorIncludeAi = iaEl.GetBoolean();
                }
                RespondOk(reqId, new
                {
                    enabled = state.MonitorEnabled,
                    volume = Math.Round(state.MonitorVolume, 2),
                    includeCaller = state.MonitorIncludeCaller,
                    includeAi = state.MonitorIncludeAi,
                });
                break;
            }

            case "self_test":
            {
                string renderId = GetStr(root, "renderId", state.PhoneMicRenderId);
                string captureId = GetStr(root, "captureId", state.PhoneMicCaptureId);
                var result = RunLoopbackSelfTest(renderId, captureId);
                RespondOk(reqId, result);
                break;
            }

            default:
                RespondError(reqId, $"Unknown audio-engine command: {cmd}");
                break;
        }
    }

    private static object RunLoopbackSelfTest(string renderId, string captureId)
    {
        if (string.IsNullOrWhiteSpace(renderId) || string.IsNullOrWhiteSpace(captureId))
        {
            return new
            {
                passed = false,
                detail = "请先选择需要验证的虚拟通道（播放端 Render 与 录制端 Capture）。"
            };
        }

        WasapiInterop.timeBeginPeriod(1);
        try
        {
            using var cap = WasapiCaptureStream.OpenEndpoint(captureId, loopback: false);
            using var ren = WasapiRenderStream.OpenEndpoint(renderId, bufferDurationHns: 500_000);

            var capRing = new FloatRingBuffer(48000, 48000);
            float[] silence = new float[FrameChunkSamples];

            // 1. Warm up & measure noise floor (~80ms)
            double noiseSumSq = 0;
            int noiseCount = 0;
            for (int tick = 0; tick < 8; tick++)
            {
                int avail = ren.GetAvailableFrames();
                if (avail >= FrameChunkSamples) ren.WriteMono(silence);
                int got = cap.ReadInto(capRing, out float rms);
                if (got > 0)
                {
                    noiseSumSq += rms * rms * got;
                    noiseCount += got;
                }
                Thread.Sleep(10);
            }
            float noiseRms = noiseCount > 0 ? (float)Math.Sqrt(noiseSumSq / noiseCount) : 0f;
            capRing.Clear();

            // 2. Inject 440Hz sine tone (0.25 amplitude) for 200ms and capture for 360ms
            int toneSamplesTotal = (EngineSampleRate * 200) / 1000;
            int toneSent = 0;
            float[] toneBuf = new float[FrameChunkSamples];
            var recorded = new List<float>(EngineSampleRate);
            float[] readTmp = new float[2048];
            long injectStartMs = Environment.TickCount64;

            for (int tick = 0; tick < 36; tick++)
            {
                int avail = ren.GetAvailableFrames();
                int toWrite = Math.Min(avail, FrameChunkSamples);
                if (toWrite > 0)
                {
                    var span = toneBuf.AsSpan(0, toWrite);
                    if (toneSent < toneSamplesTotal)
                    {
                        for (int i = 0; i < toWrite; i++)
                        {
                            int idx = toneSent + i;
                            span[i] = idx < toneSamplesTotal
                                ? 0.25f * MathF.Sin(2f * MathF.PI * 440f * idx / EngineSampleRate)
                                : 0f;
                        }
                        toneSent += toWrite;
                    }
                    else
                    {
                        span.Clear();
                    }
                    ren.WriteMono(span);
                }

                int got = cap.ReadInto(capRing, out _);
                while (got > 0)
                {
                    int n = capRing.Read(readTmp);
                    if (n <= 0) break;
                    for (int i = 0; i < n; i++) recorded.Add(readTmp[i]);
                    got -= n;
                }
                Thread.Sleep(10);
            }

            float peak = 0f;
            double sigSumSq = 0;
            int firstDetectSample = -1;
            float detectThresh = Math.Max(0.03f, noiseRms * 4f);
            for (int i = 0; i < recorded.Count; i++)
            {
                float a = MathF.Abs(recorded[i]);
                if (a > peak) peak = a;
                sigSumSq += recorded[i] * recorded[i];
                if (firstDetectSample < 0 && a >= detectThresh)
                {
                    firstDetectSample = i;
                }
            }
            float signalRms = recorded.Count > 0 ? (float)Math.Sqrt(sigSumSq / recorded.Count) : 0f;
            double latencyMs = firstDetectSample >= 0
                ? Math.Round((firstDetectSample * 1000.0) / EngineSampleRate, 1)
                : -1;
            bool passed = peak >= 0.05f && signalRms >= 0.02f;

            string detail = passed
                ? $"环路测试通过！峰值={peak:F3}，RMS={signalRms:F3}，端到端延迟约 {latencyMs:F1}ms（{ren.DeviceName} → Capture）"
                : $"未在录制端收到回环信号（峰值={peak:F4}）。若当前仍使用 Voicemeeter 虚拟端点，请确认驱动已激活；切换至自研无头驱动后即可零 GUI 稳定回环。";

            return new
            {
                passed,
                noiseRms = Math.Round(noiseRms, 4),
                signalRms = Math.Round(signalRms, 4),
                peak = Math.Round(peak, 4),
                latencyMs,
                capturedFrames = recorded.Count,
                elapsedMs = Environment.TickCount64 - injectStartMs,
                renderName = ren.DeviceName,
                detail,
            };
        }
        catch (Exception ex)
        {
            return new
            {
                passed = false,
                detail = $"环路自检异常: {ex.Message}",
            };
        }
        finally
        {
            WasapiInterop.timeEndPeriod(1);
        }
    }

    private static bool TryRestoreSavedDefaults(SavedDefaultEndpoints saved, string restoreFilePath, bool emitEvent, string reason)
    {
        bool okAny = false;
        try
        {
            if (!string.IsNullOrWhiteSpace(saved.RenderId))
            {
                AudioPolicyInterop.SetSystemDefaultEndpoint(saved.RenderId);
                okAny = true;
            }
        }
        catch
        {
            // ignore if unplugged
        }

        try
        {
            if (!string.IsNullOrWhiteSpace(saved.CaptureId))
            {
                AudioPolicyInterop.SetSystemDefaultEndpoint(saved.CaptureId);
                okAny = true;
            }
        }
        catch
        {
            // ignore if unplugged
        }

        AudioPolicyInterop.DeleteRestoreFile(restoreFilePath);
        if (emitEvent)
        {
            EmitJson(new
            {
                @event = "defaults_changed",
                takenOver = false,
                restored = okAny,
                savedRenderName = saved.RenderName,
                savedCaptureName = saved.CaptureName,
                reason,
            });
        }
        return okAny;
    }

    public static float[] DecodeWavTo48kMonoFloat(string path)
    {
        byte[] all = File.ReadAllBytes(path);
        if (all.Length < 44) throw new InvalidDataException("WAV file too short.");

        int pos = 12;
        ushort formatTag = 1;
        ushort channels = 1;
        uint sampleRate = 24000;
        ushort bitsPerSample = 16;
        ushort blockAlign = 2;
        int dataOffset = -1;
        int dataLen = 0;

        while (pos + 8 <= all.Length)
        {
            string chunkId = Encoding.ASCII.GetString(all, pos, 4);
            int chunkSize = BinaryPrimitives.ReadInt32LittleEndian(all.AsSpan(pos + 4, 4));
            pos += 8;
            if (pos + chunkSize > all.Length) chunkSize = all.Length - pos;

            if (chunkId == "fmt " && chunkSize >= 16)
            {
                formatTag = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos, 2));
                channels = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 2, 2));
                sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(all.AsSpan(pos + 4, 4));
                blockAlign = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 12, 2));
                bitsPerSample = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 14, 2));
            }
            else if (chunkId == "data")
            {
                dataOffset = pos;
                dataLen = chunkSize;
                break;
            }
            pos += chunkSize + (chunkSize & 1);
        }

        if (dataOffset < 0 || blockAlign == 0 || sampleRate == 0 || channels == 0)
        {
            throw new InvalidDataException("Invalid WAV fmt/data chunks.");
        }

        int srcFrames = dataLen / blockAlign;
        float[] srcMono = new float[srcFrames];
        float invCh = 1.0f / channels;

        for (int f = 0; f < srcFrames; f++)
        {
            int baseOff = dataOffset + f * blockAlign;
            float sum = 0f;
            for (int c = 0; c < channels; c++)
            {
                if (formatTag == WasapiInterop.WAVE_FORMAT_IEEE_FLOAT && bitsPerSample == 32)
                {
                    sum += BinaryPrimitives.ReadSingleLittleEndian(all.AsSpan(baseOff + c * 4, 4));
                }
                else if (bitsPerSample == 16)
                {
                    short v = BinaryPrimitives.ReadInt16LittleEndian(all.AsSpan(baseOff + c * 2, 2));
                    sum += v / 32768f;
                }
            }
            srcMono[f] = sum * invCh;
        }

        if (sampleRate == EngineSampleRate)
        {
            return srcMono;
        }

        // High-quality linear resampler to 48kHz
        double ratio = (double)sampleRate / EngineSampleRate;
        int dstFrames = Math.Max(1, (int)Math.Round(srcFrames / ratio));
        float[] dst = new float[dstFrames];
        for (int i = 0; i < dstFrames; i++)
        {
            double srcPos = i * ratio;
            int idx0 = (int)srcPos;
            double frac = srcPos - idx0;
            int idx1 = Math.Min(srcFrames - 1, idx0 + 1);
            if (idx0 >= srcFrames)
            {
                dst[i] = 0f;
            }
            else
            {
                dst[i] = (float)(srcMono[idx0] * (1.0 - frac) + srcMono[idx1] * frac);
            }
        }
        return dst;
    }

    private static void RespondOk(string id, object data)
    {
        EmitJson(new { id, ok = true, data });
    }

    private static void RespondError(string id, string error)
    {
        EmitJson(new { id, ok = false, error });
    }

    private static string GetStr(JsonElement root, string prop, string fallback)
    {
        if (root.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String)
        {
            return el.GetString() ?? fallback;
        }
        return fallback;
    }

    private static uint GetUInt(JsonElement root, string prop, uint fallback)
    {
        if (root.TryGetProperty(prop, out var el) && el.TryGetUInt32(out uint val))
        {
            return val;
        }
        return fallback;
    }

    private static bool GetBool(JsonElement root, string prop, bool fallback)
    {
        if (root.TryGetProperty(prop, out var el))
        {
            if (el.ValueKind == JsonValueKind.True) return true;
            if (el.ValueKind == JsonValueKind.False) return false;
        }
        return fallback;
    }
}

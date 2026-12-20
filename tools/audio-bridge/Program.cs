using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

internal static class Program
{
    public static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length == 0)
        {
            PrintUsage();
            return 1;
        }

        try
        {
            string cmd = args[0].ToLowerInvariant();
            return cmd switch
            {
                "list-devices" => ListDevices(args.Skip(1).ToArray()),
                "list-capture-devices" => ListCaptureDevices(args.Skip(1).ToArray()),
                "record-process" => RecordProcess(args.Skip(1).ToArray()),
                "play" => PlayWavWasapi(args.Skip(1).ToArray()),
                "keep-awake" => KeepAwake(),
                "uia-inspect" => UiaInspector.RunInspect(args.Skip(1).ToArray()),
                "phone-link-watch" => PhoneLinkWatcher.RunWatch(args.Skip(1).ToArray()),
                "audio-engine" => AudioEngineDaemon.RunDaemon(args.Skip(1).ToArray()),
                _ => UnknownCommand(cmd),
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[AudioBridge Error] {ex.Message}");
            return 2;
        }
    }

    private static int UnknownCommand(string cmd)
    {
        Console.Error.WriteLine($"Unknown command: {cmd}");
        PrintUsage();
        return 1;
    }

    private static void PrintUsage()
    {
        Console.WriteLine("Usage:");
        Console.WriteLine("  AudioBridge list-devices [--json]");
        Console.WriteLine("  AudioBridge list-capture-devices [--json]");
        Console.WriteLine("  AudioBridge record-process --pid <uint> --out <wavPath> [--max-sec <int>] [--trim]");
        Console.WriteLine("  AudioBridge play --in <wavPath> [--device <endpointIdOrName>]");
        Console.WriteLine("  AudioBridge audio-engine [--restore-file <path>]");
        Console.WriteLine("  AudioBridge keep-awake");
        Console.WriteLine("  AudioBridge uia-inspect [--watch] [--duration <sec>] [--max-depth <int>] [--out <file>]");
        Console.WriteLine("  AudioBridge phone-link-watch [--poll-ms <int>]");
    }

    // =========================================================================
    // 1. WASAPI Endpoint Enumeration (Full Untruncated FriendlyName + GUID)
    // =========================================================================
    private static int ListDevices(string[] args)
    {
        bool asJson = args.Any(a => a.Equals("--json", StringComparison.OrdinalIgnoreCase));
        var list = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eRender);
        if (asJson)
        {
            Console.WriteLine(JsonSerializer.Serialize(list, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase }));
            return 0;
        }
        Console.WriteLine($"Playback devices ({list.Count}):");
        for (int i = 0; i < list.Count; i++)
        {
            string tag = list[i].IsDefault ? " [DEFAULT]" : "";
            Console.WriteLine($"  [{i}] {list[i].Name}{tag}");
        }
        return 0;
    }

    private static int ListCaptureDevices(string[] args)
    {
        bool asJson = args.Any(a => a.Equals("--json", StringComparison.OrdinalIgnoreCase));
        var list = WasapiInterop.EnumerateActiveEndpoints(WasapiInterop.EDataFlow.eCapture);
        if (asJson)
        {
            Console.WriteLine(JsonSerializer.Serialize(list, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase }));
            return 0;
        }
        Console.WriteLine($"Capture devices ({list.Count}):");
        for (int i = 0; i < list.Count; i++)
        {
            string tag = list[i].IsDefault ? " [DEFAULT]" : "";
            Console.WriteLine($"  [{i}] {list[i].Name}{tag}");
        }
        return 0;
    }

    // =========================================================================
    // 2. Stdin-Bound Wake Lock (prevents system sleep; auto-exits if parent dies)
    // =========================================================================
    private static int KeepAwake()
    {
        const uint ES_CONTINUOUS = 0x80000000;
        const uint ES_SYSTEM_REQUIRED = 0x00000001;

        Kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        Console.WriteLine("KEEP_AWAKE_ACTIVE");
        Console.Out.Flush();
        try
        {
            while (Console.In.ReadLine() is string line)
            {
                if (line.Trim().Equals("stop", StringComparison.OrdinalIgnoreCase))
                {
                    break;
                }
            }
        }
        catch
        {
            // Stdin closed
        }
        finally
        {
            Kernel32.SetThreadExecutionState(ES_CONTINUOUS);
        }
        return 0;
    }

    // =========================================================================
    // 3. Per-Process WASAPI Loopback Recorder (Windows 10 2004+ / Windows 11)
    // =========================================================================
    private static int RecordProcess(string[] args)
    {
        uint pid = 0;
        string? outPath = null;
        int maxSec = 30;
        bool trim = false;
        int autoStopSilenceMs = 0;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--pid" when i + 1 < args.Length:
                    pid = uint.Parse(args[++i]);
                    break;
                case "--out" when i + 1 < args.Length:
                    outPath = args[++i];
                    break;
                case "--max-sec" when i + 1 < args.Length:
                    maxSec = int.Parse(args[++i]);
                    break;
                case "--auto-stop-silence-ms" when i + 1 < args.Length:
                    autoStopSilenceMs = int.Parse(args[++i]);
                    break;
                case "--speed" when i + 1 < args.Length:
                    // Speed stretching is owned non-destructively by TypeScript wavTools.ts; ignore legacy flag
                    i++;
                    break;
                case "--trim":
                    trim = true;
                    break;
            }
        }

        if (pid == 0 || string.IsNullOrWhiteSpace(outPath))
        {
            throw new ArgumentException("Both --pid and --out are required.");
        }

        const int sampleRate = 24000;
        const short channels = 1;
        const short bitsPerSample = 16;
        short blockAlign = (short)(channels * (bitsPerSample / 8));

        var format = WasapiInterop.CreatePcm16MonoFormat(sampleRate);
        var audioClient = WasapiInterop.ActivateProcessLoopbackClient(pid, includeTree: true, timeoutSec: 10);
        try
        {
            uint flags = WasapiInterop.AUDCLNT_STREAMFLAGS_LOOPBACK
                       | WasapiInterop.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | WasapiInterop.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

            int hr = audioClient.Initialize(
                WasapiInterop.AUDCLNT_SHAREMODE_SHARED,
                flags,
                2_000_000, // 200ms buffer
                0,
                ref format,
                IntPtr.Zero);
            Marshal.ThrowExceptionForHR(hr);

            hr = audioClient.GetService(WasapiInterop.IID_IAudioCaptureClient, out object captureObj);
            Marshal.ThrowExceptionForHR(hr);
            var captureClient = (WasapiInterop.IAudioCaptureClient)captureObj;
            try
            {
                using var pcmStream = new MemoryStream(sampleRate * blockAlign * maxSec);
                using var stopCts = new CancellationTokenSource(TimeSpan.FromSeconds(maxSec));

                Console.CancelKeyPress += (_, e) =>
                {
                    e.Cancel = true;
                    stopCts.Cancel();
                };
                _ = Task.Run(() =>
                {
                    try
                    {
                        while (Console.In.ReadLine() is string line)
                        {
                            if (line.Trim().Equals("stop", StringComparison.OrdinalIgnoreCase))
                            {
                                stopCts.Cancel();
                                break;
                            }
                        }
                    }
                    catch
                    {
                        // Ignore stdin closure
                    }
                });

                hr = audioClient.Start();
                Marshal.ThrowExceptionForHR(hr);
                Console.WriteLine("RECORDING_STARTED");
                Console.Out.Flush();

                bool speechStarted = false;
                bool inBurst = false;
                int burstIndex = 0;
                int activeSpeechSamples = 0;
                int burstSpeechSamples = 0;
                int trailingSilentSamples = 0;
                int minSpeechSamplesToArm = (sampleRate * 120) / 1000;
                int burstStartSamples = (sampleRate * 80) / 1000;
                int burstIdleSamples = (sampleRate * 1250) / 1000;
                int autoStopSamplesThreshold = autoStopSilenceMs > 0 ? (sampleRate * autoStopSilenceMs) / 1000 : 0;

                byte[] zeroFrameBuffer = new byte[sampleRate * blockAlign];
                while (!stopCts.IsCancellationRequested)
                {
                    hr = captureClient.GetNextPacketSize(out uint packetFrames);
                    Marshal.ThrowExceptionForHR(hr);

                    if (packetFrames == 0)
                    {
                        Thread.Sleep(15);
                        continue;
                    }

                    while (packetFrames > 0)
                    {
                        hr = captureClient.GetBuffer(
                            out IntPtr dataPtr,
                            out uint framesToRead,
                            out uint bufferFlags,
                            out _,
                            out _);
                        Marshal.ThrowExceptionForHR(hr);

                        int byteCount = (int)(framesToRead * (uint)blockAlign);
                        if ((bufferFlags & WasapiInterop.AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == IntPtr.Zero)
                        {
                            int remaining = byteCount;
                            while (remaining > 0)
                            {
                                int chunk = Math.Min(remaining, zeroFrameBuffer.Length);
                                pcmStream.Write(zeroFrameBuffer, 0, chunk);
                                remaining -= chunk;
                            }
                            burstSpeechSamples = 0;
                            if (speechStarted)
                            {
                                trailingSilentSamples += (int)framesToRead;
                                if (inBurst && trailingSilentSamples >= burstIdleSamples)
                                {
                                    inBurst = false;
                                    Console.WriteLine($"BURST_IDLE #{burstIndex}");
                                    Console.Out.Flush();
                                }
                            }
                        }
                        else
                        {
                            byte[] temp = new byte[byteCount];
                            Marshal.Copy(dataPtr, temp, 0, byteCount);
                            pcmStream.Write(temp, 0, byteCount);

                            int peak = 0;
                            for (int s = 0; s + 1 < byteCount; s += 2)
                            {
                                short val = BinaryPrimitives.ReadInt16LittleEndian(temp.AsSpan(s, 2));
                                int abs = val == short.MinValue ? short.MaxValue : Math.Abs(val);
                                if (abs > peak) peak = abs;
                            }

                            if (peak >= 350)
                            {
                                activeSpeechSamples += (int)framesToRead;
                                burstSpeechSamples += (int)framesToRead;
                                trailingSilentSamples = 0;
                                if (!speechStarted && activeSpeechSamples >= minSpeechSamplesToArm)
                                {
                                    speechStarted = true;
                                    Console.WriteLine("SPEECH_DETECTED");
                                    Console.Out.Flush();
                                }
                                if (!inBurst && burstSpeechSamples >= burstStartSamples)
                                {
                                    inBurst = true;
                                    burstIndex++;
                                    Console.WriteLine($"BURST_START #{burstIndex}");
                                    Console.Out.Flush();
                                }
                            }
                            else
                            {
                                burstSpeechSamples = 0;
                                if (speechStarted)
                                {
                                    trailingSilentSamples += (int)framesToRead;
                                    if (inBurst && trailingSilentSamples >= burstIdleSamples)
                                    {
                                        inBurst = false;
                                        Console.WriteLine($"BURST_IDLE #{burstIndex}");
                                        Console.Out.Flush();
                                    }
                                }
                            }
                        }

                        hr = captureClient.ReleaseBuffer(framesToRead);
                        Marshal.ThrowExceptionForHR(hr);

                        if (speechStarted && autoStopSamplesThreshold > 0 && trailingSilentSamples >= autoStopSamplesThreshold)
                        {
                            stopCts.Cancel();
                            break;
                        }

                        hr = captureClient.GetNextPacketSize(out packetFrames);
                        Marshal.ThrowExceptionForHR(hr);
                    }
                }

                audioClient.Stop();

                byte[] rawPcm = pcmStream.ToArray();
                if (trim)
                {
                    rawPcm = TrimSilence16BitMono(rawPcm, sampleRate, threshold: 450, leadPadMs: 40, tailPadMs: 150);
                }

                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath))!);
                WriteWavFile(outPath, rawPcm, sampleRate, channels, bitsPerSample);

                double durationSec = (double)rawPcm.Length / (sampleRate * blockAlign);
                Console.WriteLine($"RECORDING_SAVED duration={durationSec:F2}s bytes={rawPcm.Length} path={outPath}");
                return 0;
            }
            finally
            {
                Marshal.ReleaseComObject(captureClient);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(audioClient);
        }
    }

    // =========================================================================
    // 4. Standalone WASAPI WAV Player (replaces legacy WinMM waveOutOpen)
    // =========================================================================
    private static unsafe int PlayWavWasapi(string[] args)
    {
        string? inPath = null;
        string? deviceQuery = null;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--in" when i + 1 < args.Length:
                    inPath = args[++i];
                    break;
                case "--device" when i + 1 < args.Length:
                    deviceQuery = args[++i];
                    break;
            }
        }

        if (string.IsNullOrWhiteSpace(inPath) || !File.Exists(inPath))
        {
            throw new FileNotFoundException($"WAV file not found: {inPath}");
        }

        float[] samples = AudioEngineDaemon.DecodeWavTo48kMonoFloat(inPath);
        if (samples.Length == 0) return 0;

        var enumerator = WasapiInterop.CreateEnumerator();
        try
        {
            var dev = WasapiInterop.ResolveDevice(enumerator, WasapiInterop.EDataFlow.eRender, deviceQuery)
                ?? throw new InvalidOperationException($"No playback device matching '{deviceQuery}'.");
            try
            {
                Marshal.ThrowExceptionForHR(dev.Activate(WasapiInterop.IID_IAudioClient, WasapiInterop.CLSCTX_ALL, IntPtr.Zero, out object clientObj));
                var client = (WasapiInterop.IAudioClient)clientObj;
                try
                {
                    uint flags = WasapiInterop.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                               | WasapiInterop.AUDCLNT_STREAMFLAGS_NOPERSIST;
                    var fmt = WasapiInterop.CreateFloatStereoFormat(48000);
                    int hr = client.Initialize(WasapiInterop.AUDCLNT_SHAREMODE_SHARED, flags, 1_000_000, 0, ref fmt, IntPtr.Zero);
                    if (hr != 0)
                    {
                        fmt = WasapiInterop.CreateFloatMonoFormat(48000);
                        Marshal.ThrowExceptionForHR(client.Initialize(WasapiInterop.AUDCLNT_SHAREMODE_SHARED, flags, 1_000_000, 0, ref fmt, IntPtr.Zero));
                    }

                    Marshal.ThrowExceptionForHR(client.GetBufferSize(out uint bufFrames));
                    Marshal.ThrowExceptionForHR(client.GetService(WasapiInterop.IID_IAudioRenderClient, out object renderObj));
                    var render = (WasapiInterop.IAudioRenderClient)renderObj;
                    try
                    {
                        using var cts = new CancellationTokenSource();
                        Console.CancelKeyPress += (_, e) =>
                        {
                            e.Cancel = true;
                            cts.Cancel();
                        };

                        Marshal.ThrowExceptionForHR(client.Start());
                        Console.WriteLine("PLAYBACK_STARTED");
                        Console.Out.Flush();

                        int cursor = 0;
                        int ch = fmt.nChannels;
                        while (cursor < samples.Length && !cts.IsCancellationRequested)
                        {
                            Marshal.ThrowExceptionForHR(client.GetCurrentPadding(out uint pad));
                            uint avail = bufFrames > pad ? bufFrames - pad : 0;
                            if (avail == 0)
                            {
                                Thread.Sleep(10);
                                continue;
                            }
                            uint chunk = (uint)Math.Min((int)avail, samples.Length - cursor);
                            Marshal.ThrowExceptionForHR(render.GetBuffer(chunk, out IntPtr ptr));
                            float* dst = (float*)ptr;
                            if (ch == 1)
                            {
                                for (int i = 0; i < chunk; i++) dst[i] = samples[cursor + i];
                            }
                            else
                            {
                                for (int i = 0; i < chunk; i++)
                                {
                                    float s = samples[cursor + i];
                                    for (int c = 0; c < ch; c++) dst[i * ch + c] = s;
                                }
                            }
                            Marshal.ThrowExceptionForHR(render.ReleaseBuffer(chunk, 0));
                            cursor += (int)chunk;
                        }

                        // Drain remaining buffer unless cancelled
                        while (!cts.IsCancellationRequested)
                        {
                            if (client.GetCurrentPadding(out uint pad) != 0 || pad == 0) break;
                            Thread.Sleep(15);
                        }

                        client.Stop();
                        Console.WriteLine("PLAYBACK_FINISHED");
                        return 0;
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(render);
                    }
                }
                finally
                {
                    Marshal.ReleaseComObject(client);
                }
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

    private static byte[] TrimSilence16BitMono(byte[] pcm, int sampleRate, short threshold, int leadPadMs, int tailPadMs)
    {
        int totalSamples = pcm.Length / 2;
        if (totalSamples == 0) return pcm;

        int firstActive = -1;
        int lastActive = -1;
        for (int i = 0; i < totalSamples; i++)
        {
            short sample = BinaryPrimitives.ReadInt16LittleEndian(pcm.AsSpan(i * 2, 2));
            int abs = sample == short.MinValue ? short.MaxValue : Math.Abs(sample);
            if (abs >= threshold)
            {
                if (firstActive < 0) firstActive = i;
                lastActive = i;
            }
        }

        if (firstActive < 0 || lastActive < firstActive) return Array.Empty<byte>();

        int leadSamples = (sampleRate * leadPadMs) / 1000;
        int tailSamples = (sampleRate * tailPadMs) / 1000;
        int startSample = Math.Max(0, firstActive - leadSamples);
        int endSample = Math.Min(totalSamples - 1, lastActive + tailSamples);
        int sliceBytes = (endSample - startSample + 1) * 2;

        byte[] trimmed = new byte[sliceBytes];
        Buffer.BlockCopy(pcm, startSample * 2, trimmed, 0, sliceBytes);
        return trimmed;
    }

    private static void WriteWavFile(string path, byte[] pcmData, int sampleRate, short channels, short bitsPerSample)
    {
        short blockAlign = (short)(channels * (bitsPerSample / 8));
        int byteRate = sampleRate * blockAlign;

        using var fs = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read);
        using var bw = new BinaryWriter(fs);

        bw.Write("RIFF"u8);
        bw.Write(36 + pcmData.Length);
        bw.Write("WAVE"u8);
        bw.Write("fmt "u8);
        bw.Write(16);
        bw.Write((short)1);
        bw.Write(channels);
        bw.Write(sampleRate);
        bw.Write(byteRate);
        bw.Write(blockAlign);
        bw.Write(bitsPerSample);
        bw.Write("data"u8);
        bw.Write(pcmData.Length);
        bw.Write(pcmData);
    }
}

internal static class Kernel32
{
    [DllImport("kernel32.dll")]
    public static extern uint SetThreadExecutionState(uint esFlags);
}

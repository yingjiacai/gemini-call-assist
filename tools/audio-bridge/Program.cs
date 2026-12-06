using System.Buffers.Binary;
using System.Runtime.InteropServices;

internal static class Program
{
    public static int Main(string[] args)
    {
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
                "list-devices" => ListDevices(),
                "list-capture-devices" => ListCaptureDevices(),
                "record-process" => RecordProcess(args.Skip(1).ToArray()),
                "play" => PlayWav(args.Skip(1).ToArray()),
                "keep-awake" => KeepAwake(),
                "uia-inspect" => UiaInspector.RunInspect(args.Skip(1).ToArray()),
                "phone-link-watch" => PhoneLinkWatcher.RunWatch(args.Skip(1).ToArray()),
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
        Console.WriteLine("  AudioBridge list-devices");
        Console.WriteLine("  AudioBridge list-capture-devices");
        Console.WriteLine("  AudioBridge record-process --pid <uint> --out <wavPath> [--max-sec <int>] [--trim]");
        Console.WriteLine("  AudioBridge play --in <wavPath> [--device <nameSubstring>]");
        Console.WriteLine("  AudioBridge keep-awake");
        Console.WriteLine("  AudioBridge uia-inspect [--watch] [--duration <sec>] [--max-depth <int>] [--out <file>]");
        Console.WriteLine("  AudioBridge phone-link-watch [--poll-ms <int>]");
    }

    // =========================================================================
    // 1. List WinMM Output & Input Devices
    // =========================================================================
    private static int ListDevices()
    {
        uint count = WinMm.waveOutGetNumDevs();
        Console.WriteLine($"Playback devices ({count}):");
        for (uint i = 0; i < count; i++)
        {
            if (WinMm.waveOutGetDevCapsW((IntPtr)i, out var caps, (uint)Marshal.SizeOf<WinMm.WAVEOUTCAPSW>()) == 0)
            {
                Console.WriteLine($"  [{i}] {caps.szPname}");
            }
        }
        return 0;
    }

    private static int ListCaptureDevices()
    {
        uint count = WinMm.waveInGetNumDevs();
        Console.WriteLine($"Capture devices ({count}):");
        for (uint i = 0; i < count; i++)
        {
            if (WinMm.waveInGetDevCapsW((IntPtr)i, out var caps, (uint)Marshal.SizeOf<WinMm.WAVEINCAPSW>()) == 0)
            {
                Console.WriteLine($"  [{i}] {caps.szPname}");
            }
        }
        return 0;
    }

    // =========================================================================
    // 1b. Stdin-Bound Wake Lock (prevents system sleep; auto-exits if parent dies)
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
    // 2. Per-Process WASAPI Loopback Recorder (Windows 10 2004+ / Windows 11)
    // =========================================================================
    private static int RecordProcess(string[] args)
    {
        uint pid = 0;
        string? outPath = null;
        int maxSec = 30;
        bool trim = false;
        int autoStopSilenceMs = 0;
        double speed = 1.0;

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
                    speed = double.Parse(args[++i], System.Globalization.CultureInfo.InvariantCulture);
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

        var format = new Wasapi.WAVEFORMATEX
        {
            wFormatTag = Wasapi.WAVE_FORMAT_PCM,
            nChannels = (ushort)channels,
            nSamplesPerSec = (uint)sampleRate,
            nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
            nBlockAlign = (ushort)blockAlign,
            wBitsPerSample = (ushort)bitsPerSample,
            cbSize = 0
        };

        var activationParams = new Wasapi.AUDIOCLIENT_ACTIVATION_PARAMS
        {
            ActivationType = Wasapi.AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            ProcessLoopbackParams = new Wasapi.AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
            {
                TargetProcessId = pid,
                ProcessLoopbackMode = Wasapi.PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
            }
        };

        IntPtr paramsPtr = Marshal.AllocHGlobal(Marshal.SizeOf<Wasapi.AUDIOCLIENT_ACTIVATION_PARAMS>());
        try
        {
            Marshal.StructureToPtr(activationParams, paramsPtr, false);
            var propVariant = new Wasapi.PROPVARIANT
            {
                vt = Wasapi.VT_BLOB,
                blob = new Wasapi.BLOB
                {
                    cbSize = (uint)Marshal.SizeOf<Wasapi.AUDIOCLIENT_ACTIVATION_PARAMS>(),
                    pBlobData = paramsPtr
                }
            };

            var handler = new Wasapi.ActivateCompletionHandler();
            Wasapi.ActivateAudioInterfaceAsync(
                Wasapi.VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                typeof(Wasapi.IAudioClient).GUID,
                ref propVariant,
                handler,
                out _);

            var audioClient = handler.WaitForClient(TimeSpan.FromSeconds(10));

            uint flags = Wasapi.AUDCLNT_STREAMFLAGS_LOOPBACK
                       | Wasapi.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | Wasapi.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

            int hr = audioClient.Initialize(
                Wasapi.AUDCLNT_SHAREMODE_SHARED,
                flags,
                2_000_000, // 200ms buffer in 100-ns units
                0,
                ref format,
                IntPtr.Zero);
            Marshal.ThrowExceptionForHR(hr);

            hr = audioClient.GetService(typeof(Wasapi.IAudioCaptureClient).GUID, out object captureObj);
            Marshal.ThrowExceptionForHR(hr);
            var captureClient = (Wasapi.IAudioCaptureClient)captureObj;

            using var pcmStream = new MemoryStream(sampleRate * blockAlign * maxSec);
            using var stopCts = new CancellationTokenSource(TimeSpan.FromSeconds(maxSec));

            // Allow parent Node script to send "stop\n" on stdin or Ctrl+C to finish cleanly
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
            int minSpeechSamplesToArm = (sampleRate * 120) / 1000; // 120ms of real voice arms auto-stop
            int burstStartSamples = (sampleRate * 80) / 1000;
            int burstIdleSamples = (sampleRate * 1250) / 1000;     // 1.25s silence marks utterance idle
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
                    if ((bufferFlags & Wasapi.AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == IntPtr.Zero)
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
            if (rawPcm.Length > 0 && Math.Abs(speed - 1.0) > 0.02)
            {
                rawPcm = TimeStretchSola16BitMono(rawPcm, sampleRate, Math.Clamp(speed, 0.75, 2.0));
            }

            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath))!);
            WriteWavFile(outPath, rawPcm, sampleRate, channels, bitsPerSample);

            double durationSec = (double)rawPcm.Length / (sampleRate * blockAlign);
            Console.WriteLine($"RECORDING_SAVED duration={durationSec:F2}s bytes={rawPcm.Length} path={outPath}");
            return 0;
        }
        finally
        {
            Marshal.FreeHGlobal(paramsPtr);
        }
    }

    private static byte[] TrimSilence16BitMono(byte[] pcm, int sampleRate, short threshold, int leadPadMs, int tailPadMs)
    {
        int totalSamples = pcm.Length / 2;
        if (totalSamples == 0)
        {
            return pcm;
        }

        int firstActive = -1;
        int lastActive = -1;

        for (int i = 0; i < totalSamples; i++)
        {
            short sample = BinaryPrimitives.ReadInt16LittleEndian(pcm.AsSpan(i * 2, 2));
            int abs = sample == short.MinValue ? short.MaxValue : Math.Abs(sample);
            if (abs >= threshold)
            {
                if (firstActive < 0)
                {
                    firstActive = i;
                }
                lastActive = i;
            }
        }

        if (firstActive < 0 || lastActive < firstActive)
        {
            return Array.Empty<byte>();
        }

        int leadSamples = (sampleRate * leadPadMs) / 1000;
        int tailSamples = (sampleRate * tailPadMs) / 1000;
        int startSample = Math.Max(0, firstActive - leadSamples);
        int endSample = Math.Min(totalSamples - 1, lastActive + tailSamples);
        int sliceBytes = (endSample - startSample + 1) * 2;

        byte[] trimmed = new byte[sliceBytes];
        Buffer.BlockCopy(pcm, startSample * 2, trimmed, 0, sliceBytes);
        return trimmed;
    }

    // Pitch-preserving Synchronized Overlap-Add (WSOLA) time stretcher for 16-bit mono PCM
    private static byte[] TimeStretchSola16BitMono(byte[] pcm, int sampleRate, double speed)
    {
        int inLen = pcm.Length / 2;
        int winSize = (sampleRate * 30) / 1000; // 30ms window (720 samples @ 24kHz)
        int halfWin = winSize / 2;              // 15ms synthesis hop
        int searchMax = (sampleRate * 8) / 1000; // ±8ms pitch-period alignment search
        if (inLen < winSize * 2)
        {
            return pcm;
        }

        short[] input = new short[inLen];
        for (int i = 0; i < inLen; i++)
        {
            input[i] = BinaryPrimitives.ReadInt16LittleEndian(pcm.AsSpan(i * 2, 2));
        }

        int estOutLen = (int)(inLen / speed) + winSize * 2;
        float[] outAccum = new float[estOutLen];
        float[] weightAccum = new float[estOutLen];
        float[] hann = new float[winSize];
        for (int i = 0; i < winSize; i++)
        {
            hann[i] = 0.5f * (1.0f - MathF.Cos((2.0f * MathF.PI * i) / (winSize - 1)));
        }

        double analysisPos = 0;
        int synthPos = 0;
        double analysisStep = halfWin * speed;

        while ((int)analysisPos + winSize + searchMax < inLen && synthPos + winSize < estOutLen)
        {
            int targetPos = (int)Math.Round(analysisPos);
            int bestOffset = 0;

            if (synthPos > 0)
            {
                double bestCorr = double.NegativeInfinity;
                int overlapCheck = halfWin / 2;
                int minOff = Math.Max(-targetPos, -searchMax);
                int maxOff = Math.Min(inLen - winSize - targetPos - 1, searchMax);

                for (int off = minOff; off <= maxOff; off += 2)
                {
                    double dot = 0;
                    double norm = 1e-6;
                    int candStart = targetPos + off;
                    for (int k = 0; k < overlapCheck; k++)
                    {
                        float prev = outAccum[synthPos + k] / Math.Max(0.05f, weightAccum[synthPos + k]);
                        float cand = input[candStart + k];
                        dot += prev * cand;
                        norm += cand * cand;
                    }
                    double score = dot / Math.Sqrt(norm);
                    if (score > bestCorr)
                    {
                        bestCorr = score;
                        bestOffset = off;
                    }
                }
            }

            int chosenStart = targetPos + bestOffset;
            for (int i = 0; i < winSize; i++)
            {
                float w = hann[i];
                outAccum[synthPos + i] += input[chosenStart + i] * w;
                weightAccum[synthPos + i] += w;
            }

            synthPos += halfWin;
            analysisPos += analysisStep;
        }

        int finalSamples = Math.Min(synthPos + halfWin, estOutLen);
        byte[] outBytes = new byte[finalSamples * 2];
        for (int i = 0; i < finalSamples; i++)
        {
            float val = weightAccum[i] > 1e-4f ? outAccum[i] / weightAccum[i] : 0f;
            short clamped = (short)Math.Clamp((int)MathF.Round(val), short.MinValue, short.MaxValue);
            BinaryPrimitives.WriteInt16LittleEndian(outBytes.AsSpan(i * 2, 2), clamped);
        }
        return outBytes;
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
        bw.Write((short)1); // PCM
        bw.Write(channels);
        bw.Write(sampleRate);
        bw.Write(byteRate);
        bw.Write(blockAlign);
        bw.Write(bitsPerSample);
        bw.Write("data"u8);
        bw.Write(pcmData.Length);
        bw.Write(pcmData);
    }

    // =========================================================================
    // 3. Low-Latency WAV Player (supports default speaker or named endpoint)
    // =========================================================================
    private static int PlayWav(string[] args)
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

        ParseWavFile(inPath, out var format, out byte[] pcmBytes);
        if (pcmBytes.Length == 0)
        {
            return 0;
        }

        uint deviceId = WinMm.WAVE_MAPPER;
        if (!string.IsNullOrWhiteSpace(deviceQuery))
        {
            uint count = WinMm.waveOutGetNumDevs();
            bool matched = false;
            for (uint i = 0; i < count; i++)
            {
                if (WinMm.waveOutGetDevCapsW((IntPtr)i, out var caps, (uint)Marshal.SizeOf<WinMm.WAVEOUTCAPSW>()) == 0
                    && caps.szPname.Contains(deviceQuery, StringComparison.OrdinalIgnoreCase))
                {
                    deviceId = i;
                    matched = true;
                    break;
                }
            }
            if (!matched)
            {
                throw new InvalidOperationException($"No playback device matching '{deviceQuery}'.");
            }
        }

        using var doneEvent = new ManualResetEvent(false);
        int mmResult = WinMm.waveOutOpen(
            out IntPtr hWaveOut,
            deviceId,
            ref format,
            doneEvent.SafeWaitHandle.DangerousGetHandle(),
            IntPtr.Zero,
            WinMm.CALLBACK_EVENT);

        if (mmResult != 0)
        {
            throw new InvalidOperationException($"waveOutOpen failed with MMRESULT={mmResult}");
        }

        GCHandle pinnedPcm = GCHandle.Alloc(pcmBytes, GCHandleType.Pinned);
        var header = new WinMm.WAVEHDR
        {
            lpData = pinnedPcm.AddrOfPinnedObject(),
            dwBufferLength = (uint)pcmBytes.Length,
            dwFlags = 0,
            dwLoops = 0
        };

        IntPtr headerPtr = Marshal.AllocHGlobal(Marshal.SizeOf<WinMm.WAVEHDR>());
        try
        {
            Marshal.StructureToPtr(header, headerPtr, false);
            doneEvent.Reset();

            uint hdrSize = (uint)Marshal.SizeOf<WinMm.WAVEHDR>();
            mmResult = WinMm.waveOutPrepareHeader(hWaveOut, headerPtr, hdrSize);
            if (mmResult != 0)
            {
                throw new InvalidOperationException($"waveOutPrepareHeader failed: {mmResult}");
            }

            Console.CancelKeyPress += (_, e) =>
            {
                e.Cancel = true;
                WinMm.waveOutReset(hWaveOut);
                doneEvent.Set();
            };

            mmResult = WinMm.waveOutWrite(hWaveOut, headerPtr, hdrSize);
            if (mmResult != 0)
            {
                throw new InvalidOperationException($"waveOutWrite failed: {mmResult}");
            }

            Console.WriteLine("PLAYBACK_STARTED");
            Console.Out.Flush();

            while (true)
            {
                var currentHdr = Marshal.PtrToStructure<WinMm.WAVEHDR>(headerPtr);
                if ((currentHdr.dwFlags & WinMm.WHDR_DONE) != 0)
                {
                    break;
                }
                doneEvent.WaitOne(50);
            }

            WinMm.waveOutUnprepareHeader(hWaveOut, headerPtr, hdrSize);
            Console.WriteLine("PLAYBACK_FINISHED");
            return 0;
        }
        finally
        {
            WinMm.waveOutClose(hWaveOut);
            Marshal.FreeHGlobal(headerPtr);
            pinnedPcm.Free();
        }
    }

    private static void ParseWavFile(string path, out Wasapi.WAVEFORMATEX fmt, out byte[] pcmData)
    {
        byte[] all = File.ReadAllBytes(path);
        if (all.Length < 44)
        {
            throw new InvalidDataException("Invalid WAV file (too short).");
        }

        int pos = 12;
        fmt = default;
        pcmData = Array.Empty<byte>();
        bool gotFmt = false;

        while (pos + 8 <= all.Length)
        {
            string chunkId = System.Text.Encoding.ASCII.GetString(all, pos, 4);
            int chunkSize = BinaryPrimitives.ReadInt32LittleEndian(all.AsSpan(pos + 4, 4));
            pos += 8;
            if (pos + chunkSize > all.Length)
            {
                break;
            }

            if (chunkId == "fmt ")
            {
                fmt = new Wasapi.WAVEFORMATEX
                {
                    wFormatTag = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos, 2)),
                    nChannels = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 2, 2)),
                    nSamplesPerSec = BinaryPrimitives.ReadUInt32LittleEndian(all.AsSpan(pos + 4, 4)),
                    nAvgBytesPerSec = BinaryPrimitives.ReadUInt32LittleEndian(all.AsSpan(pos + 8, 4)),
                    nBlockAlign = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 12, 2)),
                    wBitsPerSample = BinaryPrimitives.ReadUInt16LittleEndian(all.AsSpan(pos + 14, 2)),
                    cbSize = 0
                };
                gotFmt = true;
            }
            else if (chunkId == "data")
            {
                pcmData = new byte[chunkSize];
                Buffer.BlockCopy(all, pos, pcmData, 0, chunkSize);
                break;
            }

            pos += chunkSize + (chunkSize & 1);
        }

        if (!gotFmt)
        {
            throw new InvalidDataException("Missing fmt chunk in WAV file.");
        }
    }
}

internal static class WinMm
{
    public const uint WAVE_MAPPER = 0xFFFFFFFF;
    public const uint CALLBACK_EVENT = 0x00050000;
    public const uint WHDR_DONE = 0x00000001;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct WAVEOUTCAPSW
    {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwFormats;
        public ushort wChannels;
        public ushort wReserved1;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct WAVEINCAPSW
    {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwFormats;
        public ushort wChannels;
        public ushort wReserved1;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    [DllImport("winmm.dll")]
    public static extern uint waveOutGetNumDevs();

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern int waveOutGetDevCapsW(IntPtr uDeviceID, out WAVEOUTCAPSW pwoc, uint cbwoc);

    [DllImport("winmm.dll")]
    public static extern uint waveInGetNumDevs();

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern int waveInGetDevCapsW(IntPtr uDeviceID, out WAVEINCAPSW pwic, uint cbwic);

    [DllImport("winmm.dll")]
    public static extern int waveOutOpen(
        out IntPtr phwo,
        uint uDeviceID,
        ref Wasapi.WAVEFORMATEX pwfx,
        IntPtr dwCallback,
        IntPtr dwInstance,
        uint fdwOpen);

    [DllImport("winmm.dll")]
    public static extern int waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);

    [DllImport("winmm.dll")]
    public static extern int waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);

    [DllImport("winmm.dll")]
    public static extern int waveOutWrite(IntPtr hwo, IntPtr pwh, uint cbwh);

    [DllImport("winmm.dll")]
    public static extern int waveOutReset(IntPtr hwo);

    [DllImport("winmm.dll")]
    public static extern int waveOutClose(IntPtr hwo);
}

internal static class Kernel32
{
    [DllImport("kernel32.dll")]
    public static extern uint SetThreadExecutionState(uint esFlags);
}

internal static class Wasapi
{
    public const string VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK = "VAD\\Process_Loopback";
    public const int AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
    public const int PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;

    public const ushort VT_BLOB = 65;
    public const ushort WAVE_FORMAT_PCM = 1;

    public const int AUDCLNT_SHAREMODE_SHARED = 0;
    public const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    public const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    public const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    public const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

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

    [StructLayout(LayoutKind.Explicit)]
    public struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public BLOB blob;
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")]
    public interface IAgileObject
    {
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("72a22d78-cde4-431d-b8cc-843a71199b6d")]
    public interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(
            [Out] out int activateResult,
            [Out, MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("41d949ab-9862-444a-80f6-c261334da5eb")]
    public interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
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

        [PreserveSig]
        int GetBufferSize(out uint pNumBufferFrames);

        [PreserveSig]
        int GetStreamLatency(out long phnsLatency);

        [PreserveSig]
        int GetCurrentPadding(out uint pNumPaddingFrames);

        [PreserveSig]
        int IsFormatSupported(int ShareMode, ref WAVEFORMATEX pFormat, IntPtr ppClosestMatch);

        [PreserveSig]
        int GetMixFormat(out IntPtr ppDeviceFormat);

        [PreserveSig]
        int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);

        [PreserveSig]
        int Start();

        [PreserveSig]
        int Stop();

        [PreserveSig]
        int Reset();

        [PreserveSig]
        int SetEventHandle(IntPtr eventHandle);

        [PreserveSig]
        int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    public interface IAudioCaptureClient
    {
        [PreserveSig]
        int GetBuffer(
            out IntPtr ppData,
            out uint pNumFramesToRead,
            out uint pdwFlags,
            out ulong pu64DevicePosition,
            out ulong pu64QPCPosition);

        [PreserveSig]
        int ReleaseBuffer(uint NumFramesRead);

        [PreserveSig]
        int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    public static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        ref PROPVARIANT activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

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
}

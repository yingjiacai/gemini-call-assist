import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import * as pty from 'node-pty';

const DEFAULT_GREETING_TEXT =
  '您好，机主现在正在忙，暂时不方便接电话，我是他的语音助手。请问您怎么称呼，有什么事需要我帮您转达吗？';

function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-_]/g, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendLine(term: pty.IPty, text: string): Promise<void> {
  if (text.length > 0) {
    term.write(text);
    await sleep(150);
  }
  term.write('\r');
}

function ensureAudioBridge(repoRoot: string): string {
  const exePath = path.join(repoRoot, 'runtime', 'bin', 'audio-bridge', 'AudioBridge.exe');
  if (!fs.existsSync(exePath)) {
    console.log('🔨 正在编译本地音频工具 AudioBridge.exe...');
    execFileSync(
      'dotnet',
      [
        'build',
        path.join(repoRoot, 'tools', 'audio-bridge', 'AudioBridge.csproj'),
        '-c',
        'Release',
        '-o',
        path.join(repoRoot, 'runtime', 'bin', 'audio-bridge'),
        '--nologo',
      ],
      { stdio: 'inherit' }
    );
  }
  return exePath;
}

function parseGreetingText(argv: string[], repoRoot: string): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--text' && argv[i + 1]) {
      return argv[++i];
    }
  }
  const configPath = path.join(repoRoot, 'runtime', 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        greetingText?: string;
      };
      if (cfg.greetingText && cfg.greetingText.trim().length > 0) {
        return cfg.greetingText.trim();
      }
    } catch {
      // ignore invalid config
    }
  }
  return DEFAULT_GREETING_TEXT;
}

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const greetingText = parseGreetingText(process.argv.slice(2), repoRoot);
  const audioBridgeExe = ensureAudioBridge(repoRoot);

  const workspaceDir = path.join(repoRoot, 'runtime', 'agy-workspace');
  const callLogsDir = path.join(workspaceDir, 'call_logs');
  fs.mkdirSync(callLogsDir, { recursive: true });

  const outWavPath = path.join(repoRoot, 'runtime', 'greeting.wav');
  const outMetaPath = path.join(repoRoot, 'runtime', 'greeting.meta.json');
  const bakeLogPath = path.join(callLogsDir, 'bake-greeting.agy-cli.log');

  const agyPath = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'agy',
    'bin',
    'agy.exe'
  );

  console.log('============================================================');
  console.log('🎙️ 正在使用 Gemini Live 原声合成并内录开场白 (greeting.wav)');
  console.log(`📝 台词: ${greetingText}`);
  console.log('============================================================');

  let cleanBuffer = '';
  let exited = false;

  const term = pty.spawn(
    agyPath,
    [
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--effort',
      'low',
      '--log-file',
      bakeLogPath,
      '--settings',
      JSON.stringify({ trustedWorkspaces: [workspaceDir] }),
    ],
    {
      name: 'xterm-256color',
      cols: 120,
      rows: 36,
      cwd: workspaceDir,
      env: { ...process.env, TERM: 'xterm-256color' },
    }
  );

  term.onData((chunk: string) => {
    const cleaned = stripAnsi(chunk);
    if (cleaned.trim().length > 0) {
      cleanBuffer += cleaned;
    }
  });
  term.onExit(() => {
    exited = true;
  });

  // Launch per-process WASAPI loopback recorder targeting ONLY agy.exe process tree
  // Automatically stops 1600ms after Gemini finishes speaking & trims leading/trailing silence!
  const recorder = spawn(
    audioBridgeExe,
    [
      'record-process',
      '--pid',
      String(term.pid),
      '--out',
      outWavPath,
      '--max-sec',
      '35',
      '--auto-stop-silence-ms',
      '1600',
      '--trim',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  );

  let recorderOut = '';
  let recorderErr = '';
  let announcedSpeech = false;
  recorder.stdout.on('data', (d: Buffer) => {
    const chunk = d.toString('utf8');
    recorderOut += chunk;
    if (!announcedSpeech && recorderOut.includes('SPEECH_DETECTED')) {
      announcedSpeech = true;
      console.log('🔊 检测到 Gemini 原声数字音频流，正在纯净内录...');
    }
  });
  recorder.stderr.on('data', (d: Buffer) => {
    recorderErr += d.toString('utf8');
  });

  try {
    // Wait for recorder to confirm WASAPI process loopback capture started
    const recStartWait = Date.now();
    while (!recorderOut.includes('RECORDING_STARTED') && Date.now() - recStartWait < 8000) {
      await sleep(100);
    }
    if (!recorderOut.includes('RECORDING_STARTED')) {
      throw new Error(`进程级内录启动失败: ${recorderErr || recorderOut}`);
    }
    console.log(`✅ [1/4] Windows 进程级纯净内录已挂载 (PID=${term.pid}，不混入系统其他声音)`);

    // Wait for agy TUI ready
    const tReadyWait = Date.now();
    while (
      !cleanBuffer.includes('auto ·') &&
      !cleanBuffer.includes('Auto mode:') &&
      Date.now() - tReadyWait < 15000
    ) {
      await sleep(150);
    }
    await sleep(400);
    console.log('✅ [2/4] agy 实例已就绪，启动 /voice live 并静音麦克风防环境音打断...');

    const beforeVoiceLen = cleanBuffer.length;
    await sendLine(term, '/voice live');

    const tVoiceWait = Date.now();
    while (Date.now() - tVoiceWait < 15000) {
      const delta = cleanBuffer.slice(beforeVoiceLen);
      if (/Started voice|Live\s+\d{2}:\d{2}|Talk to the agent/i.test(delta)) {
        break;
      }
      await sleep(150);
    }
    await sleep(300);
    // Mute microphone (F6) so ambient mic sound never interrupts the greeting recording
    term.write('\x1b[17~');
    await sleep(250);

    console.log('⏳ [3/4] 发送台词让 Gemini 朗读，由 PCM 音频能量检测自动收尾并裁剪静音...');
    const bakePrompt = `请用自然、亲切、温和的中文电话助理语气，直接一字不差地朗读下面引号里的开场白（只念引号内的句子，前后不要加任何额外说明）：「${greetingText}」`;
    await sendLine(term, bakePrompt);

    await new Promise<void>((resolve, reject) => {
      recorder.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`AudioBridge 退出码=${code}: ${recorderErr || recorderOut}`));
        }
      });
    });
    console.log('✅ [4/4] 朗读检测完毕，首尾静音已自动裁剪！');

    // Cleanly stop /voice and exit agy
    term.write('\x15');
    await sleep(100);
    await sendLine(term, '/voice stop');
    await sleep(500);
    await sendLine(term, '/exit');
    const exitWait = Date.now();
    while (!exited && Date.now() - exitWait < 3000) {
      await sleep(150);
    }

    const stat = fs.statSync(outWavPath);
    if (stat.size < 4096) {
      throw new Error(`生成的 WAV 文件过小 (${stat.size} bytes)，可能未捕获到有效音频`);
    }

    fs.writeFileSync(
      outMetaPath,
      JSON.stringify(
        {
          greetingText,
          bakedAt: new Date().toISOString(),
          bytes: stat.size,
        },
        null,
        2
      ),
      'utf8'
    );

    const savedLine = recorderOut
      .split(/\r?\n/)
      .find((l) => l.startsWith('RECORDING_SAVED'));
    console.log('============================================================');
    console.log(`🎉 Gemini 原声开场白录制成功！`);
    if (savedLine) {
      console.log(`📊 ${savedLine}`);
    }
    console.log(`💾 文件路径: ${outWavPath}`);
    console.log('============================================================');
  } finally {
    if (!recorder.killed) {
      try {
        recorder.kill();
      } catch {
        // ignore
      }
    }
    if (!exited) {
      try {
        term.kill();
      } catch {
        // ignore
      }
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error('❌ 录制开场白失败:', err);
    process.exit(1);
  });

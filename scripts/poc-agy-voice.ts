import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import * as pty from 'node-pty';

interface CliOptions {
  smoke: boolean;
  durationSec: number;
  caller: string;
  outDevice?: string;
}

function parseArgs(argv: string[]): CliOptions {
  let smoke = false;
  let durationSec = 90;
  let caller = '王先生 (138-0013-8000)';
  let outDevice: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--smoke') {
      smoke = true;
      if (!argv.includes('--duration')) {
        durationSec = 14;
      }
    } else if (arg === '--duration' && argv[i + 1]) {
      durationSec = Number(argv[++i]) || 30;
    } else if (arg === '--caller' && argv[i + 1]) {
      caller = argv[++i];
    } else if (arg === '--out-device' && argv[i + 1]) {
      outDevice = argv[++i];
    }
  }
  return { smoke, durationSec, caller, outDevice };
}

function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(Number(n) || 1, 4)))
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

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  const workspaceDir = path.join(repoRoot, 'runtime', 'agy-workspace');
  const callLogsDir = path.join(workspaceDir, 'call_logs');
  fs.mkdirSync(callLogsDir, { recursive: true });

  const greetingWavPath = path.join(repoRoot, 'runtime', 'greeting.wav');
  const greetingMetaPath = path.join(repoRoot, 'runtime', 'greeting.meta.json');
  const audioBridgeExe = path.join(repoRoot, 'runtime', 'bin', 'audio-bridge', 'AudioBridge.exe');

  if (!fs.existsSync(greetingWavPath) || !fs.existsSync(audioBridgeExe)) {
    throw new Error(
      `未找到预录开场白 ${greetingWavPath}，请先运行: npm run bake:greeting`
    );
  }

  let greetingText =
    '您好，机主现在正在忙，暂时不方便接听电话，我是他的语音助手。您可以直接告诉我您怎么称呼、有什么事情，我帮您记下来第一时间转达；方便的话也可以加他微信留言。请问您有什么事需要转告吗？';
  if (fs.existsSync(greetingMetaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(greetingMetaPath, 'utf8')) as {
        greetingText?: string;
      };
      if (meta.greetingText) {
        greetingText = meta.greetingText;
      }
    } catch {
      // ignore
    }
  }

  const agyPath = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'agy',
    'bin',
    'agy.exe'
  );

  const callId = `poc-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const jsonRelPath = `call_logs/${callId}.json`;
  const jsonAbsPath = path.join(workspaceDir, jsonRelPath);
  const agyCliLogPath = path.join(callLogsDir, `${callId}.agy-cli.log`);
  const cleanPtyLogPath = path.join(callLogsDir, `${callId}.pty.clean.log`);

  console.log('============================================================');
  console.log(`🚀 Phase 1 零冷场 PoC (callId: ${callId})`);
  console.log(`📞 模拟来电人: ${opts.caller}`);
  console.log(`🎵 预录开场白: ${greetingWavPath}`);
  console.log('============================================================');

  const tWarmStart = Date.now();
  let cleanBuffer = '';
  let lastCleanSnapshotLength = 0;
  let exited = false;
  let exitCode: number | null = null;
  let inCallActive = false;
  let lastLiveState = '';
  let lastYouAsr = '';
  const capturedAsrSnippets: string[] = [];

  const term = pty.spawn(
    agyPath,
    [
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--effort',
      'low',
      '--log-file',
      agyCliLogPath,
      '--settings',
      JSON.stringify({ trustedWorkspaces: [workspaceDir] }),
    ],
    {
      name: 'xterm-256color',
      cols: 140,
      rows: 36,
      cwd: workspaceDir,
      env: { ...process.env, TERM: 'xterm-256color' },
    }
  );

  term.onData((chunk: string) => {
    const cleaned = stripAnsi(chunk);
    if (cleaned.trim().length === 0) {
      return;
    }
    cleanBuffer += cleaned;
    fs.appendFileSync(cleanPtyLogPath, cleaned, 'utf8');

    if (inCallActive) {
      // Parse live state & streaming caller ASR even across partial TUI cursor redraws
      const stateMatch = cleaned.match(
        /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)(starting|speaking|listening|muted)(?=\s*·|\s+f6\b)/i
      );
      if (stateMatch) {
        const state = stateMatch[1].toLowerCase();
        if (state !== lastLiveState) {
          lastLiveState = state;
          const label =
            state === 'speaking'
              ? '🔊 [Gemini 正在说话]'
              : state === 'listening'
                ? '👂 [Gemini 正在倾听，请直接说话]'
                : state === 'muted'
                  ? '🔇 [麦克风静音中（播放预录开场白防外放回声）]'
                  : '⏳ [语音通道初始化中]';
          console.log(label);
        }
      }

      const youMatch = cleaned.match(/You:\s*([^·\r\n]+?)(?=\s*·\s*f6|\s*esc\s+hang|$)/i);
      if (youMatch) {
        const youText = youMatch[1].trim();
        if (youText && youText !== lastYouAsr) {
          lastYouAsr = youText;
          capturedAsrSnippets.push(youText);
          console.log(`   💬 [实时识别]: ${youText}`);
        }
      }
    }
  });

  term.onExit((e) => {
    exited = true;
    exitCode = e.exitCode;
  });

  async function waitForMatch(
    label: string,
    predicate: (delta: string, full: string) => boolean,
    timeoutMs: number
  ): Promise<boolean> {
    const start = Date.now();
    const checkpoint = lastCleanSnapshotLength;
    while (Date.now() - start < timeoutMs) {
      if (exited) {
        throw new Error(`agy.exe 提前退出 (exitCode=${exitCode})，阶段: ${label}`);
      }
      const delta = cleanBuffer.slice(checkpoint);
      if (predicate(delta, cleanBuffer)) {
        lastCleanSnapshotLength = cleanBuffer.length;
        return true;
      }
      await sleep(120);
    }
    lastCleanSnapshotLength = cleanBuffer.length;
    return false;
  }

  let wavPlayer: ChildProcess | null = null;

  try {
    // =========================================================================
    // 1. ARMED Warm Standby (happens BEFORE any phone call rings!)
    // =========================================================================
    console.log('⏳ [待命预热 1/2] 正在后台启动 agy.exe 实例...');
    await waitForMatch(
      'TUI 认证与模型就绪',
      (_delta, full) =>
        full.includes('auto ·') || full.includes('Auto mode:') || full.includes('Google AI'),
      15000
    );
    await sleep(350);

    console.log('⏳ [待命预热 2/2] 正在预埋待命上下文（消除来电时的模型思考开销）...');
    lastCleanSnapshotLength = cleanBuffer.length;
    const warmSeedPrompt = `【待命预热】你已进入电话代接待命状态（预计来电显示：${opts.caller}）。来电接通瞬间系统会自动向对方播放你预录好的开场白：「${greetingText}」。因此稍后开启 /voice live 后，你绝不要重复念开场白，直接安静倾听对方的回答并自然接话即可。收到请仅回复 READY。`;
    await sendLine(term, warmSeedPrompt);

    await waitForMatch(
      '预埋上下文 READY',
      (delta) => /\bREADY\b/.test(delta),
      15000
    );
    await sleep(300);
    console.log(
      `🟢 [ARMED 待命就绪] 后台预热全部完成 (耗时 ${Date.now() - tWarmStart}ms，电话响铃前已完成)`
    );

    if (!opts.smoke) {
      const rlReady = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      await new Promise<void>((resolve) => {
        rlReady.question(
          '\n📞 现在系统已处于待命状态！按 [Enter] 模拟「电话接通瞬间」（将 0 秒瞬发开场白）... ',
          () => {
            rlReady.close();
            resolve();
          }
        );
      });
    }

    // =========================================================================
    // 2. CALL ANSWERED (T = 0.0s): Instant WAV playback + Parallel /voice live!
    // =========================================================================
    const tAnswer = Date.now();
    inCallActive = true;

    // 2a. Immediately launch low-latency WAV playback (<50ms to first sound!)
    const playArgs = ['play', '--in', greetingWavPath];
    if (opts.outDevice) {
      playArgs.push('--device', opts.outDevice);
    }
    wavPlayer = spawn(audioBridgeExe, playArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

    let wavDone = false;
    wavPlayer.stdout?.on('data', (d: Buffer) => {
      const txt = d.toString('utf8');
      if (txt.includes('PLAYBACK_STARTED')) {
        console.log(
          `⚡ [T+${Date.now() - tAnswer}ms] Gemini 原声开场白已开始播放！（零冷场遮盖后台握手）`
        );
      }
      if (txt.includes('PLAYBACK_FINISHED')) {
        wavDone = true;
      }
    });
    wavPlayer.on('close', () => {
      wavDone = true;
    });

    // 2b. Simultaneously warm up /voice live in the background!
    lastCleanSnapshotLength = cleanBuffer.length;
    await sendLine(term, '/voice live');

    await waitForMatch(
      '/voice live 握手',
      (delta) =>
        /Started voice/i.test(delta) ||
        /Live\s+\d{2}:\d{2}/i.test(delta) ||
        /Talk to the agent/i.test(delta),
      12000
    );

    // If playing on physical speakers (no isolated virtual cable), temporarily mute mic (F6)
    // while greeting.wav is playing out loud so the room mic doesn't feed the speaker back into Gemini!
    let tempMutedForSpeaker = false;
    if (!opts.outDevice && !wavDone) {
      await sleep(200);
      term.write('\x1b[17~');
      tempMutedForSpeaker = true;
    }

    console.log(
      `✅ [T+${Date.now() - tAnswer}ms] 后台 /voice live 已握手就绪（完全隐藏在开场白播放期间！）`
    );

    // Wait for greeting.wav to finish playing
    while (!wavDone) {
      await sleep(80);
    }

    // Unmute immediately the split-second greeting.wav finishes on physical speakers!
    if (tempMutedForSpeaker) {
      term.write('\x1b[17~');
      console.log(
        `🎙️ [T+${Date.now() - tAnswer}ms] 开场白播完，已自动解除静音无缝切入实时倾听！请直接说话！`
      );
    } else {
      console.log(`🎙️ [T+${Date.now() - tAnswer}ms] 开场白播完，已无缝切入实时倾听！`);
    }

    // =========================================================================
    // 3. Live Full-Duplex Conversation
    // =========================================================================
    if (opts.smoke) {
      console.log(`🧪 冒烟观察中（等待 ${opts.durationSec} 秒）...`);
      await sleep(opts.durationSec * 1000);
    } else {
      console.log('\n------------------------------------------------------------');
      console.log('🗣️ 现在可以直接对着麦克风说话（支持多轮对话与中途打断）');
      console.log('⌨️ 按 [Enter] 模拟挂断并生成 JSON 归档 | 输入 m 回车切换静音 | 输入 q 回车强退');
      console.log('------------------------------------------------------------\n');

      const rlCall = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          console.log(`\n⏰ 达到单通超时 (${opts.durationSec}s)，自动挂断...`);
          rlCall.close();
          resolve();
        }, opts.durationSec * 1000);

        rlCall.on('line', (line) => {
          const cmd = line.trim().toLowerCase();
          if (cmd === 'm') {
            term.write('\x1b[17~');
            console.log('🔇 已发送 F6 切换麦克风静音');
          } else if (cmd === 'q') {
            clearTimeout(timer);
            rlCall.close();
            process.exit(1);
          } else {
            clearTimeout(timer);
            rlCall.close();
            resolve();
          }
        });
      });
    }

    // =========================================================================
    // 4. Hang up & Archive JSON (including streaming ASR fallback!)
    // =========================================================================
    inCallActive = false;
    console.log('\n⏳ 正在结束通话并生成结构化 JSON 归档...');
    term.write('\x15');
    await sleep(100);
    await sendLine(term, '/voice stop');
    await sleep(1000);

    const recentAsrNote =
      capturedAsrSnippets.length > 0
        ? `（补充参考——状态栏实时语音识别捕获到的对方片段记录：${JSON.stringify(capturedAsrSnippets.slice(-12))}，若最后一句话未及提交可参考此记录）`
        : '';

    const archivePrompt = `【归档指令】通话已挂断。请立刻将刚才整通电话（来电显示：${opts.caller}，callId：${callId}，时间：${new Date().toISOString()}，系统已向对方播报开场白：「${greetingText}」）${recentAsrNote}按照 AGENTS.md 规定的 JSON Schema 写入文件 ${jsonRelPath}，写完后仅回复 ARCHIVE_DONE: ${jsonRelPath}`;
    await sendLine(term, archivePrompt);

    const archiveStart = Date.now();
    let archivedJson: string | null = null;
    while (Date.now() - archiveStart < 45000) {
      if (fs.existsSync(jsonAbsPath)) {
        const content = fs.readFileSync(jsonAbsPath, 'utf8').trim();
        if (content.startsWith('{') && content.endsWith('}')) {
          try {
            JSON.parse(content);
            archivedJson = content;
            break;
          } catch {
            // still writing
          }
        }
      }
      await sleep(350);
    }

    term.write('\x15');
    await sleep(100);
    await sendLine(term, '/exit');
    const exitWait = Date.now();
    while (!exited && Date.now() - exitWait < 4000) {
      await sleep(150);
    }

    console.log('\n============================================================');
    if (archivedJson) {
      console.log(`🎉 归档成功！文件已生成: ${jsonAbsPath}`);
      console.log('📄 JSON 内容如下:');
      console.log(archivedJson);
    } else {
      console.warn(`⚠️ 等待 JSON 归档超时 (45s)，日志路径: ${cleanPtyLogPath}`);
    }
    console.log('============================================================');
  } finally {
    if (wavPlayer && !wavPlayer.killed) {
      try {
        wavPlayer.kill();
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
    console.error('❌ PoC 运行异常:', err);
    process.exit(1);
  });

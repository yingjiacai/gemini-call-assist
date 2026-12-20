import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import * as pty from 'node-pty';
import { stripAnsi } from './ansiParser.ts';
import {
  extractConversationIdFromLog,
  isPlannerTurnDone,
  readRealAgyContext,
  type RealAgyContext,
} from './contextInspector.ts';
import {
  analyzeWavBuffer,
  computeSuggestedLine1Range,
  readWavDurationSec,
  sliceWavFile,
  type SilenceGap,
  type VoiceTalkerLine,
} from './wavTools.ts';
import {
  FALLBACK_MODELS,
  renderPromptTemplate,
  type AppConfig,
  type ModelOption,
  type VoicePersona,
} from '../config/schema.ts';
import type { AudioEngineController } from '../audio/audioEngineController.ts';

export interface GreetingStatus {
  exists: boolean;
  bakedText: string;
  bakedPrompt: string;
  bakedVoicePersona: string;
  bakedVoiceSpeed: number;
  bakedModel: string;
  bakedAt: string;
  durationSec: number;
  rawDurationSec: number;
  isTrimmed: boolean;
  trimStartSec: number;
  trimEndSec: number;
  hasFillerDetected: boolean;
  suggestedTrimStartSec: number;
  suggestedTrimEndSec: number;
  conversationId: string;
  isStale: boolean;
  staleReason: string;
  baking: boolean;
  bakeStage: string;
}

export interface GreetingTrimInfo {
  rawDurationSec: number;
  currentDurationSec: number;
  rawBakedSpeed: number;
  outputSpeed: number;
  isTrimmed: boolean;
  trimStartSec: number;
  trimEndSec: number;
  suggestedStartSec: number;
  suggestedEndSec: number;
  hasFiller: boolean;
  fillerText: string;
  targetText: string;
  reason: string;
  peaks: number[];
  silenceGaps: SilenceGap[];
  conversationId: string;
  realContext: RealAgyContext | null;
}

export interface BakeProgressEvent {
  baking: boolean;
  stage: string;
  error?: string;
}

interface GreetingMetaDisk {
  greetingText?: string;
  bakedPrompt?: string;
  voicePersona?: string;
  voiceSpeed?: number;
  rawBakedSpeed?: number;
  model?: string;
  bakedAt?: string;
  bytes?: number;
  rawBytes?: number;
  conversationId?: string;
  isTrimmed?: boolean;
  trimStartSec?: number;
  trimEndSec?: number;
  hasFillerDetected?: boolean;
  suggestedTrimStartSec?: number;
  suggestedTrimEndSec?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendLine(term: pty.IPty, text: string): Promise<void> {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length > 0) {
    term.write(normalized);
    await sleep(150);
  }
  term.write('\r');
}

export function ensureAudioBridgeExe(repoRoot: string): string {
  const outDir = path.join(repoRoot, 'runtime', 'bin', 'audio-bridge');
  const exePath = path.join(outDir, 'AudioBridge.exe');
  const srcDir = path.join(repoRoot, 'tools', 'audio-bridge');
  const csprojPath = path.join(srcDir, 'AudioBridge.csproj');

  let needsBuild = !fs.existsSync(exePath);
  if (!needsBuild) {
    try {
      const exeMtime = fs.statSync(exePath).mtimeMs;
      let srcMtime = fs.existsSync(csprojPath) ? fs.statSync(csprojPath).mtimeMs : 0;
      if (fs.existsSync(srcDir)) {
        for (const f of fs.readdirSync(srcDir)) {
          if (f.endsWith('.cs')) {
            srcMtime = Math.max(srcMtime, fs.statSync(path.join(srcDir, f)).mtimeMs);
          }
        }
      }
      if (srcMtime > exeMtime) {
        needsBuild = true;
      }
    } catch {
      // ignore stat check errors
    }
  }

  if (needsBuild) {
    execFileSync(
      'dotnet',
      ['build', csprojPath, '-c', 'Release', '-o', outDir, '--nologo'],
      { stdio: 'ignore' }
    );
  }
  return exePath;
}

export function resolveAgyBinary(): string {
  const agyPath = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'agy',
    'bin',
    'agy.exe'
  );
  if (!fs.existsSync(agyPath)) {
    throw new Error(`未找到 agy.exe (${agyPath})`);
  }
  return agyPath;
}

export class GreetingBaker {
  private readonly repoRoot: string;
  private readonly runtimeDir: string;
  private readonly workspaceDir: string;
  private audioEngine: AudioEngineController | null = null;
  private baking = false;
  private bakeStage = '';
  private cachedModels: ModelOption[] | null = null;
  private cachedPlaybackDevices: { devices: string[]; fetchedAt: number } | null = null;

  constructor(
    repoRoot: string,
    runtimeDir: string,
    workspaceDir: string,
    audioEngine?: AudioEngineController
  ) {
    this.repoRoot = repoRoot;
    this.runtimeDir = runtimeDir;
    this.workspaceDir = workspaceDir;
    this.audioEngine = audioEngine ?? null;
  }

  public setAudioEngine(engine: AudioEngineController): void {
    this.audioEngine = engine;
  }

  public isBaking(): boolean {
    return this.baking;
  }

  public getWavPath(): string {
    return path.join(this.runtimeDir, 'greeting.wav');
  }

  public getRawWavPath(): string {
    return path.join(this.runtimeDir, 'greeting.raw.wav');
  }

  private getMetaPath(): string {
    return path.join(this.runtimeDir, 'greeting.meta.json');
  }

  private ensureRawWavFallback(): string {
    const rawPath = this.getRawWavPath();
    const wavPath = this.getWavPath();
    if (!fs.existsSync(rawPath) && fs.existsSync(wavPath)) {
      fs.copyFileSync(wavPath, rawPath);
    }
    return rawPath;
  }

  private readMeta(): GreetingMetaDisk {
    const metaPath = this.getMetaPath();
    if (!fs.existsSync(metaPath)) {
      return {};
    }
    try {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as GreetingMetaDisk;
    } catch {
      return {};
    }
  }

  private writeMeta(meta: GreetingMetaDisk): void {
    fs.writeFileSync(this.getMetaPath(), JSON.stringify(meta, null, 2), 'utf8');
  }

  private resolveBakeConversationId(meta: GreetingMetaDisk): string {
    if (meta.conversationId && /^[0-9a-f-]{36}$/i.test(meta.conversationId)) {
      return meta.conversationId;
    }
    const bakeLog = path.join(this.workspaceDir, 'call_logs', 'bake-greeting.agy-cli.log');
    return extractConversationIdFromLog(bakeLog) ?? '';
  }

  public getStatus(
    cfg: Pick<AppConfig, 'greetingText' | 'bakePromptTemplate' | 'voicePersona' | 'voiceSpeed'>
  ): GreetingStatus {
    const wavPath = this.getWavPath();
    if (!fs.existsSync(wavPath)) {
      return {
        exists: false,
        bakedText: '',
        bakedPrompt: '',
        bakedVoicePersona: '',
        bakedVoiceSpeed: 1,
        bakedModel: '',
        bakedAt: '',
        durationSec: 0,
        rawDurationSec: 0,
        isTrimmed: false,
        trimStartSec: 0,
        trimEndSec: 0,
        hasFillerDetected: false,
        suggestedTrimStartSec: 0,
        suggestedTrimEndSec: 0,
        conversationId: '',
        isStale: true,
        staleReason: '尚未生成开场白原声录音',
        baking: this.baking,
        bakeStage: this.bakeStage,
      };
    }

    const rawPath = this.ensureRawWavFallback();
    const stat = fs.statSync(wavPath);
    const rawStat = fs.existsSync(rawPath) ? fs.statSync(rawPath) : stat;
    const durationSec = readWavDurationSec(wavPath);
    const rawDurationSec = fs.existsSync(rawPath) ? readWavDurationSec(rawPath) : durationSec;

    const meta = this.readMeta();
    const bakedText = meta.greetingText ?? '';
    const bakedPrompt = meta.bakedPrompt ?? '';
    const bakedVoicePersona = meta.voicePersona ?? 'Fola';
    const bakedVoiceSpeed = typeof meta.voiceSpeed === 'number' ? meta.voiceSpeed : 1.0;
    const bakedModel = meta.model ?? '';
    const bakedAt = meta.bakedAt ?? stat.mtime.toISOString();
    const conversationId = this.resolveBakeConversationId(meta);

    let hasFillerDetected = Boolean(meta.hasFillerDetected);
    let suggestedTrimStartSec =
      typeof meta.suggestedTrimStartSec === 'number' ? meta.suggestedTrimStartSec : 0;
    let suggestedTrimEndSec =
      typeof meta.suggestedTrimEndSec === 'number' ? meta.suggestedTrimEndSec : rawDurationSec;

    // Backfill suggestion for existing recordings created before trimmer metadata existed
    if (
      typeof meta.suggestedTrimStartSec !== 'number' &&
      fs.existsSync(rawPath) &&
      rawStat.size > 4096
    ) {
      try {
        const analysis = analyzeWavBuffer(fs.readFileSync(rawPath), 80);
        const ctx = conversationId ? readRealAgyContext(conversationId) : null;
        const lines: VoiceTalkerLine[] =
          ctx?.voiceChats[ctx.voiceChats.length - 1]?.lines ?? [];
        const sug = computeSuggestedLine1Range(analysis, lines, bakedVoiceSpeed);
        hasFillerDetected = sug.hasFiller;
        suggestedTrimStartSec = sug.startSec;
        suggestedTrimEndSec = sug.endSec;
        this.writeMeta({
          ...meta,
          conversationId: conversationId || undefined,
          hasFillerDetected,
          suggestedTrimStartSec,
          suggestedTrimEndSec,
        });
      } catch {
        // ignore
      }
    }

    const isTrimmed = Boolean(meta.isTrimmed);
    const trimStartSec =
      typeof meta.trimStartSec === 'number' ? meta.trimStartSec : suggestedTrimStartSec;
    const trimEndSec =
      typeof meta.trimEndSec === 'number' ? meta.trimEndSec : suggestedTrimEndSec;

    const expectedPrompt = renderPromptTemplate(cfg.bakePromptTemplate, {
      greetingText: cfg.greetingText.trim(),
    }).trim();

    const reasons: string[] = [];
    if (bakedText.trim() !== cfg.greetingText.trim()) {
      reasons.push('开场白文字已改动');
    } else if (bakedPrompt && bakedPrompt.trim() !== expectedPrompt) {
      reasons.push('合成朗读 Prompt 已改动');
    }
    if (bakedVoicePersona !== cfg.voicePersona) {
      reasons.push(`语音模板已改为 ${cfg.voicePersona}（原录音为 ${bakedVoicePersona}）`);
    }

    return {
      exists: stat.size > 4096,
      bakedText,
      bakedPrompt,
      bakedVoicePersona,
      bakedVoiceSpeed,
      bakedModel,
      bakedAt,
      durationSec,
      rawDurationSec,
      isTrimmed,
      trimStartSec,
      trimEndSec,
      hasFillerDetected,
      suggestedTrimStartSec,
      suggestedTrimEndSec,
      conversationId,
      isStale: reasons.length > 0,
      staleReason: reasons.join('；'),
      baking: this.baking,
      bakeStage: this.bakeStage,
    };
  }

  public getTrimInfo(preferredSpeed = 1.0): GreetingTrimInfo {
    const wavPath = this.getWavPath();
    if (!fs.existsSync(wavPath)) {
      throw new Error('尚未录制开场白音频，无法打开剪切器');
    }
    const rawPath = this.ensureRawWavFallback();
    const rawBuf = fs.readFileSync(rawPath);
    const currentDurationSec = readWavDurationSec(wavPath);

    const meta = this.readMeta();
    const rawBakedSpeed =
      typeof meta.rawBakedSpeed === 'number'
        ? meta.rawBakedSpeed
        : typeof meta.voiceSpeed === 'number'
          ? meta.voiceSpeed
          : 1.0;
    const isTrimmed = Boolean(meta.isTrimmed);
    const outputSpeed = isTrimmed && typeof meta.voiceSpeed === 'number'
      ? meta.voiceSpeed
      : preferredSpeed || (typeof meta.voiceSpeed === 'number' ? meta.voiceSpeed : 1.0);

    const conversationId = this.resolveBakeConversationId(meta);
    const realContext = conversationId ? readRealAgyContext(conversationId) : null;
    const voiceLines: VoiceTalkerLine[] =
      realContext?.voiceChats[realContext.voiceChats.length - 1]?.lines ?? [];

    const analysis = analyzeWavBuffer(rawBuf, 240);
    const suggestion = computeSuggestedLine1Range(analysis, voiceLines, rawBakedSpeed);

    // When opening the trimmer, default the selected range to ONLY lines[1] unless user saved a custom range
    const trimStartSec =
      isTrimmed && typeof meta.trimStartSec === 'number'
        ? meta.trimStartSec
        : suggestion.startSec;
    const trimEndSec =
      isTrimmed && typeof meta.trimEndSec === 'number'
        ? meta.trimEndSec
        : suggestion.endSec;

    return {
      rawDurationSec: Number(analysis.durationSec.toFixed(2)),
      currentDurationSec,
      rawBakedSpeed,
      outputSpeed,
      isTrimmed,
      trimStartSec,
      trimEndSec,
      suggestedStartSec: suggestion.startSec,
      suggestedEndSec: suggestion.endSec,
      hasFiller: suggestion.hasFiller,
      fillerText: suggestion.fillerText,
      targetText: suggestion.targetText,
      reason: suggestion.reason,
      peaks: analysis.peaks,
      silenceGaps: analysis.silenceGaps,
      conversationId,
      realContext,
    };
  }

  public applyTrim(
    params: { startSec?: number; endSec?: number; outputSpeed?: number; resetToRaw?: boolean },
    cfg: Pick<AppConfig, 'greetingText' | 'bakePromptTemplate' | 'voicePersona' | 'voiceSpeed'>
  ): GreetingStatus {
    const rawPath = this.ensureRawWavFallback();
    const wavPath = this.getWavPath();
    if (!fs.existsSync(rawPath)) {
      throw new Error('未找到原始开场白录音文件');
    }

    const meta = this.readMeta();
    const rawStat = fs.statSync(rawPath);
    const rawDur = readWavDurationSec(rawPath);
    const rawBakedSpeed =
      typeof meta.rawBakedSpeed === 'number'
        ? meta.rawBakedSpeed
        : typeof meta.voiceSpeed === 'number'
          ? meta.voiceSpeed
          : 1.0;

    if (params.resetToRaw) {
      fs.copyFileSync(rawPath, wavPath);
      this.writeMeta({
        ...meta,
        voiceSpeed: rawBakedSpeed,
        rawBakedSpeed,
        bytes: rawStat.size,
        rawBytes: rawStat.size,
        isTrimmed: false,
        trimStartSec: 0,
        trimEndSec: rawDur,
      });
      void this.audioEngine?.reloadGreeting(wavPath).catch(() => {});
      return this.getStatus(cfg);
    }

    const startSec = Math.max(0, Number((params.startSec ?? 0).toFixed(2)));
    const endSec = Math.min(rawDur, Number((params.endSec ?? rawDur).toFixed(2)));
    if (endSec - startSec < 0.2) {
      throw new Error('保留区间不能短于 0.2 秒');
    }

    const rawOutSpeed =
      typeof params.outputSpeed === 'number' && Number.isFinite(params.outputSpeed)
        ? params.outputSpeed
        : typeof meta.voiceSpeed === 'number'
          ? meta.voiceSpeed
          : 1.0;
    const outputSpeed = Math.min(2.0, Math.max(0.75, Number(rawOutSpeed.toFixed(2))));
    const stretchRatio = outputSpeed / rawBakedSpeed;

    const sliced = sliceWavFile(rawPath, wavPath, startSec, endSec, stretchRatio);
    this.writeMeta({
      ...meta,
      voiceSpeed: outputSpeed,
      rawBakedSpeed,
      bytes: sliced.bytes,
      rawBytes: rawStat.size,
      isTrimmed: true,
      trimStartSec: startSec,
      trimEndSec: endSec,
    });
    void this.audioEngine?.reloadGreeting(wavPath).catch(() => {});
    return this.getStatus(cfg);
  }

  public async bake(
    params: {
      greetingText: string;
      bakePromptTemplate: string;
      model: string;
      voicePersona: VoicePersona;
      voiceSpeed: number;
    },
    onProgress?: (ev: BakeProgressEvent) => void
  ): Promise<GreetingStatus> {
    if (this.baking) {
      throw new Error('正在录制开场白中，请稍候...');
    }
    const text = params.greetingText.trim();
    const bakePrompt = renderPromptTemplate(params.bakePromptTemplate, {
      greetingText: text,
    }).trim();
    if (!bakePrompt) {
      throw new Error('合成朗读 Prompt 不能为空');
    }

    this.baking = true;
    const emit = (stage: string, error?: string) => {
      this.bakeStage = stage;
      onProgress?.({ baking: this.baking, stage, error });
    };

    emit('正在准备进程级纯净内录组件...');
    const audioBridgeExe = ensureAudioBridgeExe(this.repoRoot);
    const agyPath = resolveAgyBinary();

    const outWavPath = this.getWavPath();
    const rawWavPath = this.getRawWavPath();
    const tempWavPath = path.join(this.runtimeDir, 'greeting.baking.wav');
    const logsDir = path.join(this.workspaceDir, 'call_logs');
    fs.mkdirSync(logsDir, { recursive: true });
    let bakeLogPath = path.join(logsDir, 'bake-greeting.agy-cli.log');
    try {
      fs.writeFileSync(bakeLogPath, '', 'utf8');
    } catch {
      bakeLogPath = path.join(logsDir, `bake-${Date.now()}.agy-cli.log`);
    }

    let cleanBuffer = '';
    let exited = false;

    const sessionSettings = JSON.stringify({
      trustedWorkspaces: [this.workspaceDir],
      voice: {
        voice: params.voicePersona,
        playbackSpeed: 1,
        fullDuplex: false,
      },
    });

    const term = pty.spawn(
      agyPath,
      [
        '--mode',
        'auto',
        '--dangerously-skip-permissions',
        '--model',
        params.model,
        '--log-file',
        bakeLogPath,
        '--settings',
        sessionSettings,
      ],
      {
        name: 'xterm-256color',
        cols: 120,
        rows: 36,
        cwd: this.workspaceDir,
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

    // Always capture greeting.raw.wav at pure 1.0x native speed!
    // Speed adjustment is applied non-destructively inside the Trimmer.
    const recorder = spawn(
      audioBridgeExe,
      [
        'record-process',
        '--pid',
        String(term.pid),
        '--out',
        tempWavPath,
        '--max-sec',
        '55',
        '--auto-stop-silence-ms',
        '0',
        '--speed',
        '1',
        '--trim',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    let recorderOut = '';
    let recorderErr = '';
    let speechNotified = false;
    let inSpeechBurst = false;
    let burstCount = 0;
    let lastBurstEndMs = 0;

    recorder.stdout.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8');
      recorderOut += chunk;
      for (const line of chunk.split(/\r?\n/)) {
        const t = line.trim();
        if (!speechNotified && t === 'SPEECH_DETECTED') {
          speechNotified = true;
          emit(`正在内录 ${params.voicePersona} (1.0x 原声) 朗读...`);
        } else if (t.startsWith('BURST_START')) {
          inSpeechBurst = true;
          burstCount++;
        } else if (t.startsWith('BURST_IDLE')) {
          inSpeechBurst = false;
          lastBurstEndMs = Date.now();
        }
      }
    });
    recorder.stderr.on('data', (d: Buffer) => {
      recorderErr += d.toString('utf8');
    });

    const recorderDone = new Promise<void>((resolve, reject) => {
      recorder.on('error', (err) => {
        reject(new Error(`启动进程级内录失败: ${err.message}`));
      });
      recorder.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`录制中断 (code=${code}): ${recorderErr || recorderOut}`));
        }
      });
    });

    try {
      const recStartWait = Date.now();
      while (!recorderOut.includes('RECORDING_STARTED') && Date.now() - recStartWait < 8000) {
        await sleep(100);
      }
      if (!recorderOut.includes('RECORDING_STARTED')) {
        throw new Error(`进程级内录挂载失败: ${recorderErr || recorderOut}`);
      }

      emit(`正在等待模型 ${params.model} 登录与初始化就绪...`);
      const tReadyWait = Date.now();
      while (
        !/auto\s*·\s*(Gemini|Claude|Orchestrator)/i.test(cleanBuffer) &&
        !cleanBuffer.includes('Google AI') &&
        Date.now() - tReadyWait < 20000
      ) {
        if (exited) {
          throw new Error('agy.exe 启动异常退出');
        }
        await sleep(150);
      }
      await sleep(700);

      emit(`正在连接 Gemini Live (${params.voicePersona}) 语音通道...`);
      const beforeVoiceLen = cleanBuffer.length;
      await sendLine(term, '/voice live');

      let voiceReady = false;
      const tVoiceWait = Date.now();
      while (Date.now() - tVoiceWait < 18000) {
        if (exited) {
          throw new Error('agy.exe 在连接语音通道时意外退出');
        }
        const delta = cleanBuffer.slice(beforeVoiceLen);
        const logContent = fs.existsSync(bakeLogPath) ? fs.readFileSync(bakeLogPath, 'utf8') : '';
        if (
          logContent.includes('voice_session_start') ||
          /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)listening(?=\s*·|\s+f6\b)/i.test(delta)
        ) {
          voiceReady = true;
          break;
        }
        await sleep(120);
      }

      if (!voiceReady) {
        throw new Error('Gemini Live 语音通道握手超时，请重试');
      }

      // Auto-bind temporary agy.exe render output to Silent Sink so baking stays silent in the room
      void this.audioEngine
        ?.bindAgyProcess(term.pid, { silentOnly: true, retries: 3, retryDelayMs: 180 })
        .catch(() => {});

      // Immediately mute microphone via /voice mute so ambient audio never enters ROLE_USER
      await sendLine(term, '/voice mute');
      await sleep(250);

      const conversationId = extractConversationIdFromLog(bakeLogPath) ?? '';
      emit(`正在发送你编写的合成 Prompt，等待 ${params.voicePersona} 朗读完毕...`);
      await sendLine(term, bakePrompt);

      // Wait until BOTH:
      // 1. Main Planner finishes PLANNER_RESPONSE (so slow High/XHigh models aren't cut off mid-thinking)
      // 2. Voice talker finishes speaking lines[1] and goes idle
      let plannerDoneAt = 0;
      const tCaptureStart = Date.now();
      while (Date.now() - tCaptureStart < 50000) {
        if (exited) {
          break;
        }
        const convId = conversationId || extractConversationIdFromLog(bakeLogPath) || '';
        if (!plannerDoneAt && convId && isPlannerTurnDone(convId, 1)) {
          plannerDoneAt = Date.now();
        }

        if (plannerDoneAt > 0) {
          const sincePlannerDone = Date.now() - plannerDoneAt;
          if (
            burstCount >= 1 &&
            !inSpeechBurst &&
            lastBurstEndMs > 0 &&
            sincePlannerDone >= 1800 &&
            Date.now() - lastBurstEndMs >= 400
          ) {
            break;
          }
        } else if (burstCount >= 2 && !inSpeechBurst && lastBurstEndMs > 0) {
          // Fallback if conversationId wasn't found yet
          break;
        }
        await sleep(180);
      }

      // Signal AudioBridge to finalize & write trimmed WAV
      try {
        recorder.stdin.write('stop\n');
      } catch {
        // ignore
      }
      await recorderDone;

      const finalConvId = conversationId || extractConversationIdFromLog(bakeLogPath) || '';

      // Stop /voice live and exit agy cleanly FIRST so voice_chats/<convId>.json is flushed to disk!
      emit('正在落盘语音记录并定位开场白正文区间...');
      term.write('\x15');
      await sleep(80);
      await sendLine(term, '/voice stop');
      await sleep(700);
      await sendLine(term, '/exit');
      const exitWait = Date.now();
      while (!exited && Date.now() - exitWait < 2800) {
        await sleep(120);
      }

      const stat = fs.statSync(tempWavPath);
      if (stat.size < 4096) {
        throw new Error('未捕获到有效语音波形，请检查合成 Prompt 是否要求模型开口朗读');
      }

      // Save full recording as greeting.raw.wav AND initially copy to greeting.wav
      fs.renameSync(tempWavPath, rawWavPath);
      fs.copyFileSync(rawWavPath, outWavPath);

      // Compute suggested lines[1] range on 1.0x native recording
      const rawBuf = fs.readFileSync(rawWavPath);
      const analysis = analyzeWavBuffer(rawBuf, 200);
      const realCtx = finalConvId ? readRealAgyContext(finalConvId) : null;
      const voiceLines: VoiceTalkerLine[] =
        realCtx?.voiceChats[realCtx.voiceChats.length - 1]?.lines ?? [];
      const sug = computeSuggestedLine1Range(analysis, voiceLines, 1.0);

      this.writeMeta({
        greetingText: text,
        bakedPrompt: bakePrompt,
        voicePersona: params.voicePersona,
        voiceSpeed: 1.0,
        rawBakedSpeed: 1.0,
        model: params.model,
        bakedAt: new Date().toISOString(),
        bytes: stat.size,
        rawBytes: stat.size,
        conversationId: finalConvId || undefined,
        isTrimmed: false,
        trimStartSec: sug.startSec,
        trimEndSec: sug.endSec,
        hasFillerDetected: sug.hasFiller,
        suggestedTrimStartSec: sug.startSec,
        suggestedTrimEndSec: sug.endSec,
      });

      this.baking = false;
      this.bakeStage = '';
      void this.audioEngine?.reloadGreeting(outWavPath).catch(() => {});
      onProgress?.({ baking: false, stage: '录制完成' });
      return this.getStatus(params);
    } catch (err) {
      this.baking = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.bakeStage = '';
      onProgress?.({ baking: false, stage: '', error: msg });
      throw err;
    } finally {
      this.baking = false;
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
      if (fs.existsSync(tempWavPath)) {
        try {
          fs.unlinkSync(tempWavPath);
        } catch {
          // ignore
        }
      }
    }
  }

  public listPlaybackDevices(forceRefresh = false): string[] {
    const cachedInv = !forceRefresh ? this.audioEngine?.getCachedInventory() : null;
    if (cachedInv && cachedInv.render.length > 0) {
      return cachedInv.render.map((d) => d.name);
    }
    if (
      !forceRefresh &&
      this.cachedPlaybackDevices &&
      Date.now() - this.cachedPlaybackDevices.fetchedAt < 10_000
    ) {
      return this.cachedPlaybackDevices.devices;
    }
    try {
      const exe = ensureAudioBridgeExe(this.repoRoot);
      const out = execFileSync(exe, ['list-devices'], { encoding: 'utf8', timeout: 5000 });
      const devices = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('['))
        .map((l) => l.replace(/^\[\d+\]\s*/, '').replace(/\s+\[DEFAULT\]$/, '').trim());
      this.cachedPlaybackDevices = { devices, fetchedAt: Date.now() };
      return devices;
    } catch {
      return this.cachedPlaybackDevices?.devices ?? [];
    }
  }

  public listCaptureDevices(): string[] {
    const cachedInv = this.audioEngine?.getCachedInventory();
    if (cachedInv && cachedInv.capture.length > 0) {
      return cachedInv.capture.map((d) => d.name);
    }
    try {
      const exe = ensureAudioBridgeExe(this.repoRoot);
      const out = execFileSync(exe, ['list-capture-devices'], { encoding: 'utf8', timeout: 5000 });
      return out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('['))
        .map((l) => l.replace(/^\[\d+\]\s*/, '').replace(/\s+\[DEFAULT\]$/, '').trim());
    } catch {
      return [];
    }
  }

  public listAvailableModels(forceRefresh = false): ModelOption[] {
    if (this.cachedModels && !forceRefresh) {
      return this.cachedModels;
    }
    try {
      const agyPath = resolveAgyBinary();
      const out = execFileSync(agyPath, ['models'], {
        encoding: 'utf8',
        timeout: 8000,
      });
      const parsed: ModelOption[] = [];
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('Fetching')) {
          continue;
        }
        const parts = trimmed.split(/\t+/);
        if (parts.length >= 2) {
          const id = parts[0].trim();
          const label = parts[1].trim();
          if (id.startsWith('gemini-')) {
            parsed.push({ id, label: `${label} (${id})` });
          }
        }
      }
      if (parsed.length > 0) {
        this.cachedModels = parsed;
        return parsed;
      }
    } catch {
      // fallback below
    }
    return FALLBACK_MODELS;
  }
}

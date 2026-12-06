import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as pty from 'node-pty';
import {
  stripAnsi,
  parseLiveTelemetry,
  compactAsrPartials,
  type LiveVoiceState,
} from './ansiParser.ts';
import { extractConversationIdFromLog } from './contextInspector.ts';
import { ensureAudioBridgeExe, resolveAgyBinary } from './greetingBaker.ts';
import { renderPromptTemplate, type AppConfig } from '../config/schema.ts';
import type { CallRecord, TranscriptTurn, UrgencyLevel } from '../db/store.ts';

export type WarmStatus = 'idle' | 'warming' | 'ready' | 'error';

export interface ContextTimelineEntry {
  seq: number;
  time: string;
  kind: 'cli' | 'workspace_rule' | 'user_prompt' | 'assistant_reply' | 'voice_event';
  title: string;
  body: string;
}

export interface ActiveCallEvents {
  onGreetingPlaybackStarted?: (elapsedMs: number) => void;
  onGreetingPlaybackFinished?: (elapsedMs: number) => void;
  onVoiceStateChanged?: (state: LiveVoiceState) => void;
  onCallerAsr?: (text: string) => void;
  onTimelineUpdated?: (entries: ContextTimelineEntry[]) => void;
  onVoiceSessionEnded?: (endReason: string) => void;
  onSessionExited?: (exitCode: number) => void;
}

/**
 * Inspects an agy session log file and returns the `end_reason` (e.g. `hang_up_tool`)
 * if `/voice live` has ended AFTER the most recent `voice_session_start`.
 */
export function detectVoiceSessionEndReason(logContent: string): string | null {
  const startIdx = logContent.lastIndexOf('event voice_session_start');
  if (startIdx < 0) {
    return null;
  }
  const tail = logContent.slice(startIdx);
  const match = tail.match(/event voice_session_end\b[^\r\n]*\bend_reason:([^\s\]]+)/);
  return match ? match[1] : null;
}

export interface ManagedAgyInstance {
  term: pty.IPty;
  logPath: string;
  cleanBuffer: string;
  exited: boolean;
  timeline: ContextTimelineEntry[];
  nextSeq: number;
  ackReply: string;
  onDataListeners: Array<(cleaned: string) => void>;
  onExitListeners: Array<(exitCode: number) => void>;
  onTimelineChange?: (entries: ContextTimelineEntry[]) => void;
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function appendTimeline(
  inst: ManagedAgyInstance,
  kind: ContextTimelineEntry['kind'],
  title: string,
  body: string
): void {
  inst.timeline.push({
    seq: inst.nextSeq++,
    time: nowTimeStr(),
    kind,
    title,
    body,
  });
  inst.onTimelineChange?.([...inst.timeline]);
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

function pruneOldSessionLogs(logsDir: string, keep = 20): void {
  try {
    const files = fs
      .readdirSync(logsDir)
      .filter((f) => /^session-.*\.agy-cli\.log$/i.test(f))
      .map((f) => {
        const full = path.join(logsDir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of files.slice(keep)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore locked files
      }
    }
  } catch {
    // ignore
  }
}

export class AgyWarmPool {
  private readonly repoRoot: string;
  private readonly workspaceDir: string;
  private warmInstance: ManagedAgyInstance | null = null;
  private pendingWarmTerm: pty.IPty | null = null;
  private warmGeneration = 0;
  private sessionSeq = 0;
  private warmStatus: WarmStatus = 'idle';
  private warmError = '';
  private desiredArmed = false;
  private currentConfig: AppConfig;
  private readonly onUpdate?: () => void;

  constructor(
    repoRoot: string,
    workspaceDir: string,
    initialConfig: AppConfig,
    onUpdate?: () => void
  ) {
    this.repoRoot = repoRoot;
    this.workspaceDir = workspaceDir;
    this.currentConfig = initialConfig;
    this.onUpdate = onUpdate;
  }

  public getStatus(): {
    status: WarmStatus;
    error: string;
    ackReply: string;
    timeline: ContextTimelineEntry[];
  } {
    return {
      status: this.warmStatus,
      error: this.warmError,
      ackReply: this.warmInstance?.ackReply ?? '',
      timeline: this.warmInstance ? [...this.warmInstance.timeline] : [],
    };
  }

  public updateConfig(cfg: AppConfig): void {
    const needsRecycle =
      this.currentConfig.model !== cfg.model ||
      this.currentConfig.voicePersona !== cfg.voicePersona ||
      this.currentConfig.fullDuplex !== cfg.fullDuplex ||
      this.currentConfig.workspaceAgentsMd !== cfg.workspaceAgentsMd ||
      this.currentConfig.greetingText !== cfg.greetingText ||
      this.currentConfig.preCallPromptTemplate !== cfg.preCallPromptTemplate ||
      this.currentConfig.ackKeyword !== cfg.ackKeyword;

    this.currentConfig = cfg;

    if (
      this.desiredArmed &&
      needsRecycle &&
      (this.warmInstance || this.warmStatus === 'warming')
    ) {
      this.invalidateWarm();
      void this.ensureWarm();
    }
  }

  public setArmed(armed: boolean): void {
    this.desiredArmed = armed;
    if (armed) {
      void this.ensureWarm();
    } else {
      this.invalidateWarm();
      this.setStatus('idle');
    }
  }

  public async acquireSession(callerDisplay: string): Promise<ManagedAgyInstance> {
    if (this.warmInstance && !this.warmInstance.exited && this.warmStatus === 'ready') {
      const inst = this.warmInstance;
      this.warmInstance = null;
      this.warmGeneration++;
      this.setStatus('idle');
      return inst;
    }
    this.invalidateWarm();
    this.setStatus('idle');
    return await this.spawnAndBriefInstance(callerDisplay);
  }

  public triggerReplenishIfArmed(): void {
    if (this.desiredArmed && !this.warmInstance && this.warmStatus !== 'warming') {
      void this.ensureWarm();
    }
  }

  public shutdown(): void {
    this.desiredArmed = false;
    this.invalidateWarm();
    this.setStatus('idle');
  }

  private setStatus(status: WarmStatus, error = ''): void {
    this.warmStatus = status;
    this.warmError = error;
    this.onUpdate?.();
  }

  private invalidateWarm(): void {
    this.warmGeneration++;
    if (this.pendingWarmTerm) {
      const pending = this.pendingWarmTerm;
      this.pendingWarmTerm = null;
      try {
        pending.kill();
      } catch {
        // ignore
      }
    }
    this.disposeWarmInstance();
  }

  private disposeWarmInstance(): void {
    if (this.warmInstance) {
      const inst = this.warmInstance;
      this.warmInstance = null;
      if (!inst.exited) {
        try {
          inst.term.kill();
        } catch {
          // ignore
        }
      }
    }
  }

  private async ensureWarm(): Promise<void> {
    if (!this.desiredArmed || this.warmInstance || this.warmStatus === 'warming') {
      return;
    }
    const gen = ++this.warmGeneration;
    this.setStatus('warming');
    try {
      const inst = await this.spawnAndBriefInstance(
        '待接入来电',
        (term) => {
          if (gen === this.warmGeneration && this.desiredArmed) {
            this.pendingWarmTerm = term;
          } else {
            try {
              term.kill();
            } catch {
              // ignore
            }
          }
        },
        () => gen !== this.warmGeneration || !this.desiredArmed
      );

      if (this.pendingWarmTerm === inst.term) {
        this.pendingWarmTerm = null;
      }

      if (gen !== this.warmGeneration || !this.desiredArmed) {
        if (!inst.exited) {
          try {
            inst.term.kill();
          } catch {
            // ignore
          }
        }
        if (!this.desiredArmed) {
          this.setStatus('idle');
        }
        return;
      }
      this.warmInstance = inst;
      this.setStatus('ready');
    } catch (err) {
      if (gen !== this.warmGeneration || !this.desiredArmed) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus('error', msg);
    }
  }

  private async spawnAndBriefInstance(
    callerLabel: string,
    onTermSpawned?: (term: pty.IPty) => void,
    shouldAbort?: () => boolean
  ): Promise<ManagedAgyInstance> {
    const cfg = this.currentConfig;
    const agyPath = resolveAgyBinary();
    const logsDir = path.join(this.workspaceDir, 'call_logs');
    fs.mkdirSync(logsDir, { recursive: true });
    pruneOldSessionLogs(logsDir, 20);
    const logPath = path.join(
      logsDir,
      `session-${Date.now()}-${++this.sessionSeq}.agy-cli.log`
    );

    // Keep playbackSpeed: 1 in agy --settings to avoid agy's Windows mute bug when speed != 1
    const sessionSettings = JSON.stringify({
      trustedWorkspaces: [this.workspaceDir],
      voice: {
        voice: cfg.voicePersona,
        playbackSpeed: 1,
        fullDuplex: cfg.fullDuplex,
      },
    });

    const term = pty.spawn(
      agyPath,
      [
        '--mode',
        'auto',
        '--dangerously-skip-permissions',
        '--model',
        cfg.model,
        '--log-file',
        logPath,
        '--settings',
        sessionSettings,
      ],
      {
        name: 'xterm-256color',
        cols: 140,
        rows: 36,
        cwd: this.workspaceDir,
        env: { ...process.env, TERM: 'xterm-256color' },
      }
    );
    onTermSpawned?.(term);

    const inst: ManagedAgyInstance = {
      term,
      logPath,
      cleanBuffer: '',
      exited: false,
      timeline: [],
      nextSeq: 1,
      ackReply: '',
      onDataListeners: [],
      onExitListeners: [],
      onTimelineChange: () => this.onUpdate?.(),
    };

    appendTimeline(
      inst,
      'cli',
      `启动 agy.exe 会话（不污染全局配置）`,
      `agy.exe --mode auto --model ${cfg.model}\n--settings voice=${JSON.stringify({
        voice: cfg.voicePersona,
        playbackSpeed: 1,
        fullDuplex: cfg.fullDuplex,
      })}`
    );
    appendTimeline(
      inst,
      'workspace_rule',
      `工作区文件 AGENTS.md（由你完全控制）`,
      cfg.workspaceAgentsMd.trim() || '（已清空，无工作区规则文件）'
    );

    term.onData((chunk: string) => {
      const cleaned = stripAnsi(chunk);
      if (cleaned.trim().length === 0) {
        return;
      }
      inst.cleanBuffer += cleaned;
      for (const fn of inst.onDataListeners) {
        fn(cleaned);
      }
    });

    term.onExit((e) => {
      inst.exited = true;
      if (this.pendingWarmTerm === term) {
        this.pendingWarmTerm = null;
      }
      for (const fn of [...inst.onExitListeners]) {
        fn(e.exitCode);
      }
      if (this.warmInstance === inst) {
        this.warmInstance = null;
        if (this.desiredArmed) {
          this.setStatus('idle');
          void this.ensureWarm();
        }
      }
    });

    const tStart = Date.now();
    while (
      !/auto\s*·\s*(Gemini|Claude|Orchestrator)/i.test(inst.cleanBuffer) &&
      !inst.cleanBuffer.includes('Google AI') &&
      Date.now() - tStart < 20000
    ) {
      if (shouldAbort?.()) {
        throw new Error('预热已取消');
      }
      if (inst.exited) {
        throw new Error('agy.exe 在启动阶段意外退出');
      }
      await sleep(120);
    }
    await sleep(600);
    if (shouldAbort?.()) {
      throw new Error('预热已取消');
    }

    // Send User-authored Turn-1 Pre-Call Briefing Prompt!
    const renderedPreCallPrompt = renderPromptTemplate(cfg.preCallPromptTemplate, {
      greetingText: cfg.greetingText,
      caller: callerLabel,
    });

    appendTimeline(
      inst,
      'user_prompt',
      `第 1 轮（你→Gemini 预热交底 Prompt）`,
      renderedPreCallPrompt
    );

    const checkpoint = inst.cleanBuffer.length;
    await sendLine(term, renderedPreCallPrompt);

    const ackKeyword = cfg.ackKeyword.trim() || '我知道了';
    const tSeed = Date.now();
    let matchedAck = false;
    while (Date.now() - tSeed < 18000) {
      if (shouldAbort?.()) {
        throw new Error('预热已取消');
      }
      if (inst.exited) {
        throw new Error('agy.exe 在等待第 1 轮确认回复时退出');
      }
      const delta = inst.cleanBuffer.slice(checkpoint);
      // Avoid matching our own echoed prompt line by checking after the prompt or second occurrence
      const occurrences = delta.split(ackKeyword).length - 1;
      if (occurrences >= 2 || (!renderedPreCallPrompt.includes(ackKeyword) && occurrences >= 1)) {
        matchedAck = true;
        break;
      }
      await sleep(120);
    }
    await sleep(250);

    inst.ackReply = matchedAck ? ackKeyword : '（已完成第 1 轮响应）';
    appendTimeline(
      inst,
      'assistant_reply',
      `第 1 轮（Gemini 确认回复）`,
      inst.ackReply
    );

    return inst;
  }

  public getRepoRoot(): string {
    return this.repoRoot;
  }

  public getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  public getActiveConversationId(): string {
    if (this.warmInstance) {
      return extractConversationIdFromLog(this.warmInstance.logPath) ?? '';
    }
    return '';
  }
}

export class ActiveCallSession {
  public readonly callId: string;
  public readonly callerDisplay: string;
  public readonly startedAtMs: number;

  private readonly inst: ManagedAgyInstance;
  private readonly cfg: AppConfig;
  private readonly workspaceDir: string;
  private readonly greetingWavPath: string;
  private readonly audioBridgeExe: string;
  private wavPlayer: ChildProcess | null = null;
  private wavFinished = false;
  private tempMutedForSpeaker = false;
  private muted = false;
  private lastVoiceState: LiveVoiceState | null = null;
  private lastAsr = '';
  private readonly rawAsrSnippets: string[] = [];
  private voiceEndPollTimer: NodeJS.Timeout | null = null;
  private voiceAlreadyStopped = false;

  constructor(params: {
    callId: string;
    callerDisplay: string;
    inst: ManagedAgyInstance;
    cfg: AppConfig;
    repoRoot: string;
    workspaceDir: string;
    greetingWavPath: string;
  }) {
    this.callId = params.callId;
    this.callerDisplay = params.callerDisplay;
    this.startedAtMs = Date.now();
    this.inst = params.inst;
    this.cfg = params.cfg;
    this.workspaceDir = params.workspaceDir;
    this.greetingWavPath = params.greetingWavPath;
    this.audioBridgeExe = ensureAudioBridgeExe(params.repoRoot);
  }

  public getTimeline(): ContextTimelineEntry[] {
    return [...this.inst.timeline];
  }

  public getConversationId(): string {
    return extractConversationIdFromLog(this.inst.logPath) ?? '';
  }

  public forceKill(): void {
    this.stopVoiceEndMonitor();
    this.stopWavPlayback();
    this.inst.onDataListeners.length = 0;
    this.inst.onExitListeners.length = 0;
    if (!this.inst.exited) {
      try {
        this.inst.term.kill();
      } catch {
        // ignore
      }
    }
  }

  private stopVoiceEndMonitor(): void {
    if (this.voiceEndPollTimer) {
      clearInterval(this.voiceEndPollTimer);
      this.voiceEndPollTimer = null;
    }
  }

  private startVoiceEndMonitor(events: ActiveCallEvents): void {
    this.stopVoiceEndMonitor();
    this.voiceEndPollTimer = setInterval(() => {
      if (this.inst.exited || this.voiceAlreadyStopped) {
        this.stopVoiceEndMonitor();
        return;
      }
      try {
        if (!fs.existsSync(this.inst.logPath)) {
          return;
        }
        const content = fs.readFileSync(this.inst.logPath, 'utf8');
        const reason = detectVoiceSessionEndReason(content);
        if (reason) {
          this.voiceAlreadyStopped = true;
          this.stopVoiceEndMonitor();
          appendTimeline(
            this.inst,
            'voice_event',
            `AI 主动结束语音会话 (end_reason=${reason})`,
            '已检测到 agy /voice 自主挂断，正在同步挂断 Phone Link 并进入归档...'
          );
          events.onVoiceSessionEnded?.(reason);
        }
      } catch {
        // ignore transient read errors
      }
    }, 300);
    this.voiceEndPollTimer.unref();
  }

  public async startZeroColdStart(events: ActiveCallEvents): Promise<void> {
    const t0 = Date.now();
    this.inst.onTimelineChange = (entries) => {
      events.onTimelineUpdated?.(entries);
    };
    this.inst.onExitListeners.push((exitCode) => {
      this.stopWavPlayback();
      events.onSessionExited?.(exitCode);
    });

    this.inst.onDataListeners.push((cleaned) => {
      const tel = parseLiveTelemetry(cleaned);
      if (tel.voiceState && tel.voiceState !== this.lastVoiceState) {
        this.lastVoiceState = tel.voiceState;
        this.muted = tel.voiceState === 'muted';
        events.onVoiceStateChanged?.(tel.voiceState);
      }
      if (tel.callerAsr && tel.callerAsr !== this.lastAsr) {
        this.lastAsr = tel.callerAsr;
        // When testing on speakers (no virtual cable), ignore acoustic echo while greeting.wav is still playing
        if (!this.cfg.virtualOutputDevice && !this.wavFinished) {
          return;
        }
        this.rawAsrSnippets.push(tel.callerAsr);
        events.onCallerAsr?.(tel.callerAsr);

        if (this.cfg.virtualOutputDevice && !this.wavFinished && this.wavPlayer) {
          this.stopWavPlayback();
        }
      }
    });

    // 1. Immediately play baked greeting.wav
    if (fs.existsSync(this.greetingWavPath)) {
      const playArgs = ['play', '--in', this.greetingWavPath];
      if (this.cfg.virtualOutputDevice) {
        playArgs.push('--device', this.cfg.virtualOutputDevice);
      }
      this.wavPlayer = spawn(this.audioBridgeExe, playArgs, {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });

      this.wavPlayer.stdout?.on('data', (d: Buffer) => {
        const txt = d.toString('utf8');
        if (txt.includes('PLAYBACK_STARTED')) {
          const latency = Date.now() - t0;
          appendTimeline(
            this.inst,
            'voice_event',
            `来电接通并发动作 #1：播放预录开场白 (${latency}ms 响起)`,
            `正在向对方播放 greeting.wav（语音模板：${this.cfg.voicePersona}）：「${this.cfg.greetingText}」`
          );
          events.onGreetingPlaybackStarted?.(latency);
        }
        if (txt.includes('PLAYBACK_FINISHED')) {
          this.onWavEnded(t0, events);
        }
      });
      this.wavPlayer.on('error', () => {
        this.onWavEnded(t0, events);
      });
      this.wavPlayer.on('close', () => {
        this.onWavEnded(t0, events);
      });
    } else {
      this.wavFinished = true;
    }

    // 2. Simultaneously enter /voice live on the pre-briefed agy session!
    appendTimeline(
      this.inst,
      'cli',
      `来电接通并发动作 #2：开启实时语音介入电话`,
      `/voice live`
    );

    const beforeVoice = this.inst.cleanBuffer.length;
    await sendLine(this.inst.term, '/voice live');

    const tWait = Date.now();
    while (Date.now() - tWait < 15000) {
      if (this.inst.exited) {
        break;
      }
      const delta = this.inst.cleanBuffer.slice(beforeVoice);
      if (/(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)listening(?=\s*·|\s+f6\b)/i.test(delta)) {
        break;
      }
      await sleep(100);
    }

    // Set speaker-echo mute guard BEFORE awaiting sendLine to avoid race if WAV finishes mid-write
    if (!this.cfg.virtualOutputDevice && !this.wavFinished && !this.inst.exited) {
      this.tempMutedForSpeaker = true;
      this.muted = true;
      await sendLine(this.inst.term, '/voice mute');
      if (this.wavFinished && this.tempMutedForSpeaker && !this.inst.exited) {
        this.tempMutedForSpeaker = false;
        this.muted = false;
        await sendLine(this.inst.term, '/voice mute');
      }
    }

    // Monitor agy's session log for autonomous `voice_session_end` (e.g. AI invoked built-in `hang_up` tool)
    this.startVoiceEndMonitor(events);

    if (!fs.existsSync(this.greetingWavPath)) {
      appendTimeline(
        this.inst,
        'voice_event',
        '提示：尚未生成预播开场白 WAV',
        '未发送任何隐藏兜底 Prompt，直接进入 /voice live 实时语音监听'
      );
    }
  }

  private onWavEnded(t0: number, events: ActiveCallEvents): void {
    if (this.wavFinished) {
      return;
    }
    this.wavFinished = true;
    if (this.tempMutedForSpeaker && !this.inst.exited) {
      this.tempMutedForSpeaker = false;
      this.muted = false;
      void sendLine(this.inst.term, '/voice mute');
    }
    const elapsed = Date.now() - t0;
    appendTimeline(
      this.inst,
      'voice_event',
      `预录开场白播放完毕 (${(elapsed / 1000).toFixed(1)}s)，Gemini Live 正式接管对话`,
      `来电显示：${this.callerDisplay} · 当前状态：listening`
    );
    events.onGreetingPlaybackFinished?.(elapsed);
  }

  public stopWavPlayback(): void {
    if (this.wavPlayer && !this.wavPlayer.killed) {
      try {
        this.wavPlayer.kill();
      } catch {
        // ignore
      }
    }
    this.wavFinished = true;
  }

  public toggleMute(): boolean {
    if (!this.inst.exited) {
      this.muted = !this.muted;
      void sendLine(this.inst.term, '/voice mute');
      appendTimeline(
        this.inst,
        'cli',
        this.muted ? '手动切换：麦克风静音 (/voice mute)' : '手动切换：解除静音 (/voice mute)',
        '/voice mute'
      );
    }
    return this.muted;
  }

  public async injectLivePrompt(text: string): Promise<void> {
    const clean = text.trim();
    if (!this.inst.exited && clean.length > 0) {
      appendTimeline(this.inst, 'user_prompt', '通话中实时追加文字指令', clean);
      await sendLine(this.inst.term, clean);
    }
  }

  public async hangupAndSummarize(): Promise<CallRecord> {
    this.stopVoiceEndMonitor();
    this.stopWavPlayback();
    const durationSec = Math.max(1, Math.round((Date.now() - this.startedAtMs) / 1000));
    const createdAt = new Date(this.startedAtMs).toISOString();
    const jsonRelPath = `call_logs/${this.callId}.json`;
    const jsonAbsPath = path.join(this.workspaceDir, jsonRelPath);

    this.inst.onDataListeners.length = 0;
    this.inst.onExitListeners.length = 0;

    try {
      if (!this.inst.exited) {
        this.inst.term.write('\x15');
        await sleep(100);
        if (!this.voiceAlreadyStopped) {
          appendTimeline(this.inst, 'cli', '挂断结束实时语音', '/voice stop');
          await sendLine(this.inst.term, '/voice stop');
          await sleep(900);
        } else {
          await sleep(400);
        }

        const compactedAsr = compactAsrPartials(this.rawAsrSnippets);
        const asrFallback =
          compactedAsr.length > 0 ? JSON.stringify(compactedAsr.slice(-8)) : '[]';

        const archivePrompt = renderPromptTemplate(this.cfg.archivePromptTemplate, {
          caller: this.callerDisplay,
          callId: this.callId,
          timestamp: createdAt,
          greetingText: this.cfg.greetingText,
          jsonPath: jsonRelPath,
          asrFallback,
        });

        appendTimeline(
          this.inst,
          'user_prompt',
          '挂断归档轮（你→Gemini 结构化归档 Prompt）',
          archivePrompt
        );
        await sendLine(this.inst.term, archivePrompt);

        const archiveStart = Date.now();
        while (Date.now() - archiveStart < 35000) {
          if (fs.existsSync(jsonAbsPath)) {
            const content = fs.readFileSync(jsonAbsPath, 'utf8').trim();
            if (content.startsWith('{') && content.endsWith('}')) {
              try {
                const parsed = JSON.parse(content) as Partial<{
                  callerName: string;
                  identity: string;
                  urgency: UrgencyLevel;
                  summary: string;
                  details: string;
                  callerContact: string;
                  wechatGuided: boolean;
                  transcript: TranscriptTurn[];
                }>;
                appendTimeline(
                  this.inst,
                  'assistant_reply',
                  'Gemini 完成 JSON 归档写入',
                  jsonRelPath
                );
                await this.gracefulExit();
                return {
                  id: this.callId,
                  createdAt,
                  durationSec,
                  callerDisplay: this.callerDisplay,
                  callerName: parsed.callerName || '未知',
                  identity: parsed.identity || '未知',
                  urgency:
                    parsed.urgency === 'high' ||
                    parsed.urgency === 'medium' ||
                    parsed.urgency === 'low'
                      ? parsed.urgency
                      : 'low',
                  summary: parsed.summary || '通话已结束（详见对话上下文）',
                  details: parsed.details || '无额外结构化详情',
                  callerContact: parsed.callerContact || '',
                  wechatGuided: Boolean(parsed.wechatGuided),
                  greetingText: this.cfg.greetingText,
                  transcript: Array.isArray(parsed.transcript) ? parsed.transcript : [],
                  rawAsrSnippets: compactAsrPartials(this.rawAsrSnippets),
                  emailStatus: this.cfg.smtp.enabled ? 'pending' : 'skipped',
                  emailError: '',
                };
              } catch {
                // still writing
              }
            }
          }
          if (this.inst.exited) {
            break;
          }
          await sleep(300);
        }
      }
    } finally {
      await this.gracefulExit();
    }

    const finalAsr = compactAsrPartials(this.rawAsrSnippets);
    const lastAsrSummary =
      finalAsr.length > 0
        ? finalAsr[finalAsr.length - 1]
        : '对方未发言或通话极短即挂断';

    const fallbackTranscript: TranscriptTurn[] = [
      { speaker: 'assistant', text: `（预播开场白）${this.cfg.greetingText}` },
    ];
    if (finalAsr.length > 0) {
      fallbackTranscript.push({
        speaker: 'caller',
        text: finalAsr.join('\n'),
      });
    }

    return {
      id: this.callId,
      createdAt,
      durationSec,
      callerDisplay: this.callerDisplay,
      callerName: '未知',
      identity: '未知',
      urgency: 'low',
      summary: `（兜底归档）${lastAsrSummary.slice(0, 60)}`,
      details:
        finalAsr.length > 0
          ? `AI 结构化归档超时，已自动保存合并后的语音识别记录：\n${finalAsr.join('\n')}`
          : '电话接通后未捕获到有效语音即挂断。',
      callerContact: '',
      wechatGuided: false,
      greetingText: this.cfg.greetingText,
      transcript: fallbackTranscript,
      rawAsrSnippets: finalAsr,
      emailStatus: this.cfg.smtp.enabled ? 'pending' : 'skipped',
      emailError: '',
    };
  }

  private async gracefulExit(): Promise<void> {
    if (this.inst.exited) {
      return;
    }
    try {
      this.inst.term.write('\x15');
      await sleep(80);
      await sendLine(this.inst.term, '/exit');
      const t = Date.now();
      while (!this.inst.exited && Date.now() - t < 2500) {
        await sleep(120);
      }
    } catch {
      // ignore
    }
    if (!this.inst.exited) {
      try {
        this.inst.term.kill();
      } catch {
        // ignore
      }
    }
  }
}

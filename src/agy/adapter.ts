import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as pty from 'node-pty';
import {
  stripAnsi,
  parseLiveTelemetry,
  compactAsrPartials,
  TerminalScreen,
  type LiveVoiceState,
} from './ansiParser.ts';
import {
  detectExecutorErrorInLog,
  extractConversationIdFromLog,
  getLatestPlannerResponse,
  readVoiceChatSessions,
  type VoiceChatSession,
} from './contextInspector.ts';
import { ensureAudioBridgeExe, resolveAgyBinary } from './greetingBaker.ts';
import { renderPromptTemplate, type AppConfig } from '../config/schema.ts';
import type {
  CallRecord,
  EmailDeliveryStatus,
  TranscriptTurn,
  UrgencyLevel,
} from '../db/store.ts';
import type { AudioEngineController } from '../audio/audioEngineController.ts';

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

function safeReadUtf8(filePath: string): string {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  } catch {
    return '';
  }
}

export function extractTranscriptFromVoiceChat(
  voiceChats: VoiceChatSession[],
  greetingText: string
): {
  transcript: TranscriptTurn[];
  callerUtterances: string[];
  voiceSummary: string;
} {
  const transcript: TranscriptTurn[] = [
    { speaker: 'assistant', text: `（预播开场白）${greetingText}` },
  ];
  const callerUtterances: string[] = [];

  for (const chat of voiceChats) {
    for (const line of chat.lines) {
      const text = typeof line.text === 'string' ? line.text.trim() : '';
      if (!text) continue;
      if (line.role === 'ROLE_USER') {
        transcript.push({ speaker: 'caller', text });
        callerUtterances.push(text);
      } else if (line.role === 'ROLE_VOICE') {
        transcript.push({ speaker: 'assistant', text });
      }
    }
  }

  const voiceSummary =
    [...voiceChats]
      .reverse()
      .find((c) => typeof c.summary === 'string' && c.summary.trim().length > 0)
      ?.summary?.trim() ?? '';

  return { transcript, callerUtterances, voiceSummary };
}

export function formatVoiceChatForArchiveFallback(
  voiceChats: VoiceChatSession[],
  rawAsrSnippets: string[]
): string {
  const voiceLines: string[] = [];
  for (const chat of voiceChats) {
    for (const line of chat.lines) {
      const text = typeof line.text === 'string' ? line.text.trim() : '';
      if (!text) continue;
      if (line.role === 'ROLE_USER') {
        voiceLines.push(`来电方：${text}`);
      } else if (line.role === 'ROLE_VOICE') {
        voiceLines.push(`助手：${text}`);
      }
    }
  }
  if (voiceLines.length > 0) {
    return JSON.stringify(voiceLines.slice(-24));
  }
  const compactedAsr = compactAsrPartials(rawAsrSnippets);
  return compactedAsr.length > 0 ? JSON.stringify(compactedAsr.slice(-8)) : '[]';
}

export function buildFallbackCallRecord(params: {
  callId: string;
  createdAt: string;
  durationSec: number;
  callerDisplay: string;
  greetingText: string;
  rawAsrSnippets: string[];
  voiceChats: VoiceChatSession[];
  failureReason?: string;
  emailStatus: EmailDeliveryStatus;
}): CallRecord {
  const { transcript: voiceTranscript, callerUtterances, voiceSummary } =
    extractTranscriptFromVoiceChat(params.voiceChats, params.greetingText);
  const compactedAsr = compactAsrPartials(params.rawAsrSnippets);
  const hasVoiceDialogue = voiceTranscript.length > 1;
  const reasonPrefix = params.failureReason
    ? `AI 结构化归档失败（${params.failureReason}）`
    : 'AI 结构化归档超时';

  let transcript: TranscriptTurn[];
  let finalAsr: string[];
  let summaryCore: string;
  let details: string;

  if (hasVoiceDialogue) {
    transcript = voiceTranscript;
    finalAsr = callerUtterances.length > 0 ? callerUtterances : compactedAsr;
    summaryCore =
      callerUtterances.length > 0
        ? callerUtterances.join('；')
        : voiceSummary || '语音通话已记录';
    const detailLines: string[] = [
      `${reasonPrefix}，已从 agy 原始语音记录自动还原完整对话（共 ${voiceTranscript.length - 1} 条）。`,
    ];
    if (voiceSummary) {
      detailLines.push(`语音会话摘要：${voiceSummary}`);
    }
    if (callerUtterances.length > 0) {
      detailLines.push(
        `来电方主要内容：\n${callerUtterances.map((t, idx) => `${idx + 1}. ${t}`).join('\n')}`
      );
    }
    details = detailLines.join('\n');
  } else {
    transcript = [
      { speaker: 'assistant', text: `（预播开场白）${params.greetingText}` },
      ...compactedAsr.map((text) => ({ speaker: 'caller' as const, text })),
    ];
    finalAsr = compactedAsr;
    summaryCore =
      compactedAsr.length > 0
        ? compactedAsr.join('；')
        : voiceSummary || '对方未发言或通话极短即挂断';
    if (compactedAsr.length > 0) {
      details = `${reasonPrefix}，已自动保存合并后的语音识别记录：\n${compactedAsr.join('\n')}`;
    } else if (voiceSummary) {
      details = `${reasonPrefix}，语音会话摘要：${voiceSummary}`;
    } else {
      details = '电话接通后未捕获到有效语音即挂断。';
    }
  }

  const wechatGuided =
    /(微信|wechat)/i.test(params.greetingText) ||
    transcript.some((t) => t.speaker === 'assistant' && /(微信|wechat)/i.test(t.text));

  return {
    id: params.callId,
    createdAt: params.createdAt,
    durationSec: params.durationSec,
    callerDisplay: params.callerDisplay,
    callerName: '未知',
    identity: '未知',
    urgency: 'low',
    summary: `（兜底归档）${summaryCore.slice(0, 60)}`,
    details,
    callerContact: '',
    wechatGuided,
    greetingText: params.greetingText,
    transcript,
    rawAsrSnippets: finalAsr,
    emailStatus: params.emailStatus,
    emailError: '',
  };
}

export interface ManagedAgyInstance {
  term: pty.IPty;
  logPath: string;
  cleanBuffer: string;
  screen: TerminalScreen;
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
  private readonly audioEngine?: AudioEngineController;
  private readonly onUpdate?: () => void;

  constructor(
    repoRoot: string,
    workspaceDir: string,
    initialConfig: AppConfig,
    onUpdate?: () => void,
    audioEngine?: AudioEngineController
  ) {
    this.repoRoot = repoRoot;
    this.workspaceDir = workspaceDir;
    this.currentConfig = initialConfig;
    this.onUpdate = onUpdate;
    this.audioEngine = audioEngine;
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
    return await this.spawnAndBriefInstance(callerDisplay, undefined, undefined, {
      failOnBriefError: false,
    });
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
        () => gen !== this.warmGeneration || !this.desiredArmed,
        { failOnBriefError: true }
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
      if (this.pendingWarmTerm) {
        const pending = this.pendingWarmTerm;
        this.pendingWarmTerm = null;
        try {
          pending.kill();
        } catch {
          // ignore
        }
      }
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
    shouldAbort?: () => boolean,
    options?: { failOnBriefError?: boolean }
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

    if (this.audioEngine && cfg.audioRouting.enabled && cfg.audioRouting.autoBindAgy) {
      void this.audioEngine.bindAgyProcess(term.pid, { retries: 1 }).catch(() => {});
    }

    const inst: ManagedAgyInstance = {
      term,
      logPath,
      cleanBuffer: '',
      screen: new TerminalScreen(140, 36),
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
      inst.screen.write(chunk);
      const cleaned = stripAnsi(chunk);
      if (cleaned.trim().length > 0) {
        inst.cleanBuffer += cleaned;
      }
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

    const killAndThrow = (message: string): never => {
      if (!inst.exited) {
        try {
          term.kill();
        } catch {
          // ignore
        }
      }
      throw new Error(message);
    };

    const tStart = Date.now();
    while (
      !/auto\s*·\s*(Gemini|Claude|Orchestrator)/i.test(inst.cleanBuffer) &&
      !inst.cleanBuffer.includes('Google AI') &&
      Date.now() - tStart < 20000
    ) {
      if (shouldAbort?.()) {
        killAndThrow('预热已取消');
      }
      if (inst.exited) {
        throw new Error('agy.exe 在启动阶段意外退出');
      }
      await sleep(120);
    }
    await sleep(600);
    if (shouldAbort?.()) {
      killAndThrow('预热已取消');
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

    const logOffsetBeforeBrief = safeReadUtf8(logPath).length;
    await sendLine(term, renderedPreCallPrompt);

    const ackKeyword = cfg.ackKeyword.trim() || '我知道了';
    const tSeed = Date.now();
    let matchedAck = false;
    let actualAckReply = '';
    let briefError = '';

    while (Date.now() - tSeed < 20000) {
      if (shouldAbort?.()) {
        killAndThrow('预热已取消');
      }
      if (inst.exited) {
        throw new Error('agy.exe 在等待第 1 轮确认回复时退出');
      }

      const logContent = safeReadUtf8(logPath);
      const convId = extractConversationIdFromLog(logPath);
      if (convId) {
        const plannerResp = getLatestPlannerResponse(convId, 1);
        if (plannerResp) {
          matchedAck = true;
          actualAckReply = plannerResp.content?.trim() || ackKeyword;
          break;
        }
      }

      const execErr = detectExecutorErrorInLog(logContent, logOffsetBeforeBrief);
      if (execErr) {
        briefError = execErr;
        break;
      }

      // Only fall back to rendered screen inspection if conversationId never appeared after 4s
      if (!convId && Date.now() - tSeed >= 4000) {
        const replyLine = inst.screen
          .getLines()
          .find(
            (line) =>
              line.includes(ackKeyword) &&
              !line.includes('只回答') &&
              !line.includes('预播开场白') &&
              line.trim().length <= ackKeyword.length + 24
          );
        if (replyLine) {
          matchedAck = true;
          actualAckReply = replyLine.trim();
          break;
        }
      }

      await sleep(120);
    }
    await sleep(200);

    if (briefError) {
      if (options?.failOnBriefError) {
        killAndThrow(`预热第 1 轮交底失败：${briefError}`);
      }
      inst.ackReply = `（第 1 轮交底失败：${briefError}，直接进入语音模式）`;
    } else if (matchedAck) {
      inst.ackReply = actualAckReply || ackKeyword;
    } else {
      if (options?.failOnBriefError) {
        killAndThrow('预热第 1 轮等待确认回复超时（未检测到模型完成响应）');
      }
      inst.ackReply = '（第 1 轮确认超时，直接进入语音模式）';
    }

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
  private readonly callMode: 'phone' | 'simulation';
  private readonly audioEngine?: AudioEngineController;
  private readonly workspaceDir: string;
  private readonly greetingWavPath: string;
  private readonly audioBridgeExe: string;
  private wavPlayer: ChildProcess | null = null;
  private usingManagedEngine = false;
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
    callMode?: 'phone' | 'simulation';
    audioEngine?: AudioEngineController;
    repoRoot: string;
    workspaceDir: string;
    greetingWavPath: string;
  }) {
    this.callId = params.callId;
    this.callerDisplay = params.callerDisplay;
    this.startedAtMs = Date.now();
    this.inst = params.inst;
    this.cfg = params.cfg;
    this.callMode = params.callMode ?? 'simulation';
    this.audioEngine = params.audioEngine;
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
    if (this.usingManagedEngine && this.audioEngine) {
      this.audioEngine.setActiveGreetingListeners(null);
      void this.audioEngine.stopCallRoute().catch(() => {});
      this.usingManagedEngine = false;
    }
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

    const useManagedEngine = Boolean(
      this.audioEngine && this.cfg.audioRouting.enabled && process.platform === 'win32'
    );
    const speakerEchoGuard = this.callMode === 'simulation' && !this.cfg.fullDuplex;

    this.inst.onDataListeners.push((cleaned) => {
      const screenTel = parseLiveTelemetry(this.inst.screen.getText());
      const chunkTel =
        screenTel.voiceState && screenTel.callerAsr
          ? screenTel
          : parseLiveTelemetry(cleaned);
      const tel = {
        voiceState: screenTel.voiceState ?? chunkTel.voiceState,
        callerAsr: screenTel.callerAsr ?? chunkTel.callerAsr,
      };

      if (tel.voiceState && tel.voiceState !== this.lastVoiceState) {
        this.lastVoiceState = tel.voiceState;
        this.muted = tel.voiceState === 'muted';
        events.onVoiceStateChanged?.(tel.voiceState);
      }
      if (tel.callerAsr && tel.callerAsr !== this.lastAsr) {
        this.lastAsr = tel.callerAsr;
        // When testing on speakers with echo guard, ignore acoustic echo while greeting.wav is still playing
        const ignoreEchoDuringGreeting = useManagedEngine
          ? speakerEchoGuard && !this.wavFinished
          : !this.cfg.virtualOutputDevice && !this.wavFinished;
        if (ignoreEchoDuringGreeting) {
          return;
        }
        this.rawAsrSnippets.push(tel.callerAsr);
        events.onCallerAsr?.(tel.callerAsr);

        const allowBargeInStop = useManagedEngine
          ? (this.callMode === 'phone' || !speakerEchoGuard) && !this.wavFinished
          : Boolean(this.cfg.virtualOutputDevice) && !this.wavFinished && Boolean(this.wavPlayer);
        if (allowBargeInStop) {
          this.stopWavPlayback(false);
        }
      }
    });

    // 1. Start built-in resident WASAPI AudioEngine route & trigger 0ms RAM greeting playback
    if (useManagedEngine && this.audioEngine) {
      try {
        this.usingManagedEngine = true;
        this.audioEngine.setActiveGreetingListeners({
          onStarted: (latency) => {
            appendTimeline(
              this.inst,
              'voice_event',
              `来电接通并发动作 #1：内置 WASAPI 内存直发开场白 (${latency}ms 响起)`,
              `正在通过内置 AudioEngine (${this.callMode === 'phone' ? '真机双工模式' : '本机模拟模式'}) 播放 greeting.wav：「${this.cfg.greetingText}」`
            );
            events.onGreetingPlaybackStarted?.(latency);
          },
          onFinished: () => {
            this.onWavEnded(t0, events);
          },
        });

        await this.audioEngine.startCallRoute({
          mode: this.callMode,
          agyPid: this.inst.term.pid,
          speakerEchoGuard,
        });

        if (fs.existsSync(this.greetingWavPath)) {
          const playRes = await this.audioEngine.playGreeting(this.greetingWavPath);
          if (!playRes.playing) {
            this.wavFinished = true;
          }
        } else {
          this.wavFinished = true;
        }
      } catch (err) {
        console.warn(
          '⚠️ [ActiveCallSession] 内置 WASAPI AudioEngine 启动失败，降级到独立播放:',
          err instanceof Error ? err.message : String(err)
        );
        this.usingManagedEngine = false;
        this.audioEngine.setActiveGreetingListeners(null);
      }
    }

    // Legacy fallback: spawn standalone AudioBridge.exe play if managed engine disabled or failed
    if (!this.usingManagedEngine) {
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
      const screenText = this.inst.screen.getText();
      if (
        /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)listening(?=\s*·|\s+f6\b)/i.test(delta) ||
        /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)listening(?=\s*·|\s+f6\b)/i.test(screenText)
      ) {
        break;
      }
      await sleep(100);
    }

    // Ensure agy.exe is programmatically bound to isolated virtual endpoints via IAudioPolicyConfigFactory
    // once its WASAPI audio session has been initialized by /voice live.
    if (
      this.usingManagedEngine &&
      this.audioEngine &&
      this.cfg.audioRouting.autoBindAgy &&
      !this.inst.exited
    ) {
      void this.audioEngine
        .bindAgyProcess(this.inst.term.pid, { retries: 12, retryDelayMs: 350 })
        .catch(() => {});
    }

    // Set speaker-echo mute guard BEFORE awaiting sendLine to avoid race if WAV finishes mid-write
    const needTuiMuteGuard = this.usingManagedEngine
      ? speakerEchoGuard && !this.audioEngine?.getStatus().recommended.readyForPhoneRoute
      : !this.cfg.virtualOutputDevice;
    if (needTuiMuteGuard && !this.wavFinished && !this.inst.exited) {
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

  public stopWavPlayback(immediate = true): void {
    if (this.usingManagedEngine && this.audioEngine) {
      void this.audioEngine.stopGreeting(immediate).catch(() => {});
    }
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
    this.stopWavPlayback(true);
    if (this.usingManagedEngine && this.audioEngine) {
      this.audioEngine.setActiveGreetingListeners(null);
      await this.audioEngine.stopCallRoute().catch(() => {});
      this.usingManagedEngine = false;
    }
    const durationSec = Math.max(1, Math.round((Date.now() - this.startedAtMs) / 1000));
    const createdAt = new Date(this.startedAtMs).toISOString();
    const jsonRelPath = `call_logs/${this.callId}.json`;
    const jsonAbsPath = path.join(this.workspaceDir, jsonRelPath);

    this.inst.onDataListeners.length = 0;
    this.inst.onExitListeners.length = 0;

    let archiveFailureReason = '';
    const emailStatus: EmailDeliveryStatus = this.cfg.smtp.enabled ? 'pending' : 'skipped';

    try {
      if (!this.inst.exited) {
        this.inst.term.write('\x15');
        await sleep(100);
        if (!this.voiceAlreadyStopped) {
          appendTimeline(this.inst, 'cli', '挂断结束实时语音', '/voice stop');
          await sendLine(this.inst.term, '/voice stop');
          await sleep(700);
        } else {
          await sleep(300);
        }

        // Wait briefly for agy to flush voice_chats/<convId>.json and inject <voice_call_context>
        const convIdBeforeArchive = this.getConversationId();
        let preArchiveChats: VoiceChatSession[] = [];
        if (convIdBeforeArchive) {
          const settleStart = Date.now();
          while (Date.now() - settleStart < 2000 && !this.inst.exited) {
            preArchiveChats = readVoiceChatSessions(convIdBeforeArchive);
            const latestChat = preArchiveChats[preArchiveChats.length - 1];
            if (latestChat?.stoppedAt) {
              break;
            }
            await sleep(150);
          }
        }

        const asrFallback = formatVoiceChatForArchiveFallback(
          preArchiveChats,
          this.rawAsrSnippets
        );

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
        const logOffsetBeforeArchive = safeReadUtf8(this.inst.logPath).length;
        await sendLine(this.inst.term, archivePrompt);

        const archiveStart = Date.now();
        let errorDetectedAt = 0;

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

                const finalConvId = this.getConversationId();
                const finalVoiceChats = finalConvId ? readVoiceChatSessions(finalConvId) : [];
                const { transcript: voiceTranscript, callerUtterances } =
                  extractTranscriptFromVoiceChat(finalVoiceChats, this.cfg.greetingText);
                const parsedTranscript = Array.isArray(parsed.transcript) ? parsed.transcript : [];
                const effectiveTranscript =
                  parsedTranscript.length <= 1 && voiceTranscript.length > 1
                    ? voiceTranscript
                    : parsedTranscript;
                const effectiveAsr =
                  callerUtterances.length > 0
                    ? callerUtterances
                    : compactAsrPartials(this.rawAsrSnippets);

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
                  transcript: effectiveTranscript,
                  rawAsrSnippets: effectiveAsr,
                  emailStatus,
                  emailError: '',
                };
              } catch {
                // still writing
              }
            }
          }

          const execErr = detectExecutorErrorInLog(
            safeReadUtf8(this.inst.logPath),
            logOffsetBeforeArchive
          );
          if (execErr) {
            if (!errorDetectedAt) {
              errorDetectedAt = Date.now();
              archiveFailureReason = execErr;
            }
            if (Date.now() - errorDetectedAt >= 800) {
              appendTimeline(
                this.inst,
                'voice_event',
                'AI 归档请求失败，立即切换语音记录兜底归档',
                execErr
              );
              break;
            }
          }

          if (this.inst.exited) {
            break;
          }
          await sleep(250);
        }
      }
    } finally {
      await this.gracefulExit();
    }

    const finalConvId = this.getConversationId();
    const finalVoiceChats = finalConvId ? readVoiceChatSessions(finalConvId) : [];
    const fallbackRecord = buildFallbackCallRecord({
      callId: this.callId,
      createdAt,
      durationSec,
      callerDisplay: this.callerDisplay,
      greetingText: this.cfg.greetingText,
      rawAsrSnippets: this.rawAsrSnippets,
      voiceChats: finalVoiceChats,
      failureReason: archiveFailureReason || undefined,
      emailStatus,
    });

    // Best-effort write of fallback JSON artifact so call_logs/ stays consistent with SQLite
    try {
      if (!fs.existsSync(jsonAbsPath)) {
        fs.mkdirSync(path.dirname(jsonAbsPath), { recursive: true });
        fs.writeFileSync(
          jsonAbsPath,
          JSON.stringify(
            {
              callId: fallbackRecord.id,
              timestamp: fallbackRecord.createdAt,
              callerDisplay: fallbackRecord.callerDisplay,
              callerName: fallbackRecord.callerName,
              identity: fallbackRecord.identity,
              urgency: fallbackRecord.urgency,
              summary: fallbackRecord.summary,
              details: fallbackRecord.details,
              callerContact: fallbackRecord.callerContact,
              wechatGuided: fallbackRecord.wechatGuided,
              transcript: fallbackRecord.transcript,
            },
            null,
            2
          ) + '\n',
          'utf8'
        );
      }
    } catch {
      // ignore fallback JSON write failure
    }

    return fallbackRecord;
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

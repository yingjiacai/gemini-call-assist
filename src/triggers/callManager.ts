import path from 'node:path';
import type { ConfigStore, AppConfig } from '../config/schema.ts';
import { syncIsolatedWorkspace } from '../config/rulesGenerator.ts';
import type { CallDatabase, CallRecord } from '../db/store.ts';
import { GreetingBaker, type GreetingStatus } from '../agy/greetingBaker.ts';
import {
  AgyWarmPool,
  ActiveCallSession,
  type ContextTimelineEntry,
  type WarmStatus,
} from '../agy/adapter.ts';
import { compactAsrPartials, type LiveVoiceState } from '../agy/ansiParser.ts';
import { PowerGuard } from './powerGuard.ts';
import type { ExternalCallTriggerHooks, PhoneLinkStatus } from './types.ts';
import { sendCallSummaryEmail } from '../notify/emailNotifier.ts';
import {
  AudioEngineController,
  type AudioEngineSnapshot,
} from '../audio/audioEngineController.ts';

export type AssistantSystemState = 'OFF' | 'ARMED' | 'IN_CALL' | 'SUMMARIZING';

export interface LiveCallSnapshot {
  callId: string;
  callerDisplay: string;
  startedAtMs: number;
  voiceState: LiveVoiceState | 'playing_greeting';
  greetingPlaying: boolean;
  muted: boolean;
  latestAsr: string;
  asrHistory: string[];
  timeline: ContextTimelineEntry[];
}

export interface SystemSnapshot {
  state: AssistantSystemState;
  warmPool: {
    status: WarmStatus;
    error: string;
    ackReply: string;
    timeline: ContextTimelineEntry[];
  };
  powerGuardActive: boolean;
  phoneLink: PhoneLinkStatus;
  audioEngine: AudioEngineSnapshot;
  greeting: GreetingStatus;
  activeCall: LiveCallSnapshot | null;
}

export class CallManager {
  private readonly configStore: ConfigStore;
  private readonly db: CallDatabase;
  private readonly audioEngine: AudioEngineController;
  private readonly baker: GreetingBaker;
  private readonly warmPool: AgyWarmPool;
  private readonly powerGuard: PowerGuard;
  private readonly workspaceDir: string;
  private readonly broadcast: (event: string, payload: unknown) => void;
  private triggerHooks: ExternalCallTriggerHooks;

  private state: AssistantSystemState = 'OFF';
  private activeSession: ActiveCallSession | null = null;
  private activeCallSnapshot: LiveCallSnapshot | null = null;
  private callWatchdogTimer: NodeJS.Timeout | null = null;
  private hangupPromise: Promise<CallRecord | null> | null = null;
  private returnArmedAfterCall = false;
  private startingCallAborted = false;

  constructor(params: {
    repoRoot: string;
    runtimeDir: string;
    workspaceDir: string;
    configStore: ConfigStore;
    db: CallDatabase;
    broadcast: (event: string, payload: unknown) => void;
    triggerHooks?: ExternalCallTriggerHooks;
  }) {
    this.configStore = params.configStore;
    this.db = params.db;
    this.workspaceDir = params.workspaceDir;
    this.broadcast = params.broadcast;
    this.triggerHooks = params.triggerHooks ?? {};

    const cfg = this.configStore.get();
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);

    const audioBridgeExe = path.join(params.runtimeDir, 'bin', 'audio-bridge', 'AudioBridge.exe');
    this.powerGuard = new PowerGuard(audioBridgeExe);
    this.audioEngine = new AudioEngineController({
      repoRoot: params.repoRoot,
      runtimeDir: params.runtimeDir,
      initialConfig: cfg.audioRouting,
      callbacks: {
        onStatusChanged: () => this.emitStatus(),
        onLevels: (levels) => this.broadcast('audio_levels', levels),
      },
    });

    this.baker = new GreetingBaker(
      params.repoRoot,
      params.runtimeDir,
      params.workspaceDir,
      this.audioEngine
    );
    this.warmPool = new AgyWarmPool(
      params.repoRoot,
      params.workspaceDir,
      cfg,
      () => this.emitStatus(),
      this.audioEngine
    );

    this.audioEngine.start();
  }

  public getState(): AssistantSystemState {
    return this.state;
  }

  public setTriggerHooks(hooks: ExternalCallTriggerHooks): void {
    this.triggerHooks = hooks;
    this.emitStatus();
  }

  public notifyExternalStatusChanged(): void {
    this.emitStatus();
  }

  public getSnapshot(): SystemSnapshot {
    const cfg = this.configStore.get();
    const phoneLink: PhoneLinkStatus = this.triggerHooks.getExternalStatus?.() ?? {
      state: 'disabled',
      detail: '未挂载 Phone Link 监听',
      incomingCaller: '',
      activeCallMode: '',
      autoAnswerEnabled: cfg.phoneLinkEnabled,
      autoAnswerDelaySeconds: cfg.autoAnswerDelaySeconds,
    };
    return {
      state: this.state,
      warmPool: this.warmPool.getStatus(),
      powerGuardActive: this.powerGuard.isActive(),
      phoneLink,
      audioEngine: this.audioEngine.getStatus(),
      greeting: this.baker.getStatus(cfg),
      activeCall: this.activeCallSnapshot ? structuredClone(this.activeCallSnapshot) : null,
    };
  }

  public getBaker(): GreetingBaker {
    return this.baker;
  }

  public getAudioEngine(): AudioEngineController {
    return this.audioEngine;
  }

  public onConfigUpdated(cfg: AppConfig): void {
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);
    this.warmPool.updateConfig(cfg);
    void this.audioEngine.updateConfig(cfg.audioRouting).catch(() => {});
    this.triggerHooks.onConfigUpdated?.({
      phoneLinkEnabled: cfg.phoneLinkEnabled,
      autoAnswerDelaySeconds: cfg.autoAnswerDelaySeconds,
    });
    this.emitStatus();
  }

  public setArmed(armed: boolean): SystemSnapshot {
    if (this.state === 'IN_CALL' || this.state === 'SUMMARIZING') {
      throw new Error('当前正在通话或归档中，请先挂断当前通话再切换总开关');
    }

    const cfg = this.configStore.get();
    if (armed) {
      syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);
      this.state = 'ARMED';
      this.powerGuard.acquire();
      this.warmPool.setArmed(true);
      if (cfg.audioRouting.enabled && cfg.audioRouting.takeoverPolicy === 'when_armed') {
        void this.audioEngine.takeoverDefaultsForPhone().catch((err: unknown) => {
          console.warn(
            '⚠️ [CallManager] ARMED 自动接管默认声卡失败:',
            err instanceof Error ? err.message : String(err)
          );
        });
      }
    } else {
      this.state = 'OFF';
      this.warmPool.setArmed(false);
      this.powerGuard.release();
      if (this.audioEngine.getStatus().defaultsTakenOver) {
        void this.audioEngine.restoreDefaults().catch(() => {});
      }
    }

    this.triggerHooks.onSystemStateChanged?.(this.state);
    this.emitStatus();
    return this.getSnapshot();
  }

  public async prepareForExternalCallAnswer(_callerDisplay: string): Promise<void> {
    const cfg = this.configStore.get();
    if (
      cfg.audioRouting.enabled &&
      (cfg.audioRouting.takeoverPolicy === 'on_call' || cfg.audioRouting.takeoverPolicy === 'when_armed')
    ) {
      await this.audioEngine.takeoverDefaultsForPhone();
    }
  }

  public async abortExternalCallAnswer(): Promise<void> {
    const cfg = this.configStore.get();
    if (
      this.state !== 'IN_CALL' &&
      this.audioEngine.getStatus().defaultsTakenOver &&
      cfg.audioRouting.takeoverPolicy === 'on_call'
    ) {
      await this.audioEngine.restoreDefaults();
    }
  }

  public async bakeGreeting(): Promise<GreetingStatus> {
    if (this.state === 'IN_CALL' || this.state === 'SUMMARIZING') {
      throw new Error('通话进行中无法录制开场白');
    }
    const cfg = this.configStore.get();
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);

    const status = await this.baker.bake(
      {
        greetingText: cfg.greetingText,
        bakePromptTemplate: cfg.bakePromptTemplate,
        model: cfg.model,
        voicePersona: cfg.voicePersona,
        voiceSpeed: cfg.voiceSpeed,
      },
      (ev) => {
        this.broadcast('bake_progress', ev);
        this.emitStatus();
      }
    );
    this.emitStatus();
    return status;
  }

  public trimGreeting(params: {
    startSec?: number;
    endSec?: number;
    outputSpeed?: number;
    resetToRaw?: boolean;
  }): GreetingStatus {
    if (typeof params.outputSpeed === 'number' && Number.isFinite(params.outputSpeed)) {
      this.configStore.update({ voiceSpeed: params.outputSpeed });
    }
    const cfg = this.configStore.get();
    const status = this.baker.applyTrim(params, cfg);
    this.emitStatus();
    return status;
  }

  public getActiveConversationId(): string {
    return this.activeSession?.getConversationId() || this.warmPool.getActiveConversationId();
  }

  public async resendCallEmail(callId: string): Promise<CallRecord> {
    const record = this.db.get(callId);
    if (!record) {
      throw new Error('未找到对应的通话记录');
    }
    const cfg = this.configStore.get();
    if (!cfg.smtp.host || !cfg.smtp.user || !cfg.smtp.pass || !cfg.smtp.to) {
      throw new Error('请先完善并保存 SMTP 邮件配置');
    }
    this.db.updateEmailStatus(callId, 'pending', '');
    const pendingRec = this.db.get(callId);
    if (pendingRec) {
      this.broadcast('call_updated', pendingRec);
    }

    try {
      await sendCallSummaryEmail({ ...cfg.smtp, enabled: true }, record, 1);
      this.db.updateEmailStatus(callId, 'sent', '');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateEmailStatus(callId, 'failed', msg);
      const failedRec = this.db.get(callId);
      if (failedRec) {
        this.broadcast('call_updated', failedRec);
      }
      throw new Error(`重发失败：${msg}`);
    }

    const updated = this.db.get(callId) ?? record;
    this.broadcast('call_updated', updated);
    return updated;
  }

  public async startIncomingCall(
    callerDisplay: string,
    allowWhenOff = false,
    callMode: 'phone' | 'simulation' = allowWhenOff ? 'simulation' : 'phone'
  ): Promise<void> {
    if (this.state === 'IN_CALL' || this.state === 'SUMMARIZING') {
      throw new Error('已有正在进行的通话');
    }
    if (this.state === 'OFF' && !allowWhenOff) {
      return;
    }
    if (this.baker.isBaking()) {
      throw new Error('正在录制开场白，请等待录制完成后再试');
    }

    const wasArmed = this.state === 'ARMED';
    this.returnArmedAfterCall = wasArmed;
    this.startingCallAborted = false;

    const cfg = this.configStore.get();
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);

    const callId = `call-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const cleanCaller = callerDisplay.trim() || '未知来电';

    this.state = 'IN_CALL';
    this.activeCallSnapshot = {
      callId,
      callerDisplay: cleanCaller,
      startedAtMs: Date.now(),
      voiceState: 'playing_greeting',
      greetingPlaying: true,
      muted: false,
      latestAsr: '',
      asrHistory: [],
      timeline: [],
    };
    this.emitStatus();

    try {
      const inst = await this.warmPool.acquireSession(cleanCaller);
      if (this.startingCallAborted) {
        try {
          inst.term.kill();
        } catch {
          // ignore
        }
        this.activeSession = null;
        this.activeCallSnapshot = null;
        this.state = wasArmed ? 'ARMED' : 'OFF';
        if (wasArmed) {
          this.warmPool.triggerReplenishIfArmed();
        }
        this.emitStatus();
        return;
      }

      this.activeSession = new ActiveCallSession({
        callId,
        callerDisplay: cleanCaller,
        inst,
        cfg,
        callMode,
        audioEngine: this.audioEngine,
        repoRoot: this.warmPool.getRepoRoot(),
        workspaceDir: this.workspaceDir,
        greetingWavPath: this.baker.getWavPath(),
      });
      this.activeCallSnapshot.timeline = this.activeSession.getTimeline();
      this.emitStatus();

      this.callWatchdogTimer = setTimeout(() => {
        void this.hangupCurrentCall();
      }, cfg.maxCallDurationSeconds * 1000);

      await this.activeSession.startZeroColdStart({
        onGreetingPlaybackStarted: (ms) => {
          if (this.activeCallSnapshot && this.activeSession) {
            this.activeCallSnapshot.greetingPlaying = true;
            this.activeCallSnapshot.voiceState = 'playing_greeting';
            this.activeCallSnapshot.timeline = this.activeSession.getTimeline();
            this.broadcast('call_event', { type: 'greeting_started', latencyMs: ms });
            this.emitStatus();
          }
        },
        onGreetingPlaybackFinished: (ms) => {
          if (this.activeCallSnapshot && this.activeSession) {
            this.activeCallSnapshot.greetingPlaying = false;
            if (this.activeCallSnapshot.voiceState === 'playing_greeting') {
              this.activeCallSnapshot.voiceState = 'listening';
            }
            this.activeCallSnapshot.muted = false;
            this.activeCallSnapshot.timeline = this.activeSession.getTimeline();
            this.broadcast('call_event', { type: 'greeting_finished', elapsedMs: ms });
            this.emitStatus();
          }
        },
        onVoiceStateChanged: (vState) => {
          if (this.activeCallSnapshot) {
            if (!this.activeCallSnapshot.greetingPlaying) {
              this.activeCallSnapshot.voiceState = vState;
            }
            this.activeCallSnapshot.muted = vState === 'muted';
            this.emitStatus();
          }
        },
        onCallerAsr: (text) => {
          if (this.activeCallSnapshot) {
            this.activeCallSnapshot.latestAsr = text;
            this.activeCallSnapshot.asrHistory = compactAsrPartials([
              ...this.activeCallSnapshot.asrHistory,
              text,
            ]);
            this.broadcast('call_asr', { callId, text });
            this.emitStatus();
          }
        },
        onTimelineUpdated: (entries) => {
          if (this.activeCallSnapshot) {
            this.activeCallSnapshot.timeline = entries;
            this.emitStatus();
          }
        },
        onVoiceSessionEnded: (reason) => {
          if (this.state === 'IN_CALL' && !this.hangupPromise) {
            console.log(
              `🤖 [CallManager] AI 主动结束了实时语音 (end_reason=${reason})，正在同步挂断电话并归档...`
            );
            void this.hangupCurrentCall();
          }
        },
        onSessionExited: (exitCode) => {
          if (this.state === 'IN_CALL' && !this.hangupPromise) {
            console.warn(`⚠️ 通话期间 agy.exe 意外退出 (code=${exitCode})，正在自动兜底归档并恢复...`);
            void this.hangupCurrentCall();
          }
        },
      });
    } catch (err) {
      this.clearWatchdog();
      if (this.activeSession) {
        this.activeSession.forceKill();
      }
      this.activeSession = null;
      this.activeCallSnapshot = null;
      this.state = wasArmed ? 'ARMED' : 'OFF';
      if (wasArmed) {
        this.warmPool.triggerReplenishIfArmed();
      }
      await this.audioEngine.stopCallRoute().catch(() => {});
      if (
        this.audioEngine.getStatus().defaultsTakenOver &&
        (cfg.audioRouting.takeoverPolicy === 'on_call' || !wasArmed)
      ) {
        await this.audioEngine.restoreDefaults().catch(() => {});
      }
      this.emitStatus();
      throw err;
    }
  }

  public toggleMute(): boolean {
    if (!this.activeSession || !this.activeCallSnapshot) {
      throw new Error('当前无进行中的通话');
    }
    const muted = this.activeSession.toggleMute();
    this.activeCallSnapshot.muted = muted;
    this.activeCallSnapshot.timeline = this.activeSession.getTimeline();
    this.emitStatus();
    return muted;
  }

  public async injectPrompt(text: string): Promise<void> {
    if (!this.activeSession || !this.activeCallSnapshot) {
      throw new Error('当前无进行中的通话');
    }
    await this.activeSession.injectLivePrompt(text);
    this.activeCallSnapshot.timeline = this.activeSession.getTimeline();
    this.emitStatus();
  }

  public async hangupCurrentCall(): Promise<CallRecord | null> {
    if (this.hangupPromise) {
      return await this.hangupPromise;
    }
    if (!this.activeSession) {
      if (this.state === 'IN_CALL') {
        this.startingCallAborted = true;
      }
      return null;
    }

    const session = this.activeSession;
    const returnArmed = this.returnArmedAfterCall;
    this.clearWatchdog();
    this.state = 'SUMMARIZING';
    this.emitStatus();

    try {
      await this.triggerHooks.onRequestExternalHangup?.();
    } catch {
      // External hangup hook failure must never block archiving
    }

    this.hangupPromise = (async () => {
      try {
        const record = await session.hangupAndSummarize();
        this.db.insert(record);
        this.broadcast('call_archived', record);

        const cfg = this.configStore.get();
        if (cfg.smtp.enabled) {
          void sendCallSummaryEmail(cfg.smtp, record)
            .then(() => {
              this.db.updateEmailStatus(record.id, 'sent');
              const updated = this.db.get(record.id);
              if (updated) {
                this.broadcast('call_updated', updated);
              }
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              this.db.updateEmailStatus(record.id, 'failed', msg);
              const updated = this.db.get(record.id);
              if (updated) {
                this.broadcast('call_updated', updated);
              }
            });
        }
        return record;
      } finally {
        await this.audioEngine.stopCallRoute().catch(() => {});
        const cfgNow = this.configStore.get();
        if (
          this.audioEngine.getStatus().defaultsTakenOver &&
          (cfgNow.audioRouting.takeoverPolicy === 'on_call' || !returnArmed)
        ) {
          await this.audioEngine.restoreDefaults().catch(() => {});
        }
        this.activeSession = null;
        this.activeCallSnapshot = null;
        this.hangupPromise = null;
        this.state = returnArmed ? 'ARMED' : 'OFF';
        this.triggerHooks.onSystemStateChanged?.(this.state);
        if (returnArmed) {
          this.warmPool.triggerReplenishIfArmed();
        }
        this.emitStatus();
      }
    })();

    return await this.hangupPromise;
  }

  public shutdown(): void {
    this.clearWatchdog();
    this.startingCallAborted = true;
    if (this.activeSession) {
      this.activeSession.forceKill();
      this.activeSession = null;
    }
    this.warmPool.shutdown();
    this.audioEngine.shutdown();
    this.powerGuard.release();
  }

  private clearWatchdog(): void {
    if (this.callWatchdogTimer) {
      clearTimeout(this.callWatchdogTimer);
      this.callWatchdogTimer = null;
    }
  }

  private emitStatus(): void {
    this.broadcast('status', this.getSnapshot());
  }
}

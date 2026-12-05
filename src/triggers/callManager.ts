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
import { sendCallSummaryEmail } from '../notify/emailNotifier.ts';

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
  greeting: GreetingStatus;
  activeCall: LiveCallSnapshot | null;
}

export class CallManager {
  private readonly configStore: ConfigStore;
  private readonly db: CallDatabase;
  private readonly baker: GreetingBaker;
  private readonly warmPool: AgyWarmPool;
  private readonly powerGuard = new PowerGuard();
  private readonly workspaceDir: string;
  private readonly broadcast: (event: string, payload: unknown) => void;

  private state: AssistantSystemState = 'OFF';
  private activeSession: ActiveCallSession | null = null;
  private activeCallSnapshot: LiveCallSnapshot | null = null;
  private callWatchdogTimer: NodeJS.Timeout | null = null;
  private hangupPromise: Promise<CallRecord> | null = null;

  constructor(params: {
    repoRoot: string;
    runtimeDir: string;
    workspaceDir: string;
    configStore: ConfigStore;
    db: CallDatabase;
    broadcast: (event: string, payload: unknown) => void;
  }) {
    this.configStore = params.configStore;
    this.db = params.db;
    this.workspaceDir = params.workspaceDir;
    this.broadcast = params.broadcast;

    const cfg = this.configStore.get();
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);

    this.baker = new GreetingBaker(params.repoRoot, params.runtimeDir, params.workspaceDir);
    this.warmPool = new AgyWarmPool(params.repoRoot, params.workspaceDir, cfg, () =>
      this.emitStatus()
    );
  }

  public getSnapshot(): SystemSnapshot {
    const cfg = this.configStore.get();
    return {
      state: this.state,
      warmPool: this.warmPool.getStatus(),
      powerGuardActive: this.powerGuard.isActive(),
      greeting: this.baker.getStatus(cfg),
      activeCall: this.activeCallSnapshot ? structuredClone(this.activeCallSnapshot) : null,
    };
  }

  public getBaker(): GreetingBaker {
    return this.baker;
  }

  public onConfigUpdated(cfg: AppConfig): void {
    syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);
    this.warmPool.updateConfig(cfg);
    this.emitStatus();
  }

  public setArmed(armed: boolean): SystemSnapshot {
    if (this.state === 'IN_CALL' || this.state === 'SUMMARIZING') {
      throw new Error('当前正在通话或归档中，请先挂断当前通话再切换总开关');
    }

    if (armed) {
      const cfg = this.configStore.get();
      syncIsolatedWorkspace(this.workspaceDir, cfg.workspaceAgentsMd);
      this.state = 'ARMED';
      this.powerGuard.acquire();
      this.warmPool.setArmed(true);
    } else {
      this.state = 'OFF';
      this.warmPool.setArmed(false);
      this.powerGuard.release();
    }

    this.emitStatus();
    return this.getSnapshot();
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
    return this.warmPool.getActiveConversationId();
  }

  public async startIncomingCall(callerDisplay: string, allowWhenOff = false): Promise<void> {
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
      this.activeSession = new ActiveCallSession({
        callId,
        callerDisplay: cleanCaller,
        inst,
        cfg,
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
      });

      (this.activeSession as unknown as { _returnArmed: boolean })._returnArmed = wasArmed;
    } catch (err) {
      this.clearWatchdog();
      this.activeSession = null;
      this.activeCallSnapshot = null;
      this.state = wasArmed ? 'ARMED' : 'OFF';
      if (wasArmed) {
        this.warmPool.triggerReplenishIfArmed();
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
      return null;
    }

    const session = this.activeSession;
    const returnArmed = Boolean(
      (session as unknown as { _returnArmed?: boolean })._returnArmed ?? true
    );
    this.clearWatchdog();
    this.state = 'SUMMARIZING';
    this.emitStatus();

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
        this.activeSession = null;
        this.activeCallSnapshot = null;
        this.hangupPromise = null;
        this.state = returnArmed ? 'ARMED' : 'OFF';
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
    if (this.activeSession) {
      this.activeSession.stopWavPlayback();
    }
    this.warmPool.shutdown();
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

import { spawn, type ChildProcess } from 'node:child_process';
import { ensureAudioBridgeExe } from '../agy/greetingBaker.ts';
import type { AppConfig } from '../config/schema.ts';
import type { PhoneLinkStatus, PhoneLinkWatcherState } from './types.ts';

export type PhoneLinkWatcherEvent =
  | { event: 'ready'; topWindows: number; eventHook?: boolean }
  | { event: 'unavailable'; reason: string; detail?: string }
  | { event: 'incoming_ring'; caller: string; sender?: string; attribution?: string; acceptLabel?: string }
  | { event: 'incoming_cleared' }
  | { event: 'answer_result'; ok: boolean; caller?: string; acceptLabel?: string; error?: string }
  | { event: 'call_active'; caller?: string; mode?: string }
  | { event: 'call_ended' }
  | { event: 'hangup_result'; ok: boolean; detail?: string; error?: string };

export function parsePhoneLinkWatcherEvent(line: string): PhoneLinkWatcherEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as { event?: unknown };
    if (typeof parsed.event !== 'string') {
      return null;
    }
    return parsed as PhoneLinkWatcherEvent;
  } catch {
    return null;
  }
}

export interface PhoneLinkControllerCallbacks {
  getSystemState: () => 'OFF' | 'ARMED' | 'IN_CALL' | 'SUMMARIZING';
  onBeforeAnswerCall?: (callerDisplay: string) => Promise<void> | void;
  onAnswerAborted?: () => Promise<void> | void;
  onCallAnswered: (callerDisplay: string) => Promise<void>;
  onRemoteCallEnded: () => Promise<void>;
  onStatusChanged: () => void;
}

/**
 * Monitors Windows 11 Phone Link incoming call toasts (ShellExperienceHost / PriorityToastView)
 * and active call windows (PhoneExperienceHost / MiniEndButton) via AudioBridge.exe UIA3 daemon.
 *
 * Strict Phase 1/3 safety guarantee:
 * - In OFF mode: passive observation only, NEVER clicks Accept or interrupts user calls.
 * - In ARMED mode: waits `autoAnswerDelaySeconds` after incoming ring, invokes `Accept on PC`,
 *   waits briefly for Bluetooth HFP SCO audio setup, then starts the zero-cold-start AI session.
 * - On remote hangup (call window disappears): immediately triggers CallManager hangup + archive.
 * - On local hangup / watchdog timeout: invokes `MiniEndButton` to hang up Phone Link cleanly.
 */
export class PhoneLinkController {
  private readonly repoRoot: string;
  private readonly callbacks: PhoneLinkControllerCallbacks;
  private enabled: boolean;
  private autoAnswerDelaySeconds: number;

  private proc: ChildProcess | null = null;
  private stdoutBuf = '';
  private stopped = false;
  private restartCount = 0;
  private restartTimer: NodeJS.Timeout | null = null;

  private watcherState: PhoneLinkWatcherState = 'disabled';
  private detail = '未启用';
  private incomingCaller = '';
  private activeCallMode = '';

  private autoAnswerTimer: NodeJS.Timeout | null = null;
  private startCallFallbackTimer: NodeJS.Timeout | null = null;
  private scoSettleTimer: NodeJS.Timeout | null = null;

  private managingCurrentCall = false;
  private pendingAnswerCaller = '';
  private callStartedForCurrentAnswer = false;

  constructor(params: {
    repoRoot: string;
    initialConfig: Pick<AppConfig, 'phoneLinkEnabled' | 'autoAnswerDelaySeconds'>;
    callbacks: PhoneLinkControllerCallbacks;
  }) {
    this.repoRoot = params.repoRoot;
    this.callbacks = params.callbacks;
    this.enabled = params.initialConfig.phoneLinkEnabled;
    this.autoAnswerDelaySeconds = params.initialConfig.autoAnswerDelaySeconds;
  }

  public getStatus(): PhoneLinkStatus {
    return {
      state: this.watcherState,
      detail: this.detail,
      incomingCaller: this.incomingCaller,
      activeCallMode: this.activeCallMode,
      autoAnswerEnabled: this.enabled,
      autoAnswerDelaySeconds: this.autoAnswerDelaySeconds,
    };
  }

  public start(): void {
    this.stopped = false;
    if (process.platform !== 'win32') {
      this.setStatus('unavailable', '仅支持 Windows 11 原生运行');
      return;
    }
    if (!this.enabled) {
      this.setStatus('disabled', '已在配置中关闭 Phone Link 自动接听');
      return;
    }
    this.spawnWatcher();
  }

  public updateConfig(cfg: Pick<AppConfig, 'phoneLinkEnabled' | 'autoAnswerDelaySeconds'>): void {
    const prevEnabled = this.enabled;
    this.enabled = cfg.phoneLinkEnabled;
    this.autoAnswerDelaySeconds = cfg.autoAnswerDelaySeconds;

    if (!this.enabled) {
      this.cancelPendingAnswer();
      this.stopWatcherProcess();
      this.setStatus('disabled', '已在配置中关闭 Phone Link 自动接听');
      return;
    }

    if (!prevEnabled || (!this.proc && this.watcherState !== 'unavailable')) {
      this.restartCount = 0;
      this.spawnWatcher();
    } else {
      this.callbacks.onStatusChanged();
    }
  }

  public onSystemStateChanged(state: 'OFF' | 'ARMED' | 'IN_CALL' | 'SUMMARIZING'): void {
    if (state === 'OFF') {
      this.cancelPendingAnswer();
      if (this.watcherState === 'ringing' || this.watcherState === 'answering') {
        this.incomingCaller = '';
        this.setStatus('watching', 'UIA3 监听中（当前 OFF 模式，绝不自动接听）');
      } else if (this.watcherState === 'watching') {
        this.setStatus('watching', 'UIA3 监听中（当前 OFF 模式，绝不自动接听）');
      }
    } else if (state === 'ARMED' && this.watcherState === 'watching') {
      this.setStatus(
        'watching',
        `UIA3 监听中（ARMED 已布防，来电 ${this.autoAnswerDelaySeconds}s 后自动接听）`
      );
    }
  }

  public hangupExternalCall(): void {
    if (!this.managingCurrentCall) {
      return;
    }
    this.clearCallTracking();
    this.sendCommand('hangup');
  }

  public shutdown(): void {
    this.stopped = true;
    this.clearAllTimers();
    this.stopWatcherProcess();
  }

  private spawnWatcher(): void {
    if (this.stopped || this.proc || process.platform !== 'win32') {
      return;
    }
    this.clearRestartTimer();

    let exePath: string;
    try {
      exePath = ensureAudioBridgeExe(this.repoRoot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus('error', `AudioBridge 不可用: ${msg}`);
      return;
    }

    this.setStatus('starting', '正在启动 UIA3 Phone Link 监听守护...');
    const child = spawn(exePath, ['phone-link-watch', '--poll-ms', '350'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this.stdoutBuf = '';

    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const ev = parsePhoneLinkWatcherEvent(line);
        if (ev) {
          this.handleWatcherEvent(ev);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        console.warn(`[PhoneLinkWatcher stderr] ${msg}`);
      }
    });

    child.on('error', (err) => {
      if (this.proc === child) {
        this.proc = null;
      }
      this.setStatus('error', `启动 UIA3 守护失败: ${err.message}`);
      this.scheduleRestart();
    });

    child.on('exit', (code) => {
      if (this.proc === child) {
        this.proc = null;
      }
      if (this.stopped || !this.enabled || this.watcherState === 'unavailable') {
        return;
      }
      this.setStatus('error', `Phone Link 守护进程意外退出 (code=${code ?? 'null'})`);
      this.scheduleRestart();
    });
  }

  private stopWatcherProcess(): void {
    this.clearRestartTimer();
    if (this.proc) {
      const target = this.proc;
      this.proc = null;
      try {
        target.stdin?.end('stop\n');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!target.killed && target.exitCode === null) {
          try {
            target.kill();
          } catch {
            // ignore
          }
        }
      }, 400).unref();
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || !this.enabled || this.restartCount >= 5) {
      return;
    }
    this.restartCount++;
    const delayMs = 3000 * this.restartCount;
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnWatcher();
    }, delayMs);
    this.restartTimer.unref();
  }

  private sendCommand(cmd: 'accept' | 'hangup' | 'stop'): void {
    if (this.proc?.stdin && !this.proc.killed) {
      try {
        this.proc.stdin.write(`${cmd}\n`);
      } catch {
        // ignore broken pipe
      }
    }
  }

  private handleWatcherEvent(ev: PhoneLinkWatcherEvent): void {
    switch (ev.event) {
      case 'ready': {
        this.restartCount = 0;
        const armed = this.callbacks.getSystemState() === 'ARMED';
        this.setStatus(
          'watching',
          armed
            ? `UIA3 监听中（ARMED 已布防，来电 ${this.autoAnswerDelaySeconds}s 后自动接听）`
            : 'UIA3 监听中（当前 OFF 模式，绝不自动接听）'
        );
        break;
      }

      case 'unavailable': {
        this.setStatus(
          'unavailable',
          ev.detail || '当前终端处于无桌面可见会话，请在本机桌面终端启动服务以启用 Phone Link 自动接听'
        );
        break;
      }

      case 'incoming_ring': {
        const caller = ev.caller?.trim() || '未知来电';
        this.incomingCaller = caller;
        const sysState = this.callbacks.getSystemState();

        if (!this.enabled || sysState !== 'ARMED' || this.managingCurrentCall) {
          this.setStatus(
            'ringing',
            `来电响铃：${caller}（当前为 ${sysState}，不自动接听）`
          );
          return;
        }

        const delaySec = this.autoAnswerDelaySeconds;
        this.setStatus(
          'ringing',
          `来电响铃：${caller}，将在 ${delaySec}s 后自动点击「${ev.acceptLabel || 'Accept on PC'}」`
        );
        console.log(`📞 [PhoneLink] 监测到来电「${caller}」，将在 ${delaySec}s 后自动接听...`);

        this.cancelPendingAnswer();
        this.autoAnswerTimer = setTimeout(() => {
          this.autoAnswerTimer = null;
          if (
            !this.enabled ||
            this.callbacks.getSystemState() !== 'ARMED' ||
            this.managingCurrentCall
          ) {
            return;
          }
          this.pendingAnswerCaller = caller;
          this.setStatus('answering', `正在自动切入声卡并点击 Accept on PC 接听「${caller}」...`);
          void Promise.resolve(this.callbacks.onBeforeAnswerCall?.(caller))
            .catch((err: unknown) => {
              console.warn(
                '⚠️ [PhoneLink] 接听前自动切换声卡异常:',
                err instanceof Error ? err.message : String(err)
              );
            })
            .finally(() => {
              if (
                !this.enabled ||
                this.callbacks.getSystemState() !== 'ARMED' ||
                this.managingCurrentCall ||
                this.pendingAnswerCaller !== caller
              ) {
                void this.callbacks.onAnswerAborted?.();
                return;
              }
              this.sendCommand('accept');
            });
        }, Math.round(delaySec * 1000));
        break;
      }

      case 'incoming_cleared': {
        this.cancelPendingAnswer();
        if (!this.managingCurrentCall && !this.pendingAnswerCaller) {
          this.incomingCaller = '';
          this.restoreWatchingStatus();
        }
        break;
      }

      case 'answer_result': {
        if (!ev.ok) {
          console.warn(`⚠️ [PhoneLink] 自动点击接听失败: ${ev.error || '未知原因'}`);
          this.clearCallTracking();
          this.incomingCaller = '';
          void this.callbacks.onAnswerAborted?.();
          this.setStatus('watching', `上次接听未命中（${ev.error || '弹窗已消失'}），继续监听`);
          return;
        }

        const caller = ev.caller?.trim() || this.pendingAnswerCaller || this.incomingCaller || '未知来电';
        this.pendingAnswerCaller = caller;
        this.managingCurrentCall = true;
        this.callStartedForCurrentAnswer = false;
        this.setStatus('in_call', `已点击接听「${caller}」，等待蓝牙音频通道就绪...`);
        console.log(`✅ [PhoneLink] 已点击「${ev.acceptLabel || 'Accept on PC'}」，准备接管通话（${caller}）`);

        // Fallback trigger if Call on PC window takes longer than expected
        this.clearStartTimers();
        this.startCallFallbackTimer = setTimeout(() => {
          this.startCallFallbackTimer = null;
          this.triggerManagedCallStart(caller);
        }, 1800);
        break;
      }

      case 'call_active': {
        const mode = ev.mode || 'Call on PC';
        this.activeCallMode = mode;
        const activeCaller =
          ev.caller?.trim() || this.pendingAnswerCaller || this.incomingCaller || '未知来电';

        if (this.managingCurrentCall) {
          this.setStatus('in_call', `真实通话中（${activeCaller} · ${mode}）`);
          if (!this.callStartedForCurrentAnswer && !this.scoSettleTimer) {
            if (this.startCallFallbackTimer) {
              clearTimeout(this.startCallFallbackTimer);
              this.startCallFallbackTimer = null;
            }
            // Wait ~350ms for Bluetooth HFP SCO audio channel to stabilize before playing greeting.wav
            this.scoSettleTimer = setTimeout(() => {
              this.scoSettleTimer = null;
              this.triggerManagedCallStart(activeCaller);
            }, 350);
          }
        }
        break;
      }

      case 'call_ended': {
        this.activeCallMode = '';
        this.incomingCaller = '';
        if (this.managingCurrentCall) {
          const hadStarted = this.callStartedForCurrentAnswer;
          this.clearCallTracking();
          this.restoreWatchingStatus();
          if (hadStarted) {
            console.log('📴 [PhoneLink] 检测到通话窗口关闭（对方已挂断），自动触发归档流程...');
            void this.callbacks.onRemoteCallEnded();
          }
        } else {
          this.restoreWatchingStatus();
        }
        break;
      }

      case 'hangup_result': {
        if (!ev.ok) {
          console.warn(`⚠️ [PhoneLink] 自动挂断失败: ${ev.error || '未知原因'}`);
        } else {
          console.log(`📴 [PhoneLink] 已执行自动挂断（${ev.detail || 'MiniEndButton 已点击'}）`);
        }
        break;
      }
    }
  }

  private triggerManagedCallStart(caller: string): void {
    if (!this.managingCurrentCall || this.callStartedForCurrentAnswer) {
      return;
    }
    this.callStartedForCurrentAnswer = true;
    this.clearStartTimers();

    void this.callbacks.onCallAnswered(caller).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('❌ [PhoneLink] 启动 AI 代接会话失败:', msg);
      this.hangupExternalCall();
    });
  }

  private restoreWatchingStatus(): void {
    if (!this.enabled || !this.proc) {
      return;
    }
    const armed = this.callbacks.getSystemState() === 'ARMED';
    this.setStatus(
      'watching',
      armed
        ? `UIA3 监听中（ARMED 已布防，来电 ${this.autoAnswerDelaySeconds}s 后自动接听）`
        : 'UIA3 监听中（当前 OFF 模式，绝不自动接听）'
    );
  }

  private cancelPendingAnswer(): void {
    if (this.autoAnswerTimer) {
      clearTimeout(this.autoAnswerTimer);
      this.autoAnswerTimer = null;
    }
  }

  private clearStartTimers(): void {
    if (this.startCallFallbackTimer) {
      clearTimeout(this.startCallFallbackTimer);
      this.startCallFallbackTimer = null;
    }
    if (this.scoSettleTimer) {
      clearTimeout(this.scoSettleTimer);
      this.scoSettleTimer = null;
    }
  }

  private clearCallTracking(): void {
    this.cancelPendingAnswer();
    this.clearStartTimers();
    this.managingCurrentCall = false;
    this.pendingAnswerCaller = '';
    this.callStartedForCurrentAnswer = false;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearCallTracking();
    this.clearRestartTimer();
  }

  private setStatus(state: PhoneLinkWatcherState, detail: string): void {
    this.watcherState = state;
    this.detail = detail;
    this.callbacks.onStatusChanged();
  }
}

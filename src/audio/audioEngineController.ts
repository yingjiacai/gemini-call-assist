import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ensureAudioBridgeExe } from '../agy/greetingBaker.ts';
import type { AudioRoutingConfig } from '../config/schema.ts';

export interface AudioEndpointInfo {
  id: string;
  name: string;
  flow: 'render' | 'capture';
  isDefault: boolean;
  isDefaultComm: boolean;
  isVirtual: boolean;
  isBluetooth: boolean;
  isCallAssist: boolean;
}

export interface SavedDefaultEndpointsInfo {
  renderId: string;
  renderName: string;
  captureId: string;
  captureName: string;
  savedAt: string;
}

export interface AudioDeviceInventory {
  render: AudioEndpointInfo[];
  capture: AudioEndpointInfo[];
  btagPid: number;
  defaultsTakenOver: boolean;
  savedDefaults: SavedDefaultEndpointsInfo | null;
  fetchedAt: number;
}

export interface RecommendedEndpoints {
  driverTier: 'callassist' | 'virtual_cable' | 'voicemeeter' | 'none';
  driverSummary: string;
  silentSinkId: string;
  aiMicRenderId: string;
  aiMicCaptureId: string;
  phoneMicRenderId: string;
  phoneMicCaptureId: string;
  monitorRenderId: string;
  simCaptureId: string;
  readyForPhoneRoute: boolean;
}

export interface AudioSelfTestResult {
  channel: 'uplink' | 'downlink';
  passed: boolean;
  noiseRms: number;
  signalRms: number;
  peak: number;
  latencyMs: number;
  capturedFrames?: number;
  renderName?: string;
  detail: string;
  testedAt: string;
}

export type AudioEngineDaemonState = 'stopped' | 'starting' | 'ready' | 'routing' | 'error';

export interface AudioEngineSnapshot {
  state: AudioEngineDaemonState;
  detail: string;
  btagPid: number;
  greetingLoaded: boolean;
  greetingDurationSec: number;
  defaultsTakenOver: boolean;
  savedDefaults: SavedDefaultEndpointsInfo | null;
  activeRouteMode: '' | 'phone' | 'simulation';
  activeRouteSummary: string;
  downlinkRms: number;
  uplinkRms: number;
  greetingPlaying: boolean;
  monitorEnabled: boolean;
  monitorVolume: number;
  monitorIncludeCaller: boolean;
  monitorIncludeAi: boolean;
  agyBoundPid: number;
  agyBindOk: boolean;
  agyBindDetail: string;
  recommended: RecommendedEndpoints;
  lastSelfTest: AudioSelfTestResult | null;
}

export type AudioEngineEvent =
  | { event: 'ready'; pid: number; btagPid: number; recoveredOrphanDefaults?: boolean }
  | { event: 'route_started'; mode: string; useVirtualRouting?: boolean; summary?: string }
  | { event: 'route_stopped'; mode: string }
  | { event: 'route_warning'; stage: string; detail: string }
  | { event: 'route_error'; mode?: string; error: string }
  | { event: 'greeting_started'; latencyMs: number; durationSec?: number }
  | { event: 'greeting_finished'; elapsedMs?: number }
  | {
      event: 'levels';
      downlinkRms: number;
      uplinkRms: number;
      greetingPlaying: boolean;
      monitorEnabled: boolean;
    }
  | {
      event: 'defaults_changed';
      takenOver: boolean;
      restored?: boolean;
      savedRenderId?: string;
      savedRenderName?: string;
      savedCaptureId?: string;
      savedCaptureName?: string;
      reason?: string;
    };

export interface AudioEngineRpcResponse {
  id: string;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

export type ParsedAudioEngineMessage =
  | { kind: 'event'; msg: AudioEngineEvent }
  | { kind: 'response'; msg: AudioEngineRpcResponse };

export function parseAudioEngineLine(line: string): ParsedAudioEngineMessage | null {
  const trimmed = line.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.event === 'string') {
      return { kind: 'event', msg: parsed as unknown as AudioEngineEvent };
    }
    if (typeof parsed.id === 'string' && typeof parsed.ok === 'boolean') {
      return { kind: 'response', msg: parsed as unknown as AudioEngineRpcResponse };
    }
    return null;
  } catch {
    return null;
  }
}

function findByPattern(list: AudioEndpointInfo[], re: RegExp): AudioEndpointInfo | undefined {
  return list.find((d) => re.test(d.name));
}

/**
 * Recommends optimal virtual + physical WASAPI endpoints in strict priority order:
 * 1. Bundled Layer-2 self-signed CallAssist* driver endpoints (100% self-contained)
 * 2. Generic headless Virtual Audio Cable pairs (CABLE / Virtual Audio Driver)
 * 3. Transitional VB-Audio Voicemeeter endpoints (used without VoiceMeeter manual config)
 */
export function recommendAudioEndpoints(
  render: AudioEndpointInfo[],
  capture: AudioEndpointInfo[]
): RecommendedEndpoints {
  const isDigitalOrDisplay = (d: AudioEndpointInfo): boolean =>
    /Digital|S\/?PDIF|Optical|NVIDIA|HDMI|DisplayPort/i.test(d.name);
  const physRender =
    render.find((d) => !d.isVirtual && !d.isBluetooth && !isDigitalOrDisplay(d) && d.isDefault) ??
    render.find((d) => !d.isVirtual && !d.isBluetooth && !isDigitalOrDisplay(d)) ??
    render.find((d) => !d.isVirtual && !d.isBluetooth && d.isDefault) ??
    render.find((d) => !d.isVirtual && !d.isBluetooth) ??
    render.find((d) => !d.isVirtual);

  const physCapture =
    capture.find((d) => !d.isVirtual && !d.isBluetooth && d.isDefault) ??
    capture.find((d) => !d.isVirtual && !d.isBluetooth) ??
    capture.find((d) => !d.isVirtual);

  const monitorRenderId = physRender?.id ?? '';
  const simCaptureId = physCapture?.id ?? '';

  // Priority 1: Native CallAssist driver endpoints (Layer 2 target)
  const caSink = findByPattern(render, /CallAssist.*Silent|CallAssist.*Sink/i);
  const caAiRen = findByPattern(render, /CallAssist.*AI\s*Mic|CallAssist.*Downlink/i);
  const caAiCap = findByPattern(capture, /CallAssist.*AI\s*Mic|CallAssist.*Downlink/i);
  const caPhoneRen = findByPattern(render, /CallAssist.*Phone\s*Mic|CallAssist.*Uplink/i);
  const caPhoneCap = findByPattern(capture, /CallAssist.*Phone\s*Mic|CallAssist.*Uplink/i);

  if (caAiRen && caAiCap && caPhoneRen && caPhoneCap) {
    return {
      driverTier: 'callassist',
      driverSummary: '已检测到自研 CallAssist 极简无头驱动（零第三方软件）',
      silentSinkId: caSink?.id ?? caAiRen.id,
      aiMicRenderId: caAiRen.id,
      aiMicCaptureId: caAiCap.id,
      phoneMicRenderId: caPhoneRen.id,
      phoneMicCaptureId: caPhoneCap.id,
      monitorRenderId,
      simCaptureId,
      readyForPhoneRoute: true,
    };
  }

  // Priority 2: Generic headless virtual audio cables (VB-Cable / Virtual-Audio-Driver)
  const cableARen = findByPattern(render, /CABLE-?A?\s*Input|Virtual.*Input\s*1|Virtual\s*Speaker/i);
  const cableACap = findByPattern(capture, /CABLE-?A?\s*Output|Virtual.*Output\s*1|Virtual\s*Mic/i);
  const cableBRen = findByPattern(render, /CABLE-?B\s*Input|Hi-Fi\s*Cable\s*Input|Virtual.*Input\s*2/i);
  const cableBCap = findByPattern(capture, /CABLE-?B\s*Output|Hi-Fi\s*Cable\s*Output|Virtual.*Output\s*2/i);
  if (cableARen && cableACap && cableBRen && cableBCap) {
    return {
      driverTier: 'virtual_cable',
      driverSummary: '已检测到双无头虚拟声卡通道（零第三方混音界面）',
      silentSinkId: cableARen.id,
      aiMicRenderId: cableARen.id,
      aiMicCaptureId: cableACap.id,
      phoneMicRenderId: cableBRen.id,
      phoneMicCaptureId: cableBCap.id,
      monitorRenderId,
      simCaptureId,
      readyForPhoneRoute: true,
    };
  }

  // Priority 3: Transitional VoiceMeeter virtual endpoints (until Layer 2 driver is installed)
  const vmVaioIn = findByPattern(render, /^Voicemeeter Input\b/i);
  const vmAuxIn = findByPattern(render, /^Voicemeeter AUX Input\b/i);
  const vmVaio3In = findByPattern(render, /^Voicemeeter VAIO3 Input\b/i);
  const vmOutB1 = findByPattern(capture, /^Voicemeeter Out B1\b/i);
  const vmOutB2 = findByPattern(capture, /^Voicemeeter Out B2\b/i);
  if (vmVaioIn && vmAuxIn && vmOutB1 && vmOutB2) {
    return {
      driverTier: 'voicemeeter',
      driverSummary: '已检测到现有 Voicemeeter 虚拟端点（过渡模式，可由内置引擎自动接管并待第二层换自研驱动）',
      silentSinkId: vmVaio3In?.id ?? vmVaioIn.id,
      aiMicRenderId: vmVaioIn.id,
      aiMicCaptureId: vmOutB1.id,
      phoneMicRenderId: vmAuxIn.id,
      phoneMicCaptureId: vmOutB2.id,
      monitorRenderId,
      simCaptureId,
      readyForPhoneRoute: true,
    };
  }

  return {
    driverTier: 'none',
    driverSummary: '未检测到双通道虚拟端点（本机模拟来电仍可直连物理麦/音箱运行）',
    silentSinkId: '',
    aiMicRenderId: '',
    aiMicCaptureId: '',
    phoneMicRenderId: '',
    phoneMicCaptureId: '',
    monitorRenderId,
    simCaptureId,
    readyForPhoneRoute: false,
  };
}

export function resolveEffectiveEndpoints(
  cfg: AudioRoutingConfig,
  inv: AudioDeviceInventory | null
): {
  silentSinkId: string;
  aiMicRenderId: string;
  aiMicCaptureId: string;
  phoneMicRenderId: string;
  phoneMicCaptureId: string;
  monitorRenderId: string;
  simCaptureId: string;
  recommended: RecommendedEndpoints;
} {
  const render = inv?.render ?? [];
  const capture = inv?.capture ?? [];
  const rec = recommendAudioEndpoints(render, capture);

  const renderIds = new Set(render.map((d) => d.id.toLowerCase()));
  const captureIds = new Set(capture.map((d) => d.id.toLowerCase()));

  const pickRender = (configured: string, fallback: string): string => {
    if (!configured) return fallback;
    if (renderIds.size === 0 || renderIds.has(configured.toLowerCase())) return configured;
    // Allow legacy friendly-name substring if still present
    const byName = render.find((d) => d.name.toLowerCase().includes(configured.toLowerCase()));
    return byName ? byName.id : fallback;
  };

  const pickCapture = (configured: string, fallback: string): string => {
    if (!configured) return fallback;
    if (captureIds.size === 0 || captureIds.has(configured.toLowerCase())) return configured;
    const byName = capture.find((d) => d.name.toLowerCase().includes(configured.toLowerCase()));
    return byName ? byName.id : fallback;
  };

  return {
    silentSinkId: pickRender(cfg.silentSinkId, rec.silentSinkId),
    aiMicRenderId: pickRender(cfg.aiMicRenderId, rec.aiMicRenderId),
    aiMicCaptureId: pickCapture(cfg.aiMicCaptureId, rec.aiMicCaptureId),
    phoneMicRenderId: pickRender(cfg.phoneMicRenderId, rec.phoneMicRenderId),
    phoneMicCaptureId: pickCapture(cfg.phoneMicCaptureId, rec.phoneMicCaptureId),
    monitorRenderId: pickRender(cfg.monitorRenderId, rec.monitorRenderId),
    simCaptureId: pickCapture(cfg.simCaptureId, rec.simCaptureId),
    recommended: rec,
  };
}

interface PendingRpc {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface AudioEngineCallbacks {
  onStatusChanged?: () => void;
  onLevels?: (levels: {
    downlinkRms: number;
    uplinkRms: number;
    greetingPlaying: boolean;
    monitorEnabled: boolean;
  }) => void;
  onGreetingStarted?: (latencyMs: number) => void;
  onGreetingFinished?: (elapsedMs: number) => void;
}

export class AudioEngineController {
  private readonly repoRoot: string;
  private readonly runtimeDir: string;
  private readonly restoreFilePath: string;
  private readonly callbacks: AudioEngineCallbacks;

  private proc: ChildProcess | null = null;
  private stdoutBuf = '';
  private stopped = false;
  private reqSeq = 0;
  private restartCount = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readonly pending = new Map<string, PendingRpc>();

  private routingConfig: AudioRoutingConfig;
  private inventory: AudioDeviceInventory | null = null;
  private daemonState: AudioEngineDaemonState = 'stopped';
  private detail = '未启动';
  private btagPid = 0;
  private greetingLoaded = false;
  private greetingDurationSec = 0;
  private defaultsTakenOver = false;
  private savedDefaults: SavedDefaultEndpointsInfo | null = null;
  private activeRouteMode: '' | 'phone' | 'simulation' = '';
  private activeRouteSummary = '';
  private downlinkRms = 0;
  private uplinkRms = 0;
  private greetingPlaying = false;
  private monitorEnabled = false;
  private monitorVolume = 0.8;
  private monitorIncludeCaller = true;
  private monitorIncludeAi = true;
  private agyBoundPid = 0;
  private agyBindOk = false;
  private agyBindDetail = '';
  private lastSelfTest: AudioSelfTestResult | null = null;
  private activeGreetingListeners: {
    onStarted?: (latencyMs: number) => void;
    onFinished?: (elapsedMs: number) => void;
  } | null = null;

  constructor(params: {
    repoRoot: string;
    runtimeDir: string;
    initialConfig: AudioRoutingConfig;
    callbacks?: AudioEngineCallbacks;
  }) {
    this.repoRoot = params.repoRoot;
    this.runtimeDir = params.runtimeDir;
    this.restoreFilePath = path.join(params.runtimeDir, 'audio-restore.json');
    this.routingConfig = structuredClone(params.initialConfig);
    this.monitorEnabled = params.initialConfig.monitorEnabled;
    this.monitorVolume = params.initialConfig.monitorVolume;
    this.monitorIncludeCaller = params.initialConfig.monitorIncludeCaller;
    this.monitorIncludeAi = params.initialConfig.monitorIncludeAi;
    this.callbacks = params.callbacks ?? {};
  }

  public start(): void {
    this.stopped = false;
    if (process.platform !== 'win32') {
      this.daemonState = 'error';
      this.detail = '内置 WASAPI 音频引擎仅支持 Windows 11';
      this.callbacks.onStatusChanged?.();
      return;
    }
    this.spawnDaemon();
  }

  public getStatus(): AudioEngineSnapshot {
    const rec = recommendAudioEndpoints(
      this.inventory?.render ?? [],
      this.inventory?.capture ?? []
    );
    return {
      state: this.daemonState,
      detail: this.detail,
      btagPid: this.btagPid,
      greetingLoaded: this.greetingLoaded,
      greetingDurationSec: this.greetingDurationSec,
      defaultsTakenOver: this.defaultsTakenOver,
      savedDefaults: this.savedDefaults ? structuredClone(this.savedDefaults) : null,
      activeRouteMode: this.activeRouteMode,
      activeRouteSummary: this.activeRouteSummary,
      downlinkRms: this.downlinkRms,
      uplinkRms: this.uplinkRms,
      greetingPlaying: this.greetingPlaying,
      monitorEnabled: this.monitorEnabled,
      monitorVolume: this.monitorVolume,
      monitorIncludeCaller: this.monitorIncludeCaller,
      monitorIncludeAi: this.monitorIncludeAi,
      agyBoundPid: this.agyBoundPid,
      agyBindOk: this.agyBindOk,
      agyBindDetail: this.agyBindDetail,
      recommended: rec,
      lastSelfTest: this.lastSelfTest ? structuredClone(this.lastSelfTest) : null,
    };
  }

  public setActiveGreetingListeners(
    listeners: {
      onStarted?: (latencyMs: number) => void;
      onFinished?: (elapsedMs: number) => void;
    } | null
  ): void {
    this.activeGreetingListeners = listeners;
  }

  public getCachedInventory(): AudioDeviceInventory | null {
    return this.inventory ? structuredClone(this.inventory) : null;
  }

  public async updateConfig(cfg: AudioRoutingConfig): Promise<void> {
    this.routingConfig = structuredClone(cfg);
    this.monitorEnabled = cfg.monitorEnabled;
    this.monitorVolume = cfg.monitorVolume;
    this.monitorIncludeCaller = cfg.monitorIncludeCaller;
    this.monitorIncludeAi = cfg.monitorIncludeAi;

    if (this.proc && !this.stopped) {
      try {
        await this.syncEndpointsAndMonitor();
      } catch {
        // best effort
      }
    }
    this.callbacks.onStatusChanged?.();
  }

  public async refreshDevices(force = false): Promise<AudioDeviceInventory> {
    if (
      !force &&
      this.inventory &&
      Date.now() - this.inventory.fetchedAt < 8_000
    ) {
      return structuredClone(this.inventory);
    }

    await this.ensureReady();
    const data = await this.sendRpc('list_devices', {}, 6000);
    const inv: AudioDeviceInventory = {
      render: Array.isArray(data.render) ? (data.render as AudioEndpointInfo[]) : [],
      capture: Array.isArray(data.capture) ? (data.capture as AudioEndpointInfo[]) : [],
      btagPid: typeof data.btagPid === 'number' ? data.btagPid : 0,
      defaultsTakenOver: Boolean(data.defaultsTakenOver),
      savedDefaults: (data.savedDefaults as SavedDefaultEndpointsInfo | null) ?? null,
      fetchedAt: Date.now(),
    };
    this.inventory = inv;
    this.btagPid = inv.btagPid;
    this.defaultsTakenOver = inv.defaultsTakenOver;
    if (inv.savedDefaults) {
      this.savedDefaults = inv.savedDefaults;
    }
    await this.syncEndpointsAndMonitor();
    this.callbacks.onStatusChanged?.();
    return structuredClone(inv);
  }

  public async reloadGreeting(wavPath: string): Promise<{ loaded: boolean; durationSec: number }> {
    await this.ensureReady();
    if (!wavPath || !fs.existsSync(wavPath)) {
      this.greetingLoaded = false;
      this.greetingDurationSec = 0;
      this.callbacks.onStatusChanged?.();
      return { loaded: false, durationSec: 0 };
    }
    const data = await this.sendRpc('load_greeting', { path: wavPath }, 8000);
    this.greetingLoaded = Boolean(data.loaded);
    this.greetingDurationSec = typeof data.durationSec === 'number' ? data.durationSec : 0;
    this.callbacks.onStatusChanged?.();
    return { loaded: this.greetingLoaded, durationSec: this.greetingDurationSec };
  }

  public async bindAgyProcess(
    pid: number,
    options?: { silentOnly?: boolean; retries?: number; retryDelayMs?: number }
  ): Promise<{ renderOk: boolean; captureOk: boolean; detail: string }> {
    if (!this.routingConfig.autoBindAgy || pid <= 0) {
      return { renderOk: false, captureOk: false, detail: '自动绑定未开启或 PID 无效' };
    }
    await this.ensureReady();
    const inv = await this.refreshDevices(false);
    const eff = resolveEffectiveEndpoints(this.routingConfig, inv);
    if (!eff.silentSinkId) {
      return { renderOk: false, captureOk: false, detail: '尚未检测到虚拟声卡目标端点，保持系统默认' };
    }

    const targetRenderId = eff.silentSinkId;
    const targetCaptureId = options?.silentOnly ? '' : eff.aiMicCaptureId;
    const maxAttempts = Math.max(1, options?.retries ?? 1);
    const delayMs = options?.retryDelayMs ?? 250;

    let lastRenderOk = false;
    let lastCaptureOk = false;
    let lastDetail = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.sendRpc(
          'bind_process',
          {
            pid,
            renderId: targetRenderId,
            captureId: targetCaptureId,
          },
          4000
        );
        lastRenderOk = Boolean(res.renderOk);
        lastCaptureOk = targetCaptureId ? Boolean(res.captureOk) : true;
        lastDetail = `render=${String(res.renderDetail ?? '')}; capture=${String(res.captureDetail ?? '')}`;
        if (lastRenderOk && lastCaptureOk) {
          break;
        }
      } catch (err) {
        lastDetail = err instanceof Error ? err.message : String(err);
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    this.agyBoundPid = pid;
    this.agyBindOk = lastRenderOk && lastCaptureOk;
    this.agyBindDetail = lastDetail;
    this.callbacks.onStatusChanged?.();
    return { renderOk: lastRenderOk, captureOk: lastCaptureOk, detail: lastDetail };
  }

  public async takeoverDefaultsForPhone(): Promise<boolean> {
    if (this.routingConfig.takeoverPolicy === 'manual') {
      return false;
    }
    await this.ensureReady();
    const inv = await this.refreshDevices(true);
    const eff = resolveEffectiveEndpoints(this.routingConfig, inv);
    const targetRenderId =
      this.routingConfig.downlinkSourceMode === 'direct_virtual' && eff.aiMicRenderId
        ? eff.aiMicRenderId
        : eff.silentSinkId;
    if (!targetRenderId || !eff.phoneMicCaptureId) {
      console.warn('⚠️ [AudioEngine] 虚拟端点未就绪，跳过默认声卡自动接管');
      return false;
    }
    const res = await this.sendRpc(
      'takeover_defaults',
      {
        renderId: targetRenderId,
        captureId: eff.phoneMicCaptureId,
      },
      5000
    );
    this.defaultsTakenOver = Boolean(res.takenOver);
    if (res.savedDefaults) {
      this.savedDefaults = res.savedDefaults as SavedDefaultEndpointsInfo;
    }
    this.callbacks.onStatusChanged?.();
    return this.defaultsTakenOver;
  }

  public async restoreDefaults(): Promise<boolean> {
    if (!this.proc || this.stopped) {
      return false;
    }
    try {
      await this.ensureReady();
      const res = await this.sendRpc('restore_defaults', {}, 5000);
      this.defaultsTakenOver = false;
      this.savedDefaults = null;
      this.callbacks.onStatusChanged?.();
      return Boolean(res.restored);
    } catch {
      return false;
    }
  }

  public async startCallRoute(params: {
    mode: 'phone' | 'simulation';
    agyPid: number;
    speakerEchoGuard: boolean;
  }): Promise<void> {
    await this.ensureReady();
    const inv = await this.refreshDevices(false);
    const eff = resolveEffectiveEndpoints(this.routingConfig, inv);

    await this.sendRpc(
      'start_route',
      {
        mode: params.mode,
        agyPid: params.agyPid,
        btagPid: inv.btagPid,
        speakerEchoGuard: params.speakerEchoGuard,
        downlinkSourceMode: this.routingConfig.downlinkSourceMode,
        silentSinkId: eff.silentSinkId,
        aiMicRenderId: eff.aiMicRenderId,
        aiMicCaptureId: eff.aiMicCaptureId,
        phoneMicRenderId: eff.phoneMicRenderId,
        phoneMicCaptureId: eff.phoneMicCaptureId,
        monitorRenderId: eff.monitorRenderId,
        simCaptureId: eff.simCaptureId,
        monitorEnabled: this.monitorEnabled,
        monitorVolume: this.monitorVolume,
        monitorIncludeCaller: this.monitorIncludeCaller,
        monitorIncludeAi: this.monitorIncludeAi,
      },
      6000
    );

    this.activeRouteMode = params.mode;
    this.daemonState = 'routing';
    this.detail = params.mode === 'phone' ? '真机双工 WASAPI 路由运行中' : '本机模拟 WASAPI 路由运行中';
    this.callbacks.onStatusChanged?.();
  }

  public async stopCallRoute(): Promise<void> {
    if (!this.proc || this.stopped) return;
    try {
      await this.sendRpc('stop_route', {}, 4000);
    } catch {
      // ignore
    }
    this.activeRouteMode = '';
    this.activeRouteSummary = '';
    this.downlinkRms = 0;
    this.uplinkRms = 0;
    this.greetingPlaying = false;
    if (this.daemonState === 'routing') {
      this.daemonState = 'ready';
      this.detail = '内置 WASAPI 音频引擎就绪';
    }
    this.callbacks.onStatusChanged?.();
  }

  public async playGreeting(wavPath?: string): Promise<{ playing: boolean; durationSec: number }> {
    await this.ensureReady();
    const res = await this.sendRpc('play_greeting', wavPath ? { path: wavPath } : {}, 4000);
    const playing = Boolean(res.playing);
    this.greetingPlaying = playing;
    this.callbacks.onStatusChanged?.();
    return {
      playing,
      durationSec: typeof res.durationSec === 'number' ? res.durationSec : this.greetingDurationSec,
    };
  }

  public async stopGreeting(immediate = false): Promise<void> {
    if (!this.proc || this.stopped) return;
    try {
      await this.sendRpc('stop_greeting', { immediate }, 3000);
    } catch {
      // ignore
    }
    this.greetingPlaying = false;
  }

  public async setMonitor(opts: {
    enabled?: boolean;
    volume?: number;
    includeCaller?: boolean;
    includeAi?: boolean;
  }): Promise<{
    enabled: boolean;
    volume: number;
    includeCaller: boolean;
    includeAi: boolean;
  }> {
    if (typeof opts.enabled === 'boolean') this.monitorEnabled = opts.enabled;
    if (typeof opts.volume === 'number' && Number.isFinite(opts.volume)) {
      this.monitorVolume = Math.min(1.5, Math.max(0, Number(opts.volume.toFixed(2))));
    }
    if (typeof opts.includeCaller === 'boolean') this.monitorIncludeCaller = opts.includeCaller;
    if (typeof opts.includeAi === 'boolean') this.monitorIncludeAi = opts.includeAi;

    if (this.proc && !this.stopped) {
      await this.ensureReady();
      await this.sendRpc(
        'set_monitor',
        {
          enabled: this.monitorEnabled,
          volume: this.monitorVolume,
          includeCaller: this.monitorIncludeCaller,
          includeAi: this.monitorIncludeAi,
        },
        3000
      );
    }
    this.callbacks.onStatusChanged?.();
    return {
      enabled: this.monitorEnabled,
      volume: this.monitorVolume,
      includeCaller: this.monitorIncludeCaller,
      includeAi: this.monitorIncludeAi,
    };
  }

  public async runSelfTest(channel: 'uplink' | 'downlink' = 'uplink'): Promise<AudioSelfTestResult> {
    await this.ensureReady();
    const inv = await this.refreshDevices(true);
    const eff = resolveEffectiveEndpoints(this.routingConfig, inv);

    const renderId = channel === 'uplink' ? eff.phoneMicRenderId : eff.aiMicRenderId;
    const captureId = channel === 'uplink' ? eff.phoneMicCaptureId : eff.aiMicCaptureId;

    const res = await this.sendRpc('self_test', { renderId, captureId }, 8000);
    const testResult: AudioSelfTestResult = {
      channel,
      passed: Boolean(res.passed),
      noiseRms: typeof res.noiseRms === 'number' ? res.noiseRms : 0,
      signalRms: typeof res.signalRms === 'number' ? res.signalRms : 0,
      peak: typeof res.peak === 'number' ? res.peak : 0,
      latencyMs: typeof res.latencyMs === 'number' ? res.latencyMs : -1,
      capturedFrames: typeof res.capturedFrames === 'number' ? res.capturedFrames : undefined,
      renderName: typeof res.renderName === 'string' ? res.renderName : undefined,
      detail: typeof res.detail === 'string' ? res.detail : '',
      testedAt: new Date().toISOString(),
    };
    this.lastSelfTest = testResult;
    this.callbacks.onStatusChanged?.();
    return testResult;
  }

  public shutdown(): void {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('AudioEngine shutting down'));
      this.pending.delete(id);
    }

    if (this.proc) {
      const target = this.proc;
      this.proc = null;
      try {
        target.stdin?.end('{"id":"shutdown","cmd":"shutdown"}\n');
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
      }, 600).unref();
    }
    this.daemonState = 'stopped';
    this.defaultsTakenOver = false;
  }

  private async syncEndpointsAndMonitor(): Promise<void> {
    if (!this.proc || this.stopped) return;
    const eff = resolveEffectiveEndpoints(this.routingConfig, this.inventory);
    await this.sendRpc(
      'set_endpoints',
      {
        silentSinkId: eff.silentSinkId,
        aiMicRenderId: eff.aiMicRenderId,
        aiMicCaptureId: eff.aiMicCaptureId,
        phoneMicRenderId: eff.phoneMicRenderId,
        phoneMicCaptureId: eff.phoneMicCaptureId,
        monitorRenderId: eff.monitorRenderId,
        simCaptureId: eff.simCaptureId,
      },
      4000
    );
    await this.sendRpc(
      'set_monitor',
      {
        enabled: this.monitorEnabled,
        volume: this.monitorVolume,
        includeCaller: this.monitorIncludeCaller,
        includeAi: this.monitorIncludeAi,
      },
      3000
    );
  }

  private spawnDaemon(): void {
    if (this.stopped || this.proc || process.platform !== 'win32') return;
    let exePath: string;
    try {
      exePath = ensureAudioBridgeExe(this.repoRoot);
    } catch (err) {
      this.daemonState = 'error';
      this.detail = `AudioBridge 构建失败: ${err instanceof Error ? err.message : String(err)}`;
      this.callbacks.onStatusChanged?.();
      return;
    }

    this.daemonState = 'starting';
    this.detail = '正在启动内置 WASAPI 音频引擎...';
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });

    const child = spawn(exePath, ['audio-engine', '--restore-file', this.restoreFilePath], {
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
        const parsed = parseAudioEngineLine(line);
        if (!parsed) continue;
        if (parsed.kind === 'response') {
          this.handleRpcResponse(parsed.msg);
        } else {
          this.handleEvent(parsed.msg);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf8').trim();
      if (txt) {
        console.warn(`[AudioEngine stderr] ${txt}`);
      }
    });

    child.on('error', (err) => {
      if (this.proc === child) this.proc = null;
      this.daemonState = 'error';
      this.detail = `启动 AudioEngine 失败: ${err.message}`;
      this.rejectAllPending(err.message);
      this.callbacks.onStatusChanged?.();
      this.scheduleRestart();
    });

    child.on('exit', (code) => {
      if (this.proc === child) this.proc = null;
      this.activeRouteMode = '';
      this.activeRouteSummary = '';
      this.greetingPlaying = false;
      this.rejectAllPending(`AudioEngine exited (code=${code ?? 'null'})`);
      if (this.stopped) return;
      this.daemonState = 'error';
      this.detail = `内置音频引擎意外退出 (code=${code ?? 'null'})，正在重启...`;
      this.callbacks.onStatusChanged?.();
      this.scheduleRestart();
    });

    this.callbacks.onStatusChanged?.();
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartCount >= 5) return;
    this.restartCount++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnDaemon();
    }, 2000 * this.restartCount);
    this.restartTimer.unref();
  }

  private rejectAllPending(reason: string): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private async ensureReady(): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('内置 WASAPI 音频引擎仅支持 Windows 11');
    }
    if (!this.proc) {
      this.spawnDaemon();
    }
    if (this.daemonState === 'ready' || this.daemonState === 'routing') {
      return;
    }
    if (this.readyPromise) {
      await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('等待内置 WASAPI 音频引擎就绪超时')), 6000)
        ),
      ]);
    }
  }

  private sendRpc(
    cmd: string,
    payload: Record<string, unknown>,
    timeoutMs = 5000
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin || this.proc.killed) {
        reject(new Error('AudioEngine 进程未运行'));
        return;
      }
      const id = `r${++this.reqSeq}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`AudioEngine RPC 超时: ${cmd}`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleRpcResponse(res: AudioEngineRpcResponse): void {
    const p = this.pending.get(res.id);
    if (!p) return;
    this.pending.delete(res.id);
    clearTimeout(p.timer);
    if (res.ok) {
      p.resolve(res.data ?? {});
    } else {
      p.reject(new Error(res.error || 'AudioEngine RPC failed'));
    }
  }

  private handleEvent(ev: AudioEngineEvent): void {
    switch (ev.event) {
      case 'ready': {
        this.restartCount = 0;
        this.btagPid = ev.btagPid ?? 0;
        this.daemonState = 'ready';
        this.detail = ev.recoveredOrphanDefaults
          ? '内置 WASAPI 音频引擎就绪（已自动恢复上次异常退出前占用的默认声卡）'
          : '内置 WASAPI 音频引擎就绪';
        this.readyResolve?.();
        this.readyResolve = null;

        // Warm-load device inventory and existing greeting.wav asynchronously
        void this.refreshDevices(true)
          .then(() => {
            const wavPath = path.join(this.runtimeDir, 'greeting.wav');
            if (fs.existsSync(wavPath)) {
              return this.reloadGreeting(wavPath);
            }
          })
          .catch(() => {
            // ignore warm load errors
          });
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'route_started': {
        this.daemonState = 'routing';
        this.activeRouteSummary = ev.summary ?? '';
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'route_stopped': {
        this.activeRouteMode = '';
        this.activeRouteSummary = '';
        this.downlinkRms = 0;
        this.uplinkRms = 0;
        this.greetingPlaying = false;
        if (this.daemonState === 'routing') {
          this.daemonState = 'ready';
          this.detail = '内置 WASAPI 音频引擎就绪';
        }
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'route_warning': {
        console.warn(`⚠️ [AudioEngine:${ev.stage}] ${ev.detail}`);
        break;
      }

      case 'route_error': {
        console.error(`❌ [AudioEngine route_error] ${ev.error}`);
        this.detail = `音频路由异常: ${ev.error}`;
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'greeting_started': {
        this.greetingPlaying = true;
        this.activeGreetingListeners?.onStarted?.(ev.latencyMs ?? 0);
        this.callbacks.onGreetingStarted?.(ev.latencyMs ?? 0);
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'greeting_finished': {
        this.greetingPlaying = false;
        this.activeGreetingListeners?.onFinished?.(ev.elapsedMs ?? 0);
        this.callbacks.onGreetingFinished?.(ev.elapsedMs ?? 0);
        this.callbacks.onStatusChanged?.();
        break;
      }

      case 'levels': {
        this.downlinkRms = ev.downlinkRms ?? 0;
        this.uplinkRms = ev.uplinkRms ?? 0;
        this.greetingPlaying = Boolean(ev.greetingPlaying);
        this.callbacks.onLevels?.({
          downlinkRms: this.downlinkRms,
          uplinkRms: this.uplinkRms,
          greetingPlaying: this.greetingPlaying,
          monitorEnabled: Boolean(ev.monitorEnabled),
        });
        break;
      }

      case 'defaults_changed': {
        this.defaultsTakenOver = Boolean(ev.takenOver);
        if (ev.takenOver) {
          this.savedDefaults = {
            renderId: ev.savedRenderId ?? this.savedDefaults?.renderId ?? '',
            renderName: ev.savedRenderName ?? this.savedDefaults?.renderName ?? '',
            captureId: ev.savedCaptureId ?? this.savedDefaults?.captureId ?? '',
            captureName: ev.savedCaptureName ?? this.savedDefaults?.captureName ?? '',
            savedAt: new Date().toISOString(),
          };
        } else {
          this.savedDefaults = null;
        }
        this.callbacks.onStatusChanged?.();
        break;
      }
    }
  }
}

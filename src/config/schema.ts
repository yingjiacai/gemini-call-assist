import fs from 'node:fs';
import path from 'node:path';

export interface SmtpConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  to: string;
}

export const VOICE_PERSONAS = [
  'Fola',
  'Lora',
  'Cleo',
  'Tari',
  'Arlo',
  'Gero',
  'Finn',
  'Neno',
  'Olin',
] as const;

export type VoicePersona = (typeof VOICE_PERSONAS)[number];

export interface ModelOption {
  id: string;
  label: string;
}

export const FALLBACK_MODELS: ModelOption[] = [
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low) · 推荐低延迟' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low) · 极速轻量' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
];

export type AudioTakeoverPolicy = 'on_call' | 'when_armed' | 'manual';
export type DownlinkSourceMode = 'direct_virtual' | 'process_loopback' | 'endpoint_loopback';

export interface AudioRoutingConfig {
  enabled: boolean;
  takeoverPolicy: AudioTakeoverPolicy;
  autoBindAgy: boolean;
  downlinkSourceMode: DownlinkSourceMode;
  silentSinkId: string;
  aiMicRenderId: string;
  aiMicCaptureId: string;
  phoneMicRenderId: string;
  phoneMicCaptureId: string;
  monitorRenderId: string;
  simCaptureId: string;
  monitorEnabled: boolean;
  monitorVolume: number;
  monitorIncludeCaller: boolean;
  monitorIncludeAi: boolean;
}

export interface AppConfig {
  model: string;
  voicePersona: VoicePersona;
  voiceSpeed: number;
  fullDuplex: boolean;
  workspaceAgentsMd: string;
  greetingText: string;
  bakePromptTemplate: string;
  preCallPromptTemplate: string;
  ackKeyword: string;
  archivePromptTemplate: string;
  maxCallDurationSeconds: number;
  virtualOutputDevice: string;
  audioRouting: AudioRoutingConfig;
  phoneLinkEnabled: boolean;
  autoAnswerDelaySeconds: number;
  smtp: SmtpConfig;
}

export const MASKED_SECRET = '••••••••';

export const DEFAULT_WORKSPACE_AGENTS_MD = `# 工作区工具边界约束
1. 当处于 /voice live 实时语音通话期间，禁止调用任何读写文件、搜索或终端命令工具，仅进行纯语音对话。
2. 仅当语音通话结束、收到用户的文字归档指令后，才将通话记录 JSON 写入指定路径。`;

export const DEFAULT_GREETING_TEXT =
  '您好，我现在正忙，暂时不方便接听电话，这是我的智能电话助手。请问您怎么称呼，有什么事需要帮您转达吗？';

export const DEFAULT_BAKE_PROMPT =
  '请用自然、亲切、温和的中文电话助理语气，直接一字不差地朗读下面引号里的开场白（只念引号内的句子，前后不要加任何额外说明）：「{{greetingText}}」';

export const DEFAULT_PRE_CALL_PROMPT = `你是我的智能电话助手，正在代替我接听电话（当前来电显示：{{caller}}）。
我现在的情况是：正在忙，暂时无法亲自看手机和接电话；忙完后会第一时间查看记录回电。如果对方想加微信，请让对方直接报一下微信号或用当前手机号联系；如果是快递外卖，请礼貌请对方放在门口。

你在看到这段文本的时候，对方在电话里听到的预播开场白文本是：「{{greetingText}}」。
你看到这段话后不用多说什么，只回答“我知道了”就好了。
下一轮对话我会启用 /voice live 实时语音模式让你直接介入电话——注意届时开场白已经播放完毕，你千万不要再重复自我介绍，直接安静听对方说什么，然后用简短自然的中文口语（每次 1～3 句话）回应并记下重点即可。`;

export const DEFAULT_ARCHIVE_PROMPT = `通话已挂断（来电显示：{{caller}}，callId：{{callId}}，时间：{{timestamp}}）。
底层实时语音识别片段参考（若空可忽略）：{{asrFallback}}

请不要输出寒暄，直接将刚才整通电话（包含已向对方播放的开场白「{{greetingText}}」及后续双方对话）整理为合法的 UTF-8 JSON 写入文件 {{jsonPath}}，严格包含以下字段：
{
  "callId": "{{callId}}",
  "timestamp": "{{timestamp}}",
  "callerDisplay": "{{caller}}",
  "callerName": "对话中得知的称呼，未知填 未知",
  "identity": "朋友 | 同事 | 家属 | 医院 | 快递外卖 | 推销 | 其他 | 未知",
  "urgency": "high | medium | low",
  "summary": "一句话核心来意摘要",
  "details": "详细留言要点与待办事项",
  "callerContact": "对方在电话中留下的微信号或回电号码，未留则填空字符串",
  "wechatGuided": false,
  "transcript": [
    { "speaker": "assistant", "text": "（预播开场白）..." },
    { "speaker": "caller", "text": "对方说的话" }
  ]
}
写完文件后仅回复：ARCHIVE_DONE: {{jsonPath}}`;

export const DEFAULT_AUDIO_ROUTING: AudioRoutingConfig = {
  enabled: true,
  takeoverPolicy: 'on_call',
  autoBindAgy: true,
  downlinkSourceMode: 'direct_virtual',
  silentSinkId: '',
  aiMicRenderId: '',
  aiMicCaptureId: '',
  phoneMicRenderId: '',
  phoneMicCaptureId: '',
  monitorRenderId: '',
  simCaptureId: '',
  monitorEnabled: false,
  monitorVolume: 0.8,
  monitorIncludeCaller: true,
  monitorIncludeAi: true,
};

export const DEFAULT_CONFIG: AppConfig = {
  model: 'gemini-4-neon-low',
  voicePersona: 'Fola',
  voiceSpeed: 1.0,
  fullDuplex: true,
  workspaceAgentsMd: DEFAULT_WORKSPACE_AGENTS_MD,
  greetingText: DEFAULT_GREETING_TEXT,
  bakePromptTemplate: DEFAULT_BAKE_PROMPT,
  preCallPromptTemplate: DEFAULT_PRE_CALL_PROMPT,
  ackKeyword: '我知道了',
  archivePromptTemplate: DEFAULT_ARCHIVE_PROMPT,
  maxCallDurationSeconds: 180,
  virtualOutputDevice: '',
  audioRouting: DEFAULT_AUDIO_ROUTING,
  phoneLinkEnabled: true,
  autoAnswerDelaySeconds: 2,
  smtp: {
    enabled: false,
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: '',
    pass: '',
    to: '',
  },
};

export function renderPromptTemplate(
  template: string,
  vars: Record<string, string>
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : `{{${key}}}`;
  });
}

export function sanitizeAudioRouting(
  raw: Partial<AudioRoutingConfig> | undefined,
  existing?: AudioRoutingConfig
): AudioRoutingConfig {
  const base = existing ?? DEFAULT_AUDIO_ROUTING;
  const r = raw ?? {};
  const takeoverPolicy: AudioTakeoverPolicy =
    r.takeoverPolicy === 'on_call' ||
    r.takeoverPolicy === 'when_armed' ||
    r.takeoverPolicy === 'manual'
      ? r.takeoverPolicy
      : base.takeoverPolicy;
  const downlinkSourceMode: DownlinkSourceMode =
    r.downlinkSourceMode === 'direct_virtual' ||
    r.downlinkSourceMode === 'process_loopback' ||
    r.downlinkSourceMode === 'endpoint_loopback'
      ? r.downlinkSourceMode
      : base.downlinkSourceMode;
  const volRaw =
    typeof r.monitorVolume === 'number'
      ? r.monitorVolume
      : Number(r.monitorVolume ?? base.monitorVolume);
  const monitorVolume = Number.isFinite(volRaw)
    ? Math.min(1.5, Math.max(0, Number(volRaw.toFixed(2))))
    : base.monitorVolume;

  const cleanStr = (v: unknown, fallback: string): string =>
    typeof v === 'string' ? v.trim() : fallback;

  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : base.enabled,
    takeoverPolicy,
    autoBindAgy: typeof r.autoBindAgy === 'boolean' ? r.autoBindAgy : base.autoBindAgy,
    downlinkSourceMode,
    silentSinkId: cleanStr(r.silentSinkId, base.silentSinkId),
    aiMicRenderId: cleanStr(r.aiMicRenderId, base.aiMicRenderId),
    aiMicCaptureId: cleanStr(r.aiMicCaptureId, base.aiMicCaptureId),
    phoneMicRenderId: cleanStr(r.phoneMicRenderId, base.phoneMicRenderId),
    phoneMicCaptureId: cleanStr(r.phoneMicCaptureId, base.phoneMicCaptureId),
    monitorRenderId: cleanStr(r.monitorRenderId, base.monitorRenderId),
    simCaptureId: cleanStr(r.simCaptureId, base.simCaptureId),
    monitorEnabled: typeof r.monitorEnabled === 'boolean' ? r.monitorEnabled : base.monitorEnabled,
    monitorVolume,
    monitorIncludeCaller:
      typeof r.monitorIncludeCaller === 'boolean'
        ? r.monitorIncludeCaller
        : base.monitorIncludeCaller,
    monitorIncludeAi:
      typeof r.monitorIncludeAi === 'boolean' ? r.monitorIncludeAi : base.monitorIncludeAi,
  };
}

export function sanitizeConfig(raw: Partial<AppConfig>, existing?: AppConfig): AppConfig {
  const base = existing ?? DEFAULT_CONFIG;
  const rawSmtp: Partial<SmtpConfig> = raw.smtp ?? {};

  const nextPass =
    rawSmtp.pass === MASKED_SECRET
      ? base.smtp.pass
      : typeof rawSmtp.pass === 'string'
        ? rawSmtp.pass.trim()
        : base.smtp.pass;

  const maxDurRaw =
    typeof raw.maxCallDurationSeconds === 'number'
      ? raw.maxCallDurationSeconds
      : Number(raw.maxCallDurationSeconds ?? base.maxCallDurationSeconds);
  const maxCallDurationSeconds = Number.isFinite(maxDurRaw)
    ? Math.min(600, Math.max(20, Math.round(maxDurRaw)))
    : base.maxCallDurationSeconds;

  const speedRaw =
    typeof raw.voiceSpeed === 'number'
      ? raw.voiceSpeed
      : Number(raw.voiceSpeed ?? base.voiceSpeed);
  const voiceSpeed = Number.isFinite(speedRaw)
    ? Math.min(2.0, Math.max(0.75, Number(speedRaw.toFixed(2))))
    : base.voiceSpeed;

  const voicePersona: VoicePersona =
    typeof raw.voicePersona === 'string' &&
    (VOICE_PERSONAS as readonly string[]).includes(raw.voicePersona)
      ? (raw.voicePersona as VoicePersona)
      : base.voicePersona;

  const portRaw =
    typeof rawSmtp.port === 'number' ? rawSmtp.port : Number(rawSmtp.port ?? base.smtp.port);
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : 465;

  const delayRaw =
    typeof raw.autoAnswerDelaySeconds === 'number'
      ? raw.autoAnswerDelaySeconds
      : Number(raw.autoAnswerDelaySeconds ?? base.autoAnswerDelaySeconds);
  const autoAnswerDelaySeconds = Number.isFinite(delayRaw)
    ? Math.min(10, Math.max(0.5, Number(delayRaw.toFixed(1))))
    : base.autoAnswerDelaySeconds;

  return {
    model:
      typeof raw.model === 'string' && raw.model.trim().length > 0
        ? raw.model.trim()
        : base.model,
    voicePersona,
    voiceSpeed,
    fullDuplex: typeof raw.fullDuplex === 'boolean' ? raw.fullDuplex : base.fullDuplex,
    workspaceAgentsMd:
      typeof raw.workspaceAgentsMd === 'string'
        ? raw.workspaceAgentsMd.trim()
        : base.workspaceAgentsMd,
    greetingText:
      typeof raw.greetingText === 'string' && raw.greetingText.trim().length > 0
        ? raw.greetingText.trim()
        : base.greetingText,
    bakePromptTemplate:
      typeof raw.bakePromptTemplate === 'string' && raw.bakePromptTemplate.trim().length > 0
        ? raw.bakePromptTemplate.trim()
        : base.bakePromptTemplate,
    preCallPromptTemplate:
      typeof raw.preCallPromptTemplate === 'string' &&
      raw.preCallPromptTemplate.trim().length > 0
        ? raw.preCallPromptTemplate.trim()
        : base.preCallPromptTemplate,
    ackKeyword:
      typeof raw.ackKeyword === 'string' && raw.ackKeyword.trim().length > 0
        ? raw.ackKeyword.trim()
        : base.ackKeyword,
    archivePromptTemplate:
      typeof raw.archivePromptTemplate === 'string' &&
      raw.archivePromptTemplate.trim().length > 0
        ? raw.archivePromptTemplate.trim()
        : base.archivePromptTemplate,
    maxCallDurationSeconds,
    virtualOutputDevice:
      typeof raw.virtualOutputDevice === 'string'
        ? raw.virtualOutputDevice.trim()
        : base.virtualOutputDevice,
    audioRouting: sanitizeAudioRouting(raw.audioRouting, base.audioRouting),
    phoneLinkEnabled:
      typeof raw.phoneLinkEnabled === 'boolean' ? raw.phoneLinkEnabled : base.phoneLinkEnabled,
    autoAnswerDelaySeconds,
    smtp: {
      enabled: typeof rawSmtp.enabled === 'boolean' ? rawSmtp.enabled : base.smtp.enabled,
      host: typeof rawSmtp.host === 'string' ? rawSmtp.host.trim() : base.smtp.host,
      port,
      secure: typeof rawSmtp.secure === 'boolean' ? rawSmtp.secure : port === 465,
      user: typeof rawSmtp.user === 'string' ? rawSmtp.user.trim() : base.smtp.user,
      pass: nextPass,
      to: typeof rawSmtp.to === 'string' ? rawSmtp.to.trim() : base.smtp.to,
    },
  };
}

export function maskConfigForClient(cfg: AppConfig): AppConfig & { hasSmtpPass: boolean } {
  return {
    ...cfg,
    smtp: {
      ...cfg.smtp,
      pass: cfg.smtp.pass ? MASKED_SECRET : '',
    },
    hasSmtpPass: Boolean(cfg.smtp.pass),
  };
}

function writeJsonFileAtomic(filePath: string, data: unknown): void {
  const content = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, content, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

export class ConfigStore {
  private readonly filePath: string;
  private current: AppConfig;

  constructor(runtimeDir: string) {
    fs.mkdirSync(runtimeDir, { recursive: true });
    this.filePath = path.join(runtimeDir, 'config.json');
    this.current = this.loadFromDisk();
  }

  private loadFromDisk(): AppConfig {
    if (!fs.existsSync(this.filePath)) {
      writeJsonFileAtomic(this.filePath, DEFAULT_CONFIG);
      return structuredClone(DEFAULT_CONFIG);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<AppConfig>;
      const merged = sanitizeConfig(parsed, DEFAULT_CONFIG);
      writeJsonFileAtomic(this.filePath, merged);
      return merged;
    } catch (err) {
      const backupPath = `${this.filePath}.corrupted.${Date.now()}.bak`;
      try {
        fs.copyFileSync(this.filePath, backupPath);
        console.warn(
          `⚠️ 检测到配置文件损坏，已备份至 ${backupPath} 并临时回退默认配置:`,
          err instanceof Error ? err.message : String(err)
        );
      } catch {
        // ignore backup error
      }
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  public get(): AppConfig {
    return structuredClone(this.current);
  }

  public update(patch: Partial<AppConfig>): AppConfig {
    this.current = sanitizeConfig(patch, this.current);
    writeJsonFileAtomic(this.filePath, this.current);
    return this.get();
  }
}

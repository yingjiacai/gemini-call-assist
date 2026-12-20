import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigStore,
  DEFAULT_CONFIG,
  MASKED_SECRET,
  maskConfigForClient,
  renderPromptTemplate,
  sanitizeConfig,
} from '../src/config/schema.ts';
import { syncIsolatedWorkspace } from '../src/config/rulesGenerator.ts';
import {
  compactAsrPartials,
  parseLiveTelemetry,
  stripAnsi,
  TerminalScreen,
} from '../src/agy/ansiParser.ts';
import { detectExecutorErrorInLog } from '../src/agy/contextInspector.ts';
import {
  analyzeWavBuffer,
  computeSuggestedLine1Range,
  parseWavBuffer,
  readWavDurationSec,
  sliceWavBuffer,
} from '../src/agy/wavTools.ts';
import { CallDatabase, type CallRecord } from '../src/db/store.ts';
import { formatCallEmail } from '../src/notify/emailNotifier.ts';
import {
  assertLoopbackHost,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  parseByteRange,
  resolveSafeStaticPath,
} from '../src/server/routes.ts';
import { parsePhoneLinkWatcherEvent } from '../src/triggers/phoneLinkController.ts';
import {
  buildFallbackCallRecord,
  detectVoiceSessionEndReason,
  formatVoiceChatForArchiveFallback,
} from '../src/agy/adapter.ts';
import {
  parseAudioEngineLine,
  recommendAudioEndpoints,
  resolveEffectiveEndpoints,
  type AudioEndpointInfo,
} from '../src/audio/audioEngineController.ts';

describe('Zero-Hidden-Prompt Config, Models & Voice Personas', () => {
  it('validates user-controlled prompts, voice persona, model, speed, and masked SMTP secret', () => {
    const existing = sanitizeConfig(
      {
        model: 'gemini-4-hydrogen-low',
        voicePersona: 'Lora',
        voiceSpeed: 1.2,
        workspaceAgentsMd: '# 自定义规则\n不要调用外部工具。',
        greetingText: '我的自定义开场白',
        bakePromptTemplate: '直接念这句话：{{greetingText}}',
        smtp: {
          ...DEFAULT_CONFIG.smtp,
          enabled: true,
          user: 'sender@qq.com',
          pass: 'real-secret-16char',
          to: 'me@outlook.com',
        },
      },
      DEFAULT_CONFIG
    );

    assert.equal(existing.model, 'gemini-4-hydrogen-low');
    assert.equal(existing.voicePersona, 'Lora');
    assert.equal(existing.voiceSpeed, 1.2);
    assert.equal(existing.workspaceAgentsMd, '# 自定义规则\n不要调用外部工具。');
    assert.equal(existing.bakePromptTemplate, '直接念这句话：{{greetingText}}');

    const masked = maskConfigForClient(existing);
    assert.equal(masked.smtp.pass, MASKED_SECRET);

    const updated = sanitizeConfig(
      {
        voicePersona: 'Gero',
        workspaceAgentsMd: '',
        smtp: { ...masked.smtp, pass: MASKED_SECRET },
      },
      existing
    );
    assert.equal(updated.voicePersona, 'Gero');
    assert.equal(updated.workspaceAgentsMd, '');
    assert.equal(updated.smtp.pass, 'real-secret-16char');
  });

  it('renders user-authored bakePromptTemplate & preCallPromptTemplate verbatim and syncs AGENTS.md', () => {
    const bakeRendered = renderPromptTemplate('请直接朗读：{{greetingText}}', {
      greetingText: '您好我现在在忙',
    });
    assert.equal(bakeRendered, '请直接朗读：您好我现在在忙');

    const preRendered = renderPromptTemplate(
      '来电：{{caller}}；对方听到的文本是：「{{greetingText}}」。回答“我知道了”就好。',
      {
        caller: '王主任 (1380000)',
        greetingText: '您好我现在在忙',
      }
    );
    assert.equal(
      preRendered,
      '来电：王主任 (1380000)；对方听到的文本是：「您好我现在在忙」。回答“我知道了”就好。'
    );

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'gca-ws-'));
    try {
      syncIsolatedWorkspace(tmpWs, '完全由我控制的规则');
      assert.equal(
        fs.readFileSync(path.join(tmpWs, 'AGENTS.md'), 'utf8'),
        '完全由我控制的规则\n'
      );

      // Clearing workspaceAgentsMd deletes AGENTS.md completely (zero hidden instructions)
      syncIsolatedWorkspace(tmpWs, '   ');
      assert.equal(fs.existsSync(path.join(tmpWs, 'AGENTS.md')), false);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});

describe('ANSI & Live Voice Telemetry Parser', () => {
  it('extracts speaking/listening state and streaming caller ASR across ANSI chunks', () => {
    const raw =
      '\x1b[32m● Live 00:08\x1b[0m · listening · You: 我是顺丰快递放门口了 · f6 mute · esc hang up';
    const clean = stripAnsi(raw);
    const tel = parseLiveTelemetry(clean);
    assert.equal(tel.voiceState, 'listening');
    assert.equal(tel.callerAsr, '我是顺丰快递放门口了');
  });

  it('extracts muted state on partial cursor redraw', () => {
    const tel = parseLiveTelemetry('muted · f6 unmute');
    assert.equal(tel.voiceState, 'muted');
  });

  it('collapses incremental & scrolling TUI ASR partials into clean sentences', () => {
    const noisy = [
      '把这件',
      '把这件事记',
      '把这件事记录下来。',
      '把这件事记录下来并转',
      '把这件事记录下来并转达给张老师。',
      '挺好用的，能帮着处理不少日常琐事，请问您找张老师',
      '...能帮着处理不少日常琐事，请问您找张老师有什么事吗？我可以帮您转达。',
      '就这样吧，我一会',
      '就这样吧，我一会用这个手机号加微信。',
    ];
    const clean = compactAsrPartials(noisy);
    assert.equal(clean.length, 3);
    assert.equal(clean[0], '把这件事记录下来并转达给张老师。');
    assert.match(clean[1], /我可以帮您转达/);
    assert.equal(clean[2], '就这样吧，我一会用这个手机号加微信。');
  });

  it('preserves leading text when scrolling ASR overlaps across differing punctuation', () => {
    const merged = compactAsrPartials(['我叫张三，明天上午，九点', '上午九点开会确认一下']);
    assert.equal(merged.length, 1);
    assert.equal(merged[0], '我叫张三，明天上午，九点开会确认一下');
  });

  it('reconstructs incremental ConPTY cursor-diff ASR updates and chunk-split ANSI via TerminalScreen', () => {
    const screen = new TerminalScreen(140, 36);
    // Initial draw on row 35: "● Live 00:30 · listening · You: 那就 · f6 mute · esc hang up"
    // Columns (1-based): 1..32 prefix (32 cols) + "那就" (4 cols -> 33..36) -> col 37 is after "那就"
    screen.write(
      '\x1b[35;1H\x1b[32m● Live 00:30\x1b[0m · listening · You: 那就 · f6 mute · esc hang up\x1b[K'
    );
    const tel1 = parseLiveTelemetry(screen.getText());
    assert.equal(tel1.voiceState, 'listening');
    assert.equal(tel1.callerAsr, '那就');

    // ConPTY incremental diff: updates ONLY after "那就" (col 37) without re-sending "You:",
    // and splits the CSI sequence across two PTY chunks!
    screen.write('\x1b[35;');
    screen.write('37H是如果她有时间的时候 · f6 mute · esc hang up\x1b[K');
    const tel2 = parseLiveTelemetry(screen.getText());
    assert.equal(tel2.voiceState, 'listening');
    assert.equal(tel2.callerAsr, '那就是如果她有时间的时候');

    // In-place overwrite on same row should replace instead of doubling text
    screen.write('\x1b[35;33H你好。你好, 我打的是 · f6 mute · esc hang up\x1b[K');
    const tel3 = parseLiveTelemetry(screen.getText());
    assert.equal(tel3.callerAsr, '你好。你好, 我打的是');
  });
});

describe('Agy Executor Error Detection & Voice-Chat Fallback Archiving', () => {
  it('detects executor errors strictly after the given log offset', () => {
    const preArchiveLog =
      'I1216 15:40:00 [voice-rap] event voice_handoff\n' +
      'E1216 15:40:01 errorreport.go:271] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 167h36m10s.\n';
    const offset = preArchiveLog.length;

    // Earlier handoff error before offset must NOT trigger archive failure
    assert.equal(detectExecutorErrorInLog(preArchiveLog, offset), null);

    // New error appended during archive turn MUST be caught with reset time
    const fullLog =
      preArchiveLog +
      'I1216 15:40:18 input_loop.go:145] HandleUserInput called\n' +
      'E1216 15:40:19 errorreport.go:271] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 167h35m52s.\n';
    const err = detectExecutorErrorInLog(fullLog, offset);
    assert.ok(err && err.includes('HTTP 429') && err.includes('167h35m52s'));
  });

  it('recovers full bidirectional transcript from voice_chats when AI archiving fails and TUI ASR is truncated', () => {
    const voiceChats = [
      {
        startedAt: '2026-12-16T07:39:23.822Z',
        stoppedAt: '2026-12-16T07:40:16.977Z',
        summary: 'Recorded the user request to schedule a meeting.',
        lines: [
          { role: 'ROLE_USER', text: 'Oh, 那我们什么时候见面呢?', time: '2026-12-16T07:39:43Z' },
          {
            role: 'ROLE_VOICE',
            text: '她现在正在忙，我会帮您记录下这个请求。',
            time: '2026-12-16T07:39:43Z',
          },
          {
            role: 'ROLE_USER',
            text: '那就是如果她有时间的时候，让我们安排一下见面时间可以吗?',
            time: '2026-12-16T07:39:59Z',
          },
          { role: 'ROLE_HANDOFF', text: '', time: '2026-12-16T07:40:00Z' },
          { role: 'ROLE_USER', text: '好的, 尽量。', time: '2026-12-16T07:40:07Z' },
          { role: 'ROLE_VOICE', text: '好的，我会转告给她。', time: '2026-12-16T07:40:08Z' },
        ],
      },
    ];

    const fallbackPromptSnippet = formatVoiceChatForArchiveFallback(voiceChats, ['那就']);
    assert.match(fallbackPromptSnippet, /什么时候见面/);
    assert.match(fallbackPromptSnippet, /好的, 尽量/);

    const rec = buildFallbackCallRecord({
      callId: 'call-2026-12-16T07-39-23-616Z',
      createdAt: '2026-12-16T07:39:23.621Z',
      durationSec: 53,
      callerDisplay: '185 1506 6246',
      greetingText: '您好，您拨打的是机主电话，推荐加微信联系。',
      rawAsrSnippets: ['那就'],
      voiceChats,
      failureReason: 'HTTP 429 模型配额已达上限',
      emailStatus: 'skipped',
    });

    assert.equal(rec.transcript.length, 6); // 1 greeting + 5 non-empty lines (ROLE_HANDOFF skipped)
    assert.equal(rec.transcript[1].speaker, 'caller');
    assert.equal(rec.transcript[1].text, 'Oh, 那我们什么时候见面呢?');
    assert.equal(rec.transcript[2].speaker, 'assistant');
    assert.deepEqual(rec.rawAsrSnippets, [
      'Oh, 那我们什么时候见面呢?',
      '那就是如果她有时间的时候，让我们安排一下见面时间可以吗?',
      '好的, 尽量。',
    ]);
    assert.equal(rec.wechatGuided, true);
    assert.match(rec.summary, /什么时候见面/);
    assert.match(rec.details, /HTTP 429/);
    assert.match(rec.details, /原始语音记录自动还原完整对话/);
  });
});

describe('SQLite CallDatabase & Full-Context Email Formatting', () => {
  it('inserts, updates email status, lists, and deletes call records cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gca-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = new CallDatabase(dbPath);

    try {
      const sample: CallRecord = {
        id: 'call-test-001',
        createdAt: '2026-12-05T01:30:00.000Z',
        durationSec: 42,
        callerDisplay: '李主任 (13900001111)',
        callerName: '李主任',
        identity: '同事',
        urgency: 'high',
        summary: '通知明天上午九点科室会诊',
        details: '请看到留言后回微信确认是否参加。',
        callerContact: '微信号同手机号',
        wechatGuided: true,
        greetingText: '自定义开场白测试',
        transcript: [
          { speaker: 'assistant', text: '（预播开场白）自定义开场白测试' },
          { speaker: 'caller', text: '我是李主任，明天九点会诊。' },
        ],
        rawAsrSnippets: ['我是李主任', '我是李主任，明天九点会诊。'],
        emailStatus: 'pending',
        emailError: '',
      };

      db.insert(sample);
      const list1 = db.list();
      assert.equal(list1.length, 1);

      const email = formatCallEmail(list1[0]);
      assert.match(email.subject, /紧急/);
      assert.match(email.text, /我是李主任，明天九点会诊/);
      assert.match(email.html, /完整双边对话上下文/);

      db.updateEmailStatus('call-test-001', 'sent');
      assert.equal(db.get('call-test-001')?.emailStatus, 'sent');

      assert.equal(db.delete('call-test-001'), true);
      assert.equal(db.list().length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Strict 127.0.0.1 Loopback, Origin, Path & HTTP Range Hardening', () => {
  it('accepts 127.0.0.1 and rejects 0.0.0.0 or external bindings', () => {
    assert.doesNotThrow(() => assertLoopbackHost('127.0.0.1'));
    assert.throws(() => assertLoopbackHost('0.0.0.0'), /安全红线拦截/);
    assert.throws(() => assertLoopbackHost('192.168.1.10'), /安全红线拦截/);
  });

  it('validates loopback Host and Origin headers against DNS rebinding and CSRF', () => {
    assert.equal(isAllowedLoopbackHostHeader('127.0.0.1:4321'), true);
    assert.equal(isAllowedLoopbackHostHeader('localhost:4321'), true);
    assert.equal(isAllowedLoopbackHostHeader('evil.example.com'), false);

    assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4321'), true);
    assert.equal(isAllowedLoopbackOrigin('http://localhost:4321'), true);
    assert.equal(isAllowedLoopbackOrigin('https://evil.example.com'), false);
    assert.equal(isAllowedLoopbackOrigin('not-a-url'), false);
  });

  it('blocks static path traversal including sibling directory prefix bypass', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gca-static-'));
    const webDir = path.join(tmpBase, 'web');
    try {
      assert.equal(resolveSafeStaticPath(webDir, '/'), path.join(webDir, 'index.html'));
      assert.equal(resolveSafeStaticPath(webDir, '/app.js'), path.join(webDir, 'app.js'));
      assert.equal(resolveSafeStaticPath(webDir, '/../runtime/config.json'), null);
      assert.equal(resolveSafeStaticPath(webDir, '/../web-secret/leak.txt'), null);
      assert.equal(resolveSafeStaticPath(webDir, '/%E0%A4%A'), null);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('parses HTTP byte ranges including suffix ranges and rejects invalid specs', () => {
    assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseByteRange('bytes=100-', 1000), { start: 100, end: 999 });
    assert.deepEqual(parseByteRange('bytes=-200', 1000), { start: 800, end: 999 });
    assert.equal(parseByteRange('bytes=1000-1200', 1000), null);
    assert.equal(parseByteRange('bytes=abc-def', 1000), null);
    assert.equal(parseByteRange('items=0-5', 1000), null);
  });

  it('backs up corrupted config.json instead of silently losing it', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gca-cfg-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'config.json'), '{broken json', 'utf8');
      const store = new ConfigStore(tmpDir);
      assert.equal(store.get().model, DEFAULT_CONFIG.model);
      const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('config.json.corrupted.'));
      assert.equal(backups.length, 1);

      store.update({ ackKeyword: '收到' });
      assert.equal(store.get().ackKeyword, '收到');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('WAV Utterance Boundary Detection & Non-Destructive Slicing', () => {
  it('defaults trim selection to ONLY lines[1] across filler + silence valley + greeting', () => {
    const sampleRate = 24000;
    const totalSec = 8.0;
    const totalFrames = sampleRate * totalSec;
    const pcmLen = totalFrames * 2;
    const wav = Buffer.alloc(44 + pcmLen);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + pcmLen, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(pcmLen, 40);

    // Utterance 0 (filler): 0.0s .. 2.2s; Silence valley: 2.2s .. 2.8s; Utterance 1 (lines[1]): 2.8s .. 8.0s
    for (let f = 0; f < totalFrames; f++) {
      const sec = f / sampleRate;
      const inSpeech = sec < 2.2 || sec >= 2.8;
      const sample = inSpeech ? Math.round(12000 * Math.sin((2 * Math.PI * 300 * f) / sampleRate)) : 0;
      wav.writeInt16LE(sample, 44 + f * 2);
    }

    const analysis = analyzeWavBuffer(wav, 160);
    assert.equal(analysis.silenceGaps.length, 1);

    const sug = computeSuggestedLine1Range(
      analysis,
      [
        {
          role: 'ROLE_VOICE',
          text: '我看到您发来的开场白文本了，我来为您准备。',
          time: '2026-12-05T03:14:06.000Z',
        },
        {
          role: 'ROLE_VOICE',
          text: '您好，我现在正忙，暂时不方便接电话。',
          time: '2026-12-05T03:14:08.900Z',
        },
      ],
      1.0
    );

    assert.equal(sug.hasFiller, true);
    assert.ok(sug.startSec >= 2.7 && sug.startSec <= 2.85, `Expected ~2.77s, got ${sug.startSec}s`);
    assert.equal(sug.endSec, 8.0);

    const sliced = sliceWavBuffer(wav, sug.startSec, sug.endSec);
    const parsed = parseWavBuffer(sliced);
    const rawSpan = 8.0 - sug.startSec;
    assert.ok(Math.abs(parsed.durationSec - rawSpan) < 0.05);

    // Verify non-destructive WSOLA speed stretch (1.25x) inside trimmer
    const stretched = sliceWavBuffer(wav, sug.startSec, sug.endSec, 1.25);
    const parsedStretched = parseWavBuffer(stretched);
    assert.ok(
      Math.abs(parsedStretched.durationSec - rawSpan / 1.25) < 0.12,
      `Expected ~${(rawSpan / 1.25).toFixed(2)}s at 1.25x, got ${parsedStretched.durationSec}s`
    );

    // Verify header-based WAV duration reading on disk
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gca-wav-'));
    try {
      const wavPath = path.join(tmpDir, 'sample.wav');
      fs.writeFileSync(wavPath, sliced);
      assert.ok(Math.abs(readWavDurationSec(wavPath) - rawSpan) < 0.05);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Phone Link UIA3 Watcher Event Parsing & Config Clamping', () => {
  it('parses valid watcher JSON lines and ignores noise', () => {
    const ring = parsePhoneLinkWatcherEvent(
      '{"event":"incoming_ring","caller":"王主任","sender":"Calls","acceptLabel":"Accept on PC"}'
    );
    assert.deepEqual(ring, {
      event: 'incoming_ring',
      caller: '王主任',
      sender: 'Calls',
      acceptLabel: 'Accept on PC',
    });

    const active = parsePhoneLinkWatcherEvent(
      '{"event":"call_active","caller":"王主任","mode":"Call on PC"}'
    );
    assert.deepEqual(active, {
      event: 'call_active',
      caller: '王主任',
      mode: 'Call on PC',
    });

    assert.equal(parsePhoneLinkWatcherEvent('not json'), null);
    assert.equal(parsePhoneLinkWatcherEvent('{"foo":"bar"}'), null);
  });

  it('clamps autoAnswerDelaySeconds safely within [0.5, 10]', () => {
    const low = sanitizeConfig({ autoAnswerDelaySeconds: 0.1 }, DEFAULT_CONFIG);
    assert.equal(low.autoAnswerDelaySeconds, 0.5);
    const high = sanitizeConfig({ autoAnswerDelaySeconds: 99 }, DEFAULT_CONFIG);
    assert.equal(high.autoAnswerDelaySeconds, 10);
    const disabled = sanitizeConfig({ phoneLinkEnabled: false }, DEFAULT_CONFIG);
    assert.equal(disabled.phoneLinkEnabled, false);
  });

  it('detects autonomous agy voice_session_end (hang_up_tool) after voice_session_start', () => {
    const activeLog =
      'I1206 13:37:37 [voice-rap] event voice_session_start map[end_reason:in_progress voice:Fola]\n';
    assert.equal(detectVoiceSessionEndReason(activeLog), null);

    const endedLog =
      activeLog +
      'I1206 13:38:36 [voice-rap] event voice_tool_call map[outcome:ok tool:hang_up]\n' +
      'I1206 13:38:38 [voice-rap] event voice_session_end map[duration_ms:63769 end_reason:hang_up_tool voice:Fola]\n';
    assert.equal(detectVoiceSessionEndReason(endedLog), 'hang_up_tool');
  });
});

describe('Built-In WASAPI AudioEngine Protocol, Config & Endpoint Auto-Detection', () => {
  it('sanitizes AudioRoutingConfig defaults and clamps monitorVolume safely', () => {
    const cfg = sanitizeConfig(
      {
        audioRouting: {
          enabled: true,
          takeoverPolicy: 'when_armed',
          autoBindAgy: true,
          downlinkSourceMode: 'endpoint_loopback',
          silentSinkId: ' {0.0.0.00000000}.{abc} ',
          aiMicRenderId: '',
          aiMicCaptureId: '',
          phoneMicRenderId: '',
          phoneMicCaptureId: '',
          monitorRenderId: '',
          simCaptureId: '',
          monitorEnabled: true,
          monitorVolume: 9.9,
          monitorIncludeCaller: true,
          monitorIncludeAi: false,
        },
      },
      DEFAULT_CONFIG
    );
    assert.equal(cfg.audioRouting.takeoverPolicy, 'when_armed');
    assert.equal(cfg.audioRouting.downlinkSourceMode, 'endpoint_loopback');
    assert.equal(cfg.audioRouting.silentSinkId, '{0.0.0.00000000}.{abc}');
    assert.equal(cfg.audioRouting.monitorVolume, 1.5);
    assert.equal(cfg.audioRouting.monitorIncludeAi, false);

    // Backwards compatibility: missing audioRouting inherits safe defaults
    const legacy = sanitizeConfig({ model: 'gemini-4-neon-low' }, DEFAULT_CONFIG);
    assert.equal(legacy.audioRouting.enabled, true);
    assert.equal(legacy.audioRouting.takeoverPolicy, 'on_call');
    assert.equal(legacy.audioRouting.autoBindAgy, true);
  });

  it('parses AudioEngine JSON-RPC responses and events including UTF-8 BOM', () => {
    const ready = parseAudioEngineLine('\uFEFF{"event":"ready","pid":1234,"btagPid":2692}');
    assert.deepEqual(ready, {
      kind: 'event',
      msg: { event: 'ready', pid: 1234, btagPid: 2692 },
    });

    const rpcOk = parseAudioEngineLine('{"id":"r1","ok":true,"data":{"loaded":true}}');
    assert.deepEqual(rpcOk, {
      kind: 'response',
      msg: { id: 'r1', ok: true, data: { loaded: true } },
    });

    const rpcErr = parseAudioEngineLine('{"id":"r2","ok":false,"error":"not found"}');
    assert.deepEqual(rpcErr, {
      kind: 'response',
      msg: { id: 'r2', ok: false, error: 'not found' },
    });

    assert.equal(parseAudioEngineLine('not json'), null);
    assert.equal(parseAudioEngineLine('{"foo":1}'), null);
  });

  it('prioritizes CallAssist self-contained driver endpoints over transitional virtual cables', () => {
    const ep = (partial: Partial<AudioEndpointInfo> & { id: string; name: string; flow: 'render' | 'capture' }): AudioEndpointInfo => ({
      isDefault: false,
      isDefaultComm: false,
      isVirtual: false,
      isBluetooth: false,
      isCallAssist: false,
      ...partial,
    });

    const render: AudioEndpointInfo[] = [
      ep({ id: '{r-bt}', name: '扬声器 (BT Speaker)', flow: 'render', isDefault: true, isBluetooth: true }),
      ep({ id: '{r-spdif}', name: 'Realtek Digital Output (Realtek(R) Audio)', flow: 'render' }),
      ep({ id: '{r-usb}', name: '扬声器 (USB DAC)', flow: 'render' }),
      ep({ id: '{r-vm1}', name: 'Voicemeeter Input (VB-Audio Voicemeeter VAIO)', flow: 'render', isVirtual: true }),
      ep({ id: '{r-vm2}', name: 'Voicemeeter AUX Input (VB-Audio Voicemeeter VAIO)', flow: 'render', isVirtual: true }),
      ep({ id: '{r-ca-sink}', name: 'CallAssist Silent Sink', flow: 'render', isVirtual: true, isCallAssist: true }),
      ep({ id: '{r-ca-ai}', name: 'CallAssist AI Mic Render', flow: 'render', isVirtual: true, isCallAssist: true }),
      ep({ id: '{r-ca-ph}', name: 'CallAssist Phone Mic Render', flow: 'render', isVirtual: true, isCallAssist: true }),
    ];
    const capture: AudioEndpointInfo[] = [
      ep({ id: '{c-usb}', name: '麦克风 (USB Mic)', flow: 'capture', isDefault: true }),
      ep({ id: '{c-vm1}', name: 'Voicemeeter Out B1 (VB-Audio Voicemeeter VAIO)', flow: 'capture', isVirtual: true }),
      ep({ id: '{c-vm2}', name: 'Voicemeeter Out B2 (VB-Audio Voicemeeter VAIO)', flow: 'capture', isVirtual: true }),
      ep({ id: '{c-ca-ai}', name: 'CallAssist AI Mic Capture', flow: 'capture', isVirtual: true, isCallAssist: true }),
      ep({ id: '{c-ca-ph}', name: 'CallAssist Phone Mic Capture', flow: 'capture', isVirtual: true, isCallAssist: true }),
    ];

    const rec = recommendAudioEndpoints(render, capture);
    assert.equal(rec.driverTier, 'callassist');
    assert.equal(rec.readyForPhoneRoute, true);
    assert.equal(rec.silentSinkId, '{r-ca-sink}');
    assert.equal(rec.aiMicRenderId, '{r-ca-ai}');
    assert.equal(rec.aiMicCaptureId, '{c-ca-ai}');
    assert.equal(rec.phoneMicRenderId, '{r-ca-ph}');
    assert.equal(rec.phoneMicCaptureId, '{c-ca-ph}');
    assert.equal(rec.monitorRenderId, '{r-usb}'); // prefers non-Bluetooth physical speaker
    assert.equal(rec.simCaptureId, '{c-usb}');

    // Without CallAssist endpoints, falls back cleanly to transitional VoiceMeeter endpoints
    const recVm = recommendAudioEndpoints(
      render.filter((d) => !d.isCallAssist),
      capture.filter((d) => !d.isCallAssist)
    );
    assert.equal(recVm.driverTier, 'voicemeeter');
    assert.equal(recVm.readyForPhoneRoute, true);
    assert.equal(recVm.aiMicRenderId, '{r-vm1}');
    assert.equal(recVm.phoneMicCaptureId, '{c-vm2}');

    // Offline explicit GUID gracefully falls back to auto-detected recommendation
    const eff = resolveEffectiveEndpoints(
      { ...DEFAULT_CONFIG.audioRouting, silentSinkId: '{r-offline-guid}', monitorRenderId: '{r-bt}' },
      { render, capture, btagPid: 100, defaultsTakenOver: false, savedDefaults: null, fetchedAt: Date.now() }
    );
    assert.equal(eff.silentSinkId, '{r-ca-sink}');
    assert.equal(eff.monitorRenderId, '{r-bt}');
  });
});

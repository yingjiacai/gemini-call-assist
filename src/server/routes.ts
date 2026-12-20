import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_ARCHIVE_PROMPT,
  DEFAULT_BAKE_PROMPT,
  DEFAULT_GREETING_TEXT,
  DEFAULT_PRE_CALL_PROMPT,
  DEFAULT_WORKSPACE_AGENTS_MD,
  VOICE_PERSONAS,
  maskConfigForClient,
  sanitizeConfig,
  type AppConfig,
  type ConfigStore,
  type VoicePersona,
} from '../config/schema.ts';
import type { CallDatabase } from '../db/store.ts';
import type { CallManager } from '../triggers/callManager.ts';
import {
  listRecentRealAgyContexts,
  readRealAgyContext,
} from '../agy/contextInspector.ts';
import { sendTestEmail } from '../notify/emailNotifier.ts';

export const STRICT_LOOPBACK_HOST = '127.0.0.1';

export function assertLoopbackHost(host: string): void {
  if (host !== STRICT_LOOPBACK_HOST) {
    throw new Error(
      `安全红线拦截：第一期严禁绑定非本机回环地址 (${host})，仅允许 ${STRICT_LOOPBACK_HOST}`
    );
  }
}

export function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return true;
  }
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(hostHeader.trim());
}

export function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function parseByteRange(
  rangeHeader: string,
  total: number
): { start: number; end: number } | null {
  if (!rangeHeader.startsWith('bytes=') || total <= 0) {
    return null;
  }
  const spec = rangeHeader.slice('bytes='.length).split(',')[0]?.trim() ?? '';
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) {
    return null;
  }

  let start: number;
  let end: number;
  if (!match[1]) {
    // Suffix byte range: bytes=-500
    const suffixLen = parseInt(match[2], 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return null;
    }
    start = Math.max(0, total - suffixLen);
    end = total - 1;
  } else {
    start = parseInt(match[1], 10);
    end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
    return null;
  }
  return { start, end };
}

export function resolveSafeStaticPath(webDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relRequest = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(webDir);
  const candidate = path.resolve(resolvedRoot, relRequest);
  const rel = path.relative(resolvedRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function pipeFileSafely(
  res: ServerResponse,
  filePath: string,
  opts?: { start?: number; end?: number }
): void {
  const stream = fs.createReadStream(filePath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: '读取文件流失败' });
    } else {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.pipe(res);
}

/**
 * Serves WAV audio with HTTP Range (206 Partial Content) support so HTML5 <audio> can seek arbitrarily.
 */
function serveWavWithRange(req: IncomingMessage, res: ServerResponse, wavPath: string): void {
  if (!fs.existsSync(wavPath)) {
    sendJson(res, 404, { error: '尚未录制开场白音频' });
    return;
  }
  const stat = fs.statSync(wavPath);
  const total = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, total);
    if (!parsed) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const { start, end } = parsed;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'audio/wav',
      'Cache-Control': 'no-store',
    });
    pipeFileSafely(res, wavPath, { start, end });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
    'Cache-Control': 'no-store',
  });
  pipeFileSafely(res, wavPath);
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export function createRequestHandler(deps: {
  webDir: string;
  configStore: ConfigStore;
  db: CallDatabase;
  callManager: CallManager;
}) {
  const { webDir, configStore, db, callManager } = deps;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const remote = req.socket.remoteAddress ?? '';
      if (
        remote &&
        remote !== '127.0.0.1' &&
        remote !== '::1' &&
        remote !== '::ffff:127.0.0.1'
      ) {
        sendJson(res, 403, { error: 'Loopback access only' });
        return;
      }

      if (!isAllowedLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: 'Invalid loopback Host header' });
        return;
      }

      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD' && !isAllowedLoopbackOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: 'Cross-origin mutation blocked' });
        return;
      }

      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (pathname === '/api/status' && method === 'GET') {
        const cfg = configStore.get();
        const baker = callManager.getBaker();
        const audioEngine = callManager.getAudioEngine();
        const refresh = urlObj.searchParams.get('refresh') === '1';
        let audioDevices = audioEngine.getCachedInventory();
        if (refresh || !audioDevices) {
          try {
            audioDevices = await audioEngine.refreshDevices(refresh);
          } catch {
            // fallback to cached
          }
        }
        sendJson(res, 200, {
          snapshot: callManager.getSnapshot(),
          config: maskConfigForClient(cfg),
          models: baker.listAvailableModels(refresh),
          voicePersonas: VOICE_PERSONAS,
          playbackDevices: baker.listPlaybackDevices(refresh),
          audioDevices,
          defaults: {
            workspaceAgentsMd: DEFAULT_WORKSPACE_AGENTS_MD,
            greetingText: DEFAULT_GREETING_TEXT,
            bakePromptTemplate: DEFAULT_BAKE_PROMPT,
            preCallPromptTemplate: DEFAULT_PRE_CALL_PROMPT,
            archivePromptTemplate: DEFAULT_ARCHIVE_PROMPT,
          },
        });
        return;
      }

      if (pathname === '/api/audio/devices' && method === 'GET') {
        const refresh = urlObj.searchParams.get('refresh') === '1';
        const audioEngine = callManager.getAudioEngine();
        const inventory = await audioEngine.refreshDevices(refresh);
        sendJson(res, 200, {
          inventory,
          snapshot: callManager.getSnapshot(),
        });
        return;
      }

      if (pathname === '/api/audio/monitor' && method === 'POST') {
        const body = await readJsonBody<{
          enabled?: boolean;
          volume?: number;
          includeCaller?: boolean;
          includeAi?: boolean;
        }>(req);
        const audioEngine = callManager.getAudioEngine();
        const monitor = await audioEngine.setMonitor(body);
        const cur = configStore.get();
        const updated = configStore.update({
          audioRouting: {
            ...cur.audioRouting,
            monitorEnabled: monitor.enabled,
            monitorVolume: monitor.volume,
            monitorIncludeCaller: monitor.includeCaller,
            monitorIncludeAi: monitor.includeAi,
          },
        });
        sendJson(res, 200, {
          monitor,
          config: maskConfigForClient(updated),
          snapshot: callManager.getSnapshot(),
        });
        return;
      }

      if (pathname === '/api/audio/self-test' && method === 'POST') {
        const body = await readJsonBody<{ channel?: 'uplink' | 'downlink' }>(req);
        const channel = body.channel === 'downlink' ? 'downlink' : 'uplink';
        const result = await callManager.getAudioEngine().runSelfTest(channel);
        sendJson(res, 200, {
          result,
          snapshot: callManager.getSnapshot(),
        });
        return;
      }

      if (pathname === '/api/audio/restore-defaults' && method === 'POST') {
        const restored = await callManager.getAudioEngine().restoreDefaults();
        sendJson(res, 200, {
          restored,
          snapshot: callManager.getSnapshot(),
        });
        return;
      }

      if (pathname === '/api/config' && method === 'PUT') {
        const patch = await readJsonBody<Partial<AppConfig>>(req);
        const updated = configStore.update(patch);
        callManager.onConfigUpdated(updated);
        sendJson(res, 200, {
          snapshot: callManager.getSnapshot(),
          config: maskConfigForClient(updated),
        });
        return;
      }

      if (pathname === '/api/greeting/bake' && method === 'POST') {
        const body = await readJsonBody<{
          greetingText?: string;
          bakePromptTemplate?: string;
          model?: string;
          voicePersona?: VoicePersona;
          voiceSpeed?: number;
        }>(req);

        const patch: Partial<AppConfig> = {};
        if (typeof body.greetingText === 'string' && body.greetingText.trim().length > 0) {
          patch.greetingText = body.greetingText;
        }
        if (
          typeof body.bakePromptTemplate === 'string' &&
          body.bakePromptTemplate.trim().length > 0
        ) {
          patch.bakePromptTemplate = body.bakePromptTemplate;
        }
        if (typeof body.model === 'string' && body.model.trim().length > 0) {
          patch.model = body.model;
        }
        if (typeof body.voicePersona === 'string') {
          patch.voicePersona = body.voicePersona;
        }
        if (typeof body.voiceSpeed === 'number') {
          patch.voiceSpeed = body.voiceSpeed;
        }
        if (Object.keys(patch).length > 0) {
          const updated = configStore.update(patch);
          callManager.onConfigUpdated(updated);
        }

        const greeting = await callManager.bakeGreeting();
        sendJson(res, 200, {
          greeting,
          trimInfo: callManager.getBaker().getTrimInfo(configStore.get().voiceSpeed),
          snapshot: callManager.getSnapshot(),
          config: maskConfigForClient(configStore.get()),
        });
        return;
      }

      if (pathname === '/api/greeting/trim-info' && method === 'GET') {
        const trimInfo = callManager.getBaker().getTrimInfo(configStore.get().voiceSpeed);
        sendJson(res, 200, { trimInfo });
        return;
      }

      if (pathname === '/api/greeting/trim' && method === 'POST') {
        const body = await readJsonBody<{
          startSec?: number;
          endSec?: number;
          outputSpeed?: number;
          resetToRaw?: boolean;
        }>(req);
        const greeting = callManager.trimGreeting(body);
        const trimInfo = callManager.getBaker().getTrimInfo(configStore.get().voiceSpeed);
        sendJson(res, 200, {
          greeting,
          trimInfo,
          snapshot: callManager.getSnapshot(),
        });
        return;
      }

      if (pathname === '/api/greeting/audio' && method === 'GET') {
        serveWavWithRange(req, res, callManager.getBaker().getWavPath());
        return;
      }

      if (pathname === '/api/greeting/raw-audio' && method === 'GET') {
        const baker = callManager.getBaker();
        const rawPath = fs.existsSync(baker.getRawWavPath())
          ? baker.getRawWavPath()
          : baker.getWavPath();
        serveWavWithRange(req, res, rawPath);
        return;
      }

      if (pathname === '/api/agy/raw-context' && method === 'GET') {
        const requestedId = urlObj.searchParams.get('id') ?? '';
        if (requestedId) {
          sendJson(res, 200, { context: readRealAgyContext(requestedId) });
          return;
        }
        const activeId = callManager.getActiveConversationId();
        const bakeId = callManager.getBaker().getStatus(configStore.get()).conversationId;
        const priorityIds = [activeId, bakeId].filter((x): x is string => Boolean(x));
        sendJson(res, 200, {
          activeConversationId: activeId,
          activeContext: activeId ? readRealAgyContext(activeId) : null,
          bakeConversationId: bakeId,
          bakeContext: bakeId ? readRealAgyContext(bakeId) : null,
          recentContexts: listRecentRealAgyContexts(8, priorityIds),
        });
        return;
      }

      if (pathname === '/api/arm' && method === 'POST') {
        const body = await readJsonBody<{ armed?: boolean }>(req);
        const snapshot = callManager.setArmed(Boolean(body.armed));
        sendJson(res, 200, { snapshot });
        return;
      }

      if (pathname === '/api/call/simulate' && method === 'POST') {
        const body = await readJsonBody<{ callerDisplay?: string }>(req);
        await callManager.startIncomingCall(body.callerDisplay ?? '模拟来电 (138-0013-8000)', true);
        sendJson(res, 200, { snapshot: callManager.getSnapshot() });
        return;
      }

      if (pathname === '/api/call/mute' && method === 'POST') {
        const muted = callManager.toggleMute();
        sendJson(res, 200, { muted, snapshot: callManager.getSnapshot() });
        return;
      }

      if (pathname === '/api/call/prompt' && method === 'POST') {
        const body = await readJsonBody<{ text?: string }>(req);
        await callManager.injectPrompt(body.text ?? '');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/call/hangup' && method === 'POST') {
        const record = await callManager.hangupCurrentCall();
        sendJson(res, 200, { record, snapshot: callManager.getSnapshot() });
        return;
      }

      if (pathname === '/api/calls' && method === 'GET') {
        sendJson(res, 200, { calls: db.list(100) });
        return;
      }

      if (pathname.startsWith('/api/calls/') && pathname.endsWith('/resend-email') && method === 'POST') {
        const rawId = pathname.slice('/api/calls/'.length, -'/resend-email'.length);
        const id = decodeURIComponent(rawId);
        const record = await callManager.resendCallEmail(id);
        sendJson(res, 200, { record });
        return;
      }

      if (pathname.startsWith('/api/calls/') && method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/calls/'.length));
        const deleted = db.delete(id);
        sendJson(res, 200, { deleted });
        return;
      }

      if (pathname === '/api/smtp/test' && method === 'POST') {
        const body = await readJsonBody<{ smtp?: Partial<AppConfig['smtp']> }>(req);
        const merged = sanitizeConfig(
          { smtp: body.smtp as AppConfig['smtp'] },
          configStore.get()
        );
        await sendTestEmail(merged.smtp);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      const safePath = resolveSafeStaticPath(webDir, pathname);
      if (!safePath) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      pipeFileSafely(res, safePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 400, { error: msg });
      } else {
        res.destroy();
      }
    }
  };
}

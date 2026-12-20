import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VoiceTalkerLine } from './wavTools.ts';

export interface PlannerTranscriptStep {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt: string;
  model?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  thinking?: string;
  content?: string;
  toolCalls?: unknown[];
}

export interface VoiceChatSession {
  startedAt: string;
  stoppedAt: string;
  summary?: string;
  lines: VoiceTalkerLine[];
}

export interface RealAgyContext {
  conversationId: string;
  updatedAt: string;
  transcriptPath: string;
  voiceChatPath: string;
  plannerSteps: PlannerTranscriptStep[];
  voiceChats: VoiceChatSession[];
}

export function getAgyCliDataDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function extractConversationIdFromLog(logPath: string): string | null {
  if (!fs.existsSync(logPath)) {
    return null;
  }
  try {
    const txt = fs.readFileSync(logPath, 'utf8');
    const matches = [...txt.matchAll(/Created conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)];
    if (matches.length > 0) {
      return matches[matches.length - 1][1];
    }
  } catch {
    // ignore
  }
  return null;
}

export function getLatestPlannerResponse(
  conversationId: string,
  minStepIndex = 1
): PlannerTranscriptStep | null {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return null;
  }
  const dir = getAgyCliDataDir();
  const jsonlPath = path.join(dir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(jsonlPath)) {
    return null;
  }
  let latest: PlannerTranscriptStep | null = null;
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (
        typeof obj.step_index === 'number' &&
        obj.step_index >= minStepIndex &&
        obj.type === 'PLANNER_RESPONSE' &&
        obj.status === 'DONE'
      ) {
        latest = {
          stepIndex: obj.step_index,
          source: String(obj.source ?? ''),
          type: String(obj.type ?? ''),
          status: String(obj.status ?? ''),
          createdAt: String(obj.created_at ?? ''),
          model: typeof obj.model === 'string' ? obj.model : undefined,
          inputTokens: typeof obj.input_tokens === 'number' ? obj.input_tokens : undefined,
          cacheReadTokens:
            typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : undefined,
          outputTokens: typeof obj.output_tokens === 'number' ? obj.output_tokens : undefined,
          thinking: typeof obj.thinking === 'string' ? obj.thinking : undefined,
          content: typeof obj.content === 'string' ? obj.content : undefined,
          toolCalls: Array.isArray(obj.tool_calls) ? obj.tool_calls : undefined,
        };
      }
    }
  } catch {
    // ignore partial line write
  }
  return latest;
}

export function isPlannerTurnDone(conversationId: string, minStepIndex = 1): boolean {
  return getLatestPlannerResponse(conversationId, minStepIndex) !== null;
}

export function readVoiceChatSessions(conversationId: string): VoiceChatSession[] {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return [];
  }
  const voiceChatPath = path.join(getAgyCliDataDir(), 'voice_chats', `${conversationId}.json`);
  if (!fs.existsSync(voiceChatPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(voiceChatPath, 'utf8')) as {
      chats?: Array<{
        startedAt?: string;
        stoppedAt?: string;
        summary?: string;
        lines?: VoiceTalkerLine[];
      }>;
    };
    if (!Array.isArray(parsed.chats)) {
      return [];
    }
    return parsed.chats.map((c) => ({
      startedAt: c.startedAt ?? '',
      stoppedAt: c.stoppedAt ?? '',
      summary: c.summary,
      lines: Array.isArray(c.lines) ? c.lines : [],
    }));
  } catch {
    return [];
  }
}

/**
 * Scans an agy CLI session log starting at `fromIndex` for a fatal turn executor error
 * (e.g. HTTP 429 RESOURCE_EXHAUSTED or transport failure) and returns a concise summary.
 */
export function detectExecutorErrorInLog(logContent: string, fromIndex = 0): string | null {
  const slice = fromIndex > 0 ? logContent.slice(fromIndex) : logContent;
  const matches = [...slice.matchAll(/agent executor error:\s*([^\r\n]+)/gi)];
  if (matches.length === 0) {
    return null;
  }
  const rawErr = matches[matches.length - 1][1].trim();
  if (/ResourceExhausted|HTTP\s*429|RESOURCE_EXHAUSTED/i.test(rawErr)) {
    const resetMatch = rawErr.match(/Resets in\s+([0-9hms]+)/i);
    return resetMatch
      ? `HTTP 429 模型配额已达上限（约 ${resetMatch[1]} 后重置）`
      : 'HTTP 429 模型配额已达上限';
  }
  return rawErr.length > 140 ? `${rawErr.slice(0, 140)}…` : rawErr;
}

export function readRealAgyContext(conversationId: string): RealAgyContext | null {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return null;
  }
  const baseDir = getAgyCliDataDir();
  const fullJsonlPath = path.join(
    baseDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl'
  );
  const compactJsonlPath = path.join(
    baseDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const transcriptPath = fs.existsSync(fullJsonlPath) ? fullJsonlPath : compactJsonlPath;
  const voiceChatPath = path.join(baseDir, 'voice_chats', `${conversationId}.json`);

  const hasTranscript = fs.existsSync(transcriptPath);
  const hasVoice = fs.existsSync(voiceChatPath);
  if (!hasTranscript && !hasVoice) {
    return null;
  }

  let latestMtime = 0;
  const plannerSteps: PlannerTranscriptStep[] = [];
  if (hasTranscript) {
    try {
      const st = fs.statSync(transcriptPath);
      latestMtime = Math.max(latestMtime, st.mtimeMs);
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed) as Record<string, unknown>;
          plannerSteps.push({
            stepIndex: Number(item.step_index ?? 0),
            source: String(item.source ?? ''),
            type: String(item.type ?? ''),
            status: String(item.status ?? ''),
            createdAt: String(item.created_at ?? ''),
            model: typeof item.model === 'string' ? item.model : undefined,
            inputTokens: typeof item.input_tokens === 'number' ? item.input_tokens : undefined,
            cacheReadTokens:
              typeof item.cache_read_tokens === 'number' ? item.cache_read_tokens : undefined,
            outputTokens: typeof item.output_tokens === 'number' ? item.output_tokens : undefined,
            thinking: typeof item.thinking === 'string' ? item.thinking : undefined,
            content: typeof item.content === 'string' ? item.content : undefined,
            toolCalls: Array.isArray(item.tool_calls) ? item.tool_calls : undefined,
          });
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore
    }
  }

  const voiceChats: VoiceChatSession[] = [];
  if (hasVoice) {
    try {
      const st = fs.statSync(voiceChatPath);
      latestMtime = Math.max(latestMtime, st.mtimeMs);
      const parsed = JSON.parse(fs.readFileSync(voiceChatPath, 'utf8')) as {
        chats?: Array<{
          startedAt?: string;
          stoppedAt?: string;
          summary?: string;
          lines?: VoiceTalkerLine[];
        }>;
      };
      if (Array.isArray(parsed.chats)) {
        for (const c of parsed.chats) {
          voiceChats.push({
            startedAt: c.startedAt ?? '',
            stoppedAt: c.stoppedAt ?? '',
            summary: c.summary,
            lines: Array.isArray(c.lines) ? c.lines : [],
          });
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    conversationId,
    updatedAt: latestMtime > 0 ? new Date(latestMtime).toISOString() : new Date().toISOString(),
    transcriptPath,
    voiceChatPath,
    plannerSteps,
    voiceChats,
  };
}

export function listRecentRealAgyContexts(
  limit = 8,
  priorityIds: string[] = []
): RealAgyContext[] {
  const baseDir = getAgyCliDataDir();
  const voiceDir = path.join(baseDir, 'voice_chats');
  const brainDir = path.join(baseDir, 'brain');
  const candidates = new Map<string, number>();

  if (fs.existsSync(voiceDir)) {
    for (const f of fs.readdirSync(voiceDir)) {
      if (f.endsWith('.json')) {
        const id = f.slice(0, -5);
        if (/^[0-9a-f-]{36}$/i.test(id)) {
          try {
            candidates.set(id, fs.statSync(path.join(voiceDir, f)).mtimeMs);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  if (fs.existsSync(brainDir)) {
    for (const d of fs.readdirSync(brainDir)) {
      if (/^[0-9a-f-]{36}$/i.test(d)) {
        const tf = path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(tf)) {
          try {
            const m = fs.statSync(tf).mtimeMs;
            candidates.set(d, Math.max(candidates.get(d) ?? 0, m));
          } catch {
            // ignore
          }
        }
      }
    }
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of priorityIds) {
    if (id && /^[0-9a-f-]{36}$/i.test(id) && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  const sortedIds = [...candidates.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);

  for (const id of sortedIds) {
    if (orderedIds.length >= limit) break;
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  const results: RealAgyContext[] = [];
  for (const id of orderedIds.slice(0, limit)) {
    const ctx = readRealAgyContext(id);
    if (ctx) {
      results.push(ctx);
    }
  }
  return results;
}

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

export function isPlannerTurnDone(conversationId: string, minStepIndex = 1): boolean {
  const dir = getAgyCliDataDir();
  const jsonlPath = path.join(dir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(jsonlPath)) {
    return false;
  }
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line) as {
        step_index?: number;
        type?: string;
        status?: string;
      };
      if (
        typeof obj.step_index === 'number' &&
        obj.step_index >= minStepIndex &&
        obj.type === 'PLANNER_RESPONSE' &&
        obj.status === 'DONE'
      ) {
        return true;
      }
    }
  } catch {
    // ignore partial line write
  }
  return false;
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

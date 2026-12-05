export type LiveVoiceState = 'starting' | 'speaking' | 'listening' | 'muted';

export interface ParsedLiveTelemetry {
  voiceState: LiveVoiceState | null;
  callerAsr: string | null;
}

export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(Number(n) || 1, 4)))
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-_]/g, '');
}

export function parseLiveTelemetry(cleanedChunk: string): ParsedLiveTelemetry {
  let voiceState: LiveVoiceState | null = null;
  let callerAsr: string | null = null;

  const stateMatch = cleanedChunk.match(
    /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)(starting|speaking|listening|muted)(?=\s*·|\s+f6\b)/i
  );
  if (stateMatch) {
    voiceState = stateMatch[1].toLowerCase() as LiveVoiceState;
  }

  const youMatch = cleanedChunk.match(/You:\s*([^·\r\n]+?)(?=\s*·\s*f6|\s*esc\s+hang|$)/i);
  if (youMatch) {
    const text = youMatch[1].trim();
    if (text.length > 0) {
      callerAsr = text;
    }
  }

  return { voiceState, callerAsr };
}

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
    const text = youMatch[1].replace(/^(?:\.\.\.|…)+/, '').trim();
    if (text.length > 0) {
      callerAsr = text;
    }
  }

  return { voiceState, callerAsr };
}

const PUNCT_OR_SPACE_RE = /[\s，。？！、,.?!：:；;“”"'…·-]/;

function normalizeForOverlap(s: string): string {
  return s.replace(/[\s，。？！、,.?!：:；;“”"'…·-]/g, '');
}

/**
 * Finds the raw end index in `raw` right after the first `normLen` non-punctuation characters.
 */
function rawIndexAfterNormalizedLength(raw: string, normLen: number): number {
  let count = 0;
  for (let i = 0; i < raw.length; i++) {
    if (!PUNCT_OR_SPACE_RE.test(raw[i])) {
      count++;
      if (count >= normLen) {
        return i + 1;
      }
    }
  }
  return raw.length;
}

/**
 * Collapses noisy 200ms incremental TUI status-bar ASR partials
 * (e.g. ["您可以", "您可以直接", "您可以直接报一下微信号", "...报一下微信号，我帮您记下来"])
 * into clean, non-redundant utterances.
 */
export function compactAsrPartials(rawPartials: string[]): string[] {
  const result: string[] = [];

  for (const raw of rawPartials) {
    const cleaned = raw.replace(/^(?:\.\.\.|…)+/, '').trim();
    if (!cleaned) continue;
    const normNew = normalizeForOverlap(cleaned);
    if (!normNew) continue;

    if (result.length === 0) {
      result.push(cleaned);
      continue;
    }

    const prev = result[result.length - 1];
    const normPrev = normalizeForOverlap(prev);

    // Case 1: Identical or new is already a substring of prev -> skip
    if (normNew === normPrev || normPrev.includes(normNew)) {
      continue;
    }

    // Case 2: New extends prev (e.g. "把这件" -> "把这件事记录下来") -> replace in place
    if (normNew.startsWith(normPrev) || normNew.includes(normPrev)) {
      result[result.length - 1] = cleaned;
      continue;
    }

    // Case 3: Status bar scrolled horizontally with overlap between prev suffix and new prefix
    let merged = false;
    const maxNormOverlap = Math.min(normPrev.length, normNew.length);
    for (let normLen = maxNormOverlap; normLen >= 4; normLen--) {
      const suffix = normPrev.slice(-normLen);
      if (normNew.startsWith(suffix)) {
        const cutIdx = rawIndexAfterNormalizedLength(cleaned, normLen);
        const tail = cleaned.slice(cutIdx);
        result[result.length - 1] = tail ? prev + tail : prev;
        merged = true;
        break;
      }
    }
    if (merged) {
      continue;
    }

    // Case 4: Fuzzy rewrite of the same in-progress phrase (common prefix >= 60% of shorter string)
    const minLen = Math.min(normPrev.length, normNew.length);
    let commonPrefix = 0;
    while (commonPrefix < minLen && normPrev[commonPrefix] === normNew[commonPrefix]) {
      commonPrefix++;
    }
    if (minLen >= 4 && commonPrefix >= Math.ceil(minLen * 0.6)) {
      if (normNew.length >= normPrev.length) {
        result[result.length - 1] = cleaned;
      }
      continue;
    }

    result.push(cleaned);
  }

  return result;
}

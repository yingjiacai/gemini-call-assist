export type LiveVoiceState = 'starting' | 'speaking' | 'listening' | 'muted';

export interface ParsedLiveTelemetry {
  voiceState: LiveVoiceState | null;
  callerAsr: string | null;
}

const WIDE_CONT = '\0';

function charDisplayWidth(cp: number): 0 | 1 | 2 {
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    cp === 0xfeff
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Lightweight stateful VT100/ConPTY screen grid.
 * Reconstructs full rendered lines even when Windows ConPTY sends incremental
 * cursor-positioned diffs (e.g. updating only the delta characters after `You: `)
 * or splits ANSI escape sequences across PTY `onData` chunks.
 */
export class TerminalScreen {
  private readonly cols: number;
  private readonly rows: number;
  private grid: string[][];
  private row = 0;
  private col = 0;
  private savedRow = 0;
  private savedCol = 0;
  private pending = '';

  constructor(cols = 140, rows = 36) {
    this.cols = Math.max(20, cols);
    this.rows = Math.max(5, rows);
    this.grid = this.createEmptyGrid();
  }

  private createEmptyRow(): string[] {
    return new Array<string>(this.cols).fill(' ');
  }

  private createEmptyGrid(): string[][] {
    return Array.from({ length: this.rows }, () => this.createEmptyRow());
  }

  private clampRow(r: number): number {
    return Math.max(0, Math.min(this.rows - 1, r));
  }

  private clampCol(c: number): number {
    return Math.max(0, Math.min(this.cols - 1, c));
  }

  private lineFeed(): void {
    if (this.row < this.rows - 1) {
      this.row++;
    } else {
      this.grid.shift();
      this.grid.push(this.createEmptyRow());
    }
  }

  private clearCellSafe(r: number, c: number): void {
    if (r < 0 || r >= this.rows || c < 0 || c >= this.cols) {
      return;
    }
    const line = this.grid[r];
    if (line[c] === WIDE_CONT && c > 0) {
      line[c - 1] = ' ';
    } else if (c + 1 < this.cols && line[c + 1] === WIDE_CONT) {
      line[c + 1] = ' ';
    }
    line[c] = ' ';
  }

  private putGlyph(glyph: string, width: 1 | 2): void {
    if (this.col >= this.cols || (width === 2 && this.col + 1 >= this.cols)) {
      this.col = 0;
      this.lineFeed();
    }
    this.clearCellSafe(this.row, this.col);
    if (width === 2) {
      this.clearCellSafe(this.row, this.col + 1);
    }
    const line = this.grid[this.row];
    line[this.col] = glyph;
    if (width === 2) {
      line[this.col + 1] = WIDE_CONT;
    }
    this.col += width;
  }

  private eraseInLine(mode: number): void {
    const line = this.grid[this.row];
    const curCol = this.clampCol(this.col);
    if (mode === 2) {
      this.grid[this.row] = this.createEmptyRow();
    } else if (mode === 1) {
      if (curCol + 1 < this.cols && line[curCol + 1] === WIDE_CONT) {
        line[curCol + 1] = ' ';
      }
      for (let c = 0; c <= curCol; c++) {
        line[c] = ' ';
      }
    } else {
      if (line[curCol] === WIDE_CONT && curCol > 0) {
        line[curCol - 1] = ' ';
      }
      for (let c = curCol; c < this.cols; c++) {
        line[c] = ' ';
      }
    }
  }

  private eraseInDisplay(mode: number): void {
    if (mode === 2 || mode === 3) {
      this.grid = this.createEmptyGrid();
    } else if (mode === 1) {
      for (let r = 0; r < this.row; r++) {
        this.grid[r] = this.createEmptyRow();
      }
      this.eraseInLine(1);
    } else {
      this.eraseInLine(0);
      for (let r = this.row + 1; r < this.rows; r++) {
        this.grid[r] = this.createEmptyRow();
      }
    }
  }

  private handleCsi(rawParams: string, finalChar: string): void {
    const isPrivate =
      rawParams.startsWith('?') ||
      rawParams.startsWith('>') ||
      rawParams.startsWith('!') ||
      rawParams.startsWith('=');
    const paramStr = isPrivate ? rawParams.slice(1) : rawParams;
    const nums = paramStr.length > 0 ? paramStr.split(';').map((s) => parseInt(s, 10) || 0) : [];
    const n0 = nums[0] ?? 0;

    if (isPrivate) {
      if (
        (finalChar === 'h' || finalChar === 'l') &&
        (nums.includes(1049) || nums.includes(47) || nums.includes(1047))
      ) {
        this.grid = this.createEmptyGrid();
        this.row = 0;
        this.col = 0;
      }
      return;
    }

    switch (finalChar) {
      case 'H':
      case 'f': {
        const targetRow = (nums[0] || 1) - 1;
        const targetCol = (nums[1] || 1) - 1;
        this.row = this.clampRow(targetRow);
        this.col = this.clampCol(targetCol);
        break;
      }
      case 'A':
        this.row = this.clampRow(this.row - (n0 || 1));
        break;
      case 'B':
        this.row = this.clampRow(this.row + (n0 || 1));
        break;
      case 'C':
        this.col = this.clampCol(this.col + (n0 || 1));
        break;
      case 'D':
        this.col = this.clampCol(this.col - (n0 || 1));
        break;
      case 'E':
        this.row = this.clampRow(this.row + (n0 || 1));
        this.col = 0;
        break;
      case 'F':
        this.row = this.clampRow(this.row - (n0 || 1));
        this.col = 0;
        break;
      case 'G':
        this.col = this.clampCol((n0 || 1) - 1);
        break;
      case 'd':
        this.row = this.clampRow((n0 || 1) - 1);
        break;
      case 'K':
        this.eraseInLine(n0);
        break;
      case 'J':
        this.eraseInDisplay(n0);
        break;
      case 'X': {
        const count = n0 || 1;
        for (let k = 0; k < count && this.col + k < this.cols; k++) {
          this.clearCellSafe(this.row, this.col + k);
        }
        break;
      }
      case 'P': {
        const count = Math.min(n0 || 1, this.cols - this.clampCol(this.col));
        const curCol = this.clampCol(this.col);
        this.clearCellSafe(this.row, curCol);
        const line = this.grid[this.row];
        line.splice(curCol, count);
        while (line.length < this.cols) {
          line.push(' ');
        }
        if (line[curCol] === WIDE_CONT) {
          line[curCol] = ' ';
        }
        break;
      }
      case '@': {
        const count = Math.min(n0 || 1, this.cols - this.clampCol(this.col));
        const curCol = this.clampCol(this.col);
        this.clearCellSafe(this.row, curCol);
        const line = this.grid[this.row];
        line.splice(curCol, 0, ...new Array<string>(count).fill(' '));
        line.length = this.cols;
        if (line[this.cols - 1] !== WIDE_CONT && line[this.cols - 1] !== ' ') {
          const lastCp = line[this.cols - 1].codePointAt(0);
          if (lastCp !== undefined && charDisplayWidth(lastCp) === 2) {
            line[this.cols - 1] = ' ';
          }
        }
        break;
      }
      case 'L': {
        const count = Math.min(n0 || 1, this.rows - this.row);
        for (let k = 0; k < count; k++) {
          this.grid.splice(this.row, 0, this.createEmptyRow());
          this.grid.pop();
        }
        break;
      }
      case 'M': {
        const count = Math.min(n0 || 1, this.rows - this.row);
        for (let k = 0; k < count; k++) {
          this.grid.splice(this.row, 1);
          this.grid.push(this.createEmptyRow());
        }
        break;
      }
      case 's':
        this.savedRow = this.row;
        this.savedCol = this.col;
        break;
      case 'u':
        this.row = this.clampRow(this.savedRow);
        this.col = this.clampCol(this.savedCol);
        break;
      default:
        break;
    }
  }

  public write(chunk: string): void {
    if (!chunk) {
      return;
    }
    const data = this.pending + chunk;
    this.pending = '';

    let i = 0;
    while (i < data.length) {
      const code = data.charCodeAt(i);

      if (code === 0x1b) {
        if (i + 1 >= data.length) {
          this.pending = data.slice(i);
          return;
        }
        const next = data[i + 1];
        if (next === '[') {
          let j = i + 2;
          while (j < data.length) {
            const c = data.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) {
              break;
            }
            j++;
          }
          if (j >= data.length) {
            if (data.length - i < 256) {
              this.pending = data.slice(i);
              return;
            }
            i += 2;
            continue;
          }
          this.handleCsi(data.slice(i + 2, j), data[j]);
          i = j + 1;
          continue;
        }
        if (next === ']') {
          let j = i + 2;
          let found = false;
          while (j < data.length) {
            if (data.charCodeAt(j) === 0x07) {
              j += 1;
              found = true;
              break;
            }
            if (data.charCodeAt(j) === 0x1b && j + 1 < data.length && data[j + 1] === '\\') {
              j += 2;
              found = true;
              break;
            }
            j++;
          }
          if (!found) {
            if (data.length - i < 2048) {
              this.pending = data.slice(i);
              return;
            }
            i += 2;
            continue;
          }
          i = j;
          continue;
        }
        if (next === 'P' || next === '_' || next === '^') {
          let j = i + 2;
          let found = false;
          while (j < data.length) {
            if (data.charCodeAt(j) === 0x1b && j + 1 < data.length && data[j + 1] === '\\') {
              j += 2;
              found = true;
              break;
            }
            j++;
          }
          if (!found) {
            if (data.length - i < 2048) {
              this.pending = data.slice(i);
              return;
            }
            i += 2;
            continue;
          }
          i = j;
          continue;
        }
        if (next === '(' || next === ')' || next === '*' || next === '+') {
          if (i + 2 >= data.length) {
            this.pending = data.slice(i);
            return;
          }
          i += 3;
          continue;
        }
        if (next === '7') {
          this.savedRow = this.row;
          this.savedCol = this.col;
        } else if (next === '8') {
          this.row = this.clampRow(this.savedRow);
          this.col = this.clampCol(this.savedCol);
        } else if (next === 'M') {
          if (this.row > 0) {
            this.row--;
          } else {
            this.grid.unshift(this.createEmptyRow());
            this.grid.pop();
          }
        }
        i += 2;
        continue;
      }

      if (code === 0x0d) {
        this.col = 0;
        i++;
        continue;
      }
      if (code === 0x0a) {
        this.lineFeed();
        i++;
        continue;
      }
      if (code === 0x08) {
        this.col = Math.max(0, this.col - 1);
        i++;
        continue;
      }
      if (code === 0x09) {
        this.col = this.clampCol((Math.floor(this.col / 8) + 1) * 8);
        i++;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        i++;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff && i + 1 >= data.length) {
        this.pending = data.slice(i);
        return;
      }

      const cp = data.codePointAt(i)!;
      const charLen = cp > 0xffff ? 2 : 1;
      const glyph = data.slice(i, i + charLen);
      i += charLen;

      const w = charDisplayWidth(cp);
      if (w !== 0) {
        this.putGlyph(glyph, w);
      }
    }
  }

  public getLines(): string[] {
    return this.grid.map((cells) => {
      let out = '';
      for (const c of cells) {
        if (c !== WIDE_CONT) {
          out += c;
        }
      }
      return out.replace(/\s+$/, '');
    });
  }

  public getText(): string {
    return this.getLines()
      .filter((line) => line.length > 0)
      .join('\n');
  }
}

export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(Number(n) || 1, 4)))
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-_]/g, '');
}

const VOICE_STATUS_LINE_RE = /(?:Live\s+\d{2}:\d{2}|f6\s+(?:un)?mute|esc\s+hang)/i;
const VOICE_STATE_RE =
  /(?:Live\s+\d{2}:\d{2}\s*·\s*|\b)(starting|speaking|listening|muted)(?=\s*·|\s+f6\b)/gi;
const YOU_ASR_RE = /You:\s*([^·\r\n]+?)(?=\s*·\s*f6|\s*·\s*esc|\s*esc\s+hang|$)/gi;

function extractTelemetryFromLines(lines: string[]): ParsedLiveTelemetry {
  let voiceState: LiveVoiceState | null = null;
  let callerAsr: string | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!voiceState) {
      const matches = [...line.matchAll(VOICE_STATE_RE)];
      if (matches.length > 0) {
        voiceState = matches[matches.length - 1][1].toLowerCase() as LiveVoiceState;
      }
    }
    if (!callerAsr) {
      const matches = [...line.matchAll(YOU_ASR_RE)];
      for (let m = matches.length - 1; m >= 0; m--) {
        const text = matches[m][1].replace(/^(?:\.\.\.|…)+/, '').trim();
        if (text.length > 0) {
          callerAsr = text;
          break;
        }
      }
    }
    if (voiceState && callerAsr) {
      break;
    }
  }

  return { voiceState, callerAsr };
}

export function parseLiveTelemetry(cleanedChunk: string): ParsedLiveTelemetry {
  const lines = cleanedChunk
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    return { voiceState: null, callerAsr: null };
  }

  const statusLines = lines.filter((l) => VOICE_STATUS_LINE_RE.test(l));
  const primary = statusLines.length > 0 ? extractTelemetryFromLines(statusLines) : { voiceState: null, callerAsr: null };
  if (primary.voiceState && primary.callerAsr) {
    return primary;
  }

  const fallback = extractTelemetryFromLines(lines);
  return {
    voiceState: primary.voiceState ?? fallback.voiceState,
    callerAsr: primary.callerAsr ?? fallback.callerAsr,
  };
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

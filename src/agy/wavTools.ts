import fs from 'node:fs';

export interface ParsedWavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataLength: number;
  totalFrames: number;
  durationSec: number;
}

export interface SilenceGap {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface SpeechSegment {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface WavAnalysis {
  sampleRate: number;
  durationSec: number;
  peaks: number[];
  silenceGaps: SilenceGap[];
  segments: SpeechSegment[];
}

export interface VoiceTalkerLine {
  role: string;
  text: string;
  time: string;
  spokenChars?: number;
}

export function parseWavBuffer(buf: Buffer): ParsedWavInfo {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('无效的 WAV 文件格式');
  }

  let pos = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let blockAlign = 2;
  let gotFmt = false;
  let dataOffset = -1;
  let dataLength = 0;

  while (pos + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', pos, pos + 4);
    const chunkSize = buf.readUInt32LE(pos + 4);
    pos += 8;
    if (chunkId === 'fmt ' && pos + 16 <= buf.length) {
      channels = buf.readUInt16LE(pos + 2);
      sampleRate = buf.readUInt32LE(pos + 4);
      blockAlign = buf.readUInt16LE(pos + 12);
      bitsPerSample = buf.readUInt16LE(pos + 14);
      gotFmt = true;
    } else if (chunkId === 'data') {
      dataOffset = pos;
      dataLength = Math.min(chunkSize, buf.length - pos);
      break;
    }
    pos += chunkSize + (chunkSize & 1);
  }

  if (!gotFmt || dataOffset < 0 || blockAlign <= 0) {
    throw new Error('WAV 文件缺少 fmt 或 data 块');
  }

  const totalFrames = Math.floor(dataLength / blockAlign);
  const durationSec = Number((totalFrames / sampleRate).toFixed(3));
  return {
    sampleRate,
    channels,
    bitsPerSample,
    blockAlign,
    dataOffset,
    dataLength,
    totalFrames,
    durationSec,
  };
}

function readFramePeak(buf: Buffer, frameIdx: number, info: ParsedWavInfo): number {
  const base = info.dataOffset + frameIdx * info.blockAlign;
  if (info.bitsPerSample === 16) {
    let pk = 0;
    for (let c = 0; c < info.channels; c++) {
      const sample = buf.readInt16LE(base + c * 2);
      const abs = sample === -32768 ? 32767 : Math.abs(sample);
      if (abs > pk) pk = abs;
    }
    return pk;
  }
  return 0;
}

export function analyzeWavBuffer(buf: Buffer, barCount = 220): WavAnalysis {
  const info = parseWavBuffer(buf);
  if (info.totalFrames === 0) {
    return {
      sampleRate: info.sampleRate,
      durationSec: 0,
      peaks: [],
      silenceGaps: [],
      segments: [],
    };
  }

  // 1. Compute normalized waveform bars for UI canvas
  const bars = Math.max(32, Math.min(600, barCount));
  const framesPerBar = Math.max(1, Math.floor(info.totalFrames / bars));
  const rawBarPeaks: number[] = [];
  let globalPeak = 1;

  for (let b = 0; b < bars; b++) {
    const startF = b * framesPerBar;
    const endF = b === bars - 1 ? info.totalFrames : Math.min(info.totalFrames, (b + 1) * framesPerBar);
    let pk = 0;
    for (let f = startF; f < endF; f++) {
      const v = readFramePeak(buf, f, info);
      if (v > pk) pk = v;
    }
    rawBarPeaks.push(pk);
    if (pk > globalPeak) globalPeak = pk;
  }

  const peaks = rawBarPeaks.map((v) => Number((v / globalPeak).toFixed(3)));

  // 2. Scan 20ms windows to detect silence valleys & speech segments
  const winFrames = Math.max(1, Math.floor((info.sampleRate * 20) / 1000));
  const numWins = Math.ceil(info.totalFrames / winFrames);
  const silenceThreshold = 550; // ~ -35 dBFS in 16-bit PCM
  const minSilenceWins = 8; // >= 160ms contiguous silence

  const winSilent: boolean[] = new Array(numWins);
  for (let w = 0; w < numWins; w++) {
    const sF = w * winFrames;
    const eF = Math.min(info.totalFrames, (w + 1) * winFrames);
    let pk = 0;
    for (let f = sF; f < eF; f++) {
      const v = readFramePeak(buf, f, info);
      if (v > pk) pk = v;
    }
    winSilent[w] = pk < silenceThreshold;
  }

  const silenceGaps: SilenceGap[] = [];
  let runStart = -1;
  for (let w = 0; w <= numWins; w++) {
    const isSil = w < numWins ? winSilent[w] : false;
    if (isSil && runStart < 0) {
      runStart = w;
    } else if (!isSil && runStart >= 0) {
      const runLen = w - runStart;
      if (runLen >= minSilenceWins) {
        const startSec = Number(((runStart * winFrames) / info.sampleRate).toFixed(3));
        const endSec = Number((Math.min(info.totalFrames, w * winFrames) / info.sampleRate).toFixed(3));
        silenceGaps.push({
          startSec,
          endSec,
          durationSec: Number((endSec - startSec).toFixed(3)),
        });
      }
      runStart = -1;
    }
  }

  const segments: SpeechSegment[] = [];
  let cursor = 0;
  for (const gap of silenceGaps) {
    if (gap.startSec - cursor >= 0.08) {
      segments.push({
        startSec: Number(cursor.toFixed(3)),
        endSec: gap.startSec,
        durationSec: Number((gap.startSec - cursor).toFixed(3)),
      });
    }
    cursor = gap.endSec;
  }
  if (info.durationSec - cursor >= 0.08) {
    segments.push({
      startSec: Number(cursor.toFixed(3)),
      endSec: info.durationSec,
      durationSec: Number((info.durationSec - cursor).toFixed(3)),
    });
  }

  return {
    sampleRate: info.sampleRate,
    durationSec: info.durationSec,
    peaks,
    silenceGaps,
    segments,
  };
}

/**
 * Computes the default trim range keeping ONLY lines[1] (the main greeting after the filler acknowledgment).
 */
export function computeSuggestedLine1Range(
  analysis: WavAnalysis,
  voiceLines: VoiceTalkerLine[],
  voiceSpeed: number
): {
  startSec: number;
  endSec: number;
  hasFiller: boolean;
  fillerText: string;
  targetText: string;
  reason: string;
} {
  const dur = analysis.durationSec;
  const spoken = voiceLines.filter((l) => l.role === 'ROLE_VOICE' && l.text.trim().length > 0);
  const safeSpeed = voiceSpeed > 0.1 ? voiceSpeed : 1.0;

  if (spoken.length >= 2) {
    const first = spoken[0];
    const target = spoken[spoken.length - 1];
    const fillers = spoken
      .slice(0, -1)
      .map((l) => l.text.trim())
      .join(' ');

    const t0 = Date.parse(first.time);
    const tTarget = Date.parse(target.time);
    let approxStart = 0;
    if (Number.isFinite(t0) && Number.isFinite(tTarget) && tTarget > t0) {
      approxStart = (tTarget - t0) / 1000 / safeSpeed;
    }

    // Snap approxStart to the nearest silence valley between utterances
    let chosenStart = -1;
    if (approxStart > 0.25 && approxStart < dur - 0.3) {
      const candidates = analysis.silenceGaps.filter(
        (g) =>
          g.endSec > 0.35 &&
          g.endSec < dur - 0.35 &&
          Math.abs(g.endSec - approxStart) <= 1.8
      );
      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          const distA = Math.abs(a.endSec - approxStart) - a.durationSec * 0.35;
          const distB = Math.abs(b.endSec - approxStart) - b.durationSec * 0.35;
          return distA - distB;
        });
        chosenStart = Math.max(0, Number((candidates[0].endSec - 0.03).toFixed(2)));
      } else {
        chosenStart = Number(Math.max(0, approxStart - 0.15).toFixed(2));
      }
    } else if (analysis.silenceGaps.length > 0) {
      const earlyGap = analysis.silenceGaps.find((g) => g.endSec >= 0.8 && g.endSec <= dur * 0.6);
      if (earlyGap) {
        chosenStart = Math.max(0, Number((earlyGap.endSec - 0.03).toFixed(2)));
      }
    }

    if (chosenStart > 0 && chosenStart < dur - 0.2) {
      return {
        startSec: chosenStart,
        endSec: Number(dur.toFixed(2)),
        hasFiller: true,
        fillerText: fillers,
        targetText: target.text.trim(),
        reason: `已根据 voice_chats 时间戳与静音谷自动定位 lines[${spoken.length - 1}] 起点 (${chosenStart}s)`,
      };
    }
  }

  if (spoken.length === 1) {
    return {
      startSec: 0,
      endSec: Number(dur.toFixed(2)),
      hasFiller: false,
      fillerText: '',
      targetText: spoken[0].text.trim(),
      reason: '本次语音模型仅输出了 1 段正文（无开头垫话）',
    };
  }

  // Fallback when voice_chats metadata is unavailable: look for a distinct early silence valley
  const fallbackGap = analysis.silenceGaps.find(
    (g) => g.durationSec >= 0.22 && g.startSec >= 0.9 && g.endSec <= dur * 0.55
  );
  if (fallbackGap) {
    const startSec = Math.max(0, Number((fallbackGap.endSec - 0.03).toFixed(2)));
    return {
      startSec,
      endSec: Number(dur.toFixed(2)),
      hasFiller: true,
      fillerText: '（前段语音，疑似开头垫话）',
      targetText: '（静音谷后的主段语音）',
      reason: `已按波形静音谷 (${fallbackGap.startSec}s~${fallbackGap.endSec}s) 定位正文起点`,
    };
  }

  return {
    startSec: 0,
    endSec: Number(dur.toFixed(2)),
    hasFiller: false,
    fillerText: '',
    targetText: '',
    reason: '未检测到分段垫话，默认保留全段',
  };
}

/**
 * Pitch-preserving WSOLA time-stretcher for 16-bit PCM buffers.
 */
export function timeStretchPcm16(
  pcm: Buffer,
  sampleRate: number,
  channels: number,
  speedRatio: number
): Buffer {
  const ratio = Math.max(0.5, Math.min(3.0, speedRatio));
  if (Math.abs(ratio - 1.0) <= 0.015) {
    return pcm;
  }

  const blockAlign = channels * 2;
  const inFrames = Math.floor(pcm.length / blockAlign);
  const winFrames = Math.max(64, Math.floor((sampleRate * 30) / 1000)); // 30ms window
  const halfWin = Math.floor(winFrames / 2); // 15ms synthesis hop
  const searchMax = Math.max(16, Math.floor((sampleRate * 8) / 1000)); // ±8ms alignment search

  if (inFrames < winFrames * 2) {
    return pcm;
  }

  // Read mono-summed reference for pitch-period correlation + per-channel samples
  const monoRef = new Float32Array(inFrames);
  const chanData: Int16Array[] = [];
  for (let c = 0; c < channels; c++) {
    chanData.push(new Int16Array(inFrames));
  }
  for (let f = 0; f < inFrames; f++) {
    let sum = 0;
    const base = f * blockAlign;
    for (let c = 0; c < channels; c++) {
      const s = pcm.readInt16LE(base + c * 2);
      chanData[c][f] = s;
      sum += s;
    }
    monoRef[f] = sum / channels;
  }

  const estOutFrames = Math.ceil(inFrames / ratio) + winFrames * 2;
  const outChans = chanData.map(() => new Float32Array(estOutFrames));
  const weightAccum = new Float32Array(estOutFrames);
  const hann = new Float32Array(winFrames);
  for (let i = 0; i < winFrames; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winFrames - 1)));
  }

  let analysisPos = 0;
  let synthPos = 0;
  const analysisStep = halfWin * ratio;
  const overlapCheck = Math.max(16, Math.floor(halfWin / 2));

  while (Math.floor(analysisPos) + winFrames + searchMax < inFrames && synthPos + winFrames < estOutFrames) {
    const targetPos = Math.round(analysisPos);
    let bestOffset = 0;

    if (synthPos > 0) {
      let bestCorr = -Infinity;
      const minOff = Math.max(-targetPos, -searchMax);
      const maxOff = Math.min(inFrames - winFrames - targetPos - 1, searchMax);

      for (let off = minOff; off <= maxOff; off += 2) {
        let dot = 0;
        let norm = 1e-6;
        const candStart = targetPos + off;
        for (let k = 0; k < overlapCheck; k++) {
          const w = Math.max(0.05, weightAccum[synthPos + k]);
          const prev = outChans[0][synthPos + k] / w;
          const cand = monoRef[candStart + k];
          dot += prev * cand;
          norm += cand * cand;
        }
        const score = dot / Math.sqrt(norm);
        if (score > bestCorr) {
          bestCorr = score;
          bestOffset = off;
        }
      }
    }

    const chosenStart = targetPos + bestOffset;
    for (let i = 0; i < winFrames; i++) {
      const w = hann[i];
      weightAccum[synthPos + i] += w;
      for (let c = 0; c < channels; c++) {
        outChans[c][synthPos + i] += chanData[c][chosenStart + i] * w;
      }
    }

    synthPos += halfWin;
    analysisPos += analysisStep;
  }

  const finalFrames = Math.min(synthPos + halfWin, estOutFrames);
  const outBuf = Buffer.alloc(finalFrames * blockAlign);
  for (let f = 0; f < finalFrames; f++) {
    const w = weightAccum[f];
    const base = f * blockAlign;
    for (let c = 0; c < channels; c++) {
      const val = w > 1e-4 ? outChans[c][f] / w : 0;
      const clamped = Math.max(-32768, Math.min(32767, Math.round(val)));
      outBuf.writeInt16LE(clamped, base + c * 2);
    }
  }
  return outBuf;
}

/**
 * Non-destructively slices a 16-bit PCM WAV buffer between [startSec, endSec],
 * optionally applies pitch-preserving WSOLA speedRatio, and adds a 12ms anti-click fade.
 */
export function sliceWavBuffer(
  buf: Buffer,
  startSec: number,
  endSec: number,
  speedRatio = 1.0
): Buffer {
  const info = parseWavBuffer(buf);
  const clampedStart = Math.max(0, Math.min(info.durationSec, startSec));
  const clampedEnd = Math.max(clampedStart + 0.05, Math.min(info.durationSec, endSec));

  const startFrame = Math.max(0, Math.min(info.totalFrames - 1, Math.round(clampedStart * info.sampleRate)));
  const endFrame = Math.max(startFrame + 1, Math.min(info.totalFrames, Math.round(clampedEnd * info.sampleRate)));

  let slicedPcm: Buffer = Buffer.from(
    buf.subarray(info.dataOffset + startFrame * info.blockAlign, info.dataOffset + endFrame * info.blockAlign)
  );

  if (info.bitsPerSample === 16 && Math.abs(speedRatio - 1.0) > 0.015) {
    slicedPcm = timeStretchPcm16(slicedPcm, info.sampleRate, info.channels, speedRatio);
  }

  const frameCount = Math.floor(slicedPcm.length / info.blockAlign);
  const pcmByteLen = frameCount * info.blockAlign;

  // Apply gentle 12ms linear fade-in/out on cut edges to prevent speaker clicks
  if (info.bitsPerSample === 16 && frameCount > 8) {
    const fadeFrames = Math.min(Math.floor(frameCount / 4), Math.floor((info.sampleRate * 12) / 1000));
    if ((startFrame > 0 || Math.abs(speedRatio - 1.0) > 0.015) && fadeFrames > 1) {
      for (let f = 0; f < fadeFrames; f++) {
        const gain = f / fadeFrames;
        for (let c = 0; c < info.channels; c++) {
          const off = f * info.blockAlign + c * 2;
          slicedPcm.writeInt16LE(Math.round(slicedPcm.readInt16LE(off) * gain), off);
        }
      }
    }
    if ((endFrame < info.totalFrames || Math.abs(speedRatio - 1.0) > 0.015) && fadeFrames > 1) {
      for (let f = 0; f < fadeFrames; f++) {
        const gain = f / fadeFrames;
        const frameIdx = frameCount - 1 - f;
        for (let c = 0; c < info.channels; c++) {
          const off = frameIdx * info.blockAlign + c * 2;
          slicedPcm.writeInt16LE(Math.round(slicedPcm.readInt16LE(off) * gain), off);
        }
      }
    }
  }

  const out = Buffer.alloc(44 + pcmByteLen);
  const byteRate = info.sampleRate * info.blockAlign;
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + pcmByteLen, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(info.channels, 22);
  out.writeUInt32LE(info.sampleRate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(info.blockAlign, 32);
  out.writeUInt16LE(info.bitsPerSample, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(pcmByteLen, 40);
  slicedPcm.copy(out, 44, 0, pcmByteLen);
  return out;
}

export function readWavDurationSec(wavPath: string): number {
  if (!fs.existsSync(wavPath)) {
    return 0;
  }
  try {
    const buf = fs.readFileSync(wavPath);
    const info = parseWavBuffer(buf);
    return Math.max(0, Number(info.durationSec.toFixed(2)));
  } catch {
    try {
      const stat = fs.statSync(wavPath);
      return Math.max(0, Number(((stat.size - 44) / (24000 * 2)).toFixed(2)));
    } catch {
      return 0;
    }
  }
}

export function sliceWavFile(
  rawWavPath: string,
  outWavPath: string,
  startSec: number,
  endSec: number,
  speedRatio = 1.0
): {
  durationSec: number;
  bytes: number;
} {
  const rawBuf = fs.readFileSync(rawWavPath);
  const outBuf = sliceWavBuffer(rawBuf, startSec, endSec, speedRatio);
  fs.writeFileSync(outWavPath, outBuf);
  const info = parseWavBuffer(outBuf);
  return {
    durationSec: Number(info.durationSec.toFixed(2)),
    bytes: outBuf.length,
  };
}

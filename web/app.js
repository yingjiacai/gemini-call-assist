const $ = (id) => document.getElementById(id);

let currentSnapshot = null;
let serverDefaults = null;
let callTimerInterval = null;
let activeTimerStartMs = null;
let audioVersionCounter = Date.now();
let wsHasConnectedOnce = false;

// Waveform trimmer state
let currentTrimInfo = null;
let trimStartSec = 0;
let trimEndSec = 0;
let trimOutputSpeed = 1.0;
let dragMode = null; // 'start' | 'end' | null
let previewAudio = null;
let previewRaf = null;
let previewPlayheadSec = -1;

// Raw disk context cache
let recentRawContexts = [];
let latestAudioInventory = null;

const PERSONA_NOTES = {
  Fola: 'Fola（官方默认 · 温和自然）',
  Lora: 'Lora（亲切清晰）',
  Cleo: 'Cleo（轻快明朗）',
  Tari: 'Tari（沉稳干练）',
  Arlo: 'Arlo（温和男声）',
  Gero: 'Gero（稳重低沉）',
  Finn: 'Finn（年轻明快）',
  Neno: 'Neno（柔和自然）',
  Olin: 'Olin（浑厚清晰）',
};

function showToast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.style.borderColor = isError ? '#ef4444' : '#3b82f6';
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3800);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function renderTemplateClient(tpl, vars) {
  return (tpl || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : `{{${k}}}`
  );
}

// =========================================================================
// Real Dual-Model Context Renderer (transcript_full.jsonl + voice_chats.json)
// =========================================================================
function renderRealContextHtml(ctx) {
  if (!ctx) {
    return '<div class="empty-tip-sm">暂无对应的落盘会话记录。</div>';
  }

  const allVoiceLines = [];
  for (const chat of ctx.voiceChats || []) {
    for (const ln of chat.lines || []) {
      allVoiceLines.push(ln);
    }
  }

  const voiceHtml =
    allVoiceLines.length === 0
      ? '<div class="empty-tip-sm">该会话尚未产生语音开口记录（或语音通话尚未结束落盘）。</div>'
      : allVoiceLines
          .map((ln, idx) => {
            const roleLabel =
              ln.role === 'ROLE_VOICE'
                ? `🔊 ROLE_VOICE · lines[${idx}]（前端语音员 jetski_voice_talker）`
                : ln.role === 'ROLE_USER'
                  ? `🎤 ROLE_USER · 麦克风拾音识别`
                  : `🔀 ${ln.role}`;
            const timeStr = ln.time ? new Date(ln.time).toLocaleTimeString('zh-CN', { hour12: false, fractionalSecondDigits: 3 }) : '';
            return `<div class="raw-step-card raw-step-voice">
              <div style="display:flex;justify-content:space-between;gap:8px;">
                <strong>${escapeHtml(roleLabel)}</strong>
                <span class="tl-time">${escapeHtml(timeStr)}</span>
              </div>
              ${ln.text ? `<pre class="raw-step-pre">${escapeHtml(ln.text)}</pre>` : ''}
            </div>`;
          })
          .join('');

  const stepsHtml =
    !ctx.plannerSteps || ctx.plannerSteps.length === 0
      ? '<div class="empty-tip-sm">该会话无主模型文本轮记录。</div>'
      : ctx.plannerSteps
          .map((st) => {
            const cls = st.source === 'USER_EXPLICIT' ? 'raw-step-user' : 'raw-step-model';
            const tokenMeta =
              st.inputTokens != null
                ? ` · model=${st.model || '-'} · in=${st.inputTokens} (cache=${st.cacheReadTokens || 0}) · out=${st.outputTokens || 0}`
                : '';
            const thinkingBlock = st.thinking
              ? `<div style="margin-top:4px;color:#fcd34d;font-size:11.5px;">💭 thinking: ${escapeHtml(st.thinking.trim())}</div>`
              : '';
            const toolsBlock =
              st.toolCalls && st.toolCalls.length > 0
                ? `<pre class="raw-step-pre" style="color:#93c5fd;">🛠️ tool_calls: ${escapeHtml(JSON.stringify(st.toolCalls, null, 2))}</pre>`
                : '';
            return `<div class="raw-step-card ${cls}">
              <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <strong>Step #${st.stepIndex} · ${escapeHtml(st.source)} / ${escapeHtml(st.type)}${escapeHtml(tokenMeta)}</strong>
                <span class="tl-time">${escapeHtml(st.createdAt)}</span>
              </div>
              ${thinkingBlock}
              ${st.content ? `<pre class="raw-step-pre">${escapeHtml(st.content)}</pre>` : ''}
              ${toolsBlock}
            </div>`;
          })
          .join('');

  return `
    <div class="raw-ctx-section">
      <div class="raw-ctx-title">
        <span>① 前端语音播报模型（jetski_voice_talker · <code>voice_chats/${escapeHtml(ctx.conversationId)}.json</code>）</span>
      </div>
      ${voiceHtml}
    </div>
    <div class="raw-ctx-section">
      <div class="raw-ctx-title">
        <span>② 后台主模型（Cascade Planner · <code>brain/${escapeHtml(ctx.conversationId)}/.../transcript_full.jsonl</code>）</span>
      </div>
      ${stepsHtml}
    </div>
  `;
}

async function loadRawDiskContexts(preferredId = '') {
  try {
    const data = await api('/api/agy/raw-context');
    recentRawContexts = data.recentContexts || [];
    const sel = $('rawCtxSessionSelect');
    const prevVal = preferredId || sel.value || data.activeConversationId || data.bakeConversationId || '';
    sel.innerHTML = '';

    if (recentRawContexts.length === 0) {
      sel.innerHTML = '<option value="">暂无落盘会话记录</option>';
      $('rawCtxViewerBox').innerHTML = '<div class="empty-tip-sm">未找到任何会话记录。</div>';
      return;
    }

    for (const ctx of recentRawContexts) {
      const opt = document.createElement('option');
      opt.value = ctx.conversationId;
      const t = new Date(ctx.updatedAt).toLocaleTimeString('zh-CN', { hour12: false });
      const tags = [];
      if (ctx.conversationId === data.activeConversationId) tags.push('当前预热/通话');
      if (ctx.conversationId === data.bakeConversationId) tags.push('当前开场白录制');
      const voiceCount = (ctx.voiceChats || []).reduce((n, c) => n + (c.lines?.length || 0), 0);
      const firstModel = (ctx.plannerSteps || []).find((s) => s.model)?.model || 'voice';
      opt.textContent = `[${t}] ${ctx.conversationId.slice(0, 8)}… · ${firstModel} · 语音 ${voiceCount} 句${tags.length ? ' · ★' + tags.join('/') : ''}`;
      sel.appendChild(opt);
    }

    const exists = recentRawContexts.some((c) => c.conversationId === prevVal);
    sel.value = exists ? prevVal : recentRawContexts[0].conversationId;
    renderSelectedRawDiskContext();
  } catch (err) {
    $('rawCtxViewerBox').innerHTML = `<div class="empty-tip-sm">读取失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderSelectedRawDiskContext() {
  const id = $('rawCtxSessionSelect').value;
  const found = recentRawContexts.find((c) => c.conversationId === id);
  $('rawCtxViewerBox').innerHTML = renderRealContextHtml(found);
}

// =========================================================================
// Non-Destructive Greeting Waveform Trimmer (Defaulting to ONLY lines[1])
// =========================================================================
function stopTrimPreview() {
  if (previewRaf) {
    cancelAnimationFrame(previewRaf);
    previewRaf = null;
  }
  if (previewAudio) {
    previewAudio.pause();
    previewAudio = null;
  }
  previewPlayheadSec = -1;
  $('previewTrimRangeBtn').textContent = '▶️ 试听选区与倍速';
  drawWaveformCanvas();
}

function drawWaveformCanvas() {
  const canvas = $('trimWaveformCanvas');
  if (!canvas || !currentTrimInfo) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const dur = Math.max(0.01, currentTrimInfo.rawDurationSec);
  const peaks = currentTrimInfo.peaks || [];

  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, W, H);

  const startX = Math.max(0, Math.min(W, (trimStartSec / dur) * W));
  const endX = Math.max(startX + 2, Math.min(W, (trimEndSec / dur) * W));

  // Highlight kept region [startX, endX] & shade discarded regions
  ctx.fillStyle = 'rgba(239, 68, 68, 0.09)';
  if (startX > 0) ctx.fillRect(0, 0, startX, H);
  if (endX < W) ctx.fillRect(endX, 0, W - endX, H);

  ctx.fillStyle = 'rgba(16, 185, 129, 0.11)';
  ctx.fillRect(startX, 0, endX - startX, H);

  // Draw detected silence gap dashed guides
  ctx.save();
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  for (const gap of currentTrimInfo.silenceGaps || []) {
    const gx = (gap.endSec / dur) * W;
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, H);
    ctx.stroke();
  }
  ctx.restore();

  // Draw waveform bars
  const n = peaks.length || 1;
  const barStep = W / n;
  const barW = Math.max(1.5, barStep * 0.68);
  const midY = H / 2;

  for (let i = 0; i < peaks.length; i++) {
    const x = i * barStep + (barStep - barW) / 2;
    const centerSec = ((i + 0.5) / n) * dur;
    const inKeep = centerSec >= trimStartSec && centerSec <= trimEndSec;
    const amp = Math.max(0.04, peaks[i]);
    const halfH = amp * (H * 0.42);

    ctx.fillStyle = inKeep ? '#34d399' : 'rgba(248, 113, 113, 0.42)';
    ctx.fillRect(x, midY - halfH, barW, halfH * 2);
  }

  // Selection border & draggable handles
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 2;
  ctx.strokeRect(startX, 1, Math.max(2, endX - startX), H - 2);

  // Left handle
  ctx.fillStyle = '#3b82f6';
  ctx.fillRect(Math.max(0, startX - 4), 0, 8, H);
  ctx.fillStyle = '#fff';
  ctx.fillRect(Math.max(1, startX - 1), H / 2 - 12, 2, 24);

  // Right handle
  ctx.fillStyle = '#3b82f6';
  ctx.fillRect(Math.min(W - 8, endX - 4), 0, 8, H);
  ctx.fillStyle = '#fff';
  ctx.fillRect(Math.min(W - 3, endX - 1), H / 2 - 12, 2, 24);

  // Live preview playhead needle
  if (previewPlayheadSec >= 0 && previewPlayheadSec <= dur) {
    const px = (previewPlayheadSec / dur) * W;
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, H);
    ctx.stroke();
  }
}

function syncTrimControlsFromState() {
  if (!currentTrimInfo) return;
  const dur = currentTrimInfo.rawDurationSec;
  trimStartSec = Math.max(0, Math.min(dur - 0.1, Number(trimStartSec.toFixed(2))));
  trimEndSec = Math.max(trimStartSec + 0.1, Math.min(dur, Number(trimEndSec.toFixed(2))));
  trimOutputSpeed = Math.max(0.75, Math.min(2.0, Number((trimOutputSpeed || 1.0).toFixed(2))));

  const rawBakedSpeed = currentTrimInfo.rawBakedSpeed || 1.0;
  const rawSelectedSec = trimEndSec - trimStartSec;
  const effectiveRatio = trimOutputSpeed / rawBakedSpeed;
  const finalOutSec = rawSelectedSec / effectiveRatio;

  $('trimStartInput').max = String(dur);
  $('trimEndInput').max = String(dur);
  $('trimStartInput').value = trimStartSec.toFixed(2);
  $('trimEndInput').value = trimEndSec.toFixed(2);
  $('trimSpeedInput').value = trimOutputSpeed.toFixed(2);
  $('trimSelectedDur').textContent = `${finalOutSec.toFixed(2)}s（选区 ${rawSelectedSec.toFixed(2)}s · ${trimOutputSpeed}x）`;

  $('waveformMidLabel').textContent = `${(dur / 2).toFixed(2)}s`;
  $('waveformEndLabel').textContent = `${dur.toFixed(2)}s`;

  const cmpBox = $('trimUtteranceCompare');
  if (currentTrimInfo.hasFiller) {
    cmpBox.innerHTML = `
      <div class="utt-discard">🗑️ <strong>切除前段 lines[0]（0.00s ~ ${trimStartSec.toFixed(2)}s）</strong>：${escapeHtml(currentTrimInfo.fillerText || '（开头垫话段）')}</div>
      <div class="utt-keep">✅ <strong>保留正文 lines[1]（${trimStartSec.toFixed(2)}s ~ ${trimEndSec.toFixed(2)}s）</strong>：${escapeHtml(currentTrimInfo.targetText || '（开场白正文段）')}</div>
    `;
  } else if (currentTrimInfo.targetText) {
    cmpBox.innerHTML = `
      <div class="utt-keep">✅ <strong>当前识别语音内容（${trimStartSec.toFixed(2)}s ~ ${trimEndSec.toFixed(2)}s）</strong>：${escapeHtml(currentTrimInfo.targetText)}</div>
    `;
  } else {
    cmpBox.innerHTML = '';
  }

  drawWaveformCanvas();
}

async function openTrimPanel(forceSnapLine1 = false) {
  try {
    const { trimInfo } = await api('/api/greeting/trim-info');
    currentTrimInfo = trimInfo;
    $('greetingTrimmerBox').classList.remove('hidden');
    $('trimReasonText').textContent = trimInfo.reason || '可自由拖动左右蓝色手柄调整剪切起止秒数与输出语速';

    // Default to keeping ONLY lines[1] when opening on untrimmed audio (or when explicitly requested)
    if (forceSnapLine1 || !trimInfo.isTrimmed) {
      trimStartSec = trimInfo.suggestedStartSec;
      trimEndSec = trimInfo.suggestedEndSec;
    } else {
      trimStartSec = trimInfo.trimStartSec;
      trimEndSec = trimInfo.trimEndSec;
    }
    trimOutputSpeed = trimInfo.outputSpeed || 1.0;

    $('bakeRawCtxContent').innerHTML = renderRealContextHtml(trimInfo.realContext);
    syncTrimControlsFromState();
  } catch (err) {
    showToast(err.message, true);
  }
}

function setupWaveformPointerEvents() {
  const canvas = $('trimWaveformCanvas');
  if (!canvas) return;

  const clientXToSec = (clientX) => {
    if (!currentTrimInfo) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * currentTrimInfo.rawDurationSec;
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!currentTrimInfo) return;
    stopTrimPreview();
    const sec = clientXToSec(e.clientX);
    const distStart = Math.abs(sec - trimStartSec);
    const distEnd = Math.abs(sec - trimEndSec);
    dragMode = distStart <= distEnd ? 'start' : 'end';
    canvas.setPointerCapture(e.pointerId);

    if (dragMode === 'start') {
      trimStartSec = Math.min(sec, trimEndSec - 0.15);
    } else {
      trimEndSec = Math.max(sec, trimStartSec + 0.15);
    }
    syncTrimControlsFromState();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!dragMode || !currentTrimInfo) return;
    const sec = clientXToSec(e.clientX);
    if (dragMode === 'start') {
      trimStartSec = Math.max(0, Math.min(sec, trimEndSec - 0.15));
    } else {
      trimEndSec = Math.min(currentTrimInfo.rawDurationSec, Math.max(sec, trimStartSec + 0.15));
    }
    syncTrimControlsFromState();
  });

  const endDrag = () => {
    dragMode = null;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
}

// =========================================================================
// Main UI Previews & State Sync
// =========================================================================
function updateLivePreviews() {
  const greeting = $('greetingTextInput').value.trim();
  const bakeTpl = $('bakePromptInput').value;
  const renderedBake = renderTemplateClient(bakeTpl, {
    greetingText: greeting || '（开场白为空）',
  });
  $('renderedBakePreview').textContent = renderedBake;

  const len = greeting.length;
  const estSec = Math.max(2, Math.round(len / 4.2));
  $('greetingCharHint').textContent = `${len} 字（1.0x 原速预计约 ${estSec} 秒，录后可在剪切器内无损调倍速）`;

  const simCaller = $('simCallerInput').value.trim() || '王主任 (138-0013-8000)';
  const preTpl = $('preCallPromptInput').value;
  $('renderedPreCallPreview').textContent = renderTemplateClient(preTpl, {
    greetingText: greeting || '（开场白为空）',
    caller: simCaller,
  });

  if (!currentSnapshot) return;
  const g = currentSnapshot.greeting;
  const selectedVoice = $('voicePersonaSelect').value || 'Fola';
  const badge = $('greetingSyncBadge');

  if (g.baking) {
    badge.className = 'badge badge-warn';
    badge.textContent = '🎙️ 原声合成录制中...';
  } else if (!g.exists) {
    badge.className = 'badge badge-warn';
    badge.textContent = '⚠️ 尚未生成开场白录音';
  } else if (
    greeting !== (g.bakedText || '').trim() ||
    (g.bakedPrompt && renderedBake.trim() !== g.bakedPrompt.trim()) ||
    selectedVoice !== (g.bakedVoicePersona || 'Fola')
  ) {
    badge.className = 'badge badge-warn';
    badge.textContent = `⚠️ 台词/朗读Prompt/音色已改动（现录音为 ${g.bakedVoicePersona}），请重新录制`;
  } else if (g.hasFillerDetected && !g.isTrimmed) {
    badge.className = 'badge badge-warn';
    badge.textContent = `✂️ 待切除开头垫话 (${g.bakedVoicePersona} · 原长 ${g.rawDurationSec}s)`;
  } else {
    badge.className = 'badge badge-armed';
    badge.textContent = `✅ 原声就绪 (${g.bakedVoicePersona} · ${g.bakedVoiceSpeed || 1}x · ${g.durationSec}s)`;
  }
}

function renderTimeline(entries) {
  const countEl = $('timelineCount');
  const box = $('liveTimelineContainer');
  if (!entries || entries.length === 0) {
    countEl.textContent = '0';
    box.innerHTML =
      '<div class="empty-tip-sm">当前无活跃 agy 实例。开启「待命代接」或点击「发起本机模拟来电」即可实时透视每一步上下文。</div>';
    return;
  }
  countEl.textContent = String(entries.length);
  box.innerHTML = entries
    .map(
      (item) => `<div class="tl-item tl-${escapeHtml(item.kind)}">
        <div class="tl-head">
          <span>#${item.seq} ${escapeHtml(item.title)}</span>
          <span class="tl-time">${escapeHtml(item.time)}</span>
        </div>
        <div class="tl-body">${escapeHtml(item.body)}</div>
      </div>`
    )
    .join('');
}

function renderSnapshot(snap) {
  currentSnapshot = snap;
  const stateBadge = $('systemStateBadge');
  const armBtn = $('armToggleBtn');

  if (snap.state === 'OFF') {
    stateBadge.className = 'badge badge-off';
    stateBadge.textContent = '已关闭 OFF';
    armBtn.className = 'btn btn-master-off';
    armBtn.textContent = '开启待命代接';
    armBtn.disabled = false;
  } else if (snap.state === 'ARMED') {
    stateBadge.className = 'badge badge-armed';
    stateBadge.textContent = '🟢 待命中 ARMED';
    armBtn.className = 'btn btn-master-armed';
    armBtn.textContent = '关闭代接 (OFF)';
    armBtn.disabled = false;
  } else if (snap.state === 'IN_CALL') {
    stateBadge.className = 'badge badge-call';
    stateBadge.textContent = '📞 通话进行中';
    armBtn.disabled = true;
  } else if (snap.state === 'SUMMARIZING') {
    stateBadge.className = 'badge badge-warn';
    stateBadge.textContent = '📝 正在归档留言...';
    armBtn.disabled = true;
  }

  const wpMap = {
    idle: '空闲',
    warming: '⏳ 正在启动 agy 并发送第 1 轮交底 Prompt...',
    ready: `⚡ 预热就绪（Gemini 已回复: “${snap.warmPool.ackReply || '我知道了'}”）`,
    error: `异常: ${snap.warmPool.error}`,
  };
  $('warmPoolBadge').textContent = `预热池：${wpMap[snap.warmPool.status] || snap.warmPool.status}`;
  $('powerGuardBadge').textContent = `防休眠：${snap.powerGuardActive ? '🟢 已锁定不睡眠' : '未启用'}`;

  if (snap.phoneLink) {
    const pl = snap.phoneLink;
    const plIcon =
      pl.state === 'watching'
        ? '🟢'
        : pl.state === 'ringing' || pl.state === 'answering'
          ? '🔔'
          : pl.state === 'in_call'
            ? '📞'
            : pl.state === 'starting'
              ? '⏳'
              : pl.state === 'disabled'
                ? '⚪'
                : '⚠️';
    $('phoneLinkBadge').textContent = `Phone Link：${plIcon} ${pl.detail || pl.state}`;
  }

  if (snap.audioEngine) {
    renderAudioEngineStatus(snap.audioEngine);
  }

  const activeTimeline = snap.activeCall ? snap.activeCall.timeline : snap.warmPool.timeline;
  renderTimeline(activeTimeline);

  const g = snap.greeting;
  const banner = $('fillerNoticeBanner');
  $('toggleTrimPanelBtn').disabled = !g.exists || g.baking;

  if (g.exists) {
    const trimTag = g.isTrimmed
      ? ` · 已剪切保留 ${g.trimStartSec}s~${g.trimEndSec}s（净长 ${g.durationSec}s / 原长 ${g.rawDurationSec}s）`
      : ` · 时长 ${g.durationSec}s`;
    $('greetingBakedInfo').textContent = `已录信息：音色 ${g.bakedVoicePersona} (${g.bakedVoiceSpeed}x)${trimTag} · ${new Date(g.bakedAt).toLocaleTimeString('zh-CN')}`;
    const player = $('greetingAudioPlayer');
    if (!player.getAttribute('src')) {
      player.setAttribute('src', `/api/greeting/audio?v=${audioVersionCounter}`);
    }

    if (g.hasFillerDetected && !g.isTrimmed) {
      banner.className = 'filler-banner filler-banner-warn';
      banner.innerHTML = `
        <span>⚠️ 检测到 <code>jetski_voice_talker</code> 开头说了垫话（<code>lines[0]</code>），自动识别正文起点为 <strong>${g.suggestedTrimStartSec}s</strong>。</span>
        <button id="bannerOpenTrimBtn" type="button" class="btn btn-primary btn-sm">✂️ 打开剪切器（已默认框选 lines[1]）</button>
      `;
      $('bannerOpenTrimBtn').onclick = () => openTrimPanel(true);
    } else if (g.isTrimmed) {
      banner.className = 'filler-banner filler-banner-ok';
      banner.innerHTML = `
        <span>✂️ 已切除开头垫话，当前生效开场白区间：<strong>${g.trimStartSec}s ~ ${g.trimEndSec}s</strong>（净长 ${g.durationSec}s，原始未损文件保留可随时重调）。</span>
      `;
    } else {
      banner.classList.add('hidden');
    }
  } else {
    $('greetingBakedInfo').textContent = '尚未录制原声 WAV';
    banner.classList.add('hidden');
  }

  if (g.baking) {
    $('bakeProgressBar').classList.remove('hidden');
    $('bakeStageText').textContent = g.bakeStage || '正在合成录制中...';
    $('bakeGreetingBtn').disabled = true;
  } else {
    $('bakeProgressBar').classList.add('hidden');
    $('bakeGreetingBtn').disabled = snap.state === 'IN_CALL' || snap.state === 'SUMMARIZING';
  }
  updateLivePreviews();

  const activeBox = $('activeCallBox');
  const simBtn = $('simCallBtn');
  if (snap.activeCall || snap.state === 'SUMMARIZING') {
    activeBox.classList.remove('hidden');
    simBtn.disabled = true;
    if (snap.activeCall) {
      $('liveCallerName').textContent = snap.activeCall.callerDisplay;
      const vsMap = {
        playing_greeting: '🎵 正在播放阶段 A 预录开场白（后台同步进入 /voice live）',
        starting: '⏳ /voice live 握手中',
        listening: '👂 Gemini 正在倾听对方说话',
        speaking: '🔊 Gemini 正在语音回答对方',
        muted: '🔇 麦克风已静音',
      };
      $('liveVoiceState').textContent = vsMap[snap.activeCall.voiceState] || snap.activeCall.voiceState;
      $('muteCallBtn').textContent = snap.activeCall.muted ? '🔊 取消静音' : '🔇 切换静音';

      if (snap.activeCall.asrHistory.length > 0) {
        const asrEl = $('asrStreamList');
        asrEl.style.whiteSpace = 'pre-line';
        asrEl.textContent = snap.activeCall.asrHistory
          .slice(-30)
          .map((line) => `• ${line}`)
          .join('\n');
        asrEl.scrollTop = asrEl.scrollHeight;
      } else {
        $('asrStreamList').textContent = '等待对方开口说话...';
      }
      startCallTimer(snap.activeCall.startedAtMs);
    } else {
      $('liveVoiceState').textContent = '📝 通话已挂断，正在执行阶段 D 归档 Prompt 与发信...';
    }
  } else {
    activeBox.classList.add('hidden');
    simBtn.disabled = g.baking;
    stopCallTimer();
  }
}

function startCallTimer(startedAtMs) {
  if (activeTimerStartMs === startedAtMs && callTimerInterval) {
    return;
  }
  clearInterval(callTimerInterval);
  activeTimerStartMs = startedAtMs;
  const tick = () => {
    const sec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    $('liveTimer').textContent = `${mm}:${ss}`;
  };
  tick();
  callTimerInterval = setInterval(tick, 500);
}

function stopCallTimer() {
  clearInterval(callTimerInterval);
  callTimerInterval = null;
  activeTimerStartMs = null;
}

function populateForm(data) {
  const { config: cfg, models = [], voicePersonas = [], playbackDevices = [], defaults } = data;
  if (defaults) {
    serverDefaults = defaults;
  }

  const modelSel = $('modelSelect');
  modelSel.innerHTML = '';
  const modelIds = new Set(models.map((m) => m.id));
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    modelSel.appendChild(opt);
  }
  if (cfg.model && !modelIds.has(cfg.model)) {
    const opt = document.createElement('option');
    opt.value = cfg.model;
    opt.textContent = cfg.model;
    modelSel.appendChild(opt);
  }
  modelSel.value = cfg.model;

  const voiceSel = $('voicePersonaSelect');
  voiceSel.innerHTML = '';
  for (const p of voicePersonas) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = PERSONA_NOTES[p] || p;
    voiceSel.appendChild(opt);
  }
  voiceSel.value = cfg.voicePersona || 'Fola';

  $('trimSpeedInput').value = cfg.voiceSpeed ?? 1.0;
  trimOutputSpeed = cfg.voiceSpeed ?? 1.0;
  $('fullDuplexInput').checked = Boolean(cfg.fullDuplex);

  $('workspaceAgentsMdInput').value = cfg.workspaceAgentsMd ?? '';
  $('greetingTextInput').value = cfg.greetingText || '';
  $('bakePromptInput').value = cfg.bakePromptTemplate || '';
  $('preCallPromptInput').value = cfg.preCallPromptTemplate || '';
  $('ackKeywordInput').value = cfg.ackKeyword || '我知道了';
  $('archivePromptInput').value = cfg.archivePromptTemplate || '';

  $('phoneLinkEnabledInput').checked = cfg.phoneLinkEnabled !== false;
  $('autoAnswerDelayInput').value = cfg.autoAnswerDelaySeconds ?? 2;
  $('maxDurationInput').value = cfg.maxCallDurationSeconds || 180;

  const devSel = $('outputDeviceSelect');
  const savedDev = cfg.virtualOutputDevice || '';
  devSel.innerHTML = '<option value="">跟随系统默认扬声器</option>';
  for (const dev of playbackDevices) {
    const opt = document.createElement('option');
    opt.value = dev;
    opt.textContent = dev;
    devSel.appendChild(opt);
  }
  if (savedDev && !playbackDevices.includes(savedDev)) {
    const opt = document.createElement('option');
    opt.value = savedDev;
    opt.textContent = `${savedDev} (已保存)`;
    devSel.appendChild(opt);
  }
  devSel.value = savedDev;

  if (data.audioDevices) {
    latestAudioInventory = data.audioDevices;
  }
  populateAudioRoutingForm(cfg.audioRouting || {}, latestAudioInventory);

  $('smtpEnabledInput').checked = Boolean(cfg.smtp?.enabled);
  $('smtpHostInput').value = cfg.smtp?.host || '';
  $('smtpPortInput').value = cfg.smtp?.port || 465;
  $('smtpUserInput').value = cfg.smtp?.user || '';
  $('smtpPassInput').value = cfg.smtp?.pass || '';
  $('smtpToInput').value = cfg.smtp?.to || '';

  updateLivePreviews();
}

function renderCallLogs(calls) {
  const container = $('callLogsContainer');
  if (!calls || calls.length === 0) {
    container.innerHTML = '<div class="empty-tip">暂无来电记录（可点击上方「发起本机模拟来电」体验完整闭环）</div>';
    return;
  }

  container.innerHTML = calls
    .map((c) => {
      const urgMap = {
        high: '<span class="badge badge-call">🔴 紧急</span>',
        medium: '<span class="badge badge-warn">🟡 一般</span>',
        low: '<span class="badge badge-off">🟢 普通</span>',
      };
      const mailMap = {
        sent: '<span class="loopback-pill">📧 已发邮箱</span>',
        pending: '<span class="badge badge-warn">⏳ 邮件发送中</span>',
        failed: `<span class="badge badge-call" title="${escapeHtml(c.emailError)}">⚠️ 邮件失败</span>`,
        skipped: '<span class="sub-status">仅本地存档</span>',
      };

      const turnsHtml = (c.transcript || [])
        .map((t) => {
          const isAi = t.speaker === 'assistant';
          return `<div class="turn-item ${isAi ? 'turn-ai' : 'turn-caller'}">
            <strong>${isAi ? '🤖 助手' : '📞 对方'}：</strong>${escapeHtml(t.text)}
          </div>`;
        })
        .join('');

      const rawAsrBlock =
        c.rawAsrSnippets && c.rawAsrSnippets.length > 0
          ? `<details style="margin-top:10px;">
              <summary class="field-hint" style="cursor:pointer;display:inline-block;user-select:none;">🔍 展开底层麦克风原始识别留痕 (${c.rawAsrSnippets.length} 条，仅供排查核对)</summary>
              <div style="margin-top:6px;padding:8px 10px;background:#0b1120;border:1px solid #1e293b;border-radius:6px;font-size:12px;color:#94a3b8;line-height:1.6;">
                ${c.rawAsrSnippets.map((s, idx) => `<div>${idx + 1}. ${escapeHtml(s)}</div>`).join('')}
              </div>
            </details>`
          : '';

      const resendBtn =
        c.emailStatus === 'failed' || c.emailStatus === 'skipped'
          ? `<button class="btn btn-outline btn-resend-email" data-id="${escapeHtml(c.id)}" style="padding:3px 9px;font-size:12px;">📧 重发邮件</button>`
          : '';

      const emailErrLine =
        c.emailStatus === 'failed' && c.emailError
          ? `<div class="field-hint" style="color:#fca5a5;margin:4px 0 6px;">邮件发送失败原因：${escapeHtml(c.emailError)}</div>`
          : '';

      return `<article class="call-card">
        <div class="call-card-top">
          <div class="call-card-meta">
            ${urgMap[c.urgency] || urgMap.low}
            <strong>${escapeHtml(c.callerDisplay)}</strong>
            <span class="sub-status">对方称呼：${escapeHtml(c.callerName)} (${escapeHtml(c.identity)})</span>
            ${c.callerContact ? `<span class="loopback-pill">留联：${escapeHtml(c.callerContact)}</span>` : ''}
          </div>
          <div class="call-card-meta">
            ${mailMap[c.emailStatus] || ''}
            ${resendBtn}
            <span class="sub-status">${new Date(c.createdAt).toLocaleString('zh-CN')} · ${c.durationSec}s</span>
            <button class="btn btn-outline btn-delete-call" data-id="${escapeHtml(c.id)}" style="padding:3px 9px;font-size:12px;">删除</button>
          </div>
        </div>
        ${emailErrLine}
        <div class="call-summary">${escapeHtml(c.summary)}</div>
        <div class="call-details">${escapeHtml(c.details)}</div>
        <details class="transcript-details">
          <summary>展开完整双边对话上下文 (${(c.transcript || []).length} 轮)</summary>
          <div style="margin-top:8px;">
            ${turnsHtml || '<div class="sub-status">无对话明细</div>'}
            ${rawAsrBlock}
          </div>
        </details>
      </article>`;
    })
    .join('');

  container.querySelectorAll('.btn-resend-email').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      try {
        btn.disabled = true;
        showToast('📧 正在重新发送通话记录邮件...');
        await api(`/api/calls/${encodeURIComponent(id)}/resend-email`, { method: 'POST' });
        await loadCallLogs();
        showToast('🎉 邮件已成功重新发送！');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('.btn-delete-call').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      try {
        await api(`/api/calls/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadCallLogs();
        showToast('记录已删除');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

async function loadInitialState() {
  const data = await api('/api/status');
  populateForm(data);
  renderSnapshot(data.snapshot);
  await loadCallLogs();
}

async function loadCallLogs() {
  const data = await api('/api/calls');
  renderCallLogs(data.calls);
}

function connectWebSocket() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.addEventListener('open', () => {
    $('wsConnBadge').textContent = '控制台连接：🟢 已连通';
    if (wsHasConnectedOnce) {
      void loadCallLogs();
    }
    wsHasConnectedOnce = true;
  });
  ws.addEventListener('message', (ev) => {
    try {
      const { event, payload } = JSON.parse(ev.data);
      if (event === 'status') {
        renderSnapshot(payload);
      } else if (event === 'audio_levels') {
        updateAudioLevelBars(payload);
      } else if (event === 'bake_progress' && payload.error) {
        showToast(`录制失败：${payload.error}`, true);
      } else if (event === 'call_archived' || event === 'call_updated') {
        void loadCallLogs();
        if (event === 'call_archived') {
          showToast('🎉 通话已归档入库！');
          if ($('rawDiskContextDetails').open) {
            void loadRawDiskContexts();
          }
        }
      }
    } catch {
      // ignore
    }
  });
  ws.addEventListener('close', () => {
    $('wsConnBadge').textContent = '控制台连接：🔴 已断开，自动重连中...';
    setTimeout(connectWebSocket, 2000);
  });
}

// =========================================================================
// Event Listeners
// =========================================================================
['greetingTextInput', 'bakePromptInput', 'preCallPromptInput', 'simCallerInput', 'voicePersonaSelect'].forEach(
  (id) => {
    $(id).addEventListener('input', updateLivePreviews);
    $(id).addEventListener('change', updateLivePreviews);
  }
);

document.querySelectorAll('.insert-var').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = $(btn.getAttribute('data-target'));
    const token = btn.getAttribute('data-var');
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    target.value = target.value.slice(0, start) + token + target.value.slice(end);
    target.focus();
    target.selectionStart = target.selectionEnd = start + token.length;
    updateLivePreviews();
  });
});

// Raw Disk Context Inspector listeners
$('rawDiskContextDetails').addEventListener('toggle', () => {
  if ($('rawDiskContextDetails').open) {
    void loadRawDiskContexts();
  }
});

$('refreshRawCtxBtn').addEventListener('click', () => {
  void loadRawDiskContexts();
});

$('rawCtxSessionSelect').addEventListener('change', renderSelectedRawDiskContext);

// Trimmer panel listeners
$('toggleTrimPanelBtn').addEventListener('click', () => {
  const box = $('greetingTrimmerBox');
  if (box.classList.contains('hidden')) {
    void openTrimPanel(false);
  } else {
    stopTrimPreview();
    box.classList.add('hidden');
  }
});

$('closeTrimPanelBtn').addEventListener('click', () => {
  stopTrimPreview();
  $('greetingTrimmerBox').classList.add('hidden');
});

$('trimStartInput').addEventListener('change', () => {
  if (!currentTrimInfo) return;
  stopTrimPreview();
  trimStartSec = Math.max(0, Math.min(Number($('trimStartInput').value) || 0, trimEndSec - 0.1));
  syncTrimControlsFromState();
});

$('trimEndInput').addEventListener('change', () => {
  if (!currentTrimInfo) return;
  stopTrimPreview();
  trimEndSec = Math.min(
    currentTrimInfo.rawDurationSec,
    Math.max(Number($('trimEndInput').value) || 0.1, trimStartSec + 0.1)
  );
  syncTrimControlsFromState();
});

$('trimSpeedInput').addEventListener('input', () => {
  if (!currentTrimInfo) return;
  const val = Number($('trimSpeedInput').value);
  if (Number.isFinite(val) && val >= 0.5 && val <= 2.5) {
    trimOutputSpeed = Math.max(0.75, Math.min(2.0, val));
    if (previewAudio) {
      const rawBakedSpeed = currentTrimInfo.rawBakedSpeed || 1.0;
      previewAudio.preservesPitch = true;
      previewAudio.playbackRate = Math.max(0.5, Math.min(2.5, trimOutputSpeed / rawBakedSpeed));
    }
    const dur = currentTrimInfo.rawDurationSec;
    const rawSelectedSec = trimEndSec - trimStartSec;
    const effectiveRatio = trimOutputSpeed / (currentTrimInfo.rawBakedSpeed || 1.0);
    const finalOutSec = rawSelectedSec / effectiveRatio;
    $('trimSelectedDur').textContent = `${finalOutSec.toFixed(2)}s（选区 ${rawSelectedSec.toFixed(2)}s · ${trimOutputSpeed.toFixed(2)}x）`;
  }
});

$('trimSpeedInput').addEventListener('change', () => {
  if (!currentTrimInfo) return;
  trimOutputSpeed = Math.max(0.75, Math.min(2.0, Number($('trimSpeedInput').value) || 1.0));
  syncTrimControlsFromState();
});

$('snapLine1Btn').addEventListener('click', () => {
  if (!currentTrimInfo) return;
  stopTrimPreview();
  trimStartSec = currentTrimInfo.suggestedStartSec;
  trimEndSec = currentTrimInfo.suggestedEndSec;
  syncTrimControlsFromState();
  showToast(`已定位到 lines[1] 推荐区间 (${trimStartSec}s ~ ${trimEndSec}s)`);
});

$('previewTrimRangeBtn').addEventListener('click', () => {
  if (!currentTrimInfo) return;
  if (previewAudio) {
    stopTrimPreview();
    return;
  }
  const a = new Audio(`/api/greeting/raw-audio?v=${audioVersionCounter}`);
  previewAudio = a;
  $('previewTrimRangeBtn').textContent = '⏹️ 停止试听';

  a.addEventListener('loadedmetadata', () => {
    const rawBakedSpeed = currentTrimInfo.rawBakedSpeed || 1.0;
    a.preservesPitch = true;
    a.playbackRate = Math.max(0.5, Math.min(2.5, trimOutputSpeed / rawBakedSpeed));
    a.currentTime = trimStartSec;
    a.play().catch((err) => {
      showToast(`试听失败：${err.message}`, true);
      stopTrimPreview();
    });
  });

  const tick = () => {
    if (!previewAudio) return;
    previewPlayheadSec = previewAudio.currentTime;
    drawWaveformCanvas();
    if (previewAudio.currentTime >= trimEndSec || previewAudio.ended) {
      stopTrimPreview();
      return;
    }
    previewRaf = requestAnimationFrame(tick);
  };
  previewRaf = requestAnimationFrame(tick);
  a.addEventListener('ended', stopTrimPreview);
});

$('applyTrimBtn').addEventListener('click', async () => {
  if (!currentTrimInfo) return;
  stopTrimPreview();
  try {
    $('applyTrimBtn').disabled = true;
    const res = await api('/api/greeting/trim', {
      method: 'POST',
      body: JSON.stringify({
        startSec: trimStartSec,
        endSec: trimEndSec,
        outputSpeed: trimOutputSpeed,
      }),
    });
    currentTrimInfo = res.trimInfo;
    trimOutputSpeed = res.trimInfo.outputSpeed || trimOutputSpeed;
    audioVersionCounter = Date.now();
    const player = $('greetingAudioPlayer');
    player.setAttribute('src', `/api/greeting/audio?v=${audioVersionCounter}`);
    player.load();
    renderSnapshot(res.snapshot);
    syncTrimControlsFromState();
    showToast(`✂️ 已保存剪切与 ${trimOutputSpeed}x 倍速（净长 ${res.greeting.durationSec}s），右侧试听器已更新`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    $('applyTrimBtn').disabled = false;
  }
});

$('resetRawAudioBtn').addEventListener('click', async () => {
  stopTrimPreview();
  try {
    const res = await api('/api/greeting/trim', {
      method: 'POST',
      body: JSON.stringify({ resetToRaw: true }),
    });
    currentTrimInfo = res.trimInfo;
    trimStartSec = 0;
    trimEndSec = currentTrimInfo.rawDurationSec;
    trimOutputSpeed = res.trimInfo.outputSpeed || 1.0;
    audioVersionCounter = Date.now();
    const player = $('greetingAudioPlayer');
    player.setAttribute('src', `/api/greeting/audio?v=${audioVersionCounter}`);
    player.load();
    renderSnapshot(res.snapshot);
    syncTrimControlsFromState();
    showToast('↺ 已恢复完整未剪切原音');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('resetAgentsMdBtn').addEventListener('click', () => {
  if (serverDefaults) {
    $('workspaceAgentsMdInput').value = serverDefaults.workspaceAgentsMd;
  }
});

$('resetGreetingBtn').addEventListener('click', () => {
  if (serverDefaults) {
    $('greetingTextInput').value = serverDefaults.greetingText;
    updateLivePreviews();
  }
});

$('resetBakePromptBtn').addEventListener('click', () => {
  if (serverDefaults) {
    $('bakePromptInput').value = serverDefaults.bakePromptTemplate;
    updateLivePreviews();
  }
});

$('resetPreCallBtn').addEventListener('click', () => {
  if (serverDefaults) {
    $('preCallPromptInput').value = serverDefaults.preCallPromptTemplate;
    updateLivePreviews();
  }
});

$('resetArchiveBtn').addEventListener('click', () => {
  if (serverDefaults) {
    $('archivePromptInput').value = serverDefaults.archivePromptTemplate;
  }
});

$('armToggleBtn').addEventListener('click', async () => {
  if (!currentSnapshot) return;
  const targetArmed = currentSnapshot.state === 'OFF';
  if (targetArmed && currentSnapshot.greeting.isStale) {
    showToast(`提示：${currentSnapshot.greeting.staleReason || '开场白尚未重新录制'}`, false);
  }
  try {
    const res = await api('/api/arm', {
      method: 'POST',
      body: JSON.stringify({ armed: targetArmed }),
    });
    renderSnapshot(res.snapshot);
    showToast(
      targetArmed
        ? '🟢 已开启待命代接，可在透视窗实时查看第 1 轮交底进度'
        : '已关闭代接'
    );
  } catch (err) {
    showToast(err.message, true);
  }
});

$('bakeGreetingBtn').addEventListener('click', async () => {
  const greetingText = $('greetingTextInput').value.trim();
  const bakePromptTemplate = $('bakePromptInput').value.trim();
  if (!bakePromptTemplate) {
    showToast('请先填写合成朗读 Prompt', true);
    return;
  }
  const voicePersona = $('voicePersonaSelect').value;
  const model = $('modelSelect').value;

  stopTrimPreview();
  try {
    $('bakeGreetingBtn').disabled = true;
    showToast(`🎙️ 开始使用 ${voicePersona} (1.0x 原声) 合成录制开场白...`);
    const res = await api('/api/greeting/bake', {
      method: 'POST',
      body: JSON.stringify({
        greetingText,
        bakePromptTemplate,
        model,
        voicePersona,
      }),
    });
    audioVersionCounter = Date.now();
    const player = $('greetingAudioPlayer');
    player.setAttribute('src', `/api/greeting/audio?v=${audioVersionCounter}`);
    player.load();
    renderSnapshot(res.snapshot);

    // Automatically open trimmer pre-positioned on lines[1] when filler is detected!
    if (res.trimInfo && res.trimInfo.hasFiller) {
      currentTrimInfo = res.trimInfo;
      $('greetingTrimmerBox').classList.remove('hidden');
      $('trimReasonText').textContent = res.trimInfo.reason;
      trimStartSec = res.trimInfo.suggestedStartSec;
      trimEndSec = res.trimInfo.suggestedEndSec;
      trimOutputSpeed = res.trimInfo.outputSpeed || 1.0;
      $('bakeRawCtxContent').innerHTML = renderRealContextHtml(res.trimInfo.realContext);
      syncTrimControlsFromState();
      showToast(
        `🎉 录制完成！已自动框选 lines[1] 正文区间 (${trimStartSec}s ~ ${trimEndSec}s)，可调倍速试听后点「确认保存」`
      );
    } else {
      showToast(`🎉 录制完成（${voicePersona} · ${res.greeting.durationSec}s），可点击右侧播放器试听！`);
    }
    if ($('rawDiskContextDetails').open) {
      void loadRawDiskContexts(res.greeting.conversationId);
    }
  } catch (err) {
    showToast(err.message, true);
  } finally {
    const busy =
      currentSnapshot &&
      (currentSnapshot.greeting.baking ||
        currentSnapshot.state === 'IN_CALL' ||
        currentSnapshot.state === 'SUMMARIZING');
    $('bakeGreetingBtn').disabled = Boolean(busy);
  }
});

$('saveAllScriptBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        model: $('modelSelect').value,
        voicePersona: $('voicePersonaSelect').value,
        fullDuplex: $('fullDuplexInput').checked,
        workspaceAgentsMd: $('workspaceAgentsMdInput').value,
        greetingText: $('greetingTextInput').value,
        bakePromptTemplate: $('bakePromptInput').value,
        preCallPromptTemplate: $('preCallPromptInput').value,
        ackKeyword: $('ackKeywordInput').value,
        archivePromptTemplate: $('archivePromptInput').value,
      }),
    });
    renderSnapshot(res.snapshot);
    showToast(
      currentSnapshot?.state === 'ARMED'
        ? '✅ 已保存！后台正在用新上下文重新预热 agy 实例'
        : '✅ 模型、语音模板与全部上下文剧本已保存'
    );
  } catch (err) {
    showToast(err.message, true);
  }
});

function populateEndpointSelect(selectEl, devices, selectedId, autoLabel) {
  selectEl.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = autoLabel;
  selectEl.appendChild(autoOpt);

  const ids = new Set();
  for (const d of devices || []) {
    ids.add(d.id);
    const opt = document.createElement('option');
    opt.value = d.id;
    const tags = [];
    if (d.isCallAssist) tags.push('自研驱动');
    else if (d.isVirtual) tags.push('虚拟');
    if (d.isBluetooth) tags.push('蓝牙');
    if (d.isDefault) tags.push('当前默认');
    opt.textContent = tags.length > 0 ? `${d.name} [${tags.join('·')}]` : d.name;
    selectEl.appendChild(opt);
  }

  if (selectedId && !ids.has(selectedId)) {
    const opt = document.createElement('option');
    opt.value = selectedId;
    opt.textContent = `${selectedId} (已保存/当前离线)`;
    selectEl.appendChild(opt);
  }
  selectEl.value = selectedId || '';
}

function populateAudioRoutingForm(ar, inv) {
  $('audioEngineEnabledInput').checked = ar.enabled !== false;
  $('autoBindAgyInput').checked = ar.autoBindAgy !== false;
  $('takeoverPolicySelect').value = ar.takeoverPolicy || 'on_call';
  $('downlinkSourceSelect').value = ar.downlinkSourceMode || 'process_loopback';
  $('monitorEnabledInput').checked = Boolean(ar.monitorEnabled);
  const vol = typeof ar.monitorVolume === 'number' ? ar.monitorVolume : 0.8;
  $('monitorVolumeInput').value = String(vol);
  $('monitorVolLabel').textContent = `${Math.round(vol * 100)}%`;
  $('monitorIncludeCallerInput').checked = ar.monitorIncludeCaller !== false;
  $('monitorIncludeAiInput').checked = ar.monitorIncludeAi !== false;

  const renders = inv?.render || [];
  const captures = inv?.capture || [];
  populateEndpointSelect($('silentSinkSelect'), renders, ar.silentSinkId, '自动选择静音虚拟接收端');
  populateEndpointSelect($('monitorRenderSelect'), renders, ar.monitorRenderId, '自动使用当前物理音箱');
  populateEndpointSelect($('aiMicRenderSelect'), renders, ar.aiMicRenderId, '自动选择 AI 虚拟麦写入端');
  populateEndpointSelect($('aiMicCaptureSelect'), captures, ar.aiMicCaptureId, '自动选择 AI 虚拟麦采集端');
  populateEndpointSelect($('phoneMicRenderSelect'), renders, ar.phoneMicRenderId, '自动选择电话虚拟麦写入端');
  populateEndpointSelect($('phoneMicCaptureSelect'), captures, ar.phoneMicCaptureId, '自动选择电话虚拟麦采集端');
  populateEndpointSelect($('simCaptureSelect'), captures, ar.simCaptureId, '自动使用当前物理麦克风');
}

function renderAudioEngineStatus(ae) {
  const icon =
    ae.state === 'routing'
      ? '🔊'
      : ae.state === 'ready'
        ? '🟢'
        : ae.state === 'starting'
          ? '⏳'
          : '⚠️';
  const takeoverTag = ae.defaultsTakenOver ? ' · 已接管默认声卡' : '';
  $('audioEngineBadge').textContent = `内置音频引擎：${icon} ${ae.state === 'routing' ? (ae.activeRouteMode === 'phone' ? '真机路由中' : '模拟路由中') : ae.state === 'ready' ? '就绪' : ae.state}${takeoverTag}`;

  const monBtn = $('liveMonitorBtn');
  if (monBtn) {
    monBtn.textContent = ae.monitorEnabled ? '🔊 旁听：开' : '🔊 旁听：关';
  }

  const box = $('audioEngineSummaryBox');
  if (box) {
    const driverText = ae.recommended?.driverSummary || '正在扫描声卡...';
    const greetText = ae.greetingLoaded
      ? `✅ 已常驻内存 (${ae.greetingDurationSec}s，0ms 瞬发)`
      : '未加载（需先录制开场白）';
    const takeoverText = ae.defaultsTakenOver
      ? `🔒 已接管（原设备：${escapeHtml(ae.savedDefaults?.renderName || '未知')} / ${escapeHtml(ae.savedDefaults?.captureName || '未知')}，挂断或退出自动还原）`
      : '🟢 未接管（日常音箱/麦克风完全不受影响）';
    const bindText = ae.agyBoundPid
      ? ae.agyBindOk
        ? `✅ 已自动绑定 PID ${ae.agyBoundPid}`
        : `⏳ PID ${ae.agyBoundPid} (${escapeHtml(ae.agyBindDetail)})`
      : '待 agy 启动时自动绑定';
    const routeLine = ae.activeRouteSummary
      ? `<div><strong>当前活跃链路：</strong>${escapeHtml(ae.activeRouteSummary)}</div>`
      : '';
    box.innerHTML = `
      <div><strong>驱动状态：</strong>${escapeHtml(driverText)} · <code>BTAGService PID=${ae.btagPid || '-'}</code></div>
      <div><strong>默认声卡托管：</strong>${takeoverText}</div>
      <div><strong>开场白内存缓冲：</strong>${greetText} · <strong>agy 进程绑定：</strong>${bindText}</div>
      ${routeLine}
    `;
  }

  if (ae.lastSelfTest) {
    const stBox = $('audioSelfTestResult');
    stBox.classList.remove('hidden');
    stBox.className = `audio-selftest-box ${ae.lastSelfTest.passed ? 'audio-selftest-pass' : 'audio-selftest-fail'}`;
    stBox.textContent = `${ae.lastSelfTest.passed ? '✅' : '⚠️'} [${ae.lastSelfTest.channel === 'uplink' ? '上行通道' : '下行通道'}] ${ae.lastSelfTest.detail}`;
  }
}

function updateAudioLevelBars(levels) {
  const downPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, levels.downlinkRms || 0)) * 180));
  const upPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, levels.uplinkRms || 0)) * 180));
  const dBar = $('vuDownlinkBar');
  const uBar = $('vuUplinkBar');
  if (dBar) dBar.style.width = `${downPct}%`;
  if (uBar) uBar.style.width = `${upPct}%`;
}

function collectAudioRoutingForm() {
  return {
    enabled: $('audioEngineEnabledInput').checked,
    takeoverPolicy: $('takeoverPolicySelect').value,
    autoBindAgy: $('autoBindAgyInput').checked,
    downlinkSourceMode: $('downlinkSourceSelect').value,
    silentSinkId: $('silentSinkSelect').value,
    aiMicRenderId: $('aiMicRenderSelect').value,
    aiMicCaptureId: $('aiMicCaptureSelect').value,
    phoneMicRenderId: $('phoneMicRenderSelect').value,
    phoneMicCaptureId: $('phoneMicCaptureSelect').value,
    monitorRenderId: $('monitorRenderSelect').value,
    simCaptureId: $('simCaptureSelect').value,
    monitorEnabled: $('monitorEnabledInput').checked,
    monitorVolume: Number($('monitorVolumeInput').value) || 0.8,
    monitorIncludeCaller: $('monitorIncludeCallerInput').checked,
    monitorIncludeAi: $('monitorIncludeAiInput').checked,
  };
}

$('monitorVolumeInput').addEventListener('input', () => {
  const v = Number($('monitorVolumeInput').value) || 0;
  $('monitorVolLabel').textContent = `${Math.round(v * 100)}%`;
});

['monitorEnabledInput', 'monitorVolumeInput', 'monitorIncludeCallerInput', 'monitorIncludeAiInput'].forEach((id) => {
  $(id).addEventListener('change', async () => {
    try {
      const res = await api('/api/audio/monitor', {
        method: 'POST',
        body: JSON.stringify({
          enabled: $('monitorEnabledInput').checked,
          volume: Number($('monitorVolumeInput').value) || 0.8,
          includeCaller: $('monitorIncludeCallerInput').checked,
          includeAi: $('monitorIncludeAiInput').checked,
        }),
      });
      if (res.snapshot) renderSnapshot(res.snapshot);
    } catch (err) {
      showToast(`更新旁听设置失败：${err.message}`, true);
    }
  });
});

$('liveMonitorBtn').addEventListener('click', async () => {
  const next = !Boolean(currentSnapshot?.audioEngine?.monitorEnabled);
  try {
    const res = await api('/api/audio/monitor', {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    $('monitorEnabledInput').checked = next;
    if (res.snapshot) renderSnapshot(res.snapshot);
    showToast(next ? '🔊 已开启物理音箱实时旁听' : '🔇 已关闭旁听');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('refreshDevicesBtn').addEventListener('click', async () => {
  try {
    $('refreshDevicesBtn').disabled = true;
    const data = await api('/api/audio/devices?refresh=1');
    latestAudioInventory = data.inventory;
    populateAudioRoutingForm(collectAudioRoutingForm(), latestAudioInventory);
    if (data.snapshot) renderSnapshot(data.snapshot);
    const devSel = $('outputDeviceSelect');
    const curLegacy = devSel.value;
    const names = (latestAudioInventory?.render || []).map((d) => d.name);
    devSel.innerHTML = '<option value="">跟随系统默认扬声器</option>';
    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      devSel.appendChild(opt);
    }
    devSel.value = curLegacy;
    showToast(
      `🔄 已刷新 WASAPI 声卡列表（播放 ${latestAudioInventory?.render?.length || 0} 个 · 录制 ${latestAudioInventory?.capture?.length || 0} 个）`
    );
  } catch (err) {
    showToast(`刷新声卡失败：${err.message}`, true);
  } finally {
    $('refreshDevicesBtn').disabled = false;
  }
});

async function triggerAudioSelfTest(channel) {
  try {
    $('selfTestUplinkBtn').disabled = true;
    $('selfTestDownlinkBtn').disabled = true;
    showToast(`🧪 正在注入 440Hz 测试音验证${channel === 'uplink' ? '上行' : '下行'}虚拟通道...`);
    const res = await api('/api/audio/self-test', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    });
    if (res.snapshot) renderSnapshot(res.snapshot);
    showToast(res.result.passed ? '✅ 环路自检通过！' : '⚠️ 环路未检测到回环信号', !res.result.passed);
  } catch (err) {
    showToast(`自检失败：${err.message}`, true);
  } finally {
    $('selfTestUplinkBtn').disabled = false;
    $('selfTestDownlinkBtn').disabled = false;
  }
}

$('selfTestUplinkBtn').addEventListener('click', () => {
  void triggerAudioSelfTest('uplink');
});

$('selfTestDownlinkBtn').addEventListener('click', () => {
  void triggerAudioSelfTest('downlink');
});

$('restoreDefaultsBtn').addEventListener('click', async () => {
  try {
    $('restoreDefaultsBtn').disabled = true;
    const res = await api('/api/audio/restore-defaults', { method: 'POST' });
    if (res.snapshot) renderSnapshot(res.snapshot);
    showToast(res.restored ? '↺ 已恢复物理默认扬声器与麦克风' : '当前已是物理默认声卡，无需恢复');
  } catch (err) {
    showToast(`恢复失败：${err.message}`, true);
  } finally {
    $('restoreDefaultsBtn').disabled = false;
  }
});

$('saveAudioBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        phoneLinkEnabled: $('phoneLinkEnabledInput').checked,
        autoAnswerDelaySeconds: Number($('autoAnswerDelayInput').value) || 2,
        maxCallDurationSeconds: Number($('maxDurationInput').value) || 180,
        virtualOutputDevice: $('outputDeviceSelect').value,
        audioRouting: collectAudioRoutingForm(),
      }),
    });
    renderSnapshot(res.snapshot);
    showToast('✅ 内置音频引擎与 Phone Link 设置已保存');
  } catch (err) {
    showToast(err.message, true);
  }
});

document.querySelectorAll('.smtp-preset').forEach((chip) => {
  chip.addEventListener('click', () => {
    const p = chip.getAttribute('data-preset');
    if (p === 'qq') {
      $('smtpHostInput').value = 'smtp.qq.com';
      $('smtpPortInput').value = '465';
    } else if (p === '163') {
      $('smtpHostInput').value = 'smtp.163.com';
      $('smtpPortInput').value = '465';
    } else if (p === 'gmail') {
      $('smtpHostInput').value = 'smtp.gmail.com';
      $('smtpPortInput').value = '465';
    }
  });
});

function collectSmtpForm() {
  const port = Number($('smtpPortInput').value) || 465;
  return {
    enabled: $('smtpEnabledInput').checked,
    host: $('smtpHostInput').value.trim(),
    port,
    secure: port === 465,
    user: $('smtpUserInput').value.trim(),
    pass: $('smtpPassInput').value,
    to: $('smtpToInput').value.trim(),
  };
}

$('saveSmtpBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ smtp: collectSmtpForm() }),
    });
    if (res.config?.smtp) {
      $('smtpEnabledInput').checked = Boolean(res.config.smtp.enabled);
      $('smtpHostInput').value = res.config.smtp.host || '';
      $('smtpPortInput').value = res.config.smtp.port || 465;
      $('smtpUserInput').value = res.config.smtp.user || '';
      $('smtpPassInput').value = res.config.smtp.pass || '';
      $('smtpToInput').value = res.config.smtp.to || '';
    }
    if (res.snapshot) {
      renderSnapshot(res.snapshot);
    }
    showToast('✅ 邮件通知设置已保存');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('testSmtpBtn').addEventListener('click', async () => {
  try {
    $('testSmtpBtn').disabled = true;
    showToast('📨 正在发送测试邮件...');
    await api('/api/smtp/test', {
      method: 'POST',
      body: JSON.stringify({ smtp: collectSmtpForm() }),
    });
    showToast('🎉 测试邮件发送成功，请查收收件箱！');
  } catch (err) {
    showToast(`发送失败：${err.message}`, true);
  } finally {
    $('testSmtpBtn').disabled = false;
  }
});

$('simCallBtn').addEventListener('click', async () => {
  try {
    $('simCallBtn').disabled = true;
    const callerDisplay = $('simCallerInput').value.trim() || '模拟来电';
    await api('/api/call/simulate', {
      method: 'POST',
      body: JSON.stringify({ callerDisplay }),
    });
    showToast('📞 模拟通话已启动！可在透视窗查看实时上下文');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    const busy =
      currentSnapshot &&
      (currentSnapshot.greeting.baking ||
        currentSnapshot.state === 'IN_CALL' ||
        currentSnapshot.state === 'SUMMARIZING');
    $('simCallBtn').disabled = Boolean(busy);
  }
});

$('muteCallBtn').addEventListener('click', async () => {
  try {
    await api('/api/call/mute', { method: 'POST' });
  } catch (err) {
    showToast(err.message, true);
  }
});

$('hangupCallBtn').addEventListener('click', async () => {
  try {
    $('hangupCallBtn').disabled = true;
    showToast('⏹️ 正在挂断并执行阶段 D 归档...');
    await api('/api/call/hangup', { method: 'POST' });
  } catch (err) {
    showToast(err.message, true);
  } finally {
    $('hangupCallBtn').disabled = false;
  }
});

$('injectPromptForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('injectPromptInput');
  const text = input.value.trim();
  if (!text) return;
  try {
    await api('/api/call/prompt', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    input.value = '';
    showToast('指令已实时注入通话会话');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('refreshCallsBtn').addEventListener('click', () => {
  void loadCallLogs();
});

setupWaveformPointerEvents();
void loadInitialState();
connectWebSocket();

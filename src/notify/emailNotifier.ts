import nodemailer from 'nodemailer';
import type { SmtpConfig } from '../config/schema.ts';
import type { CallRecord } from '../db/store.ts';
import { compactAsrPartials } from '../agy/ansiParser.ts';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatCallEmail(record: CallRecord): {
  subject: string;
  text: string;
  html: string;
} {
  const urgencyBadge =
    record.urgency === 'high' ? '🔴 紧急' : record.urgency === 'medium' ? '🟡 一般' : '🟢 普通';
  const callerTitle =
    record.callerName && record.callerName !== '未知'
      ? `${record.callerName} (${record.callerDisplay})`
      : record.callerDisplay;

  const subject = `【电话代接 · ${urgencyBadge}】${callerTitle}：${record.summary}`;

  const transcriptLines = record.transcript.map((t) => {
    const role = t.speaker === 'assistant' ? '🤖 语音助手' : '📞 来电对方';
    return `${role}：${t.text}`;
  });

  const cleanAsr = compactAsrPartials(record.rawAsrSnippets);
  const rawAsrText =
    record.transcript.length <= 1 && cleanAsr.length > 0
      ? `\n\n--- 底层语音识别兜底记录 ---\n${cleanAsr.join('\n')}`
      : '';

  const text = [
    `来电时间：${new Date(record.createdAt).toLocaleString('zh-CN')}`,
    `通话时长：${record.durationSec} 秒`,
    `来电显示：${record.callerDisplay}`,
    `对方称呼：${record.callerName}（${record.identity}）`,
    `紧急程度：${urgencyBadge}`,
    `对方留联：${record.callerContact || '未单独留下（可参考来电显示）'}`,
    ``,
    `【核心摘要】`,
    record.summary,
    ``,
    `【详细要点】`,
    record.details,
    ``,
    `【完整对话上下文】`,
    ...(transcriptLines.length > 0 ? transcriptLines : ['（无有效对话记录）']),
    rawAsrText,
  ].join('\n');

  const transcriptHtml =
    record.transcript.length > 0
      ? record.transcript
          .map((t) => {
            const isAi = t.speaker === 'assistant';
            const bg = isAi ? '#f1f5f9' : '#eff6ff';
            const border = isAi ? '#cbd5e1' : '#93c5fd';
            const role = isAi ? '🤖 语音助手' : '📞 来电对方';
            return `<div style="margin:8px 0;padding:10px 14px;background:${bg};border-left:4px solid ${border};border-radius:6px;">
              <div style="font-size:12px;color:#475569;font-weight:600;margin-bottom:4px;">${role}</div>
              <div style="font-size:14px;color:#0f172a;line-height:1.5;white-space:pre-wrap;">${escapeHtml(t.text)}</div>
            </div>`;
          })
          .join('')
      : '<p style="color:#64748b;">（无对话内容）</p>';

  const rawAsrHtml =
    cleanAsr.length > 0
      ? `<details style="margin-top:16px;font-size:12px;color:#64748b;">
          <summary style="cursor:pointer;">展开底层识别留痕 (${cleanAsr.length} 句)</summary>
          <pre style="background:#f8fafc;padding:10px;border-radius:6px;white-space:pre-wrap;">${escapeHtml(cleanAsr.map((s, i) => `${i + 1}. ${s}`).join('\n'))}</pre>
        </details>`
      : '';

  const html = `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;max-width:680px;margin:0 auto;color:#0f172a;">
    <h2 style="margin:0 0 12px;font-size:18px;">${escapeHtml(subject)}</h2>
    <table style="width:100%;border-collapse:collapse;font-size:14px;background:#f8fafc;border-radius:8px;overflow:hidden;margin-bottom:16px;">
      <tr><td style="padding:8px 12px;color:#64748b;width:96px;">来电时间</td><td style="padding:8px 12px;">${escapeHtml(new Date(record.createdAt).toLocaleString('zh-CN'))}（时长 ${record.durationSec}s）</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;">来电显示</td><td style="padding:8px 12px;font-weight:600;">${escapeHtml(record.callerDisplay)}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;">对方身份</td><td style="padding:8px 12px;">${escapeHtml(record.callerName)} · ${escapeHtml(record.identity)}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;">对方留联</td><td style="padding:8px 12px;">${escapeHtml(record.callerContact || '未单独留下')}</td></tr>
    </table>
    <div style="padding:12px 16px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;margin-bottom:16px;">
      <div style="font-weight:700;margin-bottom:6px;">📌 详细留言要点</div>
      <div style="font-size:14px;line-height:1.6;white-space:pre-wrap;">${escapeHtml(record.details)}</div>
    </div>
    <h3 style="font-size:15px;margin:16px 0 8px;">💬 完整双边对话上下文</h3>
    ${transcriptHtml}
    ${rawAsrHtml}
  </div>`;

  return { subject, text, html };
}

export async function sendCallSummaryEmail(
  smtp: SmtpConfig,
  record: CallRecord,
  retries = 2
): Promise<void> {
  if (!smtp.enabled) {
    return;
  }
  if (!smtp.host || !smtp.user || !smtp.pass || !smtp.to) {
    throw new Error('SMTP 配置不完整（需填写服务器、发件账号、授权码与收件邮箱）');
  }

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });

  const { subject, text, html } = formatCallEmail(record);

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await transporter.sendMail({
        from: `"Gemini 电话代接助手" <${smtp.user}>`,
        to: smtp.to,
        subject,
        text,
        html,
      });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function sendTestEmail(smtp: SmtpConfig): Promise<void> {
  if (!smtp.host || !smtp.user || !smtp.pass || !smtp.to) {
    throw new Error('请先填写完整的 SMTP 服务器、发件邮箱、授权码与收件邮箱');
  }
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });
  await transporter.sendMail({
    from: `"Gemini 电话代接助手" <${smtp.user}>`,
    to: smtp.to,
    subject: '【测试成功】gemini-call-assist 单向邮件通知已连通',
    text: `这是一封来自本机 gemini-call-assist 的测试邮件。\n发送时间：${new Date().toLocaleString('zh-CN')}\n当真实电话代接结束后，摘要与完整双边对话上下文将自动发送到此邮箱。`,
  });
}

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compactAsrPartials } from '../agy/ansiParser.ts';

export interface TranscriptTurn {
  speaker: 'assistant' | 'caller';
  text: string;
}

export type UrgencyLevel = 'high' | 'medium' | 'low';
export type EmailDeliveryStatus = 'skipped' | 'pending' | 'sent' | 'failed';

export interface CallRecord {
  id: string;
  createdAt: string;
  durationSec: number;
  callerDisplay: string;
  callerName: string;
  identity: string;
  urgency: UrgencyLevel;
  summary: string;
  details: string;
  callerContact: string;
  wechatGuided: boolean;
  greetingText: string;
  transcript: TranscriptTurn[];
  rawAsrSnippets: string[];
  emailStatus: EmailDeliveryStatus;
  emailError: string;
}

interface CallRow {
  id: string;
  created_at: string;
  duration_sec: number;
  caller_display: string;
  caller_name: string;
  identity: string;
  urgency: string;
  summary: string;
  details: string;
  caller_contact: string;
  wechat_guided: number;
  greeting_text: string;
  transcript_json: string;
  raw_asr_json: string;
  email_status: string;
  email_error: string;
}

export class CallDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS call_logs (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        caller_display TEXT NOT NULL,
        caller_name TEXT NOT NULL,
        identity TEXT NOT NULL,
        urgency TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        caller_contact TEXT NOT NULL DEFAULT '',
        wechat_guided INTEGER NOT NULL DEFAULT 0,
        greeting_text TEXT NOT NULL DEFAULT '',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        raw_asr_json TEXT NOT NULL DEFAULT '[]',
        email_status TEXT NOT NULL DEFAULT 'skipped',
        email_error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_call_logs_created_at ON call_logs(created_at DESC);
    `);
  }

  public insert(record: CallRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO call_logs (
        id, created_at, duration_sec, caller_display, caller_name, identity, urgency,
        summary, details, caller_contact, wechat_guided, greeting_text,
        transcript_json, raw_asr_json, email_status, email_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      record.id,
      record.createdAt,
      record.durationSec,
      record.callerDisplay,
      record.callerName,
      record.identity,
      record.urgency,
      record.summary,
      record.details,
      record.callerContact,
      record.wechatGuided ? 1 : 0,
      record.greetingText,
      JSON.stringify(record.transcript),
      JSON.stringify(record.rawAsrSnippets),
      record.emailStatus,
      record.emailError
    );
  }

  public updateEmailStatus(id: string, status: EmailDeliveryStatus, errorMsg = ''): void {
    const stmt = this.db.prepare(`
      UPDATE call_logs SET email_status = ?, email_error = ? WHERE id = ?
    `);
    stmt.run(status, errorMsg, id);
  }

  public list(limit = 100): CallRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM call_logs ORDER BY created_at DESC LIMIT ?
    `);
    const rows = stmt.all(limit) as unknown as CallRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public get(id: string): CallRecord | null {
    const stmt = this.db.prepare(`SELECT * FROM call_logs WHERE id = ?`);
    const row = stmt.get(id) as unknown as CallRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public delete(id: string): boolean {
    const stmt = this.db.prepare(`DELETE FROM call_logs WHERE id = ?`);
    const res = stmt.run(id);
    return Number(res.changes) > 0;
  }

  public close(): void {
    this.db.close();
  }

  private mapRow(r: CallRow): CallRecord {
    let transcript: TranscriptTurn[] = [];
    let rawAsrSnippets: string[] = [];
    try {
      transcript = JSON.parse(r.transcript_json) as TranscriptTurn[];
    } catch {
      transcript = [];
    }
    try {
      rawAsrSnippets = compactAsrPartials(JSON.parse(r.raw_asr_json) as string[]);
    } catch {
      rawAsrSnippets = [];
    }

    const urgency: UrgencyLevel =
      r.urgency === 'high' || r.urgency === 'medium' || r.urgency === 'low' ? r.urgency : 'low';
    const emailStatus: EmailDeliveryStatus =
      r.email_status === 'pending' ||
      r.email_status === 'sent' ||
      r.email_status === 'failed' ||
      r.email_status === 'skipped'
        ? r.email_status
        : 'skipped';

    return {
      id: r.id,
      createdAt: r.created_at,
      durationSec: r.duration_sec,
      callerDisplay: r.caller_display,
      callerName: r.caller_name,
      identity: r.identity,
      urgency,
      summary: r.summary,
      details: r.details,
      callerContact: r.caller_contact,
      wechatGuided: r.wechat_guided === 1,
      greetingText: r.greeting_text,
      transcript,
      rawAsrSnippets,
      emailStatus,
      emailError: r.email_error,
    };
  }
}

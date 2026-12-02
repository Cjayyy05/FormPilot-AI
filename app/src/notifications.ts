import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { buildMimeEmail } from './mail-mime.ts';
import { SmtpClient } from './mail-smtp.ts';
import type { SmtpSecurity } from './mail-smtp.ts';
import { CredentialVault, isLoopbackHost } from './secrets.ts';
import { now, transaction } from './store.ts';

export const notificationKinds = [
  'batch-completed',
  'awaiting-approval',
  'needs-input-review',
  'workflow-failed',
  'duplicate-detected',
  'target-offline',
  'budget-exhausted',
  'submission-uncertain',
  'verified-completed',
] as const;

export type NotificationKind = (typeof notificationKinds)[number];
export type NotificationSeverity = 'info' | 'success' | 'warning' | 'danger';
export type NotificationEmailStatus =
  | 'not-applicable'
  | 'sent-local'
  | 'sent-external'
  | 'failed'
  | 'blocked-unauthorized';

export type NotificationRecord = {
  id: string;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  message: string;
  dedupeKey: string | null;
  runId: string | null;
  batchId: string | null;
  jobId: string | null;
  readAt: string | null;
  emailStatus: NotificationEmailStatus;
  emailDetail: string | null;
  createdAt: string;
};

export type NotificationSettingsPublic = {
  inAppEnabled: boolean;
  emailEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: SmtpSecurity;
  smtpUsername: string;
  hasSmtpPassword: boolean;
  fromAddress: string;
  toAddress: string;
  isLocalTest: boolean;
  enabledKinds: NotificationKind[];
  externalEmailAuthorized: boolean;
};

export type NotificationSettingsUpdate = {
  inAppEnabled?: boolean;
  emailEnabled?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecurity?: SmtpSecurity;
  smtpUsername?: string;
  smtpPassword?: string;
  fromAddress?: string;
  toAddress?: string;
  isLocalTest?: boolean;
  enabledKinds?: NotificationKind[];
};

const DEDUPE_COOLDOWN_MS = 5 * 60_000;

export class NotificationService {
  private readonly db: DatabaseSync;
  private readonly vault: CredentialVault;
  private readonly clock: () => Date;

  constructor(db: DatabaseSync, vault: CredentialVault, clock: () => Date = () => new Date()) {
    this.db = db;
    this.vault = vault;
    this.clock = clock;
    db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        dedupe_key TEXT,
        run_id TEXT,
        batch_id TEXT,
        job_id TEXT,
        read_at TEXT,
        email_status TEXT NOT NULL DEFAULT 'not-applicable',
        email_detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications(created_at DESC);
      CREATE INDEX IF NOT EXISTS notifications_dedupe_idx ON notifications(dedupe_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS notification_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        in_app_enabled INTEGER NOT NULL DEFAULT 1,
        email_enabled INTEGER NOT NULL DEFAULT 0,
        smtp_host TEXT NOT NULL DEFAULT '127.0.0.1',
        smtp_port INTEGER NOT NULL DEFAULT 3025,
        smtp_security TEXT NOT NULL DEFAULT 'local-plain',
        smtp_username TEXT NOT NULL DEFAULT '',
        smtp_password_enc TEXT NOT NULL DEFAULT '',
        from_address TEXT NOT NULL DEFAULT 'formpilot@formpilot.local',
        to_address TEXT NOT NULL DEFAULT 'alerts@formpilot.local',
        is_local_test INTEGER NOT NULL DEFAULT 1,
        enabled_kinds TEXT NOT NULL
      );
    `);
    const existing = db.prepare('SELECT id FROM notification_settings WHERE id=1').get();
    if (!existing) {
      db.prepare(
        `INSERT INTO notification_settings (id, enabled_kinds) VALUES (1, ?)`,
      ).run(JSON.stringify([...notificationKinds]));
    }
  }

  getSettings(): NotificationSettingsPublic {
    const row = this.db.prepare('SELECT * FROM notification_settings WHERE id=1').get()!;
    return {
      inAppEnabled: Boolean(row.in_app_enabled),
      emailEnabled: Boolean(row.email_enabled),
      smtpHost: String(row.smtp_host),
      smtpPort: Number(row.smtp_port),
      smtpSecurity: String(row.smtp_security) as SmtpSecurity,
      smtpUsername: String(row.smtp_username),
      hasSmtpPassword: Boolean(String(row.smtp_password_enc)),
      fromAddress: String(row.from_address),
      toAddress: String(row.to_address),
      isLocalTest: Boolean(row.is_local_test),
      enabledKinds: JSON.parse(String(row.enabled_kinds)) as NotificationKind[],
      externalEmailAuthorized: process.env.FORMPILOT_ALLOW_EXTERNAL_SMTP === '1',
    };
  }

  updateSettings(patch: NotificationSettingsUpdate): NotificationSettingsPublic {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM notification_settings WHERE id=1').get()!;
      const host = (patch.smtpHost ?? String(row.smtp_host)).trim();
      const security = (patch.smtpSecurity ?? String(row.smtp_security)) as SmtpSecurity;
      const isLocal = patch.isLocalTest ?? Boolean(row.is_local_test);
      if (!isLoopbackHost(host) && security === 'local-plain') {
        throw new Error('External SMTP delivery requires TLS (SMTPS or STARTTLS).');
      }
      if (!isLoopbackHost(host) && (patch.emailEnabled ?? Boolean(row.email_enabled)) && process.env.FORMPILOT_ALLOW_EXTERNAL_SMTP !== '1') {
        throw new Error('External email notification delivery requires separate owner authorization.');
      }
      const passwordEnc = patch.smtpPassword !== undefined
        ? (patch.smtpPassword ? this.vault.encrypt(patch.smtpPassword) : '')
        : String(row.smtp_password_enc);
      this.db.prepare(`
        UPDATE notification_settings
        SET in_app_enabled=?, email_enabled=?, smtp_host=?, smtp_port=?, smtp_security=?,
            smtp_username=?, smtp_password_enc=?, from_address=?, to_address=?, is_local_test=?, enabled_kinds=?
        WHERE id=1
      `).run(
        (patch.inAppEnabled ?? Boolean(row.in_app_enabled)) ? 1 : 0,
        (patch.emailEnabled ?? Boolean(row.email_enabled)) ? 1 : 0,
        host,
        patch.smtpPort ?? Number(row.smtp_port),
        security,
        (patch.smtpUsername ?? String(row.smtp_username)).trim(),
        passwordEnc,
        (patch.fromAddress ?? String(row.from_address)).trim(),
        (patch.toAddress ?? String(row.to_address)).trim(),
        isLocal ? 1 : 0,
        JSON.stringify(patch.enabledKinds ?? JSON.parse(String(row.enabled_kinds))),
      );
      return this.getSettings();
    });
  }

  private mapRow(row: Record<string, unknown>): NotificationRecord {
    return {
      id: String(row.id),
      kind: String(row.kind) as NotificationKind,
      severity: String(row.severity) as NotificationSeverity,
      title: String(row.title),
      message: String(row.message),
      dedupeKey: row.dedupe_key ? String(row.dedupe_key) : null,
      runId: row.run_id ? String(row.run_id) : null,
      batchId: row.batch_id ? String(row.batch_id) : null,
      jobId: row.job_id ? String(row.job_id) : null,
      readAt: row.read_at ? String(row.read_at) : null,
      emailStatus: String(row.email_status) as NotificationEmailStatus,
      emailDetail: row.email_detail ? String(row.email_detail) : null,
      createdAt: String(row.created_at),
    };
  }

  list(limit = 80): { notifications: NotificationRecord[]; unreadCount: number } {
    const rows = this.db.prepare('SELECT * FROM notifications ORDER BY rowid DESC LIMIT ?').all(Math.max(1, Math.min(200, limit)));
    const unread = this.db.prepare('SELECT count(*) AS c FROM notifications WHERE read_at IS NULL').get();
    return {
      notifications: rows.map(r => this.mapRow(r)),
      unreadCount: Number(unread?.c ?? 0),
    };
  }

  markRead(id: string): NotificationRecord {
    const at = this.clock().toISOString();
    this.db.prepare('UPDATE notifications SET read_at=COALESCE(read_at, ?) WHERE id=?').run(at, id);
    const row = this.db.prepare('SELECT * FROM notifications WHERE id=?').get(id);
    if (!row) throw new Error('Notification was not found.');
    return this.mapRow(row);
  }

  markAllRead(): number {
    const at = this.clock().toISOString();
    const res = this.db.prepare('UPDATE notifications SET read_at=? WHERE read_at IS NULL').run(at);
    return Number(res.changes ?? 0);
  }

  async emit(params: {
    kind: NotificationKind;
    severity: NotificationSeverity;
    title: string;
    message: string;
    dedupeKey?: string;
    runId?: string;
    batchId?: string;
    jobId?: string;
  }): Promise<NotificationRecord | null> {
    const settings = this.getSettings();
    if (!settings.enabledKinds.includes(params.kind)) return null;
    if (!settings.inAppEnabled && !settings.emailEnabled) return null;

    const currentMs = this.clock().getTime();
    const createdAt = new Date(currentMs).toISOString();

    if (params.dedupeKey) {
      const recent = this.db.prepare(
        'SELECT created_at FROM notifications WHERE dedupe_key=? ORDER BY rowid DESC LIMIT 1',
      ).get(params.dedupeKey);
      if (recent) {
        const prevMs = Date.parse(String(recent.created_at));
        if (!Number.isNaN(prevMs) && currentMs - prevMs < DEDUPE_COOLDOWN_MS) {
          return null;
        }
      }
    }

    let emailStatus: NotificationEmailStatus = 'not-applicable';
    let emailDetail: string | null = null;

    if (settings.emailEnabled) {
      const outcome = await this.deliverEmail(params.title, params.message, params.kind, params.runId, params.batchId);
      emailStatus = outcome.status;
      emailDetail = outcome.detail;
    }

    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO notifications (id, kind, severity, title, message, dedupe_key, run_id, batch_id, job_id, read_at, email_status, email_detail, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?)
    `).run(
      id,
      params.kind,
      params.severity,
      params.title.slice(0, 140),
      params.message.slice(0, 500),
      params.dedupeKey ?? null,
      params.runId ?? null,
      params.batchId ?? null,
      params.jobId ?? null,
      emailStatus,
      emailDetail,
      createdAt,
    );

    const row = this.db.prepare('SELECT * FROM notifications WHERE id=?').get(id)!;
    return this.mapRow(row);
  }

  async sendTestEmail(): Promise<{ status: NotificationEmailStatus; detail: string }> {
    return this.deliverEmail(
      'FormPilot local notification test',
      `Notification email test dispatched at ${now()}. Local delivery verifies SMTP transport only; external provider delivery requires separate owner authorization.`,
      'batch-completed',
    );
  }

  private async deliverEmail(
    title: string,
    message: string,
    kind: NotificationKind,
    runId?: string,
    batchId?: string,
  ): Promise<{ status: NotificationEmailStatus; detail: string }> {
    const row = this.db.prepare('SELECT * FROM notification_settings WHERE id=1').get()!;
    const host = String(row.smtp_host);
    const port = Number(row.smtp_port);
    const security = String(row.smtp_security) as SmtpSecurity;
    const username = String(row.smtp_username);
    const passwordEnc = String(row.smtp_password_enc);
    const from = String(row.from_address);
    const to = String(row.to_address);
    const isLocalTest = Boolean(row.is_local_test);

    if (!isLoopbackHost(host) && process.env.FORMPILOT_ALLOW_EXTERNAL_SMTP !== '1') {
      return {
        status: 'blocked-unauthorized',
        detail: 'External SMTP delivery is blocked until separately authorized by the owner.',
      };
    }

    try {
      const password = passwordEnc ? this.vault.decrypt(passwordEnc) : undefined;
      const client = new SmtpClient({
        host,
        port,
        security,
        username: username || undefined,
        password,
        isLocalTest,
        timeoutMs: 8_000,
      });
      const bodyLines = [
        `FormPilot Notification (${kind})`,
        '',
        title,
        message,
        ...(batchId ? [`Batch ID: ${batchId}`] : []),
        ...(runId ? [`Execution ID: ${runId}`] : []),
        '',
        'Individual human review and approval remain required before any consequential business record submission.',
      ];
      const raw = buildMimeEmail({
        from,
        to,
        subject: `[FormPilot] ${title}`,
        text: bodyLines.join('\n'),
      });
      const res = await client.sendRaw({ from, to, raw });
      return {
        status: res.deliveryScope === 'local' ? 'sent-local' : 'sent-external',
        detail: res.deliveryScope === 'local'
          ? `Delivered via isolated local SMTP (${host}:${port}) to ${to}.`
          : `Delivered via authorized external SMTP (${host}:${port}) to ${to}.`,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 200) : 'SMTP delivery failed.';
      return { status: 'failed', detail: msg };
    }
  }
}

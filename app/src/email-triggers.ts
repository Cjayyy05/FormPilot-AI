import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ImapClient, assertImapTransportPolicy } from './mail-imap.ts';
import type { ImapSecurity } from './mail-imap.ts';
import { MAX_MIME_MESSAGE_BYTES, parseMimeMessage } from './mail-mime.ts';
import type { NotificationService } from './notifications.ts';
import type { PrepPolicy, QueueManager } from './queue.ts';
import { CredentialVault, isLoopbackHost } from './secrets.ts';
import { transaction } from './store.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import { invoiceWorkflow } from './workflows.ts';

export type InitialSyncMode = 'new-only' | 'bounded-backfill';

export type MailConnectionPublic = {
  id: string;
  name: string;
  protocol: 'imap';
  host: string;
  port: number;
  security: ImapSecurity;
  authMethod: 'password';
  username: string;
  hasPassword: boolean;
  folder: string;
  pollIntervalSec: number;
  initialSyncMode: InitialSyncMode;
  backfillLimit: number;
  enabled: boolean;
  isLocalTest: boolean;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
  cursor: {
    folder: string;
    uidValidity: number;
    lastUid: number;
    initializedAt: string;
    updatedAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
};

export type MailConnectionInput = {
  name: string;
  host: string;
  port: number;
  security: ImapSecurity;
  username: string;
  password: string;
  folder?: string;
  pollIntervalSec?: number;
  initialSyncMode?: InitialSyncMode;
  backfillLimit?: number;
  enabled?: boolean;
  isLocalTest?: boolean;
};

export type EmailTriggerRuleRecord = {
  id: string;
  name: string;
  connectionId: string;
  folder: string;
  senderFilter: string;
  subjectFilter: string;
  attachmentType: 'pdf';
  workflowId: string;
  workflowVersion: number;
  prepPolicy: PrepPolicy;
  executionMode: 'hybrid' | 'baseline';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type EmailTriggerRuleInput = {
  name: string;
  connectionId: string;
  folder?: string;
  senderFilter?: string;
  subjectFilter?: string;
  workflowId: string;
  workflowVersion: number;
  prepPolicy: PrepPolicy;
  executionMode?: 'hybrid' | 'baseline';
  enabled?: boolean;
};

export type MailIngestionRecord = {
  id: string;
  connectionId: string;
  folder: string;
  uidValidity: number;
  uid: number;
  messageId: string;
  sender: string;
  subject: string;
  attachmentIndex: number;
  attachmentName: string;
  attachmentSha256: string;
  ruleId: string | null;
  jobId: string | null;
  outcome: 'enqueued' | 'duplicate' | 'no-rule-match' | 'unsupported-attachment' | 'malformed' | 'oversized';
  detail: string;
  createdAt: string;
};

export type PollResult = {
  connectionId: string;
  folder: string;
  initializedCursor: boolean;
  uidValidity: number;
  scannedMessages: number;
  enqueuedJobs: number;
  duplicates: number;
  ignoredMessages: number;
  unsupportedAttachments: number;
  malformedMessages: number;
  error?: string;
};

function matchesSenderFilter(fromAddress: string, filter: string): boolean {
  const cleanFilter = filter.trim();
  if (!cleanFilter) return true;
  const sender = fromAddress.trim().toLowerCase();
  const tokens = cleanFilter.split(/[,;\s]+/).map(t => t.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return true;
  return tokens.some(token => {
    if (token.startsWith('@')) return sender.endsWith(token);
    if (!token.includes('@')) return sender.endsWith(`@${token}`);
    return sender === token;
  });
}

function matchesSubjectFilter(subject: string, filter: string): boolean {
  const cleanFilter = filter.trim().toLowerCase();
  if (!cleanFilter) return true;
  return subject.toLowerCase().includes(cleanFilter);
}

function isPdfAttachment(filename: string, contentType: string): boolean {
  const lowerType = contentType.toLowerCase();
  const lowerName = filename.toLowerCase();
  return lowerType === 'application/pdf' || lowerType === 'application/x-pdf' || lowerName.endsWith('.pdf');
}

export class EmailTriggerService {
  private readonly db: DatabaseSync;
  private readonly vault: CredentialVault;
  private readonly queue: QueueManager;
  private readonly library: WorkflowLibrary;
  private readonly notifications: NotificationService;
  private readonly clock: () => Date;
  private readonly pollingConnections = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(params: {
    db: DatabaseSync;
    vault: CredentialVault;
    queue: QueueManager;
    library: WorkflowLibrary;
    notifications: NotificationService;
    clock?: () => Date;
  }) {
    this.db = params.db;
    this.vault = params.vault;
    this.queue = params.queue;
    this.library = params.library;
    this.notifications = params.notifications;
    this.clock = params.clock ?? (() => new Date());

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'imap',
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        security TEXT NOT NULL,
        auth_method TEXT NOT NULL DEFAULT 'password',
        username TEXT NOT NULL,
        password_enc TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT 'INBOX',
        poll_interval_sec INTEGER NOT NULL DEFAULT 30,
        initial_sync_mode TEXT NOT NULL DEFAULT 'new-only',
        backfill_limit INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_local_test INTEGER NOT NULL DEFAULT 0,
        last_tested_at TEXT,
        last_test_ok INTEGER,
        last_test_error TEXT,
        last_polled_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mail_cursors (
        connection_id TEXT NOT NULL REFERENCES mail_connections(id) ON DELETE CASCADE,
        folder TEXT NOT NULL,
        uid_validity INTEGER NOT NULL,
        last_uid INTEGER NOT NULL DEFAULT 0,
        initialized_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, folder)
      );

      CREATE TABLE IF NOT EXISTS email_trigger_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES mail_connections(id) ON DELETE CASCADE,
        folder TEXT NOT NULL DEFAULT 'INBOX',
        sender_filter TEXT NOT NULL DEFAULT '',
        subject_filter TEXT NOT NULL DEFAULT '',
        attachment_type TEXT NOT NULL DEFAULT 'pdf',
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        prep_policy TEXT NOT NULL DEFAULT 'manual-review',
        execution_mode TEXT NOT NULL DEFAULT 'hybrid',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mail_ingestions (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid_validity INTEGER NOT NULL,
        uid INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        attachment_index INTEGER NOT NULL,
        attachment_name TEXT NOT NULL,
        attachment_sha256 TEXT NOT NULL,
        rule_id TEXT,
        job_id TEXT,
        outcome TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mail_ingestions_uid_idx ON mail_ingestions(connection_id, folder, uid_validity, uid);
      CREATE INDEX IF NOT EXISTS mail_ingestions_msgid_idx ON mail_ingestions(connection_id, message_id, attachment_sha256);
    `);
  }

  private ts(): string {
    return this.clock().toISOString();
  }

  private mapConnection(row: Record<string, unknown>): MailConnectionPublic {
    const id = String(row.id);
    const folder = String(row.folder);
    const cursorRow = this.db.prepare('SELECT * FROM mail_cursors WHERE connection_id=? AND folder=?').get(id, folder);
    return {
      id,
      name: String(row.name),
      protocol: 'imap',
      host: String(row.host),
      port: Number(row.port),
      security: String(row.security) as ImapSecurity,
      authMethod: 'password',
      username: String(row.username),
      hasPassword: Boolean(String(row.password_enc)),
      folder,
      pollIntervalSec: Number(row.poll_interval_sec),
      initialSyncMode: String(row.initial_sync_mode) === 'bounded-backfill' ? 'bounded-backfill' : 'new-only',
      backfillLimit: Number(row.backfill_limit ?? 10),
      enabled: Boolean(row.enabled),
      isLocalTest: Boolean(row.is_local_test),
      lastTestedAt: row.last_tested_at ? String(row.last_tested_at) : null,
      lastTestOk: row.last_test_ok === null || row.last_test_ok === undefined ? null : Boolean(row.last_test_ok),
      lastTestError: row.last_test_error ? String(row.last_test_error) : null,
      lastPolledAt: row.last_polled_at ? String(row.last_polled_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      cursor: cursorRow ? {
        folder: String(cursorRow.folder),
        uidValidity: Number(cursorRow.uid_validity),
        lastUid: Number(cursorRow.last_uid),
        initializedAt: String(cursorRow.initialized_at),
        updatedAt: String(cursorRow.updated_at),
      } : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapRule(row: Record<string, unknown>): EmailTriggerRuleRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      connectionId: String(row.connection_id),
      folder: String(row.folder),
      senderFilter: String(row.sender_filter),
      subjectFilter: String(row.subject_filter),
      attachmentType: 'pdf',
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      prepPolicy: String(row.prep_policy) === 'auto-prepare' ? 'auto-prepare' : 'manual-review',
      executionMode: String(row.execution_mode) === 'baseline' ? 'baseline' : 'hybrid',
      enabled: Boolean(row.enabled),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapIngestion(row: Record<string, unknown>): MailIngestionRecord {
    return {
      id: String(row.id),
      connectionId: String(row.connection_id),
      folder: String(row.folder),
      uidValidity: Number(row.uid_validity),
      uid: Number(row.uid),
      messageId: String(row.message_id),
      sender: String(row.sender),
      subject: String(row.subject),
      attachmentIndex: Number(row.attachment_index),
      attachmentName: String(row.attachment_name),
      attachmentSha256: String(row.attachment_sha256),
      ruleId: row.rule_id ? String(row.rule_id) : null,
      jobId: row.job_id ? String(row.job_id) : null,
      outcome: String(row.outcome) as MailIngestionRecord['outcome'],
      detail: String(row.detail),
      createdAt: String(row.created_at),
    };
  }

  listConnections(): MailConnectionPublic[] {
    return this.db.prepare('SELECT * FROM mail_connections ORDER BY rowid DESC').all().map(r => this.mapConnection(r));
  }

  getConnection(id: string): MailConnectionPublic {
    const row = this.db.prepare('SELECT * FROM mail_connections WHERE id=?').get(id);
    if (!row) throw new Error('Mailbox connection was not found.');
    return this.mapConnection(row);
  }

  private buildImapClient(id: string): { client: ImapClient; conn: MailConnectionPublic } {
    const row = this.db.prepare('SELECT * FROM mail_connections WHERE id=?').get(id);
    if (!row) throw new Error('Mailbox connection was not found.');
    const conn = this.mapConnection(row);
    const password = this.vault.decrypt(String(row.password_enc));
    const client = new ImapClient({
      host: conn.host,
      port: conn.port,
      security: conn.security,
      username: conn.username,
      password,
      isLocalTest: conn.isLocalTest,
      timeoutMs: 10_000,
    });
    return { client, conn };
  }

  createConnection(input: MailConnectionInput): MailConnectionPublic {
    const host = input.host.trim();
    const isLocal = input.isLocalTest ?? isLoopbackHost(host);
    assertImapTransportPolicy({
      host,
      port: input.port,
      security: input.security,
      username: input.username,
      password: input.password,
      isLocalTest: isLocal,
    });
    const id = randomUUID();
    const at = this.ts();
    const pollSec = Math.max(5, Math.min(3600, Math.floor(input.pollIntervalSec ?? 30)));
    const backfillLimit = Math.max(1, Math.min(20, Math.floor(input.backfillLimit ?? 10)));
    const passwordEnc = this.vault.encrypt(input.password);
    this.db.prepare(`
      INSERT INTO mail_connections (
        id, name, protocol, host, port, security, auth_method, username, password_enc,
        folder, poll_interval_sec, initial_sync_mode, backfill_limit, enabled, is_local_test, created_at, updated_at
      ) VALUES (?,?,'imap',?,?,?,'password',?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      input.name.trim().slice(0, 100),
      host,
      input.port,
      input.security,
      input.username.trim(),
      passwordEnc,
      (input.folder?.trim() || 'INBOX').slice(0, 80),
      pollSec,
      input.initialSyncMode ?? 'new-only',
      backfillLimit,
      (input.enabled ?? true) ? 1 : 0,
      isLocal ? 1 : 0,
      at,
      at,
    );
    return this.getConnection(id);
  }

  updateConnection(id: string, patch: Partial<MailConnectionInput>): MailConnectionPublic {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM mail_connections WHERE id=?').get(id);
      if (!row) throw new Error('Mailbox connection was not found.');
      const host = (patch.host ?? String(row.host)).trim();
      const port = patch.port ?? Number(row.port);
      const security = (patch.security ?? String(row.security)) as ImapSecurity;
      const username = (patch.username ?? String(row.username)).trim();
      const isLocal = patch.isLocalTest ?? Boolean(row.is_local_test);
      const passwordEnc = patch.password !== undefined && patch.password !== ''
        ? this.vault.encrypt(patch.password)
        : String(row.password_enc);

      assertImapTransportPolicy({
        host,
        port,
        security,
        username,
        password: 'redacted',
        isLocalTest: isLocal,
      });

      this.db.prepare(`
        UPDATE mail_connections
        SET name=?, host=?, port=?, security=?, username=?, password_enc=?, folder=?,
            poll_interval_sec=?, initial_sync_mode=?, backfill_limit=?, enabled=?, is_local_test=?, updated_at=?
        WHERE id=?
      `).run(
        (patch.name ?? String(row.name)).trim().slice(0, 100),
        host,
        port,
        security,
        username,
        passwordEnc,
        (patch.folder ?? String(row.folder)).trim().slice(0, 80) || 'INBOX',
        Math.max(5, Math.min(3600, Math.floor(patch.pollIntervalSec ?? Number(row.poll_interval_sec)))),
        patch.initialSyncMode ?? String(row.initial_sync_mode),
        Math.max(1, Math.min(20, Math.floor(patch.backfillLimit ?? Number(row.backfill_limit)))),
        (patch.enabled ?? Boolean(row.enabled)) ? 1 : 0,
        isLocal ? 1 : 0,
        this.ts(),
        id,
      );
      return this.getConnection(id);
    });
  }

  deleteConnection(id: string) {
    this.db.prepare('DELETE FROM mail_connections WHERE id=?').run(id);
  }

  async testConnection(id: string): Promise<{ ok: boolean; folders?: string[]; uidValidity?: number; exists?: number; error?: string }> {
    const at = this.ts();
    try {
      const { client, conn } = this.buildImapClient(id);
      try {
        await client.connect();
        const folders = await client.listFolders();
        const info = await client.examine(conn.folder);
        this.db.prepare('UPDATE mail_connections SET last_tested_at=?, last_test_ok=1, last_test_error=NULL, updated_at=? WHERE id=?')
          .run(at, at, id);
        return { ok: true, folders, uidValidity: info.uidValidity, exists: info.exists };
      } finally {
        await client.close();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 220) : 'Mailbox connection test failed.';
      this.db.prepare('UPDATE mail_connections SET last_tested_at=?, last_test_ok=0, last_test_error=?, updated_at=? WHERE id=?')
        .run(at, msg, at, id);
      return { ok: false, error: msg };
    }
  }

  listRules(): EmailTriggerRuleRecord[] {
    return this.db.prepare('SELECT * FROM email_trigger_rules ORDER BY rowid DESC').all().map(r => this.mapRule(r));
  }

  getRule(id: string): EmailTriggerRuleRecord {
    const row = this.db.prepare('SELECT * FROM email_trigger_rules WHERE id=?').get(id);
    if (!row) throw new Error('Email trigger rule was not found.');
    return this.mapRule(row);
  }

  private assertPublishedWorkflow(workflowId: string, workflowVersion: number) {
    if (workflowId === invoiceWorkflow.id && workflowVersion === invoiceWorkflow.version) return;
    const entry = this.library.get(workflowId);
    if (entry.archived) throw new Error('Cannot attach an archived workflow to an email trigger.');
    const published = this.library.version(workflowId, workflowVersion);
    this.library.assertBackgroundEligible(published);
    if (!published.extraction?.enabled) {
      throw new Error('Email triggers require a published workflow with AI document extraction enabled.');
    }
  }

  createRule(input: EmailTriggerRuleInput): EmailTriggerRuleRecord {
    const conn = this.getConnection(input.connectionId);
    this.assertPublishedWorkflow(input.workflowId, input.workflowVersion);
    const id = randomUUID();
    const at = this.ts();
    this.db.prepare(`
      INSERT INTO email_trigger_rules (
        id, name, connection_id, folder, sender_filter, subject_filter, attachment_type,
        workflow_id, workflow_version, prep_policy, execution_mode, enabled, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,'pdf',?,?,?,?,?,?,?)
    `).run(
      id,
      input.name.trim().slice(0, 100),
      conn.id,
      (input.folder?.trim() || conn.folder || 'INBOX').slice(0, 80),
      (input.senderFilter ?? '').trim().slice(0, 240),
      (input.subjectFilter ?? '').trim().slice(0, 200),
      input.workflowId,
      input.workflowVersion,
      input.prepPolicy,
      input.executionMode ?? 'hybrid',
      (input.enabled ?? true) ? 1 : 0,
      at,
      at,
    );
    return this.getRule(id);
  }

  updateRule(id: string, patch: Partial<EmailTriggerRuleInput>): EmailTriggerRuleRecord {
    const current = this.getRule(id);
    const wfId = patch.workflowId ?? current.workflowId;
    const wfVer = patch.workflowVersion ?? current.workflowVersion;
    this.assertPublishedWorkflow(wfId, wfVer);
    this.db.prepare(`
      UPDATE email_trigger_rules
      SET name=?, folder=?, sender_filter=?, subject_filter=?, workflow_id=?, workflow_version=?,
          prep_policy=?, execution_mode=?, enabled=?, updated_at=?
      WHERE id=?
    `).run(
      (patch.name ?? current.name).trim().slice(0, 100),
      (patch.folder ?? current.folder).trim().slice(0, 80) || 'INBOX',
      (patch.senderFilter ?? current.senderFilter).trim().slice(0, 240),
      (patch.subjectFilter ?? current.subjectFilter).trim().slice(0, 200),
      wfId,
      wfVer,
      patch.prepPolicy ?? current.prepPolicy,
      patch.executionMode ?? current.executionMode,
      (patch.enabled ?? current.enabled) ? 1 : 0,
      this.ts(),
      id,
    );
    return this.getRule(id);
  }

  deleteRule(id: string) {
    this.db.prepare('DELETE FROM email_trigger_rules WHERE id=?').run(id);
  }

  listIngestions(limit = 100): MailIngestionRecord[] {
    return this.db.prepare('SELECT * FROM mail_ingestions ORDER BY rowid DESC LIMIT ?').all(limit).map(r => this.mapIngestion(r));
  }

  private recordIngestion(entry: Omit<MailIngestionRecord, 'id' | 'createdAt'>) {
    this.db.prepare(`
      INSERT INTO mail_ingestions (
        id, connection_id, folder, uid_validity, uid, message_id, sender, subject,
        attachment_index, attachment_name, attachment_sha256, rule_id, job_id, outcome, detail, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      randomUUID(),
      entry.connectionId,
      entry.folder,
      entry.uidValidity,
      entry.uid,
      entry.messageId,
      entry.sender,
      entry.subject,
      entry.attachmentIndex,
      entry.attachmentName,
      entry.attachmentSha256,
      entry.ruleId,
      entry.jobId,
      entry.outcome,
      entry.detail.slice(0, 300),
      this.ts(),
    );
  }

  /**
   * Polls one mailbox connection over real IMAP4rev1 (EXAMINE + BODY.PEEK[]).
   * Never deletes, moves, or marks messages as read.
   */
  async pollConnection(
    connectionId: string,
    options?: { forceBackfillLimit?: number; sourceScheduleId?: string },
  ): Promise<PollResult> {
    if (this.pollingConnections.has(connectionId)) {
      const conn = this.getConnection(connectionId);
      return {
        connectionId,
        folder: conn.folder,
        initializedCursor: false,
        uidValidity: conn.cursor?.uidValidity ?? 0,
        scannedMessages: 0,
        enqueuedJobs: 0,
        duplicates: 0,
        ignoredMessages: 0,
        unsupportedAttachments: 0,
        malformedMessages: 0,
      };
    }

    this.pollingConnections.add(connectionId);
    const at = this.ts();
    let folder = 'INBOX';

    try {
      const { client, conn } = this.buildImapClient(connectionId);
      folder = conn.folder;
      const rules = this.listRules().filter(r => r.connectionId === connectionId && r.enabled && r.folder.toLowerCase() === folder.toLowerCase());

      let initializedCursor = false;
      let scannedMessages = 0;
      let enqueuedJobs = 0;
      let duplicates = 0;
      let ignoredMessages = 0;
      let unsupportedAttachments = 0;
      let malformedMessages = 0;
      let uidValidity = 1;

      try {
        await client.connect();
        const box = await client.examine(folder);
        uidValidity = box.uidValidity;

        const cursorRow = this.db.prepare('SELECT * FROM mail_cursors WHERE connection_id=? AND folder=?').get(connectionId, folder);
        let uidsToProcess: number[] = [];
        let nextLastUid = cursorRow ? Number(cursorRow.last_uid) : 0;

        if (!cursorRow) {
          const allUids = await client.uidSearchAll();
          const maxUid = allUids.length ? allUids[allUids.length - 1]! : 0;
          const backfillLimit = options?.forceBackfillLimit ?? (conn.initialSyncMode === 'bounded-backfill' ? conn.backfillLimit : 0);
          if (backfillLimit > 0) {
            const bounded = Math.min(20, backfillLimit);
            uidsToProcess = allUids.slice(-bounded);
          } else {
            // Default safe initial synchronization: record baseline cursor without importing historical mailbox
            this.db.prepare(`
              INSERT INTO mail_cursors (connection_id, folder, uid_validity, last_uid, initialized_at, updated_at)
              VALUES (?,?,?,?,?,?)
            `).run(connectionId, folder, uidValidity, maxUid, at, at);
            initializedCursor = true;
            nextLastUid = maxUid;
          }
        } else if (Number(cursorRow.uid_validity) !== uidValidity) {
          // UIDVALIDITY rotated: bounded re-scan of recent messages; message-id + attachment-hash prevents duplicates
          const allUids = await client.uidSearchAll();
          uidsToProcess = allUids.slice(-20);
          nextLastUid = 0;
        } else if (options?.forceBackfillLimit && options.forceBackfillLimit > 0) {
          const allUids = await client.uidSearchAll();
          uidsToProcess = allUids.slice(-Math.min(20, options.forceBackfillLimit));
        } else {
          uidsToProcess = await client.uidSearchSince(Number(cursorRow.last_uid));
        }

        for (const uid of uidsToProcess) {
          scannedMessages++;
          let raw: Buffer;
          try {
            raw = await client.uidFetchRaw(uid);
          } catch (err) {
            malformedMessages++;
            this.recordIngestion({
              connectionId,
              folder,
              uidValidity,
              uid,
              messageId: `uid:${uid}`,
              sender: '',
              subject: '',
              attachmentIndex: 0,
              attachmentName: '',
              attachmentSha256: '',
              ruleId: null,
              jobId: null,
              outcome: 'malformed',
              detail: err instanceof Error ? err.message : 'Failed to fetch message body.',
            });
            if (uid > nextLastUid) nextLastUid = uid;
            continue;
          }

          if (raw.length > MAX_MIME_MESSAGE_BYTES) {
            malformedMessages++;
            this.recordIngestion({
              connectionId,
              folder,
              uidValidity,
              uid,
              messageId: `uid:${uid}`,
              sender: '',
              subject: '',
              attachmentIndex: 0,
              attachmentName: '',
              attachmentSha256: '',
              ruleId: null,
              jobId: null,
              outcome: 'oversized',
              detail: `Message size (${raw.length} bytes) exceeded the 15 MB ingestion limit.`,
            });
            if (uid > nextLastUid) nextLastUid = uid;
            continue;
          }

          const parsed = parseMimeMessage(raw);
          if (parsed.malformedReason && parsed.attachments.length === 0) {
            malformedMessages++;
            this.recordIngestion({
              connectionId,
              folder,
              uidValidity,
              uid,
              messageId: parsed.messageId || `uid:${uid}`,
              sender: parsed.fromAddress,
              subject: parsed.subject,
              attachmentIndex: 0,
              attachmentName: '',
              attachmentSha256: '',
              ruleId: null,
              jobId: null,
              outcome: 'malformed',
              detail: parsed.malformedReason,
            });
            if (uid > nextLastUid) nextLastUid = uid;
            continue;
          }

          const matchingRules = rules.filter(r =>
            matchesSenderFilter(parsed.fromAddress, r.senderFilter) &&
            matchesSubjectFilter(parsed.subject, r.subjectFilter),
          );

          if (!matchingRules.length) {
            ignoredMessages++;
            this.recordIngestion({
              connectionId,
              folder,
              uidValidity,
              uid,
              messageId: parsed.messageId,
              sender: parsed.fromAddress,
              subject: parsed.subject,
              attachmentIndex: 0,
              attachmentName: '',
              attachmentSha256: '',
              ruleId: null,
              jobId: null,
              outcome: 'no-rule-match',
              detail: 'Message did not match any enabled email trigger rule.',
            });
            if (uid > nextLastUid) nextLastUid = uid;
            continue;
          }

          for (const rule of matchingRules) {
            if (!parsed.attachments.length) {
              unsupportedAttachments++;
              this.recordIngestion({
                connectionId,
                folder,
                uidValidity,
                uid,
                messageId: parsed.messageId,
                sender: parsed.fromAddress,
                subject: parsed.subject,
                attachmentIndex: 0,
                attachmentName: '',
                attachmentSha256: '',
                ruleId: rule.id,
                jobId: null,
                outcome: 'unsupported-attachment',
                detail: 'Matching email contained no attachments.',
              });
              continue;
            }

            for (const att of parsed.attachments) {
              if (!isPdfAttachment(att.filename, att.contentType)) {
                unsupportedAttachments++;
                this.recordIngestion({
                  connectionId,
                  folder,
                  uidValidity,
                  uid,
                  messageId: parsed.messageId,
                  sender: parsed.fromAddress,
                  subject: parsed.subject,
                  attachmentIndex: att.index,
                  attachmentName: att.filename,
                  attachmentSha256: att.sha256,
                  ruleId: rule.id,
                  jobId: null,
                  outcome: 'unsupported-attachment',
                  detail: `Skipped non-PDF attachment (${att.contentType}).`,
                });
                continue;
              }

              // Check durable ingestion table for repeated delivery (same UID or same Message-ID + attachment hash + rule)
              const priorIngested = this.db.prepare(`
                SELECT job_id FROM mail_ingestions
                WHERE connection_id=? AND rule_id=? AND outcome IN ('enqueued', 'duplicate')
                  AND (
                    (folder=? AND uid_validity=? AND uid=? AND attachment_index=?)
                    OR (message_id=? AND attachment_sha256=?)
                  )
                LIMIT 1
              `).get(connectionId, rule.id, folder, uidValidity, uid, att.index, parsed.messageId, att.sha256);

              if (priorIngested) {
                duplicates++;
                this.recordIngestion({
                  connectionId,
                  folder,
                  uidValidity,
                  uid,
                  messageId: parsed.messageId,
                  sender: parsed.fromAddress,
                  subject: parsed.subject,
                  attachmentIndex: att.index,
                  attachmentName: att.filename,
                  attachmentSha256: att.sha256,
                  ruleId: rule.id,
                  jobId: priorIngested.job_id ? String(priorIngested.job_id) : null,
                  outcome: 'duplicate',
                  detail: 'Repeated email delivery detected by message/UID ingestion state.',
                });
                continue;
              }

              const sourceId = `email:${connectionId}:${folder}:${uidValidity}:${uid}:part:${att.index}:rule:${rule.id}`;
              const enqueued = await this.queue.enqueueDocument({
                sourceType: options?.sourceScheduleId ? 'schedule' : 'email-trigger',
                sourceId,
                sourceRef: {
                  connectionId,
                  connectionName: conn.name,
                  folder,
                  ruleId: rule.id,
                  ruleName: rule.name,
                  uid,
                  uidValidity,
                  messageId: parsed.messageId,
                  sender: parsed.fromAddress,
                  subject: parsed.subject,
                  attachmentIndex: att.index,
                  attachmentCount: parsed.attachments.length,
                  ...(options?.sourceScheduleId ? { scheduleId: options.sourceScheduleId } : {}),
                },
                filename: att.filename,
                bytes: att.bytes,
                workflowId: rule.workflowId,
                workflowVersion: rule.workflowVersion,
                prepPolicy: rule.prepPolicy,
                prepPolicyProvenance: {
                  configuredBy: 'email-trigger-rule',
                  ruleId: rule.id,
                  ruleName: rule.name,
                  policy: rule.prepPolicy,
                  at,
                },
                executionMode: rule.executionMode,
                cache: true,
                duplicateKindHint: 'attachment-repeat',
              });

              if (enqueued.deduplicated) {
                duplicates++;
                this.recordIngestion({
                  connectionId,
                  folder,
                  uidValidity,
                  uid,
                  messageId: parsed.messageId,
                  sender: parsed.fromAddress,
                  subject: parsed.subject,
                  attachmentIndex: att.index,
                  attachmentName: att.filename,
                  attachmentSha256: att.sha256,
                  ruleId: rule.id,
                  jobId: enqueued.job.id,
                  outcome: 'duplicate',
                  detail: enqueued.job.failureReason ?? 'Duplicate PDF attachment already processed for this workflow.',
                });
              } else {
                enqueuedJobs++;
                this.recordIngestion({
                  connectionId,
                  folder,
                  uidValidity,
                  uid,
                  messageId: parsed.messageId,
                  sender: parsed.fromAddress,
                  subject: parsed.subject,
                  attachmentIndex: att.index,
                  attachmentName: att.filename,
                  attachmentSha256: att.sha256,
                  ruleId: rule.id,
                  jobId: enqueued.job.id,
                  outcome: 'enqueued',
                  detail: `Enqueued via rule "${rule.name}" (${enqueued.job.state}).`,
                });
              }
            }
          }

          if (uid > nextLastUid) nextLastUid = uid;
        }

        // Persist updated cursor durably
        this.db.prepare(`
          INSERT INTO mail_cursors (connection_id, folder, uid_validity, last_uid, initialized_at, updated_at)
          VALUES (?,?,?,?,?,?)
          ON CONFLICT(connection_id, folder) DO UPDATE SET uid_validity=excluded.uid_validity, last_uid=excluded.last_uid, updated_at=excluded.updated_at
        `).run(connectionId, folder, uidValidity, nextLastUid, at, this.ts());

        this.db.prepare('UPDATE mail_connections SET last_polled_at=?, last_error=NULL, updated_at=? WHERE id=?')
          .run(this.ts(), this.ts(), connectionId);

        return {
          connectionId,
          folder,
          initializedCursor,
          uidValidity,
          scannedMessages,
          enqueuedJobs,
          duplicates,
          ignoredMessages,
          unsupportedAttachments,
          malformedMessages,
        };
      } finally {
        await client.close();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 220) : 'Mailbox polling failed.';
      this.db.prepare('UPDATE mail_connections SET last_polled_at=?, last_error=?, updated_at=? WHERE id=?')
        .run(this.ts(), msg, this.ts(), connectionId);
      return {
        connectionId,
        folder,
        initializedCursor: false,
        uidValidity: 0,
        scannedMessages: 0,
        enqueuedJobs: 0,
        duplicates: 0,
        ignoredMessages: 0,
        unsupportedAttachments: 0,
        malformedMessages: 0,
        error: msg,
      };
    } finally {
      this.pollingConnections.delete(connectionId);
    }
  }

  async tickDueConnections(): Promise<void> {
    if (this.stopped) return;
    const nowMs = this.clock().getTime();
    const conns = this.listConnections().filter(c => c.enabled);
    for (const conn of conns) {
      const lastMs = conn.lastPolledAt ? Date.parse(conn.lastPolledAt) : 0;
      if (!lastMs || nowMs - lastMs >= conn.pollIntervalSec * 1000) {
        await this.pollConnection(conn.id).catch(() => {});
      }
    }
  }

  start(tickMs = 2_000) {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tickDueConnections();
      }, tickMs);
      this.timer.unref?.();
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

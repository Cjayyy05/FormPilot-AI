import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EmailTriggerService } from './email-triggers.ts';
import { maxPdfBytes } from './invoice.ts';
import type { NotificationService } from './notifications.ts';
import type { PrepPolicy, QueueManager } from './queue.ts';
import { transaction } from './store.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import { invoiceWorkflow } from './workflows.ts';

export const scheduleFrequencies = ['hourly', 'daily', 'weekly'] as const;
export type ScheduleFrequency = (typeof scheduleFrequencies)[number];
export type ScheduleSourceType = 'folder' | 'mailbox';

export type AuthorizedFolderRecord = {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  createdAt: string;
};

export type ScheduleRecord = {
  id: string;
  name: string;
  workflowId: string;
  workflowVersion: number;
  sourceType: ScheduleSourceType;
  sourceId: string;
  frequency: ScheduleFrequency;
  minute: number;
  hour: number;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
  timezone: string;
  prepPolicy: PrepPolicy;
  executionMode: 'hybrid' | 'baseline';
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOccurrenceKey: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ScheduleRunRecord = {
  id: string;
  scheduleId: string;
  occurrenceKey: string;
  triggerKind: 'scheduled' | 'missed-catchup' | 'manual';
  scheduledFor: string;
  startedAt: string;
  completedAt: string | null;
  status: 'running' | 'completed' | 'skipped' | 'failed';
  discoveredCount: number;
  enqueuedCount: number;
  duplicateCount: number;
  detail: string;
};

export type ScheduleInput = {
  name: string;
  workflowId: string;
  workflowVersion: number;
  sourceType: ScheduleSourceType;
  sourceId: string;
  frequency: ScheduleFrequency;
  minute: number;
  hour?: number;
  dayOfWeek?: number;
  timezone?: string;
  prepPolicy: PrepPolicy;
  executionMode?: 'hybrid' | 'baseline';
  enabled?: boolean;
};

export function validateTimezone(tz: string): string {
  const clean = tz.trim() || 'Asia/Kuala_Lumpur';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean }).format(new Date());
    return clean;
  } catch {
    throw new Error(`Unsupported IANA timezone: "${tz}".`);
  }
}

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun .. 6 = Sat
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAY_MAP[parts.weekday ?? 'Sun'] ?? 0,
  };
}

function matchesSlot(
  parts: ZonedParts,
  spec: Pick<ScheduleRecord, 'frequency' | 'minute' | 'hour' | 'dayOfWeek'>,
): boolean {
  if (parts.minute !== spec.minute) return false;
  if (spec.frequency === 'hourly') return true;
  if (parts.hour !== spec.hour) return false;
  if (spec.frequency === 'daily') return true;
  return parts.weekday === spec.dayOfWeek;
}

/**
 * Computes the next scheduled occurrence strictly after `afterDate` in the configured IANA timezone.
 * Advances minute-by-minute cleanly (at most 1440 steps for daily, 10080 for weekly) so DST and month rollovers are exact.
 */
export function computeNextOccurrence(
  spec: Pick<ScheduleRecord, 'frequency' | 'minute' | 'hour' | 'dayOfWeek' | 'timezone'>,
  afterDate: Date,
): Date {
  // Start at the next whole minute strictly after afterDate
  const startMs = Math.floor(afterDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxMinutes = spec.frequency === 'hourly' ? 120 : spec.frequency === 'daily' ? 2_940 : 11_520;

  if (spec.frequency === 'hourly') {
    for (let m = 0; m < maxMinutes; m++) {
      const candidate = new Date(startMs + m * 60_000);
      if (matchesSlot(getZonedParts(candidate, spec.timezone), spec)) return candidate;
    }
  } else {
    // Fast jump to matching minute first, then step hour-by-hour
    let offsetMin = 0;
    for (; offsetMin < 60; offsetMin++) {
      const c = new Date(startMs + offsetMin * 60_000);
      if (getZonedParts(c, spec.timezone).minute === spec.minute) break;
    }
    const maxHours = spec.frequency === 'daily' ? 48 : 24 * 8;
    for (let h = 0; h < maxHours; h++) {
      const candidate = new Date(startMs + offsetMin * 60_000 + h * 3_600_000);
      if (matchesSlot(getZonedParts(candidate, spec.timezone), spec)) return candidate;
    }
    // Fallback minute scan for unusual 30/45-minute timezone offsets
    for (let m = 0; m < maxMinutes; m++) {
      const candidate = new Date(startMs + m * 60_000);
      if (matchesSlot(getZonedParts(candidate, spec.timezone), spec)) return candidate;
    }
  }
  throw new Error('Could not compute next scheduled occurrence.');
}

export function formatOccurrenceKey(date: Date, timezone: string): string {
  const p = getZonedParts(date, timezone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}[${timezone}]`;
}

export class SchedulerService {
  private readonly db: DatabaseSync;
  private readonly queue: QueueManager;
  private readonly library: WorkflowLibrary;
  private readonly emailTriggers: EmailTriggerService;
  private readonly notifications: NotificationService;
  private readonly clock: () => Date;
  private readonly minFileStableAgeMs: number;
  private readonly runningSchedules = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(params: {
    db: DatabaseSync;
    queue: QueueManager;
    library: WorkflowLibrary;
    emailTriggers: EmailTriggerService;
    notifications: NotificationService;
    clock?: () => Date;
    minFileStableAgeMs?: number;
  }) {
    this.db = params.db;
    this.queue = params.queue;
    this.library = params.library;
    this.emailTriggers = params.emailTriggers;
    this.notifications = params.notifications;
    this.clock = params.clock ?? (() => new Date());
    this.minFileStableAgeMs = params.minFileStableAgeMs ?? 500;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS authorized_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        frequency TEXT NOT NULL,
        minute INTEGER NOT NULL,
        hour INTEGER NOT NULL DEFAULT 9,
        day_of_week INTEGER NOT NULL DEFAULT 1,
        timezone TEXT NOT NULL DEFAULT 'Asia/Kuala_Lumpur',
        prep_policy TEXT NOT NULL DEFAULT 'manual-review',
        execution_mode TEXT NOT NULL DEFAULT 'hybrid',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        last_occurrence_key TEXT,
        last_status TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        occurrence_key TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        discovered_count INTEGER NOT NULL DEFAULT 0,
        enqueued_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        UNIQUE (schedule_id, occurrence_key)
      );

      CREATE TABLE IF NOT EXISTS folder_ingestions (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        file_sha256 TEXT NOT NULL,
        job_id TEXT,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS folder_ingestions_idx ON folder_ingestions(schedule_id, folder_id, file_sha256);
    `);
  }

  private ts(): string {
    return this.clock().toISOString();
  }

  // ---- Authorized Folders ----

  private assertSafeDirectory(rawPath: string): string {
    const resolved = resolve(rawPath.trim());
    if (!existsSync(resolved)) throw new Error(`Folder does not exist: ${resolved}`);
    const lstat = lstatSync(resolved);
    if (lstat.isSymbolicLink()) throw new Error('Symlink or junction directories are not permitted as authorized document folders.');
    if (!lstat.isDirectory()) throw new Error('Authorized folder path must be a directory.');
    return realpathSync(resolved);
  }

  listFolders(): AuthorizedFolderRecord[] {
    return this.db.prepare('SELECT * FROM authorized_folders ORDER BY rowid DESC').all().map(r => ({
      id: String(r.id),
      name: String(r.name),
      path: String(r.path),
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at),
    }));
  }

  getFolder(id: string): AuthorizedFolderRecord {
    const r = this.db.prepare('SELECT * FROM authorized_folders WHERE id=?').get(id);
    if (!r) throw new Error('Authorized folder was not found.');
    return {
      id: String(r.id),
      name: String(r.name),
      path: String(r.path),
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at),
    };
  }

  addFolder(name: string, folderPath: string): AuthorizedFolderRecord {
    const safePath = this.assertSafeDirectory(folderPath);
    const id = randomUUID();
    const at = this.ts();
    this.db.prepare('INSERT INTO authorized_folders (id, name, path, enabled, created_at) VALUES (?,?,?,1,?)')
      .run(id, name.trim().slice(0, 100) || 'Document folder', safePath, at);
    return this.getFolder(id);
  }

  deleteFolder(id: string) {
    this.db.prepare('DELETE FROM authorized_folders WHERE id=?').run(id);
  }

  /**
   * Scans one authorized local folder safely:
   * - Non-recursive (no arbitrary filesystem traversal)
   * - Rejects symlinks/junctions and path escapes
   * - Guards against partially written PDF files (size, stability window, %PDF- header + %%EOF trailer)
   * - Never deletes or moves original documents
   */
  scanAuthorizedFolder(folderId: string): {
    eligible: { filename: string; fullPath: string; size: number; mtimeMs: number; sha256: string; bytes: Buffer }[];
    skipped: { filename: string; reason: string }[];
  } {
    const folder = this.getFolder(folderId);
    if (!folder.enabled) throw new Error('Authorized folder is disabled.');
    const rootReal = this.assertSafeDirectory(folder.path);
    const entries = readdirSync(rootReal, { withFileTypes: true });
    const nowMs = Date.now();
    const eligible: { filename: string; fullPath: string; size: number; mtimeMs: number; sha256: string; bytes: Buffer }[] = [];
    const skipped: { filename: string; reason: string }[] = [];

    for (const entry of entries) {
      const fullPath = join(rootReal, entry.name);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        skipped.push({ filename: entry.name, reason: 'Unreadable entry.' });
        continue;
      }
      if (st.isSymbolicLink()) {
        skipped.push({ filename: entry.name, reason: 'Symlinks and junctions are blocked for security.' });
        continue;
      }
      if (!st.isFile()) continue;

      let entryReal: string;
      try {
        entryReal = realpathSync(fullPath);
      } catch {
        skipped.push({ filename: entry.name, reason: 'Could not resolve file path.' });
        continue;
      }
      const rel = relative(rootReal, entryReal);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        skipped.push({ filename: entry.name, reason: 'Path escapes authorized folder root.' });
        continue;
      }

      if (extname(entry.name).toLowerCase() !== '.pdf') {
        skipped.push({ filename: entry.name, reason: 'Unsupported file type (only PDF files are processed).' });
        continue;
      }

      if (st.size === 0) {
        skipped.push({ filename: entry.name, reason: 'Empty file (possibly still being written).' });
        continue;
      }
      if (st.size > maxPdfBytes) {
        skipped.push({ filename: entry.name, reason: 'Exceeds 5 MB PDF size limit.' });
        continue;
      }
      if (this.minFileStableAgeMs > 0 && nowMs - st.mtimeMs < this.minFileStableAgeMs) {
        skipped.push({ filename: entry.name, reason: 'File was modified very recently; waiting for write completion.' });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = readFileSync(entryReal);
      } catch {
        skipped.push({ filename: entry.name, reason: 'File could not be read.' });
        continue;
      }
      if (bytes.length !== st.size) {
        skipped.push({ filename: entry.name, reason: 'File size changed during read (in-flight write).' });
        continue;
      }
      if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 12).toString('ascii')) || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) {
        skipped.push({ filename: entry.name, reason: 'Incomplete PDF file (missing header or %%EOF trailer).' });
        continue;
      }

      eligible.push({
        filename: entry.name,
        fullPath: entryReal,
        size: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes,
      });
    }

    return { eligible, skipped };
  }

  // ---- Schedules ----

  private mapSchedule(row: Record<string, unknown>): ScheduleRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      sourceType: String(row.source_type) as ScheduleSourceType,
      sourceId: String(row.source_id),
      frequency: String(row.frequency) as ScheduleFrequency,
      minute: Number(row.minute),
      hour: Number(row.hour),
      dayOfWeek: Number(row.day_of_week),
      timezone: String(row.timezone),
      prepPolicy: String(row.prep_policy) === 'auto-prepare' ? 'auto-prepare' : 'manual-review',
      executionMode: String(row.execution_mode) === 'baseline' ? 'baseline' : 'hybrid',
      enabled: Boolean(row.enabled),
      nextRunAt: row.next_run_at ? String(row.next_run_at) : null,
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      lastOccurrenceKey: row.last_occurrence_key ? String(row.last_occurrence_key) : null,
      lastStatus: row.last_status ? String(row.last_status) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapScheduleRun(row: Record<string, unknown>): ScheduleRunRecord {
    return {
      id: String(row.id),
      scheduleId: String(row.schedule_id),
      occurrenceKey: String(row.occurrence_key),
      triggerKind: String(row.trigger_kind) as ScheduleRunRecord['triggerKind'],
      scheduledFor: String(row.scheduled_for),
      startedAt: String(row.started_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      status: String(row.status) as ScheduleRunRecord['status'],
      discoveredCount: Number(row.discovered_count ?? 0),
      enqueuedCount: Number(row.enqueued_count ?? 0),
      duplicateCount: Number(row.duplicate_count ?? 0),
      detail: String(row.detail ?? ''),
    };
  }

  private assertPublishedWorkflow(workflowId: string, workflowVersion: number) {
    if (workflowId === invoiceWorkflow.id && workflowVersion === invoiceWorkflow.version) return;
    const entry = this.library.get(workflowId);
    if (entry.archived) throw new Error('Archived workflows cannot be scheduled.');
    const published = this.library.version(workflowId, workflowVersion);
    this.library.assertBackgroundEligible(published);
    if (!published.extraction?.enabled) {
      throw new Error('Scheduled document processing requires a published workflow with AI document extraction enabled.');
    }
  }

  private assertSourceExists(sourceType: ScheduleSourceType, sourceId: string) {
    if (sourceType === 'folder') {
      this.getFolder(sourceId);
    } else {
      this.emailTriggers.getConnection(sourceId);
    }
  }

  listSchedules(): ScheduleRecord[] {
    return this.db.prepare('SELECT * FROM schedules ORDER BY rowid DESC').all().map(r => this.mapSchedule(r));
  }

  getSchedule(id: string): ScheduleRecord {
    const r = this.db.prepare('SELECT * FROM schedules WHERE id=?').get(id);
    if (!r) throw new Error('Schedule was not found.');
    return this.mapSchedule(r);
  }

  listScheduleRuns(scheduleId?: string, limit = 60): ScheduleRunRecord[] {
    if (scheduleId) {
      return this.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY rowid DESC LIMIT ?').all(scheduleId, limit).map(r => this.mapScheduleRun(r));
    }
    return this.db.prepare('SELECT * FROM schedule_runs ORDER BY rowid DESC LIMIT ?').all(limit).map(r => this.mapScheduleRun(r));
  }

  createSchedule(input: ScheduleInput): ScheduleRecord {
    this.assertPublishedWorkflow(input.workflowId, input.workflowVersion);
    this.assertSourceExists(input.sourceType, input.sourceId);
    const timezone = validateTimezone(input.timezone ?? 'Asia/Kuala_Lumpur');
    const minute = Math.max(0, Math.min(59, Math.floor(input.minute)));
    const hour = Math.max(0, Math.min(23, Math.floor(input.hour ?? 9)));
    const dayOfWeek = Math.max(0, Math.min(6, Math.floor(input.dayOfWeek ?? 1)));
    const enabled = input.enabled ?? true;
    const nowDate = this.clock();
    const nextRun = enabled ? computeNextOccurrence({ frequency: input.frequency, minute, hour, dayOfWeek, timezone }, nowDate).toISOString() : null;
    const id = randomUUID();
    const at = nowDate.toISOString();

    this.db.prepare(`
      INSERT INTO schedules (
        id, name, workflow_id, workflow_version, source_type, source_id, frequency,
        minute, hour, day_of_week, timezone, prep_policy, execution_mode, enabled,
        next_run_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      input.name.trim().slice(0, 100),
      input.workflowId,
      input.workflowVersion,
      input.sourceType,
      input.sourceId,
      input.frequency,
      minute,
      hour,
      dayOfWeek,
      timezone,
      input.prepPolicy,
      input.executionMode ?? 'hybrid',
      enabled ? 1 : 0,
      nextRun,
      at,
      at,
    );
    return this.getSchedule(id);
  }

  updateSchedule(id: string, patch: Partial<ScheduleInput>): ScheduleRecord {
    const current = this.getSchedule(id);
    const workflowId = patch.workflowId ?? current.workflowId;
    const workflowVersion = patch.workflowVersion ?? current.workflowVersion;
    const sourceType = patch.sourceType ?? current.sourceType;
    const sourceId = patch.sourceId ?? current.sourceId;
    this.assertPublishedWorkflow(workflowId, workflowVersion);
    this.assertSourceExists(sourceType, sourceId);

    const frequency = patch.frequency ?? current.frequency;
    const minute = Math.max(0, Math.min(59, Math.floor(patch.minute ?? current.minute)));
    const hour = Math.max(0, Math.min(23, Math.floor(patch.hour ?? current.hour)));
    const dayOfWeek = Math.max(0, Math.min(6, Math.floor(patch.dayOfWeek ?? current.dayOfWeek)));
    const timezone = validateTimezone(patch.timezone ?? current.timezone);
    const enabled = patch.enabled ?? current.enabled;
    const nowDate = this.clock();
    const timingChanged =
      frequency !== current.frequency ||
      minute !== current.minute ||
      hour !== current.hour ||
      dayOfWeek !== current.dayOfWeek ||
      timezone !== current.timezone ||
      (enabled && !current.enabled);
    const nextRunAt = !enabled
      ? null
      : (timingChanged || !current.nextRunAt)
        ? computeNextOccurrence({ frequency, minute, hour, dayOfWeek, timezone }, nowDate).toISOString()
        : current.nextRunAt;

    this.db.prepare(`
      UPDATE schedules
      SET name=?, workflow_id=?, workflow_version=?, source_type=?, source_id=?, frequency=?,
          minute=?, hour=?, day_of_week=?, timezone=?, prep_policy=?, execution_mode=?, enabled=?,
          next_run_at=?, updated_at=?
      WHERE id=?
    `).run(
      (patch.name ?? current.name).trim().slice(0, 100),
      workflowId,
      workflowVersion,
      sourceType,
      sourceId,
      frequency,
      minute,
      hour,
      dayOfWeek,
      timezone,
      patch.prepPolicy ?? current.prepPolicy,
      patch.executionMode ?? current.executionMode,
      enabled ? 1 : 0,
      nextRunAt,
      nowDate.toISOString(),
      id,
    );
    return this.getSchedule(id);
  }

  deleteSchedule(id: string) {
    this.db.prepare('DELETE FROM schedules WHERE id=?').run(id);
  }

  /**
   * Executes one scheduled occurrence (or manual Run Now) with strict occurrence deduplication
   * and overlap protection.
   */
  async runScheduleOccurrence(
    scheduleId: string,
    params: {
      occurrenceKey: string;
      triggerKind: 'scheduled' | 'missed-catchup' | 'manual';
      scheduledFor: string;
      missedSkippedCount?: number;
      nextRunAt?: string | null;
    },
  ): Promise<ScheduleRunRecord> {
    if (this.runningSchedules.has(scheduleId)) {
      throw new Error('Schedule execution is already in progress.');
    }
    this.runningSchedules.add(scheduleId);

    try {
      const schedule = this.getSchedule(scheduleId);
      const startedAt = this.ts();
      const runId = randomUUID();

      // Atomic occurrence deduplication via UNIQUE(schedule_id, occurrence_key)
      const inserted = transaction(this.db, () => {
        const existing = this.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id=? AND occurrence_key=?').get(scheduleId, params.occurrenceKey);
        if (existing) return { duplicate: true as const, record: this.mapScheduleRun(existing) };
        this.db.prepare(`
          INSERT INTO schedule_runs (id, schedule_id, occurrence_key, trigger_kind, scheduled_for, started_at, status, detail)
          VALUES (?,?,?,?,?,?,'running',?)
        `).run(
          runId,
          scheduleId,
          params.occurrenceKey,
          params.triggerKind,
          params.scheduledFor,
          startedAt,
          params.missedSkippedCount ? `Bounded missed-schedule catch-up (${params.missedSkippedCount} older missed slots skipped).` : '',
        );
        if (params.nextRunAt !== undefined) {
          this.db.prepare('UPDATE schedules SET next_run_at=?, last_occurrence_key=?, updated_at=? WHERE id=?')
            .run(params.nextRunAt, params.occurrenceKey, startedAt, scheduleId);
        }
        return { duplicate: false as const };
      });

      if (inserted.duplicate) return inserted.record;

      let discoveredCount = 0;
      let enqueuedCount = 0;
      let duplicateCount = 0;
      let detail = '';

      try {
        if (schedule.sourceType === 'folder') {
          const folder = this.getFolder(schedule.sourceId);
          const scan = this.scanAuthorizedFolder(folder.id);
          discoveredCount = scan.eligible.length;

          for (const file of scan.eligible) {
            const priorFile = this.db.prepare(`
              SELECT job_id FROM folder_ingestions
              WHERE schedule_id=? AND folder_id=? AND file_sha256=? AND outcome IN ('enqueued', 'duplicate')
              LIMIT 1
            `).get(schedule.id, folder.id, file.sha256);

            if (priorFile) {
              duplicateCount++;
              continue;
            }

            const enqueued = await this.queue.enqueueDocument({
              sourceType: 'schedule',
              sourceId: `schedule:${schedule.id}:folder:${folder.id}:${file.sha256}`,
              sourceRef: {
                scheduleId: schedule.id,
                scheduleName: schedule.name,
                occurrenceKey: params.occurrenceKey,
                triggerKind: params.triggerKind,
                folderId: folder.id,
                folderName: folder.name,
                filename: file.filename,
              },
              filename: file.filename,
              bytes: file.bytes,
              workflowId: schedule.workflowId,
              workflowVersion: schedule.workflowVersion,
              prepPolicy: schedule.prepPolicy,
              prepPolicyProvenance: {
                configuredBy: 'schedule',
                scheduleId: schedule.id,
                scheduleName: schedule.name,
                occurrenceKey: params.occurrenceKey,
                policy: schedule.prepPolicy,
                at: startedAt,
              },
              executionMode: schedule.executionMode,
              cache: true,
              duplicateKindHint: 'exact-document',
            });

            const outcome = enqueued.deduplicated ? 'duplicate' : 'enqueued';
            if (enqueued.deduplicated) duplicateCount++;
            else enqueuedCount++;

            this.db.prepare(`
              INSERT INTO folder_ingestions (id, schedule_id, folder_id, filename, file_size, mtime_ms, file_sha256, job_id, outcome, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)
            `).run(
              randomUUID(),
              schedule.id,
              folder.id,
              file.filename,
              file.size,
              file.mtimeMs,
              file.sha256,
              enqueued.job.id,
              outcome,
              this.ts(),
            );
          }

          detail = [
            params.missedSkippedCount ? `Catch-up ran once (${params.missedSkippedCount} older missed occurrences skipped).` : '',
            `Scanned "${folder.name}": ${discoveredCount} eligible PDF(s), ${enqueuedCount} enqueued, ${duplicateCount} duplicate(s), ${scan.skipped.length} skipped.`,
          ].filter(Boolean).join(' ');
        } else {
          const poll = await this.emailTriggers.pollConnection(schedule.sourceId, { sourceScheduleId: schedule.id });
          if (poll.error) throw new Error(poll.error);
          discoveredCount = poll.scannedMessages;
          enqueuedCount = poll.enqueuedJobs;
          duplicateCount = poll.duplicates;
          detail = [
            params.missedSkippedCount ? `Catch-up ran once (${params.missedSkippedCount} older missed occurrences skipped).` : '',
            `Polled mailbox folder "${poll.folder}": ${discoveredCount} message(s), ${enqueuedCount} enqueued, ${duplicateCount} duplicate(s).`,
          ].filter(Boolean).join(' ');
        }

        const completedAt = this.ts();
        this.db.prepare(`
          UPDATE schedule_runs
          SET status='completed', completed_at=?, discovered_count=?, enqueued_count=?, duplicate_count=?, detail=?
          WHERE id=?
        `).run(completedAt, discoveredCount, enqueuedCount, duplicateCount, detail, runId);

        this.db.prepare(`
          UPDATE schedules SET last_run_at=?, last_status='completed', last_error=NULL, updated_at=? WHERE id=?
        `).run(completedAt, completedAt, schedule.id);
      } catch (error) {
        const msg = error instanceof Error ? error.message.slice(0, 220) : 'Scheduled run failed.';
        const completedAt = this.ts();
        this.db.prepare(`
          UPDATE schedule_runs SET status='failed', completed_at=?, detail=? WHERE id=?
        `).run(completedAt, msg, runId);
        this.db.prepare(`
          UPDATE schedules SET last_run_at=?, last_status='failed', last_error=?, updated_at=? WHERE id=?
        `).run(completedAt, msg, completedAt, schedule.id);
        await this.notifications.emit({
          kind: 'workflow-failed',
          severity: 'danger',
          title: `Scheduled run failed: ${schedule.name}`,
          message: msg,
          dedupeKey: `schedule-fail:${schedule.id}`,
        });
      }

      const row = this.db.prepare('SELECT * FROM schedule_runs WHERE id=?').get(runId)!;
      return this.mapScheduleRun(row);
    } finally {
      this.runningSchedules.delete(scheduleId);
    }
  }

  async runNow(scheduleId: string): Promise<ScheduleRunRecord> {
    const schedule = this.getSchedule(scheduleId);
    const nowDate = this.clock();
    const key = `manual:${nowDate.toISOString()}:${randomUUID().slice(0, 6)}`;
    return this.runScheduleOccurrence(schedule.id, {
      occurrenceKey: key,
      triggerKind: 'manual',
      scheduledFor: nowDate.toISOString(),
    });
  }

  /**
   * Evaluates all enabled schedules against the current clock.
   * Implements bounded missed-schedule policy: at most ONE catch-up run after extended downtime,
   * immediately advancing next_run_at strictly into the future.
   */
  async tick(): Promise<ScheduleRunRecord[]> {
    if (this.stopped) return [];
    const nowDate = this.clock();
    const nowMs = nowDate.getTime();
    const schedules = this.listSchedules().filter(s => s.enabled);
    const fired: ScheduleRunRecord[] = [];

    for (const schedule of schedules) {
      if (this.runningSchedules.has(schedule.id)) continue;
      if (!schedule.nextRunAt) {
        const next = computeNextOccurrence(schedule, nowDate).toISOString();
        this.db.prepare('UPDATE schedules SET next_run_at=?, updated_at=? WHERE id=?').run(next, nowDate.toISOString(), schedule.id);
        continue;
      }

      const scheduledDate = new Date(schedule.nextRunAt);
      if (Number.isNaN(scheduledDate.getTime()) || scheduledDate.getTime() > nowMs) continue;

      // Count any additional missed occurrences between nextRunAt and now (bounded catch-up = at most 1 run!)
      let latestDue = scheduledDate;
      let missedSkippedCount = 0;
      let probe = computeNextOccurrence(schedule, latestDue);
      while (probe.getTime() <= nowMs && missedSkippedCount < 500) {
        missedSkippedCount++;
        latestDue = probe;
        probe = computeNextOccurrence(schedule, latestDue);
      }
      const futureNext = probe.getTime() > nowMs ? probe : computeNextOccurrence(schedule, nowDate);
      const occurrenceKey = formatOccurrenceKey(latestDue, schedule.timezone);
      const triggerKind = missedSkippedCount > 0 ? 'missed-catchup' : 'scheduled';

      const rec = await this.runScheduleOccurrence(schedule.id, {
        occurrenceKey,
        triggerKind,
        scheduledFor: latestDue.toISOString(),
        missedSkippedCount,
        nextRunAt: futureNext.toISOString(),
      });
      fired.push(rec);
    }

    return fired;
  }

  start(tickMs = 1_500) {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, tickMs);
      this.timer.unref?.();
    }
    void this.tick();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

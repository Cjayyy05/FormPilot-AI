import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LibraryEntry, RecordingEvidence, WorkflowDraft } from './authoring-model.ts';
import { validateDraft } from './authoring-validation.ts';
import { digest } from './invoice.ts';
import { now, transaction } from './store.ts';

type Frame = RecordingEvidence['frames'][number];
const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export class WorkflowLibrary {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS workflow_library (
      id TEXT PRIMARY KEY, archived INTEGER NOT NULL DEFAULT 0, latest INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1, draft TEXT, evidence TEXT, test_run TEXT);
      CREATE TABLE IF NOT EXISTS workflow_versions (
        id TEXT NOT NULL REFERENCES workflow_library(id), version INTEGER NOT NULL, definition TEXT NOT NULL,
        definition_hash TEXT NOT NULL, published_at TEXT NOT NULL, test_run TEXT NOT NULL REFERENCES runs(id),
        PRIMARY KEY (id, version));
      CREATE TABLE IF NOT EXISTS workflow_recording_frames (
        id TEXT NOT NULL REFERENCES workflow_library(id), frame TEXT NOT NULL, png BLOB NOT NULL, PRIMARY KEY(id, frame));`);
  }

  list() {
    return this.db.prepare('SELECT id FROM workflow_library ORDER BY rowid DESC').all().map(({ id }) => this.get(String(id)));
  }

  get(id: string): LibraryEntry {
    const row = this.db.prepare('SELECT * FROM workflow_library WHERE id=?').get(id);
    if (!row) throw new Error('Workflow was not found.');
    const latest = Number(row.latest);
    const versions = this.db.prepare('SELECT version,published_at,test_run FROM workflow_versions WHERE id=? ORDER BY version DESC').all(id);
    return { id, archived: Boolean(row.archived), latest, revision: Number(row.revision),
      ...(row.draft ? { draft: decode<WorkflowDraft>(row.draft), draftVersion: latest + 1 } : {}),
      ...(row.evidence ? { evidence: decode<RecordingEvidence>(row.evidence) } : {}),
      ...(row.test_run ? { testRunId: String(row.test_run) } : {}),
      ...(latest ? { published: this.version(id, latest) } : {}),
      versions: versions.map(item => ({ version: Number(item.version), publishedAt: String(item.published_at), testRunId: String(item.test_run) })),
    };
  }

  version(id: string, version: number) {
    const row = this.db.prepare('SELECT definition,definition_hash FROM workflow_versions WHERE id=? AND version=?').get(id, version);
    if (!row) throw new Error('Published workflow version is unavailable.');
    const draft = decode<WorkflowDraft>(row.definition);
    if (digest(draft) !== row.definition_hash) throw new Error('Published workflow definition did not match its saved hash.');
    return draft;
  }

  assertBackgroundEligible(draft: WorkflowDraft) {
    if (draft.target !== 'byoa' || !draft.applicationProfileId) return;
    const current = this.db.prepare("SELECT json_extract(data,'$.deploymentMode') AS mode FROM application_profiles WHERE id=?")
      .get(draft.applicationProfileId);
    const bound = draft.applicationProfileRevision && this.db.prepare(`SELECT json_extract(data,'$.deploymentMode') AS mode
      FROM application_profile_revisions WHERE id=? AND revision=?`).get(draft.applicationProfileId, draft.applicationProfileRevision);
    if (current?.mode === 'attended-https' || (bound && bound.mode === 'attended-https')) {
      throw new Error('Attended HTTPS requires direct preparation with the operator present.');
    }
  }

  create(draft: WorkflowDraft, recording?: { evidence: RecordingEvidence; frames: Partial<Record<Frame, Buffer>> }) {
    return transaction(this.db, () => {
      const id = randomUUID();
      this.db.prepare('INSERT INTO workflow_library(id,draft,evidence) VALUES (?,?,?)')
        .run(id, JSON.stringify(draft), recording ? JSON.stringify(recording.evidence) : null);
      for (const frame of recording?.evidence.frames ?? []) {
        const png = recording?.frames[frame];
        if (png) this.db.prepare('INSERT INTO workflow_recording_frames VALUES (?,?,?)').run(id, frame, png);
      }
      return this.get(id);
    });
  }

  frame(id: string, frame: string) {
    return this.db.prepare('SELECT png FROM workflow_recording_frames WHERE id=? AND frame=?').get(id, frame)?.png as Uint8Array | undefined;
  }

  editable(id: string, revision: number) {
    const entry = this.get(id);
    if (entry.archived || entry.revision !== revision) throw new Error('This workflow changed or was archived. Reopen it before continuing.');
    return entry;
  }

  save(id: string, revision: number, draft: WorkflowDraft) {
    return transaction(this.db, () => {
      const entry = this.editable(id, revision);
      if ((entry.draft ?? entry.published)?.target !== draft.target) throw new Error('Create a separate workflow to change targets.');
      if (entry.draft && digest(entry.draft) === digest(draft)) return entry;
      this.db.prepare('UPDATE workflow_library SET draft=?, revision=revision+1, test_run=NULL WHERE id=?').run(JSON.stringify(draft), id);
      return this.get(id);
    });
  }

  saveRecording(id: string, revision: number, draft: WorkflowDraft, recording: { evidence: RecordingEvidence; frames: Partial<Record<Frame, Buffer>> }) {
    return transaction(this.db, () => {
      const entry = this.editable(id, revision);
      if ((entry.draft ?? entry.published)?.target !== draft.target) throw new Error('Create a separate workflow to change targets.');
      this.db.prepare('UPDATE workflow_library SET draft=?, evidence=?, revision=revision+1, test_run=NULL WHERE id=?')
        .run(JSON.stringify(draft), JSON.stringify(recording.evidence), id);
      this.db.prepare('DELETE FROM workflow_recording_frames WHERE id=?').run(id);
      for (const frame of recording.evidence.frames) {
        const png = recording.frames[frame];
        if (png) this.db.prepare('INSERT INTO workflow_recording_frames VALUES (?,?,?)').run(id, frame, png);
      }
      return this.get(id);
    });
  }

  issues(entry: LibraryEntry) {
    if (!entry.draft) return ['Create a draft version first.'];
    return validateDraft(entry.draft, entry.evidence?.events.some(event => event.kind === 'unsupported'));
  }

  test(id: string, revision: number, createRun: (draft: WorkflowDraft, version: number) => string) {
    return transaction(this.db, () => {
      const entry = this.editable(id, revision);
      const issues = this.issues(entry);
      if (issues.length || !entry.draft || !entry.draftVersion) throw new Error(issues[0]);
      const runId = createRun(entry.draft, entry.draftVersion);
      this.db.prepare('UPDATE workflow_library SET test_run=? WHERE id=?').run(runId, id);
      return { entry: this.get(id), runId };
    });
  }

  publish(id: string, revision: number, review: (runId: string, version: number, hash: string) => boolean) {
    return transaction(this.db, () => {
      const entry = this.editable(id, revision);
      const issues = this.issues(entry);
      if (issues.length || !entry.draft || !entry.draftVersion) throw new Error(issues[0]);
      const hash = digest(entry.draft);
      if (!entry.testRunId || !review(entry.testRunId, entry.draftVersion, hash)) throw new Error('Review a successful dry run of this exact draft before publishing.');
      this.db.prepare('INSERT INTO workflow_versions VALUES (?,?,?,?,?,?)')
        .run(id, entry.draftVersion, JSON.stringify(entry.draft), hash, now(), entry.testRunId);
      this.db.prepare('UPDATE workflow_library SET latest=?,draft=NULL,test_run=NULL,revision=revision+1 WHERE id=?').run(entry.draftVersion, id);
      return this.get(id);
    });
  }

  archive(id: string, revision: number) {
    return transaction(this.db, () => {
      this.editable(id, revision);
      this.db.prepare('UPDATE workflow_library SET archived=1,revision=revision+1 WHERE id=?').run(id);
      return this.get(id);
    });
  }
}

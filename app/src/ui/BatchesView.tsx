import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { LibraryEntry } from '../authoring-model.ts';
import type { BatchRecord, PrepPolicy, QueueJobRecord, QueueJobState } from '../queue.ts';
import type { Layout } from '../store.ts';
import { invoiceWorkflow } from '../workflows.ts';
import { Icon } from './icons.tsx';
import { api, formatCompactDateTime, jsonRequest, layoutOptions } from './model.ts';
import type { Tone } from './model.ts';

type WorkflowOption = {
  id: string;
  version: number;
  name: string;
  target: string;
  label: string;
};

type BatchesResponse = {
  batches: BatchRecord[];
  limits: { maxFiles: number; maxTotalBytes: number; maxFileBytes: number };
};

const jobStateMeta: Record<QueueJobState, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  extracting: { label: 'Extracting', tone: 'info' },
  'needs-input-review': { label: 'Needs input review', tone: 'warning' },
  preparing: { label: 'Preparing', tone: 'info' },
  'awaiting-approval': { label: 'Awaiting approval', tone: 'warning' },
  'prepared-completed': { label: 'Prepared', tone: 'success' },
  'verified-completed': { label: 'Verified', tone: 'success' },
  'retry-scheduled': { label: 'Retry scheduled', tone: 'warning' },
  paused: { label: 'Paused', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  'submission-uncertain': { label: 'Submission uncertain', tone: 'danger' },
};

const batchStatusTone: Record<BatchRecord['status'], Tone> = {
  active: 'info',
  paused: 'warning',
  completed: 'success',
  'completed-with-exceptions': 'warning',
  cancelled: 'neutral',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BatchesView({
  openRun,
  openApprovals,
  demoMode,
  selectedBatchId,
  onSelectBatch,
}: {
  openRun: (runId: string) => void;
  openApprovals: () => void;
  demoMode: boolean;
  selectedBatchId: string;
  onSelectBatch: (id: string) => void;
}) {
  const [workflows, setWorkflows] = useState<WorkflowOption[]>([]);
  const [batches, setBatches] = useState<BatchRecord[]>([]);
  const [limits, setLimits] = useState({ maxFiles: 20, maxTotalBytes: 40 * 1024 * 1024, maxFileBytes: 5 * 1024 * 1024 });
  const [detail, setDetail] = useState<{ batch: BatchRecord; jobs: QueueJobRecord[] }>();

  const [selectedWorkflowKey, setSelectedWorkflowKey] = useState(`${invoiceWorkflow.id}:${invoiceWorkflow.version}`);
  const [batchName, setBatchName] = useState('');
  const [prepPolicy, setPrepPolicy] = useState<PrepPolicy>('auto-prepare');
  const [execMode, setExecMode] = useState<'hybrid' | 'baseline'>('hybrid');
  const [layout, setLayout] = useState<Layout>('normal');
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState('');
  const [error, setError] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [wfRes, batchRes, detailRes] = await Promise.all([
        api<{ library: LibraryEntry[] }>('/api/workflows'),
        api<BatchesResponse>('/api/batches'),
        selectedBatchId ? api<{ batch: BatchRecord; jobs: QueueJobRecord[] }>(`/api/batches/${selectedBatchId}`).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const opts: WorkflowOption[] = [
        {
          id: invoiceWorkflow.id,
          version: invoiceWorkflow.version,
          name: invoiceWorkflow.name,
          target: invoiceWorkflow.target,
          label: `${invoiceWorkflow.name} · v${invoiceWorkflow.version} (Simulated ERP)`,
        },
      ];
      for (const entry of wfRes.library) {
        if (!entry.archived && entry.published && entry.latest > 0 && entry.published.extraction?.enabled) {
          opts.push({
            id: entry.id,
            version: entry.latest,
            name: entry.published.name,
            target: entry.published.target,
            label: `${entry.published.name} · v${entry.latest} (${entry.published.target})`,
          });
        }
      }
      setWorkflows(opts);
      setBatches(batchRes.batches);
      if (batchRes.limits) setLimits(batchRes.limits);
      if (detailRes) setDetail(detailRes);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load batches.');
    }
  }, [selectedBatchId]);

  useEffect(() => {
    void loadData();
    const t = window.setInterval(() => { void loadData(); }, 900);
    return () => window.clearInterval(t);
  }, [loadData]);

  const addFiles = (incoming: FileList | null) => {
    if (!incoming?.length) return;
    setError('');
    const next = [...files];
    for (const f of Array.from(incoming)) {
      if (next.length >= limits.maxFiles) {
        setError(`A batch can contain at most ${limits.maxFiles} PDF documents.`);
        break;
      }
      next.push(f);
    }
    setFiles(next);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const removeFile = (index: number) => {
    setFiles(prev => prev.filter((_, i) => i !== index));
  };

  const totalSelectedBytes = files.reduce((sum, f) => sum + f.size, 0);

  async function handleStartBatch(event: FormEvent) {
    event.preventDefault();
    if (!files.length) return;
    setError('');
    if (files.length > limits.maxFiles) {
      setError(`Select at most ${limits.maxFiles} documents.`);
      return;
    }
    if (totalSelectedBytes > limits.maxTotalBytes) {
      setError(`Total batch size exceeds ${formatBytes(limits.maxTotalBytes)}.`);
      return;
    }
    const wf = workflows.find(w => `${w.id}:${w.version}` === selectedWorkflowKey) ?? workflows[0];
    if (!wf) {
      setError('Select a published workflow with document extraction enabled.');
      return;
    }
    setUploading(true);
    try {
      setUploadProgress('Creating batch...');
      const created = await api<{ batch: BatchRecord }>('/api/batches', jsonRequest('POST', {
        name: batchName.trim() || `${wf.name} batch (${files.length} PDFs)`,
        workflowId: wf.id,
        workflowVersion: wf.version,
        prepPolicy,
        executionMode: demoMode ? execMode : 'hybrid',
        cache: true,
        ...(demoMode && wf.target === 'simulated-erp' ? { layout } : {}),
      }));
      const batchId = created.batch.id;
      for (let i = 0; i < files.length; i++) {
        const doc = files[i]!;
        setUploadProgress(`Uploading ${i + 1} / ${files.length}: ${doc.name}`);
        await api(`/api/batches/${batchId}/files`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/pdf',
            'X-Document-Name': doc.name.replace(/[^a-zA-Z0-9_. -]/g, '_'),
            ...(demoMode && wf.target === 'simulated-erp' ? { 'X-Erp-Layout': layout } : {}),
          },
          body: doc,
        });
      }
      setFiles([]);
      setBatchName('');
      setUploadProgress('');
      onSelectBatch(batchId);
      await loadData();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start batch.');
    } finally {
      setUploading(false);
      setUploadProgress('');
    }
  }

  async function batchAction(url: string) {
    setError('');
    setBusyAction(true);
    try {
      await api(url, jsonRequest('POST', {}));
      await loadData();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Batch action failed.');
    } finally {
      setBusyAction(false);
    }
  }

  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Batches</h1>
          <p className="muted-sm">Upload multiple business PDFs into the persistent execution queue. Each document is isolated and requires individual approval before submission.</p>
        </div>
        {selectedBatchId && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSelectBatch('')}>
            <Icon name="arrowLeft" size={14} />
            <span>All batches</span>
          </button>
        )}
      </div>

      {error && (
        <div className="callout tone-danger" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{error}</div>
        </div>
      )}

      {!selectedBatchId && (
        <>
          <section className="surface">
            <div className="surface-header">
              <h2>Start a document batch</h2>
              <span className="muted-sm">Max {limits.maxFiles} PDFs · {formatBytes(limits.maxFileBytes)}/file · {formatBytes(limits.maxTotalBytes)} total</span>
            </div>
            <form className="surface-body batch-form" onSubmit={handleStartBatch}>
              <div className="form-grid-2">
                <div className="field">
                  <label htmlFor="batch-workflow">Published workflow</label>
                  <select
                    id="batch-workflow"
                    value={selectedWorkflowKey}
                    onChange={e => setSelectedWorkflowKey(e.target.value)}
                    disabled={uploading}
                  >
                    {workflows.map(wf => (
                      <option key={`${wf.id}:${wf.version}`} value={`${wf.id}:${wf.version}`}>{wf.label}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="batch-name">Batch label (optional)</label>
                  <input
                    id="batch-name"
                    type="text"
                    value={batchName}
                    onChange={e => setBatchName(e.target.value)}
                    placeholder="e.g. November vendor invoices"
                    maxLength={120}
                    disabled={uploading}
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label htmlFor="batch-prep-policy">Preparation policy</label>
                  <select
                    id="batch-prep-policy"
                    value={prepPolicy}
                    onChange={e => setPrepPolicy(e.target.value as PrepPolicy)}
                    disabled={uploading}
                  >
                    <option value="auto-prepare">Auto-prepare when all required fields are unambiguous</option>
                    <option value="manual-review">Manual input review before browser preparation</option>
                  </select>
                  <span className="muted-sm">
                    {prepPolicy === 'auto-prepare'
                      ? 'Ambiguous, missing, or conflicting fields still pause in input review. Final Save/Post always requires individual approval.'
                      : 'Every extracted document stops in Needs input review before browser preparation begins.'}
                  </span>
                </div>
                {demoMode && (
                  <div className="form-grid-2">
                    <div className="field">
                      <label htmlFor="batch-mode">Control resolution</label>
                      <select id="batch-mode" value={execMode} onChange={e => setExecMode(e.target.value as 'hybrid' | 'baseline')}>
                        <option value="hybrid">AI-assisted</option>
                        <option value="baseline">Conventional only</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="batch-layout">Simulated ERP layout</label>
                      <select id="batch-layout" value={layout} onChange={e => setLayout(e.target.value as Layout)}>
                        {(Object.entries(layoutOptions) as [Layout, string][]).map(([k, v]) => (
                          <option key={k} value={k}>{v}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              <div className="batch-drop">
                <input
                  ref={fileInputRef}
                  id="batch-pdf-input"
                  type="file"
                  multiple
                  accept="application/pdf,.pdf"
                  onChange={e => addFiles(e.target.files)}
                  className="sr-only"
                  disabled={uploading}
                />
                <div className="batch-drop-copy">
                  <Icon name="upload" size={18} />
                  <div>
                    <p className="empty-title">Select multiple PDF documents</p>
                    <p className="muted-sm">Each PDF is validated and queued independently. Invalid or duplicate files will not block valid documents.</p>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                >
                  Choose PDFs
                </button>
              </div>

              {files.length > 0 && (
                <div className="batch-file-list">
                  <div className="batch-file-summary">
                    <span><strong>{files.length}</strong> {files.length === 1 ? 'file' : 'files'} selected ({formatBytes(totalSelectedBytes)})</span>
                    <button type="button" className="text-btn" onClick={() => setFiles([])} disabled={uploading}>Clear all</button>
                  </div>
                  <ul className="compact-list">
                    {files.map((f, idx) => (
                      <li key={`${f.name}-${idx}`} className="compact-list-row">
                        <div className="row-main">
                          <Icon name="file" size={14} />
                          <span className="row-filename">{f.name}</span>
                          <span className="muted-sm tabular">{formatBytes(f.size)}</span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => removeFile(idx)}
                          disabled={uploading}
                          aria-label={`Remove ${f.name}`}
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={uploading || files.length === 0}>
                  {uploading ? uploadProgress || 'Uploading batch...' : `Start batch (${files.length})`}
                </button>
              </div>
            </form>
          </section>

          <section className="surface">
            <div className="surface-header">
              <h2>Batch history</h2>
              <span className="muted-sm tabular">{batches.length} {batches.length === 1 ? 'batch' : 'batches'}</span>
            </div>
            {batches.length === 0 ? (
              <div className="empty-inline">
                <div className="empty-copy">
                  <p className="empty-title">No document batches yet</p>
                  <p className="muted-sm">Upload multiple PDFs above to process them through the persistent queue.</p>
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Batch</th>
                      <th>Workflow</th>
                      <th>Progress</th>
                      <th>Status</th>
                      <th>Updated</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batches.map(batch => {
                      const doneCount = batch.counts.awaitingApproval + batch.counts.prepared + batch.counts.verified + batch.counts.needsReview + batch.counts.failed + batch.counts.duplicates + batch.counts.cancelled + batch.counts.uncertain;
                      const pct = batch.counts.total > 0 ? Math.round((doneCount / batch.counts.total) * 100) : 0;
                      return (
                        <tr key={batch.id}>
                          <td>
                            <button type="button" className="row-link-btn" onClick={() => onSelectBatch(batch.id)}>
                              <span className="row-filename">{batch.name}</span>
                              <span className="muted-sm">{batch.prepPolicy === 'auto-prepare' ? 'Auto-prepare' : 'Manual review'} · {batch.counts.total} docs</span>
                            </button>
                          </td>
                          <td>
                            <div className="cell-stack">
                              <span>{batch.workflowName} · v{batch.workflowVersion}</span>
                              <span className="muted-sm">{batch.target}</span>
                            </div>
                          </td>
                          <td>
                            <div className="batch-progress-cell">
                              <div className="progress-bar" aria-label={`${pct}% processed`}>
                                <span className="progress-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <span className="muted-sm tabular">
                                {batch.counts.awaitingApproval} approval · {batch.counts.verified} verified · {batch.counts.needsReview} review · {batch.counts.duplicates} dup · {batch.counts.failed} failed
                              </span>
                            </div>
                          </td>
                          <td>
                            <span className={`badge tone-${batchStatusTone[batch.status]}`}>{batch.status.replace(/-/g, ' ')}</span>
                          </td>
                          <td className="muted-sm tabular nowrap">{formatCompactDateTime(batch.updatedAt)}</td>
                          <td>
                            <div className="inline-actions">
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSelectBatch(batch.id)}>Inspect</button>
                              {batch.status === 'active' && (
                                <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/batches/${batch.id}/pause`)}>Pause</button>
                              )}
                              {batch.status === 'paused' && (
                                <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/batches/${batch.id}/resume`)}>Resume</button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {selectedBatchId && detail && (
        <>
          <section className="metric-grid" aria-label="Batch summary metrics">
            <div className="metric-card">
              <span className="metric-label">Total documents</span>
              <span className="metric-value tabular">{detail.batch.counts.total}</span>
              <span className="metric-meta">{detail.batch.workflowName} · v{detail.batch.workflowVersion}</span>
            </div>
            <div className="metric-card">
              <span className="metric-label">Awaiting approval</span>
              <span className={`metric-value tabular ${detail.batch.counts.awaitingApproval > 0 ? 'tone-text-warning' : ''}`}>
                {detail.batch.counts.awaitingApproval}
              </span>
              <span className="metric-meta">
                {detail.batch.counts.awaitingApproval > 0 ? (
                  <button type="button" className="text-btn" onClick={openApprovals}>Open Approval Inbox</button>
                ) : `${detail.batch.counts.prepared} prepared · ${detail.batch.counts.verified} verified`}
              </span>
            </div>
            <div className="metric-card">
              <span className="metric-label">Needs input review</span>
              <span className="metric-value tabular">{detail.batch.counts.needsReview}</span>
              <span className="metric-meta">{detail.batch.counts.queued + detail.batch.counts.active} queued/active</span>
            </div>
            <div className="metric-card">
              <span className="metric-label">Duplicates &amp; failed</span>
              <span className="metric-value tabular">{detail.batch.counts.duplicates + detail.batch.counts.failed}</span>
              <span className="metric-meta">{detail.batch.counts.duplicates} duplicates · {detail.batch.counts.failed} failed</span>
            </div>
          </section>

          <section className="surface">
            <div className="surface-header">
              <div>
                <h2>{detail.batch.name}</h2>
                <span className="muted-sm">
                  Policy: {detail.batch.prepPolicy === 'auto-prepare' ? 'Auto-prepare unambiguous documents' : 'Manual input review'} · Status: {detail.batch.status}
                </span>
              </div>
              <div className="inline-actions">
                {(detail.batch.counts.queued > 0 || detail.batch.status === 'active') && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/batches/${detail.batch.id}/pause`)}>Pause pending</button>
                )}
                {detail.batch.counts.paused > 0 && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/batches/${detail.batch.id}/resume`)}>Resume paused</button>
                )}
                {(detail.batch.counts.queued + detail.batch.counts.paused + detail.batch.counts.active > 0) && (
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/batches/${detail.batch.id}/cancel`)}>Cancel pending</button>
                )}
              </div>
            </div>

            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>State</th>
                    <th>Attempts</th>
                    <th>Outcome / Exception</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.jobs.map(job => {
                    const isDup = job.failureClass === 'duplicate';
                    const meta = isDup ? { label: 'Duplicate', tone: 'warning' as Tone } : jobStateMeta[job.state];
                    return (
                      <tr key={job.id}>
                        <td>
                          <div className="cell-stack">
                            <span className="row-filename">{job.filename}</span>
                            <span className="mono muted-sm">{job.documentSha256.slice(0, 12)} · {job.pages || '—'} pg</span>
                          </div>
                        </td>
                        <td>
                          <span className={`badge tone-${meta.tone}`}>{meta.label}</span>
                        </td>
                        <td className="tabular muted-sm">{job.attempts} / {job.maxAttempts}</td>
                        <td>
                          <div className="cell-stack">
                            <span>{job.failureReason || (job.state === 'awaiting-approval' ? 'Prepared and verified — ready for individual approval.' : job.state === 'verified-completed' ? 'Approved and independently verified.' : job.state === 'prepared-completed' ? 'Preparation complete. Submission is disabled.' : 'Processing in queue.')}</span>
                            {isDup && job.duplicateOfRunId && (
                              <button type="button" className="text-btn align-left" onClick={() => openRun(job.duplicateOfRunId!)}>
                                View original execution
                              </button>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="inline-actions">
                            {job.runId && (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => openRun(job.runId!)}>Open execution</button>
                            )}
                            {['queued', 'retry-scheduled'].includes(job.state) && (
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/queue/jobs/${job.id}/pause`)}>Pause</button>
                            )}
                            {job.state === 'paused' && (
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/queue/jobs/${job.id}/resume`)}>Resume</button>
                            )}
                            {['queued', 'retry-scheduled', 'paused', 'needs-input-review'].includes(job.state) && (
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/queue/jobs/${job.id}/cancel`)}>Cancel</button>
                            )}
                            {isDup && (
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busyAction} onClick={() => void batchAction(`/api/queue/jobs/${job.id}/reprocess`)}>Reprocess</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

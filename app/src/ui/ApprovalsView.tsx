import { useCallback, useEffect, useState } from 'react';
import type { ExtractedFieldState } from '../extraction.ts';
import type { RunInitiation } from '../store.ts';
import type { WorkflowRef } from '../workflows.ts';
import { Icon } from './icons.tsx';
import { api, formatCompactDateTime, formatMoney, jsonRequest } from './model.ts';
import type { Tone } from './model.ts';

const canonicalLabels: Record<string, string> = {
  supplier: 'Supplier',
  invoiceNumber: 'Invoice reference',
  invoiceDate: 'Invoice date',
  currency: 'Currency',
  totalMinor: 'Total payable',
  assetTag: 'Asset tag',
  serial: 'Serial number',
  assetName: 'Asset name',
  company: 'Company',
  model: 'Model',
  status: 'Status',
  firstName: 'First name',
  lastName: 'Last name',
  accountName: 'Company name',
  emailAddress: 'Email',
  phoneNumber: 'Phone',
  description: 'Description',
};

function formatPayloadValue(key: string, value: unknown, payload: Record<string, unknown>): string {
  if (key === 'totalMinor' && typeof value === 'number') {
    const currency = typeof payload.currency === 'string' ? payload.currency : 'MYR';
    return formatMoney({ currency: currency as 'MYR', totalMinor: value });
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

type ApprovalItem = {
  runId: string;
  jobId: string | null;
  batchId: string | null;
  filename: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  failure: string | null;
  hasPdf: boolean;
  documentHash: string | null;
  workflowRef: WorkflowRef;
  initiation: RunInitiation;
  sourceRef: Record<string, unknown> | null;
  draft: { id: string; version: number; hash: string; payload: Record<string, unknown> } | null;
  extractedFields: ExtractedFieldState[] | null;
  hasSelectableText: boolean | null;
  usage: { extraction: number; recovery: number };
  recovery: {
    liveRecoveryCount: number;
    injectedRecoveryCount: number;
    reusedCount: number;
    savedMappingCount: number;
    quarantinedCount: number;
  };
  staleReason: string | null;
  approvalEligible: boolean;
  canReprepare: boolean;
};

type ApprovalInboxResponse = {
  awaitingApproval: ApprovalItem[];
  needsInputReview: ApprovalItem[];
  needsAttention: ApprovalItem[];
  counts: {
    awaitingApproval: number;
    needsInputReview: number;
    needsAttention: number;
  };
};

type InboxTab = 'awaiting' | 'review' | 'attention';

const sourceLabels: Record<string, { label: string; tone: Tone }> = {
  manual: { label: 'Manual', tone: 'neutral' },
  'batch-upload': { label: 'Batch upload', tone: 'accent' },
  'email-trigger': { label: 'Email trigger', tone: 'info' },
  schedule: { label: 'Scheduled', tone: 'ai' },
};

export function ApprovalsView({ openRun, busy }: { openRun: (runId: string) => void; busy: boolean }) {
  const [tab, setTab] = useState<InboxTab>('awaiting');
  const [inbox, setInbox] = useState<ApprovalInboxResponse>({
    awaitingApproval: [],
    needsInputReview: [],
    needsAttention: [],
    counts: { awaitingApproval: 0, needsInputReview: 0, needsAttention: 0 },
  });
  const [attestations, setAttestations] = useState<Record<string, boolean>>({});
  const [expandedPdf, setExpandedPdf] = useState<Record<string, boolean>>({});
  const [workingId, setWorkingId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadInbox = useCallback(async () => {
    try {
      const data = await api<ApprovalInboxResponse>('/api/approvals');
      setInbox(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load approval inbox.');
    }
  }, []);

  useEffect(() => {
    void loadInbox();
    const t = window.setInterval(() => { void loadInbox(); }, 900);
    return () => window.clearInterval(t);
  }, [loadInbox]);

  async function approveOne(item: ApprovalItem) {
    if (!item.draft || !item.approvalEligible) return;
    setError('');
    setNotice('');
    setWorkingId(item.runId);
    try {
      await api(`/api/runs/${item.runId}/approve`, jsonRequest('POST', {
        accept: true,
        draftId: item.draft.id,
        version: item.draft.version,
        hash: item.draft.hash,
      }));
      setNotice(`Individual approval submitted for ${item.filename}. Verifying stored record...`);
      setAttestations(prev => ({ ...prev, [item.runId]: false }));
      await loadInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed.');
    } finally {
      setWorkingId('');
    }
  }

  async function rejectOne(item: ApprovalItem) {
    setError('');
    setNotice('');
    setWorkingId(item.runId);
    try {
      await api(`/api/runs/${item.runId}/reject`, jsonRequest('POST', {}));
      setNotice(`Returned ${item.filename} for review.`);
      await loadInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Reject failed.');
    } finally {
      setWorkingId('');
    }
  }

  async function reprepareOne(item: ApprovalItem) {
    setError('');
    setNotice('');
    setWorkingId(item.runId);
    try {
      await api(`/api/runs/${item.runId}/reprepare`, jsonRequest('POST', {}));
      setNotice(`Re-queued browser preparation for ${item.filename} (verified extraction preserved; 0 extra extraction calls).`);
      await loadInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Re-prepare failed.');
    } finally {
      setWorkingId('');
    }
  }

  async function reconcileOne(item: ApprovalItem) {
    setError('');
    setNotice('');
    setWorkingId(item.runId);
    try {
      await api(`/api/runs/${item.runId}/reconcile`, jsonRequest('POST', {}));
      setNotice(`Started read-only reconciliation for ${item.filename}.`);
      await loadInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Reconciliation failed.');
    } finally {
      setWorkingId('');
    }
  }

  const items = tab === 'awaiting'
    ? inbox.awaitingApproval
    : tab === 'review'
      ? inbox.needsInputReview
      : inbox.needsAttention;

  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Approval inbox</h1>
          <p className="muted-sm">Review each prepared business record individually. Exact-record attestation is bound to the current draft ID, version, and hash — blanket Approve All is intentionally disabled.</p>
        </div>
        <div className="filter-group" role="tablist" aria-label="Approval inbox views">
          {([
            ['awaiting', 'Awaiting approval', inbox.counts.awaitingApproval],
            ['review', 'Needs input review', inbox.counts.needsInputReview],
            ['attention', 'Attention & reconciliation', inbox.counts.needsAttention],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`filter-pill ${tab === key ? 'active' : ''}`}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              <span className="pill-count tabular">{count}</span>
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="callout tone-danger" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{error}</div>
        </div>
      )}
      {notice && (
        <div className="callout tone-info" role="status">
          <Icon name="info" size={15} className="callout-icon" />
          <div className="callout-body">{notice}</div>
        </div>
      )}

      {items.length === 0 ? (
        <section className="surface">
          <div className="empty-inline">
            <div className="empty-copy">
              <p className="empty-title">
                {tab === 'awaiting'
                  ? 'No prepared records awaiting approval'
                  : tab === 'review'
                    ? 'No documents waiting for input review'
                    : 'No records requiring reconciliation or re-preparation'}
              </p>
              <p className="muted-sm">Prepared records from manual runs, batches, incoming emails, and schedules appear here automatically.</p>
            </div>
          </div>
        </section>
      ) : (
        <div className="approval-stack">
          {items.map(item => {
            const src = sourceLabels[item.initiation.sourceType] ?? sourceLabels.manual!;
            const checked = Boolean(attestations[item.runId]);
            const isWorking = workingId === item.runId;
            const showPdf = Boolean(expandedPdf[item.runId]);
            const payloadEntries = item.draft ? Object.entries(item.draft.payload).filter(([k]) => k !== 'lines') : [];
            const recoveryLabel = item.recovery.liveRecoveryCount > 0
              ? `Live AI recovery (${item.recovery.liveRecoveryCount})`
              : item.recovery.injectedRecoveryCount > 0
                ? `Injected recovery (${item.recovery.injectedRecoveryCount})`
                : item.recovery.reusedCount > 0
                  ? `Mapping reused (${item.recovery.reusedCount})`
                  : 'Conventional';

            return (
              <article key={item.runId} className={`surface approval-card ${item.staleReason ? 'is-stale' : ''}`}>
                <div className="surface-header">
                  <div className="approval-card-head">
                    <span className="row-filename">{item.filename}</span>
                    <span className={`badge tone-${src.tone}`}>{src.label}</span>
                    <span className="badge tone-neutral">{item.workflowRef.targetName}</span>
                    <span className={`badge tone-${item.recovery.liveRecoveryCount > 0 ? 'ai' : item.recovery.reusedCount > 0 ? 'info' : 'neutral'}`}>
                      {recoveryLabel}
                    </span>
                  </div>
                  <div className="inline-actions">
                    <span className="muted-sm tabular">{formatCompactDateTime(item.updatedAt)}</span>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => openRun(item.runId)}>
                      Open execution
                    </button>
                  </div>
                </div>

                <div className="surface-body approval-card-body">
                  <div className="approval-meta-strip">
                    <span><strong>Workflow:</strong> {item.workflowRef.name} v{item.workflowRef.version}</span>
                    <span><strong>Initiation:</strong> {item.initiation.label || item.initiation.sourceType}</span>
                    {item.sourceRef?.sender ? <span><strong>Sender:</strong> {String(item.sourceRef.sender)}</span> : null}
                    {item.sourceRef?.subject ? <span><strong>Subject:</strong> {String(item.sourceRef.subject)}</span> : null}
                    <span className="tabular"><strong>AI calls:</strong> {item.usage.extraction} extraction · {item.usage.recovery} recovery</span>
                  </div>

                  {item.staleReason && (
                    <div className="callout tone-danger">
                      <Icon name="alert" size={15} className="callout-icon" />
                      <div className="callout-body">
                        <strong>Draft invalidated:</strong> {item.staleReason}
                      </div>
                    </div>
                  )}

                  {item.failure && !item.staleReason && (
                    <div className="callout tone-warning">
                      <Icon name="alert" size={15} className="callout-icon" />
                      <div className="callout-body">{item.failure}</div>
                    </div>
                  )}

                  {payloadEntries.length > 0 && item.draft && (
                    <div className="canonical-grid">
                      {payloadEntries.map(([k, v]) => (
                        <div key={k} className="canonical-cell">
                          <span className="muted-sm">{canonicalLabels[k] ?? k}</span>
                          <span className="mono">{formatPayloadValue(k, v, item.draft!.payload)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {item.draft && (
                    <div className="muted-sm mono draft-fingerprint">
                      Draft {item.draft.id.slice(0, 8)} · v{item.draft.version} · SHA-256 {item.draft.hash.slice(0, 16)}…
                    </div>
                  )}

                  {item.hasPdf && (
                    <div>
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => setExpandedPdf(prev => ({ ...prev, [item.runId]: !prev[item.runId] }))}
                      >
                        {showPdf ? 'Hide source PDF' : 'Inspect source PDF'}
                      </button>
                      {showPdf && (
                        <iframe
                          className="pdf-preview-frame"
                          src={`/api/runs/${item.runId}/document`}
                          title={`Source PDF for ${item.filename}`}
                        />
                      )}
                    </div>
                  )}

                  {item.status === 'awaiting-approval' && item.approvalEligible && (
                    <div className="approval-action-bar">
                      <label className="attest-label">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e => setAttestations(prev => ({ ...prev, [item.runId]: e.target.checked }))}
                        />
                        <span>I verified the exact prepared values above for this single record.</span>
                      </label>
                      <div className="inline-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || isWorking}
                          onClick={() => void rejectOne(item)}
                        >
                          Return for review
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={!checked || busy || isWorking}
                          onClick={() => void approveOne(item)}
                        >
                          Approve and submit
                        </button>
                      </div>
                    </div>
                  )}

                  {item.status === 'awaiting-approval' && !item.approvalEligible && item.canReprepare && (
                    <div className="inline-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || isWorking}
                        onClick={() => void reprepareOne(item)}
                      >
                        Re-prepare fresh draft (0 extraction calls)
                      </button>
                    </div>
                  )}

                  {item.status === 'extraction-review' && (
                    <div className="inline-actions">
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => openRun(item.runId)}>
                        Review extracted inputs
                      </button>
                    </div>
                  )}

                  {item.status === 'needs-review' && item.canReprepare && (
                    <div className="inline-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || isWorking}
                        onClick={() => void reprepareOne(item)}
                      >
                        Re-prepare with preserved inputs
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => openRun(item.runId)}>
                        Inspect execution
                      </button>
                    </div>
                  )}

                  {item.status === 'submission-unknown' && (
                    <div className="inline-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || isWorking}
                        onClick={() => void reconcileOne(item)}
                      >
                        Check stored record (read-only)
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

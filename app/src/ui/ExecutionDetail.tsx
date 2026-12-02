import { useState } from 'react';
import type { FormEvent } from 'react';
import type { HumanReconciliation } from '../byoa-assurance.ts';
import type { Editor, Invoice } from '../invoice.ts';
import type { Event, Layout, Run } from '../store.ts';
import type { VisualInput } from '../visual/invoice.ts';
import type { VisualPreset } from '../visual/target.ts';
import { DocumentExtractionReview } from './DocumentExtractionReview.tsx';
import { Icon } from './icons.tsx';
import { SemanticReviewPanel } from './SemanticReviewPanel.tsx';
import { VerifiedVisualLines, VisualEvidence, VisualFields } from './VisualReview.tsx';
import {
  eventLabels,
  extractMethodRows,
  fieldLabels,
  formatMoney,
  formatTime,
  invoiceFields,
  layoutOptions,
  resolutionForEvents,
  statusMeta,
  visualLayouts,
} from './model.ts';
import type { Detail } from './model.ts';

type Props = {
  detail?: Detail;
  loading: boolean;
  editor: Editor;
  setEditor: (next: Editor) => void;
  visualInput: VisualInput;
  setVisualInput: (next: VisualInput) => void;
  visualPreset: VisualPreset;
  setVisualPreset: (next: VisualPreset) => void;
  layout: Layout;
  setLayout: (next: Layout) => void;
  mode: 'hybrid' | 'baseline';
  setMode: (next: 'hybrid' | 'baseline') => void;
  cache: boolean;
  setCache: (next: boolean) => void;
  demoMode: boolean;
  confirm: boolean;
  setConfirm: (next: boolean) => void;
  busy: boolean;
  working: boolean;
  onSaveReview: () => void;
  onReviewDocument: (payload: { inputs: Record<string, string>; documentHash: string; workflowVersion: number; definitionHash: string }) => void;
  onStartAutomation: () => void;
  onStartDocument: () => void;
  onApprove: () => void;
  onReject: () => void;
  onReconcile: () => void;
  onReconciliationDisposition: (data: Pick<HumanReconciliation, 'disposition' | 'explanation'> & { attempt: string }) => void;
  onSemanticConfirm?: (reviewId: string, reason?: string) => void;
  onSemanticReject?: (reviewId: string) => void;
  onBack: () => void;
};

type RailStage = {
  key: string;
  label: string;
  sub: string;
  state: 'done' | 'active' | 'attention' | 'escalated' | 'pending';
};

function buildProgressRail(run: Run, events: Event[]): RailStage[] {
  const hasEvent = (kind: string) => events.some(e => e.kind === kind);
  const hasAi = hasEvent('live-recovery') || hasEvent('recovery-validated') || hasEvent('visual-recovery-request');
  const hasReuse = hasEvent('mapping-reused');
  const extracted = run.status !== 'extracting';
  const reviewed = (!!run.invoice || !!run.documentExtraction?.confirmedHash || (!!run.authored && !run.documentExtraction)) &&
    !['extracting', 'extraction-review'].includes(run.status);
  const canonicalDone = !!run.preparedEnvelope || hasEvent('canonical-verified') ||
    ['awaiting-approval', 'approved', 'submitting', 'verified-record', 'submission-unknown'].includes(run.status);
  const offlinePrepared = run.status === 'prepared' && !!run.preparedEnvelope && !run.authored?.dryRun;
  const approvedDone = !!run.approval || ['approved', 'submitting', 'verified-record', 'submission-unknown'].includes(run.status);
  const verifiedDone = run.status === 'verified-record';
  const escalated = run.status === 'needs-review' || run.status === 'failed';

  const entrySub = run.status === 'recovering'
    ? 'Live AI recovery'
    : run.status === 'automating'
      ? 'Playwright running'
      : hasAi
        ? (escalated ? 'AI abstained' : 'AI recovered')
        : hasReuse
          ? 'Mapping reused'
          : canonicalDone
            ? 'Conventional'
            : escalated
              ? 'Escalated'
              : 'Waiting';

  const entryState: RailStage['state'] = canonicalDone
    ? 'done'
    : run.status === 'automating' || run.status === 'recovering'
      ? 'active'
      : escalated && reviewed
        ? 'escalated'
        : 'pending';

  return [
    {
      key: 'extract',
      label: run.authored && !run.documentExtraction ? 'Input' : 'Extract',
      sub: run.authored && !run.documentExtraction ? 'Structured values' : run.status === 'extracting' ? 'Reading PDF' : `${run.pages}p parsed`,
      state: run.status === 'extracting' ? 'active' : 'done',
    },
    {
      key: 'review',
      label: 'Review',
      sub: run.status === 'extraction-review' ? 'Verify fields' : reviewed ? 'Confirmed' : 'Pending',
      state: reviewed ? 'done' : run.status === 'extraction-review' ? 'attention' : extracted ? 'pending' : 'pending',
    },
    {
      key: 'entry',
      label: run.authored?.workflow.target === 'byoa' ? 'Preparation' : 'ERP Entry',
      sub: entrySub,
      state: entryState,
    },
    {
      key: 'approve',
      label: 'Approve',
      sub: approvedDone ? 'Signed' : offlinePrepared ? 'Submission disabled' : run.status === 'prepared' ? 'Dry run only' : run.status === 'awaiting-approval' ? 'Draft ready' : 'Pending',
      state: approvedDone ? 'done' : run.status === 'awaiting-approval' ? 'attention' : 'pending',
    },
    {
      key: 'verify',
      label: 'Verify Record',
      sub: verifiedDone ? 'Matched ERP' : offlinePrepared ? 'Offline preparation' : run.status === 'submitting' ? 'Posting' : run.status === 'submission-unknown' ? 'Reconcile' : 'Pending',
      state: verifiedDone ? 'done' : run.status === 'submitting' ? 'active' : run.status === 'submission-unknown' ? 'escalated' : 'pending',
    },
  ];
}

function CopyHashButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted local contexts
    }
  }
  return (
    <button
      type="button"
      className="icon-btn-xs"
      onClick={() => void handleCopy()}
      aria-label={copied ? 'Copied draft hash' : 'Copy draft hash'}
      title={copied ? 'Copied' : 'Copy draft hash'}
    >
      <Icon name={copied ? 'check' : 'copy'} size={12} />
    </button>
  );
}

export function ExecutionDetail({
  detail,
  loading,
  editor,
  setEditor,
  visualInput,
  setVisualInput,
  visualPreset,
  setVisualPreset,
  layout,
  setLayout,
  mode,
  setMode,
  cache,
  setCache,
  demoMode,
  confirm,
  setConfirm,
  busy,
  working,
  onSaveReview,
  onReviewDocument,
  onStartAutomation,
  onStartDocument,
  onApprove,
  onReject,
  onReconcile,
  onReconciliationDisposition,
  onSemanticConfirm,
  onSemanticReject,
  onBack,
}: Props) {
  const [showAllEvents, setShowAllEvents] = useState(false);

  if (loading || !detail) {
    return (
      <section className="surface" role="status" aria-live="polite">
        <div className="empty-inline">Loading execution details…</div>
      </section>
    );
  }

  const current = detail.run;
  const events = detail.events;
  const meta = statusMeta[current.status];
  const resolution = resolutionForEvents(current, events);
  const rail = buildProgressRail(current, events);
  const methodRows = extractMethodRows(events);
  const url = `/api/runs/${current.id}`;
  const draftInvoice = current.draft?.invoice;
  const verifiedInvoice: Invoice | undefined = current.draft?.invoice ?? current.invoice;
  const editable = !current.authored && ['extraction-review', 'ready', 'needs-review', 'awaiting-approval'].includes(current.status) && (!!current.fields || !!current.target);
  const unsaved = editable && (current.target ? JSON.stringify(current.visualInput) !== JSON.stringify(visualInput) :
    !!current.fields && invoiceFields.some(field => current.fields?.[field] !== editor[field]));
  const savedMapping = events.filter(e => e.kind === 'mapping-saved');
  const quarantinedMapping = events.filter(e => e.kind === 'mapping-quarantined');
  const rawExtraction = (current.extraction && typeof current.extraction === 'object' ? current.extraction : undefined) as Record<string, string | null> | undefined;
  const methodSummary = (() => {
    const conv = methodRows.filter(r => r.method === 'Conventional').length;
    const ai = methodRows.filter(r => r.method === 'Live AI recovery').length;
    const reused = methodRows.filter(r => r.method === 'Mapping reused').length;
    return [
      conv ? `${conv} conventional` : '',
      ai ? `${ai} live AI` : '',
      reused ? `${reused} reused` : '',
    ].filter(Boolean).join(' · ');
  })();

  const keyEvents = events.filter(ev => !['conventional-locator', 'browser-readback', 'browser-write', 'visual-action'].includes(ev.kind));
  const visibleEvents = showAllEvents ? events : keyEvents.slice(-8);

  const handleReviewSubmit = (event: FormEvent) => {
    event.preventDefault();
    onSaveReview();
  };

  const handleStartSubmit = (event: FormEvent) => {
    event.preventDefault();
    onStartAutomation();
  };

  const reviewForm = editable && (
    <form className="field-grid" onSubmit={handleReviewSubmit}>
      {current.target ? <VisualFields input={visualInput} change={setVisualInput} /> : invoiceFields.map(field => {
        const rawVal = rawExtraction?.[field];
        const modified = rawVal !== undefined && rawVal !== null && String(rawVal) !== (editor[field] ?? '');
        return (
          <div className="field" key={field}>
            <div className="field-label-row">
              <label htmlFor={field}>{fieldLabels[field]}</label>
              {modified && <span className="field-hint">Edited</span>}
            </div>
            <input
              id={field}
              value={editor[field] ?? ''}
              type={field === 'invoiceDate' ? 'date' : 'text'}
              inputMode={field === 'total' ? 'decimal' : undefined}
              onChange={e => setEditor({ ...editor, [field]: e.target.value })}
            />
            {current.errors?.[field] && <small className="field-error" role="alert">{current.errors[field]}</small>}
          </div>
        );
      })}
      <div className="field-actions">
        <button type="submit" className={current.status === 'extraction-review' ? 'btn btn-primary' : 'btn btn-secondary'} disabled={working}>
          Save reviewed invoice
        </button>
        {unsaved && <span className="muted-sm">Unsaved edits</span>}
      </div>
    </form>
  );

  return (
    <div className="view-stack">
      {/* Execution header */}
      <div className="exec-header">
        <div className="exec-header-left">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
            <Icon name="arrowLeft" size={14} />
            <span>Executions</span>
          </button>
          <div className="exec-title-row">
            <h1 className="page-title">{current.filename}</h1>
            <span className={`badge tone-${meta.tone} status ${current.status}`} role="status">
              {current.status === 'prepared' && current.preparedEnvelope && !current.authored?.dryRun ? 'Prepared offline' : meta.label}
            </span>
            {current.target && <span className="badge tone-neutral">Visual canvas</span>}
            {detail.protectionStatus === 'semantic-protected' && (
              <span className="badge tone-success">Semantic Drift Protection</span>
            )}
            {detail.protectionStatus === 'legacy-unprotected' && current.authored && (
              <span className="badge tone-neutral">Legacy contract</span>
            )}
            {resolution.key !== 'pending' && (
              <span className={`badge tone-${resolution.tone}`}>{resolution.label}</span>
            )}
          </div>
          {current.authored && <p className="muted-sm">{current.workflowRef?.name} · v{current.workflowRef?.version} · {current.documentExtraction ? 'Document extraction' : 'Structured input'}</p>}
        </div>
        {(!current.authored || Boolean(current.documentExtraction)) && <div className="exec-header-actions">
          <a className="btn btn-secondary btn-sm" href={`${url}/document`} target="_blank" rel="noreferrer">
            <Icon name="file" size={14} />
            <span>Original PDF</span>
          </a>
        </div>}
      </div>

      {detail.semanticReviews && detail.semanticReviews.length > 0 && onSemanticConfirm && onSemanticReject && (
        <SemanticReviewPanel
          reviews={detail.semanticReviews}
          busy={busy || working}
          onConfirm={onSemanticConfirm}
          onReject={onSemanticReject}
        />
      )}

      {/* Horizontal 5-stage factual workflow rail */}
      <section className="surface rail-surface" aria-label="Workflow progress">
        <ol className="progress-rail">
          {rail.map(stage => (
            <li key={stage.key} className={`rail-step is-${stage.state}`}>
              <div className="rail-step-top">
                <span className="rail-step-name">{stage.label}</span>
                <span className="rail-step-state">{stage.sub}</span>
              </div>
              <div className="rail-bar" aria-hidden="true" />
            </li>
          ))}
        </ol>
      </section>

      {/* Active live status banners */}
      {current.status === 'extracting' && (
        <div className="callout tone-info" role="status">
          <Icon name="info" size={15} className="callout-icon" />
          <div className="callout-body">
            <strong>Extracting invoice fields</strong> — Reading uploaded PDF document with the configured adviser.
          </div>
        </div>
      )}

      {(current.status === 'automating' || current.status === 'recovering') && (
        <div className={`callout ${current.status === 'recovering' ? 'tone-ai' : 'tone-info'}`} role="status">
          <Icon name="info" size={15} className="callout-icon" />
          <div className="callout-body">
            <strong>{current.status === 'recovering' ? 'Live AI recovery active' : 'Browser automation running'}</strong>
            {' — '}
            {current.status === 'recovering'
              ? current.target ? 'Conventional pixel matching missed a control. Gemini is reading the canvas screenshot.' : 'Conventional locator missed a control. Inspecting curated visible candidates with Gemini.'
              : 'Playwright is entering reviewed fields in the headed simulated ERP browser.'}
          </div>
        </div>
      )}

      {/* Safe escalation / failure notice */}
      {current.failure && (
        <div className={`callout ${current.status === 'submission-unknown' || current.status === 'failed' ? 'tone-danger' : 'tone-warning'}`} role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">
            <strong>{current.status === 'needs-review' ? 'Safe escalation — review required' : current.status === 'submission-unknown' ? 'Submission outcome unconfirmed' : 'Workflow error'}</strong>
            <p className="callout-detail">{current.failure}</p>
            {current.status === 'needs-review' && (
              <p className="callout-meta">No ERP record was posted. {current.target ? 'Inspect the visual evidence below.' : 'Inspect the resolution breakdown below or update fields before retrying.'}</p>
            )}
          </div>
        </div>
      )}

      {current.status === 'prepared' && current.fields && <section className="surface">
        <div className="surface-header"><h2>Verified dry run values</h2></div>
        <div className="surface-body"><dl className="kv-grid">{invoiceFields.map(field => <div className="kv-cell" key={field}>
          <dt>{fieldLabels[field]}</dt><dd>{current.fields?.[field]}</dd>
        </div>)}</dl></div>
      </section>}

      {/* Priority 1: Awaiting human approval */}
      {current.status === 'awaiting-approval' && draftInvoice && current.draft && (
        <section className="surface approval-surface">
          <div className="surface-header">
            <div className="surface-title-group">
              <h2>Approve verified ERP draft</h2>
              <span className="badge tone-success">Canonical draft verified</span>
            </div>
            {methodSummary && <span className="muted-sm tabular">{methodSummary}</span>}
          </div>

          <div className="surface-body">
            <dl className="kv-grid">
              <div className="kv-cell">
                <dt>Supplier</dt>
                <dd>{draftInvoice.supplier}</dd>
              </div>
              <div className="kv-cell">
                <dt>Invoice reference</dt>
                <dd className="mono">{draftInvoice.invoiceNumber}</dd>
              </div>
              <div className="kv-cell">
                <dt>Invoice date</dt>
                <dd className="tabular">{draftInvoice.invoiceDate}</dd>
              </div>
              <div className="kv-cell">
                <dt>Total payable</dt>
                <dd className="tabular amount-val">{formatMoney(draftInvoice)}</dd>
              </div>
              <div className="kv-cell">
                <dt>Draft version</dt>
                <dd className="mono">{String(current.draft.version)}</dd>
              </div>
              <div className="kv-cell">
                <dt>Draft hash</dt>
                <dd className="mono hash-cell">
                  <span title={current.draft.hash}>{current.draft.hash.slice(0, 14)}…</span>
                  <CopyHashButton value={current.draft.hash} />
                </dd>
              </div>
            </dl>

            {current.draft.visual && <VerifiedVisualLines invoice={current.draft.visual} />}
            <div className="approval-controls">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={confirm}
                  onChange={e => setConfirm(e.target.checked)}
                />
                <span>I reviewed this exact draft and approve posting</span>
              </label>

              {unsaved && (
                <p className="field-error">Save your invoice changes and verify a new draft before posting.</p>
              )}

              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!confirm || working || busy || unsaved}
                  onClick={onApprove}
                >
                  Approve and post invoice
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={working}
                  onClick={onReject}
                >
                  Return for review
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Priority 1: Verified submitted record */}
      {current.status === 'verified-record' && current.recordId && (
        <section className="surface verified-surface">
          <div className="surface-header">
            <div className="surface-title-group">
              <h2>ERP record verified</h2>
              <span className="badge tone-success">Fresh readback matched</span>
            </div>
            <a className="btn btn-primary btn-sm" href={`${detail.erpOrigin}/records/${current.recordId}`} target="_blank" rel="noreferrer">
              <span>Open simulated ERP record {current.recordId.slice(0, 8)}</span>
              <Icon name="external" size={13} />
            </a>
          </div>
          <div className="surface-body">
            {verifiedInvoice && (
              <dl className="kv-grid">
                <div className="kv-cell">
                  <dt>Supplier</dt>
                  <dd>{verifiedInvoice.supplier}</dd>
                </div>
                <div className="kv-cell">
                  <dt>Invoice reference</dt>
                  <dd className="mono">{verifiedInvoice.invoiceNumber}</dd>
                </div>
                <div className="kv-cell">
                  <dt>Invoice date</dt>
                  <dd className="tabular">{verifiedInvoice.invoiceDate}</dd>
                </div>
                <div className="kv-cell">
                  <dt>Total payable</dt>
                  <dd className="tabular amount-val">{formatMoney(verifiedInvoice)}</dd>
                </div>
                <div className="kv-cell">
                  <dt>ERP record ID</dt>
                  <dd className="mono">{current.recordId}</dd>
                </div>
                {!current.target && <div className="kv-cell">
                  <dt>Mapping persistence</dt>
                  <dd>
                    {savedMapping.length > 0
                      ? `${savedMapping.length} verified mapping saved`
                      : events.some(e => e.kind === 'mapping-reused')
                        ? 'Reused persisted mapping'
                        : 'Standard locators only'}
                  </dd>
                </div>}
              </dl>
            )}
          </div>
        </section>
      )}

      {current.target && current.status === 'verified-record' && current.draft?.visual && <section className="surface">
        <div className="surface-header"><h2>Verified lines</h2></div>
        <div className="surface-body"><VerifiedVisualLines invoice={current.draft.visual} /></div>
      </section>}

      {/* Priority 1: BYOA Prepared Action Review */}
      {current.preparedEnvelope && ['prepared', 'awaiting-approval', 'verified-record', 'submission-unknown', 'needs-review'].includes(current.status) && (
        <section className="surface">
          <div className="surface-header">
            <div className="surface-title-group">
              <h2>BYOA prepared action</h2>
              <span className={`badge ${detail.qualificationCurrent === false ? 'tone-warning'
                : current.preparedEnvelope.assurance || current.preparedEnvelope.supportTier === 'verified-submission-eligible' ? 'tone-success' : 'tone-warning'}`}>
                {detail.qualificationCurrent === false ? 'Qualification stale or revoked'
                  : current.preparedEnvelope.assurance?.demonstrated === 2 ? 'Normal submission qualified offline'
                  : current.preparedEnvelope.assurance?.demonstrated === 1 ? 'Preparation verified'
                  : current.preparedEnvelope.assurance?.demonstrated === 3 ? 'Attempt-correlated recovery qualified'
                  : current.preparedEnvelope.supportTier === 'verified-submission-eligible'
                  ? current.preparedEnvelope.approvalAvailable === false ? 'Workflow qualified offline' : 'Workflow eligible for verified submission'
                  : current.preparedEnvelope.supportTier === 'preparation-only'
                    ? 'Workflow preparation-only'
                    : 'FormPilot-side draft only'}
              </span>
              {current.preparedEnvelope.approvalAvailable === false && <span className="badge tone-neutral">Submission disabled</span>}
              {current.preparedEnvelope.executionEnvironment === 'trusted-attended-https' &&
                <span className="badge tone-info">Attended HTTPS fixture</span>}
              {current.preparedEnvelope.duplicateAbsentBeforeSave === false && (
                <span className="badge tone-warning">Independent verification incomplete</span>
              )}
              {current.status === 'verified-record' && detail.byoaSubmission?.evidence.outcome &&
                <span className="badge tone-success">{detail.byoaSubmission.evidence.outcome === 'verified-normal'
                  ? 'Verified normal completion' : 'Attempt-correlated completion'}</span>}
            </div>
            <span className="muted-sm mono">
              {current.preparedEnvelope.hash.slice(0, 12)}
              <CopyHashButton value={current.preparedEnvelope.hash} />
            </span>
          </div>
          <div className="surface-body view-stack">
            <dl className="kv-grid">
              <div className="kv-cell">
                <dt>Application profile</dt>
                <dd className="mono">{current.preparedEnvelope.profileId} (rev {current.preparedEnvelope.profileRevision})</dd>
              </div>
              <div className="kv-cell">
                <dt>Business key</dt>
                <dd className="mono">{current.preparedEnvelope.businessKey}</dd>
              </div>
              {current.preparedEnvelope.heldRequestSummary && (
                <div className="kv-cell">
                  <dt>Held request boundary</dt>
                  <dd className="mono">
                    {current.preparedEnvelope.heldRequestSummary.method} {current.preparedEnvelope.heldRequestSummary.path} ({current.preparedEnvelope.heldRequestSummary.payloadFormat})
                  </dd>
                </div>
              )}
              <div className="kv-cell">
                <dt>Duplicate absence check</dt>
                <dd>{current.preparedEnvelope.duplicateAbsentBeforeSave ? 'Verified absent (0 matches)' : 'Independent verification incomplete'}</dd>
              </div>
              {Object.entries(current.preparedEnvelope.canonicalPayload).map(([k, v]) => (
                <div className="kv-cell" key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
              {current.status === 'verified-record' && detail.byoaSubmission?.evidence.outcome === 'verified-normal' && <>
                <div className="kv-cell"><dt>Target acknowledgement</dt><dd>Record {detail.byoaSubmission.evidence.acknowledgement?.recordId}</dd></div>
                <div className="kv-cell"><dt>Independent stored record</dt><dd>Record {current.recordId} · 1 exact match</dd></div>
              </>}
            </dl>
            {current.status === 'awaiting-approval' && current.preparedEnvelope.supportTier === 'verified-submission-eligible' && (
              <div className="approval-controls">
                <label className="checkbox-row">
                  <input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />
                  <span>I have verified every prepared BYOA field and held request boundary for this single record.</span>
                </label>
                <div className="btn-row">
                  <button type="button" className="btn btn-primary" disabled={!confirm || working || busy || detail.qualificationCurrent === false} onClick={onApprove}>
                    Approve & submit
                  </button>
                  <button type="button" className="btn btn-secondary" disabled={working || busy} onClick={onReject}>
                    Return for review
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Priority 1: Submission unknown reconciliation */}
      {current.status === 'submission-unknown' && (
        <section className="surface">
          <div className="surface-header">
            <div className="surface-title-group">
              <h2>Reconcile posting attempt</h2>
              <span className="badge tone-danger">Submission outcome uncertain</span>
              {detail.byoaSubmission?.evidence.humanReview && <span className="badge tone-info">Human reconciliation recorded</span>}
            </div>
          </div>
          <div className="surface-body view-stack">
            {detail.byoaSubmission && <ByoaReconciliation key={detail.byoaSubmission.reservation.attempt}
              submission={detail.byoaSubmission} disabled={working || busy} onRecord={onReconciliationDisposition} />}
            <div className="btn-row">
              <button type="button" className="btn btn-primary" disabled={working || busy} onClick={onReconcile}>
                Look up the existing attempt
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Authored configurable document extraction review */}
      {current.authored && current.documentExtraction && ['extracting', 'extraction-review', 'ready', 'needs-review'].includes(current.status) && (
        <section className="surface">
          <div className="surface-header">
            <h2>Document extraction review</h2>
            <span className="muted-sm">{current.workflowRef?.targetName ?? 'Local Simulated ERP · DOM'}</span>
          </div>
          <div className="surface-body">
            <DocumentExtractionReview
              run={current}
              extraction={current.documentExtraction}
              fieldsMeta={current.authored.workflow.fields}
              runUrl={url}
              busy={busy || working}
              startLabel={current.authored.workflow.target === 'byoa' ? 'Prepare in the registered application' : 'Prepare in Simulated ERP'}
              onConfirmInputs={onReviewDocument}
              onStartExecution={onStartDocument}
            />
          </div>
        </section>
      )}

      {current.authored && current.documentExtraction && current.status === 'awaiting-approval' && (
        <details className="surface disclosure-card">
          <summary className="disclosure-summary">
            <span className="disclosure-title">
              <Icon name="chevronRight" size={14} className="disclosure-chevron" />
              <span>Edit confirmed document inputs</span>
            </span>
            <span className="muted-sm">Modifying inputs invalidates the current ERP draft and approval</span>
          </summary>
          <div className="surface-body">
            <DocumentExtractionReview
              run={current}
              extraction={current.documentExtraction}
              fieldsMeta={current.authored.workflow.fields}
              runUrl={url}
              busy={busy || working}
              startLabel={current.authored.workflow.target === 'byoa' ? 'Prepare in the registered application' : 'Prepare in Simulated ERP'}
              onConfirmInputs={onReviewDocument}
              onStartExecution={onStartDocument}
              compact
            />
          </div>
        </details>
      )}

      {/* Extraction review + Automation launch (open directly when editing/ready/needs-review) */}
      {editable && current.status !== 'awaiting-approval' && (
        <div className={current.status === 'ready' ? 'two-col-work' : 'focused-form-card'}>
          <section className="surface">
            <div className="surface-header">
              <h2>Extracted invoice fields</h2>
              <span className="muted-sm">{current.pages} {current.pages === 1 ? 'page' : 'pages'}</span>
            </div>
            <div className="surface-body">{reviewForm}</div>
          </section>

          {current.status === 'ready' && (
            <section className="surface">
              <div className="surface-header">
                <div className="surface-title-group">
                  <h2>Browser automation</h2>
                  <span className={`badge ${demoMode ? 'tone-accent' : 'tone-neutral'}`}>
                    {demoMode ? 'Demo mode' : 'Simulated ERP'}
                  </span>
                </div>
              </div>
              <div className="surface-body">
                <form className="stack-form" onSubmit={handleStartSubmit}>
                  <div className="target-notice" role="note">
                    <div className="target-notice-row">
                      <span className="target-notice-label">Target system</span>
                      <span className="target-notice-value">{current.target ? 'Local Accounts Payable Desktop' : 'Local Simulated ERP'}</span>
                    </div>
                    <p className="target-notice-meta">
                      {current.target ? 'Canvas controls with screenshot-based automation.' : demoMode
                        ? 'Local test portal (not a live company ERP). Select any test layout and automation mode below.'
                        : 'Runs Standard invoice entry with AI-assisted recovery on the local simulated ERP (not a live company ERP).'}
                    </p>
                  </div>

                  {demoMode && (
                    <>
                      <div className="field">
                        <label htmlFor="layout">ERP test layout</label>
                        {current.target ? <select id="layout" value={visualPreset} onChange={e => setVisualPreset(e.target.value as VisualPreset)}>
                          {Object.entries(visualLayouts).map(([value, title]) => <option value={value} key={value}>{title}</option>)}
                        </select> : <select id="layout" value={layout} onChange={e => setLayout(e.target.value as Layout)}>
                          {Object.entries(layoutOptions).map(([key, name]) => (
                            <option value={key} key={key}>{name}</option>
                          ))}
                        </select>}
                      </div>
                      <div className="field">
                        <label htmlFor="mode">Automation mode</label>
                        <select id="mode" value={mode} onChange={e => setMode(e.target.value as 'hybrid' | 'baseline')}>
                          <option value="hybrid">AI-assisted</option>
                          <option value="baseline">Conventional only</option>
                        </select>
                      </div>
                    </>
                  )}

                  {!current.target && <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={demoMode ? (cache && mode === 'hybrid') : cache}
                      disabled={demoMode && mode === 'baseline'}
                      onChange={e => setCache(e.target.checked)}
                    />
                    <span>Reuse verified mappings</span>
                  </label>}
                  {unsaved && <p className="field-error">Save reviewed invoice changes before starting automation.</p>}
                  <button type="submit" className="btn btn-primary" disabled={working || busy || unsaved}>
                    Start browser automation
                  </button>
                </form>
              </div>
            </section>
          )}
        </div>
      )}

      {/* Progressive disclosure for editing fields during awaiting-approval */}
      {editable && current.status === 'awaiting-approval' && (
        <details className="surface disclosure-card">
          <summary className="disclosure-summary">
            <span className="disclosure-title">
              <Icon name="chevronRight" size={14} className="disclosure-chevron" />
              <span>Edit reviewed invoice fields</span>
            </span>
            <span className="muted-sm">Modifying fields requires re-verifying the ERP draft</span>
          </summary>
          <div className="surface-body">{reviewForm}</div>
        </details>
      )}

      {current.target && <VisualEvidence runUrl={url} events={events} />}

      {/* Automation resolution breakdown: clearly separates Conventional vs Live AI recovery vs Mapping reuse */}
      {methodRows.length > 0 && (
        <section className="surface">
          <div className="surface-header">
            <div className="surface-title-group">
              <h2>Resolution breakdown</h2>
              {quarantinedMapping.length > 0 && (
                <span className="badge tone-warning">{quarantinedMapping.length} stale quarantined</span>
              )}
            </div>
            <span className="muted-sm tabular">
              {current.layout ? layoutOptions[current.layout] : ''}
              {current.mode ? ` · ${current.mode === 'hybrid' ? 'AI-assisted' : 'Conventional only'}` : ''}
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Method</th>
                  <th>Observed evidence</th>
                </tr>
              </thead>
              <tbody>
                {methodRows.map(row => (
                  <tr key={row.id}>
                    <td className="cell-strong">{row.target}</td>
                    <td>
                      <span className={`badge tone-${row.tone}`}>{row.method}</span>
                    </td>
                    <td className="cell-muted">
                      <span>{row.detail}</span>
                      {row.controlId && <code className="mono-chip">{row.controlId}</code>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Execution timeline with progressive disclosure */}
      <section className="surface">
        <div className="surface-header">
          <div className="surface-title-group">
            <h2>Execution timeline</h2>
            <span className="muted-sm tabular">
              {detail.usage.extraction} extraction · {detail.usage.recovery} recovery {detail.usage.recovery === 1 ? 'request' : 'requests'}
            </span>
          </div>
          <button type="button" className="text-btn" onClick={() => setShowAllEvents(!showAllEvents)}>
            {showAllEvents ? 'Key events only' : `All events (${events.length})`}
          </button>
        </div>
        <ol className="timeline">
          {[...visibleEvents].reverse().map((ev, index) => {
            const info = eventLabels[ev.kind] ?? { title: ev.kind.replaceAll('-', ' '), tone: 'neutral' as const };
            const d = (ev.detail && typeof ev.detail === 'object' ? ev.detail : undefined) as Record<string, unknown> | undefined;
            const summaryParts = [
              d?.field ? fieldLabels[String(d.field) as keyof Editor] ?? String(d.field) : undefined,
              d?.step ? String(d.step) : undefined,
              d?.source ? String(d.source) : undefined,
              d?.version !== undefined ? `v${String(d.version)}` : undefined,
              d?.reason ? String(d.reason) : undefined,
            ].filter(Boolean);

            return (
              <li key={`${ev.at}-${ev.kind}-${index}`} className="timeline-row">
                <time className="timeline-time tabular">{formatTime(ev.at)}</time>
                <div className="timeline-content">
                  <div className="timeline-head">
                    <span className={`timeline-title tone-text-${info.tone === 'neutral' ? 'default' : info.tone}`}>
                      {info.title}
                    </span>
                    {summaryParts.length > 0 && (
                      <span className="timeline-meta">{summaryParts.join(' · ')}</span>
                    )}
                  </div>
                  {showAllEvents && ev.detail != null && (
                    <details className="evidence-disclosure">
                      <summary>Event evidence</summary>
                      <pre className="evidence-pre">{JSON.stringify(ev.detail, null, 2)}</pre>
                    </details>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

const dispositionText: Record<HumanReconciliation['disposition'], string> = {
  'matching-record-observed': 'Matching record observed',
  'no-match-observed': 'No match observed',
  escalated: 'Escalated for follow-up',
};

function ByoaReconciliation({ submission, disabled, onRecord }: {
  submission: NonNullable<Detail['byoaSubmission']>;
  disabled: boolean;
  onRecord: Props['onReconciliationDisposition'];
}) {
  const { reservation, evidence } = submission;
  const [disposition, setDisposition] = useState<HumanReconciliation['disposition']>('escalated');
  const [explanation, setExplanation] = useState('');
  return <>
    <dl className="kv-grid">
      <div className="kv-cell"><dt>Attempt ID</dt><dd className="mono">{reservation.attempt}</dd></div>
      <div className="kv-cell"><dt>Approved operation</dt><dd>{evidence.approvedOperation.method} {evidence.approvedOperation.path}</dd></div>
      <div className="kv-cell"><dt>Target acknowledgement</dt><dd>{evidence.acknowledgement
        ? `HTTP ${evidence.acknowledgement.status}${evidence.acknowledgement.recordId ? ` · Record ${evidence.acknowledgement.recordId}` : ''}`
        : 'Unavailable'}</dd></div>
      <div className="kv-cell"><dt>Independent lookup</dt><dd>{evidence.lookup?.complete
        ? `${evidence.lookup.count} exact matches${evidence.lookup.matchedIds.length ? ` · ${evidence.lookup.matchedIds.join(', ')}` : ''}`
        : evidence.lookup?.reason ?? 'Unavailable'}</dd></div>
    </dl>
    {evidence.discrepancy && <p className="muted-sm">{evidence.discrepancy}</p>}
    {evidence.acknowledgement?.discrepancy && evidence.acknowledgement.discrepancy !== evidence.discrepancy &&
      <p className="muted-sm">{evidence.acknowledgement.discrepancy}</p>}
    {evidence.readback && <details>
      <summary>Stored record {evidence.readback.recordId}</summary>
      <dl className="kv-grid">{Object.entries(evidence.readback.observedFields).map(([field, value]) =>
        <div className="kv-cell" key={field}><dt>{field}</dt><dd>{value}</dd></div>)}</dl>
    </details>}
    {evidence.humanReview ? <div>
      <strong>{dispositionText[evidence.humanReview.disposition]}</strong>
      <p>{evidence.humanReview.explanation}</p>
    </div> : <form className="view-stack" onSubmit={event => {
      event.preventDefault();
      onRecord({ attempt: reservation.attempt, disposition, explanation: explanation.trim() });
    }}>
      <label className="field">Reviewed disposition<select value={disposition}
        onChange={event => setDisposition(event.target.value as HumanReconciliation['disposition'])}>
        {Object.entries(dispositionText).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label className="field">Explanation<textarea value={explanation} onChange={event => setExplanation(event.target.value)}
        maxLength={1000} required /></label>
      <div><button type="submit" className="btn btn-secondary" disabled={disabled || !explanation.trim()}>Record reconciliation</button></div>
    </form>}
  </>;
}

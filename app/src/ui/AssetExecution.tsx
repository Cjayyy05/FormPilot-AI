import type { FormEvent } from 'react';
import { assetCatalog, assetWorkflow, leadWorkflow } from '../workflows.ts';
import type { AssetInput } from '../workflows.ts';
import { DocumentExtractionReview } from './DocumentExtractionReview.tsx';
import { SemanticReviewPanel } from './SemanticReviewPanel.tsx';
import { assetStatusMeta, formatTime } from './model.ts';
import type { Detail } from './model.ts';

export const blankAsset: AssetInput = {
  assetTag: '', serial: '', assetName: '',
  company: assetCatalog.company.name, model: assetCatalog.model.name, status: assetCatalog.status.name,
};

export function AssetFields({ values, change, submit, disabled, label }: {
  values: AssetInput; change: (data: AssetInput) => void; submit: () => void; disabled: boolean; label: string;
}) {
  function onSubmit(event: FormEvent) { event.preventDefault(); submit(); }
  return (
    <form className="field-grid" onSubmit={onSubmit}>
      {assetWorkflow.fields.map(field => (
        <div className="field" key={field.key}>
          <label htmlFor={`asset-${field.key}`}>{field.label}</label>
          {'options' in field
            ? <select id={`asset-${field.key}`} required value={values[field.key]} disabled={disabled}
                onChange={event => change({ ...values, [field.key]: event.target.value })}>
                {field.options.map(option => <option key={option}>{option}</option>)}
              </select>
            : <input id={`asset-${field.key}`} required value={values[field.key]} maxLength={100}
                autoComplete="off" disabled={disabled} onChange={event => change({ ...values, [field.key]: event.target.value })} />}
        </div>
      ))}
      <div className="asset-form-actions"><button className="btn btn-primary" type="submit" disabled={disabled}>{label}</button></div>
    </form>
  );
}

function describeEvent(event: Detail['events'][number]) {
  const info = (event.detail ?? {}) as {field?:string; label?:string; source?:string; status?:string; durationMs?:number};
  switch(event.kind) {
    case 'conventional-failure': return 'Standard controls could not identify ' + info.field + '.';
    case 'workflow-recovery-request': return (info.source === 'injected' ? 'Test adviser' : 'Gemini recovery') + ' requested for ' + info.field + '.';
    case 'workflow-recovery-response': return 'Recovery proposal returned (' + (info.status ?? 'unknown') + (info.durationMs !== undefined ? `, ${info.durationMs} ms` : '') + ') for ' + info.field + '.';
    case 'workflow-replacement-proposed': return 'Proposed “' + info.label + '” for ' + info.field + '.';
    case 'workflow-replacement-filled': return 'Filled proposed replacement control for ' + info.field + '.';
    case 'workflow-recovery-rejected': return 'Rejected unsafe or unresolved recovery proposal for ' + info.field + '.';
    case 'mapping-saved': return 'Verified and saved the mapping for ' + info.field + '.';
    case 'mapping-reused': return 'Reused the verified mapping for ' + info.field + '.';
    case 'mapping-quarantined': return 'Quarantined a stale mapping for ' + info.field + '.';
    case 'asset-form-verified': return 'Independently verified prepared Snipe-IT asset form (absent before Save).';
    case 'lead-form-verified': return 'Independently verified prepared EspoCRM lead request (not submitted, absent before Save).';
    case 'workflow-escalated': return 'Stopped safely for human review.';
    default: return event.kind.replaceAll('-', ' ');
  }
}
export function AssetExecution({ detail, values, change, onSave, onReviewDocument, onStart, onApprove, onReject, onReconcile, onSemanticConfirm, onSemanticReject, onBack, busy, confirm, setConfirm }: {
  detail: Detail; values: AssetInput; change: (value: AssetInput) => void;
  onSave: () => void;
  onReviewDocument: (payload: { inputs: Record<string, string>; documentHash: string; workflowVersion: number; definitionHash: string }) => void;
  onStart: () => void; onApprove: () => void; onReject: () => void; onReconcile: () => void;
  onSemanticConfirm?: (reviewId: string, reason?: string) => void;
  onSemanticReject?: (reviewId: string) => void;
  onBack: () => void;
  busy: boolean; confirm: boolean; setConfirm: (value: boolean) => void;
}) {
  const { run, events } = detail;
  const crm = run.workflowRef?.target === 'espocrm';
  const target = crm ? leadWorkflow : assetWorkflow;
  const noun = crm ? 'lead' : 'asset';
  const current: Record<string,string> = crm ? run.leadDraft?.payload ?? run.leadInput ?? {} : run.assetDraft?.payload ?? run.assetInput ?? values;
  const status = assetStatusMeta[run.status];
  const awaiting = run.status === 'awaiting-approval';
  const hasDoc = Boolean(run.documentExtraction);
  const unsaved = !run.authored && !hasDoc && assetWorkflow.fields.some(field => values[field.key] !== run.assetInput?.[field.key]);
  const editable = !run.authored && (run.status === 'ready' || run.status === 'needs-review' || awaiting);
  const showDocReviewPrimary = hasDoc && ['extracting', 'extraction-review', 'ready', 'needs-review'].includes(run.status);
  const runUrl = `/api/runs/${run.id}`;
  const verification = run.status === 'verified-record' ? 'Stored record verified by ID and business identity'
    : run.status === 'submission-unknown' ? 'Stored record unresolved'
    : run.status === 'prepared' ? 'Prepared form verified. No Save was authorized.'
    : (run.assetDraft || run.leadDraft) ? 'Prepared form verified. Stored record pending.' : 'Verification pending';
  const approval = run.approval ? 'Individually approved'
    : awaiting ? 'Awaiting individual approval' : 'Approval pending';
  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <button type="button" className="text-btn" onClick={onBack}>All executions</button>
          <h1 className="page-title">{run.filename}</h1>
          <p className="muted-sm">{run.workflowRef?.name ?? assetWorkflow.name} · v{run.workflowRef?.version ?? assetWorkflow.version} · {run.workflowRef?.inputSource ?? 'Manual input'}</p>
        </div>
        <span className={`badge tone-${status.tone}`}>{crm && run.status === 'submitting' ? 'Saving to EspoCRM' : status.label}</span>
      </div>
      {detail.semanticReviews && detail.semanticReviews.length > 0 && onSemanticConfirm && onSemanticReject && (
        <SemanticReviewPanel
          reviews={detail.semanticReviews}
          busy={busy}
          onConfirm={onSemanticConfirm}
          onReject={onSemanticReject}
        />
      )}
      {showDocReviewPrimary && run.documentExtraction && (
        <section className="surface">
          <div className="surface-header">
            <h2>Document extraction review</h2>
            <span className="muted-sm">{target.targetName}</span>
          </div>
          <div className="surface-body">
            <DocumentExtractionReview
              run={run}
              extraction={run.documentExtraction}
              fieldsMeta={run.authored?.workflow.fields ?? assetWorkflow.fields}
              runUrl={runUrl}
              busy={busy}
              startLabel={crm ? 'Prepare in EspoCRM' : 'Prepare in Snipe-IT'}
              onConfirmInputs={onReviewDocument}
              onStartExecution={onStart}
            />
          </div>
        </section>
      )}
      {(!hasDoc || !['extracting', 'extraction-review'].includes(run.status)) && (
        <section className="surface">
          <div className="surface-header">
            <h2>{awaiting ? 'Review exact ' + noun : run.recordId ? 'Verified ' + noun : crm ? 'Lead details' : 'Asset details'}</h2>
            <span className="muted-sm">{target.targetName}</span>
          </div>
          <div className="surface-body view-stack">
            <dl className="kv-grid">
              {target.fields.map(field => (
                <div className="kv-cell" key={field.key}><dt>{field.label}</dt><dd>{current[field.key]}</dd></div>
              ))}
              <div className="kv-cell"><dt>Assignment</dt><dd>{crm ? 'FormPilot lead operator' : 'Unassigned'}</dd></div>
              <div className="kv-cell"><dt>Approval</dt><dd>{approval}</dd></div>
              {run.recordId && <div className="kv-cell"><dt>{crm ? 'EspoCRM' : 'Snipe-IT'} record</dt><dd>
                <a href={`${detail.erpOrigin}${crm ? '/#Lead/view/' : '/hardware/'}${encodeURIComponent(run.recordId)}`} target="_blank" rel="noreferrer">#{run.recordId}</a>
              </dd></div>}
            </dl>
            <p className="muted-sm" role="status">{verification}</p>
            {run.failure && <p className="callout tone-warning" role="status">{run.failure}</p>}
            {!run.authored && (run.status === 'ready' || run.status === 'needs-review') &&
              <div><button type="button" className="btn btn-primary" onClick={onStart} disabled={busy || run.status !== 'ready'}>Prepare in Snipe-IT</button></div>}
            {awaiting && <div className="asset-approval">
              <label className="checkbox-row"><input type="checkbox" checked={confirm && !unsaved} onChange={event => setConfirm(event.target.checked)} disabled={busy || unsaved} />
                <span>{crm ? 'I approve creating this exact lead in EspoCRM.' : 'I approve saving this exact unassigned asset to Snipe-IT.'}</span>
              </label>
              {unsaved && <p className="field-error">Save the edited values and prepare a new form before approving.</p>}
              <div className="asset-form-actions">
                <button type="button" className="btn btn-primary" onClick={onApprove} disabled={busy || !confirm || unsaved}>Approve and save {noun}</button>
                <button type="button" className="btn btn-secondary" onClick={onReject} disabled={busy}>Return for review</button>
              </div>
            </div>}
            {run.status === 'submission-unknown' && <div><button type="button" className="btn btn-secondary" onClick={onReconcile} disabled={busy}>Check stored record</button></div>}
            {editable && <details>
              <summary>Edit reviewed values</summary>
              <AssetFields values={values} change={change} submit={onSave} disabled={busy} label="Save review" />
            </details>}
            {hasDoc && awaiting && run.documentExtraction && <details>
              <summary>Edit confirmed document inputs (invalidates prepared form)</summary>
              <DocumentExtractionReview
                run={run}
                extraction={run.documentExtraction}
                fieldsMeta={run.authored?.workflow.fields ?? assetWorkflow.fields}
                runUrl={runUrl}
                busy={busy}
                startLabel={crm ? 'Prepare in EspoCRM' : 'Prepare in Snipe-IT'}
                onConfirmInputs={onReviewDocument}
                onStartExecution={onStart}
                compact
              />
            </details>}
          </div>
        </section>
      )}
      <section className="surface">
        <div className="surface-header">
          <h2>Execution evidence</h2>
          <span className="muted-sm tabular">{detail.usage.extraction} extraction {detail.usage.extraction === 1 ? 'request' : 'requests'} · {detail.usage.recovery} recovery {detail.usage.recovery === 1 ? 'request' : 'requests'}</span>
        </div>
        <div className="surface-body">
          <ul className="asset-evidence">
            {events.filter(event => event.kind !== 'asset-browser-action').map((event, index) => (
              <li key={index}><time className="mono muted-sm">{formatTime(event.at)}</time> {describeEvent(event)}</li>
            ))}
          </ul>
          <details><summary>Structured evidence</summary><pre>{JSON.stringify(events, null, 2)}</pre></details>
        </div>
      </section>
    </div>
  );
}

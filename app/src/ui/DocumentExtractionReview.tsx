import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { DocumentExtractionState, EvidenceVerification, ExtractedFieldState, FieldExtractionStatus } from '../extraction.ts';
import type { Run } from '../store.ts';
import type { InputField } from '../workflows.ts';
import { Icon } from './icons.tsx';
import type { Tone } from './model.ts';

const fieldStatusMeta: Record<FieldExtractionStatus, { label: string; tone: Tone }> = {
  extracted: { label: 'AI extracted', tone: 'ai' },
  'user-corrected': { label: 'User corrected', tone: 'accent' },
  'manually-supplied': { label: 'Manually supplied', tone: 'info' },
  'default-applied': { label: 'Default', tone: 'neutral' },
  'manual-required': { label: 'Manual input', tone: 'warning' },
  missing: { label: 'Missing', tone: 'warning' },
  ambiguous: { label: 'Ambiguous', tone: 'warning' },
  conflicting: { label: 'Conflicting', tone: 'danger' },
  'invalid-format': { label: 'Invalid format', tone: 'danger' },
};

const evidenceMeta: Record<EvidenceVerification, { label: string; tone: Tone }> = {
  'text-confirmed': { label: 'Text confirmed', tone: 'success' },
  'text-unconfirmed': { label: 'Unconfirmed in PDF text', tone: 'warning' },
  'model-reported-scanned': { label: 'Model-reported (scanned PDF)', tone: 'neutral' },
  none: { label: '', tone: 'neutral' },
};

type ReviewPayload = {
  inputs: Record<string, string>;
  documentHash: string;
  workflowVersion: number;
  definitionHash: string;
};

type Props = {
  run: Run;
  extraction: DocumentExtractionState;
  fieldsMeta: readonly InputField[];
  runUrl: string;
  busy: boolean;
  startLabel: string;
  onConfirmInputs: (payload: ReviewPayload) => void;
  onStartExecution: () => void;
  compact?: boolean;
};

function initialValues(extraction: DocumentExtractionState): Record<string, string> {
  return Object.fromEntries(extraction.fields.map(field => [field.key, field.currentValue]));
}

export function DocumentExtractionReview({
  run,
  extraction,
  fieldsMeta,
  runUrl,
  busy,
  startLabel,
  onConfirmInputs,
  onStartExecution,
  compact = false,
}: Props) {
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(extraction));
  const [showPreview, setShowPreview] = useState(false);

  const serverSnapshot = JSON.stringify(initialValues(extraction));
  useEffect(() => {
    setValues(JSON.parse(serverSnapshot) as Record<string, string>);
  }, [run.id, serverSnapshot]);

  const fieldDefs = new Map(fieldsMeta.map(field => [field.key, field]));
  const unsaved = extraction.fields.some(field => (values[field.key] ?? '') !== field.currentValue);
  const unresolvedCount = extraction.fields.filter(field => Boolean(field.validationError) || (field.required && !(values[field.key] ?? '').trim())).length;
  const canStart = run.status === 'ready' && extraction.status === 'ready' && !unsaved;
  const editable = ['extraction-review', 'ready', 'needs-review', 'awaiting-approval'].includes(run.status);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    onConfirmInputs({
      inputs: values,
      documentHash: extraction.documentHash,
      workflowVersion: extraction.workflowVersion,
      definitionHash: extraction.definitionHash,
    });
  }

  function renderInput(item: ExtractedFieldState) {
    const def = fieldDefs.get(item.key);
    const controlId = `doc-field-${item.key}`;
    const value = values[item.key] ?? '';
    const onChange = (next: string) => setValues(prev => ({ ...prev, [item.key]: next }));

    if (item.type === 'choice' && def?.options?.length) {
      return (
        <select
          id={controlId}
          aria-label={item.label}
          value={value}
          disabled={!editable || busy}
          onChange={e => onChange(e.target.value)}
        >
          <option value="">Select a qualified value</option>
          {def.options.map(option => <option key={option} value={option}>{option}</option>)}
        </select>
      );
    }
    if (item.type === 'boolean') {
      return (
        <select
          id={controlId}
          aria-label={item.label}
          value={value}
          disabled={!editable || busy}
          onChange={e => onChange(e.target.value)}
        >
          <option value="">Select yes or no</option>
          <option value="true">True / Yes</option>
          <option value="false">False / No</option>
        </select>
      );
    }
    return (
      <input
        id={controlId}
        aria-label={item.label}
        type={item.type === 'date' ? 'date' : 'text'}
        inputMode={item.type === 'decimal' || item.type === 'number' ? 'decimal' : undefined}
        maxLength={def?.maxLength ?? 160}
        autoComplete="off"
        value={value}
        disabled={!editable || busy}
        onChange={e => onChange(e.target.value)}
      />
    );
  }

  return (
    <div className="view-stack doc-ext-wrap">
      {!compact && (
        <div className="doc-ext-meta-bar">
          <div className="doc-ext-badges">
            <span className="badge tone-neutral">{extraction.pages} {extraction.pages === 1 ? 'page' : 'pages'}</span>
            <span className={`badge ${extraction.hasSelectableText ? 'tone-info' : 'tone-warning'}`}>
              {extraction.hasSelectableText ? 'Selectable PDF' : 'Scanned / image PDF'}
            </span>
            {extraction.model && <span className="badge tone-ai">{extraction.model}</span>}
            {extraction.confirmedAt && !unsaved && <span className="badge tone-success">Inputs confirmed</span>}
          </div>
          <div className="workflow-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowPreview(prev => !prev)}>
              <Icon name="file" size={14} />
              <span>{showPreview ? 'Hide PDF preview' : 'Preview PDF'}</span>
            </button>
            <a className="btn btn-secondary btn-sm" href={`${runUrl}/document`} target="_blank" rel="noreferrer">
              <span>Open PDF</span>
              <Icon name="external" size={13} />
            </a>
          </div>
        </div>
      )}

      {showPreview && !compact && (
        <div className="doc-ext-preview">
          <iframe title={`PDF preview for ${extraction.filename}`} src={`${runUrl}/document`} />
        </div>
      )}

      {run.status === 'extracting' && (
        <div className="callout tone-info" role="status">
          <Icon name="info" size={15} className="callout-icon" />
          <div className="callout-body">
            <strong>Extracting configured fields</strong> — Reading uploaded PDF with the workflow’s extraction schema.
          </div>
        </div>
      )}

      {extraction.error && (
        <div className="callout tone-warning" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">
            <strong>Extraction review notice</strong>
            <p className="callout-detail">{extraction.error}</p>
          </div>
        </div>
      )}

      {extraction.documentSummary && (
        <p className="muted-sm doc-ext-summary"><strong>Document summary:</strong> {extraction.documentSummary}</p>
      )}

      {run.status !== 'extracting' && (
        <form className="view-stack" onSubmit={handleSubmit}>
          <div className="doc-ext-field-list">
            {extraction.fields.map(item => {
              const badge = fieldStatusMeta[item.status];
              const badgeTone: Tone = item.status === 'missing' && !item.required ? 'neutral' : badge.tone;
              const evBadge = evidenceMeta[item.evidenceVerification];
              const valueDiffersFromAi = item.proposedValue !== null && item.proposedValue !== (values[item.key] ?? '');

              return (
                <div className={`doc-ext-field-card ${item.validationError ? 'has-issue' : ''}`} key={item.key}>
                  <div className="doc-ext-field-head">
                    <div className="doc-ext-field-title">
                      <label htmlFor={`doc-field-${item.key}`}>{item.label}</label>
                      <span className="muted-sm mono">{item.type}{item.required ? ' · required' : ' · optional'}</span>
                    </div>
                    <div className="doc-ext-badges">
                      <span className={`badge tone-${badgeTone}`}>{badge.label}</span>
                      <span className="badge tone-neutral">{item.source === 'document' ? 'Document' : 'Manual'}</span>
                    </div>
                  </div>

                  <div className="doc-ext-input-wrap">
                    {renderInput(item)}
                  </div>

                  {item.alternatives.length > 0 && editable && (
                    <div className="doc-ext-alternatives">
                      <span className="muted-sm">Detected candidates:</span>
                      {item.alternatives.map(alt => (
                        <button
                          key={alt}
                          type="button"
                          className="btn btn-secondary btn-sm doc-ext-alt-btn"
                          onClick={() => setValues(prev => ({ ...prev, [item.key]: alt }))}
                        >
                          {alt}
                        </button>
                      ))}
                    </div>
                  )}

                  {(item.evidence || item.page !== null || valueDiffersFromAi || item.reason) && (
                    <div className="doc-ext-evidence">
                      {valueDiffersFromAi && (
                        <div className="doc-ext-ev-row">
                          <span className="muted-sm">AI proposed:</span>
                          <code className="mono-chip">{item.proposedValue}</code>
                        </div>
                      )}
                      {(item.evidence || item.page !== null) && (
                        <div className="doc-ext-ev-row">
                          {item.evidence && <span className="doc-ext-quote">“{item.evidence}”</span>}
                          {item.page !== null && <span className="muted-sm tabular">p. {item.page}</span>}
                          {evBadge.label && <span className={`badge tone-${evBadge.tone}`}>{evBadge.label}</span>}
                        </div>
                      )}
                      {item.reason && <p className="muted-sm">{item.reason}</p>}
                    </div>
                  )}

                  {item.validationError && (
                    <small className="field-error" role="alert">{item.validationError}</small>
                  )}
                </div>
              );
            })}
          </div>

          {extraction.fixedBindings.length > 0 && (
            <div className="doc-ext-fixed">
              <span className="muted-sm">Fixed workflow bindings (unchanged by document):</span>
              <div className="doc-ext-badges">
                {extraction.fixedBindings.map(fixed => (
                  <span className="badge tone-neutral" key={fixed.control}>
                    {fixed.label}: {fixed.value}
                  </span>
                ))}
              </div>
            </div>
          )}

          {editable && (
            <div className="doc-ext-actions">
              <button
                type="submit"
                className={run.status === 'extraction-review' || unsaved ? 'btn btn-primary' : 'btn btn-secondary'}
                disabled={busy}
              >
                Confirm workflow inputs
              </button>
              {!compact && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!canStart || busy}
                  onClick={onStartExecution}
                >
                  {startLabel}
                </button>
              )}
              {unsaved && <span className="muted-sm">Unsaved edits — confirm inputs without re-running AI.</span>}
              {!unsaved && unresolvedCount > 0 && (
                <span className="field-error">{unresolvedCount} required {unresolvedCount === 1 ? 'field needs' : 'fields need'} resolution before preparing.</span>
              )}
            </div>
          )}
        </form>
      )}
    </div>
  );
}

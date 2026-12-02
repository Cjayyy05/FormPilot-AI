import { useState } from 'react';
import type { SemanticReviewRecord } from '../contracts.ts';
import { Icon } from './icons.tsx';
import { formatTime } from './model.ts';

type Props = {
  reviews: SemanticReviewRecord[];
  busy: boolean;
  onConfirm: (reviewId: string, reason?: string) => void;
  onReject: (reviewId: string) => void;
};

const outcomeBadge: Record<SemanticReviewRecord['outcome'], { label: string; tone: 'danger' | 'warning' }> = {
  'explicit-incompatibility': { label: 'Unsafe change blocked', tone: 'danger' },
  'novel-potential-equivalence': { label: 'Semantic change detected · Human confirmation required', tone: 'warning' },
  'insufficient-or-conflicting': { label: 'Evidence insufficient or conflicting', tone: 'warning' },
};

const nextActionLabels: Record<SemanticReviewRecord['allowedNextAction'], string> = {
  'confirm-equivalence-and-resume': 'Confirm semantic equivalence and resume preparation (does not approve submission)',
  'update-workflow-contract': 'Update the workflow semantic contract in a new reviewed version',
  'manual-investigation': 'Inspect the target application manually before continuing',
  'reprepare-after-drift': 'Re-prepare from a clean form state after resolving target drift',
};

function renderEvidencePairs(obj?: Record<string, unknown>) {
  if (!obj) return <span className="muted-sm">No previous evidence recorded.</span>;
  const entries = Object.entries(obj).filter(([, value]) => {
    if (value === undefined || value === null || value === '') return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return true;
  });
  if (entries.length === 0) return <span className="muted-sm">No structured evidence.</span>;
  return (
    <dl className="kv-grid">
      {entries.map(([key, value]) => (
        <div className="kv-cell" key={key}>
          <dt>{key}</dt>
          <dd className="mono-wrap">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function SemanticReviewPanel({ reviews, busy, onConfirm, onReject }: Props) {
  const [confirmChecked, setConfirmChecked] = useState<Record<string, boolean>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});

  if (!reviews.length) return null;

  return (
    <section className="surface" aria-label="Semantic drift protection review">
      <div className="surface-header">
        <h2>Semantic Drift Protection</h2>
        <span className="badge tone-warning">{reviews.length} {reviews.length === 1 ? 'finding' : 'findings'}</span>
      </div>
      <div className="surface-body view-stack">
        {reviews.map(review => {
          const badge = outcomeBadge[review.outcome];
          const canConfirm =
            review.status === 'pending' &&
            review.outcome === 'novel-potential-equivalence' &&
            review.reusableEligible &&
            review.allowedNextAction === 'confirm-equivalence-and-resume';

          return (
            <div key={review.id} className="workflow-ext-card">
              <div className="workflow-ext-head">
                <div className="exec-title-row">
                  <strong>{review.intended.businessName}</strong>
                  <span className="muted-sm mono">{review.fieldKey} · {review.pageId} · {review.actionOp}</span>
                  <span className={`badge tone-${badge.tone}`}>{badge.label}</span>
                  {review.status !== 'pending' && (
                    <span className={`badge tone-${review.status === 'confirmed' ? 'success' : 'neutral'}`}>
                      {review.status}
                    </span>
                  )}
                </div>
                <span className="muted-sm mono">{formatTime(review.createdAt)}</span>
              </div>

              <div className={`callout tone-${badge.tone}`} role="status">
                <Icon name="alert" size={15} className="callout-icon" />
                <div className="callout-body">
                  <strong>{review.reasonCode.replaceAll('_', ' ')}:</strong> {review.explanation}
                </div>
              </div>

              <div className="view-stack">
                <div>
                  <p className="muted-sm"><strong>Intended business meaning:</strong> {review.intended.meaning} ({review.intended.expectedRole} / {review.intended.expectedControlType})</p>
                  <p className="muted-sm"><strong>Allowed next action:</strong> {nextActionLabels[review.allowedNextAction]}</p>
                  <p className="muted-sm">
                    <strong>Reuse eligibility:</strong>{' '}
                    {review.reusableEligible
                      ? 'Eligible for scoped reuse after explicit confirmation and independently verified preparation.'
                      : 'Not eligible for reuse (hard conflict or insufficient evidence).'}
                  </p>
                </div>

                {review.differences.length > 0 && (
                  <div>
                    <strong className="muted-sm">Detected differences</strong>
                    <ul className="asset-evidence">
                      {review.differences.map((diff, i) => <li key={i}>{diff}</li>)}
                    </ul>
                  </div>
                )}

                {review.adviserAssessment && (
                  <div className="callout tone-info">
                    <Icon name="info" size={15} className="callout-icon" />
                    <div className="callout-body">
                      <strong>Semantic adviser ({review.adviserAssessment.source}):</strong>{' '}
                      {review.adviserAssessment.outcome} ({review.adviserAssessment.reasonCode}) — {review.adviserAssessment.summary}
                      {review.adviserAssessment.evidenceIds.length > 0 && (
                        <span className="muted-sm mono"> · Evidence IDs: {review.adviserAssessment.evidenceIds.join(', ')}</span>
                      )}
                    </div>
                  </div>
                )}

                <details>
                  <summary>Compare previous vs current field-local evidence (digest {review.evidenceDigest.slice(0, 12)})</summary>
                  <div className="view-stack">
                    <div>
                      <strong className="muted-sm">Previous contract / baseline evidence</strong>
                      {renderEvidencePairs(review.previousEvidence)}
                    </div>
                    <div>
                      <strong className="muted-sm">Current observed evidence</strong>
                      {renderEvidencePairs(review.currentEvidence)}
                    </div>
                  </div>
                </details>

                {canConfirm && (
                  <div className="asset-approval">
                    <label className="field">
                      Confirmation note (optional)
                      <input
                        aria-label={`Semantic confirmation note ${review.fieldKey}`}
                        maxLength={200}
                        placeholder="e.g. Confirmed vendor terminology matches intended field meaning"
                        value={reasons[review.id] ?? ''}
                        onChange={e => setReasons(prev => ({ ...prev, [review.id]: e.target.value }))}
                      />
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={Boolean(confirmChecked[review.id])}
                        onChange={e => setConfirmChecked(prev => ({ ...prev, [review.id]: e.target.checked }))}
                        disabled={busy}
                      />
                      <span>
                        I confirm this observed control carries the intended meaning for <strong>{review.intended.businessName}</strong>.
                        This confirms field meaning only and does <strong>not</strong> approve business record submission.
                      </span>
                    </label>
                    <div className="workflow-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || !confirmChecked[review.id]}
                        onClick={() => onConfirm(review.id, reasons[review.id])}
                      >
                        Confirm equivalence & resume
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => onReject(review.id)}
                      >
                        Reject equivalence
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

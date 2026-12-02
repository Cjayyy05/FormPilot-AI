import type { ByoaSubmissionEvidence, ByoaSubmissionReservation } from '../byoa-registry.ts';
import type { SemanticAttestationRecord, SemanticReviewRecord, WorkflowProtectionStatus } from '../contracts.ts';
import type { Editor, Invoice } from '../invoice.ts';
import type { Event, Layout, MappingRecord, Run, RunInitiation, Status } from '../store.ts';
import type { VisualPreset } from '../visual/target.ts';
import type { WorkflowRef } from '../workflows.ts';

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'ai' | 'accent';

export type NavSection = 'overview' | 'new' | 'applications' | 'batches' | 'automations' | 'approvals' | 'executions' | 'investigations' | 'mappings' | 'workflows';

export type Summary = {
  id: string;
  filename: string;
  status: Status;
  createdAt: string;
  updatedAt: string;
  recordId?: string;
  recoveryCount: number;
  layout?: Layout;
  mode?: 'baseline' | 'hybrid';
  cache?: boolean;
  target?: 'visual';
  workflowRef?: WorkflowRef;
  assetName?: string;
  leadAccount?: string;
  initiation?: RunInitiation;
  hasDocumentExtraction?: boolean;
  approved?: boolean;
  draftVerified?: boolean;
  failure?: string;
  supplier?: string;
  invoiceNumber?: string;
  currency?: string;
  totalMinor?: number;
  liveRecoveryCount?: number;
  injectedRecoveryCount?: number;
  recoveryValidatedCount?: number;
  reusedCount?: number;
  savedMappingCount?: number;
  quarantinedCount?: number;
  modalDismissedCount?: number;
  protectionStatus?: WorkflowProtectionStatus;
  semanticOutcome?: string;
  semanticReviewId?: string;
  semanticBlockedCount?: number;
  semanticReviewCount?: number;
  semanticReusedCount?: number;
};

export type QueueSummary = {
  total: number;
  active: number;
  queued: number;
  needsInputReview: number;
  awaitingApproval: number;
  verifiedCompleted: number;
  paused: number;
  failed: number;
  cancelled: number;
  submissionUncertain: number;
  activeTargets: string[];
};

export type RunsResponse = {
  runs: Summary[];
  busy: boolean;
  erpOrigin: string;
  mode: string;
  verifiedMappings?: number;
  visualAvailable?: boolean;
  snipeConfigured?: boolean; espoConfigured?: boolean;
  queueSummary?: QueueSummary;
  unreadNotifications?: number;
  pendingApprovals?: number;
};

export type Detail = {
  run: Run;
  events: Event[];
  erpOrigin: string;
  usage: { extraction: number; recovery: number; semantic?: number; estimatedNanodollars: number };
  mode: string;
  protectionStatus?: WorkflowProtectionStatus;
  semanticReviews?: SemanticReviewRecord[];
  qualificationCurrent?: boolean;
  byoaSubmission?: { reservation: ByoaSubmissionReservation; evidence: ByoaSubmissionEvidence };
};

export type MappingsResponse = {
  mappings: MappingRecord[];
  semanticAttestations?: SemanticAttestationRecord[];
};

export const fieldLabels: Record<keyof Editor, string> = {
  supplier: 'Supplier name',
  invoiceNumber: 'Invoice reference',
  invoiceDate: 'Invoice date',
  currency: 'Currency code',
  total: 'Total payable',
};

export const invoiceFields = Object.keys(fieldLabels) as (keyof Editor)[];

export const blankEditor = Object.fromEntries(invoiceFields.map(field => [field, ''])) as Editor;
export const visualLayouts: Record<VisualPreset, string> = { standard: 'Standard canvas', changed: 'Moved and renamed controls',
  notice: 'Information notice', ambiguity: 'Ambiguous references', 'unknown-dialog': 'Unsupported confirmation' };

export const statusMeta: Record<Status, { label: string; tone: Tone }> = {
  extracting: { label: 'Extracting', tone: 'info' },
  'extraction-review': { label: 'Review extraction', tone: 'warning' },
  ready: { label: 'Ready to run', tone: 'accent' },
  automating: { label: 'Completing ERP form', tone: 'info' },
  prepared: { label: 'Dry run verified', tone: 'success' },
  recovering: { label: 'Live AI recovery', tone: 'ai' },
  'needs-review': { label: 'Review required', tone: 'warning' },
  'awaiting-approval': { label: 'Awaiting approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'info' },
  submitting: { label: 'Posting to ERP', tone: 'info' },
  'verified-record': { label: 'Posted & verified', tone: 'success' },
  'submission-unknown': { label: 'Outcome unconfirmed', tone: 'danger' },
  failed: { label: 'Failed', tone: 'danger' },
};

export const assetStatusMeta = {
  ...statusMeta,
  submitting: { label: 'Saving to Snipe-IT', tone: 'info' },
  'verified-record': { label: 'Saved & verified', tone: 'success' },
};

export const layoutOptions: Record<Layout, string> = {
  normal: 'Standard invoice entry',
  renamed: 'Renamed invoice reference',
  identifiers: 'Changed control IDs',
  legacy: 'Legacy invoice reference',
  combined: 'Multiple layout changes',
  'popup-known': 'Recognizable ERP notice',
  popup: 'Unfamiliar ERP notice',
  ambiguous: 'Ambiguous document references',
  drift: 'Drifted reference fields',
};

export const eventLabels: Record<string, { title: string; tone: Tone }> = {
  'upload-accepted': { title: 'PDF accepted', tone: 'neutral' },
  'document-upload-accepted': { title: 'Workflow document accepted', tone: 'neutral' },
  'document-extraction-validated': { title: 'Configured extraction validated', tone: 'ai' },
  'document-extraction-failed': { title: 'Document extraction stopped', tone: 'warning' },
  'document-inputs-reviewed': { title: 'Workflow inputs reviewed', tone: 'accent' },
  'extraction-reviewed-by-validator': { title: 'Extraction validated', tone: 'neutral' },
  'extraction-failed': { title: 'Extraction failed', tone: 'danger' },
  'employee-extraction-review': { title: 'Reviewed invoice saved', tone: 'neutral' },
  'automation-started': { title: 'Browser automation started', tone: 'info' },
  'erp-navigation': { title: 'ERP step opened', tone: 'neutral' },
  'conventional-locator': { title: 'Conventional locator matched', tone: 'neutral' },
  'deterministic-fallback': { title: 'Deterministic fallback matched', tone: 'neutral' },
  'conventional-failure': { title: 'Conventional locator missed', tone: 'warning' },
  'live-recovery': { title: 'Live AI recovery requested', tone: 'ai' },
  'recovery-validated': { title: 'AI recovery validated', tone: 'ai' },
  'recovery-rejected': { title: 'AI recovery abstained / rejected', tone: 'warning' },
  'modal-dismissed': { title: 'ERP notice dismissed safely', tone: 'info' },
  'mapping-reused': { title: 'Verified mapping reused', tone: 'info' },
  'mapping-saved': { title: 'Verified mapping persisted', tone: 'success' },
  'mapping-quarantined': { title: 'Stale mapping quarantined', tone: 'warning' },
  'browser-write': { title: 'Field written & read back', tone: 'neutral' },
  'browser-readback': { title: 'Step readback verified', tone: 'neutral' },
  'canonical-verified': { title: 'Canonical ERP draft verified', tone: 'success' },
  'awaiting-employee-approval': { title: 'Awaiting employee approval', tone: 'warning' },
  'employee-approved-draft': { title: 'Employee approved draft', tone: 'accent' },
  'employee-rejected-draft': { title: 'Returned for review', tone: 'warning' },
  'approval-consumed-for-posting': { title: 'Posting initiated with approval', tone: 'info' },
  'posting-rejected': { title: 'ERP rejected posting', tone: 'danger' },
  'posting-response-lost': { title: 'Posting response lost', tone: 'warning' },
  'submission-requires-reconciliation': { title: 'Reconciliation required', tone: 'danger' },
  'attempt-lookup': { title: 'Attempt receipt queried', tone: 'neutral' },
  'record-verification-failed': { title: 'Stored record mismatch', tone: 'danger' },
  'fresh-record-verified': { title: 'Fresh ERP record verified', tone: 'success' },
  'invoice-posted-and-verified': { title: 'Posted and verified', tone: 'success' },
  'invoice-reconciled-and-verified': { title: 'Reconciled and verified', tone: 'success' },
  'workflow-escalated': { title: 'Safely escalated for review', tone: 'warning' },
  'restart-interruption': { title: 'Interrupted by restart', tone: 'warning' },
  'visual-extraction-review': { title: 'Visual invoice ready for review', tone: 'neutral' },
  'employee-visual-invoice-review': { title: 'Reviewed invoice and lines saved', tone: 'neutral' },
  'visual-navigation': { title: 'Canvas screen opened', tone: 'neutral' },
  'visual-conventional-miss': { title: 'Pixel match missed', tone: 'warning' },
  'visual-recovery-request': { title: 'Live screenshot analysis requested', tone: 'ai' },
  'visual-recovery-started': { title: 'Reading canvas screenshot', tone: 'ai' },
  'visual-recovery-dispatch': { title: 'Current-frame proposal ready for validation', tone: 'info' },
  'visual-proposal': { title: 'Visual proposal received', tone: 'ai' },
  'visual-proposal-rejected': { title: 'Visual proposal rejected', tone: 'warning' },
  'visual-grounding-executed': { title: 'Live grounding executed', tone: 'ai' },
  'visual-action-stopped': { title: 'Canvas input stopped', tone: 'warning' },
  'visual-draft-verified': { title: 'Canonical canvas draft verified', tone: 'success' },
  'visual-verification-failed': { title: 'Canvas draft mismatch', tone: 'danger' },
  'visual-record-verification-failed': { title: 'Canvas record verification failed', tone: 'danger' },
  'scoring-verified-draft': { title: 'Verified draft ready for review', tone: 'success' },
  'auto-preparation-policy-applied': { title: 'Auto-prepare policy applied', tone: 'accent' },
  'repreparation-requested': { title: 'Re-preparation queued (extraction preserved)', tone: 'info' },
  'draft-invalidated-stale': { title: 'Stale prepared draft invalidated', tone: 'warning' },
  'queue-restart-resume-preparation': { title: 'Recovered preparation after restart', tone: 'info' },
  'queue-run-linked': { title: 'Linked to persistent queue job', tone: 'neutral' },
  'document-inputs-needs-review': { title: 'Escalated for manual input review', tone: 'warning' },
  'lead-posted-and-verified': { title: 'Lead saved and verified', tone: 'success' },
  'lead-reconciled-and-verified': { title: 'Lead reconciled and verified', tone: 'success' },
  'asset-posted-and-verified': { title: 'Asset saved and verified', tone: 'success' },
  'asset-reconciled-and-verified': { title: 'Asset reconciled and verified', tone: 'success' },
  'semantic-check-passed': { title: 'Semantic contract verified', tone: 'success' },
  'semantic-drift-blocked': { title: 'Unsafe semantic change blocked', tone: 'danger' },
  'semantic-review-required': { title: 'Semantic change requires confirmation', tone: 'warning' },
  'semantic-evidence-insufficient': { title: 'Insufficient or conflicting field evidence', tone: 'warning' },
  'semantic-adviser-request': { title: 'Bounded semantic assessment requested', tone: 'ai' },
  'semantic-adviser-response': { title: 'Semantic assessment received', tone: 'ai' },
  'semantic-adviser-rejected': { title: 'Semantic assessment rejected', tone: 'warning' },
  'semantic-equivalence-confirmed': { title: 'Human confirmed semantic equivalence', tone: 'accent' },
  'semantic-equivalence-rejected': { title: 'Human rejected semantic equivalence', tone: 'warning' },
  'semantic-confirmation-revalidated': { title: 'Confirmed equivalence matched live evidence', tone: 'info' },
  'semantic-attestation-reused': { title: 'Verified semantic attestation reused', tone: 'info' },
  'semantic-attestation-promoted': { title: 'Scoped semantic attestation promoted', tone: 'success' },
  'semantic-attestation-quarantined': { title: 'Stale semantic attestation quarantined', tone: 'warning' },
  'semantic-post-entry-drift': { title: 'Post-entry semantic drift detected', tone: 'danger' },
  'pre-submission-semantic-drift': { title: 'Pre-submission semantic drift invalidated draft', tone: 'danger' },
  'byoa-form-verified': { title: 'BYOA prepared form & held write verified', tone: 'success' },
  'byoa-auth-required': { title: 'Authentication required — paused safely', tone: 'warning' },
  'byoa-profile-revoked': { title: 'Application profile revoked — blocked', tone: 'danger' },
  'byoa-submission-uncertain': { title: 'Submission uncertain — read-only reconciliation required', tone: 'danger' },
  'byoa-record-verified': { title: 'Independent BYOA stored record verified', tone: 'success' },
  'preparation-only-verified': { title: 'Workflow preparation-only verified', tone: 'info' },
};

export type ResolutionTag = {
  key: 'ai' | 'reused' | 'conventional' | 'escalated' | 'pending';
  label: string;
  tone: Tone;
};

export function resolutionForSummary(run: Summary): ResolutionTag {
  if (run.status === 'needs-review' || run.status === 'failed') {
    return { key: 'escalated', label: 'Escalated', tone: 'warning' };
  }
  if ((run.recoveryValidatedCount ?? 0) > 0 || (run.liveRecoveryCount ?? 0) > 0) {
    return { key: 'ai', label: 'Live AI recovery', tone: 'ai' };
  }
  if (run.injectedRecoveryCount) return { key: 'ai', label: 'Injected recovery', tone: 'info' };
  if ((run.reusedCount ?? 0) > 0) {
    return { key: 'reused', label: 'Mapping reused', tone: 'info' };
  }
  if (['awaiting-approval', 'approved', 'submitting', 'verified-record', 'submission-unknown'].includes(run.status)) {
    return { key: 'conventional', label: 'Conventional', tone: 'neutral' };
  }
  return { key: 'pending', label: 'In intake', tone: 'neutral' };
}

export function resolutionForEvents(run: Run, events: Event[]): ResolutionTag {
  const hasAiValidated = events.some(e => e.kind === 'recovery-validated' || e.kind === 'visual-grounding-executed');
  const hasAiRejected = events.some(e => e.kind === 'recovery-rejected' ||
    (e.kind === 'visual-proposal' && (e.detail as { status?: string } | undefined)?.status === 'ambiguous'));
  const hasReused = events.some(e => e.kind === 'mapping-reused');
  if (run.status === 'needs-review' || run.status === 'failed') {
    return { key: 'escalated', label: hasAiRejected ? 'AI abstained' : 'Escalated', tone: 'neutral' };
  }
  if (hasAiValidated) return { key: 'ai', label: 'Live AI recovery', tone: 'ai' };
  if (hasReused) return { key: 'reused', label: 'Mapping reused', tone: 'info' };
  if (['awaiting-approval', 'approved', 'submitting', 'verified-record', 'submission-unknown'].includes(run.status)) {
    return { key: 'conventional', label: 'Conventional', tone: 'neutral' };
  }
  return { key: 'pending', label: 'Intake', tone: 'neutral' };
}

export type MethodRow = {
  id: string;
  target: string;
  method: 'Conventional' | 'Live AI recovery' | 'Mapping reused' | 'Escalated' | 'Quarantined';
  tone: Tone;
  detail: string;
  controlId?: string;
};

export function extractMethodRows(events: Event[]): MethodRow[] {
  const rows: MethodRow[] = [];
  const labelFor = (field?: string) => (field && field in fieldLabels ? fieldLabels[field as keyof Editor] : field ?? 'Control');

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const d = (ev.detail ?? {}) as Record<string, unknown>;
    if (ev.kind === 'conventional-locator' || ev.kind === 'deterministic-fallback') {
      const field = String(d.field ?? '');
      rows.push({
        id: `conv-${i}`,
        target: labelFor(field),
        method: 'Conventional',
        tone: 'neutral',
        detail: ev.kind === 'deterministic-fallback' ? 'Matched via deterministic fallback' : 'Matched via standard label/role',
        controlId: d.controlId ? `#${String(d.controlId)}` : undefined,
      });
    } else if (ev.kind === 'mapping-reused') {
      const field = String(d.field ?? '');
      const version = d.version !== undefined ? `v${String(d.version)}` : '';
      rows.push({
        id: `reuse-${i}`,
        target: labelFor(field),
        method: 'Mapping reused',
        tone: 'info',
        detail: `Verified mapping ${version} matched page fingerprint (0 AI calls)`.trim(),
      });
    } else if (ev.kind === 'mapping-quarantined') {
      const field = String(d.field ?? '');
      rows.push({
        id: `quar-${i}`,
        target: labelFor(field),
        method: 'Quarantined',
        tone: 'warning',
        detail: String(d.reason ?? 'Page fingerprint changed; prior mapping invalidated.'),
      });
    } else if (ev.kind === 'recovery-validated') {
      const targets = Array.isArray(d.targets) ? (d.targets as Record<string, unknown>[]) : [];
      const ms = typeof d.durationMs === 'number'
        ? (d.durationMs < 1000 ? ` · ${d.durationMs} ms` : ` · ${(d.durationMs / 1000).toFixed(1)}s`)
        : '';
      if (d.scope === 'modal') {
        const name = String(targets[0]?.name ?? 'Dismiss control');
        rows.push({
          id: `ai-modal-${i}`,
          target: 'ERP notice modal',
          method: 'Live AI recovery',
          tone: 'ai',
          detail: `Selected permitted dismissal "${name}"${ms}`,
        });
      } else {
        for (const [idx, target] of targets.entries()) {
          const field = String(target.field ?? '');
          const label = String(target.label || target.name || target.help || 'Visible control');
          rows.push({
            id: `ai-field-${i}-${idx}`,
            target: labelFor(field),
            method: 'Live AI recovery',
            tone: 'ai',
            detail: `Resolved to "${label}"${ms}`,
          });
        }
      }
    } else if (ev.kind === 'recovery-rejected') {
      rows.push({
        id: `rej-${i}`,
        target: 'AI recovery gate',
        method: 'Escalated',
        tone: 'warning',
        detail: String(d.reason ?? 'Recovery did not pass safety validation.'),
      });
    } else if (ev.kind === 'modal-dismissed' && d.source === 'conventional') {
      rows.push({
        id: `mod-conv-${i}`,
        target: 'ERP notice modal',
        method: 'Conventional',
        tone: 'neutral',
        detail: 'Recognized standard notice dismissed; draft unchanged',
      });
    }
  }
  return rows;
}

export function formatMoney(invoice: Pick<Invoice, 'currency' | 'totalMinor'>): string {
  try {
    return new Intl.NumberFormat('en-MY', { style: 'currency', currency: invoice.currency }).format(invoice.totalMinor / 100);
  } catch {
    return `${invoice.currency} ${(invoice.totalMinor / 100).toFixed(2)}`;
  }
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatCompactDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function needsOperatorAction(status: Status): boolean {
  return ['extraction-review', 'ready', 'awaiting-approval', 'needs-review', 'submission-unknown'].includes(status);
}

export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data as T;
}

export const jsonRequest = (method: string, data: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

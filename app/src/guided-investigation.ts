import { z } from 'zod';
import { containsUntrustedInstruction, sanitizeUntrustedText } from './guided-adviser.ts';
import {
  guidedInvestigationStartRequestSchema,
  guidedScopeAnalyzeRequestSchema,
  plainDependencyLabel,
  targetDisplayName,
  type BusinessAffectedRecordsSummary,
  type BusinessDamageRecordItem,
  type BusinessEvidencePoint,
  type BusinessNextStep,
  type GuidedBusinessReport,
  type GuidedQuestionIntent,
  type GuidedScopeAnalysis,
  type GuidedScopeCandidate,
} from './guided-investigation-model.ts';
import type { Dependency, HistoryEvidence, InvestigationEvidence, ScopedExecution } from './investigation-evidence.ts';
import { investigationLimits, type Investigations } from './investigation.ts';
import type { Finding } from './investigation-recovery.ts';
import { digest } from './invoice.ts';
import { redactEvidenceText } from './semantic-evidence.ts';
import type { Run, RunStore } from './store.ts';

type CaseData = ReturnType<Investigations['get']>;
type DamageRow = NonNullable<CaseData['damage']>['rows'][number];

export type GuidedInvestigationDeps = {
  store: RunStore;
  evidence: InvestigationEvidence;
  investigations: Investigations;
  isReadAvailable: (run: Run, scope: ScopedExecution, saved: HistoryEvidence) => boolean;
  getModelStatus: () => { available: boolean; source: 'injected' | 'gemini' | null; blockedReason?: string };
};

const UUID_REGEX = /\b[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/gi;

const CROSS_TENANT_PATTERNS = [
  /\b(?:other|another|different|all|every)\s+(?:tenant|tenants|company|companies|organization|organizations|org|orgs|workspace|workspaces)\b/i,
  /\bcross[- ]?tenant\b/i,
];

const CROSS_APP_PATTERNS = [
  /\b(?:other|another|different|all|every)\s+(?:app|apps|application|applications|system|systems|erp|crm)\b/i,
  /\bcross[- ]?app\b/i,
];

const CROSS_RECORD_TYPE_PATTERNS = [
  /\b(?:other|another|different|all|every)\s+record\s+type/i,
];

const APP_KEYWORDS: Array<{ keyword: RegExp; target: string; label: string }> = [
  { keyword: /\bsnipe[- ]?it\b/i, target: 'snipe-it', label: 'Snipe-IT' },
  { keyword: /\bespo\s?crm\b/i, target: 'espocrm', label: 'EspoCRM' },
  { keyword: /\bdolibarr\b/i, target: 'byoa:dolibarr', label: 'Dolibarr' },
  { keyword: /\berpnext\b/i, target: 'byoa:erpnext', label: 'ERPNext' },
  { keyword: /\bcanvas\b/i, target: 'simulated-canvas', label: 'Visual Invoice Canvas' },
];

const HYPOTHESIS_LABELS: Record<string, string> = {
  selector: 'Page control locator changed or could not be matched',
  'field-meaning': 'Target form field meaning may no longer match the expected business field',
  extraction: 'Document reading or formatting rule may have altered or missed a value',
  mapping: 'A previously learned field locator may have pointed to the wrong control',
  authentication: 'The application sign-in session may have expired or lacked permission',
  network: 'A temporary network or response issue interrupted communication',
  'target-validation': 'The target application rejected one or more submitted values',
  reader: 'Read-only verification could not confirm the stored record completely',
  'later-edit': 'Someone or another process may have changed the record after FormPilot finished',
  unknown: 'Root cause remains undetermined from available evidence',
};

const FINDING_PLAIN_TEXT: Record<string, { headline: string; known: string; nextStep: string }> = {
  'semantic-conflict': {
    headline: 'A target form field no longer matched the expected business meaning.',
    known: 'Field-meaning protection stopped the run because the form control did not match the approved business meaning or changed after entry.',
    nextStep: 'Review the target form field label and, if the change is intentional, validate a field-meaning update in Guided Recovery.',
  },
  'semantic-review': {
    headline: 'A changed form field required human confirmation before continuing.',
    known: 'Field-meaning protection paused preparation so a human reviewer could confirm whether the new form field has the same business meaning.',
    nextStep: 'Confirm or reject the field meaning in the execution review, or test a contract revision in Guided Recovery.',
  },
  authentication: {
    headline: 'The connected application required signing in again.',
    known: 'The browser session for the connected application needed fresh sign-in or did not match the authorized account/tenant.',
    nextStep: 'Reconnect and sign in to the authorized application session, then verify the account and workspace markers.',
  },
  selector: {
    headline: 'FormPilot could not locate an editable field on the target form.',
    known: 'Standard field matching could not find the expected form control during preparation.',
    nextStep: 'Compare the target form against the workflow step bindings and inspect any learned field locators.',
  },
  'stale-mapping': {
    headline: 'A previously learned field locator failed safety checks and was quarantined.',
    known: 'FormPilot detected that a cached field locator no longer passed verification and automatically quarantined it to prevent wrong entries.',
    nextStep: 'Inspect other records that used that locator and revalidate any waiting jobs before re-running.',
  },
  interruption: {
    headline: 'This execution was interrupted before finishing.',
    known: 'A process restart interrupted the run; FormPilot preserved the last recorded checkpoint and reservation state.',
    nextStep: 'Review the saved execution checkpoint before deciding whether to prepare a new run.',
  },
  'response-lost': {
    headline: 'The target application did not return a clear confirmation after submission.',
    known: 'The submission response was incomplete, so FormPilot marked the outcome uncertain instead of assuming success or retrying blindly.',
    nextStep: 'Verify the target record with read-only inspection before taking any manual action.',
  },
  'canonical-mismatch': {
    headline: 'Read-back verification did not exactly match the approved values.',
    known: 'Independent read-back checks found a difference or incomplete confirmation compared with the approved draft values.',
    nextStep: 'Compare the approved values against the read-back values and review the record in the target application.',
  },
  'submission-rejected': {
    headline: 'The target application or pre-submission check rejected the entry.',
    known: 'Validation failed before or during submission, preventing the record from being accepted.',
    nextStep: 'Review the rejected values and validation rules, then test a workflow or extraction adjustment in Guided Recovery.',
  },
  'extraction-failed': {
    headline: 'Document reading did not produce complete, verified field values.',
    known: 'FormPilot could not extract usable, grounded values from the uploaded document under the current reading rules.',
    nextStep: 'Review the document reading rules and formatting settings, then test a fix in Guided Recovery.',
  },
  extraction: {
    headline: 'One or more extracted document fields needed review or correction.',
    known: 'Document extraction flagged missing, conflicting, invalid, or user-corrected field values during review.',
    nextStep: 'Compare the source document against the extraction field bindings and formatting rules.',
  },
  'uncertain-submission': {
    headline: 'The final submission outcome is still uncertain.',
    known: 'Available records do not prove whether the target application saved the submission; FormPilot did not auto-retry.',
    nextStep: 'Check the target system directly or run an authorized read-only check before deciding what to do.',
  },
  reader: {
    headline: 'Stored verification read-back is incomplete.',
    known: 'The saved read-only inspection did not capture every approved field or exact record identity.',
    nextStep: 'Confirm the target record identity and field values manually before relying on record-level comparisons.',
  },
  'cause-unknown': {
    headline: 'Available evidence does not prove a single root cause yet.',
    known: 'Deterministic checks gathered all recorded events, but the evidence alone does not conclusively establish why the issue occurred.',
    nextStep: 'Review the recorded evidence, optionally check related records in this tenant, or inspect the source document and workflow settings.',
  },
};

const FRIENDLY_FIELD_SYNONYMS: Record<string, string[]> = {
  supplier: ['supplier', 'vendor', 'creditor', 'issuer', 'merchant', 'seller'],
  invoiceNumber: ['invoice number', 'invoice ref', 'invoice reference', 'reference', 'inv no', 'bill number'],
  invoiceDate: ['invoice date', 'bill date', 'date'],
  currency: ['currency', 'usd', 'myr', 'eur', 'gbp'],
  total: ['total', 'amount', 'price', 'balance', 'sum'],
  assetTag: ['asset tag', 'tag'],
  assetName: ['asset name', 'device name', 'equipment'],
  serial: ['serial', 'serial number'],
  firstName: ['first name'],
  lastName: ['last name'],
  accountName: ['account', 'company', 'organization'],
  emailAddress: ['email', 'email address'],
  phoneNumber: ['phone', 'telephone', 'mobile'],
};

export function extractDependenciesForExecution(saved: HistoryEvidence): Dependency[] {
  const deps: Dependency[] = [];
  const seen = new Set<string>();
  const push = (dep: Dependency) => {
    const key = digest(dep);
    if (!seen.has(key)) {
      seen.add(key);
      deps.push(dep);
    }
  };
  if (saved.definitionHash) push({ kind: 'workflow', hash: saved.definitionHash });
  if (saved.extractionConfigHash) push({ kind: 'extraction', hash: saved.extractionConfigHash });
  if (saved.semanticPolicyHash) push({ kind: 'semantic', hash: saved.semanticPolicyHash });
  for (const entry of saved.applied) {
    if (entry.data.scope && entry.data.field && entry.data.version) {
      push({
        kind: 'mapping',
        scopeHash: digest(entry.data.scope),
        field: entry.data.field,
        version: entry.data.version,
      });
    }
  }
  return deps;
}

function classifyQuestionIntent(question: string): GuidedQuestionIntent {
  const lower = question.toLowerCase();
  if (!lower.trim()) return 'failure-cause';
  if (/\b(?:other|any other|same problem|affected|else|also|impacted|more invoices|other records|other runs|how many)\b/i.test(lower)) {
    return 'cohort-impact';
  }
  if (/\b(?:what should i do|next step|how do i fix|what next|how to resolve|recommend|action)\b/i.test(lower)) {
    return 'next-steps';
  }
  if (/\b(?:wrong|incorrect|mismatch|different|lowercase|uppercase|missing|blank|value|name|number|amount|total|date|currency|supplier|vendor)\b/i.test(lower)) {
    return 'field-discrepancy';
  }
  if (/\b(?:why|fail|failed|stop|stopped|error|block|blocked|problem|issue|wrong|stuck)\b/i.test(lower)) {
    return 'failure-cause';
  }
  return 'general';
}

function matchFieldsFromQuestion(question: string, run: Run, saved: HistoryEvidence): string[] {
  const lower = question.toLowerCase();
  const fieldKeys = new Set<string>();
  for (const field of run.authored?.workflow.fields ?? []) fieldKeys.add(field.key);
  for (const key of Object.keys(saved.approved ?? {})) fieldKeys.add(key);
  for (const key of Object.keys(saved.reviewed ?? {})) fieldKeys.add(key);
  for (const key of Object.keys(saved.original?.values ?? {})) fieldKeys.add(key);
  for (const issue of saved.extractionIssues) fieldKeys.add(issue.field);
  for (const applied of saved.applied) {
    if (applied.data.field) fieldKeys.add(applied.data.field);
  }
  if (!fieldKeys.size && run.fields) {
    for (const key of Object.keys(run.fields)) fieldKeys.add(key);
  }

  const matched: string[] = [];
  for (const key of fieldKeys) {
    const label = run.authored?.workflow.fields.find(f => f.key === key)?.label?.toLowerCase();
    const synonyms = FRIENDLY_FIELD_SYNONYMS[key] ?? [];
    const keyWords = key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const candidates = [key.toLowerCase(), keyWords, ...(label ? [label] : []), ...synonyms];
    if (candidates.some(term => term.length >= 3 && lower.includes(term))) {
      matched.push(key);
    }
  }
  return matched;
}

function detectCrossScopeRequest(
  question: string,
  anchorRun: Run,
  anchorScope: ScopedExecution,
  evidence: InvestigationEvidence,
): GuidedScopeAnalysis['crossScopeRefusal'] {
  const boundary = `${targetDisplayName(anchorScope, anchorRun.authored?.workflow.targetName)} · Tenant "${anchorScope.tenant}" · Record type "${anchorScope.recordType}"`;

  if (CROSS_TENANT_PATTERNS.some(pattern => pattern.test(question))) {
    return {
      requested: 'Another tenant or organization',
      reason: 'FormPilot never expands an investigation across tenants or organizations.',
      enforcedBoundary: boundary,
    };
  }
  if (CROSS_APP_PATTERNS.some(pattern => pattern.test(question))) {
    return {
      requested: 'Another application',
      reason: 'FormPilot keeps every investigation strictly inside the selected execution’s connected application.',
      enforcedBoundary: boundary,
    };
  }
  if (CROSS_RECORD_TYPE_PATTERNS.some(pattern => pattern.test(question))) {
    return {
      requested: 'Another record type',
      reason: 'FormPilot keeps every investigation strictly within the selected execution’s record type.',
      enforcedBoundary: boundary,
    };
  }

  const profileHint = (anchorScope.profileId ?? '').toLowerCase();
  for (const app of APP_KEYWORDS) {
    if (!app.keyword.test(question)) continue;
    const matchesCurrent =
      app.target === anchorScope.target ||
      (app.target.startsWith('byoa:') && anchorScope.target === 'byoa' && profileHint.includes(app.target.slice(5)));
    if (!matchesCurrent) {
      return {
        requested: app.label,
        reason: `This execution belongs to ${targetDisplayName(anchorScope, anchorRun.authored?.workflow.targetName)}, so FormPilot cannot inspect ${app.label} from this case.`,
        enforcedBoundary: boundary,
      };
    }
  }

  const uuids = [...new Set(question.match(UUID_REGEX) ?? [])].filter(id => id.toLowerCase() !== anchorRun.id.toLowerCase());
  const watermark = evidence.watermark();
  for (const candidateId of uuids) {
    try {
      evidence.scopedRun(candidateId, anchorScope, watermark);
    } catch {
      return {
        requested: `Execution ${candidateId.slice(0, 8)}`,
        reason: 'That execution is outside the selected execution’s authorized tenant, application, or record-type scope.',
        enforcedBoundary: boundary,
      };
    }
  }

  return undefined;
}

function classifyDamageRows(rows: DamageRow[]): {
  confirmedDiscrepancies: BusinessDamageRecordItem[];
  potentialExposure: BusinessDamageRecordItem[];
  unavailableRecords: BusinessDamageRecordItem[];
  subsequentChanges: BusinessDamageRecordItem[];
  confirmedMatches: BusinessDamageRecordItem[];
} {
  const confirmedDiscrepancies: BusinessDamageRecordItem[] = [];
  const potentialExposure: BusinessDamageRecordItem[] = [];
  const unavailableRecords: BusinessDamageRecordItem[] = [];
  const subsequentChanges: BusinessDamageRecordItem[] = [];
  const confirmedMatches: BusinessDamageRecordItem[] = [];

  for (const row of rows) {
    const states = row.comparison.states;
    const isConfirmedDiscrepancy = states.includes('confirmed discrepancy');
    const isConfirmedMatch = states.includes('confirmed matching');
    const isChangedSince = states.includes('changed since execution') || states.includes('verified subsequent change');
    const isLaterEditVerified = row.comparison.laterEditVerified;
    const isUnavailable =
      states.includes('record identity unavailable') ||
      states.includes('inaccessible record') ||
      states.includes('current read unavailable or unauthorized') ||
      states.includes('missing historical evidence') ||
      states.includes('incomplete comparison') ||
      states.includes('historical record identity differs');
    const isPotential =
      row.dependency === 'potential' ||
      states.includes('potentially affected') ||
      Boolean(row.reviewJobs?.length);

    const recordLabel = row.recordId ? `Record ${row.recordId}` : `Execution ${row.runs[0]?.slice(0, 8) ?? 'unknown'}`;
    const baseItem = (headline: string, detail: string, causationWarning?: string): BusinessDamageRecordItem => ({
      key: row.key,
      recordId: row.recordId,
      runIds: row.runs,
      dependency: row.dependency,
      headline,
      detail,
      changedFields: row.comparison.changedFields,
      differingFields: row.comparison.currentDifferences,
      laterEditVerified: isLaterEditVerified,
      conflictingHistory: Boolean(row.conflictingHistory),
      ...(causationWarning ? { causationWarning } : {}),
    });

    if (isChangedSince) {
      const fieldsText = row.comparison.changedFields.length
        ? row.comparison.changedFields.join(', ')
        : 'one or more fields';
      subsequentChanges.push(
        baseItem(
          isLaterEditVerified
            ? `${recordLabel} was edited after FormPilot finished`
            : `${recordLabel} changed after FormPilot finished (editor unverified)`,
          isLaterEditVerified
            ? `Independent audit evidence confirms a later change to ${fieldsText} after the original FormPilot write.`
            : `Current values for ${fieldsText} differ from the original stored read-back, but independent evidence does not confirm who made the later edit.`,
          isLaterEditVerified
            ? 'Verified later edit — do not attribute this difference to FormPilot.'
            : 'Causation remains unresolved — inspect the target system audit trail before changing this record.',
        ),
      );
    }

    if (isConfirmedDiscrepancy && !isLaterEditVerified) {
      const fieldsText = row.comparison.currentDifferences.length
        ? row.comparison.currentDifferences.join(', ')
        : 'one or more fields';
      const hasHistoricalDiff = row.comparison.historicalDifferences.length > 0;
      confirmedDiscrepancies.push(
        baseItem(
          `${recordLabel} has a confirmed discrepancy (${fieldsText})`,
          hasHistoricalDiff
            ? `Both the original read-back and the current record differ from expected values for ${fieldsText}.`
            : `The current record differs from expected values for ${fieldsText}.`,
          states.includes('unresolved historical causation')
            ? 'Observed discrepancy does not by itself prove the root cause; review history and target audit logs before editing.'
            : undefined,
        ),
      );
    }

    if (isUnavailable) {
      const reasons: string[] = [];
      if (states.includes('record identity unavailable')) reasons.push('no target record ID was recorded');
      if (states.includes('inaccessible record')) reasons.push('the target record could not be read');
      if (states.includes('current read unavailable or unauthorized')) reasons.push('current target read-back was not performed or not authorized');
      if (states.includes('missing historical evidence')) reasons.push('original write read-back evidence is missing');
      if (states.includes('incomplete comparison')) reasons.push('some expected fields could not be compared');
      if (states.includes('historical record identity differs')) reasons.push('the stored record identity differs from the current read');
      unavailableRecords.push(
        baseItem(
          `${recordLabel} has incomplete or unavailable evidence`,
          `Cannot fully confirm this record because ${reasons.join('; ')}.`,
          'Missing evidence is never treated as a confirmed match or confirmed failure.',
        ),
      );
    }

    if (isPotential) {
      const pendingJobs = row.reviewJobs?.length ?? 0;
      potentialExposure.push(
        baseItem(
          `${recordLabel} is potentially exposed`,
          row.dependency === 'potential'
            ? 'Historical dependency tracking for this execution is incomplete, so it may have used the same setting.'
            : `This execution has ${pendingJobs} pending job(s) that should be reviewed before proceeding.`,
          'Potential exposure indicates a candidate for human verification, not confirmed damage.',
        ),
      );
    }

    if (isConfirmedMatch && !isConfirmedDiscrepancy && !isChangedSince) {
      confirmedMatches.push(
        baseItem(
          `${recordLabel} matches expected values`,
          'Current verified read-back matches all comparable expected values.',
        ),
      );
    }
  }

  return {
    confirmedDiscrepancies,
    potentialExposure,
    unavailableRecords,
    subsequentChanges,
    confirmedMatches,
  };
}

function summarizeFindingForBusiness(finding: Finding): { text: string; nextStep: string } {
  if (finding.id.startsWith('extraction-normalization:')) {
    const field = finding.id.slice('extraction-normalization:'.length);
    return {
      text: `The document formatting rule for "${field}" changed the extracted value from the source text.`,
      nextStep: `Review the formatting rule for "${field}" and test preserving the original value in Guided Recovery.`,
    };
  }
  if (finding.id === 'model-hypothesis') {
    const raw = finding.text.replace(/^Adviser hypothesis:\s*/i, '').replace(/\.$/, '');
    const friendly = HYPOTHESIS_LABELS[raw] ?? raw;
    return {
      text: `Possible explanation (unverified hypothesis): ${friendly}.`,
      nextStep: 'Treat this as an unverified lead and confirm with the linked deterministic evidence before changing settings.',
    };
  }
  if (finding.id.startsWith('competing-')) {
    return {
      text: `Alternative possibility (unverified): ${finding.text.replace(/^Adviser hypothesis:\s*/i, '')}`,
      nextStep: 'Compare the supporting and conflicting evidence before choosing a fix.',
    };
  }
  const mapped = FINDING_PLAIN_TEXT[finding.id];
  if (mapped) {
    return { text: mapped.known, nextStep: mapped.nextStep };
  }
  return { text: finding.text, nextStep: finding.recovery };
}

export class GuidedInvestigationService {
  private readonly deps: GuidedInvestigationDeps;

  constructor(deps: GuidedInvestigationDeps) {
    this.deps = deps;
  }

  /**
   * Verifies whether targetRunId is strictly within anchorRunId's authorized
   * tenant, application profile/origin, and record-type boundary.
   */
  verifyScopedAccess(anchorRunId: string, targetRunId: string): Run {
    const anchor = this.deps.store.get(z.uuid().parse(anchorRunId));
    const anchorScope = this.deps.evidence.scope(anchor);
    const watermark = this.deps.evidence.watermark();
    return this.deps.evidence.scopedRun(z.uuid().parse(targetRunId), anchorScope, watermark);
  }

  analyzeScope(raw: unknown): GuidedScopeAnalysis {
    const input = guidedScopeAnalyzeRequestSchema.parse(raw);
    const run = this.deps.store.get(input.runId);
    const scope = this.deps.evidence.scope(run);
    const saved = this.deps.evidence.execution(run);
    const dependencies = extractDependenciesForExecution(saved);
    const readAvailable = this.deps.isReadAvailable(run, scope, saved);
    const modelStatus = this.deps.getModelStatus();

    const cleanQuestion = sanitizeUntrustedText(input.question, 800);
    const untrustedInputNotice = containsUntrustedInstruction(input.question)
      ? 'Your question contained instruction-like text that FormPilot treats strictly as untrusted data. Scope and authorization boundaries cannot be overridden.'
      : undefined;

    const crossScopeRefusal = detectCrossScopeRequest(cleanQuestion, run, scope, this.deps.evidence);
    const intent = classifyQuestionIntent(cleanQuestion);
    const matchedFields = matchFieldsFromQuestion(cleanQuestion, run, saved);

    const singleOption: GuidedScopeCandidate = {
      id: 'single-execution',
      label: 'Inspect only this execution',
      plainDescription: 'Review the recorded events, extracted values, and verification evidence for this run only.',
      recommended: intent === 'failure-cause' || intent === 'next-steps' || intent === 'general' || dependencies.length === 0,
    };

    const depOptions: GuidedScopeCandidate[] = dependencies.map((dep, index) => {
      const matchesField =
        dep.kind === 'mapping' && matchedFields.some(f => f.toLowerCase() === dep.field.toLowerCase());
      return {
        id: `dep-${index}-${dep.kind}`,
        label: plainDependencyLabel(dep),
        plainDescription:
          dep.kind === 'mapping'
            ? `Check other executions in this same tenant that used the "${dep.field}" field locator (v${dep.version}).`
            : dep.kind === 'extraction'
              ? 'Check other executions in this same tenant that used the exact same document reading rules.'
              : dep.kind === 'semantic'
                ? 'Check other executions in this same tenant that used the exact same field-meaning protection rules.'
                : 'Check other executions in this same tenant that ran the exact same workflow version.',
        dependency: dep,
        recommended: Boolean(matchesField),
      };
    });

    let suggestedDependency: Dependency | undefined;
    let needsClarification = false;
    let clarificationPrompt: string | undefined;
    let clarificationOptions: GuidedScopeCandidate[] = [];

    if (crossScopeRefusal) {
      // Never silently expand scope when the user asked for something outside authorization.
      suggestedDependency = undefined;
      needsClarification = false;
      clarificationOptions = [singleOption, ...depOptions];
    } else if (intent === 'cohort-impact') {
      if (depOptions.length === 0) {
        suggestedDependency = undefined;
        needsClarification = false;
        clarificationOptions = [singleOption];
      } else if (depOptions.length === 1) {
        suggestedDependency = depOptions[0]!.dependency;
        depOptions[0]!.recommended = true;
        singleOption.recommended = false;
        clarificationOptions = [depOptions[0]!, singleOption];
      } else {
        needsClarification = true;
        clarificationPrompt =
          'Multiple shared settings apply to this execution. Which shared scope in this tenant would you like to check for other affected records?';
        clarificationOptions = [...depOptions, singleOption];
      }
    } else if (intent === 'field-discrepancy') {
      const fieldMappings = depOptions.filter(opt => {
        const dep = opt.dependency;
        if (dep?.kind !== 'mapping') return false;
        if (!matchedFields.length) return true;
        return matchedFields.some(f => f.toLowerCase() === dep.field.toLowerCase());
      });
      const extractionOpt = depOptions.find(opt => opt.dependency?.kind === 'extraction');
      const semanticOpt = depOptions.find(opt => opt.dependency?.kind === 'semantic');
      const plausible = [
        ...fieldMappings,
        ...(extractionOpt ? [extractionOpt] : []),
        ...(semanticOpt ? [semanticOpt] : []),
      ];
      if (plausible.length > 1) {
        needsClarification = true;
        const fieldText = matchedFields.length ? `"${matchedFields.join(', ')}"` : 'this field';
        clarificationPrompt = `Both document reading/protection rules and field locators could explain ${fieldText}. Choose the scope you want to inspect:`;
        clarificationOptions = [singleOption, ...plausible];
      } else if (plausible.length === 1) {
        suggestedDependency = plausible[0]!.dependency;
        plausible[0]!.recommended = true;
        singleOption.recommended = false;
        clarificationOptions = [plausible[0]!, singleOption];
      } else {
        clarificationOptions = [singleOption, ...depOptions];
      }
    } else {
      clarificationOptions = [singleOption, ...depOptions];
    }

    const suggestedScopeLabel = suggestedDependency
      ? plainDependencyLabel(suggestedDependency)
      : 'This execution only';

    const interpretationLabel = !modelStatus.available
      ? 'Plain-language AI summary (paused — deterministic B1 runs offline)'
      : modelStatus.source === 'injected'
        ? 'B2 · Plain-language interpretation (offline injected test adviser)'
        : 'B2 · Plain-language interpretation (separately authorized live Gemini)';

    return {
      runId: run.id,
      executionLabel: `${run.filename} (${run.status})`,
      executionStatus: run.status,
      authorizedScope: {
        target: scope.target,
        targetDisplayName: targetDisplayName(scope, run.authored?.workflow.targetName),
        tenant: scope.tenant,
        recordType: scope.recordType,
        profileId: scope.profileId,
        profileRevision: scope.profileRevision,
      },
      intent,
      matchedFields,
      suggestedMode: 'B1',
      ...(suggestedDependency ? { suggestedDependency } : {}),
      suggestedScopeLabel,
      needsClarification,
      ...(clarificationPrompt ? { clarificationPrompt } : {}),
      clarificationOptions,
      ...(crossScopeRefusal ? { crossScopeRefusal } : {}),
      ...(untrustedInputNotice ? { untrustedInputNotice } : {}),
      readOption: {
        available: readAvailable,
        defaultEnabled: false,
        maxReads: investigationLimits.readers,
        label: readAvailable
          ? `Optional: allow up to ${investigationLimits.readers} read-only target lookups inside tenant "${scope.tenant}" to compare current records`
          : 'Read-only target lookup is unavailable for this execution; FormPilot will inspect saved local evidence only.',
      },
      interpretationOption: {
        available: modelStatus.available,
        source: modelStatus.source,
        label: interpretationLabel,
        ...(modelStatus.blockedReason ? { blockedReason: modelStatus.blockedReason } : {}),
      },
    };
  }

  startGuidedInvestigation(raw: unknown): CaseData {
    // Explicitly reject B3 with a clear business message before schema parsing.
    if (raw && typeof raw === 'object' && 'mode' in raw && (raw as { mode?: unknown }).mode === 'B3') {
      throw new Error(
        'Guided investigation supports only deterministic checks (B1) and separately authorized plain-language interpretation (B2). Tool-using mode (B3) is excluded.',
      );
    }
    const input = guidedInvestigationStartRequestSchema.parse(raw);
    const run = this.deps.store.get(input.runId);
    const scope = this.deps.evidence.scope(run);
    const saved = this.deps.evidence.execution(run);

    // Ensure any requested dependency strictly belongs to the anchor execution's recorded evidence.
    if (input.dependency) {
      const allowedDeps = extractDependenciesForExecution(saved);
      const requestedHash = digest(input.dependency);
      if (!allowedDeps.some(dep => digest(dep) === requestedHash)) {
        throw new Error('The requested dependency is outside the selected execution’s recorded scope.');
      }
    }

    // Never silently allow target reads when unavailable or unauthorized.
    const readAvailable = this.deps.isReadAvailable(run, scope, saved);
    if (input.allowRead && !readAvailable) {
      throw new Error('Read-only target lookup is not authorized or unavailable for this execution.');
    }

    // Enforce model dispatch authorization for B2.
    if (input.mode === 'B2') {
      const modelStatus = this.deps.getModelStatus();
      if (!modelStatus.available) {
        throw new Error(
          modelStatus.blockedReason ??
            'Plain-language AI interpretation (B2) is paused or unauthorized. Use deterministic checks (B1) offline.',
        );
      }
    }

    const sanitizedQuestion = redactEvidenceText(sanitizeUntrustedText(input.question, 800));
    const created = this.deps.investigations.create({
      runId: input.runId,
      mode: input.mode,
      request: sanitizedQuestion,
      ...(input.dependency ? { dependency: input.dependency } : {}),
    });
    return this.deps.investigations.start(created.id, input.allowRead);
  }

  buildBusinessReport(caseData: CaseData): GuidedBusinessReport {
    const scope = caseData.scope;
    const displayTarget = targetDisplayName(scope, caseData.anchorEvidence?.workflow.targetName);
    const scopeLabel = caseData.input.dependency
      ? plainDependencyLabel(caseData.input.dependency)
      : 'Selected execution only';

    const interpretationBadge: GuidedBusinessReport['interpretationBadge'] =
      caseData.input.mode === 'B3'
        ? {
            kind: 'engineering-b3',
            label: 'Engineering tool-using case (B3)',
            disclaimer: 'Created in Advanced engineering mode. Ordinary guided investigations use B1 and B2 only.',
          }
        : caseData.input.mode === 'B2' && caseData.source === 'injected'
          ? {
              kind: 'offline-injected-b2',
              label: 'Offline injected interpretation (B2)',
              disclaimer:
                'Plain-language interpretation came from a clearly labeled offline injected test adviser (zero live Gemini calls). Deterministic B1 evidence remains authoritative.',
            }
          : caseData.input.mode === 'B2' && caseData.source === 'gemini'
            ? {
                kind: 'live-gemini-b2',
                label: 'Separately authorized AI interpretation (B2)',
                disclaimer:
                  'Plain-language interpretation came from a separately authorized B2 model call. Deterministic B1 evidence remains authoritative.',
              }
            : {
                kind: 'deterministic-only',
                label: 'Deterministic evidence only (B1)',
                disclaimer: 'All findings below come directly from recorded execution evidence and deterministic checks (zero AI calls).',
              };

    const whatIsKnown: BusinessEvidencePoint[] = [];
    const whatRemainsUncertain: BusinessEvidencePoint[] = [];
    const competingHypotheses: GuidedBusinessReport['whatHappened']['competingHypotheses'] = [];
    const nextSteps: BusinessNextStep[] = [];
    const seenStepIds = new Set<string>();
    const addStep = (step: BusinessNextStep) => {
      if (!seenStepIds.has(step.id)) {
        seenStepIds.add(step.id);
        nextSteps.push(step);
      }
    };

    for (const finding of caseData.findings) {
      const translated = summarizeFindingForBusiness(finding);
      if (finding.level === 'supported' || finding.level === 'observed') {
        whatIsKnown.push({
          id: finding.id,
          summary: translated.text,
          certainty: finding.level === 'supported' ? 'verified' : 'observed',
          evidenceRefs: finding.evidence,
        });
      } else if (finding.level === 'gap') {
        whatRemainsUncertain.push({
          id: finding.id,
          summary: translated.text,
          certainty: 'gap',
          evidenceRefs: finding.evidence,
        });
      } else {
        whatRemainsUncertain.push({
          id: finding.id,
          summary: translated.text,
          certainty: 'hypothesis',
          evidenceRefs: finding.evidence,
        });
        if (finding.id === 'model-hypothesis') {
          const cause = finding.text.replace(/^Adviser hypothesis:\s*/i, '').replace(/\.$/, '');
          competingHypotheses.push({
            cause,
            label: HYPOTHESIS_LABELS[cause] ?? cause,
            supportingCount: caseData.modelFindingIds?.length ?? finding.evidence.length,
            conflictingCount: 0,
            evidenceRefs: finding.evidence,
          });
        } else if (finding.id.startsWith('competing-')) {
          const match = finding.text.match(/Adviser hypothesis:\s*([^.]+)\..*cited\s+(\d+)\s+supporting\s+and\s+(\d+)\s+conflicting/i);
          const cause = match?.[1]?.trim() ?? 'unknown';
          competingHypotheses.push({
            cause,
            label: HYPOTHESIS_LABELS[cause] ?? cause,
            supportingCount: Number(match?.[2] ?? 0),
            conflictingCount: Number(match?.[3] ?? 0),
            evidenceRefs: finding.evidence,
          });
        }
      }
    }

    // Anchor comparison uncertainty checks
    const anchorStates = caseData.anchorEvidence?.comparison.states ?? [];
    if (anchorStates.includes('missing historical evidence')) {
      whatRemainsUncertain.push({
        id: 'anchor-missing-history',
        summary: 'Original stored read-back evidence for this execution is missing, so historical write accuracy cannot be fully proved.',
        certainty: 'gap',
        evidenceRefs: [`history:${caseData.input.runId}`],
      });
    }
    if (anchorStates.includes('unresolved historical causation')) {
      whatRemainsUncertain.push({
        id: 'anchor-unresolved-causation',
        summary: 'A difference was observed, but available records do not prove the original cause on their own.',
        certainty: 'gap',
        evidenceRefs: [`history:${caseData.input.runId}`],
      });
    }
    if (caseData.error) {
      whatRemainsUncertain.push({
        id: 'case-stopped-error',
        summary: caseData.error,
        certainty: 'gap',
        evidenceRefs: [`history:${caseData.input.runId}`],
      });
    }

    // Categorize Damage Inspector rows into clear business categories
    const damage = caseData.damage;
    const categorized = damage
      ? classifyDamageRows(damage.rows)
      : {
          confirmedDiscrepancies: [],
          potentialExposure: [],
          unavailableRecords: [],
          subsequentChanges: [],
          confirmedMatches: [],
        };

    if (damage?.truncated) {
      whatRemainsUncertain.push({
        id: 'cohort-truncated',
        summary: `Related-record inspection stopped at the safety scan limit (${damage.scanned} executions checked). Additional older executions were not inspected.`,
        certainty: 'gap',
        evidenceRefs: [`history:${caseData.input.runId}`],
      });
    }

    const affectedRecords: BusinessAffectedRecordsSummary = {
      inspected: Boolean(damage),
      scannedExecutions: damage?.scanned ?? 0,
      truncated: Boolean(damage?.truncated),
      totals: {
        identifiedRecords: damage?.totals.records ?? 0,
        confirmedMatches: categorized.confirmedMatches.length,
        confirmedDiscrepancies: categorized.confirmedDiscrepancies.length,
        potentialExposure: categorized.potentialExposure.length,
        unavailableRecords: categorized.unavailableRecords.length,
        subsequentChanges: categorized.subsequentChanges.length,
      },
      ...categorized,
      causationBoundaryNote:
        'A discrepancy or unavailable record does not by itself prove FormPilot caused a wrong entry or later edit. Review audit history before editing any business record.',
    };

    // Build headline & narrative for "What happened"
    const primarySupported = caseData.findings.find(item => item.level === 'supported');
    const primaryObserved = caseData.findings.find(item => item.level === 'observed');
    const primaryGap = caseData.findings.find(item => item.level === 'gap');
    const primary = primarySupported ?? primaryObserved ?? primaryGap;

    let headline = 'Investigation is ready for review.';
    if (caseData.state === 'running') {
      headline = 'Gathering execution evidence…';
    } else if (caseData.state === 'failed') {
      headline = 'Investigation stopped at a safety, evidence, or adviser validation check.';
    } else if (caseData.state === 'cancelled') {
      headline = 'Investigation was cancelled. Completed observations remain available.';
    } else if (primary) {
      headline = FINDING_PLAIN_TEXT[primary.id]?.headline ?? summarizeFindingForBusiness(primary).text;
    }

    const narrativeParts: string[] = [];
    if (caseData.state === 'complete') {
      if (primarySupported) {
        narrativeParts.push(summarizeFindingForBusiness(primarySupported).text);
      } else if (primaryObserved) {
        narrativeParts.push(
          `${summarizeFindingForBusiness(primaryObserved).text} Available evidence records what occurred, without overstating an unproven root cause.`,
        );
      } else {
        narrativeParts.push(
          'Deterministic checks reviewed the saved execution evidence, and the underlying root cause remains unconfirmed.',
        );
      }
      if (damage) {
        narrativeParts.push(
          `Related-record check scanned ${damage.scanned} execution(s) in tenant "${scope.tenant}": ${affectedRecords.totals.confirmedDiscrepancies} confirmed discrepanc${affectedRecords.totals.confirmedDiscrepancies === 1 ? 'y' : 'ies'}, ${affectedRecords.totals.potentialExposure} potentially exposed, ${affectedRecords.totals.unavailableRecords} with unavailable/incomplete evidence, and ${affectedRecords.totals.subsequentChanges} changed after execution.`,
        );
      }
    } else if (caseData.error) {
      narrativeParts.push(caseData.error);
    }

    let interpretationNote: string | undefined;
    if (caseData.input.mode === 'B2' && caseData.state === 'complete') {
      const disposition = caseData.modelAssessment?.disposition;
      const prefix = caseData.source === 'injected' ? 'Offline injected B2 interpretation' : 'Authorized B2 interpretation';
      if (disposition) {
        interpretationNote = `${prefix} classified the evidence disposition as "${disposition}" based strictly on the deterministic findings above.`;
      } else if (competingHypotheses.length) {
        interpretationNote = `${prefix} suggested ${competingHypotheses.length} unverified hypothesis lead(s) grounded in the recorded deterministic findings.`;
      } else {
        interpretationNote = `${prefix} summarized the deterministic findings without introducing unverified claims.`;
      }
    }

    // Build recommended next steps
    if (caseData.state === 'complete') {
      for (const followUp of caseData.followUps ?? []) {
        addStep({
          id: `followup-${followUp.kind}-${followUp.runId}-${followUp.subject}`,
          title:
            followUp.kind === 'review-record'
              ? `Review record ${followUp.subject} in ${displayTarget}`
              : followUp.kind === 'review-mapping'
                ? `Review learned field locator (${followUp.subject})`
                : followUp.kind === 'review-attestation'
                  ? 'Review field-meaning confirmation'
                  : `Review waiting job ${followUp.subject}`,
          detail: followUp.reason,
          actionKind: followUp.kind === 'review-record' ? 'review-records' : 'open-execution',
          runId: followUp.runId,
        });
      }

      if (primary && !primary.id.startsWith('cause-unknown')) {
        const translated = summarizeFindingForBusiness(primary);
        addStep({
          id: `finding-step-${primary.id}`,
          title: 'Recommended check based on recorded findings',
          detail: translated.nextStep,
          actionKind: 'manual-check',
          runId: caseData.input.runId,
        });
      }

      if (caseData.anchorEvidence?.workflow.version) {
        addStep({
          id: 'open-guided-recovery',
          title: 'Test a workflow or extraction fix safely in Guided Recovery',
          detail:
            'Use Guided Recovery to preview a Before/After change and run a disposable simulation without publishing or modifying any real records.',
          actionKind: 'guided-recovery',
          runId: caseData.input.runId,
        });
      }

      addStep({
        id: 'open-anchor-execution',
        title: 'Inspect the original execution record',
        detail: 'Open the execution detail page to review the uploaded document, prepared fields, and approval history.',
        actionKind: 'open-execution',
        runId: caseData.input.runId,
      });
    } else if (caseData.state === 'failed') {
      addStep({
        id: 'retry-with-b1',
        title: 'Re-run with deterministic checks (B1)',
        detail:
          'If an adviser response failed validation or a model limit was reached, deterministic B1 analysis still inspects all saved evidence offline.',
        actionKind: 'manual-check',
        runId: caseData.input.runId,
      });
    }

    const evidenceRefs = [...new Set(caseData.findings.flatMap(item => item.evidence))];
    const totalNanoCost = caseData.attempts.reduce((sum, item) => sum + (item.cost ?? item.reserved), 0);

    return {
      caseId: caseData.id,
      state: caseData.state,
      mode: caseData.input.mode,
      interpretationBadge,
      scopeSummary: {
        runId: caseData.input.runId,
        targetDisplayName: displayTarget,
        tenant: scope.tenant,
        recordType: scope.recordType,
        scopeLabel,
        readAuthorized: caseData.allowRead,
      },
      whatHappened: {
        headline,
        narrative: narrativeParts.join(' '),
        ...(interpretationNote ? { interpretationNote } : {}),
        competingHypotheses,
      },
      whatIsKnown,
      whatRemainsUncertain,
      affectedRecords,
      recommendedNextSteps: nextSteps,
      technicalDetails: {
        ...(caseData.input.dependency ? { dependency: caseData.input.dependency } : {}),
        ...(caseData.anchorEvidence?.quality ? { evidenceQuality: caseData.anchorEvidence.quality } : {}),
        evidenceRefs,
        modelSource: caseData.source,
        modelAttempts: caseData.attempts.length,
        toolCalls: caseData.counts.tools,
        readersUsed: caseData.counts.readers,
        localRecordsScanned: caseData.counts.local,
        estimatedCostUsd: (totalNanoCost / 1_000_000_000).toFixed(6),
        ...(caseData.durationMs !== undefined ? { durationSeconds: Number((caseData.durationMs / 1_000).toFixed(1)) } : {}),
        ...(caseData.error ? { error: caseData.error } : {}),
      },
    };
  }
}

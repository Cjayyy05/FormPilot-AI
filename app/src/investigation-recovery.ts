import { z } from 'zod';
import { defaultExtractionFor, extractionNormalizations, type WorkflowDraft } from './authoring-model.ts';
import { validateDraft } from './authoring-validation.ts';
import { compareValues, type HistoryEvidence, type Observation, type Values } from './investigation-evidence.ts';
import { digest } from './invoice.ts';
import { semanticFieldContractSchema } from './contracts.ts';

export const recoveryChange = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workflow-binding'), actionIndex: z.number().int().min(0).max(200),
    field: z.string().min(1).max(100) }),
  z.strictObject({ kind: z.literal('extraction-normalization'), field: z.string().min(1).max(100),
    normalization: z.array(z.enum(extractionNormalizations)).max(8) }),
  z.strictObject({ kind: z.literal('extraction-binding'), field: z.string().min(1).max(100),
    meaning: z.string().trim().min(1).max(140), aliases: z.array(z.string().trim().min(1).max(80)).max(12) }),
  z.strictObject({ kind: z.literal('semantic-contract'), field: z.string().min(1).max(60), contract: semanticFieldContractSchema }),
]);
export type RecoveryChange = z.infer<typeof recoveryChange>;

export function validateRecovery(draft: WorkflowDraft, raw: unknown) {
  const change = recoveryChange.parse(raw);
  const proposed = structuredClone(draft);
  if (change.kind !== 'semantic-contract' && !draft.fields.some(field => field.key === change.field)) {
    throw new Error('The proposed input field is unavailable.');
  }
  if (change.kind === 'workflow-binding') {
    const action = proposed.actions[change.actionIndex];
    if (!action || !('value' in action)) throw new Error('Select an existing field entry action.');
    action.value = { input: change.field };
  } else if (change.kind === 'semantic-contract') {
    const policy = proposed.semanticPolicy;
    const index = policy?.fields.findIndex(field => field.fieldKey === change.field) ?? -1;
    if (!policy?.enabled || index < 0 || change.contract.fieldKey !== change.field) throw new Error('Select an existing enabled semantic contract.');
    policy.fields[index] = change.contract;
  } else {
    proposed.extraction ??= defaultExtractionFor(proposed);
    const field = proposed.extraction.fields.find(item => item.fieldKey === change.field && item.source === 'document');
    if (!field || !proposed.extraction.enabled) throw new Error('Select an enabled document field.');
    if (change.kind === 'extraction-normalization') field.normalization = change.normalization;
    else { field.meaning = change.meaning; field.aliases = change.aliases; }
  }
  const problems = validateDraft(proposed);
  if (problems.length) throw new Error('The proposed revision failed existing workflow validation.');
  if (digest(proposed) === digest(draft)) throw new Error('The proposal does not change the selected workflow revision.');
  return { proposed, change, baseHash: digest(draft), proposedHash: digest(proposed) };
}

const faultRules = [
  { code: 'semantic-conflict', level: 'supported', when: ['semantic-drift-blocked', 'semantic-post-entry-drift'],
    text: 'The semantic guard recorded an incompatible control or a post-entry change.',
    recovery: 'Review the field contract and compare the new control meaning before preparing again.' },
  { code: 'semantic-review', level: 'gap', when: ['semantic-review-required'],
    text: 'The semantic guard required independent review of the field meaning.',
    recovery: 'Resolve the field meaning with an authorized reviewer and use an exact current attestation.' },
  { code: 'authentication', level: 'supported', when: ['byoa-auth-required'],
    text: 'The workflow reported that the authorized browser session requires authentication.',
    recovery: 'Reauthenticate the required role and verify the account and tenant markers.' },
  { code: 'selector', level: 'observed', when: ['conventional-failure'],
    text: 'Conventional resolution failed to identify an editable control.',
    recovery: 'Compare the current control with the qualified workflow and the mapping history.' },
  { code: 'stale-mapping', level: 'observed', when: ['mapping-quarantined'],
    text: 'A mapping was quarantined after it failed current checks.',
    recovery: 'Review the exact mapping revision and revalidate dependent preparations.' },
  { code: 'interruption', level: 'observed', when: ['restart-interruption'],
    text: 'The saved execution was interrupted by a restart.',
    recovery: 'Review the last durable phase and reservation before taking further action.' },
  { code: 'response-lost', level: 'observed', when: ['posting-response-lost', 'visual-post-response-uncertain', 'asset-post-response-uncertain'],
    text: 'The executor recorded an incomplete posting response. The transport and the stored outcome require separate evidence.',
    recovery: 'Read the existing reservation and verify the original attempt independently before considering any action.' },
  { code: 'canonical-mismatch', level: 'observed', when: ['record-verification-failed', 'visual-record-verification-failed'],
    text: 'Independent verification did not establish an exact match to the approved operation.',
    recovery: 'Compare the approved operation and original reader evidence. Ask the owner to review the record and its audit trail.' },
  { code: 'submission-rejected', level: 'observed', when: ['posting-rejected', 'submission-rejected'],
    text: 'The application or pre-release validation rejected the submission.',
    recovery: 'Review the saved boundary checks and revalidate the draft before asking for a new decision.' },
  { code: 'extraction-failed', level: 'observed', when: ['document-extraction-failed', 'extraction-failed'],
    text: 'Extraction did not produce a usable result for this execution.',
    recovery: 'Compare the selected extraction configuration, document evidence and required-field validation.' },
] as const;
export type Finding = { id: string; level: 'observed' | 'supported' | 'hypothesis' | 'gap';
  text: string; evidence: string[]; recovery: string };

export function diagnose(execution: HistoryEvidence): Finding[] {
  const report: Finding[] = [];
  for (const rule of faultRules) {
    const relevant = execution.entries.filter(entry => rule.when.some(kind => kind === entry.kind || kind === entry.data.reason));
    if (relevant.length || execution.legacyKinds.some(kind => rule.when.some(expected => kind === expected))) {
      report.push({ id: rule.code, level: rule.level, text: rule.text, recovery: rule.recovery,
        evidence: relevant.length ? relevant.map(entry => `event:${entry.id}`) : [`history:${execution.id}`] });
    }
  }
  if (execution.extractionIssues.length) {
    const corrected = execution.extractionIssues.some(field => field.status === 'user-corrected');
    report.push({ id: 'extraction', level: 'observed', evidence: [`history:${execution.id}`],
      text: corrected ? 'The extraction review includes a corrected field.' : 'Extraction review recorded missing or conflicting field evidence.',
      recovery: 'Compare the extraction configuration with the independently reviewed source and field bindings.' });
  }
  if (execution.status === 'submission-unknown') {
    report.push({ id: 'uncertain-submission', level: 'gap', evidence: [`history:${execution.id}`],
      text: 'The authoritative outcome remains uncertain. No causal conclusion follows from the submission status.',
      recovery: 'Inspect the durable reservation and independent readback. Escalate the outcome for human review.' });
  }
  if (execution.original && !execution.original.complete) {
    report.push({ id: 'reader', level: 'gap', evidence: [`history:${execution.id}`],
      text: 'The stored independent reader observation does not establish complete verification.',
      recovery: 'Verify exact reader identity, record ID and field coverage before making any record-level claim.' });
  }
  if (!report.some(item => item.level === 'supported')) {
    report.push({ id: 'cause-unknown', level: 'gap', evidence: [`history:${execution.id}`],
      text: 'Available evidence does not establish an underlying cause.',
      recovery: 'Collect the relevant source, configuration and independent reader evidence before choosing a correction.' });
  }
  return report;
}

export function compareRecord(approved?: Values, original?: Observation, current?: Observation, intended?: Values, reviewed?: Values) {
  const comparableApproved = (approved && current?.normalizedApproved) ?? approved;
  const historic = compareValues(intended ?? original?.normalizedApproved ?? approved, original?.complete ? original.values : undefined);
  const observed = compareValues(intended ?? comparableApproved, current?.complete ? current.values : undefined);
  const differentIdentity = Boolean(original && current && original.recordId !== current.recordId);
  const change = compareValues(original?.complete && !differentIdentity ? original.values : undefined, current?.complete ? current.values : undefined);
  const attributed = current?.verifiedEdits?.filter(edit => change.differences.includes(edit.field)) ?? [];
  const unattributedFields = change.differences.filter(field => !attributed.some(item => item.field === field));
  const states = [
    ...(!historic.complete ? ['missing historical evidence'] : []),
    ...(differentIdentity ? ['historical record identity differs'] : []),
    ...(current && !current.complete ? ['inaccessible record'] : []),
    ...(current?.complete && !observed.complete ? ['incomplete comparison'] : []),
    ...(historic.complete && historic.differences.length ? ['original discrepancy'] : []),
    ...(observed.complete ? [observed.differences.length ? 'confirmed discrepancy' : 'confirmed matching'] : []),
    ...(change.complete && change.differences.length ? ['changed since execution'] : []),
    ...(current?.laterEditVerified && change.complete && change.differences.length ? ['verified subsequent change'] : []),
    ...(historic.differences.length || (observed.differences.length && !current?.laterEditVerified) ||
      (current?.verifiedEdits && unattributedFields.length) ? ['unresolved historical causation'] : []),
  ];
  return { states, expectedSource: intended ? 'independent intent' : approved ? 'approved' : 'unavailable',
    approved, intended, reviewed, original, current, historicalDifferences: historic.differences, currentDifferences: observed.differences,
    changedFields: change.differences, laterEditVerified: current?.laterEditVerified === true, attributed, unattributedFields };
}

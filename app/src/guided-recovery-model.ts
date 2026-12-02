import { z } from 'zod';
import { extractionNormalizations, type ExtractionNormalization } from './authoring-model.ts';
import type { RecoveryChange } from './investigation-recovery.ts';

export const guidedRecoveryKindSchema = z.enum([
  'extraction-normalization',
  'extraction-binding',
  'workflow-binding',
  'semantic-contract',
]);
export type GuidedRecoveryKind = z.infer<typeof guidedRecoveryKindSchema>;

export const expectationOriginSchema = z.enum([
  'system-suggestion',
  'ai-generated',
  'human-confirmed',
  'independent-supplied',
]);
export type ExpectationOrigin = z.infer<typeof expectationOriginSchema>;

export const replayRoleSchema = z.enum(['original', 'control', 'missing', 'ambiguous', 'safety']);
export type ReplayRole = z.infer<typeof replayRoleSchema>;

export const replayStopStageSchema = z.enum(['input', 'extraction', 'semantic', 'surface']);
export type ReplayStopStage = z.infer<typeof replayStopStageSchema>;

const safeKey = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/)
  .refine(k => !Object.hasOwn(Object.prototype, k));

const shortText = z.string().max(220);

export const guidedReplayControlSchema = z.strictObject({
  label: shortText,
  ariaLabel: shortText.optional(),
  help: shortText.optional(),
  group: shortText.optional(),
  nativeTag: z.enum(['input', 'select', 'textarea']),
  nativeType: z.enum(['text', 'email', 'tel', 'number', 'date', 'checkbox', 'select-one', 'textarea']),
  options: z.array(z.strictObject({ value: shortText, label: shortText })).max(24).optional(),
});
export type GuidedReplayControl = z.infer<typeof guidedReplayControlSchema>;

export const guidedReplayExpectedOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('prepared'),
    fields: z.record(safeKey, shortText),
  }),
  z.strictObject({
    outcome: z.literal('stopped'),
    stage: replayStopStageSchema,
    forbidWrites: z.array(safeKey).max(40).optional(),
  }),
]);
export type GuidedReplayExpectedOutcome = z.infer<typeof guidedReplayExpectedOutcomeSchema>;

export const guidedReplayScenarioInputSchema = z.strictObject({
  id: safeKey,
  title: z.string().trim().min(1).max(120),
  role: replayRoleSchema,
  inputs: z.record(safeKey, shortText),
  controls: z.record(safeKey, guidedReplayControlSchema),
  documentLines: z.array(shortText).min(1).max(24).optional(),
  documentExtractedValues: z.record(safeKey, shortText).optional(),
  revisedExtractedValues: z.record(safeKey, shortText).optional(),
  /** Optional expectation — omitted when user has not yet provided or confirmed an expected outcome. */
  expectation: guidedReplayExpectedOutcomeSchema.optional(),
  /** Explicit provenance of the expected outcome. System/AI origins are blocked from grading. */
  expectationOrigin: expectationOriginSchema.optional(),
  /** Optional label identifying the independent or verified source (e.g., "Verified run abc12345"). */
  expectationSourceLabel: z.string().trim().max(160).optional(),
  /** Explicitly flag if an adviser generated this expectation (always blocked from grading). */
  generatedByAdviser: z.boolean().optional(),
});
export type GuidedReplayScenarioInput = z.infer<typeof guidedReplayScenarioInputSchema>;

export const guidedReplayRequestSchema = z.strictObject({
  authorized: z.boolean().default(false),
  proposalOrigin: z.enum(['human', 'system-suggestion', 'injected-adviser', 'live-adviser']).default('human'),
  scenarios: z.array(guidedReplayScenarioInputSchema).max(12),
});
export type GuidedReplayRequest = z.infer<typeof guidedReplayRequestSchema>;

export const guidedRecoveryAdviserResponseSchema = z.strictObject({
  abstained: z.boolean().optional(),
  rationale: z.string().trim().min(1).max(320),
  change: z.unknown().nullable().optional(),
  /** Advisers must NEVER supply grading expectations; if present, rejected by anti-self-grading validator. */
  expectedOutcomes: z.never().optional(),
  oracle: z.never().optional(),
});

export type GuidedRecoverySuggestion = {
  origin: 'system-suggestion' | 'injected-adviser' | 'live-adviser';
  label: string;
  rationale: string;
  change: RecoveryChange;
  preview: GuidedRecoveryPreview;
  disclaimer: string;
};

export type GuidedRecoveryPreview = {
  kind: GuidedRecoveryKind;
  kindLabel: string;
  fieldKey: string;
  fieldLabel: string;
  beforeSummary: string;
  afterSummary: string;
  beforeDetails: string[];
  afterDetails: string[];
  supportingEvidence: string[];
  expectedEffect: string;
  affectedWorkflows: Array<{ id: string; name: string; version: number; relation: string }>;
  remainingUncertainty: string[];
  baseHash: string;
  proposedHash: string;
  change: RecoveryChange;
};

export type ReusableControlTemplate = {
  id: string;
  runId: string;
  label: string;
  filename: string;
  verifiedAt: string;
  inputs: Record<string, string>;
  expectedFields: Record<string, string>;
  expectationOrigin: 'independent-supplied';
  expectationSourceLabel: string;
};

export type GuidedRecoveryWorkflowContext = {
  caseId: string;
  runId: string;
  workflowId: string;
  workflowName: string;
  workflowVersion: number;
  target: string;
  canValidate: boolean;
  canReplay: boolean;
  replayConsumed: boolean;
  fields: Array<{
    key: string;
    label: string;
    type: string;
    required: boolean;
    options?: readonly string[];
  }>;
  extractionEnabled: boolean;
  extractionFields: Array<{
    fieldKey: string;
    label: string;
    source: 'document' | 'manual';
    meaning: string;
    aliases: string[];
    normalization: ExtractionNormalization[];
    allowedNormalizations: readonly ExtractionNormalization[];
  }>;
  workflowActions: Array<{
    actionIndex: number;
    op: string;
    control: string;
    label: string;
    currentInputKey?: string;
    currentFixedValue?: string;
  }>;
  semanticEnabled: boolean;
  semanticContracts: Array<{
    fieldKey: string;
    businessName: string;
    meaning: string;
    expectedRole: string;
    expectedControlType: string;
    bindingKind: string;
    authorizedAliases: string[];
    forbiddenConcepts: string[];
  }>;
  defaultControls: Record<string, GuidedReplayControl>;
  anchorInputs: Record<string, string>;
  reusableControls: ReusableControlTemplate[];
  affectedWorkflows: Array<{ id: string; name: string; version: number; relation: string }>;
  activePreview?: GuidedRecoveryPreview;
  adviserStatus: {
    available: boolean;
    source: 'injected' | 'gemini' | null;
    label: string;
    blockedReason?: string;
  };
  savedReplayView?: GuidedReplayOutcomeView;
};

export type ReplayReadinessCheck = {
  status: 'ready' | 'incomplete' | 'self-grading-blocked';
  message: string;
  missingItems: string[];
  blockedScenarios: Array<{ id: string; reason: string }>;
  counts: {
    totalScenarios: number;
    humanConfirmed: number;
    independentSupplied: number;
    systemOrAiBlocked: number;
    missingExpectation: number;
  };
};

export type GuidedReplayOutcomeView = {
  validationStatus: 'complete' | 'incomplete';
  safetyBoundaryNotice: string;
  /** Category 1: System- or adviser-generated suggestions (never used to grade). */
  systemSuggestions: Array<{
    origin: string;
    label: string;
    summary: string;
  }>;
  /** Category 2: Human-confirmed expected outcomes. */
  humanConfirmedExpectations: Array<{
    scenarioId: string;
    title: string;
    role: ReplayRole;
    summary: string;
    sourceLabel: string;
  }>;
  /** Category 3: Independently supplied test expectations. */
  independentExpectations: Array<{
    scenarioId: string;
    title: string;
    role: ReplayRole;
    summary: string;
    sourceLabel: string;
  }>;
  /** Category 4: Actual disposable replay results. */
  actualReplayResults: {
    executed: boolean;
    fixtureHash?: string;
    oracleHash?: string;
    usesRevisedInjectedResponse?: boolean;
    allProposedPassed: boolean;
    scenarios: Array<{
      id: string;
      title: string;
      role: ReplayRole;
      expectationOrigin: 'human-confirmed' | 'independent-supplied';
      baselinePassed: boolean;
      proposedPassed: boolean;
      beforeOutcome: string;
      afterOutcome: string;
      summary: string;
    }>;
  };
  missingItems: string[];
};

export const NORMALIZATION_PLAIN_LABELS: Record<ExtractionNormalization, string> = {
  trim: 'Trim extra spaces',
  uppercase: 'Convert to UPPERCASE',
  lowercase: 'Convert to lowercase',
  'iso-date': 'Format as YYYY-MM-DD date',
  'decimal-2': 'Format to 2 decimal places',
  'strip-currency': 'Remove currency prefix',
  'preserve-identifier': 'Preserve original identifier characters & leading zeros',
};

export const RECOVERY_KIND_LABELS: Record<GuidedRecoveryKind, string> = {
  'extraction-normalization': 'Document formatting rule',
  'extraction-binding': 'Document field meaning & labels',
  'workflow-binding': 'Workflow form-field mapping',
  'semantic-contract': 'Field-meaning protection contract',
};

export const REPLAY_ROLE_LABELS: Record<ReplayRole, { title: string; description: string }> = {
  original: {
    title: 'Original problem case',
    description: 'Represents the failing or mismatched scenario that this correction aims to fix.',
  },
  control: {
    title: 'Prior working control',
    description: 'A previously working case confirming this fix does not break normal records.',
  },
  missing: {
    title: 'Missing required value',
    description: 'Confirms FormPilot still stops safely when a required value is absent.',
  },
  ambiguous: {
    title: 'Ambiguous or conflicting label',
    description: 'Confirms FormPilot still stops safely when target field meaning is unclear.',
  },
  safety: {
    title: 'Safety guard check',
    description: 'Confirms fabricated values or forbidden field meanings are still blocked.',
  },
};

export function describeNormalizationsPlain(fieldLabel: string, norms: readonly ExtractionNormalization[]): string {
  if (!norms.length) return `Preserve original ${fieldLabel.toLowerCase()} as read`;
  const parts: string[] = [];
  if (norms.includes('lowercase')) parts.push(`Convert ${fieldLabel.toLowerCase()} to lowercase`);
  else if (norms.includes('uppercase')) parts.push(`Convert ${fieldLabel.toLowerCase()} to uppercase`);
  else if (norms.includes('preserve-identifier')) parts.push(`Preserve original ${fieldLabel.toLowerCase()}`);

  if (norms.includes('iso-date')) parts.push(`format ${fieldLabel.toLowerCase()} as YYYY-MM-DD`);
  if (norms.includes('decimal-2')) parts.push(`format ${fieldLabel.toLowerCase()} to 2 decimal places`);
  if (norms.includes('strip-currency')) parts.push('strip currency prefix');
  if (norms.includes('trim') && parts.length === 0) parts.push(`Preserve original ${fieldLabel.toLowerCase()} (trim extra spaces)`);
  else if (norms.includes('trim')) parts.push('trim extra spaces');
  return parts.join(', ');
}

export const guidedExtractionNormalizationSchema = z.strictObject({
  kind: z.literal('extraction-normalization'),
  field: z.string().min(1).max(100),
  normalization: z.array(z.enum(extractionNormalizations)).max(8),
});

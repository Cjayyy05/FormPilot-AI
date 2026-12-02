import { z } from 'zod';
import type { Dependency, ScopedExecution } from './investigation-evidence.ts';

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
export const guidedDependencySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workflow'), hash: sha256Hex }),
  z.strictObject({ kind: z.literal('extraction'), hash: sha256Hex }),
  z.strictObject({ kind: z.literal('semantic'), hash: sha256Hex }),
  z.strictObject({ kind: z.literal('mapping'), scopeHash: sha256Hex, field: z.string().min(1).max(100), version: z.number().int().positive() }),
]);

export const guidedInvestigationModeSchema = z.enum(['B1', 'B2']);
export type GuidedInvestigationMode = z.infer<typeof guidedInvestigationModeSchema>;

export const guidedQuestionTemplates = [
  {
    id: 'why-failed',
    label: 'Why did this invoice fail?',
    question: 'Why did this invoice fail?',
    intent: 'failure-cause',
  },
  {
    id: 'other-records',
    label: 'Did any other invoices have the same problem?',
    question: 'Did any other invoices have the same problem?',
    intent: 'cohort-impact',
  },
  {
    id: 'wrong-field',
    label: 'Why is the supplier name incorrect?',
    question: 'Why is the supplier name incorrect?',
    intent: 'field-discrepancy',
  },
  {
    id: 'next-steps',
    label: 'What should I do next?',
    question: 'What should I do next?',
    intent: 'next-steps',
  },
] as const;

export type GuidedQuestionIntent = 'failure-cause' | 'cohort-impact' | 'field-discrepancy' | 'next-steps' | 'general';

export const guidedScopeAnalyzeRequestSchema = z.strictObject({
  runId: z.uuid(),
  question: z.string().trim().max(800),
});
export type GuidedScopeAnalyzeRequest = z.infer<typeof guidedScopeAnalyzeRequestSchema>;

export const guidedInvestigationStartRequestSchema = z.strictObject({
  runId: z.uuid(),
  question: z.string().trim().max(800),
  mode: guidedInvestigationModeSchema.default('B1'),
  dependency: guidedDependencySchema.optional(),
  allowRead: z.boolean().default(false),
});
export type GuidedInvestigationStartRequest = z.infer<typeof guidedInvestigationStartRequestSchema>;

export type GuidedScopeCandidate = {
  id: string;
  label: string;
  plainDescription: string;
  dependency?: Dependency;
  recommended: boolean;
};

export type GuidedScopeAnalysis = {
  runId: string;
  executionLabel: string;
  executionStatus: string;
  authorizedScope: {
    target: string;
    targetDisplayName: string;
    tenant: string;
    recordType: string;
    profileId: string | null;
    profileRevision: number | null;
  };
  intent: GuidedQuestionIntent;
  matchedFields: string[];
  suggestedMode: GuidedInvestigationMode;
  suggestedDependency?: Dependency;
  suggestedScopeLabel: string;
  needsClarification: boolean;
  clarificationPrompt?: string;
  clarificationOptions: GuidedScopeCandidate[];
  crossScopeRefusal?: {
    requested: string;
    reason: string;
    enforcedBoundary: string;
  };
  untrustedInputNotice?: string;
  readOption: {
    available: boolean;
    defaultEnabled: false;
    maxReads: number;
    label: string;
  };
  interpretationOption: {
    available: boolean;
    source: 'injected' | 'gemini' | null;
    label: string;
    blockedReason?: string;
  };
};

export type BusinessEvidencePoint = {
  id: string;
  summary: string;
  certainty: 'verified' | 'observed' | 'hypothesis' | 'gap';
  evidenceRefs: string[];
};

export type BusinessDamageRecordItem = {
  key: string;
  recordId?: string;
  runIds: string[];
  dependency: 'applied' | 'potential';
  headline: string;
  detail: string;
  changedFields: string[];
  differingFields: string[];
  laterEditVerified: boolean;
  conflictingHistory: boolean;
  causationWarning?: string;
};

export type BusinessAffectedRecordsSummary = {
  inspected: boolean;
  scannedExecutions: number;
  truncated: boolean;
  totals: {
    identifiedRecords: number;
    confirmedMatches: number;
    confirmedDiscrepancies: number;
    potentialExposure: number;
    unavailableRecords: number;
    subsequentChanges: number;
  };
  confirmedDiscrepancies: BusinessDamageRecordItem[];
  potentialExposure: BusinessDamageRecordItem[];
  unavailableRecords: BusinessDamageRecordItem[];
  subsequentChanges: BusinessDamageRecordItem[];
  confirmedMatches: BusinessDamageRecordItem[];
  causationBoundaryNote: string;
};

export type BusinessNextStep = {
  id: string;
  title: string;
  detail: string;
  actionKind: 'open-execution' | 'review-records' | 'guided-recovery' | 'manual-check';
  runId?: string;
};

export type GuidedBusinessReport = {
  caseId: string;
  state: 'review' | 'running' | 'complete' | 'cancelled' | 'interrupted' | 'failed';
  mode: 'B1' | 'B2' | 'B3';
  interpretationBadge: {
    kind: 'deterministic-only' | 'offline-injected-b2' | 'live-gemini-b2' | 'engineering-b3';
    label: string;
    disclaimer: string;
  };
  scopeSummary: {
    runId: string;
    targetDisplayName: string;
    tenant: string;
    recordType: string;
    scopeLabel: string;
    readAuthorized: boolean;
  };
  whatHappened: {
    headline: string;
    narrative: string;
    interpretationNote?: string;
    competingHypotheses: Array<{
      cause: string;
      label: string;
      supportingCount: number;
      conflictingCount: number;
      evidenceRefs: string[];
    }>;
  };
  whatIsKnown: BusinessEvidencePoint[];
  whatRemainsUncertain: BusinessEvidencePoint[];
  affectedRecords: BusinessAffectedRecordsSummary;
  recommendedNextSteps: BusinessNextStep[];
  technicalDetails: {
    dependency?: Dependency;
    evidenceQuality?: string;
    evidenceRefs: string[];
    modelSource: 'deterministic' | 'injected' | 'gemini';
    modelAttempts: number;
    toolCalls: number;
    readersUsed: number;
    localRecordsScanned: number;
    estimatedCostUsd: string;
    durationSeconds?: number;
    error?: string;
  };
};

export function targetDisplayName(scope: ScopedExecution, workflowTargetName?: string): string {
  if (workflowTargetName) return workflowTargetName;
  switch (scope.target) {
    case 'simulated-erp':
      return 'Simulated ERP';
    case 'simulated-canvas':
      return 'Visual Invoice Canvas';
    case 'snipe-it':
      return 'Snipe-IT';
    case 'espocrm':
      return 'EspoCRM';
    case 'byoa':
      return scope.profileId ? `Connected App (${scope.profileId})` : 'Connected Application';
    default:
      return scope.target;
  }
}

export function plainDependencyLabel(dependency: Dependency): string {
  switch (dependency.kind) {
    case 'workflow':
      return `Same workflow version (${dependency.hash.slice(0, 8)})`;
    case 'extraction':
      return `Same document reading rules (${dependency.hash.slice(0, 8)})`;
    case 'semantic':
      return `Same field-meaning protection rules (${dependency.hash.slice(0, 8)})`;
    case 'mapping':
      return `Same learned "${dependency.field}" field locator (v${dependency.version})`;
  }
}

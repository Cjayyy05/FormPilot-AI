import { z } from 'zod';
import { assuranceRequestSchema, type ByoaAssurance, type ExecutionEnvironment } from './byoa-assurance.ts';
import { digest } from './invoice.ts';
import type { InputField } from './workflows.ts';

export const CONTRACT_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_POLICY_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// 1. Application, Session & Navigation Policy Contracts (shared by 5L & 5M)
// ---------------------------------------------------------------------------

export const supportTiers = [
  'draft-only',
  'preparation-only',
  'verified-submission-eligible',
] as const;
export type SupportTier = (typeof supportTiers)[number];

export const deploymentModes = ['loopback-lab', 'hosted-https', 'attended-https'] as const;
export type DeploymentMode = (typeof deploymentModes)[number];

export const requestClasses = [
  'static-resource',
  'auth',
  'read-navigation',
  'read-query',
  'transient-prepare',
  'consequential-write',
] as const;
export type RequestClass = (typeof requestClasses)[number];

export const routePolicySchema = z.strictObject({
  id: z.string().trim().min(1).max(60),
  pathPattern: z.string().trim().min(1).max(200),
  methods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])).min(1).max(6),
  requestClass: z.enum(requestClasses),
  allowQuery: z.boolean().optional(),
  resourceTypes: z.array(z.enum(['document', 'fetch', 'xhr', 'stylesheet', 'image', 'font', 'script', 'media', 'other'])).min(1).max(9).optional(),
  allowRedirectTo: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
  purpose: z.enum(['operator', 'reader', 'both']).default('both'),
});
export type RoutePolicy = z.infer<typeof routePolicySchema>;

export const pageLandmarkSchema = z.strictObject({
  pageId: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(100),
  pathPattern: z.string().trim().min(1).max(200),
  titleIncludes: z.string().trim().max(120).optional(),
  requiredSelectors: z.array(z.string().trim().min(1).max(160)).max(8).default([]),
  forbiddenSelectors: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
  formSelector: z.string().trim().min(1).max(160).optional(),
});
export type PageLandmark = z.infer<typeof pageLandmarkSchema>;

export const tenantMarkerSchema = z.strictObject({
  expectedTenant: z.string().trim().min(1).max(120),
  selector: z.string().trim().min(1).max(160).optional(),
  exactText: z.string().trim().min(1).max(160).optional(),
  titleIncludes: z.string().trim().min(1).max(120).optional(),
  urlPrefix: z.string().trim().min(1).max(200).optional(),
});
export type TenantMarker = z.infer<typeof tenantMarkerSchema>;

export const roleDescriptorSchema = z.strictObject({
  roleName: z.string().trim().min(1).max(80),
  accountMarkerSelector: z.string().trim().min(1).max(160).optional(),
  accountMarkerByText: z.boolean().optional(),
  expectedAccountText: z.string().trim().min(1).max(120).optional(),
  canWrite: z.boolean(),
});
export type RoleDescriptor = z.infer<typeof roleDescriptorSchema>;

export const applicationProfileSchema = z.strictObject({
  schemaVersion: z.literal(CONTRACT_SCHEMA_VERSION).default(CONTRACT_SCHEMA_VERSION),
  id: z.string().trim().min(1).max(80),
  revision: z.int().positive().default(1),
  displayName: z.string().trim().min(1).max(120),
  deploymentMode: z.enum(deploymentModes),
  origins: z.array(z.string().trim().min(1).max(200)).min(1).max(4),
  staticAssetOrigins: z.array(z.string().trim().min(1).max(200)).max(4).optional(),
  allowedRoutes: z.array(routePolicySchema).min(1).max(40),
  tenantMarker: tenantMarkerSchema,
  pageLandmarks: z.array(pageLandmarkSchema).min(1).max(20),
  operatorRole: roleDescriptorSchema,
  readerRole: roleDescriptorSchema.optional(),
  supportTier: z.enum(supportTiers),
  qualificationStatus: z.enum(['unqualified', 'offline-qualified', 'hosted-qualified', 'revoked']).default('unqualified'),
  qualificationNotes: z.string().trim().max(400).optional(),
  allowThirdPartyScripts: z.literal(false).default(false),
  blockServiceWorkers: z.literal(true).default(true),
  blockWebSockets: z.literal(true).default(true),
  blockCrossOriginFrames: z.literal(true).default(true),
  revokedAt: z.string().nullable().optional(),
  policyHash: z.string().optional(),
});
export type ApplicationProfileContract = z.infer<typeof applicationProfileSchema>;

export type SessionIdentityContract = {
  profileId: string;
  profileRevision: number;
  purpose: 'operator' | 'reader' | 'recorder';
  origin: string;
  tenant: string;
  roleName: string;
  accountLabel?: string;
  authenticatedAt: string;
  lastVerifiedAt: string;
  status: 'disconnected' | 'authenticating' | 'authenticated' | 'expired' | 'revoked';
};

// ---------------------------------------------------------------------------
// 2. Semantic Field Contracts (Stage 5L core, reused by Stage 5M)
// ---------------------------------------------------------------------------

export const semanticRoles = [
  'textbox',
  'textarea',
  'spinbutton',
  'combobox',
  'checkbox',
  'date',
] as const;
export type SemanticRole = (typeof semanticRoles)[number];

export const semanticControlTypes = [
  'text',
  'textarea',
  'number',
  'date',
  'select',
  'checkbox',
  'email',
  'tel',
] as const;
export type SemanticControlType = (typeof semanticControlTypes)[number];

export const unitDimensions = [
  'mass',
  'length',
  'volume',
  'count',
  'time',
  'area',
  'percentage',
  'other',
] as const;
export type UnitDimension = (typeof unitDimensions)[number];

export const dateRoles = [
  'issue',
  'billing',
  'due',
  'payment',
  'delivery',
  'created',
  'generic',
] as const;
export type DateRole = (typeof dateRoles)[number];

export const dateInputFormats = [
  'ISO',
  'YYYY-MM-DD',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'native-date',
] as const;
export type DateInputFormat = (typeof dateInputFormats)[number];

export const requiredEvidenceKinds = [
  'label',
  'currency',
  'unit',
  'dateFormat',
  'group',
  'options',
] as const;
export type RequiredEvidenceKind = (typeof requiredEvidenceKinds)[number];

export const currencyConstraintSchema = z.strictObject({
  code: z.string().trim().min(3).max(5).regex(/^[A-Z]{3}$/),
  precision: z.int().min(0).max(4).default(2),
  allowSymbolOnly: z.boolean().optional(),
  linkedCurrencyControl: z.string().trim().max(40).optional(),
});
export type CurrencyConstraint = z.infer<typeof currencyConstraintSchema>;

export const unitConstraintSchema = z.strictObject({
  code: z.string().trim().min(1).max(20),
  dimension: z.enum(unitDimensions),
  allowedRepresentations: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
});
export type UnitConstraint = z.infer<typeof unitConstraintSchema>;

export const dateConstraintSchema = z.strictObject({
  role: z.enum(dateRoles),
  inputFormat: z.enum(dateInputFormats),
  nativeIso: z.boolean().optional(),
});
export type DateConstraint = z.infer<typeof dateConstraintSchema>;

export const numericConstraintSchema = z.strictObject({
  decimalSeparator: z.enum(['.', ',']).default('.'),
  groupSeparator: z.enum([',', '.', ' ', '']).optional(),
  precision: z.int().min(0).max(6).optional(),
  locale: z.string().trim().max(24).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export type NumericConstraint = z.infer<typeof numericConstraintSchema>;

export const optionSemanticSchema = z.strictObject({
  value: z.string().trim().max(120),
  label: z.string().trim().min(1).max(120),
  aliases: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
  meaning: z.string().trim().max(200).optional(),
});
export type OptionSemantic = z.infer<typeof optionSemanticSchema>;

export const checkboxSemanticSchema = z.strictObject({
  checkedMeaning: z.string().trim().min(1).max(160),
  uncheckedMeaning: z.string().trim().min(1).max(160),
  requireExplicitState: z.boolean().default(true),
});
export type CheckboxSemantic = z.infer<typeof checkboxSemanticSchema>;

export const groupContextConstraintSchema = z.strictObject({
  requiredGroup: z.string().trim().max(100).optional(),
  allowedGroups: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
  forbiddenGroups: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
  pageLandmark: z.string().trim().max(100).optional(),
});
export type GroupContextConstraint = z.infer<typeof groupContextConstraintSchema>;

export const semanticFieldContractSchema = z.strictObject({
  fieldKey: z.string().trim().min(1).max(60),
  businessName: z.string().trim().min(1).max(100),
  meaning: z.string().trim().min(1).max(320),
  expectedRole: z.enum(semanticRoles),
  expectedControlType: z.enum(semanticControlTypes),
  bindingKind: z.enum(['document', 'manual', 'fixed']).default('document'),
  authorizedAliases: z.array(z.string().trim().min(1).max(80)).max(16).default([]),
  forbiddenConcepts: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  currency: currencyConstraintSchema.optional(),
  unit: unitConstraintSchema.optional(),
  dateContract: dateConstraintSchema.optional(),
  numericContract: numericConstraintSchema.optional(),
  allowedValues: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  optionSemantics: z.array(optionSemanticSchema).max(30).optional(),
  checkboxSemantics: checkboxSemanticSchema.optional(),
  groupContext: groupContextConstraintSchema.optional(),
  requiredEvidence: z.array(z.enum(requiredEvidenceKinds)).max(6).optional(),
  locale: z.string().trim().max(24).optional(),
});
export type SemanticFieldContract = z.infer<typeof semanticFieldContractSchema>;

export const semanticPolicyConfigSchema = z.strictObject({
  schemaVersion: z.literal(CONTRACT_SCHEMA_VERSION).default(CONTRACT_SCHEMA_VERSION),
  policyVersion: z.literal(SEMANTIC_POLICY_VERSION).default(SEMANTIC_POLICY_VERSION),
  enabled: z.boolean(),
  defaultLocale: z.string().trim().max(24).optional(),
  fields: z.array(semanticFieldContractSchema).max(24),
});
export type SemanticPolicyConfig = z.infer<typeof semanticPolicyConfigSchema>;

export type WorkflowProtectionStatus = 'legacy-unprotected' | 'semantic-protected';

export function workflowProtectionStatus(
  semanticPolicy?: SemanticPolicyConfig,
): WorkflowProtectionStatus {
  if (semanticPolicy?.enabled && semanticPolicy.fields.length > 0) {
    return 'semantic-protected';
  }
  return 'legacy-unprotected';
}

export function semanticContractHash(contract: SemanticFieldContract): string {
  return digest({ schemaVersion: CONTRACT_SCHEMA_VERSION, contract });
}

export function semanticPolicyHash(policy: SemanticPolicyConfig): string {
  return digest({ schemaVersion: CONTRACT_SCHEMA_VERSION, policy });
}

// ---------------------------------------------------------------------------
// 3. Prepared Evidence, Verification & Consequential Submission Contracts
// ---------------------------------------------------------------------------

export const duplicateLookupContractSchema = z.strictObject({
  routeId: z.string().trim().min(1).max(60),
  searchPath: z.string().trim().min(1).max(200),
  searchInputSelector: z.string().trim().min(1).max(160).optional(),
  searchSubmitSelector: z.string().trim().min(1).max(160).optional(),
  queryParamName: z.string().trim().min(1).max(60).optional(),
  asyncSearch: z.strictObject({
    requestPath: z.string().trim().regex(/^\/[A-Za-z0-9_.\/-]+$/).max(200),
    filterParameter: z.string().trim().min(1).max(60),
    filterField: z.string().trim().min(1).max(60),
    filterScope: z.string().trim().min(1).max(80).optional(),
    resultArrayPath: z.string().trim().regex(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*){0,3}$/).max(80),
    emptyArrayPath: z.string().trim().regex(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*){0,3}$/).max(80).optional(),
    emptyStateShowsZero: z.literal(true).optional(),
  }).optional(),
  businessKeyFields: z.array(z.string().trim().min(1).max(60)).min(1).max(4),
  resultRowSelector: z.string().trim().min(1).max(160),
  resultReadySelector: z.string().trim().min(1).max(160).optional(),
  resultKeyFields: z.array(z.strictObject({
    fieldKey: z.string().trim().min(1).max(60),
    selector: z.string().trim().min(1).max(160),
    normalization: z.enum(['trim', 'lowercase', 'uppercase']).default('trim'),
  })).min(1).max(4).optional(),
  loadingSelector: z.string().trim().min(1).max(160).optional(),
  errorSelector: z.string().trim().min(1).max(160).optional(),
  emptyStateSelector: z.string().trim().min(1).max(160).optional(),
  emptyStateText: z.string().trim().min(1).max(160).optional(),
  totalCountSelector: z.string().trim().min(1).max(160).optional(),
  paginationNextSelector: z.string().trim().min(1).max(160).optional(),
  maxPages: z.int().min(1).max(10).default(3),
  idLinkSelector: z.string().trim().min(1).max(160),
  idPattern: z.string().trim().min(1).max(160),
  completenessMode: z.enum(['exact-filter', 'bounded-enumeration']).default('exact-filter'),
});
export type DuplicateLookupContract = z.infer<typeof duplicateLookupContractSchema>;

export const detailVerificationFieldSchema = z.strictObject({
  fieldKey: z.string().trim().min(1).max(60),
  selector: z.string().trim().min(1).max(160),
  attribute: z.string().trim().max(60).optional(),
  textMode: z.literal('direct').optional(),
  booleanDisplay: z.strictObject({
    attribute: z.string().trim().min(1).max(60),
    checked: z.string().trim().min(1).max(80),
    unchecked: z.string().trim().min(1).max(80),
  }).refine(option => option.checked !== option.unchecked).optional(),
  normalization: z.enum(['trim', 'lowercase', 'uppercase', 'digits', 'decimal-2', 'iso-date', 'boolean']).optional(),
});
export type DetailVerificationField = z.infer<typeof detailVerificationFieldSchema>;

export const detailVerificationContractSchema = z.strictObject({
  detailPathTemplate: z.string().trim().min(1).max(200),
  idFromExactDetailUrl: z.literal(true).optional(),
  idLandmarkSelector: z.string().trim().min(1).max(160).optional(),
  attemptTokenSelector: z.string().trim().min(1).max(160).optional(),
  fields: z.array(detailVerificationFieldSchema).min(1).max(24),
  invariants: z.array(z.strictObject({
    label: z.string().trim().min(1).max(80),
    selector: z.string().trim().min(1).max(160),
    expectedText: z.string().trim().min(1).max(160),
    fromValue: z.literal(true).optional(),
  })).max(8).optional(),
});
export type DetailVerificationContract = z.infer<typeof detailVerificationContractSchema>;

export const consequentialBoundaryContractSchema = z.strictObject({
  actionName: z.string().trim().min(1).max(80),
  triggerSelector: z.string().trim().min(1).max(160),
  expectedMethod: z.enum(['POST', 'PUT']),
  expectedPathPattern: z.string().trim().min(1).max(200),
  payloadFormat: z.enum(['form-urlencoded', 'multipart-form', 'json']),
  fieldMappings: z.record(z.string().trim().min(1).max(80), z.string().trim().min(1).max(80)),
  fixedPayloadFields: z.record(z.string().trim().min(1).max(80), z.string().max(200)).optional(),
  booleanPayloadFields: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  allowedEphemeralFields: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  allowExtraFields: z.literal(false).default(false),
  allowRedirectsOnWrite: z.boolean().default(true),
  responseIdPattern: z.string().trim().max(160).optional(),
});
export type ConsequentialBoundaryContract = z.infer<typeof consequentialBoundaryContractSchema>;

export const verificationContractSchema = z.strictObject({
  schemaVersion: z.literal(CONTRACT_SCHEMA_VERSION).default(CONTRACT_SCHEMA_VERSION),
  mode: z.enum(['preparation-only', 'verified-submission']),
  assurance: assuranceRequestSchema.optional(),
  businessKeyFields: z.array(z.string().trim().min(1).max(60)).min(1).max(4),
  preparedEvidenceMode: z.enum(['held-request', 'review-screen', 'form-data']),
  consequentialBoundary: consequentialBoundaryContractSchema.optional(),
  duplicateLookup: duplicateLookupContractSchema.optional(),
  detailVerification: detailVerificationContractSchema.optional(),
});
export type VerificationContract = z.infer<typeof verificationContractSchema>;

export const byoaControlSpecSchema = z.strictObject({
  key: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(100),
  controlType: z.enum(['text', 'textarea', 'select', 'checkbox', 'date', 'number', 'email', 'tel']),
  selector: z.string().trim().min(1).max(200),
  pageId: z.string().trim().min(1).max(60),
  ids: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
  names: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
  aliases: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  options: z.array(z.strictObject({ value: z.string().max(120), label: z.string().min(1).max(120) })).max(30).optional(),
  required: z.boolean().optional(),
});
export type ByoaControlSpec = z.infer<typeof byoaControlSpecSchema>;

export const byoaDisclosureSpecSchema = z.strictObject({
  id: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(100),
  pageId: z.string().trim().min(1).max(60),
  selector: z.string().trim().min(1).max(200),
  expandedIndicatorSelector: z.string().trim().min(1).max(200).optional(),
});

export const byoaWorkflowConfigSchema = z.strictObject({
  recordType: z.string().trim().min(1).max(80),
  startPageId: z.string().trim().min(1).max(60),
  startPath: z.string().trim().min(1).max(200),
  formSelector: z.string().trim().min(1).max(200),
  candidateScopeSelector: z.string().trim().min(1).max(240).optional(),
  controls: z.array(byoaControlSpecSchema).min(1).max(24),
  disclosures: z.array(byoaDisclosureSpecSchema).max(8).optional(),
  contextualForm: z.lazy(() => byoaContextualFormSchema).optional(),
});
export type ByoaWorkflowConfig = z.infer<typeof byoaWorkflowConfigSchema>;

const observedControlSchema = z.strictObject({
  selector: z.string().trim().min(1).max(160),
  text: z.string().trim().min(1).max(120),
});
export const byoaContextStepSchema = z.strictObject({
  target: observedControlSchema,
  role: z.enum(['link', 'button', 'treeitem', 'anchor']),
  before: observedControlSchema,
  after: observedControlSchema,
});
export const byoaContextualFormSchema = z.strictObject({
  parent: byoaContextStepSchema,
  dialog: byoaContextStepSchema,
  dialogSelector: z.string().trim().min(1).max(160),
  submitSelector: z.string().trim().min(1).max(160),
});
export type ByoaContextualForm = z.infer<typeof byoaContextualFormSchema>;

export type PreparedFieldEvidenceRecord = {
  fieldKey: string;
  controlId: string;
  evidenceDigest: string;
  contractHash: string;
  outcome: 'unchanged-or-equivalent' | 'confirmed-attestation-reused';
  observedLabel: string;
  verifiedValue: string;
  checkedAt: string;
};

export type PreparedResultEnvelope = {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  version: number;
  profileId: string;
  profileRevision: number;
  tenant: string;
  workflowId: string;
  workflowVersion: number;
  definitionHash: string;
  semanticPolicyHash?: string;
  supportTier: SupportTier;
  approvalAvailable?: false;
  executionEnvironment?: ExecutionEnvironment;
  assurance?: ByoaAssurance;
  businessKey: string;
  canonicalPayload: Record<string, string>;
  heldRequestSummary?: {
    method: string;
    path: string;
    payloadFormat: string;
    payloadHash: string;
  };
  duplicateAbsentBeforeSave?: boolean;
  fieldEvidence: PreparedFieldEvidenceRecord[];
  hash: string;
  preparedAt: string;
};

// ---------------------------------------------------------------------------
// 4. Semantic Attestation & Review Scope Contracts
// ---------------------------------------------------------------------------

export type SemanticAttestationScope = {
  appId: string;
  tenant: string;
  workflowId: string;
  workflowVersion: number;
  contractHash: string;
  pageId: string;
  fieldKey: string;
  actionOp: string;
  locale: string;
  evidenceDigest: string;
};

export type SemanticAttestationRecord = {
  id: string;
  scope: SemanticAttestationScope;
  status: 'pending-verification' | 'verified' | 'quarantined' | 'revoked';
  policyVersion: number;
  reason: string;
  reviewer: string;
  sourceRunId: string;
  lastVerifiedRunId?: string;
  evidenceSummary: Record<string, unknown>;
  contractSummary: Record<string, unknown>;
  createdAt: string;
  verifiedAt?: string;
  quarantinedAt?: string;
  quarantineReason?: string;
};

export type SemanticReviewRecord = {
  id: string;
  runId: string;
  jobId?: string;
  fieldKey: string;
  pageId: string;
  actionOp: string;
  scope: SemanticAttestationScope;
  status: 'pending' | 'confirmed' | 'rejected' | 'expired' | 'superseded';
  outcome: 'explicit-incompatibility' | 'novel-potential-equivalence' | 'insufficient-or-conflicting';
  reasonCode: string;
  explanation: string;
  intended: {
    businessName: string;
    meaning: string;
    expectedRole: string;
    expectedControlType: string;
    constraints: Record<string, unknown>;
  };
  previousEvidence?: Record<string, unknown>;
  currentEvidence: Record<string, unknown>;
  differences: string[];
  adviserAssessment?: {
    source: 'injected' | 'gemini' | 'paused';
    outcome: 'equivalent' | 'incompatible' | 'insufficient_or_conflicting';
    reasonCode: string;
    evidenceIds: string[];
    summary: string;
    durationMs?: number;
  };
  reusableEligible: boolean;
  allowedNextAction:
    | 'confirm-equivalence-and-resume'
    | 'update-workflow-contract'
    | 'manual-investigation'
    | 'reprepare-after-drift';
  evidenceDigest: string;
  decidedBy?: string;
  decidedAt?: string;
  createdAt: string;
};

// ---------------------------------------------------------------------------
// 5. Legacy Compatibility Descriptors & Default Semantic Contracts
// ---------------------------------------------------------------------------

export function legacyApplicationProfile(target: string): ApplicationProfileContract {
  if (target === 'snipe-it') {
    return applicationProfileSchema.parse({
      id: 'legacy:snipe-it',
      revision: 1,
      displayName: 'Snipe-IT · Qualified Local Lab',
      deploymentMode: 'loopback-lab',
      origins: ['http://127.0.0.1:8187'],
      allowedRoutes: [
        { id: 'login', pathPattern: '/login', methods: ['GET', 'POST'], requestClass: 'auth', purpose: 'operator' },
        { id: 'create', pathPattern: '/hardware/create', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
        { id: 'save', pathPattern: '/hardware', methods: ['POST'], requestClass: 'consequential-write', purpose: 'operator' },
      ],
      tenantMarker: { expectedTenant: 'FormPilot Synthetic', titleIncludes: 'Create Asset' },
      pageLandmarks: [
        { pageId: 'asset-create', label: 'Create Asset', pathPattern: '/hardware/create', formSelector: 'form[action$="/hardware"]' },
      ],
      operatorRole: { roleName: 'fp-operator', canWrite: true },
      readerRole: { roleName: 'fp-verifier-token', canWrite: false },
      supportTier: 'verified-submission-eligible',
      qualificationStatus: 'offline-qualified',
      qualificationNotes: 'Legacy qualified Stage 5G–5K adapter preserved for compatibility.',
    });
  }
  if (target === 'espocrm') {
    return applicationProfileSchema.parse({
      id: 'legacy:espocrm',
      revision: 1,
      displayName: 'EspoCRM · Qualified Local Lead Lab',
      deploymentMode: 'loopback-lab',
      origins: ['http://127.0.0.1:8188'],
      allowedRoutes: [
        { id: 'root', pathPattern: '/', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
        { id: 'create', pathPattern: '/api/v1/Lead', methods: ['POST'], requestClass: 'consequential-write', purpose: 'operator' },
      ],
      tenantMarker: { expectedTenant: 'FormPilot Lead Lab', titleIncludes: 'FormPilot Lead Lab' },
      pageLandmarks: [
        { pageId: 'lead-create', label: 'Create Lead', pathPattern: '/', requiredSelectors: ['#main [data-action=save]'] },
      ],
      operatorRole: { roleName: 'fp-lead-operator', canWrite: true },
      readerRole: { roleName: 'fp-lead-reader', canWrite: false },
      supportTier: 'verified-submission-eligible',
      qualificationStatus: 'offline-qualified',
      qualificationNotes: 'Legacy qualified Stage 5J–5K adapter preserved for compatibility.',
    });
  }
  if (target === 'simulated-canvas') {
    return applicationProfileSchema.parse({
      id: 'legacy:simulated-canvas',
      revision: 1,
      displayName: 'Local Accounts Payable Desktop · Visual',
      deploymentMode: 'loopback-lab',
      origins: ['http://127.0.0.1'],
      allowedRoutes: [
        { id: 'canvas', pathPattern: '/canvas/*', methods: ['GET', 'POST'], requestClass: 'read-navigation', purpose: 'operator' },
      ],
      tenantMarker: { expectedTenant: 'FormPilot Visual Lab' },
      pageLandmarks: [
        { pageId: 'canvas-entry', label: 'Canvas Invoice', pathPattern: '/canvas/*' },
      ],
      operatorRole: { roleName: 'local-employee', canWrite: true },
      supportTier: 'verified-submission-eligible',
      qualificationStatus: 'offline-qualified',
      qualificationNotes: 'Preserved Stage 5F visual/canvas adapter with documented visual limitations.',
    });
  }
  return applicationProfileSchema.parse({
    id: 'legacy:simulated-erp',
    revision: 1,
    displayName: 'Local Simulated ERP · DOM',
    deploymentMode: 'loopback-lab',
    origins: ['http://127.0.0.1'],
    allowedRoutes: [
      { id: 'entry', pathPattern: '/entry/*', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
      { id: 'draft', pathPattern: '/drafts/*', methods: ['GET', 'POST'], requestClass: 'transient-prepare', purpose: 'operator' },
      { id: 'post', pathPattern: '/drafts/*/post', methods: ['POST'], requestClass: 'consequential-write', purpose: 'operator' },
    ],
    tenantMarker: { expectedTenant: 'Local Simulated ERP' },
    pageLandmarks: [
      { pageId: 'supplier', label: 'Supplier information', pathPattern: '/drafts/*/supplier', formSelector: '#invoice-form' },
      { pageId: 'financial', label: 'Financial information', pathPattern: '/drafts/*/financial', formSelector: '#invoice-form' },
      { pageId: 'review', label: 'Invoice review', pathPattern: '/drafts/*/review' },
    ],
    operatorRole: { roleName: 'local-employee', canWrite: true },
    readerRole: { roleName: 'local-erp-reader', canWrite: false },
    supportTier: 'verified-submission-eligible',
    qualificationStatus: 'offline-qualified',
    qualificationNotes: 'Legacy qualified Stage 3–5K DOM invoice adapter preserved for compatibility.',
  });
}

export function defaultSemanticContractForControl(
  target: string,
  field: InputField,
  bindingKind: 'document' | 'manual' | 'fixed' = 'document',
): SemanticFieldContract {
  const key = field.key;
  if (target === 'simulated-erp') {
    switch (key) {
      case 'supplier':
        return {
          fieldKey: 'supplier',
          businessName: 'Supplier Name',
          meaning: 'Legal or trading name of the vendor/supplier issuing the invoice.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Supplier', 'Vendor Name', 'Vendor', 'Creditor'],
          forbiddenConcepts: ['Buyer', 'Customer', 'Recipient', 'Approver', 'Ship To'],
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'], forbiddenGroups: ['Buyer details', 'Shipping'] },
          requiredEvidence: ['label'],
        };
      case 'invoiceNumber':
        return {
          fieldKey: 'invoiceNumber',
          businessName: 'Invoice Number',
          meaning: 'Supplier-assigned invoice reference or billing number (not purchase order).',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Invoice No', 'Invoice Reference', 'Invoice ID', 'Bill Reference'],
          forbiddenConcepts: ['Purchase Order', 'PO Number', 'Delivery Order', 'Receipt Number', 'Account Number'],
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'] },
          requiredEvidence: ['label'],
        };
      case 'invoiceDate':
        return {
          fieldKey: 'invoiceDate',
          businessName: 'Invoice Date',
          meaning: 'Date the supplier issued the invoice (distinct from due date or payment date).',
          expectedRole: 'date',
          expectedControlType: 'date',
          bindingKind,
          authorizedAliases: ['Invoice Issue Date', 'Date of Invoice', 'Issued On', 'Billing Date'],
          forbiddenConcepts: ['Due Date', 'Payment Date', 'Delivery Date', 'Posting Date', 'Received Date'],
          dateContract: { role: 'issue', inputFormat: 'native-date', nativeIso: true },
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'] },
          requiredEvidence: ['label'],
        };
      case 'currency':
        return {
          fieldKey: 'currency',
          businessName: 'Currency',
          meaning: 'Three-letter ISO 4217 currency code for the invoice payable amount.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Currency Code', 'Invoice Currency'],
          forbiddenConcepts: ['Country', 'Language', 'Tax Code', 'Exchange Rate'],
          groupContext: { allowedGroups: ['Amounts and currency', 'Amounts', 'Totals'] },
          requiredEvidence: ['label'],
        };
      case 'total':
        return {
          fieldKey: 'total',
          businessName: 'Total Amount',
          meaning: 'Final gross total payable on the invoice including applicable tax.',
          expectedRole: 'spinbutton',
          expectedControlType: 'number',
          bindingKind,
          authorizedAliases: ['Invoice Total', 'Grand Total', 'Amount Due', 'Amount Payable', 'Total Payable'],
          forbiddenConcepts: ['Tax Amount', 'VAT', 'GST', 'Subtotal', 'Net Amount', 'Discount', 'Shipping', 'Deposit', 'Credit'],
          currency: { code: 'MYR', precision: 2, linkedCurrencyControl: 'currency' },
          numericContract: { decimalSeparator: '.', groupSeparator: ',', precision: 2, locale: 'en-MY' },
          groupContext: { allowedGroups: ['Amounts and currency', 'Amounts', 'Totals'] },
          requiredEvidence: ['label'],
        };
    }
  }
  if (target === 'snipe-it') {
    switch (key) {
      case 'assetTag':
        return {
          fieldKey: 'assetTag',
          businessName: 'Asset Tag',
          meaning: 'Unique internal asset inventory tag assigned to the hardware item.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Asset Tag', 'Tag No', 'Property Tag', 'Inventory Tag'],
          forbiddenConcepts: ['Serial Number', 'Order Number', 'Model Number', 'Invoice Number'],
          requiredEvidence: ['label'],
        };
      case 'serial':
        return {
          fieldKey: 'serial',
          businessName: 'Serial Number',
          meaning: 'Manufacturer hardware serial identifier for the delivered equipment.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Serial', 'Serial No', 'S/N', 'Service Tag'],
          forbiddenConcepts: ['Asset Tag', 'Order Number', 'Purchase Cost', 'Warranty'],
          requiredEvidence: ['label'],
        };
      case 'assetName':
        return {
          fieldKey: 'assetName',
          businessName: 'Asset Name',
          meaning: 'Concise display name or equipment description for the asset.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Equipment Name', 'Device Name', 'Asset Description'],
          forbiddenConcepts: ['Serial Number', 'Asset Tag', 'Supplier', 'Notes'],
          requiredEvidence: ['label'],
        };
      case 'company':
      case 'model':
      case 'status':
        return {
          fieldKey: key,
          businessName: field.label,
          meaning: `Qualified Snipe-IT ${field.label.toLowerCase()} catalog selection.`,
          expectedRole: 'combobox',
          expectedControlType: 'select',
          bindingKind,
          authorizedAliases: [field.label],
          allowedValues: field.options ? [...field.options] : undefined,
          optionSemantics: field.options?.map(opt => ({ value: opt, label: opt })),
          requiredEvidence: ['label'],
        };
    }
  }
  if (target === 'espocrm') {
    const map: Record<string, { name: string; meaning: string; aliases: string[]; forbidden: string[]; role?: SemanticRole; controlType?: SemanticControlType; compositeGroup?: string }> = {
      firstName: { name: 'First Name', meaning: 'Given name of the lead contact person.', aliases: ['Given Name'], forbidden: ['Last Name', 'Surname', 'Company Name', 'Account Name'], compositeGroup: 'Name' },
      lastName: { name: 'Last Name', meaning: 'Family name / surname of the lead contact person.', aliases: ['Surname', 'Family Name'], forbidden: ['First Name', 'Given Name', 'Company Name'], compositeGroup: 'Name' },
      accountName: { name: 'Company Name', meaning: 'Organization or account represented by the prospective customer.', aliases: ['Account Name', 'Organization', 'Company'], forbidden: ['First Name', 'Last Name', 'Email', 'Title'] },
      emailAddress: { name: 'Email', meaning: 'Contact email address for the prospective customer.', aliases: ['Email Address'], forbidden: ['Phone', 'Website', 'Company Name'], controlType: 'email' },
      phoneNumber: { name: 'Phone', meaning: 'Contact telephone number for the lead.', aliases: ['Phone Number', 'Telephone'], forbidden: ['Email', 'Fax', 'Postal Code'], controlType: 'tel' },
      description: { name: 'Description', meaning: 'Customer inquiry or requirements summary.', aliases: ['Requirements', 'Inquiry', 'Notes'], forbidden: ['Internal Notes', 'Billing Address'], role: 'textarea', controlType: 'textarea' },
    };
    const item = map[key];
    if (item) {
      return {
        fieldKey: key,
        businessName: item.name,
        meaning: item.meaning,
        expectedRole: item.role ?? 'textbox',
        expectedControlType: item.controlType ?? 'text',
        bindingKind,
        authorizedAliases: item.aliases,
        forbiddenConcepts: item.forbidden,
        ...(item.compositeGroup
          ? { groupContext: { requiredGroup: item.compositeGroup }, requiredEvidence: ['group'] as RequiredEvidenceKind[] }
          : { requiredEvidence: ['label'] as RequiredEvidenceKind[] }),
      };
    }
  }

  // Generic domain-independent fallback (used for BYOA and custom workflows)
  const expectedRole: SemanticRole =
    field.type === 'choice' ? 'combobox'
    : field.type === 'boolean' ? 'checkbox'
    : field.type === 'date' ? 'date'
    : field.type === 'number' || field.type === 'decimal' ? 'spinbutton'
    : 'textbox';
  const expectedControlType: SemanticControlType =
    field.type === 'choice' ? 'select'
    : field.type === 'boolean' ? 'checkbox'
    : field.type === 'date' ? 'date'
    : field.type === 'number' || field.type === 'decimal' ? 'number'
    : 'text';
  return {
    fieldKey: field.key,
    businessName: field.label,
    meaning: `Business field for ${field.label.toLowerCase()}.`,
    expectedRole,
    expectedControlType,
    bindingKind,
    authorizedAliases: [],
    ...(field.type === 'choice' && field.options?.length
      ? { allowedValues: [...field.options], optionSemantics: field.options.map(opt => ({ value: opt, label: opt })) }
      : {}),
    ...(field.type === 'boolean'
      ? { checkboxSemantics: { checkedMeaning: `${field.label} enabled`, uncheckedMeaning: `${field.label} disabled`, requireExplicitState: true } }
      : {}),
    ...(field.type === 'date'
      ? { dateContract: { role: 'generic', inputFormat: 'ISO', nativeIso: true } }
      : {}),
    ...(field.type === 'decimal'
      ? { numericContract: { decimalSeparator: '.', precision: 2 } }
      : {}),
    requiredEvidence: ['label'],
  };
}

export function defaultSemanticPolicyFor(
  target: string,
  fields: readonly InputField[],
  actions?: readonly { op: string; control?: string; value?: { input: string } | { fixed: string } }[],
): SemanticPolicyConfig {
  const bindingMap = new Map<string, 'document' | 'manual' | 'fixed'>();
  for (const action of actions ?? []) {
    if (action.control && action.value) {
      bindingMap.set(action.control, 'fixed' in action.value ? 'fixed' : 'document');
    }
  }
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    policyVersion: SEMANTIC_POLICY_VERSION,
    enabled: true,
    defaultLocale: 'en-MY',
    fields: fields.map(field =>
      defaultSemanticContractForControl(target, field, bindingMap.get(field.key) ?? 'document'),
    ),
  };
}

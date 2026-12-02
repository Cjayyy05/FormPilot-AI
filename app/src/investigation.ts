import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { digest } from './invoice.ts';
import { transaction, type Run } from './store.ts';
import { compareValues, dependencyMatch, dependencySchema, type Dependency, type HistoryEvidence,
  type InvestigationEvidence, type Observation, type ScopedExecution, type Values } from './investigation-evidence.ts';
import { compareRecord, diagnose, recoveryChange, validateRecovery, type Finding } from './investigation-recovery.ts';
import { defaultExtractionFor, type WorkflowDraft } from './authoring-model.ts';
import { replaySuiteSchema, simulateRecovery } from './investigation-replay.ts';
import { redactEvidenceText } from './semantic-evidence.ts';
import { appendEvidence } from './investigation-provenance.ts';
import { normalizeAndValidateField } from './extraction.ts';
import { semanticFieldContractSchema } from './contracts.ts';

export const investigationLimits = {
  B1: 0, B2: 2, B3: 6, tools: 24, local: 500, readers: 20, replay: 1,
  activeMs: 180_000, inputTokens: 6_000, outputTokens: 2_000, costNanoDollars: 150_000_000,
} as const;
const runId = z.uuid();
const modeSchema = z.enum(['B1', 'B2', 'B3']);
const revision = z.number().int().min(1).max(100_000);
export const caseRequest = z.strictObject({ runId, mode: modeSchema, request: z.string().trim().max(800),
  dependency: dependencySchema.optional() });
type CaseRequest = z.infer<typeof caseRequest>;
const executionTool = <T extends string>(tool: T) => z.strictObject({ tool: z.literal(tool), runId });
const compareTool = <T extends string>(tool: T) => z.strictObject({ tool: z.literal(tool),
  from: revision, to: revision });
export const investigationTool = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('history'), before: z.number().int().positive().optional() }),
  executionTool('evidence'), compareTool('workflow-diff'), compareTool('extraction-diff'),
  executionTool('mapping-history'), executionTool('semantic-evidence'), z.strictObject({ tool: z.literal('dependencies') }),
  executionTool('approved-values'), executionTool('stored-readback'), executionTool('read-target'),
  executionTool('compare-values'), z.strictObject({ tool: z.literal('report') }),
  z.strictObject({ tool: z.literal('validate-recovery'), change: recoveryChange }),
  z.strictObject({ tool: z.literal('request-replay') }),
]);
type Tool = z.infer<typeof investigationTool>;
const hypothesis = z.enum(['selector', 'field-meaning', 'extraction', 'mapping', 'authentication', 'network',
  'target-validation', 'reader', 'later-edit', 'unknown']);
const decision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tool'), request: z.unknown() }),
  z.strictObject({ kind: z.literal('finish'), findingIds: z.array(z.string().max(80)).max(12),
    hypothesis: hypothesis.optional(), competing: z.array(z.strictObject({ cause: hypothesis,
      supports: z.array(z.string().max(80)).max(6), conflicts: z.array(z.string().max(80)).max(6) })).max(3).optional(),
    change: recoveryChange.optional(), disposition: z.enum(['supported', 'inconclusive', 'observed-only']).optional(),
    recordAssessments: z.array(z.strictObject({ runId, states: z.array(z.string().max(60)).max(10) })).max(20).optional() }),
]);
const wireFinish = decision.options[1].required({ disposition: true });
const wireTool = decision.options[0].extend({ request: investigationTool });
const wireDecisions = { B2: wireFinish, B3: z.discriminatedUnion('kind', [wireFinish, wireTool]) };
const [binding, normalization, extraction, semantic] = recoveryChange.options;
const providerRecovery = z.strictObject({
  kind: z.enum(recoveryChange.options.map(option => option.shape.kind.value)),
  field: binding.shape.field, actionIndex: binding.shape.actionIndex.optional(), normalization: normalization.shape.normalization.optional(),
  meaning: extraction.shape.meaning.optional(), aliases: extraction.shape.aliases.optional(), contract: semantic.shape.contract.optional(),
});
const providerTool = z.strictObject({
  tool: z.enum(investigationTool.options.map(option => option.shape.tool.value)),
  runId: runId.optional(), from: revision.optional(), to: revision.optional(),
  before: z.number().int().positive().optional(), change: providerRecovery.optional(),
});
const providerFinish = wireFinish.extend({ change: providerRecovery.optional() });
const providerDecisions = { B2: providerFinish,
  B3: z.discriminatedUnion('kind', [providerFinish, wireTool.extend({ request: providerTool })]) };

export function parseInvestigationModelDecision(mode: keyof typeof wireDecisions, response: unknown) {
  return wireDecisions[mode].parse(response);
}

// Gemini supports a subset of JSON Schema. Zod remains authoritative for string
// constraints, strict shapes and the semantic checks that depend on the case.
export function investigationResponseSchema(mode: keyof typeof wireDecisions) {
  const schema = z.toJSONSchema(providerDecisions[mode], { io: 'input', override: ({ zodSchema, jsonSchema }) => {
    delete jsonSchema.format;
    delete jsonSchema.default;
    delete jsonSchema.minLength;
    delete jsonSchema.maxLength;
    delete jsonSchema.pattern;
    delete jsonSchema.minimum;
    delete jsonSchema.maximum;
    delete jsonSchema.exclusiveMinimum;
    delete jsonSchema.maxItems;
    if (jsonSchema.oneOf) {
      jsonSchema.anyOf = jsonSchema.oneOf;
      delete jsonSchema.oneOf;
    }
    if (zodSchema === semanticFieldContractSchema) {
      // Keep the mandatory core compact. Optional advanced constraints still
      // pass through the full local semantic contract parser.
      jsonSchema.properties = Object.fromEntries(Object.entries(jsonSchema.properties ?? {})
        .filter(([key]) => jsonSchema.required?.includes(key)));
      jsonSchema.additionalProperties = true;
    }
    if (jsonSchema.const !== undefined) {
      jsonSchema.enum = [jsonSchema.const];
      delete jsonSchema.const;
    }
  } });
  delete schema.$schema;
  if (schema.anyOf) {
    const [finish, tool] = schema.anyOf;
    const request = typeof tool === 'object' ? tool.properties?.request : undefined;
    const change = typeof finish === 'object' ? finish.properties?.change : undefined;
    if (typeof finish !== 'object' || typeof change !== 'object' || typeof request !== 'object' ||
      !finish.properties || !request.properties?.change) throw new Error('The provider change contract is missing.');
    schema.$defs = { change };
    finish.properties.change = { $ref: '#/$defs/change' };
    request.properties.change = { $ref: '#/$defs/change' };
  }
  return schema;
}

export const b3ConclusionFunction = 'finish_investigation';
const toolWireNames = {
  history: 'history',
  evidence: 'evidence',
  'workflow-diff': 'workflow_diff',
  'extraction-diff': 'extraction_diff',
  'mapping-history': 'mapping_history',
  'semantic-evidence': 'semantic_evidence',
  dependencies: 'dependencies',
  'approved-values': 'approved_values',
  'stored-readback': 'stored_readback',
  'read-target': 'read_target',
  'compare-values': 'compare_values',
  report: 'report',
  'validate-recovery': 'validate_recovery',
  'request-replay': 'request_replay',
} as const satisfies Record<Tool['tool'], string>;
const wireToToolName = Object.fromEntries(Object.entries(toolWireNames).map(([tool, wire]) => [wire, tool])) as Record<string, Tool['tool']>;

export function investigationToolFromWireCall(name: string, args: unknown): unknown {
  const tool = wireToToolName[name];
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return { tool: tool ?? name, invalidArgs: true };
  }
  return { tool: tool ?? name, ...((args as Record<string, unknown> | undefined) ?? {}) };
}

export type InvestigationFunctionDeclaration = {
  name: string;
  description: string;
  parametersJsonSchema?: Record<string, unknown>;
};

function sanitizeJsonSchema(raw: Record<string, unknown>, strictContract = false): Record<string, unknown> {
  const clone = structuredClone(raw);
  delete clone.$schema;
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const object = node as Record<string, unknown>;
    for (const key of ['format', 'default', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'maxItems']) {
      delete object[key];
    }
    if (object.oneOf) { object.anyOf = object.oneOf; delete object.oneOf; }
    if (object.const !== undefined) { object.enum = [object.const]; delete object.const; }
    if (strictContract && object.additionalProperties === true) object.additionalProperties = false;
    for (const value of Object.values(object)) walk(value);
  };
  walk(clone);
  return clone;
}

const functionContractSchema = {
  type: 'object',
  description: 'Semantic field contract (semantic-contract only)',
  properties: {
    fieldKey: { type: 'string' },
    businessName: { type: 'string' },
    meaning: { type: 'string' },
    expectedRole: { type: 'string', enum: ['textbox', 'textarea', 'spinbutton', 'combobox', 'checkbox', 'date'] },
    expectedControlType: { type: 'string', enum: ['text', 'textarea', 'number', 'date', 'select', 'checkbox', 'email', 'tel'] },
    bindingKind: { type: 'string', enum: ['document', 'fixed', 'manual'] },
    authorizedAliases: { type: 'array', items: { type: 'string' } },
    forbiddenConcepts: { type: 'array', items: { type: 'string' } },
  },
  required: ['fieldKey', 'businessName', 'meaning', 'expectedRole', 'expectedControlType'],
  additionalProperties: false,
};

const functionChangeSchema = {
  type: 'object',
  description: 'Optional bounded recovery change. Supply only fields for the selected kind.',
  properties: {
    kind: { type: 'string', enum: ['workflow-binding', 'extraction-normalization', 'extraction-binding', 'semantic-contract'] },
    field: { type: 'string' },
    actionIndex: { type: 'integer' },
    normalization: { type: 'array', items: { type: 'string', enum: ['trim', 'uppercase', 'lowercase', 'iso-date', 'decimal-2', 'strip-currency', 'preserve-identifier'] } },
    meaning: { type: 'string' },
    aliases: { type: 'array', items: { type: 'string' } },
    contract: functionContractSchema,
  },
  required: ['kind', 'field'],
  additionalProperties: false,
};

const runIdParamSchema = {
  type: 'object',
  properties: { runId: { type: 'string', description: 'Scoped execution UUID' } },
  required: ['runId'],
  additionalProperties: false,
};

const revisionDiffParamSchema = {
  type: 'object',
  properties: {
    from: { type: 'integer', description: 'Earlier revision (>= 1)' },
    to: { type: 'integer', description: 'Later revision (>= 1)' },
  },
  required: ['from', 'to'],
  additionalProperties: false,
};

export function investigationFunctionDeclarations(): InvestigationFunctionDeclaration[] {
  const finishSchema = sanitizeJsonSchema(z.toJSONSchema(providerFinish, { io: 'input' }) as Record<string, unknown>, true);
  const finishProps = finishSchema.properties as Record<string, unknown>;
  delete finishProps.kind;
  finishProps.change = structuredClone(functionChangeSchema);
  finishSchema.required = ['findingIds', 'disposition'];
  return [
    {
      name: toolWireNames.history,
      description: 'List recent scoped executions (optional pagination cursor before; takes no runId).',
      parametersJsonSchema: {
        type: 'object',
        properties: { before: { type: 'integer', description: 'Optional pagination cursor' } },
        additionalProperties: false,
      },
    },
    { name: toolWireNames.evidence, description: 'Get status, events, hashes, extraction issues, and findings for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames['workflow-diff'], description: 'Compare workflow fields, actions, and semantics between two revisions.', parametersJsonSchema: revisionDiffParamSchema },
    { name: toolWireNames['extraction-diff'], description: 'Compare extraction settings and changed field normalizations between two revisions.', parametersJsonSchema: revisionDiffParamSchema },
    { name: toolWireNames['mapping-history'], description: 'Inspect selected vs actually applied locator mappings for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames['semantic-evidence'], description: 'Inspect semantic guard events, fields, digests, and outcomes for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames.dependencies, description: 'Inspect cohort coverage and record comparisons for the reviewed dependency.' },
    { name: toolWireNames['approved-values'], description: 'List available approved canonical fields for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames['stored-readback'], description: 'Check stored original and subsequent readback availability for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames['read-target'], description: 'Read-only target lookup for a scoped runId (requires reviewedRead=true).', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames['compare-values'], description: 'Compare source, extracted, reviewed, approved, and original stored values for a scoped runId.', parametersJsonSchema: runIdParamSchema },
    { name: toolWireNames.report, description: 'Return deterministic findings for the anchor execution.' },
    {
      name: toolWireNames['validate-recovery'],
      description: 'Validate a candidate recovery change against the published workflow without applying it.',
      parametersJsonSchema: { type: 'object', properties: { change: structuredClone(functionChangeSchema) }, required: ['change'], additionalProperties: false },
    },
    { name: toolWireNames['request-replay'], description: 'Request human-reviewed disposable replay.' },
    {
      name: b3ConclusionFunction,
      description: 'Submit final validated conclusion and optional corroborated change. Call alone.',
      parametersJsonSchema: finishSchema,
    },
  ];
}

export type InvestigationFunctionCall = { id?: string; name: string; args: unknown };
export type InvestigationConversationTurn = { role: 'user' | 'model'; parts: Record<string, unknown>[] };
export type InvestigationDecisionDiagnostics = {
  protocol: 'structured-json' | 'native-function-calling';
  finishReason?: string;
  rawTextLength?: number;
  parseError?: string;
  toolCallNames?: string[];
};
export type InvestigationAdviser = {
  source: 'injected' | 'gemini'; model: string; pricingVersion: string;
  inputNanoDollars: number; outputNanoDollars: number;
  b3Protocol?: 'structured-json' | 'native-function-calling';
  maxContextBytes?: (mode: 'B2' | 'B3') => number;
  decide: (input: { mode: 'B2' | 'B3'; context: unknown; conversation?: InvestigationConversationTurn[]; signal: AbortSignal }) =>
    Promise<{
      response: unknown;
      usage: { input: number; output: number; thinking: number };
      modelTurn?: InvestigationConversationTurn;
      toolCalls?: InvestigationFunctionCall[];
      diagnostics?: InvestigationDecisionDiagnostics;
    }>;
};
export type ReplayResult = { scenarios: { name: string; baselinePassed: boolean; correctedPassed: boolean }[] } |
  Awaited<ReturnType<typeof simulateRecovery>>;
export type InvestigationPorts = {
  adviser?: InvestigationAdviser;
  read?: (run: Run, recordId: string, approved: Values, signal: AbortSignal) => Promise<Observation>;
  intended?: (run: Run) => Values | undefined;
  replay?: (input: { run: Run; baseline: WorkflowDraft; proposed: WorkflowDraft; signal: AbortSignal }) => Promise<ReplayResult>;
  authorizesLive?: () => boolean;
  proof?: {
    allows: (input: CaseRequest, allowRead?: boolean) => boolean;
    audit: (entry: { caseId: string; mode: 'B2' | 'B3'; kind: 'tool' | 'conclusion'; data: unknown }) => void;
  };
};
export const proofModeLimits = { B2: 1, B3: 5 } as const;
type State = 'review' | 'running' | 'complete' | 'cancelled' | 'interrupted' | 'failed';
type Activity = { at: string; tool: string; outcome: 'completed' | 'rejected'; origin?: 'model' | 'deterministic' };
type ModelAttempt = { id: string; status: 'reserved' | 'metered' | 'uncertain'; reserved: number; model: string;
  pricingVersion: string; usage?: { input: number; output: number; thinking: number }; cost?: number };
type Plan = { change: z.infer<typeof recoveryChange>; baseHash: string; proposedHash: string; evidence: string[];
  rationale: string; expectedEffect: string; risks: string; validation: string; decisions: string };
type DamageRow = { key: string; recordId?: string; runs: string[]; dependency: 'applied' | 'potential';
  comparison: ReturnType<typeof compareRecord>; conflictingHistory?: boolean;
  reviewJobs?: { runId: string; jobId: string }[];
  executionHistory?: { id: string; dependency: 'applied' | 'potential'; quality: HistoryEvidence['quality'];
    comparison: ReturnType<typeof compareRecord> }[] };
type Damage = { scanned: number; truncated: boolean; rows: DamageRow[];
  totals: { records: number; currentMatching: number; currentDiscrepancy: number; currentUnknown: number; potential: number } };
type FollowUp = { kind: 'review-mapping' | 'review-attestation' | 'revalidate-job' | 'review-record';
  runId: string; evidence: string; subject: string; reason: string };
type CaseData = {
  id: string; createdAt: string; input: CaseRequest; scope: ScopedExecution; watermark: number;
  state: State; source: 'deterministic' | 'injected' | 'gemini'; activeUntil?: number;
  allowRead: boolean; activity: Activity[]; counts: { tools: number; local: number; readers: number; replay: number };
  attempts: ModelAttempt[]; findings: Finding[]; damage?: Damage; plan?: Plan; replay?: ReplayResult; replayRequested?: boolean;
  anchorEvidence?: { quality: string; workflow: HistoryEvidence['workflow']; events: { ref: string; kind: string; at: string }[];
    comparison: ReturnType<typeof compareRecord>; subsequent?: HistoryEvidence['subsequent'];
    trace?: { ref: string; phase: number | null; kind: string; links: object }[] };
  modelFindingIds?: string[]; error?: string;
  followUps?: FollowUp[];
  modelAssessment?: Extract<z.infer<typeof decision>, { kind: 'finish' }>;
  durationMs?: number;
  proofFailure?: 'invalid-model-response' | 'transport-or-policy-stop' | 'invalid-evidence-claim' | 'recovery-validation' | 'model-allowance' | 'case-allowance';
};
const decode = (value: unknown) => JSON.parse(String(value)) as CaseData;
const budgetError = 'Investigation limit reached. Review the saved evidence.';
function classifyRequest(value: string) {
  return ['selector', 'mapping', 'extraction', 'authentication', 'semantic', 'reader', 'submission', 'network',
    'validation', 'later edit', 'missing', 'replay'].filter(term => value.toLowerCase().includes(term));
}

export class Investigations {
  private readonly db: DatabaseSync;
  private readonly evidence: InvestigationEvidence;
  private readonly ports: InvestigationPorts;
  private readonly controllers = new Map<string, AbortController>();
  constructor(db: DatabaseSync, evidence: InvestigationEvidence, ports: InvestigationPorts = {}) {
    this.db = db;
    this.evidence = evidence;
    this.ports = ports;
    db.exec(`
      CREATE TABLE IF NOT EXISTS investigation_cases_v1 (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL, owner_pid INTEGER, data TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS investigation_active_v1 ON investigation_cases_v1((1)) WHERE state='running';
      CREATE INDEX IF NOT EXISTS investigation_recent_v1 ON investigation_cases_v1(created_at DESC,id DESC);
    `);
    const active = db.prepare("SELECT owner_pid,data FROM investigation_cases_v1 WHERE state='running'").get();
    if (active && !this.isProcessAlive(Number(active.owner_pid))) {
      const data = decode(active.data);
      data.state = 'interrupted';
      data.error = 'Execution was interrupted. Recorded evidence and reserved attempts were preserved.';
      for (const attempt of data.attempts) if (attempt.status === 'reserved') attempt.status = 'uncertain';
      this.save(data);
    }
  }

  private isProcessAlive(pid: number) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  }

  private save(data: CaseData) {
    this.db.prepare('UPDATE investigation_cases_v1 SET state=?,owner_pid=?,data=? WHERE id=?')
      .run(data.state, data.state === 'running' ? process.pid : null, JSON.stringify(data), data.id);
  }

  get(id: string) {
    const row = this.db.prepare('SELECT data FROM investigation_cases_v1 WHERE id=?').get(runId.parse(id));
    if (!row) throw new Error('Investigation was not found.');
    return decode(row.data);
  }

  list() {
    return this.db.prepare('SELECT data FROM investigation_cases_v1 ORDER BY created_at DESC,id DESC LIMIT 100').all()
      .map(row => {
        const { id, state, createdAt, scope, source, input } = decode(row.data);
        return { id, state, createdAt, scope, source, runId: input.runId, mode: input.mode };
      });
  }

  create(raw: unknown) {
    const input = caseRequest.parse(raw);
    if (this.ports.proof && !this.ports.proof.allows(input)) throw new Error('The execution is outside this frozen proof arm.');
    const row = this.db.prepare('SELECT data FROM runs WHERE id=?').get(input.runId);
    if (!row) throw new Error('Select an existing execution.');
    const run = JSON.parse(String(row.data)) as Run;
    const scope = this.evidence.scope(run);
    const source = input.mode === 'B1' ? 'deterministic' : this.ports.adviser?.source;
    if (!source || (source === 'gemini' && !this.ports.authorizesLive?.())) {
      throw new Error('The requested investigation adviser is unavailable. B1 works offline.');
    }
    const data: CaseData = { id: randomUUID(), createdAt: new Date().toISOString(), state: 'review', input, scope, source,
      watermark: this.evidence.watermark(), allowRead: false, activity: [], counts: { tools: 0, local: 0, readers: 0, replay: 0 },
      attempts: [], findings: [] };
    this.db.prepare('INSERT INTO investigation_cases_v1(id,state,created_at,data) VALUES (?,?,?,?)')
      .run(data.id, data.state, data.createdAt, JSON.stringify(data));
    return data;
  }

  private ensureActive(data: CaseData, signal: AbortSignal) {
    signal.throwIfAborted();
    if (Date.now() >= (data.activeUntil ?? 0)) throw new Error(budgetError);
    if (data.source === 'gemini' && !this.ports.authorizesLive?.()) throw new Error('Investigation model authority was revoked.');
  }

  private local(data: CaseData, count: number) {
    if (data.counts.local + count > investigationLimits.local) throw new Error(budgetError);
    data.counts.local += count;
  }

  private scoped(data: CaseData, id: string) {
    this.local(data, 1);
    return this.evidence.scopedRun(id, data.scope, data.watermark);
  }

  private async inspect(data: CaseData, run: Run, saved: HistoryEvidence, signal: AbortSignal) {
    if (!data.allowRead || !this.ports.read || !saved.recordId || !saved.approved) return;
    if (run.id !== data.input.runId && (!data.input.dependency || dependencyMatch(saved, data.input.dependency) === 'excluded')) return;
    if (data.counts.readers >= investigationLimits.readers) return;
    this.ensureActive(data, signal);
    data.counts.readers += 1;
    this.save(data);
    let observation: Observation;
    try { observation = await this.ports.read(run, saved.recordId, saved.approved, signal); }
    catch { observation = { recordId: saved.recordId, complete: false, at: new Date().toISOString() }; }
    this.ensureActive(data, signal);
    if (observation.recordId !== saved.recordId) {
      observation = { recordId: saved.recordId, complete: false, at: new Date().toISOString() };
    }
    appendEvidence(this.db, run.id, 'investigation-read', { caseId: data.id, approvalAttempt: run.approval?.attempt,
      scope: data.scope, observation });
    return observation;
  }

  private scopeHistory(data: CaseData, before: number | undefined, limit: number) {
    const available = Math.min(limit, investigationLimits.local - data.counts.local);
    if (available <= 0) throw new Error(budgetError);
    const rows = this.evidence.history(data.scope, data.watermark, before, available);
    this.local(data, rows.length);
    return { rows, before: rows.length === available ? rows.at(-1)?.cursor : undefined };
  }

  private async damage(data: CaseData, dependency: Dependency, signal: AbortSignal) {
    const groups = new Map<string, { run: Run; history: HistoryEvidence; dependency: 'applied' | 'potential' }[]>();
    let cursor: number | undefined;
    let scanned = 0;
    do {
      this.ensureActive(data, signal);
      if (data.counts.local >= investigationLimits.local) break;
      const page = this.scopeHistory(data, cursor, 40);
      cursor = page.before;
      scanned += page.rows.length;
      for (const { run } of page.rows) {
        if (run.authored?.dryRun) continue;
        const history = this.evidence.execution(run);
        const match = dependencyMatch(history, dependency);
        if (match === 'excluded') continue;
        const key = history.recordId ? `record:${history.recordId}` : `execution:${run.id}`;
        const item = { run, history, dependency: match };
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
      }
    } while (cursor);
    const rows: DamageRow[] = [];
    for (const [key, group] of groups) {
      this.ensureActive(data, signal);
      const latest = group[0]!;
      const hasApplied = group.some(item => item.dependency === 'applied');
      const intended = this.ports.intended?.(latest.run);
      const conflictingHistory = group.some(item => digest(item.history.approved ?? null) !== digest(latest.history.approved ?? null));
      const current = await this.inspect(data, latest.run, latest.history, signal);
      const comparison = compareRecord(conflictingHistory ? undefined : latest.history.approved,
        latest.history.original, current, conflictingHistory ? undefined : intended, latest.history.reviewed);
      if (!latest.history.recordId) comparison.states.push('record identity unavailable');
      else if (!current) comparison.states.push('current read unavailable or unauthorized');
      if (!hasApplied) comparison.states.push('potentially affected');
      rows.push({ key, recordId: latest.history.recordId, runs: group.map(item => item.run.id),
        dependency: hasApplied ? 'applied' : 'potential', comparison, ...(conflictingHistory ? { conflictingHistory } : {}),
        reviewJobs: group.flatMap(({ run }) => run.initiation?.jobId && ['needs-review', 'awaiting-approval', 'submission-unknown', 'prepared'].includes(run.status) ?
          [{ runId: run.id, jobId: run.initiation.jobId }] : []),
        ...(group.length > 1 ? { executionHistory: group.map(({ run, history, dependency }) => ({ id: run.id, dependency, quality: history.quality,
          comparison: compareRecord(history.approved, history.original, undefined, this.ports.intended?.(run), history.reviewed) })) } : {}),
      });
    }
    const identified = rows.filter(row => row.recordId);
    const currentMatching = identified.filter(row => row.comparison.states.includes('confirmed matching')).length;
    const currentDiscrepancy = identified.filter(row => row.comparison.states.includes('confirmed discrepancy')).length;
    return { scanned, truncated: Boolean(cursor), rows, totals: { records: identified.length, currentMatching, currentDiscrepancy,
      currentUnknown: identified.length - currentMatching - currentDiscrepancy,
      potential: rows.filter(row => row.dependency === 'potential').length } };
  }

  private async tool(data: CaseData, anchor: Run, raw: unknown, signal: AbortSignal,
    origin: NonNullable<Activity['origin']> = 'deterministic'): Promise<unknown> {
    this.ensureActive(data, signal);
    if (data.counts.tools >= investigationLimits.tools) throw new Error(budgetError);
    data.counts.tools += 1;
    this.save(data);
    const parsed = investigationTool.safeParse(raw);
    const name = parsed.success ? parsed.data.tool : 'invalid tool';
    const audit = (outcome: Activity['outcome'], result?: unknown) => {
      if (data.source === 'gemini' && data.input.mode === 'B3') this.ports.proof?.audit({ caseId: data.id, mode: 'B3', kind: 'tool',
        data: { name, origin, request: parsed.success ? parsed.data : undefined, requestHash: digest(raw ?? null), outcome,
          result: this.modelProjection(result) } });
    };
    try {
      if (!parsed.success) throw new Error('Invalid investigation tool or arguments.');
      const result = await this.executeTool(data, anchor, parsed.data, signal);
      data.activity.push({ at: new Date().toISOString(), tool: name, outcome: 'completed', origin });
      audit('completed', result);
      return result;
    } catch (error) {
      if (this.ports.proof && error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR') throw error;
      data.activity.push({ at: new Date().toISOString(), tool: name, outcome: 'rejected', origin });
      audit('rejected');
      return { error: 'The requested evidence is unavailable within the reviewed case and limits.' };
    } finally {
      this.save(data);
    }
  }

  private async executeTool(data: CaseData, anchor: Run, request: Tool, signal: AbortSignal): Promise<unknown> {
    if (request.tool === 'history') {
      const result = this.scopeHistory(data, request.before, 15);
      return { before: result.before, runs: result.rows.map(({ run }) => ({ id: run.id, status: run.status, at: run.createdAt })) };
    }
    if (request.tool === 'workflow-diff' || request.tool === 'extraction-diff') {
      this.local(data, 2);
      const a = this.evidence.revision(anchor, request.from);
      const b = this.evidence.revision(anchor, request.to);
      const old = request.tool === 'workflow-diff' ? { fields: a.fields, actions: a.actions, semantics: a.semanticPolicy } :
        { extraction: a.extraction ?? defaultExtractionFor(a) };
      const next = request.tool === 'workflow-diff' ? { fields: b.fields, actions: b.actions, semantics: b.semanticPolicy } :
        { extraction: b.extraction ?? defaultExtractionFor(b) };
      const settings = (draft: WorkflowDraft) => (draft.extraction ?? defaultExtractionFor(draft)).fields.map(({ fieldKey, source, normalization }) =>
        ({ fieldKey, source, normalization }));
      const before = settings(a);
      const after = settings(b);
      const changed = (fields: typeof before, other: typeof before) =>
        fields.filter(field => digest(field) !== digest(other.find(item => item.fieldKey === field.fieldKey) ?? null));
      return { from: request.from, to: request.to,
        ...(this.ports.proof && request.tool === 'extraction-diff' ? { fieldsBefore: changed(before, after), fieldsAfter: changed(after, before) } : {}),
        sections: Object.keys(old).map(section => {
        const digestAt = (object: Record<string, unknown>) => digest(object[section] ?? null);
        return { section, from: digestAt(old), to: digestAt(next), changed: digestAt(old) !== digestAt(next) };
      }) };
    }
    if (request.tool === 'dependencies') {
      if (!data.input.dependency) throw new Error('No dependency was reviewed.');
      return data.damage ??= await this.damage(data, data.input.dependency, signal);
    }
    if (request.tool === 'report') return data.findings;
    if (request.tool === 'request-replay') {
      data.replayRequested = true;
      return { pendingHumanDecision: true };
    }
    if (request.tool === 'validate-recovery') return this.plan(data, anchor, request.change);
    if (!('runId' in request)) throw new Error('The execution reference is missing.');
    const run = this.scoped(data, request.runId);
    const saved = this.evidence.execution(run);
    const ref = `history:${run.id}`;
    switch (request.tool) {
      case 'evidence': return { ref, id: saved.id, status: saved.status, quality: saved.quality,
        ...(this.ports.proof ? { workflowVersion: saved.workflow.version, definitionHash: saved.definitionHash,
          extractionConfigHash: saved.extractionConfigHash, semanticPolicyHash: saved.semanticPolicyHash } : {}),
        events: saved.legacyKinds.slice(0, 30), extractionIssues: saved.extractionIssues,
        findings: this.ports.proof && run.id === anchor.id ? data.findings : diagnose(saved) };
      case 'mapping-history': return { ref, selected: saved.entries.filter(entry => entry.kind === 'mapping-reused').length,
        applied: saved.applied.map(entry => ({ event: `event:${entry.id}`, field: entry.data.field, version: entry.data.version })) };
      case 'semantic-evidence': return { ref, entries: saved.entries.filter(entry => entry.kind.startsWith('semantic-'))
        .map(entry => ({ ref: `event:${entry.id}`, kind: entry.kind, at: entry.at, evidenceDigest: entry.data.evidenceDigest,
          field: entry.data.field, contractHash: entry.data.contractHash, outcome: entry.data.outcome })) };
      case 'approved-values': return { ref, fields: Object.keys(saved.approved ?? {}), available: Boolean(saved.approved) };
      case 'stored-readback': return { ref, original: Boolean(saved.original), legacy: Boolean(saved.legacyReadback),
        complete: saved.original?.complete === true, fields: Object.keys(saved.original?.values ?? {}), subsequent: saved.subsequent.length };
      case 'read-target': {
        const observation = await this.inspect(data, run, saved, signal);
        return { ref, authorized: data.allowRead, observation: observation?.complete === true,
          comparison: compareValues(observation?.normalizedApproved ?? saved.approved, observation?.complete ? observation.values : undefined) };
      }
      case 'compare-values': return { ref, approvedVsOriginal: compareValues(saved.approved,
        saved.original?.complete ? saved.original.values : undefined), intendedVsApproved: compareValues(this.ports.intended?.(run), saved.approved),
        ...(this.ports.proof ? { sourceVsReviewed: compareValues(this.ports.intended?.(run), saved.reviewed),
          sourceVsExtracted: compareValues(this.ports.intended?.(run), run.documentExtraction && Object.fromEntries(
            run.documentExtraction.fields.flatMap(field => field.normalizedValue === null ? [] : [[field.key, field.normalizedValue]]))) } : {}) };
    }
  }

  private plan(data: CaseData, anchor: Run, change: z.infer<typeof recoveryChange>) {
    const baseline = this.evidence.revision(anchor, anchor.authored?.workflow.version ?? 0);
    const validated = validateRecovery(baseline, change);
    if (validated.baseHash !== anchor.authored?.definitionHash) throw new Error('The proposal must bind the exact published definition.');
    return { change: validated.change, baseHash: validated.baseHash, proposedHash: validated.proposedHash,
      evidence: [`history:${anchor.id}`], rationale: 'Hypothesis requiring independent validation.',
      expectedEffect: 'Validate the proposed binding, normalization or field contract against the exact workflow revision.',
      risks: 'Other documents may use the existing binding. The proposed change requires regression and semantic review.',
      validation: 'Compare the failing scenario, successful controls, missing inputs and ambiguous meaning in disposable state.',
      decisions: 'Review the proposal and replay separately. Publication and any business record correction require separate authorization.' };
  }

  private normalizationEvidence(run: Run) {
    const extraction = run.documentExtraction;
    const source = this.ports.intended?.(run);
    if (!extraction || !source || !run.authored) return [];
    const revision = this.evidence.revision(run, run.authored.workflow.version);
    const config = revision.extraction ?? defaultExtractionFor(revision);
    if (!config.enabled || digest(config) !== extraction.extractionConfigHash) return [];
    return config.fields.flatMap(({ fieldKey, normalization }) => {
      const field = revision.fields.find(item => item.key === fieldKey);
      const saved = extraction.fields.find(item => item.key === fieldKey);
      if (!normalization || !field || !saved || saved.source !== 'document' || saved.status !== 'extracted' || saved.userEdited ||
        saved.evidenceVerification !== 'text-confirmed' || !saved.proposedValue || source[fieldKey] !== saved.proposedValue ||
        saved.currentValue !== saved.normalizedValue || saved.proposedValue === saved.normalizedValue) return [];
      const applied = normalizeAndValidateField(revision, field, saved.proposedValue, normalization);
      return applied.ok && applied.value === saved.normalizedValue ?
        [{ field, revision, normalization, source: saved.proposedValue, observed: applied.value }] : [];
    });
  }

  private supportsRecovery(anchor: Run, answer: z.infer<typeof decision.options[1]>) {
    const change = answer.change;
    if (change?.kind !== 'extraction-normalization') return false;
    return this.normalizationEvidence(anchor).some(item => {
      if (item.field.key !== change.field || !answer.findingIds.includes(`extraction-normalization:${item.field.key}`)) return false;
      const candidate = normalizeAndValidateField(item.revision, item.field, item.source, change.normalization);
      return candidate.ok && candidate.value === item.source;
    });
  }

  private modelProjection(result: unknown) {
    if (!result || typeof result !== 'object' || !('rows' in result)) return result;
    const damage = result as Damage;
    return { scanned: damage.scanned, truncated: damage.truncated, totals: damage.totals,
      records: damage.rows.slice(0, 20).map(row => ({ runs: row.runs.slice(0, 5), scopedIdentityKnown: Boolean(row.recordId),
        dependency: row.dependency, states: row.comparison.states, fields: row.comparison.currentDifferences,
        ...(this.ports.proof ? { recordId: row.recordId,
          originalDifferenceFields: row.comparison.historicalDifferences.length ? row.comparison.historicalDifferences : undefined,
          changedFields: row.comparison.changedFields.length ? row.comparison.changedFields : undefined,
          laterEditVerified: row.comparison.laterEditVerified || undefined,
          attributed: row.comparison.attributed.length ? row.comparison.attributed : undefined,
          unattributedFields: row.comparison.unattributedFields.length ? row.comparison.unattributedFields : undefined } : {}) })) };
  }

  private async model(data: CaseData, context: unknown, signal: AbortSignal, conversation?: InvestigationConversationTurn[]) {
    this.ensureActive(data, signal);
    const adviser = this.ports.adviser;
    if (data.input.mode === 'B1' || !adviser || data.attempts.length >= (this.ports.proof ? proofModeLimits : investigationLimits)[data.input.mode]) {
      throw new Error(budgetError);
    }
    const reserve = investigationLimits.inputTokens * adviser.inputNanoDollars + investigationLimits.outputTokens * adviser.outputNanoDollars;
    const used = data.attempts.reduce((sum, attempt) => sum + (attempt.cost ?? attempt.reserved), 0);
    if (!Number.isSafeInteger(reserve) || reserve < 0 || used + reserve > investigationLimits.costNanoDollars ||
      !adviser.model || !adviser.pricingVersion || adviser.inputNanoDollars < 0 || adviser.outputNanoDollars < 0 ||
      Buffer.byteLength(JSON.stringify(context)) > 4_800 ||
      (conversation && Buffer.byteLength(JSON.stringify(conversation)) > 10_000)) {
      throw new Error('Investigation model or input budget is invalid.');
    }
    const attempt: ModelAttempt = { id: randomUUID(), status: 'reserved', reserved: reserve,
      model: adviser.model, pricingVersion: adviser.pricingVersion };
    data.attempts.push(attempt);
    this.save(data);
    try {
      const result = await adviser.decide({ mode: data.input.mode, context, conversation, signal });
      const { input, output, thinking } = result.usage;
      if (![input, output, thinking].every(value => Number.isSafeInteger(value) && value >= 0) ||
        input > investigationLimits.inputTokens || output + thinking > investigationLimits.outputTokens) {
        throw new Error('Investigation model usage is uncertain or exceeds the reservation.');
      }
      attempt.status = 'metered';
      attempt.usage = result.usage;
      attempt.cost = input * adviser.inputNanoDollars + (output + thinking) * adviser.outputNanoDollars;
      if (data.input.mode === 'B3' && adviser.b3Protocol === 'native-function-calling' &&
        result.toolCalls?.length && !result.toolCalls.some(call => call.name === b3ConclusionFunction)) {
        if (!result.modelTurn || result.modelTurn.role !== 'model' || !result.modelTurn.parts.length) {
          wireDecisions.B3.parse(null);
        }
        return { kind: 'native-tools' as const, modelTurn: result.modelTurn!, calls: result.toolCalls };
      }
      return adviser.source === 'gemini' ? parseInvestigationModelDecision(data.input.mode, result.response) : decision.parse(result.response);
    } catch (error) {
      if (attempt.status === 'reserved') attempt.status = 'uncertain';
      throw error;
    } finally { this.save(data); }
  }

  start(id: string, allowRead: boolean) {
    const data = transaction(this.db, () => {
      const reviewed = this.get(id);
      if (reviewed.state !== 'review') throw new Error('The reviewed case was already used.');
      if (this.ports.proof && !this.ports.proof.allows(reviewed.input, allowRead)) throw new Error('This proof case has a fixed reviewed read scope.');
      if (allowRead && !this.ports.read) throw new Error('Independent target reads are unavailable.');
      reviewed.allowRead = allowRead;
      reviewed.state = 'running';
      reviewed.activeUntil = Date.now() + investigationLimits.activeMs;
      this.save(reviewed);
      return reviewed;
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(investigationLimits.activeMs)]);
    this.controllers.set(id, controller);
    void this.run(data, signal).finally(() => this.controllers.delete(id));
    return this.get(id);
  }

  private async run(data: CaseData, signal: AbortSignal) {
    const started = Date.now();
    try {
      this.ensureActive(data, signal);
      const anchor = this.scoped(data, data.input.runId);
      const saved = this.evidence.execution(anchor);
      data.findings = diagnose(saved);
      if (this.ports.proof) {
        const confirmed = this.normalizationEvidence(anchor);
        if (confirmed.length) data.findings = data.findings.filter(item => item.id !== 'cause-unknown');
        data.findings.unshift(...confirmed.map(({ field, normalization }): Finding => ({
          id: `extraction-normalization:${field.key}`, level: 'supported',
          text: `The applied extraction revision reproduces the independently verified ${field.key} difference using ${normalization.join(', ')}.`,
          evidence: [`history:${anchor.id}`], recovery: 'Compare the exact revision and validate preservation of the independent source value.',
        })));
      }
      data.anchorEvidence = {
        quality: saved.quality, workflow: saved.workflow,
        events: saved.entries.map(entry => ({ ref: `event:${entry.id}`, kind: entry.kind, at: entry.at })),
        comparison: compareRecord(saved.approved, saved.original,
          data.input.dependency ? undefined : await this.inspect(data, anchor, saved, signal), this.ports.intended?.(anchor), saved.reviewed),
        subsequent: saved.subsequent,
        trace: saved.entries.filter(entry => ['run-transition', 'reservation', 'release-semantics', 'mapping-applied',
          'extraction-configuration-used', 'held-operation-checked', 'semantic-attestation-reused', 'semantic-confirmation-revalidated'].includes(entry.kind))
          .map(entry => ({ ref: `event:${entry.id}`, phase: entry.attempt, kind: entry.kind,
            links: Object.fromEntries(Object.entries(entry.data).filter(([key]) => !['approvedValues', 'reviewedValues', 'extraction'].includes(key))) })),
      };
      this.save(data);
      if (data.input.mode === 'B2' && data.input.dependency) {
        await this.tool(data, anchor, { tool: 'dependencies' }, signal);
      }
      if (data.input.mode !== 'B1') {
        let latest: unknown;
        let finished = false;
        const limit = (this.ports.proof ? proofModeLimits : investigationLimits)[data.input.mode];
        const useNativeTools = data.input.mode === 'B3' && this.ports.adviser?.b3Protocol === 'native-function-calling';
        let conversation: InvestigationConversationTurn[] | undefined;
        let suppliedInitialFindings: { id: string; level: Finding['level']; evidence: string[]; observation?: string }[] | undefined;
        for (let i = 0; i < limit; i++) {
          const possible = data.input.mode === 'B3' ? investigationTool.options.map(tool => tool.shape.tool.value) : [];
          const context = { anchor: anchor.id, request: redactEvidenceText(data.input.request),
            intent: data.source === 'gemini' ? undefined : classifyRequest(data.input.request), findings: data.findings.slice(0, 6)
            .map(item => ({ id: item.id, level: item.level, evidence: item.evidence.slice(0, 3),
              ...(data.source === 'gemini' ? { observation: item.text } : {}) })),
          tools: data.source === 'gemini' ? undefined : possible, dependency: data.input.dependency?.kind,
          priorTools: data.activity.slice(-6).map(({ tool, outcome }) => ({ tool, outcome })),
          ...(this.ports.proof ? { attemptsRemaining: limit - i, revision: saved.workflow.version,
            dependencyRef: data.input.dependency, reviewedRead: data.allowRead,
            anchorComparison: { states: data.anchorEvidence!.comparison.states, historicalDifferences: data.anchorEvidence!.comparison.historicalDifferences,
              currentDifferences: data.anchorEvidence!.comparison.currentDifferences, changedFields: data.anchorEvidence!.comparison.changedFields },
            ...(data.damage && latest && data.activity.at(-1)?.tool !== 'dependencies' ? { cohort: this.modelProjection(data.damage) } : {}) } : {}), observations: latest ??
            (data.damage ? this.modelProjection(data.damage) : undefined) };
          const contextCap = Math.min(this.ports.proof ? 3_850 : 4_800,
            this.ports.adviser?.maxContextBytes?.(data.input.mode) ?? 4_800);
          if (Buffer.byteLength(JSON.stringify(context)) > contextCap && 'cohort' in context) delete context.cohort;
          if (Buffer.byteLength(JSON.stringify(context)) > contextCap && 'anchorComparison' in context) delete context.anchorComparison;
          if (Buffer.byteLength(JSON.stringify(context)) > contextCap) context.observations = { omitted: 'Tool result exceeded the model evidence budget.' };
          if (Buffer.byteLength(JSON.stringify(context)) > contextCap) throw new Error(budgetError);
          if (useNativeTools && !conversation) {
            suppliedInitialFindings = context.findings;
            conversation = [{ role: 'user', parts: [{ text: JSON.stringify({ mode: 'B3', reviewedCase: context }) }] }];
          }
          const answer = await this.model(data, context, signal, conversation).catch((error: unknown) => {
            if (this.ports.proof) data.proofFailure = error instanceof z.ZodError ? 'invalid-model-response' : 'transport-or-policy-stop';
            throw error;
          });
          this.ensureActive(data, signal);
          if (answer.kind === 'finish') {
            const referenced = [...answer.findingIds, ...(answer.competing ?? []).flatMap(item => [...item.supports, ...item.conflicts])];
            const suppliedFindings = data.source === 'gemini' ? (suppliedInitialFindings ?? context.findings) : data.findings;
            if (referenced.some(id => !suppliedFindings.some(item => item.id === id)) ||
              answer.competing?.some(item => item.supports.some(id => item.conflicts.includes(id)))) {
              data.proofFailure = this.ports.proof ? 'invalid-evidence-claim' : undefined;
              throw new Error('The adviser cited a finding outside the evidence.');
            }
            if (this.ports.proof) {
              if (answer.disposition === 'supported' && !data.findings.some(item => answer.findingIds.includes(item.id) && item.level === 'supported')) {
                data.proofFailure = 'invalid-evidence-claim';
                throw new Error('A definitive conclusion requires a supported finding.');
              }
              for (const cited of answer.recordAssessments ?? []) {
                const record = data.damage?.rows.find(row => row.runs.includes(cited.runId));
                const available = record?.comparison.states ?? (cited.runId === anchor.id ? data.anchorEvidence!.comparison.states : []);
                if (!cited.states.length || !cited.states.every(state => available.includes(state))) {
                  data.proofFailure = 'invalid-evidence-claim';
                  throw new Error('An asserted record classification is outside the observed evidence.');
                }
              }
              if (!answer.disposition || (answer.change && answer.disposition !== 'supported')) {
                data.proofFailure = 'invalid-model-response';
                throw new Error('The conclusion does not meet the proof protocol.');
              }
            }
            if (answer.change) {
              try {
                if (this.ports.proof && !this.supportsRecovery(anchor, answer)) {
                  throw new Error('The proposed revision is not supported by the reviewed evidence.');
                }
                data.plan = this.plan(data, anchor, answer.change);
              } catch (error) { if (this.ports.proof) data.proofFailure = 'recovery-validation'; throw error; }
            }
            if (this.ports.proof) {
              data.modelAssessment = answer;
              this.ports.proof.audit({ caseId: data.id, mode: data.input.mode, kind: 'conclusion', data: answer });
            }
            data.modelFindingIds = answer.findingIds;
            if (answer.hypothesis && answer.hypothesis !== 'unknown') data.findings.push({
              id: 'model-hypothesis', level: 'hypothesis', text: `Adviser hypothesis: ${answer.hypothesis}.`,
              evidence: data.findings.filter(item => answer.findingIds.includes(item.id)).flatMap(item => item.evidence),
              recovery: 'Collect independent evidence before relying on this hypothesis.',
            });
            for (const [index, candidate] of (answer.competing ?? []).entries()) {
              const supports = data.findings.filter(item => candidate.supports.includes(item.id));
              const conflicts = data.findings.filter(item => candidate.conflicts.includes(item.id));
              data.findings.push({ id: `competing-${index}`, level: 'hypothesis',
                text: `Adviser hypothesis: ${candidate.cause}. The adviser cited ${supports.length} supporting and ${conflicts.length} conflicting findings.`,
                evidence: [...supports, ...conflicts].flatMap(item => item.evidence),
                recovery: 'Review the linked evidence and resolve competing causes before choosing a correction.' });
            }
            finished = true;
            break;
          }
          if (answer.kind === 'native-tools') {
            conversation!.push(answer.modelTurn);
            const parts: Record<string, unknown>[] = [];
            const attemptsRemaining = limit - i - 1;
            for (const call of answer.calls) {
              const rawRequest = investigationToolFromWireCall(call.name, call.args);
              const projected = this.modelProjection(await this.tool(data, anchor, rawRequest, signal, 'model'));
              latest = projected;
              const bounded = Buffer.byteLength(JSON.stringify(projected ?? null)) > 1_800
                ? { omitted: 'Tool result exceeded the model evidence budget.' } : projected;
              const isError = Boolean(bounded && typeof bounded === 'object' && 'error' in bounded && Object.keys(bounded).length === 1);
              parts.push({
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: call.name,
                  response: isError
                    ? { error: (bounded as { error: string }).error, attemptsRemaining }
                    : { output: bounded, attemptsRemaining },
                },
              });
            }
            conversation!.push({ role: 'user', parts });
            continue;
          }
          latest = data.input.mode === 'B3' ? this.modelProjection(await this.tool(data, anchor, answer.request, signal, 'model')) :
            { error: 'B2 interprets deterministic findings and does not dispatch tools.' };
        }
        if (this.ports.proof && !finished) {
          data.proofFailure = 'model-allowance';
          data.error = 'Model allowance ended before a validated final conclusion.';
        }
      }
      if (data.input.dependency && !data.damage) {
        await this.tool(data, anchor, { tool: 'dependencies' }, signal);
      }
      const ref = `history:${anchor.id}`;
      const followUps: FollowUp[] = [];
      if (data.input.dependency?.kind === 'mapping') followUps.push({ kind: 'review-mapping', runId: anchor.id, evidence: ref,
        subject: `${data.input.dependency.field} v${data.input.dependency.version}`, reason: 'Review the exact dependency before deciding on invalidation.' });
      if (data.input.dependency?.kind === 'semantic' || data.findings.some(item => item.id.startsWith('semantic-'))) {
        followUps.push({ kind: 'review-attestation', runId: anchor.id, evidence: ref, subject: saved.semanticPolicyHash ?? 'Semantic review',
          reason: 'Confirm the active meaning and evidence digest before deciding whether an attestation is stale.' });
      }
      for (const row of data.damage?.rows ?? []) {
        if (row.recordId && row.comparison.states.includes('confirmed discrepancy') && !row.comparison.laterEditVerified) {
          followUps.push({ kind: 'review-record', runId: row.runs[0]!, evidence: `history:${row.runs[0]}`, subject: row.recordId,
            reason: 'A current discrepancy requires human review of the record and its audit trail before any correction.' });
        }
        for (const job of row.reviewJobs ?? []) followUps.push({ kind: 'revalidate-job', runId: job.runId,
          evidence: `history:${job.runId}`, subject: job.jobId, reason: 'Review the affected job before deciding on revalidation or quarantine.' });
      }
      if (anchor.initiation?.jobId && !followUps.some(item => item.kind === 'revalidate-job' && item.runId === anchor.id) &&
        (anchor.status === 'needs-review' || anchor.status === 'awaiting-approval' || anchor.status === 'submission-unknown')) {
        followUps.push({ kind: 'revalidate-job', runId: anchor.id, evidence: ref, subject: anchor.initiation.jobId,
          reason: 'Review the job and its existing attempt before deciding on revalidation or quarantine.' });
      }
      data.followUps = followUps;
      this.ensureActive(data, signal);
      data.state = data.error ? 'failed' : 'complete';
    } catch (error) {
      if (this.ports.proof && !data.proofFailure) {
        data.proofFailure = signal.aborted || (error instanceof Error && error.message === budgetError) ? 'case-allowance' : 'transport-or-policy-stop';
      }
      data.state = signal.aborted ? 'cancelled' : 'failed';
      data.error = signal.aborted ? 'Investigation stopped. Completed observations remain available.' :
        'Investigation stopped at an evidence, authorization or budget check. Review the saved activity.';
    } finally { data.durationMs = Date.now() - started; this.save(data); }
  }

  cancel(id: string) {
    const data = this.get(id);
    if (data.state === 'review') {
      data.state = 'cancelled';
      this.save(data);
    }
    this.controllers.get(id)?.abort();
    return this.get(id);
  }

  validate(id: string, raw: unknown) {
    const data = this.get(id);
    if (data.state !== 'complete' || data.counts.replay) throw new Error('Recovery validation requires a completed case without a replay.');
    data.plan = this.plan(data, this.scoped(data, data.input.runId), recoveryChange.parse(raw));
    this.save(data);
    return data;
  }

  async replay(id: string, raw?: unknown) {
    const replay = this.ports.replay;
    const suite = raw === undefined ? undefined : replaySuiteSchema.parse(raw);
    if (!suite && !replay) throw new Error('Provide reviewed synthetic scenarios and a separate expected-outcome oracle.');
    const { data, run, baseline, proposed } = transaction(this.db, () => {
      const data = this.get(id);
      if (data.state !== 'complete' || !data.plan || data.counts.replay >= investigationLimits.replay) {
        throw new Error('A validated proposal and an unused replay authorization are required.');
      }
      const run = this.scoped(data, data.input.runId);
      const baseline = this.evidence.revision(run, run.authored?.workflow.version ?? 0);
      const { proposed, baseHash, proposedHash } = validateRecovery(baseline, data.plan.change);
      if (baseHash !== data.plan.baseHash || proposedHash !== data.plan.proposedHash) throw new Error('The reviewed replay proposal changed.');
      if (suite && data.plan.change.kind.startsWith('extraction-') && !suite.scenarios.some(item => item.role === 'original' && item.document)) {
        throw new Error('Provide a synthetic document for the original extraction failure.');
      }
      data.counts.replay += 1;
      data.state = 'running';
      data.activeUntil = Date.now() + investigationLimits.activeMs;
      this.save(data);
      return { data, run, baseline, proposed };
    });
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(investigationLimits.activeMs)]);
    try {
      data.replay = suite ? await simulateRecovery(baseline, proposed, suite, signal) : await replay!({ run, baseline, proposed, signal });
      this.ensureActive(data, signal);
      data.state = 'complete';
    } catch {
      data.state = signal.aborted ? 'cancelled' : 'failed';
      data.error = 'The disposable replay did not finish. The replay reservation was consumed.';
    } finally { this.save(data); this.controllers.delete(id); }
    return data;
  }

  async close() {
    for (const controller of this.controllers.values()) controller.abort();
    while (this.controllers.size) await new Promise(resolve => setTimeout(resolve, 20));
  }
}

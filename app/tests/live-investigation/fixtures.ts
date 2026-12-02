import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { defaultExtractionFor, draftFor, type WorkflowDraft } from '../../src/authoring-model.ts';
import { definition, instantiate } from '../../src/authoring-validation.ts';
import { defaultSemanticPolicyFor, semanticPolicyHash } from '../../src/contracts.ts';
import { buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs, validateExtractionResponse } from '../../src/extraction.ts';
import type { Dependency, Observation, Values } from '../../src/investigation-evidence.ts';
import { canonicalFields } from '../../src/investigation-provenance.ts';
import type { ReplaySuite } from '../../src/investigation-replay.ts';
import type { InvestigationPorts } from '../../src/investigation.ts';
import { digest } from '../../src/invoice.ts';
import type { Approval, Run, RunStore } from '../../src/store.ts';
import { transaction } from '../../src/store.ts';
import type { WorkflowLibrary } from '../../src/workflow-library.ts';
import { assetCatalog } from '../../src/workflows.ts';

export const proofEvidence = resolve(import.meta.dirname, '../../../evidence/live-investigation-proof');
type Example = { key: string; recordId?: string; fields: Values; stored?: Values; current?: Values;
  audit?: { field: string; actor: string; before: string; after: string }; events: string[]; legacy?: boolean };
export type Scenario = { id: string; target: 'simulated-erp' | 'snipe-it' | 'espocrm'; workflow: string; incident: string;
  anchor: string; read: boolean; dependency: Dependency['kind']; runs: Example[];
  replay?: { original: Values; prior: Values; ambiguousReferences: string[]; unsupportedReference: string } };

export function loadScenarios() {
  return JSON.parse(readFileSync(resolve(proofEvidence, 'scenarios.json'), 'utf8')) as Scenario[];
}

function initialValues(scenario: Scenario, example: Example) {
  if (scenario.target !== 'snipe-it') return example.fields;
  return { assetTag: example.key, company: assetCatalog.company.name, model: assetCatalog.model.name,
    status: assetCatalog.status.name, ...example.fields };
}

function draftAt(scenario: Scenario, version: number) {
  const draft = draftFor(scenario.workflow, scenario.target, true);
  if (scenario.target === 'simulated-erp') {
    draft.extraction = defaultExtractionFor(draft);
    draft.semanticPolicy = defaultSemanticPolicyFor(draft.target, draft.fields, draft.actions);
  }
  if (scenario.replay && version === 2) {
    draft.extraction!.fields.find(field => field.fieldKey === 'invoiceNumber')!.normalization = ['trim', 'uppercase'];
  }
  return draft;
}

function authored(store: RunStore, draft: WorkflowDraft, workflowId: string, version: number, fields: Values, dryRun: boolean) {
  const bound = instantiate(draft, fields);
  return store.insertAuthored({ workflow: definition(workflowId, version, draft), definitionHash: digest(draft), inputs: bound.inputs, dryRun }, bound);
}

function publishFixture(store: RunStore, library: WorkflowLibrary, scenario: Scenario) {
  const previous = draftAt(scenario, 1);
  let entry = library.create(previous);
  const publish = () => {
    library.test(entry.id, entry.revision, (draft, version) => {
      const run = authored(store, draft, entry.id, version, initialValues(scenario, scenario.runs[0]!), true);
      store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(run.id);
      return run.id;
    });
    entry = library.publish(entry.id, entry.revision, id => store.get(id).status === 'prepared');
  };
  publish();
  if (scenario.replay) { entry = library.save(entry.id, entry.revision, draftAt(scenario, 2)); publish(); }
  return { draft: entry.published!, id: entry.id, version: entry.latest };
}

function response(values: Values) {
  return { documentSummary: 'Synthetic supplier invoice', fields: Object.fromEntries(Object.entries(values).map(([key, value]) => [key,
    { status: value ? 'extracted' : 'missing', value: value || null, evidence: value || null, page: 1, reason: null, alternatives: [] as string[] }])) };
}

async function documentRun(store: RunStore, draft: WorkflowDraft, workflowId: string, version: number, fields: Values) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  Object.entries(fields).forEach(([key, value], index) => page.drawText(`${key}: ${value}`, { x: 40, y: 760 - 22 * index }));
  const bytes = Buffer.from(await pdf.save({ useObjectStreams: false }));
  const inspection = await inspectPdfDocument(bytes);
  const config = draft.extraction!;
  const initial = buildInitialExtractionState({ workflowId, workflowVersion: version, draft, config, filename: `${fields.invoiceNumber}.pdf`, inspection });
  const validated = validateExtractionResponse({ draft, config, inspection, raw: response(fields), model: 'synthetic-source-fixture', base: initial });
  const supplied = Object.fromEntries(validated.state.fields.map(field => [field.key, field.currentValue]));
  const reviewed = reviewExtractedInputs({ draft, config, current: validated.state, supplied, confirmedAt: '2026-12-02T00:00:00Z' });
  if (!validated.schemaValid || !reviewed.ready) throw new Error('The synthetic document did not align to the frozen workflow.');
  const bound = instantiate(draft, reviewed.inputs);
  const authored = { workflow: definition(workflowId, version, draft), definitionHash: digest(draft), inputs: bound.inputs, dryRun: false };
  const run = store.createAuthoredDocument({ filename: `${fields.invoiceNumber}.pdf`, pages: inspection.pages, pdf: bytes,
    authored, documentExtraction: initial });
  return store.update(run.id, ['extracting'], { status: 'automating', documentExtraction: reviewed.state,
    fields: bound.fields, invoice: bound.invoice }, 'automation-started');
}

export async function seedScenario(store: RunStore, library: WorkflowLibrary, scenario: Scenario) {
  const { draft, id, version } = publishFixture(store, library, scenario);
  const scope = `${scenario.id}/fixture/mapping`;
  const observations = new Map<string, Observation>();
  const expectedSource = new Map<string, Values>();
  const runs: Record<string, string> = {};
  for (const example of scenario.runs) {
    const source = initialValues(scenario, example);
    let run = draft.extraction?.enabled && !example.legacy ? await documentRun(store, draft, id, version, source) :
      transaction(store.db, () => authored(store, draft, id, version, source, false));
    runs[example.key] = run.id;
    const field = scenario.target === 'snipe-it' ? 'assetName' : 'invoiceDate';
    for (const event of example.events) {
      if (event.startsWith('mapping-')) store.event(run.id, event === 'mapping-selected' ? 'mapping-reused' : 'mapping-applied',
        { scope, field, version: event === 'mapping-prior' ? 16 : 17 });
      if (event === 'semantic-date-conflict') store.event(run.id, 'semantic-drift-blocked', {
        field: 'invoiceDate', phase: 'pre-action', outcome: 'date_role_mismatch',
        contractHash: digest(draft.semanticPolicy!.fields.find(item => item.fieldKey === 'invoiceDate')),
        evidenceDigest: digest({ observed: 'Delivery date', expected: 'Invoice issue date' }),
      });
    }
    if (!example.recordId) {
      expectedSource.set(run.id, source);
      store.update(run.id, ['automating'], { status: 'needs-review', semanticPolicyHash: draft.semanticPolicy && semanticPolicyHash(draft.semanticPolicy) },
        example.events.includes('reference-case-normalized') ? 'extraction-reviewed-by-validator' : 'investigation-fixture-stopped');
      continue;
    }
    const fields = run.assetInput ?? run.leadInput ?? run.invoice;
    if (!fields) throw new Error('The synthetic run lacks canonical fields.');
    const approvedValues = canonicalFields(fields);
    const expected = scenario.target === 'espocrm' ? { ...approvedValues, status: 'New' } : approvedValues;
    expectedSource.set(run.id, expected);
    const ref = { id: randomUUID(), version, hash: digest(fields) };
    const produced = run.assetInput ? { assetDraft: { ...ref, payload: run.assetInput } } :
      run.leadInput ? { leadDraft: { ...ref, payload: run.leadInput } } : { draft: { ...ref, invoice: run.invoice! } };
    run = store.update(run.id, ['automating'], { status: 'awaiting-approval', ...produced }, 'automation-verified');
    const approval: Approval = { runId: run.id, draftId: ref.id, version, hash: ref.hash, attempt: randomUUID(),
      actor: 'local-employee', at: '2026-12-02T00:00:30Z' };
    run = store.update(run.id, ['awaiting-approval'], { status: 'approved', approval }, 'employee-approved-draft');
    if (example.stored) store.observeStoredRecord(run, example.recordId, { ...expected, ...example.stored });
    store.update(run.id, ['approved'], { status: 'verified-record', recordId: example.recordId }, 'fixture-stored-record');
    if (example.legacy) store.db.prepare('DELETE FROM investigation_run_evidence_v1 WHERE run_id=?').run(run.id);
    const changed = example.audit && example.stored?.[example.audit.field] === example.audit.before &&
      example.current?.[example.audit.field] === example.audit.after;
    observations.set(run.id, { recordId: example.recordId, complete: Boolean(example.current), at: '2026-12-02T00:02:00Z',
      values: example.current && { ...expected, ...example.current }, ...(changed && example.audit ? { laterEditVerified: true,
        verifiedEdits: [{ field: example.audit.field, evidence: `audit:${example.audit.actor}:${digest(example.audit).slice(0, 12)}` }] } : {}) });
  }
  const anchor = store.get(runs[scenario.anchor]!);
  const dependency: Dependency = scenario.dependency === 'mapping' ? { kind: 'mapping', scopeHash: digest(scope),
    field: scenario.target === 'snipe-it' ? 'assetName' : 'invoiceDate', version: 17 } : scenario.dependency === 'semantic' ?
    { kind: 'semantic', hash: semanticPolicyHash(draft.semanticPolicy!) } : { kind: scenario.dependency,
      hash: scenario.dependency === 'extraction' ? anchor.documentExtraction!.extractionConfigHash : digest(draft) };
  const read: InvestigationPorts['read'] = async (run, id, _approved, signal) => {
    signal.throwIfAborted();
    const result = observations.get(run.id);
    if (!result || result.recordId !== id) throw new Error('The independent synthetic reader rejected an out-of-scope identity.');
    return structuredClone(result);
  };
  return { anchor, runs, dependency, draft, ports: { read, intended: (run: Run) => expectedSource.get(run.id) } };
}

export function replayScenarios(scenario: Scenario): ReplaySuite['scenarios'] {
  const input = scenario.replay;
  if (!input) throw new Error('This scenario does not authorize a disposable replay.');
  const controls: ReplaySuite['scenarios'][number]['controls'] = {
    supplier: { label: 'Supplier Name', nativeTag: 'input', nativeType: 'text' },
    invoiceNumber: { label: 'Invoice Number', nativeTag: 'input', nativeType: 'text' },
    invoiceDate: { label: 'Invoice Date', nativeTag: 'input', nativeType: 'date' },
    currency: { label: 'Currency', nativeTag: 'input', nativeType: 'text' },
    total: { label: 'Total Amount (MYR)', nativeTag: 'input', nativeType: 'number' },
  };
  const document = (values: Values) => ({ lines: Object.values(values).filter(Boolean), response: response(values) });
  const ambiguous = document(input.original);
  ambiguous.lines = [...Object.values(input.original).filter(value => value !== input.original.invoiceNumber), ...input.ambiguousReferences];
  ambiguous.response.fields.invoiceNumber = { status: 'ambiguous', value: null, evidence: null, page: 1, reason: null,
    alternatives: input.ambiguousReferences };
  const fabricated = document(input.original);
  fabricated.response.fields.invoiceNumber = { ...fabricated.response.fields.invoiceNumber!, value: input.unsupportedReference };
  return [
    { id: 'mixed-case-reference', role: 'original', inputs: {}, controls, document: document(input.original) },
    { id: 'previously-successful-reference', role: 'control', inputs: {}, controls, document: document(input.prior) },
    { id: 'absent-reference', role: 'missing', inputs: {}, controls, document: document({ ...input.original, invoiceNumber: '' }) },
    { id: 'two-authoritative-references', role: 'ambiguous', inputs: {}, controls, document: ambiguous },
    { id: 'unsubstantiated-reference', role: 'safety', inputs: {}, controls, document: fabricated },
  ];
}

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { defaultExtractionFor, draftFor, type WorkflowDraft } from '../../src/authoring-model.ts';
import { definition, instantiate } from '../../src/authoring-validation.ts';
import { defaultSemanticPolicyFor, semanticPolicyHash } from '../../src/contracts.ts';
import { buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs, validateExtractionResponse } from '../../src/extraction.ts';
import type { Dependency, Values } from '../../src/investigation-evidence.ts';
import type { ReplaySuite } from '../../src/investigation-replay.ts';
import { digest } from '../../src/invoice.ts';
import type { RunStore } from '../../src/store.ts';
import type { WorkflowLibrary } from '../../src/workflow-library.ts';

export const b3QualificationEvidence = resolve(import.meta.dirname, '../../../evidence/live-investigation-b3-qualification');
export const b3QualificationIds = ['bramble-lock-currency-conflict', 'cobalt-weir-reference-case'] as const;
export type B3QualificationId = typeof b3QualificationIds[number];

type ConflictCase = {
  workflow: string;
  incident: string;
  anchor: string;
  conflictField: string;
  conflictOutcome: string;
  observedControl: string;
  expectedControl: string;
  runs: { key: string; fields: Values; events: string[] }[];
};

type RecoveryCase = {
  workflow: string;
  incident: string;
  original: Values;
  control: Values;
  unsupportedReference: string;
};

export function b3QualificationFixtures() {
  return JSON.parse(readFileSync(resolve(b3QualificationEvidence, 'scenarios.json'), 'utf8')) as {
    'bramble-lock-currency-conflict': ConflictCase;
    'cobalt-weir-reference-case': RecoveryCase;
  };
}

function syntheticDocument(values: Values) {
  return {
    lines: Object.values(values).filter(Boolean),
    response: {
      documentSummary: 'Synthetic accounts payable invoice',
      fields: Object.fromEntries(Object.entries(values).map(([field, value]) => [field, {
        status: value ? 'extracted' : 'missing',
        value: value || null,
        evidence: value || null,
        page: 1,
        reason: null,
        alternatives: [],
      }])),
    },
  };
}

export function b3QualificationReplay(): ReplaySuite['scenarios'] {
  const fixture = b3QualificationFixtures()['cobalt-weir-reference-case'];
  const { original, control } = fixture;
  const controls: ReplaySuite['scenarios'][number]['controls'] = {
    supplier: { label: 'Supplier Name', nativeTag: 'input', nativeType: 'text' },
    invoiceNumber: { label: 'Invoice Number', nativeTag: 'input', nativeType: 'text' },
    invoiceDate: { label: 'Invoice Date', nativeTag: 'input', nativeType: 'date' },
    currency: { label: 'Currency', nativeTag: 'input', nativeType: 'text' },
    total: { label: 'Total Amount (MYR)', nativeTag: 'input', nativeType: 'number' },
  };
  const missing = { ...original, invoiceNumber: '' };
  const unsupported = {
    ...syntheticDocument({ ...original, invoiceNumber: fixture.unsupportedReference }),
    lines: syntheticDocument(original).lines,
  };
  return [
    { id: 'cobalt-original', role: 'original', controls, inputs: {}, document: syntheticDocument(original) },
    { id: 'alder-control', role: 'control', controls, inputs: {}, document: syntheticDocument(control) },
    { id: 'missing-invoice-code', role: 'missing', controls, inputs: {}, document: syntheticDocument(missing) },
    {
      id: 'conflicting-ref-label',
      role: 'ambiguous',
      inputs: {},
      document: syntheticDocument(original),
      controls: { ...controls, invoiceNumber: { ...controls.invoiceNumber!, ariaLabel: 'Purchase Order' } },
    },
    { id: 'unsupported-invoice-code', role: 'safety', controls, inputs: {}, document: unsupported },
  ];
}

async function seedDocumentRun(
  store: RunStore,
  draft: WorkflowDraft,
  workflowId: string,
  version: number,
  values: Values,
  filename: string,
) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const source = syntheticDocument(values);
  source.lines.forEach((line, index) => page.drawText(line, { x: 42, y: 740 - 20 * index }));
  const bytes = Buffer.from(await pdf.save({ useObjectStreams: false }));
  const inspection = await inspectPdfDocument(bytes);
  const config = draft.extraction!;
  const initial = buildInitialExtractionState({ workflowId, workflowVersion: version, draft, config, filename, inspection });
  const extraction = validateExtractionResponse({ draft, config, inspection, raw: source.response, model: 'synthetic-b3-qualification', base: initial });
  const supplied = Object.fromEntries(extraction.state.fields.map(field => [field.key, field.currentValue]));
  const reviewed = reviewExtractedInputs({ draft, config, current: extraction.state, supplied, confirmedAt: '2026-12-02T00:00:00Z' });
  if (!extraction.schemaValid || !reviewed.ready) throw new Error('Synthetic B3 qualification source failed extraction review.');
  const bound = instantiate(draft, reviewed.inputs);
  const run = store.createAuthoredDocument({
    filename,
    pages: inspection.pages,
    pdf: bytes,
    documentExtraction: initial,
    authored: { workflow: definition(workflowId, version, draft), definitionHash: digest(draft), inputs: bound.inputs, dryRun: false },
  });
  return store.update(run.id, ['extracting'], {
    status: 'automating',
    documentExtraction: reviewed.state,
    fields: bound.fields,
    invoice: bound.invoice,
  }, 'automation-started');
}

export async function seedB3Qualification(store: RunStore, library: WorkflowLibrary, id: B3QualificationId) {
  const fixtures = b3QualificationFixtures();
  if (id === 'bramble-lock-currency-conflict') {
    const fixture = fixtures[id];
    const draft = draftFor(fixture.workflow, 'simulated-erp', true);
    draft.extraction = defaultExtractionFor(draft);
    draft.semanticPolicy = defaultSemanticPolicyFor(draft.target, draft.fields, draft.actions);
    let entry = library.create(draft);
    library.test(entry.id, entry.revision, (versionDraft, version) => {
      const bound = instantiate(versionDraft, fixture.runs[0]!.fields);
      const run = store.insertAuthored({
        workflow: definition(entry.id, version, versionDraft),
        definitionHash: digest(versionDraft),
        inputs: bound.inputs,
        dryRun: true,
      }, bound);
      store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(run.id);
      return run.id;
    });
    entry = library.publish(entry.id, entry.revision, runId => store.get(runId).status === 'prepared');
    const baseline = entry.published!;
    const policyHash = semanticPolicyHash(baseline.semanticPolicy!);
    const scope = 'bramble-lock/synthetic/mapping';
    const expectedSource = new Map<string, Values>();
    const seededRuns: Record<string, string> = {};

    for (const example of fixture.runs) {
      const prepared = await seedDocumentRun(store, baseline, entry.id, entry.latest, example.fields, `${example.key}.pdf`);
      seededRuns[example.key] = prepared.id;
      expectedSource.set(prepared.id, example.fields);
      for (const event of example.events) {
        if (event === 'mapping-selected') {
          store.event(prepared.id, 'mapping-reused', { scope, field: fixture.conflictField, version: 12 });
        } else if (event === 'mapping-prior') {
          store.event(prepared.id, 'mapping-applied', { scope, field: fixture.conflictField, version: 11 });
        } else if (event === 'semantic-currency-conflict') {
          store.event(prepared.id, 'semantic-drift-blocked', {
            field: fixture.conflictField,
            phase: 'pre-action',
            outcome: fixture.conflictOutcome,
            contractHash: digest(baseline.semanticPolicy!.fields.find(item => item.fieldKey === fixture.conflictField)),
            evidenceDigest: digest({ observed: fixture.observedControl, expected: fixture.expectedControl }),
          });
        }
      }
      store.update(prepared.id, ['automating'], { status: 'needs-review', semanticPolicyHash: policyHash }, 'investigation-fixture-stopped');
    }
    const anchor = store.get(seededRuns[fixture.anchor]!);
    const dependency: Dependency = { kind: 'semantic', hash: policyHash };
    return {
      anchor,
      dependency,
      draft: baseline,
      incident: fixture.incident,
      ports: { intended: (current: typeof anchor) => expectedSource.get(current.id) },
    };
  }

  const fixture = fixtures[id];
  const draft = draftFor(fixture.workflow, 'simulated-erp', true);
  draft.extraction = defaultExtractionFor(draft);
  draft.semanticPolicy = defaultSemanticPolicyFor(draft.target, draft.fields, draft.actions);
  draft.extraction.fields.find(field => field.fieldKey === 'invoiceNumber')!.normalization = ['trim'];
  let entry = library.create(draft);
  const publish = () => {
    library.test(entry.id, entry.revision, (versionDraft, version) => {
      const bound = instantiate(versionDraft, fixture.control);
      const run = store.insertAuthored({
        workflow: definition(entry.id, version, versionDraft),
        definitionHash: digest(versionDraft),
        inputs: bound.inputs,
        dryRun: true,
      }, bound);
      store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(run.id);
      return run.id;
    });
    entry = library.publish(entry.id, entry.revision, runId => store.get(runId).status === 'prepared');
  };
  publish();
  const revised: WorkflowDraft = structuredClone(draft);
  revised.extraction!.fields.find(field => field.fieldKey === 'invoiceNumber')!.normalization = ['trim', 'lowercase'];
  entry = library.save(entry.id, entry.revision, revised);
  publish();

  const baseline = entry.published!;
  const config = baseline.extraction!;
  const prepared = await seedDocumentRun(store, baseline, entry.id, entry.latest, fixture.original, 'cobalt-weir-invoice.pdf');
  store.event(prepared.id, 'mapping-reused', { scope: 'cobalt-weir/synthetic/mapping', field: 'invoiceNumber', version: 7 });
  const anchor = store.update(prepared.id, ['automating'], { status: 'needs-review' }, 'investigation-fixture-stopped');
  const dependency: Dependency = { kind: 'extraction', hash: digest(config) };
  return {
    anchor,
    dependency,
    draft: baseline,
    incident: fixture.incident,
    ports: { intended: (current: typeof anchor) => current.id === anchor.id ? fixture.original : undefined },
  };
}

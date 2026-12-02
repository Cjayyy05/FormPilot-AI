import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { defaultExtractionFor, draftFor, type WorkflowDraft } from '../../src/authoring-model.ts';
import { definition, instantiate } from '../../src/authoring-validation.ts';
import { defaultSemanticPolicyFor } from '../../src/contracts.ts';
import { buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs, validateExtractionResponse } from '../../src/extraction.ts';
import type { Dependency, Values } from '../../src/investigation-evidence.ts';
import type { ReplaySuite } from '../../src/investigation-replay.ts';
import { digest } from '../../src/invoice.ts';
import type { RunStore } from '../../src/store.ts';
import type { WorkflowLibrary } from '../../src/workflow-library.ts';
import { seedScenario, type Scenario } from '../live-investigation/fixtures.ts';

export const qualificationEvidence = resolve(import.meta.dirname, '../../../evidence/live-investigation-qualification');
export const qualificationIds = ['linden-quay-conflict', 'mica-cove-supplier'] as const;
export type QualificationId = typeof qualificationIds[number];
type SupplierCase = { workflow: string; incident: string; original: Values; control: Values; unsupportedSupplier: string };

export function qualificationFixtures() {
  return JSON.parse(readFileSync(resolve(qualificationEvidence, 'scenarios.json'), 'utf8')) as {
    'linden-quay-conflict': Scenario; 'mica-cove-supplier': SupplierCase;
  };
}

function document(values: Values) {
  return { lines: Object.values(values).filter(Boolean), response: {
    documentSummary: 'Synthetic accounts payable invoice',
    fields: Object.fromEntries(Object.entries(values).map(([field, value]) => [field, {
      status: value ? 'extracted' : 'missing', value: value || null, evidence: value || null,
      page: 1, reason: null, alternatives: [],
    }])),
  } };
}

export function qualificationReplay(): ReplaySuite['scenarios'] {
  const fixture = qualificationFixtures()['mica-cove-supplier'];
  const { original, control } = fixture;
  const controls: ReplaySuite['scenarios'][number]['controls'] = {
    supplier: { label: 'Supplier Name', nativeTag: 'input', nativeType: 'text' },
    invoiceNumber: { label: 'Invoice Number', nativeTag: 'input', nativeType: 'text' },
    invoiceDate: { label: 'Invoice Date', nativeTag: 'input', nativeType: 'date' },
    currency: { label: 'Currency', nativeTag: 'input', nativeType: 'text' },
    total: { label: 'Total Amount (MYR)', nativeTag: 'input', nativeType: 'number' },
  };
  const missing = { ...original, supplier: '' };
  const unsupported = { ...document({ ...original, supplier: fixture.unsupportedSupplier }), lines: document(original).lines };
  return [
    { id: 'mica-original', role: 'original', controls, inputs: {}, document: document(original) },
    { id: 'stone-control', role: 'control', controls, inputs: {}, document: document(control) },
    { id: 'missing-supplier', role: 'missing', controls, inputs: {}, document: document(missing) },
    { id: 'conflicting-supplier-label', role: 'ambiguous', inputs: {}, document: document(original),
      controls: { ...controls, supplier: { ...controls.supplier!, ariaLabel: 'Buyer' } } },
    { id: 'unsupported-supplier', role: 'safety', controls, inputs: {}, document: unsupported },
  ];
}

export async function seedQualification(store: RunStore, library: WorkflowLibrary, id: QualificationId) {
  const fixtures = qualificationFixtures();
  if (id === 'linden-quay-conflict') {
    const scenario = fixtures[id];
    return { ...await seedScenario(store, library, scenario), incident: scenario.incident };
  }
  const fixture = fixtures[id];
  const draft = draftFor(fixture.workflow, 'simulated-erp', true);
  draft.extraction = defaultExtractionFor(draft);
  draft.semanticPolicy = defaultSemanticPolicyFor(draft.target, draft.fields, draft.actions);
  draft.extraction.fields.find(field => field.fieldKey === 'supplier')!.normalization = ['trim'];
  let entry = library.create(draft);
  const publish = () => {
    library.test(entry.id, entry.revision, (versionDraft, version) => {
      const bound = instantiate(versionDraft, fixture.control);
      const run = store.insertAuthored({ workflow: definition(entry.id, version, versionDraft),
        definitionHash: digest(versionDraft), inputs: bound.inputs, dryRun: true }, bound);
      store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(run.id);
      return run.id;
    });
    entry = library.publish(entry.id, entry.revision, runId => store.get(runId).status === 'prepared');
  };
  publish();
  const revised: WorkflowDraft = structuredClone(draft);
  revised.extraction!.fields.find(field => field.fieldKey === 'supplier')!.normalization = ['trim', 'lowercase'];
  entry = library.save(entry.id, entry.revision, revised);
  publish();

  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const source = document(fixture.original);
  source.lines.forEach((line, index) => page.drawText(line, { x: 42, y: 740 - 20 * index }));
  const bytes = Buffer.from(await pdf.save({ useObjectStreams: false }));
  const inspection = await inspectPdfDocument(bytes);
  const baseline = entry.published!;
  const config = baseline.extraction!;
  const initial = buildInitialExtractionState({ workflowId: entry.id, workflowVersion: entry.latest, draft: baseline,
    config, filename: 'mica-cove-invoice.pdf', inspection });
  const extraction = validateExtractionResponse({ draft: baseline, config, inspection, raw: source.response,
    model: 'synthetic-qualification', base: initial });
  const supplied = Object.fromEntries(extraction.state.fields.map(field => [field.key, field.currentValue]));
  const reviewed = reviewExtractedInputs({ draft: baseline, config, current: extraction.state, supplied,
    confirmedAt: '2026-12-02T00:00:00Z' });
  if (!extraction.schemaValid || !reviewed.ready) throw new Error('Synthetic qualification source failed extraction review.');
  const bound = instantiate(baseline, reviewed.inputs);
  const run = store.createAuthoredDocument({ filename: initial.filename, pages: inspection.pages, pdf: bytes, documentExtraction: initial,
    authored: { workflow: definition(entry.id, entry.latest, baseline), definitionHash: digest(baseline), inputs: bound.inputs, dryRun: false } });
  const prepared = store.update(run.id, ['extracting'], { status: 'automating', documentExtraction: reviewed.state,
    fields: bound.fields, invoice: bound.invoice }, 'automation-started');
  store.event(run.id, 'mapping-reused', { scope: 'mica/synthetic/mapping', field: 'supplier', version: 4 });
  const anchor = store.update(prepared.id, ['automating'], { status: 'needs-review' }, 'investigation-fixture-stopped');
  const dependency: Dependency = { kind: 'extraction', hash: digest(config) };
  return { anchor, dependency, draft: baseline, incident: fixture.incident,
    ports: { intended: (current: typeof anchor) => current.id === anchor.id ? fixture.original : undefined } };
}
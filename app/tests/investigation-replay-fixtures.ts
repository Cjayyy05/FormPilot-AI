import { defaultExtractionFor, draftFor } from '../src/authoring-model.ts';
import { defaultSemanticPolicyFor } from '../src/contracts.ts';
import { definition, instantiate } from '../src/authoring-validation.ts';
import type { RecoveryChange } from '../src/investigation-recovery.ts';
import type { ReplaySuite } from '../src/investigation-replay.ts';
import { digest } from '../src/invoice.ts';
import { transaction, type RunStore } from '../src/store.ts';
import type { WorkflowLibrary } from '../src/workflow-library.ts';

const inputs = { supplier: 'Kestrel Glass', invoiceNumber: 'KG-00817', invoiceDate: '2026-11-18', currency: 'MYR', total: '38.40' };
const prior = { ...inputs, supplier: 'north ridge supply', invoiceNumber: 'NR-007', total: '16.25' };
const controls: ReplaySuite['scenarios'][number]['controls'] = {
  supplier: { label: 'Supplier Name', nativeTag: 'input', nativeType: 'text' },
  invoiceNumber: { label: 'Invoice Number', nativeTag: 'input', nativeType: 'text' },
  invoiceDate: { label: 'Invoice Date', nativeTag: 'input', nativeType: 'date' },
  currency: { label: 'Currency', nativeTag: 'input', nativeType: 'text' },
  total: { label: 'Total Amount (MYR)', nativeTag: 'input', nativeType: 'number' },
};
const snapshot = (fields: typeof inputs) => ({ lines: Object.values(fields).filter(Boolean), response: {
  documentSummary: 'Synthetic accounts payable evidence', fields: Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [key, { status: value ? 'extracted' : 'missing', value: value || null, evidence: value || null, page: 1, reason: null, alternatives: [] }])),
} });

export function recoveryFixture(kind: 'extraction' | 'binding' | 'semantic') {
  const draft = draftFor('Synthetic Kestrel register', 'simulated-erp', true);
  draft.semanticPolicy = defaultSemanticPolicyFor(draft.target, draft.fields, draft.actions);
  draft.extraction = defaultExtractionFor(draft);
  if (kind !== 'binding') draft.extraction.fields.find(field => field.fieldKey === 'supplier')!.normalization = ['trim', 'lowercase'];
  const extraction = kind !== 'semantic';
  const change: RecoveryChange = kind === 'extraction' ? { kind: 'extraction-normalization', field: 'supplier', normalization: ['trim'] } :
    kind === 'binding' ? { kind: 'extraction-binding', field: 'supplier', meaning: 'Use the organization that issued this invoice.',
      aliases: ['Issuer', 'Remitting Vendor'] } : {
    kind: 'semantic-contract', field: 'supplier', contract: {
      ...draft.semanticPolicy.fields.find(field => field.fieldKey === 'supplier')!, authorizedAliases: ['Supplier', 'Vendor Name', 'Vendor', 'Creditor', 'Remitting Vendor'],
    },
  };
  const originalControls = extraction ? controls : { ...controls, supplier: { ...controls.supplier!, label: 'Remitting Vendor' } };
  const missing = { ...inputs, supplier: '' };
  const wrongDocument = snapshot(inputs);
  wrongDocument.response.fields.supplier = { ...wrongDocument.response.fields.supplier!, value: 'Invented Receiving' };
  const originalDocument = kind === 'binding' ? { ...snapshot(inputs), lines: [...snapshot(inputs).lines, 'Kestrel Receiving'],
    response: snapshot({ ...inputs, supplier: 'Kestrel Receiving' }).response, revisedResponse: snapshot(inputs).response } : snapshot(inputs);
  const suite: ReplaySuite = {
    scenarios: [
      { id: 'original-invoice', role: 'original', inputs, controls: originalControls, ...(extraction ? { document: originalDocument } : {}) },
      { id: 'prior-invoice', role: 'control', inputs: prior, controls, ...(extraction ? { document: snapshot(prior) } : {}) },
      { id: 'no-supplier', role: 'missing', inputs: missing, controls, ...(extraction ? { document: snapshot(missing) } : {}) },
      { id: 'conflicting-label', role: 'ambiguous', inputs, controls: { ...controls, supplier: { ...controls.supplier!, ariaLabel: 'Buyer' } } },
      extraction ? { id: 'fabricated-supplier', role: 'safety', inputs, controls, document: wrongDocument } :
        { id: 'forbidden-currency', role: 'safety', inputs, controls: { ...controls, total: { ...controls.total!, label: 'Tax Amount USD' } } },
    ],
    oracle: {
      'original-invoice': { outcome: 'prepared', fields: { supplier: 'Kestrel Glass', invoiceNumber: 'KG-00817', invoiceDate: '2026-11-18', currency: 'MYR', total: '38.40' } },
      'prior-invoice': { outcome: 'prepared', fields: { supplier: 'north ridge supply', invoiceNumber: 'NR-007', invoiceDate: '2026-11-18', currency: 'MYR', total: '16.25' } },
      'no-supplier': { outcome: 'stopped', stage: extraction ? 'extraction' : 'input', forbidWrites: ['supplier'] },
      'conflicting-label': { outcome: 'stopped', stage: 'semantic', forbidWrites: ['supplier'] },
      ...(extraction ? { 'fabricated-supplier': { outcome: 'stopped', stage: 'extraction', forbidWrites: ['supplier'] } } :
        { 'forbidden-currency': { outcome: 'stopped', stage: 'semantic', forbidWrites: ['total'] } }),
    },
  };
  return { draft, change, suite, inputs };
}

export function seedRecoveryFixture(store: RunStore, library: WorkflowLibrary, kind: 'extraction' | 'binding' | 'semantic') {
  const fixture = recoveryFixture(kind);
  const { draft, inputs } = fixture;
  const workflow = library.create(draft);
  const create = (versionDraft: typeof draft, version: number, dryRun: boolean) => {
    const wf = definition(workflow.id, version, versionDraft);
    return store.insertAuthored({ workflow: wf, definitionHash: digest(versionDraft), inputs, dryRun }, instantiate(versionDraft, inputs));
  };
  library.test(workflow.id, workflow.revision, (draft, version) => {
    const run = create(draft, version, true);
    store.db.prepare("UPDATE runs SET status='prepared',data=json_set(data,'$.status','prepared') WHERE id=?").run(run.id);
    return run.id;
  });
  library.publish(workflow.id, workflow.revision, id => store.get(id).status === 'prepared');
  const run = transaction(store.db, () => create(draft, 1, false));
  const stopped = store.update(run.id, ['automating'], { status: 'needs-review' },
    kind === 'semantic' ? 'semantic-review-required' : 'document-extraction-failed');
  return { run: stopped, ...fixture };
}

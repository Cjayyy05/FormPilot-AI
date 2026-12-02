import assert from 'node:assert/strict';
import test from 'node:test';
import { draftFor, sampleAssetFields } from '../src/authoring-model.ts';
import { compileRecording, draftSchema, instantiate, validateDraft } from '../src/authoring-validation.ts';
import { assetCatalog } from '../src/workflows.ts';

const sample = { assetTag: 'SAMPLE-ONE', serial: 'SAMPLE-ONE', assetName: 'Synthetic laptop' };

test('recording compilation keeps the final edit, redacts unmatched text and leaves ambiguous bindings unresolved', () => {
  const draft = compileRecording('Recorded workflow', sampleAssetFields(), sample, [
    { kind: 'open', index: 1 },
    { kind: 'input', index: 2, control: 'assetTag', value: 'INTERMEDIATE-EDIT' },
    { kind: 'input', index: 3, control: 'assetTag', value: sample.assetTag },
    { kind: 'input', index: 4, control: 'serial', value: 'UNMATCHED-TEXT-SENTINEL' },
    { kind: 'disclosure', index: 5 },
    { kind: 'input', index: 6, control: 'assetName', value: 'Synthetic  laptop' },
    { kind: 'input', index: 7, control: 'company', value: assetCatalog.company.name },
    { kind: 'input', index: 8, control: 'model', value: assetCatalog.model.name },
    { kind: 'input', index: 9, control: 'status', value: assetCatalog.status.name },
  ]);
  assert.equal(draft.actions.filter(step => 'control' in step && step.control === 'assetTag').length, 1);
  assert.deepEqual(draft.actions[1], { op: 'fill', control: 'assetTag', value: { input: '' }, recordedAt: 3, review: { candidates: ['assetTag', 'serial'] } });
  assert.deepEqual(draft.actions[4], { op: 'fill', control: 'assetName', value: { input: 'assetName' }, recordedAt: 6 });
  assert.deepEqual(draft.actions[5], { op: 'choose', control: 'company', value: { fixed: assetCatalog.company.name }, recordedAt: 7 });
  assert.doesNotMatch(JSON.stringify(draft), /INTERMEDIATE-EDIT|UNMATCHED-TEXT-SENTINEL/);
  assert.equal(validateDraft(draft).filter(issue => issue.includes('Resolve the input')).length, 2);
  assert.match(validateDraft(draft, true)[0], /unsupported actions/);
});

test('authored runs require qualified screens, valid bindings, verification and individual approval', () => {
  const draft = draftFor('Manual workflow', 'snipe-it', true);
  assert.deepEqual(validateDraft(draft), []);
  const invalid = structuredClone(draft);
  invalid.actions.pop();
  invalid.actions[0] = { op: 'open', screen: 'https://example.invalid' };
  invalid.actions[1] = { op: 'fill', control: 'assetTag', value: { input: 'missing' } };
  invalid.actions[4] = { op: 'choose', control: 'company', value: { fixed: 'Different company' } };
  assert.match(validateDraft(invalid).join('\n'), /outside the qualified target/);
  assert.match(validateDraft(invalid).join('\n'), /Resolve the input/);
  assert.match(validateDraft(invalid).join('\n'), /invalid fixed value/);
  assert.match(validateDraft(invalid).join('\n'), /mandatory individual approval/);
  assert.throws(() => draftSchema.parse({ ...draft, actions: [{ op: 'evaluate', code: '() => 0' }] }));
});

test('structured invoice bindings normalize values and retain canonical business validation', () => {
  const draft = draftFor('Invoice workflow', 'simulated-erp', true);
  assert.deepEqual(validateDraft(draft), []);
  const supplied = { supplier: 'Synthetic   Supplier', invoiceNumber: 'INVOICE-01', invoiceDate: '2026/11/29', currency: 'MYR', total: '1,234.5' };
  const run = instantiate(draft, supplied);
  assert.deepEqual(run.fields, { ...supplied, supplier: 'Synthetic Supplier', invoiceDate: '2026-11-29', total: '1234.50' });
  assert.equal(run.invoice?.totalMinor, 123450);
  assert.throws(() => instantiate(draft, { ...supplied, currency: 'ABC' }), /Currency/);
  assert.throws(() => instantiate(draft, { ...supplied, invoiceNumber: supplied.supplier }), /distinct business values/);
  assert.throws(() => instantiate(draft, { ...supplied, destination: 'unknown' }), /does not belong/);
});

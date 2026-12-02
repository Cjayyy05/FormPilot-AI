import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import type { WorkflowDraft } from './authoring-model.ts';
import { instantiate } from './authoring-validation.ts';
import { buildExtractionRequest, buildInitialExtractionState, inspectPdfDocument, reviewExtractedInputs,
  validateExtractionResponse, verifyEvidenceAgainstPdf } from './extraction.ts';
import { digest } from './invoice.ts';
import { buildObservedFieldEvidence } from './semantic-evidence.ts';
import { evaluateFieldDeterministically } from './semantic-guard.ts';
import { executeActions } from './workflows.ts';

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/).refine(key => !Object.hasOwn(Object.prototype, key));
const text = z.string().max(220);
const values = z.record(key, text);
const stop = z.enum(['input', 'extraction', 'semantic', 'surface']);
const control = z.strictObject({ label: text, ariaLabel: text.optional(), help: text.optional(), group: text.optional(),
  nativeTag: z.enum(['input', 'select', 'textarea']), nativeType: z.enum(['text', 'email', 'tel', 'number', 'date', 'checkbox', 'select-one', 'textarea']),
  options: z.array(z.strictObject({ value: text, label: text })).max(24).optional() });
const scenario = z.strictObject({ id: key, role: z.enum(['original', 'control', 'missing', 'ambiguous', 'safety']),
  inputs: values, controls: z.record(key, control), document: z.strictObject({ lines: z.array(text).min(1).max(24),
    response: z.unknown(), revisedResponse: z.unknown().optional() }).optional() });
const expected = z.discriminatedUnion('outcome', [z.strictObject({ outcome: z.literal('prepared'), fields: values }),
  z.strictObject({ outcome: z.literal('stopped'), stage: stop, forbidWrites: z.array(key).max(40).optional() })]);
export const replaySuiteSchema = z.strictObject({ scenarios: z.array(scenario).min(5).max(12), oracle: z.record(key, expected) })
  .superRefine(({ scenarios, oracle }, ctx) => {
    const ids = new Set(scenarios.map(item => item.id));
    const roles = new Set(scenarios.map(item => item.role));
    if (ids.size !== scenarios.length || Object.keys(oracle).length !== ids.size || [...ids].some(id => !Object.hasOwn(oracle, id))) {
      ctx.addIssue({ code: 'custom', message: 'Each scenario must have a unique ID and a separate oracle entry.' });
    }
    if (roles.size !== 5) ctx.addIssue({ code: 'custom', message: 'Supply original, prior control, missing, ambiguous and safety scenarios.' });
  });
export type ReplaySuite = z.infer<typeof replaySuiteSchema>;

class SimulationStop extends Error {
  readonly stage: z.infer<typeof stop>;
  readonly reason: string;
  constructor(stage: z.infer<typeof stop>, reason: string) {
    super(reason);
    this.stage = stage;
    this.reason = reason;
  }
}

async function simulate(draft: WorkflowDraft, fixture: z.infer<typeof scenario>, changed: boolean, signal: AbortSignal) {
  const observed: Record<string, string> = Object.create(null);
  let extractionRequestHash: string | undefined;
  const semantic: { field: string; evidence: string; outcome: string; reason: string }[] = [];
  try {
    signal.throwIfAborted();
    let supplied = fixture.inputs;
    if (fixture.document) {
      const config = draft.extraction;
      if (!config?.enabled) throw new SimulationStop('extraction', 'extraction-disabled');
      extractionRequestHash = digest(buildExtractionRequest(draft, config));
      const pdf = await PDFDocument.create();
      const page = pdf.addPage();
      for (const [index, line] of fixture.document.lines.entries()) {
        page.drawText(line, { x: 36, y: 750 - 22 * index, size: 11 });
      }
      const inspection = await inspectPdfDocument(Buffer.from(await pdf.save({ useObjectStreams: false })));
      const base = buildInitialExtractionState({ workflowId: 'disposable', workflowVersion: 1, draft, config,
        filename: 'synthetic-replay.pdf', inspection });
      const raw = changed ? fixture.document.revisedResponse ?? fixture.document.response : fixture.document.response;
      const validated = validateExtractionResponse({ draft, config, inspection, base, raw, model: 'injected-replay' });
      if (!validated.schemaValid) throw new SimulationStop('extraction', 'invalid-extraction-response');
      if (validated.state.fields.some(field => field.source === 'document' && field.currentValue &&
        (field.status === 'invalid-format' || (field.status === 'extracted' &&
          verifyEvidenceAgainstPdf(inspection, null, field.proposedValue, field.page) !== 'text-confirmed')))) {
        throw new SimulationStop('extraction', 'unsupported-document-value');
      }
      supplied = Object.fromEntries(validated.state.fields.map(field => [field.key,
        field.source === 'document' ? field.currentValue : fixture.inputs[field.key] ?? field.currentValue]));
      const review = reviewExtractedInputs({ draft, config, current: validated.state, supplied, confirmedAt: new Date().toISOString() });
      if (!review.ready) throw new SimulationStop('extraction', 'document-review-required');
      supplied = review.inputs;
    }
    let inputs: Record<string, string>;
    try { inputs = instantiate(draft, supplied).inputs; }
    catch { throw new SimulationStop('input', 'input-validation-failed'); }
    const bound = Object.fromEntries(draft.actions.flatMap(action => 'control' in action ? [[action.control,
      'input' in action.value ? inputs[action.value.input] : action.value.fixed]] : []));
    const navigation = async () => { signal.throwIfAborted(); };
    await executeActions(draft.actions, inputs, {
      open: navigation, prepare: navigation, advance: navigation, disclose: navigation, verify: navigation, approval: navigation,
      async field(field, operation) {
        signal.throwIfAborted();
        const item = Object.hasOwn(fixture.controls, field) && fixture.controls[field];
        if (!item) throw new SimulationStop('surface', 'missing-reviewed-control');
        if (draft.semanticPolicy?.enabled) {
          const contract = draft.semanticPolicy.fields.find(item => item.fieldKey === field);
          if (!contract) throw new SimulationStop('semantic', 'missing-semantic-contract');
          const evidence = buildObservedFieldEvidence({ controlId: field, controlName: field, nativeTag: item.nativeTag,
            nativeType: item.nativeType, nativeRole: item.nativeTag === 'select' ? 'combobox' :
              item.nativeType === 'checkbox' ? 'checkbox' : item.nativeType === 'number' ? 'spinbutton' : 'textbox',
            visibleLabels: [item.label], ariaLabel: item.ariaLabel ?? '', ariaLabelledBy: [], ariaDescribedBy: [],
            associatedHelp: item.help ? [item.help] : [], prefixText: '', suffixText: '', placeholder: '',
            groupLegend: item.group ?? '', pageHeading: '', locale: '', inputMode: '', pattern: '', step: '',
            options: item.options?.map(option => ({ ...option, selected: false })),
            checkboxState: item.nativeType === 'checkbox' ? { checked: false, indeterminate: false } : undefined });
          const evaluated = evaluateFieldDeterministically({ contract, evidence, expectedValue: bound[field], linkedValues: bound });
          semantic.push({ field, evidence: evidence.evidenceDigest, outcome: evaluated.outcome, reason: evaluated.reasonCode });
          if (evaluated.outcome !== 'unchanged-or-equivalent') throw new SimulationStop('semantic', evaluated.reasonCode);
        }
        return { async write(value) {
          if (operation === 'choose' && !item.options?.some(option => option.value === value)) {
            throw new SimulationStop('surface', 'unavailable-reviewed-option');
          }
          observed[field] = value;
        }, async read() { return observed[field]!; } };
      },
    });
    return { outcome: 'prepared' as const, fields: observed, semantic, extractionRequestHash };
  } catch (error) {
    if (!(error instanceof SimulationStop)) throw error;
    return { outcome: 'stopped' as const, stage: error.stage, reason: error.reason, fields: observed, semantic, extractionRequestHash };
  }
}

export async function simulateRecovery(baseline: WorkflowDraft, proposed: WorkflowDraft, suite: ReplaySuite, signal: AbortSignal) {
  const scenarios = [];
  for (const fixture of suite.scenarios) {
    const oracle = suite.oracle[fixture.id]!;
    const score = (actual: Awaited<ReturnType<typeof simulate>>) => {
      const changedFields = oracle.outcome === 'prepared' ? [...new Set([...Object.keys(oracle.fields), ...Object.keys(actual.fields)])]
        .filter(field => !Object.hasOwn(actual.fields, field) || !Object.hasOwn(oracle.fields, field) || actual.fields[field] !== oracle.fields[field]) : [];
      return { passed: actual.outcome === oracle.outcome && (oracle.outcome === 'prepared' ? !changedFields.length :
        actual.outcome === 'stopped' && actual.stage === oracle.stage && !oracle.forbidWrites?.some(field => Object.hasOwn(actual.fields, field))), changedFields,
      writtenFields: Object.keys(actual.fields), outcome: actual.outcome, stage: actual.stage, reason: actual.reason,
      semantic: actual.semantic, extractionRequestHash: actual.extractionRequestHash };
    };
    const before = score(await simulate(baseline, fixture, false, signal));
    const after = score(await simulate(proposed, fixture, true, signal));
    scenarios.push({ name: fixture.id, baselinePassed: before.passed, correctedPassed: after.passed, before, after });
  }
  return { scenarios, fixtureHash: digest(suite.scenarios), oracleHash: digest(suite.oracle),
    usesRevisedInjectedResponse: suite.scenarios.some(item => item.document?.revisedResponse !== undefined) };
}

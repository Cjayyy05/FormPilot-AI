import { z } from 'zod';
import { byoaWorkflowConfigSchema, semanticPolicyConfigSchema, verificationContractSchema } from './contracts.ts';
import {
  actionChoices,
  actionKey,
  actionName,
  allowedNormalizationsFor,
  authoredTargets,
  authoringTargets,
  compatibleFieldType,
  draftFor,
  extractionNormalizations,
  inputFieldTypes,
  missingPolicies,
} from './authoring-model.ts';
import type { WorkflowDraft } from './authoring-model.ts';
import { normalizeBooleanValue, normalizeDateValue, normalizeNumberValue } from './extraction.ts';
import { amountText, editorSchema, fieldsFromInvoice, moneyMinor, trim, validateEditor } from './invoice.ts';
import { assetInputSchema } from './snipe-contract.ts';
import { assetWorkflow, invoiceScreens, invoiceWorkflow, leadWorkflow } from './workflows.ts';
import { leadSchema } from './lead-contract.ts';
import type { Action, InputField, Workflow } from './workflows.ts';

export const fieldKey = z.string().max(40).regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine(key => !['constructor', 'prototype'].includes(key));
const text = z.string().max(160);
export const fieldSchema = z.strictObject({
  key: fieldKey, label: z.string().trim().min(1).max(80), type: z.enum(inputFieldTypes), required: z.boolean(),
  options: z.array(text.trim().min(1)).max(20).optional(), defaultValue: text.optional(), maxLength: z.int().min(1).max(160).optional(),
});
export const extractionFieldSchema = z.strictObject({
  fieldKey,
  source: z.enum(['document', 'manual']),
  meaning: z.string().trim().max(240).optional(),
  instruction: z.string().trim().max(400).optional(),
  aliases: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
  expectedFormat: z.string().trim().max(120).optional(),
  normalization: z.array(z.enum(extractionNormalizations)).max(6).optional(),
  missingPolicy: z.enum(missingPolicies).optional(),
});
export const extractionConfigSchema = z.strictObject({
  enabled: z.boolean(),
  documentType: z.string().trim().max(100).optional(),
  instructions: z.string().trim().max(600).optional(),
  maxPages: z.int().min(1).max(5).optional(),
  fields: z.array(extractionFieldSchema).max(16),
});
const actionMetadata = { label: z.string().trim().max(80).optional(), recordedAt: z.int().positive().max(1000).optional() };
const actionSchema = z.union([
  z.strictObject({ op: z.enum(['open', 'prepare', 'advance', 'disclose', 'verify', 'approval']), screen: z.string().max(60), ...actionMetadata }),
  z.strictObject({ op: z.enum(['fill', 'choose', 'check', 'uncheck']), control: z.string().max(60), ...actionMetadata,
    value: z.union([z.strictObject({ input: z.union([fieldKey, z.literal('')]) }), z.strictObject({ fixed: text })]),
    review: z.strictObject({ candidates: z.array(fieldKey).max(16), fixed: text.optional() }).optional(),
  }),
]);
export const draftSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  target: z.enum(authoredTargets),
  fields: z.array(fieldSchema).max(16),
  actions: z.array(actionSchema).max(40),
  extraction: extractionConfigSchema.optional(),
  semanticPolicy: semanticPolicyConfigSchema.optional(),
  applicationProfileId: z.string().trim().min(1).max(80).optional(),
  applicationProfileRevision: z.int().positive().optional(),
  byoaConfig: byoaWorkflowConfigSchema.optional(),
  verificationContract: verificationContractSchema.optional(),
});
export const inputSchema = z.record(fieldKey, text);

export function normalized(type: InputField['type'], value: string) {
  const clean = type === 'identifier' ? value.trim() : trim(value);
  switch (type) {
    case 'date': return normalizeDateValue(clean) ?? clean;
    case 'decimal': {
      const minor = moneyMinor(clean);
      return minor === undefined ? clean : amountText(minor);
    }
    case 'number': return normalizeNumberValue(clean) ?? clean;
    case 'boolean': return normalizeBooleanValue(clean) ?? clean;
    default: return clean;
  }
}

function validValue(field: InputField, value: string) {
  if (!value.trim() || value.length > (field.maxLength ?? 160) || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (field.type === 'date') return normalizeDateValue(value) !== undefined;
  if (field.type === 'decimal') return (moneyMinor(value) ?? 0) > 0;
  if (field.type === 'number') return normalizeNumberValue(value) !== undefined;
  if (field.type === 'boolean') return normalizeBooleanValue(value) !== undefined;
  if (field.type === 'choice') return field.options?.includes(value.trim()) ?? false;
  return true;
}

export function validateDraft(draft: WorkflowDraft, blockedRecording = false) {
  const issues: string[] = [];
  const fields = new Map<string, InputField>();
  if (blockedRecording) issues.push('This recording contains unsupported actions. Record the qualified flow again or create a separate manual draft.');
  for (const field of draft.fields) {
    if (fields.has(field.key)) issues.push(`Input key ${field.key} is used more than once.`);
    fields.set(field.key, field);
    if (field.type === 'choice' && (!field.options?.length || new Set(field.options).size !== field.options.length)) {
      issues.push(`${field.label} needs distinct allowed choices.`);
    }
    if (field.type !== 'choice' && field.options?.length) issues.push(`${field.label} only accepts choices when its type is Choice.`);
    if (field.defaultValue !== undefined && !validValue(field, field.defaultValue)) issues.push(`${field.label} has an invalid default.`);
  }
  if (draft.target === 'byoa') {
    if (!draft.applicationProfileId) issues.push('Select a registered BYOA application profile.');
    if (!draft.byoaConfig || draft.byoaConfig.controls.length === 0) {
      issues.push('Configure at least one supported BYOA form control.');
    }
    if (!draft.semanticPolicy?.enabled || draft.semanticPolicy.fields.length === 0) {
      issues.push('BYOA workflows must enable and confirm Semantic Drift Protection from their first publication.');
    }
    const semantics = new Set(draft.semanticPolicy?.fields.map(field => field.fieldKey));
    const byoaControls = new Map((draft.byoaConfig?.controls ?? []).map(c => [c.key, c]));
    const byoaDisclosures = new Set((draft.byoaConfig?.disclosures ?? []).map(d => d.id));
    const contextual = draft.byoaConfig?.contextualForm;
    if (contextual) {
      byoaDisclosures.add('context-parent');
      byoaDisclosures.add('context-dialog');
      const [, parent, dialog, ...remaining] = draft.actions;
      if (parent?.op !== 'disclose' || parent.screen !== 'context-parent' || dialog?.op !== 'disclose' ||
        dialog.screen !== 'context-dialog' || remaining.some(action => action.op === 'disclose')) {
        issues.push('Select the reviewed parent and open its dialog in order before entering fields.');
      }
      if (draft.verificationContract?.consequentialBoundary?.triggerSelector !== contextual.submitSelector ||
        draft.byoaConfig?.formSelector !== `${contextual.dialogSelector} form`) {
        issues.push('The business form and held create control must match the recorded dialog.');
      }
    }
    let opened = false;
    let verified = false;
    const seen = new Set<string>();
    for (const action of draft.actions) {
      const key = actionKey(action);
      if (seen.has(key)) { issues.push(`Action ${key} appears more than once.`); continue; }
      seen.add(key);
      if (verified && action.op !== 'approval') issues.push('Only the approval boundary can follow verification.');
      if (action.op === 'open') {
        if (draft.actions[0] !== action) issues.push('Open the registered BYOA start page first.');
        opened = true;
      } else if (action.op === 'disclose') {
        if (!opened || !byoaDisclosures.has(action.screen)) issues.push(`Disclosure "${action.screen}" is not declared in this BYOA workflow.`);
      } else if (action.op === 'verify') {
        if (!opened) issues.push('Open the start page before verification.');
        verified = true;
      } else if (action.op === 'approval') {
        if (!verified || draft.actions.at(-1) !== action) issues.push('Place individual approval last, after verification.');
      } else if ('control' in action) {
        if (!opened) issues.push(`Action ${key} must follow opening the BYOA start page.`);
        const ctrl = byoaControls.get(action.control);
        if (!ctrl) {
          issues.push(`Control "${action.control}" is not declared in byoaConfig.`);
          continue;
        }
        if (!semantics.has(action.control)) issues.push(`Confirm a semantic contract for ${ctrl.label}.`);
        if ('input' in action.value) {
          const field = fields.get(action.value.input);
          if (!field || action.review) issues.push(`Resolve the input or fixed value for ${ctrl.label}.`);
        }
      }
    }
    if (!opened) issues.push('Add the starting page open step.');
    if (!verified) issues.push('Add the mandatory verification checkpoint.');
    if (!draft.actions.some(a => a.op === 'approval')) issues.push('Add the mandatory individual approval boundary.');
    if (draft.verificationContract?.assurance &&
      (draft.verificationContract.assurance.level === 1) !== (draft.verificationContract.mode === 'preparation-only')) {
      issues.push('Select a workflow mode that matches the requested assurance level.');
    }
    if (draft.verificationContract?.assurance || draft.verificationContract?.mode === 'verified-submission') {
      const { businessKeyFields, consequentialBoundary, duplicateLookup, detailVerification } = draft.verificationContract;
      if (!consequentialBoundary || !duplicateLookup?.resultKeyFields || !duplicateLookup.resultReadySelector ||
        !duplicateLookup.totalCountSelector || (!duplicateLookup.emptyStateSelector && !duplicateLookup.emptyStateText) ||
        (!detailVerification?.idLandmarkSelector && !detailVerification?.idFromExactDetailUrl)) {
        issues.push('Verified preparation and submission require a held request, exact lookup and independent stable-ID detail.');
      }
      if (draft.verificationContract.assurance && draft.verificationContract.preparedEvidenceMode !== 'held-request') {
        issues.push('This assurance level requires holding the exact create request.');
      }
      if (draft.verificationContract.assurance?.level === 3 && !detailVerification?.attemptTokenSelector) {
        issues.push('Attempt-correlated recovery requires independent readback of the persisted attempt token.');
      }
      if (duplicateLookup && (duplicateLookup.businessKeyFields.length !== businessKeyFields.length ||
        duplicateLookup.businessKeyFields.some((key, idx) => key !== businessKeyFields[idx]))) {
        issues.push('The duplicate lookup must use the same workflow business key.');
      }
      const bound = new Set(draft.actions.flatMap(action => 'control' in action ? [action.control] : []));
      if (consequentialBoundary && [...bound].some(key => !Object.values(consequentialBoundary.fieldMappings).includes(key))) {
        issues.push('Map every written business control to the held request.');
      }
      if (detailVerification && [...bound].some(key => !detailVerification.fields.some(field => field.fieldKey === key))) {
        issues.push('Map every written business control to an independent stored field.');
      }
      if (businessKeyFields.some(key => !bound.has(key))) issues.push('Every business key field must be a bound control.');
    }
  } else {
  const scope = authoringTargets[draft.target];
  const allowed = new Set(actionChoices(draft.target).map(actionKey));
  const seen = new Set<string>();
  let screen = '';
  let located = false;
  let verified = false;
  for (const action of draft.actions) {
    const key = actionKey(action);
    const name = actionName(draft.target, action);
    if (!allowed.has(key)) { issues.push(`${name} is outside the qualified target.`); continue; }
    if (seen.has(key)) { issues.push(`${name} appears more than once.`); continue; }
    if (verified && action.op !== 'approval') issues.push('Only the approval boundary can follow verification.');
    seen.add(key);
    if (action.op === 'open') {
      if (draft.actions[0] !== action) issues.push('The qualified starting screen must be first.');
      screen = scope.start;
    } else if (action.op === 'prepare') {
      if (screen !== (draft.target === 'snipe-it' ? 'asset-create' : action.screen)) issues.push(`${name} is on the wrong screen.`);
      located = true;
    } else if (action.op === 'advance') {
      const current = invoiceScreens[action.screen as keyof typeof invoiceScreens];
      if (screen !== action.screen || !located || current.fields.some(control => !seen.has(`fill:${control}`))) issues.push(`${name} requires its screen and all its fields.`);
      screen = current.next;
      located = false;
    } else if (action.op === 'verify') {
      if (screen !== scope.finish || scope.controls.some(control => !seen.has(`fill:${control.key}`) && !seen.has(`choose:${control.key}`))) {
        issues.push('Verification requires every qualified control and the final review screen.');
      }
      verified = true;
    } else if (action.op === 'approval') {
      if (!verified || draft.actions.at(-1) !== action) issues.push('Place individual approval last, after verification.');
    } else if ('control' in action) {
      const control = scope.controls.find(field => field.key === action.control)!;
      const onScreen = draft.target !== 'simulated-erp' ? screen === scope.start : located &&
        Object.entries(invoiceScreens).some(([page, step]) => page === screen && step.fields.some(field => field === action.control));
      if (!onScreen) issues.push(`${name} needs its qualified screen and controls first.`);
      if ('fixed' in action.value) {
        const value = action.value.fixed;
        if (!validValue(control, value) || (draft.target === 'snipe-it' &&
          !assetInputSchema.shape[action.control as keyof typeof assetInputSchema.shape].safeParse(value.trim()).success)) issues.push(`${control.label} has an invalid fixed value.`);
        if (control.key === 'assetTag') issues.push('Bind Asset tag to a required input so each execution can identify a fresh asset.');
      } else {
        const field = fields.get(action.value.input);
        if (!field || action.review) issues.push(`Resolve the input or fixed value for ${control.label}.`);
        else if (!compatibleFieldType(control.type, field.type) || (!field.required && field.defaultValue === undefined) ||
          (control.key === 'assetTag' && (!field.required || field.defaultValue !== undefined)) ||
          (control.options && field.options?.some(option => !control.options?.includes(option)))) {
          issues.push(`${field.label} is incompatible with ${control.label}. Check type, required setting, default and allowed values.`);
        }
      }
      if (action.review && 'fixed' in action.value) issues.push(`Confirm the fixed value for ${control.label}.`);
    }
  }
  if (!seen.has(`open:${scope.start}`)) issues.push('Add the qualified starting screen.');
  if (!seen.has(`verify:${scope.finish}`)) issues.push('Add the mandatory verification checkpoint.');
  if (!seen.has(`approval:${scope.finish}`)) issues.push('Add the mandatory individual approval boundary.');
  }

  if (draft.extraction) {
    const ext = draft.extraction;
    if (ext.maxPages !== undefined && (!Number.isInteger(ext.maxPages) || ext.maxPages < 1 || ext.maxPages > 5)) {
      issues.push('Document extraction page limit must be between 1 and 5 pages.');
    }
    const seenExt = new Set<string>();
    let docFieldCount = 0;
    for (const item of ext.fields) {
      if (seenExt.has(item.fieldKey)) {
        issues.push(`Extraction field ${item.fieldKey} is configured more than once.`);
        continue;
      }
      seenExt.add(item.fieldKey);
      const field = fields.get(item.fieldKey);
      if (!field) {
        issues.push(`Extraction field ${item.fieldKey} does not match any workflow input.`);
        continue;
      }
      if (item.source === 'document') {
        docFieldCount++;
        if (ext.enabled && !item.meaning?.trim() && !item.instruction?.trim()) {
          issues.push(`${field.label} needs a business meaning or extraction instruction.`);
        }
      }
      if (item.normalization?.length) {
        const allowedRules = new Set(allowedNormalizationsFor(field.type));
        if (new Set(item.normalization).size !== item.normalization.length) {
          issues.push(`${field.label} lists duplicate normalization rules.`);
        }
        if (item.normalization.some(rule => !allowedRules.has(rule))) {
          issues.push(`${field.label} includes a normalization rule incompatible with type ${field.type}.`);
        }
      }
      if (item.missingPolicy === 'use-default' && (field.defaultValue === undefined || !validValue(field, field.defaultValue))) {
        issues.push(`${field.label} uses "use default" when missing, so it needs a valid default value.`);
      }
      if (item.missingPolicy === 'allow-empty' && field.required) {
        issues.push(`${field.label} is required and cannot allow empty values when missing.`);
      }
    }
    if (ext.enabled && docFieldCount === 0) {
      issues.push('Configure at least one document-extracted field when AI document extraction is enabled.');
    }
  }

  if (draft.semanticPolicy) {
    const sem = draft.semanticPolicy;
    const seenSem = new Set<string>();
    const actionControls = new Set(draft.actions.flatMap(action => ('control' in action ? [action.control] : [])));
    for (const item of sem.fields) {
      if (seenSem.has(item.fieldKey)) {
        issues.push(`Semantic field contract for ${item.fieldKey} is configured more than once.`);
        continue;
      }
      seenSem.add(item.fieldKey);
      if (!actionControls.has(item.fieldKey) && !fields.has(item.fieldKey)) {
        issues.push(`Semantic field contract ${item.fieldKey} does not match any workflow control or input.`);
      }
      if (!item.businessName.trim() || !item.meaning.trim()) {
        issues.push(`Semantic field contract ${item.fieldKey} needs a business name and intended meaning.`);
      }
    }
    if (sem.enabled && sem.fields.length === 0) {
      issues.push('Confirm at least one semantic field contract when Semantic Drift Protection is enabled.');
    }
  }
  return [...new Set(issues)];
}

export function definition(id: string, version: number, draft: WorkflowDraft): Workflow {
  if (draft.target === 'byoa') {
    return {
      ...draft,
      id,
      version,
      targetName: `BYOA · ${draft.byoaConfig?.recordType ?? draft.applicationProfileId ?? 'Application'}`,
      inputSource: draft.extraction?.enabled ? 'Document or manual input' : 'Structured input',
      description: 'No-code BYOA workflow',
      approval: 'individual',
      verification: draft.verificationContract?.mode === 'verified-submission'
        ? 'Held write validation, exact duplicate lookup, and independent stored-record verification'
        : 'Semantic checks and verified preparation (preparation-only)',
    };
  }
  const builtIn = draft.target === 'espocrm' ? leadWorkflow : draft.target === 'snipe-it' ? assetWorkflow : invoiceWorkflow;
  return {
    ...builtIn,
    ...draft,
    id,
    version,
    inputSource: draft.extraction?.enabled ? 'Document or manual input' : 'Structured input',
    description: 'User-authored workflow',
  };
}

export function instantiate(draft: WorkflowDraft, supplied: Record<string, string>) {
  const issues = validateDraft(draft);
  if (issues.length) throw new Error(issues[0]);
  if (Object.keys(supplied).some(key => !draft.fields.some(field => field.key === key))) throw new Error('An input does not belong to this workflow version.');
  const inputs: Record<string, string> = Object.create(null);
  for (const field of draft.fields) {
    const value = supplied[field.key]?.trim() || field.defaultValue?.trim();
    if (!value && !field.required) continue;
    if (!value || !validValue(field, value)) throw new Error(`${field.label} is required or its value is invalid.`);
    inputs[field.key] = (draft.target === 'snipe-it' || draft.target === 'byoa') && (field.type === 'text' || field.type === 'identifier')
      ? value
      : normalized(field.type, value);
  }
  const intent = Object.fromEntries(draft.actions.flatMap(action => 'control' in action ? [[action.control,
    ('input' in action.value ? (inputs[action.value.input] ?? '') : action.value.fixed).trim()]] : []));
  if (draft.target === 'byoa') return { inputs, byoaInput: intent };
  if (draft.target === 'espocrm') return { inputs, leadInput: leadSchema.parse(intent) };
  if (draft.target === 'snipe-it') return { inputs, assetInput: assetInputSchema.parse(intent) };
  const { invoice, errors } = validateEditor(editorSchema.parse(intent));
  if (!invoice) throw new Error(Object.values(errors)[0] ?? 'Invoice values failed business validation.');
  return { inputs, fields: fieldsFromInvoice(invoice), invoice };
}

export function compileRecording(name: string, fields: InputField[], sample: Record<string, string>, events: readonly {
  index: number; kind: 'open' | 'disclosure' | 'input'; control?: string; value?: string;
}[], target: 'snipe-it' | 'espocrm' = 'snipe-it'): WorkflowDraft {
  const screen = authoringTargets[target].start;
  const actions: Action[] = [];
  for (const event of events) {
    if (event.kind === 'open') actions.push({ op: 'open', screen, recordedAt: event.index });
    if (event.kind === 'disclosure' && !actions.some(action => action.op === 'prepare')) {
      actions.push({ op: 'prepare', screen: 'optional-information', recordedAt: event.index });
    }
    if (event.kind !== 'input' || event.value === undefined) continue;
    const control = authoringTargets[target].controls.find(item => item.key === event.control);
    if (!control) continue;
    const observed = event.value;
    const candidates = fields.filter(field => compatibleFieldType(control.type, field.type) && Object.hasOwn(sample, field.key) &&
      normalized(control.type, sample[field.key]) === normalized(control.type, observed)).map(field => field.key);
    const fixed = control.options?.find(option => option === observed);
    const value = candidates.length === 1 ? { input: candidates[0] } : candidates.length === 0 && fixed ? { fixed } : { input: '' };
    const prior = actions.findIndex(action => 'control' in action && action.control === control.key);
    if (prior >= 0) actions.splice(prior, 1);
    actions.push({ op: control.type === 'choice' ? 'choose' : 'fill', control: control.key, value, recordedAt: event.index,
      ...('input' in value && !value.input ? { review: { candidates, ...(fixed ? { fixed } : {}) } } : {}) });
  }
  return { ...draftFor(name, target), fields, actions: [...actions,
    { op: 'verify', screen }, { op: 'approval', screen }] };
}

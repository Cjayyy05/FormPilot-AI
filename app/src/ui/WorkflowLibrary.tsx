import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  dateInputFormats,
  dateRoles,
  defaultSemanticContractForControl,
  defaultSemanticPolicyFor,
  semanticControlTypes,
  semanticRoles,
  unitDimensions,
  workflowProtectionStatus,
} from '../contracts-model.ts';
import type { SemanticFieldContract, SemanticPolicyConfig } from '../contracts-model.ts';
import {
  actionChoices,
  actionKey,
  actionName,
  allowedNormalizationsFor,
  authoredTargets,
  authoringTargets,
  compatibleFieldType,
  defaultExtractionField,
  defaultExtractionFor,
  sampleAssetFields,
  screenLabels,
} from '../authoring-model.ts';
import type {
  AuthoredTarget,
  ExtractionConfig,
  ExtractionFieldConfig,
  ExtractionNormalization,
  LibraryEntry,
  MissingPolicy,
  RecordingStatus,
  WorkflowDraft,
} from '../authoring-model.ts';
import type { Action, InputField, Workflow } from '../workflows.ts';
import { PdfUploadZone } from './PdfUploadZone.tsx';
import { ByoaVerificationEditor } from './ByoaVerificationEditor.tsx';
import { ByoaContextFields, emptyContextualForm } from './ByoaContextFields.tsx';
import { GuidedWorkflowBuilder } from './GuidedWorkflowBuilder.tsx';
import { api, jsonRequest } from './model.ts';
import type { Detail } from './model.ts';
import type { ApplicationProfileContract, ByoaContextualForm, SessionIdentityContract } from '../contracts.ts';
import type { ByoaRecordingStatus } from '../byoa-recorder.ts';

type Collection = { workflows: Workflow[]; library: LibraryEntry[] };
type View = 'library' | 'guided' | 'create' | 'record' | 'editor' | 'run' | 'version';
const request = <T,>(url: string, data: unknown, method = 'POST') => api<T>(url, jsonRequest(method, data));
const types = {
  text: 'Text',
  identifier: 'Identifier',
  number: 'Number',
  decimal: 'Amount',
  date: 'Date',
  boolean: 'Boolean',
  choice: 'Choice',
} as const;
const normalizationLabels: Record<ExtractionNormalization, string> = {
  trim: 'Trim whitespace',
  uppercase: 'Uppercase',
  lowercase: 'Lowercase',
  'iso-date': 'ISO date (YYYY-MM-DD)',
  'decimal-2': '2-decimal amount',
  'strip-currency': 'Strip currency prefix',
  'preserve-identifier': 'Preserve leading zeros',
};
const missingPolicyLabels: Record<MissingPolicy, string> = {
  'manual-review': 'Require manual completion',
  'use-default': 'Use configured default',
  'allow-empty': 'Leave empty (optional)',
};
const initialRecording: RecordingStatus = { state: 'idle', events: [] };

function Panel({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return <section className="surface" id={id}><div className="surface-header"><h2>{title}</h2></div><div className="surface-body view-stack">{children}</div></section>;
}

function ValueForm({ fields, values, onChange, id }: {
  fields: readonly InputField[]; values: Record<string, string>; onChange: (values: Record<string, string>) => void; id: string;
}) {
  return <div className="field-grid">{fields.map(field => {
    const control = `${id}-${field.key}`;
    const props = { id: control, value: values[field.key] ?? field.defaultValue ?? '', required: field.required,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => onChange({ ...values, [field.key]: event.target.value }) };
    return <div className="field" key={field.key}>
      <label htmlFor={control}>{field.label}{!field.required && ' (optional)'}</label>
      {field.type === 'choice' ? <select {...props}><option value="">Select a value</option>{field.options?.map(option => <option key={option}>{option}</option>)}</select> :
        field.type === 'boolean' ? <select {...props}><option value="">Select yes or no</option><option value="true">True / Yes</option><option value="false">False / No</option></select> :
        <input {...props} type={field.type === 'date' ? 'date' : 'text'} inputMode={field.type === 'decimal' || field.type === 'number' ? 'decimal' : undefined}
          maxLength={field.maxLength ?? 160} autoComplete="off" />}
    </div>;
  })}</div>;
}

function FieldRows({ fields, onChange, sample = false }: { fields: InputField[]; onChange: (fields: InputField[]) => void; sample?: boolean }) {
  const add = () => {
    let suffix = fields.length + 1;
    while (fields.some(field => field.key === `input${suffix}`)) suffix++;
    onChange([...fields, { key: `input${suffix}`, label: `Input ${suffix}`, type: 'text', required: true }]);
  };
  return <>
    {fields.map((field, index) => {
      const edit = (changes: Partial<InputField>) => onChange(fields.map((item, i) => i === index ? { ...item, ...changes } : item));
      const label = (name: string) => `${name} ${index + 1}`;
      return <div className="workflow-field-row" key={index}>
        <label className="field">Display label<input aria-label={label('Display label')} value={field.label} maxLength={80} onChange={e => edit({ label: e.target.value })} /></label>
        <label className="field">Field name<input aria-label={label('Field name')} value={field.key} maxLength={40} onChange={e => edit({ key: e.target.value })} /></label>
        <label className="field">Type<select aria-label={label('Input type')} value={field.type} onChange={e => edit({ type: e.target.value as InputField['type'], options: undefined, defaultValue: undefined })}>
          {Object.entries(types).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select></label>
        <label className="checkbox-row"><input type="checkbox" aria-label={label('Required input')} checked={field.required} onChange={e => edit({ required: e.target.checked })} /> Required</label>
        {field.type === 'choice' && <label className="field">Allowed choices<input aria-label={label('Allowed choices')} placeholder="Separate choices with commas" value={field.options?.join(',') ?? ''}
          onChange={e => edit({ options: e.target.value ? e.target.value.split(',') : undefined })} /></label>}
        {!sample && <>
          <label className="field">Default value<input aria-label={label('Default value')} value={field.defaultValue ?? ''} onChange={e => edit({ defaultValue: e.target.value || undefined })} /></label>
          <label className="field">Character limit<input aria-label={label('Character limit')} type="number" min="1" max="160" value={field.maxLength ?? ''}
            onChange={e => edit({ maxLength: e.target.value ? Number(e.target.value) : undefined })} /></label>
        </>}
        <button type="button" className="text-btn workflow-remove" aria-label={label('Remove input')} onClick={() => onChange(fields.filter((_, i) => i !== index))}>Remove input</button>
      </div>;
    })}
    <div><button type="button" className="btn btn-secondary" onClick={add} disabled={fields.length === 16}>Add input</button></div>
  </>;
}

function StepRows({ draft, onChange }: { draft: WorkflowDraft; onChange: (actions: Action[]) => void }) {
  const [choice, setChoice] = useState('');
  const byoa = draft.byoaConfig;
  const choices: Action[] = byoa ? [
    { op: 'open', screen: byoa.startPageId },
    ...(byoa.disclosures ?? []).map((item): Action => ({ op: 'disclose', screen: item.id, label: item.label })),
    ...(byoa.contextualForm ? [
      { op:'disclose', screen:'context-parent', label:'Select reviewed parent' } as const,
      { op:'disclose', screen:'context-dialog', label:'Open reviewed dialog' } as const,
    ] : []),
    ...byoa.controls.flatMap((control): Action[] => {
      if (control.controlType === 'checkbox') return [
        { op: 'check', control: control.key, label: control.label, value: { fixed: 'true' } },
        { op: 'uncheck', control: control.key, label: control.label, value: { fixed: 'false' } },
      ];
      return [{ op: control.controlType === 'select' ? 'choose' : 'fill', control: control.key,
        label: control.label, value: { input: '' } }];
    }),
    { op: 'verify', screen: byoa.startPageId },
    { op: 'approval', screen: byoa.startPageId },
  ] : actionChoices(draft.target);
  function move(index: number, offset: number) {
    const actions = [...draft.actions];
    const [step] = actions.splice(index, 1);
    actions.splice(index + offset, 0, step);
    onChange(actions);
  }
  return <>
    <ol className="workflow-steps">
      {draft.actions.map((action, index) => {
        const edit = (value: Action) => onChange(draft.actions.map((step, i) => i === index ? value : step));
        const position = index + 1;
        const qualified = 'control' in action
          ? workflowControls(draft).find(field => field.key === action.control)
          : undefined;
        const binding = 'control' in action ? bindingLabel(draft, action.value) : undefined;
        return <li key={index}>
          <div className="workflow-step-head">
            <div><strong>{action.label || actionName(draft.target, action)}</strong>
              {'control' in action && <small className={action.review || !binding ? 'field-error' : 'muted-sm'}>
                {action.review || !binding ? 'Binding needs review' : `${'input' in action.value ? 'Input' : 'Fixed'} · ${binding}`}
              </small>}
              {action.recordedAt && <small className="muted-sm">Captured action {action.recordedAt}</small>}
            </div>
            <div className="workflow-actions">
              <button type="button" className="text-btn" aria-label={`Move step ${position} up`} disabled={index === 0} onClick={() => move(index, -1)}>Up</button>
              <button type="button" className="text-btn" aria-label={`Move step ${position} down`} disabled={index === draft.actions.length - 1} onClick={() => move(index, 1)}>Down</button>
              <button type="button" className="text-btn" aria-label={`Remove step ${position}`} onClick={() => onChange(draft.actions.filter((_, i) => i !== index))}>Remove</button>
            </div>
          </div>
          <div className="workflow-step-edit">
            <label className="field">Operation<select aria-label={`Operation ${position}`} value={actionKey(action)} onChange={e => {
              const next = choices.find(option => actionKey(option) === e.target.value);
              if (next) edit({ ...next, label: action.label });
            }}>{choices.map(option => <option key={actionKey(option)} value={actionKey(option)}>{actionName(draft.target, option)}</option>)}</select></label>
            <label className="field">Step label<input aria-label={`Step label ${position}`} value={action.label ?? ''} maxLength={80}
              onChange={e => edit({ ...action, label: e.target.value })} /></label>
            {'control' in action && <>
              <label className="field">Value source<select aria-label={`Value source ${position}`} value={'input' in action.value ? 'input' : 'fixed'} onChange={e =>
                edit({ ...action, value: e.target.value === 'input' ? { input: '' } : { fixed: '' } })}>
                <option value="input">Input field</option><option value="fixed">Fixed value</option>
              </select></label>
              {'input' in action.value ? <label className="field">Input field<select aria-label={`Input binding ${position}`} value={action.value.input}
                onChange={e => edit({ ...action, value: { input: e.target.value }, review: undefined })}>
                <option value="">Choose an input</option>
                {draft.fields.filter(field => qualified ? compatibleFieldType(qualified.type, field.type) : false).map(field => <option key={field.key} value={field.key}>{field.label}</option>)}
              </select></label> : <label className="field">Fixed value{qualified?.options ? <select aria-label={`Fixed value ${position}`} value={action.value.fixed}
                onChange={e => edit({ ...action, value: { fixed: e.target.value }, review: undefined })}>
                <option value="">Choose a fixed value</option>{qualified.options.map(option => <option key={option}>{option}</option>)}
              </select> : <input aria-label={`Fixed value ${position}`} maxLength={160} value={action.value.fixed}
                onChange={e => edit({ ...action, value: { fixed: e.target.value }, review: undefined })} />}</label>}
              {action.review && <p className="callout tone-warning workflow-span">{action.review.candidates.length ?
                `Several sample inputs matched: ${action.review.candidates.map(key => draft.fields.find(field => field.key === key)?.label ?? key).join(', ')}. Choose the intended binding.` :
                'No sample input matched. Choose an input or set a fixed value.'}</p>}
            </>}
          </div>
        </li>;
      })}
    </ol>
    <div className="workflow-actions">
      <label className="field">Operation to add<select value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="">Choose an operation</option>{choices.map(item => <option value={actionKey(item)} key={actionKey(item)}>{actionName(draft.target, item)}</option>)}
      </select></label>
      <button type="button" className="btn btn-secondary" disabled={!choice || draft.actions.length === 40} onClick={() => {
        const next = choices.find(item => actionKey(item) === choice);
        if (next) onChange([...draft.actions, next]);
        setChoice('');
      }}>Add step</button>
    </div>
  </>;
}

function workflowControls(draft: WorkflowDraft): readonly InputField[] {
  if (draft.target !== 'byoa') return authoringTargets[draft.target].controls;
  return (draft.byoaConfig?.controls ?? []).map((control): InputField => ({
    key: control.key,
    label: control.label,
    required: control.required ?? true,
    type: control.controlType === 'select' ? 'choice' : control.controlType === 'checkbox' ? 'boolean'
      : control.controlType === 'date' ? 'date' : control.controlType === 'number' ? 'decimal' : 'text',
    ...(control.options ? { options: control.options.map(option => option.label) } : {}),
  }));
}

function SemanticPolicyEditor({ draft, onChange }: { draft: WorkflowDraft; onChange: (policy: SemanticPolicyConfig | undefined) => void }) {
  const policy = draft.semanticPolicy;
  const enabled = Boolean(policy?.enabled);
  const controls = workflowControls(draft);

  function toggleEnabled(next: boolean) {
    if (next) {
      onChange(
        policy && policy.fields.length > 0
          ? { ...policy, enabled: true }
          : defaultSemanticPolicyFor(draft.target, controls, draft.actions),
      );
    } else if (policy) {
      onChange({ ...policy, enabled: false });
    }
  }

  function updateField(fieldKey: string, changes: Partial<SemanticFieldContract>) {
    if (!policy) return;
    const exists = policy.fields.some(f => f.fieldKey === fieldKey);
    const controlMeta = controls.find(c => c.key === fieldKey) ?? draft.fields.find(f => f.key === fieldKey) ?? { key: fieldKey, label: fieldKey, type: 'text' as const, required: true };
    const nextFields = exists
      ? policy.fields.map(f => (f.fieldKey === fieldKey ? { ...f, ...changes } : f))
      : [...policy.fields, { ...defaultSemanticContractForControl(draft.target, controlMeta), ...changes }];
    onChange({ ...policy, fields: nextFields });
  }

  return (
    <div className="view-stack">
      <div className="exec-title-row">
        <label className="checkbox-row">
          <input
            type="checkbox"
            aria-label="Enable Semantic Drift Protection"
            checked={enabled}
            onChange={e => toggleEnabled(e.target.checked)}
          />
          <span>Enable Semantic Drift Protection for this workflow version</span>
        </label>
        <span className={`badge tone-${enabled ? 'success' : 'neutral'}`}>
          {enabled ? 'Semantic Drift Protection enabled' : 'Legacy contract (unprotected)'}
        </span>
      </div>
      <p className="muted-sm">
        {enabled
          ? 'Checks each field’s observable business meaning, currency, units, date format, options, and group context before and after entry — even when the original selector still works.'
          : 'Unmodified legacy workflows continue under their original qualified contract without semantic drift checks. Enable and publish a reviewed version to adopt Semantic Drift Protection.'}
      </p>

      {enabled && policy && (
        <div className="view-stack">
          {controls.map(ctrl => {
            const c = policy.fields.find(f => f.fieldKey === ctrl.key) ?? defaultSemanticContractForControl(draft.target, ctrl);
            return (
              <div className="workflow-ext-card" key={ctrl.key}>
                <div className="workflow-ext-head">
                  <div>
                    <strong>{c.businessName}</strong>{' '}
                    <span className="muted-sm mono">{ctrl.key} · {c.expectedRole} / {c.expectedControlType}</span>
                  </div>
                  <span className="badge tone-info">{c.bindingKind}</span>
                </div>
                <div className="workflow-ext-grid">
                  <label className="field">
                    Business field name
                    <input
                      aria-label={`Semantic name ${ctrl.key}`}
                      value={c.businessName}
                      maxLength={100}
                      onChange={e => updateField(ctrl.key, { businessName: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    Intended business meaning
                    <input
                      aria-label={`Semantic meaning ${ctrl.key}`}
                      value={c.meaning}
                      maxLength={320}
                      onChange={e => updateField(ctrl.key, { meaning: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    Expected role
                    <select
                      aria-label={`Semantic role ${ctrl.key}`}
                      value={c.expectedRole}
                      onChange={e => updateField(ctrl.key, { expectedRole: e.target.value as SemanticFieldContract['expectedRole'] })}
                    >
                      {semanticRoles.map(role => <option key={role} value={role}>{role}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    Expected control type
                    <select
                      aria-label={`Semantic type ${ctrl.key}`}
                      value={c.expectedControlType}
                      onChange={e => updateField(ctrl.key, { expectedControlType: e.target.value as SemanticFieldContract['expectedControlType'] })}
                    >
                      {semanticControlTypes.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    Authorized aliases (comma-separated)
                    <input
                      aria-label={`Semantic aliases ${ctrl.key}`}
                      value={c.authorizedAliases.join(', ')}
                      placeholder="e.g. Vendor Name, Creditor"
                      onChange={e => updateField(ctrl.key, {
                        authorizedAliases: e.target.value.split(',').map(s => s.trim()).filter(Boolean).slice(0, 16),
                      })}
                    />
                  </label>
                  <label className="field">
                    Forbidden concepts (comma-separated)
                    <input
                      aria-label={`Semantic forbidden ${ctrl.key}`}
                      value={c.forbiddenConcepts?.join(', ') ?? ''}
                      placeholder="e.g. Tax Amount, Subtotal"
                      onChange={e => {
                        const list = e.target.value.split(',').map(s => s.trim()).filter(Boolean).slice(0, 16);
                        updateField(ctrl.key, { forbiddenConcepts: list.length ? list : undefined });
                      }}
                    />
                  </label>
                  <label className="field">
                    Currency code (optional)
                    <input
                      aria-label={`Semantic currency ${ctrl.key}`}
                      value={c.currency?.code ?? ''}
                      maxLength={3}
                      placeholder="e.g. MYR"
                      onChange={e => {
                        const code = e.target.value.trim().toUpperCase();
                        updateField(ctrl.key, {
                          currency: code.length === 3 ? { code, precision: c.currency?.precision ?? 2, linkedCurrencyControl: c.currency?.linkedCurrencyControl } : undefined,
                        });
                      }}
                    />
                  </label>
                  <label className="field">
                    Measurement unit (optional)
                    <input
                      aria-label={`Semantic unit ${ctrl.key}`}
                      value={c.unit?.code ?? ''}
                      maxLength={20}
                      placeholder="e.g. kg"
                      onChange={e => {
                        const code = e.target.value.trim();
                        updateField(ctrl.key, {
                          unit: code ? { code, dimension: c.unit?.dimension ?? 'mass' } : undefined,
                        });
                      }}
                    />
                  </label>
                  {c.unit && (
                    <label className="field">
                      Unit dimension
                      <select
                        aria-label={`Semantic unit dimension ${ctrl.key}`}
                        value={c.unit.dimension}
                        onChange={e => updateField(ctrl.key, { unit: { ...c.unit!, dimension: e.target.value as (typeof unitDimensions)[number] } })}
                      >
                        {unitDimensions.map(dim => <option key={dim} value={dim}>{dim}</option>)}
                      </select>
                    </label>
                  )}
                  <label className="field">
                    Date role (optional)
                    <select
                      aria-label={`Semantic date role ${ctrl.key}`}
                      value={c.dateContract?.role ?? ''}
                      onChange={e => {
                        const role = e.target.value as (typeof dateRoles)[number] | '';
                        updateField(ctrl.key, {
                          dateContract: role ? { role, inputFormat: c.dateContract?.inputFormat ?? 'ISO', nativeIso: true } : undefined,
                        });
                      }}
                    >
                      <option value="">None</option>
                      {dateRoles.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </label>
                  {c.dateContract && (
                    <label className="field">
                      Date input format
                      <select
                        aria-label={`Semantic date format ${ctrl.key}`}
                        value={c.dateContract.inputFormat}
                        onChange={e => updateField(ctrl.key, { dateContract: { ...c.dateContract!, inputFormat: e.target.value as (typeof dateInputFormats)[number] } })}
                      >
                        {dateInputFormats.map(fmt => <option key={fmt} value={fmt}>{fmt}</option>)}
                      </select>
                    </label>
                  )}
                  <label className="field">
                    Required group / section (optional)
                    <input
                      aria-label={`Semantic group ${ctrl.key}`}
                      value={c.groupContext?.requiredGroup ?? ''}
                      maxLength={100}
                      placeholder="e.g. Amounts and currency"
                      onChange={e => {
                        const grp = e.target.value.trim();
                        updateField(ctrl.key, {
                          groupContext: grp ? { ...c.groupContext, requiredGroup: grp } : c.groupContext?.allowedGroups?.length ? { ...c.groupContext, requiredGroup: undefined } : undefined,
                        });
                      }}
                    />
                  </label>
                </div>
                {!!c.optionSemantics?.length && <details>
                  <summary>Option meanings</summary>
                  <div className="workflow-ext-grid">
                    {c.optionSemantics.map((option, index) => <label key={option.value} className="field">{option.label}
                      <input value={option.meaning ?? ''} maxLength={200} onChange={e => updateField(ctrl.key, {
                        optionSemantics: c.optionSemantics!.map((item, i) => i === index ? { ...item, meaning: e.target.value || undefined } : item),
                      })} />
                    </label>)}
                  </div>
                </details>}
                {c.checkboxSemantics && <div className="workflow-ext-grid">
                  <label className="field">Checked meaning<input value={c.checkboxSemantics.checkedMeaning} onChange={e =>
                    updateField(ctrl.key, { checkboxSemantics: { ...c.checkboxSemantics!, checkedMeaning: e.target.value } })} /></label>
                  <label className="field">Unchecked meaning<input value={c.checkboxSemantics.uncheckedMeaning} onChange={e =>
                    updateField(ctrl.key, { checkboxSemantics: { ...c.checkboxSemantics!, uncheckedMeaning: e.target.value } })} /></label>
                </div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ExtractionConfigEditor({ draft, onChange }: { draft: WorkflowDraft; onChange: (extraction: ExtractionConfig | undefined) => void }) {
  const ext = draft.extraction;
  const enabled = Boolean(ext?.enabled);
  const fixedBindings = draft.actions.flatMap(action =>
    'control' in action && 'fixed' in action.value
      ? [{ control: action.control, label: workflowControls(draft).find(c => c.key === action.control)?.label ?? action.control, value: action.value.fixed }]
      : []);

  function toggleEnabled(next: boolean) {
    if (next) onChange(ext ? { ...ext, enabled: true } : defaultExtractionFor(draft));
    else if (ext) onChange({ ...ext, enabled: false });
  }

  function updateConfig(changes: Partial<ExtractionConfig>) {
    if (!ext) return;
    onChange({ ...ext, ...changes });
  }

  function updateField(field: InputField, changes: Partial<ExtractionFieldConfig>) {
    if (!ext) return;
    const exists = ext.fields.some(item => item.fieldKey === field.key);
    const nextFields = exists
      ? ext.fields.map(item => item.fieldKey === field.key ? { ...item, ...changes } : item)
      : [...ext.fields, { ...defaultExtractionField(field), ...changes }];
    updateConfig({ fields: nextFields });
  }

  function toggleNorm(field: InputField, current: ExtractionFieldConfig, rule: ExtractionNormalization, checked: boolean) {
    const existing = current.normalization ?? [];
    const next = checked ? [...new Set([...existing, rule])] : existing.filter(item => item !== rule);
    updateField(field, { normalization: next.length ? next : undefined });
  }

  return (
    <div className="view-stack">
      <label className="checkbox-row">
        <input type="checkbox" aria-label="Enable AI document extraction" checked={enabled} onChange={e => toggleEnabled(e.target.checked)} />
        <span>Enable AI document extraction for this workflow</span>
      </label>

      {enabled && ext && (
        <>
          <div className="workflow-ext-grid">
            <label className="field">
              Document type
              <input
                aria-label="Extraction document type"
                value={ext.documentType ?? ''}
                maxLength={100}
                placeholder="e.g. Equipment delivery note or Supplier invoice"
                onChange={e => updateConfig({ documentType: e.target.value || undefined })}
              />
            </label>
            <label className="field">
              Maximum PDF pages
              <select
                aria-label="Extraction max pages"
                value={String(ext.maxPages ?? 3)}
                onChange={e => updateConfig({ maxPages: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n} {n === 1 ? 'page' : 'pages'}</option>)}
              </select>
            </label>
            <label className="field workflow-span">
              Document extraction instructions
              <input
                aria-label="Document extraction instructions"
                value={ext.instructions ?? ''}
                maxLength={600}
                placeholder="Guidance for Gemini on what to extract and what to ignore"
                onChange={e => updateConfig({ instructions: e.target.value || undefined })}
              />
            </label>
          </div>

          {draft.fields.length === 0 ? (
            <p className="muted-sm">Add workflow inputs above to configure document extraction fields.</p>
          ) : (
            <div className="view-stack">
              {draft.fields.map(field => {
                const cfg = ext.fields.find(item => item.fieldKey === field.key) ?? { fieldKey: field.key, source: 'manual' as const };
                const allowedNorms = allowedNormalizationsFor(field.type);
                return (
                  <div className="workflow-ext-card" key={field.key}>
                    <div className="workflow-ext-head">
                      <div>
                        <strong>{field.label}</strong>{' '}
                        <span className="muted-sm mono">
                          {field.key} · {types[field.type]} · {field.required ? 'Required' : 'Optional'}
                          {field.defaultValue ? ` · Default: ${field.defaultValue}` : ''}
                        </span>
                      </div>
                      <label className="field">
                        Value source
                        <select
                          aria-label={`Extraction source ${field.key}`}
                          value={cfg.source}
                          onChange={e => {
                            const nextSource = e.target.value as 'document' | 'manual';
                            updateField(field, nextSource === 'document'
                              ? { ...defaultExtractionField(field), ...cfg, source: 'document' }
                              : { fieldKey: field.key, source: 'manual', meaning: undefined, instruction: undefined, aliases: undefined, expectedFormat: undefined, normalization: undefined, missingPolicy: undefined });
                          }}
                        >
                          <option value="document">Extract from document (AI)</option>
                          <option value="manual">Manual input only</option>
                        </select>
                      </label>
                    </div>

                    {cfg.source === 'document' ? (
                      <>
                        <div className="workflow-ext-grid">
                          <label className="field">
                            Business meaning
                            <input
                              aria-label={`Extraction meaning ${field.key}`}
                              value={cfg.meaning ?? ''}
                              maxLength={240}
                              placeholder="What this field means in the business document"
                              onChange={e => updateField(field, { meaning: e.target.value || undefined })}
                            />
                          </label>
                          <label className="field">
                            Extraction instruction
                            <input
                              aria-label={`Extraction instruction ${field.key}`}
                              value={cfg.instruction ?? ''}
                              maxLength={400}
                              placeholder="Optional disambiguation or placement hints"
                              onChange={e => updateField(field, { instruction: e.target.value || undefined })}
                            />
                          </label>
                          <label className="field">
                            Alternative terminology
                            <input
                              aria-label={`Extraction aliases ${field.key}`}
                              value={cfg.aliases?.join(', ') ?? ''}
                              placeholder="Comma-separated labels, e.g. S/N, Serial No."
                              onChange={e => {
                                const parsed = e.target.value.split(',').map(part => part.trim()).filter(Boolean).slice(0, 12);
                                updateField(field, { aliases: parsed.length ? parsed : undefined });
                              }}
                            />
                          </label>
                          <label className="field">
                            Expected format
                            <input
                              aria-label={`Extraction format ${field.key}`}
                              value={cfg.expectedFormat ?? ''}
                              maxLength={120}
                              placeholder="e.g. YYYY-MM-DD or alphanumeric code"
                              onChange={e => updateField(field, { expectedFormat: e.target.value || undefined })}
                            />
                          </label>
                          <label className="field">
                            If missing in document
                            <select
                              aria-label={`Missing handling ${field.key}`}
                              value={cfg.missingPolicy ?? (field.required ? 'manual-review' : 'allow-empty')}
                              onChange={e => updateField(field, { missingPolicy: e.target.value as MissingPolicy })}
                            >
                              <option value="manual-review">{missingPolicyLabels['manual-review']}</option>
                              <option value="use-default">{missingPolicyLabels['use-default']}</option>
                              <option value="allow-empty">{missingPolicyLabels['allow-empty']}</option>
                            </select>
                          </label>
                        </div>
                        <div className="workflow-ext-norm">
                          <span className="muted-sm">Normalization:</span>
                          {allowedNorms.map(rule => (
                            <label className="checkbox-row" key={rule}>
                              <input
                                type="checkbox"
                                aria-label={`Normalization ${field.key} ${rule}`}
                                checked={Boolean(cfg.normalization?.includes(rule))}
                                onChange={e => toggleNorm(field, cfg, rule, e.target.checked)}
                              />
                              <span>{normalizationLabels[rule]}</span>
                            </label>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p className="muted-sm">Operator enters this value manually during review{field.defaultValue ? ` (default: ${field.defaultValue})` : ''}. Gemini will not extract or invent it.</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {fixedBindings.length > 0 && (
            <div className="doc-ext-fixed">
              <span className="muted-sm">Fixed step bindings (always supplied by workflow configuration, never extracted):</span>
              <div className="doc-ext-badges">
                {fixedBindings.map(fixed => (
                  <span className="badge tone-neutral" key={fixed.control}>{fixed.label}: {fixed.value}</span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function WorkflowLibraryView({ openRun, openBuiltIn, snipeConfigured, espoConfigured, demoMode, busy }: {
  openRun: (id: string) => void; openBuiltIn: (workflow: Workflow) => void; snipeConfigured: boolean; espoConfigured: boolean; demoMode: boolean; busy: boolean;
}) {
  const [collection, setCollection] = useState<Collection>();
  const [view, setView] = useState<View>('library');
  const [guidedWorkflowId, setGuidedWorkflowId] = useState<string>();
  const [entry, setEntry] = useState<LibraryEntry>();
  const [draft, setDraft] = useState<WorkflowDraft>();
  const [snapshot, setSnapshot] = useState<{ version: number; draft: WorkflowDraft }>();
  const [issues, setIssues] = useState<string[]>();
  const [test, setTest] = useState<Detail>();
  const [reviewed, setReviewed] = useState(false);
  const [seedValues, setSeedValues] = useState<Record<string, string>>({});
  const [qualification, setQualification] = useState<{ evidenceDigest: string; seedRecordId: string; dryRunId: string }>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [name, setName] = useState('');
  const [target, setTarget] = useState<AuthoredTarget>('snipe-it');
  const [scaffold, setScaffold] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [sampleFields, setSampleFields] = useState<InputField[]>(sampleAssetFields);
  const [authorized, setAuthorized] = useState(false);
  const [recording, setRecording] = useState<RecordingStatus>(initialRecording);
  const [applications, setApplications] = useState<Array<{ profile: ApplicationProfileContract; sessions: { operator: SessionIdentityContract } }>>([]);
  const [byoaRecording, setByoaRecording] = useState<ByoaRecordingStatus>();
  const [contextualForm, setContextualForm] = useState<ByoaContextualForm>();
  const [applicationId, setApplicationId] = useState('');
  const [recordType, setRecordType] = useState('');
  const [startPageId, setStartPageId] = useState('');
  const [startPath, setStartPath] = useState('');
  const application = applications.find(item => item.profile.id === applicationId);
  const [showArchived, setShowArchived] = useState(false);
  const [runInputMode, setRunInputMode] = useState<'document' | 'manual'>('document');
  const [resolution, setResolution] = useState<'baseline'|'hybrid'>('hybrid');
  const [docFile, setDocFile] = useState<File>();
  const dirty = Boolean(draft && JSON.stringify(draft) !== JSON.stringify(entry?.draft ?? entry?.published));
  const testRunId = entry?.testRunId;
  const testStatus = test?.run.status;
  const recordingActive = ['opening', 'recording', 'paused', 'finishing'].includes(recording.state);
  const recordConfigured = target === 'espocrm' ? espoConfigured : snipeConfigured;
  const testPassed = test?.run.id === testRunId && testStatus === 'prepared';

  const refresh = async () => setCollection(await api<Collection>('/api/workflows'));
  useEffect(() => { void refresh().catch(e => setError(e.message)); }, []);
  useEffect(() => {
    if (view !== 'record') return;
    let active = true;
    async function poll() {
      try {
        if (target === 'byoa') {
          const [result, registry] = await Promise.all([
            api<ByoaRecordingStatus>('/api/byoa/recording'),
            api<{ applications: typeof applications }>('/api/applications'),
          ]);
          if (active) { setByoaRecording(result); setApplications(registry.applications); }
        } else {
          const result = await api<RecordingStatus>('/api/recording');
          if (active) setRecording(result);
        }
      }
      catch { if (active) setError('Could not read the recording status.'); }
    }
    void poll();
    const timer = window.setInterval(poll, 650);
    return () => { active = false; window.clearInterval(timer); };
  }, [view, target]);
  useEffect(() => {
    if (view !== 'editor' || !testRunId) return;
    let active = true;
    async function poll() {
      try { const result = await api<Detail>(`/api/runs/${testRunId}`); if (active) setTest(result); }
      catch { if (active) setError('Could not read the dry run.'); }
    }
    void poll();
    const timer = window.setInterval(poll, 650);
    return () => { active = false; window.clearInterval(timer); };
  }, [testRunId, view]);

  async function act(work: () => Promise<void>) {
    setWorking(true);
    setError('');
    setNotice('');
    try { await work(); } catch (e) { setError(e instanceof Error ? e.message : 'The workflow action failed.'); }
    finally { setWorking(false); }
  }

  function select(item: LibraryEntry, next: 'editor' | 'run') {
    setEntry(item);
    setDraft(item.draft ?? item.published);
    setTest(undefined);
    setReviewed(false);
    setQualification(undefined);
    setSeedValues({});
    setIssues(undefined);
    setValues({});
    setDocFile(undefined);
    setRunInputMode(item.published?.extraction?.enabled ? 'document' : 'manual');
    setView(next);
  }

  function edit(next: WorkflowDraft) {
    setDraft(next);
    setIssues(undefined);
    setReviewed(false);
    setQualification(undefined);
    setNotice('');
  }

  function editFields(fields: InputField[]) {
    if (!draft) return;
    const renamed = new Map(draft.fields.flatMap((before, index) => fields.length === draft.fields.length && fields[index].key !== before.key ? [[before.key, fields[index].key] as const] : []));
    const actions = draft.actions.map((action): Action => {
      if (!('control' in action) || !('input' in action.value)) return action;
      const input = renamed.get(action.value.input) ?? action.value.input;
      const review = action.review && { ...action.review, candidates: action.review.candidates.map(key => renamed.get(key) ?? key).filter(key => fields.some(field => field.key === key)) };
      return fields.some(field => field.key === input) ? { ...action, value: { input }, review } :
        { ...action, value: { input: '' }, ...(review ? { review } : {}) };
    });
    const fieldByKey = new Map(fields.map(field => [field.key, field]));
    const extraction = draft.extraction ? {
      ...draft.extraction,
      fields: draft.extraction.fields
        .flatMap((item): ExtractionFieldConfig[] => {
          const nextKey = renamed.get(item.fieldKey) ?? item.fieldKey;
          const field = fieldByKey.get(nextKey);
          if (!field) return [];
          const allowedNorms = new Set(allowedNormalizationsFor(field.type));
          const normalization = item.normalization?.filter(rule => allowedNorms.has(rule));
          return [{ ...item, fieldKey: nextKey, ...(normalization?.length ? { normalization } : { normalization: undefined }) }];
        }),
    } : undefined;
    edit({ ...draft, fields, actions, extraction });
  }

  function setup(next: 'create' | 'record') {
    setError(''); setNotice(''); setName(''); setTarget('snipe-it'); setScaffold(false); setAuthorized(false);
    setApplicationId(''); setRecordType(''); setStartPageId(''); setStartPath('');
    setValues({}); setSampleFields(sampleAssetFields()); setView(next);
  }

  function back() {
    if (dirty && view === 'editor' && !window.confirm('Discard unsaved workflow edits?')) return;
    setError(''); setNotice(''); setView('library');
    void refresh().catch(e => setError(e.message));
  }

  function duplicate(id: string, version: number, label: string) {
    void act(async () => {
      select(await request<LibraryEntry>('/api/workflows/duplicate', { id, version, name: `${label.slice(0, 94)} copy` }), 'editor');
      await refresh();
    });
  }

  function controlRecording(command: 'pause' | 'resume' | 'stop' | 'cancel') {
    void act(async () => {
      const result = await request<{ status: RecordingStatus; entry?: LibraryEntry }>(`/api/recording/${command}`, {});
      setRecording(result.status);
      if (result.entry) { select(result.entry, 'editor'); await refresh(); }
    });
  }

  function controlByoaRecording(command: 'pause' | 'resume' | 'stop' | 'cancel') {
    void act(async () => {
      const result = await request<{ status: ByoaRecordingStatus; entry?: LibraryEntry }>(`/api/byoa/recording/${command}`, {});
      setByoaRecording(result.status);
      if (result.entry) { select(result.entry, 'editor'); await refresh(); }
    });
  }

  const root = `/api/workflows/${entry?.id}`;
  const targetLabel = draft && authoringTargets[draft.target];
  const showVersion = (version: number) => void act(async () => {
    setSnapshot({ version, draft: await api<WorkflowDraft>(`${root}/versions/${version}`) });
    setView('version');
  });
  return <div className="view-stack workflow-library">
    {view !== 'library' && view !== 'guided' && <div><button type="button" className="text-btn" onClick={back}>All workflows</button></div>}
    {view !== 'guided' && error && <p className="callout tone-danger" role="alert">{error}</p>}
    {view !== 'guided' && notice && <p className="callout tone-success" role="status">{notice}</p>}
    {view === 'guided' && (
      <GuidedWorkflowBuilder
        workflowId={guidedWorkflowId}
        onBack={() => {
          setGuidedWorkflowId(undefined);
          setView('library');
          void refresh().catch(e => setError(e.message));
        }}
        onSwitchToAdvanced={nextEntry => {
          setGuidedWorkflowId(undefined);
          select(nextEntry, 'editor');
          void refresh().catch(() => {});
        }}
        onOpenRun={openRun}
        onExecuteWorkflow={nextEntry => {
          setGuidedWorkflowId(undefined);
          select(nextEntry, 'run');
        }}
        busy={busy}
      />
    )}
    {view === 'library' && <>
      <div className="page-head"><h1 className="page-title">Workflows</h1><div className="workflow-actions">
        <button type="button" className="btn btn-secondary" onClick={() => setup('record')}>Record (Advanced)</button>
        <button type="button" className="btn btn-secondary" onClick={() => setup('create')}>Manual editor (Advanced)</button>
        <button type="button" className="btn btn-primary" onClick={() => { setError(''); setNotice(''); setGuidedWorkflowId(undefined); setView('guided'); }}>Create workflow</button>
      </div></div>
      <Panel title="Your workflows">
        {!collection ? <p role="status" className="muted-sm">Loading workflows…</p> : !collection.library.some(item => !item.archived) &&
          <p className="muted-sm">Start with Guided setup to describe your document task, or use Advanced editors to author manually or record directly.</p>}
        {collection?.library.filter(item => showArchived || !item.archived).map(item => {
          const shown = item.draft ?? item.published!;
          const protection = workflowProtectionStatus(item.published?.semanticPolicy ?? shown.semanticPolicy);
          return <div className="workflow-library-row" key={item.id}>
            <div>
              <div className="exec-title-row">
                <strong>{shown.name}</strong>
                <span className={`badge tone-${protection === 'semantic-protected' ? 'success' : 'neutral'}`}>
                  {protection === 'semantic-protected' ? 'Semantic protected' : 'Legacy contract'}
                </span>
              </div>
              <p className="muted-sm">{authoringTargets[shown.target].label} · {item.archived ? 'Archived' : [item.latest && `Published v${item.latest}`, item.draftVersion && `Draft v${item.draftVersion}`].filter(Boolean).join(' · ')}</p>
            </div>
            <div className="workflow-actions">
              {!item.archived && <button type="button" className="btn btn-secondary" onClick={() => { setGuidedWorkflowId(item.id); setView('guided'); }}>Guided setup</button>}
              <button type="button" className="btn btn-secondary" onClick={() => select(item, 'editor')}>{item.archived ? 'View' : 'Advanced'}</button>
              {!item.evidence?.events.some(event => event.kind === 'unsupported') && <button type="button" className="btn btn-secondary" disabled={working}
                onClick={() => duplicate(item.id, item.latest, shown.name)}>Duplicate</button>}
              {!item.archived && item.latest > 0 && <button type="button" className="btn btn-primary" onClick={() => select(item, 'run')}>Execute</button>}
            </div>
          </div>;
        })}
        {collection?.library.some(item => item.archived) && <label className="checkbox-row"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived workflows</label>}
      </Panel>
      <Panel title="Built-in templates">
        {collection?.workflows.map(item => <div className="workflow-library-row" key={`${item.id}:${item.version}`}>
          <div><strong>{item.name}</strong><p className="muted-sm">{item.targetName}</p></div>
          <div className="workflow-actions">
            {item.target !== 'simulated-canvas' && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => duplicate(item.id, item.version, item.name)}>Duplicate</button>}
            <button type="button" className="btn btn-secondary" onClick={() => openBuiltIn(item)}>Use template</button>
          </div>
        </div>)}
      </Panel>
    </>}
    {view === 'create' && <>
      <h1 className="page-title">Create workflow</h1>
      <Panel title="Workflow setup"><form className="view-stack" onSubmit={e => {
        e.preventDefault(); void act(async () => { select(await request<LibraryEntry>('/api/workflows', { name, target, scaffold }), 'editor'); await refresh(); });
      }}>
        <label className="field">Workflow name<input value={name} onChange={e => setName(e.target.value)} required maxLength={100} /></label>
        <label className="field">Target application<select aria-label="Target application" value={target} onChange={e => setTarget(e.target.value as AuthoredTarget)}>
          {authoredTargets.map(key => <option value={key} key={key}>{authoringTargets[key].label}</option>)}
        </select></label>
        <label className="checkbox-row"><input type="checkbox" checked={scaffold} onChange={e => setScaffold(e.target.checked)} /> Include the qualified starting inputs and steps</label>
        <div><button className="btn btn-primary" disabled={working}>Create draft</button></div>
      </form></Panel>
    </>}
    {view === 'record' && <>
      <h1 className="page-title">Record workflow</h1>
      {target === 'byoa' && <Panel title="Application recording">
        {byoaRecording && ['recording', 'paused', 'finishing'].includes(byoaRecording.state) ? <>
          <p role="status">{byoaRecording.message ?? byoaRecording.state} · {byoaRecording.events.length} captured actions</p>
          {byoaRecording.events.length > 0 && <ol className="workflow-steps">{byoaRecording.events.map(event =>
            <li key={event.index}>{event.label ?? event.kind}</li>)}</ol>}
          <div className="workflow-actions">
            {byoaRecording.state === 'recording' && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => controlByoaRecording('pause')}>Pause recording</button>}
            {byoaRecording.state === 'paused' && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => controlByoaRecording('resume')}>Resume recording</button>}
            <button type="button" className="btn btn-primary" disabled={working || byoaRecording.state === 'finishing'} onClick={() => controlByoaRecording('stop')}>Stop and generate draft</button>
            <button type="button" className="text-btn" disabled={working || byoaRecording.state === 'finishing'} onClick={() => controlByoaRecording('cancel')}>Cancel recording</button>
          </div>
        </> : <form className="view-stack" onSubmit={e => {
          e.preventDefault();
          void act(async () => setByoaRecording(await request<ByoaRecordingStatus>('/api/byoa/recording', {
            profileId: applicationId, name, recordType, startPageId, startPath, fields: [], sample: {}, contextualForm,
          })));
        }}>
          <button type="button" className="text-btn" onClick={() => setTarget('snipe-it')}>Use a built-in target</button>
          <div className="field-grid">
            <label className="field">Application<select aria-label="Application" value={applicationId} required onChange={e => {
              const id = e.target.value;
              const first = applications.find(item => item.profile.id === id)?.profile.pageLandmarks[0];
              setApplicationId(id); setStartPageId(first?.pageId ?? ''); setStartPath(first?.pathPattern ?? '');
            }}><option value="">Choose a registered application</option>
              {applications.filter(item => !item.profile.revokedAt && item.profile.deploymentMode === 'loopback-lab').map(({profile}) =>
                <option key={profile.id} value={profile.id}>{profile.displayName}</option>)}
            </select></label>
            <label className="field">Workflow name<input value={name} onChange={e => setName(e.target.value)} required maxLength={100} /></label>
            <label className="field">Record type<input value={recordType} onChange={e => setRecordType(e.target.value)} required maxLength={80} /></label>
            <label className="field">Start page<select value={startPageId} required onChange={e => {
              const page = application?.profile.pageLandmarks.find(item => item.pageId === e.target.value);
              setStartPageId(e.target.value); setStartPath(page?.pathPattern ?? '');
            }}><option value="">Choose a registered page</option>
              {application?.profile.pageLandmarks.map(item => <option key={item.pageId} value={item.pageId}>{item.label}</option>)}
            </select></label>
            <label className="field">Starting path<input value={startPath} onChange={e => setStartPath(e.target.value)} required maxLength={200} /></label>
          </div>
          {application && application.sessions.operator.status !== 'authenticated' &&
            <p className="callout tone-warning">Confirm the operator's sign-in in Applications before recording.</p>}
          <label className="checkbox-row"><input type="checkbox" checked={!!contextualForm}
            onChange={e => setContextualForm(e.target.checked ? emptyContextualForm : undefined)} /> Select a parent and open its create dialog</label>
          {contextualForm && <ByoaContextFields value={contextualForm} onChange={setContextualForm} />}
          <label className="checkbox-row"><input type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} required /> I am authorized to record with synthetic values.</label>
          <div><button className="btn btn-primary" disabled={working || !authorized || application?.sessions.operator.status !== 'authenticated'}>Start recording</button></div>
        </form>}
      </Panel>}
      {target !== 'byoa' &&
      <Panel title={recordingActive ? 'Recording session' : 'Recording setup'}>
        {recording.message && <p className="callout tone-warning" role="status">{recording.message}</p>}
        {recordingActive ? <>
          <p role="status"><strong>{({ opening: 'Opening and signing in', recording: 'Recording', paused: 'Paused', finishing: 'Creating draft', idle: '', interrupted: '', cancelled: '' })[recording.state]}</strong> · {recording.events.length} captured steps</p>
          <p className="muted-sm">{target === 'espocrm' ? 'Fill the six lead fields in Chromium. Return here before Save.' : 'In Chromium, fill one unassigned asset. Expand Optional Information for Asset Name. Return here to stop recording before Save.'}</p>
          <div className="workflow-actions">
            {recording.state === 'recording' && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => controlRecording('pause')}>Pause recording</button>}
            {recording.state === 'paused' && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => controlRecording('resume')}>Resume recording</button>}
            {['paused', 'recording'].includes(recording.state) && <button type="button" className="btn btn-primary" disabled={working} onClick={() => controlRecording('stop')}>Stop and generate draft</button>}
            <button type="button" className="btn btn-secondary" disabled={working || recording.state === 'finishing'} onClick={() => controlRecording('cancel')}>Cancel recording</button>
          </div>
          <CaptureLog events={recording.events} />
        </> : <form className="view-stack" onSubmit={e => {
          e.preventDefault(); void act(async () => setRecording(await request<RecordingStatus>('/api/recording', {
            name, target, screen: authoringTargets[target].start, authorized, fields: sampleFields, sample: values,
          })));
        }}>
          <div className="field-grid">
            <label className="field">Workflow name<input value={name} onChange={e => setName(e.target.value)} required maxLength={100} /></label>
            <label className="field">Target application<select aria-label="Target application" value={target} onChange={e => { const next = e.target.value as AuthoredTarget; setTarget(next); setValues({}); setAuthorized(false); setSampleFields(next === 'espocrm' ? [...authoringTargets.espocrm.controls] : sampleAssetFields()); }}><option value="snipe-it">Snipe-IT · 127.0.0.1:8187</option><option value="espocrm">EspoCRM · 127.0.0.1:8188</option><option value="byoa">Registered application (BYOA)</option></select></label>
            <label className="field">Starting screen<select aria-label="Starting screen" value={authoringTargets[target].start} onChange={() => {}}><option value={authoringTargets[target].start}>{screenLabels[authoringTargets[target].start]}</option></select></label>
          </div>
          <details><summary>Configure sample fields</summary><FieldRows fields={sampleFields} sample onChange={fields => { setSampleFields(fields); setValues({}); }} /></details>
          <ValueForm fields={sampleFields} values={values} onChange={setValues} id="record-sample" />
          <p className="muted-sm">{target === 'espocrm' ? 'Use the same synthetic lead details in EspoCRM. Enter phone numbers with +1 and ten digits in the sample.' : 'Enter the same synthetic values in Snipe-IT during the demonstration. Company, model and status can be selected on the target.'}</p>
          <label className="checkbox-row"><input type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} required /> I’m authorized to demonstrate {target === 'espocrm' ? 'one lead' : 'one unassigned asset'} on this instance using synthetic data.</label>
          {!recordConfigured && <p className="callout tone-warning">Configure the selected local target to record.</p>}
          <div><button className="btn btn-primary" disabled={!recordConfigured || !authorized || working}>Start recording</button></div>
        </form>}
      </Panel>}
    </>}
    {view === 'editor' && entry && draft && targetLabel && <>
      <div className="page-head"><div><h1 className="page-title">{draft.name}</h1><p className="muted-sm">{targetLabel.label} · {entry.archived ? 'Archived' : entry.draftVersion ? `Draft v${entry.draftVersion}` : `Published v${entry.latest}`} · Advanced mode</p></div>
        <div className="workflow-actions">
          {!entry.archived && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => {
            if (dirty && !window.confirm('Discard unsaved edits before switching to Guided mode?')) return;
            setGuidedWorkflowId(entry.id);
            setView('guided');
          }}>Switch to Guided mode</button>}
          {!entry.archived && <button type="button" className="btn btn-secondary" disabled={working} onClick={() => void act(async () => {
            if (dirty && !window.confirm('Archive this workflow and discard unsaved edits?')) return;
            select(await request<LibraryEntry>(`${root}/archive`, { revision: entry.revision }), 'editor'); await refresh();
          })}>Archive workflow</button>}
          {entry.published && !entry.archived && <button type="button" className="btn btn-primary" onClick={() => {
            if (!dirty || window.confirm('Discard unsaved edits and execute the published version?')) select(entry, 'run');
          }}>Execute published v{entry.latest}</button>}
        </div>
      </div>
      {entry.archived ? <Panel title="Archived workflow"><p>Existing versions and executions are available in history.</p><DefinitionPreview draft={draft} /></Panel> : <>
        <nav className="workflow-actions" aria-label="Editor sections">
          <a href="#workflow-inputs">Inputs</a><a href="#workflow-extraction">Document extraction</a><a href="#workflow-semantics">Semantic contracts</a><a href="#workflow-steps">Ordered steps</a><a href="#workflow-review">Review and publish</a>
          {draft.byoaConfig && <a href="#workflow-verification">BYOA verification</a>}
          {entry.evidence && <a href="#workflow-evidence">Recording evidence</a>}
        </nav>
        <Panel title="Inputs" id="workflow-inputs"><label className="field">Workflow name<input value={draft.name} maxLength={100} onChange={e => edit({ ...draft, name: e.target.value })} /></label>
          <FieldRows fields={draft.fields} onChange={editFields} />
        </Panel>
        <Panel title="Document extraction" id="workflow-extraction">
          <ExtractionConfigEditor draft={draft} onChange={extraction => edit({ ...draft, extraction })} />
        </Panel>
        <Panel title="Semantic field contracts" id="workflow-semantics">
          <SemanticPolicyEditor draft={draft} onChange={semanticPolicy => edit({ ...draft, semanticPolicy })} />
        </Panel>
        <Panel title="Ordered steps" id="workflow-steps">
          <StepRows draft={draft} onChange={actions => edit({ ...draft, actions })} />
          {draft.byoaConfig?.contextualForm && <details>
            <summary>Parent and dialog landmarks</summary>
            <ByoaContextFields value={draft.byoaConfig.contextualForm} onChange={contextualForm => edit({
              ...draft, byoaConfig: { ...draft.byoaConfig!, contextualForm, formSelector: `${contextualForm.dialogSelector} form` },
              ...(draft.verificationContract?.consequentialBoundary ? { verificationContract: {
                ...draft.verificationContract,
                consequentialBoundary: { ...draft.verificationContract.consequentialBoundary, triggerSelector: contextualForm.submitSelector },
              }} : {}),
            })} />
          </details>}
        </Panel>
        {draft.applicationProfileId && draft.byoaConfig &&
          <Panel title="BYOA verification" id="workflow-verification">
            <ByoaVerificationEditor draft={draft} onChange={verificationContract => edit({ ...draft, verificationContract })} />
          </Panel>}
        <Panel title="Review and publish" id="workflow-review">
          <p>{targetLabel.checkpoint} {targetLabel.submission}</p>
          {issues && (issues.length ? <ul className="callout tone-warning" aria-label="Validation issues">{issues.map(issue => <li key={issue}>{issue}</li>)}</ul> : <p className="callout tone-success" role="status">Workflow validation passed.</p>)}
          <div className="workflow-actions">
            <button type="button" className="btn btn-secondary" disabled={working || !dirty && Boolean(entry.draft)} onClick={() => void act(async () => {
              const saved = await request<LibraryEntry>(root, { revision: entry.revision, draft }, 'PUT');
              setEntry(saved); setDraft(saved.draft); setTest(undefined); setReviewed(false); setNotice('Draft saved.');
              await refresh();
            })}>{entry.draft ? 'Save draft' : 'Save as new draft'}</button>
            <button type="button" className="btn btn-secondary" disabled={working} onClick={() => void act(async () => {
              setIssues((await request<{ issues: string[] }>(`${root}/validate`, draft)).issues);
            })}>Validate workflow</button>
          </div>
          {entry.draft && <form className="view-stack" onSubmit={(e: FormEvent) => {
            e.preventDefault(); void act(async () => {
              const result = await request<{ entry: LibraryEntry; id: string }>(`${root}/test`, { revision: entry.revision, input: values });
              setEntry(result.entry); setTest(undefined); setReviewed(false); setQualification(undefined);
            });
          }}>
            <h3 className="workflow-subhead">Dry run inputs</h3>
            {dirty && <p className="muted-sm">Save your changes to test this draft.</p>}
            <ValueForm fields={draft.fields} values={values} onChange={setValues} id="test-value" />
            <div><button className="btn btn-secondary" disabled={dirty || working || busy || Boolean(testRunId && (!testStatus || testStatus === 'automating'))}>Test draft</button></div>
          </form>}
          {testRunId && <div className="workflow-test-result" aria-live="polite">
            <strong>{testPassed ? 'Dry run verified' : test?.run.failure ? 'Dry run stopped' : 'Preparing test form…'}</strong>
            {test?.run.failure && <p className="field-error">{test.run.failure}</p>}
            {testPassed && <dl className="kv-grid">{Object.entries(test?.run.leadDraft?.payload ?? test?.run.assetDraft?.payload ?? test?.run.fields ?? {}).map(([key, value]) =>
              <div className="kv-cell" key={key}><dt>{targetLabel.controls.find(control => control.key === key)?.label ?? key}</dt><dd>{value}</dd></div>)}</dl>}
            <button type="button" className="text-btn" onClick={() => openRun(testRunId)}>View dry run execution</button>
          </div>}
          {testPassed && !dirty && <>
            {draft.target === 'byoa' && draft.verificationContract?.duplicateLookup && draft.verificationContract.detailVerification &&
              <form className="view-stack" onSubmit={e => {
                e.preventDefault();
                void act(async () => {
                  if (draft.verificationContract?.mode !== 'verified-submission' && !draft.verificationContract?.assurance) {
                    const result = await request<{lookup:{complete:boolean;count:number;reason?:string};detail?:{matched:boolean;recordId:string;mismatches:string[]}}>(
                      '/api/byoa/verify-seed', {profileId:draft.applicationProfileId,verification:draft.verificationContract,seedValues});
                    if (!result.lookup.complete || result.lookup.count !== 1 || !result.detail?.matched) {
                      throw new Error(result.lookup.reason ?? result.detail?.mismatches.join(' ') ?? 'The exact seed and all stored values were not verified.');
                    }
                    setNotice(`Independent readback verified seed ${result.detail.recordId}. The workflow remains preparation only.`);
                    return;
                  }
                  const result = await request<{ qualification: NonNullable<typeof qualification> }>(`${root}/qualify-byoa`,
                    { revision: entry.revision, testRunId, seedValues });
                  setQualification(result.qualification);
                });
              }}>
                <h3 className="workflow-subhead">{draft.verificationContract.mode === 'verified-submission' ? 'Independent seed qualification' : 'Independent seed readback'}</h3>
                <ValueForm fields={workflowControls(draft)} values={seedValues} onChange={setSeedValues} id="seed-value" />
                <div><button type="submit" className="btn btn-secondary" disabled={working}>Verify the existing seed</button></div>
                {qualification && <p role="status">Offline evidence recorded for seed {qualification.seedRecordId}.</p>}
              </form>}
            <label className="checkbox-row"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} /> I reviewed the verified test values and the approval policy.</label>
            <div><button type="button" className="btn btn-primary" disabled={working || !reviewed ||
              (draft.target === 'byoa' && (draft.verificationContract?.mode === 'verified-submission' || draft.verificationContract?.assurance) &&
                qualification?.dryRunId !== testRunId)} onClick={() => void act(async () => {
              const published = await request<LibraryEntry>(`${root}/publish`, { revision: entry.revision, reviewed, testRunId });
              select(published, 'editor'); setNotice(`Version ${published.latest} published.`); await refresh();
            })}>Publish version {entry.draftVersion}</button></div>
          </>}
        </Panel>
      </>}
      {entry.versions.length > 0 && <Panel title="Version history">{entry.versions.map(item => <div className="workflow-library-row" key={item.version}>
        <button type="button" className="text-btn" onClick={() => showVersion(item.version)}>Inspect version {item.version}</button>
        <button type="button" className="text-btn" onClick={() => openRun(item.testRunId)}>View verification for v{item.version}</button>
      </div>)}</Panel>}
      {entry.evidence && <Panel title="Recording evidence" id="workflow-evidence">
        <CaptureLog events={entry.evidence.events} />
        <details><summary>Redacted form screenshots</summary><div className="workflow-frames">{entry.evidence.frames.map(frame => <figure key={frame}>
          <img src={`${root}/frames/${frame}`} alt={`Qualified form labels ${frame} the demonstration with field values hidden`} />
          <figcaption>{frame === 'before' ? 'Before demonstration' : 'After demonstration'}</figcaption>
        </figure>)}</div></details>
      </Panel>}
    </>}
    {view === 'version' && snapshot && entry && <>
      <div className="page-head"><h1 className="page-title">{snapshot.draft.name} · v{snapshot.version}</h1><button type="button" className="btn btn-secondary"
        onClick={() => setView('editor')}>Back to workflow</button></div>
      <Panel title="Published definition"><DefinitionPreview draft={snapshot.draft} /></Panel>
    </>}
    {view === 'run' && entry?.published && <>
      <h1 className="page-title">{entry.published.name}</h1>
      <Panel title={`Execute published v${entry.latest}`}>
        <p>{authoringTargets[entry.published.target].submission}</p>
        {demoMode && entry.published.target !== 'simulated-erp' && (!entry.published.extraction?.enabled || runInputMode === 'manual') &&
          <label className="field">Control resolution<select value={resolution} onChange={e=>setResolution(e.target.value as 'baseline'|'hybrid')}><option value="baseline">Conventional only</option><option value="hybrid">AI-assisted</option></select></label>}
        {entry.published.extraction?.enabled && (
          <div className="doc-mode-tabs" role="tablist" aria-label="Workflow input method">
            <button
              type="button"
              role="tab"
              aria-selected={runInputMode === 'document'}
              className={`filter-pill ${runInputMode === 'document' ? 'active' : ''}`}
              onClick={() => setRunInputMode('document')}
            >
              Upload document (AI)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={runInputMode === 'manual'}
              className={`filter-pill ${runInputMode === 'manual' ? 'active' : ''}`}
              onClick={() => setRunInputMode('manual')}
            >
              Manual input
            </button>
          </div>
        )}
        {entry.published.extraction?.enabled && runInputMode === 'document' ? (
          <div className="view-stack">
            <p className="muted-sm">
              {entry.published.extraction.documentType ? `${entry.published.extraction.documentType} · ` : ''}
              Extracts {entry.published.extraction.fields.filter(f => f.source === 'document').length} configured document fields
              {entry.published.extraction.fields.some(f => f.source === 'manual')
                ? ` (${entry.published.extraction.fields.filter(f => f.source === 'manual').length} manual)`
                : ''}. Review and confirm inputs before execution.
            </p>
            <PdfUploadZone
              inputId="workflow-document-pdf"
              srLabel="Workflow business PDF"
              title="Drop a synthetic business PDF here or browse files"
              draggingTitle="Drop business PDF here"
              hint={`PDF · 1–${entry.published.extraction.maxPages ?? 3} pages · up to 5 MB · synthetic test document`}
              readyHint="Ready for configured AI extraction"
              submitLabel="Extract with AI"
              workingLabel="Extracting…"
              file={docFile}
              onFileChange={setDocFile}
              busy={busy}
              working={working}
              variant="panel"
              onSubmit={e => {
                e.preventDefault();
                const doc = docFile;
                if (!doc) return;
                void act(async () => {
                  const started = await api<{ id: string }>(`${root}/extract`, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/pdf',
                      'X-Document-Name': doc.name.replace(/[^a-zA-Z0-9_. -]/g, '_'),
                      'X-Workflow-Version': String(entry.latest),
                    },
                    body: doc,
                  });
                  setDocFile(undefined);
                  openRun(started.id);
                });
              }}
            />
          </div>
        ) : (
          <form className="view-stack" onSubmit={e => {
            e.preventDefault(); void act(async () => {
              const result = await request<{ id: string }>(`${root}/execute`, { version: entry.latest, input: values, ...(demoMode && entry.published?.target !== 'simulated-erp' ? {mode:resolution} : {}) });
              openRun(result.id);
            });
          }}>
            <ValueForm fields={entry.published.fields} values={values} onChange={setValues} id="run-value" />
            <div><button className="btn btn-primary" disabled={working || busy}>Prepare for review</button></div>
          </form>
        )}
      </Panel>
    </>}
  </div>;
}

function CaptureLog({ events }: { events: RecordingStatus['events'] }) {
  return <ol className="workflow-capture-list">{events.map(event => <li key={event.index} value={event.index}>
    {event.kind === 'unsupported' ? <span className="field-error">{event.reason}</span> : event.kind === 'input'
      ? `${event.label} · ${event.method}` : event.kind === 'keyboard' ? `${event.key} in a searchable dropdown` :
        event.kind === 'open' ? 'Opened Create Asset' : 'Used Optional Information'}
  </li>)}</ol>;
}

function DefinitionPreview({ draft }: { draft: WorkflowDraft }) {
  const docCount = draft.extraction?.enabled ? draft.extraction.fields.filter(f => f.source === 'document').length : 0;
  return <>
    <p>{authoringTargets[draft.target].label} · Starts on {screenLabels[authoringTargets[draft.target].start]}
      {draft.extraction?.enabled && ` · AI document extraction (${docCount} fields, max ${draft.extraction.maxPages ?? 3}p)`}
    </p>
    <ol className="workflow-capture-list">{draft.actions.map((action, index) => <li key={index}>{action.label || actionName(draft.target, action)}
      {'control' in action && ` · ${'input' in action.value ? 'Input' : 'Fixed'} · ${bindingLabel(draft, action.value) ?? 'Unresolved'}`}
    </li>)}</ol>
  </>;
}

function bindingLabel(draft: WorkflowDraft, value: Extract<Action, { value: unknown }>['value']) {
  if ('input' in value) return draft.fields.find(field => field.key === value.input)?.label;
  return value.fixed;
}

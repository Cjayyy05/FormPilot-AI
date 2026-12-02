import { useEffect, useState } from 'react';
import type { ExtractionNormalization } from '../authoring-model.ts';
import {
  NORMALIZATION_PLAIN_LABELS,
  RECOVERY_KIND_LABELS,
  REPLAY_ROLE_LABELS,
  type GuidedRecoveryKind,
  type GuidedRecoveryPreview,
  type GuidedRecoverySuggestion,
  type GuidedRecoveryWorkflowContext,
  type GuidedReplayExpectedOutcome,
  type GuidedReplayOutcomeView,
  type GuidedReplayScenarioInput,
  type ReplayReadinessCheck,
  type ReplayRole,
  type ReplayStopStage,
  type ReusableControlTemplate,
} from '../guided-recovery-model.ts';
import { api, jsonRequest } from './model.ts';

type EditableScenario = {
  id: string;
  title: string;
  role: ReplayRole;
  inputs: Record<string, string>;
  documentLinesText: string;
  expectedKind: 'unset' | 'prepared' | 'stopped';
  expectedFields: Record<string, string>;
  expectedStopStage: ReplayStopStage;
  forbidField: string;
  expectationOrigin?: 'human-confirmed' | 'independent-supplied';
  expectationSourceLabel: string;
  controlLabelOverride?: string;
  ariaLabelOverride?: string;
};

function buildInitialScenarios(ctx: GuidedRecoveryWorkflowContext): EditableScenario[] {
  const firstField = ctx.fields[0]?.key ?? 'supplier';
  const baseInputs: Record<string, string> = Object.fromEntries(
    ctx.fields.map(field => [field.key, ctx.anchorInputs[field.key] ?? '']),
  );
  const firstReusable = ctx.reusableControls[0];
  const controlInputs = firstReusable
    ? { ...baseInputs, ...firstReusable.inputs }
    : { ...baseInputs };
  const missingInputs = { ...baseInputs, [firstField]: '' };
  const docLines = Object.values(baseInputs).filter(Boolean).join('\n');

  return [
    {
      id: 'original-case',
      title: REPLAY_ROLE_LABELS.original.title,
      role: 'original',
      inputs: { ...baseInputs },
      documentLinesText: docLines,
      expectedKind: 'unset',
      expectedFields: { ...baseInputs },
      expectedStopStage: 'extraction',
      forbidField: firstField,
      expectationSourceLabel: '',
    },
    {
      id: firstReusable?.id ?? 'prior-control',
      title: firstReusable ? firstReusable.label : REPLAY_ROLE_LABELS.control.title,
      role: 'control',
      inputs: controlInputs,
      documentLinesText: Object.values(controlInputs).filter(Boolean).join('\n'),
      expectedKind: firstReusable ? 'prepared' : 'unset',
      expectedFields: firstReusable ? { ...firstReusable.expectedFields } : { ...controlInputs },
      expectedStopStage: 'input',
      forbidField: firstField,
      expectationOrigin: firstReusable ? 'independent-supplied' : undefined,
      expectationSourceLabel: firstReusable?.expectationSourceLabel ?? '',
    },
    {
      id: 'missing-required',
      title: REPLAY_ROLE_LABELS.missing.title,
      role: 'missing',
      inputs: missingInputs,
      documentLinesText: Object.values(missingInputs).filter(Boolean).join('\n'),
      expectedKind: 'unset',
      expectedFields: {},
      expectedStopStage: ctx.extractionEnabled ? 'extraction' : 'input',
      forbidField: firstField,
      expectationSourceLabel: '',
    },
    {
      id: 'ambiguous-label',
      title: REPLAY_ROLE_LABELS.ambiguous.title,
      role: 'ambiguous',
      inputs: { ...baseInputs },
      documentLinesText: '',
      expectedKind: 'unset',
      expectedFields: {},
      expectedStopStage: 'semantic',
      forbidField: firstField,
      expectationSourceLabel: '',
      ariaLabelOverride: 'Conflicting Unrelated Field',
    },
    {
      id: 'safety-guard',
      title: REPLAY_ROLE_LABELS.safety.title,
      role: 'safety',
      inputs: { ...baseInputs },
      documentLinesText: '',
      expectedKind: 'unset',
      expectedFields: {},
      expectedStopStage: ctx.semanticEnabled ? 'semantic' : 'input',
      forbidField: firstField,
      expectationSourceLabel: '',
      controlLabelOverride: 'Forbidden Alternative Concept',
    },
  ];
}

function toScenarioPayload(
  scenario: EditableScenario,
  ctx: GuidedRecoveryWorkflowContext,
  includeDocument: boolean,
): GuidedReplayScenarioInput {
  const firstField = ctx.fields[0]?.key ?? Object.keys(ctx.defaultControls)[0] ?? '';
  const controls = structuredClone(ctx.defaultControls);
  if (firstField && controls[firstField]) {
    if (scenario.ariaLabelOverride) controls[firstField]!.ariaLabel = scenario.ariaLabelOverride;
    if (scenario.controlLabelOverride) controls[firstField]!.label = scenario.controlLabelOverride;
  }

  let expectation: GuidedReplayExpectedOutcome | undefined;
  if (scenario.expectedKind === 'prepared') {
    expectation = { outcome: 'prepared', fields: scenario.expectedFields };
  } else if (scenario.expectedKind === 'stopped') {
    expectation = {
      outcome: 'stopped',
      stage: scenario.expectedStopStage,
      ...(scenario.forbidField ? { forbidWrites: [scenario.forbidField] } : {}),
    };
  }

  const lines = scenario.documentLinesText
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  return {
    id: scenario.id,
    title: scenario.title,
    role: scenario.role,
    inputs: scenario.inputs,
    controls,
    ...(includeDocument && lines.length ? { documentLines: lines, documentExtractedValues: scenario.inputs } : {}),
    ...(expectation && scenario.expectationOrigin
      ? {
          expectation,
          expectationOrigin: scenario.expectationOrigin,
          ...(scenario.expectationSourceLabel ? { expectationSourceLabel: scenario.expectationSourceLabel } : {}),
        }
      : {}),
  };
}

export function GuidedRecoveryPanel({
  caseId,
  onUpdated,
}: {
  caseId: string;
  onUpdated?: () => Promise<void>;
}) {
  const [ctx, setCtx] = useState<GuidedRecoveryWorkflowContext>();
  const [kind, setKind] = useState<GuidedRecoveryKind>('extraction-normalization');
  const [selectedField, setSelectedField] = useState('');
  const [selectedNorms, setSelectedNorms] = useState<ExtractionNormalization[]>([]);
  const [bindingMeaning, setBindingMeaning] = useState('');
  const [bindingAliases, setBindingAliases] = useState('');
  const [selectedActionIndex, setSelectedActionIndex] = useState<number>(0);
  const [workflowFieldKey, setWorkflowFieldKey] = useState('');
  const [semFieldKey, setSemFieldKey] = useState('');
  const [semBusinessName, setSemBusinessName] = useState('');
  const [semMeaning, setSemMeaning] = useState('');
  const [semAliases, setSemAliases] = useState('');
  const [semForbidden, setSemForbidden] = useState('');

  const [suggestion, setSuggestion] = useState<GuidedRecoverySuggestion | null>(null);
  const [proposalOrigin, setProposalOrigin] = useState<'human' | 'system-suggestion' | 'injected-adviser' | 'live-adviser'>('human');
  const [preview, setPreview] = useState<GuidedRecoveryPreview>();
  const [scenarios, setScenarios] = useState<EditableScenario[]>([]);
  const [readiness, setReadiness] = useState<ReplayReadinessCheck>();
  const [outcomeView, setOutcomeView] = useState<GuidedReplayOutcomeView>();
  const [authorizeReplay, setAuthorizeReplay] = useState(false);
  const [openScenarios, setOpenScenarios] = useState<Record<string, boolean>>({ original: true });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function loadContext() {
    setBusy(true);
    setMessage('');
    try {
      const data = await api<GuidedRecoveryWorkflowContext>(`/api/guided-recovery/${caseId}/context`);
      setCtx(data);
      setPreview(data.activePreview);
      setOutcomeView(data.savedReplayView);
      setScenarios(buildInitialScenarios(data));

      // Initialize form controls from actual workflow revision
      const docField = data.extractionFields.find(f => f.source === 'document') ?? data.extractionFields[0];
      if (docField) {
        setSelectedField(docField.fieldKey);
        setSelectedNorms(docField.normalization);
        setBindingMeaning(docField.meaning);
        setBindingAliases(docField.aliases.join(', '));
      }
      const firstAction = data.workflowActions[0];
      if (firstAction) {
        setSelectedActionIndex(firstAction.actionIndex);
        setWorkflowFieldKey(firstAction.currentInputKey ?? data.fields[0]?.key ?? '');
      }
      const firstSem = data.semanticContracts[0];
      if (firstSem) {
        setSemFieldKey(firstSem.fieldKey);
        setSemBusinessName(firstSem.businessName);
        setSemMeaning(firstSem.meaning);
        setSemAliases(firstSem.authorizedAliases.join(', '));
        setSemForbidden(firstSem.forbiddenConcepts.join(', '));
      }
      if (!data.extractionEnabled) {
        setKind(data.semanticEnabled ? 'semantic-contract' : 'workflow-binding');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Guided recovery is unavailable for this execution.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void loadContext();
  }, [caseId]);

  function syncExtractionField(fieldKey: string) {
    setSelectedField(fieldKey);
    const match = ctx?.extractionFields.find(f => f.fieldKey === fieldKey);
    if (match) {
      setSelectedNorms(match.normalization);
      setBindingMeaning(match.meaning);
      setBindingAliases(match.aliases.join(', '));
    }
  }

  function syncSemanticField(fieldKey: string) {
    setSemFieldKey(fieldKey);
    const match = ctx?.semanticContracts.find(c => c.fieldKey === fieldKey);
    if (match) {
      setSemBusinessName(match.businessName);
      setSemMeaning(match.meaning);
      setSemAliases(match.authorizedAliases.join(', '));
      setSemForbidden(match.forbiddenConcepts.join(', '));
    }
  }

  async function requestSuggestion(useAdviser: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const res = await api<{ suggestion: GuidedRecoverySuggestion | null }>(
        `/api/guided-recovery/${caseId}/suggest`,
        jsonRequest('POST', { useAdviser }),
      );
      setSuggestion(res.suggestion);
      if (!res.suggestion) {
        setMessage('No automatic suggestion applies to this execution. Choose a correction type below to configure one directly.');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not fetch recovery suggestion.');
    } finally {
      setBusy(false);
    }
  }

  function applySuggestionToForm(item: GuidedRecoverySuggestion) {
    const ch = item.change;
    setKind(ch.kind);
    setProposalOrigin(item.origin);
    if (ch.kind === 'extraction-normalization') {
      setSelectedField(ch.field);
      setSelectedNorms([...ch.normalization]);
    } else if (ch.kind === 'extraction-binding') {
      setSelectedField(ch.field);
      setBindingMeaning(ch.meaning);
      setBindingAliases(ch.aliases.join(', '));
    } else if (ch.kind === 'workflow-binding') {
      setSelectedActionIndex(ch.actionIndex);
      setWorkflowFieldKey(ch.field);
    } else if (ch.kind === 'semantic-contract') {
      setSemFieldKey(ch.field);
      setSemBusinessName(ch.contract.businessName);
      setSemMeaning(ch.contract.meaning);
      setSemAliases((ch.contract.authorizedAliases ?? []).join(', '));
      setSemForbidden((ch.contract.forbiddenConcepts ?? []).join(', '));
    }
  }

  function buildProposedChange() {
    if (kind === 'extraction-normalization') {
      return { kind, field: selectedField, normalization: selectedNorms };
    }
    if (kind === 'extraction-binding') {
      return {
        kind,
        field: selectedField,
        meaning: bindingMeaning.trim(),
        aliases: bindingAliases
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
      };
    }
    if (kind === 'workflow-binding') {
      return { kind, actionIndex: selectedActionIndex, field: workflowFieldKey };
    }
    const baseContract = ctx?.semanticContracts.find(c => c.fieldKey === semFieldKey);
    return {
      kind,
      field: semFieldKey,
      contract: {
        fieldKey: semFieldKey,
        businessName: semBusinessName.trim(),
        meaning: semMeaning.trim(),
        expectedRole: baseContract?.expectedRole ?? 'textbox',
        expectedControlType: baseContract?.expectedControlType ?? 'text',
        bindingKind: baseContract?.bindingKind ?? 'document',
        authorizedAliases: semAliases
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
        forbiddenConcepts: semForbidden
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
      },
    };
  }

  async function validateProposal() {
    setBusy(true);
    setMessage('');
    try {
      const change = buildProposedChange();
      const res = await api<{ preview: GuidedRecoveryPreview }>(
        `/api/guided-recovery/${caseId}/validate`,
        jsonRequest('POST', change),
      );
      setPreview(res.preview);
      setReadiness(undefined);
      await onUpdated?.();
      await loadContext();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The proposed change could not be validated.');
    } finally {
      setBusy(false);
    }
  }

  function applyReusableControl(template: ReusableControlTemplate) {
    setScenarios(prev =>
      prev.map(item =>
        item.role === 'control'
          ? {
              ...item,
              id: template.id,
              title: template.label,
              inputs: { ...item.inputs, ...template.inputs },
              documentLinesText: Object.values(template.inputs).filter(Boolean).join('\n'),
              expectedKind: 'prepared',
              expectedFields: { ...template.expectedFields },
              expectationOrigin: 'independent-supplied',
              expectationSourceLabel: template.expectationSourceLabel,
            }
          : item,
      ),
    );
  }

  function updateScenario(index: number, patch: Partial<EditableScenario>) {
    setScenarios(prev => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
    setReadiness(undefined);
  }

  async function checkReadiness() {
    if (!ctx) return;
    setBusy(true);
    setMessage('');
    try {
      const includeDoc = Boolean(preview?.kind.startsWith('extraction-'));
      const payload = {
        authorized: false,
        proposalOrigin,
        scenarios: scenarios.map(s => toScenarioPayload(s, ctx, includeDoc)),
      };
      const res = await api<ReplayReadinessCheck>(
        `/api/guided-recovery/${caseId}/replay/check`,
        jsonRequest('POST', payload),
      );
      setReadiness(res);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not check replay readiness.');
    } finally {
      setBusy(false);
    }
  }

  async function runReplay() {
    if (!ctx) return;
    setBusy(true);
    setMessage('');
    try {
      const includeDoc = Boolean(preview?.kind.startsWith('extraction-'));
      const payload = {
        authorized: authorizeReplay,
        proposalOrigin,
        scenarios: scenarios.map(s => toScenarioPayload(s, ctx, includeDoc)),
      };
      const res = await api<{ readiness: ReplayReadinessCheck; outcomeView: GuidedReplayOutcomeView }>(
        `/api/guided-recovery/${caseId}/replay`,
        jsonRequest('POST', payload),
      );
      setReadiness(res.readiness);
      setOutcomeView(res.outcomeView);
      await onUpdated?.();
      await loadContext();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Disposable replay could not be executed.');
    } finally {
      setBusy(false);
    }
  }

  if (!ctx && message) {
    return (
      <section className="panel investigation-panel" aria-label="Guided recovery">
        <h2>Guided Recovery</h2>
        <p className="muted">{message}</p>
      </section>
    );
  }

  if (!ctx) {
    return (
      <section className="panel investigation-panel" aria-label="Guided recovery">
        <h2>Guided Recovery</h2>
        <p className="muted">Loading workflow revision controls…</p>
      </section>
    );
  }

  const currentDocField = ctx.extractionFields.find(f => f.fieldKey === selectedField);

  return (
    <section className="panel investigation-panel guided-recovery" aria-label="Guided recovery" aria-busy={busy}>
      <div className="investigation-heading">
        <h2>Guided Recovery &amp; Disposable Replay</h2>
        <span className="badge tone-info">
          {ctx.workflowName} · v{ctx.workflowVersion}
        </span>
      </div>
      <p className="muted">
        Configure a supported correction without pasting JSON, preview the exact Before / After difference, and test it
        in isolated memory. Replay never publishes workflows, quarantines mappings, modifies records, or resends jobs.
      </p>

      {message && (
        <div className="callout tone-danger" role="alert">
          {message}
        </div>
      )}

      {ctx.canValidate && (
        <div className="guided-recovery-builder">
          <div className="investigation-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => void requestSuggestion(false)}
            >
              Check deterministic suggestion
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy || !ctx.adviserStatus.available}
              onClick={() => void requestSuggestion(true)}
              title={ctx.adviserStatus.blockedReason ?? ctx.adviserStatus.label}
            >
              {ctx.adviserStatus.available
                ? ctx.adviserStatus.source === 'gemini'
                  ? 'Ask AI fix adviser'
                  : 'Ask offline fix adviser'
                : 'AI fix adviser paused'}
            </button>
          </div>

          {suggestion && (
            <div className="callout tone-warning" role="status">
              <strong>{suggestion.label}:</strong> {suggestion.rationale}
              <p className="muted">{suggestion.disclaimer}</p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applySuggestionToForm(suggestion)}
              >
                Load suggestion into editor
              </button>
            </div>
          )}

          <div className="guided-kind-tabs" role="group" aria-label="Correction type">
            {(
              [
                ['extraction-normalization', ctx.extractionEnabled],
                ['extraction-binding', ctx.extractionEnabled],
                ['workflow-binding', ctx.workflowActions.length > 0],
                ['semantic-contract', ctx.semanticEnabled],
              ] as Array<[GuidedRecoveryKind, boolean]>
            ).map(([itemKind, enabled]) => (
              <button
                key={itemKind}
                type="button"
                disabled={!enabled}
                aria-pressed={kind === itemKind}
                className={`btn btn-sm ${kind === itemKind ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => {
                  setKind(itemKind);
                  setProposalOrigin('human');
                }}
              >
                {RECOVERY_KIND_LABELS[itemKind]}
              </button>
            ))}
          </div>

          {kind === 'extraction-normalization' && (
            <div className="guided-recovery-fields">
              <label>
                Document field
                <select value={selectedField} onChange={e => syncExtractionField(e.target.value)}>
                  {ctx.extractionFields
                    .filter(f => f.source === 'document')
                    .map(f => (
                      <option key={f.fieldKey} value={f.fieldKey}>
                        {f.label} ({f.fieldKey})
                      </option>
                    ))}
                </select>
              </label>
              <fieldset className="guided-scope-choices">
                <legend>Formatting rules applied after reading</legend>
                {(currentDocField?.allowedNormalizations ?? []).map(norm => (
                  <label key={norm} className="investigation-check">
                    <input
                      type="checkbox"
                      checked={selectedNorms.includes(norm)}
                      onChange={e => {
                        setProposalOrigin('human');
                        setSelectedNorms(prev =>
                          e.target.checked ? [...prev, norm] : prev.filter(item => item !== norm),
                        );
                      }}
                    />
                    {NORMALIZATION_PLAIN_LABELS[norm]}
                  </label>
                ))}
              </fieldset>
            </div>
          )}

          {kind === 'extraction-binding' && (
            <div className="guided-recovery-fields">
              <label>
                Document field
                <select value={selectedField} onChange={e => syncExtractionField(e.target.value)}>
                  {ctx.extractionFields
                    .filter(f => f.source === 'document')
                    .map(f => (
                      <option key={f.fieldKey} value={f.fieldKey}>
                        {f.label} ({f.fieldKey})
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Plain-language meaning
                <input
                  value={bindingMeaning}
                  maxLength={140}
                  onChange={e => {
                    setProposalOrigin('human');
                    setBindingMeaning(e.target.value);
                  }}
                />
              </label>
              <label>
                Accepted document labels (comma-separated)
                <input
                  value={bindingAliases}
                  maxLength={320}
                  onChange={e => {
                    setProposalOrigin('human');
                    setBindingAliases(e.target.value);
                  }}
                />
              </label>
            </div>
          )}

          {kind === 'workflow-binding' && (
            <div className="investigation-form-grid">
              <label>
                Form step to update
                <select
                  value={selectedActionIndex}
                  onChange={e => {
                    const idx = Number(e.target.value);
                    setSelectedActionIndex(idx);
                    const act = ctx.workflowActions.find(a => a.actionIndex === idx);
                    if (act?.currentInputKey) setWorkflowFieldKey(act.currentInputKey);
                  }}
                >
                  {ctx.workflowActions.map(a => (
                    <option key={a.actionIndex} value={a.actionIndex}>
                      Step {a.actionIndex + 1} · {a.label} (currently {a.currentInputKey ?? a.currentFixedValue ?? 'none'})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Bind to workflow input field
                <select
                  value={workflowFieldKey}
                  onChange={e => {
                    setProposalOrigin('human');
                    setWorkflowFieldKey(e.target.value);
                  }}
                >
                  {ctx.fields.map(f => (
                    <option key={f.key} value={f.key}>
                      {f.label} ({f.key})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {kind === 'semantic-contract' && (
            <div className="guided-recovery-fields">
              <label>
                Protected form field
                <select value={semFieldKey} onChange={e => syncSemanticField(e.target.value)}>
                  {ctx.semanticContracts.map(c => (
                    <option key={c.fieldKey} value={c.fieldKey}>
                      {c.businessName} ({c.fieldKey})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Business field name
                <input
                  value={semBusinessName}
                  maxLength={80}
                  onChange={e => {
                    setProposalOrigin('human');
                    setSemBusinessName(e.target.value);
                  }}
                />
              </label>
              <label>
                Field meaning
                <input
                  value={semMeaning}
                  maxLength={200}
                  onChange={e => {
                    setProposalOrigin('human');
                    setSemMeaning(e.target.value);
                  }}
                />
              </label>
              <label>
                Authorized labels / aliases (comma-separated)
                <input
                  value={semAliases}
                  maxLength={320}
                  onChange={e => {
                    setProposalOrigin('human');
                    setSemAliases(e.target.value);
                  }}
                />
              </label>
              <label>
                Forbidden concepts (comma-separated)
                <input
                  value={semForbidden}
                  maxLength={320}
                  onChange={e => {
                    setProposalOrigin('human');
                    setSemForbidden(e.target.value);
                  }}
                />
              </label>
            </div>
          )}

          <div className="investigation-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void validateProposal()}>
              {busy ? 'Validating…' : 'Validate & preview Before / After'}
            </button>
          </div>
        </div>
      )}

      {preview && (
        <div className="guided-preview-card" aria-label="Before and After preview">
          <div className="investigation-heading">
            <h3>
              Before / After preview · {preview.kindLabel}
            </h3>
            <span className="badge tone-success">Validated against v{ctx.workflowVersion}</span>
          </div>
          <div className="guided-two-col">
            <div className="guided-diff-box">
              <strong>Before (current published revision)</strong>
              <p>{preview.beforeSummary}</p>
              <ul className="muted">
                {preview.beforeDetails.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
            <div className="guided-diff-box is-after">
              <strong>After (proposed candidate)</strong>
              <p>{preview.afterSummary}</p>
              <ul className="muted">
                {preview.afterDetails.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          </div>
          <p>
            <strong>Expected effect:</strong> {preview.expectedEffect}
          </p>
          <p className="muted">
            <strong>Affected workflows in scope:</strong>{' '}
            {preview.affectedWorkflows.map(w => `${w.name} v${w.version} (${w.relation})`).join(' · ')}
          </p>
          <details>
            <summary>Supporting evidence &amp; remaining uncertainty</summary>
            <p>
              <strong>Evidence:</strong> <code>{preview.supportingEvidence.join(' · ')}</code>
            </p>
            <ul>
              {preview.remainingUncertainty.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </details>
        </div>
      )}

      {preview && ctx.canReplay && (
        <div className="guided-replay-builder" aria-label="Disposable replay test scenarios">
          <h3>Define test scenarios &amp; independent expected outcomes</h3>
          <p className="muted">
            Each scenario requires a <strong>human-confirmed</strong> or <strong>independently supplied</strong>{' '}
            expected outcome. AI- or system-generated expectations are blocked from grading a fix.
          </p>

          {ctx.reusableControls.length > 0 && (
            <div className="investigation-actions">
              <span className="muted">Reuse qualified control from this tenant:</span>
              {ctx.reusableControls.map(tpl => (
                <button
                  key={tpl.id}
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => applyReusableControl(tpl)}
                >
                  {tpl.label}
                </button>
              ))}
            </div>
          )}

          <div className="guided-scenario-list">
            {scenarios.map((scenario, idx) => (
              <details
                key={scenario.role}
                className="guided-scenario-card"
                open={Boolean(openScenarios[scenario.role])}
                onToggle={e => {
                  const isOpen = (e.currentTarget as HTMLDetailsElement).open;
                  setOpenScenarios(prev => (prev[scenario.role] === isOpen ? prev : { ...prev, [scenario.role]: isOpen }));
                }}
              >
                <summary>
                  <strong>{scenario.title}</strong> ({scenario.role}) ·{' '}
                  {scenario.expectationOrigin === 'independent-supplied'
                    ? 'Independently supplied expectation'
                    : scenario.expectationOrigin === 'human-confirmed'
                      ? 'Human-confirmed expectation'
                      : 'Expected outcome not yet confirmed'}
                </summary>
                <p className="muted">{REPLAY_ROLE_LABELS[scenario.role].description}</p>
                <div className="investigation-form-grid">
                  {ctx.fields.map(field => (
                    <label key={field.key}>
                      Input: {field.label}
                      <input
                        value={scenario.inputs[field.key] ?? ''}
                        onChange={e =>
                          updateScenario(idx, {
                            inputs: { ...scenario.inputs, [field.key]: e.target.value },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                {preview.kind.startsWith('extraction-') && (
                  <label>
                    Synthetic document text lines (one line per value)
                    <textarea
                      rows={3}
                      value={scenario.documentLinesText}
                      onChange={e => updateScenario(idx, { documentLinesText: e.target.value })}
                    />
                  </label>
                )}
                <div className="investigation-form-grid">
                  <label>
                    Expected outcome
                    <select
                      value={scenario.expectedKind}
                      onChange={e =>
                        updateScenario(idx, {
                          expectedKind: e.target.value as EditableScenario['expectedKind'],
                          expectationOrigin: e.target.value === 'unset' ? undefined : 'human-confirmed',
                          expectationSourceLabel:
                            e.target.value === 'unset' ? '' : 'Confirmed by reviewer in Guided Recovery',
                        })
                      }
                    >
                      <option value="unset">Not yet set (validation incomplete)</option>
                      <option value="prepared">Should prepare exact field values</option>
                      <option value="stopped">Should stop safely without writing</option>
                    </select>
                  </label>
                  {scenario.expectedKind === 'stopped' && (
                    <label>
                      Expected stop stage
                      <select
                        value={scenario.expectedStopStage}
                        onChange={e => updateScenario(idx, { expectedStopStage: e.target.value as ReplayStopStage })}
                      >
                        <option value="input">Input validation</option>
                        <option value="extraction">Document extraction</option>
                        <option value="semantic">Field-meaning protection</option>
                        <option value="surface">Target control check</option>
                      </select>
                    </label>
                  )}
                </div>
                {scenario.expectedKind === 'prepared' && (
                  <div className="investigation-form-grid">
                    {ctx.fields.map(field => (
                      <label key={`exp-${field.key}`}>
                        Expected: {field.label}
                        <input
                          value={scenario.expectedFields[field.key] ?? ''}
                          onChange={e =>
                            updateScenario(idx, {
                              expectedFields: { ...scenario.expectedFields, [field.key]: e.target.value },
                              expectationOrigin: 'human-confirmed',
                              expectationSourceLabel: 'Confirmed by reviewer in Guided Recovery',
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                )}
              </details>
            ))}
          </div>

          {readiness && (
            <div
              className={`callout ${
                readiness.status === 'ready'
                  ? 'tone-success'
                  : readiness.status === 'self-grading-blocked'
                    ? 'tone-danger'
                    : 'tone-warning'
              }`}
              role="status"
            >
              <strong>
                {readiness.status === 'ready'
                  ? 'Ready for disposable replay'
                  : readiness.status === 'self-grading-blocked'
                    ? 'Self-graded validation blocked'
                    : 'Validation incomplete'}
                :
              </strong>{' '}
              {readiness.message}
              {readiness.missingItems.length > 0 && (
                <ul>
                  {readiness.missingItems.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <label className="investigation-check">
            <input
              type="checkbox"
              checked={authorizeReplay}
              onChange={e => setAuthorizeReplay(e.target.checked)}
            />
            Authorize one disposable in-memory replay (no publishing, no mapping quarantine, no real record writes)
          </label>

          <div className="investigation-actions">
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void checkReadiness()}>
              {busy ? 'Checking…' : 'Check replay readiness'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !authorizeReplay}
              onClick={() => void runReplay()}
            >
              {busy ? 'Running replay…' : 'Run disposable replay'}
            </button>
          </div>
        </div>
      )}

      {outcomeView && (
        <div className="guided-replay-outcome" aria-label="Replay validation results">
          <div className="investigation-heading">
            <h3>
              Replay validation · {outcomeView.validationStatus === 'complete' ? 'Completed' : 'Incomplete'}
            </h3>
            <span
              className={`badge ${
                outcomeView.validationStatus === 'complete' && outcomeView.actualReplayResults.allProposedPassed
                  ? 'tone-success'
                  : 'tone-warning'
              }`}
            >
              {outcomeView.validationStatus === 'incomplete'
                ? 'Incomplete validation'
                : outcomeView.actualReplayResults.allProposedPassed
                  ? 'All proposed scenarios passed'
                  : 'Review failed scenarios'}
            </span>
          </div>

          <div className="callout tone-info" role="status">
            <strong>Safety boundary:</strong> {outcomeView.safetyBoundaryNotice}
          </div>

          <div className="guided-two-col">
            <div className="guided-damage-card">
              <h4>1. System-generated suggestions</h4>
              {outcomeView.systemSuggestions.length === 0 ? (
                <p className="muted">No AI or system suggestions were used; proposal was configured manually.</p>
              ) : (
                <ul className="investigation-events">
                  {outcomeView.systemSuggestions.map((item, i) => (
                    <li key={i}>
                      <strong>{item.label}:</strong> {item.summary}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="guided-damage-card">
              <h4>2. Human-confirmed expected outcomes ({outcomeView.humanConfirmedExpectations.length})</h4>
              {outcomeView.humanConfirmedExpectations.length === 0 ? (
                <p className="muted">None supplied.</p>
              ) : (
                <ul className="investigation-events">
                  {outcomeView.humanConfirmedExpectations.map(item => (
                    <li key={item.scenarioId}>
                      <strong>{item.title}:</strong> {item.summary} <span className="muted">({item.sourceLabel})</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="guided-damage-card">
              <h4>3. Independently supplied expectations ({outcomeView.independentExpectations.length})</h4>
              {outcomeView.independentExpectations.length === 0 ? (
                <p className="muted">None supplied.</p>
              ) : (
                <ul className="investigation-events">
                  {outcomeView.independentExpectations.map(item => (
                    <li key={item.scenarioId}>
                      <strong>{item.title}:</strong> {item.summary} <span className="muted">({item.sourceLabel})</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="guided-damage-card">
              <h4>4. Actual disposable replay results</h4>
              {!outcomeView.actualReplayResults.executed ? (
                <p className="muted">Replay did not execute because validation requirements were incomplete.</p>
              ) : (
                <ul className="investigation-events">
                  {outcomeView.actualReplayResults.scenarios.map(item => (
                    <li key={item.id}>
                      <span className={`badge ${item.proposedPassed ? 'tone-success' : 'tone-danger'}`}>
                        {item.proposedPassed ? 'Passed' : 'Failed'}
                      </span>{' '}
                      {item.summary}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

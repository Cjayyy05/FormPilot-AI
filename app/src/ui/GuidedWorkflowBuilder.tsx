import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { authoringTargets } from '../authoring-model.ts';
import type { LibraryEntry, RecordingStatus, WorkflowDraft } from '../authoring-model.ts';
import type { ByoaRecordingStatus } from '../byoa-recorder.ts';
import type { MailConnectionPublic } from '../email-triggers.ts';
import {
  guidedSteps,
  type AdvancedOverrideSummary,
  type GuidedActivationOption,
  type GuidedApplicationStatus,
  type GuidedDraftPatch,
  type GuidedOrderPreference,
  type GuidedSessionState,
  type GuidedStep,
  type GuidedTaskProposal,
  type GuidedTaskTemplate,
  type GuidedTestReport,
} from '../guided-workflow-model.ts';
import type { AuthorizedFolderRecord, ScheduleFrequency } from '../scheduler.ts';
import type { InputFieldType } from '../workflows.ts';
import { Icon } from './icons.tsx';
import { api, jsonRequest } from './model.ts';
import type { Detail } from './model.ts';
import { PdfUploadZone } from './PdfUploadZone.tsx';

type GuidedBundleResponse = {
  entry: LibraryEntry;
  session: GuidedSessionState;
  advancedOverrides: AdvancedOverrideSummary;
  issues: string[];
  applications: GuidedApplicationStatus[];
  activationOptions: GuidedActivationOption[];
  warning?: string;
};

type ContextResponse = {
  templates: GuidedTaskTemplate[];
  applications: GuidedApplicationStatus[];
  adviserSource: 'paused' | 'injected' | 'gemini';
};

const stepMeta: Record<GuidedStep, { num: number; label: string }> = {
  describe: { num: 1, label: 'Describe' },
  connect: { num: 2, label: 'Connect app' },
  sample: { num: 3, label: 'Example PDF' },
  demonstrate: { num: 4, label: 'Demonstrate' },
  review: { num: 5, label: 'Review' },
  test: { num: 6, label: 'Test' },
  activate: { num: 7, label: 'Activate' },
};

const businessFieldTypeLabels: Record<InputFieldType, string> = {
  text: 'Text',
  identifier: 'Reference / ID',
  number: 'Whole number',
  decimal: 'Currency amount',
  date: 'Date',
  boolean: 'Yes / No',
  choice: 'Choice list',
};

const appCategoryBadge: Record<GuidedApplicationStatus['category'], { label: string; tone: 'success' | 'info' | 'warning' | 'danger' }> = {
  connected: { label: 'Connected', tone: 'success' },
  'needs-sign-in': { label: 'Sign-in needed', tone: 'info' },
  'needs-configuration': { label: 'Setup needed', tone: 'warning' },
  unqualified: { label: 'Not qualified', tone: 'danger' },
};

const request = <T,>(url: string, data: unknown, method = 'POST') => api<T>(url, jsonRequest(method, data));

export function GuidedWorkflowBuilder({
  workflowId,
  onBack,
  onSwitchToAdvanced,
  onOpenRun,
  onExecuteWorkflow,
  busy,
}: {
  workflowId?: string;
  onBack: () => void;
  onSwitchToAdvanced: (entry: LibraryEntry) => void;
  onOpenRun: (runId: string) => void;
  onExecuteWorkflow: (entry: LibraryEntry) => void;
  busy: boolean;
}) {
  const [templates, setTemplates] = useState<GuidedTaskTemplate[]>([]);
  const [applications, setApplications] = useState<GuidedApplicationStatus[]>([]);
  const [bundle, setBundle] = useState<GuidedBundleResponse>();
  const [step, setStep] = useState<GuidedStep>(workflowId ? 'review' : 'describe');

  // Step A1 state
  const [description, setDescription] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [proposal, setProposal] = useState<GuidedTaskProposal>();

  // Step A3 state
  const [sampleFile, setSampleFile] = useState<File>();
  const [sampleValues, setSampleValues] = useState<Record<string, string>>({});

  // Step A4 state
  const [recordAuthorized, setRecordAuthorized] = useState(false);
  const [recordType, setRecordType] = useState('Record');
  const [startPageId, setStartPageId] = useState('');
  const [startPath, setStartPath] = useState('');
  const [builtInRec, setBuiltInRec] = useState<RecordingStatus>({ state: 'idle', events: [] });
  const [byoaRec, setByoaRec] = useState<ByoaRecordingStatus>({ state: 'idle', events: [] });
  const [fixedDrafts, setFixedDrafts] = useState<Record<string, string>>({});

  // Step A5 local edits (synced directly to real WorkflowDraft via PATCH)
  const [draftName, setDraftName] = useState('');
  const [docTypeDraft, setDocTypeDraft] = useState('');
  const [extractionEnabled, setExtractionEnabled] = useState(true);

  // Step A6 state
  const [testRunId, setTestRunId] = useState('');
  const [testReport, setTestReport] = useState<GuidedTestReport>();
  const [testDetail, setTestDetail] = useState<Detail>();
  const [reviewed, setReviewed] = useState(false);
  const [seedValues, setSeedValues] = useState<Record<string, string>>({});
  const [qualificationId, setQualificationId] = useState('');

  // Step A7 state
  const [mailConnections, setMailConnections] = useState<MailConnectionPublic[]>([]);
  const [folders, setFolders] = useState<AuthorizedFolderRecord[]>([]);
  const [scheduleName, setScheduleName] = useState('');
  const [scheduleSourceType, setScheduleSourceType] = useState<'folder' | 'mailbox'>('folder');
  const [scheduleSourceId, setScheduleSourceId] = useState('');
  const [scheduleFreq, setScheduleFreq] = useState<ScheduleFrequency>('hourly');
  const [emailRuleName, setEmailRuleName] = useState('');
  const [emailConnId, setEmailConnId] = useState('');
  const [emailSubjectFilter, setEmailSubjectFilter] = useState('');

  const [loadingInitial, setLoadingInitial] = useState(Boolean(workflowId));
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [notice, setNotice] = useState('');

  const entry = bundle?.entry;
  const session = bundle?.session;
  const draft: WorkflowDraft | undefined = entry?.draft ?? entry?.published;

  const syncFromBundle = useCallback((next: GuidedBundleResponse, preserveStep = false) => {
    setBundle(next);
    setApplications(next.applications);
    if (!preserveStep) setStep(next.session.currentStep);
    setDescription(next.session.taskDescription || '');
    setSampleValues(next.session.sampleValues ?? {});
    const active = next.entry.draft ?? next.entry.published;
    if (active) {
      setDraftName(active.name);
      setDocTypeDraft(active.extraction?.documentType ?? '');
      setExtractionEnabled(Boolean(active.extraction?.enabled));
      if (active.byoaConfig) {
        setRecordType(active.byoaConfig.recordType || 'Record');
        setStartPageId(active.byoaConfig.startPageId || '');
        setStartPath(active.byoaConfig.startPath || '');
      } else if (active.applicationProfileId) {
        const app = next.applications.find(a => a.applicationProfileId === active.applicationProfileId);
        if (app) {
          setStartPageId(app.startPageId ?? '');
          setStartPath(app.startPath ?? '');
        }
      }
    }
    if (next.entry.testRunId) setTestRunId(next.entry.testRunId);
    if (next.warning) setWarning(next.warning);
  }, []);

  const loadContext = useCallback(async () => {
    const ctx = await api<ContextResponse>('/api/guided-workflows/context');
    setTemplates(ctx.templates);
    setApplications(ctx.applications);
  }, []);

  const loadWorkflow = useCallback(async (id: string, preserveStep = false) => {
    const data = await api<GuidedBundleResponse>(`/api/guided-workflows/${id}`);
    syncFromBundle(data, preserveStep);
  }, [syncFromBundle]);

  useEffect(() => {
    void (async () => {
      try {
        await loadContext();
        if (workflowId) await loadWorkflow(workflowId, false);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not load guided workflow builder.');
      } finally {
        setLoadingInitial(false);
      }
    })();
  }, [workflowId, loadContext, loadWorkflow]);

  // Poll recording status while on Step A4
  useEffect(() => {
    if (step !== 'demonstrate' || !draft || draft.target === 'simulated-erp') return;
    let active = true;
    async function poll() {
      try {
        if (draft?.target === 'byoa') {
          const st = await api<ByoaRecordingStatus>('/api/byoa/recording');
          if (active) setByoaRec(st);
        } else {
          const st = await api<RecordingStatus>('/api/recording');
          if (active) setBuiltInRec(st);
        }
      } catch {
        // Ignore transient poll errors
      }
    }
    void poll();
    const timer = window.setInterval(poll, 700);
    return () => { active = false; window.clearInterval(timer); };
  }, [step, draft]);

  // Poll dry-run test report while on Step A6
  useEffect(() => {
    if (step !== 'test' || !entry || !testRunId) return;
    let active = true;
    async function poll() {
      try {
        const res = await api<{ report: GuidedTestReport; detail: Detail }>(`/api/guided-workflows/${entry!.id}/test-report/${testRunId}`);
        if (active) {
          setTestReport(res.report);
          setTestDetail(res.detail);
        }
      } catch {
        // Ignore transient poll errors
      }
    }
    void poll();
    const timer = window.setInterval(poll, 700);
    return () => { active = false; window.clearInterval(timer); };
  }, [step, entry, testRunId]);

  // Load mailbox connections and folders when entering Step A7
  useEffect(() => {
    if (step !== 'activate') return;
    void (async () => {
      try {
        const [mailRes, folderRes] = await Promise.all([
          api<{ connections: MailConnectionPublic[] }>('/api/mail/connections'),
          api<{ folders: AuthorizedFolderRecord[] }>('/api/folders'),
        ]);
        setMailConnections(mailRes.connections);
        setFolders(folderRes.folders);
        if (mailRes.connections.length && !emailConnId) setEmailConnId(mailRes.connections[0]!.id);
        if (folderRes.folders.length && !scheduleSourceId) {
          setScheduleSourceType('folder');
          setScheduleSourceId(folderRes.folders[0]!.id);
        } else if (mailRes.connections.length && !scheduleSourceId) {
          setScheduleSourceType('mailbox');
          setScheduleSourceId(mailRes.connections[0]!.id);
        }
      } catch {
        // Non-fatal
      }
    })();
  }, [step, emailConnId, scheduleSourceId]);

  async function act(work: () => Promise<void>) {
    setWorking(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Guided setup action failed.');
    } finally {
      setWorking(false);
    }
  }

  async function patchWorkflow(update: {
    currentStep?: GuidedStep;
    orderPreference?: GuidedOrderPreference;
    sampleValues?: Record<string, string>;
    applicationProfileId?: string;
    draftPatch?: GuidedDraftPatch;
  }, successNotice?: string) {
    if (!entry) return;
    const updated = await request<GuidedBundleResponse>(
      `/api/guided-workflows/${entry.id}`,
      { revision: entry.revision, ...update },
      'PATCH',
    );
    syncFromBundle(updated, !update.currentStep);
    if (successNotice) setNotice(successNotice);
  }

  function goToStep(nextStep: GuidedStep) {
    if (!entry) {
      if (nextStep === 'describe') setStep('describe');
      return;
    }
    setStep(nextStep);
    if (!entry.archived) {
      void patchWorkflow({ currentStep: nextStep, sampleValues }).catch(() => {});
    }
  }

  // Step A1 handlers
  function handlePropose(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      setWarning('');
      const res = await request<{ proposal: GuidedTaskProposal; warning?: string; applications: GuidedApplicationStatus[] }>(
        '/api/guided-workflows/propose',
        { description, ...(selectedTemplateId ? { templateId: selectedTemplateId } : {}) },
      );
      setProposal(res.proposal);
      setApplications(res.applications);
      if (res.warning) setWarning(res.warning);
    });
  }

  function handleStartDraft() {
    if (!proposal || !proposal.supported) return;
    void act(async () => {
      const created = await request<GuidedBundleResponse>('/api/guided-workflows', {
        proposal,
        taskDescription: description || proposal.businessObjective,
        orderPreference: 'sample-first',
        initialStep: 'connect',
      });
      syncFromBundle(created, false);
      setNotice('Guided draft created. Your progress is saved automatically.');
    });
  }

  // Step A3 handlers
  function handleSampleUpload(e: FormEvent) {
    e.preventDefault();
    if (!sampleFile || !entry) return;
    void act(async () => {
      const res = await api<GuidedBundleResponse>(`/api/guided-workflows/${entry.id}/sample-pdf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Document-Name': sampleFile.name.replace(/[^a-zA-Z0-9_. -]/g, '_'),
          'X-Workflow-Revision': String(entry.revision),
        },
        body: sampleFile,
      });
      setSampleFile(undefined);
      syncFromBundle(res, true);
      setNotice(`Analyzed "${sampleFile.name}" and updated the workflow fields.`);
    });
  }

  // Step A4 handlers
  const isRecordingActive = draft?.target === 'byoa'
    ? ['recording', 'paused', 'finishing'].includes(byoaRec.state)
    : ['opening', 'recording', 'paused', 'finishing'].includes(builtInRec.state);

  function startGuidedRecording(e: FormEvent) {
    e.preventDefault();
    if (!entry || !draft) return;
    void act(async () => {
      // Save latest sample values before starting recording
      const saved = await request<GuidedBundleResponse>(
        `/api/guided-workflows/${entry.id}`,
        { revision: entry.revision, sampleValues },
        'PATCH',
      );
      syncFromBundle(saved, true);
      const res = await request<{ kind: string; status: RecordingStatus | ByoaRecordingStatus }>(
        `/api/guided-workflows/${entry.id}/record/start`,
        {
          revision: saved.entry.revision,
          authorized: true,
          ...(draft.target === 'byoa' ? { recordType, startPageId, startPath } : {}),
        },
      );
      if (res.kind === 'byoa') setByoaRec(res.status as ByoaRecordingStatus);
      else setBuiltInRec(res.status as RecordingStatus);
      setNotice('Browser opened for demonstration. Enter your sample values, then return here and click "Finish demonstration".');
    });
  }

  function controlGuidedRecording(cmd: 'pause' | 'resume' | 'stop' | 'cancel') {
    if (!entry) return;
    void act(async () => {
      const res = await request<{ kind: string; status: RecordingStatus | ByoaRecordingStatus; bundle?: GuidedBundleResponse }>(
        `/api/guided-workflows/${entry.id}/record/${cmd}`,
        {},
      );
      if (res.kind === 'byoa') setByoaRec(res.status as ByoaRecordingStatus);
      else setBuiltInRec(res.status as RecordingStatus);
      if (res.bundle) {
        await loadWorkflow(entry.id, true);
        setNotice('Demonstration captured. Review the proposed bindings below.');
      }
    });
  }

  function resolveClarification(controlKey: string, value: { input: string } | { fixed: string }) {
    if (!entry) return;
    void act(async () => {
      await patchWorkflow(
        { draftPatch: { actionBindings: [{ control: controlKey, value }] } },
        'Binding updated on the workflow draft.',
      );
    });
  }

  // Step A6 handlers
  function runGuidedTest(e: FormEvent) {
    e.preventDefault();
    if (!entry || !draft) return;
    void act(async () => {
      // Save sample values first
      const saved = await request<GuidedBundleResponse>(
        `/api/guided-workflows/${entry.id}`,
        { revision: entry.revision, sampleValues },
        'PATCH',
      );
      syncFromBundle(saved, true);
      const result = await request<{ entry: LibraryEntry; id: string }>(
        `/api/workflows/${entry.id}/test`,
        { revision: saved.entry.revision, input: sampleValues },
      );
      setTestRunId(result.id);
      setTestReport(undefined);
      setReviewed(false);
      setQualificationId('');
      await loadWorkflow(entry.id, true);
    });
  }

  function handlePublish() {
    if (!entry || !testRunId || !reviewed) return;
    void act(async () => {
      await request<LibraryEntry>(`/api/workflows/${entry.id}/publish`, {
        revision: entry.revision,
        reviewed: true,
        testRunId,
      });
      await loadWorkflow(entry.id, true);
      setStep('activate');
      setNotice(`Version ${entry.draftVersion ?? entry.latest + 1} published. Choose how you want to run it.`);
    });
  }

  const selectedApp = draft
    ? applications.find(a =>
        draft.target === 'byoa'
          ? a.applicationProfileId === draft.applicationProfileId
          : a.target === draft.target,
      )
    : undefined;

  const currentStepIndex = guidedSteps.indexOf(step);

  return (
    <div className="view-stack guided-builder" aria-busy={working || loadingInitial}>
      {/* Top navigation & mode switcher */}
      <div className="guided-topbar">
        <button type="button" className="text-btn" onClick={onBack}>
          ← All workflows
        </button>
        <div className="workflow-actions">
          {bundle?.advancedOverrides.hasOverrides && (
            <span
              className="badge tone-info"
              title={`Preserved read-only: ${bundle.advancedOverrides.items.join('; ')}`}
              data-testid="advanced-overrides-indicator"
            >
              Advanced settings preserved ({bundle.advancedOverrides.items.length})
            </span>
          )}
          {entry && !entry.archived && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={working}
              onClick={() => void act(() => patchWorkflow({ currentStep: step, sampleValues }, 'Draft progress saved.'))}
            >
              Save draft
            </button>
          )}
          {entry && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={working}
              onClick={() => onSwitchToAdvanced(entry)}
            >
              Switch to Advanced mode
            </button>
          )}
        </div>
      </div>

      {/* Header */}
      <div className="page-head">
        <div>
          <h1 className="page-title">{draft?.name || 'Create guided workflow'}</h1>
          <p className="muted-sm">
            {entry
              ? `${authoringTargets[draft!.target].label} · ${entry.draftVersion ? `Draft v${entry.draftVersion}` : `Published v${entry.latest}`} · Guided setup`
              : 'Describe your document task in plain language. No JSON, selectors, or scripts required.'}
          </p>
        </div>
      </div>

      {/* Compact horizontal 7-step bar */}
      <nav
        className="guided-stepper"
        aria-label="Guided workflow steps"
        onKeyDown={e => {
          if (!entry) return;
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const delta = e.key === 'ArrowRight' ? 1 : -1;
            const nextIdx = (currentStepIndex + delta + guidedSteps.length) % guidedSteps.length;
            goToStep(guidedSteps[nextIdx]!);
            const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
            buttons[nextIdx]?.focus();
          }
        }}
      >
        {guidedSteps.map(stepKey => {
          const meta = stepMeta[stepKey];
          const isCurrent = step === stepKey;
          const isLocked = !entry && stepKey !== 'describe';
          const isCompleted = Boolean(entry) && guidedSteps.indexOf(stepKey) < currentStepIndex;
          return (
            <button
              key={stepKey}
              type="button"
              className={`guided-step-btn ${isCurrent ? 'is-current' : ''} ${isCompleted ? 'is-done' : ''}`}
              disabled={isLocked}
              aria-current={isCurrent ? 'step' : undefined}
              onClick={() => goToStep(stepKey)}
            >
              <span className="guided-step-num tabular">{meta.num}</span>
              <span>{meta.label}</span>
            </button>
          );
        })}
      </nav>

      {loadingInitial && !entry && (
        <section className="surface" aria-label="Loading workflow">
          <div className="surface-body">
            <p className="muted-sm" role="status">Loading guided workflow draft…</p>
          </div>
        </section>
      )}

      {/* Alerts */}
      {error && (
        <div className="callout tone-danger" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{error}</div>
        </div>
      )}
      {warning && (
        <div className="callout tone-warning" role="status">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{warning}</div>
        </div>
      )}
      {notice && (
        <div className="callout tone-success" role="status">
          <Icon name="check" size={15} className="callout-icon" />
          <div className="callout-body">{notice}</div>
        </div>
      )}

      {/* Subtle read-only Advanced override disclosure */}
      {bundle?.advancedOverrides.hasOverrides && (
        <details className="guided-override-box">
          <summary>
            Advanced-only settings are preserved untouched when saving from Guided mode ({bundle.advancedOverrides.items.length})
          </summary>
          <ul>
            {bundle.advancedOverrides.items.map(item => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}

      {/* ================================================================= */}
      {/* STEP A1 — DESCRIBE THE BUSINESS TASK                              */}
      {/* ================================================================= */}
      {step === 'describe' && (
        <section className="surface">
          <div className="surface-header">
            <h2>1. Describe what you want to automate</h2>
            <span className="muted-sm">Templates first · no scripts or selectors</span>
          </div>
          <div className="surface-body view-stack">
            <div className="guided-template-grid">
              {templates.map(tpl => (
                <button
                  key={tpl.id}
                  type="button"
                  aria-pressed={selectedTemplateId === tpl.id}
                  className={`guided-template-card ${selectedTemplateId === tpl.id ? 'is-selected' : ''}`}
                  onClick={() => {
                    setSelectedTemplateId(tpl.id);
                    if (!description.trim()) setDescription(tpl.examplePrompt);
                  }}
                >
                  <strong>{tpl.title}</strong>
                  <p className="muted-sm">{tpl.summary}</p>
                </button>
              ))}
            </div>

            <form className="view-stack" onSubmit={handlePropose}>
              <label className="field">
                Describe your task in plain English
                <textarea
                  rows={3}
                  maxLength={500}
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder="e.g. Whenever I receive a supplier invoice PDF, extract its details and prepare the invoice in my accounting system."
                />
              </label>
              <div className="workflow-actions">
                <button type="submit" className="btn btn-primary" disabled={working || (!description.trim() && !selectedTemplateId)}>
                  Plan workflow
                </button>
                {selectedTemplateId && (
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => { setSelectedTemplateId(''); setProposal(undefined); }}
                  >
                    Clear template
                  </button>
                )}
              </div>
            </form>

            {proposal && (
              <div className={`guided-proposal-card ${proposal.supported ? '' : 'is-unsupported'}`}>
                <div className="exec-title-row">
                  <strong>{proposal.suggestedName}</strong>
                  <span className={`badge tone-${proposal.supported ? 'success' : 'danger'}`}>
                    {proposal.supported ? 'Supported task' : 'Unsupported operation'}
                  </span>
                  <span className="badge tone-neutral">
                    {proposal.source === 'deterministic-template'
                      ? 'Built-in plan'
                      : proposal.source === 'injected-adviser'
                        ? 'Injected AI adviser'
                        : 'AI adviser'}
                  </span>
                </div>

                {!proposal.supported ? (
                  <p className="field-error">{proposal.unsupportedReason}</p>
                ) : (
                  <>
                    <dl className="kv-grid">
                      <div className="kv-cell"><dt>Business goal</dt><dd>{proposal.businessObjective}</dd></div>
                      <div className="kv-cell"><dt>Destination app</dt><dd>{authoringTargets[proposal.target].label} · {proposal.operationLabel}</dd></div>
                      <div className="kv-cell"><dt>Expected input</dt><dd>{proposal.expectedInputSource === 'pdf-document' ? `PDF (${proposal.documentType})` : 'Manual form'}</dd></div>
                      <div className="kv-cell"><dt>Suggested trigger</dt><dd>{proposal.proposedTrigger}</dd></div>
                    </dl>
                    {proposal.proposedFields.length > 0 && (
                      <div>
                        <p className="muted-sm">Proposed business fields ({proposal.proposedFields.length}):</p>
                        <div className="doc-ext-badges">
                          {proposal.proposedFields.map(f => (
                            <span className="badge tone-neutral" key={f.key}>
                              {f.label} ({businessFieldTypeLabels[f.type]}{f.required ? '' : ', optional'})
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    <p className="muted-sm"><strong>Approval boundary:</strong> {proposal.approvalSummary}</p>
                    {proposal.limitations.length > 0 && (
                      <ul className="muted-sm guided-limits-list">
                        {proposal.limitations.map(lim => <li key={lim}>{lim}</li>)}
                      </ul>
                    )}
                    {!entry && (
                      <div>
                        <button type="button" className="btn btn-primary" disabled={working} onClick={handleStartDraft}>
                          Create guided draft & continue →
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A2 — GUIDED APPLICATION CONNECTION                           */}
      {/* ================================================================= */}
      {step === 'connect' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>2. Connect destination application</h2>
            <span className="muted-sm">Repeat workflow creation vs. one-time admin qualification</span>
          </div>
          <div className="surface-body view-stack">
            <p className="muted-sm">
              Check that your target application is connected and ready. FormPilot never stores passwords, bypasses TLS, or marks unqualified apps as ready.
            </p>
            <div className="view-stack">
              {applications
                .filter(app => draft.target === 'byoa' ? app.target === 'byoa' : app.target === draft.target)
                .map(app => {
                  const badge = appCategoryBadge[app.category];
                  const isSelected = draft.target === 'byoa'
                    ? draft.applicationProfileId === app.applicationProfileId
                    : draft.target === app.target;
                  return (
                    <div className={`workflow-ext-card ${isSelected ? 'is-selected-card' : ''}`} key={app.id}>
                      <div className="workflow-ext-head">
                        <div className="exec-title-row">
                          <strong>{app.displayName}</strong>
                          <span className={`badge tone-${badge.tone}`}>{badge.label}</span>
                          {app.executionEnvironment === 'trusted-attended-https' && (
                            <span className="badge tone-warning">Attended HTTPS · preparation only</span>
                          )}
                        </div>
                        {app.origin && <span className="muted-sm mono">{app.origin}</span>}
                      </div>
                      <p className="muted-sm">{app.plainExplanation}</p>
                      {app.prerequisites.length > 0 && (
                        <ul className="muted-sm guided-limits-list">
                          {app.prerequisites.map(p => <li key={p}>{p}</li>)}
                        </ul>
                      )}
                      <div className="workflow-actions">
                        {draft.target === 'byoa' && app.applicationProfileId && app.category !== 'unqualified' && !isSelected && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={working}
                            onClick={() => void act(() => patchWorkflow({ applicationProfileId: app.applicationProfileId }, `Selected ${app.displayName}.`))}
                          >
                            Use this app
                          </button>
                        )}
                        {app.applicationProfileId && app.category === 'needs-sign-in' && (
                          <>
                            {app.operatorSessionStatus !== 'authenticated' && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={working}
                                onClick={() => void act(async () => {
                                  await request(`/api/applications/${app.applicationProfileId}/auth/start`, { purpose: 'operator' });
                                  await loadWorkflow(entry.id, true);
                                  setNotice('Operator browser opened. Sign in manually, then click "Confirm operator sign-in".');
                                })}
                              >
                                Open operator sign-in
                              </button>
                            )}
                            {app.operatorSessionStatus === 'authenticating' && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={working}
                                onClick={() => void act(async () => {
                                  await request(`/api/applications/${app.applicationProfileId}/auth/confirm`, { purpose: 'operator' });
                                  await loadWorkflow(entry.id, true);
                                  setNotice('Operator sign-in verified.');
                                })}
                              >
                                Confirm operator sign-in
                              </button>
                            )}
                            {app.readerSessionStatus && app.readerSessionStatus !== 'authenticated' && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={working}
                                onClick={() => void act(async () => {
                                  await request(`/api/applications/${app.applicationProfileId}/auth/start`, { purpose: 'reader' });
                                  await loadWorkflow(entry.id, true);
                                  setNotice('Reader browser opened. Sign in with the read-only account, then confirm.');
                                })}
                              >
                                Open reader sign-in
                              </button>
                            )}
                            {app.readerSessionStatus === 'authenticating' && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={working}
                                onClick={() => void act(async () => {
                                  await request(`/api/applications/${app.applicationProfileId}/auth/confirm`, { purpose: 'reader' });
                                  await loadWorkflow(entry.id, true);
                                  setNotice('Reader sign-in verified.');
                                })}
                              >
                                Confirm reader sign-in
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              {draft.target === 'byoa' && applications.filter(a => a.target === 'byoa').length === 0 && (
                <div className="callout tone-warning">
                  <div className="callout-body">
                    No registered BYOA applications yet. Ask an administrator to register the target profile in <strong>Applications</strong> first (one-time admin qualification).
                  </div>
                </div>
              )}
            </div>
            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('describe')}>← Back</button>
              <button type="button" className="btn btn-primary" onClick={() => goToStep(session?.orderPreference === 'record-first' ? 'demonstrate' : 'sample')}>
                Continue to {session?.orderPreference === 'record-first' ? 'Demonstrate' : 'Example PDF'} →
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A3 — PROVIDE AN EXAMPLE DOCUMENT (DEFAULT BEFORE RECORDING)  */}
      {/* ================================================================= */}
      {step === 'sample' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>3. Upload an example synthetic PDF</h2>
            <button
              type="button"
              className="text-btn"
              onClick={() => void act(async () => {
                await patchWorkflow({ orderPreference: 'record-first', currentStep: 'demonstrate' });
              })}
            >
              Prefer to demonstrate first? Skip to Step 4 →
            </button>
          </div>
          <div className="surface-body view-stack">
            <p className="muted-sm">
              Uploading an example synthetic PDF first lets FormPilot propose business fields, data types, and sample values so you can enter real sample values during demonstration and avoid ambiguous field mappings.
            </p>

            <PdfUploadZone
              inputId="guided-sample-pdf"
              srLabel="Example synthetic business PDF"
              title="Drop a synthetic example PDF here or browse files"
              draggingTitle="Drop example PDF here"
              hint="Synthetic PDF · 1–5 pages · up to 5 MB · analyzed offline unless AI adviser is explicitly authorized"
              readyHint="Ready to inspect fields and sample values"
              submitLabel="Analyze example PDF"
              workingLabel="Inspecting PDF…"
              file={sampleFile}
              onFileChange={setSampleFile}
              busy={busy}
              working={working}
              variant="panel"
              onSubmit={handleSampleUpload}
            />

            {session?.sampleDocument && (
              <div className="workflow-ext-card">
                <div className="workflow-ext-head">
                  <strong>{session.sampleDocument.filename}</strong>
                  <span className="badge tone-info">
                    {session.sampleDocument.source === 'deterministic-pdf' ? 'Offline PDF inspection' : session.sampleDocument.source}
                  </span>
                </div>
                <p className="muted-sm">{session.sampleDocument.documentSummary}</p>
                {session.sampleDocument.warnings.map(w => (
                  <p className="callout tone-warning" key={w}>{w}</p>
                ))}
              </div>
            )}

            {draft.fields.length > 0 && (
              <div className="view-stack">
                <h3 className="workflow-subhead">Proposed business fields &amp; sample values</h3>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Field</th>
                        <th>Type</th>
                        <th>Required</th>
                        <th>Sample value (for demonstration &amp; dry run)</th>
                        <th>Document evidence</th>
                      </tr>
                    </thead>
                    <tbody>
                      {draft.fields.map(field => {
                        const analyzed = session?.sampleDocument?.fields.find(f => f.key === field.key);
                        return (
                          <tr key={field.key}>
                            <td>
                              <strong>{field.label}</strong>
                              {analyzed?.normalization?.length && (
                                <div className="muted-sm">Auto-format: {analyzed.normalization.join(', ')}</div>
                              )}
                            </td>
                            <td className="muted-sm">{businessFieldTypeLabels[field.type]}</td>
                            <td>
                              <span className={`badge tone-${field.required ? 'info' : 'neutral'}`}>
                                {field.required ? 'Required' : 'Optional'}
                              </span>
                            </td>
                            <td>
                              {field.type === 'choice' && field.options?.length ? (
                                <select
                                  aria-label={`Sample value for ${field.label}`}
                                  value={sampleValues[field.key] ?? field.defaultValue ?? ''}
                                  onChange={e => setSampleValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                                >
                                  <option value="">Select sample value</option>
                                  {field.options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                </select>
                              ) : (
                                <input
                                  aria-label={`Sample value for ${field.label}`}
                                  type={field.type === 'date' ? 'date' : 'text'}
                                  value={sampleValues[field.key] ?? field.defaultValue ?? ''}
                                  placeholder={`Enter synthetic ${field.label.toLowerCase()}`}
                                  onChange={e => setSampleValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                                />
                              )}
                              {analyzed?.validationError && <div className="field-error">{analyzed.validationError}</div>}
                            </td>
                            <td className="muted-sm">
                              {analyzed?.evidence
                                ? `"${analyzed.evidence}"${analyzed.page ? ` (p.${analyzed.page})` : ''}`
                                : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('connect')}>← Back</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={working}
                onClick={() => void act(() => patchWorkflow({ currentStep: 'demonstrate', sampleValues }))}
              >
                Save sample values &amp; continue →
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A4 — DEMONSTRATE THE TASK (GUIDED RECORDER)                  */}
      {/* ================================================================= */}
      {step === 'demonstrate' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>4. Demonstrate how to fill the application</h2>
            <span className="muted-sm">Writes are held automatically — nothing is submitted</span>
          </div>
          <div className="surface-body view-stack">
            {/* Plain pre-recording guidance */}
            <div className="callout tone-info">
              <Icon name="info" size={15} className="callout-icon" />
              <div className="callout-body">
                <strong>What happens during demonstration:</strong>{' '}
                {draft.target === 'simulated-erp'
                  ? 'Local Accounting ERP already uses FormPilot’s built-in qualified invoice screens. Review the mapped fields below or proceed directly to Review.'
                  : `FormPilot opens ${selectedApp?.displayName ?? authoringTargets[draft.target].label} in an isolated browser window. Type the sample values shown below into the form, then return here and click "Finish demonstration". Clicking Save is blocked automatically so nothing is submitted.`}
              </div>
            </div>

            {/* Reference sample values from Step A3 */}
            {Object.keys(sampleValues).length > 0 && (
              <div className="workflow-ext-card">
                <strong>Sample values to type during demonstration (from Step 3):</strong>
                <div className="doc-ext-badges">
                  {draft.fields.map(f => sampleValues[f.key] ? (
                    <span className="badge tone-neutral" key={f.key}>
                      {f.label}: <span className="mono">{sampleValues[f.key]}</span>
                    </span>
                  ) : null)}
                </div>
              </div>
            )}

            {/* Live Recorder integration for Snipe-IT, EspoCRM, and BYOA */}
            {draft.target !== 'simulated-erp' && (
              <div className="workflow-ext-card view-stack">
                {isRecordingActive ? (
                  <>
                    <p role="status">
                      <strong>Recording active</strong> ·{' '}
                      {draft.target === 'byoa' ? `${byoaRec.events.length} captured actions` : `${builtInRec.events.length} captured actions`}
                    </p>
                    <div className="workflow-actions">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={working}
                        onClick={() => controlGuidedRecording((draft.target === 'byoa' ? byoaRec.state : builtInRec.state) === 'paused' ? 'resume' : 'pause')}
                      >
                        {(draft.target === 'byoa' ? byoaRec.state : builtInRec.state) === 'paused' ? 'Resume' : 'Pause'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={working}
                        onClick={() => controlGuidedRecording('stop')}
                      >
                        Finish demonstration
                      </button>
                      <button
                        type="button"
                        className="text-btn"
                        disabled={working}
                        onClick={() => controlGuidedRecording('cancel')}
                      >
                        Cancel
                      </button>
                    </div>
                  </>
                ) : (
                  <form className="view-stack" onSubmit={startGuidedRecording}>
                    {draft.target === 'byoa' && (
                      <div className="field-grid">
                        <label className="field">
                          Record type name
                          <input value={recordType} onChange={e => setRecordType(e.target.value)} required maxLength={80} />
                        </label>
                        <label className="field">
                          Starting page path
                          <input value={startPath} onChange={e => setStartPath(e.target.value)} required maxLength={200} />
                        </label>
                      </div>
                    )}
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={recordAuthorized}
                        onChange={e => setRecordAuthorized(e.target.checked)}
                        required
                      />
                      <span>I am authorized to demonstrate this form using synthetic sample data only.</span>
                    </label>
                    {selectedApp && !selectedApp.canRecord && (
                      <p className="callout tone-warning">
                        {selectedApp.displayName} is not currently ready for recording ({selectedApp.statusLabel}). Return to Step 2 to connect or sign in first.
                      </p>
                    )}
                    <div>
                      <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={working || !recordAuthorized || Boolean(selectedApp && !selectedApp.canRecord)}
                      >
                        Start guided demonstration
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {/* Unsupported recorded actions — NEVER hidden */}
            {session && session.unsupportedActions.length > 0 && (
              <div className="callout tone-danger" role="alert">
                <Icon name="alert" size={15} className="callout-icon" />
                <div className="callout-body">
                  <strong>Unsupported actions were detected during demonstration:</strong>
                  <ul className="guided-limits-list">
                    {session.unsupportedActions.map(u => (
                      <li key={`${u.index}-${u.reason}`}>{u.plainExplanation}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {/* Business-level binding clarifications — NEVER silently guessed */}
            {session && session.clarifications.length > 0 && (
              <div className="view-stack">
                <h3 className="workflow-subhead">Questions to confirm before continuing</h3>
                {session.clarifications.map(item => (
                  <div className="workflow-ext-card view-stack" key={item.controlKey}>
                    <div className="exec-title-row">
                      <strong>{item.question}</strong>
                      <span className="badge tone-warning">Needs your choice</span>
                    </div>
                    <div className="workflow-actions">
                      {item.candidateFields.map(cand => (
                        <button
                          key={cand.key}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={working}
                          onClick={() => resolveClarification(item.controlKey, { input: cand.key })}
                        >
                          Use {cand.label}{cand.sampleValue ? ` (${cand.sampleValue})` : ''}
                        </button>
                      ))}
                      {item.suggestedFixed && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={working}
                          onClick={() => resolveClarification(item.controlKey, { fixed: item.suggestedFixed! })}
                        >
                          Always use fixed value "{item.suggestedFixed}"
                        </button>
                      )}
                    </div>
                    <div className="workflow-actions">
                      <input
                        aria-label={`Fixed value for ${item.controlLabel}`}
                        placeholder="Or enter a fixed value…"
                        value={fixedDrafts[item.controlKey] ?? ''}
                        onChange={e => setFixedDrafts(prev => ({ ...prev, [item.controlKey]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={working || !(fixedDrafts[item.controlKey]?.trim())}
                        onClick={() => resolveClarification(item.controlKey, { fixed: fixedDrafts[item.controlKey]!.trim() })}
                      >
                        Set fixed value
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('sample')}>← Back</button>
              <button type="button" className="btn btn-primary" onClick={() => goToStep('review')}>
                Continue to Review →
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A5 — REVIEW PROPOSED AUTOMATION (DIRECTLY EDITS REAL DRAFT)  */}
      {/* ================================================================= */}
      {step === 'review' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>5. Review your automation</h2>
            <span className="muted-sm">Edits update the actual workflow draft directly</span>
          </div>
          <div className="surface-body view-stack">
            <div className="field-grid">
              <label className="field">
                Workflow name
                <input
                  value={draftName}
                  maxLength={100}
                  onChange={e => setDraftName(e.target.value)}
                />
              </label>
              <label className="field">
                Document type
                <input
                  value={docTypeDraft}
                  maxLength={100}
                  placeholder="e.g. Supplier invoice"
                  onChange={e => setDocTypeDraft(e.target.value)}
                />
              </label>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={extractionEnabled}
                onChange={e => setExtractionEnabled(e.target.checked)}
              />
              <span>Read fields automatically from uploaded PDF documents</span>
            </label>

            <dl className="kv-grid">
              <div className="kv-cell"><dt>Destination app</dt><dd>{selectedApp?.displayName ?? authoringTargets[draft.target].label}</dd></div>
              <div className="kv-cell"><dt>Operation</dt><dd>{session?.operationLabel || authoringTargets[draft.target].label}</dd></div>
              <div className="kv-cell"><dt>Semantic protection</dt><dd>{draft.semanticPolicy?.enabled ? 'Protected against field-meaning drift' : 'Standard'}</dd></div>
              <div className="kv-cell"><dt>Approval rule</dt><dd>Individual human approval required before any submission</dd></div>
            </dl>

            {/* Transferred fields summary + direct business-level editing */}
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Business field name</th>
                    <th>Source</th>
                    <th>Required</th>
                    <th>Destination step</th>
                    <th>Sample / Fixed value</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.fields.map(field => {
                    const extField = draft.extraction?.fields.find(f => f.fieldKey === field.key);
                    const boundAction = draft.actions.find(a => 'control' in a && 'input' in a.value && a.value.input === field.key);
                    return (
                      <tr key={field.key}>
                        <td>
                          <input
                            aria-label={`Review label for ${field.key}`}
                            value={field.label}
                            maxLength={80}
                            onChange={e => {
                              const nextLabel = e.target.value;
                              setBundle(prev => prev && prev.entry.draft ? {
                                ...prev,
                                entry: {
                                  ...prev.entry,
                                  draft: {
                                    ...prev.entry.draft,
                                    fields: prev.entry.draft.fields.map(f => f.key === field.key ? { ...f, label: nextLabel } : f),
                                  },
                                },
                              } : prev);
                            }}
                          />
                        </td>
                        <td>
                          <select
                            aria-label={`Review source for ${field.key}`}
                            value={extField?.source ?? 'document'}
                            onChange={e => {
                              const nextSource = e.target.value as 'document' | 'manual';
                              void act(() => patchWorkflow({
                                draftPatch: {
                                  extraction: {
                                    enabled: extractionEnabled,
                                    documentType: docTypeDraft || undefined,
                                    fields: draft.fields.map(f => {
                                      const cur = draft.extraction?.fields.find(x => x.fieldKey === f.key);
                                      return {
                                        fieldKey: f.key,
                                        source: f.key === field.key ? nextSource : (cur?.source ?? 'document'),
                                      };
                                    }),
                                  },
                                },
                              }, 'Field source updated.'));
                            }}
                          >
                            <option value="document">Extract from PDF</option>
                            <option value="manual">Enter manually</option>
                          </select>
                        </td>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Required ${field.key}`}
                            checked={field.required}
                            disabled={field.key === 'assetTag'}
                            onChange={e => {
                              const nextReq = e.target.checked;
                              void act(() => patchWorkflow({
                                draftPatch: {
                                  fields: draft.fields.map(f => ({
                                    key: f.key,
                                    label: f.label,
                                    type: f.type,
                                    required: f.key === field.key ? nextReq : f.required,
                                    ...(f.options ? { options: [...f.options] } : {}),
                                    ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
                                  })),
                                },
                              }, 'Field requirement updated.'));
                            }}
                          />
                        </td>
                        <td className="muted-sm">
                          {boundAction && 'control' in boundAction ? boundAction.label || boundAction.control : 'Mapped by workflow'}
                        </td>
                        <td className="muted-sm mono">{sampleValues[field.key] || field.defaultValue || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {bundle && bundle.issues.length > 0 && (
              <ul className="callout tone-warning" aria-label="Setup checks needed">
                {bundle.issues.map(issue => <li key={issue}>{issue}</li>)}
              </ul>
            )}

            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('demonstrate')}>← Back</button>
              <div className="workflow-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={working}
                  onClick={() => void act(() => patchWorkflow({
                    draftPatch: {
                      name: draftName,
                      fields: draft.fields.map(f => ({
                        key: f.key,
                        label: f.label,
                        type: f.type,
                        required: f.required,
                        ...(f.options ? { options: [...f.options] } : {}),
                        ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
                      })),
                      extraction: {
                        enabled: extractionEnabled,
                        documentType: docTypeDraft || undefined,
                      },
                      enableSemanticProtection: true,
                    },
                  }, 'Workflow draft saved (Advanced settings preserved).'))}
                >
                  Save review changes
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={working}
                  onClick={() => void act(async () => {
                    await patchWorkflow({
                      currentStep: 'test',
                      draftPatch: {
                        name: draftName,
                        fields: draft.fields.map(f => ({
                          key: f.key,
                          label: f.label,
                          type: f.type,
                          required: f.required,
                          ...(f.options ? { options: [...f.options] } : {}),
                          ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
                        })),
                        extraction: {
                          enabled: extractionEnabled,
                          documentType: docTypeDraft || undefined,
                        },
                        enableSemanticProtection: true,
                      },
                    });
                  })}
                >
                  Save &amp; continue to Test →
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A6 — TEST THE AUTOMATION (REUSES REAL DRY RUN & PUBLISH)     */}
      {/* ================================================================= */}
      {step === 'test' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>6. Test your automation safely</h2>
            <span className="muted-sm">Dry run only · nothing will be submitted</span>
          </div>
          <div className="surface-body view-stack">
            <form className="view-stack" onSubmit={runGuidedTest}>
              <div className="field-grid">
                {draft.fields.map(field => (
                  <label className="field" key={field.key}>
                    {field.label}{!field.required && ' (optional)'}
                    {field.type === 'choice' && field.options?.length ? (
                      <select
                        required={field.required}
                        value={sampleValues[field.key] ?? field.defaultValue ?? ''}
                        onChange={e => setSampleValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                      >
                        <option value="">Choose a value</option>
                        {field.options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                      </select>
                    ) : (
                      <input
                        required={field.required}
                        type={field.type === 'date' ? 'date' : 'text'}
                        value={sampleValues[field.key] ?? field.defaultValue ?? ''}
                        onChange={e => setSampleValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                      />
                    )}
                  </label>
                ))}
              </div>
              <div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={working || busy || !entry.draft || (bundle?.issues.length ?? 0) > 0}
                >
                  Test automation
                </button>
              </div>
            </form>

            {testReport && (
              <div className="workflow-ext-card view-stack" aria-live="polite">
                <div className="exec-title-row">
                  <strong>{testReport.headline}</strong>
                  <span className={`badge tone-${testReport.status === 'passed' ? 'success' : testReport.status === 'running' ? 'info' : 'warning'}`}>
                    {testReport.status === 'passed' ? 'Preparation verified' : testReport.status === 'running' ? 'Running…' : 'Stopped safely'}
                  </span>
                </div>
                <p className="callout tone-info">{testReport.submissionBoundaryNotice}</p>
                <dl className="kv-grid">
                  <div className="kv-cell"><dt>Document interpretation</dt><dd>{testReport.documentInterpretation}</dd></div>
                  <div className="kv-cell"><dt>Field preparation</dt><dd>{testReport.fieldPreparation}</dd></div>
                  <div className="kv-cell"><dt>Independent verification</dt><dd>{testReport.independentVerification}</dd></div>
                </dl>
                {testReport.safeStopSummary && <p className="callout tone-warning">{testReport.safeStopSummary}</p>}
                {testReport.preparedValues.length > 0 && (
                  <div className="doc-ext-badges">
                    {testReport.preparedValues.map(v => (
                      <span className="badge tone-neutral" key={v.key}>{v.label}: {v.value}</span>
                    ))}
                  </div>
                )}
                <details>
                  <summary>Technical dry-run details</summary>
                  <p className="muted-sm mono">
                    Run ID: {testReport.runId} · Status: {testDetail?.run.status ?? '—'} · Events: {testDetail?.events.length ?? 0}
                  </p>
                  <button type="button" className="text-btn" onClick={() => onOpenRun(testReport.runId)}>
                    Open full execution log →
                  </button>
                </details>
              </div>
            )}

            {/* BYOA independent seed qualification if required before publishing */}
            {testReport?.status === 'passed' && testReport.requiresByoaSeedCheck && (
              <form
                className="workflow-ext-card view-stack"
                onSubmit={e => {
                  e.preventDefault();
                  void act(async () => {
                    const res = await request<{ qualification: { seedRecordId: string; dryRunId: string } }>(
                      `/api/workflows/${entry.id}/qualify-byoa`,
                      { revision: entry.revision, testRunId, seedValues },
                    );
                    setQualificationId(res.qualification.seedRecordId);
                    setNotice(`Independent seed verified (${res.qualification.seedRecordId}).`);
                  });
                }}
              >
                <strong>Independent seed verification required before publishing</strong>
                <div className="field-grid">
                  {(draft.byoaConfig?.controls ?? []).map(ctrl => (
                    <label className="field" key={ctrl.key}>
                      Existing seed {ctrl.label}
                      <input
                        required
                        value={seedValues[ctrl.key] ?? ''}
                        onChange={e => setSeedValues(prev => ({ ...prev, [ctrl.key]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
                <div>
                  <button type="submit" className="btn btn-secondary" disabled={working}>Verify existing seed</button>
                </div>
                {qualificationId && <p className="muted-sm">Seed {qualificationId} verified.</p>}
              </form>
            )}

            {testReport?.status === 'passed' && entry.draft && (
              <div className="view-stack">
                <label className="checkbox-row">
                  <input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} />
                  <span>I reviewed the verified dry-run values and confirm that every future submission still requires individual approval.</span>
                </label>
                <div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={working || !reviewed || (testReport.requiresByoaSeedCheck && !qualificationId)}
                    onClick={handlePublish}
                  >
                    Publish version {entry.draftVersion} &amp; continue →
                  </button>
                </div>
              </div>
            )}

            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('review')}>← Back</button>
              {entry.published && (
                <button type="button" className="btn btn-secondary" onClick={() => goToStep('activate')}>
                  Go to Activate →
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP A7 — ACTIVATE THE AUTOMATION                                 */}
      {/* ================================================================= */}
      {step === 'activate' && entry && draft && (
        <section className="surface">
          <div className="surface-header">
            <h2>7. Activate your automation</h2>
            <span className="muted-sm">Only supported triggers are offered</span>
          </div>
          <div className="surface-body view-stack">
            <div className="callout tone-warning" role="note">
              <Icon name="alert" size={15} className="callout-icon" />
              <div className="callout-body">
                <strong>Individual approval always remains active:</strong> Enabling a schedule, batch, or email trigger only prepares drafts for review. It never pre-authorizes consequential submissions.
              </div>
            </div>

            <div className="guided-activation-grid">
              {(bundle?.activationOptions ?? []).map(opt => (
                <div className={`workflow-ext-card view-stack ${opt.supported ? '' : 'is-disabled-card'}`} key={opt.mode}>
                  <div className="workflow-ext-head">
                    <strong>{opt.label}</strong>
                    <span className={`badge tone-${opt.supported ? 'success' : 'neutral'}`}>
                      {opt.supported ? 'Available' : 'Unavailable'}
                    </span>
                  </div>
                  <p className="muted-sm">{opt.description}</p>
                  {opt.reason && <p className="muted-sm">{opt.reason}</p>}

                  {opt.mode === 'manual' && opt.supported && entry.published && (
                    <div>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => onExecuteWorkflow(entry)}>
                        Run workflow now →
                      </button>
                    </div>
                  )}

                  {opt.mode === 'schedule' && opt.supported && entry.published && (folders.length > 0 || mailConnections.length > 0) && (
                    <form
                      className="view-stack"
                      onSubmit={e => {
                        e.preventDefault();
                        void act(async () => {
                          await request('/api/schedules', {
                            name: scheduleName || `${entry.published!.name} schedule`,
                            workflowId: entry.id,
                            workflowVersion: entry.latest,
                            sourceType: scheduleSourceType,
                            sourceId: scheduleSourceId,
                            frequency: scheduleFreq,
                            minute: 0,
                            hour: 9,
                            dayOfWeek: 1,
                            timezone: 'Asia/Kuala_Lumpur',
                            prepPolicy: 'manual-review',
                            enabled: true,
                          });
                          setScheduleName('');
                          setNotice('Recurring schedule activated (draft preparation only; individual approval preserved).');
                        });
                      }}
                    >
                      <input
                        placeholder="Schedule name"
                        value={scheduleName}
                        onChange={e => setScheduleName(e.target.value)}
                      />
                      <select value={scheduleFreq} onChange={e => setScheduleFreq(e.target.value as ScheduleFrequency)}>
                        <option value="hourly">Every hour</option>
                        <option value="daily">Every day (09:00)</option>
                        <option value="weekly">Every week (Monday 09:00)</option>
                      </select>
                      <select value={scheduleSourceId} onChange={e => setScheduleSourceId(e.target.value)}>
                        {folders.map(f => <option key={f.id} value={f.id}>Folder: {f.name}</option>)}
                        {mailConnections.map(c => <option key={c.id} value={c.id}>Mailbox: {c.name}</option>)}
                      </select>
                      <button type="submit" className="btn btn-secondary btn-sm" disabled={working || !scheduleSourceId}>
                        Enable schedule
                      </button>
                    </form>
                  )}

                  {opt.mode === 'email' && opt.supported && entry.published && mailConnections.length > 0 && (
                    <form
                      className="view-stack"
                      onSubmit={e => {
                        e.preventDefault();
                        void act(async () => {
                          await request('/api/mail/triggers', {
                            name: emailRuleName || `${entry.published!.name} email trigger`,
                            connectionId: emailConnId,
                            subjectFilter: emailSubjectFilter,
                            workflowId: entry.id,
                            workflowVersion: entry.latest,
                            prepPolicy: 'manual-review',
                            enabled: true,
                          });
                          setEmailRuleName('');
                          setEmailSubjectFilter('');
                          setNotice('Email PDF trigger activated (draft preparation only; individual approval preserved).');
                        });
                      }}
                    >
                      <input
                        placeholder="Rule name"
                        value={emailRuleName}
                        onChange={e => setEmailRuleName(e.target.value)}
                      />
                      <input
                        placeholder="Subject filter (optional, e.g. Invoice)"
                        value={emailSubjectFilter}
                        onChange={e => setEmailSubjectFilter(e.target.value)}
                      />
                      <select value={emailConnId} onChange={e => setEmailConnId(e.target.value)}>
                        {mailConnections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                      <button type="submit" className="btn btn-secondary btn-sm" disabled={working || !emailConnId}>
                        Enable email trigger
                      </button>
                    </form>
                  )}
                </div>
              ))}
            </div>

            <div className="guided-footer-actions">
              <button type="button" className="btn btn-secondary" onClick={() => goToStep('test')}>← Back to Test</button>
              <button type="button" className="btn btn-secondary" onClick={onBack}>Done · Return to Workflows</button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

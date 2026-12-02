import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  guidedQuestionTemplates,
  type BusinessDamageRecordItem,
  type GuidedBusinessReport,
  type GuidedInvestigationMode,
  type GuidedScopeAnalysis,
} from '../guided-investigation-model.ts';
import type { Dependency } from '../investigation-evidence.ts';
import type { Investigations } from '../investigation.ts';
import { api, formatCompactDateTime, jsonRequest, type Summary } from './model.ts';

type Investigation = ReturnType<Investigations['get']>;
type GuidedCaseResponse = {
  investigation: Investigation;
  businessReport: GuidedBusinessReport;
};
type Comparison = NonNullable<Investigation['anchorEvidence']>['comparison'];

function TechnicalValuesTable({ value }: { value: Comparison }) {
  const keys = new Set(
    [value.intended, value.reviewed, value.approved, value.original?.values, value.current?.values].flatMap(record =>
      Object.keys(record ?? {}),
    ),
  );
  if (!keys.size) return <p className="muted">No comparable field values are recorded for this execution.</p>;
  return (
    <div className="investigation-table">
      <table>
        <thead>
          <tr>
            <th>Field</th>
            <th>Intended</th>
            <th>Reviewed input</th>
            <th>Approved</th>
            <th>Original readback</th>
            <th>Current readback</th>
          </tr>
        </thead>
        <tbody>
          {[...keys].map(key => (
            <tr key={key}>
              <th scope="row">{key}</th>
              <td>{value.intended?.[key] ?? '—'}</td>
              <td>{value.reviewed?.[key] ?? '—'}</td>
              <td>{value.approved?.[key] ?? '—'}</td>
              <td>{value.original?.values?.[key] ?? '—'}</td>
              <td>{value.current?.values?.[key] ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DamageCategoryBlock({
  title,
  tone,
  emptyText,
  items,
  openRun,
}: {
  title: string;
  tone: 'danger' | 'warning' | 'info' | 'success';
  emptyText: string;
  items: BusinessDamageRecordItem[];
  openRun: (id: string) => void;
}) {
  return (
    <div className={`guided-damage-card tone-${tone}`}>
      <div className="guided-damage-head">
        <h3>{title}</h3>
        <span className={`badge tone-${tone}`}>{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="muted">{emptyText}</p>
      ) : (
        <ul className="guided-damage-list">
          {items.map(item => (
            <li key={`${title}-${item.key}`}>
              <strong>{item.headline}</strong>
              <p>{item.detail}</p>
              {item.causationWarning && <p className="muted">{item.causationWarning}</p>}
              <div className="investigation-actions">
                {item.runIds.slice(0, 4).map(runId => (
                  <button
                    key={runId}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => openRun(runId)}
                  >
                    Open execution {runId.slice(0, 8)}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function GuidedInvestigationView({
  history,
  initialRun,
  openRun,
  onCaseChanged,
  externalCaseRequest,
  onClearExternalCase,
  renderRecovery,
}: {
  history: Summary[];
  initialRun: string;
  openRun: (id: string) => void;
  onCaseChanged?: () => void;
  externalCaseRequest?: { id: string; seq: number };
  onClearExternalCase?: () => void;
  renderRecovery?: (investigation: Investigation, refreshCase: () => Promise<void>) => ReactNode;
}) {
  const [execution, setExecution] = useState(initialRun);
  const [question, setQuestion] = useState('Why did this invoice fail?');
  const [analysis, setAnalysis] = useState<GuidedScopeAnalysis>();
  const [selectedScopeId, setSelectedScopeId] = useState<string>('single-execution');
  const [mode, setMode] = useState<GuidedInvestigationMode>('B1');
  const [allowRead, setAllowRead] = useState(false);
  const [activeCase, setActiveCase] = useState<GuidedCaseResponse>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [showRecovery, setShowRecovery] = useState(false);

  useEffect(() => {
    if (initialRun) setExecution(initialRun);
  }, [initialRun]);

  useEffect(() => {
    if (!externalCaseRequest?.id) return;
    let current = true;
    setBusy(true);
    setMessage('');
    void api<GuidedCaseResponse>(`/api/guided-investigations/${externalCaseRequest.id}`)
      .then(result => {
        if (!current) return;
        setActiveCase(result);
        setShowRecovery(false);
      })
      .catch((error: Error) => {
        if (current) setMessage(error.message);
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [externalCaseRequest?.id, externalCaseRequest?.seq]);

  const activeCaseId = activeCase?.investigation.state === 'running' ? activeCase.investigation.id : undefined;
  useEffect(() => {
    if (!activeCaseId) return;
    let current = true;
    const handle = window.setInterval(() => {
      void api<GuidedCaseResponse>(`/api/guided-investigations/${activeCaseId}`)
        .then(result => {
          if (!current) return;
          setActiveCase(result);
          if (result.investigation.state !== 'running') onCaseChanged?.();
        })
        .catch(() => {
          if (current) setMessage('Investigation status is temporarily unavailable.');
        });
    }, 600);
    return () => {
      current = false;
      window.clearInterval(handle);
    };
  }, [activeCaseId, onCaseChanged]);

  async function analyzeQuestion(targetRunId = execution, targetQuestion = question) {
    if (!targetRunId) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await api<GuidedScopeAnalysis>(
        '/api/guided-investigations/analyze',
        jsonRequest('POST', { runId: targetRunId, question: targetQuestion }),
      );
      setAnalysis(result);
      const recommended = result.clarificationOptions.find(opt => opt.recommended);
      setSelectedScopeId(recommended?.id ?? result.clarificationOptions[0]?.id ?? 'single-execution');
      setAllowRead(false);
      if (!result.interpretationOption.available) setMode('B1');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not inspect the selected execution scope.');
    } finally {
      setBusy(false);
    }
  }

  async function startInvestigation() {
    if (!analysis) return;
    const chosenOption = analysis.clarificationOptions.find(opt => opt.id === selectedScopeId);
    const chosenDep: Dependency | undefined = chosenOption?.dependency;
    setBusy(true);
    setMessage('');
    try {
      const result = await api<GuidedCaseResponse>(
        '/api/guided-investigations',
        jsonRequest('POST', {
          runId: analysis.runId,
          question,
          mode,
          ...(chosenDep ? { dependency: chosenDep } : {}),
          allowRead: analysis.readOption.available ? allowRead : false,
        }),
      );
      setActiveCase(result);
      setShowRecovery(false);
      onCaseChanged?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not start the investigation.');
    } finally {
      setBusy(false);
    }
  }

  async function refreshCurrentCase() {
    if (!activeCase) return;
    const result = await api<GuidedCaseResponse>(`/api/guided-investigations/${activeCase.investigation.id}`);
    setActiveCase(result);
    onCaseChanged?.();
  }

  async function cancelInvestigation() {
    if (!activeCase) return;
    setBusy(true);
    setMessage('');
    try {
      await api(`/api/investigations/${activeCase.investigation.id}/cancel`, jsonRequest('POST', {}));
      await refreshCurrentCase();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not cancel the investigation.');
    } finally {
      setBusy(false);
    }
  }

  const report = activeCase?.businessReport;
  const rawCase = activeCase?.investigation;

  return (
    <div className="view-stack guided-investigation" aria-busy={busy}>
      {message && (
        <div className="callout tone-danger" role="alert">
          {message}
        </div>
      )}

      {!activeCase && (
        <section className="panel investigation-panel" aria-label="Ask about an execution">
          <div className="investigation-heading">
            <h2>Ask about an execution</h2>
            <span className="badge tone-info">Guided · B1 / B2 only</span>
          </div>
          <p className="muted">
            Choose an execution and ask your question in everyday language. FormPilot stays strictly within that
            execution’s authorized tenant, application, and record type.
          </p>

          {history.length === 0 && !execution && (
            <div className="callout tone-info" role="status">
              No executions have been recorded yet. Run a workflow first, then return here to investigate any execution.
            </div>
          )}

          <label>
            Execution to inspect
            <select
              value={execution}
              onChange={event => {
                setExecution(event.target.value);
                setAnalysis(undefined);
                setMessage('');
              }}
            >
              <option value="">Select an execution</option>
              {execution && !history.some(item => item.id === execution) && (
                <option value={execution}>{execution}</option>
              )}
              {history.map(item => (
                <option key={item.id} value={item.id}>
                  {item.filename} · {item.status} · {formatCompactDateTime(item.createdAt)}
                </option>
              ))}
            </select>
          </label>

          <div className="guided-question-chips" role="group" aria-label="Common questions">
            {guidedQuestionTemplates.map(tpl => (
              <button
                key={tpl.id}
                type="button"
                aria-pressed={question === tpl.question}
                className={`btn btn-ghost btn-sm ${question === tpl.question ? 'is-selected' : ''}`}
                onClick={() => {
                  setQuestion(tpl.question);
                  if (execution) void analyzeQuestion(execution, tpl.question);
                }}
              >
                {tpl.label}
              </button>
            ))}
          </div>

          <label>
            Your question
            <textarea
              rows={2}
              maxLength={800}
              value={question}
              onChange={event => setQuestion(event.target.value)}
              placeholder="For example: Why did this invoice fail? Did any other invoices have the same problem?"
            />
          </label>

          <div className="investigation-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!execution || busy}
              onClick={() => void analyzeQuestion()}
            >
              {busy ? 'Checking scope…' : 'Check scope & options'}
            </button>
          </div>

          {analysis && (
            <div className="guided-scope-review">
              <h3>Authorized investigation scope</h3>
              <dl className="investigation-scope">
                <div>
                  <dt>Application</dt>
                  <dd>{analysis.authorizedScope.targetDisplayName}</dd>
                </div>
                <div>
                  <dt>Tenant / Workspace</dt>
                  <dd>{analysis.authorizedScope.tenant}</dd>
                </div>
                <div>
                  <dt>Record type</dt>
                  <dd>{analysis.authorizedScope.recordType}</dd>
                </div>
                <div>
                  <dt>Suggested scope</dt>
                  <dd>{analysis.suggestedScopeLabel}</dd>
                </div>
              </dl>

              {analysis.untrustedInputNotice && (
                <div className="callout tone-warning" role="status">
                  {analysis.untrustedInputNotice}
                </div>
              )}

              {analysis.crossScopeRefusal && (
                <div className="callout tone-danger" role="alert">
                  <strong>Scope boundary enforced:</strong> {analysis.crossScopeRefusal.reason} Stayed within{' '}
                  {analysis.crossScopeRefusal.enforcedBoundary}.
                </div>
              )}

              {analysis.needsClarification && analysis.clarificationPrompt && (
                <div className="callout tone-info" role="status">
                  <strong>Quick clarification needed:</strong> {analysis.clarificationPrompt}
                </div>
              )}

              <fieldset className="guided-scope-choices">
                <legend>Choose what to inspect within this tenant</legend>
                {analysis.clarificationOptions.map(option => (
                  <label key={option.id} className="guided-radio-row">
                    <input
                      type="radio"
                      name="guided-scope-choice"
                      value={option.id}
                      checked={selectedScopeId === option.id}
                      onChange={() => setSelectedScopeId(option.id)}
                    />
                    <span>
                      <strong>{option.label}</strong>
                      {option.recommended && <span className="badge tone-info">Suggested</span>}
                      <br />
                      <span className="muted">{option.plainDescription}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <fieldset className="guided-scope-choices">
                <legend>Analysis mode</legend>
                <label className="guided-radio-row">
                  <input
                    type="radio"
                    name="guided-mode"
                    value="B1"
                    checked={mode === 'B1'}
                    onChange={() => setMode('B1')}
                  />
                  <span>
                    <strong>B1 · Deterministic evidence checks (offline)</strong>
                    <br />
                    <span className="muted">Inspects recorded execution evidence and comparisons with zero AI calls.</span>
                  </span>
                </label>
                <label className="guided-radio-row">
                  <input
                    type="radio"
                    name="guided-mode"
                    value="B2"
                    disabled={!analysis.interpretationOption.available}
                    checked={mode === 'B2'}
                    onChange={() => setMode('B2')}
                  />
                  <span>
                    <strong>{analysis.interpretationOption.label}</strong>
                    <br />
                    <span className="muted">
                      {analysis.interpretationOption.available
                        ? 'Runs B1 evidence checks first, then adds a clearly labeled B2 plain-language summary.'
                        : analysis.interpretationOption.blockedReason}
                    </span>
                  </span>
                </label>
              </fieldset>

              {analysis.readOption.available ? (
                <label className="investigation-check">
                  <input
                    type="checkbox"
                    checked={allowRead}
                    onChange={event => setAllowRead(event.target.checked)}
                  />
                  {analysis.readOption.label}
                </label>
              ) : (
                <p className="muted">{analysis.readOption.label}</p>
              )}

              <div className="investigation-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void startInvestigation()}
                >
                  {busy ? 'Running investigation…' : 'Run guided investigation'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {activeCase && report && rawCase && (
        <>
          <section className="panel investigation-panel" aria-label="What happened">
            <div className="investigation-heading">
              <h2>What happened</h2>
              <div className="investigation-actions">
                <span className="badge tone-info" role="status">
                  {report.state}
                </span>
                <span
                  className={`badge ${
                    report.interpretationBadge.kind === 'deterministic-only' ? 'tone-success' : 'tone-warning'
                  }`}
                >
                  {report.interpretationBadge.label}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setActiveCase(undefined);
                    setShowRecovery(false);
                    setMessage('');
                    onClearExternalCase?.();
                  }}
                >
                  Ask another question
                </button>
              </div>
            </div>

            <p className="guided-headline">
              <strong>{report.whatHappened.headline}</strong>
            </p>
            {report.whatHappened.narrative && <p>{report.whatHappened.narrative}</p>}
            <p className="muted">{report.interpretationBadge.disclaimer}</p>
            {report.whatHappened.interpretationNote && (
              <div className="callout tone-info" role="status">
                {report.whatHappened.interpretationNote}
              </div>
            )}

            {report.whatHappened.competingHypotheses.length > 0 && (
              <div className="guided-hypotheses">
                <h3>Unverified hypotheses from interpretation</h3>
                <ul className="investigation-events">
                  {report.whatHappened.competingHypotheses.map((item, idx) => (
                    <li key={`${item.cause}-${idx}`}>
                      <strong>{item.label}</strong> (supporting evidence: {item.supportingCount}, conflicting:{' '}
                      {item.conflictingCount})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {report.state === 'running' && (
              <div className="investigation-actions">
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void cancelInvestigation()}>
                  Cancel investigation
                </button>
              </div>
            )}
          </section>

          {report.state !== 'running' && (
            <>
              <div className="guided-two-col">
                <section className="panel investigation-panel" aria-label="What is known">
                  <h2>What is known</h2>
                  {report.whatIsKnown.length === 0 ? (
                    <p className="muted">No established fault facts were confirmed from recorded evidence.</p>
                  ) : (
                    <ul className="investigation-list">
                      {report.whatIsKnown.map(item => (
                        <li key={item.id}>
                          <span className={`badge ${item.certainty === 'verified' ? 'tone-success' : 'tone-info'}`}>
                            {item.certainty === 'verified' ? 'Verified' : 'Observed'}
                          </span>
                          <div>
                            <p>{item.summary}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="panel investigation-panel" aria-label="What remains uncertain">
                  <h2>What remains uncertain</h2>
                  {report.whatRemainsUncertain.length === 0 ? (
                    <p className="muted">No open evidence gaps were recorded for this scoped check.</p>
                  ) : (
                    <ul className="investigation-list">
                      {report.whatRemainsUncertain.map(item => (
                        <li key={item.id}>
                          <span className="badge tone-warning">
                            {item.certainty === 'hypothesis' ? 'Unverified lead' : 'Uncertain'}
                          </span>
                          <div>
                            <p>{item.summary}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>

              <section className="panel investigation-panel" aria-label="Affected business records">
                <div className="investigation-heading">
                  <h2>Affected business records</h2>
                  {report.affectedRecords.inspected && (
                    <span className="muted">
                      {report.affectedRecords.scannedExecutions} execution(s) checked ·{' '}
                      {report.affectedRecords.totals.identifiedRecords} identified record(s) ·{' '}
                      {report.affectedRecords.totals.confirmedMatches} matching
                    </span>
                  )}
                </div>

                {!report.affectedRecords.inspected ? (
                  <p className="muted">
                    This investigation focused on the selected execution only. To check whether other records in tenant “
                    {report.scopeSummary.tenant}” share the same setting, ask “Did any other invoices have the same
                    problem?” and choose a shared dependency scope.
                  </p>
                ) : (
                  <>
                    <p className="muted">{report.affectedRecords.causationBoundaryNote}</p>
                    <div className="guided-damage-grid">
                      <DamageCategoryBlock
                        title="Confirmed discrepancies"
                        tone="danger"
                        emptyText="No confirmed record discrepancies found."
                        items={report.affectedRecords.confirmedDiscrepancies}
                        openRun={openRun}
                      />
                      <DamageCategoryBlock
                        title="Potential exposure"
                        tone="warning"
                        emptyText="No additional unconfirmed candidate records found."
                        items={report.affectedRecords.potentialExposure}
                        openRun={openRun}
                      />
                      <DamageCategoryBlock
                        title="Unavailable records & missing evidence"
                        tone="info"
                        emptyText="All inspected records had complete read-back evidence."
                        items={report.affectedRecords.unavailableRecords}
                        openRun={openRun}
                      />
                      <DamageCategoryBlock
                        title="Subsequent changes"
                        tone="success"
                        emptyText="No later target edits were detected since execution."
                        items={report.affectedRecords.subsequentChanges}
                        openRun={openRun}
                      />
                    </div>
                  </>
                )}
              </section>

              <section className="panel investigation-panel" aria-label="Recommended next steps">
                <h2>Recommended next steps</h2>
                <ul className="investigation-events">
                  {report.recommendedNextSteps.map(step => (
                    <li key={step.id} className="guided-next-step">
                      <div>
                        <strong>{step.title}</strong>
                        <p className="muted">{step.detail}</p>
                      </div>
                      <div className="investigation-actions">
                        {step.actionKind === 'open-execution' && step.runId && (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => openRun(step.runId!)}>
                            Open execution
                          </button>
                        )}
                        {step.actionKind === 'guided-recovery' && renderRecovery && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => setShowRecovery(prev => !prev)}
                          >
                            {showRecovery ? 'Hide Guided Recovery' : 'Open Guided Recovery'}
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              {renderRecovery && rawCase.state === 'complete' && (showRecovery || Boolean(rawCase.plan) || Boolean(rawCase.replay)) && (
                <div aria-label="Guided recovery section">{renderRecovery(rawCase, refreshCurrentCase)}</div>
              )}

              <section className="panel investigation-panel" aria-label="Technical evidence">
                <details>
                  <summary>Technical evidence, dependency links &amp; model activity (Advanced)</summary>
                  <dl className="investigation-scope">
                    <div>
                      <dt>Scope</dt>
                      <dd>
                        {report.scopeSummary.targetDisplayName} · {report.scopeSummary.tenant} ·{' '}
                        {report.scopeSummary.recordType}
                      </dd>
                    </div>
                    <div>
                      <dt>Evidence quality</dt>
                      <dd>{report.technicalDetails.evidenceQuality ?? 'unavailable'}</dd>
                    </div>
                    <div>
                      <dt>Model activity</dt>
                      <dd>
                        {report.technicalDetails.modelSource} · {report.technicalDetails.modelAttempts} attempt(s) · US$
                        {report.technicalDetails.estimatedCostUsd}
                      </dd>
                    </div>
                    <div>
                      <dt>Counters</dt>
                      <dd>
                        {report.technicalDetails.toolCalls} tool(s) · {report.technicalDetails.localRecordsScanned}{' '}
                        local record(s) · {report.technicalDetails.readersUsed} target read(s)
                      </dd>
                    </div>
                  </dl>
                  {report.technicalDetails.evidenceRefs.length > 0 && (
                    <p>
                      <strong>Evidence IDs:</strong> <code>{report.technicalDetails.evidenceRefs.join(' · ')}</code>
                    </p>
                  )}
                  {rawCase.anchorEvidence && (
                    <>
                      <TechnicalValuesTable value={rawCase.anchorEvidence.comparison} />
                      {Boolean(rawCase.anchorEvidence.trace?.length) && (
                        <details>
                          <summary>Phase and dependency links ({rawCase.anchorEvidence.trace?.length})</summary>
                          {rawCase.anchorEvidence.trace?.map(item => (
                            <details key={item.ref}>
                              <summary>
                                {item.ref} · {item.kind}
                                {item.phase !== null ? ` · Phase ${item.phase}` : ''}
                              </summary>
                              <pre>{JSON.stringify(item.links, null, 2)}</pre>
                            </details>
                          ))}
                        </details>
                      )}
                    </>
                  )}
                  {rawCase.activity.length > 0 && (
                    <details>
                      <summary>Recorded tool activity ({rawCase.activity.length})</summary>
                      <ul className="investigation-events">
                        {rawCase.activity.map((activity, idx) => (
                          <li key={idx}>
                            {activity.tool} · {activity.outcome} · {formatCompactDateTime(activity.at)}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </details>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import type { Dependency, ScopedExecution } from '../investigation-evidence.ts';
import type { investigationLimits, Investigations } from '../investigation.ts';
import { GuidedInvestigationView } from './GuidedInvestigationView.tsx';
import { GuidedRecoveryPanel } from './GuidedRecoveryPanel.tsx';
import { api, formatCompactDateTime, jsonRequest, type Summary } from './model.ts';

type Investigation = ReturnType<Investigations['get']>;
type Index = { cases: ReturnType<Investigations['list']>; limits: Record<keyof typeof investigationLimits, number>;
  modelSource: 'injected' | 'gemini' | null; replayAvailable: boolean; b3Allowed?: boolean };
type Scope = { scope: ScopedExecution; dependencies: Dependency[]; evidence: string; readAvailable: boolean };
type Comparison = NonNullable<Investigation['anchorEvidence']>['comparison'];
const root = '/api/investigations';
const labels = { B1: 'Deterministic', B2: 'Gemini interpretation', B3: 'Tool-using Gemini' };
const dependencyLabel = (item: Dependency) => item.kind === 'mapping' ? `Mapping · ${item.field} v${item.version}` :
  `${item.kind === 'workflow' ? 'Workflow' : item.kind === 'semantic' ? 'Semantic policy' : 'Extraction'} · ${item.hash.slice(0, 12)}`;

function ValuesTable({ value }: { value: Comparison }) {
  const keys = new Set([value.intended, value.reviewed, value.approved, value.original?.values, value.current?.values]
    .flatMap(record => Object.keys(record ?? {})));
  if (!keys.size) return <p className="muted">No comparable values are available.</p>;
  return <div className="investigation-table"><table>
    <thead><tr><th>Field</th><th>Intended</th><th>Reviewed input</th><th>Approved</th><th>Original readback</th><th>Current readback</th></tr></thead>
    <tbody>{[...keys].map(key => <tr key={key}>
      <th scope="row">{key}</th><td>{value.intended?.[key] ?? '—'}</td><td>{value.reviewed?.[key] ?? '—'}</td><td>{value.approved?.[key] ?? '—'}</td>
      <td>{value.original?.values?.[key] ?? '—'}</td><td>{value.current?.values?.[key] ?? '—'}</td>
    </tr>)}</tbody>
  </table></div>;
}

export function InvestigationsView({ history, initialRun, openRun }: {
  history: Summary[]; initialRun: string; openRun: (id: string) => void;
}) {
  const [index, setIndex] = useState<Index>();
  const [viewMode, setViewMode] = useState<'guided' | 'advanced'>('guided');
  const [guidedCaseRequest, setGuidedCaseRequest] = useState<{ id: string; seq: number }>();
  const [execution, setExecution] = useState(initialRun);
  const [scope, setScope] = useState<Scope>();
  const [mode, setMode] = useState<Investigation['input']['mode']>('B1');
  const [request, setRequest] = useState('');
  const [dependency, setDependency] = useState('');
  const [allowRead, setAllowRead] = useState(false);
  const [report, setReport] = useState<Investigation>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [field, setField] = useState('');
  const [action, setAction] = useState('');
  const [proposal, setProposal] = useState('');
  const [scenarios, setScenarios] = useState('');
  const [oracle, setOracle] = useState('');
  const [page, setPage] = useState(0);

  const refreshIndex = () => api<Index>(root).then(setIndex);
  useEffect(() => { void refreshIndex().catch(() => setMessage('Investigation history could not be loaded.')); }, []);
  useEffect(() => {
    let current = true;
    setScope(undefined);
    setDependency('');
    setAllowRead(false);
    if (execution) {
      void api<Scope>(`/api/runs/${execution}/investigation-scope`).then(result => {
        if (current) setScope(result);
      }).catch((error: Error) => { if (current) setMessage(error.message); });
    }
    return () => { current = false; };
  }, [execution]);
  const activeReportId = report?.state === 'running' ? report.id : undefined;
  useEffect(() => {
    if (!activeReportId) return;
    let current = true;
    const handle = window.setInterval(() => {
      void api<Investigation>(`${root}/${activeReportId}`).then(result => {
        if (!current) return;
        setReport(result);
        if (result.state !== 'running') void refreshIndex().catch(() => {});
      }).catch(() => { if (current) setMessage('Investigation status is temporarily unavailable.'); });
    }, 700);
    return () => { current = false; window.clearInterval(handle); };
  }, [activeReportId]);

  async function act(fn: () => Promise<Investigation>) {
    setBusy(true);
    setMessage('');
    try { setReport(await fn()); await refreshIndex(); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The action could not be completed.'); }
    finally { setBusy(false); }
  }
  const post = (operation: string, body?: object) =>
    act(() => api<Investigation>(`${root}/${report?.id}/${operation}`, jsonRequest('POST', body ?? {})));
  const pageSize = 12;
  const reportRunning = report?.state === 'running';
  const adviserLabel = index?.modelSource === 'gemini' ? ' (live)' : index?.modelSource === 'injected' ? ' (injected)' : ' (paused)';

  return <div className="view-stack investigation-view">
    <div className="page-head">
      <h1 className="page-title">Investigations</h1>
      <div className="investigation-actions">
        <div
          className="segmented-control"
          role="tablist"
          aria-label="Investigation experience"
          onKeyDown={event => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              setViewMode(prev => (prev === 'guided' ? 'advanced' : 'guided'));
            }
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'guided'}
            tabIndex={viewMode === 'guided' ? 0 : -1}
            className={`btn btn-sm ${viewMode === 'guided' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setViewMode('guided')}
          >
            Guided
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'advanced'}
            tabIndex={viewMode === 'advanced' ? 0 : -1}
            className={`btn btn-sm ${viewMode === 'advanced' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setViewMode('advanced')}
          >
            Advanced
          </button>
        </div>
        {viewMode === 'advanced' && report && <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
          setReport(undefined); setAllowRead(false); setPage(0); setMessage('');
        }}>New investigation</button>}
      </div>
    </div>
    {viewMode === 'guided' ? (
      <GuidedInvestigationView
        history={history}
        initialRun={initialRun}
        openRun={openRun}
        externalCaseRequest={guidedCaseRequest}
        onClearExternalCase={() => setGuidedCaseRequest(undefined)}
        onCaseChanged={() => { void refreshIndex().catch(() => {}); }}
        renderRecovery={(investigation, refreshCase) => (
          <GuidedRecoveryPanel caseId={investigation.id} onUpdated={refreshCase} />
        )}
      />
    ) : <>
    {message && <div className="callout tone-danger" role="alert">{message}</div>}
    {!report && <form className="panel investigation-panel" onSubmit={event => {
      event.preventDefault();
      if (!scope) return;
      const selected = dependency === '' ? undefined : scope.dependencies[Number(dependency)];
      void act(() => api<Investigation>(root, jsonRequest('POST', { runId: execution, mode, request, dependency: selected })));
    }}>
      <div className="investigation-form-grid">
        <label>Execution
          <select required value={execution} onChange={event => { setExecution(event.target.value); setMessage(''); }}>
            <option value="">Select an execution</option>
            {execution && !history.some(item => item.id === execution) && <option value={execution}>{execution}</option>}
            {history.map(item => <option key={item.id} value={item.id}>{item.filename} · {formatCompactDateTime(item.createdAt)}</option>)}
          </select>
        </label>
        <label>Investigation mode
          <select value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
            <option value="B1">B1 · Deterministic</option>
            <option value="B2" disabled={!index?.modelSource}>B2 · {labels.B2}{adviserLabel}</option>
            {index?.b3Allowed && <option value="B3" disabled={!index?.modelSource}>B3 · {labels.B3}{adviserLabel}</option>}
          </select>
        </label>
      </div>
      <label>Investigation request
        <textarea rows={2} maxLength={800} value={request} onChange={event => setRequest(event.target.value)}
          placeholder="What caused the workflow to stop?" />
      </label>
      {scope && <label>Suspected dependency
        <select value={dependency} onChange={event => setDependency(event.target.value)}>
          <option value="">Inspect this execution</option>
          {scope.dependencies.map((item, i) => <option key={i} value={i}>{dependencyLabel(item)}</option>)}
        </select>
      </label>}
      <div><button type="submit" className="btn btn-primary btn-sm" disabled={!scope || busy}>Review scope</button></div>
    </form>}
    {report && <section className="panel investigation-panel" aria-label="Investigation scope">
      <div className="investigation-heading">
        <h2>{report.state === 'review' ? 'Review scope' : 'Investigation report'}</h2>
        <span className="badge tone-info" role="status">{report.state}</span>
      </div>
      {report.input.request && <p className="investigation-wrap">{report.input.request}</p>}
      <dl className="investigation-scope">
        <div><dt>Mode</dt><dd>{report.input.mode} · {labels[report.input.mode]}{report.source === 'injected' ? ' (injected)' : report.source === 'gemini' ? ' (live)' : ''}</dd></div>
        <div><dt>Target</dt><dd>{report.anchorEvidence?.workflow.targetName ??
          (report.scope.target === 'simulated-erp' ? 'Simulated ERP' : report.scope.target)} · {report.scope.tenant}
          {report.scope.recordType !== report.scope.target ? ` · ${report.scope.recordType}` : ''}</dd></div>
        <div><dt>Execution</dt><dd><button type="button" className="btn btn-ghost btn-sm" onClick={() => openRun(report.input.runId)}>{report.input.runId.slice(0, 8)}</button></dd></div>
        <div><dt>Dependency</dt><dd>{report.input.dependency ? dependencyLabel(report.input.dependency) : 'Selected execution'}</dd></div>
      </dl>
      {report.state === 'review' && <>
        {(scope?.readAvailable || report.input.dependency) && <label className="investigation-check">
          <input type="checkbox" checked={allowRead} onChange={event => setAllowRead(event.target.checked)} />
          Allow up to {index?.limits.readers ?? 20} exact read-only lookups in this tenant for the reviewed case
        </label>}
        <div className="investigation-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void post('start', { allowRead })}>Start investigation</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void post('cancel')}>Cancel</button>
        </div>
      </>}
      {reportRunning && <div><button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void post('cancel')}>Cancel investigation</button></div>}
      {report.error && <div className="callout tone-warning" role="status">{report.error}</div>}
    </section>}
    {report && report.state !== 'review' && <>
      {report.findings.length > 0 && <section className="panel investigation-panel" aria-label="Findings">
        <h2>Findings</h2>
        {report.modelAssessment?.disposition && <p>Gemini assessment · {report.modelAssessment.disposition}</p>}
        <ul className="investigation-list">{report.findings.map(finding => <li key={finding.id}>
          <span className={`badge ${finding.level === 'supported' ? 'tone-success' : 'tone-info'}`}>{finding.level}</span>
          <div><strong>{finding.text}</strong><p>{finding.recovery}</p>
            {finding.evidence.length > 0 && <details><summary>Evidence references</summary><code>{finding.evidence.join(' · ')}</code></details>}
          </div>
        </li>)}</ul>
        {report.anchorEvidence && <details><summary>Execution evidence · {report.anchorEvidence.quality}</summary>
          <ValuesTable value={report.anchorEvidence.comparison} />
          {Boolean(report.anchorEvidence.subsequent?.length) && <details><summary>Previous independent inspections</summary>
            {report.anchorEvidence.subsequent?.map(item => <details key={item.ref}>
              <summary>{formatCompactDateTime(item.at)} · {item.complete ? 'Read complete' : 'Read incomplete'}</summary>
              <ValuesTable value={{ ...report.anchorEvidence!.comparison, current: item }} />
            </details>)}
          </details>}
          {Boolean(report.anchorEvidence.trace?.length) && <details><summary>Phase and dependency links</summary>
            {report.anchorEvidence.trace?.map(item => <details key={item.ref}>
              <summary>{item.ref} · {item.kind}{item.phase !== null ? ` · Phase ${item.phase}` : ''}</summary>
              <pre>{JSON.stringify(item.links, null, 2)}</pre>
            </details>)}
          </details>}
          <ul className="investigation-events">{report.anchorEvidence.events.map(event =>
            <li key={event.ref}><code>{event.ref}</code> {event.kind}</li>)}</ul>
        </details>}
      </section>}
      {report.damage && <section className="panel investigation-panel" aria-label="Damage Inspector">
        <h2>Damage Inspector</h2>
        <p>{report.damage.totals.records} identified records · {report.damage.totals.currentMatching} current matches · {report.damage.totals.currentDiscrepancy} current discrepancies · {report.damage.totals.currentUnknown} without complete current evidence</p>
        <p className="muted">{report.damage.scanned} executions inspected · {report.damage.totals.potential} candidates with incomplete dependency evidence{report.damage.truncated ? ' · Coverage limited by budget' : ''}</p>
        {report.damage.rows.slice(page * pageSize, (page + 1) * pageSize).map(row => <details key={row.key} className="investigation-record">
          <summary>{row.recordId ? `Record ${row.recordId}` : `Execution ${row.runs[0]?.slice(0, 8)}`} · {row.dependency}</summary>
          <p>{row.comparison.states.join(' · ') || 'Current observation unavailable'}{row.conflictingHistory ? ' · Conflicting historical approvals' : ''}</p>
          {row.comparison.laterEditVerified && <p>Independent evidence records a later edit.</p>}
          <ValuesTable value={row.comparison} />
          {row.executionHistory?.map(item => <details key={item.id}>
            <summary>Execution {item.id.slice(0, 8)} · {item.dependency} · {item.quality}</summary>
            <p>{item.comparison.states.join(' · ') || 'Original comparison available'}</p>
            <ValuesTable value={item.comparison} />
          </details>)}
          <div className="investigation-actions">{row.runs.map(id => <button type="button" key={id} className="btn btn-ghost btn-sm" onClick={() => openRun(id)}>
            Execution {id.slice(0, 8)}
          </button>)}</div>
        </details>)}
        {report.damage.rows.length > pageSize && <div className="investigation-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous records</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={(page + 1) * pageSize >= report.damage.rows.length} onClick={() => setPage(page + 1)}>Next records</button>
        </div>}
      </section>}
      {report.state === 'complete' && <section className="panel investigation-panel" aria-label="Recovery">
        <h2>Recovery</h2>
        {Boolean(report.followUps?.length) && <details><summary>Decisions for human review</summary>
          <ul className="investigation-events">{report.followUps?.map(item => <li key={`${item.kind}:${item.runId}`}>
            <strong className="investigation-wrap">{item.subject}</strong> · {item.reason}{' '}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => openRun(item.runId)}>Open execution</button>
          </li>)}</ul>
        </details>}
        {report.plan && <>
          <p>{report.plan.rationale} {report.plan.expectedEffect}</p>
          <p>{report.plan.risks}</p><p>{report.plan.decisions}</p>
          <details><summary>Exact proposed change and validation</summary><pre>{JSON.stringify(report.plan.change, null, 2)}</pre><p>{report.plan.validation}</p></details>
        </>}
        {report.replay && <ul className="investigation-events">{report.replay.scenarios.map(scenario => <li key={scenario.name}>
          {scenario.name} · Original {scenario.baselinePassed ? 'passed' : 'failed'} · Proposed {scenario.correctedPassed ? 'passed' : 'failed'}
          {'before' in scenario && <details><summary>Simulation evidence</summary><pre>{JSON.stringify({ before: scenario.before,
            after: 'after' in scenario ? scenario.after : undefined }, null, 2)}</pre></details>}
        </li>)}</ul>}
        {report.replay && 'fixtureHash' in report.replay && <p className="muted">Disposable simulation · {report.replay.usesRevisedInjectedResponse ?
          'Separate injected extraction responses' : 'Same injected response for both revisions when extraction is exercised'}</p>}
        {report.plan && index?.replayAvailable && !report.counts.replay && <div>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void post('replay', { authorized: true })}>Run disposable replay</button>
        </div>}
        {!report.counts.replay && report.anchorEvidence?.workflow.target && <details>
          <summary>Validate a workflow field binding</summary>
          <form className="investigation-form-grid" onSubmit={event => {
            event.preventDefault(); void post('validate-recovery', { kind: 'workflow-binding', actionIndex: Number(action), field });
          }}>
            <label>Action index (starts at 0)<input required type="number" min={0} max={200} value={action} onChange={event => setAction(event.target.value)} /></label>
            <label>Input field key<input required value={field} maxLength={100} onChange={event => setField(event.target.value)} /></label>
            <div><button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>Validate change</button></div>
          </form>
        </details>}
        {!report.counts.replay && <details>
          <summary>Validate an extraction or semantic revision</summary>
          <form className="investigation-form-grid" onSubmit={event => {
            event.preventDefault();
            try { void post('validate-recovery', JSON.parse(proposal)); }
            catch { setMessage('Enter a valid JSON revision.'); }
          }}>
            <label>Exact proposed change (JSON)<textarea rows={4} required maxLength={14000} value={proposal} onChange={event => setProposal(event.target.value)} /></label>
            <div><button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>Validate revision</button></div>
          </form>
        </details>}
        {report.plan && !report.counts.replay && <details>
          <summary>Run custom synthetic scenarios</summary>
          <form className="investigation-form-grid" onSubmit={event => {
            event.preventDefault();
            try { void post('replay', { authorized: true, suite: { scenarios: JSON.parse(scenarios), oracle: JSON.parse(oracle) } }); }
            catch { setMessage('Enter valid JSON for both the scenarios and the expected outcomes.'); }
          }}>
            <label>Synthetic scenarios (JSON)<textarea rows={5} required maxLength={45000} value={scenarios} onChange={event => setScenarios(event.target.value)} /></label>
            <label>Expected outcomes by scenario ID (JSON)<textarea rows={5} required maxLength={12000} value={oracle} onChange={event => setOracle(event.target.value)} /></label>
            <div><button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Run custom replay</button></div>
          </form>
        </details>}
      </section>}
      <section className="panel investigation-panel" aria-label="Activity and limits">
        <h2>Activity and limits</h2>
        <p>{report.attempts.length} / {index?.limits[report.input.mode] ?? 0} model attempts · {report.counts.tools} / {index?.limits.tools ?? 24} tools · {report.counts.local} / {index?.limits.local ?? 500} local records · {report.counts.readers} / {index?.limits.readers ?? 20} target reads</p>
        <p className="muted">Estimated model usage US${(report.attempts.reduce((sum, item) => sum + (item.cost ?? item.reserved), 0) / 1_000_000_000).toFixed(6)} · {report.counts.replay} / {index?.limits.replay ?? 1} replays
          {report.durationMs !== undefined ? ` · ${(report.durationMs / 1_000).toFixed(1)} s` : ''}</p>
        {report.activity.length > 0 && <details open={reportRunning || undefined}><summary>Tool activity</summary>
          <ul className="investigation-events">{report.activity.map((activity, i) => <li key={i}>
            {activity.tool} · {activity.outcome}{report.source === 'gemini' && activity.origin ? ` · ${activity.origin === 'model' ? 'Gemini selected' : 'deterministic'}` : ''} · {formatCompactDateTime(activity.at)}
          </li>)}</ul>
        </details>}
      </section>
    </>}
    </>}
    <section className="panel investigation-panel" aria-label="Previous investigations">
      <h2>Previous investigations</h2>
      {index?.cases.length ? <ul className="investigation-list">{index.cases.map(item => <li key={item.id}>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => {
          setPage(0); setAllowRead(false);
          if (viewMode === 'guided') {
            setGuidedCaseRequest(prev => ({ id: item.id, seq: (prev?.seq ?? 0) + 1 }));
          } else {
            void act(() => api<Investigation>(`${root}/${item.id}`));
          }
        }}>
          {formatCompactDateTime(item.createdAt)} · {item.mode} · {item.state} · {item.runId.slice(0, 8)}
        </button>
      </li>)}</ul> : <p className="muted">{index ? 'No investigations yet.' : 'Loading investigations…'}</p>}
    </section>
  </div>;
}

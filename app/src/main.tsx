import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { SemanticAttestationRecord } from './contracts.ts';
import type { Editor } from './invoice.ts';
import type { Layout, MappingRecord } from './store.ts';
import type { VisualInput } from './visual/invoice.ts';
import type { VisualPreset } from './visual/target.ts';
import './fonts.css';
import './style.css';
import { ExecutionDetail } from './ui/ExecutionDetail.tsx';
import { InvestigationsView } from './ui/InvestigationsView.tsx';
import { AssetExecution, AssetFields, blankAsset } from './ui/AssetExecution.tsx';
import { assetWorkflow, invoiceWorkflow } from './workflows.ts';
import type { AssetInput } from './workflows.ts';
import { Icon } from './ui/icons.tsx';
import type { IconName } from './ui/icons.tsx';
import { MappingsView } from './ui/MappingsView.tsx';
import { PdfUploadZone } from './ui/PdfUploadZone.tsx';
import { WorkflowLibraryView } from './ui/WorkflowLibrary.tsx';
import { ApplicationsView } from './ui/ApplicationsView.tsx';
import { BatchesView } from './ui/BatchesView.tsx';
import { ApprovalsView } from './ui/ApprovalsView.tsx';
import { AutomationsView } from './ui/AutomationsView.tsx';
import { NotificationCenter } from './ui/NotificationCenter.tsx';
import { blankVisual } from './ui/VisualReview.tsx';
import {
  api,
  assetStatusMeta,
  blankEditor,
  formatCompactDateTime,
  formatMoney,
  jsonRequest,
  layoutOptions,
  needsOperatorAction,
  resolutionForSummary,
  statusMeta,
} from './ui/model.ts';
import type { Detail, MappingsResponse, NavSection, QueueSummary, RunsResponse, Summary } from './ui/model.ts';

type Theme = 'dark' | 'light';
type ExecFilter = 'all' | 'action' | 'verified' | 'ai' | 'reused';

const THEME_KEY = 'formpilot-theme';

function loadTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage access errors
  }
  return 'dark';
}

function applyTheme(theme: Theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore storage access errors
  }
}

const initialTheme = loadTheme();
const linkedRun = new URLSearchParams(window.location.search).get('run') ?? '';
const initialRun = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(linkedRun) ? linkedRun : '';
applyTheme(initialTheme);

function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [section, setSection] = useState<NavSection>(initialRun ? 'executions' : 'overview');
  const [navOpen, setNavOpen] = useState(false);
  const [execFilter, setExecFilter] = useState<ExecFilter>('all');

  const [history, setHistory] = useState<Summary[]>([]);
  const [mappings, setMappings] = useState<MappingRecord[]>([]);
  const [semanticAttestations, setSemanticAttestations] = useState<SemanticAttestationRecord[]>([]);
  const [verifiedMappingsCount, setVerifiedMappingsCount] = useState(0);
  const [erpOrigin, setErpOrigin] = useState('');
  const [adviserMode, setAdviserMode] = useState('');
  const [busy, setBusy] = useState(false);
  const [espoConfigured, setEspoConfigured] = useState(false);
  const [snipeConfigured, setSnipeConfigured] = useState(false);
  const [queueSummary, setQueueSummary] = useState<QueueSummary>();
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [selectedBatchId, setSelectedBatchId] = useState('');
  const [selectedWorkflow, setSelectedWorkflow] = useState<string>(invoiceWorkflow.id);
  const [assetValues, setAssetValues] = useState<AssetInput>(blankAsset);

  const [selectedId, setSelectedId] = useState(initialRun);
  const [investigationRunId, setInvestigationRunId] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [editor, setEditor] = useState<Editor>(blankEditor);
  const [visualInput, setVisualInput] = useState<VisualInput>(blankVisual);
  const [visualAvailable, setVisualAvailable] = useState(false);
  const [uploadTarget, setUploadTarget] = useState<'dom' | 'visual'>('dom');
  const [visualPreset, setVisualPreset] = useState<VisualPreset>('standard');
  const [file, setFile] = useState<File>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [layout, setLayout] = useState<Layout>('normal');
  const [mode, setMode] = useState<'hybrid' | 'baseline'>('hybrid');
  const [cache, setCache] = useState(true);
  const [demoMode, setDemoMode] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const savedFields = JSON.stringify(detail?.run.fields ?? blankEditor);
  const savedVisual = JSON.stringify(detail?.run.visualInput ?? blankVisual);
  const savedAsset = JSON.stringify(detail?.run.assetInput ?? blankAsset);
  const reviewKey = `${detail?.run.id}:${detail?.run.draft?.hash ?? detail?.run.assetDraft?.hash ?? detail?.run.leadDraft?.hash}`;

  useEffect(() => {
    setEditor(JSON.parse(savedFields) as Editor);
  }, [selectedId, savedFields]);

  useEffect(() => { setVisualInput(JSON.parse(savedVisual) as VisualInput); }, [selectedId, savedVisual]);
  useEffect(() => { setAssetValues(JSON.parse(savedAsset) as AssetInput); }, [selectedId, savedAsset]);

  useEffect(() => {
    setConfirm(false);
  }, [reviewKey]);

  const toggleTheme = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    applyTheme(next);
  };

  const refreshData = useCallback(async () => {
    try {
      const [runsRes, selectedRes, mappingsRes] = await Promise.all([
        api<RunsResponse>('/api/runs'),
        selectedId ? api<Detail>(`/api/runs/${selectedId}`) : Promise.resolve(undefined),
        section === 'mappings' || section === 'overview'
          ? api<MappingsResponse>('/api/mappings').catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      setHistory(runsRes.runs);
      setBusy(runsRes.busy);
      setSnipeConfigured(Boolean(runsRes.snipeConfigured));
      setEspoConfigured(Boolean(runsRes.espoConfigured));
      setErpOrigin(runsRes.erpOrigin);
      setAdviserMode(runsRes.mode);
      setVisualAvailable(!!runsRes.visualAvailable);
      if (typeof runsRes.verifiedMappings === 'number') setVerifiedMappingsCount(runsRes.verifiedMappings);
      if (runsRes.queueSummary) setQueueSummary(runsRes.queueSummary);
      if (typeof runsRes.unreadNotifications === 'number') setUnreadNotifications(runsRes.unreadNotifications);
      if (selectedRes) setDetail(selectedRes);
      if (mappingsRes) {
        setMappings(mappingsRes.mappings);
        setSemanticAttestations(mappingsRes.semanticAttestations ?? []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not refresh workspace state.');
    }
  }, [selectedId, section]);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (!active) return;
      await refreshData();
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 750);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refreshData]);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNavOpen(false);
        menuBtnRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  async function runAction(work: () => Promise<void>) {
    setError('');
    setWorking(true);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action failed.');
    } finally {
      setWorking(false);
    }
  }

  function openRun(runId: string) {
    setSelectedId(runId);
    setDetail(undefined);
    setError('');
    setSection('executions');
    setNavOpen(false);
  }

  function openNewInvoice() {
    setSelectedId('');
    setDetail(undefined);
    setError('');
    setFile(undefined);
    setAssetValues(blankAsset);
    setSelectedWorkflow(invoiceWorkflow.id);
    setSection('new');
    setNavOpen(false);
  }

  function navigate(target: NavSection) {
    setSection(target);
    setSelectedId('');
    setDetail(undefined);
    setError('');
    setNavOpen(false);
  }

  function handleUpload(event: FormEvent) {
    event.preventDefault();
    const doc = file;
    if (!doc) return;
    void runAction(async () => {
      const started = await api<{ id: string }>('/api/runs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Document-Name': doc.name.replace(/[^a-zA-Z0-9_. -]/g, '_'),
          ...(demoMode && visualAvailable && uploadTarget === 'visual' ? { 'X-FormPilot-Target': 'visual' } : {}),
        },
        body: doc,
      });
      setFile(undefined);
      setDetail(undefined);
      setSelectedId(started.id);
      setSection('executions');
    });
  }

  const current = detail?.run;
  const assetSelected = selectedWorkflow === assetWorkflow.id;
  const assetExecution = current?.workflowRef?.target === assetWorkflow.target;
  const leadExecution = current?.workflowRef?.target === 'espocrm';
  const businessDraft = current?.leadDraft ?? current?.assetDraft;
  const showAssetTarget = assetExecution || (section === 'new' && assetSelected);
  const runUrl = current ? `/api/runs/${current.id}` : '';
  function createAsset() {
    void runAction(async () => {
      const run = await api<{ id: string }>('/api/assets/runs', jsonRequest('POST', assetValues));
      openRun(run.id);
      setDetail(await api<Detail>(`/api/runs/${run.id}/start`, jsonRequest('POST', {})));
    });
  }
  const activeStatuses = new Set(['extracting', 'automating', 'recovering', 'approved', 'submitting']);
  const hasActiveRun =
    busy ||
    working ||
    history.some(r => activeStatuses.has(r.status)) ||
    (!!current && activeStatuses.has(current.status));

  const toggleDemoMode = () => {
    if (hasActiveRun) return;
    setDemoMode(prev => {
      const next = !prev;
      if (!next) {
        setLayout('normal');
        setUploadTarget('dom');
        setVisualPreset('standard');
        setMode('hybrid');
      }
      return next;
    });
  };

  const targetSelect = demoMode && visualAvailable && <div className="field target-select">
    <label htmlFor="invoice-entry-target">Automation target</label>
    <select id="invoice-entry-target" value={uploadTarget} onChange={event => setUploadTarget(event.target.value as 'dom' | 'visual')}>
      <option value="dom">Local Simulated ERP · DOM</option>
      <option value="visual">Local Accounts Payable Desktop · Visual</option>
    </select>
  </div>;

  const postRunAction = (actionName: string, body: unknown = {}) =>
    void runAction(async () => {
      setDetail(await api<Detail>(`${runUrl}/${actionName}`, jsonRequest('POST', body)));
    });
  const byoaExecution = section === 'executions' && current?.workflowRef?.target === 'byoa';

  // Factual workspace counters derived strictly from SQLite records
  const verifiedCount = history.filter(r => r.status === 'verified-record').length;
  const awaitingCount = history.filter(r => r.status === 'awaiting-approval').length;
  const actionNeededRuns = history.filter(r => needsOperatorAction(r.status));
  const aiRecoveredCount = history.filter(r => (r.recoveryValidatedCount ?? 0) > 0).length;
  const reusedRunsCount = history.filter(r => (r.reusedCount ?? 0) > 0).length;

  const filteredExecutions = history.filter(run => {
    if (execFilter === 'action') return needsOperatorAction(run.status);
    if (execFilter === 'verified') return run.status === 'verified-record';
    if (execFilter === 'ai') return (run.recoveryValidatedCount ?? 0) > 0;
    if (execFilter === 'reused') return (run.reusedCount ?? 0) > 0;
    return true;
  });

  const navItems: { id: NavSection; label: string; icon: IconName; badge?: number; attention?: boolean }[] = [
    { id: 'overview', label: 'Overview', icon: 'overview' },
    { id: 'new', label: 'New workflow', icon: 'upload' },
    { id: 'workflows', label: 'Workflows', icon: 'mappings' },
    { id: 'applications', label: 'Applications', icon: 'overview' },
    {
      id: 'batches',
      label: 'Batches',
      icon: 'batch',
      badge: queueSummary && (queueSummary.queued + queueSummary.active) > 0 ? queueSummary.queued + queueSummary.active : undefined,
    },
    { id: 'automations', label: 'Automations', icon: 'clock' },
    {
      id: 'approvals',
      label: 'Approvals',
      icon: 'inbox',
      badge: awaitingCount > 0 ? awaitingCount : undefined,
      attention: awaitingCount > 0,
    },
    {
      id: 'executions',
      label: 'Executions',
      icon: 'executions',
      badge: actionNeededRuns.length > 0 ? actionNeededRuns.length : history.length || undefined,
      attention: awaitingCount > 0,
    },
    {
      id: 'investigations',
      label: 'Investigations',
      icon: 'info',
    },
    {
      id: 'mappings',
      label: 'Mappings',
      icon: 'mappings',
      badge: verifiedMappingsCount > 0 ? verifiedMappingsCount : undefined,
    },
  ];

  const topbarLabel = selectedId && section === 'executions'
    ? current?.filename ?? 'Execution'
    : section === 'investigations' ? 'Investigations'
    : section === 'overview'
      ? 'Overview'
      : section === 'new'
        ? 'New workflow'
        : section === 'applications'
          ? 'Applications'
          : section === 'batches'
          ? 'Batches'
          : section === 'automations'
            ? 'Automations'
            : section === 'approvals'
              ? 'Approval inbox'
              : section === 'executions'
                ? 'Executions'
                : section === 'workflows' ? 'Workflows' : 'Mappings';

  const renderExecutionTable = (
    rows: Summary[],
    emptyTitle: string,
    emptyHint: string,
    emptyAction?: { label: string; onClick: () => void },
  ) => {
    if (rows.length === 0) {
      return (
        <div className="empty-inline">
          <div className="empty-copy">
            <p className="empty-title">{emptyTitle}</p>
            <p className="muted-sm">{emptyHint}</p>
          </div>
          {emptyAction && (
            <div className="empty-action">
              <button type="button" className="btn btn-secondary btn-sm" onClick={emptyAction.onClick}>
                {emptyAction.label}
              </button>
            </div>
          )}
        </div>
      );
    }
    return (
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Execution</th>
              <th>Details</th>
              <th>Amount</th>
              <th>Resolution</th>
              <th>Status</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(run => {
              const asset = run.workflowRef?.target === assetWorkflow.target;
              const st = (asset ? assetStatusMeta : statusMeta)[run.status];
              const res = resolutionForSummary(run);
              return (
                <tr key={run.id} data-run-id={run.id} className={selectedId === run.id ? 'is-selected' : undefined}>
                  <td>
                    <button type="button" className="row-link-btn" onClick={() => openRun(run.id)}>
                      <span className="row-filename">{run.filename}</span>
                      {run.workflowRef && <span className="muted-sm">{run.workflowRef.name} · v{run.workflowRef.version}</span>}
                      {run.layout && <span className="muted-sm">{layoutOptions[run.layout]}</span>}
                    </button>
                  </td>
                  <td>
                    <div className="cell-stack">
                      <span>{run.assetName || run.leadAccount || run.supplier || '—'}</span>
                      {run.invoiceNumber && <span className="mono muted-sm">{run.invoiceNumber}</span>}
                      {run.workflowRef && <span className="muted-sm">{run.workflowRef.targetName} · {run.workflowRef.inputSource}</span>}
                      {run.initiation && run.initiation.sourceType !== 'manual' && (
                        <span className="muted-sm">Source: {run.initiation.sourceType.replace(/-/g, ' ')}{run.initiation.label ? ` (${run.initiation.label})` : ''}</span>
                      )}
                    </div>
                  </td>
                  <td className="tabular">
                    {run.totalMinor !== undefined && run.currency
                      ? formatMoney({ currency: run.currency as 'MYR', totalMinor: run.totalMinor })
                      : '—'}
                  </td>
                  <td>
                    {asset ? <div className="cell-stack">
                      <span>{run.approved ? 'Approved' : 'Approval pending'}</span>
                      <span className="muted-sm">{run.recordId ? 'Stored record verified' : run.draftVerified ? 'Form verified' : 'Review pending'}</span>
                    </div> : <span className={`badge tone-${res.tone}`}>{res.label}</span>}
                  </td>
                  <td>
                    <div className="cell-stack">
                      <span className={`badge tone-${st.tone} status ${run.status}`}>{st.label}</span>
                      {!asset && run.approved && <span className="muted-sm">{run.recordId ? 'Approved · record verified' : 'Individually approved'}</span>}
                      {run.failure && <span className="muted-sm execution-reason">{run.failure}</span>}
                    </div>
                  </td>
                  <td className="muted-sm tabular nowrap">{formatCompactDateTime(run.updatedAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div className={`app-shell ${navOpen ? 'nav-open' : ''}`}>
      <a href="#main-content" className="skip-link">Skip to main content</a>

      <aside className="sidebar" id="primary-sidebar" aria-label="Primary navigation">
        <div className="sidebar-top">
          <button type="button" className="wordmark-btn" onClick={() => navigate('overview')}>
            <span className="wordmark">FormPilot</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon mobile-only"
            onClick={() => setNavOpen(false)}
            aria-label="Close navigation"
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <nav className="sidebar-nav">
          {navItems.map(item => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${active ? 'active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => (item.id === 'new' ? openNewInvoice() : navigate(item.id))}
              >
                <Icon name={item.icon} size={18} className="nav-icon" />
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span className={`nav-badge tabular ${item.attention ? 'is-attention' : ''}`}>
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sys-panel" aria-label="System information">
            <div className="sys-row">
              <span className="sys-label">{section === 'workflows' ? 'Targets' : 'Target'}</span>
              <span className="sys-value">{section === 'workflows' ? 'Qualified local adapters' : byoaExecution ? 'Registered application' : showAssetTarget ? 'Snipe-IT' : leadExecution ? 'EspoCRM' : current?.target ? 'AP Canvas' : 'Simulated ERP'}</span>
            </div>
            <div className="sys-row">
              <span className="sys-label">Adviser</span>
              <span className="sys-value">
                {adviserMode === 'live-gemini' ? 'Live Gemini' : adviserMode === 'mock-adviser' ? 'Mock adviser' : 'Gemini paused'}
              </span>
            </div>
            {!current?.target && !showAssetTarget && !leadExecution && !byoaExecution && section !== 'workflows' && <div className="sys-row">
              <span className="sys-label">Test portal</span>
              {erpOrigin ? (
                <a className="sys-link" href={`${erpOrigin}/records`} target="_blank" rel="noreferrer">
                  <span>ERP records</span>
                  <Icon name="external" size={13} />
                </a>
              ) : (
                <span className="sys-value">Loopback</span>
              )}
            </div>}
          </div>

          <div className="footer-controls">
            <span className="footer-label">{section === 'workflows' ? 'Local workspace' : byoaExecution ? 'Trusted local execution' : (showAssetTarget || leadExecution) ? 'Third-party application' : 'Local simulation'}</span>
            <button
              type="button"
              className="btn btn-ghost btn-icon theme-toggle-btn"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={17} />
            </button>
          </div>
        </div>
      </aside>

      {navOpen && (
        <div className="sidebar-backdrop" aria-hidden="true" onClick={() => setNavOpen(false)} />
      )}

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-left">
            <button
              ref={menuBtnRef}
              type="button"
              className="btn btn-ghost btn-icon mobile-only"
              onClick={() => setNavOpen(true)}
              aria-label="Open navigation"
              aria-expanded={navOpen}
              aria-controls="primary-sidebar"
            >
              <Icon name="menu" size={16} />
            </button>
            <span className="topbar-brand mobile-only">FormPilot</span>
            <span className="topbar-title">{topbarLabel}</span>
          </div>

          <div className="topbar-right">
            {busy && <span className="badge tone-info">Automation active</span>}
            {awaitingCount > 0 && !selectedId && (
              <button
                type="button"
                className="attention-pill"
                onClick={() => navigate('approvals')}
              >
                {awaitingCount} awaiting approval
              </button>
            )}
            <NotificationCenter
              unreadCount={unreadNotifications}
              onOpenRun={openRun}
              onOpenBatch={batchId => { setSelectedBatchId(batchId); setSection('batches'); setSelectedId(''); setDetail(undefined); }}
            />
            <button
              type="button"
              role="switch"
              id="demo-mode-toggle"
              aria-checked={demoMode}
              className={`mode-switch ${demoMode ? 'is-active' : ''}`}
              disabled={hasActiveRun}
              onClick={toggleDemoMode}
              title={
                hasActiveRun
                  ? 'Mode switching is locked while an execution is in progress'
                  : demoMode
                    ? 'Disable Demo Mode and return to standard invoice entry'
                    : 'Enable Demo Mode to access ERP test layouts and automation modes'
              }
            >
              <span className="mode-switch-label">Demo mode</span>
              <span className="mode-switch-track" aria-hidden="true">
                <span className="mode-switch-thumb" />
              </span>
            </button>
            {section !== 'new' && (
              <button type="button" className="btn btn-primary btn-sm" onClick={openNewInvoice}>
                <Icon name="plus" size={14} />
                <span>New invoice</span>
              </button>
            )}
          </div>
        </header>

        <main id="main-content" className="content" tabIndex={-1}>
          {error && (
            <div className="callout tone-danger" role="alert">
              <Icon name="alert" size={15} className="callout-icon" />
              <div className="callout-body">{error}</div>
            </div>
          )}

          {/* OVERVIEW */}
          {section === 'overview' && (
            <div className="view-stack">
              <div className="page-head">
                <h1 className="page-title">Overview</h1>
              </div>

              <section className="metric-grid" aria-label="Workspace metrics">
                <div className="metric-card">
                  <span className="metric-label">Verified records</span>
                  <span className="metric-value tabular">{verifiedCount}</span>
                  <span className="metric-meta">{history.length} total {history.length === 1 ? 'run' : 'runs'}</span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Awaiting approval</span>
                  <span className={`metric-value tabular ${awaitingCount > 0 ? 'tone-text-warning' : ''}`}>
                    {awaitingCount}
                  </span>
                  <span className="metric-meta">
                    {actionNeededRuns.length > 0 ? `${actionNeededRuns.length} needing action` : 'All caught up'}
                  </span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Live AI recoveries</span>
                  <span className={`metric-value tabular ${aiRecoveredCount > 0 ? 'tone-text-ai' : ''}`}>
                    {aiRecoveredCount}
                  </span>
                  <span className="metric-meta">{reusedRunsCount} mapping reuse {reusedRunsCount === 1 ? 'run' : 'runs'}</span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Verified mappings</span>
                  <span className="metric-value tabular">{verifiedMappingsCount}</span>
                  <span className="metric-meta">Persisted in SQLite</span>
                </div>
              </section>

              {/* Compact custom drag-and-drop upload intake directly accessible on Overview */}
              <section className="surface upload-strip" aria-label="Invoice upload">
                {targetSelect}
                <PdfUploadZone
                  file={file}
                  onFileChange={setFile}
                  onSubmit={handleUpload}
                  busy={busy}
                  working={working}
                  variant="inline"
                />
              </section>

              {/* Recent executions table */}
              <section className="surface">
                <div className="surface-header">
                  <h2>Recent executions</h2>
                  {history.length > 0 && (
                    <button type="button" className="text-btn" onClick={() => navigate('executions')}>
                      View all ({history.length})
                    </button>
                  )}
                </div>
                {renderExecutionTable(
                  history.slice(0, 8),
                  'No executions recorded',
                  'Start a workflow to see its approval and verification status here.',
                )}
              </section>
            </div>
          )}

          {/* NEW INVOICE */}
          {section === 'new' && (
            <div className="view-stack">
              <div className="page-head">
                <h1 className="page-title">New workflow</h1>
              </div>

              <section className={`surface ${history.length === 0 ? 'focused-form-card' : ''}`}>
                <div className="surface-header">
                  <h2>{assetSelected ? assetWorkflow.name : 'Upload invoice PDF'}</h2>
                  <span className="muted-sm">{assetSelected ? assetWorkflow.targetName : '1–3 pages · max 5 MB'}</span>
                </div>
                <div className="surface-body">
                  <div className="field target-select">
                    <label htmlFor="workflow">Workflow</label>
                    <select id="workflow" value={selectedWorkflow} onChange={event => setSelectedWorkflow(event.target.value)}>
                      <option value={invoiceWorkflow.id}>{invoiceWorkflow.name}</option>
                      <option value={assetWorkflow.id}>{assetWorkflow.name}</option>
                    </select>
                  </div>
                  {assetSelected ? <>
                    {!snipeConfigured && <p className="callout tone-warning">Snipe-IT is unavailable. Start its isolated Docker project and restart FormPilot with the qualified local credentials.</p>}
                    <AssetFields values={assetValues} change={setAssetValues} submit={createAsset}
                      disabled={busy || working || !snipeConfigured} label="Prepare in Snipe-IT" />
                  </> : <>{targetSelect}<PdfUploadZone
                    file={file}
                    onFileChange={setFile}
                    onSubmit={handleUpload}
                    busy={busy}
                    working={working}
                    variant="panel"
                  /></>}
                </div>
              </section>

              {history.length > 0 && (
                <section className="surface">
                  <div className="surface-header">
                    <h2>Recent executions</h2>
                    <button type="button" className="text-btn" onClick={() => navigate('executions')}>
                      All executions
                    </button>
                  </div>
                  {renderExecutionTable(history.slice(0, 5), '', '')}
                </section>
              )}
            </div>
          )}

          {/* EXECUTIONS LIST */}
          {section === 'executions' && !selectedId && (
            <div className="view-stack">
              <div className="page-head">
                <h1 className="page-title">Executions</h1>
                <div className="filter-group" role="tablist" aria-label="Filter executions">
                  {([
                    ['all', 'All', history.length],
                    ['action', 'Needs action', actionNeededRuns.length],
                    ['verified', 'Verified', verifiedCount],
                    ['ai', 'AI recovered', aiRecoveredCount],
                    ['reused', 'Mapping reused', reusedRunsCount],
                  ] as const).map(([key, label, count]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={execFilter === key}
                      className={`filter-pill ${execFilter === key ? 'active' : ''}`}
                      onClick={() => setExecFilter(key)}
                    >
                      <span>{label}</span>
                      <span className="pill-count tabular">{count}</span>
                    </button>
                  ))}
                </div>
              </div>

              <section className="surface">
                {renderExecutionTable(
                  filteredExecutions,
                  history.length === 0 ? 'No executions recorded' : 'No matching executions',
                  history.length === 0
                    ? 'Select a workflow to start an execution.'
                    : 'Clear or switch the active filter to inspect recorded runs.',
                  history.length === 0
                    ? { label: 'Upload invoice', onClick: openNewInvoice }
                    : { label: 'Show all', onClick: () => setExecFilter('all') },
                )}
              </section>
            </div>
          )}

          {/* EXECUTION DETAIL WORKSPACE */}
          {section === 'executions' && selectedId && detail && (
            <div className="investigation-entry">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
                setInvestigationRunId(selectedId);
                navigate('investigations');
              }}>
                Investigate
              </button>
            </div>
          )}
          {section === 'executions' && selectedId && (assetExecution || leadExecution) && detail && (
            <AssetExecution detail={detail} values={assetValues} change={setAssetValues}
              busy={busy || working} confirm={confirm} setConfirm={setConfirm}
              onSave={() => void runAction(async () => setDetail(await api<Detail>(`${runUrl}/review`, jsonRequest('PUT', assetValues))))}
              onReviewDocument={payload => void runAction(async () => setDetail(await api<Detail>(`${runUrl}/review`, jsonRequest('PUT', payload))))}
              onStart={() => postRunAction('start', current?.authored && demoMode ? { mode, cache } : {})}
              onApprove={() => postRunAction('approve', { accept: true, draftId: businessDraft?.id,
                version: businessDraft?.version, hash: businessDraft?.hash })}
              onReject={() => postRunAction('reject')} onReconcile={() => postRunAction('reconcile')}
              onSemanticConfirm={(reviewId, reason) =>
                void runAction(async () => {
                  const res = await api<{ detail: Detail }>(`${runUrl}/semantic-confirm`, jsonRequest('POST', { reviewId, confirmEquivalence: true, ...(reason ? { reason } : {}) }));
                  setDetail(res.detail);
                })
              }
              onSemanticReject={reviewId =>
                void runAction(async () => {
                  const res = await api<{ detail: Detail }>(`${runUrl}/semantic-reject`, jsonRequest('POST', { reviewId }));
                  setDetail(res.detail);
                })
              }
              onBack={() => navigate('executions')} />
          )}
          {section === 'executions' && selectedId && !assetExecution && !leadExecution && (
            <ExecutionDetail
              detail={detail}
              loading={!current}
              editor={editor}
              setEditor={setEditor}
              visualInput={visualInput}
              setVisualInput={setVisualInput}
              visualPreset={visualPreset}
              setVisualPreset={setVisualPreset}
              layout={layout}
              setLayout={setLayout}
              mode={mode}
              setMode={setMode}
              cache={cache}
              setCache={setCache}
              demoMode={demoMode}
              confirm={confirm}
              setConfirm={setConfirm}
              busy={busy}
              working={working}
              onSaveReview={() =>
                void runAction(async () => {
                  setDetail(await api<Detail>(`${runUrl}/review`, jsonRequest('PUT', current?.target ? visualInput : editor)));
                })
              }
              onReviewDocument={payload =>
                void runAction(async () => {
                  setDetail(await api<Detail>(`${runUrl}/review`, jsonRequest('PUT', payload)));
                })
              }
              onStartAutomation={() => {
                const effectiveLayout: Layout = demoMode ? layout : 'normal';
                const effectiveMode: 'hybrid' | 'baseline' = demoMode ? mode : 'hybrid';
                if (current?.target) {
                  postRunAction('start', { visualPreset: demoMode ? visualPreset : 'standard', mode: effectiveMode });
                  return;
                }
                const effectiveCache = effectiveMode === 'hybrid' ? cache : false;
                postRunAction('start', { layout: effectiveLayout, mode: effectiveMode, cache: effectiveCache });
              }}
              onStartDocument={() => postRunAction('start', {})}
              onApprove={() => {
                const env = current?.preparedEnvelope ?? current?.draft;
                postRunAction('approve', {
                  accept: true,
                  draftId: env?.id,
                  version: env?.version,
                  hash: env?.hash,
                });
              }}
              onReject={() => postRunAction('reject')}
              onReconcile={() => postRunAction('reconcile')}
              onReconciliationDisposition={review => postRunAction('reconciliation-disposition', review)}
              onSemanticConfirm={(reviewId, reason) =>
                void runAction(async () => {
                  const res = await api<{ detail: Detail }>(`${runUrl}/semantic-confirm`, jsonRequest('POST', { reviewId, confirmEquivalence: true, ...(reason ? { reason } : {}) }));
                  setDetail(res.detail);
                })
              }
              onSemanticReject={reviewId =>
                void runAction(async () => {
                  const res = await api<{ detail: Detail }>(`${runUrl}/semantic-reject`, jsonRequest('POST', { reviewId }));
                  setDetail(res.detail);
                })
              }
              onBack={() => {
                setSelectedId('');
                setDetail(undefined);
              }}
            />
          )}

          {section === 'workflows' && <WorkflowLibraryView openRun={openRun} busy={busy} demoMode={demoMode} snipeConfigured={snipeConfigured} espoConfigured={espoConfigured} openBuiltIn={workflow => {
            openNewInvoice();
            setSelectedWorkflow(workflow.target === assetWorkflow.target ? assetWorkflow.id : invoiceWorkflow.id);
            if (workflow.target === 'simulated-canvas') { setDemoMode(true); setUploadTarget('visual'); }
            else setUploadTarget('dom');
          }} />}

          {section === 'applications' && <ApplicationsView />}
          {section === 'investigations' && <InvestigationsView history={history} initialRun={investigationRunId} openRun={openRun} />}

          {section === 'batches' && (
            <BatchesView
              openRun={openRun}
              openApprovals={() => navigate('approvals')}
              demoMode={demoMode}
              selectedBatchId={selectedBatchId}
              onSelectBatch={setSelectedBatchId}
            />
          )}

          {section === 'automations' && <AutomationsView openRun={openRun} />}

          {section === 'approvals' && <ApprovalsView openRun={openRun} busy={busy || working} />}

          {/* MAPPINGS VIEW */}
          {section === 'mappings' && (
            <MappingsView
              mappings={mappings}
              semanticAttestations={semanticAttestations}
              onOpenRun={openRun}
              onNewInvoice={openNewInvoice}
              onRefresh={() => void refreshData()}
            />
          )}
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);

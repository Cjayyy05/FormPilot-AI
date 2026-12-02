import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { LibraryEntry } from '../authoring-model.ts';
import type { EmailTriggerRuleRecord, MailConnectionPublic, MailIngestionRecord } from '../email-triggers.ts';
import type { ImapSecurity } from '../mail-imap.ts';
import type { SmtpSecurity } from '../mail-smtp.ts';
import type { NotificationKind, NotificationSettingsPublic } from '../notifications.ts';
import type { PrepPolicy } from '../queue.ts';
import type { AuthorizedFolderRecord, ScheduleFrequency, ScheduleRecord, ScheduleRunRecord } from '../scheduler.ts';
import { invoiceWorkflow } from '../workflows.ts';
import { Icon } from './icons.tsx';
import { api, formatCompactDateTime, jsonRequest } from './model.ts';

type AutoTab = 'email' | 'schedules' | 'notifications';

type WorkflowChoice = { id: string; version: number; label: string };

type AutomationStatusResponse = {
  budget: {
    requestsUsed: number;
    extractionCalls: number;
    recoveryCalls: number;
    requestLimit: number;
    estimatedNanodollars: number;
    costLimitNanodollars: number;
    liveGeminiEnabled: boolean;
  };
};

const commonTimezones = [
  'Asia/Kuala_Lumpur',
  'UTC',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Australia/Sydney',
];

const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const kindLabels: Record<NotificationKind, string> = {
  'batch-completed': 'Batch completion',
  'awaiting-approval': 'Records awaiting approval',
  'needs-input-review': 'Documents needing input review',
  'workflow-failed': 'Workflow failures',
  'duplicate-detected': 'Duplicate detection',
  'target-offline': 'Target application unavailable',
  'budget-exhausted': 'AI allowance exhausted',
  'submission-uncertain': 'Submission uncertainty',
  'verified-completed': 'Successful verified completion',
};

export function AutomationsView({ openRun }: { openRun: (runId: string) => void }) {
  const [tab, setTab] = useState<AutoTab>('email');
  const [workflows, setWorkflows] = useState<WorkflowChoice[]>([]);
  const [connections, setConnections] = useState<MailConnectionPublic[]>([]);
  const [externalMailAuth, setExternalMailAuth] = useState(false);
  const [triggers, setTriggers] = useState<EmailTriggerRuleRecord[]>([]);
  const [ingestions, setIngestions] = useState<MailIngestionRecord[]>([]);
  const [folders, setFolders] = useState<AuthorizedFolderRecord[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<ScheduleRunRecord[]>([]);
  const [notifSettings, setNotifSettings] = useState<NotificationSettingsPublic>();
  const [budget, setBudget] = useState<AutomationStatusResponse['budget']>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // New mailbox connection form
  const [connName, setConnName] = useState('Local test mailbox');
  const [connHost, setConnHost] = useState('127.0.0.1');
  const [connPort, setConnPort] = useState('3143');
  const [connSecurity, setConnSecurity] = useState<ImapSecurity>('local-plain');
  const [connUser, setConnUser] = useState('fp-local-mail');
  const [connPass, setConnPass] = useState('');
  const [connFolder, setConnFolder] = useState('INBOX');
  const [connInterval, setConnInterval] = useState('30');
  const [connSyncMode, setConnSyncMode] = useState<'new-only' | 'bounded-backfill'>('new-only');

  // New email trigger rule form
  const [ruleName, setRuleName] = useState('');
  const [ruleConnId, setRuleConnId] = useState('');
  const [ruleSender, setRuleSender] = useState('');
  const [ruleSubject, setRuleSubject] = useState('');
  const [ruleWorkflowKey, setRuleWorkflowKey] = useState(`${invoiceWorkflow.id}:${invoiceWorkflow.version}`);
  const [rulePrepPolicy, setRulePrepPolicy] = useState<PrepPolicy>('auto-prepare');

  // New folder & schedule forms
  const [folderName, setFolderName] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [schedName, setSchedName] = useState('');
  const [schedWorkflowKey, setSchedWorkflowKey] = useState(`${invoiceWorkflow.id}:${invoiceWorkflow.version}`);
  const [schedSourceType, setSchedSourceType] = useState<'folder' | 'mailbox'>('folder');
  const [schedSourceId, setSchedSourceId] = useState('');
  const [schedFreq, setSchedFreq] = useState<ScheduleFrequency>('hourly');
  const [schedMinute, setSchedMinute] = useState('0');
  const [schedHour, setSchedHour] = useState('9');
  const [schedDow, setSchedDow] = useState('1');
  const [schedTz, setSchedTz] = useState('Asia/Kuala_Lumpur');
  const [schedPrepPolicy, setSchedPrepPolicy] = useState<PrepPolicy>('auto-prepare');

  // Notification settings form
  const [smtpPassDraft, setSmtpPassDraft] = useState('');

  const loadAll = useCallback(async () => {
    try {
      const [wfRes, connRes, trigRes, ingRes, foldRes, schedRes, notifRes, statRes] = await Promise.all([
        api<{ library: LibraryEntry[] }>('/api/workflows'),
        api<{ connections: MailConnectionPublic[]; externalMailAuthorized: boolean }>('/api/mail/connections'),
        api<{ triggers: EmailTriggerRuleRecord[] }>('/api/mail/triggers'),
        api<{ ingestions: MailIngestionRecord[] }>('/api/mail/ingestions'),
        api<{ folders: AuthorizedFolderRecord[] }>('/api/folders'),
        api<{ schedules: ScheduleRecord[]; runs: ScheduleRunRecord[] }>('/api/schedules'),
        api<{ settings: NotificationSettingsPublic }>('/api/notifications/settings'),
        api<AutomationStatusResponse>('/api/automation/status'),
      ]);
      const opts: WorkflowChoice[] = [
        { id: invoiceWorkflow.id, version: invoiceWorkflow.version, label: `${invoiceWorkflow.name} v${invoiceWorkflow.version} (Simulated ERP)` },
      ];
      for (const entry of wfRes.library) {
        if (!entry.archived && entry.published && entry.latest > 0 && entry.published.extraction?.enabled) {
          opts.push({
            id: entry.id,
            version: entry.latest,
            label: `${entry.published.name} v${entry.latest} (${entry.published.target})`,
          });
        }
      }
      setWorkflows(opts);
      setConnections(connRes.connections);
      setExternalMailAuth(connRes.externalMailAuthorized);
      if (!ruleConnId && connRes.connections.length) setRuleConnId(connRes.connections[0]!.id);
      setTriggers(trigRes.triggers);
      setIngestions(ingRes.ingestions);
      setFolders(foldRes.folders);
      if (!schedSourceId) {
        if (schedSourceType === 'folder' && foldRes.folders.length) setSchedSourceId(foldRes.folders[0]!.id);
        else if (schedSourceType === 'mailbox' && connRes.connections.length) setSchedSourceId(connRes.connections[0]!.id);
      }
      setSchedules(schedRes.schedules);
      setScheduleRuns(schedRes.runs);
      setNotifSettings(prev => prev ?? notifRes.settings);
      setBudget(statRes.budget);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load automation configuration.');
    }
  }, [ruleConnId, schedSourceId, schedSourceType]);

  useEffect(() => {
    void loadAll();
    const t = window.setInterval(() => { void loadAll(); }, 2500);
    return () => window.clearInterval(t);
  }, [loadAll]);

  async function doAction(work: () => Promise<void>, successMsg?: string) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await work();
      if (successMsg) setNotice(successMsg);
      await loadAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Operation failed.');
    } finally {
      setBusy(false);
    }
  }

  const parseWfKey = (key: string) => {
    const [id, v] = key.split(':');
    return { workflowId: id!, workflowVersion: Number(v) };
  };

  function submitConnection(e: FormEvent) {
    e.preventDefault();
    void doAction(async () => {
      await api('/api/mail/connections', jsonRequest('POST', {
        name: connName,
        host: connHost,
        port: Number(connPort),
        security: connSecurity,
        username: connUser,
        password: connPass,
        folder: connFolder,
        pollIntervalSec: Number(connInterval),
        initialSyncMode: connSyncMode,
        isLocalTest: connHost.trim() === '127.0.0.1' || connHost.trim().toLowerCase() === 'localhost',
        enabled: true,
      }));
      setConnPass('');
    }, 'Mailbox connection saved (credentials encrypted locally).');
  }

  function submitRule(e: FormEvent) {
    e.preventDefault();
    const { workflowId, workflowVersion } = parseWfKey(ruleWorkflowKey);
    void doAction(async () => {
      await api('/api/mail/triggers', jsonRequest('POST', {
        name: ruleName || 'PDF email trigger',
        connectionId: ruleConnId,
        senderFilter: ruleSender,
        subjectFilter: ruleSubject,
        workflowId,
        workflowVersion,
        prepPolicy: rulePrepPolicy,
        enabled: true,
      }));
      setRuleName('');
      setRuleSender('');
      setRuleSubject('');
    }, 'Email trigger rule created.');
  }

  function submitFolder(e: FormEvent) {
    e.preventDefault();
    void doAction(async () => {
      await api('/api/folders', jsonRequest('POST', { name: folderName || 'Document folder', path: folderPath }));
      setFolderName('');
      setFolderPath('');
    }, 'Authorized folder added.');
  }

  function submitSchedule(e: FormEvent) {
    e.preventDefault();
    const { workflowId, workflowVersion } = parseWfKey(schedWorkflowKey);
    void doAction(async () => {
      await api('/api/schedules', jsonRequest('POST', {
        name: schedName || 'Scheduled document scan',
        workflowId,
        workflowVersion,
        sourceType: schedSourceType,
        sourceId: schedSourceId,
        frequency: schedFreq,
        minute: Number(schedMinute),
        hour: Number(schedHour),
        dayOfWeek: Number(schedDow),
        timezone: schedTz,
        prepPolicy: schedPrepPolicy,
        enabled: true,
      }));
      setSchedName('');
    }, 'Schedule created.');
  }

  function submitNotifSettings(e: FormEvent) {
    e.preventDefault();
    if (!notifSettings) return;
    void doAction(async () => {
      const updated = await api<{ settings: NotificationSettingsPublic }>('/api/notifications/settings', jsonRequest('PUT', {
        inAppEnabled: notifSettings.inAppEnabled,
        emailEnabled: notifSettings.emailEnabled,
        smtpHost: notifSettings.smtpHost,
        smtpPort: notifSettings.smtpPort,
        smtpSecurity: notifSettings.smtpSecurity,
        smtpUsername: notifSettings.smtpUsername,
        ...(smtpPassDraft ? { smtpPassword: smtpPassDraft } : {}),
        fromAddress: notifSettings.fromAddress,
        toAddress: notifSettings.toAddress,
        isLocalTest: notifSettings.smtpHost.trim() === '127.0.0.1' || notifSettings.smtpHost.trim().toLowerCase() === 'localhost',
        enabledKinds: notifSettings.enabledKinds,
      }));
      setNotifSettings(updated.settings);
      setSmtpPassDraft('');
    }, 'Notification settings saved.');
  }

  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Automations</h1>
          <p className="muted-sm">Configure IMAP email triggers, persistent workflow schedules, and notification preferences. All sources feed the same persistent queue and individual approval boundary.</p>
        </div>
        <div className="filter-group" role="tablist" aria-label="Automation configuration tabs">
          {([
            ['email', 'Email triggers', triggers.length],
            ['schedules', 'Schedules', schedules.length],
            ['notifications', 'Notifications & safeguards', undefined],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`filter-pill ${tab === key ? 'active' : ''}`}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              {count !== undefined && <span className="pill-count tabular">{count}</span>}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="callout tone-danger" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{error}</div>
        </div>
      )}
      {notice && (
        <div className="callout tone-info" role="status">
          <Icon name="info" size={15} className="callout-icon" />
          <div className="callout-body">{notice}</div>
        </div>
      )}

      {/* EMAIL TRIGGERS TAB */}
      {tab === 'email' && (
        <>
          <section className="surface">
            <div className="surface-header">
              <h2>IMAP mailbox connections</h2>
              <span className="muted-sm">
                {externalMailAuth ? 'External TLS mailboxes enabled' : 'Loopback local test mailboxes only (external access requires separate authorization)'}
              </span>
            </div>
            <div className="surface-body">
              {connections.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mailbox</th>
                        <th>Endpoint &amp; Folder</th>
                        <th>Cursor State</th>
                        <th>Status</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {connections.map(conn => (
                        <tr key={conn.id}>
                          <td>
                            <div className="cell-stack">
                              <span className="row-filename">{conn.name}</span>
                              <span className="muted-sm">{conn.username} · every {conn.pollIntervalSec}s</span>
                            </div>
                          </td>
                          <td>
                            <div className="cell-stack">
                              <span className="mono">{conn.host}:{conn.port} ({conn.security})</span>
                              <span className="muted-sm">Folder: {conn.folder} · {conn.isLocalTest ? 'Isolated local test' : 'External TLS'}</span>
                            </div>
                          </td>
                          <td className="mono muted-sm">
                            {conn.cursor ? `UIDVALIDITY ${conn.cursor.uidValidity} · UID ${conn.cursor.lastUid}` : `Pending (${conn.initialSyncMode})`}
                          </td>
                          <td>
                            <div className="cell-stack">
                              <span className={`badge tone-${conn.enabled ? (conn.lastError ? 'danger' : 'success') : 'neutral'}`}>
                                {conn.enabled ? (conn.lastError ? 'Poll error' : 'Enabled') : 'Disabled'}
                              </span>
                              {conn.lastError && <span className="muted-sm">{conn.lastError}</span>}
                            </div>
                          </td>
                          <td>
                            <div className="inline-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={busy}
                                onClick={() => void doAction(async () => {
                                  const res = await api<{ ok: boolean; exists?: number; error?: string }>(`/api/mail/connections/${conn.id}/test`, jsonRequest('POST', {}));
                                  if (!res.ok) throw new Error(res.error || 'Connection test failed.');
                                  setNotice(`Connected to ${conn.name}: ${res.exists ?? 0} messages in ${conn.folder}.`);
                                })}
                              >
                                Test
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={busy}
                                onClick={() => void doAction(async () => {
                                  const res = await api<{ result: { scannedMessages: number; enqueuedJobs: number; duplicates: number; initializedCursor: boolean; error?: string } }>(`/api/mail/connections/${conn.id}/poll`, jsonRequest('POST', {}));
                                  if (res.result.error) throw new Error(res.result.error);
                                  setNotice(res.result.initializedCursor
                                    ? `Initialized baseline cursor for ${conn.name} (new messages only).`
                                    : `Polled ${conn.name}: ${res.result.scannedMessages} scanned, ${res.result.enqueuedJobs} enqueued, ${res.result.duplicates} duplicate.`);
                                })}
                              >
                                Poll now
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={busy}
                                onClick={() => void doAction(() => api(`/api/mail/connections/${conn.id}`, jsonRequest('PUT', { enabled: !conn.enabled })))}
                              >
                                {conn.enabled ? 'Disable' : 'Enable'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={busy}
                                onClick={() => void doAction(() => api(`/api/mail/connections/${conn.id}`, { method: 'DELETE' }), 'Mailbox deleted.')}
                              >
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <details className="compact-disclosure" open={connections.length === 0}>
                <summary>Add IMAP mailbox connection</summary>
                <form className="subform" onSubmit={submitConnection}>
                  <div className="form-grid-3">
                    <div className="field">
                      <label htmlFor="mail-name">Connection name</label>
                      <input id="mail-name" value={connName} onChange={e => setConnName(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-host">IMAP host</label>
                      <input id="mail-host" value={connHost} onChange={e => setConnHost(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-port">Port</label>
                      <input id="mail-port" type="number" value={connPort} onChange={e => setConnPort(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-security">Transport security</label>
                      <select id="mail-security" value={connSecurity} onChange={e => setConnSecurity(e.target.value as ImapSecurity)}>
                        <option value="local-plain">Loopback local test (unencrypted 127.0.0.1 only)</option>
                        <option value="imaps">IMAPS (TLS, port 993)</option>
                        <option value="starttls">STARTTLS (port 143)</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="mail-user">Username</label>
                      <input id="mail-user" value={connUser} onChange={e => setConnUser(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-pass">Password (encrypted locally)</label>
                      <input id="mail-pass" type="password" value={connPass} onChange={e => setConnPass(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-folder">Folder</label>
                      <input id="mail-folder" value={connFolder} onChange={e => setConnFolder(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-poll">Poll interval (seconds)</label>
                      <input id="mail-poll" type="number" min={5} max={3600} value={connInterval} onChange={e => setConnInterval(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label htmlFor="mail-sync">Initial sync behavior</label>
                      <select id="mail-sync" value={connSyncMode} onChange={e => setConnSyncMode(e.target.value as 'new-only' | 'bounded-backfill')}>
                        <option value="new-only">New messages only (safe default)</option>
                        <option value="bounded-backfill">Bounded backfill (latest 10 messages)</option>
                      </select>
                    </div>
                  </div>
                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Save mailbox connection</button>
                  </div>
                </form>
              </details>
            </div>
          </section>

          <section className="surface">
            <div className="surface-header">
              <h2>Email trigger rules</h2>
              <span className="muted-sm">Only qualified PDF attachments are ingested; message bodies and sender headers are untrusted input</span>
            </div>
            <div className="surface-body">
              {triggers.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Rule</th>
                        <th>Filters</th>
                        <th>Workflow &amp; Policy</th>
                        <th>Status</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {triggers.map(rule => (
                        <tr key={rule.id}>
                          <td>
                            <div className="cell-stack">
                              <span className="row-filename">{rule.name}</span>
                              <span className="muted-sm">Folder: {rule.folder} · PDF attachments</span>
                            </div>
                          </td>
                          <td className="muted-sm">
                            <div>Sender: {rule.senderFilter || 'Any'}</div>
                            <div>Subject: {rule.subjectFilter || 'Any'}</div>
                          </td>
                          <td>
                            <div className="cell-stack">
                              <span>{workflows.find(w => w.id === rule.workflowId && w.version === rule.workflowVersion)?.label ?? `${rule.workflowId} v${rule.workflowVersion}`}</span>
                              <span className="muted-sm">{rule.prepPolicy === 'auto-prepare' ? 'Auto-prepare unambiguous' : 'Manual input review'}</span>
                            </div>
                          </td>
                          <td>
                            <span className={`badge tone-${rule.enabled ? 'success' : 'neutral'}`}>{rule.enabled ? 'Enabled' : 'Disabled'}</span>
                          </td>
                          <td>
                            <div className="inline-actions">
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/mail/triggers/${rule.id}`, jsonRequest('PUT', { enabled: !rule.enabled })))}>
                                {rule.enabled ? 'Disable' : 'Enable'}
                              </button>
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/mail/triggers/${rule.id}`, { method: 'DELETE' }), 'Trigger deleted.')}>
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <details className="compact-disclosure" open={triggers.length === 0}>
                <summary>Add email trigger rule</summary>
                <form className="subform" onSubmit={submitRule}>
                  <div className="form-grid-3">
                    <div className="field">
                      <label htmlFor="rule-name">Trigger name</label>
                      <input id="rule-name" value={ruleName} onChange={e => setRuleName(e.target.value)} placeholder="e.g. Vendor PDF Invoices" required />
                    </div>
                    <div className="field">
                      <label htmlFor="rule-conn">Connected mailbox</label>
                      <select id="rule-conn" value={ruleConnId} onChange={e => setRuleConnId(e.target.value)} required>
                        <option value="">Select mailbox...</option>
                        {connections.map(c => <option key={c.id} value={c.id}>{c.name} ({c.folder})</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="rule-wf">Published workflow</label>
                      <select id="rule-wf" value={ruleWorkflowKey} onChange={e => setRuleWorkflowKey(e.target.value)}>
                        {workflows.map(w => <option key={`${w.id}:${w.version}`} value={`${w.id}:${w.version}`}>{w.label}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="rule-sender">Sender / domain filter</label>
                      <input id="rule-sender" value={ruleSender} onChange={e => setRuleSender(e.target.value)} placeholder="e.g. @vendor.invalid" />
                    </div>
                    <div className="field">
                      <label htmlFor="rule-subject">Subject filter</label>
                      <input id="rule-subject" value={ruleSubject} onChange={e => setRuleSubject(e.target.value)} placeholder="e.g. Invoice" />
                    </div>
                    <div className="field">
                      <label htmlFor="rule-policy">Preparation policy</label>
                      <select id="rule-policy" value={rulePrepPolicy} onChange={e => setRulePrepPolicy(e.target.value as PrepPolicy)}>
                        <option value="auto-prepare">Auto-prepare when unambiguous</option>
                        <option value="manual-review">Manual input review</option>
                      </select>
                    </div>
                  </div>
                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !ruleConnId}>Save trigger rule</button>
                  </div>
                </form>
              </details>
            </div>
          </section>

          <section className="surface">
            <div className="surface-header">
              <h2>Recent email ingestions</h2>
              <span className="muted-sm tabular">{ingestions.length} recorded</span>
            </div>
            {ingestions.length === 0 ? (
              <div className="empty-inline">
                <div className="empty-copy">
                  <p className="empty-title">No email messages ingested yet</p>
                  <p className="muted-sm">Incoming emails matching an enabled trigger rule are logged here with UID and outcome.</p>
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>UID / Attachment</th>
                      <th>Sender &amp; Subject</th>
                      <th>Outcome</th>
                      <th>Detail</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ingestions.slice(0, 25).map(ing => (
                      <tr key={ing.id}>
                        <td>
                          <div className="cell-stack">
                            <span className="row-filename">{ing.attachmentName || '(no attachment)'}</span>
                            <span className="mono muted-sm">UID {ing.uid}</span>
                          </div>
                        </td>
                        <td>
                          <div className="cell-stack">
                            <span>{ing.subject || '(no subject)'}</span>
                            <span className="muted-sm">{ing.sender || '—'}</span>
                          </div>
                        </td>
                        <td>
                          <span className={`badge tone-${ing.outcome === 'enqueued' ? 'success' : ing.outcome === 'duplicate' ? 'warning' : ing.outcome === 'malformed' || ing.outcome === 'oversized' ? 'danger' : 'neutral'}`}>
                            {ing.outcome}
                          </span>
                        </td>
                        <td className="muted-sm">{ing.detail}</td>
                        <td className="muted-sm tabular nowrap">{formatCompactDateTime(ing.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* SCHEDULES TAB */}
      {tab === 'schedules' && (
        <>
          <section className="surface">
            <div className="surface-header">
              <h2>Authorized local document folders</h2>
              <span className="muted-sm">Non-recursive scan · symlinks/junctions blocked · originals never deleted or moved</span>
            </div>
            <div className="surface-body">
              {folders.length > 0 && (
                <ul className="compact-list">
                  {folders.map(f => (
                    <li key={f.id} className="compact-list-row">
                      <div className="row-main">
                        <Icon name="folder" size={15} />
                        <strong>{f.name}</strong>
                        <span className="mono muted-sm">{f.path}</span>
                      </div>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/folders/${f.id}`, { method: 'DELETE' }), 'Authorized folder removed.')}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <form className="subform" onSubmit={submitFolder}>
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="folder-name">Folder label</label>
                    <input id="folder-name" value={folderName} onChange={e => setFolderName(e.target.value)} placeholder="e.g. Incoming invoices folder" required />
                  </div>
                  <div className="field">
                    <label htmlFor="folder-path">Absolute local directory path</label>
                    <input id="folder-path" value={folderPath} onChange={e => setFolderPath(e.target.value)} placeholder="e.g. C:\path\to\authorized-pdfs" required />
                  </div>
                </div>
                <div className="form-actions">
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>Authorize folder</button>
                </div>
              </form>
            </div>
          </section>

          <section className="surface">
            <div className="surface-header">
              <h2>Configured schedules</h2>
              <span className="muted-sm">Runs while FormPilot is active · bounded catch-up (max 1 missed slot after restart)</span>
            </div>
            <div className="surface-body">
              {schedules.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Schedule</th>
                        <th>Cadence &amp; Timezone</th>
                        <th>Next / Last Run</th>
                        <th>Status</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schedules.map(s => (
                        <tr key={s.id}>
                          <td>
                            <div className="cell-stack">
                              <span className="row-filename">{s.name}</span>
                              <span className="muted-sm">{s.sourceType === 'folder' ? 'Authorized folder' : 'Mailbox poll'} · {s.prepPolicy}</span>
                            </div>
                          </td>
                          <td>
                            <div className="cell-stack">
                              <span>
                                {s.frequency === 'hourly'
                                  ? `Hourly at :${String(s.minute).padStart(2, '0')}`
                                  : s.frequency === 'daily'
                                    ? `Daily at ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`
                                    : `Weekly ${weekdayNames[s.dayOfWeek]} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`}
                              </span>
                              <span className="mono muted-sm">{s.timezone}</span>
                            </div>
                          </td>
                          <td className="muted-sm tabular">
                            <div>Next: {s.nextRunAt ? formatCompactDateTime(s.nextRunAt) : 'Disabled'}</div>
                            <div>Last: {s.lastRunAt ? formatCompactDateTime(s.lastRunAt) : 'Never'}</div>
                          </td>
                          <td>
                            <span className={`badge tone-${s.enabled ? (s.lastStatus === 'failed' ? 'danger' : 'success') : 'neutral'}`}>
                              {s.enabled ? (s.lastStatus || 'Scheduled') : 'Disabled'}
                            </span>
                          </td>
                          <td>
                            <div className="inline-actions">
                              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/schedules/${s.id}/run-now`, jsonRequest('POST', {})), `Ran schedule "${s.name}" manually.`)}>
                                Run now
                              </button>
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/schedules/${s.id}`, jsonRequest('PUT', { enabled: !s.enabled })))}>
                                {s.enabled ? 'Disable' : 'Enable'}
                              </button>
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void doAction(() => api(`/api/schedules/${s.id}`, { method: 'DELETE' }), 'Schedule deleted.')}>
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <details className="compact-disclosure" open={schedules.length === 0}>
                <summary>Create workflow schedule</summary>
                <form className="subform" onSubmit={submitSchedule}>
                  <div className="form-grid-3">
                    <div className="field">
                      <label htmlFor="sched-name">Schedule name</label>
                      <input id="sched-name" value={schedName} onChange={e => setSchedName(e.target.value)} placeholder="e.g. Hourly folder intake" required />
                    </div>
                    <div className="field">
                      <label htmlFor="sched-wf">Published workflow</label>
                      <select id="sched-wf" value={schedWorkflowKey} onChange={e => setSchedWorkflowKey(e.target.value)}>
                        {workflows.map(w => <option key={`${w.id}:${w.version}`} value={`${w.id}:${w.version}`}>{w.label}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="sched-source-type">Input source type</label>
                      <select id="sched-source-type" value={schedSourceType} onChange={e => { setSchedSourceType(e.target.value as 'folder' | 'mailbox'); setSchedSourceId(''); }}>
                        <option value="folder">Authorized local document folder</option>
                        <option value="mailbox">Configured IMAP mailbox</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="sched-source-id">Source</label>
                      <select id="sched-source-id" value={schedSourceId} onChange={e => setSchedSourceId(e.target.value)} required>
                        <option value="">Select source...</option>
                        {schedSourceType === 'folder'
                          ? folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)
                          : connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="sched-freq">Frequency</label>
                      <select id="sched-freq" value={schedFreq} onChange={e => setSchedFreq(e.target.value as ScheduleFrequency)}>
                        <option value="hourly">Hourly</option>
                        <option value="daily">Daily</option>
                        <option value="weekly">Weekly</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="sched-tz">Timezone (IANA)</label>
                      <input id="sched-tz" list="iana-tz-list" value={schedTz} onChange={e => setSchedTz(e.target.value)} required />
                      <datalist id="iana-tz-list">
                        {commonTimezones.map(tz => <option key={tz} value={tz} />)}
                      </datalist>
                    </div>
                    {schedFreq === 'weekly' && (
                      <div className="field">
                        <label htmlFor="sched-dow">Day of week</label>
                        <select id="sched-dow" value={schedDow} onChange={e => setSchedDow(e.target.value)}>
                          {weekdayNames.map((d, idx) => <option key={d} value={idx}>{d}</option>)}
                        </select>
                      </div>
                    )}
                    {schedFreq !== 'hourly' && (
                      <div className="field">
                        <label htmlFor="sched-hour">Hour (0–23)</label>
                        <input id="sched-hour" type="number" min={0} max={23} value={schedHour} onChange={e => setSchedHour(e.target.value)} />
                      </div>
                    )}
                    <div className="field">
                      <label htmlFor="sched-min">Minute (0–59)</label>
                      <input id="sched-min" type="number" min={0} max={59} value={schedMinute} onChange={e => setSchedMinute(e.target.value)} />
                    </div>
                    <div className="field">
                      <label htmlFor="sched-policy">Preparation policy</label>
                      <select id="sched-policy" value={schedPrepPolicy} onChange={e => setSchedPrepPolicy(e.target.value as PrepPolicy)}>
                        <option value="auto-prepare">Auto-prepare when unambiguous</option>
                        <option value="manual-review">Manual input review</option>
                      </select>
                    </div>
                  </div>
                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !schedSourceId}>Save schedule</button>
                  </div>
                </form>
              </details>
            </div>
          </section>

          <section className="surface">
            <div className="surface-header">
              <h2>Schedule run history</h2>
              <span className="muted-sm tabular">{scheduleRuns.length} runs</span>
            </div>
            {scheduleRuns.length === 0 ? (
              <div className="empty-inline">
                <div className="empty-copy">
                  <p className="empty-title">No scheduled occurrences executed yet</p>
                  <p className="muted-sm">Scheduled runs and bounded catch-up executions are recorded here.</p>
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Occurrence</th>
                      <th>Trigger</th>
                      <th>Discovered / Enqueued</th>
                      <th>Status</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scheduleRuns.slice(0, 20).map(sr => (
                      <tr key={sr.id}>
                        <td className="mono muted-sm">{sr.occurrenceKey}</td>
                        <td><span className="badge tone-neutral">{sr.triggerKind}</span></td>
                        <td className="tabular">{sr.discoveredCount} found · {sr.enqueuedCount} queued · {sr.duplicateCount} dup</td>
                        <td><span className={`badge tone-${sr.status === 'completed' ? 'success' : sr.status === 'failed' ? 'danger' : 'info'}`}>{sr.status}</span></td>
                        <td className="muted-sm">{sr.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* NOTIFICATIONS & SAFEGUARDS TAB */}
      {tab === 'notifications' && (
        <>
          {budget && (
            <section className="metric-grid" aria-label="Unattended AI budget safeguards">
              <div className="metric-card">
                <span className="metric-label">Live Gemini mode</span>
                <span className="metric-value">{budget.liveGeminiEnabled ? 'Live' : 'Paused'}</span>
                <span className="metric-meta">Offline mode uses zero live API requests</span>
              </div>
              <div className="metric-card">
                <span className="metric-label">Requests used / limit</span>
                <span className="metric-value tabular">{budget.requestsUsed} / {budget.requestLimit}</span>
                <span className="metric-meta">{budget.extractionCalls} extraction · {budget.recoveryCalls} recovery</span>
              </div>
              <div className="metric-card">
                <span className="metric-label">Estimated usage</span>
                <span className="metric-value tabular">US${(budget.estimatedNanodollars / 1e9).toFixed(4)}</span>
                <span className="metric-meta">Cap US${(budget.costLimitNanodollars / 1e9).toFixed(2)} (application estimate)</span>
              </div>
            </section>
          )}

          {notifSettings && (
            <section className="surface">
              <div className="surface-header">
                <h2>Notification delivery preferences</h2>
                <span className="muted-sm">
                  {notifSettings.externalEmailAuthorized ? 'External SMTP authorized' : 'Local test SMTP only (external SMTP requires separate owner authorization)'}
                </span>
              </div>
              <form className="surface-body subform" onSubmit={submitNotifSettings}>
                <div className="inline-actions">
                  <label className="attest-label">
                    <input
                      type="checkbox"
                      checked={notifSettings.inAppEnabled}
                      onChange={e => setNotifSettings({ ...notifSettings, inAppEnabled: e.target.checked })}
                    />
                    <span>Enable persistent in-app notification center</span>
                  </label>
                  <label className="attest-label">
                    <input
                      type="checkbox"
                      checked={notifSettings.emailEnabled}
                      onChange={e => setNotifSettings({ ...notifSettings, emailEnabled: e.target.checked })}
                    />
                    <span>Enable SMTP notification delivery</span>
                  </label>
                </div>

                <div className="form-grid-3">
                  <div className="field">
                    <label htmlFor="smtp-host">SMTP host</label>
                    <input id="smtp-host" value={notifSettings.smtpHost} onChange={e => setNotifSettings({ ...notifSettings, smtpHost: e.target.value })} />
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-port">SMTP port</label>
                    <input id="smtp-port" type="number" value={notifSettings.smtpPort} onChange={e => setNotifSettings({ ...notifSettings, smtpPort: Number(e.target.value) })} />
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-sec">Transport security</label>
                    <select id="smtp-sec" value={notifSettings.smtpSecurity} onChange={e => setNotifSettings({ ...notifSettings, smtpSecurity: e.target.value as SmtpSecurity })}>
                      <option value="local-plain">Loopback local test (127.0.0.1 only)</option>
                      <option value="starttls">STARTTLS</option>
                      <option value="smtps">SMTPS (TLS)</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-from">From address</label>
                    <input id="smtp-from" value={notifSettings.fromAddress} onChange={e => setNotifSettings({ ...notifSettings, fromAddress: e.target.value })} />
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-to">Recipient address</label>
                    <input id="smtp-to" value={notifSettings.toAddress} onChange={e => setNotifSettings({ ...notifSettings, toAddress: e.target.value })} />
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-user">SMTP username (optional)</label>
                    <input id="smtp-user" value={notifSettings.smtpUsername} onChange={e => setNotifSettings({ ...notifSettings, smtpUsername: e.target.value })} />
                  </div>
                  <div className="field">
                    <label htmlFor="smtp-pass">SMTP password {notifSettings.hasSmtpPassword ? '(stored encrypted)' : '(optional)'}</label>
                    <input id="smtp-pass" type="password" value={smtpPassDraft} onChange={e => setSmtpPassDraft(e.target.value)} placeholder={notifSettings.hasSmtpPassword ? 'Leave blank to keep stored' : ''} />
                  </div>
                </div>

                <div>
                  <p className="field-section-label">Notify on events</p>
                  <div className="checkbox-grid">
                    {(Object.entries(kindLabels) as [NotificationKind, string][]).map(([kind, label]) => {
                      const active = notifSettings.enabledKinds.includes(kind);
                      return (
                        <label key={kind} className="attest-label">
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={e => {
                              const next = e.target.checked
                                ? [...notifSettings.enabledKinds, kind]
                                : notifSettings.enabledKinds.filter(k => k !== kind);
                              setNotifSettings({ ...notifSettings, enabledKinds: next });
                            }}
                          />
                          <span>{label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="form-actions">
                  <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Save notification settings</button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => void doAction(async () => {
                      const res = await api<{ status: string; detail: string }>('/api/notifications/test', jsonRequest('POST', {}));
                      setNotice(`${res.status}: ${res.detail}`);
                    })}
                  >
                    Send local test email
                  </button>
                </div>
              </form>
            </section>
          )}
        </>
      )}
      {void openRun}
    </div>
  );
}

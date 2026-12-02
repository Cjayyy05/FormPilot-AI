import { useState } from 'react';
import type { SemanticAttestationRecord } from '../contracts.ts';
import type { Editor } from '../invoice.ts';
import type { MappingRecord } from '../store.ts';
import { api, fieldLabels, formatCompactDateTime, jsonRequest } from './model.ts';

type Props = {
  mappings: MappingRecord[];
  semanticAttestations?: SemanticAttestationRecord[];
  onOpenRun: (runId: string) => void;
  onNewInvoice: () => void;
  onRefresh?: () => void;
};

type Filter = 'all' | 'verified' | 'quarantined' | 'superseded';
type SurfaceTab = 'locators' | 'semantic';

function parseEvidence(raw: string): { label: string; help?: string; section?: string } {
  try {
    const parsed = JSON.parse(raw) as { name?: string; label?: string; help?: string; section?: string };
    return {
      label: parsed.label || parsed.name || 'Unnamed control',
      help: parsed.help || undefined,
      section: parsed.section || undefined,
    };
  } catch {
    return { label: raw };
  }
}

export function MappingsView({ mappings, semanticAttestations = [], onOpenRun, onNewInvoice, onRefresh }: Props) {
  const [surfaceTab, setSurfaceTab] = useState<SurfaceTab>('locators');
  const [filter, setFilter] = useState<Filter>('all');
  const [workingId, setWorkingId] = useState('');

  const counts = {
    all: mappings.length,
    verified: mappings.filter(m => m.status === 'verified').length,
    quarantined: mappings.filter(m => m.status === 'quarantined').length,
    superseded: mappings.filter(m => m.status === 'superseded').length,
  };

  const filtered = filter === 'all' ? mappings : mappings.filter(m => m.status === filter);

  async function quarantineAttestation(id: string) {
    setWorkingId(id);
    try {
      await api(`/api/semantic/attestations/${id}/quarantine`, jsonRequest('POST', { reason: 'Quarantined from Mappings view.' }));
      onRefresh?.();
    } finally {
      setWorkingId('');
    }
  }

  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Mappings & Attestations</h1>
          <div className="filter-group" role="tablist" aria-label="Mappings surface">
            <button
              type="button"
              role="tab"
              aria-selected={surfaceTab === 'locators'}
              className={`filter-pill ${surfaceTab === 'locators' ? 'active' : ''}`}
              onClick={() => setSurfaceTab('locators')}
            >
              <span>Locator mappings</span>
              <span className="pill-count tabular">{mappings.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={surfaceTab === 'semantic'}
              className={`filter-pill ${surfaceTab === 'semantic' ? 'active' : ''}`}
              onClick={() => setSurfaceTab('semantic')}
            >
              <span>Semantic attestations</span>
              <span className="pill-count tabular">{semanticAttestations.length}</span>
            </button>
          </div>
        </div>
        {surfaceTab === 'locators' && (
          <div className="filter-group" role="tablist" aria-label="Filter mappings by status">
            {([
              ['all', 'All'],
              ['verified', 'Verified'],
              ['quarantined', 'Quarantined'],
              ['superseded', 'Superseded'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`filter-pill ${filter === key ? 'active' : ''}`}
                onClick={() => setFilter(key)}
              >
                <span>{label}</span>
                <span className="pill-count tabular">{counts[key]}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {surfaceTab === 'semantic' ? (
        <section className="surface">
          {semanticAttestations.length === 0 ? (
            <div className="empty-inline">
              <div className="empty-copy">
                <p className="empty-title">No semantic attestations stored yet</p>
                <p className="muted-sm">
                  When a human confirms a novel equivalent field wording and preparation passes independent verification, a scoped attestation is stored here for unattended reuse.
                </p>
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Field</th>
                    <th>Application / Scope</th>
                    <th>Evidence Digest</th>
                    <th>Status</th>
                    <th>Reviewer</th>
                    <th>Source Run</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {semanticAttestations.map(att => {
                    const tone = att.status === 'verified' ? 'success' : att.status === 'pending-verification' ? 'info' : 'warning';
                    return (
                      <tr key={att.id}>
                        <td className="cell-strong">
                          {fieldLabels[att.scope.fieldKey as keyof Editor] ?? att.scope.fieldKey}
                          <div className="muted-sm mono">{att.scope.pageId} · {att.scope.actionOp}</div>
                        </td>
                        <td>
                          <div>{att.scope.appId} ({att.scope.tenant})</div>
                          <div className="muted-sm mono">wf v{att.scope.workflowVersion} · {att.scope.locale}</div>
                        </td>
                        <td>
                          <code className="mono-chip">{att.scope.evidenceDigest.slice(0, 12)}</code>
                          <div className="muted-sm">{att.reason}</div>
                        </td>
                        <td>
                          <span className={`badge tone-${tone}`}>
                            {att.status === 'verified' ? 'Verified · Reusable' : att.status === 'pending-verification' ? 'Pending verification' : 'Quarantined'}
                          </span>
                          {att.quarantineReason && <div className="muted-sm">{att.quarantineReason}</div>}
                        </td>
                        <td>{att.reviewer}</td>
                        <td className="cell-meta">
                          <button type="button" className="text-btn mono" onClick={() => onOpenRun(att.sourceRunId)}>
                            {att.sourceRunId.slice(0, 8)}
                          </button>
                          <span className="muted-sm tabular">{formatCompactDateTime(att.verifiedAt ?? att.createdAt)}</span>
                        </td>
                        <td>
                          {['verified', 'pending-verification'].includes(att.status) && (
                            <button
                              type="button"
                              className="text-btn"
                              disabled={workingId === att.id}
                              onClick={() => void quarantineAttestation(att.id)}
                            >
                              Quarantine
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section className="surface">
        {filtered.length === 0 ? (
          <div className="empty-inline">
            <div className="empty-copy">
              <p className="empty-title">
                {mappings.length === 0 ? 'No verified mappings stored yet' : `No ${filter} mappings`}
              </p>
              <p className="muted-sm">
                {mappings.length === 0
                  ? 'Mappings are persisted automatically after an AI-recovered ERP draft passes canonical verification.'
                  : 'Switch filter to inspect other stored mapping versions.'}
              </p>
            </div>
            <div className="empty-action">
              {mappings.length === 0 ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onNewInvoice}>
                  Upload invoice
                </button>
              ) : (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setFilter('all')}>
                  Show all
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>ERP Step</th>
                  <th>Control</th>
                  <th>Verified Evidence</th>
                  <th>Version</th>
                  <th>Status</th>
                  <th>Source Run</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(item => {
                  const ev = parseEvidence(item.evidence);
                  const stepName = item.scope.split('/').at(-1) ?? item.scope;
                  const tone = item.status === 'verified' ? 'success' : item.status === 'quarantined' ? 'warning' : 'neutral';
                  return (
                    <tr key={`${item.scope}-${item.field}-${item.version}`}>
                      <td className="cell-strong">{fieldLabels[item.field as keyof Editor] ?? item.field}</td>
                      <td className="cell-cap">{stepName}</td>
                      <td>
                        <code className="mono-chip">{item.locator}</code>
                      </td>
                      <td>
                        <div className="mapping-ev">
                          <span>{ev.label}</span>
                          {ev.help && <small className="muted-sm">{ev.help}</small>}
                        </div>
                      </td>
                      <td className="mono">v{item.version}</td>
                      <td>
                        <span className={`badge tone-${tone}`}>
                          {item.status === 'verified' ? 'Verified' : item.status === 'quarantined' ? 'Quarantined' : 'Superseded'}
                        </span>
                      </td>
                      <td className="cell-meta">
                        <button type="button" className="text-btn mono" onClick={() => onOpenRun(item.runId)}>
                          {item.runId.slice(0, 8)}
                        </button>
                        <span className="muted-sm tabular">{formatCompactDateTime(item.verifiedAt)}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      )}
    </div>
  );
}

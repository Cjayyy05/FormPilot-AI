import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ApplicationProfileContract, RoutePolicy, SessionIdentityContract } from '../contracts.ts';
import type { DeploymentMode, SupportTier } from '../contracts-model.ts';
import type { ExecutionEnvironment } from '../byoa-assurance.ts';
import { Icon } from './icons.tsx';
import { api, jsonRequest } from './model.ts';

type RegisteredAppRow = {
  profile: ApplicationProfileContract;
  executionEnvironment: ExecutionEnvironment;
  attendedAvailable?: boolean;
  sessions: {
    operator: SessionIdentityContract;
    reader?: SessionIdentityContract;
  };
};

const tierMeta: Record<SupportTier, { label: string; tone: 'neutral' | 'warning' | 'success'; desc: string }> = {
  'draft-only': {
    label: 'FormPilot-side draft only',
    tone: 'neutral',
    desc: 'Target cannot be safely prepared without unintended side effects.',
  },
  'preparation-only': {
    label: 'Workflow preparation-only',
    tone: 'warning',
    desc: 'FormPilot safely prepares and checks fields, but independent stored-record verification is incomplete.',
  },
  'verified-submission-eligible': {
    label: 'Verified submission requested',
    tone: 'neutral',
    desc: 'Verified submission requires qualification of a specific workflow and revision.',
  },
};

function sessionBadge(session?: SessionIdentityContract): { label: string; tone: 'neutral' | 'warning' | 'success' | 'danger' | 'info' } {
  if (!session || session.status === 'disconnected') return { label: 'Application not connected', tone: 'neutral' };
  if (session.status === 'authenticating') return { label: 'Authentication required · sign in in Chromium', tone: 'info' };
  if (session.status === 'authenticated') return { label: `Connected (${session.accountLabel || session.roleName})`, tone: 'success' };
  if (session.status === 'expired') return { label: 'Authentication required · session expired', tone: 'warning' };
  return { label: 'Profile revoked', tone: 'danger' };
}

export function ApplicationsView() {
  const [apps, setApps] = useState<RegisteredAppRow[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Registration form fields
  const [displayName, setDisplayName] = useState('');
  const [deploymentMode, setDeploymentMode] = useState<DeploymentMode>('loopback-lab');
  const [origin, setOrigin] = useState('');
  const [tenant, setTenant] = useState('');
  const [loginPath, setLoginPath] = useState('');
  const [createPath, setCreatePath] = useState('');
  const [searchPath, setSearchPath] = useState('');
  const [tenantTitle, setTenantTitle] = useState('');
  const [tenantSelector, setTenantSelector] = useState('');
  const [operatorAccount, setOperatorAccount] = useState('');
  const [readerAccount, setReaderAccount] = useState('');
  const [operatorAccountSelector, setOperatorAccountSelector] = useState('');
  const [readerAccountSelector, setReaderAccountSelector] = useState('');
  const [redirectPath, setRedirectPath] = useState('');
  const [redirectHasQuery, setRedirectHasQuery] = useState(false);
  const [authPost, setAuthPost] = useState('');
  const [authPostHasQuery, setAuthPostHasQuery] = useState(false);
  const [writePath, setWritePath] = useState('');
  const [writeHasQuery, setWriteHasQuery] = useState(false);
  const [detailPath, setDetailPath] = useState('');
  const [extraRoutes, setExtraRoutes] = useState<RoutePolicy[]>([]);
  const [operatorRole, setOperatorRole] = useState('fp-operator');
  const [readerRole, setReaderRole] = useState('fp-reader');
  const [supportTier, setSupportTier] = useState<SupportTier>('preparation-only');

  const refresh = useCallback(async () => {
    try {
      const data = await api<{ applications: RegisteredAppRow[] }>('/api/applications');
      setApps(data.applications);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load registered applications.');
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function act(work: () => Promise<void>) {
    setError('');
    setNotice('');
    setWorking(true);
    try {
      await work();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Application action failed.');
    } finally {
      setWorking(false);
    }
  }

  function handleRegister(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      const createPage = new URL(createPath, origin);
      const reader = readerRole.trim();
      const authMethodPath = authPost.trim() || loginPath.trim();
      const redirect = redirectPath.trim();
      const routes: RoutePolicy[] = [
        { id: 'auth', pathPattern: loginPath.trim(), methods: ['GET'], requestClass: 'auth', purpose: 'both' },
        { id: 'auth-submit', pathPattern: authMethodPath, methods: ['POST'], requestClass: 'auth', allowQuery: authPostHasQuery, purpose: 'both',
          ...(redirect ? { allowRedirectTo: [redirect] } : {}) },
        { id: 'create-page', pathPattern: createPage.pathname, methods: ['GET'], requestClass: 'read-navigation', allowQuery: !!createPage.search, purpose: 'operator' },
        ...extraRoutes,
      ];
      if (redirect) routes.push({ id: 'signed-in', pathPattern: redirect, methods: ['GET'], requestClass: 'read-navigation',
        allowQuery: redirectHasQuery, purpose: 'both' });
      if (reader && searchPath.trim()) routes.push({
        id: 'lookup', pathPattern: searchPath.trim(), methods: ['GET'], requestClass: 'read-query', allowQuery: true, purpose: 'reader',
      });
      if (reader && detailPath.trim()) routes.push({
        id: 'detail', pathPattern: detailPath.trim(), methods: ['GET'], requestClass: 'read-navigation', allowQuery: true, purpose: 'reader',
      });
      if (writePath.trim()) routes.push({
        id: 'create-submit', pathPattern: writePath.trim(), methods: ['POST'], requestClass: 'consequential-write', allowQuery: writeHasQuery, purpose: 'operator',
      });
      await api('/api/applications', jsonRequest('POST', {
        displayName,
        deploymentMode,
        origins: [origin.trim()],
        allowedRoutes: routes,
        tenantMarker: { expectedTenant: tenant.trim(), ...(tenantSelector.trim() ? { selector:tenantSelector.trim() }
          : tenantTitle.trim() ? { titleIncludes: tenantTitle.trim() } : { exactText: tenant.trim() }) },
        pageLandmarks: [
          { pageId: 'create-form', label: 'Start page', pathPattern: createPage.pathname, requiredSelectors: [] },
        ],
        operatorRole: { roleName: operatorRole.trim(), ...(operatorAccountSelector.trim() ? { accountMarkerSelector:operatorAccountSelector.trim() } : { accountMarkerByText: true }),
          expectedAccountText: operatorAccount.trim(), canWrite: true },
        ...(reader ? { readerRole: { roleName: reader, ...(readerAccountSelector.trim() ? { accountMarkerSelector:readerAccountSelector.trim() } : { accountMarkerByText: true }),
          expectedAccountText: readerAccount.trim(), canWrite: false } } : {}),
        supportTier,
        qualificationStatus: 'unqualified',
      }));
      setShowForm(false);
      setDisplayName('');
      setNotice('Application profile registered. Connect and authenticate manually before recording or running workflows.');
    });
  }

  return (
    <div className="view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Applications (BYOA)</h1>
          <p className="muted-sm">
            Register a target and open separate operator and reader sessions.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setShowForm(prev => !prev)}>
          {showForm ? 'Close form' : 'Register application'}
        </button>
      </div>

      {error && (
        <div className="callout tone-danger" role="alert">
          <Icon name="alert" size={15} className="callout-icon" />
          <div className="callout-body">{error}</div>
        </div>
      )}
      {notice && (
        <div className="callout tone-success" role="status">
          <Icon name="check" size={15} className="callout-icon" />
          <div className="callout-body">{notice}</div>
        </div>
      )}

      {showForm && (
        <section className="surface">
          <div className="surface-header"><h2>Register authorized application</h2></div>
          <form className="surface-body view-stack" onSubmit={handleRegister}>
            <div className="workflow-ext-grid">
              <label className="field">
                Application display name
                <input required value={displayName} maxLength={100} placeholder="e.g. Dolibarr Local CRM" onChange={e => setDisplayName(e.target.value)} />
              </label>
              <label className="field">
                Deployment mode
                <select value={deploymentMode} onChange={e => setDeploymentMode(e.target.value as DeploymentMode)}>
                  <option value="loopback-lab">Loopback lab (127.0.0.1)</option>
                  <option value="hosted-https" disabled>Hosted execution unavailable</option>
                  <option value="attended-https" disabled>Attended HTTPS · external activation pending</option>
                </select>
              </label>
              <label className="field">
                Exact authorized origin
                <input required value={origin} placeholder="http://127.0.0.1:8189 or https://sandbox.example" onChange={e => setOrigin(e.target.value)} />
              </label>
              <label className="field">
                Expected tenant marker
                <input required value={tenant} placeholder="e.g. FormPilot Synthetic Lab" onChange={e => setTenant(e.target.value)} />
              </label>
              <label className="field">
                Signed-in page title marker (optional)
                <input value={tenantTitle} onChange={e => setTenantTitle(e.target.value)} />
              </label>
              <label className="field">
                Sign-in route path
                <input required value={loginPath} onChange={e => setLoginPath(e.target.value)} />
              </label>
              <label className="field">
                Create record route path
                <input required value={createPath} onChange={e => setCreatePath(e.target.value)} />
              </label>
              <label className="field">
                Read-only search route path
                <input value={searchPath} onChange={e => setSearchPath(e.target.value)} />
              </label>
              <label className="field">
                Operator role name
                <input required value={operatorRole} onChange={e => setOperatorRole(e.target.value)} />
              </label>
              <label className="field">
                Independent reader role name
                <input value={readerRole} onChange={e => setReaderRole(e.target.value)} />
              </label>
              <label className="field">Operator account label<input required value={operatorAccount} onChange={e => setOperatorAccount(e.target.value)} /></label>
              <label className="field">Reader account label<input required={!!readerRole.trim()} value={readerAccount} onChange={e => setReaderAccount(e.target.value)} /></label>
              <label className="field">
                Intended support mode
                <select value={supportTier} onChange={e => setSupportTier(e.target.value as SupportTier)}>
                  <option value="preparation-only">Preparation-only</option>
                  <option value="verified-submission-eligible">Request verified submission</option>
                  <option value="draft-only">FormPilot-side draft only</option>
                </select>
              </label>
            </div>
            <details>
              <summary>Request and navigation policy</summary>
              <div className="workflow-ext-grid">
                <label className="field">Tenant marker selector<input value={tenantSelector} onChange={e => setTenantSelector(e.target.value)} /></label>
                <label className="field">Operator account selector<input value={operatorAccountSelector} onChange={e => setOperatorAccountSelector(e.target.value)} /></label>
                <label className="field">Reader account selector<input value={readerAccountSelector} onChange={e => setReaderAccountSelector(e.target.value)} /></label>
                <label className="field">Sign-in submission path<input value={authPost} onChange={e => setAuthPost(e.target.value)} /></label>
                <label className="checkbox-row"><input type="checkbox" checked={authPostHasQuery} onChange={e => setAuthPostHasQuery(e.target.checked)} /> Sign-in submission uses query parameters</label>
                <label className="field">Allowed sign-in redirect path<input value={redirectPath} onChange={e => setRedirectPath(e.target.value)} /></label>
                <label className="checkbox-row"><input type="checkbox" checked={redirectHasQuery} onChange={e => setRedirectHasQuery(e.target.checked)} /> Sign-in redirect uses query parameters</label>
                <label className="field">Independent detail path pattern<input value={detailPath} onChange={e => setDetailPath(e.target.value)} /></label>
                <label className="field">Held create request path<input value={writePath} onChange={e => setWritePath(e.target.value)} /></label>
                <label className="checkbox-row"><input type="checkbox" checked={writeHasQuery} onChange={e => setWriteHasQuery(e.target.checked)} /> Held create path uses query parameters</label>
              </div>
              {extraRoutes.map((route, index) => {
                const update = (next: Partial<RoutePolicy>) => setExtraRoutes(routes => routes.map((item, i) => i === index ? { ...item, ...next } : item));
                return <div className="workflow-ext-grid" key={route.id}>
                  <label className="field">Path for rule {index + 1}<input required value={route.pathPattern} onChange={e => update({pathPattern: e.target.value})} /></label>
                  <label className="field">Request class<select value={route.requestClass} onChange={e => update({requestClass: e.target.value as RoutePolicy['requestClass']})}>
                    <option value="read-navigation">Navigation</option><option value="read-query">Read query</option>
                    <option value="static-resource">Static resource</option><option value="transient-prepare">Transient preparation</option>
                  </select></label>
                  <label className="field">Method<select value={route.methods[0]} onChange={e => update({methods: [e.target.value as RoutePolicy['methods'][number]]})}>
                    <option>GET</option><option>POST</option><option>HEAD</option>
                  </select></label>
                  <label className="field">Session<select value={route.purpose} onChange={e => update({purpose: e.target.value as RoutePolicy['purpose']})}>
                    <option value="both">Operator and reader</option><option value="operator">Operator</option><option value="reader">Reader</option>
                  </select></label>
                  <label className="checkbox-row"><input type="checkbox" checked={route.allowQuery ?? false} onChange={e => update({allowQuery:e.target.checked})} /> Allow query parameters</label>
                  {route.requestClass === 'static-resource' && <label className="checkbox-row">
                    <input type="checkbox" checked={route.resourceTypes?.includes('other') ?? false} onChange={e =>
                      update({ resourceTypes: e.target.checked ? ['other'] : undefined })} /> Browser favicon request only
                  </label>}
                  <button type="button" className="text-btn" onClick={() => setExtraRoutes(routes => routes.filter(item => item.id !== route.id))}>Remove rule</button>
                </div>;
              })}
              <button type="button" className="btn btn-secondary" disabled={extraRoutes.length >= 30} onClick={() => setExtraRoutes(routes => [
                ...routes, {id: `route-${crypto.randomUUID()}`, pathPattern:'', methods:['GET'], requestClass:'read-navigation', purpose:'operator'},
              ])}>Add allowed route</button>
            </details>
            <div>
              <button type="submit" className="btn btn-primary" disabled={working}>Save application profile</button>
            </div>
          </form>
        </section>
      )}

      {apps.length === 0 ? (
        <section className="surface">
          <div className="empty-inline">
            <div className="empty-copy">
              <p className="empty-title">No BYOA applications registered yet</p>
              <p className="muted-sm">
                Register an authorized local or hosted HTTPS application to record workflows without writing target-specific code.
              </p>
            </div>
          </div>
        </section>
      ) : (
        <div className="view-stack">
          {apps.map(({ profile, sessions, executionEnvironment, attendedAvailable }) => {
            const tier = tierMeta[profile.supportTier];
            const opStatus = sessionBadge(sessions.operator);
            const readerStatus = sessions.reader ? sessionBadge(sessions.reader) : undefined;
            const revoked = Boolean(profile.revokedAt);
            const attended = executionEnvironment === 'trusted-attended-https';
            const signInUnavailable = revoked || (attended && !attendedAvailable);

            return (
              <section className="surface" key={profile.id}>
                <div className="surface-header">
                  <div className="exec-title-row">
                    <h2>{profile.displayName}</h2>
                    <span className={`badge tone-${tier.tone}`}>{tier.label}</span>
                    {!revoked && <span className="badge tone-neutral">Profile registered</span>}
                    <span className="badge tone-neutral">{attended ? attendedAvailable ? 'Attended HTTPS fixture' : 'Attended HTTPS unavailable' :
                      executionEnvironment === 'hosted-unavailable' ? 'Hosted execution unavailable' : 'Trusted local execution'}</span>
                    {revoked && <span className="badge tone-danger">Revoked</span>}
                  </div>
                  <span className="muted-sm mono">rev {profile.revision} · {profile.origins[0]}</span>
                </div>
                <div className="surface-body view-stack">
                  <p className="muted-sm">
                    Tenant: <strong>{profile.tenantMarker.expectedTenant}</strong> · {attended ? 'Verified preparation only. Submission disabled.' : tier.desc}
                  </p>
                  <div className="workflow-ext-grid">
                    <div className="workflow-ext-card">
                      <div className="workflow-ext-head">
                        <strong>Operator session ({profile.operatorRole.roleName})</strong>
                        <span className={`badge tone-${opStatus.tone}`}>{opStatus.label}</span>
                      </div>
                      <p className="muted-sm">Sign in manually in a separate Chromium session.</p>
                      <div className="workflow-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={working || signInUnavailable}
                          onClick={() => void act(async () => {
                            await api(`/api/applications/${profile.id}/auth/start`, jsonRequest('POST', { purpose: 'operator' }));
                            setNotice('Operator browser opened. Sign in manually in Chromium, then click "Confirm signed in".');
                          })}
                        >
                          Open manual sign-in
                        </button>
                        {sessions.operator.status === 'authenticating' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={working || signInUnavailable}
                            onClick={() => void act(async () => {
                              await api(`/api/applications/${profile.id}/auth/confirm`, jsonRequest('POST', { purpose: 'operator' }));
                              setNotice('Operator session verified.');
                            })}
                          >
                            Confirm signed in
                          </button>
                        )}
                        {sessions.operator.status !== 'disconnected' && (
                          <button
                            type="button"
                            className="text-btn"
                            disabled={working}
                            onClick={() => void act(async () => {
                              await api(`/api/applications/${profile.id}/auth/disconnect`, jsonRequest('POST', { purpose: 'operator' }));
                            })}
                          >
                            Disconnect
                          </button>
                        )}
                      </div>
                    </div>

                    {profile.readerRole && readerStatus && (
                      <div className="workflow-ext-card">
                        <div className="workflow-ext-head">
                          <strong>Independent reader session ({profile.readerRole.roleName})</strong>
                          <span className={`badge tone-${readerStatus.tone}`}>{readerStatus.label}</span>
                        </div>
                        <p className="muted-sm">Separate read-only context used exclusively for duplicate absence lookup and stored-record readback.</p>
                        <div className="workflow-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={working || signInUnavailable}
                            onClick={() => void act(async () => {
                              await api(`/api/applications/${profile.id}/auth/start`, jsonRequest('POST', { purpose: 'reader' }));
                              setNotice('Reader browser opened. Sign in with the read-only account, then click "Confirm signed in".');
                            })}
                          >
                            Open reader sign-in
                          </button>
                          {sessions.reader?.status === 'authenticating' && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={working || revoked}
                              onClick={() => void act(async () => {
                                await api(`/api/applications/${profile.id}/auth/confirm`, jsonRequest('POST', { purpose: 'reader' }));
                                setNotice('Independent reader session verified.');
                              })}
                            >
                              Confirm signed in
                            </button>
                          )}
                          {sessions.reader && sessions.reader.status !== 'disconnected' && (
                            <button
                              type="button"
                              className="text-btn"
                              disabled={working}
                              onClick={() => void act(async () => {
                                await api(`/api/applications/${profile.id}/auth/disconnect`, jsonRequest('POST', { purpose: 'reader' }));
                              })}
                            >
                              Disconnect
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {!revoked && (
                    <div>
                      <button
                        type="button"
                        className="text-btn"
                        disabled={working}
                        onClick={() => void act(async () => {
                          await api(`/api/applications/${profile.id}/revoke`, jsonRequest('POST', { reason: 'Revoked by operator in Applications view.' }));
                          setNotice(`Revoked ${profile.displayName}. All sessions disconnected and queued work blocked.`);
                        })}
                      >
                        Revoke application profile
                      </button>
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

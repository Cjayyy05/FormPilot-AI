import { useState } from 'react';
import type { WorkflowDraft } from '../authoring-model.ts';
import type { ConsequentialBoundaryContract, VerificationContract } from '../contracts.ts';
import { api, jsonRequest } from './model.ts';

type PickKind = 'element' | 'row' | 'link';
type Pick = (kind: PickKind, set: (selector: string) => void, scope?: string, purpose?: 'operator' | 'reader') => Promise<void>;

function ElementBinding({ label, value, onChange, pick, kind = 'element', scope, purpose }: {
  label: string; value?: string; onChange: (selector: string) => void; pick: Pick;
  kind?: PickKind; scope?: string; purpose?: 'operator' | 'reader';
}) {
  return <div className="workflow-actions">
    <span>{label}{value ? ' · selected' : ''}</span>
    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void pick(kind, onChange, scope, purpose)}>
      {value ? 'Replace' : 'Select'} {label.toLowerCase()}
    </button>
  </div>;
}

const emptyWrite: ConsequentialBoundaryContract = {
  actionName: 'Create record', triggerSelector: '', expectedMethod: 'POST', expectedPathPattern: '',
  payloadFormat: 'form-urlencoded', fieldMappings: {}, allowExtraFields: false, allowRedirectsOnWrite: false,
};

export function ByoaVerificationEditor({ draft, onChange }: {
  draft: WorkflowDraft; onChange: (contract: VerificationContract) => void;
}) {
  const byoa = draft.byoaConfig!;
  const current = draft.verificationContract;
  const [error, setError] = useState('');
  const [picking, setPicking] = useState(false);
  const [fixedName, setFixedName] = useState('');
  const [fixedValue, setFixedValue] = useState('');
  const [invariantName, setInvariantName] = useState('');
  const [invariantValue, setInvariantValue] = useState('');
  const fields = byoa.controls;
  const keys = current?.businessKeyFields ?? [fields[0]!.key];
  const lookup = current?.duplicateLookup;
  const detail = current?.detailVerification;
  const write = current?.consequentialBoundary;
  const change = (patch: Partial<VerificationContract>) => onChange({
    schemaVersion: 1, mode: 'preparation-only', businessKeyFields: keys, preparedEvidenceMode: 'held-request',
    ...current, ...patch,
  });
  const setWrite = (patch: Partial<ConsequentialBoundaryContract>) =>
    change({ consequentialBoundary: { ...emptyWrite, ...write, ...patch, allowRedirectsOnWrite: false } });
  const setLookup = (patch: Partial<NonNullable<typeof lookup>>) => change({ duplicateLookup: {
    routeId: 'lookup', searchPath: '', businessKeyFields: keys, resultRowSelector: '',
    maxPages: 3, idLinkSelector: '', idPattern: '', completenessMode: 'exact-filter',
    ...lookup, ...patch,
  } });
  const setDetail = (patch: Partial<NonNullable<typeof detail>>) => change({
    detailVerification: { detailPathTemplate: '', fields: [], ...detail, ...patch },
  });
  const pick: Pick = async (kind, set, scope, purpose = 'reader') => {
    if (picking) return;
    setError('');
    setPicking(true);
    try {
      const result = await api<{ selector: string }>(`/api/applications/${draft.applicationProfileId}/pick-element`,
        jsonRequest('POST', { kind, scope, purpose }));
      set(result.selector);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Selection could not be completed.');
    } finally {
      setPicking(false);
    }
  };
  return <div className="view-stack">
    <label className="field">Requested workflow mode<select value={current?.assurance?.level ?? current?.mode ?? 'preparation-only'} onChange={e => {
      const value = e.target.value;
      const level = value === '1' ? 1 : value === '2' ? 2 : undefined;
      change({ assurance: level ? { version: 1, level } : undefined,
        mode: value === 'verified-submission' || level === 2 ? 'verified-submission' : 'preparation-only' });
    }}>
      <option value="preparation-only">Preparation only</option>
      {!current?.assurance &&
        <option value="verified-submission">Legacy submission qualification</option>}
      <option value="1">Level 1 · Verified preparation</option>
      <option value="2">Level 2 · Verified normal submission</option>
      {current?.assurance?.level === 3 && <option value="3">Level 3 · Attempt-correlated recovery</option>}
    </select></label>
    {picking && <p role="status">Select the element in Chromium. Press Escape to cancel.</p>}
    {error && <p role="alert" className="field-error">{error}</p>}
    <fieldset disabled={picking} className="view-stack">
      <legend>Held create request</legend>
      <button type="button" className="text-btn" onClick={() => setWrite({})} disabled={!!write}>Configure held action</button>
      {write && <>
        <div className="field-grid">
          <label className="field">Action name<input value={write.actionName} onChange={e => setWrite({ actionName: e.target.value })} /></label>
          <label className="field">Request path<input value={write.expectedPathPattern} onChange={e => setWrite({ expectedPathPattern: e.target.value })} /></label>
          <label className="field">Request method<select value={write.expectedMethod} onChange={e => setWrite({ expectedMethod: e.target.value === 'PUT' ? 'PUT' : 'POST' })}>
            <option>POST</option><option>PUT</option></select></label>
          <label className="field">Payload format<select value={write.payloadFormat} onChange={e =>
            setWrite({ payloadFormat: e.target.value as ConsequentialBoundaryContract['payloadFormat'] })}>
            <option value="form-urlencoded">Form fields</option><option value="multipart-form">Multipart form</option><option value="json">Flat JSON</option>
          </select></label>
        </div>
        <ElementBinding label="Create control" value={write.triggerSelector} onChange={triggerSelector => setWrite({ triggerSelector })} pick={pick} purpose="operator" />
        {fields.map(field => <label key={field.key} className="field">{field.label} request field
          <input value={Object.keys(write.fieldMappings).find(key => write.fieldMappings[key] === field.key) ?? ''}
            onChange={e => {
              const fieldMappings = Object.fromEntries(Object.entries(write.fieldMappings).filter(([, key]) => key !== field.key));
              if (e.target.value) fieldMappings[e.target.value] = field.key;
              setWrite({ fieldMappings });
            }} />
        </label>)}
        {fields.filter(field => field.controlType === 'checkbox').map(field => {
          const key = Object.keys(write.fieldMappings).find(item => write.fieldMappings[item] === field.key);
          return key && <label className="checkbox-row" key={field.key}><input type="checkbox"
            checked={write.booleanPayloadFields?.includes(key) ?? false}
            onChange={e => setWrite({booleanPayloadFields:e.target.checked ? [...(write.booleanPayloadFields ?? []),key]
              : write.booleanPayloadFields?.filter(item => item !== key)})} /> Send {field.label} as 1 or 0</label>;
        })}
        <label className="field">Permitted transient field names<input
          value={write.allowedEphemeralFields?.join(', ') ?? ''}
          onChange={e => setWrite({ allowedEphemeralFields: e.target.value.split(',').map(key => key.trimStart()) })} /></label>
        <details>
          <summary>Fixed request values</summary>
          {Object.entries(write.fixedPayloadFields ?? {}).map(([key, value]) => <div className="workflow-actions" key={key}>
            <span>{key} = {value || '(empty)'}</span>
            <button type="button" className="text-btn" onClick={() =>
              setWrite({ fixedPayloadFields: Object.fromEntries(Object.entries(write.fixedPayloadFields ?? {}).filter(([item]) => item !== key)) })}>Remove {key}</button>
          </div>)}
          <div className="field-grid">
            <label className="field">Request field name<input value={fixedName} onChange={e => setFixedName(e.target.value)} /></label>
            <label className="field">Expected fixed value<input value={fixedValue} onChange={e => setFixedValue(e.target.value)} /></label>
          </div>
          <button type="button" className="btn btn-secondary" disabled={!fixedName.trim()} onClick={() => {
            setWrite({ fixedPayloadFields: { ...write.fixedPayloadFields, [fixedName.trim()]: fixedValue } });
            setFixedName(''); setFixedValue('');
          }}>Set fixed value</button>
        </details>
      </>}
    </fieldset>
    <details>
      <summary>Exact duplicate lookup</summary>
      <fieldset disabled={picking} className="view-stack">
        <legend>Reader search</legend>
        <label className="field">Business key field<select value={keys[0]} onChange={e => {
          const next = [e.target.value];
          change({ businessKeyFields: next, duplicateLookup: lookup ? { ...lookup, businessKeyFields: next, resultKeyFields: undefined } : undefined });
        }}>{fields.map(field => <option key={field.key} value={field.key}>{field.label}</option>)}</select></label>
        <label className="field">Search page path<input value={lookup?.searchPath ?? ''} onChange={e => setLookup({ searchPath: e.target.value })} /></label>
        <label className="field">Search query parameter<input value={lookup?.queryParamName ?? ''} onChange={e => setLookup({ queryParamName: e.target.value || undefined })} /></label>
        <label className="checkbox-row"><input type="checkbox" checked={!!lookup?.asyncSearch} onChange={e =>
          setLookup({asyncSearch:e.target.checked ? {requestPath:'',filterParameter:'',filterField:'',resultArrayPath:''} : undefined})} />
          Wait for the browser search response</label>
        {lookup?.asyncSearch && <><div className="field-grid">
          {([
            ['requestPath','Browser search request path'], ['filterParameter','Exact filter parameter'],
            ['filterField','Exact filter field'], ['filterScope','Exact filter scope'], ['resultArrayPath','Result array in response'],
            ['emptyArrayPath','Alternate empty array in response'],
          ] as const).map(([key,label]) => <label className="field" key={key}>{label}<input
            value={lookup.asyncSearch![key] ?? ''}
            onChange={e => setLookup({asyncSearch:{...lookup.asyncSearch!,[key]:e.target.value ||
              (key === 'filterScope' || key === 'emptyArrayPath' ? undefined : '')}})} /></label>)}
        </div>
          <label className="checkbox-row"><input type="checkbox" checked={lookup.asyncSearch.emptyStateShowsZero ?? false}
            onChange={e => setLookup({asyncSearch:{...lookup.asyncSearch!,emptyStateShowsZero:e.target.checked ? true : undefined}})} />
            Use the exact visible no-results message when the zero total is hidden</label>
        </>}
        <ElementBinding label="Result row" value={lookup?.resultRowSelector} onChange={resultRowSelector => setLookup({ resultRowSelector, resultKeyFields: undefined, idLinkSelector: '' })} kind="row" pick={pick} />
        {lookup?.resultRowSelector && <>
          <ElementBinding label="Business key in the row" scope={lookup.resultRowSelector} value={lookup.resultKeyFields?.[0]?.selector}
            onChange={selector => setLookup({ resultKeyFields: [{ fieldKey: keys[0]!, selector, normalization: lookup.resultKeyFields?.[0]?.normalization ?? 'trim' }] })} pick={pick} />
          {lookup.resultKeyFields?.[0] && <label className="field">Key comparison<select value={lookup.resultKeyFields[0].normalization} onChange={e =>
            setLookup({ resultKeyFields: [{ ...lookup.resultKeyFields![0]!, normalization: e.target.value === 'lowercase' ? 'lowercase' : 'trim' }] })}>
            <option value="trim">Exact after trimming</option><option value="lowercase">Exact ignoring letter case</option>
          </select></label>}
          <ElementBinding label="Record link in the row" scope={lookup.resultRowSelector} value={lookup.idLinkSelector}
            onChange={idLinkSelector => setLookup({ idLinkSelector })} kind="link" pick={pick} />
        </>}
        <label className="field">Link path before the record ID<input
          defaultValue={lookup?.idPattern?.replace(/\\(.)/g, '$1').split('(')[0] ?? ''}
          onChange={e => setLookup({ idPattern: e.target.value ? e.target.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^/?#&]+)(?=$|[/?#&])' : '' })} /></label>
        <ElementBinding label="Completed result marker" value={lookup?.resultReadySelector} onChange={resultReadySelector => setLookup({ resultReadySelector })} pick={pick} />
        <ElementBinding label="Result total" value={lookup?.totalCountSelector} onChange={totalCountSelector => setLookup({ totalCountSelector })} pick={pick} />
        <ElementBinding label="Empty result marker" value={lookup?.emptyStateSelector} onChange={emptyStateSelector => setLookup({ emptyStateSelector })} pick={pick} />
        <label className="field">Exact empty result text<input value={lookup?.emptyStateText ?? ''} onChange={e =>
          setLookup({ emptyStateText: e.target.value || undefined })} /></label>
        <ElementBinding label="Next page control" value={lookup?.paginationNextSelector} onChange={paginationNextSelector => setLookup({ paginationNextSelector })} pick={pick} />
        <details>
          <summary>Result selectors</summary>
          <div className="field-grid">
            {([
              ['resultRowSelector','Exact result row selector'], ['resultReadySelector','Exact completed result selector'],
              ['totalCountSelector','Exact count selector'], ['loadingSelector','Loading selector'], ['errorSelector','Search error selector'],
              ['emptyStateSelector','Exact empty state selector'], ['idLinkSelector','Exact record link selector'],
            ] as const).map(([key,label]) => <label className="field" key={key}>{label}<input value={lookup?.[key] ?? ''}
              onChange={e => setLookup({[key]:e.target.value})} /></label>)}
            <label className="field">Exact row key selector<input value={lookup?.resultKeyFields?.[0]?.selector ?? ''}
              onChange={e => setLookup({resultKeyFields:[{fieldKey:keys[0]!,selector:e.target.value,normalization:'trim'}]})} /></label>
          </div>
        </details>
      </fieldset>
    </details>
    <details>
      <summary>Independent record detail</summary>
      <fieldset disabled={picking} className="view-stack">
        <legend>Reader detail</legend>
        <label className="field">Detail path with {'{id}'}<input value={detail?.detailPathTemplate ?? ''} onChange={e => setDetail({ detailPathTemplate: e.target.value })} /></label>
        <label className="checkbox-row"><input type="checkbox" checked={detail?.idFromExactDetailUrl ?? false} onChange={e =>
          setDetail({ idFromExactDetailUrl: e.target.checked ? true : undefined })} /> Verify the stable ID in the exact detail URL</label>
        <ElementBinding label="Stored record ID" value={detail?.idLandmarkSelector} onChange={idLandmarkSelector => setDetail({ idLandmarkSelector })} pick={pick} />
        {fields.map(field => {
          const binding = detail?.fields.find(item => item.fieldKey === field.key);
          return <div className="view-stack" key={field.key}>
            <ElementBinding label={`Stored ${field.label}`} value={binding?.selector} onChange={selector =>
              setDetail({ fields: [...(detail?.fields ?? []).filter(item => item.fieldKey !== field.key), { ...binding, fieldKey: field.key, selector }] })} pick={pick} />
            <label className="field">Exact stored {field.label} selector<input value={binding?.selector ?? ''} onChange={e =>
              setDetail({fields:[...(detail?.fields ?? []).filter(item => item.fieldKey !== field.key),
                {...binding,fieldKey:field.key,selector:e.target.value}]})} /></label>
            {binding && <label className="checkbox-row">
              <input type="checkbox" checked={binding.textMode === 'direct'} onChange={e =>
                setDetail({ fields: detail!.fields.map(item => item.fieldKey === field.key ? { ...item, textMode: e.target.checked ? 'direct' : undefined } : item) })} />
              Use only text directly in {field.label}
            </label>}
            {binding && field.controlType === 'checkbox' && <>
              <label className="checkbox-row"><input type="checkbox" checked={!!binding.booleanDisplay}
                onChange={e => setDetail({fields:detail!.fields.map(item => item.fieldKey === field.key ? {...item,
                  booleanDisplay:e.target.checked ? {attribute:'',checked:'',unchecked:''} : undefined} : item)})} />
                Read {field.label} from a reviewed display attribute</label>
              {binding.booleanDisplay && <div className="field-grid">
                {([['attribute','Stored checkbox attribute'],['checked','Exact checked attribute value'],
                  ['unchecked','Exact unchecked attribute value']] as const).map(([key,label]) => <label className="field" key={key}>{label}
                  <input value={binding.booleanDisplay![key]} onChange={e => setDetail({fields:detail!.fields.map(item =>
                    item.fieldKey === field.key ? {...item,booleanDisplay:{...binding.booleanDisplay!,[key]:e.target.value}} : item)})} />
                </label>)}
              </div>}
            </>}
          </div>;
        })}
        <details>
          <summary>Required record conditions</summary>
          {detail?.invariants?.map((condition, index) => <div className="workflow-actions" key={index}>
            <span>{condition.label} equals {condition.expectedText}</span>
            <label className="checkbox-row"><input type="checkbox" checked={condition.fromValue ?? false} onChange={e =>
              setDetail({invariants:detail.invariants?.map((item,i) => i === index ? {...item,fromValue:e.target.checked ? true : undefined} : item)})} /> Read control value</label>
            <button type="button" className="text-btn" onClick={() =>
              setDetail({ invariants: detail.invariants?.filter((_, i) => i !== index) })}>Remove {condition.label}</button>
          </div>)}
          <div className="field-grid">
            <label className="field">Condition name<input value={invariantName} onChange={e => setInvariantName(e.target.value)} /></label>
            <label className="field">Exact stored value<input value={invariantValue} onChange={e => setInvariantValue(e.target.value)} /></label>
          </div>
          <button type="button" className="btn btn-secondary" disabled={!invariantName.trim() || !invariantValue.trim()}
            onClick={() => void pick('element', selector => {
              setDetail({ invariants: [...(detail?.invariants ?? []), { label: invariantName.trim(), selector, expectedText: invariantValue.trim() }] });
              setInvariantName(''); setInvariantValue('');
            })}>Select required condition</button>
        </details>
      </fieldset>
    </details>
  </div>;
}

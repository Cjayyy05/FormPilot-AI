import { z } from 'zod';
import { assetCatalog, assetWorkflow } from './workflows.ts';
import type { AssetInput } from './workflows.ts';

export const snipeOrigin = 'http://127.0.0.1:8187';
export const snipeInstance = 'FormPilot isolated asset lab';
export const assetWorkflowKey = `${assetWorkflow.id}:${assetWorkflow.version}`;
const code = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const assetInputSchema = z.strictObject({
  assetTag: code, serial: code, assetName: z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  company: z.literal(assetCatalog.company.name), model: z.literal(assetCatalog.model.name), status: z.literal(assetCatalog.status.name),
});
export type AssetDraft = { id: string; version: number; hash: string; payload: AssetInput };
export type SnipeConfig = { operatorPassword: string; readToken: string };

const entry = z.object({ id: z.int().positive(), name: z.string() });
const readSchema = z.object({
  id: z.int().positive(), asset_tag: z.string(), serial: z.string(), name: z.string(),
  company: entry, model: entry, status_label: entry, assigned_to: z.unknown(),
});
export type AssetReader = (path: string) => Promise<unknown>;
const cleanTag = (tag: string) => tag.toUpperCase();
function record(raw: unknown) {
  const data = raw && typeof raw === 'object' && 'payload' in raw ? raw.payload : raw;
  return readSchema.parse(data);
}
export function matchesAsset(raw: unknown, input: AssetInput, id: number) {
  const actual = record(raw);
  return actual.id === id && actual.asset_tag === input.assetTag && actual.serial === input.serial && actual.name === input.assetName &&
    actual.company.id === assetCatalog.company.id && actual.company.name === input.company &&
    actual.model.id === assetCatalog.model.id && actual.model.name === input.model &&
    actual.status_label.id === assetCatalog.status.id && actual.status_label.name === input.status && actual.assigned_to === null;
}

export const tagRoute = (tag: string) => `/bytag/${encodeURIComponent(tag)}`;
export type Reconciliation =
  | { kind: 'confirmed'; id: number }
  | { kind: 'absent' | 'ambiguous' | 'unverifiable' };

function assetFields(actual: ReturnType<typeof record>) {
  return { assetTag: actual.asset_tag, serial: actual.serial, assetName: actual.name, company: actual.company.name,
    companyId: actual.company.id, model: actual.model.name, modelId: actual.model.id, status: actual.status_label.name,
    statusId: actual.status_label.id, unassigned: actual.assigned_to === null };
}

export const assetReadbackRequirements = { companyId: String(assetCatalog.company.id), modelId: String(assetCatalog.model.id),
  statusId: String(assetCatalog.status.id), unassigned: 'true' };

export async function inspectAsset(read: AssetReader, id: number) {
  const actual = record(await read(`/${id}`));
  if (actual.id !== id || actual.company.id !== assetCatalog.company.id || actual.company.name !== assetCatalog.company.name) {
    throw new Error('Stored asset identity or company could not be verified.');
  }
  return assetFields(actual);
}

export async function reconcileAsset(read: AssetReader, input: AssetInput,
  observe?: (id: number, fields: ReturnType<typeof assetFields>) => void): Promise<Reconciliation> {
  try {
    const byTag = await read(tagRoute(input.assetTag));
    if (byTag === undefined) return { kind: 'absent' };
    const { id } = record(byTag);
    const list = z.object({ total: z.int().nonnegative(), rows: z.array(z.object({ id: z.int().positive(), asset_tag: z.string() })) })
      .parse(await read(`?limit=50&search=${encodeURIComponent(input.assetTag)}`));
    const matches = list.rows.filter(row => cleanTag(row.asset_tag) === cleanTag(input.assetTag));
    if (matches.length > 1) return { kind: 'ambiguous' };
    if (list.total !== list.rows.length || matches.length !== 1 || matches[0].id !== id) return { kind: 'unverifiable' };
    const byId = await read(`/${id}`);
    const actual = record(byId);
    if (actual.id !== id || actual.asset_tag !== record(byTag).asset_tag || actual.company.id !== assetCatalog.company.id ||
      actual.company.name !== assetCatalog.company.name) return { kind: 'unverifiable' };
    observe?.(id, assetFields(actual));
    if (!matchesAsset(byTag, input, id) || !matchesAsset(byId, input, id)) return { kind: 'unverifiable' };
    return { kind: 'confirmed', id };
  } catch { return { kind: 'unverifiable' }; }
}

const submission = (input: AssetInput): Record<string, string> => ({
  'asset_tags[1]': input.assetTag, 'serials[1]': input.serial, name: input.assetName,
  company_id: String(assetCatalog.company.id), model_id: String(assetCatalog.model.id), status_id: String(assetCatalog.status.id),
});
const emptyFields = new Set(['assigned_user', 'assigned_location', 'assigned_asset', 'notes', 'location_id', 'rtd_location_id',
  'warranty_months', 'expected_checkin', 'next_audit_date', 'order_number', 'purchase_date', 'asset_eol_date', 'supplier_id', 'purchase_cost']);
export function matchesSubmission(fields: FormData, input: AssetInput) {
  const expected = submission(input);
  return Object.entries(expected).every(([key, value]) => fields.getAll(key).length === 1 && fields.get(key) === value) &&
    [...fields].every(([key, value]) => {
      if (Object.hasOwn(expected, key)) return true;
      if (emptyFields.has(key)) return value === '';
      if (key === 'image') return value instanceof File && value.size === 0;
      if (key === '_token') return typeof value === 'string' && value.length > 0 && fields.getAll(key).length === 1;
      if (key === 'checkout_to_type') return value === 'user';
      if (key === 'redirect_option') return typeof value === 'string' && ['', 'back', 'index', 'item', 'other'].includes(value);
      if (key === 'byod' || key === 'requestable') return value === '0' || value === '';
      return false;
    });
}

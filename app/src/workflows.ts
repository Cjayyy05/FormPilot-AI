import type { ByoaWorkflowConfig, SemanticPolicyConfig, VerificationContract } from './contracts.ts';

export type InputFieldType = 'text' | 'identifier' | 'number' | 'decimal' | 'date' | 'boolean' | 'choice';
export type InputField = {
  key: string;
  label: string;
  type: InputFieldType;
  required: boolean;
  options?: readonly string[];
  defaultValue?: string;
  maxLength?: number;
};

export type Binding = { input: string; optional?: true } | { fixed: string };
export type Action = (
  | { op: 'open' | 'prepare' | 'advance' | 'disclose'; screen: string }
  | { op: 'fill' | 'choose' | 'check' | 'uncheck'; control: string; value: Binding; review?: { candidates: string[]; fixed?: string } }
  | { op: 'verify' | 'approval'; screen: string }
) & { label?: string; recordedAt?: number };

export type Workflow = {
  id: string;
  version: number;
  name: string;
  description: string;
  target: string;
  targetName: string;
  inputSource: string;
  fields: readonly InputField[];
  actions: readonly Action[];
  approval: 'individual';
  verification: string;
  semanticPolicy?: SemanticPolicyConfig;
  applicationProfileId?: string;
  applicationProfileRevision?: number;
  byoaConfig?: ByoaWorkflowConfig;
  verificationContract?: VerificationContract;
};

export const invoiceScreens = {
  supplier: { fields: ['supplier', 'invoiceNumber', 'invoiceDate'], next: 'financial', caption: 'Continue to financial information' },
  financial: { fields: ['currency', 'total'], next: 'review', caption: 'Review invoice draft' },
} as const;
export type InvoiceScreen = keyof typeof invoiceScreens;
const invoiceActions: Action[] = [{ op: 'open', screen: 'supplier' }];
for (const screen of ['supplier', 'financial'] as const) {
  invoiceActions.push({ op: 'prepare', screen });
  for (const control of invoiceScreens[screen].fields) invoiceActions.push({ op: 'fill', control, value: { input: control } });
  invoiceActions.push({ op: 'advance', screen });
}
export const invoiceWorkflow = {
  id: 'supplier-invoice', version: 1, name: 'Supplier Invoice Entry', target: 'simulated-erp',
  targetName: 'Local Simulated ERP · DOM', inputSource: 'Invoice PDF',
  description: 'Review and enter a supplier invoice in the simulated ERP.',
  fields: [
    { key: 'supplier', label: 'Supplier name', type: 'text', required: true },
    { key: 'invoiceNumber', label: 'Invoice reference', type: 'text', required: true },
    { key: 'invoiceDate', label: 'Invoice date', type: 'date', required: true },
    { key: 'currency', label: 'Currency', type: 'choice', required: true },
    { key: 'total', label: 'Total payable', type: 'decimal', required: true },
  ],
  actions: invoiceActions, approval: 'individual', verification: 'Canonical draft and fresh mock ERP record',
} satisfies Workflow;

export const visualWorkflow = {
  ...invoiceWorkflow, version: 2, target: 'simulated-canvas', targetName: 'Local Accounts Payable Desktop · Visual',
  actions: [], verification: 'Canonical draft and fresh simulated canvas record',
} satisfies Workflow;

export const assetCatalog = {
  company: { id: 1, name: 'FormPilot Synthetic', field: 'company_id', control: 'company_id_select' },
  model: { id: 1, name: 'FP Synthetic Laptop', rendered: 'FP Synthetic Equipment - FP Synthetic Laptop (#FP-LAB-01)', field: 'model_id', control: 'model_select_id' },
  status: { id: 4, name: 'FP Ready', field: 'status_id', control: 'status_select_id' },
} as const;
export type AssetInput = Record<'assetTag' | 'serial' | 'assetName' | keyof typeof assetCatalog, string>;
const assetFields = [
  { key: 'assetTag', label: 'Asset tag', type: 'text', required: true },
  { key: 'serial', label: 'Serial number', type: 'text', required: true },
  { key: 'assetName', label: 'Asset name', type: 'text', required: true },
  { key: 'company', label: 'Company', type: 'choice', required: true, options: [assetCatalog.company.name] },
  { key: 'model', label: 'Model', type: 'choice', required: true, options: [assetCatalog.model.name] },
  { key: 'status', label: 'Status', type: 'choice', required: true, options: [assetCatalog.status.name] },
] as const satisfies readonly InputField[];
export const assetWorkflow = {
  id: 'it-asset-registration', version: 1, name: 'IT Asset Registration',
  target: 'snipe-it', targetName: 'Snipe-IT · Third-party application', inputSource: 'Manual input',
  description: 'Register one unassigned asset in the qualified Snipe-IT instance.',
  fields: assetFields,
  actions: [
    { op: 'open', screen: 'asset-create' },
    ...assetFields.map(({ key, type }): Action => ({ op: type === 'choice' ? 'choose' : 'fill', control: key, value: { input: key } })),
  ],
  approval: 'individual', verification: 'Independent Snipe-IT record by ID and asset tag',
} satisfies Workflow;

export const leadFields = [
  { key: 'firstName', label: 'First name', meaning: 'Given name of the person making the inquiry.', aliases: ['Given name'] },
  { key: 'lastName', label: 'Last name', meaning: 'Family name of the person making the inquiry.', aliases: ['Surname', 'Family name'] },
  { key: 'accountName', label: 'Company name', meaning: 'Organization represented by the prospective customer.', aliases: ['Account Name','Organization'] },
  { key: 'emailAddress', label: 'Email', meaning: 'Contact email address for the prospect.', aliases: ['Email address'] },
  { key: 'phoneNumber', label: 'Phone', meaning: 'North American contact number including +1 and ten digits.', aliases: ['Phone number'] },
  { key: 'description', label: 'Description', meaning: 'Customer inquiry or requirements as stated.', aliases: ['Requirements','Inquiry'] },
].map(field=>({...field, type: 'text' as const, required: true}));
export const leadWorkflow: Workflow = {
  id: 'lead-registration', version: 1, name: 'Customer lead registration', target: 'espocrm', targetName: 'EspoCRM',
  description: 'Prepare one new synthetic lead.', fields: leadFields.map(({key,label,type,required})=>({key,label,type,required})), inputSource: 'Structured input', approval: 'individual',
  verification: 'Compare the complete unsent lead request, then read the stored lead by business identity and ID.',
  actions: [{op:'open',screen:'lead-create'}, ...leadFields.map((f): Action=>({op:'fill',control:f.key,value:{input:f.key}}))],
};
export type WorkflowRef = Pick<Workflow, 'id' | 'version' | 'name' | 'target' | 'targetName' | 'inputSource'>;
export function workflowRef({ id, version, name, target, targetName, inputSource }: Workflow): WorkflowRef {
  return { id, version, name, target, targetName, inputSource };
}

export const workflowKey = (workflow: Pick<Workflow, 'id' | 'version'>) => `${workflow.id}:${workflow.version}`;

type FieldAccess = {
  write(value: string): Promise<unknown>;
  read(): Promise<string>;
  normalize?(value: string): string;
  matches?(observed: string, expected: string): boolean;
  report?(matches: boolean): void;
};
type ActionPort = {
  open?(screen: string): Promise<void>;
  prepare?(screen: string): Promise<void>;
  advance?(screen: string): Promise<void>;
  disclose?(screen: string): Promise<void>;
  verify?(screen: string): Promise<void>;
  approval?(screen: string): Promise<void>;
  field?(control: string, operation: 'fill' | 'choose' | 'check' | 'uncheck'): Promise<FieldAccess>;
};

export async function executeActions(actions: readonly Action[], input: Readonly<Record<string, string>>, port: ActionPort) {
  if (!actions.length || actions.length > 40) throw new Error('Workflow has an unsupported number of steps.');
  for (const action of actions) {
    if (action.op === 'open' || action.op === 'prepare' || action.op === 'advance' || action.op === 'disclose' || action.op === 'verify' || action.op === 'approval') {
      const navigate = port[action.op];
      if (!navigate) throw new Error('Target does not support this workflow navigation.');
      await navigate(action.screen);
      continue;
    }
    if ((action.op !== 'fill' && action.op !== 'choose' && action.op !== 'check' && action.op !== 'uncheck') || !port.field) throw new Error('Unsupported workflow action.');
    const binding = action.value;
    const expected = 'input' in binding
      ? (Object.hasOwn(input, binding.input) ? input[binding.input] : undefined)
      : binding.fixed;
    if (expected === undefined && 'input' in binding && binding.optional) continue;
    if (typeof expected !== 'string') throw new Error('Workflow input binding is missing.');
    const field = await port.field(action.control, action.op);
    const value = field.normalize ? field.normalize(expected) : expected;
    await field.write(value);
    const observed = await field.read();
    const matches = field.matches ? field.matches(observed, value) : observed === value;
    field.report?.(matches);
    if (!matches) throw new Error(`Browser readback failed for ${action.control}.`);
  }
}

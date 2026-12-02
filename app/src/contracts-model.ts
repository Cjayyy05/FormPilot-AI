import type { InputField } from './workflows.ts';

export const CONTRACT_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_POLICY_VERSION = 1 as const;

export const supportTiers = [
  'draft-only',
  'preparation-only',
  'verified-submission-eligible',
] as const;
export type SupportTier = (typeof supportTiers)[number];

export const deploymentModes = ['loopback-lab', 'hosted-https'] as const;
export type DeploymentMode = (typeof deploymentModes)[number];

export const requestClasses = [
  'static-resource',
  'auth',
  'read-navigation',
  'read-query',
  'transient-prepare',
  'consequential-write',
] as const;
export type RequestClass = (typeof requestClasses)[number];

export const semanticRoles = [
  'textbox',
  'textarea',
  'spinbutton',
  'combobox',
  'checkbox',
  'date',
] as const;
export type SemanticRole = (typeof semanticRoles)[number];

export const semanticControlTypes = [
  'text',
  'textarea',
  'number',
  'date',
  'select',
  'checkbox',
  'email',
  'tel',
] as const;
export type SemanticControlType = (typeof semanticControlTypes)[number];

export const unitDimensions = [
  'mass',
  'length',
  'volume',
  'count',
  'time',
  'area',
  'percentage',
  'other',
] as const;
export type UnitDimension = (typeof unitDimensions)[number];

export const dateRoles = [
  'issue',
  'billing',
  'due',
  'payment',
  'delivery',
  'created',
  'generic',
] as const;
export type DateRole = (typeof dateRoles)[number];

export const dateInputFormats = [
  'ISO',
  'YYYY-MM-DD',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'native-date',
] as const;
export type DateInputFormat = (typeof dateInputFormats)[number];

export const requiredEvidenceKinds = [
  'label',
  'currency',
  'unit',
  'dateFormat',
  'group',
  'options',
] as const;
export type RequiredEvidenceKind = (typeof requiredEvidenceKinds)[number];

export type CurrencyConstraint = {
  code: string;
  precision: number;
  allowSymbolOnly?: boolean;
  linkedCurrencyControl?: string;
};

export type UnitConstraint = {
  code: string;
  dimension: UnitDimension;
  allowedRepresentations?: string[];
};

export type DateConstraint = {
  role: DateRole;
  inputFormat: DateInputFormat;
  nativeIso?: boolean;
};

export type NumericConstraint = {
  decimalSeparator: '.' | ',';
  groupSeparator?: ',' | '.' | ' ' | '';
  precision?: number;
  locale?: string;
  min?: number;
  max?: number;
};

export type OptionSemantic = {
  value: string;
  label: string;
  aliases?: string[];
  meaning?: string;
};

export type CheckboxSemantic = {
  checkedMeaning: string;
  uncheckedMeaning: string;
  requireExplicitState: boolean;
};

export type GroupContextConstraint = {
  requiredGroup?: string;
  allowedGroups?: string[];
  forbiddenGroups?: string[];
  pageLandmark?: string;
};

export type SemanticFieldContract = {
  fieldKey: string;
  businessName: string;
  meaning: string;
  expectedRole: SemanticRole;
  expectedControlType: SemanticControlType;
  bindingKind: 'document' | 'manual' | 'fixed';
  authorizedAliases: string[];
  forbiddenConcepts?: string[];
  currency?: CurrencyConstraint;
  unit?: UnitConstraint;
  dateContract?: DateConstraint;
  numericContract?: NumericConstraint;
  allowedValues?: string[];
  optionSemantics?: OptionSemantic[];
  checkboxSemantics?: CheckboxSemantic;
  groupContext?: GroupContextConstraint;
  requiredEvidence?: RequiredEvidenceKind[];
  locale?: string;
};

export type SemanticPolicyConfig = {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  policyVersion: typeof SEMANTIC_POLICY_VERSION;
  enabled: boolean;
  defaultLocale?: string;
  fields: SemanticFieldContract[];
};

export type WorkflowProtectionStatus = 'legacy-unprotected' | 'semantic-protected';

export type ByoaControlSpec = {
  key: string;
  label: string;
  controlType: 'text' | 'textarea' | 'select' | 'checkbox' | 'date' | 'number' | 'email' | 'tel';
  selector: string;
  pageId: string;
  ids?: string[];
  names?: string[];
  aliases?: string[];
  options?: { value: string; label: string }[];
  required?: boolean;
};

export type ByoaDisclosureSpec = {
  id: string;
  label: string;
  pageId: string;
  selector: string;
  expandedIndicatorSelector?: string;
};

export type ByoaWorkflowConfig = {
  recordType: string;
  startPageId: string;
  startPath: string;
  formSelector: string;
  candidateScopeSelector?: string;
  controls: ByoaControlSpec[];
  disclosures?: ByoaDisclosureSpec[];
};

export function workflowProtectionStatus(
  semanticPolicy?: SemanticPolicyConfig,
): WorkflowProtectionStatus {
  if (semanticPolicy?.enabled && semanticPolicy.fields.length > 0) {
    return 'semantic-protected';
  }
  return 'legacy-unprotected';
}

export function defaultSemanticContractForControl(
  target: string,
  field: InputField,
  bindingKind: 'document' | 'manual' | 'fixed' = 'document',
): SemanticFieldContract {
  const key = field.key;
  if (target === 'simulated-erp') {
    switch (key) {
      case 'supplier':
        return {
          fieldKey: 'supplier',
          businessName: 'Supplier Name',
          meaning: 'Legal or trading name of the vendor/supplier issuing the invoice.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Supplier', 'Vendor Name', 'Vendor', 'Creditor'],
          forbiddenConcepts: ['Buyer', 'Customer', 'Recipient', 'Approver', 'Ship To'],
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'], forbiddenGroups: ['Buyer details', 'Shipping'] },
          requiredEvidence: ['label'],
        };
      case 'invoiceNumber':
        return {
          fieldKey: 'invoiceNumber',
          businessName: 'Invoice Number',
          meaning: 'Supplier-assigned invoice reference or billing number (not purchase order).',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Invoice No', 'Invoice Reference', 'Invoice ID', 'Bill Reference'],
          forbiddenConcepts: ['Purchase Order', 'PO Number', 'Delivery Order', 'Receipt Number', 'Account Number'],
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'] },
          requiredEvidence: ['label'],
        };
      case 'invoiceDate':
        return {
          fieldKey: 'invoiceDate',
          businessName: 'Invoice Date',
          meaning: 'Date the supplier issued the invoice (distinct from due date or payment date).',
          expectedRole: 'date',
          expectedControlType: 'date',
          bindingKind,
          authorizedAliases: ['Invoice Issue Date', 'Date of Invoice', 'Issued On', 'Billing Date'],
          forbiddenConcepts: ['Due Date', 'Payment Date', 'Delivery Date', 'Posting Date', 'Received Date'],
          dateContract: { role: 'issue', inputFormat: 'native-date', nativeIso: true },
          groupContext: { allowedGroups: ['Invoice details', 'Vendor details', 'Supplier details'] },
          requiredEvidence: ['label'],
        };
      case 'currency':
        return {
          fieldKey: 'currency',
          businessName: 'Currency',
          meaning: 'Three-letter ISO 4217 currency code for the invoice payable amount.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Currency Code', 'Invoice Currency'],
          forbiddenConcepts: ['Country', 'Language', 'Tax Code', 'Exchange Rate'],
          groupContext: { allowedGroups: ['Amounts and currency', 'Amounts', 'Totals'] },
          requiredEvidence: ['label'],
        };
      case 'total':
        return {
          fieldKey: 'total',
          businessName: 'Total Amount',
          meaning: 'Final gross total payable on the invoice including applicable tax.',
          expectedRole: 'spinbutton',
          expectedControlType: 'number',
          bindingKind,
          authorizedAliases: ['Invoice Total', 'Grand Total', 'Amount Due', 'Amount Payable', 'Total Payable'],
          forbiddenConcepts: ['Tax Amount', 'VAT', 'GST', 'Subtotal', 'Net Amount', 'Discount', 'Shipping', 'Deposit', 'Credit'],
          currency: { code: 'MYR', precision: 2, linkedCurrencyControl: 'currency' },
          numericContract: { decimalSeparator: '.', groupSeparator: ',', precision: 2, locale: 'en-MY' },
          groupContext: { allowedGroups: ['Amounts and currency', 'Amounts', 'Totals'] },
          requiredEvidence: ['label'],
        };
    }
  }
  if (target === 'snipe-it') {
    switch (key) {
      case 'assetTag':
        return {
          fieldKey: 'assetTag',
          businessName: 'Asset Tag',
          meaning: 'Unique internal asset inventory tag assigned to the hardware item.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Asset Tag', 'Tag No', 'Property Tag', 'Inventory Tag'],
          forbiddenConcepts: ['Serial Number', 'Order Number', 'Model Number', 'Invoice Number'],
          requiredEvidence: ['label'],
        };
      case 'serial':
        return {
          fieldKey: 'serial',
          businessName: 'Serial Number',
          meaning: 'Manufacturer hardware serial identifier for the delivered equipment.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Serial', 'Serial No', 'S/N', 'Service Tag'],
          forbiddenConcepts: ['Asset Tag', 'Order Number', 'Purchase Cost', 'Warranty'],
          requiredEvidence: ['label'],
        };
      case 'assetName':
        return {
          fieldKey: 'assetName',
          businessName: 'Asset Name',
          meaning: 'Concise display name or equipment description for the asset.',
          expectedRole: 'textbox',
          expectedControlType: 'text',
          bindingKind,
          authorizedAliases: ['Equipment Name', 'Device Name', 'Asset Description'],
          forbiddenConcepts: ['Serial Number', 'Asset Tag', 'Supplier', 'Notes'],
          requiredEvidence: ['label'],
        };
      case 'company':
      case 'model':
      case 'status':
        return {
          fieldKey: key,
          businessName: field.label,
          meaning: `Qualified Snipe-IT ${field.label.toLowerCase()} catalog selection.`,
          expectedRole: 'combobox',
          expectedControlType: 'select',
          bindingKind,
          authorizedAliases: [field.label],
          allowedValues: field.options ? [...field.options] : undefined,
          optionSemantics: field.options?.map(opt => ({ value: opt, label: opt })),
          requiredEvidence: ['label'],
        };
    }
  }
  if (target === 'espocrm') {
    const map: Record<string, { name: string; meaning: string; aliases: string[]; forbidden: string[]; role?: SemanticRole; controlType?: SemanticControlType; compositeGroup?: string }> = {
      firstName: { name: 'First Name', meaning: 'Given name of the lead contact person.', aliases: ['Given Name'], forbidden: ['Last Name', 'Surname', 'Company Name', 'Account Name'], compositeGroup: 'Name' },
      lastName: { name: 'Last Name', meaning: 'Family name / surname of the lead contact person.', aliases: ['Surname', 'Family Name'], forbidden: ['First Name', 'Given Name', 'Company Name'], compositeGroup: 'Name' },
      accountName: { name: 'Company Name', meaning: 'Organization or account represented by the prospective customer.', aliases: ['Account Name', 'Organization', 'Company'], forbidden: ['First Name', 'Last Name', 'Email', 'Title'] },
      emailAddress: { name: 'Email', meaning: 'Contact email address for the prospective customer.', aliases: ['Email Address'], forbidden: ['Phone', 'Website', 'Company Name'], controlType: 'email' },
      phoneNumber: { name: 'Phone', meaning: 'Contact telephone number for the lead.', aliases: ['Phone Number', 'Telephone'], forbidden: ['Email', 'Fax', 'Postal Code'], controlType: 'tel' },
      description: { name: 'Description', meaning: 'Customer inquiry or requirements summary.', aliases: ['Requirements', 'Inquiry', 'Notes'], forbidden: ['Internal Notes', 'Billing Address'], role: 'textarea', controlType: 'textarea' },
    };
    const item = map[key];
    if (item) {
      return {
        fieldKey: key,
        businessName: item.name,
        meaning: item.meaning,
        expectedRole: item.role ?? 'textbox',
        expectedControlType: item.controlType ?? 'text',
        bindingKind,
        authorizedAliases: item.aliases,
        forbiddenConcepts: item.forbidden,
        ...(item.compositeGroup
          ? { groupContext: { requiredGroup: item.compositeGroup }, requiredEvidence: ['group'] as RequiredEvidenceKind[] }
          : { requiredEvidence: ['label'] as RequiredEvidenceKind[] }),
      };
    }
  }

  const expectedRole: SemanticRole =
    field.type === 'choice' ? 'combobox'
    : field.type === 'boolean' ? 'checkbox'
    : field.type === 'date' ? 'date'
    : field.type === 'number' || field.type === 'decimal' ? 'spinbutton'
    : 'textbox';
  const expectedControlType: SemanticControlType =
    field.type === 'choice' ? 'select'
    : field.type === 'boolean' ? 'checkbox'
    : field.type === 'date' ? 'date'
    : field.type === 'number' || field.type === 'decimal' ? 'number'
    : 'text';
  return {
    fieldKey: field.key,
    businessName: field.label,
    meaning: `Business field for ${field.label.toLowerCase()}.`,
    expectedRole,
    expectedControlType,
    bindingKind,
    authorizedAliases: [],
    ...(field.type === 'choice' && field.options?.length
      ? { allowedValues: [...field.options], optionSemantics: field.options.map(opt => ({ value: opt, label: opt })) }
      : {}),
    ...(field.type === 'boolean'
      ? { checkboxSemantics: { checkedMeaning: `${field.label} enabled`, uncheckedMeaning: `${field.label} disabled`, requireExplicitState: true } }
      : {}),
    ...(field.type === 'date'
      ? { dateContract: { role: 'generic', inputFormat: 'ISO', nativeIso: true } }
      : {}),
    ...(field.type === 'decimal'
      ? { numericContract: { decimalSeparator: '.', precision: 2 } }
      : {}),
    requiredEvidence: ['label'],
  };
}

export function defaultSemanticPolicyFor(
  target: string,
  fields: readonly InputField[],
  actions?: readonly { op: string; control?: string; value?: { input: string } | { fixed: string } }[],
): SemanticPolicyConfig {
  const bindingMap = new Map<string, 'document' | 'manual' | 'fixed'>();
  for (const action of actions ?? []) {
    if (action.control && action.value) {
      bindingMap.set(action.control, 'fixed' in action.value ? 'fixed' : 'document');
    }
  }
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    policyVersion: SEMANTIC_POLICY_VERSION,
    enabled: true,
    defaultLocale: 'en-MY',
    fields: fields.map(field =>
      defaultSemanticContractForControl(target, field, bindingMap.get(field.key) ?? 'document'),
    ),
  };
}

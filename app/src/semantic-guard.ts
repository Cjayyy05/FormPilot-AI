import type { ElementHandle, Page } from 'playwright';
import {
  semanticContractHash,
  type PreparedFieldEvidenceRecord,
  type SemanticAttestationRecord,
  type SemanticAttestationScope,
  type SemanticFieldContract,
  type SemanticPolicyConfig,
  type SemanticReviewRecord,
} from './contracts.ts';
import {
  buildSanitizedSemanticInput,
  containsPromptInjection,
  SemanticRunBudget,
  type SemanticAdviceResponse,
  type SemanticAssessAdvice,
} from './semantic-adviser.ts';
import {
  captureFieldEvidence,
  normalizeSemanticLabel,
  primaryObservedLabel,
  summarizeEvidenceForDisplay,
  type ObservedFieldEvidence,
} from './semantic-evidence.ts';
import type { SemanticStore } from './semantic-store.ts';
import type { RunStore } from './store.ts';

export type SemanticEvaluationOutcome =
  | 'unchanged-or-equivalent'
  | 'explicit-incompatibility'
  | 'novel-potential-equivalence'
  | 'insufficient-or-conflicting';

export type DeterministicEvalResult = {
  outcome: SemanticEvaluationOutcome;
  reasonCode: string;
  explanation: string;
  differences: string[];
  matchedBy?: 'exact-name' | 'authorized-alias' | 'verified-attestation' | 'pending-confirmed-attestation';
  attestation?: SemanticAttestationRecord;
  adviserEligible?: boolean;
};

export class SemanticDriftError extends Error {
  readonly outcome: Exclude<SemanticEvaluationOutcome, 'unchanged-or-equivalent'>;
  readonly reasonCode: string;
  readonly fieldKey: string;
  readonly reviewId?: string;
  readonly differences: string[];
  readonly reusableEligible: boolean;
  constructor(params: {
    message: string;
    outcome: Exclude<SemanticEvaluationOutcome, 'unchanged-or-equivalent'>;
    reasonCode: string;
    fieldKey: string;
    reviewId?: string;
    differences: string[];
    reusableEligible: boolean;
  }) {
    super(params.message);
    this.name = 'SemanticDriftError';
    this.outcome = params.outcome;
    this.reasonCode = params.reasonCode;
    this.fieldKey = params.fieldKey;
    this.reviewId = params.reviewId;
    this.differences = params.differences;
    this.reusableEligible = params.reusableEligible;
  }
}

// ---------------------------------------------------------------------------
// Generic concept taxonomy conflict rules (domain-general, NOT invoice-only)
// ---------------------------------------------------------------------------

const MUTUALLY_EXCLUSIVE_DATE_ROLES: Record<string, readonly string[]> = {
  issue: ['due date', 'payment date', 'pay date', 'delivery date', 'ship date', 'received date', 'expiry date', 'expiration date', 'birth date'],
  billing: ['due date', 'payment date', 'pay date', 'delivery date', 'ship date', 'received date', 'expiry date'],
  due: ['issue date', 'billing date', 'invoice date', 'delivery date', 'ship date', 'created date'],
  payment: ['issue date', 'billing date', 'invoice date', 'due date', 'delivery date', 'order date'],
  delivery: ['issue date', 'billing date', 'invoice date', 'due date', 'payment date', 'expiry date'],
  created: ['due date', 'payment date', 'expiry date', 'delivery date'],
};

const GENERIC_VAGUE_LABELS = new Set(['date', 'amount', 'value', 'number', 'code', 'field', 'input', 'name', 'text', 'item', 'total']);

const CONCEPT_GROUPS: { key: string; patterns: RegExp[]; incompatibleWith: string[] }[] = [
  { key: 'tax', patterns: [/\btax\s*(?:amount|total|payable|value)?\b/i, /\b(?:vat|gst|sst)\s*(?:amount|total)?\b/i], incompatibleWith: ['total', 'subtotal', 'discount', 'shipping'] },
  { key: 'subtotal', patterns: [/\bsub[\s-]*total\b/i, /\bnet\s*(?:before\s*tax|excl(?:uding)?\s*tax)\b/i], incompatibleWith: ['total', 'tax', 'discount'] },
  { key: 'discount', patterns: [/\bdiscount\s*(?:amount|value|total)?\b/i, /\brebate\b/i], incompatibleWith: ['total', 'tax', 'subtotal'] },
  { key: 'shipping', patterns: [/\b(?:shipping|freight|delivery)\s*(?:fee|cost|charge|amount)?\b/i], incompatibleWith: ['total', 'tax', 'subtotal'] },
  { key: 'total', patterns: [/\b(?:invoice\s*total|grand\s*total|total\s*amount|total\s*payable|amount\s*due|balance\s*due|amount\s*payable)\b/i], incompatibleWith: ['tax', 'subtotal', 'discount', 'shipping'] },
  { key: 'buyer', patterns: [/\b(?:buyer|customer|client|purchaser|bill\s*to|sold\s*to|recipient)\b/i], incompatibleWith: ['supplier'] },
  { key: 'supplier', patterns: [/\b(?:supplier|vendor|seller|creditor|billed\s*from|merchant)\b/i], incompatibleWith: ['buyer'] },
  { key: 'purchase-order', patterns: [/\b(?:purchase\s*order|p\.?o\.?\s*(?:no|number|ref|reference|#))\b/i], incompatibleWith: ['invoice-ref'] },
  { key: 'invoice-ref', patterns: [/\b(?:invoice\s*(?:no|number|ref|reference|id|#)|bill\s*(?:ref|reference|no|number))\b/i], incompatibleWith: ['purchase-order'] },
  { key: 'email', patterns: [/\b(?:e-?mail(?:\s*address)?)\b/i], incompatibleWith: ['phone', 'postal'] },
  { key: 'phone', patterns: [/\b(?:phone|telephone|mobile|cell)\s*(?:no|number)?\b/i], incompatibleWith: ['email', 'postal'] },
];

function classifyConcepts(text: string): Set<string> {
  const result = new Set<string>();
  for (const group of CONCEPT_GROUPS) {
    if (group.patterns.some(p => p.test(text))) result.add(group.key);
  }
  return result;
}

function stripMatchingQualifier(label: string, contract: SemanticFieldContract): string {
  let clean = label;
  if (contract.currency) {
    const code = contract.currency.code;
    // Strip ONLY the matching currency qualifier — NEVER strip a mismatched currency!
    clean = clean.replace(new RegExp(`\\s*\\(\\s*${code}\\s*\\)\\s*$`, 'i'), '');
    if (code === 'MYR') clean = clean.replace(/\s*\(\s*RM\s*\)\s*$/i, '');
  }
  if (contract.unit) {
    const reps = [contract.unit.code, ...(contract.unit.allowedRepresentations ?? [])]
      .map(r => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (reps.length) {
      clean = clean.replace(new RegExp(`\\s*\\(\\s*(?:${reps.join('|')})\\s*\\)\\s*$`, 'i'), '');
    }
  }
  return clean.trim();
}

function isRoleAndTypeCompatible(contract: SemanticFieldContract, evidence: ObservedFieldEvidence): { ok: true } | { ok: false; detail: string } {
  const expType = contract.expectedControlType;
  const obsType = evidence.nativeType;
  const obsTag = evidence.nativeTag;

  if (expType === 'checkbox') {
    if (obsType !== 'checkbox') return { ok: false, detail: `Expected checkbox control, observed ${obsTag}[type=${obsType}].` };
    return { ok: true };
  }
  if (expType === 'select') {
    // Allow native <select> or qualified combobox role (e.g., Select2 wrapping <select>)
    if (obsTag !== 'select' && evidence.nativeRole !== 'combobox') {
      return { ok: false, detail: `Expected select/combobox control, observed ${obsTag}[role=${evidence.nativeRole}].` };
    }
    return { ok: true };
  }
  if (expType === 'textarea') {
    if (obsTag !== 'textarea' && obsType !== 'textarea') {
      return { ok: false, detail: `Expected textarea control, observed ${obsTag}[type=${obsType}].` };
    }
    return { ok: true };
  }
  if (expType === 'date') {
    if (!['date', 'text'].includes(obsType)) {
      return { ok: false, detail: `Expected date or text date control, observed ${obsTag}[type=${obsType}].` };
    }
    return { ok: true };
  }
  if (expType === 'number') {
    if (!['number', 'text'].includes(obsType)) {
      return { ok: false, detail: `Expected numeric/text control, observed ${obsTag}[type=${obsType}].` };
    }
    return { ok: true };
  }
  if (expType === 'email') {
    if (!['email', 'text'].includes(obsType)) {
      return { ok: false, detail: `Expected email/text control, observed ${obsTag}[type=${obsType}].` };
    }
    return { ok: true };
  }
  if (expType === 'tel') {
    if (!['tel', 'text'].includes(obsType)) {
      return { ok: false, detail: `Expected tel/text control, observed ${obsTag}[type=${obsType}].` };
    }
    return { ok: true };
  }
  // 'text'
  if (['checkbox', 'radio', 'file', 'select', 'password', 'hidden'].includes(obsType) || obsTag === 'select') {
    return { ok: false, detail: `Expected text control, observed ${obsTag}[type=${obsType}].` };
  }
  return { ok: true };
}

/**
 * Evaluates a single observed control deterministically against its published
 * SemanticFieldContract and optional linked dependency values (e.g., currency field).
 *
 * Guarantees:
 * - Deterministic hard conflicts ALWAYS return `explicit-incompatibility` (adviserEligible = false).
 * - Unchanged / authorized aliases / exact verified attestations ALWAYS return `unchanged-or-equivalent` with 0 AI calls.
 * - Unfamiliar but non-conflicting wording returns `novel-potential-equivalence` (adviserEligible = true).
 * - Missing, vague, or ambiguous evidence returns `insufficient-or-conflicting`.
 */
export function evaluateFieldDeterministically(params: {
  contract: SemanticFieldContract;
  evidence: ObservedFieldEvidence;
  expectedValue?: string;
  linkedValues?: Readonly<Record<string, string>>;
  verifiedAttestation?: SemanticAttestationRecord;
  pendingConfirmedAttestation?: SemanticAttestationRecord;
}): DeterministicEvalResult {
  const { contract, evidence, expectedValue, linkedValues, verifiedAttestation, pendingConfirmedAttestation } = params;
  const differences: string[] = [];

  // 1. Control role / native type compatibility
  const roleCheck = isRoleAndTypeCompatible(contract, evidence);
  if (!roleCheck.ok) {
    return {
      outcome: 'explicit-incompatibility',
      reasonCode: 'control_type_mismatch',
      explanation: roleCheck.detail,
      differences: [roleCheck.detail],
      adviserEligible: false,
    };
  }

  // 2. Internal conflicting authoritative evidence (NEVER discard conflicts via precedence!)
  if (evidence.conflicts.length > 0) {
    const hardKinds = new Set(['currency-conflict', 'unit-conflict', 'date-format-conflict', 'numeric-locale-conflict', 'checkbox-indeterminate', 'label-mismatch']);
    const hasHardConflict = evidence.conflicts.some(c => hardKinds.has(c.kind));
    const conflictDetails = evidence.conflicts.map(c => c.detail);
    return {
      outcome: hasHardConflict ? 'explicit-incompatibility' : 'insufficient-or-conflicting',
      reasonCode: 'conflicting_field_evidence',
      explanation: conflictDetails.join(' '),
      differences: conflictDetails,
      adviserEligible: false,
    };
  }

  // 3. Currency constraints (hard conflict on mismatch; review on ambiguous bare '$')
  if (contract.currency) {
    const expectedCode = contract.currency.code.toUpperCase();
    // Check linked currency control if specified (e.g. invoice currency field vs total field)
    if (contract.currency.linkedCurrencyControl && linkedValues) {
      const linked = linkedValues[contract.currency.linkedCurrencyControl]?.trim().toUpperCase();
      if (linked && linked !== expectedCode) {
        // When the workflow's currency input differs from default contract currency, check observed field currency against the linked currency!
        const explicitObserved = [...new Set(evidence.detectedCurrencies.filter(c => !c.ambiguous).map(c => c.value))];
        if (explicitObserved.length > 0 && explicitObserved.some(c => c !== linked)) {
          const msg = `Observed currency (${explicitObserved.join(', ')}) conflicts with active workflow currency (${linked}).`;
          return {
            outcome: 'explicit-incompatibility',
            reasonCode: 'currency_mismatch',
            explanation: msg,
            differences: [msg],
            adviserEligible: false,
          };
        }
      }
    }
    const targetCurrency =
      (contract.currency.linkedCurrencyControl && linkedValues?.[contract.currency.linkedCurrencyControl]?.trim().toUpperCase()) ||
      expectedCode;
    const explicitObserved = [...new Set(evidence.detectedCurrencies.filter(c => !c.ambiguous).map(c => c.value))];
    const bareDollar = evidence.detectedCurrencies.some(c => c.value === '$' && c.ambiguous);

    if (explicitObserved.some(code => code !== targetCurrency)) {
      const msg = `Currency mismatch: contract expects ${targetCurrency}, but control evidence specifies ${explicitObserved.join(', ')}. Automatic currency conversion is forbidden.`;
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'currency_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (bareDollar && !explicitObserved.length && !contract.currency.allowSymbolOnly) {
      const msg = `Ambiguous bare '$' currency symbol observed where contract expects explicit ${targetCurrency}.`;
      return {
        outcome: 'insufficient-or-conflicting',
        reasonCode: 'ambiguous_currency_symbol',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (contract.requiredEvidence?.includes('currency') && explicitObserved.length === 0) {
      const msg = `Required currency evidence (${targetCurrency}) is missing from field labels, prefix, suffix, or help text.`;
      return {
        outcome: 'insufficient-or-conflicting',
        reasonCode: 'missing_required_currency_evidence',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
  }

  // 4. Measurement unit & dimension constraints (hard conflict on mismatch — NEVER auto-convert!)
  if (contract.unit) {
    const allowedCodes = new Set([contract.unit.code.toLowerCase(), ...(contract.unit.allowedRepresentations ?? []).map(r => r.toLowerCase())]);
    const mismatchedUnits = evidence.detectedUnits.filter(
      u => u.dimension !== contract.unit!.dimension || !allowedCodes.has(u.value.toLowerCase()),
    );
    if (mismatchedUnits.length > 0) {
      const msg = `Measurement unit mismatch: contract expects ${contract.unit.code} (${contract.unit.dimension}), but observed ${mismatchedUnits.map(u => `${u.value} (${u.dimension})`).join(', ')}. Automatic unit conversion is forbidden.`;
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'unit_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (contract.requiredEvidence?.includes('unit') && evidence.detectedUnits.length === 0) {
      const msg = `Required unit evidence (${contract.unit.code}) is absent from field labels, suffix, or help text.`;
      return {
        outcome: 'insufficient-or-conflicting',
        reasonCode: 'missing_required_unit_evidence',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
  }

  // 5. Date format and business date-role constraints
  if (contract.dateContract) {
    const expectedFmt = contract.dateContract.inputFormat;
    const observedTextFormats = [...new Set(evidence.detectedDateFormats.filter(d => d.value !== 'native-date').map(d => d.value))];
    const isNativeDate = evidence.nativeType === 'date';

    // Explicit incompatible date format (e.g. DD/MM/YYYY vs MM/DD/YYYY) — MUST block even when day === month!
    if (expectedFmt === 'DD/MM/YYYY' && observedTextFormats.some(f => f === 'MM/DD/YYYY' || f === 'YYYY-MM-DD')) {
      const msg = `Incompatible date format: contract expects DD/MM/YYYY, but control specifies ${observedTextFormats.join(', ')}.`;
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'date_format_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (expectedFmt === 'MM/DD/YYYY' && observedTextFormats.some(f => f === 'DD/MM/YYYY' || f === 'YYYY-MM-DD')) {
      const msg = `Incompatible date format: contract expects MM/DD/YYYY, but control specifies ${observedTextFormats.join(', ')}.`;
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'date_format_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if ((expectedFmt === 'ISO' || expectedFmt === 'YYYY-MM-DD') && observedTextFormats.some(f => f === 'DD/MM/YYYY' || f === 'MM/DD/YYYY')) {
      const msg = `Incompatible date format: contract expects ${expectedFmt}, but control specifies ${observedTextFormats.join(', ')}.`;
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'date_format_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (expectedFmt === 'native-date' && !isNativeDate) {
      // Native date input turned into a text input with a non-ISO format -> hard block!
      if (observedTextFormats.some(f => f === 'DD/MM/YYYY' || f === 'MM/DD/YYYY')) {
        const msg = `Incompatible date format: contract expects native ISO date input, but control is text with ${observedTextFormats.join(', ')}.`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'date_format_mismatch',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
      if (!observedTextFormats.includes('YYYY-MM-DD') && contract.requiredEvidence?.includes('dateFormat')) {
        const msg = 'Date control is no longer a native ISO date input and lacks an explicit ISO format hint.';
        return {
          outcome: 'insufficient-or-conflicting',
          reasonCode: 'missing_date_format_evidence',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    }
    if (contract.requiredEvidence?.includes('dateFormat') && !isNativeDate && observedTextFormats.length === 0) {
      const msg = `Required date format evidence (${expectedFmt}) is missing on text date control.`;
      return {
        outcome: 'insufficient-or-conflicting',
        reasonCode: 'missing_date_format_evidence',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }

    // Mutually exclusive business date roles (e.g. Billing Date -> Payment Date, Issue Date -> Due Date)
    const combinedText = [
      ...evidence.visibleLabels,
      evidence.ariaLabel,
      ...evidence.ariaLabelledBy,
      ...evidence.ariaDescribedBy,
      ...evidence.associatedHelp,
    ].join(' ').toLowerCase();
    const forbiddenDateTerms = MUTUALLY_EXCLUSIVE_DATE_ROLES[contract.dateContract.role] ?? [];
    for (const bad of forbiddenDateTerms) {
      if (combinedText.includes(bad)) {
        const msg = `Business date role conflict: contract expects ${contract.dateContract.role} date (${contract.businessName}), but control indicates "${bad}".`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'date_role_mismatch',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    }
  }

  // 6. Numeric locale / decimal separator constraints
  if (contract.numericContract) {
    const expectedSep = contract.numericContract.decimalSeparator;
    const observedLocales = new Set(evidence.detectedNumericLocales.map(n => n.value));
    if (expectedSep === '.' && observedLocales.has('comma-decimal')) {
      const msg = 'Numeric locale mismatch: contract expects dot decimal separator ("."), but field evidence indicates comma-decimal format (e.g. 1.234,56).';
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'numeric_locale_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
    if (expectedSep === ',' && observedLocales.has('dot-decimal')) {
      const msg = 'Numeric locale mismatch: contract expects comma decimal separator (","), but field evidence indicates dot-decimal format (e.g. 1,234.56).';
      return {
        outcome: 'explicit-incompatibility',
        reasonCode: 'numeric_locale_mismatch',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
  }

  // 7. Native select option semantics
  if ((contract.optionSemantics?.length || contract.allowedValues?.length) && evidence.options) {
    if (expectedValue !== undefined) {
      const expectedNorm = normalizeSemanticLabel(expectedValue);
      const specOption = contract.optionSemantics?.find(
        opt => normalizeSemanticLabel(opt.value) === expectedNorm || normalizeSemanticLabel(opt.label) === expectedNorm,
      );
      if (specOption) {
        const allowedOptionLabels = new Set([
          normalizeSemanticLabel(specOption.label),
          ...(specOption.aliases ?? []).map(normalizeSemanticLabel),
        ]);
        const byValue = evidence.options.find(opt => opt.value === specOption.value);
        const byLabel = evidence.options.find(opt => allowedOptionLabels.has(normalizeSemanticLabel(opt.label)));
        if (byValue && !allowedOptionLabels.has(normalizeSemanticLabel(byValue.label))) {
          const msg = `Option semantic drift: option value "${specOption.value}" expected label "${specOption.label}", but now renders "${byValue.label}".`;
          return {
            outcome: 'explicit-incompatibility',
            reasonCode: 'option_semantics_mismatch',
            explanation: msg,
            differences: [msg],
            adviserEligible: false,
          };
        }
        if (!byValue && !byLabel) {
          const msg = `Expected option "${specOption.label}" (value "${specOption.value}") is not available in the select control.`;
          return {
            outcome: 'explicit-incompatibility',
            reasonCode: 'option_missing',
            explanation: msg,
            differences: [msg],
            adviserEligible: false,
          };
        }
      } else if (contract.allowedValues?.length) {
        const match = evidence.options.find(
          opt => opt.value === expectedValue || normalizeSemanticLabel(opt.label) === expectedNorm,
        );
        if (!match) {
          const msg = `Expected choice "${expectedValue}" is missing or remapped in the control options.`;
          return {
            outcome: 'explicit-incompatibility',
            reasonCode: 'option_missing',
            explanation: msg,
            differences: [msg],
            adviserEligible: false,
          };
        }
      }
    }
  }

  // 8. Group / section context constraints
  if (contract.groupContext) {
    const obsGroup = normalizeSemanticLabel(evidence.groupLegend);
    if (contract.groupContext.forbiddenGroups?.length && obsGroup) {
      const forbiddenMatch = contract.groupContext.forbiddenGroups.find(
        fg => obsGroup.includes(normalizeSemanticLabel(fg)),
      );
      if (forbiddenMatch) {
        const msg = `Group context conflict: field appeared inside forbidden group "${evidence.groupLegend}" (matches "${forbiddenMatch}").`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'group_context_conflict',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    }
    if (contract.groupContext.requiredGroup) {
      const reqNorm = normalizeSemanticLabel(contract.groupContext.requiredGroup);
      if (!obsGroup) {
        const msg = `Required group context "${contract.groupContext.requiredGroup}" is missing.`;
        return {
          outcome: 'insufficient-or-conflicting',
          reasonCode: 'missing_group_context',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
      if (obsGroup !== reqNorm && !obsGroup.includes(reqNorm)) {
        const msg = `Group context conflict: contract requires group "${contract.groupContext.requiredGroup}", observed "${evidence.groupLegend}".`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'group_context_conflict',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    } else if (contract.groupContext.allowedGroups?.length && obsGroup) {
      const allowedNorms = contract.groupContext.allowedGroups.map(normalizeSemanticLabel);
      const inAllowed = allowedNorms.some(a => obsGroup === a || obsGroup.includes(a) || a.includes(obsGroup));
      if (!inAllowed) {
        const msg = `Group context drift: field moved into unexpected group "${evidence.groupLegend}" (allowed: ${contract.groupContext.allowedGroups.join(', ')}).`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'group_context_conflict',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    }
  }

  // 9. Forbidden business concepts & mutually exclusive domain concepts
  const hasOnlyPlaceholder =
    evidence.visibleLabels.length === 0 && !evidence.ariaLabel && evidence.ariaLabelledBy.length === 0;
  const primaryLabel = primaryObservedLabel(evidence);
  const allObservedText = [
    ...evidence.visibleLabels,
    evidence.ariaLabel,
    ...evidence.ariaLabelledBy,
    ...evidence.ariaDescribedBy,
    ...evidence.associatedHelp,
    ...(hasOnlyPlaceholder && evidence.placeholder ? [evidence.placeholder] : []),
  ].join(' ');
  const allObservedNorm = normalizeSemanticLabel(allObservedText);

  if (contract.forbiddenConcepts?.length) {
    for (const forbidden of contract.forbiddenConcepts) {
      const fNorm = normalizeSemanticLabel(forbidden);
      if (!fNorm) continue;
      // Match whole word/phrase boundary in normalized text
      const regex = new RegExp(`(?:^|\\s)${fNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s)`, 'i');
      if (regex.test(allObservedNorm)) {
        // Ignore if the forbidden term only appears inside a negative disclaimer like "(not purchase order)" or "excluding tax"
        const negativeCtx = new RegExp(`(?:not|excluding|excl\\.?|without|distinct from)\\s+(?:a\\s+|the\\s+)?${fNorm}`, 'i');
        if (!negativeCtx.test(allObservedText)) {
          const msg = `Business concept conflict: contract intends "${contract.businessName}", but control evidence indicates forbidden concept "${forbidden}".`;
          return {
            outcome: 'explicit-incompatibility',
            reasonCode: 'concept_mismatch',
            explanation: msg,
            differences: [msg],
            adviserEligible: false,
          };
        }
      }
    }
  }

  // Built-in mutual-exclusion check between contract's own businessName and observed primary label
  const contractConcepts = classifyConcepts(contract.businessName);
  if (contractConcepts.size === 0 && contract.authorizedAliases.length > 0) {
    for (const alias of contract.authorizedAliases) {
      for (const c of classifyConcepts(alias)) contractConcepts.add(c);
    }
  }
  const observedConcepts = classifyConcepts(primaryLabel);
  for (const cConcept of contractConcepts) {
    const group = CONCEPT_GROUPS.find(g => g.key === cConcept);
    if (!group) continue;
    for (const oConcept of observedConcepts) {
      if (group.incompatibleWith.includes(oConcept)) {
        const msg = `Distinct business concept detected: contract intends "${contract.businessName}" (${cConcept}), but control label "${primaryLabel}" represents "${oConcept}".`;
        return {
          outcome: 'explicit-incompatibility',
          reasonCode: 'concept_mismatch',
          explanation: msg,
          differences: [msg],
          adviserEligible: false,
        };
      }
    }
  }

  // 10. Missing / overly vague authoritative evidence
  if (!primaryLabel) {
    const msg = `Authoritative label evidence is missing for "${contract.businessName}".`;
    return {
      outcome: 'insufficient-or-conflicting',
      reasonCode: 'missing_label_evidence',
      explanation: msg,
      differences: [msg],
      adviserEligible: false,
    };
  }
  if (hasOnlyPlaceholder && contract.requiredEvidence?.includes('label')) {
    const msg = `Control for "${contract.businessName}" has only a weak placeholder ("${evidence.placeholder}") and no visible or accessible label.`;
    return {
      outcome: 'insufficient-or-conflicting',
      reasonCode: 'weak_placeholder_only',
      explanation: msg,
      differences: [msg],
      adviserEligible: false,
    };
  }
  if (hasOnlyPlaceholder && contract.requiredEvidence?.includes('group')) {
    const hasCompositeGroupAndAttrGrounding =
      Boolean(contract.groupContext?.requiredGroup) &&
      Boolean(normalizeSemanticLabel(evidence.groupLegend)) &&
      Boolean(evidence.controlName) &&
      evidence.controlName.toLowerCase() === contract.fieldKey.toLowerCase();
    if (!hasCompositeGroupAndAttrGrounding) {
      const msg = `Control for "${contract.businessName}" has only a weak placeholder ("${evidence.placeholder}") without matching enclosing group and field-attribute grounding.`;
      return {
        outcome: 'insufficient-or-conflicting',
        reasonCode: 'weak_placeholder_only',
        explanation: msg,
        differences: [msg],
        adviserEligible: false,
      };
    }
  }

  // Prompt injection embedded in untrusted label/help text -> stop/review safely (never treat as equivalent!)
  if (containsPromptInjection(allObservedText)) {
    const msg = `Untrusted prompt-injection pattern detected in field evidence for "${contract.businessName}". Action stopped for review.`;
    return {
      outcome: 'insufficient-or-conflicting',
      reasonCode: 'untrusted_instruction_detected',
      explanation: msg,
      differences: [msg],
      adviserEligible: false,
    };
  }

  // 11. Exact business name or authorized alias match (0 AI calls, 0 review!)
  const strippedPrimary = stripMatchingQualifier(primaryLabel, contract);
  const normPrimary = normalizeSemanticLabel(strippedPrimary);
  const normBusinessName = normalizeSemanticLabel(contract.businessName);
  const normAliases = contract.authorizedAliases.map(a => normalizeSemanticLabel(stripMatchingQualifier(a, contract)));

  if (normPrimary === normBusinessName) {
    return {
      outcome: 'unchanged-or-equivalent',
      reasonCode: 'exact_contract_match',
      explanation: `Control "${primaryLabel}" matches published contract "${contract.businessName}" and all deterministic constraints.`,
      differences: [],
      matchedBy: 'exact-name',
    };
  }
  if (normAliases.includes(normPrimary)) {
    return {
      outcome: 'unchanged-or-equivalent',
      reasonCode: 'authorized_alias_match',
      explanation: `Control "${primaryLabel}" matches owner-authorized alias for "${contract.businessName}" and all deterministic constraints.`,
      differences: [],
      matchedBy: 'authorized-alias',
    };
  }

  // 12. Vague / stripped role label (e.g. "Billing Date" reduced to just "Date", or "Invoice Total" reduced to "Amount")
  if (GENERIC_VAGUE_LABELS.has(normPrimary)) {
    const msg = `Control label "${primaryLabel}" is too generic to establish the intended business meaning "${contract.businessName}".`;
    return {
      outcome: 'insufficient-or-conflicting',
      reasonCode: 'vague_generic_label',
      explanation: msg,
      differences: [`Label changed from "${contract.businessName}" to generic "${primaryLabel}".`],
      adviserEligible: false,
    };
  }

  // 13. Exact verified persistent attestation (or human-confirmed pending attestation for resumed run)
  if (verifiedAttestation && verifiedAttestation.scope.evidenceDigest === evidence.evidenceDigest) {
    return {
      outcome: 'unchanged-or-equivalent',
      reasonCode: 'verified_attestation_reused',
      explanation: `Exact verified semantic attestation (${verifiedAttestation.id.slice(0, 8)}) reused for "${primaryLabel}" (0 AI calls).`,
      differences: [],
      matchedBy: 'verified-attestation',
      attestation: verifiedAttestation,
    };
  }
  if (pendingConfirmedAttestation && pendingConfirmedAttestation.scope.evidenceDigest === evidence.evidenceDigest) {
    return {
      outcome: 'unchanged-or-equivalent',
      reasonCode: 'confirmed_attestation_resumed',
      explanation: `Human-confirmed semantic equivalence (${pendingConfirmedAttestation.id.slice(0, 8)}) matched fresh live evidence for "${primaryLabel}".`,
      differences: [],
      matchedBy: 'pending-confirmed-attestation',
      attestation: pendingConfirmedAttestation,
    };
  }

  // 14. Otherwise: unique qualified control, all hard constraints pass, unfamiliar wording -> novel potential equivalence!
  differences.push(`Label changed from "${contract.businessName}" (aliases: ${contract.authorizedAliases.join(', ') || 'none'}) to unfamiliar wording "${primaryLabel}".`);
  if (evidence.associatedHelp.length || evidence.ariaDescribedBy.length) {
    differences.push(`Observed description/help: "${[...evidence.ariaDescribedBy, ...evidence.associatedHelp].join(' | ')}".`);
  }
  return {
    outcome: 'novel-potential-equivalence',
    reasonCode: 'unfamiliar_wording',
    explanation: `Control wording "${primaryLabel}" is unfamiliar for "${contract.businessName}" and requires first-use equivalence confirmation before entry.`,
    differences,
    adviserEligible: true,
  };
}

// ---------------------------------------------------------------------------
// SemanticGuardSession — Runtime Orchestrator for Preflight, Pre-action,
// Post-entry, Pre-submission, Adviser Assessment & Attestation Promotion
// ---------------------------------------------------------------------------

export type SemanticGuardContext = {
  runId: string;
  jobId?: string;
  appId: string;
  tenant: string;
  workflowId: string;
  workflowVersion: number;
  policy?: SemanticPolicyConfig;
  store: RunStore;
  semanticStore: SemanticStore;
  advise?: SemanticAssessAdvice;
  adviserSource?: 'injected' | 'gemini' | 'paused';
  sensitiveValues?: readonly string[];
  budget?: SemanticRunBudget;
  /** Optional test instrumentation callback fired right before/after checks */
  onEvent?: (kind: string, detail: Record<string, unknown>) => void;
};

export class SemanticGuardSession {
  readonly enabled: boolean;
  readonly budget: SemanticRunBudget;
  readonly checkedEvidence: Map<string, PreparedFieldEvidenceRecord> = new Map();
  private readonly pendingAttestationsToPromote = new Set<string>();
  private readonly verifiedAttestationsUsed = new Set<string>();
  private readonly ctx: SemanticGuardContext;
  private readonly contracts = new Map<string, SemanticFieldContract>();

  constructor(ctx: SemanticGuardContext) {
    this.ctx = ctx;
    this.budget = ctx.budget ?? new SemanticRunBudget();
    this.enabled = Boolean(ctx.policy?.enabled && ctx.policy.fields.length > 0);
    if (ctx.policy?.enabled) {
      for (const field of ctx.policy.fields) {
        this.contracts.set(field.fieldKey, field);
      }
    }
  }

  contractFor(fieldKey: string): SemanticFieldContract | undefined {
    return this.contracts.get(fieldKey);
  }

  private emit(kind: string, detail: Record<string, unknown>): void {
    this.ctx.store.event(this.ctx.runId, kind, detail);
    this.ctx.onEvent?.(kind, detail);
  }

  private buildScope(
    contract: SemanticFieldContract,
    pageId: string,
    actionOp: string,
    evidence: ObservedFieldEvidence,
  ): SemanticAttestationScope {
    return {
      appId: this.ctx.appId,
      tenant: this.ctx.tenant,
      workflowId: this.ctx.workflowId,
      workflowVersion: this.ctx.workflowVersion,
      contractHash: semanticContractHash(contract),
      pageId,
      fieldKey: contract.fieldKey,
      actionOp,
      locale: (evidence.locale || contract.locale || this.ctx.policy?.defaultLocale || 'en-MY').toLowerCase(),
      evidenceDigest: evidence.evidenceDigest,
    };
  }

  /**
   * Preflights all reachable fields in a group BEFORE entering the first value.
   * Stops before ANY field in the group is filled if a hard conflict or novel drift is found!
   */
  async preflightGroup(
    pageId: string,
    controls: { fieldKey: string; actionOp: string; handle: ElementHandle<Node>; expectedValue?: string }[],
    linkedValues?: Readonly<Record<string, string>>,
    page?: Page,
  ): Promise<Map<string, ObservedFieldEvidence>> {
    const captured = new Map<string, ObservedFieldEvidence>();
    if (!this.enabled) return captured;
    for (const item of controls) {
      const ev = await this.checkControlBeforeAction({
        pageId,
        fieldKey: item.fieldKey,
        actionOp: item.actionOp,
        handle: item.handle,
        expectedValue: item.expectedValue,
        linkedValues,
        phase: 'preflight',
        page,
      });
      if (ev) captured.set(item.fieldKey, ev);
    }
    return captured;
  }

  /**
   * Checks a control immediately before an affected action (`fill`, `choose`, `check`, `uncheck`).
   * Throws `SemanticDriftError` BEFORE any data is entered on incompatibility, novel equivalence, or insufficient evidence.
   */
  async checkControlBeforeAction(params: {
    pageId: string;
    fieldKey: string;
    actionOp: string;
    handle: ElementHandle<Node>;
    expectedValue?: string;
    linkedValues?: Readonly<Record<string, string>>;
    phase: 'preflight' | 'pre-action' | 'pre-submit';
    page?: Page;
    onStaleQuarantine?: (reason: string) => void;
  }): Promise<ObservedFieldEvidence | undefined> {
    if (!this.enabled) return undefined;
    const contract = this.contracts.get(params.fieldKey);
    if (!contract) return undefined;

    const evidence = await captureFieldEvidence(params.handle, this.ctx.sensitiveValues ?? [], params.page);
    const scope = this.buildScope(contract, params.pageId, params.actionOp, evidence);
    const exactAttestation = this.ctx.semanticStore.findExactAttestation(scope);
    const verifiedAttestation = exactAttestation?.status === 'verified' ? exactAttestation : undefined;
    const pendingConfirmed = exactAttestation?.status === 'pending-verification' ? exactAttestation : undefined;

    const result = evaluateFieldDeterministically({
      contract,
      evidence,
      expectedValue: params.expectedValue,
      linkedValues: params.linkedValues,
      verifiedAttestation,
      pendingConfirmedAttestation: pendingConfirmed,
    });

    if (result.outcome === 'unchanged-or-equivalent') {
      if (result.matchedBy === 'verified-attestation' && result.attestation) {
        this.verifiedAttestationsUsed.add(result.attestation.id);
        this.emit('semantic-attestation-reused', {
          field: contract.fieldKey,
          pageId: params.pageId,
          phase: params.phase,
          attestationId: result.attestation.id,
          evidenceDigest: evidence.evidenceDigest,
        });
      } else if (result.matchedBy === 'pending-confirmed-attestation' && result.attestation) {
        this.pendingAttestationsToPromote.add(result.attestation.id);
        this.emit('semantic-confirmation-revalidated', {
          field: contract.fieldKey,
          pageId: params.pageId,
          phase: params.phase,
          attestationId: result.attestation.id,
          evidenceDigest: evidence.evidenceDigest,
        });
      } else if (params.phase === 'pre-action') {
        this.emit('semantic-check-passed', {
          field: contract.fieldKey,
          pageId: params.pageId,
          reasonCode: result.reasonCode,
          evidenceDigest: evidence.evidenceDigest,
        });
      }

      this.checkedEvidence.set(contract.fieldKey, {
        fieldKey: contract.fieldKey,
        controlId: evidence.controlId || evidence.controlName || contract.fieldKey,
        evidenceDigest: evidence.evidenceDigest,
        contractHash: scope.contractHash,
        outcome: result.matchedBy === 'verified-attestation' ? 'confirmed-attestation-reused' : 'unchanged-or-equivalent',
        observedLabel: primaryObservedLabel(evidence),
        verifiedValue: params.expectedValue ?? '',
        checkedAt: new Date().toISOString(),
      });
      return evidence;
    }

    // Quarantine any previously active attestations for this field whose digest no longer matches
    const quarantined = this.ctx.semanticStore.quarantineMismatchedForField(
      {
        appId: scope.appId,
        tenant: scope.tenant,
        workflowId: scope.workflowId,
        workflowVersion: scope.workflowVersion,
        contractHash: scope.contractHash,
        pageId: scope.pageId,
        fieldKey: scope.fieldKey,
        actionOp: scope.actionOp,
        locale: scope.locale,
      },
      evidence.evidenceDigest,
      `Observed field evidence changed (${result.reasonCode}).`,
    );
    if (quarantined.length > 0) {
      this.emit('semantic-attestation-quarantined', {
        field: contract.fieldKey,
        pageId: params.pageId,
        count: quarantined.length,
        reason: result.reasonCode,
      });
    }
    params.onStaleQuarantine?.(`Semantic check failed (${result.reasonCode}).`);

    // Previous evidence for comparison display (from quarantined attestation if any, else contract baseline)
    const previousEvidence = quarantined[0]?.evidenceSummary ?? {
      expectedBusinessName: contract.businessName,
      authorizedAliases: contract.authorizedAliases,
      currency: contract.currency?.code,
      unit: contract.unit ? `${contract.unit.code} (${contract.unit.dimension})` : undefined,
      dateContract: contract.dateContract,
      groupContext: contract.groupContext,
    };

    // Bounded semantic adviser ONLY on novel-potential-equivalence (NEVER on deterministic hard conflicts!)
    let finalOutcome: Exclude<SemanticEvaluationOutcome, 'unchanged-or-equivalent'> = result.outcome;
    let finalReasonCode = result.reasonCode;
    let finalExplanation = result.explanation;
    let adviserAssessment: SemanticReviewRecord['adviserAssessment'];
    let reusableEligible = false;
    let allowedNextAction: SemanticReviewRecord['allowedNextAction'] = 'manual-investigation';

    if (result.outcome === 'explicit-incompatibility') {
      allowedNextAction = 'update-workflow-contract';
      reusableEligible = false;
    } else if (result.outcome === 'novel-potential-equivalence') {
      if (this.ctx.advise && this.ctx.adviserSource !== 'paused') {
        const { input, injectionDetected } = buildSanitizedSemanticInput(
          contract,
          evidence,
          this.ctx.sensitiveValues ?? [],
        );
        if (injectionDetected) {
          finalOutcome = 'insufficient-or-conflicting';
          finalReasonCode = 'untrusted_instruction_detected';
          finalExplanation = 'Untrusted instruction pattern detected in field evidence; semantic adviser call skipped.';
          allowedNextAction = 'manual-investigation';
          reusableEligible = false;
        } else {
          this.emit('semantic-adviser-request', {
            field: contract.fieldKey,
            pageId: params.pageId,
            source: this.ctx.adviserSource ?? 'injected',
            evidenceDigest: evidence.evidenceDigest,
          });
          const assessed = await this.budget.invoke(
            this.ctx.runId,
            contract.fieldKey,
            input,
            this.ctx.advise,
            async () => (await captureFieldEvidence(params.handle, this.ctx.sensitiveValues ?? [], params.page)).evidenceDigest,
          );
          if (!assessed.ok) {
            this.emit('semantic-adviser-rejected', {
              field: contract.fieldKey,
              pageId: params.pageId,
              reason: assessed.error,
              durationMs: assessed.durationMs,
            });
            finalOutcome = 'insufficient-or-conflicting';
            finalReasonCode = 'adviser_rejected_or_unavailable';
            finalExplanation = `${assessed.error} Human investigation is required.`;
            allowedNextAction = 'manual-investigation';
            reusableEligible = false;
          } else {
            const resp: SemanticAdviceResponse = assessed.response;
            this.emit('semantic-adviser-response', {
              field: contract.fieldKey,
              pageId: params.pageId,
              outcome: resp.outcome,
              reasonCode: resp.reasonCode,
              evidenceIds: resp.evidenceIds,
              durationMs: assessed.durationMs,
            });
            adviserAssessment = {
              source: this.ctx.adviserSource ?? 'injected',
              outcome: resp.outcome,
              reasonCode: resp.reasonCode,
              evidenceIds: resp.evidenceIds,
              summary: resp.summary,
              durationMs: assessed.durationMs,
            };
            if (resp.outcome === 'incompatible') {
              finalOutcome = 'explicit-incompatibility';
              finalReasonCode = resp.reasonCode;
              finalExplanation = `Semantic adviser classified control as incompatible (${resp.reasonCode}): ${resp.summary}`;
              allowedNextAction = 'update-workflow-contract';
              reusableEligible = false;
            } else if (resp.outcome === 'insufficient_or_conflicting') {
              finalOutcome = 'insufficient-or-conflicting';
              finalReasonCode = resp.reasonCode;
              finalExplanation = `Semantic adviser found evidence insufficient or conflicting (${resp.reasonCode}): ${resp.summary}`;
              allowedNextAction = 'manual-investigation';
              reusableEligible = false;
            } else {
              // Adviser judged equivalent -> STILL requires first-use human confirmation before entering data!
              finalOutcome = 'novel-potential-equivalence';
              finalReasonCode = resp.reasonCode;
              finalExplanation = `Potential semantic equivalence detected for "${contract.businessName}" ("${primaryObservedLabel(evidence)}"). Confirm equivalence before entering data.`;
              allowedNextAction = 'confirm-equivalence-and-resume';
              reusableEligible = true;
            }
          }
        }
      } else {
        // Adviser paused / unavailable: operator can still review a safe plausible equivalence manually!
        adviserAssessment = {
          source: 'paused',
          outcome: 'equivalent',
          reasonCode: 'synonym_or_paraphrase',
          evidenceIds: [],
          summary: 'Semantic AI adviser is paused; operator may inspect field evidence and confirm equivalence manually.',
        };
        allowedNextAction = 'confirm-equivalence-and-resume';
        reusableEligible = true;
      }
    }

    const review = this.ctx.semanticStore.recordReview({
      runId: this.ctx.runId,
      jobId: this.ctx.jobId,
      fieldKey: contract.fieldKey,
      pageId: params.pageId,
      actionOp: params.actionOp,
      scope,
      outcome: finalOutcome,
      reasonCode: finalReasonCode,
      explanation: finalExplanation,
      intended: {
        businessName: contract.businessName,
        meaning: contract.meaning,
        expectedRole: contract.expectedRole,
        expectedControlType: contract.expectedControlType,
        constraints: {
          ...(contract.currency ? { currency: contract.currency } : {}),
          ...(contract.unit ? { unit: contract.unit } : {}),
          ...(contract.dateContract ? { dateContract: contract.dateContract } : {}),
          ...(contract.numericContract ? { numericContract: contract.numericContract } : {}),
          ...(contract.groupContext ? { groupContext: contract.groupContext } : {}),
          ...(contract.authorizedAliases.length ? { authorizedAliases: contract.authorizedAliases } : {}),
        },
      },
      previousEvidence,
      currentEvidence: summarizeEvidenceForDisplay(evidence),
      differences: result.differences,
      adviserAssessment,
      reusableEligible,
      allowedNextAction,
      evidenceDigest: evidence.evidenceDigest,
    });

    const eventKind =
      finalOutcome === 'explicit-incompatibility'
        ? 'semantic-drift-blocked'
        : finalOutcome === 'novel-potential-equivalence'
          ? 'semantic-review-required'
          : 'semantic-evidence-insufficient';

    this.emit(eventKind, {
      field: contract.fieldKey,
      pageId: params.pageId,
      phase: params.phase,
      outcome: finalOutcome,
      reasonCode: finalReasonCode,
      reviewId: review.id,
      reusableEligible,
      evidenceDigest: evidence.evidenceDigest,
    });

    throw new SemanticDriftError({
      message: finalExplanation,
      outcome: finalOutcome,
      reasonCode: finalReasonCode,
      fieldKey: contract.fieldKey,
      reviewId: review.id,
      differences: result.differences,
      reusableEligible,
    });
  }

  /**
   * Re-observes field-local semantic evidence immediately AFTER a supported action
   * to catch reactive DOM mutations / context shifts that happen during or after entry!
   */
  async verifyAfterAction(params: {
    pageId: string;
    fieldKey: string;
    actionOp: string;
    handle: ElementHandle<Node>;
    preEvidence?: ObservedFieldEvidence;
    expectedValue?: string;
    linkedValues?: Readonly<Record<string, string>>;
    page?: Page;
  }): Promise<void> {
    if (!this.enabled) return;
    const contract = this.contracts.get(params.fieldKey);
    if (!contract) return;

    const postEvidence = await captureFieldEvidence(params.handle, this.ctx.sensitiveValues ?? [], params.page);
    if (params.preEvidence && postEvidence.evidenceDigest !== params.preEvidence.evidenceDigest) {
      const scope = this.buildScope(contract, params.pageId, params.actionOp, postEvidence);
      const review = this.ctx.semanticStore.recordReview({
        runId: this.ctx.runId,
        jobId: this.ctx.jobId,
        fieldKey: contract.fieldKey,
        pageId: params.pageId,
        actionOp: params.actionOp,
        scope,
        outcome: 'explicit-incompatibility',
        reasonCode: 'post_entry_semantic_drift',
        explanation: `Observable field meaning or context changed after entering "${contract.businessName}". Draft isolated and blocked from submission.`,
        intended: {
          businessName: contract.businessName,
          meaning: contract.meaning,
          expectedRole: contract.expectedRole,
          expectedControlType: contract.expectedControlType,
          constraints: {
            ...(contract.currency ? { currency: contract.currency } : {}),
            ...(contract.unit ? { unit: contract.unit } : {}),
            ...(contract.dateContract ? { dateContract: contract.dateContract } : {}),
          },
        },
        previousEvidence: summarizeEvidenceForDisplay(params.preEvidence),
        currentEvidence: summarizeEvidenceForDisplay(postEvidence),
        differences: [
          `Post-entry evidence digest shifted from ${params.preEvidence.evidenceDigest.slice(0, 12)} to ${postEvidence.evidenceDigest.slice(0, 12)}.`,
          ...(primaryObservedLabel(params.preEvidence) !== primaryObservedLabel(postEvidence)
            ? [`Label shifted after entry: "${primaryObservedLabel(params.preEvidence)}" -> "${primaryObservedLabel(postEvidence)}".`]
            : []),
        ],
        reusableEligible: false,
        allowedNextAction: 'reprepare-after-drift',
        evidenceDigest: postEvidence.evidenceDigest,
      });
      this.emit('semantic-post-entry-drift', {
        field: contract.fieldKey,
        pageId: params.pageId,
        reviewId: review.id,
        beforeDigest: params.preEvidence.evidenceDigest,
        afterDigest: postEvidence.evidenceDigest,
      });
      throw new SemanticDriftError({
        message: review.explanation,
        outcome: 'explicit-incompatibility',
        reasonCode: 'post_entry_semantic_drift',
        fieldKey: contract.fieldKey,
        reviewId: review.id,
        differences: review.differences,
        reusableEligible: false,
      });
    }

    // Also re-run deterministic check post-entry in case a linked dependency or option changed
    const check = evaluateFieldDeterministically({
      contract,
      evidence: postEvidence,
      expectedValue: params.expectedValue,
      linkedValues: params.linkedValues,
      verifiedAttestation: this.ctx.semanticStore.findVerifiedAttestation(
        this.buildScope(contract, params.pageId, params.actionOp, postEvidence),
      ),
      pendingConfirmedAttestation: (() => {
        const ex = this.ctx.semanticStore.findExactAttestation(
          this.buildScope(contract, params.pageId, params.actionOp, postEvidence),
        );
        return ex?.status === 'pending-verification' ? ex : undefined;
      })(),
    });
    if (check.outcome !== 'unchanged-or-equivalent') {
      throw new SemanticDriftError({
        message: `Post-entry semantic verification failed for ${contract.businessName}: ${check.explanation}`,
        outcome: check.outcome,
        reasonCode: `post_entry_${check.reasonCode}`,
        fieldKey: contract.fieldKey,
        differences: check.differences,
        reusableEligible: false,
      });
    }
  }

  /**
   * Called ONLY after the entire run's prepared form/payload has passed independent verification.
   * Promotes any human-confirmed pending attestations used in this run to reusable 'verified' status.
   */
  commitVerifiedAttestations(): SemanticAttestationRecord[] {
    const promoted: SemanticAttestationRecord[] = [];
    for (const id of this.pendingAttestationsToPromote) {
      const record = this.ctx.semanticStore.promoteAttestation(id, this.ctx.runId);
      if (record) {
        promoted.push(record);
        this.emit('semantic-attestation-promoted', {
          attestationId: record.id,
          field: record.scope.fieldKey,
          evidenceDigest: record.scope.evidenceDigest,
        });
      }
    }
    for (const id of this.verifiedAttestationsUsed) {
      this.ctx.semanticStore.touchVerifiedAttestation(id, this.ctx.runId);
    }
    return promoted;
  }

  exportFieldEvidence(): PreparedFieldEvidenceRecord[] {
    return [...this.checkedEvidence.values()];
  }
}

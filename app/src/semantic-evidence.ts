import type { ElementHandle, Page } from 'playwright';
import { CONTRACT_SCHEMA_VERSION } from './contracts.ts';
import type { UnitDimension } from './contracts.ts';
import { digest } from './invoice.ts';

export type EvidenceSourceKind =
  | 'visible-label'
  | 'aria-label'
  | 'aria-labelledby'
  | 'aria-describedby'
  | 'associated-help'
  | 'prefix'
  | 'suffix'
  | 'group-legend'
  | 'placeholder'
  | 'option'
  | 'attribute';

export type ProvenancedToken = {
  value: string;
  raw: string;
  source: EvidenceSourceKind;
  ambiguous?: boolean;
};

export type ObservedUnitToken = ProvenancedToken & {
  dimension: UnitDimension;
};

export type SemanticEvidenceConflict = {
  kind: 'label-mismatch' | 'currency-conflict' | 'unit-conflict' | 'date-format-conflict' | 'numeric-locale-conflict' | 'checkbox-indeterminate';
  detail: string;
  sources: EvidenceSourceKind[];
};

export type ObservedOption = {
  value: string;
  label: string;
  selected: boolean;
};

export type ObservedFieldEvidence = {
  controlId: string;
  controlName: string;
  nativeTag: string;
  nativeType: string;
  nativeRole: string;
  visibleLabels: string[];
  ariaLabel: string;
  ariaLabelledBy: string[];
  ariaDescribedBy: string[];
  associatedHelp: string[];
  prefixText: string;
  suffixText: string;
  placeholder: string;
  groupLegend: string;
  pageHeading: string;
  locale: string;
  inputMode: string;
  pattern: string;
  step: string;
  options?: ObservedOption[];
  checkboxState?: { checked: boolean; indeterminate: boolean };
  detectedCurrencies: ProvenancedToken[];
  detectedUnits: ObservedUnitToken[];
  detectedDateFormats: ProvenancedToken[];
  detectedNumericLocales: ProvenancedToken[];
  conflicts: SemanticEvidenceConflict[];
  evidenceDigest: string;
};

export type RawDomFieldCapture = {
  controlId: string;
  controlName: string;
  nativeTag: string;
  nativeType: string;
  nativeRole: string;
  visibleLabels: string[];
  ariaLabel: string;
  ariaLabelledBy: string[];
  ariaDescribedBy: string[];
  associatedHelp: string[];
  prefixText: string;
  suffixText: string;
  placeholder: string;
  groupLegend: string;
  pageHeading: string;
  locale: string;
  inputMode: string;
  pattern: string;
  step: string;
  options?: ObservedOption[];
  checkboxState?: { checked: boolean; indeterminate: boolean };
};

export function normalizeText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function normalizeSemanticLabel(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Redacts workflow input values, URLs, emails, and high-entropy tokens so
 * field-local evidence never leaks sensitive document or session values.
 */
export function redactEvidenceText(raw: string, sensitiveValues: readonly string[] = []): string {
  let clean = normalizeText(raw);
  if (!clean) return '';
  const ordered = [...sensitiveValues]
    .map(v => v.trim())
    .filter(v => v.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const val of ordered) {
    clean = clean.replaceAll(val, '[redacted]');
  }
  clean = clean
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '[redacted-token]');
  return clean.slice(0, 220);
}

// ---------------------------------------------------------------------------
// Deterministic currency, unit, date format, and numeric locale detectors
// ---------------------------------------------------------------------------

const ISO_CURRENCIES = new Set([
  'MYR', 'USD', 'EUR', 'SGD', 'GBP', 'AUD', 'CAD', 'JPY', 'CNY', 'CHF', 'NZD', 'HKD', 'INR', 'THB', 'IDR', 'PHP', 'VND',
]);

const CURRENCY_PATTERNS: { pattern: RegExp; code: string; ambiguous?: boolean }[] = [
  { pattern: /\b(MYR)\b/g, code: 'MYR' },
  { pattern: /(?:^|[\s(])(RM)(?=$|[\s):.,\d])/g, code: 'MYR' },
  { pattern: /\b(USD)\b/g, code: 'USD' },
  { pattern: /(?:^|[\s(])(US\$)(?=$|[\s):.,\d])/g, code: 'USD' },
  { pattern: /\b(SGD)\b/g, code: 'SGD' },
  { pattern: /(?:^|[\s(])(S\$)(?=$|[\s):.,\d])/g, code: 'SGD' },
  { pattern: /\b(AUD)\b/g, code: 'AUD' },
  { pattern: /(?:^|[\s(])(A\$)(?=$|[\s):.,\d])/g, code: 'AUD' },
  { pattern: /\b(CAD)\b/g, code: 'CAD' },
  { pattern: /(?:^|[\s(])(C\$)(?=$|[\s):.,\d])/g, code: 'CAD' },
  { pattern: /\b(EUR)\b/g, code: 'EUR' },
  { pattern: /(€)/g, code: 'EUR' },
  { pattern: /\b(GBP)\b/g, code: 'GBP' },
  { pattern: /(£)/g, code: 'GBP' },
  { pattern: /\b(JPY)\b/g, code: 'JPY' },
  { pattern: /(¥)/g, code: 'JPY' },
  { pattern: /\b(CNY|RMB)\b/g, code: 'CNY' },
  { pattern: /\b(CHF)\b/g, code: 'CHF' },
  { pattern: /\b(INR)\b/g, code: 'INR' },
  { pattern: /(₹)/g, code: 'INR' },
  { pattern: /\b(THB)\b/g, code: 'THB' },
  { pattern: /\b(IDR)\b/g, code: 'IDR' },
  { pattern: /\b(HKD)\b/g, code: 'HKD' },
  { pattern: /\b(NZD)\b/g, code: 'NZD' },
  // Bare dollar symbol — ambiguous unless accompanied by a qualified ISO code
  { pattern: /(?<![A-Za-z])(\$)(?=$|[\s):.,\d])/g, code: '$', ambiguous: true },
];

export function detectCurrenciesInText(text: string, source: EvidenceSourceKind): ProvenancedToken[] {
  if (!text) return [];
  const found: ProvenancedToken[] = [];
  const seen = new Set<string>();
  for (const rule of CURRENCY_PATTERNS) {
    const matches = text.matchAll(rule.pattern);
    for (const match of matches) {
      const raw = match[1] ?? match[0];
      const key = `${rule.code}:${source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ value: rule.code, raw, source, ...(rule.ambiguous ? { ambiguous: true } : {}) });
    }
  }
  // If an explicit dollar-currency ISO code (USD/SGD/AUD/CAD/HKD/NZD) was found in the same text,
  // drop the bare '$' ambiguous marker from that exact same text snippet.
  const hasExplicitDollarIso = found.some(item => ['USD', 'SGD', 'AUD', 'CAD', 'HKD', 'NZD'].includes(item.value));
  if (hasExplicitDollarIso) {
    return found.filter(item => item.value !== '$');
  }
  return found;
}

type UnitRule = { code: string; dimension: UnitDimension; pattern: RegExp };
const UNIT_RULES: UnitRule[] = [
  // Mass
  { code: 'kg', dimension: 'mass', pattern: /(?:^|[\s(/])(kg|kgs|kilogram|kilograms)(?=$|[\s)/.,;:])/gi },
  { code: 'lb', dimension: 'mass', pattern: /(?:^|[\s(/])(lb|lbs|pound|pounds)(?=$|[\s)/.,;:])/gi },
  { code: 'g', dimension: 'mass', pattern: /(?:^|[\s(/])(grams?|gm)(?=$|[\s)/.,;:])/gi },
  { code: 'g', dimension: 'mass', pattern: /\((g)\)/g },
  { code: 'oz', dimension: 'mass', pattern: /(?:^|[\s(/])(oz|ounce|ounces)(?=$|[\s)/.,;:])/gi },
  { code: 't', dimension: 'mass', pattern: /(?:^|[\s(/])(tonnes?|metric\s+tons?)(?=$|[\s)/.,;:])/gi },
  // Length
  { code: 'mm', dimension: 'length', pattern: /(?:^|[\s(/])(mm|millimet(?:er|re)s?)(?=$|[\s)/.,;:])/gi },
  { code: 'cm', dimension: 'length', pattern: /(?:^|[\s(/])(cm|centimet(?:er|re)s?)(?=$|[\s)/.,;:])/gi },
  { code: 'm', dimension: 'length', pattern: /(?:^|[\s(/])(met(?:er|re)s?)(?=$|[\s)/.,;:])/gi },
  { code: 'in', dimension: 'length', pattern: /(?:^|[\s(/])(inches|inch)(?=$|[\s)/.,;:])/gi },
  { code: 'ft', dimension: 'length', pattern: /(?:^|[\s(/])(ft|feet|foot)(?=$|[\s)/.,;:])/gi },
  // Volume
  { code: 'L', dimension: 'volume', pattern: /(?:^|[\s(/])(lit(?:er|re)s?)(?=$|[\s)/.,;:])/gi },
  { code: 'mL', dimension: 'volume', pattern: /(?:^|[\s(/])(ml|millilit(?:er|re)s?)(?=$|[\s)/.,;:])/gi },
  { code: 'gal', dimension: 'volume', pattern: /(?:^|[\s(/])(gal|gallons?)(?=$|[\s)/.,;:])/gi },
  // Count / Percentage / Time
  { code: 'pcs', dimension: 'count', pattern: /(?:^|[\s(/])(pcs|pieces|units?|ea|each|boxes|cartons)(?=$|[\s)/.,;:])/gi },
  { code: '%', dimension: 'percentage', pattern: /(%|\bpercent(?:age)?\b)/gi },
  { code: 'hrs', dimension: 'time', pattern: /(?:^|[\s(/])(hrs?|hours?)(?=$|[\s)/.,;:])/gi },
  { code: 'days', dimension: 'time', pattern: /(?:^|[\s(/])(days?)(?=$|[\s)/.,;:])/gi },
];

export function detectUnitsInText(text: string, source: EvidenceSourceKind): ObservedUnitToken[] {
  if (!text) return [];
  const found: ObservedUnitToken[] = [];
  const seen = new Set<string>();
  for (const rule of UNIT_RULES) {
    // Only check single-letter 'g' or '%' in suffix/prefix/parentheticals to avoid false positives
    const matches = text.matchAll(rule.pattern);
    for (const match of matches) {
      const raw = match[1] ?? match[0];
      const key = `${rule.code}:${source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ value: rule.code, dimension: rule.dimension, raw, source });
    }
  }
  // Exact standalone suffix/prefix tokens like "g" or "m" or "L" or "in"
  if (source === 'suffix' || source === 'prefix') {
    const trimmed = text.trim();
    const exactUnitMap: Record<string, { code: string; dimension: UnitDimension }> = {
      g: { code: 'g', dimension: 'mass' },
      m: { code: 'm', dimension: 'length' },
      L: { code: 'L', dimension: 'volume' },
      l: { code: 'L', dimension: 'volume' },
      in: { code: 'in', dimension: 'length' },
    };
    const exact = exactUnitMap[trimmed];
    if (exact && !seen.has(`${exact.code}:${source}`)) {
      found.push({ value: exact.code, dimension: exact.dimension, raw: trimmed, source });
    }
  }
  return found;
}

const DATE_FORMAT_RULES: { format: string; pattern: RegExp }[] = [
  { format: 'DD/MM/YYYY', pattern: /\b(DD\s*[/-]\s*MM\s*[/-]\s*YYYY|d{1,2}\/m{1,2}\/y{2,4})\b/gi },
  { format: 'MM/DD/YYYY', pattern: /\b(MM\s*[/-]\s*DD\s*[/-]\s*YYYY|m{1,2}\/d{1,2}\/y{2,4})\b/gi },
  { format: 'YYYY-MM-DD', pattern: /\b(YYYY\s*[/-]\s*MM\s*[/-]\s*DD|ISO\s*8601)\b/gi },
];

export function detectDateFormatsInText(text: string, source: EvidenceSourceKind): ProvenancedToken[] {
  if (!text) return [];
  const found: ProvenancedToken[] = [];
  const seen = new Set<string>();
  for (const rule of DATE_FORMAT_RULES) {
    const matches = text.matchAll(rule.pattern);
    for (const match of matches) {
      const key = `${rule.format}:${source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ value: rule.format, raw: match[1] ?? match[0], source });
    }
  }
  return found;
}

export function detectNumericLocaleInText(text: string, source: EvidenceSourceKind): ProvenancedToken[] {
  if (!text) return [];
  const found: ProvenancedToken[] = [];
  if (/\b\d{1,3}(?:\.\d{3})+,\d{2}\b/.test(text) || /comma\s+decimal|decimal\s+comma|de-DE|fr-FR|es-ES/i.test(text)) {
    found.push({ value: 'comma-decimal', raw: text.slice(0, 60), source });
  }
  if (/\b\d{1,3}(?:,\d{3})+\.\d{2}\b/.test(text) || /dot\s+decimal|decimal\s+point|en-US|en-MY|en-GB/i.test(text)) {
    found.push({ value: 'dot-decimal', raw: text.slice(0, 60), source });
  }
  return found;
}

/**
 * Normalizes a raw DOM capture into a canonical, redacted ObservedFieldEvidence
 * object with explicit conflict detection and a deterministic versioned digest.
 * Deliberately excludes banners, timestamps, DOM coordinates, and CSS styling.
 */
export function buildObservedFieldEvidence(
  raw: RawDomFieldCapture,
  sensitiveValues: readonly string[] = [],
): ObservedFieldEvidence {
  const clean = (value: string) => redactEvidenceText(value, sensitiveValues);
  const cleanList = (values: readonly string[]) =>
    values.map(clean).filter(Boolean);

  const visibleLabels = cleanList(raw.visibleLabels);
  const ariaLabel = clean(raw.ariaLabel);
  const ariaLabelledBy = cleanList(raw.ariaLabelledBy);
  const ariaDescribedBy = cleanList(raw.ariaDescribedBy);
  const associatedHelp = cleanList(raw.associatedHelp);
  const prefixText = clean(raw.prefixText);
  const suffixText = clean(raw.suffixText);
  const placeholder = clean(raw.placeholder);
  const groupLegend = clean(raw.groupLegend);
  const pageHeading = clean(raw.pageHeading);

  const sourcesToInspect: { text: string; source: EvidenceSourceKind }[] = [
    ...visibleLabels.map(text => ({ text, source: 'visible-label' as const })),
    ...(ariaLabel ? [{ text: ariaLabel, source: 'aria-label' as const }] : []),
    ...ariaLabelledBy.map(text => ({ text, source: 'aria-labelledby' as const })),
    ...ariaDescribedBy.map(text => ({ text, source: 'aria-describedby' as const })),
    ...associatedHelp.map(text => ({ text, source: 'associated-help' as const })),
    ...(prefixText ? [{ text: prefixText, source: 'prefix' as const }] : []),
    ...(suffixText ? [{ text: suffixText, source: 'suffix' as const }] : []),
    ...(placeholder ? [{ text: placeholder, source: 'placeholder' as const }] : []),
  ];

  const detectedCurrencies: ProvenancedToken[] = [];
  const detectedUnits: ObservedUnitToken[] = [];
  const detectedDateFormats: ProvenancedToken[] = [];
  const detectedNumericLocales: ProvenancedToken[] = [];

  for (const item of sourcesToInspect) {
    detectedCurrencies.push(...detectCurrenciesInText(item.text, item.source));
    detectedUnits.push(...detectUnitsInText(item.text, item.source));
    detectedDateFormats.push(...detectDateFormatsInText(item.text, item.source));
    detectedNumericLocales.push(...detectNumericLocaleInText(item.text, item.source));
  }
  if (raw.nativeType === 'date') {
    detectedDateFormats.push({ value: 'native-date', raw: 'type=date', source: 'attribute' });
  }

  // Detect internal conflicts WITHOUT discarding any observation!
  const conflicts: SemanticEvidenceConflict[] = [];

  // 1. Distinct visible label vs aria-label / aria-labelledby
  const authoritativeLabelTexts: { text: string; norm: string; source: EvidenceSourceKind }[] = [
    ...visibleLabels.map(text => ({ text, norm: normalizeSemanticLabel(text), source: 'visible-label' as const })),
    ...(ariaLabel ? [{ text: ariaLabel, norm: normalizeSemanticLabel(ariaLabel), source: 'aria-label' as const }] : []),
    ...ariaLabelledBy.map(text => ({ text, norm: normalizeSemanticLabel(text), source: 'aria-labelledby' as const })),
  ].filter(item => Boolean(item.norm));

  const uniqueNormLabels = [...new Set(authoritativeLabelTexts.map(item => item.norm))];
  if (uniqueNormLabels.length > 1) {
    // Allow trivial containment when one adds a format/currency qualifier (e.g. "Total amount" vs "Total amount (MYR)"),
    // but flag any genuinely distinct wording!
    const allContainment = uniqueNormLabels.every(a =>
      uniqueNormLabels.every(b => a === b || a.includes(b) || b.includes(a)),
    );
    if (!allContainment) {
      conflicts.push({
        kind: 'label-mismatch',
        detail: `Conflicting authoritative labels observed: ${authoritativeLabelTexts.map(i => `${i.source}="${i.text}"`).join(' vs ')}.`,
        sources: [...new Set(authoritativeLabelTexts.map(i => i.source))],
      });
    }
  }

  // 2. Conflicting currencies across label / prefix / suffix / help / aria-describedby
  const explicitCurrencies = [...new Set(detectedCurrencies.filter(c => !c.ambiguous && ISO_CURRENCIES.has(c.value)).map(c => c.value))];
  if (explicitCurrencies.length > 1) {
    conflicts.push({
      kind: 'currency-conflict',
      detail: `Conflicting currency indicators observed: ${explicitCurrencies.join(' vs ')}.`,
      sources: [...new Set(detectedCurrencies.filter(c => !c.ambiguous).map(c => c.source))],
    });
  }

  // 3. Conflicting measurement units within the same dimension (or across label & suffix/help)
  const unitsByDim = new Map<UnitDimension, Set<string>>();
  for (const unit of detectedUnits) {
    if (!unitsByDim.has(unit.dimension)) unitsByDim.set(unit.dimension, new Set());
    unitsByDim.get(unit.dimension)!.add(unit.value);
  }
  for (const [dim, codes] of unitsByDim) {
    if (codes.size > 1) {
      conflicts.push({
        kind: 'unit-conflict',
        detail: `Conflicting ${dim} units observed: ${[...codes].join(' vs ')}.`,
        sources: [...new Set(detectedUnits.filter(u => u.dimension === dim).map(u => u.source))],
      });
    }
  }

  // 4. Conflicting explicit text date formats (e.g. DD/MM/YYYY in label vs MM/DD/YYYY in help/placeholder)
  const explicitDateFormats = [...new Set(detectedDateFormats.filter(d => d.value !== 'native-date').map(d => d.value))];
  if (explicitDateFormats.length > 1) {
    conflicts.push({
      kind: 'date-format-conflict',
      detail: `Conflicting date formats observed: ${explicitDateFormats.join(' vs ')}.`,
      sources: [...new Set(detectedDateFormats.filter(d => d.value !== 'native-date').map(d => d.source))],
    });
  }

  // 5. Conflicting numeric decimal conventions
  const numericLocales = [...new Set(detectedNumericLocales.map(n => n.value))];
  if (numericLocales.length > 1) {
    conflicts.push({
      kind: 'numeric-locale-conflict',
      detail: `Conflicting numeric decimal conventions observed: ${numericLocales.join(' vs ')}.`,
      sources: [...new Set(detectedNumericLocales.map(n => n.source))],
    });
  }

  // 6. Indeterminate checkbox state
  if (raw.checkboxState?.indeterminate) {
    conflicts.push({
      kind: 'checkbox-indeterminate',
      detail: 'Checkbox is in an indeterminate state with ambiguous checked/unchecked meaning.',
      sources: ['attribute'],
    });
  }

  const options = raw.options?.map(opt => ({
    // Preserve static UI enum values/labels while still stripping URLs, emails, and high-entropy tokens
    value: redactEvidenceText(opt.value, []),
    label: redactEvidenceText(opt.label, []),
    selected: Boolean(opt.selected),
  }));

  const normalizedCore = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    nativeTag: raw.nativeTag.toLowerCase(),
    nativeType: raw.nativeType.toLowerCase(),
    nativeRole: raw.nativeRole.toLowerCase(),
    visibleLabels: visibleLabels.map(normalizeText),
    ariaLabel: normalizeText(ariaLabel),
    ariaLabelledBy: ariaLabelledBy.map(normalizeText),
    ariaDescribedBy: ariaDescribedBy.map(normalizeText),
    associatedHelp: associatedHelp.map(normalizeText),
    prefixText: normalizeText(prefixText),
    suffixText: normalizeText(suffixText),
    // Note: placeholder is only included in digest when it conveys format/currency/unit hints OR when no authoritative label exists,
    // so cosmetic placeholder tweaks don't unnecessarily churn semantic fingerprints!
    ...(visibleLabels.length === 0 && !ariaLabel && ariaLabelledBy.length === 0 && placeholder
      ? { fallbackPlaceholder: normalizeText(placeholder), ...(raw.controlName.trim() ? { fallbackControlName: raw.controlName.trim() } : {}) }
      : {}),
    groupLegend: normalizeSemanticLabel(groupLegend),
    locale: raw.locale.trim().toLowerCase(),
    detectedCurrencies: [...new Set(detectedCurrencies.map(c => c.value))].sort(),
    detectedUnits: [...new Set(detectedUnits.map(u => `${u.dimension}:${u.value}`))].sort(),
    detectedDateFormats: [...new Set(detectedDateFormats.map(d => d.value))].sort(),
    detectedNumericLocales: [...new Set(detectedNumericLocales.map(n => n.value))].sort(),
    ...(options ? { options: options.map(o => ({ value: o.value, label: o.label })) } : {}),
    conflicts: conflicts.map(c => ({ kind: c.kind, detail: c.detail })),
  };

  const evidenceDigest = digest(normalizedCore);

  return {
    controlId: raw.controlId,
    controlName: raw.controlName,
    nativeTag: raw.nativeTag.toLowerCase(),
    nativeType: raw.nativeType.toLowerCase(),
    nativeRole: raw.nativeRole.toLowerCase(),
    visibleLabels,
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
    associatedHelp,
    prefixText,
    suffixText,
    placeholder,
    groupLegend,
    pageHeading,
    locale: raw.locale.trim(),
    inputMode: raw.inputMode.trim(),
    pattern: raw.pattern.trim(),
    step: raw.step.trim(),
    ...(options ? { options } : {}),
    ...(raw.checkboxState ? { checkboxState: raw.checkboxState } : {}),
    detectedCurrencies,
    detectedUnits,
    detectedDateFormats,
    detectedNumericLocales,
    conflicts,
    evidenceDigest,
  };
}

/**
 * Captures field-local semantic evidence from a live Playwright ElementHandle.
 * Preserves all visible/accessible labels, aria-labelledby, aria-describedby,
 * associated help, currency prefixes, unit suffixes, native options, checkbox state,
 * and nearest fieldset/group legend without including unrelated banners or timestamps.
 */
export async function captureFieldEvidence(
  handle: ElementHandle<Node>,
  sensitiveValues: readonly string[] = [],
  page?: Page,
): Promise<ObservedFieldEvidence> {
  const raw = await handle.evaluate((node): RawDomFieldCapture => {
    const el = node as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const doc = el.ownerDocument;
    const isVisible = (target: Element | null | undefined): target is HTMLElement => {
      if (!(target instanceof HTMLElement)) return false;
      if (typeof target.checkVisibility === 'function') {
        return target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }
      return target.offsetParent !== null;
    };
    const visibleText = (target: Element | null | undefined) => {
      if (!isVisible(target)) return '';
      return (target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim();
    };
    const referencedTexts = (attr: string) =>
      (el.getAttribute(attr) ?? '')
        .split(/\s+/)
        .filter(Boolean)
        .map(id => visibleText(doc.getElementById(id)))
        .filter(Boolean);

    // 1. Explicit <label for> and wrapping <label> elements (excluding the control's own option text)
    const explicitLabels: string[] = [];
    if ('labels' in el && el.labels) {
      for (const lbl of Array.from(el.labels)) {
        if (!isVisible(lbl)) continue;
        // Clone without descendant inputs/selects/textareas so checkbox/wrapping labels read cleanly
        const clone = lbl.cloneNode(true) as HTMLElement;
        for (const child of Array.from(clone.querySelectorAll('input, select, textarea, .help-block, .form-text'))) {
          child.remove();
        }
        const text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text) explicitLabels.push(text);
      }
    }

    // 2. Single-control group label fallback (only when group contains strictly 1 visible non-hidden control)
    // Prefer outer .form-group/.cell/[data-field-group] over nested .field wrappers so shared CRM cell labels are visible.
    const container = el.closest('.form-group, .cell, [data-field-group]') ?? el.closest('.field');
    let groupControlsCount = 0;
    if (container) {
      groupControlsCount = Array.from(container.querySelectorAll('input, textarea, select')).filter(
        c =>
          isVisible(c) &&
          (c as HTMLInputElement).type !== 'hidden' &&
          !(c !== el && c.closest('.selectize-input, .select2-search')),
      ).length;
    }
    if (explicitLabels.length === 0 && container && groupControlsCount === 1) {
      const containerLabel = container.querySelector('label, .control-label, .field-label');
      const txt = visibleText(containerLabel);
      if (txt) explicitLabels.push(txt);
    }
    // 2b. Classic HTML table-layout form label (<td>Label</td><td><input></td>) when no explicit <label> exists
    if (explicitLabels.length === 0) {
      const td = el.closest('td');
      const prevCell = td?.previousElementSibling;
      let cellText = prevCell && (prevCell.tagName === 'TD' || prevCell.tagName === 'TH') ? visibleText(prevCell) : '';
      if (!cellText && td) {
        const outerTd = td.closest('table')?.parentElement?.closest('td');
        const outerPrev = outerTd?.previousElementSibling;
        if (outerPrev && (outerPrev.tagName === 'TD' || outerPrev.tagName === 'TH')) {
          cellText = visibleText(outerPrev);
        }
      }
      if (cellText) explicitLabels.push(cellText);
    }

    // 3. Associated help text (within the single-control container or explicit data-help-for)
    const describedByIds = new Set((el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean));
    const associatedHelp: string[] = [];
    if (el.id) {
      for (const nodeHelp of Array.from(doc.querySelectorAll(`[data-help-for="${CSS.escape(el.id)}"]`))) {
        if (nodeHelp.id && describedByIds.has(nodeHelp.id)) continue;
        const txt = visibleText(nodeHelp);
        if (txt) associatedHelp.push(txt);
      }
    }
    if (container && groupControlsCount === 1) {
      for (const helpEl of Array.from(container.querySelectorAll('.help-block, .form-text, .field-help, small.hint, [data-field-help]'))) {
        if (helpEl.id && describedByIds.has(helpEl.id)) continue;
        const txt = visibleText(helpEl);
        if (txt && !associatedHelp.includes(txt)) associatedHelp.push(txt);
      }
    }

    // 4. Prefix / suffix markers (input-group addons, adjacent prefix/suffix spans)
    let prefixText = '';
    let suffixText = '';
    const inputGroup = el.closest('.input-group, .field-input-wrap, [data-input-group]');
    if (inputGroup) {
      const children = Array.from(inputGroup.children);
      const elIdx = children.findIndex(child => child === el || child.contains(el));
      if (elIdx > 0) {
        const before = children[elIdx - 1];
        if (before?.matches('.input-group-addon, .input-group-text, .input-prefix, [data-prefix], .currency-prefix, .unit-prefix')) {
          prefixText = visibleText(before);
        }
      }
      if (elIdx >= 0 && elIdx < children.length - 1) {
        const after = children[elIdx + 1];
        if (after?.matches('.input-group-addon, .input-group-text, .input-suffix, [data-suffix], .currency-suffix, .unit-suffix')) {
          suffixText = visibleText(after);
        }
      }
    }
    if (!prefixText && el.previousElementSibling?.matches('[data-prefix], .input-prefix, .currency-prefix, .unit-prefix')) {
      prefixText = visibleText(el.previousElementSibling);
    }
    if (!suffixText && el.nextElementSibling?.matches('[data-suffix], .input-suffix, .currency-suffix, .unit-suffix')) {
      suffixText = visibleText(el.nextElementSibling);
    }

    // 5. Fieldset legend, nearest configured group heading, or enclosing multi-control cell label
    const fieldsetLegend = visibleText(el.closest('fieldset')?.querySelector(':scope > legend'));
    const sharedCellLabel =
      explicitLabels.length === 0 && container && groupControlsCount > 1
        ? visibleText(container.querySelector(':scope > label, :scope > .control-label, :scope > .field-label'))
        : '';
    const sectionHeading =
      fieldsetLegend ||
      visibleText(el.closest('[data-semantic-group]')?.querySelector(':scope > h2, :scope > h3, :scope > legend, :scope > .group-title')) ||
      sharedCellLabel;

    // 6. Native role, tag, type, options, checkbox state
    const nativeTag = el.tagName.toLowerCase();
    const nativeType =
      nativeTag === 'textarea'
        ? 'textarea'
        : nativeTag === 'select'
          ? 'select'
          : ((el as HTMLInputElement).type || 'text').toLowerCase();
    const explicitRole = el.getAttribute('role')?.trim().toLowerCase();
    const nativeRole =
      explicitRole ||
      (nativeTag === 'select'
        ? 'combobox'
        : nativeTag === 'textarea'
          ? 'textarea'
          : nativeType === 'checkbox'
            ? 'checkbox'
            : nativeType === 'number'
              ? 'spinbutton'
              : nativeType === 'date'
                ? 'date'
                : 'textbox');

    const options =
      el instanceof HTMLSelectElement
        ? Array.from(el.options).map(opt => ({
            value: opt.value,
            label: (opt.textContent ?? '').replace(/\s+/g, ' ').trim(),
            selected: opt.selected,
          }))
        : undefined;

    const checkboxState =
      el instanceof HTMLInputElement && nativeType === 'checkbox'
        ? { checked: el.checked, indeterminate: el.indeterminate }
        : undefined;

    const pageHeading = visibleText(doc.querySelector('main h1, form h1, h1'));

    return {
      controlId: el.id || '',
      controlName: el.getAttribute('name') || el.getAttribute('data-name') || '',
      nativeTag,
      nativeType,
      nativeRole,
      visibleLabels: explicitLabels,
      ariaLabel: el.getAttribute('aria-label') || '',
      ariaLabelledBy: referencedTexts('aria-labelledby'),
      ariaDescribedBy: referencedTexts('aria-describedby'),
      associatedHelp,
      prefixText,
      suffixText,
      placeholder: el.getAttribute('placeholder') || '',
      groupLegend: sectionHeading,
      pageHeading,
      locale: el.getAttribute('lang') || doc.documentElement.getAttribute('lang') || '',
      inputMode: el.getAttribute('inputmode') || '',
      pattern: el.getAttribute('pattern') || '',
      step: el.getAttribute('step') || '',
      ...(options ? { options } : {}),
      ...(checkboxState ? { checkboxState } : {}),
    };
  });

  // Also check if page has an explicit lang if element had none (no-op if already captured)
  void page;
  return buildObservedFieldEvidence(raw, sensitiveValues);
}

export function primaryObservedLabel(evidence: ObservedFieldEvidence): string {
  return (
    evidence.visibleLabels[0] ||
    evidence.ariaLabelledBy[0] ||
    evidence.ariaLabel ||
    evidence.placeholder ||
    ''
  );
}

export function summarizeEvidenceForDisplay(evidence: ObservedFieldEvidence): Record<string, unknown> {
  return {
    controlId: evidence.controlId || undefined,
    controlName: evidence.controlName || undefined,
    nativeType: evidence.nativeType,
    nativeRole: evidence.nativeRole,
    visibleLabels: evidence.visibleLabels,
    ariaLabel: evidence.ariaLabel || undefined,
    ariaLabelledBy: evidence.ariaLabelledBy.length ? evidence.ariaLabelledBy : undefined,
    ariaDescribedBy: evidence.ariaDescribedBy.length ? evidence.ariaDescribedBy : undefined,
    associatedHelp: evidence.associatedHelp.length ? evidence.associatedHelp : undefined,
    prefixText: evidence.prefixText || undefined,
    suffixText: evidence.suffixText || undefined,
    groupLegend: evidence.groupLegend || undefined,
    locale: evidence.locale || undefined,
    detectedCurrencies: evidence.detectedCurrencies.map(c => `${c.value} (${c.source})`),
    detectedUnits: evidence.detectedUnits.map(u => `${u.value}/${u.dimension} (${u.source})`),
    detectedDateFormats: evidence.detectedDateFormats.map(d => `${d.value} (${d.source})`),
    conflicts: evidence.conflicts,
    evidenceDigest: evidence.evidenceDigest,
  };
}

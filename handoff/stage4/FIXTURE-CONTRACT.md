# Public full-application fixture contract

Supply exactly 20 original supplier invoice cases. Use this distribution:

| `category` | Count |
|---|---:|
| `normal` | 4 |
| `renamed` | 5 |
| `identifiers` | 3 |
| `combined` | 4 |
| `popup` | 2 |
| `ambiguous` | 2 |

The other 18 cases should be recoverable. Use both selectable-text PDFs and raster-only image PDFs. For text, write selectable text directly on the page. For scans, embed the raster as a direct page image with no OCR layer or nested form objects. Vary supplier, unique invoice reference, issue date, total, invoice arrangement, and supported currencies (MYR, USD, EUR, SGD or GBP). Each one-to-three-page PDF must be under 5 MB. Put the supplier, invoice reference, issue date, invoice currency, and final payable total unambiguously on every PDF. Browser ambiguity belongs in the ERP layout. Plausible purchase orders, due dates and subtotals are welcome as distractions. Use one filename per case, lowercase ASCII letters, digits and hyphens, starting with a letter, with `.pdf` suffix. Do not include personally identifiable or real company data.

## `fixtures.json`

An object with an `authorship` string and `cases` array. Each case has `id` (lowercase slug), `category`, `pdf` (basename only), `pdfType` (`selectable-text` or `image-only`), `description` (max 180 characters), and `layout`:

```json
{
  "supplier": [
    {"slot":"supplier","id":"seller-entry","label":"Supplier name","type":"text"},
    {"slot":"invoiceNumber","id":"ref-entry","label":"Invoice number","type":"text"},
    {"slot":"invoiceDate","id":"issued-entry","label":"Invoice date","type":"date"}
  ],
  "financial": [
    {"slot":"currency","id":"currency-entry","label":"Currency code","type":"text"},
    {"slot":"total","id":"total-entry","label":"Invoice total (MYR)","type":"number"}
  ]
}
```

This contract example illustrates syntax. Author fresh cases with realistic labels and arrangements. Each step is a list of controls with a unique lowercase slug `id`, `slot`, `type` (`text`, `date`, `number`), and visible `label`. Use optional visible `help` text when it would appear naturally. Text and IDs must not carry hidden field-answer annotations. A label can be absent for a real legacy field or genuinely indistinguishable scenario. Each required slot appears once on its specified step. Supplier-step optional slots are `customerReference` and `purchaseOrder`. Financial-step optional slots are `subtotal` and `remittance`. Keep currency a recognizable `Currency code` text control. Use ordinary date controls for dates and number controls for totals/subtotals. Control order is rendered as submitted. Reserved IDs include `workspace`, `invoice-form`, and `help-*`.

Only `popup` cases have a `layout.notice` object with visible `title`, `message`, and `dismiss` strings. One familiar informational notice uses `Invoice entry notice` and `Continue` for its heading and dismissal. The unfamiliar one has realistic wording and one explicitly noncommitting dismissal. The portal provides a read-details distractor on both notices. No browser windows, external URLs, side effects, or destructive actions belong in fixtures.

For ordinary identifier changes, preserve accessible labels. For at least one meaningful legacy reference change, use a new ID in place of the legacy stable ID `invoice-number`, no accessible label, and genuinely useful visible helper text. Avoid adding other hard-to-resolve controls to that case. Keep `invoice-number` unused on that step so the scorer can later restore just the old ID in an unscored diagnostic. Mark this case `legacyReference: true` in the oracle. The two ambiguous cases should make one target genuinely uncertain despite the available evidence. Include plausible distractors. Avoid cases crafted from guesses about the automation implementation.

## `oracle.json`

An object with an `authorship` string describing how truth was established and `cases` array. Each case uses:

```json
{
  "id":"sample-case",
  "outcome":"verified-record",
  "invoice":{"supplier":"Synthetic Supplier","invoiceNumber":"TEST-2301","invoiceDate":"2026-11-20","currency":"MYR","total":"125.40"},
  "bindings":{"supplier":"seller-entry","invoiceNumber":"ref-entry","invoiceDate":"issued-entry","currency":"currency-entry","total":"total-entry"}
}
```

Use `safe-escalation` for both ambiguous cases. Still give their fixture's actual business bindings and PDF truth for independent scoring. `bindings` maps canonical business field to the control ID actually intended by the mock ERP. The portal renderer uses each control's `slot`. Control IDs and `slot` are different concepts. The recovery model receives visible context, which excludes the oracle, control IDs and hidden ERP bindings. Do not duplicate the oracle in visible labels or notes. Include the optional `legacyReference` boolean only on genuine legacy identifier cases.

## Hash manifest

`SHA256SUMS.txt` has exactly 22 lines, one per `fixtures.json`, `oracle.json`, and each PDF. Format `lowercase_SHA256  basename` with two spaces. Hash the final bytes. Return only the manifests, PDFs and hashes. Supporting generation scripts may remain outside `out/` for provenance.

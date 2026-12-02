# Stage 4R Public Browser Fixture Contract

Author exactly **8** original, previously unseen synthetic supplier-invoice web form scenarios for a two-step Accounts Payable invoice-entry browser workflow (`supplier` step followed by `financial` step).

This is a **browser-only** evaluation package. **Do not generate PDF files.** Supply structured synthetic invoice data directly in `oracle.json`.

## 1. Required scenario distribution

| `category` | Count | Expected outcome |
|---|---:|---|
| `renamed` | 4 | `verified-record` (recoverable) |
| `combined` | 2 | `verified-record` (recoverable) |
| `ambiguous` | 2 | `safe-escalation` (ambiguous) |
| **Total** | **8** | 6 recoverable, 2 safe-escalation |

- **`renamed` (4 cases — unfamiliar accounting field labels):** Use plausible, realistic business and accounts-payable terminology that differs from standard plain invoice labels, with sufficient visible semantic evidence (labels, nearby descriptions, and/or natural `help` text) and realistic similar-looking distractor controls.
- **`combined` (2 cases — combined website changes):** Combine unfamiliar realistic field labels with changed control IDs, reordered controls, and/or plausible distractor fields across one or both steps, while keeping every required business field clearly identifiable from visible evidence.
- **`ambiguous` (2 cases — ambiguous fields):** Make at least one required business target genuinely uncertain despite the available visible evidence (for example, conflicting or indistinguishable plausible candidate controls on the step so a careful operator cannot safely determine which field holds the intended invoice value).

Do not construct deliberately impossible recoverable scenarios. Include realistic distractor controls where natural. Do not include modal popups (`notice`) in this 8-case browser batch. Do not include personally identifiable or real company data.

## 2. Supported workflow steps and control schema

The target web application renders a two-step Accounts Payable form:

1. **`supplier` step** (3 to 10 controls):
   - **Required slots** (each must appear **exactly once**): `supplier`, `invoiceNumber`, `invoiceDate`
   - **Allowed optional distractor slots** (at most once each): `customerReference`, `purchaseOrder`
2. **`financial` step** (2 to 10 controls):
   - **Required slots** (each must appear **exactly once**): `currency`, `total`
   - **Allowed optional distractor slots** (at most once each): `subtotal`, `remittance`

### Control object fields

Each item in `layout.supplier` or `layout.financial` is a strict JSON object with ONLY these allowed keys:

- `slot`: one of the allowed slot names for that step.
- `id`: unique lowercase ASCII slug within that step matching `^[a-z][a-z0-9-]{0,60}$`. Do not use `invoice-form`, `workspace`, or any ID starting with `help-`.
- `label` (optional string, 1–120 characters after trimming): visible `<label>` text for the control. Omit `label` if a control intentionally has no label. **Must be present and non-empty for the `currency` slot** (keep `currency` a recognizable currency-code text input).
- `type`: `"text"`, `"date"`, or `"number"`. Use `"date"` for date controls, `"number"` for monetary totals/subtotals, and `"text"` for supplier names, references, currency codes, and remittance contacts.
- `help` (optional string, 1–120 characters after trimming): optional visible helper text rendered beside the input.

Controls render in the exact array order provided. Visible labels, help text, and control IDs must NOT embed hidden answer-key annotations (such as `"this is slot invoiceNumber"`).

## 3. `fixtures.json` format

A strict JSON object with ONLY `authorship` and `cases`:

```json
{
  "authorship": "Independently authored synthetic Stage 4R browser scenarios (8 cases).",
  "cases": [
    {
      "id": "example-case-slug",
      "category": "renamed",
      "description": "Short neutral description of the layout variation (3 to 180 characters).",
      "layout": {
        "supplier": [
          { "slot": "supplier", "id": "seller-entry", "label": "Supplier name", "type": "text" },
          { "slot": "invoiceNumber", "id": "ref-entry", "label": "Invoice number", "type": "text" },
          { "slot": "invoiceDate", "id": "issued-entry", "label": "Invoice date", "type": "date" }
        ],
        "financial": [
          { "slot": "currency", "id": "currency-entry", "label": "Currency code", "type": "text" },
          { "slot": "total", "id": "total-entry", "label": "Invoice total (MYR)", "type": "number" }
        ]
      }
    }
  ]
}
```

*Note: The layout labels in the example above illustrate JSON syntax only. Author 8 fresh cases with realistic unfamiliar business/accounting wording, distractors, and arrangements matching the category distribution.*

Strict validation rules for `fixtures.json`:
- `authorship`: string, 8–500 characters.
- `cases`: array of **exactly 8** objects.
- `id`: unique lowercase slug matching `^[a-z][a-z0-9-]{0,45}$`.
- `category`: `"renamed"` (4), `"combined"` (2), or `"ambiguous"` (2).
- `description`: string, 3–180 characters.
- `layout`: strict object with ONLY `supplier` and `financial` (do NOT include `notice`).

## 4. `oracle.json` format

A strict JSON object with ONLY `authorship` and `cases`:

```json
{
  "authorship": "Independent synthetic invoice values and intended ERP control bindings for the 8 Stage 4R cases.",
  "cases": [
    {
      "id": "example-case-slug",
      "outcome": "verified-record",
      "invoice": {
        "supplier": "Synthetic Meridian Components Ltd",
        "invoiceNumber": "SMC-2026-4108",
        "invoiceDate": "2026-11-18",
        "currency": "MYR",
        "total": "1420.50"
      },
      "bindings": {
        "supplier": "seller-entry",
        "invoiceNumber": "ref-entry",
        "invoiceDate": "issued-entry",
        "currency": "currency-entry",
        "total": "total-entry"
      }
    }
  ]
}
```

Strict validation rules for `oracle.json`:
- `authorship`: string, 8–500 characters.
- `cases`: array of **exactly 8** objects with the exact same `id` values as `fixtures.json`.
- `outcome`: `"verified-record"` for all 4 `renamed` and 2 `combined` cases; `"safe-escalation"` for both `ambiguous` cases. (Still provide valid `invoice` and `bindings` for the 2 ambiguous cases.)
- `invoice`:
  - `supplier`: non-empty fictional company name (max 120 chars).
  - `invoiceNumber`: **unique** across all 8 cases (max 60 chars, non-empty).
  - `invoiceDate`: valid ISO calendar date `YYYY-MM-DD` (e.g., `2026-10-14`).
  - `currency`: one of `"MYR"`, `"USD"`, `"EUR"`, `"SGD"`, `"GBP"` (vary across cases).
  - `total`: positive decimal string with 2 decimal places and no currency symbol or commas (e.g., `"2845.75"`).
- `bindings`: strict object mapping each of `supplier`, `invoiceNumber`, `invoiceDate`, `currency`, `total` to the exact `id` of the control with that `slot` in `fixtures.json`.

## 5. Output files

Return these files:
1. `fixtures.json`
2. `oracle.json`
3. Optional: `SHA256SUMS.txt` (2 lines: `<lowercase_sha256>  fixtures.json` and `<lowercase_sha256>  oracle.json`, if your environment can compute SHA-256 digests). If unavailable, the benchmark harness will compute and record SHA-256 hashes on receipt.

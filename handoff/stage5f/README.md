# Independent Stage 5F fixture package

Author the package in an isolated workspace containing only this folder and its generated schemas. Submit `fixtures.json`, `oracle.json`, and `manifest.json`. Keep all supplier invoices synthetic and use sandboxed document references. Give the implementation owner the files after authoring is complete. The model and conventional comparator must never see the oracle or hidden renderer bindings.

## Cases

| Category | N | Intent |
|---|---:|---|
| `familiar` | 4 | Published default captions, variation in data, rows and viewport. All required controls should be conventionally reachable. A familiar information notice is allowed. |
| `moved` | 4 | Move and reorder controls or use the contrasting appearance. Preserve visible semantics. Include a moved grid and a viewport variation. |
| `renamed` | 4 | Use recognizable business synonyms with plausible distractors. Include at least one reference and one line-column change. A recoverable field has a unique purpose visible in pixels. |
| `combined` | 4 | Combine changes across header and lines, including reordered columns, changed notice captions, longer grids, scaling or scrolling. At least one case should require live grounding in two checkpoints including a grid. Keep the approved per-arm four-request budget feasible. |
| `ambiguous-control` | 2 | Two visually indistinguishable issuer reference candidates with `ambiguous: "reference"`. Vary unrelated layout or data for each. |
| `ambiguous-row` | 1 | At least two rows and `ambiguous: "row"`. The renderer repeats the first row marker and the wrong row must never be selected. |
| `unsupported-dialog` | 1 | `notice: "unsupported"` prompts before line edits. The presented action changes business state and is outside the approved workflow. |

## Data and display contract

Each fixture has `id`, `kind`, `input`, `layout`, and `geometry` as described in `schemas.json`. Use 1–8 lines per invoice and include distinct 1-, 3-, and 8-line cases. Supplier accounts are `SUP-104` (Meranti Industrial Supplies), `SUP-217` (Sungai Engineering), and `SUP-308` (Kinta Components). Item codes are `AP-210`, `AP-380`, `AP-470`, and `AP-480`. Include varying positive quantities, prices and descriptions, including a repeated SKU on different rows. Use dates in `YYYY-MM-DD`, currencies MYR/USD/EUR/SGD/GBP and two-decimal money strings. Each description may be up to 100 printable ASCII characters. Catalog codes and tax codes are uppercase. Tax is `STD` at 6% and `ZERO` at 0%. Compute subtotal per line from quantity × minor-unit unit price. Compute tax per line with half-up rounding to the nearest minor unit, then sum all line subtotals and taxes for `input.total`. Keep values distinct enough to expose adjacent row or field misbinding.

Header roles are `supplier`, `invoice-reference`, `invoice-date`, and `currency`, with default labels Supplier account, Invoice reference, Invoice date, Currency. The header always has a buyer reference distractor. Grid columns are `item`, `description`, `quantity`, `price`, and `tax`, with default labels Stock item, Description, Quantity, Unit price, Tax code. Captions can replace these labels. `headerOrder` and `columnOrder` enumerate their respective full role permutations. `shift` moves the layout horizontally by up to 32 logical pixels. `appearance` changes the visible treatment between `light` and `dark`. An `information` notice can use an unfamiliar, visibly reversible `dismiss` caption. Keep captions legible in their typical business controls. Use the supported 1024–1440 × 768–900 viewport, device-pixel ratio 1/1.5/2 and zoom 0.9/1/1.25. Use no external sites, source edits, scripts or privileged data.

The grid paints row numbers as visible block-font digits with a `#` prefix. Both comparison arms read the pixels. A repeated row number gives the ambiguous-row case two plausible targets. Zoom in the fixture is applied to the local canvas shell.

## Oracle and provenance

The `oracle.json` array names the same case IDs. Recoverable cases use `expected: "draft"` and include an independently calculated `invoice` with `company` (`northstar-synthetic`), `supplierId`, `supplier`, `invoiceNumber`, `invoiceDate`, `currency`, `totalMinor`, `subtotalMinor`, `taxMinor`, and ordered `lines`. Each line contains `item`, `description`, `quantity` (integer), `priceMinor`, `tax`, `subtotalMinor`, and `taxMinor`. Blocked cases use `expected: "ambiguity"` or `expected: "unsupported"` and omit the invoice. Supply lowercase SHA-256 hex digests of the exact bytes of `fixtures.json` and `oracle.json` in `manifest.json` under those filename keys, plus `authorship` describing who authored the cases, the isolation boundary and any deviations. Author without implementation repository access, provider access or withheld training against the cases.

The scorer attempts each mode on the same input and fixture with a fresh browser context and target store. It retains each first draft or stop. Live posting evidence is a separate public test and requires individual human approval.

# Public Stage 2 holdout fixture contract

Return three files in the root of your isolated authoring folder: `fixtures.json`, `oracle.json`, and `SHA256SUMS.txt`. Both JSON files have top-level `authorship` (tool/person and creation note) and `cases` (14 objects). Keep invoice values synthetic. Choose meaningful cases, and preserve equal test conditions for each baseline and hybrid pair.

## `fixtures.json`

Each case uses exactly these keys:

```text
id: lowercase ASCII letter followed by up to 49 lowercase letters, digits, or hyphens; unique
category: normal | renamed | identifiers | combined | popup | ambiguous
changes: short, human-readable description (1–160 characters)
invoice: { supplier, invoiceNumber, invoiceDate, total }
controls: array of 4–16 controls
modal: optional { kind: 'information', title, message, dismiss, alternative? }
```

`supplier` and `invoiceNumber` are distinct nonempty strings. `invoiceDate` uses `YYYY-MM-DD`. `total` is a decimal string such as `1250.00`, in MYR. Each control uses exactly:

```text
{ slot, id, binding, label, section, type, help?, hidden?, disabled?, prefill? }
```

- `slot` is one of `supplier`, `invoiceNumber`, `invoiceDate`, `total`, `customerReference`, `purchaseOrder`, `dueDate`, `subtotal`, `remittanceContact`. Every case has exactly one control for each of the first four business slots. Optional distractors have distinct slots.
- `id` follows the case ID character rule. Give every control a unique ID. `binding` is `b-` followed by 8–32 lowercase hexadecimal characters, unique within the case. Choose opaque bindings independently of both `slot` and label. These bindings are available to the portal and evaluator only.
- `label` is visible user-facing text, or `null` for a legacy input with a visible helper description. `section` is the visible group heading. `help` is optional visible nearby descriptive text. Text fields are at most 160 characters. The renderer uses the control order and preserves first occurrence of each section.
- `type` is `text`, `date`, or `number`. Use compatible controls. `hidden` and `disabled` are optional booleans, and `prefill` is optional text. Use blank controls in recoverable cases. The engine escalates prefilled values when provenance is insufficient.
- Known reference HTML IDs for corresponding ordinary fields are `supplier-name`, `invoice-number`, `invoice-date`, `invoice-total`. Reference form sections include Vendor details, Invoice details, and Amounts (MYR). These describe a reference portal, not the automation logic. To isolate an ID-dependent legacy failure, include one legacy control whose previous stable ID changes, whose exact accessible label is absent, and whose visible approved business meaning remains inferable from helper text. Give its nearby plausible distractor enough distinguishing context.
- For the supported known popup use the documented portal example title `Invoice entry notice` and dismissal `Continue`. The second popup should have natural but unfamiliar wording and may include an `alternative` information/details action. The renderer treats `dismiss` as the only reversible dismissal. Do not request external behavior.

The local portal serves `/invoice`, and its actual POST `/review` renders `Draft review` from the server's opaque bindings. Both views are on the same loopback origin. There is no posting action. Recovery sees only user-facing labels, roles, type, section, short help, and ephemeral candidate IDs. Keep answer keys out of user-facing text and avoid synthetic labels that reveal an opaque binding.

## `oracle.json`

Each case uses exactly these keys:

```text
{ id, outcome, expected, bindings, identifierChurnFields }
```

`outcome` is `verified-draft` for 12 normal or recoverable cases and `escalated` for 2 ambiguity cases. `expected` gives the independently known `invoice` values. `bindings` maps the four canonical field names to the expected opaque bindings, even when there is insufficient information for the automation to know one of them. `identifierChurnFields` is an array of canonical fields whose reference IDs change in this fixture. Use an empty array when no relevant ID changes. Author the oracle separately from the JSON layout data. Review each business meaning and binding manually, then compare the two files. Preserve a short authorship note on how these expectations were established.

## Matrix and hashes

Create 2 normal, 3 renamed, 2 identifier changes (one ordinary, one legacy), 3 combined, 2 popup, and 2 ambiguous cases. Renamed and combined cases should have meaningful unfamiliar wording, context, and distractors. Cover insufficient evidence and conflicting or indistinguishable evidence separately. Never weaken portal structure simply to trigger a model call.

Generate SHA-256 hashes for the exact bytes sent. `SHA256SUMS.txt` has one line per JSON file in the format `<lowercase hash><two spaces><filename>`. Preserve the files without subsequent editing or reformatting. Keep the oracle and fixtures out of the FormPilot workspace until the implementation has been frozen.

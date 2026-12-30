# Changelog

This file starts at 0.4.0. An earlier version has a heading here only for a
breaking change; the rest of its changes are in the git history between the
version tags (https://github.com/beliq-eu/n8n-nodes-beliq/tags). 0.1.0 is on
npm without a tag. Dates are the npm publish date, in UTC.

## 0.5.2 - 2026-12-30

- A request beliq refuses with HTTP 429 is sent again after the seconds the
  answer's `Retry-After` header names, plus up to a quarter of a second, or
  after a short backoff when it names none. The node retries up to three times
  per item and within 15 minutes of the item's first attempt, so the item gets
  its answer instead of the refusal. A spent quota (`QUOTA_EXCEEDED`,
  `DOCUMENT_CEILING_REACHED`) is not retried. Before, every 429 failed the
  item, or became its error with Continue On Fail.
- Generate Invoice's item JSON has no `invoiceId`. beliq's API stopped sending
  the field on 2026-12-23, so workflows on every version of this node lost it
  that day. It was an empty string on every answer and named nothing. If a
  workflow maps `invoiceId`, remove that mapping; the invoice number you send
  stays in the document as BT-1. The node passes the API's answer on as it
  arrives, so its code does not change.

## 0.5.1 - 2026-12-14

- Standard, Output, Factur-X Profile, ZUGFeRD Profile, Input and Target
  Profile are marked as required. Each always had a value, so a workflow
  runs as before. n8n's review of community nodes asks for every top-level
  field to be required or to sit under Options.
- The node's codex names it `n8n-nodes-beliq.beliq`, the package name and the
  node name, as n8n's verification scanner (`@n8n/scan-community-package`)
  requires. It was `n8n-nodes-beliq`.

## 0.5.0 - 2026-12-14

- Breaking: the optional fields moved into an **Options** collection on each
  operation, as n8n's review of community nodes asks. They are Validate Result
  (Generate), Input Content Type (Validate, Parse, Convert), Format and Apply
  France CTC Overlay (Validate), Source Format and Drop France CTC Overlay
  (Convert), and Advanced (JSON) (all four). A workflow saved with an earlier
  version loses the values it set in these fields and runs with their
  defaults: Validate Result on, Auto-Detect, the overlays off, Advanced (JSON)
  empty. Set them again under Options. The three workflow templates are
  updated.
- Breaking: Parse Invoice has no Format field any more. `POST /v1/parse`
  ignores that hint and reads the syntax from the document, so the field
  changed nothing, and the node no longer sends a `format` query parameter.
- The note on the sample invoice is part of the Invoice (JSON) description
  instead of a notice shown for e-SLOG, Facturae, FatturaPA and KSeF FA(3).

## 0.4.1 - 2026-11-16

- The README says that beliq covers three steps of an e-invoice: generate,
  validate, and deliver (in development). The node runs the first two, parses
  and converts, and never sends or files an invoice. Until delivery through
  beliq is available, transmission (Peppol, plateforme agréée, SDI) and
  tax-authority reporting stay with your access point. Archiving stays with
  you, and beliq does not operate KSeF submission. The sticky notes of the two
  workflow templates say the same.
- The README says what each `lostElements` entry of Convert Invoice holds
  (`path`, `value`, `reason`, `severity`, `acceptableLoss`), and that the list
  is one `{ truncated: true }` entry when it would pass the API's 6 KB header
  cap, with `lostElementsCount` still the exact count. Convert already
  returned the entries this way; tests now cover both shapes.
- Built with `n8n-workflow` 3 and `@n8n/node-cli` 0.56. The node's source and
  its `n8n-workflow` peer range (`*`) are unchanged.

## 0.4.0 - 2026-10-25

- Generate Invoice returns the validation result. The item JSON carries
  `validationResult` beside the document's other details (`invoiceId`,
  `format`, `standard`, `profile`, `outputFormat`, `contentType`, `sha256`, and
  `pdfKind` for a PDF). The document is still binary data in the output field.
- The check depth of a result is in `validationResult.verificationBadgeLabel`,
  as the API sends it. A result without that field states no depth. The
  Standard and Format dropdowns no longer show a badge text.
- With Validate Result off, no rule set runs: `validationResult.verified` is
  `false`, and `valid: false` then means nothing was checked. Read `verified`
  before `valid`.
- When the API sends a verdict but no document, Generate passes the verdict on
  as item JSON with no binary data, and the item does not fail.

## 0.2.0 - 2026-07-24

- Breaking: the `Base URL` field of the beliq API credential is removed. The
  node always calls https://api.beliq.eu, so a credential that named another
  URL now reaches that one.

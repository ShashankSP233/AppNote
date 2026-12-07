# Round 2: Internal workflow review

## Aim

Assess whether AppNote and docAI let you complete real quotation work accurately
and efficiently. Round 1 focused mostly on display and payment-schedule structure;
this round focuses on the end-to-end workflow and extraction quality.

## Suggested walkthrough

Use a few representative internal quotations: a clean text PDF, a scan or photo,
a multi-page quote, and a quote with a dense item table or unusual commercial
terms. For each, go through upload, extraction review, correction, confirmation,
comparison, vendor selection, and document generation.

For extraction, include a supplier address with a city, an invoice-number-only
reference, and quotations that state GST as included and as extra. Confirm the
printed basic/total values against the source and verify the comparison uses an
inclusive printed total as-is, while adding GST exactly once only when the basis
is exclusive. Check dense tables where Amount is a separate column.

## Record each finding

- Where you were and what you were trying to do.
- What you expected and what actually happened.
- Which fields or line items needed correction, and what you observed about the source document.
- Whether the problem blocked completion, caused rework, or was only inconvenient.
- How often it happened and the shortest steps to reproduce it.
- For extraction issues, note the source/method and docAI model/prompt revision shown in the report.

Avoid copying vendor names, tax IDs, bank information, or full quotation text into
the review notes. Use a quotation reference or a sanitized description instead.

## Prioritize after the walkthrough

1. Blockers or silent data loss.
2. Incorrect figures, vendor identity, or line mapping that could affect a decision.
3. Repeated friction that slows normal work.
4. Isolated cosmetic or preference changes.

Keep the finding separate from its proposed fix. Group repeated symptoms first;
then decide whether each group needs an AppNote workflow change, a deterministic
parser rule, a docAI prompt/model evaluation, or no change.

## Extraction feedback report

AppNote records the extraction proposal and confirmed values when an extracted
quotation is confirmed. The monthly report aggregates extraction method/model,
commonly edited fields, confidence bands, and likely causes inferred from the
correction patterns. These causes are estimates, not reasons supplied by users;
the report omits quotation values. Use
`npm run extraction:learn` to generate a report and apply bounded confidence
calibration, and `npm run extraction:report` to read the latest saved report.

The report does not retrain docAI or rewrite parser rules. Use its patterns as
evidence for a deliberate follow-up change, then compare that change against a
held-back set of quotations before relying on it.

# 05. API and Database Reference

## 1. How requests are protected

AppNote is a JSON API with a browser app on top. The browser app in `public/` calls `/api/...` and draws the pages itself. Every API answer is JSON, except the PDF, ZIP and file downloads. Routes are mounted in `src/server.js` in this order: `/api/auth`, `/api` (masters), `/api/notes`, `/api/paynotes`, `/api` (dashboard, quotations, accounts, documents), `/api/integrations`.

Every request passes through these layers, in this order:

| Layer | Where | What it does |
|---|---|---|
| Security headers | `src/server.js` | Content-Security-Policy (scripts, styles, workers and frames only from the app itself and `blob:`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: same-origin`. `Strict-Transport-Security` only when cookies are secure, which is not the case in production today. |
| Body parsing | `express.json`, `express.urlencoded` | Up to 4 MB. File uploads go through multer instead. |
| Session | `express-session` with `PgSessionStore` (table `app_sessions`) | Cookie `ang.sid`: `httpOnly`, `sameSite=lax`, secure only in production or with `SESSION_COOKIE_SECURE=true`. Ends after `SESSION_HOURS` (12) without a request; every request renews it. |
| Public routes | – | `GET /api/health`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, the static files, `/shared/...`, `/vendor/pdfjs/...`, and the page catch-all |
| Signed in | `requireAuth` (`src/middleware.js`) | Not signed in → `401` "Please sign in to continue." Every route file except `auth.js` applies it to all its routes. |
| Role | `requireRole(...)` | Wrong role → `403` "This action needs one of these roles: …". **Admins always pass.** |
| Note state and assignment | `assertNoteEditable`, `assertAccountsStageEditable` (`src/workflow-permissions.js`), and checks inside the handlers | `403` "Only the preparer or an administrator can edit this note before submission." / "Only a reviewer assigned to an open approval stage can edit this note." / `409` for a wrong status |
| CSRF | – | **None.** There is no token. Cross-site form posts are stopped only by the `sameSite=lax` cookie (document 09 #22). |

Responses:

| Response | Meaning |
|---|---|
| `200`/`201` with JSON | Done. Most changes return the whole reloaded note (`{ note }`). |
| `400` `{ error }` | Bad input; the message is meant for the user. Upload limits also answer 400. |
| `401`, `403` | Not signed in, or not allowed |
| `404` "There is nothing at that address." | Unknown `/api` address, or a record that doesn't exist |
| `409` | The record's state doesn't allow it, for example "This note has already been submitted." |
| `422` `{ error, detail: { blocking: [...] } }` | Readiness checks failed. `blocking` lists every reason, and the screen shows them. |
| `429` | Too many wrong passwords |
| `500` "Something went wrong at our end. The details are in the server log." | Unexpected error. The PM2 log has `[error]` and the stack. The details never reach the browser. |
| `502`/`503`/`504` from document routes | Only if Reqflow's PDF can't be fetched and the error isn't caught. Normally the PDF falls back to the saved requisition with a warning. |

## 2. Endpoints (94)

The 9 route files define **93 routes**, and `src/server.js` adds `GET /api/health`: **94 API endpoints**. Three of them always refuse with `409`, because vendors and requisitions moved to Site ERP and Reqflow: `POST /api/vendors`, `PATCH /api/vendors/:id` and `POST /api/requisitions`.

`server.js` also serves, outside `/api`:

- `GET /shared/:file`: only `paynote-calc.js` and `domain.js`, for the browser,
- `GET /vendor/pdfjs/:file`: only the two pdf.js browser files,
- the static files in `public/`,
- a catch-all that returns `index.html` for every other GET address that does not start with `/api/`.

**Who:** All = any signed-in user, P = preparer, C = checker, V = verifier, Ac = accounts, Ap = approver, A = admin (admins pass every role check), Public = no sign-in. "Editor" means the note's preparer while it is a draft, on hold or rejected, or someone with an open step at the current stage (document 04 §2).

### Health (`server.js`, 1)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/health` | Public | Database state, version and reading mode. `503` if the database is unreachable. |

### Auth and users (`routes/auth.js`, 7)

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/login` | Public | Throttled: 5 wrong passwords per username or 20 per address in 15 minutes → locked for 15 minutes. Starts a new session id. |
| POST | `/api/auth/logout` | Public | Ends the session |
| GET | `/api/auth/me` | Public | The signed-in user (or null) and the list of roles |
| POST | `/api/auth/password` | All | Current and new password (8 characters or more) |
| GET | `/api/auth/users` | All | Admins get e-mail and password status too |
| POST | `/api/auth/users` | A | – |
| PATCH | `/api/auth/users/:id` | A | Name, designation, e-mail, role, active, new password. Not your own deactivation, not the last admin. |

### Masters (`routes/masters.js`, 13)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/projects` | All | Local projects table |
| POST | `/api/projects` | P, A | – |
| PATCH | `/api/projects/:id` | P, A | Not recorded in `audit_log` |
| GET | `/api/vendors` | Ac, A | Site ERP vendors **with bank details**, plus AppNote's verification ticks. At most 300. |
| GET | `/api/vendors/:id` | Ac, A | One vendor and the notes it won |
| POST | `/api/vendors` | P, Ac, A | Always `409` "Vendor records are managed in SiteERP." |
| PATCH | `/api/vendors/:id` | P, Ac, A | Always `409` |
| POST | `/api/vendors/:id/verify` | Ac, A | GST, PAN, bank, MSME ticks and a remark (`vendor_reviews`) |
| GET | `/api/requisitions` | All | Old local requisitions table |
| GET | `/api/requisitions/:id` | All | Old local requisitions table |
| POST | `/api/requisitions` | P, C, A | Always `409` "Raise new requisitions in Reqflow." |
| PUT | `/api/requisitions/:id/items` | P, C, A | Replaces the lines of an old local requisition. Not audited. |
| PATCH | `/api/requisitions/:id` | P, C, A | Edits an old local requisition. Not audited. |

### Approval notes (`routes/notes.js`, 18)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/notes` | All | Filters: `status`, `project_id`, `mine=1`, `prepared_by`, `q`, `limit`, `offset` |
| GET | `/api/notes/inbox` | All | Notes waiting on the signed-in user |
| GET | `/api/notes/:id` | All | The whole note: quotations, items, comparison, accounts, steps, readiness |
| POST | `/api/notes` | All (no role check) | Needs `subject` and `source_requisition_id` of an `in_progress` Reqflow requisition. Optional `note_no`. |
| PATCH | `/api/notes/:id` | Editor | Details, LD terms, `note_no` |
| DELETE | `/api/notes/:id` | P (own draft), A (any) | Deletes uploaded files too |
| PUT | `/api/notes/:id/items` | Editor | Replaces the priced schedule. Keeps tax sign-off on lines unchanged for tax. |
| POST | `/api/notes/:id/items/from-quotation` | Editor | Copies a confirmed quotation's lines |
| POST | `/api/notes/:id/select-vendor` | Editor | Needs a reason. May add the vendor to Site ERP (document 06 §1). |
| GET | `/api/notes/:id/criteria/categories` | All | – |
| PUT | `/api/notes/:id/criteria` | Editor | Comparison criteria and scores |
| PUT | `/api/notes/:id/milestones` | Editor | Payment schedule (Annexure C) |
| POST | `/api/notes/:id/request-edits` | C, V, Ac, Ap with an open step; A | Puts the note on hold and clears the Accounts review |
| POST | `/api/notes/:id/submit` | P (own), A | First time: `assignments` per stage. After an edit request: resubmits to every stage. |
| POST | `/api/notes/:id/decision` | The open step's person or role; A | `approved`, `rejected` or `on_hold` (comment needed for the last two) |
| POST | `/api/notes/:id/admin-approve-all` | A | – |
| POST | `/api/notes/:id/resume` | P (own), A | After a hold or rejection |
| GET | `/api/notes/:id/audit` | All | Last 200 `audit_log` rows of the note |

### Quotations and files (`routes/quotations.js`, 12)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/extraction-learning/report` | A | Last learning report |
| POST | `/api/notes/:id/quotations` | Editor | Up to 12 files; reads them unless `extract=false` |
| POST | `/api/quotations/:id/revise` | Editor | New version of a vendor's offer |
| GET | `/api/quotations/:id/versions` | All | – |
| POST | `/api/quotations/:id/reextract` | Editor | Reads the attachment again as a preview; the saved quotation is unchanged until applied |
| PATCH | `/api/quotations/:id` | Editor | Header fields, vendor link, GST treatment |
| PUT | `/api/quotations/:id/items` | Editor | – |
| POST | `/api/quotations/:id/confirm` | Editor | Marks the figures as checked by a person |
| DELETE | `/api/quotations/:id` | Editor | Brings the previous version back |
| POST | `/api/notes/:id/files` | Editor | `kind`: quotation, requisition or other |
| GET | `/api/files/:id` | All | Serves the file inline, or as a download with `download=1`, using the stored file type (document 09 #8) |
| DELETE | `/api/files/:id` | Editor | Not audited |

### Accounts (`routes/accounts.js`, 6)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/tax/sections` | All | TDS/TCS sections, GST rates, disclaimer |
| POST | `/api/notes/:id/tax-verify` | P, Ac, A (and the Accounts-tab rule) | Confirms or corrects GST per line |
| GET | `/api/notes/:id/tax-suggestion` | P, Ac, A (and the Accounts-tab rule) | Suggested TDS/TCS |
| PUT | `/api/notes/:id/accounts` | P, Ac, A (and the Accounts-tab rule) | Checklist, TDS, TCS, GST hold |
| POST | `/api/notes/:id/accounts/confirm` | Ac, A | Records the signer name |
| GET | `/api/notes/:id/accounts/checklist` | P, Ac, Ap, A | GSTIN/PAN cross-checks and the duplicate-payment search |

### Pay Notes (`routes/paynotes.js`, 25)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/paynotes` | All | Approved notes in payment |
| GET | `/api/paynotes/payments` | All | Payments register, with `from` and `to` dates |
| GET | `/api/paynotes/inbox` | All | Pay Notes waiting on the user |
| GET | `/api/paynotes/note/:noteId` | All | One approval note's Pay Notes and ledger |
| POST | `/api/paynotes` | The note's P, A | Only on an approved note |
| GET | `/api/paynotes/:id` | All | – |
| PATCH | `/api/paynotes/:id` | Its P, A, while editable | – |
| PUT | `/api/paynotes/:id/items` | Its P, A, while editable | At most 200 lines |
| PUT | `/api/paynotes/:id/accounts` | Ac with its Accounts step open; A | – |
| POST | `/api/paynotes/:id/accounts/confirm` | Ac with its Accounts step open; A | – |
| DELETE | `/api/paynotes/:id` | Its P, A | Only if it never went through approval |
| POST | `/api/paynotes/:id/cancel` | Its P, A | Reason needed; not with payments recorded |
| POST | `/api/paynotes/:id/ld` | Its P, A, while editable | Final payment only |
| POST | `/api/paynotes/:id/files` | Its P while editable; Ac, A until paid | – |
| DELETE | `/api/paynotes/:id/files/:fileId` | The uploader, A | – |
| POST | `/api/paynotes/:id/original-invoice` | Ac, A | – |
| POST | `/api/paynotes/:id/submit` | Its P, A | – |
| POST | `/api/paynotes/:id/decision` | The open step's person or role; A | – |
| POST | `/api/paynotes/:id/request-edits` | An open step's person; A | – |
| POST | `/api/paynotes/:id/resume` | Its P, A | – |
| POST | `/api/paynotes/:id/payments` | Ac, A | Only while pending payment |
| DELETE | `/api/paynotes/:id/payments/:paymentId` | Ac, A | – |
| GET | `/api/paynotes/:id/audit` | All | – |
| POST | `/api/paynotes/note/:noteId/close` | Ac, A | Reason needed when closing short |
| POST | `/api/paynotes/note/:noteId/closure-decision` | The open closure step | Only for notes already in `pending_closure` |

### Dashboard (`routes/dashboard.js`, 1)

| Method | Path | Who |
|---|---|---|
| GET | `/api/dashboard` | All |

### Documents (`routes/documents.js`, 5)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/notes/:id/document` | All | The approval note PDF; `inline=1` for the on-screen preview. Fetches Reqflow's PDF each time (document 06 §2). |
| GET | `/api/paynotes/:id/document` | All | One Pay Note PDF |
| GET | `/api/notes/:id/bundle` | All | The note plus every Pay Note that counts, in one PDF |
| GET | `/api/notes/:id/annexures` | All | The annexure list, for the screen |
| GET | `/api/notes/:id/package` | All | ZIP: PDF, every original (superseded versions included) and `CONTENTS.txt` |

### Integrations (`routes/integrations.js`, 6)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/integrations/reqflow/outbox` | A | The Reqflow update queue |
| POST | `/api/integrations/reqflow/outbox/retry` | A | Requeues failed updates and sends them |
| GET | `/api/integrations/siteerp/vendors` | All | Site ERP vendors **without** bank details (vendor picker) |
| GET | `/api/integrations/reqflow/projects` | All | – |
| GET | `/api/integrations/reqflow/requisitions` | All | Search, status, project, sort, paging. `for_note=1` lists only `in_progress` ones. |
| GET | `/api/integrations/reqflow/requisitions/:id` | All | One requisition and its lines |

## 3. Database tables (36)

`src/schema.sql` creates **36 tables**, all in the `public` schema of `approval_notes`. Production has exactly these 36 (pgAdmin, 23 Dec 2026). The schemas `fdw_reqflow`, `fdw_siteerp` and `fdw_siteerp_write` hold **6 foreign tables** made by the setup, not by `schema.sql` (document 06).

### Notes and quotations

| Table | What it holds | Key columns |
|---|---|---|
| `approval_notes` | One row per note | `note_no` (unique), `note_seq`, `financial_year`, `subject`, `requisition_source` (`reqflow`), `requisition_source_id`, `source_requisition_snapshot` (JSON copy), `prepared_by`, `selected_quotation_id`, `selection_reason`, `status`, `current_stage`, LD terms (`ld_applicable`, `ld_percentage`, `ld_basis` …), `approved_at`, `closed_at`, `short_closed`, `closure_reason` |
| `quotations` | One vendor offer, one row per version | `note_id`, `vendor_source_id` (Site ERP vendor id, as text), `vendor_name`, `vendor_gstin`, `vendor_pan`, commercial terms, `quoted_basic`, `quoted_total`, `gst_treatment`, `extraction_status` (`extracted` = unconfirmed), `extraction_raw`, `version_no`, `supersedes_id`, `is_superseded`, `is_excluded` |
| `quotation_items` | Quoted lines | `quotation_id`, `description`, `quantity`, `unit`, `rate`, `amount`, `gst_rate`, `is_optional`, `not_quoted`, `needs_review` |
| `quotation_files` | Every uploaded file: quotations, requisition scans, others, and Pay Note invoices | `note_id`, `quotation_id`, `pay_note_id`, `kind`, `original_name`, `stored_name` (file in `uploads\`), `mime_type`, `uploaded_by` |
| `note_items` | The priced schedule | `note_id`, `description`, `quantity`, `rate`, `amount`, `gst_rate`, `tax_verified`, `verified_gst_rate`, `tds_section_override`, `source_requisition_item_id`, `source_quotation_item_id` |
| `comparison_criteria`, `comparison_values` | Non-price criteria and each vendor's score | `category`, `label`, `weight`, `is_mandatory`; `score` (0–10), `complies` |
| `payment_milestones` | The payment schedule (Annexure C) | `milestone`, `percent`, `basis`, `fixed_amount`, `due_offset_days`, `is_retention` |
| `accounts_review` | One row per note: the Accounts checklist | the `*_checked` ticks, TDS and TCS fields, `gst_hold`, `workflow_reviewer_name`, `workflow_reviewed_at` |

### Workflow and history

| Table | What it holds | Key columns |
|---|---|---|
| `workflow_steps` | One row per reviewer per stage of a note | `step_order` (group), `step_type` (`check`, `accounts`, `verify`, `approve_md`, `approve_chairman`, older `approve`), `assignee_id` (empty = anyone with the role), `decision`, `comments`, `override_by` (admin approve-all) |
| `workflow_comment_history` | Every decision comment, kept across rounds | `note_id`, `stage_type`, `actor_name`, `decision`, `comment` |
| `note_edit_requests` | Send-backs to the preparer | `stage_type`, `request_text`, `status` (`pending`, `resubmitted`). Only one pending per note. |
| `audit_log` | Every recorded action, for notes, Pay Notes, users and sign-ins | `note_id`, `user_id`, `user_name`, `action`, `entity`, `entity_id`, `detail` (JSON with before/after), `created_at` |
| `closure_steps` | The older closure sign-off | `step_type` (`accounts`, `approve_md`, `approve_chairman`), `decision` |

### Pay Notes

| Table | What it holds | Key columns |
|---|---|---|
| `pay_notes` | One payment request | `note_id`, `pay_note_no` (unique), `kind`, `milestone_id`, `is_advance`, `is_final`, totals (`bill_total`, `gst_total`, `tds_total`, `gst_on_hold_total`, `amount_payable` …), LD fields, `exceeds_approved`, `accounts_verified_at`, `accounts_signer_name`, `hard_copy_received_on`, `status` |
| `pay_note_items` | Its lines | `invoice_no`, `invoice_date`, `bill_amount`, `gst_amount`, `tds_section`, `tds_amount`, freight fields, `hold_gst`, `net_payable`, and the `*_override` columns |
| `pay_note_payments` | Transfers recorded by Accounts | `paid_from_company`, `paid_from_account`, `payment_mode`, `utr_reference`, `paid_on`, `amount` |
| `pay_note_steps`, `pay_note_comment_history`, `pay_note_edit_requests` | The Pay Note approval chain, kept apart from the notes' tables | as for notes |

### Users, sessions, masters and integration

| Table | What it holds | Key columns |
|---|---|---|
| `users` | Accounts | `username` (unique), `password_hash` (bcrypt), `full_name`, `designation`, `role`, `is_active`, `password_changed_at` |
| `app_sessions` | Sessions | `sid`, `sess` (JSON, including a copy of the user), `expire` |
| `projects` | Local projects. New notes take the project from Reqflow; the list is still used by older notes and screens. | `code`, `name`, `state_code`, `is_active` |
| `vendors` | The old local vendor master, from before Site ERP was linked. Still joined for older quotations. | `name`, `gstin`, `pan`, bank fields |
| `requisitions`, `requisition_items` | Old local requisitions. Final approval still sets a linked one to `closed`. | `requisition_no`, `status` |
| `vendor_reviews` | Accounts' verification ticks on Site ERP vendors | `source_system` (`siteerp`), `source_vendor_id`, `gst_verified`, `pan_verified`, `bank_verified`, `msme_verified` |
| `reqflow_outbox` | Updates waiting to go to Reqflow (only filled when the switch is on) | `requisition_source_id`, `action`, `payload`, `status` (`pending`, `sent`, `failed`), `attempts`, `next_attempt_at`, `last_error` |
| `source_projects`, `source_sites`, `source_requisitions`, `source_requisition_items`, `source_vendors` | Copies filled only by the sync scripts `src/db-sync-reqflow.js` and `src/db-sync-siteerp.js`. They have no npm script, and the app's pages don't read them. | `source_system`, `source_id`, `is_current`, `synced_at` |
| `quotation_extraction_feedback` | What the reader proposed and what the person confirmed | `extraction_source`, `extracted`, `corrected`, `changed_fields`, `extraction_confidence` |
| `extraction_learning_weights`, `extraction_learning_runs` | Confidence adjustment per reader, and each learning run's report | `confidence_adjustment`; `findings`, `changes_applied` |

Uploaded files are stored in `uploads\` under names such as `2026-12-07T07-24-18-594Z-212762386aa4.pdf`. The database holds the name (`quotation_files.stored_name`), so a database backup without `uploads\` loses every attachment.

## 4. Schema changes

There is no migration runner.

- `src/schema.sql` is written to be run again and again: every table is `CREATE TABLE IF NOT EXISTS`, and later changes are appended as `ALTER TABLE … ADD COLUMN IF NOT EXISTS` or as a dropped and re-added `CHECK` constraint.
- `npm run db:init` (`src/db-init.js`) runs the whole file, then a few extra statements and data fix-ups (document 03 §6).
- Nothing runs it at start-up. If the code expects a column that isn't there, the page fails with `[error] column "…" does not exist` in the log.

Rules for a schema change:

1. **Append** to the end of `schema.sql`, using `IF NOT EXISTS`. Never edit an earlier `CREATE TABLE` to add a column: databases that already have the table would never get it.
2. Never drop or rename a column that production uses. Older code keeps working on a newer schema only if changes are additions.
3. Try `npm run db:init` twice on a copy of production data. The second run must change nothing and must not fail.
4. On production, apply it as described in document 03 §6: back up, run with an administrator URL, then **grant the new tables to `approval_note_runtime`**.
5. A new value in a status list needs both the `DROP CONSTRAINT IF EXISTS` and `ADD CONSTRAINT` lines, as the existing ones do.
6. Changes to the foreign tables are not schema changes here. They come from re-importing (document 06 §1).

### Writing SQL in this code

- `query`, `one`, `many` and `tx` in `src/db.js`. Parameters are `$1`, `$2` … and are never pasted into the SQL text.
- `tx(async () => …)` runs the function in a transaction. Any `query` called inside it, however deep, joins that transaction (AsyncLocalStorage). Use it whenever more than one row changes.
- NUMERIC and BIGINT come back as JavaScript numbers. DATE comes back as text (`YYYY-MM-DD`), so a date never moves with the time zone.
- Foreign tables (`fdw_*`) are queried like local tables, but every query goes to the other database. A failure there throws like any SQL error.

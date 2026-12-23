# 06. Integrations

AppNote depends on three other systems, all on the same Server PC, and on one internet download:

1. **Site ERP**: AppNote reads the vendor master live and inserts new vendors, through PostgreSQL foreign tables (§1).
2. **Reqflow**: AppNote reads requisitions live through foreign tables, fetches Reqflow's official requisition PDF from its API, and can send status updates back. That last part is **switched off** (§2).
3. **docAI**: the local AI quotation reader, called over HTTP (§3).
4. **tesseract.js** downloads its OCR language file from the internet the first time OCR runs (§4).

It also shares the Server PC with the company's other apps (§5). Section 6 lists where this document differs from what the Site ERP and Reqflow handover packs say about AppNote.

AppNote sends no e-mail or SMS and has no scheduled exports.

## How the database links were made

Everything that reaches another database was set up once by `npm run db:setup-fdw` (`src/db-setup-fdw.js`, details in document 02 §6). On production it has been run: the app connects as `approval_note_runtime`, and the three `fdw_*` schemas exist.

```text
approval_notes (AppNote)          foreign server               login at the other end and its rights
──────────────────────────────────────────────────────────────────────────────────────────────────────
fdw_reqflow.projects, sites,  ──▶ reqflow_fdw              ──▶ approval_note_reqflow_ro
  requisitions,                                                Reqflow's database: SELECT on the
  requisition_items                                            4 tables, read-only
fdw_siteerp.vendors           ──▶ siteerp_fdw              ──▶ approval_note_siteerp_ro
                                                               siterp: SELECT on vendors, read-only
fdw_siteerp_write.vendors     ──▶ siteerp_vendor_write_fdw ──▶ approval_note_siteerp_vendor_rw
                                                               siterp: SELECT on 7 columns,
                                                               INSERT on 5 columns of vendors
```

The app itself runs as `approval_note_runtime`, which is not a superuser. It reads and writes AppNote's tables, reads the `fdw_*` tables, and may insert the five vendor columns.

What the setup does, in order:

1. Checks that the source databases are on **the same PostgreSQL server** as `approval_notes`, by comparing the servers' system identifiers. It stops otherwise.
2. Checks that every required column exists.
3. Creates the four logins, each marked "Managed by Approval Note Generator". It refuses to touch a login of the same name that lacks the mark.
4. Grants rights in the source databases. The two read-only logins are set to `default_transaction_read_only = on` there.
5. Creates the three foreign servers and their user mappings for `approval_note_runtime`.
6. Imports the foreign tables. **Only missing tables are imported**: a table already imported keeps its columns, so a new column in Site ERP or Reqflow is not seen until that foreign table is dropped and the setup is run again.
7. Grants `approval_note_runtime` its rights, and writes its address into `.env`.

The four passwords are random. They are stored in AppNote's `.env` (`APPNOTE_RUNTIME_DB_PASSWORD`, `REQFLOW_FDW_PASSWORD`, `SITEERP_FDW_PASSWORD`, `SITEERP_VENDOR_FDW_PASSWORD`) and in the user mappings in `approval_notes`. Running the setup again reuses the passwords already in `.env`.

## 1. Site ERP: the vendor master

**Site ERP** is the company's inventory and procurement system: database `siterp` on the same PostgreSQL. AppNote has no vendor master of its own any more: creating or editing a vendor in AppNote answers "Vendor records are managed in SiteERP." In production the schemas `fdw_siteerp` and `fdw_siteerp_write` exist in `approval_notes` (pgAdmin, 23 Dec 2026).

### What AppNote does with it

| AppNote action | What happens in `siterp.vendors` | Code |
|---|---|---|
| Vendor picker (quotation upload, Masters → Vendors) | Reads active vendors live, **without** bank details or certificate paths | `GET /api/integrations/siteerp/vendors` |
| Accounts vendor master | Reads vendors live **with** bank name, account number and IFSC, for Accounts and admin only (at most 300) | `GET /api/vendors`, `src/routes/masters.js` |
| Opening any note | Reads address, Udyam number and active flag of the quotations' vendors. Bank details are read only for Accounts screens. If Site ERP can't be reached, the note still opens. | `loadNote`, `src/notes-repo.js` |
| Uploading or editing a quotation | Links it to an **active** vendor: by the vendor chosen in the picker, or by GSTIN and name, by GSTIN alone, or by name | `resolveSiteErpVendor`, `src/routes/quotations.js` |
| **Selecting** a quotation's vendor that has no Site ERP link | If the quotation has neither GSTIN nor PAN: nothing ("Add a GSTIN or PAN to this quotation if you want it added to SiteERP."). Otherwise AppNote looks for a vendor with the same GSTIN or PAN, **active or inactive**. | `addSelectedVendorToSiteErp`, `src/routes/notes.js` |
| – one active match | Links the quotation to it | – |
| – one inactive match | Leaves it inactive and doesn't link it ("A matching inactive SiteERP vendor exists…") | – |
| – GSTIN and PAN match different vendors | Does nothing ("…point to different SiteERP vendors…") | – |
| – no match | **Inserts a row** with only `vendor_code`, `name`, `gst_no`, `pan_no` and `is_active = true`, and links the quotation to it | – |
| Site ERP unreachable or the insert fails | The selection still succeeds. The user sees "The vendor was selected in AppNote, but SiteERP could not be updated. Check the ERP write connection and vendor details." | – |
| Accounts ticks GST, PAN, bank, MSME as verified | Nothing in Site ERP. The ticks are kept in AppNote's `vendor_reviews`. | `POST /api/vendors/:id/verify` |

**The vendor code.** AppNote reads every `vendor_code` from Site ERP. It takes the prefix and digit width from the vendor with the highest id (`VEN-` and 4 digits if there is none), and uses the highest number with that prefix plus one. It does this **without** Site ERP's database lock (advisory lock 70010). If both apps create a vendor at the same moment, one insert fails on the unique code. In AppNote that shows as the message above, and selecting again works.

`src/db-sync-siteerp.js` can copy vendor identity fields (no bank details) into AppNote's `source_vendors`. It has no npm script, nothing schedules it, and it needs `SITEERP_DATABASE_URL`, which the setup removes from `.env`. The app's pages do not read `source_vendors`.

### What Site ERP must keep

- **Columns AppNote needs** in `vendors`. The setup refuses to run without them, and AppNote's pages fail if one is renamed or dropped: `id`, `vendor_code`, `name`, `address`, `gst_no`, `tax_identifier`, `contact_person`, `phone`, `email`, `pan_no`, `udyam_id`, `bank_name`, `bank_account_no`, `ifsc_code`, `is_active`. A new column is harmless.
- **The database name** `siterp`. The foreign servers store it. A renamed or swapped database needs the setup run again.
- **Vendors created by AppNote are incomplete.** They have no bank details and no documents, so Site ERP's own form can't save them until someone completes them. Site ERP's validation does not run on AppNote's inserts. Only the database constraints do.

### When it breaks

| Symptom in AppNote | Check |
|---|---|
| Vendor picker empty, or Masters → Vendors fails with a server error | Is PostgreSQL running and `siterp` present? Was a column of `vendors` renamed? Was `siterp` restored or renamed? The PM2 log shows the SQL error. If needed, run the setup again (document 02 §6) with administrator URLs. |
| "The vendor was selected in AppNote, but SiteERP could not be updated." | The insert login lost its rights, a `vendor_code` collided, or the database was unreachable. The selection itself is saved. Select again, or create the vendor in Site ERP and pick it. |
| A note shows vendors without address or MSME number | Site ERP was unreachable when the note was loaded |

## 2. Reqflow: requisitions, the requisition PDF and status updates

**Reqflow** is the company's requisition app. On the Server PC its API listens on port 8080. AppNote uses it in three ways.

### 2a. Reading requisitions (foreign tables)

AppNote reads `projects`, `sites`, `requisitions` and `requisition_items` live, through `fdw_reqflow`, with the read-only login `approval_note_reqflow_ro`:

- the requisition picker on a new note (`GET /api/integrations/reqflow/requisitions`). With `for_note=1` it lists only requisitions with status **`in_progress`**, meaning approved in Reqflow and assigned by the Purchase Head (since `504515e`, 15 Dec 2026),
- creating a note: the requisition and its lines are copied into the note (`source_requisition_snapshot`), so the note keeps its Annexure A even if the requisition later changes,
- Masters → Projects and Requisitions.

**Columns AppNote needs:**

| Table | Columns |
|---|---|
| `projects` | `id`, `code`, `name`, `company_id` |
| `sites` | `id`, `name` |
| `requisitions` | `id`, `ref_number`, `status`, `project_id`, `site_id`, `site_name`, `raised_by_name`, `requisition_date`, `priority`, `purpose`, `notes`, `submitted_at`, `approved_at`, `completed_at`, `updated_at`, `created_at` |
| `requisition_items` | `id`, `requisition_id`, `sort_order`, `item_name`, `quantity`, `unit`, `reference_no`, `expected_cost`, `expected_cost_is_unit`, `description`, `remark`, `asset_id`, `asset_name` |

Renaming any of them, or renaming the status `in_progress`, breaks new notes in AppNote.

**Which database?** The setup accepts only a database on the same PostgreSQL server. Yet the Server PC's server listed no `reqflow` database on 23 Dec 2026 (document 03 §1). Where `reqflow_fdw` points in production was not recorded. Document 03 §3 shows how to find out, and document 09 #5 explains why it matters.

### 2b. The official requisition PDF (Annexure A)

Every time a note's PDF is built (`src/integrations/reqflow-print.js`, `src/doc/index.js`), AppNote fetches Reqflow's PDF of the requisition:

- **Call:** `GET <REQFLOW_API_BASE_URL>/requisitions/<id>/download`, with `Accept: application/pdf` and the header `x-appnote-api-key`.
- **Address:** in production `REQFLOW_API_BASE_URL` points at Reqflow's API on the same PC (`127.0.0.1`, port 8080). **Without that setting the code uses the live public Reqflow**, `https://reqflow.dhartidredging.com/api`.
- **Key:** `APPNOTE_REQFLOW_DOWNLOAD_API_KEY`. It must be at least 32 characters and the same value as in Reqflow's `.env`. It is set in production.
- **Limits:** a timeout of 30 seconds (`REQFLOW_PRINT_TIMEOUT_MS`) and at most 25 MB (`REQFLOW_PRINT_MAX_MB`). Redirects are refused.
- **The pages are merged untouched** with pdf-lib. The rest of the note is numbered around them.
- **If it fails** (Reqflow down, wrong key, requisition not in a printable status), the PDF still builds. Annexure A shows the requisition saved in AppNote, with a warning, and the PM2 log has `[document] Reqflow print unavailable for note …`. Each PDF view waits for this call, so a slow Reqflow makes PDFs slow.

### 2c. Status updates to Reqflow (switched OFF)

Built in `d5074b5` (14 Dec 2026, `src/integrations/reqflow-writeback.js`). With `ALLOW_REQFLOW_EDITS=true`, the requisition behind each note follows it:

| AppNote event | Call to Reqflow | Reqflow stage |
|---|---|---|
| Note created, or its number changed | `POST /appnote/requisitions/<id>/approval-note` with `note_number` (and `previous_note_number`) | (links the number) |
| Draft deleted | `DELETE /appnote/requisitions/<id>/approval-note` | (unlinks) |
| Checker approves | `POST …/status-update` | `reviewed_purchase` |
| Accounts approves | `POST …/status-update` | `accounts_reviewed` |
| Verifier approves | `POST …/status-update` | `reviewed_person1` |
| Managing Director approves | `POST …/status-update` | `reviewed_md` |
| Chairman approves (and the older single approval) | `POST …/status-update` | `reviewed_chairman` |
| Hold, rejection, edit request | `POST …/status-update` | `on_hold`, `rejected`, `sent_back` |
| Note fully approved | `POST …/complete` | (closes the requisition) |

How it works:

- Each update is written to `reqflow_outbox` **in the same transaction** as the AppNote change, then sent at once and every 2 minutes after that.
- Updates for one requisition go strictly in order.
- **Retries:** after 1, 2, 4 … minutes, at most an hour apart, up to 10 tries. Answers 400, 404, 409, 410 and 422 fail at once, because a retry wouldn't change them.
- **Reqflow being down never holds up an approval in AppNote.**
- Masters → Requisitions shows the queue (pending, sent, failed, the latest problems) with a Retry button for admins. Sends and failures are written to `audit_log` as "Reqflow link".
- With the switch off, nothing is queued, and nothing queued earlier is sent.

**In production the switch is `false`, and it stays that way** until Saurabh Sir, the Purchase Head, confirms directly. That is planned only after 12 successful approval notes in AppNote. Reqflow's side of these routes is in Reqflow's `main` (its branch `reqflow-writeback` is merged there). Whether the Reqflow version running in production has them was not recorded. Before switching on, check that `pm2 logs reqflow-api` shows the AppNote routes, and test on a copy of Reqflow's database, never on the real one.

To switch on: set `ALLOW_REQFLOW_EDITS=true` in `D:\ApprovalNote\.env` and run `pm2 restart appnote`. The log then says "Reqflow updates are on (ALLOW_REQFLOW_EDITS)". Notes created before the switch was turned on were never linked, so their later updates may answer 409.

### When it breaks

| Symptom | Check |
|---|---|
| No requisitions in the picker | There may be no `in_progress` requisitions. Otherwise the foreign tables fail: read the PM2 log, and check that Reqflow's database is reachable and its columns unchanged. |
| "Requisition … is … in Reqflow. An approval note can only be made once the requisition is approved and assigned to Purchase (In Progress)." | Expected: the requisition is not assigned yet. Ask Purchase to assign it in Reqflow. |
| PDF shows "The official Reqflow requisition print could not be accessed (Reqflow returned 401)." | The key differs between the two `.env` files, or is shorter than 32 characters. Restart both apps after changing it. |
| PDF shows "…could not be loaded…" | Reqflow API down (`pm2 status`), `REQFLOW_API_BASE_URL` wrong, or the requisition not in a printable status |
| Opening a PDF takes about 30 seconds | Reqflow is not answering: the fetch waits for its timeout |
| (When switched on) updates not arriving in Reqflow | Masters → Requisitions queue; `pm2 logs appnote` for `[reqflow]`; Reqflow's log |

## 3. docAI: the AI quotation reader

**docAI** is a separate Python service in its own repository (on the development PC at `D:\Projects\docAI`, origin `ShashankSP233/docAI`). It reads a quotation with OCR and a **local Ollama model**, and returns the printed values as JSON. On the Server PC it runs as PM2 process `docai` from `D:\docAI`, identical to the development copy. It is **local only**, not published by Nginx. docAI gets its own handover. This section covers only AppNote's side (`src/extract/ai-service.js`, `ai-reader.js`, `ai-map.js`).

| Item | Value |
|---|---|
| When AppNote calls it | `EXTRACTION_MODE=auto` (production): when the PDF text and OCR readings score below `EXTRACTION_ESCALATION_CONFIDENCE` (default 70). `EXTRACTION_MODE=ai`: always. |
| Address and key | `EXTRACTION_SERVICE_URL` (for example `http://127.0.0.1:8700`) and `EXTRACTION_SERVICE_KEY`, which must match one of docAI's `QUOTATION_SERVICE_API_KEYS`. The key is set in production. |
| Calls | `POST /v1/quotations/extract` with `Authorization: Bearer <key>` and one PDF or image; `GET /v1/health` |
| Queue and timeout | One request at a time by default (`EXTRACTION_SERVICE_CONCURRENCY`). Total budget 660 seconds per file, including waiting (`EXTRACTION_SERVICE_TIMEOUT_MS`). |
| Answer check | AppNote checks the shape of docAI's answer strictly, including `vendor.city` and a prompt version. Anything else is refused as "a response AppNote does not understand". |
| If docAI fails | `EXTRACTION_SERVICE_FALLBACK=local` (default): the built-in readers are used. `manual`: the user types the figures. The upload never fails because of docAI. |
| Data | Quotation files go only to docAI on the same PC. Nothing goes to an outside service. |

## 4. Internet: the OCR language file

tesseract.js (`src/extract/ocr.js`) needs the English language file. On first use it **downloads it from the internet** and keeps it in `OCR_CACHE_PATH`, or by default in the app's working folder as `eng.traineddata`. Without internet access, and without that file, OCR fails and uploads fall back to the other readers or to typing. Whether the file exists in `D:\ApprovalNote` was not recorded.

No other part of AppNote calls the internet. Fonts (Arial from Windows, or Liberation Sans from pdfjs-dist) and pdf.js are local.

## 5. The shared Server PC

| Shared part | What AppNote uses | Watch out for |
|---|---|---|
| PostgreSQL 18 | Database `approval_notes`, and through foreign tables `siterp` and Reqflow's database | The machine-wide `DATABASE_URL` belongs to another app; AppNote reads only `APPNOTE_DB_URL`. Restoring or renaming `siterp` or Reqflow's database breaks AppNote's foreign tables (run the setup again). The `postgres` password is needed for the setup and for schema changes. |
| PM2 | Processes `appnote` and `docai`, beside the other apps' processes (Reqflow's `reqflow-api` among them) | Run PM2 as the Windows user that owns it. `pm2 restart all` restarts every app. |
| Nginx | Publishes `https://appnote.dhartidredging.com/`. Config and certificates in `C:\webportal\nginx\config`. | AppNote trusts one proxy (`trust proxy` 1) for the user's address and HTTPS. Keep Nginx sending `X-Forwarded-For` and `X-Forwarded-Proto`, especially before moving to `NODE_ENV=production` (document 09 #6). DNS belongs to the IT department. |
| Reqflow API | `127.0.0.1:8080` | A Reqflow restart or deployment briefly breaks Annexure A (it falls back) |
| `D:\backup` | Intended place for AppNote backups (none made yet) | Shared with the other apps' backups |

## 6. Differences from the other handover packs

### Site ERP pack (`D:\Projects\site-erp\docs\handover\06-integrations.md`)

That document agrees with this one on what matters: the two foreign tables, the two Site ERP logins and their rights, the 15 required columns, the five inserted columns, matching by id, GSTIN or name against active vendors, an inactive match not being reactivated, codes made without lock 70010, the "could not be updated" message, and the need to rerun the setup after a restore or rename. The differences and additions are:

| # | Site ERP pack says | This pack, from AppNote's code |
|---|---|---|
| 1 | The insert login was given `USAGE` on the vendors id sequence | It is given `USAGE` and `SELECT` on the sequence (`grantVendorInsert`) |
| 2 | Doesn't mention it | AppNote itself runs as the restricted login `approval_note_runtime`. The foreign-server mappings belong to that login, and the two Site ERP logins are set read-only and read-write in `siterp`. |
| 3 | Doesn't name the foreign servers | `siteerp_fdw` (read) and `siteerp_vendor_write_fdw` (insert) |
| 4 | Before inserting, AppNote checks GSTIN, PAN or name | The check before an insert matches GSTIN **or PAN** against **all** vendors, inactive included. If GSTIN and PAN point to different vendors, nothing is inserted. Name matching is used only when linking a quotation, not before an insert. |
| 5 | AppNote calculates the next `VEN-` code from the existing codes | Exactly: prefix and width come from the vendor with the highest id. `VEN-` and 4 digits are used only if there is no vendor at all. |
| 6 | `db-sync-siteerp.js` copies vendors to `source_vendors` and is not scheduled | Also true. In addition it needs `SITEERP_DATABASE_URL`, which the setup removes from `.env`, so it doesn't run in production as things stand. |
| 7 | Site ERP unreachable: "AppNote carries on" | True for selecting a vendor and opening a note. The vendor picker and Masters → Vendors fail with a server error while Site ERP is unreachable. |
| 8 | AppNote's README mentions `site_erp_v2` as the possible database name | Production's Site ERP database is `siterp`. `site_erp_v2` is the development PC's copy. |
| 9 | AppNote's location given only as `D:\Projects\AppNote` (development PC) | Production runs from `D:\ApprovalNote` |

### Reqflow pack (`D:\Projects\reqflow\docs\handover\06-integration-appnote.md`)

The user asked only for agreement with the Site ERP pack. These differences in the Reqflow pack were found on the way and are listed so that they can be corrected there:

| # | Reqflow pack says | This pack, from AppNote's code and Shashank's answers |
|---|---|---|
| 1 | AppNote produces DOCX documents and embeds the requisition PDF in "the AppNote DOCX" | Since `fdc563c` (11 Dec 2026) AppNote draws the note directly as a PDF and merges Reqflow's pages untouched |
| 2 | The approval chain is "prepared → checked → accounts → MD → chairman" | Checker and Accounts at the same time, then Verifier, then Managing Director, then Chairman. AppNote never sends the stage `checked`. It sends `reviewed_purchase` for the Checker and `reviewed_person1` for the Verifier. |
| 3 | AppNote talks to Reqflow only through the two API routes | AppNote also **reads Reqflow's database directly** through foreign tables (`projects`, `sites`, `requisitions`, `requisition_items`), with the login `approval_note_reqflow_ro`. Renaming those columns breaks AppNote (§2a). |
| 4 | On AppNote's side, `REQFLOW_API_BASE_URL` defaults to the public address | That is the code's default. Production sets it to Reqflow's API on the same PC (`127.0.0.1:8080`). |
| 5 | Doesn't say whether the write-back is on | It is off in production (`ALLOW_REQFLOW_EDITS=false`) until Saurabh Sir confirms, after 12 successful notes |
| 6 | Ends with a fill-in line for "AppNote owner / location of the AppNote server" | Owner: Vipul Save Sir. Location: the Server PC (`192.168.1.110`), `D:\ApprovalNote`, PM2 process `appnote`. |
| 7 | (AppNote's README) the Reqflow PDF is available for completed requisitions only | The Reqflow pack says the PDF has been available for assigned, `in_progress` and completed requisitions since 14 Dec 2026. AppNote creates notes only from `in_progress` ones. |

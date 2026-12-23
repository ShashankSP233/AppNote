# 01. System Overview

## What AppNote is for

Before the company buys something, Purchase writes an **approval note**: what is needed, which vendors quoted, which one is chosen and why, what it costs after tax, and how it will be paid. The note is checked, verified and approved by senior people before the order goes out. AppNote prepares these notes and takes them through that chain. It replaced notes written by hand: the unit tests check its arithmetic against three notes the office issued by hand.

- **A note starts from a requisition in Reqflow.** Reqflow is the company's requisition app. Only requisitions that Reqflow has approved and the Purchase Head has assigned (status `in_progress`) can get a note. The requisition's project and lines are copied into the note when it is created, and Reqflow's official PDF of the requisition becomes **Annexure A**.
- **Quotations go in as files.** The preparer uploads each vendor's PDF, scan or photo. The app reads what it can: the PDF text, OCR for scans, local Python rules, and the local AI reader docAI when the confidence is low. It shows the figures beside the original. **Nothing read by a machine counts until a person confirms it**, and a note can't be submitted while any quotation is unconfirmed.
- **Revised offers keep their history.** "Revise" keeps the earlier offer, marked superseded, and prints the whole chain in that vendor's annexure.
- **Comparison on four axes:** landed price (items, less discount, plus freight and charges, plus GST), delivery, payment terms and technical criteria. L1 is decided on landed cost. The headings turn blue for 3 or more offers, yellow for 2 and orange for 1, so anyone can see how competitive the purchase was.
- **Accounts checks tax line by line**, verifies the vendor's GST, PAN, bank and MSME details, and sets TDS and TCS, so the note states the net amount payable.
- **The approval chain:** Checker and Accounts at the same time, then the Verifier, then the Managing Director, then the Chairman (document 04).
- **The documents:** one PDF with every annexure (A requisition, B comparative statement, C payment schedule, D onwards every quotation, selected vendor first), and a ZIP with the PDF and every original file.
- **Pay Notes:** once a note is approved, each payment against it is a Pay Note. It works out the bill, GST, TDS (including section 194Q), freight, advances, GST held back and liquidated damages, goes through the same chain, and is paid by Accounts, who record each transfer. When everything is paid, or the balance is consciously given up, Accounts **closes** the approval note.
- **Vendors come from Site ERP.** AppNote has no vendor master of its own any more. It reads Site ERP's vendors live, and adds a vendor to Site ERP when a preparer selects one that Site ERP doesn't have yet (document 06 §1).

Every user has one role: preparer, checker, verifier, accounts, approver or admin (document 04).

## Architecture

```text
 Office browser                      Outside the office
   http://192.168.1.110:8060           https://appnote.dhartidredging.com
        │                                   │  Nginx (config in C:\webportal\nginx\config)
        ▼                                   ▼
 ┌──────────────────────────── Server PC (Windows) ─────────────────────────────┐
 │  PM2 "appnote" → node D:\ApprovalNote\src\server.js   (port 8060)             │
 │     Express 5: security headers → JSON body → session → /api routes          │
 │     serves public\ (the browser app) and writes files to uploads\            │
 │        │                    │                        │                       │
 │        │ SQL                │ HTTP (local)           │ HTTP (local)          │
 │        ▼                    ▼                        ▼                       │
 │  PostgreSQL 18         Reqflow API              docAI (PM2 "docai")           │
 │  "approval_notes"      127.0.0.1:8080           D:\docAI, Python + Ollama     │
 │   ├ fdw_reqflow ──────▶ Reqflow tables (read only)                           │
 │   ├ fdw_siteerp ──────▶ Site ERP "siterp".vendors (read only)                │
 │   └ fdw_siteerp_write ▶ Site ERP "siterp".vendors (insert new vendors)       │
 │  Python worker: python\extract_quote.py, started on demand                   │
 └──────────────────────────────────────────────────────────────────────────────┘
```

- **One process, a JSON API and a browser app.** `src/server.js` serves the files in `public/` and answers `/api/...` with JSON. The browser app (`public/app.js` and four smaller files) draws every page and moves between them with the part of the address after `#`, for example `#notes/12/quotations`. There is no build step: what is in `public/` is what the browser gets.
- **Other apps' data through the database.** The schemas `fdw_reqflow`, `fdw_siteerp` and `fdw_siteerp_write` hold PostgreSQL **foreign tables** (postgres_fdw). They look like local tables, but every query goes live to Reqflow's or Site ERP's database. They were made once by `npm run db:setup-fdw` (document 06).
- **Sessions are stored in PostgreSQL** (table `app_sessions`), so a restart does not sign users out. A session ends after 12 hours without a request (`SESSION_HOURS`), and each request renews it.
- **No migrations.** `src/schema.sql` creates or extends every table with `IF NOT EXISTS`. It is applied by hand with `npm run db:init`, never at start-up (document 05 §4).
- **Background timers inside the app:**
  - the quotation-learning run, on the first Saturday of every month at midnight India time,
  - the Reqflow sender, every 2 minutes, but only while `ALLOW_REQFLOW_EDITS` is true. It is off in production.
  - session clean-up, every hour.
- **PDFs are drawn by the server** with pdfkit, and other PDFs (Reqflow's requisition, quotation attachments) are copied in page for page with pdf-lib. No Word step and no converter is needed. The in-page PDF viewer uses pdf.js, served from `node_modules` at `/vendor/pdfjs/`.

## Technology stack

| Layer | Technology |
|---|---|
| Runtime | Node.js, at least 20.11 (`engines` in `package.json`). The Server PC has Node 24.19.0. The development PC has Node 24.20.0 and npm 11.19.0. The code uses ES modules (`"type": "module"`). |
| Web framework | Express 5, with express-session |
| Browser app | Plain JavaScript and CSS in `public/`: `app.js` (about 4,000 lines), `dashboard.js`, `paynotes.js`, `pdf-viewer.js`, `list-table.js`, `styles.css`, `index.html`. No framework. |
| Security | Own headers in `server.js`: a Content-Security-Policy that allows scripts only from the app itself, `X-Frame-Options`, `nosniff`. Own sign-in throttle (`src/login-throttle.js`). There is no CSRF token: the app relies on `sameSite=lax` cookies (document 09 #22). |
| Sessions | express-session with AppNote's own PostgreSQL store (`src/session-store.js`, table `app_sessions`) |
| Database | PostgreSQL through `pg` (pool of `PG_POOL_MAX`, default 10). Hand-written SQL with `$1` placeholders, no ORM. NUMERIC and BIGINT values come back as numbers, and DATE values as text (`src/db.js`). |
| Passwords | bcryptjs, cost 10 |
| Uploads | multer, to `UPLOAD_DIR` (production: `D:\ApprovalNote\uploads`). PDF, images, Word and Excel files, up to `MAX_UPLOAD_MB` each (default 25) and 12 files per upload. |
| Reading quotations | pdfjs-dist (PDF text), tesseract.js (OCR, optional dependency), `@napi-rs/canvas` (turning scanned PDF pages into images for OCR), Python 3 with the standard library only (`python/extract_quote.py`), and the docAI service over HTTP |
| PDF output | pdfkit and fontkit (drawing), pdf-lib (merging pages), archiver (ZIP) |
| Tests | `node --test` (7 files, 155 tests), three bash scripts against a running server, one browser check with puppeteer-core |
| Development | `npm run dev` (`node --watch`) |

## Repository map

```text
AppNote/
├── src/
│   ├── server.js              Express app: headers, sessions, route mounting, static files, timers
│   ├── db.js                  pg pool; query/one/many/tx helpers (tx joins an open transaction)
│   ├── schema.sql             Every table (36). Applied by db-init.js, never at start-up.
│   ├── middleware.js          requireAuth, requireRole, audit(), uploads, error handler
│   ├── session-store.js       Sessions in app_sessions
│   ├── login-throttle.js      Wrong-password limits, in memory
│   ├── domain.js              Money, amount in words, GSTIN/PAN checks, dates (also served to the browser)
│   ├── tax.js                 GST split, TDS/TCS sections and suggestions
│   ├── comparison.js          The four-axis ranking
│   ├── notes-repo.js          Loads a whole note; readiness rules; note numbers
│   ├── workflow-permissions.js  Who may act or edit at which stage
│   ├── workflow-engine.js     The approval chain for Pay Notes and the closure sign-off
│   ├── paynotes-repo.js, paynote-calc.js   Pay Notes (paynote-calc.js is also served to the browser)
│   ├── audit-changes.js       Before/after lists for the change history
│   ├── extraction-*.js        Learning from confirmed corrections; monthly scheduler
│   ├── routes/                9 route files (document 05 §2)
│   ├── doc/                   The PDFs: approval note, annexures, Pay Note, layout engine, page merge
│   ├── extract/               Reading quotations: PDF text, OCR, Python bridge, docAI client
│   ├── integrations/          Reqflow print and write-back, source database helpers, sync scripts, pdf.js canvas
│   ├── db-init.js             npm run db:init / db:seed / db:reset
│   ├── db-setup-fdw.js        npm run db:setup-fdw (one-time foreign-table and login setup)
│   ├── db-reset-notes.js      npm run db:reset-notes (removes every note, keeps users and masters)
│   ├── db-check-sources.js    npm run db:check-sources (looks at Reqflow and Site ERP columns)
│   └── db-sync-*.js, run-/report-extraction-learning.js   Command-line scripts
├── python/extract_quote.py    Rule-based reading of supplier, terms, totals and line items
├── public/                    The browser app, logos, favicon
├── test/                      Unit tests, e2e*.sh API checks, ui-check.mjs, generate-sample.js
├── docs/                      round-two-internal-review.md (tracked); AppNote-Guide.pdf (not tracked)
├── ecosystem.config.cjs       PM2: "docai" (D:/docAI) and "appnote" (D:/ApprovalNote)
├── .env.example               Every setting, with comments
├── uploads/                   Uploaded files (git-ignored)
├── sample-output/             Output of npm run sample (git-ignored)
└── eng.traineddata            OCR language file downloaded by tesseract.js (git-ignored, development PC only)
```

## Pages and who sees them

The menu is in `public/index.html`. The pages are drawn by `public/app.js`, `dashboard.js` and `paynotes.js`. Hiding a page is not the protection: every API route checks the role or the note's state itself (document 04).

| Menu | Address | What it is | Shown to |
|---|---|---|---|
| Home | `#dashboard` | What is waiting on you and for how long, where open notes sit, and four figures chosen for your role | Everyone (approvers start on the Inbox instead) |
| Inbox | `#inbox` | One list of every note and Pay Note waiting on you | Everyone |
| Approval notes | `#notes` | The list of notes, with filters, sorting and an Excel (CSV) export | Everyone |
| (a note) | `#notes/<id>/<tab>` | Tabs: Document, Details, Quotations, Comparison, Priced schedule, Accounts, Payment schedule, Workflow. Anyone except the preparer opens a note on its PDF, with the decision panel beside it. | Everyone can open any note. What they can change depends on role and stage. |
| Pay Notes | `#paynotes` | Approved notes in payment, and the payments register | Everyone |
| (a note's payments) | `#paynotes/<note id>` | Pay Notes raised on one approval note, payments, closing the note | Everyone |
| (a Pay Note) | `#paynote/<id>` | One Pay Note, its lines, Accounts tab, files, payments and workflow | Everyone |
| Masters | `#masters/<tab>` | Tabs: People (user administration), Vendors (from Site ERP), Projects and Requisitions (from Reqflow) | Admin only. Anyone else is sent to Home. |
| (user menu) | – | Change password, Sign out | Everyone |

Requisitions and vendors can't be created in AppNote: the old screens answer "Raise new requisitions in Reqflow" and "Vendor records are managed in SiteERP".

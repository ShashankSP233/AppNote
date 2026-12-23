# 07. Change History / Logbook

This logbook is rebuilt from the **full git history**: 66 commits on `main` (50 changes and 16 merges), 19 Nov – 15 Dec 2026. Several commit messages are short or misspelt ("almost done, hang in there", "python setup", "doc extraction usinging pyton hurestics"), so the changed files and diffs were read to describe what each one did.

Use it to understand *why* the code is the way it is. For the exact diff of any entry, run `git show <hash>`.

## Sources and branches

| Source | Notes |
|---|---|
| GitHub `Software-Dharti/AppNote` (the company's) | Holds every branch: on 23 Dec 2026 it had `main` and the 8 branches below, each at the same commit as on the development PC. The Server PC pulls `main` from the company's GitHub. Work only from this repository. |
| GitHub `ShashankSP233/AppNote` (personal, **public**) | The original repository, where pull requests #1–#14 were opened and merged. It stays as it is. The development PC's `origin` still points here (document 10, A2), and the pull requests exist only here. |
| Branch `main` | The live line. `897ceaf` at handover. |
| `iteration-hell`, `PayNote_dev`, `ui-polish`, `app-hardening`, `schedule-templates`, `accounts-desk`, `reqflow-writeback`, `fix-pdfjs-serving` | Feature branches, all fully merged into `main` (pull requests below). Kept, as are all branches. |
| `backup/main-before-strip` (`55a6816`), `backup/PayNote_dev-before-strip` (`3ffacf6`) | **Only on the development PC.** On 11 Dec 2026 the commit messages on `main` and `PayNote_dev` were rewritten to remove AI co-author lines. These two branches keep the old copies: same files, old messages. Not needed. **Don't push them.** |
| Six `refs/codex/...` refs | Automatic checkpoints made by an AI coding assistant on the development PC. **Not development history.** One includes the OCR file `eng.traineddata`. None holds `.env` or uploaded files. **Never push them** (document 09 #3). |
| Author "Your Name &lt;you@example.com&gt;" | One commit made on a machine whose git identity was never set, most likely the Server PC: `00f3ec6` (the PM2 file, 2 Dec) |
| No tags | Releases were never tagged |

## Other written records

| File | Covers |
|---|---|
| `README.md` | Setup, the database links, extraction and the workflow. Partly **out of date** (document 09, documentation drift). |
| `docs/round-two-internal-review.md` | A review of the second round of work, added in `9564872` (7 Dec 2026). Left as it is. |
| `docs/AppNote-Guide.pdf` | Not in git. A guide Shashank kept for himself. A printed copy with his notes goes with this pack. Partly out of date (document 09). |

## Phase 1: First version (19 – 21 Nov 2026)

| Commit | What and why |
|---|---|
| `a13ee27` "first commit 19/11/26" | The whole first app in one commit (47 files, 16,984 lines): the Express server, sessions in PostgreSQL, users and roles, notes, quotations, the comparison, tax rules (`src/tax.js`), Accounts, the schema, PDF text and OCR reading, and the Site ERP and Reqflow foreign tables. Notes were then produced as **Word documents** (the `docx` library). Unit tests in `test/logic.test.js` and the shell end-to-end tests. |
| `b0443e8` "almost done, hang in there" | Company logos, a reworked comparison (`src/comparison.js`) and changes to the printed note |

## Phase 2: Database link and note numbers (24 Nov 2026)

| Commit | What and why |
|---|---|
| `5467f69` "tightend databse linkage…" | `db:setup-fdw` rewritten: the app now runs as the restricted login `approval_note_runtime`, the logins for Reqflow and Site ERP are read-only, the vendor insert gets its own login, and the setup checks that the sources are on the same PostgreSQL server (document 06) |
| `756b869` | Setting renamed from `DATABASE_URL` to **`APPNOTE_DB_URL`**, because the Server PC's machine-wide `DATABASE_URL` belongs to another app |
| `94c098e` "approval nuber as user input" | The note number can be typed by the preparer. If left empty, one is generated (document 04 §3). |

## Phase 3: Quotation reading (24 Nov – 2 Dec 2026)

| Commit | What and why |
|---|---|
| `f698609` "doc extraction usinging pyton hurestics" | Adds the Python rules reader `python/extract_quote.py` (standard library only). Removes the first AI reader (`src/extract/ai.js`). Also committed an `invoice-service/` folder (an early AI service). |
| `446d5d2` (same message) | Deletes the `invoice-service/` folder again. That work became the separate docAI repository. |
| `50f59df`, `151951f` | Python reader refined; better PDF text reading |
| `51ba39f` | Removes the unfinished hook to a hosted AI reader from `src/extract/index.js` |
| `473099a` "python setup" | Despite the message, this is about **edits after submission**: it adds the tables `note_edit_requests` and `workflow_comment_history`, and the routes and screens for asking to edit a submitted note |
| `a11dd31` "merger with docAI" | The docAI client (`src/extract/ai-service.js`, `ai-reader.js`, `ai-map.js`) and its tests (`test/ai-extraction.test.js`) |
| `db046ad` | Escalation: in `auto` mode docAI is asked only when the built-in readers score low (the threshold is now `EXTRACTION_ESCALATION_CONFIDENCE`, default 70) |
| `4379eee` | Corrections to machine-read figures are kept, and the extraction status updates when they change |
| `00f3ec6` "pm2 config file" | `ecosystem.config.cjs`, by "Your Name": the PM2 processes for the Server PC (document 03 §2) |

## Phase 4: Accounts, payment terms and extraction learning (5 – 8 Dec 2026)

| Commit | What and why |
|---|---|
| `82f4b31` | The preparer may fill in and validate Accounts details. Tax verification by role. |
| `41ad58d`, `6251da0` | Liquidated damages (LD) terms shown on notes. More bases for payment milestones. |
| `9564872` "Improve quotation extraction and workflow" | **Extraction learning**: the tables and the monthly run (`src/extraction-learning.js`, first Saturday at midnight India time). docAI's answer now has to include `vendor.city` and a prompt version (the 4 failing tests date from here, document 09 #15). Adds `docs/round-two-internal-review.md`. Also committed the 5 MB OCR file `eng.traineddata`. |
| `f5836a4` | Removes `eng.traineddata` from git and ignores it. It stays in the history. |
| `0d2807a` "enhance workflow stages and permissions" | The four-stage chain: Checker and Accounts at the same time, then Verifier, MD and Chairman (`src/workflow-permissions.js`). Extraction candidates. |
| `1c842d7` | Pull request #1 merged (`iteration-hell`) |

## Phase 5: PDF instead of Word, and Pay Notes (11 Dec 2026)

| Commit | What and why |
|---|---|
| `fdc563c` | The note is now **drawn directly as a PDF** (`src/doc/`), and Reqflow's official requisition PDF is merged in as Annexure A (document 06 §2b) |
| `1a7879f` | Merge of `main` into the PDF work |
| `9e5f55d` | **Pay Notes** back end: tables, calculations (`src/paynote-calc.js`), the workflow engine (`src/workflow-engine.js`), routes |
| `64e3ae8`, `0a2f1a7` | The Pay Note PDF in the company's sheet format, and the Pay Note screens and inbox |
| `301623f` | Automatic Pay Note figures, LD and the total payable column |
| `e78200d` | The preparer and Accounts can hold GST on notes and Pay Notes |
| `cda0a07` | An administrator can approve on behalf of everyone still to approve |
| `894d9fa`, `f24ae38`, `817af1d`, `cc53148` | Section 194Q (TDS on purchases above ₹50 lakh): only earlier purchases count, freight included, advances counted once. Advances are drafted as basic plus GST and adjusted at full value. |
| `023c2b9`, `d701162`, `78543ed` | Pay Note PDF corrections. Vendors side by side in the comparison. |
| `7affe64` | Accounts closes the approval note and records the original invoice |
| `2485293` | Notes open on their printed document. A dashboard by role. |
| `0e78160` | `npm run db:reset-notes`: deletes all notes, keeps users and masters (document 09) |
| `b621205`, `91f2978`, `906f5d8` | Pull requests #2–#4 merged (`PayNote_dev`) |

## Phase 6: New screens (14 Dec 2026, branch `ui-polish`)

| Commit | What and why |
|---|---|
| `9f2af55`, `07df1e9` | New look and app shell. One inbox of everything waiting on you. |
| `60e68c2` | PDF viewer inside the app (pdf.js) and the decision panel |
| `5c0c8bf`, `703b725`, `322d844` | The preparer's workspace, lists, the payments page, Masters, phone layout and keyboard use |
| `ba74958` … `eb19597` | Pull requests #5–#9 merged |

## Phase 7: Hardening, schedules, Accounts desk and Reqflow updates (14 – 15 Dec 2026)

| Commit | What and why |
|---|---|
| `a96c915` | Sign-in throttle, the security headers, change history on screen, Excel exports |
| `fdde5f2` | Payment schedule templates and a true Balance row |
| `185c420` | Any Accounts user may act on the Accounts stage (Accounts is one desk, document 04 §6) |
| `2ae34ba`, `d3f665d`, `79538c7`, `942ed0e` | Pull requests #10–#12 merged |
| `d5074b5` | **Status updates to Reqflow** through the outbox, off unless `ALLOW_REQFLOW_EDITS=true` (document 06 §2c) |
| `504515e` | New notes only from requisitions that are `in_progress` in Reqflow (approved and assigned) |
| `5581f36` | pdf.js is served even when the app sits under a folder whose name starts with a dot |
| `02355e1`, `897ceaf` | Pull requests #13 and #14 merged. `897ceaf` is the code documented in this pack. Shashank confirmed the Server PC runs the same code. |

## Pull requests

| # | Branch | Merged |
|---|---|---|
| 1 | `iteration-hell` | 8 Dec 2026 |
| 2, 3, 4 | `PayNote_dev` | 11 Dec 2026 |
| 5 – 9 | `ui-polish` | 14 Dec 2026 |
| 10 | `app-hardening` | 14 Dec 2026 |
| 11 | `schedule-templates` | 14 Dec 2026 |
| 12 | `accounts-desk` | 14 Dec 2026 |
| 13 | `reqflow-writeback` | 15 Dec 2026 |
| 14 | `fix-pdfjs-serving` | 15 Dec 2026 |

## Outside this repository

| Date | Event |
|---|---|
| Nov – Dec 2026 | docAI, the local AI quotation reader, was built in its own repository. It runs on the Server PC as PM2 process `docai` and gets its own handover. |
| By 21 Dec 2026 | Reqflow's side of the status updates (its branch `reqflow-writeback`) was merged into Reqflow's `main` |
| 22 Dec 2026 | The Site ERP pack records that all the company's apps were copied with every branch to the company's GitHub account `Software-Dharti`. AppNote's copy there holds all 9 branches. |
| 23 Dec 2026 | AppNote is in production in its feedback stage, waiting for feedback from the Purchase and Accounts departments. Status updates to Reqflow are off. |

---

## How to keep this logbook going

Add one section per release or group of changes, using this shape:

```text
## Phase 8: <short title> (<dates>)

| Commit | What and why |
|---|---|
| <hash> | <what changed, why, and any change to schema.sql> |
```

Write a commit message that says what changed. Set `git config user.name` and `user.email` on every machine you commit from, the Server PC included. Tag each production deployment (`git tag deploy-YYYY-MM-DD`, then push the tag to the company repository).

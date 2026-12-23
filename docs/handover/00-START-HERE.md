# AppNote Handover Pack: Start Here

| Item | Detail |
|---|---|
| **Project** | AppNote (in the code: "Approval Note Generator v0.2"), the company's purchase approval note app. It compares vendor quotations, runs the Accounts tax checks, takes each note through the approval chain, prints one PDF with every annexure, and then tracks every payment against the approved note through Pay Notes. |
| **Prepared by** | Shashank Singh Parihar (outgoing developer) |
| **Prepared on** | 23 December 2026 |
| **Code state documented** | `main` at commit `897ceaf` (15 Dec 2026, merge of pull request #14) |
| **Production state** | The Server PC runs the app from `D:\ApprovalNote` under PM2 (process `appnote`), on database `approval_notes`, which has the 36 tables in the code (checked in pgAdmin on 23 Dec 2026). Shashank confirmed the server's code is the same as `main` on GitHub. |

---

## What this pack is

This folder is everything the developer responsible for AppNote needs. It covers:

- how to run it,
- how production is set up,
- how the business rules work,
- what has changed and why,
- what breaks and how to fix it,
- what is still risky.

It reflects the code as it was on the date above. Every rule described here was checked against the source code and the git history, not taken from memory. Facts about the Server PC that are not in the code were supplied by Shashank Singh Parihar on 23 December 2026, partly as screenshots of the server's settings and of pgAdmin.

**No passwords, keys or secrets are written in this pack.** They are in a separate sealed envelope (see "Credentials" below).

## Reading order

| # | Document | Read it when |
|---|---|---|
| 00 | Start Here (this page) | First |
| 01 | [System Overview](01-system-overview.md) | Day 1: what AppNote is and how it is built |
| 02 | [Local Setup Guide](02-local-setup-guide.md) | Day 1: get it running on the development PC |
| 03 | [Production Operations](03-production-operations.md) | Before you touch the Server PC |
| 04 | [Roles and Workflow](04-roles-and-workflow.md) | Before changing any business rule |
| 05 | [API and Database Reference](05-api-and-database-reference.md) | While coding |
| 06 | [Integrations](06-integrations.md) | Before touching Site ERP's vendors, Reqflow, docAI or the Reqflow switch |
| 07 | [Change History / Logbook](07-change-history-logbook.md) | To understand why the code looks the way it does |
| 08 | [Troubleshooting Runbook](08-troubleshooting-runbook.md) | When something breaks |
| 09 | [Known Issues and Risks](09-known-issues-and-risks.md) | Week 1: what to fix first |
| 10 | [Handover Checklist](10-handover-checklist.md) | To see what was handed over and what to do first |

Printed copies are in `print/`: one PDF per document, plus `AppNote-Handover-Pack-COMPLETE.pdf`, which holds all eleven in order. To regenerate them after editing, see `_tools/README.md`.

The existing documents in the repository are left as they were:

- `README.md`, the developer readme,
- `docs/round-two-internal-review.md`, a checklist for reviewing the app with real quotations,
- `docs/AppNote-Guide.pdf`, a 14-page guide of 14 December 2026 that Shashank used for himself. It is not tracked in git. A printed copy with his handwritten notes is handed over alongside this pack.

Parts of the README and the guide are out of date. Document 09 lists them.

## AppNote at a glance

- **What it does:** A purchase **approval note** is raised against a requisition that has been approved in **Reqflow** and assigned to Purchase. The preparer uploads the vendors' quotations. The app reads the figures from the files, and a person must confirm every quotation. The app then ranks the offers on landed price, delivery, payment terms and technical criteria. The preparer selects a vendor with a written reason and submits the note. The **Checker** and **Accounts** review it at the same time (Accounts confirms tax line by line), then the **Verifier**, the **Managing Director** and the **Chairman** approve it. The approved note prints as one PDF, with the Reqflow requisition as Annexure A. Each payment against it is then raised as a **Pay Note**, which goes through the same chain. Accounts records the transfers and finally closes the approval note.
- **Who uses it:** the Purchase department, which prepares and checks notes, the Accounts department, the Verifier, the Managing Director and the Chairman. Shashank said the app is still in its **feedback stage** in production, and the company is waiting for feedback from the Purchase and Accounts departments. The list of production user accounts was not recorded at handover (document 04 §1).
- **Where it runs:** On the office **Server PC** (`192.168.1.110`) at `D:\ApprovalNote`, kept running by **PM2** as process `appnote`. Inside the office it is reached at `http://192.168.1.110:8060/`. From outside, Nginx publishes it at **`https://appnote.dhartidredging.com/`** (document 03 §1).
- **Built with:** JavaScript on Node.js. An Express 5 server provides a JSON API to a single-page browser app written in plain JavaScript (no framework, no build step). It uses PostgreSQL, Python for reading quotations, and pdfkit and pdf-lib for the PDFs.
- **Talks to:**
  - **Site ERP**: AppNote reads its vendor list live from the `siterp` database and adds vendors to it,
  - **Reqflow**: AppNote reads requisitions live from Reqflow's database, fetches the official requisition PDF from Reqflow's API, and can send status updates back. That last switch is **off**.
  - **docAI**: the local AI quotation reader, PM2 process `docai`.

  All three are on the same Server PC (document 06).
- **Source code:** GitHub `Software-Dharti/AppNote`, the company's repository. The Server PC pulls `main` from it. The original repository `ShashankSP233/AppNote` on Shashank's personal account is **public**.
- **Development PC path:** `D:\Projects\AppNote`. The development PC stays with the company. Its `origin` still points at the personal repository (document 10, A2).

## The five things that will hurt you if you don't know them

1. **AppNote has never been backed up.** No backup of the `approval_notes` database or of `D:\ApprovalNote\uploads` (every quotation, requisition scan and invoice) had been made by 23 December 2026. Make one before anything else (document 03 §5, document 09 #1).
2. **Production runs with `NODE_ENV=development` behind a public HTTPS address.** Sign-in cookies are therefore not marked secure, and the app does not insist on a `SESSION_SECRET`. Check that one is set, and read document 09 #6 before switching to `production`: done carelessly, the switch locks out everyone who uses the internal `http://` address.
3. **There are no migrations.** The schema is `src/schema.sql`. It is applied by hand with `npm run db:init`, using an administrator login, and the restricted login the app runs as must then be granted the new tables. **Never run `npm run db:reset` or `npm run db:seed` on production.** The first drops every table, and the second adds demo users (document 03 §6).
4. **AppNote reads other apps' databases live and writes to Site ERP.** Renaming a column of Site ERP's `vendors` table, or of Reqflow's `requisitions`, `requisition_items`, `projects` or `sites`, breaks AppNote. The switch that would let AppNote update Reqflow (`ALLOW_REQFLOW_EDITS`) is off. **It stays off** until Saurabh Sir, the Purchase Head, confirms it directly, which is planned only after 12 successful approval notes (document 06).
5. **Deactivating a user does not sign them out.** The session keeps a copy of the user, and it renews itself with every click (12 hours of inactivity). Someone who has left keeps working until they stop using the app for 12 hours. To end their access at once, delete their rows from `app_sessions` (document 08, "Sign-in and sessions"; document 09 #7).

## Credentials (sealed envelope)

Shashank is preparing **one sealed envelope for all the company's web apps**. The AppNote items in it are:

| Item | What it opens |
|---|---|
| Server PC Windows login, and the remote-access method and login. The screenshots supplied at handover were taken through UltraViewer. | The Server PC (`192.168.1.110`), PM2, Nginx config at `C:\webportal\nginx\config` |
| PostgreSQL `postgres` user password (production) | The PostgreSQL 18 server shared by all apps on the Server PC, including `approval_notes`. Needed for `npm run db:init` and for the foreign-table setup. |
| Production `.env` secrets in `D:\ApprovalNote\.env`: the database address with the restricted login (`APPNOTE_DB_URL`), `SESSION_SECRET` if set, the four passwords the foreign-table setup created, `APPNOTE_REQFLOW_DOWNLOAD_API_KEY` and `EXTRACTION_SERVICE_KEY` | The app's own settings (document 02 §5 lists every key) |
| AppNote administrator account name and password | User administration and every page in the app |
| Login for the company GitHub account `Software-Dharti` | The source code |
| Development PC PostgreSQL password | The local database used by `D:\Projects\AppNote` |

The same `APPNOTE_REQFLOW_DOWNLOAD_API_KEY` is also in Reqflow's `.env`. The same docAI key is in docAI's settings, which docAI's own handover covers.

DNS for the company's domains, including `appnote.dhartidredging.com`, is controlled by the company's **IT department**, not by the developer.

No secrets are being rotated as part of this handover.

## Contacts

| Role | Name | Contact |
|---|---|---|
| Owner of AppNote and of all the company's web apps | Vipul Save Sir | In the office |
| Business contact for purchase, and the person who decides when Reqflow updates are switched on | Saurabh Sir, Purchase Head | In the office |
| Business contact for accounts | Abhishek Sir, Head of Accounts | In the office |
| DNS and network | IT department | In the office |
| Outgoing developer | Shashank Singh Parihar | pariharsks@gmail.com |

All the company's websites are hosted on the Server PC. The developer is responsible for every task relating to them.

# 02. Local Setup Guide (Development PC)

This takes a Windows PC from nothing to a running AppNote. It takes about 30 minutes, plus restoring copies of the Reqflow and Site ERP databases.

**The existing development PC stays with the company.** Everything below is already installed there, at `D:\Projects\AppNote`. Its local PostgreSQL has the database `approval_notes` with **dummy data** (10 users, one per demo account, and 12 approval notes), plus local copies of the Reqflow database (`reqflow`) and of Site ERP (`site_erp_v2`), which its foreign tables read. This data is **not a copy of production**. On that PC, skip to section 7. Use the full guide only for a new machine.

Never point a development PC at the production database, and never run a test against the live Reqflow (section 8).

## 1. Install the tools

| Tool | Version used on the development PC | Check with |
|---|---|---|
| Node.js (includes npm) | 24.20.0, with npm 11.19.0. Anything from 20.11 works (`engines` in `package.json`). | `node --version` |
| PostgreSQL | 18.6 (the Server PC also runs 18). The `postgres_fdw` extension comes with it. | `psql --version` |
| Python | 3.14.7, started as `py`. Python 3.10 or newer is needed. Only the standard library is used. | `py --version` |
| Git | any recent | `git --version` |
| Google Chrome | Only for `test/ui-check.mjs` | – |
| PM2 | Only needed to imitate the server | `pm2 --version` |

When installing PostgreSQL, remember the password you give the `postgres` user.

**Python on Windows:** on the development PC, the command `python` is only the Microsoft Store shortcut and does not run Python, and `.env` has no `APPNOTE_PYTHON`. So the Python stage of reading quotations fails there, and uploads fall back to the other readers or to typing. Set `APPNOTE_PYTHON` in `.env` to the full path of `python.exe` (the Server PC does this, document 03 §1).

## 2. Get the code

```powershell
cd D:\Projects
git clone https://github.com/Software-Dharti/AppNote.git AppNote
cd AppNote
```

Sign in to GitHub with an account that has access to the company repository.

## 3. Install packages

```powershell
npm install
```

This installs everything in `package.json`. `tesseract.js` (OCR) is an optional dependency: if it fails to install, the app still runs without OCR. `@napi-rs/canvas` is a normal dependency, although the README calls it optional. Nothing needs to be built.

The first time OCR runs, tesseract.js downloads its English language file from the internet and saves it as `eng.traineddata` in the folder the app was started from (or in `OCR_CACHE_PATH`). The file is git-ignored.

## 4. Create the local databases

```powershell
psql -U postgres -c "CREATE DATABASE approval_notes;"
```

AppNote also needs a Reqflow database and a Site ERP database **in the same PostgreSQL server**: the foreign-table setup refuses databases on another server. Restore copies of them (section 9) under names such as `reqflow` and `site_erp_v2`. Without them:

- you cannot create an approval note, because a note must start from a Reqflow requisition,
- the vendor pages fail.

## 5. Create the `.env` file

```powershell
copy .env.example .env
notepad .env
```

`.env` lives in the top folder and is git-ignored. The app reads it with `dotenv` from the folder it is **started in**. `.env.example` explains every key. Set at least:

| Key | What to put |
|---|---|
| `PORT` | The port to listen on. Without it, the default is 3000. `.env.example` suggests 8080. |
| `HOST` | `127.0.0.1` for this PC only, `0.0.0.0` to allow other devices on the network. Without it, `127.0.0.1`. |
| `NODE_ENV` | `development`. With `production` the app refuses to start without `SESSION_SECRET` and `APPNOTE_DB_URL`, and marks cookies secure, so they only work over HTTPS unless `SESSION_COOKIE_SECURE=false`. |
| `SESSION_SECRET` | Any long random string. `.env.example` shows a command that makes one. |
| `SESSION_HOURS` | Hours of inactivity before a session ends. Default 12. |
| `SESSION_COOKIE_SECURE` | Leave empty. `true` or `false` overrides what `NODE_ENV` decides. |
| `APPNOTE_DB_URL` | A `postgresql://` URL for `approval_notes`. For the first setup it must be an administrator login. The foreign-table setup then replaces it with the restricted login `approval_note_runtime`. **Not** `DATABASE_URL`: the app ignores that name. |
| `PG_POOL_MAX`, `PGSSL` | Pool size (default 10). `PGSSL=require` only for a remote database with TLS. |
| `UPLOAD_DIR`, `MAX_UPLOAD_MB` | Where uploads go (default `./uploads`), and the largest file in megabytes (default 25) |
| `EXTRACTION_MODE` | `auto` (PDF text, then OCR, then docAI when the confidence is low), `text`, `ocr`, `ai` (docAI only) or `off` (typing only). Without it, `off`. |
| `EXTRACTION_CONFIDENCE_FLOOR`, `EXTRACTION_ESCALATION_CONFIDENCE` | Below the floor (default 45) the screen warns that the figures are a draft. Below the escalation level (default 70), `auto` tries the next reader. |
| `EXTRACTION_SERVICE_URL`, `EXTRACTION_SERVICE_KEY` | docAI's address (for example `http://127.0.0.1:8700`) and its key. Leave them out if docAI is not running. `EXTRACTION_SERVICE_TIMEOUT_MS`, `_CONCURRENCY` and `_FALLBACK` are optional (document 06 §3). |
| `APPNOTE_PYTHON` | The full path of `python.exe` (section 1). Without it, `python` on Windows and `python3` elsewhere. |
| `OCR_CACHE_PATH` | Optional folder for the OCR language file |
| `REQFLOW_API_BASE_URL` | Reqflow's API, for the requisition PDF and the write-back. **Without it, the code uses the live Reqflow, `https://reqflow.dhartidredging.com/api`.** On a development PC, point it at a local Reqflow, or leave the key below empty. |
| `APPNOTE_REQFLOW_DOWNLOAD_API_KEY` | The shared key also set in Reqflow (32 characters or more). Without it, Annexure A shows the requisition saved in AppNote, with a warning. |
| `ALLOW_REQFLOW_EDITS` | `false`. `true` sends approval progress to Reqflow (document 06 §2). |
| `REQFLOW_PRINT_TIMEOUT_MS`, `REQFLOW_PRINT_MAX_MB`, `REQFLOW_WRITE_TIMEOUT_MS` | Optional limits for those calls (defaults 30000, 25 and 15000) |
| `COMPANY_NAME`, `NOTE_PREFIX`, `COMPANY_STATE_CODE` | Printed company name; prefix for a note number the app makes itself; the company's GST state code, which decides CGST+SGST against IGST |
| `PDF_FONT_DIR` | Only if Arial is not installed. Without Arial, PDFs print "Rs." instead of the ₹ sign. |
| `DEMO_PASSWORD` | The password `npm run db:seed` gives every demo user. Use a unique one. |

Keys used only by the one-time foreign-table setup (section 6), as temporary PowerShell variables, never in `.env`: `APPNOTE_FDW_SETUP_DB_URL`, `REQFLOW_FDW_SETUP_URL` and `SITEERP_FDW_SETUP_URL`.

Keys the setup **writes into `.env` itself**: `APPNOTE_RUNTIME_DB_PASSWORD`, `REQFLOW_FDW_PASSWORD`, `SITEERP_FDW_PASSWORD` and `SITEERP_VENDOR_FDW_PASSWORD`, plus the new `APPNOTE_DB_URL`.

Optional keys used only by `npm run db:check-sources` and the two sync scripts: `REQFLOW_DATABASE_URL`, `SITEERP_DATABASE_URL` and `SOURCE_PGSSL`. `APPNOTE_RUNTIME_DB_ROLE` renames the restricted login, which is not recommended.

The development PC's `.env` predates the current setup script. It still has `REQFLOW_DATABASE_URL` and `SITEERP_DATABASE_URL`, has no `APPNOTE_RUNTIME_DB_PASSWORD`, and its `APPNOTE_DB_URL` uses the `postgres` superuser.

## 6. Create the tables and the links

```powershell
npm run db:seed
```

`db:seed` runs `src/schema.sql` and then adds the demo users (`jaswinder`, `mansi`, `saurabh`, `abhishek`, `vipul`, `harshada`, `accounts`, `md`, `chairman`, `admin`), four demo projects and three demo vendors. Every demo user gets `DEMO_PASSWORD`. Use `npm run db:init` for the tables only.

Then make the foreign tables, in one PowerShell window. Use your own local administrator URLs, and type them only in this window:

```powershell
$env:APPNOTE_FDW_SETUP_DB_URL = '<admin URL to approval_notes>'
$env:REQFLOW_FDW_SETUP_URL    = '<admin URL to the local Reqflow database>'
$env:SITEERP_FDW_SETUP_URL    = '<admin URL to the local Site ERP database>'
npm run db:setup-fdw
```

What it does (all of it is in `src/db-setup-fdw.js`):

1. Checks that both source databases are on the same PostgreSQL server and have every column AppNote needs.
2. Creates four logins: `approval_note_runtime`, which the app runs as, and the source logins `approval_note_reqflow_ro`, `approval_note_siteerp_ro` and `approval_note_siteerp_vendor_rw`.
3. Grants them only what they need, and creates the foreign servers `reqflow_fdw`, `siteerp_fdw` and `siteerp_vendor_write_fdw`.
4. Imports the foreign tables.
5. Rewrites `APPNOTE_DB_URL` in `.env` to the restricted login, and removes the setup and source URLs from `.env`.

Close that PowerShell window afterwards, so that no later process inherits the administrator URLs.

## 7. Run it

```powershell
npm run dev     # restarts when a file changes (node --watch)
npm start       # plain start, as on the server
```

The console shows:

```text
Approval Note Generator v0.2 listening on all network interfaces on port <port>
Quotation learning is scheduled for the first Saturday monthly at 12:00 a.m. IST.
Reqflow updates are off (ALLOW_REQFLOW_EDITS is not true).
Database connected: approval_notes
```

Open `http://localhost:<port>`, sign in as `admin`, and change the password from the user menu. Add people under **Masters → People**. To try a role, sign in as the demo user that has it.

`http://localhost:<port>/api/health` answers with the database state and the reading mode, without signing in.

## 8. Before every commit

```powershell
npm test
```

This runs `node --test "test/*.test.js"`: **155 tests, of which 151 pass and 4 fail** at handover. The 4 failures are all in `test/ai-extraction.test.js`. Commit `9564872` (7 Dec 2026) made the check of docAI's answers stricter (it now wants `vendor.city` and a prompt version), but the test data was not updated. Fix the test data first, so that a new failure stands out (document 09 #15).

The tests cover money, GST, TDS/TCS, the comparison, quotation versions, parsing, Pay Note arithmetic, the Reqflow write-back messages, the sign-in throttle and the workflow permissions. They do not cover the routes. So also:

1. Try the change in the browser with every role it affects (preparer, checker, accounts, verifier, approver, admin).
2. With the app running, the API checks: `bash test/e2e.sh`, `bash test/e2e-versions.sh` and `bash test/e2e-users.sh`, in Git Bash. They sign in as the demo users. Set `BASE` to the API address (default `http://localhost:3000/api`) and `DEMO_PASSWORD` to the demo password. `node test/ui-check.mjs` runs browser checks and needs Chrome.
3. `npm run sample` builds a sample PDF in `sample-output/` without a database. `SAMPLE_VENDORS=2` or `=1` shows the yellow and orange headings.
4. Run `git status` and `git diff --staged`. Check that no `.env`, `uploads/`, `sample-output/` or `eng.traineddata` is staged.

There is no typecheck, no linter and no build step. `npm run check` only checks that `src/server.js` parses. To check every file:

```powershell
git ls-files "*.js" "*.mjs" | ForEach-Object { node --check $_ }
py -m py_compile python\extract_quote.py
```

**Never test against the live Reqflow.** Without `REQFLOW_API_BASE_URL`, the code calls `https://reqflow.dhartidredging.com/api`. With `ALLOW_REQFLOW_EDITS=true` and the real key, a test note would write status updates into real requisitions.

## 9. Handy commands

| Task | Command |
|---|---|
| Recreate missing tables after pulling a schema change | `npm run db:init`. Use an administrator `APPNOTE_DB_URL`, then grant the restricted login (document 05 §4). |
| Start from empty | `npm run db:reset`: **drops every AppNote table**, then seeds. Development only. |
| Remove all notes but keep users and masters | `npm run db:reset-notes` shows what would go. `npm run db:reset-notes -- --yes` removes notes, Pay Notes and their uploaded files. |
| See Reqflow's and Site ERP's columns | `npm run db:check-sources`. It needs `REQFLOW_DATABASE_URL` and `SITEERP_DATABASE_URL` and reads no rows. |
| Quotation-learning run now / last report | `npm run extraction:learn` / `npm run extraction:report` |
| Copy production data for testing | `pg_dump` `approval_notes` on the Server PC (document 03 §5), and restore it into a **differently named** local database. Copy `uploads\` too if you need the files. The data contains vendors' bank details and real prices, so delete the copy when done. The foreign tables in a restored copy still point at the server's database names. Rerun section 6 against your local copies. |
| Reset a forgotten password | An administrator opens **Masters → People → Edit** and types a new one. If no administrator can sign in, see document 08, "Sign-in and sessions". |

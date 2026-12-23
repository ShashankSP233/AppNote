# 03. Production Operations (Server PC)

> **Production is live and holds real approval notes, prices and vendor bank details.** Purchase and Accounts use it during the working day, so pick a quiet time for any restart, update or database work. **No backup of AppNote has ever been made**: make one before anything else (section 5).

## 1. The production setup

| Item | Value |
|---|---|
| Machine | Office **Server PC** (Windows), internal IP `192.168.1.110`. It hosts all the company's websites, each in `D:\<app folder>`. |
| App folder | `D:\ApprovalNote`, a git clone of the company repository `Software-Dharti/AppNote`. The server pulls only `main`. |
| Code on the server | The same as `main` on GitHub, `897ceaf` (confirmed by Shashank on 23 Dec 2026) |
| Node.js | 24.19.0 |
| Python | 3.14.7. `APPNOTE_PYTHON` in `.env` points at the `python.exe` of a Python installation in the Windows user's profile (`AppData\Local\Python`). |
| Process manager | **PM2**, process name `appnote`. PM2 starts at boot. |
| How PM2 starts it | From `ecosystem.config.cjs` (in the repository): app `appnote`, working folder `D:/ApprovalNote`, script `src/server.js`, interpreter `node`, restart automatically, no file watching. The same file defines `docai` (below). |
| Port and binding | **8060**, on every network interface (`HOST=0.0.0.0`) |
| Settings | `D:\ApprovalNote\.env` (never overwrite it; never commit it). The non-secret settings on 23 Dec 2026 were `NODE_ENV=development`, `SESSION_HOURS=12`, `SESSION_COOKIE_SECURE` not set, `EXTRACTION_MODE=auto`, `ALLOW_REQFLOW_EDITS=false`, `UPLOAD_DIR=./uploads`, and `REQFLOW_API_BASE_URL` pointing at Reqflow's API on the same PC (`127.0.0.1`, port 8080). The Reqflow key and the docAI key are set. Whether `SESSION_SECRET` is set was not recorded (section 3). |
| Database | PostgreSQL 18 on the Server PC, database **`approval_notes`**, 36 tables plus the schemas `fdw_reqflow`, `fdw_siteerp` and `fdw_siteerp_write` (pgAdmin, 23 Dec 2026). The app connects as the restricted login **`approval_note_runtime`**, so the foreign-table setup has been run there. Shashank described the database as neatly set up, holding only required data. |
| Shared PostgreSQL | The same server holds `approval_notes`, `insitefuel_v3`, `postgres`, `routeback`, `siteroad`, `siteroadv2`, `siterp` (Site ERP) and `sitexpense`. **No `reqflow` database is in that list**, although AppNote reads Reqflow through foreign tables and the setup accepts only databases on the same server. Where the Reqflow foreign tables point was not recorded (section 3, and document 09 #5). |
| Machine-wide `DATABASE_URL` | Set for another application. **Leave it alone.** Every app on the Server PC uses its own key. AppNote reads only `APPNOTE_DB_URL`. |
| Uploaded files | `D:\ApprovalNote\uploads\`: every quotation, requisition scan, Pay Note invoice and supporting document. **Not** in git and not in the database. |
| Backups | None made so far. The intended place is `D:\backup` (section 5). |
| Inside the office | `http://192.168.1.110:8060/` |
| From outside | `https://appnote.dhartidredging.com/`, published by Nginx. Its configuration and certificates are in `C:\webportal\nginx\config`. |
| DNS | Controlled by the company's IT department |
| Linked apps on the same PC | Reqflow (API on port 8080; AppNote reads its database and fetches PDFs from its API), Site ERP (database `siterp`; AppNote reads and inserts vendors), docAI (document 06) |
| docAI | PM2 process `docai`: `D:/docAI/.venv/Scripts/python.exe -m quotation_service`, working folder `D:/docAI`. Local only, not published by Nginx. It is the same as the copy on the development PC and gets its own handover. |

### How a request reaches AppNote

```text
Office user ──▶ http://192.168.1.110:8060 ───────────────────────┐
                                                                  ▼
Outside user ─▶ https://appnote.dhartidredging.com ─▶ Nginx ─▶ node D:\ApprovalNote\src\server.js (PM2 "appnote")
                                                                  │
                         ┌────────────────────────────────────────┼─────────────────────────┐
                         ▼                                        ▼                         ▼
              PostgreSQL "approval_notes"             Reqflow API 127.0.0.1:8080      docAI (local)
               + foreign tables → Reqflow, siterp
```

If users in the office can't connect but the server itself can, port 8060 must be allowed through Windows Firewall:

```cmd
netsh advfirewall firewall add rule name="AppNote" dir=in action=allow protocol=TCP localport=8060
```

### What `NODE_ENV=development` means here

The app reads `NODE_ENV` in three places (`src/server.js`):

- **Session cookies** are marked secure only in production, unless `SESSION_COOKIE_SECURE` says otherwise. Today they are not secure, so the same cookie works on the internal `http://` address and on the public `https://` one.
- **Start-up checks:** only in production does the app refuse to start without `SESSION_SECRET` and `APPNOTE_DB_URL`. In development a missing `SESSION_SECRET` silently falls back to a fixed text that is written in the public code.
- **Caching:** static files are cached for an hour in production, and not at all today.

The app always trusts one proxy (`trust proxy` is set to 1), whatever `NODE_ENV` says. Error details are never sent to the browser in either mode. Document 09 #6 explains how to move to production without locking out the office.

## 2. Day-to-day PM2 commands

Run these in PowerShell on the Server PC, as the Windows user that owns PM2:

```powershell
pm2 status                        # appnote and docai should show "online"
pm2 logs appnote --lines 100      # start-up lines, [error], [audit], [reqflow], [document] lines
pm2 restart appnote               # users stay signed in (sessions are in the database)
pm2 stop appnote
pm2 start appnote
pm2 save                          # remember the process list for the next boot
pm2 describe appnote              # script path, working folder, restarts, log file paths
```

- Log files are in `%USERPROFILE%\.pm2\logs\`. `pm2 flush` empties them. AppNote logs no line per request, only start-up lines, warnings and errors.
- A restart clears the wrong-password counters, which are kept in memory.
- `.env` is read from the **working folder**, which must be `D:\ApprovalNote` ("exec cwd" in `pm2 describe appnote`). If it is wrong, the app falls back to a local `postgres` default and the log says "Database is not reachable".
- **Don't run `pm2 env` and paste its output anywhere.** It can show secrets.
- **Recreating the processes** (only if they are missing from `pm2 status`):

  ```powershell
  cd D:\ApprovalNote
  pm2 start ecosystem.config.cjs --only appnote
  pm2 save
  ```

  Without `--only appnote`, PM2 also starts `docai`.

- **Health check** from the Server PC:

  ```powershell
  curl.exe http://127.0.0.1:8060/api/health
  ```

  It answers `200` with `"ok":true` and the database name when the database is reachable, and `503` when it is not.

## 3. Before any database command: check the database, the login and the mode

Run these from `D:\ApprovalNote`. They print names and yes/no answers, never a password:

```powershell
node -e "require('dotenv').config(); const u=new URL(process.env.APPNOTE_DB_URL); console.log(u.pathname.slice(1), u.username)"
node -e "require('dotenv').config(); console.log('NODE_ENV', process.env.NODE_ENV || '(not set)', '| SESSION_SECRET set:', Boolean(process.env.SESSION_SECRET))"
```

The first must print `approval_notes approval_note_runtime`. If it prints anything else, or fails, stop.

**Check the second line once and act on it.** If `SESSION_SECRET set: false`, sessions are signed with the fixed development text from the public code. Generate a secret (the command is in `.env.example`), add it to `.env` and to the envelope, and restart. Everyone has to sign in again.

To see which databases the foreign tables read (this prints host, port and database name, no passwords):

```powershell
psql -U postgres -d approval_notes -c "SELECT srvname, srvoptions FROM pg_foreign_server;"
```

Expect `siteerp_fdw` and `siteerp_vendor_write_fdw` to name `siterp`. Write down what `reqflow_fdw` names. If it is a database that is not on this server, the Reqflow side of AppNote depends on it (document 09 #5).

## 4. Deployment procedure

Development happens on the development PC. Changes are pushed to the company repository, then pulled onto the Server PC.

### On the development PC first

```text
1. npm test: 151 pass; the only failures are the 4 known ones in ai-extraction.test.js
   (fewer once document 09 #15 is fixed)
2. Feature tried locally with every role it affects
3. Changed src/schema.sql? → tried with npm run db:init on a copy of production data,
   and section 6 below planned
4. git diff reviewed; no .env, uploads\, sample-output\ or eng.traineddata staged
5. Pushed to Software-Dharti/AppNote (only branches; never --mirror), merged to main
```

### On the Server PC

1. **Pick a quiet time.** The app is unavailable for a few seconds.
2. **Back up** (section 5): the database and `uploads\`.
3. **Record the current state:**

   ```powershell
   cd D:\ApprovalNote
   git status            # must show no modified tracked files
   git log -1 --oneline  # note it: this is the rollback point
   ```

   If `git status` shows changed files, someone edited the server copy. One commit in the history (`00f3ec6`, the PM2 file) was made on a machine without a git identity, probably this one (document 07). Commit or save the changes before pulling; don't discard them unread.

4. **Get the code:**

   ```powershell
   git pull origin main
   ```

5. **Dependencies,** if `package.json` or `package-lock.json` changed:

   ```powershell
   npm install
   ```

6. **Schema**, if `src/schema.sql` or `src/db-init.js` changed: section 6.
7. **Restart and save:**

   ```powershell
   pm2 restart appnote
   pm2 save
   ```

8. **Verify:**
   - `pm2 status` shows `online` and the restart count does not climb,
   - `pm2 logs appnote --lines 30` shows "listening on all network interfaces on port 8060", "Reqflow updates are off" and "Database connected: approval_notes",
   - `curl.exe http://127.0.0.1:8060/api/health` returns `"ok":true`,
   - sign in at `https://appnote.dhartidredging.com/`, open a note, and check that its PDF opens with Reqflow's requisition as Annexure A, and that the vendor list (Masters → Vendors) loads.
9. Tell users to refresh their browser (Ctrl+F5). Static files have no version number in their address.

**Rollback:**

- **Code only:** `git checkout <rollback commit>`, then `pm2 restart appnote`. The schema only ever adds tables and columns, so older code normally runs on a newer schema.
- **If the data itself is wrong:** restore the database backup taken in step 2 (section 5).

## 5. Backups (MANUAL: none made yet)

No backup of AppNote had been made by 23 December 2026. The intended place is `D:\backup`, where the other apps' backups are kept by hand. Nothing in the repository makes backups, and no schedule exists.

A complete AppNote backup has two parts:

```powershell
$stamp = Get-Date -Format "yyyyMMdd_HHmm"
New-Item -ItemType Directory -Force "D:\backup\AppNote_$stamp"
pg_dump -U postgres -Fc -f "D:\backup\AppNote_$stamp\approval_notes.dump" approval_notes
robocopy D:\ApprovalNote\uploads "D:\backup\AppNote_$stamp\uploads" /E
```

`pg_dump` asks for the `postgres` password (in the envelope). If `pg_dump` is not found, use the full path under `C:\Program Files\PostgreSQL\18\bin\`.

What the backup holds, and why it must stay private:

- The dump contains every note, price, user password hash and session.
- It also contains the foreign-server **user mappings**, and with them the passwords of AppNote's Reqflow and Site ERP logins.
- `uploads\` holds the vendors' quotations and invoices.

Keep backups as private as the envelope. Copy `D:\ApprovalNote\.env` into the same folder only if the folder will be kept that private too.

The dump does not contain the PostgreSQL **logins** themselves: logins belong to the whole server, not to one database. Restoring on the same server is fine. On a new server, run `npm run db:setup-fdw` again after the restore (document 02 §6).

All backups would sit on the Server PC's own D: drive. **A backup on the same disk does not survive a disk failure.** Copy the newest backup to another machine or drive every week until a schedule exists (document 09 #1).

### Restore

Stop the app first, so that nothing writes mid-restore. Then run the checks in section 3. Restore into a fresh database first, which is safest:

```powershell
pm2 stop appnote
psql -U postgres -c "CREATE DATABASE approval_notes_restore;"
pg_restore -U postgres -d approval_notes_restore D:\backup\AppNote_<stamp>\approval_notes.dump
# Check the restored data, then swap the databases (no connections may be open):
#   ALTER DATABASE approval_notes RENAME TO approval_notes_old;
#   ALTER DATABASE approval_notes_restore RENAME TO approval_notes;
robocopy D:\backup\AppNote_<stamp>\uploads D:\ApprovalNote\uploads /E
pm2 start appnote
```

Then check that notes open, and that the vendor list and the Reqflow requisition picker load. If the foreign tables fail, rerun the foreign-table setup (document 02 §6) with the administrator URLs.

**Test a restore** into a spare database on the development PC, so you know the backups actually work.

## 6. Changing the schema on production

There is no migration runner and nothing changes the schema at start-up. `src/schema.sql` creates or extends tables with `IF NOT EXISTS`, and `npm run db:init` runs it. The restricted login the app runs as can't create tables, so:

1. Back up (section 5).
2. Run `db:init` once with an administrator URL, typed only in this window. It overrides `.env` for this one command, because `dotenv` never replaces a variable that is already set:

   ```powershell
   cd D:\ApprovalNote
   $env:APPNOTE_DB_URL = '<administrator URL to approval_notes>'
   npm run db:init
   ```

3. Give the app's login the new tables and sequences:

   ```powershell
   psql -U postgres -d approval_notes -c "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO approval_note_runtime; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO approval_note_runtime;"
   ```

4. Close the PowerShell window, then `pm2 restart appnote`.

Without step 3, the new feature fails with "permission denied for table …".

`db:init` does more than create tables (`src/db-init.js`):

- it adds and checks the `gst_treatment` column of `quotations`,
- it sets the user `abhishek` named "Abhishek Agarwal" to role `accounts` with designation "Head of Accounts", every time it runs,
- it converts open notes that still have the old single approval step into separate Managing Director and Chairman steps.

**Never run these on production:**

- `npm run db:reset`: drops every AppNote table.
- `npm run db:seed`: adds the demo users with the demo password.
- `npm run db:reset-notes -- --yes`: deletes every note, Pay Note and their files.

## 7. Routine maintenance

| When | Task |
|---|---|
| Before every update | Backup (section 5) |
| Weekly (until automated) | Copy the newest backup off the Server PC |
| Monthly | Check free space on D:. `uploads\` and the PM2 logs grow. Check `pm2 status` for the restart count. Read `pm2 logs appnote` for `[error]` lines. |
| First Saturday of the month, midnight (automatic) | The quotation-learning run adjusts reading confidence from confirmed corrections. An administrator can read the report at `/api/extraction-learning/report`, or run `npm run extraction:report`. Nothing to do unless it fails. |
| On staff changes | An administrator opens **Masters → People**: add, change role, reset a password, or deactivate. There is no delete. Deactivating does not end a session that is in use (document 08, "Sign-in and sessions"). |
| Accounts staff | The Head of Accounts signs Accounts steps in their own name. Their designation must contain "Head of Accounts". Other Accounts logins type the name of the person who checked (document 04 §6). |
| New Managing Director or Chairman | The approver's designation (or name) must contain "Managing Director" or "Chairman", or they can't be chosen for that step (document 04 §4). |
| If `ALLOW_REQFLOW_EDITS` is switched on | Check **Masters → Requisitions**, which shows the Reqflow update queue with failures and a Retry button (document 06 §2) |
| Sessions | Expired rows in `app_sessions` are deleted every hour by the app |

There is no monitoring or uptime check. Users reporting a problem is currently the only alarm.

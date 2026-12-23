# 08. Troubleshooting Runbook

**First steps for any production problem:**

1. Run `pm2 status`. Is `appnote` online, and is its restart count climbing? Is `docai` online?
2. Run `pm2 logs appnote --lines 200`. Look for `Database is not reachable`, `[error]`, `[db]`, `[audit]`, `[document]`, `[reqflow]` and `[pdfjs]` lines.
3. Ask the user for the exact message on the page, and which note or Pay Note they were on (its number is enough).

A message on the page is usually the app refusing something on purpose: a business rule. Read the message before treating it as a bug. Document 04 explains the rules behind most of them. When the page says "Something went wrong at our end. The details are in the server log.", the real error is the `[error]` line in the PM2 log.

## Users can't reach the site

| Symptom | Likely cause | Fix |
|---|---|---|
| Nothing loads on either address | Server PC off, PM2 process down, or PostgreSQL stopped | `pm2 status`, then `pm2 start appnote` (or recreate it, document 03 §2), then `pm2 save`. Read the log for start-up errors. |
| `ERR_CONNECTION_REFUSED` on port 8060 | Node not running, or listening on another port | The log should show `Approval Note Generator v0.2 listening on …:8060`. Check with `netstat -ano \| findstr :8060`. |
| `EADDRINUSE` on 8060 after a restart | An old `node.exe` still holds the port | `netstat -ano \| findstr :8060` gives the PID. Check in Task Manager that it is AppNote's Node (not another app's), end it, then `pm2 restart appnote`. |
| Works on the Server PC, but not from office PCs | Windows Firewall | Add the port 8060 rule (document 03 §1). Check the IP is still `192.168.1.110`. |
| The internal address works, the public one doesn't | Nginx stopped or its configuration changed, the certificate expired, or DNS changed | Check Nginx on the Server PC (`C:\webportal\nginx\config`). DNS is the IT department's. |
| Public address shows a 502 or 504 page | Nginx is up but AppNote is not answering | As "Nothing loads" above |
| A page looks wrong after an update | The browser kept the old script or styles | Ctrl+F5 |
| The PDF viewer inside the app stays blank | pdf.js files not served. The log shows `[pdfjs] Could not send …`. | Run `npm ci` in `D:\ApprovalNote` (pdfjs-dist missing), then restart. Fixed for dot folders in `5581f36`. |
| Disk full | `uploads\`, backups or PM2 logs have grown | Move old backups off the machine. `pm2 flush` empties the PM2 logs. Never delete from `uploads\`. |

## Start-up and database

| Message in the PM2 log | Cause | Fix |
|---|---|---|
| "Database is not reachable: … Check APPNOTE_DB_URL and PostgreSQL availability…" | PostgreSQL stopped, `APPNOTE_DB_URL` missing or wrong, or PM2's working folder is not `D:\ApprovalNote`. **The app keeps running** without the database, and every page fails. | Start PostgreSQL in `services.msc` (named like `postgresql-x64-18`). Run the checks in document 03 §3. Check "exec cwd" in `pm2 describe appnote`. Then `pm2 restart appnote`. |
| "… password authentication failed for user "approval_note_runtime"" | The password in `APPNOTE_DB_URL` no longer matches the login | Compare with the envelope. Don't change the login's password by hand without updating `.env`. |
| "APPNOTE_DB_URL must point to the AppNote database in production…" | `NODE_ENV=production` and no `APPNOTE_DB_URL` | Put it back in `.env` |
| "SESSION_SECRET must be set before running in production. Refusing to start." | `NODE_ENV=production` and no `SESSION_SECRET` | Put the value from the envelope back. If there is none, generate one (`.env.example` shows how), add it to `.env` and the envelope. Everyone signs in again. |
| "[db] idle client error: …" | A database connection dropped, for example during a PostgreSQL restart | Usually harmless. Restart the app if pages keep failing. |
| "[audit] …" | Writing a history row failed | The action itself went through. Read the message: usually the database was briefly unreachable. |
| "[session] expired-session cleanup failed: …" | The hourly removal of old sessions failed | Harmless once. If it repeats, the database is unreachable. |
| `permission denied for table …` (or sequence) after an update | A new table was created by `db:init` with an administrator login, but `approval_note_runtime` was never given rights on it | Grant the rights (document 03 §6) |
| `relation "…" does not exist` after an update | The update needs schema changes that were not applied | Run `npm run db:init` with an administrator URL (document 03 §6). **Never** `db:reset`. |
| The app shows unfamiliar notes or none at all | It points at the wrong database | Stop. Run the database check (document 03 §3). |

## Sign-in and sessions

| Symptom | Cause | Fix |
|---|---|---|
| "That username and password do not match." | Wrong password, or the account is inactive. Usernames are not case-sensitive. | An administrator opens **Masters → People**: tick Active, or type a new password (at least 8 characters). Nothing forces a change at the next sign-in; the app only reminds the user to set their own password. |
| "Too many attempts. Try again in N minutes." | 5 wrong passwords for that username, or 20 from that address, within 15 minutes. The lock lasts 15 minutes. | Wait, or `pm2 restart appnote` (the counts are in memory) |
| Many users locked out at once through the public address | Everyone comes through Nginx. If Nginx doesn't pass `X-Forwarded-For`, they all share one address and its 20 attempts. | Restart to clear it, then check Nginx's configuration (document 09 #9) |
| "Please sign in to continue." after a while | The session ended: 12 hours without any request (`SESSION_HOURS`), or the user signed out elsewhere | Sign in again |
| A user still has old rights after an admin changed them | The session keeps a copy of the user as at sign-in | The user signs out and in again |
| **A deactivated user is still working** | The same: deactivating or resetting a password doesn't end sessions (document 09 #7) | End the user's sessions with the command below |
| Signed in on the public address, but signed out on the internal one | Two different web addresses keep two different cookies | Expected. Sign in on each. |
| "You cannot deactivate your own account…" or "This is the only active administrator…" | Built-in protections | Use another administrator, or make someone else an administrator first |
| No administrator can sign in | Passwords forgotten | See below |

**Ending one user's sessions.** From `D:\ApprovalNote`, in Command Prompt (`cmd`, not PowerShell, which would change `$1`), with the username as the last word:

```cmd
node -e "require('dotenv').config(); const {Client}=require('pg'); const c=new Client({connectionString:process.env.APPNOTE_DB_URL}); c.connect().then(()=>c.query(`DELETE FROM app_sessions WHERE sess->'user'->>'username' ILIKE $1`,[process.argv[1]])).then(r=>{console.log('sessions ended:', r.rowCount); return c.end()})" someusername
```

**Setting a temporary password** (for example when no administrator can sign in). Same place, same Command Prompt. It uses the app's own hashing (bcrypt, cost 10) and makes the account active:

```cmd
node -e "require('dotenv').config(); const {Client}=require('pg'); const b=require('bcryptjs'); const c=new Client({connectionString:process.env.APPNOTE_DB_URL}); c.connect().then(()=>c.query('UPDATE users SET password_hash=$1, is_active=true, password_changed_at=NULL, updated_at=now() WHERE lower(username)=lower($2)',[b.hashSync(process.argv[1],10),process.argv[2]])).then(r=>{console.log('updated:', r.rowCount); return c.end()})" "<temporary password>" admin
```

It should print `updated: 1`. Sign in and change the password at once (user menu, Change password). Until then the app reminds the user to set their own. Don't leave the command in the shell history on a shared PC, and never write the password down outside the envelope.

## "I can't do it" and "I can't see it"

| Message | Cause | What to do |
|---|---|---|
| "This action needs one of these roles: …" | The role isn't allowed (document 04 §2) | Change the role in Masters → People, or ask someone with the right role. The user signs in again afterwards. |
| "There is no open approval step assigned to your role and account." / "You do not have an open assigned step at this stage." | The user isn't one of the reviewers chosen for the open stage, or the earlier stage isn't finished | Check the note's workflow panel. The preparer chose the reviewers at submission (document 04 §4). |
| "Someone has already acted on this step. Refresh the note to see its current status." | Two people acted at the same moment | Refresh |
| "Edits were requested from the preparer. Resubmit the note before approving it." | An edit request is open | The preparer edits and resubmits |
| "Only the person who prepared this note can …" | Submit, resume and delete belong to the preparer | Ask the preparer, or an administrator |
| "Only a held or rejected note can be resumed." / "Only a draft can be deleted." | The note's status doesn't allow it | Check the status. A submitted note can't be deleted. |
| "The approval assignments are missing. Ask an administrator to restore the workflow." | The preparer resubmits after an edit request, but the note has no rows in `workflow_steps` | How this was handled before is not recorded. Look at the note's `workflow_steps` and `audit_log` rows, and try a fix on the development PC's copy first. Don't edit production tables by hand without a backup. |
| "Only Accounts can …" / "Accounts closes the approval note." | Payments, tax treatment and closing are Accounts' (document 04 §6–§8) | Ask any Accounts user |
| A user sees nothing in the inbox | Nothing is assigned to them, or their role has no step | Normal. Every user can still open every note from the lists. |

## Creating and submitting a note

| Message | Meaning | What to do |
|---|---|---|
| "Choose a requisition from Reqflow before creating the approval note." | Every note starts from a Reqflow requisition | Pick one |
| "Requisition … is … in Reqflow. An approval note can only be made once the requisition is approved and assigned to Purchase (In Progress)." | The requisition is not `in_progress` | Purchase assigns it in Reqflow first |
| No requisitions to choose from | None is `in_progress`, or the Reqflow foreign tables fail | Document 06 §2, "When it breaks" |
| "That approval note number is already in use." | Typed numbers must be unique | Use another number, or leave it empty for a generated one |
| The **Submit** button stays disabled, with a list of reasons | The readiness check (document 04 §4) | Fix each reason in the list. The most common is "Machine-read figures are still unconfirmed on …": open each quotation, compare with the attached copy, and mark it confirmed. |
| "The linked Reqflow requisition could not be loaded. Reconnect Reqflow before submitting this note." | The foreign tables can't reach Reqflow's database | Document 06 §2 |
| "The first approver must be designated as the Managing Director." / "The final approver must be designated as the Chairman." | MD and Chairman are recognised from the user's **designation** (document 04 §1) | An administrator corrects the designation in Masters → People |
| "The Managing Director and Chairman steps must be assigned to different people." | Same person chosen twice | Choose two people |
| "A selected reviewer for the … stage is no longer active…" | A reviewer was deactivated | Choose another reviewer |
| "This vendor fails or has not demonstrated a mandatory criterion…" | The vendor assessment on the note says no | Update the assessment, or select another vendor |

## Quotations and reading them

Reading a quotation automatically only fills in a draft: a person always confirms the figures. Failures never stop an upload.

| Message on the quotation | Cause | What to do |
|---|---|---|
| "Nothing could be read from the attachment automatically. Enter the figures by hand against the attached copy." | All readers failed | Type the figures. Then check the causes below. |
| "OCR produced no readable text from the attached images." / OCR errors in the log | Poor scan, or tesseract couldn't get its language file (it downloads it the first time, document 06 §4) | Type the figures. Check internet access from the Server PC, or put `eng.traineddata` in place (document 06 §4). |
| "Python extraction exceeded 45 seconds." / Python errors in the log | `APPNOTE_PYTHON` points at a missing Python, or the Python reader failed | Check the path in `.env` still exists (`& "<path>" --version`). Without `APPNOTE_PYTHON`, Windows may run the Microsoft Store `python` alias, which does nothing. |
| "The AI reader could not be reached…" | docAI not running, or `EXTRACTION_SERVICE_URL` wrong | `pm2 status`, `pm2 logs docai`. docAI's own handover covers it. |
| "The AI reader rejected AppNote's API key. Check EXTRACTION_SERVICE_KEY." | The key differs between AppNote's and docAI's `.env` | Make them match, restart both |
| "The AI reader took too long to answer." / "The AI reader is busy with other documents." | docAI or its Ollama model is slow or busy | Try again later. Large scans take minutes. |
| "…a response AppNote does not understand" | AppNote's and docAI's versions don't match (document 06 §3) | Update both from their repositories together |
| "The reader found Dharti Dredging & Infrastructure Limited (the buyer) as the vendor…" | The reader took the buyer's name | Type the supplier's name |
| "That file is larger than the 25 MB limit." | `MAX_UPLOAD_MB` | Make the file smaller, or raise the limit in `.env` and restart |

## PDFs and Annexure A

| Symptom | Cause | Fix |
|---|---|---|
| Annexure A says "The official Reqflow requisition print could not be accessed (Reqflow returned 401)…" | The download key differs between AppNote and Reqflow | Make `APPNOTE_REQFLOW_DOWNLOAD_API_KEY` the same in both `.env` files (at least 32 characters), restart both |
| Annexure A says "…could not be loaded…" | Reqflow API down, wrong `REQFLOW_API_BASE_URL`, or the requisition not printable | `pm2 status`, `pm2 logs reqflow-api`, and the log line `[document] Reqflow print unavailable for note …` |
| Every PDF takes about 30 seconds | Reqflow doesn't answer, so each PDF waits for the timeout | Bring Reqflow back, or lower `REQFLOW_PRINT_TIMEOUT_MS` |
| A PDF fails with a server error | Usually a missing attached file in `uploads\`. The log has `[error]`. | Check the file named in the log exists in `D:\ApprovalNote\uploads\`. Restore it from the backup. |

## Pay Notes and Accounts

| Message | Meaning | What to do |
|---|---|---|
| "Only the person who prepared the approval note can raise its Pay Notes." | Pay Notes belong to the note's preparer | Ask them |
| "Explain why this payment is not in the approved schedule." | An unscheduled payment needs a reason (document 04 §7) | Write one |
| "Choose a milestone from the approved schedule." | A milestone Pay Note must name a milestone | Pick one |
| "Give a reason for cancelling." | Every cancellation needs a reason. A Pay Note with payments recorded, or already paid, can't be cancelled. | Write one |
| A draft Pay Note can't be deleted: "This Pay Note has been through approval. Cancel it instead, with a reason." | It has approval steps | Cancel it |
| "Enter the amount paid." / "Enter the date of payment." / "Enter the bank account…" | Recording a payment needs these | Fill them in |
| The 194Q TDS figure looks wrong | Under 194Q only the part of the year's purchases from that vendor above ₹50 lakh bears TDS, counting earlier purchases first (document 04 §7) | Check the vendor's earlier Pay Notes. Accounts can change a Pay Note's tax treatment. |

## Vendors and Reqflow updates

| Symptom | What to do |
|---|---|
| "The vendor was selected in AppNote, but SiteERP could not be updated…" | Document 06 §1, "When it breaks" |
| Vendor picker empty | Document 06 §1 |
| "Vendor records are managed in SiteERP." | Expected. Create or edit the vendor in Site ERP. |
| Masters → Requisitions shows failed Reqflow updates | Only when the switch is on (document 06 §2c). Read the error, fix Reqflow, press Retry. |

## Unexpected errors

| Symptom | Cause | Fix |
|---|---|---|
| "Something went wrong at our end. The details are in the server log." | An unexpected exception. The PM2 log has `[error]` with the stack trace. | Read it. Reproduce on the development PC with similar data. |
| "There is nothing at that address." | A wrong API address, often an old browser tab after an update | Ctrl+F5 |
| Site ERP or Reqflow restored or renamed, and AppNote's lists now fail | The foreign tables point at the old database | Run `npm run db:setup-fdw` again with administrator URLs (document 02 §6, document 03 §6) |

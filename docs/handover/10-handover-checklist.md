# 10. Handover Checklist (AppNote)

This records what was handed over on 23 December 2026, and what the developer who takes over AppNote should do first. It was prepared before a replacement developer was appointed, so it is written for whoever takes over.

## A. Access

| # | Item | State at handover |
|---|---|---|
| A1 | Source code | GitHub `Software-Dharti/AppNote`, holding every branch (`main` and 8 feature branches). Work only from this repository. The public personal copy `ShashankSP233/AppNote`, where pull requests #1–#14 live, stays as it is. |
| A2 | `git remote` on the Server PC and the development PC | **Server PC:** `D:\ApprovalNote` pulls `main` from the company's GitHub. **Development PC:** `D:\Projects\AppNote` still points at the personal repository. Change it with `git remote set-url origin https://github.com/Software-Dharti/AppNote.git`. Push only named branches: never `--mirror` or `--all`, never the `refs/codex` checkpoint refs or the `backup/...` branches (document 09 #3). |
| A3 | Server PC (`192.168.1.110`) | Windows login and the remote-access login in the sealed envelope. PM2, PostgreSQL 18 and Nginx run there. |
| A4 | PM2 | Processes `appnote` and `docai`, set up from `ecosystem.config.cjs`. Run `pm2` as the same Windows user that set it up; otherwise `pm2 status` shows an empty list. |
| A5 | Production database | PostgreSQL 18, database `approval_notes`, login `approval_note_runtime`. The `postgres` password is in the envelope. Run the database check first (document 03 §3). |
| A6 | AppNote administrator account | In the envelope |
| A7 | Nginx and certificates | `C:\webportal\nginx\config` on the Server PC. AppNote is published at `https://appnote.dhartidredging.com/`. docAI is not published. |
| A8 | DNS | Controlled by the IT department |
| A9 | Development PC | Stays with the company, with the code at `D:\Projects\AppNote`, docAI at `D:\Projects\docAI`, and local databases filled with demo data (document 02) |
| A10 | Linked apps | Site ERP (vendors), Reqflow (requisitions, the requisition PDF, status updates switched off) and docAI (document 06). docAI gets its own handover. |
| A11 | Business contacts | Vipul Save Sir (owner of all the company's web apps); Saurabh Sir, Purchase Head (decides when Reqflow updates are switched on); Abhishek Sir, Head of Accounts |

## B. Sealed credentials envelope

Shashank is preparing one sealed envelope for all the company's web apps. For AppNote it contains every item listed in document 00, "Credentials":

1. Server PC Windows login, and the remote-access method and login
2. PostgreSQL `postgres` password (production)
3. Production `.env` secrets in `D:\ApprovalNote\.env`: `APPNOTE_DB_URL`, `SESSION_SECRET` if set, the four foreign-table passwords, `APPNOTE_REQFLOW_DOWNLOAD_API_KEY` and `EXTRACTION_SERVICE_KEY`
4. AppNote administrator account name and password
5. Login for the company GitHub account `Software-Dharti`
6. Development PC PostgreSQL password

No secrets are being rotated as part of this handover. If `SESSION_SECRET` turns out not to be set, set one and add it to the envelope (document 09 #6).

## C. Knowledge transfer sessions

None are planned. This pack, the code and its history are the knowledge transfer. Shashank's own annotated printout of `docs/AppNote-Guide.pdf` goes with this pack. Questions can go to Shashank Singh Parihar at pariharsks@gmail.com.

## D. State at handover

| # | Item | Value |
|---|---|---|
| D1 | `main` on GitHub and the development PC | `897ceaf` (15 Dec 2026, pull request #14) |
| D2 | Server PC deployed commit | The same as `main` on GitHub, confirmed by Shashank. Check with `git log -1 --oneline` in `D:\ApprovalNote`. |
| D3 | Uncommitted changes on the Server PC | Not recorded. One commit in the history was made there (`00f3ec6`, document 07). Check with `git status` before the first update. |
| D4 | Production database | `approval_notes`, 36 tables, the schemas `fdw_reqflow`, `fdw_siteerp` and `fdw_siteerp_write`. Holds only required data. |
| D5 | Production process | PM2 `appnote`, `node D:\ApprovalNote\src\server.js`, port 8060, `http://192.168.1.110:8060/` and `https://appnote.dhartidredging.com/` |
| D6 | Mode and versions on the Server PC | `NODE_ENV=development`, Node.js 24.19.0, Python 3.14.7. Whether `SESSION_SECRET` is set was not recorded (document 03 §3). |
| D7 | Switches | `ALLOW_REQFLOW_EDITS=false`. It stays off until Saurabh Sir confirms directly, after 12 successful approval notes. `EXTRACTION_MODE=auto`. |
| D8 | Branches | `main`, `iteration-hell`, `PayNote_dev`, `ui-polish`, `app-hardening`, `schedule-templates`, `accounts-desk`, `reqflow-writeback`, `fix-pdfjs-serving`, all merged. All are kept. Plus two local `backup/...` branches on the development PC (document 07). |
| D9 | Tests on the development PC | `npm test`: 155 run, 151 pass, 4 fail (all in `test/ai-extraction.test.js`, outdated test samples, document 09 #15). `npm run check` passes, and every JavaScript file passes `node --check`. There is no typecheck or build step. |
| D10 | Backups | **None made.** The intended place is `D:\backup` (document 09 #1). |
| D11 | Work in progress or promised to users | No scheduled work. AppNote is in its feedback stage in production, waiting for feedback from the Purchase and Accounts departments. |
| D12 | Users | The list was not recorded for this pack. Document 04 §1 has the query. |
| D13 | Integrations | Site ERP vendors read and inserted; Reqflow requisitions read and its PDF fetched; Reqflow updates off; docAI local (document 06) |

## E. First tasks (suggested order)

1. **Make a full backup now**, database and `uploads\`, and copy it off the Server PC. Then schedule nightly backups and test a restore on the development PC (document 09 #1, document 03 §5).
2. **Point the development PC at the company repository** `Software-Dharti/AppNote` by updating `origin`, and push only branches from then on (document 09 #2, #3).
3. **Record the server's state**: run `git status` and `git log -1 --oneline` in `D:\ApprovalNote`, check `SESSION_SECRET` is set, and find out where `reqflow_fdw` points (document 03 §3, document 09 #5, #6).
4. **Check for demo passwords** and record the user list (document 04 §1, document 09 #2, #25).
5. **Fix the resume bug** that can skip Accounts, and check production for affected notes (document 09 #11).
6. **Close the security gaps**: sessions of deactivated users, file types on download, and the decision on the internal address and production mode (document 09 #7, #8, #9, #6).
7. **Add monitoring** of `/api/health` (document 09 #4).
8. **Fix the 4 failing tests** and run the tests on every push (document 09 #15).
9. Collect the feedback from Purchase and Accounts, and agree with Saurabh Sir when the 12 approval notes have been completed before switching on Reqflow updates (document 09 #17).
10. Correct `README.md`, `.env.example` and the other files listed in document 09 (P3).

Before the first deployment of your own, read document 03 §4 through once, and practise a backup and restore on the development PC.

## Sign-off

This handover pack, the documentation and the setup it describes were prepared by Shashank Singh Parihar, outgoing developer, as a courtesy, and signed off by him on 23 December 2026.

<div class="signature-space" style="height: 40mm"></div>

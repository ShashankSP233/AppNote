# Reusable prompt: build a handover pack for one app

Open Claude Code in the app's folder, fill in the three lines at the top, and paste everything
below the line. Run it once per app.

---

I'm leaving the company and need a handover pack for this app, written for the developer who replaces me.
Use the ReqFlow pack in D:\Projects\reqflow\docs\handover\ as the model: same files, same style, same level of detail.

App name: <APP NAME>
What I already know about production (hosting, server, domain, backups, who uses it): <FILL IN, or write "ask me">
Related apps it talks to: <e.g. ReqFlow, AppNote, or "none / find out">

**What to do**

1. Read everything first. That means the README and any existing docs, package files and config, the folder structure, every route/page/module, the database schema and migrations, `.env.example` files, deploy/PM2/IIS/Docker config, and the full git history (all branches, tags, merges, remotes). Go through `git log --stat` and look at diffs where the commit message doesn't say enough. Then tell me your plan, and ask me in one go about anything only I can know: how production runs, the network path, start-on-boot, backups, credentials, differences between the server copy and the repo.
2. Create `docs/handover/` with these files (leave out any that don't apply and say why):
   - `00-START-HERE.md`: index, the app at a glance, the most important warnings, list of what goes in the sealed credentials envelope (names only), contacts
   - `01-system-overview.md`: purpose, users, architecture diagram, tech stack, repo map
   - `02-local-setup-guide.md`: fresh Windows laptop to a running app, step by step, with env key names only
   - `03-production-operations.md`: where and how it runs, start/stop/logs, deploy procedure, backup and restore, health checks, maintenance schedule
   - `04-roles-and-workflow.md`: users/roles, permission table, business rules and status flows (or the app's main features if it has no workflow)
   - `05-api-and-database-reference.md`: every endpoint and who can call it, every table, how to change the schema safely
   - `06-integrations.md`: every external system or other app it talks to, keys (names only), failure behaviour
   - `07-change-history-logbook.md`: every commit grouped into phases, branches and PRs, links to existing debug logs, a template for continuing the log
   - `08-troubleshooting-runbook.md`: symptom → cause → fix
   - `09-known-issues-and-risks.md`: ranked P1/P2/P3 risks and bugs found in the code, plus a table of outdated statements in the existing docs
   - `10-handover-checklist.md`: access transfers, envelope contents, knowledge-transfer sessions, first-week tasks for my replacement, ending with a one-sentence sign-off
3. Make the printable PDFs. Copy `D:\Projects\reqflow\docs\handover\_tools\` into this repo's `docs/handover/_tools/`, change the `project` line in `build-pdfs.mjs` to "<APP NAME> Handover Pack", and run `node docs/handover/_tools/build-pdfs.mjs`. If markdown-it isn't found, set `MARKDOWN_IT_PATH` to the markdown-it folder under `D:\Projects\reqflow\node_modules\.pnpm\`. One PDF per document, in `docs/handover/print/`, plus one merged `<APP NAME>-Handover-Pack-COMPLETE.pdf` (set its name with `HANDOVER_FILE`).

**Rules**

- Never put passwords, keys, tokens, connection strings or any `.env` value in the docs. Read `.env` files for key names only and never print their values. Credentials go only in the sealed envelope.
- Every statement must come from the code, the git history or my answers. Ask me everything you can't verify in one go, before writing.
- No checkbox symbols, fill-in lines or empty table cells anywhere. Put "–" in a table cell that has nothing to say. If something isn't recorded anywhere, say so plainly in a sentence.
- Write plainly, for someone who has never seen this app.
- Don't change any app code and don't touch production. Report bugs and security holes in 09 instead.
- Leave existing docs as they are. Don't commit unless I ask, and never add Claude co-author lines.

**Before you finish, check:**

- Search the pack for every `.env` value without printing it: no matches allowed.
- All links between the docs work.
- Endpoint and table counts match the code.
- Run the project's typecheck or build if it has one, and tell me the result.
- Every PDF exists, including the merged one, whose page count equals the sum of the single PDFs give or take one per document. Open a few pages, including document boundaries, to check tables and diagrams don't break.

Then give me a short summary: what you created, the checks and their results, and the most serious risks.

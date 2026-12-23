# 04. Roles, Permissions and Workflow

Every rule below is enforced on the server: in the route files (`src/routes/`), in `src/workflow-permissions.js` and `src/workflow-engine.js`, and in the readiness checks in `src/notes-repo.js` and `src/paynotes-repo.js`. Hiding a button is never the protection.

## 1. The six roles

| Role | Label on screen | Who it is for | What it does |
|---|---|---|---|
| **preparer** | Preparer (Purchase) | Purchase staff | Creates notes, uploads and confirms quotations, selects the vendor, writes the payment schedule, submits; raises the Pay Notes on their own notes |
| **checker** | Checker | Purchase checking | Reviews and edits the note at the Checker step, at the same time as Accounts; approves, holds, rejects or sends it back |
| **accounts** | Accounts | Accounts department | Verifies GST, PAN, bank and MSME, confirms tax on every line, sets TDS and TCS; acts at the Accounts step; records payments and the original invoice; closes the approval note |
| **verifier** | Verifier | Senior review | Reviews and edits after Checker and Accounts have both approved |
| **approver** | Approver | The Managing Director and the Chairman | The Managing Director approves first, the Chairman last. Which approver is which comes from the designation (or name): it must contain "Managing Director" or "Chairman". |
| **admin** | Administrator | The developer and system owner | Everything above, plus users. **`requireRole` lets an admin through every role check** (`src/middleware.js`). |

The role is stored in `users.role`, and the database allows only these six values. Each user has exactly one role.

**Accounts is one desk.** Any Accounts user may act on any Accounts step, whoever it was assigned to (`stepOpenTo` in `workflow-permissions.js`, since `185c420`). The Head of Accounts signs in their own name. They are recognised by "Head of Accounts" in their designation. Any other Accounts login, such as a shared department account, must type the name of the person who did the check, and that name is printed (`signsAsSelf` in `routes/accounts.js`).

**The session holds a copy of the user** taken at sign-in. A changed role, a new designation or a deactivation takes effect only at the user's next sign-in. Sessions renew with every request and end after 12 hours without one, so an active user keeps the old rights indefinitely (document 09 #7).

**User administration** (Masters → People, admin only):

- Usernames can't be changed. They are stored as typed and matched without regard to case.
- Passwords need at least 8 characters.
- There is no delete: deactivate instead, so that past decisions stay attached to their notes.
- An admin can't deactivate their own account or demote the last active admin.
- "Own password set" shows whether the user has set their own password. An admin reset clears it again on purpose.

### Users at handover (23 Dec 2026)

The list of production accounts was not recorded at handover. Shashank described the production database as holding only required data. To see it:

```powershell
psql -U postgres -d approval_notes -c "SELECT username, role, designation, is_active, password_changed_at IS NOT NULL AS own_password FROM users ORDER BY role, username;"
```

`npm run db:seed` creates demo users named after real staff: `jaswinder`, `mansi`, `saurabh`, `abhishek`, `vipul`, `harshada`, `accounts`, `md`, `chairman` and `admin`. If any of them exists in production with `own_password` false, it may still have the demo password from the public README. Have it changed (document 09 #2).

## 2. Permission matrix

"Everyone" means any signed-in user. **AppNote does not limit what anyone can see**: every signed-in user can list and open every note, its PDF, its files, its change history and every Pay Note. Only changes are limited.

| Area | View | Create and change | Notes |
|---|---|---|---|
| Sign in, own password | Everyone | Everyone | The current password is asked for |
| Users | Everyone sees names and roles (for choosing reviewers). Admins also see e-mail and password status. | Admin | – |
| Projects (local list) | Everyone | Preparer, admin | New notes take their project from Reqflow |
| Vendors (from Site ERP) | Vendor picker: everyone, without bank details. Vendor master with bank details: Accounts, admin. | Not in AppNote. Accounts and admin record verification ticks (`vendor_reviews`). | Created in Site ERP, or by AppNote when a vendor is selected (§5) |
| Reqflow projects and requisitions | Everyone | – | Read live |
| Create an approval note | – | **Everyone, any role** | No role check on `POST /api/notes` (document 09 #10) |
| Edit a note in draft, on hold or rejected | Everyone | The preparer of that note, admin | – |
| Edit a submitted note (quotations, items, criteria, schedule, details) | Everyone | Whoever has an open step at the current stage, and admin | Not after approval |
| Accounts tab (tax per line, checklist, TDS/TCS, GST hold) | Everyone (it is part of the note). The checklist endpoint: preparer, Accounts, approver, admin. | The preparer before submission; Accounts and admin while the note is open | – |
| Confirm the Accounts review (signer name) | – | Accounts, admin | – |
| Submit, resubmit, resume | – | The preparer, admin | – |
| Approve, hold, reject a stage | – | The assigned person, or anyone with the role if the stage is unassigned. Accounts: any Accounts user. | Admin can act on any open stage |
| Request edits (send back) | – | Checker, verifier, Accounts, approver with an open step; admin | – |
| Approve on behalf of everyone remaining | – | Admin | Records the admin as the signer on every remaining step |
| Delete a note | – | The preparer, while it is a draft. **Admin: any note, in any status.** | Deletes its uploaded files too |
| Raise a Pay Note | Everyone | The preparer of the approval note, admin | Only on a fully approved note |
| Pay Note Accounts tab | Everyone | Accounts while its Accounts step is open; admin until it is approved | – |
| Record or remove a payment; mark the original invoice received | – | Accounts, admin | – |
| Close an approval note | – | Accounts, admin | – |
| Reqflow update queue (only used when switched on) | Admin | Admin (Retry) | – |
| Quotation-learning report | Admin | – | – |

## 3. Numbers and codes

| What | Format | How it is made |
|---|---|---|
| Approval note number | Typed by the preparer, so that each approval can use its own authorised prefix. It must be unique, a single line, at most 160 characters, and can be corrected while the note is editable. | If left empty: `<NOTE_PREFIX>/<financial year, e.g. 26-27>/<month>/<sequence>`. The sequence is the highest in that financial year plus one, under a database lock. |
| Pay Note number | `<approval note number>/PN-<n>` | `n` counts the Pay Notes of that note |
| Quotation version | 1, 2, 3 … per vendor | "Revise" makes the next version |
| Vendor code (created in Site ERP by AppNote) | Same prefix and width as the newest Site ERP code, for example `VEN-0042` | Highest existing number + 1, **without** Site ERP's lock (document 06 §1) |
| Annexure letters | A requisition, B comparative statement, C payment schedule, D onwards one per quotation, selected vendor first | `buildAnnexures` in `src/doc/index.js` |

## 4. The approval note

### Statuses (`approval_notes.status`)

```text
draft ──submit──▶ pending_check ──▶ pending_verify ──▶ pending_approval ──▶ approved ──(Pay Notes)──▶ closed
                  (Checker and       (Verifier)         (MD, then
                   Accounts together)                    Chairman)
   any pending stage ──hold──▶ on_hold ──resume──▶ back to the stage where it stopped
   any pending stage ──reject─▶ rejected ──resume or resubmit──▶
   any pending stage ──request edits──▶ on_hold with an edit request ──resubmit──▶ pending_check (all steps again)
```

`pending_accounts` and `pending_closure` are still allowed by the database. They belong to older flows: an Accounts-only stage before 8 Dec 2026, and a closure sign-off before `7affe64`. New notes don't reach them, but the code still handles them.

### Creating a note

- It must start from a **Reqflow requisition with status `in_progress`**, meaning approved in Reqflow and assigned to Purchase ("An approval note can only be made once the requisition is approved and assigned to Purchase (In Progress)."). This rule was added in `504515e`.
- The requisition, its project, site and lines are **copied into the note** (`source_requisition_snapshot`) and into the priced schedule at rate 0. Annexure A stays stable even if the requisition changes later in Reqflow.

### What blocks submission (`assessReadiness`, `src/notes-repo.js`)

- no subject; no requisition; the linked Reqflow requisition can't be loaded,
- no quotation attached,
- any quotation whose machine-read figures are still unconfirmed ("Machine-read figures are still unconfirmed on …"),
- no vendor selected, or no reason written ("It is printed on the front page."),
- an empty priced schedule.

Warnings that don't block: only one quotation (single source needs a written justification), no payment schedule, and no payment or delivery terms.

### Submitting and assigning reviewers

On the first submission the preparer chooses reviewers per stage:

- Each stage can have up to 20 people. A stage left empty is open to anyone with that role.
- Exactly **one Managing Director** and exactly **one Chairman** must be chosen, and they must be different people. Their designation or name must contain "Managing Director" or "Chairman".
- Every reviewer must be active and have the stage's role, or be an admin.

### Deciding

- A stage moves on only when **every** pending step in its group has approved. Checker and Accounts are one group.
- Hold, reject and request-edits always need a comment.
- **Accounts can approve only when** every line's tax rate is confirmed, the GST, PAN, bank, MSME, duplicate-payment and budget checks are ticked, a section is chosen for any TDS or TCS marked applicable, and the Accounts review is confirmed with a signer name ("The accounts checks are not complete.").
- After the Chairman, the note is **approved**. If the Reqflow switch is on, the requisition is marked completed (document 06 §2).
- **Request edits** puts the note on hold with the request text. It clears the Accounts review and every line's tax confirmation. The preparer edits, then "Resubmit for all approvals" restarts every step with the same reviewers.
- **Resume** after a hold or rejection reopens the earliest stage that was not fully approved, without clearing anything. It has a bug: see document 09 #11.
- **Admin approve-all** approves every pending or held step at once, records the admin as the signer ("Approved by … (administrator) on behalf of the remaining approvers"), and completes the note.
- Every decision and comment is kept in `workflow_comment_history`, and every change in `audit_log`. The Workflow tab and the change history show them.

## 5. Quotations and the comparison

- **Reading:** with `EXTRACTION_MODE=auto` (production), the app reads the PDF text, then OCR, then docAI when the confidence is below `EXTRACTION_ESCALATION_CONFIDENCE`. Python rules interpret the text. A failure never blocks the upload: the user types the figures instead. Below `EXTRACTION_CONFIDENCE_FLOOR` the screen warns that the figures are a draft.
- **Confirming:** a person opens each quotation, checks it against the attached copy and confirms it. A quotation needs a vendor name and either lines, a basic value or a total. When an extracted quotation is confirmed, the proposal and the corrections are stored in `quotation_extraction_feedback`, which the monthly learning run uses.
- **GST treatment:** each quotation records whether its prices include GST, exclude it, or are unclear. An inclusive printed total is used as it is, and GST is added once only when prices exclude it.
- **Revise:** the previous version is kept and marked superseded. If the revision has no readable lines, the previous lines are copied and flagged for checking. Deleting the newest version brings the previous one back.
- **Vendor matching:** a quotation is linked to an active Site ERP vendor by the vendor chosen in the picker, or by GSTIN and name, by GSTIN alone, or by name. Any name is accepted without a match.
- **Selecting a vendor:** needs a reason, a comparable price, and no failed mandatory criterion. If the quotation has a GSTIN or PAN and no Site ERP vendor matches, AppNote **adds the vendor to Site ERP** (document 06 §1). A failure there never stops the selection.
- **Ranking:** L1 is the lowest landed cost. Overall ranking weighs price, delivery, payment terms (advance, credit and retention turned into one cash-flow figure) and technical criteria scored 0 to 10. Vendors with a failed mandatory criterion are not ranked.
- **Heading colours:** blue for 3 or more offers, yellow for 2, orange for 1.

## 6. Accounts

- Each line keeps both the GST rate proposed and the rate Accounts confirmed, so the PDF can print "18% proposed, 5% confirmed". Editing a line in a way that affects tax clears its confirmation.
- TDS and TCS sections and rates come from `src/tax.js`. They are **defaults to save typing, not authority**, and every figure can be edited.
- The checks it runs:
  - the GSTIN check digit, and that the PAN inside it matches,
  - section 206AA (20% without a PAN) and 206AB (raised rate for a non-filer),
  - a warning when 194Q and 206C(1H) are both set,
  - a warning when TDS is worked out on a value that includes GST,
  - a duplicate-payment warning: same vendor, nearly the same amount, within 90 days.
- **GST hold:** the preparer or Accounts can mark GST to be held back from the payments until the vendor's GST filing is confirmed. A later "GST release" Pay Note pays it out.

## 7. Pay Notes

### Statuses (`pay_notes.status`)

```text
draft ──submit──▶ pending_check ──▶ pending_verify ──▶ pending_approval ──▶ pending_payment ──payments──▶ paid
  (hold, reject, request edits and resume work as for approval notes)      cancelled (with a reason)
```

- **Raising:** only on a fully **approved** note that is not closed, and only by the note's preparer or an admin. There are three kinds:
  - **milestone**: a line of the approved payment schedule,
  - **unscheduled**: a reason is required,
  - **GST release**: only when GST is on hold.
- **Reviewers** are suggested from the approval note's own workflow, with the same rules (one MD, one Chairman).
- **Figures** (`src/paynote-calc.js`, also run in the browser so screen and saved figures agree):
  - bill = quantity × rate, less the approved discount; GST on the bill,
  - TDS on the bill or, under 194Q, only on the part of the year's purchases above ₹50 lakh,
  - freight with its own GST and TDS,
  - advances: an advance is adjusted at full value on a later Pay Note,
  - GST on hold.

  Every automatic figure can be overridden.
- **Liquidated damages (LD)** apply only on the **final** payment of a note whose LD terms apply. The due date and the actual delivery date must be entered. A changed LD figure needs a reason.
- **What blocks submission:**
  - no lines, or a line without description or bill amount,
  - a missing invoice number, date or uploaded invoice,
  - no reason on an unscheduled payment,
  - a purchase different from the approval without a variance explanation,
  - an amount payable of zero.
- **Accounts gate:** the Accounts step can approve only after Accounts has verified the Pay Note, with a signer name. If purchases exceed the approved value, Accounts must also record an acknowledgement.
- **Payment:** after the Chairman, the Pay Note waits for payment. Accounts records each transfer: company and account paid from, date, amount, mode, UTR. It can't exceed what remains. When the remainder is zero, the Pay Note is **paid**.
- **Cancel:** by the preparer or an admin, with a reason, and only while no payment is recorded. A draft that never went through approval can be deleted instead.

## 8. Closing the approval note

Accounts (or an admin) closes an approved note from its payments page (`7affe64`). It can't close while:

- a Pay Note is still open ("Finish, cancel or delete them first."),
- an original invoice has not been marked received.

If a balance or held GST remains unpaid, a reason is required and the note is marked **short-closed**. Closing is immediate: the older three-step closure sign-off (Accounts, MD, Chairman, table `closure_steps`) is only reached by notes already in `pending_closure`.

## 9. Other rules worth knowing

- The front page shows only a summary. The full comparative statement is Annexure B, in landscape.
- A PDF attached to a quotation is inserted page for page after that vendor's annexure. A file that can't be opened (damaged, encrypted, over 40 pages) is named on the annexure with the reason. Every original, including superseded versions, is in the ZIP.
- Without Arial on the server, PDFs print "Rs." instead of ₹.
- **5 wrong passwords for one username within 15 minutes lock that username for 15 minutes**, and 20 from one address lock the address. The counters are in memory (`src/login-throttle.js`).
- Almost every change is written to `audit_log`, with the before and after values for notes. The Workflow tab shows the change history. A few changes are not recorded (document 09 #20).

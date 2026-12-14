// Pay Notes: one per payment against an approved approval note, and the
// closure sign-off that finishes the approval note once it has been paid.
//
// A Pay Note is raised by the note's preparer, checked by Accounts and the
// checkers, verified, approved by the MD and the Chairman, and then paid by
// Accounts, who record each transfer.

import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { one, many, query, tx } from '../db.js';
import { wrap, httpError, requireAuth, audit, upload, storedPath } from '../middleware.js';
import { loadNote } from '../notes-repo.js';
import { num, round2 } from '../domain.js';
import { userHasOpenWorkflowStep, activeWorkflowStages } from '../workflow-permissions.js';
import {
  createWorkflow, resolveAssignments, suggestedAssignments, STAGE_ORDER,
} from '../workflow-engine.js';
import {
  loadPayNote, paymentSummary, listPaymentNotes, payNotesForNote, approvedFigures,
  draftLines, looksLikeAdvance, priceLines, noteSummary, pricingContext, isLastMilestone, OPEN_PAY_NOTE,
} from '../paynotes-repo.js';
import { paymentLedger, TOLERANCE } from '../paynote-calc.js';
import { auditChange } from '../audit-changes.js';
import { signsAsSelf } from './accounts.js';

const router = express.Router();
router.use(requireAuth);

const payNoteFlow = createWorkflow({
  docTable: 'pay_notes',
  fk: 'pay_note_id',
  stepsTable: 'pay_note_steps',
  commentTable: 'pay_note_comment_history',
  editTable: 'pay_note_edit_requests',
});

// The closure sign-off: Accounts confirms the payments, then the MD and the
// Chairman close the note.
const CLOSURE_STAGES = [
  { type: 'accounts', status: 'pending_closure', role: 'accounts', label: 'Accounts', group: 1 },
  { type: 'approve_md', status: 'pending_closure', role: 'approver', label: 'Managing Director', group: 2 },
  { type: 'approve_chairman', status: 'pending_closure', role: 'approver', label: 'Chairman', group: 3 },
];
const closureFlow = createWorkflow({
  docTable: 'approval_notes',
  fk: 'note_id',
  stepsTable: 'closure_steps',
  stages: CLOSURE_STAGES,
});

const EDITABLE = ['draft', 'on_hold', 'rejected'];
const KINDS = ['milestone', 'unscheduled', 'gst_release'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function requirePayNote(id) {
  const payNote = await loadPayNote(Number(id));
  if (!payNote) throw httpError(404, 'There is no Pay Note with that id.');
  return payNote;
}

async function requirePaymentNote(id) {
  const note = await loadNote(Number(id), { includeFiles: false });
  if (!note) throw httpError(404, 'There is no approval note with that id.');
  return note;
}

const isPreparerOf = (note, user) => user.role === 'admin' || Number(note.prepared_by) === Number(user.id);

function assertPreparerCanEdit(payNote, user) {
  if (!EDITABLE.includes(payNote.status)) {
    throw httpError(409, 'This Pay Note is in approval and cannot be changed. Ask a reviewer to request edits.');
  }
  if (user.role !== 'admin' && Number(payNote.prepared_by) !== Number(user.id)) {
    throw httpError(403, 'Only the person who prepared this Pay Note can change it.');
  }
}

function assertAccountsCanEdit(payNote, user) {
  if (user.role === 'admin' && !['paid', 'cancelled', 'pending_payment'].includes(payNote.status)) return;
  if (user.role !== 'accounts') throw httpError(403, 'Only Accounts can change the tax treatment of a Pay Note.');
  if (!userHasOpenWorkflowStep(payNote, user, ['accounts'])) {
    throw httpError(409, 'Accounts can change the tax treatment only while its Accounts step is open.');
  }
}

/** Accounts staff, or an administrator. */
const isAccountsUser = (user) => ['accounts', 'admin'].includes(user?.role);

const text = (value, max = 4000) => {
  const clean = String(value ?? '').trim();
  if (clean.length > max) throw httpError(400, `Keep each text under ${max} characters.`);
  return clean || null;
};

const dateOrNull = (value) => {
  if (!value) return null;
  const clean = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) throw httpError(400, 'Dates must be in the form YYYY-MM-DD.');
  return clean;
};

/**
 * Prices the lines with everything the Pay Note knows (advances, 194Q, LD)
 * and saves them with their totals. Call inside a transaction, after any
 * change to the Pay Note's own fields.
 */
async function saveLines(payNoteId, lines) {
  const header = await one('SELECT * FROM pay_notes WHERE id = $1', [payNoteId]);
  const note = await loadNote(header.note_id, { includeFiles: false });
  const context = await pricingContext(header, note, await payNotesForNote(header.note_id), lines);
  const { lines: priced, totals } = priceLines(lines, context);
  // Lines keep their ids across a reprice, so anyone holding a line (Accounts
  // setting GST on hold, say) still finds it. Only this Pay Note's own ids count.
  const own = new Set((await many('SELECT id FROM pay_note_items WHERE pay_note_id = $1', [payNoteId])).map((r) => Number(r.id)));
  await query('DELETE FROM pay_note_items WHERE pay_note_id = $1', [payNoteId]);
  for (const [index, line] of priced.entries()) {
    await query(
      `INSERT INTO pay_note_items
         (id, pay_note_id, line_no, source_note_item_id, description, invoice_no, invoice_date,
          quantity, unit, rate, discount_pct, bill_override, bill_amount, gst_rate, gst_amount,
          tds_section, tds_base_override, tds_base, tds_rate, tds_amount,
          freight_amount, freight_gst_rate_override, freight_gst_rate, freight_gst,
          freight_tds_rate_override, freight_tds_rate, freight_tds,
          gst_on_hold, gross_amount, net_payable, remarks, hold_gst, gst_on_hold_override)
       VALUES (COALESCE($31::int, nextval(pg_get_serial_sequence('pay_note_items', 'id'))),
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$32,$33)`,
      [payNoteId, index + 1, line.source_note_item_id || null, line.description, line.invoice_no || null,
        line.invoice_date || null, line.quantity, line.unit || null, line.rate, line.discount_pct, line.bill_override,
        line.bill_amount, line.gst_rate, line.gst_amount,
        line.tds_section || null, line.tds_base_override, line.tds_base, line.tds_rate, line.tds_amount,
        line.freight_amount, line.freight_gst_rate_override, line.freight_gst_rate, line.freight_gst,
        line.freight_tds_rate_override, line.freight_tds_rate, line.freight_tds,
        line.gst_on_hold, line.gross_amount, line.net_payable, line.remarks || null,
        own.delete(Number(line.id)) ? Number(line.id) : null, // each id once
        line.hold_gst, line.gst_on_hold_override],
    );
  }
  const ld = totals.ld;
  await query(
    `UPDATE pay_notes
        SET bill_total = $2, gst_total = $3, freight_total = $4, tds_total = $5, gst_on_hold_total = $6,
            gross_total = $7, advance_adjusted = $8, amount_payable = $9,
            ld_days_late = $10, ld_rate = $11, ld_base = $12, ld_assessed = $13, ld_amount = $14,
            purchase_value = CASE WHEN kind = 'gst_release' THEN 0 ELSE $15::numeric END, updated_at = now()
      WHERE id = $1`,
    [payNoteId, totals.bill_total, totals.gst_total, totals.freight_total, totals.tds_total,
      totals.gst_on_hold_total, totals.gross_total, totals.advance_adjusted, totals.amount_payable,
      ld?.days_late ?? null, ld ? ld.rate : null, ld ? ld.base : null, ld ? ld.amount : 0, totals.ld_amount, totals.purchase_value],
  );
  return totals;
}

/**
 * Other Pay Notes still being prepared on the same approval note take their
 * automatic figures (advance, LD base) from this one, so reprice them too.
 */
async function repriceOpenSiblings(noteId, exceptId = 0) {
  const open = await many(
    `SELECT id, amount_payable FROM pay_notes WHERE note_id = $1 AND id <> $2 AND status = ANY($3::text[])`,
    [noteId, exceptId, EDITABLE],
  );
  for (const sibling of open) {
    const items = await many('SELECT * FROM pay_note_items WHERE pay_note_id = $1 ORDER BY line_no, id', [sibling.id]);
    const totals = await saveLines(sibling.id, items);
    if (Math.abs(totals.amount_payable - num(sibling.amount_payable)) > 0.005) await clearAccountsVerification(sibling.id);
  }
}

/** Re-flags whether purchases on this approval note now exceed the approval. */
async function refreshExcessFlag(noteId) {
  const note = await loadNote(noteId, { includeFiles: false });
  const ledger = paymentLedger(await payNotesForNote(noteId), approvedFigures(note));
  await query(
    `UPDATE pay_notes SET exceeds_approved = $2
      WHERE note_id = $1 AND kind <> 'gst_release' AND NOT is_advance
        AND status IN ('draft','pending_check','pending_verify','pending_approval','on_hold')`,
    [noteId, ledger.exceeds_approved],
  );
}

async function clearAccountsVerification(payNoteId) {
  await query(
    `UPDATE pay_notes SET accounts_verified_at = NULL, accounts_verified_by = NULL, accounts_signer_name = NULL
      WHERE id = $1`,
    [payNoteId],
  );
}

/** A typed figure, or null to let it be worked out. */
const overrideOf = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(String(value).replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0) throw httpError(400, 'Figures must be zero or more.');
  return n;
};

const LINE_FIELDS = (line) => ({
  id: line.id ? Number(line.id) : null,
  source_note_item_id: line.source_note_item_id ? Number(line.source_note_item_id) : null,
  description: text(line.description, 1000) || '',
  invoice_no: text(line.invoice_no, 120),
  invoice_date: dateOrNull(line.invoice_date),
  quantity: line.quantity,
  unit: text(line.unit, 40),
  rate: line.rate,
  discount_pct: line.discount_pct,
  bill_override: overrideOf(line.bill_override),
  gst_rate: line.gst_rate,
  tds_section: text(line.tds_section, 40),
  tds_base_override: overrideOf(line.tds_base_override),
  tds_rate: line.tds_rate,
  freight_amount: line.freight_amount,
  freight_gst_rate_override: overrideOf(line.freight_gst_rate_override),
  freight_tds_rate_override: overrideOf(line.freight_tds_rate_override),
  hold_gst: line.hold_gst === true || line.hold_gst === 'true',
  gst_on_hold_override: overrideOf(line.gst_on_hold_override),
  remarks: text(line.remarks, 1000),
});

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

router.get('/', wrap(async (req, res) => {
  const notes = await listPaymentNotes({ search: req.query.search || null, status: req.query.status || null });
  res.json({ notes });
}));

/**
 * Every payment recorded between two dates (inclusive), oldest first: the
 * payments register Accounts takes into Excel. Payments on cancelled or
 * rejected Pay Notes are left out, as they are from the ledger.
 */
router.get('/payments', wrap(async (req, res) => {
  const isoDate = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : null);
  const now = new Date();
  const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const from = isoDate(req.query.from) || `${fyStartYear}-04-01`;
  const to = isoDate(req.query.to) || `${fyStartYear + 1}-03-31`;
  if (from > to) throw httpError(400, 'The start date is after the end date.');

  const payments = await many(
    `SELECT pp.id, pp.paid_on, pp.amount, pp.payment_mode, pp.utr_reference,
            pp.paid_from_company, pp.paid_from_account, pp.remarks, pp.recorded_by_name, pp.recorded_at,
            p.id AS pay_note_id, p.pay_note_no, p.kind, p.is_advance, p.status AS pay_note_status,
            n.id AS note_id, n.note_no, n.subject, sel.vendor_name,
            COALESCE(n.source_requisition_snapshot->>'project_name', pr.name) AS project_name
       FROM pay_note_payments pp
       JOIN pay_notes p ON p.id = pp.pay_note_id
       JOIN approval_notes n ON n.id = p.note_id
       LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
       LEFT JOIN projects pr ON pr.id = n.project_id
      WHERE pp.paid_on BETWEEN $1::date AND $2::date
        AND p.status NOT IN ('cancelled','rejected')
      ORDER BY pp.paid_on, pp.recorded_at, pp.id`,
    [from, to],
  );
  res.json({ from, to, payments });
}));

/** Pay Notes and closures waiting on the signed-in person. */
router.get('/inbox', wrap(async (req, res) => {
  res.json(await payNoteInbox(req.user));
}));

/** What the inbox and the dashboard show as waiting on `user`. */
export async function payNoteInbox(user) {
  const candidates = await many(
    `SELECT p.id, p.note_id, p.pay_note_no, p.pay_note_date, p.kind, p.status, p.current_stage, p.amount_payable,
            p.prepared_by, p.updated_at, n.note_no, n.subject, sel.vendor_name AS selected_vendor,
            EXISTS (SELECT 1 FROM pay_note_edit_requests er WHERE er.pay_note_id = p.id AND er.status = 'pending') AS edit_request_pending
       FROM pay_notes p
       JOIN approval_notes n ON n.id = p.note_id
       LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
      WHERE p.status IN ('pending_check','pending_verify','pending_approval','pending_payment','on_hold')`,
  );
  const ids = candidates.map((c) => c.id);
  const steps = ids.length
    ? await many('SELECT * FROM pay_note_steps WHERE pay_note_id = ANY($1::int[])', [ids])
    : [];

  const payNotes = candidates.filter((candidate) => {
    if (candidate.status === 'pending_payment') return ['accounts', 'admin'].includes(user.role);
    if (candidate.status === 'on_hold') {
      return candidate.edit_request_pending && Number(candidate.prepared_by) === Number(user.id);
    }
    const doc = { ...candidate, steps: steps.filter((s) => s.pay_note_id === candidate.id) };
    return userHasOpenWorkflowStep(doc, user);
  }).map((candidate) => ({ ...candidate, amount_payable: num(candidate.amount_payable) }));

  const closing = await many(
    `SELECT n.id, n.note_no, n.subject, n.status, n.short_closed, n.closure_requested_at, sel.vendor_name AS selected_vendor
       FROM approval_notes n LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
      WHERE n.status = 'pending_closure'`,
  );
  const closureSteps = closing.length
    ? await many('SELECT * FROM closure_steps WHERE note_id = ANY($1::int[])', [closing.map((n) => n.id)])
    : [];
  const closures = closing.filter((note) => userHasOpenWorkflowStep(
    { ...note, steps: closureSteps.filter((s) => s.note_id === note.id) }, user,
  ));
  // Accounts: fully paid notes to close, and those still waiting on an original invoice.
  if (isAccountsUser(user)) {
    const done = (await listPaymentNotes({ status: 'approved' })).filter((n) => n.payment_status.key === 'fully_paid');
    for (const n of done) {
      if (!closures.some((c) => Number(c.id) === Number(n.id))) {
        closures.push({ id: n.id, note_no: n.note_no, subject: n.subject, status: n.status, selected_vendor: n.selected_vendor, needs: n.payment_status.ready ? 'Close the note' : 'Original invoice' });
      }
    }
  }

  return { pay_notes: payNotes, closures };
}

/** One approval note's payment page. */
router.get('/note/:noteId', wrap(async (req, res) => {
  const note = await requirePaymentNote(req.params.noteId);
  const summary = await paymentSummary(note);
  const closureSteps = await many('SELECT * FROM closure_steps WHERE note_id = $1 ORDER BY step_order, id', [note.id]);
  const doc = { ...note, steps: closureSteps };
  res.json({
    note: {
      ...noteSummary(note),
      approved_at: note.approved_at,
      closed_at: note.closed_at,
      closure_reason: note.closure_reason,
      short_closed: note.short_closed,
      closure_requested_at: note.closure_requested_at,
      closed_by_name: note.closed_by_name,
      totals: note.totals,
      deductions: note.deductions,
      items: note.items,
      in_payment_phase: ['approved', 'pending_closure', 'closed'].includes(note.status),
    },
    summary,
    closure_steps: closureSteps,
    closure_my_turn: note.status === 'pending_closure' && userHasOpenWorkflowStep(doc, req.user),
    // Accounts makes the payments, so Accounts closes the note.
    can_close_role: isAccountsUser(req.user),
    can_raise: note.status === 'approved' && isPreparerOf(note, req.user),
  });
}));

// ---------------------------------------------------------------------------
// Create, read, change
// ---------------------------------------------------------------------------

router.post('/', wrap(async (req, res) => {
  const noteId = Number(req.body?.note_id);
  const note = await requirePaymentNote(noteId);
  if (note.status !== 'approved') {
    throw httpError(409, 'Pay Notes can be raised only on a fully approved note that is not yet closed.');
  }
  if (!isPreparerOf(note, req.user)) {
    throw httpError(403, 'Only the person who prepared the approval note can raise its Pay Notes.');
  }

  const kind = KINDS.includes(req.body?.kind) ? req.body.kind : 'milestone';
  const summary = await paymentSummary(note);
  let milestone = null;
  if (kind === 'milestone') {
    milestone = summary.milestones.find((m) => Number(m.id) === Number(req.body?.milestone_id));
    if (!milestone) throw httpError(400, 'Choose a milestone from the approved schedule.');
  }
  const unscheduledReason = text(req.body?.unscheduled_reason);
  if (kind === 'unscheduled' && !unscheduledReason) {
    throw httpError(400, 'Explain why this payment is not in the approved schedule.');
  }
  if (kind === 'gst_release' && summary.ledger.gst_hold_outstanding <= TOLERANCE) {
    throw httpError(409, 'No GST is on hold on this approval note.');
  }

  const isAdvance = kind === 'milestone'
    ? (req.body?.is_advance === undefined ? looksLikeAdvance(milestone) && !summary.pay_notes.some((p) => !p.is_advance && p.kind !== 'gst_release' && !['cancelled', 'rejected'].includes(p.status)) : Boolean(req.body.is_advance))
    : false;
  const lines = draftLines(note, { kind, milestone, isAdvance, ledger: summary.ledger });
  const isFinal = kind === 'milestone' && isLastMilestone(note, milestone);

  const id = await tx(async () => {
    const next = await one(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM pay_notes WHERE note_id = $1',
      [noteId],
    );
    const seq = Number(next.seq);
    const created = await one(
      `INSERT INTO pay_notes
         (note_id, seq, pay_note_no, kind, milestone_id, milestone_snapshot, unscheduled_reason, is_advance,
          is_final, prepared_by, prepared_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [noteId, seq, `${note.note_no || `AN-${note.id}`}/PN-${seq}`, kind, milestone?.id || null,
        milestone ? JSON.stringify(milestone) : null, unscheduledReason, isAdvance, isFinal,
        req.user.id, req.user.full_name],
    );
    await saveLines(created.id, lines);
    await repriceOpenSiblings(noteId, created.id);
    return created.id;
  });
  await refreshExcessFlag(noteId);

  await audit(req, { noteId, action: 'pay_note_created', entity: 'pay_note', entityId: id, detail: { kind, milestone: milestone?.milestone || null } });
  res.status(201).json({ pay_note: await loadPayNote(id) });
}));

router.get('/:id', wrap(async (req, res) => {
  res.json({ pay_note: await requirePayNote(req.params.id) });
}));

/** The header: date, reasons, explanations, the advance it adjusts. */
router.patch('/:id', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertPreparerCanEdit(payNote, req.user);
  const b = req.body || {};

  const fields = {
    pay_note_date: b.pay_note_date !== undefined ? dateOrNull(b.pay_note_date) || payNote.pay_note_date : payNote.pay_note_date,
    unscheduled_reason: b.unscheduled_reason !== undefined ? text(b.unscheduled_reason) : payNote.unscheduled_reason,
    variance_explanation: b.variance_explanation !== undefined ? text(b.variance_explanation) : payNote.variance_explanation,
    remarks: b.remarks !== undefined ? text(b.remarks) : payNote.remarks,
    is_advance: b.is_advance !== undefined && payNote.kind === 'milestone' ? Boolean(b.is_advance) : payNote.is_advance,
    is_final: b.is_final !== undefined && payNote.kind !== 'gst_release' ? Boolean(b.is_final) : payNote.is_final,
    advance_override: b.advance_override !== undefined ? overrideOf(b.advance_override) : payNote.advance_override,
    ld_due_date: b.ld_due_date !== undefined ? dateOrNull(b.ld_due_date) : payNote.ld_due_date,
    ld_delivery_date: b.ld_delivery_date !== undefined ? dateOrNull(b.ld_delivery_date) : payNote.ld_delivery_date,
    ld_base_override: b.ld_base_override !== undefined ? overrideOf(b.ld_base_override) : payNote.ld_base_override,
    ld_amount_override: b.ld_amount_override !== undefined ? overrideOf(b.ld_amount_override) : payNote.ld_amount_override,
    ld_remark: b.ld_remark !== undefined ? text(b.ld_remark) : payNote.ld_remark,
  };
  // Any change to what the LD rests on needs the preparer to apply it again.
  const ldInputs = ['is_final', 'ld_due_date', 'ld_delivery_date', 'ld_base_override', 'ld_amount_override'];
  const same = (a, c) => {
    if ((a ?? '') === '' || (c ?? '') === '') return (a ?? '') === (c ?? '');
    const x = Number(a); const y = Number(c);
    return typeof a !== 'boolean' && Number.isFinite(x) && Number.isFinite(y) ? x === y : String(a) === String(c);
  };
  const ldChanged = ldInputs.some((key) => !same(fields[key], payNote[key]));

  await tx(async () => {
    await query(
      `UPDATE pay_notes SET pay_note_date = $2, unscheduled_reason = $3, variance_explanation = $4,
              remarks = $5, is_advance = $6, is_final = $7, advance_override = $8, ld_due_date = $9,
              ld_delivery_date = $10, ld_base_override = $11, ld_amount_override = $12, ld_remark = $13,
              updated_at = now() WHERE id = $1`,
      [payNote.id, fields.pay_note_date, fields.unscheduled_reason, fields.variance_explanation, fields.remarks,
        fields.is_advance, fields.is_final, fields.is_advance ? null : fields.advance_override, fields.ld_due_date,
        fields.ld_delivery_date, fields.ld_base_override, fields.ld_amount_override, fields.ld_remark],
    );
    if (ldChanged) await setLdApplied(payNote.id, null);
    await saveLines(payNote.id, payNote.items);
    await clearAccountsVerification(payNote.id);
    await repriceOpenSiblings(payNote.note_id, payNote.id);
  });
  await refreshExcessFlag(payNote.note_id);

  const changes = Object.keys(fields).map((key) => auditChange(key, payNote[key], fields[key])).filter(Boolean);
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_updated', entity: 'pay_note', entityId: payNote.id, detail: { changes } });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

/** The preparer replaces the lines with the invoice as it actually is. */
router.put('/:id/items', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertPreparerCanEdit(payNote, req.user);
  const lines = (Array.isArray(req.body?.items) ? req.body.items : [])
    .map(LINE_FIELDS)
    .filter((line) => line.description);
  if (lines.length > 200) throw httpError(400, 'A Pay Note can have at most 200 lines.');

  await tx(async () => {
    await saveLines(payNote.id, lines);
    await clearAccountsVerification(payNote.id);
    await repriceOpenSiblings(payNote.note_id, payNote.id);
  });
  await refreshExcessFlag(payNote.note_id);
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_lines_updated', entity: 'pay_note', entityId: payNote.id, detail: { lines: lines.length } });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

/** Accounts sets TDS, GST on hold and its remarks while its step is open. */
router.put('/:id/accounts', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertAccountsCanEdit(payNote, req.user);

  const updates = new Map((Array.isArray(req.body?.items) ? req.body.items : []).map((item) => [Number(item.id), item]));
  const lines = payNote.items.map((line) => {
    const change = updates.get(Number(line.id));
    if (!change) return line;
    return {
      ...line,
      bill_override: change.bill_override !== undefined ? overrideOf(change.bill_override) : line.bill_override,
      gst_rate: change.gst_rate ?? line.gst_rate,
      tds_section: change.tds_section !== undefined ? text(change.tds_section, 40) : line.tds_section,
      tds_base_override: change.tds_base_override !== undefined ? overrideOf(change.tds_base_override) : line.tds_base_override,
      tds_rate: change.tds_rate ?? line.tds_rate,
      freight_gst_rate_override: change.freight_gst_rate_override !== undefined ? overrideOf(change.freight_gst_rate_override) : line.freight_gst_rate_override,
      freight_tds_rate_override: change.freight_tds_rate_override !== undefined ? overrideOf(change.freight_tds_rate_override) : line.freight_tds_rate_override,
      hold_gst: change.hold_gst !== undefined ? (change.hold_gst === true || change.hold_gst === 'true') : line.hold_gst,
      gst_on_hold_override: change.gst_on_hold_override !== undefined ? overrideOf(change.gst_on_hold_override) : line.gst_on_hold_override,
    };
  });

  await tx(async () => {
    if (req.body?.advance_override !== undefined && !payNote.is_advance && payNote.kind !== 'gst_release') {
      await query('UPDATE pay_notes SET advance_override = $2 WHERE id = $1', [payNote.id, overrideOf(req.body.advance_override)]);
    }
    await saveLines(payNote.id, lines);
    await query(
      `UPDATE pay_notes SET accounts_remark = $2, excess_ack_remark = $3, updated_at = now() WHERE id = $1`,
      [payNote.id,
        req.body?.accounts_remark !== undefined ? text(req.body.accounts_remark) : payNote.accounts_remark,
        req.body?.excess_ack_remark !== undefined ? text(req.body.excess_ack_remark) : payNote.excess_ack_remark],
    );
    await clearAccountsVerification(payNote.id);
  });
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_accounts_updated', entity: 'pay_note', entityId: payNote.id });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

/** Accounts confirms the tax and amounts; the Head of Accounts signs as self. */
router.post('/:id/accounts/confirm', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertAccountsCanEdit(payNote, req.user);
  const signer = signsAsSelf(req.user) ? req.user.full_name : text(req.body?.reviewer_name, 120);
  if (!signer) throw httpError(400, 'Enter the name of the person who completed the Accounts check.');
  if (payNote.exceeds_approved && !String(payNote.excess_ack_remark || '').trim()) {
    throw httpError(422, 'Purchases exceed the approved value. Save an acknowledgement remark first.');
  }

  await query(
    `UPDATE pay_notes SET accounts_verified_at = now(), accounts_verified_by = $2, accounts_signer_name = $3, updated_at = now()
      WHERE id = $1`,
    [payNote.id, req.user.id, signer],
  );
  await audit(req, {
    noteId: payNote.note_id, action: 'pay_note_accounts_verified', entity: 'pay_note', entityId: payNote.id,
    detail: { changes: [auditChange('Accounts signer', payNote.accounts_signer_name || null, signer)].filter(Boolean) },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

/** A draft never submitted is deleted; anything later is cancelled instead. */
router.delete('/:id', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertPreparerCanEdit(payNote, req.user);
  if (payNote.status !== 'draft' || payNote.steps.length) {
    throw httpError(409, 'This Pay Note has been through approval. Cancel it instead, with a reason.');
  }
  const stored = payNote.files.map((file) => file.stored_name);
  await query('DELETE FROM pay_notes WHERE id = $1', [payNote.id]);
  for (const name of stored) {
    try { await fs.unlink(storedPath(name)); } catch { /* already gone */ }
  }
  await repriceOpenSiblings(payNote.note_id);
  await refreshExcessFlag(payNote.note_id);
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_deleted', entity: 'pay_note', entityId: payNote.id, detail: { pay_note_no: payNote.pay_note_no } });
  res.json({ ok: true });
}));

router.post('/:id/cancel', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  if (['paid', 'cancelled'].includes(payNote.status)) throw httpError(409, 'A paid or cancelled Pay Note cannot be cancelled.');
  if (payNote.payments.length) throw httpError(409, 'Payments are already recorded on this Pay Note. Remove them before cancelling.');
  if (req.user.role !== 'admin' && Number(payNote.prepared_by) !== Number(req.user.id)) {
    throw httpError(403, 'Only the preparer or an administrator can cancel a Pay Note.');
  }
  const reason = text(req.body?.reason);
  if (!reason) throw httpError(400, 'Give a reason for cancelling.');

  await query(
    `UPDATE pay_notes SET status = 'cancelled', current_stage = NULL, cancelled_at = now(), cancel_reason = $2, updated_at = now()
      WHERE id = $1`,
    [payNote.id, reason],
  );
  await repriceOpenSiblings(payNote.note_id);
  await refreshExcessFlag(payNote.note_id);
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_cancelled', entity: 'pay_note', entityId: payNote.id, detail: { reason } });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

async function setLdApplied(payNoteId, user) {
  await query(
    `UPDATE pay_notes SET ld_confirmed_at = $2, ld_confirmed_by = $3, ld_confirmed_name = $4 WHERE id = $1`,
    [payNoteId, user ? new Date() : null, user?.id ?? null, user?.full_name ?? null],
  );
}

/** The preparer applies the LD (deducting it from this payment), or withdraws it. */
router.post('/:id/ld', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  assertPreparerCanEdit(payNote, req.user);
  if (!payNote.ld_required) throw httpError(409, 'LD is worked out only on the final payment of a note whose LD applies.');
  const apply = req.body?.apply !== false;
  if (apply && (!payNote.ld_due_date || !payNote.ld_delivery_date)) {
    throw httpError(422, 'Enter the agreed due date and the actual delivery date first.');
  }
  await tx(async () => {
    await setLdApplied(payNote.id, apply ? req.user : null);
    await saveLines(payNote.id, payNote.items);
    await clearAccountsVerification(payNote.id);
  });
  const ld = payNote.pricing.totals.ld;
  await audit(req, {
    noteId: payNote.note_id, action: apply ? 'pay_note_ld_applied' : 'pay_note_ld_withdrawn', entity: 'pay_note', entityId: payNote.id,
    detail: { amount: ld?.amount ?? 0, days_late: ld?.days_late ?? null, rate: ld?.rate ?? null, base: ld?.base ?? null },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

router.post('/:id/files', upload.array('files', 12), wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  const canUpload = (EDITABLE.includes(payNote.status) && (req.user.role === 'admin' || Number(payNote.prepared_by) === Number(req.user.id)))
    || (['accounts', 'admin'].includes(req.user.role) && !['paid', 'cancelled'].includes(payNote.status));
  if (!canUpload) {
    for (const file of req.files || []) await fs.unlink(file.path).catch(() => {});
    throw httpError(403, 'Files can be added by the preparer while the Pay Note is editable, or by Accounts.');
  }
  const kind = ['invoice', 'supporting'].includes(req.body?.kind) ? req.body.kind : 'supporting';
  for (const file of req.files || []) {
    await query(
      `INSERT INTO quotation_files (pay_note_id, kind, original_name, stored_name, mime_type, size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [payNote.id, kind, file.originalname, path.basename(file.path), file.mimetype, file.size, req.user.id],
    );
  }
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_files_uploaded', entity: 'pay_note', entityId: payNote.id, detail: { kind, count: (req.files || []).length } });
  res.status(201).json({ pay_note: await loadPayNote(payNote.id) });
}));

router.delete('/:id/files/:fileId', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  const file = payNote.files.find((f) => Number(f.id) === Number(req.params.fileId));
  if (!file) throw httpError(404, 'That file is not on this Pay Note.');
  const mine = Number(file.uploaded_by) === Number(req.user.id) || req.user.role === 'admin';
  if (!mine || !(EDITABLE.includes(payNote.status) || req.user.role !== 'preparer')) {
    throw httpError(403, 'Only the person who uploaded a file can remove it while the Pay Note is editable.');
  }
  await query('DELETE FROM quotation_files WHERE id = $1', [file.id]);
  try { await fs.unlink(storedPath(file.stored_name)); } catch { /* already gone */ }
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_file_removed', entity: 'pay_note', entityId: payNote.id, detail: { file: file.original_name } });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

/**
 * Accounts records the original (hard copy) of the invoice, or takes the
 * record back. Payment runs on the soft copy; the note closes only once
 * every original is in.
 */
router.post('/:id/original-invoice', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  if (!isAccountsUser(req.user)) throw httpError(403, 'Accounts records the original invoice.');
  if (payNote.is_advance || payNote.kind === 'gst_release') throw httpError(400, 'This Pay Note has no invoice of its own.');
  if (['cancelled', 'rejected'].includes(payNote.status)) throw httpError(409, 'This Pay Note no longer counts.');
  if (payNote.note.status === 'closed') throw httpError(409, 'The approval note is closed.');
  const received = req.body?.received !== false;
  const on = received ? dateOrNull(req.body?.received_on) || new Date().toISOString().slice(0, 10) : null;
  await query(
    `UPDATE pay_notes
        SET hard_copy_received_on = $2, hard_copy_received_by = $3, hard_copy_received_name = $4,
            hard_copy_remark = $5, updated_at = now()
      WHERE id = $1`,
    [payNote.id, on, received ? req.user.id : null, received ? req.user.full_name : null, received ? text(req.body?.remark, 1000) : null],
  );
  await audit(req, {
    noteId: payNote.note_id, action: received ? 'original_invoice_received' : 'original_invoice_unmarked',
    entity: 'pay_note', entityId: payNote.id, detail: { received_on: on, remark: req.body?.remark || null },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

router.post('/:id/submit', wrap(async (req, res) => {
  let payNote = await requirePayNote(req.params.id);
  if (!EDITABLE.includes(payNote.status)) throw httpError(409, 'This Pay Note has already been submitted.');
  if (req.user.role !== 'admin' && Number(payNote.prepared_by) !== Number(req.user.id)) {
    throw httpError(403, 'Only the person who prepared this Pay Note can submit it.');
  }
  if (!['approved'].includes(payNote.note.status)) {
    throw httpError(409, 'The approval note is no longer open for payment.');
  }
  // Reprice with the latest figures from the other Pay Notes before checking.
  await tx(() => saveLines(payNote.id, payNote.items));
  await refreshExcessFlag(payNote.note_id);
  payNote = await requirePayNote(payNote.id);
  if (!payNote.readiness.canSubmit) {
    throw httpError(422, 'This Pay Note is not ready to submit.', { blocking: payNote.readiness.blocking });
  }

  if (payNote.edit_request_pending) {
    if (!payNote.steps.length) throw httpError(409, 'The approval assignments are missing. Ask an administrator to restore them.');
    await clearAccountsVerification(payNote.id);
    await payNoteFlow.restart(payNote.id, req.user);
    await audit(req, { noteId: payNote.note_id, action: 'pay_note_resubmitted', entity: 'pay_note', entityId: payNote.id });
  } else {
    const assigned = await resolveAssignments(req.body?.assignments ?? payNote.suggested_assignments);
    await payNoteFlow.start(payNote.id, assigned);
    await audit(req, { noteId: payNote.note_id, action: 'pay_note_submitted', entity: 'pay_note', entityId: payNote.id });
  }
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

router.post('/:id/decision', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  const decision = String(req.body?.decision || '').toLowerCase();
  const comments = req.body?.comments ? String(req.body.comments).trim() : null;

  const { stage, step } = await payNoteFlow.decide(payNote, req.user, {
    decision,
    comments,
    gate: async (current) => {
      if (current.type !== 'accounts') return;
      if (!payNote.accounts_readiness.canApprove) {
        throw httpError(422, 'The Accounts checks on this Pay Note are not complete.', { blocking: payNote.accounts_readiness.blocking });
      }
    },
    onComplete: async () => {
      await query(
        `UPDATE pay_notes SET status = 'pending_payment', current_stage = NULL, approved_at = now(), updated_at = now()
          WHERE id = $1`,
        [payNote.id],
      );
    },
  });

  await audit(req, {
    noteId: payNote.note_id, action: `pay_note_decision_${decision}`, entity: 'pay_note', entityId: payNote.id,
    detail: { stage: stage.type, step: step.id, comments },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

router.post('/:id/request-edits', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  const { stage, text: requestText } = await payNoteFlow.requestEdits(payNote, req.user, {
    text: req.body?.request_text,
    stageType: req.body?.stage_type || null,
    onRequest: () => clearAccountsVerification(payNote.id),
  });
  await audit(req, {
    noteId: payNote.note_id, action: 'pay_note_edits_requested', entity: 'pay_note', entityId: payNote.id,
    detail: { stage: stage.type, request_text: requestText },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

router.post('/:id/resume', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  if (payNote.edit_request_pending) throw httpError(409, 'Edits were requested. Make them and resubmit for all approvals.');
  if (req.user.role !== 'admin' && Number(payNote.prepared_by) !== Number(req.user.id)) {
    throw httpError(403, 'Only the person who prepared this Pay Note can resume it.');
  }
  if (!payNote.readiness.canSubmit) {
    throw httpError(422, 'This Pay Note is still not ready.', { blocking: payNote.readiness.blocking });
  }
  const stage = await payNoteFlow.resume(payNote);
  await audit(req, { noteId: payNote.note_id, action: 'pay_note_resumed', entity: 'pay_note', entityId: payNote.id, detail: { stage: stage.type } });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------

router.post('/:id/payments', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  if (!['accounts', 'admin'].includes(req.user.role)) throw httpError(403, 'Only Accounts can record a payment.');
  if (payNote.status !== 'pending_payment') throw httpError(409, 'Payments can be recorded only on an approved Pay Note awaiting payment.');

  const b = req.body || {};
  const company = text(b.paid_from_company, 200);
  const account = text(b.paid_from_account, 200);
  const paidOn = dateOrNull(b.paid_on);
  const amount = round2(num(b.amount));
  if (!company) throw httpError(400, 'Enter the company the payment was made from.');
  if (!account) throw httpError(400, 'Enter the bank account the payment was made from.');
  if (!paidOn) throw httpError(400, 'Enter the date of payment.');
  if (amount <= 0) throw httpError(400, 'Enter the amount paid.');
  const remaining = round2(num(payNote.amount_payable) - num(payNote.paid_amount));
  if (amount > remaining + TOLERANCE) {
    throw httpError(422, `Only ₹${remaining.toFixed(2)} remains to be paid on this Pay Note.`);
  }

  let fullyPaid = false;
  await tx(async () => {
    await query(
      `INSERT INTO pay_note_payments
         (pay_note_id, paid_from_company, paid_from_account, payment_mode, utr_reference, paid_on, amount, remarks,
          recorded_by, recorded_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [payNote.id, company, account, text(b.payment_mode, 60) || 'NEFT/RTGS', text(b.utr_reference, 120),
        paidOn, amount, text(b.remarks, 1000), req.user.id, req.user.full_name],
    );
    const total = await one('SELECT COALESCE(SUM(amount), 0) AS paid FROM pay_note_payments WHERE pay_note_id = $1', [payNote.id]);
    if (num(total.paid) >= num(payNote.amount_payable) - TOLERANCE) {
      fullyPaid = true;
      await query(`UPDATE pay_notes SET status = 'paid', paid_at = now(), updated_at = now() WHERE id = $1`, [payNote.id]);
    }
  });

  await audit(req, {
    noteId: payNote.note_id, action: 'pay_note_payment_recorded', entity: 'pay_note', entityId: payNote.id,
    detail: { amount, paid_on: paidOn, company, account, utr: b.utr_reference || null, fully_paid: fullyPaid },
  });
  res.status(201).json({ pay_note: await loadPayNote(payNote.id) });
}));

router.delete('/:id/payments/:paymentId', wrap(async (req, res) => {
  const payNote = await requirePayNote(req.params.id);
  if (!['accounts', 'admin'].includes(req.user.role)) throw httpError(403, 'Only Accounts can remove a payment entry.');
  if (payNote.note.status !== 'approved') {
    throw httpError(409, 'The approval note is being closed; payments can no longer be changed.');
  }
  const payment = payNote.payments.find((p) => Number(p.id) === Number(req.params.paymentId));
  if (!payment) throw httpError(404, 'That payment is not on this Pay Note.');

  await tx(async () => {
    await query('DELETE FROM pay_note_payments WHERE id = $1', [payment.id]);
    if (payNote.status === 'paid') {
      await query(`UPDATE pay_notes SET status = 'pending_payment', paid_at = NULL, updated_at = now() WHERE id = $1`, [payNote.id]);
    }
  });
  await audit(req, {
    noteId: payNote.note_id, action: 'pay_note_payment_removed', entity: 'pay_note', entityId: payNote.id,
    detail: { amount: num(payment.amount), paid_on: payment.paid_on, utr: payment.utr_reference },
  });
  res.json({ pay_note: await loadPayNote(payNote.id) });
}));

router.get('/:id/audit', wrap(async (req, res) => {
  const rows = await many(
    `SELECT * FROM audit_log WHERE entity = 'pay_note' AND entity_id = $1 ORDER BY created_at DESC LIMIT 200`,
    [Number(req.params.id)],
  );
  res.json({ entries: rows });
}));

// ---------------------------------------------------------------------------
// Closing the approval note
// ---------------------------------------------------------------------------

/**
 * Accounts closes the approval note once every Pay Note is finished and the
 * original of every invoice has been received. Closing with money still owed
 * is a short-close and needs the reason.
 */
router.post('/note/:noteId/close', wrap(async (req, res) => {
  const note = await requirePaymentNote(req.params.noteId);
  if (!isAccountsUser(req.user)) throw httpError(403, 'Accounts closes the approval note.');
  if (!['approved', 'pending_closure'].includes(note.status)) throw httpError(409, 'This note is not open for payment, so it cannot be closed.');

  const summary = await paymentSummary(note);
  if (summary.open_pay_notes) {
    throw httpError(409, 'Some Pay Notes are still open. Finish, cancel or delete them first.');
  }
  if (summary.originals_awaited.length) {
    throw httpError(409, `The original invoice is not yet received for ${summary.originals_awaited.map((p) => p.pay_note_no.split('/').pop()).join(', ')}. Mark it received on the Pay Note first.`);
  }
  const owed = summary.ledger.balance > TOLERANCE || summary.ledger.gst_hold_outstanding > TOLERANCE;
  const reason = text(req.body?.reason);
  if (owed && !reason) {
    throw httpError(422, 'A balance is still unpaid. Give the reason for closing the note short.', {
      balance: summary.ledger.balance, gst_hold_outstanding: summary.ledger.gst_hold_outstanding,
    });
  }
  await query(
    `UPDATE approval_notes
        SET status = 'closed', current_stage = NULL, closed_at = now(), closed_by = $2, closed_by_name = $3,
            closure_reason = $4, short_closed = $5, updated_at = now()
      WHERE id = $1`,
    [note.id, req.user.id, req.user.full_name, reason, owed],
  );
  await audit(req, {
    noteId: note.id, action: 'note_closed', entity: 'note', entityId: note.id,
    detail: { short_closed: owed, reason, balance: summary.ledger.balance },
  });
  res.json({ ok: true });
}));

router.post('/note/:noteId/closure-decision', wrap(async (req, res) => {
  const note = await requirePaymentNote(req.params.noteId);
  if (note.status !== 'pending_closure') throw httpError(409, 'This note is not waiting for closure sign-off.');
  const steps = await many('SELECT * FROM closure_steps WHERE note_id = $1 ORDER BY step_order, id', [note.id]);
  const decision = String(req.body?.decision || '').toLowerCase();
  if (!['approved', 'rejected'].includes(decision)) throw httpError(400, 'Approve the closure, or send it back with a comment.');
  const comments = req.body?.comments ? String(req.body.comments).trim() : null;

  const { stage } = await closureFlow.decide({ ...note, steps }, req.user, {
    decision,
    comments,
    // Sent back: the note returns to payment and the sign-off starts afresh.
    onSendBack: async () => {
      await query('DELETE FROM closure_steps WHERE note_id = $1', [note.id]);
      await query(
        `UPDATE approval_notes SET status = 'approved', current_stage = NULL, closure_requested_at = NULL,
                short_closed = FALSE, updated_at = now() WHERE id = $1`,
        [note.id],
      );
    },
    onComplete: async () => {
      await query(
        `UPDATE approval_notes SET status = 'closed', current_stage = NULL, closed_at = now(), updated_at = now()
          WHERE id = $1`,
        [note.id],
      );
    },
  });
  await audit(req, {
    noteId: note.id, action: `closure_${decision}`, entity: 'note', entityId: note.id,
    detail: { stage: stage.type, comments },
  });
  res.json({ ok: true });
}));

export { CLOSURE_STAGES, STAGE_ORDER, activeWorkflowStages, OPEN_PAY_NOTE };
export default router;

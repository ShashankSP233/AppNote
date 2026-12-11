// Reading Pay Notes, and deciding whether one is ready to move on.

import { one, many } from './db.js';
import { loadNote, effectiveGstRate, lineAmount } from './notes-repo.js';
import { num, round2, panFromGstin } from './domain.js';
import {
  computePayNote, paymentLedger, paymentStatus, varianceReasons, ldTermsText, is194Q, TOLERANCE, originalsAwaited,
} from './paynote-calc.js';
import { suggestedAssignments } from './workflow-engine.js';

export const PAYMENT_PHASE = ['approved', 'pending_closure', 'closed'];
export const OPEN_PAY_NOTE = ['draft', 'pending_check', 'pending_verify', 'pending_approval', 'on_hold', 'pending_payment'];

const PAID_SQL = `(SELECT COALESCE(SUM(amount), 0) FROM pay_note_payments pp WHERE pp.pay_note_id = p.id)`;

/** Every Pay Note on an approval note, with what has been paid on each. */
export async function payNotesForNote(noteId) {
  return many(
    `SELECT p.*, ${PAID_SQL}::numeric AS paid_amount,
            (SELECT MAX(paid_on) FROM pay_note_payments pp WHERE pp.pay_note_id = p.id)::text AS last_paid_on
       FROM pay_notes p WHERE p.note_id = $1 ORDER BY p.seq`,
    [noteId],
  ).then((rows) => rows.map((row) => ({ ...row, paid_amount: num(row.paid_amount) })));
}

/** The approved figures a ledger is measured against. */
export function approvedFigures(note) {
  return {
    approvedGross: num(note.totals?.grandTotal),
    approvedNet: num(note.deductions?.netPayable ?? note.totals?.grandTotal),
  };
}

/** Payment position of one approval note: ledger, status, milestones. */
export async function paymentSummary(note, payNotes = null) {
  const list = payNotes || await payNotesForNote(note.id);
  const ledger = paymentLedger(list, approvedFigures(note));
  const status = paymentStatus(note, list, ledger);

  const milestones = (note.schedule?.rows || []).map((row, index) => {
    const milestoneId = row.id ?? note.milestones?.[index]?.id ?? null;
    const against = list.filter((p) => milestoneId && Number(p.milestone_id) === Number(milestoneId)
      && !['cancelled', 'rejected'].includes(p.status));
    return {
      ...row,
      id: milestoneId,
      pay_notes: against.map((p) => ({ id: p.id, pay_note_no: p.pay_note_no, status: p.status, amount_payable: num(p.amount_payable), paid_amount: p.paid_amount })),
      paid: round2(against.reduce((total, p) => total + p.paid_amount, 0)),
    };
  });

  const openPayNotes = list.filter((p) => OPEN_PAY_NOTE.includes(p.status));
  const awaited = originalsAwaited(list).map((p) => ({ id: p.id, pay_note_no: p.pay_note_no }));
  return {
    ledger,
    status,
    milestones,
    pay_notes: list,
    open_pay_notes: openPayNotes.length,
    // Accounts closes the note once nothing is open and every original invoice is in.
    originals_awaited: awaited,
    can_close: ['approved', 'pending_closure'].includes(note.status) && !openPayNotes.length && !awaited.length,
  };
}

/** Approval notes in their payment phase, with their payment totals. */
export async function listPaymentNotes({ search = null, status = null } = {}) {
  const values = [];
  const where = ['n.status = ANY($1::text[])'];
  values.push(status && PAYMENT_PHASE.includes(status) ? [status] : PAYMENT_PHASE);
  if (search) {
    values.push(`%${String(search).trim()}%`);
    where.push(`(n.subject ILIKE $${values.length} OR n.note_no ILIKE $${values.length} OR sel.vendor_name ILIKE $${values.length})`);
  }
  const rows = await many(
    `SELECT n.id, n.note_no, n.note_date, n.subject, n.status, n.short_closed, n.approved_at, n.closed_at,
            n.prepared_by, u.full_name AS preparer_name, sel.vendor_name AS selected_vendor,
            COALESCE(n.source_requisition_snapshot->>'project_name', pr.name) AS project_name,
            COALESCE(ar.net_payable, ar.grand_total) AS approved_net,
            COALESCE(ar.grand_total, 0) AS approved_gross,
            (SELECT COUNT(*) FROM pay_notes p WHERE p.note_id = n.id AND p.status NOT IN ('cancelled','rejected'))::int AS pay_note_count,
            (SELECT COUNT(*) FROM pay_notes p WHERE p.note_id = n.id AND p.status NOT IN ('cancelled','rejected')
                AND p.kind <> 'gst_release' AND NOT p.is_advance AND p.hard_copy_received_on IS NULL)::int AS originals_awaited,
            (SELECT COALESCE(SUM(pp.amount), 0) FROM pay_note_payments pp JOIN pay_notes p ON p.id = pp.pay_note_id
              WHERE p.note_id = n.id AND p.status NOT IN ('cancelled','rejected')) AS paid,
            (SELECT COALESCE(SUM(p.ld_amount), 0) FROM pay_notes p
              WHERE p.note_id = n.id AND p.status NOT IN ('cancelled','rejected')) AS ld_deducted,
            (SELECT COALESCE(SUM(p.amount_payable), 0) FROM pay_notes p
              WHERE p.note_id = n.id AND p.status IN ('draft','pending_check','pending_verify','pending_approval','on_hold','pending_payment')) AS in_flight
       FROM approval_notes n
       LEFT JOIN users u ON u.id = n.prepared_by
       LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
       LEFT JOIN projects pr ON pr.id = n.project_id
       LEFT JOIN accounts_review ar ON ar.note_id = n.id
      WHERE ${where.join(' AND ')}
      ORDER BY CASE n.status WHEN 'approved' THEN 0 WHEN 'pending_closure' THEN 1 ELSE 2 END,
               COALESCE(n.approved_at, n.updated_at) DESC
      LIMIT 300`,
    values,
  );
  return rows.map((row) => {
    const approvedNet = num(row.approved_net);
    const paid = num(row.paid);
    const balance = round2(approvedNet - paid - num(row.ld_deducted));
    let status;
    if (row.status === 'closed') status = { key: 'closed', label: row.short_closed ? 'Short-closed' : 'Closed' };
    else if (row.status === 'pending_closure') status = { key: 'pending_closure', label: 'Closure sign-off' };
    else if (!row.pay_note_count) status = { key: 'not_started', label: 'Not started' };
    else if (balance <= TOLERANCE && num(row.in_flight) <= TOLERANCE) {
      status = row.originals_awaited
        ? { key: 'fully_paid', label: 'Fully paid — original invoice awaited', ready: false }
        : { key: 'fully_paid', label: 'Fully paid — ready to close', ready: true };
    }
    else status = { key: 'in_progress', label: 'In progress' };
    return {
      ...row,
      approved_net: approvedNet,
      paid,
      ld_deducted: num(row.ld_deducted),
      in_flight: num(row.in_flight),
      balance: Math.abs(balance) <= TOLERANCE ? 0 : balance,
      payment_status: status,
    };
  });
}

/** One Pay Note with everything its screens and document need. */
export async function loadPayNote(id) {
  const payNote = await one(
    `SELECT p.*, u.full_name AS preparer_name, u.designation AS preparer_designation
       FROM pay_notes p LEFT JOIN users u ON u.id = p.prepared_by WHERE p.id = $1`,
    [id],
  );
  if (!payNote) return null;

  const [items, payments, steps, comments, editRequests, files, note, siblings] = await Promise.all([
    many('SELECT * FROM pay_note_items WHERE pay_note_id = $1 ORDER BY line_no, id', [id]),
    many('SELECT pp.*, pp.paid_on::text AS paid_on_text FROM pay_note_payments pp WHERE pp.pay_note_id = $1 ORDER BY pp.paid_on, pp.id', [id])
      .then((rows) => rows.map(({ paid_on_text: paidOn, ...row }) => ({ ...row, paid_on: paidOn }))),
    many('SELECT * FROM pay_note_steps WHERE pay_note_id = $1 ORDER BY step_order, id', [id]),
    many('SELECT * FROM pay_note_comment_history WHERE pay_note_id = $1 ORDER BY created_at, id', [id]),
    many('SELECT * FROM pay_note_edit_requests WHERE pay_note_id = $1 ORDER BY requested_at, id', [id]),
    many('SELECT * FROM quotation_files WHERE pay_note_id = $1 ORDER BY uploaded_at', [id]),
    loadNote(payNote.note_id, { includeFiles: false }),
    payNotesForNote(payNote.note_id),
  ]);

  const lines = items.map((item) => ({ ...item, invoice_date: item.invoice_date ? toIsoDate(item.invoice_date) : null }));
  const paidAmount = round2(payments.reduce((total, p) => total + num(p.amount), 0));
  const self = { ...payNote, paid_amount: paidAmount };
  const summary = await paymentSummary(note, siblings.map((s) => (s.id === self.id ? { ...s, ...self } : s)));
  const others = siblings.filter((s) => s.id !== self.id);
  const othersLedger = paymentLedger(others, approvedFigures(note));

  const assembled = {
    ...self,
    pay_note_date: toIsoDate(self.pay_note_date),
    items: lines,
    payments,
    steps,
    workflow_comments: comments,
    edit_requests: editRequests,
    edit_request: editRequests.find((r) => r.status === 'pending') || null,
    edit_request_pending: editRequests.some((r) => r.status === 'pending'),
    files,
    note: noteSummary(note),
    approved_items: note.items,
    approved_totals: note.totals,
    approved_deductions: note.deductions,
    summary,
    others_ledger: othersLedger,
    suggested_assignments: suggestedAssignments(note.steps),
  };
  assembled.ld_due_date = isoDate(assembled.ld_due_date);
  assembled.ld_delivery_date = isoDate(assembled.ld_delivery_date);
  assembled.ld_required = ldApplies(assembled, note);
  const context = await pricingContext(assembled, note, siblings, lines);
  assembled.pricing = { context, totals: priceLines(lines, context).totals };
  assembled.variance_reasons = varianceReasons(assembled, lines, {
    approvedItems: note.items,
    exceedsApproved: summary.ledger.exceeds_approved && assembled.kind !== 'gst_release' && !assembled.is_advance,
  });
  assembled.readiness = assessPayNoteReadiness(assembled);
  assembled.accounts_readiness = assessPayNoteAccountsReadiness(assembled);
  return assembled;
}

function toIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

/** The parts of the approval note a Pay Note shows. */
export function noteSummary(note) {
  return {
    id: note.id,
    note_no: note.note_no,
    note_date: note.note_date,
    subject: note.subject,
    item_description: note.item_description,
    status: note.status,
    prepared_by: note.prepared_by,
    preparer_name: note.preparer_name,
    project_name: note.project_name,
    vendor_name: note.selected_quotation?.vendor_name || null,
    vendor_gstin: note.selected_quotation?.vendor_gstin || null,
    payment_terms: note.payment_terms,
    mode_of_payment: note.mode_of_payment,
    tds: note.deductions?.tds || null,
    tcs: note.deductions?.tcs || null,
    delivery_terms: note.delivery_terms,
    gst_hold: Boolean(note.accounts?.gst_hold),
    gst_hold_remark: note.accounts?.gst_hold_remark || null,
    ld_applicable: Boolean(note.ld_applicable),
    ld_percentage: note.ld_percentage,
    ld_basis: note.ld_basis || 'per_week',
    ld_max_percentage: note.ld_max_percentage,
    ld_days_after_activation: note.ld_days_after_activation,
    ld_terms: ldTermsText(note),
  };
}

/** What stops a Pay Note being submitted, and what is merely worth a look. */
export function assessPayNoteReadiness(payNote) {
  const blocking = [];
  const advisory = [];
  const lines = payNote.items || [];
  const isInvoice = payNote.kind !== 'gst_release' && !payNote.is_advance;

  if (!lines.length) blocking.push('Add at least one line.');
  lines.forEach((line, index) => {
    const label = `Line ${index + 1}`;
    if (!String(line.description || '').trim()) blocking.push(`${label} has no description.`);
    if (num(line.bill_amount) <= 0) blocking.push(`${label} has no bill amount.`);
    if (isInvoice && (!String(line.invoice_no || '').trim() || !line.invoice_date)) {
      blocking.push(`${label} needs the invoice number and date.`);
    }
  });
  if (isInvoice && !(payNote.files || []).some((file) => file.kind === 'invoice')) {
    blocking.push('Upload the vendor invoice.');
  }
  if (payNote.kind === 'unscheduled' && !String(payNote.unscheduled_reason || '').trim()) {
    blocking.push('Explain why this payment is not in the approved schedule.');
  }
  if ((payNote.variance_reasons || []).length && !String(payNote.variance_explanation || '').trim()) {
    blocking.push('The actual purchase differs from the approval. Write the variance explanation.');
  }
  if (num(payNote.amount_payable) <= 0) blocking.push('The amount to be paid with this note must be more than zero.');

  if (payNote.ld_required) {
    const ld = payNote.pricing?.totals?.ld;
    if (!payNote.ld_due_date || !payNote.ld_delivery_date) {
      blocking.push('LD applies to this final payment. Enter the agreed due date and the actual delivery date.');
    } else if (ld && (ld.amount > 0 || ld.overridden) && !payNote.ld_confirmed_at) {
      blocking.push(`Review the LD of ₹${ld.amount.toFixed(2)} and apply it.`);
    }
    if (ld?.overridden && !String(payNote.ld_remark || '').trim()) {
      blocking.push(`The LD differs from the calculated ₹${ld.auto.toFixed(2)}. Explain why.`);
    }
  }

  const others = payNote.others_ledger;
  if (others) {
    if (payNote.kind === 'gst_release' && num(payNote.amount_payable) > others.gst_hold_outstanding + TOLERANCE) {
      blocking.push(`Only ₹${others.gst_hold_outstanding.toFixed(2)} of GST is on hold to release.`);
    }
    if (num(payNote.advance_adjusted) > others.advances_unadjusted + TOLERANCE) {
      blocking.push(`Only ₹${others.advances_unadjusted.toFixed(2)} of earlier advances is left to adjust.`);
    }
    if (isInvoice && others.advances_unadjusted > TOLERANCE && num(payNote.advance_adjusted) < TOLERANCE) {
      advisory.push(`₹${others.advances_unadjusted.toFixed(2)} paid as advance has not been adjusted against an invoice yet.`);
    }
  }

  const summary = payNote.summary;
  if (summary && payNote.milestone_id) {
    const duplicates = summary.pay_notes.filter((p) => p.id !== payNote.id
      && Number(p.milestone_id) === Number(payNote.milestone_id)
      && !['cancelled', 'rejected'].includes(p.status));
    if (duplicates.length) advisory.push(`Another Pay Note (${duplicates.map((p) => p.pay_note_no).join(', ')}) is already raised against this milestone.`);
  }
  if (summary?.ledger.exceeds_approved && payNote.kind !== 'gst_release') {
    advisory.push(`Purchases now exceed the approved value by ₹${summary.ledger.excess_amount.toFixed(2)}. Accounts must acknowledge this.`);
  }

  return { canSubmit: blocking.length === 0, blocking, advisory };
}

/** What Accounts must have done before approving its stage. */
export function assessPayNoteAccountsReadiness(payNote) {
  const blocking = [];
  if (!payNote.accounts_verified_at || !String(payNote.accounts_signer_name || '').trim()) {
    blocking.push('Accounts has not verified the tax and amounts on this Pay Note.');
  }
  if (payNote.exceeds_approved && !String(payNote.excess_ack_remark || '').trim()) {
    blocking.push('Purchases exceed the approved value. Accounts must record an acknowledgement.');
  }
  return { canApprove: blocking.length === 0, blocking };
}

/**
 * Lines for a new Pay Note, worked out from the approval note.
 *   milestone   an advance line, or the approved lines for an invoice
 *   unscheduled the approved lines, to be edited to the invoice
 *   gst_release one line for the GST still on hold
 */
export function draftLines(note, { kind, milestone = null, isAdvance = false, ledger = null }) {
  const tdsRate = note.deductions?.tds?.applicable ? num(note.deductions.tds.rate) : 0;

  if (kind === 'gst_release') {
    const amount = ledger?.gst_hold_outstanding || 0;
    return [{ description: 'Release of GST held on earlier Pay Notes', quantity: 1, unit: 'Lot', rate: amount }];
  }

  if (isAdvance && milestone) {
    const gross = num(milestone.grossAmount ?? milestone.amount);
    const tds = num(milestone.tdsAmount);
    const section = note.deductions?.tds?.applicable ? note.deductions.tds.section : null;
    const label = `${milestone.milestone}${milestone.percent ? ` (${num(milestone.percent)}%)` : ''} as per approval`;
    // TDS for sections other than 194Q follows the approved schedule to the
    // paisa; 194Q follows the seller's ₹50 lakh threshold instead.
    const tdsFields = (bill, billTotal) => {
      if (is194Q(section)) return { tds_section: section, tds_rate: tdsRate };
      if (!(tds > 0)) return { tds_section: null, tds_rate: 0 };
      return {
        tds_section: section,
        tds_rate: tdsRate,
        tds_base_override: tdsRate > 0 ? round2((tds * 100) / tdsRate * (billTotal > 0 ? bill / billTotal : 1)) : null,
      };
    };

    // A milestone on the gross value carries its share of the basic and of the
    // GST: show them apart, one line per GST rate, so GST, any GST hold and a
    // TDS on the value before GST all come out right.
    const grand = num(note.totals?.grandTotal);
    const groups = new Map();
    for (const item of note.items || []) {
      const rate = effectiveGstRate(item);
      groups.set(rate, round2((groups.get(rate) || 0) + lineAmount(item) - num(item.discount_amount)));
    }
    const basic = [...groups.values()].reduce((total, value) => total + value, 0);
    const fixed = milestone.fixed_amount !== null && milestone.fixed_amount !== undefined && milestone.fixed_amount !== '';
    const splits = (milestone.basis || 'grand_total') === 'grand_total' && basic > 0 && grand > 0 && groups.size;
    if (splits) {
      // The share of the order this milestone pays: its % when it is set as a
      // % of the gross, else its amount over the gross.
      const share = !fixed && milestone.percent != null && milestone.percent !== '' ? num(milestone.percent) / 100 : gross / grand;
      const entries = [...groups.entries()];
      const bills = entries.map(([, value]) => round2(value * share));
      const billTotal = round2(bills.reduce((total, value) => total + value, 0));
      return entries.map(([rate], index) => ({
        description: entries.length > 1 ? `${label} — items at ${num(rate)}% GST` : label,
        quantity: 1,
        unit: 'Lot',
        rate: bills[index],
        gst_rate: rate,
        hold_gst: Boolean(note.accounts?.gst_hold),
        ...tdsFields(bills[index], billTotal),
      }));
    }

    // A milestone on the basic, on GST alone or on a fixed balance stays one
    // line for the amount scheduled.
    return [{
      description: label, quantity: 1, unit: 'Lot', rate: gross, gst_rate: 0, ...tdsFields(gross, gross),
    }];
  }

  return (note.items || []).map((item) => {
    const quantity = num(item.quantity, 1);
    const rate = num(item.rate);
    const amount = lineAmount(item);
    const taxable = round2(amount - num(item.discount_amount));
    // The bill follows quantity × rate less the approved discount, so a
    // change in quantity reprices it. A line the approval priced as a lump
    // sum (not quantity × rate) keeps that sum, shown as typed.
    const lumpSum = Math.abs(amount - round2(quantity * rate)) > 0.01;
    return {
      source_note_item_id: item.id,
      description: item.description,
      quantity,
      unit: item.unit,
      rate,
      discount_pct: !lumpSum && amount > 0 ? (num(item.discount_amount) / amount) * 100 : 0,
      bill_override: lumpSum ? taxable : null,
      gst_rate: effectiveGstRate(item),
      tds_section: note.deductions?.tds?.applicable ? note.deductions.tds.section : null,
      tds_rate: tdsRate,
      // The approval note decided whether GST is held until released.
      hold_gst: Boolean(note.accounts?.gst_hold),
    };
  });
}

/** True when a milestone reads as an advance paid before the invoice. */
export function looksLikeAdvance(milestone) {
  return /advance|mobili[sz]ation|against (po|order)|on (po|order)/i.test(`${milestone?.milestone || ''} ${milestone?.trigger_event || ''}`);
}

/** True when this milestone is the last in the approved schedule. */
export function isLastMilestone(note, milestone) {
  const rows = note.schedule?.rows || [];
  return Boolean(milestone && rows.length && Number(rows.at(-1).id) === Number(milestone.id));
}

const isoDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
};

/** The Indian financial year (April to March) a date falls in. */
function financialYearBounds(date) {
  const iso = isoDate(date) || isoDate(new Date());
  const [year, month] = iso.split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  return [`${start}-04-01`, `${start + 1}-03-31`];
}

/**
 * Purchases from this note's vendor on earlier Pay Notes this financial
 * year (advances when raised, invoices for what no advance covered; any
 * approval note), for the 194Q threshold. "Earlier" is by Pay Note date, then by creation, so two
 * Pay Notes never both count each other. The seller is matched on PAN, or on
 * name when no PAN is known.
 */
export async function purchasesThisYear(header, note) {
  const vendor = note.selected_quotation || {};
  const pan = (vendor.vendor_pan || (vendor.vendor_gstin ? panFromGstin(vendor.vendor_gstin) : '') || '').toUpperCase() || null;
  if (!pan && !vendor.vendor_name) return 0;
  const [from, to] = financialYearBounds(header.pay_note_date);
  const row = await one(
    `SELECT COALESCE(SUM(COALESCE(p.purchase_value,
              CASE WHEN p.is_advance THEN 0 ELSE p.bill_total + p.freight_total END)), 0) AS total
       FROM pay_notes p
       JOIN approval_notes n ON n.id = p.note_id
       JOIN quotations q ON q.id = n.selected_quotation_id
      WHERE p.id <> $1 AND p.status NOT IN ('cancelled','rejected')
        AND p.kind <> 'gst_release'
        AND p.pay_note_date BETWEEN $2 AND $3
        AND (p.pay_note_date < $6::date OR (p.pay_note_date = $6::date AND ($1 = 0 OR p.id < $1)))
        AND (($4::text IS NOT NULL AND UPPER(COALESCE(NULLIF(q.vendor_pan, ''), SUBSTRING(q.vendor_gstin FROM 3 FOR 10))) = $4)
          OR ($4::text IS NULL AND LOWER(q.vendor_name) = LOWER($5)))`,
    [Number(header.id) || 0, from, to, pan, vendor.vendor_name || '', isoDate(header.pay_note_date) || isoDate(new Date())],
  );
  return num(row?.total);
}

/** True when the Pay Note carries the approval note's LD. */
export const ldApplies = (header, note) => Boolean(note.ld_applicable && header.is_final && header.kind !== 'gst_release');

/**
 * What computePayNote needs beyond the lines: the advances to adjust, the
 * seller's purchases so far (194Q) and the LD terms and dates.
 */
export async function pricingContext(header, note, siblings, lines = []) {
  const others = siblings.filter((s) => Number(s.id) !== Number(header.id) && !['cancelled', 'rejected'].includes(s.status));
  const othersLedger = paymentLedger(others, approvedFigures(note));
  const invoice = header.kind !== 'gst_release' && !header.is_advance;
  const approvedBill = num(note.totals?.basic);
  const sum = (list, key) => round2(list.reduce((total, p) => total + num(p[key]), 0));

  const context = {
    advance: {
      applies: invoice,
      override: header.advance_override ?? null,
      unadjusted: othersLedger.advances_unadjusted,
      // Advances at their full value (before their TDS), what of the purchase
      // value they paid for (194Q) and the TDS already deducted on them.
      raised: sum(others.filter((p) => p.is_advance), 'gross_total'),
      raisedValue: round2(sum(others.filter((p) => p.is_advance), 'bill_total') + sum(others.filter((p) => p.is_advance), 'freight_total')),
      raisedTds: sum(others.filter((p) => p.is_advance), 'tds_total'),
      approvedBill,
      final: Boolean(header.is_final),
    },
    isAdvance: Boolean(header.is_advance),
    tds194q: null,
    ld: null,
  };
  if (lines.some((line) => is194Q(line.tds_section))) {
    context.tds194q = { prior: await purchasesThisYear(header, note) };
  }
  // Sent whenever the note has LD, so the screen can preview it the moment
  // the Pay Note is marked final; it is charged only on the final payment.
  if (note.ld_applicable && header.kind !== 'gst_release') {
    context.ld = {
      applies: Boolean(header.is_final),
      confirmed: Boolean(header.ld_confirmed_at),
      percentage: num(note.ld_percentage),
      basis: note.ld_basis || 'per_week',
      maxPercentage: note.ld_max_percentage ?? null,
      dueDate: isoDate(header.ld_due_date),
      deliveryDate: isoDate(header.ld_delivery_date),
      otherBill: sum(others.filter((p) => p.kind !== 'gst_release' && !p.is_advance), 'bill_total'),
      approvedBill,
      invoice,
      baseOverride: header.ld_base_override ?? null,
      amountOverride: header.ld_amount_override ?? null,
    };
  }
  return context;
}

/** Recomputes a Pay Note's lines and totals the way they will be saved. */
export function priceLines(lines, context = {}) {
  return computePayNote(lines, context);
}

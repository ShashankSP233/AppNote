// Pay Note arithmetic. Pure functions only, so the server, the PDF and the
// tests all agree on every figure.
//
// A line follows the house Pay Note sheet:
//   bill        = quantity × rate (unless a bill amount is given)
//   GST         = bill × GST rate
//   TDS         = TDS base (the bill, unless set) × TDS rate
//   freight     = at actuals, with its own GST and TDS
//   gross       = bill + GST + freight + freight GST
//   net payable = gross − TDS − freight TDS − GST on hold
//
// A Pay Note pays the sum of its lines' net payable, less any earlier
// advance it adjusts.

import { num, round2 } from './domain.js';

export const TOLERANCE = 1; // rupees; rounding differences below this are ignored

const percent = (base, rate) => round2(num(base) * num(rate) / 100);

/** Works out every derived figure on one line. */
export function computeLine(line = {}) {
  const quantity = num(line.quantity, 1);
  const rate = num(line.rate, 0);
  const given = line.bill_amount;
  const billAmount = given === '' || given === null || given === undefined
    ? round2(quantity * rate)
    : round2(given);
  const gstAmount = percent(billAmount, line.gst_rate);
  // TDS is on the bill unless Accounts sets another base (194Q, for one,
  // applies only above the yearly threshold).
  const baseGiven = line.tds_base;
  const tdsBase = baseGiven === '' || baseGiven === null || baseGiven === undefined ? null : round2(baseGiven);
  const tdsAmount = percent(tdsBase ?? billAmount, line.tds_rate);
  const freightAmount = round2(num(line.freight_amount, 0));
  const freightGst = percent(freightAmount, line.freight_gst_rate);
  const freightTds = percent(freightAmount, line.freight_tds_rate);
  const grossAmount = round2(billAmount + gstAmount + freightAmount + freightGst);
  // Never hold back more GST than the line actually carries.
  const gstOnHold = Math.min(round2(Math.max(0, num(line.gst_on_hold, 0))), round2(gstAmount + freightGst));
  const netPayable = round2(grossAmount - tdsAmount - freightTds - gstOnHold);

  return {
    ...line,
    quantity,
    rate,
    bill_amount: billAmount,
    gst_rate: num(line.gst_rate, 0),
    gst_amount: gstAmount,
    tds_base: tdsBase,
    tds_rate: num(line.tds_rate, 0),
    tds_amount: tdsAmount,
    freight_amount: freightAmount,
    freight_gst_rate: num(line.freight_gst_rate, 0),
    freight_gst: freightGst,
    freight_tds_rate: num(line.freight_tds_rate, 0),
    freight_tds: freightTds,
    gst_on_hold: gstOnHold,
    gross_amount: grossAmount,
    net_payable: netPayable,
  };
}

/** Totals for a Pay Note from its lines and the advance it adjusts. */
export function computePayNote(lines = [], { advanceAdjusted = 0 } = {}) {
  const computed = lines.map(computeLine);
  const sum = (key) => round2(computed.reduce((total, line) => total + num(line[key]), 0));
  const net = sum('net_payable');
  const advance = round2(Math.max(0, num(advanceAdjusted)));
  return {
    lines: computed,
    totals: {
      bill_total: sum('bill_amount'),
      gst_total: round2(sum('gst_amount') + sum('freight_gst')),
      freight_total: sum('freight_amount'),
      tds_total: round2(sum('tds_amount') + sum('freight_tds')),
      gst_on_hold_total: sum('gst_on_hold'),
      gross_total: sum('gross_amount'),
      net_before_advance: net,
      advance_adjusted: advance,
      amount_payable: round2(net - advance),
    },
  };
}

// Pay Notes that no longer count towards anything.
const DEAD = new Set(['cancelled', 'rejected']);
const live = (payNote) => !DEAD.has(payNote.status);

/**
 * Where an approval note stands on payment. `payNotes` carry their totals,
 * status, kind, is_advance, advance_adjusted and `paid_amount` (the sum of
 * recorded transfers). `approved` is the approval note's own figures.
 */
export function paymentLedger(payNotes = [], { approvedGross = 0, approvedNet = 0 } = {}) {
  const counted = payNotes.filter(live);
  const sum = (list, pick) => round2(list.reduce((total, item) => total + num(pick(item)), 0));

  // The value actually purchased: invoice Pay Notes only. Advances are paid
  // before the invoice and released GST was already counted when it was held.
  const purchases = counted.filter((p) => p.kind !== 'gst_release' && !p.is_advance);
  const purchasedGross = sum(purchases, (p) => p.gross_total);

  const advancesPaid = sum(counted.filter((p) => p.is_advance), (p) => p.paid_amount);
  const advancesRaised = sum(counted.filter((p) => p.is_advance), (p) => p.amount_payable);
  const advancesAdjusted = sum(counted, (p) => p.advance_adjusted);

  const gstHeld = sum(counted.filter((p) => p.kind !== 'gst_release'), (p) => p.gst_on_hold_total);
  const gstReleasedRaised = sum(counted.filter((p) => p.kind === 'gst_release'), (p) => p.amount_payable);
  const gstReleasedPaid = sum(counted.filter((p) => p.kind === 'gst_release' && p.status === 'paid'), (p) => p.paid_amount);

  const paid = sum(counted, (p) => p.paid_amount);
  const raised = sum(counted, (p) => p.amount_payable);
  const inFlight = sum(counted.filter((p) => p.status !== 'paid'), (p) => num(p.amount_payable) - num(p.paid_amount));

  // What is still to come, judged against the larger of what was approved and
  // what was actually invoiced, so an approved overrun is not hidden.
  // Held GST is still owed, so it stays in the purchased value.
  const purchasedPayable = sum(purchases, (p) => num(p.gross_total) - num(p.tds_total));
  const value = Math.max(num(approvedNet), purchasedPayable, 0);
  const balance = round2(value - paid);

  return {
    approved_gross: round2(approvedGross),
    approved_net: round2(approvedNet),
    purchased_gross: purchasedGross,
    exceeds_approved: purchasedGross > round2(approvedGross) + TOLERANCE,
    excess_amount: round2(Math.max(0, purchasedGross - num(approvedGross))),
    raised,
    paid,
    in_flight: round2(inFlight),
    balance: Math.abs(balance) <= TOLERANCE ? 0 : balance,
    advances_paid: advancesPaid,
    advances_unadjusted: round2(Math.max(0, advancesRaised - advancesAdjusted)),
    gst_held: gstHeld,
    gst_released: gstReleasedPaid,
    gst_hold_outstanding: round2(Math.max(0, gstHeld - gstReleasedRaised)),
  };
}

/**
 * The payment phase in one word, for the Pay Notes list.
 */
export function paymentStatus(note, payNotes = [], ledger = paymentLedger(payNotes)) {
  if (note.status === 'closed') return { key: 'closed', label: note.short_closed ? 'Short-closed' : 'Closed' };
  if (note.status === 'pending_closure') return { key: 'pending_closure', label: 'Closure sign-off' };
  const counted = payNotes.filter(live);
  if (!counted.length) return { key: 'not_started', label: 'Not started' };
  const open = counted.some((p) => p.status !== 'paid');
  if (!open && ledger.balance <= TOLERANCE && ledger.gst_hold_outstanding <= TOLERANCE) {
    return { key: 'fully_paid', label: 'Fully paid' };
  }
  return { key: 'in_progress', label: 'In progress' };
}

/**
 * Whether a Pay Note's actual lines differ from what was approved, which
 * makes a written explanation mandatory.
 */
export function varianceReasons(payNote, lines = [], { approvedItems = [], exceedsApproved = false } = {}) {
  const reasons = [];
  if (payNote.kind === 'gst_release') return reasons;
  if (payNote.kind === 'unscheduled') reasons.push('This payment is not in the approved schedule.');
  if (exceedsApproved) reasons.push('Total purchases exceed the approved value.');
  if (payNote.is_advance) return reasons;

  const byId = new Map(approvedItems.map((item) => [Number(item.id), item]));
  for (const line of lines) {
    const source = line.source_note_item_id ? byId.get(Number(line.source_note_item_id)) : null;
    if (!source) {
      reasons.push(`"${line.description}" is not a line on the approval note.`);
      continue;
    }
    if (num(line.rate) > num(source.rate) + 0.0001) {
      reasons.push(`"${line.description}" is billed at a higher rate than approved.`);
    }
    if (num(line.quantity) > num(source.quantity) + 0.0001) {
      reasons.push(`"${line.description}" is billed for more than the approved quantity.`);
    }
  }
  return reasons;
}

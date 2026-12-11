// Pay Note arithmetic. Pure functions with no dependencies beyond domain.js,
// so the server, the PDF, the tests and the browser (served at /shared/) all
// agree on every figure.
//
// A line follows the house Pay Note sheet:
//   bill          = quantity × rate, less the approved discount
//   GST           = bill × GST rate
//   TDS           = TDS base × TDS rate; the base is the bill, or for 194Q
//                   only the part above the yearly ₹50 lakh threshold
//   freight       = at actuals; its GST and TDS default to the line's rates.
//                   Under 194Q freight is part of the purchase value, so it
//                   uses up the threshold after the bill and bears TDS only
//                   on what lies above it
//   194Q advances = an advance counts towards the threshold (and bears TDS
//                   above it) when it is raised; the invoice that adjusts it
//                   counts, and taxes, only the part the advance did not cover
//   total payable = bill + GST + freight + freight GST   (before any deduction)
//   GST on hold   = all the line's GST (and freight GST) when the line is
//                   marked to hold GST, unless a smaller amount is typed
//   net payable   = total payable − TDS − freight TDS − GST on hold
//
// A Pay Note pays the sum of its lines' net payable, less the advance it
// adjusts and, on the final payment, the liquidated damages (LD).
//
// Every automatic figure has an override. A null override means "work it
// out"; a number means someone typed it and it is used as it stands.

import { num, round2 } from './domain.js';

export const TOLERANCE = 1; // rupees; rounding differences below this are ignored
export const TDS_194Q_THRESHOLD = 5000000; // ₹50 lakh of purchases from one seller in a year
export const LD_BASES = ['per_week', 'per_day', 'flat'];

const percent = (base, rate) => round2(num(base) * num(rate) / 100);
const isBlank = (value) => value === '' || value === null || value === undefined;
const given = (value) => (isBlank(value) ? null : num(value));

/** True when a TDS section is 194Q (purchase of goods). */
export const is194Q = (section) => /194\s*Q/i.test(String(section || ''));

/** The bill a line works out to before anyone types over it. */
export function autoBill(line) {
  const gross = num(line.quantity, 1) * num(line.rate, 0);
  return round2(gross * (1 - num(line.discount_pct, 0) / 100));
}

/**
 * Works out every derived figure on one line. `autoTdsBase` is the base the
 * Pay Note worked out for this line (194Q); without it TDS is on the bill.
 */
export function computeLine(line = {}, { autoTdsBase = null, autoFreightTdsBase = null } = {}) {
  const quantity = num(line.quantity, 1);
  const rate = num(line.rate, 0);
  const billAuto = autoBill(line);
  const billOverride = given(line.bill_override);
  const billAmount = billOverride ?? billAuto;
  const gstRate = num(line.gst_rate, 0);
  const gstAmount = percent(billAmount, gstRate);

  const tdsRate = num(line.tds_rate, 0);
  const tdsBaseOverride = given(line.tds_base_override);
  const tdsBaseAuto = autoTdsBase === null ? billAmount : round2(Math.min(autoTdsBase, billAmount));
  const tdsBase = tdsBaseOverride ?? tdsBaseAuto;
  const tdsAmount = percent(tdsBase, tdsRate);

  const freightAmount = round2(num(line.freight_amount, 0));
  const freightGstRate = given(line.freight_gst_rate_override) ?? gstRate;
  const freightTdsRate = given(line.freight_tds_rate_override) ?? tdsRate;
  const freightGst = freightAmount ? percent(freightAmount, freightGstRate) : 0;
  const freightTdsBase = autoFreightTdsBase === null ? freightAmount : round2(Math.min(Math.max(0, autoFreightTdsBase), freightAmount));
  const freightTds = freightTdsBase ? percent(freightTdsBase, freightTdsRate) : 0;

  const grossAmount = round2(billAmount + gstAmount + freightAmount + freightGst);
  // Held GST: all of it when the line is marked, or the amount typed; never
  // more than the line actually carries.
  const holdGst = line.hold_gst === true || line.hold_gst === 'true';
  const gstHeldMax = round2(gstAmount + freightGst);
  const holdOverride = given(line.gst_on_hold_override);
  const gstOnHold = holdGst ? Math.min(round2(Math.max(0, holdOverride ?? gstHeldMax)), gstHeldMax) : 0;
  const netPayable = round2(grossAmount - tdsAmount - freightTds - gstOnHold);

  return {
    ...line,
    quantity,
    rate,
    discount_pct: num(line.discount_pct, 0),
    bill_auto: billAuto,
    bill_override: billOverride,
    bill_amount: billAmount,
    gst_rate: gstRate,
    gst_amount: gstAmount,
    tds_rate: tdsRate,
    tds_base_auto: tdsBaseAuto,
    tds_base_override: tdsBaseOverride,
    tds_base: tdsBase,
    tds_amount: tdsAmount,
    freight_amount: freightAmount,
    freight_gst_rate_override: given(line.freight_gst_rate_override),
    freight_gst_rate: freightGstRate,
    freight_gst: freightGst,
    freight_tds_rate_override: given(line.freight_tds_rate_override),
    freight_tds_rate: freightTdsRate,
    freight_tds_base: freightTdsBase,
    freight_tds: freightTds,
    hold_gst: holdGst,
    gst_on_hold_auto: holdGst ? gstHeldMax : 0,
    gst_on_hold_override: holdOverride,
    gst_on_hold: gstOnHold,
    gross_amount: grossAmount, // the "total payable" before TDS and GST on hold
    net_payable: netPayable,
  };
}

/** Whole days from one YYYY-MM-DD date to another. */
export function daysBetween(from, to) {
  if (!from || !to) return null;
  const day = (value) => Date.parse(`${String(value).slice(0, 10)}T00:00:00Z`);
  const a = day(from); const b = day(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

/**
 * Liquidated damages for late delivery.
 *   per_week  LD % for every week or part week late
 *   per_day   LD % for every day late
 *   flat      LD % once, if late at all
 * capped at the maximum %, and charged on the bill value before GST.
 */
export function computeLd({
  percentage = 0, basis = 'per_week', maxPercentage = null,
  dueDate = null, deliveryDate = null, base = 0, baseOverride = null, amountOverride = null,
} = {}) {
  const days = daysBetween(dueDate, deliveryDate);
  const daysLate = days === null ? null : Math.max(0, days);
  const late = daysLate || 0;
  const periods = basis === 'per_day' ? late : basis === 'flat' ? (late > 0 ? 1 : 0) : Math.ceil(late / 7);
  const cap = given(maxPercentage);
  const rate = Math.round(Math.min(num(percentage) * periods, cap ?? 100, 100) * 10000) / 10000;
  const ldBase = given(baseOverride) ?? round2(base);
  const auto = percent(ldBase, rate);
  const amount = given(amountOverride) ?? auto;
  return {
    days_late: daysLate,
    periods,
    rate,
    capped: cap !== null && num(percentage) * periods > cap,
    base_auto: round2(base),
    base: ldBase,
    auto,
    amount: round2(Math.max(0, amount)),
    overridden: given(amountOverride) !== null && Math.abs(given(amountOverride) - auto) > 0.005,
  };
}

/**
 * Totals for a Pay Note from its lines.
 *
 * `context` carries what the lines alone cannot know:
 *   advance  { applies, override, unadjusted, raised, approvedBill, final }
 *   tds194q  { prior }  purchases from this seller earlier in the year
 *   ld       { applies, confirmed, percentage, basis, maxPercentage, dueDate,
 *              deliveryDate, otherBill, approvedBill, invoice, baseOverride,
 *              amountOverride }
 * `advanceAdjusted` alone is still accepted, as a typed advance.
 */
export function computePayNote(lines = [], context = {}) {
  // Advance: by default each invoice adjusts the advance in proportion to the
  // share of the order it bills; the final payment clears what is left. The
  // advance is adjusted at its full value (what it paid for, before its TDS):
  // the TDS deducted on it was the vendor's money too, so the invoice does not
  // deduct TDS again on the part the advance covered.
  const adv = context.advance || null;
  const bills = round2(lines.reduce((total, line) => total + (given(line.bill_override) ?? autoBill(line)), 0));
  const advanceFor = (billTotal) => {
    if (!adv?.applies) return 0;
    const unadjusted = Math.max(0, num(adv.unadjusted));
    const share = num(adv.approvedBill) > 0 ? billTotal / num(adv.approvedBill) : 1;
    return round2(Math.max(0, adv.final ? unadjusted : Math.min(unadjusted, round2(num(adv.raised) * share))));
  };
  const advanceOverride = adv ? given(adv.override) : given(context.advanceAdjusted);
  const advanceEstimate = adv?.applies || advanceOverride !== null ? (advanceOverride ?? advanceFor(bills)) : 0;
  const raised = num(adv?.raised);
  // What the adjusted advance already settled: its share of the purchase
  // value (194Q) and of the TDS deducted when it was paid (other sections).
  let coveredValue = raised > 0 ? round2(advanceEstimate * num(adv?.raisedValue, raised) / raised) : 0;
  let coveredTds = raised > 0 ? round2(advanceEstimate * num(adv?.raisedTds) / raised) : 0;
  const coveredValueStart = coveredValue;
  const coveredTdsStart = coveredTds;

  // 194Q: purchases from the seller this year are counted up to ₹50 lakh with
  // no TDS; only what lies above it bears TDS. The threshold is used up line
  // by line, the bill first and then its freight (both before GST). The part
  // an advance covered was counted, and taxed where due, with the advance.
  const thresholdStart = context.tds194q
    ? Math.max(0, round2(TDS_194Q_THRESHOLD - num(context.tds194q.prior))) : null;
  let thresholdLeft = thresholdStart;
  const take = (value) => {
    const fromAdvance = Math.min(coveredValue, value);
    coveredValue = round2(coveredValue - fromAdvance);
    const fresh = round2(value - fromAdvance);
    const base = round2(Math.max(0, fresh - thresholdLeft));
    thresholdLeft = Math.max(0, round2(thresholdLeft - fresh));
    return base;
  };
  // Other sections: the bill the advance's TDS was already deducted on.
  const lessTaxed = (line, bill) => {
    const rate = num(line.tds_rate, 0);
    if (!(rate > 0) || !(coveredTds > 0)) return null;
    const already = Math.min(bill, round2(coveredTds * 100 / rate));
    coveredTds = round2(Math.max(0, coveredTds - already * rate / 100));
    return round2(bill - already);
  };
  const computed = lines.map((line) => {
    const bill = given(line.bill_override) ?? autoBill(line);
    if (thresholdLeft !== null && is194Q(line.tds_section)) {
      const autoTdsBase = take(bill);
      const autoFreightTdsBase = take(round2(num(line.freight_amount, 0)));
      return computeLine(line, { autoTdsBase, autoFreightTdsBase });
    }
    return computeLine(line, { autoTdsBase: lessTaxed(line, bill) });
  });
  const sum = (key) => round2(computed.reduce((total, line) => total + num(line[key]), 0));
  const net = sum('net_payable');
  const billTotal = sum('bill_amount');

  const advanceAuto = round2(Math.min(advanceFor(billTotal), Math.max(0, net)));
  const advance = round2(Math.max(0, advanceOverride ?? advanceAuto));

  // LD: on the final payment, once the preparer has applied it.
  let ld = null;
  if (context.ld?.applies) {
    const l = context.ld;
    const purchased = round2(num(l.otherBill) + (l.invoice ? billTotal : 0));
    ld = computeLd({
      percentage: l.percentage,
      basis: l.basis,
      maxPercentage: l.maxPercentage,
      dueDate: l.dueDate,
      deliveryDate: l.deliveryDate,
      base: purchased > 0 ? purchased : num(l.approvedBill),
      baseOverride: l.baseOverride,
      amountOverride: l.amountOverride,
    });
    ld.applied = Boolean(l.confirmed);
  }
  const ldDeducted = ld?.applied ? ld.amount : 0;

  return {
    lines: computed,
    totals: {
      bill_total: billTotal,
      gst_total: round2(sum('gst_amount') + sum('freight_gst')),
      freight_total: sum('freight_amount'),
      tds_total: round2(sum('tds_amount') + sum('freight_tds')),
      gst_on_hold_total: sum('gst_on_hold'),
      gross_total: sum('gross_amount'), // total payable before TDS and GST on hold
      net_before_advance: net,
      advance_auto: advanceAuto,
      advance_override: advanceOverride,
      advance_adjusted: advance,
      advance_tds_credit: round2(coveredTdsStart - coveredTds), // TDS not deducted again: it was deducted on the advance
      ld,
      ld_amount: ldDeducted,
      // 194Q: purchases counted before this Pay Note and the threshold left.
      tds_194q: thresholdStart === null ? null : {
        threshold: TDS_194Q_THRESHOLD,
        prior: round2(num(context.tds194q.prior)),
        threshold_left_before: thresholdStart,
        threshold_left_after: thresholdLeft,
        covered_by_advance: round2(coveredValueStart - coveredValue),
      },
      // What this Pay Note adds to the seller's purchases for the year.
      purchase_value: purchaseValue({
        isAdvance: Boolean(context.isAdvance),
        value: round2(billTotal + sum('freight_amount')),
        advanceAdjusted: adv?.applies ? advance : 0,
        ratio: advanceValueRatio(adv),
      }),
      amount_payable: round2(net - advance - ldDeducted),
    },
  };
}
/** Rupees of purchase value per rupee of advance adjusted (advances are paid net of TDS). */
export function advanceValueRatio(adv) {
  const raised = num(adv?.raised);
  const value = num(adv?.raisedValue);
  return raised > 0 && value > 0 ? value / raised : 1;
}

/**
 * The purchase value a Pay Note adds to the seller's yearly total (194Q): an
 * advance adds what it pays for; an invoice adds what the advance it adjusts
 * did not already cover. A GST release adds nothing (callers skip it).
 */
export function purchaseValue({ isAdvance = false, value = 0, advanceAdjusted = 0, ratio = 1 } = {}) {
  if (isAdvance) return round2(Math.max(0, value));
  return round2(Math.max(0, num(value) - num(advanceAdjusted) * num(ratio, 1)));
}

// Pay Notes that no longer count towards anything.
const DEAD = new Set(['cancelled', 'rejected']);
const live = (payNote) => !DEAD.has(payNote.status);

/**
 * True when a Pay Note pays against a vendor invoice, so Accounts must receive
 * the original (hard copy) before the approval note is closed. Advances and
 * GST releases have no invoice of their own.
 */
export const needsOriginalInvoice = (payNote) => live(payNote) && payNote.kind !== 'gst_release' && !payNote.is_advance;

/** Invoice Pay Notes whose original invoice has not been received yet. */
export const originalsAwaited = (payNotes = []) => payNotes.filter((p) => needsOriginalInvoice(p) && !p.hard_copy_received_on);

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
  // Advances are adjusted at their full value (before their TDS).
  const advancesRaised = sum(counted.filter((p) => p.is_advance), (p) => p.gross_total);
  const advanceTds = sum(counted.filter((p) => p.is_advance), (p) => p.tds_total);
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
  // TDS deducted on advances is part of the TDS on those purchases.
  const purchasedPayable = round2(sum(purchases, (p) => num(p.gross_total) - num(p.tds_total)) - advanceTds);
  const value = Math.max(num(approvedNet), purchasedPayable, 0);
  // LD deducted from the vendor settles that much of the value without payment.
  const ldDeducted = sum(counted, (p) => p.ld_amount);
  const balance = round2(value - paid - ldDeducted);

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
    ld_deducted: ldDeducted,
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
    return originalsAwaited(payNotes).length
      ? { key: 'fully_paid', label: 'Fully paid — original invoice awaited', ready: false }
      : { key: 'fully_paid', label: 'Fully paid — ready to close', ready: true };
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

/** The LD terms in words, as the approval note and the Pay Note print them. */
export function ldTermsText(note = {}) {
  if (!note.ld_applicable) return 'Not applicable';
  const has = (value) => value !== null && value !== undefined && value !== '';
  let words = 'Applicable';
  if (has(note.ld_days_after_activation)) words += ` after ${note.ld_days_after_activation} days from activation`;
  if (has(note.ld_percentage)) {
    const per = { per_week: ' per week (or part week) of delay', per_day: ' per day of delay', flat: ' once, if delivery is late' }[note.ld_basis || 'per_week'];
    words += ` at ${num(note.ld_percentage)}%${per}`;
  }
  if (has(note.ld_max_percentage)) words += `, up to ${num(note.ld_max_percentage)}%`;
  return `${words}, on the value before GST.`;
}

// Pay Note arithmetic, checked against real Pay Note sheets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLine, computePayNote, computeLd, paymentLedger, paymentStatus, varianceReasons, ldTermsText,
  needsOriginalInvoice, originalsAwaited,
} from '../src/paynote-calc.js';
import { assessPayNoteReadiness, assessPayNoteAccountsReadiness, draftLines, looksLikeAdvance } from '../src/paynotes-repo.js';

test('Polestar manning sheet: 2% TDS, GST held back, food at actuals → ₹5,60,800', () => {
  const crew = { quantity: 30, rate: 0, bill_override: 280000, gst_rate: 18, tds_rate: 2, hold_gst: true };
  const { lines, totals } = computePayNote([
    { ...crew, description: 'All Crew - APS03', invoice_no: 'PMSPL/1027/26-27' },
    { ...crew, description: 'All Crew - APS04', invoice_no: 'PMSPL/1026/26-27' },
    { description: 'Food expenses', quantity: 2, rate: 6000 },
  ]);
  assert.equal(lines[0].gst_amount, 50400);
  assert.equal(lines[0].tds_amount, 5600);
  assert.equal(lines[0].gross_amount, 330400); // total payable before TDS and GST on hold
  assert.equal(lines[0].net_payable, 274400);
  assert.equal(lines[2].net_payable, 12000);
  assert.equal(totals.gst_on_hold_total, 100800);
  assert.equal(totals.amount_payable, 560800);
});

test('Harbour Oil HSD sheet: 194Q TDS on a set base, advance adjusted → ₹13,55,730', () => {
  const { totals } = computePayNote([
    { description: 'HSD', quantity: 20000, rate: 97.83, gst_rate: 0, tds_rate: 0.1, tds_base_override: 870000, invoice_no: 'HOS/1', invoice_date: '2026-12-07' },
  ], { advanceAdjusted: 600000 });
  assert.equal(totals.bill_total, 1956600);
  assert.equal(totals.tds_total, 870);
  assert.equal(totals.amount_payable, 1355730);
});

test('Harbour Oil again, all automatic: 194Q base from the year\'s purchases, final payment clears the advance', () => {
  const hsd = { description: 'HSD', tds_section: '194Q', quantity: 20000, rate: 97.83, gst_rate: 0, tds_rate: 0.1 };
  const { lines, totals } = computePayNote([hsd], {
    // ₹39,13,400 of invoices plus the ₹6 lakh advance, counted when it was raised.
    // The advance covers ₹6 lakh of this bill; the other ₹13,56,600 is new and
    // ₹8,70,000 of it lies above the ₹50 lakh threshold.
    tds194q: { prior: 4513400 },
    advance: { applies: true, override: null, unadjusted: 600000, raised: 600000, approvedBill: 3000000, final: true },
  });
  assert.equal(lines[0].tds_base, 870000);
  assert.equal(totals.tds_total, 870);
  assert.equal(totals.advance_adjusted, 600000);
  assert.equal(totals.amount_payable, 1355730);
  // Below the threshold there is no 194Q TDS at all; above it, all of it.
  assert.equal(computePayNote([hsd], { tds194q: { prior: 0 } }).totals.tds_total, 0);
  assert.equal(computePayNote([hsd], { tds194q: { prior: 6000000 } }).totals.tds_total, 1956.6);
});

test('194Q: purchases below ₹50 lakh bear no TDS; freight uses up the threshold after the bill', () => {
  const steel = { description: 'Steel', quantity: 1, rate: 1000000, gst_rate: 18, tds_section: '194Q', tds_rate: 0.1, freight_amount: 100000 };
  const at = (prior) => computePayNote([steel], { tds194q: { prior } });
  // Well below: nothing deducted, on the bill or the freight.
  assert.equal(at(0).totals.tds_total, 0);
  assert.equal(at(0).totals.tds_194q.threshold_left_after, 3900000);
  // ₹39.5 lakh earlier: the bill takes ₹10 lakh of the ₹10.5 lakh left, freight the rest.
  const crossing = at(3950000).lines[0];
  assert.equal(crossing.tds_base, 0);
  assert.equal(crossing.freight_tds_base, 50000);
  assert.equal(crossing.freight_tds, 50);
  // ₹45 lakh earlier: TDS on the ₹5 lakh of bill above, and on all the freight; never on GST.
  assert.equal(at(4500000).lines[0].tds_amount, 500);
  assert.equal(at(4500000).lines[0].freight_tds, 100);
  // Holding GST changes nothing about TDS.
  const held = computePayNote([{ ...steel, hold_gst: true }], { tds194q: { prior: 4500000 } }).lines[0];
  assert.equal(held.tds_amount, 500);
  assert.equal(held.net_payable, 1099400);
  // Other sections ignore the threshold.
  assert.equal(computePayNote([{ ...steel, tds_section: '194C', tds_rate: 2 }], { tds194q: { prior: 0 } }).totals.tds_total, 22000);
});

test('194Q with an advance: counted once, when raised; the invoice taxes only what the advance did not cover', () => {
  // ₹40 lakh bought earlier this year. A ₹30 lakh advance takes the last ₹10 lakh of the threshold.
  const advance = computePayNote(
    [{ description: 'Advance', quantity: 1, rate: 3000000, gst_rate: 0, tds_section: '194Q', tds_rate: 0.1 }],
    { tds194q: { prior: 4000000 }, isAdvance: true },
  ).totals;
  assert.equal(advance.tds_total, 2000); // 0.1% of the ₹20 lakh above the threshold
  assert.equal(advance.purchase_value, 3000000);
  assert.equal(advance.amount_payable, 2998000);

  // The final invoice of ₹50 lakh adjusts that advance. Its prior now includes it (₹70 lakh).
  const invoice = computePayNote(
    [{ description: 'Steel', quantity: 1, rate: 5000000, gst_rate: 18, tds_section: '194Q', tds_rate: 0.1 }],
    {
      tds194q: { prior: 7000000 },
      // The advance is adjusted at its full ₹30 lakh; ₹2,000 of it went to TDS.
      advance: { applies: true, unadjusted: 3000000, raised: 3000000, raisedValue: 3000000, raisedTds: 2000, approvedBill: 5000000, final: true },
    },
  ).totals;
  assert.equal(invoice.tds_194q.covered_by_advance, 3000000);
  assert.equal(invoice.tds_total, 2000); // only the ₹20 lakh the advance did not pay for
  assert.equal(invoice.purchase_value, 2000000);
  assert.equal(invoice.advance_adjusted, 3000000);
  // Cash: ₹29,98,000 with the advance + ₹28,98,000 now = ₹59 lakh less the ₹4,000 TDS in all.
  assert.equal(invoice.amount_payable, 2898000);

  // Same order, all under the threshold: no TDS anywhere.
  const small = computePayNote(
    [{ description: 'Steel', quantity: 1, rate: 500000, gst_rate: 18, tds_section: '194Q', tds_rate: 0.1 }],
    { tds194q: { prior: 300000 }, advance: { applies: true, unadjusted: 300000, raised: 300000, raisedValue: 300000, approvedBill: 500000, final: true } },
  ).totals;
  assert.equal(small.tds_total, 0);
  assert.equal(small.purchase_value, 200000);
});

test('an advance with TDS: the invoice adjusts it in full and deducts only the TDS still due', () => {
  // 194C at 1% on the basic. Order ₹10 lakh + 18% GST; 25% advance of the gross,
  // TDS on its share of the basic (₹2,500), as the approved schedule puts it.
  const advance = computePayNote([{ description: 'Advance', quantity: 1, rate: 295000, gst_rate: 0, tds_section: '194C', tds_rate: 1, tds_base_override: 250000 }]).totals;
  assert.equal(advance.tds_total, 2500);
  assert.equal(advance.amount_payable, 292500);
  const invoice = computePayNote(
    [{ description: 'Work', quantity: 1, rate: 1000000, gst_rate: 18, tds_section: '194C', tds_rate: 1 }],
    { advance: { applies: true, unadjusted: 295000, raised: 295000, raisedValue: 295000, raisedTds: 2500, approvedBill: 1000000, final: true } },
  ).totals;
  assert.equal(invoice.advance_tds_credit, 2500);
  assert.equal(invoice.tds_total, 7500); // ₹10,000 due in all, ₹2,500 already deducted
  assert.equal(invoice.advance_adjusted, 295000);
  assert.equal(invoice.amount_payable, 877500);
  // Together: ₹11,80,000 less ₹10,000 TDS, and the ledger balances to nil.
  assert.equal(advance.amount_payable + invoice.amount_payable, 1170000);
  const paid = (t, extra) => ({ status: 'paid', ...t, paid_amount: t.amount_payable, ...extra });
  const ledger = paymentLedger([
    paid(advance, { kind: 'milestone', is_advance: true }),
    paid(invoice, { kind: 'milestone', is_advance: false }),
  ], { approvedGross: 1180000, approvedNet: 1170000 });
  assert.equal(ledger.balance, 0);
  assert.equal(ledger.advances_unadjusted, 0);
});

test('an advance on the gross value is drafted as its share of the basic plus GST, one line per GST rate', () => {
  const note = {
    totals: { basic: 1500000, grandTotal: 1730000 },
    items: [
      { id: 1, description: 'Pipe', quantity: 1, rate: 1000000, amount: 1000000, gst_rate: 18 },
      { id: 2, description: 'Hire', quantity: 1, rate: 500000, amount: 500000, gst_rate: 10 },
    ],
    deductions: { tds: { applicable: true, rate: 1, section: '194Q' } },
  };
  const milestone = { id: 1, milestone: 'Advance', percent: 25, basis: 'grand_total', grossAmount: 432500, tdsAmount: 0 };
  const lines = draftLines(note, { kind: 'milestone', milestone, isAdvance: true });
  assert.deepEqual(lines.map((l) => [l.rate, l.gst_rate, l.tds_section]), [[250000, 18, '194Q'], [125000, 10, '194Q']]);
  const totals = computePayNote(lines).totals;
  assert.equal(totals.bill_total, 375000);
  assert.equal(totals.gross_total, 432500); // the scheduled advance
  // A milestone on the basic stays one line, as scheduled.
  const onBasic = draftLines(note, { kind: 'milestone', milestone: { ...milestone, basis: 'basic', grossAmount: 375000 }, isAdvance: true });
  assert.equal(onBasic.length, 1);
  assert.equal(onBasic[0].gst_rate, 0);
});

test('drafting a 194Q advance leaves TDS to the threshold; other sections keep the schedule figure', () => {
  const milestone = { id: 1, milestone: 'Advance', percent: 30, grossAmount: 300000, tdsAmount: 300 };
  const q = draftLines({ deductions: { tds: { applicable: true, rate: 0.1, section: '194Q' } } }, { kind: 'milestone', milestone, isAdvance: true })[0];
  assert.equal(q.tds_section, '194Q');
  assert.equal(q.tds_base_override, undefined);
  const c = draftLines({ deductions: { tds: { applicable: true, rate: 2, section: '194C' } } }, { kind: 'milestone', milestone, isAdvance: true })[0];
  assert.equal(c.tds_base_override, 15000);
});

test('GST on hold: a ticked line holds all its GST, a typed amount holds part, unticked holds none', () => {
  const line = { quantity: 1, rate: 10000, gst_rate: 18, freight_amount: 1000 };
  assert.equal(computeLine({ ...line, hold_gst: true }).gst_on_hold, 1980); // GST on the bill and on freight
  assert.equal(computeLine({ ...line, hold_gst: true, gst_on_hold_override: 500 }).gst_on_hold, 500);
  assert.equal(computeLine({ ...line, hold_gst: false, gst_on_hold_override: 500 }).gst_on_hold, 0);
  assert.equal(computeLine({ ...line, hold_gst: true }).net_payable, 11000);
});

test('bill follows quantity × rate less the approved discount; a typed bill wins', () => {
  assert.equal(computeLine({ quantity: 3, rate: 1000, discount_pct: 10 }).bill_amount, 2700);
  assert.equal(computeLine({ quantity: 4, rate: 1000, discount_pct: 10 }).bill_amount, 3600);
  const typed = computeLine({ quantity: 4, rate: 1000, discount_pct: 10, bill_override: 3500 });
  assert.equal(typed.bill_amount, 3500);
  assert.equal(typed.bill_auto, 3600);
});

test('freight takes the line\'s GST and TDS rates unless typed over', () => {
  const line = computeLine({ quantity: 1, rate: 1000, gst_rate: 18, tds_rate: 2, freight_amount: 500 });
  assert.equal(line.freight_gst, 90);
  assert.equal(line.freight_tds, 10);
  assert.equal(computeLine({ quantity: 1, rate: 1000, gst_rate: 18, tds_rate: 2, freight_amount: 500, freight_gst_rate_override: 5, freight_tds_rate_override: 0 }).freight_gst, 25);
});

test('advance is adjusted in proportion to the share of the order billed', () => {
  const advance = { applies: true, override: null, unadjusted: 500000, raised: 500000, approvedBill: 1000000, final: false };
  const half = computePayNote([{ description: 'x', quantity: 1, rate: 400000 }], { advance });
  assert.equal(half.totals.advance_auto, 200000);
  assert.equal(half.totals.amount_payable, 200000);
  const typed = computePayNote([{ description: 'x', quantity: 1, rate: 400000 }], { advance: { ...advance, override: 50000 } });
  assert.equal(typed.totals.advance_adjusted, 50000);
});

test('LD: per week or part week, per day, flat, with a ceiling', () => {
  const terms = { percentage: 0.5, dueDate: '2026-11-01', deliveryDate: '2026-11-16', base: 1000000 };
  const week = computeLd({ ...terms, basis: 'per_week' });
  assert.equal(week.days_late, 15);
  assert.equal(week.periods, 3); // two weeks and a day
  assert.equal(week.rate, 1.5);
  assert.equal(week.amount, 15000);
  assert.equal(computeLd({ ...terms, basis: 'per_day' }).amount, 75000);
  assert.equal(computeLd({ ...terms, basis: 'flat' }).amount, 5000);
  const capped = computeLd({ ...terms, basis: 'per_day', maxPercentage: 5 });
  assert.equal(capped.rate, 5);
  assert.equal(capped.capped, true);
  assert.equal(computeLd({ ...terms, deliveryDate: '2026-10-30' }).amount, 0); // on time
  assert.equal(computeLd({ ...terms, amountOverride: 10000 }).overridden, true);
});

test('LD comes off the final payment only once the preparer applies it', () => {
  const line = { description: 'Pump', quantity: 1, rate: 1000000, gst_rate: 18 };
  const ld = { applies: true, confirmed: false, percentage: 1, basis: 'per_week', dueDate: '2026-11-01', deliveryDate: '2026-11-08', otherBill: 0, approvedBill: 1000000, invoice: true };
  const pending = computePayNote([line], { ld });
  assert.equal(pending.totals.ld.amount, 10000);
  assert.equal(pending.totals.amount_payable, 1180000);
  const applied = computePayNote([line], { ld: { ...ld, confirmed: true } });
  assert.equal(applied.totals.ld_amount, 10000);
  assert.equal(applied.totals.gross_total, 1180000);
  assert.equal(applied.totals.amount_payable, 1170000);
  // The LD settles part of the value, so nothing is left owing.
  const ledger = paymentLedger([paid({ gross_total: 1180000, amount_payable: 1170000, paid_amount: 1170000, ld_amount: 10000 })], { approvedGross: 1180000, approvedNet: 1180000 });
  assert.equal(ledger.balance, 0);
  assert.equal(ledger.ld_deducted, 10000);
  assert.match(ldTermsText({ ld_applicable: true, ld_percentage: 0.5, ld_basis: 'per_week', ld_max_percentage: 5 }), /0\.5% per week .*up to 5%/);
});

test('freight carries its own GST and TDS, and held GST never exceeds the GST on the line', () => {
  const line = computeLine({ quantity: 1, rate: 1000, gst_rate: 18, freight_amount: 100, freight_gst_rate_override: 18, freight_tds_rate_override: 1, hold_gst: true, gst_on_hold_override: 99999 });
  assert.equal(line.freight_gst, 18);
  assert.equal(line.freight_tds, 1);
  assert.equal(line.gross_amount, 1298);
  assert.equal(line.gst_on_hold, 198);
  assert.equal(line.net_payable, 1099);
});

const paid = (overrides) => ({ status: 'paid', kind: 'milestone', is_advance: false, advance_adjusted: 0, gst_on_hold_total: 0, tds_total: 0, ...overrides });

test('ledger: advance, then invoice adjusting it, settles the approved value', () => {
  const advance = paid({ is_advance: true, gross_total: 600000, amount_payable: 600000, paid_amount: 600000 });
  const balance = paid({ gross_total: 1956600, tds_total: 870, advance_adjusted: 600000, amount_payable: 1355730, paid_amount: 1355730 });
  const ledger = paymentLedger([advance, balance], { approvedGross: 1956600, approvedNet: 1955730 });
  assert.equal(ledger.paid, 1955730);
  assert.equal(ledger.balance, 0);
  assert.equal(ledger.advances_unadjusted, 0);
  assert.equal(ledger.exceeds_approved, false);
  assert.equal(paymentStatus({ status: 'approved' }, [advance, balance], ledger).key, 'fully_paid');
});

test('ledger: held GST stays owed until a GST release is raised', () => {
  const invoice = paid({ gross_total: 660800, tds_total: 11200, gst_on_hold_total: 100800, amount_payable: 548800, paid_amount: 548800 });
  let ledger = paymentLedger([invoice], { approvedGross: 660800, approvedNet: 649600 });
  assert.equal(ledger.gst_hold_outstanding, 100800);
  assert.equal(ledger.balance, 100800);
  assert.equal(paymentStatus({ status: 'approved' }, [invoice], ledger).key, 'in_progress');

  const release = { status: 'pending_payment', kind: 'gst_release', is_advance: false, advance_adjusted: 0, gross_total: 100800, amount_payable: 100800, paid_amount: 0, gst_on_hold_total: 0 };
  ledger = paymentLedger([invoice, release], { approvedGross: 660800, approvedNet: 649600 });
  assert.equal(ledger.gst_hold_outstanding, 0);
  assert.equal(ledger.in_flight, 100800);
});

test('ledger: purchases over the approval are flagged and raise the balance owed', () => {
  const over = paid({ gross_total: 70000, amount_payable: 70000, paid_amount: 0, status: 'draft' });
  const ledger = paymentLedger([over], { approvedGross: 56000, approvedNet: 56000 });
  assert.equal(ledger.exceeds_approved, true);
  assert.equal(ledger.excess_amount, 14000);
  assert.equal(ledger.balance, 70000);
});

test('cancelled and rejected Pay Notes are ignored', () => {
  const ledger = paymentLedger([paid({ status: 'cancelled', gross_total: 5, amount_payable: 5, paid_amount: 0 })], { approvedGross: 10, approvedNet: 10 });
  assert.equal(ledger.raised, 0);
  assert.equal(paymentStatus({ status: 'approved' }, [paid({ status: 'cancelled' })], ledger).key, 'not_started');
});

test('variance: extra days or extra lines need an explanation', () => {
  const approvedItems = [{ id: 1, rate: 56000, quantity: 3 }];
  const reasons = varianceReasons({ kind: 'milestone' }, [
    { source_note_item_id: 1, description: 'Multibeam survey', rate: 56000, quantity: 4 },
    { description: 'Engineer travel and food', rate: 2290, quantity: 1 },
  ], { approvedItems });
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /more than the approved quantity/);
  assert.match(reasons[1], /not a line on the approval note/);
  assert.deepEqual(varianceReasons({ kind: 'milestone' }, [{ source_note_item_id: 1, description: 'x', rate: 56000, quantity: 3 }], { approvedItems }), []);
  assert.equal(varianceReasons({ kind: 'gst_release' }, [{ description: 'x' }], { approvedItems }).length, 0);
});

const ready = (overrides = {}) => ({
  kind: 'milestone',
  is_advance: false,
  amount_payable: 100,
  advance_adjusted: 0,
  items: [{ description: 'Line', bill_amount: 100, invoice_no: 'INV-1', invoice_date: '2026-12-01' }],
  files: [{ kind: 'invoice' }],
  variance_reasons: [],
  others_ledger: { gst_hold_outstanding: 0, advances_unadjusted: 0 },
  summary: null,
  ...overrides,
});

test('readiness: an invoice Pay Note needs invoice details and the invoice file', () => {
  assert.equal(assessPayNoteReadiness(ready()).canSubmit, true);
  const missing = assessPayNoteReadiness(ready({ files: [], items: [{ description: 'Line', bill_amount: 100 }] }));
  assert.equal(missing.canSubmit, false);
  assert.ok(missing.blocking.some((b) => /invoice number and date/.test(b)));
  assert.ok(missing.blocking.some((b) => /Upload the vendor invoice/.test(b)));
  // An advance is paid before there is an invoice.
  assert.equal(assessPayNoteReadiness(ready({ is_advance: true, files: [], items: [{ description: 'Advance', bill_amount: 100 }] })).canSubmit, true);
});

test('readiness: unscheduled needs a reason; variance needs an explanation; GST release is capped', () => {
  assert.ok(assessPayNoteReadiness(ready({ kind: 'unscheduled' })).blocking.some((b) => /not in the approved schedule/.test(b)));
  assert.ok(assessPayNoteReadiness(ready({ variance_reasons: ['x'] })).blocking.some((b) => /variance explanation/.test(b)));
  assert.equal(assessPayNoteReadiness(ready({ variance_reasons: ['x'], variance_explanation: 'Survey took 4 days.' })).canSubmit, true);
  const release = assessPayNoteReadiness(ready({ kind: 'gst_release', files: [], items: [{ description: 'GST', bill_amount: 500 }], amount_payable: 500, others_ledger: { gst_hold_outstanding: 100, advances_unadjusted: 0 } }));
  assert.ok(release.blocking.some((b) => /GST is on hold/.test(b)));
});

test('accounts readiness: verification, and an acknowledgement when over the approval', () => {
  assert.equal(assessPayNoteAccountsReadiness({}).canApprove, false);
  assert.equal(assessPayNoteAccountsReadiness({ accounts_verified_at: new Date(), accounts_signer_name: 'Abhishek Agarwal' }).canApprove, true);
  assert.equal(assessPayNoteAccountsReadiness({ accounts_verified_at: new Date(), accounts_signer_name: 'A', exceeds_approved: true }).canApprove, false);
});

test('drafting: an advance milestone becomes one line; an invoice copies the approved lines', () => {
  const note = {
    items: [{ id: 7, description: 'HSD', quantity: 20000, unit: 'Ltr', rate: 97.83, gst_rate: 0 }, { id: 8, description: 'Survey', quantity: 3, rate: 1000, amount: 2500, gst_rate: 18 }, { id: 9, description: 'Pipe', quantity: 10, rate: 100, discount_amount: 50, gst_rate: 18 }],
    deductions: { tds: { applicable: true, rate: 0.1, section: '194Q' } },
  };
  const advance = draftLines(note, { kind: 'milestone', isAdvance: true, milestone: { milestone: 'Advance', percent: 30, grossAmount: 600000, tdsAmount: 0 } });
  assert.equal(advance.length, 1);
  assert.equal(computeLine(advance[0]).bill_amount, 600000);
  const invoice = draftLines(note, { kind: 'milestone', isAdvance: false, milestone: { milestone: 'Balance' } });
  assert.equal(invoice[0].hold_gst, false);
  assert.equal(draftLines({ ...note, accounts: { gst_hold: true } }, { kind: 'milestone', isAdvance: false, milestone: { milestone: 'Balance' } })[0].hold_gst, true);
  assert.equal(invoice[0].source_note_item_id, 7);
  assert.equal(invoice[0].tds_rate, 0.1);
  assert.equal(computeLine(invoice[0]).bill_amount, 1956600);
  assert.equal(invoice[1].bill_override, 2500); // a lump sum stays as approved
  assert.equal(computeLine(invoice[2]).bill_amount, 950); // the discount carries through
  assert.equal(computeLine({ ...invoice[2], quantity: 5 }).bill_amount, 475);
  assert.equal(looksLikeAdvance({ milestone: 'Advance against PO' }), true);
  assert.equal(looksLikeAdvance({ milestone: 'Balance on delivery' }), false);
});

test('the original invoice: needed on invoice Pay Notes only, and a fully paid note waits for it', () => {
  const advance = { id: 1, kind: 'milestone', is_advance: true, status: 'paid', gross_total: 100, tds_total: 0, amount_payable: 100, paid_amount: 100 };
  const invoice = { id: 2, kind: 'milestone', is_advance: false, status: 'paid', gross_total: 300, tds_total: 0, advance_adjusted: 100, amount_payable: 200, paid_amount: 200 };
  const release = { id: 3, kind: 'gst_release', status: 'paid', gross_total: 0, amount_payable: 0, paid_amount: 0 };
  const cancelled = { id: 4, kind: 'milestone', is_advance: false, status: 'cancelled' };
  assert.deepEqual([advance, invoice, release, cancelled].map(needsOriginalInvoice), [false, true, false, false]);
  assert.deepEqual(originalsAwaited([advance, invoice, release, cancelled]).map((p) => p.id), [2]);

  const ledger = paymentLedger([advance, invoice], { approvedGross: 300, approvedNet: 300 });
  const waiting = paymentStatus({ status: 'approved' }, [advance, invoice], ledger);
  assert.equal(waiting.key, 'fully_paid');
  assert.equal(waiting.ready, false);
  const received = { ...invoice, hard_copy_received_on: '2026-12-11' };
  const ready = paymentStatus({ status: 'approved' }, [advance, received], ledger);
  assert.equal(ready.ready, true);
  assert.match(ready.label, /ready to close/);
});

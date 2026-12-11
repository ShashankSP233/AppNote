// Pay Note arithmetic, checked against real Pay Note sheets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLine, computePayNote, paymentLedger, paymentStatus, varianceReasons,
} from '../src/paynote-calc.js';
import { assessPayNoteReadiness, assessPayNoteAccountsReadiness, draftLines, looksLikeAdvance } from '../src/paynotes-repo.js';

test('Polestar manning sheet: 2% TDS, GST held back, food at actuals → ₹5,60,800', () => {
  const crew = { quantity: 30, rate: 0, bill_amount: 280000, gst_rate: 18, tds_rate: 2, gst_on_hold: 50400 };
  const { lines, totals } = computePayNote([
    { ...crew, description: 'All Crew - APS03', invoice_no: 'PMSPL/1027/26-27' },
    { ...crew, description: 'All Crew - APS04', invoice_no: 'PMSPL/1026/26-27' },
    { description: 'Food expenses', quantity: 2, rate: 6000 },
  ]);
  assert.equal(lines[0].gst_amount, 50400);
  assert.equal(lines[0].tds_amount, 5600);
  assert.equal(lines[0].gross_amount, 330400);
  assert.equal(lines[0].net_payable, 274400);
  assert.equal(lines[2].net_payable, 12000);
  assert.equal(totals.gst_on_hold_total, 100800);
  assert.equal(totals.amount_payable, 560800);
});

test('Harbour Oil HSD sheet: 194Q TDS on a set base, advance adjusted → ₹13,55,730', () => {
  const { totals } = computePayNote([
    { description: 'HSD', quantity: 20000, rate: 97.83, gst_rate: 0, tds_rate: 0.1, tds_base: 870000, invoice_no: 'HOS/1', invoice_date: '2026-12-07' },
  ], { advanceAdjusted: 600000 });
  assert.equal(totals.bill_total, 1956600);
  assert.equal(totals.tds_total, 870);
  assert.equal(totals.amount_payable, 1355730);
});

test('freight carries its own GST and TDS, and held GST never exceeds the GST on the line', () => {
  const line = computeLine({ quantity: 1, rate: 1000, gst_rate: 18, freight_amount: 100, freight_gst_rate: 18, freight_tds_rate: 1, gst_on_hold: 99999 });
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
    items: [{ id: 7, description: 'HSD', quantity: 20000, unit: 'Ltr', rate: 97.83, gst_rate: 0 }],
    deductions: { tds: { applicable: true, rate: 0.1, section: '194Q' } },
  };
  const advance = draftLines(note, { kind: 'milestone', isAdvance: true, milestone: { milestone: 'Advance', percent: 30, grossAmount: 600000, tdsAmount: 0 } });
  assert.equal(advance.length, 1);
  assert.equal(advance[0].bill_amount, 600000);
  const invoice = draftLines(note, { kind: 'milestone', isAdvance: false, milestone: { milestone: 'Balance' } });
  assert.equal(invoice[0].source_note_item_id, 7);
  assert.equal(invoice[0].tds_rate, 0.1);
  assert.equal(looksLikeAdvance({ milestone: 'Advance against PO' }), true);
  assert.equal(looksLikeAdvance({ milestone: 'Balance on delivery' }), false);
});

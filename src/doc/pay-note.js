// The Pay Note, in the house format: one landscape page that says what was
// approved, what was actually bought, what has been paid, what this note
// pays and what is left — so the payment explains itself.

import {
  para, text, spacer, cell, headCell, table, row, calloutBox,
  ALIGN, GRID, NO_BORDER, COLOURS, LANDSCAPE_MARGINS,
} from './helpers.js';
import { renderPdf } from './render.js';
import { money, amountInWords, num, round2, slugify } from '../domain.js';
import { ldTermsText } from '../paynote-calc.js';

const THIS_NOTE = 'E2EFDA'; // the sheet's green "to be paid with this note"
const SIZE = 7.5;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 06.12.2026, as the sheet writes dates. */
function dotDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(`${String(value).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
}

function stamp(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

const amount = (value) => (Math.abs(num(value)) < 0.005 ? '-' : money(value, { decimals: num(value) % 1 ? 2 : 0 }));
const qty = (value) => {
  const n = num(value);
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '');
};

const KIND_LABEL = {
  milestone: 'As per approved payment schedule',
  unscheduled: 'Not in the approved schedule',
  gst_release: 'Release of GST on hold',
};

function describe(payNote) {
  if (payNote.kind === 'gst_release') return 'Release of GST on hold';
  const milestone = payNote.milestone_snapshot?.milestone;
  const base = payNote.is_advance ? 'Advance payment' : 'Payment against invoice';
  return milestone ? `${base} — ${milestone}` : `${base} (unscheduled)`;
}

/**
 * The columns. Freight columns appear only when some line carries freight,
 * so the common case stays readable.
 */
function columns(withFreight, withLd = false) {
  const cols = [
    // Money columns are wide enough for an amount in crores on one line.
    { key: 'sr', label: 'Sr. No.', width: 3, align: ALIGN.CENTER },
    { key: 'description', label: 'Description', width: (withFreight ? 10 : 13) - (withLd ? 3 : 0), align: ALIGN.LEFT },
    { key: 'invoice_no', label: 'Invoice No.', width: withFreight ? 5 : 6, align: ALIGN.CENTER },
    { key: 'invoice_date', label: 'Date', width: 6, align: ALIGN.CENTER },
    { key: 'quantity', label: 'Qty / Days', width: 4, align: ALIGN.CENTER },
    { key: 'rate', label: 'Rate', width: withLd ? 6 : 7, align: ALIGN.RIGHT },
    { key: 'bill', label: 'Bill Amount (Rs.)', width: 8, align: ALIGN.RIGHT },
    { key: 'gst', label: 'GST on Bill Amount', width: 8, align: ALIGN.RIGHT },
  ];
  if (withFreight) {
    cols.push(
      { key: 'freight', label: 'Freight / Packing (At Actual)', width: 7, align: ALIGN.RIGHT },
      { key: 'freight_gst', label: 'GST on Freight', width: 6, align: ALIGN.RIGHT },
    );
  }
  // What the vendor's bill comes to before anything is held back.
  cols.push({ key: 'total', label: 'Total Payable (before TDS)', width: 8, align: ALIGN.RIGHT });
  cols.push({ key: 'tds', label: 'Less TDS', width: 7, align: ALIGN.RIGHT });
  if (withFreight) cols.push({ key: 'freight_tds', label: 'Less TDS on Freight', width: 6, align: ALIGN.RIGHT });
  cols.push(
    { key: 'hold', label: 'GST on Hold', width: 6, align: ALIGN.RIGHT },
  );
  // Liquidated damages, when the approval note has LD terms.
  if (withLd) cols.push({ key: 'ld', label: 'Less LD', width: 5, align: ALIGN.RIGHT });
  cols.push(
    { key: 'net', label: 'Net Payable', width: 8, align: ALIGN.RIGHT },
    { key: 'paid', label: 'Amount Paid', width: 8, align: ALIGN.RIGHT },
    { key: 'remarks', label: 'Remarks', width: withFreight ? 6 : 7, align: ALIGN.CENTER },
  );
  return cols;
}

const isEmpty = (value) => value === undefined || value === null || value === '';

/**
 * One row of the sheet. With `merge`, the description runs on across the
 * empty columns after it, so a summary row stays on one line.
 */
function makeRow(cols, values, { bold = false, fill = null, remarksFill = null, color = COLOURS.INK, merge = false } = {}) {
  const spans = new Map();
  if (merge) {
    const at = cols.findIndex((col) => col.key === 'description');
    let span = 1;
    while (at + span < cols.length && isEmpty(values[cols[at + span].key])) span++;
    spans.set(at, span);
    for (let i = at + 1; i < at + span; i++) spans.set(i, 0);
  }
  return row(cols.flatMap((col, index) => {
    const span = spans.has(index) ? spans.get(index) : 1;
    if (span === 0) return [];
    const value = values[col.key] ?? '';
    const options = {
      width: col.width,
      align: col.align,
      size: SIZE,
      bold,
      color,
      fill: col.key === 'remarks' && remarksFill ? remarksFill : fill,
      span,
    };
    // A list of strings prints one per line.
    const content = Array.isArray(value)
      ? value.map((line, index) => para(line, { size: index ? SIZE - 1 : SIZE, bold, color: index ? COLOURS.MUTED : color, align: col.align, after: 0 }))
      : value;
    return [cell(content, options)];
  }));
}

function bandRow(cols, label, fill = COLOURS.SOFT) {
  return row([cell(label, { span: cols.length, align: ALIGN.CENTER, bold: true, size: SIZE + 0.5, fill })]);
}

function headerBlock(payNote) {
  const note = payNote.note;
  // Two pairs to a line, so the header takes three lines, not five.
  const pair = (label, value, width) => [
    cell(label, { width: 11, borders: NO_BORDER, bold: true, size: 8.5, after: 0 }),
    cell(value || '', { width, borders: NO_BORDER, bold: true, size: 8.5, after: 0 }),
  ];
  const line = (left, right = null) => row(right
    ? [...pair(left[0], left[1], 51), ...pair(right[0], right[1], 27)]
    : [pair(left[0], left[1], 51)[0], cell(left[1] || '', { span: 3, borders: NO_BORDER, bold: true, size: 8.5, after: 0 })]);
  return [
    // No company name: Pay Notes are raised for several branches.
    para([text('PAY NOTE', { bold: true, size: 11 })], { align: ALIGN.CENTER, after: 4 }),
    table([
      line(['Vendor', note.vendor_name], ['Approval Note-', note.note_no]),
      line(['Goods', note.subject || note.item_description], ['Date of Prep.', dotDate(payNote.pay_note_date)]),
      line(['Pay Note No.', `${payNote.pay_note_no} · ${describe(payNote)}`]),
    ], { borders: NO_BORDER }),
    spacer(3),
  ];
}

function flags(payNote) {
  const blocks = [];
  // One line each: the heading in bold, the detail after it.
  const flag = (title, detail) => calloutBox([[text(`${title}  `, { bold: true }), text(detail || '')]], { tone: 'warn', boldFirst: false });
  if (payNote.kind === 'unscheduled') {
    blocks.push(flag('NOT IN THE APPROVED PAYMENT SCHEDULE', payNote.unscheduled_reason));
  }
  if (payNote.exceeds_approved) {
    blocks.push(flag('PURCHASES EXCEED THE APPROVED VALUE',
      `Approved ₹${money(payNote.summary.ledger.approved_gross)}; purchased to date ₹${money(payNote.summary.ledger.purchased_gross)}.`
        + (payNote.excess_ack_remark ? ` Accounts: ${payNote.excess_ack_remark}` : '')));
  }
  if (blocks.length) blocks.push(spacer(3));
  return blocks;
}

/** Approved lines, as the approval note priced them. */
function approvalRows(payNote, cols) {
  const tds = payNote.approved_deductions?.tds;
  const tdsRate = tds?.applicable ? num(tds.rate) : 0;
  const rows = [bandRow(cols, 'As per Approval')];
  let bill = 0; let gst = 0; let tdsTotal = 0;
  const taxableOf = (item) => round2((item.amount != null && item.amount !== '' ? num(item.amount) : num(item.quantity) * num(item.rate)) - num(item.discount_amount));
  const taxables = payNote.approved_items.map(taxableOf);
  const basic = round2(taxables.reduce((total, value) => total + value, 0));
  // The TDS Accounts approved (its base may be only part of the bill, as for
  // 194Q) spread over the lines by their share of the bill, so they add up.
  const approvedTds = tds?.applicable && tds.amount != null ? num(tds.amount) : null;
  let tdsRunningBill = 0; let tdsAllocated = 0;
  payNote.approved_items.forEach((item, index) => {
    const taxable = taxables[index];
    const rate = item.tax_verified && item.verified_gst_rate != null ? num(item.verified_gst_rate) : num(item.gst_rate);
    const itemGst = round2(taxable * rate / 100);
    let itemTds = round2(taxable * tdsRate / 100);
    if (approvedTds !== null) {
      tdsRunningBill = round2(tdsRunningBill + taxable);
      const cumulative = basic > 0 ? round2(approvedTds * tdsRunningBill / basic) : 0;
      itemTds = round2(cumulative - tdsAllocated);
      tdsAllocated = cumulative;
    }
    bill += taxable; gst += itemGst; tdsTotal += itemTds;
    rows.push(makeRow(cols, {
      sr: String(index + 1),
      description: item.description,
      quantity: qty(item.quantity),
      rate: amount(item.rate),
      bill: amount(taxable),
      gst: amount(itemGst),
      total: amount(taxable + itemGst),
      tds: amount(itemTds),
      net: amount(taxable + itemGst - itemTds),
    }));
  });
  const totals = payNote.approved_totals;
  rows.push(makeRow(cols, {
    description: 'Total Amount',
    bill: amount(bill),
    gst: amount(totals?.gstTotal ?? gst),
    total: amount(totals?.grandTotal ?? (bill + gst)),
    tds: amount(tds?.applicable ? tds.amount : tdsTotal),
    net: amount(payNote.approved_deductions?.netPayable ?? (bill + gst - tdsTotal)),
  }, { bold: true, merge: true }));
  return rows;
}

/**
 * One line's cells. A payment slab (an advance, or a release of held GST) is
 * an amount, not goods bought, so it has no quantity or rate.
 */
function lineValues(line, index, { slab = false } = {}) {
  const tdsLabel = num(line.tds_amount)
    ? [amount(line.tds_amount), `@${num(line.tds_rate)}%${line.tds_base != null ? ` on ${amount(line.tds_base)}` : ''}`]
    : '-';
  return {
    sr: String(index + 1),
    description: line.description,
    invoice_no: line.invoice_no || '',
    invoice_date: dotDate(line.invoice_date),
    quantity: slab ? '-' : qty(line.quantity),
    rate: slab ? '-' : amount(line.rate),
    bill: amount(line.bill_amount),
    gst: amount(line.gst_amount),
    total: amount(line.gross_amount),
    tds: tdsLabel,
    freight: amount(line.freight_amount),
    freight_gst: amount(line.freight_gst),
    freight_tds: amount(line.freight_tds),
    hold: amount(line.gst_on_hold),
    net: amount(line.net_payable),
  };
}

function remarkFor(other) {
  if (other.status === 'paid') return `Paid on ${dotDate(other.last_paid_on)}`;
  if (other.status === 'pending_payment') return num(other.paid_amount) ? 'Part paid' : 'Approved, to be paid';
  return 'In approval';
}

/**
 * The advance this note adjusts, split over the columns it was paid in: the
 * bill, freight and GST of the earlier advance Pay Notes, in the proportion
 * of their full value this note takes up. Null when there is no earlier
 * advance to split it by (the adjustment then shows against Net only).
 */
function advanceSplit(payNote) {
  const adjusted = num(payNote.advance_adjusted);
  if (!(adjusted > 0)) return null;
  const advances = payNote.summary.pay_notes.filter((p) => p.is_advance && p.id !== payNote.id
    && !['cancelled', 'rejected'].includes(p.status) && Number(p.seq) < Number(payNote.seq));
  const gross = advances.reduce((total, p) => total + num(p.gross_total), 0);
  if (!(gross > 0)) return null;
  const share = Math.min(1, adjusted / gross);
  const bill = round2(advances.reduce((total, p) => total + num(p.bill_total), 0) * share);
  const freight = round2(advances.reduce((total, p) => total + num(p.freight_total), 0) * share);
  return { bill, freight, gst: round2(adjusted - bill - freight), total: adjusted };
}

/** Earlier payments as one row each, then this note's lines in full. */
function actualRows(payNote, cols) {
  const rows = [bandRow(cols, 'As per Actual Purchase')];
  const counted = payNote.summary.pay_notes
    .filter((p) => !['cancelled', 'rejected'].includes(p.status) && Number(p.seq) <= Number(payNote.seq));

  counted.forEach((other, index) => {
    const letter = LETTERS[index] || String(index + 1);
    if (other.id !== payNote.id) {
      rows.push(makeRow(cols, {
        sr: letter,
        description: `${other.pay_note_no.split('/').pop()} · ${describe(other)}`,
        bill: amount(other.bill_total),
        gst: amount(other.gst_total),
        total: amount(other.gross_total),
        tds: amount(other.tds_total),
        freight: amount(other.freight_total),
        hold: amount(other.gst_on_hold_total),
        ld: amount(other.ld_amount),
        net: amount(other.amount_payable),
        paid: amount(other.paid_amount),
        remarks: remarkFor(other),
      }, { bold: true, merge: true }));
      return;
    }

    rows.push(makeRow(cols, { sr: letter, description: `${payNote.pay_note_no.split('/').pop()} · ${describe(payNote)}` }, { bold: true, merge: true }));
    const slab = Boolean(payNote.is_advance) || payNote.kind === 'gst_release';
    payNote.items.forEach((line, lineIndex) => rows.push(makeRow(cols, lineValues(line, lineIndex, { slab }))));
    // What the advance already paid comes off every column, so the row below
    // shows only what this note still pays for.
    const split = advanceSplit(payNote);
    const less = (value) => (num(value) > 0 ? `(${amount(value)})` : '');
    if (num(payNote.advance_adjusted) > 0) {
      rows.push(makeRow(cols, {
        description: 'Less: Advance already paid, adjusted at its full value (TDS on it was deducted when it was paid)',
        bill: split ? less(split.bill) : '',
        gst: split ? less(split.gst) : '',
        total: split ? less(split.total) : '',
        freight: split ? less(split.freight) : '',
        net: `(${amount(payNote.advance_adjusted)})`,
      }, { merge: true }));
    }
    const lessAdvance = (value, part) => amount(split ? round2(num(value) - part) : value);
    if (num(payNote.ld_amount) > 0) {
      rows.push(makeRow(cols, {
        description: `Less: Liquidated damages (LD) — ${ldWorking(payNote)}`,
        ld: `(${amount(payNote.ld_amount)})`,
        remarks: 'LD deducted',
      }, { merge: true }));
    }
    rows.push(makeRow(cols, {
      description: 'Amount to be paid with this note',
      bill: lessAdvance(payNote.bill_total, split?.bill),
      gst: lessAdvance(payNote.gst_total, split?.gst),
      total: lessAdvance(payNote.gross_total, split?.total),
      tds: amount(payNote.tds_total),
      freight: lessAdvance(payNote.freight_total, split?.freight),
      hold: amount(payNote.gst_on_hold_total),
      ld: amount(payNote.ld_amount),
      net: amount(payNote.amount_payable),
      paid: num(payNote.paid_amount) ? amount(payNote.paid_amount) : '',
      remarks: payNote.status === 'paid' ? `Paid on ${dotDate(payNote.payments.at(-1)?.paid_on)}` : 'To be paid with this note',
    }, { bold: true, remarksFill: THIS_NOTE, merge: true }));
  });

  // What is left once this note is paid.
  const ledger = payNote.summary.ledger;
  const thisOutstanding = round2(num(payNote.amount_payable) - num(payNote.paid_amount));
  const laterInFlight = round2(ledger.in_flight - (payNote.status === 'paid' ? 0 : thisOutstanding));
  const after = round2(Math.max(0, ledger.balance - thisOutstanding - Math.max(0, laterInFlight)));
  rows.push(makeRow(cols, {
    description: 'Balance to be Paid',
    hold: amount(ledger.gst_hold_outstanding),
    net: amount(after),
    remarks: ledger.gst_hold_outstanding > 0 ? 'Incl. GST on hold' : '',
  }, { bold: true, merge: true }));
  return rows;
}

/** "15 days late: 1.5% on Rs. 10,00,000" */
function ldWorking(payNote) {
  const late = payNote.ld_days_late == null ? '' : `${payNote.ld_days_late} days late`;
  const dates = '';
  const rate = payNote.ld_rate != null ? `: ${num(payNote.ld_rate)}% on Rs. ${money(payNote.ld_base)}` : '';
  const typed = Math.abs(num(payNote.ld_amount) - round2(num(payNote.ld_base) * num(payNote.ld_rate) / 100)) > 0.005 ? ', as revised' : '';
  return `${late}${dates}${rate}${typed}`;
}

function signatures(payNote) {
  const label = {
    check: 'Checked By', accounts: 'Checked By (Accounts)', verify: 'Checked By',
    approve_md: 'Approved By', approve_chairman: 'Approved By',
  };
  const slots = [{ role: 'Prepared By', name: payNote.prepared_by_name || payNote.preparer_name, at: payNote.submitted_at, decision: payNote.submitted_at ? 'submitted' : null }];
  for (const step of payNote.steps) {
    const name = step.step_type === 'accounts' && payNote.accounts_signer_name ? payNote.accounts_signer_name
      : step.step_type === 'approve_md' ? (step.assignee_name || 'M.D. Sir')
        : step.step_type === 'approve_chairman' ? (step.assignee_name || 'Hon. Chairman Sir')
          : step.assignee_name || '';
    slots.push({ role: label[step.step_type] || 'Checked By', name, at: step.decided_at, decision: step.decision });
  }
  const width = Math.floor(100 / slots.length);
  return [
    spacer(2),
    table([
      row(slots.map((slot) => cell([
        para(slot.role, { bold: true, size: 8, align: ALIGN.CENTER, after: 8 }),
        para(slot.name || '', { size: 8, align: ALIGN.CENTER, after: 1 }),
        para(slot.decision === 'approved' ? `Approved ${stamp(slot.at)}`
          : slot.decision === 'submitted' ? `Submitted ${stamp(slot.at)}` : '',
        { size: 6.5, color: COLOURS.GOOD, align: ALIGN.CENTER }),
      ], { width, borders: NO_BORDER }))),
    ], { borders: NO_BORDER }),
  ];
}

function footer(payNote) {
  const payable = round2(num(payNote.amount_payable));
  const blocks = [
    spacer(4),
    para([
      text('Amount to be paid with this note in words ', { bold: true, size: 8.5 }),
      text(`Rs. ${money(payable, { decimals: payable % 1 ? 2 : 0 })} (${amountInWords(payable)})`, { bold: true, size: 8.5 }),
    ], { after: 4 }),
  ];
  const notes = [];
  if (payNote.variance_explanation) notes.push(['Variance from approval: ', payNote.variance_explanation]);
  if (payNote.remarks) notes.push(['Remarks: ', payNote.remarks]);
  if (payNote.accounts_remark) notes.push(['Accounts: ', payNote.accounts_remark]);
  // Payment runs on the soft copy of the invoice; the original follows.
  if (!payNote.is_advance && payNote.kind !== 'gst_release') {
    notes.push(['Original invoice: ', payNote.hard_copy_received_on
      ? `received on ${dotDate(payNote.hard_copy_received_on)}${payNote.hard_copy_received_name ? `, recorded by ${payNote.hard_copy_received_name}` : ''}.${payNote.hard_copy_remark ? ` ${payNote.hard_copy_remark}` : ''}`
      : 'awaited (paid on the soft copy).']);
  }
  if (payNote.ld_required) {
    // The working is in the table; here only the terms and anything unusual.
    const none = num(payNote.ld_amount) > 0 ? '' : payNote.ld_days_late === 0 ? ' Delivered on time: no LD.' : ' No LD deducted.';
    const dates = payNote.ld_due_date ? ` Due ${dotDate(payNote.ld_due_date)}, delivered ${dotDate(payNote.ld_delivery_date)}.` : '';
    notes.push(['LD terms: ', `${ldTermsText(payNote.note)}${dates}${none}${payNote.ld_remark ? ` ${payNote.ld_remark}` : ''}`]);
  }
  for (const [label, value] of notes) {
    blocks.push(para([text(label, { bold: true, size: 8 }), text(value, { size: 8 })], { after: 2 }));
  }
  return blocks;
}

/** What happened after signing: approval remarks and the payments made. */
function records(payNote) {
  const blocks = [spacer(2)];
  const comments = payNote.workflow_comments || [];
  if (comments.length) {
    blocks.push(para('Approval remarks', { bold: true, size: 8, before: 3, after: 1 }));
    comments.forEach((c, index) => blocks.push(para(`${index + 1}. ${c.actor_name}: ${c.comment}`, { size: 7.5, after: 1 })));
  }
  if (payNote.payments?.length) {
    blocks.push(para('Payment details', { bold: true, size: 8, before: 3, after: 1 }));
    for (const p of payNote.payments) {
      blocks.push(para(`Rs. ${money(p.amount)} paid on ${dotDate(p.paid_on)} from ${p.paid_from_company}, A/c ${p.paid_from_account} by ${p.payment_mode}${p.utr_reference ? `, UTR ${p.utr_reference}` : ''}.`, { size: 7.5, after: 1 }));
    }
  }
  return blocks;
}

export function buildPayNoteBlocks(payNote) {
  const withFreight = [...payNote.items, ...payNote.summary.pay_notes].some((x) => num(x.freight_amount ?? x.freight_total) > 0);
  const withLd = Boolean(payNote.note?.ld_applicable) || [payNote, ...payNote.summary.pay_notes].some((x) => num(x.ld_amount) > 0);
  const cols = columns(withFreight, withLd);
  const head = row(cols.map((col) => headCell(col.label, { width: col.width, size: 7, align: ALIGN.CENTER })), { header: true });
  return [
    ...headerBlock(payNote),
    ...flags(payNote),
    table([head, ...approvalRows(payNote, cols), ...actualRows(payNote, cols)], { borders: GRID }),
    ...footer(payNote),
    ...signatures(payNote),
    ...records(payNote),
  ];
}

export function buildPayNoteSection(payNote) {
  return { orientation: 'landscape', margins: { ...LANDSCAPE_MARGINS, top: 24, bottom: 32 }, blocks: buildPayNoteBlocks(payNote), payNote };
}

export function payNoteDecorator() {
  return (doc, { section, pageNumber, totalPages, width, height, text: write }) => {
    const label = section.payNote ? section.payNote.pay_note_no : '';
    write(`${label} · Page ${pageNumber} of ${totalPages}`, width / 2, height - 20, { size: 7, align: 'center' });
  };
}

export async function generatePayNotePdf(payNote) {
  const { pdf } = await renderPdf({
    sections: [buildPayNoteSection(payNote)],
    decorate: payNoteDecorator(),
    info: { Title: `Pay Note ${payNote.pay_note_no}`, Subject: payNote.note?.subject || '' },
  });
  return pdf;
}

export function payNoteFilename(payNote) {
  const vendor = payNote.note?.vendor_name;
  return [
    'Pay-Note',
    String(payNote.pay_note_no || payNote.id).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    vendor ? slugify(vendor).slice(0, 40) : null,
  ].filter(Boolean).join('_') + '.pdf';
}

export { KIND_LABEL };

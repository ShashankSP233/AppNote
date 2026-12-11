// The approval note front page, in the house format.
//
// The front page carries a SUMMARY of the comparison only. The full
// comparative statement is Annexure B.

import {
  para, text, spacer, bullet, cell, headCell, moneyCell, table, row,
  labelledBox, calloutBox, themed, ALIGN, BOX, GRID, NO_BORDER, COLOURS,
} from './helpers.js';
import { money, qty, amountInWords, formatDate, num } from '../domain.js';
import { ldTermsText } from '../paynote-calc.js';

const COMPANY = process.env.COMPANY_NAME || 'Dharti Dredging & Infrastructure Limited';

function titleBlock(note) {
  const children = [];

  // Date left, serial right, on one line.
  children.push(table([
    row([
      cell([para([text('Date: ', { size: 10, bold: true }), text(formatDate(note.note_date), { size: 10 })], { after: 0 })], {
        width: 50, borders: NO_BORDER,
      }),
      cell([para([text('Sr. No.: ', { size: 10, bold: true }), text(note.note_no || '________', { size: 10 })], {
        align: ALIGN.RIGHT, after: 0,
      })], { width: 50, borders: NO_BORDER }),
    ]),
  ], { borders: NO_BORDER }));

  children.push(para(`Status – ${note.status_label || 'Live'}`, { size: 9.5, bold: true, align: ALIGN.RIGHT, after: 5 }));

  children.push(table([row([cell('APPROVAL NOTE', {
    width: 100, align: ALIGN.CENTER, bold: true, size: 13, color: COLOURS.ACCENT, borders: BOX,
  })])], { borders: BOX }));
  children.push(spacer(4));

  const field = (label, value) => {
    children.push(labelledBox(label, value));
    children.push(spacer(3));
  };

  const preparer = `${note.prepared_by_name || note.preparer_name || ''}${note.prepared_by_desig || note.preparer_designation ? ` (${note.prepared_by_desig || note.preparer_designation})` : ''}`;
  field('To', 'Hon. Chairman Sir, Managing Director Sir');
  field('From', preparer);
  field('Subject', note.subject);
  field('Project Name', note.project_name);
  field('Item Description', note.item_description);

  return children;
}

/** A compact front-page view; the full comparison remains in Annexure B. */
function comparisonSummaryBlock(note) {
  // Headings take their colour from how many vendors actually quoted.
  const { headCell } = themed(note);
  const summary = note.comparison_summary;
  const children = [];

  children.push(spacer(4));
  children.push(para('Quotation comparison', { bold: true, size: 11, after: 3 }));

  if (!summary || !summary.rows.length) {
    children.push(para('No quotation has been recorded on this note.', { size: 9.5, italic: true, color: COLOURS.WARN }));
    return children;
  }

  // Vendors side by side, one column each (lowest price first), as in the
  // comparative statement; the particulars run down the left.
  const vendors = summary.rows;
  const labelWidth = 22;
  const vendorWidth = (100 - labelWidth) / vendors.length;
  const rows = [row([
    headCell('Particulars', { width: labelWidth, align: ALIGN.LEFT }),
    ...vendors.map((entry) => headCell(entry.vendor_name, { width: vendorWidth })),
  ], { header: true })];

  const line = (label, valueOf, options = {}) => rows.push(row([
    cell(label, { align: ALIGN.LEFT, bold: true }),
    ...vendors.map((entry) => cell(valueOf(entry), {
      align: options.align || ALIGN.CENTER,
      bold: entry.is_selected,
      ...(options.colour ? { color: options.colour(entry) } : {}),
    })),
  ]));
  line('Landed price (₹)', (entry) => (entry.landed === null ? '—' : money(entry.landed)), { align: ALIGN.RIGHT });
  line('Price rank', (entry) => (entry.landed === null || !entry.price_rank ? '—' : `L${entry.price_rank}`));
  line('Selection', (entry) => (entry.is_selected ? 'Selected' : '—'), {
    colour: (entry) => (entry.is_selected ? COLOURS.GOOD : COLOURS.INK),
  });

  children.push(table(rows, { borders: GRID }));
  children.push(para('Detailed comparison is in Annexure B.', {
    size: 8.5, italic: true, color: COLOURS.MUTED, before: 2, after: 3,
  }));

  return children;
}

/** The selected vendor and the reason — both required on the front page. */
function selectionBlock(note) {
  const children = [];
  const selected = note.selected_quotation;

  if (!selected) {
    children.push(para('Reason for selection: No vendor has been selected yet.', { size: 10, color: COLOURS.WARN }));
    return children;
  }

  children.push(para([
    text('Reason for selection: ', { bold: true, size: 10 }),
    text(note.selection_reason || '', { size: 10 }),
  ], { before: 3, after: 4 }));

  return children;
}

/** The priced schedule, with GST split by rate and by place of supply. */
function costTable(note) {
  // Headings take their colour from how many vendors actually quoted.
  const { headCell, band } = themed(note);
  const children = [];
  const totals = note.totals;

  children.push(para('Items', { bold: true, size: 11, before: 6, after: 3 }));

  const rows = [
    row([
      headCell('Sr. No.', { width: 7 }),
      headCell('Description', { width: 41, align: ALIGN.LEFT }),
      headCell('Qty', { width: 9 }),
      headCell('Units', { width: 9 }),
      headCell('Price', { width: 16 }),
      headCell('Amount', { width: 18 }),
    ], { header: true }),
  ];

  if (!note.items.length) {
    rows.push(row([cell('No priced lines have been entered.', {
      span: 6, align: ALIGN.CENTER, italic: true, color: COLOURS.WARN,
    })]));
  }

  note.items.forEach((item, index) => {
    const amount = item.amount !== null && item.amount !== undefined
      ? num(item.amount) : num(item.quantity) * num(item.rate);

    const descriptionRuns = [text(item.description, { size: 9.5 })];
    if (item.specification) {
      descriptionRuns.push(text(`\n${item.specification}`, { size: 8.5, color: COLOURS.MUTED, break: 1 }));
    }
    // Where accounts corrected the rate, say so on the line.
    if (item.tax_verified && item.verified_gst_rate !== null
      && num(item.verified_gst_rate) !== num(item.gst_rate)) {
      descriptionRuns.push(text(
        `\nGST corrected by accounts: ${num(item.gst_rate)}% → ${num(item.verified_gst_rate)}%`,
        { size: 8, color: COLOURS.WARN, break: 1 },
      ));
    }

    rows.push(row([
      cell(String(item.line_no ?? index + 1), { align: ALIGN.CENTER }),
      cell([para(descriptionRuns, { after: 0 })], { align: ALIGN.LEFT }),
      cell(qty(item.quantity), { align: ALIGN.CENTER }),
      cell(item.unit || 'Nos', { align: ALIGN.CENTER }),
      moneyCell(money(item.rate)),
      moneyCell(money(amount)),
    ]));
  });

  // Totals
  rows.push(row([
    cell('TOTAL', { span: 5, align: ALIGN.RIGHT, bold: true, fill: COLOURS.SOFT }),
    moneyCell(money(totals.basic), { bold: true, fill: COLOURS.SOFT }),
  ]));

  for (const group of totals.breakdown) {
    if (group.total === 0 && totals.breakdown.length > 1) continue;
    if (group.interState) {
      rows.push(row([
        cell(`IGST @ ${num(group.rate)}%`, { span: 5, align: ALIGN.RIGHT }),
        moneyCell(money(group.igst)),
      ]));
    } else {
      rows.push(row([
        cell(`CGST @ ${num(group.rate) / 2}%`, { span: 5, align: ALIGN.RIGHT }),
        moneyCell(money(group.cgst)),
      ]));
      rows.push(row([
        cell(`SGST @ ${num(group.rate) / 2}%`, { span: 5, align: ALIGN.RIGHT }),
        moneyCell(money(group.sgst)),
      ]));
    }
  }

  if (totals.rounding) {
    rows.push(row([
      cell('Round off', { span: 5, align: ALIGN.RIGHT }),
      moneyCell(`${totals.rounding > 0 ? '+' : '−'}${money(Math.abs(totals.rounding))}`),
    ]));
  }

  rows.push(row([
    cell('Grand Total', { span: 5, align: ALIGN.RIGHT, bold: true, fill: band }),
    moneyCell(money(totals.grandTotal, { decimals: 0 }), { bold: true, fill: band }),
  ]));

  const deductions = note.deductions;
  if (deductions.tds.applicable) {
    rows.push(row([
      cell(`Less: TDS — ${deductions.tds.section || 'Section not specified'} @ ${num(deductions.tds.rate)}% on ₹${money(deductions.tds.base)}`, { span: 5, align: ALIGN.RIGHT }),
      moneyCell(`(${money(deductions.tds.amount)})`, { color: COLOURS.WARN }),
    ]));
  }
  if (deductions.tcs.applicable) {
    rows.push(row([
      cell(`Add: TCS — ${deductions.tcs.section || 'Section not specified'} @ ${num(deductions.tcs.rate)}% on ₹${money(deductions.tcs.base)}`, { span: 5, align: ALIGN.RIGHT }),
      moneyCell(money(deductions.tcs.amount)),
    ]));
  }
  if (deductions.tds.applicable || deductions.tcs.applicable) {
    rows.push(row([
      cell('Net amount payable to the vendor', { span: 5, align: ALIGN.RIGHT, bold: true, fill: band }),
      moneyCell(money(deductions.netPayable), { bold: true, fill: band }),
    ]));
  }

  children.push(table(rows, { borders: GRID }));

  children.push(para([
    text('Amount in words: ', { bold: true, size: 10 }),
    text(amountInWords(totals.grandTotal), { size: 10 }),
  ], { before: 4, after: 4 }));
  if (deductions.tds.applicable || deductions.tcs.applicable) {
    children.push(para([
      text('Net payable in words: ', { bold: true, size: 9.5 }),
      text(amountInWords(deductions.netPayable), { size: 9.5 }),
    ], { before: 1, after: 4 }));
  }

  return children;
}

/** The commercial bullets. */
function termsBlock(note) {
  const children = [];

  children.push(para('Terms', { bold: true, size: 11, before: 6, after: 3 }));

  const scheduleRows = note.schedule?.rows || [];
  if (scheduleRows.length) {
    children.push(para('Payment Schedule Summary', { bold: true, size: 10, before: 2, after: 2 }));
    for (const milestone of scheduleRows) {
      const basis = milestone.basis === 'basic' ? 'Basic'
        : milestone.basis === 'gst' ? 'GST'
          : milestone.basis === 'balance_gst' ? 'Balance + GST' : 'Gross';
      const share = milestone.percent !== null && milestone.percent !== undefined
        ? ` (${num(milestone.percent)}% of ${basis})` : '';
      const trigger = milestone.trigger_event ? ` — ${milestone.trigger_event}` : '';
      const due = milestone.due_date
        ? `, due ${formatDate(milestone.due_date)}`
        : milestone.due_offset_days !== null && milestone.due_offset_days !== undefined
          ? `, due in ${num(milestone.due_offset_days)} days` : '';
      children.push(bullet(
        `${milestone.milestone || `Milestone ${milestone.line_no}`}${share}${trigger}${due}: Gross ₹${money(milestone.grossAmount ?? milestone.amount)}; TDS −₹${money(milestone.tdsAmount || 0)}; TCS +₹${money(milestone.tcsAmount || 0)}; net payment ₹${money(milestone.amount)}.`,
      ));
    }
    children.push(bullet('The detailed payment schedule is at Annexure C.'));
  }

  children.push(bullet(`Mode of Payment : ${note.mode_of_payment || 'NEFT/RTGS'}`));
  children.push(bullet(`Payment to be paid by M/s ${COMPANY}.`));
  if (note.transport_charges) children.push(bullet(`Transportation Charges: ${note.transport_charges}`));
  if (note.payment_terms) children.push(bullet(`Payment Terms: ${note.payment_terms}`));
  if (note.delivery_terms) children.push(bullet(`Delivery/Dispatch: ${note.delivery_terms}`));
  children.push(bullet(`Liquidated damages (LD): ${ldTermsText(note)}`));
  if (note.accounts?.gst_hold) {
    children.push(bullet(`GST on hold: GST of Rs. ${money(note.totals?.gstTotal)} is held from the invoice payment and released separately${note.accounts.gst_hold_remark ? ` (${note.accounts.gst_hold_remark})` : ''}.`));
  }
  return children;
}

function workflowTimestamp(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const datePart = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
  }).format(date);
  const timePart = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(date);
  return `${datePart} ${timePart} IST`;
}

/** Signature strip, four to a row, with approval timestamps or manual lines. */
function signatureBlock(note) {
  const children = [];

  const stageLabel = {
    check: 'Checked by', accounts: 'Accounts verified by', verify: 'Verified by',
    approve_md: 'Approved by Managing Director Sir', approve_chairman: 'Approved by Chairman Sir',
    approve: 'Approved by',
  };

  const slots = [{
    role: 'Prepared by',
    name: note.prepared_by_name || note.preparer_name || '',
    decision: note.submitted_at ? 'submitted' : 'pending',
    at: note.submitted_at,
  }];

  for (const step of note.steps) {
    const assignee = step.step_type === 'accounts' && note.accounts?.workflow_reviewer_name
      ? note.accounts.workflow_reviewer_name
      : step.assignee_name || step.assignee_full_name || '';
    slots.push({
      role: stageLabel[step.step_type] || step.step_type,
      // An administrator who approved in place of the assignee signs here.
      name: step.override_by_name || assignee,
      overrideFor: step.override_by_name ? assignee : null,
      decision: step.decision,
      at: step.decided_at,
    });
  }

  if (note.steps.length === 0) {
    slots.push(
      { role: 'Checked by', name: '' },
      { role: 'Accounts verified by', name: '' },
      { role: 'Verified by', name: '' },
      { role: 'Approved by Managing Director Sir', name: 'Managing Director Sir' },
      { role: 'Approved by Chairman Sir', name: 'Hon. Chairman Sir' },
    );
  }

  children.push(spacer(10));

  for (let i = 0; i < slots.length; i += 4) {
    const group = slots.slice(i, i + 4);
    while (group.length < 4) group.push(null);

    children.push(table([
      row(group.map((slot) => cell(
        slot ? [para(slot.role, { bold: true, size: 9, after: 14 })] : [para('', { after: 14 })],
        { width: 25, borders: NO_BORDER, align: ALIGN.LEFT },
      ))),
      row(group.map((slot) => {
        if (!slot) return cell('', { width: 25, borders: NO_BORDER });
        const runs = [text(slot.name || 'Name: __________________', { size: 9 })];
        if (slot.decision === 'approved' && slot.overrideFor !== null && slot.overrideFor !== undefined) {
          runs.push(text(`\nAdmin override${slot.overrideFor ? ` for ${slot.overrideFor}` : ''}: ${workflowTimestamp(slot.at)}`, { size: 7.5, color: COLOURS.GOOD, break: 1 }));
        } else if (slot.decision === 'approved') {
          runs.push(text(`\nApproved: ${workflowTimestamp(slot.at)}`, { size: 7.5, color: COLOURS.GOOD, break: 1 }));
        } else if (slot.decision === 'rejected' || slot.decision === 'on_hold') {
          const label = slot.decision === 'rejected' ? 'Rejected' : 'On hold';
          runs.push(text(`\n${label}: ${workflowTimestamp(slot.at)}`, { size: 7.5, color: COLOURS.MUTED, break: 1 }));
        } else if (slot.decision === 'submitted') {
          runs.push(text(`\nSubmitted: ${workflowTimestamp(slot.at)}`, { size: 7.5, color: COLOURS.MUTED, break: 1 }));
        } else {
          runs.push(text('\nSignature: __________________', { size: 7.5, color: COLOURS.MUTED, break: 1 }));
        }
        return cell([para(runs, { after: 4 })], { width: 25, borders: NO_BORDER, align: ALIGN.LEFT });
      })),
    ], { borders: NO_BORDER }));

    children.push(spacer(6));
  }

  return children;
}

/** Workflow remarks are printed as numbered notes below the signature strip. */
function workflowCommentsBlock(note) {
  const stageLabel = {
    accounts: 'Accounts', check: 'Checker', verify: 'Verification', approve: 'Approvers',
    approve_md: 'Managing Director', approve_chairman: 'Chairman',
  };
  const workflowComments = note.workflow_comments?.length
    ? note.workflow_comments
    : (note.steps || []).filter((step) => String(step.comments || '').trim()).map((step) => ({
      stage_type: step.step_type,
      actor_name: step.assignee_name || step.assignee_full_name || 'Reviewer',
      decision: step.decision,
      comment: step.comments,
      created_at: step.decided_at,
    }));
  const editComments = (note.edit_requests || []).map((request) => ({
    stage_type: request.stage_type,
    actor_name: `${request.requested_by_name} (${request.requested_by_role})`,
    decision: 'edits requested',
    comment: request.request_text,
    created_at: request.requested_at,
  }));
  const comments = [...workflowComments, ...editComments]
    .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
  if (!comments.length) return [];

  const children = [spacer(3), para('Workflow comments', { bold: true, size: 9.5, before: 2, after: 2 })];
  comments.forEach((step, index) => {
    const actor = step.actor_name || 'Reviewer';
    const stamp = workflowTimestamp(step.created_at);
    const outcome = step.decision ? `, ${step.decision}` : '';
    const lead = `${index + 1}. ${stageLabel[step.stage_type] || step.stage_type} — ${actor}${outcome}${stamp ? ` (${stamp})` : ''}: `;
    children.push(para([text(lead, { bold: true, size: 8.5 }), text(String(step.comment).trim(), { size: 8.5 })], { after: 2 }));
  });
  return children;
}

export function buildFrontPage(note, { annexureIndex = [] } = {}) {
  const children = [];

  children.push(...titleBlock(note));
  children.push(...comparisonSummaryBlock(note));
  children.push(...selectionBlock(note));
  children.push(...costTable(note));
  children.push(...termsBlock(note));
  // Receipt verification belongs in the later AppNote paynote workflow.
  children.push(...signatureBlock(note));
  children.push(...workflowCommentsBlock(note));

  // The enclosure list, naming every annexure by its letter.
  if (annexureIndex.length) {
    children.push(para([
      text('Encl: ', { bold: true, size: 9.5 }),
      text(annexureIndex.map((a) => `${a.letter} — ${a.title}`).join('; '), { size: 9.5 }),
    ], { before: 4 }));
  } else {
    children.push(para('Encl:. Quotations Enclosed.', { bold: true, size: 9.5, before: 4 }));
  }

  return children;
}

function auditValue(value) {
  if (value === null || value === undefined || value === '') return '(blank)';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function editHistoryAppendix(note, letter = null) {
  const entries = note.edit_history || [];
  if (!entries.length) return [];
  const children = [
    para(`Appendix ${letter ? `${letter} — ` : ''}Change history`, { bold: true, size: 14, pageBreakBefore: true, after: 4 }),
    para('Recorded edits made while preparing or reviewing this approval note. Each entry shows the saved value before and after the change.',
      { size: 8.5, color: COLOURS.MUTED, after: 8 }),
  ];
  for (const entry of entries) {
    const timestamp = workflowTimestamp(entry.created_at);
    children.push(para(`${entry.user_name || 'System'} · ${timestamp} · ${(entry.action || 'edit').replaceAll('_', ' ')}`,
      { bold: true, size: 9, before: 5, after: 2 }));
    for (const change of entry.detail?.changes || []) {
      children.push(para([
        text(`${String(change.field || 'Field').replaceAll('_', ' ')}: `, { bold: true, size: 8 }),
        text(`${auditValue(change.before)} → ${auditValue(change.after)}`, { size: 8 }),
      ], { after: 2 }));
    }
  }
  return children;
}

export default buildFrontPage;

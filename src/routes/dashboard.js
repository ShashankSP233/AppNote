/**
 * The dashboard: what is open, what is waiting on the signed-in person, and a
 * few figures chosen for their role. One request, so the page loads at once.
 */
import express from 'express';
import { many, one } from '../db.js';
import { wrap, requireAuth } from '../middleware.js';
import { num, round2 } from '../domain.js';
import { noteTotals } from '../tax.js';
import { userHasOpenWorkflowStep, activeWorkflowStages } from '../workflow-permissions.js';
import { payNoteInbox } from './paynotes.js';

const router = express.Router();
router.use(requireAuth);

const STAGE_LABEL = {
  check: 'Checker', accounts: 'Accounts', verify: 'Verification', approve: 'Approvers',
  approve_md: 'Managing Director', approve_chairman: 'Chairman',
};
const STAGE_ORDER = ['check', 'accounts', 'verify', 'approve', 'approve_md', 'approve_chairman'];
const ROLE_LABEL = { checker: 'a checker', accounts: 'Accounts', verifier: 'a verifier', approver: 'an approver' };
const ROLE_BY_STAGE = {
  check: 'checker', accounts: 'accounts', verify: 'verifier', approve: 'approver',
  approve_md: 'approver', approve_chairman: 'approver',
};

/** Notes in approval, plus drafts and returned notes, which only their preparer sees here. */
const OPEN = ['pending_check', 'pending_verify', 'pending_accounts', 'pending_approval', 'on_hold'];
const PREPARER_ONLY = ['draft', 'rejected'];
const OPEN_PAY = ['pending_check', 'pending_verify', 'pending_approval', 'on_hold', 'pending_payment'];

const DAY = 24 * 60 * 60 * 1000;
const daysSince = (value) => (value ? Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / DAY)) : null);
const latest = (...values) => values.filter(Boolean).map((v) => new Date(v)).sort((a, b) => b - a)[0] || null;

/**
 * Where a document sits in its workflow: the stages open now, who holds them,
 * and since when. The clock starts when the earlier stage finished (or the
 * note was submitted), so a parallel stage keeps its own full wait.
 */
function position(doc, steps) {
  const pending = steps.filter((s) => s.decision === 'pending');
  const order = pending.length ? Math.min(...pending.map((s) => Number(s.step_order))) : null;
  const current = order === null ? [] : pending.filter((s) => Number(s.step_order) === order)
    .sort((a, b) => STAGE_ORDER.indexOf(a.step_type) - STAGE_ORDER.indexOf(b.step_type));
  const earlier = steps.filter((s) => order !== null && Number(s.step_order) < order && s.decided_at);
  const since = latest(
    ...earlier.map((s) => s.decided_at),
    ...current.map((s) => s.created_at),
    doc.submitted_at,
  );
  const types = [...new Set(current.map((s) => s.step_type))]
    .sort((a, b) => STAGE_ORDER.indexOf(a) - STAGE_ORDER.indexOf(b));
  return {
    current,
    since,
    stage: types.map((type) => STAGE_LABEL[type] || type).join(' & '),
    holders: current.map((s) => s.assignee_name || `any ${ROLE_LABEL[ROLE_BY_STAGE[s.step_type]] || 'reviewer'}`),
  };
}

const YOUR_PART = {
  check: 'Your check', accounts: 'Your accounts review', verify: 'Your verification',
  approve: 'Your approval', approve_md: 'Your approval', approve_chairman: 'Your approval',
};
/** The part of the open stage that is the user's own: "Your check", not the whole stage. */
function yourPart(current, user) {
  const own = current.find((s) => Number(s.assignee_id) === Number(user.id))
    || current.find((s) => ROLE_BY_STAGE[s.step_type] === user.role && s.assignee_id == null)
    || current[0];
  return YOUR_PART[own?.step_type] || 'Your review';
}

const groupBy = (rows, key) => rows.reduce((map, row) => {
  const id = Number(row[key]);
  if (!map.has(id)) map.set(id, []);
  map.get(id).push(row);
  return map;
}, new Map());

/** Grand totals for a set of notes, as the note screen shows them. */
async function grandTotals(ids) {
  if (!ids.length) return new Map();
  const items = groupBy(await many('SELECT * FROM note_items WHERE note_id = ANY($1::int[])', [ids]), 'note_id');
  return new Map(ids.map((id) => [Number(id), round2(noteTotals(items.get(Number(id)) || []).grandTotal)]));
}

async function openNotes(user) {
  const rows = await many(
    `SELECT n.id, n.note_no, n.note_date, n.subject, n.status, n.prepared_by, n.submitted_at, n.created_at, n.updated_at,
            u.full_name AS preparer_name, sel.vendor_name AS selected_vendor,
            COALESCE(n.source_requisition_snapshot->>'project_name', p.name) AS project_name,
            er.requested_at AS edit_requested_at, er.requested_by_name AS edit_requested_by
       FROM approval_notes n
       LEFT JOIN users u ON u.id = n.prepared_by
       LEFT JOIN projects p ON p.id = n.project_id
       LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
       LEFT JOIN LATERAL (SELECT requested_at, requested_by_name FROM note_edit_requests r
                           WHERE r.note_id = n.id AND r.status = 'pending'
                           ORDER BY requested_at DESC LIMIT 1) er ON TRUE
      WHERE n.status = ANY($1::text[]) OR (n.status = ANY($2::text[]) AND n.prepared_by = $3)
      ORDER BY n.updated_at DESC`,
    [OPEN, PREPARER_ONLY, user.id],
  );
  const ids = rows.map((r) => Number(r.id));
  const steps = ids.length
    ? groupBy(await many('SELECT * FROM workflow_steps WHERE note_id = ANY($1::int[]) ORDER BY step_order, id', [ids]), 'note_id')
    : new Map();
  const totals = await grandTotals(ids);

  return rows.map((row) => {
    const noteSteps = steps.get(Number(row.id)) || [];
    const mine = Number(row.prepared_by) === Number(user.id);
    const pos = position(row, noteSteps);
    let stage = pos.stage;
    let holders = pos.holders;
    let since = pos.since;
    let action = null;
    if (row.edit_requested_at) {
      stage = 'Returned for edits';
      holders = [row.preparer_name || 'the preparer'];
      since = row.edit_requested_at;
      if (mine) action = 'Make the requested edits';
    } else if (row.status === 'draft') {
      stage = 'Draft';
      holders = [row.preparer_name || 'the preparer'];
      since = row.updated_at;
      if (mine) action = 'Finish and submit';
    } else if (['on_hold', 'rejected'].includes(row.status)) {
      stage = row.status === 'on_hold' ? 'On hold' : 'Rejected';
      const decided = noteSteps.filter((s) => s.decision === row.status).map((s) => s.decided_at);
      since = latest(...decided) || row.updated_at;
      holders = [row.preparer_name || 'the preparer'];
      if (mine) action = row.status === 'on_hold' ? 'Resolve the hold' : 'Revise or close';
    }
    // Admins can act anywhere; on the dashboard only what is named to them counts as theirs.
    const onMe = !action && !row.edit_requested_at && OPEN.includes(row.status) && row.status !== 'on_hold'
      && (user.role === 'admin'
        ? pos.current.some((s) => Number(s.assignee_id) === Number(user.id))
        : userHasOpenWorkflowStep({ ...row, steps: noteSteps }, user, activeWorkflowStages({ ...row, steps: noteSteps })));
    const comingToMe = !onMe && OPEN.includes(row.status) && noteSteps.some((s) => s.decision === 'pending'
      && Number(s.assignee_id) === Number(user.id) && !pos.current.includes(s));
    return {
      id: Number(row.id),
      note_no: row.note_no,
      subject: row.subject,
      status: row.status,
      project_name: row.project_name,
      vendor: row.selected_vendor,
      preparer_name: row.preparer_name,
      value: totals.get(Number(row.id)) || 0,
      stage,
      holders,
      since,
      days: daysSince(since),
      mine,
      on_me: onMe || Boolean(action),
      action: action || (onMe ? yourPart(pos.current, user) : null),
      coming_to_me: comingToMe,
    };
  });
}

async function openPayNotes(user) {
  const rows = await many(
    `SELECT p.id, p.note_id, p.pay_note_no, p.kind, p.is_advance, p.status, p.amount_payable, p.prepared_by,
            p.submitted_at, p.approved_at, p.updated_at, n.note_no, n.subject, sel.vendor_name AS selected_vendor,
            (SELECT COALESCE(SUM(pp.amount), 0) FROM pay_note_payments pp WHERE pp.pay_note_id = p.id) AS paid
       FROM pay_notes p
       JOIN approval_notes n ON n.id = p.note_id
       LEFT JOIN quotations sel ON sel.id = n.selected_quotation_id
      WHERE p.status = ANY($1::text[])
      ORDER BY p.updated_at DESC`,
    [OPEN_PAY],
  );
  const ids = rows.map((r) => Number(r.id));
  const steps = ids.length
    ? groupBy(await many('SELECT * FROM pay_note_steps WHERE pay_note_id = ANY($1::int[]) ORDER BY step_order, id', [ids]), 'pay_note_id')
    : new Map();
  const inbox = new Set((await payNoteInbox(user)).pay_notes.map((p) => Number(p.id)));
  return rows.map((row) => {
    const pos = position(row, steps.get(Number(row.id)) || []);
    const toPay = row.status === 'pending_payment';
    const since = toPay ? row.approved_at || row.updated_at : row.status === 'on_hold' ? row.updated_at : pos.since;
    return {
      id: Number(row.id),
      note_id: Number(row.note_id),
      pay_note_no: row.pay_note_no,
      note_no: row.note_no,
      subject: row.subject,
      vendor: row.selected_vendor,
      status: row.status,
      kind: row.kind,
      is_advance: row.is_advance,
      amount: num(row.amount_payable),
      remaining: round2(num(row.amount_payable) - num(row.paid)),
      stage: toPay ? 'To be paid' : row.status === 'on_hold' ? 'On hold' : pos.stage,
      holders: toPay ? ['Accounts'] : pos.holders,
      since,
      days: daysSince(since),
      action: toPay ? 'Record the payment' : row.status === 'on_hold' ? 'Make the requested edits' : yourPart(pos.current, user),
      on_me: inbox.has(Number(row.id)) && !(user.role === 'admin' && !toPay
        && !pos.current.some((s) => Number(s.assignee_id) === Number(user.id))),
    };
  });
}

/** Figures that do not depend on the open lists. */
async function figures(user) {
  const monthStart = "date_trunc('month', now())";
  const [approvedMonth, turnaround, paidMonth, originals, myApprovals] = await Promise.all([
    many(`SELECT id, prepared_by FROM approval_notes WHERE approved_at >= ${monthStart}`),
    one(`SELECT AVG(EXTRACT(EPOCH FROM (approved_at - submitted_at)) / 86400)::float AS days, COUNT(*)::int AS n
           FROM approval_notes WHERE approved_at >= now() - interval '90 days' AND submitted_at IS NOT NULL`),
    one(`SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(DISTINCT pay_note_id)::int AS n
           FROM pay_note_payments WHERE paid_on >= ${monthStart}::date`),
    one(`SELECT COUNT(*)::int AS n FROM pay_notes p JOIN approval_notes n ON n.id = p.note_id
          WHERE p.status IN ('pending_payment','paid') AND p.kind <> 'gst_release' AND NOT p.is_advance
            AND p.hard_copy_received_on IS NULL AND n.status <> 'closed'`),
    one(`SELECT
           (SELECT COUNT(*) FROM workflow_steps WHERE assignee_id = $1 AND decision = 'approved'
              AND override_by IS NULL AND decided_at >= now() - interval '30 days')::int AS notes,
           (SELECT COUNT(*) FROM pay_note_steps WHERE assignee_id = $1 AND decision = 'approved'
              AND decided_at >= now() - interval '30 days')::int AS pay_notes`, [user.id]),
  ]);
  const approvedTotals = await grandTotals(approvedMonth.map((r) => Number(r.id)));
  const sum = (list) => round2(list.reduce((total, r) => total + (approvedTotals.get(Number(r.id)) || 0), 0));
  return {
    approved_month: { count: approvedMonth.length, value: sum(approvedMonth) },
    approved_month_mine: {
      count: approvedMonth.filter((r) => Number(r.prepared_by) === Number(user.id)).length,
      value: sum(approvedMonth.filter((r) => Number(r.prepared_by) === Number(user.id))),
    },
    turnaround_days: turnaround.n ? Math.round(turnaround.days * 10) / 10 : null,
    turnaround_count: turnaround.n,
    paid_month: { amount: num(paidMonth.amount), count: paidMonth.n },
    originals_awaited: originals.n,
    my_approvals_30d: myApprovals.notes + myApprovals.pay_notes,
  };
}

/** Stat tiles for the signed-in person's role. */
function tiles(user, notes, payNotes, closures, f) {
  const open = notes.filter((n) => OPEN.includes(n.status));
  const onMe = notes.filter((n) => n.on_me);
  const payOnMe = payNotes.filter((p) => p.on_me);
  const waitingCount = onMe.length + payOnMe.length + closures.length;
  const waitingValue = round2(onMe.reduce((t, n) => t + n.value, 0) + payOnMe.reduce((t, p) => t + p.remaining, 0));
  const oldest = Math.max(0, ...onMe.map((n) => n.days || 0), ...payOnMe.map((p) => p.days || 0));
  const toPay = payNotes.filter((p) => p.status === 'pending_payment');
  const toPayAmount = round2(toPay.reduce((t, p) => t + p.remaining, 0));
  const waitingTile = {
    label: 'Waiting on you', value: waitingCount, format: 'count',
    note: waitingCount ? `${onMe.length} note${onMe.length === 1 ? '' : 's'} · ${payOnMe.length} pay note${payOnMe.length === 1 ? '' : 's'}${closures.length ? ` · ${closures.length} closure${closures.length === 1 ? '' : 's'}` : ''}` : 'Nothing for you right now',
    tone: waitingCount ? 'accent' : null,
  };
  const oldestTile = {
    label: 'Longest waiting on you', value: waitingCount ? oldest : null, format: 'days',
    note: waitingCount ? 'Since it reached your stage' : 'Nothing waiting', tone: oldest >= 7 ? 'warn' : null,
  };
  const turnaroundTile = {
    label: 'Average time to approval', value: f.turnaround_days, format: 'days',
    note: f.turnaround_count ? `Submission to final approval, ${f.turnaround_count} note${f.turnaround_count === 1 ? '' : 's'} in the last 90 days` : 'No approvals in the last 90 days',
  };

  switch (user.role) {
    case 'preparer': {
      const mine = notes.filter((n) => n.mine);
      const needs = mine.filter((n) => n.action);
      const inApproval = mine.filter((n) => OPEN.includes(n.status) && !n.action);
      return [
        { label: 'Needs your action', value: needs.length, format: 'count', note: needs.length ? 'Drafts, holds and notes returned to you' : 'Nothing to fix', tone: needs.length ? 'accent' : null },
        { label: 'Yours in approval', value: inApproval.length, format: 'count', note: `${rupees(inApproval.reduce((t, n) => t + n.value, 0))} in value` },
        { label: 'Yours approved this month', value: f.approved_month_mine.count, format: 'count', note: `${rupees(f.approved_month_mine.value)} in value`, tone: 'good' },
        turnaroundTile,
      ];
    }
    case 'accounts':
      return [
        waitingTile,
        { label: 'To be paid', value: toPayAmount, format: 'money', note: `${toPay.length} approved pay note${toPay.length === 1 ? '' : 's'}`, tone: toPay.length ? 'accent' : null },
        { label: 'Paid this month', value: f.paid_month.amount, format: 'money', note: `${f.paid_month.count} pay note${f.paid_month.count === 1 ? '' : 's'}`, tone: 'good' },
        { label: 'Original invoices awaited', value: f.originals_awaited, format: 'count', note: 'Needed before a note can close', tone: f.originals_awaited ? 'warn' : null },
      ];
    case 'admin': {
      const stuck = open.filter((n) => (n.days || 0) >= 7);
      return [
        { label: 'Open approval notes', value: open.length, format: 'count', note: `${rupees(open.reduce((t, n) => t + n.value, 0))} in value`, tone: 'accent' },
        { label: 'Waiting 7 days or more', value: stuck.length, format: 'count', note: 'At the same stage for a week', tone: stuck.length ? 'warn' : null },
        { label: 'To be paid', value: toPayAmount, format: 'money', note: `${toPay.length} approved pay note${toPay.length === 1 ? '' : 's'}` },
        { label: 'Paid this month', value: f.paid_month.amount, format: 'money', note: `${f.paid_month.count} pay note${f.paid_month.count === 1 ? '' : 's'}`, tone: 'good' },
      ];
    }
    case 'approver':
      return [
        { ...waitingTile, note: waitingCount ? `${rupees(waitingValue)} in value` : waitingTile.note },
        { label: 'Coming to you', value: notes.filter((n) => n.coming_to_me).length, format: 'count', note: 'At an earlier stage, assigned to you' },
        { label: 'Approved this month', value: f.approved_month.value, format: 'money', note: `${f.approved_month.count} note${f.approved_month.count === 1 ? '' : 's'}, all approvers`, tone: 'good' },
        turnaroundTile,
      ];
    default: // checker, verifier
      return [
        { ...waitingTile, note: waitingCount ? `${rupees(waitingValue)} in value` : waitingTile.note },
        oldestTile,
        { label: 'Coming to you', value: notes.filter((n) => n.coming_to_me).length, format: 'count', note: 'At an earlier stage, assigned to you' },
        { label: 'You approved, last 30 days', value: f.my_approvals_30d, format: 'count', note: 'Notes and pay notes', tone: 'good' },
      ];
  }
}

/** ₹ in lakh and crore, for a tile's note line. */
function rupees(value) {
  const n = num(value);
  if (n >= 1e7) return `₹${(n / 1e7).toFixed(2)} Cr`;
  if (n >= 1e5) return `₹${(n / 1e5).toFixed(2)} L`;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

/** Open notes by where they sit, in workflow order. */
function pipeline(notes) {
  const order = ['Checker & Accounts', 'Checker', 'Accounts', 'Verification', 'Managing Director', 'Chairman', 'Returned for edits', 'On hold'];
  const open = notes.filter((n) => OPEN.includes(n.status));
  const groups = new Map();
  for (const n of open) {
    const key = n.stage || 'Other';
    const g = groups.get(key) || { stage: key, count: 0, value: 0, oldest: 0 };
    g.count += 1; g.value = round2(g.value + n.value); g.oldest = Math.max(g.oldest, n.days || 0);
    groups.set(key, g);
  }
  const rank = (s) => (order.indexOf(s) === -1 ? order.length : order.indexOf(s));
  return [...groups.values()].sort((a, b) => rank(a.stage) - rank(b.stage));
}

router.get('/dashboard', wrap(async (req, res) => {
  const user = req.user;
  const [notes, payNotes, inbox, f] = await Promise.all([openNotes(user), openPayNotes(user), payNoteInbox(user), figures(user)]);
  res.json({
    generated_at: new Date().toISOString(),
    tiles: tiles(user, notes, payNotes, inbox.closures, f),
    pipeline: pipeline(notes),
    notes,
    pay_notes: payNotes,
    closures: inbox.closures,
  });
}));

export default router;

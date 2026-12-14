// Pay Notes screens: the list of approved notes being paid, one note's
// payments and closure, and the Pay Note itself.
//
// app.js hands over its helpers through mountPayNotes(), so these screens
// look and behave like the rest of AppNote.

import { computePayNote } from '/shared/paynote-calc.js';
import { mountList, filterChips, downloadCsv, csvNumber, csvDate, today } from './list-table.js';

export function mountPayNotes(ctx) {
  const {
    api, esc, money, fmtDate, fmtDateTime, go, state, view, el, loading, toast, showError,
    openModal, closeModal, downloadFile, STAGE_LABEL, STAGE_ROLE, signsAsSelf, debounce, truncate,
    pdfViewer, mountPdfViewer, decisionPanel, decisionBar, wireDecision, stepper, stepState, daysSince, confirmDialog, statusChip, emptyState, pageHeader, readField, humanize,
    info, icon, dropZone, wireDropZone, plainReadOnly, mountHistory,
  } = ctx;

  const PN_STATUS = {
    draft: ['Draft', 'draft'],
    pending_check: ['With Checker & Accounts', 'pending'],
    pending_verify: ['With verifiers', 'pending'],
    pending_approval: ['With approvers', 'pending'],
    on_hold: ['On hold', 'hold'],
    rejected: ['Rejected', 'rejected'],
    pending_payment: ['Approved — to be paid', 'approved'],
    paid: ['Paid', 'good'],
    cancelled: ['Cancelled', 'draft'],
  };
  const PAYMENT_STATUS_CLASS = {
    not_started: 'draft', in_progress: 'pending', fully_paid: 'good', pending_closure: 'hold', closed: 'approved',
  };
  const KIND_LABEL = { milestone: 'Scheduled', unscheduled: 'Unscheduled', gst_release: 'GST release' };
  const STAGES = ['check', 'accounts', 'verify', 'approve_md', 'approve_chairman'];
  const CLOSURE_LABEL = { accounts: 'Accounts', approve_md: 'Managing Director', approve_chairman: 'Chairman' };

  const pnBadge = (status, editsRequested = false) => {
    if (editsRequested) return statusChip('Edits required', 'hold');
    const [label, tone] = PN_STATUS[status] || [humanize(status), 'draft'];
    return statusChip(label, tone);
  };
  const paymentBadge = (status) => statusChip(status.label || humanize(status.key), PAYMENT_STATUS_CLASS[status.key] || 'draft');
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const r2 = (value) => Math.round(n(value) * 100) / 100;
  const shortNo = (payNoteNo) => String(payNoteNo || '').split('/').pop();
  const isMe = (id) => Number(id) === Number(state.user.id);
  const isAdmin = () => state.user.role === 'admin';

  // ---------------------------------------------------------------------------
  // The list
  // ---------------------------------------------------------------------------

  const PAYMENT_GROUPS = [
    ['all', 'All'], ['not_started', 'Not started'], ['in_progress', 'In payment'],
    ['fully_paid', 'Fully paid'], ['pending_closure', 'Closure sign-off'], ['closed', 'Closed'],
  ];
  const PAYMENT_ORDER = PAYMENT_GROUPS.map(([key]) => key);

  async function renderList() {
    loading();
    const { notes } = await api.get('/paynotes');
    const filters = state.payFilters || (state.payFilters = { group: 'all', q: '' });

    view().innerHTML = `
      ${pageHeader({
        title: 'Pay Notes',
        subtitle: 'Every fully approved note. Open one to raise its Pay Notes, follow their approval and payment, and close it once it is paid.',
        actions: '<button class="btn" type="button" id="payments-register">Payments register</button>',
      })}
      <div class="filter-bar">
        <div id="pn-chips"></div>
        <span class="spacer"></span>
        <input type="search" id="pn-search" placeholder="Search number, subject or vendor…" aria-label="Search Pay Notes" value="${esc(filters.q)}">
        <button class="btn list-export" type="button" id="export-pn" title="Download the notes shown, for Excel">${icon('download')} Export</button>
      </div>
      <div class="card"><div class="card-body tight" id="pn-list"></div></div>`;

    const list = mountList(el('pn-list'), {
      label: 'notes',
      href: (note) => `#paynotes/${note.id}`,
      empty: () => (filters.q || filters.group !== 'all'
        ? emptyState('Nothing matches', 'Try another filter, or clear the search.', '', 'search')
        : emptyState('No approved notes yet', 'A note appears here once its final approval is given.', '', 'doc')),
      columns: [
        { key: 'note_no', label: 'Approval note', cls: 'mono nowrap', cell: (note) => esc(note.note_no || `#${note.id}`) },
        { key: 'subject', label: 'Subject', cls: 'cell-clip', cell: (note) => `<span class="ellipsis" title="${esc(note.subject || '')}">${esc(note.subject || '—')}</span>` },
        { key: 'selected_vendor', label: 'Vendor', cell: (note) => `<span class="clip" title="${esc(note.selected_vendor || '')}">${esc(note.selected_vendor || '—')}</span>` },
        { key: 'approved_at', label: 'Approved', cls: 'nowrap', defaultDir: 'desc', cell: (note) => fmtDate(note.approved_at) },
        { key: 'approved_net', label: 'Approved net', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => n(note.approved_net), cell: (note) => money(note.approved_net, 0) },
        { key: 'paid', label: 'Paid', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => n(note.paid), cell: (note) => money(note.paid, 0) },
        { key: 'in_flight', label: 'In approval', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => n(note.in_flight), cell: (note) => (n(note.in_flight) ? money(note.in_flight, 0) : '—') },
        { key: 'balance', label: 'Balance', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => n(note.balance), cell: (note) => money(note.balance, 0) },
        { key: 'pay_note_count', label: 'Pay Notes', cls: 'center', thCls: 'center', defaultDir: 'desc', sort: (note) => n(note.pay_note_count), cell: (note) => note.pay_note_count },
        { key: 'payment', label: 'Payment', sort: (note) => PAYMENT_ORDER.indexOf(note.payment_status?.key), cell: (note) => paymentBadge(note.payment_status) },
      ],
    });

    const apply = () => {
      const q = filters.q.toLowerCase();
      const base = notes.filter((note) => !q || [note.note_no, note.subject, note.selected_vendor].filter(Boolean).join(' ').toLowerCase().includes(q));
      const groups = PAYMENT_GROUPS.map(([key, label]) => ({ key, label, count: key === 'all' ? base.length : base.filter((note) => note.payment_status?.key === key).length }))
        .filter((g) => g.key === 'all' || g.count || g.key === filters.group);
      el('pn-chips').innerHTML = filterChips(groups, filters.group, 'Payment');
      list.set(filters.group === 'all' ? base : base.filter((note) => note.payment_status?.key === filters.group));
    };
    el('pn-chips').addEventListener('click', (event) => {
      const chip = event.target.closest('[data-chip]');
      if (chip) { filters.group = chip.dataset.chip; apply(); }
    });
    el('pn-search').addEventListener('input', debounce((event) => { filters.q = event.target.value.trim(); apply(); }, 150));
    el('export-pn').addEventListener('click', () => {
      const rows = list.rows();
      if (!rows.length) { toast('Nothing to export: clear the filters first.', 'bad'); return; }
      downloadCsv(`pay-notes-${today()}.csv`, PAY_EXPORT_COLUMNS, rows);
    });
    el('payments-register').addEventListener('click', registerDialog);
    apply();
  }

  /** The Pay Notes list as a spreadsheet, one row per approval note. */
  const PAY_EXPORT_COLUMNS = [
    { label: 'Approval note', value: (row) => row.note_no || `#${row.id}` },
    { label: 'Subject', value: (row) => row.subject },
    { label: 'Project', value: (row) => row.project_name },
    { label: 'Vendor', value: (row) => row.selected_vendor },
    { label: 'Approved on', value: (row) => csvDate(row.approved_at) },
    { label: 'Approved net (₹)', value: (row) => csvNumber(row.approved_net) },
    { label: 'Paid (₹)', value: (row) => csvNumber(row.paid) },
    { label: 'In approval (₹)', value: (row) => csvNumber(row.in_flight) },
    { label: 'Balance (₹)', value: (row) => csvNumber(row.balance) },
    { label: 'Pay Notes', value: (row) => csvNumber(row.pay_note_count) },
    { label: 'Payment', value: (row) => row.payment_status?.label || humanize(row.payment_status?.key) },
  ];

  /** Every payment in a period, for Accounts to take into Excel. */
  const REGISTER_COLUMNS = [
    { label: 'Paid on', value: (p) => csvDate(p.paid_on) },
    { label: 'Amount (₹)', value: (p) => csvNumber(p.amount) },
    { label: 'Pay Note', value: (p) => p.pay_note_no },
    { label: 'Type', value: (p) => `${KIND_LABEL[p.kind] || humanize(p.kind)}${p.is_advance ? ' (advance)' : ''}` },
    { label: 'Approval note', value: (p) => p.note_no },
    { label: 'Subject', value: (p) => p.subject },
    { label: 'Project', value: (p) => p.project_name },
    { label: 'Vendor', value: (p) => p.vendor_name },
    { label: 'Mode', value: (p) => p.payment_mode },
    { label: 'UTR / reference', value: (p) => p.utr_reference },
    { label: 'Paid from (company)', value: (p) => p.paid_from_company },
    { label: 'Paid from (account)', value: (p) => p.paid_from_account },
    { label: 'Remarks', value: (p) => p.remarks },
    { label: 'Recorded by', value: (p) => p.recorded_by_name },
  ];

  function registerDialog() {
    const iso = (date) => date.toLocaleDateString('en-CA');
    const now = new Date();
    const fyStart = new Date(now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1, 3, 1);
    const ranges = {
      month: [new Date(now.getFullYear(), now.getMonth(), 1), now],
      last_month: [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 0)],
      fy: [fyStart, now],
      last_fy: [new Date(fyStart.getFullYear() - 1, 3, 1), new Date(fyStart.getFullYear(), 2, 31)],
    };
    openModal('Payments register', `
      <form id="register-form" class="stack">
        <p class="muted">Every payment recorded in the period, with its UTR and the account it was paid from, as a file Excel opens.</p>
        ${filterChips([
          { key: 'month', label: 'This month' }, { key: 'last_month', label: 'Last month' },
          { key: 'fy', label: 'This financial year' }, { key: 'last_fy', label: 'Last financial year' },
        ], 'month', 'Period')}
        <div class="grid-2">
          <label class="field"><span>From</span><input type="date" name="from" required value="${iso(ranges.month[0])}"></label>
          <label class="field"><span>To</span><input type="date" name="to" required value="${iso(ranges.month[1])}"></label>
        </div>
        <button class="btn primary wide" type="submit">${icon('download')} Download</button>
      </form>`);
    const form = el('register-form');
    form.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-chip]');
      if (!chip) return;
      const [from, to] = ranges[chip.dataset.chip];
      form.from.value = iso(from);
      form.to.value = iso(to);
      form.querySelectorAll('[data-chip]').forEach((c) => {
        c.classList.toggle('active', c === chip);
        c.setAttribute('aria-pressed', String(c === chip));
      });
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const { from, to, payments } = await api.get(`/paynotes/payments?from=${form.from.value}&to=${form.to.value}`);
        if (!payments.length) { toast('No payments were recorded in that period.', 'bad'); return; }
        downloadCsv(`payments-register-${from}-to-${to}.csv`, REGISTER_COLUMNS, payments);
        closeModal();
        toast(`${payments.length} payment${payments.length === 1 ? '' : 's'} exported.`, 'good');
      } catch (error) { showError(error); }
    });
  }

  // ---------------------------------------------------------------------------
  // One approval note: its schedule, Pay Notes and closure
  // ---------------------------------------------------------------------------

  async function renderNotePayments(noteId) {
    loading();
    const data = await api.get(`/paynotes/note/${noteId}`);
    const { note, summary } = data;
    const ledger = summary.ledger;
    const isPreparer = isAdmin() || isMe(note.prepared_by);

    view().innerHTML = `
      ${pageHeader({
        back: { href: '#paynotes', label: 'Pay Notes' },
        title: note.note_no || `Note #${note.id}`,
        status: paymentBadge(summary.status),
        subtitle: note.subject || '',
        meta: [note.vendor_name ? `<b>${esc(note.vendor_name)}</b>` : '', note.project_name ? esc(note.project_name) : ''],
        actions: `<button class="btn" id="open-note">Open approval note</button>
          <button class="btn" id="download-bundle" title="The approval note followed by every Pay Note, as one PDF">Download bundle</button>`,
      })}
      ${!note.in_payment_phase ? '<div class="notice warn">This note is not fully approved yet. Pay Notes can be raised once its final approval is given.</div>' : ''}

      <div class="card"><div class="figures">
        <div class="figure accent"><div class="label">Approved net</div><div class="value">${money(ledger.approved_net, 0)}</div></div>
        <div class="figure"><div class="label">Purchased (invoiced)</div><div class="value">${money(ledger.purchased_gross, 0)}</div></div>
        <div class="figure good"><div class="label">Paid</div><div class="value">${money(ledger.paid, 0)}</div></div>
        <div class="figure"><div class="label">In approval / to pay</div><div class="value">${money(ledger.in_flight, 0)}</div></div>
        <div class="figure ${ledger.balance > 0 ? 'warn' : ''}"><div class="label">Balance</div><div class="value">${money(ledger.balance, 0)}</div></div>
        ${ledger.gst_hold_outstanding ? `<div class="figure warn"><div class="label">GST on hold</div><div class="value">${money(ledger.gst_hold_outstanding, 0)}</div></div>` : ''}
        ${ledger.advances_unadjusted ? `<div class="figure"><div class="label">Advance not adjusted</div><div class="value">${money(ledger.advances_unadjusted, 0)}</div></div>` : ''}
        ${ledger.ld_deducted ? `<div class="figure"><div class="label">LD deducted</div><div class="value">${money(ledger.ld_deducted, 0)}</div></div>` : ''}
      </div></div>
      ${note.ld_applicable ? `<div class="notice amber"><strong>LD:</strong> ${esc(note.ld_terms)} It is worked out and deducted on the Pay Note marked as the final payment.</div>` : ''}
      ${ledger.exceeds_approved ? `<div class="notice warn"><strong>Purchases exceed the approval by ₹${money(ledger.excess_amount)}.</strong> Each Pay Note over the approval needs an explanation and an Accounts acknowledgement.</div>` : ''}

      <div class="card">
        <header><h2>Approved payment schedule</h2><span class="spacer"></span>
          ${data.can_raise ? `<button class="btn small" id="raise-unscheduled">Raise unscheduled Pay Note</button>
          ${ledger.gst_hold_outstanding > 0 ? '<button class="btn small" id="raise-gst">Release GST on hold</button>' : ''}` : ''}
        </header>
        <div class="card-body tight">
          ${summary.milestones.length ? `<table class="data">
            <thead><tr><th class="shrink">#</th><th>Milestone</th><th>Trigger</th><th class="right">Scheduled net</th>
              <th>Pay Notes</th><th class="right">Paid</th><th></th></tr></thead>
            <tbody>${summary.milestones.map((m, index) => `<tr>
              <td>${index + 1}</td>
              <td>${esc(m.milestone)}${m.percent ? ` <span class="muted">(${n(m.percent)}%)</span>` : ''}</td>
              <td>${esc(m.trigger_event || '—')}</td>
              <td class="num">${money(m.amount)}</td>
              <td>${m.pay_notes.map((p) => `<a href="#paynote/${p.id}">${esc(shortNo(p.pay_note_no))}</a> ${pnBadge(p.status)}`).join('<br>') || '<span class="muted">None yet</span>'}</td>
              <td class="num">${m.paid ? money(m.paid) : '—'}</td>
              <td class="shrink">${data.can_raise && m.id ? `<button class="btn small ${m.pay_notes.length ? '' : 'primary'}" data-raise="${m.id}">Raise Pay Note</button>` : ''}</td>
            </tr>`).join('')}</tbody></table>`
            : emptyState('No payment schedule', data.can_raise ? 'The approval note has none. Use “Raise unscheduled Pay Note” above.' : 'The approval note has none.', '', 'doc')}
        </div>
      </div>

      <div class="card">
        <header><h2>Pay Notes</h2><span class="spacer"></span><span class="muted text-sm">${summary.pay_notes.length || 'None'} raised</span></header>
        <div class="card-body tight">${payNotesTable(summary.pay_notes)}</div>
      </div>

      ${closureCard(data)}`;

    el('open-note').addEventListener('click', () => go(`#notes/${note.id}/workflow`));
    el('download-bundle').addEventListener('click', (event) => downloadFile(event.currentTarget, `/api/notes/${note.id}/bundle`, `Approval-Note-${note.id}-with-Pay-Notes.pdf`));
    view().querySelectorAll('tr[data-pay-note]').forEach((tr) => tr.addEventListener('click', () => go(`#paynote/${tr.dataset.payNote}`)));

    const create = async (body) => {
      try {
        const { pay_note: created } = await api.post('/paynotes', { note_id: note.id, ...body });
        closeModal();
        toast(`${shortNo(created.pay_note_no)} drafted. Check the lines against the invoice.`, 'good');
        go(`#paynote/${created.id}`);
      } catch (error) { showError(error); }
    };

    view().querySelectorAll('[data-raise]').forEach((button) => button.addEventListener('click', () => {
      const milestone = summary.milestones.find((m) => String(m.id) === button.dataset.raise);
      const already = milestone.pay_notes.length;
      const guessAdvance = /advance|mobili[sz]ation|against (po|order)|on (po|order)/i.test(`${milestone.milestone} ${milestone.trigger_event || ''}`);
      openModal('Raise a Pay Note', `
        <p><b>${esc(milestone.milestone)}</b> — scheduled net ₹${money(milestone.amount)}</p>
        ${already ? `<div class="notice warn">${already} Pay Note(s) already raised against this milestone. Raise another only for a further invoice.</div>` : ''}
        <form id="raise-form">
          <label class="hstack my-2">
            <input type="checkbox" name="is_advance" ${guessAdvance ? 'checked' : ''}>
            This is an advance, paid before the invoice
          </label>
          <p class="muted">An advance is one line for the scheduled amount. Otherwise the approved lines are copied for you to match to the invoice, and any unadjusted advance is deducted.</p>
          <button class="btn primary wide" type="submit">Draft the Pay Note</button>
        </form>`);
      el('raise-form').addEventListener('submit', (event) => {
        event.preventDefault();
        create({ kind: 'milestone', milestone_id: milestone.id, is_advance: event.target.is_advance.checked });
      });
    }));

    el('raise-unscheduled')?.addEventListener('click', () => {
      openModal('Raise an unscheduled Pay Note', `
        <div class="notice warn">This payment is not in the approved schedule. It will be marked as such on the Pay Note and in every approval.</div>
        <form id="unscheduled-form">
          <div class="field"><span>Why is this payment needed outside the schedule?</span>
            <textarea name="reason" rows="3" required placeholder="For example: survey took 4 days against 3 approved; surveyor confirmation attached."></textarea></div>
          <button class="btn primary wide" type="submit">Draft the Pay Note</button>
        </form>`);
      el('unscheduled-form').addEventListener('submit', (event) => {
        event.preventDefault();
        create({ kind: 'unscheduled', unscheduled_reason: event.target.reason.value });
      });
    });

    el('raise-gst')?.addEventListener('click', () => {
      openModal('Release GST on hold', `
        <p>₹${money(ledger.gst_hold_outstanding)} of GST is on hold on earlier Pay Notes.</p>
        <p class="muted">Raise this once the vendor's GST filing has been confirmed. It goes through the normal approvals.</p>
        <button class="btn primary wide" id="gst-go">Draft the GST release</button>`);
      el('gst-go').addEventListener('click', () => create({ kind: 'gst_release' }));
    });

    wireClosure(data);
  }

  function payNotesTable(list) {
    if (!list.length) return emptyState('No Pay Notes raised yet', 'Raise one against a milestone of the schedule above.', '', 'doc');
    return `<table class="data">
      <thead><tr><th>Pay Note</th><th>Date</th><th>Type</th><th>Description</th><th class="right">To pay</th>
        <th class="right">Paid</th><th>Status</th><th>Original invoice</th></tr></thead>
      <tbody>${list.map((p) => `<tr data-pay-note="${p.id}" class="clickable">
        <td class="mono nowrap">${esc(shortNo(p.pay_note_no))}</td>
        <td class="nowrap">${fmtDate(p.pay_note_date)}</td>
        <td>${esc(KIND_LABEL[p.kind])}${p.is_advance ? ' · advance' : ''}${p.exceeds_approved ? ' <span class="badge bad">over approval</span>' : ''}</td>
        <td>${esc(p.milestone_snapshot?.milestone || p.unscheduled_reason || (p.kind === 'gst_release' ? 'GST on hold' : ''))}</td>
        <td class="num">${money(p.amount_payable)}</td>
        <td class="num">${n(p.paid_amount) ? money(p.paid_amount) : '—'}</td>
        <td>${pnBadge(p.status)}</td>
        <td>${originalInvoiceCell(p)}</td>
      </tr>`).join('')}</tbody></table>`;
  }

  /** Advances and GST releases have no invoice of their own. */
  const hasInvoice = (p) => !p.is_advance && p.kind !== 'gst_release';
  function originalInvoiceCell(p) {
    if (!hasInvoice(p) || ['cancelled', 'rejected'].includes(p.status)) return '<span class="muted">—</span>';
    return p.hard_copy_received_on
      ? `<span class="badge good">Received ${fmtDate(p.hard_copy_received_on)}</span>`
      : '<span class="badge hold">Awaited</span>';
  }

  function closureCard(data) {
    const { note, summary } = data;
    if (!note.in_payment_phase) return '';
    const ledger = summary.ledger;
    const owed = ledger.balance > 1 || ledger.gst_hold_outstanding > 1;

    if (note.status === 'closed') {
      return `<div class="card"><header><h2>Closed</h2></header><div class="card-body">
        <p>This approval note was ${note.short_closed ? '<b>short-closed</b>' : 'closed'} on ${fmtDateTime(note.closed_at)}${note.closed_by_name ? ` by ${esc(note.closed_by_name)}` : ''}.</p>
        ${note.closure_reason ? `<p class="muted">Reason: ${esc(note.closure_reason)}</p>` : ''}
        ${closureTimeline(data.closure_steps)}</div></div>`;
    }

    if (note.status === 'pending_closure') {
      return `<div class="card"><header><h2>Closure sign-off</h2></header><div class="card-body">
        ${note.short_closed ? `<div class="notice warn"><strong>Short-close:</strong> ${esc(note.closure_reason || '')}</div>` : ''}
        ${closureTimeline(data.closure_steps)}
        ${data.closure_my_turn ? `
          <div class="field"><span>Comments</span><textarea id="closure-comments" rows="2"></textarea></div>
          <div class="flex">
            <button class="btn good" data-closure="approved">Sign off closure</button>
            <button class="btn danger" data-closure="rejected">Send back to payment</button>
          </div>` : '<p class="muted">Waiting on the next sign-off.</p>'}
      </div></div>`;
    }

    // Accounts makes the payments and closes the note, once every Pay Note is
    // finished and the original of every invoice has been received.
    const awaited = summary.originals_awaited || [];
    const checks = [
      [!summary.open_pay_notes, summary.open_pay_notes ? `${summary.open_pay_notes} Pay Note(s) still open: finish, cancel or delete them.` : 'Every Pay Note is paid or closed.'],
      [!awaited.length, awaited.length ? `Original invoice awaited for ${awaited.map((p) => `<a href="#paynote/${p.id}">${esc(shortNo(p.pay_note_no))}</a>`).join(', ')}.` : 'Original invoices received for every invoice Pay Note.'],
      [!owed, owed ? `₹${money(ledger.balance)} is still unpaid${ledger.gst_hold_outstanding ? `, including ₹${money(ledger.gst_hold_outstanding)} of GST on hold` : ''}: closing now records a short-close.` : 'Nothing is left to pay.'],
    ];
    const titles = ['Pay Notes finished', 'Original invoices in', 'Fully paid'];
    let current = false;
    const list = stepper(checks.map(([ok, label], index) => {
      const state = ok ? 'done' : current ? 'todo' : 'current';
      if (!ok) current = true;
      return { label: titles[index], who: label, state, word: ok ? 'Done' : index === 2 ? 'Short-close' : 'To do' };
    }));
    if (!data.can_close_role) {
      return `<div class="card"><header><h2>Closing the approval note</h2></header><div class="card-body">
        ${list}<p class="muted">Accounts closes the note once the payments are complete and the original invoices are in.</p></div></div>`;
    }
    return `<div class="card"><header><h2>Close this approval note</h2></header><div class="card-body">
      ${list}
      ${summary.can_close ? `${owed ? '<div class="field"><span>Reason for closing short</span><textarea id="closure-reason" rows="2"></textarea></div>' : ''}
        <button class="btn primary" id="close-note">${owed ? 'Short-close the approval note' : 'Close the approval note'}</button>`
        : '<p class="muted">The note can be closed once the points above are done.</p>'}
    </div></div>`;
  }

  /** Who signs off the closure, and where each stands. */
  function closureTimeline(steps) {
    const firstOpen = steps.find((step) => step.decision === 'pending');
    return stepper(steps.map((step) => ({
      label: CLOSURE_LABEL[step.step_type] || humanize(step.step_type),
      who: esc(step.assignee_name || 'Anyone holding the role'),
      state: stepState(step.decision, step === firstOpen),
      word: step.decision === 'approved' ? 'Signed off' : undefined,
      when: step.decided_at ? fmtDateTime(step.decided_at) : '',
      note: step.comments || '',
    })));
  }

  function wireClosure(data) {
    const noteId = data.note.id;
    el('close-note')?.addEventListener('click', async () => {
      const reason = el('closure-reason')?.value.trim() || undefined;
      if (el('closure-reason') && !reason) { toast('Give the reason for closing the note short.', 'bad'); return; }
      if (!await confirmDialog({ title: reason ? 'Short-close this approval note?' : 'Close this approval note?', body: 'This cannot be undone here.', confirmLabel: reason ? 'Short-close' : 'Close note' })) return;
      try {
        await api.post(`/paynotes/note/${noteId}/close`, { reason });
        toast('Approval note closed.', 'good');
        await renderNotePayments(noteId);
        ctx.refreshInboxCount();
      } catch (error) { showError(error); }
    });
    view().querySelectorAll('[data-closure]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await api.post(`/paynotes/note/${noteId}/closure-decision`, { decision: button.dataset.closure, comments: el('closure-comments').value });
        toast(button.dataset.closure === 'approved' ? 'Signed off.' : 'Sent back to payment.', 'good');
        await renderNotePayments(noteId);
      } catch (error) { showError(error); }
    }));
  }

  /** Reviewer picker shared by Pay Note submission and closure. */
  function assignmentDialog({ title, intro, stages, labels, suggested = {}, onSubmit }) {
    const byRole = (role) => state.users.filter((u) => u.role === role && u.is_active);
    const eligible = (stage) => byRole(STAGE_ROLE[stage]).filter((u) => (stage === 'approve_md'
      ? /managing director/i.test(`${u.designation || ''} ${u.full_name || ''}`)
      : stage === 'approve_chairman' ? /chairman/i.test(`${u.designation || ''} ${u.full_name || ''}`) : true));
    // Copied from the approval note; a sole eligible MD or Chairman is ticked
    // for notes approved under the older single 'approve' step.
    const preselected = (stage) => {
      const ids = (suggested[stage] || []).map(Number);
      if (ids.length) return ids;
      const only = eligible(stage);
      return ['approve_md', 'approve_chairman'].includes(stage) && only.length === 1 ? [Number(only[0].id)] : [];
    };
    openModal(title, `
      <p class="muted">${esc(intro)} Reviewers are copied from the approval note; change them if needed. Leave a stage empty and anyone eligible can act.</p>
      <form id="assign-form">
        ${stages.map((stage) => `
          <fieldset class="field assignment-field">
            <legend>${esc(labels[stage] || STAGE_LABEL[stage])}</legend>
            <div class="assignment-options">
              ${eligible(stage).map((u) => `<label class="assignment-option">
                <input type="checkbox" name="${stage}" value="${u.id}" ${preselected(stage).includes(Number(u.id)) ? 'checked' : ''}>
                <span>${esc(u.full_name)}</span></label>`).join('') || '<p class="muted">No active users with the required designation.</p>'}
            </div>
          </fieldset>`).join('')}
        <button class="btn primary wide" type="submit">Submit</button>
      </form>`);
    el('assign-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const assignments = {};
      for (const stage of stages) {
        const selected = [...event.target.querySelectorAll(`input[name="${stage}"]:checked`)].map((i) => Number(i.value));
        if (['approve_md', 'approve_chairman'].includes(stage) && selected.length !== 1) {
          toast(`Choose exactly one ${labels[stage] || STAGE_LABEL[stage]}.`, 'bad');
          return;
        }
        if (selected.length) assignments[stage] = selected;
      }
      try {
        await onSubmit(assignments);
        closeModal();
      } catch (error) { showError(error); }
    });
  }

  // ---------------------------------------------------------------------------
  // The Pay Note
  // ---------------------------------------------------------------------------

  const openStep = (pn, types) => {
    if (isAdmin()) return ['pending_check', 'pending_verify', 'pending_approval'].includes(pn.status);
    const groupOf = (s) => Number(s.step_order);
    const pending = pn.steps.filter((s) => s.decision === 'pending');
    if (!pending.length || !['pending_check', 'pending_verify', 'pending_approval'].includes(pn.status)) return false;
    const first = Math.min(...pending.map(groupOf));
    return pending.some((s) => groupOf(s) === first && types.includes(s.step_type)
      && STAGE_ROLE[s.step_type] === state.user.role && (s.assignee_id == null || isMe(s.assignee_id) || s.step_type === 'accounts'));
  };

  /** Which view of each Pay Note was last shown, so a refresh after a decision stays put. */
  const shownView = new Map();

  async function renderPayNote(id, requestedView) {
    loading();
    const { pay_note: pn } = await api.get(`/paynotes/${id}`);
    const preparerEdits = ['draft', 'on_hold', 'rejected'].includes(pn.status) && (isAdmin() || isMe(pn.prepared_by));
    const accountsEdits = (state.user.role === 'accounts' && openStep(pn, ['accounts']))
      || (isAdmin() && ['pending_check', 'pending_verify', 'pending_approval', 'draft', 'on_hold'].includes(pn.status));
    const myTurn = openStep(pn, STAGES);
    const canPay = ['accounts', 'admin'].includes(state.user.role) && pn.status === 'pending_payment';

    // Reviewers sign off the printed Pay Note, so anyone but its preparer opens on it.
    const pnView = ['document', 'detail'].includes(requestedView) ? requestedView
      : shownView.get(pn.id) || (isMe(pn.prepared_by) ? 'detail' : 'document');
    shownView.set(pn.id, pnView);

    view().innerHTML = `
      ${pageHeader({
        back: { href: `#paynotes/${pn.note_id}`, label: `Pay Notes on ${pn.note.note_no || 'the note'}` },
        title: shortNo(pn.pay_note_no) || 'Pay Note',
        status: pnBadge(pn.status, pn.edit_request_pending),
        subtitle: pn.note.subject || '',
        meta: [
          pn.note.vendor_name ? `<b>${esc(pn.note.vendor_name)}</b>` : '',
          pn.milestone_snapshot?.milestone ? esc(pn.milestone_snapshot.milestone) : '',
          statusChip(`${KIND_LABEL[pn.kind] || humanize(pn.kind)}${pn.is_advance ? ' · advance' : ''}`, pn.kind === 'unscheduled' ? 'rejected' : 'draft'),
          pn.exceeds_approved ? statusChip('Over approval', 'rejected') : '',
        ],
        actions: '<button class="btn" id="download-pn">Download PDF</button>',
      })}

      ${readinessBlock(pn, preparerEdits, pnView === 'document')}

      <div class="tabs" role="tablist">
        <button class="tab ${pnView === 'document' ? 'active' : ''}" role="tab" aria-selected="${pnView === 'document'}" data-pn-view="document">Document</button>
        <button class="tab ${pnView === 'detail' ? 'active' : ''}" role="tab" aria-selected="${pnView === 'detail'}" data-pn-view="detail">Working detail</button>
      </div>

      ${pnView === 'document' ? documentView(pn, preparerEdits, myTurn, accountsEdits, canPay) : detailView(pn, preparerEdits, accountsEdits, myTurn, canPay)}`;

    el('download-pn').addEventListener('click', (event) => downloadFile(event.currentTarget, `/api/paynotes/${pn.id}/document`, `Pay-Note-${pn.id}.pdf`));
    view().querySelectorAll('[data-pn-view]').forEach((button) => {
      button.addEventListener('click', () => go(`#paynote/${pn.id}/${button.dataset.pnView}`));
    });

    if (pnView === 'document') {
      mountPdfViewer(view().querySelector('.pdfv'));
      wireWorkflow(pn);
      return;
    }
    wireDetails(pn);
    wireLines(pn, preparerEdits, accountsEdits);
    wireFiles(pn);
    wireAccounts(pn);
    wireWorkflow(pn);
    wirePayments(pn);
    wireOriginalInvoice(pn);
    plainReadOnly(view());
    mountHistory(el('pn-history'), `/paynotes/${pn.id}/audit`);
  }

  /**
   * The Pay Note as it will be printed, with the decision and the note's
   * ledger beside it. Work that has to be done on the form is linked from here.
   */
  function documentView(pn, preparerEdits, myTurn, accountsEdits, canPay) {
    view().classList.add('doc-wide');
    return `
      <div class="doc-review">
        ${pdfViewer({ src: `/api/paynotes/${pn.id}/document?inline=1`, title: 'Pay Note', downloadName: `Pay-Note-${pn.id}.pdf` })}
        <aside class="doc-review-side" id="decision-panel">
          ${pnDecisionCard(pn, preparerEdits, myTurn, accountsEdits, canPay, true)}
          ${pnProgressCard(pn)}
          ${ledgerCard(pn)}
        </aside>
      </div>
      ${myTurn ? decisionBar() : ''}`;
  }

  /** Everything the Pay Note is built from: the page as the preparer and Accounts work on it. */
  function detailView(pn, preparerEdits, accountsEdits, myTurn, canPay) {
    return `
      ${detailsCard(pn, preparerEdits)}
      ${linesCard(pn, preparerEdits, accountsEdits)}
      ${filesCard(pn)}
      ${accountsEdits || pn.accounts_verified_at ? accountsCard(pn, accountsEdits) : ''}
      <div class="grid-2">
        ${workflowCard(pn, preparerEdits, myTurn)}
        ${ledgerCard(pn)}
      </div>
      ${['pending_payment', 'paid'].includes(pn.status) ? paymentCard(pn, canPay) : ''}
      ${originalInvoiceCard(pn)}
      <div class="mt-4" id="pn-history"></div>`;
  }

  const refresh = (id) => renderPayNote(id);

  function readinessBlock(pn, preparerEdits, folded = false) {
    const parts = [];
    if (pn.edit_request_pending) {
      parts.push(`<div class="notice warn"><strong>Edits requested by ${esc(pn.edit_request.requested_by_name)} on ${fmtDateTime(pn.edit_request.requested_at)}</strong><p>${esc(pn.edit_request.request_text)}</p></div>`);
    }
    if (pn.status === 'cancelled') parts.push(`<div class="notice warn"><strong>Cancelled</strong> ${esc(pn.cancel_reason || '')}</div>`);
    if (preparerEdits && pn.readiness.blocking.length) {
      parts.push(`<div class="notice warn"><strong>Before submitting</strong><ul>${pn.readiness.blocking.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`);
    }
    const advisory = pn.readiness.advisory;
    if (folded && advisory.length && !['paid', 'cancelled'].includes(pn.status)) {
      // Kept to one line above the preview: reviewers can still open the list.
      parts.push(`<details class="notice amber advisory-fold"><summary><strong>${advisory.length} point${advisory.length === 1 ? '' : 's'} flagged while preparing</strong> — show</summary>
        <ul>${advisory.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></details>`);
    } else if (advisory.length && !['paid', 'cancelled'].includes(pn.status)) {
      parts.push(`<div class="notice amber"><ul>${pn.readiness.advisory.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`);
    }
    return parts.join('');
  }

  // ---------------------------------------------------------------------------
  // Figures. The same computePayNote() the server saves with, so what you see
  // while typing is what will be saved.
  // ---------------------------------------------------------------------------

  /** The pricing context, with whatever the details form now says. */
  function liveContext(pn) {
    const context = JSON.parse(JSON.stringify(pn.pricing?.context || {}));
    const form = el('pn-details');
    if (!form) return context;
    const isFinal = form.is_final ? form.is_final.checked : Boolean(pn.is_final);
    if (context.advance) {
      context.advance.final = isFinal;
      if (form.advance_override) context.advance.override = form.advance_override.value === '' ? null : form.advance_override.value;
      if (form.is_advance?.checked) context.advance.applies = false;
    }
    if (context.ld) {
      context.ld.applies = isFinal;
      if (form.ld_due_date) context.ld.dueDate = form.ld_due_date.value || null;
      if (form.ld_delivery_date) context.ld.deliveryDate = form.ld_delivery_date.value || null;
      if (form.ld_base_override) context.ld.baseOverride = form.ld_base_override.value === '' ? null : form.ld_base_override.value;
      if (form.ld_amount_override) context.ld.amountOverride = form.ld_amount_override.value === '' ? null : form.ld_amount_override.value;
    }
    return context;
  }

  const AUTO_TITLE = 'Worked out automatically. Type a figure to override it; clear the box to go back to automatic.';

  function ldPreview(ld) {
    if (!ld) return '';
    if (ld.days_late === null) return 'Enter both dates to work out the LD.';
    if (!ld.days_late) return 'Delivered on time: no LD.';
    return `${ld.days_late} days late → ${ld.rate}%${ld.capped ? ' (capped)' : ''} on ₹${money(ld.base)} = <b>₹${money(ld.auto)}</b>`
      + (ld.overridden ? ` · revised to <b>₹${money(ld.amount)}</b>` : '');
  }

  function detailsCard(pn, editable) {
    const dis = editable ? '' : 'disabled';
    const needsVariance = pn.variance_reasons.length || pn.variance_explanation;
    const t = pn.pricing?.totals || {};
    const invoice = !pn.is_advance && pn.kind !== 'gst_release';
    const ld = t.ld;
    const ldOnNote = pn.note.ld_applicable && pn.kind !== 'gst_release';
    return `<div class="card"><header><h2>Pay Note</h2></header><div class="card-body">
      <form id="pn-details" class="${editable ? '' : 'is-readonly'}">
        <div class="field-row">
          <label class="field"><span>Date of preparation</span><input type="date" name="pay_note_date" value="${esc(pn.pay_note_date || '')}" ${dis}></label>
          ${pn.kind === 'milestone' ? `<label class="hstack field-align field">
            <input type="checkbox" name="is_advance" ${pn.is_advance ? 'checked' : ''} ${dis}> Advance, paid before the invoice</label>` : ''}
          ${pn.kind !== 'gst_release' ? `<label class="hstack field-align field">
            <input type="checkbox" name="is_final" ${pn.is_final ? 'checked' : ''} ${dis}> Final payment on this approval note</label>` : ''}
        </div>
        ${invoice ? `<div class="field-row">
          <label class="field"><span>Less: advance already paid, adjusted here (₹)</span>
            <input type="number" step="0.01" min="0" name="advance_override" class="auto-field" title="${AUTO_TITLE}"
              value="${pn.advance_override ?? ''}" placeholder="${money(t.advance_auto ?? pn.advance_adjusted)} auto" ${dis}>
            <small class="muted" data-advance-note>${advanceNote(pn, t)}</small></label>
        </div>` : ''}
        ${ldOnNote ? `<fieldset class="ld-box"><legend>Liquidated damages (LD)</legend>
          <p class="muted">${esc(pn.note.ld_terms)}</p>
          <div data-ld-final ${pn.is_final ? '' : 'hidden'}>
            <div class="field-row">
              <label class="field"><span>Agreed delivery / completion date</span><input type="date" name="ld_due_date" value="${esc(pn.ld_due_date || '')}" ${dis}></label>
              <label class="field"><span>Actual delivery / completion date</span><input type="date" name="ld_delivery_date" value="${esc(pn.ld_delivery_date || '')}" ${dis}></label>
              <label class="field"><span>LD on (bill value before GST, ₹)</span>
                <input type="number" step="0.01" min="0" name="ld_base_override" class="auto-field" title="${AUTO_TITLE}"
                  value="${pn.ld_base_override ?? ''}" placeholder="${money(ld?.base_auto ?? 0)} auto" ${dis}></label>
              <label class="field"><span>LD amount (₹)</span>
                <input type="number" step="0.01" min="0" name="ld_amount_override" class="auto-field" title="${AUTO_TITLE}"
                  value="${pn.ld_amount_override ?? ''}" placeholder="${money(ld?.auto ?? 0)} auto" ${dis}></label>
            </div>
            <p data-ld-preview>${ldPreview(ld)}</p>
            <label class="field"><span>LD remark ${ld?.overridden ? '<b>(required: the LD differs from the calculation)</b>' : ''}</span>
              <textarea name="ld_remark" rows="2" placeholder="For example: delay due to port congestion accepted by the site; LD reduced by mutual agreement." ${dis}>${esc(pn.ld_remark || '')}</textarea></label>
            <div class="hstack gap-3">
              ${editable ? `<button class="btn ${pn.ld_confirmed_at ? '' : 'primary'}" type="button" id="ld-apply">${pn.ld_confirmed_at ? 'Re-apply LD' : 'Apply LD'}</button>` : ''}
              ${editable && pn.ld_confirmed_at ? '<button class="btn ghost" type="button" id="ld-withdraw">Withdraw LD</button>' : ''}
              <span class="muted">${pn.ld_confirmed_at
                ? `Applied by ${esc(pn.ld_confirmed_name || '')} on ${fmtDateTime(pn.ld_confirmed_at)}: ₹${money(pn.ld_amount)} is deducted from this payment. Changing a date or amount needs it applied again.`
                : 'Not applied yet. The LD is deducted from this payment once you apply it.'}</span>
            </div>
          </div>
          <p class="muted" data-ld-not-final ${pn.is_final ? 'hidden' : ''}>LD is worked out on the final Pay Note. Tick “Final payment” if this is the last payment.</p>
        </fieldset>` : ''}
        ${pn.kind === 'unscheduled' ? `<label class="field"><span>Why this payment is outside the approved schedule</span>
          <textarea name="unscheduled_reason" rows="2" ${dis}>${esc(pn.unscheduled_reason || '')}</textarea></label>` : ''}
        ${needsVariance ? `<label class="field"><span>Variance from the approval — explanation ${pn.variance_reasons.length ? '<b>(required)</b>' : ''}</span>
          ${pn.variance_reasons.length ? `<ul class="muted">${pn.variance_reasons.map((v) => `<li>${esc(v)}</li>`).join('')}</ul>` : ''}
          <textarea name="variance_explanation" rows="2" placeholder="For example: approval was for 3 days; survey took 4 days. Confirmation from surveyor attached." ${dis}>${esc(pn.variance_explanation || '')}</textarea></label>` : ''}
        <label class="field"><span>Remarks</span><textarea name="remarks" rows="2" ${dis}>${esc(pn.remarks || '')}</textarea></label>
        ${editable ? '<button class="btn primary" type="submit">Save</button>' : ''}
      </form></div></div>`;
  }

  function advanceNote(pn, totals) {
    const left = pn.others_ledger.advances_unadjusted;
    if (!left) return 'No earlier advance is left to adjust.';
    const how = pn.pricing?.context?.advance?.final || el('pn-details')?.is_final?.checked
      ? 'the final payment clears what is left'
      : 'in proportion to the share of the order this note bills';
    return `Worked out: ₹${money(totals.advance_auto)} (${how}). ₹${money(left)} of earlier advances is not yet adjusted.`;
  }

  function detailsBody(form) {
    const body = { pay_note_date: form.pay_note_date.value, remarks: form.remarks.value };
    for (const name of ['advance_override', 'unscheduled_reason', 'variance_explanation', 'ld_due_date', 'ld_delivery_date', 'ld_base_override', 'ld_amount_override', 'ld_remark']) {
      if (form[name]) body[name] = form[name].value;
    }
    if (form.is_advance) body.is_advance = form.is_advance.checked;
    if (form.is_final) body.is_final = form.is_final.checked;
    return body;
  }

  function wireDetails(pn) {
    const form = el('pn-details');
    if (!form) return;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api.patch(`/paynotes/${pn.id}`, detailsBody(form));
        toast('Saved.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    form.addEventListener('input', () => recalcPayNote(pn));
    form.addEventListener('change', (event) => {
      if (event.target.name === 'is_final') {
        form.querySelector('[data-ld-final]')?.toggleAttribute('hidden', !event.target.checked);
        form.querySelector('[data-ld-not-final]')?.toggleAttribute('hidden', event.target.checked);
      }
      recalcPayNote(pn);
    });
    const ld = async (apply) => {
      try {
        await api.patch(`/paynotes/${pn.id}`, detailsBody(form));
        await api.post(`/paynotes/${pn.id}/ld`, { apply });
        toast(apply ? 'LD applied to this payment.' : 'LD withdrawn.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    };
    el('ld-apply')?.addEventListener('click', () => ld(true));
    el('ld-withdraw')?.addEventListener('click', () => ld(false));
  }

  // Who may type in each column. Every automatic figure can be overridden by
  // the preparer while preparing, and by Accounts at its step.
  const PREPARER_FIELDS = ['description', 'invoice_no', 'invoice_date', 'quantity', 'unit', 'rate', 'discount_pct', 'bill_override',
    'gst_rate', 'freight_amount', 'freight_gst_rate_override', 'tds_section', 'tds_rate', 'tds_base_override', 'freight_tds_rate_override', 'hold_gst', 'gst_on_hold_override', 'remarks'];
  const ACCOUNTS_FIELDS = ['bill_override', 'gst_rate', 'freight_gst_rate_override', 'tds_section', 'tds_rate', 'tds_base_override', 'freight_tds_rate_override', 'hold_gst', 'gst_on_hold_override'];
  // Override box → the automatic figure shown in it when empty.
  const AUTO_OF = {
    bill_override: (l) => l.bill_auto,
    tds_base_override: (l) => l.tds_base_auto,
    freight_gst_rate_override: (l) => l.gst_rate,
    freight_tds_rate_override: (l) => l.tds_rate,
    gst_on_hold_override: (l) => l.gst_on_hold_auto,
  };

  function linesCard(pn, preparerEdits, accountsEdits) {
    const can = (field) => (preparerEdits && PREPARER_FIELDS.includes(field)) || (accountsEdits && ACCOUNTS_FIELDS.includes(field));
    const input = (line, field, attrs = '', width = 80) => {
      const value = line[field] ?? '';
      return `<input name="${field}" value="${esc(value)}" ${attrs} style="width:${width}px" ${can(field) ? '' : 'disabled'}>`;
    };
    const num = (line, field, width = 80, step = '0.01') => input(line, field, `type="number" step="${step}"`, width);
    const auto = (line, field, width = 95, step = '0.01') => {
      const shown = AUTO_OF[field](line);
      return input(line, field, `type="number" step="${step}" min="0" class="auto-field" title="${AUTO_TITLE}" placeholder="${esc(field.includes('rate') ? `${n(shown)}` : money(shown))}"`, width);
    };
    // While it can be changed, show it priced as it would be saved now; once
    // it has moved on, show exactly what was saved.
    const editable = preparerEdits || accountsEdits;
    const priced = editable && pn.pricing
      ? computePayNote(pn.items, pn.pricing.context).lines
      : pn.items.map((l) => ({ ...l, bill_auto: l.bill_amount, tds_base_auto: l.tds_base, gst_rate: l.gst_rate, tds_rate: l.tds_rate, gst_on_hold_auto: l.gst_on_hold }));
    const more = (label, html) => `<label>${label}${html}</label>`;
    return `<div class="card"><header><h2>Lines — as per actual purchase</h2><span class="spacer"></span>
      ${editable ? info('Grey figures are worked out automatically: bill = qty × rate less the approved discount; freight takes the line’s GST and TDS rates; a 194Q TDS base counts only purchases above ₹50 lakh from this vendor this year (as recorded in Pay Notes). Type over any of them to correct it; clear the box to go back to automatic. Ticking Hold GST holds all of that line’s GST (and freight GST); type a smaller amount to hold only part.', { label: 'How the figures are worked out' }) : ''}
      <button class="btn small ghost" type="button" id="pn-more-all">Show every line's tax detail</button>
      ${preparerEdits ? '<button class="btn small" id="add-line">Add a line</button>' : ''}</header>
      <div class="card-body tight table-scroll ${editable ? '' : 'is-readonly'}">
      <table class="data pn-lines-table" id="pn-lines">
        <thead><tr><th>#</th><th>Description</th><th>Invoice no.</th><th>Invoice date</th><th>Qty / days</th><th>Unit</th><th>Rate</th>
          <th>Bill amount</th><th>GST %</th>
          <th class="right">Total payable<br><small class="muted">before TDS</small></th>
          <th title="Hold this line's GST back until a GST release Pay Note"><label class="nowrap"><input type="checkbox" id="hold-all" ${can('hold_gst') ? '' : 'disabled'} ${pn.items.length && pn.items.every((l) => l.hold_gst) ? 'checked' : ''}> Hold GST</label></th>
          <th class="right">Net payable</th><th class="shrink"></th></tr></thead>
        <tbody>${priced.map((line, index) => `<tr class="pn-line" data-line="${line.id ?? ''}" data-source="${line.source_note_item_id ?? ''}">
          <td>${index + 1}</td>
          <td>${input(line, 'description', '', 200)}<span class="pn-line-summary" data-summary>${esc(lineSummary(line))}</span></td>
          <td>${input(line, 'invoice_no', '', 96)}</td>
          <td>${input(line, 'invoice_date', 'type="date"', 128)}</td>
          <td>${num(line, 'quantity', 66, '0.001')}</td>
          <td>${input(line, 'unit', '', 48)}</td>
          <td>${num(line, 'rate', 86, '0.0001')}</td>
          <td>${auto(line, 'bill_override', 100)}</td>
          <td>${num(line, 'gst_rate', 52)}</td>
          <td class="num" data-total>${money(line.gross_amount)}</td>
          <td class="center"><input type="checkbox" name="hold_gst" ${line.hold_gst ? 'checked' : ''} ${can('hold_gst') ? '' : 'disabled'}></td>
          <td class="num" data-net>${money(line.net_payable)}</td>
          <td class="shrink nowrap"><button class="btn small ghost pn-more-btn" type="button" data-more aria-expanded="false" aria-label="Tax detail for line ${index + 1}" title="Discount, freight, TDS and GST on hold">${icon('chevron')}</button>${preparerEdits ? `<button class="btn small ghost icon-btn" type="button" data-remove-line aria-label="Remove line ${index + 1}">${icon('close')}</button>` : ''}</td>
        </tr>
        <tr class="pn-line-more" hidden><td colspan="13"><div class="pn-more-grid">
          ${more('Discount %', num(line, 'discount_pct', 60, '0.0001'))}
          ${more('Freight (₹)', num(line, 'freight_amount', 80))}
          ${more('Freight GST %', auto(line, 'freight_gst_rate_override', 60))}
          ${more('TDS section', input(line, 'tds_section', '', 70))}
          ${more('TDS %', num(line, 'tds_rate', 60, '0.001'))}
          ${more('TDS base (₹)', auto(line, 'tds_base_override', 105))}
          ${more('Freight TDS %', auto(line, 'freight_tds_rate_override', 60, '0.001'))}
          ${more('GST on hold (₹)', auto(line, 'gst_on_hold_override', 95))}
        </div></td></tr>`).join('')}</tbody>
      </table></div>
      <div class="pn-strip" id="pn-totals">${totalsText(pn)}</div>
      ${pn.note.gst_hold ? `<div class="pad-note card-body notice amber">The approval note holds GST${pn.note.gst_hold_remark ? `: ${esc(pn.note.gst_hold_remark)}` : ''}. Invoice lines start with GST held; untick a line to pay its GST now.</div>` : ''}
      ${preparerEdits ? '<div class="border-top card-body"><button class="btn primary" id="save-lines">Save lines</button></div>' : ''}
      ${accountsEdits && !preparerEdits ? `<div class="flex gap-3 items-end flex-wrap border-top card-body">
        ${!pn.is_advance && pn.kind !== 'gst_release' ? `<label class="m-0 field"><span>Advance adjusted (₹)</span>
          <input type="number" step="0.01" min="0" id="acc-advance" class="auto-field" title="${AUTO_TITLE}" value="${pn.advance_override ?? ''}" placeholder="${money(pn.pricing?.totals?.advance_auto ?? 0)} auto"></label>` : ''}
        <button class="btn primary" id="save-tax">Save tax treatment</button>
        <span class="muted">Accounts can correct TDS, its base, any automatic figure, and the GST to hold back.</span></div>` : ''}
    </div>`;
  }

  /** The folded figures of a line in a few words, under its description. */
  function lineSummary(line) {
    const parts = [];
    if (n(line.discount_pct)) parts.push(`Disc. ${n(line.discount_pct)}%`);
    if (n(line.freight_amount)) parts.push(`Freight ₹${money(line.freight_amount)}`);
    if (line.tds_section || n(line.tds_rate)) parts.push(`TDS ${line.tds_section || ''} ${n(line.tds_rate)}%`.replace(/\s+/g, ' '));
    if (n(line.gst_on_hold)) parts.push(`GST held ₹${money(line.gst_on_hold)}`);
    return parts.join(' · ');
  }

  /** The money on this Pay Note as a row of figures, with the fine print under it. */
  function totalsText(pn, t = null, unsaved = false) {
    const x = t || {
      bill_total: pn.bill_total, gst_total: pn.gst_total, gross_total: pn.gross_total, tds_total: pn.tds_total,
      gst_on_hold_total: pn.gst_on_hold_total, advance_adjusted: pn.advance_adjusted, ld_amount: pn.ld_amount, amount_payable: pn.amount_payable,
    };
    const figure = (label, value, tone = '', minus = false) => `<div class="figure ${tone}"><div class="label">${label}</div><div class="value small">${minus && n(value) ? '−' : ''}${money(value)}</div></div>`;
    const credit = n((t || pn.pricing?.totals)?.advance_tds_credit);
    const notes = [
      unsaved ? '<span class="muted">Figures include changes not saved yet.</span>' : '',
      t?.ld?.applies && !t.ld.applied && t.ld.amount ? `<span class="muted">LD of ₹${money(t.ld.amount)} is worked out but not applied yet.</span>` : '',
      credit ? `<span class="muted">TDS of ₹${money(credit)} was already deducted on the advance, so it is not deducted again.</span>` : '',
      tds194qText((t || pn.pricing?.totals)?.tds_194q),
    ].filter(Boolean);
    return `<div class="figures">
        ${figure('Bill', x.bill_total)}
        ${figure('GST', x.gst_total)}
        ${figure('Total payable', x.gross_total, 'accent')}
        ${figure('TDS', x.tds_total, 'minus', true)}
        ${n(x.gst_on_hold_total) ? figure('GST on hold', x.gst_on_hold_total, 'minus', true) : ''}
        ${n(x.advance_adjusted) ? figure('Advance adjusted', x.advance_adjusted, 'minus', true) : ''}
        ${n(x.ld_amount) ? figure('LD', x.ld_amount, 'minus', true) : ''}
        <div class="figure good"><div class="label">Net to pay now</div><div class="value">₹${money(x.amount_payable)}${unsaved ? '<span class="unsaved">unsaved</span>' : ''}</div></div>
      </div>
      <div class="pn-strip-notes">${notes.join('')}</div>`;
  }

  /** Where the vendor stands against the 194Q ₹50 lakh threshold. */
  function tds194qText(q) {
    if (!q) return '';
    const before = n(q.threshold_left_before);
    const after = n(q.threshold_left_after);
    const state = before <= 0
      ? 'the threshold was already crossed, so TDS applies to all of this Pay Note'
      : after > 0
        ? `₹${money(before - after)} of it is used by this Pay Note with no TDS; ₹${money(after)} is left before TDS starts`
        : `this Pay Note crosses it: TDS applies only to the part above the ₹${money(before)} that was left`;
    const advance = n(q.covered_by_advance) ? ` ₹${money(q.covered_by_advance)} of this bill was already counted (and taxed where due) with the advance.` : '';
    return `<div class="muted">194Q: purchases from this vendor earlier this year ₹${money(q.prior)} of the ₹${money(q.threshold)} threshold; ${state}.${advance}</div>`;
  }

  /** A line's fields, from its row and the folded row under it. */
  function readLine(tr) {
    const line = { id: tr.dataset.line ? Number(tr.dataset.line) : null, source_note_item_id: tr.dataset.source || null };
    const extra = tr.nextElementSibling?.classList.contains('pn-line-more') ? [tr.nextElementSibling] : [];
    for (const row of [tr, ...extra]) {
      row.querySelectorAll('input[name]').forEach((input) => { line[input.name] = input.type === 'checkbox' ? input.checked : input.value; });
    }
    return line;
  }

  const lineRows = (table) => [...table.querySelectorAll('tbody tr.pn-line')];

  /** Reprices everything on screen from what is typed now. */
  function recalcPayNote(pn) {
    const table = el('pn-lines');
    if (!table) return;
    const rows = lineRows(table);
    const read = rows.map(readLine);
    const { lines, totals } = computePayNote(read, liveContext(pn));
    rows.forEach((tr, index) => {
      const line = lines[index];
      const extra = tr.nextElementSibling;
      tr.querySelector('[data-total]').textContent = money(line.gross_amount);
      tr.querySelector('[data-net]').textContent = money(line.net_payable);
      tr.querySelector('[data-summary]').textContent = lineSummary({ ...read[index], gst_on_hold: line.gst_on_hold });
      for (const [field, autoOf] of Object.entries(AUTO_OF)) {
        const box = tr.querySelector(`[name=${field}]`) || extra?.querySelector(`[name=${field}]`);
        if (box) box.placeholder = field.includes('rate') ? `${n(autoOf(line))}` : money(autoOf(line));
      }
    });
    el('pn-totals').innerHTML = totalsText(pn, totals, true);
    const form = el('pn-details');
    if (form?.advance_override) form.advance_override.placeholder = `${money(totals.advance_auto)} auto`;
    const advanceHint = form?.querySelector('[data-advance-note]');
    if (advanceHint) advanceHint.textContent = advanceNote(pn, totals);
    if (totals.ld && form) {
      if (form.ld_base_override) form.ld_base_override.placeholder = `${money(totals.ld.base_auto)} auto`;
      if (form.ld_amount_override) form.ld_amount_override.placeholder = `${money(totals.ld.auto)} auto`;
      const preview = form.querySelector('[data-ld-preview]');
      if (preview) preview.innerHTML = ldPreview(totals.ld);
    }
  }

  function wireLines(pn, preparerEdits, accountsEdits) {
    const table = el('pn-lines');
    if (!table) return;
    table.addEventListener('input', () => recalcPayNote(pn));
    table.addEventListener('change', (event) => {
      if (event.target.id === 'hold-all') {
        table.querySelectorAll('tbody [name=hold_gst]:not(:disabled)').forEach((box) => { box.checked = event.target.checked; });
      }
      recalcPayNote(pn);
    });
    const toggle = (button, open) => {
      button.setAttribute('aria-expanded', String(open));
      button.closest('tr').nextElementSibling.hidden = !open;
    };
    table.querySelectorAll('[data-more]').forEach((button) => button.addEventListener('click', () => {
      toggle(button, button.getAttribute('aria-expanded') !== 'true');
    }));
    el('pn-more-all')?.addEventListener('click', (event) => {
      const buttons = [...table.querySelectorAll('[data-more]')];
      const open = buttons.some((button) => button.getAttribute('aria-expanded') !== 'true');
      buttons.forEach((button) => toggle(button, open));
      event.currentTarget.textContent = open ? 'Hide the tax detail' : 'Show every line\'s tax detail';
    });
    table.querySelectorAll('[data-remove-line]').forEach((button) => button.addEventListener('click', () => {
      const tr = button.closest('tr');
      tr.nextElementSibling?.remove();
      tr.remove();
      recalcPayNote(pn);
    }));
    el('add-line')?.addEventListener('click', async () => {
      const items = lineRows(table).map(readLine);
      const first = items[0] || {};
      items.push({
        description: 'New line', quantity: 1, rate: 0, gst_rate: 18, invoice_no: first.invoice_no || '', invoice_date: first.invoice_date || '',
        tds_section: first.tds_section || '', tds_rate: first.tds_rate || 0, hold_gst: Boolean(pn.note.gst_hold),
      });
      try {
        await api.put(`/paynotes/${pn.id}/items`, { items });
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    el('save-lines')?.addEventListener('click', async () => {
      try {
        await api.put(`/paynotes/${pn.id}/items`, { items: lineRows(table).map(readLine) });
        toast('Lines saved.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    el('save-tax')?.addEventListener('click', async () => {
      const items = lineRows(table).map(readLine).map((line) => Object.fromEntries(
        Object.entries(line).filter(([key]) => key === 'id' || ACCOUNTS_FIELDS.includes(key)),
      ));
      const body = { items };
      if (el('acc-advance')) body.advance_override = el('acc-advance').value;
      try {
        await api.put(`/paynotes/${pn.id}/accounts`, body);
        toast('Tax treatment saved. Confirm “Accounts verified” when done.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    el('acc-advance')?.addEventListener('input', () => {
      const context = liveContext(pn);
      if (context.advance) context.advance.override = el('acc-advance').value === '' ? null : el('acc-advance').value;
      const rows = lineRows(table).map(readLine);
      el('pn-totals').innerHTML = totalsText(pn, computePayNote(rows, context).totals, true);
    });
    if (!preparerEdits && !accountsEdits) table.querySelectorAll('input').forEach((input) => { input.disabled = true; });
  }

  function filesCard(pn) {
    const canAdd = (['draft', 'on_hold', 'rejected'].includes(pn.status) && (isAdmin() || isMe(pn.prepared_by)))
      || (['accounts', 'admin'].includes(state.user.role) && !['paid', 'cancelled'].includes(pn.status));
    const group = (kind, title) => {
      const files = pn.files.filter((f) => f.kind === kind);
      return `<h4>${title}</h4>${files.length ? `<ul class="filelist">${files.map((f) => `<li>
        <a href="/api/files/${f.id}" target="_blank" rel="noopener">${esc(f.original_name)}</a>
        <span class="muted">${fmtDateTime(f.uploaded_at)}</span>
        ${canAdd && (isMe(f.uploaded_by) || isAdmin()) ? `<button class="btn small ghost" data-remove-file="${f.id}">Remove</button>` : ''}
      </li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}`;
    };
    return `<div class="card"><header><h2>Invoice and supporting documents</h2><span class="spacer"></span>
      <span class="muted text-sm">For checking online; not printed with the Pay Note</span></header><div class="card-body">
      <div class="grid-2">
        <div>${group('invoice', 'Vendor invoice')}</div>
        <div>${group('supporting', 'Supporting documents')}</div>
      </div>
      ${canAdd ? `<form id="pn-upload" class="upload-row">
        <label class="m-0 field"><span>Add as</span>
          <select name="kind"><option value="invoice">Vendor invoice</option><option value="supporting">Supporting document</option></select></label>
        ${dropZone({ id: 'pn-dropzone', title: 'Drop files here, or click to choose', hint: 'They upload straight away.' })}
      </form>` : ''}
    </div></div>`;
  }

  function wireFiles(pn) {
    const form = el('pn-upload');
    wireDropZone(el('pn-dropzone'), async (files) => {
      const body = new FormData();
      body.append('kind', form.kind.value);
      for (const file of files) body.append('files', file);
      const zone = el('pn-dropzone');
      zone.classList.add('busy');
      try {
        await api.upload(`/paynotes/${pn.id}/files`, body);
        toast(`Uploaded ${files.length} file${files.length === 1 ? '' : 's'}.`, 'good');
        await refresh(pn.id);
      } catch (error) {
        zone.classList.remove('busy');
        showError(error);
      }
    });
    view().querySelectorAll('[data-remove-file]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await api.del(`/paynotes/${pn.id}/files/${button.dataset.removeFile}`);
        await refresh(pn.id);
      } catch (error) { showError(error); }
    }));
  }

  function accountsCard(pn, editable) {
    const dis = editable ? '' : 'disabled';
    const verified = Boolean(pn.accounts_verified_at);
    return `<div class="card"><header><h2>Accounts</h2></header><div class="card-body">
      <form id="pn-accounts" class="${editable ? '' : 'is-readonly'}">
        ${pn.exceeds_approved ? `<label class="field"><span><b>Purchases exceed the approved value</b> — Accounts acknowledgement (required)</span>
          <textarea name="excess_ack_remark" rows="2" ${dis}>${esc(pn.excess_ack_remark || '')}</textarea></label>` : ''}
        <label class="field"><span>Accounts remark</span><textarea name="accounts_remark" rows="2" ${dis}>${esc(pn.accounts_remark || '')}</textarea></label>
        ${editable ? '<button class="btn" type="submit">Save remarks</button>' : ''}
      </form>
      <div class="hstack gap-3 mt-2">
        ${editable ? `<button class="btn primary" id="pn-accounts-verify">${verified ? 'Update verifying person' : 'Accounts verified'}</button>` : ''}
        <span class="muted">${verified ? `Verified by ${esc(pn.accounts_signer_name)} on ${fmtDateTime(pn.accounts_verified_at)}. Any later change clears this.` : 'Not verified yet. Accounts must verify before approving its step.'}</span>
      </div>
    </div></div>`;
  }

  function wireAccounts(pn) {
    el('pn-accounts')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const f = event.target;
      try {
        await api.put(`/paynotes/${pn.id}/accounts`, {
          accounts_remark: f.accounts_remark.value,
          ...(f.excess_ack_remark ? { excess_ack_remark: f.excess_ack_remark.value } : {}),
        });
        toast('Saved.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    el('pn-accounts-verify')?.addEventListener('click', async () => {
      const confirm = async (body) => {
        await api.post(`/paynotes/${pn.id}/accounts/confirm`, body);
        toast('Accounts verification recorded.', 'good');
        await refresh(pn.id);
      };
      if (signsAsSelf()) {
        confirm({}).catch(showError);
        return;
      }
      openModal('Confirm Accounts verification', `
        <p class="muted">Enter the name of the person who checked this Pay Note. It is printed on the Accounts signature.</p>
        <form id="pn-confirm-form">
          <div class="field"><span>Name of person checking</span>
            <input name="reviewer_name" required maxlength="120" value="${esc(pn.accounts_signer_name || '')}"></div>
          <button class="btn primary wide" type="submit">Confirm</button>
        </form>`);
      el('pn-confirm-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        try {
          await confirm({ reviewer_name: event.target.reviewer_name.value });
          closeModal();
        } catch (error) { showError(error); }
      });
    });
  }

  /** The decision card on the Working detail, with the progress beside the ledger. */
  function workflowCard(pn, preparerEdits, myTurn) {
    return `<div id="decision-panel">${pnDecisionCard(pn, preparerEdits, myTurn, false, false, false)}${pnProgressCard(pn)}</div>`;
  }

  /** The step open for the signed-in person, if any. */
  const myOpenStep = (pn) => pn.steps.find((step) => step.decision === 'pending'
    && (isAdmin() || (STAGE_ROLE[step.step_type] === state.user.role
      && (step.assignee_id == null || isMe(step.assignee_id) || step.step_type === 'accounts'))));

  function pnDecisionCard(pn, preparerEdits, myTurn, accountsEdits, canPay, onDocument) {
    const step = myTurn ? myOpenStep(pn) : null;
    const toDetail = (text) => `<div class="notice info">${text} <a href="#paynote/${pn.id}/detail">Open Working detail →</a></div>`;
    const [label] = PN_STATUS[pn.status] || [humanize(pn.status)];
    const status = myTurn || preparerEdits ? ''
      : `<p class="decision-status">${esc(label)}.${['pending_check', 'pending_verify', 'pending_approval'].includes(pn.status) ? ' Nothing is needed from you.' : ''}</p>`;
    return decisionPanel({
      myTurn,
      stageLabel: STAGE_LABEL[step?.step_type] || '',
      days: daysSince(step?.created_at || pn.submitted_at),
      facts: [
        ['To pay', `₹${money(pn.amount_payable)}`],
        ['Vendor', esc(pn.note.vendor_name || '')],
        ['Type', esc(`${KIND_LABEL[pn.kind] || humanize(pn.kind)}${pn.is_advance ? ' · advance' : ''}`)],
        ['Approval note', `<a href="#notes/${pn.note_id}">${esc(pn.note.note_no || 'Open')}</a>`],
      ],
      notices: onDocument
        ? `${accountsEdits && state.user.role === 'accounts' ? toDetail('Verify the lines, TDS and the invoice before approving.') : ''}${canPay ? toDetail('Approved. Record the payment on the form.') : ''}`
        : '',
      canRequestEdits: myTurn,
      body: `${status}${preparerActions(pn, preparerEdits)}`,
    });
  }

  function preparerActions(pn, preparerEdits) {
    if (!preparerEdits) return '';
    const neverSubmitted = pn.status === 'draft' && !pn.steps.length;
    return `${pn.readiness.canSubmit
        ? `<button class="btn primary wide" id="pn-submit">${pn.edit_request_pending ? 'Resubmit for all approvals' : 'Submit for approval'}</button>`
        : '<p class="muted">Complete the items listed at the top to submit.</p>'}
      ${['on_hold', 'rejected'].includes(pn.status) && !pn.edit_request_pending ? '<button class="mt-2 btn wide" id="pn-resume">Put it back into the flow</button>' : ''}
      <div class="mt-3">${neverSubmitted ? '<button class="btn small danger" id="pn-delete">Delete draft</button>' : '<button class="btn small danger" id="pn-cancel">Cancel this Pay Note</button>'}</div>`;
  }

  function pnProgressCard(pn) {
    const pending = pn.steps.filter((step) => step.decision === 'pending');
    const firstOrder = pending.length ? Math.min(...pending.map((step) => Number(step.step_order) || 0)) : null;
    const items = [
      { label: 'Prepared', who: esc(pn.prepared_by_name || '—'), state: 'done', word: 'Done', when: fmtDateTime(pn.created_at) },
      ...pn.steps.map((step) => ({
        label: STAGE_LABEL[step.step_type] || humanize(step.step_type),
        who: esc(step.step_type === 'accounts' && pn.accounts_signer_name ? pn.accounts_signer_name : step.assignee_name || 'Anyone holding the role'),
        state: stepState(step.decision, ['pending_check', 'pending_verify', 'pending_approval'].includes(pn.status)
          && step.decision === 'pending' && Number(step.step_order) === firstOrder, pn.edit_request_pending && step.decision === 'pending'),
        when: step.decided_at ? fmtDateTime(step.decided_at) : '',
        note: step.comments || '',
      })),
    ];
    if (['pending_payment', 'paid'].includes(pn.status)) {
      items.push({ label: 'Payment', who: 'Accounts', state: pn.status === 'paid' ? 'paid' : 'current', word: pn.status === 'paid' ? 'Paid' : 'To be paid' });
    }
    return `<div class="card"><header><h3>Approval progress</h3></header><div class="card-body">${stepper(items)}</div></div>`;
  }

  function wireWorkflow(pn) {
    el('pn-submit')?.addEventListener('click', () => {
      if (pn.edit_request_pending) {
        api.post(`/paynotes/${pn.id}/submit`, {}).then(() => { toast('Resubmitted for all approvals.', 'good'); return refresh(pn.id); }).catch(showError);
        return;
      }
      assignmentDialog({
        title: 'Submit Pay Note for approval',
        intro: 'Checker and Accounts review together, then verification, the Managing Director and the Chairman.',
        stages: STAGES,
        labels: STAGE_LABEL,
        suggested: pn.suggested_assignments,
        onSubmit: async (assignments) => {
          await api.post(`/paynotes/${pn.id}/submit`, { assignments });
          toast('Submitted. Accounts has been notified in their inbox.', 'good');
          await refresh(pn.id);
        },
      });
    });
    el('pn-resume')?.addEventListener('click', () => api.post(`/paynotes/${pn.id}/resume`, {}).then(() => refresh(pn.id)).catch(showError));
    el('pn-delete')?.addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Delete this draft Pay Note?', body: 'The draft and its lines will be removed.', confirmLabel: 'Delete', danger: true })) return;
      try {
        await api.del(`/paynotes/${pn.id}`);
        toast('Draft deleted.', 'good');
        go(`#paynotes/${pn.note_id}`);
      } catch (error) { showError(error); }
    });
    el('pn-cancel')?.addEventListener('click', () => {
      openModal('Cancel this Pay Note', `<form id="pn-cancel-form">
        <div class="field"><span>Reason</span><textarea name="reason" rows="2" required></textarea></div>
        <button class="btn danger wide" type="submit">Cancel the Pay Note</button></form>`);
      el('pn-cancel-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        try {
          await api.post(`/paynotes/${pn.id}/cancel`, { reason: event.target.reason.value });
          closeModal();
          await refresh(pn.id);
        } catch (error) { showError(error); }
      });
    });
    const step = myOpenStep(pn);
    wireDecision({
      subject: shortNo(pn.pay_note_no) || 'this Pay Note',
      stageLabel: STAGE_LABEL[step?.step_type] || '',
      decide: (decision, comments) => api.post(`/paynotes/${pn.id}/decision`, { decision, comments }),
      requestEdits: (text) => api.post(`/paynotes/${pn.id}/request-edits`, { request_text: text }),
    });
  }

  function ledgerCard(pn) {
    const l = pn.summary.ledger;
    const row = (label, value, strong = false) => `<tr><td>${label}</td><td class="num">${strong ? `<b>${value}</b>` : value}</td></tr>`;
    return `<div class="card"><header><h2>Where the note stands</h2></header><div class="card-body tight">
      <table class="data fit">
        ${row('Approved (gross)', money(l.approved_gross))}
        ${row('Approved net payable', money(l.approved_net))}
        ${row('Purchased to date (invoiced)', money(l.purchased_gross))}
        ${row('Paid to date', money(l.paid))}
        ${row('In approval / to be paid', money(l.in_flight))}
        ${l.gst_hold_outstanding ? row('GST on hold', money(l.gst_hold_outstanding)) : ''}
        ${l.ld_deducted ? row('LD deducted', money(l.ld_deducted)) : ''}
        ${row('Balance', money(l.balance), true)}
      </table>
      <div class="card-body"><a href="#paynotes/${pn.note_id}">All Pay Notes on this note →</a></div>
    </div></div>`;
  }

  function paymentCard(pn, canPay) {
    const remaining = r2(n(pn.amount_payable) - n(pn.paid_amount));
    return `<div class="card"><header><h2>Payment</h2></header><div class="card-body">
      ${pn.payments.length ? `<table class="data"><thead><tr><th>Paid on</th><th>From company</th><th>Account</th><th>Mode</th><th>UTR / reference</th>
        <th class="right">Amount</th><th>Recorded by</th><th></th></tr></thead><tbody>
        ${pn.payments.map((p) => `<tr><td>${fmtDate(p.paid_on)}</td><td>${esc(p.paid_from_company)}</td><td>${esc(p.paid_from_account)}</td>
          <td>${esc(p.payment_mode)}</td><td class="mono">${esc(p.utr_reference || '—')}</td><td class="num">${money(p.amount)}</td>
          <td>${esc(p.recorded_by_name || '')}</td>
          <td>${['accounts', 'admin'].includes(state.user.role) && pn.note.status === 'approved' ? `<button class="btn small ghost" data-remove-payment="${p.id}">Remove</button>` : ''}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No payment recorded yet.</p>'}
      <p>To pay ₹${money(pn.amount_payable)} · paid ₹${money(pn.paid_amount)} · <b>remaining ₹${money(remaining)}</b></p>
      ${canPay ? `<form id="pn-pay" class="flex-wrap field-row">
        <label class="field"><span>Paid from (company)</span><input name="paid_from_company" required></label>
        <label class="field"><span>Bank account</span><input name="paid_from_account" required></label>
        <label class="field"><span>Mode</span><select name="payment_mode"><option>NEFT/RTGS</option><option>Cheque</option><option>IMPS</option><option>DD</option><option>Other</option></select></label>
        <label class="field"><span>UTR / cheque no.</span><input name="utr_reference"></label>
        <label class="field"><span>Paid on</span><input type="date" name="paid_on" required value="${new Date().toISOString().slice(0, 10)}"></label>
        <label class="field"><span>Amount (₹)</span><input type="number" step="0.01" name="amount" required value="${remaining}"></label>
        <label class="field"><span>Remarks</span><input name="remarks"></label>
        <div class="self-end"><button class="btn primary" type="submit">Record payment</button></div>
      </form>` : ''}
    </div></div>`;
  }

  /**
   * The original (hard copy) invoice. Payment runs on the soft copy; Accounts
   * records the original when it arrives, and the approval note can be closed
   * only once every original is in.
   */
  function originalInvoiceCard(pn) {
    if (!hasInvoice(pn) || ['cancelled', 'rejected'].includes(pn.status)) return '';
    const canMark = ['accounts', 'admin'].includes(state.user.role) && pn.note.status !== 'closed';
    const received = pn.hard_copy_received_on;
    return `<div class="card"><header><h2>Original invoice (hard copy)</h2></header><div class="card-body">
      ${received
        ? `<p><span class="badge good">Received</span> on <b>${fmtDate(received)}</b>${pn.hard_copy_received_name ? `, recorded by ${esc(pn.hard_copy_received_name)}` : ''}.</p>
           ${pn.hard_copy_remark ? `<p class="muted">${esc(pn.hard_copy_remark)}</p>` : ''}
           ${canMark ? '<button class="btn small ghost" id="original-unmark">Not received after all</button>' : ''}`
        : `<p><span class="badge hold">Awaited</span> Payment can go ahead on the soft copy; the approval note cannot be closed until Accounts receives the original.</p>
           ${canMark ? `<form id="original-form" class="flex-wrap field-row">
             <label class="field"><span>Received on</span><input type="date" name="received_on" required value="${new Date().toISOString().slice(0, 10)}"></label>
             <label class="flex-1 field"><span>Remark</span><input name="remark" placeholder="e.g. by courier, filed in Accounts"></label>
             <div class="self-end"><button class="btn primary" type="submit">Mark original received</button></div>
           </form>` : ''}`}
    </div></div>`;
  }

  function wireOriginalInvoice(pn) {
    el('original-form')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api.post(`/paynotes/${pn.id}/original-invoice`, { received: true, ...Object.fromEntries(new FormData(event.target)) });
        toast('Original invoice recorded.', 'good');
        await refresh(pn.id);
        ctx.refreshInboxCount();
      } catch (error) { showError(error); }
    });
    el('original-unmark')?.addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Mark the original invoice as not received?', confirmLabel: 'Mark not received' })) return;
      try {
        await api.post(`/paynotes/${pn.id}/original-invoice`, { received: false });
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
  }

  function wirePayments(pn) {
    el('pn-pay')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const { pay_note: updated } = await api.post(`/paynotes/${pn.id}/payments`, Object.fromEntries(new FormData(event.target)));
        toast(updated.status === 'paid' ? 'Paid in full.' : 'Payment recorded.', 'good');
        await refresh(pn.id);
        ctx.refreshInboxCount();
      } catch (error) { showError(error); }
    });
    view().querySelectorAll('[data-remove-payment]').forEach((button) => button.addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Remove this payment entry?', confirmLabel: 'Remove', danger: true })) return;
      try {
        await api.del(`/paynotes/${pn.id}/payments/${button.dataset.removePayment}`);
        await refresh(pn.id);
      } catch (error) { showError(error); }
    }));
  }

  return { renderList, renderNotePayments, renderPayNote };
}

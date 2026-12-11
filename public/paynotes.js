// Pay Notes screens: the list of approved notes being paid, one note's
// payments and closure, and the Pay Note itself.
//
// app.js hands over its helpers through mountPayNotes(), so these screens
// look and behave like the rest of AppNote.

import { computePayNote } from '/shared/paynote-calc.js';

export function mountPayNotes(ctx) {
  const {
    api, esc, money, fmtDate, fmtDateTime, go, state, view, el, loading, toast, showError,
    openModal, closeModal, downloadFile, STAGE_LABEL, STAGE_ROLE, signsAsSelf, debounce, truncate,
    pdfPane, wirePdfPane,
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
    const [label, cls] = PN_STATUS[status] || [status, 'draft'];
    return `<span class="badge ${editsRequested ? 'hold' : cls}">${esc(editsRequested ? 'Edits required' : label)}</span>`;
  };
  const paymentBadge = (status) => `<span class="badge ${PAYMENT_STATUS_CLASS[status.key] || 'draft'}">${esc(status.label)}</span>`;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const r2 = (value) => Math.round(n(value) * 100) / 100;
  const shortNo = (payNoteNo) => String(payNoteNo || '').split('/').pop();
  const isMe = (id) => Number(id) === Number(state.user.id);
  const isAdmin = () => state.user.role === 'admin';

  // ---------------------------------------------------------------------------
  // The list
  // ---------------------------------------------------------------------------

  async function renderList() {
    loading();
    const { notes } = await api.get('/paynotes');
    view().innerHTML = `
      <div class="toolbar">
        <h1>Pay Notes</h1>
        <div class="spacer"></div>
        <select id="pn-filter">
          <option value="">Open and closed</option>
          <option value="approved">In payment</option>
          <option value="pending_closure">Closure sign-off</option>
          <option value="closed">Closed</option>
        </select>
        <input type="search" id="pn-search" placeholder="Search number, subject or vendor…">
      </div>
      <p class="muted">Every fully approved note has a row here. Open one to raise its Pay Notes, follow their approval and payment, and close the note once it is paid.</p>
      <div class="card"><div class="card-body tight" id="pn-list">${listTable(notes)}</div></div>`;

    const refresh = debounce(async () => {
      const q = el('pn-search').value.trim();
      const status = el('pn-filter').value;
      const params = new URLSearchParams();
      if (q) params.set('search', q);
      if (status) params.set('status', status);
      const result = await api.get(`/paynotes?${params}`);
      el('pn-list').innerHTML = listTable(result.notes);
      wireListRows();
    }, 250);
    el('pn-search').addEventListener('input', refresh);
    el('pn-filter').addEventListener('change', refresh);
    wireListRows();
  }

  function wireListRows() {
    view().querySelectorAll('tr[data-note]').forEach((tr) => tr.addEventListener('click', () => go(`#paynotes/${tr.dataset.note}`)));
  }

  function listTable(notes) {
    if (!notes.length) {
      return '<div class="empty"><h3>No approved notes yet</h3><p>A note appears here once its final approval is given.</p></div>';
    }
    return `<table class="data">
      <thead><tr><th>Approval note</th><th>Subject</th><th>Vendor</th><th>Approved</th>
        <th class="right">Approved net</th><th class="right">Paid</th><th class="right">In flight</th>
        <th class="right">Balance</th><th class="center">Pay Notes</th><th>Payment</th></tr></thead>
      <tbody>${notes.map((note) => `
        <tr data-note="${note.id}" class="clickable">
          <td class="mono nowrap">${esc(note.note_no || `#${note.id}`)}</td>
          <td>${esc(truncate(note.subject, 60))}</td>
          <td>${esc(note.selected_vendor || '—')}</td>
          <td class="nowrap">${fmtDate(note.approved_at)}</td>
          <td class="num">${money(note.approved_net, 0)}</td>
          <td class="num">${money(note.paid, 0)}</td>
          <td class="num">${note.in_flight ? money(note.in_flight, 0) : '—'}</td>
          <td class="num">${money(note.balance, 0)}</td>
          <td class="center">${note.pay_note_count}</td>
          <td>${paymentBadge(note.payment_status)}</td>
        </tr>`).join('')}</tbody></table>`;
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
      <div class="toolbar">
        <button class="btn ghost" id="back-list">← Pay Notes</button>
        <h1 style="margin:0">${esc(note.note_no || `Note #${note.id}`)}</h1>
        ${paymentBadge(summary.status)}
        <div class="spacer"></div>
        <button class="btn" id="open-note">Open approval note</button>
        <button class="btn" id="download-bundle">Print bundle (note + Pay Notes)</button>
      </div>
      <p><b>${esc(note.vendor_name || '—')}</b> · ${esc(note.subject || '')}</p>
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
            : '<div class="empty"><p>The approval note has no payment schedule. Use “Raise unscheduled Pay Note”.</p></div>'}
        </div>
      </div>

      <div class="card">
        <header><h2>Pay Notes</h2></header>
        <div class="card-body tight">${payNotesTable(summary.pay_notes)}</div>
      </div>

      ${closureCard(data)}`;

    el('back-list').addEventListener('click', () => go('#paynotes'));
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
          <label style="display:flex;gap:8px;align-items:center;margin:10px 0">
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
    if (!list.length) return '<div class="empty"><p>No Pay Notes raised yet.</p></div>';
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
          <div style="display:flex;gap:8px">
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
    const list = `<ul class="checklist">${checks.map(([ok, label]) => `<li class="${ok ? 'ok' : 'todo'}">${ok ? '✓' : '•'} ${label}</li>`).join('')}</ul>`;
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

  function closureTimeline(steps) {
    return `<ul class="timeline">${steps.map((step) => `<li>
      <span class="dot ${step.decision}"></span>
      <div class="what"><b>${esc(CLOSURE_LABEL[step.step_type] || step.step_type)}</b> — ${esc(step.assignee_name || 'anyone holding the role')}
        <span class="badge ${step.decision === 'approved' ? 'approved' : step.decision === 'rejected' ? 'rejected' : 'pending'}">${step.decision === 'pending' ? 'waiting' : step.decision}</span>
        ${step.comments ? `<div class="muted">${esc(step.comments)}</div>` : ''}
        <div class="when">${step.decided_at ? fmtDateTime(step.decided_at) : ''}</div></div></li>`).join('')}</ul>`;
  }

  function wireClosure(data) {
    const noteId = data.note.id;
    el('close-note')?.addEventListener('click', async () => {
      const reason = el('closure-reason')?.value.trim() || undefined;
      if (el('closure-reason') && !reason) { toast('Give the reason for closing the note short.', 'bad'); return; }
      if (!window.confirm(reason ? 'Short-close this approval note? This cannot be undone here.' : 'Close this approval note? This cannot be undone here.')) return;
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
      && STAGE_ROLE[s.step_type] === state.user.role && (s.assignee_id == null || isMe(s.assignee_id)));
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
      <div class="toolbar">
        <button class="btn ghost" id="back-note">← ${esc(pn.note.note_no || 'Note')}</button>
        <h1 style="margin:0">${esc(shortNo(pn.pay_note_no))}</h1>
        ${pnBadge(pn.status, pn.edit_request_pending)}
        <span class="badge ${pn.kind === 'unscheduled' ? 'bad' : 'draft'}">${esc(KIND_LABEL[pn.kind])}${pn.is_advance ? ' · advance' : ''}</span>
        ${pn.exceeds_approved ? '<span class="badge bad">Over approval</span>' : ''}
        <div class="spacer"></div>
        <button class="btn" id="download-pn">Download PDF</button>
      </div>
      <p><b>${esc(pn.note.vendor_name || '—')}</b> · ${esc(pn.note.subject || '')} · ${esc(pn.milestone_snapshot?.milestone || '')}</p>

      ${readinessBlock(pn, preparerEdits, pnView === 'document')}

      <div class="tabs">
        <button class="tab ${pnView === 'document' ? 'active' : ''}" data-pn-view="document">Document</button>
        <button class="tab ${pnView === 'detail' ? 'active' : ''}" data-pn-view="detail">Working detail</button>
      </div>

      ${pnView === 'document' ? documentView(pn, preparerEdits, myTurn, accountsEdits, canPay) : detailView(pn, preparerEdits, accountsEdits, myTurn, canPay)}`;

    el('back-note').addEventListener('click', () => go(`#paynotes/${pn.note_id}`));
    el('download-pn').addEventListener('click', (event) => downloadFile(event.currentTarget, `/api/paynotes/${pn.id}/document`, `Pay-Note-${pn.id}.pdf`));
    view().querySelectorAll('[data-pn-view]').forEach((button) => {
      button.addEventListener('click', () => go(`#paynote/${pn.id}/${button.dataset.pnView}`));
    });

    if (pnView === 'document') {
      wirePdfPane();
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
  }

  /**
   * The Pay Note as it will be printed, with the decision and the note's
   * ledger beside it. Work that has to be done on the form is linked from here.
   */
  function documentView(pn, preparerEdits, myTurn, accountsEdits, canPay) {
    const toDetail = (text) => `<div class="notice info">${text} <a href="#paynote/${pn.id}/detail">Open Working detail →</a></div>`;
    return `
      <div class="doc-review">
        ${pdfPane(`/api/paynotes/${pn.id}/document?inline=1`, 'Pay Note')}
        <aside class="doc-review-side">
          ${accountsEdits && state.user.role === 'accounts' ? toDetail('Verify the lines, TDS and the invoice on the form before approving.') : ''}
          ${canPay ? toDetail('This Pay Note is approved. Record the payment on the form.') : ''}
          ${workflowCard(pn, preparerEdits, myTurn)}
          ${ledgerCard(pn)}
        </aside>
      </div>`;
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
      ${originalInvoiceCard(pn)}`;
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
      <form id="pn-details">
        <div class="field-row">
          <label class="field"><span>Date of preparation</span><input type="date" name="pay_note_date" value="${esc(pn.pay_note_date || '')}" ${dis}></label>
          ${pn.kind === 'milestone' ? `<label class="field" style="display:flex;gap:8px;align-items:center;padding-top:20px">
            <input type="checkbox" name="is_advance" ${pn.is_advance ? 'checked' : ''} ${dis}> Advance, paid before the invoice</label>` : ''}
          ${pn.kind !== 'gst_release' ? `<label class="field" style="display:flex;gap:8px;align-items:center;padding-top:20px">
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
            <div style="display:flex;gap:12px;align-items:center">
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
    const priced = (preparerEdits || accountsEdits) && pn.pricing
      ? computePayNote(pn.items, pn.pricing.context).lines
      : pn.items.map((l) => ({ ...l, bill_auto: l.bill_amount, tds_base_auto: l.tds_base, gst_rate: l.gst_rate, tds_rate: l.tds_rate, gst_on_hold_auto: l.gst_on_hold }));
    const showFreight = pn.items.some((l) => n(l.freight_amount)) || preparerEdits;
    const showDiscount = pn.items.some((l) => n(l.discount_pct));
    return `<div class="card"><header><h2>Lines — as per actual purchase</h2><span class="spacer"></span>
      ${preparerEdits ? '<button class="btn small" id="add-line">Add a line</button>' : ''}</header>
      <div class="card-body tight table-scroll">
      <table class="data" id="pn-lines">
        <thead><tr><th>#</th><th>Description</th><th>Invoice no.</th><th>Invoice date</th><th>Qty / days</th><th>Unit</th><th>Rate</th>
          ${showDiscount ? '<th>Disc. %</th>' : ''}<th>Bill amount</th><th>GST %</th>${showFreight ? '<th>Freight</th><th>Freight GST %</th>' : ''}
          <th class="right">Total payable<br><small class="muted">before TDS</small></th>
          <th>TDS section</th><th>TDS %</th><th>TDS base</th>${showFreight ? '<th>Freight TDS %</th>' : ''}
          <th title="Hold this line's GST back until a GST release Pay Note"><label style="white-space:nowrap"><input type="checkbox" id="hold-all" ${can('hold_gst') ? '' : 'disabled'} ${pn.items.length && pn.items.every((l) => l.hold_gst) ? 'checked' : ''}> Hold GST</label></th><th>GST on hold</th>
          <th class="right">Net payable</th><th></th></tr></thead>
        <tbody>${priced.map((line, index) => `<tr data-line="${line.id ?? ''}" data-source="${line.source_note_item_id ?? ''}">
          <td>${index + 1}</td>
          <td>${input(line, 'description', '', 220)}</td>
          <td>${input(line, 'invoice_no', '', 100)}</td>
          <td>${input(line, 'invoice_date', 'type="date"', 130)}</td>
          <td>${num(line, 'quantity', 70, '0.001')}</td>
          <td>${input(line, 'unit', '', 50)}</td>
          <td>${num(line, 'rate', 90, '0.0001')}</td>
          ${showDiscount ? `<td>${num(line, 'discount_pct', 60, '0.0001')}</td>` : `<td hidden>${num(line, 'discount_pct', 60, '0.0001')}</td>`}
          <td>${auto(line, 'bill_override', 105)}</td>
          <td>${num(line, 'gst_rate', 55)}</td>
          ${showFreight ? `<td>${num(line, 'freight_amount', 80)}</td><td>${auto(line, 'freight_gst_rate_override', 60)}</td>` : ''}
          <td class="num" data-total>${money(line.gross_amount)}</td>
          <td>${input(line, 'tds_section', '', 70)}</td>
          <td>${num(line, 'tds_rate', 60, '0.001')}</td>
          <td>${auto(line, 'tds_base_override', 105)}</td>
          ${showFreight ? `<td>${auto(line, 'freight_tds_rate_override', 60, '0.001')}</td>` : ''}
          <td class="center"><input type="checkbox" name="hold_gst" ${line.hold_gst ? 'checked' : ''} ${can('hold_gst') ? '' : 'disabled'}></td>
          <td>${auto(line, 'gst_on_hold_override', 95)}</td>
          <td class="num" data-net>${money(line.net_payable)}</td>
          <td>${preparerEdits ? '<button class="btn small ghost" data-remove-line>✕</button>' : ''}</td>
        </tr>`).join('')}</tbody>
        <tfoot>
          <tr><td colspan="99" class="right" id="pn-totals">${totalsText(pn)}</td></tr>
        </tfoot>
      </table></div>
      ${pn.note.gst_hold ? `<div class="card-body notice amber" style="margin:8px 12px">The approval note holds GST${pn.note.gst_hold_remark ? `: ${esc(pn.note.gst_hold_remark)}` : ''}. Invoice lines start with GST held; untick a line to pay its GST now.</div>` : ''}
      ${preparerEdits || accountsEdits ? '<div class="card-body muted">Ticking Hold GST holds all of that line’s GST (and freight GST); type a smaller amount to hold only part. Grey figures are worked out automatically: bill = qty × rate less the approved discount; freight takes the line’s GST and TDS rates; a 194Q TDS base counts only purchases above ₹50 lakh from this vendor this year (as recorded in Pay Notes). Type over any of them to correct it; clear the box to go back to automatic.</div>' : ''}
      ${preparerEdits ? '<div class="card-body"><button class="btn primary" id="save-lines">Save lines</button></div>' : ''}
      ${accountsEdits && !preparerEdits ? `<div class="card-body" style="display:flex;gap:12px;align-items:end;flex-wrap:wrap">
        ${!pn.is_advance && pn.kind !== 'gst_release' ? `<label class="field" style="margin:0"><span>Advance adjusted (₹)</span>
          <input type="number" step="0.01" min="0" id="acc-advance" class="auto-field" title="${AUTO_TITLE}" value="${pn.advance_override ?? ''}" placeholder="${money(pn.pricing?.totals?.advance_auto ?? 0)} auto"></label>` : ''}
        <button class="btn primary" id="save-tax">Save tax treatment</button>
        <span class="muted">Accounts can correct TDS, its base, any automatic figure, and the GST to hold back.</span></div>` : ''}
    </div>`;
  }

  function totalsText(pn, t = null, unsaved = false) {
    const x = t || {
      bill_total: pn.bill_total, gst_total: pn.gst_total, gross_total: pn.gross_total, tds_total: pn.tds_total,
      gst_on_hold_total: pn.gst_on_hold_total, advance_adjusted: pn.advance_adjusted, ld_amount: pn.ld_amount, amount_payable: pn.amount_payable,
    };
    const pendingLd = t?.ld?.applies && !t.ld.applied && t.ld.amount ? ` · <span class="muted">LD ₹${money(t.ld.amount)} not yet applied</span>` : '';
    return `Bill ₹${money(x.bill_total)} · GST ₹${money(x.gst_total)} · <b>Total payable ₹${money(x.gross_total)}</b> · TDS −₹${money(x.tds_total)}`
      + `${n(x.gst_on_hold_total) ? ` · GST on hold −₹${money(x.gst_on_hold_total)}` : ''}`
      + `${n(x.advance_adjusted) ? ` · Advance adjusted −₹${money(x.advance_adjusted)}` : ''}`
      + `${n((t || pn.pricing?.totals)?.advance_tds_credit) ? ` <span class="muted">(TDS of ₹${money((t || pn.pricing?.totals).advance_tds_credit)} was already deducted on the advance, so it is not deducted again)</span>` : ''}`
      + `${n(x.ld_amount) ? ` · LD −₹${money(x.ld_amount)}` : ''}${pendingLd}`
      + ` · <b>Net to pay with this note ₹${money(x.amount_payable)}</b>${unsaved ? ' <span class="muted">(unsaved)</span>' : ''}`
      + tds194qText((t || pn.pricing?.totals)?.tds_194q);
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

  function readLine(tr) {
    const line = { id: tr.dataset.line ? Number(tr.dataset.line) : null, source_note_item_id: tr.dataset.source || null };
    tr.querySelectorAll('input[name]').forEach((input) => { line[input.name] = input.type === 'checkbox' ? input.checked : input.value; });
    return line;
  }

  /** Reprices everything on screen from what is typed now. */
  function recalcPayNote(pn) {
    const table = el('pn-lines');
    if (!table) return;
    const rows = [...table.querySelectorAll('tbody tr')];
    const { lines, totals } = computePayNote(rows.map(readLine), liveContext(pn));
    rows.forEach((tr, index) => {
      const line = lines[index];
      tr.querySelector('[data-total]').textContent = money(line.gross_amount);
      tr.querySelector('[data-net]').textContent = money(line.net_payable);
      for (const [field, autoOf] of Object.entries(AUTO_OF)) {
        const box = tr.querySelector(`[name=${field}]`);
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
    table.querySelectorAll('[data-remove-line]').forEach((button) => button.addEventListener('click', () => {
      button.closest('tr').remove();
      recalcPayNote(pn);
    }));
    el('add-line')?.addEventListener('click', async () => {
      const items = [...table.querySelectorAll('tbody tr')].map(readLine);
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
        await api.put(`/paynotes/${pn.id}/items`, { items: [...table.querySelectorAll('tbody tr')].map(readLine) });
        toast('Lines saved.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
    el('save-tax')?.addEventListener('click', async () => {
      const items = [...table.querySelectorAll('tbody tr')].map(readLine).map((line) => Object.fromEntries(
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
      const rows = [...table.querySelectorAll('tbody tr')].map(readLine);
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
      </li>`).join('')}</ul>` : '<p class="muted">None.</p>'}`;
    };
    return `<div class="card"><header><h2>Invoice and supporting documents</h2></header><div class="card-body">
      <p class="muted">For checking online only; they are not printed with the Pay Note.</p>
      ${group('invoice', 'Vendor invoice')}
      ${group('supporting', 'Supporting documents')}
      ${canAdd ? `<form id="pn-upload" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
        <select name="kind"><option value="invoice">Vendor invoice</option><option value="supporting">Supporting document</option></select>
        <input type="file" name="files" multiple required>
        <button class="btn" type="submit">Upload</button></form>` : ''}
    </div></div>`;
  }

  function wireFiles(pn) {
    el('pn-upload')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api.upload(`/paynotes/${pn.id}/files`, new FormData(event.target));
        toast('Uploaded.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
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
      <form id="pn-accounts">
        ${pn.exceeds_approved ? `<label class="field"><span><b>Purchases exceed the approved value</b> — Accounts acknowledgement (required)</span>
          <textarea name="excess_ack_remark" rows="2" ${dis}>${esc(pn.excess_ack_remark || '')}</textarea></label>` : ''}
        <label class="field"><span>Accounts remark</span><textarea name="accounts_remark" rows="2" ${dis}>${esc(pn.accounts_remark || '')}</textarea></label>
        ${editable ? '<button class="btn" type="submit">Save remarks</button>' : ''}
      </form>
      <div style="display:flex;gap:12px;align-items:center;margin-top:10px">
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

  function workflowCard(pn, preparerEdits, myTurn) {
    const neverSubmitted = pn.status === 'draft' && !pn.steps.length;
    return `<div class="card"><header><h2>Approvals</h2></header><div class="card-body">
      <ul class="timeline">
        <li><span class="dot approved"></span><div class="what"><b>Prepared</b> by ${esc(pn.prepared_by_name || '—')}
          <div class="when">${fmtDateTime(pn.created_at)}</div></div></li>
        ${pn.steps.map((step) => `<li><span class="dot ${step.decision}"></span><div class="what">
          <b>${esc(STAGE_LABEL[step.step_type] || step.step_type)}</b> — ${esc(step.step_type === 'accounts' && pn.accounts_signer_name ? pn.accounts_signer_name : step.assignee_name || 'anyone holding the role')}
          <span class="badge ${step.decision === 'approved' ? 'approved' : step.decision === 'rejected' ? 'rejected' : step.decision === 'on_hold' ? 'hold' : 'pending'}">${step.decision === 'pending' ? 'waiting' : step.decision}</span>
          ${step.comments ? `<div class="muted">${esc(step.comments)}</div>` : ''}
          <div class="when">${step.decided_at ? fmtDateTime(step.decided_at) : ''}</div></div></li>`).join('')}
        ${['pending_payment', 'paid'].includes(pn.status) ? `<li><span class="dot ${pn.status === 'paid' ? 'approved' : 'pending'}"></span><div class="what"><b>Payment</b> — Accounts
          <span class="badge ${pn.status === 'paid' ? 'approved' : 'pending'}">${pn.status === 'paid' ? 'paid' : 'to be paid'}</span></div></li>` : ''}
      </ul>

      ${preparerEdits ? `${pn.readiness.canSubmit
        ? `<button class="btn primary wide" id="pn-submit">${pn.edit_request_pending ? 'Resubmit for all approvals' : 'Submit for approval'}</button>`
        : '<p class="muted">Complete the items listed at the top to submit.</p>'}
        ${['on_hold', 'rejected'].includes(pn.status) && !pn.edit_request_pending ? '<button class="btn wide" id="pn-resume" style="margin-top:8px">Put it back into the flow</button>' : ''}
        <div style="margin-top:12px">${neverSubmitted ? '<button class="btn small danger" id="pn-delete">Delete draft</button>' : '<button class="btn small danger" id="pn-cancel">Cancel this Pay Note</button>'}</div>` : ''}

      ${myTurn ? `<h4>Waiting on you</h4>
        <div class="field"><span>Comments</span><textarea id="pn-comments" rows="2"></textarea></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn good" data-pn-decision="approved">Approve</button>
          <button class="btn" data-pn-decision="on_hold">Put on hold</button>
          <button class="btn danger" data-pn-decision="rejected">Reject</button>
          <button class="btn" id="pn-request-edits">Request edits from preparer</button>
        </div>` : ''}
    </div></div>`;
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
      if (!window.confirm('Delete this draft Pay Note?')) return;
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
    view().querySelectorAll('[data-pn-decision]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await api.post(`/paynotes/${pn.id}/decision`, { decision: button.dataset.pnDecision, comments: el('pn-comments').value });
        toast('Recorded.', 'good');
        await refresh(pn.id);
        ctx.refreshInboxCount();
      } catch (error) { showError(error); }
    }));
    el('pn-request-edits')?.addEventListener('click', () => {
      openModal('Request edits', `<form id="pn-edits-form">
        <div class="field"><span>What does the preparer need to change?</span><textarea name="text" rows="3" required></textarea></div>
        <button class="btn danger wide" type="submit">Return to preparer</button></form>`);
      el('pn-edits-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        try {
          await api.post(`/paynotes/${pn.id}/request-edits`, { request_text: event.target.text.value });
          closeModal();
          await refresh(pn.id);
          ctx.refreshInboxCount();
        } catch (error) { showError(error); }
      });
    });
  }

  function ledgerCard(pn) {
    const l = pn.summary.ledger;
    const row = (label, value, strong = false) => `<tr><td>${label}</td><td class="num">${strong ? `<b>${value}</b>` : value}</td></tr>`;
    return `<div class="card"><header><h2>Where the note stands</h2></header><div class="card-body tight">
      <table class="data">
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
      ${canPay ? `<form id="pn-pay" class="field-row" style="flex-wrap:wrap">
        <label class="field"><span>Paid from (company)</span><input name="paid_from_company" required></label>
        <label class="field"><span>Bank account</span><input name="paid_from_account" required></label>
        <label class="field"><span>Mode</span><select name="payment_mode"><option>NEFT/RTGS</option><option>Cheque</option><option>IMPS</option><option>DD</option><option>Other</option></select></label>
        <label class="field"><span>UTR / cheque no.</span><input name="utr_reference"></label>
        <label class="field"><span>Paid on</span><input type="date" name="paid_on" required value="${new Date().toISOString().slice(0, 10)}"></label>
        <label class="field"><span>Amount (₹)</span><input type="number" step="0.01" name="amount" required value="${remaining}"></label>
        <label class="field"><span>Remarks</span><input name="remarks"></label>
        <div style="align-self:end"><button class="btn primary" type="submit">Record payment</button></div>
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
           ${canMark ? `<form id="original-form" class="field-row" style="flex-wrap:wrap">
             <label class="field"><span>Received on</span><input type="date" name="received_on" required value="${new Date().toISOString().slice(0, 10)}"></label>
             <label class="field" style="flex:1"><span>Remark</span><input name="remark" placeholder="e.g. by courier, filed in Accounts"></label>
             <div style="align-self:end"><button class="btn primary" type="submit">Mark original received</button></div>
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
      if (!window.confirm('Record the original invoice as not received?')) return;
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
      if (!window.confirm('Remove this payment entry?')) return;
      try {
        await api.del(`/paynotes/${pn.id}/payments/${button.dataset.removePayment}`);
        await refresh(pn.id);
      } catch (error) { showError(error); }
    }));
  }

  // ---------------------------------------------------------------------------
  // Inbox section
  // ---------------------------------------------------------------------------

  async function inboxSection() {
    const { pay_notes: payNotes, closures } = await api.get('/paynotes/inbox');
    if (!payNotes.length && !closures.length) return '';
    const action = (p) => (p.status === 'pending_payment' ? 'To be paid'
      : p.status === 'on_hold' ? 'Edits requested'
        : ({ pending_check: 'Your check', pending_verify: 'Your verification', pending_approval: 'Your approval' })[p.status] || 'Review');
    return `<div class="card"><header><h2>Pay Notes waiting on you</h2></header><div class="card-body tight">
      <table class="data"><thead><tr><th>Pay Note</th><th>Approval note</th><th>Vendor</th><th>Type</th><th class="right">Amount</th><th>Needs</th></tr></thead>
      <tbody>${payNotes.map((p) => `<tr class="clickable" data-inbox-pn="${p.id}">
        <td class="mono nowrap">${esc(shortNo(p.pay_note_no))}</td><td class="mono nowrap">${esc(p.note_no || '')}</td>
        <td>${esc(p.selected_vendor || '—')}</td><td>${esc(KIND_LABEL[p.kind])}</td>
        <td class="num">${money(p.amount_payable)}</td><td><b>${esc(action(p))}</b></td></tr>`).join('')}
      ${closures.map((c) => `<tr class="clickable" data-inbox-closure="${c.id}">
        <td>—</td><td class="mono nowrap">${esc(c.note_no || '')}</td><td>${esc(c.selected_vendor || '—')}</td>
        <td>Closure</td><td></td><td><span class="badge hold">${esc(c.needs || 'Closure sign-off')}</span></td></tr>`).join('')}
      </tbody></table></div></div>`;
  }

  function wireInbox() {
    view().querySelectorAll('[data-inbox-pn]').forEach((tr) => tr.addEventListener('click', () => go(`#paynote/${tr.dataset.inboxPn}`)));
    view().querySelectorAll('[data-inbox-closure]').forEach((tr) => tr.addEventListener('click', () => go(`#paynotes/${tr.dataset.inboxClosure}`)));
  }

  async function inboxCount() {
    const { pay_notes: payNotes, closures } = await api.get('/paynotes/inbox');
    return payNotes.length + closures.length;
  }

  return { renderList, renderNotePayments, renderPayNote, inboxSection, wireInbox, inboxCount };
}

// Pay Notes screens: the list of approved notes being paid, one note's
// payments and closure, and the Pay Note itself.
//
// app.js hands over its helpers through mountPayNotes(), so these screens
// look and behave like the rest of AppNote.

export function mountPayNotes(ctx) {
  const {
    api, esc, money, fmtDate, fmtDateTime, go, state, view, el, loading, toast, showError,
    openModal, closeModal, downloadFile, STAGE_LABEL, STAGE_ROLE, signsAsSelf, debounce, truncate,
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
  const CLOSURE_STAGES = ['accounts', 'approve_md', 'approve_chairman'];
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

  // Mirrors computeLine() in src/paynote-calc.js so totals update as you type.
  function priceLine(line) {
    const pct = (base, rate) => r2(n(base) * n(rate) / 100);
    const bill = line.bill_amount === '' || line.bill_amount == null ? r2(n(line.quantity) * n(line.rate)) : r2(line.bill_amount);
    const gst = pct(bill, line.gst_rate);
    const base = line.tds_base === '' || line.tds_base == null ? bill : r2(line.tds_base);
    const tds = pct(base, line.tds_rate);
    const freight = r2(line.freight_amount);
    const freightGst = pct(freight, line.freight_gst_rate);
    const freightTds = pct(freight, line.freight_tds_rate);
    const gross = r2(bill + gst + freight + freightGst);
    const hold = Math.min(Math.max(0, r2(line.gst_on_hold)), r2(gst + freightGst));
    return { bill, gst, tds, freightGst, freightTds, hold, gross, net: r2(gross - tds - freightTds - hold) };
  }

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
      </div></div>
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

      ${closureCard(data, isPreparer)}`;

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
        <th class="right">Paid</th><th>Status</th></tr></thead>
      <tbody>${list.map((p) => `<tr data-pay-note="${p.id}" class="clickable">
        <td class="mono nowrap">${esc(shortNo(p.pay_note_no))}</td>
        <td class="nowrap">${fmtDate(p.pay_note_date)}</td>
        <td>${esc(KIND_LABEL[p.kind])}${p.is_advance ? ' · advance' : ''}${p.exceeds_approved ? ' <span class="badge bad">over approval</span>' : ''}</td>
        <td>${esc(p.milestone_snapshot?.milestone || p.unscheduled_reason || (p.kind === 'gst_release' ? 'GST on hold' : ''))}</td>
        <td class="num">${money(p.amount_payable)}</td>
        <td class="num">${n(p.paid_amount) ? money(p.paid_amount) : '—'}</td>
        <td>${pnBadge(p.status)}</td>
      </tr>`).join('')}</tbody></table>`;
  }

  function closureCard(data, isPreparer) {
    const { note, summary } = data;
    if (!note.in_payment_phase) return '';
    const ledger = summary.ledger;
    const owed = ledger.balance > 1 || ledger.gst_hold_outstanding > 1;

    if (note.status === 'closed') {
      return `<div class="card"><header><h2>Closed</h2></header><div class="card-body">
        <p>This approval note was ${note.short_closed ? '<b>short-closed</b>' : 'closed'} on ${fmtDateTime(note.closed_at)}.</p>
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

    if (!isPreparer) return '';
    return `<div class="card"><header><h2>Close this approval note</h2></header><div class="card-body">
      ${summary.open_pay_notes ? `<p class="muted">${summary.open_pay_notes} Pay Note(s) are still open. Finish, cancel or delete them before closing.</p>`
        : `${owed ? `<div class="notice warn">₹${money(ledger.balance)} is still unpaid${ledger.gst_hold_outstanding ? `, including ₹${money(ledger.gst_hold_outstanding)} of GST on hold` : ''}. Closing now records a short-close.</div>
            <div class="field"><span>Reason for closing short</span><textarea id="closure-reason" rows="2"></textarea></div>`
          : '<p>All payments are made. Send the note for its final sign-off by Accounts, the Managing Director and the Chairman.</p>'}
          <button class="btn primary" id="request-closure">Send for closure sign-off</button>`}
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
    el('request-closure')?.addEventListener('click', () => {
      const reason = el('closure-reason')?.value || undefined;
      assignmentDialog({
        title: 'Send for closure sign-off',
        intro: 'Accounts confirms the payments, then the Managing Director and the Chairman close the note.',
        stages: CLOSURE_STAGES,
        labels: CLOSURE_LABEL,
        suggested: data.closure_suggested_assignments,
        onSubmit: async (assignments) => {
          await api.post(`/paynotes/note/${noteId}/request-closure`, { assignments, reason });
          toast('Sent for closure sign-off.', 'good');
          await renderNotePayments(noteId);
        },
      });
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

  async function renderPayNote(id) {
    loading();
    const { pay_note: pn } = await api.get(`/paynotes/${id}`);
    const preparerEdits = ['draft', 'on_hold', 'rejected'].includes(pn.status) && (isAdmin() || isMe(pn.prepared_by));
    const accountsEdits = (state.user.role === 'accounts' && openStep(pn, ['accounts']))
      || (isAdmin() && ['pending_check', 'pending_verify', 'pending_approval', 'draft', 'on_hold'].includes(pn.status));
    const myTurn = openStep(pn, STAGES);
    const canPay = ['accounts', 'admin'].includes(state.user.role) && pn.status === 'pending_payment';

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

      ${readinessBlock(pn, preparerEdits)}
      ${detailsCard(pn, preparerEdits)}
      ${linesCard(pn, preparerEdits, accountsEdits)}
      ${filesCard(pn)}
      ${accountsEdits || pn.accounts_verified_at ? accountsCard(pn, accountsEdits) : ''}
      <div class="grid-2">
        ${workflowCard(pn, preparerEdits, myTurn)}
        ${ledgerCard(pn)}
      </div>
      ${['pending_payment', 'paid'].includes(pn.status) ? paymentCard(pn, canPay) : ''}`;

    el('back-note').addEventListener('click', () => go(`#paynotes/${pn.note_id}`));
    el('download-pn').addEventListener('click', (event) => downloadFile(event.currentTarget, `/api/paynotes/${pn.id}/document`, `Pay-Note-${pn.id}.pdf`));
    wireDetails(pn);
    wireLines(pn, preparerEdits, accountsEdits);
    wireFiles(pn);
    wireAccounts(pn);
    wireWorkflow(pn);
    wirePayments(pn);
  }

  const refresh = (id) => renderPayNote(id);

  function readinessBlock(pn, preparerEdits) {
    const parts = [];
    if (pn.edit_request_pending) {
      parts.push(`<div class="notice warn"><strong>Edits requested by ${esc(pn.edit_request.requested_by_name)} on ${fmtDateTime(pn.edit_request.requested_at)}</strong><p>${esc(pn.edit_request.request_text)}</p></div>`);
    }
    if (pn.status === 'cancelled') parts.push(`<div class="notice warn"><strong>Cancelled</strong> ${esc(pn.cancel_reason || '')}</div>`);
    if (preparerEdits && pn.readiness.blocking.length) {
      parts.push(`<div class="notice warn"><strong>Before submitting</strong><ul>${pn.readiness.blocking.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`);
    }
    if (pn.readiness.advisory.length && !['paid', 'cancelled'].includes(pn.status)) {
      parts.push(`<div class="notice amber"><ul>${pn.readiness.advisory.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`);
    }
    return parts.join('');
  }

  function detailsCard(pn, editable) {
    const dis = editable ? '' : 'disabled';
    const needsVariance = pn.variance_reasons.length || pn.variance_explanation;
    return `<div class="card"><header><h2>Pay Note</h2></header><div class="card-body">
      <form id="pn-details">
        <div class="field-row">
          <label class="field"><span>Date of preparation</span><input type="date" name="pay_note_date" value="${esc(pn.pay_note_date || '')}" ${dis}></label>
          ${pn.kind === 'milestone' ? `<label class="field" style="display:flex;gap:8px;align-items:center;padding-top:20px">
            <input type="checkbox" name="is_advance" ${pn.is_advance ? 'checked' : ''} ${dis}> Advance, paid before the invoice</label>` : ''}
          ${!pn.is_advance && pn.kind !== 'gst_release' ? `<label class="field"><span>Less: advance already paid, adjusted here (₹)</span>
            <input type="number" step="0.01" min="0" name="advance_adjusted" value="${n(pn.advance_adjusted)}" ${dis}>
            <small class="muted">₹${money(pn.others_ledger.advances_unadjusted)} of earlier advances is not yet adjusted.</small></label>` : ''}
        </div>
        ${pn.kind === 'unscheduled' ? `<label class="field"><span>Why this payment is outside the approved schedule</span>
          <textarea name="unscheduled_reason" rows="2" ${dis}>${esc(pn.unscheduled_reason || '')}</textarea></label>` : ''}
        ${needsVariance ? `<label class="field"><span>Variance from the approval — explanation ${pn.variance_reasons.length ? '<b>(required)</b>' : ''}</span>
          ${pn.variance_reasons.length ? `<ul class="muted">${pn.variance_reasons.map((v) => `<li>${esc(v)}</li>`).join('')}</ul>` : ''}
          <textarea name="variance_explanation" rows="2" placeholder="For example: approval was for 3 days; survey took 4 days. Confirmation from surveyor attached." ${dis}>${esc(pn.variance_explanation || '')}</textarea></label>` : ''}
        <label class="field"><span>Remarks</span><textarea name="remarks" rows="2" ${dis}>${esc(pn.remarks || '')}</textarea></label>
        ${editable ? '<button class="btn primary" type="submit">Save</button>' : ''}
      </form></div></div>`;
  }

  function wireDetails(pn) {
    el('pn-details')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const f = event.target;
      const body = { pay_note_date: f.pay_note_date.value, remarks: f.remarks.value };
      if (f.is_advance) body.is_advance = f.is_advance.checked;
      if (f.advance_adjusted) body.advance_adjusted = f.advance_adjusted.value;
      if (f.unscheduled_reason) body.unscheduled_reason = f.unscheduled_reason.value;
      if (f.variance_explanation) body.variance_explanation = f.variance_explanation.value;
      try {
        await api.patch(`/paynotes/${pn.id}`, body);
        toast('Saved.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
    });
  }

  const PREPARER_FIELDS = ['description', 'invoice_no', 'invoice_date', 'quantity', 'unit', 'rate', 'bill_amount', 'gst_rate', 'freight_amount', 'freight_gst_rate', 'remarks'];
  const ACCOUNTS_FIELDS = ['gst_rate', 'freight_gst_rate', 'tds_section', 'tds_rate', 'tds_base', 'freight_tds_rate', 'gst_on_hold'];

  function linesCard(pn, preparerEdits, accountsEdits) {
    const can = (field) => (preparerEdits && PREPARER_FIELDS.includes(field)) || (accountsEdits && ACCOUNTS_FIELDS.includes(field));
    const input = (line, field, attrs = '', width = 80) => {
      const value = line[field] ?? '';
      return `<input name="${field}" value="${esc(value)}" ${attrs} style="width:${width}px" ${can(field) ? '' : 'disabled'}>`;
    };
    const num = (line, field, width = 80, step = '0.01') => input(line, field, `type="number" step="${step}"`, width);
    const showFreight = pn.items.some((l) => n(l.freight_amount)) || preparerEdits;
    return `<div class="card"><header><h2>Lines — as per actual purchase</h2><span class="spacer"></span>
      ${preparerEdits ? '<button class="btn small" id="add-line">Add a line</button>' : ''}</header>
      <div class="card-body tight table-scroll">
      <table class="data" id="pn-lines">
        <thead><tr><th>#</th><th>Description</th><th>Invoice no.</th><th>Invoice date</th><th>Qty / days</th><th>Unit</th><th>Rate</th>
          <th>Bill amount</th><th>GST %</th>${showFreight ? '<th>Freight</th><th>Freight GST %</th>' : ''}
          <th>TDS section</th><th>TDS %</th><th>TDS base</th>${showFreight ? '<th>Freight TDS %</th>' : ''}<th>GST on hold</th>
          <th class="right">Net payable</th><th></th></tr></thead>
        <tbody>${pn.items.map((line, index) => `<tr data-line="${line.id ?? ''}" data-source="${line.source_note_item_id ?? ''}">
          <td>${index + 1}</td>
          <td>${input(line, 'description', '', 220)}</td>
          <td>${input(line, 'invoice_no', '', 100)}</td>
          <td>${input(line, 'invoice_date', 'type="date"', 130)}</td>
          <td>${num(line, 'quantity', 70, '0.001')}</td>
          <td>${input(line, 'unit', '', 50)}</td>
          <td>${num(line, 'rate', 90, '0.0001')}</td>
          <td>${num(line, 'bill_amount', 100)}</td>
          <td>${num(line, 'gst_rate', 55)}</td>
          ${showFreight ? `<td>${num(line, 'freight_amount', 80)}</td><td>${num(line, 'freight_gst_rate', 55)}</td>` : ''}
          <td>${input(line, 'tds_section', '', 70)}</td>
          <td>${num(line, 'tds_rate', 60, '0.001')}</td>
          <td>${num(line, 'tds_base', 95)}</td>
          ${showFreight ? `<td>${num(line, 'freight_tds_rate', 55, '0.001')}</td>` : ''}
          <td>${num(line, 'gst_on_hold', 85)}</td>
          <td class="num" data-net>${money(line.net_payable)}</td>
          <td>${preparerEdits ? '<button class="btn small ghost" data-remove-line>✕</button>' : ''}</td>
        </tr>`).join('')}</tbody>
        <tfoot>
          <tr><td colspan="99" class="right" id="pn-totals">${totalsText(pn)}</td></tr>
        </tfoot>
      </table></div>
      ${preparerEdits ? '<div class="card-body"><button class="btn primary" id="save-lines">Save lines</button> <span class="muted">Bill amount follows qty × rate; type over it to match the invoice.</span></div>' : ''}
      ${accountsEdits && !preparerEdits ? '<div class="card-body"><button class="btn primary" id="save-tax">Save tax treatment</button> <span class="muted">Accounts sets TDS (and its base, e.g. above the 194Q threshold) and any GST to hold back.</span></div>' : ''}
    </div>`;
  }

  function totalsText(pn) {
    return `Bill ₹${money(pn.bill_total)} · GST ₹${money(pn.gst_total)} · TDS −₹${money(pn.tds_total)}`
      + `${n(pn.gst_on_hold_total) ? ` · GST on hold −₹${money(pn.gst_on_hold_total)}` : ''}`
      + `${n(pn.advance_adjusted) ? ` · Advance adjusted −₹${money(pn.advance_adjusted)}` : ''}`
      + ` · <b>To pay with this note ₹${money(pn.amount_payable)}</b>`;
  }

  function readLine(tr) {
    const line = { id: tr.dataset.line ? Number(tr.dataset.line) : null, source_note_item_id: tr.dataset.source || null };
    tr.querySelectorAll('input[name]').forEach((input) => { line[input.name] = input.value; });
    return line;
  }

  function wireLines(pn, preparerEdits, accountsEdits) {
    const table = el('pn-lines');
    if (!table) return;
    const recalc = () => {
      let net = 0;
      table.querySelectorAll('tbody tr').forEach((tr) => {
        const priced = priceLine(readLine(tr));
        tr.querySelector('[data-net]').textContent = money(priced.net);
        net += priced.net;
      });
      const advance = n(el('pn-details')?.advance_adjusted?.value ?? pn.advance_adjusted);
      el('pn-totals').innerHTML = `Lines net ₹${money(net)}${advance ? ` · Advance adjusted −₹${money(advance)}` : ''} · <b>To pay with this note ₹${money(r2(net - advance))}</b> <span class="muted">(unsaved)</span>`;
    };
    table.addEventListener('input', (event) => {
      const tr = event.target.closest('tr');
      if (['quantity', 'rate'].includes(event.target.name)) {
        const bill = tr.querySelector('[name=bill_amount]');
        if (bill && !bill.disabled) bill.value = r2(n(tr.querySelector('[name=quantity]').value) * n(tr.querySelector('[name=rate]').value));
      }
      recalc();
    });
    table.querySelectorAll('[data-remove-line]').forEach((button) => button.addEventListener('click', () => {
      button.closest('tr').remove();
      recalc();
    }));
    el('add-line')?.addEventListener('click', async () => {
      const items = [...table.querySelectorAll('tbody tr')].map(readLine);
      items.push({ description: 'New line', quantity: 1, rate: 0, gst_rate: 18, invoice_no: items[0]?.invoice_no || '', invoice_date: items[0]?.invoice_date || '' });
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
        Object.entries(line).filter(([key]) => key === 'id' || ACCOUNTS_FIELDS.includes(key))
          .map(([key, value]) => [key, key === 'tds_base' && value === '' ? null : value]),
      ));
      try {
        await api.put(`/paynotes/${pn.id}/accounts`, { items });
        toast('Tax treatment saved. Confirm “Accounts verified” when done.', 'good');
        await refresh(pn.id);
      } catch (error) { showError(error); }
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
        <td>Closure</td><td></td><td><span class="badge hold">Closure sign-off</span></td></tr>`).join('')}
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

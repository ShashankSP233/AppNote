// The dashboard: what is waiting on the signed-in person, where open notes
// sit, and a few figures chosen for their role.

export function mountDashboard(ctx) {
  const { api, esc, money, go, state, view, loading, statusChip, pageHeader, emptyState } = ctx;

  /** ₹ in lakh and crore, for a tile. */
  const compact = (value) => {
    const n = Number(value) || 0;
    if (Math.abs(n) >= 1e7) return `₹${(n / 1e7).toFixed(2)} Cr`;
    if (Math.abs(n) >= 1e5) return `₹${(n / 1e5).toFixed(2)} L`;
    return `₹${money(n, 0)}`;
  };
  const rupees = (value) => `₹${money(value, 0)}`;
  const days = (n) => (n == null ? '—' : n === 0 ? 'Today' : `${n} day${n === 1 ? '' : 's'}`);
  /** A week or more at one stage is flagged; the text says it, not only the colour. */
  const age = (n) => (n != null && n >= 7
    ? statusChip(days(n), 'rejected')
    : `<span class="age">${esc(days(n))}</span>`);
  const shortNo = (no) => String(no || '').split('/').pop();

  const tileValue = (tile) => {
    if (tile.value == null) return '—';
    if (tile.format === 'money') return compact(tile.value);
    if (tile.format === 'days') return days(tile.value === 0 ? 0 : tile.value);
    return Number(tile.value).toLocaleString('en-IN');
  };

  const greeting = () => {
    const hour = new Date().getHours();
    return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  };

  const FILTERS = {
    all: { label: 'All open', test: (n) => n.status !== 'draft' && n.status !== 'rejected' },
    mine: { label: 'Prepared by me', test: (n) => n.mine },
    on_me: { label: 'Waiting on me', test: (n) => n.on_me },
    coming: { label: 'Coming to me', test: (n) => n.coming_to_me },
  };
  const filtersFor = (role) => (role === 'preparer' ? ['mine', 'all']
    : role === 'admin' ? ['all', 'mine', 'on_me']
      : role === 'accounts' ? ['all', 'on_me']
        : ['all', 'on_me', 'coming']);

  let lastData = null;
  let filter = null;

  async function renderDashboard() {
    loading('Loading your dashboard…');
    lastData = await api.get('/dashboard');
    filter = filter && filtersFor(state.user.role).includes(filter) ? filter : filtersFor(state.user.role)[0];
    draw();
  }

  /** Everything that needs the signed-in person, oldest first. */
  function waitingItems(data) {
    const items = [
      ...data.notes.filter((n) => n.on_me).map((n) => ({
        kind: 'Note', href: `#notes/${n.id}`, no: n.note_no, subject: n.subject, vendor: n.vendor,
        project: n.project_name, needs: n.action, value: n.value, days: n.days,
      })),
      ...data.pay_notes.filter((p) => p.on_me).map((p) => ({
        kind: 'Pay note', href: `#paynote/${p.id}`, no: `${shortNo(p.pay_note_no)} · ${p.note_no || ''}`, subject: p.subject, vendor: p.vendor,
        needs: p.action,
        value: p.status === 'pending_payment' ? p.remaining : p.amount, days: p.days,
      })),
      ...data.closures.map((c) => ({
        kind: 'Closure', href: `#paynotes/${c.id}`, no: c.note_no, subject: c.subject, vendor: c.selected_vendor,
        needs: c.needs || 'Closure sign-off', value: null, days: null,
      })),
    ];
    return items.sort((a, b) => (b.days ?? -1) - (a.days ?? -1));
  }

  /** For an administrator: whatever has waited longest, whoever holds it. */
  function longestItems(data) {
    return [
      ...data.notes.filter((n) => !['draft', 'rejected'].includes(n.status)).map((n) => ({
        kind: 'Note', href: `#notes/${n.id}`, no: n.note_no, subject: n.subject, vendor: n.vendor,
        needs: `${n.stage} — ${n.holders.join(', ')}`, value: n.value, days: n.days,
      })),
      ...data.pay_notes.map((p) => ({
        kind: 'Pay note', href: `#paynote/${p.id}`, no: `${shortNo(p.pay_note_no)} · ${p.note_no || ''}`, subject: p.subject, vendor: p.vendor,
        needs: `${p.stage} — ${p.holders.join(', ')}`, value: p.status === 'pending_payment' ? p.remaining : p.amount, days: p.days,
      })),
    ].sort((a, b) => (b.days ?? -1) - (a.days ?? -1)).slice(0, 10);
  }

  function itemsCard(title, items, empty) {
    return `<div class="card"><header><h2>${esc(title)}</h2><span class="spacer"></span>
        <span class="muted">${items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : ''}</span></header>
      <div class="card-body tight">${items.length ? `
        <table class="data list-table"><thead><tr><th>Item</th><th>Subject</th><th>Needs</th><th class="right">Amount</th><th class="right">Waiting</th></tr></thead>
        <tbody>${items.map((item) => `<tr class="clickable" tabindex="0" data-href="${esc(item.href)}">
          <td class="nowrap"><span class="dash-kind">${esc(item.kind)}</span><div class="mono">${esc(item.no || '')}</div></td>
          <td>${esc(item.subject || '—')}${item.vendor ? `<div class="muted">${esc(item.vendor)}</div>` : ''}</td>
          <td>${esc(item.needs || '')}</td>
          <td class="num">${item.value == null ? '' : esc(rupees(item.value))}</td>
          <td class="right nowrap">${item.days == null ? '' : age(item.days)}</td>
        </tr>`).join('')}</tbody></table>`
        : `<p class="dash-empty">${esc(empty)}</p>`}</div></div>`;
  }

  function pipelineCard(pipeline) {
    const total = pipeline.reduce((t, g) => t + g.count, 0);
    return `<div class="card"><header><h2>Where open notes are</h2><span class="spacer"></span>
        <span class="muted">${total} open</span></header>
      <div class="card-body tight">${pipeline.length ? `
        <table class="data fit"><thead><tr><th>Stage</th><th class="right">Notes</th><th class="right">Value</th><th class="right">Oldest</th></tr></thead>
        <tbody>${pipeline.map((g) => `<tr>
          <td>${esc(g.stage)}</td><td class="num">${g.count}</td><td class="num">${esc(compact(g.value))}</td>
          <td class="right nowrap">${age(g.oldest)}</td></tr>`).join('')}</tbody></table>`
        : '<p class="dash-empty">No notes are in approval.</p>'}</div></div>`;
  }

  function notesCard(notes) {
    const keys = filtersFor(state.user.role);
    const shown = notes.filter(FILTERS[filter].test).sort((a, b) => (b.days ?? -1) - (a.days ?? -1));
    return `<div class="card"><header><h2>Approval notes</h2><span class="spacer"></span>
        <div class="chips dash-filters" role="group" aria-label="Show">${keys.map((key) => {
          const count = notes.filter(FILTERS[key].test).length;
          return `<button type="button" class="chip dash-filter ${key === filter ? 'active' : ''}" data-filter="${key}" aria-pressed="${key === filter}">${esc(FILTERS[key].label)} <span class="chip-count">${count}</span></button>`;
        }).join('')}</div></header>
      <div class="card-body tight">${shown.length ? `
        <table class="data list-table"><thead><tr><th>Note</th><th>Subject</th><th>Project</th><th class="right">Value</th><th>Stage</th><th class="right">At stage</th><th>Prepared by</th></tr></thead>
        <tbody>${shown.map((n) => `<tr class="clickable" tabindex="0" data-href="#notes/${n.id}">
          <td class="mono nowrap">${esc(n.note_no || `Note #${n.id}`)}</td>
          <td>${esc(n.subject || '—')}${n.vendor ? `<div class="muted">${esc(n.vendor)}</div>` : ''}</td>
          <td>${esc(n.project_name || '—')}</td>
          <td class="num">${esc(rupees(n.value))}</td>
          <td>${esc(n.stage || '—')}<div class="muted">${esc(n.holders.join(', '))}</div></td>
          <td class="right nowrap">${age(n.days)}</td>
          <td>${esc(n.preparer_name || '—')}</td>
        </tr>`).join('')}</tbody></table>`
        : `<p class="dash-empty">${esc({ mine: 'You have no open notes.', on_me: 'No notes are waiting on you.', coming: 'No notes are on their way to you.', all: 'No notes are in approval.' }[filter])}</p>`}</div></div>`;
  }

  function draw() {
    const data = lastData;
    const user = state.user;
    const role = user.role;
    const waiting = role === 'admin' ? longestItems(data) : waitingItems(data);
    const waitingTitle = role === 'admin' ? 'Waiting longest' : role === 'preparer' ? 'Needs your action' : 'Waiting on you';
    const waitingEmpty = role === 'admin' ? 'Nothing is open.' : role === 'preparer' ? 'Nothing needs you right now.' : 'Nothing is waiting on you.';
    const today = new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

    view().innerHTML = `
      ${pageHeader({
        title: `${greeting()}, ${user.full_name || ''}`,
        subtitle: today,
        actions: '<button class="btn" id="dash-refresh">Refresh</button>',
      })}

      <section class="kpi-row" aria-label="Figures">${data.tiles.map((tile) => `
        <div class="kpi ${tile.tone ? `kpi-${tile.tone}` : ''}">
          <div class="kpi-label">${esc(tile.label)}</div>
          <div class="kpi-value">${esc(tileValue(tile))}</div>
          <div class="kpi-note">${esc(tile.note || '')}</div>
        </div>`).join('')}</section>

      <div class="dash-grid">
        ${itemsCard(waitingTitle, waiting, waitingEmpty)}
        ${pipelineCard(data.pipeline)}
      </div>

      ${notesCard(data.notes)}`;

    // Phones show these tables as cards: each cell carries its column name.
    view().querySelectorAll('table.list-table').forEach((table) => {
      const labels = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      table.querySelectorAll('tbody tr').forEach((tr) => [...tr.cells].forEach((td, i) => { td.dataset.label = labels[i] || ''; }));
    });
    view().querySelectorAll('[data-href]').forEach((row) => {
      row.addEventListener('click', () => go(row.dataset.href));
      row.addEventListener('keydown', (event) => { if (event.key === 'Enter') go(row.dataset.href); });
    });
    view().querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => {
      filter = button.dataset.filter;
      draw();
    }));
    document.getElementById('dash-refresh').addEventListener('click', () => renderDashboard().catch(ctx.showError));
  }

  // ---------------------------------------------------------------------------
  // To approve: one plain list of everything waiting on the signed-in person,
  // longest waiting first. Built for people who open the app only to decide.
  // ---------------------------------------------------------------------------

  const KIND = { Note: 'Approval note', 'Pay note': 'Pay Note', Closure: 'Closure' };
  let inboxKind = 'all';

  async function renderInbox() {
    loading('Loading what is waiting on you…');
    lastData = await api.get('/dashboard');
    drawInbox();
  }

  function drawInbox() {
    const items = waitingItems(lastData);
    const kinds = ['Note', 'Pay note', 'Closure'].filter((k) => items.some((i) => i.kind === k));
    if (inboxKind !== 'all' && !kinds.includes(inboxKind)) inboxKind = 'all';
    const shown = items.filter((i) => inboxKind === 'all' || i.kind === inboxKind);
    const total = shown.reduce((t, i) => t + (Number(i.value) || 0), 0);
    ctx.setInboxCount?.(items.length);

    view().innerHTML = `
      ${pageHeader({
        title: 'Waiting on you',
        subtitle: items.length
          ? `${items.length} item${items.length === 1 ? '' : 's'} waiting for your decision, longest waiting first.`
          : 'Approval notes and Pay Notes appear here when they reach you.',
        actions: '<button class="btn" id="inbox-refresh">Refresh</button>',
      })}
      ${kinds.length > 1 ? `<div class="chips dash-filters mb-3" role="group" aria-label="Show">${['all', ...kinds].map((k) => {
        const count = k === 'all' ? items.length : items.filter((i) => i.kind === k).length;
        const label = k === 'all' ? 'All' : `${KIND[k]}s`;
        return `<button type="button" class="chip dash-filter ${k === inboxKind ? 'active' : ''}" data-kind="${esc(k)}" aria-pressed="${k === inboxKind}">${esc(label)} <span class="chip-count">${count}</span></button>`;
      }).join('')}</div>` : ''}
      <div class="card">${shown.length ? `
        <ul class="queue" aria-label="Waiting on you">${shown.map((item) => `
          <li><a class="queue-item" href="${esc(item.href)}">
            <span class="queue-kind"><span class="dash-kind">${esc(KIND[item.kind] || item.kind)}</span>
              <span class="mono">${esc(item.no || '')}</span></span>
            <span class="queue-main">
              <b class="queue-subject">${esc(item.subject || '—')}</b>
              <span class="muted">${[item.vendor, item.project].filter(Boolean).map(esc).join(' · ') || '&nbsp;'}</span>
            </span>
            <span class="queue-amount">${item.value == null ? '' : esc(rupees(item.value))}</span>
            <span class="queue-needs">${statusChip(item.needs || 'Review', 'pending')}</span>
            <span class="queue-age">${item.days == null ? '' : age(item.days)}</span>
            <svg class="queue-go" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </a></li>`).join('')}
        </ul>
        ${total ? `<div class="queue-foot muted">Total value ${esc(rupees(total))}</div>` : ''}`
        : emptyState('You are all caught up', 'Nothing is waiting on you right now.', '', 'check')}
      </div>`;

    view().querySelectorAll('[data-kind]').forEach((button) => button.addEventListener('click', () => {
      inboxKind = button.dataset.kind;
      drawInbox();
    }));
    document.getElementById('inbox-refresh').addEventListener('click', () => renderInbox().catch(ctx.showError));
  }

  /** How many items the Inbox lists, for the badge in the top bar. */
  async function waitingCount() {
    return waitingItems(await api.get('/dashboard')).length;
  }

  return { renderDashboard, renderInbox, waitingCount };

}

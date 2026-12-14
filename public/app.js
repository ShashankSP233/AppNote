// Approval Note Generator — browser application.
//
// Plain ES modules, no build step, so this can be edited on the server and
// reloaded. The screen that matters most is the quotation review (tab 2 of a
// note): the attached copy on one side, the machine-read figures on the other,
// every field editable, and nothing leaves that screen until a person confirms
// it.

import { mountPayNotes } from './paynotes.js';
import { mountDashboard } from './dashboard.js';
import { pdfViewer, mountPdfViewer } from './pdf-viewer.js';
import { mountList, filterChips, downloadCsv, csvNumber, csvDate, today } from './list-table.js';

/**
 * The button behind a change that is being saved: the one pressed, or the
 * submit button of the form being typed in. It shows a spinner meanwhile.
 * A button already busy is managed by its own code and left alone.
 */
function busyTrigger() {
  const active = document.activeElement;
  const button = active?.closest?.('button.btn') || active?.form?.querySelector?.('button[type=submit].btn');
  if (!button || button.classList.contains('busy')) return null;
  button.classList.add('busy');
  button.setAttribute('aria-busy', 'true');
  return button;
}

const api = {
  async call(path, { method = 'GET', body, form } = {}) {
    const options = { method, headers: {} };

    if (form) {
      options.body = form;
    } else if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    const trigger = method === 'GET' ? null : busyTrigger();
    let response;
    try {
      response = await fetch(`/api${path}`, options);
    } finally {
      if (trigger) { trigger.classList.remove('busy'); trigger.removeAttribute('aria-busy'); }
    }
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { error: text }; }

    if (!response.ok) {
      const error = new Error(payload?.error || `Request failed (${response.status})`);
      error.detail = payload?.detail;
      error.status = response.status;
      throw error;
    }
    return payload;
  },
  get(path) { return this.call(path); },
  post(path, body) { return this.call(path, { method: 'POST', body }); },
  put(path, body) { return this.call(path, { method: 'PUT', body }); },
  patch(path, body) { return this.call(path, { method: 'PATCH', body }); },
  del(path) { return this.call(path, { method: 'DELETE' }); },
  upload(path, form) { return this.call(path, { method: 'POST', form }); },
};

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inr0 = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

const money = (value, decimals = 2) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return decimals === 0 ? inr0.format(n) : inr.format(n);
};

const qty = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return Number.isInteger(n) ? inr0.format(n) : n.toString();
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** On screen dates are short ("16 Nov 2026"); the printed note keeps its long form. */
const fmtDate = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

const fmtDateTime = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${fmtDate(value)}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const bytes = (n) => {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
};

const STATUS_LABEL = {
  draft: 'Draft',
  pending_check: 'With Checker & Accounts',
  pending_verify: 'With verifiers',
  pending_accounts: 'With accounts',
  pending_approval: 'With approvers',
  on_hold: 'On hold',
  approved: 'Approved — in payment',
  pending_closure: 'Closure sign-off',
  rejected: 'Rejected',
  closed: 'Closed',
};

const STATUS_CLASS = {
  draft: 'draft',
  pending_check: 'pending', pending_verify: 'pending',
  pending_accounts: 'pending', pending_approval: 'pending',
  on_hold: 'hold', approved: 'approved', pending_closure: 'hold', rejected: 'rejected', closed: 'draft',
};

/**
 * How much competition there was, which decides the heading colour on both the
 * screen and the printed note. Three or more offers is normal, two is thin,
 * one is a single-source purchase. Kept in step with headerTheme() in
 * src/doc/helpers.js — change both together.
 */
function offerLevel(note) {
  const count = note?.comparison?.rows?.length
    ?? (note?.quotations || []).filter((q) => !q.is_excluded && !q.is_superseded).length;

  if (count >= 3) return { key: 'competitive', count, label: `${count} offers compared` };
  if (count === 2) return { key: 'limited', count, label: 'Two offers — three is the norm' };
  return { key: 'single', count, label: count === 1 ? 'Single offer — needs a written justification' : 'No offers yet' };
}

/** The offer count as one chip: plain when there was real competition, amber when not. */
const offerChip = (note) => {
  const offers = offerLevel(note);
  return statusChip(offers.label, offers.key === 'competitive' ? 'draft' : 'pending');
};

/** "in_progress" → "In progress", for any status the screens have no label for. */
const humanize = (value) => {
  const s = String(value ?? '').replace(/_/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : '—';
};

/**
 * Every status on screen is one of these chips: words first, a coloured dot to
 * help the eye. Tones: draft, pending, approved, good, rejected, hold.
 */
const statusChip = (label, tone = 'draft') =>
  `<span class="badge status ${esc(tone)}">${esc(label)}</span>`;

/** The list's status: a note in payment says once it is fully paid. */
const listStatusBadge = (note) => {
  if (note.status === 'approved' && note.payment_status?.key === 'fully_paid') {
    return note.payment_status.ready
      ? statusChip('Fully paid — to be closed', 'approved')
      : statusChip('Fully paid — original invoice awaited', 'hold');
  }
  return statusBadge(note.status, note.edit_request_pending);
};

const statusBadge = (status, editRequestPending = false) => (editRequestPending
  ? statusChip('Edits required', 'hold')
  : statusChip(STATUS_LABEL[status] || humanize(status), STATUS_CLASS[status] || 'draft'));

const SOURCE_LABEL = {
  manual: 'Typed in', pdf_text: 'Read from PDF', ocr: 'Read by OCR', ai: 'Read by AI',
};

// ---------------------------------------------------------------------------
// Chrome
// ---------------------------------------------------------------------------

const state = {
  user: null,
  note: null,
  tab: 'details',
  editModeNoteId: null,
  reviewQuotationId: null,
  projects: [],
  vendors: [],
  reqflowProjects: [],
  users: [],
  taxCatalogue: null,
};

const el = (id) => document.getElementById(id);
const view = () => el('view');

function toast(message, kind = '') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  el('toasts').append(node);
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 220);
  }, kind === 'bad' || kind === 'warn' ? 7000 : 3800);
}

function showError(error) {
  console.error(error);
  let message = error.message || 'Something went wrong.';
  if (error.detail?.blocking?.length) {
    message += ` — ${error.detail.blocking.join(' ')}`;
  }
  toast(message, 'bad');
}

async function downloadFile(button, path, fallbackName) {
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = 'Preparing…';
  try {
    const response = await fetch(path, { credentials: 'same-origin' });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok || contentType.includes('application/json') || contentType.includes('text/html')) {
      let message = `Download failed (${response.status}).`;
      try {
        const body = await response.json();
        message = body.error || body.message || message;
      } catch { /* The server may return a plain-text error. */ }
      throw new Error(message);
    }

    const disposition = response.headers.get('content-disposition') || '';
    const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const quotedName = disposition.match(/filename="?([^";]+)"?/i)?.[1];
    let filename = encodedName || quotedName || fallbackName;
    if (encodedName) {
      try { filename = decodeURIComponent(encodedName); } catch { filename = fallbackName; }
    }
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

let modalOpener = null;
function openModal(title, html) {
  if (el('modal').hidden) modalOpener = document.activeElement;
  el('modal-title').textContent = title;
  el('modal-body').innerHTML = html;
  el('modal').hidden = false;
  // Start on the first thing to fill in, or else the first button in the body.
  const first = el('modal-body').querySelector('input:not([type=hidden]):not([disabled]), select, textarea, button, [href]');
  (first || el('modal-close')).focus();
}
function closeModal() {
  el('modal').hidden = true; el('discard-note-prompt').hidden = true; el('modal').classList.remove('new-note-modal'); el('modal-body').innerHTML = '';
  // A menu item that opened the modal is hidden by now: go back to its menu button.
  const back = modalOpener?.closest('.menu') ? modalOpener.closest('.menu').parentElement?.querySelector('[aria-haspopup]') : modalOpener;
  if (back?.isConnected) back.focus();
  modalOpener = null;
}
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
document.addEventListener('keydown', (event) => {
  if (el('modal').hidden || !el('confirm').hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); closeModalOrAskToDiscard(); return; }
  if (event.key !== 'Tab') return;
  const scope = el('discard-note-prompt').hidden ? el('modal').querySelector('.modal') : el('discard-note-prompt');
  const items = [...scope.querySelectorAll(FOCUSABLE)].filter((node) => node.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (!scope.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
  else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});

/*
 * Arrow keys move along a row of tabs, and up and down a menu, as they do in
 * any desktop application. Home and End jump to either end.
 */
document.addEventListener('keydown', (event) => {
  const tab = event.target.closest?.('[role=tablist] .tab');
  const item = event.target.closest?.('.menu .menu-item');
  const keys = tab ? ['ArrowLeft', 'ArrowRight', 'Home', 'End'] : item ? ['ArrowUp', 'ArrowDown', 'Home', 'End'] : [];
  if (!keys.includes(event.key)) return;
  const list = [...(tab ? tab.closest('[role=tablist]').querySelectorAll('.tab') : item.closest('.menu').querySelectorAll('.menu-item'))]
    .filter((node) => node.offsetParent !== null);
  const at = list.indexOf(tab || item);
  const next = { ArrowLeft: at - 1, ArrowUp: at - 1, ArrowRight: at + 1, ArrowDown: at + 1, Home: 0, End: list.length - 1 }[event.key];
  event.preventDefault();
  list[(next + list.length) % list.length]?.focus();
});

function closeModalOrAskToDiscard() {
  const form = el('new-note-form');
  if (form && form.dataset.dirty === 'true') {
    el('discard-note-prompt').hidden = false;
    el('discard-note-no').focus();
    return;
  }
  closeModal();
}

el('modal-close').addEventListener('click', closeModalOrAskToDiscard);
el('modal').addEventListener('click', (event) => {
  if (event.target === el('modal')) closeModalOrAskToDiscard();
});
el('discard-note-no').addEventListener('click', () => { el('discard-note-prompt').hidden = true; });
el('discard-note-yes').addEventListener('click', closeModal);

/** A grey outline of the page while it loads; the words are for screen readers. */
function loading(message = 'Loading…') {
  view().innerHTML = skeleton(message);
}

function skeleton(message = 'Loading…', rows = 6) {
  return `<div class="skeleton-page" aria-busy="true">
    <span class="sr-only" role="status">${esc(message)}</span>
    <span class="sk title"></span><span class="sk sub"></span>
    <div class="card">${Array.from({ length: rows }, () => '<div class="sk-row"><span class="sk"></span><span class="sk"></span><span class="sk"></span></div>').join('')}</div>
  </div>`;
}

const ICONS = {
  inbox: '<path d="M3 13h4l1.5 2h7L17 13h4M5.5 5h13L21 13v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5z"/>',
  doc: '<path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>',
  check: '<path d="m5 12 4.5 4.5L19 7"/>',
  download: '<path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14"/>',
  chevron: '<path d="m7 10 5 5 5-5"/>',
  flag: '<path d="M5 21V4m0 0h11l-2 4 2 4H5"/>',
  upload: '<path d="M12 16V5m-4.5 4.5L12 5l4.5 4.5M5 19h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  archive: '<path d="M4 7h16v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM3 4h18v3H3zM10 11h4"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

/** Nothing to show: say so plainly, with the one useful next step if there is one. */
function emptyState(title, text = '', action = '', iconName = 'inbox') {
  return `<div class="empty"><div class="empty-icon">${icon(iconName)}</div>
    <h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}${action}</div>`;
}

/**
 * The top of every page. Everything but title and subtitle is already HTML,
 * so callers escape what they put in.
 */
function pageHeader({ back, title, status = '', subtitle = '', meta = [], actions = '' }) {
  return `<div class="page-head">
    <div class="page-head-main">
      ${back ? `<a class="back-link" href="${esc(back.href)}">← ${esc(back.label)}</a>` : ''}
      <div class="page-title"><h1>${esc(title)}</h1>${status}</div>
      ${subtitle ? `<p class="page-sub">${esc(subtitle)}</p>` : ''}
      ${meta.filter(Boolean).length ? `<div class="page-meta">${meta.filter(Boolean).map((m) => `<span>${m}</span>`).join('')}</div>` : ''}
    </div>
    ${actions ? `<div class="page-actions">${actions}</div>` : ''}
  </div>`;
}

/** A label and its value, for screens that only show what was entered. */
const readField = (label, value, { html = false } = {}) =>
  `<div class="read-field"><dt>${esc(label)}</dt><dd>${html ? value : esc(value ?? '—') || '—'}</dd></div>`;

/**
 * A short "ⓘ" that opens a longer explanation on hover, focus or tap, so
 * help text does not sit as a paragraph on every screen. side: 'end' opens
 * leftwards (for headers), 'start' rightwards (for labels).
 */
const info = (text, { label = 'More about this', side = 'end' } = {}) => `<span class="info ${side}">
  <button class="info-btn" type="button" aria-label="${esc(label)}">i</button>
  <span class="info-pop" role="tooltip">${esc(text)}</span></span>`;

document.addEventListener('click', (event) => {
  const button = event.target.closest('.info-btn');
  document.querySelectorAll('.info.open').forEach((tip) => { if (tip !== button?.parentElement) tip.classList.remove('open'); });
  if (button) button.parentElement.classList.toggle('open');
});

/**
 * A button that opens a short list of actions. items: [{ id, label, icon }].
 * Wired once for the whole app through data-dropdown.
 */
const dropdown = (label, items, { iconName = 'chevron', primary = false } = {}) => `<div class="dropdown">
  <button class="btn ${primary ? 'primary' : ''}" type="button" data-dropdown aria-haspopup="true" aria-expanded="false">${esc(label)}<span class="btn-caret">${icon(iconName)}</span></button>
  <div class="menu dropdown-menu" role="menu" hidden>
    ${items.map((item) => `<button class="menu-item" type="button" role="menuitem" id="${item.id}">${item.icon ? icon(item.icon) : ''}${esc(item.label)}</button>`).join('')}
  </div></div>`;

const closeDropdowns = (except) => document.querySelectorAll('.dropdown-menu:not([hidden])').forEach((menu) => {
  if (menu === except) return;
  menu.hidden = true;
  menu.previousElementSibling?.setAttribute('aria-expanded', 'false');
});
document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-dropdown]');
  if (!trigger) { closeDropdowns(); return; }
  const menu = trigger.nextElementSibling;
  closeDropdowns(menu);
  menu.hidden = !menu.hidden;
  trigger.setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) menu.querySelector('.menu-item')?.focus();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const open = document.querySelector('.dropdown-menu:not([hidden])');
  if (open) { closeDropdowns(); open.previousElementSibling?.focus(); }
  document.querySelectorAll('.info.open').forEach((tip) => tip.classList.remove('open'));
});

/**
 * A panel that slides in from the right, over a dimmed page. Returns a
 * close function. Esc, the backdrop and the close button all close it.
 */
let closeDrawer = null;
function openDrawer(title, html, { onClose } = {}) {
  closeDrawer?.(false);
  const layer = document.createElement('div');
  layer.id = 'drawer';
  layer.className = 'drawer-layer';
  layer.innerHTML = `<div class="drawer-backdrop" data-drawer-close></div>
    <aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
      <header><h2 id="drawer-title">${esc(title)}</h2>
        <button class="btn ghost icon-btn" type="button" data-drawer-close aria-label="Close">${icon('close')}</button></header>
      <div class="drawer-body">${html}</div>
    </aside>`;
  document.body.append(layer);
  const opener = document.activeElement;
  const close = (refocus = true) => {
    document.removeEventListener('keydown', onKey);
    layer.remove();
    closeDrawer = null;
    if (refocus) opener?.focus?.();
    onClose?.();
  };
  closeDrawer = close;
  const onKey = (event) => { if (event.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  layer.querySelectorAll('[data-drawer-close]').forEach((node) => node.addEventListener('click', () => close()));
  layer.querySelector('.drawer [data-drawer-close]').focus();
  return { close, root: layer };
}

/**
 * On a screen that cannot be changed, a locked field reads as plain text:
 * a box cuts a long value short and looks like something to fill in. The
 * field stays in the page, hidden, so code that reads it still can.
 */
function plainReadOnly(root) {
  root.querySelectorAll('table.data td :is(input, select, textarea):disabled, form[inert] :is(input, select, textarea), .is-readonly :is(input, select, textarea):disabled')
    .forEach((field) => {
      if (['checkbox', 'radio', 'hidden', 'file'].includes(field.type) || field.hidden) return;
      let text = field.tagName === 'SELECT' ? (field.selectedOptions[0]?.textContent || '') : field.value;
      if (!text && field.classList.contains('auto-field')) text = field.placeholder.replace(/\s*auto$/, '');
      if (text && field.type === 'date') text = fmtDate(text);
      const span = document.createElement('span');
      span.className = `ro-text${field.tagName === 'TEXTAREA' ? ' multiline' : ''}`;
      span.textContent = String(text).trim() ? text : '—';
      if (['number', 'date'].includes(field.type)) span.classList.add('nowrap');
      field.hidden = true;
      field.after(span);
    });
}

/**
 * A place to drop files, which also opens the file picker on click or
 * Enter. onFiles gets a FileList.
 */
const dropZone = ({ id, title = 'Drop files here, or click to choose', hint = '', accept = '', multiple = true }) => `
  <div class="dropzone" id="${id}" role="button" tabindex="0">
    <span class="dropzone-icon">${icon('upload')}</span>
    <b>${esc(title)}</b>${hint ? `<span>${esc(hint)}</span>` : ''}
    <input type="file" ${multiple ? 'multiple' : ''} ${accept ? `accept="${esc(accept)}"` : ''} hidden>
  </div>`;

function wireDropZone(zone, onFiles) {
  if (!zone) return;
  const input = zone.querySelector('input[type=file]');
  zone.addEventListener('click', (event) => { if (event.target !== input) input.click(); });
  zone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); }
  });
  input.addEventListener('change', () => { if (input.files.length) onFiles(input.files); input.value = ''; });
  zone.addEventListener('dragover', (event) => { event.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('over');
    if (event.dataTransfer.files.length) onFiles(event.dataTransfer.files);
  });
}

/**
 * The app's own "are you sure?", in place of the browser's. Resolves true or
 * false; Esc and the backdrop count as no.
 */
function confirmDialog({ title, body = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  const layer = el('confirm');
  const yes = el('confirm-yes');
  const no = el('confirm-no');
  el('confirm-title').textContent = title;
  el('confirm-body').textContent = body;
  el('confirm-body').hidden = !body;
  yes.textContent = confirmLabel;
  no.textContent = cancelLabel;
  yes.className = `btn ${danger ? 'danger' : 'primary'}`;
  const previous = document.activeElement;
  layer.hidden = false;
  no.focus();

  return new Promise((resolve) => {
    const finish = (answer) => {
      layer.hidden = true;
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      layer.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      previous?.focus?.();
      resolve(answer);
    };
    const onYes = () => finish(true);
    const onNo = () => finish(false);
    const onBackdrop = (event) => { if (event.target === layer) finish(false); };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); finish(false); }
      if (event.key === 'Tab') { // Keep focus on the two buttons.
        event.preventDefault();
        (document.activeElement === yes ? no : yes).focus();
      }
    };
    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    layer.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey, true);
  });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function route() {
  if (!state.user) return;

  // Approvers open the app to decide, so they start on their inbox.
  const hash = location.hash.slice(1) || (state.user.role === 'approver' ? 'inbox' : 'dashboard');
  const [section, id, sub] = hash.split('/');
  markSection(section);
  closeUserMenu();
  closeNav();
  closeDrawer?.(false);
  // Only a document view widens the page.
  view().classList.remove('doc-wide');
  document.body.classList.remove('doc-expanded');

  try {
    if (section === 'notes' && id) {
      await renderNote(Number(id), sub);
    } else if (section === 'paynotes' && id) {
      await payNotes.renderNotePayments(Number(id));
    } else if (section === 'paynotes') {
      await payNotes.renderList();
    } else if (section === 'paynote' && id) {
      await payNotes.renderPayNote(Number(id), sub);
    } else if (section === 'inbox') {
      await dashboard.renderInbox();
    } else if (section === 'masters' && state.user.role === 'admin') {
      await renderMasters(id);
    } else if (section === 'masters') {
      // Masters is for administrators; anyone else lands on Home.
      history.replaceState(null, '', '#dashboard');
      markSection('dashboard');
      await dashboard.renderDashboard();
    } else if (section === 'dashboard') {
      await dashboard.renderDashboard();
    } else {
      await renderList();
    }
  } catch (error) {
    showError(error);
    view().innerHTML = `<div class="card">${emptyState('That did not load', error.message,
      '<a class="btn" href="#dashboard">Back to Home</a>', 'doc')}</div>`;
  }
}

window.addEventListener('hashchange', route);

/* On a phone the sections fold into a menu under one button. */
function closeNav() {
  document.querySelector('.topbar')?.classList.remove('nav-open');
  el('nav-toggle')?.setAttribute('aria-expanded', 'false');
}
el('nav-toggle')?.addEventListener('click', (event) => {
  event.stopPropagation();
  const open = !document.querySelector('.topbar').classList.contains('nav-open');
  document.querySelector('.topbar').classList.toggle('nav-open', open);
  el('nav-toggle').setAttribute('aria-expanded', String(open));
  if (open) document.querySelector('.topnav .nav-link[aria-current="page"], .topnav .nav-link')?.focus();
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.topnav, #nav-toggle')) closeNav();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.querySelector('.topbar.nav-open')) { closeNav(); el('nav-toggle').focus(); }
});

/** Underline the section the page belongs to. */
function markSection(section) {
  const owner = { inbox: 'inbox', notes: 'notes', paynotes: 'paynotes', paynote: 'paynotes', masters: 'masters' }[section] || 'dashboard';
  document.querySelectorAll('.nav-link').forEach((link) => {
    if (link.dataset.section === owner) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  // The phone's menu button names the section you are in.
  const current = document.querySelector(`.nav-link[data-section="${owner}"]`);
  if (current && el('nav-toggle-label')) el('nav-toggle-label').textContent = current.firstChild.textContent.trim();
}

// The account menu: who is signed in, password and sign out.
function closeUserMenu() {
  el('user-menu').hidden = true;
  el('user-button').setAttribute('aria-expanded', 'false');
}
el('user-button').addEventListener('click', (event) => {
  event.stopPropagation();
  const open = el('user-menu').hidden;
  el('user-menu').hidden = !open;
  el('user-button').setAttribute('aria-expanded', String(open));
  if (open) el('user-menu').querySelector('.menu-item')?.focus();
});
document.addEventListener('click', (event) => {
  if (!el('user-menu').hidden && !event.target.closest('.user-menu')) closeUserMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el('user-menu').hidden) { closeUserMenu(); el('user-button').focus(); }
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

el('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const errorNode = el('login-error');
  const submit = el('login-submit');
  errorNode.hidden = true;
  submit.classList.add('busy');

  try {
    const result = await api.post('/auth/login', {
      username: form.get('username'),
      password: form.get('password'),
    });
    state.user = result.user;
    await start();
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
  } finally {
    submit.classList.remove('busy');
  }
});

el('change-password').addEventListener('click', () => { closeUserMenu(); changePasswordDialog(); });

el('logout').addEventListener('click', async () => {
  await api.post('/auth/logout').catch(() => {});
  location.reload();
});

async function start() {
  el('login').hidden = true;
  el('app').hidden = false;
  showWho();

  await Promise.all([
    api.get('/projects').then((r) => { state.projects = r.projects; }).catch(() => {}),
    api.get('/integrations/siteerp/vendors').then((r) => { state.vendors = r.vendors; }).catch(() => {}),
    api.get('/auth/users').then((r) => { state.users = r.users; }).catch(() => {}),
    api.get('/tax/sections').then((r) => { state.taxCatalogue = r; }).catch(() => {}),
  ]);

  refreshInboxCount();
  await route();
}

/**
 * Name, role and initials in the top bar. Anyone still on a password that was
 * given to them sees a dot on their initials and a note in the menu: visible
 * on every page, never in the way.
 */
function showWho() {
  const user = state.user;
  const name = user.full_name || user.username || '';
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
  const role = user.designation || humanize(user.role);
  el('who-name').textContent = name;
  // Masters (people, vendors, projects) is for administrators only.
  document.querySelector('.nav-link[data-section="masters"]').hidden = user.role !== 'admin';
  el('who-role').textContent = role;
  el('menu-name').textContent = name;
  el('menu-role').textContent = `${role} · ${user.username || ''}`;
  el('who-initials').textContent = initials;
  el('menu-initials').textContent = initials;
  const givenPassword = !user.password_changed_at;
  el('who-initials').classList.toggle('flag', givenPassword);
  el('password-note').hidden = !givenPassword;
  el('user-button').title = givenPassword ? 'You are still using the password you were given' : '';
}

/** The badge on Inbox: the same items the Inbox page lists. */
async function refreshInboxCount() {
  try {
    setInboxCount(await dashboard.waitingCount());
  } catch { /* not critical */ }
}

function setInboxCount(total) {
  const badge = el('inbox-count');
  badge.textContent = total;
  badge.hidden = !total;
  badge.title = `${total} waiting on you`;
  const onMenu = el('nav-toggle-count');
  if (onMenu) {
    onMenu.textContent = total;
    onMenu.hidden = !total;
    onMenu.title = badge.title;
  }
}

// ---------------------------------------------------------------------------
// Note list
// ---------------------------------------------------------------------------

/** The list's status groups, as filter chips. */
const NOTE_GROUPS = [
  ['all', 'All', () => true],
  ['draft', 'Drafts', (n) => n.status === 'draft' && !n.edit_request_pending],
  ['approval', 'In approval', (n) => /^pending_(check|accounts|verify|approval)$/.test(n.status) && !n.edit_request_pending],
  ['returned', 'Returned', (n) => ['on_hold', 'rejected'].includes(n.status) || n.edit_request_pending],
  ['payment', 'In payment', (n) => ['approved', 'pending_closure'].includes(n.status)],
  ['closed', 'Closed', (n) => n.status === 'closed'],
];
const STATUS_ORDER = ['draft', 'pending_check', 'pending_accounts', 'pending_verify', 'pending_approval', 'on_hold', 'rejected', 'approved', 'pending_closure', 'closed'];

/** Every note the person can see, a page of 200 at a time. */
async function loadAllNotes() {
  const all = [];
  for (let offset = 0; offset < 10000; offset += 200) {
    const { notes } = await api.get(`/notes?limit=200&offset=${offset}`);
    all.push(...notes);
    if (notes.length < 200) break;
  }
  return all;
}

/** Text that a search matches against. */
const haystack = (...parts) => parts.filter(Boolean).join(' ').toLowerCase();

/** The notes list as a spreadsheet: raw figures, so Excel can add them up. */
const NOTE_EXPORT_COLUMNS = [
  { label: 'Note number', value: (n) => n.note_no || `#${n.id}` },
  { label: 'Requisition', value: (n) => n.requisition_no },
  { label: 'Date', value: (n) => csvDate(n.note_date) },
  { label: 'Subject', value: (n) => n.subject },
  { label: 'Project', value: (n) => n.project_name },
  { label: 'Vendor', value: (n) => n.selected_vendor },
  { label: 'Value (₹)', value: (n) => csvNumber(n.basic_amount) },
  { label: 'Quotations', value: (n) => csvNumber(n.quotation_count) },
  { label: 'Status', value: (n) => (n.edit_request_pending ? 'Edits required' : STATUS_LABEL[n.status] || humanize(n.status)) },
  { label: 'Prepared by', value: (n) => n.preparer_name },
];

async function renderList() {
  loading('Loading approval notes…');

  const notes = await loadAllNotes();
  const canCreate = ['preparer', 'checker', 'verifier', 'accounts', 'approver', 'admin'].includes(state.user.role);
  const filters = state.noteFilters || (state.noteFilters = { group: 'all', project: '', q: '' });
  const projects = [...new Set(notes.map((n) => n.project_name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (filters.project && !projects.includes(filters.project)) filters.project = '';

  view().innerHTML = `
    ${pageHeader({
      title: 'Approval notes',
      subtitle: `${notes.length} note${notes.length === 1 ? '' : 's'} you can see. Most recently changed first; choose a column to sort.`,
      actions: canCreate ? '<button class="btn primary" id="new-note">New note</button>' : '',
    })}
    <div class="filter-bar">
      <div id="note-chips"></div>
      <span class="spacer"></span>
      ${projects.length > 1 ? `<select id="note-project" aria-label="Project">
        <option value="">All projects</option>
        ${projects.map((p) => `<option ${p === filters.project ? 'selected' : ''}>${esc(p)}</option>`).join('')}
      </select>` : ''}
      <input type="search" id="search" placeholder="Search number, subject, vendor…" aria-label="Search notes" value="${esc(filters.q)}">
      <button class="btn list-export" type="button" id="export-notes" title="Download the notes shown, for Excel">${icon('download')} Export</button>
    </div>
    <div class="card">
      <div class="card-body tight" id="list-body"></div>
    </div>`;

  const list = mountList(el('list-body'), {
    label: 'notes',
    href: (note) => `#notes/${note.id}`,
    empty: () => (filters.q || filters.project || filters.group !== 'all'
      ? emptyState('No notes match', 'Try another filter, or clear the search.', '<button class="btn" id="clear-filters">Clear filters</button>', 'search')
      : emptyState('No approval notes yet', 'Notes appear here once someone starts one.',
        canCreate ? '<button class="btn primary" id="empty-new-note">New note</button>' : '', 'doc')),
    columns: [
      { key: 'note_no', label: 'Number', cls: 'nowrap', cell: (note) => `<span class="mono">${esc(note.note_no || `#${note.id}`)}</span>
        ${note.requisition_no ? `<div class="muted mono" title="Reqflow requisition">${esc(note.requisition_no)}</div>` : ''}` },
      { key: 'note_date', label: 'Date', cls: 'nowrap', defaultDir: 'desc', cell: (note) => fmtDate(note.note_date) },
      { key: 'subject', label: 'Subject', cls: 'cell-clip', cell: (note) => `<span class="ellipsis" title="${esc(note.subject)}">${esc(note.subject || '—')}</span>
        ${Number(note.unreviewed_count) > 0
          ? `<span class="badge bad mt-1">${note.unreviewed_count} unconfirmed quotation${Number(note.unreviewed_count) === 1 ? '' : 's'}</span>` : ''}` },
      { key: 'project_name', label: 'Project', cell: (note) => `<span class="clip" title="${esc(note.project_name || '')}">${esc(note.project_name || '—')}</span>` },
      { key: 'selected_vendor', label: 'Vendor', cell: (note) => `<span class="clip" title="${esc(note.selected_vendor || '')}">${esc(note.selected_vendor || '—')}</span>` },
      { key: 'basic_amount', label: 'Value (₹)', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => Number(note.basic_amount) || 0, cell: (note) => money(note.basic_amount, 0) },
      { key: 'quotation_count', label: 'Quotes', cls: 'num', thCls: 'right', defaultDir: 'desc', sort: (note) => Number(note.quotation_count) || 0, cell: (note) => note.quotation_count },
      { key: 'status', label: 'Status', sort: (note) => STATUS_ORDER.indexOf(note.status), cell: listStatusBadge },
    ],
  });

  const apply = () => {
    const q = filters.q.toLowerCase();
    const base = notes.filter((n) => (!filters.project || n.project_name === filters.project)
      && (!q || haystack(n.note_no, n.subject, n.requisition_no, n.selected_vendor, n.project_name, n.preparer_name).includes(q)));
    const groups = NOTE_GROUPS.map(([key, label, test]) => ({ key, label, count: base.filter(test).length }))
      .filter((g) => g.key === 'all' || g.count || g.key === filters.group);
    el('note-chips').innerHTML = filterChips(groups, filters.group, 'Status');
    const test = NOTE_GROUPS.find(([key]) => key === filters.group)?.[2] || (() => true);
    list.set(base.filter(test));
  };

  el('note-chips').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-chip]');
    if (!chip) return;
    filters.group = chip.dataset.chip;
    apply();
  });
  el('note-project')?.addEventListener('change', (event) => { filters.project = event.target.value; apply(); });
  el('search').addEventListener('input', debounce((event) => { filters.q = event.target.value.trim(); apply(); }, 150));
  el('new-note')?.addEventListener('click', newNoteDialog);
  el('export-notes').addEventListener('click', () => {
    const rows = list.rows();
    if (!rows.length) { toast('No notes to export: clear the filters first.', 'bad'); return; }
    downloadCsv(`approval-notes-${today()}.csv`, NOTE_EXPORT_COLUMNS, rows);
  });
  el('list-body').addEventListener('click', (event) => {
    if (event.target.closest('#empty-new-note')) newNoteDialog();
    if (event.target.closest('#clear-filters')) {
      Object.assign(filters, { group: 'all', project: '', q: '' });
      el('search').value = '';
      if (el('note-project')) el('note-project').value = '';
      apply();
    }
  });
  apply();
}

const truncate = (value, length) => {
  const s = String(value || '');
  return s.length > length ? `${s.slice(0, length - 1)}…` : s;
};

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

async function newNoteDialog() {
  try {
    const { projects } = await api.get('/integrations/reqflow/projects');
    state.reqflowProjects = projects;
  } catch (error) {
    showError(error);
    return;
  }

  openModal('New approval note', `
    <form id="new-note-form" class="new-note-form">
      <div class="field"><label for="new-note-number">Approval note number</label>
        <input id="new-note-number" name="note_no" required maxlength="160" autocomplete="off"
          placeholder="e.g. YG/Port/26-27/November/3">
        <small>Enter the number approved for this note. The format is flexible, but it must be unique.</small>
      </div>
      <div class="field new-note-subject"><span>Subject</span>
        <textarea name="subject" required placeholder="Requirement of … for our vessel … at …"></textarea>
        <small>Write a short title that explains what approval is needed.</small>
      </div>
      <section class="req-picker" aria-labelledby="req-picker-title">
        <div class="req-picker-heading">
          <div><h3 id="req-picker-title">Reqflow requisition <span class="req-required">Required · Annexure A</span></h3>
            <p>Search and select the requisition this approval note will cover.</p></div>
        </div>
        <div class="field req-search-field"><label for="req-search">Search requisitions</label>
          <input id="req-search" type="search" placeholder="Number, item, purpose or site…" autocomplete="off">
        </div>
        <div class="req-filters">
          <div class="field"><label for="req-status">Status</label><select id="req-status"><option value="" selected>All statuses</option></select></div>
          <div class="field"><label for="req-project">Project</label><select id="req-project"><option value="">All projects</option>
          ${state.reqflowProjects.map((p) => `<option value="${esc(p.source_id)}">${esc(p.name)}</option>`).join('')}
        </select></div>
          <div class="field"><label for="req-sort">Sort by</label><select id="req-sort">
          <option value="updated">Recently updated</option><option value="date">Requisition date</option>
          <option value="reference">Requisition number</option><option value="project">Project</option>
          <option value="status">Status</option>
        </select></div>
          <div class="field"><label for="req-direction">Order</label><select id="req-direction">
          <option value="desc">Descending</option><option value="asc">Ascending</option>
        </select></div>
        </div>
        <div class="req-results-panel">
          <div class="req-results-heading"><strong>Matching requisitions</strong><span class="req-page-count" id="req-page">Loading…</span></div>
          <select id="req-results" name="source_requisition_id" class="req-results" required size="7">
            <option value="">Loading live Reqflow data…</option>
          </select>
          <div class="req-pagination">
            <button type="button" class="btn small" id="req-prev">Previous</button>
            <button type="button" class="btn small" id="req-next">Next</button>
            <span class="spacer"></span><button type="button" class="btn small ghost" id="req-refresh">Refresh list</button>
          </div>
        </div>
        <div id="req-selected-project" class="req-selected-card" hidden></div>
        <p class="req-help">New Reqflow requisitions appear when you refresh. Check the status before choosing; approval notes should normally use an approved requisition.</p>
      </section>
      <div class="field"><span>Item description (printed on the front page)</span>
        <textarea name="item_description" placeholder="We need … We have received quotes from … The detail is as under."></textarea>
        <small>Describe the items or work being considered for approval.</small>
      </div>
      <div class="new-note-actions"><span class="muted">You can add quotations and assessment details after creating the note.</span>
        <button class="btn primary" type="submit">Create approval note</button></div>
    </form>`);
  el('modal').classList.add('new-note-modal');

  const pageSize = 50;
  let offset = 0;
  let total = 0;
  let latestRequest = 0;
  const statusSelect = el('req-status');
  const results = el('req-results');
  const search = el('req-search');
  const queryRows = async () => {
    const requestNumber = ++latestRequest;
    const params = new URLSearchParams({
      q: search.value.trim(), status: statusSelect.value,
      project_id: el('req-project').value, sort: el('req-sort').value,
      direction: el('req-direction').value, limit: String(pageSize), offset: String(offset),
    });
    results.innerHTML = '<option value="">Loading…</option>';
    el('req-page').textContent = 'Loading…';
    try {
      const data = await api.get(`/integrations/reqflow/requisitions?${params}`);
      if (requestNumber !== latestRequest) return;
      total = data.total;
      const currentStatus = statusSelect.value;
      statusSelect.innerHTML = `<option value="">All statuses</option>${data.statuses.map((s) => `<option value="${esc(s)}">${esc(s.replaceAll('_', ' '))}</option>`).join('')}`;
      if ([...statusSelect.options].some((o) => o.value === currentStatus)) statusSelect.value = currentStatus;
      else {
        statusSelect.value = '';
        if (currentStatus) { offset = 0; return queryRows(); }
      }
      if (offset >= total && offset > 0) { offset = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize); return queryRows(); }
      results.innerHTML = data.requisitions.length
        ? `<option value="">Choose a requisition…</option>${data.requisitions.map((r) => {
          const requisitionStatus = String(r.source_status || 'unknown');
          return `<option value="${esc(r.source_id)}" data-project="${esc(r.project_name || r.site_name || 'No project')}" data-reference="${esc(r.ref_number)}" data-status="${esc(requisitionStatus)}" data-items="${r.item_count}" data-description="${esc(r.purpose || r.notes || '')}">${esc(r.ref_number)} · ${esc(r.project_name || r.site_name || 'No project')} · ${esc(requisitionStatus.replaceAll('_', ' '))} · ${fmtDate(r.requisition_date)} · ${r.item_count} item(s)</option>`;
        }).join('')}`
        : '<option value="">No requisitions match these filters.</option>';
      el('req-page').textContent = total ? `${offset + 1}–${Math.min(offset + pageSize, total)} of ${total}` : '0 requisitions';
      el('req-prev').disabled = offset === 0;
      el('req-next').disabled = offset + pageSize >= total;
      showSelectedProject();
    } catch (error) {
      if (requestNumber !== latestRequest) return;
      results.innerHTML = '<option value="">Could not load Reqflow requisitions.</option>';
      el('req-page').textContent = 'Connection error';
      showError(error);
    }
  };
  const showSelectedProject = () => {
    const option = results.selectedOptions[0];
    const holder = el('req-selected-project');
    if (!option?.value) { holder.hidden = true; holder.textContent = ''; return; }
    holder.hidden = false;
    holder.innerHTML = `<span class="req-selected-check">✓</span><div class="req-selected-copy"><small>Selected requisition</small><strong>${esc(option.dataset.reference || option.textContent.split(' · ')[0])}</strong><span>${esc(option.dataset.project || 'No project')} · ${esc(option.dataset.items || '0')} item(s)</span>${option.dataset.description ? `<span>${esc(option.dataset.description)}</span>` : '<span>No requisition description recorded.</span>'}</div><span class="badge ${option.dataset.status === 'approved' ? 'approved' : 'draft'}">${esc((option.dataset.status || '').replaceAll('_', ' '))}</span>`;
  };
  const debouncedSearch = debounce(() => { offset = 0; queryRows(); }, 300);
  search.addEventListener('input', debouncedSearch);
  for (const id of ['req-status', 'req-project', 'req-sort', 'req-direction']) {
    el(id).addEventListener('change', () => { offset = 0; queryRows(); });
  }
  results.addEventListener('change', showSelectedProject);
  el('new-note-form').addEventListener('input', (event) => { event.currentTarget.dataset.dirty = 'true'; });
  el('new-note-form').addEventListener('change', (event) => { event.currentTarget.dataset.dirty = 'true'; });
  el('req-prev').addEventListener('click', () => { offset = Math.max(0, offset - pageSize); queryRows(); });
  el('req-next').addEventListener('click', () => { if (offset + pageSize < total) { offset += pageSize; queryRows(); } });
  el('req-refresh').addEventListener('click', queryRows);
  queryRows();

  el('new-note-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.target));
    try {
      const { note } = await api.post('/notes', form);
      closeModal();
      toast('Note created.', 'good');
      go(`#notes/${note.id}`);
    } catch (error) { showError(error); }
  });
}

// ---------------------------------------------------------------------------
// A single note
// ---------------------------------------------------------------------------

async function renderNote(id, tab) {
  loading('Loading the note…');
  const { note } = await api.get(`/notes/${id}`);
  state.note = note;
  // Reviewers sign off the printed note, so anyone but its preparer opens on it.
  state.tab = tab || (Number(note.prepared_by) === Number(state.user.id) ? 'details' : 'document');

  const unconfirmed = note.quotations.filter((q) => q.extraction_status === 'extracted').length;
  const unverifiedTax = note.items.filter((i) => !i.tax_verified).length;
  const checks = noteChecks(note);
  const checksOn = (key) => checks.filter((c) => c.tab === key).length;

  const tabs = [
    { key: 'document', label: 'Document' },
    { key: 'details', label: 'Details' },
    { key: 'quotations', label: 'Quotations', count: note.quotations.length, alert: unconfirmed > 0 },
    { key: 'compare', label: 'Comparison' },
    { key: 'items', label: 'Priced schedule', count: note.items.length },
    { key: 'accounts', label: 'Accounts', alert: unverifiedTax > 0 && note.items.length > 0 },
    { key: 'schedule', label: 'Payment schedule', count: note.milestones.length },
    { key: 'workflow', label: 'Workflow' },
  ];
  const blockingCount = checks.filter((c) => c.blocking).length;
  const isEditing = editing(note);

  view().innerHTML = `
    ${pageHeader({
      back: { href: '#notes', label: 'Approval notes' },
      title: note.note_no || `Note #${note.id}`,
      status: `${statusBadge(note.status, note.edit_request_pending)}${isEditing ? statusChip('Editing', 'pending') : ''}`,
      subtitle: note.subject || '',
      meta: [
        note.project_name ? esc(note.project_name) : '',
        note.selected_quotation?.vendor_name ? `<b>${esc(note.selected_quotation.vendor_name)}</b>` : '',
        note.totals?.grandTotal ? `₹${money(note.totals.grandTotal, 0)}` : '',
        note.note_date ? esc(fmtDate(note.note_date)) : '',
        note.preparer_name ? `Prepared by ${esc(note.preparer_name)}` : '',
        offerChip(note),
      ],
      actions: `
        ${checks.length ? `<button class="btn checks-btn ${blockingCount ? 'has-blocking' : ''}" type="button" id="open-checks"
          title="Points noticed while preparing this note">${icon('flag')}${checks.length} check${checks.length === 1 ? '' : 's'}</button>` : ''}
        ${dropdown('Download', [
          { id: 'download-pdf', label: 'Approval note (PDF)', icon: 'doc' },
          { id: 'download-package', label: 'Note with every annexure (.zip)', icon: 'archive' },
        ])}
        ${editable(note) && !isEditing ? '<button class="btn primary" id="edit-note-toggle">Edit</button>' : ''}
        ${['approved', 'pending_closure', 'closed'].includes(note.status) ? '<button class="btn primary" id="open-pay-notes">Pay Notes</button>' : ''}`,
    })}

    ${readinessBanner(note, checks)}

    <div class="tabs" role="tablist">${tabs.map((t) => {
      const count = checksOn(t.key);
      const dot = t.alert || count;
      return `
      <button class="tab ${state.tab === t.key ? 'active' : ''}" role="tab" aria-selected="${state.tab === t.key}" data-tab="${t.key}"
        ${count ? `title="${count} check${count === 1 ? '' : 's'} on this tab"` : ''}>
        ${esc(t.label)}${t.count !== undefined ? `<span class="count">${t.count}</span>` : ''}${dot ? '<span class="dot" aria-hidden="true"></span>' : ''}
      </button>`;
    }).join('')}</div>

    <div id="tab-body"></div>`;

  view().querySelectorAll('[data-tab]').forEach((button) => {
    button.addEventListener('click', async () => {
      if (!await leaveTabOk()) return;
      go(`#notes/${note.id}/${button.dataset.tab}`);
    });
  });
  el('open-checks')?.addEventListener('click', () => openChecks(note, checks));
  el('open-pay-notes')?.addEventListener('click', () => go(`#paynotes/${note.id}`));
  const downloadButton = view().querySelector('[data-dropdown]');
  el('download-pdf').addEventListener('click', () => downloadFile(downloadButton, `/api/notes/${note.id}/document`, `Approval-Note-${note.id}.pdf`));
  el('download-package').addEventListener('click', () => downloadFile(downloadButton, `/api/notes/${note.id}/package`, `Approval-Note-${note.id}.zip`));
  el('edit-note-toggle')?.addEventListener('click', async () => {
    state.editModeNoteId = note.id;
    // There is nothing to edit on the preview, so editing starts on Details.
    if (['document', 'workflow'].includes(state.tab)) { go(`#notes/${note.id}/details`); return; }
    await renderNote(note.id, state.tab);
  });

  renderTab();
}

/** Which tab a readiness point belongs to, so it can link there. */
function checkTab(text, note) {
  if (note.comparison.flags.some((flag) => flag.message === text)) return 'compare';
  if (note.deductions.warnings.includes(text)) return 'accounts';
  if ((note.schedule.warnings || []).includes(text) || /payment schedule/i.test(text)) return 'schedule';
  if (/vendor has been selected|selecting the vendor/i.test(text)) return 'compare';
  if (/quotation|extraction|machine-read|copy is attached/i.test(text)) return 'quotations';
  if (/priced schedule/i.test(text)) return 'items';
  return 'details';
}

/** Everything readiness found, blocking first, each tied to its tab. */
const noteChecks = (note) => [
  ...note.readiness.blocking.map((text) => ({ text, blocking: true, tab: checkTab(text, note) })),
  ...note.readiness.advisory.map((text) => ({ text, blocking: false, tab: checkTab(text, note) })),
];

const CHECK_TABS = [['details', 'Details'], ['quotations', 'Quotations'], ['compare', 'Comparison'], ['items', 'Priced schedule'],
  ['accounts', 'Accounts'], ['schedule', 'Payment schedule']];

/** The checks, grouped by tab in the side panel. */
function openChecks(note, checks = noteChecks(note), onlyTab = null) {
  const blocking = checks.filter((c) => c.blocking).length;
  const groups = CHECK_TABS
    .map(([key, label]) => ({ key, label, items: checks.filter((c) => c.tab === key) }))
    .filter((group) => group.items.length && (!onlyTab || group.key === onlyTab));
  openDrawer(onlyTab ? `Checks on ${CHECK_TABS.find(([key]) => key === onlyTab)?.[1]}` : `${checks.length} check${checks.length === 1 ? '' : 's'}`, `
    <p class="drawer-lead">${blocking
      ? `${blocking} of these must be dealt with before the note can be submitted.`
      : 'Points noticed while the note was prepared. None of them stops it being submitted, but reviewers will see the same list.'}</p>
    ${groups.map((group) => `<section class="check-group">
      <header><h3>${esc(group.label)}</h3><span class="count">${group.items.length}</span><span class="spacer"></span>
        ${state.tab === group.key ? '<span class="muted text-xs">This tab</span>'
          : `<a class="link-btn" href="#notes/${note.id}/${group.key}" data-drawer-close>Open the tab →</a>`}</header>
      <ul>${group.items.map((c) => `<li class="check-item ${c.blocking ? 'blocking' : ''}">
        ${c.blocking ? '<span class="check-must">Must fix</span>' : ''}${esc(c.text)}</li>`).join('')}</ul>
    </section>`).join('')}`);
}

/** Only what needs doing now stays above the tabs; the rest is behind the checks button. */
function readinessBanner(note, checks) {
  let html = '';

  if (note.edit_request_pending) {
    html += `<div class="notice warn"><strong>Edits required before approval can continue</strong>
      <p>${esc(note.edit_request.request_text)}</p>
      <p class="muted">Requested by ${esc(note.edit_request.requested_by_name)} (${esc(note.edit_request.requested_by_role)}) on ${fmtDateTime(note.edit_request.requested_at)}. Update the note, then resubmit it for every approval stage.</p></div>`;
  }

  const blocking = checks.filter((c) => c.blocking);
  if (blocking.length) {
    html += `<div class="notice warn checks-banner"><strong>Before this note can be submitted</strong>
      <ul>${blocking.map((c) => `<li>${esc(c.text)}${state.tab === c.tab ? ''
        : ` <a class="link-btn" href="#notes/${note.id}/${c.tab}">${esc(CHECK_TABS.find(([key]) => key === c.tab)?.[1] || '')} →</a>`}</li>`).join('')}</ul></div>`;
  } else if (note.status === 'draft' && editable(note)) {
    html += `<div class="notice good row-notice"><span><strong>Ready to submit.</strong> Everything required is in place.</span>
      ${state.tab === 'workflow' ? '' : `<a class="link-btn" href="#notes/${note.id}/workflow">Submit it from Workflow →</a>`}</div>`;
  }

  return html;
}

/** A one-line pointer to the checks for one tab, in place of a list on the tab. */
function tabChecksNote(note, key) {
  const count = noteChecks(note).filter((c) => c.tab === key).length;
  if (!count) return '';
  return `<div class="notice amber row-notice"><span>${count} point${count === 1 ? '' : 's'} on this tab for the reviewer to know about.</span>
    <button class="link-btn" type="button" data-tab-checks="${key}">Show them</button></div>`;
}

/**
 * While editing, the save for the tab and the way out sit in one bar at the
 * bottom of the screen.
 */
const editBar = (save = '') => `<div class="edit-bar" role="region" aria-label="Editing">
  <span class="edit-bar-state"><span class="edit-dot" aria-hidden="true"></span><b>Editing</b>
    <span class="muted" data-dirty-text>No unsaved changes</span></span>
  <span class="spacer"></span>
  <button class="btn" type="button" data-edit-done>Done editing</button>
  ${save}
</div>`;

/** True when it is fine to leave the tab: nothing typed, or the person agrees to drop it. */
async function leaveTabOk() {
  if (!state.tabDirty) return true;
  const leave = await confirmDialog({
    title: 'Discard unsaved changes?',
    body: 'What you changed on this tab has not been saved.',
    confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', danger: true,
  });
  if (leave) state.tabDirty = false;
  return leave;
}

function renderTab() {
  const body = el('tab-body');
  const note = state.note;

  const renderers = {
    document: documentTab,
    details: detailsTab,
    quotations: quotationsTab,
    compare: compareTab,
    items: itemsTab,
    accounts: accountsTab,
    schedule: scheduleTab,
    workflow: workflowTab,
  };

  view().classList.remove('doc-wide');
  document.body.classList.remove('doc-expanded');
  state.tabDirty = false;
  const html = (renderers[state.tab] || detailsTab)(note);
  const needsBar = editing(note) && state.tab !== 'document' && !html.includes('class="edit-bar"');
  body.innerHTML = html + (needsBar ? editBar() : '');
  // The bar sticks to the bottom of the screen, so it must come last.
  const bar = body.querySelector(':scope > .edit-bar');
  if (bar) body.append(bar);
  (WIRE[state.tab] || (() => {}))(note);
  if (!editing(note)) plainReadOnly(body);

  if (editing(note)) {
    const markDirty = (event) => {
      if (event.target.closest('.edit-bar, .dropzone') || event.target.type === 'file') return;
      state.tabDirty = true;
      const text = body.querySelector('[data-dirty-text]');
      if (text) { text.textContent = 'Unsaved changes'; text.classList.add('dirty'); }
    };
    body.addEventListener('input', markDirty);
    body.addEventListener('change', markDirty);
  }
  body.querySelector('[data-edit-done]')?.addEventListener('click', async () => {
    if (!await leaveTabOk()) return;
    state.editModeNoteId = null;
    await renderNote(note.id, state.tab);
  });
  body.querySelectorAll('[data-tab-checks]').forEach((button) => {
    button.addEventListener('click', () => openChecks(note, noteChecks(note), button.dataset.tabChecks));
  });
}

const WIRE = {};

async function reload() {
  const { note } = await api.get(`/notes/${state.note.id}`);
  state.note = note;
  await renderNote(note.id, state.tab);
  refreshInboxCount();
}

const ACTIVE_WORKFLOW_STAGES = {
  pending_check: ['check', 'accounts'], pending_accounts: ['accounts'], pending_verify: ['verify'],
};
const REVIEW_ROLE = { check: 'checker', accounts: 'accounts', verify: 'verifier', approve: 'approver',
  approve_md: 'approver', approve_chairman: 'approver' };
/** The Head of Accounts signs with their own name; other Accounts logins type one. */
const signsAsSelf = () => /head of accounts/i.test(state.user?.designation || '');

const openApprovalStages = (note) => {
  if (note.status === 'pending_approval') {
    const pending = (note.steps || []).filter((step) => step.decision === 'pending');
    if (pending.length) {
      const order = Math.min(...pending.map((step) => Number(step.step_order) || 0));
      return [...new Set(pending.filter((step) => Number(step.step_order) === order).map((step) => step.step_type))];
    }
    if (note.steps?.some((step) => step.step_type === 'approve')) return ['approve'];
  }
  return ACTIVE_WORKFLOW_STAGES[note.status] || [];
};
const userHasWorkflowStep = (note, stageTypes = openApprovalStages(note)) => state.user.role === 'admin'
  || note.steps.some((step) => stageTypes.includes(step.step_type)
    && REVIEW_ROLE[step.step_type] === state.user.role && step.decision === 'pending'
    // Any Accounts user may take an Accounts step, whoever it is named to.
    && (step.assignee_id == null || Number(step.assignee_id) === Number(state.user.id) || step.step_type === 'accounts'));
const editable = (note) => ['approved', 'pending_closure', 'closed'].includes(note.status) ? false
  : ['draft', 'on_hold', 'rejected'].includes(note.status)
    ? state.user.role === 'admin' || Number(note.prepared_by) === Number(state.user.id)
    : userHasWorkflowStep(note);
const editing = (note) => editable(note) && Number(state.editModeNoteId) === Number(note.id);

// --- Document --------------------------------------------------------------

/**
 * The note as it will be printed, with the decision panel beside it. Every
 * approval level checks and signs this, so reviewers open the note here.
 */
function documentTab(note) {
  view().classList.add('doc-wide');
  const { myTurn } = workflowContext(note);
  return `
  <div class="doc-review">
    ${pdfViewer({ src: `/api/notes/${note.id}/document?inline=1`, title: 'Approval note', downloadName: `Approval-Note-${note.id}.pdf` })}
    <aside class="doc-review-side" id="decision-panel">
      ${noteDecisionCard(note)}
      <div class="card">
        <header><h3>Approval progress</h3></header>
        <div class="card-body">${workflowProgress(note)}</div>
      </div>
    </aside>
  </div>
  ${myTurn ? decisionBar() : ''}`;
}

WIRE.document = (note) => {
  mountPdfViewer(view().querySelector('.pdfv'));
  wireWorkflowActions(note);
};

// --- The decision panel, shared with Pay Notes ------------------------------

/** Days since a moment, for "waiting 3 days". */
const daysSince = (value) => (value ? Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 86400000)) : null);
const daysLabel = (n) => (n == null ? '' : n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'}`);

/**
 * The reviewer's card: what this is, then one clear Approve and the two
 * heavier choices behind it. Buttons carry data-act and are wired by
 * wireDecision(), so the mobile bar can share them.
 */
function decisionPanel({ myTurn, stageLabel = '', days = null, facts = [], notices = '', canRequestEdits = false, correction = false, body = '' }) {
  return `
    <div class="card decision">
      <header><h3>${myTurn ? 'Your decision' : 'Status'}</h3>
        ${myTurn && days != null ? `<span class="spacer"></span>${statusChip(`Waiting ${daysLabel(days)}`, days >= 7 ? 'rejected' : 'pending')}` : ''}</header>
      <div class="card-body">
        ${myTurn ? `<p class="decision-stage">Waiting on you at the <b>${esc(stageLabel)}</b> stage.</p>` : ''}
        ${facts.length ? `<dl class="decision-facts">${facts.filter(([, v]) => v).map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`).join('')}</dl>` : ''}
        ${notices}
        ${myTurn ? `
          <div class="decision-actions">
            <button class="btn good large wide" type="button" data-act="approve">Approve</button>
            <div class="decision-secondary">
              <button class="btn" type="button" data-act="hold">Put on hold</button>
              <button class="btn danger-outline" type="button" data-act="reject">Reject</button>
            </div>
            ${canRequestEdits ? '<button class="btn ghost wide" type="button" data-act="edits">Request edits from the preparer</button>' : ''}
          </div>
          ${correction ? '<p class="decision-correct"><button class="link-btn" type="button" data-act="correct">Make a correction yourself →</button></p>' : ''}` : ''}
        ${body}
      </div>
    </div>`;
}

/** On a phone or tablet the three decisions stay at the bottom of the screen. */
const decisionBar = () => `
  <div class="decision-bar" role="group" aria-label="Your decision">
    <button class="btn good" type="button" data-act="approve">Approve</button>
    <button class="btn" type="button" data-act="hold">Hold</button>
    <button class="btn danger-outline" type="button" data-act="reject">Reject</button>
    <button class="btn ghost" type="button" data-act="details" aria-label="Show the decision panel">Details</button>
  </div>`;

/**
 * Asks for the words a decision needs, in a dialog. onConfirm gets the text;
 * if it throws, the dialog stays open with the error.
 */
function decisionDialog({ title, intro = '', label, required, placeholder = '', confirmLabel, tone = 'primary', onConfirm }) {
  openModal(title, `
    <form id="decision-form">
      ${intro ? `<p>${intro}</p>` : ''}
      <div class="field"><span>${esc(label)}${required ? '' : ' <span class="muted">(optional)</span>'}</span>
        <textarea name="text" rows="4" ${required ? 'required' : ''} placeholder="${esc(placeholder)}"></textarea></div>
      <div class="modal-actions">
        <button class="btn" type="button" id="decision-cancel">Cancel</button>
        <button class="btn ${tone}" type="submit">${esc(confirmLabel)}</button>
      </div>
    </form>`);
  const form = el('decision-form');
  form.text.focus();
  el('decision-cancel').addEventListener('click', closeModal);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = form.text.value.trim();
    if (required && !text) { form.text.focus(); return; }
    const submit = form.querySelector('[type=submit]');
    submit.classList.add('busy');
    try {
      await onConfirm(text);
      closeModal();
    } catch (error) {
      showError(error);
    } finally {
      submit.classList.remove('busy');
    }
  });
}

/**
 * Wires the decision buttons (panel and mobile bar alike). After a decision
 * the reviewer goes back to their Inbox, where the next item is waiting.
 */
function wireDecision({ subject, stageLabel, decide, requestEdits, correct }) {
  const after = async (message) => {
    toast(message, 'good');
    refreshInboxCount();
    go('#inbox');
  };
  const actions = {
    approve: () => decisionDialog({
      title: `Approve ${subject}?`,
      intro: `Your approval at the ${esc(stageLabel)} stage is recorded with your name.`,
      label: 'Comment', required: false, confirmLabel: 'Approve', tone: 'good',
      onConfirm: async (text) => { await decide('approved', text); await after(`${subject} approved.`); },
    }),
    hold: () => decisionDialog({
      title: `Put ${subject} on hold?`,
      intro: 'The note stops here until it is put back into the flow.',
      label: 'Why is it on hold?', required: true, placeholder: 'For example: waiting for the revised delivery schedule.',
      confirmLabel: 'Put on hold',
      onConfirm: async (text) => { await decide('on_hold', text); await after(`${subject} is on hold.`); },
    }),
    reject: () => decisionDialog({
      title: `Reject ${subject}?`,
      intro: 'Rejecting ends the approval. The preparer can revise it and send it again.',
      label: 'Why is it rejected?', required: true, confirmLabel: 'Reject', tone: 'danger',
      onConfirm: async (text) => { await decide('rejected', text); await after(`${subject} rejected.`); },
    }),
    edits: () => decisionDialog({
      title: 'Request edits from the preparer',
      intro: 'The note goes back to its preparer. When they resubmit, every stage reviews it again.',
      label: 'What needs to change?', required: true, placeholder: 'For example: correct the GST rate and update the payment schedule.',
      confirmLabel: 'Return to preparer', tone: 'danger',
      onConfirm: async (text) => { await requestEdits(text); await after('Returned to the preparer for edits.'); },
    }),
    correct: () => correct?.(),
    details: () => el('decision-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
  };
  view().querySelectorAll('[data-act]').forEach((button) => {
    button.addEventListener('click', () => actions[button.dataset.act]?.());
  });
}

/**
 * A compact stepper: done, current, to come. items: { label, who, state,
 * when, note } where state is done, current, todo, hold, rejected or edits.
 */
const STEP_WORD = { done: 'Approved', current: 'Waiting', todo: 'To come', hold: 'On hold', rejected: 'Rejected', edits: 'Awaiting edits', paid: 'Paid' };
function stepper(items) {
  const mark = {
    done: '<path d="m4.5 8.2 2.3 2.3 4.7-4.9"/>',
    paid: '<path d="m4.5 8.2 2.3 2.3 4.7-4.9"/>',
    rejected: '<path d="m5 5 6 6M11 5l-6 6"/>',
    hold: '<path d="M6.5 5v6M9.5 5v6"/>',
  };
  return `<ol class="stepper">${items.map((item) => `
    <li class="step ${item.state}">
      <span class="step-dot" aria-hidden="true">${mark[item.state] ? `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${mark[item.state]}</svg>` : ''}</span>
      <div class="step-body">
        <div class="step-head"><b>${esc(item.label)}</b><span class="step-state">${esc(item.word || STEP_WORD[item.state] || '')}</span></div>
        ${item.who ? `<div class="step-who">${item.who}</div>` : ''}
        ${item.when ? `<div class="step-when">${esc(item.when)}</div>` : ''}
        ${item.note ? `<p class="step-note">${esc(item.note)}</p>` : ''}
      </div>
    </li>`).join('')}</ol>`;
}

/** A step's state from its decision, and whether it is the one open now. */
const stepState = (decision, current, editsPending = false) => (decision === 'approved' ? 'done'
  : decision === 'rejected' ? 'rejected'
    : decision === 'on_hold' ? 'hold'
      : editsPending ? 'edits'
        : current ? 'current' : 'todo');

// --- Details ---------------------------------------------------------------

const LD_BASIS_LABEL = { per_week: 'Per week (or part week) of delay', per_day: 'Per day of delay', flat: 'Once, if late at all' };

/** The terms as they read on the note, for the read-only view. */
function detailsRead(note) {
  const ld = note.ld_applicable
    ? `<dl class="read-grid">
        ${readField('Days after activation', note.ld_days_after_activation ?? '—')}
        ${readField('LD percentage', note.ld_percentage != null ? `${note.ld_percentage}%` : '—')}
        ${readField('Charged', LD_BASIS_LABEL[note.ld_basis || 'per_week'])}
        ${readField('Maximum LD', note.ld_max_percentage != null ? `${note.ld_max_percentage}%` : 'No cap')}
      </dl>`
    : '<p class="muted m-0">Liquidated damages do not apply to this note.</p>';
  return `
    <section class="form-section">
      <dl class="read-grid">
        ${readField('Approval note number', note.note_no)}
        ${readField('Note date', note.note_date ? fmtDate(note.note_date) : '—')}
        ${readField('Project', note.project_name)}
        ${readField('Status label', note.status_label)}
      </dl>
      <dl class="m-0">
        ${readField('Subject', note.subject)}
        ${readField('Item description', note.item_description)}
      </dl>
    </section>
    <section class="form-section">
      <h3>Terms printed on the front page</h3>
      <dl class="read-grid">
        ${readField('Mode of payment', note.mode_of_payment || 'NEFT/RTGS')}
        ${readField('Transport charges', note.transport_charges)}
      </dl>
      <dl class="m-0">
        ${readField('Payment terms', note.payment_terms)}
        ${readField('Delivery / dispatch', note.delivery_terms)}
      </dl>
    </section>
    <section class="form-section">
      <h3>Liquidated damages (LD)</h3>
      ${ld}
    </section>`;
}

function detailsForm(note) {
  return `
    <form id="details-form">
      <section class="form-section">
        <div class="field-row">
          <div class="field"><label for="note-number">Approval note number ${info('Use the number approved for this note. It can be changed while the note is editable.', { side: 'start' })}</label>
            <input id="note-number" name="note_no" value="${esc(note.note_no || '')}" required maxlength="160" autocomplete="off"></div>
          <div class="field"><span>Note date</span>
            <input type="date" name="note_date" value="${esc((note.note_date || '').slice(0, 10))}"></div>
        </div>
        <div class="field-row">
          <div class="field"><span>Project</span>
            ${note.requisition_source === 'reqflow'
              ? `<input value="${esc(note.project_name || 'Project from Reqflow')}" disabled title="Comes from the Reqflow requisition">`
              : `<select name="project_id">${state.projects.map((p) => `<option value="${p.id}" ${p.id === note.project_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`}</div>
          <div class="field"><span>Status label</span>
            <select name="status_label">
              ${['Live', 'Active', 'Closed'].map((s) => `<option ${note.status_label === s ? 'selected' : ''}>${s}</option>`).join('')}
            </select></div>
        </div>
        <div class="field"><span>Subject</span>
          <textarea name="subject" rows="2">${esc(note.subject)}</textarea></div>
        <div class="field"><span>Item description</span>
          <textarea name="item_description" rows="3">${esc(note.item_description || '')}</textarea></div>
      </section>
      <section class="form-section">
        <h3>Terms printed on the front page</h3>
        <div class="field-row">
          <div class="field"><span>Mode of payment</span>
            <input name="mode_of_payment" value="${esc(note.mode_of_payment || 'NEFT/RTGS')}"></div>
          <div class="field"><span>Transport charges</span>
            <input name="transport_charges" value="${esc(note.transport_charges || '')}" placeholder="Extra (at actuals)"></div>
        </div>
        <div class="field"><span>Payment terms</span>
          <input name="payment_terms" value="${esc(note.payment_terms || '')}" placeholder="50% advance along with PO and balance 50% against proforma invoice"></div>
        <div class="field"><span>Delivery / dispatch</span>
          <input name="delivery_terms" value="${esc(note.delivery_terms || '')}" placeholder="Within 10 days from receipt of payment"></div>
      </section>
      <section class="form-section">
        <h3>Liquidated damages (LD)</h3>
        <div class="field-row">
          <div class="field"><label for="ld-applicable">Does LD apply?</label>
            <select id="ld-applicable" name="ld_applicable">
              <option value="false" ${!note.ld_applicable ? 'selected' : ''}>No</option>
              <option value="true" ${note.ld_applicable ? 'selected' : ''}>Yes</option>
            </select></div>
          <div class="field"><label for="ld-days">Days after activation</label>
            <input id="ld-days" name="ld_days_after_activation" type="number" min="0" step="1" value="${esc(note.ld_days_after_activation ?? '')}" placeholder="If applicable"></div>
          <div class="field"><label for="ld-percentage">LD percentage (%)</label>
            <input id="ld-percentage" name="ld_percentage" type="number" min="0" step="0.01" value="${esc(note.ld_percentage ?? '')}" placeholder="If applicable"></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="ld-basis">LD % is charged</label>
            <select id="ld-basis" name="ld_basis">
              ${Object.entries(LD_BASIS_LABEL).map(([value, label]) => `<option value="${value}" ${(note.ld_basis || 'per_week') === value ? 'selected' : ''}>${label}</option>`).join('')}
            </select></div>
          <div class="field"><label for="ld-max">Maximum LD (%)</label>
            <input id="ld-max" name="ld_max_percentage" type="number" min="0" step="0.01" value="${esc(note.ld_max_percentage ?? '')}" placeholder="No cap"></div>
        </div>
      </section>
    </form>`;
}

function detailsTab(note) {
  const locked = !editing(note);
  const t = note.totals;
  const hasRequisition = note.requisition_id || (note.requisition_source === 'reqflow' && note.requisition_source_id);

  return `
  <div class="grid-side">
    <div>
      <div class="card">
        <header><h2>Note details</h2>${locked && editable(note) ? '<span class="spacer"></span><span class="muted text-sm">Choose Edit to change these</span>' : ''}</header>
        <div class="card-body">${locked ? detailsRead(note) : detailsForm(note)}</div>
      </div>

      <div class="card">
        <header><h3>Requisition</h3><span class="badge draft">Annexure A</span></header>
        <div class="card-body">
          ${hasRequisition ? `
            ${note.requisition_source_unavailable ? '<div class="notice warn">Reqflow is unavailable. Requisition details could not be loaded.</div>' : ''}
            <dl class="read-grid">
              ${readField(note.requisition_source === 'reqflow' ? 'Reqflow number' : 'Number', note.requisition_no)}
              ${readField('Raised on', note.requisition_raised_on ? fmtDate(note.requisition_raised_on) : '—')}
              ${readField('Raised by', note.requisition_raised_by)}
              ${readField('Vessel', note.requisition_vessel)}
            </dl>
            ${note.requisition_purpose ? `<dl class="m-0">${readField('Purpose', note.requisition_purpose)}</dl>` : ''}
            ${note.requisition_items.length ? `<table class="data mt-2"><thead><tr>
              <th class="shrink">#</th><th>Description</th><th>Specification</th><th class="right">Qty</th><th>Unit</th>
            </tr></thead><tbody>${note.requisition_items.map((item) => `<tr>
              <td>${item.line_no}</td><td>${esc(item.description)}</td>
              <td class="muted">${esc(item.specification || item.part_no || '—')}</td>
              <td class="num">${qty(item.quantity)}</td><td>${esc(item.unit || '')}</td>
            </tr>`).join('')}</tbody></table>` : '<p class="muted m-0">No lines on the requisition.</p>'}
          ` : '<div class="notice warn m-0">No requisition is linked. A requisition is required and becomes Annexure A.</div>'}
        </div>
      </div>
    </div>

    <div>
      <div class="card">
        <header><h3>Figures</h3></header>
        <div class="figures">
          <div class="figure"><div class="label">Basic</div><div class="value small">${money(t.basic)}</div></div>
          <div class="figure"><div class="label">GST</div><div class="value small">${money(t.gstTotal)}</div></div>
          <div class="figure accent"><div class="label">Grand total</div><div class="value">${money(t.grandTotal, 0)}</div></div>
          ${note.deductions.tds.applicable || note.deductions.tcs.applicable ? `
            <div class="figure good"><div class="label">Net payable</div><div class="value">${money(note.deductions.netPayable, 0)}</div></div>` : ''}
        </div>
      </div>

      <div class="card">
        <header><h3>Selected vendor</h3></header>
        <div class="card-body">
          ${note.selected_quotation ? `
            <b>${esc(note.selected_quotation.vendor_name)}</b><br>
            <span class="mono muted">${esc(note.selected_quotation.vendor_gstin || 'No GSTIN on record')}</span>
            ${note.selection_reason ? `<p class="mt-2">${esc(note.selection_reason)}</p>` : ''}
            ${note.comparison_summary?.selectedPriceComparable
              ? (note.comparison_summary.selectedIsLowest
                ? '<span class="badge good">Lowest offer</span>'
                : `<div class="m-0 notice amber">Not the lowest offer — ₹${money(note.comparison_summary.premium)} above ${esc(note.comparison_summary.lowestName)}.</div>`)
              : '<div class="m-0 notice amber">Price comparison is incomplete; the selected offer has no comparable quoted total.</div>'}
          ` : `<p class="muted m-0">No vendor selected yet. <a class="link-btn" href="#notes/${note.id}/compare">Choose one on the Comparison tab →</a></p>`}
        </div>
      </div>

      ${annexureCard(note)}
    </div>
  </div>
  ${locked ? '' : editBar('<button class="btn primary" type="submit" form="details-form">Save details</button>')}`;
}

function annexureCard(note) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const plan = ['Requisition', 'Comparative statement'];
  if (note.milestones.length) plan.push('Payment schedule');
  const sorted = [...note.quotations].sort((a, b) => {
    if (a.id === note.selected_quotation_id) return -1;
    if (b.id === note.selected_quotation_id) return 1;
    return a.position - b.position;
  });
  for (const q of sorted) plan.push(`Quotation — ${q.vendor_name}`);

  return `<div class="card">
    <header><h3>Annexures</h3><span class="spacer"></span>${info('The approval note is downloaded as a PDF. Original quotations and other attachments are included in the ZIP package.')}</header>
    <div class="card-body">
      <ol class="plain-list">
        ${plan.map((title, index) => `<li class="py-1">
          <b>${letters[index]}</b> &nbsp;${esc(title)}</li>`).join('')}
      </ol>
    </div>
  </div>`;
}

WIRE.details = (note) => {
  el('details-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.target));
    try {
      await api.patch(`/notes/${note.id}`, form);
      toast('Saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Quotations: upload and the review screen ------------------------------

function quotationsTab(note) {
  const locked = !editing(note);
  const reviewing = state.reviewQuotationId
    ? note.quotations.find((q) => q.id === state.reviewQuotationId)
    : null;

  if (reviewing) return reviewScreen(note, reviewing);

  return `
  ${locked ? '' : `
  <div class="card">
    <header><h2>Add a quotation</h2></header>
    <div class="card-body">
      <div class="dropzone" id="dropzone" role="button" tabindex="0">
        <span class="dropzone-icon">${icon('upload')}</span>
        <b>Drop the quotation here, or click to choose files</b>
        <span>PDF, photograph or scan. Several pages of the same quotation can go together.</span>
        <input type="file" id="file-input" multiple hidden
               accept=".pdf,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.doc,.docx,.xls,.xlsx">
      </div>
      <div id="pending-files"></div>
      <div class="mt-3 field-row">
        <div class="field"><span>Vendor name <span class="muted">(optional)</span> ${info('Choose a SiteERP suggestion or type any vendor name. Leave blank to use the name read from the quotation. SiteERP is only updated if you later select this vendor and the quotation includes a GSTIN or PAN.', { side: 'start' })}</span>
          <input id="up-vendor" list="vendor-list" placeholder="M/s …">
          <datalist id="vendor-list">
            ${state.vendors.map((v) => `<option value="${esc(v.name)}">`).join('')}
          </datalist></div>
        <div class="field"><span>GSTIN <span class="muted">(optional)</span></span><input id="up-gstin" placeholder="27ABCDE1234F1Z5"></div>
      </div>
      <button class="btn primary" id="upload-btn">Upload and read</button>
      <span class="ml-2 muted" id="upload-status"></span>
    </div>
  </div>`}

  <div class="card">
    <header><h2>Quotations on this note</h2>
      <span class="spacer"></span>
      <span class="muted text-sm">Each one becomes an annexure</span>
    </header>
    ${note.quotations.length ? `<div class="quote-list">${note.quotations.map((q) => quoteCard(note, q, locked)).join('')}</div>`
      : `<div class="card-body">${emptyState('No quotations yet', locked ? 'None has been added to this note.' : 'Add the first one above.', '', 'doc')}</div>`}
  </div>
  ${editing(note) ? editBar() : ''}`;
}

/** One vendor's offer: who, the figures that matter, how it was captured. */
function quoteCard(note, q, locked) {
  const row = note.comparison.rows.find((r) => r.quotation_id === q.id);
  const confirmed = q.extraction_status === 'reviewed' || q.source === 'manual';
  const basic = row ? row.cost.basic : q.quoted_basic;
  const landed = row?.cost.hasComparableValue ? row.cost.landed : null;
  const selected = q.id === note.selected_quotation_id;
  return `<article class="quote ${selected ? 'selected' : ''} ${confirmed ? '' : 'unconfirmed'}">
    <div class="quote-head">
      <div class="quote-who">
        <h3>${esc(q.vendor_name)}</h3>
        <div class="quote-tags">
          ${selected ? '<span class="badge good">Selected</span>' : ''}
          ${row?.price_rank ? `<span class="badge ${row.price_rank === 1 ? 'l1' : 'draft'}" title="Price position">L${row.price_rank}</span>` : ''}
          ${(q.version_count || 1) > 1 ? `<span class="badge hold" title="Revised ${q.version_count - 1} time(s)">v${q.version_no}</span>` : ''}
          ${q.vendor_source_active === false ? '<span class="badge hold">SiteERP vendor inactive</span>' : ''}
          ${q.is_excluded ? '<span class="badge bad">Excluded</span>' : ''}
          <span class="mono muted text-xs">${esc(q.vendor_gstin || 'No GSTIN')}</span>
        </div>
      </div>
      <div class="quote-actions">
        <button class="btn small ${confirmed ? '' : 'primary'}" data-review="${q.id}">${confirmed ? (locked ? 'View' : 'Edit') : 'Review'}</button>
        ${locked ? '' : `<button class="btn small" data-revise="${q.id}" title="The vendor has sent a revised offer">Revise</button>
          <button class="btn small ghost icon-btn" data-delete-quote="${q.id}" aria-label="Remove this quotation" title="Remove">${icon('close')}</button>`}
      </div>
    </div>
    <dl class="quote-facts">
      ${readField('Landed cost', landed !== null ? `<b>₹${money(landed)}</b>${row?.negotiated > 0 ? ` <span class="badge good" title="Reduced from the first offer">−${money(row.negotiated, 0)}</span>` : ''}` : '—', { html: true })}
      ${readField('Basic', basic !== null && basic !== undefined ? `₹${money(basic)}` : '—')}
      ${readField('Delivery', q.delivery_days !== null ? `${q.delivery_days} days` : truncate(q.delivery_text, 60) || '—')}
      ${readField('Payment', truncate(q.payment_terms_text, 60) || '—')}
      ${readField('Reference', [q.quotation_ref, q.quotation_date ? fmtDate(q.quotation_date) : ''].filter(Boolean).join(' · ') || '—')}
    </dl>
    <div class="quote-foot">
      <span class="muted">${esc(SOURCE_LABEL[q.source] || q.source)}</span>
      ${q.extraction_confidence !== null ? confidenceBar(q.extraction_confidence) : ''}
      <span class="spacer"></span>
      ${(q.history || []).length ? `<button class="link-btn" data-history="${q.id}">${q.history.length} earlier version${q.history.length === 1 ? '' : 's'}</button>` : ''}
      ${confirmed ? `<span class="quote-check good">${icon('check')}Checked by a person</span>`
        : '<span class="quote-check bad">Figures not confirmed yet</span>'}
    </div>
  </article>`;
}

/** How sure the reading was, as a labelled meter. */
function confidenceBar(confidence) {
  const level = confidence >= 75 ? 'high' : confidence >= 50 ? 'mid' : 'low';
  const word = { high: 'High', mid: 'Medium', low: 'Low' }[level];
  return `<span class="meter" title="How sure the automatic reading was">
    <span class="meter-label">Reading confidence</span>
    <span class="confidence-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${confidence}" aria-label="Reading confidence">
      <i class="${level}" style="width:${Math.max(4, confidence)}%"></i></span>
    <span class="meter-value ${level}">${word} · ${confidence}%</span></span>`;
}

/**
 * The review screen. Attached copy on the left, every read field on the right,
 * all of it editable. This is the manual intervention the business asked for:
 * extraction proposes, a person disposes.
 */
function reviewScreen(note, q) {
  const locked = !editing(note);
  const warnings = (q.extraction_notes || '').split('\n').filter(Boolean);
  const file = (q.files || [])[0];

  return `
  <div class="toolbar">
    <button class="btn ghost small" id="back-to-quotes">← Back to the list</button>
    <h2 class="m-0">${esc(q.vendor_name)}</h2>
    ${q.vendor_source_active === false ? '<span class="badge hold">SiteERP vendor inactive</span>'
      : q.vendor_source_id ? '<span class="badge approved">SiteERP linked</span>' : '<span class="badge hold">Not in SiteERP yet</span>'}
    ${q.extraction_status === 'reviewed'
      ? '<span class="badge approved">Confirmed</span>'
      : '<span class="badge bad">Not yet confirmed</span>'}
    <div class="spacer"></div>
    ${locked ? '' : `<button class="btn" id="reextract">Read it again</button>
      <button class="btn" id="read-deeper">Read deeper with AI</button>`}
  </div>
  ${locked ? '' : `<div class="justify-end pull-up toolbar">
    <span class="muted">Compare readings:</span>
    <button class="btn ghost small" data-extraction-source="pdf_text">PDF text</button>
    <button class="btn ghost small" data-extraction-source="ocr">OCR</button>
    <button class="btn ghost small" data-extraction-source="ai">AI</button>
  </div>`}

  ${!q.vendor_source_id ? '<div class="notice">SiteERP is optional. Keep the vendor name from the quotation or type it here; this will not block confirmation.</div>' : ''}

  ${q.extraction_status === 'extracted' ? `<div class="notice amber">
    <strong>Check these figures against the copy before you confirm</strong>
    They were ${esc((SOURCE_LABEL[q.source] || q.source).toLowerCase())}${q.extraction_confidence !== null ? ` with ${q.extraction_confidence}% confidence` : ''}.
    Nothing here is trusted until you confirm it, and the note cannot be submitted while any quotation is unconfirmed.
  </div>` : ''}

  ${warnings.length ? `<div class="notice warn">
    <strong>What the reader could not settle</strong>
    <ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}

  <div class="review-split">
    <div class="doc-preview">
      <header>
        <span>${esc(file ? file.original_name : 'No copy attached')}</span>
        <span class="spacer"></span>
        ${file ? `<a class="on-dark btn ghost small" href="/api/files/${file.id}?download=1" download>Download</a>` : ''}
      </header>
      ${filePreview(file)}
      ${(q.files || []).length > 1 ? `<div class="bar-dark">
        ${q.files.map((f, i) => `<a class="on-dark btn ghost small" href="/api/files/${f.id}" target="_blank">Page ${i + 1}</a>`).join(' ')}
      </div>` : ''}
    </div>

    <div>
      <div class="card">
        <header><h3>Header read from the quotation</h3></header>
        <div class="card-body">
          <form id="quote-form" ${locked ? 'inert' : ''}>
            <div class="field-row">
              <div class="field"><span>Vendor from quotation / SiteERP</span>
                <input id="review-vendor" name="vendor_name" list="review-vendor-list" value="${esc(q.vendor_name)}">
                <datalist id="review-vendor-list">${state.vendors.map((v) => `<option value="${esc(v.name)}">`).join('')}</datalist>
                <small class="muted">Choose a SiteERP suggestion or keep/type the vendor name from the quotation. An ERP match is optional.</small>
              </div>
              <div class="field"><span>City</span><input name="vendor_city" value="${esc(q.vendor_city || '')}"></div>
            </div>
            <div class="field-row">
              <div class="field"><span>GSTIN</span><input name="vendor_gstin" value="${esc(q.vendor_gstin || '')}" class="mono"></div>
              <div class="field"><span>PAN</span><input name="vendor_pan" value="${esc(q.vendor_pan || '')}" class="mono"></div>
            </div>
            <div class="field-row">
              <div class="field"><span>Quotation ref.</span><input name="quotation_ref" value="${esc(q.quotation_ref || '')}"></div>
              <div class="field"><span>Dated</span><input type="date" name="quotation_date" value="${esc((q.quotation_date || '').slice(0, 10))}"></div>
              <div class="field"><span>Validity (days)</span><input type="number" name="validity_days" value="${q.validity_days ?? ''}"></div>
            </div>

            <h4 class="mt-4">Delivery</h4>
            <div class="field-row">
              <div class="field"><span>Delivery (days)</span><input type="number" name="delivery_days" value="${q.delivery_days ?? ''}"></div>
              <div class="field"><span>Basis</span><input name="delivery_basis" value="${esc(q.delivery_basis || '')}" placeholder="FOR site / ex-works"></div>
            </div>
            <div class="field"><span>Delivery as written on the quotation</span>
              <input name="delivery_text" value="${esc(q.delivery_text || '')}"></div>

            <h4 class="mt-4">Payment terms</h4>
            <div class="field-row">
              <div class="field"><span>Advance %</span><input type="number" step="0.01" name="advance_percent" value="${q.advance_percent ?? ''}"></div>
              <div class="field"><span>Credit days</span><input type="number" name="credit_days" value="${q.credit_days ?? ''}"></div>
              <div class="field"><span>Retention %</span><input type="number" step="0.01" name="retention_percent" value="${q.retention_percent ?? ''}"></div>
              <div class="field"><span>Retention release (days after delivery)</span><input type="number" min="0" name="retention_release_days" value="${q.retention_release_days ?? ''}"></div>
            </div>
            <div class="field"><span>Terms as written</span>
              <input name="payment_terms_text" value="${esc(q.payment_terms_text || '')}"></div>

            <h4 class="mt-4">Commercials</h4>
            <div class="field-row">
              <div class="field"><span>Discount ₹</span><input type="number" step="0.01" name="discount_amount" value="${q.discount_amount ?? 0}"></div>
              <div class="field"><span>Freight ₹</span><input type="number" step="0.01" name="freight_amount" value="${q.freight_amount ?? 0}"></div>
              <div class="field"><span>Other ₹</span><input type="number" step="0.01" name="other_charges" value="${q.other_charges ?? 0}"></div>
              <div class="field"><span>GST %</span><input type="number" step="0.01" name="gst_rate" value="${q.gst_rate ?? ''}"></div>
            </div>
            <div class="field-row">
              <div class="field"><span>Basic as printed ₹</span><input type="number" step="0.01" name="quoted_basic" value="${q.quoted_basic ?? ''}"></div>
              <div class="field"><span>Total as printed ₹</span><input type="number" step="0.01" name="quoted_total" value="${q.quoted_total ?? ''}"></div>
            </div>
            <div class="field"><span>GST treatment of printed total</span>
              <select name="gst_treatment">
                <option value="unknown" ${(q.gst_treatment || 'unknown') === 'unknown' ? 'selected' : ''}>Unclear — treat printed total as GST included</option>
                <option value="included" ${q.gst_treatment === 'included' ? 'selected' : ''}>GST included — do not add GST again</option>
                <option value="exclusive" ${q.gst_treatment === 'exclusive' ? 'selected' : ''}>GST exclusive — add GST once</option>
              </select>
            </div>
            <div class="field"><span>Warranty</span><input name="warranty_text" value="${esc(q.warranty_text || '')}"></div>
            <div class="field"><span>Remarks</span><input name="remarks" value="${esc(q.remarks || '')}"></div>
            ${locked ? '' : '<button class="btn" type="submit">Save header</button>'}
          </form>
        </div>
      </div>
    </div>
  </div>

  <div class="card">
    <header><h3>Lines read from the quotation</h3>
      <span class="spacer"></span>
      ${locked ? '' : '<button class="btn small" id="add-line">Add a line</button>'}
    </header>
    <div class="card-body tight">
      <table class="data" id="lines-table">
        <thead><tr>
          <th class="shrink">#</th><th>Description</th><th class="shrink">Qty</th>
          <th class="shrink">Unit</th><th class="shrink">HSN/SAC</th><th class="shrink">Rate</th><th class="shrink">Amount</th>
          <th class="shrink">Not quoted</th><th class="shrink">Optional</th><th class="shrink"></th>
        </tr></thead>
        <tbody id="lines-body">
          ${(q.items || []).map((item, index) => lineRow(item, index, locked)).join('')}
        </tbody>
        <tfoot><tr>
          <td colspan="6" class="right">Total as quoted</td>
          <td class="num" id="lines-total">0.00</td>
          <td colspan="3"></td>
        </tr></tfoot>
      </table>
    </div>
    ${locked ? '' : `<div class="border-top hstack card-body">
      <button class="btn" id="save-lines">Save lines</button>
      <button class="btn good" id="confirm-quote">
        ${q.extraction_status === 'reviewed' ? 'Re-confirm' : 'I have checked this against the copy — confirm'}
      </button>
      <span class="muted">Confirming unlocks submission of the note.</span>
    </div>`}
  </div>`;
}

function filePreview(file) {
  if (!file) return '<div class="no-file">No copy was attached to this quotation.</div>';
  const name = (file.original_name || '').toLowerCase();
  if (name.endsWith('.pdf')) return `<iframe src="/api/files/${file.id}#view=FitH" title="Quotation"></iframe>`;
  if (/\.(png|jpe?g|webp|bmp|gif|tiff?)$/.test(name)) return `<img src="/api/files/${file.id}" alt="Quotation">`;
  return `<div class="no-file">${esc(file.original_name)} cannot be shown here.<br>
    <a href="/api/files/${file.id}?download=1" class="on-dark-2">Download it</a> to check the figures.</div>`;
}

function lineRow(item, index, locked) {
  const attrs = locked ? 'disabled' : '';
  return `<tr data-line class="${item.needs_review ? 'needs-review' : ''} ${item.not_quoted ? 'not-quoted' : ''}">
    <td class="shrink">${index + 1}</td>
    <td><input name="description" value="${esc(item.description || '')}" ${attrs}>
      ${item.needs_review ? '<div class="flag">This line did not multiply out — check it.</div>' : ''}</td>
    <td class="shrink"><input name="quantity" type="number" step="0.001" class="w-72" value="${item.quantity ?? 1}" ${attrs}></td>
    <td class="shrink"><input name="unit" class="w-60" value="${esc(item.unit || 'Nos')}" ${attrs}></td>
    <td class="shrink"><input name="hsn_sac" class="w-88" value="${esc(item.hsn_sac || '')}" placeholder="if shown" ${attrs}></td>
    <td class="shrink"><input name="rate" type="number" step="0.0001" class="w-104" value="${item.rate ?? 0}" ${attrs}></td>
    <td class="shrink"><input name="amount" type="number" step="0.01" class="w-104" value="${item.amount ?? ''}" ${attrs}></td>
    <td class="shrink center"><input name="not_quoted" type="checkbox" ${item.not_quoted ? 'checked' : ''} ${attrs}></td>
    <td class="shrink center"><input name="is_optional" type="checkbox" ${item.is_optional ? 'checked' : ''} ${attrs}></td>
    <td class="shrink">${locked ? '' : '<button class="btn small ghost" data-remove-line aria-label="Remove this line" title="Remove">✕</button>'}</td>
  </tr>`;
}

WIRE.quotations = (note) => {
  // --- Upload ---
  const dropzone = el('dropzone');
  const input = el('file-input');
  let pending = [];

  const vendorInputs = [el('up-vendor'), el('review-vendor')].filter(Boolean);
  for (const vendorInput of vendorInputs) {
    let vendorLookupSequence = 0;
    const vendorList = el(vendorInput.id === 'up-vendor' ? 'vendor-list' : 'review-vendor-list');
    const lookupVendors = async (q = '') => {
      const sequence = ++vendorLookupSequence;
      try {
        const params = new URLSearchParams({ q });
        const result = await api.get(`/integrations/siteerp/vendors?${params}`);
        if (sequence !== vendorLookupSequence) return;
        state.vendors = result.vendors;
        vendorList.innerHTML = result.vendors.map((v) => `<option value="${esc(v.name)}">`).join('');
      } catch (error) { showError(error); }
    };
    vendorInput.addEventListener('focus', () => lookupVendors(''));
    vendorInput.addEventListener('input', debounce(() => lookupVendors(vendorInput.value.trim()), 250));
  }

  if (dropzone) {
    dropzone.addEventListener('click', () => input.click());
    dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('over'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('over');
      pending = [...e.dataTransfer.files];
      showPending();
    });
    input.addEventListener('change', () => { pending = [...input.files]; showPending(); });
  }

  function showPending() {
    el('pending-files').innerHTML = pending.length
      ? `<ul class="filelist">${pending.map((f) => `<li>📄 ${esc(f.name)}<span class="spacer"></span><span class="size">${bytes(f.size)}</span></li>`).join('')}</ul>`
      : '';
  }

  el('upload-btn')?.addEventListener('click', async () => {
    if (!pending.length) { toast('Choose a file first.', 'bad'); return; }

    const form = new FormData();
    for (const file of pending) form.append('files', file);
    const vendor = el('up-vendor').value.trim();
    const gstin = el('up-gstin').value.trim();
    if (vendor) form.append('vendor_name', vendor);
    if (gstin) form.append('vendor_gstin', gstin);

    const button = el('upload-btn');
    button.disabled = true;
    el('upload-status').innerHTML = '<span class="spinner"></span> Reading the quotation…';

    try {
      const result = await api.upload(`/notes/${note.id}/quotations`, form);
      const extraction = result.extraction;
      toast(extraction
        ? `Read ${extraction.itemCount} line(s) at ${extraction.confidence}% confidence. Check them before confirming.`
        : 'Quotation added.', 'good');
      state.reviewQuotationId = result.quotation_id;
      await reload();
    } catch (error) {
      showError(error);
      button.disabled = false;
      el('upload-status').textContent = '';
    }
  });

  // --- Open the review screen ---
  view().querySelectorAll('[data-review]').forEach((button) => {
    button.addEventListener('click', async () => {
      state.reviewQuotationId = Number(button.dataset.review);
      renderTab();
    });
  });

  // --- A revised offer from the same vendor ---
  view().querySelectorAll('[data-revise]').forEach((button) => {
    button.addEventListener('click', () => {
      const quotation = note.quotations.find((q) => q.id === Number(button.dataset.revise));
      const row = note.comparison.rows.find((r) => r.quotation_id === quotation.id);

      openModal(`Revised offer from ${quotation.vendor_name}`, `
        <p class="muted">The current offer stays on file as version ${quotation.version_no} and is
        kept out of the comparison. Only this new version is compared, and the
        revision history is printed in the annexure.</p>
        <form id="revise-form">
          <div class="field"><span>The revised quotation (optional — leave empty if the new price came by phone or email)</span>
            <input type="file" name="files" multiple
                   accept=".pdf,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.doc,.docx,.xls,.xlsx"></div>
          <div class="field"><span>Why it was revised</span>
            <input name="revision_note" placeholder="After negotiation on 2 August" required></div>
          <div class="field-row">
            <div class="field"><span>New reference</span>
              <input name="quotation_ref" value="${esc(quotation.quotation_ref || '')}"></div>
            <div class="field"><span>Dated</span><input type="date" name="quotation_date"></div>
            <div class="field"><span>Received on</span><input type="date" name="received_on"></div>
          </div>
          <p class="muted">Current landed value <b>₹${money(row ? row.cost.landed : 0)}</b>.
          Anything you leave blank carries over from version ${quotation.version_no}, and the
          quoted lines are copied across for you to edit.</p>
          <button class="btn primary wide" type="submit">Create the revision</button>
        </form>`);

      el('revise-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = new FormData(event.target);
        // An empty file input still posts one empty part, which the server
        // would reject as a zero-byte upload.
        const files = [...form.getAll('files')].filter((f) => f && f.size > 0);
        form.delete('files');
        for (const file of files) form.append('files', file);
        if (!files.length) form.append('extract', 'false');

        const submit = event.target.querySelector('button[type=submit]');
        submit.disabled = true;
        submit.textContent = 'Working…';

        try {
          const result = await api.upload(`/quotations/${quotation.id}/revise`, form);
          closeModal();
          toast(result.items_carried_over
            ? `Version ${result.version_no} created. The lines were copied from the previous version — check the prices.`
            : `Version ${result.version_no} created.`, 'good');
          state.reviewQuotationId = result.quotation_id;
          await reload();
        } catch (error) {
          showError(error);
          submit.disabled = false;
          submit.textContent = 'Create the revision';
        }
      });
    });
  });

  // --- Earlier versions ---
  view().querySelectorAll('[data-history]').forEach((button) => {
    button.addEventListener('click', () => {
      const quotation = note.quotations.find((q) => q.id === Number(button.dataset.history));
      const chain = [quotation, ...(quotation.history || [])];

      openModal(`${quotation.vendor_name} — revision history`, `
        <table class="data">
          <thead><tr><th>Version</th><th>Dated</th><th>Reference</th>
            <th class="right">Landed</th><th class="right">Change</th><th>Why</th><th></th></tr></thead>
          <tbody>${[...chain].reverse().map((version, index, ordered) => {
            const landed = version.cost?.landed ?? null;
            const earlier = index > 0 ? ordered[index - 1].cost?.landed ?? null : null;
            const movement = landed !== null && earlier !== null ? landed - earlier : null;
            const isCurrent = version.id === quotation.id;
            return `<tr>
              <td><b>v${version.version_no}</b>${isCurrent ? ' <span class="badge good">current</span>' : ''}</td>
              <td>${fmtDate(version.quotation_date)}</td>
              <td>${esc(version.quotation_ref || '—')}</td>
              <td class="num">${landed !== null ? money(landed) : '—'}</td>
              <td class="num" style="color:${movement === null ? 'inherit' : movement < 0 ? 'var(--good)' : 'var(--warn)'}">
                ${movement === null ? '—' : `${movement < 0 ? '−' : '+'}${money(Math.abs(movement))}`}</td>
              <td class="muted">${esc(version.revision_note || '—')}</td>
              <td>${(version.files || []).map((f) =>
                `<a class="btn small ghost" href="/api/files/${f.id}" target="_blank">copy</a>`).join('') || ''}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
        <p class="mt-2 muted">Earlier versions take no part in the comparison.
        Deleting the current version brings the one before it back.</p>`);
    });
  });

  view().querySelectorAll('[data-delete-quote]').forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (!await confirmDialog({ title: 'Remove this quotation?', body: 'The quotation and its attachment will be removed from the note.', confirmLabel: 'Remove', danger: true })) return;
      try {
        await api.del(`/quotations/${button.dataset.deleteQuote}`);
        toast('Quotation removed.');
        await reload();
      } catch (error) { showError(error); }
    });
  });

  // --- Review screen wiring ---
  el('back-to-quotes')?.addEventListener('click', () => {
    state.reviewQuotationId = null;
    renderTab();
  });

  const q = note.quotations.find((item) => item.id === state.reviewQuotationId);
  if (!q) return;

  const saveQuoteHeader = async () => {
    const formElement = el('quote-form');
    if (!formElement) return;
    const form = Object.fromEntries(new FormData(formElement));
    const result = await api.patch(`/quotations/${q.id}`, form);
    for (const warning of result.warnings || []) toast(warning, 'bad');
  };

  el('quote-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await saveQuoteHeader();
      toast('Header saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('reextract')?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Read the attachment again?', body: 'Any corrections you made to the lines will be replaced.', confirmLabel: 'Read again' })) return;
    try {
      const result = await api.post(`/quotations/${q.id}/reextract`, {});
      toast(`Read again at ${result.extraction.confidence}% confidence.`, 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('read-deeper')?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Read again with the AI reader?', body: 'Any corrections you made to the lines will be replaced.', confirmLabel: 'Read again' })) return;
    const button = el('read-deeper');
    button.disabled = true;
    button.textContent = 'Reading deeper…';
    try {
      const result = await api.post(`/quotations/${q.id}/reextract`, { mode: 'ai' });
      toast(`AI reread finished at ${result.extraction.confidence}% confidence. Check every field against the quotation.`, 'good');
      await reload();
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
      button.textContent = 'Read deeper with AI';
    }
  });

  const sourceNames = { pdf_text: 'PDF text', ocr: 'OCR', ai: 'AI' };
  const savedCandidates = () => {
    try {
      const raw = typeof q.extraction_raw === 'string' ? JSON.parse(q.extraction_raw) : q.extraction_raw;
      const expires = Date.parse(raw?.candidates_expires_at || '');
      return Number.isFinite(expires) && expires > Date.now() && Array.isArray(raw.candidates) ? raw.candidates : [];
    } catch { return []; }
  };
  const showCandidate = (candidate) => {
    const fields = candidate.fields || {};
    const fieldRows = [
      ['Vendor', fields.vendor_name], ['City', fields.vendor_city], ['GSTIN', fields.vendor_gstin],
      ['Quotation ref.', fields.quotation_ref], ['Date', fields.quotation_date],
      ['Basic as printed', fields.quoted_basic], ['Total as printed', fields.quoted_total],
      ['GST %', fields.gst_rate],
    ].filter(([, value]) => value !== null && value !== undefined && value !== '');
    const itemRows = (candidate.items || []).map((item) => `<tr><td>${esc(item.description)}</td><td>${esc(item.hsn_sac || '—')}</td><td>${esc(item.quantity ?? '—')}</td><td>${esc(item.unit || '—')}</td><td>${esc(item.rate ?? '—')}</td><td>${esc(item.amount ?? '—')}</td></tr>`).join('');
    const warnings = (candidate.warnings || []).map((warning) => `<li>${esc(warning)}</li>`).join('');
    openModal(`${esc(sourceNames[candidate.source] || candidate.source)} reading`, `
      <p>${esc(candidate.method || '')} · ${Math.round(Number(candidate.confidence) || 0)}% confidence</p>
      ${fieldRows.length ? `<dl class="candidate-fields">${fieldRows.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>` : '<p class="muted">No header values were extracted.</p>'}
      <h3>Lines (${(candidate.items || []).length})</h3>
      <div class="table-scroll"><table><thead><tr><th>Description</th><th>HSN/SAC</th><th>Qty</th><th>Unit</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${itemRows || '<tr><td colspan="6">No lines were extracted.</td></tr>'}</tbody></table></div>
      ${warnings ? `<div class="notice warn"><strong>Reader notes</strong><ul>${warnings}</ul></div>` : ''}
      <div class="toolbar"><button class="btn primary" id="use-extraction-candidate">Use this reading</button></div>`);
    el('use-extraction-candidate')?.addEventListener('click', async () => {
      const button = el('use-extraction-candidate');
      button.disabled = true;
      button.textContent = 'Applying…';
      try {
        const result = await api.post(`/quotations/${q.id}/reextract`, { candidate_id: candidate.id });
        closeModal();
        toast(`${sourceNames[candidate.source] || candidate.source} reading selected. Check every field against the quotation.`, 'good');
        state.note = result.note;
        await reload();
      } catch (error) { button.disabled = false; button.textContent = 'Use this reading'; showError(error); }
    });
  };
  view().querySelectorAll('[data-extraction-source]').forEach((button) => button.addEventListener('click', async () => {
    const source = button.dataset.extractionSource;
    const existing = savedCandidates().find((candidate) => candidate.source === source);
    if (existing) { showCandidate(existing); return; }
    button.disabled = true;
    const oldText = button.textContent;
    button.textContent = `Reading ${sourceNames[source]}…`;
    try {
      const result = await api.post(`/quotations/${q.id}/reextract`, { mode: source === 'pdf_text' ? 'text' : source, preview: true });
      if (!result.candidate) throw new Error('No result was available for that reading method.');
      showCandidate(result.candidate);
    } catch (error) { showError(error); }
    finally { button.disabled = false; button.textContent = oldText; }
  }));

  const recalcTotal = () => {
    let total = 0;
    view().querySelectorAll('tr[data-line]').forEach((tr) => {
      if (tr.querySelector('[name=not_quoted]')?.checked) return;
      const amount = Number(tr.querySelector('[name=amount]')?.value);
      const quantity = Number(tr.querySelector('[name=quantity]')?.value);
      const rate = Number(tr.querySelector('[name=rate]')?.value);
      total += Number.isFinite(amount) && amount ? amount : (quantity * rate || 0);
    });
    const node = el('lines-total');
    if (node) node.textContent = money(total);
  };

  const wireLine = (tr) => {
    tr.querySelector('[data-remove-line]')?.addEventListener('click', () => { tr.remove(); recalcTotal(); });
    tr.querySelectorAll('input').forEach((field) => {
      field.addEventListener('input', () => {
        // Keep amount in step with quantity × rate unless it was typed over.
        if (['quantity', 'rate'].includes(field.name)) {
          const quantity = Number(tr.querySelector('[name=quantity]').value) || 0;
          const rate = Number(tr.querySelector('[name=rate]').value) || 0;
          const amountField = tr.querySelector('[name=amount]');
          if (!amountField.dataset.touched) amountField.value = (quantity * rate).toFixed(2);
        }
        if (field.name === 'amount') field.dataset.touched = '1';
        tr.classList.remove('needs-review');
        tr.querySelector('.flag')?.remove();
        recalcTotal();
      });
    });
  };

  view().querySelectorAll('tr[data-line]').forEach(wireLine);
  recalcTotal();

  el('add-line')?.addEventListener('click', () => {
    const body = el('lines-body');
    const temp = document.createElement('tbody');
    temp.innerHTML = lineRow({ description: '', quantity: 1, unit: 'Nos', rate: 0, amount: '' },
      body.children.length, false);
    const tr = temp.firstElementChild;
    body.append(tr);
    wireLine(tr);
    tr.querySelector('[name=description]').focus();
  });

  const collectLines = () => [...view().querySelectorAll('tr[data-line]')].map((tr, index) => ({
    line_no: index + 1,
    description: tr.querySelector('[name=description]').value,
    quantity: tr.querySelector('[name=quantity]').value,
    unit: tr.querySelector('[name=unit]').value,
    hsn_sac: tr.querySelector('[name=hsn_sac]').value,
    rate: tr.querySelector('[name=rate]').value,
    amount: tr.querySelector('[name=amount]').value,
    not_quoted: tr.querySelector('[name=not_quoted]').checked,
    is_optional: tr.querySelector('[name=is_optional]').checked,
  })).filter((item) => item.description.trim());

  el('save-lines')?.addEventListener('click', async () => {
    try {
      await api.put(`/quotations/${q.id}/items`, { items: collectLines() });
      toast('Lines saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('confirm-quote')?.addEventListener('click', async () => {
    try {
      // The confirm button is outside the header form; persist its current
      // values too, otherwise corrected totals are silently lost on confirm.
      await saveQuoteHeader();
      await api.put(`/quotations/${q.id}/items`, { items: collectLines() });
      await api.post(`/quotations/${q.id}/confirm`, {});
      toast('Confirmed. These figures now count.', 'good');
      state.reviewQuotationId = null;
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Comparison ------------------------------------------------------------

function compareTab(note) {
  const rows = note.comparison.rows;
  const locked = !editing(note);

  if (!rows.length) {
    return emptyState('Nothing to compare yet', 'Add quotations first.', '', 'doc');
  }

  const cols = rows.map((r) => `<th class="${r.is_selected ? 'selected-col' : ''}">
    <span class="compare-vendor">${esc(r.vendor_name)}</span>${r.is_selected ? '<span class="badge good">Selected</span>' : ''}</th>`).join('');

  const line = (label, valueOf, options = {}) => `<tr>
    <th class="rowlabel">${esc(label)}</th>
    ${rows.map((r) => {
      const value = valueOf(r);
      const best = options.bestOf ? options.bestOf(r) : false;
      return `<td class="${best ? 'best' : ''} ${r.is_selected ? 'selected-col' : ''}">${value}</td>`;
    }).join('')}</tr>`;

  const section = (label) => `<tr class="section"><th colspan="${rows.length + 1}">${esc(label)}</th></tr>`;

  return `
  <div class="card">
    <header><h2>Comparison</h2>
      <span class="spacer"></span>
      <span class="muted text-sm">Weights: price ${note.comparison.weights.price}% · delivery ${note.comparison.weights.delivery}% · payment ${note.comparison.weights.payment}% · criteria ${note.comparison.weights.technical}%</span>
      ${info('Scores use relative 0–10 scales; higher is better. Missing information scores 0 on an applicable axis. Criteria use the same total weight for every offer; once anyone scores a criterion, a blank score counts as 0. If nobody scores any criteria, that axis is omitted. Other axes with no data for any offer are also omitted and the remaining weights are scaled proportionally. Vendors with mandatory failures are not ranked.', { label: 'How the scores work' })}
    </header>
    <div class="compare-wrap">
      <table class="compare">
        <thead><tr><th>Particulars</th>${cols}</tr></thead>
        <tbody>
          ${section('Commercial')}
          ${line('Items value', (r) => (r.cost.lineCount > 0 && r.cost.hasBreakdown ? money(r.cost.itemsTotal) : '—'))}
          ${line('Less discount', (r) => (r.cost.hasBreakdown && r.cost.discount ? money(r.cost.discount) : '—'))}
          ${line('Add freight', (r) => (r.cost.hasBreakdown && r.cost.freight ? money(r.cost.freight) : '—'))}
          ${line('Taxable value', (r) => (r.cost.basic !== null ? `<b>${money(r.cost.basic)}</b>` : '—'))}
          ${line('GST', (r) => (r.cost.gstAmount !== null ? `${money(r.cost.gstAmount)} <span class="muted">@${esc(r.cost.gstRateLabel || `${r.cost.gstRate}%`)}</span>` : '—'))}
          ${line('GST basis', (r) => (r.cost.gstTreatment === 'included' ? 'Included in printed total'
            : r.cost.gstTreatment === 'exclusive' ? 'Added once to exclusive amount'
              : (r.quoted_total !== null ? 'Unclear; printed total treated as inclusive' : 'Not stated')))}
          ${rows.some((r) => r.quoted_total !== null) ? line('Total as quoted', (r) => (r.quoted_total !== null ? money(r.quoted_total) : '—')) : ''}
          ${line('Landed cost', (r) => (r.cost.hasComparableValue ? `<b>${money(r.cost.landed)}</b>` : '—'), { bestOf: (r) => r.price_rank === 1 })}
          ${line('Price position', (r) => (r.price_rank ? `<span class="badge ${r.price_rank === 1 ? 'l1' : 'draft'}">L${r.price_rank}</span>` : '—'))}
          ${rows.some((r) => (r.version_count || 1) > 1 || r.negotiated > 0) ? `
            ${line('Version compared', (r) => ((r.version_count || 1) > 1
              ? `<span class="badge hold">v${r.version_no} of ${r.version_count}</span>` : '<span class="muted">first offer</span>'))}
            ${line('First offer', (r) => (r.first_offer !== null ? money(r.first_offer) : '—'))}
            ${line('Negotiated', (r) => (r.negotiated > 0
              ? `<span class="text-good fw-semi">−${money(r.negotiated)}</span>` : '—'))}
          ` : ''}

          ${section('Delivery')}
          ${line('Delivery period', (r) => (r.delivery_days !== null ? `${r.delivery_days} days` : esc(r.delivery_text || '—')),
            { bestOf: (r) => r.delivery_rank === 1 })}
          ${line('Basis', (r) => esc(r.delivery_basis || '—'))}

          ${section('Payment terms')}
          ${line('Advance', (r) => (r.advance_percent !== null ? `${r.advance_percent}%` : '—'))}
          ${line('Credit', (r) => (r.credit_days !== null ? `${r.credit_days} days` : '—'))}
          ${line('Retention', (r) => (r.retention_percent !== null ? `${r.retention_percent}%` : '—'))}
          ${line('Retention release', (r) => (r.retention_release_days !== null ? `${r.retention_release_days} days after delivery` : '—'))}
          ${line('As quoted', (r) => `<span class="muted">${esc(truncate(r.payment_terms_text, 40) || '—')}</span>`)}
          ${line('Buyer cash-flow position', (r) => (r.payment_timing_days === null ? 'Not scored'
            : `${r.payment_timing_days > 0 ? '+' : ''}${r.payment_timing_days} days (${r.payment_timing_days > 0 ? 'deferred payment' : r.payment_timing_days < 0 ? 'advance before delivery' : 'neutral'})`))}

          ${note.criteria.length ? section('Assessment criteria') : ''}
          ${note.criteria.map((criterion) => `<tr>
            <th class="rowlabel">${esc(criterion.label)}
              ${criterion.is_mandatory ? '<span class="text-xxs badge bad">must</span>' : ''}
              ${criterion.requirement ? `<br><span class="fw-normal muted">${esc(criterion.requirement)}</span>` : ''}</th>
            ${rows.map((r) => {
              const value = criterion.values?.[r.quotation_id] || {};
              return `<td class="${r.is_selected ? 'selected-col' : ''}">
                ${esc(value.value_text || '—')}
                ${value.score !== null && value.score !== undefined ? `<br><b>${value.score}/10</b>` : ''}
                ${value.complies === false ? '<br><span class="badge bad">does not comply</span>' : ''}
                ${criterion.is_mandatory && value.complies !== true && value.complies !== false ? '<br><span class="badge hold">not confirmed</span>' : ''}
              </td>`;
            }).join('')}
          </tr>`).join('')}

          ${section('Weighted assessment')}
          ${line('Price score', (r) => (r.price_score === null ? '—' : `${r.price_score}/10`))}
          ${line('Delivery score', (r) => (r.delivery_score === null ? '—' : `${r.delivery_score}/10`))}
          ${line('Payment score', (r) => (r.payment_score === null ? '—' : `${r.payment_score}/10`))}
          ${line('Criteria score', (r) => (r.technical_score === null ? '<span class="muted">not scored</span>' : `${r.technical_score}/10`))}
          ${line('Overall', (r) => (r.overall_score === null ? '—' : `<b>${r.overall_score}/10</b>`), { bestOf: (r) => r.overall_rank === 1 })}
          ${line('Rank', (r) => (r.overall_rank ? `#${r.overall_rank}` : '—'))}
          ${line('Scoring completeness', (r) => {
            const incomplete = (r.incomplete_axes || []).map((axis) => axis === 'technical' ? 'criteria' : axis);
            if (r.mandatory_failures) incomplete.push('mandatory criterion failed or unconfirmed; not ranked');
            return incomplete.length ? `Incomplete: ${incomplete.join(', ')}` : 'Complete on applicable axes';
          })}

          ${section('How these figures were captured')}
          ${line('Source', (r) => `<span class="muted">${esc(SOURCE_LABEL[r.source] || r.source)}</span>`)}
          ${line('Checked by a person', (r) => (r.extraction_status === 'reviewed' || r.source === 'manual'
            ? '<span class="badge approved">Yes</span>' : '<span class="badge bad">Not yet</span>'))}

          ${locked ? '' : `<tr><th class="rowlabel">Select this vendor</th>
            ${rows.map((r) => {
              const blocked = !r.cost.hasComparableValue || r.mandatory_failures > 0;
              const reason = !r.cost.hasComparableValue ? 'Add price first' : 'Mandatory criterion failed or unconfirmed';
              return `<td class="${r.is_selected ? 'selected-col' : ''}">
                ${blocked && !r.is_selected ? `<span class="muted" title="${esc(reason)}">${esc(reason)}</span><br>` : ''}
                <button class="btn small ${r.is_selected ? 'good' : ''}" data-select="${r.quotation_id}" ${blocked ? 'disabled' : ''}>
                  ${r.is_selected ? 'Selected' : blocked ? 'Cannot select' : 'Select'}</button></td>`;
            }).join('')}</tr>`}
        </tbody>
      </table>
    </div>
  </div>

  ${tabChecksNote(note, 'compare')}

  <div class="card">
    <header><h3>Assessment criteria</h3>
      <span class="spacer"></span>
      ${info('Enter a 0–10 score for each offer; criterion weights combine the scores. Categories are labels only.')}
      ${locked ? '' : '<button class="btn small" id="add-criterion">Add a criterion</button>'}
    </header>
    ${locked && !note.criteria.length ? '<div class="card-body"><p class="muted m-0">No criteria were set for this note, so offers are compared on price, delivery and payment only.</p></div>' : `
    <div class="card-body tight table-scroll">
      <table class="data">
        <thead><tr>
          <th>Criterion</th><th>Category</th><th>Required</th><th class="shrink">Weight</th><th class="shrink">Must</th>
          ${rows.map((r) => `<th>${esc(truncate(r.vendor_name, 18))}</th>`).join('')}
          <th class="shrink"></th>
        </tr></thead>
        <tbody id="criteria-body">
          ${note.criteria.map((criterion, index) => criterionRow(criterion, index, rows, locked)).join('')}
        </tbody>
      </table>
    </div>`}
  </div>
  ${locked ? '' : editBar('<button class="btn primary" id="save-criteria">Save criteria and scores</button>')}`;
}

function criterionRow(criterion, index, rows, locked) {
  const attrs = locked ? 'disabled' : '';
  return `<tr data-criterion>
    <td><input name="label" value="${esc(criterion.label || '')}" ${attrs}></td>
    <td><select name="category" ${attrs}>
      ${['technical', 'commercial', 'delivery', 'payment', 'other'].map((c) =>
        `<option value="${c}" ${criterion.category === c ? 'selected' : ''}>${c}</option>`).join('')}
    </select></td>
    <td><input name="requirement" value="${esc(criterion.requirement || '')}" ${attrs}></td>
    <td class="shrink"><input name="weight" type="number" step="0.5" class="w-60" value="${criterion.weight ?? 1}" ${attrs}></td>
    <td class="shrink center"><input name="is_mandatory" type="checkbox" ${criterion.is_mandatory ? 'checked' : ''} ${attrs}></td>
    ${rows.map((r) => {
      const value = criterion.values?.[r.quotation_id] || {};
      return `<td data-quote="${r.quotation_id}">
        <input name="value_text" value="${esc(value.value_text || '')}" placeholder="what they offer" ${attrs}>
        <div class="hstack gap-1 mt-1">
          <input name="score" type="number" min="0" max="10" step="0.5" class="w-60"
                 value="${value.score ?? ''}" placeholder="/10" ${attrs}>
          <select name="complies" class="w-auto flex-1" ${attrs}>
            <option value="" ${value.complies === null || value.complies === undefined ? 'selected' : ''}>—</option>
            <option value="1" ${value.complies === true ? 'selected' : ''}>complies</option>
            <option value="0" ${value.complies === false ? 'selected' : ''}>no</option>
          </select>
        </div></td>`;
    }).join('')}
    <td class="shrink">${locked ? '' : '<button class="btn small ghost" data-remove-criterion aria-label="Remove this criterion" title="Remove">✕</button>'}</td>
  </tr>`;
}

WIRE.compare = (note) => {
  view().querySelectorAll('[data-select]').forEach((button) => {
    button.addEventListener('click', () => {
      const quotationId = Number(button.dataset.select);
      const quotation = note.quotations.find((q) => q.id === quotationId);
      const row = note.comparison.rows.find((r) => r.quotation_id === quotationId);
      const lowest = note.comparison.lowest;
      const isLowest = lowest && lowest.quotation_id === quotationId;

      openModal(`Select ${quotation.vendor_name}`, `
        ${isLowest ? '<div class="notice good">This is the lowest offer.</div>' : `
          <div class="notice amber"><strong>This is not the lowest offer</strong>
          ₹${money(row.cost.landed - lowest.cost.landed)} above ${esc(lowest.vendor_name)}.
          The reason you write below is printed on the front page and is the justification for the choice.</div>`}
        <form id="select-form">
          <div class="field"><span>Reason for selecting this vendor</span>
            <textarea name="reason" required rows="4"
              placeholder="${isLowest ? 'Lowest offer meeting the technical requirement.' : 'Why this offer is preferred despite the price.'}">${esc(note.selection_reason || '')}</textarea></div>
          <button class="btn primary wide" type="submit">Select this vendor</button>
        </form>`);

      el('select-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const reason = new FormData(event.target).get('reason');
        try {
          const result = await api.post(`/notes/${note.id}/select-vendor`, { quotation_id: quotationId, reason });
          closeModal();
          const sync = result.vendor_sync;
          const message = sync?.status === 'created'
            ? `Vendor selected and added to SiteERP (${sync.vendor_code}).`
            : sync?.status === 'linked' ? `Vendor selected and linked to SiteERP (${sync.vendor}).`
              : sync?.status === 'skipped' ? `Vendor selected. ${sync.reason}` : 'Vendor selected.';
          toast(message, sync?.status === 'skipped' ? 'warn' : 'good');
          await reload();
        } catch (error) { showError(error); }
      });
    });
  });

  const rows = note.comparison.rows;

  const wireCriterion = (tr) => {
    tr.querySelector('[data-remove-criterion]')?.addEventListener('click', () => tr.remove());
  };
  view().querySelectorAll('[data-criterion]').forEach(wireCriterion);

  el('add-criterion')?.addEventListener('click', () => {
    const body = el('criteria-body');
    const temp = document.createElement('tbody');
    temp.innerHTML = criterionRow({ label: '', category: 'technical', weight: 1, values: {} },
      body.children.length, rows, false);
    const tr = temp.firstElementChild;
    body.append(tr);
    wireCriterion(tr);
    tr.querySelector('[name=label]').focus();
  });

  el('save-criteria')?.addEventListener('click', async () => {
    const criteria = [...view().querySelectorAll('[data-criterion]')].map((tr, index) => {
      const values = {};
      tr.querySelectorAll('[data-quote]').forEach((cell) => {
        const compliesRaw = cell.querySelector('[name=complies]').value;
        values[cell.dataset.quote] = {
          value_text: cell.querySelector('[name=value_text]').value,
          score: cell.querySelector('[name=score]').value,
          complies: compliesRaw === '' ? null : compliesRaw === '1',
        };
      });
      return {
        line_no: index + 1,
        label: tr.querySelector('[name=label]').value,
        category: tr.querySelector('[name=category]').value,
        requirement: tr.querySelector('[name=requirement]').value,
        weight: tr.querySelector('[name=weight]').value,
        is_mandatory: tr.querySelector('[name=is_mandatory]').checked,
        values,
      };
    }).filter((criterion) => criterion.label.trim());

    try {
      await api.put(`/notes/${note.id}/criteria`, { criteria });
      toast('Criteria saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Priced schedule -------------------------------------------------------

function itemsTab(note) {
  const locked = !editing(note);
  const t = note.totals;

  return `
  <div class="card">
    <header><h2>Priced schedule</h2>
      <span class="spacer"></span>
      ${locked ? '' : `
        ${note.selected_quotation ? `<button class="btn small" id="copy-from-quote">Copy lines from ${esc(truncate(note.selected_quotation.vendor_name, 24))}</button>` : ''}
        <button class="btn small" id="add-item">Add a line</button>`}
    </header>
    <div class="card-body tight">
      <table class="data">
        <thead><tr>
          <th class="shrink">#</th><th>Description</th><th class="shrink">HSN/SAC</th>
          <th class="shrink">Qty</th><th class="shrink">Unit</th><th class="shrink">Rate</th>
          <th class="shrink">Amount</th><th class="shrink">Supply</th><th class="shrink">GST %</th>
          <th class="shrink">Tax checked</th><th class="shrink"></th>
        </tr></thead>
        <tbody id="items-body">
          ${note.items.map((item, index) => itemRow(item, index, locked)).join('')}
        </tbody>
      </table>
    </div>
    <div class="totals-block">
      <dl class="totals">
        <div><dt>Basic</dt><dd>${money(t.basic)}</dd></div>
        ${t.breakdown.map((g) => `<div><dt>${g.interState ? `IGST @ ${g.rate}%` : `CGST + SGST @ ${g.rate}%`}</dt><dd>${money(g.total)}</dd></div>`).join('')}
        ${t.rounding ? `<div><dt>Round off</dt><dd>${t.rounding > 0 ? '+' : '−'}${money(Math.abs(t.rounding))}</dd></div>` : ''}
        <div class="grand"><dt>Grand total</dt><dd>₹${money(t.grandTotal, 0)}</dd></div>
      </dl>
      ${locked ? '' : '<p class="muted text-xs m-0">Totals update when the schedule is saved.</p>'}
    </div>
  </div>
  ${locked ? '' : editBar('<button class="btn primary" id="save-items">Save the schedule</button>')}

  ${t.mixedRates ? '<div class="notice info">This note carries more than one GST rate. Accounts will confirm the rate on each line.</div>' : ''}`;
}

function itemRow(item, index, locked) {
  const attrs = locked ? 'disabled' : '';
  const corrected = item.tax_verified && item.verified_gst_rate !== null
    && Number(item.verified_gst_rate) !== Number(item.gst_rate);

  return `<tr data-item data-id="${item.id || ''}" data-source-req-item="${esc(item.source_requisition_item_id || '')}">
    <td class="shrink">${index + 1}</td>
    <td><input name="description" value="${esc(item.description || '')}" ${attrs}></td>
    <td class="shrink"><input name="hsn_sac" class="w-88" value="${esc(item.hsn_sac || '')}" ${attrs}></td>
    <td class="shrink"><input name="quantity" type="number" step="0.001" class="w-72" value="${item.quantity ?? 1}" ${attrs}></td>
    <td class="shrink"><input name="unit" class="w-60" value="${esc(item.unit || 'Nos')}" ${attrs}></td>
    <td class="shrink"><input name="rate" type="number" step="0.0001" class="w-104" value="${item.rate ?? 0}" ${attrs}></td>
    <td class="shrink"><input name="amount" type="number" step="0.01" class="w-104" value="${item.amount ?? ''}" ${attrs}></td>
    <td class="shrink"><select name="supply_type" class="w-104" ${attrs}>
      ${[['goods', 'Goods'], ['services', 'Services'], ['works_contract', 'Works']].map(([v, l]) =>
        `<option value="${v}" ${item.supply_type === v ? 'selected' : ''}>${l}</option>`).join('')}
    </select></td>
    <td class="shrink"><input name="gst_rate" type="number" step="0.01" class="w-72" value="${item.gst_rate ?? 18}" ${attrs}>
      ${corrected ? `<div class="flag">accounts: ${item.verified_gst_rate}%</div>` : ''}</td>
    <td class="shrink center">${item.tax_verified
      ? '<span class="badge approved">Checked</span>'
      : '<span class="badge draft">Not yet</span>'}</td>
    <td class="shrink">${locked ? '' : '<button class="btn small ghost" data-remove-item aria-label="Remove this line" title="Remove">✕</button>'}</td>
  </tr>`;
}

WIRE.items = (note) => {
  const wireItem = (tr) => {
    tr.querySelector('[data-remove-item]')?.addEventListener('click', () => tr.remove());
    tr.querySelectorAll('[name=quantity],[name=rate]').forEach((field) => {
      field.addEventListener('input', () => {
        const quantity = Number(tr.querySelector('[name=quantity]').value) || 0;
        const rate = Number(tr.querySelector('[name=rate]').value) || 0;
        const amount = tr.querySelector('[name=amount]');
        if (!amount.dataset.touched) amount.value = (quantity * rate).toFixed(2);
      });
    });
    tr.querySelector('[name=amount]')?.addEventListener('input', (event) => {
      event.target.dataset.touched = '1';
    });
  };

  view().querySelectorAll('[data-item]').forEach(wireItem);

  el('add-item')?.addEventListener('click', () => {
    const body = el('items-body');
    const temp = document.createElement('tbody');
    temp.innerHTML = itemRow({ description: '', quantity: 1, unit: 'Nos', rate: 0, gst_rate: 18, supply_type: 'goods' },
      body.children.length, false);
    const tr = temp.firstElementChild;
    body.append(tr);
    wireItem(tr);
    tr.querySelector('[name=description]').focus();
  });

  el('copy-from-quote')?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Replace the priced schedule?', body: 'The schedule will be replaced with the selected vendor\'s quoted lines.', confirmLabel: 'Replace' })) return;
    try {
      await api.post(`/notes/${note.id}/items/from-quotation`, {
        quotation_id: note.selected_quotation_id, replace: true,
      });
      toast('Lines copied from the quotation.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('save-items')?.addEventListener('click', async () => {
    const items = [...view().querySelectorAll('[data-item]')].map((tr, index) => ({
      id: tr.dataset.id || undefined,
      source_requisition_item_id: tr.dataset.sourceReqItem || null,
      line_no: index + 1,
      description: tr.querySelector('[name=description]').value,
      hsn_sac: tr.querySelector('[name=hsn_sac]').value,
      quantity: tr.querySelector('[name=quantity]').value,
      unit: tr.querySelector('[name=unit]').value,
      rate: tr.querySelector('[name=rate]').value,
      amount: tr.querySelector('[name=amount]').value,
      supply_type: tr.querySelector('[name=supply_type]').value,
      gst_rate: tr.querySelector('[name=gst_rate]').value,
    })).filter((item) => item.description.trim());

    try {
      await api.put(`/notes/${note.id}/items`, { items });
      toast('Schedule saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Accounts --------------------------------------------------------------

function accountsTab(note) {
  const isAccounts = ['accounts', 'admin'].includes(state.user.role);
  const isPreparer = state.user.role === 'preparer' && editing(note);
  const canEdit = (isAccounts && !['approved', 'pending_closure', 'closed'].includes(note.status)) || isPreparer;
  const accounts = note.accounts || {};
  const accountsVerified = Boolean(accounts.workflow_reviewed_at && accounts.workflow_reviewer_name?.trim());
  const catalogue = state.taxCatalogue;
  const deductions = note.deductions;
  const unverified = note.items.filter((i) => !i.tax_verified).length;

  if (!note.items.length) {
    return emptyState('Nothing to check yet', 'The priced schedule is empty.', '', 'doc');
  }

  return `
  ${accountsProgress(note, accountsVerified, unverified)}
  ${isPreparer ? '<div class="notice info">Prepare the tax details here. Accounts cross-checks them and can correct anything before approving.</div>' : ''}
  ${isAccounts && canEdit && !accountsVerified ? `<div class="notice warn">Save the Accounts checks, then choose “Accounts verified”.${signsAsSelf() ? '' : ' You will be asked for the name to show on the Accounts signature.'}</div>` : ''}

  <div class="card">
    <header><h2>Item-wise tax verification</h2>
      <span class="spacer"></span>
      ${unverified
        ? `<span class="badge bad">${unverified} of ${note.items.length} still to confirm</span>`
        : '<span class="badge approved">All lines confirmed</span>'}
    </header>
    <div class="card-body tight">
      <table class="data">
        <thead><tr>
          <th class="shrink">#</th><th>Description</th><th class="shrink">HSN/SAC</th>
          <th class="right shrink">Amount</th><th class="shrink">Supply</th>
          <th class="shrink">Proposed</th><th class="shrink">${isPreparer ? 'Rate for Accounts review' : 'Confirmed rate'}</th>
          <th>Remark</th><th class="shrink">OK</th>
        </tr></thead>
        <tbody id="tax-body">
          ${note.items.map((item, index) => {
            const amount = Number(item.amount ?? (item.quantity * item.rate));
            return `<tr data-tax data-id="${item.id}" class="${item.tax_verified ? '' : 'needs-review'}">
              <td class="shrink">${index + 1}</td>
              <td>${esc(item.description)}</td>
              <td class="shrink mono">${esc(item.hsn_sac || '—')}</td>
              <td class="num shrink">${money(amount)}</td>
              <td class="shrink">${esc(item.supply_type)}</td>
              <td class="shrink center">${item.gst_rate}%</td>
              <td class="shrink"><input name="verified_gst_rate" type="number" step="0.01" class="w-72"
                value="${item.verified_gst_rate ?? item.gst_rate}" ${canEdit ? '' : 'disabled'}></td>
              <td><input name="tax_remark" value="${esc(item.tax_remark || '')}"
                placeholder="why the rate differs, if it does" ${canEdit ? '' : 'disabled'}></td>
              <td class="shrink center"><input name="tax_verified" type="checkbox"
                ${item.tax_verified ? 'checked' : ''} ${canEdit && isAccounts ? '' : 'disabled'}></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
    ${canEdit ? `<div class="border-top flex card-body">
      <button class="btn primary" id="save-tax">${isAccounts ? 'Save the tax check' : 'Save prepared rates'}</button>
      ${isAccounts ? '<button class="btn" id="verify-all">Confirm every line at the proposed rate</button>' : ''}
    </div>` : ''}
  </div>

  <div class="grid-2">
    <div class="card">
      <header><h3>Vendor checks</h3>
        <span class="spacer"></span>
        ${(canEdit || state.user.role === 'approver') ? '<button class="btn small" id="run-checklist">Run the checks</button>' : ''}
      </header>
      <div class="card-body">
        <div id="checklist-output"><p class="muted">${canEdit ? 'Run the checks to cross-verify the GSTIN against the PAN and look for a duplicate payment.' : 'Vendor verification and duplicate-payment findings appear here.'}</p></div>
        <form id="accounts-form" ${canEdit ? '' : 'inert'} class="mt-3">
          <label class="d-block mb-2">
            <input type="checkbox" name="gst_number_checked" ${accounts.gst_number_checked ? 'checked' : ''}>
            GST number verified on the portal</label>
          <div class="field"><input name="gst_status" value="${esc(accounts.gst_status || '')}" placeholder="e.g. Active, regular taxpayer"></div>
          <label class="d-block mb-2">
            <input type="checkbox" name="pan_number_checked" ${accounts.pan_number_checked ? 'checked' : ''}>
            PAN verified</label>
          <div class="field"><input name="pan_status" value="${esc(accounts.pan_status || '')}" placeholder="e.g. Valid, matches the GSTIN"></div>
          <label class="d-block mb-1"><input type="checkbox" name="bank_details_checked" ${accounts.bank_details_checked ? 'checked' : ''}> Bank details checked against a cancelled cheque</label>
          <label class="d-block mb-1"><input type="checkbox" name="msme_checked" ${accounts.msme_checked ? 'checked' : ''}> MSME status checked</label>
          <label class="d-block mb-1"><input type="checkbox" name="duplicate_checked" ${accounts.duplicate_checked ? 'checked' : ''}> Checked for a duplicate payment</label>
          <label class="d-block mb-1"><input type="checkbox" name="budget_checked" ${accounts.budget_checked ? 'checked' : ''}> Budget availability confirmed</label>
        </form>
      </div>
    </div>

    <div class="card">
      <header><h3>TDS and TCS</h3>
        <span class="spacer"></span>
        ${catalogue?.disclaimer ? info(catalogue.disclaimer, { label: 'About these rates' }) : ''}
        ${canEdit ? '<button class="btn small" id="suggest-tds">Suggest</button>' : ''}
      </header>
      <div class="card-body">
        <form id="deduction-form" ${canEdit ? '' : 'inert'}>
          <label class="d-block mb-2">
            <input type="checkbox" name="tds_applicable" ${accounts.tds_applicable ? 'checked' : ''}> TDS applies</label>
          <div class="field-row">
            <div class="field"><span>Section</span>
              <select name="tds_section">
                <option value="">—</option>
                ${(catalogue?.tds || []).map((s) => `<option value="${s.code}" ${accounts.tds_section === s.code ? 'selected' : ''}>${s.code} — ${esc(s.label)}</option>`).join('')}
              </select></div>
            <div class="field"><span>Rate %</span><input type="number" step="0.01" name="tds_rate" value="${accounts.tds_rate ?? ''}"></div>
            <div class="field"><span>Base ₹</span><input type="number" step="0.01" name="tds_base" value="${accounts.tds_base ?? note.totals.basic}"></div>
          </div>
          <div class="field"><span>Remark</span><input name="tds_remark" value="${esc(accounts.tds_remark || '')}"></div>

          <label class="d-block mt-3 mb-2">
            <input type="checkbox" name="tcs_applicable" ${accounts.tcs_applicable ? 'checked' : ''}> TCS applies</label>
          <div class="field-row">
            <div class="field"><span>Section</span>
              <select name="tcs_section">
                <option value="">—</option>
                ${(catalogue?.tcs || []).map((s) => `<option value="${s.code}" ${accounts.tcs_section === s.code ? 'selected' : ''}>${s.code} — ${esc(s.label)}</option>`).join('')}
              </select></div>
            <div class="field"><span>Rate %</span><input type="number" step="0.01" name="tcs_rate" value="${accounts.tcs_rate ?? ''}"></div>
            <div class="field"><span>Base ₹</span><input type="number" step="0.01" name="tcs_base" value="${accounts.tcs_base ?? note.totals.grandTotal}"></div>
          </div>
          <div class="field"><span>Remark</span><input name="tcs_remark" value="${esc(accounts.tcs_remark || '')}"></div>
          <label class="d-block mt-3 mb-2">
            <input type="checkbox" name="gst_hold" ${accounts.gst_hold ? 'checked' : ''}> Hold GST (₹${money(note.totals.gstTotal)}) until it is released
            ${info('Pay Notes for this note start with GST held on every invoice line; the preparer or Accounts can change it line by line there.', { side: 'start' })}</label>
          <div class="field"><span>Why GST is held / when it is released</span>
            <input name="gst_hold_remark" value="${esc(accounts.gst_hold_remark || '')}" placeholder="For example: released once the invoice reflects in GSTR-2B"></div>
          <div class="field"><span>Accounts remarks (printed on the note)</span>
            <textarea name="remarks">${esc(accounts.remarks || '')}</textarea></div>
          ${canEdit ? `<button class="btn primary" type="submit">${isPreparer ? 'Save prepared Accounts details' : 'Save'}</button>` : ''}
        </form>
      </div>
      <div class="figures">
        <div class="figure"><div class="label">Grand total</div><div class="value small">${money(deductions.grandTotal, 0)}</div></div>
        ${deductions.tds.applicable ? `<div class="figure warn"><div class="label">Less TDS</div><div class="value small">${money(deductions.tds.amount)}</div></div>` : ''}
        ${deductions.tcs.applicable ? `<div class="figure"><div class="label">Add TCS</div><div class="value small">${money(deductions.tcs.amount)}</div></div>` : ''}
        ${accounts.gst_hold ? `<div class="figure warn"><div class="label">GST on hold</div><div class="value small">${money(note.totals.gstTotal)}</div></div>` : ''}
        <div class="figure good"><div class="label">Net payable</div><div class="value">${money(deductions.netPayable, 0)}</div></div>
      </div>
    </div>
  </div>

  ${isAccounts && !['approved', 'pending_closure', 'closed'].includes(note.status) ? `<div class="card"><div class="hstack gap-3 flex-wrap card-body">
    <button class="btn primary" id="accounts-verified">${accountsVerified ? 'Update verifying person' : 'Accounts verified'}</button>
    <span class="muted">${accountsVerified ? `Confirmed by ${esc(accounts.workflow_reviewer_name)}. Any saved Accounts change clears this confirmation.` : 'This confirms the Accounts review and supplies the signer name.'}</span>
  </div></div>` : ''}

  ${tabChecksNote(note, 'accounts')}`;
}

const VENDOR_CHECKS = ['gst_number_checked', 'pan_number_checked', 'bank_details_checked', 'msme_checked', 'duplicate_checked', 'budget_checked'];

/** Where the Accounts review stands, as four steps across the top of the tab. */
function accountsProgress(note, verified, unverified) {
  const accounts = note.accounts || {};
  const ticked = VENDOR_CHECKS.filter((key) => accounts[key]).length;
  const applied = [accounts.tds_applicable && `TDS ${accounts.tds_section || ''}`.trim(), accounts.tcs_applicable && `TCS ${accounts.tcs_section || ''}`.trim()].filter(Boolean);
  const items = [
    { label: 'Tax rates', done: !unverified, word: unverified ? `${unverified} of ${note.items.length} to confirm` : 'All lines confirmed' },
    { label: 'Vendor checks', done: ticked === VENDOR_CHECKS.length, word: `${ticked} of ${VENDOR_CHECKS.length} ticked` },
    { label: 'TDS and TCS', done: applied.length > 0 || verified, word: applied.length ? applied.join(' · ') : 'None applied' },
    { label: 'Accounts verified', done: verified, word: verified ? 'Verified' : 'Not yet', who: verified ? esc(accounts.workflow_reviewer_name) : '' },
  ];
  let currentSet = false;
  return `<div class="card"><div class="card-body">${stepper(items.map((item) => {
    const state = item.done ? 'done' : currentSet ? 'todo' : 'current';
    if (!item.done) currentSet = true;
    return { ...item, state };
  })).replace('class="stepper"', 'class="stepper horizontal"')}</div></div>`;
}

WIRE.accounts = (note) => {
  const collectTax = () => [...view().querySelectorAll('[data-tax]')].map((tr) => ({
    id: Number(tr.dataset.id),
    tax_verified: tr.querySelector('[name=tax_verified]').checked,
    verified_gst_rate: tr.querySelector('[name=verified_gst_rate]').value,
    tax_remark: tr.querySelector('[name=tax_remark]').value,
  }));

  el('accounts-verified')?.addEventListener('click', async (event) => {
    // The Head of Accounts signs in their own name, so there is nothing to ask.
    if (signsAsSelf()) {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await api.post(`/notes/${note.id}/accounts/confirm`, {});
        toast('Accounts verification recorded.', 'good');
        await reload();
      } catch (error) {
        button.disabled = false;
        showError(error);
      }
      return;
    }
    openModal('Confirm Accounts verification', `
      <p class="muted">Enter the name of the person who completed this Accounts check. This name will appear on the Accounts signature in the approval note.</p>
      <form id="accounts-confirm-form">
        <div class="field"><span>Name of person checking</span>
          <input name="reviewer_name" required maxlength="120" autocomplete="name" value="${esc(note.accounts?.workflow_reviewer_name || '')}"></div>
        <button class="btn primary wide" type="submit">Confirm Accounts verification</button>
      </form>`);

    el('accounts-confirm-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = event.target.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        const form = Object.fromEntries(new FormData(event.target));
        await api.post(`/notes/${note.id}/accounts/confirm`, form);
        closeModal();
        toast('Accounts verification recorded.', 'good');
        await reload();
      } catch (error) {
        submit.disabled = false;
        showError(error);
      }
    });
  });

  el('save-tax')?.addEventListener('click', async () => {
    try {
      await api.post(`/notes/${note.id}/tax-verify`, { items: collectTax() });
      toast(state.user.role === 'preparer' ? 'Prepared tax rates saved for Accounts review.' : 'Tax check saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('verify-all')?.addEventListener('click', async () => {
    view().querySelectorAll('[data-tax] [name=tax_verified]').forEach((box) => { box.checked = true; });
    try {
      await api.post(`/notes/${note.id}/tax-verify`, { items: collectTax() });
      toast('Every line confirmed.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });

  el('run-checklist')?.addEventListener('click', async () => {
    const output = el('checklist-output');
    output.innerHTML = '<span class="spinner"></span> Running the checks…';
    try {
      const result = await api.get(`/notes/${note.id}/accounts/checklist`);
      output.innerHTML = result.findings.length
        ? result.findings.map((finding) => {
          const kind = finding.level === 'blocking' ? 'warn' : finding.level === 'good' ? 'good' : 'amber';
          return `<div class="mb-2 notice ${kind}">
            <strong>${esc(finding.label)}</strong>${esc(finding.message)}</div>`;
        }).join('')
        : '<p class="muted">Nothing to report.</p>';
    } catch (error) {
      output.innerHTML = `<p class="error">${esc(error.message)}</p>`;
    }
  });

  el('suggest-tds')?.addEventListener('click', async () => {
    try {
      const { suggestion } = await api.get(`/notes/${note.id}/tax-suggestion`);
      const form = el('deduction-form');
      form.tds_applicable.checked = suggestion.applicable;
      form.tds_section.value = suggestion.section || '';
      form.tds_rate.value = suggestion.rate || '';
      form.tds_base.value = suggestion.base || '';
      form.tds_remark.value = (suggestion.reasons || []).join(' ');
      toast('Suggestion filled in — check it before saving.', 'good');
      for (const warning of suggestion.warnings || []) toast(warning, 'bad');
    } catch (error) { showError(error); }
  });

  el('deduction-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const deduction = Object.fromEntries(new FormData(event.target));
    const checks = Object.fromEntries(new FormData(el('accounts-form')));

    const body = {
      ...deduction,
      tds_applicable: event.target.tds_applicable.checked,
      tcs_applicable: event.target.tcs_applicable.checked,
      gst_hold: event.target.gst_hold.checked,
      gst_number_checked: Boolean(checks.gst_number_checked),
      pan_number_checked: Boolean(checks.pan_number_checked),
      bank_details_checked: Boolean(checks.bank_details_checked),
      msme_checked: Boolean(checks.msme_checked),
      duplicate_checked: Boolean(checks.duplicate_checked),
      budget_checked: Boolean(checks.budget_checked),
      gst_status: checks.gst_status,
      pan_status: checks.pan_status,
    };

    try {
      const result = await api.put(`/notes/${note.id}/accounts`, body);
      for (const warning of result.warnings || []) toast(warning, 'bad');
      toast(state.user.role === 'preparer' ? 'Prepared Accounts details saved for cross-check.' : 'Accounts saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Payment schedule ------------------------------------------------------

/*
 * How a milestone's amount is worked out. "Balance" takes whatever the other
 * rows leave of the order value, GST included, so a schedule ending in a
 * balance row always adds up.
 */
const BASIS_OPTIONS = [
  ['grand_total', '% of total', 'A percentage of the order value including GST'],
  ['basic', '% of basic', 'A percentage of the value before GST'],
  ['balance_gst', 'Balance', 'Whatever the other rows leave, GST included'],
  ['gst', 'GST only', 'A percentage of the GST alone'],
];

/** Gross amount of each milestone, the same way the server works it out. */
function scheduleGross(rows, totals) {
  const r2 = (value) => Math.round(value * 100) / 100;
  const fixed = (m) => m.fixed_amount !== '' && m.fixed_amount !== null && m.fixed_amount !== undefined;
  const balance = (m) => m.basis === 'balance_gst' && !fixed(m);
  const plain = (m) => {
    if (fixed(m)) return r2(Number(m.fixed_amount));
    const base = m.basis === 'basic' ? Number(totals.basic || 0)
      : m.basis === 'gst' ? Number(totals.gstTotal || 0) : Number(totals.grandTotal || 0);
    return r2(base * Number(m.percent || 0) / 100);
  };
  const others = r2(rows.filter((m) => !balance(m)).reduce((sum, m) => sum + plain(m), 0));
  const first = rows.findIndex(balance);
  return rows.map((m, index) => (!balance(m) ? plain(m)
    : index === first ? r2(Math.max(0, Number(totals.grandTotal || 0) - others)) : 0));
}

/*
 * Ready-made schedules. GST either goes with each payment (every row a share
 * of the total) or with the balance (advances on the basic, so the balance
 * row carries all the GST). Either way the balance row makes it add up.
 */
const SCHEDULE_TEMPLATES = [
  { key: 'full', label: '100% on delivery' },
  { key: 'half', label: '50% advance, 50% before dispatch' },
  { key: 'thirty', label: '30% advance, 70% before dispatch' },
  { key: 'retention', label: '10% advance, 80% on delivery, 10% retention' },
];

function scheduleTemplate(key, gst) {
  const basis = gst === 'balance' ? 'basic' : 'grand_total';
  const on = gst === 'balance' ? ' on the basic' : '';
  const withGst = gst === 'balance' ? ' with GST' : '';
  const advance = (percent) => ({ milestone: `${percent}% advance${on} with the Purchase Order`,
    trigger_event: 'PO release', percent, basis, due_offset_days: 0 });
  const balanceRow = (milestone, trigger_event, due_offset_days = '') => ({ milestone, trigger_event, basis: 'balance_gst', due_offset_days });
  return {
    full: [balanceRow('100% against delivery and invoice', 'Delivery')],
    half: [advance(50), balanceRow(`Balance${withGst} against Proforma Invoice before dispatch`, 'Proforma invoice', 10)],
    thirty: [advance(30), balanceRow(`Balance${withGst} against Proforma Invoice before dispatch`, 'Proforma invoice', 10)],
    retention: [advance(10), balanceRow(`Balance${withGst} on delivery against invoice`, 'Delivery'),
      { milestone: `10% retention${on} after the guarantee period`, trigger_event: 'End of guarantee period',
        percent: 10, basis, is_retention: true }],
  }[key];
}

function scheduleTab(note) {
  const locked = !editing(note);
  const schedule = note.schedule;

  return `
  <div class="card">
    <header><h2>Payment schedule — Annexure C</h2>
      <span class="spacer"></span>
      ${locked ? '' : `<button class="btn small ghost" id="schedule-template">Use a template</button>
      <button class="btn small" id="add-milestone">Add a milestone</button>`}
    </header>
    <div class="card-body tight">
      <table class="data">
        <thead><tr>
          <th class="shrink">#</th><th>Milestone</th><th>Trigger</th>
          <th class="shrink" title="Days after the trigger that the payment is due">Due in (days)</th>
          <th class="shrink">Worked out as</th><th class="shrink">%</th>
          <th class="shrink" title="Overrides the percentage">Fixed ₹</th><th class="shrink">Retention</th>
          <th class="right shrink">Net payment</th><th class="shrink"></th>
        </tr></thead>
        <tbody id="milestones-body">
          ${schedule.rows.map((m, index) => milestoneRow(m, index, locked,
            note.deductions.tds.applicable || note.deductions.tcs.applicable)).join('')}
        </tbody>
      </table>
      ${locked ? '' : `<p class="muted text-sm schedule-empty" id="schedule-empty" ${schedule.rows.length ? 'hidden' : ''}>
        No milestones yet. Start from a template, or add them one by one. End with a <strong>Balance</strong> row and the schedule always adds up.</p>`}
    </div>
    ${schedule.rows.length || !locked ? '' : `<div class="card-body">${emptyState('No payment schedule yet', 'It forms Annexure C once entered.', '', 'doc')}</div>`}
    <div class="totals-block">
      <dl class="totals">
        <div><dt>Gross scheduled</dt><dd id="schedule-gross">${money(schedule.grossScheduled ?? schedule.scheduled)}</dd></div>
        <div><dt>Less TDS</dt><dd id="schedule-tds">${money(note.deductions.tds.amount)}</dd></div>
        <div><dt>Add TCS</dt><dd id="schedule-tcs">${money(note.deductions.tcs.amount)}</dd></div>
        <div class="sub"><dt>Net scheduled</dt><dd id="schedule-scheduled">${money(schedule.scheduled)}</dd></div>
        <div class="grand"><dt>Net payable</dt><dd>₹${money(schedule.target)}</dd></div>
        <div><dt>Still to schedule</dt><dd id="schedule-left">${money(schedule.difference)}</dd></div>
      </dl>
    </div>
  </div>
  ${locked ? '' : editBar('<button class="btn primary" id="save-milestones">Save the schedule</button>')}

  <div id="schedule-warning">${schedule.warnings.length && schedule.rows.length ? `<div class="notice amber">
    <strong>Check the payment schedule</strong>
    ${schedule.warnings.map(esc).join(' ')}</div>` : ''}</div>`;
}

function milestoneRow(m, index, locked, hasDeductions = false) {
  const attrs = locked ? 'disabled' : '';
  const isBalance = m.basis === 'balance_gst';
  const percentAttrs = locked || isBalance ? 'disabled' : '';
  return `<tr data-milestone>
    <td class="shrink" data-line>${index + 1}</td>
    <td><input name="milestone" value="${esc(m.milestone || '')}" aria-label="Milestone" ${attrs}></td>
    <td><input name="trigger_event" value="${esc(m.trigger_event || '')}" placeholder="PO release / proforma invoice" aria-label="Trigger" ${attrs}></td>
    <td class="shrink"><input name="due_offset_days" type="number" class="w-60" value="${m.due_offset_days ?? ''}" aria-label="Due in days" ${attrs}></td>
    <td class="shrink"><select name="basis" class="w-104" aria-label="Worked out as" ${attrs}>
      ${BASIS_OPTIONS.map(([value, label, hint]) => `<option value="${value}" title="${esc(hint)}" ${(m.basis || 'grand_total') === value ? 'selected' : ''}>${label}</option>`).join('')}
    </select></td>
    <td class="shrink"><input name="percent" type="number" step="0.01" class="w-72" value="${isBalance ? '' : m.percent ?? ''}"
      placeholder="${isBalance ? 'rest' : ''}" aria-label="Percent" ${percentAttrs}></td>
    <td class="shrink"><input name="fixed_amount" type="number" step="0.01" class="w-104" value="${m.fixed_amount ?? ''}" aria-label="Fixed amount" ${attrs}></td>
    <td class="shrink center"><input name="is_retention" type="checkbox" aria-label="Retention" ${m.is_retention ? 'checked' : ''} ${attrs}></td>
    <td class="num shrink"><span data-milestone-amount>${money(m.amount)}</span>
      <small class="muted" data-milestone-tax>${hasDeductions
        ? `Gross ${money(m.grossAmount ?? m.amount)} · TDS −${money(m.tdsAmount || 0)} · TCS +${money(m.tcsAmount || 0)}`
        : `Gross ${money(m.grossAmount ?? m.amount)}`}</small></td>
    <td class="shrink">${locked ? '' : '<button class="btn small ghost" data-remove-milestone aria-label="Remove this milestone" title="Remove">✕</button>'}</td>
  </tr>`;
}

WIRE.schedule = (note) => {
  const hasDeductions = note.deductions.tds.applicable || note.deductions.tcs.applicable;
  const readRow = (tr) => ({
    milestone: tr.querySelector('[name=milestone]').value,
    trigger_event: tr.querySelector('[name=trigger_event]').value,
    due_offset_days: tr.querySelector('[name=due_offset_days]').value,
    percent: tr.querySelector('[name=percent]').value,
    basis: tr.querySelector('[name=basis]').value,
    fixed_amount: tr.querySelector('[name=fixed_amount]').value,
    is_retention: tr.querySelector('[name=is_retention]').checked,
  });
  const rowsOf = () => [...view().querySelectorAll('[data-milestone]')];

  // TDS and TCS are spread over the milestones in proportion, as the server does.
  const allocate = (gross) => {
    const grand = Number(note.totals.grandTotal || 0);
    let allocatedGross = 0;
    let allocatedTds = 0;
    let allocatedTcs = 0;
    return gross.map((amount) => {
      allocatedGross = Math.round((allocatedGross + amount) * 100) / 100;
      const share = grand ? allocatedGross / grand : 0;
      const cumulativeTds = Math.round(Number(note.deductions.tds.amount || 0) * share * 100) / 100;
      const cumulativeTcs = Math.round(Number(note.deductions.tcs.amount || 0) * share * 100) / 100;
      const tds = Math.round((cumulativeTds - allocatedTds) * 100) / 100;
      const tcs = Math.round((cumulativeTcs - allocatedTcs) * 100) / 100;
      allocatedTds = cumulativeTds;
      allocatedTcs = cumulativeTcs;
      return { gross: amount, tds, tcs, net: Math.round((amount - tds + tcs) * 100) / 100 };
    });
  };

  const recalculate = () => {
    const rows = rowsOf();
    const data = rows.map(readRow);
    const gross = scheduleGross(data, note.totals);
    const shares = allocate(gross);
    const grossTotal = gross.reduce((sum, amount) => sum + amount, 0);
    let scheduled = 0;
    rows.forEach((tr, index) => {
      const { tds, tcs, net } = shares[index];
      tr.querySelector('[data-line]').textContent = index + 1;
      tr.querySelector('[data-milestone-amount]').textContent = money(net);
      tr.querySelector('[data-milestone-tax]').textContent = hasDeductions
        ? `Gross ${money(gross[index])} · TDS −${money(tds)} · TCS +${money(tcs)}`
        : `Gross ${money(gross[index])}`;
      scheduled += net;
    });
    scheduled = Math.round(scheduled * 100) / 100;
    const difference = Math.round((Number(note.deductions.netPayable || 0) - scheduled) * 100) / 100;
    el('schedule-gross').textContent = money(grossTotal);
    el('schedule-tds').textContent = money(grossTotal ? Number(note.deductions.tds.amount || 0) : 0);
    el('schedule-tcs').textContent = money(grossTotal ? Number(note.deductions.tcs.amount || 0) : 0);
    el('schedule-scheduled').textContent = money(scheduled);
    el('schedule-left').textContent = money(difference);
    if (el('schedule-empty')) el('schedule-empty').hidden = rows.length > 0;

    const warnings = [];
    if (rows.length && Math.abs(difference) > 1) {
      warnings.push(difference > 0
        ? `${money(difference)} of the payable value is not scheduled yet. Add it to a row, or set the last row to Balance.`
        : `The schedule pays ${money(-difference)} more than the payable value.`);
    }
    if (data.filter((m) => m.basis === 'balance_gst' && m.fixed_amount === '').length > 1) {
      warnings.push('More than one row is set to Balance. Only the first one takes the balance; set the others to a percentage.');
    }
    el('schedule-warning').innerHTML = warnings.length
      ? `<div class="notice amber"><strong>Check the payment schedule</strong> ${warnings.map(esc).join(' ')}</div>` : '';
  };

  // Rows added, removed or replaced count as unsaved changes, as typing does.
  const changed = () => {
    recalculate();
    el('milestones-body').dispatchEvent(new Event('input', { bubbles: true }));
  };

  const wireMilestone = (tr) => {
    tr.querySelector('[data-remove-milestone]')?.addEventListener('click', () => { tr.remove(); changed(); });
    tr.querySelectorAll('input').forEach((field) => field.addEventListener('input', recalculate));
    tr.querySelector('[name=basis]').addEventListener('change', (event) => {
      const percent = tr.querySelector('[name=percent]');
      const isBalance = event.target.value === 'balance_gst';
      percent.disabled = isBalance;
      percent.placeholder = isBalance ? 'rest' : '';
      if (isBalance) percent.value = '';
      recalculate();
    });
  };
  rowsOf().forEach(wireMilestone);

  const addRow = (data) => {
    const temp = document.createElement('tbody');
    temp.innerHTML = milestoneRow(data, rowsOf().length, false);
    const tr = temp.firstElementChild;
    el('milestones-body').append(tr);
    wireMilestone(tr);
    return tr;
  };

  el('add-milestone')?.addEventListener('click', () => {
    // The first row of an empty schedule takes the balance; later ones a percentage.
    const tr = addRow({ milestone: '', basis: rowsOf().length ? 'grand_total' : 'balance_gst' });
    changed();
    tr.querySelector('[name=milestone]').focus();
  });

  el('schedule-template')?.addEventListener('click', () => {
    let choice = 'half';
    let gst = 'each';
    const preview = () => {
      const rows = scheduleTemplate(choice, gst);
      const gross = scheduleGross(rows, note.totals);
      const shares = allocate(gross);
      el('template-preview').innerHTML = `<table class="data fit template-preview">
        <thead><tr><th>Milestone</th><th class="right">Net payment</th></tr></thead>
        <tbody>${rows.map((m, index) => `<tr><td>${esc(m.milestone)}
          <small class="muted">${m.basis === 'balance_gst' ? 'Balance, GST included' : `${m.percent}% of the ${m.basis === 'basic' ? 'basic' : 'total'}`}${m.is_retention ? ' · retention' : ''}</small></td>
          <td class="num">₹${money(shares[index].net)}</td></tr>`).join('')}</tbody></table>`;
    };
    openModal('Payment schedule template', `
      <form id="template-form" class="stack">
        <div class="field"><span>Payment terms</span>
          ${filterChips(SCHEDULE_TEMPLATES, choice, 'Payment terms').replace('class="chips"', 'class="chips" data-group="choice"')}</div>
        <div class="field"><span>GST is paid</span>
          ${filterChips([{ key: 'each', label: 'With each payment' }, { key: 'balance', label: 'With the balance' }], gst, 'GST is paid')
            .replace('class="chips"', 'class="chips" data-group="gst"')}
          <small class="muted">With the balance: advances are a share of the basic, and the balance carries all the GST.</small></div>
        <div id="template-preview"></div>
        ${rowsOf().length ? '<p class="muted text-sm m-0">This replaces the milestones on the tab. Nothing is saved until you save the schedule.</p>' : ''}
        <button class="btn primary wide" type="submit">${rowsOf().length ? 'Replace the schedule' : 'Use this schedule'}</button>
      </form>`);
    const form = el('template-form');
    preview();
    form.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-chip]');
      if (!chip) return;
      const group = chip.closest('[data-group]');
      if (group.dataset.group === 'choice') choice = chip.dataset.chip; else gst = chip.dataset.chip;
      group.querySelectorAll('[data-chip]').forEach((c) => {
        c.classList.toggle('active', c === chip);
        c.setAttribute('aria-pressed', String(c === chip));
      });
      preview();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      el('milestones-body').innerHTML = '';
      scheduleTemplate(choice, gst).forEach(addRow);
      changed();
      closeModal();
      toast('Template applied. Check the rows, then save the schedule.', 'good');
    });
  });

  recalculate();

  el('save-milestones')?.addEventListener('click', async () => {
    const milestones = rowsOf().map((tr, index) => ({ line_no: index + 1, ...readRow(tr) }))
      .filter((m) => m.milestone.trim());
    try {
      await api.put(`/notes/${note.id}/milestones`, { milestones });
      toast('Schedule saved.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
};

// --- Workflow --------------------------------------------------------------

const STAGE_ROLE = { check: 'checker', verify: 'verifier', accounts: 'accounts', approve: 'approver',
  approve_md: 'approver', approve_chairman: 'approver' };
const STAGE_LABEL = { accounts: 'Accounts', check: 'Checker', verify: 'Verification', approve: 'Approvers',
  approve_md: 'Managing Director', approve_chairman: 'Chairman' };
const STAGE_STATUS = {
  pending_check: 'check', pending_verify: 'verify', pending_accounts: 'accounts', pending_approval: 'approve_md',
};

/** Which stage the viewer would act at, and what they may do on the note now. */
function workflowContext(note) {
  const activeStages = openApprovalStages(note);
  const currentStage = activeStages.find((stage) => state.user.role === 'admin' || STAGE_ROLE[stage] === state.user.role)
    || STAGE_STATUS[note.status];
  const myTurn = Boolean(currentStage && userHasWorkflowStep(note, [currentStage]));
  const canSubmit = ['draft', 'on_hold', 'rejected'].includes(note.status)
    && (state.user.role === 'admin' || note.prepared_by === state.user.id);
  const canRequestEdits = myTurn && ['checker', 'verifier', 'accounts', 'approver', 'admin'].includes(state.user.role);
  return { currentStage, myTurn, canSubmit, canRequestEdits };
}

function workflowTab(note) {
  return `
  <div class="grid-2">
    <div class="card">
      <header><h3>Approval progress</h3></header>
      <div class="card-body">${workflowProgress(note)}</div>
    </div>
    <div id="decision-panel">${noteDecisionCard(note)}</div>
  </div>
  <div class="mt-4" id="note-history"></div>`;
}

// ---------------------------------------------------------------------------
// Change history: what the audit log recorded, as plain sentences.
// ---------------------------------------------------------------------------

const stageName = (stage) => STAGE_LABEL[stage] || humanize(stage);
const quoted = (text) => (text ? ` — “${truncate(String(text), 160)}”` : '');
const DECIDED = { approved: 'Approved', rejected: 'Rejected', on_hold: 'Put on hold' };

/** One sentence per action. Unknown actions fall back to their code, humanised. */
const AUDIT_LABEL = {
  note_created: 'Created the note',
  reqflow_sent: (d) => `Reqflow: ${d.what}${d.changed === false && d.reason ? ` (no change: ${d.reason})` : ''}`,
  reqflow_failed: (d) => `Reqflow did not accept: ${d.what}${quoted(d.error)}`,
  note_updated: 'Changed the details',
  note_submitted: 'Submitted the note for approval',
  note_resumed: 'Resumed the note',
  note_resubmitted_after_edits: 'Resubmitted the note after edits',
  note_closed: (d) => `Closed the note${d.short_closed ? ` short by ${money(d.short_closed)}` : ''}${quoted(d.reason)}`,
  edits_requested: (d) => `Asked the preparer for edits${quoted(d.request_text)}`,
  admin_approved_all: (d) => `Approved on behalf of everyone remaining${quoted(d.reason)}`,
  files_uploaded: (d) => `Uploaded ${d.count || ''} file${d.count === 1 ? '' : 's'}`,
  quotation_added: 'Added a quotation',
  quotation_updated: 'Changed a quotation',
  quotation_revised: 'Recorded a revised offer',
  quotation_reextracted: 'Read a quotation again',
  quotation_items_updated: 'Changed the lines of a quotation',
  quotation_extraction_previewed: 'Previewed a quotation reading',
  quotation_confirmed: 'Confirmed a quotation',
  quotation_deleted: 'Removed a quotation',
  vendor_selected: 'Selected the vendor',
  vendor_verified: 'Verified the vendor',
  criteria_updated: 'Changed the comparison criteria',
  items_updated: 'Changed the priced schedule',
  items_from_quotation: 'Filled the priced schedule from the quotation',
  milestones_updated: 'Changed the payment schedule',
  accounts_updated: 'Changed the accounts details',
  accounts_review_confirmed: 'Confirmed the accounts review',
  tax_verified: 'Checked the tax on the lines',
  document_viewed: 'Opened the note',
  document_generated: 'Downloaded the note PDF',
  pay_note_document_viewed: 'Opened a Pay Note',
  pay_note_document_generated: 'Downloaded a Pay Note PDF',
  package_generated: 'Downloaded the document pack',
  bundle_generated: 'Downloaded the payment bundle',
  pay_note_created: (d) => `Raised a Pay Note${d.milestone ? ` for “${truncate(d.milestone, 80)}”` : ''}`,
  pay_note_updated: 'Changed a Pay Note',
  pay_note_lines_updated: (d) => `Changed the lines of a Pay Note (${d.lines ?? 0} line${d.lines === 1 ? '' : 's'})`,
  pay_note_accounts_updated: 'Changed the tax treatment of a Pay Note',
  pay_note_accounts_verified: 'Verified a Pay Note for Accounts',
  pay_note_submitted: 'Submitted a Pay Note for approval',
  pay_note_resubmitted: 'Resubmitted a Pay Note',
  pay_note_resumed: 'Resumed a Pay Note',
  pay_note_edits_requested: (d) => `Asked for edits to a Pay Note${quoted(d.request_text)}`,
  pay_note_files_uploaded: (d) => `Uploaded ${d.count || ''} file${d.count === 1 ? '' : 's'} to a Pay Note`,
  pay_note_file_removed: (d) => `Removed ${d.file ? `“${truncate(d.file, 60)}”` : 'a file'} from a Pay Note`,
  pay_note_cancelled: (d) => `Cancelled a Pay Note${quoted(d.reason)}`,
  pay_note_deleted: (d) => `Deleted Pay Note ${d.pay_note_no || ''}`,
  pay_note_payment_recorded: (d) => `Recorded a payment of ${money(d.amount)}${d.paid_on ? ` paid on ${fmtDate(d.paid_on)}` : ''}${d.utr ? `, UTR ${d.utr}` : ''}`,
  pay_note_payment_removed: (d) => `Removed a payment of ${money(d.amount)}${d.utr ? `, UTR ${d.utr}` : ''}`,
};

function auditSentence(entry) {
  const d = entry.detail || {};
  const action = entry.action || '';
  let match;
  if ((match = action.match(/^(pay_note_decision|decision|closure)_(\w+)$/))) {
    const what = { pay_note_decision: ' the Pay Note', decision: '', closure: ' the closure' }[match[1]];
    return `${DECIDED[match[2]] || humanize(match[2])}${what}${d.stage ? ` as ${stageName(d.stage)}` : ''}${quoted(d.comments)}`;
  }
  const label = AUDIT_LABEL[action];
  return typeof label === 'function' ? label(d) : label || humanize(action);
}

/** A value from a change, short enough for one line. */
function auditValue(value) {
  if (value === null || value === undefined || value === '') return '<i>blank</i>';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return esc(value.toLocaleString('en-IN', { maximumFractionDigits: 2 }));
  if (typeof value === 'object') return '<i>a list</i>';
  if (/^\d{4}-\d{2}-\d{2}(T|$)/.test(value)) return esc(fmtDate(value));
  return esc(truncate(String(value), 80));
}

function auditChanges(entry) {
  const changes = Array.isArray(entry.detail?.changes) ? entry.detail.changes : [];
  if (!changes.length) return '';
  return `<ul class="history-changes">${changes.map((c) => {
    if (Array.isArray(c.before) || Array.isArray(c.after)) {
      const before = (c.before || []).length;
      const after = (c.after || []).length;
      return `<li>${esc(humanize(c.field))} changed${before !== after ? ` (${before} → ${after} lines)` : ''}</li>`;
    }
    return `<li>${esc(humanize(c.field))}: <span class="was">${auditValue(c.before)}</span> → ${auditValue(c.after)}</li>`;
  }).join('')}</ul>`;
}

const HISTORY_SHOWN = 20;
/** Reading and downloading change nothing: hidden unless asked for. */
const VIEW_ACTIONS = new Set(['document_viewed', 'document_generated', 'pay_note_document_viewed',
  'pay_note_document_generated', 'package_generated', 'bundle_generated', 'quotation_extraction_previewed']);

/** The change history card, newest first and grouped by day. */
function historyCard(all, { showAll = false, showViews = false } = {}) {
  const views = all.filter((entry) => VIEW_ACTIONS.has(entry.action)).length;
  const entries = showViews ? all : all.filter((entry) => !VIEW_ACTIONS.has(entry.action));
  const list = showAll ? entries : entries.slice(0, HISTORY_SHOWN);
  let day = '';
  const rows = list.map((entry) => {
    const thisDay = fmtDate(entry.created_at);
    const heading = thisDay !== day ? `<li class="history-day">${esc(thisDay)}</li>` : '';
    day = thisDay;
    const time = new Date(entry.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return `${heading}<li class="history-item">
      <time datetime="${esc(entry.created_at)}">${esc(time)}</time>
      <div><b>${esc(entry.user_name || 'System')}</b> <span>${esc(auditSentence(entry))}</span>${auditChanges(entry)}</div>
    </li>`;
  }).join('');
  return `<div class="card history-card">
    <header><h3>Change history</h3><span class="spacer"></span>
      ${views ? `<label class="check-inline text-sm"><input type="checkbox" data-history-views ${showViews ? 'checked' : ''}> Include views and downloads (${views})</label>` : ''}</header>
    <div class="card-body">${entries.length
      ? `<ol class="history">${rows}</ol>${!showAll && entries.length > HISTORY_SHOWN
        ? `<button class="btn small" type="button" data-history-all>Show all ${entries.length}</button>` : ''}`
      : '<p class="muted">No changes recorded yet.</p>'}</div>
  </div>`;
}

/** Loads the history from `path` into `container`, after the rest of the page. */
async function mountHistory(container, path) {
  if (!container) return;
  container.innerHTML = `<div class="card history-card"><header><h3>Change history</h3></header>
    <div class="card-body"><p class="muted">Loading the history…</p></div></div>`;
  try {
    const { entries = [] } = await api.get(path);
    if (!container.isConnected) return;
    const options = { showAll: false, showViews: false };
    const draw = () => {
      container.innerHTML = historyCard(entries, options);
      container.querySelector('[data-history-all]')?.addEventListener('click', () => { options.showAll = true; draw(); });
      container.querySelector('[data-history-views]')?.addEventListener('change', (event) => { options.showViews = event.target.checked; draw(); });
    };
    draw();
  } catch (error) {
    if (container.isConnected) container.innerHTML = `<div class="card history-card"><header><h3>Change history</h3></header>
      <div class="card-body"><p class="muted">The history could not be loaded: ${esc(error.message)}</p></div></div>`;
  }
}

function workflowProgress(note) {
  const active = new Set(openApprovalStages(note));
  return stepper([
    { label: 'Prepared', who: esc(note.prepared_by_name || '—'), state: 'done', word: 'Done', when: fmtDateTime(note.created_at) },
    ...note.steps.map((step) => ({
      label: STAGE_LABEL[step.step_type] || humanize(step.step_type),
      who: `${esc(step.step_type === 'accounts' && note.accounts?.workflow_reviewer_name
        ? note.accounts.workflow_reviewer_name : step.assignee_name || 'Anyone holding the role')}${step.override_by_name
        ? ` <span class="badge hold" title="Approved by an administrator in place of the assignee">admin override · ${esc(step.override_by_name)}</span>` : ''}`,
      state: stepState(step.decision, active.has(step.step_type), note.edit_request_pending && step.decision === 'pending'),
      when: step.decided_at ? fmtDateTime(step.decided_at) : '',
      note: step.comments || '',
    })),
  ]);
}

/** The decision card for a note, shared by the Document and Workflow tabs. */
function noteDecisionCard(note) {
  const { currentStage, myTurn, canRequestEdits } = workflowContext(note);
  const myStep = note.steps.find((step) => step.step_type === currentStage && step.decision === 'pending');
  return decisionPanel({
    myTurn,
    stageLabel: STAGE_LABEL[currentStage] || '',
    days: daysSince(myStep?.created_at || note.submitted_at),
    facts: [
      ['Value', note.totals ? `₹${money(note.totals.grandTotal, 0)}` : ''],
      ['Vendor', esc(note.selected_quotation?.vendor_name || '')],
      ['Project', esc(note.project_name || '')],
    ],
    notices: myTurn && currentStage === 'accounts'
      ? `<div class="notice info">Complete the Accounts checks before approving. <a href="#notes/${note.id}/accounts">Open Accounts →</a></div>` : '',
    canRequestEdits,
    correction: myTurn && editable(note),
    body: workflowOtherActions(note, myTurn),
  });
}

/** Everything on the card besides a reviewer's decision: submitting, status, admin. */
function workflowOtherActions(note, myTurn) {
  const { currentStage, canSubmit } = workflowContext(note);
  return `
        ${note.edit_request_pending ? `<div class="notice warn"><strong>Edits requested by ${esc(note.edit_request.requested_by_name)} (${esc(note.edit_request.requested_by_role)}), ${fmtDateTime(note.edit_request.requested_at)}</strong>
          <p>${esc(note.edit_request.request_text)}</p>
          <p class="muted">Update the note, then resubmit it. Every stage reviews it again, starting with Checker and Accounts.</p></div>` : ''}

        ${canSubmit ? `
          ${note.readiness.canSubmit
            ? `<p>${note.edit_request_pending ? 'The updated note is ready to go back for approval.' : 'Everything required is in place.'}</p><button class="btn primary wide" id="submit-note">${note.edit_request_pending ? 'Resubmit for all approvals' : 'Submit for approval'}</button>`
            : `<div class="notice warn"><strong>Not ready yet</strong>
               <ul>${note.readiness.blocking.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`}
        ` : ''}

        ${!canSubmit && !myTurn ? `<p class="decision-status">
          ${note.status === 'approved' ? `Approved in full and now in payment. <a href="#paynotes/${note.id}">Open its Pay Notes →</a>`
            : note.status === 'pending_closure' ? `All payments are done; the note is in closure sign-off. <a href="#paynotes/${note.id}">Open its Pay Notes →</a>`
            : note.status === 'closed' ? `This note is closed. <a href="#paynotes/${note.id}">See its Pay Notes →</a>`
            : note.status === 'draft' ? 'This note is still being prepared.'
            : note.status === 'rejected' ? 'This note was rejected.'
            : note.status === 'on_hold' ? 'This note is on hold.'
            : `With ${esc(note.status === 'pending_check' ? 'Checker and Accounts' : STAGE_LABEL[currentStage] || humanize(note.status))}. Nothing is needed from you.`}</p>` : ''}

        ${state.user.role === 'admin' && ['pending_check', 'pending_verify', 'pending_approval', 'on_hold'].includes(note.status) && !note.edit_request_pending ? `
          <div class="divider-top">
            <button class="btn small wide" id="admin-approve-all">Approve for everyone remaining (admin)</button>
          </div>` : ''}

        ${['on_hold', 'rejected'].includes(note.status) && !note.edit_request_pending && (state.user.role === 'admin' || note.prepared_by === state.user.id)
          ? '<button class="mt-2 btn wide" id="resume-note">Put it back into the flow</button>' : ''}`;
}

WIRE.workflow = (note) => {
  wireWorkflowActions(note);
  mountHistory(el('note-history'), `/notes/${note.id}/audit`);
};

function wireWorkflowActions(note) {
  const { currentStage } = workflowContext(note);
  el('admin-approve-all')?.addEventListener('click', () => {
    const remaining = note.steps.filter((step) => ['pending', 'on_hold'].includes(step.decision));
    openModal('Approve on behalf of everyone remaining', `
      <form id="admin-approve-form">
        <p>This approves the note in place of:</p>
        <ul>${remaining.map((step) => `<li>${esc(STAGE_LABEL[step.step_type] || step.step_type)} — ${esc(step.assignee_name || 'anyone holding the role')}</li>`).join('')}</ul>
        <p class="muted">Their signatures will show <b>${esc(state.user.full_name)}</b> as an admin override, and the note moves straight to payment.</p>
        <div class="field"><span>Reason (recorded in the history)</span>
          <textarea name="comments" rows="2" placeholder="For example: approved in the meeting of 11 December; signatures taken on paper."></textarea></div>
        <div class="flex justify-end">
          <button class="btn" type="button" id="admin-approve-cancel">Cancel</button>
          <button class="btn good" type="submit">Approve for everyone</button>
        </div>
      </form>`);
    el('admin-approve-cancel').addEventListener('click', closeModal);
    el('admin-approve-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api.post(`/notes/${note.id}/admin-approve-all`, { comments: event.target.comments.value });
        closeModal();
        toast('Approved on behalf of everyone remaining.', 'good');
        await reload();
      } catch (error) { showError(error); }
    });
  });

  el('submit-note')?.addEventListener('click', () => {
    if (note.edit_request_pending) {
      api.post(`/notes/${note.id}/submit`, {}).then(async () => {
        toast('Resubmitted. All approval stages will review the updated note.', 'good');
        await reload();
      }).catch(showError);
      return;
    }
    const byRole = (role) => state.users.filter((u) => u.role === role && u.is_active);

    openModal('Submit for approval', `
      <p class="muted">Checker and Accounts review together. The Managing Director and Chairman approve in that order. Leave a stage unassigned and any eligible person at that stage can act.</p>
      <form id="submit-form">
        ${['check', 'accounts', 'verify', 'approve_md', 'approve_chairman'].map((stage) => `
          <fieldset class="field assignment-field">
            <legend>${esc(STAGE_LABEL[stage])}</legend>
            <div class="assignment-options">
              ${byRole(STAGE_ROLE[stage]).filter((u) => stage === 'approve_md'
                ? /managing director/i.test(`${u.designation || ''} ${u.full_name || ''}`)
                : stage === 'approve_chairman' ? /chairman/i.test(`${u.designation || ''} ${u.full_name || ''}`) : true).map((u) => `
                <label class="assignment-option">
                  <input type="checkbox" name="${stage}" value="${u.id}">
                  <span>${esc(u.full_name)}</span>
                </label>`).join('') || '<p class="muted">No active users with the required designation.</p>'}
            </div>
          </fieldset>`).join('')}
        <button class="btn primary wide" type="submit">Submit</button>
      </form>`);

    el('submit-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const assignments = {};
      for (const stage of ['check', 'accounts', 'verify', 'approve_md', 'approve_chairman']) {
        const selected = [...event.target.querySelectorAll(`input[name="${stage}"]:checked`)]
          .map((input) => Number(input.value));
        if (['approve_md', 'approve_chairman'].includes(stage) && selected.length !== 1) {
          toast(`Choose exactly one ${STAGE_LABEL[stage]}.`, 'bad');
          return;
        }
        if (selected.length) assignments[stage] = selected;
      }
      try {
        await api.post(`/notes/${note.id}/submit`, { assignments });
        closeModal();
        toast('Submitted.', 'good');
        await reload();
      } catch (error) { showError(error); }
    });
  });

  wireDecision({
    subject: note.note_no || `Note #${note.id}`,
    stageLabel: STAGE_LABEL[currentStage] || '',
    decide: (decision, comments) => api.post(`/notes/${note.id}/decision`, { decision, comments }),
    requestEdits: (text) => api.post(`/notes/${note.id}/request-edits`, { request_text: text, stage_type: currentStage }),
    correct: () => { state.editModeNoteId = note.id; go(`#notes/${note.id}/details`); },
  });

  el('resume-note')?.addEventListener('click', async () => {
    try {
      await api.post(`/notes/${note.id}/resume`, {});
      toast('Back in the flow.', 'good');
      await reload();
    } catch (error) { showError(error); }
  });
}

// ---------------------------------------------------------------------------
// Masters
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// People and access
// ---------------------------------------------------------------------------

/**
 * What each role can actually do. Shown wherever a role is chosen, because
 * "verifier" and "checker" mean nothing until someone tells you the difference.
 */
const ROLE_GUIDE = [
  { value: 'preparer', label: 'Preparer (Purchase)', can: 'Creates notes, uploads and confirms quotations, selects the vendor, submits for approval.' },
  { value: 'checker', label: 'Checker', can: 'Reviews and edits the note alongside Accounts, then approves, holds or rejects the Checker step.' },
  { value: 'accounts', label: 'Accounts', can: 'Reviews alongside the Checker, verifies GST and PAN, confirms tax on every line, and sets TDS and TCS.' },
  { value: 'verifier', label: 'Verifier', can: 'Reviews and edits after both Checker and Accounts have approved.' },
  { value: 'approver', label: 'Approver', can: 'Managing Director approves first; Chairman approves last.' },
  { value: 'admin', label: 'Administrator', can: 'Everything above, plus creating users and resetting passwords.' },
];

const roleLabel = (value) => ROLE_GUIDE.find((r) => r.value === value)?.label || value;

const roleOptions = (selected) => ROLE_GUIDE
  .map((r) => `<option value="${r.value}" ${r.value === selected ? 'selected' : ''}>${esc(r.label)}</option>`)
  .join('');

const roleHelp = () => `<details class="pull-up">
  <summary class="pointer text-sm muted">What can each role do?</summary>
  <ul class="list-tight muted">
    ${ROLE_GUIDE.map((r) => `<li class="mb-1"><b>${esc(r.label)}</b> — ${esc(r.can)}</li>`).join('')}
  </ul></details>`;

function usersCard(users) {
  const isAdmin = state.user.role === 'admin';
  const neverSet = users.filter((u) => u.is_active && !u.password_changed_at).length;
  const securityColumns = isAdmin ? '<th>Own password</th><th>Status</th><th></th>' : '';

  return `
  <div class="card">
    <header><h2>People and access</h2>
      <span class="spacer"></span>
      ${isAdmin ? '<button class="btn small primary" id="new-user">Add a person</button>' : '<span class="muted">Only an administrator can change these</span>'}
    </header>

    ${neverSet && isAdmin ? `<div class="pb-0 card-body">
      <div class="m-0 notice amber row-notice"><span><b>${neverSet} ${neverSet === 1 ? 'person has' : 'people have'} not set their own password yet.</b>
        Ask them to sign in and change it.</span>
        ${info('Their account is on the shared installation password, or one an administrator set for them, so it is only as private as the password that was handed over. Each person sets their own under their name → Change password.', { label: 'Why this matters' })}</div>
    </div>` : ''}

    <div class="card-body tight">
      <table class="data">
        <thead><tr>
          <th>Name</th><th>Username</th><th>Designation</th><th>Role</th>
          ${securityColumns}
        </tr></thead>
        <tbody>${users.map((u) => `<tr${u.is_active ? '' : ' class="dim"'}>
          <td><b>${esc(u.full_name)}</b>${u.id === state.user.id ? ' <span class="badge hold">you</span>' : ''}
            ${isAdmin && u.email ? `<br><span class="muted">${esc(u.email)}</span>` : ''}</td>
          <td class="mono">${esc(u.username)}</td>
          <td>${esc(u.designation || '—')}</td>
          <td>${esc(roleLabel(u.role))}</td>
          ${isAdmin ? `<td>${u.password_changed_at
            ? `<span class="muted">Set ${fmtDate(u.password_changed_at)}</span>`
            : statusChip('Not yet', 'pending')}</td>
          <td>${u.is_active ? statusChip('Active', 'good') : statusChip('Inactive', 'draft')}</td>
          <td class="shrink"><button class="btn small ghost" data-edit-user="${u.id}">Edit</button></td>` : ''}
        </tr>`).join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function wireUsers() {
  el('new-user')?.addEventListener('click', () => {
    openModal('Add a person', `
      <form id="user-form">
        <div class="field-row">
          <div class="field"><span>Full name</span><input name="full_name" required placeholder="Jaswinder Singh"></div>
          <div class="field"><span>Designation</span><input name="designation" placeholder="Manager-Purchase"></div>
        </div>
        <div class="field-row">
          <div class="field"><span>Username (how they sign in)</span><input name="username" required placeholder="jaswinder" autocapitalize="off"></div>
          <div class="field"><span>Email</span><input name="email" type="email"></div>
        </div>
        <div class="field"><span>Role</span><select name="role" required>${roleOptions('preparer')}</select></div>
        ${roleHelp()}
        <div class="field"><span>Starting password (at least 8 characters)</span>
          <input name="password" required minlength="8" value="${esc(suggestPassword())}">
          <p class="m-0 mt-1 muted">Give this to them directly, not by email if you can avoid it.
          They should set their own as soon as they sign in — until they do, this account shows as
          <b>not yet</b> in the list above.</p></div>
        <button class="btn primary wide" type="submit">Create</button>
      </form>`);

    el('user-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.target));
      try {
        await api.post('/auth/users', form);
        closeModal();
        toast(`${form.full_name} can now sign in as ${form.username}.`, 'good');
        await renderMasters();
      } catch (error) { showError(error); }
    });
  });

  view().querySelectorAll('[data-edit-user]').forEach((button) => {
    button.addEventListener('click', () => {
      const user = state.users.find((u) => u.id === Number(button.dataset.editUser));
      const isSelf = user.id === state.user.id;

      openModal(`Edit ${user.full_name}`, `
        <form id="user-edit-form">
          <div class="field-row">
            <div class="field"><span>Full name</span><input name="full_name" value="${esc(user.full_name)}"></div>
            <div class="field"><span>Designation</span><input name="designation" value="${esc(user.designation || '')}"></div>
          </div>
          <div class="field"><span>Email</span><input name="email" type="email" value="${esc(user.email || '')}"></div>
          <div class="field"><span>Role</span><select name="role">${roleOptions(user.role)}</select></div>
          ${roleHelp()}
          <p class="mb-3 muted">Username <b class="mono">${esc(user.username)}</b> cannot be changed —
          it appears against every decision this person has recorded.</p>

          <label class="d-block mb-3">
            <input type="checkbox" name="is_active" ${user.is_active ? 'checked' : ''} ${isSelf ? 'disabled' : ''}>
            Active — can sign in
            ${isSelf ? '<span class="muted">(you cannot deactivate your own account)</span>' : ''}
          </label>
          <p class="pull-up muted">Deactivate rather than delete someone who has left.
          Their past decisions stay on the notes they signed.</p>

          <div class="field"><span>Reset their password (leave blank to keep it)</span>
            <input name="password" minlength="8" placeholder="at least 8 characters">
            <p class="m-0 mt-1 muted">Use this only when someone is locked out. They should then set
            their own, since a password you typed is one two people know.</p></div>

          <button class="btn primary wide" type="submit">Save</button>
        </form>`);

      el('user-edit-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = Object.fromEntries(new FormData(event.target));
        const body = {
          full_name: form.full_name,
          designation: form.designation,
          email: form.email,
          role: form.role,
          is_active: isSelf ? undefined : event.target.is_active.checked,
        };
        if (form.password) body.password = form.password;

        try {
          await api.patch(`/auth/users/${user.id}`, body);
          closeModal();
          toast(form.password ? 'Saved, and the password was reset.' : 'Saved.', 'good');
          await renderMasters();
        } catch (error) { showError(error); }
      });
    });
  });
}

/** A readable starting password, so an admin is not tempted to type "123456789". */
function suggestPassword() {
  const words = ['anchor', 'dredge', 'harbour', 'cutter', 'barge', 'winch', 'pontoon',
    'channel', 'tidal', 'survey', 'ballast', 'spud'];
  const pick = () => words[Math.floor(Math.random() * words.length)];
  const digits = String(Math.floor(Math.random() * 90) + 10);
  return `${pick()}-${pick()}-${digits}`;
}

/** Everyone can change their own password; this is reachable from the top bar. */
function changePasswordDialog() {
  openModal('Change your password', `
    <form id="pw-form">
      <div class="field"><span>Current password</span>
        <input name="current_password" type="password" required autocomplete="current-password" autofocus></div>
      <div class="field"><span>New password (at least 8 characters)</span>
        <input name="new_password" type="password" required minlength="8" autocomplete="new-password"></div>
      <div class="field"><span>New password again</span>
        <input name="confirm" type="password" required minlength="8" autocomplete="new-password"></div>
      <button class="btn primary wide" type="submit">Change it</button>
    </form>`);

  el('pw-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.target));
    if (form.new_password !== form.confirm) {
      toast('The two new passwords do not match.', 'bad');
      return;
    }
    try {
      await api.post('/auth/password', {
        current_password: form.current_password,
        new_password: form.new_password,
      });
      closeModal();
      state.user.password_changed_at = new Date().toISOString();
      showWho();
      toast('Password changed. It is yours alone now.', 'good');
    } catch (error) { showError(error); }
  });
}

/** A requisition's Reqflow status as a chip with a tone that means something. */
const REQ_TONE = { completed: 'good', approved: 'approved', assigned: 'pending', in_progress: 'pending', pending_approver: 'pending', rejected: 'rejected' };

const MASTER_TABS = [['people', 'People'], ['vendors', 'Vendors'], ['projects', 'Projects'], ['requisitions', 'Requisitions']];

async function renderMasters(tab) {
  loading();
  const [{ vendors }, { projects }, { requisitions }] = await Promise.all([
    api.get('/integrations/siteerp/vendors'), api.get('/integrations/reqflow/projects'),
    api.get('/integrations/reqflow/requisitions?limit=20&sort=updated&direction=desc'),
  ]);
  state.vendors = vendors;
  state.projects = projects;

  const { users } = await api.get('/auth/users').catch(() => ({ users: [] }));
  state.users = users;

  const active = MASTER_TABS.some(([key]) => key === tab) ? tab : 'people';
  const counts = { people: users.length, vendors: vendors.length, projects: projects.length, requisitions: requisitions.length };

  const bodies = {
    people: () => usersCard(users),
    vendors: () => `<div class="card">
      <header><h2>Vendors from SiteERP</h2><span class="spacer"></span>
        <input type="search" id="vendor-search" class="w-auto" placeholder="Search name, GSTIN, PAN…" aria-label="Search vendors">
        ${info('SiteERP is the live source of truth. Add or update vendor records there; Approval Notes reads them and keeps no separate vendor master.')}</header>
      <div class="card-body tight" id="vendor-list"></div>
    </div>`,
    projects: () => `<div class="card">
      <header><h2>Projects from Reqflow</h2><span class="spacer"></span>${info('Projects come from Reqflow. A note takes its project from the requisition it is raised against.')}</header>
      <div class="card-body tight" id="project-list"></div>
    </div>`,
    requisitions: () => `<div id="reqflow-outbox" class="mb-3"></div><div class="card">
      <header><h2>Recent Reqflow requisitions</h2><span class="spacer"></span><span class="muted text-sm">The 20 most recently changed</span></header>
      <div class="card-body tight">
        ${requisitions.length ? `<table class="data"><thead><tr><th>Number</th><th>Raised</th><th>Purpose</th><th>Status</th></tr></thead>
          <tbody>${requisitions.map((r) => `<tr>
            <td class="mono nowrap">${esc(r.ref_number)}</td>
            <td class="nowrap">${fmtDate(r.requisition_date)}</td>
            <td class="cell-clip"><span class="ellipsis" title="${esc(r.purpose || '')}">${esc(r.purpose || '—')}</span></td>
            <td>${statusChip(humanize(r.source_status), REQ_TONE[r.source_status] || 'draft')}</td>
          </tr>`).join('')}</tbody></table>` : emptyState('No requisitions', 'Reqflow returned none.', '', 'doc')}
      </div>
    </div>`,
  };

  view().innerHTML = `
  ${pageHeader({ title: 'Masters', subtitle: 'People who use Approval Notes, and the vendors, projects and requisitions it reads from SiteERP and Reqflow.' })}
  <div class="tabs" role="tablist">${MASTER_TABS.map(([key, label]) => `
    <a class="tab ${key === active ? 'active' : ''}" role="tab" aria-selected="${key === active}" href="#masters/${key}">${esc(label)}<span class="count">${counts[key]}</span></a>`).join('')}</div>
  ${bodies[active]()}`;

  if (active === 'people') wireUsers();
  if (active === 'requisitions') mountReqflowOutbox(el('reqflow-outbox'));
  if (active === 'vendors') {
    const list = mountList(el('vendor-list'), {
      label: 'vendors',
      sort: { key: 'name', dir: 'asc' },
      empty: () => emptyState('No vendors match', 'SiteERP has no active vendor with that name or number.', '', 'search'),
      columns: [
        { key: 'vendor_code', label: 'Code', cls: 'mono nowrap', cell: (v) => esc(v.vendor_code || '—') },
        { key: 'name', label: 'Name', cell: (v) => `<b>${esc(v.name)}</b>` },
        { key: 'contact_person', label: 'Contact', cell: (v) => esc(v.contact_person || '—') },
        { key: 'phone', label: 'Phone / email', sort: false, cell: (v) => `${esc(v.phone || '—')}${v.email ? `<br><span class="muted">${esc(v.email)}</span>` : ''}` },
        { key: 'gst', label: 'GSTIN', cls: 'mono', sort: (v) => v.gst_no || v.tax_identifier, cell: (v) => esc(v.gst_no || v.tax_identifier || '—') },
        { key: 'pan_no', label: 'PAN', cls: 'mono', cell: (v) => esc(v.pan_no || '—') },
      ],
    });
    list.set(vendors);
    el('vendor-search').addEventListener('input', debounce((event) => {
      const q = event.target.value.trim().toLowerCase();
      list.set(q ? vendors.filter((v) => [v.name, v.vendor_code, v.gst_no, v.tax_identifier, v.pan_no, v.contact_person]
        .filter(Boolean).join(' ').toLowerCase().includes(q)) : vendors);
    }, 150));
  }
  if (active === 'projects') {
    mountList(el('project-list'), {
      label: 'projects',
      sort: { key: 'name', dir: 'asc' },
      empty: () => emptyState('No projects', 'Reqflow returned none.', '', 'doc'),
      columns: [
        { key: 'code', label: 'Code', cls: 'mono', cell: (p) => esc(p.code || '—') },
        { key: 'name', label: 'Name', cell: (p) => esc(p.name) },
        { key: 'company_id', label: 'Company', cell: (p) => esc(p.company_id || '—') },
      ],
    }).set(projects);
  }
}

/*
 * What AppNote has sent to Reqflow as notes progress (ALLOW_REQFLOW_EDITS):
 * counts, anything that would not go through, and a retry.
 */

async function mountReqflowOutbox(container) {
  if (!container) return;
  const draw = (summary) => {
    container.innerHTML = `<div class="card">
      <header><h2>Updates to Reqflow</h2><span class="spacer"></span>
        ${statusChip(summary.enabled ? 'On' : 'Off', summary.enabled ? 'approved' : 'draft')}</header>
      <div class="card-body">
        <p class="muted text-sm m-0">${summary.enabled
          ? 'As approval notes progress, their requisitions in Reqflow get the note number, a status update for each stage, and are marked completed after the final approval.'
          : 'Switched off. Set ALLOW_REQFLOW_EDITS=true in the server settings and restart to send updates to Reqflow.'}</p>
        <dl class="kv-inline">
          <div><dt>Sent</dt><dd>${summary.sent}</dd></div>
          <div><dt>Waiting</dt><dd>${summary.pending}</dd></div>
          <div><dt>Failed</dt><dd>${summary.failed}</dd></div>
        </dl>
        ${summary.problems.length ? `<table class="data fit mt-3"><thead><tr><th>Note</th><th>Update</th><th>Problem</th><th class="shrink">Tries</th></tr></thead>
          <tbody>${summary.problems.map((p) => `<tr>
            <td class="mono nowrap">${p.note_id ? `<a href="#notes/${p.note_id}/workflow">${esc(p.note_no || '#' + p.note_id)}</a>` : esc(p.note_no || '—')}</td>
            <td>${esc(p.label || p.action)}</td>
            <td class="text-sm">${statusChip(p.status === 'failed' ? 'Failed' : 'Retrying', p.status === 'failed' ? 'rejected' : 'on_hold')} ${esc(p.last_error || '')}</td>
            <td class="num">${p.attempts}</td></tr>`).join('')}</tbody></table>` : ''}
        ${summary.failed && summary.enabled ? '<button class="btn mt-3" id="reqflow-retry">Retry failed updates</button>' : ''}
      </div></div>`;
    el('reqflow-retry')?.addEventListener('click', async () => {
      try {
        const result = await api.post('/integrations/reqflow/outbox/retry', {});
        toast(`${result.sent} sent, ${result.failed} still failing.`, result.failed ? 'bad' : 'good');
        draw(result.summary);
      } catch (error) { showError(error); }
    });
  };
  try { draw(await api.get('/integrations/reqflow/outbox')); }
  catch (error) { container.innerHTML = `<div class="notice amber">Could not load the Reqflow updates: ${esc(error.message)}</div>`; }
}

// ---------------------------------------------------------------------------
// Pay Notes (public/paynotes.js)
// ---------------------------------------------------------------------------

const payNotes = mountPayNotes({
  api, esc, money, fmtDate, fmtDateTime, go, state, view, el, loading, toast, showError,
  openModal, closeModal, downloadFile, STAGE_LABEL, STAGE_ROLE, signsAsSelf, debounce, truncate,
  refreshInboxCount, pdfViewer, mountPdfViewer, decisionPanel, decisionBar, wireDecision, stepper, stepState, daysSince, confirmDialog, statusChip, emptyState, pageHeader, readField, humanize,
  info, icon, dropZone, wireDropZone, plainReadOnly, mountHistory,
});

const dashboard = mountDashboard({ api, esc, money, go, state, view, loading, showError, statusChip, emptyState, pageHeader, setInboxCount });

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

(async function boot() {
  try {
    const { user } = await api.get('/auth/me');
    if (user) {
      state.user = user;
      await start();
    }
  } catch { /* not signed in */ }
}());

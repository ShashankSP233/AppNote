// Lists that sort, filter and page in the browser, shared by the Approval
// notes and Pay Notes screens. The screen owns the rows and the filters; this
// draws the table, keeps the sort and the page, and opens a row on click.

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const collator = new Intl.Collator('en-IN', { numeric: true, sensitivity: 'base' });

/** Compares two sort values: blanks last, numbers as numbers, text naturally. */
function compare(a, b) {
  const blankA = a === null || a === undefined || a === '';
  const blankB = b === null || b === undefined || b === '';
  if (blankA || blankB) return blankA === blankB ? 0 : blankA ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return collator.compare(String(a), String(b));
}

/**
 * Mounts a list in `root`.
 *   columns: [{ key, label, cell(row) → html, sort(row) → value | false, cls, thCls, defaultDir }]
 *   href(row): where a click on the row goes
 *   empty(): html shown when no row passes the filters
 *   pageSize: rows per page (a pager appears past it)
 *   sort: { key, dir } to start with; none keeps the order given
 * Returns { set(rows) } to redraw with new rows (the page goes back to 1), and
 * rows(): every row passing the filters, in the order shown.
 */
export function mountList(root, { columns, href, empty, pageSize = 50, sort = null, label = 'rows' }) {
  let rows = [];
  let page = 0;
  let sortKey = sort?.key || null;
  let sortDir = sort?.dir || 'asc';
  const uid = Math.random().toString(36).slice(2, 8);

  const sorted = () => {
    if (!sortKey) return rows;
    const column = columns.find((c) => c.key === sortKey);
    const value = typeof column?.sort === 'function' ? column.sort : (row) => row[sortKey];
    const sign = sortDir === 'asc' ? 1 : -1;
    return rows.map((row, index) => ({ row, index, v: value(row) }))
      .sort((a, b) => {
        const blankA = a.v === null || a.v === undefined || a.v === '';
        const blankB = b.v === null || b.v === undefined || b.v === '';
        if (blankA !== blankB) return blankA ? 1 : -1; // blanks stay last either way
        return sign * compare(a.v, b.v) || a.index - b.index;
      })
      .map((x) => x.row);
  };

  const head = () => `<thead><tr>${columns.map((c) => {
    const sortable = c.sort !== false;
    const active = sortKey === c.key;
    const aria = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    return `<th class="${c.thCls || c.cls || ''}" ${sortable ? `aria-sort="${aria}"` : ''}>${sortable
      ? `<button class="sort-btn ${active ? 'active' : ''}" type="button" data-sort="${c.key}">${esc(c.label)}<span class="sort-mark" aria-hidden="true">${active ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}</span></button>`
      : esc(c.label)}</th>`;
  }).join('')}</tr></thead>`;

  // On a phone the headings are hidden, so the sort is a picker instead.
  const phoneSort = () => {
    const sortable = columns.filter((c) => c.sort !== false);
    if (!sortable.length) return '';
    const option = (key, dir, text) => `<option value="${key}:${dir}" ${sortKey === key && sortDir === dir ? 'selected' : ''}>${esc(text)}</option>`;
    return `<div class="list-sort"><label for="sort-${uid}">Sort by</label><select id="sort-${uid}" data-sort-select>
      ${sortKey ? '' : '<option value="" selected>As listed</option>'}
      ${sortable.map((c) => option(c.key, 'asc', `${c.label} ↑`) + option(c.key, 'desc', `${c.label} ↓`)).join('')}
    </select></div>`;
  };

  const draw = () => {
    if (!rows.length) { root.innerHTML = empty(); return; }
    const all = sorted();
    const pages = Math.ceil(all.length / pageSize);
    page = Math.min(page, pages - 1);
    const shown = all.slice(page * pageSize, (page + 1) * pageSize);
    root.innerHTML = `${phoneSort()}<table class="data list-table">${head()}<tbody>${shown.map((row) => {
      const link = href?.(row);
      return `<tr ${link ? `class="clickable" data-href="${esc(link)}" tabindex="0"` : ''}>${columns.map((c) => `<td class="${c.cls || ''}" data-label="${esc(c.label)}">${c.cell(row)}</td>`).join('')}</tr>`;
    }).join('')}</tbody></table>
    ${pages > 1 ? `<div class="pager">
      <span class="muted">${page * pageSize + 1}–${Math.min(all.length, (page + 1) * pageSize)} of ${all.length} ${esc(label)}</span>
      <button class="btn small" type="button" data-page="-1" ${page === 0 ? 'disabled' : ''}>Previous</button>
      <button class="btn small" type="button" data-page="1" ${page >= pages - 1 ? 'disabled' : ''}>Next</button>
    </div>` : ''}`;
  };

  root.addEventListener('click', (event) => {
    const sortButton = event.target.closest('[data-sort]');
    if (sortButton) {
      const key = sortButton.dataset.sort;
      if (sortKey === key) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
      else { sortKey = key; sortDir = columns.find((c) => c.key === key)?.defaultDir || 'asc'; }
      page = 0;
      draw();
      root.querySelector(`[data-sort="${key}"]`)?.focus();
      return;
    }
    const pageButton = event.target.closest('[data-page]');
    if (pageButton) {
      page += Number(pageButton.dataset.page);
      draw();
      root.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if (event.target.closest('a, button, input, select')) return;
    const tr = event.target.closest('tr[data-href]');
    if (tr) location.hash = tr.dataset.href;
  });
  root.addEventListener('change', (event) => {
    if (!event.target.matches('[data-sort-select]') || !event.target.value) return;
    [sortKey, sortDir] = event.target.value.split(':');
    page = 0;
    draw();
    root.querySelector('[data-sort-select]')?.focus();
  });
  root.addEventListener('keydown', (event) => {
    const tr = event.target.closest?.('tr[data-href]');
    if (tr && event.key === 'Enter') location.hash = tr.dataset.href;
  });

  return {
    set(next) { rows = next; page = 0; draw(); },
    rows: () => sorted(),
  };
}

/**
 * A row of filter chips with counts. options: [{ key, label, count }].
 * The active one is pressed; wire clicks through data-chip.
 */
export const filterChips = (options, active, name = 'Filter') => `<div class="chips" role="group" aria-label="${esc(name)}">${options.map((o) => `
  <button class="chip ${o.key === active ? 'active' : ''}" type="button" data-chip="${esc(o.key)}" aria-pressed="${o.key === active}">
    ${esc(o.label)}${o.count !== undefined ? `<span class="chip-count">${o.count}</span>` : ''}</button>`).join('')}</div>`;

// ---------------------------------------------------------------------------
// Downloads for Excel. A CSV that Excel opens as it is: UTF-8 with a byte-order
// mark (so ₹ and names survive), CRLF line ends, numbers without separators
// (so they add up) and dates as YYYY-MM-DD (so they sort as dates).
// ---------------------------------------------------------------------------

/** One CSV field. Text that Excel would run as a formula is kept as text. */
export function csvField(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  let text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The whole file: columns are [{ label, value(row) }]. */
export function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvField(c.label)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvField(c.value(row))).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** A number from the API (often a string), or blank. */
export const csvNumber = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
/**
 * A date from the API as YYYY-MM-DD, or blank. Plain dates pass through; a
 * moment in time is given as the local calendar day it fell on.
 */
export const csvDate = (value) => {
  if (!value) return null;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? text.slice(0, 10) : date.toLocaleDateString('en-CA');
};
/** Today as YYYY-MM-DD, for file names. */
export const today = () => new Date().toLocaleDateString('en-CA');

export function downloadCsv(filename, columns, rows) {
  const url = URL.createObjectURL(new Blob([toCsv(columns, rows)], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

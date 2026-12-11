// Small building blocks for the approval-note PDF, so the page files read as
// layout rather than as drawing calls.
//
// Every helper returns a plain object (a "block"). src/doc/render.js lays the
// blocks out on PDF pages. Sizes are in points; spacing options (before,
// after, indent) are in points as well.

export const FONT = 'Arial';

export const COLOURS = {
  INK: '000000',
  MUTED: '595959',
  ACCENT: '1F3864',
  WARN: 'A61C00',
  GOOD: '1E6B30',
  RULE: '808080',
  BAND: 'D9E2F3',
  SOFT: 'F2F2F2',
};

/**
 * Table headings carry how much competition there actually was.
 *
 * A reader can tell at a glance, before reading a single figure, whether this
 * purchase was properly tendered. Three or more offers is normal and stays
 * blue. Two is thin and turns the document yellow. A single offer is a
 * single-source purchase and turns it orange.
 */
export const HEADER_THEMES = {
  competitive: {
    key: 'competitive',
    band: 'D9E2F3',
    label: 'Three or more offers compared',
    note: null,
  },
  limited: {
    key: 'limited',
    band: 'FFF2CC',
    label: 'Only two offers compared',
    note: 'The headings on this note are yellow because only two offers were obtained. Three is the norm.',
  },
  single: {
    key: 'single',
    band: 'F8CBAD',
    label: 'Single offer — no competing quotation',
    note: 'The headings on this note are orange because only one offer was obtained. A single-source purchase needs a written justification.',
  },
};

export function headerTheme(vendorCount) {
  const count = Number(vendorCount) || 0;
  if (count >= 3) return HEADER_THEMES.competitive;
  if (count === 2) return HEADER_THEMES.limited;
  return HEADER_THEMES.single;
}

/** How many offers are actually in the comparison on this note. */
export function comparedVendorCount(note) {
  if (note?.comparison?.rows) return note.comparison.rows.length;
  if (Array.isArray(note?.quotations)) {
    return note.quotations.filter((q) => !q.is_excluded && !q.is_superseded).length;
  }
  return 0;
}

export const ALIGN = { LEFT: 'left', CENTER: 'center', RIGHT: 'right' };
export const VALIGN = { TOP: 'top', CENTER: 'center', BOTTOM: 'bottom' };

/** Table border styles: every cell edge, the outer edge only, or nothing. */
export const GRID = 'grid';
export const BOX = 'box';
export const NO_BORDER = 'none';

export function text(value, options = {}) {
  return {
    type: 'run',
    text: value === null || value === undefined ? '' : String(value),
    size: options.size || 10,
    bold: options.bold || false,
    italic: options.italic || false,
    color: options.color || COLOURS.INK,
    underline: Boolean(options.underline),
    // A line break before this run, as in "\nsecond line".
    break: options.break || 0,
  };
}

export function para(value, options = {}) {
  const runs = Array.isArray(value) ? value : [text(value, options)];
  return {
    type: 'para',
    runs,
    size: options.size || 10,
    align: options.align || ALIGN.LEFT,
    before: options.before ?? 0,
    after: options.after ?? 2,
    indent: options.indent || 0,
    bottomRule: options.bottomRule || false,
    keepNext: options.keepNext || false,
    pageBreakBefore: options.pageBreakBefore || false,
  };
}

export function heading(value, options = {}) {
  return para([text(value, { bold: true, size: options.size || 12, color: options.color || COLOURS.ACCENT })], {
    align: options.align,
    before: options.before ?? 8,
    after: options.after ?? 4,
    keepNext: true,
    pageBreakBefore: options.pageBreakBefore,
  });
}

/** An empty line of 10 pt text followed by `points` of space. */
export function spacer(points = 6) {
  return para([], { after: points });
}

export function bullet(value, options = {}) {
  return {
    ...para(Array.isArray(value) ? value : [text(value, options)], { after: options.after ?? 2 }),
    bullet: true,
    indent: 18 * ((options.level || 0) + 1),
  };
}

export function cell(content, options = {}) {
  const children = Array.isArray(content)
    ? content
    : [para(content, {
      align: options.align,
      size: options.size || 9.5,
      bold: options.bold,
      italic: options.italic,
      color: options.color,
      after: options.after ?? 1,
    })];

  return {
    type: 'cell',
    children,
    width: options.width || null,
    span: options.span || 1,
    vAlign: options.vAlign || VALIGN.CENTER,
    fill: options.fill || null,
    borders: options.borders || null,
  };
}

export function headCell(content, options = {}) {
  return cell(content, {
    bold: true,
    fill: options.fill || COLOURS.BAND,
    align: options.align || ALIGN.CENTER,
    size: options.size || 9.5,
    ...options,
  });
}

/**
 * The note's heading colour, ready to use.
 *
 * Each page builder starts with
 *
 *     const { headCell, band } = themed(note);
 *
 * which deliberately shadows the plain `headCell` above for the rest of that
 * function, so every heading in the document picks up the same colour without
 * seventy call sites having to remember to ask for it. The colour is derived
 * from the note itself rather than held in module state, so two documents
 * being generated at the same time cannot pick up each other's theme.
 */
export function themed(note) {
  const theme = headerTheme(comparedVendorCount(note));
  return {
    theme,
    band: theme.band,
    headCell: (content, options = {}) => headCell(content, { fill: theme.band, ...options }),
  };
}

export function moneyCell(value, options = {}) {
  return cell(value, { align: ALIGN.RIGHT, ...options });
}

export function table(rows, options = {}) {
  return {
    type: 'table',
    rows,
    width: options.width || 100,
    borders: options.borders || GRID,
  };
}

export function row(cells, options = {}) {
  return {
    type: 'row',
    cells,
    header: options.header || false,
  };
}

/** An image, scaled to fit inside width × height points. */
export function image(data, options = {}) {
  return {
    type: 'image',
    data,
    width: options.width || 405,
    height: options.height || 525,
    align: options.align || ALIGN.CENTER,
  };
}

/**
 * Pages taken from another PDF, inserted untouched at this point of the
 * document. The renderer starts a new page here and reserves `pageCount`
 * pages for them, so page numbering counts them.
 */
export function externalPages(key, pageCount) {
  return { type: 'external', key, pageCount };
}

/**
 * The house pattern: a single-cell bordered box holding "Label: value".
 */
export function labelledBox(label, value, options = {}) {
  return table([
    row([
      cell([
        para([
          text(`${label}: `, { bold: true, size: options.size || 10 }),
          text(value || '', { size: options.size || 10 }),
        ], { after: 1 }),
      ], { width: 100 }),
    ]),
  ], { borders: BOX });
}

/** A bordered, shaded note for warnings and exceptions. */
export function calloutBox(lines, options = {}) {
  const colour = options.tone === 'warn' ? COLOURS.WARN
    : options.tone === 'good' ? COLOURS.GOOD : COLOURS.INK;
  const fill = options.tone === 'warn' ? 'FCE8E6'
    : options.tone === 'good' ? 'E6F4EA' : COLOURS.SOFT;

  const children = (Array.isArray(lines) ? lines : [lines]).map((line, index) => para(line, {
    size: 9,
    color: colour,
    bold: index === 0 && options.boldFirst !== false,
    after: 2,
  }));

  return table([row([cell(children, { width: 100, fill })])], { borders: BOX });
}

/** Page margins in points. */
export const PAGE_MARGINS = {
  top: 36, bottom: 40, left: 36, right: 36,
};

export const LANDSCAPE_MARGINS = {
  top: 36, bottom: 40, left: 30, right: 30,
};

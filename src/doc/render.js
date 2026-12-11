// Lays the blocks from helpers.js out on PDF pages.
//
// The document is drawn directly as a PDF: paragraphs are word-wrapped here,
// tables are measured row by row and break between rows (header rows repeat
// on every page), and each section can be portrait or landscape.
//
// An `external` block reserves pages for another PDF (Reqflow's requisition
// print). The renderer does not draw anything there; it reports the page
// index where those pages belong, and numbers its own pages as if they were
// already in place. src/doc/index.js then copies them in with pdf-lib.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import * as fontkit from 'fontkit';
import { COLOURS, ALIGN, VALIGN, GRID, BOX, NO_BORDER } from './helpers.js';

const A4 = [595.28, 841.89];
const LINE_HEIGHT = 1.15;
const ASCENT = 0.905;
const CELL_PAD_X = 4;
const CELL_PAD_Y = 2;
const RULE_WIDTH = 0.5;

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

const ARIAL_WINDOWS = ['arial.ttf', 'arialbd.ttf', 'ariali.ttf', 'arialbi.ttf'];
const ARIAL_CORE = ['Arial.ttf', 'Arial_Bold.ttf', 'Arial_Italic.ttf', 'Arial_Bold_Italic.ttf'];
const LIBERATION = ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-BoldItalic.ttf'];

function fontFamilies() {
  const families = [];
  if (process.env.PDF_FONT_DIR) {
    families.push([process.env.PDF_FONT_DIR, ARIAL_WINDOWS], [process.env.PDF_FONT_DIR, ARIAL_CORE]);
  }
  families.push(
    [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), ARIAL_WINDOWS],
    ['/usr/share/fonts/truetype/msttcorefonts', ARIAL_CORE],
    ['/Library/Fonts', ['Arial.ttf', 'Arial Bold.ttf', 'Arial Italic.ttf', 'Arial Bold Italic.ttf']],
    // Metric-compatible with Arial; shipped with pdfjs-dist, which AppNote
    // already depends on. It has no ₹ glyph, so "Rs." is printed instead.
    [fileURLToPath(new URL('./standard_fonts/', import.meta.resolve('pdfjs-dist/package.json'))), LIBERATION],
  );
  return families;
}

let fontCache;

/** The first complete Arial-like family on this machine, read once. */
function loadFonts() {
  if (fontCache) return fontCache;
  for (const [dir, names] of fontFamilies()) {
    const files = names.map((name) => path.join(dir, name));
    if (!files.every((file) => fs.existsSync(file))) continue;
    const [regular, bold, italic, boldItalic] = files.map((file) => fs.readFileSync(file));
    fontCache = {
      R: regular, B: bold, I: italic, BI: boldItalic,
      glyphs: fontkit.create(regular),
      substitutes: new Map(),
    };
    return fontCache;
  }
  throw new Error('No usable font was found for the approval-note PDF. Set PDF_FONT_DIR to a folder holding arial.ttf, arialbd.ttf, ariali.ttf and arialbi.ttf.');
}

const FALLBACK = {
  '₹': 'Rs.', '−': '-', '–': '-', '—': '-', '→': '->', '·': '-', '•': '-',
  '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '\u00A0': ' ',
};

/** Replaces characters the chosen font cannot draw. */
function printable(value, fonts) {
  let out = '';
  for (const char of value) {
    let substitute = fonts.substitutes.get(char);
    if (substitute === undefined) {
      const code = char.codePointAt(0);
      substitute = code < 0x20 || /\s/.test(char) || fonts.glyphs.hasGlyphForCodePoint(code)
        ? char
        : (FALLBACK[char] ?? '?');
      fonts.substitutes.set(char, substitute);
    }
    out += substitute;
  }
  return out;
}

const styleKey = (run) => (run.bold && run.italic ? 'BI' : run.bold ? 'B' : run.italic ? 'I' : 'R');
const hex = (colour) => `#${colour || COLOURS.INK}`;

// ---------------------------------------------------------------------------
// Paragraph layout
// ---------------------------------------------------------------------------

class Layout {
  constructor(doc, fonts) {
    this.doc = doc;
    this.fonts = fonts;
  }

  width(value, style, size) {
    if (!value) return 0;
    return this.doc.font(style).fontSize(size).widthOfString(value);
  }

  /** Breaks a paragraph into lines no wider than maxWidth. */
  lines(paragraph, maxWidth) {
    const tokens = [];
    for (const run of paragraph.runs) {
      for (let i = 0; i < (run.break || 0); i += 1) tokens.push({ newline: true });
      const value = printable(run.break ? run.text.replace(/^\n/, '') : run.text, this.fonts);
      const style = { style: styleKey(run), size: run.size, color: run.color, underline: run.underline };
      for (const [index, piece] of value.split('\n').entries()) {
        if (index > 0) tokens.push({ newline: true });
        for (const word of piece.match(/\S+\s*|\s+/g) || []) tokens.push({ text: word, ...style });
      }
    }

    const result = [];
    let line = [];
    let lineWidth = 0;
    const flush = () => {
      result.push(line);
      line = [];
      lineWidth = 0;
    };

    for (const token of tokens) {
      if (token.newline) {
        flush();
        continue;
      }
      if (!line.length && !token.text.trim()) continue;

      const full = this.width(token.text, token.style, token.size);
      const bare = this.width(token.text.trimEnd(), token.style, token.size);
      if (line.length && lineWidth + bare > maxWidth) flush();
      if (!line.length && !token.text.trim()) continue;

      if (bare > maxWidth) {
        // A single word wider than the column: break it by characters.
        let chunk = '';
        for (const char of token.text.trimEnd()) {
          if (chunk && this.width(chunk + char, token.style, token.size) > maxWidth) {
            line.push({ ...token, text: chunk, width: this.width(chunk, token.style, token.size) });
            flush();
            chunk = '';
          }
          chunk += char;
        }
        const width = this.width(chunk, token.style, token.size);
        line.push({ ...token, text: `${chunk} `, width });
        lineWidth = width;
        continue;
      }

      line.push({ ...token, width: full });
      lineWidth += full;
    }
    if (line.length || !result.length) flush();

    return result.map((items) => {
      const size = Math.max(paragraph.size || 10, ...items.map((item) => item.size));
      const last = items[items.length - 1];
      const trailing = last ? last.width - this.width(last.text.trimEnd(), last.style, last.size) : 0;
      return {
        items,
        height: size * LINE_HEIGHT,
        ascent: size * ASCENT,
        width: items.reduce((sum, item) => sum + item.width, 0) - trailing,
      };
    });
  }

  /** Lines plus spacing; what a paragraph occupies when not broken across pages. */
  measure(paragraph, maxWidth) {
    const lines = this.lines(paragraph, maxWidth - (paragraph.indent || 0));
    const height = paragraph.before + lines.reduce((sum, line) => sum + line.height, 0) + paragraph.after;
    return { lines, height };
  }

  drawLine(line, paragraph, x, y, maxWidth, { first = false } = {}) {
    const { doc } = this;
    const indent = paragraph.indent || 0;
    const room = maxWidth - indent;
    let cursor = x + indent + (paragraph.align === ALIGN.CENTER ? (room - line.width) / 2
      : paragraph.align === ALIGN.RIGHT ? room - line.width : 0);
    const baseline = y + line.ascent;

    if (first && paragraph.bullet) {
      doc.font('R').fontSize(paragraph.size || 10).fillColor(hex(COLOURS.INK))
        .text(printable('•', this.fonts), x + indent - 10, baseline, { lineBreak: false, baseline: 'alphabetic' });
    }

    // Draw runs of identical style as one string.
    const segments = [];
    for (const item of line.items) {
      const previous = segments[segments.length - 1];
      if (previous && previous.style === item.style && previous.size === item.size
        && previous.color === item.color && previous.underline === item.underline) {
        previous.text += item.text;
        previous.width += item.width;
      } else {
        segments.push({ ...item });
      }
    }
    for (const segment of segments) {
      doc.font(segment.style).fontSize(segment.size).fillColor(hex(segment.color))
        .text(segment.text, cursor, baseline, { lineBreak: false, baseline: 'alphabetic', underline: segment.underline });
      cursor += segment.width;
    }
  }

  /** Draws a measured paragraph at a fixed position (inside a table cell). */
  drawParagraph(paragraph, measured, x, y, maxWidth) {
    let top = y + paragraph.before;
    measured.lines.forEach((line, index) => {
      this.drawLine(line, paragraph, x, top, maxWidth, { first: index === 0 });
      top += line.height;
    });
    return top + paragraph.after;
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function columnWidths(rows) {
  const columns = Math.max(...rows.map((r) => r.cells.reduce((sum, c) => sum + (c.span || 1), 0)));
  const template = rows.find((r) => r.cells.length === columns && r.cells.every((c) => c.width));
  let widths = template
    ? template.cells.map((c) => c.width)
    : Array.from({ length: columns }, () => 100 / columns);
  const total = widths.reduce((sum, w) => sum + w, 0);
  widths = widths.map((w) => (w / total) * 100);
  return widths;
}

// ---------------------------------------------------------------------------
// The page flow
// ---------------------------------------------------------------------------

class Flow {
  constructor(doc, layout) {
    this.doc = doc;
    this.layout = layout;
    this.pages = [];
    this.slots = [];
    this.pending = true;
    this.section = null;
  }

  startSection(section) {
    this.section = section;
    this.pending = true;
  }

  get geometry() {
    const landscape = this.section.orientation === 'landscape';
    const [width, height] = landscape ? [A4[1], A4[0]] : A4;
    const margins = this.section.margins;
    return {
      width,
      height,
      left: margins.left,
      top: margins.top,
      right: width - margins.right,
      bottom: height - margins.bottom,
      contentWidth: width - margins.left - margins.right,
    };
  }

  ensurePage() {
    if (!this.pending) return;
    const g = this.geometry;
    this.doc.addPage({ size: [g.width, g.height], margin: 0 });
    this.pages.push({ section: this.section });
    this.y = g.top;
    this.pending = false;
  }

  newPage() {
    this.pending = true;
    this.ensurePage();
  }

  get atTop() {
    return this.pending || this.y <= this.geometry.top + 0.01;
  }

  remaining() {
    return this.geometry.bottom - this.y;
  }

  block(block) {
    if (block.type === 'para') this.paragraph(block);
    else if (block.type === 'table') this.table(block);
    else if (block.type === 'image') this.image(block);
    else if (block.type === 'external') this.external(block);
    else throw new Error(`Unknown document block: ${block.type}`);
  }

  paragraph(paragraph) {
    if (paragraph.pageBreakBefore && !this.atTop) this.pending = true;
    this.ensurePage();

    const g = this.geometry;
    const measured = this.layout.measure(paragraph, g.contentWidth);
    if (paragraph.keepNext && !this.atTop && this.remaining() < measured.height + 48) this.newPage();

    this.y += this.atTop ? 0 : paragraph.before;
    measured.lines.forEach((line, index) => {
      if (this.y + line.height > this.geometry.bottom && !this.atTop) this.newPage();
      this.layout.drawLine(line, paragraph, g.left, this.y, g.contentWidth, { first: index === 0 });
      this.y += line.height;
    });
    if (paragraph.bottomRule) {
      this.doc.moveTo(g.left, this.y + 1).lineTo(g.right, this.y + 1)
        .lineWidth(RULE_WIDTH).strokeColor(hex(COLOURS.RULE)).stroke();
    }
    this.y += paragraph.after;
  }

  table(table) {
    this.ensurePage();
    const { doc, layout } = this;
    const g = this.geometry;
    const tableWidth = g.contentWidth * (table.width / 100);
    const x0 = g.left;
    const widths = columnWidths(table.rows).map((w) => (w / 100) * tableWidth);

    const measureRow = (r) => {
      let column = 0;
      const cells = r.cells.map((c) => {
        const span = c.span || 1;
        const x = x0 + widths.slice(0, column).reduce((sum, w) => sum + w, 0);
        const width = widths.slice(column, column + span).reduce((sum, w) => sum + w, 0);
        column += span;
        const inner = width - (CELL_PAD_X * 2);
        const paragraphs = c.children.map((p) => ({ p, m: layout.measure(p, inner) }));
        const contentHeight = paragraphs.reduce((sum, { m }) => sum + m.height, 0);
        return { c, x, width, inner, paragraphs, contentHeight };
      });
      const height = Math.max(...cells.map((c) => c.contentHeight)) + (CELL_PAD_Y * 2);
      return { r, cells, height };
    };

    const measured = table.rows.map(measureRow);
    const headerRows = [];
    for (const m of measured) {
      if (!m.r.header) break;
      headerRows.push(m);
    }

    let fragmentTop = this.y;
    const closeFragment = () => {
      if (table.borders === BOX && this.y > fragmentTop) {
        doc.rect(x0, fragmentTop, tableWidth, this.y - fragmentTop)
          .lineWidth(RULE_WIDTH).strokeColor(hex(COLOURS.RULE)).stroke();
      }
    };

    const drawRow = (m) => {
      for (const cellBox of m.cells) {
        const { c } = cellBox;
        if (c.fill) {
          doc.rect(cellBox.x, this.y, cellBox.width, m.height).fillColor(hex(c.fill)).fill();
        }
        const free = m.height - (CELL_PAD_Y * 2) - cellBox.contentHeight;
        let top = this.y + CELL_PAD_Y + (c.vAlign === VALIGN.CENTER ? free / 2 : c.vAlign === VALIGN.BOTTOM ? free : 0);
        for (const { p, m: pm } of cellBox.paragraphs) {
          top = layout.drawParagraph(p, pm, cellBox.x + CELL_PAD_X, top, cellBox.inner);
        }
        if (table.borders === GRID && c.borders !== NO_BORDER) {
          doc.rect(cellBox.x, this.y, cellBox.width, m.height)
            .lineWidth(RULE_WIDTH).strokeColor(hex(COLOURS.RULE)).stroke();
        }
      }
      this.y += m.height;
    };

    for (const m of measured) {
      if (this.y + m.height > g.bottom && !this.atTop) {
        closeFragment();
        this.newPage();
        fragmentTop = this.y;
        if (!m.r.header) headerRows.forEach(drawRow);
      }
      drawRow(m);
    }
    closeFragment();
  }

  image(block) {
    this.ensurePage();
    const g = this.geometry;
    let image;
    try {
      image = this.doc.openImage(block.data);
    } catch (error) {
      this.paragraph({
        type: 'para', size: 8.5, align: ALIGN.LEFT, before: 0, after: 2, indent: 0,
        runs: [{ text: `The image could not be embedded (${error.message}).`, size: 8.5, color: COLOURS.WARN }],
      });
      return;
    }
    const maxWidth = Math.min(block.width, g.contentWidth);
    const maxHeight = Math.min(block.height, g.bottom - g.top);
    const scale = Math.min(maxWidth / image.width, maxHeight / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    if (this.y + height > g.bottom && !this.atTop) this.newPage();
    const x = block.align === ALIGN.CENTER ? g.left + (g.contentWidth - width) / 2
      : block.align === ALIGN.RIGHT ? g.right - width : g.left;
    this.doc.image(image, x, this.y, { width, height });
    this.y += height + 2;
  }

  external(block) {
    // Pages are only opened when something is drawn on them, so every page
    // so far is in use: the external pages follow the last one, and whatever
    // comes next starts on a fresh page after them.
    this.slots.push({ key: block.key, insertAt: this.pages.length, pageCount: block.pageCount });
    this.pending = true;
  }
}

// ---------------------------------------------------------------------------
// Images other than PNG and JPEG
// ---------------------------------------------------------------------------

const isPng = (data) => data.length > 8 && data[0] === 0x89 && data[1] === 0x50;
const isJpeg = (data) => data.length > 3 && data[0] === 0xff && data[1] === 0xd8;

async function toPng(data) {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const picture = await loadImage(data);
  const canvas = createCanvas(picture.width, picture.height);
  canvas.getContext('2d').drawImage(picture, 0, 0);
  return canvas.toBuffer('image/png');
}

async function prepareImages(sections) {
  for (const section of sections) {
    for (const block of section.blocks) {
      if (block.type !== 'image' || isPng(block.data) || isJpeg(block.data)) continue;
      try {
        block.data = await toPng(block.data);
      } catch { /* openImage reports it as not embeddable. */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Renders sections of blocks to a PDF.
 *
 *   sections  [{ orientation: 'portrait'|'landscape', margins, blocks, ...anything }]
 *   decorate  (doc, { section, pageNumber, totalPages, width, height, text }) draws
 *             the header and footer on each page once the page count is known.
 *
 * Returns { pdf, slots }: slots say where external pages go, as the index of
 * the rendered page they must be inserted before.
 */
export async function renderPdf({ sections, decorate, info = {} }) {
  const fonts = loadFonts();
  await prepareImages(sections);

  const doc = new PDFDocument({ autoFirstPage: false, bufferPages: true, info, margin: 0 });
  for (const key of ['R', 'B', 'I', 'BI']) doc.registerFont(key, fonts[key]);
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });

  const layout = new Layout(doc, fonts);
  const flow = new Flow(doc, layout);
  for (const section of sections) {
    flow.startSection(section);
    for (const block of section.blocks) flow.block(block);
  }
  if (!flow.pages.length) {
    flow.pending = true;
    flow.ensurePage();
  }

  const external = flow.slots.reduce((sum, slot) => sum + slot.pageCount, 0);
  const totalPages = flow.pages.length + external;
  flow.pages.forEach((page, index) => {
    const before = flow.slots
      .filter((slot) => slot.insertAt <= index)
      .reduce((sum, slot) => sum + slot.pageCount, 0);
    doc.switchToPage(index);
    const [width, height] = [doc.page.width, doc.page.height];
    decorate?.(doc, {
      section: page.section,
      pageNumber: index + 1 + before,
      totalPages,
      width,
      height,
      text: (value, x, y, options = {}) => {
        doc.font(options.bold ? 'B' : 'R').fontSize(options.size || 8).fillColor(hex(options.color || COLOURS.MUTED));
        const clean = printable(String(value ?? ''), fonts);
        const w = doc.widthOfString(clean);
        const left = options.align === 'right' ? x - w : options.align === 'center' ? x - w / 2 : x;
        doc.text(clean, left, y, { lineBreak: false });
      },
    });
  });

  doc.end();
  await finished;
  return { pdf: Buffer.concat(chunks), slots: flow.slots };
}

// Working with PDFs that AppNote did not draw itself, such as Reqflow's
// requisition print. Their pages are copied in untouched (never rasterised).

import { PDFDocument } from 'pdf-lib';
import { httpError } from '../middleware.js';

const MAX_PAGES = 40;

/** Opens a PDF and checks it has a sensible number of pages. */
export async function loadPdf(pdfBytes, label = 'PDF') {
  let document;
  let pages;
  try {
    document = await PDFDocument.load(pdfBytes, { updateMetadata: false });
    pages = document.getPageCount();
  } catch (error) {
    const reason = /encrypt/i.test(error.message) ? 'it is password-protected or encrypted' : 'it is damaged or not a PDF';
    throw Object.assign(httpError(422, `${label} could not be opened: ${reason}.`), { detail: error.message });
  }
  if (!pages || pages > MAX_PAGES) {
    throw httpError(422, `${label} has no pages or exceeds the ${MAX_PAGES}-page limit.`);
  }
  return document;
}

/**
 * Inserts external pages into a rendered PDF.
 *
 *   slots    [{ key, insertAt }] from renderPdf: insertAt is the index of the
 *            rendered page the external pages go in front of.
 *   sources  { [key]: PDFDocument } as returned by loadPdf.
 */
export async function insertExternalPages(pdfBytes, slots, sources) {
  const usable = (slots || [])
    .map((slot, order) => ({ ...slot, order }))
    .filter((slot) => sources[slot.key]);
  if (!usable.length) return pdfBytes;

  try {
    const document = await PDFDocument.load(pdfBytes);
    // From the back, so earlier insertion points keep their index. Slots at
    // the same point go in last-first, which leaves them in document order.
    const ordered = [...usable].sort((a, b) => (b.insertAt - a.insertAt) || (b.order - a.order));
    for (const slot of ordered) {
      const source = sources[slot.key];
      const pages = await document.copyPages(source, source.getPageIndices());
      pages.forEach((page, offset) => document.insertPage(slot.insertAt + offset, page));
    }
    return Buffer.from(await document.save());
  } catch (error) {
    throw httpError(502, `Could not insert the external pages into the approval note: ${error.message}`);
  }
}

/** Joins whole PDFs one after another, as for a printed bundle. */
export async function concatPdfs(buffers) {
  const output = await PDFDocument.create();
  for (const bytes of buffers) {
    const source = await PDFDocument.load(bytes);
    const pages = await output.copyPages(source, source.getPageIndices());
    for (const page of pages) output.addPage(page);
  }
  return Buffer.from(await output.save());
}

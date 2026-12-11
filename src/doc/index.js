// Assembling the whole document, drawn directly as a PDF.
//
// The front page and most annexures are portrait; the comparative statement is
// landscape, because a wide table of vendors will not fit otherwise. Each of
// these is a section that starts on a new page.
//
// For a Reqflow requisition, Annexure A is Reqflow's own PDF print. The
// renderer leaves a slot for its pages and numbers the document around them;
// the pages are then copied into that slot untouched.

import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { buildFrontPage, editHistoryAppendix } from './approval-note.js';
import {
  requisitionAnnexure, reqflowRequisitionAnnexure, comparisonAnnexure, scheduleAnnexure, quotationAnnexure,
  isPdfFile, attachmentKey,
} from './annexures.js';
import { storedPath } from '../middleware.js';
import { PAGE_MARGINS, LANDSCAPE_MARGINS } from './helpers.js';
import { renderPdf } from './render.js';
import { loadPdf, insertExternalPages } from './pdf.js';
import { formatDate, slugify } from '../domain.js';
import { fetchReqflowRequisitionPrint } from '../integrations/reqflow-print.js';

const COMPANY = process.env.COMPANY_NAME || 'Dharti Dredging & Infrastructure Limited';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const LOGO = { width: 106.5, height: 75, top: 18 };
const HEADER_TOP = 18;
const FOOTER_FROM_BOTTOM = 24;

/**
 * Works out which annexures this note has and what letter each one gets.
 * A is always the requisition, B the comparison, C the schedule, then the
 * quotations with the selected vendor first.
 */
export function buildAnnexures(note) {
  const plan = [];

  plan.push({ kind: 'requisition', title: 'Requisition' });
  plan.push({ kind: 'comparison', title: 'Comparative statement of quotations' });

  if (note.milestones.length || note.ld_applicable || note.ld_days_after_activation != null || note.ld_percentage != null) {
    plan.push({ kind: 'schedule', title: 'Payment schedule' });
  }

  const quotations = [...note.quotations].sort((a, b) => {
    if (a.id === note.selected_quotation_id) return -1;
    if (b.id === note.selected_quotation_id) return 1;
    return (a.position || 0) - (b.position || 0);
  });

  for (const quotation of quotations) {
    plan.push({
      kind: 'quotation',
      title: `Quotation — ${quotation.vendor_name}`,
      quotation,
    });
  }

  if (note.edit_history?.length) {
    plan.push({ kind: 'change_history', title: 'Change history' });
  }

  return plan.map((entry, index) => ({
    ...entry,
    letter: LETTERS[index] || `${LETTERS[Math.floor(index / 26) - 1]}${LETTERS[index % 26]}`,
  }));
}

/** The note's sections, in page order. */
function buildSections(note, { reqflowPageCount = 0, attachments = {} } = {}) {
  const annexures = buildAnnexures(note);
  const portrait = (blocks, extra = {}) => ({ orientation: 'portrait', margins: PAGE_MARGINS, blocks, ...extra });
  const sections = [];

  // --- Front page, under the logo ------------------------------------------
  sections.push(portrait(buildFrontPage(note, { annexureIndex: annexures }), {
    logo: true,
    margins: { ...PAGE_MARGINS, top: LOGO.top + LOGO.height + 8 },
  }));

  // --- Annexure A: Reqflow's print, or the saved requisition ----------------
  const requisition = annexures.find((a) => a.kind === 'requisition');
  if (requisition) {
    sections.push(portrait(reqflowPageCount
      ? reqflowRequisitionAnnexure(reqflowPageCount)
      : requisitionAnnexure(note, requisition.letter, { printWarning: note.reqflowPrintWarning || null, attachments })));
  }

  // --- The comparison, landscape --------------------------------------------
  const comparison = annexures.find((a) => a.kind === 'comparison');
  if (comparison) {
    sections.push({ orientation: 'landscape', margins: LANDSCAPE_MARGINS, blocks: comparisonAnnexure(note, comparison.letter) });
  }

  // --- The rest, portrait ---------------------------------------------------
  const blocks = [];
  for (const annexure of annexures.filter((a) => !['requisition', 'comparison', 'change_history'].includes(a.kind))) {
    if (annexure.kind === 'schedule') blocks.push(...scheduleAnnexure(note, annexure.letter));
    else if (annexure.kind === 'quotation') blocks.push(...quotationAnnexure(note, annexure.quotation, annexure.letter, { attachments }));
  }
  if (blocks.length) sections.push(portrait(blocks));

  // --- Change history, an appendix at the very back -------------------------
  const historyAnnexure = annexures.find((annexure) => annexure.kind === 'change_history');
  if (historyAnnexure) {
    const history = editHistoryAppendix(note, historyAnnexure.letter);
    if (history.length) sections.push(portrait(history));
  }

  return sections;
}

let logoCache;
function logo() {
  if (logoCache === undefined) {
    const logoPath = new URL('../../public/logo.png', import.meta.url);
    logoCache = fs.existsSync(logoPath) ? fs.readFileSync(logoPath) : null;
  }
  return logoCache;
}

/** Header and footer, drawn on each page once the page count is known. */
function decorator(note) {
  return (doc, { section, pageNumber, totalPages, width, height, text }) => {
    const right = width - section.margins.right;
    if (section.logo && logo()) {
      doc.image(logo(), right - LOGO.width, LOGO.top, { fit: [LOGO.width, LOGO.height], align: 'right' });
    } else {
      text(`Approval Note ${note.note_no || ''}`, right, HEADER_TOP, { size: 8, align: 'right' });
    }
    text(
      `${note.note_no || 'Approval Note'} · ${formatDate(note.note_date)} · Page ${pageNumber} of ${totalPages}`,
      width / 2, height - FOOTER_FROM_BOTTOM, { size: 8, align: 'center' },
    );
  };
}

/** Reqflow's print for Annexure A, or a warning to show with the saved copy. */
async function loadReqflowPrint(note) {
  if (note.requisition_source !== 'reqflow') return { note };
  try {
    const bytes = await fetchReqflowRequisitionPrint(note.requisition_source_id);
    const pdf = await loadPdf(bytes, "Reqflow's requisition print");
    return { note, pdf };
  } catch (error) {
    const warning = error?.status === 401 || /not logged in|unauthori[sz]ed/i.test(error?.message || '')
      ? 'The official Reqflow requisition print could not be accessed (Reqflow returned 401). The requisition details saved in AppNote are shown below.'
      : 'The official Reqflow requisition print could not be loaded. The requisition details saved in AppNote are shown below.';
    console.warn(`[document] Reqflow print unavailable for note ${note.id}; using saved requisition snapshot: ${error.message}`);
    return { note: { ...note, reqflowPrintWarning: warning } };
  }
}

/**
 * Opens every PDF attached to the note's quotations (and requisition scans),
 * so the layout knows how many pages to leave for each. One that cannot be
 * read is listed with the reason instead, and stays in the ZIP package.
 */
async function loadAttachedPdfs(note) {
  const files = [
    ...(note.files || []).filter((f) => f.kind === 'requisition'),
    ...(note.quotations || []).flatMap((q) => q.files || []),
  ].filter(isPdfFile);

  const attachments = {};
  const sources = {};
  await Promise.all(files.map(async (file) => {
    try {
      const bytes = await readFile(storedPath(file.stored_name));
      const pdf = await loadPdf(bytes, file.original_name);
      attachments[file.stored_name] = { pageCount: pdf.getPageCount() };
      sources[attachmentKey(file)] = pdf;
    } catch (error) {
      const reason = error.code === 'ENOENT' ? 'the file is missing from storage.' : error.message;
      console.warn(`[document] Attached PDF ${file.original_name} on note ${note.id} not inserted: ${error.detail || reason}`);
      attachments[file.stored_name] = { error: reason };
    }
  }));
  return { attachments, sources };
}

/**
 * The approval note as a PDF. Reqflow's own print is Annexure A, and each
 * attached quotation PDF follows its annexure, all with their original pages.
 */
export async function generateApprovalNotePdf(note) {
  const [reqflow, attached] = await Promise.all([loadReqflowPrint(note), loadAttachedPdfs(note)]);
  const documentNote = reqflow.note;

  const { pdf, slots } = await renderPdf({
    sections: buildSections(documentNote, {
      reqflowPageCount: reqflow.pdf?.getPageCount() || 0,
      attachments: attached.attachments,
    }),
    decorate: decorator(documentNote),
    info: {
      Title: `Approval Note ${documentNote.note_no || documentNote.id}`,
      Author: COMPANY,
      Creator: COMPANY,
      Subject: documentNote.subject || '',
    },
  });

  return insertExternalPages(pdf, slots, { reqflow: reqflow.pdf, ...attached.sources });
}

export function documentFilename(note, extension = 'pdf') {
  const vendor = note.selected_quotation?.vendor_name;
  const parts = [
    'Approval-Note',
    note.note_no ? note.note_no.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : `id-${note.id}`,
    vendor ? slugify(vendor).slice(0, 40) : null,
  ].filter(Boolean);

  return `${parts.join('_')}.${extension}`;
}

export { buildFrontPage };

import express from 'express';
import fs from 'node:fs';
import archiver from 'archiver';
import { wrap, httpError, requireAuth, audit, storedPath } from '../middleware.js';
import { loadNote } from '../notes-repo.js';
import { generateApprovalNotePdf, documentFilename, buildAnnexures } from '../doc/index.js';
import { formatDate, money, slugify } from '../domain.js';
import { loadPayNote, payNotesForNote } from '../paynotes-repo.js';
import { generatePayNotePdf, payNoteFilename } from '../doc/pay-note.js';
import { concatPdfs } from '../doc/pdf.js';

const router = express.Router();

router.use(requireAuth);

async function requireNote(id) {
  const note = await loadNote(Number(id));
  if (!note) throw httpError(404, 'There is no note with that id.');
  return note;
}

/** The approval note as a PDF, with the original Reqflow PDF pages merged in. */
router.get('/notes/:id/document', wrap(async (req, res) => {
  const note = await requireNote(req.params.id);

  const buffer = await generateApprovalNotePdf(note);
  const filename = documentFilename(note, 'pdf');
  // ?inline=1 is the on-screen preview reviewers open the note on; without it
  // the PDF downloads as before.
  const inline = req.query.inline === '1';

  await audit(req, { noteId: note.id, action: inline ? 'document_viewed' : 'document_generated', entity: 'note', entityId: note.id });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
}));

/** One Pay Note as a PDF. */
router.get('/paynotes/:id/document', wrap(async (req, res) => {
  const payNote = await loadPayNote(Number(req.params.id));
  if (!payNote) throw httpError(404, 'There is no Pay Note with that id.');
  const buffer = await generatePayNotePdf(payNote);
  const inline = req.query.inline === '1';
  await audit(req, { noteId: payNote.note_id, action: inline ? 'pay_note_document_viewed' : 'pay_note_document_generated', entity: 'pay_note', entityId: payNote.id });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${payNoteFilename(payNote)}"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
}));

/**
 * The paper file: the approval note followed by every Pay Note raised on it
 * (cancelled and rejected ones left out), in order.
 */
router.get('/notes/:id/bundle', wrap(async (req, res) => {
  const note = await requireNote(req.params.id);
  const payNotes = (await payNotesForNote(note.id)).filter((p) => !['cancelled', 'rejected'].includes(p.status));
  const parts = [await generateApprovalNotePdf(note)];
  for (const entry of payNotes) {
    parts.push(await generatePayNotePdf(await loadPayNote(entry.id)));
  }
  const buffer = await concatPdfs(parts);
  await audit(req, { noteId: note.id, action: 'bundle_generated', entity: 'note', entityId: note.id, detail: { pay_notes: payNotes.length } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${documentFilename(note, 'pdf').replace(/\.pdf$/, '')}_with-Pay-Notes.pdf"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
}));

/** What the annexure list will look like, for the UI to show before download. */
router.get('/notes/:id/annexures', wrap(async (req, res) => {
  const note = await requireNote(req.params.id);
  const annexures = buildAnnexures(note).map((a) => ({
    letter: a.letter,
    title: a.title,
    kind: a.kind,
    has_attachment: a.kind === 'quotation'
      ? Boolean(a.quotation?.files?.length)
      : a.kind === 'requisition'
        ? Boolean(note.files.some((f) => f.kind === 'requisition') || note.requisition_items.length)
        : true,
  }));
  res.json({ annexures });
}));

/**
 * The complete package: the approval-note PDF plus every original attachment.
 */
router.get('/notes/:id/package', wrap(async (req, res) => {
  const note = await requireNote(req.params.id);
  const pdfBuffer = await generateApprovalNotePdf(note);
  const baseName = documentFilename(note, '').replace(/\.$/, '');

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${baseName}.zip"`);

  const archive = archiver('zip', { zlib: { level: 9 } });

  archive.on('warning', (error) => {
    if (error.code !== 'ENOENT') console.error('[zip warning]', error.message);
  });
  archive.on('error', (error) => {
    console.error('[zip error]', error.message);
    res.destroy();
  });

  archive.pipe(res);

  archive.append(pdfBuffer, { name: `${baseName}.pdf` });

  const annexures = buildAnnexures(note);
  const manifest = [];

  manifest.push(`APPROVAL NOTE PACKAGE`);
  manifest.push(`${'='.repeat(60)}`);
  manifest.push(`Note number : ${note.note_no || note.id}`);
  manifest.push(`Date        : ${formatDate(note.note_date)}`);
  manifest.push(`Subject     : ${note.subject || ''}`);
  manifest.push(`Project     : ${note.project_name || ''}`);
  manifest.push(`Prepared by : ${note.prepared_by_name || ''}`);
  manifest.push(`Status      : ${note.status}`);
  manifest.push('');
  manifest.push(`Vendor selected : ${note.selected_quotation?.vendor_name || 'not selected'}`);
  manifest.push(`Grand total     : Rs. ${money(note.totals.grandTotal)}`);
  if (note.deductions.tds.applicable || note.deductions.tcs.applicable) {
    manifest.push(`Net payable     : Rs. ${money(note.deductions.netPayable)}`);
  }
  manifest.push('');
  manifest.push('CONTENTS');
  manifest.push('-'.repeat(60));
  manifest.push(`${baseName}.pdf — the approval note with all annexures`);
  manifest.push('');
  manifest.push('ANNEXURES');
  manifest.push('-'.repeat(60));

  for (const annexure of annexures) {
    manifest.push(`${annexure.letter}. ${annexure.title}`);
  }

  manifest.push('');
  manifest.push('ORIGINAL ATTACHMENTS');
  manifest.push('-'.repeat(60));

  // Requisition scans
  const requisitionFiles = note.files.filter((f) => f.kind === 'requisition');
  for (const file of requisitionFiles) {
    const entry = `requisition/${file.original_name}`;
    try {
      archive.file(storedPath(file.stored_name), { name: entry });
      manifest.push(entry);
    } catch {
      manifest.push(`${entry} — MISSING from storage`);
    }
  }

  // One folder per vendor
  for (const annexure of annexures.filter((a) => a.kind === 'quotation')) {
    const quotation = annexure.quotation;
    const folder = `quotations/${annexure.letter}-${slugify(quotation.vendor_name).slice(0, 40)}`;

    if (!quotation.files?.length) {
      manifest.push(`${folder}/ — no copy attached`);
    }

    for (const file of quotation.files || []) {
      const entry = `${folder}/${file.original_name}`;
      try {
        archive.file(storedPath(file.stored_name), { name: entry });
        manifest.push(entry);
      } catch {
        manifest.push(`${entry} — MISSING from storage`);
      }
    }

    // Earlier versions of the same offer, kept so the negotiation can be
    // audited against the originals rather than only the summary table.
    for (const earlier of quotation.history || []) {
      for (const file of earlier.files || []) {
        const entry = `${folder}/superseded/v${earlier.version_no}-${file.original_name}`;
        try {
          archive.file(storedPath(file.stored_name), { name: entry });
          manifest.push(entry);
        } catch {
          manifest.push(`${entry} — MISSING from storage`);
        }
      }
    }
  }

  const otherFiles = note.files.filter((f) => f.kind === 'other');
  for (const file of otherFiles) {
    const entry = `other/${file.original_name}`;
    try {
      archive.file(storedPath(file.stored_name), { name: entry });
      manifest.push(entry);
    } catch {
      manifest.push(`${entry} — MISSING from storage`);
    }
  }

  manifest.push('');
  manifest.push(`Generated ${new Date().toISOString()}`);

  archive.append(manifest.join('\n'), { name: 'CONTENTS.txt' });

  await audit(req, { noteId: note.id, action: 'package_generated', entity: 'note', entityId: note.id });

  await archive.finalize();
}));

export default router;

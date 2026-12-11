import express from 'express';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { one, many, query, tx } from '../db.js';
import { wrap, httpError, requireAuth, requireRole, audit, upload, storedPath } from '../middleware.js';
import { loadNote } from '../notes-repo.js';
import { extractFromFiles } from '../extract/index.js';
import { applyLearnedConfidence, getLatestExtractionLearningReport } from '../extraction-learning.js';
import { mergeExtractionCandidates, getStoredExtractionCandidate } from '../extraction-candidates.js';
import { assertNoteEditable } from '../workflow-permissions.js';
import { auditChange, auditListChange } from '../audit-changes.js';
import { num, round2, panFromGstin, stateCodeFromGstin, isValidGstin } from '../domain.js';

const router = express.Router();

router.use(requireAuth);

router.get('/extraction-learning/report', requireRole('admin'), wrap(async (req, res) => {
  res.json({ latest: await getLatestExtractionLearningReport() });
}));

async function requireNote(id) {
  const note = await loadNote(Number(id));
  if (!note) throw httpError(404, 'There is no note with that id.');
  return note;
}

function assertEditable(note, user) {
  assertNoteEditable(note, user);
}

/** Resolve a quotation vendor against SiteERP without creating a local master. */
async function resolveSiteErpVendor({ sourceId, name, gstin }) {
  if (sourceId) {
    return one('SELECT * FROM fdw_siteerp.vendors WHERE id::text=$1 AND is_active', [String(sourceId)]);
  }
  if (gstin && name) {
    return one(
      `SELECT * FROM fdw_siteerp.vendors
        WHERE is_active
          AND upper(regexp_replace(COALESCE(gst_no, tax_identifier, ''), '\\s', '', 'g'))=$1
          AND lower(btrim(name))=lower($2)
        ORDER BY id LIMIT 1`, [gstin, name.trim()]);
  }
  if (gstin) {
    const byGstin = await one(
      `SELECT * FROM fdw_siteerp.vendors
        WHERE is_active AND upper(regexp_replace(COALESCE(gst_no, tax_identifier, ''), '\\s', '', 'g'))=$1
        ORDER BY id LIMIT 1`, [gstin]);
    if (byGstin) return byGstin;
  }
  if (name) {
    return one('SELECT * FROM fdw_siteerp.vendors WHERE lower(btrim(name))=lower($1) AND is_active ORDER BY id LIMIT 1',
      [name.trim()]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Upload a quotation, with extraction
// ---------------------------------------------------------------------------

router.post('/notes/:id/quotations', upload.array('files', 12), wrap(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await requireNote(noteId);
  assertEditable(note, req.user);

  const body = req.body || {};
  const uploaded = req.files || [];

  let extraction = null;

  if (uploaded.length && body.extract !== 'false') {
    const buffers = await Promise.all(uploaded.map(async (file) => ({
      buffer: await fs.readFile(file.path),
      originalName: file.originalname,
      mimeType: file.mimetype,
    })));

    try {
      extraction = await extractFromFiles(buffers);
    } catch (error) {
      extraction = {
        ok: false, source: 'manual', method: 'manual', confidence: 0,
        fields: {}, items: [],
        warnings: [`Reading the attachment failed: ${error.message}. Enter the figures by hand.`],
        needsManualEntry: true,
      };
    }
    extraction = await applyLearnedConfidence(extraction);
  }

  const fields = extraction?.fields || {};

  // Anything typed by the person wins over anything read from the page.
  const requestedVendorName = body.vendor_name?.trim() || fields.vendor_name || null;
  const requestedGstin = (body.vendor_gstin || fields.vendor_gstin || '').toUpperCase().replace(/\s/g, '') || null;
  let vendor = null;
  if (body.vendor_source_id) {
    vendor = await resolveSiteErpVendor({ sourceId: body.vendor_source_id });
    if (!vendor) throw httpError(400, 'That SiteERP vendor is no longer available. You can still enter the vendor name manually.');
  } else if (body.vendor_name?.trim()) {
    vendor = await resolveSiteErpVendor({
      name: body.vendor_name.trim(),
      gstin: body.vendor_gstin?.trim() ? body.vendor_gstin.toUpperCase().replace(/\s/g, '') : null,
    });
  } else if (body.vendor_gstin?.trim()) {
    vendor = await resolveSiteErpVendor({ gstin: body.vendor_gstin.toUpperCase().replace(/\s/g, '') });
  } else if (fields.vendor_gstin) {
    // GSTIN is the stronger identity signal when the person leaves the vendor
    // selector blank; fall back to the PDF's name if SiteERP has no GSTIN match.
    vendor = await resolveSiteErpVendor({ gstin: String(fields.vendor_gstin).toUpperCase().replace(/\s/g, '') });
    if (!vendor && fields.vendor_name) vendor = await resolveSiteErpVendor({ name: fields.vendor_name.trim() });
  } else if (fields.vendor_name) {
    vendor = await resolveSiteErpVendor({ name: fields.vendor_name.trim() });
  }
  const vendorName = vendor?.name || requestedVendorName?.trim() || 'Vendor to be identified';
  const vendorSourceId = vendor ? String(vendor.id) : null;
  const vendorGstin = String(vendor?.gst_no || vendor?.tax_identifier || requestedGstin || '').toUpperCase().replace(/\s/g, '') || null;
  const vendorPan = String(vendor?.pan_no || body.vendor_pan || fields.vendor_pan || '').toUpperCase().replace(/\s/g, '')
    || (vendorGstin ? panFromGstin(vendorGstin) : null);

  const position = note.quotations.length + 1;

  const pick = (key, fallback = null) => {
    if (body[key] !== undefined && body[key] !== '') return body[key];
    if (fields[key] !== undefined && fields[key] !== null) return fields[key];
    return fallback;
  };

  const quotation = await tx(async () => {
    const created = await one(
      `INSERT INTO quotations
         (note_id, vendor_id, vendor_source_id, vendor_name, vendor_gstin, vendor_pan, vendor_city, position,
          quotation_ref, quotation_date, validity_days, delivery_days, delivery_text, delivery_basis,
          advance_percent, credit_days, retention_percent, retention_release_days, payment_terms_text,
          discount_amount, freight_amount, other_charges, gst_rate, quoted_basic, quoted_total,
          warranty_text, remarks, source, extraction_status, extraction_confidence,
          extraction_method, extraction_notes, extraction_raw, gst_treatment)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
               $25,$26,$27,$28,$29,$30,$31,$32,$33,$34)
       RETURNING *`,
      [noteId, null, vendorSourceId, vendorName, vendorGstin, vendorPan, body.vendor_city || fields.vendor_city || null, position,
        pick('quotation_ref'), pick('quotation_date'),
        pick('validity_days') === null ? null : num(pick('validity_days')),
        pick('delivery_days') === null ? null : num(pick('delivery_days')),
        pick('delivery_text'), pick('delivery_basis'),
        pick('advance_percent') === null ? null : num(pick('advance_percent')),
        pick('credit_days') === null ? null : num(pick('credit_days')),
        pick('retention_percent') === null ? null : num(pick('retention_percent')),
        pick('retention_release_days') === null ? null : Math.max(0, num(pick('retention_release_days'))),
        pick('payment_terms_text'),
        num(pick('discount_amount', 0), 0), num(pick('freight_amount', 0), 0),
        num(pick('other_charges', 0), 0),
        pick('gst_rate') === null ? null : num(pick('gst_rate')),
        pick('quoted_basic') === null ? null : num(pick('quoted_basic')),
        pick('quoted_total') === null ? null : num(pick('quoted_total')),
        pick('warranty_text'), pick('remarks'),
        extraction?.source || 'manual',
        extraction?.ok ? 'extracted' : 'none',
        extraction?.confidence ?? null,
        extraction?.method || null,
        extraction?.warnings?.length ? extraction.warnings.join('\n') : null,
        extraction ? JSON.stringify(mergeExtractionCandidates(null, extraction)) : null,
        ['included', 'exclusive', 'unknown'].includes(pick('gst_treatment')) ? pick('gst_treatment') : 'unknown'],
    );

    for (const [index, item] of (extraction?.items || []).entries()) {
      const quantity = num(item.quantity, 1);
      const rate = num(item.rate, 0);
      const amount = item.amount !== null && item.amount !== undefined
        ? round2(item.amount) : round2(quantity * rate);

      await query(
        `INSERT INTO quotation_items
           (quotation_id, line_no, line_key, description, quantity, unit, rate, amount, gst_rate, needs_review)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [created.id, item.line_no ?? index + 1, null, item.description,
          quantity, item.unit || 'Nos', rate, amount,
          item.gst_rate === null || item.gst_rate === undefined ? null : num(item.gst_rate),
          Boolean(item.needs_review)],
      );
    }

    for (const file of uploaded) {
      await query(
        `INSERT INTO quotation_files
           (quotation_id, note_id, kind, original_name, stored_name, mime_type, size_bytes, uploaded_by)
         VALUES ($1,$2,'quotation',$3,$4,$5,$6,$7)`,
        [created.id, noteId, file.originalname, path.basename(file.path),
          file.mimetype, file.size, req.user.id],
      );
    }

    return created;
  });

  await audit(req, {
    noteId, action: 'quotation_added', entity: 'quotation', entityId: quotation.id,
    detail: { changes: [auditChange('quotation added', null, {
      vendor: vendorName, source: extraction?.source || 'manual', method: extraction?.method || null,
      quotation_ref: fields.quotation_ref || null, quoted_basic: fields.quoted_basic ?? null,
      quoted_total: fields.quoted_total ?? null, lines: extraction?.items || [],
    })].filter(Boolean) },
  });

  res.status(201).json({
    note: await loadNote(noteId),
    quotation_id: quotation.id,
    extraction: extraction
      ? {
        method: extraction.method,
        confidence: extraction.confidence,
        warnings: extraction.warnings,
        needsManualEntry: extraction.needsManualEntry,
        itemCount: extraction.items?.length || 0,
      }
      : null,
  });
}));

/**
 * A revised offer from the same vendor.
 *
 * The earlier version is kept and marked superseded rather than overwritten:
 * only the newest version is compared, but the chain is printed in the
 * annexure, which is what shows the approver that the price was negotiated.
 *
 * Where the revision carries no readable lines — a price change agreed over
 * the phone, say — the previous version's lines are copied across as a
 * starting point and flagged for checking, so nothing has to be retyped.
 */
router.post('/quotations/:id/revise', upload.array('files', 12), wrap(async (req, res) => {
  const previousId = Number(req.params.id);
  const previous = await one('SELECT * FROM quotations WHERE id = $1', [previousId]);
  if (!previous) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(previous.note_id);
  assertEditable(note, req.user);

  if (previous.is_superseded) {
    throw httpError(409, 'That version has already been replaced. Revise the current version instead.');
  }

  const body = req.body || {};
  const uploaded = req.files || [];
  let extraction = null;

  if (uploaded.length && body.extract !== 'false') {
    const buffers = await Promise.all(uploaded.map(async (file) => ({
      buffer: await fs.readFile(file.path),
      originalName: file.originalname,
      mimeType: file.mimetype,
    })));
    try {
      extraction = await extractFromFiles(buffers);
    } catch (error) {
      extraction = {
        ok: false, source: 'manual', method: 'manual', confidence: 0,
        fields: {}, items: [],
        warnings: [`Reading the attachment failed: ${error.message}. Enter the figures by hand.`],
        needsManualEntry: true,
      };
    }
  }

  const fields = extraction?.fields || {};
  const pick = (key, fallback = null) => {
    if (body[key] !== undefined && body[key] !== '') return body[key];
    if (fields[key] !== undefined && fields[key] !== null) return fields[key];
    return fallback;
  };

  const previousItems = await many(
    'SELECT * FROM quotation_items WHERE quotation_id = $1 ORDER BY line_no, id',
    [previousId],
  );

  // Lines copied from the previous version are last version's prices sitting
  // in a new version. That is exactly the situation the review gate exists
  // for, so the revision counts as unconfirmed until someone has been through
  // it — otherwise a note could go up claiming a requote at an unchanged price.
  const carriedOver = !extraction?.items?.length && previousItems.length > 0;
  const extractionStatus = (extraction || carriedOver) ? 'extracted' : 'none';

  const revision = await tx(async () => {
    // The vendor's identity carries over; only the commercial terms move.
    const created = await one(
      `INSERT INTO quotations
         (note_id, vendor_id, vendor_source_id, vendor_name, vendor_gstin, vendor_pan, vendor_city, position,
          quotation_ref, quotation_date, validity_days, delivery_days, delivery_text, delivery_basis,
          advance_percent, credit_days, retention_percent, retention_release_days, payment_terms_text,
          discount_amount, freight_amount, other_charges, gst_rate, quoted_basic, quoted_total,
          warranty_text, remarks, source, extraction_status, extraction_confidence,
          extraction_method, extraction_notes, extraction_raw,
          version_no, supersedes_id, revision_note, received_on, gst_treatment)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
               $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38)
       RETURNING *`,
      [previous.note_id, previous.vendor_id, previous.vendor_source_id,
        body.vendor_name?.trim() || previous.vendor_name,
        previous.vendor_gstin, previous.vendor_pan, previous.vendor_city, previous.position,
        pick('quotation_ref', previous.quotation_ref),
        pick('quotation_date'),
        pick('validity_days') === null ? previous.validity_days : num(pick('validity_days')),
        pick('delivery_days') === null ? previous.delivery_days : num(pick('delivery_days')),
        pick('delivery_text', previous.delivery_text),
        pick('delivery_basis', previous.delivery_basis),
        pick('advance_percent') === null ? previous.advance_percent : num(pick('advance_percent')),
        pick('credit_days') === null ? previous.credit_days : num(pick('credit_days')),
        pick('retention_percent') === null ? previous.retention_percent : num(pick('retention_percent')),
        pick('retention_release_days') === null ? previous.retention_release_days : Math.max(0, num(pick('retention_release_days'))),
        pick('payment_terms_text', previous.payment_terms_text),
        body.discount_amount !== undefined ? num(body.discount_amount, 0) : previous.discount_amount,
        body.freight_amount !== undefined ? num(body.freight_amount, 0) : previous.freight_amount,
        body.other_charges !== undefined ? num(body.other_charges, 0) : previous.other_charges,
        pick('gst_rate') === null ? previous.gst_rate : num(pick('gst_rate')),
        pick('quoted_basic') === null ? null : num(pick('quoted_basic')),
        pick('quoted_total') === null ? null : num(pick('quoted_total')),
        pick('warranty_text', previous.warranty_text),
        body.remarks || null,
        extraction?.source || 'manual',
        extractionStatus,
        extraction?.confidence ?? null,
        extraction?.method || null,
        extraction?.warnings?.length
          ? extraction.warnings.join('\n')
          : (carriedOver ? 'The lines were copied from the previous version. Check every price against the revised offer before confirming.' : null),
        extraction ? JSON.stringify(mergeExtractionCandidates(null, extraction)) : null,
        (previous.version_no || 1) + 1, previousId,
        body.revision_note?.trim() || null,
        body.received_on || null,
        ['included', 'exclusive', 'unknown'].includes(pick('gst_treatment')) ? pick('gst_treatment') : previous.gst_treatment || 'unknown'],
    );

    const sourceItems = (extraction?.items?.length ? extraction.items : previousItems);

    for (const [index, item] of sourceItems.entries()) {
      const quantity = num(item.quantity, 1);
      const rate = num(item.rate, 0);
      const amount = item.amount !== null && item.amount !== undefined
        ? round2(item.amount) : round2(quantity * rate);

      await query(
        `INSERT INTO quotation_items
           (quotation_id, line_no, line_key, description, specification, part_no, hsn_sac,
            quantity, unit, rate, amount, gst_rate, is_optional, not_quoted, needs_review)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [created.id, item.line_no ?? index + 1, item.line_key || null, item.description,
          item.specification || null, item.part_no || null, item.hsn_sac || null,
          quantity, item.unit || 'Nos', rate, amount, item.gst_rate ?? null,
          Boolean(item.is_optional), Boolean(item.not_quoted),
          // Lines carried over from the previous version are last version's
          // prices until someone says otherwise.
          carriedOver ? true : Boolean(item.needs_review)],
      );
    }

    for (const file of uploaded) {
      await query(
        `INSERT INTO quotation_files
           (quotation_id, note_id, kind, original_name, stored_name, mime_type, size_bytes, uploaded_by)
         VALUES ($1,$2,'quotation',$3,$4,$5,$6,$7)`,
        [created.id, previous.note_id, file.originalname, path.basename(file.path),
          file.mimetype, file.size, req.user.id],
      );
    }

    await query(
      'UPDATE quotations SET is_superseded = TRUE, updated_at = now() WHERE id = $1',
      [previousId],
    );

    // A selected vendor stays selected across a revision — it is the same
    // offer, at a new price.
    await query(
      'UPDATE approval_notes SET selected_quotation_id = $1, updated_at = now() WHERE id = $2 AND selected_quotation_id = $3',
      [created.id, previous.note_id, previousId],
    );

    return { created };
  });

  await audit(req, {
    noteId: previous.note_id, action: 'quotation_revised', entity: 'quotation', entityId: revision.created.id,
    detail: { changes: [auditChange('quotation revision',
      { version: previous.version_no || 1, reference: previous.quotation_ref, quoted_basic: previous.quoted_basic, quoted_total: previous.quoted_total },
      { version: revision.created.version_no, reference: revision.created.quotation_ref,
        quoted_basic: revision.created.quoted_basic, quoted_total: revision.created.quoted_total })].filter(Boolean) },
  });

  res.status(201).json({
    note: await loadNote(previous.note_id),
    quotation_id: revision.created.id,
    version_no: revision.created.version_no,
    items_carried_over: carriedOver,
    extraction: extraction
      ? {
        method: extraction.method,
        confidence: extraction.confidence,
        warnings: extraction.warnings,
        itemCount: extraction.items?.length || 0,
      }
      : null,
  });
}));

/** Every version of an offer, newest first. */
router.get('/quotations/:id/versions', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const quotation = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!quotation) throw httpError(404, 'There is no quotation with that id.');

  const chain = await many(
    `WITH RECURSIVE earlier AS (
       SELECT * FROM quotations WHERE id = $1
       UNION ALL
       SELECT q.* FROM quotations q JOIN earlier e ON q.id = e.supersedes_id
     )
     SELECT * FROM earlier ORDER BY version_no DESC`,
    [id],
  );

  res.json({ versions: chain });
}));

/** Runs extraction again, optionally in a different mode. */
router.post('/quotations/:id/reextract', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const quotation = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!quotation) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(quotation.note_id);
  assertEditable(note, req.user);

  const previewOnly = req.body?.preview === true;
  let extraction;
  if (req.body?.candidate_id) {
    const candidate = getStoredExtractionCandidate(quotation.extraction_raw, req.body.candidate_id);
    if (!candidate) throw httpError(410, 'That reading has expired. Run the reader again to create a fresh preview.');
    extraction = { ...candidate, ok: true };
  } else {
    const files = await many('SELECT * FROM quotation_files WHERE quotation_id = $1', [id]);
    if (!files.length) throw httpError(400, 'There is no attachment on this quotation to read.');

    const buffers = [];
    for (const file of files) {
      try {
        buffers.push({
          buffer: await fs.readFile(storedPath(file.stored_name)),
          originalName: file.original_name,
          mimeType: file.mime_type,
        });
      } catch {
        // A missing file on disk should not stop the others.
      }
    }
    if (!buffers.length) throw httpError(400, 'The attached files could not be read from disk.');

    try {
      extraction = await extractFromFiles(buffers, { mode: req.body?.mode || undefined });
    } catch (error) {
      throw httpError(422, `The attachment could not be read. The saved quotation was left unchanged. ${error.message}`);
    }
    if (!extraction.ok) {
      throw httpError(422, `${extraction.warnings?.[0] || 'The attachment could not be read.'} The saved quotation was left unchanged.`);
    }
    extraction = await applyLearnedConfidence(extraction);
  }

  const candidates = [];
  for (const candidate of (extraction.candidates || [])) {
    const adjusted = candidate.source === extraction.source
      ? extraction
      : await applyLearnedConfidence({ ...candidate, ok: true });
    candidates.push(adjusted);
  }
  const archive = mergeExtractionCandidates(quotation.extraction_raw, { ...extraction, candidates });
  if (previewOnly) {
    await query('UPDATE quotations SET extraction_raw = $1, updated_at = now() WHERE id = $2', [JSON.stringify(archive), id]);
    const candidate = archive.candidates.find((item) => item.source === extraction.source);
    await audit(req, { noteId: quotation.note_id, action: 'quotation_extraction_previewed', entity: 'quotation', entityId: id });
    return res.json({ candidate, candidates: archive.candidates });
  }

  const savedQuotation = note.quotations.find((item) => item.id === id);
  const selectedFields = ['vendor_name', 'vendor_city', 'vendor_gstin', 'vendor_pan', 'quotation_ref',
    'quotation_date', 'validity_days', 'delivery_days', 'delivery_text', 'delivery_basis', 'advance_percent',
    'credit_days', 'retention_percent', 'payment_terms_text', 'gst_rate', 'quoted_basic', 'quoted_total'];
  const extractionChanges = selectedFields.map((field) => auditChange(field,
    savedQuotation?.[field], req.body?.candidate_id ? (extraction.fields?.[field] ?? null)
      : (extraction.fields?.[field] ?? savedQuotation?.[field] ?? null))).filter(Boolean);
  const oldQuotedItems = (savedQuotation?.items || []).map(({ line_no, description, hsn_sac, quantity, unit, rate, amount, gst_rate }) =>
    ({ line_no, description, hsn_sac, quantity, unit, rate, amount, gst_rate }));
  const newQuotedItems = (extraction.items || []).map(({ line_no, description, hsn_sac, quantity, unit, rate, amount, gst_rate }, index) =>
    ({ line_no: line_no ?? index + 1, description, hsn_sac: hsn_sac || null, quantity: num(quantity, 1),
      unit: unit || 'Nos', rate: num(rate, 0), amount: amount == null ? null : round2(amount), gst_rate: gst_rate ?? null }));
  const lineChange = auditListChange('quotation lines', oldQuotedItems, newQuotedItems);
  if (lineChange) extractionChanges.push(lineChange);

  await tx(async () => {
    if (req.body?.replace_items !== false && (extraction.items?.length || req.body?.candidate_id)) {
      await query('DELETE FROM quotation_items WHERE quotation_id = $1', [id]);
      for (const [index, item] of (extraction.items || []).entries()) {
        const quantity = num(item.quantity, 1);
        const rate = num(item.rate, 0);
        await query(
          `INSERT INTO quotation_items (quotation_id, line_no, description, quantity, unit, rate, amount, gst_rate, needs_review)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, item.line_no ?? index + 1, item.description, quantity, item.unit || 'Nos',
            rate, item.amount === null || item.amount === undefined ? null : round2(item.amount),
            item.gst_rate === null || item.gst_rate === undefined ? null : num(item.gst_rate),
            Boolean(item.needs_review)],
        );
      }
    }

    await query(
      `UPDATE quotations SET
         vendor_name = CASE WHEN vendor_source_id IS NULL THEN CASE WHEN $25 THEN $1 ELSE COALESCE($1, vendor_name) END ELSE vendor_name END,
         vendor_gstin = CASE WHEN vendor_source_id IS NULL THEN CASE WHEN $25 THEN $2 ELSE COALESCE($2, vendor_gstin) END ELSE vendor_gstin END,
         vendor_pan = CASE WHEN vendor_source_id IS NULL THEN CASE WHEN $25 THEN $3 ELSE COALESCE($3, vendor_pan) END ELSE vendor_pan END,
         vendor_city = CASE WHEN $25 THEN $24 ELSE COALESCE($24, vendor_city) END,
         quotation_ref = CASE WHEN $25 THEN $4 ELSE COALESCE($4, quotation_ref) END,
         quotation_date = CASE WHEN $25 THEN $5 ELSE COALESCE($5, quotation_date) END,
         validity_days = CASE WHEN $25 THEN $6 ELSE COALESCE($6, validity_days) END,
         delivery_days = CASE WHEN $25 THEN $7 ELSE COALESCE($7, delivery_days) END,
         delivery_text = CASE WHEN $25 THEN $8 ELSE COALESCE($8, delivery_text) END,
         delivery_basis = CASE WHEN $25 THEN $9 ELSE COALESCE($9, delivery_basis) END,
         advance_percent = CASE WHEN $25 THEN $10 ELSE COALESCE($10, advance_percent) END,
         credit_days = CASE WHEN $25 THEN $11 ELSE COALESCE($11, credit_days) END,
         retention_percent = CASE WHEN $25 THEN $12 ELSE COALESCE($12, retention_percent) END,
         payment_terms_text = CASE WHEN $25 THEN $13 ELSE COALESCE($13, payment_terms_text) END,
         gst_rate = CASE WHEN $25 THEN $14 ELSE COALESCE($14, gst_rate) END,
         quoted_basic = CASE WHEN $25 THEN $15 ELSE COALESCE($15, quoted_basic) END,
         quoted_total = CASE WHEN $25 THEN $16 ELSE COALESCE($16, quoted_total) END,
         gst_treatment = CASE WHEN $25 THEN COALESCE($23, 'unknown') ELSE COALESCE($23, gst_treatment) END,
         source = $17, extraction_status = 'extracted', extraction_confidence = $18,
         extraction_method = $19, extraction_notes = $20, extraction_raw = $21,
         reviewed_by = NULL, reviewed_at = NULL, updated_at = now()
       WHERE id = $22`,
      [extraction.fields?.vendor_name || null, extraction.fields?.vendor_gstin || null,
        extraction.fields?.vendor_pan || null, extraction.fields?.quotation_ref || null,
        extraction.fields?.quotation_date || null, extraction.fields?.validity_days ?? null,
        extraction.fields?.delivery_days ?? null, extraction.fields?.delivery_text || null,
        extraction.fields?.delivery_basis || null, extraction.fields?.advance_percent ?? null,
        extraction.fields?.credit_days ?? null, extraction.fields?.retention_percent ?? null,
        extraction.fields?.payment_terms_text || null, extraction.fields?.gst_rate ?? null,
        extraction.fields?.quoted_basic ?? null, extraction.fields?.quoted_total ?? null,
        extraction.source, extraction.confidence, extraction.method,
        extraction.warnings?.join('\n') || null,
        JSON.stringify(mergeExtractionCandidates(quotation.extraction_raw, { ...extraction, candidates })),
        id,
        ['included', 'exclusive', 'unknown'].includes(extraction.fields?.gst_treatment) ? extraction.fields.gst_treatment : null,
        extraction.fields?.vendor_city || null, Boolean(req.body?.candidate_id)],
    );
  });

  await audit(req, { noteId: quotation.note_id, action: 'quotation_reextracted', entity: 'quotation', entityId: id,
    detail: { changes: extractionChanges } });

  res.json({
    note: await loadNote(quotation.note_id),
    extraction: {
      method: extraction.method, confidence: extraction.confidence,
      warnings: extraction.warnings, fields: extraction.fields,
    },
  });
}));

/** Edits the header fields of a quotation. */
router.patch('/quotations/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!existing) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(existing.note_id);
  assertEditable(note, req.user);

  const b = req.body || {};
  const fields = [];
  const values = [];
  const changes = [];
  const set = (column, value) => {
    const change = auditChange(column, existing[column], value);
    if (change) changes.push(change);
    values.push(value); fields.push(`${column} = $${values.length}`);
  };

  const submittedName = b.vendor_name === undefined ? existing.vendor_name : String(b.vendor_name || '').trim();
  const nameUnchanged = submittedName === existing.vendor_name;
  const requestedGstin = String(b.vendor_gstin || (nameUnchanged ? existing.vendor_gstin : '') || '')
    .toUpperCase().replace(/\s/g, '') || null;
  const sourceId = String(b.vendor_source_id || '').trim();
  let linkedVendor = null;
  if (sourceId) {
    linkedVendor = await resolveSiteErpVendor({ sourceId });
    if (!linkedVendor) throw httpError(400, 'That SiteERP vendor is no longer available. You can still enter the vendor name manually.');
  } else if (existing.vendor_source_id && nameUnchanged) {
    linkedVendor = await resolveSiteErpVendor({ sourceId: existing.vendor_source_id });
  } else if (submittedName) {
    linkedVendor = await resolveSiteErpVendor({ name: submittedName, gstin: requestedGstin });
  }

  const textFields = ['vendor_name', 'vendor_city', 'quotation_ref', 'quotation_date', 'delivery_text',
    'delivery_basis', 'payment_terms_text', 'warranty_text', 'remarks', 'exclusion_reason'];
  const numberFields = ['validity_days', 'delivery_days', 'advance_percent', 'credit_days',
    'retention_percent', 'retention_release_days', 'discount_amount', 'freight_amount', 'other_charges',
    'gst_rate', 'quoted_basic', 'quoted_total'];

  for (const key of textFields.filter((field) => field !== 'vendor_name')) {
    if (b[key] !== undefined) set(key, b[key] === '' ? null : b[key]);
  }
  for (const key of numberFields) {
    if (b[key] !== undefined) {
      const value = b[key] === '' || b[key] === null ? null : num(b[key]);
      set(key, key === 'retention_release_days' && value !== null ? Math.max(0, value) : value);
    }
  }
  if (b.gst_treatment !== undefined) {
    if (!['included', 'exclusive', 'unknown'].includes(b.gst_treatment)) {
      throw httpError(400, 'GST treatment must be included, exclusive or unclear.');
    }
    set('gst_treatment', b.gst_treatment);
  }

  if (b.vendor_name !== undefined || b.vendor_source_id !== undefined) {
    set('vendor_source_id', linkedVendor ? String(linkedVendor.id) : null);
    set('vendor_id', null);
    set('vendor_name', linkedVendor?.name || submittedName || null);
    if (!linkedVendor) set('vendor_gstin', requestedGstin);
    else set('vendor_gstin', String(linkedVendor.gst_no || linkedVendor.tax_identifier || '').toUpperCase().replace(/\s/g, '') || null);
    if (!linkedVendor) {
      const pan = b.vendor_pan || (requestedGstin ? panFromGstin(requestedGstin) : null);
      set('vendor_pan', pan ? String(pan).toUpperCase().replace(/\s/g, '') : null);
    } else {
      set('vendor_pan', String(linkedVendor.pan_no || '').toUpperCase().replace(/\s/g, '')
        || panFromGstin(linkedVendor.gst_no || linkedVendor.tax_identifier || '') || null);
    }
  } else {
    if (b.vendor_gstin !== undefined) {
      const gstin = b.vendor_gstin ? String(b.vendor_gstin).toUpperCase().replace(/\s/g, '') : null;
      set('vendor_gstin', gstin);
      if (b.vendor_pan === undefined && gstin) set('vendor_pan', panFromGstin(gstin));
    }
    if (b.vendor_pan !== undefined) {
      set('vendor_pan', b.vendor_pan ? String(b.vendor_pan).toUpperCase().replace(/\s/g, '') : null);
    }
  }
  if (b.is_excluded !== undefined) set('is_excluded', Boolean(b.is_excluded));
  if (b.vendor_id !== undefined) set('vendor_id', b.vendor_id ? Number(b.vendor_id) : null);

  if (!fields.length) throw httpError(400, 'There is nothing to change.');

  // Any saved edit to machine-read figures invalidates the earlier review.
  // The person must confirm the revised values again before submission.
  if (existing.extraction_status === 'reviewed' && existing.source !== 'manual') {
    set('extraction_status', 'extracted');
    set('reviewed_by', null);
    set('reviewed_at', null);
  }

  values.push(id);
  await query(`UPDATE quotations SET ${fields.join(', ')}, updated_at = now() WHERE id = $${values.length}`, values);

  const warnings = [];
  // Vendor master matching is optional; a name from the quotation is enough
  // to continue. The ERP list is a convenience and possible writeback source.
  if (b.vendor_gstin && !isValidGstin(String(b.vendor_gstin).toUpperCase().replace(/\s/g, ''))) {
    warnings.push('That GSTIN does not pass the check digit. Confirm it on the GST portal.');
  }

  await audit(req, { noteId: existing.note_id, action: 'quotation_updated', entity: 'quotation', entityId: id,
    detail: { changes } });
  res.json({ note: await loadNote(existing.note_id), warnings });
}));

/** Replaces the quoted lines — the manual correction the user asked for. */
router.put('/quotations/:id/items', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const quotation = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!quotation) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(quotation.note_id);
  assertEditable(note, req.user);

  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const existingQuote = note.quotations.find((item) => item.id === id);
  const oldItems = (existingQuote?.items || []).map(({ line_no, description, specification, part_no, hsn_sac,
    quantity, unit, rate, amount, gst_rate, is_optional, not_quoted, remarks }) => ({ line_no, description,
    specification, part_no, hsn_sac, quantity, unit, rate, amount, gst_rate, is_optional, not_quoted, remarks }));
  const newItems = items.filter((item) => item.description?.trim()).map((item, index) => ({
    line_no: item.line_no ?? index + 1, description: item.description.trim(), specification: item.specification || null,
    part_no: item.part_no || null, hsn_sac: item.hsn_sac || null, quantity: num(item.quantity, 1),
    unit: item.unit || 'Nos', rate: num(item.rate, 0), amount: item.amount !== undefined && item.amount !== null && item.amount !== ''
      ? round2(item.amount) : round2(num(item.quantity, 1) * num(item.rate, 0)),
    gst_rate: item.gst_rate === '' || item.gst_rate === undefined ? null : num(item.gst_rate),
    is_optional: Boolean(item.is_optional), not_quoted: Boolean(item.not_quoted), remarks: item.remarks || null,
  }));

  await tx(async () => {
    await query('DELETE FROM quotation_items WHERE quotation_id = $1', [id]);
    for (const [index, item] of items.entries()) {
      if (!item.description?.trim()) continue;
      const quantity = num(item.quantity, 1);
      const rate = num(item.rate, 0);
      const amount = item.amount !== undefined && item.amount !== null && item.amount !== ''
        ? round2(item.amount) : round2(quantity * rate);

      await query(
        `INSERT INTO quotation_items
           (quotation_id, line_no, line_key, description, specification, part_no, hsn_sac,
            quantity, unit, rate, amount, gst_rate, is_optional, not_quoted, needs_review, remarks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [id, item.line_no ?? index + 1, item.line_key || null, item.description.trim(),
          item.specification || null, item.part_no || null, item.hsn_sac || null,
          quantity, item.unit || 'Nos', rate, amount,
          item.gst_rate === '' || item.gst_rate === undefined ? null : num(item.gst_rate),
          Boolean(item.is_optional), Boolean(item.not_quoted), Boolean(item.needs_review),
          item.remarks || null],
      );
    }

    // Editing a machine-read schedule means the old confirmation no longer
    // covers the saved lines. Hand-entered quotations remain hand-entered.
    await query(
      `UPDATE quotations SET
         extraction_status = CASE WHEN source = 'manual' THEN extraction_status ELSE 'extracted' END,
         reviewed_by = CASE WHEN source = 'manual' THEN reviewed_by ELSE NULL END,
         reviewed_at = CASE WHEN source = 'manual' THEN reviewed_at ELSE NULL END,
         updated_at = now()
       WHERE id = $1`,
      [id],
    );
  });

  await audit(req, { noteId: quotation.note_id, action: 'quotation_items_updated', entity: 'quotation', entityId: id,
    detail: { changes: [auditListChange('quotation lines', oldItems, newItems)].filter(Boolean) } });
  res.json({ note: await loadNote(quotation.note_id) });
}));

/**
 * The review gate. Until this is done the note cannot be submitted, because
 * the figures are only what a machine thought it saw.
 */
router.post('/quotations/:id/confirm', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const quotation = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!quotation) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(quotation.note_id);
  assertEditable(note, req.user);

  if (!quotation.vendor_name?.trim()) {
    throw httpError(400, 'The vendor name is empty. Fill it in before confirming.');
  }
  const items = await many('SELECT * FROM quotation_items WHERE quotation_id = $1', [id]);
  const lineItemsTotal = round2(items.filter((i) => !i.not_quoted).reduce((s, i) => s + num(i.amount, 0), 0));

  if (!items.length && (quotation.quoted_basic === null || quotation.quoted_basic === undefined)
      && (quotation.quoted_total === null || quotation.quoted_total === undefined)) {
    throw httpError(400, 'Enter line items, the quoted basic value, or the quoted total before confirming.');
  }

  await tx(async () => {
  // Capture the machine proposal alongside the values the reviewer accepted.
  // These examples feed correction reports and bounded confidence calibration.
  if (quotation.extraction_raw && quotation.source !== 'manual') {
    const extracted = quotation.extraction_raw;
    const proposedFields = extracted.fields || {};
    const acceptedFields = {
      vendor_name: quotation.vendor_name, vendor_city: quotation.vendor_city, vendor_gstin: quotation.vendor_gstin,
      vendor_pan: quotation.vendor_pan, quotation_ref: quotation.quotation_ref,
      quotation_date: quotation.quotation_date, validity_days: quotation.validity_days,
      delivery_days: quotation.delivery_days, delivery_text: quotation.delivery_text,
      delivery_basis: quotation.delivery_basis, advance_percent: quotation.advance_percent,
      credit_days: quotation.credit_days, retention_percent: quotation.retention_percent,
      retention_release_days: quotation.retention_release_days,
      payment_terms_text: quotation.payment_terms_text, gst_rate: quotation.gst_rate,
      discount_amount: quotation.discount_amount, freight_amount: quotation.freight_amount,
      other_charges: quotation.other_charges, gst_treatment: quotation.gst_treatment, warranty_text: quotation.warranty_text,
      quoted_basic: quotation.quoted_basic, quoted_total: quotation.quoted_total,
    };
    const numericFields = new Set(['validity_days', 'delivery_days', 'advance_percent', 'credit_days',
      'retention_percent', 'retention_release_days', 'gst_rate', 'discount_amount', 'freight_amount',
      'other_charges', 'quoted_basic', 'quoted_total']);
    const defaultsToZero = new Set(['discount_amount', 'freight_amount', 'other_charges']);
    const linkedVendorFields = new Set(['vendor_name', 'vendor_gstin', 'vendor_pan']);
    const changedFields = Object.keys(acceptedFields).filter((key) => {
      if (!Object.prototype.hasOwnProperty.call(proposedFields, key)) return false;
      if (quotation.vendor_source_id && linkedVendorFields.has(key)) return false;
      const a = proposedFields[key] ?? (defaultsToZero.has(key) ? 0 : null);
      const b = acceptedFields[key] ?? null;
      if (numericFields.has(key) && a !== null && b !== null && Number.isFinite(Number(a)) && Number.isFinite(Number(b))) {
        return Number(a) !== Number(b);
      }
      return String(a ?? '').trim() !== String(b ?? '').trim();
    });
    const normalizeFeedbackItems = (rows) => rows.map(({ description, specification, part_no, hsn_sac, quantity, unit, rate, amount, gst_rate, is_optional, not_quoted }) => ({
      description: String(description || '').trim(), specification: String(specification || '').trim(),
      part_no: String(part_no || '').trim(), hsn_sac: String(hsn_sac || '').trim(),
      quantity: Number(quantity ?? 1), unit: String(unit || 'Nos').trim(),
      rate: Number(rate ?? 0), amount: amount === null || amount === undefined || amount === '' ? null : Number(amount),
      gst_rate: gst_rate === null || gst_rate === undefined || gst_rate === '' ? null : Number(gst_rate),
      is_optional: Boolean(is_optional), not_quoted: Boolean(not_quoted),
    }));
    const proposedItems = normalizeFeedbackItems(extracted.items || []);
    const acceptedItems = normalizeFeedbackItems(items);
    if (JSON.stringify(proposedItems) !== JSON.stringify(acceptedItems)) changedFields.push('items');
    const extractionMethod = quotation.extraction_method || quotation.source;
    const extractionFingerprint = createHash('sha256')
      .update(JSON.stringify({ method: extractionMethod, source: quotation.source, fields: proposedFields, items: proposedItems }))
      .digest('hex');
    await query(
      `INSERT INTO quotation_extraction_feedback
        (quotation_id, extraction_method, extraction_source, extraction_confidence, extraction_fingerprint, extracted, corrected, changed_fields)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (quotation_id, extraction_fingerprint) DO UPDATE SET
         extraction_confidence=EXCLUDED.extraction_confidence,
         corrected=EXCLUDED.corrected, changed_fields=EXCLUDED.changed_fields, captured_at=now()`,
      [id, extractionMethod, quotation.source, quotation.extraction_confidence, extractionFingerprint,
        JSON.stringify({ fields: proposedFields, items: proposedItems }),
        JSON.stringify({ fields: acceptedFields, items: acceptedItems }), changedFields],
    );
  }

  await query(
    `UPDATE quotations
        SET extraction_status = 'reviewed', reviewed_by = $1, reviewed_at = now(), updated_at = now()
      WHERE id = $2`,
    [req.user.id, id],
  );

  await query('UPDATE quotation_items SET needs_review = FALSE WHERE quotation_id = $1', [id]);
  });

  await audit(req, {
    noteId: quotation.note_id, action: 'quotation_confirmed', entity: 'quotation', entityId: id,
    detail: { vendor: quotation.vendor_name, line_items_total: lineItemsTotal, quoted_basic: quotation.quoted_basic },
  });

  res.json({ note: await loadNote(quotation.note_id) });
}));

router.delete('/quotations/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const quotation = await one('SELECT * FROM quotations WHERE id = $1', [id]);
  if (!quotation) throw httpError(404, 'There is no quotation with that id.');

  const note = await requireNote(quotation.note_id);
  assertEditable(note, req.user);
  const deletedQuotation = note.quotations.find((item) => item.id === id);

  const files = await many('SELECT stored_name FROM quotation_files WHERE quotation_id = $1', [id]);

  await tx(async () => {
    // Deleting the newest version brings the one it replaced back into play,
    // rather than dropping the vendor out of the comparison altogether.
    if (quotation.supersedes_id) {
      await query(
        'UPDATE quotations SET is_superseded = FALSE, updated_at = now() WHERE id = $1',
        [quotation.supersedes_id],
      );
      await query(
        `UPDATE approval_notes SET selected_quotation_id = $1, updated_at = now()
          WHERE id = $2 AND selected_quotation_id = $3`,
        [quotation.supersedes_id, quotation.note_id, id],
      );
    }

    // Any later version now points at a row that is about to vanish; the FK is
    // ON DELETE SET NULL, so it would silently become a chain head. Re-link it
    // to this row's own predecessor so the history stays joined up.
    await query(
      'UPDATE quotations SET supersedes_id = $1 WHERE supersedes_id = $2',
      [quotation.supersedes_id || null, id],
    );

    await query('DELETE FROM quotations WHERE id = $1', [id]);
  });

  for (const file of files) {
    try { await fs.unlink(storedPath(file.stored_name)); } catch { /* already gone */ }
  }

  await audit(req, {
    noteId: quotation.note_id, action: 'quotation_deleted', entity: 'quotation', entityId: id,
    detail: { changes: [auditChange('quotation removed', {
      vendor: deletedQuotation?.vendor_name || quotation.vendor_name,
      quotation_ref: deletedQuotation?.quotation_ref || quotation.quotation_ref,
      version: quotation.version_no, lines: deletedQuotation?.items || [],
    }, null)].filter(Boolean) },
  });
  res.json({ note: await loadNote(quotation.note_id) });
}));

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Attaches further files to a note or a quotation (requisition scans etc). */
router.post('/notes/:id/files', upload.array('files', 12), wrap(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await requireNote(noteId);
  assertEditable(note, req.user);

  const kind = ['quotation', 'requisition', 'other'].includes(req.body?.kind) ? req.body.kind : 'other';
  const quotationId = req.body?.quotation_id ? Number(req.body.quotation_id) : null;

  for (const file of req.files || []) {
    await query(
      `INSERT INTO quotation_files
         (quotation_id, note_id, kind, original_name, stored_name, mime_type, size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [quotationId, noteId, kind, file.originalname, path.basename(file.path),
        file.mimetype, file.size, req.user.id],
    );
  }

  await audit(req, { noteId, action: 'files_uploaded', entity: 'note', entityId: noteId, detail: { kind, count: (req.files || []).length } });
  res.status(201).json({ note: await loadNote(noteId) });
}));

router.get('/files/:id', wrap(async (req, res) => {
  const file = await one('SELECT * FROM quotation_files WHERE id = $1', [Number(req.params.id)]);
  if (!file) throw httpError(404, 'There is no file with that id.');

  const full = storedPath(file.stored_name);
  res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition',
    `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(file.original_name)}"`);
  res.sendFile(full);
}));

router.delete('/files/:id', wrap(async (req, res) => {
  const file = await one('SELECT * FROM quotation_files WHERE id = $1', [Number(req.params.id)]);
  if (!file) throw httpError(404, 'There is no file with that id.');

  const note = await requireNote(file.note_id);
  assertEditable(note, req.user);

  await query('DELETE FROM quotation_files WHERE id = $1', [file.id]);
  try { await fs.unlink(storedPath(file.stored_name)); } catch { /* already gone */ }

  res.json({ note: await loadNote(file.note_id) });
}));

export default router;

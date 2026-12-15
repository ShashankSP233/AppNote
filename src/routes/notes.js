import express from 'express';
import fs from 'node:fs/promises';
import { one, many, query, tx } from '../db.js';
import { wrap, httpError, requireAuth, audit, storedPath } from '../middleware.js';
import { loadNote, listNotes, allocateNoteNumber, assessAccountsReadiness } from '../notes-repo.js';
import { round2, num } from '../domain.js';
import { CRITERION_CATEGORIES } from '../comparison.js';
import { assertNoteEditable, activeWorkflowStages, userHasOpenWorkflowStep, stepOpenTo } from '../workflow-permissions.js';
import { auditChange, auditListChange } from '../audit-changes.js';
import { listPaymentNotes } from '../paynotes-repo.js';
import { NOTE_READY_STATUS } from './integrations.js';
import {
  queueNoteLinked, queueNoteUnlinked, queueStageApproved, queueSetback, queueCompleted, kickReqflow,
} from '../integrations/reqflow-writeback.js';

const router = express.Router();

router.use(requireAuth);

// The sequence of stages, and which role owns each one.
const STAGE_ORDER = [
  { type: 'check', status: 'pending_check', role: 'checker', label: 'Checking', group: 1 },
  { type: 'accounts', status: 'pending_check', role: 'accounts', label: 'Accounts', group: 1 },
  { type: 'verify', status: 'pending_verify', role: 'verifier', label: 'Verification', group: 2 },
  { type: 'approve_md', status: 'pending_approval', role: 'approver', label: 'Managing Director', group: 3 },
  { type: 'approve_chairman', status: 'pending_approval', role: 'approver', label: 'Chairman', group: 4 },
];

function stageFor(type) {
  return STAGE_ORDER.find((s) => s.type === type)
    || (type === 'approve' ? { type: 'approve', status: 'pending_approval', role: 'approver', label: 'Approval' } : null);
}

async function requireNote(id) {
  const note = await loadNote(Number(id));
  if (!note) throw httpError(404, 'There is no note with that id.');
  return note;
}

async function invalidateAccountsReview(noteId) {
  await query(
    `UPDATE note_items
        SET tax_verified = FALSE, verified_gst_rate = NULL, verified_by = NULL,
            verified_at = NULL, tax_remark = NULL
      WHERE note_id = $1`,
    [noteId],
  );
  await query(
    `UPDATE accounts_review
        SET gst_number_checked = FALSE, gst_status = NULL, gst_checked_on = NULL,
            pan_number_checked = FALSE, pan_status = NULL, pan_checked_on = NULL,
            msme_checked = FALSE, bank_details_checked = FALSE,
            duplicate_checked = FALSE, budget_checked = FALSE,
            all_items_tax_verified = FALSE,
            tds_applicable = FALSE, tds_section = NULL, tds_rate = NULL,
            tds_base = NULL, tds_amount = NULL, tds_remark = NULL,
            tcs_applicable = FALSE, tcs_section = NULL, tcs_rate = NULL,
            tcs_base = NULL, tcs_amount = NULL, tcs_remark = NULL,
            basic_amount = NULL, gst_amount = NULL, grand_total = NULL, net_payable = NULL,
            remarks = NULL, reviewed_by = NULL, reviewed_at = NULL,
            workflow_reviewed_at = NULL, workflow_reviewer_name = NULL, updated_at = now()
      WHERE note_id = $1`,
    [noteId],
  );
}

function assertEditable(note, user) {
  assertNoteEditable(note, user);
}

function normalizeNoteNumber(value) {
  if (typeof value !== 'string') throw httpError(400, 'Enter the approval note number.');
  const noteNo = value.trim();
  if (!noteNo) throw httpError(400, 'Enter the approval note number.');
  if (noteNo.length > 160 || /[\u0000-\u001f\u007f]/.test(noteNo)) {
    throw httpError(400, 'The approval note number must be a single line of 160 characters or fewer.');
  }
  return noteNo;
}

async function ensureNoteNumberAvailable(noteNo, exceptId = null) {
  const existing = await one(
    `SELECT id FROM approval_notes WHERE note_no = $1 AND ($2::integer IS NULL OR id <> $2) LIMIT 1`,
    [noteNo, exceptId],
  );
  if (existing) throw httpError(409, `The approval note number “${noteNo}” is already in use.`);
}

/** Best-effort ERP vendor registration, called only after a user selects it. */
async function addSelectedVendorToSiteErp(quotation) {
  const name = String(quotation.vendor_name || '').trim();
  const gstin = String(quotation.vendor_gstin || '').toUpperCase().replace(/\s/g, '') || null;
  const pan = String(quotation.vendor_pan || '').toUpperCase().replace(/\s/g, '') || null;
  // A name alone is accepted in AppNote but is too little to create a useful,
  // safely deduplicated ERP master record.
  if (!name || (!gstin && !pan)) return { status: 'skipped', reason: 'Add a GSTIN or PAN to this quotation if you want it added to SiteERP.' };

  try {
    const duplicates = await many(
      `SELECT id, name, is_active FROM fdw_siteerp.vendors
        WHERE ($1::text IS NOT NULL AND upper(regexp_replace(COALESCE(gst_no, tax_identifier, ''), '\\s', '', 'g'))=$1)
           OR ($2::text IS NOT NULL AND upper(regexp_replace(COALESCE(pan_no, ''), '\\s', '', 'g'))=$2)
        ORDER BY CASE WHEN is_active THEN 0 ELSE 1 END, id LIMIT 3`, [gstin, pan],
    );
    if (duplicates.length > 1) {
      return { status: 'skipped', reason: 'The GSTIN and PAN point to different SiteERP vendors. Please check the vendor master before adding this vendor.' };
    }
    const duplicate = duplicates[0];
    if (duplicate) {
      if (!duplicate.is_active) return { status: 'skipped', reason: 'A matching inactive SiteERP vendor exists. The vendor remains available on this note but was not reactivated.' };
      await query('UPDATE quotations SET vendor_source_id=$1, updated_at=now() WHERE id=$2', [String(duplicate.id), quotation.id]);
      return { status: 'linked', vendor: duplicate.name };
    }

    const vendorCodes = await many('SELECT vendor_code FROM fdw_siteerp_write.vendors ORDER BY id DESC');
    const currentCode = vendorCodes.length ? /^(.*?)(\d+)$/.exec(String(vendorCodes[0].vendor_code).trim()) : null;
    const prefix = currentCode?.[1] || 'VEN-';
    const width = currentCode?.[2]?.length || 4;
    let maxCode = 0;
    for (const row of vendorCodes) {
      const code = String(row.vendor_code).trim();
      if (!code.startsWith(prefix)) continue;
      const suffix = code.slice(prefix.length);
      if (/^\d+$/.test(suffix)) maxCode = Math.max(maxCode, Number(suffix));
    }
    const nextCode = `${prefix}${String(maxCode + 1).padStart(width, '0')}`;
    const created = await one(
      `INSERT INTO fdw_siteerp_write.vendors (vendor_code, name, gst_no, pan_no, is_active)
       VALUES ($1,$2,$3,$4,TRUE) RETURNING id, name`,
      [nextCode, name, gstin, pan],
    );
    await query('UPDATE quotations SET vendor_source_id=$1, updated_at=now() WHERE id=$2', [String(created.id), quotation.id]);
    return { status: 'created', vendor: created.name, vendor_code: nextCode };
  } catch (error) {
    // ERP writeback is a convenience: never make the user lose a valid local
    // selection because the integration is unavailable or not configured.
    return { status: 'skipped', reason: 'The vendor was selected in AppNote, but SiteERP could not be updated. Check the ERP write connection and vendor details.' };
  }
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

router.get('/', wrap(async (req, res) => {
  const rows = await listNotes({
    status: req.query.status || null,
    projectId: req.query.project_id || null,
    preparedBy: req.query.mine === '1' ? req.user.id : (req.query.prepared_by || null),
    search: req.query.q || null,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  // Notes in payment carry where their payments stand (in payment, fully paid).
  if (rows.some((row) => ['approved', 'pending_closure'].includes(row.status))) {
    const payment = new Map((await listPaymentNotes()).map((row) => [Number(row.id), row.payment_status]));
    for (const row of rows) {
      if (payment.has(Number(row.id))) row.payment_status = payment.get(Number(row.id));
    }
  }
  res.json({ notes: rows });
}));

/** Notes waiting on the signed-in person. */
router.get('/inbox', wrap(async (req, res) => {
  const rows = await listNotes({ assignedTo: req.user.id, assignedRole: req.user.role, limit: 100 });
  res.json({ notes: rows });
}));

router.get('/:id', wrap(async (req, res) => {
  const note = await requireNote(req.params.id);
  res.json({ note });
}));

// ---------------------------------------------------------------------------
// Create and edit
// ---------------------------------------------------------------------------

router.post('/', wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.subject?.trim()) throw httpError(400, 'The note needs a subject.');
  const requestedNoteNo = b.note_no === undefined || b.note_no === ''
    ? null
    : normalizeNoteNumber(b.note_no);

  if (!b.source_requisition_id) {
    throw httpError(400, 'Choose a requisition from Reqflow before creating the approval note.');
  }
  const requisitionSourceId = String(b.source_requisition_id).trim();
  const sourceRequisition = await one(
    `SELECT r.id, r.ref_number, r.status, r.project_id, p.name AS project_name, p.code AS project_code,
            r.site_id, COALESCE(r.site_name, s.name) AS site_name,
            r.raised_by_name, r.requisition_date, r.priority, r.purpose, r.notes,
            r.submitted_at, r.approved_at, r.completed_at, r.created_at, r.updated_at
       FROM fdw_reqflow.requisitions r
       LEFT JOIN fdw_reqflow.projects p ON p.id=r.project_id
       LEFT JOIN fdw_reqflow.sites s ON s.id=r.site_id
      WHERE r.id::text=$1`, [requisitionSourceId]);
  if (!sourceRequisition) throw httpError(400, 'That Reqflow requisition is no longer available. Refresh the list and choose it again.');
  if (sourceRequisition.status !== NOTE_READY_STATUS) {
    throw httpError(400, `Requisition ${sourceRequisition.ref_number} is ${String(sourceRequisition.status || 'not ready').replaceAll('_', ' ')} in Reqflow. An approval note can only be made once the requisition is approved and assigned to Purchase (In Progress).`);
  }
  const sourceItems = await many(
    `SELECT id::text AS source_item_id, sort_order, item_name, reference_no, quantity, unit,
            expected_cost, expected_cost_is_unit, description, remark, asset_id, asset_name
       FROM fdw_reqflow.requisition_items
      WHERE requisition_id=$1 ORDER BY sort_order, id`, [sourceRequisition.id]);
  const requisitionSnapshot = {
    ...sourceRequisition,
    id: String(sourceRequisition.id),
    project_id: sourceRequisition.project_id == null ? null : String(sourceRequisition.project_id),
    site_id: sourceRequisition.site_id == null ? null : String(sourceRequisition.site_id),
    items: sourceItems.map((item, index) => ({
      ...item, id: item.source_item_id, line_no: index + 1,
    })),
  };

  let note;
  try {
    note = await tx(async () => {
      if (requestedNoteNo) await ensureNoteNumberAvailable(requestedNoteNo);
      const created = await one(
        `INSERT INTO approval_notes
           (subject, item_description, project_id, requisition_id, requisition_source, requisition_source_id,
            source_requisition_snapshot,
            prepared_by, prepared_by_name, prepared_by_desig, note_date, mode_of_payment, payment_terms,
            transport_charges, delivery_terms, place_of_supply, supply_state_code, status_label)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, CURRENT_DATE),$12,$13,$14,$15,$16,$17,$18)
         RETURNING *`,
        [b.subject.trim(), b.item_description || null, null, null,
          'reqflow', requisitionSourceId, requisitionSnapshot, req.user.id, req.user.full_name,
          req.user.designation || null, b.note_date || null,
          b.mode_of_payment || 'NEFT/RTGS', b.payment_terms || null, b.transport_charges || null,
          b.delivery_terms || null, b.place_of_supply || null, b.supply_state_code || null,
          b.status_label || 'Live'],
      );
      for (const [index, item] of sourceItems.entries()) await query(
        `INSERT INTO note_items (note_id, source_requisition_item_id, line_no, description,
                                 specification, quantity, unit, rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,0)`,
        [created.id, item.source_item_id, index + 1, item.item_name, item.reference_no,
          item.quantity, item.unit || 'Nos'],
      );
      await allocateNoteNumber(created.id, created.note_date ? new Date(created.note_date) : new Date(), requestedNoteNo);
      const numbered = await one('SELECT * FROM approval_notes WHERE id = $1', [created.id]);
      await queueNoteLinked(numbered, req.user.full_name);
      return created;
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'approval_notes_note_no_key') {
      throw httpError(409, requestedNoteNo
        ? `The approval note number “${requestedNoteNo}” is already in use.`
        : 'The generated approval note number is already in use. Please try again.');
    }
    throw error;
  }

  await audit(req, { noteId: note.id, action: 'note_created', entity: 'note', entityId: note.id });
  kickReqflow();
  res.status(201).json({ note: await loadNote(note.id) });
}));

router.patch('/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await requireNote(id);
  assertEditable(existing, req.user);

  const b = req.body || {};
  const fields = [];
  const values = [];
  const changes = [];
  const set = (column, value) => {
    const change = auditChange(column, existing[column], value);
    if (change) changes.push(change);
    values.push(value); fields.push(`${column} = $${values.length}`);
  };

  const allowed = ['subject', 'item_description', 'project_id', 'requisition_id', 'note_date',
    'mode_of_payment', 'payment_terms', 'transport_charges', 'delivery_terms',
    'place_of_supply', 'supply_state_code', 'status_label', 'selection_reason',
    'ld_applicable', 'ld_days_after_activation', 'ld_percentage', 'ld_basis', 'ld_max_percentage'];

  for (const key of allowed) {
    if (b[key] !== undefined) {
      if (key === 'ld_applicable') set(key, b[key] === true || b[key] === 'true');
      else if (key === 'ld_days_after_activation') set(key, b[key] === '' ? null : Math.max(0, Math.trunc(Number(b[key]))));
      else if (key === 'ld_percentage' || key === 'ld_max_percentage') set(key, b[key] === '' || b[key] === null ? null : Number(b[key]));
      else if (key === 'ld_basis') set(key, ['per_week', 'per_day', 'flat'].includes(b[key]) ? b[key] : 'per_week');
      else set(key, b[key] === '' ? null : b[key]);
    }
  }

  if (b.note_no !== undefined) {
    const noteNo = normalizeNoteNumber(b.note_no);
    await ensureNoteNumberAvailable(noteNo, id);
    set('note_no', noteNo);
  }

  if (!fields.length) throw httpError(400, 'There is nothing to change.');

  values.push(id);
  const renumbered = b.note_no !== undefined && normalizeNoteNumber(b.note_no) !== existing.note_no;
  try {
    await tx(async () => {
      await query(`UPDATE approval_notes SET ${fields.join(', ')}, updated_at = now() WHERE id = $${values.length}`, values);
      if (renumbered) {
        await queueNoteLinked({ ...existing, note_no: normalizeNoteNumber(b.note_no) }, req.user.full_name, existing.note_no);
      }
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'approval_notes_note_no_key') {
      throw httpError(409, 'That approval note number is already in use.');
    }
    throw error;
  }

  await audit(req, { noteId: id, action: 'note_updated', entity: 'note', entityId: id, detail: { changes } });
  if (renumbered) kickReqflow();
  res.json({ note: await loadNote(id) });
}));

router.delete('/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  if (note.status !== 'draft' && req.user.role !== 'admin') {
    throw httpError(409, 'Only a draft can be deleted.');
  }
  if (req.user.role !== 'admin' && note.prepared_by !== req.user.id) {
    throw httpError(403, 'Only the person who prepared this note can delete it.');
  }
  const storedFiles = (note.files || []).map((file) => file.stored_name).filter(Boolean);
  await tx(async () => {
    await queueNoteUnlinked(note);
    await query('DELETE FROM approval_notes WHERE id = $1', [id]);
  });
  kickReqflow();
  await Promise.all(storedFiles.map(async (storedName) => {
    try { await fs.unlink(storedPath(storedName)); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('[files] Could not remove an attachment after note deletion:', error.message);
    }
  }));
  await audit(req, { action: 'note_deleted', entity: 'note', entityId: id, detail: { note_no: note.note_no } });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Priced schedule
// ---------------------------------------------------------------------------

router.put('/:id/items', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  assertEditable(note, req.user);

  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const oldItems = note.items.map(({ line_no, description, specification, hsn_sac, quantity, unit, rate, amount,
    discount_amount, supply_type, gst_rate, tds_section_override }) => ({ line_no, description, specification,
    hsn_sac, quantity, unit, rate, amount, discount_amount, supply_type, gst_rate, tds_section_override }));
  const newItems = items.filter((item) => item.description?.trim()).map((item, index) => ({
    line_no: item.line_no ?? index + 1, description: item.description.trim(), specification: item.specification || null,
    hsn_sac: item.hsn_sac || null, quantity: num(item.quantity, 1), unit: item.unit || 'Nos',
    rate: num(item.rate, 0), amount: item.amount !== undefined && item.amount !== null && item.amount !== ''
      ? round2(item.amount) : round2(num(item.quantity, 1) * num(item.rate, 0)),
    discount_amount: num(item.discount_amount, 0), supply_type: item.supply_type || 'goods',
    gst_rate: num(item.gst_rate, 18), tds_section_override: item.tds_section_override || null,
  }));

  // Accounts' tax sign-off is preserved on any line that has not changed in a
  // way that affects tax, so editing a description does not silently discard
  // a verification.
  const existingById = new Map(note.items.map((i) => [i.id, i]));

  await tx(async () => {
    await query('DELETE FROM note_items WHERE note_id = $1', [id]);

    for (const [index, item] of items.entries()) {
      if (!item.description?.trim()) continue;

      const previous = item.id ? existingById.get(Number(item.id)) : null;
      const unchangedForTax = previous
        && String(previous.description) === String(item.description)
        && num(previous.gst_rate) === num(item.gst_rate, 18)
        && previous.supply_type === (item.supply_type || 'goods')
        && num(previous.quantity) === num(item.quantity, 1)
        && num(previous.rate) === num(item.rate, 0);

      const quantity = num(item.quantity, 1);
      const rate = num(item.rate, 0);
      const amount = item.amount !== undefined && item.amount !== null && item.amount !== ''
        ? round2(item.amount)
        : round2(quantity * rate);

      await query(
        `INSERT INTO note_items
           (note_id, source_requisition_item_id, line_no, description, specification, hsn_sac, quantity, unit, rate, amount,
            discount_amount, supply_type, gst_rate, tax_verified, verified_gst_rate, tax_remark,
            verified_by, verified_at, tds_section_override, source_quotation_item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [id, item.source_requisition_item_id || previous?.source_requisition_item_id || null,
          item.line_no ?? index + 1, item.description.trim(), item.specification || null,
          item.hsn_sac || null, quantity, item.unit || 'Nos', rate, amount,
          num(item.discount_amount, 0), item.supply_type || 'goods', num(item.gst_rate, 18),
          unchangedForTax ? previous.tax_verified : false,
          unchangedForTax ? previous.verified_gst_rate : null,
          unchangedForTax ? previous.tax_remark : null,
          unchangedForTax ? previous.verified_by : null,
          unchangedForTax ? previous.verified_at : null,
          item.tds_section_override || null,
          item.source_quotation_item_id || null],
      );
    }

    // Any line that lost its sign-off invalidates the "all verified" flag.
    await query(
      `UPDATE accounts_review SET all_items_tax_verified = FALSE, updated_at = now()
        WHERE note_id = $1
          AND EXISTS (SELECT 1 FROM note_items ni WHERE ni.note_id = $1 AND NOT ni.tax_verified)`,
      [id],
    );
  });

  await audit(req, { noteId: id, action: 'items_updated', entity: 'note', entityId: id,
    detail: { changes: [auditListChange('priced schedule', oldItems, newItems)].filter(Boolean) } });
  res.json({ note: await loadNote(id) });
}));

/** Copies a vendor's quoted lines into the note's priced schedule. */
router.post('/:id/items/from-quotation', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  assertEditable(note, req.user);

  const quotationId = Number(req.body?.quotation_id || note.selected_quotation_id);
  if (!quotationId) throw httpError(400, 'Choose which quotation to copy the lines from.');

  const quotation = note.quotations.find((q) => q.id === quotationId);
  if (!quotation) throw httpError(404, 'That quotation does not belong to this note.');

  if (quotation.extraction_status === 'extracted') {
    throw httpError(409, 'The figures on that quotation have not been confirmed yet. Review it first, then copy the lines.');
  }

  const source = quotation.items.filter((i) => !i.not_quoted && (req.body?.include_optional ? true : !i.is_optional));
  if (!source.length) throw httpError(400, 'That quotation has no lines to copy.');

  const defaultGst = quotation.gst_rate ?? 18;
  const offset = req.body?.replace === false ? note.items.length : 0;
  const oldItems = note.items.map(({ line_no, description, specification, hsn_sac, quantity, unit, rate, amount, gst_rate }) =>
    ({ line_no, description, specification, hsn_sac, quantity, unit, rate, amount, gst_rate }));
  const copiedItems = source.map((item, index) => ({ line_no: offset + index + 1,
    description: item.description, specification: item.specification || null, hsn_sac: item.hsn_sac || null,
    quantity: num(item.quantity, 1), unit: item.unit || 'Nos', rate: num(item.rate, 0),
    amount: item.amount !== null && item.amount !== undefined ? round2(item.amount)
      : round2(num(item.quantity, 1) * num(item.rate, 0)), gst_rate: item.gst_rate ?? defaultGst }));
  const newItems = req.body?.replace === false ? [...oldItems, ...copiedItems] : copiedItems;

  await tx(async () => {
    if (req.body?.replace !== false) {
      await query('DELETE FROM note_items WHERE note_id = $1', [id]);
    }
    for (const [index, item] of source.entries()) {
      const quantity = num(item.quantity, 1);
      const rate = num(item.rate, 0);
      const amount = item.amount !== null && item.amount !== undefined
        ? round2(item.amount)
        : round2(quantity * rate);

      await query(
        `INSERT INTO note_items
           (note_id, line_no, description, specification, hsn_sac, quantity, unit, rate, amount,
            supply_type, gst_rate, source_quotation_item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, offset + index + 1, item.description, item.specification || null, item.hsn_sac || null,
          quantity, item.unit || 'Nos', rate, amount,
          req.body?.supply_type || 'goods', item.gst_rate ?? defaultGst, item.id],
      );
    }
  });

  await audit(req, { noteId: id, action: 'items_from_quotation', entity: 'quotation', entityId: quotationId,
    detail: { changes: [auditListChange('priced schedule', oldItems, newItems)].filter(Boolean) } });
  res.json({ note: await loadNote(id) });
}));

// ---------------------------------------------------------------------------
// Vendor selection — printed on the front page
// ---------------------------------------------------------------------------

router.post('/:id/select-vendor', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  assertEditable(note, req.user);

  const quotationId = Number(req.body?.quotation_id);
  const reason = String(req.body?.reason || '').trim();

  if (!quotationId) throw httpError(400, 'Choose a vendor.');
  if (!reason) throw httpError(400, 'Write the reason for selecting this vendor. It is printed on the front page.');

  const quotation = note.quotations.find((q) => q.id === quotationId);
  if (!quotation) throw httpError(404, 'That quotation does not belong to this note.');
  if (quotation.is_excluded) throw httpError(400, 'That quotation has been excluded from the comparison.');
  const comparisonRow = note.comparison.rows.find((row) => row.quotation_id === quotationId);
  if (!comparisonRow?.cost.hasComparableValue) {
    throw httpError(400, 'Add a quoted total or at least one priced line before selecting this vendor.');
  }
  if (comparisonRow.mandatory_failures > 0) {
    throw httpError(400, 'This vendor fails or has not demonstrated a mandatory criterion. Update the assessment before selecting it.');
  }

  const vendorSync = quotation.vendor_source_id
    ? { status: 'already_linked' }
    : await addSelectedVendorToSiteErp(quotation);

  await query(
    `UPDATE approval_notes
        SET selected_quotation_id = $1, selection_reason = $2, selected_by = $3,
            item_description = CASE
              WHEN item_description IS NULL OR btrim(item_description) = ''
                OR item_description ILIKE 'We need%received quote%'
              THEN $5
              WHEN strpos(lower(item_description), lower($6)) = 0
              THEN btrim(item_description) || ' We have received a quotation from ' || $6 || '. The detail is as under:'
              ELSE item_description END,
            selected_at = now(), updated_at = now()
      WHERE id = $4`,
    [quotationId, reason, req.user.id, id,
      `We need ${(note.items || []).map((item) => item.description).filter(Boolean).join(', ') || 'the items described in the requisition'}. We have received a quotation from ${quotation.vendor_name}. The detail is as under:`,
      quotation.vendor_name],
  );

  await audit(req, {
    noteId: id, action: 'vendor_selected', entity: 'quotation', entityId: quotationId,
    detail: { changes: [
      auditChange('selected quotation', note.selected_quotation_id, quotationId),
      auditChange('selection reason', note.selection_reason, reason),
    ].filter(Boolean) },
  });

  res.json({ note: await loadNote(id), vendor_sync: vendorSync });
}));

// ---------------------------------------------------------------------------
// Comparison criteria — the non-price axes
// ---------------------------------------------------------------------------

router.get('/:id/criteria/categories', (req, res) => {
  res.json({ categories: CRITERION_CATEGORIES });
});

router.put('/:id/criteria', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  assertEditable(note, req.user);

  const criteria = Array.isArray(req.body?.criteria) ? req.body.criteria : [];
  const normalizeCriteria = (rows) => rows.filter((item) => item.label?.trim()).map((item, index) => ({
    line_no: item.line_no ?? index + 1, category: item.category || 'technical', label: item.label.trim(),
    requirement: item.requirement || null, weight: num(item.weight, 1), is_mandatory: Boolean(item.is_mandatory),
    values: Object.fromEntries(Object.entries(item.values || {}).sort(([a], [b]) => a.localeCompare(b))
      .filter(([, value]) => value.value_text || (value.score !== '' && value.score != null)
        || (value.complies !== '' && value.complies != null))
      .map(([id, value]) => [id, { value_text: value.value_text || null,
        score: value.score === '' || value.score == null ? null : num(value.score),
        complies: value.complies === '' || value.complies == null ? null : Boolean(value.complies) }])),
  }));
  const previousCriteria = normalizeCriteria(note.criteria || []);
  const updatedCriteria = normalizeCriteria(criteria);
  const validIds = new Set(note.quotations.map((q) => q.id));

  await tx(async () => {
    await query('DELETE FROM comparison_criteria WHERE note_id = $1', [id]);

    for (const [index, criterion] of criteria.entries()) {
      if (!criterion.label?.trim()) continue;

      const created = await one(
        `INSERT INTO comparison_criteria (note_id, line_no, category, label, requirement, weight, is_mandatory)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [id, criterion.line_no ?? index + 1, criterion.category || 'technical',
          criterion.label.trim(), criterion.requirement || null,
          Math.max(0, num(criterion.weight, 1)), Boolean(criterion.is_mandatory)],
      );

      const values = criterion.values || {};
      for (const [quotationId, value] of Object.entries(values)) {
        const qid = Number(quotationId);
        if (!validIds.has(qid)) continue;
        if (!value) continue;

        const score = value.score === null || value.score === undefined || value.score === ''
          ? null
          : Math.max(0, Math.min(10, num(value.score)));

        await query(
          `INSERT INTO comparison_values (criterion_id, quotation_id, value_text, score, complies, remarks)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (criterion_id, quotation_id) DO UPDATE
             SET value_text = EXCLUDED.value_text, score = EXCLUDED.score,
                 complies = EXCLUDED.complies, remarks = EXCLUDED.remarks`,
          [created.id, qid, value.value_text || null, score,
            value.complies === undefined || value.complies === null ? null : Boolean(value.complies),
            value.remarks || null],
        );
      }
    }
  });

  await audit(req, { noteId: id, action: 'criteria_updated', entity: 'note', entityId: id,
    detail: { changes: [auditListChange('comparison criteria', previousCriteria, updatedCriteria)].filter(Boolean) } });
  res.json({ note: await loadNote(id) });
}));

// ---------------------------------------------------------------------------
// Payment schedule — Annexure C
// ---------------------------------------------------------------------------

router.put('/:id/milestones', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  assertEditable(note, req.user);

  const milestones = Array.isArray(req.body?.milestones) ? req.body.milestones : [];
  const normalizeMilestones = (rows) => rows.filter((item) => item.milestone?.trim()).map((item, index) => ({
    line_no: item.line_no ?? index + 1, milestone: item.milestone.trim(), trigger_event: item.trigger_event || null,
    due_offset_days: item.due_offset_days === '' || item.due_offset_days == null ? null : num(item.due_offset_days),
    percent: item.percent === '' || item.percent == null ? null : num(item.percent),
    basis: item.basis || 'grand_total',
    fixed_amount: item.fixed_amount === '' || item.fixed_amount == null ? null : num(item.fixed_amount),
    is_retention: Boolean(item.is_retention),
  }));
  const previousMilestones = normalizeMilestones(note.milestones || []);
  const updatedMilestones = normalizeMilestones(milestones);

  await tx(async () => {
    await query('DELETE FROM payment_milestones WHERE note_id = $1', [id]);
    for (const [index, m] of milestones.entries()) {
      if (!m.milestone?.trim()) continue;
      await query(
        `INSERT INTO payment_milestones
           (note_id, line_no, milestone, trigger_event, due_offset_days, due_date,
            percent, basis, fixed_amount, is_retention, remarks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, m.line_no ?? index + 1, m.milestone.trim(), m.trigger_event || null,
          // An empty "due in days" box arrives as '' and means no offset.
          m.due_offset_days === '' || m.due_offset_days == null ? null : Math.round(num(m.due_offset_days)), m.due_date || null,
          m.percent === '' || m.percent === undefined ? null : num(m.percent),
          m.basis || 'grand_total',
          m.fixed_amount === '' || m.fixed_amount === undefined ? null : num(m.fixed_amount),
          Boolean(m.is_retention), m.remarks || null],
      );
    }
  });

  await audit(req, { noteId: id, action: 'milestones_updated', entity: 'note', entityId: id,
    detail: { changes: [auditListChange('payment schedule', previousMilestones, updatedMilestones)].filter(Boolean) } });
  res.json({ note: await loadNote(id) });
}));

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

router.post('/:id/request-edits', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);
  const allowedRoles = new Set(['checker', 'verifier', 'accounts', 'approver', 'admin']);
  if (!allowedRoles.has(req.user.role)) {
    throw httpError(403, 'Only Accounts, checkers, verifiers, approvers or an administrator can request edits.');
  }

  const requestText = String(req.body?.request_text || '').trim();
  if (!requestText) throw httpError(400, 'Describe what the preparer needs to change.');
  if (requestText.length > 4000) throw httpError(400, 'Keep the edit request under 4,000 characters.');

  await tx(async () => {
    const current = await one('SELECT status, current_stage FROM approval_notes WHERE id = $1 FOR UPDATE', [id]);
    const active = activeWorkflowStages({ ...current, steps: note.steps });
    const requestedStage = String(req.body?.stage_type || '').trim();
    const stage = STAGE_ORDER.find((item) => active.includes(item.type)
      && (!requestedStage || item.type === requestedStage)
      && (req.user.role === 'admin' || item.role === req.user.role))
      || (active.includes('approve') && (!requestedStage || requestedStage === 'approve')
        && ['admin', 'approver'].includes(req.user.role) ? stageFor('approve') : null);
    if (!stage) throw httpError(409, 'Edits can only be requested while the note is in an approval stage.');
    if (!userHasOpenWorkflowStep(note, req.user, [stage.type])) {
      throw httpError(403, 'You do not have an open assigned step at this stage.');
    }

    await query(
      `INSERT INTO note_edit_requests
         (note_id, requested_by, requested_by_name, requested_by_role, stage_type, request_text)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, req.user.id, req.user.full_name, req.user.role, stage.type, requestText],
    );
    await invalidateAccountsReview(id);
    await query(
      `UPDATE approval_notes SET status = 'on_hold', updated_at = now() WHERE id = $1`,
      [id],
    );
    await queueSetback(note, 'sent_back', stage.type, req.user.full_name, requestText);
  });

  await audit(req, {
    noteId: id, action: 'edits_requested', entity: 'note', entityId: id,
    detail: { request_text: requestText },
  });
  kickReqflow();
  res.json({ note: await loadNote(id) });
}));

router.post('/:id/submit', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);

  if (!['draft', 'on_hold', 'rejected'].includes(note.status)) {
    throw httpError(409, 'This note has already been submitted.');
  }
  if (req.user.role !== 'admin' && note.prepared_by !== req.user.id) {
    throw httpError(403, 'Only the person who prepared this note can submit it.');
  }

  if (!note.readiness.canSubmit) {
    throw httpError(422, 'This note is not ready to submit.', { blocking: note.readiness.blocking });
  }

  if (note.edit_request_pending) {
    if (!note.steps.length) throw httpError(409, 'The approval assignments are missing. Ask an administrator to restore the workflow.');
    await tx(async () => {
      await invalidateAccountsReview(id);

      for (const stage of STAGE_ORDER) {
        await query('UPDATE workflow_steps SET step_order = $1 WHERE note_id = $2 AND step_type = $3', [stage.group, id, stage.type]);
      }
      await query(
        `UPDATE workflow_steps
            SET decision = 'pending', decided_at = NULL, comments = NULL
          WHERE note_id = $1`,
        [id],
      );
      await query(
        `UPDATE note_edit_requests
            SET status = 'resubmitted', resubmitted_by = $1, resubmitted_at = now()
          WHERE note_id = $2 AND status = 'pending'`,
        [req.user.id, id],
      );
      await query(
        `UPDATE approval_notes
            SET status = $2, current_stage = $3, submitted_at = now(),
                closed_at = NULL, updated_at = now()
          WHERE id = $1`,
        [id, STAGE_ORDER[0].status, STAGE_ORDER[0].type],
      );
    });
    await audit(req, { noteId: id, action: 'note_resubmitted_after_edits', entity: 'note', entityId: id });
    return res.json({ note: await loadNote(id) });
  }

  const assignments = req.body?.assignments ?? {};
  if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) {
    throw httpError(400, 'Reviewer assignments must be provided as a stage-by-stage selection.');
  }
  const stageTypes = new Set(STAGE_ORDER.map((stage) => stage.type));
  if (Object.keys(assignments).some((type) => !stageTypes.has(type))) {
    throw httpError(400, 'One or more reviewer stages are not valid. Refresh the page and try again.');
  }

  const assignedUsers = new Map();
  for (const stage of STAGE_ORDER) {
    const assigned = assignments[stage.type];
    const requested = assigned == null || assigned === '' ? [] : (Array.isArray(assigned) ? assigned : [assigned]);
    if (requested.length > 20) throw httpError(400, `Choose no more than 20 reviewers for the ${stage.label.toLowerCase()} stage.`);
    const ids = [...new Set(requested.map(Number))];
    if (ids.some((userId) => !Number.isSafeInteger(userId) || userId < 1)) {
      throw httpError(400, `Choose valid reviewers for the ${stage.label.toLowerCase()} stage.`);
    }
    const users = ids.length
      ? await many('SELECT id, full_name, designation, role FROM users WHERE id = ANY($1::int[]) AND is_active', [ids])
      : [];
    if (users.length !== ids.length) {
      throw httpError(400, `A selected reviewer for the ${stage.label.toLowerCase()} stage is no longer active. Refresh the page and try again.`);
    }
    if (users.some((user) => user.role !== stage.role && user.role !== 'admin')) {
      throw httpError(400, `Reviewers at the ${stage.label.toLowerCase()} stage must have the ${stage.role} role.`);
    }
    if (stage.type === 'approve_md' && users.some((user) => !/managing director/i.test(`${user.designation || ''} ${user.full_name || ''}`))) {
      throw httpError(400, 'The first approver must be designated as the Managing Director.');
    }
    if (stage.type === 'approve_chairman' && users.some((user) => !/chairman/i.test(`${user.designation || ''} ${user.full_name || ''}`))) {
      throw httpError(400, 'The final approver must be designated as the Chairman.');
    }
    assignedUsers.set(stage.type, users);
  }
  if ((assignedUsers.get('approve_md') || []).length !== 1) {
    throw httpError(400, 'Choose exactly one Managing Director for the first approval signature.');
  }
  if ((assignedUsers.get('approve_chairman') || []).length !== 1) {
    throw httpError(400, 'Choose exactly one Chairman for the final approval signature.');
  }
  const mdAssignees = new Set((assignedUsers.get('approve_md') || []).map((user) => user.id));
  if ((assignedUsers.get('approve_chairman') || []).some((user) => mdAssignees.has(user.id))) {
    throw httpError(400, 'The Managing Director and Chairman steps must be assigned to different people.');
  }

  await tx(async () => {
    await query('DELETE FROM workflow_steps WHERE note_id = $1', [id]);

    for (const stage of STAGE_ORDER) {
      const list = assignedUsers.get(stage.type) || [];

      if (list.length) {
        for (const user of list) {
          await query(
            `INSERT INTO workflow_steps (note_id, step_order, step_type, assignee_id, assignee_name, decision)
             VALUES ($1,$2,$3,$4,$5,'pending')`,
            [id, stage.group, stage.type, user.id, user.full_name],
          );
        }
      } else {
        // Unassigned stages stay open to anyone holding the role.
        await query(
          `INSERT INTO workflow_steps (note_id, step_order, step_type, decision)
           VALUES ($1,$2,$3,'pending')`,
          [id, stage.group, stage.type],
        );
      }
    }

    await query(
      `UPDATE approval_notes
          SET status = $2, current_stage = $3,
              submitted_at = now(), updated_at = now()
        WHERE id = $1`,
      [id, STAGE_ORDER[0].status, STAGE_ORDER[0].type],
    );
  });

  await audit(req, { noteId: id, action: 'note_submitted', entity: 'note', entityId: id });
  res.json({ note: await loadNote(id) });
}));

router.post('/:id/decision', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);

  const decision = String(req.body?.decision || '').toLowerCase();
  const comments = req.body?.comments ? String(req.body.comments).trim() : null;

  if (!['approved', 'rejected', 'on_hold'].includes(decision)) {
    throw httpError(400, 'The decision must be approved, rejected or on_hold.');
  }
  if (decision !== 'approved' && !comments) {
    throw httpError(400, 'Write a comment explaining the decision.');
  }

  const openStages = activeWorkflowStages(note);
  if (!openStages.length) throw httpError(409, 'This note is not waiting on a decision.');
  const stage = STAGE_ORDER.find((candidate) => openStages.includes(candidate.type)
    && (req.user.role === 'admin' || candidate.role === req.user.role)
    && note.steps.some((step) => step.step_type === candidate.type && step.decision === 'pending'
      && (step.assignee_id == null || Number(step.assignee_id) === Number(req.user.id) || stepOpenTo(step, req.user))));
  const resolvedStage = stage || (openStages.includes('approve') && ['admin', 'approver'].includes(req.user.role)
    && note.steps.some((step) => step.step_type === 'approve' && step.decision === 'pending'
      && (step.assignee_id == null || Number(step.assignee_id) === Number(req.user.id))) ? stageFor('approve') : null);
  if (!resolvedStage) throw httpError(403, 'There is no open approval step assigned to your role and account.');
  const activeStage = resolvedStage;
  const currentGroupOrder = Number(note.steps.find((step) => step.step_type === activeStage.type)?.step_order ?? activeStage.group ?? 1);

  // The accounts stage has its own gate.
  if (activeStage.type === 'accounts' && decision === 'approved') {
    const accountsReadiness = assessAccountsReadiness(note);
    if (!accountsReadiness.canApprove) {
      throw httpError(422, 'The accounts checks are not complete.', { blocking: accountsReadiness.blocking });
    }
  }

  const pending = note.steps.filter((s) => s.step_type === activeStage.type && s.decision === 'pending');
  const mine = pending.find((s) => s.assignee_id === req.user.id)
    || pending.find((s) => s.assignee_id === null)
    || (activeStage.type === 'accounts' && req.user.role === 'accounts' ? pending[0] : null);

  if (!mine) {
    throw httpError(403, 'There is no decision pending for you at this stage.');
  }

  await tx(async () => {
    await query(
      `INSERT INTO workflow_comment_history
         (note_id, workflow_step_id, stage_type, actor_name, decision, comment, created_at)
       SELECT note_id, id, step_type, COALESCE(assignee_name, $2),
              CASE WHEN decision IN ('approved','rejected','on_hold') THEN decision ELSE 'on_hold' END,
              comments, COALESCE(decided_at, created_at)
         FROM workflow_steps old_step
        WHERE id = $1 AND NULLIF(BTRIM(comments), '') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM workflow_comment_history history
             WHERE history.note_id = old_step.note_id
               AND history.workflow_step_id = old_step.id
               AND history.comment = old_step.comments
               AND history.created_at = COALESCE(old_step.decided_at, old_step.created_at)
          )`,
      [mine.id, req.user.full_name],
    );
    const updatedStep = await query(
      `UPDATE workflow_steps
          SET decision = $1, comments = $2, decided_at = now(),
              assignee_id = COALESCE(assignee_id, $3),
              assignee_name = COALESCE(assignee_name, $4)
        WHERE id = $5 AND decision = 'pending' RETURNING id, decided_at`,
      [decision, comments, req.user.id, req.user.full_name, mine.id],
    );
    if (!updatedStep.rowCount) throw httpError(409, 'Someone has already acted on this step. Refresh the note to see its current status.');
    if (comments) {
      await query(
        `INSERT INTO workflow_comment_history
           (note_id, workflow_step_id, stage_type, actor_name, decision, comment, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, mine.id, activeStage.type, req.user.full_name, decision, comments, updatedStep.rows[0].decided_at],
      );
    }

    // Accounts signs in the name the Accounts tab recorded.
    const signer = activeStage.type === 'accounts' && note.accounts?.workflow_reviewer_name
      ? note.accounts.workflow_reviewer_name : req.user.full_name;
    if (decision === 'rejected') {
      await query(
        `UPDATE approval_notes SET status = 'rejected', current_stage = NULL, updated_at = now() WHERE id = $1`,
        [id],
      );
      await queueSetback(note, 'rejected', activeStage.type, signer, comments);
      return;
    }
    if (decision === 'on_hold') {
      await query(
        `UPDATE approval_notes SET status = 'on_hold', updated_at = now() WHERE id = $1`,
        [id],
      );
      await queueSetback(note, 'on_hold', activeStage.type, signer, comments);
      return;
    }
    await queueStageApproved(note, activeStage.type, signer, comments);

    // Approved: move on only when every pending step at this stage is done.
    const stillPending = await one(
      `SELECT COUNT(*)::int AS count FROM workflow_steps
        WHERE note_id = $1 AND step_order = $2 AND decision = 'pending'`,
      [id, currentGroupOrder],
    );

    if (stillPending.count > 0) return;

    // Advance only after the parallel Checker/Accounts group is complete.
    const nextStep = await one(
      `SELECT step_type
         FROM workflow_steps
        WHERE note_id = $1
          AND step_order > $2
        GROUP BY step_type
        ORDER BY MIN(step_order), MIN(id)
        LIMIT 1`,
      [id, currentGroupOrder],
    );
    const next = nextStep ? stageFor(nextStep.step_type) : null;

    if (next) {
      await query(
        `UPDATE approval_notes SET status = $1, current_stage = $2, updated_at = now() WHERE id = $3`,
        [next.status, next.type, id],
      );
    } else {
      await query(
        `UPDATE approval_notes
            SET status = 'approved', current_stage = NULL, approved_at = now(), updated_at = now()
          WHERE id = $1`,
        [id],
      );
      await queueCompleted(note);
      await query(
        `UPDATE requisitions SET status = 'closed'
          WHERE id = (SELECT requisition_id FROM approval_notes WHERE id = $1)`,
        [id],
      );
    }
  });

  await audit(req, {
    noteId: id, action: `decision_${decision}`, entity: 'workflow_step', entityId: mine.id,
    detail: { stage: activeStage.type, comments },
  });
  kickReqflow();

  res.json({ note: await loadNote(id) });
}));

/**
 * An administrator approves every step still open, in place of whoever was
 * remaining. Each step keeps its assignee and records the administrator as
 * the person who signed; the note then completes like any final approval.
 */
router.post('/:id/admin-approve-all', wrap(async (req, res) => {
  if (req.user.role !== 'admin') throw httpError(403, 'Only an administrator can approve on behalf of everyone.');
  const id = Number(req.params.id);
  const note = await requireNote(id);
  if (!['pending_check', 'pending_verify', 'pending_approval', 'on_hold'].includes(note.status)) {
    throw httpError(409, 'Only a note in approval (or on hold) can be approved on behalf of everyone.');
  }
  if (note.edit_request_pending) {
    throw httpError(409, 'Edits were requested from the preparer. Resubmit the note before approving it.');
  }
  const remaining = note.steps.filter((step) => ['pending', 'on_hold'].includes(step.decision));
  if (!remaining.length) throw httpError(409, 'No approval step is left open on this note.');
  const reason = req.body?.comments ? String(req.body.comments).trim().slice(0, 2000) : '';
  const comment = `Approved by ${req.user.full_name} (administrator) on behalf of the remaining approvers${reason ? `: ${reason}` : '.'}`;

  await tx(async () => {
    // Keep any earlier hold comments in the history before they are replaced.
    await query(
      `INSERT INTO workflow_comment_history
         (note_id, workflow_step_id, stage_type, actor_name, decision, comment, created_at)
       SELECT note_id, id, step_type, COALESCE(assignee_name, 'Reviewer'), 'on_hold', comments, COALESCE(decided_at, created_at)
         FROM workflow_steps
        WHERE note_id = $1 AND decision = 'on_hold' AND NULLIF(BTRIM(comments), '') IS NOT NULL`,
      [id],
    );
    const updated = await query(
      `UPDATE workflow_steps
          SET decision = 'approved', decided_at = now(), comments = $2,
              override_by = $3, override_by_name = $4
        WHERE note_id = $1 AND decision IN ('pending','on_hold')
        RETURNING id, step_type, assignee_name, decided_at`,
      [id, comment, req.user.id, req.user.full_name],
    );
    // The reason is one decision, so it is recorded once, against the first step.
    const [first, ...rest] = updated.rows.sort((x, y) => x.id - y.id);
    if (rest.length) {
      await query('UPDATE workflow_steps SET comments = NULL WHERE id = ANY($1::int[])', [rest.map((step) => step.id)]);
    }
    await query(
      `INSERT INTO workflow_comment_history
         (note_id, workflow_step_id, stage_type, actor_name, decision, comment, created_at)
       VALUES ($1,$2,$3,$4,'approved',$5,$6)`,
      [id, first.id, first.step_type, req.user.full_name, comment, first.decided_at],
    );
    await query(
      `UPDATE approval_notes
          SET status = 'approved', current_stage = NULL, approved_at = now(), updated_at = now()
        WHERE id = $1`,
      [id],
    );
    await query(
      `UPDATE requisitions SET status = 'closed'
        WHERE id = (SELECT requisition_id FROM approval_notes WHERE id = $1)`,
      [id],
    );
    for (const type of [...new Set(updated.rows.sort((x, y) => x.id - y.id).map((step) => step.step_type))]) {
      await queueStageApproved(note, type, req.user.full_name, comment);
    }
    await queueCompleted(note);
  });
  kickReqflow();

  await audit(req, {
    noteId: id, action: 'admin_approved_all', entity: 'note', entityId: id,
    detail: {
      reason: reason || null,
      steps: remaining.map((step) => ({ id: step.id, stage: step.step_type, on_behalf_of: step.assignee_name || null, was: step.decision })),
    },
  });
  res.json({ note: await loadNote(id) });
}));

/** Puts a held or rejected note back into the flow at the stage it stopped. */
router.post('/:id/resume', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const note = await requireNote(id);

  if (note.edit_request_pending) {
    throw httpError(409, 'This note has requested edits. Update it and use “Resubmit for all approvals”.');
  }

  if (!['on_hold', 'rejected'].includes(note.status)) {
    throw httpError(409, 'Only a held or rejected note can be resumed.');
  }
  if (req.user.role !== 'admin' && note.prepared_by !== req.user.id) {
    throw httpError(403, 'Only the person who prepared this note can resume it.');
  }

  const freshReadiness = note.readiness;
  if (!freshReadiness.canSubmit) {
    throw httpError(422, 'This note is still not ready.', { blocking: freshReadiness.blocking });
  }

  // Reopen the earliest stage that has not been fully approved.
  const firstOpenType = note.steps.find((step) => step.decision !== 'approved')?.step_type;
  const firstOpen = stageFor(firstOpenType) || STAGE_ORDER[0];

  await tx(async () => {
    await query(
      `UPDATE workflow_steps SET decision = 'pending', decided_at = NULL
        WHERE note_id = $1 AND step_type = $2 AND decision <> 'approved'`,
      [id, firstOpen.type],
    );
    await query(
      `UPDATE approval_notes SET status = $1, current_stage = $2, updated_at = now() WHERE id = $3`,
      [firstOpen.status, firstOpen.type, id],
    );
  });

  await audit(req, { noteId: id, action: 'note_resumed', entity: 'note', entityId: id });
  res.json({ note: await loadNote(id) });
}));

router.get('/:id/audit', wrap(async (req, res) => {
  const rows = await many(
    'SELECT * FROM audit_log WHERE note_id = $1 ORDER BY created_at DESC LIMIT 200',
    [Number(req.params.id)],
  );
  res.json({ entries: rows });
}));

export { STAGE_ORDER, stageFor };
export default router;

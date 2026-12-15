// Keeps the Reqflow requisition behind each approval note up to date:
// the note number is linked, each approval stage (and any hold, rejection or
// send-back) becomes a status update, and the final approval closes the
// requisition. Switched on by ALLOW_REQFLOW_EDITS=true; off, nothing is queued
// or sent.
//
// Updates are queued in reqflow_outbox inside the same transaction as the
// AppNote change, and sent afterwards. Reqflow being slow or down never holds
// up or fails an approval in AppNote: the update waits and is retried.

import { query, many, one } from '../db.js';

const DEFAULT_API_BASE_URL = 'https://reqflow.dhartidredging.com/api';
const MAX_ATTEMPTS = 10;
const BATCH = 50;

/** AppNote stage → Reqflow status-update stage. */
export const REQFLOW_STAGE = {
  check: 'reviewed_purchase',
  accounts: 'accounts_reviewed',
  verify: 'reviewed_person1',
  approve_md: 'reviewed_md',
  approve_chairman: 'reviewed_chairman',
  approve: 'reviewed_chairman', // the older single final approval
};

/** What Reqflow calls each stage on its Status updates tab. */
export const REQFLOW_STAGE_LABEL = {
  prepared: 'Prepared', reviewed_purchase: 'Reviewed by Purchase', accounts_reviewed: 'Reviewed by Accounts',
  reviewed_person1: 'Reviewed by Operations', reviewed_md: 'Reviewed by Managing Director (MD)',
  reviewed_chairman: 'Reviewed by Chairman', on_hold: 'On hold', sent_back: 'Sent back for edits', rejected: 'Rejected',
};

const STAGE_NAME = {
  check: 'Checker', accounts: 'Accounts', verify: 'Verification',
  approve_md: 'Managing Director', approve_chairman: 'Chairman', approve: 'Approval',
};

export const writebackEnabled = () => /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_REQFLOW_EDITS || '').trim());

/** "14 Dec 2026, 15:02" in India time: makes each update's text its own. */
const stamp = (date = new Date()) => date.toLocaleString('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const clip = (value, max) => String(value || '').trim().slice(0, max);

/** True when the note came from a Reqflow requisition and updates are on. */
const linked = (note) => writebackEnabled() && note?.requisition_source === 'reqflow' && note?.requisition_source_id;

async function queue(note, action, payload) {
  if (!linked(note)) return null;
  return one(
    `INSERT INTO reqflow_outbox (note_id, note_no, requisition_source_id, action, payload)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [note.id ?? null, note.note_no ?? null, String(note.requisition_source_id), action, JSON.stringify(payload)],
  );
}

// --- What AppNote queues ---------------------------------------------------

/** A new note, or a changed number: link it to the requisition. */
export const queueNoteLinked = (note, byName, previousNoteNo = null) => note?.note_no && queue(note, 'link_note', {
  note_number: note.note_no, previous_note_number: previousNoteNo || null, by_name: clip(byName, 200),
});

/** A deleted draft: unlink its number. */
export const queueNoteUnlinked = (note) => note?.note_no && queue(note, 'unlink_note', { note_number: note.note_no });

/** The status update for a stage approving, or null for an unknown stage. */
export function approvalUpdate(note, stageType, byName, comment = '', at = new Date()) {
  const stage = REQFLOW_STAGE[stageType];
  if (!stage) return null;
  const notes = `Approval Note ${note.note_no || ''} approved at ${STAGE_NAME[stageType] || stageType} in AppNote (${stamp(at)})`
    + (comment ? `: ${clip(comment, 1500)}` : '');
  return { stage, notes, by_name: clip(byName, 200) };
}

/** The status update for a hold, rejection or send-back. */
export function setbackUpdate(note, kind, stageType, byName, comment = '', at = new Date()) {
  const what = { on_hold: 'put on hold', rejected: 'rejected', sent_back: 'sent back for edits' }[kind];
  if (!what) return null;
  const notes = `Approval Note ${note.note_no || ''} ${what} at ${STAGE_NAME[stageType] || stageType || 'approval'} in AppNote (${stamp(at)})`
    + (comment ? `: ${clip(comment, 1500)}` : '');
  return { stage: kind, notes, by_name: clip(byName, 200) };
}

/** One stage approved the note. */
export function queueStageApproved(note, stageType, byName, comment = '') {
  const payload = approvalUpdate(note, stageType, byName, comment);
  return payload ? queue(note, 'status_update', payload) : null;
}

/** The note was put on hold, rejected or sent back for edits at a stage. */
export function queueSetback(note, kind, stageType, byName, comment = '') {
  const payload = setbackUpdate(note, kind, stageType, byName, comment);
  return payload ? queue(note, 'status_update', payload) : null;
}

/** Fully approved: close the requisition. */
export const queueCompleted = (note) => queue(note, 'complete', { note_number: note.note_no || null });

// --- Sending -----------------------------------------------------------------

export function request(row) {
  const base = `/appnote/requisitions/${encodeURIComponent(row.requisition_source_id)}`;
  return {
    link_note: ['POST', `${base}/approval-note`],
    unlink_note: ['DELETE', `${base}/approval-note`],
    status_update: ['POST', `${base}/status-update`],
    complete: ['POST', `${base}/complete`],
  }[row.action];
}

/** Codes that will not change on a retry: the update is marked failed at once. */
const PERMANENT = new Set([400, 404, 409, 410, 422]);

export async function send(row) {
  const baseUrl = (process.env.REQFLOW_API_BASE_URL || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY || '').trim();
  if (apiKey.length < 32) return { ok: false, retry: true, error: 'APPNOTE_REQFLOW_DOWNLOAD_API_KEY is not set (32+ characters).' };
  const [method, path] = request(row);
  const timeoutMs = Math.max(1000, Number(process.env.REQFLOW_WRITE_TIMEOUT_MS) || 15000);
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'x-appnote-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(row.payload),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    return { ok: false, retry: true, error: `Could not reach Reqflow: ${error.message}` };
  }
  let body = null;
  try { body = await response.json(); } catch { /* a gateway may answer in plain text */ }
  if (response.ok) return { ok: true, result: body };
  const reason = body?.error || body?.message || response.statusText || '';
  return { ok: false, retry: !PERMANENT.has(response.status), error: `Reqflow answered ${response.status}${reason ? `: ${reason}` : ''}` };
}

const LABEL = {
  link_note: (p) => `linked note number ${p.note_number}`,
  unlink_note: (p) => `unlinked note number ${p.note_number}`,
  status_update: (p) => `status update “${REQFLOW_STAGE_LABEL[p.stage] || p.stage}”`,
  complete: () => 'marked the requisition completed',
};

async function record(row, action, detail) {
  try {
    await query(
      `INSERT INTO audit_log (note_id, user_name, action, entity, entity_id, detail)
       VALUES ((SELECT id FROM approval_notes WHERE id = $1), 'Reqflow link', $2, 'reqflow_outbox', $3, $4)`,
      [row.note_id, action, row.id, JSON.stringify(detail)],
    );
  } catch (error) {
    console.error('[reqflow] audit:', error.message);
  }
}

let running = null;

/**
 * Sends what is due, oldest first. Updates for one requisition go in order: if
 * one has to wait, the later ones for that requisition wait behind it.
 */
export function sendPending() {
  if (!writebackEnabled()) return Promise.resolve({ sent: 0, failed: 0, waiting: 0 });
  if (running) return running;
  running = (async () => {
    const counts = { sent: 0, failed: 0, waiting: 0 };
    const rows = await many(
      `SELECT * FROM reqflow_outbox WHERE status = 'pending' ORDER BY id LIMIT ${BATCH}`,
    );
    const held = new Set();
    for (const row of rows) {
      if (held.has(row.requisition_source_id) || new Date(row.next_attempt_at) > new Date()) {
        held.add(row.requisition_source_id);
        counts.waiting += 1;
        continue;
      }
      const outcome = await send(row);
      const label = (LABEL[row.action] || (() => row.action))(row.payload);
      if (outcome.ok) {
        await query(
          `UPDATE reqflow_outbox SET status = 'sent', sent_at = now(), attempts = attempts + 1,
                  result = $2, last_error = NULL WHERE id = $1`,
          [row.id, JSON.stringify(outcome.result ?? null)],
        );
        await record(row, 'reqflow_sent', { what: label, requisition: row.requisition_source_id,
          changed: outcome.result?.changed ?? null, reason: outcome.result?.reason ?? null });
        counts.sent += 1;
        continue;
      }
      const attempts = Number(row.attempts) + 1;
      const giveUp = !outcome.retry || attempts >= MAX_ATTEMPTS;
      // 1, 2, 4 … minutes, at most an hour between tries.
      const waitMinutes = Math.min(60, 2 ** (attempts - 1));
      await query(
        `UPDATE reqflow_outbox SET status = $2, attempts = $3, last_error = $4,
                next_attempt_at = now() + ($5 || ' minutes')::interval WHERE id = $1`,
        [row.id, giveUp ? 'failed' : 'pending', attempts, outcome.error, String(waitMinutes)],
      );
      if (giveUp) {
        await record(row, 'reqflow_failed', { what: label, requisition: row.requisition_source_id, error: outcome.error });
        counts.failed += 1;
      } else {
        held.add(row.requisition_source_id);
        counts.waiting += 1;
      }
    }
    return counts;
  })().catch((error) => {
    console.error('[reqflow] send:', error.message);
    return { sent: 0, failed: 0, waiting: 0, error: error.message };
  }).finally(() => { running = null; });
  return running;
}

/** Sends soon, without holding up the request that queued the update. */
export function kickReqflow() {
  if (writebackEnabled()) setImmediate(() => { sendPending(); });
}

let timer = null;
/** Retries every two minutes while updates are switched on. */
export function startReqflowSender() {
  if (!writebackEnabled() || timer) return false;
  timer = setInterval(() => { sendPending(); }, 2 * 60 * 1000);
  timer.unref();
  setTimeout(() => { sendPending(); }, 5000).unref();
  return true;
}

/** Counts for the admin panel, and the latest problems. */
export async function outboxSummary() {
  const counts = await many(`SELECT status, COUNT(*)::int AS n FROM reqflow_outbox GROUP BY status`);
  const problems = await many(
    `SELECT id, note_id, note_no, requisition_source_id, action, payload, status, attempts, last_error, created_at
       FROM reqflow_outbox WHERE status = 'failed' OR (status = 'pending' AND attempts > 0)
      ORDER BY id DESC LIMIT 20`,
  );
  const by = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  return {
    enabled: writebackEnabled(), pending: by.pending || 0, sent: by.sent || 0, failed: by.failed || 0,
    problems: problems.map((p) => ({ ...p, label: (LABEL[p.action] || (() => p.action))(p.payload || {}) })),
  };
}

/** Puts failed updates back in the queue and sends them now. */
export async function retryFailed() {
  const result = await query(
    `UPDATE reqflow_outbox SET status = 'pending', attempts = 0, next_attempt_at = now()
      WHERE status = 'failed' RETURNING id`,
  );
  await query(`UPDATE reqflow_outbox SET next_attempt_at = now() WHERE status = 'pending'`);
  const sent = await sendPending();
  return { requeued: result.rowCount, ...sent };
}

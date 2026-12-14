// The approval chain, for documents other than the approval note itself.
//
// Pay Notes run the same chain as approval notes: Checker and Accounts in
// parallel, then Verification, then the Managing Director, then the Chairman.
// Each document type keeps its own step, comment and edit-request tables, so
// no approval-note query can ever pick up a Pay Note's steps.

import { one, many, query, tx } from './db.js';
import { httpError } from './middleware.js';
import { activeWorkflowStages, userHasOpenWorkflowStep, stepOpenTo } from './workflow-permissions.js';

export const STAGE_ORDER = [
  { type: 'check', status: 'pending_check', role: 'checker', label: 'Checking', group: 1 },
  { type: 'accounts', status: 'pending_check', role: 'accounts', label: 'Accounts', group: 1 },
  { type: 'verify', status: 'pending_verify', role: 'verifier', label: 'Verification', group: 2 },
  { type: 'approve_md', status: 'pending_approval', role: 'approver', label: 'Managing Director', group: 3 },
  { type: 'approve_chairman', status: 'pending_approval', role: 'approver', label: 'Chairman', group: 4 },
];

export const stageFor = (type) => STAGE_ORDER.find((stage) => stage.type === type) || null;

/**
 * Checks a stage-by-stage reviewer selection and returns the users per stage.
 * The rules match the approval note: role per stage, one MD, one Chairman.
 */
export async function resolveAssignments(assignments, stages = STAGE_ORDER) {
  if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) {
    throw httpError(400, 'Reviewer assignments must be provided as a stage-by-stage selection.');
  }
  const known = new Set(stages.map((stage) => stage.type));
  if (Object.keys(assignments).some((type) => !known.has(type))) {
    throw httpError(400, 'One or more reviewer stages are not valid. Refresh the page and try again.');
  }

  const assigned = new Map();
  for (const stage of stages) {
    const raw = assignments[stage.type];
    const requested = raw == null || raw === '' ? [] : (Array.isArray(raw) ? raw : [raw]);
    if (requested.length > 20) throw httpError(400, `Choose no more than 20 reviewers for the ${stage.label.toLowerCase()} stage.`);
    const ids = [...new Set(requested.map(Number))];
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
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
    if (stage.type === 'approve_md' && users.some((u) => !/managing director/i.test(`${u.designation || ''} ${u.full_name || ''}`))) {
      throw httpError(400, 'The first approver must be designated as the Managing Director.');
    }
    if (stage.type === 'approve_chairman' && users.some((u) => !/chairman/i.test(`${u.designation || ''} ${u.full_name || ''}`))) {
      throw httpError(400, 'The final approver must be designated as the Chairman.');
    }
    assigned.set(stage.type, users);
  }

  if (known.has('approve_md') && (assigned.get('approve_md') || []).length !== 1) {
    throw httpError(400, 'Choose exactly one Managing Director for the first approval signature.');
  }
  if (known.has('approve_chairman') && (assigned.get('approve_chairman') || []).length !== 1) {
    throw httpError(400, 'Choose exactly one Chairman for the final approval signature.');
  }
  const md = new Set((assigned.get('approve_md') || []).map((user) => user.id));
  if ((assigned.get('approve_chairman') || []).some((user) => md.has(user.id))) {
    throw httpError(400, 'The Managing Director and Chairman steps must be assigned to different people.');
  }
  return assigned;
}

/**
 * Reviewers to suggest for a new document, taken from the approval note's own
 * workflow so the same people sign the payment they approved.
 */
export function suggestedAssignments(noteSteps = [], stages = STAGE_ORDER) {
  const suggestion = {};
  for (const stage of stages) {
    const ids = noteSteps
      .filter((step) => step.step_type === stage.type && step.assignee_id)
      .map((step) => step.assignee_id);
    suggestion[stage.type] = [...new Set(ids)];
  }
  return suggestion;
}

/**
 * The engine for one document type.
 *
 *   docTable      the document table (status, current_stage, updated_at)
 *   fk            the foreign key column on the step tables
 *   stepsTable    steps (step_order, step_type, assignee_*, decision, ...)
 *   commentTable  optional comment history (fk, step_id, stage_type, ...)
 *   editTable     optional edit requests (fk, requested_by..., status)
 *   stages        the chain; defaults to the approval-note chain
 *
 * Table names are constants from the caller, never user input.
 */
export function createWorkflow({ docTable, fk, stepsTable, commentTable = null, editTable = null, stages = STAGE_ORDER }) {
  const stageOf = (type) => stages.find((stage) => stage.type === type) || null;
  const first = stages[0];

  async function insertSteps(docId, assigned) {
    await query(`DELETE FROM ${stepsTable} WHERE ${fk} = $1`, [docId]);
    for (const stage of stages) {
      const users = assigned.get(stage.type) || [];
      if (users.length) {
        for (const user of users) {
          await query(
            `INSERT INTO ${stepsTable} (${fk}, step_order, step_type, assignee_id, assignee_name, decision)
             VALUES ($1,$2,$3,$4,$5,'pending')`,
            [docId, stage.group, stage.type, user.id, user.full_name],
          );
        }
      } else {
        // An unassigned stage stays open to anyone holding the role.
        await query(
          `INSERT INTO ${stepsTable} (${fk}, step_order, step_type, decision) VALUES ($1,$2,$3,'pending')`,
          [docId, stage.group, stage.type],
        );
      }
    }
  }

  /** Starts the chain from the first stage with fresh steps. */
  async function start(docId, assigned) {
    await tx(async () => {
      await insertSteps(docId, assigned);
      await query(
        `UPDATE ${docTable} SET status = $2, current_stage = $3, submitted_at = now(), updated_at = now() WHERE id = $1`,
        [docId, first.status, first.type],
      );
    });
  }

  /** After requested edits: every stage signs again, with the same people. */
  async function restart(docId, user) {
    await tx(async () => {
      for (const stage of stages) {
        await query(`UPDATE ${stepsTable} SET step_order = $1 WHERE ${fk} = $2 AND step_type = $3`, [stage.group, docId, stage.type]);
      }
      await query(`UPDATE ${stepsTable} SET decision = 'pending', decided_at = NULL, comments = NULL WHERE ${fk} = $1`, [docId]);
      if (editTable) {
        await query(
          `UPDATE ${editTable} SET status = 'resubmitted', resubmitted_by = $1, resubmitted_at = now()
            WHERE ${fk} = $2 AND status = 'pending'`,
          [user.id, docId],
        );
      }
      await query(
        `UPDATE ${docTable} SET status = $2, current_stage = $3, submitted_at = now(), updated_at = now() WHERE id = $1`,
        [docId, first.status, first.type],
      );
    });
  }

  /** The stage and step a user is acting on, or an error saying why not. */
  function resolveStep(doc, user, requestedStage = null) {
    const open = activeWorkflowStages(doc);
    if (!open.length) throw httpError(409, 'This is not waiting on a decision.');
    const stage = stages.find((candidate) => open.includes(candidate.type)
      && (!requestedStage || candidate.type === requestedStage)
      && (user.role === 'admin' || candidate.role === user.role)
      && userHasOpenWorkflowStep(doc, user, [candidate.type]));
    if (!stage) throw httpError(403, 'There is no open approval step assigned to your role and account.');
    const pending = doc.steps.filter((s) => s.step_type === stage.type && s.decision === 'pending');
    const step = pending.find((s) => Number(s.assignee_id) === Number(user.id))
      || pending.find((s) => s.assignee_id == null)
      || (user.role === 'admin' || stepOpenTo(pending[0], user) ? pending[0] : null);
    if (!step) throw httpError(403, 'There is no decision pending for you at this stage.');
    return { stage, step };
  }

  /**
   * Records a decision. `gate(stage)` may throw to block an approval;
   * `onComplete()` runs inside the transaction once the last stage approves;
   * `onSendBack(decision)` replaces the default status change on a rejection
   * or hold.
   */
  async function decide(doc, user, { decision, comments, gate = null, onComplete = null, onSendBack = null }) {
    if (!['approved', 'rejected', 'on_hold'].includes(decision)) {
      throw httpError(400, 'The decision must be approved, rejected or on_hold.');
    }
    if (decision !== 'approved' && !comments) throw httpError(400, 'Write a comment explaining the decision.');

    const { stage, step } = resolveStep(doc, user);
    if (decision === 'approved' && gate) await gate(stage);
    const group = Number(step.step_order ?? stage.group);

    await tx(async () => {
      const updated = await query(
        `UPDATE ${stepsTable}
            SET decision = $1, comments = $2, decided_at = now(),
                assignee_id = COALESCE(assignee_id, $3), assignee_name = COALESCE(assignee_name, $4)
          WHERE id = $5 AND decision = 'pending' RETURNING id, decided_at`,
        [decision, comments, user.id, user.full_name, step.id],
      );
      if (!updated.rowCount) throw httpError(409, 'Someone has already acted on this step. Refresh to see its current status.');
      if (comments && commentTable) {
        await query(
          `INSERT INTO ${commentTable} (${fk}, step_id, stage_type, actor_name, decision, comment, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [doc.id, step.id, stage.type, user.full_name, decision, comments, updated.rows[0].decided_at],
        );
      }

      if (decision !== 'approved' && onSendBack) {
        await onSendBack(decision);
        return;
      }
      if (decision !== 'approved') {
        await query(
          `UPDATE ${docTable} SET status = $2, current_stage = CASE WHEN $2 = 'rejected' THEN NULL ELSE current_stage END,
                  updated_at = now() WHERE id = $1`,
          [doc.id, decision],
        );
        return;
      }

      const waiting = await one(
        `SELECT COUNT(*)::int AS count FROM ${stepsTable} WHERE ${fk} = $1 AND step_order = $2 AND decision = 'pending'`,
        [doc.id, group],
      );
      if (waiting.count > 0) return;

      const nextStep = await one(
        `SELECT step_type FROM ${stepsTable} WHERE ${fk} = $1 AND step_order > $2
          GROUP BY step_type ORDER BY MIN(step_order), MIN(id) LIMIT 1`,
        [doc.id, group],
      );
      const next = nextStep ? stageOf(nextStep.step_type) : null;
      if (next) {
        await query(
          `UPDATE ${docTable} SET status = $1, current_stage = $2, updated_at = now() WHERE id = $3`,
          [next.status, next.type, doc.id],
        );
      } else if (onComplete) {
        await onComplete();
      }
    });

    return { stage, step };
  }

  /** A reviewer sends the document back to its preparer with a request. */
  async function requestEdits(doc, user, { text, stageType = null, onRequest = null }) {
    if (!editTable) throw httpError(400, 'Edits cannot be requested here.');
    const requestText = String(text || '').trim();
    if (!requestText) throw httpError(400, 'Describe what the preparer needs to change.');
    if (requestText.length > 4000) throw httpError(400, 'Keep the edit request under 4,000 characters.');
    const { stage } = resolveStep(doc, user, stageType);

    await tx(async () => {
      await query(
        `INSERT INTO ${editTable} (${fk}, requested_by, requested_by_name, requested_by_role, stage_type, request_text)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [doc.id, user.id, user.full_name, user.role, stage.type, requestText],
      );
      if (onRequest) await onRequest();
      await query(`UPDATE ${docTable} SET status = 'on_hold', updated_at = now() WHERE id = $1`, [doc.id]);
    });
    return { stage, text: requestText };
  }

  /** Puts a held or rejected document back at the stage where it stopped. */
  async function resume(doc) {
    if (!['on_hold', 'rejected'].includes(doc.status)) throw httpError(409, 'Only a held or rejected item can be resumed.');
    const open = doc.steps
      .filter((step) => step.decision !== 'approved')
      .sort((a, b) => Number(a.step_order) - Number(b.step_order))[0];
    const stage = stageOf(open?.step_type) || first;
    const group = Number(open?.step_order ?? stage.group);

    await tx(async () => {
      await query(
        `UPDATE ${stepsTable} SET decision = 'pending', decided_at = NULL
          WHERE ${fk} = $1 AND step_order = $2 AND decision <> 'approved'`,
        [doc.id, group],
      );
      await query(
        `UPDATE ${docTable} SET status = $1, current_stage = $2, updated_at = now() WHERE id = $3`,
        [stage.status, stage.type, doc.id],
      );
    });
    return stage;
  }

  return { stages, start, restart, decide, requestEdits, resume, resolveStep, insertSteps };
}

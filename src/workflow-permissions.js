import { httpError } from './middleware.js';

const ROLE_BY_STAGE = {
  check: 'checker', accounts: 'accounts', verify: 'verifier', approve: 'approver',
  approve_md: 'approver', approve_chairman: 'approver',
};
const ACTIVE_STAGES_BY_STATUS = {
  pending_check: ['check', 'accounts'],
  pending_accounts: ['accounts'], // legacy notes already in the old sequential flow
  pending_verify: ['verify'],
  pending_approval: ['approve'],
};

export function activeWorkflowStages(note) {
  // Sequential groups: the MD and Chairman, and the closure sign-off.
  if (['pending_approval', 'pending_closure'].includes(note?.status)) {
    const pending = (note.steps || []).filter((step) => step.decision === 'pending');
    if (!pending.length) return [];
    const firstOrder = Math.min(...pending.map((step) => Number(step.step_order) || 0));
    const types = [...new Set(pending.filter((step) => Number(step.step_order) === firstOrder).map((step) => step.step_type))];
    if (types.length) return types;
    if ((note.steps || []).some((step) => step.step_type === 'approve')) return ['approve'];
  }
  return ACTIVE_STAGES_BY_STATUS[note?.status] || [];
}

/**
 * True when this user may act on this step: it is their role's, and it is
 * named to them or to nobody. Accounts is one desk: the Head of Accounts and
 * the shared Accounts login act for each other, so any Accounts user may
 * take an Accounts step, whoever it is named to.
 */
export function stepOpenTo(step, user) {
  if (!step || !user || ROLE_BY_STAGE[step.step_type] !== user.role) return false;
  return step.assignee_id == null || Number(step.assignee_id) === Number(user.id) || step.step_type === 'accounts';
}

export function userHasOpenWorkflowStep(note, user, stageTypes = activeWorkflowStages(note)) {
  if (user?.role === 'admin') return true;
  return (note?.steps || []).some((step) => stageTypes.includes(step.step_type)
    && step.decision === 'pending' && stepOpenTo(step, user));
}

export function canEditNoteAtStage(note, user) {
  if (!note || !user) return false;
  if (['approved', 'pending_closure', 'closed'].includes(note.status)) return false;
  if (['draft', 'on_hold', 'rejected'].includes(note.status)) {
    return user.role === 'admin' || (note.prepared_by != null && Number(note.prepared_by) === Number(user.id));
  }
  if (user.role === 'admin') return true;
  return userHasOpenWorkflowStep(note, user);
}

export function assertNoteEditable(note, user) {
  if (canEditNoteAtStage(note, user)) return;
  if (['draft', 'on_hold', 'rejected'].includes(note?.status)) {
    throw httpError(403, 'Only the preparer or an administrator can edit this note before submission.');
  }
  throw httpError(403, 'Only a reviewer assigned to an open approval stage can edit this note.');
}

export function assertAccountsStageEditable(note, user) {
  if (['admin', 'accounts'].includes(user?.role) && !['approved', 'pending_closure', 'closed'].includes(note?.status)) return;
  if (user?.role === 'preparer' && ['draft', 'on_hold', 'rejected'].includes(note?.status)
      && Number(note.prepared_by) === Number(user.id)) return;
  throw httpError(403, 'Only the preparer before submission or Accounts while the note is open can edit this information.');
}

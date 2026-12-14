import test from 'node:test';
import assert from 'node:assert/strict';
import { stepOpenTo, userHasOpenWorkflowStep } from '../src/workflow-permissions.js';

const head = { id: 4, role: 'accounts' };
const desk = { id: 7, role: 'accounts' };
const checker = { id: 2, role: 'checker' };
const otherChecker = { id: 3, role: 'checker' };

const note = (steps, status = 'pending_check') => ({ status, steps });

test('the Head of Accounts can act on an Accounts step named to the Accounts login', () => {
  const n = note([
    { step_type: 'check', decision: 'pending', assignee_id: 2 },
    { step_type: 'accounts', decision: 'pending', assignee_id: 7 },
  ]);
  assert.equal(userHasOpenWorkflowStep(n, head), true);
  assert.equal(userHasOpenWorkflowStep(n, desk), true);
});

test('the Accounts login can act on an Accounts step named to the Head of Accounts', () => {
  assert.equal(stepOpenTo({ step_type: 'accounts', decision: 'pending', assignee_id: 4 }, desk), true);
});

test('other stages stay with the person they are named to', () => {
  const n = note([{ step_type: 'check', decision: 'pending', assignee_id: 2 }]);
  assert.equal(userHasOpenWorkflowStep(n, checker), true);
  assert.equal(userHasOpenWorkflowStep(n, otherChecker), false);
});

test('an Accounts user still cannot act on another role\'s step', () => {
  assert.equal(stepOpenTo({ step_type: 'check', decision: 'pending', assignee_id: null }, head), false);
  assert.equal(stepOpenTo({ step_type: 'accounts', decision: 'pending', assignee_id: 7 }, checker), false);
});

test('an Accounts step that is not open yet gives nothing to act on', () => {
  const n = note([{ step_type: 'accounts', decision: 'pending', assignee_id: 7 }], 'pending_verify');
  assert.equal(userHasOpenWorkflowStep(n, head), false);
});

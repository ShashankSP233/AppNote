import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  REQFLOW_STAGE, approvalUpdate, setbackUpdate, request, send, writebackEnabled,
} from '../src/integrations/reqflow-writeback.js';

const note = { id: 9, note_no: 'YG/26-27/December/4', requisition_source: 'reqflow', requisition_source_id: '41' };
const at = new Date('2026-12-14T09:32:00Z'); // 15:02 in India

test('each AppNote stage maps to the agreed Reqflow stage', () => {
  assert.deepEqual(
    ['check', 'accounts', 'verify', 'approve_md', 'approve_chairman'].map((s) => REQFLOW_STAGE[s]),
    ['reviewed_purchase', 'accounts_reviewed', 'reviewed_person1', 'reviewed_md', 'reviewed_chairman'],
  );
});

test('an approval becomes a status update naming the note, stage, time and comment', () => {
  const update = approvalUpdate(note, 'accounts', 'Abhishek Agarwal', 'TDS checked', at);
  assert.equal(update.stage, 'accounts_reviewed');
  assert.equal(update.by_name, 'Abhishek Agarwal');
  assert.equal(update.notes, 'Approval Note YG/26-27/December/4 approved at Accounts in AppNote (14 Dec 2026, 15:02): TDS checked');
  assert.equal(approvalUpdate(note, 'nonsense', 'x'), null);
});

test('holds, rejections and send-backs get their own stages', () => {
  assert.equal(setbackUpdate(note, 'on_hold', 'verify', 'Harshada Save', 'Await drawing', at).notes,
    'Approval Note YG/26-27/December/4 put on hold at Verification in AppNote (14 Dec 2026, 15:02): Await drawing');
  assert.equal(setbackUpdate(note, 'sent_back', 'check', 'Saurabh Patki', 'Fix GST', at).stage, 'sent_back');
  assert.equal(setbackUpdate(note, 'rejected', 'approve_chairman', 'Chairman', 'No', at).stage, 'rejected');
  assert.equal(setbackUpdate(note, 'approved', 'check', 'x'), null);
});

test('each queued action goes to its Reqflow route', () => {
  const row = (action) => request({ action, requisition_source_id: '41' });
  assert.deepEqual(row('link_note'), ['POST', '/appnote/requisitions/41/approval-note']);
  assert.deepEqual(row('unlink_note'), ['DELETE', '/appnote/requisitions/41/approval-note']);
  assert.deepEqual(row('status_update'), ['POST', '/appnote/requisitions/41/status-update']);
  assert.deepEqual(row('complete'), ['POST', '/appnote/requisitions/41/complete']);
});

test('the switch is off unless ALLOW_REQFLOW_EDITS is true', () => {
  const before = process.env.ALLOW_REQFLOW_EDITS;
  try {
    for (const value of [undefined, '', 'false', 'no', '0']) {
      if (value === undefined) delete process.env.ALLOW_REQFLOW_EDITS; else process.env.ALLOW_REQFLOW_EDITS = value;
      assert.equal(writebackEnabled(), false, String(value));
    }
    for (const value of ['true', 'True', ' TRUE ', '1', 'yes']) {
      process.env.ALLOW_REQFLOW_EDITS = value;
      assert.equal(writebackEnabled(), true, value);
    }
  } finally {
    if (before === undefined) delete process.env.ALLOW_REQFLOW_EDITS; else process.env.ALLOW_REQFLOW_EDITS = before;
  }
});

test('sending: the key goes in the header, and failures say whether to retry', async () => {
  const seen = [];
  let answer = { status: 201, body: { changed: true } };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, key: req.headers['x-appnote-api-key'], body: JSON.parse(body || 'null') });
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const saved = { base: process.env.REQFLOW_API_BASE_URL, key: process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY };
  process.env.REQFLOW_API_BASE_URL = `http://127.0.0.1:${server.address().port}/api/`;
  process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY = 'k'.repeat(40);
  const row = { action: 'status_update', requisition_source_id: '41', payload: { stage: 'reviewed_md', notes: 'x', by_name: 'MD' } };
  try {
    assert.deepEqual(await send(row), { ok: true, result: { changed: true } });
    assert.deepEqual(seen[0], { method: 'POST', url: '/api/appnote/requisitions/41/status-update', key: 'k'.repeat(40), body: row.payload });

    answer = { status: 404, body: { error: 'Requisition not found' } };
    const missing = await send(row);
    assert.equal(missing.ok, false);
    assert.equal(missing.retry, false);
    assert.match(missing.error, /404: Requisition not found/);

    answer = { status: 503, body: { error: 'busy' } };
    assert.equal((await send(row)).retry, true);

    process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY = 'short';
    const unset = await send(row);
    assert.equal(unset.retry, true);
    assert.match(unset.error, /not set/);
    assert.equal(seen.length, 3);
  } finally {
    server.close();
    for (const [name, value] of [['REQFLOW_API_BASE_URL', saved.base], ['APPNOTE_REQFLOW_DOWNLOAD_API_KEY', saved.key]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('an unreachable Reqflow is retried later', async () => {
  const saved = { base: process.env.REQFLOW_API_BASE_URL, key: process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY };
  process.env.REQFLOW_API_BASE_URL = 'http://127.0.0.1:9/api';
  process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY = 'k'.repeat(40);
  try {
    const outcome = await send({ action: 'complete', requisition_source_id: '41', payload: { note_number: 'X' } });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.retry, true);
  } finally {
    for (const [name, value] of [['REQFLOW_API_BASE_URL', saved.base], ['APPNOTE_REQFLOW_DOWNLOAD_API_KEY', saved.key]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

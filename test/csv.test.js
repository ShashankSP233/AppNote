// The spreadsheet downloads: fields Excel reads as intended, and nothing it would run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { csvField, toCsv, csvNumber, csvDate } from '../public/list-table.js';

test('plain values pass through; numbers have no separators', () => {
  assert.equal(csvField('Port Expansion'), 'Port Expansion');
  assert.equal(csvField(32051520), '32051520');
  assert.equal(csvField(4033.61), '4033.61');
  assert.equal(csvField(null), '');
  assert.equal(csvField(undefined), '');
  assert.equal(csvField(true), 'Yes');
});

test('commas, quotes and line breaks are quoted', () => {
  assert.equal(csvField('Jogighopa / Dhubri, Assam'), '"Jogighopa / Dhubri, Assam"');
  assert.equal(csvField('6" pipe'), '"6"" pipe"');
  assert.equal(csvField('two\nlines'), '"two\nlines"');
});

test('text Excel would run as a formula stays text', () => {
  assert.equal(csvField('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvField('+91 98'), "'+91 98");
  assert.equal(csvField('-sum'), "'-sum");
  assert.equal(csvField('@cmd'), "'@cmd");
  assert.equal(csvField(-250), '-250', 'a real negative number is left alone');
});

test('the file has a byte-order mark, a header and CRLF rows', () => {
  const csv = toCsv([{ label: 'Note', value: (r) => r.no }, { label: 'Value (₹)', value: (r) => csvNumber(r.v) }],
    [{ no: 'A/1', v: '1200.50' }, { no: 'A/2', v: null }]);
  assert.equal(csv, '﻿Note,Value (₹)\r\nA/1,1200.5\r\nA/2,\r\n');
});

test('numbers and dates from the API', () => {
  assert.equal(csvNumber('491643.00'), 491643);
  assert.equal(csvNumber(''), null);
  assert.equal(csvNumber('abc'), null);
  assert.equal(csvDate('2026-12-11'), '2026-12-11');
  assert.equal(csvDate(null), null);
  // A moment in time becomes the local calendar day it fell on.
  const late = new Date(2026, 11, 11, 23, 30);
  assert.equal(csvDate(late.toISOString()), '2026-12-11');
});

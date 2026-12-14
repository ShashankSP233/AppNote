import test from 'node:test';
import assert from 'node:assert/strict';
import { createThrottle } from '../src/login-throttle.js';

const limits = { user: 3, ip: 5, windowMs: 1000, lockMs: 2000 };

function clock(start = 0) {
  let time = start;
  return { now: () => time, advance: (ms) => { time += ms; } };
}

test('a username is locked after too many wrong passwords, and freed after the lock', () => {
  const c = clock();
  const t = createThrottle({ limits, now: c.now });
  t.fail('Saurabh', '1.1.1.1');
  t.fail('saurabh', '1.1.1.1');
  assert.equal(t.blockedFor('saurabh', '1.1.1.1'), 0);
  t.fail(' SAURABH ', '1.1.1.1');
  assert.equal(t.blockedFor('saurabh', '2.2.2.2'), 2000, 'the name is locked from any address');
  c.advance(1500);
  assert.equal(t.blockedFor('saurabh', '2.2.2.2'), 500);
  c.advance(600);
  assert.equal(t.blockedFor('saurabh', '2.2.2.2'), 0);
});

test('failures spread out beyond the window do not add up', () => {
  const c = clock();
  const t = createThrottle({ limits, now: c.now });
  t.fail('md', 'a'); t.fail('md', 'a');
  c.advance(1200);
  t.fail('md', 'a');
  assert.equal(t.blockedFor('md', 'a'), 0);
});

test('a correct password clears the count for that name', () => {
  const t = createThrottle({ limits, now: () => 0 });
  t.fail('vipul', 'a'); t.fail('vipul', 'a');
  t.succeed('Vipul');
  t.fail('vipul', 'a'); t.fail('vipul', 'a');
  assert.equal(t.blockedFor('vipul', 'b'), 0);
});

test('one address guessing many names is locked too', () => {
  const t = createThrottle({ limits, now: () => 0 });
  for (const name of ['a', 'b', 'c', 'd', 'e']) t.fail(name, '9.9.9.9');
  assert.ok(t.blockedFor('someone-else', '9.9.9.9') > 0);
  assert.equal(t.blockedFor('someone-else', '8.8.8.8'), 0);
});

test('old entries are dropped', () => {
  const c = clock();
  const t = createThrottle({ limits, now: c.now });
  t.fail('x', 'a');
  c.advance(5000);
  t.blockedFor('y', 'b');
  assert.equal(t.size(), 0);
});

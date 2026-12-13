import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_BYTES_MAX, ASK_MAX, ASKERS_MAX, HOLD_AGAIN_MS, MISS_MS, PER_ASKER_MAX, ROUND_MAX, WAIT_MS, WAITING_MAX, ask, keyOf, markRound, newHolder, nextRound, readAsk, recordOf, waitingCount } from '../lib/holder.mjs';

// A record's hash: 39 bytes. `n` tells them apart.
const record = (n) => { const bytes = new Uint8Array(39); bytes[0] = 132; bytes[1] = 41; bytes[2] = 36; bytes[3] = n & 255; bytes[4] = (n >> 8) & 255; bytes[5] = (n >> 16) & 255; return bytes; };
const keys = (records) => records.map(keyOf);

const text = (bytes) => `u${Buffer.from(bytes).toString('base64url')}`;
const wire = (payload) => Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));

test('an ask is read only when it is well formed', () => {
  assert.equal(text(record(1)).length, 53);
  assert.deepEqual(keys(readAsk(wire({ kind: 'hold', records: [text(record(1)), text(record(2))] }))), keys([record(1), record(2)]));
  assert.deepEqual(keys([recordOf(text(record(7)))]), keys([record(7)]));
  assert.equal(readAsk(wire({ kind: 'held', records: [text(record(1))] })), null);
  assert.equal(readAsk(wire({ kind: 'hold', records: [] })), null);
  assert.equal(readAsk(wire({ kind: 'hold', records: [text(new Uint8Array(39))] })), null, 'not an action hash');
  assert.equal(readAsk(wire({ kind: 'hold', records: [text(record(1)), 7] })), null, 'one bad record drops the ask');
  assert.equal(readAsk(wire({ kind: 'hold', records: Array.from({ length: ASK_MAX + 1 }, (_, n) => text(record(n))) })), null, 'too many');
  assert.equal(readAsk(wire('not json')), null);
  assert.equal(readAsk(wire('null')), null);
  assert.equal(readAsk(Buffer.alloc(ASK_BYTES_MAX + 1, 32)), null, 'too long to read');
  assert.equal(readAsk(null), null);
});

test('each record goes into a round once, and leaves when it is held', () => {
  const holder = newHolder();
  assert.equal(ask(holder, 'a', [record(1), record(2)], 0), true);
  assert.equal(ask(holder, 'a', [record(1)], 1), false, 'asked already');
  assert.equal(ask(holder, 'b', [record(2), record(3)], 2), true);
  const first = nextRound(holder, 3);
  assert.deepEqual(keys(first).sort(), keys([record(1), record(2), record(3)]).sort());
  // The node had only the first two: the third sits out, then has its turn again.
  markRound(holder, first, [record(1), record(2)], 3);
  assert.deepEqual(nextRound(holder, 4), [], 'not here a moment ago: it sits out');
  assert.deepEqual(keys(nextRound(holder, 3 + MISS_MS - 60000)), keys([record(3)]), 'the round after next at the latest');
  assert.equal(ask(holder, 'c', [record(1)], 5), false, 'held already: not held twice');
  assert.equal(ask(holder, 'c', [record(1)], 3 + HOLD_AGAIN_MS), true, 'held long ago: held again, so its word can be found');
  markRound(holder, [record(3), record(1)], [record(3), record(1)], 3 + HOLD_AGAIN_MS);
  assert.deepEqual(nextRound(holder, 4 + HOLD_AGAIN_MS), []);
  assert.equal(waitingCount(holder), 0);
});

test('a round is shared between askers, so a flood delays and never crowds out', () => {
  const holder = newHolder();
  // One asker floods: only its newest PER_ASKER_MAX stay.
  for (let n = 0; n < 1000; n += ASK_MAX) ask(holder, 'flood', Array.from({ length: ASK_MAX }, (_, i) => record(10000 + n + i)), 0);
  assert.equal(waitingCount(holder), PER_ASKER_MAX);
  // Many small askers come after it, one record each.
  for (let n = 0; n < 400; n += 1) ask(holder, `small-${n}`, [record(n)], 1);
  const round = keys(nextRound(holder, 2));
  assert.equal(round.length, ROUND_MAX);
  for (let n = 0; n < 400; n += 1) assert.ok(round.includes(keyOf(record(n))), `the small asker ${n} is in the first round`);
});

test('many askers naming records that are nowhere cannot keep an honest one out', () => {
  const holder = newHolder();
  for (let n = 0; n < ROUND_MAX; n += 1) ask(holder, `nowhere-${n}`, [record(50000 + n)], 0);
  ask(holder, 'honest', [record(1)], 1);
  const first = nextRound(holder, 2);
  assert.equal(first.length, ROUND_MAX);
  markRound(holder, first, first.filter((r) => keyOf(r) === keyOf(record(1))), 2);
  // Whether or not the honest one was in the first round, it is in the second: the missing sit out.
  const second = keys(nextRound(holder, 3));
  if (!keys(first).includes(keyOf(record(1)))) assert.deepEqual(second, keys([record(1)]));
  else assert.deepEqual(second, []);
  // And the turn moves on each round, so nobody is always last.
  const turns = newHolder();
  for (let n = 0; n < ROUND_MAX + 10; n += 1) ask(turns, `asker-${n}`, [record(n)], 0);
  const one = new Set(keys(nextRound(turns, 1)));
  const two = new Set(keys(nextRound(turns, 1)));
  assert.ok(!one.has(keyOf(record(ROUND_MAX + 5))) && two.has(keyOf(record(ROUND_MAX + 5))), 'left out of one round, in the next');
});

test('room is made by an asker picked by chance, never the one who just asked, and what waited too long is let go', () => {
  const holder = newHolder();
  for (let n = 0; n < ASKERS_MAX; n += 1) ask(holder, `asker-${n}`, [record(n)], 0);
  assert.equal(ask(holder, 'one-more', [record(999999)], 0, () => 0.5), true, 'a new asker is never turned away');
  assert.equal(holder.waiting.size, ASKERS_MAX);
  assert.ok(holder.waiting.has('one-more') && holder.waiting.has('asker-0') && !holder.waiting.has(`asker-${ASKERS_MAX / 2}`), 'one picked by chance gave way');
  // Over all askers the records are capped too, and whoever asked last is still there.
  const full = newHolder();
  for (let n = 0; n < 200; n += 1) for (const base of [0, 100]) ask(full, `big-${n}`, Array.from({ length: ASK_MAX }, (_, i) => record(n * 1000 + base + i)), 0);
  assert.ok(waitingCount(full) <= WAITING_MAX);
  assert.ok(full.waiting.has('big-199'));
  // A record that sat out a round is not counted as missed again by a round it was not in.
  const sits = newHolder();
  ask(sits, 'a', [record(1)], 0);
  markRound(sits, nextRound(sits, 0), [], 0);
  markRound(sits, [record(1)], [], 1);
  assert.equal(sits.waiting.get('a').get(keyOf(record(1))).misses, 1);
  assert.equal(nextRound(holder, WAIT_MS + 1).length, 0, 'never arrived here in an hour: let go');
  assert.equal(waitingCount(holder), 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_BYTES_MAX, ASK_MAX, ASKERS_MAX, PER_ASKER_MAX, ROUND_MAX, WAIT_MS, ask, keyOf, markHeld, newHolder, nextRound, readAsk, recordOf, waitingCount } from '../lib/holder.mjs';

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
  assert.deepEqual(keys(nextRound(holder, 3)).sort(), keys([record(1), record(2), record(3)]).sort());
  // The node had only the first two: the third waits for the next round.
  markHeld(holder, [record(1), record(2)]);
  assert.deepEqual(keys(nextRound(holder, 4)), keys([record(3)]));
  assert.equal(ask(holder, 'c', [record(1)], 5), false, 'held already: not held twice');
  markHeld(holder, [record(3)]);
  assert.deepEqual(nextRound(holder, 6), []);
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
  assert.equal(round.filter((key) => !Array.from({ length: 400 }, (_, n) => keyOf(record(n))).includes(key)).length, ROUND_MAX - 400, 'the flood gets what room is left');
});

test('askers are capped, and what waited too long is let go', () => {
  const holder = newHolder();
  for (let n = 0; n < ASKERS_MAX; n += 1) ask(holder, `asker-${n}`, [record(n)], 0);
  assert.equal(ask(holder, 'one-more', [record(999999)], 0), false, 'no room for another asker');
  assert.equal(ask(holder, 'asker-0', [record(500000)], 0), true, 'one already here may still ask');
  assert.equal(nextRound(holder, WAIT_MS + 1).length, 0, 'never arrived here in an hour: let go');
  assert.equal(waitingCount(holder), 0);
  assert.equal(ask(holder, 'one-more', [record(999999)], WAIT_MS + 2), true, 'and there is room again');
});

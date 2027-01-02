import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_BYTES_MAX, ASK_MAX, ASKERS_MAX, HOLD_AGAIN_MS, HOLD_EVERY_MS, MISS_MS, PER_ASKER_MAX, ROUND_MAX, ROUND_SOONEST_MS, ROUNDS_KEPT_FIRST, ROUNDS_KEPT_MAX, WAIT_MS, WAITING_MAX, ask, beginRound, keyOf, markRound, newHolder, nextRound, readAsk, recordOf, roundDue, waitingCount } from '../lib/holder.mjs';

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
  assert.deepEqual(keys(nextRound(holder, 3 + MISS_MS[0])), keys([record(3)]), 'it may have been on its way: soon again');
  assert.equal(ask(holder, 'c', [record(1)], 5), false, 'held already: not held twice');
  assert.equal(ask(holder, 'c', [record(1)], 3 + HOLD_AGAIN_MS), true, 'held long ago: held again, so its word can be found');
  markRound(holder, [record(3), record(1)], [record(3), record(1)], 3 + HOLD_AGAIN_MS);
  assert.deepEqual(nextRound(holder, 4 + HOLD_AGAIN_MS), []);
  assert.equal(waitingCount(holder), 0);
});

test('a round comes soon after an ask, and no more of them over a day than one every ten minutes', () => {
  const MINUTE = 60 * 1000;
  const holder = newHolder();
  // One day of an agent that looks each minute, from `start`; `asks` gives what is asked in a minute.
  const day = (start, asks) => {
    const at = [];
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      const now = start + minute * MINUTE;
      for (const n of asks(minute)) ask(holder, `asker-${n}`, [record(n)], now - 1000);
      if (!roundDue(holder, now)) continue;
      beginRound(holder, now);
      const round = nextRound(holder, now);
      assert.ok(round.length > 0, 'a round has something in it');
      markRound(holder, round, round, now);
      at.push(minute);
    }
    return at;
  };
  // Nothing asked: nothing written. Something now and then: in the next look.
  assert.deepEqual(day(0, () => []), []);
  assert.deepEqual(day(24 * 60 * MINUTE, (minute) => (minute % 60 === 7 ? [minute] : [])), Array.from({ length: 24 }, (_, hour) => hour * 60 + 7));
  // Something new every minute: the kept rounds go first, then one every ten minutes, and everything is held.
  const busy = day(48 * 60 * MINUTE, (minute) => [100000 + minute]);
  assert.ok(busy.length <= 24 * 6 + ROUNDS_KEPT_MAX && busy.length >= 24 * 6, `${busy.length}`);
  assert.deepEqual(busy.slice(0, 5), [0, 1, 2, 3, 4]);
  assert.equal(Math.max(...busy.slice(1).map((minute, i) => minute - busy[i])), HOLD_EVERY_MS / MINUTE, 'never longer than before');
});

test('a round is not had for nothing', () => {
  const holder = newHolder();
  ask(holder, 'a', [record(1)], 0);
  assert.equal(roundDue(holder, 0), true);
  beginRound(holder, 0);
  // Not here yet: it sits out, comes back soon, and then less and less often.
  const turns = [];
  markRound(holder, nextRound(holder, 0), [], 0);
  for (let now = 60000; now <= WAIT_MS + 60000; now += 60000) {
    if (!roundDue(holder, now)) continue;
    beginRound(holder, now);
    turns.push(now / 60000);
    markRound(holder, nextRound(holder, now), [], now);
  }
  assert.deepEqual(turns.slice(0, 2), [1, 10], 'the two it starts with, then one in ten minutes');
  assert.ok(turns.length <= 6 && MISS_MS.every((ms, i) => i === 0 || ms > MISS_MS[i - 1]));
  // One that starts again and again has little to write with, and two rounds never come close together.
  const fresh = newHolder();
  for (let n = 0; n < 10; n += 1) ask(fresh, `b-${n}`, [record(n)], 0);
  beginRound(fresh, 1000);
  assert.equal(roundDue(fresh, 1000 + ROUND_SOONEST_MS - 1), false);
  assert.equal(roundDue(fresh, 1000 + ROUND_SOONEST_MS), true);
  for (let n = 1; n < ROUNDS_KEPT_FIRST; n += 1) beginRound(fresh, 1000);
  assert.equal(roundDue(fresh, 5 * 60000), false, 'none left');
  // A clock set back gives nothing and stops nothing.
  const back = newHolder();
  ask(back, 'a', [record(1)], 0);
  assert.equal(roundDue(back, 100 * HOLD_EVERY_MS), false, 'that ask is long over');
  ask(back, 'a', [record(2)], 50);
  assert.equal(roundDue(back, 50), true);
  assert.equal(back.kept, ROUNDS_KEPT_FIRST);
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

// ── the list of nodes, handed over by a node ─────────────────────────────────

const listAsk = (payload) => Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
const NONCE = '0123456789abcdef0123456789abcdef';
// An ask exactly as a Vault writes it (the Vault's own tests hold the same text).
const VAULT_ASK = `{"channel":"staging","kind":"manifest","nonce":"${NONCE}","secret":"${'ab'.repeat(64)}"}`;

test('an ask for the list names its channel and a nonce, and may carry the secret its answer needs', async () => {
  const { readListAsk, LIST_ASK_BYTES_MAX } = await import('../lib/holder.mjs');
  assert.deepEqual(readListAsk(listAsk({ kind: 'manifest', channel: 'staging', nonce: NONCE })), { channel: 'staging', nonce: NONCE, secret: null });
  const read = readListAsk(listAsk(VAULT_ASK));
  assert.equal(read.channel, 'staging');
  assert.equal(read.nonce, NONCE);
  assert.equal(Buffer.from(read.secret).toString('hex'), 'ab'.repeat(64));
  assert.equal(read.secret.length, 64);
  // What is no such ask: another kind, no channel, a channel that is no name, no nonce or one that is not 16 bytes of hex, a secret that is not 64 bytes of hex, too long, not JSON.
  const ok = { kind: 'manifest', channel: 'stable', nonce: NONCE };
  for (const wrong of [{ ...ok, kind: 'hold' }, { kind: 'manifest', nonce: NONCE }, { ...ok, channel: 'Stable!' }, { ...ok, channel: '' }, { ...ok, channel: 7 },
    { kind: 'manifest', channel: 'stable' }, { ...ok, nonce: 'ab' }, { ...ok, nonce: NONCE.toUpperCase() }, { ...ok, nonce: 5 },
    { ...ok, secret: 'ab' }, { ...ok, secret: 'AB'.repeat(64) }, { ...ok, secret: 5 }, 'not json', '[]', 'null']) {
    assert.equal(readListAsk(listAsk(wrong)), null, JSON.stringify(wrong));
  }
  assert.equal(readListAsk(listAsk({ ...ok, more: 'x'.repeat(LIST_ASK_BYTES_MAX) })), null);
  assert.equal(readListAsk(null), null);
  // An ask to hold is not read as one, and the other way round.
  assert.equal(readAsk(listAsk(ok)), null);
});

const MANIFEST = { v: 1, channel: 'staging', sequence: 31, share: 0.22, holders: { need: 2, keys: ['uhCAk1', 'uhCAk2'] }, signature: { signer: 'did:flowsta:x', sig: 'abc' } };

test('a node answers with the manifest it runs by and the nonce of the ask, for its own channel only', async () => {
  const { listAnswer, LIST_BYTES_MAX } = await import('../lib/holder.mjs');
  const answer = JSON.parse(Buffer.from(listAnswer(MANIFEST, 'staging', NONCE)).toString('utf8'));
  assert.deepEqual(answer, { kind: 'manifest', nonce: NONCE, manifest: MANIFEST }, 'handed over as it was signed, nothing added or left out');
  assert.equal(listAnswer(MANIFEST, 'stable', NONCE), null, 'never for a channel it does not run by');
  assert.equal(listAnswer(null, 'staging', NONCE), null);
  assert.equal(listAnswer('staging', 'staging', NONCE), null);
  assert.equal(listAnswer({ ...MANIFEST, pad: 'x'.repeat(LIST_BYTES_MAX + 200) }, 'staging', NONCE), null, 'too long for a Vault to take');
});

test('answers are capped for one asker and over all askers', async () => {
  const { mayAnswerList, newListAnswers, LIST_ANSWERS_A_MINUTE, LIST_ASKER_EVERY_MS } = await import('../lib/holder.mjs');
  const T = 1_800_000_000_000;
  const answers = newListAnswers();
  assert.equal(mayAnswerList(answers, 'a', T), true);
  assert.equal(mayAnswerList(answers, 'a', T + 1), false, 'the same asker again at once');
  assert.equal(mayAnswerList(answers, 'a', T + LIST_ASKER_EVERY_MS - 1), false);
  assert.equal(mayAnswerList(answers, 'a', T + LIST_ASKER_EVERY_MS), true);
  // Many askers in one minute: no more than the cap are answered.
  const flood = newListAnswers();
  let answered = 0;
  for (let i = 0; i < 2000; i++) if (mayAnswerList(flood, `asker-${i}`, T + i)) answered += 1;
  assert.equal(answered, LIST_ANSWERS_A_MINUTE);
  // An asker that was refused was not counted: within that same minute it is still not held to "once a minute",
  // only to the cap over all, so it is answered as soon as the first answers are a minute old.
  assert.equal(flood.last.has('asker-1999'), false);
  assert.equal(mayAnswerList(flood, 'asker-1999', T + 60 * 1000), true);
  assert.equal(mayAnswerList(flood, 'asker-0', T + 60 * 1000 + 1), true, 'and one answered a minute ago is answered again');
  // What is remembered stays bounded by the cap, and a clock set back forgets and does not refuse for good.
  assert.ok(flood.last.size <= LIST_ANSWERS_A_MINUTE && flood.recent.length <= LIST_ANSWERS_A_MINUTE);
  const back = newListAnswers();
  assert.equal(mayAnswerList(back, 'a', T), true);
  assert.equal(mayAnswerList(back, 'a', T - 10 * 60 * 1000), true);
});

test('an ask as a Vault writes it is answered once, with its secret passed on; one that cannot be answered uses no cap', async () => {
  const { answerListAsk, newListAnswers, LIST_ANSWERS_A_MINUTE, LIST_BYTES_MAX } = await import('../lib/holder.mjs');
  const T = 1_800_000_000_000;
  const answers = newListAnswers();
  const answer = answerListAsk(answers, MANIFEST, listAsk(VAULT_ASK), 'vault', T);
  assert.deepEqual(JSON.parse(Buffer.from(answer.signal).toString('utf8')), { kind: 'manifest', nonce: NONCE, manifest: MANIFEST });
  assert.equal(Buffer.from(answer.secret).toString('hex'), 'ab'.repeat(64));
  assert.equal(answerListAsk(answers, MANIFEST, listAsk(VAULT_ASK), 'vault', T + 5), null, 'the same asker again at once');
  // Another channel, no manifest, not an ask: nothing goes back and nothing is counted.
  const idle = newListAnswers();
  assert.equal(answerListAsk(idle, MANIFEST, listAsk({ kind: 'manifest', channel: 'stable', nonce: NONCE }), 'x', T), null);
  assert.equal(answerListAsk(idle, null, listAsk(VAULT_ASK), 'x', T), null);
  assert.equal(answerListAsk(idle, MANIFEST, listAsk('not json'), 'x', T), null);
  assert.equal(idle.last.size, 0);
  assert.equal(idle.recent.length, 0);
  assert.equal(answerListAsk(idle, { ...MANIFEST, pad: 'x'.repeat(LIST_BYTES_MAX + 200) }, listAsk(VAULT_ASK), 'x', T), null, 'a manifest too long to hand over');
  assert.equal(idle.last.size, 0);
  assert.equal(idle.recent.length, 0);
  assert.ok(answerListAsk(idle, MANIFEST, listAsk(VAULT_ASK), 'x', T), 'and that asker is still answered');
  // Over all askers: no more than the cap in a minute, and answered again in the next.
  const flood = newListAnswers();
  let answered = 0;
  for (let i = 0; i < 1000; i++) if (answerListAsk(flood, MANIFEST, listAsk(VAULT_ASK), `asker-${i}`, T + i)) answered += 1;
  assert.equal(answered, LIST_ANSWERS_A_MINUTE);
  assert.ok(answerListAsk(flood, MANIFEST, listAsk(VAULT_ASK), 'late', T + 61 * 1000));
});

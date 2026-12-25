import { test } from 'node:test';
import assert from 'node:assert/strict';
import { droppedRequests, answeringVerdict, waitBetween, DROPPED, READ_SECONDS, FULL_AT } from '../lib/answering.mjs';

const MIN = 60_000;
const NOW = Date.parse('2026-12-25T15:30:00Z');
const STARTED = NOW - 3 * 24 * 60 * MIN;

/** Docker-timestamped log lines, as the conductor writes them (coloured level and field names). */
function logOf(secondsAgo) {
  const lines = [];
  for (const s of secondsAgo) {
    const at = new Date(NOW - s * 1000).toISOString();
    lines.push(`${at} \x1b[2m${at}\x1b[0m \x1b[32m INFO\x1b[0m kitsune2_core::factories::core_fetch::message_handler: ${DROPPED} \x1b[3merr\x1b[0m\x1b[2m=\x1b[0mFull((Request, Url))`);
    lines.push(`${at} WARN kitsune2_gossip::timeout: Initiated round timed out`);
  }
  return lines.join('\n');
}

test('counts the dropped requests of the read, and only those inside it', () => {
  assert.equal(droppedRequests(logOf([1, 30, 119]), { now: NOW }), 3);
  assert.equal(droppedRequests(logOf([1, READ_SECONDS + 5]), { now: NOW }), 1, 'an older line is not counted');
  assert.equal(droppedRequests(logOf([-30]), { now: NOW }), 0, 'nor one from the future');
  assert.equal(droppedRequests('', { now: NOW }), 0);
  assert.equal(droppedRequests(undefined, { now: NOW }), 0);
  assert.equal(droppedRequests(`no time here ${DROPPED}`, { now: NOW }), 0, 'a line without a time');
});

test('a quiet conductor: no restart, and no run kept', () => {
  const v = answeringVerdict(0, { now: NOW, startedAt: STARTED, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 5 * MIN });
  assert.equal(v.restart, false);
  assert.equal(v.fullSince, null);
  assert.equal(answeringVerdict(FULL_AT - 1, { now: NOW, startedAt: STARTED }).fullSince, null, 'a short overflow is not a stuck queue');
});

test('the first full check starts the run and restarts nothing', () => {
  const v = answeringVerdict(5000, { now: NOW, startedAt: STARTED });
  assert.equal(v.restart, false);
  assert.equal(v.fullSince, NOW);
});

test('full from check to check for 15 minutes: restart', () => {
  const since = NOW - 15 * MIN;
  assert.equal(answeringVerdict(5000, { now: NOW - 5 * MIN, startedAt: STARTED, fullSince: since, lastCheckAt: NOW - 10 * MIN }).restart, false, '10 minutes is not yet enough');
  const v = answeringVerdict(5000, { now: NOW, startedAt: STARTED, fullSince: since, lastCheckAt: NOW - 5 * MIN });
  assert.equal(v.restart, true);
  assert.equal(v.fullSince, since);
  assert.match(v.reason, /full for 15 min \(5000 dropped in 120 s\)/);
});

test('a missed check starts the run again', () => {
  const v = answeringVerdict(5000, { now: NOW, startedAt: STARTED, fullSince: NOW - 60 * MIN, lastCheckAt: NOW - 30 * MIN });
  assert.equal(v.restart, false);
  assert.equal(v.fullSince, NOW);
  assert.equal(answeringVerdict(5000, { now: NOW, startedAt: STARTED, fullSince: NOW - 60 * MIN }).fullSince, NOW, 'no earlier check known');
});

test('a run from before the conductor started does not count', () => {
  const v = answeringVerdict(5000, { now: NOW, startedAt: NOW - 40 * MIN, fullSince: NOW - 60 * MIN, lastCheckAt: NOW - 5 * MIN });
  assert.equal(v.restart, false);
  assert.equal(v.fullSince, NOW);
});

test('never within 30 minutes of a start', () => {
  const startedAt = NOW - 25 * MIN;
  const v = answeringVerdict(5000, { now: NOW, startedAt, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 5 * MIN });
  assert.equal(v.restart, false);
  assert.equal(v.fullSince, NOW - 20 * MIN, 'the run is kept');
  assert.match(v.reason, /started less than 30 minutes ago/);
});

test('never twice in 2 hours', () => {
  const o = { now: NOW, startedAt: NOW - 100 * MIN, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 5 * MIN };
  assert.equal(answeringVerdict(5000, { ...o, restarts: [NOW - 100 * MIN] }).restart, false);
  assert.equal(answeringVerdict(5000, { ...o, restarts: [NOW - 121 * MIN] }).restart, true);
});

test('the wait doubles with each restart of the last day', () => {
  const H = 60 * MIN;
  assert.equal(waitBetween([], NOW), 2 * H);
  assert.equal(waitBetween([NOW - 3 * H], NOW), 2 * H);
  assert.equal(waitBetween([NOW - 5 * H, NOW - 3 * H], NOW), 4 * H);
  assert.equal(waitBetween([NOW - 9 * H, NOW - 5 * H, NOW - 3 * H], NOW), 8 * H);
  assert.equal(waitBetween([NOW - 20 * H, NOW - 9 * H, NOW - 5 * H, NOW - 3 * H, NOW - H], NOW), 24 * H, 'never longer than a day');
  assert.equal(waitBetween([NOW - 30 * H, NOW - 3 * H], NOW), 2 * H, 'a restart of more than a day ago no longer counts');
  const o = { now: NOW, startedAt: NOW - 100 * MIN, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 5 * MIN };
  assert.equal(answeringVerdict(5000, { ...o, restarts: [NOW - 6 * H, NOW - 3 * H] }).restart, false, 'the second restart of the day waits 4 hours');
  assert.equal(answeringVerdict(5000, { ...o, restarts: [NOW - 9 * H, NOW - 5 * H] }).restart, true);
});

test('a run kept through the first 30 minutes restarts once they are over', () => {
  const startedAt = NOW - 31 * MIN;
  assert.equal(answeringVerdict(5000, { now: NOW, startedAt, fullSince: NOW - 26 * MIN, lastCheckAt: NOW - 5 * MIN }).restart, true);
});

test('one missed check is allowed, and a time as Docker writes it is read', () => {
  assert.equal(answeringVerdict(5000, { now: NOW, startedAt: STARTED, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 10 * MIN }).restart, true);
  assert.equal(answeringVerdict(5000, { now: NOW, startedAt: STARTED, fullSince: NOW - 20 * MIN, lastCheckAt: NOW - 13 * MIN }).restart, false);
  const at = new Date(NOW - 5000).toISOString().replace('Z', '379270Z');
  assert.equal(droppedRequests(`${at} INFO message_handler.rs:43: ${DROPPED} err="Full(..)"`, { now: NOW }), 1);
});

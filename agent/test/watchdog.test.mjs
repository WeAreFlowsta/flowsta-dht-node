import test from 'node:test';
import assert from 'node:assert/strict';
import { stuckFor, STUCK_MINUTES } from '../lib/watchdog.mjs';

test('a round counts as stuck only while it runs and only past the limit', () => {
  const limitMs = STUCK_MINUTES * 60000;
  const startedAt = 1_800_000_000_000;
  assert.equal(stuckFor({ busy: false, startedAt, now: startedAt + 10 * limitMs, limitMs }), null, 'no round runs');
  assert.equal(stuckFor({ busy: true, startedAt, now: startedAt + limitMs, limitMs }), null, 'at the limit is not past it');
  assert.equal(stuckFor({ busy: true, startedAt, now: startedAt + limitMs + 60000, limitMs }), STUCK_MINUTES + 1);
  assert.equal(stuckFor({ busy: true, startedAt: 0, now: startedAt, limitMs }), null, 'a round that has not begun');
  assert.equal(stuckFor({ busy: true, startedAt, now: startedAt + 5 * limitMs, limitMs: 0 }), null, 'switched off');
  assert.ok(STUCK_MINUTES > 60, 'longer than the longest wait a round has');
});

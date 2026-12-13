import test from 'node:test';
import assert from 'node:assert/strict';
import { within } from '../lib/hold-loop.mjs';

test('a step that never answers is given up on, and one that answers is passed through', async () => {
  const never = new Promise(() => {});
  const began = Date.now();
  await assert.rejects(within(never, 50, 'closing a connection'), /closing a connection took over/);
  assert.ok(Date.now() - began < 2000);
  assert.equal(await within(Promise.resolve(7), 50), 7);
  assert.equal(await within(7, 50), 7);
  await assert.rejects(within(Promise.reject(new Error('gone')), 50), /gone/);
});

test('a close that never returns does not keep the caller waiting', async () => {
  // What a connection to a conductor that went away does: its close waits for good.
  const holding = { close: () => new Promise(() => {}) };
  const began = Date.now();
  await within(holding.close(), 50, 'closing').catch(() => {});
  assert.ok(Date.now() - began < 2000);
});

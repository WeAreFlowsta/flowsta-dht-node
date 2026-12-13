import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { coordinatorsOf, refreshCoordinators } from '../lib/coordinators.mjs';
import crypto from 'node:crypto';
import { sha256 } from '../lib/dnas.mjs';
import { validateShape } from '../lib/manifest.mjs';

// The bundle's own packing is msgpack; these tests pack with JSON and hand
// the matching reader in, so they need nothing installed.
const pack = (value) => zlib.gzipSync(Buffer.from(JSON.stringify(value, (_, v) => (v instanceof Uint8Array ? { bytes: Buffer.from(v).toString('base64') } : v))));
const decode = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'), (_, v) => (v && typeof v === 'object' && typeof v.bytes === 'string' && Object.keys(v).length === 1 ? Uint8Array.from(Buffer.from(v.bytes, 'base64')) : v));

const wasm = Uint8Array.from([0, 97, 115, 109, 9]);
// Stands in for the conductor's wasm hash (these tests need nothing installed): 32 bytes after a 3-byte prefix.
const hash32 = (bytes) => Uint8Array.from(crypto.createHash('sha256').update(bytes).digest());
const wasmHash = (bytes) => Uint8Array.from([132, 42, 36, ...hash32(bytes), 0, 0, 0, 0]);
const dna = pack({
  manifest: { name: 'signing', integrity: { zomes: [{ name: 'signing_integrity', path: 'i.wasm' }] }, coordinator: { zomes: [{ name: 'signing', path: 'c.wasm', dependencies: [{ name: 'signing_integrity' }] }] } },
  resources: { 'i.wasm': Uint8Array.from([1]), 'c.wasm': wasm },
});
const happ = pack({ manifest: { roles: [{ name: 'signing_role', dna: { path: 'signing.dna' } }] }, resources: { 'signing.dna': Uint8Array.from(dna) } });

test('the coordinator is read out of an app bundle, rules left behind', () => {
  const found = coordinatorsOf(happ, decode);
  assert.equal(found.length, 1);
  assert.equal(found[0].role, 'signing_role');
  assert.deepEqual(found[0].bundle.manifest.zomes.map((z) => z.name), ['signing']);
  assert.deepEqual(Object.keys(found[0].bundle.resources), ['c.wasm']);
  assert.deepEqual([...found[0].bundle.resources['c.wasm']], [...wasm]);
});

test('a newer revision is applied once, to the installed app, from a bundle that matches the manifest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinators-'));
  fs.writeFileSync(path.join(dir, 'flowsta_signing_v1_7_happ.happ'), happ);
  const calls = [];
  let rules = Uint8Array.from([1]);
  let plain = false;
  const cell = ['dna', 'agent'];
  const admin = {
    listApps: async () => [{ installed_app_id: 'flowsta_signing_v1_7', cell_info: { signing_role: [{ type: 'provisioned', value: { cell_id: cell } }] } }],
    updateCoordinators: async (request) => { calls.push(request); },
    // As a 0.7.1 conductor answers; the plain shape of the client's types is read too.
    getDnaDefinition: async () => ({ integrity_zomes: [['signing_integrity', plain ? { wasm_hash: wasmHash(rules) } : { Wasm: { wasm_hash: wasmHash(rules), dependencies: [] } }]] }),
  };
  const entry = { app_id: 'flowsta_signing_v1_7', sha256: sha256(happ), url: 'https://example.invalid/x', coordinator: 2 };
  const options = { happsDir: dir, downloadDir: path.join(dir, 'dl'), decode, hash32, log: () => {} };

  let r = await refreshCoordinators(admin, [entry], { ...options, known: { flowsta_signing_v1_7: 2 } });
  assert.deepEqual([r.applied, r.failed, calls.length], [[], [], 0], 'this node has that revision');
  r = await refreshCoordinators(admin, [{ ...entry, coordinator: undefined }], options);
  assert.equal(calls.length, 0, 'an entry that names no revision is left alone');
  r = await refreshCoordinators(admin, [{ ...entry, app_id: 'flowsta_signing_v1_6' }], options);
  assert.deepEqual([r.applied, r.failed, calls.length], [[], [], 0], 'not installed here: the install brings it');

  r = await refreshCoordinators(admin, [entry], { ...options, known: { flowsta_signing_v1_7: 1 } });
  assert.deepEqual(r.applied, [{ app_id: 'flowsta_signing_v1_7', coordinator: 2 }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].cell_id, cell);
  assert.equal(calls[0].source.type, 'bundle');
  assert.deepEqual(Object.keys(calls[0].source.value.resources), ['c.wasm']);

  plain = true;
  r = await refreshCoordinators(admin, [{ ...entry, coordinator: 3 }], { ...options, known: { flowsta_signing_v1_7: 2 }, now: 500 });
  assert.equal(r.applied.length, 1, 'the plain shape is read too');
  assert.equal(calls.length, 2);
  plain = false;

  // A bundle built on other rules than the installed cell's is never applied, and is not tried again at once.
  rules = Uint8Array.from([2]);
  r = await refreshCoordinators(admin, [{ ...entry, coordinator: 4 }], { ...options, known: { flowsta_signing_v1_7: 3 }, now: 1000 });
  assert.match(r.failed[0].reason, /rules are not those of the installed/);
  assert.equal(calls.length, 2);
  r = await refreshCoordinators(admin, [{ ...entry, coordinator: 4 }], { ...options, known: { flowsta_signing_v1_7: 3 }, now: 2000 });
  assert.deepEqual([r.applied, r.failed], [[], []], 'waits an hour before another try');
  rules = Uint8Array.from([1]);

  // A bundle that is not the manifest's is never applied (the download is refused: not the API's host).
  r = await refreshCoordinators(admin, [{ ...entry, sha256: 'a'.repeat(64) }], { ...options, allowedHost: 'auth-api.flowsta.com', now: 5000 });
  assert.equal(r.applied.length, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(calls.length, 2);
  fs.rmSync(dir, { recursive: true });
});

test('the manifest takes a coordinator revision that is a whole number from 1', () => {
  const example = () => JSON.parse(fs.readFileSync(new URL('../../manifest/example.json', import.meta.url), 'utf8'));
  const filled = () => { const m = example(); for (const g of m.generations) for (const d of g.dnas) d.sha256 = 'a'.repeat(64); return m; };
  const withRevision = (revision) => { const m = filled(); m.generations[0].dnas[0].coordinator = revision; return validateShape(m); };
  const plain = validateShape(filled());
  assert.equal(withRevision(2), plain, 'a revision changes nothing else about the check');
  for (const bad of [0, -1, 1.5, '2', null]) assert.match(String(withRevision(bad)), /bad dna coordinator revision/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { canonicalJson } from '../lib/canonical.mjs';
import { verifyManifest, statementFor, didToVerifyKey, validateShape, bodyHash, holdersProblem } from '../lib/manifest.mjs';
import { downloadRefusal, MAX_BUNDLE_BYTES } from '../lib/dnas.mjs';

function blake2bLocation(core) {
  const h = createHash('blake2b512').update(core).digest(); // placeholder: location bytes are not checked by the verifier
  return h.subarray(0, 4);
}

/** A test signer: Ed25519 key pair, its DID in the Vault's spelling, and a sign() for statements. */
export function testSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const agentKey = Buffer.concat([Buffer.from([0x84, 0x20, 0x24]), raw, blake2bLocation(raw)]);
  const did = `did:flowsta:u${agentKey.toString('base64url')}`;
  return { did, raw, signStatement: (s) => sign(null, Buffer.from(s, 'utf8'), privateKey).toString('base64') };
}

export function sampleManifest(overrides = {}) {
  return {
    v: 1, channel: 'staging', issued_at: '2026-10-24T10:00:00Z', sequence: 3,
    generations: [
      { id: 'holochain-0.6', state: 'serving', holochain: '0.6.1', adopts_legacy_conductor: true,
        conductor: { image: 'us-docker.pkg.dev/flowsta-475001/public/flowsta-edgenode@sha256:' + '9'.repeat(64), admin_port: 4444 },
        bootstrap: { url: 'https://bootstrap.flowsta.com' },
        dnas: [{ app_id: 'flowsta_identity_v1_4', sha256: 'a'.repeat(64), url: 'https://auth-api.flowsta.com/api/v1/vault/node/dna-bundle/identity/1.4' }] },
      { id: 'holochain-0.7', state: 'serving', holochain: '0.7.1',
        conductor: { image: 'us-docker.pkg.dev/flowsta-475001/public/flowsta-edgenode@sha256:' + '7'.repeat(64), admin_port: 4445 },
        bootstrap: { url: 'https://bootstrap-7.flowsta.com' }, dnas: [] },
    ],
    agent: { image: 'us-docker.pkg.dev/flowsta-475001/public/flowsta-dht-node@sha256:' + '1'.repeat(64) },
    advisories: [{ id: 'oct-24-note', severity: 'routine', action: 'notice', text: 'Rehearsal manifest.' }],
    ...overrides,
  };
}

export function signed(manifest, signer) {
  const statement = statementFor(manifest);
  return { ...manifest, signature: { signer: signer.did, sig: signer.signStatement(statement), statement } };
}

test('canonical JSON sorts keys and drops whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, { z: 'x', y: 2 }] }), '{"a":[true,null,{"y":2,"z":"x"}],"b":1}');
});

test('a DID in the Vault spelling yields the 32-byte verify key', () => {
  const s = testSigner();
  assert.deepEqual(didToVerifyKey(s.did), s.raw);
  assert.equal(didToVerifyKey('did:flowsta:uhCAk' + 'notbase64url!'), null);
  assert.equal(didToVerifyKey('did:web:flowsta.com'), null);
});

test('a well-formed, correctly signed, newer manifest is accepted', () => {
  const s = testSigner();
  const m = signed(sampleManifest(), s);
  assert.equal(validateShape(m), null);
  const r = verifyManifest(m, { signerDid: s.did, previousSequence: 2 });
  assert.equal(r.ok, true, r.reason);
});

test('the signature covers the body: any change breaks it', () => {
  const s = testSigner();
  const m = signed(sampleManifest(), s);
  const tampered = structuredClone(m);
  tampered.generations[1].conductor.image = 'us-docker.pkg.dev/flowsta-475001/public/flowsta-edgenode@sha256:' + 'e'.repeat(64);
  const r = verifyManifest(tampered, { signerDid: s.did });
  assert.equal(r.ok, false);
  assert.match(r.reason, /statement does not match|does not verify/);
  assert.notEqual(bodyHash(m), bodyHash(tampered));
});

test('another key, even with a valid signature of its own, is refused', () => {
  const trusted = testSigner(); const other = testSigner();
  const m = signed(sampleManifest(), other);
  const r = verifyManifest(m, { signerDid: trusted.did });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'signer is not the trusted Flowsta identity');
  // Claiming the trusted DID while signing with another key fails on the signature itself
  const forged = { ...m, signature: { ...m.signature, signer: trusted.did } };
  assert.equal(verifyManifest(forged, { signerDid: trusted.did }).reason, 'signature does not verify');
});

test('an older or equal sequence is a replay and is refused', () => {
  const s = testSigner();
  const m = signed(sampleManifest({ sequence: 3 }), s);
  assert.equal(verifyManifest(m, { signerDid: s.did, previousSequence: 3 }).ok, false);
  assert.equal(verifyManifest(m, { signerDid: s.did, previousSequence: 9 }).ok, false);
  assert.equal(verifyManifest(m, { signerDid: s.did, previousSequence: 0 }).ok, true);
});

test('shape: images must be digest-pinned, ports unique, states known', () => {
  const base = sampleManifest();
  const tagImage = structuredClone(base); tagImage.generations[0].conductor.image = 'us-docker.pkg.dev/flowsta-475001/public/flowsta-edgenode:hc0.6.1';
  assert.match(validateShape({ ...tagImage, signature: { signer: 'x', sig: 'y' } }), /pinned by digest/);
  const samePort = structuredClone(base); samePort.generations[1].conductor.admin_port = 4444;
  assert.match(validateShape({ ...samePort, signature: { signer: 'x', sig: 'y' } }), /admin_port/);
  const badState = structuredClone(base); badState.generations[1].state = 'paused';
  assert.match(validateShape({ ...badState, signature: { signer: 'x', sig: 'y' } }), /bad state/);
  const withBuild = (build) => { const m = sampleManifest(); m.generations[1].conductor.build = build; return { ...m, signature: { signer: 'x', sig: 'y' } }; };
  assert.equal(validateShape(withBuild('flowsta.4')), null);
  for (const bad of ['flowsta', 'flowsta.4; rm', 4, '']) assert.match(validateShape(withBuild(bad)), /bad conductor build/);
  const badAdvisory = structuredClone(base); badAdvisory.advisories = [{ id: 'x', severity: 'urgent', action: 'update', text: '' }];
  assert.match(validateShape({ ...badAdvisory, signature: { signer: 'x', sig: 'y' } }), /severity/);
});

test('a manifest for another channel is refused even when the trusted key signed it', () => {
  const s = testSigner();
  const m = signed(sampleManifest({ channel: 'staging' }), s);
  assert.equal(verifyManifest(m, { signerDid: s.did, previousSequence: 0, channel: 'staging' }).ok, true);
  const r = verifyManifest(m, { signerDid: s.did, previousSequence: 0, channel: 'stable' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /channel "staging".*on "stable"/);
  // Callers that pass no channel (the release tool's own pre-check) keep the old behaviour.
  assert.equal(verifyManifest(m, { signerDid: s.did, previousSequence: 0 }).ok, true);
});

test('bundle downloads: https, the API host only, bounded', () => {
  assert.equal(downloadRefusal('https://auth-api.flowsta.com/api/v1/vault/node/dna-bundle/identity/1.4', 'auth-api.flowsta.com'), null);
  assert.match(downloadRefusal('https://evil.example/x.happ', 'auth-api.flowsta.com'), /not the API host/);
  assert.match(downloadRefusal('http://auth-api.flowsta.com/x.happ', 'auth-api.flowsta.com'), /not https/);
  assert.match(downloadRefusal('nope', 'auth-api.flowsta.com'), /not a URL/);
  assert.equal(MAX_BUNDLE_BYTES, 64 * 1048576);
});

test('shape: a memory_restart block is checked; one without it is still accepted', () => {
  const base = sampleManifest();
  assert.equal(validateShape({ ...base, signature: { signer: 'x', sig: 'y' } }), null);
  const good = { ...base, memory_restart: { generations: ['holochain-0.7'], share: 0.45, slots: { 'europe-dht': '05:20' } }, signature: { signer: 'x', sig: 'y' } };
  assert.equal(validateShape(good), null);
  const bad = { ...base, memory_restart: { generations: ['holochain-0.7'], share: 0.05, slots: {} }, signature: { signer: 'x', sig: 'y' } };
  assert.match(validateShape(bad), /share must be between/);
});

test('shape: a carrier block is checked against the generations; one without it is still accepted', () => {
  const base = sampleManifest();
  const sig = { signer: 'x', sig: 'y' };
  const lines = { v06: 'holochain-0.6', v07: 'holochain-0.7' };
  assert.equal(validateShape({ ...base, carrier: { lines, every_hours: 6, dry_run: true }, signature: sig }), null);
  assert.match(validateShape({ ...base, carrier: { lines: { v06: 'holochain-0.6', v07: 'holochain-0.9' }, every_hours: 6 }, signature: sig }), /unknown generation/);
  assert.match(validateShape({ ...base, carrier: { lines, every_hours: 0 }, signature: sig }), /every_hours/);
  assert.match(validateShape({ ...base, carrier: { lines, every_hours: 6, until: 'soon' }, signature: sig }), /until/);
});

test('shape: a memory_limits block is checked; its lines must be generations of this manifest', () => {
  const sig = { signer: 'x', sig: 'y' };
  const good = { 'europe-dht-2': { 'holochain-0.7': { memory_mb: 2600, memory_swap_mb: 3000 }, 'holochain-0.6': { memory_mb: 1000, memory_swap_mb: 1400 } } };
  assert.equal(validateShape({ ...sampleManifest(), memory_limits: good, signature: sig }), null);
  assert.match(validateShape({ ...sampleManifest(), memory_limits: { 'europe-dht-2': { 'holochain-0.7': { memory_mb: 1, memory_swap_mb: 1 } } }, signature: sig }), /memory_mb/);
  assert.match(validateShape({ ...sampleManifest(), memory_limits: { 'europe-dht-2': { 'holochain-0.8': { memory_mb: 2600, memory_swap_mb: 3000 } } }, signature: sig }), /unknown generation/);
});

// ---- More than one signer -------------------------------------------------
import { readFileSync } from 'node:fs';
import { signaturesOf, signedBy, trustedSigners } from '../lib/manifest.mjs';

const vectors = JSON.parse(readFileSync(new URL('./manifest-vectors.json', import.meta.url), 'utf8'));

/** Sign with several people: the first in `signature`, the rest in `signature.also`. */
function signedByAll(manifest, signers) {
  const statement = statementFor(manifest);
  const [first, ...rest] = signers;
  const signature = { signer: first.did, sig: first.signStatement(statement), statement };
  if (rest.length) signature.also = rest.map((s) => ({ signer: s.did, sig: s.signStatement(statement) }));
  return { ...manifest, signature };
}

test('a manifest the Rust crate signed with two people is accepted here, and its statement is the same', () => {
  const m = vectors.node_two;
  assert.equal(statementFor(m), 'flowsta-node-manifest:v1:stable:7:0204db22b8317758961a97283e78c1ead35f742ae62c739f11cc6b2fe9168c13');
  assert.equal(m.signature.statement, statementFor(m));
  const two = verifyManifest(m, { signerDids: vectors.signers, threshold: 2 });
  assert.equal(two.ok, true, two.reason);
  assert.deepEqual(two.signers, vectors.signers);
  // An agent from before reads the first signature only, and still accepts.
  assert.equal(verifyManifest(m, { signerDid: vectors.signers[0] }).ok, true);
  // The release vector's signatures are over the release statement the tools build.
  const r = vectors.release_two;
  assert.equal(r.signature.statement, 'flowsta-release-manifest:v1:com.solar.yourowai:stable:12:58363d398fa0463cbcb947af90a91756c1b0f59d66b476560b9a08a1c08794e8');
  assert.deepEqual(trustedSigners(r, r.signature.statement, vectors.signers), vectors.signers);
});

test('two of three: any two pass, one does not', () => {
  const [a, b, c] = [testSigner(), testSigner(), testSigner()];
  const trusted = [a.did, b.did, c.did];
  for (const pair of [[a, b], [b, c], [c, a]]) {
    const v = verifyManifest(signedByAll(sampleManifest(), pair), { signerDids: trusted, threshold: 2 });
    assert.equal(v.ok, true, v.reason);
    assert.deepEqual(v.signers, pair.map((s) => s.did));
  }
  const one = verifyManifest(signedByAll(sampleManifest(), [b]), { signerDids: trusted, threshold: 2 });
  assert.deepEqual([one.ok, one.reason], [false, 'signed by 1 of the trusted identities, 2 needed']);
  assert.equal(verifyManifest(signedByAll(sampleManifest(), [b]), { signerDids: trusted }).ok, true);
});

test('the same person twice, a stranger and a bad signature count for nothing', () => {
  const [a, b, stranger] = [testSigner(), testSigner(), testSigner()];
  const trusted = [a.did, b.did];
  const statement = statementFor(sampleManifest());
  const twice = signedByAll(sampleManifest(), [a, a, a]);
  assert.equal(verifyManifest(twice, { signerDids: trusted, threshold: 2 }).ok, false);
  const withStranger = signedByAll(sampleManifest(), [a, stranger]);
  assert.equal(verifyManifest(withStranger, { signerDids: trusted, threshold: 2 }).ok, false);
  assert.equal(verifyManifest(withStranger, { signerDids: trusted }).ok, true);
  const forged = signedByAll(sampleManifest(), [a]);
  forged.signature.also = [{ signer: b.did, sig: stranger.signStatement(statement) }, { signer: b.did }, 'noise', { signer: b.did, sig: 'AAAA' }];
  assert.equal(verifyManifest(forged, { signerDids: trusted, threshold: 2 }).ok, false);
  assert.equal(signaturesOf(forged).length, 3);
  assert.equal(signedBy(statement, a.did, forged.signature.sig), true);
  assert.equal(signedBy(statement, a.did, ` ${forged.signature.sig}`), false, 'loose base64 is not read');
});

test('a trusted signer listed second is found, and a changed body fails for everyone', () => {
  const [a, b] = [testSigner(), testSigner()];
  const m = signedByAll(sampleManifest(), [a, b]);
  assert.equal(verifyManifest(m, { signerDid: b.did }).ok, true);
  const changed = { ...m, sequence: m.sequence + 1 };
  assert.equal(verifyManifest(changed, { signerDids: [a.did, b.did] }).reason, 'statement does not match the body');
  delete changed.signature.statement;
  assert.equal(verifyManifest({ ...changed }, { signerDids: [a.did, b.did] }).reason, 'signature does not verify');
});

test('an agent set up wrongly refuses instead of passing', () => {
  const a = testSigner();
  const m = signedByAll(sampleManifest(), [a]);
  assert.equal(verifyManifest(m, { signerDids: [] }).ok, false);
  assert.equal(verifyManifest(m, {}).ok, false);
  assert.equal(verifyManifest(m, { signerDids: [a.did], threshold: 0 }).ok, false);
  assert.equal(verifyManifest(m, { signerDids: [a.did], threshold: 2 }).ok, false);
  assert.equal(verifyManifest(m, { signerDids: [a.did], threshold: NaN }).ok, false);
  assert.equal(verifyManifest(m, { signerDids: [a.did, 'did:flowsta:nonsense'] }).ok, false);
});

test('too many signatures, or a list that is not a list, is a malformed manifest', () => {
  const a = testSigner();
  const m = signedByAll(sampleManifest(), [a]);
  m.signature.also = Array.from({ length: 16 }, () => ({ signer: a.did, sig: 'x' }));
  assert.equal(verifyManifest(m, { signerDid: a.did }).reason, 'bad signature.also');
  m.signature.also = 'everyone';
  assert.equal(verifyManifest(m, { signerDid: a.did }).reason, 'bad signature.also');
});

test('holders names agent keys once each and asks for two to agree unless one is all there is', () => {
  const key = (c) => 'uhCAk' + c.repeat(48);
  assert.equal(holdersProblem(undefined), null, 'a manifest need not carry it');
  assert.equal(holdersProblem({ need: 2, keys: [key('a'), key('b')] }), null);
  assert.equal(holdersProblem({ need: 2, keys: [key('a'), key('b'), key('c')] }), null);
  assert.equal(holdersProblem({ need: 1, keys: [key('a')] }), null);
  assert.match(holdersProblem({ need: 1, keys: [key('a'), key('b')] }), /at least 2/);
  assert.match(holdersProblem({ need: 3, keys: [key('a'), key('b')] }), /no more than/);
  assert.match(holdersProblem({ need: 2.5, keys: [key('a'), key('b'), key('c')] }), /need/);
  assert.match(holdersProblem({ need: 2, keys: [key('a'), key('a')] }), /twice/);
  assert.match(holdersProblem({ need: 1, keys: [] }), /1 to 32/);
  assert.match(holdersProblem({ need: 1, keys: ['did:flowsta:' + key('a')] }), /not an agent key/);
  assert.match(holdersProblem({ need: 1, keys: [key('a')], also: true }), /need and keys/);
  assert.match(holdersProblem([key('a')]), /bad holders/);
  // And it is part of the manifest's own check, under the signature.
  const s = testSigner();
  const good = sampleManifest(); good.holders = { need: 2, keys: [key('a'), key('b')] };
  assert.equal(verifyManifest(signed(good, s), { signerDid: s.did, previousSequence: 2 }).ok, true);
  const bad = sampleManifest(); bad.holders = { need: 1, keys: [key('a'), key('b')] };
  assert.equal(verifyManifest(signed(bad, s), { signerDid: s.did, previousSequence: 2 }).ok, false);
  const changed = signed(good, s); changed.holders.keys.push(key('c'));
  assert.equal(verifyManifest(changed, { signerDid: s.did, previousSequence: 2 }).ok, false, 'a key added after signing');
});

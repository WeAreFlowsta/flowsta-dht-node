/**
 * The node manifest: what every node should be running, signed offline by
 * Flowsta's identity. The agent accepts a manifest only when
 *   - its signature verifies against the signer DID baked into the image,
 *   - its sequence is higher than the one already applied (no replay),
 *   - it has the shape below.
 *
 * More than one signer: everyone signs the same statement. The first
 * signature is the `signature` member, as always; later ones are listed in
 * `signature.also` as { signer, sig }. The agent counts every signature and
 * accepts when at least `threshold` different trusted identities signed
 * (one, unless the node is set to ask for more). The Rust crate
 * flowsta-manifest applies the same rule; test/manifest-vectors.json holds
 * manifests it signed, and both sides must accept them.
 *
 * Statement signed (UTF-8, Ed25519 detached):
 *   flowsta-node-manifest:v1:<channel>:<sequence>:<sha256 hex of canonical JSON of the manifest without "signature">
 * The agent key inside the DID is a 39-byte Holochain AgentPubKey
 * (0x84 0x20 0x24 + 32-byte Ed25519 verify key + 4 location bytes), spelled
 * `u` + base64url. The API never holds this key; the Vault signs.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { canonicalJson } from './canonical.mjs';
import { memoryPolicyProblem } from './memory.mjs';
import { memoryLimitsProblem } from './limits.mjs';
import { carrierPolicyProblem } from './carrier.mjs';

export const STATEMENT_PREFIX = 'flowsta-node-manifest:v1:';
/** The most signatures read from one manifest. */
export const MAX_SIGNATURES = 16;

// Team Flowsta's identity (@weareflowsta). Changing it takes a new agent
// image, which itself only arrives through a manifest this key signed.
export const DEFAULT_SIGNER_DID = 'did:flowsta:uhCAkWuA-Ehm9EVzcsPE2Wo_vpc9ImljHN8NMMEXpbtG5BdooOV9a';
export const GENERATION_STATES = new Set(['serving', 'retiring', 'retired']);
const GEN_ID = /^[a-z0-9][a-z0-9.-]{0,31}$/;
const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._\/-]*@sha256:[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** `did:flowsta:u<base64url 39 bytes>` → 32-byte verify key, or null. */
export function didToVerifyKey(did) {
  if (typeof did !== 'string' || !did.startsWith('did:flowsta:u')) return null;
  let raw;
  try { raw = Buffer.from(did.slice('did:flowsta:u'.length), 'base64url'); } catch { return null; }
  if (raw.length !== 39 || raw[0] !== 0x84 || raw[1] !== 0x20 || raw[2] !== 0x24) return null;
  return raw.subarray(3, 35);
}

export function bodyOf(manifest) {
  const { signature, ...body } = manifest;
  return body;
}

export function bodyHash(manifest) {
  return createHash('sha256').update(canonicalJson(bodyOf(manifest))).digest('hex');
}

export function statementFor(manifest) {
  return `${STATEMENT_PREFIX}${manifest.channel}:${manifest.sequence}:${bodyHash(manifest)}`;
}

export function verifyEd25519(message, signature, verifyKey) {
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, verifyKey]), format: 'der', type: 'spki' });
  try { return cryptoVerify(null, Buffer.from(message, 'utf8'), key, signature); } catch { return false; }
}

const AGENT_KEY = /^uhCAk[A-Za-z0-9_-]{48}$/;
export const HOLDERS_MAX = 32;

/**
 * `holders` (optional): the nodes whose word on when a record was held a
 * reader counts, and how many of them must agree.
 *
 *   "holders": { "need": 2, "keys": ["uhCAk...", "uhCAk..."] }
 *
 * `keys` are the nodes' agent keys on the public signing network, each
 * once. A key stays on the list after its node is gone: what it held is
 * still read. `need` is at least 2 wherever more than one node is named,
 * so one node's word alone never counts unless it is the only node.
 * Nodes do not act on this member; readers (the Vault) do.
 */
export function holdersProblem(h) {
  if (h === undefined) return null;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return 'bad holders';
  if (Object.keys(h).some((k) => k !== 'need' && k !== 'keys')) return 'holders takes need and keys';
  if (!Array.isArray(h.keys) || h.keys.length === 0 || h.keys.length > HOLDERS_MAX) return `holders names 1 to ${HOLDERS_MAX} keys`;
  if (h.keys.some((k) => typeof k !== 'string' || !AGENT_KEY.test(k))) return 'a holders key is not an agent key';
  if (new Set(h.keys).size !== h.keys.length) return 'holders names a key twice';
  if (!Number.isInteger(h.need) || h.need < Math.min(2, h.keys.length) || h.need > h.keys.length) return 'holders need must be at least 2 (1 where one key is named) and no more than the keys named';
  return null;
}

/** Shape check. Returns a reason string, or null when the manifest is well formed. */
export function validateShape(m) {
  if (!m || typeof m !== 'object') return 'not an object';
  if (m.v !== 1) return 'unsupported manifest version';
  if (typeof m.channel !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(m.channel)) return 'bad channel';
  if (!Number.isInteger(m.sequence) || m.sequence < 1) return 'bad sequence';
  if (typeof m.issued_at !== 'string' || Number.isNaN(Date.parse(m.issued_at))) return 'bad issued_at';
  if (!Array.isArray(m.generations) || m.generations.length === 0 || m.generations.length > 4) return 'bad generations';
  const ids = new Set(); const ports = new Set();
  for (const g of m.generations) {
    if (!g || typeof g !== 'object') return 'bad generation';
    if (typeof g.id !== 'string' || !GEN_ID.test(g.id) || ids.has(g.id)) return `bad generation id ${g.id}`;
    ids.add(g.id);
    if (!GENERATION_STATES.has(g.state)) return `bad state on ${g.id}`;
    if (typeof g.holochain !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(g.holochain)) return `bad holochain version on ${g.id}`;
    if (!g.conductor || typeof g.conductor !== 'object') return `bad conductor on ${g.id}`;
    if (typeof g.conductor.image !== 'string' || !DIGEST_IMAGE.test(g.conductor.image)) return `conductor image on ${g.id} must be pinned by digest`;
    if (!Number.isInteger(g.conductor.admin_port) || g.conductor.admin_port < 1024 || g.conductor.admin_port > 65535 || ports.has(g.conductor.admin_port)) return `bad admin_port on ${g.id}`;
    ports.add(g.conductor.admin_port);
    if (g.conductor.build !== undefined && (typeof g.conductor.build !== 'string' || !/^flowsta\.\d{1,4}$/.test(g.conductor.build))) return `bad conductor build on ${g.id}`;
    if (!g.bootstrap || typeof g.bootstrap.url !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(g.bootstrap.url)) return `bad bootstrap url on ${g.id}`;
    if (g.bootstrap.server_image !== undefined && !DIGEST_IMAGE.test(g.bootstrap.server_image)) return `bootstrap server image on ${g.id} must be pinned by digest`;
    if (g.adopts_legacy_conductor !== undefined && typeof g.adopts_legacy_conductor !== 'boolean') return `bad adopts_legacy_conductor on ${g.id}`;
    if (!Array.isArray(g.dnas) || g.dnas.length > 40) return `bad dnas on ${g.id}`;
    for (const d of g.dnas) {
      if (!d || typeof d.app_id !== 'string' || !/^[a-z0-9_]{1,64}$/.test(d.app_id)) return `bad dna app_id on ${g.id}`;
      if (typeof d.sha256 !== 'string' || !SHA256.test(d.sha256)) return `bad dna sha256 for ${d.app_id}`;
      if (typeof d.url !== 'string' || !/^https:\/\//.test(d.url)) return `bad dna url for ${d.app_id}`;
      if (d.coordinator !== undefined && !(Number.isInteger(d.coordinator) && d.coordinator >= 1 && d.coordinator <= 1000000)) return `bad dna coordinator revision for ${d.app_id}`;
    }
  }
  if (!m.agent || typeof m.agent.image !== 'string' || !DIGEST_IMAGE.test(m.agent.image)) return 'agent image must be pinned by digest';
  const memory = memoryPolicyProblem(m.memory_restart);
  if (memory) return memory;
  const limits = memoryLimitsProblem(m.memory_limits, ids);
  if (limits) return limits;
  const carrier = carrierPolicyProblem(m.carrier, ids);
  if (carrier) return carrier;
  const holders = holdersProblem(m.holders);
  if (holders) return holders;
  if (m.advisories !== undefined) {
    if (!Array.isArray(m.advisories) || m.advisories.length > 20) return 'bad advisories';
    for (const a of m.advisories) {
      if (!a || typeof a.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(a.id)) return 'bad advisory id';
      if (!['security', 'routine'].includes(a.severity)) return `bad severity on advisory ${a.id}`;
      if (!['update', 'restart-conductor', 'notice'].includes(a.action)) return `bad action on advisory ${a.id}`;
      if (a.generation !== undefined && !ids.has(a.generation)) return `advisory ${a.id} names an unknown generation`;
      if (typeof a.text !== 'string' || a.text.length > 500) return `bad text on advisory ${a.id}`;
    }
  }
  if (!m.signature || typeof m.signature !== 'object') return 'missing signature';
  if (typeof m.signature.signer !== 'string' || typeof m.signature.sig !== 'string') return 'bad signature fields';
  if (m.signature.also !== undefined && (!Array.isArray(m.signature.also) || m.signature.also.length >= MAX_SIGNATURES)) return 'bad signature.also';
  return null;
}

/**
 * Full acceptance check. `signerDid` is the DID baked into the image;
 * `previousSequence` the sequence already applied (0 when none); `channel`
 * the channel this node is on - a manifest for another channel is refused
 * even when the same key signed it (the API serving the staging manifest as
 * stable must never move a production node; found 2026-10-25).
 * Returns { ok: true, manifest } or { ok: false, reason }.
 */
/** Every signature a manifest carries, the first one first. Entries without both fields are skipped. */
export function signaturesOf(manifest) {
  const first = manifest?.signature;
  if (!first || typeof first !== 'object') return [];
  const also = Array.isArray(first.also) ? first.also : [];
  return [first, ...also]
    .filter((e) => e && typeof e === 'object' && typeof e.signer === 'string' && typeof e.sig === 'string')
    .map((e) => ({ signer: e.signer, sig: e.sig }));
}

/** True when `sig` (base64) is `signer`'s signature over `statement`. */
export function signedBy(statement, signer, sig) {
  const key = didToVerifyKey(signer);
  if (!key) return false;
  // Strict base64 of exactly 64 bytes, as the Rust side reads it.
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return false;
  return verifyEd25519(statement, Buffer.from(sig, 'base64'), key);
}

/** The trusted identities whose signatures over `statement` verify, in the manifest's order, each once. */
export function trustedSigners(manifest, statement, trusted) {
  const found = [];
  for (const { signer, sig } of signaturesOf(manifest)) {
    if (trusted.includes(signer) && !found.includes(signer) && signedBy(statement, signer, sig)) found.push(signer);
  }
  return found;
}

export function verifyManifest(manifest, { signerDid, signerDids, threshold = 1, previousSequence = 0, channel }) {
  const shape = validateShape(manifest);
  if (shape) return { ok: false, reason: shape };
  if (channel !== undefined && manifest.channel !== channel) return { ok: false, reason: `manifest is for channel "${manifest.channel}"; this node is on "${channel}"` };
  const trusted = signerDids ?? (signerDid === undefined ? [] : [signerDid]);
  if (!trusted.length || trusted.some((did) => !didToVerifyKey(did))) return { ok: false, reason: 'trusted signer DID is malformed' };
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > trusted.length) return { ok: false, reason: `a threshold of ${threshold} with ${trusted.length} trusted signers` };
  const statement = statementFor(manifest);
  if (manifest.signature.statement !== undefined && manifest.signature.statement !== statement) {
    return { ok: false, reason: 'statement does not match the body' };
  }
  const signers = trustedSigners(manifest, statement, trusted);
  if (signers.length < threshold) {
    if (threshold > 1) return { ok: false, reason: `signed by ${signers.length} of the trusted identities, ${threshold} needed` };
    const named = signaturesOf(manifest).some((e) => trusted.includes(e.signer));
    return { ok: false, reason: named ? 'signature does not verify' : 'signer is not the trusted Flowsta identity' };
  }
  if (manifest.sequence <= previousSequence) return { ok: false, reason: `sequence ${manifest.sequence} is not newer than ${previousSequence}` };
  return { ok: true, manifest, signers };
}

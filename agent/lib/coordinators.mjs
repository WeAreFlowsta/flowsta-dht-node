/**
 * Keeping an installed app's coordinator in step with the manifest.
 *
 * A DNA's rules (its integrity zomes) are its identity: they never change
 * under a running app. Its coordinator (the functions that read and write
 * by those rules) can, with no new network. A manifest's DNA entry says so
 * with `coordinator: N`, a revision that only goes up: its bundle (same
 * DNA, checked against the entry's sha256 like any install) carries the
 * coordinator to apply. A node that installed the app from that bundle
 * already has it; one that installed it earlier applies it once.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { appIdKey, download, sha256 } from './dnas.mjs';

/**
 * The coordinators inside an app bundle: for each of its DNAs, the role's
 * name and the coordinator bundle the conductor takes.
 */
export function coordinatorsOf(happBytes, decode) {
  const happ = decode(zlib.gunzipSync(happBytes));
  const out = [];
  for (const role of happ?.manifest?.roles || []) {
    const file = role?.dna?.path;
    const packed = file && happ.resources?.[file];
    if (!packed) continue;
    const dna = decode(zlib.gunzipSync(packed));
    const zomes = dna?.manifest?.coordinator?.zomes || [];
    if (zomes.length === 0) continue;
    const resources = {};
    for (const zome of zomes) {
      const wasm = dna.resources?.[zome.path];
      if (!wasm) throw new Error(`the bundle names ${zome.path} and does not carry it`);
      resources[zome.path] = wasm;
    }
    // The rules the bundle was built on, so the caller can check they are the installed cell's.
    const rules = (dna.manifest?.integrity?.zomes || []).map((zome) => ({ name: zome.name, wasm: dna.resources?.[zome.path] }));
    out.push({ role: role.name, rules, bundle: { manifest: { zomes }, resources } });
  }
  return out;
}

const RETRY_MS = 60 * 60 * 1000;
const retryAt = new Map();

/** A wasm's hash as the conductor names it carries these 32 bytes after a 3-byte prefix. */
function sameCore(wasmHash, core) {
  if (!wasmHash || !core || wasmHash.length < 35 || core.length !== 32) return false;
  for (let i = 0; i < 32; i += 1) if (wasmHash[3 + i] !== core[i]) return false;
  return true;
}

async function blake2b32() {
  const blake2b = (await import('@bitgo/blake2b')).default;
  return (bytes) => { const out = new Uint8Array(32); blake2b(32).update(bytes).digest(out); return out; };
}

/**
 * Applies a newer coordinator to each installed app whose manifest entry
 * names a revision above the one this node has (`known`: app id ->
 * revision; an app installed from the bundle is recorded by the caller).
 * Returns { applied: [{ app_id, coordinator }], failed: [{ app_id, reason }] }.
 */
export async function refreshCoordinators(admin, dnas, { known = {}, happsDir = '/app/happs', downloadDir = '/tmp/flowsta-agent-coordinators', allowedHost, decode, hash32, log = console.log, now = Date.now() } = {}) {
  const result = { applied: [], failed: [] };
  // One that failed is tried again in an hour, not every tick: a bundle is tens of megabytes.
  const due = dnas.filter((d) => Number.isInteger(d.coordinator) && d.coordinator > (known[d.app_id] || 0) && now >= (retryAt.get(`${d.app_id}:${d.sha256}`) || 0));
  if (due.length === 0) return result;
  decode ||= (await import('@msgpack/msgpack')).decode;
  hash32 ||= await blake2b32();
  const apps = await admin.listApps({});
  for (const dna of due) {
    const app = apps.find((a) => appIdKey(a.installed_app_id) === appIdKey(dna.app_id));
    if (!app) continue; // not installed here yet: the install brings it
    try {
      const bundled = path.join(happsDir, `${dna.app_id}_happ.happ`);
      let bytes = fs.existsSync(bundled) ? fs.readFileSync(bundled) : null;
      if (!bytes || sha256(bytes) !== dna.sha256) {
        fs.mkdirSync(downloadDir, { recursive: true });
        const dest = path.join(downloadDir, `${dna.app_id}_happ.happ`);
        await download(dna.url, dest, { allowedHost });
        bytes = fs.readFileSync(dest);
      }
      const actual = sha256(bytes);
      if (actual !== dna.sha256) throw new Error(`sha256 ${actual} does not match the manifest`);
      const found = coordinatorsOf(bytes, decode);
      const cells = [];
      for (const { role, rules, bundle } of found) {
        const cell = (app.cell_info?.[role] || []).find((c) => c.type === 'provisioned')?.value?.cell_id;
        if (!cell) throw new Error(`no cell for the role ${role}`);
        // A coordinator goes only onto the rules it was built on: every
        // integrity zome of the installed cell, by name and by its wasm.
        const installed = (await admin.getDnaDefinition(cell)).integrity_zomes || [];
        const same = installed.length === rules.length && installed.every(([name, def]) => {
          const rule = rules.find((r) => r.name === name);
          // The conductor answers `{ Wasm: { wasm_hash } }`; the client's types say `{ wasm_hash }`. Either is read.
          return rule?.wasm && sameCore(def?.Wasm?.wasm_hash || def?.wasm_hash, hash32(rule.wasm));
        });
        if (!same) throw new Error(`the bundle's rules are not those of the installed ${role}`);
        cells.push({ cell, bundle });
      }
      for (const { cell, bundle } of cells) await admin.updateCoordinators({ cell_id: cell, source: { type: 'bundle', value: bundle } });
      result.applied.push({ app_id: dna.app_id, coordinator: dna.coordinator });
      log(`  ${dna.app_id}: coordinator revision ${dna.coordinator} applied`);
    } catch (e) {
      retryAt.set(`${dna.app_id}:${dna.sha256}`, now + RETRY_MS);
      result.failed.push({ app_id: dna.app_id, reason: e.message || String(e) });
    }
  }
  try { fs.rmSync(downloadDir, { recursive: true }); } catch {}
  return result;
}

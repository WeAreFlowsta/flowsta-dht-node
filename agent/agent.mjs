#!/usr/bin/env node
/**
 * Flowsta node agent.
 *
 * Pulls the signed node manifest, verifies it against the Flowsta identity
 * baked into this image, and brings the node to what the manifest says:
 * one conductor container per serving generation (its own data volume, admin
 * port and bootstrap), the DNAs each generation lists, the agent itself.
 * Disruptive changes (replacing a running conductor, adopting the old one,
 * stopping a retired generation, updating the agent) happen in the
 * maintenance window and are verified; a failed change is rolled back to the
 * previous container. Every generation reports its health to the API.
 *
 * Three repairs it makes on its own: a conductor whose bootstrap
 * registrations have been refused steadily for 30 minutes is restarted
 * (lib/registration.mjs), at most once in 6 hours; a conductor whose queue of
 * data requests has stayed full for 15 minutes, so that it answers no peer,
 * is restarted (lib/answering.mjs), at most once in 2 hours and less often if it keeps happening; and, where the manifest's
 * `memory_restart` gives this node a slot, a conductor holding more than its
 * share of the VM's memory is restarted in that slot, at most once a day
 * (lib/memory.mjs). Where the manifest's `memory_limits` names this node, each
 * conductor container carries that memory ceiling, set at creation and on a
 * container that already exists (lib/limits.mjs). Once a day in the window it removes old images of the
 * repositories the manifest names (lib/prune.mjs). Where the manifest has a
 * `carrier` block (the ProofPoll node), it runs the ProofPoll carrier on its
 * schedule and restarts the 0.7 conductor after a pass that wrote
 * (lib/carrier.mjs).
 *
 * What it never does: delete a data volume, uninstall an app, accept an
 * inbound connection, act on an unsigned or older manifest.
 *
 * Environment:
 *   API_URL                   Flowsta API (manifest, DNA bundles, reports)         required
 *   CHANNEL                   manifest channel: stable | staging | proofpoll         default stable
 *   MANIFEST_SIGNER_DID       the Flowsta identity allowed to sign manifests        baked default
 *                             (several, separated by commas)
 *   MANIFEST_SIGNERS_NEEDED   how many of them must have signed                     1
 *   UPDATE_WINDOW             HH:MM-HH:MM, node-local (set TZ)                      default 03:00-05:00
 *   SECURITY_UPDATES_ANYTIME  1 = security advisories may act outside the window    default 1
 *   NODE_LABEL                name this node reports under                          default hostname
 *   NODE_SECRET               fleet nodes only; reports trusted outright
 *   BOOTSTRAP_AUTH_MATERIAL / RELAY_AUTH_MATERIAL   auth material for the conductor configs
 *                             (default: carried over from the adopted conductor, else the community client id)
 *   TRACING_OVERRIDE          conductor tracing (default info,kitsune2=info)
 *   CONDUCTOR_DATA_ROOT       data_root_path inside the conductor container; default: carried over from the
 *                             adopted conductor, else /data/holochain. Never change it for a running generation.
 *   CONDUCTOR_LAIR_ROOT       lair_root (default <CONDUCTOR_DATA_ROOT>/ks)
 *   CONDUCTOR_MEMORY          memory cap for each conductor container, e.g. 1400m (default none), used at
 *                             creation where the manifest's memory_limits does not name this node and line;
 *   CONDUCTOR_MEMORY_SWAP     memory+swap cap, e.g. 2400m (default twice the memory cap)
 *   CONDUCTOR_ENV             glibc malloc settings for the conductors, `;`-separated (lib/conductor-env.mjs)
 *   CONDUCTOR_ENV_FOR         the generations CONDUCTOR_ENV applies to (default holochain-0.7)
 *   CONDUCTOR_ALLOWED_ORIGINS admin-interface origins, comma-separated (default flowsta-agent,flowsta-auth-api)
 *   CONDUCTOR_REQUEST_LIMIT   data requests from other peers answered at once (default: Holochain's own; 0.7.3 and later)
 *   LEGACY_CONDUCTOR_NAMES    containers the agent may adopt (default flowsta-conductor,holochain-conductor)
 *   LEGACY_DATA_VOLUMES       volumes of an already-removed conductor the agent may adopt
                             (default flowsta-dht-node_conductor-data,holochain-data,holochain-conductor-data)
 *   AGENT_CONTAINER_NAME      this container's name (default flowsta-agent)
 *   STATE_DIR                 default /state
 *   STATUS_PORT               local status page on 127.0.0.1 (default 8787; 0 = off)
 *   TICK_SECONDS / REPORT_INTERVAL    default 60 / 600
 *   DRY_RUN                   1 = plan and log, change nothing (no container, DNA or advisory action)
 *   CARRIER_BIN               the ProofPoll carrier (default /app/bin/proofpoll-carrier; runs only where the manifest has `carrier`)
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Docker, conductorContainerSpec } from './lib/docker.mjs';
import { verifyManifest, DEFAULT_SIGNER_DID } from './lib/manifest.mjs';
import { DEFAULT_ALLOWED_ORIGINS, parseRequestLimit } from './lib/conductor-config.mjs';
import { planActions, legacyDataMount, actionableAdvisories, containerNameFor, dataVolumeFor, MANAGED_LABEL, GENERATION_LABEL, CONFIG_LABEL, IMAGE_LABEL, SEQUENCE_LABEL } from './lib/plan.mjs';
import { parseWindow, inWindow } from './lib/window.mjs';
import { renderConductorConfig, carryOverFromConfig } from './lib/conductor-config.mjs';
import { tarOfFile, filesOfTar } from './lib/tar.mjs';
import { loadState, saveState, remember } from './lib/state.mjs';
import { reconcileDnas, appIdKey } from './lib/dnas.mjs';
import { openHolding, HOLD_EVERY_MS, within } from './lib/hold-loop.mjs';
import { stuckFor, STUCK_MINUTES } from './lib/watchdog.mjs';
import { newHolder } from './lib/holder.mjs';
import { refreshCoordinators } from './lib/coordinators.mjs';
import { verifyConductor, connectAdmin, isRunning } from './lib/verify.mjs';
import { probeConductor } from '../updater/network-probe.mjs';
import { putErrors, registrationVerdict } from './lib/registration.mjs';
import { droppedRequests, answeringVerdict, READ_SECONDS, READ_LINES } from './lib/answering.mjs';
import { memoryVerdict } from './lib/memory.mjs';
import { limitFor, limitVerdict } from './lib/limits.mjs';
import { readHost, containerMemory, parseSwapCurrent } from './lib/host.mjs';
import { prunableImages } from './lib/prune.mjs';
import { parseConductorEnv, configShaOf } from './lib/conductor-env.mjs';
import { carrierNotDue, carrierHeldBack, carrierArgs, parseCarrierReport, carrierSummary, restartAfterPass, tail, startPass, stopPass, MAX_RUN_MS } from './lib/carrier.mjs';

const COMMUNITY_AUTH_MATERIAL = 'eyJjbGllbnRfaWQiOiJmbG93c3RhX2FwcF83NTRhODlmMDg3MGE5ZGRhZjhhODhhNTFhYzcwYzAxMzQwMWJhNDhiN2QyMTk1MTdhZjlkNzZhYzBjNzU2N2ExIn0=';
const TEMPLATE_DIR = '/usr/local/share/holochain';
const TEMPLATE_FILE = 'conductor-config.template.yaml';

const env = process.env;
const cfg = {
  apiUrl: (env.API_URL || '').replace(/\/$/, ''),
  channel: env.CHANNEL || 'stable',
  signerDid: env.MANIFEST_SIGNER_DID || DEFAULT_SIGNER_DID,
  // Several identities, separated by commas, and how many of them must
  // have signed a manifest (one, unless set).
  signerDids: (env.MANIFEST_SIGNER_DID || DEFAULT_SIGNER_DID).split(',').map((d) => d.trim()).filter(Boolean),
  signersNeeded: Number(env.MANIFEST_SIGNERS_NEEDED || 1),
  window: parseWindow(env.UPDATE_WINDOW || '03:00-05:00'),
  securityAnytime: (env.SECURITY_UPDATES_ANYTIME ?? '1') !== '0',
  label: (env.NODE_LABEL || os.hostname()).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'community-node',
  nodeSecret: env.NODE_SECRET || null,
  legacyNames: (env.LEGACY_CONDUCTOR_NAMES || 'flowsta-conductor,holochain-conductor').split(',').map((s) => s.trim()).filter(Boolean),
  legacyVolumes: (env.LEGACY_DATA_VOLUMES || 'flowsta-dht-node_conductor-data,holochain-data,holochain-conductor-data').split(',').map((s) => s.trim()).filter(Boolean),
  selfName: env.AGENT_CONTAINER_NAME || 'flowsta-agent',
  stateDir: env.STATE_DIR || '/state',
  statusPort: Number(env.STATUS_PORT ?? 8787),
  tickMs: Number(env.TICK_SECONDS || 60) * 1000,
  reportMs: Number(env.REPORT_INTERVAL || 600) * 1000,
  stuckMs: Number(env.TICK_STUCK_MINUTES ?? STUCK_MINUTES) * 60 * 1000,
  happsDir: env.HAPPS_DIR || '/app/happs',
  version: env.AGENT_VERSION || 'dev',
  dryRun: env.DRY_RUN === '1',
  allowedOrigins: env.CONDUCTOR_ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS,
  requestLimit: parseRequestLimit(env.CONDUCTOR_REQUEST_LIMIT),
  memoryBytes: parseSize(env.CONDUCTOR_MEMORY),
  memorySwapBytes: parseSize(env.CONDUCTOR_MEMORY_SWAP),
  conductorEnv: parseConductorEnv(env.CONDUCTOR_ENV),
  conductorEnvFor: (env.CONDUCTOR_ENV_FOR || 'holochain-0.7').split(',').map((s) => s.trim()).filter(Boolean),
  carrierBin: env.CARRIER_BIN || '/app/bin/proofpoll-carrier',
  // Holding: off unless asked for. The app whose records this node gives
  // its word on, when anyone on that network asks it to.
  holdApp: env.HOLD_ASKS === '1' ? (env.HOLD_APP_ID || 'flowsta_signing_v1_7') : null,
};
if (!cfg.apiUrl) { console.error('API_URL is required'); process.exit(1); }
// The manifest is safe over http (it is signed); the node secret is not.
if (!/^https:\/\//.test(cfg.apiUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(cfg.apiUrl)) { console.error('API_URL must be https://'); process.exit(1); }
const apiHost = new URL(cfg.apiUrl).host;
const STALE_MANIFEST_MS = 14 * 24 * 3600 * 1000;
const FAILED_IMAGE_TTL_MS = 24 * 3600 * 1000;

/** "1400m", "2g", "512k" or plain bytes → bytes; undefined when unset. */
function parseSize(s) {
  if (!s) return undefined;
  const m = /^(\d+)([kmg]?)$/i.exec(String(s).trim());
  if (!m) throw new Error(`bad size "${s}" (use e.g. 1400m or 2g)`);
  return Number(m[1]) * ({ '': 1, k: 1024, m: 1048576, g: 1073741824 })[m[2].toLowerCase()];
}

const docker = new Docker();
const stateFile = path.join(cfg.stateDir, 'state.json');
const state = loadState(stateFile);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const persist = () => saveState(stateFile, state);
const nowUnix = () => Math.floor(Date.now() / 1000);
let manifestEtag = null;
let busy = false;
/** When the round that is running began, and the step it is in: what the watchdog reads. */
let roundStartedAt = 0;
let roundStep = null;
const step = (name) => { roundStep = name; };
let lastReportAt = 0;
let current = { manifest: state.manifest, actions: [], waiting: [], lastTick: null, lastError: null };

// ── manifest ─────────────────────────────────────────────────────────────────

async function fetchManifest() {
  const headers = {};
  if (manifestEtag) headers['If-None-Match'] = manifestEtag;
  const res = await fetch(`${cfg.apiUrl}/api/v1/vault/node/manifest?channel=${encodeURIComponent(cfg.channel)}`, { headers });
  if (res.status === 304) return null;
  if (res.status === 404) { if (!state.manifest) log(`no manifest published yet on channel "${cfg.channel}"`); return null; }
  if (!res.ok) throw new Error(`manifest fetch: HTTP ${res.status}`);
  const text = await res.text();
  let manifest;
  try { manifest = JSON.parse(text); } catch { throw new Error('manifest is not JSON'); }
  const verdict = verifyManifest(manifest, { signerDids: cfg.signerDids, threshold: cfg.signersNeeded, previousSequence: state.manifest_sequence, channel: cfg.channel });
  if (!verdict.ok) {
    if (manifest?.sequence === state.manifest_sequence && state.manifest) { manifestEtag = res.headers.get('etag'); return null; }
    log(`manifest REFUSED: ${verdict.reason}`);
    remember(state, { event: 'manifest_refused', reason: verdict.reason, sequence: manifest?.sequence });
    persist();
    return null;
  }
  manifestEtag = res.headers.get('etag');
  state.manifest = manifest;
  state.manifest_sequence = manifest.sequence;
  remember(state, { event: 'manifest_accepted', sequence: manifest.sequence, channel: manifest.channel });
  persist();
  log(`manifest ${manifest.channel} #${manifest.sequence} accepted (${manifest.generations.map((g) => `${g.id}:${g.state}`).join(', ')})`);
  for (const a of manifest.advisories || []) if (!state.advisories_applied.includes(a.id)) log(`advisory [${a.severity}] ${a.id}: ${a.text}`);
  return manifest;
}

/** The manifest in force is old: an API that answers 304 or 404 forever looks like "nothing new" otherwise. */
let staleWarnedAt = 0;
function manifestAgeMs() {
  const t = state.manifest ? Date.parse(state.manifest.issued_at) : NaN;
  return Number.isNaN(t) ? null : Date.now() - t;
}
function warnIfStale() {
  const age = manifestAgeMs();
  if (age === null || age < STALE_MANIFEST_MS) return;
  if (Date.now() - staleWarnedAt < 24 * 3600 * 1000) return;
  staleWarnedAt = Date.now();
  log(`WARNING: the manifest in force (${cfg.channel} #${state.manifest.sequence}) was issued ${Math.round(age / 86400000)} days ago and the API has offered nothing newer`);
}

// ── observation ──────────────────────────────────────────────────────────────

async function observe() {
  const list = await docker.listContainers({ all: true, filters: { label: [`${MANAGED_LABEL}=agent`] } });
  const managed = list.map((c) => ({
    id: c.Id, name: (c.Names?.[0] || '').replace(/^\//, ''), image: c.Image, labels: c.Labels || {}, running: c.State === 'running', mounts: c.Mounts || [],
  }));
  // A conductor left as <name>-previous by an interrupted rollback stands in
  // for its generation when nothing else holds the generation's name.
  const names = new Set(managed.map((c) => c.name));
  const managedView = managed.filter((c) => !c.name.endsWith('-previous') || !names.has(c.name.replace(/-previous$/, '')));
  managed.length = 0; managed.push(...managedView);
  let legacy = null;
  for (const name of cfg.legacyNames) {
    const info = await docker.inspectContainer(name);
    if (info && !(info.Config?.Labels || {})[MANAGED_LABEL]) { legacy = { name, id: info.Id, running: info.State?.Running === true, inspect: info }; break; }
  }
  if (!legacy) {
    // The old compose conductor may already be gone (docker compose up --remove-orphans)
    // while its data volume stayed: adopt the volume.
    const volumes = (await docker.listVolumes())?.Volumes || [];
    const known = volumes.find((v) => cfg.legacyVolumes.includes(v.Name) && !(v.Labels || {})[MANAGED_LABEL]);
    if (known) legacy = { name: `volume ${known.Name}`, id: null, running: false, inspect: { Mounts: [{ Type: 'volume', Name: known.Name, Destination: '/data' }] } };
  }
  const self = await docker.inspectContainer(cfg.selfName);
  return { managed, legacy, agentImage: self?.Config?.Image || null, self };
}

/** The operator's env wins over what was carried or remembered. */
function withEnvOverrides(auth) {
  if (!env.CONDUCTOR_DATA_ROOT) return auth;
  return { ...auth, dataRoot: env.CONDUCTOR_DATA_ROOT, lairRoot: env.CONDUCTOR_LAIR_ROOT || `${env.CONDUCTOR_DATA_ROOT}/ks` };
}

async function authMaterial(legacy) {
  if (state.auth) return withEnvOverrides(state.auth);
  let auth = { authBootstrap: env.BOOTSTRAP_AUTH_MATERIAL, authRelay: env.RELAY_AUTH_MATERIAL, tracing: env.TRACING_OVERRIDE };
  if ((!auth.authBootstrap || !auth.authRelay) && legacy) {
    try {
      const tar = await docker.getArchive(legacy.id, '/etc/holochain/conductor-config.yaml');
      const files = filesOfTar(tar);
      const text = Object.values(files)[0]?.toString('utf8') || '';
      const carried = carryOverFromConfig(text);
      auth = { authBootstrap: auth.authBootstrap || carried.authBootstrap, authRelay: auth.authRelay || carried.authRelay, tracing: auth.tracing || carried.tracing, dataRoot: carried.dataRoot, lairRoot: carried.lairRoot };
      log(`carried auth material, tracing and the data path (${carried.dataRoot || '/data/holochain'}) over from the existing conductor config`);
    } catch (e) { log(`could not read the existing conductor config (${e.message}); using the community client id`); }
  }
  if (legacy && !legacy.id && !auth.dataRoot && !env.CONDUCTOR_DATA_ROOT) {
    // A bare volume (its conductor already removed): read its layout instead
    // of assuming /data/holochain. The upstream default data_root_path is
    // /var/local/lib/holochain, a symlink to /data/holochain/var in the edge
    // image, so a volume with holochain/var/databases and no holochain/databases
    // was written by a conductor on the upstream path (the staging decoy, 10-24).
    const image = state.manifest?.generations?.[0]?.conductor?.image;
    const volume = legacyDataMount(legacy.inspect)?.volume;
    if (image && volume) {
      try {
        const layout = await volumeLayout(image, volume);
        if (layout.upstream) { auth.dataRoot = '/var/local/lib/holochain'; auth.lairRoot = layout.ks ? '/var/local/lib/holochain/ks' : undefined; }
        log(`read the layout of ${volume}: ${layout.upstream ? 'upstream data path (/var/local/lib/holochain)' : 'image data path (/data/holochain)'}`);
      } catch (e) { log(`could not read the layout of ${volume} (${e.message}); assuming /data/holochain`); }
    }
  }
  auth.authBootstrap ||= COMMUNITY_AUTH_MATERIAL;
  auth.authRelay ||= auth.authBootstrap;
  auth.tracing ||= 'info,kitsune2=info';
  state.auth = auth;
  persist();
  return withEnvOverrides(auth);
}

/** Which data path a bare volume was written under: a throwaway, never-started container stats two paths. */
async function volumeLayout(image, volume) {
  await docker.pullImage(image);
  const probe = await docker.createContainer(`flowsta-agent-layout-${Date.now()}`, { Image: image, Entrypoint: ['/bin/true'], HostConfig: { Binds: [`${volume}:/data:ro`] } });
  try {
    const upstreamDbs = await docker.statPath(probe.Id, '/data/holochain/var/databases');
    const imageDbs = await docker.statPath(probe.Id, '/data/holochain/databases');
    const ks = await docker.statPath(probe.Id, '/data/holochain/var/ks');
    return { upstream: !!upstreamDbs && !imageDbs, ks: !!ks };
  } finally {
    await docker.removeContainer(probe.Id, { force: true }).catch(() => {});
  }
}

function desiredFrom(manifest, auth) {
  return {
    agentImage: manifest.agent.image,
    generations: manifest.generations.map((g) => {
      const config = renderConductorConfig(g, { ...auth, allowedOrigins: cfg.allowedOrigins, requestLimit: cfg.requestLimit });
      const conductorEnv = cfg.conductorEnvFor.includes(g.id) ? cfg.conductorEnv : [];
      return { id: g.id, state: g.state, image: g.conductor.image, adminPort: g.conductor.admin_port, config, configSha: configShaOf(config, conductorEnv), env: conductorEnv, adopts: g.adopts_legacy_conductor === true, dnas: g.dnas, holochain: g.holochain, limit: limitFor(manifest, cfg.label, g.id) };
    }),
  };
}

// ── changes ──────────────────────────────────────────────────────────────────

async function createConductor(gen, { dataVolume, dataBind }, sequence) {
  const name = containerNameFor(gen.id);
  await docker.pullImage(gen.image);
  if (!dataBind) await docker.createVolume(dataVolume, { [MANAGED_LABEL]: 'agent', [GENERATION_LABEL]: gen.id }).catch((e) => { if (e.status !== 409) throw e; });
  const labels = { [MANAGED_LABEL]: 'agent', [GENERATION_LABEL]: gen.id, [CONFIG_LABEL]: gen.configSha, [IMAGE_LABEL]: gen.image, [SEQUENCE_LABEL]: String(sequence) };
  // The manifest's ceiling for this node and line when it has one that sits
  // above the size restart (lib/limits.mjs), else the node's own CONDUCTOR_MEMORY.
  const ceiling = limitVerdict(gen.limit, { have: null, running: false, totalBytes: vmMemory(), policy: state.manifest?.memory_restart, generation: gen.id });
  if (gen.limit && !ceiling.apply) log(`${gen.id}: ${ceiling.reason}`);
  const memory = ceiling.apply ? gen.limit : { memoryBytes: cfg.memoryBytes, memorySwapBytes: cfg.memorySwapBytes };
  const created = await docker.createContainer(name, conductorContainerSpec({ image: gen.image, generation: gen.id, dataVolume, dataBind, labels, env: gen.env || [], memoryBytes: memory.memoryBytes, memorySwapBytes: memory.memorySwapBytes }));
  try {
    await docker.putArchive(created.Id, TEMPLATE_DIR, tarOfFile(TEMPLATE_FILE, gen.config));
    await docker.startContainer(created.Id);
  } catch (e) {
    // A container that never started must not keep the generation's name.
    await docker.removeContainer(created.Id, { force: true }).catch(() => {});
    throw e;
  }
  return created.Id;
}

/** Give a container a name, evicting a stopped container that holds it. */
async function renameEvicting(id, name) {
  try { await docker.renameContainer(id, name); return; } catch (e) { if (e.status !== 409) throw e; }
  const holder = await docker.inspectContainer(name);
  if (holder && holder.Id !== id && !holder.State?.Running) await docker.removeContainer(holder.Id, { force: true });
  await docker.renameContainer(id, name);
}

async function verifyGeneration(gen, containerId, sinceUnix, { adminWaitMs, expectedApps = [] } = {}) {
  return verifyConductor({ adminUrl: `ws://localhost:${gen.adminPort}`, holochain: gen.holochain, expectedApps, docker, containerId, sinceUnix, adminWaitMs, log });
}

/** The apps a running conductor holds, so its replacement can be held to the same list. */
async function appsOf(adminPort, holochain) {
  let admin;
  try {
    admin = await connectAdmin(`ws://localhost:${adminPort}`, { waitMs: 20000, holochain });
    const apps = await admin.listApps({});
    return apps.map((a) => ({ id: a.installed_app_id, running: isRunning(a.status) }));
  } catch (e) {
    log(`could not list the running conductor's apps (${e.message}); the replacement is verified without them`);
    return [];
  } finally {
    await admin?.client.close().catch(() => {});
  }
}

/** Replace (or adopt) with rollback: the old container is kept as <name>-previous until the new one verifies. */
async function swapConductor(gen, oldContainer, { dataVolume, dataBind }, sequence, reason) {
  const name = containerNameFor(gen.id);
  const started = nowUnix();
  log(`${gen.id}: ${reason}; replacing ${oldContainer.name} on ${dataBind || dataVolume}`);
  // What the old conductor holds is what the new one must hold: a conductor
  // that comes up empty beside the real data (a changed data path) fails here.
  // A stopped old conductor cannot be asked; the list the agent kept from its
  // last report stands in, so the decoy guard holds on recoveries too.
  const expectedApps = oldContainer.running === false ? (state.generations[gen.id]?.apps || []) : await appsOf(gen.adminPort, gen.holochain);
  if (expectedApps.length) log(`${gen.id}: the replacement must carry ${expectedApps.length} apps (${expectedApps.filter((a) => a.running).length} running)`);
  try {
    await docker.pullImage(gen.image);
  } catch (e) {
    // Nothing was touched; remember the digest so a bad manifest is not retried every minute.
    const g = (state.generations[gen.id] ||= {});
    g.failed = { image: gen.image, configSha: gen.configSha, at: Date.now(), reason: `pull: ${e.message}` };
    remember(state, { event: 'pull_failed', generation: gen.id, image: gen.image, reason: e.message });
    persist();
    throw e;
  }
  await docker.updateContainer(oldContainer.id, { RestartPolicy: { Name: 'no' } }).catch(() => {});
  await docker.stopContainer(oldContainer.id, 90);
  // A survivor of an interrupted rollback already carries the -previous name.
  if (oldContainer.name !== `${name}-previous`) await docker.renameContainer(oldContainer.id, `${name}-previous`);
  let newId;
  try {
    newId = await createConductor(gen, { dataVolume, dataBind }, sequence);
    const verdict = await verifyGeneration(gen, newId, started, { expectedApps });
    if (!verdict.ok) throw new Error(`verification failed: ${verdict.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.reason}`).join('; ')}`);
  } catch (e) {
    log(`${gen.id}: ROLLBACK (${e.message})`);
    if (newId) await docker.removeContainer(newId, { force: true }).catch(() => {});
    await renameEvicting(oldContainer.id, oldContainer.name).catch((err) => log(`${gen.id}: could not give ${oldContainer.name} its name back: ${err.message}`));
    await docker.updateContainer(oldContainer.id, { RestartPolicy: { Name: 'unless-stopped' } }).catch(() => {});
    await docker.startContainer(oldContainer.id);
    const g = (state.generations[gen.id] ||= {});
    g.lastRollback = { at: new Date().toISOString(), image: gen.image, reason: e.message };
    g.failed = { image: gen.image, configSha: gen.configSha, at: Date.now() };
    remember(state, { event: 'rollback', generation: gen.id, image: gen.image, reason: e.message });
    persist();
    return false;
  }
  await docker.removeContainer(oldContainer.id, { force: true }).catch(() => {});
  const g = (state.generations[gen.id] ||= {});
  g.previousImage = oldContainer.image;
  g.image = gen.image; g.configSha = gen.configSha; g.dataVolume = dataVolume || null; g.dataBind = dataBind || null;
  g.lastChange = { at: new Date().toISOString(), reason, from: oldContainer.image, to: gen.image };
  delete g.failed;
  remember(state, { event: 'replaced', generation: gen.id, reason, image: gen.image });
  persist();
  log(`${gen.id}: now on ${gen.image.split('@')[1]}`);
  return true;
}

async function applyAction(action, desired, observed) {
  const gen = desired.generations.find((g) => g.id === action.generation);
  const sequence = state.manifest.sequence;
  const g = (state.generations[action.generation] ||= {});
  if (g.failed && gen && g.failed.image === gen.image && g.failed.configSha === gen.configSha && Date.now() - g.failed.at < 24 * 3600 * 1000) {
    return `${action.generation}: skipping ${action.type}; this exact image+config rolled back ${Math.round((Date.now() - g.failed.at) / 60000)} min ago (retry after 24 h or a new manifest)`;
  }
  switch (action.type) {
    case 'create': {
      const started = nowUnix();
      const volume = g.dataVolume || dataVolumeFor(gen.id);
      log(`${gen.id}: creating conductor on volume ${volume}`);
      const id = await createConductor(gen, { dataVolume: volume }, sequence);
      g.image = gen.image; g.configSha = gen.configSha; g.dataVolume = volume;
      g.lastChange = { at: new Date().toISOString(), reason: 'created', to: gen.image };
      persist();
      const verdict = await verifyGeneration(gen, id, started);
      remember(state, { event: 'created', generation: gen.id, image: gen.image, verified: verdict.ok });
      persist();
      return `${gen.id}: created${verdict.ok ? '' : ' (verification incomplete; will keep checking)'}`;
    }
    case 'adopt': {
      const mount = legacyDataMount(observed.legacy.inspect);
      if (!mount) throw new Error(`${observed.legacy.name} has no /data mount; refusing to adopt`);
      if (!observed.legacy.id) {
        const started = nowUnix();
        log(`${gen.id}: creating conductor on the existing ${observed.legacy.name}`);
        const id = await createConductor(gen, { dataVolume: mount.volume, dataBind: mount.bind }, sequence);
        Object.assign(g, { image: gen.image, configSha: gen.configSha, dataVolume: mount.volume || null, dataBind: mount.bind || null, adopted: { from: observed.legacy.name, at: new Date().toISOString() }, lastChange: { at: new Date().toISOString(), reason: 'adopted volume', to: gen.image } });
        persist();
        const verdict = await verifyGeneration(gen, id, started);
        remember(state, { event: 'adopted_volume', generation: gen.id, volume: mount.volume || mount.bind, verified: verdict.ok });
        persist();
        return `${gen.id}: adopted ${observed.legacy.name}`;
      }
      const ok = await swapConductor(gen, { id: observed.legacy.id, name: observed.legacy.name, image: observed.legacy.inspect.Config?.Image, running: observed.legacy.running }, { dataVolume: mount.volume, dataBind: mount.bind }, sequence, `adopting ${observed.legacy.name}`);
      if (ok) { g.adopted = { from: observed.legacy.name, at: new Date().toISOString() }; persist(); }
      return `${gen.id}: adopt ${ok ? 'done' : 'rolled back'}`;
    }
    case 'replace': {
      const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id);
      const mount = legacyDataMount({ Mounts: c.mounts }) || { volume: g.dataVolume || dataVolumeFor(gen.id) };
      const ok = await swapConductor(gen, c, { dataVolume: mount.volume, dataBind: mount.bind }, sequence, action.reason);
      return `${gen.id}: replace ${ok ? 'done' : 'rolled back'}`;
    }
    case 'start': {
      const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id);
      await docker.startContainer(c.id);
      return `${gen.id}: started`;
    }
    case 'stop': {
      const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === action.generation);
      await docker.updateContainer(c.id, { RestartPolicy: { Name: 'no' } }).catch(() => {});
      await docker.stopContainer(c.id, 90);
      remember(state, { event: 'stopped', generation: action.generation, reason: action.reason });
      persist();
      return `${action.generation}: stopped (${action.reason}); data volume kept`;
    }
    case 'self-update':
      return selfUpdate(action.image, observed.self);
    default:
      return `unknown action ${action.type}`;
  }
}

/** Start the new agent from the manifest's digest with this container's settings, then step aside. */
async function selfUpdate(image, self) {
  if (!self) return 'self-update skipped: cannot inspect own container (set AGENT_CONTAINER_NAME)';
  if (state.agent?.failed?.image === image && Date.now() - state.agent.failed.at < FAILED_IMAGE_TTL_MS) {
    return `agent: skipping self-update; ${image.split('@')[1]} failed ${Math.round((Date.now() - state.agent.failed.at) / 60000)} min ago (${state.agent.failed.reason}); retry after 24 h or a new manifest`;
  }
  log(`agent: updating to ${image.split('@')[1]}`);
  await docker.pullImage(image);
  // Carry the operator's settings, not the old image's own ENV (AGENT_VERSION
  // and the like belong to the image that is being replaced).
  const imageEnv = new Set((await docker.inspectImage(self.Config.Image))?.Config?.Env || []);
  const spec = {
    Image: image,
    Env: (self.Config.Env || []).filter((e) => !imageEnv.has(e)),
    Labels: { ...(self.Config.Labels || {}), [IMAGE_LABEL]: image },
    HostConfig: { NetworkMode: self.HostConfig.NetworkMode, RestartPolicy: { Name: 'unless-stopped' }, Binds: self.HostConfig.Binds, Mounts: self.HostConfig.Mounts, LogConfig: self.HostConfig.LogConfig },
  };
  await docker.updateContainer(self.Id, { RestartPolicy: { Name: 'no' } });
  await docker.renameContainer(self.Id, `${cfg.selfName}-previous`);
  try {
    const created = await docker.createContainer(cfg.selfName, spec);
    await docker.startContainer(created.Id);
  } catch (e) {
    await docker.renameContainer(self.Id, cfg.selfName).catch(() => {});
    await docker.updateContainer(self.Id, { RestartPolicy: { Name: 'unless-stopped' } }).catch(() => {});
    throw e;
  }
  state.agent = { previousImage: self.Config.Image, image, lastChange: new Date().toISOString() };
  remember(state, { event: 'agent_replaced', from: self.Config.Image, to: image });
  persist();
  log('agent: handed over; exiting');
  setTimeout(() => process.exit(0), 500);
  return 'agent: replaced';
}

/**
 * After this agent's FIRST GOOD TICK: the agent it replaced (and any agent
 * that rolled itself back) is retired. Not at start: a new image that
 * starts and then fails every tick must leave its predecessor in place.
 */
let retiredPrevious = false;
let startupFailures = 0;
async function retirePreviousAgent() {
  for (const suffix of ['-previous', '-failed']) {
    const prev = await docker.inspectContainer(`${cfg.selfName}${suffix}`);
    if (!prev) continue;
    if (prev.State?.Running) await docker.stopContainer(prev.Id, 30).catch(() => {});
    await docker.removeContainer(prev.Id, { force: true }).catch(() => {});
    log(`agent: ${cfg.selfName}${suffix} removed`);
  }
  retiredPrevious = true;
}

/** This agent failed its first ticks and a predecessor exists: hand back, remember the image, exit. */
async function rollbackSelf(reason) {
  const prev = await docker.inspectContainer(`${cfg.selfName}-previous`);
  if (!prev) return;
  const self = await docker.inspectContainer(cfg.selfName);
  const image = self?.Config?.Image || 'unknown';
  log(`agent: ROLLBACK to the previous agent after ${startupFailures} failed ticks (${reason})`);
  state.agent = { ...(state.agent || {}), failed: { image, at: Date.now(), reason } };
  remember(state, { event: 'agent_rollback', image, reason });
  persist();
  if (self) await docker.renameContainer(self.Id, `${cfg.selfName}-failed`).catch(() => {});
  await renameEvicting(prev.Id, cfg.selfName);
  await docker.updateContainer(prev.Id, { RestartPolicy: { Name: 'unless-stopped' } }).catch(() => {});
  await docker.startContainer(prev.Id);
  if (self) await docker.updateContainer(self.Id, { RestartPolicy: { Name: 'no' } }).catch(() => {});
  setTimeout(() => process.exit(0), 500);
}

// ── per-generation upkeep (any time) ────────────────────────────────────────

async function upkeep(desired, observed) {
  for (const gen of desired.generations) {
    if (gen.state === 'retired') continue;
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    if (!c) continue;
    const dnas = gen.state === 'serving' ? gen.dnas : [];
    if (dnas.length === 0) continue;
    let admin;
    try {
      // Installing or enabling a DNA compiles its wasm; on a small box that
      // is minutes, so this client waits up to 15.
      admin = await connectAdmin(`ws://localhost:${gen.adminPort}`, { waitMs: 15000, holochain: gen.holochain, callTimeoutMs: 15 * 60 * 1000 });
      const r = await reconcileDnas(admin, dnas, { happsDir: cfg.happsDir, downloadDir: `/tmp/flowsta-agent-${gen.id}`, log, allowedHost: apiHost });
      if (r.installed.length) { remember(state, { event: 'dnas_installed', generation: gen.id, apps: r.installed }); persist(); }
      if (r.enabled.length) { remember(state, { event: 'dnas_enabled', generation: gen.id, apps: r.enabled }); persist(); }
      for (const f of r.failed) log(`${gen.id}: DNA ${f.app_id} not installed: ${f.reason}`);
      // An app installed from the manifest's bundle has that bundle's
      // coordinator; one installed earlier takes a newer revision here.
      const mine = (state.generations[gen.id] ||= {});
      const revisions = (mine.coordinators ||= {});
      for (const id of r.installed) { const d = dnas.find((x) => x.app_id === id); if (d?.coordinator) revisions[id] = d.coordinator; }
      const co = await refreshCoordinators(admin, dnas, { known: revisions, happsDir: cfg.happsDir, downloadDir: `/tmp/flowsta-agent-coordinators-${gen.id}`, allowedHost: apiHost, log });
      for (const a of co.applied) { revisions[a.app_id] = a.coordinator; remember(state, { event: 'coordinator_applied', generation: gen.id, app: a.app_id, coordinator: a.coordinator }); }
      for (const f of co.failed) log(`${gen.id}: coordinator for ${f.app_id} not applied: ${f.reason}`);
      if (r.installed.length || co.applied.length) persist();
      for (const id of r.elsewhere) {
        const seen = (state.generations[gen.id] ||= {}).elsewhere ||= [];
        if (!seen.includes(id)) { seen.push(id); log(`${gen.id}: DNA ${id} already runs under another app id; left as it is`); persist(); }
      }
    } catch (e) {
      log(`${gen.id}: upkeep skipped (${e.message})`);
    } finally {
      await admin?.client.close().catch(() => {});
    }
  }
}

async function applyAdvisories(manifest, desired, observed, isWindow) {
  for (const a of actionableAdvisories(manifest, { applied: new Set(state.advisories_applied), inWindow: isWindow, securityAnytime: cfg.securityAnytime })) {
    if (a.action === 'restart-conductor') {
      const targets = a.generation ? [a.generation] : desired.generations.filter((g) => g.state !== 'retired').map((g) => g.id);
      for (const id of targets) {
        const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === id);
        if (!c) continue;
        log(`advisory ${a.id}: restarting ${id}`);
        await docker.request('POST', `/containers/${c.id}/restart?t=90`, { timeoutMs: 150000 });
      }
    }
    // 'update' advisories carry no action of their own: the generation's new digest in the same manifest is the update.
    state.advisories_applied.push(a.id);
    remember(state, { event: 'advisory_applied', id: a.id, action: a.action, severity: a.severity });
    persist();
  }
}

// ── stuck registrations (any time; lib/registration.mjs) ────────────────────

let lastRegistrationCheckAt = 0;
/** Several times what a conductor writes in 31 minutes; a conductor flooding its log must not fill the agent's memory. */
const REGISTRATION_READ_LINES = 100000;

async function bootstrapAnswers(origin) {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(15000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function registrationWatch(desired, observed) {
  if (Date.now() - lastRegistrationCheckAt < 5 * 60 * 1000) return;
  lastRegistrationCheckAt = Date.now();
  for (const gen of desired.generations) {
    if (gen.state === 'retired') continue;
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    if (!c) continue;
    try {
      const info = await docker.inspectContainer(c.id);
      const startedAt = Date.parse(info?.State?.StartedAt || '') || Date.now();
      const text = await docker.logs(c.id, { since: nowUnix() - 31 * 60, tail: REGISTRATION_READ_LINES, timestamps: true });
      const g = (state.generations[gen.id] ||= {});
      const errors = putErrors(text);
      // For the report: refused registrations in the last 30 minutes.
      g.putErrors30m = errors.filter((e) => Date.now() - e.at <= 30 * 60 * 1000).length;
      const v = registrationVerdict(errors, { now: Date.now(), startedAt, lastRestartAt: g.lastRegistrationRestart ? Date.parse(g.lastRegistrationRestart) : null });
      if (!v.restart) continue;
      if (v.bootstrap && !(await bootstrapAnswers(v.bootstrap))) {
        log(`${gen.id}: bootstrap registrations refused (${v.reason}), but ${v.bootstrap} does not answer either; not restarting`);
        continue;
      }
      if (cfg.dryRun) { log(`DRY RUN: would restart ${gen.id}: bootstrap registrations refused (${v.reason})`); continue; }
      log(`${gen.id}: restarting the conductor: bootstrap registrations refused (${v.reason})`);
      await docker.request('POST', `/containers/${c.id}/restart?t=90`, { timeoutMs: 150000 });
      g.lastRegistrationRestart = new Date().toISOString();
      remember(state, { event: 'registration_restart', generation: gen.id, reason: v.reason });
      persist();
    } catch (e) {
      log(`${gen.id}: registration check skipped (${e.message})`);
    }
  }
}

// ── data requests left unanswered (any time; lib/answering.mjs) ─────────────

let lastAnsweringCheckAt = 0;

async function answeringWatch(desired, observed) {
  if (Date.now() - lastAnsweringCheckAt < 5 * 60 * 1000) return;
  lastAnsweringCheckAt = Date.now();
  for (const gen of desired.generations) {
    if (gen.state === 'retired') continue;
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    if (!c) continue;
    try {
      const info = await docker.inspectContainer(c.id);
      const now = Date.now();
      const startedAt = Date.parse(info?.State?.StartedAt || '') || now;
      // A bounded read: a full queue writes thousands of lines a minute.
      const text = await docker.logs(c.id, { since: nowUnix() - READ_SECONDS, tail: READ_LINES, timestamps: true });
      const g = (state.generations[gen.id] ||= {});
      const dropped = droppedRequests(text, { now });
      const before = g.answering || {};
      const v = answeringVerdict(dropped, {
        now,
        startedAt,
        fullSince: before.full_since ? Date.parse(before.full_since) : null,
        lastCheckAt: before.at ? Date.parse(before.at) : null,
        restarts: (g.answeringRestarts || []).map((t) => Date.parse(t)),
      });
      g.answering = { dropped, full_since: v.fullSince ? new Date(v.fullSince).toISOString() : null, verdict: v.reason, at: new Date(now).toISOString() };
      // Kept on disk when a run begins or ends, so an agent that starts again knows of it.
      if (!!v.fullSince !== !!before.full_since) { if (v.fullSince) log(`${gen.id}: ${v.reason}`); persist(); }
      if (!v.restart) continue;
      if (cfg.dryRun) { log(`DRY RUN: would restart ${gen.id}: ${v.reason}`); continue; }
      log(`${gen.id}: restarting the conductor: ${v.reason}`);
      // Written down before the restart: an agent that stops during it must not make another on its return.
      g.lastAnsweringRestart = new Date().toISOString();
      g.answeringRestarts = [...(g.answeringRestarts || []), g.lastAnsweringRestart].slice(-8);
      g.answering.full_since = null;
      remember(state, { event: 'answering_restart', generation: gen.id, reason: v.reason });
      persist();
      await docker.request('POST', `/containers/${c.id}/restart?t=90`, { timeoutMs: 150000 });
      // One conductor per check of this watch: the other line waits five minutes.
      break;
    } catch (e) {
      log(`${gen.id}: data request check skipped (${e.message})`);
    }
  }
}

// ── conductor size (any time, in the node's slot; lib/memory.mjs) ───────────

let lastMemoryCheckAt = 0;

async function memoryWatch(manifest, desired, observed) {
  if (Date.now() - lastMemoryCheckAt < 5 * 60 * 1000) return;
  lastMemoryCheckAt = Date.now();
  const totalBytes = vmMemory();
  for (const gen of desired.generations) {
    if (gen.state === 'retired') continue;
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    if (!c) continue;
    try {
      const [stats, info, swapBytes] = await Promise.all([docker.containerStats(c.id), docker.inspectContainer(c.id), containerSwap(c.id)]);
      // Swap counts: Docker's figure leaves it out, and a conductor the VM
      // has pushed into swap holds that memory all the same (Europe 11-05:
      // 43 % resident, 52 % with its swap).
      const resident = containerMemory(stats);
      const usedBytes = resident === null ? null : resident + (swapBytes || 0);
      const g = (state.generations[gen.id] ||= {});
      const v = memoryVerdict({ usedBytes, totalBytes }, {
        policy: manifest.memory_restart,
        label: cfg.label,
        generation: gen.id,
        now: new Date(),
        startedAt: Date.parse(info?.State?.StartedAt || '') || Date.now(),
        lastRestartAt: g.lastMemoryRestart ? Date.parse(g.lastMemoryRestart) : null,
      });
      g.memory = { used_bytes: usedBytes, swap_bytes: swapBytes, share: v.share === null ? null : Math.round(v.share * 1000) / 1000, verdict: v.reason, at: new Date().toISOString() };
      if (!v.restart) continue;
      if (cfg.dryRun) { log(`DRY RUN: would restart ${gen.id}: ${v.reason}`); continue; }
      log(`${gen.id}: restarting the conductor for its size: ${v.reason}`);
      await docker.request('POST', `/containers/${c.id}/restart?t=90`, { timeoutMs: 150000 });
      g.lastMemoryRestart = new Date().toISOString();
      remember(state, { event: 'memory_restart', generation: gen.id, reason: v.reason, used_bytes: usedBytes });
      persist();
      // One conductor per check: another line of this node that is due waits
      // for the next check, so the node is never without both at once.
      break;
    } catch (e) {
      log(`${gen.id}: memory check skipped (${e.message})`);
    }
  }
}

/** The VM's memory in bytes. */
function vmMemory() {
  return readHost(cfg.stateDir).mem_total || os.totalmem();
}

// ── conductor memory ceilings (any time, no restart; lib/limits.mjs) ────────

let lastLimitCheckAt = 0;

async function limitsWatch(manifest, desired, observed) {
  if (Date.now() - lastLimitCheckAt < 5 * 60 * 1000) return;
  lastLimitCheckAt = Date.now();
  const totalBytes = vmMemory();
  for (const gen of desired.generations) {
    if (gen.state === 'retired' || !gen.limit) continue;
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id);
    if (!c) continue;
    try {
      const info = await docker.inspectContainer(c.id);
      if (!info) continue;
      const running = info.State?.Running === true;
      const have = { memoryBytes: info.HostConfig?.Memory || 0, memorySwapBytes: info.HostConfig?.MemorySwap || 0 };
      let residentBytes = null; let swapBytes = null;
      if (running) {
        const [stats, swap] = await Promise.all([docker.containerStats(c.id), containerSwap(c.id)]);
        residentBytes = containerMemory(stats);
        swapBytes = swap;
      }
      const v = limitVerdict(gen.limit, { have, running, residentBytes, swapBytes, totalBytes, policy: manifest.memory_restart, generation: gen.id });
      const g = (state.generations[gen.id] ||= {});
      const before = g.limit?.kind;
      g.limit = { kind: v.kind, verdict: v.reason, at: new Date().toISOString() };
      if (!v.apply) {
        // Said once per change of case, not every five minutes.
        if (v.kind !== 'in-place' && v.kind !== before) log(`${gen.id}: memory ceiling: ${v.reason}`);
        continue;
      }
      if (cfg.dryRun) { log(`DRY RUN: would set on ${gen.id}: ${v.reason}`); continue; }
      await docker.updateContainer(c.id, { Memory: gen.limit.memoryBytes, MemorySwap: gen.limit.memorySwapBytes });
      log(`${gen.id}: memory ${v.reason} set on the ${running ? 'running' : 'stopped'} conductor (was ${have.memoryBytes ? `${Math.round(have.memoryBytes / 1048576)} MB, ${Math.round(have.memorySwapBytes / 1048576)} MB with swap` : 'none'}); no restart`);
      remember(state, { event: 'memory_limit', generation: gen.id, memory_bytes: gen.limit.memoryBytes, memory_swap_bytes: gen.limit.memorySwapBytes, was_bytes: have.memoryBytes || null });
      persist();
    } catch (e) {
      log(`${gen.id}: memory ceiling check skipped (${e.message})`);
    }
  }
}

/** A conductor container's swap (cgroup v2), read inside it; null when unreadable. */
// ── holding what this node is asked to (lib/holder.mjs, lib/hold-loop.mjs) ───

/** Per generation, kept across ticks: what waits (it outlives a dropped connection) and the open connection. */
const holdings = new Map();
/** A conductor that cannot hold yet is asked again this often, not every tick. */
const HOLD_RETRY_MS = 30 * 60 * 1000;
/** No step of holding keeps a round of the agent waiting longer than this. */
const HOLD_CLOSE_MS = 10 * 1000;
const HOLD_OPEN_MS = 4 * 60 * 1000;
const HOLD_ROUND_MS = 6 * 60 * 1000;

async function holdWatch(desired, observed) {
  if (!cfg.holdApp) return;
  // A generation the manifest no longer lists takes its connection and its queue with it.
  for (const [id, gone] of holdings) {
    if (desired.generations.some((g) => g.id === id)) continue;
    if (gone.holding) await within(gone.holding.close(), HOLD_CLOSE_MS, 'closing').catch(() => {});
    holdings.delete(id);
  }
  for (const gen of desired.generations) {
    const serves = gen.state === 'serving' && (gen.dnas || []).some((d) => appIdKey(d.app_id) === appIdKey(cfg.holdApp));
    const running = observed.managed.some((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    let mine = holdings.get(gen.id);
    if (!serves || !running) {
      if (mine?.holding) { const was = mine.holding; mine.holding = null; await within(was.close(), HOLD_CLOSE_MS, 'closing').catch(() => {}); }
      continue;
    }
    if (!mine) { mine = { holder: newHolder(), holding: null, lastRound: Date.now(), retryAt: 0, waits: null }; holdings.set(gen.id, mine); }
    try {
      if (!mine.holding) {
        if (Date.now() < mine.retryAt) continue;
        const holding = await within(openHolding({ adminUrl: `ws://localhost:${gen.adminPort}`, holochain: gen.holochain, appId: cfg.holdApp, holder: mine.holder, manifest: () => state.manifest, log }), HOLD_OPEN_MS, 'opening holding');
        if (!holding.ready) {
          // Soon at first (a conductor that has just restarted takes a few
          // minutes to run its apps), then less and less often.
          mine.tries = (mine.tries || 0) + 1;
          mine.retryAt = Date.now() + Math.min(HOLD_RETRY_MS, 60 * 1000 * 2 ** (mine.tries - 1));
          if (mine.waits !== holding.reason) { mine.waits = holding.reason; log(`${gen.id}: not holding yet: ${holding.reason}`); }
          continue;
        }
        if (holding.grantedNow) { remember(state, { event: 'hold_opened', generation: gen.id, app: cfg.holdApp }); persist(); }
        mine.waits = null;
        mine.tries = 0;
        log(`${gen.id}: holding what it is asked on ${cfg.holdApp}`);
        mine.holding = holding;
      }
      // A conductor that restarted between ticks took the connection with it, and a
      // dead connection hears no asks: this call is what notices.
      await mine.holding.alive();
      if (Date.now() - mine.lastRound >= HOLD_EVERY_MS) {
        mine.lastRound = Date.now();
        await within(mine.holding.round(), HOLD_ROUND_MS, 'a round of holding');
      }
    } catch (e) {
      log(`${gen.id}: holding stopped (${e.message}); it opens again`);
      // The connection is dropped first and closed without waiting on it: a
      // conductor that went away can leave its close waiting for good, and
      // that would stop every round of this agent, not only holding.
      if (mine.holding) { const was = mine.holding; mine.holding = null; await within(was.close(), HOLD_CLOSE_MS, 'closing').catch(() => {}); }
    }
  }
}

async function containerSwap(id) {
  try {
    const r = await docker.exec(id, ['cat', '/sys/fs/cgroup/memory.swap.current'], { timeoutMs: 15000 });
    return r.exitCode === 0 ? parseSwapCurrent(r.output) : null;
  } catch {
    return null;
  }
}

// ── the ProofPoll carrier (where the manifest has `carrier`; lib/carrier.mjs) ─

/** The pass under way: { child, policy, startedAt, endedAt, stdout, stderr, done, stopping }. */
let carrierRun = null;

async function carrierWatch(manifest, desired, observed, changed) {
  const c = (state.carrier ||= {});
  if (carrierRun) {
    if (carrierRun.done) return carrierFinished(desired, observed);
    if (Date.now() - carrierRun.startedAt > MAX_RUN_MS && !carrierRun.stopping) {
      log('carrier: the pass has run for 2 hours; stopping it');
      stopPass(carrierRun);
    }
    return;
  }
  const policy = manifest.carrier;
  const now = Date.now();
  const notDue = carrierNotDue(policy, {
    now,
    lastRunAt: c.last_run_at ? Date.parse(c.last_run_at) : null,
    lastSkipAt: c.last_skip_at ? Date.parse(c.last_skip_at) : null,
    binary: fs.existsSync(cfg.carrierBin),
  });
  if (notDue) {
    // Said once when it changes (a manifest with the block but no binary, an end date passed).
    if (policy && notDue !== c.not_due && !/less than/.test(notDue)) log(`carrier: not running (${notDue})`);
    c.not_due = notDue;
    return;
  }
  const genFor = (line) => desired.generations.find((g) => g.id === policy.lines[line]);
  const startedAt = {};
  const ports = {};
  for (const line of ['v06', 'v07']) {
    const g = genFor(line);
    ports[line] = g?.adminPort;
    const cont = g && g.state !== 'retired' && observed.managed.find((x) => x.labels[GENERATION_LABEL] === g.id && x.running);
    const info = cont ? await docker.inspectContainer(cont.id).catch(() => null) : null;
    startedAt[line] = Date.parse(info?.State?.StartedAt || '') || null;
  }
  const held = carrierHeldBack(policy, { now, startedAt, memAvailable: readHost(cfg.stateDir).mem_available, changed });
  if (held) {
    if (held !== c.held_back) log(`carrier: due, held back (${held}); trying again in 10 minutes`);
    c.held_back = held;
    c.last_skip_at = new Date(now).toISOString();
    persist();
    return;
  }
  const args = carrierArgs(policy, { port06: ports.v06, port07: ports.v07, origin: 'flowsta-agent', stateFile: path.join(cfg.stateDir, 'proofpoll-carrier.json') });
  log(`carrier: starting a pass${policy.dry_run ? ' (dry run: counts only)' : ''}`);
  carrierRun = startPass(cfg.carrierBin, args, policy, { now });
  Object.assign(c, { last_run_at: new Date(now).toISOString(), last_skip_at: null, held_back: null, not_due: null });
  persist();
}

/** A pass ended: log and keep what it did, then restart the 0.7 conductor if it wrote. */
async function carrierFinished(desired, observed) {
  const run = carrierRun;
  carrierRun = null;
  const c = state.carrier;
  const { code, signal, error } = run.done;
  const report = parseCarrierReport(run.stdout);
  const exit = error ? 'error' : signal || code;
  const secs = Math.round(((run.endedAt || Date.now()) - run.startedAt) / 1000);
  log(`carrier: ${error ? `could not run (${error})` : carrierSummary(report, exit)} in ${secs} s`);
  // stderr names each refused or failed record and why a pass stopped; counts only, no keys.
  if (run.stderr.trim() && (exit !== 0 || report?.failed)) log(`carrier stderr: ${tail(run.stderr.trim(), 2000)}`);
  Object.assign(c, { last_exit: exit, last_ended_at: new Date(run.endedAt || Date.now()).toISOString(), last_seconds: secs, last_report: report, passes: (c.passes || 0) + 1 });
  remember(state, { event: 'carrier_pass', exit, seconds: secs, dry_run: !!report?.dry_run, wrote: !!report?.wrote, carried: report?.carried || null, failed: report?.failed ?? null, stopped: report?.stopped || null });
  persist();
  if (!restartAfterPass(run.policy, report)) return;
  const g = desired.generations.find((x) => x.id === run.policy.lines.v07);
  const cont = g && observed.managed.find((x) => x.labels[GENERATION_LABEL] === g.id && x.running);
  if (!cont) return;
  log(`${g.id}: restarting the conductor after the carrier wrote (it gives back the memory the calls kept)`);
  try {
    await docker.request('POST', `/containers/${cont.id}/restart?t=90`, { timeoutMs: 150000 });
    c.last_restart_at = new Date().toISOString();
    remember(state, { event: 'carrier_restart', generation: g.id });
    persist();
  } catch (e) {
    log(`${g.id}: restart after the carrier failed (${e.message})`);
  }
}

// ── old images (once a day, in the window; lib/prune.mjs) ──────────────────

async function pruneImages(manifest) {
  if (state.lastPruneAt && Date.now() - Date.parse(state.lastPruneAt) < 24 * 3600 * 1000) return;
  state.lastPruneAt = new Date().toISOString();
  persist();
  try {
    const [images, containers] = await Promise.all([docker.listImages(), docker.listContainers({ all: true })]);
    const prunable = prunableImages({ images, containers, manifest, keep: [state.agent?.previousImage] });
    if (prunable.length === 0) return;
    if (cfg.dryRun) { log(`DRY RUN: would remove ${prunable.length} old image(s): ${prunable.map((p) => p.refs[0]).join(', ')}`); return; }
    let freed = 0;
    const removed = [];
    for (const p of prunable) {
      try {
        await docker.removeImage(p.id);
        freed += p.size;
        removed.push(p.refs[0]);
      } catch (e) {
        log(`old image ${p.refs[0]} kept (${e.message})`);
      }
    }
    if (removed.length) {
      log(`removed ${removed.length} old image(s), ${Math.round(freed / 1048576)} MB: ${removed.join(', ')}`);
      remember(state, { event: 'images_pruned', count: removed.length, bytes: freed });
      persist();
    }
  } catch (e) {
    log(`image cleanup skipped (${e.message})`);
  }
}

// ── report ───────────────────────────────────────────────────────────────────

async function report(desired, observed) {
  if (env.REPORT_DISABLED === '1') return;
  for (const gen of desired.generations) {
    const c = observed.managed.find((x) => x.labels[GENERATION_LABEL] === gen.id && x.running);
    if (!c) continue;
    let admin;
    try {
      // A conductor with many cells answers dump_network_metrics slowly, and
      // slowest in the minutes after a start; the report is not worth failing over.
      admin = await connectAdmin(`ws://localhost:${gen.adminPort}`, { waitMs: 15000, holochain: gen.holochain, callTimeoutMs: 10 * 60 * 1000 });
      const base = await probeConductor(admin, { label: cfg.label, software: { agent: 'flowsta-agent', version: cfg.version } });
      const g = (state.generations[gen.id] ||= {});
      // The app list the next replacement must carry, kept while the conductor can be asked.
      try { g.apps = (await admin.listApps({})).map((a) => ({ id: a.installed_app_id, running: isRunning(a.status) })); persist(); } catch {}
      // The node and this conductor, beside the network view (agent 2.0.11).
      const info = await docker.inspectContainer(c.id).catch(() => null);
      const conductor = {
        memory_bytes: g.memory?.used_bytes ?? null,
        memory_share: g.memory?.share ?? null,
        restarts: info?.RestartCount ?? null,
        oom_killed: info?.State?.OOMKilled ?? null,
        started_at: info?.State?.StartedAt || null,
        put_errors_30m: g.putErrors30m ?? null,
        last_registration_restart: g.lastRegistrationRestart || null,
        last_memory_restart: g.lastMemoryRestart || null,
        // Data requests dropped because the queue was full, in the last check's read (agent 2.0.22).
        dropped_requests: g.answering?.dropped ?? null,
        requests_full_since: g.answering?.full_since || null,
        last_answering_restart: g.lastAnsweringRestart || null,
        memory_verdict: g.memory?.verdict || null,
        // The container's ceiling as Docker holds it (agent 2.0.14); null = none.
        memory_limit_bytes: info?.HostConfig?.Memory || null,
        memory_limit_swap_bytes: info?.HostConfig?.MemorySwap || null,
        memory_limit_verdict: g.limit?.verdict || null,
      };
      const body = { ...base, host: readHost(cfg.stateDir), conductor, generation: gen.id, holochain: gen.holochain, conductor_digest: (c.image.split('@')[1] || null), agent_digest: (observed.agentImage?.split('@')[1] || null), manifest_sequence: state.manifest_sequence, manifest_issued_at: state.manifest?.issued_at || null, channel: cfg.channel, signer: cfg.signerDid, last_change: g.lastChange || null, last_rollback: g.lastRollback || null, advisories_applied: state.advisories_applied.slice(-20) };
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.nodeSecret) headers['X-Node-Secret'] = cfg.nodeSecret;
      const res = await fetch(`${cfg.apiUrl}/api/v1/vault/node/report`, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!res.ok) log(`${gen.id}: report rejected (${res.status}) ${(await res.text()).slice(0, 200)}`);
      else log(`${gen.id}: report sent (${base.dnas.length} DNAs, ${base.direct}/${base.connections} direct)`);
    } catch (e) {
      log(`${gen.id}: report failed (${e.message})`);
    } finally {
      await admin?.client.close().catch(() => {});
    }
  }
}

// ── the tick ─────────────────────────────────────────────────────────────────

async function tick() {
  if (busy) return;
  busy = true;
  roundStartedAt = Date.now();
  try {
    step('reading the manifest');
    await fetchManifest();
    const manifest = state.manifest;
    if (!manifest) return;
    warnIfStale();
    step('looking at the containers');
    const observed = await observe();
    const auth = await authMaterial(observed.legacy);
    const desired = desiredFrom(manifest, auth);
    const actions = planActions(desired, observed);
    const isWindow = inWindow(new Date(), cfg.window);
    const securityNow = cfg.securityAnytime && (manifest.advisories || []).some((a) => a.severity === 'security' && a.action === 'update' && !state.advisories_applied.includes(a.id));
    const results = []; const waiting = [];
    if (cfg.dryRun) {
      log(`DRY RUN: ${actions.length ? actions.map((a) => `${a.type} ${a.generation || a.image || ''} [${a.disruptive ? 'window' : 'any time'}] (${a.reason})`).join('; ') : 'nothing to do'}`);
      if (observed.legacy) log(`DRY RUN: legacy conductor ${observed.legacy.name} (${observed.legacy.running ? 'running' : 'stopped'}) on ${JSON.stringify(legacyDataMount(observed.legacy.inspect))}`);
      current = { manifest, actions: [], waiting: actions, lastTick: new Date().toISOString(), lastError: null };
      if (Date.now() - lastReportAt >= cfg.reportMs) { await report(desired, observed); lastReportAt = Date.now(); }
      return;
    }
    for (const action of actions) {
      const allowed = !action.disruptive || isWindow || securityNow;
      if (!allowed) { waiting.push(action); continue; }
      step(`${action.type} ${action.generation || ''}`.trim());
      try { results.push(await applyAction(action, desired, observed)); }
      catch (e) { log(`${action.type} ${action.generation || ''} failed: ${e.message}`); results.push(`${action.type}: ${e.message}`); }
    }
    if (waiting.length && (!current.waiting.length || current.lastTick === null)) log(`waiting for the window ${env.UPDATE_WINDOW || '03:00-05:00'}: ${waiting.map((a) => `${a.type} ${a.generation || ''} (${a.reason})`).join('; ')}`);
    step('looking at the containers again');
    const after = results.length ? await observe() : observed;
    step('advisories');
    await applyAdvisories(manifest, desired, after, isWindow);
    step('upkeep');
    await upkeep(desired, after);
    step('the registration check');
    await registrationWatch(desired, after);
    step('the data request check');
    await answeringWatch(desired, after);
    step('the memory check');
    await memoryWatch(manifest, desired, after);
    step('the memory ceilings');
    await limitsWatch(manifest, desired, after);
    step('the carrier check');
    await carrierWatch(manifest, desired, after, results.length > 0);
    step('holding');
    await holdWatch(desired, after);
    step('pruning images');
    if (isWindow && !waiting.length && retiredPrevious) await pruneImages(manifest);
    step('the report');
    if (Date.now() - lastReportAt >= cfg.reportMs) { await report(desired, after); lastReportAt = Date.now(); }
    current = { manifest, actions: results, waiting, lastTick: new Date().toISOString(), lastError: null };
    step('retiring the previous agent');
    if (!retiredPrevious) await retirePreviousAgent();
  } catch (e) {
    current.lastError = `${new Date().toISOString()} ${e.message}`;
    log(`tick failed: ${e.message}`);
    if (!retiredPrevious && ++startupFailures >= 3) await rollbackSelf(e.message).catch((err) => log(`agent: rollback failed: ${err.message}`));
  } finally {
    busy = false;
    roundStep = null;
  }
}

/** Stops the agent when a round has hung, so its container's restart policy starts it clean. */
function watchRounds() {
  const minutes = stuckFor({ busy, startedAt: roundStartedAt, now: Date.now(), limitMs: cfg.stuckMs });
  if (minutes === null) return;
  log(`a round has been in "${roundStep || 'an unnamed step'}" for ${minutes} min and has not ended: the agent stops here so that it starts clean`);
  try { remember(state, { event: 'round_stuck', step: roundStep, minutes }); persist(); } catch { /* the stop matters more than the note */ }
  process.exit(1);
}

// ── status page (read-only, loopback) ───────────────────────────────────────

function statusServer() {
  if (!cfg.statusPort) return;
  const server = http.createServer((req, res) => {
    if (req.url !== '/status.json' && req.url !== '/') { res.writeHead(404); return res.end(); }
    const body = {
      node: cfg.label, channel: cfg.channel, agent_version: cfg.version, signer: cfg.signerDid,
      window: env.UPDATE_WINDOW || '03:00-05:00', in_window: inWindow(new Date(), cfg.window),
      manifest: current.manifest ? { sequence: current.manifest.sequence, issued_at: current.manifest.issued_at, age_days: manifestAgeMs() === null ? null : Math.round(manifestAgeMs() / 86400000), stale: manifestAgeMs() !== null && manifestAgeMs() >= STALE_MANIFEST_MS, generations: current.manifest.generations.map((g) => ({ id: g.id, state: g.state, holochain: g.holochain, image: g.conductor.image })) } : null,
      generations: state.generations, agent: state.agent,
      advisories: (current.manifest?.advisories || []).map((a) => ({ ...a, applied: state.advisories_applied.includes(a.id) })),
      waiting_for_window: current.waiting, last_tick: current.lastTick, last_error: current.lastError,
      carrier: state.carrier ? { ...state.carrier, running: !!(carrierRun && !carrierRun.done) } : null,
      history: state.history.slice(0, 50),
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body, null, 2));
  });
  // At a hand-over the agent being replaced can still hold the port for a
  // moment (node1 11-04: EADDRINUSE, a crash, Docker's restart); try again
  // for a minute, then run without the page.
  let tries = 0;
  server.on('listening', () => log(`status on http://127.0.0.1:${cfg.statusPort}/status.json`));
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && ++tries <= 30) {
      if (tries === 1) log(`status port ${cfg.statusPort} still in use; trying again every 2 s`);
      setTimeout(() => server.listen(cfg.statusPort, '127.0.0.1'), 2000);
      return;
    }
    log(`status page off: ${e.message}`);
  });
  server.listen(cfg.statusPort, '127.0.0.1');
}

// ── main ─────────────────────────────────────────────────────────────────────

const v = await docker.version().catch((e) => { console.error(`cannot talk to Docker at ${docker.socketPath}: ${e.message}`); process.exit(1); });
log(`flowsta node agent ${cfg.version} on Docker ${v.Version}; channel ${cfg.channel}; label ${cfg.label}; trusting ${cfg.signerDid}${cfg.dryRun ? '; DRY RUN' : ''}`);
fs.mkdirSync(cfg.stateDir, { recursive: true });
statusServer();
await tick();
setInterval(tick, cfg.tickMs);
setInterval(watchRounds, 60 * 1000);

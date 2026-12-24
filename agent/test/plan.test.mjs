import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planActions, legacyDataMount, actionableAdvisories, GENERATION_LABEL, CONFIG_LABEL } from '../lib/plan.mjs';
import { parseWindow, inWindow } from '../lib/window.mjs';
import { renderConductorConfig, carryOverFromConfig, DEFAULT_ALLOWED_ORIGINS, takesRequestLimit, parseRequestLimit } from '../lib/conductor-config.mjs';
import { conductorContainerSpec } from '../lib/docker.mjs';
import { tarOfFile, filesOfTar } from '../lib/tar.mjs';

const IMG6 = 'repo/edgenode@sha256:' + '6'.repeat(64);
const IMG7 = 'repo/edgenode@sha256:' + '7'.repeat(64);
const AGENT = 'repo/agent@sha256:' + '1'.repeat(64);
const desired = {
  agentImage: AGENT,
  generations: [
    { id: 'holochain-0.6', state: 'serving', image: IMG6, configSha: 'c6', adopts: true },
    { id: 'holochain-0.7', state: 'serving', image: IMG7, configSha: 'c7', adopts: false },
  ],
};
const managed = (gen, image, configSha, running = true) => ({ name: `flowsta-conductor-${gen}`, id: gen, image, running, labels: { [GENERATION_LABEL]: gen, [CONFIG_LABEL]: configSha } });

test('first run on an existing node: adopt the legacy conductor, create the new generation', () => {
  const actions = planActions(desired, { managed: [], legacy: { name: 'flowsta-conductor', running: true }, agentImage: AGENT });
  assert.deepEqual(actions.map((a) => [a.type, a.generation, a.disruptive]), [['adopt', 'holochain-0.6', true], ['create', 'holochain-0.7', false]]);
});

test('first run on a fresh node: create both, nothing disruptive', () => {
  const actions = planActions(desired, { managed: [], legacy: null, agentImage: AGENT });
  assert.deepEqual(actions.map((a) => [a.type, a.disruptive]), [['create', false], ['create', false]]);
});

test('steady state: nothing to do', () => {
  const actions = planActions(desired, { managed: [managed('holochain-0.6', IMG6, 'c6'), managed('holochain-0.7', IMG7, 'c7')], legacy: null, agentImage: AGENT });
  assert.deepEqual(actions, []);
});

test('a new image digest or config means a disruptive replace; a stopped conductor is started', () => {
  const newImage = 'repo/edgenode@sha256:' + 'a'.repeat(64);
  const actions = planActions(
    { ...desired, generations: [{ ...desired.generations[0], image: newImage }, { ...desired.generations[1], configSha: 'c7-new' }] },
    { managed: [managed('holochain-0.6', IMG6, 'c6'), managed('holochain-0.7', IMG7, 'c7')], legacy: null, agentImage: AGENT },
  );
  assert.deepEqual(actions.map((a) => [a.type, a.generation, a.reason]), [
    ['replace', 'holochain-0.6', 'conductor image changed'],
    ['replace', 'holochain-0.7', 'conductor config changed'],
  ]);
  const stopped = planActions(desired, { managed: [managed('holochain-0.6', IMG6, 'c6', false), managed('holochain-0.7', IMG7, 'c7')], legacy: null, agentImage: AGENT });
  assert.deepEqual(stopped.map((a) => [a.type, a.disruptive]), [['start', false]]);
});

test('retired and vanished generations are stopped, never removed; the agent self-updates last', () => {
  const retired = { ...desired, agentImage: 'repo/agent@sha256:' + '2'.repeat(64), generations: [{ ...desired.generations[0], state: 'retired' }] };
  const actions = planActions(retired, { managed: [managed('holochain-0.6', IMG6, 'c6'), managed('holochain-0.7', IMG7, 'c7')], legacy: null, agentImage: AGENT });
  assert.deepEqual(actions.map((a) => [a.type, a.generation ?? a.image]), [
    ['stop', 'holochain-0.6'], ['stop', 'holochain-0.7'], ['self-update', retired.agentImage],
  ]);
  assert.ok(actions.every((a) => a.type !== 'remove'));
});

test('legacy data mount: named volume or bind path', () => {
  assert.deepEqual(legacyDataMount({ Mounts: [{ Type: 'volume', Name: 'flowsta-dht-node_conductor-data', Destination: '/data' }] }), { volume: 'flowsta-dht-node_conductor-data' });
  assert.deepEqual(legacyDataMount({ Mounts: [{ Type: 'bind', Source: '/srv/hc', Destination: '/data' }] }), { bind: '/srv/hc' });
  assert.equal(legacyDataMount({ Mounts: [] }), null);
});

test('window: inside, outside, across midnight', () => {
  const w = parseWindow('03:00-05:00');
  assert.equal(inWindow(new Date(2026, 9, 24, 3, 30), w), true);
  assert.equal(inWindow(new Date(2026, 9, 24, 5, 0), w), false);
  assert.equal(inWindow(new Date(2026, 9, 24, 12, 0), w), false);
  const night = parseWindow('23:00-01:00');
  assert.equal(inWindow(new Date(2026, 9, 24, 23, 30), night), true);
  assert.equal(inWindow(new Date(2026, 9, 24, 0, 30), night), true);
  assert.equal(inWindow(new Date(2026, 9, 24, 2, 0), night), false);
  assert.throws(() => parseWindow('3am-5am'));
});

test('advisories: security ones outside the window only when allowed; notices never act', () => {
  const manifest = { advisories: [
    { id: 'sec', severity: 'security', action: 'restart-conductor', generation: 'holochain-0.6' },
    { id: 'rout', severity: 'routine', action: 'restart-conductor', generation: 'holochain-0.6' },
    { id: 'note', severity: 'routine', action: 'notice' },
    { id: 'done', severity: 'security', action: 'restart-conductor' },
  ] };
  const applied = new Set(['done']);
  assert.deepEqual(actionableAdvisories(manifest, { applied, inWindow: false, securityAnytime: true }).map((a) => a.id), ['sec']);
  assert.deepEqual(actionableAdvisories(manifest, { applied, inWindow: false, securityAnytime: false }).map((a) => a.id), []);
  assert.deepEqual(actionableAdvisories(manifest, { applied, inWindow: true, securityAnytime: false }).map((a) => a.id), ['sec', 'rout']);
});

test('conductor config: the gossip cap goes only for a conductor build that needs none', () => {
  const gen = (build, holochain = '0.7.1') => ({ id: 'g', holochain, conductor: { admin_port: 4445, ...(build === undefined ? {} : { build }) }, bootstrap: { url: 'https://bootstrap-7.flowsta.com' } });
  const render = (g) => renderConductorConfig(g, { authBootstrap: 'AAA' });
  assert.match(render(gen()), /maxGossipOpBytes: 1048576/);
  assert.match(render(gen('flowsta.3')), /maxGossipOpBytes: 1048576/);
  assert.match(render(gen('nonsense')), /maxGossipOpBytes: 1048576/);
  for (const build of ['flowsta.4', 'flowsta.12']) {
    const c = render(gen(build));
    assert.doesNotMatch(c, /advanced|k2Gossip|maxGossipOpBytes/);
    assert.match(c, /request_timeout_s: 60\n  base64_auth_material_bootstrap/);
    assert.match(c, new RegExp(`build ${build.replace('.', '\\.')}\\)`));
  }
  assert.doesNotMatch(render(gen('flowsta.4', '0.6.1')), /maxGossipOpBytes/);
  // Holochain 0.7.3 needs none, as upstream ships it or from a build whose
  // numbers have started again; 0.7.2 still does.
  for (const build of [undefined, 'flowsta.1', 'flowsta.4']) {
    assert.doesNotMatch(render(gen(build, '0.7.3')), /advanced|k2Gossip|maxGossipOpBytes/);
    assert.doesNotMatch(render(gen(build, '0.8.0')), /maxGossipOpBytes/);
  }
  assert.match(render(gen(undefined, '0.7.2')), /maxGossipOpBytes: 1048576/);
  assert.match(render(gen('flowsta.1', '0.7.2')), /maxGossipOpBytes: 1048576/);
});

test('conductor config: the request limit is written only when set, and only for a conductor that reads it', () => {
  const gen = (holochain) => ({ id: 'g', holochain, conductor: { admin_port: 4445 }, bootstrap: { url: 'https://bootstrap-7.flowsta.com' } });
  const render = (holochain, requestLimit) => renderConductorConfig(gen(holochain), { authBootstrap: 'AAA', requestLimit });
  // Unset: Holochain's own default, nothing written.
  for (const v of ['0.6.1', '0.7.1', '0.7.3', '0.8.0']) assert.doesNotMatch(render(v), /incoming_request_concurrency_limit|db_max_readers/);
  // Set: 0.7.3 and later carry it, with three more readers.
  for (const v of ['0.7.3', '0.7.4', '0.8.0', '1.0.0']) assert.match(render(v, 13), /\ndb_sync_level: Normal\n\nincoming_request_concurrency_limit: 13\ndb_max_readers: 16\n\ntracing_override/);
  // An older conductor refuses a setting it does not know: never written.
  for (const v of ['0.6.1', '0.7.0', '0.7.1', '0.7.2']) assert.doesNotMatch(render(v, 13), /incoming_request_concurrency_limit|db_max_readers/);
  assert.equal(takesRequestLimit(gen('0.7.3')), true);
  assert.equal(takesRequestLimit(gen('0.7.2')), false);
  assert.equal(parseRequestLimit(undefined), null);
  assert.equal(parseRequestLimit(''), null);
  assert.equal(parseRequestLimit(' 13 '), 13);
  assert.equal(parseRequestLimit('128'), 128);
  for (const bad of ['0', '129', '-1', '1.5', 'many', '1e2']) assert.throws(() => parseRequestLimit(bad), /CONDUCTOR_REQUEST_LIMIT/);
});

test('conductor config: 0.6 keeps signal_url, 0.7 has none and carries request_timeout_s + db_sync_level', () => {
  const gen6 = { id: 'holochain-0.6', holochain: '0.6.1', conductor: { admin_port: 4444 }, bootstrap: { url: 'https://bootstrap.flowsta.com' } };
  const gen7 = { id: 'holochain-0.7', holochain: '0.7.1', conductor: { admin_port: 4445 }, bootstrap: { url: 'https://bootstrap-7.flowsta.com' } };
  const c6 = renderConductorConfig(gen6, { authBootstrap: 'AAA', authRelay: 'BBB' });
  const c7 = renderConductorConfig(gen7, { authBootstrap: 'AAA', authRelay: 'BBB' });
  assert.match(c6, /signal_url: "wss:\/\/bootstrap\.flowsta\.com"/);
  assert.match(c6, /port: 4444/);
  assert.doesNotMatch(c7, /signal_url|webrtc/);
  assert.match(c7, /relay_url: "https:\/\/bootstrap-7\.flowsta\.com\.\/"/);
  assert.match(c7, /request_timeout_s: 60/);
  assert.match(c7, /db_sync_level: Normal/);
  assert.match(c7, /\n  advanced:\n    k2Gossip:\n      maxGossipOpBytes: 1048576\n      maxRequestGossipOpBytes: 1048576\n/);
  assert.doesNotMatch(c6, /k2Gossip|maxGossipOpBytes/);
  assert.match(c7, /port: 4445/);
  for (const c of [c6, c7]) { assert.match(c, /lair_server_in_proc/); assert.match(c, /base64_auth_material_bootstrap: "AAA"/); }
});

test('carry-over reads auth material, tracing and the data path from a hand-written config', () => {
  const yaml = 'network:\n  bootstrap_url: "https://b"\n  base64_auth_material_bootstrap: "eyJjIn0="\n  base64_auth_material_relay: "eyJyIn0="\n\ntracing_override: "info,kitsune2=info"\n';
  assert.deepEqual(carryOverFromConfig(yaml), { authBootstrap: 'eyJjIn0=', authRelay: 'eyJyIn0=', tracing: 'info,kitsune2=info', dataRoot: undefined, lairRoot: undefined });
  const upstreamShape = 'data_root_path: /var/local/lib/holochain\nkeystore:\n  type: lair_server_in_proc\n  lair_root: /var/local/lib/holochain/ks\n';
  const c = carryOverFromConfig(upstreamShape);
  assert.equal(c.dataRoot, '/var/local/lib/holochain');
  assert.equal(c.lairRoot, '/var/local/lib/holochain/ks');
  const rendered = renderConductorConfig({ id: 'g', holochain: '0.6.1', conductor: { admin_port: 4444 }, bootstrap: { url: 'https://b.example' } }, { dataRoot: c.dataRoot, lairRoot: c.lairRoot });
  assert.match(rendered, /data_root_path: "\/var\/local\/lib\/holochain"/);
  assert.match(rendered, /lair_root: "\/var\/local\/lib\/holochain\/ks"/);
});

test('tar round trip: one file in, the same file out', () => {
  const tar = tarOfFile('conductor-config.template.yaml', 'hello: world\n');
  assert.equal(tar.length % 512, 0);
  const files = filesOfTar(tar);
  assert.deepEqual(Object.keys(files), ['conductor-config.template.yaml']);
  assert.equal(files['conductor-config.template.yaml'].toString(), 'hello: world\n');
});

test('conductor config: the admin interface answers the agent and the API, not any origin', () => {
  const gen = { id: 'holochain-0.7', holochain: '0.7.1', conductor: { admin_port: 4445 }, bootstrap: { url: 'https://bootstrap-7.flowsta.com' } };
  const text = renderConductorConfig(gen, { authBootstrap: 'x', authRelay: 'x' });
  assert.match(text, /allowed_origins: "flowsta-agent,flowsta-auth-api"/);
  assert.equal(DEFAULT_ALLOWED_ORIGINS, 'flowsta-agent,flowsta-auth-api');
  assert.match(renderConductorConfig(gen, { authBootstrap: 'x', authRelay: 'x', allowedOrigins: 'flowsta-agent,my-tool' }), /"flowsta-agent,my-tool"/);
  assert.throws(() => renderConductorConfig(gen, { authBootstrap: 'x', authRelay: 'x', allowedOrigins: "x'\ny: 1" }));
});

test('conductor container spec: a memory cap is applied only when set', () => {
  const base = { image: 'repo/edgenode@sha256:' + '6'.repeat(64), generation: 'holochain-0.6', dataVolume: 'v', labels: {} };
  assert.equal(conductorContainerSpec(base).HostConfig.Memory, undefined);
  const capped = conductorContainerSpec({ ...base, memoryBytes: 1400 * 1048576 }).HostConfig;
  assert.equal(capped.Memory, 1400 * 1048576);
  assert.equal(capped.MemorySwap, 2800 * 1048576);
  assert.equal(conductorContainerSpec({ ...base, memoryBytes: 1, memorySwapBytes: 5 }).HostConfig.MemorySwap, 5);
});

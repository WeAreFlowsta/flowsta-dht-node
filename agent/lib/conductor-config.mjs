/**
 * The conductor config a generation runs with. Rendered by the agent from
 * the manifest (bootstrap URL, admin port, Holochain line) and the node's
 * own settings (auth material, tracing); never hand-edited on the node.
 *
 * 0.6: bootstrap_url + signal_url + relay_url (the signal server is the
 *      bootstrap host; relay as the FQDN-with-dot form).
 * 0.7: no signal_url (the field is rejected), relay_url = the bootstrap host,
 *      request_timeout_s under network, db_sync_level, and the gossip cap:
 *      Holochain 0.7.1 drops any gossip exchange that offers more than about
 *      10,900 op ids ("too many SQL variables"), so two peers with a large
 *      difference never converge. Capping the bytes per exchange keeps every
 *      exchange under that; each conductor's own value bounds what it receives.
 *      The cap has a cost: history older than about 30 minutes reaches
 *      another conductor only through the comparison of DHT sectors, which
 *      skips any batch larger than the cap. A conductor built by
 *      WeAreFlowsta/holochain-build from `flowsta.4` on answers an offer of
 *      any size, so it runs without the cap, and so does every Holochain
 *      0.7.3 conductor (the fix is upstream's there). The manifest names the build
 *      (`conductor.build`) beside the image, so the two change together and
 *      a rollback to the old container brings its capped config back.
 */

/** The 0.7 gossip cap, in bytes (the same value the apps use). */
export const GOSSIP_OP_BYTES_07 = 1048576;

/** The first holochain-build release of Holochain 0.7.1 whose conductor needs no gossip cap. */
export const FIRST_BUILD_WITHOUT_CAP = 4;
export const BUILD_NAME = /^flowsta\.(\d{1,4})$/;

/**
 * Whether a generation's conductor must run with the gossip cap. Only
 * Holochain 0.7.0 to 0.7.2 as upstream ships them: 0.7.3 carries the fix
 * itself (holochain/holochain#6062), whatever built it, and the build
 * numbers of holochain-build start again with each upstream release.
 */
export function needsGossipCap(generation) {
  if (holochainLine(generation.holochain) === '0.6') return false;
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(generation.holochain);
  if (!v) throw new Error(`bad holochain version "${generation.holochain}"`);
  const [major, minor, patch] = v.slice(1).map(Number);
  if (major > 0 || minor > 7 || (minor === 7 && patch >= 3)) return false;
  const m = BUILD_NAME.exec(generation.conductor?.build || '');
  return !(m && Number(m[1]) >= FIRST_BUILD_WITHOUT_CAP);
}
/**
 * Whether this generation's conductor reads `incoming_request_concurrency_limit`:
 * Holochain 0.7.3 and later. An older conductor refuses a config with a
 * setting it does not know, so it is never written for one.
 */
export function takesRequestLimit(generation) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(generation.holochain);
  if (!v) throw new Error(`bad holochain version "${generation.holochain}"`);
  const [major, minor, patch] = v.slice(1).map(Number);
  return major > 0 || minor > 7 || (minor === 7 && patch >= 3);
}

/** CONDUCTOR_REQUEST_LIMIT as a number, or null when unset. From 1 to 128. */
export function parseRequestLimit(text) {
  if (text == null || String(text).trim() === '') return null;
  if (!/^\d{1,3}$/.test(String(text).trim())) throw new Error(`bad CONDUCTOR_REQUEST_LIMIT "${text}": a whole number from 1 to 128`);
  const n = Number(String(text).trim());
  if (n < 1 || n > 128) throw new Error(`bad CONDUCTOR_REQUEST_LIMIT "${text}": a whole number from 1 to 128`);
  return n;
}

export function holochainLine(version) {
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (!m) throw new Error(`bad holochain version "${version}"`);
  return `${m[1]}.${m[2]}`;
}

/**
 * `dataRoot` and `lairRoot` are where the conductor's data lives inside the
 * container. They are carried over from an adopted conductor's config and
 * must never change for a running generation: a different path is an empty
 * conductor beside the real data, and nothing but the path would tell.
 */
export const DEFAULT_ALLOWED_ORIGINS = 'flowsta-agent,flowsta-auth-api';

export function renderConductorConfig(generation, { authBootstrap, authRelay, tracing = 'info,kitsune2=info', dataRoot = '/data/holochain', lairRoot, allowedOrigins = DEFAULT_ALLOWED_ORIGINS, requestLimit = null }) {
  lairRoot ||= `${dataRoot}/ks`;
  if (!/^(\*|[a-zA-Z0-9._:\/-]+(,[a-zA-Z0-9._:\/-]+)*)$/.test(allowedOrigins)) throw new Error(`bad allowed origins "${allowedOrigins}"`);
  const line = holochainLine(generation.holochain);
  const host = generation.bootstrap.url.replace(/^https:\/\//, '').replace(/\/+$/, '');
  const yamlStr = (s) => JSON.stringify(String(s));
  const lines = [
    '# Rendered by the Flowsta node agent from the signed manifest. Edits here are overwritten.',
    `# generation: ${generation.id} (Holochain ${generation.holochain}${generation.conductor.build ? `, build ${generation.conductor.build}` : ''})`,
    'admin_interfaces:',
    '- driver:',
    '    type: websocket',
    `    port: ${generation.conductor.admin_port}`,
    '    danger_bind_addr: null',
    // The admin interface answers the agent and the API, not any local page
    // (`*` did, until 2026-10-25); operators list more with CONDUCTOR_ALLOWED_ORIGINS.
    `    allowed_origins: ${yamlStr(allowedOrigins)}`,
    '',
    'network:',
    `  bootstrap_url: ${yamlStr(`https://${host}`)}`,
  ];
  if (line === '0.6') {
    lines.push(`  signal_url: ${yamlStr(`wss://${host}`)}`);
    lines.push(`  relay_url: ${yamlStr(`https://${host}./`)}`);
  } else {
    lines.push(`  relay_url: ${yamlStr(`https://${host}./`)}`);
    lines.push('  request_timeout_s: 60');
    if (needsGossipCap(generation)) lines.push('  advanced:', '    k2Gossip:', `      maxGossipOpBytes: ${GOSSIP_OP_BYTES_07}`, `      maxRequestGossipOpBytes: ${GOSSIP_OP_BYTES_07}`);
  }
  if (authBootstrap) lines.push(`  base64_auth_material_bootstrap: ${yamlStr(authBootstrap)}`);
  if (authRelay) lines.push(`  base64_auth_material_relay: ${yamlStr(authRelay)}`);
  lines.push('  report: !json_lines', '    days_retained: 30', '    fetched_op_interval_s: 300', '');
  lines.push(`data_root_path: ${yamlStr(dataRoot)}`, '');
  lines.push('keystore:', '  type: lair_server_in_proc', `  lair_root: ${yamlStr(lairRoot)}`, '');
  if (line !== '0.6') lines.push('db_sync_level: Normal', '');
  // An operator's own limit on the data requests from other peers this
  // conductor answers at once (CONDUCTOR_REQUEST_LIMIT). Left out, Holochain
  // sets it from the machine's processors. The readers follow it as
  // Holochain's own default does: three more, for its workflows.
  if (requestLimit != null && takesRequestLimit(generation)) lines.push(`incoming_request_concurrency_limit: ${requestLimit}`, `db_max_readers: ${requestLimit + 3}`, '');
  lines.push(`tracing_override: ${yamlStr(tracing)}`, '');
  return lines.join('\n');
}

/** Pull what a node's existing hand-written config carried that the manifest does not know. */
export function carryOverFromConfig(yamlText) {
  const grab = (key) => {
    const m = new RegExp(`^\\s*${key}:\\s*"?([^"\\n]+)"?\\s*$`, 'm').exec(yamlText || '');
    return m ? m[1].trim() : undefined;
  };
  return {
    authBootstrap: grab('base64_auth_material_bootstrap'),
    authRelay: grab('base64_auth_material_relay'),
    tracing: grab('tracing_override'),
    dataRoot: grab('data_root_path')?.replace(/^'|'$/g, ''),
    lairRoot: grab('lair_root')?.replace(/^'|'$/g, ''),
  };
}

/**
 * The conductor side of holding (the collecting is lib/holder.mjs).
 *
 * For one conductor: find the signing app, open an app connection to it,
 * let anyone on that network send this node a direct signal (one grant,
 * written once), take each ask as it arrives, and every ten minutes ask
 * the signing app to write one record listing what this node holds of
 * what it was asked.
 *
 * Nothing here is trusted by anyone unless they choose to: the record is
 * this node's word, under this node's key, with this node's clock.
 */
import { clientFor } from './hc-client.mjs';
import { appIdKey } from './dnas.mjs';
import { isRunning } from './verify.mjs';
import { answerListAsk, ask, markRound, newListAnswers, nextRound, readAsk, waitingCount } from './holder.mjs';

/** One record of what is held, at most this often. */
export const HOLD_EVERY_MS = 10 * 60 * 1000;
const ORIGIN = 'flowsta-agent';
const ZOME = 'signing';
const GRANT_TAG = 'asks to hold';
const sameBytes = (a, b) => Boolean(a && b && a.length === b.length && a.every((x, i) => x === b[i]));

/** The cell of an app's first provisioned DNA. */
export function cellOf(app) {
  for (const cells of Object.values(app?.cell_info || {})) {
    for (const cell of cells) if (cell.type === 'provisioned' && cell.value?.cell_id) return cell.value.cell_id;
  }
  return null;
}

/**
 * True when the cell's chain carries a grant that lets anyone send it a
 * direct signal. `grants` is the admin call's answer: per cell, its grants.
 */
export function hasSignalGrant(grants, cellId) {
  for (const [cell, infos] of grants || []) {
    if (!sameBytes(cell?.[0], cellId[0]) || !sameBytes(cell?.[1], cellId[1])) continue;
    for (const info of infos || []) {
      const grant = info?.cap_grant;
      const capability = grant?.capability;
      const direct = capability === 'direct_signal' || capability?.type === 'direct_signal';
      const open = String(grant?.constraint?.access_type || '').toLowerCase() === 'unrestricted';
      if (direct && open && !info.revoked_at) return true;
    }
  }
  return false;
}


/**
 * A promise that gives up after `ms`. A connection whose conductor went
 * away can leave a call, or its own close, waiting for good; nothing here
 * may keep the agent's round from going on.
 */
export function within(promise, ms, what = 'a step of holding') {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${Math.round(ms / 1000)} s`)), ms); });
  return Promise.race([Promise.resolve(promise), late]).finally(() => clearTimeout(timer));
}

/** Closes a client connection without waiting on one that is already gone. */
async function shut(client) {
  if (!client) return;
  await within(client.close(), CLOSE_MS, 'closing a connection').catch(() => {});
}

const CLOSE_MS = 5000;
const CONNECT_MS = 60000;
const ALIVE_MS = 30000;

/**
 * Opens holding on one conductor. `holder` is the caller's (lib/holder.mjs),
 * so what waits outlives a connection that drops.
 *
 * `manifest` gives the signed manifest this node runs by, for a Vault that
 * asks a node for the list of nodes (lib/holder.mjs); with none given,
 * such an ask is not answered.
 *
 * Returns { ready: false, reason } when it cannot hold yet, else
 * { ready: true, grantedNow, alive, round, waiting, close }.
 */
export async function openHolding({ adminUrl, holochain, appId, holder, manifest = () => null, log = console.log, now = () => Date.now() }) {
  const { AdminWebsocket, AppWebsocket, getSigningCredentials } = await clientFor(holochain);
  const admin = await within(AdminWebsocket.connect({ url: new URL(adminUrl), wsClientOptions: { origin: ORIGIN }, defaultTimeout: 120000 }), CONNECT_MS, 'connecting to the conductor');
  let app;
  try {
    const installed = (await admin.listApps({})).find((a) => appIdKey(a.installed_app_id) === appIdKey(appId));
    if (!installed || !isRunning(installed.status)) return { ready: false, reason: `${appId} is not running here` };
    const cellId = cellOf(installed);
    if (!cellId) return { ready: false, reason: `${appId} has no cell` };

    const interfaces = await admin.listAppInterfaces();
    let port = interfaces.find((i) => String(i.allowed_origins).split(',').map((o) => o.trim()).includes(ORIGIN) && (!i.installed_app_id || i.installed_app_id === installed.installed_app_id))?.port;
    if (!port) port = (await admin.attachAppInterface({ allowed_origins: ORIGIN })).port;
    const { token } = await admin.issueAppAuthenticationToken({ installed_app_id: installed.installed_app_id, single_use: true, expiry_seconds: 120 });
    // Once per process: each authorization is a record on this node's
    // chain, and the client keeps what it was given for the cell.
    if (!getSigningCredentials(cellId)) await admin.authorizeSigningCredentials(cellId);
    app = await within(AppWebsocket.connect({ url: new URL(`ws://localhost:${port}`), token, wsClientOptions: { origin: ORIGIN }, defaultTimeout: 120000 }), CONNECT_MS, 'connecting to the app');

    // The signing app's coordinator must be the one that holds what is
    // here; an older one has no such function.
    try {
      await app.callZome({ cell_id: cellId, zome_name: ZOME, fn_name: 'hold_those_here', payload: [] });
    } catch (e) {
      await shut(app.client);
      return { ready: false, reason: `the signing app here cannot hold yet (${String(e?.message || e).slice(0, 120)})` };
    }

    // The grant is read from the chain, never remembered: a conductor
    // whose data was made again has none, and one that kept its data
    // must not be given a second.
    let grantedNow = false;
    const grants = await admin.listCapabilityGrants({ installed_app_id: installed.installed_app_id, include_revoked: false });
    if (!hasSignalGrant(grants, cellId)) {
      await app.grantDirectSignalCapability({ cell_id: cellId, tag: GRANT_TAG, constraint: { type: 'unrestricted' } });
      grantedNow = true;
    }

    const listAnswers = newListAnswers();
    app.on('signal', (signal) => {
      try {
        if (signal?.type !== 'app_direct' || !sameBytes(signal.value?.cell_id?.[0], cellId[0])) return;
        const from = Buffer.from(signal.value.from_agent).toString('base64');
        const records = readAsk(signal.value.signal);
        if (records) { ask(holder, from, records, now()); return; }
        // An ask for the list of nodes: answered to the asker alone, with
        // the manifest as it was signed, and no more often than the caps allow.
        const answer = answerListAsk(listAnswers, manifest(), signal.value.signal, from, now());
        if (!answer) return;
        const request = { dna_hash: cellId[0], agents: [signal.value.from_agent], signal: answer.signal };
        if (answer.secret) request.cap_secret = answer.secret;
        app.sendDirectSignal(request, ALIVE_MS).catch(() => { /* best effort: the asker asks again, or asks elsewhere */ });
      } catch { /* an ask that cannot be read is dropped */ }
    });

    return {
      ready: true,
      grantedNow,
      waiting: () => waitingCount(holder),
      /** Throws when the connection is gone, so the caller opens again. */
      async alive() { await within(app.appInfo(), ALIVE_MS, 'asking the conductor whether it is there'); },
      /** One round: hold what is here of what was asked. Returns how many were held. */
      async round() {
        const began = now();
        const records = nextRound(holder, began);
        if (records.length === 0) return 0;
        const held = await app.callZome({ cell_id: cellId, zome_name: ZOME, fn_name: 'hold_those_here', payload: records }, 5 * 60 * 1000);
        const here = (held?.[1] || []).map((r) => Uint8Array.from(r));
        markRound(holder, records, here, began);
        log(`  held ${here.length} of ${records.length} asked (${waitingCount(holder)} still waiting)`);
        return here.length;
      },
      async close() { await shut(app.client); },
    };
  } catch (e) {
    await shut(app?.client);
    throw e;
  } finally {
    await shut(admin.client);
  }
}

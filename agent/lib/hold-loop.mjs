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
import { ask, markHeld, newHolder, nextRound, readAsk, waitingCount } from './holder.mjs';

/** One record of what is held, at most this often. */
export const HOLD_EVERY_MS = 10 * 60 * 1000;
const ORIGIN = 'flowsta-agent';
const ZOME = 'signing';
const GRANT_TAG = 'asks to hold';

/** The cell of an app's first provisioned DNA. */
export function cellOf(app) {
  for (const cells of Object.values(app?.cell_info || {})) {
    for (const cell of cells) if (cell.type === 'provisioned' && cell.value?.cell_id) return cell.value.cell_id;
  }
  return null;
}

const sameBytes = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Opens holding on one conductor. `granted` says the grant for direct
 * signals is on this cell's chain already (the caller remembers it, so a
 * restart does not write it again).
 *
 * Returns { ready: false, reason } when it cannot hold yet, else
 * { ready: true, grantedNow, round, waiting, close }.
 */
export async function openHolding({ adminUrl, holochain, appId, granted = false, log = console.log, now = () => Date.now() }) {
  const { AdminWebsocket, AppWebsocket } = await clientFor(holochain);
  const admin = await AdminWebsocket.connect({ url: new URL(adminUrl), wsClientOptions: { origin: ORIGIN }, defaultTimeout: 120000 });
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
    await admin.authorizeSigningCredentials(cellId);
    app = await AppWebsocket.connect({ url: new URL(`ws://localhost:${port}`), token, wsClientOptions: { origin: ORIGIN }, defaultTimeout: 120000 });

    // The signing app's coordinator must be the one that holds what is
    // here; an older one has no such function.
    try {
      await app.callZome({ cell_id: cellId, zome_name: ZOME, fn_name: 'hold_those_here', payload: [] });
    } catch (e) {
      await app.client.close().catch(() => {});
      return { ready: false, reason: `the signing app here cannot hold yet (${String(e?.message || e).slice(0, 120)})` };
    }

    let grantedNow = false;
    if (!granted) {
      await app.grantDirectSignalCapability({ cell_id: cellId, tag: GRANT_TAG, constraint: { type: 'unrestricted' } });
      grantedNow = true;
    }

    const holder = newHolder();
    app.on('signal', (signal) => {
      try {
        if (signal?.type !== 'app_direct' || !sameBytes(signal.value?.cell_id?.[0], cellId[0])) return;
        const records = readAsk(signal.value.signal);
        if (records) ask(holder, Buffer.from(signal.value.from_agent).toString('base64'), records, now());
      } catch { /* an ask that cannot be read is dropped */ }
    });

    return {
      ready: true,
      grantedNow,
      waiting: () => waitingCount(holder),
      /** One round: hold what is here of what was asked. Returns how many were held. */
      async round() {
        const records = nextRound(holder, now());
        if (records.length === 0) return 0;
        const held = await app.callZome({ cell_id: cellId, zome_name: ZOME, fn_name: 'hold_those_here', payload: records });
        if (!held) return 0;
        const here = held[1] || [];
        markHeld(holder, here.map((r) => Uint8Array.from(r)));
        log(`  held ${here.length} of ${records.length} asked (${waitingCount(holder)} still waiting)`);
        return here.length;
      },
      async close() { await app.client.close().catch(() => {}); },
    };
  } catch (e) {
    await app?.client.close().catch(() => {});
    throw e;
  } finally {
    await admin.client.close().catch(() => {});
  }
}

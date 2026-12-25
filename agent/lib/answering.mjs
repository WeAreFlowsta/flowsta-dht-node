/**
 * A conductor that has stopped answering data requests.
 *
 * A conductor keeps one queue per network for the data requests other peers
 * send it. While the queue is full it drops every new request and writes a
 * line for each one. The node then looks healthy (it runs, it registers, it
 * syncs with its peers) while the peers that ask it for data get nothing,
 * and a peer that has just started can stay empty for hours. A restart
 * empties the queue and the node answers again.
 *
 * This module decides when the agent should do that. A queue that fills for
 * a moment and drains by itself is left alone: only one that stays full
 * from check to check counts.
 */

export const DROPPED = 'could not insert incoming request into queue, dropping it';

const MIN = 60_000;
/** The agent reads this much of the log at each check. */
export const READ_SECONDS = 120;
/** At most this many lines of it: a full queue writes thousands a minute. */
export const READ_LINES = 20000;
/**
 * This many dropped requests in one read means the queue is full now. A queue
 * that is stuck drops tens of thousands in two minutes; one that overflowed
 * for a moment and drained drops far fewer.
 */
export const FULL_AT = 2000;
/** Full at every check for this long before a restart. */
const FULL_FOR_MS = 15 * MIN;
/** Checks come every 5 minutes; a longer gap than this means one was missed, and the count starts again. */
const CHECK_GAP_MS = 12 * MIN;
const AFTER_START_MS = 30 * MIN;
const BETWEEN_RESTARTS_MS = 2 * 60 * MIN;
const DAY_MS = 24 * 60 * MIN;

/**
 * How long after the latest restart the next one may come: 2 hours, doubled
 * for each further restart of the last 24 hours (2, 4, 8, 16 hours), so a
 * queue that fills again whatever the agent does is not restarted all day.
 * @param {number[]} restarts  times of earlier restarts for this
 * @param {number} now
 */
export function waitBetween(restarts, now) {
  const recent = (restarts || []).filter((t) => Number.isFinite(t) && t <= now && now - t < DAY_MS).length;
  return Math.min(BETWEEN_RESTARTS_MS * 2 ** Math.max(0, recent - 1), DAY_MS);
}

/**
 * Dropped requests in a log read with Docker timestamps (each line starts
 * with an RFC 3339 time), within `windowMs` before `now`.
 * @param {string} text
 * @param {{ now: number, windowMs?: number }} o
 * @returns {number}
 */
export function droppedRequests(text, { now, windowMs = READ_SECONDS * 1000 }) {
  let n = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.includes(DROPPED)) continue;
    const at = Date.parse(line.slice(0, line.indexOf(' ')));
    if (Number.isFinite(at) && at <= now && now - at <= windowMs) n++;
  }
  return n;
}

/**
 * Should the conductor be restarted to empty its queue of data requests?
 * Full at every check for 15 minutes; never within 30 minutes of the
 * conductor starting, never twice in 2 hours, and less often the more
 * restarts there have been in the last day (waitBetween).
 *
 * `fullSince` is what the caller keeps between checks: when the unbroken
 * run of full checks began, or null.
 * @param {number} dropped  dropped requests in this check's read
 * @param {{ now: number, startedAt: number, fullSince?: number | null, lastCheckAt?: number | null, restarts?: number[] }} o
 * @returns {{ restart: boolean, reason: string, fullSince: number | null }}
 */
export function answeringVerdict(dropped, { now, startedAt, fullSince = null, lastCheckAt = null, restarts = [] }) {
  if (!(dropped >= FULL_AT)) return { restart: false, reason: `${dropped || 0} dropped data requests in ${READ_SECONDS} s`, fullSince: null };
  // A run counts only while it belongs to this start of the conductor and no check was missed.
  const unbroken = fullSince && fullSince >= startedAt && fullSince <= now && lastCheckAt && now - lastCheckAt <= CHECK_GAP_MS;
  const since = unbroken ? fullSince : now;
  const no = (reason) => ({ restart: false, reason, fullSince: since });
  const minutes = Math.floor((now - since) / MIN);
  const what = `its queue of data requests has been full for ${minutes} min (${dropped} dropped in ${READ_SECONDS} s)`;
  if (now - startedAt < AFTER_START_MS) return no(`${what}, but it started less than 30 minutes ago`);
  const last = (restarts || []).filter((t) => Number.isFinite(t) && t <= now).reduce((m, t) => Math.max(m, t), 0);
  const wait = waitBetween(restarts, now);
  if (last && now - last < wait) return no(`${what}, but it was restarted for this less than ${Math.round(wait / (60 * MIN))} hours ago`);
  if (now - since < FULL_FOR_MS) return no(what);
  return { restart: true, reason: what, fullSince: since };
}

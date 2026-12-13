/**
 * What this node was asked to hold, until it says it holds it.
 *
 * A record on the signing network carries its writer's own clock. A node
 * gives its word that it held the record by a time of the node's own: a
 * writer asks (a direct signal on the signing network, JSON: `{ "kind":
 * "hold", "records": ["u..."] }`), the node collects what it was asked, and every ten
 * minutes writes one record listing what it holds of it.
 *
 * This file is the collecting, with no conductor in it: who asked for
 * what, each record once, room shared between askers, and what goes into
 * the next round. Anyone can ask, so every size here has a cap: a flood
 * can delay a record's turn, and can never fill the node.
 */

/** The most bytes of one ask; a longer one is dropped unread. */
export const ASK_BYTES_MAX = 8192;
/** The most records one ask may name; a longer one is dropped whole. */
export const ASK_MAX = 64;
/** The most records one round holds (the network's own limit for one record). */
export const ROUND_MAX = 512;
/** The most records waiting for one asker; its oldest give way. */
export const PER_ASKER_MAX = 256;
/** The most askers with records waiting; a new one is turned away until there is room. */
export const ASKERS_MAX = 2048;
/** A record asked for and still not here after this long is let go. */
export const WAIT_MS = 60 * 60 * 1000;
/** How many records already held are remembered, so an ask repeated is not held twice. */
export const HELD_REMEMBERED = 20000;

/** A record's hash as bytes, as text to compare by; null when it is not one. */
export function keyOf(record) {
  if (!(record instanceof Uint8Array) || record.length !== 39) return null;
  return Buffer.from(record).toString('base64');
}

/** A record's hash as text (`u...`, the form every Holochain tool prints), as bytes; null when it is not an action's hash. */
export function recordOf(text) {
  if (typeof text !== 'string' || text.length !== 53 || text[0] !== 'u') return null;
  const bytes = Uint8Array.from(Buffer.from(text.slice(1), 'base64url'));
  if (bytes.length !== 39 || bytes[0] !== 132 || bytes[1] !== 41 || bytes[2] !== 36) return null;
  return bytes;
}

/**
 * An ask as it arrived (the signal's bytes: JSON, `{ "kind": "hold",
 * "records": ["u...", ...] }`), read into its records; null when it is
 * not a well-formed ask.
 */
export function readAsk(bytes) {
  if (!bytes || bytes.length > ASK_BYTES_MAX) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return null; }
  if (!payload || typeof payload !== 'object' || payload.kind !== 'hold' || !Array.isArray(payload.records)) return null;
  if (payload.records.length === 0 || payload.records.length > ASK_MAX) return null;
  const records = [];
  for (const text of payload.records) {
    const record = recordOf(text);
    if (!record) return null;
    records.push(record);
  }
  return records;
}

export function newHolder() {
  // waiting: asker (text) -> Map(record key -> { record, since }), oldest first.
  return { waiting: new Map(), held: new Set() };
}

/** Takes an ask from `from` (text naming the asker). True when anything was added. */
export function ask(holder, from, records, now) {
  let mine = holder.waiting.get(from);
  if (!mine) {
    if (holder.waiting.size >= ASKERS_MAX) return false;
    mine = new Map();
  }
  let added = false;
  for (const record of records) {
    const key = keyOf(record);
    if (key === null || holder.held.has(key) || mine.has(key)) continue;
    mine.set(key, { record, since: now });
    added = true;
  }
  while (mine.size > PER_ASKER_MAX) mine.delete(mine.keys().next().value);
  if (mine.size) holder.waiting.set(from, mine);
  return added;
}

/**
 * The records for the next round: one from each asker in turn, oldest
 * first, until the round is full, each record once. What has waited too
 * long is let go first.
 */
export function nextRound(holder, now) {
  for (const [from, mine] of holder.waiting) {
    for (const [key, entry] of mine) if (now - entry.since > WAIT_MS) mine.delete(key);
    if (!mine.size) holder.waiting.delete(from);
  }
  const turns = [...holder.waiting.values()].map((mine) => mine.entries());
  const round = new Map();
  let open = turns.length;
  while (round.size < ROUND_MAX && open > 0) {
    open = 0;
    for (const turn of turns) {
      if (round.size >= ROUND_MAX) break;
      let next = turn.next();
      while (!next.done && round.has(next.value[0])) next = turn.next();
      if (next.done) continue;
      round.set(next.value[0], next.value[1].record);
      open += 1;
    }
  }
  return [...round.values()];
}

/** After a round: these records are held, and nobody waits for them any more. */
export function markHeld(holder, records) {
  for (const record of records) {
    const key = keyOf(record);
    if (key === null) continue;
    holder.held.add(key);
    for (const [from, mine] of holder.waiting) {
      mine.delete(key);
      if (!mine.size) holder.waiting.delete(from);
    }
  }
  while (holder.held.size > HELD_REMEMBERED) holder.held.delete(holder.held.values().next().value);
}

/** How many records wait, over all askers (a record two askers named counts twice). */
export function waitingCount(holder) {
  let count = 0;
  for (const mine of holder.waiting.values()) count += mine.size;
  return count;
}

/**
 * What this node was asked to hold, until it says it holds it.
 *
 * A record on the signing network carries its writer's own clock. A node
 * gives its word that it held the record by a time of the node's own: a
 * writer asks (a direct signal on the signing network, JSON: `{ "kind":
 * "hold", "records": ["u..."] }`), the node collects what it was asked, and
 * writes one record listing what it holds of it: within a minute or two
 * while few ask, and one every ten minutes when many do (see `roundDue`).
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
export const PER_ASKER_MAX = 128;
/** The most askers with records waiting; one picked by chance gives way to a new one. */
export const ASKERS_MAX = 2048;
/** The most records waiting over all askers; askers picked by chance give way. */
export const WAITING_MAX = 16384;
/** A record asked for and still not here after this long is let go. */
export const WAIT_MS = 60 * 60 * 1000;
/** A round for every ten minutes, over time: a node's chain stays short, and a reader looks only so far back on it. */
export const HOLD_EVERY_MS = 10 * 60 * 1000;
/** The rounds not used are kept, up to this many, and may come sooner. */
export const ROUNDS_KEPT_MAX = 12;
/** What a node starts with: one that restarts again and again writes little more than one that does not. */
export const ROUNDS_KEPT_FIRST = 2;
/** Rounds are this far apart at least (a little under the agent's minute, so none of its turns is missed by a moment). */
export const ROUND_SOONEST_MS = 55 * 1000;
/** How long a record that was not here sits out, the first time, the second, and so on: soon at first, since it may just be on its way. */
export const MISS_MS = [50 * 1000, 170 * 1000, 9 * 60 * 1000, 19 * 60 * 1000, 39 * 60 * 1000];
/** How many records already held are remembered, so an ask repeated is not held twice. */
export const HELD_REMEMBERED = 20000;
/** A record held this long ago is held again when asked: its first word may be too far back on the chain to find. */
export const HOLD_AGAIN_MS = 6 * 60 * 60 * 1000;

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
  // waiting: asker (text) -> Map(record key -> { record, since, notBefore, misses }), oldest first.
  // held: record key -> when. turn: where the next round starts among the askers.
  // kept: the rounds it may have now (see `roundDue`), as counted at `countedAt`. lastRound: when one began.
  return { waiting: new Map(), held: new Map(), turn: 0, kept: ROUNDS_KEPT_FIRST, countedAt: null, lastRound: null };
}

/**
 * Whether a round begins now: something waits that has its turn, the last
 * one is not just past, and a round is left. Ten minutes give one round,
 * and up to ROUNDS_KEPT_MAX not used are kept: an ask on a quiet network
 * is answered at once, and however much is asked, no more rounds come over
 * a day than one every ten minutes, and those few.
 */
export function roundDue(holder, now) {
  // A clock set back starts the count again and never adds to it.
  if (holder.countedAt === null || holder.countedAt > now) holder.countedAt = now;
  const more = Math.floor((now - holder.countedAt) / HOLD_EVERY_MS);
  holder.kept = Math.min(ROUNDS_KEPT_MAX, holder.kept + more);
  holder.countedAt += more * HOLD_EVERY_MS;
  if (holder.kept < 1) return false;
  if (holder.lastRound !== null && holder.lastRound <= now && now - holder.lastRound < ROUND_SOONEST_MS) return false;
  for (const mine of holder.waiting.values()) for (const entry of mine.values()) if (entry.notBefore <= now && now - entry.since <= WAIT_MS) return true;
  return false;
}

/** A round begins: it is used up whether or not anything is held in it. */
export function beginRound(holder, now) {
  holder.kept = Math.max(0, holder.kept - 1);
  holder.lastRound = now;
}

/** Takes an ask from `from` (text naming the asker). True when anything was added. */
export function ask(holder, from, records, now, random = Math.random) {
  const mine = holder.waiting.get(from) || new Map();
  let added = false;
  for (const record of records) {
    const key = keyOf(record);
    if (key === null || mine.has(key)) continue;
    const heldAt = holder.held.get(key);
    if (heldAt !== undefined && now - heldAt < HOLD_AGAIN_MS) continue;
    mine.set(key, { record, since: now, notBefore: now, misses: 0 });
    added = true;
  }
  while (mine.size > PER_ASKER_MAX) mine.delete(mine.keys().next().value);
  if (!mine.size) return false;
  holder.waiting.set(from, mine);
  // Room is made by an asker picked by chance, never the one who just asked.
  // Turning the newest away would let a flood hold the door shut; letting the
  // longest waiting go would let a flood push everyone out in order. By chance,
  // someone who asks again each minute is still more likely here than not
  // unless the flood is very fast, and a flood only ever delays.
  while (holder.waiting.size > 1 && (holder.waiting.size > ASKERS_MAX || waitingCount(holder) > WAITING_MAX)) {
    const others = [...holder.waiting.keys()].filter((asker) => asker !== from);
    holder.waiting.delete(others[Math.floor(random() * others.length)]);
  }
  return added && holder.waiting.has(from);
}

/**
 * The records for the next round: one from each asker in turn, oldest
 * first, until the round is full, each record once. The turn starts where the
 * last full round would have ended, so nobody is always last. A record that
 * was not here last time sits out (see `markRound`). What has waited too
 * long is let go first.
 */
export function nextRound(holder, now) {
  for (const [from, mine] of holder.waiting) {
    for (const [key, entry] of mine) if (now - entry.since > WAIT_MS) mine.delete(key);
    if (!mine.size) holder.waiting.delete(from);
  }
  const askers = [...holder.waiting.values()];
  if (askers.length === 0) return [];
  const start = holder.turn % askers.length;
  holder.turn = (start + ROUND_MAX) % askers.length;
  const turns = [...askers.slice(start), ...askers.slice(0, start)].map((mine) => mine.entries());
  const round = new Map();
  let open = turns.length;
  while (round.size < ROUND_MAX && open > 0) {
    open = 0;
    for (const turn of turns) {
      if (round.size >= ROUND_MAX) break;
      let next = turn.next();
      while (!next.done && (round.has(next.value[0]) || next.value[1].notBefore > now)) next = turn.next();
      if (next.done) continue;
      round.set(next.value[0], next.value[1].record);
      open += 1;
    }
  }
  return [...round.values()];
}

/**
 * After a round: of the records `asked`, those in `here` are held and
 * nobody waits for them any more; the rest were not here, and each sits
 * out for a while (MISS_MS). `now` is when the round began.
 */
export function markRound(holder, asked, here, now) {
  const held = new Set(here.map(keyOf));
  for (const key of held) {
    if (key === null) continue;
    holder.held.delete(key);
    holder.held.set(key, now);
  }
  const missed = new Set(asked.map(keyOf).filter((key) => !held.has(key)));
  for (const [from, mine] of holder.waiting) {
    for (const [key, entry] of mine) {
      if (held.has(key)) mine.delete(key);
      // Only an entry that had its turn this round missed; one that was sitting out did not.
      else if (missed.has(key) && entry.notBefore <= now) { entry.notBefore = now + MISS_MS[Math.min(entry.misses, MISS_MS.length - 1)]; entry.misses += 1; }
    }
    if (!mine.size) holder.waiting.delete(from);
  }
  while (holder.held.size > HELD_REMEMBERED) holder.held.delete(holder.held.keys().next().value);
}

/** How many records wait, over all askers (a record two askers named counts twice). */
export function waitingCount(holder) {
  let count = 0;
  for (const mine of holder.waiting.values()) count += mine.size;
  return count;
}

// ── the list of nodes, handed over by a node ─────────────────────────────────
//
// A Vault takes times from the nodes a signed manifest names. It can ask a
// node it already knows for that manifest (a direct signal, JSON: `{ "kind":
// "manifest", "channel": "stable", "nonce": "<32 hex>", "secret": "<128 hex>" }`),
// and the node answers the asker alone with the manifest it runs by, as it
// was signed: `{ "kind": "manifest", "nonce": "<the ask's>", "manifest": { ... } }`.
// The asker checks the signature itself; a node's answer is never taken on
// the node's word. `nonce` is new with every ask and comes back in the
// answer, so an answer kept from an earlier ask cannot be passed off as an
// answer to this one. `secret` is what the asker's own grant asks of
// whoever signals it back.

/** The most bytes of an ask for the list. */
export const LIST_ASK_BYTES_MAX = 512;
/** The most bytes of a manifest handed over (what a Vault takes). */
export const LIST_BYTES_MAX = 256 * 1024;
/** One asker is answered at most this often. */
export const LIST_ASKER_EVERY_MS = 60 * 1000;
/** The most answers in any one minute, over all askers (an answer is a few KB). */
export const LIST_ANSWERS_A_MINUTE = 300;
const CHANNEL = /^[a-z0-9-]{1,32}$/;

/** An ask for the list as it arrived, read into `{ channel, nonce, secret }` (`secret`: 64 bytes, or null); null when it is not one. */
export function readListAsk(bytes) {
  if (!bytes || bytes.length > LIST_ASK_BYTES_MAX) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return null; }
  if (!payload || typeof payload !== 'object' || payload.kind !== 'manifest') return null;
  if (typeof payload.channel !== 'string' || !CHANNEL.test(payload.channel)) return null;
  if (typeof payload.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(payload.nonce)) return null;
  let secret = null;
  if (payload.secret !== undefined) {
    if (typeof payload.secret !== 'string' || !/^[0-9a-f]{128}$/.test(payload.secret)) return null;
    secret = Uint8Array.from(Buffer.from(payload.secret, 'hex'));
  }
  return { channel: payload.channel, nonce: payload.nonce, secret };
}

export function newListAnswers() {
  // last: asker (text) -> when it was last answered. recent: when each answer of the last minute went out.
  return { last: new Map(), recent: [] };
}

/** Whether the caps leave room to answer `from` now. Nothing is counted. */
function roomToAnswer(answers, from, now) {
  answers.recent = answers.recent.filter((at) => at > now - 60 * 1000 && at <= now);
  for (const [asker, at] of answers.last) if (at <= now - LIST_ASKER_EVERY_MS || at > now) answers.last.delete(asker);
  return !answers.last.has(from) && answers.recent.length < LIST_ANSWERS_A_MINUTE;
}

/** Whether `from` is answered now; when it is, the answer is counted. */
export function mayAnswerList(answers, from, now) {
  if (!roomToAnswer(answers, from, now)) return false;
  answers.last.set(from, now);
  answers.recent.push(now);
  return true;
}

/** The answer to an ask for `channel`: the manifest this node runs by, as bytes; null when it runs by none for that channel, or it is too long to hand over. */
export function listAnswer(manifest, channel, nonce) {
  if (!manifest || typeof manifest !== 'object' || manifest.channel !== channel) return null;
  const bytes = Buffer.from(JSON.stringify({ kind: 'manifest', nonce, manifest }), 'utf8');
  return bytes.length > LIST_BYTES_MAX + 128 ? null : Uint8Array.from(bytes);
}

/**
 * What goes back for a direct signal that asks for the list: `{ signal,
 * secret }`, or null when nothing does (not such an ask, another channel,
 * no manifest, or the caps are reached). An ask this node cannot answer
 * uses none of the caps, and the manifest is written out only for an ask
 * that will be answered.
 */
export function answerListAsk(answers, manifest, bytes, from, now) {
  const wants = readListAsk(bytes);
  if (!wants || !manifest || typeof manifest !== 'object' || manifest.channel !== wants.channel) return null;
  if (!roomToAnswer(answers, from, now)) return null;
  const signal = listAnswer(manifest, wants.channel, wants.nonce);
  if (!signal || !mayAnswerList(answers, from, now)) return null;
  return { signal, secret: wants.secret };
}

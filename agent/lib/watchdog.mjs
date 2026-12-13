// A round of the agent that never ends. Every step of a round is meant to
// give up by itself, but a round that hangs anyway stops everything the
// agent does (reports, restarts, holding) while the process looks healthy.
// The agent then stops, and its container's restart policy starts it clean.

/** A round may take this long before it counts as stuck: longer than any one wait a round has. */
export const STUCK_MINUTES = 90;

/**
 * How many whole minutes the round has run, when that is past the limit;
 * null while no round runs or the one running is within it.
 */
export function stuckFor({ busy, startedAt, now, limitMs }) {
  if (!busy || !startedAt || !(limitMs > 0)) return null;
  const ran = now - startedAt;
  return ran > limitMs ? Math.floor(ran / 60000) : null;
}

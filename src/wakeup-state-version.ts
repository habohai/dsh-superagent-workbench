/**
 * Shared content-version helper for the Host's state-bearing wake messages.
 *
 * Both `SUPERAGENT_REPAIR` and `SUPERAGENT_AUTO_SCHEDULE` name a live state
 * snapshot and carry a version of exactly that snapshot, so a recipient can
 * re-read the current state, recompute the version with the same function and
 * tell whether the message is stale. Keeping the digest in one place makes
 * the two wake contracts comparable with the same algorithm.
 */

import { createHash } from 'node:crypto'

/**
 * Deterministic, order-independent content version of one wake state snapshot.
 *
 * Each state value is a JSON-serializable row of the snapshot (for example a
 * ticket's workspace / feature / execution, or an auto-schedule candidate's
 * workspace / feature / ready Task ids). The rows are serialized, sorted and
 * joined before hashing: the same values always produce the same version and
 * a change of any state value produces another one, regardless of the order
 * the rows were listed in.
 * @param stateValues - the JSON-serializable state rows of the snapshot.
 * @returns a SHA-256 hex digest of the state values.
 */
export function wakeupStateVersion(stateValues: readonly unknown[]): string {
  const canonical = stateValues
    .map(value => JSON.stringify(value) ?? '')
    .sort()
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

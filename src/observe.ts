/**
 * The session observation ledger.
 *
 * This is the module that lets the wire contract drop `expectedRevision`: the
 * precondition for a safe mutation is something the *plugin* already knows
 * (which file revisions this session has actually seen), not something the model
 * must restate as a 64-character hash. A hash costs ~43 tokens in the argument
 * object and is unguessable without a prior read, so requiring it forced a round
 * trip that cost far more than the safety it bought.
 *
 * Two facts are recorded per file: the revision at the moment of the read, and
 * the line ranges actually returned. Ranges make the second saving possible —
 * re-reading a range the model already has collapses to a pointer instead of
 * repeating the body.
 *
 * Bounded by design: a session keeps at most `MAX_FILES` observations, evicting
 * the least recently used. The ledger is advisory — a miss only costs a full
 * body, never a wrong answer.
 * @module dsh-ops-surface/observe
 */

export interface Observation {
  readonly revision: string
  readonly lineCount: number
  readonly bytes: number
  /** Inclusive 1-based line ranges returned by a read, kept merged and sorted. */
  readonly ranges: readonly (readonly [number, number])[]
  readonly callId: string
  readonly at: number
}

/** Per-session cap. A model that reads more distinct files than this has bigger problems. */
export const MAX_FILES = 512

type Ledger = Map<string, Observation>

export class Observations {
  private readonly sessions = new Map<string, Ledger>()

  /** Record one successful read of `[start, end]` of a file. */
  record(session: string, file: string, revision: string, lineCount: number, bytes: number, start: number, end: number, callId: string): void {
    let ledger = this.sessions.get(session)
    if (ledger === undefined) { ledger = new Map(); this.sessions.set(session, ledger) }
    const previous = ledger.get(file)
    // A different revision invalidates the ranges: the old body no longer describes this file.
    const ranges = previous?.revision === revision ? mergeRange(previous.ranges, start, end) : [[start, end] as const]
    ledger.delete(file)
    ledger.set(file, { revision, lineCount, bytes, ranges, callId, at: Date.now() })
    if (ledger.size > MAX_FILES) {
      const oldest = ledger.keys().next()
      if (!oldest.done) ledger.delete(oldest.value)
    }
  }

  /**
   * Record the revision a mutation just produced, but none of its body as seen.
   * An edit moves text: the old line ranges no longer describe the new file, so
   * a later read must return the body instead of "unchanged". Staleness checks
   * still use this revision.
   */
  recordRevision(session: string, file: string, revision: string, lineCount: number, bytes: number, callId: string): void {
    let ledger = this.sessions.get(session)
    if (ledger === undefined) { ledger = new Map(); this.sessions.set(session, ledger) }
    ledger.delete(file)
    ledger.set(file, { revision, lineCount, bytes, ranges: [], callId, at: Date.now() })
    if (ledger.size > MAX_FILES) {
      const oldest = ledger.keys().next()
      if (!oldest.done) ledger.delete(oldest.value)
    }
  }

  /** The last observation of a file, if the session has one. */
  get(session: string, file: string): Observation | undefined {
    const ledger = this.sessions.get(session)
    if (ledger === undefined) return undefined
    const found = ledger.get(file)
    if (found !== undefined) { ledger.delete(file); ledger.set(file, found) }
    return found
  }

  /**
   * Whether this session already holds `[start, end]` of the file at this exact
   * revision. Returns the call that produced it, for the pointer text.
   */
  covered(session: string, file: string, revision: string, start: number, end: number): string | undefined {
    const observation = this.get(session, file)
    if (observation === undefined || observation.revision !== revision) return undefined
    const covered = observation.ranges.some(([from, to]) => from <= start && to >= end)
    return covered ? observation.callId : undefined
  }

  /** Drop everything for one session — called on disposal, so a resumed id cannot inherit stale facts. */
  clear(session: string): void { this.sessions.delete(session) }
}

function mergeRange(ranges: readonly (readonly [number, number])[], start: number, end: number): readonly (readonly [number, number])[] {
  const all = [...ranges, [start, end] as const].sort((a, b) => a[0] - b[0])
  const merged: (readonly [number, number])[] = []
  for (const range of all) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range[0] <= last[1] + 1) merged[merged.length - 1] = [last[0], Math.max(last[1], range[1])] as const
    else merged.push(range)
  }
  return merged
}

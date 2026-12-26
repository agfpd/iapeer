// Inflight ledger — the core's record of CONFIRMED deliveries a receiving session has not yet
// PROCESSED (docs/20 OC07; invariant: an inbound the core acknowledged is either processed by a later
// session or its sender is told explicitly it was not). A runtime's own input queue lives in its
// process: a session that dies (crash, SIGKILL, operator kill) before answering a queued message
// takes it along, and a fresh next session never sees it. The ledger survives that death.
//
// Lifecycle of an entry: written at delivery (transport → noteInflight) → pruned once the session
// answered it (transport.deliveryProcessed) → when the receiving session is gone (or replaced) while
// the entry is unprocessed, moved to the identity's ORPHANS → the daemon redelivers orphans through
// the normal route, or notifies the sender when that fails.
//
// Files under cfg.stateDir: `<identity>.inflight.jsonl` (append) and `<identity>.orphans.jsonl`.
import type { OpencodeInputRef } from '../opencode/control.ts'
import type { CodexInputRef } from '../launch/acceptanceStore.ts'
import { isDeliveryUuid, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export interface InflightEntry {
  /** The sweep freezes a late turn assignment while the input is still running. */
  codexInput?: CodexInputRef
  opencodeInput?: OpencodeInputRef
  /** Exact native submission receipt (even when it was not pending). */
  nativeDeliveryId?: string
  /** Lower bound from the actual presentation gate, not the sender's wire timestamp. */
  nativeWindowStartMs?: number
  /** Continuation custody: report an interruption, never create a new submit. */
  neverReplay?: true
  deliveryOrigin?: DeliveryOrigin
  /** A separate durable acceptance reconciler owns the unknown paste; this ledger never replays it. */
  pendingDeliveryId?: string
  explicitRuntime?: true
  id: string
  /** Epoch ms of the confirmed delivery. */
  ts: number
  /** Wire sentAt of the original envelope (shown on redelivery). */
  sentAt: string
  /** Receiving endpoint. */
  identity: string
  personality: string
  runtime: string
  cwd: string
  /** Hosting session token at delivery (supervisor pid) — a different/absent token = that session is gone. */
  sessionToken: string | null
  caller: { personality: string; runtime: string }
  message: string
  topic?: string
  attachments?: string[]
  /** The presented envelope (what the model sees) — the processed-check needle source. */
  rendered: string
  /** The live confirm window ran out at delivery: whether it LANDED is still unknown. */
  unconfirmed?: true
}

/** Unknown acceptance escalates after this interval; elapsed time never authorizes replay. */
export const UNLANDED_AFTER_MS = 120_000

/** Stable across daemon restarts; old Claude unknown entries migrate without rewriting the ledger. */
export function inflightAcceptanceId(e: InflightEntry): string | undefined {
  if (e.pendingDeliveryId) return e.pendingDeliveryId
  if (e.runtime !== 'claude' || !e.unconfirmed) return undefined
  if (isDeliveryUuid(e.deliveryOrigin?.deliveryId)) return e.deliveryOrigin.deliveryId
  const h = createHash('sha256').update(JSON.stringify([e.identity, e.id, e.ts])).digest('hex').slice(0, 32)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const inflightPath = (stateDir: string, identity: string) => join(stateDir, `${identity}.inflight.jsonl`)
const orphansPath = (stateDir: string, identity: string) => join(stateDir, `${identity}.orphans.jsonl`)
const interruptedPath = (stateDir: string, identity: string) => join(stateDir, `${identity}.interrupted.jsonl`)

function readJsonl(path: string): InflightEntry[] {
  if (!existsSync(path)) return []
  const out: InflightEntry[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as InflightEntry)
    } catch {
      /* a torn line is skipped, never fatal */
    }
  }
  return out
}

function writeJsonl(path: string, entries: InflightEntry[]): void {
  if (entries.length === 0) {
    rmSync(path, { force: true })
    return
  }
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, entries.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

export function recordInflight(stateDir: string, entry: InflightEntry): void {
  appendFileSync(inflightPath(stateDir, entry.identity), JSON.stringify(entry) + '\n', { mode: 0o600 })
}

export function listInflightIdentities(stateDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  return names.filter(n => n.endsWith('.inflight.jsonl')).map(n => n.slice(0, -'.inflight.jsonl'.length))
}

export function readInflight(stateDir: string, identity: string): InflightEntry[] {
  return readJsonl(inflightPath(stateDir, identity))
}

type NativeInput = Pick<InflightEntry, 'rendered' | 'opencodeInput' | 'nativeDeliveryId' | 'pendingDeliveryId'>
export type HostedInput = NativeInput & Pick<InflightEntry, 'sessionToken'>

function conflictingIds(e: NativeInput): boolean {
  return e.pendingDeliveryId !== undefined && e.nativeDeliveryId !== undefined && e.pendingDeliveryId !== e.nativeDeliveryId
}

/** Compare within a hosting. Equal compact envelopes can represent different submissions.
 * A pending ID and the final native ID name the same input, never two alternatives. */
export function sameNativeInput(a: NativeInput, b?: NativeInput): boolean {
  if (!b) return false
  const x = a.opencodeInput, y = b.opencodeInput
  if (x || y) return !!x && !!y && x.launchID === y.launchID && x.sessionID === y.sessionID && x.messageID === y.messageID
  return a.rendered === b.rendered && !conflictingIds(a) && !conflictingIds(b) &&
    (a.nativeDeliveryId ?? a.pendingDeliveryId) === (b.nativeDeliveryId ?? b.pendingDeliveryId)
}

/** A durable failover claim takes custody before retiring the old hosting. */
export function settleFailoverInflight(stateDir: string, note: HostedInput & { identity: string }): void {
  const match = (e: InflightEntry) => e.sessionToken === note.sessionToken && sameNativeInput(e, note)
  for (const path of [inflightPath(stateDir, note.identity), orphansPath(stateDir, note.identity), interruptedPath(stateDir, note.identity)]) {
    writeJsonl(path, readJsonl(path).filter(e => !match(e)))
  }
}

export interface InflightSweepDeps {
  transferring?: (e: InflightEntry) => boolean
  acceptance?: (id: string, entry: InflightEntry) => string | undefined
  /** Hosting token of a session that ENDED ITSELF (self-fresh) — its started entries are settled, not
   *  reported interrupted. Absent → none. */
  selfEndedToken?: string | null
  /** Current hosting token of the identity's session (null = no live session). */
  sessionToken: (identity: string) => string | null
  /** Did the receiving session answer this entry? */
  processed: (entry: InflightEntry) => boolean
  /** Did the turn this entry started FINISH? Only non-Codex legacy callers may omit this. */
  completed?: (entry: InflightEntry) => boolean
  /** Did the entry land in the session at all? Only consulted for `unconfirmed` entries. */
  landed?: (entry: InflightEntry) => boolean
  now?: number
}

/**
 * One pass over an identity's ledger: drop processed entries; entries whose receiving session is
 * gone or was replaced (token differs) and that are still unprocessed move to ORPHANS. Entries of the
 * still-live session that are unprocessed stay. Returns the number orphaned.
 */
export function sweepInflight(stateDir: string, identity: string, deps: InflightSweepDeps): number {
  const entries = readInflight(stateDir, identity)
  if (entries.length === 0) return 0
  const current = deps.sessionToken(identity)
  const keep: InflightEntry[] = []
  const orphaned: InflightEntry[] = []
  const interrupted: InflightEntry[] = []
  const safe = (f: ((e: InflightEntry) => boolean) | undefined, e: InflightEntry, dflt: boolean): boolean => {
    if (!f) return dflt
    try {
      return f(e)
    } catch {
      return false
    }
  }
  // Never infer Codex completion from ordering: a later turn can follow an interrupted one in
  // the same hosting. Ordered runtimes retain their prior finished-through shortcut. Strictly
  // per session token: a turn finished in a NEW session says nothing about a dead session's queue —
  // that cross-session shortcut silently dropped A and B in 0.4.122 (linus OC07 regression).
  const finishedUpTo = new Map<string, number>()
  const finished = new Set<InflightEntry>()
  const acceptance = new Map<InflightEntry, string | undefined>()
  const sessionKey = (e: InflightEntry) => e.sessionToken ?? '∅'
  for (const e of entries) {
    const acceptanceId = inflightAcceptanceId(e)
    if (e.runtime === 'codex' && conflictingIds(e)) { acceptance.set(e, undefined); continue }
    if (acceptanceId) {
      const status = deps.acceptance?.(acceptanceId, e)
      acceptance.set(e, status)
      if (status !== 'delivered') continue // operator closure is not a native terminal
    }
    if (safe(deps.completed, e, false) || (!deps.completed && e.runtime !== 'codex' && safe(deps.processed, e, false))) {
      finished.add(e)
      if (e.runtime !== 'codex') finishedUpTo.set(sessionKey(e), Math.max(finishedUpTo.get(sessionKey(e)) ?? -Infinity, e.ts))
    }
  }
  for (const e of entries) {
    if (deps.transferring?.(e)) { keep.push(e); continue }
    if (acceptance.has(e)) {
      const status = acceptance.get(e)
      if (status === 'failed' || status === 'rejected') continue // reconciler owns fallback
      if (status !== 'delivered') { keep.push(e); continue }
    }
    if (finished.has(e) || (e.runtime !== 'codex' && !e.opencodeInput && e.ts < (finishedUpTo.get(sessionKey(e)) ?? -Infinity))) continue
    if (current !== null && current === e.sessionToken) { keep.push(e); continue }
    // Codex acceptance forbids replay even if the turn never answered. Avoid a second native
    // scan unless a self-fresh marker could settle an input that actually started.
    const selfEnded = !!deps.selfEndedToken && e.sessionToken === deps.selfEndedToken
    const neverReplay = e.runtime === 'codex' || acceptance.has(e) || e.neverReplay
    const started = (!neverReplay || selfEnded) && safe(deps.processed, e, false)
    if (selfEnded && started) continue
    if (started || neverReplay) interrupted.push(e)
    else orphaned.push(e)
  }
  writeJsonl(inflightPath(stateDir, identity), keep)
  if (orphaned.length) for (const o of orphaned) appendFileSync(orphansPath(stateDir, identity), JSON.stringify(o) + '\n', { mode: 0o600 })
  if (interrupted.length) for (const o of interrupted) appendFileSync(interruptedPath(stateDir, identity), JSON.stringify(o) + '\n', { mode: 0o600 })
  return orphaned.length + interrupted.length
}

export function listOrphanIdentities(stateDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  return names.filter(n => n.endsWith('.orphans.jsonl')).map(n => n.slice(0, -'.orphans.jsonl'.length))
}

/** Take (and remove) an identity's orphans — the caller owns redelivery-or-notify for each. */
export function takeOrphans(stateDir: string, identity: string): InflightEntry[] {
  const path = orphansPath(stateDir, identity)
  const entries = readJsonl(path)
  rmSync(path, { force: true })
  return entries
}

export function listInterruptedIdentities(stateDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  return names.filter(n => n.endsWith('.interrupted.jsonl')).map(n => n.slice(0, -'.interrupted.jsonl'.length))
}

/** Take (and remove) an identity's interrupted entries — the caller notifies each sender. */
export function takeInterrupted(stateDir: string, identity: string): InflightEntry[] {
  const path = interruptedPath(stateDir, identity)
  const entries = readJsonl(path)
  rmSync(path, { force: true })
  return entries
}

/** Remove an identity's ledger + orphans (peer removal). */
export function purgeInflight(stateDir: string, identity: string): void {
  rmSync(inflightPath(stateDir, identity), { force: true })
  rmSync(orphansPath(stateDir, identity), { force: true })
  rmSync(interruptedPath(stateDir, identity), { force: true })
}


const selfEndedPath = (stateDir: string, identity: string) => join(stateDir, `${identity}.self-ended`)

/**
 * self-fresh: the peer's OWN turn declares its work done and ends its session. The CLI only drops this
 * marker (the hosting token of the session that chose to end); the DAEMON's sweep — the single writer
 * of the ledger — then closes that session's started entries instead of reporting them INTERRUPTED
 * (false: the peer itself ended; live parity run 18.10). Not-yet-started entries are untouched and are
 * redelivered to the fresh session as usual. No read-modify-write of the ledger outside the daemon.
 */
export function markSelfEnded(stateDir: string, identity: string, sessionToken: string): void {
  writeFileSync(selfEndedPath(stateDir, identity), `${sessionToken}\n`, { mode: 0o600 })
}

export function readSelfEnded(stateDir: string, identity: string): string | null {
  try {
    return readFileSync(selfEndedPath(stateDir, identity), 'utf8').trim() || null
  } catch {
    return null
  }
}

export function clearSelfEnded(stateDir: string, identity: string): void {
  rmSync(selfEndedPath(stateDir, identity), { force: true })
}

export interface UnfinishedTurnDeps {
  /** Hosting token of the identity's LIVE session (null = no live session → nothing to protect). */
  sessionToken: string | null
  /** Did the turn this entry started finish? A throwing probe counts as NOT finished (fail toward protecting). */
  completed: (entry: InflightEntry) => boolean
}

/**
 * The deliveries the core accepted into the CURRENT live session whose turn has not finished — the
 * work a manual stop/new would destroy (restart-kills-inflight, 04.11: an operator stop+start one
 * second after a confirmed delivery killed the running turn). Read-only: the sweep stays the only
 * ledger writer. As in the sweep, a later finished turn never covers an earlier Codex input.
 * An entry still in acceptance custody (pending paste) counts as
 * unfinished — the delivery itself is in progress.
 */
export function unfinishedInflight(stateDir: string, identity: string, deps: UnfinishedTurnDeps): InflightEntry[] {
  if (!deps.sessionToken) return []
  const mine = readInflight(stateDir, identity).filter(e => e.sessionToken === deps.sessionToken)
  const done = (e: InflightEntry): boolean => {
    try {
      return !(e.runtime === 'codex' && conflictingIds(e)) && deps.completed(e)
    } catch {
      return false
    }
  }
  let finishedUpTo = -Infinity
  const finished = new Set<InflightEntry>()
  for (const e of mine) {
    if (done(e)) {
      finished.add(e)
      if (e.runtime !== 'codex') finishedUpTo = Math.max(finishedUpTo, e.ts)
    }
  }
  return mine.filter(e => !finished.has(e) && (e.runtime === 'codex' || e.ts >= finishedUpTo))
}

/**
 * HELD core notices (OC07 reach rule, 04.11.2026): a delivery-fate notice whose recipient had no
 * reachable runtime at the time (its default stopped by the operator, nothing else live) or whose send
 * failed. It is never dropped silently: kept here and retried with backoff until it lands. Dropped
 * only when its recipient is no longer registered or it outlived HELD_NOTICE_MAX_AGE_MS — each with a
 * durable lifecycle event.
 */
export interface HeldNotice {
  id: string
  personality: string
  /** The original sender's runtime — the preferred live endpoint. */
  runtime: string
  message: string
  topic: string
  heldAt: number
  attempts: number
  nextAt: number
  reason: string
}

export const HELD_NOTICE_MAX_AGE_MS = 7 * 24 * 3_600_000
const HELD_BACKOFF_BASE_MS = 60_000
const HELD_BACKOFF_MAX_MS = 30 * 60_000

const heldPath = (stateDir: string) => join(stateDir, 'held-notices.jsonl')

export function readHeldNotices(stateDir: string): HeldNotice[] {
  return readJsonl(heldPath(stateDir)) as unknown as HeldNotice[]
}

export function writeHeldNotices(stateDir: string, notices: HeldNotice[]): void {
  writeJsonl(heldPath(stateDir), notices as unknown as InflightEntry[])
}

export function holdNotice(stateDir: string, n: Omit<HeldNotice, 'id' | 'heldAt' | 'attempts' | 'nextAt'>, now = Date.now()): HeldNotice {
  const held: HeldNotice = { ...n, id: createHash('sha256').update(`${now}:${n.personality}:${n.message}`).digest('hex').slice(0, 12), heldAt: now, attempts: 0, nextAt: now + HELD_BACKOFF_BASE_MS }
  appendFileSync(heldPath(stateDir), JSON.stringify(held) + '\n', { mode: 0o600 })
  return held
}

/** Next retry instant after a failed attempt: 1 min doubling to a 30 min ceiling. */
export function heldBackoff(n: HeldNotice, now = Date.now()): HeldNotice {
  const attempts = n.attempts + 1
  return { ...n, attempts, nextAt: now + Math.min(HELD_BACKOFF_MAX_MS, HELD_BACKOFF_BASE_MS * 2 ** Math.min(attempts, 10)) }
}

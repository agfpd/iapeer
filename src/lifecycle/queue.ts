// Ephemeral serial queue (wake_policy:"ephemeral" M3) — per-peer disk FIFO of
// pending tasks for a stateless worker. Deliveries to an ephemeral target are
// NEVER injected into a live session (one task = one clean context window =
// the whole point of the policy); they are ALWAYS enqueued here, and the drain
// (drainEphemeralQueue in index.ts) feeds the worker one task per fresh session.
//
// Layout: `<stateDir>/<identity>.queue/<seq>` — one JSON file per task
// ({ task, topic? }), zero-padded numeric names so lexicographic order IS the
// FIFO order. Durable by construction: the queue survives a daemon restart and
// is drained by the supervise tick (the same scan that retries a failed wake).
//
// Concurrency: the daemon is the main writer, but a direct CLI `iap send`
// (daemon down) can race it from another process. Enqueue is therefore
// EXCLUSIVE-CREATE: write a temp file, then linkSync it to the next seq —
// linkSync fails with EEXIST on a taken name (atomic on POSIX), so two
// concurrent enqueues can never share a seq; the loser just advances. Content
// is complete before the link lands (no partial reads).
//
// Retry semantics: the consumer PEEKS (reads without
// removing), wakes the worker, and removes the item ONLY on READY — a failed
// wake leaves the task at the head for the next supervise-tick drain. See
// drainEphemeralQueue.

import { deliveryOriginFields, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { parseSessionName } from '../core/socket.ts'
import { isWebClient } from '../dialog/inputId.ts'
import type { LifecycleConfig } from './index.ts'

/** One queued task for an ephemeral worker. */
export interface EphemeralQueueItem {
  /** Pointer only; the Web journal owns payload and the one-shot RPC claim. */
  dialogClientId?: string
  deliveryOrigin?: DeliveryOrigin
  /** Core-only failover dispatch keeps the original router acceptance order. */
  fifoAtMs?: number
  /** Original queue creation order, retained through every failover hop. */
  fifoOrderNs?: string
  failoverEligible?: true
  failoverTaskId?: string
  failoverVisited?: string[]
  explicitRuntime?: true
  suppressInitialPrompt?: true
  coreNotice?: true
  /** The routed envelope — becomes the boot first-message of the fresh session. */
  task: string
  /** Optional topic (threading; recorded by the wake as the session topic). */
  topic?: string
}

/** A peeked item: the queue position (for the later remove) plus the payload. */
export interface PeekedQueueItem extends EphemeralQueueItem {
  seq: string
}

export function ephemeralQueueDir(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.queue`)
}

const SEQ_PAD = 6
const HWM_FILE = '.hwm'

/** High-water mark of seqs ever ISSUED for this queue — the monotonic floor that
 *  makes names never repeat, even after the queue drains empty (`max(existing)+1`
 *  alone resets to 1 once empty, so a concurrent drain still holding the OLD seq
 *  could delete a fresh task that got the reused name). 0 when absent/unreadable. */
function readHwm(dir: string): number {
  try {
    const n = parseInt(readFileSync(join(dir, HWM_FILE), 'utf8'), 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  } catch {
    return 0
  }
}

/** Raise the high-water mark (monotonic; only ever rises). Best-effort — a lost
 *  bump merely risks a reuse after a FULL drain, the same rare window we harden. */
function bumpHwm(dir: string, seq: number): void {
  try {
    if (seq > readHwm(dir)) writeFileSync(join(dir, HWM_FILE), String(seq), { mode: 0o600 })
  } catch {
    /* best-effort */
  }
}

function listSeqs(dir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return [] // no dir yet → empty queue
  }
  // Only the numbered items — temp files (.tmp-*) and strays are not queue entries.
  return entries.filter(name => /^\d+$/.test(name)).sort()
}

/** Queue depth (pending tasks). 0 for a missing dir. */
export function ephemeralQueueDepth(cfg: LifecycleConfig, identity: string): number {
  return listSeqs(ephemeralQueueDir(cfg, identity)).length
}

/**
 * Append a task to the identity's FIFO. Returns the depth AFTER the append
 * (≥1 — usable as the "qd" observability field). Exclusive-create: safe against
 * a concurrent enqueue from another process. Throws only on a real FS failure
 * (the caller surfaces it as a delivery error — an un-enqueued task must NOT be
 * reported queued).
 */
export function enqueueEphemeralTask(
  cfg: LifecycleConfig,
  identity: string,
  item: EphemeralQueueItem,
): number {
  const dir = ephemeralQueueDir(cfg, identity)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  writeFileSync(tmp, JSON.stringify({ task: item.task, dialogClientId: item.dialogClientId, deliveryOrigin: item.deliveryOrigin, ...(item.fifoAtMs !== undefined ? { fifoAtMs: item.fifoAtMs } : {}), ...(item.fifoOrderNs ? { fifoOrderNs: item.fifoOrderNs } : {}), ...(item.failoverEligible ? { failoverEligible: true, failoverTaskId: item.failoverTaskId, failoverVisited: item.failoverVisited } : {}), ...(item.topic ? { topic: item.topic } : {}), ...(item.explicitRuntime ? { explicitRuntime: true } : {}), ...(item.coreNotice ? { coreNotice: true } : {}), ...(item.suppressInitialPrompt ? { suppressInitialPrompt: true } : {}) }), {
    mode: 0o600, flush: !!item.dialogClientId,
  })
  try {
    // Next seq = max(existing items, ever-issued high-water) + 1 — MONOTONIC: never
    // reuse a name after the queue empties. On an EEXIST race, advance and retry.
    let seq = (() => {
      const seqs = listSeqs(dir)
      const maxExisting = seqs.length ? parseInt(seqs[seqs.length - 1]!, 10) : 0
      return Math.max(maxExisting, readHwm(dir)) + 1
    })()
    // Bounded retry: a competitor can win a name at most once per its own enqueue.
    for (let attempt = 0; attempt < 1000; attempt++, seq++) {
      const target = join(dir, String(seq).padStart(SEQ_PAD, '0'))
      try {
        linkSync(tmp, target) // atomic exclusive-create (EEXIST when taken)
        bumpHwm(dir, seq) // record the issued name so it is never reused
        return listSeqs(dir).length
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    throw new Error(`ephemeral queue enqueue: could not claim a seq for ${identity} after 1000 attempts`)
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      /* already gone */
    }
  }
}

/**
 * Read the HEAD of the FIFO without removing it (retry semantics: the item is
 * removed only after the wake went READY — removeEphemeralTask). null on empty.
 * A corrupt head (unparseable JSON) is dropped with its slot — a poison task
 * must not wedge the whole queue — and the next item (if any) is returned.
 */
export function peekEphemeralTask(cfg: LifecycleConfig, identity: string, readOnly = false): PeekedQueueItem | null {
  const dir = ephemeralQueueDir(cfg, identity)
  const candidates: PeekedQueueItem[] = []
  for (const seq of listSeqs(dir)) {
    const path = join(dir, seq)
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      if ('dialogClientId' in raw) {
        // Never downgrade a damaged Web pointer to a rendered boot prompt,
        // or let a replayed record choose a failover runtime.
        if (isWebClient(raw.dialogClientId) && raw.task === '' && identity.startsWith('codex-')) {
          candidates.push({ seq, task: '', dialogClientId: raw.dialogClientId, explicitRuntime: true, suppressInitialPrompt: true })
          continue
        }
        throw Error('invalid Web queue item')
      }
      if (typeof raw.task === 'string' && raw.task.length > 0) {
        const origin = raw.deliveryOrigin as DeliveryOrigin | undefined
        candidates.push({ seq, task: raw.task, ...(deliveryOriginFields(origin).origin ? { deliveryOrigin: origin } : {}), topic: typeof raw.topic === 'string' ? raw.topic : undefined,
          ...(typeof raw.fifoAtMs === 'number' && Number.isFinite(raw.fifoAtMs) && raw.fifoAtMs >= 0 ? { fifoAtMs: raw.fifoAtMs } : {}),
          ...(typeof raw.fifoOrderNs === 'string' && /^\d{1,30}$/.test(raw.fifoOrderNs) ? { fifoOrderNs: raw.fifoOrderNs } : {}),
          ...(raw.failoverEligible === true ? { failoverEligible: true as const, failoverTaskId: typeof raw.failoverTaskId === 'string' ? raw.failoverTaskId : undefined,
            failoverVisited: Array.isArray(raw.failoverVisited) ? raw.failoverVisited.filter((x): x is string => typeof x === 'string') : undefined } : {}),
          ...(raw.explicitRuntime === true ? { explicitRuntime: true as const } : {}),
          ...(raw.coreNotice === true ? { coreNotice: true as const } : {}), ...(raw.suppressInitialPrompt === true ? { suppressInitialPrompt: true as const } : {}) })
        continue
      }
    } catch {
      /* unreadable/corrupt → drop the slot below */
    }
    if (readOnly) continue // an operator query never cleans a corrupt slot
    try {
      rmSync(path, { force: true }) // poison/corrupt item: drop, do not wedge the queue
    } catch {
      return null // cannot even drop it — give up this round, retry next tick
    }
  }
  const ordered = candidates.map(item => ({ item, order: ephemeralTaskOrder(cfg, identity, item) }))
  ordered.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : a.item.seq.localeCompare(b.item.seq))
  return ordered[0] ? { ...ordered[0].item, fifoOrderNs: ordered[0].order.toString() } : null
}

/** Remove a consumed item (after its wake went READY). Idempotent. */
export function removeEphemeralTask(cfg: LifecycleConfig, identity: string, seq: string): void {
  try {
    rmSync(join(ephemeralQueueDir(cfg, identity), seq), { force: true })
  } catch {
    /* already gone */
  }
}

/** Identities with a non-empty queue (the supervise-tick drain scan; also the
 *  drain-on-start surface — the queue is durable across daemon restarts). */
export function listQueuedIdentities(cfg: LifecycleConfig): string[] {
  let entries: string[]
  try {
    entries = readdirSync(cfg.stateDir)
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of entries) {
    if (!name.endsWith('.queue')) continue
    const identity = name.slice(0, -'.queue'.length)
    if (listSeqs(join(cfg.stateDir, name)).length > 0) out.push(identity)
  }
  return out.sort()
}

/** Merge endpoint heads without copying custody. Birth time is assigned by the
 * filesystem, not by an untrusted envelope timestamp. Eligible route enqueues
 * share a queue; exact/legacy queues remain separate for rollback compatibility. */
function ephemeralTaskOrder(cfg: LifecycleConfig, identity: string, item: PeekedQueueItem): bigint {
  if (item.fifoOrderNs !== undefined) return BigInt(item.fifoOrderNs)
  if (item.fifoAtMs !== undefined) return BigInt(Math.trunc(item.fifoAtMs)) * 1_000_000n
  const st = statSync(join(ephemeralQueueDir(cfg, identity), item.seq), { bigint: true })
  return st.birthtimeNs || st.mtimeNs
}

export function peekPersonalityTask(cfg: LifecycleConfig, personality: string, readOnly = false): { identity: string; item: PeekedQueueItem } | null {
  const heads = listQueuedIdentities(cfg).filter(id => parseSessionName(id)?.personality === personality)
    .flatMap(identity => {
      const item = peekEphemeralTask(cfg, identity, readOnly)
      if (!item) return []
      return [{ identity, item, order: ephemeralTaskOrder(cfg, identity, item) }]
    })
  heads.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : a.identity.localeCompare(b.identity) || a.item.seq.localeCompare(b.item.seq))
  return heads[0] ?? null
}

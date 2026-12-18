import { projectNotifier } from './notifierProjection.ts'
import { sweepInline } from './notifierInline.ts'
import { assessmentPass } from './assessment.ts'
// Production daemon main — THE composition point. The library `startDaemon`
// (daemon/index.ts) is transport-only (route / deliver / liveness) and takes the
// lifecycle primitives as INJECTED hooks; this module wires them:
//   • wake-on-miss  → lifecycle.wakeOrSpawn (a send to a dead, non-launchd peer
//     spawns it and delivers the envelope as its boot first-message). H4 (never
//     wake a launchd-managed peer) lives INSIDE wakeOrSpawn.
//   • supervise     → a timer running lifecycle.superviseTick (idle-reap /
//     zombie-sweep), H4-guarded per session inside.
// This is where Ф1 (transport) meets Ф2 (lifecycle). It also installs the daemon's
// OWN always-on launchd plist (label com.agfpd.iapeer — a SEPARATE namespace from
// the com.iapeer.* peer fleet, so it never collides with persistent-peer plists).
//
// The CLI at the bottom is the launchd-held process (`bun main.ts`) and the
// foreground entrypoint for acceptance. Installing the plist is a SEPARATE explicit
// action (`--install-plist`); it writes the file but does NOT load it — a live
// `launchctl bootstrap` stays a deliberate operator step.

import { deliveryOriginFields } from '../core/deliveryOrigin.ts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { DAEMON_PLIST_LABEL } from '../core/constants.ts'
import { IapError } from '../core/errors.ts'
import { pluginLogsDir } from '../storage/index.ts'
import {
  bootstrapDaemon,
  isFoundationOwnedPlist,
  launchAgentsDir,
  renderLaunchdPlist,
} from '../launch/launchd.ts'
import type { BootstrapState, LaunchdPlistSpec } from '../launch/launchd.ts'
import { waitForDaemonHealthy } from '../update/index.ts'
import {
  drainAllEphemeralQueues,
  drainEphemeralQueue,
  enqueueEphemeralTask,
  ephemeralPinnedBarrier,
  isEphemeralPeer,
  isLaunchdManaged,
  addTopic,
  loadLifecycleConfig,
  processEagerRelaunches,
  processOrphanEagerMarks,
  readTopic,
  resolveWakeRuntime,
  setEphemeralArmed,
  setLastDelivered,
  superviseTick,
  wakeOrSpawn,
  type LifecycleConfig,
} from '../lifecycle/index.ts'
import { startBootModalWatch } from './bootalert.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import { buildProcessAddress } from '../core/socket.ts'
import { err, ok } from '../core/errors.ts'
import { resolveCallerIdentity, systemCaller } from '../identity/index.ts'
import type { ResolvedCaller } from '../identity/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import {
  createComposerDeliveryQueue,
  deliveryCompleted,
  deliveryLanded,
  deliveryProcessed,
  routeSend,
  type InflightNote,
  type RouteDeps,
  type ComposerQueueRouteDeps,
  type ComposerQueuedDelivery,
  type EphemeralRouteDeps,
  type WakeFn,
  type WakeOutcome,
  type WakeRequest,
} from '../transport/index.ts'
import { iapeerBinPath } from '../install/index.ts'
import { appendDeliveryEvent } from './deliverylog.ts'
import { buildFleetHandler } from './fleet.ts'
import { ApprovalBroker } from './approvals.ts'
import { NoticeBoard } from './notices.ts'
import { startMuteWatch } from './mutewatch.ts'
import { processLimitResumes } from './limitresume.ts'
import { recordLimitPark } from '../lifecycle/limitpark.ts'
import { diagnosticBlocked, expireAccountLimits } from '../lifecycle/accountlimit.ts'
import { noteWorkOrigin, workOriginAtLimit } from '../lifecycle/workOrigin.ts'
import { DEFAULT_PROFILE_SYNC_INTERVAL_MS, startProfileSync } from './profilesync.ts'
import { startGoalWatch } from './goalwatch.ts'
import { startVoiceSweep } from '../voice/sweep.ts'
import { ActivityBoard, startTurnWatch } from './turnwatch.ts'
import { startCapabilityReloads } from '../capability/reload.ts'
import { defaultDaemonSocketPath, startDaemon, type DaemonHandle } from './index.ts'
import { randomBytes } from 'crypto'
import { HELD_NOTICE_MAX_AGE_MS, heldBackoff, holdNotice, readHeldNotices, writeHeldNotices, type HeldNotice, clearSelfEnded, listInflightIdentities, listInterruptedIdentities, listOrphanIdentities, readSelfEnded, recordInflight, sweepInflight, takeInterrupted, takeOrphans, type InflightEntry } from '../lifecycle/inflight.ts'
import { processAcceptance } from './acceptance.ts'
import { readAcceptance, writeAcceptance } from '../launch/acceptanceStore.ts'
import { inflightAcceptanceId, readInflight } from '../lifecycle/inflight.ts'
import { hostRunDir, hostSessionAlive, hostSessionToken } from '../launch/ptyHost.ts'
import { recordFailoverTask, recordProviderFailure, sessionQuarantined } from '../lifecycle/failover.ts'
import { processFailovers } from './failover.ts'
import { makeInboundRuntimeSelector } from './quotaRecovery.ts'
import { continuityHandler, makeContinuityGate, processContinuities } from './continuity.ts'
import { transferringInput } from '../lifecycle/continuityStore.ts'

/** Default TCP loopback port for the always-on router. Real http MCP clients
 *  (claude/codex `--transport http <url>`) bind to a fixed URL, so production needs
 *  a STABLE port, not an ephemeral one. Override with IAPEER_PORT. */
export const DEFAULT_DAEMON_PORT = 8765

/** Parse IAPEER_PORT STRICTLY (В29). `Number('abc')` = NaN passes `?? DEFAULT` (NaN is not nullish) →
 *  listen(NaN) binds an EPHEMERAL port while the fleet's .mcp.json points at the fixed 8765 → the whole
 *  TCP-MCP surface is silently offline yet the daemon reads "healthy" (health probes only the unix
 *  socket). Unset/empty → the default; anything not an integer in 1–65535 → a LOUD warn + the default. */
export function parseDaemonPort(raw: string | undefined, dflt: number = DEFAULT_DAEMON_PORT): number {
  const t = raw?.trim()
  if (!t) return dflt
  const n = Number(t)
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
  process.stderr.write(`[iapeer-daemon] WARN invalid IAPEER_PORT=${JSON.stringify(raw)} — falling back to ${dflt}\n`)
  return dflt
}

/** Default supervise-tick cadence (idle-reap / zombie-sweep). idleSecs (1h default)
 *  is the reap threshold; this is just how often the timer checks. */
export const DEFAULT_SUPERVISE_INTERVAL_MS = 60_000

/** Mute-watch cadence (docs/19) — how often the daemon sweeps the runtimes' session files
 *  for a structural API error that left a peer unable to answer. Its OWN timer rather than a
 *  ride on the 60 s supervise tick: detection latency IS the product here (the owner must
 *  learn within a minute), and a 60 s sweep puts the worst case AT the budget with nothing
 *  to spare. The sweep is cheap — it stats only files that CHANGED since the last pass. */
export const DEFAULT_MUTEWATCH_INTERVAL_MS = 20_000

/** Goal-watch cadence (docs/19) — how often the daemon reads codex's goal store for an
 *  objective that stopped continuing. Same 20 s and the same reason as the mute-watch: the
 *  owner must learn within a minute. Cheaper than that sweep — two indexed reads of a small
 *  DB, and the threads join runs ONLY when a stalled row is actually present. */
export const DEFAULT_GOALWATCH_INTERVAL_MS = 20_000

/** Turn-watch cadence (docs/15 §Activity) — how often the daemon re-reads the turn markers of
 *  session files that CHANGED. Much faster than the notice watches because the fact is
 *  short-lived: a turn can be shorter than 20 s, so a 20 s sweep would report `idle` straight
 *  through one. This bounds the snapshot's idle↔working lag to roughly one interval. */
export const DEFAULT_TURNWATCH_INTERVAL_MS = 3_000

// This module's own path — the launchd plist runs `bun <this>` as the daemon.
const DAEMON_MAIN_PATH = fileURLToPath(import.meta.url)

// ─────────────────────────────────────────────────────────────────────────────
// Composition: wire startDaemon ⇆ lifecycle (wake + supervise)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Adapt the transport WakeFn contract to lifecycle.wakeOrSpawn. The two shapes are
 * structurally identical (WakeRequest ⊆ WakeArgs, WakeResult ⊆ WakeOutcome); this
 * is the one place transport's injected-wake meets the lifecycle implementation.
 */
export function makeWakeFn(cfg: LifecycleConfig, env: NodeJS.ProcessEnv): WakeFn {
  return (req: WakeRequest): Promise<WakeOutcome> =>
    wakeOrSpawn(
      { personality: req.personality, runtime: req.runtime, topic: req.topic, task: req.task, notifierGuard: req.notifierGuard, deliveryOrigin: req.deliveryOrigin, workInput: req.workInput,
        ...(req.continueWork ? { continueWork: true } : {}), ...(req.suppressInitialPrompt ? { suppressInitialPrompt: true } : {}) },
      { cfg, env },
    )
}

/**
 * wake_policy:ephemeral M2 — the arm-on-outbound composition (the ONE place the
 * daemon's onDelivered seam meets lifecycle, like makeWakeFn for wake). An
 * ephemeral worker sends exactly ONE outbound — its final reply (ADR-006: no
 * intermediate send_to_peer) — so "this caller's send was delivered ok" ⇒ the
 * task is answered ⇒ arm the quiet-reap marker for the caller's identity.
 * Non-ephemeral callers (the profile read keys on the caller's registry cwd) are
 * a no-op, so the hook is safe to run on EVERY delivery. Best-effort: an arm
 * failure must never fail the already-succeeded delivery (superviseTick's idle
 * bound still reaps an unarmed worker eventually).
 */
export function makeArmEphemeralOnDelivered(cfg: LifecycleConfig): (caller: ResolvedCaller) => void {
  return caller => {
    try {
      if (caller.cwd && isEphemeralPeer(caller.cwd)) setEphemeralArmed(cfg, caller.address)
    } catch {
      /* arming is best-effort */
    }
  }
}

/**
 * The fourth lifecycle⇆transport seam (after makeWakeFn / makeArmEphemeralOnDelivered /
 * makeEphemeralRouteDeps): record a LIVE-delivered topic as the target identity's
 * `.topic` marker, so the marker tracks the topic the session LAST WORKED ON — the
 * semantics resolveWakeMode's executor discriminator actually wants — not merely the
 * topic it woke with. Defect: an executor could wake topicless, work a delivered
 * topic for a session, be stop-parked clean, and a later topic-matching resume-wake
 * compared against the STALE wake-time marker → cause=idle-reaped-new-topic → FRESH;
 * the session's context was lost despite the clean park.
 * Same-topic deliveries are a no-op (no marker churn, no log spam) — the lifecycle.log
 * line `ev=topic-note` therefore marks exactly the moments the session's working
 * topic SHIFTED, which is what a fresh-vs-resume postmortem needs. Best-effort: a
 * marker/log failure never fails the already-delivered message.
 */
export function makeNoteLiveTopic(
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv = process.env,
): (identity: string, topic: string) => void {
  return (identity, topic) => {
    try {
      if (readTopic(cfg, identity) === topic) return // unchanged most-recent → no shift, skip the note
      addTopic(cfg, identity, topic) // accumulate into the session's topic set (a new live thread)
      appendLifecycleEvent(cfg.eventLogDir, { ev: 'topic-note', identity, topic }, { env })
    } catch {
      /* the marker is a discriminator hint — never fail a delivered message */
    }
  }
}

/**
 * wake_policy:"ephemeral" M3 — the serial-queue delivery composition (the third
 * lifecycle⇆transport seam after makeWakeFn / makeArmEphemeralOnDelivered).
 * deliver = enqueue (exclusive-create FIFO) → fast `{queued:true, qd}` ack →
 * ASYNC drain kick (deliberately not awaited: the wake takes ~30-60s and the
 * sender's substantive answer is the worker's own reply — FaaS, ADR-006). A
 * failed kick is not a lost task: the supervise-tick drain scan retries every
 * non-empty queue without a live session. An enqueue FAILURE is a delivery
 * error (fail-loud) — a task that did not reach disk must never be acked queued.
 * `kick` is injectable for tests; default drains the real queue.
 */
export function makeEphemeralRouteDeps(
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv,
  kick: (personality: string, runtime: Parameters<typeof drainEphemeralQueue>[2]) => void = (p, rt) => {
    void drainEphemeralQueue(cfg, p, rt, { env }).catch(() => {})
  },
): EphemeralRouteDeps {
  return {
    isEphemeral: cwd => isEphemeralPeer(cwd),
    deliver: async ({ peer, envelope, topic, runtime, sentAt, deliveryOrigin, suppressInitialPrompt, coreNotice, explicitRuntime, failoverEligible, failoverTaskId, failoverVisited, failoverQueueAtMs, failoverQueueOrderNs }) => {
      const rt = resolveWakeRuntime(runtime, peer)
      if (!rt.ok) return rt
      // Eligible work shares the default FIFO; exact work stays in its original
      // endpoint queue, so the previous binary can still consume it on rollback.
      const identity = buildProcessAddress(failoverEligible ? peer.runtime : rt.value, peer.personality)
      let depth: number
      try {
        depth = enqueueEphemeralTask(cfg, identity, { task: envelope, topic, deliveryOrigin, ...(failoverEligible && Number.isFinite(failoverQueueAtMs) ? { fifoAtMs: failoverQueueAtMs } : {}), ...(failoverEligible && failoverQueueOrderNs ? { fifoOrderNs: failoverQueueOrderNs } : {}), ...(failoverEligible ? { failoverEligible, failoverTaskId, failoverVisited } : {}), ...(explicitRuntime ? { explicitRuntime: true } : {}), ...(suppressInitialPrompt ? { suppressInitialPrompt: true } : {}), ...(coreNotice ? { coreNotice: true } : {}) })
      } catch (e) {
        return err(
          `ephemeral enqueue failed for "${peer.personality}": ${e instanceof Error ? e.message : String(e)}; message NOT queued`,
        )
      }
      // Advisory inspection must never turn an already durable enqueue into a
      // failure (which would invite a duplicate retry by its sender).
      let pendingReason: string | undefined
      try { pendingReason = ephemeralPinnedBarrier(cfg, peer.personality)?.reason }
      catch { pendingReason = 'durably queued; queue barrier inspection unavailable' }
      kick(peer.personality, rt.value)
      return ok({
        ok: true as const,
        delivered_to: { personality: peer.personality, runtime: rt.value },
        woke: false,
        queued: true,
        queuedBy: 'ephemeral',
        queueDepth: depth,
        ...(pendingReason ? { pending: true as const, pendingReason } : {}),
        ts: sentAt ?? new Date().toISOString(),
      })
    },
  }
}

function queuedFailureMessage(job: ComposerQueuedDelivery, reason: string): string {
  const topic = job.topic ? ` topic="${job.topic}"` : ''
  return (
    `delivery failed: queued message to ${job.target.personality} (${job.target.runtime})${topic} was not delivered.\n` +
    `reason: ${reason}\n` +
    'The original send was accepted as queued because a human operator was typing in the target composer; retry if still needed.'
  )
}

/**
 * Busy-human-composer queue composition. This is deliberately daemon-owned and
 * in-memory: it exists only to bridge a short operator-editing window. Because a
 * queued ack is not a delivery fact, the queue has two extra responsibilities:
 *   1) after actual drain success, run the same post-delivery hooks as the
 *      synchronous path (topic marker + ephemeral caller arm);
 *   2) before daemon shutdown/restart, fail every pending queued envelope back
 *      to its sender, so `queued` never becomes silent loss.
 */
// ─────────────────────────────────────────────────────────────────────────────
// OC07 — durable inbound across a session death (lifecycle/inflight.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** The transport hook → the inflight ledger. Best-effort by contract (transport swallows throws). */
export function makeNoteInflight(cfg: LifecycleConfig): (note: InflightNote) => void {
  return note => {
    const entry = { ...note, id: randomBytes(6).toString('hex'), ts: Date.now() }
    recordInflight(cfg.stateDir, entry)
    recordFailoverTask(cfg, note)
    noteWorkOrigin(cfg, entry)
  }
}

/** The redelivery prefix — the model sees it is a re-send, not a duplicate of something it answered. */
const REDELIVERY_PREFIX = '[redelivered by iapeer:'
export function redeliveryMessage(e: InflightEntry): string {
  const why = e.unconfirmed ? 'it never reached the receiving session' : 'the receiving session ended before answering this message'
  return `${REDELIVERY_PREFIX} ${why}; originally sent ${e.sentAt}]\n${e.message}`
}

/** Body of the interrupted-turn notice (OC07 extension): processed, but the turn died mid-work. */
export function interruptedNotice(e: InflightEntry): string {
  return (
    `iapeer: your message to "${e.personality}" (${e.runtime}), sent ${e.sentAt}${e.topic ? ` topic=${e.topic}` : ''}, ` +
    `was accepted by the core, but the receiving session ended before completion could be established — work may be INTERRUPTED and its result is not guaranteed ` +
    `(it is NOT redelivered: side effects may already have happened). Check its state and resend if needed. ` +
    `First line: ${e.message.split('\n')[0]!.slice(0, 200)}`
  )
}

/** Body of the explicit non-delivery notice to the original sender. */
export function undeliveredNotice(e: InflightEntry, reason: string): string {
  return (
    `iapeer: your message to "${e.personality}" (${e.runtime}), sent ${e.sentAt}${e.topic ? ` topic=${e.topic}` : ''}, ` +
    `was acknowledged but NOT processed: the receiving session ended before answering it, and redelivery failed (${reason}). ` +
    `Resend it if it still matters. First line: ${e.message.split('\n')[0]!.slice(0, 200)}`
  )
}

/**
 * One OC07 pass, run after every supervise tick. (1) Sweep every ledger: processed entries leave;
 * unprocessed entries whose receiving session is gone or replaced become orphans. (2) Every orphan is
 * redelivered through the normal route AS ITS ORIGINAL SENDER (wake-on-miss, guards, crash-loop guard
 * all apply); if that fails, the sender gets an explicit notice from iapeer. Either way the orphan
 * leaves the store — the invariant «processed by a later session, or the sender knows» holds.
 */
export async function processInflight(
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv,
  routeDeps: RouteDeps,
  seam: { send?: typeof routeSend; processed?: (e: InflightEntry) => boolean; landed?: (e: InflightEntry) => boolean; completed?: (e: InflightEntry) => boolean } = {},
): Promise<void> {
  const acceptanceRunDir = cfg.supervisorRunDir ?? join(cfg.stateDir, '..', 'supervisor')
  const processed = seam.processed ?? ((e: InflightEntry) => deliveryProcessed(e, env))
  const send = seam.send ?? routeSend
  /** A notice FROM the core's system identity to the entry's original sender. Registry-independent
   *  (systemCaller is synthesized), so it is deliverable on every install — the earlier sender was the
   *  peer named `iapeer`, and a host without it skipped the notice silently (linus 18.10). */
  const sendNotice = async (to: { personality: string; runtime: string }, message: string, topic: string): Promise<{ ok: boolean; reason: string }> => {
    try {
      const n = await send(systemCaller(), { personality: to.personality, runtime: to.runtime, message, topic }, { ...routeDeps, deliveryOrigin: undefined, coreNotice: true })
      return n.ok ? { ok: true, reason: '' } : { ok: false, reason: n.error.message }
    } catch (x) {
      return { ok: false, reason: x instanceof Error ? x.message : String(x) }
    }
  }
  // A notice that cannot land now is HELD (never silently lost) and retried below with backoff.
  // `notified=held` in delivery.log tells the reader the sender WILL be told.
  const notifySender = async (e: InflightEntry, message: string): Promise<string> => {
    if (e.deliveryOrigin || diagnosticBlocked(cfg,e.caller.personality,e.ts,env)) return 'audit'
    const topic = e.topic ?? 'delivery-failed'
    const r = await sendNotice(e.caller, message, topic)
    if (r.ok) return 'true'
    const held = holdNotice(cfg.stateDir, { personality: e.caller.personality, runtime: e.caller.runtime, message, topic, reason: r.reason.slice(0, 300) })
    appendLifecycleEvent(cfg.eventLogDir, { ev: 'notice-held', id: held.id, to: `${e.caller.runtime}-${e.caller.personality}`, reason: held.reason }, { env })
    return 'held'
  }
  {
    const now = Date.now()
    const held = readHeldNotices(cfg.stateDir)
    if (held.length) {
      const index = readPeersIndex({ env })
      const keep: HeldNotice[] = []
      for (const n of held) {
        if (!findPeer(index, n.personality) || now - n.heldAt > HELD_NOTICE_MAX_AGE_MS) {
          appendLifecycleEvent(cfg.eventLogDir, { ev: 'notice-dropped', id: n.id, to: `${n.runtime}-${n.personality}`, cause: findPeer(index, n.personality) ? 'expired' : 'unregistered', attempts: n.attempts }, { env })
          continue
        }
        if (diagnosticBlocked(cfg,n.personality,n.heldAt,env,now)) {
          appendLifecycleEvent(cfg.eventLogDir,{ev:'notice-suppressed',id:n.id,cause:'account-park'},{env})
          continue
        }
        if (n.nextAt > now) { keep.push(n); continue }
        const r = await sendNotice(n, n.message, n.topic)
        if (r.ok) appendLifecycleEvent(cfg.eventLogDir, { ev: 'notice-released', id: n.id, to: `${n.runtime}-${n.personality}`, attempts: n.attempts + 1, heldMs: now - n.heldAt }, { env })
        else keep.push({ ...heldBackoff(n, now), reason: r.reason.slice(0, 300) })
      }
      // Notices held DURING this flush by a concurrent writer are appended after the read — keep them.
      const fresh = readHeldNotices(cfg.stateDir).filter(x => !held.some(h => h.id === x.id))
      writeHeldNotices(cfg.stateDir, [...keep, ...fresh])
    }
  }
  // Includes old daemon orphans: an upgrade must not revive their blind-replay policy.
  const ensureUnknownCustody = (e: InflightEntry) => {
      const id = inflightAcceptanceId(e)
      if (e.runtime !== 'claude' || !e.unconfirmed || !id || readAcceptance(acceptanceRunDir, id)) return
      writeAcceptance(acceptanceRunDir, {
        id, identity: e.identity, token: e.sessionToken ?? '', home: env.HOME ?? '', cwd: e.cwd,
        message: e.rendered, snapshot: { offsets: [], historyOffset: 0 },
        status: 'pending', managed: true, deliveryOrigin: e.deliveryOrigin, createdAt: e.ts, updatedAt: Date.now(),
        writerPid: process.pid, writerToken: null,
      })
  }
  for (const identity of listInflightIdentities(cfg.stateDir)) {
    for (const e of readInflight(cfg.stateDir, identity)) ensureUnknownCustody(e)
    const selfEnded = readSelfEnded(cfg.stateDir, identity)
    const current = hostSessionAlive(identity, env) ? hostSessionToken(identity, env) : null
    const n = sweepInflight(cfg.stateDir, identity, {
      transferring: e => transferringInput(cfg, e),
      acceptance: id => { const r = readAcceptance(acceptanceRunDir, id); return r?.resolution ? 'rejected' : r?.status },
      sessionToken: () => current,
      selfEndedToken: selfEnded,
      processed,
      completed: seam.completed ?? ((e: InflightEntry) => deliveryCompleted(e, env)),
      landed: seam.landed ?? ((e: InflightEntry) => deliveryLanded(e, env)),
    })
    if (n > 0) appendLifecycleEvent(cfg.eventLogDir, { ev: 'inflight-orphaned', identity, count: n }, { env })
    if (selfEnded && current !== selfEnded) clearSelfEnded(cfg.stateDir, identity) // that session is gone — settled
  }
  // A turn the session STARTED on a message but did not finish before dying: never redelivered (its side
  // effects may already have happened) — the sender is told explicitly that the result is not guaranteed.
  for (const identity of listInterruptedIdentities(cfg.stateDir)) {
    // Multiple messages can be injected into ONE still-running turn. A session death must notify each
    // affected sender once, not fan out one alert per injection (18.10: twenty alerts from one turn).
    // Keep different hosting tokens and callers separate; no message is silently discarded: the one
    // notice enumerates the affected deliveries. Completed entries have already left in the sweep.
    const groups = new Map<string, InflightEntry[]>()
    for (const e of takeInterrupted(cfg.stateDir, identity)) {
      const key = JSON.stringify([e.sessionToken, e.caller.runtime, e.caller.personality, !!e.deliveryOrigin])
      const entries = groups.get(key) ?? []
      entries.push(e)
      groups.set(key, entries)
    }
    for (const entries of groups.values()) {
      const e = entries[0]!
      const summary = entries.length > 1 ? `\nAffected deliveries (${entries.length}):\n` + entries.map(x => `${x.sentAt}${x.topic ? ` topic=${x.topic}` : ''}: ${x.message.split('\n')[0]!.slice(0, 200)}`).join('\n') : ''
      const notified = await notifySender(e, interruptedNotice(e) + summary)
      const logInterrupted = (entry: InflightEntry, count: number) => appendDeliveryEvent(cfg.eventLogDir, {
        ev: 'inflight-interrupted', caller: `${entry.caller.runtime}-${entry.caller.personality}`,
        to: entry.personality, rt: entry.runtime, ok: 'false', notified, count,
        deliveryId: count === 1 ? entry.nativeDeliveryId ?? entry.pendingDeliveryId : undefined,
        ...(count === 1 ? deliveryOriginFields(entry.deliveryOrigin) : {}),
      })
      // Preserve the single grouped notice. A mixed origin group must be logged
      // per delivery so a monitor can suppress only the attributed digest.
      if (entries.some(x => x.deliveryOrigin || x.nativeDeliveryId || x.pendingDeliveryId)) for (const x of entries) logInterrupted(x, 1)
      else logInterrupted(e, entries.length)
    }
  }
  for (const identity of listOrphanIdentities(cfg.stateDir)) {
    for (const e of takeOrphans(cfg.stateDir, identity)) {
      if (e.runtime === 'claude' && e.unconfirmed) {
        ensureUnknownCustody(e)
        if (!readInflight(cfg.stateDir, identity).some(existing => existing.id === e.id)) recordInflight(cfg.stateDir, e)
        continue
      }
      if (e.runtime === 'codex' || e.pendingDeliveryId) {
        const notified = await notifySender(e, interruptedNotice(e))
        appendDeliveryEvent(cfg.eventLogDir, { ev: 'inflight-interrupted', caller: `${e.caller.runtime}-${e.caller.personality}`, to: e.personality, rt: e.runtime, ok: 'false', notified, ...deliveryOriginFields(e.deliveryOrigin) })
        continue
      }
      const index = readPeersIndex({ env })
      let reason: string
      try {
        // ONE redelivery per message: an already-redelivered message that orphans again goes to the
        // sender as an explicit notice instead of looping.
        if (e.message.startsWith(REDELIVERY_PREFIX)) throw new Error('already redelivered once and still not processed')
        const caller = resolveCallerIdentity({ personality: e.caller.personality, runtime: e.caller.runtime }, index)
        const r = await send(
          caller,
          { personality: e.personality, runtime: e.runtime, message: redeliveryMessage(e), ...(e.topic ? { topic: e.topic } : {}), ...(e.attachments?.length ? { attachments: e.attachments } : {}) },
          { ...routeDeps, deliveryOrigin: e.deliveryOrigin },
        )
        if (r.ok) {
          appendDeliveryEvent(cfg.eventLogDir, { ev: 'inflight-redelivered', caller: `${e.caller.runtime}-${e.caller.personality}`, to: e.personality, rt: e.runtime, ok: 'true', woke: String(r.value.woke), ...deliveryOriginFields(e.deliveryOrigin) })
          continue
        }
        reason = r.error.message
      } catch (x) {
        reason = x instanceof Error ? x.message : String(x)
      }
      // Redelivery failed → the sender must learn it explicitly.
      const notified = await notifySender(e, undeliveredNotice(e, reason))
      appendDeliveryEvent(cfg.eventLogDir, { ev: 'inflight-undelivered', caller: `${e.caller.runtime}-${e.caller.personality}`, to: e.personality, rt: e.runtime, ok: 'false', err: reason.slice(0, 300), notified, ...deliveryOriginFields(e.deliveryOrigin) })
    }
  }
}

export function makeComposerQueueRouteDeps(cfg: LifecycleConfig, env: NodeJS.ProcessEnv): ComposerQueueRouteDeps {
  const noteLiveTopic = makeNoteLiveTopic(cfg, env)
  const onDelivered = makeArmEphemeralOnDelivered(cfg)
  // NB: no `wake` here — the composer-queue failure outlet (notifyFailed) deliberately does NOT wake an
  // offline sender (В30); it fires on failAll during shutdown/update.
  const ephemeral = makeEphemeralRouteDeps(cfg, env)

  return createComposerDeliveryQueue({
    env,
    // Spawn-flip Ф0b-3 slice 3c: the HOSTED occupancy default reads <logDir>/<identity>.log — the SAME
    // dir the wake→launch path writes warm-peer pane-logs to (cfg.logDir), shared with the ready-gate
    // flip + the shadow observer. tmux targets ignore it.
    logDir: cfg.logDir,
    noteLiveTopic,
    noteDelivered: identity => setLastDelivered(cfg, identity),
    noteInflight: makeNoteInflight(cfg),
    onDelivered,
    noteOutcome: (job, error) => {
      const fields = deliveryOriginFields(job.inflight?.deliveryOrigin)
      if (!fields.origin && !error) return
      appendDeliveryEvent(cfg.eventLogDir, { ev: 'composer-delivery', caller: job.caller.address,
        to: job.target.personality, rt: job.target.runtime, topic: job.topic,
        ok: String(error === undefined), err: error?.slice(0, 300), ...fields })
    },
    notifyFailed: async (job, reason) => {
      if (job.inflight?.deliveryOrigin || diagnosticBlocked(cfg,job.caller.personality,job.inflight?.acceptedAtMs ?? Date.now(),env)) return
      // The core's system identity — exists on every install and is never a peer, so there is no
      // missing-sender case and no self-send to guard (it used to be the peer named `iapeer`).
      const sender = systemCaller()
      const result = await routeSend(
        sender,
        {
          personality: job.caller.personality,
          runtime: job.caller.runtime,
          message: queuedFailureMessage(job, reason),
          topic: job.topic ?? 'delivery-failed',
        },
        // Do not pass composerQueue here: this path is the queue's failure outlet
        // (including SIGTERM/update). Recursively queueing a failure notification
        // could turn shutdown re-fail into another queued item.
        // В30 — NO wake dep either: this outlet fires on failAll (SIGTERM/update). Waking an offline
        // sender to notify it takes 30-60s (ready-gate), blowing past launchd's ExitTimeOut → SIGKILL
        // drops the remaining notifications (the very silent loss failAll exists to prevent) and stalls
        // the restart. An ephemeral sender still gets a DURABLE-queued notification (ephemeral dep); a
        // non-ephemeral offline sender degrades to a delivery.log record (best-effort) — never a wake.
        { env, ephemeral, noteLiveTopic, coreNotice: true },
      )
      appendDeliveryEvent(cfg.eventLogDir, {
        ev: 'composer-queue-failed-notify',
        target: job.target.address,
        reason: reason.slice(0, 300),
        caller: sender.address,
        to: job.caller.personality,
        rt: job.caller.runtime,
        ok: String(result.ok),
        via: result.ok ? `${result.value.delivered_to.runtime}-${result.value.delivered_to.personality}` : undefined,
        woke: result.ok ? String(result.value.woke) : undefined,
        queued: result.ok && result.value.queued ? 'true' : undefined,
        qkind: result.ok ? result.value.queuedBy : undefined,
        qd: result.ok ? result.value.queueDepth : undefined,
        topic: job.topic ?? 'delivery-failed',
        err: result.ok ? undefined : result.error.message,
      })
    },
  })
}

export interface ConfiguredDaemonOptions {
  /** TCP loopback port (default DEFAULT_DAEMON_PORT). */
  port?: number
  host?: string
  /** Unix-socket path (H8 same-uid base; default: defaultDaemonSocketPath). */
  socketPath?: string
  /** H8 bearer token; falls back to env.IAPEER_BEARER_TOKEN. Off when neither set. */
  bearerToken?: string
  superviseIntervalMs?: number
  /** Mute-watch sweep cadence (default DEFAULT_MUTEWATCH_INTERVAL_MS). */
  muteWatchIntervalMs?: number
  /** Goal-watch sweep cadence (default DEFAULT_GOALWATCH_INTERVAL_MS). */
  goalWatchIntervalMs?: number
  /** Native Codex voice idle sweep cadence (docs/22); 0 disables. */
  voiceSweepIntervalMs?: number
  /** Turn-watch sweep cadence (default DEFAULT_TURNWATCH_INTERVAL_MS). */
  turnWatchIntervalMs?: number
  /** Profile-sync sweep cadence (default DEFAULT_PROFILE_SYNC_INTERVAL_MS). */
  profileSyncIntervalMs?: number
  /** Write the router.json discovery file (default true for production). */
  discovery?: boolean
  rootDir?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Start the fully-composed production daemon: the router (startDaemon) wired to
 * wake-on-miss (wakeOrSpawn) and the supervise timer (superviseTick). DUAL-LISTEN
 * by default — a 0600 unix socket (local same-uid callers: notifier/telegram/CLI)
 * AND TCP loopback (real http MCP agent clients), both over one MCP handler — and
 * the router.json discovery file written for daemon-aware `iap send`. The bearer
 * layer (H8) engages only when a token is configured.
 */
export async function startConfiguredDaemon(opts: ConfiguredDaemonOptions = {}): Promise<DaemonHandle> {
  let superviseTickRunning = false
  const env = opts.env ?? process.env
  const cfg = loadLifecycleConfig(env)
  const bearerToken = opts.bearerToken ?? (env.IAPEER_BEARER_TOKEN?.trim() || undefined)
  const noteLiveTopic = makeNoteLiveTopic(cfg, env)
  const armEphemeralOnDelivered = makeArmEphemeralOnDelivered(cfg)
  const ephemeral = makeEphemeralRouteDeps(cfg, env)
  const composerQueue = makeComposerQueueRouteDeps(cfg, env)
  const continuityGate = makeContinuityGate(cfg, env)
  const noteInflight = makeNoteInflight(cfg)
  const stopCapabilityReloads = startCapabilityReloads(cfg, env)
  // Notice board (docs/19) — ONE instance shared by the mute-watch (raises) and the
  // fleet handler (serves /notices + the snapshot field). Constructed HERE, at the
  // composition point, because that sharing is the whole wiring.
  // Readiness marker compatibility (18.10): sessions already running when this core first starts were
  // launched without a ready marker — stamp them ONCE so delivery does not read the healthy fleet as
  // booting. Every later hosting writes its own marker at its ready-gate.
  try {
    const { backfillHostReadyOnce } = await import('../launch/ptyHost.ts')
    const stamped = await backfillHostReadyOnce(env)
    if (stamped) appendLifecycleEvent(cfg.eventLogDir, { ev: 'ready-backfill', count: stamped.length }, { env })
  } catch { /* best-effort */ }
  const board = new NoticeBoard({ logDir: cfg.eventLogDir, env })
  const refreshNotices = () => {
    try { projectNotifier(cfg,board) } catch { /* retain last confirmed snapshot; retry independently */ }
  }
  refreshNotices()
  const broker = new ApprovalBroker({ logDir: cfg.eventLogDir, env })
  // Boot-modal watch (fail-fast on an unrecognized boot dialog): tails lifecycle.log ev=boot-modal from
  // EVERY wake path (daemon, CLI send, notifier) → board notice + IAP to the host's operator peer
  // (alerts.json).
  const stopBootModalWatch = startBootModalWatch({
    suppress: peer => diagnosticBlocked(cfg,peer,Date.now(),env),
    eventLogDir: cfg.eventLogDir,
    env,
    board,
    routeDeps: {
      continuityGate,
      env,
      wake: makeWakeFn(cfg, env),
      ephemeral,
      noteLiveTopic,
      noteDelivered: identity => setLastDelivered(cfg, identity),
      noteInflight,
      isLaunchdManaged: (personality: string) => isLaunchdManaged(personality, env),
    },
  })
  const stopMuteWatch = startMuteWatch(cfg, board, {
    env,
    onFailure: d => {
      if (recordProviderFailure(cfg, d, env)) appendLifecycleEvent(cfg.eventLogDir, { ev: 'provider-refusal', identity: `${d.runtime}-${d.personality}`, error_type: d.errorType }, { env })
    },
    intervalMs: opts.muteWatchIntervalMs ?? DEFAULT_MUTEWATCH_INTERVAL_MS,
    // Same stance as the supervise tick's onError: a detector throw must be VISIBLE, not
    // swallowed into a silently-dead watch — the exact failure mode this feature exists to
    // end. Best-effort; a reporter must never fail the daemon.
    onError: (err: unknown) => {
      try {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'mutewatch-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
      } catch { /* best-effort */ }
    },
    // Limit-park (docs/19 §9): a limit event that STATES its reset parks the endpoint — the supervise
    // tick holds it from idle-reap and the limit-resume pass nudges it after the reset.
    onLimit: d => {
      const identity = `${d.runtime}-${d.personality}`
      if (sessionQuarantined(cfg, identity, d.sessionId)) return
      if (d.resetsAtMs === undefined) return
      const fresh = recordLimitPark(cfg, {
        workOrigin: workOriginAtLimit(cfg, identity, d.atMs, env, d.file),
        identity,
        personality: d.personality,
        runtime: d.runtime,
        resetsAtMs: d.resetsAtMs,
        eventAtMs: d.atMs,
        ...(d.file ? { file: d.file } : {}),
        ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        errorType: d.errorType,
        ...(readTopic(cfg, identity) ? { topic: readTopic(cfg, identity) } : {}),
      })
      if (fresh) appendLifecycleEvent(cfg.eventLogDir, { ev: 'limit-park', identity, resets: new Date(d.resetsAtMs).toISOString(), error_type: d.errorType }, { env })
    },
  })
  // Goal-watch (docs/19) — the SAME board and the same class as the mute-watch: a peer left
  // alive and green while the thing it was told to do quietly stopped. Separate detector
  // because the evidence is elsewhere (codex's goal store, not a transcript) and it is
  // codex-only; sharing the board is what makes it one owner-facing surface.
  const stopGoalWatch = startGoalWatch(cfg, board, {
    env,
    intervalMs: opts.goalWatchIntervalMs ?? DEFAULT_GOALWATCH_INTERVAL_MS,
    onError: (err: unknown) => {
      try {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'goalwatch-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
      } catch { /* best-effort */ }
    },
  })
  // Native Codex voice (docs/22): close iapeer-opened `/voice` sessions once the conversation is
  // idle, so an open realtime session never hangs on and burns the owner's limits.
  const stopVoiceSweep = startVoiceSweep(cfg, {
    env,
    ...(opts.voiceSweepIntervalMs !== undefined ? { intervalMs: opts.voiceSweepIntervalMs } : {}),
    onError: (err: unknown) => {
      try {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'voicesweep-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
      } catch { /* best-effort */ }
    },
  })
  // Turn-activity board + watch (docs/15 §Activity). Constructed HERE for the same reason as
  // the notice board: the watch WRITES it and the fleet handler READS it, and that sharing is
  // the whole wiring. Faster cadence than the notice watches (3 s vs 20 s) because a turn is a
  // short-lived fact — a 20 s sweep would miss whole turns. Affordable: the sweep stats only
  // files CHANGED since the last pass (measured on this host: ~2 ms across both runtime trees).
  const activity = new ActivityBoard()
  const stopTurnWatch = startTurnWatch(cfg, activity, {
    env,
    intervalMs: opts.turnWatchIntervalMs ?? DEFAULT_TURNWATCH_INTERVAL_MS,
    onError: (err: unknown) => {
      try {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'turnwatch-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
      } catch { /* best-effort */ }
    },
  })
  // Profile-sync (identity self-heal, continuous half) — the local peer-profile.json is
  // the SOURCE OF TRUTH and the registry only its projection; this sweep is what makes
  // that invariant operationally true (an owner's hand-edit of the source propagates
  // within a minute instead of waiting for someone to run a reindexing verb — the
  // 17.07.2026 routing-desync incident class). mtime-gated: steady state is stats only.
  const stopProfileSync = startProfileSync({
    env,
    intervalMs: opts.profileSyncIntervalMs ?? DEFAULT_PROFILE_SYNC_INTERVAL_MS,
    onHealed: r => {
      try {
        appendLifecycleEvent(
          cfg.eventLogDir,
          {
            ev: 'profile-reindex',
            ...(r.healed.length > 0 ? { healed: r.healed.join('; ').slice(0, 600) } : {}),
            ...(r.missing.length > 0 ? { missing: r.missing.join(', ').slice(0, 300) } : {}),
          },
          { env },
        )
      } catch { /* best-effort */ }
    },
    onError: (err: unknown) => {
      try {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'profilesync-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
      } catch { /* best-effort */ }
    },
  })
  const pendingReason = (identity: string) => composerQueue.hasPending?.(identity) ? 'composer' as const :
    broker.list().some(item => `${item.runtime}-${item.personality}` === identity) ? 'approval' as const : false
  const pending = (identity: string) => !!pendingReason(identity)
  const handle = await startDaemon({
    continuityGate,
    selfFresh: continuityHandler(cfg, env, pending),
    wake: makeWakeFn(cfg, env),
    // M2 arm-on-outbound (see makeArmEphemeralOnDelivered): ephemeral caller's ok
    // send ⇒ armed for the supervise quiet-reap. No-op for every other caller.
    onDelivered: armEphemeralOnDelivered,
    // M3 serial queue (see makeEphemeralRouteDeps): ephemeral TARGET ⇒ enqueue +
    // async drain. No-op for every other target.
    ephemeral,
    // Live-delivered topic → the target's .topic marker (see makeNoteLiveTopic):
    // the wake resolver's executor discriminator then compares against the topic
    // the session last WORKED ON, not the one it woke with.
    noteLiveTopic,
    // В7 — a confirmed live delivery floors the target's idle proxy (setLastDelivered), so a
    // just-delivered message is never reaped away before its turn record lands.
    noteDelivered: identity => setLastDelivered(cfg, identity),
    // OC07 — confirmed delivery to an agent endpoint → inflight ledger (redelivered if its session dies first).
    noteInflight,
    selectAgentRuntime: makeInboundRuntimeSelector(cfg, env),
    // Busy-human-composer queue: fast queued ack, async drain, fail all pending
    // on daemon close/update so a queued envelope is never silently lost.
    composerQueue,
    // H4 launchd-revive delivery retry (see RouteDeps.isLaunchdManaged): a MISS on a
    // launchd-managed target (the daemon can't wake it, but KeepAlive revives it) → retry-
    // resolve for a bounded window instead of failing in ~16ms — bridges a router restart.
    isLaunchdManaged: (personality: string) => isLaunchdManaged(personality, env),
    // Fleet-API (Ф0 iapeer-tray): the operator-client surface /fleet/v1/* — snapshot
    // (the same listPeers truth as `iapeer list`), SSE events (tail of the durable
    // logs), commands over the existing verb functions. Same listeners, same bearer
    // gate; advertised in router.json as fleet:1. Contract: docs/15-fleet-api.md.
    fleet: buildFleetHandler({ env, board, activity, broker }),
    supervise: {
      intervalMs: opts.superviseIntervalMs ?? DEFAULT_SUPERVISE_INTERVAL_MS,
      // idle-reap / zombie-sweep, THEN the eager fresh re-launch for any peer whose
      // session died carrying a .new-eager mark (owner /new; async, best-effort).
      // The DURABLE decision trace (which peer, what outcome, when, why) is emitted
      // INSIDE superviseTick (lifecycle/eventlog.ts → logs/iapeer/lifecycle.log), so
      // every reap is recorded regardless of entry point (this timer AND the heal-at-
      // wake superviseTick inside wakeOrSpawn). The outcomes array drives only the
      // eager relaunch here; the trace does not depend on consuming it.
      tick: async () => {
        // One pass at a time: the failover pass yields the event loop between tasks (so the MCP
        // listener stays responsive), which lets the 60 s timer fire mid-pass. An overlapping pass
        // would race the same durable custody; the next timer tick simply runs the next pass.
        if (superviseTickRunning) return
        superviseTickRunning = true
        try {
        expireAccountLimits(cfg, env)
        await processContinuities(cfg, env)
        await processFailovers(cfg, env, { env, continuityGate, wake: makeWakeFn(cfg, env), noteInflight, noteLiveTopic, ephemeral,
          noteDelivered: identity => setLastDelivered(cfg, identity) }, board)
        await processAcceptance({ suppress:(peer,since)=>diagnosticBlocked(cfg,peer,since,env), runDir: cfg.supervisorRunDir ?? join(cfg.stateDir, '..', 'supervisor'), logDir: cfg.eventLogDir, env, board,
          routeDeps: { env, continuityGate, wake: makeWakeFn(cfg, env), noteInflight } })
        const outcomes = await assessmentPass(cfg, env, pendingReason)
        await processEagerRelaunches(cfg, outcomes, { env })
        // Orphaned-eager fallback: a .new-eager whose session died WITHOUT a .session
        // on disk is invisible to superviseTick — relaunch it fresh here (H4-guarded;
        // live incident 03.07: a self-fresh peer lay down until the owner attached).
        await processOrphanEagerMarks(cfg, { env })
        // M3 drain scan — ONE mechanism for the whole serial-queue loop: feeds the
        // next task right after a reaped-ephemeral (same tick), drains on daemon
        // start (durable queue), and RETRIES a failed wake (the item stayed at the
        // head). Identities without a queue or with a live session are no-ops.
        await drainAllEphemeralQueues(cfg, { env })
        // OC07 — acknowledged-but-unanswered inbound of a dead session: redeliver or tell the sender.
        await processInflight(cfg, env, {
          env,
          continuityGate,
          wake: makeWakeFn(cfg, env),
          ephemeral,
          noteLiveTopic,
          noteDelivered: identity => setLastDelivered(cfg, identity),
          noteInflight,
          isLaunchdManaged: (personality: string) => isLaunchdManaged(personality, env),
        })
        // Limit-resume (docs/19 §9): a peer stopped by a model limit continues after the reset.
        await processLimitResumes(cfg, env, {
          env,
          continuityGate,
          wake: makeWakeFn(cfg, env),
          ephemeral,
          noteLiveTopic,
          noteDelivered: identity => setLastDelivered(cfg, identity),
          noteInflight,
          isLaunchdManaged: (personality: string) => isLaunchdManaged(personality, env),
        }, { justReaped: new Set(outcomes.filter(o => o.action.startsWith('reaped')).map(o => o.identity)) })
        } finally { superviseTickRunning = false }
      },
      // Surface a supervise-tick throw that the daemon timer would otherwise SWALLOW (the class that
      // hid a stuck reaper for hours): record ev=supervise-error in lifecycle.log, flattened to one
      // logfmt line. Best-effort — a reporter must never fail the daemon.
      onError: (err: unknown) => {
        try {
          const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
          appendLifecycleEvent(cfg.eventLogDir, { ev: 'supervise-error', error: detail.replace(/\s+/g, ' ').slice(0, 600) }, { env })
        } catch { /* best-effort */ }
      },
    },
    bearerToken,
    port: opts.port ?? DEFAULT_DAEMON_PORT,
    host: opts.host ?? '127.0.0.1',
    socketPath: opts.socketPath ?? defaultDaemonSocketPath({ env, rootDir: opts.rootDir }),
    // Ф-#8a per-delivery outcome log → delivery.log NEXT TO lifecycle.log, routed
    // through the SAME lifecycle cfg (NOT re-resolved from env) so a sandboxed cfg
    // sandboxes this log too.
    deliveryLogDir: cfg.eventLogDir,
    discovery: opts.discovery ?? true,
    env,
    rootDir: opts.rootDir,
  })
  // The mute-watch timer is OURS, not startDaemon's — so its teardown must hang off the
  // handle we return, or a closed daemon would leave a live timer sweeping the disk (and
  // every test that starts a daemon would hang on exit).
  const projectionTimer=setInterval(refreshNotices,5000)
  void sweepInline(env)
  const inlineTimer = setInterval(() => void sweepInline(env), 3600000)
  return { ...handle, close: async () => { clearInterval(inlineTimer); clearInterval(projectionTimer); stopCapabilityReloads(); stopBootModalWatch(); stopMuteWatch(); stopGoalWatch(); stopVoiceSweep(); stopTurnWatch(); stopProfileSync(); await handle.close() } }
}

// ─────────────────────────────────────────────────────────────────────────────
// The daemon's OWN launchd plist (com.agfpd.iapeer) — distinct from peer plists
// ─────────────────────────────────────────────────────────────────────────────

export function daemonPlistPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(launchAgentsDir(env), `${DAEMON_PLIST_LABEL}.plist`)
}

export interface InstallDaemonPlistOptions {
  /** How to launch the daemon (default [bun, main.ts]). */
  programArgv?: string[]
  /** TCP port baked into the plist env (default DEFAULT_DAEMON_PORT). */
  port?: number
  /** H8 bearer token baked into the plist env (only when provided). */
  bearerToken?: string
  /** PATH for the launchd minimal env. */
  path?: string
  workingDirectory?: string
  env?: NodeJS.ProcessEnv
  throttleIntervalSecs?: number
}

/** Build the daemon's launchd plist spec (PURE — render/lint-testable). */
export function buildDaemonPlistSpec(opts: InstallDaemonPlistOptions = {}): LaunchdPlistSpec {
  const env = opts.env ?? process.env
  const home = env.HOME?.trim() || homedir()
  const defaultPath = `${home}/.bun/bin:${home}/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin`
  const logDir = pluginLogsDir('iapeer', { env })
  const environment: Record<string, string> = {
    PATH: opts.path ?? env.PATH ?? defaultPath,
    IAPEER_PORT: String(opts.port ?? DEFAULT_DAEMON_PORT),
  }
  if (opts.bearerToken) environment.IAPEER_BEARER_TOKEN = opts.bearerToken
  // Propagate the FULL set of non-default path overrides so the launchd-held daemon
  // reads the SAME tree the rest of the fleet uses (audit #26: a sandbox daemon that
  // carried only IAPEER_ROOT would scan the wrong tmux socket dir and key its H4
  // launchd-guard on the wrong LaunchAgents dir — the routing + fleet-guard surfaces).
  for (const key of ['IAPEER_ROOT', 'IAPEER_SOCK_DIR', 'IAPEER_LAUNCHAGENTS_DIR'] as const) {
    if (env[key]?.trim()) environment[key] = env[key]!.trim()
  }
  return {
    label: DAEMON_PLIST_LABEL,
    // Ф-F: run the INSTALLED binary (`iapeer daemon`), NOT `bun <src>/daemon/main.ts`
    // — this is the decoupling of prod from the mutable src tree. opts.programArgv
    // overrides for tests / a non-default layout.
    programArguments: opts.programArgv ?? [iapeerBinPath(env), 'daemon'],
    workingDirectory: opts.workingDirectory ?? home, // daemon is cwd-agnostic (per-request identity)
    environment,
    stdoutPath: join(logDir, 'daemon-stdout.log'),
    stderrPath: join(logDir, 'daemon-stderr.log'),
    throttleIntervalSecs: opts.throttleIntervalSecs,
  }
}

export interface InstallDaemonPlistResult {
  /** The plist path (always returned, written or not). */
  path: string
  /** false when the on-disk plist already matched byte-for-byte → NO write was
   *  done. The deploy path calls this on EVERY `iapeer update`; a byte-identical
   *  rewrite serves nothing (the daemon never re-reads the file — launchd holds
   *  its loaded definition; a changed file takes effect only on an explicit
   *  bootout+bootstrap) yet each write into ~/Library/LaunchAgents trips macOS
   *  Background Task Management → a "background activity" notification to the
   *  owner on every deploy. Skipping the no-op write suppresses that noise. */
  changed: boolean
}

/**
 * Generate + install the daemon's always-on launchd plist at
 * ~/Library/LaunchAgents/com.agfpd.iapeer.plist (or IAPEER_LAUNCHAGENTS_DIR),
 * returning {path, changed}. Writes the FILE only — does NOT bootstrap it (load
 * is a deliberate operator step). IDEMPOTENT BY CONTENT: writes only when the
 * rendered plist differs from what is already on disk (an unconditional rewrite
 * on every deploy spams the owner's Background Task Management notification for
 * zero benefit). Collision guard: refuses to
 * overwrite an existing com.agfpd.iapeer.plist that is not foundation-owned
 * (lacks the sentinel) — the same ownership proof the peer-plist installer uses.
 * com.agfpd.* is the foundation-exclusive daemon namespace, so this never
 * touches the com.iapeer.* persistent-peer fleet.
 */
/** The EnvironmentVariables.PATH value of a rendered plist (XML-unescaped), or undefined. */
export function plistEnvPath(xml: string): string | undefined {
  const m = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)
  const v = m ? /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(m[1]!) : null
  if (!v) return undefined
  return v[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

export function installDaemonPlist(opts: InstallDaemonPlistOptions = {}): InstallDaemonPlistResult {
  const env = opts.env ?? process.env
  const path = daemonPlistPath(env)
  if (existsSync(path) && !isFoundationOwnedPlist(path)) {
    throw new IapError(
      `refusing to overwrite ${path}: ${DAEMON_PLIST_LABEL} exists but is not foundation-managed ` +
        `(no ownership sentinel) — another manager owns it`,
    )
  }
  // PATH STABILITY: buildDaemonPlistSpec defaults PATH to the INVOKING process's env.PATH, so every
  // `iapeer update` run from a different shell rewrote the plist (a BTM notification each time, and a
  // daemon PATH that silently followed whoever deployed last). The first install fixes the PATH; later
  // installs keep the one on disk unless a caller passes `path` explicitly.
  let keepPath: string | undefined
  if (opts.path === undefined) {
    try {
      keepPath = plistEnvPath(readFileSync(path, 'utf8'))
    } catch {
      keepPath = undefined
    }
  }
  const rendered = renderLaunchdPlist(buildDaemonPlistSpec(keepPath !== undefined ? { ...opts, path: keepPath } : opts))
  mkdirSync(launchAgentsDir(env), { recursive: true })
  mkdirSync(pluginLogsDir('iapeer', { env }), { recursive: true, mode: 0o700 })
  // Write-if-changed: a byte-identical rewrite is a pure no-op for the daemon but
  // trips the owner's BTM notification — skip it (see InstallDaemonPlistResult).
  let existing: string | null = null
  try {
    existing = readFileSync(path, 'utf8')
  } catch {
    existing = null
  }
  if (existing === rendered) return { path, changed: false }
  writeFileSync(path, rendered, { mode: 0o644 })
  return { path, changed: true }
}

export interface DaemonStartResult {
  /** 'would-start' = dryRun report; otherwise the bootstrap outcome. */
  state: BootstrapState | 'would-start'
  /** Socket health after a (non-sandbox) bootstrap; undefined when not probed. */
  healthy?: boolean
  detail?: string
}

/**
 * `iapeer onboard`'s first, non-disableable step: ensure the foundation daemon is up.
 * Writes the plist if missing (idempotent write-if-changed — defensive when onboard
 * runs on a host where the plist is absent), idempotently bootstraps it (no-op when
 * already loaded — NOT a restart), then health-checks the socket. dryRun reports the
 * intent without touching launchctl. Sandbox-safe: bootstrapDaemon + waitForDaemonHealthy
 * both short-circuit under IAPEER_TEST_SANDBOX, so this never loads a real job in tests.
 */
export async function ensureDaemonStarted(
  opts: { env?: NodeJS.ProcessEnv; dryRun?: boolean } = {},
): Promise<DaemonStartResult> {
  const env = opts.env ?? process.env
  if (opts.dryRun) {
    return {
      state: 'would-start',
      detail: 'install plist if missing + launchctl bootstrap com.agfpd.iapeer (idempotent) + health-check',
    }
  }
  installDaemonPlist({ env })
  const b = bootstrapDaemon(env)
  if (b.state === 'failed') return { state: 'failed', detail: b.detail }
  if (b.state === 'skipped-sandbox') return { state: 'skipped-sandbox', detail: b.detail }
  const h = await waitForDaemonHealthy({ env })
  return { state: b.state, healthy: h.healthy, detail: h.healthy ? undefined : h.detail }
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI — launchd-held process / foreground acceptance entrypoint
// ─────────────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const arg = process.argv[2]
  if (arg === '--print-plist') {
    process.stdout.write(renderLaunchdPlist(buildDaemonPlistSpec()))
    process.exit(0)
  } else if (arg === '--install-plist') {
    const { path: p, changed } = installDaemonPlist()
    process.stdout.write(
      `daemon plist ${changed ? 'written' : 'unchanged'}: ${p}\n` +
        `NOT loaded. \`iapeer onboard\` starts it (idempotent); or manually: launchctl bootstrap gui/$(id -u) ${p}\n`,
    )
    process.exit(0)
  } else {
    const env = process.env
    const handle = await startConfiguredDaemon({
      port: parseDaemonPort(env.IAPEER_PORT),
      socketPath: env.IAPEER_DAEMON_SOCKET?.trim() || undefined,
      env,
    })
    process.stderr.write(`[iapeer-daemon] READY tcp=${handle.url} sock=${handle.socketPath}\n`)
    const shutdown = () => {
      void handle.close().then(() => process.exit(0))
    }
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
    // В5 — a NON-signal crash (an unhandledRejection, or any uncaught error) would otherwise kill the
    // daemon WITHOUT running handle.close() → failAll, so in-memory composer-queued messages (the sender
    // already got queued:true) would vanish SILENTLY — the forbidden loss class. Run failAll on these
    // paths too so senders are notified, then exit(1) so launchd KeepAlive respawns a clean daemon. A
    // bounded timeout guarantees the exit even if close() hangs. (Hard SIGKILL/OOM cannot be caught — a
    // durable on-disk composer queue would be needed for that, a deliberate follow-up.)
    let crashing = false
    const crashExit = (kind: string) => (errObj: unknown) => {
      if (crashing) return
      crashing = true
      const detail = errObj instanceof Error ? (errObj.stack ?? errObj.message) : String(errObj)
      process.stderr.write(`[iapeer-daemon] ${kind} — failing pending queued deliveries then exiting: ${detail}\n`)
      const done = (): never => process.exit(1)
      const t = setTimeout(done, 3000)
      if (typeof t.unref === 'function') t.unref()
      void handle.close().then(done, done)
    }
    process.on('uncaughtException', crashExit('uncaughtException'))
    process.on('unhandledRejection', crashExit('unhandledRejection'))
    await new Promise(() => {}) // launchd KeepAlive holds this process; block forever
  }
}

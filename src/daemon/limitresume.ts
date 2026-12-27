import { readSessionSlices } from './sessionfiles.ts'
import { readAcceptance } from '../launch/acceptanceStore.ts'
import { selectedDialog } from '../dialog/selection.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import { readCodexTurn } from '../launch/codexTurn.ts'
import { join } from 'node:path'
// Limit-resume — the NUDGE half of the limit-park contract (lifecycle/limitpark.ts, docs/19 §9).
//
// Invariant: a peer stopped by an exhausted model limit mid-task continues by itself after the
// stated reset — no human. Run after every supervise tick: for each park whose reset + grace has
// passed, either the session already progressed (the runtime's own continuation fired, or a later
// message got a real reply) → the park is dropped; or it did not → the core delivers ONE
// continuation message through the normal route. Wake-on-miss resumes a reaped session (an idle
// reap is resume-eligible), so the same message serves a held-alive and a reaped session.
//
// Sender = the core's system identity (identity/systemCaller): registry-independent, and never the
// target — the target may well be the peer named `iapeer` itself (it was, on 18.10.2026).

import type { LifecycleConfig } from '../lifecycle/index.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import {
  LIMIT_MAX_NUDGE_ATTEMPTS,
  LIMIT_RESUME_GRACE_MS,
  LIMIT_RETRY_BACKOFF_MS,
  clearLimitPark,
  listLimitParks,
  parkProgressed,
  updateLimitPark,
  type LimitPark,
} from '../lifecycle/limitpark.ts'
import { systemCaller } from '../identity/index.ts'
import { routeSend, type RouteDeps } from '../transport/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { workOriginAtLimit, workOriginStillValid } from '../lifecycle/workOrigin.ts'
import { sessionQuarantined } from '../lifecycle/failover.ts'
import { accountLimitActive } from '../lifecycle/accountlimit.ts'


// A native monitor that crossed the boundary *before* a quota refusal is still
// a diagnostic, not unfinished work. Require the exact last native user input
// AND the authenticated receipt: quoting a tag or reusing its topic is not proof.
export function diagnosticRefusal(cfg: LifecycleConfig, p: LimitPark): boolean {
  if (p.runtime !== 'codex' || !p.file) return false
  const lines = readSessionSlices(p.file, 2 * 1024 * 1024)?.tail.split('\n') ?? []
  for (const line of lines.reverse()) {
    let row
    try { row=JSON.parse(line) } catch { continue }
    if (row.type !== 'response_item' || row.payload?.type !== 'message' || row.payload.role !== 'user') continue
    const text = row.payload.content?.length === 1 && row.payload.content[0]?.text
    if (typeof text !== 'string' || !(Date.parse(row.timestamp) <= p.eventAtMs)) return false
    const id = /\[iapeer deliveryId=([0-9a-f-]{36})\]$/.exec(text.trim())?.[1]
    if (!id) return false
    const runDir = cfg.supervisorRunDir ?? join(cfg.stateDir,'..','supervisor')
    const r = readAcceptance(runDir, id)
    if (!r || r.identity !== p.identity || r.message.trim() !== text.trim() ||
        !['notifier.monitor', 'notifier.lost_digest'].includes(r.deliveryOrigin?.origin ?? '')) return false
    if (!r.snapshot?.dialog) return selectedDialog({}, p.identity, runDir) === undefined
    if (r.snapshot.dialog.identity !== p.identity || r.status !== 'delivered' || r.resolution) return false
    const pin = codexReceiptBaseline(r.home, r.cwd, r.message, r.snapshot, undefined, runDir).session()
    if (!pin?.ref || pin.path !== p.file || pin.ref.rolloutId !== p.sessionId) return false
    const turn = readCodexTurn(r.codexInput ?? pin.ref, pin.offset, r.message, undefined, undefined, pin.dialog)
    return !!turn && turn.terminalAtMs === p.eventAtMs
  }
  return false
}

export function limitResumeMessage(p: LimitPark): string {
  return (
    `[iapeer] Your model limit (${p.errorType ?? 'rate limit'}) has reset — it lifted at ${new Date(p.resetsAtMs).toISOString()}. ` +
    `Your previous turn was stopped by that limit at ${new Date(p.eventAtMs).toISOString()} and nothing has continued it since. ` +
    `Resume the interrupted work from where it stopped (re-check its state first). ` +
    `If that work is already finished, no reply is needed — this notice comes from the iapeer core, not a peer.`
  )
}

export interface LimitResumeSeam {
  send?: typeof routeSend
  progressed?: (p: LimitPark) => boolean
  now?: () => number
  /** Identities the SAME supervise tick just idle-reaped: their teardown is asynchronous, so a send now
   *  would hit the dying socket. Skipped (no attempt counted); the next tick wakes them by delivery. */
  justReaped?: ReadonlySet<string>
}

export async function processLimitResumes(
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv,
  routeDeps: RouteDeps,
  seam: LimitResumeSeam = {},
): Promise<void> {
  const now = (seam.now ?? Date.now)()
  const send = seam.send ?? routeSend
  const progressed = seam.progressed ?? parkProgressed
  const log = (fields: Record<string, string | number | undefined>): void => {
    try {
      appendLifecycleEvent(cfg.eventLogDir, { ev: 'limit-resume', ...fields }, { env })
    } catch {
      /* best-effort */
    }
  }
  for (const p of listLimitParks(cfg)) {
    let pinGuard: (() => boolean) | undefined
    if (p.runtime === 'codex') {
      const selected = selectedDialog(env, p.identity, cfg.supervisorRunDir)
      if (selected === null) continue // broken ownership proof; do not wake an arbitrary session
      if (selected && (selected.threadId !== p.sessionId || selected.path !== p.file)) {
        clearLimitPark(cfg, p.identity)
        log({ identity: p.identity, outcome: 'skipped-root-changed' })
        continue
      }
      if (selected && !selected.fileKey) continue // same pathname, but no longer a verified file
      if (selected) {
        // A /new, retirement or routing race can occur while the router is
        // awaiting a lock or confirming the composer. Recheck *on the
        // connected socket*, not just at sweep time. A retired parent may
        // continue only by exact resume of the very same inode.
        pinGuard = () => {
          const now = selectedDialog(env,p.identity,cfg.supervisorRunDir)
          return !!now && now.to == null && now.path === selected.path && now.threadId === selected.threadId &&
            now.fileKey === selected.fileKey && (selected.to != null || now.epoch === selected.epoch) &&
            (routeDeps.notifierGuard?.() ?? true)
        }
      }
    }
    if (diagnosticRefusal(cfg,p)) {
      clearLimitPark(cfg,p.identity)
      log({identity:p.identity,outcome:'diagnostic-audit-only'})
      continue
    }
    if (sessionQuarantined(cfg, p.identity, p.sessionId)) {
      clearLimitPark(cfg, p.identity)
      log({ identity: p.identity, outcome: 'skipped-failover' })
      continue
    }
    if (now < p.resetsAtMs + LIMIT_RESUME_GRACE_MS) continue
    if (p.lastAttemptMs && now - p.lastAttemptMs < LIMIT_RETRY_BACKOFF_MS) continue
    const peer = findPeer(readPeersIndex({ env }), p.personality)
    if (!peer) {
      clearLimitPark(cfg, p.identity)
      log({ identity: p.identity, outcome: 'dropped', err: 'peer no longer registered' })
      continue
    }
    // An owner's early reset can leave this endpoint's old deadline behind the
    // account's newer limit. Wait without spending an attempt or waking a session.
    if (accountLimitActive(cfg, peer.cwd, p.runtime, now, env)) continue
    // A fast native refusal can be observed before the delivery handshake finishes writing its
    // receipt. Recover that proof now; its ACCEPTANCE time must still precede this limit event.
    if (p.runtime !== peer.runtime && !p.workOrigin) {
      const origin = workOriginAtLimit(cfg, p.identity, p.eventAtMs, env, p.file)
      if (origin) {
        p.workOrigin = origin
        updateLimitPark(cfg, p)
      }
    }
    if (p.runtime !== peer.runtime && !workOriginStillValid(cfg, p.workOrigin, p.identity, p.eventAtMs, env)) {
      // Do not transplant another runtime's work. Tell the working personality what was skipped,
      // without instructing it to resume that work or contact a human.
      let notified = 'false'
      try {
        const n = await send(systemCaller(), { personality: p.personality,
          message: `[iapeer] Automatic continuation of ${p.identity} was skipped: it is not the current default and has no valid unfinished explicitly addressed work provenance. Its limit event was ${new Date(p.eventAtMs).toISOString()}. The old work may need review; this status notice does not request a reply or a message to the owner.`,
          topic: 'limit-resume-skipped' }, { ...routeDeps, env, coreNotice: true })
        notified = String(n.ok)
      } catch { /* logged below; never wake the unverified endpoint */ }
      const attempts = (p.attempts ?? 0) + 1
      if (notified === 'true' || attempts >= LIMIT_MAX_NUDGE_ATTEMPTS) clearLimitPark(cfg, p.identity)
      else updateLimitPark(cfg, { ...p, attempts, lastAttemptMs: now })
      log({ identity: p.identity, outcome: 'skipped-nondefault', default_runtime: peer.runtime, notified, attempts })
      continue
    }
    if (seam.justReaped?.has(p.identity)) continue
    let moved = false
    try {
      moved = progressed(p)
    } catch {
      moved = false
    }
    if (moved) {
      clearLimitPark(cfg, p.identity)
      log({ identity: p.identity, outcome: 'progressed', resets: new Date(p.resetsAtMs).toISOString() })
      continue
    }
    let reason: string
    try {
      // Topic = the stopped session's own thread (captured at park time), so the topic set still
      // follows the work; the RESUME itself rides the explicit continue-work intent, not the topic.
      const topic = p.topic || 'limit-resume'
      // This continues the CURRENT job, including an ephemeral worker's interrupted job; it is not
      // a new FIFO task. Re-enqueueing would fresh-wake a nudge alone and lose the assigned work.
      const r = await send(systemCaller(), { personality: p.personality, runtime: p.runtime, message: limitResumeMessage(p), topic }, {
        ...routeDeps, env, ephemeral: undefined, wakeContinueWork: true,
        ...(pinGuard ? {notifierGuard:pinGuard,composerQueue:undefined} : {}),
      })
      if (r.ok) {
        clearLimitPark(cfg, p.identity)
        log({ identity: p.identity, outcome: 'nudged', woke: String(r.value.woke), resets: new Date(p.resetsAtMs).toISOString() })
        continue
      }
      reason = r.error.message
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    }
    const attempts = (p.attempts ?? 0) + 1
    // A deliberate operator halt (stopped) is not a transient — never fight it.
    const permanent = /\bstopped\b|not in the iapeer peers index/.test(reason)
    if (permanent || attempts >= LIMIT_MAX_NUDGE_ATTEMPTS) {
      clearLimitPark(cfg, p.identity)
      log({ identity: p.identity, outcome: permanent ? 'dropped' : 'gave-up', attempts, err: reason.slice(0, 300) })
    } else {
      updateLimitPark(cfg, { ...p, attempts, lastAttemptMs: now })
      log({ identity: p.identity, outcome: 'retry', attempts, err: reason.slice(0, 300) })
    }
  }
}

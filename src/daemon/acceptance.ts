// Reconcile an uncertain native submit. This module never sends input to the original receiver.
import { deliveryOriginFields } from '../core/deliveryOrigin.ts'
import { retainLegacyReceipt } from '../dialog/migration.ts'
import { rmSync } from 'node:fs'
import { listAcceptance, readAcceptance, writeAcceptance, acceptancePath, readResolutionNotice, writeResolutionNotice, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import type { LifecycleConfig } from '../lifecycle/index.ts'
import { listInflightIdentities, readInflight } from '../lifecycle/inflight.ts'
import { listFailoverTasks } from '../lifecycle/failover.ts'
import { pidStartToken } from '../supervisor/paths.ts'
import { decodeEnvelope } from '../codec/index.ts'
import { isContinuationInput } from '../codec/continuation.ts'
import { systemCaller } from '../identity/index.ts'
import { routeSend, type RouteDeps } from '../transport/index.ts'
import { readAlertTarget } from './bootalert.ts'
import { appendDeliveryEvent } from './deliverylog.ts'
import { deliveryLanded } from '../transport/index.ts'
import type { NoticeBoard } from './notices.ts'
import { claudeNotLanded } from './notLanded.ts'

export const ACCEPTANCE_ALERT_AFTER_MS = 120_000
const DEAD_DRAIN_MS = 5000
const FINAL_KEEP_MS = 7 * 24 * 60 * 60_000
function iapOrigin(message: string) {
  if (isContinuationInput(message)) return undefined
  const at = message.indexOf('<iap ')
  if (at < 0) return undefined
  try { return decodeEnvelope(message.slice(at)) } catch { return undefined }
}
function alive(pid: number, token: string | null): boolean {
  // Permission or transient probe errors are not proof of death.
  try { process.kill(pid, 0) } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
  return token === null || (pidStartToken(pid) ?? token) === token
}
export function acceptanceEvent(r: AcceptanceRecord): string {
  return JSON.stringify({ event: 'delivery-acceptance', deliveryId: r.id, outcome: r.status,
    recipient: r.identity, reason: r.resolution?.reason ?? r.reason,
    // Positive non-delivery proof (notLanded.ts): the sender may resend; nothing was received.
    ...(r.status === 'failed' && r.reason?.startsWith('not-landed') ? { notLanded: true, resendSafe: true } : {}),
    originalEnvelope: r.message,
    ...(r.resolution ? { operatorResolved: true, resolution: r.resolution } : {}) })
}
function noticePayload(r: AcceptanceRecord, runDir: string): { message: string; attachments?: string[] } {
  const message = acceptanceEvent(r)
  if (message.length <= 15000) return { message }
  const event = JSON.parse(message)
  delete event.originalEnvelope
  event.originalEnvelopeFile = acceptancePath(runDir, r.id)
  return { message: JSON.stringify(event), attachments: [event.originalEnvelopeFile] }
}
export interface AcceptanceOptions {
  cfg?: LifecycleConfig
  suppress?: (personality:string, since:number)=>boolean
  runDir: string
  logDir: string
  env: NodeJS.ProcessEnv
  routeDeps: RouteDeps
  board?: NoticeBoard
  now?: number
  send?: typeof routeSend
  processAlive?: typeof alive
  /** Positive non-delivery proof for an unproven Claude paste (tests inject). */
  notLanded?: (r: AcceptanceRecord, runDir: string) => Promise<string | null>
}
let running = false
export async function processAcceptance(opts: AcceptanceOptions): Promise<void> {
  // The daemon tick may overlap while an operator notification wakes a slow peer.
  if (running) return
  running = true
  try { await reconcile(opts) } finally { running = false }
}
async function reconcile(opts: AcceptanceOptions): Promise<void> {
  const now = opts.now ?? Date.now(), isAlive = opts.processAlive ?? alive, send = opts.send ?? routeSend
  // The first tick after prolonged downtime may run GC before the inflight sweep.
  // Read active references once per pass, only if there is an expired receipt.
  let retained: Set<string> | null | undefined
  const collect = (r: AcceptanceRecord) => {
    if (!(now - r.updatedAt > FINAL_KEEP_MS)) return
    if (opts.cfg && retained === undefined) {
      const ids = new Set<string>()
      const retain = (input: { nativeDeliveryId?: string; pendingDeliveryId?: string }) => {
        if (input.nativeDeliveryId) ids.add(input.nativeDeliveryId)
        if (input.pendingDeliveryId) ids.add(input.pendingDeliveryId)
      }
      try {
        for (const identity of listInflightIdentities(opts.cfg.stateDir)) {
          for (const e of readInflight(opts.cfg.stateDir, identity)) retain(e)
        }
        for (const task of listFailoverTasks(opts.cfg)) retain(task)
        retained = ids
      } catch { retained = null } // unreadable custody: skip GC, not reconciliation
    }
    if (retained === null || retained?.has(r.id)) return
    if (opts.cfg && retainLegacyReceipt(opts.cfg,r)) return
    rmSync(acceptancePath(opts.runDir, r.id), { force: true })
  }
  for (const r of listAcceptance(opts.runDir)) {
    const runtime = r.identity.startsWith('claude-') ? 'claude' : 'codex'
    const personality = r.identity.slice(runtime.length + 1)
    if (r.resolution) {
      if (r.deliveryOrigin) continue
      // Closure releases the caller's downstream custody too, but never the operator channel.
      // This checkpoint is separate from both the immutable decision and mutable native notices.
      const from = iapOrigin(r.message)
      if (!from || from.fromRuntime === 'core' || opts.suppress?.(from.fromPersonality,r.createdAt)) continue
      const notice = readResolutionNotice(opts.runDir, r.id)
      if (notice?.status === 'sent') continue
      if (notice?.status === 'sending') {
        opts.board?.raise({ personality, runtime, kind: 'delivery-acceptance', audience: 'operator', eventAtMs: r.resolution.at,
          errorType: `resolution-notification-uncertain:${r.id}`, content: acceptanceEvent(r) })
        continue
      }
      writeResolutionNotice(opts.runDir, r.id, { status: 'sending', at: now })
      try {
        const result = await send(systemCaller(), { personality: from.fromPersonality, runtime: from.fromRuntime,
          topic: 'delivery-acceptance', ...noticePayload(r, opts.runDir) }, { ...opts.routeDeps, env: opts.env, deliveryOrigin: undefined, coreNotice: true })
        writeResolutionNotice(opts.runDir, r.id, result.ok ? { status: 'sent', at: now } : undefined)
      } catch { /* keep the ambiguous claim; the owner board exposes it next tick */ }
      continue
    }
    if (r.status === 'rejected' || (r.status === 'delivered' && !r.managed)) {
      collect(r)
      continue
    }
    if (r.status === 'prepared' || r.status === 'sending') {
      if ((r.status === 'prepared' || now - r.createdAt < ACCEPTANCE_ALERT_AFTER_MS)
        && isAlive(r.writerPid, r.writerToken)) continue
      // listAcceptance took a snapshot BEFORE this liveness check. A CLI
      // writer can finish and exit in between. Never overwrite its later
      // checkpoint or notify from a stale one; the next pass owns changes.
      const current = readAcceptance(opts.runDir, r.id)
      if (!current || current.resolution || current.status !== r.status ||
        current.writerPid !== r.writerPid || current.writerToken !== r.writerToken ||
        current.updatedAt !== r.updatedAt || current.createdAt !== r.createdAt) continue
    }
    const previous = r.status
    const previousDeadSince = r.deadSince
    if (!['delivered', 'failed'].includes(r.status)) {
      const receipt = runtime === 'claude' ? {
        landed: () => deliveryLanded({ runtime, personality, cwd: r.cwd, ts: r.createdAt, rendered: r.message }, { ...opts.env, HOME: r.home }),
      } : codexReceiptBaseline(r.home, r.cwd, r.message, r.snapshot, undefined, opts.runDir)
      r.managed = true
      if (receipt.landed()) {
        r.status = 'delivered'; r.reason = 'native user-input receipt'
        const binding = 'binding' in receipt && receipt.binding()
        if (binding) r.codexInput = binding
      } else if (r.status === 'prepared') { r.status = 'failed'; r.reason = 'writer died before paste boundary' }
      else {
        const allNativeDead = r.embeddedNative === true && !!r.nativeProcesses?.length && r.nativeProcesses.every(p => !isAlive(p.pid, p.token))
        if (allNativeDead) r.deadSince ??= now
        else r.deadSince = undefined
        // Native TurnStart/SteeredUserInput allow background persistence. Process death
        // can destroy evidence of work already started; empty files NEVER prove refusal.
        // A CLI writer can exit seconds before native persistence. Its death
        // transfers custody, not evidence of receiver death.
        if (runtime === 'codex' && r.status === 'sending') r.status = 'pending'
        if (now - r.createdAt >= ACCEPTANCE_ALERT_AFTER_MS || r.status === 'sending'
          || (allNativeDead && now - (r.deadSince ?? now) >= DEAD_DRAIN_MS)) {
          // Unproven is not lost — unless non-delivery is POSITIVELY proven (Claude only): then the
          // sender is told it may resend instead of being left without a channel. Re-evaluated on
          // every pass while unresolved, so a receiver that goes idle later still settles it.
          const notLanded = runtime === 'claude' && now - r.createdAt >= ACCEPTANCE_ALERT_AFTER_MS
            ? await (opts.notLanded ?? claudeNotLanded)(r, opts.runDir).catch(() => null) : null
          if (notLanded) { r.status = 'failed'; r.reason = notLanded }
          else { r.status = 'unresolved'; r.reason = 'native acceptance cannot be proved or excluded; do not replay' }
        }
      }
      if (r.status !== previous) {
        r.callerNotice = undefined; r.operatorNotice = undefined; r.lastAlertAt = undefined
        r.updatedAt = now; writeAcceptance(opts.runDir, r)
        appendDeliveryEvent(opts.logDir, { ev: 'delivery-acceptance', id: r.id, to: r.identity, outcome: r.status, ...deliveryOriginFields(r.deliveryOrigin) })
      } else if (r.deadSince !== previousDeadSince) writeAcceptance(opts.runDir, r)
    }
    if (r.status === 'pending') continue
    const unresolved = r.status === 'unresolved'
    if (unresolved || r.status === 'failed') {
      opts.board?.raise({ personality, runtime, kind: 'delivery-acceptance', audience: 'operator',
        eventAtMs: r.updatedAt,
        errorType: `${r.status}:${r.id}`, summary: `${r.status} delivery ${r.id} to ${r.identity}`, content: acceptanceEvent(r) })
    }
    // Service receipts are reconciled on the original ID, never by waking a relay.
    if (r.deliveryOrigin) continue
    const from = iapOrigin(r.message)
    const notify = async (slot: 'callerNotice' | 'operatorNotice', target: { peer: string; runtime?: string }) => {
      if (readAcceptance(opts.runDir, r.id)?.resolution) return
      if (r[slot] === 'sent' || r[slot] === 'audit') return
      if (opts.suppress?.(target.peer,r.createdAt)) {
        r[slot]='audit'
        writeAcceptance(opts.runDir,r)
        return
      }
      // Claim BEFORE sending. A restart in this boundary is visible unresolved notification custody,
      // never a blind repeated fallback task. The original receiver is never replayed.
      if (r[slot] === 'sending') {
        opts.board?.raise({ personality, runtime, kind: 'delivery-acceptance', audience: 'operator',
          eventAtMs: r.updatedAt,
          errorType: `notification-uncertain:${r.id}:${slot}`, content: acceptanceEvent(r) })
        return
      }
      r[slot] = 'sending'; writeAcceptance(opts.runDir, r)
      try {
        const result = await send(systemCaller(), { personality: target.peer, runtime: target.runtime,
          topic: 'delivery-acceptance', ...noticePayload(r, opts.runDir) }, { ...opts.routeDeps, env: opts.env, deliveryOrigin: undefined, coreNotice: true })
        if (result.ok) r[slot] = 'sent'
        else r[slot] = undefined // refusal before durable custody: retry notification, not receiver input
      } catch { /* ambiguous send: keep sending claim, board exposes it next tick */ }
      writeAcceptance(opts.runDir, r)
    }
    if (from && from.fromRuntime !== 'core') await notify('callerNotice', { peer: from.fromPersonality, runtime: from.fromRuntime })
    const operator = readAlertTarget(opts.env)
    // Accepted inputs need a sender completion event, not an operator fallback. System notifications
    // themselves never recursively generate operator notifications if that operator is unavailable.
    if (operator && r.status !== 'delivered' && from?.fromRuntime !== 'core') await notify('operatorNotice', operator)
    if (unresolved && r.lastAlertAt === undefined) {
      r.lastAlertAt = now
      writeAcceptance(opts.runDir, r)
    }
    if (['delivered', 'failed'].includes(r.status)
      && (!from || from.fromRuntime === 'core' || r.callerNotice === 'sent' || r.callerNotice === 'audit')
      && (r.status === 'delivered' || !operator || r.operatorNotice === 'sent' || r.operatorNotice === 'audit')) collect(r)
  }
}

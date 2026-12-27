import { beforeAssessmentIngress } from './assessment.ts'
import { activeFor, enabled, confirmedEvidence, prompt, read, save, drop, type Active } from '../lifecycle/assessment.ts'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { MAX_MESSAGE_LEN } from '../core/constants.ts'
import { continuationHeader } from '../codec/continuation.ts'
import { err, ok, type Result } from '../core/errors.ts'
import { parseSessionName } from '../core/socket.ts'
import { hostRunDir, hostSessionReady, hostSessionToken, hostStartedMs } from '../launch/ptyHost.ts'
import { sessionAlive } from '../supervisor/client.ts'
import { listAcceptance, readAcceptance } from '../launch/acceptanceStore.ts'
import { continuityRetirementPath, fenceHost } from '../supervisor/reload.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { adoptOpenCodeContinuity, isEphemeralPeer, isLaunchdManaged, isStopped, hasNewEager, wakeOrSpawn, withWakeLock, type LifecycleConfig } from '../lifecycle/index.ts'
import { readOpencodeState } from '../opencode/journal.ts'
import { opencodePaths } from '../opencode/config.ts'
import { opencodeInputProof } from '../opencode/inputProof.ts'
import type { OpencodeInputRef } from '../opencode/control.ts'
import { readLimitPark } from '../lifecycle/limitpark.ts'
import { listFailoverTasks, saveFailoverTask } from '../lifecycle/failover.ts'
import { inflightAcceptanceId, readInflight, recordInflight, sameNativeInput as sameInput, settleFailoverInflight, unfinishedInflight, type InflightEntry } from '../lifecycle/inflight.ts'
import { matchesCodexReceipt } from '../transport/codexProof.ts'
import { continuityIdentities, continuityOriginalPath, readContinuity, saveContinuity, saveContinuityOriginal, type Continuity } from '../lifecycle/continuityStore.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import { compactDoneBaseline, deliveryCompleted, deliveryLanded, deliveryProcessed, type RouteDeps } from '../transport/index.ts'
import { SELF_FRESH_PATH } from './index.ts'
import { WEB_RETIRE_BLOCKED, webRetirementBlocked } from '../dialog/input.ts'

export interface FreshRequest { identity: string; hosting: string; message?: string }
type Env = NodeJS.ProcessEnv
const supported = (runtime: string) => runtime === 'claude' || runtime === 'codex' || runtime === 'opencode'
const runDir = (cfg: LifecycleConfig, env: Env) => cfg.supervisorRunDir ?? hostRunDir(env)
const active = (r?: Continuity) => !!r && !['delivered', 'cancelled'].includes(r.phase)
const trace = (cfg: LifecycleConfig, env: Env, r: Continuity, action = r.phase as string, newHosting?: string | null) =>
  appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity', initiative: r.initiative ?? 'agent', assessment: r.assessmentId,
    decision: r.message === undefined ? 'park' : 'continue', result: action,
    context_tokens: r.contextTokens ?? 'unknown', session_age_ms: r.sessionAgeMs ?? 'unknown', source: 'self-fresh', identity: r.identity,
    transition: r.id, old: r.old, action, original: r.original?.id, new: newHosting ?? undefined, delivery: r.deliveryId,
    old_age_ms: r.oldAgeMs, since_previous_ms: r.sincePreviousMs ?? 'unknown' }, { env })

// Use a cross-process gate: Telegram/web use the CLI's in-process send, not MCP.
// The scope includes the acceptance/ledger write, not just the PTY paste.
const locked = <T>(cfg: LifecycleConfig, identity: string, fn: () => Promise<T>) =>
  withWakeLock(cfg, identity + '.ingress', fn)

export function makeContinuityGate(cfg: LifecycleConfig, env: Env): NonNullable<RouteDeps['continuityGate']> {
  return async (identity, work, route, external = true, topic) => {
    const addr = parseSessionName(identity)
    if (!addr || !supported(addr.runtime) || isLaunchdManaged(addr.personality, env)) return route()
    try {
      return await locked(cfg, identity, async () => {
        const r = readContinuity(cfg, identity)
        if (r?.phase === 'closing') {
          // A daemon may have died between the write and retirement RPC. Never
          // submit anything to a host being closed; finish or cancel its intent.
          await withWakeLock(cfg, identity, () => finishClosing(cfg, env, r))
        }
        const state = readContinuity(cfg, identity)
        if (state?.phase === 'ready') {
          // The continuation, not a simultaneous send, owns the first turn.
          await dispatch(cfg, env, state)
        }
        const after = readContinuity(cfg, identity)
        if (after?.phase === 'closing' || after?.phase === 'ready' || after?.phase === 'blocked' ||
            (addr.runtime === 'opencode' && (after?.phase === 'sending' || after?.phase === 'uncertain'))) return err('session transition not ready; message NOT delivered')
        if (!work && after?.phase === 'parked') return err('peer parked for next work input; maintenance NOT delivered')
        const dir = cfg.assessmentDir
        if (dir && enabled(dir) && !await beforeAssessmentIngress(cfg,env,identity,topic))
          return err('assessment host is returning to normal routing; retry, message NOT delivered')
        const result = await route()
        if (dir && work && result.ok && !result.value.queued && !result.value.unconfirmed && enabled(dir)) {
          try {
            save(dir,'work/'+identity,Date.now())
            drop(dir,'asleep/'+identity)
            drop(dir,'idle/'+identity)
            drop(dir,'expired/'+identity)
          } catch { /* never turn delivery into a failure */ }
        }
        // Only a new work delivery breaks the chain. A continuation, internal
        // notice or queued request cannot authorize another generation.
        if (work && external && result.ok && !result.value.queued && !result.value.unconfirmed && after && inChain(after)) {
          try {
            const latest = readContinuity(cfg, identity)
            if (latest?.id === after.id && inChain(latest)) saveContinuity(cfg, { ...latest, workSinceDelivery: true })
          }
          catch { trace(cfg, env, after, 'work-marker-failed') } // never fail a completed send
        }
        return result
      })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ELOCKED') return err('endpoint busy settling a delivery; message NOT delivered')
      throw e
    }
  }
}

function current(cfg: LifecycleConfig, env: Env, identity: string): string | null {
  const dir = runDir(cfg, env)
  return sessionAlive(dir, identity) ? hostSessionToken(identity, env, dir) : null
}

async function waitForExit(cfg: LifecycleConfig, env: Env, r: Continuity): Promise<void> {
  for (let i = 0; i < 100 && current(cfg, env, r.identity) === r.old; i++) await Bun.sleep(50)
}

function retireAllowed(cfg: LifecycleConfig, env: Env, r: Pick<Continuity, 'identity' | 'cwd'>): boolean {
  const addr = parseSessionName(r.identity)!
  const peer = findPeer(readPeersIndex({ env }), addr.personality)
  return !!peer && peer.cwd === r.cwd && peer.runtimes.includes(addr.runtime) && peer.intelligence === 'artificial' &&
    !isLaunchdManaged(addr.personality, env) && !isStopped(cfg, r.identity) && !hasNewEager(cfg, r.identity) &&
    !isEphemeralPeer(peer.cwd) && !readLimitPark(cfg, r.identity)
}

function transcriptCursor(r: Pick<Continuity, 'identity' | 'cwd'>, env: Env): string {
  const { runtime, personality } = parseSessionName(r.identity)!
  return JSON.stringify(compactDoneBaseline(runtime, r.cwd, { env, personality }).files)
}

function retiredHosting(cfg: LifecycleConfig, env: Env, r: Continuity): boolean {
  try {
    const receipt = JSON.parse(readFileSync(continuityRetirementPath(runDir(cfg, env), r.identity), 'utf8'))
    return receipt.transition === r.id && receipt.hosting === r.old
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
}

/** Before asking the supervisor to close, seal the decision against the exact
 * generation and input sequence. Recovery may reapply only that same decision.
 * If direct terminal input arrived in the meantime, the old hosting wins. */
async function finishClosing(cfg: LifecycleConfig, env: Env, r: Continuity): Promise<void> {
  if (r.assessmentId && retiredHosting(cfg,env,r)) {
    await waitForExit(cfg,env,r)
    if (current(cfg,env,r.identity) === r.old) return
  }
  const observed = current(cfg, env, r.identity)
  if (observed && (observed !== r.old || !retireAllowed(cfg, env, r))) {
    saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled')
    return
  }
  if (observed) {
    if (r.assessmentId) {
      // A prepared assessment cannot be replayed against a still-live session:
      // cancellation beats retirement if the daemon lost the original lease.
      saveContinuity(cfg,{...r,phase:'cancelled'}); trace(cfg,env,r,'cancelled-assessment-recovery')
      return
    }
    const lease = await fenceHost(runDir(cfg, env), r.identity, true, r.message !== undefined)
    try {
      if (lease.ready.error === WEB_RETIRE_BLOCKED || (lease.ready.ok &&
          webRetirementBlocked(runDir(cfg, env), r.identity, r.old, r.message !== undefined))) {
        saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled-web-input')
        return
      }
      if (lease.ready.ok && (lease.ready.hosting !== r.old || lease.ready.inputSeq !== r.inputSeq ||
          JSON.stringify(lease.ready.nativeCursor) !== JSON.stringify(r.nativeCursor))) {
        saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled-new-input')
        return
      }
      if (lease.ready.ok && r.transcriptCursor !== undefined && r.transcriptCursor !== transcriptCursor(r, env)) {
        saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled-old-turn-advanced')
        return
      }
      if (lease.ready.ok && retireAllowed(cfg, env, r)) {
        const retired = await lease.retire(r.id)
        if (!retired.ok && retired.error === WEB_RETIRE_BLOCKED) {
          saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled-web-input')
          return
        }
      }
    } finally { lease.close() }
    await waitForExit(cfg, env, r)
    if (current(cfg, env, r.identity)) return
  }
  if (!retiredHosting(cfg, env, r)) {
    saveContinuity(cfg, { ...r, phase: 'cancelled' }); trace(cfg, env, r, 'cancelled-no-retirement-receipt')
    return
  }
  // The retired input is historical, not a new task. Failover and inflight
  // reconciliation also consult the durable claim across a daemon restart.
  if (r.original) {
    for (const task of listFailoverTasks(cfg)) {
      if (task.identity !== r.identity || task.sessionToken !== r.old || !sameInput(task, r.original) || task.state !== 'watching') continue
      saveFailoverTask(cfg, { ...task, state: 'released', reviewReason: 'session-continuity' })
    }
    settleFailoverInflight(cfg.stateDir, r.original)
  }
  for (const absorbed of r.absorbedMaintenance ?? []) settleFailoverInflight(cfg.stateDir, { identity: r.identity, ...absorbed })
  const next = { ...r, phase: r.message === undefined ? 'parked' as const : 'ready' as const }
  saveContinuity(cfg, next)
  trace(cfg, env, next)
  if (cfg.assessmentDir && enabled(cfg.assessmentDir)) {
    save(cfg.assessmentDir,'refreshed/'+r.identity,Date.now())
    drop(cfg.assessmentDir,'asleep/'+r.identity)
    drop(cfg.assessmentDir,'idle/'+r.identity)
  }
}

function inChain(r: Continuity): boolean {
  return !r.workSinceDelivery && (r.phase === 'cancelled' ? !!r.previousChain :
    r.phase === 'delivered' && r.message !== undefined)
}

interface ParkIntent {
  id: string
  inputSeq: number
  file?: string
  cursor?: Continuity['nativeCursor']
  completed: () => boolean
}

export async function beginContinuity(
  cfg: LifecycleConfig, env: Env, input: FreshRequest, locallyPending: (identity: string) => boolean,
  persist = saveContinuity,
  defer?: (intent: ParkIntent) => void,
  expected?: ParkIntent,
): Promise<Result<string>> {
  const addr = parseSessionName(input.identity)
  if (!addr || !supported(addr.runtime) || !/^host:\d+ .+$/.test(input.hosting)) return err('requires a current supervised agent session')
  if (input.message !== undefined && (!input.message.trim() || input.message.length > MAX_MESSAGE_LEN || /[\x00-\x08\x0b-\x1f\x7f]/.test(input.message))) {
    return err('continuation must be nonempty plain text within the message limit')
  }
  const identity = input.identity
  return locked(cfg, identity, () => withWakeLock(cfg, identity, async () => {
    const peer = findPeer(readPeersIndex({ env }), addr.personality)
    const old = current(cfg, env, identity)
    if (!peer || old !== input.hosting || !hostSessionReady(identity, env, runDir(cfg, env)) ||
        !retireAllowed(cfg, env, { identity, cwd: peer.cwd })) return err('stale or ineligible session; nothing retired')
    const previous = readContinuity(cfg, identity)
    if (active(previous)) return err('another transition is already in custody')
    const lease = await fenceHost(runDir(cfg, env), identity, true,
      input.message !== undefined || (addr.runtime === 'opencode' && !!defer))
    try {
      if (!lease.ready.ok || lease.ready.hosting !== old || lease.ready.inputSeq === undefined ||
          (addr.runtime === 'opencode' && !lease.ready.nativeCursor) || !retireAllowed(cfg, env, { identity, cwd: peer.cwd })) {
        return err(lease.ready.error ?? 'cannot fence current hosting; nothing retired')
      }
      if (locallyPending(identity)) return err('input or approval is pending; nothing retired')
      // Native Web inputs have no legacy inflight entry. Its absence must
      // not authorize retirement of an active turn or an interrupted queue.
      if (webRetirementBlocked(runDir(cfg, env), identity, old, input.message !== undefined))
        return err(WEB_RETIRE_BLOCKED)
      if (expected && (expected.inputSeq !== lease.ready.inputSeq || expected.file !== lease.ready.nativeFile ||
          (expected.cursor && (expected.cursor.launchID !== lease.ready.nativeCursor?.launchID ||
            expected.cursor.sessionID !== lease.ready.nativeCursor?.sessionID ||
            expected.cursor.outstandingID !== lease.ready.lastUserID)) || !expected.completed()))
        return err('park cancelled: input changed or completion unproven')
      if (previous?.phase === 'delivered' && previous.message !== undefined && previous.newHosting === old && !deliveryCompleted({
        ...addr, cwd: peer.cwd, opencodeInput: previous.opencodeInput, ts: previous.submittedAt ?? previous.createdAt, rendered: firstMessage(cfg, previous),
        nativeDeliveryId: previous.deliveryId, sessionToken: previous.newHosting, supervisorRunDir: runDir(cfg, env),
      }, env)) return err('the previous continuation has not finished; nothing retired')
      const dir = runDir(cfg, env)
      const probe = (e: InflightEntry) => {
        if (e.runtime === 'opencode') {
          const cursor = lease.ready.nativeCursor, ref = e.opencodeInput
          return cursor && ref && ref.launchID === cursor.launchID && ref.sessionID === cursor.sessionID
            && ref.messageID === cursor.outstandingID ? e : undefined
        }
        if (e.runtime === 'claude') return lease.ready.nativeFile && e.nativeWindowStartMs !== undefined
          ? { ...e, file: lease.ready.nativeFile, afterMs: e.nativeWindowStartMs } : undefined
        return e.nativeDeliveryId || e.pendingDeliveryId
          ? { ...e, file: lease.ready.nativeFile, supervisorRunDir: dir } : undefined
      }
      const unfinished = unfinishedInflight(cfg.stateDir, identity, { sessionToken: old, completed: e => {
        // The OpenCode gate checked all structural submissions in this launch.
        // Leave only the exact outstanding native input for provenance checks.
        if (addr.runtime === 'opencode') return !!lease.ready.nativeCursor &&
          (!lease.ready.nativeCursor.outstandingID ||
           e.opencodeInput !== undefined && e.opencodeInput.messageID !== lease.ready.nativeCursor.outstandingID &&
           deliveryCompleted(e, env))
        const exact = probe(e)
        return !!exact && deliveryCompleted(exact, env)
      } })
      const receipts = listAcceptance(dir).filter(r => r.identity === identity &&
        r.token.trim().replace(/^host:/, '') === old.slice(5) && ['prepared', 'sending', 'pending', 'unresolved'].includes(r.status))
      if (receipts.length > 0) return err('native input acceptance is unresolved; nothing retired')
      const work = unfinished.filter(e => e.caller.runtime !== 'core')
      const assessment = activeFor(cfg, identity)
      const dirA = cfg.assessmentDir
      const interrupted = dirA && enabled(dirA) ? read<Active>(dirA,'interrupted/'+identity) : undefined
      const expired = dirA && enabled(dirA) ? read<Active>(dirA,'expired/'+identity) : undefined
      if (!assessment && expired?.hosting === old && !work.length)
        return err('expired assessment is not permission to retire; wait for new work')
      if (assessment) {
        const times = await confirmedEvidence(dirA!, addr.personality)
        if (!times || times.owner > assessment.owner || assessment.hosting !== old ||
            !assessment.submitted || Date.now() >= assessment.expiresMs || work.length || input.message !== undefined ||
            (addr.runtime === 'opencode' ? !assessment.opencodeInput ||
              lease.ready.nativeCursor?.outstandingID !== assessment.opencodeInput.messageID ||
              lease.ready.nativeCursor.launchID !== assessment.opencodeInput.launchID ||
              lease.ready.nativeCursor.sessionID !== assessment.sessionId :
              lease.ready.inputSeq !== (assessment.seq ?? 0)+1 || lease.ready.nativeFile !== assessment.file) ||
            !deliveryProcessed({ ...assessment, ts:assessment.submitted, rendered:prompt(assessment) },env))
          return err('assessment changed or not attributable; nothing retired')
      }
      if (!input.message && interrupted?.hosting === old && interrupted.expiresMs > Date.now() && work.length)
        return err('new work arrived during assessment; keep the session')
      if (!assessment && addr.runtime === 'opencode' && lease.ready.nativeCursor?.outstandingID &&
          (work.length !== 1 || !work[0]?.opencodeInput || work[0].opencodeInput.messageID !== lease.ready.nativeCursor.outstandingID))
        return err('OpenCode outstanding input has no exact IAP custody')
      if (work.length > 1 || (input.message === undefined && work.length && (!defer || unfinished.length !== 1))) return err('other work is unfinished; nothing retired')
      for (const e of unfinished) {
        const acceptance = inflightAcceptanceId(e)
        const exact = probe(e)
        if ((acceptance && readAcceptance(dir, acceptance)?.status !== 'delivered') || !exact ||
            !deliveryProcessed(exact, env)) {
          return err('unfinished input is not attributable to a started turn; nothing retired')
        }
      }
      const original = work[0]
      if (listFailoverTasks(cfg).some(t => t.identity === identity && (t.state !== 'watching' ||
          (t.sessionToken === old && !deliveryCompleted(t, env) && !sameInput(t, original))))) {
        return err('unfinished provider-failover work; nothing retired')
      }
      const previousRefreshMs = previous?.phase === 'delivered' ? previous.createdAt : previous?.previousRefreshMs
      const r: Continuity = { id: expected?.id ?? randomUUID(), identity, cwd: peer.cwd, old, inputSeq: lease.ready.inputSeq,
        initiative: assessment?.source, assessmentId: assessment?.id,
        nativeCursor: lease.ready.nativeCursor, previousRefreshMs, previousChain: previous && inChain(previous),
        contextTokens: lease.ready.contextTokens,
        createdAt: Date.now(), phase: 'closing', message: input.message, format: 'v1', original,
        absorbedMaintenance: unfinished.filter(e => e.caller.runtime === 'core').map(
          ({ sessionToken, rendered, opencodeInput, nativeDeliveryId, pendingDeliveryId }) =>
            ({ sessionToken, rendered, opencodeInput, nativeDeliveryId, pendingDeliveryId })) }
      const started = hostStartedMs(identity, env, dir)
      if (started !== null) r.oldAgeMs = Math.max(0, r.createdAt - started)
      if (lease.ready.sessionStartedMs !== undefined) r.sessionAgeMs = Math.max(0, r.createdAt - lease.ready.sessionStartedMs)
      if (previousRefreshMs !== undefined) r.sincePreviousMs = Math.max(0, r.createdAt - previousRefreshMs)
      if (input.message !== undefined && r.previousChain && (!original || original.neverReplay || original.caller.personality === addr.personality)) {
        trace(cfg, env, r, 'loop-blocked')
        return err('continuation chain requires new work; nothing retired')
      }
      if (input.message === undefined && original && defer) {
        const exact = probe(original)!
        if (addr.runtime === 'opencode' ? !lease.ready.lastUserID || lease.ready.lastUserID !== r.nativeCursor?.outstandingID : !lease.ready.nativeFile)
          return err('cannot bind this park to a native turn; nothing retired')
        const bound = { ...exact, file: lease.ready.nativeFile }
        defer({ id: r.id, inputSeq: r.inputSeq, cursor: r.nativeCursor, file: bound.file,
          completed: () => deliveryCompleted(bound, env, undefined, true) })
        trace(cfg, env, r, 'awaiting-turn-end')
        return ok(r.id)
      }
      if (addr.runtime !== 'opencode') r.transcriptCursor = transcriptCursor(r, env)
      if (original && input.message !== undefined) saveContinuityOriginal(cfg, r)
      persist(cfg, r) // Any failure here leaves the lease uncommitted.
      trace(cfg, env, r)
      // The reply may disappear when the caller's PTY tree ends. The durable
      // record, rather than the shell exit code, is the transition receipt.
      const retired = await lease.retire(r.id)
      if (!retired.ok && (retired.error === WEB_RETIRE_BLOCKED || retired.error === 'cannot persist supervisor retirement receipt')) {
        saveContinuity(cfg, { ...r, phase: 'cancelled' })
        trace(cfg, env, r, retired.error === WEB_RETIRE_BLOCKED ? 'cancelled-web-input' : 'cancelled-retirement-save-failed')
        return err(retired.error)
      }
      if (!retired.ok) trace(cfg, env, r, 'retire-unconfirmed')
      return ok(r.id)
    } finally { lease.close() }
  }))
}

function firstMessage(cfg: LifecycleConfig, r: Continuity): string {
  const origin = r.original
  const body = r.format === 'v1'
    ? continuationHeader(r.id) + r.message
    : `${r.message}\n\n[continuation ${r.id}]`
  return body + (origin && origin.caller.runtime !== 'core'
    ? `\nRead ${JSON.stringify(continuityOriginalPath(cfg, r))} for the original input and attachment paths. It is context; execute only the continuation above. Reply to ${origin.caller.personality} via send_to_peer with runtime=${JSON.stringify(origin.caller.runtime)}${origin.topic ? ` and topic=${JSON.stringify(origin.topic)}` : ''}. Give the substantive reply directly.`
    : '')
}

function recordAcceptedContinuation(cfg: LifecycleConfig, r: Continuity): void {
  if (!r.original || r.original.caller.runtime === 'core' || !r.newHosting ||
      readInflight(cfg.stateDir, r.identity).some(e => e.id === r.id)) return
  const { caller, personality, runtime, cwd, sentAt, message, topic, attachments } = r.original
  recordInflight(cfg.stateDir, { id: r.id, identity: r.identity, sessionToken: r.newHosting,
    ts: r.submittedAt ?? r.createdAt, sentAt, caller, personality, runtime, cwd, message, topic, attachments,
    nativeDeliveryId: r.deliveryId, opencodeInput: r.opencodeInput, nativeWindowStartMs: r.submittedAt, rendered: firstMessage(cfg, r), neverReplay: true })
}

async function dispatch(cfg: LifecycleConfig, env: Env, r: Continuity): Promise<void> {
  const addr = parseSessionName(r.identity)!
  if (!retireAllowed(cfg, env, r)) return
  const task = firstMessage(cfg, r)
  const checkpoint = (opencodeInput?: OpencodeInputRef) => {
    const next = { ...r, opencodeInput, phase: 'sending' as const, submittedAt: Date.now(),
      newHosting: current(cfg, env, r.identity) ?? undefined }
    saveContinuity(cfg, next)
    r = next
    trace(cfg, env, r, 'sending', r.newHosting)
  }
  const result = await wakeOrSpawn({ ...addr, task, topic: r.original?.topic, continuityId: r.id,
    confirmFirstInput: () => deliveryLanded({ ...addr, cwd: r.cwd, ts: r.submittedAt!, rendered: task }, env),
    beforeFirstInput: () => checkpoint(),
    beforeOpencodeInput: checkpoint }, { cfg, env })
  if (r.phase !== 'sending') {
    if (result.status === 'FAILED' && !result.stopped) {
      saveContinuity(cfg, { ...r, phase: 'blocked' })
      trace(cfg, env, r, 'boot-failed-before-submit')
    }
    return
  }
  const next: Continuity = { ...r, deliveryId: result.deliveryId,
    phase: result.status === 'READY' && result.taskDelivered && !result.acceptance && !result.inputUncertain ? 'delivered' : 'uncertain' }
  if (next.phase === 'delivered') recordAcceptedContinuation(cfg, next)
  saveContinuity(cfg, next)
  trace(cfg, env, next, next.phase, current(cfg, env, r.identity))
}

export async function processContinuities(cfg: LifecycleConfig, env: Env, only?: string): Promise<void> {
  await Promise.all((only ? [only] : continuityIdentities(cfg)).map(async identity => {
    try {
      if (!parseSessionName(identity) || !active(readContinuity(cfg, identity))) return
      await locked({ ...cfg, wakeLockRetries: 0 }, identity, async () => {
        const r = readContinuity(cfg, identity)
        if (!r) return
        if (r.phase === 'closing') await withWakeLock(cfg, identity, () => finishClosing(cfg, env, r))
        const next = readContinuity(cfg, identity)
        if (!next) return
        if (next.phase === 'ready') await dispatch(cfg, env, next)
        if (next.phase === 'sending' || next.phase === 'uncertain') {
          const addr = parseSessionName(identity)!
          const dir = runDir(cfg, env)
          const probe = { ...addr, identity, sessionToken: next.newHosting, cwd: next.cwd,
            ts: next.submittedAt ?? next.createdAt, rendered: firstMessage(cfg, next) }
          const candidates = next.deliveryId ? [readAcceptance(dir, next.deliveryId)]
            : addr.runtime === 'codex' ? listAcceptance(dir).filter(r =>
              matchesCodexReceipt({ ...probe, nativeDeliveryId: r.id }, r)) : []
          const receipt = candidates.length === 1 ? candidates[0] : undefined
          // The unique marker is appended to the actual input, not a generic
          // transcript mtime. No evidence is a reason to hold, never to replay.
          const found = addr.runtime === 'opencode'
            ? !!next.opencodeInput && opencodeInputProof(opencodePaths(addr.personality, { env }).dir, identity,
              next.opencodeInput, next.parkedFirstText ?? firstMessage(cfg, next)).landed
            : addr.runtime === 'codex'
              ? receipt?.status === 'delivered' && !receipt.resolution &&
                matchesCodexReceipt({ ...probe, nativeDeliveryId: next.deliveryId ?? receipt.id }, receipt)
              : deliveryLanded(probe, env)
          const phase = found ? 'delivered' : 'uncertain'
          if (next.phase !== phase) {
            if (phase === 'delivered' && addr.runtime === 'opencode' && next.newHosting && next.opencodeInput) {
              await withWakeLock(cfg, identity, async () => {
                const state = readOpencodeState(opencodePaths(addr.personality, { env }).state)
                if (state?.identity === identity && state.launchID === next.opencodeInput?.launchID &&
                    state.sessionID === next.opencodeInput?.sessionID && retireAllowed(cfg, env, next)) {
                  adoptOpenCodeContinuity(cfg, env, { ...addr, identity, cwd: next.cwd, wokeAt: next.submittedAt ?? next.createdAt },
                    next.newHosting!, next.parkedFirstTopic ?? next.original?.topic)
                }
              })
            }
            const settled: Continuity = { ...next, phase,
              ...(phase === 'delivered' ? { parkedFirstText: undefined, parkedFirstTopic: undefined } : {}),
              deliveryId: receipt?.id ?? next.deliveryId }
            if (phase === 'delivered' && next.parkedFirstText === undefined) recordAcceptedContinuation(cfg, settled)
            saveContinuity(cfg, settled)
            trace(cfg, env, settled, phase, current(cfg, env, identity))
          }
        }
      })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ELOCKED') appendLifecycleEvent(cfg.eventLogDir, {
        ev: 'session-continuity-error', identity, error: (e as Error).name,
      }, { env })
    }
  }))
}

// The caller cannot finish its native turn until the CLI returns. This short
// wait owns no custody or locks. A daemon exit forgets the intent, never work.
async function finishPark(cfg: LifecycleConfig, env: Env, input: FreshRequest,
  locallyPending: (identity: string) => boolean, intent: ParkIntent) {
  let reason = 'turn not completed'
  for (let n = 0; n < 60; n++) {
    await Bun.sleep(1000)
    if (current(cfg, env, input.identity) !== input.hosting) { reason = 'hosting changed'; break }
    if (!intent.completed()) continue
    const result = await beginContinuity(cfg, env, input, locallyPending, saveContinuity, undefined, intent)
    if (result.ok) return processContinuities(cfg, env, input.identity)
    reason = result.error.message
    break
  }
  appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity', initiative: 'agent', source: 'self-fresh', identity: input.identity,
    transition: intent.id, decision: 'park', action: 'park-cancelled', result: 'cancelled', reason }, { env })
}

export function continuityHandler(cfg: LifecycleConfig, env: Env, locallyPending: (identity: string) => boolean) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.method !== 'POST') { send(405, { error: 'POST required' }); return }
    try {
      let bytes = 0
      const chunks: Buffer[] = []
      for await (const chunk of req as AsyncIterable<Buffer>) {
        bytes += chunk.length
        if (bytes > MAX_MESSAGE_LEN * 6 + 512) { send(413, { error: 'request too large' }); return }
        chunks.push(chunk)
      }
      const p = JSON.parse(Buffer.concat(chunks).toString())
      if (!p || typeof p.identity !== 'string' || typeof p.hosting !== 'string' ||
          (p.message !== undefined && typeof p.message !== 'string')) { send(400, { error: 'invalid transition request' }); return }
      let pending: ParkIntent | undefined
      const r = await beginContinuity(cfg, env, p, locallyPending, saveContinuity, intent => { pending = intent })
      if (!r.ok && !r.error.message.startsWith('continuation chain requires')) appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity', source: 'self-fresh', identity: p.identity,
        initiative: 'agent', decision: p.message === undefined ? 'park' : 'continue', action: 'refused', result: 'refused', reason: r.error.message }, { env })
      send(r.ok ? 202 : 409, r.ok ? { transition: r.value } : { error: r.error.message })
      if (r.ok && pending) {
        void finishPark(cfg, env, p, locallyPending, pending).catch(() => {
          appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity-error', identity: p.identity, transition: r.value, error: 'park-observer' }, { env })
        })
      } else if (r.ok) setImmediate(() => void processContinuities(cfg, env, p.identity).catch(e => {
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity-error', identity: p.identity, error: (e as Error).name }, { env })
      }))
    } catch (e) { if (!res.headersSent) send(503, { error: `transition not confirmed: ${(e as Error).message}` }) }
  }
}

export function requestContinuity(socketPath: string, bearer: string | undefined, input: FreshRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: SELF_FRESH_PATH, method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', chunk => { text += chunk }).on('error', reject).on('end', () => {
        try {
          const r = JSON.parse(text)
          if (res.statusCode === 202 && typeof r.transition === 'string') resolve(r.transition)
          else reject(new Error(r.error ?? 'daemon did not accept the transition'))
        } catch { reject(new Error('daemon did not confirm transition; check lifecycle.log before retrying')) }
      })
    })
    req.on('error', reject)
    req.setTimeout(30_000, () => req.destroy(new Error('daemon did not confirm transition; check lifecycle.log before retrying')))
    req.end(JSON.stringify(input))
  })
}

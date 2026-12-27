import { readFileSync, statSync } from 'node:fs'
import { selectedDialog } from '../dialog/selection.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { join } from 'node:path'
import { readPeerProfile } from '../identity/index.ts'
import { randomUUID } from 'node:crypto'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { parseSessionName } from '../core/socket.ts'
import { hostSessionAlive, hostSessionReady, hostSessionToken } from '../launch/ptyHost.ts'
import { fenceReason, metricReason } from '../supervisor/assessmentReason.ts'
import { fenceHost, type ReloadReply } from '../supervisor/reload.ts'
import { listAcceptance } from '../launch/acceptanceStore.ts'
import { deliveryCompleted, deliveryProcessed } from '../transport/index.ts'
import { readLimitPark } from '../lifecycle/limitpark.ts'
import { accountLimitActive } from '../lifecycle/accountlimit.ts'
import { providerFailure, hasFailoverFresh, sessionQuarantined, listFailoverTasks } from '../lifecycle/failover.ts'
import { readContinuity } from '../lifecycle/continuityStore.ts'
import { readInflight } from '../lifecycle/inflight.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import {
  OPERATOR_HALT_REASON,
  isLaunchdManaged,
  isEphemeralPeer,
  isStopped,
  hasNewEager,
  hasFreshNext,
  hasIdleReaped,
  setIdleReaped,
  clearIdleReaped,
  removeSessionState,
  readSessionStates,
  wakeOrSpawn,
  withWakeLock,
  superviseTick,
  resolveWakeMode,
  type LifecycleConfig,
  type SessionState,
  type SuperviseOutcome,
} from '../lifecycle/index.ts'
import {
  activeFor,
  clock,
  decisionKey,
  drop,
  eligible,
  enabled,
  confirmedEvidence,
  observeHistory,
  sameSlot,
  workLookbackMs,
  keys,
  prompt,
  read,
  save,
  type Active,
  type Decision,
  type Sample,
} from '../lifecycle/assessment.ts'

type Env = NodeJS.ProcessEnv
type Pending = (identity: string) => boolean | 'composer' | 'approval'
type Lease = Awaited<ReturnType<typeof fenceHost>>
const token = (cfg: LifecycleConfig, env: Env, id: string) => hostSessionToken(id, env, cfg.supervisorRunDir)
const key = (id: string) => 'active/' + id
const sleeping = (id: string) => 'asleep/' + id
const parkStamp = (cfg: LifecycleConfig, id: string) =>
  readFileSync(join(cfg.stateDir, id + '.idle-reaped'), 'utf8').trim()
function snapshot(s: Sample): Sample {
  const { identity, runtime, personality, cwd, wokeAt, sessionId, sessionStart, tokens, terminal, work, idleFrom } = s
  return { identity, runtime, personality, cwd, wokeAt, sessionId, sessionStart, tokens, terminal, work, idleFrom }
}

function log(cfg: LifecycleConfig, env: Env, a: Active, result: string) {
  const r = readContinuity(cfg, a.identity)
  const last = r?.phase === 'delivered' && r.createdAt < a.atMs ? r.createdAt : r?.previousRefreshMs
  appendLifecycleEvent(
    cfg.eventLogDir,
    {
      ev: 'session-assessment',
      identity: a.identity,
      assessment: a.id,
      initiative: a.source,
      context_tokens: a.tokens,
      idle_ms: a.atMs - a.idleFrom,
      session_age_ms: a.atMs - a.sessionStart,
      since_previous_ms: last ? a.atMs - last : 'unknown',
      result,
    },
    { env },
  )
}

function finish(cfg: LifecycleConfig, env: Env, a: Active, status: Decision['status']) {
  const dir = cfg.assessmentDir!
  const prior = read<Decision>(dir, decisionKey(a))
  if (status === 'unknown' && a.submitted) save(dir, 'expired/' + a.identity, a)
  if (prior?.at === a.atMs) save(dir, decisionKey(a), { ...prior, status })
  drop(dir, key(a.identity))
  log(cfg, env, a, status)
}

// Evaluate each gate once, in routing order. Never reconstruct a reason
// after the host has died or the queue has changed.
function unavailable(cfg: LifecycleConfig, env: Env, s: SessionState, pending: Pending) {
  const addr = parseSessionName(s.identity)
  if (!addr) return 'invalid-address'
  if (addr.personality !== s.personality) return 'personality-mismatch'
  if (addr.runtime !== s.runtime) return 'runtime-mismatch'
  if (!['codex', 'claude', 'opencode'].includes(s.runtime)) return 'unsupported-runtime'
  if (isLaunchdManaged(s.personality, env)) return 'launchd'
  const index = readPeersIndex({ env })
  const peer = findPeer(index, s.personality)
  if (!peer) return 'peer-missing'
  if (!readPeerProfile(s.cwd)) return 'profile-unavailable'
  if (peer.intelligence !== 'artificial') return 'not-artificial'
  if (!peer.runtimes.includes(s.runtime)) return 'undeclared-runtime'
  if (peer.cwd !== s.cwd) return 'cwd-mismatch'
  if (isEphemeralPeer(s.cwd)) return 'ephemeral'
  if (isStopped(cfg, s.identity)) return 'stopped'
  if (hasNewEager(cfg, s.identity)) return 'new-eager'
  if (hasFreshNext(cfg, s.identity)) return 'fresh-next'
  if (hasFailoverFresh(cfg, s.identity)) return 'failover-fresh'
  if (readLimitPark(cfg, s.identity)) return 'limit-park'
  if (accountLimitActive(cfg, s.cwd, s.runtime, Date.now(), env)) return 'account-limit'
  const busy = pending(s.identity)
  if (busy) return busy === 'composer' ? 'composer-pending' : busy === 'approval' ? 'approval-pending' : 'pending'
  // Other active human bridges have no v1 observation contract yet.
  if (index.peers.some(p => p.intelligence === 'natural' &&
    p.runtimes.some(rt => !['web', 'telegram'].includes(rt) && hostSessionAlive(rt + '-' + p.personality, env))))
    return 'unsupported-bridge'
  const r = readContinuity(cfg, s.identity)
  if (r && r.phase !== 'delivered' && r.phase !== 'cancelled') return 'continuity-active'
  if ((providerFailure(cfg, s.identity)?.retryAtMs ?? 0) > Date.now()) return 'provider-backoff'
  if (listFailoverTasks(cfg).some(t => t.identity === s.identity && t.state !== 'watching')) return 'failover-active'
  if (listAcceptance(cfg.supervisorRunDir!).some(
    x => x.identity === s.identity && ['prepared', 'sending', 'pending', 'unresolved'].includes(x.status),
  )) return 'acceptance-open'
}

function available(cfg: LifecycleConfig, env: Env, s: SessionState, pending: Pending) {
  return !unavailable(cfg, env, s, pending)
}

function measure(cfg: LifecycleConfig, env: Env, s: SessionState, r: ReloadReply, idleFrom: number): Sample | string {
  if (!r.ok) return fenceReason(r)
  if (!r.hosting) return 'hosting-missing'
  if (r.hosting !== token(cfg, env, s.identity)) return 'hosting-changed'
  if (!r.resumeRef) return 'resume-ref-missing'
  if (!r.sessionStartedMs) return 'session-start-missing'
  if (!r.contextTokens) return metricReason(r)
  if (!r.terminalMs) return 'terminal-missing'
  if (!r.userMs) return 'user-missing'
  if (r.terminalMs < r.userMs) return 'terminal-before-user'
  if (r.inputSeq === undefined) return 'input-seq-missing'
  if (s.runtime === 'opencode' ? !r.nativeCursor : !r.nativeFile)
    return s.runtime === 'opencode' ? 'cursor-missing' : 'native-file-missing'
  if (sessionQuarantined(cfg, s.identity, r.resumeRef)) return 'session-quarantined'
  const work = read<number>(cfg.assessmentDir!, 'work/' + s.identity) ?? 0
  return {
    ...s,
    sessionId: r.resumeRef,
    sessionStart: r.sessionStartedMs,
    tokens: r.contextTokens,
    terminal: r.terminalMs,
    idleFrom: Math.floor(idleFrom || r.terminalMs),
    work,
  }
}

async function waitForSleep(cfg: LifecycleConfig, env: Env, a: Sample) {
  for (let i = 0; i < 80 && hostSessionAlive(a.identity, env); i++) await Bun.sleep(50)
  if (hostSessionAlive(a.identity, env) || isLaunchdManaged(a.personality, env)) return false
  setIdleReaped(cfg, a.identity)
  removeSessionState(cfg, a.identity)
  save(cfg.assessmentDir!, sleeping(a.identity), { ...snapshot(a), park: parkStamp(cfg, a.identity) })
  return true
}

async function restoreSleep(cfg: LifecycleConfig, env: Env, a: Sample, lease: Lease) {
  if (
    isLaunchdManaged(a.personality, env) ||
    isStopped(cfg, a.identity) ||
    lease.ready.resumeRef !== a.sessionId ||
    lease.ready.hosting !== token(cfg, env, a.identity) ||
    !(await lease.retire()).ok
  )
    return false
  return waitForSleep(cfg, env, a)
}

// A cold executor would start fresh for unrelated work. Only the exact,
// otherwise empty, service-only turn may yield to that pre-existing policy.
// The idle marker and topic set stay intact until normal wake consumes them.
async function yieldExecutor(cfg: LifecycleConfig, env: Env, a: Active) {
  const id = a.identity
  const idle = await fenceHost(cfg.supervisorRunDir!, id, false, false, true)
  try {
    if (idle.ready.ok) {
      if (
        idle.ready.hosting !== a.hosting ||
        (a.submitted && idle.ready.inputSeq! !== a.seq! + (a.runtime === 'opencode' ? 0 : 1))
      )
        return false
      return restoreSleep(cfg, env, a, idle)
    }
  } finally {
    idle.close()
  }
  if (
    !a.submitted ||
    !a.hosting ||
    !hasIdleReaped(cfg, id) ||
    readInflight(cfg.stateDir, id).some((e) => e.sessionToken === a.hosting)
  )
    return false
  const lease = await fenceHost(cfg.supervisorRunDir!, id, true, true)
  try {
    const r = lease.ready
    if (
      !r.ok ||
      r.hosting !== a.hosting ||
      isStopped(cfg, id) ||
      isLaunchdManaged(a.personality, env) ||
      (a.runtime === 'opencode'
        ? !a.opencodeInput ||
          r.nativeCursor?.outstandingID !== a.opencodeInput.messageID ||
          r.nativeCursor.launchID !== a.opencodeInput.launchID ||
          r.nativeCursor.sessionID !== a.sessionId
        : !a.file || a.file !== r.nativeFile || r.inputSeq !== a.seq! + 1) ||
      !deliveryProcessed({ ...a, ts: a.submitted, rendered: prompt(a) }, env)
    )
      return false
    if (!(await lease.retire(a.id)).ok) return false
    return waitForSleep(cfg, env, a)
  } finally {
    lease.close()
  }
}

// Caller owns .ingress. A service-only wake must not convert an executor's
// topicless/new-topic cold miss into a warm delivery to an unrelated session.
export async function beforeAssessmentIngress(cfg: LifecycleConfig, env: Env, id: string, topic?: string) {
  const a = activeFor(cfg, id)
  if (!a) return true
  const r = readContinuity(cfg, id)
  if (r?.assessmentId === a.id && r.phase === 'parked') {
    finish(cfg, env, a, 'refresh')
    return true
  }
  const dir = cfg.assessmentDir!
  if (a.sleeping && a.hosting && a.hosting === token(cfg, env, id) && hostSessionAlive(id, env)) {
    const mode = resolveWakeMode(
      cfg,
      id,
      a.cwd,
      undefined,
      () => ({ ok: true, ref: a.sessionId }),
      topic,
      () => {},
    )
    if (!mode.resume) {
      const restored = await withWakeLock(cfg, id, () => yieldExecutor(cfg, env, a))
      if (!restored) return false
    } else clearIdleReaped(cfg, id)
  }
  const completed =
    a.submitted &&
    (a.opencodeInput || a.file) &&
    deliveryCompleted({ ...a, ts: a.submitted, rendered: prompt(a) }, env, undefined, true)
  if (!completed) save(dir, 'interrupted/' + id, a)
  finish(cfg, env, a, completed ? 'keep' : 'interrupted')
  return true
}

// Durable reservation BEFORE native submission. No retry on an uncertain ack.
// Clock and bridge watermarks are sampled after wake/fence, not at list time.
async function offer(
  cfg: LifecycleConfig,
  env: Env,
  s: Sample,
  due: boolean,
  lease: Lease,
  pending: Pending,
  preview?: Active,
) {
  const dir = cfg.assessmentDir!
  if (
    !available(cfg, env, s, pending) ||
    !lease.ready.hosting ||
    token(cfg, env, s.identity) !== lease.ready.hosting ||
    !hostSessionReady(s.identity, env, cfg.supervisorRunDir)
  )
    return false
  if (
    readInflight(cfg.stateDir, s.identity).some(
      (e) => e.sessionToken === lease.ready.hosting && !deliveryCompleted({ ...e, file: lease.ready.nativeFile }, env),
    )
  )
    return false
  const now = Date.now()
  const plan = eligible(dir, s, due, now)
  if (!plan || (preview && !sameSlot({ atMs: preview.atMs, timeZone: enabled(dir)?.timeZone }, now))) return false
  const a: Active = {
    ...s,
    v: 1,
    id: preview?.id ?? randomUUID(),
    atMs: now,
    expiresMs: now + 5 * 60000,
    sleeping: !!preview,
    source: plan.source,
    owner: plan.owner,
    hosting: lease.ready.hosting,
    submitted: now,
    seq: lease.ready.inputSeq,
    file: lease.ready.nativeFile,
  }
  if (s.runtime === 'codex') {
    const b = selectedDialog(env, s.identity, cfg.supervisorRunDir)
    if (b !== undefined) {
      if (!b?.fileKey || b.to != null || b.path !== a.file || b.hostToken !== a.hosting || b.threadId !== s.sessionId) return false
      const st = statSync(b.path)
      if (fileKey(st) !== b.fileKey || st.size < b.from) return false
      a.codexAssessment = { generation: b.generation, epoch: b.epoch, offset: st.size }
      a.supervisorRunDir = cfg.supervisorRunDir
    }
  }
  save(dir, key(s.identity), a)
  save(dir, decisionKey(s), { ...plan, at: now, status: 'pending' })
  const final = await confirmedEvidence(dir, s.personality, plan.source)
  const conf = enabled(dir)
  if (
    !conf ||
    !final ||
    final.owner !== plan.owner ||
    !available(cfg, env, s, pending) ||
    lease.ready.hosting !== token(cfg, env, s.identity) ||
    clock(Date.now(), conf.timeZone).day !== plan.day ||
    (plan.source === 'night' && !sameSlot({ atMs: now, timeZone: conf.timeZone }, Date.now()))
  ) {
    drop(dir, decisionKey(s))
    drop(dir, key(s.identity))
    log(cfg, env, a, 'cancelled-before-submit')
    return false
  }
  if (plan.source === 'night') save(dir, 'last-offer', Date.now())
  const slot = plan.source === 'night' ? { atMs: now, timeZone: conf.timeZone } : undefined
  const result = await lease.assess(prompt(a), slot)
  if (result.error === 'assessment window closed') {
    drop(dir, decisionKey(s))
    drop(dir, key(s.identity))
    log(cfg, env, a, 'cancelled-before-submit')
    return false
  }
  if (result.messageID && lease.ready.nativeCursor) {
    const { launchID, sessionID } = lease.ready.nativeCursor
    a.opencodeInput = { launchID, sessionID, messageID: result.messageID }
    save(dir, key(s.identity), a)
  }
  if (plan.source === 'night') save(dir, 'last-offer', Date.now())
  log(cfg, env, a, result.ok ? 'submitted' : 'uncertain')
  return true
}

async function reconcile(cfg: LifecycleConfig, env: Env, a: Active, pending: Pending) {
  const id = a.identity
  if (a.sleeping && !a.hosting && !a.submitted && hostSessionAlive(id, env) && hasIdleReaped(cfg, id)) {
    a.hosting = token(cfg, env, id) ?? undefined
    save(cfg.assessmentDir!, key(id), a)
  }
  if (a.hosting !== token(cfg, env, id) || !hostSessionAlive(id, env)) {
    const r = readContinuity(cfg, id)
    if (r?.assessmentId === a.id && r.phase === 'closing') return
    finish(cfg, env, a, r?.assessmentId === a.id && r.phase !== 'cancelled' ? 'refresh' : 'unknown')
    return
  }
  const expired = Date.now() >= a.expiresMs
  if (!available(cfg, env, a, pending)) {
    if (expired) finish(cfg, env, a, 'unknown')
    return
  }
  const lease = await fenceHost(cfg.supervisorRunDir!, id, false, false, true)
  try {
    const r = lease.ready
    if (!r.ok || r.hosting !== a.hosting || r.resumeRef !== a.sessionId) {
      if (expired) finish(cfg, env, a, 'unknown')
      return
    }
    if (a.sleeping && !a.submitted && r.inputSeq === 0 && r.terminalMs === a.terminal) {
      if (await restoreSleep(cfg, env, a, lease)) drop(cfg.assessmentDir!, key(id))
      return
    }
    if (
      !a.submitted ||
      r.inputSeq !== (a.seq ?? 0) + (a.runtime === 'opencode' ? 0 : 1) ||
      (a.runtime === 'opencode' && !a.opencodeInput) ||
      !deliveryCompleted({ ...a, ts: a.submitted, rendered: prompt(a) }, env, undefined, true)
    ) {
      if (expired) finish(cfg, env, a, 'unknown')
      return
    }
    const result = measure(cfg, env, a, r, a.idleFrom)
    const newest = typeof result === 'string' ? undefined : result
    if (a.sleeping || a.source === 'before-sleep' || Date.now() - a.idleFrom > cfg.idleSecs * 1000) {
      if (!(await restoreSleep(cfg, env, newest ?? a, lease))) return
    } else if (newest)
      save(cfg.assessmentDir!, 'idle/' + id, { hosting: a.hosting, until: r.terminalMs, from: a.idleFrom })
    finish(cfg, env, a, 'keep')
  } finally {
    lease.close()
  }
}

// Exceptions can originate in providers. Never serialize their name, message,
// path, stack or an arbitrary code (even getters can throw).
function safeError(e: unknown): string {
  try {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code && ['ELOCKED', 'ECOMPROMISED', 'ERELEASED', 'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR',
      'EISDIR', 'ENOSPC', 'EROFS', 'EIO', 'EMFILE', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET'].includes(code))
      return code
    if (e instanceof SyntaxError) return 'syntax'
    if (e instanceof TypeError) return 'type'
  } catch {}
  return 'unexpected'
}

// One grace tick, not a timer in the ingress/wake locks. Keep only the
// consumed budget, never a candidate or a reference to the reap closure.
const sleepGrace = new WeakMap<LifecycleConfig, Map<string, string>>()
const transientEnumeration = new Set([
  'codex-lsof-timeout', 'codex-lsof-resource', 'codex-lsof-signal', 'codex-lsof-error', // also .184
])

export async function assessmentPass(cfg: LifecycleConfig, env: Env, pending: Pending): Promise<SuperviseOutcome[]> {
  const dir = cfg.assessmentDir
  if (!dir || !enabled(dir)) return superviseTick(cfg, { env })
  observeHistory(dir, Date.now())
  const due = new Map<string, { from: number; reap: () => SuperviseOutcome }>()
  const results = superviseTick(cfg, {
    env,
    beforeSleep: (s, from, reap) => {
      due.set(s.identity, { from, reap })
      return true
    },
  })
  const spent = sleepGrace.get(cfg) ?? new Map<string, string>()
  sleepGrace.set(cfg, spent)
  for (const id of spent.keys()) if (!due.has(id)) spent.delete(id)
  const quiet = { ...cfg, wakeLockRetries: 0 }
  const alive = readSessionStates(cfg)
  const byId = new Map(alive.map((s) => [s.identity, s]))
  const ids = new Set([...keys(dir, 'active'), ...due.keys(), ...byId.keys(), ...keys(dir, 'asleep')])
  for (const id of ids) {
    const d = due.get(id)
    let candidate: Sample | undefined
    let defer = false
    let hosting: string | null = null
    let miss = 'active-reconciled' // reconcile may clear active before the reap check
    let stage = 'scan'
    const busy = Symbol()
    // Only acquisition contention is benign. A nested body or release
    // failure must propagate, even if it also carries ELOCKED.
    const locked = async (target: string, body: string, fn: () => Promise<void>) => {
      const kind = target === id ? 'wake' : 'ingress'
      stage = kind + '-lock'
      let entered = false
      try {
        await withWakeLock(quiet, target, async () => {
          entered = true
          stage = body
          await fn()
          stage = kind + '-release'
        })
      } catch (e) {
        if (!entered && safeError(e) === 'ELOCKED') throw busy
        throw e
      }
    }
    try {
      if (!parseSessionName(id) || !enabled(dir)) continue
      await locked(id + '.ingress', 'select', async () => {
        const active = activeFor(cfg, id)
        if (active) return locked(id, 'reconcile', () => reconcile(cfg, env, active, pending))
        const s = byId.get(id)
        if (s)
          return locked(id, 'live', async () => {
            const conf = enabled(dir)
            const now = Date.now()
            const work = read<number>(dir, 'work/' + id)
            if (
              !d &&
              (!conf ||
                !work ||
                now - work > workLookbackMs ||
                !clock(now, conf.timeZone).window ||
                now - (read<number>(dir, 'last-offer') ?? 0) < 300000)
            )
              return
            const blocked = unavailable(cfg, env, s, pending)
            if (blocked) { miss = blocked; return }
            if (!hostSessionReady(id, env, cfg.supervisorRunDir)) { miss = 'host-not-ready'; return }
            if (d && s.runtime === 'codex') hosting = token(cfg, env, id)
            const lease = await fenceHost(cfg.supervisorRunDir!, id, false, false, true)
            try {
              if (hosting && token(cfg, env, id) !== hosting) return
              const m = measure(cfg, env, s, lease.ready, d?.from ?? 0)
              if (typeof m === 'string') {
                miss = m
                if (d && hosting && transientEnumeration.has(m)) {
                  const episode = JSON.stringify([hosting, s.wokeAt, d.from])
                  if (spent.get(id) !== episode) {
                    spent.set(id, episode)
                    defer = true
                    appendLifecycleEvent(cfg.eventLogDir, {
                      ev: 'assessment-defer', identity: id, stage: 'before-sleep', reason: m,
                    }, { env })
                  }
                }
                return
              }
              if (await offer(cfg, env, m, !!d, lease, pending)) { miss = 'offer-started'; return }
              if (!d) return
              if (!(m.tokens >= 100000)) miss = 'tokens-below-band'
              else if (!(m.tokens <= 250000)) miss = 'tokens-above-band'
              else if (!m.work) miss = 'work-missing'
              else if (!(now - m.work <= workLookbackMs)) miss = 'work-stale'
              else candidate = snapshot(m)
            } finally {
              lease.close()
            }
          })
        stage = 'sleeping'
        const saved = read<Sample & { park: string }>(dir, sleeping(id))
        if (
          !saved ||
          saved.identity !== id ||
          !hasIdleReaped(cfg, id) ||
          saved.park !== parkStamp(cfg, id) ||
          hostSessionAlive(id, env) ||
          !available(cfg, env, saved, pending)
        )
          return
        const plan = eligible(dir, saved, false, Date.now())
        if (!plan) return
        const tried = read<number>(dir, 'wake-attempt/' + id)
        if (tried && Date.now() - tried < 300000) return
        const proof = await confirmedEvidence(dir, saved.personality, plan.source)
        if (
          !proof ||
          proof.owner !== plan.owner ||
          !eligible(dir, saved, false, Date.now())
        )
          return
        const preview: Active = {
          ...saved,
          v: 1,
          id: randomUUID(),
          source: plan.source,
          owner: plan.owner,
          sleeping: true,
          atMs: Date.now(),
          expiresMs: Date.now() + 10 * 60000,
        }
        save(dir, 'wake-attempt/' + id, Date.now())
        save(dir, key(id), preview)
        stage = 'resume'
        const wake = await wakeOrSpawn(
          {
            personality: saved.personality,
            runtime: saved.runtime,
            task: '',
            suppressInitialPrompt: true,
            assessmentResume: {
              ref: saved.sessionId,
              valid: () =>
                saved.park === parkStamp(cfg, id) &&
                !!eligible(dir, saved, false, Date.now()) &&
                available(cfg, env, saved, pending),
            },
          },
          { cfg, env },
        )
        if (wake.status !== 'READY' || !wake.woke) {
          appendLifecycleEvent(cfg.eventLogDir, {
            ev: 'assessment-skip', identity: id, assessment: preview.id, stage,
            reason: wake.status === 'READY' ? 'already-live' : 'wake-failed',
          }, { env })
          drop(dir, key(id))
          return
        }
        preview.hosting = token(cfg, env, id) ?? undefined
        save(dir, key(id), preview)
        await locked(id, 'resume-fence', async () => {
          const lease = await fenceHost(cfg.supervisorRunDir!, id, false, false, true)
          try {
            stage = 'resume-check'
            const m = measure(cfg, env, saved, lease.ready, saved.idleFrom)
            let reason: string
            if (!lease.ready.ok) reason = lease.ready.pending ? 'fence-pending' : 'fence-failed'
            else if (typeof m === 'string') reason = 'no-sample'
            else if (m.sessionId !== saved.sessionId || m.terminal !== saved.terminal || m.tokens !== saved.tokens)
              reason = 'sample-changed'
            else {
              stage = 'resume-offer'
              if (await offer(cfg, env, m, false, lease, pending, preview)) return
              reason = 'offer-declined'
            }
            appendLifecycleEvent(cfg.eventLogDir, {
              ev: 'assessment-skip', identity: id, assessment: preview.id, stage, reason,
            }, { env })
            stage = 'restore-sleep'
            if (lease.ready.ok && (await restoreSleep(cfg, env, saved, lease))) drop(dir, key(id))
          } finally {
            lease.close()
          }
        })
      })
      stage = 'reap-check'
      if (d && !defer && !activeFor(cfg, id) && byId.has(id) && hostSessionAlive(id, env)) {
        await locked(id + '.ingress', 'reap-check', () =>
          locked(id, 'reap', async () => {
            if (
              activeFor(cfg, id) ||
              (hosting && token(cfg, env, id) !== hosting) ||
              (spent.has(id) && pending(id)) ||
              !readSessionStates(cfg).some((x) => x.identity === id && x.wokeAt === byId.get(id)?.wokeAt)
            )
              return
            const outcome = d.reap()
            if (outcome.action === 'reaped-idle') {
              stage = 'asleep'
              if (candidate && hasIdleReaped(cfg, id)) {
                miss = 'marker-read'
                const park = parkStamp(cfg, id)
                miss = 'snapshot-write'
                save(dir, sleeping(id), { ...candidate, park })
              } else if (outcome.reason !== OPERATOR_HALT_REASON) {
                appendLifecycleEvent(cfg.eventLogDir, {
                  ev: 'assessment-skip', identity: id, stage, reason: candidate ? 'marker-missing' : miss,
                }, { env })
              }
            }
            if (outcome.action !== 'alive') results.push(outcome)
          }),
        )
      }
    } catch (e) {
      appendLifecycleEvent(cfg.eventLogDir, {
        ev: 'assessment-skip', identity: id, stage,
        ...(e === busy ? { reason: 'busy' } : { reason: stage === 'asleep' ? miss : 'error', error: safeError(e) }),
      }, { env })
    }
  }
  return results
}

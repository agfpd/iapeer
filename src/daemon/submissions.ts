import { formatSentAt } from '../codec/index.ts'
import { err, ok } from '../core/errors.ts'
import { parseSessionName } from '../core/socket.ts'
import { IAPEER_VERSION } from '../core/version.ts'
import { resolveCallerIdentity, type ResolvedCaller } from '../identity/index.ts'
import { readAcceptance } from '../launch/acceptanceStore.ts'
import { hostSessionToken } from '../launch/ptyHost.ts'
import { isEphemeralPeer, isLaunchdManaged, type LifecycleConfig } from '../lifecycle/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import {
  compactDoneBaseline,
  transcriptCarriesEnvelope,
  composerQueuePollMs,
  composerQueueForceTimeoutMs,
  resolvePeerDeliveryTarget,
  composerStillBusy,
  routeSend,
  shouldQueueForComposer,
  type ComposerQueueRouteDeps,
  type RouteDeps,
} from '../transport/index.ts'
import { lateClaudeInput, nativeHash } from './submissionReview.ts'
import type { NoticeBoard } from './notices.ts'
import { appendDeliveryEvent } from './deliverylog.ts'
import { SubmissionStore, type Job, type Payload } from './submissionStore.ts'

/** Single consumer across both kinds of admission. Claim BEFORE any possible
 * paste. Only a composer hold or proven pre-input refusal can put a claim back. */
export function submissions(
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv,
  deps: RouteDeps,
  onDelivered: (caller: ResolvedCaller) => void,
  notifyReview: (caller: ResolvedCaller, target: string, id: string) => Promise<void>,
  board?: Pick<NoticeBoard, 'raise'>,
) {
  const store = new SubmissionStore(cfg.stateDir)
  let worker = ''
  const running = new Map<string, Promise<void>>()
  const warnAfter = composerQueueForceTimeoutMs(env)
  // Closing the listener and cancelling the timer do not join callbacks
  // already inside a route or supervision pass. Keep the journal open for
  // their leave() calls; otherwise active stays nonzero and even a clean
  // same-process restart sees a live worker forever.
  const leases = new Set<Promise<void>>()
  let closing = false
  const report = (requestId: string, to: string, state: string, reason?: string, deliveryId?: string) =>
    appendDeliveryEvent(cfg.eventLogDir, { ev: 'submission', requestId, to, state, reason, deliveryId })
  const queue: ComposerQueueRouteDeps = {
    enter: () => {
      if (!worker || closing) return
      const leave = store.enter(worker)
      if (!leave) return
      let done!: () => void
      const lease = new Promise<void>((resolve) => {
        done = resolve
      })
      leases.add(lease)
      return () => {
        if (!leases.delete(lease)) return
        try {
          leave()
        } finally {
          done()
        }
      }
    },
    hasPending: (identity) => !!store.depth(parseSessionName(identity)?.personality ?? ''),
    behind: (target) => !!store.depth(target),
    tryEnqueue: async (args) => {
      const { target, peer, caller, inflight, sentAt, topic } = args
      if (!(await shouldQueueForComposer(target, cfg.logDir, env)) && !store.depth(peer.personality)) return null
      if (args.validateSelection && !args.validateSelection()) return err('route changed; message NOT queued')
      const token = hostSessionToken(target.address, env, cfg.supervisorRunDir)
      if (!token || !inflight || !sentAt) return err('missing session or payload; message NOT queued')
      const result = store.admitLocal(caller.address, {
        caller: { personality: caller.personality, runtime: caller.runtime },
        senderCwd: caller.cwd,
        cwd: peer.cwd,
        input: {
          personality: peer.personality,
          runtime: inflight.explicitRuntime ? target.runtime : undefined,
          message: inflight.message,
          topic,
          attachments: inflight.attachments,
        },
        pinned: { runtime: target.runtime, token, sentAt, taskId: inflight.failoverTaskId },
      })
      const { requestId } = result
      if (result.state !== 'queued') {
        report(requestId, peer.personality, result.state, result.reason)
        return err(`submission ${result.state}: ${result.reason ?? 'conflict'}; message NOT queued`)
      }
      return ok({
        ok: true,
        delivered_to: { personality: peer.personality, runtime: target.runtime },
        woke: false,
        queued: true,
        queuedBy: 'composer',
        requestId,
        queueDepth: store.depth(peer.personality),
        ts: sentAt,
      })
    },
  }

  function proven(target: string, runtime: string, id: string) {
    const record = readAcceptance(cfg.supervisorRunDir!, id)
    return (
      record?.id === id &&
      record.identity === runtime + '-' + target &&
      record.status === 'delivered' &&
      !record.resolution
    )
  }

  async function processHead(job: Job) {
    // While an existing draft is visible do not repeatedly claim, spool
    // attachments, re-run quota selection or advance work clocks.
    if (job.held && job.runtime && job.holdToken) {
      const peer = findPeer(readPeersIndex({ env }), job.target)
      const live = peer && resolvePeerDeliveryTarget(job.target, job.runtime, peer, env)
      if (
        live?.ok &&
        hostSessionToken(live.value.address, env, cfg.supervisorRunDir) === job.holdToken &&
        (await composerStillBusy(live.value, cfg.logDir, env))
      ) {
        if (job.held === 1 && Date.now() - job.created >= warnAfter && store.warn(job.requestId))
          report(job.requestId, job.target, 'queued', 'composer-wait')
        return
      }
    }
    if (!store.claim(worker, job.requestId)) return
    const { requestId: id, target } = job
    let notify: ResolvedCaller | undefined
    let hash: string | undefined
    const finish = (state: 'review' | 'delivered', reason?: string, runtime?: string, proof?: string) => {
      store.finish(worker, id, state, reason, runtime, proof, reason === 'native-unconfirmed' ? hash : undefined)
      report(id, target, state, reason, proof)
      if (state === 'review' && notify && reason !== 'native-pending') {
        const leave = queue.enter?.()
        if (leave) {
          void notifyReview(notify, target, id)
            .finally(leave)
            .catch(() => {})
        }
      }
    }
    try {
      const p: Payload = JSON.parse(job.body)
      const index = readPeersIndex({ env })
      const peer = findPeer(index, target)
      const caller = resolveCallerIdentity(p.caller, index)
      if (p.pinned && caller.cwd === p.senderCwd) notify = caller
      if (p.pinned && hostSessionToken(p.pinned.runtime + '-' + target, env, cfg.supervisorRunDir) !== p.pinned.token)
        return finish('review', 'hosting-changed', p.pinned.runtime)
      if (job.holdToken && hostSessionToken(job.runtime + '-' + target, env, cfg.supervisorRunDir) !== job.holdToken)
        return finish('review', 'hosting-changed', job.runtime)
      if (
        !peer ||
        peer.cwd !== p.cwd ||
        caller.cwd !== p.senderCwd ||
        p.input.personality !== target ||
        peer.intelligence !== 'artificial' ||
        isLaunchdManaged(target, env) ||
        isEphemeralPeer(peer.cwd) ||
        (!p.pinned && (caller.intelligence !== 'natural' || caller.runtime !== 'telegram'))
      )
        return finish('review', 'route-changed')
      const pin = p.pinned ?? (job.holdToken ? { token: job.holdToken, runtime: job.runtime } : undefined)
      let held: { runtime: string; token: string } | undefined
      // A cold Claude wake can report success from mtime alone. Require
      // the same message-specific evidence as warm delivery.
      const baseline = peer.runtimes.includes('claude') ? compactDoneBaseline('claude', peer.cwd, { env }) : undefined
      let rendered = ''
      let refused = false
      let routeReason = 'route-unconfirmed'
      const result = await routeSend(caller, p.input, {
        ...deps,
        env,
        submission: {
          captureClaudeInput: (input) => {
            hash = nativeHash(input)
          },
          refusedBeforeInput: () => {
            refused = true
          },
          runtime: pin?.runtime,
          sentAt: p.pinned?.sentAt ?? formatSentAt(new Date(job.created)),
        },
        noteInflight: (note) => {
          rendered = note.rendered
          if (
            !hash &&
            note.runtime === 'claude' &&
            note.failoverTaskId &&
            rendered.includes(`[iapeer taskId=${note.failoverTaskId}]`)
          )
            hash = nativeHash(rendered)
          deps.noteInflight?.(note)
        },
        failoverTaskId: p.pinned?.taskId,
        composerQueue: {
          tryEnqueue: async ({ target: live }) => {
            const token = hostSessionToken(live.address, env, cfg.supervisorRunDir)
            if (!token || (pin && token !== pin.token)) {
              routeReason = 'hosting-changed'
              return err('hosting replaced')
            }
            if (await (pin ? composerStillBusy : shouldQueueForComposer)(live, cfg.logDir, env)) {
              held = { runtime: live.runtime, token }
              return err('composer occupied')
            }
            return hostSessionToken(live.address, env, cfg.supervisorRunDir) === token ? null : err('hosting changed')
          },
        },
      })
      if (held) return store.hold(worker, id, held.runtime, held.token)
      if (!result.ok) {
        if (refused && store.retryBeforeInput(worker, id)) return report(id, target, 'queued', 'retry-before-input')
        if (!refused && hash) return finish('review', 'native-unconfirmed', 'claude')
        return finish('review', refused ? 'refused-before-input' : routeReason, pin?.runtime)
      }
      const {
        delivered_to: { runtime },
        deliveryId,
        unconfirmed,
        queued,
      } = result.value
      if (runtime === 'codex') {
        if (!deliveryId || !proven(target, runtime, deliveryId))
          return finish('review', deliveryId ? 'native-pending' : 'receipt-missing', runtime, deliveryId)
      } else if (
        unconfirmed ||
        queued ||
        !['claude', 'opencode'].includes(runtime) ||
        (runtime === 'claude' &&
          result.value.woke &&
          (hash
            ? !lateClaudeInput(peer.cwd, job.created, hash, env)
            : !baseline || !rendered || !transcriptCarriesEnvelope(baseline, rendered, { env })))
      ) {
        return finish('review', 'native-unconfirmed', runtime, deliveryId)
      }
      finish('delivered', undefined, runtime, deliveryId)
      try {
        onDelivered(caller)
      } catch {
        /* never retry after native acceptance */
      }
    } catch {
      finish('review', 'dispatch-error')
    }
  }

  // One bounded evidence check per tick, round-robin; an unreadable review
  // cannot delay claims or monopolise reconciliation after restart.
  let resumeChecks = 0
  let pending: string[] = []
  const announced = new Set<string>()
  function reconcile() {
    if (!pending.length) {
      if (Date.now() < resumeChecks) return
      // Snapshot IDs only: sustained admission must not grow the scan or
      // starve early rows. Board TTL expiration isn't a new occurrence.
      pending = store.reviewIds().reverse()
      const live = new Set(pending)
      for (const id of announced) if (!live.has(id)) announced.delete(id)
      resumeChecks = Date.now() + 5000
    }
    const id = pending.pop()
    if (!id) return
    const row = store.review(id)
    if (!row) return
    const { requestId, target, runtime, reason, deliveryId, created } = row
    if (
      runtime === 'codex' &&
      reason === 'native-pending' &&
      deliveryId &&
      proven(target, runtime, deliveryId) &&
      store.resolve(requestId, 'delivered', deliveryId)
    )
      return report(requestId, target, 'delivered', 'native-reconciled', deliveryId)
    const payload: Payload & { nativeHash?: string } = JSON.parse(row.body)
    if (
      runtime === 'claude' &&
      reason === 'native-unconfirmed' &&
      payload.nativeHash &&
      lateClaudeInput(payload.cwd, created, payload.nativeHash, env) &&
      store.resolveNativeHash(requestId, payload.nativeHash)
    )
      return report(requestId, target, 'delivered', 'native-reconciled')
    if (reason === 'native-pending' && Date.now() - created < 120000) return
    if (announced.has(requestId)) return
    board?.raise({
      kind: 'submission-review',
      audience: 'operator',
      personality: target,
      runtime: runtime ?? payload.input.runtime ?? 'unknown',
      errorType: requestId,
      eventAtMs: created,
      content: `Review ${requestId} (${reason}) for ${target}${deliveryId ? ' deliveryId=' + deliveryId : ''}. Check native input and failover evidence. Do not resend.`,
    })
    announced.add(requestId)
  }

  function tick() {
    try {
      const c = store.control()
      if (!worker || worker !== c.worker) return
      // After transient disk failure, the worker may have returned without
      // being able to record a result. Never requeue an uncertain paste.
      for (const { requestId } of store.orphanClaims(running))
        store.finish(worker, requestId, 'review', 'storage-error')
      if (c.pause) return
      try {
        reconcile()
      } catch {
        /* retain review; independent of dispatch */
      }
      for (const job of store.heads()) {
        if (running.has(job.requestId)) continue
        const task = processHead(job)
          .catch(() => report(job.requestId, job.target, 'unknown', 'storage-error'))
          .finally(() => running.delete(job.requestId))
        running.set(job.requestId, task)
      }
    } catch {
      /* no claim without the journal; next tick retries storage, not the send */
    }
  }
  return {
    queue,
    start() {
      worker = store.register(IAPEER_VERSION)
      const timer = setInterval(tick, composerQueuePollMs(env))
      return async () => {
        clearInterval(timer)
        await Promise.allSettled([...running.values()])
        closing = true
        await Promise.all([...leases])
        store.unregister(worker)
        store.close()
      }
    },
  }
}

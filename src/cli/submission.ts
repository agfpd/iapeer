import { IAPEER_VERSION } from '../core/version.ts'
import { realpathSync } from 'node:fs'
import { isRuntime, isValidName, MAX_MESSAGE_LEN, MAX_TOPIC_LEN } from '../core/constants.ts'
import { resolveCallerIdentity, resolveIdentity } from '../identity/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { isEphemeralPeer, isLaunchdManaged, loadLifecycleConfig } from '../lifecycle/index.ts'
import { noteNatural } from '../lifecycle/assessment.ts'
import { planCopies } from '../transport/attachments.ts'
import { STAGE_BYTES } from '../daemon/submissionSchema.ts'
import { validateAttachments, type SendToPeerInput } from '../transport/index.ts'
import { sequence, SubmissionStore, type Receipt } from '../daemon/submissionStore.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function submissionCommand(
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  flags: Record<string, string | true>,
  id?: string,
  input?: SendToPeerInput,
  operator = false,
) {
  const cfg = loadLifecycleConfig(env)
  const print = (obj: unknown, exit = 0) => {
    out(JSON.stringify(obj) + '\n')
    return exit
  }
  const requestId = id && (uuid.test(id) || sequence(id)) ? id : ''
  const reject = (reason: string) => print({ requestId, state: 'not-accepted', reason }, 2)
  const exits: Partial<Record<Receipt['state'], number>> = {
    'not-accepted': 2,
    conflict: 3,
    expired: 4,
    retryable: 5,
    blocked: 6,
  }
  const receipt = (r: Receipt) => print(r, exits[r.state] ?? 0)
  if (operator && (env.PEER_IDENTITY || env.PEER_RUNTIME || env.PEER_PERSONALITY || !process.stdin.isTTY))
    throw Error('use a local operator terminal')
  if (!operator && !input && flags.protocol === true && flags['binary-only'] === true)
    return print({ version: 2, ready: false, ...(flags.dialog === true ? { dialog: 1 } : {}) })
  const upgrade = operator && flags['upgrade-v2'] === true
  const store = new SubmissionStore(cfg.stateDir, { upgrade })
  try {
    if (operator) {
      if (upgrade) return print({ version: 2, storeId: store.storeId })
      if (flags.list === true) return print(store.outstanding())
      if (flags.resume === true) {
        store.resumeVerified(IAPEER_VERSION)
        return print({ ready: store.ready() })
      }
      const outcome = flags.outcome
      if (!requestId || (outcome !== 'delivered' && outcome !== 'cancelled')) return reject('invalid-input')
      if (!store.resolve(requestId, outcome)) throw Error('not in review')
      return print({ requestId, state: outcome })
    }
    const index = readPeersIndex({ env })
    const local = resolveIdentity({ env })
    const caller = resolveCallerIdentity(local, index)
    if (realpathSync(local.cwd) !== realpathSync(caller.cwd)) throw Error('sender cwd mismatch')
    if (caller.runtime !== 'telegram' || caller.intelligence !== 'natural') throw Error('not a Telegram owner')
    if (!input && flags.protocol === true)
      return print({
        version: 2,
        ready: store.ready(),
        storeId: store.storeId,
        maxAccepted: store.maxAccepted(caller.address),
      })
    if (!requestId || flags.from !== undefined) return reject('invalid-input')
    if (!sequence(requestId)) {
      const old = store.status(caller.address, requestId)
      return receipt(old.reason === 'unknown-id' ? { requestId, state: 'expired' } : old)
    }
    if (flags['store-id'] !== store.storeId) return receipt({ requestId, state: 'blocked', reason: 'store-id' })
    if (!input)
      return receipt(
        flags.release === true ? store.release(caller.address, requestId) : store.status(caller.address, requestId),
      )
    const invalid = (reason: string) => receipt(store.admit(caller.address, requestId, reason))
    const { personality, message, runtime, topic } = input
    const sources = validateAttachments(input.attachments ?? [])
    if (
      !message ||
      !isValidName(personality) ||
      !sources.ok ||
      message.length > MAX_MESSAGE_LEN ||
      (topic && topic.length > MAX_TOPIC_LEN) ||
      (runtime !== undefined && !isRuntime(runtime)) ||
      flags.runtime === true ||
      flags.topic === true ||
      flags.attachment === true
    )
      return invalid('invalid-input')
    const peer = findPeer(index, personality)
    if (
      !peer ||
      peer.intelligence !== 'artificial' ||
      isEphemeralPeer(peer.cwd) ||
      isLaunchdManaged(personality, env) ||
      (runtime && !peer.runtimes.includes(runtime))
    )
      return invalid('invalid-target')
    let copies
    try {
      copies = planCopies(sources.value, personality, env, STAGE_BYTES)
    } catch (e) {
      if (['EIO', 'ENOSPC', 'EMFILE', 'ENFILE'].includes((e as any).code))
        return receipt({ requestId, state: 'retryable', reason: 'capacity' })
      return invalid('attachment-invalid')
    }
    const result = store.admit(
      caller.address,
      requestId,
      {
        caller: { personality: caller.personality, runtime: caller.runtime },
        senderCwd: caller.cwd,
        cwd: peer.cwd,
        input: { personality, message, topic, runtime, attachments: copies.paths },
      },
      () => copies.publish(store.stage),
    )
    if (result.state === 'queued' && cfg.assessmentDir) noteNatural(cfg.assessmentDir, personality)
    return receipt(result)
  } finally {
    store.close()
  }
}

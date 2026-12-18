import { IAPEER_VERSION } from '../core/version.ts'
import { realpathSync } from 'node:fs'
import { isRuntime, isValidName, MAX_MESSAGE_LEN, MAX_TOPIC_LEN } from '../core/constants.ts'
import { resolveCallerIdentity, resolveIdentity } from '../identity/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { isEphemeralPeer, isLaunchdManaged, loadLifecycleConfig } from '../lifecycle/index.ts'
import { noteNatural } from '../lifecycle/assessment.ts'
import { spoolAttachments, validateAttachments, type SendToPeerInput } from '../transport/index.ts'
import { SubmissionStore, type Receipt } from '../daemon/submissionStore.ts'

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
  const store = new SubmissionStore(cfg.stateDir)
  const print = (obj: unknown, exit = 0) => {
    out(JSON.stringify(obj) + '\n')
    return exit
  }
  const requestId = id && uuid.test(id) ? id : ''
  const reject = (reason: string) => print({ requestId, state: 'not-accepted', reason }, 2)
  const receipt = (r: Receipt) => print(r, r.state === 'not-accepted' ? 2 : r.state === 'conflict' ? 3 : 0)
  try {
    if (operator) {
      if (env.PEER_IDENTITY || env.PEER_RUNTIME || env.PEER_PERSONALITY || !process.stdin.isTTY)
        throw Error('use a local operator terminal')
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
    if (!input && flags.protocol === true) return print({ version: 1, ready: store.ready() })
    if (flags.from !== undefined || !requestId) return reject('invalid-input')
    const index = readPeersIndex({ env })
    const local = resolveIdentity({ env })
    const caller = resolveCallerIdentity(local, index)
    if (realpathSync(local.cwd) !== realpathSync(caller.cwd)) throw Error('sender cwd mismatch')
    if (caller.runtime !== 'telegram' || caller.intelligence !== 'natural') throw Error('not a Telegram owner')
    if (!input) return receipt(store.status(caller.address, requestId))
    // Never tell a bridge to discard an already accepted item just
    // because its local attachment or target disappeared on a retry.
    const invalid = (reason: string) =>
      store.status(caller.address, requestId).state === 'not-accepted'
        ? reject(reason)
        : receipt({ requestId, state: 'conflict' })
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
    const copies = spoolAttachments(sources.value, personality, env)
    if (!copies.ok) return invalid('attachment-invalid')
    const result = store.admit(caller.address, requestId, {
      caller: { personality: caller.personality, runtime: caller.runtime },
      senderCwd: caller.cwd,
      cwd: peer.cwd,
      input: { personality, message, topic, runtime, attachments: copies.value.paths },
    })
    if (result.state === 'queued' && cfg.assessmentDir) noteNatural(cfg.assessmentDir, personality)
    return receipt(result)
  } finally {
    store.close()
  }
}

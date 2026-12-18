import { spawnSync } from 'node:child_process'
import { SubmissionStore } from '../daemon/submissionStore.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { ensureExecutableSignature } from '../install/signature.ts'
import { iapeerPrevBinPath } from '../install/index.ts'

type Env = NodeJS.ProcessEnv

// Before .184 even a successful restart cannot consume the new journal.
export function supportsQueue(version: string) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return !!parts && (+parts[1]! > 0 || +parts[2]! > 4 || (+parts[2]! === 4 && +parts[3]! >= 184))
}

export function previousSupportsQueue(env: Env) {
  const file = iapeerPrevBinPath(env)
  ensureExecutableSignature(file, { env, repair: false })
  const probe = spawnSync(file, ['submission', '--protocol', '--binary-only'], { encoding: 'utf8', env, timeout: 5000 })
  if (probe.status !== 0) return false
  try {
    return JSON.parse(probe.stdout).version === 2
  } catch {
    return false
  }
}

// Atomic close-before-check. The daemon, not this process, owns all sends.
// New submissions can commit even while the daemon socket does not exist.
export async function withQueueHandoff<T>(
  env: Env,
  action: (mark: (version?: string) => void) => Promise<T>,
  opts: { timeout?: number; legacy?: boolean } = {},
) {
  const store = new SubmissionStore(loadLifecycleConfig(env).stateDir)
  try {
    const { id, previous, oldWorker } = store.pause()
    let switching = false
    let verified = false
    let expected: string | undefined
    try {
      const deadline = Date.now() + (opts.timeout ?? 90000)
      while (!store.drained(id)) {
        if (Date.now() >= deadline) throw Error('active submissions did not drain; no binary change')
        await Bun.sleep(100)
      }
      const result = await action((version) => {
        switching = true
        expected = version
      })
      if (switching && !opts.legacy) {
        const deadline = Date.now() + 5000
        for (;;) {
          const c = store.control()
          if (c.pause !== id) throw Error('maintenance ownership changed')
          if (c.worker && c.worker !== oldWorker && (!expected || c.version === expected) && store.workerAlive()) {
            verified = true
            break
          }
          if (Date.now() >= deadline)
            throw Error('replacement submission worker not registered; queue paused, retry update --force or rollback')
          await Bun.sleep(50)
        }
      }
      return result
    } finally {
      // If activation failed, don't let an unverified worker start sending.
      // A subsequent operator transition can reclaim a dead updater's pause.
      if (!switching) store.resume(id, previous)
      else if (verified) store.resume(id)
      else if (opts.legacy) store.freeze(id)
    }
  } finally {
    store.close()
  }
}

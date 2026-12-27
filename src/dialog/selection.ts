// Read-only consumers must distinguish a pre-W29 host (legacy evidence)
// from a managed host whose evidence is missing/ambiguous (NO evidence).
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultRunDir, readPidFile, servePath } from '../supervisor/paths.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { codexParentMeta, fileKey } from '../launch/codexTurn.ts'
import { readFirstLine } from '../launch/adapters/transcriptTail.ts'
import { bindingsPath, latestBinding, liveHostToken } from './binding.ts'
import type { DialogBinding } from './types.ts'

/** Check the immutable session header and inode on every observation.
 * The stored pin, never the content, names the one candidate to inspect. */
export function boundRollout(b: DialogBinding, home: string, cwd: string) {
  try {
    if (!b.fileKey || !b.threadId || realpathSync(b.cwd) !== realpathSync(cwd)) return
    if (!realpathSync(b.path).startsWith(realpathSync(join(home, 'sessions')) + '/')) return
    const st = lstatSync(b.path)
    if (!st.isFile() || fileKey(st) !== b.fileKey || st.size < (b.observedTo ?? b.from)) return
    const meta = JSON.parse(readFirstLine(b.path) ?? '{}')
    if (!codexParentMeta(meta, b.threadId) || realpathSync(meta.payload.cwd) !== realpathSync(cwd)) return
    return { path: b.path, mt: st.mtimeMs, size: st.size, meta }
  } catch { return }
}

const legacyPath = (dir: string, id: string) => join(dirname(bindingsPath(dir, id)), 'legacy-after.json')

function spec(dir: string, id: string) {
  try { return JSON.parse(readFileSync(servePath(dir, id), 'utf8')) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
}
export function legacyHostToken(dir: string, id: string) {
  try {
    const token = liveHostToken(dir, id)
    if (!token) return
    const current = spec(dir, id)
    if (current?.env?.IAPEER_CODEX_DIALOG === '1' || current?.env?.PEER_IDENTITY !== id ||
        current.env.PEER_RUNTIME !== 'codex' || !Array.isArray(current.argv) || !current.argv.length ||
        current.argv.some((arg: string) => arg === '--remote' || arg.startsWith('--remote='))) return
    const last = latestBinding(dir, id)
    if ((!last && existsSync(bindingsPath(dir, id))) || token === last?.hostToken) return
    if (token === liveHostToken(dir, id)) return token
  } catch { /* missing or unreadable proof is not a legacy grant */ }
}

/** Downgrade A (managed) → B (embedded) → upgrade while B is alive.
 * Remember that A has been superseded even after the old supervisor unlinks
 * its own serve/pid files. Never mark the whole identity: the next selected
 * root C starts a new epoch. This write belongs to daemon/launch, never a
 * reader or a sweep with a process-global environment. */
export function markLegacyDialogHost(dir: string, id: string) {
  const last = latestBinding(dir, id)
  if (!last) return
  const hostToken = legacyHostToken(dir, id)
  if (hostToken) writeFileAtomic(legacyPath(dir, id), JSON.stringify({
    generation: last.generation, epoch: last.epoch, hostToken,
  }) + '\n')
}

export function markLegacyDialogHosts(dir: string) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('codex-') || !name.endsWith('.serve.json')) continue
    markLegacyDialogHost(dir, name.slice(0, -'.serve.json'.length))
  }
}

/** Last TUI selection, including its closed binding for sleep/resume. A
 * stale or corrupt managed pin cannot authorize a scan for another thread. */
export function selectedDialog(env: NodeJS.ProcessEnv, identity: string, runDir = defaultRunDir(env)): DialogBinding | null | undefined {
  try {
    const last = latestBinding(runDir, identity)
    const current = spec(runDir, identity)
    if (current?.env?.IAPEER_CODEX_DIALOG === '1') {
      const pid = readPidFile(runDir, identity)
      return last && last.to == null && pid && last.hostToken === 'host:' + pid.pid + ' ' + pid.token ? last : null
    }
    if (!last) return existsSync(bindingsPath(runDir, identity)) ? null : undefined
    if (current) return legacyHostToken(runDir, identity) ? undefined : null
    const path = legacyPath(runDir, identity)
    if (existsSync(path)) {
      const marker = JSON.parse(readFileSync(path, 'utf8'))
      if (marker.generation === last.generation && marker.epoch === last.epoch) return undefined
    }
    // After a clean closure no writer owns this interval any more. The
    // original [from,to) remains historical evidence, not a grant to resume
    // a conversation extended elsewhere while this peer was asleep.
    if (last.to != null && last.fileKey && lstatSync(last.path).size !== last.to) delete last.fileKey
    return last
  } catch { return null }
}

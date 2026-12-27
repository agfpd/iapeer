// The supervisor alone observes the TUI's successful user-thread selection.
// A path, mtime or a thread loaded by a different app-server client is never a grant.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isValidName } from '../core/constants.ts'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { defaultRunDir, pidStartToken, readPidFile } from '../supervisor/paths.ts'
import { codexParentMeta, fileKey } from '../launch/codexTurn.ts'
import { readFirstLine } from '../launch/adapters/transcriptTail.ts'
import type { DialogBinding } from './types.ts'

type Index = {
  version: 1; identity: string; generation: string; active: string | null; intervals: DialogBinding[]
  blocked?: 'subagent-view'
}

function peer(identity: string) {
  if (!identity.startsWith('codex-') || !isValidName(identity.slice(6))) throw Error('invalid dialog identity')
  return identity.slice(6)
}

export function bindingsPath(runDir: string, identity: string) {
  peer(identity)
  return join(runDir, 'dialog', identity, 'bindings.json')
}

const uint = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
export function readIndex(runDir: string, identity: string): Index {
  const data: Index = JSON.parse(readFileSync(bindingsPath(runDir, identity), 'utf8'))
  const epochs = new Set<string>()
  if (data.version !== 1 || data.identity !== identity || !isDeliveryUuid(data.generation) ||
      !Array.isArray(data.intervals) || (data.active !== null && !isDeliveryUuid(data.active))) throw Error('bad dialog index')
  for (const b of data.intervals) {
    if (b.identity !== identity || b.peer !== peer(identity) || !isDeliveryUuid(b.generation) ||
        !isDeliveryUuid(b.epoch) || epochs.has(b.epoch) || !isDeliveryUuid(b.threadId) ||
        !isAbsolute(b.path) || !isAbsolute(b.cwd) || !/^host:[1-9]\d* .+/.test(b.hostToken) ||
        !uint(b.ownerPid) || !uint(b.tuiPid) || !b.ownerToken || !b.tuiToken ||
        !uint(b.startedAt) || !uint(b.from) || !uint(b.observedTo) || b.observedTo < b.from ||
        (b.fileKey !== undefined && !/^\d+:\d+$/.test(b.fileKey)) ||
        (b.epoch === data.active
          ? b !== data.intervals.at(-1) || b.generation !== data.generation || b.endedAt != null || b.to != null
          : !uint(b.endedAt) || b.to !== b.observedTo)) throw Error('bad dialog interval')
    epochs.add(b.epoch)
  }
  if (data.active && !epochs.has(data.active)) throw Error('missing active interval')
  return data
}

function inspect(b: DialogBinding) {
  const st = lstatSync(b.path)
  if (!st.isFile() || (b.fileKey && fileKey(st) !== b.fileKey) || st.size < (b.observedTo ?? b.from))
    throw Error('rollout replaced or truncated')
  const meta = JSON.parse(readFirstLine(b.path) ?? 'null')
  if (!codexParentMeta(meta, b.threadId) || realpathSync(meta.payload.cwd) !== realpathSync(b.cwd))
    throw Error('not the selected parent')
  return st
}

export function verifiedBinding(b: DialogBinding) {
  if (!b.fileKey) return false
  try { inspect(b); return true } catch { return false }
}

// A retired file can be archived/deleted. Preserve its position and identity,
// but strip its read grant. Never promote an older binding over a failed one.
export function readBindings(runDir: string, identity: string): DialogBinding[] {
  try {
    return readIndex(runDir, identity).intervals.map(b => {
      if (b.fileKey && !verifiedBinding(b)) delete b.fileKey
      return b
    })
  } catch { return [] }
}

export function latestBinding(runDir: string, identity: string) {
  try {
    const b = readIndex(runDir, identity).intervals.at(-1)
    if (b?.fileKey && !verifiedBinding(b)) delete b.fileKey
    return b
  } catch { return undefined }
}

export function liveHostToken(runDir: string, identity: string) {
  const host = readPidFile(runDir, identity)
  return host?.token && pidStartToken(host.pid) === host.token ? 'host:' + host.pid + ' ' + host.token : undefined
}

export function liveBinding(runDir: string, b: DialogBinding) {
  return b.to == null && b.hostToken === liveHostToken(runDir, b.identity) &&
    pidStartToken(b.tuiPid) === b.tuiToken && pidStartToken(b.ownerPid) === b.ownerToken
}

export function subagentView(runDir:string, identity:string) {
  try {
    const idx = readIndex(runDir,identity)
    const b = idx.intervals.at(-1)
    return idx.blocked === 'subagent-view' && !idx.active && !!b && b.generation === idx.generation &&
      b.hostToken === liveHostToken(runDir,identity)
  } catch { return false }
}

export function activeBinding(runDir: string, identity: string) {
  try {
    const idx = readIndex(runDir, identity), b = idx.intervals.at(-1)
    if (b && idx.active === b.epoch && liveBinding(runDir, b) && (!b.fileKey || verifiedBinding(b))) return b
  } catch { /* no proof */ }
}

function ref(runDir: string, key: string) {
  return join(runDir, 'dialog', 'refs', key)
}
function byRef(runDir: string, key: string) {
  return readFileSync(ref(runDir, key), 'utf8')
}
export function bindingForChild(pid: number, cwd: string, env: NodeJS.ProcessEnv, runDir = defaultRunDir(env)) {
  if (!uint(pid) || !pid) return
  try {
    const b = activeBinding(runDir, byRef(runDir, String(pid)))
    if (b && (pid === b.ownerPid || pid === b.tuiPid) && realpathSync(cwd) === realpathSync(b.cwd)) return b
  } catch { /* unbound */ }
}
export function bindingForFile(path: string, env: NodeJS.ProcessEnv, runDir = defaultRunDir(env)) {
  try {
    const id = basename(path).slice(-42, -6)
    if (!isDeliveryUuid(id)) return
    const b = readIndex(runDir, byRef(runDir, id)).intervals.findLast(x => x.threadId === id && x.path === path)
    if (b && verifiedBinding(b)) return b
  } catch { /* unbound */ }
}

export class BindingWriter {
  private readonly index: Index
  private readonly dest: string
  private readonly token: string
  private dirty = false
  private previous?: { key: string; size: number }
  current?: DialogBinding

  constructor(private runDir: string, private identity: string, private cwd: string, private codexHome: string) {
    const token = pidStartToken(process.pid)
    if (!token) throw Error('unverifiable supervisor pid')
    this.token = 'host:' + process.pid + ' ' + token
    this.dest = bindingsPath(runDir, identity)
    mkdirSync(dirname(this.dest), {recursive: true, mode: 0o700})
    mkdirSync(dirname(ref(runDir, 'x')), {recursive: true, mode: 0o700})
    const old = existsSync(this.dest) ? readIndex(runDir, identity) : undefined
    if (old?.active) {
      const last = old.intervals.at(-1)!
      // Never import bytes that arrived while there was no witness.
      last.endedAt = Date.now()
      last.to = last.observedTo
    }
    this.index = {version: 1, identity, generation: crypto.randomUUID(), active: null, intervals: old?.intervals ?? []}
    this.save()
  }

  private save() {
    // A delayed shutdown of an old host cannot publish into its successor.
    const host = readPidFile(this.runDir, this.identity)
    if (host && this.token !== 'host:' + host.pid + ' ' + host.token) {
      const token = pidStartToken(host.pid)
      if (token === host.token) throw Error('different host')
      if (!token) {
        try { process.kill(host.pid, 0); throw Error('unverifiable host') }
        catch (e: any) { if (e.code !== 'ESRCH') throw e }
      }
    }
    writeFileAtomic(this.dest, JSON.stringify(this.index))
    this.dirty = false
  }

  select(s: { threadId: string; path: string; ownerPid: number; tuiPid: number }): DialogBinding {
    this.clear()
    const ownerToken = pidStartToken(s.ownerPid), tuiToken = pidStartToken(s.tuiPid)
    const base = resolve(this.codexHome, 'sessions') + '/'
    if (!ownerToken || !tuiToken || !isDeliveryUuid(s.threadId) || !isAbsolute(s.path) ||
        !resolve(s.path).startsWith(base) || !s.path.endsWith(s.threadId + '.jsonl')) throw Error('unverifiable TUI selection')
    const b: DialogBinding = { threadId:s.threadId, path:s.path, ownerPid:s.ownerPid, tuiPid:s.tuiPid,
      generation: this.index.generation, epoch: crypto.randomUUID(), peer: peer(this.identity), identity: this.identity,
      cwd: this.cwd, hostToken: this.token, ownerToken, tuiToken, from: 0, observedTo: 0, startedAt: Date.now() }
    if (existsSync(b.path) && lstatSync(b.path).size > 0) {
      const st = this.check(b)
      b.fileKey = fileKey(st)
      b.from = b.observedTo = st.size
      this.previous = {key:b.fileKey, size:st.size}
    }
    const refPath = ref(this.runDir, b.threadId)
    if (existsSync(refPath) && byRef(this.runDir,b.threadId) !== this.identity) throw Error('foreign root identity')
    for (const key of [b.threadId, String(s.ownerPid), String(s.tuiPid)]) writeFileAtomic(ref(this.runDir, key), this.identity)
    this.index.intervals.push(b)
    this.index.active = b.epoch
    this.save()
    return this.current = b
  }

  private check(b: DialogBinding) {
    if (!realpathSync(b.path).startsWith(realpathSync(join(this.codexHome,'sessions')) + '/')) throw Error('foreign rollout')
    return inspect(b)
  }

  // A cached child view revokes *input* until the next hosting. The last
  // confirmed parent remains a read-only witness of work already underway:
  // only advance its observed prefix, never adopt the child's file or grant
  // the active epoch again. The final bound is sealed at owner shutdown.
  suspendChild() {
    if (this.current || this.index.blocked) return
    this.index.blocked = 'subagent-view'
    this.save()
  }

  refresh() {
    const b = this.current ?? (this.index.blocked ? this.index.intervals.at(-1) : undefined)
    if (!b) return
    if (!this.current && (b.generation !== this.index.generation || !b.fileKey)) return
    if (!b.fileKey && !existsSync(b.path)) return
    const st = lstatSync(b.path)
    if (!b.fileKey && st.isFile() && !st.size) return
    if (this.previous?.key === fileKey(st) && this.previous.size === st.size && !this.dirty) return
    const snap = this.check(b)
    b.observedTo = snap.size
    if (!this.current) {
      b.to = b.observedTo
      b.endedAt = Date.now()
    }
    b.fileKey = fileKey(snap)
    this.previous = {key:b.fileKey, size:snap.size}
    this.dirty = true
    this.save()
  }

  clear() {
    const b = this.current
    if (!b) {
      if (this.index.blocked) this.refresh()
      return
    }
    try { this.refresh() } finally {
      b.endedAt = Date.now()
      b.to = b.observedTo
      this.current = this.previous = undefined
      this.index.active = null
      this.save()
    }
  }
}

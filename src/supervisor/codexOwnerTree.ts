// Codex app-server and its tools are not PTY descendants. Keep the existing
// PTY-only teardown strict. This witness is rooted solely at the guard's
// verified child. No command, group, tty or cwd is an ownership signal.
import { dlopen, ptr } from 'bun:ffi'

const libproc = () => dlopen('/usr/lib/libproc.dylib', {
  proc_listchildpids: {args:['i32','ptr','i32'], returns:'i32'},
  proc_pidinfo: {args:['i32','i32','u64','ptr','i32'], returns:'i32'},
}).symbols
let lib: ReturnType<typeof libproc> | undefined

// macOS <sys/proc_info.h>, PROC_PIDTBSDINFO. Unlike ps lstart, the birth
// tuple distinguishes PID reuse within a second. Unsupported ABI -> no grant.
export function procBirth(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2 || process.platform !== 'darwin') return
  const buf = Buffer.alloc(136)
  lib ??= libproc()
  if (lib.proc_pidinfo(pid, 3, 0n, ptr(buf), buf.length) !== buf.length ||
      buf.readUInt32LE(12) !== pid || buf.readUInt32LE(20) !== process.getuid?.()) return
  const sec = buf.readBigUInt64LE(120), us = buf.readBigUInt64LE(128)
  if (!sec || us > 999999n) return
  return {pid, parent:buf.readUInt32LE(16), token:sec + ':' + us}
}

type Birth = NonNullable<ReturnType<typeof procBirth>>

function descendants(root: Birth) {
  const found: Birth[] = []
  const seen = new Set([root.pid, process.pid])
  function visit(p: Birth) {
    const pids = new Int32Array(1024)
    const count = lib!.proc_listchildpids(p.pid, ptr(pids), pids.byteLength)
    if (count <= 0 || procBirth(p.pid)?.token !== p.token) return
    for (const id of pids.subarray(0, count)) {
      if (seen.has(id)) continue
      const c = procBirth(id)
      if (c?.parent !== p.pid || procBirth(p.pid)?.token !== p.token) continue
      seen.add(id)
      visit(c)
      found.push(c)
    }
  }
  visit(root)
  return found
}

function stop(p: Birth) {
  if (procBirth(p.pid)?.token === p.token) {
    try { process.kill(p.pid,'SIGKILL') } catch { /* exited */ }
  }
}

export class OwnerTree {
  private readonly root: Birth
  private last: Birth[] = []
  constructor(pid: number, guardPid: number) {
    const root = procBirth(pid)
    if (root?.parent !== guardPid) throw Error('unverified Codex owner ancestry')
    this.root = root
  }
  get live() { return procBirth(this.root.pid)?.token === this.root.token }

  // If the owner itself dies, descendants lose their PPID immediately. Keep
  // only the last complete sample, not a history of once-related processes.
  // A fork + orphan entirely between samples is not provable and never adopted.
  sample() {
    const current = descendants(this.root)
    if (this.live) this.last = current
  }
  stopTools() {
    const observed = this.live ? descendants(this.root) : []
    for (const p of observed) stop(p)
    for (const p of this.last) stop(p)
    this.last = []
  }
  // Called only when the actual guard child has exited unexpectedly.
  stopOrphan() {
    if (!this.live) return
    this.stopTools()
    stop(this.root)
  }
}

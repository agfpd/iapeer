// Session-file reading — the ONE place that knows how to get evidence out of a runtime's own
// session JSONL (claude transcript / codex rollout). Shared by every cwd-attributed detector:
// mutewatch (docs/19), turnwatch (docs/15 §Activity).
//
// WHY THIS MODULE EXISTS — a bug, measured on real bytes 16.07.2026.
//
// Both detectors need two slices of a session file: the TAIL (where the evidence is) and, for
// codex, the HEAD (where `session_meta` states the cwd that attributes the file to a peer). The
// head was read as a FIXED 64 KB slice. That is wrong, and it failed silently:
//
//   `session_meta` is ONE line, and it carries the session's composed doctrine — so its size
//   scales with the peer's own instructions. Measured on this host: 45 KB for one peer, 65 KB
//   for another, and **79 KB** for another. A 64 KB slice cuts that line mid-JSON, the parse
//   throws, no cwd is ever found, and the file is treated as unattributable — i.e. as a human's
//   own session. The peer VANISHES from the detector entirely.
//
// The failure mode is the nastiest kind: no error, no log, no partial result — a real peer that
// simply never appears, and the bigger its doctrine the more certainly it disappears. It was
// invisible in tests because fixtures have small metas; it surfaced only against the live tree,
// where the peer with the largest doctrine was the one silently missing.
//
// THE RULE: never slice a line at a fixed size to parse it. Read the LINE. `readFirstLine`
// scans forward until the first newline (bounded), so it is correct at any doctrine size and
// costs one extra chunk read only for the files that need it.

import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { codexParentMeta, fileKey } from '../launch/codexTurn.ts'
import type { DialogBinding } from '../dialog/types.ts'
import { readIndex } from '../dialog/binding.ts'
import { boundRollout, selectedDialog } from '../dialog/selection.ts'

export interface DialogWatchScope {
  env?: NodeJS.ProcessEnv
  supervisorRunDir?: string
  dialogPeers?: Array<{ personality: string; cwd: string }>
}

/** One selection per registered endpoint per sweep. Do not let a same-cwd
 * CLI or an older root win by timestamp, even while the new file is lazy.
 * Two registered peers may legitimately have the very same cwd. */
export function dialogWatch(scope: DialogWatchScope, onSelect?: (peer: string, b: DialogBinding | null) => void) {
  const managed = new Set<string>()
  const files = new Map<string, DialogBinding | null>()
  const threads = new Map<string, DialogBinding | null>()
  const canonical = (p: string) => { try { return realpathSync(p) } catch { return p } }
  if (scope.env) for (const { personality, cwd } of scope.dialogPeers ?? []) {
    const b = selectedDialog(scope.env, 'codex-' + personality, scope.supervisorRunDir)
    if (b === undefined) continue
    managed.add(personality)
    onSelect?.(personality, b)
    if (!b?.fileKey || b.peer !== personality || canonical(b.cwd) !== canonical(cwd)) continue
    const file = canonical(b.path)
    files.set(file, files.has(file) ? null : b)
    threads.set(b.threadId, threads.has(b.threadId) ? null : b)
  }
  return { managed, threads, get: (path: string) => files.size ? files.get(canonical(path)) : undefined }
}

/** Chunk size for the forward scan. One read covers the common case. */
const HEAD_CHUNK_BYTES = 64 * 1024

/** Session anchor, not the current event cwd (Bash cd changes the latter). Read from
 * the beginning even when the turn/error evidence is in a tail slice. No usable
 * main-chain cwd inside the bounded prefix means no attribution, never a tail fallback. */
export function readClaudeSessionCwd(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(HEAD_CHUNK_BYTES)
    const decoder = new StringDecoder('utf8')
    let pending = ''
    let offset = 0
    while (offset < MAX_FIRST_LINE_BYTES) {
      const got = readSync(fd, buf, 0, Math.min(buf.length, MAX_FIRST_LINE_BYTES - offset), offset)
      if (!got) break
      offset += got
      pending += decoder.write(buf.subarray(0, got))
      const lines = pending.split('\n')
      pending = lines.pop()!
      // A final unterminated JSON record is also usable, but a bounded cut is not.
      if (offset >= fstatSync(fd).size) { lines.push(pending); pending = '' }
      for (const line of lines) {
        try {
          const d = JSON.parse(line)
          if (d.isSidechain !== true && typeof d.cwd === 'string' && d.cwd) return d.cwd
        } catch { /* malformed/non-record prefix is not identity evidence */ }
      }
    }
  } catch { /* unreadable session: fail closed */ }
  finally { if (fd !== undefined) closeSync(fd) }
  return undefined
}

/**
 * Upper bound on the first line. Generous on purpose — a doctrine can grow, and the cost of
 * being wrong is a peer disappearing, while the cost of a larger bound is one read of a file
 * we are already reading. A line longer than this yields '' (unattributable) rather than a
 * truncated parse that would lie.
 */
export const MAX_FIRST_LINE_BYTES = 4 * 1024 * 1024

function firstLine(fd: number, size: number, maxBytes: number): string {
  const limit = Math.min(size, maxBytes)
  const chunks: Buffer[] = []
  let off = 0
  while (off < limit) {
    const buf = Buffer.allocUnsafe(Math.min(HEAD_CHUNK_BYTES, limit - off))
    const got = readSync(fd, buf, 0, buf.length, off)
    if (!got) return ''
    const chunk = buf.subarray(0, got)
    const nl = chunk.indexOf(10)
    chunks.push(nl < 0 ? chunk : chunk.subarray(0, nl))
    if (nl >= 0) return Buffer.concat(chunks).toString('utf8')
    off += got
  }
  return off === size ? Buffer.concat(chunks).toString('utf8') : ''
}

/**
 * The file's FIRST LINE (without the trailing newline), read forward in bounded chunks.
 * Returns '' if the bound is hit before a newline — the honest "cannot read it" rather than a
 * fragment. Never throws.
 */
export function readFirstLine(path: string, maxBytes = MAX_FIRST_LINE_BYTES): string {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    return firstLine(fd, fstatSync(fd).size, maxBytes)
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* best-effort */
      }
    }
  }
}

export interface CodexOwner { cwd: string; sessionId?: string }

/** Only physical line one describes this rollout. A child can inherit the
 * parent's cwd, session_id and even a second, complete parent header. */
export function codexRolloutOwner(text: string, dialogRoot?: string): CodexOwner | null {
  try {
    const nl = text.indexOf('\n')
    const row = JSON.parse(nl < 0 ? text : text.slice(0, nl))
    if (!codexParentMeta(row, dialogRoot) || !row.payload.cwd) return null
    const { cwd, session_id, id } = row.payload
    return { cwd, sessionId: typeof session_id === 'string' ? session_id : typeof id === 'string' ? id : undefined }
  } catch { return null }
}

/** Use the same descriptor for identity and evidence. Normally read just
 * one tail; turn-watch can request older blocks until it finds a boundary.
 * Carry the cut row as bytes so a split marker is parsed exactly once. */
export function readCodexWatch<T>(
  path: string, blockBytes: number, parse: (text: string, owner: CodexOwner) => T | null, budget = blockBytes,
  binding?: DialogBinding,
): T | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const st = fstatSync(fd)
    if (binding && (binding.path !== path || binding.fileKey !== fileKey(st))) return null
    let end = binding?.observedTo ?? st.size
    if (end > st.size) return null
    const owner = codexRolloutOwner(firstLine(fd, end, MAX_FIRST_LINE_BYTES), binding?.threadId)
    if (!owner) return null
    const floor = Math.max(binding?.from ?? 0, end - budget)
    let carry: Buffer[] = []
    while (end > floor) {
      const start = Math.max(floor, end - blockBytes)
      // At the budget edge also read the preceding byte: an exact row start counts.
      const off = start === floor && start > 0 ? start - 1 : start
      const block = Buffer.allocUnsafe(end - off)
      if (readSync(fd, block, 0, block.length, off) !== block.length) return null
      end = start
      const nl = start ? block.indexOf(10) : -1
      if (start && nl < 0) {
        carry.unshift(block)
        continue
      }
      const rows = block.subarray(nl + 1)
      const result = parse((carry.length ? Buffer.concat([rows, ...carry]) : rows).toString('utf8'), owner)
      if (result !== null) return result
      carry = nl > 0 ? [block.subarray(0, nl)] : []
    }
  } catch { /* an unreadable rollout is not evidence */ }
  finally { if (fd !== undefined) closeSync(fd) }
  return null
}

/** Listing only. Growth after close revokes resume, not the witnessed
 * [from,to) history. Never return a file, a grant or a live turn state. */
export function closedCodexActivityMs(env: NodeJS.ProcessEnv, runDir: string, peer: string, cwd: string): number | null {
  const id = 'codex-' + peer
  const selected = selectedDialog(env, id, runDir)
  if (selected?.to == null || selected.fileKey || selected.from === selected.to) return null
  try {
    // Revalidate the journal's original pin, not a replacement at the same
    // path, an older epoch, or a different rollout sharing this cwd.
    const b = readIndex(runDir, id).intervals.at(-1)
    if (!b || b.epoch !== selected.epoch || b.to !== selected.to) return null
    const home = env.CODEX_HOME || join(env.HOME || homedir(), '.codex')
    const file = boundRollout(b, home, cwd)
    if (!file || file.size <= b.to) return null

    let tail = true
    return readCodexWatch(b.path, 128 * 1024, text => {
      const rows = text.split('\n')
      if (tail) rows.pop() // a row cut by closure is not a witnessed record
      tail = false
      for (const line of rows.reverse()) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        if (row?.type !== 'event_msg' && row?.type !== 'response_item') continue
        if (row.payload?.thread_id != null && row.payload.thread_id !== b.threadId) continue
        const ms = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : row.timestamp
        if (Number.isFinite(ms)) return ms
      }
      return null
    }, 4 * 1024 * 1024, b)
  } catch { return null }
}

export interface SessionSlices {
  /** The last `tailBytes` of the file — where every detector's evidence lives. */
  tail: string
  /** The file's first line, when the tail did not already contain the file start. Empty
   *  otherwise (the tail already has it) or when it could not be read. */
  head: string
}

/**
 * Read a session file's tail plus, when the tail cut the start away, its first line.
 * Returns null for an empty/unreadable file. Never throws — a detector sweep must survive any
 * file on disk.
 */
export function readSessionSlices(path: string, tailBytes: number, expectedKey?: string): SessionSlices | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const st = fstatSync(fd)
    if (expectedKey && expectedKey !== fileKey(st)) return null
    const size = st.size
    if (size <= 0) return null
    const off = Math.max(0, size - tailBytes)
    const buf = Buffer.alloc(size - off)
    readSync(fd, buf, 0, buf.length, off)
    const tail = buf.toString('utf8')
    closeSync(fd)
    fd = null
    // Only when the tail cut the start away does the first line need its own read.
    const head = off > 0 ? readFirstLine(path) : ''
    return { tail, head }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* best-effort */
      }
    }
  }
}

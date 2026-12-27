// Shared file snapshot for native evidence. The index never supplies identity:
// the caller still has to check the receipt, header, selection and exact input.
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type BigIntStats } from 'node:fs'

const CHUNK = 256 * 1024
const MAX_LINE = 16 * 1024 * 1024
// Anchor the old negative-evidence window to the receipt, not the moving
// EOF: appending more work must not slide a pre-paste duplicate out of it.
const MIN_WINDOW = 16 * 1024 * 1024

// Positions are byte offsets (including any CR, excluding the terminating LF).
// No partial JSON, lossy UTF-8 or skipped oversized records.
function* codexRecords(fd: number, end: number, from: number) {
  const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - from))
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let skip = from !== 0
  let parts: Buffer[] = []
  let start = from
  for (let base = from; base < end; base += buf.length) {
    const n = Math.min(buf.length, end - base)
    if (readSync(fd, buf, 0, n, base) !== n) throw Error('short Codex read')
    const block = buf.subarray(0, n)
    for (let offset = 0; offset < n;) {
      const lf = block.indexOf(10, offset)
      const stop = lf === -1 ? n : lf
      if (!skip) {
        if (base + stop - start > MAX_LINE) throw Error('oversize Codex record')
        const part = block.subarray(offset, stop)
        if (lf === -1) parts.push(Buffer.from(part))
        else {
          const line = decoder.decode(parts.length ? Buffer.concat([...parts, part]) : part)
          if (line.trim()) yield { pos: start, length: base + stop - start, row: JSON.parse(line) }
        }
      }
      if (lf === -1) break
      skip = false
      parts = []
      offset = lf + 1
      start = base + offset
    }
  }
  if (start !== end) throw Error('incomplete Codex record')
}

function stamp(st: BigIntStats) {
  return [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs, st.ctimeNs].join(':')
}

// A steer may be far from its start. Widen only when the initial context
// lacks a native boundary or a required previous usage sample.
export const needEarlier = Symbol('missing Codex context')
type Window<T> = { index: T; since: number; weight: number }

// Share an entire proved suffix, not just one steered delivery. Never reuse a
// prefix across an append: a rewrite+append may have replaced its terminal.
// The separate small paste probe (explicit budget) remains a bounded tail.
export function codexSnapshots<T>(build: (records: ReturnType<typeof codexRecords>, thread: string, managed: boolean,
    from: number, baseline: number) => Window<T>) {
  const cache = new Map<string, Window<T> & { stamp: string; from: number }>()
  let weight = 0
  return function lookup<R>(path: string, key: string, thread: string, observedTo: number | undefined,
      baseline: number, budget: number | undefined, query: (index: T, fd: number) => R): R | undefined {
    let fd: number | undefined
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const st = fstatSync(fd, { bigint: true })
      const end = observedTo ?? Number(st.size)
      if (!st.isFile() || st.dev + ':' + st.ino !== key || !Number.isSafeInteger(end) || end > st.size ||
          !Number.isSafeInteger(baseline) || baseline < 0 || baseline >= end) return
      const version = stamp(st)
      const id = JSON.stringify([path, thread, observedTo])
      const old = budget === undefined ? cache.get(id) : undefined
      const context = Math.max(0, baseline - MIN_WINDOW)
      let window = old?.stamp === version && old.since <= baseline && old.from <= context ? old : undefined
      if (old) { cache.delete(id); weight -= old.weight }
      if (!window) {
        // Avoid N full rescans while a writer has not finished one line.
        const last = Buffer.allocUnsafe(1)
        if (readSync(fd, last, 0, 1, end - 1) !== 1 || last[0] !== 10) return
      }
      // When queried newest-first, grow geometrically too: don't reparse
      // the same suffix for each successively earlier receipt.
      let span = budget ?? Math.max(end - context, old?.stamp === version ? 2 * (end - old.from) : 0)
      while (!window) {
        const from = Math.max(0, end - span)
        if (from > baseline) return
        try {
          const covered = build(codexRecords(fd, end, from), thread, observedTo !== undefined, from, baseline)
          window = { ...covered, stamp: version, from }
        } catch (e) {
          if (e !== needEarlier || !from || budget !== undefined) return
          span *= 2
        }
      }
      const result = query(window.index, fd)
      if (stamp(fstatSync(fd, { bigint: true })) !== version || stamp(statSync(path, { bigint: true })) !== version) return
      if (budget === undefined) {
        cache.set(id, window)
        weight += window.weight
        while (cache.size > 64 || (weight > 120_000 && cache.size > 1)) {
          const victim = cache.keys().next().value!
          weight -= cache.get(victim)!.weight
          cache.delete(victim)
        }
      }
      return result
    } catch { /* Missing/replaced/changed evidence is not a terminal. */ }
    finally { if (fd !== undefined) closeSync(fd) }
  }
}

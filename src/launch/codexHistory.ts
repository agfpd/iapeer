import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type BigIntStats } from 'node:fs'
import { normalizeSubmission } from './codexTurn.ts'

// The acceptance path never scans more than 2 MiB. Already-delivered
// receipts may need several windows, but not an unbounded individual line.
const WINDOW = 2 * 1024 * 1024
type Hit = { last: number; previous: number; bytes: number }
type Index = { stamp: string; from: number; hits: Map<string, Hit> }
const indexes = new Map<string, Index>()
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('base64')
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Cover [from, index.from), not the shared suffix again. Only the two
// greatest matching offsets matter for uniqueness at ANY later baseline.
function extend(fd: number, index: Index, from: number, wanted: string) {
  const buf = Buffer.allocUnsafe(Math.min(WINDOW, index.from - from))
  let pos = from
  let match: string | undefined
  while (pos < index.from) {
    const chunk = buf.subarray(0, Math.min(buf.length, index.from - pos))
    if (readSync(fd, chunk, 0, chunk.length, pos) !== chunk.length) throw Error('short history read')
    let start = 0
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, start)) {
      const line = decode.decode(chunk.subarray(start, nl))
      if (line.trim()) {
        const row = JSON.parse(line)
        if (typeof row?.text !== 'string' || typeof row.session_id !== 'string' || !row.session_id)
          throw Error('invalid history record')
        const text = normalizeSubmission(row.text)
        if (text === wanted) match = row.session_id
        const key = digest(text), hit = index.hits.get(key)
        const offset = pos + start
        if (!hit || offset > hit.last) {
          index.hits.set(key, { last: offset, previous: hit?.last ?? -1, bytes: nl - start })
          if (index.hits.size > 100_000) throw Error('history index full')
        } else hit.previous = Math.max(hit.previous, offset)
      }
      start = nl + 1
    }
    if (!start) throw Error('incomplete or oversized history line')
    pos += start
  }
  index.from = from
  return match
}

/** null = no match; undefined = ambiguous or unreadable. Never let a
 * damaged slice stand for an empty history, even with a pinned rollout. */
export function submissionId(path: string, offset: number, message: string, delivered = false): string | null | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0) return
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (e: any) {
    indexes.delete(path)
    return e.code === 'ENOENT' && offset === 0 ? null : undefined
  }
  try {
    const st = fstatSync(fd, { bigint: true }), end = Number(st.size)
    if (!st.isFile() || !Number.isSafeInteger(end) || offset > end || (!delivered && end - offset > WINDOW)) return
    if (offset) {
      const prev = Buffer.allocUnsafe(1)
      if (readSync(fd, prev, 0, 1, offset - 1) !== 1 || prev[0] !== 10) return
    }
    const version = stamp(st)
    let index = indexes.get(path)
    indexes.delete(path) // publish only a complete index for the same open file AND name
    if (index?.stamp !== version) index = { stamp: version, from: end, hits: new Map() }
    const text = normalizeSubmission(message)
    const match = offset < index.from ? extend(fd, index, offset, text) : undefined
    const hit = index.hits.get(digest(text))
    let id: string | null | undefined = null
    if (hit && hit.previous >= offset) id = undefined
    else if (match) id = match
    else if (hit && hit.last >= offset) {
      // No retained user text. The digest locates a candidate, not proof:
      // re-read that one line and still require full normalized equality.
      const buf = Buffer.allocUnsafe(hit.bytes)
      if (readSync(fd, buf, 0, buf.length, hit.last) !== buf.length) return
      const row = JSON.parse(decode.decode(buf))
      if (typeof row?.text !== 'string' || normalizeSubmission(row.text) !== text ||
          typeof row.session_id !== 'string' || !row.session_id) return
      id = row.session_id
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== version || stamp(statSync(path, { bigint: true })) !== version) return
    indexes.set(path, index)
    if (indexes.size > 4) indexes.delete(indexes.keys().next().value!)
    return id
  } catch { return } finally { closeSync(fd) }
}

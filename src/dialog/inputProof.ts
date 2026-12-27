// A submitted client ID is a correlation key, not native acceptance. Read only
// complete UserMessage events in the bound user's paginated rollout. Never
// select a file by cwd, a response_item by text or a history.jsonl entry.
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { fileKey } from '../launch/codexTurn.ts'
import type { DialogBinding } from './types.ts'

export interface InputAttempt {
  binding: DialogBinding
  offset: number
  clientUserMessageId: string
  payload: string
  queue: boolean
  turnId?: string
  checkCompletion?: boolean
}

export function beforeInput(binding: DialogBinding): number {
  if (binding.to != null || binding.endedAt != null || !Number.isSafeInteger(binding.from) || binding.from < 0)
    throw Error('stale dialog binding')
  // A brand new Codex root creates its journal on first input.
  if (!binding.fileKey) {
    if (binding.from !== 0) throw Error('missing rollout key')
    return 0
  }
  const st = statSync(binding.path)
  if (!st.isFile() || fileKey(st) !== binding.fileKey || st.size < binding.from) throw Error('rollout changed')
  return st.size
}

type Match = { state: 'delivered'; turnId: string; itemId: string; offset: number; at?: number; completed?: boolean }
type Proof = Match | { state: 'absent' | 'conflict' | 'unavailable' }

function matchesContent(content: any, payload: string): boolean {
  if (!Array.isArray(content) || content.length !== 1) return false
  const item = content[0]
  return item?.type === 'text' && item.text === payload &&
    Array.isArray(item.text_elements) && item.text_elements.length === 0
}

/** Common offset/epoch authority for status, arming and public projection. */
export function proofWindows(b: DialogBinding, queue: boolean, bindings: DialogBinding[]) {
  const original = bindings.filter(r => r.generation === b.generation && r.epoch === b.epoch &&
    r.threadId === b.threadId && r.peer === b.peer && r.identity === b.identity && r.cwd === b.cwd &&
    r.hostToken === b.hostToken && r.ownerToken === b.ownerToken && r.tuiToken === b.tuiToken)
  const pin = original[0]
  if (original.length !== 1 || !pin?.fileKey || b.path !== pin.path || (b.fileKey && b.fileKey !== pin.fileKey))
    return []
  const windows = [pin]
  // A queued input can be ingested by a later exact resume, never by a
  // different root in the same cwd or by a replacement file at that path.
  if (queue && pin.to != null) {
    for (const r of bindings) {
      if (r !== pin && r.threadId === pin.threadId && r.identity === pin.identity &&
          r.peer === pin.peer && r.cwd === pin.cwd && r.fileKey === pin.fileKey &&
          r.path === pin.path && r.from >= pin.to) windows.push(r)
    }
  }
  return windows
}

/** readBindings validates the parent header, lineage, cwd and file identity.
 * Recheck identity on the opened descriptor too (including on exact resume).
 * Read the entire post-send window or fail closed, not the newest occurrence. */
export function inputProof(a: InputAttempt, bindings: DialogBinding[]): Proof {
  const b = a.binding
  const windows = proofWindows(b, a.queue, bindings)
  const pin = windows[0]
  if (!pin) return { state: 'unavailable' }
  let fd: number | undefined
  try {
    fd = openSync(pin.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const st = fstatSync(fd)
    if (!st.isFile() || fileKey(st) !== pin.fileKey) return { state: 'unavailable' }
    const from = Math.max(a.offset, pin.from)
    // Never import bytes appended to an active-looking file after supervisor
    // death. Its witnessed high-water mark is authoritative, not the size.
    const end = Math.max(...windows.map(w => w.to ?? w.observedTo ?? w.from))
    const bytes = end - from
    if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(end) ||
        end > st.size || bytes < 0 || bytes > 32 * 1024 ** 2) return { state: 'unavailable' }
    if (!bytes) return { state: 'absent' }
    const start = from ? from - 1 : 0
    const data = Buffer.allocUnsafe(end - start)
    if (readSync(fd, data, 0, data.length, start) !== data.length) return { state: 'unavailable' }
    let hit: Match | undefined
    let interrupted = false
    // Ignore an incomplete pre-send line. JSONL offsets are bytes, not UTF-16.
    for (let i = from ? data.indexOf(10) + 1 : 0; i < data.length;) {
      const next = data.indexOf(10, i)
      if (next < 0) break
      const line = data.subarray(i, next)
      const pos = start + i
      i = next + 1
      if (!(a.checkCompletion && hit) && !line.includes(a.clientUserMessageId)) continue
      const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
      const p = row?.payload, item = p?.item
      // Only the matched parent turn may arm a Web worker. A later local
      // task, a different thread, or an abort is not its completion.
      if (a.checkCompletion && hit && row.type === 'event_msg') {
        if (p?.type === 'task_complete' && p.turn_id === hit.turnId &&
            (p.thread_id == null || p.thread_id === b.threadId) && !interrupted) hit.completed = true
        if (p?.type === 'task_started' || p?.type === 'turn_aborted' ||
            (p?.type === 'item_completed' && item?.type === 'UserMessage')) {
          interrupted = true
          hit.completed = false
        }
      }
      if (row?.type !== 'event_msg' || p?.type !== 'item_completed' ||
          item?.type !== 'UserMessage' || item.client_id !== a.clientUserMessageId) continue
      if (hit || !windows.some(w => w.from <= pos && start + i <= (w.to ?? w.observedTo ?? w.from)) ||
          p.thread_id !== b.threadId || !isDeliveryUuid(p.turn_id) || !isDeliveryUuid(item.id) ||
          (a.turnId && a.turnId !== p.turn_id) || !matchesContent(item.content, a.payload))
        return { state: 'conflict' }
      hit = { state: 'delivered', turnId: p.turn_id, itemId: item.id, offset: pos }
      const at = Date.parse(row.timestamp)
      if (Number.isSafeInteger(at) && at > 0) hit.at = at
    }
    if (hit && data.at(-1) !== 10) hit.completed = false
    if (fileKey(statSync(pin.path)) !== pin.fileKey || fstatSync(fd).size < end) return { state: 'unavailable' }
    return hit ?? { state: 'absent' }
  } catch { return { state: 'unavailable' } }
  finally { if (fd !== undefined) closeSync(fd) }
}

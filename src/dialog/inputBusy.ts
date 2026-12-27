// Read-only retirement guard. This is NOT a delivery proof, an input fence,
// a replay ledger or a prerequisite for a follow-up/steer.
import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { verifiedBinding } from './binding.ts'
import { inputProof, proofWindows } from './inputProof.ts'
import { lines } from './lines.ts'
import type { DialogBinding } from './types.ts'

export interface BusyDialogEntry {
  ts: number
  caller: { personality: string; runtime: 'web' }
  topic?: string
}

interface Claim {
  actor: string
  clientId: string
  updated: number
  itemAt: number | null
  state: string
  pin: string | null
  body: string
  turnId: string | null
  itemId: string | null
  baseline: number
  inputOffset: number | null
}

export function unfinishedWeb(
  b: DialogBinding, bindings: DialogBinding[], rows: Claim[], since: number,
  mode: 'operator' | 'park' | 'continue' = 'operator',
): BusyDialogEntry[] {
  const claims = new Map<string, { row: Claim; payload: string; hold: boolean; turn?: string; after: number }>()
  const end = b.to ?? b.observedTo ?? b.from
  for (const row of rows) {
    const pin: DialogBinding = JSON.parse(row.pin!)
    const { queue, payload } = JSON.parse(row.body)
    const same = pin.epoch === b.epoch && pin.generation === b.generation && pin.hostToken === b.hostToken
    // A queue can start on an exact reattach. The original ACK alone
    // never counts as a running turn, including after Escape.
    if (!same && !(queue && proofWindows(pin, true, bindings).includes(b))) continue
    if (row.inputOffset !== null && row.inputOffset < b.from) continue
    const confirmed = row.inputOffset !== null && row.state === 'delivered'
    // Unlike stop/new, automatic retirement must not strand a queued item
    // after Escape. A continuation may replace a running turn, but not a
    // still-unconsumed queue. Don't depend on the sender polling status.
    if (mode === 'continue' && (!queue || confirmed)) continue
    if (mode !== 'operator' && !same && queue && !confirmed) {
      // Status may never have been polled, even after the queue drained in
      // an older hosting. Count only a witnessed consumption before resume.
      const prior = inputProof({binding:pin, payload, queue:true, offset:row.baseline,
        clientUserMessageId:row.clientId}, bindings.filter(x => x !== b))
      if (prior.state === 'delivered' && prior.offset < b.from) continue
    }
    const admitting = same && row.updated >= since &&
      (row.state === 'sending' || (!queue && (row.state === 'pending' || row.state === 'review')))
    claims.set(row.clientId, {
      row, payload, hold: confirmed || admitting || (mode !== 'operator' && queue), turn: row.turnId ?? undefined,
      after: row.inputOffset ?? row.baseline,
    })
  }
  const pending = () => Array.from(claims.values()).flatMap(({hold,row}) => hold
    ? [{ caller: { personality: row.actor.slice(4), runtime: 'web' as const }, ts: row.itemAt ?? row.updated }]
    : [])
  if (!claims.size || !b.fileKey || end <= b.from || !verifiedBinding(b)) return pending()
  // One streaming pass for all steers, never one scan per input. The
  // witness can still advance while the operator is viewing a cached child.
  const fd = openSync(b.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const st = fstatSync(fd)
    if (fileKey(st) !== b.fileKey || st.size < end) throw Error('Web parent changed during turn check')
    let active: string | undefined
    let offset = b.from
    const ended = new Map<string,number>()
    for (const {line,length} of lines(fd,offset,end)) {
      const pos = offset
      offset += length
      if (!line) { active = undefined; continue }
      if (!line.includes('event_msg') || !(line.includes('task_') || line.includes('turn_aborted') ||
          line.includes('UserMessage'))) continue
      let record: any
      try { record = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)) }
      catch { active = undefined; continue }
      const p = record?.payload
      if (record?.type !== 'event_msg' || !p || (p.thread_id != null && p.thread_id !== b.threadId)) continue
      const id: string | undefined = isDeliveryUuid(p.turn_id) ? p.turn_id : undefined
      if (p.type === 'task_started') { active = id; continue }
      if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        active = id
        const hit = claims.get(p.item.client_id)
        if (!hit || !id || p.thread_id !== b.threadId || pos < hit.row.baseline ||
            (hit.row.inputOffset !== null && pos !== hit.row.inputOffset) ||
            (hit.turn && hit.turn !== id) || !isDeliveryUuid(p.item.id) ||
            (hit.row.itemId && p.item.id !== hit.row.itemId) ||
            p.item.content?.length !== 1 || p.item.content[0]?.type !== 'text' ||
            p.item.content[0]?.text !== hit.payload) continue
        hit.turn = id
        hit.after = pos
        hit.hold = mode !== 'continue'
      } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
        // Older Codex abort records omit turn_id. Only a contiguous native
        // boundary in this parent's own stream can supply the missing id.
        const terminal = p.type === 'turn_aborted' && p.turn_id == null ? active : id
        if (terminal) ended.set(terminal,pos)
        if (terminal === active) active = undefined
      }
    }
    for (const hit of claims.values()) {
      if (hit.turn && (ended.get(hit.turn) ?? -1) >= hit.after) hit.hold = false
    }
    return pending()
  } finally { closeSync(fd) }
}

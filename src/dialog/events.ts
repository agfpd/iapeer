// Lossless, bounded local projection. No raw model reasoning/tool/log fields.
// Offsets belong to an immutable epoch, not to the current "latest" session.
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { fileKey } from '../launch/codexTurn.ts'
import { bindingsPath, readIndex, verifiedBinding } from './binding.ts'
import { acceptedRequest } from './input.ts'
import { serviceSpeech } from './service.ts'
import { lines } from './lines.ts'
import type { DialogBinding } from './types.ts'

const MAX_PAGE = 7 * 1024 ** 2 - 2048
const SCAN_PAGE = 8 * 1024 ** 2

function project(runDir: string, b: DialogBinding, offset: number, row: any, actor?: string) {
  const p = row?.payload, item = p?.item
  if (row?.type !== 'event_msg' || p?.type !== 'item_completed' ||
      !['UserMessage','AgentMessage'].includes(item?.type)) return
  const at = Date.parse(row.timestamp)
  if (p.thread_id !== b.threadId || typeof p.turn_id !== 'string' || !p.turn_id ||
      typeof item.id !== 'string' || !item.id || !Number.isFinite(at) || !Array.isArray(item.content)) return
  const fields = {threadId:b.threadId, turnId:p.turn_id, itemId:item.id, at}
  if (item.type === 'UserMessage') {
    if (typeof item.client_id !== 'string' || item.content.length !== 1 || item.content[0]?.type !== 'text') return
    const text = item.content[0].text
    const elements = item.content[0].text_elements
    if (typeof text !== 'string' || !Array.isArray(elements) || elements.length) return
    const requestId = actor && acceptedRequest(runDir,actor,b,offset,item.client_id,p.turn_id,item.id,text,at)
    if (requestId) return {...fields,kind:'input',requestId,text}
    return
  }
  if (item.phase !== 'commentary' && item.phase !== 'final_answer') return
  if (serviceSpeech(runDir,b,p.turn_id,offset)) return
  const text = item.content.filter((c:any) => c?.type === 'Text' && typeof c.text === 'string')
    .map((c:any) => c.text).join('')
  if (text) return {...fields,kind:'speech',phase:item.phase,text}
}


export function dialogEvents(runDir: string, peer: string, cursor?: string, cwd?: string, actor?: string) {
  const id = 'codex-' + peer
  const intervals = existsSync(bindingsPath(runDir,id)) ? readIndex(runDir,id).intervals : []
  const events: NonNullable<ReturnType<typeof project>>[] = []
  const gaps: {generation:string;epoch:string;threadId:string;reason:string}[] = []
  let index = 0, offset = intervals[0]?.from ?? 0, room = MAX_PAGE, budget = SCAN_PAGE
  if (cursor && cursor !== '0') {
    const parts = cursor.split(':')
    index = intervals.findIndex(b => b.epoch === parts[0])
    offset = Number(parts[1])
    if (index < 0 || parts.length !== 2 || !Number.isSafeInteger(offset) || offset < intervals[index].from ||
        offset > intervals[index].observedTo!) throw Error('invalid cursor')
  }
  const result = (more: boolean) => ({version:1, peer, more, events, ...(gaps.length ? {gaps} : {}),
    cursor: intervals[index] ? intervals[index].epoch + ':' + offset : '0'})
  for (; index < intervals.length;) {
    const b = intervals[index]
    // A crashed host cannot confer any new grant. Use only the last atomic observation.
    const end = b.to ?? b.observedTo!
    if (offset < end) {
      const gap = (reason:string) => {
        if (room < 512 || gaps.length >= 256) return false
        gaps.push({generation:b.generation,epoch:b.epoch,threadId:b.threadId,reason})
        room -= 512
        return true
      }
      if (!verifiedBinding(b) || (cwd && realpathSync(cwd) !== realpathSync(b.cwd))) {
        if (b.to == null) throw Error('lost rollout proof')
        if (!gap('lost-rollout-proof')) return result(true)
        offset = end
        continue
      }
      const fd = openSync(b.path,constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        if (fileKey(fstatSync(fd)) !== b.fileKey) throw Error('rollout replaced')
        // Read complete lines only. Bound memory even when the journal contains huge
        // inline tool images. No mid-line cursors, not even at a page boundary.
        const byte = Buffer.alloc(1)
        if (offset > b.from && (readSync(fd,byte,0,1,offset-1) !== 1 || byte[0] !== 10))
          throw Error('invalid cursor boundary')
        for (const {length,line} of lines(fd,offset,end)) {
          if (!line) {
            if (!gap('oversize-record')) return result(true)
          } else if (line.includes('item_completed')) {
            let row
            try { row = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)) }
            catch { if (!gap('invalid-record')) return result(true) }
            const event = project(runDir,b,offset,row,actor)
            if (event) {
              const len = Buffer.byteLength(JSON.stringify(event)) + 1
              if (len > MAX_PAGE) {
                if (!gap('oversize-record')) return result(true)
              } else {
                if (len > room) return result(true)
                room -= len
                events.push(event)
              }
            }
          }
          budget -= length
          offset += length
          if (budget <= 0 || events.length === 256) return result(offset < end || index + 1 < intervals.length)
        }
        if (offset < end && b.to != null) {
          if (!gap('invalid-record')) return result(true)
          offset = end
        }
      } finally { closeSync(fd) }
    }
    if (b.to == null || index + 1 === intervals.length) return result(false)
    offset = intervals[++index].from
  }
  return result(false)
}

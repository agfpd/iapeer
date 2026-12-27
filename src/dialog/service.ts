// A service turn is an *origin*, not a word in a user's text. Remember the
// actual TUI client id before the owner receives its first request byte.
// Never save assessment prompts, answers or a duplicate transcript.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { bindingsPath } from './binding.ts'
import { isWebClient } from './inputId.ts'
import { lines } from './lines.ts'
import type { DialogBinding } from './types.ts'

type Claim = { offset: number; client: string }
const pathFor = (dir: string, b: DialogBinding) => {
  if (!isDeliveryUuid(b.epoch)) throw Error('invalid service epoch')
  return join(dirname(bindingsPath(dir,b.identity)), 'service-' + b.epoch + '.json')
}
function claims(dir: string, b: DialogBinding): Claim[] {
  let raw
  try { raw = JSON.parse(readFileSync(pathFor(dir,b),'utf8')) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e }
  if (raw?.version !== 1 || raw.generation !== b.generation || raw.epoch !== b.epoch ||
      raw.threadId !== b.threadId || raw.fileKey !== b.fileKey || !Array.isArray(raw.claims))
    throw Error('invalid service provenance')
  let pos = b.from
  for (const c of raw.claims) {
    if (!c || !Number.isSafeInteger(c.offset) || c.offset < pos || !isDeliveryUuid(c.client) || isWebClient(c.client))
      throw Error('invalid service claim')
    pos = c.offset
  }
  return raw.claims
}

/** One per authenticated PTY connection. Armed only by an assessment
 * fence, never by the Web dispatcher or a local user's composer. */
export class ServiceFence {
  private pending?: { binding: DialogBinding; text: string; sameInput: () => boolean }
  constructor(private dir: string) {}

  arm(b: DialogBinding | undefined, ready: { hosting?: string; resumeRef?: string; nativeFile?: string },
      text: string, sameInput: () => boolean) {
    if (!b?.fileKey || b.to != null || b.hostToken !== ready.hosting ||
        b.threadId !== ready.resumeRef || b.path !== ready.nativeFile) return false
    this.pending = { binding:b, text, sameInput }
    return true
  }

  beforeForward(b: DialogBinding | undefined, m: Record<string,any>) {
    const a = this.pending
    if (!a) return
    if (!b || b !== a.binding || b.to != null || !a.sameInput()) {
      this.pending = undefined
      return
    }
    const p = m.params
    // Title helpers have their own thread. Only the first real TUI
    // submission on the fenced root can discharge this one-shot.
    if (p?.threadId !== b.threadId || !['turn/start','turn/steer','thread/queue/add'].includes(m.method)) return
    this.pending = undefined
    if (p.input?.length !== 1 || p.input[0]?.type !== 'text' || p.input[0].text !== a.text) return
    const client = p.clientUserMessageId
    const st = lstatSync(b.path)
    if (!isDeliveryUuid(client) || isWebClient(client) || !st.isFile() || fileKey(st) !== b.fileKey ||
        st.size < (b.observedTo ?? b.from)) throw Error('unverifiable fenced assessment')
    const prior = claims(this.dir,b)
    writeFileAtomic(pathFor(this.dir,b), JSON.stringify({
      version:1, generation:b.generation, epoch:b.epoch, threadId:b.threadId, fileKey:b.fileKey,
      claims:[...prior, {offset:st.size,client}],
    }))
  }
}

// events.ts can start on ANY complete line, including the first speech
// after a restart. Reconstruct the small service interval from the actual
// native UserMessage, never from a prior projection page or a latest-turn
// guess. The first subsequent user input (including a Web steer in that
// same turn) restores the normal projection *from that input onward*.
type Range = Claim & { cursor:number; turn?:string; item?:string; after?:number; until?:number }
const pages = new WeakMap<DialogBinding,{ dir:string; end:number; ranges:Range[] }>()
function advance(b: DialogBinding, r: Range, end: number) {
  if (r.until != null || r.cursor >= end) return
  const fd = openSync(b.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || fileKey(st) !== b.fileKey || end > st.size) throw Error('service rollout replaced')
    for (const {line,length} of lines(fd,r.cursor,end)) {
      const at = r.cursor
      r.cursor += length
      if (!line?.includes('event_msg')) continue
      let row
      try { row = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)) }
      catch { continue } // events.ts reports malformed records as gaps, not user inputs.
      if (row.type !== 'event_msg') continue
      const p = row.payload
      if (p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
        if (r.after != null && p.item.client_id === r.client && p.thread_id === b.threadId &&
            p.turn_id === r.turn && p.item.id === r.item) continue // replay, not another input
        if (r.after != null || p.item.client_id !== r.client || p.thread_id !== b.threadId ||
            !isDeliveryUuid(p.turn_id) || !isDeliveryUuid(p.item.id)) { r.until = at; return }
        r.after = r.cursor
        r.turn = p.turn_id
        r.item = p.item.id
      } else if (p?.type === 'task_complete' || p?.type === 'turn_aborted' ||
                 (r.after != null && p?.type === 'task_started')) { r.until = at; return }
    }
    if (r.cursor !== end) throw Error('unaligned speech cursor')
  } finally { closeSync(fd) }
}

/** Called only for a validated AgentMessage in a verified projection
 * binding. One ledger lookup per page, zero extra reads of ordinary
 * rollouts, at most one incremental scan of each service interval. */
export function serviceSpeech(runDir: string, b: DialogBinding, turnId: string, offset: number): boolean {
  const end = b.to ?? b.observedTo ?? 0
  if (!b.fileKey || offset < b.from || offset >= end) return false
  let page = pages.get(b)
  if (!page || page.dir !== runDir || page.end !== end) {
    page = {dir:runDir, end, ranges:claims(runDir,b).map(c => ({...c,cursor:c.offset}))}
    pages.set(b,page)
  }
  const range = page.ranges.findLast(r => r.offset < offset)
  if (!range) return false
  advance(b,range,offset)
  return range.turn === turnId && range.after != null && range.after <= offset &&
    (range.until == null || offset < range.until)
}

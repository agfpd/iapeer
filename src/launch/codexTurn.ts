// Codex may copy a parent's entire history (including session_meta, IDs and
// turns) into a child. Only the original header describes the open file.
import { readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { codexSnapshots, needEarlier } from './codexTurnIndex.ts'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import type { CodexInputRef } from './acceptanceStore.ts'
import { isWebClient } from '../dialog/inputId.ts'

export const fileKey = (s: { dev: number; ino: number }) => `${s.dev}:${s.ino}`
export const normalizeSubmission = (s: string) => s.replace(/\r/g, '').trim()
export function codexChildMeta(row: any): boolean {
  const p = row?.payload
  return row?.type === 'session_meta' &&
    (p?.source?.subagent != null || p?.parent_thread_id != null || p?.forked_from_id != null)
}
/** The optional root is *external* evidence: supplied only after resolving a
 * supervisor binding, never inferred from this header or a history record.
 * A remote TUI resuming a legacy CLI rollout keeps its original CLI header. */
export function codexParentMeta(row: any, dialogRoot?: string): boolean {
  const p = row?.payload
  if (dialogRoot !== undefined && (!dialogRoot || p?.id !== dialogRoot || (p.session_id != null && p.session_id !== dialogRoot))) return false
  const remote = dialogRoot !== undefined && p?.source === 'vscode' && p.session_id === dialogRoot &&
    p.originator === 'codex-tui' && p.thread_source === 'user'
  return row?.type === 'session_meta' && !!p && typeof p.cwd === 'string' &&
    (p.source === undefined || p.source === 'cli' || remote) && !codexChildMeta(row) &&
    (p.agent_path == null || p.agent_path === '/root') && (p.thread_source == null || p.thread_source === 'user') &&
    (!p.session_id || !p.id || p.id === p.session_id)
}

export function codexUserRecordCarries(r: any, message: string): boolean {
  if (r?.type !== 'response_item' || r.payload?.type !== 'message' || r.payload.role !== 'user') return false
  return Array.isArray(r.payload.content) && r.payload.content.some((c: any) => c?.type === 'input_text' &&
    typeof c.text === 'string' && normalizeSubmission(c.text) === normalizeSubmission(message))
}

export function codexUserEventCarries(row: any, message: string): boolean {
  if (row?.type !== 'event_msg') return false
  const p = row.payload
  const item = p?.type === 'item_completed' ? p.item : undefined
  return (p?.type === 'user_message' && typeof p.message === 'string' && normalizeSubmission(p.message) === normalizeSubmission(message)) ||
    (item?.type === 'UserMessage' && Array.isArray(item.content) &&
      item.content.some((c: any) => typeof c?.text === 'string' && normalizeSubmission(c.text) === normalizeSubmission(message)))
}

/** Managed roots also accept unwrapped Web text (possibly a literal copy
 * of a valid envelope or service prompt). Require the paired native TUI
 * item; a Web client id is a veto, never an authorization on its own. */
export function tuiUserItem(rows: readonly object[], threadId: string, message: string) {
  let found: { turnId: string; itemId: string } | undefined
  for (const row of rows as readonly any[]) {
    const p = row?.payload
    if (p?.type !== 'item_completed' || p.item?.type !== 'UserMessage' || !codexUserEventCarries(row, message)) continue
    if (found || p.thread_id !== threadId || !isDeliveryUuid(p.turn_id) || !isDeliveryUuid(p.item.id) ||
        !isDeliveryUuid(p.item.client_id) || isWebClient(p.item.client_id)) return
    found = { turnId: p.turn_id, itemId: p.item.id }
  }
  return found
}

// Retain only fields consumed by codexCompletion. In
// particular, never cache tool outputs, instructions or user/assistant text.
// The digest is a lookup key; the selected native input is re-read below.
const digest = (text: string) => createHash('sha256').update(normalizeSubmission(text), 'utf16le').digest('hex')
function evidence(row: any) {
  const p = row.payload
  const i = p.type === 'item_completed' ? p.item : undefined
  const content = (cs: any, user: boolean) => Array.isArray(cs) ? cs.map(c => ({
    type: c?.type, text: typeof c?.text !== 'string' ? undefined : user ? digest(c.text) : c.text === '' ? '' : '+',
  })) : undefined
  const rl = p.type === 'token_count' ? p.rate_limits : undefined
  const last = p.last_agent_message
  return { type: row.type, timestamp: row.timestamp, payload: {
    type: p.type, turn_id: p.turn_id, thread_id: p.thread_id, completed_at: p.completed_at,
    role: p.role, status: p.status, phase: p.phase, id: p.id, call_id: p.call_id,
    error: p.error != null ? true : undefined, refusal: p.refusal != null ? true : undefined,
    message: typeof p.message === 'string' && p.type === 'user_message' ? digest(p.message) : undefined,
    content: p.type === 'message' || p.type === 'user_message' ? content(p.content, p.role === 'user' || p.type === 'user_message') : undefined,
    item: i && { type: i.type, id: i.id, client_id: i.client_id, phase: i.phase, content: content(i.content, i.type === 'UserMessage') },
    last_agent_message: typeof last !== 'string' ? last === null ? null : undefined : last.trim() ? '+' : last === '' ? '' : ' ',
    info: rl && (p.info === null ? null : { total_token_usage: { total_tokens: p.info?.total_token_usage?.total_tokens } }),
    rate_limits: rl && { primary: !!rl.primary, secondary: !!rl.secondary, credits: { unlimited: rl.credits?.unlimited === true },
      rate_limit_reached_type: !!rl.rate_limit_reached_type },
  } }
}

interface NativeTurn {
  id: string
  rows: object[]
  lastWork: number
  terminalAtMs?: number
  invalid?: boolean
}
interface Carrier { pos: number; length: number }
interface Input {
  turn: NativeTurn
  user?: Carrier
  item?: Carrier
}

// One structural pass even if the same turn took many steers. A mirror can
// veto a binding but cannot create the authoritative response_item. Keep
// looking past the terminal for duplicate/conflicting inputs and boundaries.
const snapshot = codexSnapshots((records, thread, managed, from, baseline) => {
  const turns = new Map<string, NativeTurn>()
  const inputs = new Map<string, Input | null>()
  let active: NativeTurn | undefined, usage: object | undefined
  let since = from === 0 ? 0 : Infinity
  let weight = 0
  for (const { pos, length, row } of records) {
    const p = row.payload
    if (!p || typeof row.type !== 'string') throw Error('unusable Codex snapshot')
    if (weight > 200_000) throw Error('Codex evidence index full')
    const event = row.type === 'event_msg', response = row.type === 'response_item'
    const tid = p.turn_id
    if (row.type === 'session_meta') {
      if (!codexParentMeta(row, managed ? thread : undefined) || p.id !== thread || pos !== 0)
        throw Error('unexpected Codex header')
      continue
    }
    const start = event && p.type === 'task_started'
    const end = event && (p.type === 'task_complete' || p.type === 'turn_aborted')
    if ((start || end) && p.thread_id != null && p.thread_id !== thread) throw Error('foreign Codex boundary')
    // Never accept a tail beginning inside the input's active turn. A
    // prior terminal is sufficient only when a new start follows it.
    if (start || end) since = Math.min(since, pos)
    if (pos >= baseline && since > baseline) throw needEarlier
    if (start) {
      if (typeof tid !== 'string' || !tid.trim() || turns.has(tid)) throw Error('ambiguous Codex start')
      active = { id: tid, rows: usage ? [usage, evidence(row)] : [evidence(row)], lastWork: -1 }
      turns.set(tid, active)
      weight += 2
      continue
    }
    const token = event && p.type === 'token_count' && p.rate_limits && typeof p.info?.total_token_usage?.total_tokens === 'number'
    if (token) {
      const rl = p.rate_limits
      if (!usage && from && active && !rl.primary && !rl.secondary && rl.credits?.unlimited !== true)
        throw needEarlier // don't lose the refusal fingerprint at a window boundary
      usage = evidence(row)
    }
    if (tid != null && tid !== active?.id) {
      const other = turns.get(tid)
      if (other) other.invalid = true
      if (active) active.invalid = true
      active = undefined
    }
    const user = response && p.type === 'message' && p.role === 'user'
    const item = event && p.type === 'item_completed' && p.item?.type === 'UserMessage'
    const mirror = event && p.type === 'user_message'
    if (user || item || mirror) {
      const cs = item ? p.item.content : p.content
      const texts: unknown[] = mirror ? [p.message] : !Array.isArray(cs) ? [] :
        cs.filter(c => item || c?.type === 'input_text').map(c => c?.text)
      for (const text of texts) {
        if (typeof text !== 'string') continue
        weight++
        const key = digest(text)
        const prev = inputs.get(key)
        if (!active || prev === null || (prev && active !== prev.turn) || (p.thread_id && p.thread_id !== thread) ||
            (user && prev?.user) || (item && prev?.item && managed)) {
          inputs.set(key, null)
          continue
        }
        const input: Input = prev ?? { turn: active }
        if (user) input.user = { pos, length }
        if (item) input.item = { pos, length }
        inputs.set(key, input)
      }
    }
    if (!active) continue
    // Ordinary reasoning/output is work, not terminal evidence. Do not
    // retain millions of inert events (or their content) in the cache.
    if (end || user || item || mirror || p.rate_limits || p.error != null || p.refusal != null ||
        ['failed','incomplete','cancelled','aborted'].includes(p.status) ||
        ['error','turn_failed','refusal','function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(p.type) ||
        (response && p.role === 'assistant') || (event && p.item?.type === 'AgentMessage')) {
      active.rows.push(token ? usage! : evidence(row))
      weight++
    }
    if (end) {
      if (tid !== active.id) active.invalid = true
      if (p.type === 'task_complete') active.terminalAtMs = typeof p.completed_at === 'number'
        ? p.completed_at * 1000 : Date.parse(row.timestamp)
      active = undefined
    } else if ((response && (p.role === 'assistant' || ['reasoning','function_call','custom_tool_call'].includes(p.type))) ||
      (event && ['agent_message','agent_reasoning'].includes(p.type))) active.lastWork = pos
  }
  if (since > baseline) throw needEarlier
  return { index: inputs, since, weight }
})

function readCarrier(fd: number, c: Carrier) {
  const data = Buffer.allocUnsafe(c.length)
  if (readSync(fd, data, 0, c.length, c.pos) !== c.length) throw Error('short Codex input')
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data))
}

/** Contiguous parent evidence through the proved observation boundary. A small explicit
 * budget is reserved for the opportunistic turn hint at paste time only. */
export function readCodexTurn(ref: CodexInputRef, baseline: number, message: string, afterMs?: number, budget?: number,
    pin?: { threadId: string; observedTo?: number }) {
  if (pin && (pin.threadId !== ref.rolloutId || pin.observedTo === undefined)) return
  return snapshot(ref.rollout, ref.rolloutKey, ref.rolloutId, pin?.observedTo, baseline, budget, (inputs, fd) => {
    const key = digest(message)
    const input = inputs.get(key)
    if (!input?.user || input.turn.invalid || input.user.pos < baseline) return
    const { turn, user, item } = input
    if ((ref.turnId !== undefined && ref.turnId !== turn.id) ||
        (ref.inputOffset !== undefined && ref.inputOffset !== user.pos)) return
    const row = readCarrier(fd, user)
    if (!codexUserRecordCarries(row, message) || (afterMs !== undefined && !(Date.parse(row.timestamp) >= afterMs))) return
    if (pin && (!item || tuiUserItem([readCarrier(fd, item)], pin.threadId, message)?.turnId !== turn.id)) return
    return { rows: turn.rows, carries: (s: string) => s === key, turnId: turn.id,
      inputOffset: user.pos, processed: turn.lastWork > user.pos, terminalAtMs: turn.terminalAtMs }
  })
}

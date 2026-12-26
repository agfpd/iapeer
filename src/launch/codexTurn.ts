// Codex may copy a parent's entire history (including session_meta, IDs and
// turns) into a child. Only the original header describes the open file.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { CodexInputRef } from './acceptanceStore.ts'

export const fileKey = (s: { dev: number; ino: number }) => `${s.dev}:${s.ino}`
export const normalizeSubmission = (s: string) => s.replace(/\r/g, '').trim()
export function codexChildMeta(row: any): boolean {
  const p = row?.payload
  return row?.type === 'session_meta' &&
    (p?.source?.subagent != null || p?.parent_thread_id != null || p?.forked_from_id != null)
}
export function codexParentMeta(row: any): boolean {
  const p = row?.payload
  return row?.type === 'session_meta' && !!p && typeof p.cwd === 'string' &&
    (p.source === undefined || p.source === 'cli') && !codexChildMeta(row) &&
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

/** A named, contiguous turn containing the native post-paste user record.
 * Byte offsets constrain the USER only: a steered input's task_started
 * and earlier tool calls may predate the paste. Never bind across a gap. */
export function readCodexTurn(ref: CodexInputRef, baseline: number, message: string, afterMs?: number, budget = 16 * 1024 * 1024) {
  let fd: number | undefined
  try {
    fd = openSync(ref.rollout, 'r')
    const st = fstatSync(fd)
    if (fileKey(st) !== ref.rolloutKey || !Number.isSafeInteger(baseline) || baseline < 0 || baseline >= st.size) return
    const from = Math.max(0, st.size - budget)
    if (from > baseline) return // no selection from a truncated submission window
    const data = Buffer.allocUnsafe(st.size - from)
    if (readSync(fd, data, 0, data.length, from) !== data.length || data.at(-1) !== 10) return
    const first = from === 0 ? 0 : data.indexOf(10) + 1
    if (from + first > baseline) return
    const tail = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(first))
    let offset = from + first
    let active: string | undefined, matched: string | undefined, mirror: string | undefined, inputOffset: number | undefined
    let terminalAtMs: number | undefined, processed = false
    let rows: object[] = []
    let usage: object | undefined
    const starts = new Set<string>()
    for (const line of tail.split('\n')) {
      const pos = offset
      offset += Buffer.byteLength(line) + 1
      if (!line.trim()) continue
      const row = JSON.parse(line), p = row.payload
      if (!p || typeof row.type !== 'string') return
      const event = row.type === 'event_msg'
      const response = row.type === 'response_item'
      const tid = p.turn_id
      if (event && ['task_started', 'task_complete', 'turn_aborted'].includes(p.type) &&
          p.thread_id != null && p.thread_id !== ref.rolloutId) return
      if (row.type === 'session_meta') {
        if (!codexParentMeta(row) || p.id !== ref.rolloutId || pos !== 0) return
        continue
      }
      if (event && p.type === 'task_started') {
        if (typeof tid !== 'string' || !tid.trim() || starts.has(tid)) return
        starts.add(tid)
        active = tid
        // Keep only the candidate turn and the cumulative usage baseline
        // needed to distinguish a provider refusal from an empty answer.
        if (!matched) rows = usage ? [usage, row] : [row]
        continue
      }
      if (event && p.type === 'token_count' && p.rate_limits &&
          typeof p.info?.total_token_usage?.total_tokens === 'number') usage = row
      if (active && (!matched || active === matched)) rows.push(row)
      if (tid != null && tid !== active) {
        if (matched !== undefined && (tid === matched || active === matched)) return
        active = undefined
      }
      if (codexUserRecordCarries(row, message)) {
        if (!active || pos < baseline || matched || (mirror && active !== mirror) || (p.thread_id && p.thread_id !== ref.rolloutId) ||
            (ref.turnId !== undefined && ref.turnId !== active) ||
            (ref.inputOffset !== undefined && ref.inputOffset !== pos) ||
            (afterMs !== undefined && !(Date.parse(row.timestamp) >= afterMs))) return
        matched = active
        inputOffset = pos
      }
      // A user event is a mirror, never a substitute for the response_item.
      if (codexUserEventCarries(row, message)) {
        if (!active || (matched && active !== matched) || (mirror && active !== mirror) ||
            (p.thread_id && p.thread_id !== ref.rolloutId)) return
        mirror = active
      }
      if (event && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
        if (active && active === matched) {
          if (tid !== matched) return
          if (p.type === 'task_complete') terminalAtMs = typeof p.completed_at === 'number'
            ? p.completed_at * 1000 : Date.parse(row.timestamp)
        }
        active = undefined
        continue
      }
      if (matched && matched === active && (
        (response && (p.role === 'assistant' || ['reasoning', 'function_call', 'custom_tool_call'].includes(p.type))) ||
        (event && ['agent_message', 'agent_reasoning'].includes(p.type)))) processed = true
    }
    if (matched && inputOffset !== undefined) return { rows, turnId: matched, inputOffset, processed, terminalAtMs }
  } catch { /* unreadable, rotated or malformed evidence cannot settle custody */ }
  finally { if (fd !== undefined) closeSync(fd) }
}

// Native turn evidence only. A successful turn does not attest to a send or
// authorize replay. Keep boundaries even when probing a smaller time window.
export interface CodexCompletion { terminal: boolean; success: boolean }
const unknown = { terminal: false, success: false }
const id = (s: unknown): string | undefined => typeof s === 'string' && s.length ? s : undefined

// completed_at is epoch seconds, often truncated to a whole second. Never
// backdate the append past a cutoff inside that second (or on history replay).
function before(row: any, cutoff: number | undefined): boolean {
  if (cutoff === undefined) return true
  const value = row.payload?.completed_at
  const at = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN
  const stamp = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
  if (value == null) return stamp < cutoff
  if (row.timestamp != null) return stamp < cutoff && at < cutoff
  return typeof value === 'number' && Number.isInteger(value) ? at + 1000 <= cutoff : at < cutoff
}

function turn(turnId?: string) {
  return {
    turnId, matched: false, invalid: false, failed: false, refused: false,
    calls: new Set<string>(), emptyItem: undefined as string | undefined,
    emptyAnswer: false,
  }
}

// undefined: no matching input; unknown: present but no attributable terminal.
// Parse only native user carriers, never a tool output quoting the envelope.
export function codexCompletion(
  tail: string | readonly object[], carries: (s: string) => boolean, afterMs?: number, beforeMs?: number,
): CodexCompletion | undefined {
  let t = turn()
  let result: CodexCompletion | undefined
  let previousTotal: number | undefined
  // Bound inputs already had their JSONL parsed and turn boundaries
  // checked. Don't parse the entire 16 MiB evidence window twice.
  for (const line of typeof tail === 'string' ? tail.split('\n') : tail) {
    if (typeof line === 'string' && !line.trim()) continue
    let row: any
    try { row = typeof line === 'string' ? JSON.parse(line) : line } catch {
      if (t.matched) return unknown
      t.invalid = true
      continue
    }
    const p = row?.payload
    if (!p) continue
    const event = row.type === 'event_msg'
    const response = row.type === 'response_item'
    if (row.type === 'session_meta' || (event && p.type === 'task_started')) {
      if (t.matched) return unknown
      t = turn(id(p.turn_id))
      continue
    }
    const item = event && p.type === 'item_completed' ? p.item : undefined
    const user = (response && p.type === 'message' && p.role === 'user') ||
      (event && p.type === 'user_message') || item?.type === 'UserMessage'
    const tid = id(p.turn_id)
    if (tid && t.turnId && tid !== t.turnId) {
      if (t.matched) return unknown
      t = turn(tid)
    }
    let matches = false
    if (user) {
      const content = item?.content ?? p.content
      matches = (typeof p.message === 'string' && carries(p.message)) ||
        (Array.isArray(content) && content.some(c => ['input_text','text'].includes(c?.type) && typeof c.text === 'string' && carries(c.text)))
      if (matches && (afterMs === undefined || Date.parse(row.timestamp) >= afterMs) && before(row, beforeMs)) {
        if (result) return unknown // same carrier in different turns
        t.matched = true
      } else if (t.matched && !t.turnId) return unknown
      if (t.emptyItem || t.emptyAnswer) t.invalid = true
    }
    if (tid && !t.turnId) {
      // A terminal or another user cannot bind an earlier unbound input.
      if (t.matched && !matches) return unknown
      t.turnId = tid
    }
    if (event && p.type === 'token_count' && p.rate_limits) {
      // Same refusal fingerprint as mutewatch: a windowless, non-unlimited
      // last call with no usage. Keep the cumulative baseline across turns.
      const rl = p.rate_limits
      const total = p.info?.total_token_usage?.total_tokens
      const noUsage = p.info === null || (typeof total === 'number' && total === previousTotal)
      if (typeof total === 'number') previousTotal = total
      t.refused = !rl.primary && !rl.secondary && rl.credits?.unlimited !== true && noUsage
      if (rl.rate_limit_reached_type) t.failed = true
    }
    if (p.error != null || p.refusal != null || ['error','turn_failed','refusal'].includes(p.type) ||
        ['failed','incomplete','cancelled','aborted'].includes(p.status)) t.failed = true
    if (response && ['function_call','custom_tool_call'].includes(p.type)) {
      if (!id(p.call_id) || t.calls.has(p.call_id) || t.emptyItem) t.invalid = true
      else t.calls.add(p.call_id)
    }
    if (response && ['function_call_output','custom_tool_call_output'].includes(p.type)) t.calls.delete(p.call_id)
    if (item?.type === 'AgentMessage' && item.phase === 'final_answer' && t.matched) {
      if (t.emptyItem || t.calls.size) t.invalid = true
      if (tid && id(item.id) && item.content?.length === 1 &&
          item.content[0]?.type === 'Text' && item.content[0]?.text === '') t.emptyItem = item.id
    }
    if (response && p.type === 'message' && p.role === 'assistant') {
      if (Array.isArray(p.content) && p.content.some((c: any) => c?.type === 'refusal')) t.failed = true
      if (t.emptyItem) {
        if (p.phase !== 'final_answer' || p.status !== 'completed' || p.id !== t.emptyItem ||
            p.content?.length !== 1 || p.content[0]?.type !== 'output_text' || p.content[0]?.text !== '' || t.emptyAnswer) t.invalid = true
        else t.emptyAnswer = true
      }
    }
    if (!event || (p.type !== 'task_complete' && p.type !== 'turn_aborted')) continue
    if (t.matched) {
      if ((t.turnId && tid !== t.turnId) || !before(row, beforeMs)) return unknown
      const text = !t.emptyItem && typeof p.last_agent_message === 'string' && !!p.last_agent_message.trim()
      const empty = !!tid && t.emptyAnswer && (p.last_agent_message === null || p.last_agent_message === '')
      result = { terminal: true, success: p.type === 'task_complete' && !t.invalid && !t.failed &&
        !t.refused && !t.calls.size && (text || empty) }
    }
    t = turn()
  }
  return result ?? (t.matched ? unknown : undefined)
}

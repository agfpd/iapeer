import { readFileSync, statSync } from 'node:fs'
import type { FailoverTask, ProviderFailure } from '../lifecycle/failover.ts'
import { confirmNeedles, textCarriesAll } from '../transport/index.ts'
import { hasCodexReceipt, nativeCodexProof } from '../transport/codexProof.ts'
import { codexChildMeta as foreignMeta, codexUserEventCarries, codexUserRecordCarries } from '../launch/codexTurn.ts'
import { readSessionSlices } from './sessionfiles.ts'
import { selectedDialog } from '../dialog/selection.ts'
import { isWebClient } from '../dialog/inputId.ts'
import { readJournalTail } from '../opencode/journal.ts'

const EVIDENCE_BYTES = 16 * 1024 * 1024
/** opencode evidence is the core journal, which rotates (`.1` + live, docs/20): read across it. */
const opencodeEvidence = (failure: Pick<ProviderFailure, 'runtime' | 'file'>) => failure.runtime === 'opencode' && !!failure.file
import { parseClaudeTranscript, parseCodexRollout, parseOpencodeJournal } from './mutewatch.ts'
const strings = (v: unknown): string[] => typeof v === 'string' ? [v.replace(/\r/g, '')] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []
function codexInput(r: any): unknown {
  if (r.type !== 'event_msg') return
  if (r.payload?.type === 'user_message') return r.payload.message
  if (r.payload?.type === 'item_completed' && r.payload.item?.type === 'UserMessage') return r.payload.item.content
}

type TaskInput = Pick<FailoverTask, 'runtime' | 'rendered' | 'nativeDeliveryId' | 'pendingDeliveryId'>

/** The endpoint's newest detector event is an upper bound, not evidence of
 * which task died. Recover a positive native refusal at the exact receiving
 * terminal, in addition to (not instead of) the event input used by the
 * no-work proof. A bounded tail can identify custody, never authorize replay. */
function boundCodexRefusal(task: FailoverTask, newest: ProviderFailure, env: NodeJS.ProcessEnv, fullText?: string) {
  if (!newest.file || newest.runtime !== 'codex' || newest.personality !== task.personality) return
  try {
    const proof = nativeCodexProof({ ...task, file: newest.file }, env)
    if (!proof?.terminal || proof.success || proof.rolloutId !== newest.sessionId) return
    // The last known delivery is still readable after /new. It is NOT
    // permission to quarantine the newly selected dialogue on that host.
    if (proof.dialogEpoch && selectedDialog(env, task.identity)?.epoch !== proof.dialogEpoch) return
    const at = proof.terminalAtMs
    if (at === undefined || !(at >= task.ts && at <= newest.atMs)) return
    const slice = fullText === undefined ? readSessionSlices(newest.file, EVIDENCE_BYTES) : { tail: fullText, head: '' }
    if (!slice?.tail.endsWith('\n')) return
    const text = slice.head ? slice.tail.slice(slice.tail.indexOf('\n') + 1) : slice.tail
    const lines = text.trim().split('\n')
    const rows = lines.map(l => JSON.parse(l))
    if (rows.some(foreignMeta) || (slice.head && foreignMeta(JSON.parse(slice.head)))) return
    // completed_at can have only whole-second precision. A detector record
    // with two candidate terminals cannot select one by timestamp alone.
    const ends = rows.filter(r => r.type === 'event_msg' && r.payload?.type === 'task_complete' &&
      (typeof r.payload.completed_at === 'number' ? r.payload.completed_at * 1000 : Date.parse(r.timestamp)) === at)
    if (ends.length !== 1 || ends[0].payload.turn_id !== proof.turnId) return
    const end = rows.indexOf(ends[0])
    if (proof.dialogEpoch && rows.slice(end + 1).some(r => r.type === 'event_msg' &&
        (r.payload?.type === 'task_started' || r.payload?.item?.type === 'UserMessage'))) return
    const start = rows.slice(0, end).findLastIndex(r => r.type === 'event_msg' &&
      ['task_started', 'turn_aborted', 'task_complete'].includes(r.payload?.type))
    if (start < 0 || rows[start].payload.type !== 'task_started' || rows[start].payload.turn_id !== proof.turnId) return
    const input = rows.findIndex((r, i) => i > start && i < end && codexUserEventCarries(r, proof.message))
    const response = rows.findIndex((r, i) => i > start && i < end && codexUserRecordCarries(r, proof.message))
    if (input < 0 || response < 0) return
    // Keep the original cumulative usage baseline for the refusal fingerprint.
    // Neither a null answer nor an unsuccessful terminal proves a refusal.
    if (rows.some((r, i) => i < start && r.payload?.rate_limits?.rate_limit_reached_type != null &&
      Date.parse(r.timestamp) === at)) return // a detector event from another turn at the same instant
    const raw = parseCodexRollout(lines.slice(0, end + 1).join('\n'), at - 1, slice.head, proof.dialogEpoch ? proof.rolloutId : undefined)
    if (!raw || raw.atMs !== at || raw.sessionId !== proof.rolloutId) return
    const failure = at === newest.atMs ? newest : { ...newest, ...raw }
    // If the native response_item came before its event mirror, no work may
    // have intervened between them either.
    return { failure, input: Math.min(input, response) }
  } catch { return }
}

/** A sweep reports only the newest refusal. Several messages can have failed
 * between sweeps; recover EACH input's own native refusal, never overwrite its
 * custody with another turn's later error. */
export function failureForTask(task: FailoverTask, newest: ProviderFailure, env: NodeJS.ProcessEnv = process.env): ProviderFailure | undefined {
  if (task.ts > newest.atMs || !newest.file) return
  if (hasCodexReceipt(task)) return boundCodexRefusal(task, newest, env)?.failure
  if (task.runtime === 'codex' && selectedDialog(env, task.identity) !== undefined) return
  if (failureContainsTask(task, newest, env)) return newest
  const slices = opencodeEvidence(newest) ? { tail: readJournalTail(newest.file, EVIDENCE_BYTES).text, head: '' } : readSessionSlices(newest.file, EVIDENCE_BYTES)
  if (!slices?.tail.endsWith('\n')) return
  let text = slices.tail
  if (slices.head) text = text.slice(text.indexOf('\n') + 1)
  let rows: any[]
  try { rows = text.trim().split('\n').map(l => JSON.parse(l)) } catch { return }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const at = task.runtime === 'opencode' ? r.time
      : typeof r.payload?.completed_at === 'number' ? r.payload.completed_at * 1000 : Date.parse(r.timestamp)
    if (!(at >= task.ts && at <= newest.atMs)) continue
    const raw = task.runtime === 'claude' && r.isApiErrorMessage === true ? parseClaudeTranscript(JSON.stringify(r), task.ts - 1)
      : task.runtime === 'codex' && r.type === 'event_msg' && r.payload?.type === 'task_complete'
        ? parseCodexRollout(rows.slice(0, i + 1).map(r => JSON.stringify(r)).join('\n'), task.ts - 1, slices.head)
        : task.runtime === 'opencode' && r.type === 'session.error' ? parseOpencodeJournal(JSON.stringify(r), task.ts - 1) : null
    if (!raw || raw.atMs !== at) continue
    const candidate = { ...newest, ...raw, sessionId: raw.sessionId ?? newest.sessionId, personality: task.personality, runtime: newest.runtime, file: newest.file }
    if (failureContainsTask(task, candidate, env)) return candidate
  }
}

export function failureContainsTask(task: FailoverTask, failure: ProviderFailure, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!failure.file || failure.runtime !== task.runtime || failure.personality !== task.personality) return false
  if (hasCodexReceipt(task)) {
    const bound = boundCodexRefusal(task, failure, env)
    return !!bound && bound.failure.atMs === failure.atMs
  }
  if (task.runtime === 'codex' && selectedDialog(env, task.identity) !== undefined) return false
  try {
    const needles = confirmNeedles(task.rendered)
    let text: string
    if (opencodeEvidence(failure)) text = readJournalTail(failure.file, EVIDENCE_BYTES).text // line-aligned
    else {
      const oversized = statSync(failure.file).size > EVIDENCE_BYTES
      const slices = oversized ? readSessionSlices(failure.file, EVIDENCE_BYTES) : undefined
      if (task.runtime === 'codex' && slices?.head && foreignMeta(JSON.parse(slices.head))) return false
      const slice = oversized ? slices?.tail ?? '' : readFileSync(failure.file, 'utf8')
      // A tail can prove that this refusal belongs to this input, but cannot prove
      // absence of work. That distinction permits review of a long session without
      // ever treating a truncated read as permission to replay its original task.
      text = oversized ? slice.slice(slice.indexOf('\n') + 1) : slice
    }
    if (!text.endsWith('\n')) return false
    const rows = text.trim().split('\n').map(l => JSON.parse(l))
    if (task.runtime === 'codex' && rows.some(foreignMeta)) return false
    if (task.runtime === 'opencode') {
      const input = opencodeInput(rows, needles, failure.sessionId)
      if (!input) return false
      const error = rows.findIndex(r => r.sessionID === failure.sessionId && r.type === 'session.error' && r.time === failure.atMs)
      if (error < input.index) return false
      const before = rows.slice(input.index + 1, error)
      if (before.some(r => r.sessionID === failure.sessionId && r.type === 'message.updated' &&
        (r.properties?.info?.role === 'user' && r.properties.info.id !== input.id ||
         r.properties?.info?.parentID === input.id && r.properties.info.finish && r.properties.info.finish !== 'tool-calls' && !r.properties.info.error))) return false
      return true
    }
    for (let index = 0; index < rows.length; index++) {
      const r = rows[index]
      const value = task.runtime === 'claude' && r.type === 'user' ? r.message?.content
        : task.runtime === 'claude' && r.type === 'attachment' && r.attachment?.type === 'queued_command' ? r.attachment.prompt
        : task.runtime === 'codex' ? codexInput(r) : undefined
      const content = r.type === 'user' && Array.isArray(value) ? value.filter(p => p?.type === 'text').map(p => p.text).join('\n') : strings(value).join('\n')
      if (!content || !textCarriesAll(content, needles)) continue
      const error = rows.findIndex(e => task.runtime === 'claude'
        ? e.isApiErrorMessage === true && Date.parse(e.timestamp) === failure.atMs
        : e.type === 'event_msg' && e.payload?.type === 'task_complete' && (typeof e.payload.completed_at === 'number' ? e.payload.completed_at * 1000 : Date.parse(e.timestamp)) === failure.atMs)
      if (error < 0) return false
      if (task.runtime === 'codex') return error > index && !rows.slice(index + 1, error).some(e => e.type === 'event_msg' && ['task_started', 'task_complete', 'turn_aborted'].includes(e.payload?.type))
      // A native session is one long UUID chain. A later error must not steal an
      // earlier, already-finished request just because its text is still in history.
      const byID = new Map(rows.filter(e => e.uuid).map(e => [e.uuid, e]))
      let parent = rows[error].parentUuid
      const seen = new Set<string>()
      while (parent && !seen.has(parent)) {
        if (parent === r.uuid) return true
        seen.add(parent)
        const e = byID.get(parent)
        if (!e) return false
        if (e.type === 'assistant' && ['end_turn', 'stop_sequence'].includes(e.message?.stop_reason) && e.isApiErrorMessage !== true) return false
        if (e.type === 'user' && (typeof e.message?.content === 'string' || e.message?.content?.some?.((p: any) => p.type === 'text'))) return false
        parent = e.parentUuid
      }
      return false
    }
    return false
  } catch { return false }
}

/** Positive proof only. A bounded read must include the actual input and the native
 * refusal. Any intervening model work or competing input makes replay ambiguous. */
export function refusedBeforeWork(task: FailoverTask, failure: ProviderFailure, env: NodeJS.ProcessEnv = process.env): boolean {
  return refusalReviewReason(task, failure, env) === undefined
}
export function refusedBeforeWorkInText(text: string, task: TaskInput, failure: Pick<ProviderFailure, 'atMs' | 'sessionId'>): boolean {
  return refusalReviewReasonInText(text, task, failure) === undefined
}
export function refusalReviewReason(task: FailoverTask, failure: ProviderFailure, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!failure.file || task.runtime !== failure.runtime || task.personality !== failure.personality || task.ts > failure.atMs) return 'evidence-mismatch'
  if (task.runtime === 'codex' && !hasCodexReceipt(task) && selectedDialog(env, task.identity) !== undefined)
    return 'missing-native-binding'
  try {
    if (opencodeEvidence(failure)) {
      // Replay needs the COMPLETE record as before rotation existed: `.1` + live within the bound.
      const j = readJournalTail(failure.file, EVIDENCE_BYTES)
      return j.complete ? refusalReviewReasonInText(j.text, task, failure) : 'oversized-evidence'
    }
    if (statSync(failure.file).size > EVIDENCE_BYTES) return 'oversized-evidence'
    const text = readFileSync(failure.file, 'utf8')
    if (hasCodexReceipt(task)) {
      if (Buffer.byteLength(text) > EVIDENCE_BYTES) return 'oversized-evidence'
      const bound = boundCodexRefusal(task, failure, env, text)
      if (!bound || bound.failure.atMs !== failure.atMs) return 'native-refusal-mismatch'
      // Keep the original event-based proof as well: moving the boundary
      // to a response_item can only add a reason for review, never erase one.
      return noWorkReason(text, task, failure, bound.input) ?? noWorkReason(text, task, failure)
    }
    return refusalReviewReasonInText(text, task, failure)
  } catch { return 'unreadable-evidence' }
}
export function refusalReviewReasonInText(text: string, task: TaskInput, failure: Pick<ProviderFailure, 'atMs' | 'sessionId'>): string | undefined {
  return hasCodexReceipt(task) ? 'missing-native-binding' : noWorkReason(text, task, failure)
}
function noWorkReason(text: string, task: TaskInput, failure: Pick<ProviderFailure, 'atMs' | 'sessionId'>, boundInput?: number): string | undefined {
  if (!text.endsWith('\n') || !['claude', 'codex', 'opencode'].includes(task.runtime)) return 'incomplete-or-unsupported-evidence'
  const needles = confirmNeedles(task.rendered)
  if (!needles.length || needles.some(n => !n)) return 'missing-task-marker'
  let rows: any[]
  try { rows = text.trim().split('\n').map(l => JSON.parse(l)) } catch { return 'malformed-evidence' }
  if (task.runtime === 'opencode') {
    const input = opencodeInput(rows, needles, failure.sessionId)
    if (!input) return 'missing-native-input'
    const userIDs = new Set(rows.filter(r => r.sessionID === failure.sessionId && r.type === 'message.updated' && r.properties?.info?.role === 'user').map(r => r.properties.info.id))
    const assistants = new Set(rows.filter(r => r.sessionID === failure.sessionId && r.type === 'message.updated' && r.properties?.info?.role === 'assistant' && r.properties.info.parentID === input.id).map(r => r.properties.info.id))
    for (const r of rows) {
      if (r.sessionID !== failure.sessionId) continue
      const p = r.properties?.part
      if (r.type === 'message.part.updated' && assistants.has(p?.messageID) && !['step-start', 'step-finish'].includes(p?.type)) return 'model-work-after-input'
      if (r.type === 'message.part.delta' && assistants.has(r.properties?.messageID)) return 'model-work-after-input'
    }
    let refusal = false
    for (const r of rows.slice(input.index + 1)) {
      if (r.sessionID !== failure.sessionId) continue
      const info = r.properties?.info, part = r.properties?.part
      if (r.type === 'message.part.delta') return 'model-work-after-input' // streamed output is model work
      if (r.type === 'message.part.updated' && !(userIDs.has(part?.messageID) && part?.type === 'text') && !['step-start', 'step-finish'].includes(part?.type)) return 'ambiguous-bootstrap'
      if (r.type === 'session.error' && r.time === failure.atMs && r.properties?.error) refusal = true
    }
    return refusal ? undefined : 'missing-native-refusal'
  }
  const carries = (v: unknown) => { const all = strings(v); return needles.every(n => all.some(t => textCarriesAll(t, [n]))) }
  const textInput = (v: unknown) => typeof v === 'string' || Array.isArray(v) && v.every(p => p?.type === 'text')
  if (task.runtime === 'codex' && rows.some(foreignMeta)) return 'native-session-mismatch'
  const input = boundInput ?? rows.findIndex(r => task.runtime === 'claude'
    ? !r.isSidechain && (r.type === 'user' && textInput(r.message?.content) && carries(r.message.content)
      || r.type === 'attachment' && r.attachment?.type === 'queued_command' && carries(r.attachment.prompt))
    : carries(codexInput(r)))
  if (input < 0) return 'missing-native-input'
  const meta = rows.find(r => r.type === 'session_meta')?.payload
  const nativeID = task.runtime === 'codex' ? meta?.session_id ?? meta?.id : rows[input].sessionId
  if (!failure.sessionId || nativeID !== failure.sessionId) return 'native-session-mismatch'
  if (task.runtime === 'claude') {
    if (typeof rows[input].uuid !== 'string') return 'missing-input-uuid'
    // Native append order is not causal order: also inspect pre-input rows.
    const ids = new Set([rows[input].uuid].filter(Boolean))
    for (let pass = 0; pass < rows.length; pass++) {
      let changed = false
      for (const r of rows) if (r.uuid && r.parentUuid && ids.has(r.parentUuid) && !ids.has(r.uuid)) { ids.add(r.uuid); changed = true }
      if (!changed) break
    }
    if (rows.some(r => r.type === 'assistant' && ids.has(r.uuid) && r.isApiErrorMessage !== true)) return 'model-work-after-input'
    // A batch may contain several consecutive unstarted inputs. Trace back to
    // the last real terminal turn; any partial model work before a queued input
    // still makes the whole interrupted turn ambiguous.
    const boundary = rows.slice(0, input).findLastIndex(r => r.type === 'assistant' && !r.isApiErrorMessage && ['end_turn', 'stop_sequence'].includes(r.message?.stop_reason))
    if (rows.slice(boundary + 1, input).some(r => !r.isSidechain &&
      (r.type === 'assistant' && r.isApiErrorMessage !== true || r.type === 'user' && !textInput(r.message?.content)))) return 'model-work-before-queued-input'
    let refusal = false
    for (const r of rows.slice(input + 1)) {
      if (r.isSidechain) continue
      if (r.type === 'user' && !textInput(r.message?.content)) return 'tool-result-after-input'
      if (r.type === 'attachment' && !['queued_command', 'environment', 'model', 'deferred_tools_delta', 'agent_listing_delta', 'mcp_instructions_delta', 'skill_listing', 'instructions', 'auto_mode', 'session_context', 'date', 'remote_session_change', 'prompt_snapshot'].includes(r.attachment?.type)) return 'ambiguous-bootstrap'
      if (r.type !== 'assistant') continue
      if (r.isApiErrorMessage !== true || r.message?.model !== '<synthetic>') return 'model-work-after-input'
      if (Date.parse(r.timestamp) === failure.atMs) refusal = true
    }
    return refusal ? undefined : 'missing-native-refusal'
  }
  const start = rows.slice(0, input).findLastIndex(r => r.type === 'event_msg' && r.payload?.type === 'task_started')
  if (start < 0) return 'missing-turn-start'
  if (rows.slice(start).some(r => r.type === 'event_msg' && r.payload?.item?.type === 'UserMessage' &&
      isWebClient(r.payload.item.client_id))) return 'competing-native-input'
  // A steered input may arrive between responses in another turn. Only a native
  // raw_response_completed proves that response ended. token_usage_record is NOT
  // a completion receipt: upstream also persists it for response.incomplete.
  let modelBefore = false, completed = false
  const pendingCalls = new Set<string>()
  for (const r of rows.slice(start + 1, input)) {
    const p = r.payload
    if (r.type === 'event_msg' && p?.type === 'raw_response_completed' && typeof p.response_id === 'string') {
      completed = true
      continue
    }
    if (r.type === 'response_item' && !(['message', 'additional_tools'].includes(p?.type) && ['user', 'developer', 'system'].includes(p?.role))) {
      modelBefore = true
      if (['function_call_output', 'custom_tool_call_output'].includes(p?.type)) {
        if (typeof p.call_id !== 'string' || !pendingCalls.delete(p.call_id)) completed = false
      } else {
        completed = false
        if (['function_call', 'custom_tool_call'].includes(p?.type)) pendingCalls.add(p.call_id ?? 'unknown')
      }
    }
    if (r.type === 'event_msg' && (['item_started', 'item_completed'].includes(p?.type) && p?.item?.type !== 'UserMessage'
      || ['agent_message', 'agent_reasoning', 'exec_command_begin', 'mcp_tool_call_begin', 'turn_aborted'].includes(p?.type))) {
      modelBefore = true; completed = false
    }
  }
  if (modelBefore && (!completed || pendingCalls.size > 0)) return 'model-work-before-queued-input'
  let refusal = false
  for (let i = input + 1; i < rows.length; i++) {
    const r = rows[i], p = r.payload
    if (r.type === 'response_item' && !(['message', 'additional_tools'].includes(p?.type) && ['user', 'developer', 'system'].includes(p?.role))) return 'model-work-after-input'
    if (r.type !== 'event_msg') continue
    if (['item_started', 'item_completed'].includes(p?.type) && p?.item?.type !== 'UserMessage') return 'model-work-after-input'
    if (['agent_message', 'agent_reasoning', 'exec_command_begin', 'mcp_tool_call_begin', 'turn_aborted'].includes(p?.type)) return 'model-work-after-input'
    if (p?.type === 'task_complete') {
      const at = typeof p.completed_at === 'number' ? p.completed_at * 1000 : Date.parse(r.timestamp)
      // A detector can establish refusal from the call's token_count fingerprint too.
      if (p.last_agent_message !== null) return 'model-work-after-input'
      if (at === failure.atMs) refusal = true
    }
  }
  return refusal ? undefined : 'missing-native-refusal'
}

function opencodeInput(rows: any[], needles: string[], sessionId?: string): { id: string; index: number } | undefined {
  if (!sessionId) return
  const userIDs = new Set(rows.filter(r => r.sessionID === sessionId && r.type === 'message.updated' && r.properties?.info?.role === 'user').map(r => r.properties.info.id))
  for (let index = 0; index < rows.length; index++) {
    const r = rows[index], part = r.properties?.part
    if (r.sessionID === sessionId && r.type === 'message.part.updated' && part?.type === 'text' && userIDs.has(part.messageID) && typeof part.text === 'string' && textCarriesAll(part.text, needles)) return { id: part.messageID, index }
  }
}

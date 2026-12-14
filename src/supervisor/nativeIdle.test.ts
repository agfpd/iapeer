import { expect, test } from 'bun:test'
import { contextSample, strictClaudeIdle, strictCodexIdle } from './nativeIdle.ts'
const line = (r: unknown) => JSON.stringify(r) + '\n'
test('Claude destructive gate is timestamp-aware, excludes sidechains and refuses unknown/null stop reasons', () => {
  const user = line({ type: 'user', timestamp: '2026-10-18T12:00:01Z', message: { content: 'input' } })
  const assistant = (reason: unknown) => line({ type: 'assistant', timestamp: '2026-10-18T12:00:02Z', message: { stop_reason: reason } })
  expect(strictClaudeIdle(assistant('end_turn') + user).idle).toBe(true)
  for (const reason of [null, 'future_reason', 'tool_use', undefined]) expect(strictClaudeIdle(assistant(reason) + user).idle).toBe(false)
  expect(strictClaudeIdle(assistant('end_turn') + line({ type: 'user', timestamp: '2026-10-18T12:00:03Z', isSidechain: true })).idle).toBe(true)
  expect(strictClaudeIdle(assistant('end_turn') + user).userAt).toBe(Date.parse('2026-10-18T12:00:01Z'))
})
test('Codex requires an explicit terminal task marker and tracks consumed user input separately', () => {
  const event = (type: string, s: number) => line({ type: 'event_msg', timestamp: `2026-10-18T12:00:0${s}Z`, payload: { type } })
  expect(strictCodexIdle(event('task_complete', 2) + event('task_started', 1)).idle).toBe(true)
  expect(strictCodexIdle(event('user_message', 1) + event('task_started', 2)).idle).toBe(false)
  expect(strictCodexIdle(event('task_started', 1) + event('turn_aborted', 2)).idle).toBe(true)
  const item = line({ type: 'event_msg', timestamp: '2026-10-18T12:00:03Z', payload: { type: 'item_completed', item: { type: 'UserMessage' } } })
  expect(strictCodexIdle(item + event('task_complete', 4)).userAt).toBe(Date.parse('2026-10-18T12:00:03Z'))
})

test('continuity uses a native per-call footprint, invalidated on compact or missing usage', () => {
  const count = line({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: 9000000 }, last_token_usage: { total_tokens: 101, cached_input_tokens: 40 }
  } } })
  expect(contextSample('codex', count)).toBe(101)
  expect(contextSample('codex', count + line({ type: 'compacted' }))).toBeUndefined()
  expect(contextSample('codex', count + line({ type: 'event_msg', payload: { type: 'token_count', info: null } }))).toBeUndefined()
  const msg = line({ type: 'assistant', message: { usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } })
  expect(contextSample('claude', msg + line({ type: 'assistant', isSidechain: true }))).toBe(20)
  expect(contextSample('claude', msg + line({ subtype: 'compact_boundary' }))).toBeUndefined()
})

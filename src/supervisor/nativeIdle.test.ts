import { expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fenceReason, metricReason } from './assessmentReason.ts'
import { nativeIdle, codexNativeSession, contextSample, strictClaudeIdle, strictCodexIdle } from './nativeIdle.ts'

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

test('Codex requires successful enumeration even with one convincing open rollout', () => {
  const root = realpathSync(mkdtempSync('/tmp/assessment-enum-'))
  const spawn = spyOn(childProcess, 'spawnSync')
  try {
    const dir = join(root, '.codex/sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'lab.jsonl')
    writeFileSync(file, line({ type: 'session_meta', payload: { id: 'lab', cwd: root } }))
    const complete = { pid: 123, output: [], stdout: 'p123\nn' + file + '\n', stderr: '', status: 0, signal: null }
    const inspect = (result: childProcess.SpawnSyncReturns<string>) => {
      spawn.mockReturnValueOnce(result)
      return codexNativeSession(123, root, { HOME: root })?.meta.payload.id
    }
    expect(inspect(complete)).toBe('lab')
    expect(inspect({ ...complete, status: 1 })).toBeUndefined()
    expect(inspect({ ...complete, status: null, signal: 'SIGTERM', error: new Error('timeout') })).toBeUndefined()
    expect(inspect({ ...complete, status: null })).toBeUndefined()
    expect(inspect({ ...complete, signal: 'SIGTERM' })).toBeUndefined()
    expect(inspect({ ...complete, error: new Error('buffer exceeded') })).toBeUndefined()
    expect(inspect({ ...complete, stdout: complete.stdout + 'n/truncated' })).toBeUndefined()
    expect(inspect({ ...complete, stderr: 'incomplete listing' })).toBeUndefined()
    expect(inspect({ ...complete, stdout: complete.stdout + 'n' + dir + '/other.jsonl\n' })).toBeUndefined()
  } finally {
    spawn.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})


test('assessment classifies old replies without logging arbitrary wire fields', () => {
  expect(fenceReason({ ok: false, pending: true, error: 'current Codex rollout is not uniquely identifiable' }))
    .toBe('codex-rollout-unidentified')
  expect(fenceReason({ ok: false, pending: true, error: 'native Codex turn is busy or has unrecorded input' }))
    .toBe('codex-turn-or-input')
  expect(fenceReason({ ok: false, error: 'hosting has no input fence; waiting for its next natural restart' }))
    .toBe('fence-timeout')
  for (const secret of ['SECRET', 'constructor', '__proto__', 'codex-lsof-error\nSECRET']) {
    const reply = { ok: false, error: secret, diagnostic: secret as never, metricDiagnostic: secret as never }
    expect(fenceReason(reply)).toBe('fence-failed')
    expect(fenceReason({ ...reply, pending: true })).toBe('fence-pending')
    expect(metricReason(reply)).toBe('context-missing')
  }
})

test('assessment distinguishes Codex enumeration, native watermark and usage without changing idle', () => {
  const root = realpathSync(mkdtempSync('/tmp/assessment-codex-'))
  const spawn = spyOn(childProcess, 'spawnSync')
  try {
    const dir = join(root, '.codex/sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'lab.jsonl')
    const complete = { pid: 123, output: [], stdout: 'p123\nn' + file + '\n', stderr: '', status: 0, signal: null }
    const inspect = (extra = {}) => {
      spawn.mockReturnValueOnce({ ...complete, ...extra })
      return nativeIdle({ runtime: 'codex', childPid: 123, cwd: root, env: { HOME: root }, lastInputAt: 2000 })
    }
    expect(fenceReason(inspect({ stderr: 'SECRET' }))).toBe('codex-lsof-warning')
    for (const [code, category] of [['ETIMEDOUT','timeout'], ['ENOENT','missing'], ['EPERM','permission'],
      ['EMFILE','resource'], ['ENOBUFS','buffer'], ['SECRET','error']]) {
      expect(fenceReason(inspect({ error: Object.assign(new Error('SECRET'), { code }), signal: 'SIGTERM' })))
        .toBe('codex-lsof-' + category)
    }
    expect(fenceReason(inspect({ stdout: 'p123\n' }))).toBe('codex-no-rollout')
    expect(fenceReason(inspect({ stdout: complete.stdout + 'n' + dir + '/other.jsonl\n' }))).toBe('codex-multiple-rollouts')
    const meta = line({ type: 'session_meta', timestamp: new Date(1), payload: { id: 'lab', cwd: root } })
    const event = (type: string, ms: number) => line({ type: 'event_msg', timestamp: new Date(ms), payload: { type } })
    for (const [body, reason] of [
      [meta, 'turn-missing'],
      [meta + event('task_started', 1000), 'turn-not-terminal'],
      [meta + event('task_complete', 1000), 'terminal-before-input'],
      [meta + event('user_message', 1000) + event('task_complete', 3000), 'user-before-input'],
    ] as const) {
      writeFileSync(file, body)
      expect(inspect()).toMatchObject({ ok: false, pending: true, diagnostic: reason })
    }
    const idle = meta + event('user_message', 2000) + event('task_complete', 3000)
    writeFileSync(file, idle + line({ type: 'compacted' }))
    expect(inspect()).toMatchObject({ ok: true, metricDiagnostic: 'usage-compacted' })
    writeFileSync(file, idle + event('token_count', 3100))
    expect(inspect()).toMatchObject({ ok: true, metricDiagnostic: 'usage-invalid' })
  } finally {
    spawn.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

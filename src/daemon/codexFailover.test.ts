import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ok } from '../core/errors.ts'
import { upsertPeer } from '../registry/index.ts'
import { loadLifecycleConfig, type LifecycleConfig } from '../lifecycle/index.ts'
import { listFailoverTasks, recordFailoverTask, recordProviderFailure, saveFailoverTask, sessionQuarantined,
  type FailoverTask, type ProviderFailure } from '../lifecycle/failover.ts'
import { hostRunDir } from '../launch/ptyHost.ts'
import { writeAcceptance } from '../launch/acceptanceStore.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { processFailovers, type FailoverSeam } from './failover.ts'
import { failureContainsTask, failureForTask, refusalReviewReason, refusedBeforeWork } from './failoverProof.ts'

const id = '685ad240-b9f3-489a-bf54-027f4a519286'
const rendered = '<iap from="alice" runtime="claude">do it</iap>\n[iapeer taskId=test]'
const message = rendered + '\n[iapeer deliveryId=' + id + ']'
const at = Math.floor(Date.now() / 1000) * 1000
const row = (type: string, payload: object, ms = at - 500) => ({ type, payload, timestamp: new Date(ms).toISOString() })
const event = (type: string, data = {}, turn_id = 'A') => row('event_msg', { type, turn_id, ...data })
const user = row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] })
const mirror = event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: message }] } })
const refusal = (turn = 'A', time = at) => event('task_complete', { last_agent_message: null, completed_at: time / 1000,
  error: { codex_error_info: 'unauthorized' } }, turn)
const body = [event('task_started'), user, mirror, refusal()]
const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n'
let root: string, file: string, env: NodeJS.ProcessEnv, cfg: LifecycleConfig, task: FailoverTask, failure: ProviderFailure
const meta = (id = 'parent', source: unknown = 'cli') => row('session_meta', { id, source, cwd: root }, at - 2000)
const write = (rows: unknown[]) => writeFileSync(file, jsonl([meta(), ...rows]))
const child = () => meta('child', { subagent: { thread_spawn: { parent_thread_id: 'parent' } } })

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-failover-')))
  const home = join(root, 'codex')
  env = { HOME: root, CODEX_HOME: home, IAPEER_ROOT: join(root, 'root'), IAPEER_TEST_SANDBOX: '1',
    IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents') }
  cfg = loadLifecycleConfig(env)
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(cfg.stateDir, { recursive: true })
  await upsertPeer({ personality: 'p', runtime: 'codex', runtimes: ['codex', 'claude'], cwd: root, intelligence: 'artificial' }, { env })
  file = join(home, 'sessions', 'rollout-parent.jsonl')
  write(body)
  writeAcceptance(hostRunDir(env), { id, identity: 'codex-p', token: '42\n', home, cwd: root, message,
    createdAt: at - 1000, updatedAt: at, writerPid: 42, writerToken: null, status: 'delivered',
    snapshot: { rollout: file, rolloutId: 'parent', rolloutKey: fileKey(statSync(file)), historyOffset: 0,
      offsets: [[file, Buffer.byteLength(jsonl([meta()]))]] } })
  task = { id: 'synthetic', state: 'watching', ts: at - 1000, acceptedAtMs: at - 1000, sentAt: new Date(at - 1000).toISOString(),
    identity: 'codex-p', personality: 'p', runtime: 'codex', cwd: root, sessionToken: 'host:42', nativeDeliveryId: id,
    caller: { personality: 'alice', runtime: 'claude' }, message: 'do it', rendered, failoverEligible: true }
  failure = { personality: 'p', runtime: 'codex', cwd: root, atMs: at, errorType: 'unauthorized', content: '401',
    sessionId: 'parent', file, retryAtMs: at + 300_000 }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('bound refusal needs positive evidence in that turn, not a null terminal or a later refusal', () => {
  expect(failureContainsTask(task, failure, env)).toBe(true)
  expect(refusedBeforeWork({ ...task, nativeDeliveryId: undefined, pendingDeliveryId: id }, failure, env)).toBe(true)
  const later = { ...failure, atMs: at + 1000 }
  const next = [event('task_started', {}, 'B'), event('user_message', { message: 'other' }, 'B'), refusal('B', later.atMs)]
  write([...body, ...next])
  expect(failureForTask(task, later, env)?.atMs).toBe(at)
  expect(failureContainsTask(task, later, env)).toBe(false)
  expect(refusedBeforeWork(task, later, env)).toBe(false)
  write([...body.slice(0, -1), event('task_complete', { last_agent_message: null, completed_at: at / 1000 }), ...next])
  expect(failureForTask(task, later, env)).toBeUndefined()
  write([...body, ...next.slice(0, -1), refusal('B')])
  expect(failureContainsTask(task, failure, env)).toBe(false)
})

test('binding never relaxes no-work proof, including the interval before the event mirror', () => {
  const work = row('response_item', { type: 'reasoning' })
  const done = event('raw_response_completed', { response_id: 'r' })
  write([event('task_started'), work, ...body.slice(1)])
  expect(refusalReviewReason(task, failure, env)).toBe('model-work-before-queued-input')
  write([event('task_started'), work, done, ...body.slice(1)])
  expect(refusedBeforeWork(task, failure, env)).toBe(true)
  write([event('task_started'), user, work, done, mirror, refusal()])
  expect(refusalReviewReason(task, failure, env)).toBe('model-work-after-input')
  writeFileSync(file, jsonl([meta(), ...body]).trimEnd())
  expect(refusedBeforeWork(task, failure, env)).toBe(false)
})

test('copied child refusal never claims, quarantines or kills, even on resuming a persisted claim', async () => {
  const copy = join(root, 'codex/sessions/rollout-child.jsonl')
  writeFileSync(copy, jsonl([child(), ...body]))
  const foreign = { ...failure, file: copy, sessionId: 'child' }
  for (const t of [task, { ...task, nativeDeliveryId: undefined }]) {
    expect(failureContainsTask(t, foreign, env)).toBe(false)
    expect(refusedBeforeWork(t, foreign, env)).toBe(false)
  }
  recordFailoverTask(cfg, task)
  recordProviderFailure(cfg, foreign, env)
  const seam: FailoverSeam = { alive: () => true, token: () => task.sessionToken,
    kill: () => { throw new Error('wrong kill') }, send: async () => { throw new Error('wrong replay') } }
  await processFailovers(cfg, env, {}, undefined, seam)
  const [watch] = listFailoverTasks(cfg)
  expect(watch?.state).toBe('watching')
  saveFailoverTask(cfg, { ...watch!, state: 'claimed', failure: foreign })
  await processFailovers(cfg, env, {}, undefined, seam)
  expect(listFailoverTasks(cfg, true)[0]?.reviewReason).toBe('native-refusal-mismatch')
  expect(sessionQuarantined(cfg, task.identity, 'child')).toBe(false)
})

test('recheck after teardown: changed evidence only permits one review, never replay', async () => {
  recordFailoverTask(cfg, task)
  recordProviderFailure(cfg, failure, env)
  let live = true
  const sent: string[] = []
  const seam: FailoverSeam = { alive: () => live, token: () => task.sessionToken,
    kill: () => { live = false; writeFileSync(file, jsonl([child(), ...body])) },
    send: async (_caller, input) => {
      sent.push(input.message)
      return ok({ ok: true, delivered_to: { personality: 'p', runtime: 'claude' }, woke: true, ts: 'now' })
    } }
  await processFailovers(cfg, env, {}, undefined, seam)
  await processFailovers(cfg, env, {}, undefined, seam)
  expect(live).toBe(false)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('not authorization to replay')
  expect(listFailoverTasks(cfg, true)[0]?.reviewReason).toBe('native-refusal-mismatch')
})

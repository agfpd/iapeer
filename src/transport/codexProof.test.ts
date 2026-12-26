import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ok } from '../core/errors.ts'
import { systemCaller } from '../identity/index.ts'
import { upsertPeer } from '../registry/index.ts'
import { readAcceptance, resolveAcceptance, writeAcceptance, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { loadLifecycleConfig, composeFirstMessage, type LifecycleConfig } from '../lifecycle/index.ts'
import { readInflight, recordInflight, type InflightEntry } from '../lifecycle/inflight.ts'
import { processAcceptance } from '../daemon/acceptance.ts'
import { makeNoteInflight, processInflight } from '../daemon/main.ts'
import { noteWorkOrigin, workOriginAtLimit } from '../lifecycle/workOrigin.ts'
import { frame, FRAME_DATA, FRAME_RESIZE, makeFramer } from '../supervisor/protocol.ts'
import { pidPath, servePath, sockPath, writeGeometry } from '../supervisor/paths.ts'
import { deliveryCompleted, deliveryLanded, deliveryProcessed, routeSend } from './index.ts'
import { nativeCodexProof } from './codexProof.ts'

const identity = 'codex-fixture'
const rendered = '<iap from="alice" runtime="claude" ts="03:00:00">\n<msg>Daily 🕒</msg>\n</iap>'
const ts = Date.now()
const jsonl = (...rows: unknown[]) => rows.map(r => JSON.stringify(r) + '\n').join('')
const row = (type: string, payload: object, at = ts) => ({ type, payload, timestamp: new Date(at).toISOString() })
const start = (turn_id = 'A') => row('event_msg', { type: 'task_started', turn_id })
const done = (turn_id = 'A', extra = {}) => row('event_msg', { type: 'task_complete', turn_id, last_agent_message: 'ok', ...extra }, ts + 1000)
const abort = row('event_msg', { type: 'turn_aborted', turn_id: 'A' })
const input = (text: string, role = 'user') => row('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] })
const work = row('response_item', { type: 'reasoning' })
const child = { subagent: { thread_spawn: { parent_thread_id: 'parent' } } }
let root: string, home: string, dir: string, file: string, copy: string, history: string, env: NodeJS.ProcessEnv, cfg: LifecycleConfig
const meta = (id = 'parent', source: unknown = 'cli') => row('session_meta', { cwd: root, id, source })
const write = (...rows: unknown[]) => writeFileSync(file, jsonl(meta(), ...rows))

beforeEach(() => {
  root = realpathSync(mkdtempSync('/tmp/d26-'))
  home = join(root, 'native')
  env = { HOME: root, CODEX_HOME: join(root, 'other'), IAPEER_TEST_SANDBOX: '1',
    IAPEER_ROOT: join(root, 'core'), IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents') }
  cfg = loadLifecycleConfig(env)
  dir = cfg.supervisorRunDir!
  file = join(home, 'sessions/rollout-parent.jsonl')
  copy = join(home, 'sessions/rollout-child.jsonl')
  history = join(home, 'history.jsonl')
  for (const path of [dir, cfg.stateDir, join(home, 'sessions')]) mkdirSync(path, { recursive: true })
  write()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function fixture(pinned = true, pending = false) {
  const id = randomUUID(), message = rendered + '\n[iapeer deliveryId=' + id + ']'
  const e: InflightEntry = { identity, personality: 'fixture', runtime: 'codex', cwd: root, id: randomUUID(),
    sessionToken: 'host:42 boot', caller: { personality: 'alice', runtime: 'claude' },
    rendered, message: 'Daily 🕒', ts, sentAt: '03:00:00', nativeDeliveryId: id, pendingDeliveryId: pending ? id : undefined }
  const snapshot = codexReceiptBaseline(home, root, message).snapshot
  if (pinned) Object.assign(snapshot, { rollout: file, rolloutKey: fileKey(statSync(file)), rolloutId: 'parent' })
  const r: AcceptanceRecord = { id, identity, cwd: root, home, token: '42 boot\n', message, snapshot,
    writerPid: 1, writerToken: null, createdAt: ts, updatedAt: ts, status: pending ? 'pending' : 'delivered', managed: pending }
  writeAcceptance(dir, r)
  return { e, r, message, id }
}
function notices() {
  const calls: Array<{ personality: string; message: string }> = []
  const send: typeof routeSend = async (_caller, input) => {
    calls.push(input)
    return ok({ ok: true, delivered_to: { personality: input.personality, runtime: 'claude' }, woke: false, ts: 'now' })
  }
  return { calls, send, sweep: () => processInflight(cfg, env, {}, { send }) }
}
const results = (e: InflightEntry) => [deliveryCompleted(e, env), deliveryCompleted(e, env, undefined, true)]

test('native parent wins over a fork that inherits its header, ID and turn; child alone never settles', async () => {
  const { e, message } = fixture()
  const accepted = [start(), input(message), work]
  writeFileSync(copy, jsonl(meta('child', child), meta(), ...accepted, abort, start('B'), done('B')))
  expect(results(e)).toEqual([false, false])
  write(...accepted)
  expect(deliveryProcessed(e, env)).toBe(true)
  expect(results(e)).toEqual([false, false])
  appendFileSync(file, jsonl(done()))
  expect(results(e)).toEqual([true, true])
  expect(deliveryCompleted({ ...e, file: copy }, env)).toBe(false)
  expect(deliveryLanded({ ...e, file: copy }, env)).toBe(false)
  const legacy = { ...e, nativeDeliveryId: undefined }
  expect(deliveryCompleted({ ...legacy, file: copy }, env)).toBe(false)
  expect(deliveryCompleted({ ...legacy, file }, env)).toBe(false) // missing ID, modern input
  expect(deliveryCompleted({ ...legacy, file, rendered: message }, env)).toBe(false)
  expect(deliveryCompleted(e, env, ts + 1000)).toBe(false)
  expect(deliveryCompleted(e, env, ts + 1001)).toBe(true)
  recordInflight(cfg.stateDir, e)
  const n = notices()
  await n.sweep()
  expect(readInflight(cfg.stateDir, identity)).toEqual([])
  expect(n.calls).toEqual([])
})

test('same compact envelope on different days; two distinct steered IDs in one turn; no later coverage or repeat', async () => {
  const yesterday = fixture()
  write(start('earlier'), input(yesterday.message), work, start())
  const a = fixture()
  appendFileSync(file, jsonl(input(a.message), work))
  const b = fixture()
  appendFileSync(file, jsonl(input(b.message), work, done()))
  for (const x of [a, b]) {
    expect(nativeCodexProof(x.e, env)).toMatchObject({ turnId: 'A', terminal: true, success: true, processed: true })
    recordInflight(cfg.stateDir, { ...x.e, ts: ts + 1 })
  }
  expect(results(yesterday.e)).toEqual([false, false])
  recordInflight(cfg.stateDir, yesterday.e)
  const n = notices()
  await n.sweep(); await n.sweep()
  expect(n.calls.map(c => c.personality)).toEqual(['alice'])
  expect(n.calls[0]!.message).toContain('INTERRUPTED')
  const log = readFileSync(join(cfg.eventLogDir, 'delivery.log'), 'utf8')
  expect(log).toContain('deliveryId=' + yesterday.id)
  expect(log).not.toContain(a.id)
  expect(log).not.toContain(b.id)
})

test('late acceptance after restart: history and queue precede ingestion, a copied child cannot confirm', async () => {
  const { e, r, id, message } = fixture(false, true)
  const n = notices()
  recordInflight(cfg.stateDir, e)
  const check = () => processAcceptance({ cfg, runDir: dir, logDir: cfg.eventLogDir, env, routeDeps: {}, now: ts + 10, send: n.send })
  appendFileSync(history, jsonl({ session_id: 'parent', text: message }))
  const gate = codexReceiptBaseline(home, root, message, r.snapshot)
  expect(gate.submitted()).toBe(true)
  expect(gate.binding()).toMatchObject({ rolloutId: 'parent' })
  expect(gate.binding()?.turnId).toBeUndefined()
  writeFileSync(copy, jsonl(meta('child', child), meta(), start(), input(message), done()))
  await check(); await n.sweep()
  expect(readAcceptance(dir, id)?.status).toBe('pending')
  expect(readInflight(cfg.stateDir, identity)).toHaveLength(1)
  write(start(), input(message), work, done())
  expect(results(e)).toEqual([false, false]) // receipt has not reconciled yet
  await check(); await n.sweep(); await check(); await n.sweep()
  expect(readAcceptance(dir, id)?.codexInput).toMatchObject({ rolloutId: 'parent', turnId: 'A', inputOffset: Buffer.byteLength(jsonl(meta(), start())) })
  expect(n.calls.map(c => JSON.parse(c.message).outcome)).toEqual(['delivered'])
  expect(readInflight(cfg.stateDir, identity)).toEqual([])
})

test('old unbound receipt requires unique history and file; first header, pin and history must agree', () => {
  const { e, r, message } = fixture(false)
  write(start(), input(message), done())
  expect(results(e)).toEqual([false, false])
  writeFileSync(history, jsonl({ session_id: 'parent', text: message }))
  expect(results(e)).toEqual([true, true])
  const second = join(home, 'sessions/other-parent.jsonl')
  writeFileSync(second, readFileSync(file))
  expect(results(e)).toEqual([false, false])
  rmSync(second)
  writeFileSync(file, jsonl(meta('parent', child), meta(), start(), input(message), done()))
  expect(results(e)).toEqual([false, false])
  write(start(), input(message), done())
  appendFileSync(history, jsonl({ session_id: 'other', text: message }))
  expect(results(e)).toEqual([false, false])
  Object.assign(r.snapshot, { rollout: file, rolloutId: 'parent', rolloutKey: fileKey(statSync(file)) })
  writeAcceptance(dir, r)
  expect(results(e)).toEqual([false, false])
  writeFileSync(history, '{"session_id":')
  expect(results(e)).toEqual([false, false])
  writeFileSync(history, '')
  expect(results(e)).toEqual([true, true])
  renameSync(file, file + '.old')
  write(start(), input(message), done())
  expect(results(e)).toEqual([false, false])
})

test('native proof never falls back on conflicting ID, generation, receipt, session, input offset or turn', () => {
  const { e, r, id, message } = fixture()
  write(start(), input(message), work, done())
  const gate = codexReceiptBaseline(home, root, message, r.snapshot)
  expect(gate.landed()).toBe(true)
  const ref = gate.binding()!
  expect(ref.turnId).toBe('A')
  for (const changes of [{ nativeDeliveryId: randomUUID() }, { pendingDeliveryId: randomUUID() },
    { sessionToken: 'host:42 next' }, { identity: 'codex-foreign' }, { rendered: 'other' }, { cwd: home }]) {
    const wrong = { ...e, ...changes }
    expect([deliveryLanded(wrong, env), deliveryProcessed(wrong, env), ...results(wrong)]).toEqual([false, false, false, false])
  }
  for (const changes of [{ rolloutId: 'other' }, { turnId: 'B' }, { inputOffset: 0 }, { rolloutKey: 'other' }]) {
    writeAcceptance(dir, { ...r, codexInput: { ...ref, ...changes } })
    expect(results(e)).toEqual([false, false])
  }
  writeAcceptance(dir, r)
  resolveAcceptance(dir, id, { actor: 'operator', at: ts, outcome: 'delivered', reason: 'not a native receipt' })
  expect(results(e)).toEqual([false, false])
})

test('no completion from quotes, missing boundaries, torn data, wrong or duplicate turns, or a later answer', () => {
  const { e, message } = fixture()
  const user = input(message)
  for (const rows of [
    [user, done()], [start(), user, done('B')], [start(), user, start('B'), done('B')],
    [start(), input('quote: ' + message), done()], [start(), input(message, 'assistant'), done()],
    [start(), user, done(), start('B'), user, done('B')], [start(), user, done(), abort],
    [start(), row('event_msg', { type: 'user_message', message }), start('B'), user, done('B')],
    [start(), user, done('A', { thread_id: 'other' })],
    [start(), user, user, done()], [start(), user, row('turn_context', { turn_id: 'B' }), done()],
    [start(), user, row('event_msg', { type: 'task_complete', last_agent_message: 'ok' })],
  ]) {
    write(...rows)
    expect(results(e)).toEqual([false, false])
  }
  for (const invalid of [jsonl(meta(), start(), user) + '{bad\n' + jsonl(done()), jsonl(meta(), start(), user, done()).trimEnd()]) {
    writeFileSync(file, invalid)
    expect(results(e)).toEqual([false, false])
  }
  write(start(), user, done(), row('response_item', { type: 'message', content: 'x'.repeat(16 * 1024 * 1024) }))
  expect(results(e)).toEqual([false, false])
})

test('refusal or operator abort ends this turn without success; neither send nor later answer alters it', () => {
  const { e, message } = fixture()
  const call = row('response_item', { type: 'function_call', name: 'send_to_peer', call_id: 'q' })
  write(start(), input(message), call)
  expect(results(e)).toEqual([false, false])
  for (const end of [abort, done('A', { error: 'refused' }), done('A', { last_agent_message: null })]) {
    write(start(), input(message), end, start('B'), input('other'), done('B'))
    expect(results(e)).toEqual([true, false])
  }
  const count = (turn_id: string) => row('event_msg', { type: 'token_count', turn_id, rate_limits: {},
    info: { total_token_usage: { total_tokens: 120 } } })
  write(start('prior'), count('prior'), done('prior'), start(), input(message), count('A'), done())
  expect(results(e)).toEqual([true, false]) // cumulative refusal fingerprint crosses a turn boundary
})

test('queue-only acceptance survives restart but waits for the actual input and its turn', () => {
  const { message, e, r } = fixture(false)
  writeFileSync(history, jsonl({ session_id: 'parent', text: message }))
  const gate = codexReceiptBaseline(home, root, message, r.snapshot)
  expect(gate.submitted()).toBe(true)
  writeAcceptance(dir, { ...r, codexInput: gate.binding() })
  write(start('prior'), input('other'), done('prior'))
  expect(deliveryLanded(e, env)).toBe(false)
  appendFileSync(file, jsonl(start(), input(message)))
  expect(deliveryLanded(e, env)).toBe(true)
  expect(deliveryProcessed(e, env)).toBe(false)
  expect(results(e)).toEqual([false, false])
  appendFileSync(file, jsonl(work, done()))
  expect(results(e)).toEqual([true, true])
})

test('a sweep freezes a late assignment across restart; an in-place rewrite cannot retarget the input', async () => {
  const { message, e, r } = fixture()
  r.token = String(process.pid)
  e.sessionToken = 'host:' + r.token
  writeFileSync(pidPath(dir, identity), r.token)
  writeAcceptance(dir, r)
  recordInflight(cfg.stateDir, e)
  write(start(), input(message), work)
  const n = notices()
  await n.sweep()
  expect(readInflight(cfg.stateDir, identity)[0]?.codexInput?.turnId).toBe('A')
  write(start('B'), input(message), work, done('B'))
  rmSync(pidPath(dir, identity))
  await n.sweep(); await n.sweep()
  expect(n.calls.map(c => c.personality)).toEqual(['alice'])
  expect(n.calls[0]!.message).toContain('INTERRUPTED')
})

test('fresh wake registers the exact seeded input and original generation, not the replacement pidfile', async () => {
  const peer = { personality: 'fixture', runtime: 'codex', cwd: root, intelligence: 'artificial' as const }
  await upsertPeer(peer, { env })
  mkdirSync(join(root, '.iapeer'))
  writeFileSync(join(root, '.iapeer/peer-profile.json'), JSON.stringify({ ...peer, initial_prompt: 'Read the plan.' }))
  const id = randomUUID()
  const caller = { ...systemCaller(), personality: 'alice', runtime: 'claude', intelligence: 'artificial' as const }
  const result = await routeSend(caller, { personality: 'fixture', message: 'nightly task' }, {
    env, noteInflight: makeNoteInflight(cfg),
    wake: async ({ task }) => {
      const message = composeFirstMessage(root, task, true) + '\n[iapeer deliveryId=' + id + ']'
      expect(message.startsWith('Read the plan.\n\n<iap ')).toBe(true)
      const snapshot = codexReceiptBaseline(home, root, message).snapshot
      writeFileSync(history, jsonl({ session_id: 'parent', text: message }))
      write(start(), input(message), work, done())
      writeAcceptance(dir, { id, home, identity, cwd: root, message, snapshot, token: '42 original\n',
        createdAt: ts, updatedAt: ts, writerPid: 1, writerToken: null, status: 'delivered' })
      writeFileSync(pidPath(dir, identity), String(process.pid))
      writeFileSync(join(dir, identity + '.ready'), 'host:' + process.pid)
      return { status: 'READY', woke: true, runtime: 'codex', taskDelivered: true, deliveryId: id }
    },
  })
  expect(result.ok && result.value.woke).toBe(true)
  const [e] = readInflight(cfg.stateDir, identity)
  expect(e).toMatchObject({ nativeDeliveryId: id, sessionToken: 'host:42 original' })
  expect(results(e!)).toEqual([true, true])
  write(start(), input(e!.rendered + '\n[iapeer deliveryId=' + id + ']'), work, done())
  expect(results(e!)).toEqual([false, false])
})

test('a copied limit or a later failure is not authorization to resume the original work', () => {
  const { e, message } = fixture()
  noteWorkOrigin(cfg, { ...e, explicitRuntime: true })
  const refused = done('A', { last_agent_message: null, error: { codex_error_info: 'usage_limit_exceeded' } })
  write(start(), input(message), refused)
  writeFileSync(copy, jsonl(meta('child', child), meta(), start(), input(message), refused))
  expect(workOriginAtLimit(cfg, identity, ts + 1000, env, copy)).toBeUndefined()
  expect(workOriginAtLimit(cfg, identity, ts + 1000, env, file)).toBeDefined()
  expect(workOriginAtLimit(cfg, identity, ts + 2000, env, file)).toBeUndefined()
  write(start(), input(message), start('B'), done('B', { error: 'refusal' }))
  expect(workOriginAtLimit(cfg, identity, ts + 1000, env, file)).toBeUndefined()
})

test('legacy supervisor: real route, viewport and paste frames → lazy native receipt → noteInflight → restart sweep', async () => {
  await upsertPeer({ personality: 'fixture', runtime: 'codex', cwd: root, intelligence: 'artificial' }, { env })
  const pid = String(process.pid)
  writeFileSync(pidPath(dir, identity), pid)
  writeFileSync(join(dir, identity + '.ready'), 'host:' + pid)
  writeFileSync(servePath(dir, identity), JSON.stringify({ cwd: root, env: { CODEX_HOME: home } }))
  writeGeometry(dir, identity, 100, 30)
  rmSync(file) // born after the first paste
  let pastes = 0
  const server = Bun.listen({ unix: sockPath(dir, identity), socket: {
    data(socket, data) {
      makeFramer((type, bytes) => {
        if (type === FRAME_RESIZE) socket.write(frame(FRAME_DATA, '› \x1b[2mAsk Codex to do anything\x1b[0m'))
        if (type !== FRAME_DATA || !bytes.toString().startsWith('\x1b[200~')) return
        pastes++
        const text = bytes.toString().slice(6, -6)
        appendFileSync(history, jsonl({ session_id: 'parent', text }))
        write(start(), input(text), work, done())
      })(data)
    },
  } })
  try {
    const sent = await routeSend(systemCaller(), { personality: 'fixture', message: 'nightly task' }, { env, noteInflight: makeNoteInflight(cfg) })
    expect(sent.ok).toBe(true)
    if (!sent.ok) throw sent.error
    expect(sent.value.acceptance).toBeUndefined()
    const [e] = readInflight(cfg.stateDir, identity)
    expect(e?.nativeDeliveryId).toBe(sent.value.deliveryId!)
    expect(readAcceptance(dir, e!.nativeDeliveryId!)?.codexInput).toMatchObject({ rolloutId: 'parent', turnId: 'A' })
    expect(results(e!)).toEqual([true, true])
    rmSync(pidPath(dir, identity))
    const n = notices()
    await n.sweep()
    expect(n.calls).toEqual([])
    expect(pastes).toBe(1)
  } finally { server.stop(true) }
})

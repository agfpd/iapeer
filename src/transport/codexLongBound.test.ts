// End-to-end *reader* tests: real baseline, binding journal and receipt on
// disk. No sessions, model, network, installed CLI or production HOME.
import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BindingWriter } from '../dialog/binding.ts'
import { newWebClient } from '../dialog/inputId.ts'
import { writeAcceptance, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { codexReceiptBaseline, dialogReceiptSnapshot } from '../launch/codexDelivery.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { defaultRunDir } from '../supervisor/paths.ts'
import { nativeCodexProof } from './codexProof.ts'

const identity = 'codex-fixture', ts = Date.UTC(2026, 11, 27)
const rendered = '<iap from="alice" runtime="claude" ts="03:00:00">\n<msg>да 🕒</msg>\n</iap>'
const line = (type: string, payload: object, delta = 0) =>
  JSON.stringify({ type, timestamp: new Date(ts + delta), payload }) + '\n'
const roots: string[] = []
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }) })

// Place the submission baseline beyond the old 16 MiB tail. No oversized
// single JSONL record or sparse file. Include newlines and multibyte text.
function longWork(file: string) {
  const output = 'Задача\n'.repeat(1024)
  const before = statSync(file).size
  for (let batch = 0; batch < 32; batch++) {
    let data = ''
    for (let i = 0; i < 40; i++) {
      const call_id = 'call_' + batch + '_' + i
      data += line('response_item', { type: 'function_call', name: 'fixture', arguments: '{}', call_id }, 5)
      data += line('response_item', { type: 'function_call_output', call_id, output }, 6)
    }
    appendFileSync(file, data)
  }
  expect(statSync(file).size - before).toBeGreaterThan(16 * 1024 * 1024)
}

function fixture(managed = true, beforeSnapshot?: (file: string, turn: string, id: string) => void) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'codex-long-')))
  roots.push(cwd)
  const home = join(cwd, 'native')
  const env = { HOME: cwd, CODEX_HOME: home, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(cwd, 'core') }
  const dir = defaultRunDir(env), thread = randomUUID(), turn = randomUUID(), id = randomUUID()
  const file = join(home, 'sessions', 'rollout-' + thread + '.jsonl')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(file, line('session_meta', { id: thread, session_id: thread, source: managed ? 'vscode' : 'cli',
    cwd, originator: 'codex-tui', thread_source: 'user', agent_path: '/root', history_mode: 'paginated' }))
  beforeSnapshot?.(file, turn, id)
  const writer = managed ? new BindingWriter(dir, identity, cwd, home) : undefined
  const binding = writer?.select({ threadId: thread, path: file, ownerPid: process.pid, tuiPid: process.pid })
  const sessionToken = binding?.hostToken ?? 'host:42 fixture'
  const message = rendered + '\n[iapeer deliveryId=' + id + ']'
  const snapshot = binding ? dialogReceiptSnapshot(home, cwd, binding) : {
    ...codexReceiptBaseline(home, cwd, message).snapshot, rollout: file, rolloutId: thread, rolloutKey: fileKey(statSync(file)),
  }
  appendFileSync(join(home, 'history.jsonl'), JSON.stringify({ session_id: thread, ts: ts / 1000, text: message }) + '\n')
  const gate = codexReceiptBaseline(home, cwd, message, snapshot, undefined, dir)
  const probe = { cwd, identity, sessionToken, runtime: 'codex', personality: 'fixture',
    nativeDeliveryId: id, supervisorRunDir: dir, ts, rendered }
  const record = (landed: boolean) => {
    expect(landed ? gate.landed() : gate.submitted()).toBe(true)
    const receipt: AcceptanceRecord = { id, identity, token: sessionToken.slice(5), home, cwd, message, snapshot,
      writerPid: process.pid, writerToken: null, status: 'delivered', createdAt: ts, updatedAt: ts, codexInput: gate.binding() }
    expect(receipt.codexInput?.turnId).toBe(landed ? turn : undefined)
    writeAcceptance(dir, receipt)
    return receipt
  }
  const event = (type: string, delta: number, extra = {}) =>
    line('event_msg', { type, thread_id: thread, turn_id: turn, ...extra }, delta)
  const client = randomUUID()
  const user = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] }, 2)
    + event('item_completed', 3, { item: { type: 'UserMessage', id: randomUUID(), client_id: client,
      content: [{ type: 'text', text: message, text_elements: [] }] } })
  const start = event('task_started', 1), done = event('task_complete', 1000, { last_agent_message: 'ok' })
  const proof = (before?: number) => nativeCodexProof(probe, env, before)
  return { file, writer, binding, turn, thread, client, dir, start, done, user, record, proof }
}

test('a short new turn is provable after 210k older records, even after another append', () => {
  const x = fixture(false, file => {
    const old = randomUUID()
    appendFileSync(file, line('event_msg', { type: 'task_started', turn_id: old }))
    const block = line('response_item', { type: 'reasoning' }).repeat(1000)
    for (let i = 0; i < 210; i++) appendFileSync(file, block)
    appendFileSync(file, line('event_msg', { type: 'task_complete', turn_id: old }))
  })
  appendFileSync(x.file, x.start + x.user)
  x.record(true)
  expect(x.proof()?.terminal).toBe(false)
  appendFileSync(x.file, x.done)
  expect(x.proof()).toMatchObject({ turnId: x.turn, terminal: true, success: true })
})

test('earlier native duplicate veto survives cold, warm, and a prefix rewrite plus append', () => {
  let position = -1, delivery = ''
  const x = fixture(false, (file, _, id) => {
    delivery = id
    const old = randomUUID()
    const prefix = line('event_msg', { type: 'task_started', turn_id: old }) +
      line('response_item', { type: 'message', role: 'user',
        content: [{ type: 'input_text', text: rendered + '\n[iapeer deliveryId=' + id + ']' }] })
    position = statSync(file).size + Buffer.from(prefix).indexOf(id)
    appendFileSync(file, prefix + line('response_item', { type: 'reasoning', text: 'ю'.repeat(400_000) }) +
      line('event_msg', { type: 'task_complete', turn_id: old }))
  })
  appendFileSync(x.file, x.start + x.user + x.done)
  x.record(false)
  expect(x.proof()).toBeUndefined()
  expect(x.proof()).toBeUndefined()
  const changeAndAppend = (id: string) => {
    const fd = openSync(x.file, 'r+')
    try { writeSync(fd, id, position) } finally { closeSync(fd) }
    appendFileSync(x.file, (x.start + x.done).replaceAll(x.turn, randomUUID()))
  }
  changeAndAppend(randomUUID())
  expect(x.proof()?.success).toBe(true)
  changeAndAppend(delivery)
  expect(x.proof()).toBeUndefined()
  // A growing EOF must not slide the duplicate out of the lookbehind.
  appendFileSync(x.file, x.start.replaceAll(x.turn, randomUUID()))
  longWork(x.file)
  expect(x.proof()).toBeUndefined()
})

test('a late steer needs its actual start; interrupted work is not covered by a later success', () => {
  const x = fixture(false, (file, turn) => {
    appendFileSync(file, line('event_msg', { type: 'task_started', turn_id: turn }))
    longWork(file)
  })
  appendFileSync(x.file, x.user + line('response_item', { type: 'reasoning' }))
  x.record(false) // history confirmed before a turn was assigned to this receipt
  expect(x.proof()).toMatchObject({ turnId: x.turn, processed: true, terminal: false, success: false })
  const later = randomUUID()
  appendFileSync(x.file, (x.start + x.done).replaceAll(x.turn, later))
  expect(x.proof()).toMatchObject({ turnId: x.turn, terminal: false, success: false })
})

test('a refusal fingerprint before the short lookbehind is not lost', () => {
  const usage = line('event_msg', { type: 'token_count', rate_limits: {}, info: { total_token_usage: { total_tokens: 50 } } })
  const x = fixture(false, file => {
    const old = randomUUID()
    appendFileSync(file, line('event_msg', { type: 'task_started', turn_id: old }) + usage +
      line('response_item', { type: 'reasoning', text: 'x'.repeat(320 * 1024) }) +
      line('event_msg', { type: 'task_complete', turn_id: old }))
  })
  appendFileSync(x.file, x.start + x.user)
  x.record(true)
  appendFileSync(x.file, usage + x.done)
  expect(x.proof()).toMatchObject({ turnId: x.turn, terminal: true, success: false })
})

test.each(['managed', 'legacy', 'short-control'])('IAP: exact turn, own terminal and cutoff (%s)', mode => {
  const managed = mode !== 'legacy'
  const x = fixture(managed)
  appendFileSync(x.file, x.start + x.user)
  x.writer?.refresh()
  const receipt = x.record(true)
  if (mode !== 'short-control') longWork(x.file)
  else appendFileSync(x.file, line('response_item', { type: 'reasoning' }, 5))
  x.writer?.refresh()
  appendFileSync(x.file, x.done)
  if (managed) expect(x.proof()?.terminal).not.toBe(true) // terminal above observedTo
  x.writer?.refresh()
  expect(x.proof()).toMatchObject({ turnId: x.turn, rolloutId: x.thread, input: receipt.codexInput!,
    processed: true, terminal: true, success: true })
  expect(x.proof(ts + 1000)?.terminal).not.toBe(true)
  if (managed) {
    x.writer!.clear()
    appendFileSync(x.file, x.start + x.user) // bytes outside the retired interval cannot alter its proof
    expect(x.proof()).toMatchObject({ dialogEpoch: x.binding!.epoch, terminal: true })
    for (const changed of [{ epoch: randomUUID() }, { generation: randomUUID() }]) {
      writeAcceptance(x.dir, { ...receipt, snapshot: { ...receipt.snapshot, dialog: { ...receipt.snapshot.dialog!, ...changed } } })
      expect(x.proof()).toBeUndefined()
    }
    writeAcceptance(x.dir, { ...receipt, snapshot: { ...receipt.snapshot, rolloutId: randomUUID() } })
    expect(x.proof()).toBeUndefined()
  }
})

test('long managed IAP: queue history alone cannot consume a terminal, and a Web quotation is not a TUI item', () => {
  const x = fixture()
  x.record(false)
  appendFileSync(x.file, x.start)
  longWork(x.file)
  appendFileSync(x.file, x.done)
  x.writer!.refresh()
  expect(x.proof()).toBeUndefined()
  const next = (x.start + x.user + x.done).replaceAll(x.turn, randomUUID())
  appendFileSync(x.file, next.replace(x.client, newWebClient()))
  x.writer!.refresh()
  expect(x.proof()).toBeUndefined()
})

test('long managed IAP: delayed queue ingestion, torn tail and a duplicate in a later turn', () => {
  const x = fixture()
  x.record(false)
  appendFileSync(x.file, x.start)
  longWork(x.file)
  appendFileSync(x.file, x.user + x.done.slice(0, -3))
  x.writer!.refresh()
  expect(x.proof()?.terminal).not.toBe(true)
  appendFileSync(x.file, x.done.slice(-3))
  x.writer!.refresh()
  expect(x.proof()).toMatchObject({ turnId: x.turn, success: true, terminal: true })
  appendFileSync(x.file, (x.start + x.user + x.done).replaceAll(x.turn, randomUUID()).replace(x.client, randomUUID()))
  x.writer!.refresh()
  expect(x.proof()).toBeUndefined()
})

test.each(['long', 'short-control'])('managed IAP: no stale success on same-size rewrite or inode replacement (%s)', mode => {
  const x = fixture()
  appendFileSync(x.file, x.start + x.user)
  x.writer!.refresh()
  x.record(true)
  if (mode === 'long') longWork(x.file)
  appendFileSync(x.file, x.done)
  x.writer!.refresh()
  expect(x.proof()?.success).toBe(true)
  const size = statSync(x.file).size
  // Same inode, size, receipt, epochs and observation bound, now the wrong terminal.
  const offset = size - Buffer.byteLength(x.done)
  const replace = (text: string) => {
    const fd = openSync(x.file, 'r+')
    try { writeSync(fd, text, offset) } finally { closeSync(fd) }
    expect(statSync(x.file).size).toBe(size)
  }
  replace(x.done.replace(x.turn, randomUUID()))
  expect(x.proof()?.terminal).not.toBe(true)
  replace(x.done)
  expect(x.proof()?.success).toBe(true)
  renameSync(x.file, x.file + '.old')
  copyFileSync(x.file + '.old', x.file)
  expect(x.proof()).toBeUndefined()
})

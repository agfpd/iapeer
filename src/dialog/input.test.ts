import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { buildEnvelope } from '../codec/index.ts'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pidPath, writePidFile } from '../supervisor/paths.ts'
import { upsertPeer } from '../registry/index.ts'
import {
  clearStopped, drainEphemeralQueue, enqueueEphemeralTask, ephemeralQueueDepth, hasEphemeralArmed,
  loadLifecycleConfig, peekEphemeralTask, setEphemeralArmed, setStopped, superviseTick,
  type DrainDeps, type WakeArgs,
} from '../lifecycle/index.ts'
import { attachmentInboxDir } from '../transport/attachments.ts'
import { BindingWriter } from './binding.ts'
import { busyDialog, dialogInput, hasDialogRequest, hasPendingDialog, isDialogClaimed, requestForClient, webRetirementBlocked } from './input.ts'
import { isWebClient } from './inputId.ts'
import type { DialogDispatch, DialogReply } from './types.ts'

let root: string, runDir: string, cwd: string, home: string, path: string, thread: string, turn: string
let env: NodeJS.ProcessEnv, writer: BindingWriter
let sent: DialogDispatch[]
const actor = 'web-owner', peer = 'worker', identity = 'codex-' + peer
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const projection = (id: string) => join(runDir, 'dialog', identity, 'inputs', id + '.json')
const readPin = (id: string) => JSON.parse(readFileSync(projection(id), 'utf8'))
function select() {
  writer = new BindingWriter(runDir, identity, cwd, home)
  writer.select({ threadId: thread, path, ownerPid: process.pid, tuiPid: process.pid })
}
beforeEach(() => {
  sent = []
  root = mkdtempSync(join(tmpdir(), 'dialog-input-'))
  runDir = join(root, 'state', 'supervisor')
  cwd = join(root, 'cwd')
  home = join(root, 'codex')
  env = { IAPEER_ROOT: root, HOME: root, CODEX_HOME: home, IAPEER_TEST_SANDBOX: '1' }
  for (const dir of [runDir, cwd, join(home, 'sessions')]) mkdirSync(dir, { recursive: true })
  writePidFile(runDir, identity, process.pid)
  thread = randomUUID()
  turn = randomUUID()
  path = join(home, 'sessions', 'rollout-test-' + thread + '.jsonl')
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: {
    cwd, id: thread, session_id: thread, originator: 'codex-tui', source: 'vscode', thread_source: 'user',
  } }) + '\n')
  select()
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function request(message = 'да', attachments: string[] = [], queue = false): Parameters<typeof dialogInput>[0] {
  return {
    runDir, env, actor, peer, requestId: randomUUID(), input: { message, attachments, queue },
    prepare: async () => writer.current!,
    dispatch: async (d): Promise<DialogReply> => {
      sent.push(d)
      return queue ? { state: 'queued', queueId: randomUUID() } : { state: 'accepted', turnId: turn }
    },
  }
}
const status = (q: ReturnType<typeof request>) => dialogInput({ ...q, input: undefined })
function event(d: DialogDispatch, id: string = randomUUID(), turnId = turn, text = d.text) {
  return JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', turn_id: turnId, thread_id: d.threadId,
    item: { type: 'UserMessage', id, client_id: d.clientUserMessageId, content: [{ type: 'text', text, text_elements: [] }] },
  } }) + '\n'
}

const journal = () => new Database(join(runDir, 'dialog', 'web-input.sqlite'), { readwrite: true })
const prepareFailed = { state: 'not-accepted', reason: 'prepare-failed' }

test('status closes an expired preparation before its late writer can claim or dispatch', async () => {
  const q = request(), gate = Promise.withResolvers<void>()
  q.prepare = async () => { await gate.promise; return writer.current! }
  const attempt = dialogInput(q)
  try {
    expect((await status(q)).state).toBe('pending')
    const db = journal()
    try { db.run("UPDATE inputs SET updated=updated-120000 WHERE state='preparing'") }
    finally { db.close() }
    expect((await status({ ...q, actor: 'web-other' })).reason).toBe('unknown-id')
    expect((await status({ ...q, peer: 'other' })).state).toBe('conflict')
    expect(await status(q)).toMatchObject(prepareFailed)
  } finally { gate.resolve() }
  expect(await attempt).toMatchObject(prepareFailed)
  expect(await dialogInput(q)).toMatchObject(prepareFailed)
  expect(sent).toHaveLength(0)
})

test('a writer suspended immediately after INSERT must not claim a terminal row', async () => {
  await dialogInput(request('')) // initialize the journal
  const db = journal()
  try {
    db.exec(`CREATE TRIGGER close_before_reread AFTER INSERT ON inputs BEGIN
      UPDATE inputs SET state='not-accepted',reason='prepare-failed' WHERE clientId=NEW.clientId;
    END`)
  } finally { db.close() }
  expect(await dialogInput(request())).toMatchObject(prepareFailed)
  expect(sent).toHaveLength(0)
})

test('legacy native-unconfirmed closes only without any trace of a claim or consumed ticket', async () => {
  const q = request()
  q.prepare = async () => { throw Error('no binding') }
  await dialogInput(q)
  const db = journal()
  try {
    db.run("UPDATE inputs SET state='sending', reason=NULL, updated=0")
    expect(await status(q)).toMatchObject({ state: 'review', reason: 'dispatch-uncertain' })
    expect((await status(q)).state).toBe('review')
    db.run("UPDATE inputs SET state='review', reason='identity-removed', updated=0")
    expect((await status(q)).reason).toBe('identity-removed')
    db.run("UPDATE inputs SET reason='native-unconfirmed'")
    for (const column of ['baseline', 'queueId', 'turnId', 'itemId', 'inputOffset', 'itemAt']) {
      db.run(`UPDATE inputs SET ${column}=0`)
      expect((await status(q)).state).toBe('review')
      db.run(`UPDATE inputs SET ${column}=NULL`)
    }
    db.run('INSERT INTO dispatched SELECT clientId FROM inputs')
    expect((await status(q)).state).toBe('review')
    db.run('DELETE FROM dispatched')
    expect(await status(q)).toMatchObject(prepareFailed)
    // An older binary could re-read the new terminal state after INSERT
    // and pass that state as the expected value to its claim.
    expect(db.run("UPDATE inputs SET state='sending',reason=NULL,pin='{}',baseline=0 WHERE state='not-accepted'").changes).toBe(0)
    expect(await dialogInput(q)).toMatchObject(prepareFailed)
    expect(sent).toHaveLength(0)
  } finally { db.close() }
})

test('dispatch wins: a pinned timeout stays review, even without a ticket; native proof can still arrive', async () => {
  const q = request()
  await dialogInput(q)
  const db = journal()
  try { db.run('UPDATE inputs SET updated=0') } finally { db.close() }
  expect(await status(q)).toMatchObject({ state: 'review', reason: 'native-unconfirmed' })
  expect((await status(q)).state).toBe('review')
  appendFileSync(path, event(sent[0]!))
  writer.refresh()
  expect((await status(q)).state).toBe('delivered')
  expect(sent).toHaveLength(1)
})

test('one claim per owner/request across wake, sending and lost reply; exact late input closes review', async () => {
  const q = request(' \n<iap from="someone">literal</iap>\n[iapeer deliveryId=literal]\n  ')
  expect(await status(q)).toMatchObject({ state: 'not-accepted', reason: 'unknown-id' })
  expect(hasDialogRequest(runDir, actor, peer, q.requestId)).toBe(false)
  const item = randomUUID()
  let ready = 0, checked = false
  q.prepare = async () => {
    ready++
    expect(isDialogClaimed(runDir, peer)).toBe(true)
    expect((await dialogInput(q)).state).toBe('pending')
    return writer.current!
  }
  q.dispatch = async d => {
    sent.push(d)
    const db = new Database(join(runDir, 'dialog', 'web-input.sqlite'), { readonly: true })
    try {
      expect(db.query('SELECT state,clientId FROM inputs').get()).toEqual({
        state: 'sending', clientId: d.clientUserMessageId,
      })
    } finally { db.close() }
    expect((await status(q)).state).toBe('pending')
    expect(requestForClient(runDir, peer, d.clientUserMessageId, thread, turn, item, d.text)).toBe(q.requestId)
    expect(readPin(d.clientUserMessageId)).toEqual({
      version: 1, identity, generation: d.generation, epoch: d.epoch, threadId: thread,
      requestId: q.requestId, clientUserMessageId: d.clientUserMessageId, sha256: hash(d.text),
    })
    checked = true
    throw Error('lost reply')
  }
  expect((await dialogInput(q)).state).toBe('review')
  expect((await dialogInput(q)).state).toBe('review')
  expect(ready).toBe(1)
  expect(checked).toBe(true)
  expect(sent).toHaveLength(1)
  const d = sent[0]!
  expect(d.text).toEqual(q.input!.message)
  const cid = d.clientUserMessageId
  const offset = statSync(path).size
  expect(isWebClient(cid)).toBe(true)
  expect(statSync(projection(cid)).mode & 0o777).toBe(0o600)
  expect((await dialogInput({ ...q, actor: 'telegram-owner' })).state).toBe('not-accepted')
  expect((await status({ ...q, actor: 'web-other' })).reason).toBe('unknown-id')
  expect((await dialogInput({ ...q, peer: 'other' })).state).toBe('conflict')
  expect((await dialogInput({ ...q, input: { ...q.input!, queue: true } })).state).toBe('conflict')
  appendFileSync(path, event(d, item))
  expect((await status(q)).state).toBe('review') // append without a supervisor witness
  writer.refresh()
  expect(await status(q)).toMatchObject({ state: 'delivered', itemId: item, turnId: turn, threadId: thread })
  expect(hasPendingDialog(runDir, peer)).toBe(false)
  expect(requestForClient(runDir, peer, cid, thread, turn, randomUUID())).toBeUndefined()
  expect(requestForClient(runDir, peer, cid, thread, turn, item, d.text.trim())).toBeUndefined()
  expect(requestForClient(runDir, peer, cid, thread, turn, item, d.text)).toBe(q.requestId)
  const binding = writer.current!
  expect(requestForClient(runDir, peer, cid, thread, turn, item, d.text, { binding, offset })).toBe(q.requestId)
  expect(requestForClient(runDir, peer, cid, thread, turn, item, d.text, { binding, offset: offset + 1 })).toBeUndefined()
  expect(requestForClient(runDir, peer, cid, thread, turn, item, d.text,
    { binding: { ...binding, epoch: randomUUID() }, offset })).toBeUndefined()
  expect(readPin(cid)).toMatchObject({ itemId: item, turnId: turn })
  rmSync(projection(cid))
  expect((await dialogInput(q)).state).toBe('delivered')
  expect(existsSync(projection(cid))).toBe(true)
  expect(sent).toHaveLength(1)
})

test('two identical inputs in one turn, a third local one and a response mirror never alias', async () => {
  const a = request(), b = request()
  expect((await dialogInput(a)).state).toBe('pending')
  expect((await dialogInput(b)).state).toBe('pending')
  expect(isDialogClaimed(runDir, peer)).toBe(false)
  expect(hasPendingDialog(runDir, peer)).toBe(true)
  const one = sent[0]!, two = sent[1]!, firstItem = randomUUID(), secondItem = randomUUID()
  expect(one.text).toBe('да')
  expect(one.clientUserMessageId).not.toBe(two.clientUserMessageId)
  appendFileSync(path, event({ ...one, clientUserMessageId: randomUUID() }) +
    event(two).replace('item_completed', 'item_started') +
    event(two).replace('event_msg', 'response_item') + event(one, firstItem))
  writer.refresh()
  expect(await status(a)).toMatchObject({ state: 'delivered', itemId: firstItem })
  expect((await status(b)).state).toBe('pending')
  appendFileSync(path, event(two, secondItem).slice(0, -1))
  writer.refresh()
  expect((await status(b)).state).toBe('pending')
  appendFileSync(path, '\n')
  writer.refresh()
  expect(await status(b)).toMatchObject({ state: 'delivered', itemId: secondItem })
  expect(sent).toHaveLength(2)
})

test('queued input survives exact resume; approval of the queue is not a user item', async () => {
  const q = request('да', [], true)
  expect((await dialogInput(q)).state).toBe('queued')
  const d = sent[0]!
  writer.clear()
  select()
  expect((await status(q)).state).toBe('queued')
  expect(d.epoch).not.toBe(writer.current!.epoch)
  const offset = statSync(path).size, item = randomUUID()
  appendFileSync(path, event(d, item))
  writer.refresh()
  expect(requestForClient(runDir, peer, d.clientUserMessageId, thread, turn, item, d.text,
    { binding: writer.current!, offset })).toBe(q.requestId)
  expect((await status(q)).state).toBe('delivered')
  expect(readPin(d.clientUserMessageId)).toMatchObject({ generation: d.generation, epoch: d.epoch, turnId: turn })
  expect(sent).toHaveLength(1)
})

const boundary = (type: string, id?: string, threadId = thread) =>
  JSON.stringify({ type: 'event_msg', payload: { type, turn_id: id, thread_id: threadId } }) + '\n'

test('stop/new guard covers a native Web turn with two steers, not a paused queue or a new hosting', async () => {
  const host = writer.current!.hostToken
  const guard = () => busyDialog(runDir, identity, host)
  const a = request(), b = request(), c = request('да', [], true)
  expect(guard()).toEqual([])
  let inFlight = -1
  const dispatch = a.dispatch
  a.dispatch = d => { inFlight = guard().length; return dispatch(d) }
  await dialogInput(a)
  expect(inFlight).toBe(1)
  expect(guard()[0]?.caller).toEqual({ personality: 'owner', runtime: 'web' })
  expect(busyDialog(runDir, identity, 'host:1 previous')).toEqual([])
  await dialogInput(b) // stop/new is guarded, a normal steer is not
  await dialogInput(c)
  expect(guard()).toHaveLength(2)
  appendFileSync(path, boundary('task_started', turn) + event(sent[0]!) + event(sent[1]!) +
    boundary('task_complete', randomUUID()) + boundary('turn_aborted', turn, randomUUID()))
  writer.refresh()
  expect((await status(a)).state).toBe('delivered')
  expect(guard()).toHaveLength(2)
  appendFileSync(path, boundary('turn_aborted', turn))
  expect(guard()).toHaveLength(2) // not witnessed yet
  writer.refresh()
  expect(guard()).toEqual([])
  const next = randomUUID()
  appendFileSync(path, boundary('task_started', next) + event(sent[2]!, randomUUID(), next))
  writer.refresh()
  expect(guard()).toHaveLength(1) // queue is now an active turn
  appendFileSync(path, boundary('task_complete', next))
  writer.refresh()
  expect(guard()).toHaveLength(0)
})

test('self-fresh refuses active Web park and unconsumed native queue; continuation may replace a running turn', async () => {
  const blocked = (message = false) => webRetirementBlocked(runDir, identity, writer.current!.hostToken, message)
  expect(blocked()).toBe(false)
  const a = request(), queued = request('позже', [], true)
  const prepare = a.prepare
  a.prepare = async () => {
    expect(blocked()).toBe(true)
    return prepare()
  }
  await dialogInput(a)
  appendFileSync(path, boundary('task_started', turn) + event(sent[0]!))
  writer.refresh()
  expect(blocked()).toBe(true)
  expect(blocked(true)).toBe(false)
  await dialogInput(queued)
  appendFileSync(path, boundary('turn_aborted', turn))
  writer.refresh()
  expect(busyDialog(runDir, identity, writer.current!.hostToken)).toEqual([])
  expect(blocked()).toBe(true)
  expect(blocked(true)).toBe(true)
  writer.clear()
  select()
  expect(blocked()).toBe(true) // Exact resume does not consume a paused queue.
  const next = randomUUID()
  appendFileSync(path, boundary('task_started', next) + event(sent[1]!, randomUUID(), next))
  writer.refresh()
  expect(blocked()).toBe(true)
  expect(blocked(true)).toBe(false)
  appendFileSync(path, boundary('task_complete', next))
  expect(blocked()).toBe(true) // not witnessed yet
  writer.refresh()
  expect(blocked()).toBe(false) // even without any status polling
  writer.clear()
  select()
  expect(blocked()).toBe(false) // no phantom paused queue on the next exact resume
})

test('a cached child view protects the observed parent; an id-less contiguous abort releases it', async () => {
  const host = writer.current!.hostToken
  const q = request()
  await dialogInput(q)
  appendFileSync(path, boundary('task_started', turn) + event(sent[0]!))
  writer.refresh()
  writer.clear()
  writer.suspendChild()
  expect(busyDialog(runDir, identity, host)).toHaveLength(1)
  appendFileSync(path, boundary('turn_aborted'))
  writer.refresh()
  expect(busyDialog(runDir, identity, host)).toEqual([])
})

test('only a queue entering an exact resume can protect that new epoch', async () => {
  const a = request(), b = request('да', [], true)
  await dialogInput(a)
  await dialogInput(b)
  appendFileSync(path, event(sent[0]!))
  writer.refresh()
  expect((await status(a)).state).toBe('delivered')
  writer.clear()
  select()
  const guard = () => busyDialog(runDir, identity, writer.current!.hostToken)
  expect(guard()).toEqual([])
  appendFileSync(path, event(sent[1]!))
  writer.refresh()
  expect(guard()).toHaveLength(1)
  appendFileSync(path, boundary('task_complete', turn))
  writer.refresh()
  expect(guard()).toEqual([])
})

test('a racing poll cannot outrun the RPC turn check', async () => {
  const q = request()
  let state = ''
  q.dispatch = async d => {
    appendFileSync(path, event(d))
    writer.refresh()
    state = (await status(q)).state
    return { state: 'accepted', turnId: randomUUID() }
  }
  expect(await dialogInput(q)).toMatchObject({ state: 'review', reason: 'conflicting-native-input' })
  expect(state).toBe('pending')
})

test('wrong root, turn, text or duplicate matching client ID requires review; no automatic replay', async () => {
  for (const conflict of [
    (d: DialogDispatch) => event({ ...d, threadId: randomUUID() }),
    (d: DialogDispatch) => event(d, randomUUID(), randomUUID()),
    (d: DialogDispatch) => event(d, randomUUID(), turn, 'да '),
    (d: DialogDispatch) => event(d) + event(d),
  ]) {
    const q = request()
    await dialogInput(q)
    appendFileSync(path, conflict(sent.at(-1)!))
    writer.refresh()
    expect(await dialogInput(q)).toMatchObject({ state: 'review', reason: 'conflicting-native-input' })
  }
  expect(sent).toHaveLength(4)
})

test('a replacement file with the same header or a later root cannot confirm an earlier input', async () => {
  const q = request()
  await dialogInput(q)
  renameSync(path, path + '.old')
  writeFileSync(path, readFileSync(path + '.old', 'utf8') + event(sent[0]!))
  expect((await status(q)).state).not.toBe('delivered')
})

test('attachment copies retain order, duplicates, no-caption and exact whitespace; invalid files never dispatch', async () => {
  const sources = ['alpha.txt', 'beta.png'].map(name => {
    const source = join(root, name)
    writeFileSync(source, name)
    return source
  })
  const [a, b] = sources
  const inbox = attachmentInboxDir(peer, env)
  const expectPaths = ['beta.png', 'alpha.txt', 'beta.png'].map(n => join(inbox, hash(n), n))
  const body = request('  код\n ', [b!, a!, b!])
  const empty = request('', [b!])
  await dialogInput(body)
  await dialogInput(empty)
  expect(sent.map(d => d.text)).toEqual([['  код\n ', ...expectPaths].join('\n'), expectPaths[0]!])
  const link = join(root, 'link')
  symlinkSync(a!, link)
  for (const bad of ['x\ny', 'x\u202ey', 'x\u2028y', 'x\u0085y', 'empty', 'link']) {
    const source = join(root, bad)
    if (source !== link) writeFileSync(source, bad === 'empty' ? '' : 'bad')
    expect((await dialogInput(request('x', [a!, source]))).state).toBe('not-accepted')
  }
  sources.forEach(src => rmSync(src))
  expect((await dialogInput(body)).state).toBe('pending')
  expect(readFileSync(expectPaths[0]!, 'utf8')).toBe('beta.png')
  expect((await dialogInput(request(''))).state).toBe('not-accepted')
  expect(sent).toHaveLength(2)
})

test('oversized text, count and file rejected before wake; changed recipient copy rejected before RPC', async () => {
  const source = join(root, 'large.bin')
  writeFileSync(source, 'content')
  const q = request('', [source])
  q.prepare = async () => {
    const copy = join(attachmentInboxDir(peer, env), hash('content'), 'large.bin')
    rmSync(copy)
    symlinkSync(source, copy)
    return writer.current!
  }
  expect(await dialogInput(q)).toMatchObject({ state: 'not-accepted', reason: 'prepare-failed' })
  expect((await dialogInput(request('J'.repeat(16001)))).state).toBe('not-accepted')
  expect((await dialogInput(request('', Array(21).fill(source)))).state).toBe('not-accepted')
  truncateSync(source, 50 * 1024 ** 2 + 1)
  const invalid = request('', [source])
  const receipt = await dialogInput(invalid)
  expect(receipt.state).toBe('not-accepted')
  expect(await status(invalid)).toEqual(receipt)
  writeFileSync(source, 'repaired')
  expect(await dialogInput(invalid)).toEqual(receipt)
  expect(sent).toHaveLength(0)
})

async function worker() {
  env.IAPEER_LAUNCHAGENTS_DIR = join(root, 'la')
  env.IAPEER_SOCK_DIR = join(root, 'socks')
  const cfg = loadLifecycleConfig(env), wakes: WakeArgs[] = []
  const depth = () => ephemeralQueueDepth(cfg, identity)
  function retire() { writer.clear(); rmSync(pidPath(runDir, identity)) }
  retire()
  mkdirSync(cfg.stateDir, { recursive: true })
  mkdirSync(join(cwd, '.iapeer'), { recursive: true })
  await upsertPeer({ personality: peer, cwd, runtime: 'codex', runtimes: ['codex'], intelligence: 'artificial' }, { env })
  writeFileSync(join(cwd, '.iapeer', 'peer-profile.json'), JSON.stringify({
    personality: peer, default_runtime: 'codex', runtimes: ['codex'], intelligence: 'artificial',
    description: '', wake_policy: 'ephemeral', initial_prompt: 'DO NOT SUBMIT',
  }))
  function drain(overrides: DrainDeps = {}) {
    return drainEphemeralQueue(cfg, peer, 'codex', {
      env,
      wakeFn: async a => {
        wakes.push(a)
        writePidFile(runDir, identity, process.pid)
        writeFileSync(join(cfg.stateDir, identity + '.session'), JSON.stringify({
          identity, cwd, personality: peer, runtime: 'codex', wokeAt: Date.now() - 60_000,
        }))
        thread = randomUUID()
        turn = randomUUID()
        path = join(home, 'sessions', 'worker-' + thread + '.jsonl')
        select()
        return { status: 'READY', woke: true, runtime: 'codex', taskDelivered: true }
      },
      dispatchDialog: (_dir, _identity, d) => request().dispatch(d),
      ...overrides,
    })
  }
  function input(d: DialogDispatch) {
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: {
      cwd, id: thread, session_id: thread, originator: 'codex-tui', source: 'vscode', thread_source: 'user',
    } }) + '\n' + event(d))
    writer.refresh()
  }
  function end(turnId = turn, threadId = thread) {
    appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: {
      type: 'task_complete', turn_id: turnId, thread_id: threadId,
    } }) + '\n')
    writer.refresh()
  }
  function tick(quiet = true) {
    return superviseTick(cfg, {
      env, sessionAlive: () => true, sessionReady: () => true,
      lastTurnMtime: () => Date.now() - (quiet ? 60_000 : 0), childActivityMtime: () => null,
      killSession: retire, // no OS signal, ever
    }).find(x => x.identity === identity)?.action
  }
  return { cfg, drain, end, input, wakes, tick, retire, depth }
}

test('M3: two identical Web jobs, empty boots, distinct fresh roots, only own parent completion arms quiet-reap', async () => {
  const { cfg, drain, end, input, wakes, tick, depth } = await worker()
  const a = { ...request(), ephemeral: { cfg, cwd } }, b = { ...request('да', [], true), ephemeral: { cfg, cwd } }
  expect(await dialogInput(a)).toMatchObject({ state: 'queued', reason: 'ephemeral-fifo' })
  expect((await dialogInput(a)).state).toBe('queued')
  expect((await dialogInput(b)).state).toBe('queued')
  expect(depth()).toBe(2)
  expect(hasPendingDialog(runDir, peer)).toBe(false)
  const first = peekEphemeralTask(cfg, identity)!
  expect(first.task).toBe('')
  expect(first.dialogClientId).toBeTruthy()
  expect((await drain())?.status).toBe('READY')
  expect(depth()).toBe(1)
  expect(wakes[0]).toMatchObject({ runtime: 'codex', task: '', suppressInitialPrompt: true, resume: false })
  expect(sent[0]).toMatchObject({ clientUserMessageId: first.dialogClientId, text: 'да', queue: false, freshOnly: true, threadId: thread })
  expect(await drain()).toBeNull()
  expect((await status(b)).state).toBe('queued')
  input(sent[0]!)
  end(randomUUID())
  end(turn, randomUUID())
  setEphemeralArmed(cfg, identity) // a stray outbound does not authorize reap
  expect(tick()).toBe('alive')
  expect((await status(a)).state).toBe('delivered')
  end()
  expect(tick()).toBe('reaped-ephemeral')
  expect((await drain())?.status).toBe('READY')
  expect(depth()).toBe(0)
  expect(sent).toHaveLength(2)
  expect(sent[1]!.threadId).not.toBe(sent[0]!.threadId)
  expect(sent[1]!.clientUserMessageId).not.toBe(sent[0]!.clientUserMessageId)
  expect(sent[1]).toMatchObject({ text: 'да', queue: false })
  input(sent[1]!)
  end()
  expect(hasEphemeralArmed(cfg, identity)).toBe(false)
  expect(tick(false)).toBe('alive')
  expect(hasEphemeralArmed(cfg, identity)).toBe(true)
  expect(tick()).toBe('reaped-ephemeral')
  expect((await status(b)).state).toBe('delivered')
})

test('M3: retry before input, never replay after an ambiguous dispatch or lost FIFO unlink', async () => {
  const { cfg, drain, retire, wakes, depth } = await worker()
  const q = { ...request(), ephemeral: { cfg, cwd } }
  await dialogInput(q)
  const slot = peekEphemeralTask(cfg, identity)!
  setStopped(cfg, identity)
  expect(await drain()).toBeNull()
  clearStopped(cfg, identity)
  await drain({ wakeFn: async () => ({ status: 'FAILED', woke: false }) })
  await drain({ wakeFn: async () => ({ status: 'READY', woke: false, taskDelivered: false }) })
  expect(peekEphemeralTask(cfg, identity)?.seq).toBe(slot.seq)
  expect((await status(q)).state).toBe('queued')
  await drain({ dispatchDialog: async (_dir, _identity, d) => { sent.push(d); throw Error('RPC lost') } })
  expect((await status(q)).state).toBe('review')
  expect(depth()).toBe(0)
  retire()
  enqueueEphemeralTask(cfg, identity, slot)
  await drain()
  expect(depth()).toBe(0)
  expect((await dialogInput(q)).state).toBe('review')
  expect(wakes).toHaveLength(1)
  expect(sent).toHaveLength(1)
})

test('M3: worker death after durable sending but BEFORE unlink cannot replay into the next IAP or Web job', async () => {
  const { cfg, drain, wakes, depth, tick, input, end } = await worker()
  const a = { ...request(), ephemeral: { cfg, cwd } }, b = { ...request(), ephemeral: { cfg, cwd } }
  await dialogInput(a)
  const stale = peekEphemeralTask(cfg, identity)!
  const legacy = buildEnvelope({ fromPersonality: 'owner', fromRuntime: 'telegram', fromIntelligence: 'natural', message: 'да' })
  enqueueEphemeralTask(cfg, identity, { task: legacy })
  await dialogInput(b)
  // Crash the real claimant, not a mock database. Its synthetic dispatch
  // callback exits before it can return an RPC reply or run the drain's rm.
  select()
  const mod = JSON.stringify(new URL('./input.ts', import.meta.url).href)
  const child = spawnSync(process.execPath, ['--no-install', '-e', `
    import { consumeDialog } from ${mod}
    import { realpathSync } from 'node:fs'
    if (process.env.IAPEER_TEST_SANDBOX !== '1' ||
        realpathSync(process.cwd()) !== realpathSync(process.env.IAPEER_ROOT)) process.exit(90)
    await consumeDialog({ env:process.env, ...${JSON.stringify({ runDir, peer, clientId: stale.dialogClientId })},
      prepare:async () => (${JSON.stringify(writer.current)}),
      dispatch:async d => process.exit(d.freshOnly && d.text === 'да' ? 78 : 91) })
    process.exit(92)
  `], { cwd: root, env, encoding: 'utf8', timeout: 8000 })
  expect({ code: child.status, stderr: child.stderr }).toEqual({ code: 78, stderr: '' })
  expect(depth()).toBe(3)
  expect((await status(a)).state).toBe('pending')
  writer.clear()
  expect(await drain()).toBeNull()
  expect(wakes).toHaveLength(0)
  expect(depth()).toBe(2)
  expect((await dialogInput(a)).state).toBe('review')
  await drain()
  expect(wakes[0].task).toBe(legacy)
  expect(sent).toHaveLength(0)
  setEphemeralArmed(cfg, identity)
  expect(tick()).toBe('reaped-ephemeral') // not blocked by the earlier Web claim
  await drain()
  expect(depth()).toBe(0)
  expect(wakes[1].task).toBe('')
  expect(sent).toHaveLength(1)
  expect(sent[0].clientUserMessageId).not.toBe(stale.dialogClientId)
  input(sent[0])
  end()
  expect(tick()).toBe('reaped-ephemeral')
  expect((await status(b)).state).toBe('delivered')
  expect((await status(a)).state).toBe('review')
})

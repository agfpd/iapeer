// No daemon or Codex process. Exercise the real binding journal, receipt,
// lifecycle and watcher readers against synthetic roots under a private HOME.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listPeers } from '../cli/index.ts'
import { buildFleetSnapshot } from '../daemon/fleet.ts'
import { opencodePaths } from '../opencode/config.ts'
import { scanMuteEvents } from '../daemon/mutewatch.ts'
import { processLimitResumes } from '../daemon/limitresume.ts'
import { upsertPeer } from '../registry/index.ts'
import { failureContainsTask } from '../daemon/failoverProof.ts'
import { selectStalledGoals } from '../daemon/goalwatch.ts'
import { dialogWatch } from '../daemon/sessionfiles.ts'
import { ActivityBoard, scanTurnStates, turnWatchTick } from '../daemon/turnwatch.ts'
import { writeAcceptance } from '../launch/acceptanceStore.ts'
import { codexAdapter } from '../launch/adapters/codex.ts'
import { codexReceiptBaseline, dialogReceiptSnapshot } from '../launch/codexDelivery.ts'
import { codexParentMeta } from '../launch/codexTurn.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { readLimitPark, recordLimitPark } from '../lifecycle/limitpark.ts'
import { nativeIdle } from '../supervisor/nativeIdle.ts'
import { defaultRunDir, pidPath, servePath, writePidFile } from '../supervisor/paths.ts'
import { compactDoneBaseline, compactTranscriptHasDone, deliveryCompleted, deliveryLanded, deliveryProcessed } from '../transport/index.ts'
import { bindingsPath, BindingWriter } from './binding.ts'
import { newWebClient } from './inputId.ts'
import { legacyHostToken, markLegacyDialogHosts, selectedDialog } from './selection.ts'
import { ServiceFence } from './service.ts'
import { dialogEvents } from './events.ts'

const peer = 'probe', identity = 'codex-' + peer, at = Date.UTC(2026, 11, 27)
const line = (type: string, payload: object, delta = 0) => JSON.stringify({ type, payload, timestamp: new Date(at + delta) }) + '\n'
const event = (type: string, delta: number, data = {}) => line('event_msg', { type, ...data }, delta)
const header = (id: string, extra = {}) => line('session_meta', { id, session_id: id, source: 'vscode',
  cwd, originator: 'codex-tui', thread_source: 'user', agent_path: '/root', ...extra })
const path = (id: string) => join(home, 'sessions', 'rollout-' + id + '.jsonl')
const select = (id: string) => writer.select({ threadId: id, path: path(id), ownerPid: process.pid, tuiPid: process.pid })
const refusal = event('task_complete', 12, { error: { codex_error_info: 'usage_limit_exceeded' } })
function completed(id: string, text: string, web = false) {
  const meta = { thread_id: id, turn_id: randomUUID() }
  return event('task_started', 1, meta)
    + line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }, 2)
    + event('item_completed', 3, { ...meta, item: { type: 'UserMessage', id: randomUUID(),
      client_id: web ? newWebClient() : randomUUID(), content: [{ type: 'text', text, text_elements: [] }] } })
    + event('agent_message', 4, meta)
    + event('token_count', 5, { info: { last_token_usage: { total_tokens: 101 } } })
    + event('task_complete', 6, { ...meta, last_agent_message: 'done' })
}
let cwd: string, home: string, runDir: string, env: NodeJS.ProcessEnv, writer: BindingWriter
const deps = () => ({ env, board: new ActivityBoard(), supervisorRunDir: runDir, codexSessionsDir: join(home, 'sessions'),
  claudeProjectsDir: join(cwd, 'projects'), dialogPeers: [{ personality: peer, cwd }], peerByCwd: () => peer })
const ctx = () => ({ env, personality: peer, supervisorRunDir: runDir })
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dialog-parity-')))
  home = join(cwd, 'custom-codex-home')
  env = { HOME: cwd, CODEX_HOME: home, IAPEER_ROOT: join(cwd, 'core'), IAPEER_TEST_SANDBOX: '1', IAPEER_CODEX_DIALOG: '1' }
  runDir = defaultRunDir(env)
  mkdirSync(runDir, { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writePidFile(runDir, identity, process.pid)
  writer = new BindingWriter(runDir, identity, cwd, home)
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

test('only the TUI parent participates in activity, refusal, native idle and resume; /new resets the board', () => {
  const a = randomUUID(), b = randomUUID(), cli = randomUUID(), editor = randomUUID()
  const watch = deps()
  const idle = () => nativeIdle({ env, childPid: process.pid, runtime: 'codex', cwd, lastInputAt: at })
  select(a)
  writeFileSync(path(cli), header(cli, { source: 'cli' }) + refusal)
  writeFileSync(path(editor), header(editor) + refusal)
  expect(codexAdapter.resolveResume(cwd, ctx()).ok).toBe(false)
  expect(codexAdapter.lastTurnMtime(cwd, ctx())).toBeNull()
  expect(scanTurnStates(watch, 0)).toEqual([])
  expect(idle().ok).toBe(false)
  writeFileSync(path(a), header(a) + completed(a, 'да'))
  writer.refresh()
  expect(idle()).toMatchObject({ ok: true, nativeFile: path(a), resumeRef: a, contextTokens: 101 })
  expect(codexAdapter.lastTurnMtime(cwd, ctx())).toBe(at + 6)
  expect(turnWatchTick(watch, 0).transitions).toBe(1)
  expect(watch.board.get(peer, 'codex', at + 100)).toBe('idle')
  expect(scanMuteEvents(watch, 0)).toEqual([])
  appendFileSync(path(a), refusal)
  writer.refresh()
  expect(scanMuteEvents(watch, 0).map(d => d.file)).toEqual([path(a)])
  select(b)
  turnWatchTick(watch, 0)
  expect(watch.board.get(peer, 'codex', at + 100)).toBeUndefined()
  expect(scanMuteEvents(watch, 0)).toEqual([])
  writeFileSync(path(b), header(b) + event('task_started', 12))
  writer.clear()
  appendFileSync(path(a), event('task_started', 999))
  expect(codexAdapter.resolveResume(cwd, ctx())).toEqual({ ok: true, ref: b })
  expect(codexAdapter.newestActivityMtime(cwd, ctx())).toBe(statSync(path(b)).mtimeMs)
  expect(idle().ok).toBe(false)
  appendFileSync(path(b), completed(b, 'after close'))
  expect(codexAdapter.resolveResume(cwd, ctx()).ok).toBe(false)
  renameSync(path(b), path(b) + '.old')
  writeFileSync(path(b), header(b))
  expect(codexAdapter.resolveResume(cwd, ctx()).ok).toBe(false)
  writeFileSync(bindingsPath(runDir, identity), '{broken')
  expect(codexAdapter.resolveResume(cwd, ctx()).ok).toBe(false)
})

test('Fleet keeps the last witnessed Codex item after parking, not a later append or an older runtime', async () => {
  await upsertPeer({ runtime: 'codex', runtimes: ['codex', 'opencode'], personality: peer, cwd }, { env })
  const row = () => buildFleetSnapshot(env, loadLifecycleConfig(env), { listPeers }, at).peers[0]
  const id = randomUUID()
  writeFileSync(path(id), header(id) + event('task_complete', 1))
  select(id) // resume: the old prefix is outside this interval
  appendFileSync(path(id), event('task_started', 2)
    + event('item_completed', 3, { thread_id: id, item: { type: 'CommandExecution' } }))
  writer.clear()
  rmSync(pidPath(runDir, identity))
  appendFileSync(path(id), event('token_count', 4) + event('task_complete', 5))
  expect(row()).toMatchObject({ last_active_runtime: 'codex', last_active_ms: at + 3 })

  const oc = opencodePaths(peer, { env })
  mkdirSync(oc.dir, { recursive: true })
  writeFileSync(oc.events, '{}\n')
  const old = new Date(Date.UTC(2026, 10, 21))
  utimesSync(oc.events, old, old)
  expect(row()).toMatchObject({ last_active_runtime: 'codex', last_active_ms: at + 3 })
  expect(selectedDialog(env, identity)?.fileKey).toBeUndefined()
  expect(codexAdapter.resolveResume(cwd, ctx()).ok).toBe(false)
  expect(codexAdapter.newestActivityMtime(cwd, ctx())).toBeNull()
  expect(codexAdapter.lastTurnMtime(cwd, ctx())).toBeNull()

  renameSync(path(id), path(id) + '.old')
  writeFileSync(path(id), readFileSync(path(id) + '.old')) // same bytes, different inode
  expect(row()).toMatchObject({ last_active_runtime: 'opencode', last_active_ms: old.getTime() })
})

test('binding is not a blanket source allowlist', () => {
  const id = randomUUID()
  expect(codexParentMeta(JSON.parse(header(id)))).toBe(false)
  expect(codexParentMeta(JSON.parse(header(id)), id)).toBe(true)
  for (const bad of [{ originator: 'editor' }, { thread_source: 'thread_title' }, { agent_path: '/root/child' },
    { parent_thread_id: id }, { session_id: randomUUID() }, { forked_from_id: id }])
    expect(codexParentMeta(JSON.parse(header(id, bad)), id)).toBe(false)
})

test('rollback A → live embedded B → sleep B cannot resurrect A; new managed boot waits for C', () => {
  const a = randomUUID(), b = randomUUID(), c = randomUUID()
  select(a)
  writeFileSync(path(a), header(a) + completed(a, 'before'))
  writer.clear()
  const idx = bindingsPath(runDir, identity)
  const doc = JSON.parse(readFileSync(idx, 'utf8'))
  doc.intervals[0].hostToken = 'host:1 previous'
  writeFileSync(idx, JSON.stringify(doc))
  expect(selectedDialog(env, identity)?.threadId).toBe(a)
  const file = servePath(runDir, identity)
  const spec = { cwd, argv: ['codex', '--no-alt-screen'], env: { PEER_IDENTITY: identity, PEER_RUNTIME: 'codex' } }
  writeFileSync(file, JSON.stringify(spec))
  writeFileSync(path(b), header(b, { source: 'cli' }))
  expect(legacyHostToken(runDir, identity)).toStartWith('host:' + process.pid)
  expect(selectedDialog(env, identity)).toBeUndefined()
  markLegacyDialogHosts(runDir)
  rmSync(file)
  expect(selectedDialog(env, identity)).toBeUndefined()
  expect(codexAdapter.resolveResume(cwd, ctx()).ref).toBe(b)
  writeFileSync(file, JSON.stringify({ ...spec, env: { ...spec.env, IAPEER_CODEX_DIALOG: '1' } }))
  expect(legacyHostToken(runDir, identity)).toBeUndefined()
  expect(selectedDialog(env, identity)).toBeNull()
  writer = new BindingWriter(runDir, identity, cwd, home)
  select(c)
  writeFileSync(path(c), header(c) + completed(c, 'after'))
  writer.refresh()
  expect(selectedDialog(env, identity)?.threadId).toBe(c)
  writer.clear()
  rmSync(file)
  expect(codexAdapter.resolveResume(cwd, ctx()).ref).toBe(c)
})

test.each([false, true])('cold IAP recovery: exact historical interval and non-Web carrier required (Web copy=%s)', web => {
  const a = randomUUID(), id = randomUUID(), b = randomUUID()
  const binding = select(a)
  const rendered = '<iap from="test">да</iap>', message = rendered + '\n[iapeer deliveryId=' + id + ']'
  const snapshot = dialogReceiptSnapshot(home, cwd, binding)
  const recover = () => codexReceiptBaseline(home, cwd, message, snapshot, undefined, runDir)
  writeFileSync(path(b), header(b) + completed(b, message))
  expect(recover().landed()).toBe(false)
  writeFileSync(path(a), header(a) + completed(a, message, web))
  writer.clear()
  select(b)
  appendFileSync(path(a), completed(a, message, !web)) // never import post-retirement bytes
  const r = recover()
  expect(r.landed()).toBe(!web)
  expect(codexReceiptBaseline(home, cwd, message, snapshot).landed()).toBe(false)
  writeAcceptance(runDir, { id, identity, message, home, cwd, snapshot, token: binding.hostToken.slice(5),
    createdAt: at, updatedAt: at, writerPid: process.pid, writerToken: null, status: 'delivered', codexInput: r.binding() })
  const probe = { ...ctx(), runtime: 'codex', identity, cwd, rendered, ts: at, nativeDeliveryId: id, sessionToken: binding.hostToken }
  expect(deliveryLanded(probe, env)).toBe(!web)
  expect(deliveryProcessed(probe, env)).toBe(!web)
  expect(deliveryCompleted(probe, env, undefined, true)).toBe(!web)
  expect(deliveryCompleted({ ...probe, nativeDeliveryId: undefined, file: path(a) }, env)).toBe(false)
})

test('managed IAP cannot use a UserMessage with a missing client identifier', () => {
  const a = randomUUID()
  const message = '<iap>literal</iap>\n[iapeer deliveryId=' + randomUUID() + ']'
  const snapshot = dialogReceiptSnapshot(home, cwd, select(a))
  writeFileSync(path(a), header(a) + completed(a, message).replace(/"client_id":"[^"]+",/, ''))
  writer.refresh()
  expect(codexReceiptBaseline(home, cwd, message, snapshot, undefined, runDir).landed()).toBe(false)
})

test('service projection: before first speech, cursor replay, same-turn Web steer, exact resume and local quotation', () => {
  const id = randomUUID(), turn = randomUUID(), client = randomUUID()
  const text = '[iapeer assessment v1 id=' + randomUUID() + ']\nPrivate'
  const b = select(id)
  writeFileSync(b.path, header(id))
  writer.refresh()
  const service = new ServiceFence(runDir)
  const ready = { hosting:b.hostToken, resumeRef:id, nativeFile:b.path }
  const call = { method:'turn/start', params:{threadId:id, clientUserMessageId:client, input:[{type:'text',text}]} }
  const eventFor = (item: object) => event('item_completed',2,{thread_id:id,turn_id:turn,item:{id:randomUUID(),...item}})
  const input = (key: string) => eventFor({type:'UserMessage', client_id:key, content:[{type:'text',text,text_elements:[]}]})
  const speech = (t: string, phase = 'commentary') => eventFor({type:'AgentMessage',phase,content:[{type:'Text',text:t}]})
  const projection = (cursor?:string) => dialogEvents(runDir,peer,cursor).events.map(e => e.text)
  expect(service.arm(b,{...ready,resumeRef:randomUUID()},text,() => true)).toBe(false)
  expect(service.arm(b,ready,text,() => true)).toBe(true)
  service.beforeForward(b,{...call, params:{...call.params,threadId:randomUUID(),clientUserMessageId:null}})
  service.beforeForward(b,call)
  const nativeInput = input(client)
  appendFileSync(b.path,event('task_started',1,{thread_id:id,turn_id:turn}) + nativeInput)
  writer.refresh()
  const cursor = dialogEvents(runDir,peer).cursor
  appendFileSync(b.path,speech('private') + nativeInput + speech('more private','final_answer'))
  writer.refresh()
  // No terminal yet and the client starts exactly at the first speech.
  expect(projection(cursor)).toEqual([])
  appendFileSync(b.path,input(newWebClient()) + speech('steered') + speech('answer','final_answer'))
  writer.refresh()
  expect(projection()).toEqual(['steered','answer'])
  expect(projection(cursor)).toEqual(['steered','answer'])
  writer.clear()
  writer = new BindingWriter(runDir,identity,cwd,home)
  const next = select(id)
  // Even deliberately repeating old turn/client ids in a different
  // epoch does not grant provenance to an unarmed submission.
  service.beforeForward(next,call)
  appendFileSync(b.path,input(client) + speech('ordinary quotation'))
  writer.refresh()
  expect(projection(cursor)).toEqual(['steered','answer','ordinary quotation'])
})

test('service provenance does not follow text, a failed paste, a competing TUI client, or a Web-shaped client', () => {
  const id = randomUUID(), turn = randomUUID(), client = randomUUID()
  const b = select(id)
  writeFileSync(b.path,header(id))
  writer.refresh()
  const service = new ServiceFence(runDir)
  const ready = { hosting:b.hostToken, resumeRef:id, nativeFile:b.path }
  const call = (key:string,text = 'exact') => ({ method:'turn/start',
    params:{threadId:id,clientUserMessageId:key,input:[{type:'text',text}]} })
  const add = (label:string) => {
    const meta = {thread_id:id,turn_id:turn}
    appendFileSync(b.path,event('item_completed',1,{...meta,item:{type:'UserMessage',id:randomUUID(),
      client_id:client,content:[{type:'text',text:'exact',text_elements:[]}]}})
      + event('item_completed',2,{...meta,item:{type:'AgentMessage',id:randomUUID(),
        phase:'final_answer',content:[{type:'Text',text:label}]}}))
    writer.refresh()
  }
  expect(service.arm(b,ready,'exact',() => false)).toBe(true)
  service.beforeForward(b,call(client))
  add('intervening local input')
  expect(service.arm(b,ready,'exact',() => true)).toBe(true)
  service.beforeForward(b,call(client,'different'))
  service.beforeForward(b,call(client))
  add('not armed')
  expect(service.arm(b,ready,'exact',() => true)).toBe(true)
  service.beforeForward(b,call(randomUUID()))
  add('not that client')
  expect(service.arm(b,ready,'exact',() => true)).toBe(true)
  expect(() => service.beforeForward(b,call(newWebClient()))).toThrow()
  expect(dialogEvents(runDir,peer).events.map(e=>e.text)).toEqual(['intervening local input','not armed','not that client'])
})

test.each([false, true])('assessment requires a fenced epoch and a TUI item (Web copy=%s)', web => {
  const id = randomUUID()
  const b = select(id)
  const rendered = '[iapeer assessment v1 id=' + randomUUID() + ']\nTest'
  writeFileSync(path(id), header(id))
  writer.refresh()
  const probe = { ...ctx(), runtime: 'codex', identity, cwd, ts: at, rendered, file: path(id),
    codexAssessment: { generation: b.generation, epoch: b.epoch, offset: statSync(path(id)).size } }
  appendFileSync(path(id), completed(id, rendered, web))
  writer.refresh()
  expect(deliveryProcessed(probe, env)).toBe(!web)
  expect(deliveryCompleted(probe, env)).toBe(!web)
  select(id)
  expect(deliveryCompleted(probe, env)).toBe(false)
})

test('limit resume rechecks the selected root at the point of paste, after the first sweep check', async () => {
  const a = randomUUID(), b = randomUUID()
  await upsertPeer({runtime:'codex',personality:peer,cwd,intelligence:'artificial'},{env})
  select(a)
  writeFileSync(path(a), header(a) + refusal)
  writer.refresh()
  const cfg = loadLifecycleConfig(env)
  recordLimitPark(cfg,{runtime:'codex',personality:peer,identity,sessionId:a,file:path(a),eventAtMs:at,resetsAtMs:at})
  const checks: (boolean|undefined)[] = []
  await processLimitResumes(cfg,env,{},{
    now:()=>at+600_000, progressed:()=>false,
    send:async (_caller,_input,deps) => {
      checks.push(deps?.notifierGuard?.())
      select(b)
      writeFileSync(path(b),header(b))
      writer.refresh()
      checks.push(deps?.notifierGuard?.())
      throw Error('guarded refusal')
    },
  })
  expect(checks).toEqual([true,false])
})

test('same hosting, new root: stale compact and stale limit cannot affect the new selection', async () => {
  const a = randomUUID(), b = randomUUID()
  select(a)
  writeFileSync(path(a), header(a) + refusal)
  writer.refresh()
  const baseline = compactDoneBaseline('codex', cwd, ctx())
  const cfg = loadLifecycleConfig(env)
  recordLimitPark(cfg, { runtime: 'codex', personality: peer, identity, sessionId: a, file: path(a), eventAtMs: at, resetsAtMs: at })
  select(b)
  writeFileSync(path(b), header(b) + event('context_compacted', 1))
  writer.refresh()
  expect(compactTranscriptHasDone(baseline, { env })).toBe(false)
  let attempts = 0
  await processLimitResumes(cfg, env, {}, { now: () => at + 600_000, send: async () => { attempts++; throw Error('foreign nudge') } })
  expect(attempts).toBe(0)
  expect(readLimitPark(cfg, identity)).toBeNull()
  const current = compactDoneBaseline('codex', cwd, ctx())
  appendFileSync(path(b), event('context_compacted', 2))
  writer.refresh()
  expect(compactTranscriptHasDone(current, { env })).toBe(true)
})

test('goal and failover use the selected thread; a prior epoch cannot quarantine a later one', () => {
  const a = randomUUID(), b = randomUUID(), id = randomUUID(), turn_id = randomUUID()
  const pin = select(a)
  const rendered = '<iap from="fixture">task</iap>', message = rendered + '\n[iapeer deliveryId=' + id + ']'
  const snapshot = dialogReceiptSnapshot(home, cwd, pin)
  const thread = { turn_id, thread_id: a }
  writeFileSync(path(a), header(a) + event('task_started', 1, thread)
    + line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] }, 2)
    + event('item_completed', 3, { ...thread, item: { type: 'UserMessage', id: randomUUID(),
      client_id: randomUUID(), content: [{ type: 'text', text: message }] } })
    + event('task_complete', 4, { ...thread, error: { codex_error_info: 'unauthorized' }, last_agent_message: null }))
  writer.refresh()
  const goals = [a, b].map(threadId => ({ threadId, goalId: 'goal', status: 'blocked', objective: 'go',
    tokensUsed: 1, timeUsedSeconds: 1, updatedAtMs: at }))
  const detections = selectStalledGoals(goals, new Map([[a, cwd], [b, cwd]]), () => peer, at - 1,
    new Map([[cwd, b]]), dialogWatch(deps()))
  expect(detections.map(d => d.threadId)).toEqual([a])
  writeAcceptance(runDir, { id, identity, message, home, cwd, snapshot, token: pin.hostToken.slice(5),
    createdAt: at, updatedAt: at, writerPid: process.pid, writerToken: null, status: 'delivered' })
  const failure = { ...scanMuteEvents(deps(), 0)[0]!, retryAtMs: at + 500 }
  const task = { id, identity, cwd, personality: peer, caller: { personality: 'synth', runtime: 'codex' },
    ts: at, state: 'watching' as const, runtime: 'codex', sentAt: '12:00:00', rendered, message: 'task',
    sessionToken: pin.hostToken, nativeDeliveryId: id }
  expect(failureContainsTask(task, failure, env)).toBe(true)
  expect(failureContainsTask({ ...task, nativeDeliveryId: undefined }, failure, env)).toBe(false)
  select(b)
  expect(failureContainsTask(task, failure, env)).toBe(false)
})

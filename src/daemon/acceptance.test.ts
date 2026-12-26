import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import { writeAcceptance, readAcceptance, resolveAcceptance, readResolutionNotice, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { processAcceptance } from './acceptance.ts'
import { ok } from '../core/errors.ts'
import { NoticeBoard } from './notices.ts'
import { continuationHeader } from '../codec/continuation.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { recordInflight, settleFailoverInflight } from '../lifecycle/inflight.ts'
import { saveFailoverTask } from '../lifecycle/failover.ts'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iap-acceptance-test-')))
  const home = join(root, 'home'), cwd = join(root, 'peer'), runDir = join(root, 'run')
  mkdirSync(join(home, 'sessions'), { recursive: true }); mkdirSync(cwd)
  const p = join(home, 'sessions/rollout-native.jsonl')
  writeFileSync(p, JSON.stringify({ type: 'session_meta', payload: { cwd } }) + '\n')
  writeFileSync(join(home, 'history.jsonl'), '{}\n')
  writeFileSync(join(root, 'alerts.json'), JSON.stringify({ peer: 'operator' }))
  const message = '<iap from="sender" runtime="notifier" ts="12:00:00" topic="task">\n<msg>do once</msg>\n</iap>'
  const r: AcceptanceRecord = { id: randomUUID(), identity: 'codex-receiver', token: '1 token', home, cwd, message,
    snapshot: codexReceiptBaseline(home, cwd, message, undefined, p).snapshot, status: 'pending', createdAt: 0, updatedAt: 0,
    writerPid: 2, writerToken: 'writer', nativeProcesses: [{ pid: 3, token: 'native' }], embeddedNative: true, managed: true }
  writeAcceptance(runDir, r)
  const sent: any[] = []
  const send = async (_: any, args: any) => { sent.push(args); return ok({ ok: true as const, delivered_to: { personality: args.personality, runtime: 'notifier' }, woke: false, ts: 'now' }) }
  const opts = { runDir, logDir: root, env: { IAPEER_ROOT: root }, routeDeps: {}, send }
  return { root, p, r, sent, opts, read: () => readAcceptance(runDir, r.id)! }
}
test('delayed native input resolves durable pending after restart with no second paste', async () => {
  const x = fixture()
  try {
    appendFileSync(x.p, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: x.r.message }] } }) + '\n')
    await processAcceptance({ ...x.opts, now: 10_000, processAlive: () => true })
    expect(x.read().status).toBe('delivered')
    expect(x.sent.map(r => r.personality)).toEqual(['sender'])
    expect(JSON.parse(x.sent[0].message).deliveryId).toBe(x.r.id)
    await processAcceptance({ ...x.opts, now: 20_000, processAlive: () => true })
    expect(x.sent.length).toBe(1)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('restart after seven days: retain receipts until inflight and active failover release their exact IDs', async () => {
  const x = fixture()
  try {
    const cfg = loadLifecycleConfig({ HOME: x.root, IAPEER_ROOT: join(x.root, 'isolated-state') })
    mkdirSync(cfg.stateDir, { recursive: true })
    const opts = { ...x.opts, cfg, now: 8 * 24 * 3600_000 }
    const fast = x.r.id, late = randomUUID(), watching = randomUUID(), unused = randomUUID()
    const read = (id: string) => readAcceptance(opts.runDir, id)
    for (const id of [fast, late, watching, unused]) writeAcceptance(opts.runDir, {
      ...x.r, id, status: 'delivered', managed: id === late, callerNotice: 'sent',
    })
    const base = {
      identity: x.r.identity, runtime: 'codex', personality: 'receiver', cwd: x.r.cwd,
      sessionToken: 'host:' + x.r.token, ts: 1000, sentAt: '12:00:00', message: 'do once',
      rendered: x.r.message, caller: { personality: 'sender', runtime: 'notifier' },
    }
    const first = { ...base, id: 'one', nativeDeliveryId: fast }
    const second = { ...base, id: 'two', pendingDeliveryId: late }
    recordInflight(cfg.stateDir, first)
    recordInflight(cfg.stateDir, second)
    const task = { ...base, id: 'a'.repeat(64), nativeDeliveryId: watching }
    saveFailoverTask(cfg, { ...task, state: 'watching' })
    await processAcceptance(opts)
    expect(read(unused)).toBeNull()
    for (const id of [fast, late, watching]) expect(read(id)?.status).toBe('delivered')
    settleFailoverInflight(cfg.stateDir, first)
    settleFailoverInflight(cfg.stateDir, second)
    await processAcceptance(opts)
    expect(read(fast)).toBeNull()
    expect(read(late)).toBeNull()
    expect(read(watching)?.status).toBe('delivered')
    saveFailoverTask(cfg, { ...task, state: 'finished' })
    await processAcceptance(opts)
    expect(read(watching)).toBeNull()
    expect(x.sent).toHaveLength(0)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('a continuation quoting a full IAP input does not send acceptance or resolution to the quoted sender', async () => {
  const x = fixture()
  try {
    x.r.message = continuationHeader(randomUUID()) + 'Read as context:\n' + x.r.message
    writeAcceptance(x.opts.runDir, x.r)
    await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => true })
    expect(x.read().status).toBe('unresolved')
    expect(x.sent.map(r => r.personality)).toEqual(['operator'])
    resolveAcceptance(x.opts.runDir, x.r.id, { outcome: 'delivered', reason: 'checked native record', actor: 'operator', at: 130_001 })
    await processAcceptance({ ...x.opts, now: 140_000, processAlive: () => true })
    expect(x.sent.map(r => r.personality)).toEqual(['operator'])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('dead native receiver with readable empty evidence escalates uncertainty, never task fallback', async () => {
  const x = fixture()
  try {
    await processAcceptance({ ...x.opts, now: 10_000, processAlive: () => false })
    expect(x.read().status).toBe('pending')
    await processAcceptance({ ...x.opts, now: 16_000, processAlive: () => false })
    expect(x.read().status).toBe('unresolved')
    expect(x.sent.map(r => r.personality)).toEqual(['sender', 'operator'])
    expect(JSON.parse(x.sent[1].message).originalEnvelope).toBe(x.r.message)
    await processAcceptance({ ...x.opts, now: 20_000, processAlive: () => false })
    expect(x.sent.length).toBe(2)
    expect(readFileSync(join(x.root, 'delivery.log'), 'utf8')).toContain('outcome=unresolved')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('live or unreadable receiver becomes visible unresolved, not failed or replayed; late input still settles', async () => {
  const x = fixture()
  try {
    await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => true })
    expect(x.read().status).toBe('unresolved')
    expect(JSON.parse(x.sent[1].message).outcome).toBe('unresolved')
    appendFileSync(x.p, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: x.r.message }] } }) + '\n')
    await processAcceptance({ ...x.opts, now: 140_000, processAlive: () => true })
    expect(x.read().status).toBe('delivered')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('dead drain must be continuous across persisted ticks', async () => {
  const x = fixture()
  try {
    await processAcceptance({ ...x.opts, now: 10_000, processAlive: () => false })
    await processAcceptance({ ...x.opts, now: 14_000, processAlive: () => true })
    expect(x.read().deadSince).toBeUndefined()
    await processAcceptance({ ...x.opts, now: 16_000, processAlive: () => false })
    expect(x.read().status).toBe('pending')
    await processAcceptance({ ...x.opts, now: 22_000, processAlive: () => false })
    expect(x.read().status).toBe('unresolved')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
for (const damaged of ['rotated-rollout', 'rotated-history', 'partial-rollout', 'partial-history', 'over-budget', 'shared-native']) {
  test(`absence never proves refusal with ${damaged} evidence`, async () => {
    const x = fixture()
    try {
      const path = damaged.includes('history') ? join(x.r.home, 'history.jsonl') : x.p
      if (damaged.startsWith('rotated')) { renameSync(path, path + '.old'); writeFileSync(path, readFileSync(path + '.old')) }
      if (damaged.startsWith('partial')) appendFileSync(path, '{"type":')
      if (damaged === 'over-budget') appendFileSync(path, ' '.repeat(2 * 1024 * 1024 + 1))
      if (damaged === 'shared-native') { x.r.embeddedNative = false; writeAcceptance(x.opts.runDir, x.r) }
      await processAcceptance({ ...x.opts, now: 10_000, processAlive: () => false })
      await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => false })
      expect(x.read().status).toBe('unresolved')
      expect(x.sent.every(r => JSON.parse(r.message).outcome === 'unresolved')).toBe(true)
    } finally { rmSync(x.root, { recursive: true, force: true }) }
  })
}
test('Claude missing receipt escalates without replay; late native queue receipt resolves after restart', async () => {
  const x = fixture()
  try {
    x.r.identity = 'claude-receiver'
    x.r.embeddedNative = false
    writeAcceptance(x.opts.runDir, x.r)
    const dir = join(x.r.home, '.claude/projects', x.r.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => false })
    expect(x.read().status).toBe('unresolved')
    expect(x.sent.map(r => r.personality)).toEqual(['sender', 'operator'])
    writeFileSync(join(dir, 'native.jsonl'), JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: x.r.message, timestamp: new Date().toISOString() }) + '\n')
    await processAcceptance({ ...x.opts, now: 140_000, processAlive: () => false })
    expect(x.read().status).toBe('delivered')
    expect(x.sent.map(r => r.personality)).toEqual(['sender', 'operator', 'sender'])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
for (const writerAlive of [false, true]) {
  test(`sending-boundary crash/hang becomes unresolved even when writer alive=${writerAlive}`, async () => {
    const x = fixture()
    try {
      x.r.status = 'sending'; writeAcceptance(x.opts.runDir, x.r)
      await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => writerAlive })
      expect(x.read().status).toBe('unresolved')
      expect(x.sent.map(r => r.personality)).toEqual(['sender', 'operator'])
      await processAcceptance({ ...x.opts, now: 140_000, processAlive: () => writerAlive })
      expect(x.sent).toHaveLength(2)
    } finally { rmSync(x.root, { recursive: true, force: true }) }
  })
}
test('ambiguous notification claim survives restart without blindly duplicating the event', async () => {
  const x = fixture()
  try {
    const uncertainSend = async () => { throw new Error('connection lost after send') }
    await processAcceptance({ ...x.opts, send: uncertainSend, now: 130_000, processAlive: () => true })
    expect(x.read().callerNotice).toBe('sending')
    expect(x.read().operatorNotice).toBe('sending')
    const raised: any[] = []
    await processAcceptance({ ...x.opts, now: 2_000_000, processAlive: () => true, board: { raise: (n: any) => raised.push(n) } as never })
    expect(x.sent).toHaveLength(0)
    expect(raised.some(n => n.errorType.includes('notification-uncertain'))).toBe(true)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('oversized unresolved event uses durable attachment rather than an undeliverable body', async () => {
  const x = fixture()
  try {
    x.r.message = x.r.message.replace('do once', 'x'.repeat(16000)); writeAcceptance(x.opts.runDir, x.r)
    await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => true })
    expect(x.sent).toHaveLength(2)
    expect(x.sent[1].message.length).toBeLessThan(16000)
    expect(x.sent[1].attachments).toHaveLength(1)
    expect(JSON.parse(x.sent[1].message).originalEnvelopeFile).toBe(x.sent[1].attachments[0])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
test('re-reading one unresolved delivery does not inflate the owner occurrence counter', async () => {
  const x = fixture()
  try {
    const board = new NoticeBoard({ env: {}, now: () => 130_000 })
    await processAcceptance({ ...x.opts, board, now: 130_000, processAlive: () => true })
    await processAcceptance({ ...x.opts, board, now: 140_000, processAlive: () => true })
    expect(board.list('operator')).toHaveLength(1)
    expect(board.list('operator')[0]!.count).toBe(1)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('unresolved alerts once across days/restarts, but late evidence still settles', async () => {
  const x = fixture()
  try {
    for (const now of [130_000, 2_000_000, 90_000_000]) await processAcceptance({ ...x.opts, now, processAlive: () => true })
    expect(x.sent).toHaveLength(2)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})
for (const outcome of ['delivered', 'failed', 'dismissed'] as const) {
  test(`operator ${outcome} closes case despite stale writer and late receipt`, async () => {
    const x = fixture()
    try {
      await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => true })
      const resolution = { outcome, reason: 'investigated manually', actor: 'operator', at: 140_000 }
      resolveAcceptance(x.opts.runDir, x.r.id, resolution)
      resolveAcceptance(x.opts.runDir, x.r.id, resolution)
      expect(() => resolveAcceptance(x.opts.runDir, x.r.id, { ...resolution, reason: 'changed' })).toThrow()
      writeAcceptance(x.opts.runDir, x.r) // concurrent stale acceptance writer cannot reopen
      appendFileSync(x.p, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: x.r.message }] } }) + '\n')
      await processAcceptance({ ...x.opts, now: 90_000_000, processAlive: () => true })
      expect(x.read().status).toBe(outcome); expect(x.sent).toHaveLength(3)
      const event = JSON.parse(x.sent[2].message)
      expect(x.sent[2].personality).toBe('sender')
      expect(event).toMatchObject({ outcome, operatorResolved: true, resolution })
      expect(readResolutionNotice(x.opts.runDir, x.r.id)?.status).toBe('sent')
      await processAcceptance({ ...x.opts, now: 91_000_000, processAlive: () => true })
      expect(x.sent).toHaveLength(3)
      expect(x.read().resolution).toEqual(resolution)
    } finally { rmSync(x.root, { recursive: true, force: true }) }
  })
}
test('prepared checkpoint proves no paste after writer death; live preparation is not failed', async () => {
  const x = fixture()
  try {
    x.r.status = 'prepared'; writeAcceptance(x.opts.runDir, x.r)
    await processAcceptance({ ...x.opts, now: 130_000, processAlive: () => true })
    expect(x.read().status).toBe('prepared'); expect(x.sent).toHaveLength(0)
    await processAcceptance({ ...x.opts, now: 140_000, processAlive: () => false })
    expect(x.read().status).toBe('failed')
    expect(x.sent.map(r => JSON.parse(r.message).outcome)).toEqual(['failed', 'failed'])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('resolution callback retries explicit refusal; an ambiguous claim is visible, never blindly repeated', async () => {
  const x = fixture()
  try {
    resolveAcceptance(x.opts.runDir, x.r.id, { outcome: 'failed', reason: 'manual recovery done', actor: 'operator', at: 140_000 })
    await processAcceptance({ ...x.opts, send: async () => ({ ok: false, error: { code: 'OFFLINE', message: 'offline' } }) as never, now: 150_000 })
    expect(readResolutionNotice(x.opts.runDir, x.r.id)).toBeUndefined()
    await processAcceptance({ ...x.opts, send: async () => { throw new Error('connection lost after submit') }, now: 160_000 })
    expect(readResolutionNotice(x.opts.runDir, x.r.id)?.status).toBe('sending')
    const raised: any[] = []
    await processAcceptance({ ...x.opts, now: 170_000, board: { raise: (n: any) => raised.push(n) } as never })
    expect(x.sent).toHaveLength(0)
    expect(raised[0].errorType).toContain('resolution-notification-uncertain')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('old closed cases notify caller on startup; oversized callback retains resolution metadata', async () => {
  const x = fixture()
  try {
    x.r.message = x.r.message.replace('do once', 'x'.repeat(16000))
    x.r.callerNotice = 'sent'; x.r.operatorNotice = 'sent'
    writeAcceptance(x.opts.runDir, x.r)
    const resolution = { outcome: 'dismissed' as const, reason: 'handled', actor: 'operator', at: 140_000 }
    resolveAcceptance(x.opts.runDir, x.r.id, resolution)
    await processAcceptance({ ...x.opts, now: 150_000 })
    expect(x.sent).toHaveLength(1)
    expect(x.sent[0].personality).toBe('sender')
    expect(JSON.parse(x.sent[0].message)).toMatchObject({ outcome: 'dismissed', operatorResolved: true, resolution })
    expect(x.sent[0].attachments).toHaveLength(1)
    writeAcceptance(x.opts.runDir, x.r) // stale primary writer cannot repeat the callback
    await processAcceptance({ ...x.opts, now: 160_000 })
    expect(x.sent).toHaveLength(1)
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('claude: proven non-delivery turns unresolved into failed/not-landed (resend safe); unproven stays unresolved', async () => {
  const x = fixture()
  try {
    const claude = { ...x.r, identity: 'claude-receiver', token: 'host:9 start', status: 'unresolved' as const, snapshot: { offsets: [], historyOffset: 0 } }
    writeAcceptance(x.opts.runDir, claude)
    await processAcceptance({ ...x.opts, now: 200_000, processAlive: () => true, notLanded: async () => null })
    expect(x.read().status).toBe('unresolved')
    await processAcceptance({ ...x.opts, now: 260_000, processAlive: () => true, notLanded: async () => 'not-landed: proof' })
    expect(x.read().status).toBe('failed')
    expect(x.read().reason).toBe('not-landed: proof')
    const toSender = x.sent.map(s => JSON.parse(s.message)).filter(m => m.outcome === 'failed')
    expect(toSender[0]).toMatchObject({ outcome: 'failed', notLanded: true, resendSafe: true, deliveryId: x.r.id })
    expect(readFileSync(join(x.root, 'delivery.log'), 'utf8')).toContain('outcome=failed')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('codex records never take the claude not-landed path', async () => {
  const x = fixture()
  try {
    let asked = 0
    await processAcceptance({ ...x.opts, now: 200_000, processAlive: () => true, notLanded: async () => { asked++; return 'not-landed' } })
    expect(asked).toBe(0); expect(x.read().status).toBe('unresolved')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

for (const initial of ['prepared', 'sending'] as const) {
  for (const final of ['delivered', 'rejected', 'pending'] as const) {
    test(`writer finishes ${initial} → ${final} between scan and death check: preserve its checkpoint`, async () => {
      const x = fixture()
      try {
        const r = x.r
        r.message += '\n[iapeer deliveryId=' + r.id + ']'
        writeAcceptance(x.opts.runDir, { ...r, status: initial, managed: undefined })
        let exited = false
        await processAcceptance({ ...x.opts, now: 1000, processAlive: pid => {
          expect(pid).toBe(r.writerPid)
          if (!exited) {
            writeAcceptance(x.opts.runDir, { ...r, status: 'sending' })
            if (final === 'delivered') appendFileSync(x.p, JSON.stringify({ type: 'response_item',
              payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: r.message }] } }) + '\n')
            writeAcceptance(x.opts.runDir, { ...r, status: final, managed: final === 'pending', updatedAt: 1500 })
            exited = true
          }
          return false
        } })
        expect(exited).toBe(true)
        expect(x.read()).toMatchObject({ status: final, managed: final === 'pending', updatedAt: 1500 })
        expect(x.sent).toHaveLength(0)
        if (final === 'pending') {
          await processAcceptance({ ...x.opts, now: 130000, processAlive: () => false })
          expect(x.read().status).toBe('unresolved')
        }
      } finally { rmSync(x.root, { recursive: true, force: true }) }
    })
  }
}

test('a dead prepared writer cannot contradict a matching native user receipt', async () => {
  const x = fixture()
  try {
    x.r.message += '\n[iapeer deliveryId=' + x.r.id + ']'
    writeAcceptance(x.opts.runDir, { ...x.r, status: 'prepared' })
    appendFileSync(x.p, JSON.stringify({ type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: x.r.message }] } }) + '\n')
    await processAcceptance({ ...x.opts, now: 1000, processAlive: () => false })
    expect(x.read().status).toBe('delivered')
    expect(x.sent.map(r => JSON.parse(r.message).outcome)).toEqual(['delivered'])
    expect(readFileSync(join(x.root, 'delivery.log'), 'utf8')).not.toContain('outcome=failed')
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('writer dies after advancing prepared to sending: unknown, not a pre-paste refusal', async () => {
  const x = fixture()
  try {
    writeAcceptance(x.opts.runDir, { ...x.r, status: 'prepared' })
    await processAcceptance({ ...x.opts, now: 1000, processAlive: () => {
      writeAcceptance(x.opts.runDir, { ...x.r, status: 'sending' }) // updatedAt unchanged, as in beforeSend
      return false
    } })
    expect(x.read().status).toBe('sending')
    expect(x.sent).toHaveLength(0)
    await processAcceptance({ ...x.opts, now: 2000, processAlive: () => false })
    expect(x.read().status).toBe('pending')
    expect(x.sent).toHaveLength(0)
    await processAcceptance({ ...x.opts, now: 7000, processAlive: () => false })
    expect(x.read().status).toBe('unresolved')
    expect(x.sent.map(r => JSON.parse(r.message).outcome)).toEqual(['unresolved', 'unresolved'])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

test('a quote and another delivery of the same envelope do not mask real pre-paste death', async () => {
  const x = fixture()
  try {
    const message = x.r.message + '\n[iapeer deliveryId=' + x.r.id + ']'
    writeAcceptance(x.opts.runDir, { ...x.r, message, status: 'prepared' })
    for (const role of ['assistant', 'user']) {
      const text = role === 'user' ? message.replace(x.r.id, randomUUID()) : message
      appendFileSync(x.p, JSON.stringify({ type: 'response_item',
        payload: { type: 'message', role, content: [{ type: 'input_text', text }] } }) + '\n')
    }
    for (const now of [1000, 2000]) await processAcceptance({ ...x.opts, now, processAlive: () => false })
    expect(x.read().status).toBe('failed')
    expect(x.sent.map(r => JSON.parse(r.message).outcome)).toEqual(['failed', 'failed'])
    expect(x.sent.map(r => r.personality)).toEqual(['sender', 'operator'])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

function nativeRow(text: string) {
  return JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text }] } }) + '\n'
}

test('CLI exit at +2787ms: await delayed Codex input, not an immediate operator alarm', async () => {
  const x = fixture()
  try {
    writeAcceptance(x.opts.runDir, { ...x.r, embeddedNative: false, status: 'sending', managed: undefined })
    await processAcceptance({ ...x.opts, now: 2787, processAlive: () => false })
    expect(x.read()).toMatchObject({ status: 'pending', managed: true })
    expect(x.sent).toHaveLength(0)
    appendFileSync(x.p, nativeRow(x.r.message))
    for (const now of [62869, 130000]) await processAcceptance({ ...x.opts, now, processAlive: () => false })
    expect(x.read().status).toBe('delivered')
    expect(x.sent.map(s => [s.personality, JSON.parse(s.message).outcome])).toEqual([['sender', 'delivered']])
  } finally { rmSync(x.root, { recursive: true, force: true }) }
})

for (const other of [false, true]) {
  test(other ? 'exact copy in same-cwd sibling is not a receipt' : 'native user quote is not a receipt', async () => {
    const x = fixture()
    try {
      const sibling = join(x.r.home, 'sessions/rollout-other.jsonl')
      writeFileSync(sibling, JSON.stringify({ type: 'session_meta', payload: { cwd: x.r.cwd, id: 'other' } }) + '\n')
      x.r.message += '\n[iapeer deliveryId=' + x.r.id + ']'
      x.r.snapshot = codexReceiptBaseline(x.r.home, x.r.cwd, x.r.message, undefined, x.p).snapshot
      writeAcceptance(x.opts.runDir, x.r)
      appendFileSync(other ? sibling : x.p, nativeRow(other ? x.r.message : 'quote: ' + x.r.message))
      for (const now of [119999, 120000, 180000]) await processAcceptance({ ...x.opts, now, processAlive: () => true })
      expect(x.read().status).toBe('unresolved')
      expect(x.sent.map(s => s.personality)).toEqual(['sender', 'operator'])
      appendFileSync(x.p, nativeRow(x.r.message))
      await processAcceptance({ ...x.opts, now: 240000, processAlive: () => true })
      expect(x.read().status).toBe('delivered')
      expect(x.sent.map(s => s.personality)).toEqual(['sender', 'operator', 'sender'])
    } finally { rmSync(x.root, { recursive: true, force: true }) }
  })
}

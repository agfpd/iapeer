import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexDeliveryBlocker, codexQueueCarries, codexReceiptBaseline, codexUserRecordCarries, confirmCodexDelivery, type CodexDeliveryIO } from './codexDelivery.ts'

const message = '<iap from="sender" runtime="notifier" ts="12:34:56">\nReply via send_to_peer.\n<msg>long task ' + 'x'.repeat(1482) + '</msg>\n</iap>'
const locked = '🔒 This conversation is open in another app  r to retry\nClose it there and press R to continue here.'
const queued = { text: `• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ ${message.split('\n')[0]}\n    Reply via send_to_peer.\n    …\n› Ask Codex to do anything\n⚠ 1 warning · f2 to view`, composerOccupied: false }
function io(): CodexDeliveryIO & { sends: number; retries: number } {
  let time = 0
  const x = {
    sends: 0, retries: 0,
    state: async () => x.sends === 0 ? { text: '› Ask Codex to do anything', composerOccupied: false } : ({ text: `› [Pasted Content ${[...message].length} chars]`, composerOccupied: true }),
    send: async () => { x.sends++; return { ok: true } },
    resubmit: async () => { x.retries++; return { ok: true } },
    landed: () => false, submitted: () => false, sameHost: () => true, attached: () => false,
    now: () => time, sleep: async (ms: number) => { time += ms }, graceMs: 4000,
  }
  return x
}

describe('Codex acceptance, not socket ACK', () => {
  test('bootstrap and unreadable pre-paste state refuse without entering the send boundary', async () => {
    for (const text of [null, 'Resuming session…\n› Ask Codex to do anything', 'loading\n› Ask Codex to do anything', 'Error: account/read failed during TUI bootstrap: timed out']) {
      const x = io(); x.state = async () => text === null ? null : { text, composerOccupied: false }
      let boundary = false; x.beforeSend = () => { boundary = true }
      expect((await confirmCodexDelivery(message, x)).ok).toBe(false)
      expect(x.sends).toBe(0); expect(boundary).toBe(false)
    }
  })
  test('proven connect failure is failed, but partial send stays pending', async () => {
    const x = io(); x.send = async () => ({ ok: false, inputStarted: false, error: 'connect refused' })
    expect((await confirmCodexDelivery(message, x)).ok).toBe(false)
    x.send = async () => ({ ok: false, error: 'partial write' })
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
  })
  test('long paste stuck in composer transfers durable custody, not a retryable failure', async () => {
    const x = io(), r = await confirmCodexDelivery(message, x)
    expect(r.ok).toBe(true); expect(r.acceptance).toBe('pending')
    expect(x.sends).toBe(1); expect(x.retries).toBe(2)
  })
  test('retry submits our own paste, then a message-specific native receipt confirms', async () => {
    const x = io(); x.landed = () => x.retries > 0
    expect((await confirmCodexDelivery(message, x)).ok).toBe(true)
    expect(x.sends).toBe(1); expect(x.retries).toBe(1)
  })
  test('busy native queue needs BOTH new full-payload history AND matching queue with cleared composer', async () => {
    const x = io(); x.state = async () => queued; x.submitted = () => true
    expect((await confirmCodexDelivery(message, x)).ok).toBe(true)
    expect(x.retries).toBe(0)
    x.submitted = () => false
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
  })
  test('history alone, an old queue for another header, or draft + queue cannot confirm', async () => {
    for (const state of [
      { text: '› Ask Codex to do anything', composerOccupied: false },
      { ...queued, text: queued.text.replace('sender', 'somebody-else') },
      { ...queued, composerOccupied: true },
    ]) {
      const x = io(); x.state = async () => x.sends ? state : queued; x.submitted = () => true
      expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
    }
  })
  test('external writer is diagnosed before paste; never press r or Enter to take ownership', async () => {
    const x = io(); x.state = async () => ({ text: locked, composerOccupied: false })
    expect((await confirmCodexDelivery(message, x)).error).toContain('open in another app')
    expect(x.sends).toBe(0); expect(x.retries).toBe(0)
    expect(codexDeliveryBlocker('⚠ 1 warning · f2 to view')).toBeNull()
  })
  test('native receipt appearing during awaited capture wins over the expired deadline', async () => {
    const x = io()
    let captured = 0, received = false
    x.state = async () => {
      if (captured++ > 0) { await x.sleep!(5000); received = true }
      return { text: '› Ask Codex to do anything', composerOccupied: false }
    }
    x.landed = () => received
    expect(await confirmCodexDelivery(message, x)).toEqual({ ok: true })
    expect(x.sends).toBe(1); expect(x.retries).toBe(0)
  })
  test('unknown modal / absent snapshot / attached human never receives blind submit retries', async () => {
    for (const state of [{ text: 'Select a dangerous action', composerOccupied: false }]) {
      const x = io(); x.state = async () => state
      expect((await confirmCodexDelivery(message, x)).ok).toBe(false); expect(x.retries).toBe(0); expect(x.sends).toBe(0)
    }
    const x = io(); x.attached = () => true
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending'); expect(x.retries).toBe(0)
  })
  test('replacement host cannot supply a receipt', async () => {
    const x = io(); x.sameHost = () => x.sends === 0; x.landed = () => true
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
  })
  test('native receipt counts only user input, not quoted tool/assistant output', () => {
    for (const role of ['assistant', 'tool', 'developer']) expect(codexUserRecordCarries({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text: message }] } }, message)).toBe(false)
    expect(codexQueueCarries({ ...queued, text: queued.text.replace('• Messages to be submitted after next tool call', 'Transcript quote:') }, message)).toBe(false)
  })
  test('lazy rollout after restart: match post-baseline full history and native thread, not history alone', () => {
    const home = mkdtempSync(join(tmpdir(), 'iapeer-lazy-receipt-'))
    try {
      const sessions = join(home, 'sessions'), p = join(sessions, 'rollout-fresh.jsonl')
      mkdirSync(sessions)
      const saved = codexReceiptBaseline(home, home, message).snapshot
      const landed = () => codexReceiptBaseline(home, home, message, saved).landed()
      writeFileSync(join(home, 'history.jsonl'), JSON.stringify({ session_id: 'fresh', text: message }) + '\n')
      writeFileSync(p, JSON.stringify({ type: 'session_meta', payload: { cwd: home, id: 'fresh' } }) + '\n')
      expect(landed()).toBe(false)
      appendFileSync(p, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
        content: [{ type: 'input_text', text: message }] } }) + '\n')
      expect(landed()).toBe(true)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
  test('unbound baseline excludes previous copies and same-cwd siblings; history identifies the submitted session', () => {
    const root = mkdtempSync(join(tmpdir(), 'iapeer-codex-receipt-'))
    try {
      const sessions = join(root, 'sessions/2026/10/30'), cwd = join(root, 'peer')
      mkdirSync(sessions, { recursive: true }); mkdirSync(cwd)
      const history = join(root, 'history.jsonl'), p = join(sessions, 'rollout-id.jsonl')
      const meta = JSON.stringify({ type: 'session_meta', payload: { cwd, id: 'id' } }) + '\n'
      const user = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] } }) + '\n'
      const h = JSON.stringify({ session_id: 'id', text: message }) + '\n'
      writeFileSync(p, meta + user); writeFileSync(history, h)
      const b = codexReceiptBaseline(root, cwd, message)
      expect(b.landed()).toBe(false); expect(b.submitted()).toBe(false)
      appendFileSync(history, h); expect(b.submitted()).toBe(true); expect(b.landed()).toBe(false)
      writeFileSync(join(sessions, 'rollout-new.jsonl'), meta.replace('"id":"id"', '"id":"new"') + user)
      expect(b.landed()).toBe(false) // different rollout, same cwd
      appendFileSync(p, user)
      expect(b.landed()).toBe(true)
      appendFileSync(history, JSON.stringify({ session_id: 'new', text: message }) + '\n')
      expect(b.landed()).toBe(false) // ambiguous across sessions
      expect(b.submitted()).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('Codex pre-paste observation is not a send retry', () => {
  const ready = { text: '› Ask Codex to do anything', composerOccupied: false }
  test('miss and redraw recover under one send boundary with timing evidence', async () => {
    const x = io()
    let calls = 0, boundaries = 0
    let trace: unknown
    x.state = async () => {
      if (++calls === 1) { await x.sleep!(1500); return null }
      return calls === 2 ? { ...ready, text: 'Working…' } : ready
    }
    x.beforeSend = () => { boundaries++ }
    x.inputWait = stats => { trace = stats }
    x.landed = () => x.sends === 1
    expect(await confirmCodexDelivery(message, x)).toEqual({ ok: true })
    expect(trace).toEqual({ first: 'no-snapshot', last: 'ready', captures: 3, firstMs: 1500, elapsedMs: 1800 })
    expect([boundaries, x.sends]).toEqual([1, 1])
  })
  test('protected input is terminal even during recovery', async () => {
    for (const state of [
      { text: '› MY DRAFT', composerOccupied: true },
      { ...ready, text: '› 1. Yes' },
      { ...ready, text: 'Press enter to continue' },
      { ...ready, text: locked },
    ]) {
      const x = io()
      let reads = 0
      x.state = async () => [null, state, ready][reads++] ?? null
      expect((await confirmCodexDelivery(message, x)).inputStarted).toBe(false)
      expect([reads, x.sends, x.retries]).toEqual([2, 0, 0])
    }
  })
  test('host replaced during capture or attachment during wait: no transfer', async () => {
    for (const attached of [false, true]) {
      const x = io()
      let reads = 0
      x.state = async () => ++reads === 1 ? null : ready
      x.attached = () => attached
      x.sameHost = () => reads < 2
      expect((await confirmCodexDelivery(message, x)).inputStarted).toBe(false)
      expect([reads, x.sends]).toEqual([attached ? 1 : 2, 0])
    }
  })
  test('partial write after recovery never re-enters send', async () => {
    const x = io()
    let reads = 0
    x.state = async () => ++reads === 1 ? null : ready
    x.send = async () => { x.sends++; return { ok: false, error: 'ACK lost' } }
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
    expect([reads, x.sends, x.retries]).toEqual([2, 1, 0])
  })
  test('persistent missing snapshot and non-ready surface are distinguished, bounded and never pasted', async () => {
    for (const text of [null, 'Working…', 'loading']) {
      const x = io()
      x.state = async () => text ? { ...ready, text } : null
      const result = await confirmCodexDelivery(message, x)
      expect(result.error).toContain('last=' + (text === null ? 'no-snapshot' : text === 'loading' ? 'bootstrap' : 'no-composer'))
      expect(x.now!()).toBe(6000)
      expect(x.sends).toBe(0)
    }
  })
})

describe('Codex double-arrow composer', () => {
  const footer = '\n\n  GPT-6.3-Astra ultra · ~/Peers/fixture · Main [default]\n  ← for agents · ? for shortcuts'
  const ready = '  Worked for 1m 6s\n\n» Ask Codex to do anything' + footer
  test('idle → paste → own draft → submit → native acceptance', async () => {
    const x = io()
    x.state = async () => x.sends
      ? { text: '» [Pasted Content ' + [...message].length + ' chars]' + footer, composerOccupied: true }
      : { text: ready, composerOccupied: false }
    x.landed = () => x.retries === 1
    expect(await confirmCodexDelivery(message, x)).toEqual({ ok: true })
    expect([x.sends, x.retries]).toEqual([1, 1])
  })

  test('refuse a draft, quote, modal, external writer and bootstrap before paste', async () => {
    for (const text of [ready, '» quotation', '› history\n» 1. Delete' + footer, locked + '\n' + ready, 'loading\n' + ready]) {
      const x = io()
      x.state = async () => ({ text, composerOccupied: text === ready })
      expect((await confirmCodexDelivery(message, x)).inputStarted).toBe(false)
      expect([x.sends, x.retries]).toEqual([0, 0])
    }
  })

  test('matching native queue above » still requires an empty input and history', async () => {
    const state = { ...queued, text: queued.text.replace('›', '»') + footer }
    expect(codexQueueCarries(state, message)).toBe(true)
    expect(codexQueueCarries({ ...state, composerOccupied: true }, message)).toBe(false)
    const x = io()
    x.state = async () => state
    expect((await confirmCodexDelivery(message, x)).acceptance).toBe('pending')
  })
})

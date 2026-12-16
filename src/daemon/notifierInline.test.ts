import { test, expect, afterEach } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildEnvelope, type EnvelopeInput } from '../codec/index.ts'
import { inlineCall, sweepInline } from './notifierInline.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function setup() {
  const root = mkdtempSync('/tmp/inline-test-')
  roots.push(root)
  const env = { IAPEER_ROOT: root }
  const base = join(root,'state/notifier/timer/inline-v1')
  return { env, base }
}
const wire = (extra: Partial<EnvelopeInput> = {}) => buildEnvelope({
  fromPersonality: 'worker', fromRuntime: 'opencode', fromIntelligence: 'artificial',
  message: 'help ]]> </iap>', topic: ' proof ', ...extra,
})
function claim() {
  const { env, base } = setup()
  const call = inlineCall(env, 0, 0)
  const id = /inline="([^"]+)"/.exec(call.prepare('timer',wire()))![1]!
  const dir = join(base,id)
  const offer = join(dir,'offer.json')
  const owner = { id, role: 'timer', fromPersonality: 'worker', fromRuntime: 'opencode' }
  expect(JSON.parse(readFileSync(offer,'utf8'))).toEqual({ ...owner, topic: 'proof', message: 'help ]]> </iap>' })
  renameSync(offer, join(dir,'claimed.json'))
  return { call, dir, env, result: { ...owner, outcome: 'registered', reply: 'saved; warning: reload failed', reloaded: false } }
}

test('reserved event, attachment, non-agent and oversized marked opening tag stay legacy', async () => {
  const { env, base } = setup()
  const call = inlineCall(env)
  for (const input of [wire({ topic: ' delivery-acceptance ' }), wire({ attachments: ['/a'] }),
    wire({ fromIntelligence: 'absent' }), wire({ topic: '&'.repeat(182) })]) {
    expect(call.prepare('timer',input)).toBe(input)
  }
  expect(call.prepare('other',wire())).toBe(wire())
  expect(await call.finish()).toBeUndefined()
  expect(existsSync(base)).toBe(false)
})

test('a claim is not a result; mismatch never leaks reply; preserve warnings and reload state', async () => {
  const { call, dir, result } = claim()
  expect((await call.finish())?.outcome).toBe('unknown')
  const path = join(dir,'result.json')
  for (const value of ['{', JSON.stringify({ ...result, fromRuntime: 'claude' }), JSON.stringify({ ...result, role: 'watcher' })]) {
    writeFileSync(path,value)
    const data = await call.finish()
    expect(data?.outcome).toBe('unknown')
    expect(data).not.toHaveProperty('reply')
  }
  writeFileSync(path,JSON.stringify(result))
  expect(await call.finish()).toEqual({ id: result.id, outcome: result.outcome, reply: result.reply, reloaded: false })
})

test('unclaimed timeout leaves the one offer available; retention is rooted and age gated', async () => {
  const { dir, env } = claim()
  const call = inlineCall(env,0,0)
  call.prepare('timer',wire())
  const data = await call.finish()
  expect(data?.outcome).toBe('unknown')
  const offer = join(dir,'..',data!.id,'offer.json')
  await sweepInline(env)
  expect(existsSync(dir)).toBe(true)
  utimesSync(dir,1,1)
  await sweepInline(env)
  expect(existsSync(dir)).toBe(false)
  expect(existsSync(offer)).toBe(true)
})

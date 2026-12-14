import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { beginContinuity, makeContinuityGate } from './continuity.ts'
import { makeNoteInflight, makeWakeFn, startConfiguredDaemon } from './main.ts'
import { SELF_FRESH_PATH, type DaemonHandle } from './index.ts'
import { hostSessionToken, killPtyHost } from '../launch/ptyHost.ts'
import { loadLifecycleConfig, wakeOrSpawn } from '../lifecycle/index.ts'
import { readContinuity, saveContinuity, continuityOriginalPath } from '../lifecycle/continuityStore.ts'
import { sendMessage } from '../cli/index.ts'
import { fenceHost } from '../supervisor/reload.ts'
import { deliverToHost } from '../supervisor/deliver.ts'
import { compactDoneBaseline, routeSend } from '../transport/index.ts'
import { systemCaller } from '../identity/index.ts'

// Real socket, daemon, CLI, pty and supervisor; only the runtime's TUI/transcript
// is deterministic. The stand has no dependency on installed tools or provider.
const tui = `
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = join(process.env.HOME, '.claude/projects', realpathSync('.').replace(/[^a-zA-Z0-9]/g, '-'))
mkdirSync(dir, {recursive:true})
const file = join(dir, process.pid + '.jsonl')
const sessions = join(process.env.HOME, '.claude/sessions')
mkdirSync(sessions, {recursive:true})
writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({pid:process.pid, cwd:realpathSync('.'), sessionId:String(process.pid)}))
const line = obj => appendFileSync(file, JSON.stringify({...obj,timestamp:new Date().toISOString()})+'\\n')
process.stdin.setRawMode(true)
process.stdout.write('❯ \\r\\n bypass permissions on \\r\\n')
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk.toString()
  const m = /\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~\\r/.exec(buffer)
  if (!m) return
  buffer = buffer.slice(m.index + m[0].length)
  const content = m[1]
  line({type:'user',message:{role:'user',content}})
  line({type:'assistant',message:{role:'assistant',model:'fixture',usage:{input_tokens:40,output_tokens:2},content:'proof',stop_reason:content.includes('UNFINISHED')?'tool_use':'end_turn'}})
})
`
async function until<T>(probe: () => T, ms = 10000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  while (Date.now() < end) { const result = probe(); if (result) return result; await Bun.sleep(30) }
  throw new Error('continuity evidence did not arrive')
}

test('continuity: park, CLI and MCP ingress, bound original, persistence, no replay, Unix-only control', async () => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-'))
  const cwd = join(root, 'peer'), home = join(root, 'home'), personality = 'cont', identity = 'claude-cont'
  const env = { PATH: process.env.PATH, HOME: home, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(root, 'iap'),
    IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'), IAPEER_SOCK_DIR: join(root, 's'),
    IAPEER_CLAUDE_BIN: join(root, 'claude'), IAPEER_READY_GATE_SECS: '4', IAPEER_BOOT_DEADLINE_SECS: '5' }
  const cfg = loadLifecycleConfig(env)
  const token = () => hostSessionToken(identity, env)
  const record = () => readContinuity(cfg, identity)
  const logs = () => {
    const dir = join(home, '.claude/projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'))
    return readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(l => JSON.parse(l) as any))
  }
  const user = (row: any) => row.type === 'user'
  const maintenance = (message: string) => routeSend(systemCaller(), { personality, message }, {
    env, wake: makeWakeFn(cfg, env), noteInflight: makeNoteInflight(cfg), continuityGate: makeContinuityGate(cfg, env),
  })
  let daemon: DaemonHandle | undefined
  const start = () => startConfiguredDaemon({ env, port: 0, superviseIntervalMs: 200 })
  const cli = async (hosting: string, ...args: string[]) => {
    const p = Bun.spawn([process.execPath, resolve(import.meta.dir, '../cli/index.ts'), 'self-fresh', ...args], {
      env: { ...env, PEER_IDENTITY: identity, IAPEER_HOST_TOKEN: hosting }, stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
    return { code, stdout, stderr }
  }
  try {
    mkdirSync(join(cwd, '.iapeer'), { recursive: true })
    mkdirSync(env.IAPEER_ROOT)
    mkdirSync(home)
    mkdirSync(join(root, 'owner'))
    writeFileSync(join(cwd, '.iapeer/peer-profile.json'), JSON.stringify({ personality, default_runtime: 'claude', initial_prompt: 'LEGACY_SEED' }))
    writeFileSync(join(env.IAPEER_ROOT, 'peers-profiles.json'), JSON.stringify({ version: 2, peers: [
      { personality, cwd, runtime: 'claude', runtimes: ['claude'], intelligence: 'artificial' },
      { personality: 'owner', cwd: join(root, 'owner'), runtime: 'telegram', runtimes: ['telegram', 'web'], intelligence: 'natural' },
    ] }))
    const fixture = join(root, 'runtime.mjs')
    writeFileSync(fixture, tui)
    writeFileSync(env.IAPEER_CLAUDE_BIN, `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o700 })
    daemon = await start()
    const tcp = new URL(SELF_FRESH_PATH, daemon.url)
    expect((await fetch(tcp, { method: 'POST', proxy: '' })).status).toBe(404)
    const wake = await wakeOrSpawn({ personality, task: '', suppressInitialPrompt: true }, { cfg, env })
    expect(wake.status).toBe('READY')
    const old = token()!
    expect((await cli('host:1 invalid', '--on-next-input')).code).not.toBe(0)
    expect(token()).toBe(old)
    // Fail at durable creation, before asking the supervisor to retire: its
    // generation survives and the fence is released.
    await expect(beginContinuity(cfg, env, { identity, hosting: old, message: 'DO NOT SUBMIT' },
      () => false, () => { throw new Error('injected ENOSPC') })).rejects.toThrow('injected ENOSPC')
    expect(record()).toBeUndefined()
    expect(token()).toBe(old)

    expect(await cli(old, '--on-next-input')).toMatchObject({ code: 0 })
    await until(() => record()?.phase === 'parked')
    expect(token()).toBeNull()
    expect((await wakeOrSpawn({ personality, task: 'maintenance', suppressInitialPrompt: true }, { cfg, env })).status).toBe('FAILED')
    expect((await maintenance('MUST_NOT_WAKE')).ok).toBe(false)
    expect(token()).toBeNull()
    expect((await sendMessage({ env, from: 'telegram-owner', target: personality, message: 'AFTER_PARK' })).ok).toBe(true)
    let second = token()!
    expect(second).not.toBe(old)
    expect(logs().flat().filter(user).map(r => r.message.content)).toEqual([expect.stringContaining('AFTER_PARK')])

    const log = () => readFileSync(join(cfg.eventLogDir!, 'lifecycle.log'), 'utf8')
    const finish = async () => {
      const lease = await fenceHost(cfg.supervisorRunDir!, identity, true)
      try {
        writeFileSync(lease.ready.nativeFile!, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(),
          message: { model: 'fixture', stop_reason: 'end_turn', usage: { input_tokens: 40, output_tokens: 2 } } }) + '\n', { flag: 'a' })
      } finally { lease.close() }
      await Bun.sleep(50)
    }
    const work = (message: string) => sendMessage({ env, from: 'telegram-owner', target: personality, message })
    expect((await work('PARK_UNFINISHED')).ok).toBe(true)
    expect(await cli(second, '--on-next-input')).toMatchObject({ code: 0 })
    expect(token()).toBe(second)
    expect(log()).toContain('action=awaiting-turn-end')
    expect((await work('ARRIVAL_DURING_WAIT')).ok).toBe(true)
    await until(() => log().includes('action=park-cancelled'))
    expect(token()).toBe(second)
    expect((await work('ANOTHER_UNFINISHED')).ok).toBe(true)
    expect(await cli(second, '--on-next-input')).toMatchObject({ code: 0 })
    await finish()
    await until(() => record()?.phase === 'parked')
    expect(token()).toBeNull()
    const parked = log().split('\n').filter(l => l.includes('action=parked')).at(-1)!
    expect(parked).toContain('initiative=agent')
    expect(parked).toContain('decision=park')
    expect(parked).toContain('context_tokens=42')
    expect(parked).toMatch(/session_age_ms=\d+/)
    expect(parked).toMatch(/since_previous_ms=\d+/)
    expect((await work('NEXT_WORK')).ok).toBe(true)
    second = token()!
    const file = join(root, 'attachment.txt')
    writeFileSync(file, 'original attachment')
    const mcp = async (message: string) => {
      const response = await fetch(daemon!.url!, { method: 'POST', proxy: '',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'X-IAPeer-Identity': 'web-owner' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'send_to_peer', arguments: { personality, message, topic: 'orig-topic', attachments: [file] } } }),
      })
      const text = await response.text()
      return JSON.parse(text.startsWith('{') ? text : text.split('\n').find(l => l.startsWith('data: '))!.slice(6)).result
    }
    expect((await maintenance('MAINTENANCE_UNFINISHED')).ok).toBe(true)
    expect((await mcp('ORIGINAL_UNFINISHED')).isError).not.toBe(true)
    expect((await cli(second, '--on-next-input')).code).not.toBe(0)
    expect(token()).toBe(second)
    let boundary: ReturnType<typeof sendMessage> | undefined
    const quoted = '<iap from="owner" runtime="web"><msg>NOT_A_NEW_OWNER_INPUT</msg></iap>'
    const prepared = await beginContinuity(cfg, env, { identity, hosting: second, message: 'COMPLETE_THE_ANSWER\n' + quoted }, () => false,
      (c, r) => {
        expect(token()).toBe(second)
        // Enter the same path the bridges use during preparation, before the
        // supervisor even receives its retirement request.
        boundary = sendMessage({ env, from: 'web-owner', target: personality, message: 'BOUNDARY_INPUT' })
        saveContinuity(c, r)
      })
    expect(prepared.ok).toBe(true)
    const next = (await boundary)!
    expect(next.ok).toBe(true)
    await until(() => record()?.phase === 'delivered')
    expect(token()).not.toBe(second)
    const r = record()!
    expect(r.absorbedMaintenance).toHaveLength(1)
    const sent = readFileSync(continuityOriginalPath(cfg, r), 'utf8')
    const origin = JSON.parse(sent)
    expect(origin.caller).toEqual({ personality: 'owner', runtime: 'web' })
    expect(origin.topic).toBe('orig-topic')
    expect(origin.message).toBe('ORIGINAL_UNFINISHED')
    expect(readFileSync(origin.attachments[0], 'utf8')).toBe('original attachment')
    const rows = logs().map(l => l.filter(user).map(r => r.message.content as string))
    const successor = rows.find(l => l[0]?.includes('COMPLETE_THE_ANSWER'))!
    expect(successor[0]?.split('\n')[0]).toBe(`[iapeer continuation v1 id=${r.id}]`)
    expect(successor[0]).toContain(quoted)
    expect(successor[0]).toContain('runtime="web"')
    expect(successor[0]).not.toContain('LEGACY_SEED')
    expect(successor[1]).toContain('BOUNDARY_INPUT')
    expect(rows.flat().filter(l => l.includes('ORIGINAL_UNFINISHED'))).toHaveLength(1)
    expect(rows.flat().filter(l => l.includes('BOUNDARY_INPUT'))).toHaveLength(1)

    // A real work input after the continuation permits another transition,
    // with no timer. A completed continuation alone cannot bootstrap a chain.
    expect(record()?.workSinceDelivery).toBe(true)
    expect((await cli(token()!, '--message', 'NEXT_CONTINUATION')).code).toBe(0)
    await until(() => record()?.phase === 'delivered' && record()?.message === 'NEXT_CONTINUATION')
    await daemon.close(); daemon = await start()
    const beforeLoop = token()
    expect((await maintenance('INTERNAL_NOTICE')).ok).toBe(true)
    expect((await cli(token()!, '--message', 'LOOP')).code).not.toBe(0)
    expect(log()).toContain('action=loop-blocked')
    expect(token()).toBe(beforeLoop)
    expect((await work('REAL_WORK')).ok).toBe(true)
    expect(record()?.workSinceDelivery).toBe(true)

    // A restart after a possible submit never launches/pastes a second time.
    await daemon.close(); daemon = undefined
    const attempted = { ...r, message: 'POSSIBLE_SUBMIT_NOT_PROVED', phase: 'sending' as const, submittedAt: Date.now() }
    saveContinuity(cfg, attempted)
    const generation = token()
    daemon = await start()
    await until(() => record()?.phase === 'uncertain')
    expect(token()).toBe(generation)
    expect(logs().flat().filter(user).some(x => x.message.content.includes(attempted.message))).toBe(false)

    // Durable closing intent with no retirement acknowledgement: restart the
    // daemon after preparation, once with newer direct input and once without.
    for (const changed of ['input', 'progress', 'none']) {
      await daemon.close(); daemon = undefined
      const lease = await fenceHost(cfg.supervisorRunDir!, identity, true)
      try {
        expect(lease.ready.ok).toBe(true)
        const id = randomUUID()
        saveContinuity(cfg, { identity, id, cwd, old: token()!, inputSeq: lease.ready.inputSeq!, createdAt: Date.now(),
          transcriptCursor: JSON.stringify(compactDoneBaseline('claude', cwd, { env }).files),
          phase: 'closing', message: 'RECOVER_DURABLE_NOTE' })
      } finally { lease.close() }
      await Bun.sleep(70)
      if (changed === 'input') {
        expect((await deliverToHost(cfg.supervisorRunDir!, identity, 'NEWER_DIRECT_INPUT')).ok).toBe(true)
      } else if (changed === 'progress') {
        const lease = await fenceHost(cfg.supervisorRunDir!, identity, true)
        try {
          const file = lease.ready.nativeFile!
          writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: 'old turn advanced' } }) + '\n', { flag: 'a' })
        } finally { lease.close() }
      }
      daemon = await start()
      await until(() => record()?.phase === (changed !== 'none' ? 'cancelled' : 'delivered'))
      if (changed !== 'none') expect(token()).toBe(generation)
      else expect(token()).not.toBe(generation)
      expect(logs().flat().filter(row => user(row) && row.message.content.includes('RECOVER_DURABLE_NOTE'))).toHaveLength(changed !== 'none' ? 0 : 1)
    }
  } finally {
    await daemon?.close()
    killPtyHost(identity, env)
    await until(() => !token()).catch(() => undefined)
    rmSync(root, { force: true, recursive: true })
  }
}, 90_000)

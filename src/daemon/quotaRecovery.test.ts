import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { upsertPeer, readPeersIndex, findPeer } from '../registry/index.ts'
import { peerLaunchEnvPath } from '../storage/index.ts'
import { resolveCallerIdentity } from '../identity/index.ts'
import { loadLifecycleConfig, setStopped } from '../lifecycle/index.ts'
import { providerFailure, quarantineSession, recordProviderFailure, selectFailoverRuntime, sessionQuarantined } from '../lifecycle/failover.ts'
import type { MuteDetection } from './mutewatch.ts'
import { startConfiguredDaemon } from './main.ts'
import { killPtyHost, hostRunDir, hostSessionAlive } from '../launch/ptyHost.ts'
import { pidPath, servePath } from '../supervisor/paths.ts'
import { cachedCodexPermission, makeInboundRuntimeSelector, ordinaryCodexUsageAllowed } from './quotaRecovery.ts'

let root: string, env: NodeJS.ProcessEnv, cfg: ReturnType<typeof loadLifecycleConfig>, clock: number
let event: MuteDetection, peer: NonNullable<ReturnType<typeof findPeer>>, caller: ReturnType<typeof resolveCallerIdentity>
const yes = { accountId: 'test-account', ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex' } }
function auth(account = 'test-account', access = 'access-a') {
  const file = join(env.CODEX_HOME!, 'auth.json')
  const jwt = Buffer.from(JSON.stringify({ sub: 'test-user', 'https://api.openai.com/auth': {
    chatgpt_account_id: account, chatgpt_user_id: 'test-user',
  } })).toString('base64url')
  writeFileSync(file, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: account, access_token: `h.${jwt}.${access}`,
    id_token: `h.${jwt}.s`, refresh_token: 'must-not-copy' } }))
  utimesSync(file, (clock - 2000) / 1000, (clock - 2000) / 1000)
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'iapeer-quota-'))
  env = { HOME: root, CODEX_HOME: join(root, 'codex'), IAPEER_ROOT: join(root, 'root'), IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents') }
  cfg = loadLifecycleConfig(env)
  clock = Date.now()
  mkdirSync(join(env.CODEX_HOME!, 'sessions'), { recursive: true })
  auth()
  const file = join(env.CODEX_HOME!, 'sessions', 'refusal.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'refused-session', timestamp: new Date(clock - 1000).toISOString() } }) + '\n')
  await upsertPeer({ personality: 'owner', runtime: 'telegram', intelligence: 'natural', cwd: join(root, 'owner') }, { env })
  await upsertPeer({ personality: 'worker', runtime: 'codex', intelligence: 'artificial', cwd: join(root, 'worker') }, { env })
  peer = findPeer(readPeersIndex({ env }), 'worker')!
  caller = resolveCallerIdentity({ runtime: 'telegram', personality: 'owner' }, readPeersIndex({ env }))
  event = { cwd: peer.cwd, file, sessionId: 'refused-session', personality: 'worker', runtime: 'codex',
    atMs: clock, resetsAtMs: clock + 3_600_000, errorType: 'usage_limit_exceeded', content: 'fixture only' }
  expect(recordProviderFailure(cfg, event, env)).toBe(true)
})
afterEach(() => rmSync(root, { force: true, recursive: true }))

test('only a same-account full ordinary permit is positive', () => {
  expect(ordinaryCodexUsageAllowed(yes, 'test-account')).toBe(true)
  for (const raw of [null, {}, { ...yes, ordinaryUsageAllowed: null }, { ...yes, ordinaryUsageAllowed: false },
    { ...yes, accountId: 'other' }, { ...yes, rateLimitUpsell: {} },
    { ...yes, rateLimits: { limitId: 'codex', spendControlReached: true } },
    { ...yes, rateLimits: { limitId: 'codex', rateLimitReachedType: 'selectedModelLimitReached' } },
    { ...yes, rateLimitsByLimitId: { separate: { primary: { usedPercent: 100 } } } }]) {
    expect(ordinaryCodexUsageAllowed(raw, 'test-account')).toBe(false)
  }
})
test('new natural demand opens for the exact generation without editing custody or standalone selector', async () => {
  quarantineSession(cfg, 'codex-worker', 'refused-session')
  let reads = 0
  const send = makeInboundRuntimeSelector(cfg, env, async snapshot => {
    reads++
    expect(snapshot.accessToken).not.toContain('must-not-copy')
    return yes
  }, () => clock)
  const before = providerFailure(cfg, 'codex-worker')
  expect(selectFailoverRuntime(cfg, peer, undefined, clock, [], env).ok).toBe(false)
  expect(await send(peer, undefined, caller)).toMatchObject({ ok: true, value: { runtime: 'codex', eligible: true } })
  expect((await send(peer, 'codex', caller)).ok).toBe(true)
  expect(reads).toBe(1)
  expect(providerFailure(cfg, 'codex-worker')).toEqual(before)
  expect(sessionQuarantined(cfg, 'codex-worker', 'refused-session')).toBe(true)
  expect(selectFailoverRuntime(cfg, peer, undefined, clock, [], env).ok).toBe(false)
  expect(readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8')).toContain('outcome=ordinary-usage-allowed')
})
test('cached permission: read only, positive only, pinned to one grant generation not its probe cooldown', async () => {
  const dir = join(cfg.stateDir, 'failover', 'quota-recovery')
  const file = join(dir, 'v1.sqlite')
  const probe = () => cachedCodexPermission(cfg, env, peer)
  expect(probe()).toBeUndefined()
  expect(existsSync(dir)).toBe(false)
  const send = makeInboundRuntimeSelector(cfg, env, async () => {
    expect(probe()).toBeUndefined() // lease in progress
    return yes
  }, () => clock)
  expect((await send(peer, undefined, caller)).ok).toBe(true)
  const snapshot = () => [readdirSync(dir), readFileSync(file), readFileSync(join(cfg.eventLogDir, 'lifecycle.log'))]
  const before = snapshot()
  const pin = probe()
  expect(pin).toMatch(/^[0-9a-f]{64}$/)
  expect(probe()).toBe(pin)
  expect(snapshot()).toEqual(before)
  const db = new Database(file)
  try { db.exec('UPDATE permission SET next_at=1') } finally { db.close() }
  expect(probe()).toBe(pin)
  expect(recordProviderFailure(cfg, { ...event, atMs: ++clock }, env)).toBe(true)
  expect(probe()).toBeUndefined()
  expect((await send(peer, undefined, caller)).ok).toBe(true)
  expect(probe()).toBeDefined()
  expect(probe()).not.toBe(pin)
})

test('cached permission: malformed/expired/negative rows and corrupt store never authorize or trigger repair', async () => {
  const send = makeInboundRuntimeSelector(cfg, env, async () => yes, () => clock)
  expect((await send(peer, undefined, caller)).ok).toBe(true)
  const file = join(cfg.stateDir, 'failover', 'quota-recovery', 'v1.sqlite')
  const valid = readFileSync(file)
  for (const assignment of ['allowed=2', 'allowed=0', 'gen=42', 'expires=1', 'lease=0', 'attempts=0', 'next_at=-1']) {
    writeFileSync(file, valid)
    const db = new Database(file)
    try { db.exec('UPDATE permission SET ' + assignment) } finally { db.close() }
    expect(cachedCodexPermission(cfg, env, peer)).toBeUndefined()
  }
  writeFileSync(file, 'corrupt')
  expect(cachedCodexPermission(cfg, env, peer)).toBeUndefined()
  expect(readFileSync(file, 'utf8')).toBe('corrupt')
})

test('cached permission: rechecks account, warm hosting, route, stop, claim and non-quota vetoes', async () => {
  const send = makeInboundRuntimeSelector(cfg, env, async () => yes, () => clock)
  expect((await send(peer, undefined, caller)).ok).toBe(true)
  const probe = () => cachedCodexPermission(cfg, env, peer)
  const pin = probe()
  expect(pin).toBeDefined()
  auth('different-account')
  expect(probe()).toBeUndefined()
  auth()
  const run = hostRunDir(env)
  mkdirSync(run, { recursive: true })
  writeFileSync(pidPath(run, 'codex-worker'), String(process.pid))
  const host = (argv: string[]) => writeFileSync(servePath(run, 'codex-worker'), JSON.stringify({ env, cwd: peer.cwd, argv }))
  host(['codex', '--profile', 'foreign'])
  expect(probe()).toBeUndefined()
  host(['codex'])
  expect(probe()).toBe(pin)
  const claim = join(cfg.stateDir, 'failover', 'codex-worker.claim.json')
  writeFileSync(claim, '{}')
  expect(probe()).toBeUndefined()
  rmSync(claim)
  expect(probe()).toBe(pin)
  expect(cachedCodexPermission(cfg, env, { ...peer, runtime: 'claude' })).toBeUndefined()
  expect(cachedCodexPermission(cfg, env, { ...peer, runtimes: ['codex', 'claude'] })).toBeUndefined()
  const stop = join(cfg.stateDir, 'codex-worker.stopped')
  setStopped(cfg, 'codex-worker')
  expect(probe()).toBeUndefined()
  rmSync(stop)
  expect(probe()).toBe(pin)
  expect(recordProviderFailure(cfg, { ...event, atMs: ++clock, errorType: 'unauthorized' }, env)).toBe(true)
  expect(probe()).toBeUndefined()
})

test('RPC error, false and null hold the gate with shared backoff', async () => {
  let reads = 0
  const send = makeInboundRuntimeSelector(cfg, env, async () => {
    reads++
    if (reads === 1) throw new Error('RPC failed')
    return { ...yes, ordinaryUsageAllowed: reads === 2 ? false : null }
  }, () => clock)
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  clock += 9999
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  expect(reads).toBe(1)
  clock += 1
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  clock += 19999
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  expect(reads).toBe(2)
  clock += 1
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  expect(reads).toBe(3)
})
test('a different account cannot use the old account park to override a pinned endpoint refusal', async () => {
  auth('different-account')
  let reads = 0
  const send = makeInboundRuntimeSelector(cfg, env, async () => { reads++; return yes }, () => clock)
  expect((await send(peer, 'codex', caller)).ok).toBe(false)
  expect(reads).toBe(0)
})
test.each(['auth rotation', 'new park', 'stop', 'non-quota'])('positive in-flight read cannot override %s', async which => {
  let done!: (v: unknown) => void
  const send = makeInboundRuntimeSelector(cfg, env, () => new Promise(resolve => { done = resolve }), () => clock)
  const first = send(peer, undefined, caller)
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  if (which === 'auth rotation') auth('test-account', 'changed-token')
  if (which === 'new park') recordProviderFailure(cfg, { ...event, atMs: ++clock }, env)
  if (which === 'stop') setStopped(cfg, 'codex-worker')
  if (which === 'non-quota') recordProviderFailure(cfg, { ...event, atMs: ++clock, errorType: 'unauthorized' }, env)
  done(yes)
  expect((await first).ok).toBe(false)
})
test('a permission already used does not cover the next refusal', async () => {
  let reads = 0
  const send = makeInboundRuntimeSelector(cfg, env, async () => { reads++; return yes }, () => clock)
  const admitted = await send(peer, undefined, caller)
  expect(admitted.ok).toBe(true)
  const guard = admitted.ok && admitted.value.guard
  expect(guard && guard()).toBe(true)
  expect(recordProviderFailure(cfg, { ...event, atMs: ++clock }, env)).toBe(true)
  expect(guard && guard()).toBe(false)
  expect((await send(peer, undefined, caller)).ok).toBe(false)
  expect(reads).toBe(1)
})
test('preserves ordinary fallback, exact fallback pin, stops and artificial callers', async () => {
  let reads = 0
  const send = makeInboundRuntimeSelector(cfg, env, async () => { reads++; return yes }, () => clock)
  const dual = { ...peer, runtimes: ['codex', 'claude'] }
  expect(await send(dual, undefined, caller)).toEqual({ ok: true, value: { runtime: 'claude', eligible: true } })
  expect(await send(dual, 'claude', caller)).toEqual({ ok: true, value: { runtime: 'claude', eligible: false } })
  expect((await send(peer, undefined, { ...caller, intelligence: 'artificial' })).ok).toBe(false)
  setStopped(cfg, 'codex-worker')
  expect((await send(peer, 'codex', caller)).ok).toBe(false)
  expect(reads).toBe(0)
})

test('real CLI and HTTP-MCP share admission; only the recovered inbound wakes and reaches native acceptance', async () => {
  const script = join(root, 'codex-fixture.ts'), queries = join(root, 'queries'), allow = join(root, 'allow')
  const transcript = join(env.CODEX_HOME!, 'sessions', 'new.jsonl')
  writeFileSync(script, `#!${process.execPath}
import { appendFileSync, existsSync, openSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const log = ${JSON.stringify(queries)}
if (process.argv[2] === 'app-server') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialized') continue
    let result: unknown = {}
    if (method === 'account/login/start') {
      if (params.type !== 'chatgptAuthTokens' || params.chatgptAccountId !== 'test-account') process.exit(2)
      result = { type: 'chatgptAuthTokens' }
    } else if (method === 'account/rateLimits/read') {
      appendFileSync(log, 'read\\n')
      const deadline = Date.now() + 5000
      while (!existsSync(${JSON.stringify(allow)}) && Date.now() < deadline) await Bun.sleep(20)
      result = { accountId: 'test-account', ordinaryUsageAllowed: existsSync(${JSON.stringify(allow)}), rateLimits: { limitId: 'codex' } }
    } else if (method !== 'initialize') { appendFileSync(log, 'unexpected\\n'); process.exit(2) }
    console.log(JSON.stringify({ id, result }))
  }
} else {
  // Keep the rollout open like Codex so the host can bind receipts to this child.
  const path = openSync(${JSON.stringify(transcript)}, 'a')
  const emit = (row: unknown) => appendFileSync(path, JSON.stringify(row) + '\\n')
  emit({ type: 'session_meta', payload: { cwd: process.cwd(), id: 'new-native' } })
  process.stdin.setRawMode(true)
  // Real Codex paints its empty-composer suggestion dim; default foreground is a user draft.
  process.stdout.write('› \\x1b[2mAsk Codex to do anything\\x1b[0m\\r\\n')
  let pending = ''
  for await (const chunk of process.stdin) {
    pending += String(chunk)
    const m = /\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~\\r/.exec(pending)
    if (!m) continue
    pending = pending.slice(m.index + m[0].length)
    emit({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: m[1] }] } })
    emit({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'STAND ONLY' } })
  }
}
`, { mode: 0o700 })
  mkdirSync(peer.cwd, { recursive: true })
  Object.assign(env, { PATH: process.env.PATH, IAPEER_TEST_SANDBOX: '1', IAPEER_CODEX_BIN: script,
    IAPEER_SOCK_DIR: join(root, 's'), IAPEER_CODEX_SESSIONS_DIR: join(env.CODEX_HOME!, 'sessions'), IAPEER_READY_GATE_SECS: '4' })
  // Replace the unit fixture's prewritten park with a native refusal the
  // actual daemon watcher must detect before any inbound demand.
  rmSync(join(cfg.stateDir, 'failover'), { recursive: true })
  const atMs = Math.floor(clock / 1000) * 1000
  writeFileSync(event.file!, [
    { type: 'session_meta', payload: { cwd: peer.cwd, id: event.sessionId, timestamp: new Date(clock - 1200).toISOString() } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 100, resets_at: Math.floor(clock / 1000) + 3600 } } } },
    { type: 'event_msg', payload: { type: 'task_complete', completed_at: atMs / 1000, last_agent_message: null,
      error: { codex_error_info: 'usage_limit_exceeded' } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  const daemon = await startConfiguredDaemon({ env, socketPath: join(root, 'router.sock'), port: 0,
    muteWatchIntervalMs: 100, discovery: false, voiceSweepIntervalMs: 0 })
  const mcp = async (message: string) => (await fetch(`http://127.0.0.1:${daemon.port}/mcp`, { method: 'POST',
    headers: { 'x-iapeer-identity': 'telegram-owner', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'send_to_peer', arguments: { personality: 'worker', message } } }) })).text()
  let cli: ReturnType<typeof Bun.spawn> | undefined
  try {
    for (let i = 0; i < 250 && !providerFailure(cfg, 'codex-worker'); i++) await Bun.sleep(10)
    expect(providerFailure(cfg, 'codex-worker')?.atMs).toBe(atMs)
    expect(selectFailoverRuntime(cfg, peer, undefined, Date.now(), [], env).ok).toBe(false)
    expect(existsSync(queries)).toBe(false)
    cli = Bun.spawn([process.execPath, 'src/cli/index.ts', 'send', 'worker', '--from', 'telegram-owner', '--message', 'REAL_CLI_AFTER'],
      { env, stdout: 'pipe', stderr: 'pipe' })
    for (let i = 0; i < 250 && !existsSync(queries); i++) await Bun.sleep(10)
    expect(existsSync(queries)).toBe(true)
    expect(await mcp('BLOCKED_MCP')).toContain('message NOT delivered')
    expect(readFileSync(queries, 'utf8')).toBe('read\n')
    expect(hostSessionAlive('codex-worker', env)).toBe(false)
    writeFileSync(allow, '')
    const [exit, out, error] = await Promise.all([cli.exited, new Response(cli.stdout as ReadableStream).text(), new Response(cli.stderr as ReadableStream).text()])
    if (exit !== 0) throw new Error(`CLI failed: ${out} ${error}`)
    expect(out).not.toContain('pending')
    const warm = await mcp('WARM_MCP_AFTER')
    expect(warm).toContain('deliveryId')
    expect(warm).not.toContain('pending')
    const native = readFileSync(transcript, 'utf8')
    expect(native.match(/REAL_CLI_AFTER/g)).toHaveLength(1)
    expect(native.match(/WARM_MCP_AFTER/g)).toHaveLength(1)
    expect(readFileSync(queries, 'utf8')).toBe('read\n')
    expect(native).not.toContain('BLOCKED_MCP')
    expect(native).toContain('STAND ONLY')
    expect(providerFailure(cfg, 'codex-worker')?.atMs).toBe(atMs)
    const relocated = join(root, 'other-home'), launchEnv = peerLaunchEnvPath(peer.cwd, 'codex')
    mkdirSync(relocated)
    writeFileSync(join(relocated, 'auth.json'), readFileSync(join(env.CODEX_HOME!, 'auth.json')))
    mkdirSync(join(launchEnv, '..'), { recursive: true })
    writeFileSync(launchEnv, `CODEX_HOME=${relocated}\n`)
    expect(await mcp('WRONG_WARM_HOME')).toContain('message NOT delivered')
    expect(readFileSync(transcript, 'utf8')).not.toContain('WRONG_WARM_HOME')
    expect(readFileSync(queries, 'utf8')).toBe('read\n')
  } finally {
    cli?.kill()
    await cli?.exited
    await daemon.close()
    killPtyHost('codex-worker', env, { reason: 'quota-fixture-cleanup' })
  }
}, 18_000)

test('SIGKILL of the read owner leaves a bounded cross-process lease, not an accepted input', async () => {
  const marker = join(root, 'read-started')
  const subprocess = Bun.spawn([process.execPath, '-e', `
    import { writeFileSync } from 'node:fs'
    import { findPeer, readPeersIndex } from './src/registry/index.ts'
    import { resolveCallerIdentity } from './src/identity/index.ts'
    import { loadLifecycleConfig } from './src/lifecycle/index.ts'
    import { makeInboundRuntimeSelector } from './src/daemon/quotaRecovery.ts'
    const env = ${JSON.stringify(env)}
    const clock = ${clock}
    const index = readPeersIndex({ env })
    const select = makeInboundRuntimeSelector(loadLifecycleConfig(env), env, () => {
      writeFileSync(${JSON.stringify(marker)}, '')
      return new Promise(() => setInterval(() => {}, 100))
    }, () => clock)
    await select(findPeer(index, 'worker')!, undefined, resolveCallerIdentity({ runtime: 'telegram', personality: 'owner' }, index))
  `], { env: { ...env, PATH: process.env.PATH, IAPEER_TEST_SANDBOX: '1' }, stdout: 'ignore', stderr: 'inherit' })
  try {
    for (let i = 0; i < 250 && !existsSync(marker); i++) await Bun.sleep(10)
    expect(existsSync(marker)).toBe(true)
    subprocess.kill('SIGKILL')
    await subprocess.exited
    let reads = 0
    const select = makeInboundRuntimeSelector(cfg, env, async () => { reads++; return yes }, () => clock)
    clock += 19_999
    expect((await select(peer, undefined, caller)).ok).toBe(false)
    expect(reads).toBe(0)
    clock += 2
    expect((await select(peer, undefined, caller)).ok).toBe(true)
    expect(reads).toBe(1)
  } finally { subprocess.kill(); await subprocess.exited }
}, 7000)

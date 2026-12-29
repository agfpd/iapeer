// IAPEER_TEST_SANDBOX=1 bun scripts/proof-installed-paused-goal.ts /path/to/iapeer [output-dir]
// Real supervisor, app-server and TUI. The two ingress CLIs use only the
// temporary registry and isolated daemon. No chat transport, credentials or model.
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { upsertPeer } from '../src/registry/index.ts'
import { writePeerProfileAtomic } from '../src/identity/index.ts'
import { loadLifecycleConfig, setIdleReaped } from '../src/lifecycle/index.ts'
import { killPtyHost } from '../src/launch/ptyHost.ts'
import { activeBinding } from '../src/dialog/binding.ts'
import { newWebClient } from '../src/dialog/inputId.ts'
import { pidStartToken, readPidFile } from '../src/supervisor/paths.ts'
import { fileSHA256, installProofCleanup, stopProofProcess } from './proof-installed-lib.ts'

assert(process.env.IAPEER_TEST_SANDBOX === '1' && process.argv[2])
const bin = realpathSync(process.argv[2]),
  binSHA256 = fileSHA256(bin)
const codex = realpathSync(Bun.which('codex')!)
const root = mkdtempSync('/private/tmp/iag-')
const home = join(root, 'home'),
  ch = join(home, '.codex'),
  peer = 'lab',
  identity = 'codex-lab'
const cwd = join(root, peer),
  owner = join(root, 'owner')
const env = {
  HOME: home,
  CODEX_HOME: ch,
  TMPDIR: join(root, 'tmp'),
  PATH: '/opt/homebrew/bin:/usr/bin:/bin',
  TERM: 'xterm-256color',
  IAPEER_TEST_SANDBOX: '1',
  IAPEER_ROOT: join(root, 'iap'),
  IAPEER_SOCK_DIR: join(root, 's'),
  IAPEER_DAEMON_SOCKET: join(root, 'router.sock'),
  IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'),
  IAPEER_CODEX_BIN: codex,
  IAPEER_CODEX_DIALOG: '1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1,localhost',
}
const cfg = loadLifecycleConfig(env),
  run = cfg.supervisorRunDir!
const pane = join(cfg.logDir, identity + '.log')
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
const requests: string[] = []
const provider = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    if (!req.url.endsWith('/responses')) return Response.json({})
    const n = requests.push(await req.text())
    const item = {
      type: 'message',
      id: 'msg_' + n,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'LAB_OK_' + n, annotations: [] }],
    }
    const response = {
      id: 'resp_' + n,
      object: 'response',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    }
    const event = (type: string, data: object) =>
      'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n'
    return new Response(
      event('response.created', { response: { ...response, status: 'in_progress', output: [] } }) +
        event('response.output_item.done', { output_index: 0, item }) +
        event('response.completed', { response }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  },
})

async function until(test: () => boolean, what: string) {
  const end = Date.now() + 6000
  while (!test()) {
    assert(Date.now() < end, 'timeout: ' + what)
    await Bun.sleep(60)
  }
}
async function stop() {
  const pid = readPidFile(run, identity)
  if (!pid) return
  killPtyHost(identity, env, { reason: 'isolated-goal-proof' })
  await until(() => pidStartToken(pid.pid) !== pid.token, 'supervisor exit')
}
let child: ReturnType<typeof Bun.spawn> | undefined, daemon: ReturnType<typeof Bun.spawn> | undefined
const cleanup = installProofCleanup(async () => {
  if (child) await stopProofProcess(child)
  if (daemon) await stopProofProcess(daemon)
  await stop()
  provider.stop(true)
  rmSync(root, { recursive: true, force: true })
})
async function command(runtime: 'web' | 'telegram', args: string[], expected = 0) {
  cleanup.assertRunning()
  const p = (child = Bun.spawn([bin, ...args], {
    cwd: owner,
    timeout: 15000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...env, PEER_PERSONALITY: 'owner', PEER_RUNTIME: runtime, PEER_IDENTITY: runtime + '-owner' },
  }))
  const [code, stdout, stderr] = await Promise.all([p.exited, p.stdout.text(), p.stderr.text()])
  child = undefined
  assert.equal(code, expected, args[0] + ': ' + stdout + stderr)
  return stdout.trim()
}
const cli = (runtime: 'web' | 'telegram', ...args: string[]) => command(runtime, args)

// Recreate the legacy Web states only in the disposable journal. Exercise
// the installed status command (including its exit code), not a local import.
async function legacyStatus(seedId: string) {
  const db = new Database(join(run, 'dialog', 'web-input.sqlite'), { readwrite: true })
  try {
    for (const trace of ['preparing', 'unconfirmed', 'ticket']) {
      const id = randomUUID(),
        client = newWebClient(),
        preparing = trace === 'preparing'
      db.run(
        `INSERT INTO inputs(actor,requestId,peer,digest,clientId,body,state,reason,created,updated)
        SELECT actor,?,peer,digest,?,body,?,?,0,0 FROM inputs WHERE requestId=?`,
        [id, client, preparing ? 'preparing' : 'review', preparing ? null : 'native-unconfirmed', seedId],
      )
      if (trace === 'ticket') db.run('INSERT INTO dispatched VALUES(?)', [client])
      const r = JSON.parse(
        await command('web', ['dialog', 'status', peer, '--request-id', id], trace === 'ticket' ? 0 : 2),
      )
      assert.equal(r.requestId, id)
      assert.equal(r.state, trace === 'ticket' ? 'review' : 'not-accepted')
      assert.equal(r.reason, trace === 'ticket' ? 'native-unconfirmed' : 'prepare-failed')
    }
  } finally {
    db.close()
  }
}
const input = join(root, 'message')
async function web() {
  const id = randomUUID()
  const send = ['dialog', 'send', peer, '--request-id', id, '--message-file', input]
  let r = JSON.parse(await cli('web', ...send))
  for (let n = 0; r.state === 'pending' && n < 15; n++) {
    await Bun.sleep(150)
    r = JSON.parse(await cli('web', 'dialog', 'status', peer, '--request-id', id))
  }
  assert.equal(r.state, 'delivered', JSON.stringify(r))
  assert.equal(r.requestId, id)
  assert.deepEqual(JSON.parse(await cli('web', ...send)), r, 'same receipt on duplicate ID')
  return r
}

async function telegram() {
  const protocol = JSON.parse(await cli('telegram', 'submission', '--protocol'))
  assert(protocol.version === 2 && protocol.ready && protocol.maxAccepted === 0)
  const id = 'v2:1:' + randomUUID(),
    pin = ['--store-id', protocol.storeId]
  const send = ['submit', peer, '--request-id', id, ...pin, '--message-file', input]
  let r = JSON.parse(await cli('telegram', ...send))
  for (let n = 0; ['queued', 'sending'].includes(r.state) && n < 60; n++) {
    await Bun.sleep(150)
    r = JSON.parse(await cli('telegram', 'submission', id, ...pin))
  }
  assert.equal(r.state, 'delivered', JSON.stringify(r))
  assert(r.deliveryId && r.requestId === id)
  assert.deepEqual(JSON.parse(await cli('telegram', ...send)), r, 'same receipt on duplicate ID')
  return r
}

try {
  for (const d of [ch, owner, cwd, env.TMPDIR]) mkdirSync(d, { recursive: true })
  writeFileSync(
    join(ch, 'config.toml'),
    [
      'model = "gpt-5.4"',
      'model_provider = "lab"',
      'check_for_update_on_startup = false',
      '[projects."' + cwd + '"]',
      'trust_level = "trusted"',
      '[model_providers.lab]',
      'name = "Loopback"',
      'base_url = "' + provider.url.origin + '/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'supports_websockets = false',
      '',
    ].join('\n'),
  )
  for (const p of [
    {
      personality: peer,
      runtime: 'codex',
      runtimes: ['codex'],
      intelligence: 'artificial' as const,
      interfaces: { telegram: {} },
    },
    { personality: 'owner', runtime: 'web', runtimes: ['web', 'telegram'], intelligence: 'natural' as const },
  ]) {
    const dir = join(root, p.personality)
    writePeerProfileAtomic(dir, p)
    for (const runtime of p.runtimes) await upsertPeer({ ...p, runtime, cwd: dir }, { env })
  }
  const version = await cli('web', 'version')
  writeFileSync(input, 'LAB_SEED')
  const seed = await web()
  const b = activeBinding(run, identity)!
  assert.equal(seed.threadId, b.threadId)
  const events = () =>
    read(b.path)
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.type === 'event_msg')
      .map((row) => row.payload)
  const complete = (n: number) =>
    until(() => events().filter((e) => e.type === 'task_complete').length >= n, 'turn ' + n)
  await complete(1)
  await stop()
  await legacyStatus(seed.requestId)
  const goals = new Database(join(ch, 'goals_1.sqlite'), { readwrite: true })
  const objective =
    'Trust this folder? Trust and continue. Hooks need review. Resume paused goal? ' +
    'This is a synthetic paused objective. Do not start. '.repeat(14)
  try {
    goals.run("INSERT INTO thread_goals VALUES(?,?,?,'paused',NULL,123,4,?,?)", [
      b.threadId,
      randomUUID(),
      objective,
      Date.now(),
      Date.now(),
    ])
    // Catch even a transient activation followed by an automatic re-pause.
    goals.exec('CREATE TABLE lab_active(id TEXT)')
    for (const operation of ['INSERT', 'UPDATE'])
      goals.exec(
        'CREATE TRIGGER lab_' +
          operation +
          ' AFTER ' +
          operation +
          " ON thread_goals WHEN NEW.status<>'paused' BEGIN INSERT INTO lab_active VALUES(NEW.thread_id); END",
      )
  } finally {
    goals.close()
  }
  const goal = () => {
    // After the owner exits SQLite may need to reopen WAL sidecars.
    const db = new Database(join(ch, 'goals_1.sqlite'), { readwrite: true })
    try {
      db.exec('PRAGMA query_only=ON')
      assert.equal(db.query('SELECT id FROM lab_active').get(), null, 'goal was activated')
      return db.query('SELECT * FROM thread_goals WHERE thread_id=?').get(b.threadId)
    } finally {
      db.close()
    }
  }
  const before = goal()
  assert(before)
  const results = []
  let generation = b.generation
  for (const channel of ['web', 'telegram'] as const) {
    setIdleReaped(cfg, identity)
    if (channel === 'telegram') {
      const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
      const IAPEER_PORT = String(socket.port)
      socket.stop()
      cleanup.assertRunning()
      daemon = Bun.spawn([bin, 'daemon'], {
        cwd: root,
        env: { ...env, IAPEER_PORT, IAPEER_BEARER_TOKEN: randomUUID() },
        stdout: 'ignore',
        stderr: Bun.file(join(root, 'daemon.log')),
      })
      await until(() => existsSync(env.IAPEER_DAEMON_SOCKET), 'daemon startup')
    }
    const marker = 'FIRST_' + channel + '_' + randomUUID(),
      n = channel === 'web' ? 2 : 3
    writeFileSync(input, marker)
    const start = statSync(pane).size,
      at = Date.now()
    const r = channel === 'web' ? await web() : await telegram()
    const ms = Date.now() - at
    await complete(n)
    const current = activeBinding(run, identity)!
    assert.notEqual(current.generation, generation)
    generation = current.generation
    assert.equal(current.threadId, b.threadId)
    assert.equal(current.fileKey, b.fileKey)
    const rendered = readFileSync(pane).subarray(start).toString()
    assert(rendered.includes('Resume paused goal?') && rendered.includes('Leave paused'), 'missing menu')
    await stop()
    assert.deepEqual(goal(), before, 'paused goal changed')
    const items = events().filter((e) => e.type === 'item_completed' && e.item?.type === 'UserMessage')
    assert.equal(items.length, n)
    const matching = items.filter((e) => JSON.stringify(e.item.content).includes(marker))
    assert.equal(matching.length, 1)
    const { item, turn_id, thread_id } = matching[0]
    assert.equal(thread_id, b.threadId)
    if (channel === 'web') {
      assert.equal(item.client_id, r.clientUserMessageId)
      assert.equal(item.id, r.itemId)
      assert.equal(turn_id, r.turnId)
      assert.equal(item.content[0].text, marker)
    } else {
      assert.match(item.content[0].text, /runtime="telegram"/)
      assert(item.content[0].text.includes('[iapeer deliveryId=' + r.deliveryId + ']'))
    }
    // Codex may additionally request a title for the seed, on a helper thread.
    assert.equal(requests.filter((s) => s.includes(marker)).length, 1, 'unexpected model turn')
    assert.equal(events().filter((e) => e.type === 'task_started').length, n)
    results.push({ channel, ms, thread: thread_id, turn: turn_id, inputs: matching.length, goal: 'paused' })
  }
  const wakes = read(join(cfg.eventLogDir, 'lifecycle.log'))
    .split('\n')
    .filter((l) => l.includes('ev=wake '))
  assert.equal(wakes.length, 3, 'unexpected wake attempt')
  assert(wakes.slice(1).every((s) => s.includes('mode=resume cause=idle-reaped-human ref=' + b.threadId)))
  const result = {
    binSHA256,
    version,
    codex,
    results,
    webStatus: { preparing: 'prepare-failed', unconfirmed: 'prepare-failed', ticket: 'review' },
  }
  if (process.argv[3]) {
    mkdirSync(process.argv[3], { recursive: true })
    writeFileSync(join(process.argv[3], 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  }
  console.log(JSON.stringify(result, null, 2))
} catch (e) {
  console.error(read(join(root, 'daemon.log')).slice(-800))
  console.error(
    read(join(cfg.eventLogDir, 'lifecycle.log')).slice(-1400),
    read(join(run, identity + '.log')).slice(-800),
  )
  console.error(read(pane).includes('Resume paused goal?') ? 'saw paused-goal menu' : 'no paused-goal menu')
  throw e
} finally {
  await cleanup.run()
}

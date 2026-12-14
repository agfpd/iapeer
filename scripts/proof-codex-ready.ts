import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { startSupervisorDaemon, killSession, defaultRunDir } from '../src/supervisor/index.ts'
import { captureHostState } from '../src/supervisor/capture.ts'
import { deliverWarm } from '../src/transport/index.ts'
import { sendControlToHost } from '../src/supervisor/deliver.ts'
import { codexInputReady } from '../src/launch/codexReadiness.ts'
import { readPidFile, pidStartToken } from '../src/supervisor/paths.ts'
import { renameSync } from 'node:fs'
import assert from 'node:assert/strict'

// Real Codex TUI; only the local static SSE fixture answers. No model or fleet.
if (process.env.IAPEER_TEST_SANDBOX !== '1') throw Error('sandbox')
const root = mkdtempSync('/private/tmp/cxr-'),
  home = root + '/home',
  cwd = root + '/work',
  ch = home + '/.codex'
for (const p of [home, cwd, ch]) mkdirSync(p)
const session = 'codex-proof',
  env = {
    HOME: home,
    PATH: '/opt/homebrew/bin:/usr/bin:/bin',
    IAPEER_TEST_SANDBOX: '1',
    CODEX_HOME: ch,
    IAPEER_ROOT: root + '/iap',
    TERM: 'xterm-256color',
    TMPDIR: root,
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  }
const runDir = defaultRunDir(env)
let seq = 0,
  release = () => {}
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    if (!req.url.endsWith('/responses')) return Response.json({})
    const id = ++seq,
      text = 'OK_' + id

    const item = {
      type: 'message',
      id: 'msg_' + id,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }
    const response = {
      id: 'resp_' + id,
      object: 'response',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    }
    const e = (type: string, data: object) =>
      new TextEncoder().encode('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(e('response.created', { response: { ...response, status: 'in_progress', output: [] } }))
          const done = () => {
            try {
              c.enqueue(e('response.output_item.done', { output_index: 0, item }))
              c.enqueue(e('response.completed', { response }))
              c.close()
            } catch {}
          }
          if (id === 1) release = done
          else done()
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  },
})
writeFileSync(
  ch + '/config.toml',
  `model = "gpt-5.4"
model_provider = "probe"
check_for_update_on_startup = false
[projects."${cwd}"]
trust_level = "trusted"
[model_providers.probe]
name = "Loopback proof only"
base_url = "${server.url.origin}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`,
)
const state = () => captureHostState(runDir, session)
const baseline = process.argv[2] === 'before'
const serve = {
  argv: ['/opt/homebrew/bin/codex', '--no-daemon', '--no-alt-screen'],
  cwd,
  env,
  cols: 220,
  rows: 50,
  paneLogPath: root + '/pane',
}
async function boot() {
  const r = await startSupervisorDaemon({ session, runtime: 'codex', runDir, serve })
  assert(r.state === 'started' && r.pid)
  for (let n = 0; n < 40; n++) {
    await Bun.sleep(200)
    const s = await state()
    if (s && codexInputReady(s.text) && !s.composerOccupied && s.text.includes('gpt-5.4')) return r.pid
  }
  throw Error('Codex not initialized')
}
function native(label: string) {
  const count = (line: string) => {
    const j = JSON.parse(line)
    return (
      j.type === 'response_item' &&
      j.payload?.role === 'user' &&
      j.payload.content.some((c: any) => c.text?.startsWith(label + '\n'))
    )
  }
  let n = 0
  for (const file of new Bun.Glob('**/*.jsonl').scanSync({ cwd: ch + '/sessions', absolute: true }))
    n += readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).filter(count).length
  return n
}
async function send(label: string) {
  const t = Date.now()
  const res = await deliverWarm(
    { personality: 'proof', address: session, runtime: 'codex', socketPath: runDir + '/' + session + '.sock' },
    label,
    cwd,
    {},
    env,
  )
  const records = [...new Bun.Glob('*.json').scanSync({ cwd: runDir + '/acceptance', absolute: true })].map((f) =>
    JSON.parse(readFileSync(f, 'utf8')),
  )
  const record = records.find((r) => r.message.startsWith(label + '\n'))
  console.log(
    label,
    Date.now() - t,
    'ms',
    res.ok ? (res.value?.acceptance ?? 'confirmed') : res.error.message,
    record?.inputWait ?? '',
  )
  return res
}
try {
  const pid = await boot()
  assert((await send('FIRST_MARK')).ok)
  const s = await state()
  assert(s?.text.includes('esc to interrupt') && seq > 0, 'not busy')
  const owned = readPidFile(runDir, session)
  assert(owned && owned.pid === pid && owned.token && owned.token === pidStartToken(pid))
  // Only this fixture's isolated supervisor. Hold its first capture past 1500 ms.
  const signal = (sig: 'SIGSTOP' | 'SIGCONT') => {
    assert(pidStartToken(pid) === owned.token)
    process.kill(pid, sig)
  }
  signal('SIGSTOP')
  const resume = Bun.sleep(1900).then(() => signal('SIGCONT'))
  try {
    const r = await send('BUSY_MARK')
    assert.equal(r.ok, !baseline)
    if (!r.ok) assert.match(r.error.message, /input surface not ready before paste/)
  } finally {
    await resume
    release()
  }
  await Bun.sleep(1400)
  assert((await send('IDLE_MARK')).ok)
  await Bun.sleep(600)
  console.log('native busy/idle', native('BUSY_MARK'), native('IDLE_MARK'))
  assert.equal(native('BUSY_MARK'), baseline ? 0 : 1)
  assert.equal(native('IDLE_MARK'), 1)
  if (!baseline) {
    await sendControlToHost(runDir, session, [Buffer.from('PRIVATE_DRAFT')])
    await Bun.sleep(300)
    assert((await state())?.composerOccupied)
    assert(!(await send('PROTECTED_MARK')).ok)
    assert((await state())?.text.includes('PRIVATE_DRAFT') && native('PROTECTED_MARK') === 0)
    await sendControlToHost(runDir, session, [Buffer.from('\x15')])
    await Bun.sleep(350)
    assert(!(await state())?.composerOccupied)
    renameSync(ch + '/sessions', ch + '/hidden')
    try {
      const r = await send('UNKNOWN_MARK')
      assert(r.ok && r.value?.acceptance === 'pending')
    } finally {
      renameSync(ch + '/hidden', ch + '/sessions')
    }
    assert.equal(native('UNKNOWN_MARK'), 1)
    console.log('native protected/unknown', native('PROTECTED_MARK'), native('UNKNOWN_MARK'))
    // Lose geometry during a warm delivery, retire this exact hosting during
    // the wait and bring up a real replacement with the same logical address.
    renameSync(runDir + '/' + session + '.geometry.json', root + '/absent')
    const crossing = send('REPLACED_MARK')
    await Bun.sleep(75)
    assert(killSession(runDir, session))
    for (let i = 0; i < 80 && readPidFile(runDir, session); i++) await Bun.sleep(50)
    const result = await crossing
    assert(!result.ok && result.error.message.includes('hosting changed'))
    assert.notEqual(await boot(), pid)
    await Bun.sleep(500)
    assert.equal(native('REPLACED_MARK'), 0)
    assert(!(await state())?.text.includes('REPLACED_MARK'))
    console.log('native replacement', native('REPLACED_MARK'))
  }
} finally {
  release()
  killSession(runDir, session)
  server.stop(true)
  await Bun.sleep(600)
  rmSync(root, { recursive: true, force: true })
}

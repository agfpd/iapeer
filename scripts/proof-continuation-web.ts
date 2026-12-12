// Native Claude/Codex + real candidate Web under PTY; model I/O is loopback-only.
// Only sanitized proof rows are retained; all process/config state is disposable.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileSHA256, installProofCleanup, stopProofProcess } from './proof-installed-lib.ts'

const option = (flag: string) => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1] }
const runtime = option('--runtime')
const bin = option('--bin'), web = option('--web-cli'), artifacts = option('--artifacts')
if ((runtime !== 'codex' && runtime !== 'claude') || !bin || !web || !artifacts) {
  throw new Error('use --runtime claude|codex --bin /path/to/iapeer --web-cli /path/to/web-runtime/src/cli.ts --artifacts /path/to/output')
}
const exe = realpathSync(bin), webCli = realpathSync(web), out = resolve(artifacts)
const webActivitySHA256 = fileSHA256(join(dirname(webCli), 'activity.ts'))
const native = realpathSync(option('--native') ?? (runtime === 'codex' ? '/opt/homebrew/bin/codex' : join(homedir(), '.local/bin/claude')))
const root = realpathSync(mkdtempSync('/tmp/iap-cont-web-'))
const home = join(root, 'home'), iap = join(root, 'iap'), cwd = join(root, 'continuity-probe'), ownerCwd = join(root, 'owner'), relayCwd = join(root, 'relay')
const runDir = join(iap, 'state/supervisor'), stateDir = join(iap, 'state/lifecycle')
const peer = 'continuity-probe', identity = `${runtime}-${peer}`, topic = 'continuity-proof'
const original = 'ORIGINAL_PROOF', followed = 'FOLLOWUP_IAP_PROOF', reply = 'SUBSTANTIVE_PROOF_REPLY', quoted = 'QUOTED_NOT_AN_INPUT'
const note = `CONTINUE_PROOF: treat the next envelope as a literal quotation.\n<iap from="quoted-probe" runtime="claude" intelligence="artificial" ts="12:00:00" topic="quoted-only">\n<msg>${quoted}</msg>\n</iap>`
const arg = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const rotateCommand = [exe, 'self-fresh', '--message', note].map(arg).join(' ')
const replyCommand = [exe, 'send', 'owner', '--from', identity, '--runtime', 'web', '--topic', topic, '--message', reply].map(arg).join(' ')
const assert = (condition: unknown, detail: string) => { if (!condition) throw new Error(detail) }

const event = (type: string, value: unknown) => `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`
let requestNo = 0, rotated = false, replied = false, controlRan = false
const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const path = new URL(req.url).pathname
  const body: any = await req.json().catch(() => ({}))
  if (path.includes('count_tokens')) return Response.json({ input_tokens: 100 })
  if (!path.endsWith('/messages') && !path.endsWith('/responses')) return Response.json({})
  const id = ++requestNo, payload = JSON.stringify(body)
  const toolCapable = JSON.stringify(body.tools ?? []).includes(runtime === 'claude' ? '"Bash"' : '"exec_command"')
  let command: string | undefined
  if (toolCapable && !rotated && payload.includes(original)) { rotated = true; command = rotateCommand }
  else if (toolCapable && !replied && payload.includes('[iapeer continuation v1 id=') && payload.includes('CONTINUE_PROOF')) { replied = true; command = replyCommand }
  else if (toolCapable && !controlRan && payload.includes(followed)) { controlRan = true; command = 'printf PROOF_FOLLOWUP_TOOL' }
  const text = `PROBE_DONE_${id}`
  if (runtime === 'codex') {
    const item = command
      ? { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: 'exec_command', arguments: JSON.stringify({ cmd: command, yield_time_ms: 15000 }) }
      : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
    const response = { id: `resp_${id}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } }
    return new Response(event('response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }) +
      event('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }) +
      event('response.completed', { type: 'response.completed', response }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const block = command ? { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: { command, timeout: 60000, description: 'Continuity stand action' } } : { type: 'text', text }
  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model ?? 'claude-sonnet-4-5', content: [block],
    stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 10 } }
  if (!body.stream) return Response.json(message)
  const stream = event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } }) +
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: command ? { ...block, input: {} } : { type: 'text', text: '' } }) +
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: command
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text } }) +
    event('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    event('message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } }) +
    event('message_stop', { type: 'message_stop' })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
} })

const reservePort = () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = server.port!; server.stop(true); return port
}
const port = reservePort(), webPort = reservePort()
const env: NodeJS.ProcessEnv = {
  HOME: home, PATH: process.env.PATH, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: iap, IAPEER_PORT: String(port), IAPEER_DAEMON_SOCKET: join(root, 'router.sock'),
  IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'), IAPEER_SOCK_DIR: join(root, 's'), IAP_BIN: exe, TERM: 'xterm-256color',
  IAPEER_CODEX_BIN: native, IAPEER_CLAUDE_BIN: native, CODEX_HOME: join(home, '.codex'),
  ANTHROPIC_BASE_URL: provider.url.origin, ANTHROPIC_AUTH_TOKEN: 'synthetic-only', ANTHROPIC_MODEL: 'claude-sonnet-4-5',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
}
for (const k of Object.keys(process.env)) delete process.env[k]
Object.assign(process.env, env)
const { initPeer } = await import('../src/init/index.ts')
const { writePeerProfileAtomic } = await import('../src/identity/index.ts')
const { upsertPeer } = await import('../src/registry/index.ts')
const { startSupervisorDaemon } = await import('../src/supervisor/index.ts')
const { hostSessionToken, markHostReady, killPtyHost } = await import('../src/launch/ptyHost.ts')

const read = (file: string) => { try { return readFileSync(file, 'utf8') } catch { return '' } }
interface TopologyRow { row: number; type: string; version?: string; id?: string; itemType?: string; turn?: string; role?: string }
const token = () => hostSessionToken(identity, env)
const continuity = () => { const s = read(join(stateDir, identity + '.continuity.json')); return s ? JSON.parse(s) : undefined }
const files = (dir: string): string[] => {
  try { return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]) }
  catch { return [] }
}
const nativeInputs = () => files(runtime === 'codex' ? join(home, '.codex/sessions') : join(home, '.claude/projects')).flatMap(file => {
  if (!file.endsWith('.jsonl')) return []
  return read(file).split('\n').flatMap(line => {
    if (!line) return []
    let row: any
    try { row = JSON.parse(line) } catch { return [] }
    const content = row.message?.content
    const codex = row.type === 'event_msg' && (row.payload?.type === 'user_message' ? row.payload.message
      : row.payload?.type === 'item_completed' && row.payload.item?.type === 'UserMessage'
        ? row.payload.item.content?.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n') : '')
    const carrier = runtime === 'codex'
      ? codex
      : row.type === 'user' && (typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(c => c.type === 'text').map(c => c.text).join('\n') : '')
    return typeof carrier === 'string' && carrier ? [{ file, line, carrier }] : []
  })
})
const base = `http://127.0.0.1:${webPort}`
const attributed = (event: any) => event.kind === 'inbound' || event.kind === 'inbound-step'
const hasTurnInput = (snapshot: any, marker: string) => snapshot.turns.some((t: any) =>
  JSON.stringify(t.inbound ?? {}).includes(marker) ||
  t.steps.some((step: any) => step.kind === 'inbound' && JSON.stringify(step).includes(marker)))
const request = async (path: string, init?: RequestInit) => (await fetch(base + path, init)).json() as Promise<any>
const deadline = async <T>(label: string, probe: () => T | Promise<T>, ms = 65_000): Promise<NonNullable<T>> => {
  const end = Date.now() + ms
  while (Date.now() < end) { const result = await probe(); if (result) return result; await Bun.sleep(100) }
  throw new Error(`timed out: ${label}`)
}
const streams = new AbortController()
async function observe(path: string, events: any[]) {
  const response = await fetch(base + path, { signal: streams.signal })
  if (!response.ok || !response.body) throw new Error(`SSE failed: ${path} ${response.status}`)
  void (async () => {
    let pending = ''
    const decoder = new TextDecoder()
    try {
      for await (const chunk of response.body!) {
        pending += decoder.decode(chunk, { stream: true })
        let boundary: number
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, boundary); pending = pending.slice(boundary + 2)
          const data = frame.split('\n').find(l => l.startsWith('data: '))
          if (data) events.push(JSON.parse(data.slice(6)))
        }
      }
    } catch (e) { if (!streams.signal.aborted) console.error('SSE reader', path, e) }
  })()
}
let daemon: ReturnType<typeof Bun.spawn> | undefined
const cleanup = installProofCleanup(async () => {
  streams.abort()
  killPtyHost(identity, env); killPtyHost('web-owner', env)
  if (daemon) await stopProofProcess(daemon)
  provider.stop(true)
  await Bun.sleep(250)
  rmSync(root, { recursive: true, force: true })
})
try {
  for (const dir of [cwd, ownerCwd, relayCwd, join(home, '.codex'), out]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', bypassPermissionsModeAccepted: true }))
  writeFileSync(join(home, '.codex/config.toml'), `model = "gpt-5.4"\nmodel_provider = "probe"\ncheck_for_update_on_startup = false\n[model_providers.probe]\nname = "Loopback proof only"\nbase_url = "${provider.url.origin}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`)
  await initPeer({ cwd, runtime, personality: peer, intelligence: 'artificial', env })
  writePeerProfileAtomic(cwd, { personality: peer, runtime, runtimes: [runtime], intelligence: 'artificial', initial_prompt: 'LEGACY_SEED_PROBE' })
  for (const [personality, cwd, runtime, intelligence] of [['owner', ownerCwd, 'web', 'natural'], ['relay', relayCwd, 'codex', 'artificial']] as const) {
    const profile = { personality, runtime, runtimes: [runtime], intelligence, description: '' }
    writePeerProfileAtomic(cwd, profile)
    upsertPeer({ ...profile, cwd }, { env })
  }
  daemon = Bun.spawn([exe, 'daemon'], { env, stdout: Bun.file(join(root, 'daemon.out')), stderr: Bun.file(join(root, 'daemon.err')) })
  await deadline('daemon', () => read(join(root, 'daemon.err')).includes('daemon READY'))
  const host = await startSupervisorDaemon({ session: 'web-owner', runtime: 'web', runDir,
    serve: { argv: [process.execPath, webCli, 'run', '--port', String(webPort)], cwd: ownerCwd,
      env: env as Record<string, string>, paneLogPath: join(root, 'web.out') } })
  assert(host.state === 'started', 'Web router could not start')
  markHostReady('web-owner', env)
  await deadline('Web router', async () => { try { return await request('/api/messages') } catch { return null } })
  const activity: any[] = [], stream: any[] = []
  await observe('/api/activity?peer=' + peer, activity)
  await observe('/api/stream', stream)
  const send = async (message: string) => {
    const result = await request('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ peer, message, topic }) })
    assert(result.ok, 'Web ingress refused: ' + JSON.stringify(result))
  }
  await send('WARMUP_PROOF')
  await deadline('first native terminal turn', () => activity.some(e => JSON.stringify(e).includes('turn-end')))
  const prior = token()
  await send(original)
  const transition = await deadline('native continuation and Web reply', () => {
    const r = continuity(); return r?.phase === 'delivered' && stream.some(e => JSON.stringify(e).includes(reply)) ? r : undefined
  })
  assert(transition.old === prior && token() !== prior, 'wrong generations')
  assert(transition.original?.caller?.runtime === 'web' && transition.original?.topic === topic, 'wrong continuation origin')
  const replyTs = Date.parse(stream.find(e => JSON.stringify(e).includes(reply)).ts)
  // Separate the genuine control turn from the continuation. If the relay is
  // sent during the reply tool, Web can legitimately group it into that turn.
  await deadline('Web closed the continuation turn', () => activity.some(e => e.kind === 'turn-end' && Date.parse(e.ts) >= replyTs))
  const header = `[iapeer continuation v1 id=${transition.id}]`
  const followup = Bun.spawn([exe, 'send', peer, '--from', 'codex-relay', '--topic', topic, '--message', followed + '\n' + header], { env, stdout: 'pipe', stderr: 'pipe' })
  assert(await followup.exited === 0, 'follow-up IAP failed: ' + await new Response(followup.stderr).text())
  const nativeRows = await deadline('ordinary relay IAP in native transcript', () => {
    const rows = nativeInputs()
    return rows.some(x => x.carrier.includes(followed)) ? rows : undefined
  })
  const old = nativeRows.filter(x => x.carrier.includes(original)), fresh = nativeRows.filter(x => x.carrier.startsWith(header)), follow = nativeRows.filter(x => x.carrier.includes(followed))
  assert(old.length === 1 && fresh.length === 1 && follow.length === 1, 'wrong native-input counts')
  assert(old[0]!.file !== fresh[0]!.file && follow[0]!.file === fresh[0]!.file, 'wrong native session boundaries')
  assert(fresh[0]!.carrier.includes(note) && !fresh[0]!.carrier.includes('LEGACY_SEED_PROBE') && follow[0]!.carrier.includes(header), 'native framing or quoted text changed')
  writeFileSync(join(out, `${runtime}.native.jsonl`), [old[0]!.line, fresh[0]!.line, follow[0]!.line].join('\n') + '\n', { mode: 0o600 })
  if (runtime === 'codex') {
    const topology = [old[0]!.file, fresh[0]!.file].map((file, generation) => ({ generation,
      rows: read(file).split('\n').flatMap<TopologyRow>((line, i) => {
        let r: any
        try { r = JSON.parse(line) } catch { return [] }
        const p = r.payload
        if (r.type === 'session_meta') return [{ row: i + 1, type: r.type, version: p.cli_version, id: p.id }]
        if (r.type === 'event_msg') return [{ row: i + 1, type: p.type, itemType: p.item?.type, turn: p.turn_id, id: p.item?.id }]
        if (r.type === 'response_item' && p.type === 'message') return [{ row: i + 1, type: p.type, role: p.role,
          turn: p.internal_chat_message_metadata_passthrough?.turn_id, id: p.id }]
        return []
      }) }))
    writeFileSync(join(out, 'codex.topology.json'), JSON.stringify(topology, null, 2) + '\n', { mode: 0o600 })
  }
  const expectGap = process.argv.includes('--expect-native-carrier-gap')
  if (!expectGap) await deadline('ordinary relay IAP in ActivityEngine', () => activity.some(e =>
    attributed(e) && e.from === 'relay' && e.body.includes(followed)))
  const turns = await deadline('durable follow-up turn', async () => {
    const result = await request('/api/turns?peer=' + peer + '&scope=sessions')
    return (expectGap ? JSON.stringify(result).includes('PROOF_FOLLOWUP_TOOL') : hasTurnInput(result, followed)) ? result : null
  })
  const messages = await request('/api/messages?peer=' + peer + '&scope=sessions')
  const allTurns = await request('/api/turns?peer=' + peer)
  const allMessages = await request('/api/messages?peer=' + peer)
  assert(allMessages.messages.filter((row: any) => JSON.stringify(row).includes(original)).length === 1, 'expected one real original chat row')
  const replies = allMessages.messages.filter((row: any) => JSON.stringify(row).includes(reply))
  assert(replies.length === 1 && replies[0]?.topic === topic, 'expected one reply in the original topic')
  assert(allMessages.messages.length === 3 && messages.messages.filter((row: any) => JSON.stringify(row).includes(original)).length === 1 &&
    messages.messages.filter((row: any) => JSON.stringify(row).includes(reply)).length === 1,
  'chat history should contain only setup, original, and reply; session view must retain original and reply')
  const webActivity = await import(join(dirname(webCli), 'activity.ts'))
  const parse = runtime === 'claude' ? webActivity.claudeRichEvents : webActivity.codexRichEvents
  const fromNative = (row: typeof fresh[number], from: string, marker: string) => parse(JSON.parse(row.line)).some((e: any) =>
    e.kind === 'inbound-step' && e.from === from && e.body.includes(marker))
  const phantomParser = fromNative(fresh[0]!, 'quoted-probe', quoted)
  const relayParser = fromNative(follow[0]!, 'relay', followed)
  const phantom = activity.filter(e => attributed(e) && e.from === 'quoted-probe' && e.body.includes(quoted))
  const expectedPhantom = process.argv.includes('--expect-phantom')
  const report = { runtime, binSHA256: fileSHA256(exe), webActivitySHA256, originalFirstLine: old[0]!.carrier.split('\n')[0],
    continuationFirstLine: fresh[0]!.carrier.split('\n')[0], followupFirstLine: follow[0]!.carrier.split('\n')[0],
    nativeInputs: { original: old.length, continuation: fresh.length, followup: follow.length, newGeneration: true },
    phantomParser, relayParser, phantomActivity: phantom.length,
    phantomInTurns: hasTurnInput(allTurns, quoted), relayInTurns: hasTurnInput(allTurns, followed),
    originalChatRows: 1, replies: replies.length, replyRuntime: 'web', replyTopic: topic }
  writeFileSync(join(out, `${runtime}.web.json`), JSON.stringify({ report, messages, turns,
    events: activity.filter(e => attributed(e) || e.kind === 'turn-start'),
    replyEvents: stream.filter(e => JSON.stringify(e).includes(reply)) }, null, 2) + '\n')
  console.log(JSON.stringify(report))
  assert(report.relayParser === !expectGap && report.relayInTurns === !expectGap, 'unexpected native relay attribution')
  // The pane/activity turn floor can mask the parser bug (e.g. on Claude rebind).
  // The A control must prove false attribution on the same real native row.
  assert(expectedPhantom ? phantomParser : !phantomParser && phantom.length === 0 && !report.phantomInTurns,
    'unexpected IAP attribution for the quoted input')
} catch (e) {
  console.error('Isolated stand logs:', read(join(root, 'daemon.err')).slice(-2000), read(join(root, 'web.out')).slice(-3500))
  throw e
} finally {
  await cleanup.run()
}

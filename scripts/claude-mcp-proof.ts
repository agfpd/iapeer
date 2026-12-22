// Opt-in: real Claude TUI, disposable config, two local stdio protocol fixtures.
// No account, model calls, production router or memory store required.
import { Terminal } from '@xterm/headless'
import { modelToPlainText } from '../src/supervisor/render.ts'
import { nextBootAction } from '../src/supervisor/boot.ts'
import { claudeAdapter as adapter } from '../src/launch/adapters/claude.ts'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'
assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const root = realpathSync(mkdtempSync('/tmp/cc-proof-'))
const file = root + '/.claude.json'
const env = {
  HOME: root + '/home',
  CLAUDE_CONFIG_DIR: root,
  PATH: process.env.PATH!,
  TERM: 'xterm-256color',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  ANTHROPIC_API_KEY: 'sk-ant-test-local',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  IAPEER_TEST_SANDBOX: '1',
}
const names = ['iapeer', 'iapeer-memory']
const config = () => JSON.parse(readFileSync(file, 'utf8'))
const peers = ['one', 'two', 'three']
const connected = (cwd: string) => names.every((n) => existsSync(cwd + '/' + n))
const stop: Array<() => Promise<void>> = []
async function launch(id: string, start?: number) {
  const cwd = root + '/' + id
  mkdirSync(cwd + '/.claude', { recursive: true })
  writeFileSync(cwd + '/.claude/settings.json', JSON.stringify({ enableAllProjectMcpServers: true }))
  writeFileSync(
    cwd + '/.mcp.json',
    JSON.stringify({
      mcpServers: Object.fromEntries(
        names.map((n) => [
          n,
          {
            command: process.execPath,
            args: [
              '-e',
              `
 for await(const line of console){
 const m=JSON.parse(line)
 if(m.method==='notifications/initialized')await Bun.write('${cwd}/${n}','ok')
 if(m.id!=null)console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'${n}',version:'1'}}:{tools:[]}}))
 }`,
            ],
          },
        ]),
      ),
    }),
  )
  if (start) {
    const proc = Bun.spawn(
      [process.execPath, import.meta.dir + '/claude-trust-race.ts', root, id, String(start)],
      { env },
    )
    assert.equal(await proc.exited, 0)
  }
  const term = new Terminal({ cols: 120, rows: 36, allowProposedApi: true })
  const argv = adapter.buildArgv(
    {
      personality: id,
      runtime: 'claude',
      identity: 'claude-' + id,
      cwd,
      socketPath: root + '/unused',
      approvalMode: 'gated',
    },
    { claudeBin: 'claude', codexBin: 'codex' },
  )
  const p = Bun.spawn(argv, {
    cwd,
    env,
    terminal: {
      cols: 120,
      rows: 36,
      data(_, data) {
        term.write(data)
      },
    },
  })
  stop.push(async () => {
    p.kill()
    await p.exited
    term.dispose()
  })
  const actions: string[] = []
  for (let i = 0; i < 16; i++) {
    await Bun.sleep(700)
    const pane = modelToPlainText(term, 120, 36)
    const a = nextBootAction(
      { bootDialogKeys: adapter.bootDialogKeys, isInputReady: (p) => adapter.isInputReady(p, 'gated') },
      pane,
    )
    if (a.kind === 'ready' && connected(cwd)) {
      console.log(id, 'ready + initialized:', names, actions)
      assert.deepEqual(actions, start ? [] : ['Down', 'Down', 'Enter'])
      return
    }
    if (a.kind === 'dialog') {
      assert.match(pane, /new MCP servers found in this project/)
      actions.push(...a.keys)
      p.terminal!.write(a.bytes)
    }
  }
  throw Error(id + ' failed: ' + modelToPlainText(term, 120, 36).trim())
}
function verify() {
  const projects = config().projects
  for (const id of peers) assert.equal(projects[root + '/' + id]?.hasTrustDialogAccepted, true, id)
  assert.notEqual(projects[root + '/forced']?.hasTrustDialogAccepted, true)
}
try {
  // Inherited / trust suppresses the folder dialog, but is NOT explicit project trust.
  writeFileSync(
    file,
    JSON.stringify({
      projects: { '/': { hasTrustDialogAccepted: true } },
      hasCompletedOnboarding: true,
      theme: 'dark',
      customApiKeyResponses: { approved: ['sk-ant-test-local'] },
    }),
  )
  mkdirSync(env.HOME)
  await launch('forced')
  const start = Date.now() + 500
  const results = await Promise.allSettled(peers.map((id) => launch(id, start)))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  verify()
  await Promise.all(stop.splice(0).map((f) => f()))
  verify()
  console.log('Trust preserved after native exits')
} finally {
  await Promise.all(stop.map((f) => f()))
  rmSync(root, { recursive: true, force: true })
}

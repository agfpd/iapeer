import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { buildFleetSnapshot, fleetEventFiles, readRecentEvents } from './fleet.ts'
import { muteWatchTick, parseCodexRollout } from './mutewatch.ts'
import { NoticeBoard } from './notices.ts'
import { MAX_FIRST_LINE_BYTES } from './sessionfiles.ts'
import { ActivityBoard, parseCodexTurn, scanTurnStates, turnWatchTick, TURN_STALE_MS } from './turnwatch.ts'

const at = Date.parse('2026-12-26T16:14:52.926Z')
const meta = (extra = {}) => JSON.stringify({ type: 'session_meta', payload: {
  id: 'parent', session_id: 'parent', source: 'cli', cwd: root, ...extra,
} }) + '\n'
const child = () => meta({ id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } })
const event = (type: string, delta: number, extra = {}) => JSON.stringify({
  type: 'event_msg', timestamp: new Date(at + delta).toISOString(), payload: { type, ...extra },
}) + '\n'
const pad = (bytes: number) => JSON.stringify({ type: 'response_item', text: 'x'.repeat(bytes) }) + '\n'
const refusal = event('task_complete', 5000, { error: { codex_error_info: 'usage_limit_exceeded' } })
let root: string, parent: string, helper: string
function fixture() {
  const env = { HOME: root, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1', IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents') }
  const cfg = loadLifecycleConfig(env)
  const board = new ActivityBoard()
  const deps = { env, board, logDir: cfg.eventLogDir, claudeProjectsDir: join(root, 'projects'),
    codexSessionsDir: join(root, 'sessions'), peerByCwd: (path: string) => path === root ? 'probe' : undefined }
  const snapshot = () => buildFleetSnapshot(env, cfg, { listPeers: () => [{
    personality: 'probe', description: '', default_runtime: 'codex', intelligence: 'artificial', cwd: root,
    runtimes: [{ runtime: 'codex', status: 'live' }],
  }] }, at, at + 200_000, [], [], (p, r) => board.get(p, r, at + 200_000))
  return { deps, board, activity: () => snapshot().peers[0]!.runtimes[0]!.activity,
    events: () => readRecentEvents(fleetEventFiles(cfg), 20, 'probe').map(e => [e.src, e.ev, Number(e.fields.at)]) }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-watch-'))
  const dir = join(root, 'sessions', '2026', '12', '26')
  mkdirSync(dir, { recursive: true })
  parent = join(dir, 'rollout-parent.jsonl')
  helper = join(dir, 'rollout-child.jsonl')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test.each(['task_started', 'task_complete', 'turn_aborted'])('helper %s is not peer activity, even with a copied header', type => {
  const copy = meta() + event(type, 1000)
  expect(parseCodexTurn(child() + copy)).toBeNull()
  expect(parseCodexTurn(copy, child())).toBeNull()
  writeFileSync(helper, child() + copy)
  const { deps, activity, events } = fixture()
  expect(turnWatchTick(deps, 0).transitions).toBe(0)
  expect(activity()).toBeUndefined()
  expect(events()).toEqual([])
})

test('only the opening header identifies the session; a duplicate cannot confer or transfer ownership', () => {
  const start = event('task_started', 0)
  for (const head of [meta({ source: { subagent: { thread_spawn: {} } } }), meta({ parent_thread_id: 'p' }),
    meta({ forked_from_id: 'p' }), meta({ thread_source: 'subagent' }), meta({ id: 'other' }), '{torn\n', '{}\n']) {
    expect(parseCodexTurn(head + meta() + start)).toBeNull()
    expect(parseCodexRollout(meta() + refusal, 0, head)).toBeNull()
  }
  const repeated = meta() + start + meta({ cwd: '/elsewhere' })
  expect(parseCodexTurn(repeated + event('task_complete', 1))).toEqual({ state: 'idle', atMs: at + 1, cwd: root })
  expect(parseCodexRollout(repeated + refusal, 0)).toMatchObject({ sessionId: 'parent', cwd: root })
})

test('a boundary naming a different thread cannot override the last peer marker', () => {
  const text = meta() + event('task_started', 0, { thread_id: 'parent' })
    + event('task_complete', 1, { thread_id: 'child', error: { codex_error_info: 'unauthorized' } })
  expect(parseCodexTurn(text)).toMatchObject({ state: 'working', atMs: at })
  expect(parseCodexRollout(text, 0)).toBeNull()
})

test('warm peer: helper completion and abort cannot end the turn; helper start cannot reopen it', () => {
  const { deps, board, activity, events } = fixture()
  writeFileSync(parent, meta() + event('task_started', 0))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  writeFileSync(helper, child() + meta() + event('task_started', 1000))
  expect(turnWatchTick(deps, 0).transitions).toBe(0)
  expect(board.raw('probe', 'codex')?.atMs).toBe(at)
  appendFileSync(helper, event('task_complete', 2000))
  writeFileSync(join(deps.codexSessionsDir, 'second.jsonl'), child() + event('turn_aborted', 3000))
  expect(turnWatchTick(deps, 0).transitions).toBe(0)
  expect(activity()).toBe('working')
  appendFileSync(parent, event('task_complete', 4000))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  appendFileSync(helper, event('task_started', 5000))
  expect(turnWatchTick(deps, 0).transitions).toBe(0)
  expect(activity()).toBe('idle')
  appendFileSync(parent, event('task_started', 6000))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  appendFileSync(parent, event('turn_aborted', 7000))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  expect(turnWatchTick(deps, 0).transitions).toBe(0)
  expect(events()).toEqual([['turns', 'turn-started', at], ['turns', 'turn-ended', at + 4000],
    ['turns', 'turn-started', at + 6000], ['turns', 'turn-ended', at + 7000]])
})

test('cold seed finds the parent start behind tool output, not the newer child terminal in a cut tail', () => {
  const { deps, board, activity, events } = fixture()
  const large = { instructions: 'д'.repeat(75_000) }
  writeFileSync(parent, meta(large) + event('task_complete', -1) + event('task_started', 0) + pad(352_406))
  writeFileSync(helper, child() + pad(420_000) + meta() + event('task_complete', 176_423))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  expect(activity()).toBe('working')
  expect(events()).toEqual([['turns', 'turn-started', at]])
  expect(board.get('probe', 'codex', at + TURN_STALE_MS + 1)).toBe('unknown')
  appendFileSync(parent, event('task_complete', 200_000) + pad(300_000))
  expect(turnWatchTick(deps, 0).transitions).toBe(1)
  expect(activity()).toBe('idle')
})

test('a marker spanning a block boundary still wins over an earlier terminal', () => {
  const { deps } = fixture()
  const start = event('task_started', 0, { note: 'проверка' })
  const prefix = meta() + event('turn_aborted', -1)
  for (const split of [0, 1, Buffer.byteLength(start) - 1, Buffer.byteLength(start)]) {
    const padding = pad(128 * 1024 - Buffer.byteLength(pad(0)) - Buffer.byteLength(start) + split)
    writeFileSync(parent, prefix + start + padding)
    expect(scanTurnStates(deps, 0)).toEqual([{ personality: 'probe', runtime: 'codex', cwd: root, state: 'working', atMs: at }])
  }
})

test('an unreadable first line cannot promote a tail copy', () => {
  const { deps } = fixture()
  writeFileSync(helper, meta({ instructions: 'x'.repeat(MAX_FIRST_LINE_BYTES) }) + meta() + refusal)
  expect(scanTurnStates(deps, 0)).toEqual([])
  expect(muteWatchTick({ ...deps, board: new NoticeBoard({}) }, 0).raised).toBe(0)
})

test('child refusal cannot raise peer-mute or park the parent; a real refusal still reaches both consumers', () => {
  const { deps } = fixture()
  const board = new NoticeBoard({})
  const failures: string[] = [], parks: string[] = []
  const tick = () => muteWatchTick({ ...deps, board, onFailure: d => failures.push(d.file!), onLimit: d => parks.push(d.file!) }, 0)
  const window = event('token_count', 1000, { rate_limits: { primary: { used_percent: 100, resets_at: at / 1000 + 600 } } })
  writeFileSync(helper, child() + pad(300_000) + meta() + window + refusal)
  utimesSync(helper, new Date(at + 5000), new Date(at + 5000))
  expect(tick().raised).toBe(0)
  expect(board.list()).toEqual([])
  writeFileSync(parent, meta() + event('task_started', 0) + refusal)
  expect(tick().raised).toBe(1)
  expect(failures).toEqual([parent])
  expect(parks).toEqual([parent]) // account-wide reset evidence is still usable
  expect(board.list()[0]).toMatchObject({ kind: 'peer-mute', sessionId: 'parent' })
})

import { createServer } from 'node:net'
import { test, expect, spyOn } from 'bun:test'
import * as reload from '../supervisor/reload.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  confirmedEvidence,
  clock,
  decisionKey,
  drop,
  eligible,
  enabled,
  hour,
  noteNatural,
  observeHistory,
  read,
  save,
  type Sample,
  type Active,
} from '../lifecycle/assessment.ts'
import { withWakeLock, loadLifecycleConfig, readTopics, wakeOrSpawn, hasIdleReaped } from '../lifecycle/index.ts'
import { killPtyHost, hostSessionToken } from '../launch/ptyHost.ts'
import { assessmentPass, beforeAssessmentIngress } from './assessment.ts'
import { transcriptSlug } from '../launch/adapters/claude.ts'
import { beginContinuity, makeContinuityGate, processContinuities } from './continuity.ts'
import { readContinuity } from '../lifecycle/continuityStore.ts'

async function bridges(dir: string, alter = (source: string, h: any) => h) {
  const servers = await Promise.all(
    ['web', 'telegram'].map(async (source) => {
      const path = join(dir, source + '.sock')
      const server = createServer((socket) => {
        let request = ''
        socket.on('error', () => {})
        socket.on('data', (data) => {
          request += data
          if (!request.includes('\n')) return
          const packet = {
            ...read<object>(dir, 'ingress/' + source),
            nonce: JSON.parse(request).nonce,
            updatedMs: Date.now(),
          }
          socket.end(JSON.stringify(alter(source, packet)) + '\n')
        })
      })
      await new Promise<void>((ok, fail) => server.once('error', fail).listen(path, () => ok()))
      chmodSync(path, 0o600)
      return server
    }),
  )
  return () => servers.forEach((s) => s.close())
}

test('an apparently fresh heartbeat cannot mask a failed write or a replay', async () => {
  const dir = mkdtempSync('/tmp/assessment-check-')
  let failure = 'none'
  const close = await bridges(dir, (source, h) =>
    source === 'web'
      ? h
      : failure === 'lost-write'
        ? { ...h, healthySinceMs: 0 }
        : failure === 'replay'
          ? { ...h, nonce: 'wrong' }
          : failure === 'newer'
            ? { ...h, lastUserMs: Date.now() }
            : h,
  )
  try {
    save(dir, 'enabled', { v: 1, enabled: true })
    heartbeats(dir, Date.now())
    expect(await confirmedEvidence(dir, 'one')).toBeDefined()
    for (failure of ['lost-write', 'replay', 'newer']) expect(await confirmedEvidence(dir, 'one')).toBeUndefined()
    failure = 'none'
    drop(dir, 'ingress/telegram')
    expect(await confirmedEvidence(dir, 'one')).toBeUndefined()
  } finally {
    close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function heartbeats(dir: string, now: number, last = now - 4 * hour, byPeer = {}) {
  for (const source of ['web', 'telegram'])
    save(dir, 'ingress/' + source, {
      source,
      v: 1,
      updatedMs: now,
      healthySinceMs: now - 5 * hour,
      lastUserMs: last,
      byPeer,
    })
}
test('local windows include the entire final minute and explicit timezone, no catch-up', () => {
  const at = (h: number) => Date.UTC(2026, 11, 14, h)
  for (const [start, end, window] of [
    [1, 5, 'night'],
    [6, 10, 'reserve'],
  ] as const) {
    for (const [zone, offset] of [
      ['UTC', 0],
      ['Europe/Moscow', 3],
    ] as const) {
      const slot = (t: number) => clock(t - offset * hour, zone).window
      expect(slot(at(start) - 1)).toBeUndefined()
      expect(slot(at(start))).toBe(window)
      expect(slot(at(end))).toBe(window)
      expect(slot(at(end) + 59999)).toBe(window)
      expect(slot(at(end) + 60000)).toBeUndefined()
    }
  }
  expect(clock(at(22), 'Europe/Moscow')).toEqual({ day: '2026-12-15', window: 'night' })
})
test('Moscow: 01:00 → 05:00 and 06:00 → 10:00 require four full hours, never round or catch up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assessment-edge-'))
  try {
    save(dir, 'enabled', { v: 1, enabled: true, timeZone: 'Europe/Moscow' })
    for (const endHour of [5, 10]) {
      const end = Date.UTC(2026, 11, 14, endHour - 3)
      const input = end - 4 * hour
      const s: Sample = {
        identity: 'codex-one',
        runtime: 'codex',
        personality: 'one',
        cwd: dir,
        wokeAt: input,
        sessionId: 'native',
        sessionStart: input,
        terminal: input + 1,
        work: input,
        idleFrom: input,
        tokens: 100000,
      }
      const allowed = (now: number, last = input) => {
        heartbeats(dir, now, last, { one: last })
        return !!eligible(dir, s, false, now)
      }
      expect(allowed(end - 1)).toBe(false)
      expect(allowed(end)).toBe(true)
      expect(allowed(end, input + 1)).toBe(false)
      expect(allowed(end + 59999, input + 59999)).toBe(true)
      expect(allowed(end + 60000)).toBe(false)
      expect(allowed(end + 60000, input + 60000)).toBe(false)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('fail closed, exact thresholds, clock from actual submission, session-scoped refusal across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assessment-policy-'))
  try {
    const now = Date.UTC(2026, 11, 14, 2)
    const s: Sample = {
      identity: 'codex-one',
      runtime: 'codex',
      personality: 'one',
      cwd: dir,
      wokeAt: now - hour,
      sessionId: 'session-a',
      sessionStart: now - 25 * hour,
      terminal: now - hour,
      work: now - 24 * hour,
      idleFrom: now - hour,
      tokens: 100000,
    }
    expect(enabled(dir)).toBeUndefined()
    save(dir, 'enabled', { v: 1, enabled: true, timeZone: 'UTC' })
    expect(eligible(dir, s, false, now)).toBeUndefined()
    heartbeats(dir, now)
    expect(eligible(dir, s, false, now)?.source).toBe('night')
    for (const tokens of [0, 99999, NaN, 250001]) expect(eligible(dir, { ...s, tokens }, false, now)).toBeUndefined()
    expect(eligible(dir, { ...s, tokens: 250000 }, true, now)?.source).toBe('night')
    expect(eligible(dir, { ...s, work: s.work - 1 }, false, now)).toBeUndefined()
    save(dir, 'last-offer', now - 299999)
    expect(eligible(dir, s, false, now)).toBeUndefined()
    save(dir, 'last-offer', now - 300000)
    expect(eligible(dir, s, false, now)?.source).toBe('night')
    heartbeats(dir, now, now - 4 * hour + 1, { one: now - 4 * hour + 1 })
    expect(eligible(dir, s, false, now)).toBeUndefined()
    const big = { ...s, tokens: 250001, work: 0 }
    expect(eligible(dir, big, true, now)?.source).toBe('before-sleep')
    save(dir, decisionKey(s), { source: 'night', status: 'keep', owner: 0, at: now, day: '2026-12-14' })
    const am = now + 5 * hour
    heartbeats(dir, am, now, { two: now })
    expect(eligible(dir, big, true, am)).toBeUndefined()
    expect(eligible(dir, { ...s, work: now }, false, am)).toBeUndefined()
    expect(eligible(dir, { ...big, sessionId: 'b' }, true, am)).toBeDefined()
    heartbeats(dir, am, now, { one: now })
    expect(eligible(dir, big, true, am)).toBeDefined()
    expect(eligible(dir, { ...s, work: now }, false, am)?.source).toBe('night')
    save(dir, 'refreshed/' + s.identity, now)
    expect(eligible(dir, { ...s, work: now }, false, am)).toBeUndefined()
    expect(eligible(dir, big, true, am + 45001)).toBeUndefined()
    drop(dir, 'ingress/web')
    expect(eligible(dir, big, true, am)).toBeUndefined()
    save(dir, 'enabled', { v: 1, enabled: true, timeZone: 'not-a-zone' })
    expect(enabled(dir)).toBeUndefined()
    drop(dir, 'enabled')
    noteNatural(dir, 'one')
    expect(read(dir, 'natural/one')).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('per-peer clock: gap before/across threshold, restart, delayed ingress and independent loss guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assessment-history-'))
  try {
    save(dir, 'enabled', { v: 1, enabled: true, timeZone: 'UTC' })
    const edge = Date.UTC(2026, 11, 14, 2)
    const input = edge - 4 * hour
    const s: Sample = {
      identity: 'codex-one', runtime: 'codex', personality: 'one', cwd: dir,
      wokeAt: input, sessionId: 'native', sessionStart: input, terminal: input + 1,
      work: input, idleFrom: input, tokens: 250000,
    }
    const beat = (now: number, web: number, tg: number, gap = false) => {
      for (const [source, one] of [['web', web], ['telegram', tg]] as const) {
        save(dir, 'ingress/' + source, {
          v: 1, source, updatedMs: now, healthySinceMs: gap && source === 'telegram' ? 0 : now,
          lastUserMs: now, byPeer: one ? { one, two: now } : { two: now },
        })
      }
      observeHistory(dir, now)
    }
    const allows = (now: number) => !!eligible(dir, s, false, now)
    beat(edge - 10000, input - 1, input)
    beat(edge - 9000, input - 1, 0, true)
    beat(edge - 1, input - 1, input)
    expect(allows(edge - 1)).toBe(false)
    beat(edge, input - 1, 0, true)
    expect(allows(edge)).toBe(false)
    expect(read(dir, 'history/telegram')).toMatchObject({ one: { max: input } })
    save(dir, 'natural/two', edge)
    beat(edge + 1, input - 1, input)
    expect(allows(edge + 1)).toBe(true)
    expect(allows(edge + 45002)).toBe(false)
    beat(edge + 45003, input - 1, input)
    expect(allows(edge + 45003)).toBe(true)
    const lost = edge + 60000
    beat(lost, 0, input)
    expect(allows(lost)).toBe(false)
    // A third peer has no observed human input and no history regression.
    expect(eligible(dir, { ...s, personality: 'three', identity: 'codex-three' }, false, lost)).toBeDefined()
    expect(eligible(dir, { ...s, tokens: 250001 }, true, lost)?.source).toBe('before-sleep')
    beat(lost + 1, input - 1, input)
    expect(allows(lost + 1)).toBe(true)
    const loss = lost + 2
    beat(loss, input - 2, input)
    beat(loss + 4 * hour - 1, input - 2, input)
    expect(allows(loss + 4 * hour - 1)).toBe(false)
    const reserve = loss + 4 * hour
    beat(reserve, input - 2, input)
    expect(allows(reserve)).toBe(true)
    expect(read(dir, 'history/web')).toMatchObject({ one: { max: input - 1, lostAt: loss } })
    save(dir, 'natural/one', reserve - 4 * hour + 1)
    expect(allows(reserve)).toBe(false)
    expect(allows(reserve + 1)).toBe(true)
    beat(reserve + 2, input - 2, reserve + 2)
    expect(allows(reserve + 2)).toBe(false)
    beat(reserve + 3, reserve + 3, input)
    expect(allows(reserve + 3)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Real supervisor/PTY and lifecycle; a byte reader, not a model or runtime API.
const reader = String.raw`
import {mkdirSync,writeFileSync,appendFileSync,existsSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
const root=process.env.HOME, cwd=realpathSync('.')
const id='11111111-1111-4111-8111-111111111111'
const dir=join(root,'.claude/projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
mkdirSync(dir,{recursive:true})
mkdirSync(join(root,'.claude/sessions'),{recursive:true})
const file=join(dir,id+'.jsonl')
const state=(status)=>writeFileSync(join(root,'.claude/sessions',process.pid+'.json'),JSON.stringify({
  pid:process.pid,cwd,sessionId:id,status,statusUpdatedAt:Date.now()}))
const event=(type,message,delta=0)=>appendFileSync(file,JSON.stringify({type,message,timestamp:new Date(Date.now()+delta).toISOString()})+'\n')
const end=(delta)=>event('assistant',{role:'assistant',content:'done',model:'fixture',stop_reason:'end_turn',
  usage:{input_tokens:Number(process.env.MEASURE),output_tokens:1}},delta)
if(!existsSync(file)){event('user',{content:'REAL'},-15000); end(-14000)}
state(existsSync(join(root,'pending'))?'busy':'idle')
writeFileSync(join(root,'pid'),String(process.pid))
appendFileSync(join(root,'argv'),JSON.stringify(process.argv)+'\n')
process.stdin.setRawMode(true)
process.stdout.write('❯ \r\n bypass permissions on \r\n')
let buf=''
process.stdin.on('data',chunk=>{
  buf+=chunk.toString()
  const m=/\x1b\[200~([\s\S]*?)\x1b\[201~\r/.exec(buf)
  if(!m)return
  buf=''
  state('busy')
  event('user',{role:'user',content:m[1]})
  if(process.env.HOLD==='yes') event('assistant',{role:'assistant',content:'tool',stop_reason:'tool_use'},1)
  else setTimeout(()=>{end(0);state('idle')},50)
})
`
const misses = ['claude-status', 'tokens-below-band', 'work-stale', 'work-missing', 'approval-pending', 'snapshot-write']
const codexReader = String.raw`
import {openSync,appendFileSync,existsSync} from 'node:fs'
const file=process.env.CODEX_HOME+'/sessions/rollout-lab.jsonl'
const fresh=!existsSync(file)
const fd=openSync(file,'a')
const emit=(type,payload)=>appendFileSync(fd, JSON.stringify({timestamp:new Date(),type,payload})+'\n')
if(fresh){
  emit('session_meta',{cwd:process.cwd(),id:'11111111-1111-4111-8111-111111111111'})
  emit('event_msg',{type:'user_message'})
  emit('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:Number(process.env.FOOTPRINT)}}})
  emit('event_msg',{type:'task_complete'})
}
appendFileSync(process.env.HOME+'/argv',JSON.stringify(process.argv)+'\n')
process.stdin.setRawMode(true)
process.stdout.write('› \x1b[2mAsk Codex to do anything\x1b[0m\r\n')
process.stdin.on('data',b=>appendFileSync(process.env.HOME+'/input',b))
`

const windows = ['live-night', 'sleep-night', 'live-reserve', 'sleep-reserve']
test.each([...windows, 'recover', 'persistent', 'ambiguous', 'incoming', 'replacement'])(
  'Codex sleep grace: %s',
  async (mode) => {
    const root = realpathSync(mkdtempSync('/tmp/ias-'))
    const identity = 'codex-one',
      cwd = join(root, 'peer'),
      home = join(root, 'home')
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      FOOTPRINT: windows.includes(mode) ? '103281' : '226000',
      CODEX_HOME: join(home, '.codex'),
      IAPEER_TEST_SANDBOX: '1',
      IAPEER_ROOT: join(root, 'iap'),
      IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'),
      IAPEER_SOCK_DIR: join(root, 's'),
      IAPEER_CODEX_BIN: join(root, 'reader'),
      IAPEER_READY_GATE_SECS: '4',
      IAPEER_BOOT_DEADLINE_SECS: '5',
    }
    const cfg = loadLifecycleConfig(env),
      dir = cfg.assessmentDir!
    const real = reload.fenceHost
    const fence = spyOn(reload, 'fenceHost')
    const fail = (diagnostic: reload.ReloadReply['diagnostic']) =>
      fence.mockResolvedValueOnce({
        ready: { ok: false, pending: true, diagnostic, error: 'SECRET' },
        close() {},
        assess: async () => {
          throw Error()
        },
        retire: async () => {
          throw Error()
        },
      })
    let close: (() => void) | undefined
    try {
      mkdirSync(join(env.CODEX_HOME, 'sessions'), { recursive: true })
      mkdirSync(join(cwd, '.iapeer'), { recursive: true })
      mkdirSync(env.IAPEER_ROOT)
      writeFileSync(
        join(cwd, '.iapeer/peer-profile.json'),
        JSON.stringify({ personality: 'one', default_runtime: 'codex' }),
      )
      writeFileSync(
        join(env.IAPEER_ROOT, 'peers-profiles.json'),
        JSON.stringify({
          version: 2,
          peers: [{ personality: 'one', cwd, runtime: 'codex', runtimes: ['codex'], intelligence: 'artificial' }],
        }),
      )
      writeFileSync(join(root, 'reader.mjs'), codexReader)
      writeFileSync(
        env.IAPEER_CODEX_BIN,
        '#!/bin/sh\nexec "' + process.execPath + '" "' + join(root, 'reader.mjs') + '" "$@"\n',
        { mode: 0o700 },
      )
      writeFileSync(join(home, 'input'), '')
      expect(
        (await wakeOrSpawn({ personality: 'one', task: '', suppressInitialPrompt: true }, { cfg, env })).status,
      ).toBe('READY')
      cfg.idleSecs = 0
      await Bun.sleep(1100)
      const enable = (hour: number) => {
        const d = ((new Date().getUTCHours() - hour + 36) % 24) - 12
        save(dir, 'enabled', { v: 1, enabled: true, timeZone: 'Etc/GMT' + (d >= 0 ? '+' : '') + d })
      }
      enable(13)
      heartbeats(dir, Date.now())
      close = await bridges(dir)
      save(dir, 'work/' + identity, Date.now() - 15000)
      const run = () => assessmentPass(cfg, env, () => false)
      const logs = () => readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8')
      if (windows.includes(mode)) {
        const sleeping = mode.startsWith('sleep')
        const target = mode.endsWith('night') ? 1 : 6
        // Previous local day 12:10. Skip the primary entirely in reserve cases.
        const now = Date.now()
        const work = now - now % hour - (24 + target - 12) * hour + 10 * 60000
        save(dir, 'work/' + identity, work)
        if (sleeping) {
          await run()
          expect(hasIdleReaped(cfg, identity)).toBe(true)
          await Bun.sleep(500)
        }
        cfg.idleSecs = 3600
        enable(target)
        await run()
        await Bun.sleep(300)
        await run()
        const count = readFileSync(join(home, 'input'), 'utf8').match(/iapeer assessment v1/g)?.length ?? 0
        expect(count).toBe(1)
        expect(read<Active>(dir, 'active/' + identity)).toMatchObject({ sleeping, tokens: 103281 })
        return
      }
      fail(mode === 'recover' ? 'codex-lsof-error' : 'codex-lsof-timeout')
      await run()
      expect(hasIdleReaped(cfg, identity)).toBe(false)
      expect(logs()).toContain('ev=assessment-defer')
      await withWakeLock({ ...cfg, wakeLockRetries: 0 }, identity + '.ingress', async () => {})
      if (mode === 'persistent') fail('codex-lsof-timeout')
      if (mode === 'ambiguous') fail('codex-multiple-rollouts')
      if (mode === 'replacement') {
        fence.mockImplementationOnce(async (...args) => {
          const actual = await real(...args)
          return { ...actual, ready: { ...actual.ready, hosting: 'host:other' } }
        })
        await run()
        expect(logs()).toContain('stage=asleep reason=hosting-changed')
        expect(read(dir, 'asleep/' + identity)).toBeUndefined()
        return
      }
      if (mode === 'incoming') {
        await assessmentPass(cfg, env, () => true)
        expect(hasIdleReaped(cfg, identity)).toBe(false)
        expect(read(dir, 'asleep/' + identity)).toBeUndefined()
        expect(fence).toHaveBeenCalledTimes(1)
        return
      }
      await run()
      expect(hasIdleReaped(cfg, identity)).toBe(true)
      expect(logs()).not.toContain('SECRET')
      const saved = read<Sample>(dir, 'asleep/' + identity)
      if (mode !== 'recover') {
        expect(saved).toBeUndefined()
        expect(logs()).toContain(
          'stage=asleep reason=' + (mode === 'persistent' ? 'codex-lsof-timeout' : 'codex-multiple-rollouts'),
        )
        return
      }
      expect(saved).toMatchObject({ tokens: 226000, sessionId: '11111111-1111-4111-8111-111111111111' })
      await Bun.sleep(500)
      enable(2)
      await run()
      await Bun.sleep(300)
      expect(readFileSync(join(home, 'argv'), 'utf8')).toContain('"resume","' + saved!.sessionId + '"')
      expect(read<Active>(dir, 'active/' + identity)?.source).toBe('night')
      await run()
      expect(readFileSync(join(home, 'input'), 'utf8').match(/iapeer assessment v1/g)).toHaveLength(1)
    } finally {
      fence.mockRestore()
      close?.()
      killPtyHost(identity, env)
      await Bun.sleep(350)
      rmSync(root, { recursive: true, force: true })
    }
  },
  20000,
)
for (const mode of [...misses, 'snapshot-ok', 'keep', 'park', 'night', 'delayed', 'busy', 'arrival', 'matched', 'other', 'timeout'])
  test(
    'fenced assessment ' + mode + ' without model access',
    async () => {
      const root = realpathSync(mkdtempSync('/tmp/assessment-host-'))
      const cwd = join(root, 'peer'),
        home = join(root, 'home'),
        identity = 'claude-one',
        personality = 'one'
      const cold = ['night', 'delayed', 'busy', 'matched', 'other'].includes(mode)
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        IAPEER_TEST_SANDBOX: '1',
        IAPEER_ROOT: join(root, 'iap'),
        IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'),
        IAPEER_SOCK_DIR: join(root, 's'),
        IAPEER_CLAUDE_BIN: join(root, 'reader'),
        IAPEER_READY_GATE_SECS: '4',
        IAPEER_BOOT_DEADLINE_SECS: '5',
        MEASURE: mode === 'tokens-below-band' ? '99998' : cold || misses.includes(mode) || mode === 'snapshot-ok' ? '120000' : '260000',
        HOLD: ['keep', 'night'].includes(mode) ? 'no' : 'yes',
      }
      const cfg = loadLifecycleConfig(env),
        dir = cfg.assessmentDir!
      let busy = false
      const run = () => assessmentPass(cfg, env, () => busy)
      let close: (() => void) | undefined
      const id = '11111111-1111-4111-8111-111111111111'
      const text = () => readFileSync(join(home, '.claude/projects', transcriptSlug(cwd), id + '.jsonl'), 'utf8')
      try {
        mkdirSync(home)
        if (mode === 'claude-status') writeFileSync(join(home, 'pending'), 'SECRET')
        mkdirSync(join(cwd, '.iapeer'), { recursive: true })
        mkdirSync(env.IAPEER_ROOT)
        writeFileSync(
          join(cwd, '.iapeer/peer-profile.json'),
          JSON.stringify({ personality, default_runtime: 'claude', initial_prompt: 'NEVER_SEED' }),
        )
        writeFileSync(
          join(env.IAPEER_ROOT, 'peers-profiles.json'),
          JSON.stringify({
            version: 2,
            peers: [{ personality, cwd, runtime: 'claude', runtimes: ['claude'], intelligence: 'artificial' }],
          }),
        )
        writeFileSync(join(root, 'reader.mjs'), reader)
        writeFileSync(
          env.IAPEER_CLAUDE_BIN,
          '#!/bin/sh\nexec "' + process.execPath + '" "' + join(root, 'reader.mjs') + '" "$@"\n',
          { mode: 0o700 },
        )
        expect(
          (await wakeOrSpawn({ personality, task: '', topic: 'alpha', suppressInitialPrompt: true }, { cfg, env }))
            .status,
        ).toBe('READY')
        cfg.idleSecs = 0
        await Bun.sleep(1100)
        const now = Date.now()
        const zone = (h: number) => {
          const d = ((new Date().getUTCHours() - h + 12 + 24) % 24) - 12
          return 'Etc/GMT' + (d >= 0 ? '+' : '') + d
        }
        save(dir, 'enabled', { v: 1, enabled: true, timeZone: zone(13) })
        heartbeats(dir, now)
        let probes = 0
        close = await bridges(dir, (source, h) => {
          if (source !== 'telegram' || ++probes !== 2) return h
          if (mode === 'busy') busy = true
          if (mode !== 'delayed') return h
          // A queued own message is accounted only at the final live probe.
          const next = { ...h, lastUserMs: h.updatedMs, byPeer: { ...h.byPeer, one: h.updatedMs } }
          save(dir, 'ingress/telegram', next)
          return next
        })
        save(dir, 'work/' + identity, now - 15000)
        if (misses.includes(mode) || mode === 'snapshot-ok') {
          if (mode === 'work-stale') save(dir, 'work/' + identity, now - 25 * hour)
          if (mode === 'work-missing') drop(dir, 'work/' + identity)
          if (mode === 'snapshot-write') mkdirSync(join(dir, 'asleep', identity + '.json'), { recursive: true })
          const pass = () => assessmentPass(cfg, env, () => mode === 'approval-pending' ? 'approval' : false)
          const events = () => readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8')
            .split('\n').filter(line => line.includes('ev=assessment-skip') && line.includes('stage=asleep'))
          cfg.idleSecs = 3600
          await pass()
          expect(events()).toHaveLength(0)
          cfg.idleSecs = 0
          await pass()
          expect(hasIdleReaped(cfg, identity)).toBe(true)
          expect(text()).not.toContain('iapeer assessment v1')
          if (mode === 'snapshot-ok') {
            expect(read(dir, 'asleep/' + identity)).toMatchObject({ tokens: 120001 })
            expect(events()).toHaveLength(0)
          } else {
            if (mode !== 'snapshot-write') expect(read(dir, 'asleep/' + identity)).toBeUndefined()
            expect(events()).toHaveLength(1)
            expect(events()[0]).toContain('identity=claude-one stage=asleep reason=' + mode)
            expect(events()[0]).not.toContain(root)
            expect(events()[0]).not.toContain('SECRET')
            await Bun.sleep(300)
            await pass()
            expect(events()).toHaveLength(1)
          }
          return
        }
        if (mode === 'keep') {
          const result = await makeContinuityGate(cfg, env)(identity, true, async () => {
            await run()
            return { ok: true, value: { ok: true, delivered_to: { personality, runtime: 'claude' }, woke: false, ts: new Date().toISOString() } }
          })
          expect(result.ok).toBe(true)
          await withWakeLock(cfg, identity, run)
          for (const code of ['ELOCKED', 'EIO', 'SECRET']) {
            await assessmentPass(cfg, env, () => {
              throw Object.assign(new Error('SECRET'), { name: 'SECRET', code, path: '/SECRET' })
            })
          }
          expect(text()).not.toContain('iapeer assessment v1')
          expect(read(dir, 'active/' + identity)).toBeUndefined()
          const skips = readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8')
            .split('\n').filter(line => line.includes('ev=assessment-skip'))
          expect(skips).toHaveLength(5)
          expect(skips.join('\n')).not.toContain('SECRET')
          expect(skips[0]).toContain('stage=ingress-lock reason=busy')
          expect(skips[1]).toContain('stage=wake-lock reason=busy')
          expect(skips[2]).toContain('stage=live reason=error error=ELOCKED')
          expect(skips[3]).toContain('stage=live reason=error error=EIO')
          expect(skips[4]).toContain('stage=live reason=error error=unexpected')
        }
        await run()
        if (cold) {
          expect(hasIdleReaped(cfg, identity)).toBe(true)
          await Bun.sleep(500)
          save(dir, 'enabled', { v: 1, enabled: true, timeZone: zone(2) })
          const restart = Date.now()
          heartbeats(dir, restart, restart, { one: now - 4 * hour, two: restart })
          for (const source of ['web', 'telegram']) {
            const key = 'ingress/' + source
            save(dir, key, { ...read<object>(dir, key), healthySinceMs: restart })
          }
          save(dir, 'natural/two', restart)
          if (mode === 'night') {
            // First exact resume has no native idle proof. Next tick restores
            // sleep without a submission; only after cooldown can we retry.
            const flag = join(home, 'pending')
            writeFileSync(flag, '')
            await run()
            const preview = read<Active>(dir, 'active/' + identity)!
            expect(preview.sleeping).toBe(true)
            expect(preview.submitted).toBeUndefined()
            expect(read(dir, decisionKey(preview))).toBeUndefined()
            const pid = readFileSync(join(home, 'pid'), 'utf8')
            const native = join(home, '.claude/sessions', pid + '.json')
            rmSync(flag)
            writeFileSync(native, JSON.stringify({ ...JSON.parse(readFileSync(native, 'utf8')), status: 'idle' }))
            await run()
            expect(hostSessionToken(identity, env)).toBeNull()
            expect(read(dir, 'active/' + identity)).toBeUndefined()
            await run()
            expect(readFileSync(join(home, 'argv'), 'utf8').match(/--resume/g)).toHaveLength(1)
            expect(text()).not.toContain('iapeer assessment v1')
            expect(readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8'))
              .toContain('assessment=' + preview.id + ' stage=resume-check reason=fence-pending')
            save(dir, 'wake-attempt/' + identity, Date.now() - 300001)
          }
          await run()
          if (mode === 'night') {
            const events = readFileSync(join(cfg.eventLogDir, 'lifecycle.log'), 'utf8')
            expect(events.match(/ev=wake .*cause=attach source=assessment/g)).toHaveLength(2)
          }
          expect(readFileSync(join(home, 'argv'), 'utf8')).toContain('"--resume","' + id + '"')
          if (mode === 'delayed' || mode === 'busy') {
            expect(probes).toBe(2)
            expect(text()).not.toContain('iapeer assessment v1')
            expect(read(dir, 'active/' + identity)).toBeUndefined()
            expect(hasIdleReaped(cfg, identity)).toBe(true)
            return
          }
        }
        await Bun.sleep(250)
        const a = read<Active>(dir, 'active/' + identity)
        expect(a?.source).toBe(cold ? 'night' : 'before-sleep')
        expect(text().match(/iapeer assessment v1/g)).toHaveLength(1)
        expect(text()).not.toContain('NEVER_SEED')
        expect(readTopics(cfg, identity)).toEqual(['alpha'])
        if (mode === 'arrival' || mode === 'matched' || mode === 'other') {
          const old = hostSessionToken(identity, env)!
          const arrival = Date.now()
          heartbeats(dir, arrival, arrival, { one: arrival })
          expect((await beginContinuity(cfg, env, { identity, hosting: old }, () => false)).ok).toBe(false)
          expect(hostSessionToken(identity, env)).toBe(old)
          expect(await beforeAssessmentIngress(cfg, env, identity, mode === 'matched' ? 'alpha' : 'other')).toBe(true)
          expect(read(dir, 'active/' + identity)).toBeUndefined()
          expect(readTopics(cfg, identity)).toEqual(['alpha'])
          expect(hasIdleReaped(cfg, identity)).toBe(mode === 'other')
          if (mode !== 'other') expect(hostSessionToken(identity, env)).toBe(old)
          else expect(hostSessionToken(identity, env)).toBeNull()
          return
        }
        if (mode === 'timeout') {
          save(dir, 'active/' + identity, { ...a, expiresMs: Date.now() - 1 })
          await run()
          expect(read(dir, decisionKey(a!))).toMatchObject({ status: 'unknown' })
          expect(readContinuity(cfg, identity)).toBeUndefined()
          return
        }
        if (mode === 'park') {
          const r = await beginContinuity(cfg, env, { identity, hosting: hostSessionToken(identity, env)! }, () => false)
          expect(r).toMatchObject({ ok: true })
          await processContinuities(cfg, env)
          expect(readContinuity(cfg, identity)?.phase).toBe('parked')
        }
        await run()
        expect(read(dir, 'active/' + identity)).toBeUndefined()
        expect(read(dir, decisionKey(a!))).toMatchObject({ status: mode === 'park' ? 'refresh' : 'keep' })
        expect(text().match(/iapeer assessment v1/g)).toHaveLength(1)
        if (mode !== 'park') expect(hasIdleReaped(cfg, identity)).toBe(true)
      } finally {
        close?.()
        killPtyHost(identity, env)
        await Bun.sleep(350)
        rmSync(root, { recursive: true, force: true })
      }
    },
    30000,
  )

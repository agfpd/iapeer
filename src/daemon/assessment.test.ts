import { createServer } from 'node:net'
import { test, expect } from 'bun:test'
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
  read,
  save,
  type Sample,
  type Active,
} from '../lifecycle/assessment.ts'
import { loadLifecycleConfig, readTopics, wakeOrSpawn, hasIdleReaped } from '../lifecycle/index.ts'
import { killPtyHost, hostSessionToken } from '../launch/ptyHost.ts'
import { assessmentPass, beforeAssessmentIngress } from './assessment.ts'
import { transcriptSlug } from '../launch/adapters/claude.ts'
import { beginContinuity, processContinuities } from './continuity.ts'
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
        heartbeats(dir, now, last)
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
      sessionStart: now - 15 * hour,
      terminal: now - hour,
      work: now - 12 * hour,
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
    heartbeats(dir, now, now - 4 * hour + 1)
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
state('idle')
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
for (const mode of ['keep', 'park', 'night', 'arrival', 'matched', 'other', 'timeout'])
  test(
    'fenced assessment ' + mode + ' without model access',
    async () => {
      const root = realpathSync(mkdtempSync('/tmp/assessment-host-'))
      const cwd = join(root, 'peer'),
        home = join(root, 'home'),
        identity = 'claude-one',
        personality = 'one'
      const cold = ['night', 'matched', 'other'].includes(mode)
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
        MEASURE: cold ? '120000' : '260000',
        HOLD: ['keep', 'night'].includes(mode) ? 'no' : 'yes',
      }
      const cfg = loadLifecycleConfig(env),
        dir = cfg.assessmentDir!
      const run = () => assessmentPass(cfg, env, () => false)
      let close: (() => void) | undefined
      const id = '11111111-1111-4111-8111-111111111111'
      const text = () => readFileSync(join(home, '.claude/projects', transcriptSlug(cwd), id + '.jsonl'), 'utf8')
      try {
        mkdirSync(home)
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
        close = await bridges(dir)
        save(dir, 'work/' + identity, now - 15000)
        await run()
        if (cold) {
          expect(hasIdleReaped(cfg, identity)).toBe(true)
          await Bun.sleep(500)
          save(dir, 'enabled', { v: 1, enabled: true, timeZone: zone(2) })
          await run()
          expect(readFileSync(join(home, 'argv'), 'utf8')).toContain('"--resume","' + id + '"')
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

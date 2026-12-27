import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
// Disabled by absence. Only time, route and native generation evidence here;
// no messages, transcripts, handoffs or durable queue of model prompts.
import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { isValidName } from '../core/constants.ts'
import { writeFileAtomic } from '../storage/index.ts'
import type { LifecycleConfig, SessionState } from './index.ts'
import type { OpencodeInputRef } from '../opencode/control.ts'

export const hour = 3600000
export const workLookbackMs = 24 * hour
export type Source = 'night' | 'before-sleep'
export type Config = { v: 1; enabled: true; timeZone?: string }
export interface Sample extends SessionState {
  sessionId: string
  sessionStart: number
  tokens: number
  terminal: number
  work: number
  idleFrom: number
}
export interface Active extends Sample {
  v: 1
  id: string
  atMs: number
  expiresMs: number
  source: Source
  sleeping: boolean
  owner: number
  hosting?: string
  submitted?: number
  seq?: number
  file?: string
  codexAssessment?: { generation: string; epoch: string; offset: number }
  supervisorRunDir?: string
  opencodeInput?: OpencodeInputRef
}
export interface Decision {
  at: number
  owner: number
  day: string
  source: Source
  status: 'pending' | 'keep' | 'unknown' | 'interrupted' | 'refresh'
}
export function read<T>(dir: string, key: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return
  }
}
export function save(dir: string, key: string, value: unknown) {
  writeFileAtomic(join(dir, key + '.json'), JSON.stringify(value) + '\n')
}
export function drop(dir: string, key: string) {
  try {
    unlinkSync(join(dir, key + '.json'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
export function keys(dir: string, kind: string) {
  try {
    return readdirSync(join(dir, kind))
      .filter((x) => /^[a-z][a-z0-9-]*\.json$/.test(x))
      .map((x) => x.slice(0, -5))
      .sort()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return []
  }
}
export function enabled(dir?: string): Config | undefined {
  if (!dir) return
  try {
    const c = read<Config>(dir, 'enabled')
    if (c?.v !== 1 || c.enabled !== true || (c.timeZone !== undefined && typeof c.timeZone !== 'string')) return
    clock(Date.now(), c.timeZone)
    return c
  } catch {
    return
  }
}
export function clock(now: number, timeZone?: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const get = (k: string) => parts.find((x) => x.type === k)!.value
  // Only the local slot is minute-granular. Quiet time and spacing use
  // elapsed milliseconds, including the seconds of the last real input.
  const minute = Number(get('hour')) * 60 + Number(get('minute'))
  return {
    day: [get('year'), get('month'), get('day')].join('-'),
    window: minute >= 60 && minute <= 300 ? 'night' : minute >= 360 && minute <= 600 ? 'reserve' : undefined,
  }
}
export type DispatchSlot = { atMs: number; timeZone?: string }
export function sameSlot(slot: DispatchSlot, now: number): boolean {
  if (!Number.isSafeInteger(slot.atMs) || slot.atMs > now) return false
  const planned = clock(slot.atMs, slot.timeZone)
  const actual = clock(now, slot.timeZone)
  return !!planned.window && planned.day === actual.day && planned.window === actual.window
}
export function decisionKey(s: Sample) {
  return (
    'decisions/' +
    createHash('sha256')
      .update(JSON.stringify([s.identity, s.cwd, s.sessionId]))
      .digest('hex')
  )
}
interface Heartbeat {
  v: number
  source: string
  updatedMs: number
  healthySinceMs: number
  lastUserMs: number
  byPeer: Record<string, number>
}
const sources = ['web', 'telegram']
function validHeartbeat(h: Heartbeat | undefined, source: string, now: number): h is Heartbeat {
  const valid = (t: number) => Number.isSafeInteger(t) && t >= 0 && t <= now
  return !!h && h.v === 1 && h.source === source &&
    valid(h.updatedMs) && now - h.updatedMs <= 45000 &&
    valid(h.healthySinceMs) && h.healthySinceMs > 0 && h.healthySinceMs <= h.updatedMs &&
    valid(h.lastUserMs) && h.lastUserMs <= h.updatedMs &&
    !!h.byPeer && typeof h.byPeer === 'object' && !Array.isArray(h.byPeer) &&
    Object.values(h.byPeer).every((t) => valid(t) && t <= h.lastUserMs)
}

// Only the daemon writes these files, synchronously. A loss is not a user
// input: never feed its timestamp into session decisions or continuity.
type History = Record<string, { max: number; lostAt?: number }>
function remember(dir: string, h: Heartbeat, now: number) {
  const key = 'history/' + h.source
  const old = read<History>(dir, key)
  if (old !== undefined && (!old || typeof old !== 'object' || Array.isArray(old))) throw Error('invalid history')
  const history: History = Object.assign(Object.create(null), old)
  let changed = false
  for (const peer of new Set([...Object.keys(history), ...Object.keys(h.byPeer)])) {
    if (!isValidName(peer)) continue
    const prior = history[peer]
    const value = Object.hasOwn(h.byPeer, peer) ? h.byPeer[peer]! : 0
    if (prior !== undefined && (
      !prior || !Number.isSafeInteger(prior.max) || prior.max <= 0 || prior.max > now ||
      (prior.lostAt !== undefined &&
        (!Number.isSafeInteger(prior.lostAt) || prior.lostAt < prior.max || prior.lostAt > now))
    ))
      throw Error('invalid history entry')
    if (value > (prior?.max ?? 0) || (prior?.lostAt && value === prior.max)) {
      history[peer] = { max: value }
      changed = true
    } else if (prior && value < prior.max && !prior.lostAt) {
      prior.lostAt = now
      changed = true
    }
  }
  if (changed) save(dir, key, history)
  return history
}

// Observe healthy sources independently even outside the windows and when
// no session qualifies. A broken ledger must not prevent ordinary idle reap.
export function observeHistory(dir: string, now: number) {
  for (const source of sources) {
    try {
      const h = read<Heartbeat>(dir, 'ingress/' + source)
      if (validHeartbeat(h, source, now)) remember(dir, h, now)
    } catch { /* scheduled evidence fails closed on the same error */ }
  }
}

// Read each file once. Compare nonce replies against those same snapshots,
// not a later read that could have changed during validation.
export function evidence(dir: string, personality: string, now: number, live?: Map<string, Heartbeat>, purpose?: Source) {
  let owner = 0
  let lostAt = 0
  for (const source of sources) {
    const h = read<Heartbeat>(dir, 'ingress/' + source)
    if (!validHeartbeat(h, source, now)) return
    if (live) {
      const reply = live.get(source)
      if (!validHeartbeat(reply, source, now) || reply.healthySinceMs !== h.healthySinceMs ||
          reply.lastUserMs !== h.lastUserMs || reply.byPeer[personality] !== h.byPeer[personality]) return
    }
    if (Object.hasOwn(h.byPeer, personality)) owner = Math.max(owner, h.byPeer[personality]!)
    if (purpose === 'night') {
      try {
        const entry = remember(dir, h, now)[personality]
        if (entry) {
          owner = Math.max(owner, entry.max)
          lostAt = Math.max(lostAt, entry.lostAt ?? 0)
        }
      } catch {
        return
      }
    }
  }
  if (!isValidName(personality)) return
  for (const kind of ['natural', 'natural-fallback']) {
    const stamp = read<number>(dir, kind + '/' + personality)
    if (stamp === undefined) continue
    if (!Number.isSafeInteger(stamp) || stamp <= 0 || stamp > now) return
    owner = Math.max(owner, stamp)
  }
  if (purpose === 'night' && now - Math.max(owner, lostAt) < 4 * hour) return
  return { owner }
}
export function eligible(dir: string, s: Sample, due: boolean, now: number) {
  const cfg = enabled(dir)
  if (
    !cfg ||
    !s.sessionId ||
    ![s.sessionStart, s.terminal, s.idleFrom].every((t) => Number.isSafeInteger(t) && t > 0 && t <= now) ||
    s.terminal < s.sessionStart ||
    !Number.isSafeInteger(s.tokens) ||
    s.tokens < 100000
  )
    return
  const source: Source = s.tokens > 250000 ? 'before-sleep' : 'night'
  if (source === 'before-sleep' && !due) return
  const { day, window } = clock(now, cfg.timeZone)
  const times = evidence(dir, s.personality, now, undefined, source)
  if (!times) return
  const prior = read<Decision>(dir, decisionKey(s))
  if (
    prior &&
    (!Number.isSafeInteger(prior.owner) ||
      prior.owner < 0 ||
      !Number.isSafeInteger(prior.at) ||
      !['pending', 'keep', 'unknown', 'interrupted', 'refresh'].includes(prior.status))
  )
    return
  if (prior && times.owner <= prior.owner) {
    if (['keep', 'refresh', 'pending'].includes(prior.status)) return
    // At most one fallback after an inconclusive primary window. A service
    // turn cannot promote its own token growth into a before-sleep offer.
    const fallback =
      source === 'night' &&
      prior.source === 'night' &&
      prior.status === 'unknown' &&
      window === 'reserve' &&
      clock(prior.at, cfg.timeZone).window === 'night'
    if (prior.day === day && !fallback) return
    if (s.work <= prior.at && !(prior.day === day && fallback)) return
  }
  if (source === 'night') {
    const sent = read<number>(dir, 'last-offer') ?? 0
    if (
      !Number.isSafeInteger(sent) ||
      !window ||
      !Number.isSafeInteger(s.work) ||
      s.work <= 0 ||
      s.work > now ||
      now - s.work > workLookbackMs ||
      now - sent < 300000
    )
      return
    const refresh = read<number>(dir, 'refreshed/' + s.identity)
    if (window === 'reserve' && refresh && clock(refresh, cfg.timeZone).day === day) return
  }
  return { source, day, owner: times.owner }
}
export function activeFor(cfg: LifecycleConfig, identity: string) {
  const dir = cfg.assessmentDir
  if (!dir || !enabled(dir)) return
  return read<Active>(dir, 'active/' + identity)
}
export function noteNatural(dir: string, personality: string) {
  if (!enabled(dir) || !isValidName(personality)) return
  const at = Date.now()
  try {
    save(dir, 'natural/' + personality, at)
  } catch {
    // A global "unknown" fallback loses the target under a per-peer clock.
    try {
      save(dir, 'natural-fallback/' + personality, at)
    } catch {
      /* mandatory live bridge proof still applies */
    }
  }
}
export function prompt(a: Active) {
  return (
    '[iapeer assessment v1 id=' +
    a.id +
    ']\n' +
    'Служебное предложение, не поручение. Контекст: ' +
    a.tokens +
    ' токенов. Простой: ' +
    Math.floor((a.atMs - a.idleFrom) / 1000) +
    ' с. Оцени, полезно ли обновить сессию без потери смысла. ' +
    'Если полезно, важное сохранено и нет нового входа — iapeer self-fresh --on-next-input. ' +
    'Иначе оставь контекст: заверши ход без служебных сообщений. ' +
    'На поступивший рабочий вход ответь по существу здесь или продолжи его через iapeer self-fresh --message с разовой запиской. ' +
    'Не сообщай об оценке или смене сессии собеседникам.'
  )
}

// A fresh file alone cannot prove that the *next* ingress write did not
// fail. Require a nonce-bound read of each writer's in-memory state as well.
// No HTTP fallback; one bounded line, one connection, one absolute deadline.
function challenge(dir: string, source: string): Promise<Heartbeat | undefined> {
  const path = join(dir, source + '.sock')
  const stat = lstatSync(path)
  if (
    !stat.isSocket() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.uid !== process.getuid?.() ||
    Buffer.byteLength(path) >= 104
  )
    return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const nonce = randomUUID(),
      start = Date.now()
    const socket = connect(path)
    let text = ''
    const timer = setTimeout(() => done(), 1000)
    function done(value?: Heartbeat) {
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, nonce }) + '\n'))
    socket.once('error', () => done()).once('close', () => done())
    socket.setEncoding('utf8').on('data', (chunk) => {
      text += chunk
      if (text.length > 65536) return done()
      if (!text.includes('\n')) return
      try {
        const h = JSON.parse(text)
        if (
          !text.endsWith('\n') ||
          text.indexOf('\n') !== text.length - 1 ||
          h.nonce !== nonce ||
          h.updatedMs < start ||
          Date.now() - start > 1000
        )
          return done()
        done(h)
      } catch {
        done()
      }
    })
  })
}

export async function confirmedEvidence(dir: string, personality: string, purpose?: Source) {
  try {
    const [web, telegram] = await Promise.all([challenge(dir, 'web'), challenge(dir, 'telegram')])
    if (!web || !telegram || !enabled(dir)) return
    const now = Date.now()
    return evidence(
      dir,
      personality,
      now,
      new Map([
        ['web', web],
        ['telegram', telegram],
      ]),
      purpose,
    )
  } catch {
    return
  }
}

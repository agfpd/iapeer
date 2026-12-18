import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { SignatureRunner } from '../install/signature.ts'
import { iapeerBinPath } from '../install/index.ts'
import { readPeersIndex } from '../registry/index.ts'
import { peerLogsDir, resolveGlobalRoot } from '../storage/index.ts'
import { pidStartToken } from '../supervisor/paths.ts'
import { runtimeManifestPath } from './index.ts'
import { ABI, BIN, digest, manifest, replace, requireCheck, stage, verify, type Request } from './acceptedArtifact.ts'
import { current, locked, openDecision } from './acceptedLock.ts'
import { launchdDriver, type Driver, type Peer, type Endpoint } from './acceptedPeers.ts'

type State = 'applying' | 'pending' | 'committed' | 'rolling-back' | 'rolled-back'
type RecordV1 = Request & {
  state: State
  bin: string
  oldManifest: string
  newManifest: string
  after: string
  peers: Peer[]
  schema: string
  inventory: string
  sha256: string
  detail?: string
}
export type Fixture = { archive?: string; driver: Driver; signature: SignatureRunner; afterInstall?: () => void }
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const message = (e: unknown) => (e instanceof Error ? e.message : 'activation error')
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function request(args: string[]) {
  requireCheck(args[0] === 'telegram' && args.length % 2 === 1, 'expected telegram and flag/value pairs')
  const flags = new Map<string, string>()
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i]!
    requireCheck(!flags.has(key), 'duplicate flag')
    flags.set(key, args[i + 1]!)
  }
  const take = (key: string) => {
    const value = flags.get('--' + key)
    flags.delete('--' + key)
    return value ?? ''
  }
  const operation = take('accepted'),
    action = take('action') || 'apply'
  requireCheck(
    uuid.test(operation) && ['apply', 'status', 'commit', 'rollback'].includes(action),
    'invalid action or operation',
  )
  let input: Request | undefined
  if (action === 'apply') {
    const from = take('from-version'),
      to = take('expected-version'),
      integrity = take('integrity'),
      before = take('from-sha256')
    const patch = (v: string) => (/^0\.31\.[1-9][0-9]{1,6}$/.test(v) ? Number(v.split('.')[2]) : 0)
    requireCheck(patch(from) >= 21 && patch(to) > patch(from) && take('compatibility') === ABI, 'incompatible update')
    requireCheck(
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) && /^[a-f0-9]{64}$/.test(before),
      'invalid acceptance hashes',
    )
    input = { operation, from, to, integrity, before }
  }
  requireCheck(flags.size === 0, 'unknown flags')
  return { operation, action, input }
}

function queueIdentity(root: string, endpoints: Endpoint[]) {
  function check(file: string, sql: string) {
    const db = new Database(file, { readonly: true })
    try {
      db.exec('PRAGMA busy_timeout=3000; BEGIN')
      requireCheck((db.query('PRAGMA user_version').get() as any).user_version === 2, 'not a v2 store')
      const rows = db.query(sql).all() as { id: string; blocked: string | null }[]
      requireCheck(rows.length === 1 && uuid.test(rows[0]!.id) && rows[0]!.blocked === null, 'invalid or blocked store')
      return { id: rows[0]!.id, schema: db.query('SELECT name,sql FROM sqlite_master ORDER BY name').all() }
    } finally {
      db.close()
    }
  }
  const core = check(
    join(root, 'state/lifecycle/submission-v1/queue.sqlite'),
    'SELECT storeId AS id,NULL AS blocked FROM ledger',
  )
  const queues = endpoints.map((p) => {
    const q = check(
      join(root, 'state/telegram', p.personality, 'submissions/queue.sqlite'),
      'SELECT store AS id,blocked FROM control',
    )
    requireCheck(q.id === core.id, 'queue binding mismatch')
    return q
  })
  return hash([core, queues])
}

function execute(args: string[], env: NodeJS.ProcessEnv, test?: Fixture) {
  const { operation, action, input } = request(args)
  return locked(env, (db, dir) => {
    let op = current(db) as RecordV1
    const same = op?.operation === operation
    function result(failed = false) {
      const { state, from, to, sha256, detail, peers } = op
      return {
        code: failed ? 1 : 0,
        body: {
          operation,
          state,
          from,
          to,
          sha256,
          detail,
          peers: peers.map(({ personality, cwd, log, pid, startedAt }) => ({ personality, cwd, log, pid, startedAt })),
        },
      }
    }
    if (!same && !input) return { code: 1, body: { operation, state: 'unknown' } }
    if (same && input)
      requireCheck(
        Object.entries(input).every(([k, v]) => op[k as keyof Request] === v),
        'operation reuse',
      )
    if (same && (action === 'status' || !openDecision(db))) {
      if (action === 'rollback') requireCheck(op.state === 'rolled-back', 'commit already final')
      if (action === 'commit') requireCheck(op.state === 'committed', 'rollback already final')
      return result(action === 'apply' && op.state !== 'committed')
    }
    if (!same) {
      requireCheck(!openDecision(db), 'prior decision unfinished')
      requireCheck(!db.query('SELECT 1 FROM seen WHERE id=?').get(operation), 'superseded operation')
    }
    const root = resolveGlobalRoot(env),
      bin = join(iapeerBinPath(env), '..', BIN)
    const path = runtimeManifestPath('telegram', { env })
    const backup = join(dir, 'saved-bin'),
      saved = join(dir, 'saved-manifest')
    const driver = test?.driver ?? launchdDriver(env, bin)
    function inventory() {
      const endpoints = readPeersIndex({ env })
        .peers.filter((p) => p.runtime === 'telegram' || p.runtimes.includes('telegram'))
        .map(({ personality, cwd }) => ({
          personality,
          cwd,
          log: join(peerLogsDir(personality, { env }), 'telegram-' + personality + '.log'),
        }))
        .sort((a, b) => a.personality.localeCompare(b.personality))
      requireCheck(endpoints.length && endpoints.every((p) => isAbsolute(p.cwd)), 'no Telegram inventory')
      return endpoints.map((p) => ({ ...p, binding: driver.binding(p) }))
    }
    function running(p: Endpoint) {
      const pid = driver.pid(p)
      if (!pid) return
      const token = pidStartToken(pid)
      requireCheck(token, 'unverifiable runtime pid')
      return { pid, token }
    }
    function compatible() {
      const now = inventory()
      requireCheck(op.bin === bin && hash(now) === op.inventory, 'launcher or endpoint binding changed')
      requireCheck(queueIdentity(root, now) === op.schema, 'schema changed; no automatic rollback')
      for (const p of now)
        if (!op.peers.some((a) => a.personality === p.personality))
          requireCheck(!running(p), 'previously inactive endpoint started')
    }
    function validate(next: boolean) {
      compatible()
      requireCheck(
        digest(bin) === (next ? op.after : op.before) && digest(path) === (next ? op.newManifest : op.oldManifest),
        'installation changed',
      )
      verify(bin, env, test?.signature)
      for (const p of op.peers) {
        const actual = running(p)
        requireCheck(actual && actual.pid === p.pid && actual.token === p.token, 'runtime generation changed')
      }
    }
    function save(state: State) {
      db.run('INSERT OR REPLACE INTO current VALUES(1,?)', [JSON.stringify({ ...op, state })])
      op.state = state
    }
    function cleanup() {
      for (const f of [backup, saved])
        try {
          rmSync(f, { force: true })
        } catch {
          /* bounded; overwritten on next transaction */
        }
    }
    function start() {
      for (const p of op.peers) {
        p.startedAt = Date.now()
        driver.start(p)
        const now = running(p)
        requireCheck(now && (now.pid !== p.pid || now.token !== p.token), 'replacement did not start')
        Object.assign(p, now)
      }
    }
    function rollback() {
      compatible()
      const installed = digest(bin),
        stamp = digest(path)
      requireCheck(
        [op.before, op.after].includes(installed) && [op.oldManifest, op.newManifest].includes(stamp),
        'foreign installation; rollback refused',
      )
      requireCheck(digest(backup) === op.before && digest(saved) === op.oldManifest, 'saved pair changed')
      verify(backup, env, test?.signature)
      if (op.state === 'pending') {
        requireCheck(installed === op.after && stamp === op.newManifest, 'stale rollback target')
        for (const peer of op.peers) {
          const active = running(peer)
          requireCheck(
            !active || (active.pid === peer.pid && active.token === peer.token),
            'foreign live generation; reconcile manually',
          )
        }
      }
      save('rolling-back')
      for (const p of op.peers) driver.stop(p)
      compatible()
      requireCheck(digest(bin) === installed && digest(path) === stamp, 'rollback target changed')
      replace(backup, bin, op.before, true)
      replace(saved, path, op.oldManifest, false)
      verify(bin, env, test?.signature)
      start()
      validate(false)
      op.sha256 = op.before
      save('rolled-back')
      cleanup()
    }
    if (same) {
      try {
        if (action === 'rollback') rollback()
        else {
          requireCheck(op.state === 'pending', 'interrupted; request rollback')
          validate(true)
          if (action === 'commit') {
            save('committed')
            cleanup()
          }
        }
        return result()
      } catch (e) {
        return { code: 1, body: { operation, state: 'recovery-required', detail: message(e) } }
      }
    }
    const req = input!
    requireCheck(digest(bin) === req.before, 'baseline digest mismatch')
    const prior = manifest(path, bin, req.from)
    requireCheck(
      (req.from === '0.31.21' && prior.iapeerCompatibility === undefined) || prior.iapeerCompatibility === ABI,
      'unconfirmed baseline ABI',
    )
    verify(bin, env, test?.signature)
    const oldManifest = digest(path)
    const all = inventory()
    const schema = queueIdentity(root, all)
    const peers: Peer[] = []
    for (const p of all) {
      const info = running(p)
      if (info) peers.push({ ...p, ...info, startedAt: 0 })
    }
    requireCheck(peers.length, 'no running endpoint to verify')
    // An orphaned build after SIGKILL must never write into a later attempt.
    const tmp = mkdtempSync(join(dir, 'stage-'))
    try {
      const staged = stage(req, tmp, bin, env, test?.archive, test?.signature)
      op = {
        ...req,
        bin,
        oldManifest,
        newManifest: digest(staged.path),
        after: digest(staged.bin),
        sha256: req.before,
        schema,
        inventory: hash(all),
        peers,
        state: 'applying',
      }
      validate(false)
      replace(bin, backup, op.before, true)
      replace(path, saved, oldManifest, false)
      verify(backup, env, test?.signature)
      db.transaction(() => {
        db.run('INSERT INTO seen VALUES(?)', [operation])
        save('applying')
      }).immediate()
      try {
        for (const p of peers) driver.stop(p)
        compatible()
        requireCheck(digest(bin) === req.before && digest(path) === oldManifest, 'baseline drift')
        replace(staged.bin, bin, op.after, true)
        replace(staged.path, path, op.newManifest, false)
        verify(bin, env, test?.signature)
        test?.afterInstall?.()
        start()
        validate(true)
        op.sha256 = op.after
        save('pending')
        return result()
      } catch (e) {
        op.detail = message(e)
        try {
          rollback()
          return result(true)
        } catch (error) {
          return { code: 1, body: { operation, state: 'recovery-required', detail: message(error) } }
        }
      }
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* private orphan; never reused */
      }
    }
  })
}

export function acceptedCommand(args: string[], env: NodeJS.ProcessEnv, out: (s: string) => void, test?: Fixture) {
  if (args.length === 1 && args[0] === '--protocol') {
    out('{"version":1}\n')
    return 0
  }
  try {
    const result = execute(args, env, test)
    out(JSON.stringify(result.body) + '\n')
    return result.code
  } catch (e) {
    out(
      JSON.stringify({ operation: args[args.indexOf('--accepted') + 1], state: 'rejected', detail: message(e) }) + '\n',
    )
    return 1
  }
}

// Demand-driven use of Codex's identity-validated ordinary-usage permission.
// No thread/turn RPC, work custody, continuation nudge, or modification of a park.
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { ok } from '../core/errors.ts'
import { hostRunDir, hostSessionAlive } from '../launch/ptyHost.ts'
import { servePath } from '../supervisor/paths.ts'
import { runCodexAppServer } from '../launch/codexPluginTrust.ts'
import { activeCodexAccountPark, codexFailureAccountKey, snapshotCodexUsageAuth, type CodexUsageAuth } from '../lifecycle/accountlimit.ts'
import { selectFailoverRuntime, type ProviderFailure } from '../lifecycle/failover.ts'
import { isEphemeralPeer, isLaunchdManaged, type LifecycleConfig } from '../lifecycle/index.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import { findPeer, readPeersIndex, type PeerRecord } from '../registry/index.ts'
import type { RouteDeps } from '../transport/index.ts'

type Park = NonNullable<ReturnType<typeof activeCodexAccountPark>>
type Config = Pick<LifecycleConfig, 'stateDir' | 'eventLogDir' | 'codexBin'>
type Usage = { accountId?: unknown; ordinaryUsageAllowed?: unknown; rateLimitUpsell?: unknown; rateLimits?: Bucket; rateLimitsByLimitId?: Record<string, Bucket> | null }
type Bucket = { limitId?: unknown; rateLimitReachedType?: unknown; spendControlReached?: unknown; primary?: { usedPercent?: unknown }; secondary?: { usedPercent?: unknown } }
const generation = (p: Park) => JSON.stringify([p.eventAtMs, p.resetsAtMs, p.sourceIdentity])

/** Same vetoes as the native Codex TUI, with no inference from credits or a
 * sparse update. Do not ignore a separately exhausted model bucket. */
export function ordinaryCodexUsageAllowed(raw: unknown, accountId: string): boolean {
  const d = raw as Usage | undefined
  if (d?.accountId !== accountId || d.ordinaryUsageAllowed !== true ||
      d.rateLimitUpsell != null || d.rateLimits?.limitId !== 'codex') return false
  const extra = d.rateLimitsByLimitId
  if (extra != null && (typeof extra !== 'object' || Array.isArray(extra))) return false
  const blocked = (b: Bucket | undefined) => !b || typeof b !== 'object' || b.rateLimitReachedType != null ||
    b.spendControlReached === true || [b.primary, b.secondary].some(w => typeof w?.usedPercent === 'number' && w.usedPercent >= 100)
  return !blocked(d.rateLimits) && !Object.values(extra ?? {}).some(blocked)
}

async function readUsage(cfg: Config, auth: CodexUsageAuth, dir: string): Promise<unknown> {
  const home = mkdtempSync(join(dir, 'rpc-'))
  try {
    // Don't load project/provider config or pass arbitrary overrides, secrets,
    // agent environment or MCP configuration into this short-lived reader.
    return await runCodexAppServer({ configPath: join(home, 'config.toml'), codexBin: cfg.codexBin,
      cwd: home, clientName: 'iapeer-quota-read', env: { HOME: home, CODEX_HOME: home, PATH: auth.pathEnv } }, async rpc => {
      const login = await rpc('account/login/start', {
        type: 'chatgptAuthTokens', accessToken: auth.accessToken, chatgptAccountId: auth.accountId,
      })
      if (login?.type !== 'chatgptAuthTokens') return
      return rpc('account/rateLimits/read', { excludeResetCreditDetails: true })
    })
  } finally { rmSync(home, { recursive: true, force: true }) }
}

// A warm endpoint may predate a launch.env edit. Don't certify that hosting
// using a different auth home or a provider/profile override on its argv.
export function hostingMatchesAuth(identity: string, cwd: string, auth: Pick<CodexUsageAuth, 'home'>, env: NodeJS.ProcessEnv): boolean {
  if (!hostSessionAlive(identity, env)) return true // cold wake will use current launch configuration
  try {
    const spec = JSON.parse(readFileSync(servePath(hostRunDir(env), identity), 'utf8'))
    const launch = spec.env as NodeJS.ProcessEnv
    const home = launch.CODEX_HOME || (launch.HOME && join(launch.HOME, '.codex'))
    if (spec.cwd !== cwd || !home || realpathSync(home) !== realpathSync(auth.home) ||
        launch.OPENAI_API_KEY || launch.CODEX_API_KEY || launch.CODEX_ACCESS_TOKEN || launch.OPENAI_BASE_URL) return false
    return Array.isArray(spec.argv) && !spec.argv.some((arg: string, i: number, argv: string[]) =>
      /^(?:-p|--profile)(?:=|$)/.test(arg) || (arg === '-c' || arg === '--config'
        ? !/^(?:model_instructions_file|approval_policy|sandbox_mode|sandbox_workspace_write\.(?:writable_roots|network_access))=/.test(argv[i + 1] ?? '')
        : /^(?:-c|--config=).+/.test(arg)))
  } catch { return false }
}

type Row = { gen: string; lease: string; next_at: number; attempts: number; allowed: number; expires: number }
const lockMs = 20_000 // Longer than the RPC timeout; a crashed reader delays the next ingress, never queues it.
function store(cfg: Config, fn: (db: Database) => Row | undefined | boolean) {
  const dir = join(cfg.stateDir, 'failover', 'quota-recovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'v1.sqlite')
  const db = new Database(file)
  try {
    chmodSync(file, 0o600)
    db.exec(`PRAGMA busy_timeout=100;
      CREATE TABLE IF NOT EXISTS permission (
        account TEXT PRIMARY KEY, gen TEXT NOT NULL, lease TEXT NOT NULL, next_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL, allowed INTEGER NOT NULL, expires INTEGER NOT NULL
      )`)
    return fn(db)
  } finally { db.close() }
}

const readRow = (db: Database, key: string) => db.query<Row, [string]>('SELECT * FROM permission WHERE account=?').get(key) ?? undefined
type Reader = (auth: CodexUsageAuth, dir: string) => Promise<unknown>

function quotaCovers(park: Park, peer: PeerRecord, env: NodeJS.ProcessEnv, failure?: ProviderFailure): boolean {
  return !failure || (failure.errorType === 'usage_limit_exceeded' && failure.atMs <= park.eventAtMs &&
    ((failure.atMs === park.eventAtMs && park.sourceIdentity === `codex-${peer.personality}`) ||
      codexFailureAccountKey(failure, env) === park.key))
}

function sameCodexRoute(peer: PeerRecord, env: NodeJS.ProcessEnv): boolean {
  const current = findPeer(readPeersIndex({ env }), peer.personality)
  return current?.intelligence === peer.intelligence && current.cwd === peer.cwd && current.runtime === peer.runtime &&
    JSON.stringify(current.runtimes) === JSON.stringify(peer.runtimes) &&
    !isLaunchdManaged(peer.personality, env) && !isEphemeralPeer(peer.cwd)
}

function matchingAuth(park: Park, peer: PeerRecord, env: NodeJS.ProcessEnv): CodexUsageAuth | undefined {
  const auth = snapshotCodexUsageAuth(peer.cwd, env)
  return auth?.key === park.key && hostingMatchesAuth(`codex-${peer.personality}`, peer.cwd, auth, env) ? auth : undefined
}

/** Revalidate a previously granted default-route exception at the supervisor.
 * Never call store() here: no bootstrap, writes, lease acquisition or usage RPC.
 * next_at throttles the next probe, it is NOT the positive permission's expiry. */
export function cachedCodexPermission(cfg: Config, env: NodeJS.ProcessEnv, peer: PeerRecord): string | undefined {
  try {
    if (peer.runtime !== 'codex' || peer.intelligence !== 'artificial' || !peer.runtimes.includes('codex')) return
    const park = activeCodexAccountPark(cfg, peer.cwd, Date.now(), env)
    if (!park) return
    const gen = generation(park)
    const db = new Database(join(cfg.stateDir, 'failover', 'quota-recovery', 'v1.sqlite'), { readonly: true })
    try {
      const row = readRow(db, park.key)
      if (!row || row.allowed !== 1 || row.gen !== gen || row.expires !== park.resetsAtMs ||
          !Number.isSafeInteger(row.attempts) || row.attempts < 1 || !Number.isSafeInteger(row.next_at) || row.next_at <= 0 ||
          typeof row.lease !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.lease)) return
    } finally { db.close() }
    if (!sameCodexRoute(peer, env) || !matchingAuth(park, peer, env)) return
    const now = Date.now()
    if (selectFailoverRuntime(cfg, peer, undefined, now, [], env).ok) return // no exception over ordinary fallback
    const selected = selectFailoverRuntime(cfg, peer, undefined, now, [], env, failure => quotaCovers(park, peer, env, failure))
    if (!selected.ok || selected.value.runtime !== 'codex') return
    const active = activeCodexAccountPark(cfg, peer.cwd, Date.now(), env)
    if (active?.key !== park.key || generation(active) !== gen) return
    return createHash('sha256').update(`${park.key}:${gen}`).digest('hex')
  } catch { return } // Missing, busy or corrupt state is not a permission.
}

export function makeInboundRuntimeSelector(cfg: Config, env: NodeJS.ProcessEnv,
  read: Reader = (auth, dir) => readUsage(cfg, auth, dir), now = Date.now): NonNullable<RouteDeps['selectAgentRuntime']> {
  return async (peer, explicit, caller) => {
    const select = (permission?: (failure: ProviderFailure | undefined) => boolean) =>
      selectFailoverRuntime(cfg, peer, explicit, now(), [], env, permission)
    const normal = select()
    if (!normal.ok && (explicit ?? peer.runtime) === 'codex') {
      const current = activeCodexAccountPark(cfg, peer.cwd, now(), env)
      if (current?.incidentId && !existsSync(join(cfg.stateDir, 'codex-' + peer.personality + '.stopped'))) {
        normal.error.incidentId = current.incidentId
      }
    }
    // Registry-resolved natural presence (the bridge authenticates the human;
    // this doesn't elevate the shared MCP identity header into user auth).
    if (normal.ok || caller.intelligence !== 'natural' || !['telegram', 'web', 'voicetalk'].includes(caller.runtime) ||
        (explicit ?? peer.runtime) !== 'codex' || isEphemeralPeer(peer.cwd) || isLaunchdManaged(peer.personality, env)) return normal
    const park = activeCodexAccountPark(cfg, peer.cwd, now(), env)
    if (!park) return normal
    const gen = generation(park)
    const covered = (failure: ProviderFailure | undefined) => quotaCovers(park, peer, env, failure)
    const eligible = () => select(covered)
    const selectsCodex = () => { const r = eligible(); return r.ok && r.value.runtime === 'codex' }
    if (!selectsCodex()) return normal // No check if stopped, claimed, pinned elsewhere or not quota-only.
    const sameRoute = () => sameCodexRoute(peer, env)
    const stillCurrent = () => {
      const active = activeCodexAccountPark(cfg, peer.cwd, now(), env)
      return active?.key === park.key && generation(active) === gen && sameRoute()
    }
    const currentAuth = () => matchingAuth(park, peer, env)
    const guard = () => {
      try {
        if (stillCurrent() && selectsCodex() && currentAuth()) return true
        // At natural expiry or an explicit operator clear, this same route may
        // no longer need a recovery permission (e.g. while in the composer queue).
        const ordinary = select()
        return ordinary.ok && ordinary.value.runtime === 'codex' && sameRoute()
      } catch { return false }
    }
    const fallback = () => sameRoute() ? select() : normal
    const permitted = () => guard() ? ok({ runtime: 'codex', eligible: true, guard }) : fallback()
    try {
      const auth = currentAuth()
      if (!auth) return normal
      const dir = join(cfg.stateDir, 'failover', 'quota-recovery')
      const lease = randomUUID()
      const admission = store(cfg, db => db.transaction(() => {
        const previous = readRow(db, park.key)
        const t = now()
        if (previous?.gen === gen && previous.allowed) return previous
        if (previous && previous.next_at > t) return false
        // At most one read across processes. Even an immediately newer refusal waits for the
        // previous read/cooldown; it must never accept that older read's result.
        db.query(`INSERT OR REPLACE INTO permission VALUES (?,?,?,?,?,0,?)`).run(
          park.key, gen, lease, t + lockMs, (previous?.gen === gen ? previous.attempts : 0) + 1, park.resetsAtMs)
        db.query('DELETE FROM permission WHERE expires < ? AND next_at < ?').run(t, t)
        return true
      }).immediate())
      if (admission === false) return normal
      if (admission !== true) return permitted()
      let positive = false
      try {
        const result = await read(auth, dir)
        positive = ordinaryCodexUsageAllowed(result, auth.accountId) &&
          currentAuth()?.revision === auth.revision && stillCurrent() && selectsCodex()
      } catch { /* No permission from a failed, old or unsupported RPC. No auth or RPC error text in logs. */ }
      const accepted = store(cfg, db => db.transaction(() => {
        const row = readRow(db, park.key)
        const t = now()
        if (!row || row.lease !== lease || row.next_at <= t) return false
        const delay = Math.min(120_000, 10_000 * 2 ** Math.min(row.attempts - 1, 4))
        db.query('UPDATE permission SET allowed=?, next_at=? WHERE account=?').run(Number(positive), t + delay, park.key)
        return positive
      }).immediate())
      appendLifecycleEvent(cfg.eventLogDir, { ev: 'account-quota-check', runtime: 'codex', account_key: park.key,
        outcome: accepted ? 'ordinary-usage-allowed' : 'not-authorized', identity: `codex-${peer.personality}`,
        source: park.sourceIdentity, atMs: park.eventAtMs }, { env })
      return accepted ? permitted() : fallback()
    } catch { return normal } // Contention or unreadable private state never bypasses selection.
  }
}

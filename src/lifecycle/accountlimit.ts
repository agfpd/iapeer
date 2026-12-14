// Account-wide selection circuit breaker, deliberately separate from continuation parks.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { readHostLaunchEnv, readLaunchEnv, writeFileAtomic } from '../storage/index.ts'
import type { LifecycleConfig } from './index.ts'
import type { MuteDetection } from '../daemon/mutewatch.ts'
import { readPeersIndex } from '../registry/index.ts'
import { readPeerProfile } from '../identity/index.ts'
import { appendLifecycleEvent } from './eventlog.ts'
import { readFirstLine } from '../launch/adapters/transcriptTail.ts'

type Config = Pick<LifecycleConfig, 'stateDir'> & Partial<Pick<LifecycleConfig, 'eventLogDir'>>
interface AuthIdentity { key: string; home: string; modifiedAtMs: number; accountId: string; path: string; pathEnv?: string }
export interface CodexUsageAuth {
  key: string; accountId: string; accessToken: string; revision: string; home: string; pathEnv?: string
}

/** Unknown/unsupported auth is NOT evidence that two endpoints share an account.
 * Only the observed file-based ChatGPT mode is supported; no tokens leave memory.
 * Official storage contract: https://learn.chatgpt.com/docs/auth?surface=cli */
function accountIdentity(cwd: string, env: NodeJS.ProcessEnv): AuthIdentity | undefined {
  if (!env.HOME && !env.CODEX_HOME && !env.IAPEER_ROOT) return
  const local = readLaunchEnv(cwd, 'codex')
  const effective = { ...env, ...readHostLaunchEnv('codex', { env }), ...local.env }
  // Inline config/profile/provider overrides cannot be attributed from auth.json alone.
  if (local.startArgs.length || effective.OPENAI_API_KEY || effective.OPENAI_BASE_URL ||
      effective.CODEX_API_KEY || effective.CODEX_ACCESS_TOKEN) return
  const home = effective.CODEX_HOME || (effective.HOME ? join(effective.HOME, '.codex') : undefined)
  if (!home || !isAbsolute(home)) return
  try {
    for (const config of [join(home, 'config.toml'), join(cwd, '.codex', 'config.toml')]) {
      if (!existsSync(config)) continue
      const c = Bun.TOML.parse(readFileSync(config, 'utf8')) as Record<string, unknown>
      if (c.model_provider && c.model_provider !== 'openai' || c.profile ||
          c.cli_auth_credentials_store && c.cli_auth_credentials_store !== 'file' ||
          c.openai_base_url || c.chatgpt_base_url || (c.model_providers as Record<string, unknown> | undefined)?.openai) return
    }
    const path = join(home, 'auth.json')
    const a = JSON.parse(readFileSync(path, 'utf8'))
    if (a.auth_mode !== 'chatgpt' || a.OPENAI_API_KEY || typeof a.tokens?.account_id !== 'string' || !a.tokens.account_id.trim()) return
    // Workspace IDs can be shared by different users, whose quotas are not ours
    // to conflate. The subject is a non-secret identity claim, not the JWT itself.
    const subject = JSON.parse(Buffer.from(a.tokens.id_token.split('.')[1], 'base64url').toString()).sub
    if (typeof subject !== 'string' || !subject) return
    return { key: createHash('sha256').update(JSON.stringify(['codex', a.auth_mode, a.tokens.account_id, subject])).digest('hex'), home, modifiedAtMs: statSync(path).mtimeMs, accountId: a.tokens.account_id, path, pathEnv: effective.PATH }
  } catch { return }
}
const pathFor = (cfg: Config, key: string) => join(cfg.stateDir, 'failover', 'accounts', `${key}.json`)
export function configuredAccount(cwd: string, env: NodeJS.ProcessEnv) {
  const auth = accountIdentity(cwd, env)
  if (auth) return { key: auth.key, home: auth.home }
}
export const incidentDir = (cfg: Config) => join(cfg.stateDir, '..', 'iapeer', 'notifier-incidents')
export interface AccountPark { incidentId?: string; fromMs?: number; eventAtMs: number; resetsAtMs: number; sourceIdentity: string; blockedPeers: string[]; clearedAtMs?: number }
function readPark(cfg: Config, key: string): AccountPark | undefined {
  try { return JSON.parse(readFileSync(pathFor(cfg, key), 'utf8')) } catch { return }
}
export function codexFailureAccountKey(d: MuteDetection, env: NodeJS.ProcessEnv): string | undefined {
  if (d.runtime !== 'codex' || d.errorType !== 'usage_limit_exceeded') return
  const auth = accountIdentity(d.cwd, env)
  // A login/refresh after the event is not proof of the historical account. A
  // rollout from another CODEX_HOME is also not attributable to this auth file.
  if (!auth || auth.modifiedAtMs > d.atMs || !d.file || !resolve(d.file).startsWith(resolve(auth.home, 'sessions') + '/')) return
  try {
    const meta = JSON.parse(readFirstLine(d.file) ?? 'null')
    const startedAt = Date.parse(meta?.payload?.timestamp)
    if (meta?.type !== 'session_meta' || !d.sessionId ||
        (meta.payload.session_id ?? meta.payload.id) !== d.sessionId ||
        !Number.isFinite(startedAt) || startedAt > d.atMs || auth.modifiedAtMs > startedAt) return
    return auth.key
  } catch { return }
}

export function recordAccountLimit(cfg: Config, d: MuteDetection, env: NodeJS.ProcessEnv, now = Date.now()): boolean {
  if (!Number.isFinite(d.resetsAtMs) || d.resetsAtMs! <= Math.max(d.atMs, now)) return false
  const key = codexFailureAccountKey(d, env)
  if (!key) return false
  const old = readPark(cfg, key)
  if (old && old.eventAtMs >= d.atMs) return false
  const blockedPeers = readPeersIndex({ env }).peers.filter(p =>
    p.intelligence === 'artificial' && p.runtimes.includes('codex') &&
    readPeerProfile(p.cwd)?.failover !== false && !existsSync(join(cfg.stateDir, `codex-${p.personality}.stopped`)) &&
    accountIdentity(p.cwd, env)?.key === key).map(p => p.personality).sort()
  mkdirSync(join(cfg.stateDir, 'failover', 'accounts'), { recursive: true, mode: 0o700 })
  const overlapping = old && !old.clearedAtMs && old.resetsAtMs > d.atMs ? old : undefined
  const incidentId = overlapping?.incidentId ?? randomUUID()
  const fromMs = overlapping?.fromMs ?? d.atMs
  const park: AccountPark = { incidentId, fromMs, eventAtMs: d.atMs, resetsAtMs: Math.max(overlapping?.resetsAtMs ?? 0, d.resetsAtMs!), sourceIdentity: `${d.runtime}-${d.personality}`, blockedPeers }
  writeFileAtomic(pathFor(cfg, key), JSON.stringify(park) + '\n')
  const identities = readPeersIndex({ env }).peers.filter(p => p.intelligence === 'artificial' &&
    p.runtimes.includes('codex') && accountIdentity(p.cwd, env)?.key === key).map(p => 'codex-' + p.personality)
  mkdirSync(incidentDir(cfg), { recursive: true, mode: 0o700 })
  writeFileAtomic(join(incidentDir(cfg), incidentId + '.json'), JSON.stringify({
    incidentId, fromMs, untilMs: park.resetsAtMs, identities: [...new Set([park.sourceIdentity, ...identities])].sort()
  }))
  appendLifecycleEvent(cfg.eventLogDir, { ev: 'account-park', incidentId, runtime: 'codex', account_key: key, resetAt: new Date(park.resetsAtMs).toISOString(), source: park.sourceIdentity, blocked_peers: blockedPeers.join(',') }, { env })
  return true
}
/** Observe expiry on the next supervisor tick (selection itself expires at the
 * exact reset instant). Does not wake, stop or nudge any peer. */
export function expireAccountLimits(cfg: Config, env: NodeJS.ProcessEnv, now = Date.now()): void {
  const dir = join(cfg.stateDir, 'failover', 'accounts')
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const key = name.slice(0, -5), park = readPark(cfg, key)
    if (!park || park.resetsAtMs > now) continue
    if (park.clearedAtMs === undefined) appendLifecycleEvent(cfg.eventLogDir, { ev: 'account-park-cleared', runtime: 'codex', account_key: key, resetAt: new Date(park.resetsAtMs).toISOString(), reason: 'reset', blocked_peers: park.blockedPeers?.join(',') ?? '' }, { env })
    rmSync(pathFor(cfg, key), { force: true })
  }
}
export function activeCodexAccountPark(cfg: Config, cwd: string, now: number, env: NodeJS.ProcessEnv): (AccountPark & { key: string }) | undefined {
  const auth = accountIdentity(cwd, env)
  if (!auth) return
  const park = readPark(cfg, auth.key)
  if (park && park.clearedAtMs === undefined && Number.isFinite(park.eventAtMs) &&
      Number.isFinite(park.resetsAtMs) && park.resetsAtMs > now && typeof park.sourceIdentity === 'string') {
    return { ...park, key: auth.key }
  }
}

/** Short-lived, in-memory snapshot for the native read. Never hand a helper a
 * refresh token or let it write to the endpoint's real Codex home. */
export function snapshotCodexUsageAuth(cwd: string, env: NodeJS.ProcessEnv): CodexUsageAuth | undefined {
  const auth = accountIdentity(cwd, env)
  if (!auth) return
  try {
    const raw = readFileSync(auth.path, 'utf8')
    const doc = JSON.parse(raw)
    const { account_id, id_token, access_token } = doc.tokens ?? {}
    const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString())
    const id = claims(id_token)
    const token = claims(access_token)
    const subject = id.sub
    const idUser = id['https://api.openai.com/auth']?.chatgpt_user_id
    const tokenAuth = token['https://api.openai.com/auth']
    // Auth is supplied to the helper through the native in-memory external-auth
    // RPC. Bind that access token to the same user and workspace as the file identity.
    if (!idUser || tokenAuth?.chatgpt_user_id !== idUser || tokenAuth?.chatgpt_account_id !== account_id ||
        token.sub !== subject) return
    const key = createHash('sha256').update(JSON.stringify(['codex', doc.auth_mode, account_id, subject])).digest('hex')
    if (key !== auth.key || doc.OPENAI_API_KEY || typeof access_token !== 'string' || !access_token) return
    return { key, accountId: auth.accountId, home: auth.home, pathEnv: auth.pathEnv,
      revision: createHash('sha256').update(raw).digest('hex'),
      accessToken: access_token }
  } catch { return }
}

export function accountLimitActive(cfg: Config, cwd: string, runtime: string, now: number, env: NodeJS.ProcessEnv): boolean {
  if (runtime !== 'codex') return false
  const auth = accountIdentity(cwd, env)
  const park = auth && readPark(cfg, auth.key)
  return !!park && park.clearedAtMs === undefined && park.resetsAtMs > now
}
/** Retain eventAtMs until original reset so a repeated detector cannot re-park
 * the same historical refusal after an operator's early reset. */
export function clearAccountLimit(cfg: Config, cwd: string, runtime: string, env: NodeJS.ProcessEnv, now = Date.now()): string | undefined {
  if (runtime !== 'codex') return
  const auth = accountIdentity(cwd, env)
  if (!auth) return
  const park = readPark(cfg, auth.key)
  if (!park || park.clearedAtMs !== undefined) return
  writeFileAtomic(pathFor(cfg, auth.key), JSON.stringify({ ...park, clearedAtMs: now }) + '\n')
  appendLifecycleEvent(cfg.eventLogDir, { ev: 'account-park-cleared', runtime, account_key: auth.key, reason: 'operator', blocked_peers: park.blockedPeers?.join(',') ?? '' }, { env })
  return auth.key
}

/** Service diagnostics to a model are expendable during an account outage.
 * A later reset cannot turn an already suppressed status into a work item.
 * This is NOT a route selector and is never applied to direct human input. */
export function diagnosticBlocked(cfg: Config, personality: string, since: number, env: NodeJS.ProcessEnv, now=Date.now()): boolean {
  const peer=readPeersIndex({env}).peers.find(p=>p.personality===personality)
  if (!peer || peer.intelligence!=='artificial' || peer.runtime!=='codex') return false
  if (activeCodexAccountPark(cfg,peer.cwd,now,env)) return true
  const dir=incidentDir(cfg)
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some(name=>{
      if (!name.endsWith('.json')) return false
      const x=JSON.parse(readFileSync(join(dir,name),'utf8'))
      return x.fromMs<=now && since<x.untilMs && x.identities.includes('codex-'+personality)
    })
  } catch { return true }
}

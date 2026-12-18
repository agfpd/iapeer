import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  bootstrapLaunchdJob,
  bootoutLaunchdJob,
  existingAlwaysOnPlists,
  resolveAlwaysOnTarget,
} from '../launch/launchd.ts'
import { defaultRunDir, pidStartToken, readPidFile, servePath } from '../supervisor/paths.ts'
import { isStopped, loadLifecycleConfig } from '../lifecycle/index.ts'
import { iapeerBinPath } from '../install/index.ts'
import { digest, requireCheck } from './acceptedArtifact.ts'

export type Endpoint = { personality: string; cwd: string; log: string }
export type Peer = Endpoint & { pid: number; startedAt: number; token: string; binding: string }
export type Driver = {
  binding(peer: Endpoint): string
  pid(peer: Endpoint): number
  stop(peer: Endpoint): void
  start(peer: Endpoint): void
}

export function waitFor(probe: () => boolean, detail: string) {
  const end = Date.now() + 15000
  while (!probe()) {
    if (Date.now() > end) throw Error(detail)
    Bun.sleepSync(100)
  }
}

export function launchdDriver(env: NodeJS.ProcessEnv, bin: string): Driver {
  requireCheck(
    process.platform === 'darwin' && env.IAPEER_TEST_SANDBOX !== '1' && process.env.IAPEER_TEST_SANDBOX !== '1',
    'launchd unavailable',
  )
  const cfg = loadLifecycleConfig(env)
  const run = defaultRunDir(env)
  const domain = 'gui/' + process.getuid!()
  function target(p: Endpoint) {
    const entries = existingAlwaysOnPlists(p.personality, env)
    const t = resolveAlwaysOnTarget(p.personality, 'telegram', env)
    requireCheck(
      entries.every((e) => e.foundationOwned) && entries.some((e) => e.path === t.path && e.runtime === 'telegram'),
      'not a managed Telegram endpoint',
    )
    const plist = JSON.parse(
      spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', t.path], { encoding: 'utf8' }).stdout,
    )
    const vars = plist.EnvironmentVariables
    requireCheck(
      plist.Label === t.label &&
        vars.PEER_IDENTITY === 'telegram-' + p.personality &&
        vars.TELEGRAM_RUNTIME_BIN === bin &&
        plist.WorkingDirectory === p.cwd &&
        JSON.stringify(plist.ProgramArguments) ===
          JSON.stringify([iapeerBinPath(env), 'run-infra', p.personality, 'telegram']),
      'unexpected launch binding',
    )
    return t
  }
  function loaded(p: Endpoint) {
    const r = spawnSync('/bin/launchctl', ['print', domain + '/' + target(p).label], { encoding: 'utf8' })
    if (r.status === 0) return true
    requireCheck(r.status === 3 || /could not find service/i.test(r.stderr), 'unknown launchd state')
    return false
  }
  function enabled(p: Endpoint) {
    requireCheck(!isStopped(cfg, 'telegram-' + p.personality), 'operator stop')
    const label = target(p).label
    const r = spawnSync('/bin/launchctl', ['print-disabled', domain], { encoding: 'utf8' })
    requireCheck(
      r.status === 0 &&
        !r.stdout.split('\n').some((line) => line.includes('"' + label + '"') && /=>\s*(disabled|true)/.test(line)),
      'disabled or unknown job',
    )
  }
  function child(p: Endpoint) {
    const identity = 'telegram-' + p.personality
    const host = readPidFile(run, identity)
    if (!host) return 0
    requireCheck(host.token && pidStartToken(host.pid) === host.token, 'unknown supervisor generation')
    const spec = JSON.parse(readFileSync(servePath(run, identity), 'utf8'))
    requireCheck(
      spec.argv[0] === bin && spec.argv[1] === 'run' && spec.cwd === p.cwd && spec.paneLogPath === p.log,
      'unexpected running command',
    )
    const ps = spawnSync('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    requireCheck(ps.status === 0, 'cannot identify runtime child')
    const hits = ps.stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line))
      .filter((m) => m && Number(m[2]) === host.pid && m[3] === bin)
    requireCheck(hits.length <= 1, 'ambiguous runtime child')
    return Number(hits[0]?.[1] ?? 0)
  }
  return {
    binding: (p) => digest(target(p).path),
    pid(p) {
      const pid = child(p)
      if (!loaded(p)) {
        requireCheck(!pid, 'unmanaged live runtime')
        return 0
      }
      enabled(p)
      requireCheck(pid, 'loaded but unhealthy runtime')
      return pid
    },
    stop(p) {
      enabled(p)
      if (loaded(p)) {
        const r = bootoutLaunchdJob(target(p).label, env)
        requireCheck(r.state === 'booted-out', 'bootout failed')
      }
      waitFor(() => !loaded(p) && !readPidFile(run, 'telegram-' + p.personality), 'old worker still present')
    },
    start(p) {
      enabled(p)
      const t = target(p)
      requireCheck(bootstrapLaunchdJob(t.label, t.path, env).state === 'loaded', 'bootstrap failed')
      waitFor(() => {
        try {
          return !!child(p)
        } catch {
          return false
        }
      }, 'no live runtime child')
    },
  }
}

// The owner must not outlive a SIGKILL of the PTY host. This small parent
// owns the actual app-server subprocess. Its only liveness lease is stdin:
// the PTY daemon keeps the write end, no path, pidfile or loopback port.
import { lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pidStartToken, writePidFile } from './paths.ts'
import { OwnerTree } from './codexOwnerTree.ts'

export function cleanOwnerDir(dir: string) {
  for (const leaf of ['s','t','owner.pid']) {
    try { unlinkSync(join(dir, leaf)) } catch { /* already gone */ }
  }
  try { rmdirSync(dir) } catch { /* never recursively remove unexpected state */ }
}

export async function runOwnerGuard(dir: string, args: string[]): Promise<number> {
  const stat = lstatSync(dir)
  const parent = process.ppid
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 ||
      !/\/\.w29-[a-zA-Z0-9]{6}$/.test(dir) || !args.includes('unix://' + dir + '/s') ||
      !(parent > 1) || process.env.IAPEER_HOST_TOKEN !== 'host:' + parent + ' ' + pidStartToken(parent))
    throw Error('unverified Codex owner guard')
  const owner = Bun.spawn(args, {cwd:process.cwd(), env:process.env, stdin:'ignore', stdout:'ignore', stderr:'inherit'})
  const token = pidStartToken(owner.pid)
  let tree: OwnerTree | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (timer || owner.exitCode !== null || owner.signalCode != null) return
    // A direct live child, not an arbitrary PID from a stale binding on disk.
    if (tree && !tree.live) return
    tree?.stopTools()
    owner.kill('SIGTERM')
    timer = setTimeout(() => {
      if (owner.exitCode === null && owner.signalCode == null && tree?.live)
        owner.kill('SIGKILL')
    }, 1500)
  }
  process.stdin.once('end', stop).once('error', stop).resume()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    tree = new OwnerTree(owner.pid, process.pid)
    poll = setInterval(() => tree!.sample(), 150)
    if (!token || process.ppid !== parent) stop()
    else writePidFile(dir, 'owner', owner.pid)
    return await owner.exited
  } finally {
    clearInterval(poll)
    stop()
    tree?.stopTools()
    clearTimeout(timer)
    cleanOwnerDir(dir)
  }
}

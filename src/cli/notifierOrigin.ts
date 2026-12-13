// This gate separates the supervised notifier from its ordinary trigger children.
// Same-UID code can modify local executable/state/processes; this is not a security sandbox.
import { createReadStream, fstatSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { isDeliveryUuid, isNotifierOrigin, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { notifierHostPath, readPidFile, type NotifierHost } from '../supervisor/paths.ts'

const META_FD = 3
const MAX_BYTES = 1024
const DEADLINE_MS = 250

function currentNotifierHost(runDir: string, from: string): NotifierHost | undefined {
  const pidfile = readPidFile(runDir, from)
  if (!pidfile?.token) return
  const host: NotifierHost = JSON.parse(readFileSync(notifierHostPath(runDir, from), 'utf8'))
  if (host.supervisorPid !== pidfile.pid || host.supervisorToken !== pidfile.token || host.childPid !== process.ppid ||
      !isProof(host.proofHash) || !host.childToken || host.childPid <= 1 || typeof host.executable !== 'string') return
  const check = spawnSync('/bin/ps', ['-ww', '-o', 'pid=,ppid=,lstart=,comm=', '-p',
    [process.pid, host.childPid, host.supervisorPid].join(',')], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 500,
  })
  if (check.status !== 0) return
  const rows = new Map<number, { parent: number; birth: string; executable: string }>()
  for (const line of check.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d+)\s+(.+?)\s*$/.exec(line)
    if (m) rows.set(Number(m[1]), { parent: Number(m[2]), birth: m[3]!, executable: m[4]! })
  }
  const direct = rows.get(host.childPid)
  if (rows.get(process.pid)?.parent !== host.childPid || direct?.parent !== host.supervisorPid ||
      direct.birth !== host.childToken || rows.get(host.supervisorPid)?.birth !== host.supervisorToken ||
      realpathSync(direct.executable) !== host.executable) return
  return host
}

const isProof = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)

export function parseOriginFrame(raw: Uint8Array): (Omit<DeliveryOrigin, 'deliveryId'> & { proof: string }) | undefined {
  if (!raw.length || raw.length > MAX_BYTES) return
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    if (v && Object.keys(v).sort().join(',') === 'correlationId,origin,proof,version' &&
        v.version === 1 && isProof(v.proof) && isNotifierOrigin(v.origin) && isDeliveryUuid(v.correlationId)) {
      return { origin: v.origin, correlationId: v.correlationId, proof: v.proof }
    }
  } catch { /* malformed frames degrade to the ordinary CLI path */ }
}

function readBoundedFrame(): Promise<Uint8Array | undefined> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    const stream = createReadStream('', { fd: META_FD, autoClose: true, highWaterMark: MAX_BYTES + 1 })
    const timer = setTimeout(() => finish(), DEADLINE_MS)
    const finish = (data?: Uint8Array) => {
      clearTimeout(timer)
      stream.destroy()
      resolve(data)
    }
    stream.on('data', chunk => {
      const buf = Buffer.from(chunk)
      size += buf.length
      if (size > MAX_BYTES) finish()
      else chunks.push(buf)
    })
    stream.once('end', () => finish(Buffer.concat(chunks)))
    stream.once('error', () => finish())
  })
}

export async function readNotifierDeliveryOrigin(env: NodeJS.ProcessEnv, runDir: string, from: string): Promise<DeliveryOrigin | undefined> {
  if (env.IAPEER_NOTIFIER_ORIGIN_FD !== '3' || !['notifier-timer', 'notifier-watcher'].includes(from)) return
  try {
    const fd = fstatSync(META_FD)
    if (!fd.isSocket() && !fd.isFIFO()) return
    const before = currentNotifierHost(runDir, from)
    if (!before) return
    const frame = await readBoundedFrame()
    const parsed = frame && parseOriginFrame(frame)
    if (!parsed || (from !== 'notifier-watcher' && parsed.origin === 'notifier.trigger_forward')) return
    if (JSON.stringify(currentNotifierHost(runDir, from)) !== JSON.stringify(before)) return
    const { proof, origin, correlationId } = parsed
    // A watcher script could exec the CLI and retain the correct PPID. The
    // per-host capability (not inherited by scripts) is required in addition
    // to the current process ancestry.
    if (!timingSafeEqual(createHash('sha256').update(proof).digest(), Buffer.from(before.proofHash, 'hex'))) return
    return { origin, correlationId, deliveryId: randomUUID() }
  } catch { return }
}

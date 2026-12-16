import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeEnvelope } from '../codec/index.ts'
import { pluginStateDir, writeFileAtomic } from '../storage/index.ts'

const outcomes = new Set(['registered','replaced','unregistered','not-found','listed','helped','rejected','unknown'])
const base = (env: NodeJS.ProcessEnv, role: string) => join(pluginStateDir('notifier', { env }), role, 'inline-v1')

export async function sweepInline(env: NodeJS.ProcessEnv) {
  for (const role of ['timer','watcher']) {
    const dir = base(env, role)
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry.name)) continue
      const path = join(dir, entry.name)
      try {
        if ((await stat(path)).mtimeMs < Date.now() - 7 * 86400000) await rm(path, { recursive: true })
      } catch { /* best effort; retry next sweep */ }
    }
  }
}

// One instance per MCP call. Nothing in the tool's arguments selects a return
// path or an identity. Offer only at the actual live hop, after queue gates.
export function inlineCall(env: NodeJS.ProcessEnv, graceMs = 1000, waitMs = 10000) {
  let pending: { dir: string; id: string; role: string; fromPersonality: string; fromRuntime: string } | undefined
  function prepare(role: string, wire: string) {
    if (role !== 'timer' && role !== 'watcher') return wire
    try {
      const { fromPersonality, fromRuntime, fromIntelligence, message, topic, attachments } = decodeEnvelope(wire)
      if (fromIntelligence !== 'artificial' || topic === 'delivery-acceptance' || attachments.length) return wire
      const id = randomUUID()
      const marked = wire.replace(/^<iap /, '<iap inline="' + id + '" ')
      if (marked.indexOf('>') >= 1024 || marked === wire) return wire
      const dir = join(base(env, role), id)
      mkdirSync(base(env, role), { recursive: true, mode: 0o700 })
      mkdirSync(dir, { mode: 0o700 })
      writeFileAtomic(join(dir, 'offer.json'), JSON.stringify({ id, role, fromPersonality, fromRuntime, message, topic }), 0o600)
      pending = { dir, id, role, fromPersonality, fromRuntime }
      return marked
    } catch { return wire } // before dispatch: ordinary legacy send, not a retry
  }
  async function finish() {
    if (!pending) return
    const { dir, id, role, fromPersonality, fromRuntime } = pending
    const started = performance.now()
    const unknown = (warning: string) => ({ id, outcome: 'unknown', warning: warning + '; inspect before retrying' })
    for (;;) {
      const elapsed = performance.now() - started
      if (existsSync(join(dir, 'claimed.json'))) {
        const file = join(dir, 'result.json')
        if (existsSync(file)) {
          try {
            const r = JSON.parse(readFileSync(file, 'utf8'))
            if (r.id === id && r.role === role && r.fromPersonality === fromPersonality && r.fromRuntime === fromRuntime &&
                outcomes.has(r.outcome) && typeof r.reply === 'string' && r.reply && typeof r.reloaded === 'boolean') {
              return { id, outcome: r.outcome, reply: r.reply, reloaded: r.reloaded }
            }
          } catch { /* never echo a mismatched or unreadable receipt */ }
          return unknown('Invalid notifier receipt')
        }
        if (elapsed >= waitMs) return unknown('Claimed but no notifier result yet')
      } else if (elapsed >= graceMs) return unknown('No inline confirmation; legacy reply or late result possible')
      await Bun.sleep(25)
    }
  }
  return { prepare, finish }
}

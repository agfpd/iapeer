import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../storage/index.ts'
import type { LifecycleConfig } from './index.ts'
import type { InflightEntry } from './inflight.ts'

export interface Continuity {
  id: string
  identity: string
  cwd: string
  old: string
  inputSeq: number
  transcriptCursor?: string
  createdAt: number
  oldAgeMs?: number
  sincePreviousMs?: number
  phase: 'closing' | 'parked' | 'ready' | 'blocked' | 'sending' | 'delivered' | 'uncertain' | 'cancelled'
  message?: string
  /** Absent on the first review candidate, whose native receipt used a suffix. */
  format?: 'v1'
  original?: InflightEntry
  absorbedMaintenance?: Pick<InflightEntry, 'sessionToken' | 'rendered'>[]
  submittedAt?: number
  newHosting?: string
  deliveryId?: string
}

const suffix = '.continuity.json'
export const continuityPath = (cfg: LifecycleConfig, identity: string) => join(cfg.stateDir, identity + suffix)
export const continuityOriginalPath = (cfg: LifecycleConfig, r: Continuity) => join(cfg.stateDir, `${r.identity}.continuity-${r.id}.original.json`)

export function readContinuity(cfg: LifecycleConfig, identity: string): Continuity | undefined {
  try { return JSON.parse(readFileSync(continuityPath(cfg, identity), 'utf8')) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
}

export function continuityIdentities(cfg: LifecycleConfig): string[] {
  try { return readdirSync(cfg.stateDir).filter(n => n.endsWith(suffix)).map(n => n.slice(0, -suffix.length)) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e }
}

export function saveContinuity(cfg: LifecycleConfig, record: Continuity): void {
  writeFileAtomic(continuityPath(cfg, record.identity), JSON.stringify(record) + '\n')
}

export function saveContinuityOriginal(cfg: LifecycleConfig, r: Continuity): void {
  writeFileAtomic(continuityOriginalPath(cfg, r), JSON.stringify(r.original) + '\n')
}

export function transferringInput(cfg: LifecycleConfig, e: Pick<InflightEntry, 'identity' | 'sessionToken' | 'rendered'>): boolean {
  const r = readContinuity(cfg, e.identity)
  if (!r || r.phase === 'cancelled') return false
  return [r.original, ...(r.absorbedMaintenance ?? [])].some(input =>
    input?.sessionToken === e.sessionToken && input.rendered === e.rendered)
}

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pluginStateDir } from '../storage/index.ts'

export const transactionDir = (env: NodeJS.ProcessEnv) => join(pluginStateDir('iapeer', { env }), 'accepted-telegram')

// A process-scoped SQLite writer lock, separate from the durable decisions.
// No stale timeouts that can steal ownership from a long build.
export function locked<T>(env: NodeJS.ProcessEnv, fn: (db: Database, dir: string) => T): T {
  const dir = transactionDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const mutex = new Database(join(dir, 'mutex.sqlite'), { create: true })
  try {
    mutex.exec('BEGIN IMMEDIATE')
    const db = new Database(join(dir, 'journal.sqlite'), { create: true })
    try {
      db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS current(singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL)`)
      return fn(db, dir)
    } finally {
      db.close()
    }
  } finally {
    mutex.close()
  }
}

export function current(db: Database) {
  const row = db.query('SELECT data FROM current WHERE singleton=1').get() as { data: string } | null
  return row ? JSON.parse(row.data) : null
}

export function openDecision(db: Database) {
  const op = current(db)
  return op && !['rolled-back', 'committed'].includes(op.state)
}

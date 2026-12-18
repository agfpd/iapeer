import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'

// 12 MiB main, one rollback journal (page + 8 per original page, no
// cache spills), even a statement journal of that size, one 20 MiB stage.
// No WAL, ATTACH, VACUUM, filesystem sorts or online format conversion.
const MAX_PAGES = 3072
export const STAGE_BYTES = 20 * 1024 ** 2
export type StoreOptions = { upgrade?: boolean; pages?: number }
export function scalar(db: Database, sql: string): number {
  return Number(Object.values(db.query(sql).get() as object)[0])
}

export function preflight(file: string, stage: string) {
  for (const [path, max] of [
    [file, MAX_PAGES * 4096],
    [file + '-journal', 14 * 1024 ** 2],
    [file + '-wal', 0],
    [file + '-shm', 0],
    [stage, STAGE_BYTES],
  ] as const) {
    try {
      if (statSync(path).size > max) throw Error('submission files exceed v2 limits; offline recovery required')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
}

export function configure(db: Database, opts: StoreOptions) {
  const pages = opts.pages ?? MAX_PAGES
  if (!Number.isInteger(pages) || pages < 128 || pages > MAX_PAGES) throw Error('invalid page budget')
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    PRAGMA temp_store=MEMORY; PRAGMA cache_spill=OFF; PRAGMA page_size=4096`)
  if (
    scalar(db, 'PRAGMA page_size') !== 4096 ||
    scalar(db, 'PRAGMA cache_spill') ||
    scalar(db, 'PRAGMA temp_store') !== 2 ||
    (db.query('PRAGMA journal_mode').get() as any).journal_mode !== 'delete' ||
    scalar(db, 'PRAGMA max_page_count=' + pages) !== pages
  )
    throw Error('unsupported submission storage settings')
  if (scalar(db, 'PRAGMA user_version') === 2) return pages
  db.transaction(() => {
    const version = scalar(db, 'PRAGMA user_version')
    if (version === 2) return
    if (version !== 0) throw Error('unsupported submission schema')
    const legacy = db.query("SELECT 1 FROM sqlite_master WHERE name='control'").get()
    if (!legacy && opts.upgrade) throw Error('no v1 control table to migrate; verify the root')
    if (legacy) {
      if (!opts.upgrade) throw Error('offline submission --upgrade-v2 required')
      if (
        !db.query("SELECT 1 FROM control WHERE singleton=1 AND worker='' AND pid=0 AND pause='' AND active=0").get() ||
        db.query("SELECT 1 FROM jobs WHERE body IS NOT NULL OR state NOT IN ('delivered','cancelled')").get()
      )
        throw Error('drain v1 and stop writers before upgrade')
      db.exec('ALTER TABLE control RENAME TO workerControl; ALTER TABLE jobs RENAME TO requests')
    } else {
      db.exec(`CREATE TABLE workerControl (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker TEXT NOT NULL,
        pid INTEGER NOT NULL, started TEXT NOT NULL, pause TEXT NOT NULL, active INTEGER NOT NULL, version TEXT NOT NULL
      );
      INSERT INTO workerControl VALUES(1,'',0,'','',0,'');
      CREATE TABLE requests (
        seq INTEGER PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
        target TEXT NOT NULL, digest TEXT NOT NULL, body TEXT, created INTEGER NOT NULL,
        state TEXT NOT NULL, reason TEXT, runtime TEXT, deliveryId TEXT UNIQUE, holdToken TEXT, held INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX waiting ON requests(target,seq) WHERE body IS NOT NULL`)
    }
    // .183 attempts INSERT OR IGNORE INTO control on EVERY open. Also
    // invalidate statements cached by a connection predating the migration.
    db.exec(`CREATE VIEW control AS SELECT * FROM workerControl;
      CREATE VIEW jobs AS SELECT * FROM requests;
      ALTER TABLE requests ADD COLUMN released INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE requests ADD COLUMN completed INTEGER;
      CREATE TABLE watermarks(owner TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE ledger(storeId TEXT NOT NULL, clock INTEGER NOT NULL);
      UPDATE requests SET completed=seq;
      CREATE TRIGGER completed AFTER UPDATE OF state ON requests
        WHEN NEW.state IN ('delivered','cancelled','not-accepted') BEGIN
        UPDATE ledger SET clock=clock+1;
        UPDATE requests SET completed=(SELECT clock FROM ledger) WHERE seq=NEW.seq;
      END;
      PRAGMA user_version=2`)
    db.run('INSERT INTO ledger SELECT ?,coalesce(max(seq),0) FROM requests', [randomUUID()])
    if (usedPages(db) > pages - 96) throw Error('insufficient migration reserve')
  }).immediate()
  return pages
}

export function usedPages(db: Database) {
  return scalar(db, 'PRAGMA page_count') - scalar(db, 'PRAGMA freelist_count')
}

// This gate belongs to the downloaded package: the previous updater has
// already paused v1 and will resume it ONLY if install fails before swap.
// Never instantiate a writer here, not even to probe a missing database.
export function assertQueueInstallable(stateDir: string) {
  const dir = join(stateDir, 'submission-v1')
  const file = join(dir, 'queue.sqlite')
  try {
    statSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  preflight(file, join(dir, 'incoming'))
  const db = new Database(file, { readonly: true })
  try {
    if (scalar(db, 'PRAGMA user_version') !== 2)
      throw Error(
        'submission v1: offline operator upgrade required before install; keep the old stack. See docs/28-submission-upgrade.md in the new package',
      )
    if (!db.query('SELECT storeId FROM ledger, workerControl WHERE singleton=1 AND storeId IS NOT NULL').get())
      throw Error('incomplete submission v2 journal; stop and investigate')
  } finally {
    db.close()
  }
}

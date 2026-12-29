// Web-only admission. The caller has already authenticated the owner, resolved
// the exact Codex target and checked operator policy. Never feed these bytes
// through the IAP renderer, and never retry an attempted native submission.
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isValidName } from '../core/constants.ts'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import type { LifecycleConfig } from '../lifecycle/index.ts'
import { enqueueEphemeralTask } from '../lifecycle/queue.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { readPidFile } from '../supervisor/paths.ts'
import { activeBinding, readIndex, verifiedBinding } from './binding.ts'
import { isWebClient, newWebClient } from './inputId.ts'
import { unfinishedWeb, type BusyDialogEntry } from './inputBusy.ts'
import { verifyWebCopies, webPayload } from './inputPayload.ts'
import { beforeInput, inputProof, proofWindows } from './inputProof.ts'
import type { DialogBinding, DialogDispatch, DialogReceipt, DialogReply } from './types.ts'
import type { RoutePin } from './route.ts'

interface Request {
  runDir: string
  env: NodeJS.ProcessEnv
  actor: string
  peer: string
  requestId: string
  route?: RoutePin
  input?: { message: string; attachments: string[]; queue: boolean }
  ephemeral?: { cfg: LifecycleConfig; cwd: string; kick?: () => void }
  prepare: () => Promise<DialogBinding>
  dispatch: (d: DialogDispatch) => Promise<DialogReply>
}

interface Row {
  actor: string
  peer: string
  requestId: string
  digest: string
  clientId: string
  state: 'preparing' | 'fifo' | 'sending' | 'pending' | 'queued' | 'review' | 'not-accepted' | 'delivered'
  body: string
  pin: string | null
  baseline: number
  inputOffset: number | null
  itemAt: number | null
  turnId: string | null
  itemId: string | null
  reason: string | null
  updated: number
}

const pathFor = (runDir: string) => join(runDir, 'dialog', 'web-input.sqlite')
const waitMs = 120_000

const schema = `
      CREATE TABLE IF NOT EXISTS inputs(
        actor TEXT NOT NULL, requestId TEXT NOT NULL, peer TEXT NOT NULL, digest TEXT NOT NULL,
        clientId TEXT NOT NULL UNIQUE, body TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, pin TEXT, baseline INTEGER,
        queueId TEXT, turnId TEXT, itemId TEXT, inputOffset INTEGER, itemAt INTEGER,
        PRIMARY KEY(actor, requestId)
      );
      CREATE INDEX IF NOT EXISTS pending ON inputs(peer, state, updated)
        WHERE state NOT IN ('not-accepted','delivered');
      CREATE TABLE IF NOT EXISTS dispatched(clientId TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS input_root ON inputs(peer, json_extract(pin,'$.threadId')) WHERE pin IS NOT NULL;
      CREATE INDEX IF NOT EXISTS worker ON inputs(peer, json_extract(pin,'$.hostToken'))
        WHERE json_extract(body,'$.ephemeralCwd') IS NOT NULL`

// Readers (including a competing CLI holding the same owner/request ID)
// consult the journal before admission. They must see either no journal or
// a complete schema. CREATE IF NOT EXISTS in the public file is too late.
// Prepare in rollback-journal mode, close, then publish WITHOUT replacement.
// Only the winner's inode can ever receive claims. No writer reopens a
// private inode or shares a WAL with another initializer.
function initialize(runDir: string) {
  const dir = join(runDir,'dialog'), file = pathFor(runDir)
  mkdirSync(dir,{recursive:true,mode:0o700})
  const tmp = file+'.'+randomUUID()+'.tmp'
  closeSync(openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600))
  try {
    const db = new Database(tmp,{readwrite:true})
    try {
      db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;'+schema+
        '; PRAGMA user_version=1; COMMIT; PRAGMA journal_mode=WAL')
    } finally { db.close() }
    try { linkSync(tmp,file) }
    catch (e:any) { if (e.code === 'EEXIST') return; throw e }
    const fd = openSync(dir,'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } finally {
    for (const suffix of ['', '-journal','-wal','-shm']) rmSync(tmp+suffix,{force:true})
  }
}

function open(runDir: string) {
  if (!exists(runDir)) initialize(runDir)
  const file = pathFor(runDir)
  if (!lstatSync(file).isFile()) throw Error('invalid Web input journal')
  const db = new Database(file,{readwrite:true})
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=4194304')
    // Pre-release journals lacked user_version. Never downgrade a newer store.
    const version = () => db.query<{user_version:number},[]>('PRAGMA user_version').get()?.user_version
    if (version() === 0) db.transaction(() => {
      if (version() !== 0) return
      db.exec(schema)
      if (!db.query("SELECT 1 FROM pragma_table_info('inputs') WHERE name='itemAt'").get())
        db.exec('ALTER TABLE inputs ADD COLUMN itemAt INTEGER')
      db.exec('PRAGMA user_version=1')
    }).immediate()
    if (version() !== 1) throw Error('unsupported Web input journal')
    return db
  } catch (error) { db.close(); throw error }
}

function exists(runDir: string) {
  try { statSync(pathFor(runDir)); return true }
  catch (e: any) { if (e.code === 'ENOENT') return false; throw e }
}

/** A local socket frame alone is not an admission. The supervisor burns a
 * single-use journal ticket on the way IN, before any call to Codex. Never
 * grant by id alone, and never block the PTY event loop waiting on a writer. */
export function takeDialogTicket(runDir: string, identity: string, d: DialogDispatch,
    valid: (actor: string, peer: string, route: RoutePin) => boolean): boolean {
  if (!isWebClient(d?.clientUserMessageId) || !exists(runDir)) return false
  const db = new Database(pathFor(runDir), {readwrite:true})
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL')
    return db.transaction(() => {
      const row = db.query<Row,[string]>("SELECT * FROM inputs WHERE clientId=? AND state='sending'").get(d.clientUserMessageId)
      if (!row?.pin || 'codex-' + row.peer !== identity || !row.actor.startsWith('web-') ||
          Date.now() - row.updated > waitMs) return false
      const pin = JSON.parse(row.pin), body = JSON.parse(row.body)
      if (pin.identity !== identity || pin.generation !== d.generation || pin.epoch !== d.epoch ||
          pin.threadId !== d.threadId || body.payload !== d.text || body.queue !== d.queue ||
          !!body.ephemeralCwd !== !!d.freshOnly || !valid(row.actor,row.peer,body.route)) return false
      return db.run('INSERT OR IGNORE INTO dispatched(clientId) VALUES(?)',[row.clientId]).changes === 1
    }).immediate()
  } finally { db.close() }
}

function lookup(db: Database, actor: string, id: string) {
  return db.query<Row, [string, string]>('SELECT * FROM inputs WHERE actor=? AND requestId=?').get(actor, id)
}

// Never create stores or contend for a writer lock on a fleet sweep.
function read<T>(runDir: string, query: (db: Database) => T): T | undefined {
  if (!exists(runDir)) return
  const db = new Database(pathFor(runDir), { readonly: true })
  try { return query(db) } finally { db.close() }
}

/** A peer mismatch must still reach the journal and result in conflict, never
 * a new routing decision. An inaccessible store is not a negative lookup. */
export function hasDialogRequest(runDir: string, actor: string, _peer: string, requestId: string): boolean {
  return !!read(runDir, db => lookup(db, actor, requestId))
}

function busy(runDir: string, peer: string, claimOnly: boolean) {
  try {
    return !!read(runDir, db => db.query(`SELECT 1 FROM inputs WHERE peer=? AND updated>=?
      AND state NOT IN ('not-accepted','delivered','fifo') AND (?=0 OR state IN ('preparing','sending')) LIMIT 1`)
      .get(peer, Date.now() - waitMs, Number(claimOnly)))
  } catch { return true } // not safe to retire / replace an unobservable hosting
}

export function hasPendingDialog(runDir: string, peer: string): boolean {
  return busy(runDir, peer, false)
}

export function isDialogClaimed(runDir: string, peer: string): boolean {
  return busy(runDir, peer, true)
}

/** Guard for the current live hosting, including a parent
 * still being witnessed while the operator has selected a cached child. */
export function busyDialog(runDir: string, identity: string, hostToken: string,
    mode: 'operator' | 'park' | 'continue' = 'operator'): BusyDialogEntry[] {
  if (!identity.startsWith('codex-') || !hostToken || !exists(runDir)) return []
  let index: ReturnType<typeof readIndex>
  try { index = readIndex(runDir, identity) }
  catch (e: any) { if (e.code === 'ENOENT') return []; throw e }
  const b = index.intervals.at(-1)
  if (!b || b.hostToken !== hostToken || b.generation !== index.generation ||
      (index.active !== b.epoch && index.blocked !== 'subagent-view')) return []
  const rows = read(runDir, db => db.query<Row,[string,string]>(
    `SELECT * FROM inputs WHERE peer=? AND pin IS NOT NULL AND json_extract(pin,'$.threadId')=?
      AND state NOT IN ('fifo','preparing','not-accepted') AND reason IS NOT 'identity-removed'`
  ).all(b.peer, b.threadId))
  return unfinishedWeb(b, index.intervals, rows ?? [], Date.now() - waitMs, mode)
}

export const WEB_RETIRE_BLOCKED = 'Web turn, input or native queue is pending; nothing retired'

/** Synchronous under the exact hosting's input fence. Admission can precede
 * the first native item and a native queue may survive an interrupted turn. */
export function webRetirementBlocked(runDir: string, identity: string, hosting: string, continuation: boolean): boolean {
  if (!identity.startsWith('codex-')) return false
  try {
    return isDialogClaimed(runDir, identity.slice(6)) ||
      busyDialog(runDir,identity,hosting,continuation ? 'continue' : 'park').length !== 0
  } catch { return true }
}

function view(r: Row): DialogReceipt {
  const state = r.state === 'fifo' ? 'queued' : r.state === 'sending' || r.state === 'preparing' ? 'pending' : r.state
  const binding: DialogBinding | null = r.pin && JSON.parse(r.pin)
  return { version: 1, peer: r.peer, requestId: r.requestId, runtime: 'codex', state,
    ...(state === 'delivered' && r.itemAt && { at:r.itemAt }),
    ...(r.reason && { reason: r.reason }),
    ...(binding && { clientUserMessageId: r.clientId, threadId: binding.threadId }),
    ...(r.turnId && { turnId: r.turnId }), ...(r.itemId && { itemId: r.itemId }) }
}

// A private, synchronous classification hint for transcript readers. No text,
// sender path, bearer, socket or RPC authority. A resumed queue item retains
// the original generation and epoch; the actual turn is learned at ingestion.
function project(runDir: string, r: Row) {
  const b: DialogBinding = JSON.parse(r.pin!)
  const path = join(runDir, 'dialog', b.identity, 'inputs', r.clientId + '.json')
  const data = JSON.stringify({
    version: 1, identity: b.identity, generation: b.generation, epoch: b.epoch, threadId: b.threadId,
    clientUserMessageId: r.clientId, requestId: r.requestId,
    sha256: createHash('sha256').update(JSON.parse(r.body).payload).digest('hex'),
    ...(r.turnId && { turnId: r.turnId }), ...(r.itemId && { itemId: r.itemId }),
  })
  try { if (readFileSync(path, 'utf8') === data) return }
  catch (e: any) { if (e.code !== 'ENOENT') throw e }
  writeFileAtomic(path, data)
}

function reconcile(db: Database, runDir: string, r: Row): DialogReceipt {
  if (r.state === 'delivered') {
    project(runDir, r) // repair a crash after the SQLite commit
    return view(r)
  }
  if (r.state === 'not-accepted' || r.state === 'fifo') return view(r)
  const late = Date.now() - r.updated >= waitMs
  // A poll can observe the native item while the submitter still awaits its
  // RPC reply. Do not commit a turn until its expectedTurnId can be checked.
  // After a crash, a late poll (or the M3 recovery path) can still reconcile.
  if ((r.state === 'preparing' || r.state === 'sending') && !late) return view(r)
  // A prepare timeout used to go to native-unconfirmed even before the
  // write-ahead claim. Close only that pristine record. This UPDATE races
  // the claim itself, not a later ticket check: exactly one can win.
  if (r.pin === null && ((r.state === 'preparing' && r.reason === null) ||
      (r.state === 'review' && r.reason === 'native-unconfirmed'))) {
    const closed = db.transaction(() => {
      const { changes } = db.run(`UPDATE inputs SET state='not-accepted',reason='prepare-failed'
        WHERE clientId=? AND state=? AND reason IS ? AND updated=?
          AND pin IS NULL AND baseline IS NULL AND queueId IS NULL AND turnId IS NULL
          AND itemId IS NULL AND inputOffset IS NULL AND itemAt IS NULL
          AND NOT EXISTS (SELECT 1 FROM dispatched WHERE clientId=inputs.clientId)`,
        [r.clientId, r.state, r.reason, r.updated])
      // A pre-upgrade CLI suspended between INSERT and SELECT might read
      // our refusal as its expected claim state. Fence even that writer in
      // the same commit: it must observe zero changed rows and skip RPC.
      if (changes) db.exec(`CREATE TRIGGER IF NOT EXISTS closed_preparation
        BEFORE UPDATE OF state ON inputs WHEN OLD.state='not-accepted'
          AND OLD.reason='prepare-failed' AND NEW.state='sending'
        BEGIN SELECT RAISE(IGNORE); END`)
      return changes
    }).immediate()
    if (closed || r.state === 'review') return view(lookup(db, r.actor, r.requestId)!)
  }
  if (r.pin) {
    const binding: DialogBinding = JSON.parse(r.pin)
    const { payload, queue } = JSON.parse(r.body)
    let bindings: DialogBinding[]
    try {
      // A worker can accumulate many thousands of disjoint roots. Verify
      // only the candidate file(s), not every historical file on each poll.
      bindings = readIndex(runDir, binding.identity).intervals.filter(b =>
        b.threadId === binding.threadId && (queue || b.epoch === binding.epoch) && verifiedBinding(b))
    }
    catch { bindings = [] } // unreadable pins mean no proof; never redispatch
    const evidence = inputProof({
      binding, payload, queue, offset: r.baseline, clientUserMessageId: r.clientId, turnId: r.turnId ?? undefined,
    }, bindings)
    if (evidence.state === 'delivered') {
      db.run(`UPDATE inputs SET state='delivered', reason=NULL, turnId=?, itemId=?, inputOffset=?, itemAt=?, updated=?
        WHERE clientId=? AND state=?`, [evidence.turnId, evidence.itemId, evidence.offset, evidence.at ?? null, Date.now(), r.clientId, r.state])
      const current = lookup(db, r.actor, r.requestId)!
      if (current.state === 'delivered') project(runDir, current)
      return view(current)
    }
    if (evidence.state === 'conflict') {
      db.run(`UPDATE inputs SET state='review', reason='conflicting-native-input'
        WHERE clientId=? AND state=?`, [r.clientId, r.state])
      return view(lookup(db, r.actor, r.requestId)!)
    }
  }
  if (late && r.state !== 'review') {
    // A contradictory, unpinned record isn't a recoverable preparation.
    db.run(`UPDATE inputs SET state='review',reason=? WHERE clientId=? AND state=? AND updated=?`,
      [r.pin ? 'native-unconfirmed' : 'dispatch-uncertain', r.clientId, r.state, r.updated])
    return view(lookup(db, r.actor, r.requestId)!)
  }
  return view(r)
}

/** Public input events require a settled receipt for this exact actor and
 * item, not merely a matching pre-RPC classification file. A racing request
 * in 'sending' stays invisible; the caller can independently poll status. */
export function acceptedRequest(runDir:string, actor:string, b:DialogBinding, offset:number,
    client:string, turn:string, item:string, text:string, at:number) {
  const id = requestForClient(runDir,b.peer,client,b.threadId,turn,item,text,{binding:b,offset})
  if (!id) return
  let row = read(runDir, db => lookup(db,actor,id))
  if (row?.clientId !== client || row.peer !== b.peer) return
  if (row.state !== 'delivered') {
    const db = open(runDir)
    try {
      reconcile(db,runDir,row)
      row = lookup(db,actor,id)
    } finally { db.close() }
  }
  if (row?.state === 'delivered' && row.inputOffset === offset && row.turnId === turn &&
      row.itemId === item && row.itemAt === at) return id
}

export function retireDialogRequests(runDir:string, identity:string) {
  if (!exists(runDir)) return
  const db = open(runDir)
  try {
    db.run("UPDATE inputs SET state='review',reason='identity-removed' WHERE peer=? AND state IN ('preparing','sending','queued','pending','fifo')",
      [identity.slice(6)])
  } finally { db.close() }
}

/** Classification, NOT an acceptance proof. A reader of a pinned root may
 * observe the Web input before the RPC reply, even if it quotes a full IAP. */
export function requestForClient(
  runDir: string, peer: string, clientUserMessageId: string, threadId: string, turnId: string, itemId: string, text?: string,
  observation?: { binding: DialogBinding; offset: number },
): string | undefined {
  if (!isWebClient(clientUserMessageId) || ![threadId, turnId, itemId].every(isDeliveryUuid)) return
  return read(runDir, db => {
    const r = db.query<Row, [string, string]>('SELECT * FROM inputs WHERE peer=? AND clientId=?').get(peer, clientUserMessageId)
    if (!r?.pin || r.state === 'not-accepted' || r.reason === 'conflicting-native-input' ||
        (r.turnId && r.turnId !== turnId) || (r.itemId && r.itemId !== itemId) ||
        (text !== undefined && JSON.parse(r.body).payload !== text)) return
    const pin: DialogBinding = JSON.parse(r.pin)
    if (pin.threadId !== threadId) return
    if (observation) {
      const { binding: b, offset } = observation
      if (typeof text !== 'string' || !Number.isSafeInteger(offset) || offset < r.baseline ||
          (r.inputOffset !== null && r.inputOffset !== offset)) return
      // The caller verified this exact file and line before projection.
      // A queue resume additionally needs the originally submitted epoch.
      const queue = JSON.parse(r.body).queue
      const bindings = b.epoch === pin.epoch || !queue ? [b] : readIndex(runDir, pin.identity).intervals
      if (!proofWindows(pin, queue, bindings).some(w => w.epoch === b.epoch && w.generation === b.generation &&
          w.threadId === b.threadId && w.path === b.path && w.fileKey === b.fileKey &&
          offset >= w.from && offset < (w.to ?? w.observedTo ?? w.from))) return
    }
    return r.requestId
  })
}

export async function dialogInput(args: Request): Promise<DialogReceipt> {
  const { actor, peer, runDir, requestId, input } = args
  const reject = (reason: string, state: 'not-accepted' | 'conflict' = 'not-accepted'): DialogReceipt =>
    ({ version: 1, peer, requestId, state, reason })
  if (!actor.startsWith('web-') || !isValidName(actor.slice(4)) || !isValidName(peer) || !isDeliveryUuid(requestId))
    return reject('invalid-request')
  if (!input && !exists(runDir)) return reject('unknown-id')
  const db = open(runDir)
  try {
    const get = () => lookup(db, actor, requestId)
    // The immutable retry tuple includes upload paths in the order supplied.
    // After admission do not open the sender's files again (they may be gone).
    const digest = input && createHash('sha256').update(JSON.stringify(
      [peer, input.message, input.attachments, input.queue])).digest('hex')
    const existing = (): DialogReceipt | undefined => {
      const r = get()
      if (!r) return
      if (r.peer !== peer || (input && digest !== r.digest)) return reject('request-id-conflict', 'conflict')
      return reconcile(db, runDir, r)
    }
    const prior = existing()
    if (prior) return prior
    if (!input || !digest) return reject('unknown-id')
    const clientId = newWebClient(), now = Date.now()
    // INSERT wins admission before any asynchronous work (including wake).
    // Keep terminal validation failures stable across lost CLI receipts too.
    const insert = (body: string, state: Row['state'], reason: string | null) =>
      db.run(`INSERT INTO inputs(actor,requestId,peer,digest,clientId,body,state,reason,created,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(actor,requestId) DO NOTHING`,
        [actor, requestId, peer, digest, clientId, body, state, reason, now, now]).changes
    const invalid = (reason: string) => {
      insert('{}', 'not-accepted', reason)
      return existing()!
    }
    if (typeof input.queue !== 'boolean' || !Array.isArray(input.attachments)) return invalid('invalid-input')
    const { ephemeral } = args
    if (ephemeral && (ephemeral.cfg.supervisorRunDir !== runDir || !ephemeral.cwd)) return invalid('invalid-ephemeral-target')
    // A stateless worker ALWAYS serializes at M3. Native queueing into
    // another job's hosting, even if requested, would merge their contexts.
    const queue = !ephemeral && input.queue
    let copies: ReturnType<typeof webPayload>
    try { copies = webPayload(args.env, peer, input.message, input.attachments) }
    catch { return invalid('invalid-input-or-attachment') }
    const body = JSON.stringify({ ...copies, queue, ephemeralCwd: ephemeral?.cwd, route:args.route })
    if (ephemeral) {
      // Link the FIFO pointer before COMMIT. Drain takes the same SQLite
      // write lock before inspecting a pointer, so it sees either the whole
      // admission or a harmless orphan after a rolled-back/crashed enqueue.
      const inserted = db.transaction(() => {
        if (!insert(body, 'fifo', 'ephemeral-fifo')) return false
        enqueueEphemeralTask(ephemeral.cfg, 'codex-' + peer, {
          task: '', dialogClientId: clientId, explicitRuntime: true, suppressInitialPrompt: true,
        })
        return true
      }).immediate()
      if (!inserted) return existing()!
      try { ephemeral.kick?.() } catch { /* supervise will drain durable custody */ }
      return view(get()!)
    }
    if (!insert(body, 'preparing', null)) return existing()!
    // A suspended writer may resume after status already closed its row.
    // Never let submit use a terminal state as the expected claim state.
    const row = get()!
    if (row.state !== 'preparing') return view(row)
    return await submit(db, args, row)
  } finally { db.close() }
}

/** Only the FIFO consumer may promote 'fifo'. A duplicate pointer, an orphan
 * of a failed enqueue, or a lost unlink after an RPC never reaches wake. */
export async function consumeDialog(args: Pick<Request, 'runDir' | 'env' | 'peer' | 'dispatch'> & {
  clientId: string
  prepare: (cwd: string) => Promise<DialogBinding | undefined>
}): Promise<boolean> {
  if (!exists(args.runDir)) throw Error('Web input journal unavailable')
  const db = open(args.runDir)
  try {
    const row = db.transaction(() =>
      db.query<Row, [string]>('SELECT * FROM inputs WHERE clientId=?').get(args.clientId)).immediate()
    if (!row || row.peer !== args.peer) return true
    if (row.state !== 'fifo') {
      // Under the exclusive personality lock with no live hosting: this is
      // a crash after the write-ahead claim, not another delivery attempt.
      if (row.state === 'sending') {
        db.run(`UPDATE inputs SET state='review',reason='dispatch-uncertain'
          WHERE clientId=? AND state='sending'`, [row.clientId])
        reconcile(db, args.runDir, lookup(db, row.actor, row.requestId)!)
      }
      return true
    }
    const cwd = JSON.parse(row.body).ephemeralCwd
    if (!cwd) throw Error('unbound Web FIFO item')
    const pin = await args.prepare(cwd)
    if (!pin || pin.cwd !== cwd) return false // safe pre-RPC retry
    await submit(db, { ...args, prepare: async () => pin }, row)
    return true
  } finally { db.close() }
}

/** undefined means the hosting is NOT a Web job: retain legacy arming.
 * A Web job can complete without a single model tool call, so supervision
 * must reconcile it even if the sender has stopped polling its receipt. */
export function ephemeralDialogDone(runDir: string, peer: string): boolean | undefined {
  try {
    if (!exists(runDir)) return
    const identity = 'codex-' + peer
    const pid = readPidFile(runDir, identity)
    if (!pid?.token) return
    let row = read(runDir, db => db.query<Row, [string, string]>(
      `SELECT * FROM inputs WHERE peer=? AND json_extract(pin,'$.hostToken')=?
        AND json_extract(body,'$.ephemeralCwd') IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
      .get(peer, 'host:' + pid.pid + ' ' + pid.token))
    if (!row || JSON.parse(row.pin!).generation !== readIndex(runDir, identity).generation) return
    if (row.state !== 'delivered') {
      if (row.state === 'not-accepted') return false
      const db = open(runDir)
      try {
        reconcile(db, runDir, row)
        row = lookup(db, row.actor, row.requestId)!
      } finally { db.close() }
    }
    if (row.state !== 'delivered') return false
    const b = activeBinding(runDir, identity)
    if (!b?.fileKey || b.observedTo !== beforeInput(b)) return false
    const proof = inputProof({
      binding: JSON.parse(row.pin!), payload: JSON.parse(row.body).payload, queue: false,
      offset: row.baseline, clientUserMessageId: row.clientId, turnId: row.turnId!, checkCompletion: true,
    }, [b])
    return proof.state === 'delivered' && proof.itemId === row.itemId && proof.completed === true
  } catch { return false }
}

async function submit(db: Database, args: Pick<Request, 'peer' | 'env' | 'runDir' | 'prepare' | 'dispatch'>,
    row: Row): Promise<DialogReceipt> {
  const { peer, runDir } = args
  const { clientId } = row
  const copies = JSON.parse(row.body)
  const queue = copies.queue
  const get = () => lookup(db, row.actor, row.requestId)
  let b: DialogBinding
  let offset: number
  try {
    b = await args.prepare()
    if (b.identity !== 'codex-' + peer || b.peer !== peer || !isDeliveryUuid(b.threadId) ||
        !b.generation || !b.epoch || !b.hostToken || !b.tuiToken || !b.ownerToken) throw Error('wrong binding')
    verifyWebCopies(args.env, peer, copies.attachments)
    offset = beforeInput(b)
  } catch {
    db.run(`UPDATE inputs SET state='not-accepted',reason='prepare-failed' WHERE clientId=? AND state=?`, [clientId, row.state])
    return view(get()!)
  }
  // Write-ahead claim: after this commit, even writer death before the RPC
  // is indistinguishable from an attempted send. Status only reads evidence.
  const claim = db.run(`UPDATE inputs SET state='sending',reason=NULL,pin=?,baseline=?,updated=?
    WHERE clientId=? AND state=?`, [JSON.stringify(b), offset, Date.now(), clientId, row.state])
  if (!claim.changes) return view(get()!)
  try { project(runDir, get()!) }
  catch {
    db.run(`UPDATE inputs SET state='not-accepted',reason='classification-unavailable' WHERE clientId=? AND state='sending'`, [clientId])
    return view(get()!)
  }
  let reply: DialogReply
  try {
    reply = await args.dispatch({ generation: b.generation, epoch: b.epoch, threadId: b.threadId,
      clientUserMessageId: clientId, text: copies.payload, queue, ...(row.state === 'fifo' ? { freshOnly: true } : {}) })
  } catch { reply = { state: 'uncertain' } }
  const accepted = reply?.state === 'accepted' && !queue && isDeliveryUuid(reply.turnId)
  const queued = reply?.state === 'queued' && queue && !!reply.queueId
  const state = accepted ? 'pending' : queued ? 'queued' : reply?.state === 'refused' ? 'not-accepted' : 'review'
  const reason = state === 'review' ? 'dispatch-uncertain' : state === 'not-accepted' ? 'dispatch-refused' : null
  db.run(`UPDATE inputs SET state=?,reason=?,turnId=?,queueId=?,updated=?
    WHERE clientId=? AND state='sending'`,
    [state, reason, accepted ? reply.turnId! : null, queued ? reply.queueId! : null, Date.now(), clientId])
  return reconcile(db, runDir, get()!)
}

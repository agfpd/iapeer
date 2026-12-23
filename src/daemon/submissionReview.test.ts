import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { composeFirstMessage, loadLifecycleConfig } from '../lifecycle/index.ts'
import { writeAcceptance } from '../launch/acceptanceStore.ts'
import { upsertPeer } from '../registry/index.ts'
import { NoticeBoard } from './notices.ts'
import { submissions } from './submissions.ts'
import { SubmissionStore } from './submissionStore.ts'
import { nativeHash, lateClaudeInput } from './submissionReview.ts'

async function fixture(run: (ctx: ReturnType<typeof setup>) => Promise<void>) {
  const root = realpathSync(mkdtempSync('/tmp/review-'))
  const ctx = setup(root)
  try {
    await upsertPeer({ ...ctx.p.caller, intelligence: 'natural', cwd: ctx.p.senderCwd }, { env: ctx.env })
    await upsertPeer(
      { personality: 'one', runtime: 'codex', intelligence: 'artificial', cwd: ctx.p.cwd },
      { env: ctx.env },
    )
    await run(ctx)
  } finally {
    ctx.db.close()
    rmSync(root, { recursive: true, force: true })
  }
}
function setup(root: string) {
  const env = {
    HOME: root,
    IAPEER_ROOT: join(root, 'iap'),
    IAPEER_TEST_SANDBOX: '1',
    IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'),
    IAPEER_COMPOSER_QUEUE_POLL_MS: '10',
  }
  const cfg = loadLifecycleConfig(env)
  const db = new SubmissionStore(cfg.stateDir)
  const p = {
    caller: { personality: 'owner', runtime: 'telegram' },
    senderCwd: join(root, 'owner'),
    cwd: join(root, 'one'),
    input: { personality: 'one', message: 'test' },
  }
  return { env, cfg, db, p, board: new NoticeBoard({ env }) }
}
const id = (n: number) => 'v2:' + n + ':' + randomUUID()
const owner = 'telegram-owner'
async function until(done: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (done()) return
    await Bun.sleep(10)
  }
  expect(done()).toBe(true)
}

test('actual worker: one retry on typed refusal; no retry on identical error after uncertain wake; tail advances', () =>
  fixture(async ({ cfg, env, db, p, board }) => {
    const first = id(1),
      second = id(2),
      last = id(3)
    for (const rid of [first, second, last]) db.admit(owner, rid, p)
    const seen: string[] = []
    const s = submissions(
      cfg,
      env,
      {
        env,
        wake: async () => {
          const head = (db.outstanding() as any[]).find((r) => r.state === 'sending')
          seen.push(head.requestId)
          return {
            status: 'FAILED',
            woke: false,
            reason: 'same error',
            ...(head.requestId === first ? { inputStarted: false as const } : {}),
          }
        },
      },
      () => {},
      async () => {},
      board,
    )
    const stop = s.start()
    try {
      await until(() => db.depth('one') === 0)
      expect(seen).toEqual([first, first, second, last])
      expect(db.status(owner, first).reason).toBe('refused-before-input')
      expect(db.status(owner, second).reason).toBe('route-unconfirmed')
      expect(s.queue.behind?.('one')).toBe(false)
      expect(s.queue.hasPending?.('codex-one')).toBe(false)
    } finally {
      await stop()
    }
    const close = submissions(
      cfg,
      env,
      { env },
      () => {},
      async () => {},
      board,
    ).start()
    try {
      await until(() => board.list('operator').length === 3)
      expect(board.list('owner')).toHaveLength(0)
      expect(db.outstanding()).toHaveLength(3)
    } finally {
      await close()
    }
  }))

test('late Claude exact input settles across restart; quotes, wrong hash and legacy ambiguity do not', () =>
  fixture(async ({ cfg, env, db, p, board }) => {
    const rendered = 'unique\n[iapeer taskId=' + randomUUID() + ']'
    const hash = nativeHash(rendered)
    const a = id(1),
      b = id(2)
    const w = db.register('fixture')
    for (const rid of [a, b]) {
      db.admit(owner, rid, p)
      expect(db.claim(w, rid)).toBe(true)
      db.finish(w, rid, 'review', 'native-unconfirmed', 'claude', undefined, rid === a ? undefined : hash)
    }
    db.unregister(w)
    const dir = join(env.HOME, '.claude/projects', p.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const line = (type: string, content: string) =>
      JSON.stringify({ type, message: { content }, timestamp: new Date().toISOString() }) + '\n'
    const file = join(dir, 'session.jsonl')
    writeFileSync(file, line('assistant', rendered) + line('user', 'quoted: ' + rendered))
    expect(lateClaudeInput(p.cwd, 0, hash, env)).toBe(false)
    expect(db.resolveNativeHash(b, 'wrong')).toBe(false)
    writeFileSync(file, line('user', rendered))
    const stop = submissions(
      cfg,
      env,
      { env },
      () => {},
      async () => {},
      board,
    ).start()
    try {
      await until(() => db.status(owner, b).state === 'delivered')
      expect(db.status(owner, a).state).toBe('review')
      expect(board.list('operator').map((r) => r.errorType)).toEqual([a])
      expect(db.admit(owner, b, p).state).toBe('delivered')
    } finally {
      await stop()
    }
  }))

test('actual cold composition: only the captured seed and complete native paste settle after restart', () =>
  fixture(async ({ cfg, env, db, p, board }) => {
    const seed = 'Прочитай «Хендофф — активные нити» и продолжай по существу.'
    mkdirSync(join(p.cwd, '.iapeer'), { recursive: true })
    const profile = join(p.cwd, '.iapeer', 'peer-profile.json')
    const writeProfile = (initial_prompt: string) =>
      writeFileSync(profile, JSON.stringify({ personality: 'one', default_runtime: 'claude', initial_prompt }))
    writeProfile(seed)
    const rid = id(1)
    db.admit(owner, rid, p)
    let actual = ''
    const stop = submissions(
      cfg,
      env,
      {
        env,
        selectAgentRuntime: () => ({ ok: true, value: { runtime: 'claude', eligible: true } }),
        wake: async (req) => {
          actual = composeFirstMessage(p.cwd, req.task, true)
          req.captureClaudeInput?.(actual)
          return { status: 'FAILED', woke: false, reason: 'model-did-not-process-task' }
        },
      },
      () => {},
      async () => {},
      board,
    ).start()
    try {
      await until(() => db.status(owner, rid).state === 'review')
      expect(db.status(owner, rid).reason).toBe('native-unconfirmed')
    } finally {
      await stop()
    }
    expect(actual.startsWith(seed + '\n\n<iap ')).toBe(true)
    expect(actual).toContain('[iapeer taskId=')
    writeProfile('changed after launch')
    const dir = join(env.HOME, '.claude/projects', p.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.jsonl')
    const paste = (text: string) =>
      '\n\n<pasted_content id="b627">\n' + text.replace(']</msg>', ']\n</msg>') + '\n</pasted_content>\n'
    const line = (content: string) =>
      JSON.stringify({ type: 'user', message: { role: 'user', content }, timestamp: new Date().toISOString() }) + '\n'
    for (const wrong of [
      paste(actual.slice(seed.length + 2)),
      paste(actual.replace(seed, 'changed after launch')),
      'quote: ' + paste(actual),
      paste(actual) + ' trailing',
      paste(paste(actual)),
      paste(actual).replace('</pasted_content>', '</pasted_content id="999">'),
      paste(actual.replace('taskId=', 'taskId=0')),
    ]) {
      writeFileSync(file, line(wrong))
      expect(lateClaudeInput(p.cwd, 0, nativeHash(actual), env)).toBe(false)
    }
    writeFileSync(file, line(paste(actual)))
    const close = submissions(
      cfg,
      env,
      { env },
      () => {},
      async () => {},
      board,
    ).start()
    try {
      await until(() => db.status(owner, rid).state === 'delivered')
      expect(db.status(owner, rid).runtime).toBe('claude')
    } finally {
      await close()
    }
  }))

test(
  'an expired operator board notice is not raised again on each sweep',
  () =>
    fixture(async ({ cfg, env, db, p }) => {
      const w = db.register('old')
      const rid = id(1)
      db.admit(owner, rid, p)
      db.claim(w, rid)
      db.finish(w, rid, 'review', 'native-unconfirmed', 'claude')
      db.unregister(w)
      const board = new NoticeBoard({ env, ttlMs: 20 })
      let raises = 0
      const stop = submissions(
        cfg,
        env,
        { env },
        () => {},
        async () => {},
        {
          raise: (input) => {
            raises++
            return board.raise(input)
          },
        },
      ).start()
      try {
        await until(() => raises === 1)
        await Bun.sleep(5350)
        expect(board.size()).toBe(0)
        expect(raises).toBe(1)
        expect(db.status(owner, rid).state).toBe('review')
      } finally {
        await stop()
      }
    }),
  10000,
)

test('Codex late receipt matches both delivery ID and destination after restart, not adjacent reviews', () =>
  fixture(async ({ cfg, env, db, p, board }) => {
    const w = db.register('old')
    const a = id(1),
      b = id(2)
    for (const rid of [a, b]) {
      db.admit(owner, rid, p)
      expect(db.claim(w, rid)).toBe(true)
      const deliveryId = randomUUID()
      db.finish(w, rid, 'review', 'native-pending', 'codex', deliveryId)
      writeAcceptance(cfg.supervisorRunDir!, {
        id: deliveryId,
        identity: rid === a ? 'codex-other' : 'codex-one',
        token: 'fixture',
        home: env.HOME,
        cwd: p.cwd,
        message: p.input.message,
        snapshot: { offsets: [], historyOffset: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        writerPid: 0,
        writerToken: null,
        status: 'delivered',
      })
    }
    db.unregister(w)
    const close = submissions(
      cfg,
      env,
      { env },
      () => {},
      async () => {},
      board,
    ).start()
    try {
      await until(() => db.status(owner, b).state === 'delivered')
      expect(db.status(owner, a).state).toBe('review')
      expect(db.depth('one')).toBe(0)
    } finally {
      await close()
    }
  }))

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexReceiptBaseline } from './codexDelivery.ts'
import { submissionId } from './codexHistory.ts'

let home: string, path: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codex-history-'))
  path = join(home, 'history.jsonl')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const row = (text: string, session_id = 'root') => JSON.stringify({ session_id, text }) + '\n'

test('83 independent baselines reuse one suffix, even in reverse order', () => {
  const texts = Array.from({ length: 83 }, (_, i) => 'да 🕐 ' + i)
  const offsets: number[] = []
  let data = ''
  for (const text of texts) {
    offsets.push(Buffer.byteLength(data))
    data += row(text)
  }
  writeFileSync(path, data)
  const parse = spyOn(JSON, 'parse')
  let calls = 0, ids
  try {
    ids = [...texts.keys()].reverse().concat([...texts.keys()]).map(i => submissionId(path, offsets[i], texts[i], true))
    calls = parse.mock.calls.length
  } finally { parse.mockRestore() }
  expect(ids).toEqual(Array(166).fill('root'))
  expect(calls).toBeGreaterThan(0)
  expect(calls).toBeLessThanOrEqual(83 + 166) // one index pass + one exact recheck per lookup
})

test('uniqueness after the exact byte boundary, including duplicates in earlier extensions', () => {
  const first = row('да'), second = row('  д\rа\n', 'peer'), last = row('да', 'peer')
  writeFileSync(path, first + second + last)
  const lastAt = Buffer.byteLength(first + second)
  expect(submissionId(path, lastAt, 'да')).toBe('peer')
  expect(submissionId(path, 0, 'да')).toBeUndefined()
  expect(submissionId(path, Buffer.byteLength(first), 'да')).toBeUndefined()
  expect(submissionId(path, lastAt, 'да')).toBe('peer')
  expect(submissionId(path, lastAt + 1, 'да')).toBeUndefined()
  expect(submissionId(path, Buffer.byteLength(first + second + last), 'да')).toBeNull()
  expect(submissionId(path, lastAt, 'д')).toBeNull()
})

test('changed evidence is re-read on same-size rewrite, rotation, append and damage', () => {
  const original = row('да')
  writeFileSync(path, original)
  const lookup = () => submissionId(path, 0, 'да', true)
  utimesSync(path, 10, 10)
  expect(lookup()).toBe('root')
  writeFileSync(path, row('ой'))
  utimesSync(path, 10, 10)
  expect(lookup()).toBeNull()
  renameSync(path, path + '.old')
  writeFileSync(path, row('да', 'peer'))
  utimesSync(path, 10, 10)
  expect(lookup()).toBe('peer')
  appendFileSync(path, original)
  expect(lookup()).toBeUndefined()
  for (const bad of ['{', '{\n', '{}\n', '{"text":"да"}\n', Buffer.from([255, 10])]) {
    writeFileSync(path, original)
    appendFileSync(path, bad)
    expect(lookup()).toBeUndefined()
    appendFileSync(path, '\n' + original)
    expect(submissionId(path, Buffer.byteLength(original) + Buffer.byteLength(bad) + 1, 'да')).toBe('root')
  }
})

test('an in-flight name replacement cannot supply or cache a receipt from the old descriptor', () => {
  writeFileSync(path, row('да'))
  const parse = JSON.parse
  const spy = spyOn(JSON, 'parse').mockImplementationOnce(line => {
    renameSync(path, path + '.old')
    writeFileSync(path, row('да', 'peer'))
    return parse(line)
  })
  try { expect(submissionId(path, 0, 'да')).toBeUndefined() }
  finally { spy.mockRestore() }
  expect(submissionId(path, 0, 'да')).toBe('peer')
})

test('delivered proof can cross 2 MiB; landed/submitted remain bounded even with a warm index', () => {
  const file = join(home, 'sessions', 'rollout-root.jsonl')
  mkdirSync(join(home, 'sessions'))
  const receipt = codexReceiptBaseline(home, home, 'да')
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'root', cwd: home } }) + '\n' +
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'да' }] } }) + '\n')
  writeFileSync(path, row('да') + row('🕐'.repeat(1024)).repeat(513))
  expect(receipt.session()?.ref?.rolloutId).toBe('root')
  expect(receipt.landed()).toBe(false)
  expect(receipt.submitted()).toBe(false)
  appendFileSync(path, row('да', 'peer'))
  expect(receipt.session()).toBeUndefined()
})

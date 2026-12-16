import { expect, spyOn, test } from 'bun:test'
import * as cp from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureWithRollout, codexReceiptBaseline } from './codexDelivery.ts'

const line = (row: unknown) => JSON.stringify(row) + '\n'
const message = 'full envelope\n[iapeer deliveryId=6a25ffac-7578-481c-b570-41f21efa6aab]'
const input = line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] } })

test('only the current pre-paste capture may pin; late callbacks, errors and ambiguous lsof never bind', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'binding-')))
  const spy = spyOn(cp, 'execFile')
  try {
    mkdirSync(join(home, 'sessions'))
    const file = join(home, 'sessions/rollout-original.jsonl')
    const sibling = join(home, 'sessions/rollout-neighbor.jsonl')
    const meta = (id: string) => line({ type: 'session_meta', payload: { id, cwd: home } })
    writeFileSync(file, meta('original'))
    writeFileSync(sibling, meta('neighbor'))
    const listing = 'p123\nn' + file + '\n'
    let complete!: (error: Error | null, stdout: string, stderr: string) => void
    let kills = 0
    spy.mockImplementation(((...args: any[]) => {
      complete = args.at(-1)
      return { exitCode: null, kill() { kills++ } }
    }) as unknown as typeof cp.execFile)
    const probe = () => captureWithRollout(async () => 'ready', 123, home, home)
    const late = await probe()
    expect(late).toEqual({ state: 'ready', pin: undefined })
    expect(kills).toBe(1)
    const previous = complete
    const next = probe()
    previous(null, listing, '')
    expect((await next).pin).toBeUndefined()
    for (const [err, out, warning] of [
      [new Error('exit 1'), listing, ''], [null, listing, 'partial'],
      [null, listing.trimEnd(), ''], [null, listing + 'n' + sibling + '\n', ''],
    ] as const) {
      const result = probe()
      complete(err, out, warning)
      expect((await result).pin).toBeUndefined()
    }
    const saved = codexReceiptBaseline(home, home, message).snapshot
    const result = probe()
    complete(null, listing, '')
    const { pin } = await result
    expect(pin?.rolloutId).toBe('original')
    const receipt = () => codexReceiptBaseline(home, home, message, { ...saved, ...pin })
    appendFileSync(sibling, input)
    expect(receipt().landed()).toBe(false)
    appendFileSync(file, input)
    expect(receipt().landed()).toBe(true)
    writeFileSync(join(home, 'history.jsonl'), line({ session_id: 'neighbor', text: message }))
    expect(receipt().landed()).toBe(false)
    writeFileSync(join(home, 'history.jsonl'), line({ session_id: 'original', text: message }))
    expect(receipt().submitted()).toBe(true)
    writeFileSync(file, meta('neighbor') + input)
    expect(receipt().landed()).toBe(false)
    renameSync(file, file + '.old')
    writeFileSync(file, meta('original') + input)
    expect(receipt().landed()).toBe(false)
    expect(receipt().submitted()).toBe(false)
  } finally {
    spy.mockRestore()
    rmSync(home, { recursive: true, force: true })
  }
})

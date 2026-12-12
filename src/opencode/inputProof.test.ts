import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { opencodeInputProof } from './inputProof.ts'

test('OpenCode custody joins exact host launch/session/message across rotation, not repeated text or line order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iap-oc-proof-'))
  const journal = join(dir, 'events.jsonl')
  const id = 'opencode-probe'
  const native = { launchID: 'new', sessionID: 'ses_one', messageID: 'msg_2' }
  const row = (type: string, properties: unknown, edges: object = {}) => ({ identity: id,
    launchID: native.launchID, sessionID: native.sessionID, time: 100, type, properties, ...edges })
  const write = (file: string, data: unknown[]) => writeFileSync(file, data.map(x => JSON.stringify(x)).join('\n') + '\n')
  const user = (messageID: string) => row('message.updated', { info: { role: 'user', id: messageID } })
  const text = (messageID: string) => row('message.part.updated', { part: { type: 'text', messageID, text: 'identical' } })
  const terminal = (parentID: string) => row('message.updated', { info: { role: 'assistant', parentID, time: { completed: 1 }, finish: 'stop' } })
  try {
    write(journal + '.1', [user('msg_1'), text('msg_1'), terminal('msg_1'), text(native.messageID)])
    write(journal, [{ ...user(native.messageID), launchID: 'retired' }, terminal('different')])
    expect(opencodeInputProof(dir, id, native, 'identical')).toEqual({ landed: false, started: false, completed: false })
    write(journal, [{ ...terminal(native.messageID), sessionID: 'ses_other' }, user(native.messageID)])
    expect(opencodeInputProof(dir, id, native, 'identical')).toEqual({ landed: true, started: false, completed: false })
    write(journal, [terminal(native.messageID), user(native.messageID)])
    expect(opencodeInputProof(dir, id, native, 'identical')).toEqual({ landed: true, started: true, completed: true })
    expect(opencodeInputProof(dir, id, native, 'different').landed).toBe(false)
    expect(opencodeInputProof(dir, id, native, 'identical', 100).completed).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

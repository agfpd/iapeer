import { join } from 'node:path'
import { readJournalTail } from './journal.ts'
import type { OpencodeInputRef } from './control.ts'

/** Journal observations can be reordered/repeated. Join by native IDs and
 * generation, not text, wall clock, or line order. Missing proof stays unknown. */
export function opencodeInputProof(dir: string, identity: string, ref: OpencodeInputRef, expectedText?: string, beforeMs?: number) {
  let user = false, text = expectedText === undefined, started = false, completed = false
  for (const raw of readJournalTail(join(dir, 'events.jsonl'), 16 * 1024 * 1024).text.split('\n')) {
    if (!raw) continue
    let row
    try { row = JSON.parse(raw) } catch { continue }
    if (row.identity !== identity || row.launchID !== ref.launchID || row.sessionID !== ref.sessionID ||
        (beforeMs !== undefined && !(row.time < beforeMs))) continue
    const info = row.properties?.info, part = row.properties?.part
    if (row.type === 'message.part.updated' && part?.messageID === ref.messageID &&
        part.type === 'text' && part.text === expectedText) text = true
    if (row.type !== 'message.updated') continue
    if (info?.role === 'user' && info.id === ref.messageID) user = true
    if (info?.role === 'assistant' && info.parentID === ref.messageID) {
      started = true
      if (info.time?.completed && !info.error && ['stop','length','content-filter'].includes(info.finish)) completed = true
    }
  }
  return { landed: user && text, started: user && text && started, completed: user && text && completed }
}

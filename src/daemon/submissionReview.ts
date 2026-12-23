import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { compactDoneBaseline } from '../transport/index.ts'
import { readSessionSlices } from './sessionfiles.ts'

// Bind to the actual rendering (including the unique failover task marker).
// A later state-review, tool result, queue operation or quoted text is not input.
export function nativeHash(rendered: string) {
  // Claude may put the closing msg tag on its own line. Normalize
  // ONLY this separator following the final task marker, never the seed.
  const text = rendered
    .replaceAll('\r', '')
    .trim()
    .replace(/(\[iapeer taskId=[a-f0-9-]{36}\])\n<\/msg>\n<\/iap>$/, '$1</msg>\n</iap>')
  return createHash('sha256').update(text).digest('hex')
}

export function lateClaudeInput(cwd: string, created: number, hash: string, env: NodeJS.ProcessEnv) {
  const files = compactDoneBaseline('claude', cwd, { env }).files.flatMap(({ path }) => {
    try {
      const mtime = statSync(path).mtimeMs
      return mtime >= created ? [{ path, mtime }] : []
    } catch {
      return []
    }
  })
  // Bounded positive probe. Missing/rotated evidence never licenses replay.
  for (const { path } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 2)) {
    const tail = readSessionSlices(path, 1024 * 1024)?.tail
    if (!tail) continue
    for (const line of tail.split('\n').slice(0, -1)) {
      if (!line.includes('[iapeer taskId=')) continue
      try {
        const r = JSON.parse(line)
        if (!(Date.parse(r.timestamp) >= created)) continue
        const input =
          r.type === 'user' && !r.isMeta && (!r.message?.role || r.message.role === 'user')
            ? r.message?.content
            : r.type === 'attachment' && r.attachment?.type === 'queued_command'
              ? r.attachment.prompt
              : undefined
        const text = Array.isArray(input) && input.length === 1 && input[0]?.type === 'text' ? input[0].text : input
        if (typeof text !== 'string') continue
        if (nativeHash(text) === hash) return true
        // One complete native paste only. No substring search, nested
        // stripping, arbitrary attributes or mismatched close IDs.
        const wrapped = /^<pasted_content id="([a-f0-9]{1,64})">\n([\s\S]+)\n<\/pasted_content(?: id="\1")?>$/.exec(
          text.replaceAll('\r', '').trim(),
        )
        if (wrapped && nativeHash(wrapped[2]!) === hash) return true
      } catch {
        /* torn or non-native line */
      }
    }
  }
  return false
}

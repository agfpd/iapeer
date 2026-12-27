import { lstatSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { isValidName, MAX_ATTACHMENTS, MAX_MESSAGE_LEN } from '../core/constants.ts'
import { attachmentInboxDir, planCopies } from '../transport/attachments.ts'

const maxFile = 50 * 1024 ** 2

// Web still owns its upload and display name. Only the ordered, recipient-owned
// copies cross the model boundary. A path is one literal line, not a shell word.
function safePath(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && Buffer.byteLength(path) <= 4096 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path)
}

function plan(env: NodeJS.ProcessEnv, target: string, sources: readonly string[]) {
  if (!Array.isArray(sources) || sources.length > MAX_ATTACHMENTS) throw Error('invalid attachments')
  for (const source of sources) {
    if (!safePath(source)) throw Error('invalid dialog attachment path')
    const stat = lstatSync(source)
    if (!stat.isFile() || !stat.size || stat.size > maxFile) throw Error('invalid dialog attachment')
  }
  // Same recipient spool and copyOne as IAP. Use the staged variant so
  // actual read/copy bytes are bounded even if an upload grows after stat.
  return planCopies(sources, target, env, maxFile)
}

export function verifyWebCopies(env: NodeJS.ProcessEnv, target: string, paths: string[]) {
  if (plan(env, target, paths).paths.some((p, i) => p !== paths[i])) throw Error('attachment changed')
}

export function webPayload(
  env: NodeJS.ProcessEnv, target: string, text: string, sources: readonly string[] = [],
): { payload: string; attachments: string[] } {
  if (!isValidName(target) || typeof text !== 'string' || text.length > MAX_MESSAGE_LEN ||
      /\p{Cs}/u.test(text) || !Array.isArray(sources) || (!text.trim() && !sources.length)) throw Error('invalid dialog input')
  const copies = plan(env, target, sources)
  const attachments = copies.paths
  if (!attachments.every(safePath)) throw Error('dialog attachment copy failed')
  if (attachments.length) copies.publish(join(attachmentInboxDir(target, env), '.incoming-' + randomUUID()))
  const payload = text ? [text, ...attachments].join('\n') : attachments.join('\n')
  return { payload, attachments }
}

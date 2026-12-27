import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ApprovalMode } from '../identity/index.ts'

export const threadId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)

/** Split the *already composed* invocation. Permission and doctrine overrides
 * belong to app-server; repeating them at --remote can silently lose roots
 * on a new thread, and is rejected by Codex on resume. Never drop an option
 * or fall back to an unconfigured local CLI. */
export function splitOwnerArgs(cmd: string[], cwd: string, mode: ApprovalMode, dir: string) {
  const lab = process.env.IAPEER_TEST_SANDBOX === '1' && cmd[0] === '/usr/bin/sandbox-exec' && cmd[1] === '-p'
  const prefix = cmd.slice(0, lab ? 4 : 1)
  const args = cmd.slice(prefix.length)
  const server = [...prefix, 'app-server', '--listen', 'unix://' + dir + '/s']
  const tui = [...prefix]
  if (!prefix.at(-1) || !isAbsolute(cwd)) throw Error('missing Codex executable or working directory')
  let resume: string | undefined
  if (args[0] === 'resume') {
    if (!threadId(args[1])) throw Error('Codex owner needs an exact resume id')
    resume = args[1]
    tui.push(...args.splice(0, 2))
  }
  if (args.shift() !== '--no-alt-screen' || args.shift() !== '-C' || args.shift() !== cwd)
    throw Error('wrong Codex working directory')
  tui.push('--remote', 'unix://' + dir + '/t', '--no-alt-screen', '-C', cwd)
  const keys = new Set<string>()
  let bypass = false, roots: string[] = []
  const add = (value: string | undefined) => {
    if (!value || !/^[a-zA-Z0-9_.-]+=.+$/.test(value)) throw Error('malformed Codex option')
    const key = value.slice(0, value.indexOf('='))
    if (keys.has(key)) throw Error('duplicate Codex option: ' + key)
    keys.add(key)
    if (key === 'sandbox_workspace_write.writable_roots') {
      const list = JSON.parse(value.slice(key.length + 1))
      if (!Array.isArray(list) || !list.every(p => typeof p === 'string' && isAbsolute(p)))
        throw Error('invalid writable roots')
      roots = list
    }
    server.push('-c', value)
  }
  while (args.length) {
    const arg = args.shift()!
    if (arg === '-c' || arg === '--config') add(args.shift())
    else if (arg.startsWith('--config=')) add(arg.slice(9))
    else if (arg === '--model' || arg === '-m' || arg.startsWith('--model=')) {
      const model = arg.startsWith('--model=') ? arg.slice(8) : args.shift()
      if (!model) throw Error('empty Codex model')
      add('model=' + JSON.stringify(model))
    } else if (arg === '--dangerously-bypass-approvals-and-sandbox' && mode === 'yolo') {
      bypass = true
      add('approval_policy=never')
      add('sandbox_mode=danger-full-access')
    } else throw Error('unsupported Codex owner option')
  }
  const gated = mode === 'gated'
  if (gated ? !['approval_policy=on-request', 'sandbox_mode=workspace-write',
      'sandbox_workspace_write.network_access=false'].every(s => server.includes(s)) : !bypass)
    throw Error('Codex launch policy mismatch')
  const expected = gated ? {
    type: 'workspaceWrite', writableRoots: roots, networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  } : { type: 'dangerFullAccess' }
  const policyMatches = (result: Record<string, unknown>) =>
    result.approvalPolicy === (gated ? 'on-request' : 'never') && result.approvalsReviewer === 'user' &&
    result.activePermissionProfile == null && isDeepStrictEqual(result.sandbox, expected)
  return { server, tui, resume, policyMatches }
}

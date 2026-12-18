import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureExecutableSignature, type SignatureRunner } from '../install/signature.ts'

export const ABI = 'telegram-submission-v2'
export const PKG = '@agfpd/telegram-runtime'
export const BIN = 'telegram-runtime'
export type Request = { operation: string; from: string; to: string; integrity: string; before: string }
export function requireCheck(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message)
}
export function digest(file: string) {
  requireCheck(lstatSync(file).isFile(), 'expected regular file')
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
export function verify(file: string, env: NodeJS.ProcessEnv, run?: SignatureRunner) {
  requireCheck(lstatSync(file).isFile() && lstatSync(file).mode & 0o111, 'not an executable file')
  requireCheck(
    ensureExecutableSignature(file, { env, repair: false, run }).state === 'verified',
    'strict Mach-O signature required',
  )
}
export function manifest(file: string, bin: string, version: string) {
  const m = JSON.parse(readFileSync(file, 'utf8'))
  requireCheck(
    m.runtime === 'telegram' &&
      m.version === version &&
      (m.package === undefined || m.package === PKG) &&
      !m.peers &&
      m.selfConfig?.command === bin &&
      JSON.stringify(m.selfConfig.args) === '["self-config"]',
    'unexpected runtime manifest',
  )
  return m
}
function sync(path: string) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
export function replace(src: string, dst: string, sha: string, executable: boolean) {
  requireCheck(digest(src) === sha, 'saved artifact drift')
  const temp = dst + '.accepted-tmp'
  rmSync(temp, { force: true })
  copyFileSync(src, temp)
  chmodSync(temp, executable ? 0o755 : 0o644)
  sync(temp)
  requireCheck(digest(temp) === sha, 'copy mismatch')
  renameSync(temp, dst)
  sync(dirname(dst))
}
export function stage(
  req: Request,
  tmp: string,
  liveBin: string,
  env: NodeJS.ProcessEnv,
  fixture?: string,
  signature?: SignatureRunner,
) {
  function invoke(command: string, args: string[], options: NodeJS.ProcessEnv) {
    const result = spawnSync(command, args, { env: options, cwd: tmp, timeout: 120000, stdio: 'ignore' })
    requireCheck(result.status === 0, 'failed staging ' + command)
  }
  if (fixture) copyFileSync(fixture, join(tmp, 'fixture.tgz'))
  else invoke('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', tmp, PKG + '@' + req.to], env)
  const file = join(tmp, fixture ? 'fixture.tgz' : 'agfpd-telegram-runtime-' + req.to + '.tgz')
  const sri = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
  requireCheck(sri === req.integrity, 'archive integrity mismatch')
  const isolated = {
    HOME: tmp,
    PATH: env.PATH,
    IAPEER_ROOT: join(tmp, 'iap'),
    IAPEER_BIN_DIR: join(tmp, 'bin'),
    BUN_CONFIG_NO_INSTALL: '1',
    IAPEER_TEST_SANDBOX: env.IAPEER_TEST_SANDBOX,
  }
  invoke('/usr/bin/tar', ['-xzf', file], isolated)
  const pkg = join(tmp, 'package')
  const meta = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  requireCheck(
    meta.name === PKG &&
      meta.version === req.to &&
      meta.iapeerCompatibility === ABI &&
      meta.bin?.[BIN] === 'bin/telegram-runtime',
    'wrong package, version or data compatibility',
  )
  for (const name of Object.keys(meta.dependencies ?? {}))
    requireCheck(lstatSync(join(pkg, 'node_modules', name, 'package.json')).isFile(), 'unbundled dependency')
  invoke('bun', ['--no-install', join(pkg, 'src/cli.ts'), 'self-install'], isolated)
  const bin = join(isolated.IAPEER_BIN_DIR, BIN)
  verify(bin, env, signature)
  const path = join(isolated.IAPEER_ROOT, 'runtimes/telegram/runtime.json')
  const m = manifest(path, bin, req.to)
  m.selfConfig.command = liveBin
  m.package = PKG
  m.iapeerCompatibility = ABI
  writeFileSync(path, JSON.stringify(m, null, 2) + '\n')
  return { bin, path }
}

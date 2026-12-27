import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { upsertPeer } from '../registry/index.ts'
import { loadLifecycleConfig, setStopped } from '../lifecycle/index.ts'
import { writePidFile, servePath } from '../supervisor/paths.ts'
import { BindingWriter } from '../dialog/binding.ts'
import { ephemeralQueueDepth } from '../lifecycle/queue.ts'

let root:string, env:NodeJS.ProcessEnv, file:string, cwd:string, request:string
const bin = join(import.meta.dir,'index.ts')
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(),'test-web-dialog-'))
  env = {IAPEER_ROOT:join(root,'iap'),HOME:root, IAPEER_TEST_SANDBOX:'1', CODEX_HOME:join(root,'codex'),
    PATH:process.env.PATH, IAPEER_CODEX_BIN:'/usr/bin/false',IAPEER_LAUNCHAGENTS_DIR:join(root,'agents'),
    PEER_IDENTITY:'web-owner', PEER_RUNTIME:'web', PEER_PERSONALITY:'owner'}
  request = randomUUID()
  file = join(root,'message')
  writeFileSync(file,'да')
  cwd = join(root,'owner')
  for (const [personality,runtime] of [['owner','web'],['sample','codex'],['legacy','claude'],['other','opencode']]) {
    const dir = join(root,personality), intelligence = runtime === 'web' ? 'natural' : 'artificial'
    mkdirSync(join(dir,'.iapeer'),{recursive:true})
    writeFileSync(join(dir,'.iapeer','peer-profile.json'),JSON.stringify({personality,default_runtime:runtime,intelligence}))
    await upsertPeer({personality,runtime,cwd:dir,intelligence},{env})
  }
})
afterEach(()=>{rmSync(root,{recursive:true,force:true})})

function cli(...argv:string[]) {
  const proc = Bun.spawnSync([process.execPath,'--no-install',bin,...argv], {env,cwd,timeout:7000})
  const raw = proc.stdout.toString('utf8')
  return {code:proc.exitCode,obj:raw && JSON.parse(raw),error:proc.stderr.toString('utf8')}
}
const send = (peer:string) => cli('dialog','send',peer,'--request-id',request,'--message-file',file)
const status = () => cli('dialog','status','sample','--request-id',request)

test('old read-only binary-only submission probe unchanged unless --dialog is present', () => {
  const args = ['submission','--protocol','--binary-only']
  expect(cli(...args)).toEqual({code:0,obj:{version:2,ready:false},error:''})
  expect(cli(...args,'--dialog')).toEqual({code:0,obj:{version:2,ready:false,dialog:1},error:''})
})

test('legacy engines explicitly selected, never invoked by the native API; no fallback on unknown or stopped', () => {
  expect(send('legacy')).toMatchObject({code:4,obj:{state:'unsupported',runtime:'claude',reason:'legacy-runtime'}})
  expect(send('legacy').obj.state).toBe('conflict')
  expect(send('sample').obj.state).toBe('conflict')
  expect(cli('dialog','status','legacy','--request-id',request).obj.state).toBe('review')
  request = randomUUID()
  expect(send('other')).toMatchObject({code:4,obj:{state:'unsupported',runtime:'opencode',reason:'legacy-runtime'}})
  request = randomUUID()
  expect(status()).toMatchObject({code:2,obj:{reason:'unknown-id'}})
  setStopped(loadLifecycleConfig(env),'codex-sample')
  expect(send('sample')).toMatchObject({code:2,obj:{state:'not-accepted',reason:'route-unavailable'}})
  expect(cli('dialog','events','sample').obj).toEqual({version:1,events:[],more:false,cursor:'0',peer:'sample'})
})

test('a public page larger than a pipe buffer is returned as one complete JSON object', () => {
  const id = 'codex-sample', dir = loadLifecycleConfig(env).supervisorRunDir!
  const home = env.CODEX_HOME!, sample = join(root,'sample')
  mkdirSync(dir,{recursive:true})
  mkdirSync(join(home,'sessions'),{recursive:true})
  writePidFile(dir,id,process.pid)
  const w = new BindingWriter(dir,id,sample,home)
  const threadId = randomUUID(), path = join(home,'sessions','rollout-'+threadId+'.jsonl')
  w.select({threadId,path,ownerPid:process.pid,tuiPid:process.pid})
  const text = 'б'.repeat(280_000)
  writeFileSync(path, JSON.stringify({type:'session_meta',payload:{id:threadId,session_id:threadId,source:'vscode',
    originator:'codex-tui',thread_source:'user',cwd:sample}})+'\n'+JSON.stringify({type:'event_msg',
    timestamp:new Date(),payload:{type:'item_completed',thread_id:threadId,turn_id:randomUUID(),
    item:{id:randomUUID(),type:'AgentMessage',phase:'final_answer',content:[{type:'Text',text}]}}})+'\n')
  w.refresh()
  const page = cli('dialog','events','sample')
  expect(page.code).toBe(0)
  expect(page.obj.events[0]?.text === text).toBe(true)
})

test('a second initializer may win: first schema is never visible half-created and neither ID can replay',async () => {
  writeFileSync(join(root,'sample','.iapeer','peer-profile.json'), JSON.stringify({
    personality:'sample',default_runtime:'codex',intelligence:'artificial',wake_policy:'ephemeral'}))
  const cfg = loadLifecycleConfig(env)
  const hook=join(root,'before-schema.ts'), paused=join(root,'paused'), resume=join(root,'go')
  const db=join(cfg.supervisorRunDir!,'dialog','web-input.sqlite')
  writeFileSync(hook,`
    import { Database } from 'bun:sqlite'
    import { existsSync, writeFileSync } from 'node:fs'
    const exec = Database.prototype.exec
    Database.prototype.exec = function(sql,...args) {
      if (sql.includes('CREATE TABLE IF NOT EXISTS inputs')) {
        writeFileSync(${JSON.stringify(paused)},'')
        const deadline=Date.now()+8000
        while (!existsSync(${JSON.stringify(resume)})) {
          if (Date.now()>deadline) throw Error('test barrier timeout')
          Bun.sleepSync(10)
        }
      }
      return exec.call(this,sql,...args)
    }
  `)
  const a=request
  const first = Bun.spawn([process.execPath,'--no-install','--preload',hook,bin,
    'dialog','send','sample','--request-id',a,'--message-file',file],{env,cwd,stdout:'pipe',stderr:'pipe'})
  try {
    const deadline = Date.now()+5000
    while (!existsSync(paused) && first.exitCode == null && Date.now()<deadline) await Bun.sleep(10)
    expect(existsSync(paused)).toBe(true)
    expect(existsSync(db)).toBe(false)
    expect(status().obj).toMatchObject({state:'review',reason:'incomplete-claim'})
    expect(send('sample').obj).toMatchObject({state:'review',reason:'incomplete-claim'})
    request=randomUUID()
    expect(send('sample').obj.state).toBe('queued')
    expect(ephemeralQueueDepth(cfg,'codex-sample')).toBe(1)
  } finally {
    writeFileSync(resume,'')
    await first.exited
  }
  expect(await new Response(first.stderr).text()).toBe('')
  expect(first.exitCode).toBe(0)
  expect(await new Response(first.stdout).json()).toMatchObject({state:'queued'})
  expect(status().obj.state).toBe('queued')
  request=a
  expect(send('sample').obj.state).toBe('queued')
  expect(ephemeralQueueDepth(cfg,'codex-sample')).toBe(2)
},16000)

test('actor, cwd, flags, chat-id contract, strict UTF8', () => {
  expect(cli('dialog','status','sample','--request-id',request,'--from','web-owner').code).not.toBe(0)
  request = request.slice(0,14)+'7'+request.slice(15)
  expect(send('sample').obj.reason).toBe('invalid-request')
  request = randomUUID()
  writeFileSync(file,Buffer.from([0xff]))
  expect(send('sample').code).not.toBe(0)
  const owner = cwd
  cwd = join(root,'not-owner')
  mkdirSync(join(cwd,'.iapeer'),{recursive:true})
  writeFileSync(join(cwd,'.iapeer','peer-profile.json'),JSON.stringify({personality:'owner',default_runtime:'web'}))
  expect(status()).toMatchObject({code:1,obj:''})
  cwd = owner
  env.PEER_IDENTITY = 'codex-sample'
  expect(status()).toMatchObject({code:1,obj:''})
})

test('visiting a cached child: rejection is durable, no legacy fallback or write to a child', () => {
  const id = 'codex-sample', dir = loadLifecycleConfig(env).supervisorRunDir!
  mkdirSync(dir,{recursive:true})
  writePidFile(dir,id,process.pid)
  writeFileSync(servePath(dir,id),JSON.stringify({env:{IAPEER_CODEX_DIALOG:'1'}}))
  const w = new BindingWriter(dir,id,join(root,'sample'),env.CODEX_HOME!)
  const threadId = randomUUID()
  w.select({threadId,path:join(env.CODEX_HOME!,'sessions',threadId+'.jsonl'),ownerPid:process.pid,tuiPid:process.pid})
  w.clear()
  w.suspendChild()
  const refused = send('sample')
  expect(refused).toMatchObject({code:2,obj:{state:'not-accepted',reason:'subagent-view'}})
  expect(status()).toEqual(refused)
  expect(send('sample')).toEqual(refused)
  writeFileSync(file,'another')
  expect(send('sample').code).toBe(3)
})

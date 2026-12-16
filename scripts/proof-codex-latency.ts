// IAPEER_TEST_SANDBOX=1 bun scripts/proof-codex-latency.ts 20 [busy|quiet|immediate|queue|history-only] [legacy]
// Real CLI send path and supervisor. Only the TUI and native records are synthetic.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const root = realpathSync(mkdtempSync('/tmp/lat-'))
const session = 'codex-probe'
const env = { IAPEER_TEST_SANDBOX: '1', HOME: root, CODEX_HOME: root, IAPEER_ROOT: join(root,'iap'),
  IAPEER_LAUNCHAGENTS_DIR: join(root,'agents'), IAPEER_SOCK_DIR: join(root,'s'), IAPEER_CODEX_BIN: '/usr/bin/false', PATH: '/usr/bin:/bin' }
Object.assign(process.env, env)
const { startSupervisorDaemon, killSession, sessionAlive } = await import('../src/supervisor/index.ts')
const { defaultRunDir, inputProtocolPath } = await import('../src/supervisor/paths.ts')
const { upsertPeer } = await import('../src/registry/index.ts')
const runDir = defaultRunDir(env)
const child = String.raw`
const fs = require('node:fs')
process.stdin.setRawMode(true)
const fd = fs.openSync('sessions/rollout-native.jsonl','a')
const stamp = () => fs.appendFileSync('times', Date.now()+'\n')
const screen = () => process.stdout.write('\x1b[2J\x1b[H› \x1b[2mAsk anything\x1b[0m\r\nready')
process.stdout.write(('x'.repeat(190)+'\r\n').repeat(5000))
screen()
let i=0, input=''
const mode=fs.readFileSync('mode','utf8')
if (mode!=='quiet') setInterval(()=>process.stdout.write('\x1b[8;1H'+i++),25)
process.stdin.on('data', b=>{
  if (!input) stamp()
  input+=b
  if (!input.endsWith('\r')) return
  stamp()
  if (!/^\x1b\[200~[^\x1b]*\x1b\[201~\r$/.test(input)) process.exit(2)
  const text=input.slice(6,-7)
  input=''
  setTimeout(()=>{
    fs.appendFileSync('history.jsonl', JSON.stringify({session_id:'native',text})+'\n')
    if (mode==='queue') {
      process.stdout.write('\x1b[2J\x1b[H• Messages to be submitted after next tool call\r\n  ↳ '+text.split('\n')[0]+'\r\n› \x1b[2mAsk anything\x1b[0m')
    } else if (mode!=='history-only') fs.writeSync(fd, JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n')
    stamp()
  }, mode==='immediate'?0:120)
})
fs.writeFileSync('ready','')
`
try {
  mkdirSync(join(root,'sessions'))
  const mode=process.argv[3]??'busy'
  assert(['busy','quiet','immediate','queue','history-only'].includes(mode))
  writeFileSync(join(root,'mode'),mode)
  for (let i=0;i<80;i++) {
    const id=i?String(i):'native'
    writeFileSync(join(root,'sessions','rollout-'+id+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id,cwd:root}})+'\n'+JSON.stringify({padding:'x'.repeat(i?65536:4300000)})+'\n')
  }
  await upsertPeer({personality:'probe',runtime:'codex',cwd:root,intelligence:'artificial'}, {env})
  await upsertPeer({personality:'source',runtime:'web',cwd:root,intelligence:'natural'}, {env})
  const host=await startSupervisorDaemon({session,runtime:'codex',runDir,serve:{
    argv:[process.execPath,'-e',child],cwd:root,env,cols:220,rows:50}})
  assert.equal(host.state,'started',host.detail)
  for(let i=0;i<100 && !existsSync(join(root,'ready'));i++) await Bun.sleep(30)
  assert(existsSync(join(root,'ready')))
  await Bun.sleep(500)
  ;(await import('../src/launch/ptyHost.ts')).markHostReady(session,env)
  if (process.argv[4]==='legacy') writeFileSync(inputProtocolPath(runDir,session),String(host.pid))
  const samples:number[][]=[]
  const n=Number(process.argv[2]??20)
  for(let i=0;i<n;i++){
    assert(sessionAlive(runDir,session))
    const p=Bun.spawn([process.execPath,'-e',`import {sendMessage} from './src/cli/index.ts'
      const start=Date.now()
      const r=await sendMessage({from:'web-source',target:'probe',message:'synthetic ${i}'})
      console.log(JSON.stringify({start,end:Date.now(),r}))`],{env,stdout:'pipe',stderr:'inherit'})
    const out=await p.stdout.text()
    assert.equal(await p.exited,0)
    const {start,end,r}=JSON.parse(out)
    assert(r.ok && r.deliveryId)
    if (mode==='history-only') assert(r.queued && r.acceptance==='pending')
    else assert(!r.queued && !r.acceptance)
    const times=readFileSync(join(root,'times'),'utf8').trim().split('\n').map(Number)
    assert.equal(times.length,(i+1)*3)
    const [paste,cr,native]=times.slice(-3) as [number,number,number]
    assert(cr-paste>=295 && end>=native)
    const a=JSON.parse(readFileSync(join(runDir,'acceptance',r.deliveryId+'.json'),'utf8'))
    assert.equal(a.status,mode==='history-only'?'pending':'delivered')
    assert(a.message.includes('synthetic '+i))
    const history=readFileSync(join(root,'history.jsonl'),'utf8').trim().split('\n')
    assert.equal(history.length,i+1)
    assert.equal(JSON.parse(history.at(-1)!).text,a.message)
    const row=[a.createdAt-start,paste-a.createdAt,cr-paste,native-cr,a.updatedAt-native,end-a.updatedAt,end-start]
    samples.push(row)
    console.log(row.join(' '))
  }
  console.log('n',n,'start→prepared →paste →CR →native →checkpoint →return total')
  for(const q of [.5,.95]) console.log(q,samples[0]!.map((_,j)=>samples.map(r=>r[j]!).sort((a,b)=>a-b)[Math.ceil(n*q)-1]))
} finally {
  killSession(runDir,session)
  await Bun.sleep(300)
  rmSync(root,{recursive:true,force:true})
}

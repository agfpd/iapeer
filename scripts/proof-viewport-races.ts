// IAPEER_TEST_SANDBOX=1 bun scripts/proof-viewport-races.ts /path/to/v0.4.181 [case ...]
// Both checkouts need dependencies. No installed daemon, provider or real peer.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
assert.equal(process.env.IAPEER_TEST_SANDBOX,'1')
const old=realpathSync(process.argv[2]!), current=resolve(import.meta.dir,'..')
assert.notEqual(current,old)
const name='codex-probe'
const tui=String.raw`
const fs=require('node:fs')
process.stdin.setRawMode(true)
let fd, draft='', state='', buf='', ticks=0
const event=s=>fs.appendFileSync('events',s+'\n')
const open=()=>fd=fs.openSync('sessions/rollout-native.jsonl','a')
if (!fs.existsSync('late')) open()
const paint=()=>process.stdout.write('\x1b[H\x1b[2K› '+(draft || '\x1b[2m'+(state==='vary'?'ghost '+ticks++:'ghost')+'\x1b[0m')+'\r\nready')
paint()
setInterval(()=>{
  const change=fs.readFileSync('action','utf8')
  if (change && state!==change) {
    state=change
    if(state==='clear') draft=''
    if(state==='busy') draft='human'
    paint()
    event(state)
  }
  if (state==='vary') paint()
  if (state==='spin') process.stdout.write('\x1b[6;1H'+ticks++)
},20)
process.stdin.on('data',b=>{
  buf+=b
  while(buf){
    if(buf.startsWith('\x1b')){
      const end=buf.indexOf('\x1b[201~')
      if(end<0) return
      if(!buf.startsWith('\x1b[200~')) process.exit(9)
      const text=buf.slice(6,end)
      event('paste'+(/case-([ABC])/.exec(text)?.[1]??'?'))
      if(draft) event('overlap')
      draft+=text; buf=buf.slice(end+6)
      process.stdout.write('\x1b[H\x1b[2K› pasted')
    } else {
      const key=buf[0]; buf=buf.slice(1)
      if(key==='\r'){
        event('CR')
        if(draft.includes('human')) event('human-submitted')
        const text=draft; draft=''; paint()
        if(!fd) open()
        fs.appendFileSync(fs.existsSync('delayed')?'held.jsonl':'history.jsonl',JSON.stringify({session_id:'native',text})+'\n')
        fs.writeSync(fd,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n')
      } else {
        draft+=key
        if (draft.endsWith('human')) event('typed')
        paint()
      }
    }
  }
})
event('ready')
`
const cases=process.argv.slice(3)
for (const mode of cases.length?cases:['new-old','old-new','new-new','late','delayed','busy','vary','unstable','resize','held','input','replace','fifo','fifo-tail','boundary','interleave','old-interleave']){
  const root=realpathSync(mkdtempSync('/tmp/vp-'))
  const env={IAPEER_TEST_SANDBOX:'1',HOME:root,CODEX_HOME:root,IAPEER_ROOT:join(root,'iap'),
    IAPEER_LAUNCHAGENTS_DIR:join(root,'agents'),IAPEER_SOCK_DIR:join(root,'s'),IAPEER_CODEX_BIN:'/usr/bin/false',PATH:'/usr/bin:/bin'}
  Object.assign(process.env,env)
  const {startSupervisorDaemon,killSession}=await import('../src/supervisor/index.ts')
  const {defaultRunDir,sockPath,attachedPath,pidPath,inputProtocolPath}=await import('../src/supervisor/paths.ts')
  const {frame,FRAME_RESIZE,FRAME_DATA,sizePayload}=await import('../src/supervisor/protocol.ts')
  const {markHostReady}=await import('../src/launch/ptyHost.ts')
  const {resolveCallerIdentity}=await import('../src/identity/index.ts')
  const {upsertPeer,readPeersIndex}=await import('../src/registry/index.ts')
  const {createComposerDeliveryQueue,routeSend}=await import('../src/transport/index.ts')
  const runDir=defaultRunDir(env), file=(s:string)=>join(root,s)
  const events=()=>existsSync(file('events'))?readFileSync(file('events'),'utf8').trim().split('\n'):[]
  const action=(s:string)=>writeFileSync(file('action'),s)
  const wait=async(f:()=>boolean,ms=5000)=>{
    const until=Date.now()+ms
    while(!f()){if(Date.now()>until)throw Error('timeout '+mode+' '+events());await Bun.sleep(3)}
  }
  const launch=async()=>{
    const count=events().length
    const host=await startSupervisorDaemon({session:name,runtime:'codex',runDir,
      daemonArgv:[process.execPath,join(['new-old','legacy-interleave'].includes(mode)?old:current,'src/supervisor/index.ts')],
      serve:{argv:[process.execPath,'-e',tui],cwd:root,env,cols:100,rows:20,paneLogPath:file(name+'.log')}})
    assert.equal(host.state,'started')
    await wait(()=>events().slice(count).includes('ready'))
    markHostReady(name,env)
  }
  const connect=async()=>{
    const s=await Bun.connect({unix:sockPath(runDir,name),socket:{data(){},error(){}}})
    s.write(frame(FRAME_RESIZE,sizePayload(92,22)))
    await wait(()=>existsSync(attachedPath(runDir,name)))
    return s
  }
  const inbox=join(runDir,'acceptance')
  const records=()=>existsSync(inbox)?readdirSync(inbox).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(readFileSync(join(inbox,n),'utf8'))):[]
  const send=async(letter='A')=>{
    const p=Bun.spawn([process.execPath,'-e',`// Delay only the callback of the real host-specific lsof, not the PTY or command.
      if (${mode==='delayed'}) {
        const cp=require('node:child_process'), exec=cp.execFile
        cp.execFile=(...args)=>{
          if(args[0]!=='/usr/sbin/lsof') return exec(...args)
          const cb=args.pop()
          return exec(...args,(...result)=>setTimeout(()=>{
            require('node:fs').writeFileSync(process.env.HOME+'/callback',result[0]?'failed':'done')
            cb(...result)
          },300))
        }
      }
      const {sendMessage}=await import('./src/cli/index.ts')
      try { console.log(JSON.stringify(await sendMessage({from:'web-source',target:'probe',message:'case-${letter}'}))) }
      catch(e){console.log(JSON.stringify({ok:false,reason:e.message}))}`],
      {cwd:['old-new','old-interleave'].includes(mode)?old:current,env,stdout:'pipe',stderr:'inherit'})
    const json=await p.stdout.text()
    assert.equal(await p.exited,0)
    return JSON.parse(json)
  }
  try {
    mkdirSync(file('sessions'))
    writeFileSync(file('sessions/rollout-native.jsonl'),JSON.stringify({type:'session_meta',payload:{id:'native',cwd:root}})+'\n')
    if(mode==='delayed') writeFileSync(file('delayed'),'')
    if(mode==='late') writeFileSync(file('late'),'')
    action(['old-new','new-old','new-new','replace'].includes(mode)?'spin':'idle')
    await upsertPeer({personality:'probe',runtime:'codex',cwd:root,intelligence:'artificial'},{env})
    await upsertPeer({personality:'source',runtime:'web',cwd:root,intelligence:'natural'},{env})
    await launch()
    await Bun.sleep(100)
    const start=Date.now()
    if(mode==='fifo'||mode==='fifo-tail'){
      const s=await connect()
      s.write(frame(FRAME_DATA,'human'))
      await wait(()=>events().includes('typed'))
      await Bun.sleep(80)
      const failures:string[]=[]
      const q=createComposerDeliveryQueue({env,logDir:root,notifyFailed:(_,reason)=>{failures.push(reason)}})
      for(const c of ['A','B']){
        const r=await routeSend(resolveCallerIdentity({runtime:'web',personality:'source'},readPeersIndex({env})),
          {personality:'probe',message:'case-'+c},{env,composerQueue:q})
        assert(r.ok && r.value.queuedBy==='composer',JSON.stringify(r))
      }
      await Bun.sleep(550)
      assert(!events().includes('pasteA'))
      s.end()
      const clear=Date.now()
      action('clear')
      if(mode==='fifo-tail'){
        await wait(()=>events().includes('clear'))
        const r=await routeSend(resolveCallerIdentity({runtime:'web',personality:'source'},readPeersIndex({env})),
          {personality:'probe',message:'case-C'},{env,composerQueue:q})
        console.log('C',r.ok?r.value.queuedBy??'direct':'refused')
      }
      await wait(()=>!q.hasPending!(name))
      console.log(mode,'clear→drained',Date.now()-clear,events().join(','))
      assert.deepEqual(failures,[])
      const expected=mode==='fifo'?['A','B']:['A','B','C']
      assert.deepEqual(events().filter(x=>/^paste|CR/.test(x)),expected.flatMap(c=>['paste'+c,'CR']))
      assert.deepEqual(records().map(r=>r.status),expected.map(()=>'delivered'))
      continue
    }
    if (mode==='boundary') {
      // Pause at the actual final dispatch gate, while a second client types and detaches.
      const {deliverCodexToHost}=await import('../src/launch/codexDelivery.ts')
      const {spawnSync}=await import('node:child_process')
      const r=await deliverCodexToHost(runDir,name,'case-A',env,undefined,()=>{
        const helper=spawnSync(process.execPath,['-e',`
          import {frame,FRAME_DATA,FRAME_RESIZE,sizePayload} from './src/supervisor/protocol.ts'
          const s=await Bun.connect({unix:${JSON.stringify(sockPath(runDir,name))},socket:{data(){}}})
          s.write(frame(FRAME_RESIZE,sizePayload(100,20)))
          s.write(frame(FRAME_DATA,'human'))
          await Bun.sleep(80)
          s.end()
          await Bun.sleep(40)`],{env,cwd:current,timeout:2000})
        return helper.status===0
      })
      console.log(mode,Date.now()-start,records()[0]?.status,events().join(','))
      assert(events().includes('typed') && !events().includes('pasteA') && !events().includes('CR'))
      assert(!r.ok && r.inputStarted===false)
      continue
    }
    const result=send()
    await wait(()=>records().some(r=>r.status==='prepared'))
    const prepared=Date.now()
    await Bun.sleep(24)
    if(mode==='busy') action('busy')
    if(mode==='unstable') action('vary')
    if(mode==='vary'){
      action('vary')
      await Bun.sleep(1700)
      assert(!events().includes('pasteA'))
      action('clear')
    }
    if(mode==='replace'){
      killSession(runDir,name)
      await wait(()=>[sockPath,pidPath,inputProtocolPath].every(path=>!existsSync(path(runDir,name))))
      await launch()
    }
    if(['resize','held','input','interleave','old-interleave','legacy-interleave'].includes(mode)){
      if(mode.endsWith('interleave')) await wait(()=>events().includes('pasteA'))
      const s=await connect()
      if(mode==='input'||mode.endsWith('interleave')){
        s.write(frame(FRAME_DATA,'human'))
        await wait(()=>events().includes('typed'))
      }
      if(mode==='held') await Bun.sleep(350)
      s.end()
    }
    const resumed=Date.now()
    const r=await result
    const a=records()[0]
    console.log(mode,Date.now()-start,'prepared+',Date.now()-prepared,'after change',Date.now()-resumed,a?.status,a?.snapshot.rolloutId?'pin':'unbound',a?.inputWait?.captures,events().join(','))
    if(mode==='unstable'){
      assert(!r.ok && a.status==='rejected' && !events().includes('pasteA') && !events().includes('CR'))
      const at=Date.now()
      action('clear')
      await wait(()=>events().includes('clear'))
      const next=await send('B')
      assert(next.ok && !next.queued)
      assert.deepEqual(events().filter(x=>/^paste|CR/.test(x)),['pasteB','CR'])
      console.log('stable again → fresh B only',Date.now()-at)
      continue
    }
    if(mode==='delayed'){
      assert.equal(readFileSync(file('callback'),'utf8'),'done')
      assert(!a.snapshot.rolloutId && r.acceptance==='pending')
      const {processAcceptance}=await import('../src/daemon/acceptance.ts')
      const tick=()=>processAcceptance({runDir,logDir:root,env,routeDeps:{env},suppress:()=>true})
      await tick()
      assert.equal(records()[0].status,'pending')
      const at=Date.now()
      writeFileSync(file('history.jsonl'),readFileSync(file('held.jsonl')))
      await tick()
      await tick()
      assert.equal(records()[0].status,'delivered')
      assert.deepEqual(events().filter(x=>/^paste|CR/.test(x)),['pasteA','CR'])
      console.log('late history → delivered + second tick',Date.now()-at)
      continue
    }
    if(mode==='legacy-interleave'){
      // Explicit adverse control: old supervisor cannot fence input at the PTY write.
      assert(r.acceptance==='pending' && events().includes('human-submitted'))
      continue
    }
    assert(!events().includes('overlap') && !events().includes('human-submitted'))
    if(['busy','held','input','replace'].includes(mode)){
      assert(!r.ok && a.status==='rejected' && !events().includes('pasteA'))
    } else if(mode.endsWith('interleave')){
      assert(r.acceptance==='pending' && !events().includes('CR'))
      assert.deepEqual(events().filter(x=>/^paste|typed/.test(x)),['pasteA','typed'])
    } else {
      assert(r.ok && !r.queued && a.status==='delivered',r.reason)
      assert.deepEqual(events().filter(x=>/^paste|CR/.test(x)),['pasteA','CR'])
      if(mode==='late') assert(!a.snapshot.rolloutId)
    }
  } finally {
    killSession(runDir,name)
    await Bun.sleep(300)
    rmSync(root,{recursive:true,force:true})
  }
}

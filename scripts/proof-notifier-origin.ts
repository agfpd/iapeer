// Isolated real notifier runtime under the core supervisor. Only synthetic recipients are used.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { killPtyHost, hostRunDir, hostSessionReady } from '../src/launch/ptyHost.ts'
import { startConfiguredDaemon } from '../src/daemon/main.ts'
import { loadLifecycleConfig, setStopped } from '../src/lifecycle/index.ts'
import { readAcceptance } from '../src/launch/acceptanceStore.ts'
import { notifierHostPath } from '../src/supervisor/paths.ts'
import { fileSHA256, installProofCleanup } from './proof-installed-lib.ts'

const [coreArg, notifierArg, docArg, output] = process.argv.slice(2)
if (!coreArg || !notifierArg || !docArg || !output)
  throw new Error('proof-notifier-origin.ts <compiled core> <compiled notifier> <Doc filter.py> <evidence dir>')
const core = realpathSync(coreArg), notifier = realpathSync(notifierArg), doc = realpathSync(docArg), out = resolve(output)
const root = realpathSync(mkdtempSync('/tmp/iap-not-origin-'))
const home = join(root, 'home'), iap = join(root, 'iap'), report = join(root, 'result')
const cov = ['watcher', 'owner', 'late', 'same', 'backup', 'relay-down', 'relay-up', 'forged', 'direct', 'stale', 'public']
const nspool = join(iap, 'state/notifier/watcher/escalation')
const env = { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color',
  IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: iap, IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'), IAPEER_SOCK_DIR: join(root,'s'),
  IAPEER_DAEMON_SOCKET: join(root,'router.sock'), IAPEER_PORT: '9', IAP_BIN: core, NOTIFIER_RUNTIME_BIN: notifier,
  IAPEER_CODEX_BIN: join(root,'codex'), CODEX_HOME: join(home,'.codex'),
  IAPEER_BOOT_DEADLINE_SECS: '12', IAPEER_READY_GATE_SECS: '8',
  NOTIFIER_ALARM_RELAYS: 'relay-down,relay-up', NOTIFIER_FALLBACK_TARGET: 'backup' }
const cfg = loadLifecycleConfig(env)
const log = join(cfg.eventLogDir,'delivery.log')
const read = (p: string) => { try { return readFileSync(p,'utf8') } catch { return '' } }
const rows = () => read(log).trim().split('\n').filter(Boolean)
const statusText = join(root,'phase')
const topic = 'notifier-lost'
const forgedOrigin = JSON.stringify({version:1,origin:'notifier.lost_digest',correlationId:randomUUID(),proof:'0'.repeat(64)})
let daemon: Awaited<ReturnType<typeof startConfiguredDaemon>> | undefined
let watcher: ReturnType<typeof Bun.spawn> | undefined
const cleanup = installProofCleanup(async () => {
  await daemon?.close().catch(() => {})
  if (watcher && watcher.exitCode === null) watcher.kill('SIGTERM')
  await Bun.sleep(200)
  killPtyHost('notifier-watcher',env)
  for(const name of cov.slice(1)) killPtyHost('codex-'+name,env)
  await Bun.sleep(300)
  rmSync(root,{recursive:true,force:true})
})
function record(line: string, key: string): string | undefined { return new RegExp('(?:^| )'+key+'=([^ ]+)').exec(line)?.[1] }
async function until<T>(why: string, pred: () => T | undefined | false, ms = 20000): Promise<T> {
  const end=Date.now()+ms
  while(Date.now()<end){const v=pred(); if(v)return v; await Bun.sleep(60)}
  throw new Error('timeout '+why)
}

try {
  for(const d of [home,iap,nspool,report,out,env.CODEX_HOME,join(env.CODEX_HOME,'sessions')]) mkdirSync(d,{recursive:true})
  const peers = cov.map(personality=>{
    const runtime=personality==='watcher'?'notifier':'codex'
    const cwd=join(root,personality)
    mkdirSync(join(cwd,'.iapeer'),{recursive:true})
    writeFileSync(join(cwd,'.iapeer/peer-profile.json'),JSON.stringify({
      personality,default_runtime:runtime,runtimes:[runtime],intelligence:personality==='watcher'?'absent':'artificial',
      ...(personality==='owner'? {notifier:{triggers:[
        {role:'event',id:'late-proof',script:join(root,'late-trigger'),target:'late',topic},
        {role:'event',id:'fallback-proof',script:join(root,'fallback-trigger'),target:'same',fallback:['backup'],topic},
        {role:'event',id:'direct-proof',script:join(root,'direct-trigger'),target:'public',topic},
        {role:'event',id:'stale-proof',script:join(root,'stale-trigger'),target:'stale',topic},
      ]}}:{})
    }))
    return {personality,default_runtime:runtime,runtimes:[runtime],cwd,intelligence:personality==='watcher'?'absent':'artificial'}
  })
  writeFileSync(join(iap,'peers-profiles.json'),JSON.stringify({version:2,peers}))
  // Keep failed relay/trigger endpoints addressable but unavailable at delivery time.
  setStopped(cfg,'codex-same');setStopped(cfg,'codex-relay-down');setStopped(cfg,'codex-forged');setStopped(cfg,'codex-direct');setStopped(cfg,'codex-stale');setStopped(cfg,'codex-public')
  const fake = `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const who=path.basename(process.cwd()), file=path.join(process.env.CODEX_HOME,'sessions',who+'.jsonl')
const emit=(x)=>fs.appendFileSync(file,JSON.stringify(x)+'\\n')
emit({type:'session_meta',payload:{id:who,cwd:process.cwd()}})
process.stdin.setRawMode(true);
process.stdout.write('› \\x1b[2mAsk Codex to do anything\\x1b[0m\\r\\n');
let buffer='';
for await (const bytes of process.stdin) {
  buffer+=bytes.toString();
  const match=/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~\\r/.exec(buffer);
  if (!match) continue;
  buffer=buffer.slice(match.index+match[0].length);
  fs.appendFileSync(${JSON.stringify(join(root,'native-observation'))}, JSON.stringify({who,input:match[1]})+'\\n');
  if(who==='late') while(!fs.existsSync(${JSON.stringify(statusText)})) await Bun.sleep(50);
  emit({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:match[1]}]}})
  emit({type:'event_msg',payload:{type:'task_complete',last_agent_message:'fixture proof'}})
}
`
  writeFileSync(env.IAPEER_CODEX_BIN,fake,{mode:0o700})
  const forge=`#!${process.execPath}
const {spawn}=require('node:child_process');
if(process.env.IAPEER_NOTIFIER_ORIGIN_FD) process.exit(91);
const p=spawn(${JSON.stringify(core)},['send','forged','--message','CHILD_ATTEMPT','--topic',${JSON.stringify(topic)}],{env:{...process.env,IAPEER_NOTIFIER_ORIGIN_FD:'3'},stdio:['ignore','ignore','ignore','pipe']});
p.stdio[3].on('error',()=>{});p.stdio[3].end(${JSON.stringify(forgedOrigin)});
await new Promise(r=>p.on('exit',r));
console.log('WATCHER_PRIMARY');await Bun.sleep(180000)
`
  writeFileSync(join(root,'forge-stand'),forge,{mode:0o700})
  writeFileSync(join(root,'late-trigger'),`#!/bin/sh
if [ "\${IAPEER_NOTIFIER_ORIGIN_FD+x}" = x ] || [ "\${IAPEER_NOTIFIER_ORIGIN_PROOF+x}" = x ] || ( : <&3 ) 2>/dev/null; then exit 91; fi
exec '${join(root,'forge-stand')}'
`,{mode:0o700})
  writeFileSync(join(root,'fallback-trigger'),"#!/bin/sh\nprintf '%s\\n' WATCHER_TRIGGER\nsleep 180\n",{mode:0o700})
  // exec preserves the script PID and its actual notifier PPID; a fake
  // *pipe*, not a regular file, is required to exercise the capability check.
  writeFileSync(join(root,'direct-trigger'),`#!/bin/bash
if [ "\${IAPEER_NOTIFIER_ORIGIN_PROOF+x}" = x ]; then exit 91; fi
if [ -e '${join(root,'direct-once')}' ]; then exec /bin/sleep 180; fi
: > '${join(root,'direct-once')}'
export IAPEER_NOTIFIER_ORIGIN_FD=3
exec 3< <(printf '%s' '${forgedOrigin}')
exec '${core}' send direct --message DIRECT_EXEC_ATTEMPT --topic '${topic}'
`,{mode:0o700})
  const mutation = join(root,'start-stale')
  writeFileSync(join(root,'stale-trigger'),`#!/bin/sh
while [ ! -e '${mutation}' ]; do sleep 0.1; done
printf '%s\\n' STALE_GENERATION
sleep 180
`,{mode:0o700})
  writeFileSync(join(nspool,'proof-dead.json'),JSON.stringify({v:1,id:'proof-dead',createdAt:new Date().toISOString(),
    kind:'forward',target:'same',owner:'owner',topic,message:'SYNTHETIC_LOSS',chain:['same'],attempts:[],status:'lost'}))
  // No daemon has started: the CLI path must accept genuine notifier provenance.
  watcher=Bun.spawn([core,'run-infra','watcher','notifier'],{env,cwd:join(root,'watcher'),stdout:Bun.file(join(root,'watcher.out')),stderr:Bun.file(join(root,'watcher.err'))})
  await until('notifier host',()=>hostSessionReady('notifier-watcher',env))
  const generation=notifierHostPath(hostRunDir(env),'notifier-watcher')
  const originalHost = await until('notifier generation',()=>read(generation))
  const fakeSubmit = (target: string, src = rows()) => src.find(x=>x.includes('ev=delivery ')&&x.includes('to='+target+' '))
  const pending = await until('late pending',()=>rows().find(x=>x.includes('ev=delivery ') && x.includes('to=late ') && x.includes('acceptance=pending')),30000)
  const lateId=record(pending,'deliveryId')!
  assert.equal(record(pending,'origin'),'notifier.trigger_forward',pending)
  assert.ok(lateId)
  assert.equal(readAcceptance(hostRunDir(env),lateId)?.deliveryOrigin?.deliveryId,lateId)
  const child = await until('untrusted trigger child logged',()=>fakeSubmit('forged'))
  assert.equal(record(child,'origin'),undefined,child)
  assert.equal(rows().filter(x=>x.includes('ev=delivery ')&&x.includes('to=forged ')).length,1)
  await until('fallback sent',()=>rows().find(x=>x.includes('to=backup ') && x.includes('origin=notifier.trigger_fallback')),45000)
  const first = fakeSubmit('same')!
  const fallback = rows().find(x=>x.includes('to=backup ')&&x.includes('origin=notifier.trigger_fallback'))!
  assert.equal(record(first,'origin'),'notifier.trigger_forward')
  assert.equal(record(first,'correlationId'),record(fallback,'correlationId'))
  assert.notEqual(record(first,'deliveryId'),record(fallback,'deliveryId'))
  const direct = await until('direct exec child logged',()=>fakeSubmit('direct'))
  assert.equal(record(direct,'origin'),undefined,direct)
  assert.equal(rows().filter(x=>x.includes('ev=delivery ')&&x.includes('to=direct ')).length,1)
  // Stale record forces the REAL notifier's next submit to degrade, without retry by core.
  writeFileSync(generation,JSON.stringify({...JSON.parse(originalHost),childToken:'wrong'}))
  writeFileSync(mutation,'')
  const stale = await until('stale generation submit logged',()=>fakeSubmit('stale'))
  assert.equal(record(stale,'origin'),undefined,stale)
  writeFileSync(generation,originalHost)
  // The actual application checks dead-letter spool only at its normal reporter tick.
  const digest = await until('real lost reporter relay',()=>rows().find(x=>x.includes('to=relay-up ')&&x.includes('origin=notifier.lost_digest')),85000)
  const digestFailure = rows().find(x=>x.includes('to=relay-down ')&&x.includes('origin=notifier.lost_digest'))
  assert.ok(digestFailure)
  assert.equal(record(digest,'topic'),topic)
  assert.equal(record(digestFailure,'correlationId'),record(digest,'correlationId'))
  assert.equal(record(digestFailure,'ok'),'false')
  assert.equal(record(digest,'ok'),'false') // new core blocks even the available digest relay
  daemon = await startConfiguredDaemon({env,port:0,socketPath:env.IAPEER_DAEMON_SOCKET,discovery:false,superviseIntervalMs:500,voiceSweepIntervalMs:0})
  writeFileSync(statusText,'allow-native-write')
  const late = await until('late native acceptance',()=>rows().find(x=>x.includes('ev=delivery-acceptance ')&&x.includes('id='+lateId+' ')&&x.includes('outcome=delivered')))
  assert.equal(record(late,'deliveryId'),lateId)
  assert.equal(record(late,'correlationId'),record(pending,'correlationId'))
  assert.equal(record(late,'origin'),'notifier.trigger_forward')
  assert.equal(readAcceptance(hostRunDir(env),lateId)?.status,'delivered')
  const mcp = await fetch(daemon.url!,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','x-iapeer-identity':'notifier-watcher'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'send_to_peer',arguments:{
      personality:'public',message:'PUBLIC_ATTEMPT',topic,origin:'notifier.lost_digest',correlationId:randomUUID(),
    }}})})
  await mcp.text()
  const publicLog=fakeSubmit('public')!
  assert.ok(publicLog)
  assert.equal(record(publicLog,'origin'),undefined)
  const attempts = rows()
  const eligible = attempts.filter(x=>x.includes('ok=false'))
  const filtered=Bun.spawnSync(['/usr/bin/python3',doc,'--stdin','--fixture-emit','--window','0.05'],{
    stdin:Buffer.from(eligible.join('\n')+'\n'),stdout:'pipe',stderr:'pipe',env:{HOME:home,PATH:'/usr/bin:/bin'},
  })
  assert.equal(filtered.exitCode,0,filtered.stderr.toString())
  const groups = filtered.stdout.toString().trim().split('\n').filter(Boolean).flatMap(x=>JSON.parse(x).groups)
  assert.ok(groups.some((x:any)=>x.to==='same'),'ordinary trigger refusal vanished')
  assert.ok(groups.some((x:any)=>x.to==='public'),'public refusal vanished')
  assert.ok(!groups.some((x:any)=>x.to==='relay-down'),'trusted digest failure was re-notified')
  const acceptedNative=read(join(root,'native-observation')).split('\n').filter(l=>l.includes('WATCHER_PRIMARY'))
  assert.equal(acceptedNative.length,1)
  writeFileSync(join(out,'delivery.log'),read(log))
  writeFileSync(join(out,'native-late-receipt.json'),JSON.stringify(readAcceptance(hostRunDir(env),lateId),null,2)+'\n')
  writeFileSync(join(out,'doc-output.jsonl'),filtered.stdout)
  const proof={coreSHA256:fileSHA256(core),notifierSHA256:fileSHA256(notifier),withoutHttp:true,lateId,digestCorrelationId:record(digest,'correlationId'),
    untrustedChildUnmarked:true,directExecUnmarked:true,staleGenerationUnmarked:true,publicInputUnmarked:true,sameTopic:topic,docPreservedPrimary:true}
  writeFileSync(join(out,'proof.json'),JSON.stringify(proof,null,2)+'\n')
  console.log(JSON.stringify(proof))
} catch(e) {
  console.error(read(log), read(join(root,'watcher.err')), read(join(root,'watcher.out')),
    read(join(cfg.eventLogDir,'lifecycle.log')),read(join(cfg.logDir,'notifier-watcher.log')))
  throw e
} finally { await cleanup.run() }

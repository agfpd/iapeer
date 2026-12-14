import { test, expect } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { startSupervisorDaemon, killSession } from './index.ts'
import { fenceHost } from './reload.ts'

// The child owns a real open rollout descriptor (Codex) or runs the production
// OpenCode plugin with an in-process journal writer instead of a provider.
const codex = String.raw`
import {mkdirSync,openSync,writeSync,appendFileSync} from 'node:fs'
mkdirSync('.codex/sessions',{recursive:true})
const fd=openSync('.codex/sessions/native.jsonl','w')
function line(type,payload,offset){
 writeSync(fd,JSON.stringify({type,payload,timestamp:new Date(Date.now()+offset).toISOString()})+'\n')
}
line('session_meta',{id:'exact',cwd:process.cwd()},-6000)
line('event_msg',{type:'user_message'},-5000)
line('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:7000000},last_token_usage:{total_tokens:130001}}},-3000)
line('event_msg',{type:'task_complete'},-2000)
process.stdin.setRawMode(true)
process.stdin.on('data',b=>appendFileSync('result',b))
writeSync(openSync('ready','w'),'1')
`
const oc = String.raw`
import plugin from './plugin.mjs'
import {writeFileSync} from 'node:fs'
const sessionID='exact'
const event=(type,properties)=>hooks.event({event:{type,properties}})
const hooks=await plugin.server({directory:process.cwd(),client:{session:{
  get:async()=>({data:{id:sessionID,time:{created:Date.now()-6000}}}),
  messages:async()=>({data:[{info:{role:'user',time:{created:Date.now()-5000}}},
    {info:{role:'assistant',finish:'stop',time:{completed:Date.now()-2000},tokens:{input:120000,output:1,reasoning:0,cache:{read:10000,write:0}}}}]}),
  promptAsync:async({body})=>{
    const id=body.messageID,text=body.parts[0].text
    await hooks['chat.message']({sessionID},{message:{id}})
    await event('message.updated',{info:{sessionID,id,role:'user',time:{created:Date.now()}}})
    await event('message.part.updated',{part:{messageID:id,sessionID,type:'text',text}})
    writeFileSync('result',text)
    return {}
  }
}}})
setTimeout(()=>writeFileSync('ready','1'),200)
`

for (const runtime of ['codex', 'opencode'])
  test(
    runtime + ' assessment: exact idle native evidence and fenced submit',
    async () => {
      const root = realpathSync(mkdtempSync('/tmp/assessment-rt-')),
        session = runtime + '-one'
      try {
        writeFileSync(join(root, 'child.mjs'), runtime === 'codex' ? codex : oc)
        if (runtime === 'opencode')
          writeFileSync(join(root, 'plugin.mjs'), readFileSync(join(import.meta.dir, '../opencode/iapeer-plugin.mjs')))
        const result = await startSupervisorDaemon({
          session,
          runtime,
          runDir: root,
          serve: {
            argv: [process.execPath, join(root, 'child.mjs')],
            cwd: root,
            env: {
              PATH: process.env.PATH!,
              HOME: root,
              PEER_IDENTITY: session,
              IAPEER_TEST_SANDBOX: '1',
              IAPEER_ROOT: root,
              ...(runtime === 'opencode'
                ? { IAPEER_OPENCODE_SESSION: 'exact', IAPEER_OPENCODE_DIR: root, IAPEER_OPENCODE_LAUNCH_ID: 'lch1' }
                : {}),
            },
          },
        })
        expect(result.state).toBe('started')
        for (let i = 0; i < 60 && !existsSync(join(root, 'ready')); i++) await Bun.sleep(50)
        const lease = await fenceHost(root, session, false, false, true)
        try {
          expect(lease.ready).toMatchObject({ ok: true, resumeRef: 'exact', contextTokens: 130001 })
          const text = '[iapeer assessment v1 id=11111111-1111-4111-8111-111111111111]\nfixture'
          const stale = await lease.assess(text, { atMs: Date.UTC(2020, 0, 1, 2), timeZone: 'Europe/Moscow' })
          expect(stale).toMatchObject({ ok: false, error: 'assessment window closed' })
          expect(existsSync(join(root, 'result'))).toBe(false)
          const receipt = await lease.assess(text)
          expect(receipt.ok).toBe(true)
          if (runtime === 'opencode') expect(receipt.messageID).toBeDefined()
          expect(readFileSync(join(root, 'result'), 'utf8')).toContain(text)
        } finally {
          lease.close()
        }
      } finally {
        killSession(root, session)
        await Bun.sleep(350)
        rmSync(root, { recursive: true, force: true })
      }
    },
    15000,
  )

// Node 24: node scripts/verify/devin-wake-chat.mjs <stand.json>
// Dedicated project-bound verify stand, one empty Lead (wake) and one other session.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { startBrowser } from './browser.mjs'
import { createGuardReader } from './guard.mjs'
import { attachKeptStand, readStandSessions } from './stand.mjs'
import { runStep } from './steps.mjs'
import { seedProject } from './devin-queue-conflict.mjs'

// Sanitized 2.6.7 wake transcript. Keep the Watch input separate from the human request.
const assistant = 'msg_2cc5306ff001nbrS7LkZ4hOgZb'
const callId = 'devin_6d037a7b-5454-42e9-93f7-0e2a06e6a72c'
const batch = 'msg_2cc52e71bbcbbv9d5EDAoOTqOm'
const marker = { kind:'devin', callId }
const ack = {schemaVersion:1,ok:true,action:'lead.publish'}
const instruction = 'Write the final answer now, without further tools.'
const prelude = 'Private worker notes.'
const answer = 'Both workers finished'
const direct = 'Checking both workers.'
const human = 'Check the two assignments.'
const thought = 'Internal reasoning sentinel'
const description = 'Send the final answer to Chat'
const tool = {
  type:'tool', id:callId, name:'openchamber', executed:false,
  state:{status:'completed',input:{action:'lead.publish',parameters:{}},
    content:[{type:'text',text:JSON.stringify({...ack,data:{pending:true,instruction}})}],
    metadata:{openchamber:{...ack,description},truncated:false}},
}
function transcript(start) {
  const reply = (id,time,content) => ({id,type:'assistant',agent:'build',time,
    model:{providerID:'devin',id:`local-${'a'.repeat(64)}`,variant:'default'},
    finish:'stop',rawFinish:'openchamber-devin:end_turn',cost:0,
    tokens:{input:1,output:2,reasoning:0,cache:{read:0,write:0}},content})
  const idle = (id,created) => ({id,type:'idle',time:{created},outcome:'succeeded'})
  return [
    {id:'msg_2cc51a',type:'user',time:{created:start},text:human},
    reply('msg_2cc51b',{created:start+1,completed:start+2},[{type:'text',text:direct}]),
    idle('msg_2cc51c',start+3),
    {id:batch,type:'synthetic',time:{created:start+4},text:'Two workers reported.',description:'Watch: batch',
      metadata:{source:'openchamber-watch',watchId:'lead-default',batchId:batch,count:2,kind:'batch'}},
    reply(assistant,{created:start+5,completed:start+10},[
      {type:'text',text:prelude+'\n'},
      {...tool,time:{created:start+6,ran:start+7,completed:start+8}},
      {type:'text',text:answer},
    ]),idle('msg_2cc531',start+11),
  ]
}

const file = process.argv[2]
const info = JSON.parse(readFileSync(file,'utf8'))
assert.match(info.uiUrl,/^http:\/\/localhost:\d+$/)
assert.match(info.apiUrl,/^http:\/\/localhost:\d+$/)
assert.equal(info.project,`${info.root}/project`)
const stand = await attachKeptStand(info)
const hosted = createGuardReader(stand.guardLog)
const baseline = await readStandSessions(stand.apiUrl)
const id = info.wake
assert.equal(baseline.length,2)
assert.ok(baseline.some(row => row.id === id))
const other = baseline.find(row => row.id !== id).id
const endpoint = `/api/session/${id}`
const url = stand.apiUrl+endpoint
const read = async () => (await fetch(url).then(r => r.json())).data
const initial = await read()
assert.equal(initial.title,'Watch fixture')
assert.ok(initial.metadata.openchamber.lead.at)
assert.deepEqual((await fetch(url+'/message').then(r => r.json())).data,[])
const messages = transcript(initial.time.created)
// Additional negative and privacy controls, kept separate from the recorded shape.
const pending = structuredClone(messages.slice(0,-1))
const unfinished = pending.at(-1)
delete unfinished.finish
delete unfinished.rawFinish
delete unfinished.time.completed
const reasoning = structuredClone(messages)
reasoning.at(-2).content.splice(2,0,{type:'reasoning',text:thought})
let history = messages
const dir = join(dirname(file),`wake-${Date.now()}`)
mkdirSync(dir)
console.log(dir)
const events = []
const errors = []
let reads = 0
async function setMarker(value) {
  const metadata = {openchamber:{lead:initial.metadata.openchamber.lead,leadPublished:value ? {[assistant]:value} : {}}}
  const response = await fetch(url,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({metadata})})
  assert.ok(response.ok,`Metadata PATCH ${response.status}`)
  assert.deepEqual((await read()).metadata,metadata)
}
async function replay(page) {
  async function handle({requestId,request}) {
    const {hostname,pathname} = new URL(request.url)
    const send = (name,params) => page.client.send(`Fetch.${name}`,{requestId,...params})
    if (hostname === 'models.dev') return send('failRequest',{errorReason:'BlockedByClient'})
    assert.ok([stand.uiUrl,stand.apiUrl].includes(new URL(request.url).origin))
    if (request.method === 'POST' && pathname === '/api/git/status/batch') return send('fulfillRequest',{responseCode:404})
    if (request.method === 'PUT' && pathname === '/api/config/settings') return send('continueRequest')
    if (request.method === 'POST' && ['/auth/url-token','/api/fs/directory-stats','/api/push/visibility','/api/git/projects','/api/git/project-worktrees',
      '/api/tracked-items/interest','/api/tracked-items/presence',`/api/sessions/${id}/view`,`/api/sessions/${other}/view`].includes(pathname)) return send('continueRequest')
    assert.equal(request.method,'GET',pathname)
    if (pathname !== endpoint+'/message') return send('continueRequest')
    reads++
    const body = JSON.stringify({data:history.toReversed(),cursor:{previous:null,next:null}})
    return send('fulfillRequest',{responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(body).toString('base64')})
  }
  page.client.on('Fetch.requestPaused',event => handle(event).catch(error => {
    errors.push(error.message)
    page.client.send('Fetch.failRequest',{requestId:event.requestId,errorReason:'BlockedByClient'}).catch(() => {})
  }))
  await page.client.send('Fetch.enable',{patterns:[{urlPattern:'*'}]})
}
async function run(page) {
  const vocabulary = JSON.parse(readFileSync(new URL('./vocabulary.json',import.meta.url)))
  vocabulary.chatTab = {selector:'button[data-lead-chat]'}
  vocabulary.activityTab = {selector:'button[data-lead-activity]'}
  const ctx = {page,stand,vocabulary,vars:{project:stand.project},dir,shots:0,artifacts:[]}
  const act = (action,on,fields) => runStep({do:action,on,...fields},ctx)
  const shot = name => page.screenshot(join(dir,name+'.png'))
  async function chat(name,published) {
    await act('see','chat.answer',{text:direct,timeout:12})
    await act(published?'see':'gone','chat.answer',{text:answer,timeout:10})
    await act('steady','chat.answer',{text:direct,count:1,ms:600})
    assert.ok(await page.evaluate(`!!document.querySelector('[data-lead-chat][aria-pressed=true]')`))
    const text = await page.evaluate('document.body.innerText')
    const answers = await page.evaluate(`Array.from(document.querySelectorAll('[data-message-select-unit^="answer:"]'),node => node.innerText.trim())`)
    assert.deepEqual(answers,published ? [direct,answer] : [direct])
    for (const value of [human,direct,answer,prelude,thought,description,'lead.publish',instruction,'Two workers reported.','Sent the answer to Chat']) {
      assert.equal(text.split(value).length-1,Number(value===human || value===direct || (value===answer && published)),value)
    }
    events.push({name,published,reads})
    console.log(name,reads)
    await shot(name)
  }
  await setMarker(null)
  await replay(page)
  const checkProject = await seedProject(page,stand)
  await act('open',undefined,{session:id})
  await checkProject()
  await chat('missing',false)
  await setMarker(marker)
  await chat('published',true)
  await act('click','activityTab')
  await act('see','chat.message',{text:prelude,timeout:8})
  await act('see','chat.message',{text:'Sent the answer to Chat'})
  const raw = await page.evaluate('document.body.innerText')
  let position = -1
  for (const value of [human,direct,'Watch: batch','Two workers reported.',prelude,'Sent the answer to Chat',answer]) {
    assert.ok(raw.indexOf(value) > position,value)
    assert.equal(raw.split(value).length,2)
    position = raw.indexOf(value)
  }
  await shot('activity')
  await act('click','chatTab')
  await chat('returned',true)
  await setMarker({...marker,callId:callId.replace('6d03','7d03')})
  await chat('changed',false)
  await setMarker(marker)
  await chat('republished',true)
  await setMarker(null)
  await chat('removed',false)
  await setMarker(marker)
  await chat('restored',true)
  await act('click','sidebar.row',{session:other})
  await act('see','sidebar.activeRow',{session:other})
  await act('click','sidebar.row',{session:id})
  await act('see','sidebar.activeRow',{session:id})
  await chat('reopened',true)
  for (const [name,rows] of [['reloaded',messages],['pending',pending],['reasoning',reasoning]]) {
    history = rows
    const before = reads
    await act('reload')
    await chat(name,rows !== pending)
    assert.ok(reads > before)
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(page.consoleErrors,[])
  assert.deepEqual(page.sourceUpdates,[])
  assert.deepEqual(hosted(),[])
  assert.deepEqual(await readStandSessions(stand.apiUrl),baseline)
  writeFileSync(join(dir,'proof.json'),JSON.stringify({messages,marker,events},null,2))
}
const browser = await startBrowser({})
try {
  const page = await browser.newPage()
  try { await run(page) } catch (error) {
    console.log({errors,reads,console:page.consoleErrors})
    await page.screenshot(join(dir,'failure.png'))
    throw error
  } finally { await page.dispose() }
} finally { await browser.stop() }

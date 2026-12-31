// Node 24, dedicated verify stand with one empty fixture session (two for away and edited).
// node scripts/verify/devin-queue.mjs <stand.json> <mode> [project|cold]
// Modes: desktop, phone, rtl, ordinary, steer, uncertain, away, edited, tabs,
// lost, peer-away, peer-shown, refused, accepted, unknown, rollback, stale.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { startBrowser } from './browser.mjs'
import { createGuardReader } from './guard.mjs'
import { attachKeptStand, readStandSessions } from './stand.mjs'
import { runStep } from './steps.mjs'
import { busyFixture, mockQueue, publish } from './devin-queue-fixture.mjs'
import { delayedQueue } from './devin-queue-lifecycle.mjs'
import { draftConflict, seedProject } from './devin-queue-conflict.mjs'

const [, , file, mode = 'desktop', profile = 'project'] = process.argv
const conflict = ['refused','accepted','unknown','rollback','stale'].includes(mode)
const steering = mode === 'steer'
const switching = ['away','edited','peer-away','peer-shown'].includes(mode)
const paired = ['tabs','lost','peer-away','peer-shown'].includes(mode)
assert.ok(process.argv.length <= 5 && ['project','cold'].includes(profile))
assert.ok(conflict || switching || paired || ['desktop','phone','rtl','ordinary','steer','uncertain'].includes(mode))
const phone = mode === 'phone'
const rtl = mode === 'rtl'
const ordinary = mode === 'ordinary' || steering
const info = JSON.parse(readFileSync(file, 'utf8'))
assert.match(info.uiUrl, /^http:\/\/localhost:\d+$/)
assert.match(info.apiUrl, /^http:\/\/localhost:\d+$/)
assert.equal(info.project, `${info.root}/project`)
const stand = await attachKeptStand(info)
const hosted = createGuardReader(stand.guardLog)
const baseline = await readStandSessions(stand.apiUrl)
assert.ok(baseline.length === 2 || (!switching && baseline.length === 1))
const id = info.queueOrigin ?? baseline[0].id
assert.ok(baseline.some(row => row.id === id))
const other = baseline.find(row => row.id !== id)?.id
const dir = join(dirname(file), `${mode}-${Date.now()}`)
mkdirSync(dir)
console.log(dir)
const vocabulary = JSON.parse(readFileSync(new URL('./vocabulary.json',import.meta.url)))
const group = `[role="group"][aria-label="${rtl ? 'الرسائل في قائمة الانتظار' : 'Queued messages'}"]`
Object.assign(vocabulary, {
  warning:{selector:'[data-dictation-host] [role="alert"]'},
  explicit:{selector:'[data-dictation-host] [role="alert"] + button'},
  queue:{selector:group}, status:{selector:`${group} [role="status"]`},
  remove:{selector:`${group} button[aria-label="Remove from queue"]`},
  expand:{selector:`${group} button[aria-expanded]`},
  handle:{selector:`${group} button[aria-label="Drag to reorder"]:enabled`},
  model:{selector:phone ? 'button[title="Gemini 4 Neon XHigh"]' : vocabulary['composer.model'].selector},
  name:{selector:'[role="option"] span[id$="-name"]'},
  search:{selector:'input[role="combobox"]'},
})
const browser = await startBrowser({})
let wire
async function run(page) {
  const ctx = {page, stand, vocabulary, vars:{project:stand.project}, dir, shots:0, artifacts:[]}
  const step = (action,on,fields) => {
    console.log(action,on ?? '',fields?.text ?? fields?.key ?? '')
    return runStep({do:action,on,...fields},ctx)
  }
  const see = (on,text) => step('see',on,{text,inView:true,timeout:8})
  const click = (on,text) => step('click',on,{text,timeout:8})
  const shot = name => step('screenshot',undefined,{name:`${mode}-${name}`})
  const type = async text => {
    await click('composer.editor')
    await step('type',undefined,{text})
  }
  const enter = (mod = false) => step('press',undefined,{key:'Enter',mods:mod ? ['mod'] : []})
  const label = 'Gemini 4 Neon XHigh'
  await page.client.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:phone?'light':'dark'},{name:'prefers-reduced-motion',value:'reduce'}]})
  await step('settings', undefined, {values:{defaultModel:'perf/stream-20000cps',enterToSend:true,enterToSendConfigured:true,followUpBehavior:phone||rtl||steering?'steer':'queue'}})
  const verifySeed = profile === 'project' ? await seedProject(page,stand) : null
  await step('open',undefined,{phone,session:id})
  await verifySeed?.()
  if (rtl) {
    await page.evaluate(`localStorage.setItem('openchamber.i18n.v1',JSON.stringify({locale:'ar'}))`)
    await step('reload')
    await step('see','composer.model',{text:'Fixture'})
    assert.equal(await page.evaluate('document.documentElement.dir'),'rtl')
  }
  if (phone) await click('phone.expandComposer')
  const initial = phone ? 'picker.phoneTrigger' : 'composer.model'
  await step('see',initial,{text:'Fixture'})
  wire = await mockQueue(page,id,ordinary)
  wire.session.directory = await busyFixture(page,id,ordinary)
  if (!ordinary) {
    await click(initial)
    await click('search')
    await step('type',undefined,{text:label})
    await step('click','name',{text:label,exact:true})
    await see('model',label)
  }
  await page.evaluate(`window.startFixture(); window.setFixtureActive(true)`)
  if (!rtl) await see('composer.stop')
  const first = 'Check the draft'
  assert.equal(wire.session.directory,stand.project)
  if (conflict) return draftConflict({page,ctx,wire,mode,id,first})
  // Open a blank peer in tabs, and a peer with the saved draft in lost.
  if (mode !== 'tabs') await type(first)
  const enqueues = () => wire.attempts.filter(a => a.method === 'POST' && a.path.endsWith('/items'))
  if (steering) {
    await enter()
    assert.ok(await page.poll(`window.trace.some(entry => entry[0] === 'prompt')`,8000))
    await step('gone','composer.editor',{text:first})
    await step('steady','queue',{count:0,ms:600})
    assert.deepEqual(await page.evaluate(`window.trace.filter(entry => entry[0] === 'prompt')`),
      [['prompt',{sessionID:id,text:first,delivery:'steer'}]])
    await shot('submitted')
    return
  }
  if (switching || paired) {
    return delayedQueue({page, ctx, wire, mode, id, other, first, step, see, shot, enter, type, paired})
  }
  if (mode === 'uncertain') {
    await page.evaluate('window.missIntent = true')
    await enter()
    await see('toast','Not queued. Your draft is still here.')
    await see('composer.editor',first)
    await step('gone','queue')
    assert.equal(enqueues().length,0)
    await shot('preflight')
    await step('gone','toast',{text:'Not queued',timeout:15})
    await page.evaluate('window.missIntent = false')
    wire.uncertain = true
    await click('composer.editor')
    await enter()
    await see('toast','Delivery unconfirmed')
    await see('status','Delivery unconfirmed')
    await see('composer.editor',first)
    await see('queue',first)
    assert.equal(await page.evaluate(`document.querySelectorAll('${group} button:disabled').length`),2)
    await shot('submitted')
    await enter()
    await step('steady','queue',{count:1,ms:500})
    assert.equal(enqueues().length,1)
    assert.equal(wire.attempts.filter(a => a.method === 'GET' && a.path.endsWith(`/enqueues/${wire.pendingKey}`)).length,1)
    return
  }
  if (phone || rtl) {
    await see('warning',rtl?'Devin':'mid-turn')
    await see('explicit',rtl?'قائمة الانتظار':'Queue message')
    await shot('steer')
    if (rtl) {
      await enter()
      await step('steady','queue',{count:0,ms:500})
      await see('composer.editor',first)
      assert.equal(wire.session.items.length,0)
      await enter(true)
    } else await click('explicit')
  } else await enter()
  await step('gone','toast',{text:'Not queued'})
  await see('queue',first)
  if (!ordinary) {
    await see('status',label)
    await see('status',rtl ? 'في قائمة الانتظار' : 'Queued')
  }
  await step('gone','composer.editor',{text:first})
  await shot('queued')
  assert.equal(wire.session.items.length,1)
  assert.equal(wire.session.items[0].content,first)
  if (mode !== 'desktop') return
  await click('composer.queueButton','edit')
  await see('composer.editor',first)
  await step('gone','queue')
  await shot('edit')
  await click('composer.editor')
  await step('press',undefined,{key:'End',mods:['mod']})
  await step('type',undefined,{text:' again'})
  await enter()
  await see('queue',first+' again')
  await see('status','Queued')
  const second = 'Check tests'
  await type(second)
  await enter()
  await see('expand')
  if (await page.evaluate(`document.querySelector('${group} button[aria-expanded]').getAttribute('aria-expanded') === 'false'`)) await click('expand')
  await see('queue',second)
  await see('handle')
  await step('steady','handle',{count:2,ms:300})
  const [from,to] = await page.evaluate(`[...document.querySelectorAll('${group} button[aria-label="Drag to reorder"]')].map(node => {
    const {x,y,width,height} = node.getBoundingClientRect()
    return {x:x+width/2,y:y+height/2}
  })`)
  await page.mouse('mouseMoved',from,{})
  await page.mouse('mousePressed',from,{button:'left',buttons:1,clickCount:1})
  for (let i=1; i<=10; i++) {
    await page.mouse('mouseMoved',{x:from.x,y:from.y+(to.y-from.y)*i/10},{button:'left',buttons:1})
    await page.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))')
  }
  await page.mouse('mouseReleased',to,{button:'left',buttons:0,clickCount:1})
  await page.mouse('mouseMoved',{x:650,y:500},{})
  await step('steady','handle',{count:2,ms:450})
  await shot('reordered')
  assert.deepEqual(wire.session.items.map(row=>row.text),[second,first+' again'])
  await click('remove')
  await step('gone','expand')
  await see('queue',first+' again')
  await click('composer.stop')
  await step('steady','queue',{count:1,ms:600})
  assert.equal(wire.attempts.filter(a=>a.path.endsWith('/interrupt')).length,1)
  await page.evaluate('window.setFixtureActive(false)')
  wire.session.items[0].devin.holdReason = 'stopped'
  wire.revision++
  await publish(page,wire)
  await see('status','Stopped')
  await shot('held')
  await click('composer.queueButton','send')
  await see('status','Delivery unconfirmed')
  assert.equal(await page.evaluate(`document.querySelectorAll('${group} button:disabled').length`),3)
  assert.equal(wire.attempts.filter(a => a.path.endsWith('/send')).length, 1)
  await shot('locked')
  wire.refuse = true
  await page.evaluate(`window.setFixtureActive(true)`)
  await type('Keep this note')
  await enter()
  await see('toast','Not queued. Your draft is still here.')
  await see('composer.editor','Keep this note')
  await shot('refused')
  const writes = wire.attempts.filter(a=>a.path.endsWith('/items'))
  assert.equal(writes.length,4)
  await step('chooseFiles',undefined,{files:[{name:'notes.txt',content:'Example'}]})
  await click('composer.attach')
  await click('menu.item','Attach files')
  await see('warning','notes.txt')
  await click('composer.editor')
  await enter()
  await step('steady','composer.attachmentChip',{name:'notes.txt',count:1,ms:600})
  await see('composer.editor','Keep this note')
  assert.equal(wire.attempts.filter(a=>a.path.endsWith('/items')).length,4)
  await shot('file')
}
try {
  const page = await browser.newPage()
  try {
    await run(page)
    const posts = wire.attempts.filter(a => a.method === 'POST' && a.path.endsWith('/items'))
    assert.equal(posts.length,steering ? 0 : mode === 'desktop' ? 4 : 1)
    assert.equal(new Set(posts.map(a => a.body.clientKey)).size,posts.length)
    if (mode === 'desktop') {
      assert.deepEqual(posts.map(a => a.status),[200,200,200,409])
      assert.deepEqual(wire.attempts.filter(a => a.path.includes('/message-queue/')).map(a => a.method),['POST','POST','POST','POST','PUT','DELETE','POST','POST'])
    }
    if (mode === 'uncertain') assert.equal(posts[0].status,503)
    assert.deepEqual(wire.errors,[])
    assert.deepEqual(await readStandSessions(stand.apiUrl),baseline)
    assert.deepEqual(hosted(),[])
    console.log('Functional checks passed',mode)
    // The rollback case must log exactly its injected Send failure once.
    assert.deepEqual(page.consoleErrors,mode === 'rollback' ? ['Message send failed: Synthetic direct send failure'] : [])
    assert.deepEqual(page.sourceUpdates,[])
    console.log('Passed',mode)
  } catch (error) {
    console.log(page.consoleErrors,wire?.events)
    await (wire?.reopened ?? page).screenshot(join(dir,'failure.png'))
    throw error
  } finally {
    if (wire) {
      const rpc = wire.beforeReload ?? await page.evaluate('window.trace')
      wire.reopened?.client.close()
      const record = {mode, profile, rpc, mockTransport:true, events:wire.events, attempts:wire.attempts, errors:wire.errors}
      writeFileSync(join(dir,`${mode}-wire.json`),JSON.stringify(record,(key,value) => key === 'directory' ? '<fixture>' : value,2))
    }
    await page.dispose()
  }
} finally { await browser.stop() }

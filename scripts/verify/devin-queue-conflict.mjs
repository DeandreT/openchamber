import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Page } from './browser.mjs'
import { runStep } from './steps.mjs'
import { busyFixture, mockQueue } from './devin-queue-fixture.mjs'

// Bind only this disposable profile's initial project. Never seed a draft or queue.
export async function seedProject(page,stand) {
  const settings = await fetch(`${stand.apiUrl}/api/config/settings`).then(r => r.json())
  const project = settings.projects.find(p => p.path.replaceAll('\\','/') === stand.project)
  assert.ok(project,'Missing stand project')
  assert.equal(project.id,settings.activeProjectId)
  const target = {target:'project',projectId:project.id,directory:stand.project}
  const {identifier} = await page.client.send('Page.addScriptToEvaluateOnNewDocument',{source:`
    if (window === top && location.origin === ${JSON.stringify(stand.uiUrl)}) {
      localStorage.setItem('projects',JSON.stringify(${JSON.stringify(settings.projects)}))
      localStorage.setItem('activeProjectId',${JSON.stringify(project.id)})
      localStorage.setItem('oc.chatInput.lastDraftTarget',JSON.stringify(${JSON.stringify(target)}))
    }`})
  return async () => {
    await page.client.send('Page.removeScriptToEvaluateOnNewDocument',{identifier})
    assert.equal(await page.evaluate(`localStorage.getItem('activeProjectId')`),project.id)
  }
}

async function closeTab(tab) {
  const closed = new Promise(resolve => tab.client.socket.addEventListener('close',resolve,{once:true}))
  await tab.client.send('Page.close')
  await closed
}

export async function draftConflict({page,ctx,wire,mode,id,first}) {
  const open = () => Page.open(new URL(page.client.socket.url).port,page.browserContextId)
  const act = (tab,action) => runStep(action,{...ctx,page:tab})
  const shot = (tab,name) => tab.screenshot(join(ctx.dir,`${mode}-${name}.png`))
  const editor = `document.querySelector('${ctx.vocabulary['composer.editor'].selector}')?.innerText`
  const saved = `Object.entries(JSON.parse(localStorage.getItem('openchamber.chatDrafts.v2') || '{}').drafts ?? {}).find(([key]) => JSON.parse(key)[2] === '${id}')?.[1]?.text`
  const other = 'Independent work by B'
  const peer = await open()
  await act(peer,{do:'open',session:id})
  await act(peer,{do:'see',on:'composer.editor'})
  await mockQueue(peer,id,false,wire)
  assert.equal(await busyFixture(peer,id,false),wire.session.directory)
  await peer.evaluate('window.startFixture(); window.setFixtureActive(true)')
  await act(peer,{do:'click',on:'composer.editor'})
  await peer.insertText(other)
  assert.ok(await page.poll(`${saved} === '${other}'`,8000))
  await shot(peer,'saved')
  await closeTab(peer)
  wire.events.push('B saved and closed')
  // Keep the browser context open without mounting a third editor during submission.
  const reopened = await open()
  wire.reopened = reopened
  await page.client.send('Page.bringToFront')
  await act(page,{do:'click',on:'composer.editor'})
  assert.equal(await page.evaluate(saved),other)
  wire.refuse = ['refused','rollback','stale'].includes(mode)
  wire.uncertain = mode === 'unknown'
  await page.press('a',['mod'])
  const start = performance.now()
  await page.insertText(first)
  await page.press('Enter')
  const elapsed = Math.ceil(performance.now()-start)
  wire.events.push({inputToEnterMs:elapsed})
  assert.ok(elapsed < 500,'Missed the 500ms debounce window')
  const expected = wire.refuse ? 'Not queued' : mode === 'accepted' ? 'Queued' : 'Delivery unconfirmed'
  await act(page,{do:'see',on:mode === 'accepted' ? 'status' : 'toast',text:expected,timeout:8})
  assert.equal(await page.evaluate(saved),other)
  wire.events.push(`A ${expected}; B unchanged`)
  const recovery = `Object.values(JSON.parse(localStorage.getItem('message-queue-store')).state.quarantinedLegacyMessages).flat().filter(row => row.id.startsWith('recovery:draft-'))`
  const revision = async (tab,text) => {
    assert.ok(await tab.poll(`${recovery}.length === 1 && ${recovery}[0].text === '${text}'`,8000), 'Expected one persisted recovery revision')
    return tab.evaluate(`${recovery}[0].id`)
  }
  const revised = 'Revised work by A'
  let latest
  if (mode === 'rollback') {
    const original = await revision(page,first)
    await page.evaluate('window.failDirectSend(); window.setFixtureActive(false)')
    await act(page,{do:'gone',on:'composer.stop'})
    await act(page,{do:'click',on:'composer.editor'})
    await page.press('Enter')
    assert.ok(await page.poll(`typeof window.rejectDirect === 'function'`,8000),'Direct Send was not attempted')
    assert.ok(await page.poll(`!${editor}?.trim()`,3000),'Optimistic clear missing')
    wire.events.push('Idle direct Send pending; editor cleared')
    await page.evaluate('window.rejectDirect()')
    await act(page,{do:'see',on:'toast',text:'Synthetic direct send failure'})
    assert.ok(await page.poll(`${editor} === '${first}'`,8000),'Direct Send rollback missing')
    await act(page,{do:'steady',on:'composer.editor',text:first,count:1,ms:800})
    assert.equal(await page.evaluate(saved),other)
    assert.equal(await revision(page,first),original)
    assert.deepEqual(await page.evaluate(`window.trace.filter(entry => entry[0] === 'direct')`),
      [['direct',{sessionID:id,text:first,delivery:null,providerID:'devin'}]])
    wire.events.push('Synthetic Send failure restored A; B and manual revision intact')
    await shot(page,'restored')
  }
  if (mode === 'stale') {
    await mockQueue(reopened,id,false,wire,'B-returned')
    await act(reopened,{do:'open',session:id})
    await act(reopened,{do:'see',on:'queue',text:first})
    assert.ok(await reopened.poll(`${editor} === '${other}'`,8000))
    const original = await revision(reopened,first)
    await shot(reopened,'original')
    await page.client.send('Page.bringToFront')
    await act(page,{do:'click',on:'composer.editor'})
    await page.press('a',['mod'])
    await page.insertText(revised)
    latest = await revision(reopened,revised)
    assert.notEqual(latest,original)
    assert.equal(await page.evaluate(saved),other)
    wire.events.push({original,latest})
    await shot(page,'revised')
  }
  wire.beforeReload = await page.evaluate('window.trace')
  await closeTab(page)
  const closeMs = Math.ceil(performance.now()-start)
  wire.events.push('A closed',{inputToCloseMs:closeMs})
  if (mode === 'refused') assert.ok(closeMs < 500,'Refused tab closed after debounce')
  if (mode === 'stale') {
    await reopened.client.send('Page.bringToFront')
    await act(reopened,{do:'see',on:'queue',text:first})
    assert.equal(await revision(reopened,revised),latest)
    await act(reopened,{do:'click',on:'composer.queueButton',text:'edit'})
    await act(reopened,{do:'gone',on:'queue',text:first})
    await act(reopened,{do:'steady',on:'composer.editor',text:other,count:1,ms:800})
    assert.equal(await reopened.evaluate(editor),other)
    assert.equal(await revision(reopened,revised),latest)
    wire.events.push('Stale Edit dropped old row; B unchanged; new revision durable')
    await shot(reopened,'stale-edit')
  } else {
    await mockQueue(reopened,id,false,wire,'reopened')
    await act(reopened,{do:'open',session:id})
    assert.ok(await reopened.poll(`${editor} === '${other}'`,8000),'B draft missing on reopen')
    await act(reopened,{do:'see',on:'queue',text:first,timeout:8})
    wire.events.push('Reopened with B editor and A row')
    await shot(reopened,'reopened')
  }
  await act(reopened,{do:'reload'})
  await act(reopened,{do:'see',on:'sidebar.activeRow',session:id})
  assert.ok(await reopened.poll(`${editor} === '${other}'`,8000),'B draft missing after reload')
  const recovered = mode === 'stale' ? revised : first
  await act(reopened,{do:'see',on:'queue',text:recovered,timeout:8})
  const label = wire.refuse ? 'Not sent. Edit to recover.' : expected
  await act(reopened,{do:'see',on:'queue',text:label,timeout:8})
  await act(reopened,{do:'steady',on:'queue',text:label,count:1,ms:900})
  assert.equal(await reopened.evaluate(`document.querySelectorAll('${ctx.vocabulary.queue.selector} button[aria-label="Remove from queue"]').length`),1)
  await shot(reopened,'reload')
  wire.events.push(`Reloaded with B editor and A ${label}`)
  if (wire.refuse) {
    await act(reopened,{do:'click',on:'composer.queueButton',text:'edit'})
    await act(reopened,{do:'gone',on:'queue'})
    const lines = `Array.from(document.querySelectorAll('${ctx.vocabulary['composer.editor'].selector} .cm-line'),n=>n.textContent).join('\\n')`
    assert.ok(await reopened.poll(`${lines} === ${JSON.stringify(other+'\n\n'+recovered)}`,5000),'Edit did not merge both drafts')
    await shot(reopened,'merged')
    wire.events.push('Edit restored B, blank line, A')
    if (mode === 'stale' || mode === 'rollback') {
      assert.ok(await reopened.poll(`${saved} === ${JSON.stringify(other+'\n\n'+recovered)}`,5000),'Merged draft not persisted')
      await act(reopened,{do:'reload'})
      await act(reopened,{do:'see',on:'sidebar.activeRow',session:id})
      assert.ok(await reopened.poll(`${lines} === ${JSON.stringify(other+'\n\n'+recovered)}`,5000),'Merged draft missing after reload')
      await act(reopened,{do:'gone',on:'queue'})
      wire.events.push('Merged draft survived reload; recovery row gone')
    }
  } else if (mode === 'unknown') {
    assert.ok(await reopened.evaluate(`document.querySelectorAll('${ctx.vocabulary.queue.selector} button:disabled').length >= 2`))
  }
  await act(reopened,{do:'steady',on:'composer.editor',count:1,ms:700})
  const writes = wire.attempts.filter(a => a.path.includes('/message-queue/') && a.method !== 'GET')
  assert.deepEqual(writes.map(a => a.status),[wire.refuse ? 409 : mode === 'accepted' ? 200 : 503])
  assert.equal(writes[0].body.item.text,first)
  wire.events.push('One queue write; no automatic replay')
  assert.deepEqual(peer.consoleErrors,[])
  assert.deepEqual(peer.sourceUpdates,[])
  assert.deepEqual(reopened.consoleErrors,[])
  assert.deepEqual(reopened.sourceUpdates,[])
}

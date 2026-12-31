import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Page } from './browser.mjs'
import { busyFixture, hydrateQueue, mockQueue, publish } from './devin-queue-fixture.mjs'
import { runStep } from './steps.mjs'

// Hold only the reply. Both tabs see the same accepted server row and journal.
export async function delayedQueue({page, ctx, wire, mode, id, other, first, step, see, shot, enter, type, paired}) {
  const editor = `document.querySelector('${ctx.vocabulary['composer.editor'].selector}')?.textContent`
  const status = ctx.vocabulary.status.selector
  const assertDraft = async expected => {
    assert.ok(await page.poll(`${editor} === ${JSON.stringify(expected)}`, 5000), `Expected draft: ${expected}`)
    wire.events.push(`A draft: ${expected || '(empty)'}`)
  }
  const switchTo = async session => {
    await step('click','sidebar.row',{session})
    await step('see','sidebar.activeRow',{session})
    await see('composer.editor')
    wire.events.push(session === id ? 'origin selected' : 'other selected')
  }
  const confirmed = async tab => {
    assert.ok(await tab.poll(`document.querySelector('${status}')?.innerText.includes('Queued')`, 8000))
    assert.equal(await tab.evaluate(`document.querySelectorAll('${status}').length`), 1)
    assert.ok(await tab.evaluate(`document.querySelector('${ctx.vocabulary.queue.selector}').innerText.includes('${first}')`))
    wire.events.push(`${tab === page ? 'A' : 'B'} one queued row`)
  }
  const closedPeer = mode === 'peer-away' || mode === 'peer-shown'
  const staying = mode === 'peer-shown'
  const newer = 'New work saved by B'
  const expected = closedPeer ? newer : mode === 'edited' ? first+' revised' : ''
  const stored = session => `Object.entries(JSON.parse(localStorage.getItem('openchamber.chatDrafts.v2') || '{}').drafts ?? {}).find(([key]) => JSON.parse(key)[2] === '${session}')?.[1]`
  const persisted = session => `${stored(session)}?.text`
  const recordRevision = async phase => wire.events.push(`${phase}: ${await page.evaluate(`${stored(id)}?.touchedAt`)}`)
  const checkSaved = async (session, text) => {
    assert.ok(await page.poll(`${persisted(session)} === ${JSON.stringify(text)}`, 8000), `Missing saved draft: ${text}`)
    wire.events.push(`A read persisted: ${text}`)
  }
  let peer
  wire.gate = Promise.withResolvers()
  try {
    if (paired) {
      await page.evaluate(`window.peerRevisions = []; window.addEventListener('storage', event => {
        if (event.key === 'openchamber.chatDrafts.v2') window.peerRevisions.push(${stored(id)}?.touchedAt ?? null)
      })`)
      await recordRevision('before B opens')
      const port = new URL(page.client.socket.url).port
      peer = await Page.open(port, page.browserContextId)
      await runStep({do:'open',session:id},{...ctx,page:peer})
      await runStep({do:'see',on:'composer.editor',timeout:10},{...ctx,page:peer})
      await mockQueue(peer,id,false,wire)
      assert.equal(await busyFixture(peer,id,false), wire.session.directory)
      await peer.evaluate('window.startFixture(); window.setFixtureActive(true)')
      wire.events.push(`B opened with draft: ${await peer.evaluate(editor) || '(empty)'}`)
      await page.client.send('Page.bringToFront')
    }
    if (mode === 'tabs') await type(first)
    await recordRevision('before Enter')
    await enter()
    await see('status','Checking delivery')
    assert.ok(wire.heldKey)
    await recordRevision('held')
    const saved = `localStorage.getItem('openchamber.devin.queue.v1:${wire.heldKey}')`
    assert.equal(await page.evaluate(`JSON.parse(${saved}).text`),first)
    if (closedPeer) {
      if (!staying) {
        await switchTo(other)
        await assertDraft('')
        await type('Other draft')
        await checkSaved(other,'Other draft')
      }
      await peer.client.send('Page.bringToFront')
      const peerStep = action => runStep(action,{...ctx,page:peer})
      await peerStep({do:'click',on:'composer.editor'})
      await peerStep({do:'press',key:'a',mods:['mod']})
      await peerStep({do:'type',text:newer})
      assert.ok(await peer.poll(`${editor} === '${newer}'`,5000))
      await checkSaved(id,newer)
      await peer.screenshot(join(ctx.dir,'peer-save.png'))
      assert.deepEqual(peer.consoleErrors,[])
      assert.deepEqual(peer.sourceUpdates,[])
      const closed = new Promise(resolve => peer.client.socket.addEventListener('close',resolve,{once:true}))
      await peer.client.send('Page.close')
      await closed
      peer = undefined
      wire.events.push('B closed before reply')
      await page.client.send('Page.bringToFront')
      await checkSaved(id,newer)
      if (!staying) await assertDraft('Other draft')
      await shot('pending')
    } else if (peer) {
      assert.equal(await peer.evaluate(`JSON.parse(${saved}).text`),first)
      wire.events.push('B read shared A journal')
      await publish(page,wire)
      await step('steady','status',{text:'Checking delivery',count:1,ms:300})
      wire.events.push('A still checking after broadcast')
      await shot('broadcast')
      await hydrateQueue(peer)
      await confirmed(peer)
      assert.equal(await page.evaluate(saved),null)
      assert.ok(wire.events.includes('B receipt queued'))
      wire.events.push('A saw peer journal removal')
      await peer.screenshot(join(ctx.dir,'peer.png'))
    } else {
      await switchTo(other)
      await assertDraft('')
      await type('Other draft')
      await assertDraft('Other draft')
      if (mode === 'edited') {
        await switchTo(id)
        await assertDraft(first)
        await step('click','composer.editor')
        await step('press',undefined,{key:'End',mods:['mod']})
        await step('type',undefined,{text:' revised'})
        await assertDraft(first+' revised')
        await switchTo(other)
        await assertDraft('Other draft')
      }
      await shot('away')
    }
    assert.ok(await page.evaluate(saved) || peer)
    await recordRevision('before release')
    wire.gate.resolve(mode === 'lost' ? 'lost' : 'accepted')
    assert.ok(await page.poll(`${saved} === null`,8000))
    if (peer) {
      await confirmed(peer)
    } else if (!staying) {
      await step('steady','composer.editor',{text:'Other draft',count:1,ms:500})
      await assertDraft('Other draft')
      await step('gone','queue')
      await switchTo(id)
    }
    await confirmed(page)
    await recordRevision('confirmed')
    if (paired) wire.events.push({peerStorageEvents:await page.evaluate('window.peerRevisions')})
    await assertDraft(expected)
    if (peer) {
      assert.ok(wire.events.includes('A receipt queued'))
      assert.deepEqual(peer.consoleErrors,[])
      assert.deepEqual(peer.sourceUpdates,[])
    }
    if (!expected) {
      await step('click','composer.editor')
      const requests = wire.attempts.filter(a => a.path.includes('/message-queue/')).length
      await enter()
      await step('steady','toast',{text:'mid-turn',count:0,ms:600})
      assert.equal(wire.attempts.filter(a => a.path.includes('/message-queue/')).length,requests)
      wire.events.push('Empty Enter: no queue request or mid-turn toast')
    }
    await step('steady','status',{text:'Queued',count:1,ms:600})
    await assertDraft(expected)
    if (peer) {
      await peer.client.send('Page.bringToFront')
      await confirmed(peer)
      wire.events.push(`B after A settled: ${await peer.evaluate(editor) || '(empty)'}`)
      await peer.screenshot(join(ctx.dir,'peer-final.png'))
      await page.client.send('Page.bringToFront')
    }
    assert.equal(wire.session.items.length,1)
    assert.deepEqual(wire.attempts.filter(a => a.path.includes('/message-queue/') && a.method !== 'GET').map(a => a.method),['POST'])
    await shot('confirmed')
    if (closedPeer) {
      await checkSaved(id,newer)
      if (!staying) await checkSaved(other,'Other draft')
      wire.beforeReload = await page.evaluate('window.trace')
      await step('reload')
      await step('see','sidebar.activeRow',{session:id})
      wire.events.push('A reloaded origin')
      await assertDraft(newer)
      await confirmed(page)
      // Reload replaced the synthetic provider and live status, but not the browser draft.
      assert.equal(await busyFixture(page,id,false),wire.session.directory)
      await page.evaluate('window.startFixture(); window.setFixtureActive(true)')
      await step('steady','composer.editor',{text:newer,count:1,ms:800})
      await assertDraft(newer)
      await shot('reloaded')
      if (!staying) {
        await switchTo(other)
        await assertDraft('Other draft')
        await shot('other')
      }
    }
  } finally {
    wire.gate.resolve('lost')
    peer?.client.close()
  }
}

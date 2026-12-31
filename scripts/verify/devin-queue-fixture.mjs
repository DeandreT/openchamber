// A disposable verify page only. Supply a busy session at the normal sync
// boundary and stub the missing managed plugin reads, never the queue store.
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { pickerProvider } from "./devin-picker-fixture.mjs"

const provider = pickerProvider()
const label = "Gemini 4 Neon XHigh"
const modelID = provider.models.find(model => model.name === label).id
const revision = "a".repeat(64)
const root = `/@fs/${fileURLToPath(new URL("../../packages/ui/src/", import.meta.url)).replaceAll("\\", "/")}`

export async function busyFixture(page, sessionId, ordinary) {
  const directory = await page.evaluate(`(async () => {
    const load = path => import(${JSON.stringify(root)} + path + '.ts')
    const { getSyncSession, getSyncChildStores } = await load('sync/sync-refs')
    const { mirrorSessionIntoKnownStores } = await load('sync/live-session-writes')
    const { applyGlobalSessionStatusEvent } = await load('sync/global-session-status')
    const { useConfigStore } = await load('stores/useConfigStore')
    const { opencodeClient } = await load('lib/opencode/client')
    window.trace = []
    const id = ${JSON.stringify(sessionId)}
    for (let attempt = 0; attempt < 80 && !getSyncSession(id); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const original = getSyncSession(id)
    if (!original) throw Error('Fixture session not synced')
    const directory = original.directory.replaceAll('\\\\','/')
    const live = await opencodeClient.getSession(id, directory)
    const native = live.directory.includes('\\\\')
    if (${process.platform === 'win32'} && (!native || live.directory === directory)) throw Error('Expected a native Windows session directory')
    if (live.directory.replaceAll('\\\\','/') !== directory) throw Error('Session directory mismatch')
    window.trace.push({livePathUsesBackslash:native, targetUsesSlash:!directory.includes('\\\\'), sameLocation:true})
    const store = getSyncChildStores().getChild(directory)
    const providers = useConfigStore.getState().providers
    if (!store || !providers.some(p => p.id === 'perf') || providers.some(p => p.id === 'devin')) throw Error('Expected isolated fixture')
    const provider = ${JSON.stringify(provider)}
    const model = ${JSON.stringify(ordinary ? {providerID:"perf",id:"stream-20000cps"} : {providerID:"devin",id:modelID})}
    const session = {...live, model, agent: 'build'}
    if (${ordinary}) {
      const sdk = opencodeClient.getScopedSdkClient(directory)
      opencodeClient.switchSessionModel = async () => true
      opencodeClient.switchSessionAgent = async () => true
      sdk.session.prompt = async ({sessionID, text, delivery}) => {
        window.trace.push(['prompt', {sessionID, text, delivery}])
        return {data:true}
      }
    } else {
      const initial = useConfigStore.getState().activeDirectoryKey
      useConfigStore.subscribe(({providers,activeDirectoryKey}) => {
        if (initial === activeDirectoryKey && providers.some(p => p.id === 'perf') && !providers.some(p => p.id === 'devin')) {
          useConfigStore.setState({providers:[...providers,provider]})
        }
      })
      useConfigStore.setState({providers: [...providers, provider]})
      const sdk = opencodeClient.getScopedSdkClient(directory)
      const revision = '${revision}'
      opencodeClient.getProvidersForConfig = async dir => dir === directory ? {providers: [provider], models: provider.models} : null
      opencodeClient.getSession = async (key, dir) => key === id && dir === directory ? session : null
      sdk.rpc.call = async ({rpcID, method, input}) => {
        window.trace.push([method,input])
        if (rpcID !== 'openchamber.devin' || input.version !== 1) throw Error('Unexpected RPC')
        if (method === 'picker') return {output: {version: 1, revision, choices: provider.models.map(m => m.devin)}}
        if (method !== 'queueIntent' || input.sessionID !== id || input.agent !== session.agent || input.revision !== revision || input.modelID !== model.id) throw Error('Unexpected intent')
        if (window.missIntent) {
          window.trace.push({preflight:'missing queueIntent'})
          throw Error('Fixture intentionally unavailable')
        }
        return {output: {version: 1, revision, selected: {label: '${label}', modelID: model.id}}}
      }
    }
    window.failDirectSend = () => {
      opencodeClient.sendMessage = ({id:sessionID, text, delivery, providerID}) => {
        window.trace.push(['direct',{sessionID,text,delivery:delivery ?? null,providerID}])
        return new Promise((_,reject) => {
          window.rejectDirect = () => reject(Error('Synthetic direct send failure'))
        })
      }
    }
    window.startFixture = () => mirrorSessionIntoKnownStores(session, directory)
    window.fixturePhase = type => {
      const status = {type}
      store.setState(state => ({session_status: {...state.session_status, [id]: status}}))
      applyGlobalSessionStatusEvent(directory, {type:'session.status', properties:{sessionID:id, status}})
    }
    // The backing stand is idle. Keep its periodic idle snapshots out of this simulated turn.
    let active = false
    store.subscribe(state => {
      if (active && state.session_status[id]?.type !== 'busy') window.fixturePhase('busy')
    })
    window.setFixtureActive = value => {
      active = value
      window.fixturePhase(value ? 'busy' : 'idle')
    }
    return directory
  })()`)
  return directory
}

export async function publish(page, { session, revision }) {
  await page.evaluate(`(async () => {
    const { useMessageQueueStore } = await import('${root}stores/messageQueueStore.ts')
    const { getRuntimeKey } = await import('${root}lib/runtime-switch.ts')
    useMessageQueueStore.getState().applyServerSession(${JSON.stringify(session)}, ${revision}, getRuntimeKey())
  })()`)
}

// CDP intercepts HTTP at the browser boundary. The isolated stand has no
// Devin runtime. Only synthetic queue responses can acknowledge a write.
export async function hydrateQueue(page) {
  await page.evaluate(`import('${root}stores/messageQueueStore.ts').then(m => m.useMessageQueueStore.getState().hydrate())`)
}

export async function mockQueue(page, sessionId, ordinary, shared, tab = shared ? 'B' : 'A') {
  const settings = shared?.settings ?? await page.evaluate(`fetch('/api/config/settings').then(res => res.json())`)
  const session = shared?.session ?? { sessionId, directory: '', sendingId: null, items: [] }
  const base = `/api/message-queue/sessions/${sessionId}`
  const state = shared ?? { revision: Date.now(), session, settings, attempts: [], errors: [], refuse: false, events: [] }
  const snapshot = extra => ({ revision: ++state.revision, session, ...extra })
  function reply(method, path, body) {
    const suffix = path.slice(base.length)
    if (method === 'PUT' && path === '/api/config/settings') return Object.assign(settings,body)
    if (method === 'POST' && /^\/api\/sessions\/ses_[a-zA-Z0-9]+\/view$/.test(path)) return true
    if (method === 'POST' && path === '/api/fs/directory-stats') return {results:body.paths.map(path => ({path,isDirectory:true}))}
    if (method === 'POST' && ['/api/git/project-worktrees','/api/git/projects'].includes(path)) {
      return {projects:body.directories.map(directory => ({directory,isGitRepository:false,worktrees:[]}))}
    }
    // No-op background writes during reload or an ordinary synthetic send.
    if (method === 'POST' && ['/api/push/visibility','/api/guests/updates/check','/api/tracked-items/presence',
      '/api/tracked-items/interest','/auth/url-token','/api/session-knowledge/sync',`/api/sessions/${sessionId}/message-sent`].includes(path)) return {}
    if (path === '/api/message-queue' && method === 'GET') return { revision: state.revision, sessions: [session] }
    if (path.endsWith(`/session/${sessionId}/interrupt`) && method === 'POST') return true
    assert.ok(path.startsWith(base), `unexpected ${method} ${path}`)
    if (suffix === '/items' && method === 'POST') {
      assert.equal(body.directory, session.directory)
      const { item, clientKey } = body
      assert.equal(item.sendConfig.providerID, ordinary ? 'perf' : 'devin')
      if (!ordinary) {
        assert.deepEqual(item.sendConfig, {providerID: 'devin', modelID, agent: 'build', devinRevision: revision})
        assert.deepEqual(item.attachments, [])
        assert.deepEqual(item.context, [])
        assert.equal(item.text, item.content)
        assert.match(clientKey, /^queued-[a-f0-9-]{36}$/)
        assert.deepEqual(body, {directory:session.directory, clientKey, item:{content:item.text, text:item.text, attachments:[], context:[], sendConfig:item.sendConfig}})
        if (state.uncertain) {
          state.pendingKey = clientKey
          return null
        }
      }
      if (state.refuse) return null
      const id = `row-${state.revision}`
      const devin = ordinary ? undefined : {label, phase:'queued', canEdit:true, canRemove:true, canSend:true}
      session.items.push({...item, clientKey, id, createdAt:Date.now(), devin})
      return snapshot({itemId:id, status:'queued'})
    }
    if (method === 'GET' && state.heldKey && suffix === `/enqueues/${state.heldKey}`) {
      const item = session.items.find(row => row.clientKey === state.heldKey)
      assert.ok(item)
      return {revision:state.revision,session,status:'queued',itemId:item.id,clientKey:item.clientKey}
    }
    if (method === 'GET' && state.pendingKey && suffix === `/enqueues/${state.pendingKey}`) {
      return {revision:state.revision,session,status:'missing',itemId:null,clientKey:state.pendingKey}
    }
    if (method === 'PUT' && suffix === '/order') {
      assert.deepEqual(body.itemIds, session.items.map(item => item.id).reverse())
      session.items.reverse()
      return snapshot()
    }
    const row = session.items.find(item => suffix === `/enqueues/${item.clientKey}` || suffix.startsWith(`/items/${item.id}/`))
    assert.ok(row, suffix)
    if (method === 'DELETE') {
      assert.equal(suffix, `/enqueues/${row.clientKey}`)
      session.items.splice(session.items.indexOf(row), 1)
      return snapshot()
    }
    assert.equal(method, 'POST')
    if (suffix.endsWith('/take')) {
      assert.deepEqual(body, {clientKey:row.clientKey})
      session.items.splice(session.items.indexOf(row), 1)
      return snapshot({item:row})
    }
    assert.equal(suffix, `/items/${row.id}/send`)
    assert.deepEqual(body, {clientKey:row.clientKey, revision:state.revision})
    assert.equal(row.devin.holdReason, 'stopped')
    session.sendingId = row.id
    row.devin = { label, phase:'claimed', holdReason:'outcome-unknown', canEdit:false, canSend:false, canRemove:false }
    return snapshot()
  }
  async function handle({ requestId, request }) {
    const {method, url, postData} = request
    const { hostname, pathname: path } = new URL(url)
    if (method === 'GET' && hostname === 'models.dev') {
      state.attempts.push({method, path:'models.dev', blocked:true})
      return page.client.send('Fetch.failRequest', {requestId, errorReason:'BlockedByClient'})
    }
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(hostname), 'Unexpected non-loopback request blocked')
    if (method === 'GET' && !path.startsWith('/api/message-queue')) return page.client.send('Fetch.continueRequest', {requestId})
    console.log(method, path)
    const attempt = {method, path, tab}
    state.attempts.push(attempt)
    const body = postData ? JSON.parse(postData) : null
    if (path.startsWith(base)) attempt.body = body
    if (method === 'POST' && path === '/api/git/status/batch') {
      attempt.status = 404 // Use the local read-only GET fallback.
      return page.client.send('Fetch.fulfillRequest', {requestId,responseCode:404})
    }
    const result = reply(method, path, body)
    if (state.gate && method === 'POST' && path === `${base}/items`) {
      assert.ok(!state.heldKey, 'Duplicate enqueue')
      state.heldKey = body.clientKey
      state.events.push('A POST held')
      const disposition = await state.gate.promise
      state.events.push(`A POST ${disposition}`)
      if (disposition === 'lost') {
        attempt.lost = true
        return page.client.send('Fetch.failRequest', {requestId, errorReason:'ConnectionReset'})
      }
    }
    if (method === 'GET' && path.startsWith(`${base}/enqueues/`)) state.events.push(`${attempt.tab} receipt ${result.status}`)
    attempt.status = result !== null ? 200 : state.uncertain ? 503 : 409
    return page.client.send('Fetch.fulfillRequest', {requestId, responseCode:attempt.status,
      responseHeaders:[{name:'Content-Type', value:'application/json'}], body:Buffer.from(JSON.stringify(result ?? {})).toString('base64')})
  }
  page.client.on('Fetch.requestPaused', event => {
    handle(event).catch(error => {
      console.error(error.message)
      state.errors.push(error.message)
      page.client.send('Fetch.failRequest', {requestId:event.requestId, errorReason:'BlockedByClient'}).catch(() => {})
    })
  })
  await page.client.send('Fetch.enable', {patterns:[{urlPattern:'*'}]})
  return state
}

// Windows/macOS, on a private stand kept by `bun run verify -- model-picker.keyboard.current --keep`.
// node scripts/verify/devin-picker.mjs tmp/verify/<run>/stand.json
// The stand intentionally has no Devin executable. Supply only the scoped display
// projection at the catalog boundary. The managed smoke covers discovery and RPC.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { startBrowser } from "./browser.mjs"
import { pickerProvider } from "./devin-picker-fixture.mjs"
import { createGuardReader } from "./guard.mjs"
import { attachKeptStand, readStandSessions } from "./stand.mjs"
import { runStep } from "./steps.mjs"

const file = process.argv[2]
const info = JSON.parse(readFileSync(file, "utf8"))
assert.match(info.uiUrl, /^http:\/\/localhost:\d+$/)
assert.match(info.apiUrl, /^http:\/\/localhost:\d+$/)
assert.equal(info.project, `${info.root}/project`)
const stand = await attachKeptStand(info)
const hosted = createGuardReader(stand.guardLog)
const baseline = await readStandSessions(stand.apiUrl)
assert.equal(baseline.length, 1, "Keep the single fixture from model-picker.keyboard.current")
const dir = join(dirname(file), `devin-picker-${Date.now()}`)
mkdirSync(dir)
const vocabulary = JSON.parse(readFileSync(new URL("./vocabulary.json", import.meta.url), "utf8"))
Object.assign(vocabulary, {
  "picker.search": { selector: 'input[role="combobox"][placeholder="Search all models"]' },
  "picker.focusedSearch": { selector: 'input[role="combobox"]:focus' },
  "picker.fusionTrigger": { selector: 'button[title^="Fusion ("]' },
  "picker.facet": { selector: '[data-slot="select-trigger"][aria-label="{label}"]' },
  "picker.value": { selector: '[data-slot="select-item"]' },
  "picker.toggle": { selector: 'button[aria-pressed]' },
  "picker.pair": { selector: 'bdi[aria-live="polite"]' },
  "picker.options": { selector: 'button[aria-label="Model options for {model}"]' },
  "picker.back": { selector: 'button' },
  "picker.card": { selector: '[data-slot="tooltip-content"]:has(bdi[aria-live])' },
  "picker.railIcon": { selector: '[data-model-picker-rail-section][aria-label="Devin"] svg' },
  "picker.variant": { selector: '[role="option"][data-highlighted] [data-model-picker-thinking-button]' },
  "picker.rtlSearch": { selector: 'input[role="combobox"][placeholder="البحث في جميع النماذج"]' },
  "picker.rtlOptions": { selector: 'button[aria-label="خيارات النموذج \u2068{model}\u2069"]' },
  "picker.rate": { selector: '[role="dialog"] bdi' },
  "picker.name": { selector: '[role="option"] span[id$="-name"]' },
  "picker.warning": { selector: '[data-dictation-host] [role="alert"]' },
  "picker.disabledSend": { selector: `${vocabulary["composer.send"].selector}:disabled` },
  "picker.enabledSend": { selector: `${vocabulary["composer.send"].selector}:enabled` },
})
const config = `/@fs/${fileURLToPath(new URL("../../packages/ui/src/stores/useConfigStore.ts", import.meta.url)).replaceAll("\\", "/")}`
const selection = `/@fs/${fileURLToPath(new URL("../../packages/ui/src/sync/selection-store.ts", import.meta.url)).replaceAll("\\", "/")}`
const provider = pickerProvider()
const route = label => provider.models.find(model => model.name === label).id
async function expectRoute(page, label) {
  const actual = await page.evaluate(`import(${JSON.stringify(selection)}).then(({useSelectionStore}) => useSelectionStore.getState().getSessionModelSelection(${JSON.stringify(baseline[0].id)}))`)
  assert.deepEqual(actual, { providerId: "devin", modelId: route(label) })
  console.log(label, actual.modelId)
}
const neon = "Gemini 4 Neon XHigh"
const fusion = `Fusion (${neon} + SWE-2.1 Medium)`
const fast = "Claude Opus 5.5 XHigh Fast"

// The app refreshes its catalog when Settings opens and while data loads.
// Expose the same synthetic offer on each refresh of this one fixture directory.
async function supplyCatalog(page) {
  await page.evaluate(`(async () => {
    const { useConfigStore } = await import(${JSON.stringify(config)})
    const initial = useConfigStore.getState()
    if (!initial.providers.some(p => p.id === 'perf') || initial.providers.some(p => p.id === 'devin')) {
      throw Error('Expected the isolated performance fixture only')
    }
    const offer = ${JSON.stringify(provider)}
    function supply({activeDirectoryKey, providers}) {
      if (activeDirectoryKey !== initial.activeDirectoryKey || !providers.some(p => p.id === 'perf')) return
      if (providers.some(p => p.id === 'devin')) return
      const ordinary = providers.map(p => p.id !== 'perf' ? p : {
        ...p, models: p.models.map(model => model.id !== 'code-20000cps' ? model : {
          ...model, variants: [{id: 'low', settings: {}}, {id: 'high', settings: {}}],
        }),
      })
      useConfigStore.setState({ providers: [...ordinary, offer] })
    }
    const unsubscribe = useConfigStore.subscribe((state, previous) => {
      if (state.providers !== previous.providers) supply(state)
    })
    window.addEventListener('pagehide', unsubscribe, {once: true})
    supply(initial)
  })()`)
}

// Check the last painted word, not just textContent: ellipsized rows still
// contain the entire name and can be found by the normal text selector.
async function checkFusionRows(page) {
  const names = [fusion, `Fusion (${neon} + SWE-2.1 Low)`]
  const bounds = await page.evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (innerWidth !== 390) throw Error('Expected 390px phone')
    return ${JSON.stringify(names)}.map(name => {
      const label = [...document.querySelectorAll('[role="option"] span[id$="-name"]')].findLast(node => node.textContent === name)
      const row = label?.closest('[role="option"]')
      if (!row || row.getAttribute('aria-disabled') === 'true') throw Error('Missing selectable ' + name)
      const range = document.createRange()
      range.setStart(label.firstChild, name.lastIndexOf(' ') + 1)
      range.setEnd(label.firstChild, name.length)
      const end = range.getBoundingClientRect()
      const box = row.getBoundingClientRect()
      const hit = document.elementFromPoint(end.right - 2, end.top + end.height / 2)
      if (!label.contains(hit) || end.right > box.right || end.bottom > box.bottom + 1 || label.scrollWidth > label.clientWidth + 1) {
        throw Error('Clipped Sidekick: ' + name)
      }
      return { name, top: box.top, bottom: box.bottom, suffixRight: end.right }
    })
  })()`)
  console.log("Phone Fusion bounds", bounds)
  bounds.sort((a, b) => a.top - b.top)
  assert.ok(bounds[0].bottom <= bounds[1].top + 1, "Fusion rows overlap")
}

async function checkCard(page, required) {
  const placement = await page.evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const card = document.querySelector('[data-slot="tooltip-content"]:has(bdi[aria-live])')
    if (!card) return null
    const row = document.querySelector('[role="option"][aria-selected="true"]')
    const {x, y, right, bottom} = card.getBoundingClientRect()
    const anchor = row.getBoundingClientRect()
    return { x, y, gap: Math.max(x - anchor.right, anchor.left - right), overlaps: y < anchor.bottom && bottom > anchor.top }
  })()`)
  console.log('Price card', placement)
  if (!required && !placement) return
  assert.ok(placement?.overlaps && placement.gap >= -1 && placement.gap < 100, 'Price card detached from the selected row')
}

async function checkTextOnly(page, step, shot) {
  const draft = "Keep this draft"
  const name = "notes.txt"
  const text = `${neon} accepts text only. Remove ${name} or choose another model.`
  const retained = async () => {
    await step("see", "composer.editor", { text: draft })
    await step("see", "composer.attachmentChip", { name, inView: true })
    await step("see", "picker.warning", { text, inView: true })
    await step("see", "picker.disabledSend")
    await step("gone", "composer.queue")
  }
  await step("click", "composer.editor")
  await step("type", undefined, { text: draft })
  await step("chooseFiles", undefined, { files: [{ name, content: "Fixture note" }] })
  await step("click", "composer.attach")
  await step("click", "menu.item", { text: "Attach files" })
  await retained()

  // Fail closed at the browser boundary even if the composer regresses.
  const attempts = []
  const pending = []
  const unsubscribe = page.client.on("Fetch.requestPaused", ({ requestId, request }) => {
    const read = ["GET", "HEAD", "OPTIONS"].includes(request.method)
    if (!read) attempts.push([request.method, new URL(request.url).pathname])
    const response = read ? page.client.send("Fetch.continueRequest", { requestId })
      : page.client.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
    pending.push(response.catch(error => attempts.push(error.message)))
  })
  await page.client.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] })
  await step("click", "composer.editor")
  await step("press", undefined, { key: "Enter" })
  await retained()
  const point = await page.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector(${JSON.stringify(vocabulary["picker.disabledSend"].selector)}).getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  })()`)
  await page.pressMouse(point, "left", 1, [])
  await step("steady", "chat.userBubble", { count: 0, ms: 1000 })
  await retained()
  await shot("blocked-file")
  unsubscribe()
  await Promise.all(pending)
  await page.client.send("Fetch.disable")
  assert.deepEqual(attempts, [], "Blocked send attempted a write")
  await step("click", "composer.model")
  await step("click", "picker.search")
  await step("type", undefined, { text: "code-20000cps" })
  await step("click", "picker.option", { text: "Fixture code, seeding speed" })
  await step("see", "composer.model", { text: "Fixture code, seeding speed" })
  await step("gone", "picker.warning")
  await step("see", "composer.editor", { text: draft })
  await step("see", "composer.attachmentChip", { name })
  await step("see", "picker.enabledSend")
  await step("gone", "picker.search")
  await step("gone", "toast", { text, timeout: 15 })
  await shot("file-recovered")
}

async function exercise(page, mode) {
  const phone = mode === "phone"
  const ctx = { page, stand, vocabulary, vars: { project: stand.project }, dir, shots: 0, artifacts: [] }
  const step = (action, on, fields) => {
    console.log(action, on ?? "", fields?.text ?? fields?.key ?? "")
    return runStep({ do: action, on, ...fields }, ctx)
  }
  const shot = name => step("screenshot", undefined, { name })
  const search = async text => {
    await step("click", "picker.search")
    await step("type", undefined, { text })
  }
  const theme = phone ? "light" : "dark"
  await page.client.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" },
  ] })
  await step("settings", undefined, { values: { defaultModel: "perf/stream-20000cps", favoriteModels: [], recentModels: [] } })
  await step("open", undefined, { phone, session: baseline[0].id })
  if (mode === "rtl") {
    await page.evaluate(`localStorage.setItem('openchamber.i18n.v1', JSON.stringify({locale: 'ar'}))`)
    await step("reload")
  }
  if (phone) await step("click", "phone.expandComposer")
  const trigger = phone ? "picker.phoneTrigger" : "composer.model"
  await step("see", trigger, { text: "Fixture" })
  await supplyCatalog(page)
  await step("click", trigger)
  if (mode === "rtl") {
    assert.equal(await page.evaluate('document.documentElement.dir'), 'rtl')
    await step("click", "picker.rtlSearch")
    await step("type", undefined, { text: fusion })
    await step("click", "picker.rtlOptions", { model: fusion })
    await step("see", "picker.pair", { text: fusion, exact: true })
    await shot("rtl-details")
    await step("press", undefined, { key: "Escape" })
    await step("see", "picker.rtlSearch")
    return
  }
  if (phone) {
    await search(fusion)
    await step("click", "picker.option", { text: fusion, button: "long" })
    await step("see", "picker.detailsButton", { text: "Use model" })
    const pair = text => step("see", "picker.pair", { text, exact: true })
    const toggle = text => step("click", "picker.toggle", { text, exact: true })
    const choose = async (label, text) => {
      await step("click", "picker.facet", { label })
      await step("click", "picker.value", { text, exact: true })
    }
    await pair(fusion)
    for (const rate of ["$3", "$0.15", "$15", "$0.5", "$0.05", "$2.5"]) {
      await step("see", "picker.rate", { text: rate, exact: true })
    }
    await step("gone", "picker.toggle", { text: "Fast Mode" })
    await shot("touch-fusion")
    const swipe = async (start, distance) => {
      for (let i = 0; i <= 12; i++) {
        await page.client.send("Input.dispatchTouchEvent", {
          type: i ? "touchMove" : "touchStart", touchPoints: [{ x: 185, y: start + distance * i / 12 }],
        })
        await page.evaluate("new Promise(resolve => requestAnimationFrame(() => resolve(true)))")
      }
      await page.client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    }
    await swipe(680, -150)
    await step("see", "picker.rate", { text: "$2.5", exact: true, inView: true })
    await shot("touch-sidekick")
    await swipe(510, 150)
    await toggle("High")
    await pair("Fusion (Gemini 4 Neon High + SWE-2.1 Medium)")
    await toggle("XHigh")
    await choose("Sidekick", "SWE-2.1 Low")
    await pair(`Fusion (${neon} + SWE-2.1 Low)`)
    await step("gone", "picker.facet", { label: "Fusion lead" })
    await step("gone", "picker.rate", { text: "$0.05" })
    await choose("Sidekick", "SWE-2.1 Medium")
    await choose("Fusion lead", "Claude Opus 5.5")
    await toggle("Fast Mode")
    await pair(`Fusion (${fast} + SWE-2.1 Medium)`)
    await shot("touch-fast")
    await toggle("Fast Mode")
    await choose("Fusion lead", "Gemini 4 Neon")
    await pair(fusion)
    await step("click", "picker.detailsButton", { text: "Use model" })
    await step("gone", "picker.search")
    await step("see", "picker.fusionTrigger", { text: fusion })
    await expectRoute(page, fusion)
    await step("click", "picker.fusionTrigger")
    await search("code-20000cps")
    await step("click", "picker.option", { text: "Fixture code, seeding speed" })
    await step("see", trigger, { text: "Fixture code, seeding speed" })
    await step("click", "phone.sessions")
    await step("click", "sidebar.settings")
    await step("click", "settings.search", { timeout: 60 })
    await step("type", undefined, { text: "default agent" })
    await step("click", "settings.searchResult", { text: "Default agent" })
    await step("click", "settings.rowButton", { item: "sessions.default-model" })
    await search(neon)
    await step("see", "picker.option", { text: neon })
    await step("see", "picker.option", { text: fusion })
    await step("see", "picker.option", { text: `Fusion (${neon} + SWE-2.1 Low)` })
    await shot("touch-settings")
    await checkFusionRows(page)
    await step("click", "picker.name", { text: neon, exact: true })
    await step("settings", undefined, { expect: { defaultModel: `devin/${route(neon)}` } })
    await step("click", "settings.rowButton", { item: "sessions.default-model" })
    await search("stream-20000cps")
    await step("click", "picker.option", { text: "Fixture stream, seeding speed" })
    await step("settings", undefined, { expect: { defaultModel: "perf/stream-20000cps" } })
    return
  }
  if (mode === "media") {
    await search(neon)
    await step("click", "picker.name", { text: neon, exact: true })
    await step("see", trigger, { text: neon })
    await expectRoute(page, neon)
    await step("click", trigger)
    await step("click", "picker.groupRow", { group: "Recently used", text: neon })
    await step("gone", "picker.search")
    await expectRoute(page, neon)
    const pick = await page.evaluate(`import(${JSON.stringify(selection)}).then(({useSelectionStore}) => useSelectionStore.getState().getSessionModelPick(${JSON.stringify(baseline[0].id)}))`)
    assert.deepEqual(pick, { providerId: "devin", modelId: route(neon) })
    return checkTextOnly(page, step, shot)
  }
  await search("gemini neon xhigh")
  await step("see", "picker.option", { text: neon })
  await step("see", "picker.railIcon")
  await shot("search")
  await step("click", "picker.options", { model: neon })
  await step("click", "picker.toggle", { text: "High", exact: true })
  await step("see", "picker.pair", { text: "Gemini 4 Neon High", exact: true })
  await step("click", "picker.back", { text: "Back", exact: true })
  await step("field", "picker.search", { equals: "gemini neon xhigh" })
  await step("press", undefined, { key: "Escape" })
  await step("gone", "picker.search")
  await step("see", trigger, { text: "Fixture" })
  await step("click", trigger)
  await search("gemini neon xhigh")
  await step("click", "picker.name", { text: neon, exact: true })
  await step("see", trigger, { text: neon })
  await expectRoute(page, neon)
  await step("click", trigger)
  await step("see", "picker.chosen", { text: neon })
  await step("see", "picker.groupRow", { group: "Recently used", text: neon })
  await step("hover", "picker.groupRow", { group: "Recently used", text: neon })
  await step("see", "picker.card", { text: neon })
  await checkCard(page, true)
  await step("click", "picker.favorite", { label: "Favorite" })
  await step("see", "picker.favoriteRow", { text: neon })
  await step("see", "picker.chosen", { text: neon })
  await checkCard(page, false)
  await step("see", "picker.card", { text: neon })
  await checkCard(page, true)
  await shot("favorite")
  await step("click", "picker.favorite", { label: "Unfavorite" })
  await step("see", "picker.groupRow", { group: "Recently used", text: neon })
  await checkCard(page, false)
  await step("see", "picker.card", { text: neon })
  await checkCard(page, true)
  await shot("recent")
  await step("click", "picker.railIcon")
  await step("see", "picker.groupRow", { group: "Devin", text: "Adaptive", inView: true })
  await shot("provider-rail")
  await search("Adaptive")
  await step("see", "picker.focusedSearch")
  await step("see", "picker.highlight", { text: "Adaptive" })
  await step("press", undefined, { key: "Enter" })
  await step("see", trigger, { text: "Adaptive" })
  await expectRoute(page, "Adaptive")
  await step("click", trigger)
  await search("code-20000cps")
  await step("see", "picker.variant")
  const variant = () => page.evaluate(`document.querySelector(${JSON.stringify(vocabulary["picker.variant"].selector)}).innerText.trim().toLowerCase()`)
  const initial = await variant()
  await step("press", undefined, { key: "ArrowRight" })
  await step("see", "picker.variant", { text: initial.includes("low") ? "high" : initial.includes("high") ? "default" : "low" })
  await shot("ordinary-variant")
  await step("press", undefined, { key: "ArrowLeft" })
  await step("see", "picker.variant", { text: initial })
  await step("click", "picker.option", { text: "Fixture code, seeding speed" })
  await step("see", trigger, { text: "Fixture code, seeding speed" })
  await step("click", "sidebar.settings")
  await step("click", "settings.search", { timeout: 60 })
  await step("type", undefined, { text: "default agent" })
  await step("click", "settings.searchResult", { text: "Default agent" })
  const model = { item: "sessions.default-model" }
  await step("click", "settings.menu", model)
  await search(fast)
  await step("see", "picker.option", { text: fast })
  await shot("settings-fast")
  await step("click", "picker.option", { text: fast })
  await step("see", "settings.menu", { ...model, text: fast })
  await step("settings", undefined, { expect: { defaultModel: `devin/${route(fast)}` } })
  console.log("Settings", fast, route(fast))
}

const browser = await startBrowser({})
try {
  const modes = process.argv.slice(3)
  const views = ["phone", "rtl", "desktop", "media"]
  assert.ok(modes.every(mode => views.includes(mode)))
  for (const mode of views) {
    if (modes.length && !modes.includes(mode)) continue
    const page = await browser.newPage()
    try {
      await exercise(page, mode)
      assert.deepEqual(await readStandSessions(stand.apiUrl), baseline, "Selection changed the stand sessions")
      assert.deepEqual(hosted(), [], "Unexpected hosted request")
      assert.deepEqual(page.consoleErrors, [])
      assert.deepEqual(page.sourceUpdates, [])
    } catch (error) {
      console.error(dir, page.consoleErrors, page.sourceUpdates)
      await page.screenshot(join(dir, "failure.png"))
      throw error
    } finally {
      await page.dispose()
    }
  }
  console.log(`Picker checks passed. Inspect screenshots in ${dir}`)
} finally {
  await browser.stop()
}

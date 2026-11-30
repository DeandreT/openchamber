import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { RequestTracker } from "./request_tracker.mjs"

test("settling ignores an established event feed but still waits for ordinary requests", () => {
  const tracker = new RequestTracker()
  const client = new EventEmitter()
  tracker.bindNetwork(client)
  const live = { status: 200, mimeType: "text/event-stream" }
  const start = (requestId, path) => client.emit("Network.requestWillBeSent", {
    type: "Fetch", requestId, request: { url: `http://127.0.0.1${path}` },
  })
  const respond = (requestId, response) => client.emit("Network.responseReceived", { requestId, response })
  start("global", "/api/global/event?directory=fixture")
  assert.deepEqual(tracker.routes(), ["/api/global"])
  assert.equal(tracker.size, 1)
  respond("global", live)
  assert.equal(tracker.size, 0)
  start("neighbor", "/api/global/event/history")
  start("failed", "/api/global/event")
  start("finite", "/api/openchamber/events")
  respond("neighbor", live)
  respond("failed", { ...live, status: 503 })
  respond("finite", { ...live, mimeType: "application/json" })
  assert.equal(tracker.size, 3)
  client.emit("Network.loadingFinished", { requestId: "neighbor" })
  client.emit("Network.loadingFailed", { requestId: "failed" })
  client.emit("Network.loadingFinished", { requestId: "finite" })
  assert.equal(tracker.size, 0)
})

test("navigation drops abandoned work but preserves incoming and unknown owners", () => {
  const tracker = new RequestTracker()
  tracker.seed({ frame: { id: "main", loaderId: "old" } })
  tracker.start({ requestId: "old", frameId: "main", loaderId: "old" }, "/old")
  tracker.start({ requestId: "new", frameId: "main", loaderId: "new" }, "/new")
  tracker.start({ requestId: "unknown", frameId: "main" }, "/unknown")
  tracker.start({ requestId: "other", frameId: "child", loaderId: "child" }, "/child")
  tracker.navigate({ id: "main", loaderId: "new" })
  assert.deepEqual(tracker.routes(), ["/new", "/unknown", "/child"])
  tracker.start({ requestId: "late-old", frameId: "main", loaderId: "old" }, "/late")
  assert.equal(tracker.size, 3)
  for (const id of ["new", "unknown", "other"]) tracker.finish(id)
  assert.equal(tracker.size, 0)
})

test("same-document signals and late frame snapshots cannot discard current work", () => {
  const tracker = new RequestTracker()
  tracker.navigate({ id: "main", loaderId: "new" })
  tracker.start({ requestId: "active", frameId: "main", loaderId: "new" }, "/active")
  tracker.seed({ frame: { id: "main", loaderId: "old" } })
  tracker.navigate({ id: "main", loaderId: "new" })
  tracker.navigate({ id: "main" })
  assert.equal(tracker.size, 1)
})

test("detachment retires only the detached frame", () => {
  const tracker = new RequestTracker()
  tracker.start({ requestId: "main", frameId: "main", loaderId: "a" }, "/main")
  tracker.start({ requestId: "child", frameId: "child" }, "/child")
  tracker.start({ requestId: "unknown" }, "/unknown")
  tracker.detach(undefined, "remove")
  tracker.detach("child", "unknown")
  assert.equal(tracker.size, 3)
  tracker.detach("child", "remove")
  tracker.start({ requestId: "late", frameId: "child", loaderId: "old" }, "/late")
  assert.deepEqual(tracker.routes(), ["/main", "/unknown"])
})

test("process swaps preserve incoming-document work", () => {
  const tracker = new RequestTracker()
  tracker.seed({ frame: { id: "main", loaderId: "old" } })
  tracker.start({ requestId: "old", frameId: "main", loaderId: "old" }, "/old")
  tracker.start({ requestId: "new", frameId: "main", loaderId: "new" }, "/new")
  tracker.start({ requestId: "unknown", frameId: "main" }, "/unknown")
  tracker.detach("main", "swap")
  tracker.start({ requestId: "late", frameId: "main", loaderId: "old" }, "/late")
  assert.deepEqual(tracker.routes(), ["/new", "/unknown"])
  tracker.navigate({ id: "main", loaderId: "new" })
  assert.equal(tracker.size, 2)
})

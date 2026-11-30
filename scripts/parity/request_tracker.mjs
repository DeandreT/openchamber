const EVENT_STREAM_ROUTES = new Set(["/api/event", "/api/global/event", "/api/openchamber/events"])
const TRACKED_REQUESTS = new Set(["Fetch", "XHR"])

/** Fetch/XHR work owned by a live frame document. */
export class RequestTracker {
  #requests = new Map()
  #loaders = new Map()
  #retired = new Map()
  #removed = new Set()

  get size() { return this.#requests.size }

  routes() { return [...new Set([...this.#requests.values()].map((request) => request.route))] }

  bindNetwork(client) {
    client.on("Network.requestWillBeSent", (event) => {
      if (!TRACKED_REQUESTS.has(event.type)) return
      const url = new URL(event.request.url)
      const http = url.protocol === "http:" || url.protocol === "https:"
      const depth = url.pathname.startsWith("/api/openchamber/") || url.pathname.startsWith("/api/source-control/") ? 4 : 3
      const route = http ? url.pathname.split("/").slice(0, depth).join("/") : url.protocol
      this.start(event, route, http && EVENT_STREAM_ROUTES.has(url.pathname))
    })
    client.on("Network.loadingFinished", ({ requestId }) => this.finish(requestId))
    client.on("Network.responseReceived", (event) => this.response(event))
    client.on("Network.loadingFailed", ({ requestId }) => this.finish(requestId))
  }

  start({ requestId, frameId, loaderId }, route, eventStream = false) {
    if (frameId && this.#removed.has(frameId)) return
    if (frameId && loaderId && this.#retired.get(frameId)?.has(loaderId)) return
    this.#requests.set(requestId, { route, frameId, loaderId, eventStream })
  }

  finish(requestId) { this.#requests.delete(requestId) }

  response({ requestId, response }) {
    const request = this.#requests.get(requestId)
    if (request?.eventStream && response.status === 200 && response.mimeType === "text/event-stream") {
      this.finish(requestId)
    }
  }

  seed({ frame, childFrames = [] }) {
    if (frame.id && frame.loaderId && !this.#removed.has(frame.id) && !this.#loaders.has(frame.id)) {
      this.#loaders.set(frame.id, frame.loaderId)
    }
    for (const child of childFrames) this.seed(child)
  }

  navigate({ id, loaderId }) {
    if (!id || !loaderId) return
    this.#removed.delete(id)
    const previous = this.#loaders.get(id)
    if (previous && previous !== loaderId) this.#retire(id, previous)
    this.#loaders.set(id, loaderId)
    for (const [requestId, request] of this.#requests) {
      if (request.frameId === id && request.loaderId && request.loaderId !== loaderId) {
        this.#retire(id, request.loaderId)
        this.#requests.delete(requestId)
      }
    }
  }

  detach(frameId, reason) {
    if (!frameId || (reason !== "remove" && reason !== "swap")) return
    const loader = this.#loaders.get(frameId)
    if (loader) this.#retire(frameId, loader)
    for (const [requestId, request] of this.#requests) {
      if (request.frameId !== frameId) continue
      // A process swap can overlap requests from the incoming document.
      if (reason === "swap" && (!loader || request.loaderId !== loader)) continue
      if (request.loaderId) this.#retire(frameId, request.loaderId)
      this.#requests.delete(requestId)
    }
    this.#loaders.delete(frameId)
    if (reason !== "swap") {
      this.#retired.delete(frameId)
      this.#removed.add(frameId)
    }
  }

  #retire(frameId, loaderId) {
    let loaders = this.#retired.get(frameId)
    if (!loaders) this.#retired.set(frameId, loaders = new Set())
    loaders.add(loaderId)
  }
}

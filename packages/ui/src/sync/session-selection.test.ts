import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { opencodeClient } from "@/lib/opencode/client"
import type { Model, ModelRef, Provider, Session } from "@/lib/opencode/model"
import { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } from "@/lib/runtime-switch"
import { useConfigStore } from "@/stores/useConfigStore"
import { ChildStoreManager } from "./child-store"
import { setActionRefs, setOptimisticRefs } from "./session-actions"
import { applyRetrySelection, resolveSendSelection } from "./session-selection"
import { routeMessage, useSessionUIStore } from "./session-ui-store"
import { useSelectionStore } from "./selection-store"
import { stopPendingResends } from "@/lib/opencode/prompt-resend"
import { useSessionGoalArmStore } from "@/stores/useSessionGoalArmStore"
import { setSyncRefs } from "./sync-refs"

const DIRECTORY = "/repo/agent selection"
const SESSION_ID = "ses_agent_selection"
const MODEL = { providerID: "provider", id: "model" }
const OTHER_MODEL = { providerID: "provider", id: "other-model" }
const RECORDED_MODEL = { providerID: "disabled", id: "recorded" }
const BUILT_IN_MODEL = { providerID: "opencode", id: "big-pickle" }
const session: Session = {
  id: SESSION_ID,
  projectID: "project",
  directory: DIRECTORY,
  title: "Agent selection",
  agent: "build",
  model: MODEL,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
}
const originalRuntime = { apiBaseUrl: getRuntimeApiBaseUrl(), runtimeKey: getRuntimeKey() }
const requests: Array<{ path: string; directory: string | null }> = []
let manager: ChildStoreManager
let restoreFetch = () => {}
let serverAgent: string
let serverModel: Session["model"]
let respond: (path: string, body?: BodyInit | null) => Response | Promise<Response>
const serverResponse = () => Response.json({ data: { ...session, agent: serverAgent, model: serverModel, location: { directory: DIRECTORY } } })
const selectAgent = (agent?: string) => resolveSendSelection(SESSION_ID, DIRECTORY, {
  providerID: MODEL.providerID,
  modelID: MODEL.id,
  agent,
})

beforeEach(() => {
  requests.length = 0
  serverAgent = "plan"
  serverModel = MODEL
  respond = serverResponse
  switchRuntimeEndpoint({ apiBaseUrl: "http://agent-selection.test", runtimeKey: "agent-selection" })
  opencodeClient.reconnectToRuntimeBaseUrl()
  manager = new ChildStoreManager()
  manager.ensureChild(DIRECTORY, { bootstrap: false }).setState({ session: [session] })
  setSyncRefs(opencodeClient.getScopedSdkClient(DIRECTORY), manager, DIRECTORY)
  const transport = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === "/auth/url-token") return new Response(null, { status: 404 })
    requests.push({ path: url.pathname, directory: new Headers(init?.headers).get("x-opencode-directory") })
    return respond(url.pathname, init?.body)
  })
  restoreFetch = () => transport.mockRestore()
})

afterEach(() => {
  restoreFetch()
  manager.disposeAll()
  setSyncRefs(opencodeClient.getSdkClient(), new ChildStoreManager(), "")
  switchRuntimeEndpoint(originalRuntime)
  opencodeClient.reconnectToRuntimeBaseUrl()
})

describe("send agent selection", () => {
  test("a stale Build cache cannot suppress a switch from the server's Plan agent (#6035)", async () => {
    const selection = await selectAgent("build")

    expect(selection.agent).toBe("build")
    expect(selection.model).toBeUndefined()
    expect(requests).toEqual([{ path: `/api/session/${SESSION_ID}`, directory: encodeURIComponent(DIRECTORY) }])
  })

  test("[issue-7550] an agent the queue only captured stays off a session that runs another", async () => {
    const selection = await resolveSendSelection(SESSION_ID, DIRECTORY, {
      providerID: MODEL.providerID, modelID: MODEL.id, agent: "build", keepSessionAgent: true,
    })

    expect(selection.agent).toBeUndefined()
  })

  test("the server's matching agent skips a switch even when the cache disagrees", async () => {
    serverAgent = "build"
    manager.getChild(DIRECTORY)?.setState({ session: [{ ...session, agent: "plan" }] })

    expect((await selectAgent("build")).agent).toBeUndefined()
    expect(requests).toHaveLength(1)
  })

  test("a session absent from the cache still compares the server's agent", async () => {
    manager.getChild(DIRECTORY)?.setState({ session: [] })
    serverAgent = "build"

    expect((await selectAgent("build")).agent).toBeUndefined()
    expect(requests).toHaveLength(1)
  })

  test("a record another store holds suppresses an unchanged model when the directory store misses it", async () => {
    manager.getChild(DIRECTORY)?.setState({ session: [] })
    manager.ensureChild("/repo", { bootstrap: false }).setState({ session: [session] })

    expect(await selectAgent()).toEqual({ model: undefined, agent: undefined })
  })

  test("a send without an agent skips the switch when the server and the cache both match", async () => {
    expect(await selectAgent()).toEqual({ model: undefined, agent: undefined })
    expect(requests).toHaveLength(1)
  })

  test("a failed server read rejects instead of granting the cached agent authority", async () => {
    respond = () => new Response(null, { status: 503 })

    await expect(selectAgent("build")).rejects.toThrow()
    expect(requests).toHaveLength(1)
  })

  test("a failed server read without an agent states the picked model explicitly instead of blocking", async () => {
    respond = () => new Response(null, { status: 503 })

    expect(await selectAgent()).toEqual({ model: MODEL })
    expect(requests).toHaveLength(1)
  })

  test("a failed agent read rolls the send back without prompt-confirmation reads", async () => {
    const wasConnected = useConfigStore.getState().isConnected
    useConfigStore.setState({ isConnected: true })
    setActionRefs(manager, () => DIRECTORY)
    const removed: string[] = []
    setOptimisticRefs(() => {}, ({ messageID }) => { removed.push(messageID) })
    respond = () => new Response(null, { status: 503 })
    try {
      await expect(routeMessage({
        runtimeKey: getRuntimeKey(),
        sessionId: SESSION_ID,
        directory: DIRECTORY,
        content: "Switch to Build",
        providerID: MODEL.providerID,
        modelID: MODEL.id,
        agent: "build",
      })).rejects.toThrow()

      expect(requests).toHaveLength(1)
      expect(removed).toHaveLength(1)
      expect(manager.getChild(DIRECTORY)?.getState().session_status[SESSION_ID]?.type).toBe("idle")
    } finally {
      useConfigStore.setState({ isConnected: wasConnected })
    }
  })

  test("a send goes to the session's own directory when another store also holds it (#6262)", async () => {
    const wasConnected = useConfigStore.getState().isConnected
    useConfigStore.setState({ isConnected: true })
    setActionRefs(manager, () => DIRECTORY)
    setOptimisticRefs(() => {}, () => {})
    manager.ensureChild("/chats/other", { bootstrap: false }).setState({ session: [session] })
    respond = () => new Response(null, { status: 503 })
    try {
      await expect(routeMessage({
        runtimeKey: getRuntimeKey(),
        sessionId: SESSION_ID,
        directory: DIRECTORY,
        content: "Follow up",
        providerID: MODEL.providerID,
        modelID: MODEL.id,
        agent: "build",
      })).rejects.toThrow()

      expect(requests[0]?.directory).toBe(encodeURIComponent(DIRECTORY))
    } finally {
      useConfigStore.setState({ isConnected: wasConnected })
    }
  })

  test("model and effort changes received during the agent read remain visible to the send", async () => {
    manager.getChild(DIRECTORY)?.setState({ session: [{ ...session, model: { ...MODEL, variant: "high" } }] })
    let started = () => {}
    const requested = new Promise<void>((resolve) => { started = resolve })
    let finish = (_response: Response) => {}
    const held = new Promise<Response>((resolve) => { finish = resolve })
    serverModel = { ...MODEL, variant: "high" }
    respond = () => { started(); return held }
    const selection = resolveSendSelection(SESSION_ID, DIRECTORY, {
      providerID: MODEL.providerID,
      modelID: MODEL.id,
      variant: "high",
      agent: "build",
    })
    await requested
    manager.getChild(DIRECTORY)?.setState({ session: [{ ...session, model: { ...MODEL, variant: "low" } }] })
    finish(serverResponse())

    expect((await selection).model).toEqual({ ...MODEL, variant: "high" })
  })

  for (const roundTrip of [false, true]) {
    test(`a runtime change discards the server read, return to original: ${roundTrip}`, async () => {
      let started = () => {}
      const requested = new Promise<void>((resolve) => { started = resolve })
      let finish = (_response: Response) => {}
      const held = new Promise<Response>((resolve) => { finish = resolve })
      respond = () => { started(); return held }
      const selection = selectAgent("build")
      await requested

      switchRuntimeEndpoint({ apiBaseUrl: "http://agent-other.test", runtimeKey: "agent-other" })
      if (roundTrip) switchRuntimeEndpoint({ apiBaseUrl: "http://agent-selection.test", runtimeKey: "agent-selection" })
      finish(serverResponse())

      await expect(selection).rejects.toThrow("runtime changed")
      expect(requests).toHaveLength(1)
    })
  }
})

function catalogModel({ providerID, id, variant }: ModelRef, type: Model["type"] = "chat"): Model {
  return {
    type, id, modelID: id, providerID, name: id, enabled: true, status: "active", time: { released: 0 },
    limit: { context: 8_000, output: 1_000 }, capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [], variants: variant ? [{ id: variant }] : [],
  }
}

function catalogProvider(id: string): Provider {
  return { id, name: id, package: "test", activation: "enabled" }
}

describe("Devin direct sends", () => {
  const model = { providerID: "devin", id: `local-${"a".repeat(64)}` }
  const selected = { modelID: model.id, label: "Example High" }
  const revision = "b".repeat(64)
  const managed = "aisdk:openchamber-devin"
  const send = (overrides: Partial<Parameters<typeof routeMessage>[0]> = {}) => routeMessage({
    sessionId: SESSION_ID, directory: DIRECTORY, content: "test prompt", providerID: model.providerID, modelID: model.id, ...overrides,
  })
  let restore = () => {}
  let writes: unknown[]
  let valid: boolean
  beforeEach(() => {
    const connected = useConfigStore.getState().isConnected
    useConfigStore.setState({ isConnected: true })
    setActionRefs(manager, () => DIRECTORY)
    setOptimisticRefs(() => {}, () => {})
    valid = true
    writes = []
    const read = spyOn(opencodeClient, "getProvidersForConfig").mockResolvedValue({
      providers: [{ ...catalogProvider("devin"), package: managed }],
      models: [{ ...catalogModel(model), name: selected.label, package: managed }],
    })
    restore = () => { read.mockRestore(); useConfigStore.setState({ isConnected: connected }) }
    respond = (path, body) => {
      if (path.endsWith("/picker")) return Response.json({ output: { version: 1, revision, choices: [selected] } })
      if (path.endsWith("/selected")) return Response.json({ output: { version: 1, revision: valid ? revision : "c".repeat(64), selected } })
      if (path.endsWith(`/${SESSION_ID}`)) return serverResponse()
      writes.push(JSON.parse(String(body)))
      if (path.endsWith("/prompt")) return Response.json({ id: "msg_test" })
      if (path.endsWith("/model")) serverModel = model
      return new Response(null, { status: 204 })
    }
  })
  afterEach(() => restore())

  test("switches to the exact route and verifies it before dispatching the prompt", async () => {
    await send()
    expect(writes).toHaveLength(2)
    expect(writes[0]).toEqual({ model })
    const prompt = writes[1]
    if (!prompt || typeof prompt !== "object" || !("id" in prompt) || typeof prompt.id !== "string") throw new Error("Missing prompt ID")
    expect(prompt.id.startsWith("msg_")).toBe(true)
    expect(prompt).toMatchObject({ text: "test prompt", metadata: {
      openchamberDevin: { version: 1, sessionID: SESSION_ID, messageID: prompt.id, agent: "plan", modelID: model.id, revision },
    } })
    expect(requests.at(-1)?.path.endsWith("/prompt")).toBe(true)
    expect(requests.every(item => item.directory === encodeURIComponent(DIRECTORY))).toBe(true)
  })

  test("only explicit repick and cleared saved effort replace an incompatible session variant", async () => {
    const selections = useSelectionStore.getState()
    serverModel = { ...model, variant: "extra" }
    try {
      selections.pickSessionModel(SESSION_ID, "devin", model.id)
      await expect(send()).rejects.toThrow("Devin")
      expect(writes).toEqual([])
      selections.saveAgentModelVariantForSession(SESSION_ID, "plan", "devin", model.id, null)
      await send()
      expect(writes[0]).toEqual({ model })
      expect(writes[1]).toMatchObject({ text: "test prompt" })
    } finally {
      useSelectionStore.setState(selections, true)
    }
  })

  test("Stop while the first-send picker is loading cancels a valid result before session creation", async () => {
    const { useProjectsStore } = await import("@/stores/useProjectsStore")
    const projects = useProjectsStore.getState()
    useProjectsStore.setState({ projects: [{ id: "project", path: DIRECTORY }] })
    const state = useSessionUIStore.getState()
    const draft = { ...state.newSessionDraft, open: true, draftId: 871, target: "project" as const, directoryOverride: DIRECTORY }
    const serve = respond
    let stopped = false
    respond = (path, body) => {
      if (path.endsWith("/picker")) {
        const pending = useSessionUIStore.getState()
        const id = pending.currentSessionId
        if (id && pending.pendingDraftSends.get(id)?.devin) {
          stopPendingResends(id)
          stopped = true
        }
        return serve(path, body)
      }
      if (path.startsWith("/api/session/")) return serve(path, body)
      return Response.json({})
    }
    useSessionUIStore.setState({ newSessionDraft: draft, currentSessionId: null, currentSessionDirectory: null })
    try {
      const [result] = await Promise.allSettled([state.sendMessage("start", "devin", model.id, "plan", undefined, undefined, undefined, undefined,
        "normal", { draftSnapshot: draft })])
      expect(result).toMatchObject({ status: "rejected", reason: { sessionCreated: false, cause: { name: "AbortError" } } })
      expect(stopped).toBe(true)
      expect(useSessionUIStore.getState().newSessionDraft).toMatchObject({ open: true, draftId: draft.draftId })
      expect(requests.some(item => item.path === "/api/session")).toBe(false)
      expect(writes).toEqual([])
    } finally {
      useSessionUIStore.setState(state, true)
      useProjectsStore.setState(projects, true)
    }
  })

  test("Stop while the real store awaits knowledge prevents all selection and prompt writes", async () => {
    const serve = respond
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let reached!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    respond = async (path, body) => {
      if (path.endsWith("/session-knowledge/sync")) { reached(); await hold; return Response.json({}) }
      if (path.endsWith("/interrupt")) return Response.json({ interrupted: false })
      return path.startsWith("/api/session/") || path.startsWith("/api/rpc/") ? serve(path, body) : Response.json({})
    }
    const sending = useSessionUIStore.getState().sendMessage("stop this", "devin", model.id, "plan", undefined, undefined,
      [{ text: "source" }], undefined, "normal", { sessionId: SESSION_ID, directory: DIRECTORY })
    await started
    await opencodeClient.abortSession(SESSION_ID, DIRECTORY)
    release()
    const [result] = await Promise.allSettled([sending])
    expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } })
    expect(writes).toEqual([])
    expect(requests.some(item => item.path.endsWith("/picker"))).toBe(false)
  })

  test("a marked worker cannot be taken over or forked", async () => {
    const { takeOverSession } = await import("./session-take-over")
    const { forkAfterMessage } = await import("./session-actions")
    const worker = { ...session, metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent", devinWorker: true } } }
    const { createOptimisticUserMessage } = await import("./optimistic")
    manager.getChild(DIRECTORY)!.setState({ session: [worker], message: { [SESSION_ID]: [createOptimisticUserMessage(SESSION_ID, "msg_1", 1)] } })
    respond = () => Response.json({ data: { ...worker, location: { directory: DIRECTORY } } })
    await expect(takeOverSession(SESSION_ID, DIRECTORY)).rejects.toThrow("Devin")
    await expect(forkAfterMessage(SESSION_ID, "msg_1")).rejects.toThrow("Devin")
    await expect(useSessionUIStore.getState().createSessionFromAssistantMessage({ directory: DIRECTORY, sessionId: SESSION_ID, text: "source" },
      { providerID: "provider", modelID: "model", agent: "build", variant: "", instructions: "continue" })).rejects.toThrow("Devin")
    expect(requests.map(item => item.path)).toEqual([`/api/session/${SESSION_ID}`])
  })

  test("armed or queued goals and unsupported forks fail before any requests", async () => {
    const state = useSessionUIStore.getState()
    const source = { directory: DIRECTORY, sessionId: SESSION_ID, text: "plan" }
    const execution = { providerID: "devin", modelID: model.id, instructions: "continue", agent: "plan", variant: "" }
    await expect(state.createSessionFromAssistantMessage(source, { ...execution, runAsGoal: true })).rejects.toThrow("Devin")
    await expect(state.createSessionFromAssistantMessage(source, { ...execution, createWorktree: true })).rejects.toThrow("Devin")
    useSessionGoalArmStore.getState().setArmed(true, "keep")
    try {
      for (const queuedGoal of [undefined, { tokenBudget: null }]) {
        await expect(state.sendMessage("objective", "devin", model.id, "plan", undefined, undefined, undefined, undefined,
          "normal", { sessionId: SESSION_ID, queuedGoal })).rejects.toThrow("Devin")
      }
      expect(useSessionGoalArmStore.getState().objectiveOverride).toBe("keep")
      expect(requests).toEqual([])
    } finally {
      useSessionGoalArmStore.getState().setArmed(false)
    }
  })

  test("Stop interrupts without rewinding or replaying a confirmed Devin checkpoint", async () => {
    const { stopCurrentOperation } = await import("./prompt-take-back")
    const store = manager.ensureChild(DIRECTORY, { bootstrap: false })
    const id = "msg_checkpoint"
    const checkpoint = { id, role: "user" as const, sessionID: SESSION_ID, time: { created: 1 }, metadata: { openchamberDevin: { messageID: id } } }
    store.setState({ message: { [SESSION_ID]: [checkpoint] } })
    serverModel = model
    const serve = respond
    respond = (path, body) => path.endsWith("/interrupt") ? Response.json({ interrupted: true }) : serve(path, body)
    await stopCurrentOperation(SESSION_ID)
    expect(requests.map(item => item.path)).toEqual([`/api/session/${SESSION_ID}/interrupt`])
    expect(store.getState().message[SESSION_ID]).toEqual([checkpoint])
    await send({ keepSessionModel: true, content: "continue once" })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ text: "continue once" })
  })

  test("steer conversion checks the original pin and live target before withdrawal", async () => {
    const { runPendingSteerAction } = await import("./pending-steer-actions")
    const { useMessageQueueStore } = await import("@/stores/messageQueueStore")
    const store = manager.ensureChild(DIRECTORY, { bootstrap: false })
    const id = "msg_steer"
    const user = { id, role: "user" as const, sessionID: SESSION_ID, time: { created: 1 }, pending: true as const, steer: true as const }
    const pinned = { ...user, metadata: { openchamberDevin: { messageID: id } } }
    const action = () => runPendingSteerAction("queue", { sessionId: SESSION_ID, messageId: id, composerTarget: null }, key => key)
    const client = opencodeClient.getScopedSdkClient(DIRECTORY)
    const cancel = spyOn(client.session.inbox, "cancel").mockRejectedValue(new Error("unexpected cancellation"))
    const inbox = spyOn(opencodeClient, "getSessionInbox")
    const enqueue = spyOn(useMessageQueueStore.getState(), "addToQueue").mockResolvedValue(undefined)
    try {
      for (const source of ["local", "server", "target"]) {
        store.setState({ message: { [SESSION_ID]: [source === "local" ? pinned : user] } })
        serverModel = source === "target" ? model : MODEL
        inbox.mockResolvedValue([{ info: source === "server" ? pinned : user, parts: [] }])
        expect(await action()).toBe("failed")
      }
      expect(cancel).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(writes).toEqual([])
      serverModel = MODEL
      const { OpencodeApiError } = await import("@/lib/opencode/client")
      const history = spyOn(opencodeClient, "getSessionMessage").mockRejectedValue(new OpencodeApiError("read", "missing", { status: 404 }))
      try {
        cancel.mockRestore()
        respond = path => path.endsWith(`/${SESSION_ID}`) ? serverResponse() : new Response(null, { status: 204 })
        expect(await action()).toBe("withdrawn")
        expect(enqueue).toHaveBeenCalledTimes(1)
        expect(enqueue.mock.calls[0]?.[1].sendConfig?.providerID).toBe(MODEL.providerID)
      } finally {
        history.mockRestore()
      }
    } finally {
      cancel.mockRestore()
      inbox.mockRestore()
      enqueue.mockRestore()
    }
  })

  test("a stale ordinary command or compact cannot change a live Devin session", async () => {
    const { compactSession } = await import("./compact-session")
    serverModel = model
    const ordinary = { providerID: MODEL.providerID, modelID: MODEL.id }
    await expect(send({ ...ordinary, content: "/run test", slashRoute: { kind: "command", name: "run" } })).rejects.toThrow("Devin")
    await expect(compactSession(SESSION_ID, ordinary, DIRECTORY)).rejects.toThrow("Devin")
    await expect(compactSession(SESSION_ID, null, DIRECTORY)).rejects.toThrow("Devin")
    expect(writes).toEqual([])
  })

  test("a stale ordinary goal leaves the live Devin session and goal arm unchanged", async () => {
    serverModel = model
    useSessionGoalArmStore.getState().setArmed(true, "keep")
    try {
      await expect(useSessionUIStore.getState().sendMessage("objective", MODEL.providerID, MODEL.id, "plan", undefined, undefined,
        undefined, undefined, "normal", { sessionId: SESSION_ID, directory: DIRECTORY, keepSessionModel: true })).rejects.toThrow("Devin")
      expect(useSessionGoalArmStore.getState().objectiveOverride).toBe("keep")
      expect(writes).toEqual([])
    } finally {
      useSessionGoalArmStore.getState().setArmed(false)
    }
  })

  test("a literal default on the exact existing route needs no switch", async () => {
    serverModel = model
    await send({ variant: "default", keepSessionModel: true })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ text: "test prompt" })
  })

  test("no fallback to or from Devin, no variant downgrade or stale switch", async () => {
    await expect(send({ keepSessionModel: true, shownModelFallback: true })).rejects.toThrow()
    await expect(send({ modelID: `local-${"d".repeat(64)}` })).rejects.toThrow()
    await expect(send({ variant: "high" })).rejects.toThrow()
    await expect(send({ content: "/run test", slashRoute: { kind: "command", name: "run" } })).rejects.toThrow("Devin")
    serverModel = model
    await expect(send({ providerID: MODEL.providerID, modelID: MODEL.id, keepSessionModel: true, shownModelFallback: true })).rejects.toThrow()
    serverModel = { ...model, variant: "high" }
    await expect(send()).rejects.toThrow()
    expect(writes).toEqual([])
  })

  for (const method of ["picker", "selected"]) test(`missing ${method} endpoint blocks context and prompt`, async () => {
    const serve = respond
    const endpoint = `/api/rpc/openchamber.devin/${method}`
    respond = (path, body) => path === endpoint ? new Response(null, { status: 404 }) : serve(path, body)
    await expect(send({ additionalParts: [{ text: "context" }] })).rejects.toThrow("Devin")
    expect(requests.some(item => item.path === endpoint)).toBe(true)
    expect(writes).toEqual(method === "picker" ? [] : [{ model }])
  })

  test("context accompanies the same bound message rather than entering the synthetic inbox", async () => {
    serverModel = model
    const message = "msg_context"
    await send({ keepSessionModel: true, additionalParts: [{ text: "source" }], metadata: { marker: true },
      messageIds: { message, context: () => "msg_unused", skillInstruction: () => "msg_instruction" } })
    expect(writes).toEqual([{ id: message, text: "test prompt\n\nsource", metadata: { marker: true,
      openchamberDevin: { version: 1, sessionID: SESSION_ID, messageID: message, agent: "plan", modelID: model.id, revision },
    } }])
  })

  test("a stale final check cannot leak context or a prompt", async () => {
    await expect(send({ additionalParts: [{ text: "private" }], beforeSend: () => { valid = false } })).rejects.toThrow("Devin")
    expect(writes).toEqual([{ model }])
  })

  test("retry can confirm an unchanged stamp without writing the model or replaying the turn", async () => {
    serverModel = model
    const stamp = { version: 1, sessionID: SESSION_ID, messageID: "msg_retry", modelID: model.id, revision, agent: "plan" }
    const history = spyOn(opencodeClient, "getSessionMessages").mockResolvedValue({ cursor: {}, items: [{
      info: { id: stamp.messageID, role: "user", sessionID: SESSION_ID, time: { created: 1 }, metadata: { openchamberDevin: stamp } }, parts: [],
    }] })
    try {
      await applyRetrySelection(SESSION_ID, DIRECTORY, { providerID: "devin", modelID: model.id })
      expect(requests.some(item => item.path.endsWith("/selected"))).toBe(true)
      expect(writes).toEqual([])
    } finally {
      history.mockRestore()
    }
  })

  test("retry cannot switch an unstamped ordinary prompt to Devin", async () => {
    const history = spyOn(opencodeClient, "getSessionMessages").mockResolvedValue({ cursor: {}, items: [{
      info: { id: "msg_retry", role: "user", sessionID: SESSION_ID, time: { created: 1 } }, parts: [],
    }] })
    const selections = useSelectionStore.getState()
    try {
      selections.pickSessionModel(SESSION_ID, "devin", model.id)
      await expect(applyRetrySelection(SESSION_ID, DIRECTORY, { providerID: "devin", modelID: model.id })).rejects.toThrow("Devin")
      expect(useSelectionStore.getState().getSessionModelPick(SESSION_ID)?.providerId).toBe("devin")
      expect(requests).toEqual([])
    } finally {
      useSelectionStore.setState(selections, true)
      history.mockRestore()
    }
  })

  test("retry cannot switch a file-bearing prompt to Devin", async () => {
    const history = spyOn(opencodeClient, "getSessionMessages").mockResolvedValue({ cursor: {}, items: [{
      info: { id: "msg_retry", role: "user", sessionID: SESSION_ID, time: { created: 1 } },
      parts: [{ id: "prt_file", sessionID: SESSION_ID, messageID: "msg_retry", type: "file", mime: "text/plain", url: "file:///private/clip.mp4" }],
    }] })
    try {
      await expect(applyRetrySelection(SESSION_ID, DIRECTORY, { providerID: "devin", modelID: model.id })).rejects.toThrow("Devin")
      expect(requests).toEqual([])
      expect(writes).toEqual([])
    } finally {
      history.mockRestore()
    }
  })

  test("Stop during a retry history read prevents even the selection switch", async () => {
    const history = spyOn(opencodeClient, "getSessionMessages").mockImplementation(async () => {
      stopPendingResends(SESSION_ID)
      return { cursor: {}, items: [{ info: { id: "msg_retry", role: "user", sessionID: SESSION_ID, time: { created: 1 } }, parts: [] }] }
    })
    try {
      const [result] = await Promise.allSettled([applyRetrySelection(SESSION_ID, DIRECTORY, { providerID: "devin", modelID: model.id })])
      expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } })
      expect(requests).toEqual([])
    } finally {
      history.mockRestore()
    }
  })

  test("a staged revert is not committed or optimistically removed", async () => {
    const store = manager.getChild(DIRECTORY)!
    const revert = { messageID: "msg_previous" }
    store.setState({ session: [{ ...session, revert }] })
    await expect(send({ additionalParts: [{ text: "source" }] })).rejects.toThrow("Devin")
    expect(store.getState().session[0].revert).toEqual(revert)
    expect(writes).toEqual([])
  })

  test("a different agent at final readback prevents the prompt", async () => {
    await expect(send({ beforeSend: () => { serverAgent = "build" } })).rejects.toThrow("Devin")
    expect(writes).toEqual([{ model }])
  })

  test("a changed revision after switching blocks context and prompt", async () => {
    valid = false
    await expect(send({ additionalParts: [{ text: "context" }] })).rejects.toThrow()
    expect(writes).toEqual([{ model }])
  })
})

describe("a shown model when the recorded one is gone (#7826)", () => {
  let catalogReads = 0
  let restoreCatalog = () => {}
  let disabledProviders: string[] | null = []

  const serveCatalog = (models: ModelRef[] | Error, imageModels: ModelRef[] = []) => {
    const read = spyOn(opencodeClient, "getProvidersForConfig").mockImplementation(async () => {
      catalogReads += 1
      if (models instanceof Error) throw models
      return {
        providers: [...new Set([...models, ...imageModels].map((model) => model.providerID))].map(catalogProvider),
        models: [...models.map((model) => catalogModel(model)), ...imageModels.map((model) => catalogModel(model, "image"))],
      }
    })
    restoreCatalog = () => read.mockRestore()
  }
  const cacheCatalog = (models: ModelRef[]) => useConfigStore.setState({
    activeDirectoryKey: DIRECTORY,
    providers: [...new Set(models.map((model) => model.providerID))].map((id) => ({
      ...catalogProvider(id),
      models: models.filter((model) => model.providerID === id).map((model) => catalogModel(model)),
    })),
  })
  const sendShown = (shown: ModelRef = MODEL, shownModelFallback = true) => resolveSendSelection(SESSION_ID, DIRECTORY, {
    providerID: shown.providerID, modelID: shown.id, variant: shown.variant, keepSessionModel: true, shownModelFallback,
  })
  let previousConfig: ReturnType<typeof useConfigStore.getState>

  beforeEach(() => {
    previousConfig = useConfigStore.getState()
    catalogReads = 0
    disabledProviders = []
    serverModel = RECORDED_MODEL
    respond = (path) => {
      if (path === "/api/provider/disabled") {
        return disabledProviders ? Response.json({ providers: disabledProviders }) : new Response(null, { status: 404 })
      }
      return serverResponse()
    }
    cacheCatalog([MODEL])
  })

  afterEach(() => {
    restoreCatalog()
    useConfigStore.setState(previousConfig, true)
  })

  test("sends on the shown model when a fresh catalog no longer lists the recorded one", async () => {
    serveCatalog([MODEL, OTHER_MODEL])

    expect((await sendShown()).model).toEqual(MODEL)
  })

  test("a model re-enabled while disconnected stays on after reconnect, though the last catalog lacked it", async () => {
    serveCatalog([MODEL, RECORDED_MODEL])

    expect((await sendShown()).model).toBeUndefined()
    expect(catalogReads).toBe(1)
  })

  test("a failed catalog refresh keeps the recorded model", async () => {
    serveCatalog(new Error("provider catalog unavailable"))

    expect(await sendShown()).toEqual({ model: undefined, agent: undefined })
  })

  test("a cached catalog that still lists the recorded model reads nothing more", async () => {
    cacheCatalog([MODEL, RECORDED_MODEL])
    serveCatalog([MODEL])

    expect((await sendShown()).model).toBeUndefined()
    expect(catalogReads).toBe(0)
  })

  test("a disabled provider with only the built-in model left sends on the shown built-in model", async () => {
    disabledProviders = [RECORDED_MODEL.providerID]
    serveCatalog([BUILT_IN_MODEL])

    expect((await sendShown(BUILT_IN_MODEL)).model).toEqual(BUILT_IN_MODEL)
  })

  for (const [label, disabled] of [["is not disabled", []], ["cannot say what is disabled", null]] as const) {
    test(`a built-in-only reload leaves a usable recorded model alone when the server ${label}`, async () => {
      disabledProviders = disabled === null ? null : [...disabled]
      serveCatalog([BUILT_IN_MODEL])

      expect((await sendShown(BUILT_IN_MODEL)).model).toBeUndefined()
    })
  }

  test("an external image model left in a built-in-only reload does not retire a usable recorded model", async () => {
    serveCatalog([BUILT_IN_MODEL], [{ providerID: "painter", id: "draw" }])

    expect((await sendShown(BUILT_IN_MODEL)).model).toBeUndefined()
  })

  test("a switch another client made while the catalog was read stays", async () => {
    serveCatalog([MODEL, OTHER_MODEL])
    let sessionReads = 0
    respond = () => {
      sessionReads += 1
      if (sessionReads > 1) serverModel = OTHER_MODEL
      return serverResponse()
    }

    expect((await sendShown()).model).toBeUndefined()
    expect(sessionReads).toBe(2)
  })

  test("keeps the recorded model when the shown model is gone too", async () => {
    serveCatalog([OTHER_MODEL])

    expect((await sendShown()).model).toBeUndefined()
  })

  test("drops an effort the shown model does not list", async () => {
    serveCatalog([MODEL])

    expect((await sendShown({ ...MODEL, variant: "retired-effort" })).model).toEqual(MODEL)
  })

  test("keeps an effort the shown model lists", async () => {
    const withEffort = { ...MODEL, variant: "high" }
    serveCatalog([withEffort])

    expect((await sendShown(withEffort)).model).toEqual(withEffort)
  })

  test("a send that did not ask for the fallback keeps the recorded model", async () => {
    serveCatalog([MODEL])

    expect((await sendShown(MODEL, false)).model).toBeUndefined()
    expect(catalogReads).toBe(0)
  })
})

describe("send model selection", () => {
  test("a cached copy on the picked model cannot suppress a switch from the server's model (#6501)", async () => {
    serverAgent = "build"
    serverModel = OTHER_MODEL

    expect(await selectAgent("build")).toEqual({ model: MODEL, agent: undefined })
    expect(await selectAgent()).toEqual({ model: MODEL, agent: undefined })
  })

  test("a server that already records the default effort takes no switch to Default", async () => {
    serverAgent = "build"
    serverModel = { ...MODEL, variant: "default" }

    const selection = await resolveSendSelection(SESSION_ID, DIRECTORY, {
      providerID: MODEL.providerID,
      modelID: MODEL.id,
      variant: null,
      agent: "build",
    })

    expect(selection).toEqual({ model: undefined, agent: undefined })
  })

  test("a send in a drifted session switches the server's model before the prompt (#6501)", async () => {
    const wasConnected = useConfigStore.getState().isConnected
    useConfigStore.setState({ isConnected: true })
    setActionRefs(manager, () => DIRECTORY)
    setOptimisticRefs(() => {}, () => {})
    serverAgent = "build"
    serverModel = OTHER_MODEL
    respond = (path) => path === `/api/session/${SESSION_ID}` ? serverResponse() : new Response(null, { status: 503 })
    try {
      await routeMessage({
        runtimeKey: getRuntimeKey(),
        sessionId: SESSION_ID,
        directory: DIRECTORY,
        content: "Run on the picked model",
        providerID: MODEL.providerID,
        modelID: MODEL.id,
        agent: "build",
      }).catch(() => undefined)

      expect(requests.map((request) => request.path).slice(0, 2)).toEqual([
        `/api/session/${SESSION_ID}`,
        `/api/session/${SESSION_ID}/model`,
      ])
    } finally {
      useConfigStore.setState({ isConnected: wasConnected })
    }
  })
})

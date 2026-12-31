import { retryBinding } from "@/lib/opencode/devin"
import { opencodeClient } from "@/lib/opencode/client"
import { requireTextOnlyDevin } from "@/lib/opencode/devin-attachments"
import { findMessagePageItem } from "@/lib/opencode/messagePaging"
import { captureSendRuntime } from "@/lib/opencode/prompt-resend"
import { isSameModelRef, toModelRef, type Model, type ModelRef, type Session } from "@/lib/opencode/model"
import { fetchDisabledProviders } from "@/lib/disabledProviders"
import { markDefiniteTransportFailure } from "@/lib/relay/transport-error"
import { isAutoModel } from "@/lib/routing/autoModel"
import { captureRuntimeInstance, getRuntimeKey } from "@/lib/runtime-switch"
import { useSelectionStore } from "./selection-store"
import { devinUnavailable, prepareDevinSend, requirePackedVariant } from "./devin-send"
import { getKnownSession } from "./known-session"
import { selectCatalogLoadedForDirectory, selectConfigAgentsForDirectory, selectProvidersForDirectory, useConfigStore } from "@/stores/useConfigStore"
import { useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"
import { getAllSyncSessions, getDirectoryState } from "./sync-refs"

export async function applyRetrySelection(sessionId: string, directory: string | undefined, model: SendSelectionRequest) {
  const settle = useSelectionStore.getState().captureSessionModelPickSettlement(sessionId, model.providerID, model.modelID)
  if (model.providerID === "devin") {
    const { assertCanSend, isCurrent } = captureSendRuntime(getRuntimeKey(), undefined, sessionId)
    const prompt = await findMessagePageItem(sessionId, item => item.info.role === "user", { order: "desc", isCurrent }, directory)
    assertCanSend()
    if (!prompt) throw devinUnavailable()
    requireTextOnlyDevin(model.providerID, prompt.parts.filter(part => part.type === "file"))
    const pin = retryBinding.safeParse(prompt.info.metadata?.openchamberDevin).data
    if (!pin || pin.sessionID !== sessionId
      || pin.messageID !== prompt.info.id || pin.modelID !== model.modelID) throw devinUnavailable()
    const selection = await resolveCheckedSendSelection(sessionId, directory, { ...model, keepSessionModel: true })
    assertCanSend()
    if (selection.model || selection.agent || !selection.verify) throw devinUnavailable()
    const binding = await selection.verify()
    assertCanSend()
    if (binding.agent !== pin.agent || binding.revision !== pin.revision) throw devinUnavailable()
  } else {
    await opencodeClient.switchSessionModel(sessionId, { providerID: model.providerID, id: model.modelID, variant: model.variant }, directory)
  }
  settle()
}

export function isSessionModelChosen(sessionId: string, providerID: string, modelID: string): boolean {
  if (isAutoModel(providerID, modelID)) return true
  const pick = useSelectionStore.getState().getSessionModelPick(sessionId)
  return pick?.providerId === providerID && pick.modelId === modelID
}

type ResolvedSendSelection = {
  model?: ModelRef
  agent?: string
  verify?: Awaited<ReturnType<typeof prepareDevinSend>>
}

export type SendSelectionRequest = {
  providerID: string
  modelID: string
  variant?: string | null
  agent?: string
  keepSessionModel?: boolean
  shownModelFallback?: boolean
  keepSessionAgent?: boolean
  ordinaryOnly?: 'command' | 'compact'
}

const BUILT_IN_PROVIDER_ID = "opencode"

async function resolveShownModelFallback(recorded: ModelRef, shown: ModelRef, directory: string): Promise<ModelRef | undefined> {
  if (isAutoModel(recorded.providerID, recorded.id) || isAutoModel(shown.providerID, shown.id)) return
  if (recorded.providerID === shown.providerID && recorded.id === shown.id) return
  const cached = selectProvidersForDirectory(useConfigStore.getState(), directory)
  if (cached.some((provider) => provider.id === recorded.providerID && provider.models.some((model) => model.id === recorded.id))) return
  try {
    const catalog = await opencodeClient.getProvidersForConfig(directory, { fresh: true })
    const usableProviders = new Set(catalog.providers.filter((provider) => provider.activation !== "disabled").map((provider) => provider.id))
    const usable = catalog.models.filter((model) => model.type !== "image" && model.enabled && usableProviders.has(model.providerID))
    const find = ({ providerID, id }: ModelRef): Model | undefined => usable.find((model) => model.providerID === providerID && model.id === id)
    if (find(recorded)) return
    const offered = find(shown)
    if (!offered) return
    if (recorded.providerID !== BUILT_IN_PROVIDER_ID && usable.every((model) => model.providerID === BUILT_IN_PROVIDER_ID)) {
      const disabled = await fetchDisabledProviders()
      if (!disabled?.includes(recorded.providerID)) return
    }
    return toModelRef({ ...shown, variant: offered.variants.find(({ id }) => id === shown.variant)?.id })
  } catch {
    return
  }
}

export async function resolveSendSelection(
  sessionId: string,
  directory: string | undefined,
  desired: SendSelectionRequest,
): Promise<ResolvedSendSelection> {
  const devin = desired.providerID === "devin"
  if (devin) requirePackedVariant(desired.variant)
  const model = toModelRef({ providerID: desired.providerID, id: desired.modelID, variant: desired.variant })
  const isCurrentRuntime = captureRuntimeInstance()
  let serverSession: Session
  try {
    serverSession = await opencodeClient.getSession(sessionId, directory)
  } catch (error) {
    if (devin || getKnownSession(sessionId)?.model?.providerID === "devin") throw devinUnavailable()
    if (desired.ordinaryOnly && !isCurrentRuntime()) throw new Error("Message was not sent because the runtime changed.")
    if (desired.agent || desired.ordinaryOnly) {
      if (error instanceof Error) markDefiniteTransportFailure(error)
      throw error
    }
    if (!isCurrentRuntime()) throw new Error("Message was not sent because the runtime changed.")
    return desired.keepSessionModel ? {} : { model }
  }
  if (!isCurrentRuntime()) throw new Error("Message was not sent because the runtime changed.")
  const syncSession = getDirectoryState(directory)?.session.find((candidate) => candidate.id === sessionId)
    ?? getAllSyncSessions().find((candidate) => candidate.id === sessionId)
    ?? useGlobalSessionsStore.getState().entityById.get(sessionId)
  const runsOn = (session: Session | undefined) => Boolean(session?.model && isSameModelRef(session.model, model))
  const modelChanged = desired.keepSessionModel
    ? !serverSession.model
    : !runsOn(serverSession) || !runsOn(syncSession)
  const agentChanged = Boolean(desired.agent) && serverSession.agent !== desired.agent && !(desired.keepSessionAgent && serverSession.agent)
  if (desired.ordinaryOnly === 'compact' && (serverSession.id !== sessionId || !serverSession.model?.id || !serverSession.model.providerID)) throw devinUnavailable()
  if (serverSession.model?.providerID === "devin" && (!desired.providerID || desired.ordinaryOnly)) throw devinUnavailable()
  if (desired.keepSessionModel && (devin || serverSession.model?.providerID === "devin") && !runsOn(serverSession)) throw devinUnavailable()
  if (devin) {
    if (serverSession.id !== sessionId) throw devinUnavailable()
    const verify = await prepareDevinSend(serverSession, directory, model, agentChanged ? desired.agent : serverSession.agent)
    return { model: modelChanged ? model : undefined, agent: agentChanged ? desired.agent : undefined, verify }
  }
  let fallback: ModelRef | undefined
  if (!modelChanged && desired.keepSessionModel && desired.shownModelFallback && serverSession.model) {
    const recorded = serverSession.model
    fallback = await resolveShownModelFallback(recorded, model, serverSession.directory)
    if (!isCurrentRuntime()) throw new Error("Message was not sent because the runtime changed.")
    if (fallback) {
      const current = await opencodeClient.getSession(sessionId, directory).catch(() => undefined)
      if (!isCurrentRuntime()) throw new Error("Message was not sent because the runtime changed.")
      if (!current?.model || !isSameModelRef(current.model, recorded)) fallback = undefined
    }
  }
  return {
    model: modelChanged ? model : fallback,
    agent: agentChanged ? desired.agent : undefined,
  }
}

export async function resolveCheckedSendSelection(
  sessionId: string,
  directory: string | undefined,
  desired: SendSelectionRequest,
): Promise<ResolvedSendSelection> {
  const selection = await resolveSendSelection(sessionId, directory, desired)
  if (selection.agent || !desired.agent || !directory || desired.keepSessionAgent) return selection
  const config = useConfigStore.getState()
  const listed = !selectCatalogLoadedForDirectory(config, "agents", directory)
    || selectConfigAgentsForDirectory(config, directory).some((agent) => agent.id === desired.agent)
  return listed ? selection : { ...selection, agent: desired.agent }
}

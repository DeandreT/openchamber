import { isUndeliveredTransportFailure, markDefiniteTransportFailure } from "@/lib/relay/transport-error"
import { captureRuntimeInstance, getRuntimeKey } from "@/lib/runtime-switch"
import { delay } from "@/lib/timing/delay"
import type { SendSelection, VerifiedDevinSelection } from "./model"
import { devinUnavailable } from "./devin-unavailable"
import type { ContextPartMetadata } from "@/lib/messages/contextParts"

export type SyntheticContextInput = {
  id?: string
  text: string
  metadata?: ContextPartMetadata
  description?: string
}

export function promptAgents(mentions: readonly { name: string; source?: { value: string; start: number; end: number } }[] = []) {
  return mentions.filter(mention => !!mention?.name).map(({ name, source }) => ({
    name,
    mention: source ? { start: source.start, end: source.end, text: source.value } : undefined,
  }))
}

export function withDevinContext(text: string, context: readonly { text: string }[]) {
  return [text, ...context.map(item => item.text)].filter(value => value.trim()).join("\n\n")
}

export async function resolveDispatchSelection(params: Pick<SendSelection, "model" | "agent"> & {
  resolveSelection?: () => Promise<SendSelection>
} & ({ command: string } | { providerID: string })) {
  const selection: SendSelection = params.resolveSelection ? await params.resolveSelection() : { model: params.model, agent: params.agent }
  const devin = selection.model?.providerID === "devin"
  const blocked = "command" in params
    ? devin || selection.verify
    : params.providerID === "devin" ? !selection.verify || (selection.model && !devin) : devin || selection.verify
  if (blocked) throw devinUnavailable()
  return selection
}

const UNDELIVERED_RESEND_DELAYS_MS = [500, 1_000, 2_000, 4_000]
const UNDELIVERED_RESEND_WINDOW_MS = 10_000

type PendingSend = { readonly isCurrent: () => boolean; readonly settled: Promise<void> }

const pendingSends = new Map<string, PendingSend>()
const stopGenerations = new Map<string, number>()
const sentMessages = new Set<string>()
const SENT_MESSAGES_LIMIT = 500

const assertSendRuntime = (runtimeKey: string | undefined, isCurrent: () => boolean): void => {
  if ((runtimeKey && runtimeKey !== getRuntimeKey()) || !isCurrent()) {
    throw new Error("Message was not sent because the runtime changed.")
  }
}

export const captureSendRuntime = (runtimeKey: string | undefined, pending?: () => void, stopSensitiveSession?: string) => {
  const isCurrent = captureRuntimeInstance()
  const generation = stopSensitiveSession && stopGenerations.get(stopSensitiveSession)
  const assertCanSend = () => {
    assertSendRuntime(runtimeKey, isCurrent)
    if (stopSensitiveSession && generation !== stopGenerations.get(stopSensitiveSession)) {
      throw markDefiniteTransportFailure(new DOMException("Aborted", "AbortError"))
    }
    pending?.()
  }
  const admit = () => {
    assertCanSend()
    pending = undefined
  }
  assertCanSend()
  return { assertCanSend, isCurrent, admit }
}

export async function inSessionSendOrder<T>(sessionId: string, isCurrent: () => boolean, run: () => Promise<T>): Promise<T> {
  const earlier = pendingSends.get(sessionId)
  const task = (async () => {
    if (earlier?.isCurrent()) await earlier.settled
    return run()
  })()
  const entry: PendingSend = { isCurrent, settled: task.then(() => undefined, () => undefined) }
  pendingSends.set(sessionId, entry)
  try {
    return await task
  } finally {
    if (pendingSends.get(sessionId) === entry) pendingSends.delete(sessionId)
  }
}

export function noteSentMessage(id: string): string {
  sentMessages.add(id)
  const [oldest] = sentMessages
  if (sentMessages.size > SENT_MESSAGES_LIMIT) sentMessages.delete(oldest)
  return id
}

export const isSentMessage = (id: string): boolean => sentMessages.has(id)

export const stopPendingResends = (sessionId: string): void => {
  stopGenerations.set(sessionId, (stopGenerations.get(sessionId) ?? 0) + 1)
}

export async function resendWhileUndelivered<T>(sessionId: string, dispatch: (binding?: VerifiedDevinSelection) => Promise<T>, assertCanSend: () => void, verify?: SendSelection["verify"]): Promise<T> {
  const stopGeneration = stopGenerations.get(sessionId) ?? 0
  const send = async () => {
    const binding = verify ? await verify() : undefined
    if (verify && binding?.sessionID !== sessionId) throw devinUnavailable()
    assertCanSend()
    return dispatch(binding)
  }
  const deadline = Date.now() + UNDELIVERED_RESEND_WINDOW_MS
  try {
    return await send()
  } catch (error) {
    if (!isUndeliveredTransportFailure(error)) throw error
    let lastError = error
    for (const delayMs of UNDELIVERED_RESEND_DELAYS_MS) {
      if (Date.now() + delayMs > deadline) break
      await delay(delayMs)
      assertCanSend()
      if ((stopGenerations.get(sessionId) ?? 0) !== stopGeneration) break
      try {
        return await send()
      } catch (resendError) {
        if (!isUndeliveredTransportFailure(resendError)) throw resendError
        lastError = resendError
      }
    }
    throw lastError
  }
}

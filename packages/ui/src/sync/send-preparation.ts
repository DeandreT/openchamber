import type { ModelSelection } from "@/lib/opencode/model"
import { devinUnavailable } from "@/lib/opencode/devin-unavailable"
import { fetchResponseStyleInstruction } from "@/lib/responseStyle"
import { sessionGoalIntro, setSessionGoal } from "@/lib/sessionGoalActions"
import { syncSessionKnowledge } from "@/lib/sessionKnowledgeApi"
import { useSessionGoalArmStore } from "@/stores/useSessionGoalArmStore"
import { useUIStore } from "@/stores/useUIStore"
import type { SendMessageOptions } from "./send-message-options"
import { resolveGoalObjective } from "./slash-invocation"

export async function prepareKnowledge(directory: string | null, sessionId: string | null, runtimeKey: string, assertPending?: () => void) {
  const style = await fetchResponseStyleInstruction(directory).catch(() => undefined)
  assertPending?.()
  await syncSessionKnowledge(directory, sessionId, style, runtimeKey)
}

export function prepareSendGoal(content: string, queued: SendMessageOptions["queuedGoal"], runtimeKey: string, model: ModelSelection) {
  const devin = model.providerID === "devin"
  const store = useSessionGoalArmStore.getState()
  if (devin && (queued === undefined ? store.armed : queued !== null)) throw devinUnavailable()
  if (devin || queued === null || !content.trim()) return
  const goal = queued === undefined ? store.consume() : { armed: true, objectiveOverride: queued.objective ?? null }
  if (!goal.armed) return
  const ui = useUIStore.getState()
  const tokenBudget = queued ? queued.tokenBudget : (ui.sessionGoalDefaultBudgetEnabled ? ui.sessionGoalDefaultBudget : null)
  return {
    intro: sessionGoalIntro(tokenBudget),
    apply: async (sessionId: string, directory: string | null) => {
      try {
        const objective = goal.objectiveOverride?.trim() || await resolveGoalObjective(content, directory)
        await setSessionGoal(sessionId, directory ?? undefined, { objective, tokenBudget, model }, null, runtimeKey)
      } catch (error) {
        if (queued === undefined) useSessionGoalArmStore.getState().setArmed(true, goal.objectiveOverride)
        throw error
      }
    },
  }
}

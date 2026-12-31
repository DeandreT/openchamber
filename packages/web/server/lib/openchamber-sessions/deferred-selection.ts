import { z } from 'zod';
import { isNumber, isRecord, isString } from '../shared/object-guards.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import type { SessionPayload } from './routes.js';

const sessionSelection = z.object({
  id: z.string(),
  model: z.object({ providerID: z.string(), id: z.string(), variant: z.string().optional() }),
  metadata: z.unknown(),
});

type SessionRead = import('../shared/json-values.js').JsonValue | undefined | import('@opencode/client').SessionInfo;
export function deferredModel(session: SessionRead, sessionID: string) {
  const parsed = sessionSelection.safeParse(session);
  if (!parsed.success || parsed.data.id !== sessionID) return null;
  const { model, metadata } = parsed.data;
  const owner = isRecord(metadata) ? metadata.openchamber : undefined;
  if (isRecord(owner) && owner.devinWorker === true) return null;
  if (!model.providerID.trim() || model.providerID.trim() === 'devin' || !model.id.trim()) return null;
  if (isString(model.variant)) return { providerID: model.providerID, id: model.id, variant: model.variant };
  return { providerID: model.providerID, id: model.id };
}

export function requireDeferredModel(session: SessionRead, sessionID: string, expected?: { providerID: string; id: string }) {
  const model = deferredModel(session, sessionID);
  if (!model || (expected && (model.providerID !== expected.providerID || model.id !== expected.id))) {
    throw new OpenChamberControlError('Choose an available model other than Devin before starting this action.', 409);
  }
  return model;
}

export function changesGoal(patch: SessionPayload['patch']) {
  if (!isRecord(patch) || !isRecord(patch.openchamber)) return false;
  const goal = patch.openchamber.goal;
  if (!isRecord(goal)) return false;
  return (goal.status !== 'paused' && goal.status !== 'complete')
    || 'objective' in goal || 'objectiveFile' in goal || 'id' in goal;
}

export type GoalInput = { ok: true; enabled: boolean; tokenBudget: number | null } | { ok: false; error: string };
const MIN_GOAL_TOKEN_BUDGET = 1_000;
const MAX_GOAL_TOKEN_BUDGET = 100_000_000;

export const resolveGoalInput = (payload: SessionPayload, prompt: string | null): GoalInput => {
  const enabled = payload?.goal === true;
  if (payload?.goalTokenBudget !== undefined && !enabled) {
    return { ok: false, error: 'goalTokenBudget requires goal' };
  }
  if (enabled && !prompt) {
    return { ok: false, error: 'prompt is required when goal is enabled' };
  }
  if (payload?.goalTokenBudget === undefined) {
    return { ok: true, enabled, tokenBudget: null };
  }
  const tokenBudget = payload.goalTokenBudget;
  if (!isNumber(tokenBudget) || !Number.isSafeInteger(tokenBudget)
    || tokenBudget < MIN_GOAL_TOKEN_BUDGET
    || tokenBudget > MAX_GOAL_TOKEN_BUDGET) {
    return { ok: false, error: `goalTokenBudget must be an integer from ${MIN_GOAL_TOKEN_BUDGET} to ${MAX_GOAL_TOKEN_BUDGET}` };
  }
  return { ok: true, enabled, tokenBudget };
};

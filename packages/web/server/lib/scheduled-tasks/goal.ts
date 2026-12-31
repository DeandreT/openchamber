import type { ModelRef, OpenCodeClient } from '@opencode/client';
import { requireDeferredModel } from '../openchamber-sessions/deferred-selection.js';
import { OpenChamberControlError, controlErrorFields } from '../openchamber-control/error.js';
import { waitForLocationPlugins } from '../opencode/location-plugins.js';
import { isAutoModel } from '../routing/defaults.js';
import { isRecord } from '../shared/object-guards.js';
import { createSessionGoal, type CreateSessionGoalInput } from '../session-goal/create.js';

const changed = () => new OpenChamberControlError('Choose an available model other than Devin before starting this action.', 409);
const timeout = () => ({ signal: AbortSignal.timeout(5000) });
const sameVariant = (a: ModelRef, b: ModelRef) => (a.variant ?? 'default') === (b.variant ?? 'default');

async function implicitSelection(client: OpenCodeClient, agentID: string | undefined) {
  const { data: agents } = await client.agent.list(undefined, timeout());
  const agent = agentID === undefined ? agents[0] : agents.find(row => row.id === agentID);
  if (!agent?.id || (agentID === undefined && (agent.hidden || agent.mode === 'subagent'))) throw changed();
  const preferred = agent.model;
  if (preferred !== undefined) {
    if (!preferred?.providerID?.trim() || !preferred.id?.trim() || preferred.providerID.trim() === 'devin' || isAutoModel(preferred)) throw changed();
    const { data } = await client.model.list(undefined, timeout());
    const available = data.find(row => row.providerID === preferred.providerID && row.id === preferred.id);
    if (!available?.enabled || (preferred.variant !== undefined && preferred.variant !== 'default' &&
      !available.variants?.some(row => row.id === preferred.variant))) throw changed();
    return { agent: agent.id, model: preferred };
  }
  const { data } = await client.model.default(undefined, timeout());
  if (!data?.enabled || isAutoModel(data)) throw changed();
  return { agent: agent.id, model: { providerID: data.providerID, id: data.id } };
}

export async function startScheduledGoal(client: OpenCodeClient, input: CreateSessionGoalInput,
  selection: { providerID?: string | null | undefined; modelID?: string | null | undefined; agent?: string | null | undefined }) {
  const { sessionID } = input;
  const read = async (startedGoalId?: string) => {
    const session = await client.session.get({ sessionID }, timeout());
    const owner = session.metadata?.openchamber;
    if (session.id !== sessionID || (isRecord(owner) && owner.devinWorker)) throw changed();
    if (isRecord(owner) && owner.goal && (!startedGoalId || !isRecord(owner.goal) || owner.goal.id !== startedGoalId || owner.goal.status !== 'active')) {
      throw new OpenChamberControlError('The scheduled goal changed before the run started.', 409);
    }
    return session;
  };
  let expected: ModelRef | undefined = selection.providerID && selection.modelID ? { providerID: selection.providerID, id: selection.modelID } : undefined;
  if (!expected && (selection.providerID || selection.modelID)) throw changed();
  let session = await read();
  let agent = session.agent;
  if (!expected && !session.model) {
    if (selection.agent && agent !== selection.agent) throw changed();
    if (!await waitForLocationPlugins(client)) throw changed();
    const initial = await implicitSelection(client, agent);
    expected = requireDeferredModel({ ...session, model: initial.model }, sessionID);
    const current = await read();
    if (current.model || current.agent !== agent) throw changed();
    if (agent === undefined) {
      agent = initial.agent;
      await client.session.switchAgent({ sessionID, agent }, timeout());
      const pinned = await read();
      if (pinned.agent !== agent || pinned.model) throw changed();
    }
    await client.session.switchModel({ sessionID, model: expected });
    const confirmed = await implicitSelection(client, agent);
    if (confirmed.agent !== initial.agent || confirmed.model.providerID !== expected.providerID ||
      confirmed.model.id !== expected.id || !sameVariant(confirmed.model, expected)) throw changed();
    session = await read();
    if (session.agent !== agent || !session.model || !sameVariant(session.model, expected)) throw changed();
  }
  const model = requireDeferredModel(session, sessionID, expected);
  if (isAutoModel(model)) throw changed();
  const verifySelection = async (goalId?: string) => {
    const current = await read(goalId);
    if (current.agent !== agent || !sameVariant(requireDeferredModel(current, sessionID, model), model)) throw changed();
  };
  const goal = await createSessionGoal({
    ...input, verifySelection, providerID: model.providerID, modelID: model.id,
    onWarning: (message, cause) => console.warn(`[scheduled-tasks] ${message}:`, controlErrorFields(cause)?.message || cause),
  });
  return () => verifySelection(goal.id);
}

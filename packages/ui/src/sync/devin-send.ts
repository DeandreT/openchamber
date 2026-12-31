import { devinUnavailable } from '@/lib/opencode/devin-unavailable';
import { opencodeClient } from '@/lib/opencode/client';
import { readDevinPicker, readSelectedDevinModel } from '@/lib/opencode/devin';
import { isSameModelRef, toModelRef, type ModelSelection, type Session } from '@/lib/opencode/model';
import { normalizePath } from '@/lib/pathNormalization';
import { captureRuntimeInstance, getRuntimeKey } from '@/lib/runtime-switch';
import { captureSendRuntime } from '@/lib/opencode/prompt-resend';
import { assertNoPendingQueue } from '@/stores/messageQueueJournal';
import { isSpaceDirectoryStopped } from '@/lib/spaces/spaces-store';
import { spaceModelOffer, spaceOfferAllows } from '@/lib/spaces/space-model-offer';
import { useEnterprisePolicyStore } from '@/stores/useEnterprisePolicyStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSelectionStore } from './selection-store';

export function captureDevinSend(input: { sessionId: string; content: string; runtimeKey?: string; assertPending?: () => void }) {
  return captureSendRuntime(input.runtimeKey, () => {
    input.assertPending?.();
    assertNoPendingQueue(getRuntimeKey(), input.sessionId, input.content);
  }, input.sessionId);
}

export function checkDevinEffort(sessionId: string | null | undefined, currentId: string | null, modelID: string, variant?: string | null, agent?: string) {
  requirePackedVariant(variant);
  const config = useConfigStore.getState();
  const selections = useSelectionStore.getState();
  const agentName = agent ?? (sessionId && selections.getSessionAgentSelection(sessionId)) ?? config.currentAgentName;
  if (sessionId && agentName) requirePackedVariant(selections.getAgentModelVariantForSession(sessionId, agentName, 'devin', modelID));
  if (sessionId === currentId && config.currentProviderId === 'devin' && config.currentModelId === modelID && config.currentAgentName === agentName) {
    requirePackedVariant(config.currentVariant);
    requirePackedVariant(config.currentVariantSelection.override);
  }
}

export type AssistantMessageSessionExecution = {
  providerID: string;
  modelID: string;
  variant: string;
  agent: string;
  instructions: string;
  createWorktree?: boolean;
  runAsGoal?: boolean;
};

export async function resolveForkModel(sourceDirectory: string, execution: AssistantMessageSessionExecution) {
  const last = useSelectionStore.getState().lastUsedProvider;
  if (execution.providerID === 'devin') {
    if (!execution.modelID || execution.createWorktree || execution.runAsGoal) throw devinUnavailable();
    await requireDevinRoute(sourceDirectory, { providerID: execution.providerID, id: execution.modelID, variant: execution.variant || undefined });
  } else if (!execution.providerID && last?.providerID === 'devin') throw devinUnavailable();
  return { providerID: execution.providerID || last?.providerID, modelID: execution.modelID || last?.modelID };
}

export { devinUnavailable };

export function requirePackedVariant(variant?: string | null) {
  if (variant != null && variant !== 'default') throw devinUnavailable();
}

export async function requireDevinRoute(directory: string | null | undefined, model: ModelSelection) {
  requirePackedVariant(model.variant);
  if (!directory?.trim() || !model.id) throw devinUnavailable();
  const current = captureRuntimeInstance();
  const client = opencodeClient.getScopedSdkClient(directory);
  const assertCurrent = () => {
    if (!current() || client !== opencodeClient.getScopedSdkClient(directory) || useEnterprisePolicyStore.getState().enterpriseMode
      || isSpaceDirectoryStopped(directory) || !spaceOfferAllows(spaceModelOffer({ directory, requestId: null }), 'devin')) throw devinUnavailable();
  };
  assertCurrent();
  const catalog = await opencodeClient.getProvidersForConfig(directory, { fresh: true }).catch(() => null);
  assertCurrent();
  const provider = catalog?.providers.find(item => item.id === 'devin');
  if (!catalog || !provider) throw devinUnavailable();
  const result = await readDevinPicker(directory, provider, catalog.models);
  assertCurrent();
  if (result.status !== 'ready') throw devinUnavailable();
  const offered = result.data.find(item => item.id === model.id);
  if (!offered) throw devinUnavailable();
  return { revision: result.revision, label: offered.name, assertCurrent };
}

export async function prepareDevinSend(session: Session, directory: string | undefined, model: ModelSelection, agent: string | undefined) {
  const target = session.directory;
  if (session.revert || !target || (directory && normalizePath(target) !== normalizePath(directory)) || !agent) throw devinUnavailable();
  const selections = useSelectionStore.getState();
  const saved = selections.getAgentModelVariantForSession(session.id, agent, 'devin', model.id);
  requirePackedVariant(saved);
  const pick = selections.getSessionModelPick(session.id);
  const repicked = saved === null && pick?.providerId === 'devin' && pick.modelId === model.id;
  if (!repicked && session.model?.providerID === 'devin' && session.model.id === model.id) requirePackedVariant(session.model.variant);
  const expected = await requireDevinRoute(target, model);
  return async () => {
    expected.assertCurrent();
    const [record, proof] = await Promise.all([
      opencodeClient.getSession(session.id, target).catch(() => null),
      readSelectedDevinModel(target, session.id),
    ]);
    expected.assertCurrent();
    if (!record || record.id !== session.id || record.directory !== target || record.agent !== agent
      || !record.model || !isSameModelRef(record.model, toModelRef(model)) || proof?.revision !== expected.revision
      || record.revert || proof.selected.modelID !== model.id || proof.selected.label !== expected.label) throw devinUnavailable();
    return { sessionID: session.id, modelID: model.id, agent, revision: expected.revision };
  };
}

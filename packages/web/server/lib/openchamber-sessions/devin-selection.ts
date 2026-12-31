import type { ModelInfo } from '@opencode/client';
import { devinModelID, pickerRPC } from '../devin/display.js';
import { OpenChamberControlError, asControlError } from '../openchamber-control/error.js';
import { isSessionNotFound } from './session-metadata-store.js';
import { isRecord } from '../shared/guards.js';
import { findCatalogModel } from './catalog-models.js';
import type { SessionClient } from './opencode-client-contract.js';

export function assertGoalSupported(enabled: boolean, model: { providerID: string } | null | undefined) {
  if (enabled && model?.providerID === 'devin') {
    throw new OpenChamberControlError('Devin does not support goals. Send a plain message instead.', 400);
  }
}

export async function requireForkSource(client: SessionClient, sessionID: string, inheritGoal: boolean) {
  const source = await client.session.get({ sessionID });
  const owner = source.metadata?.openchamber;
  if (source.id !== sessionID || (isRecord(owner) && owner.devinWorker)) {
    throw new OpenChamberControlError('A Devin worker cannot be forked. Start a new session instead.', 409);
  }
  assertGoalSupported(inheritGoal, source.model);
}

export async function verifyEmptyDevinSession(client: SessionClient, sessionID: string, directory: string, modelID: string, agent: string | null | undefined, onCreated: () => void) {
  try {
    await requireDevinDirectory(client, sessionID, directory, false);
    await requireSelectedDevin(client, sessionID, modelID, agent);
  } catch (error) {
    const failure = asControlError(error, 'Could not verify the created session');
    try {
      await client.session.remove({ sessionID });
    } catch (cleanupError) {
      if (isSessionNotFound(cleanupError)) throw failure;
      onCreated();
      throw new OpenChamberControlError(failure.message, failure.statusCode, {
        partial: true, partialAction: 'session-created', sessionId: sessionID, directory,
      });
    }
    throw failure;
  }
}

export function assertDevinRoute(modelID: string, variant: string | null | undefined) {
  if (!devinModelID.safeParse(modelID).success || (variant != null && variant !== 'default')) {
    throw new OpenChamberControlError('Choose an available Devin model with the requested effort in this directory.', 400);
  }
}

function unavailable(): never {
  throw new OpenChamberControlError('The selected Devin model is unavailable in this directory. Choose the model again.', 400);
}

export async function requireDevinChoice(client: SessionClient, models: readonly ModelInfo[], modelID: string, variant: string | null | undefined) {
  assertDevinRoute(modelID, variant);
  const model = findCatalogModel(models, 'devin', modelID);
  if (!model) unavailable();
  try {
    const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'picker', input: { version: 1 } }, { signal: AbortSignal.timeout(5000) });
    const catalog = pickerRPC.methods.picker.output.parse(output);
    const matches = catalog.choices.filter(row => row.modelID === modelID);
    if (matches.length !== 1 || matches[0]?.label !== model.name) unavailable();
  } catch { unavailable(); }
}

export async function requireDevinDirectory(client: SessionClient, sessionID: string, directory: string, owned: boolean) {
  try {
    const session = await client.session.get({ sessionID }, { signal: AbortSignal.timeout(5000) });
    if (session.id !== sessionID || session.location.directory !== directory) unavailable();
    const metadata = session.metadata?.openchamber;
    if (isRecord(metadata) && (metadata.devinWorker || metadata.kind === 'operator-child' || metadata.poolId) && !owned) unavailable();
  } catch { unavailable(); }
}

export async function requireSelectedDevin(client: SessionClient, sessionID: string, modelID: string, agent: string | null | undefined) {
  try {
    const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'selected', input: { version: 1, sessionID } }, { signal: AbortSignal.timeout(5000) });
    const { selected, revision } = pickerRPC.methods.selected.output.parse(output);
    if (!agent || selected.modelID !== modelID) unavailable();
    const session = await client.session.get({ sessionID }, { signal: AbortSignal.timeout(5000) });
    if (session.id !== sessionID || session.agent !== agent || session.model?.providerID !== 'devin' || session.model.id !== modelID) unavailable();
    assertDevinRoute(modelID, session.model.variant);
    return { version: 1, sessionID, modelID, agent, revision };
  } catch { unavailable(); }
}

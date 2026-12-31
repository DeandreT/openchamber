import { z } from 'zod';
import { pickerRPC, type ResolvedDevinWorker } from '../devin/display.js';
import { parseNodeKey } from '../nodes/paths.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import type { WorkflowSessionClient } from './opencode-client.js';

export function devinSquadWorkers(getClient: (directory: string) => Promise<WorkflowSessionClient>) {
  async function resolve(directory: string, ownerID: string, models: string[]) {
    if (!directory || parseNodeKey(directory) || isSpaceDirectory(directory)) throw new Error('Devin needs a local squad owner');
    const client = await getClient(directory);
    const workers = models.map(model => ({ id: model.slice(6), agent: 'build', role: 'execute', override: model }));
    const method = pickerRPC.methods.resolveWorkers;
    const input = method.input.parse({ version: 1, ownerID, workers, inherited: models[0] });
    const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'resolveWorkers', input: z.json().parse(input) }, { signal: AbortSignal.timeout(10000) });
    const result = method.output.parse(output);
    if (!result.ok) throw new Error(`Devin squad selection failed: ${result.reason}. Available: ${result.alternatives.map(row => row.label).join(', ') || 'none'}`);
    if (result.workers.length !== models.length || result.workers.some((row, index) =>
      row.id !== row.modelID || `devin/${row.modelID}` !== models[index])) throw new Error('Devin returned a different squad model');
    return result.workers;
  }

  async function confirmed(directory: string, sessionID: string, messageID: string, worker: ResolvedDevinWorker) {
    const client = await getClient(directory);
    const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'confirmed', input: { version: 1, sessionID, messageID } },
      { signal: AbortSignal.timeout(5000) });
    const { confirmed } = pickerRPC.methods.confirmed.output.parse(output);
    return confirmed?.modelID === worker.modelID && confirmed.label === worker.label ? confirmed : null;
  }
  return { resolve, confirmed };
}

export async function bindDevinWorker(client: WorkflowSessionClient, ownerID: string, sessionID: string, messageID: string,
  fence: string, worker: ResolvedDevinWorker, signal: AbortSignal) {
  const method = pickerRPC.methods.bindWorker;
  const input = method.input.parse({ version: 1, ownerID, sessionID, messageID, fence, agent: 'build', workerID: worker.id,
    modelID: worker.modelID, revision: worker.revision, bindingID: worker.bindingID });
  const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'bindWorker', input: z.json().parse(input) },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  method.output.parse(output);
}

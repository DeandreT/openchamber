import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { pickerRPC } from '../devin/display.js';
import { createOpenCodeClient } from '../openchamber-sessions/opencode-client.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { Batch } from './contracts.js';
import { devinBodyDigest, type DevinMember, type DevinTurn } from './devin-turn.js';
import type { openWatchStore } from './store.js';

export interface DevinRouting {
  beforeRequest(pathname: string, method: string): void;
  target(): { generation: object; baseUrl: string; headers: Record<string, string> } | null;
  readiness(owner: string, members: readonly DevinMember[]): Promise<'settled' | 'busy' | 'unknown'>;
}

const timeout = () => ({ signal: AbortSignal.timeout(15_000) });
const body = (batch: Batch) => ({ ...batch, delivery: 'steer' as const, resume: true });
const unavailable = () => new Error('Watch delivery not confirmed');
const payload = z.object({ text: z.string(), description: z.string(), metadata: z.record(z.string(), z.unknown()) });

async function received(client: SessionClient, batch: Batch, turn: DevinTurn) {
  const { sessionID, id: messageID } = batch;
  const inbox = await client.session.inbox.list({ sessionID }, timeout());
  const pending = inbox.find(item => item.id === messageID);
  const record = pending ?? await client.session.message.get({ sessionID, messageID }, timeout());
  if (record.type !== 'synthetic' || record.id !== messageID || (pending && (pending.sessionID !== sessionID || pending.delivery !== 'steer'))) return false;
  const actual = payload.parse('payload' in record ? record.payload : record);
  const { agent, modelID } = turn.pin;
  return actual.text === batch.text && actual.description === batch.description && same(actual.metadata, {
    ...batch.metadata, openchamberDevinWake: { sessionID, messageID, agent, modelID },
  });
}

export function createDevinDelivery(options: DevinRouting, stopped: () => boolean) {
  function connect(turn: DevinTurn) {
    const target = options.target();
    if (!target || stopped()) throw unavailable();
    const current = () => {
      const latest = options.target();
      return !stopped() && latest?.generation === target.generation && latest.baseUrl === target.baseUrl;
    };
    const { owner, directory } = turn.pin;
    const client = createOpenCodeClient({
      baseUrl: target.baseUrl, headers: target.headers, directory, beforeRequest: options.beforeRequest, managedWatch: { owner, current },
    });
    return { client, current };
  }
  async function ready(store: ReturnType<typeof openWatchStore>, turn: DevinTurn) {
    const connection = connect(turn);
    const { client, current } = connection;
    const sessionID = turn.pin.owner;
    const rows = store.devin.read(sessionID);
    if (rows.status !== 'found' || rows.value.some(row => row.pin.mark !== turn.pin.mark
      || (row.state.phase !== 'published' && !same(row, turn)))) return;
    if (await options.readiness(sessionID, rows.value.flatMap(row => row.members)) !== 'settled') return;
    const response = await client.rpc.call({ rpcID: pickerRPC.id, method: 'leadPin', input: { version: 1, sessionID } }, timeout());
    const result = pickerRPC.methods.leadPin.output.parse(response.output);
    if (result.status !== 'complete' || !same(result.pin, turn.pin)) return;
    if ((await client.session.inbox.list({ sessionID }, timeout())).length || Object.hasOwn(await client.session.active(timeout()), sessionID)) return;
    if (current()) return connection;
  }
  async function deliver(store: ReturnType<typeof openWatchStore>, original: Batch, opening: (batch: Batch) => Promise<Batch>) {
    const result = store.devin.batch(original.sessionID, original.id);
    if (result.status !== 'found') throw unavailable();
    const turn = result.value;
    const { state } = turn;
    if (state.phase === 'held') return;
    let batch = original;
    let connection;
    if (state.phase === 'batched') {
      batch = await opening(original);
      const request = body(batch);
      const bodyDigest = devinBodyDigest(request);
      connection = await ready(store, turn);
      if (!connection || !connection.current()) throw unavailable();
      const proof = randomBytes(32).toString('base64url');
      const proofDigest = createHash('sha256').update(proof).digest('hex');
      if (!store.devin.claim(turn, original, batch, { bodyDigest, proofDigest })) throw unavailable();
      await connection.client.session.synthetic(request, { ...timeout(), headers: { 'x-openchamber-watch-proof': proof } }).catch(() => undefined);
    } else {
      if (!('claim' in state) || state.claim.bodyDigest !== devinBodyDigest(body(batch))) throw unavailable();
      connection = connect(turn);
    }
    if (!connection.current() || !await received(connection.client, batch, turn) || !connection.current()) throw unavailable();
    store.ack(batch.id);
  }
  return { ready, deliver };
}

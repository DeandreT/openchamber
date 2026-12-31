import { z } from 'zod';
import { asNonEmptyString } from '../shared/guards.js';
import type { SessionClient } from './opencode-client-contract.js';

type Message = Awaited<ReturnType<SessionClient['message']['list']>>['data'][number];
type SessionTarget = { client: SessionClient; sessionID: string };

async function latestRecord({ client, sessionID }: SessionTarget, type: 'assistant' | 'idle') {
  const response = await client.message.list({ sessionID, limit: 100, order: 'desc' });
  let latest: Message | null = null;
  for (const message of Array.isArray(response?.data) ? response.data : []) {
    if (message?.type !== type) continue;
    if (message.type === 'assistant' ? !Number.isFinite(message.time?.completed) : !asNonEmptyString(message.id)) continue;
    if (!latest || (message.time?.created || 0) >= (latest.time?.created || 0)) latest = message;
  }
  return asNonEmptyString(latest?.id);
}

export const latestCompletedAssistantMessageID = (session: SessionTarget) => latestRecord(session, 'assistant').catch(() => null);
export const latestIdleRecordID = (session: SessionTarget) => latestRecord(session, 'idle').catch(() => undefined);

export const commandPositionSchema = z.object({ after: z.string().min(1).nullable(), pending: z.array(z.string()) });
export type CommandPosition = z.infer<typeof commandPositionSchema>;

interface PositionClient {
  session: { inbox: { list: (input: { sessionID: string }) => Promise<readonly { id: string }[]> } };
  message: { list: (input: { sessionID: string; limit: number; order: 'desc' }) => Promise<{ data: readonly { id: string }[] }> };
}

export const readCommandPosition = async (client: PositionClient, sessionID: string): Promise<CommandPosition | undefined> => {
  try {
    const pending = (await client.session.inbox.list({ sessionID })).map(({ id }) => id);
    const { data } = await client.message.list({ sessionID, limit: 1, order: 'desc' });
    return { after: data[0]?.id ?? null, pending };
  } catch (error) {
    console.warn(`[OpenChamberSessions] could not read where a command lands in ${sessionID}; its answer may stay quiet:`, error instanceof Error ? error.message : error);
    return undefined;
  }
};

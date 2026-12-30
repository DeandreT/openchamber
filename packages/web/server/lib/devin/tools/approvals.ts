import { randomUUID } from 'node:crypto';
import type { Plugin } from '@opencode/plugin';

type Permissions = Plugin.Context['permission'];
type Assertion = Parameters<Permissions['assert']>[0];
type Request = Awaited<ReturnType<Permissions['list']>>[number];

type ManagedPermissions = Permissions & { assertNotDenied?: Permissions['assert'] };

export function createDevinApprovals(permission: ManagedPermissions, interrupt: (sessionID: string) => void) {
  const pending = new Map<string, (request: Request) => void>();
  const asked = (request: Request) => {
    if (request.source) pending.get(request.source.id)?.(request);
  };
  async function assert(input: Assertion, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = `devin_approval_${randomUUID()}`;
    const source = { type: 'tool' as const, id, messageID: `msg_${randomUUID()}` };
    const { sessionID } = input;
    let requestID: string | undefined;
    let sent = false;
    const reject = () => {
      if (!requestID || sent || !signal.aborted) return;
      sent = true;
      void permission.reply({ sessionID, requestID, decision: 'reject' }).catch(() => {
        sent = false;
      });
    };
    pending.set(id, request => {
      if (request.sessionID !== sessionID || request.source?.messageID !== source.messageID) return;
      requestID = request.id;
      reject();
    });
    const cancel = () => {
      reject();
      if (!sent) void permission.list({ sessionID }).then(requests => requests.forEach(asked)).catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await permission.assert({ ...input, source });
      signal.throwIfAborted();
    } catch (error) {
      if (!signal.aborted && error instanceof Error && '_tag' in error && error._tag === 'Permission.DeclinedError') {
        interrupt(sessionID);
      }
      throw error;
    } finally {
      pending.delete(id);
      signal.removeEventListener('abort', cancel);
    }
  }
  async function recheck(input: Assertion, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!permission.assertNotDenied) throw new Error('The managed permission check is unavailable.');
    await permission.assertNotDenied({ ...input, action: 'provider.use', resources: ['devin'] });
    signal.throwIfAborted();
    await permission.assertNotDenied(input);
    signal.throwIfAborted();
  }
  return { assert, asked, recheck };
}

import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import type { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import type { createLaterPages } from '../openchamber-control/later-pages.js';
import { createOpenCodeClient } from '../openchamber-sessions/opencode-client.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { DevinPublications } from '../session-lead/devin-publication.js';
import type { DevinRouting } from '../watch/devin-delivery.js';
import type { DevinPublication, LeadPin } from '../watch/devin-turn.js';
import type { createWatchServer } from '../watch/server.js';
import { sameQueueDirectory, type Pinned } from './devin-queue.js';
import { completedLead, readOwner, timeout, verifyPublication } from './wake-publication.js';

export interface PublicationChecks {
  active: (id: string) => Promise<boolean>;
  pending: (id: string) => boolean;
  publication: () => {
    pages: ReturnType<typeof createLaterPages>;
    dispatch: ReturnType<typeof createDispatchResultsRuntime>;
    watch: ReturnType<typeof createWatchServer>;
  };
  wake?: Pick<DevinRouting, 'target' | 'beforeRequest'> & { ready(owner: string): boolean };
}

const unconfirmed = () => new Error('Could not verify the managed Lead publication');
const requests = z.array(z.unknown()).length(0);
const activeMap = z.record(z.string(), z.object({ type: z.string() }));
const idle = z.object({ type: z.literal('idle'), id: z.string(), outcome: z.literal('succeeded'), error: z.undefined() });

async function quiet(client: SessionClient, ids: string[], sessionID: string, idleID: string) {
  const checks = await Promise.all(ids.map(async id => {
    const [permissions, forms] = await Promise.all([
      client.permission.list({ sessionID: id }, timeout()), client.session.form.list({ sessionID: id }, timeout()),
    ]);
    return requests.safeParse(permissions).success && requests.safeParse(forms).success;
  }));
  if (!checks.every(Boolean)) return false;
  const tail = await client.message.list({ sessionID, limit: 1, order: 'desc' }, timeout());
  const last = idle.parse(tail.data[0]);
  if (last.id !== idleID) return false;
  const [inbox, activity] = await Promise.all([client.session.inbox.list({ sessionID }, timeout()), client.session.active(timeout())]);
  const statuses = activeMap.parse(activity);
  return requests.safeParse(inbox).success && ids.every(id => !Object.hasOwn(statuses, id));
}

export function createWakeRelease({ wake, active, pending, publication }: PublicationChecks,
  trusted: (directory: string) => Promise<boolean>, release: (owner: string) => void) {
  function connect({ owner, directory }: Pick<LeadPin, 'owner' | 'directory'>) {
    const target = wake?.target();
    if (!wake || !target) throw unconfirmed();
    const current = () => {
      const latest = wake.target();
      return latest?.generation === target.generation && latest.baseUrl === target.baseUrl;
    };
    const client = createOpenCodeClient({ baseUrl: target.baseUrl, headers: target.headers, directory,
      beforeRequest: wake.beforeRequest, managedWatch: { owner, current } });
    return { client, current };
  }

  const confirm: NonNullable<DevinPublications['confirmPublication']> = async proof => {
    const { owner, inputID } = proof;
    if (!inputID?.endsWith('_ocw1')) return;
    const port = publication().watch.devin;
    const result = port.batch(owner, inputID);
    if (result.status !== 'found') throw unconfirmed();
    const turn = result.value;
    const { client, current } = connect(turn.pin);
    const exact = { ...proof, inputID };
    if (!await trusted(turn.pin.directory) || !await active(owner) || !await verifyPublication(client, turn, exact)
      || !await readOwner(client, turn.pin, [exact], false) || !current()) throw unconfirmed();
    const saved = port.published(turn, exact);
    if (saved !== 'applied' && saved !== 'replay') throw unconfirmed();
    release(owner);
  };

  async function blocked(owner: string, item: Pinned, mark: number | undefined, unchanged: (digest: string) => boolean) {
    const captured = item.pin.state.leadMark;
    if ((captured !== undefined && captured !== mark) || !await active(owner)) return true;
    const { pages, dispatch, watch } = publication();
    await Promise.all([pages.load(), dispatch.load()]);
    const local = () => dispatch.pending().filter(entry => !entry.remoteOwner && entry.parentSessionId === owner);
    const reports = () => watch.reports.pendingChildren(owner).length > 0;
    const snapshot = wake && watch.devin.read(owner);
    if (!wake || (!mark && snapshot?.status === 'missing')) {
      return pending(owner) || pages.snapshot(owner).pages.some(page => page.status === 'open' || page.undelivered)
        || local().length > 0 || reports();
    }
    if (!mark || !wake.ready(owner) || !snapshot || snapshot.status === 'unavailable') return true;
    const turns = snapshot.status === 'found' ? snapshot.value : [];
    const proofs: DevinPublication[] = [];
    for (const turn of turns) {
      if (turn.state.phase !== 'published') return true;
      proofs.push(turn.state.publication);
    }
    const members = turns.flatMap(turn => turn.members);
    const ids = [owner, ...members.map(member => member.child)];
    const waiting = () => reports() || ids.some(id => pending(id) || !pages.readyForQueue(id));
    if (waiting()) return true;
    const entries = structuredClone(local());
    if (entries.length !== members.length) return true;
    const { current, client } = connect({ owner, directory: item.pin.directory });
    if (await dispatch.readiness(owner, members) !== 'settled') return true;
    const completed = await completedLead(client, owner, turns);
    if (!completed) return true;
    const { pin, idleID } = completed;
    if (pin.owner !== owner || pin.mark !== mark || !sameQueueDirectory(pin.directory, item.pin.directory)
      || pin.projectID !== item.pin.projectID || pin.agent !== item.sendConfig.agent || pin.modelID !== item.sendConfig.modelID
      || pin.revision !== item.sendConfig.devinRevision || turns.some(turn => !same(turn.pin, { ...pin, origin: turn.pin.origin }))) return true;
    if (!await readOwner(client, pin, proofs, true) || !await active(owner) || !await quiet(client, ids, owner, idleID)) return true;
    if (!current() || !wake.ready(owner) || waiting() || !same(entries, local()) || !same(snapshot, watch.devin.read(owner))) return true;
    return !unchanged(completed.historyDigest);
  }
  return { confirmPublication: confirm, blocked };
}

import { z } from 'zod';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { LeadActionDependencies } from './actions.js';
import type { LeadJournal } from './journal.js';
import { readLead } from './metadata.js';
import { commitDevinPublication, matchesDevinPublication, readDevinAnchor, type DevinPublications } from './devin-publication.js';
import { isFromUser, isPublishReminder, isTurnInput, type createPublishReminder, type UnseenTurn } from './publish-reminder.js';

const record = z.object({
  id: z.string(), type: z.string(), outcome: z.string().optional(), finish: z.string().optional(),
  error: z.unknown(), time: z.object({ created: z.number().optional(), completed: z.number().optional() }).optional(),
  content: z.unknown(), metadata: z.unknown().optional(), model: z.unknown().optional(),
  rawFinish: z.unknown().optional(), retry: z.unknown().optional(),
});
type Message = z.infer<typeof record>;
const parts = z.array(z.object({ type: z.string(), text: z.string().optional() }));
const request = z.object({ owner: z.string(), anchor: z.string(), mark: z.number() });

const cardAnchorSchema = z.tuple([z.literal('card'), z.string(), z.string()]);
export const cardAnchor = (messageId: string, key: string) => JSON.stringify(['card', messageId, key]);
const readCardAnchor = (anchor: string) => {
  if (!anchor.startsWith('[')) return null;
  const [, messageId, key] = cardAnchorSchema.parse(JSON.parse(anchor));
  return { messageId, key };
};

interface Turn extends UnseenTurn {
  end: Message | undefined;
  reminded: boolean;
  fromUser: boolean;
  inputs: number;
  synthetic?: string;
  devin?: string;
}

export function publicationTarget(messages: Message[], anchor: string) {
  const index = messages.findIndex(message => message.id === anchor);
  if (index < 0) return null;
  const idle = messages.slice(0, index).findLastIndex(message => message.type === 'idle');
  if (idle < 0) return undefined;
  if (messages[idle]?.outcome !== 'succeeded' || messages[index]?.type !== 'assistant') return null;
  const steps = messages.slice(idle + 1, index).filter(message => !['system', 'skill'].includes(message.type));
  const answer = steps[0];
  if (steps.length !== 1 || answer?.type !== 'assistant' || answer.error || answer.finish !== 'stop' || !answer.time?.completed) return null;
  const content = parts.parse(answer.content);
  return content.every(part => part.type !== 'tool') && content.some(part => part.type === 'text' && part.text?.trim()) ? answer.id : null;
}

export function createPublications(journal: LeadJournal, client: (directory: string) => SessionClient,
  directoryOf: (id: string) => Promise<string | null>, update: LeadActionDependencies['updateMetadata'],
  remind: ReturnType<typeof createPublishReminder>, devin: DevinPublications = { isManagedOpenCode: () => false }) {
  const owners = journal.publications;
  const stop = new AbortController();
  const running = new Set<string>();
  const again = new Set<string>();
  const settle = async (owner: string) => {
    const db = journal.database();
    const readRows = () => request.array().parse(db.all('SELECT * FROM lead_publications WHERE owner=?', [owner]));
    const pending = readRows()
      .map(row => ({ ...row, card: readCardAnchor(row.anchor), direct: readDevinAnchor(row.anchor) }));
    const directory = await directoryOf(owner);
    if (!directory || stop.signal.aborted) return;
    const rows = new Map<string, typeof pending>();
    for (const row of pending) {
      const id = row.card?.messageId ?? row.direct?.messageId ?? row.anchor;
      rows.set(id, [...rows.get(id) ?? [], row]);
    }
    const targets = new Map<string, string | null | undefined>();
    const recent: Message[] = [];
    const turns: Turn[] = [];
    let turn: Turn | undefined;
    let reminded = false;
    const startTurn = (end?: Message): Turn => ({ end, reminded, fromUser: false, inputs: 0, publishes: [], cards: [], mark: 0 });
    const unseen = ({ end, reminded: late, fromUser, publishes, cards }: Turn) => end?.outcome === 'succeeded' && !late && !fromUser
      && publishes.every(anchor => !targets.get(anchor)) && publishes.length + cards.length > 0;
    const needsInputs = (item: Turn) => item.devin !== undefined || unseen(item);
    let cursor: string | undefined;
    do {
      const page = await client(directory).message.list({ sessionID: owner, limit: 100, ...(cursor ? { cursor } : { order: 'desc' }) }, { signal: stop.signal });
      for (const message of record.array().parse(page.data)) {
        if (message.type === 'idle') {
          turn = undefined;
          if (!rows.size) break;
          recent.length = 0;
          turn = startTurn(message);
          turns.push(turn);
        }
        if (!turn) turns.push(turn = startTurn());
        for (const { anchor, card, direct, mark } of rows.get(message.id) ?? []) {
          turn.mark = mark;
          if (card) {
            turn.cards.push(card.key);
            targets.set(anchor, turn.end ? null : undefined);
            continue;
          }
          turn.publishes.push(anchor);
          if (!direct) {
            targets.set(anchor, publicationTarget([...recent, message], anchor));
          } else if (!turn.end) {
            targets.set(anchor, undefined);
          } else if (turn.end.outcome === 'succeeded' && !turn.end.error && recent.length === 1 && matchesDevinPublication(message, direct.callId)) {
            turn.devin = anchor;
            targets.set(anchor, message.id);
          } else targets.set(anchor, null);
        }
        rows.delete(message.id);
        if (isTurnInput(message)) {
          turn.inputs += 1;
          if (message.type === 'synthetic') turn.synthetic = message.id;
          if (isFromUser(message)) turn.fromUser = true;
          if (isPublishReminder(message)) turn.reminded = reminded = true;
        }
        if (!rows.size && !needsInputs(turn)) break;
        if (recent.length < 3 && message.type !== 'system' && message.type !== 'skill') recent.push(message);
      }
      cursor = page.cursor?.next ?? undefined;
    } while (cursor && (rows.size || (turn && needsInputs(turn))));
    for (const { anchor, mark, direct } of pending) {
      const id = targets.get(anchor);
      if (stop.signal.aborted) return;
      if (!id) continue;
      if (!direct) {
        await update(owner, current => readLead(current)?.at === mark
          ? { openchamber: { leadPublished: { [id]: true } } } : null, directory);
        continue;
      }
      const source = turns.find(item => item.devin === anchor);
      if (!source?.end || source.publishes.length !== 1) {
        targets.set(anchor, null);
        continue;
      }
      await commitDevinPublication({
        owner, mark, assistantID: id, callId: direct.callId, idleID: source.end.id,
        inputID: source.inputs === 1 ? source.synthetic ?? null : null,
      }, directory, client(directory), update, devin, stop.signal);
    }
    if (stop.signal.aborted) return;
    const missed = turns.filter(item => item.inputs && unseen(item));
    const end = missed[0]?.end;
    if (end) {
      const known = new Set(pending.map(({ anchor }) => anchor));
      if (readRows().some(({ anchor }) => !known.has(anchor))) return;
      await remind(owner, directory, end, missed, stop.signal);
      if (stop.signal.aborted) return;
    }
    for (const { anchor } of pending) {
      if (targets.has(anchor) && targets.get(anchor) === undefined) continue;
      db.run('DELETE FROM lead_publications WHERE owner=? AND anchor=?', [owner, anchor]);
    }
    if (!db.get('SELECT 1 FROM lead_publications WHERE owner=?', [owner])) owners.delete(owner);
  };
  const idle = (owner: string) => {
    if (stop.signal.aborted || !owners.has(owner)) return;
    if (running.has(owner)) { again.add(owner); return; }
    running.add(owner);
    void settle(owner).catch(() => {
      if (!stop.signal.aborted) console.warn('[session-lead] Could not reconcile a pending publication');
    }).finally(() => {
      running.delete(owner);
      if (again.delete(owner) && !stop.signal.aborted) idle(owner);
    });
  };
  const readyForQueue = (owner: string) => {
    if (!owner || stop.signal.aborted || running.has(owner)) return false;
    try {
      if (journal.database().get('SELECT 1 FROM lead_publications WHERE owner=?', [owner])) {
        owners.add(owner);
        idle(owner);
        return false;
      }
      return !journal.pending().some(row => row.owner === owner);
    } catch {
      return false;
    }
  };
  const recover = () => {
    if (stop.signal.aborted) return;
    for (const row of journal.database().all('SELECT DISTINCT owner FROM lead_publications')) {
      const owner = z.string().parse(row.owner);
      owners.add(owner);
      idle(owner);
    }
  };
  return { idle, recover, readyForQueue, stop: () => stop.abort() };
}

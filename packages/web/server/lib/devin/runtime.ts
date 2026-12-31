import { createHash, randomUUID } from 'node:crypto';
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import { confirmDevinSelection, resolveDevinSelection, revalidateDevinSelection, type DevinCatalog } from '@openchamber/sdk/devin';
import { permissionTarget } from './permissions.js';
import type { QueueTerminal } from './display.js';
import { freshPrompt, type DevinContext } from './context.js';
import { confirmationID, journalOwner, readCheckpoint, refusedInputs, saveBinding, saveSelectors, StoppedInputs } from './journal.js';
import type { openDevinSession } from './acp/index.js';
import { validateContent } from './acp/content.js';
import type { confirmDevinConfig } from './catalog/index.js';
import type { OpenDevinTools } from './tools/index.js';
import { DevinFailure, devinPrompt, type projectUpdates } from './model.js';

type Turn = DevinContext & {
  sessionID: string;
  agent: string;
  modelID: string;
  tools: Parameters<OpenDevinTools>[0]['tools'];
};
type Services = {
  directory: string;
  cliPath: string;
  catalog: DevinCatalog;
  discover(signal: AbortSignal): Promise<DevinCatalog>;
  verifyFresh?(turn: Turn): Promise<void>;
  settle?(turn: Turn, result: { status: QueueTerminal | 'unknown'; confirmation: string; successful: boolean }, signal: AbortSignal): Promise<void>;
  authorize(turn: Turn, action: string, resources: string[], signal: AbortSignal): Promise<string>;
  recheck(turn: Turn, action: string, resources: string[], signal: AbortSignal): Promise<string>;
  storage: Pick<Plugin.Context['storage'], 'get' | 'set'>;
  open: typeof openDevinSession;
  tools: OpenDevinTools;
  confirm: typeof confirmDevinConfig;
};

export class DevinRuntime {
  private readonly services: Services;
  private readonly pending = new Map<string, { nonce: string; turn: Turn }>();
  private readonly active = new Map<string, { controller: AbortController; signal: AbortSignal; task: Promise<void> }>();
  private readonly prompting = new Map<string, string>();
  private closed = false;

  activePrompt(sessionID: string) {
    if (!this.closed && this.active.get(sessionID)?.signal.aborted === false) return this.prompting.get(sessionID);
    return undefined;
  }

  private readonly stopped: StoppedInputs;

  constructor(services: Services) {
    this.services = services;
    this.stopped = new StoppedInputs(services.storage);
  }

  prepare(turn: Turn) {
    const nonce = randomUUID();
    this.pending.set(turn.sessionID, { turn, nonce });
    return nonce;
  }

  interrupt(sessionID: string) {
    const prepared = this.pending.get(sessionID);
    if (prepared) void this.stopped.stop(prepared.turn);
    this.pending.delete(sessionID);
    this.active.get(sessionID)?.controller.abort();
  }

  async dispose() {
    this.closed = true;
    this.pending.clear();
    const active = [...this.active.values()];
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(({ task }) => task));
    await this.stopped.drain();
  }

  async execute(modelID: string, options: LanguageModelV3CallOptions, output: ReturnType<typeof projectUpdates>, signal: AbortSignal) {
    const sessionID = options.headers?.['x-openchamber-devin-session'];
    const prior = sessionID && this.active.get(sessionID);
    if (prior && prior.signal.aborted) await prior.task.catch(() => undefined);
    const entry = sessionID && this.pending.get(sessionID);
    if (!sessionID || !entry || this.closed || this.active.has(sessionID) || entry.turn.modelID !== modelID
      || options.headers?.['x-openchamber-devin-kind'] !== 'primary' || options.providerOptions?.devin?.requestID !== entry.nonce) {
      throw new DevinFailure('Devin requires a prepared primary request.');
    }
    this.pending.delete(sessionID);
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    let dispatched = false;
    const task = this.run(entry.turn, options, output, combined, () => { dispatched = true; }).catch(async error => {
      if (!dispatched && combined.aborted) await this.stopped.stop(entry.turn);
      else if (!dispatched) await refusedInputs(this.services.storage, entry.turn, this.services.catalog.revision, true);
      throw error;
    });
    this.active.set(sessionID, { controller, signal: combined, task });
    try { await task; } finally {
      controller.abort();
      this.active.delete(sessionID);
    }
  }

  private async run(turn: Turn, options: LanguageModelV3CallOptions, output: ReturnType<typeof projectUpdates>, signal: AbortSignal, dispatch: () => void) {
    const { storage, directory, cliPath, catalog } = this.services;
    const authorize = (request: Turn, action: string, resources: string[]) => {
      signal.throwIfAborted();
      return new Promise<string>((resolve, reject) => {
        const stop = () => reject(new DevinFailure('Devin stopped during permission review.'));
        signal.addEventListener('abort', stop, { once: true });
        void this.services.authorize(request, action, resources, signal).then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', stop));
      });
    };
    const { sessionID, agent, modelID, messageID } = turn;
    signal.throwIfAborted();
    const identity = await authorize(turn, 'provider.use', ['devin']);
    const owner = journalOwner(directory, sessionID, identity, agent, catalog.scope);
    const key = `devin-v1/${sessionID}`;
    const allow = (binding: { route: { providerID: string; modelID: string } }) => binding.route.providerID === 'devin' && binding.route.modelID === modelID;
    const selected = resolveDevinSelection(catalog, { providerID: 'devin', modelID }, allow);
    if (!selected.ok) throw new DevinFailure('This Devin selection is unavailable.');
    const prior = readCheckpoint(await storage.get(key), owner, selected.binding, turn);
    if (prior?.messageID === messageID) {
      const results = options.prompt.slice(options.prompt.findLastIndex((item) => item.role === 'user') + 1);
      if (prior.status === 'complete' && results.some((item) => item.role === 'tool' && item.content.some((part) => part.type === 'tool-result' && prior.calls.includes(part.toolCallId)))) {
        output.finish('end_turn');
        return;
      }
      throw new DevinFailure('This Devin request was already submitted.');
    }
    const consumed = prior?.history.length ?? 0;
    const excluded = await this.stopped.load(sessionID);
    for (const id of await refusedInputs(storage, turn, catalog.revision, false)) excluded.add(id);
    const { split, instructions, omit } = freshPrompt(options.prompt, turn, consumed, excluded);
    await this.services.verifyFresh?.({ ...turn, users: turn.users.filter(user => user.index >= (consumed || turn.boundary) && !excluded.has(user.id)) });
    const content = devinPrompt(options.prompt, consumed > 0, split, instructions, omit);
    const current = await this.services.discover(signal);
    if (!revalidateDevinSelection(current, selected.binding, allow).ok) throw new DevinFailure('The Devin catalog changed. Select the model again.');
    const offered = new Set(options.tools?.map((tool) => tool.name));
    const tools = Object.fromEntries(Object.entries(turn.tools).filter(([name]) => offered.has(name)));
    const calls: string[] = [];
    const completed = new Map<string, boolean>();
    let prompting = false;
    const currentOwner = async () => prompting && !signal.aborted && await authorize(turn, 'provider.use', ['devin']) === identity;
    const bridge = turn.step ? undefined : await this.services.tools({ sessionID, agent, tools, signal, current: currentOwner,
      completed(id, success) { completed.set(id, success && !completed.has(id)); },
      emit(call) {
        if (!prompting || signal.aborted) throw new DevinFailure('This Devin tool grant expired.');
        calls.push(call.toolCallId);
        output.host(call);
      },
    });
    try {
      const permission = async (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        const denied = { outcome: { outcome: 'cancelled' } } as const;
        try {
          const once = request.options.find((option) => option.kind === 'allow_once');
          if (turn.step || !once || !prompting || request.sessionId !== session.sessionID || signal.aborted) return denied;
          const target = permissionTarget(request, directory);
          if (!target || !Object.hasOwn(tools, target.action)) return denied;
          if (await authorize(turn, target.action, target.resources) !== identity || signal.aborted || !prompting) return denied;
          if (await this.services.recheck(turn, target.action, target.resources, signal) !== identity) return denied;
          const final = permissionTarget(request, directory);
          if (signal.aborted || !prompting || final?.action !== target.action || final.resources[0] !== target.resources[0]) return denied;
          return { outcome: { outcome: 'selected', optionId: once.optionId } };
        } catch { return denied; }
      };
      signal.throwIfAborted();
      const reply = createHash('sha256');
      let hasText = false;
      let hasTool = false;
      let failedTool = false;
      const start: Parameters<typeof openDevinSession>[0] = {
        directory, cliPath, signal, mcpServers: bridge?.mcpServers ?? [], permission,
        invalidated: () => { if (!signal.aborted) this.interrupt(sessionID); },
        update(event) {
          if (!prompting || signal.aborted) return;
          if (event.sessionUpdate === 'agent_message_chunk' && event.content.type === 'text') {
            reply.update(event.content.text);
            if (event.content.text) hasText = true;
          }
          if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') {
            hasTool = true;
            if (event.status === 'failed') failedTool = true;
          }
          output.update(event);
        },
      };
      if (prior) start.sessionID = prior.acp;
      const session = await this.services.open(start);
      try {
        if (!session.sessionID || (prior && prior.acp !== session.sessionID)) throw new DevinFailure('Devin resumed a different session.');
        const prepared = prior ?? { owner, acp: session.sessionID, status: 'prepared', selectors: null, reply: null, messageID: '', calls: [], history: [], ...saveBinding(selected.binding) };
        if (!prior) await storage.set(key, prepared);
        validateContent(content, session.promptCapabilities);
        let readback = session.configOptions;
        const actual = await this.services.confirm(selected.binding, readback, async (id, value) => {
          readback = await session.setOption(id, value);
          return readback;
        }, current);
        if (!confirmDevinSelection(selected.binding, actual).ok) throw new DevinFailure('Devin did not confirm the requested model.');
        signal.throwIfAborted();
        const latest = await this.services.discover(signal);
        if (!revalidateDevinSelection(latest, actual, allow).ok) throw new DevinFailure('The Devin account or catalog changed during setup.');
        const checkOwner = async () => {
          if (await authorize(turn, 'provider.use', ['devin']) !== identity) throw new DevinFailure('The session owner changed.');
          signal.throwIfAborted();
        };
        const confirmation = confirmationID(owner, actual.revision, modelID, messageID);
        const confirmations = [...(prior?.confirmations ?? []), confirmation];
        const record = { owner, acp: session.sessionID, messageID, confirmations, history: turn.history, selectors: saveSelectors(readback), ...saveBinding(actual) };
        await checkOwner();
        await storage.set(key, { ...record, status: 'pending', reply: null, calls: [] });
        try {
          await checkOwner();
          signal.throwIfAborted();
          bridge?.activate();
        } catch (error) {
          await storage.set(key, prepared);
          throw error;
        }
        prompting = true;
        this.prompting.set(sessionID, messageID);
        dispatch();
        const result = await session.prompt(content);
        prompting = false;
        const toolFree = !hasTool && calls.length === 0;
        let status: QueueTerminal = 'complete';
        if (result.stopReason === 'cancelled') status = 'cancelled';
        else if (toolFree && result.stopReason === 'refusal') status = 'refusal';
        else if (toolFree && !hasText && ['end_turn', 'max_tokens'].includes(result.stopReason)) status = 'empty';
        await storage.set(key, { ...record, status, reply: reply.digest('hex'), calls });
        let outcome: QueueTerminal | 'unknown' = status;
        if (result.stopReason === 'refusal') outcome = 'refusal';
        else if (result.stopReason === 'max_turn_requests' || (status === 'complete' && (signal.aborted || !output.toolsFinished()))) outcome = 'unknown';
        const successful = outcome === 'complete' && result.stopReason === 'end_turn' && !signal.aborted
          && calls.every(id => completed.get(id) === true) && !failedTool;
        await this.services.settle?.(turn, { status: outcome, confirmation, successful }, signal);
        output.finish(result.stopReason);
      } finally {
        this.prompting.delete(sessionID);
        prompting = false;
        await session.close();
      }
    } finally { await bridge?.close(); }
  }
}

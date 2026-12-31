import { Model, Plugin, Provider } from '@opencode/plugin';
import { devinCliPath } from '../opencode/devin-policy.js';
import { openDevinSession } from './acp/index.js';
import { loadDevinCatalog, confirmDevinConfig } from './catalog/index.js';
import { createDevinTools } from './tools/index.js';
import { createDevinApprovals } from './tools/approvals.js';
import { DevinFailure, devinInputs, languageModel, matchesDevinModel } from './model.js';
import { DevinRuntime } from './runtime.js';
import { createDevinPicker } from './picker.js';
import { pickerRPC } from './display.js';
import { directQueueSession } from './queue.js';
import { verifyWake } from './wake-receipt.js';
import { checkpoint } from './journal.js';
import { checkLeadQueue } from './watch.js';
import type { LeadHistorySource } from './lead-history.js';
import { guardPrompt, settleBatch, verifyBatch } from './admission.js';

const providerID = Provider.ID.make('devin');
const sdkName = 'openchamber-devin';

export default Plugin.define({
  id: 'openchamber.devin',
  async setup(ctx) {
    const cliPath = devinCliPath();
    const permission: typeof ctx.permission & { assertNotDenied?: typeof ctx.permission.assert } = ctx.permission;
    if (!cliPath || !permission.assertNotDenied) return;
    const { directory, workspaceID, project } = ctx.location;
    const shutdown = new AbortController();
    const active = () => !shutdown.signal.aborted && devinCliPath() === cliPath;
    const catalog = await loadDevinCatalog({ directory, cliPath, signal: shutdown.signal });
    if (!active()) return;
    let stale = false;
    const discover = async (signal: AbortSignal) => {
      if (stale || !active()) throw new DevinFailure('Local Devin is disabled or needs a reload.');
      try {
        const current = await loadDevinCatalog({ directory, cliPath, signal });
        if (current.revision !== catalog.revision) stale = true;
        return current;
      } catch (error) {
        if (!signal.aborted) stale = true;
        throw error;
      }
    };
    const sessions: typeof ctx.session & { devinHistory?: (id: string) => Promise<LeadHistorySource> } = ctx.session;
    const { identity: workerIdentity, ...methods } = createDevinPicker(catalog, {
      async history(id) {
        if (!sessions.devinHistory) throw new DevinFailure('Missing managed history reader.');
        return sessions.devinHistory(id);
      },
      directory, workspaceID, projectID: project.id, active: () => active() && !stale,
      activePrompt: (sessionID): string | undefined => runtime.activePrompt(sessionID),
      provider: () => ctx.provider.get({ providerID }), models: () => ctx.model.list({ types: ['chat'] }),
      session: sessionID => ctx.session.get({ sessionID }), check: permission.assertNotDenied, storage: ctx.storage,
    });
    await ctx.rpc.register(pickerRPC, methods);
    await ctx.session.hook('prompt', guardPrompt({ workspaceID, session: sessionID => ctx.session.get({ sessionID }), storage: ctx.storage }, methods, shutdown.signal));
    const interrupt = (sessionID: string) => runtime.interrupt(sessionID);
    const hostTools = createDevinTools(interrupt);
    const approvals = createDevinApprovals(ctx.permission, interrupt);
    const owner = async ({ sessionID, agent, modelID, users }: { sessionID: string; agent: string; modelID: string; users: { id: string }[] }, signal: AbortSignal) => {
      const session = await ctx.session.get({ sessionID });
      signal.throwIfAborted();
      if (!active() || stale || session.id !== sessionID || session.location.directory !== directory || session.projectID !== project.id
        || session.agent !== agent || !matchesDevinModel(catalog, session.model, modelID)) {
        throw new DevinFailure('The Devin session or model changed.');
      }
      const { queued, wake } = await verifyBatch(ctx.storage, catalog.revision, { sessionID, modelID, agent, users });
      if ((queued || wake) && (!directQueueSession(session) || workspaceID !== undefined)) throw new DevinFailure('The queued session changed.');
      if (queued && !runtime.activePrompt(sessionID)) checkLeadQueue(session, catalog.revision);
      if (wake) {
        await verifyWake(ctx.storage, session, wake, async (child, assignment) => {
          const current = await ctx.session.get({ sessionID: child });
          await workerIdentity(current, signal, [assignment]);
          return current;
        });
        signal.throwIfAborted();
      }
      return workerIdentity(session, signal, users.map(user => user.id));
    };
    const runtime = new DevinRuntime({
      cliPath, directory, catalog, discover, storage: ctx.storage,
      verifyFresh: async turn => {
        const { wake } = await verifyBatch(ctx.storage, catalog.revision, turn, true);
        if (wake) {
          const prior = checkpoint.parse(await ctx.storage.get(`devin-v1/${turn.sessionID}`));
          if (turn.messageID !== wake.batch || prior.messageID !== wake.origin || prior.status !== 'complete') {
            throw new DevinFailure('The Watch input changed.');
          }
        }
      },
      async settle(turn, result, signal) {
        if (turn.messageID.endsWith('_ocw1') && result.successful) {
          await owner(turn, signal);
          await approvals.recheck({ sessionID: turn.sessionID, agent: turn.agent, action: 'provider.use', resources: ['devin'] }, signal);
          signal.throwIfAborted();
        }
        await settleBatch(ctx.storage, catalog.revision, turn, result);
      },
      tools: hostTools.open, open: openDevinSession, confirm: confirmDevinConfig,
      async authorize(turn, action, resources, signal) {
        await approvals.assert({ sessionID: turn.sessionID, agent: turn.agent, action, resources }, signal);
        return owner(turn, signal);
      },
      async recheck(turn, action, resources, signal) {
        const identity = await owner(turn, signal);
        await approvals.recheck({ sessionID: turn.sessionID, agent: turn.agent, action, resources }, signal);
        if (await owner(turn, signal) !== identity) throw new DevinFailure('The session owner changed.');
        return identity;
      },
    });
    await ctx.provider.transform((editor) => {
      if (!active() || stale) return;
      editor.add({
        info: { ...Provider.Info.empty(providerID), name: 'Devin', activation: 'enabled', package: `aisdk:${sdkName}` },
        models: catalog.choices.map((choice) => {
          const model = Model.Info.default(providerID, Model.ID.make(choice.route.modelID));
          return {
            ...model, name: choice.label, package: `aisdk:${sdkName}`, capabilities: { tools: true, input: ['text'], output: ['text'] },
            limit: { context: choice.context ?? model.limit.context, output: choice.output ?? model.limit.output },
          };
        }),
      });
    });
    await ctx.aisdk.hook('sdk', (event) => {
      if (event.package === sdkName) event.sdk = { languageModel: (id: string) => languageModel(id, runtime) };
    }, { providerID });
    await ctx.session.hook('context', (request) => {
      const { model, messages, agent, sessionID, tools } = request;
      if (!matchesDevinModel(catalog, model, model.id)) throw new DevinFailure('Missing exact Devin request.');
      request.options.requestID = runtime.prepare({ sessionID, modelID: model.id, agent, ...devinInputs(messages), tools });
    }, { providerID });
    await ctx.session.hook('model.request', (request) => {
      request.headers['x-openchamber-devin-session'] = request.sessionID;
      request.headers['x-openchamber-devin-kind'] = request.kind;
    }, { providerID });
    await ctx.session.hook('title', (request) => { request.result = 'Devin session'; }, { providerID });
    await ctx.session.hook('retry', (request) => { request.decision = { retry: false }; }, { providerID });
    await ctx.tool.hook('execute.after', hostTools.finish);
    const watch = async () => {
      for await (const event of ctx.event.subscribe({
        types: ['session.execution.interrupted', 'session.deleted', 'session.tool.failed', 'permission.asked', 'permission.replied'],
        signal: shutdown.signal,
      })) {
        if (event.location && event.location.directory !== directory) continue;
        switch (event.type) {
          case 'permission.asked':
            approvals.asked(event.data);
            if (event.data.source) hostTools.asked(event.data.sessionID, event.data.source.id, event.data.id);
            break;
          case 'permission.replied':
            hostTools.replied(event.data.sessionID, event.data.requestID, event.data.reply,
              'openchamberCorrected' in event.data && event.data.openchamberCorrected === true,
              'openchamberGrouped' in event.data && event.data.openchamberGrouped === true);
            break;
          case 'session.tool.failed':
            hostTools.failed(event.data.sessionID, event.data.id);
            break;
          default:
            if (event.location?.directory === directory) runtime.interrupt(event.data.sessionID);
        }
      }
    };
    const dispose = async () => {
      stale = true;
      await runtime.dispose();
      shutdown.abort();
    };
    void watch().catch(dispose);
    return dispose;
  },
});

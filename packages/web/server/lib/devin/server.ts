import { Model, Plugin, Provider } from '@opencode/plugin';
import { devinCliPath } from '../opencode/devin-policy.js';
import { openDevinSession } from './acp/index.js';
import { loadDevinCatalog, confirmDevinConfig } from './catalog/index.js';
import { createDevinTools } from './tools/index.js';
import { createDevinApprovals } from './tools/approvals.js';
import { DevinFailure, devinInputs, languageModel, matchesDevinModel } from './model.js';
import { DevinRuntime } from './runtime.js';

const providerID = Provider.ID.make('devin');
const sdkName = 'openchamber-devin';

export default Plugin.define({
  id: 'openchamber.devin',
  async setup(ctx) {
    const cliPath = devinCliPath();
    if (!cliPath) return;
    const { directory, workspaceID } = ctx.location;
    const shutdown = new AbortController();
    const discover = (signal: AbortSignal) => {
      if (devinCliPath() !== cliPath) throw new DevinFailure('Local Devin is disabled.');
      return loadDevinCatalog({ directory, cliPath, signal });
    };
    const catalog = await discover(shutdown.signal);
    const interrupt = (sessionID: string) => runtime.interrupt(sessionID);
    const hostTools = createDevinTools(interrupt);
    const approvals = createDevinApprovals(ctx.permission, interrupt);
    const owner = async ({ sessionID, agent, modelID }: { sessionID: string; agent: string; modelID: string }, signal: AbortSignal) => {
      const session = await ctx.session.get({ sessionID });
      signal.throwIfAborted();
      if (devinCliPath() !== cliPath || session.id !== sessionID || session.location.directory !== directory
        || session.agent !== agent || !matchesDevinModel(catalog, session.model, modelID)) {
        throw new DevinFailure('The Devin session or model changed.');
      }
      return JSON.stringify([workspaceID, session.projectID, session.parentID]);
    };
    const runtime = new DevinRuntime({
      cliPath, directory, catalog, discover, storage: ctx.storage,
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
    void watch().catch(() => runtime.dispose());
    return async () => { await runtime.dispose(); shutdown.abort(); };
  },
});

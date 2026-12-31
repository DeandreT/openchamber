import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { createAgentToolRuntime } from '../../server/lib/agent-tool/runtime.ts';
import { createOpenChamberControlService } from '../../server/lib/openchamber-control/service.ts';
import { createOpenChamberSessionService } from '../../server/lib/openchamber-sessions/routes.ts';
import { createOpenCodeSessionMetadata, createSessionMetadataStore } from '../../server/lib/openchamber-sessions/session-metadata-store.ts';
import { createDispatchResultsRuntime } from '../../server/lib/dispatch-results/runtime.ts';
import { fixtureLead } from './lead.mjs';

export async function startControl(instanceDir, project) {
  const id = crypto.randomUUID();
  const callers = [];
  const actions = [];
  const app = express();
  const fixtureCalls = fixtureLead(app, express.json);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `http://127.0.0.1:${server.address().port}/fixture/v1`;
  let control;
  let delivery;
  let pools;
  const connect = (origin, headers) => {
    const dependencies = {
      dataDir: instanceDir,
      buildOpenCodeUrl: route => new URL(route, origin).href,
      getOpenCodeAuthHeaders: () => headers,
      readSettingsFromDiskMigrated: async () => ({ projects: [{ id, label: 'Isolated', path: project }] }),
      sanitizeProjects: items => items,
      validateDirectoryPath: async directory => ({ ok: directory === project, directory }),
      isOpenCodeDirectoryTrusted: async directory => directory === project,
      waitForOpenCodeReady: async () => {},
      poolRuntime: { executeAction: (...args) => pools.executeAction(...args), readCaller: async sessionID => {
        if (pools) return pools.readCaller(sessionID);
        callers.push(sessionID);
        return { metadata: {} };
      } },
    };
    const sessionMetadataStore = createSessionMetadataStore({ dataDir: instanceDir, openCode: createOpenCodeSessionMetadata(dependencies) });
    const services = { ...dependencies, sessionMetadataStore, updateSessionMetadata: sessionMetadataStore.updateSessionMetadata,
      persistSessionMetadata: sessionMetadataStore.setSessionMetadata };
    delivery = createDispatchResultsRuntime({ ...dependencies, globalEventHub: {}, quietMs: 250 });
    control = createOpenChamberControlService({ ...services, sessionService: createOpenChamberSessionService(services), dispatchResults: delivery });
  };
  const agentToolRuntime = createAgentToolRuntime({
    crypto, path, instanceDir, fsPromises: fs, getActivePort: () => server.address().port,
    resolveSessionDirectory: sessionID => control.resolveSessionDirectory(sessionID),
    async executeAction(action, input, directory, options) {
      const result = await control.execute(action, input, directory, options);
      actions.push({ action, caller: options.contextSessionId, result });
      return result;
    },
  });
  agentToolRuntime.registerRoutes(app, express);
  return { id, callers, agentToolRuntime, connect, baseURL, fixtureCalls, actions, usePools(runtime) { pools = runtime; },
    submit: (owner, { action, parameters }) => control.execute(action, parameters, project, { contextSessionId: owner }),
    idle: sessionID => delivery.processPayload({ type: 'session.status', properties: { sessionID, status: { type: 'idle' } } }),
    async close() {
      delivery?.stop();
      await delivery?.flush();
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

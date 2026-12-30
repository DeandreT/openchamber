import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { createAgentToolRuntime } from '../../server/lib/agent-tool/runtime.ts';
import { createOpenChamberControlService } from '../../server/lib/openchamber-control/service.ts';

export async function startControl(instanceDir, project) {
  const id = crypto.randomUUID();
  const callers = [];
  const control = createOpenChamberControlService({
    readSettingsFromDiskMigrated: async () => ({ projects: [{ id, label: 'Isolated', path: project }] }),
    sanitizeProjects: items => items,
    poolRuntime: { readCaller: async sessionID => {
      callers.push(sessionID);
      return { metadata: {} };
    } },
  });
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const agentToolRuntime = createAgentToolRuntime({
    crypto, path, instanceDir, fsPromises: fs, getActivePort: () => server.address().port, executeAction: control.execute,
  });
  agentToolRuntime.registerRoutes(app, express);
  return { id, callers, agentToolRuntime, close: () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

export async function submission(request, route, text) {
  const sessionID = route.split('/').at(-1);
  const { data: session } = await request(route);
  const { output } = await request('/api/rpc/openchamber.devin/selected', { input: { version: 1, sessionID } });
  assert.equal(output.selected.modelID, session.model.id);
  const id = `msg_${randomUUID().replaceAll('-', '')}`;
  return { id, text, metadata: { openchamberDevin: {
    version: 1, sessionID, messageID: id, agent: session.agent, modelID: session.model.id, revision: output.revision,
  } } };
}

export async function send(request, route, text) {
  return request(`${route}/prompt`, await submission(request, route, text));
}

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const home = process.env.HOME;
assert.ok(home && process.env.OPENCHAMBER_DATA_DIR === join(home, 'oc') && existsSync(join(home, 'fixture-scenario')));
assert.ok(process.env.OPENCHAMBER_VERIFY_GUARD_LOG);
const { DatabaseSync } = await import('node:sqlite');
function read(owner) {
  const path = join(home, 'oc', 'openchamber.sqlite');
  if (!existsSync(path)) return {};
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const pending = db.prepare('SELECT id FROM watch_deliveries WHERE owner=?').get(owner);
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name='watch_devin_turns_v1'").get();
    const row = table && db.prepare('SELECT body FROM watch_devin_turns_v1 WHERE owner=?').get(owner);
    return { pending, turn: row && JSON.parse(row.body) };
  } finally {
    db.close();
  }
}
const offline = existsSync(join(home, 'offline-watch'));
const send = globalThis.fetch;
const record = row => appendFileSync(join(home, 'wire.jsonl'), JSON.stringify(row) + '\n');
const digest = value => createHash('sha256').update(value).digest('hex');
const header = 'x-openchamber-watch-proof';
const receipts = new Map();
const markers = new Map();
const sensitive = new Set();
function checkPublic(value) {
  if ([...sensitive].some(secret => value.includes(secret)) || value.toLowerCase().includes(header)) record({ leak: true });
}
globalThis.fetch = Object.assign(async (input, init) => {
  const url = new URL(input.url ?? input);
  const method = init?.method ?? input.method ?? 'GET';
  const [, owner, action] = /^\/api\/session\/(ses_[^/]+)(?:\/(prompt|synthetic))?$/.exec(url.pathname) ?? [];
  const headers = new Headers(init?.headers ?? input.headers);
  const checkpoint = offline && owner && !action && method === 'GET' && !headers.has('x-opencode-directory') ? read(owner) : null;
  if (checkpoint?.pending) {
    const { turn, pending } = checkpoint;
    if (turn?.state.phase !== 'batched' || turn.state.batch !== pending.id) record({ invalidCheckpoint: true });
    console.log('wake-transport-offline');
    throw new TypeError('Offline fixture transport');
  }
  const proof = headers.get(header);
  for (const value of [proof, headers.get('authorization')]) if (value) sensitive.add(value);
  if (proof && (!owner || action !== 'synthetic' || method !== 'POST' || url.hostname !== '127.0.0.1' || init?.redirect !== 'error')) record({ leak: true });
  if (owner && action && method === 'POST') {
    const raw = init?.body ?? await input.clone().text();
    const body = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    if (proof || body.metadata?.source === 'openchamber-watch' || body.metadata?.openchamberDevinQueue) {
      const { turn } = read(owner);
      const phase = turn?.state.phase;
      const valid = proof ? digest(proof) === turn?.state.claim.proofDigest && !JSON.stringify([body, turn]).includes(proof) : undefined;
      checkPublic(JSON.stringify([body, turn]));
      const publication = turn?.state.publication;
      const receipt = receipts.get(publication?.inputID);
      const marker = markers.get(owner)?.[publication?.assistantID];
      const confirmed = !!publication && marker?.kind === 'devin' && marker.callId === publication.callId
        && receipt?.status === 'complete' && receipt.bodyDigest === turn.state.claim.bodyDigest
        && receipt.calls.length === 1 && receipt.calls[0] === publication.callId;
      record({ action, owner, id: body.id, phase, valid, publication, confirmed });
    }
  }
  const response = await send(input, init);
  if (offline && url.pathname.endsWith('/leadPin') && existsSync(join(home, 'early-workers')) && !existsSync(join(home, 'finish-lead'))) {
    const result = response.ok && await response.clone().json();
    if (result.output?.status === 'active' && existsSync(join(home, 'worker-two'))) appendFileSync(join(home, 'pin-pending'), '1');
  }
  if (response.ok && ((owner && !action && method === 'GET') || url.pathname.endsWith('/wakeOutcome') || /\/(message|synthetic|prompt)$/.test(url.pathname))) {
    const text = await response.clone().text();
    checkPublic(text);
    const result = text && JSON.parse(text);
    if (owner && !action) markers.set(owner, result.data?.metadata?.openchamber?.leadPublished);
    if (url.pathname.endsWith('/wakeOutcome')) receipts.set(result.output.batch, result.output);
  }
  return response;
}, send);
const { startWebUiServer } = await import('../../server/index.js');
const host = await startWebUiServer({ host: '127.0.0.1', port: 0 });
console.log(`wake-port:${host.httpServer.address().port}`);
const timer = setInterval(() => {
  if (!host.isReady()) return;
  clearInterval(timer);
  console.log(`managed-port:${host.getOpenCodePort()}`);
}, 50);
for await (const chunk of process.stdin) if (chunk.length) break;
await host.stop({ exitProcess: true });

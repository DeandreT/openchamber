import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { fixtureTrust, observeAdmission, until } from './queue-controller.mjs';
import { checkDelivery, devinEntry } from './queue.mjs';

test('Windows queue JSON matches the mounted Build composer without the SDK default variant', () => {
  const modelID = `local-${'b'.repeat(64)}`;
  const revision = 'a'.repeat(64);
  const text = 'Check the draft';
  const body = devinEntry('c:\\Temp\\My Project', text, { modelID, revision, agent: 'build' });
  expect(JSON.parse(JSON.stringify(body))).toEqual({
    directory: 'C:/Temp/My Project', clientKey: expect.stringMatching(/^queued-[a-f0-9-]{36}$/),
    item: { content: text, text, attachments: [], context: [], sendConfig: { providerID: 'devin', modelID, agent: 'build', devinRevision: revision } },
  });
});

test('queue trust requires the exact native fixture directory and refuses unapproved project plugins', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-queue-trust-'));
  try {
    const project = join(home, 'project');
    await mkdir(project);
    const trusted = fixtureTrust(home, project);
    expect(await trusted(project)).toBe(true);
    expect(await trusted(join(home, 'other'))).toBe(false);
    if (process.platform === 'win32') expect(await trusted(project.replaceAll('\\', '/'))).toBe(false);
    await writeFile(join(project, 'opencode.json'), JSON.stringify({ plugin: ['fixture-never-load'] }));
    expect(await fixtureTrust(home, project)(project)).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('the synthetic queue latch leaves a configured ACP prompt active until release', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-queue-'));
  await writeFile(join(home, 'fixture-scenario'), 'representative-queue');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'acp', '--process-model', 'in-process'], {
    cwd: home, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], timeout: 8000,
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home },
  });
  const exit = once(child, 'exit');
  const messages = [];
  createInterface({ input: child.stdout }).on('line', line => messages.push(JSON.parse(line)));
  const send = (id, method, params) => child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  const response = id => until('synthetic response', () => {
    if (child.exitCode !== null) throw Error('Fixture exited before reply');
    return messages.find(message => message.id === id)?.result;
  });
  try {
    send(1, 'session/new', { mcpServers: [] });
    const { sessionId } = await response(1);
    send(2, 'session/set_config_option', { sessionId, configId: 'mode', value: 'ask' });
    await response(2);
    const text = 'queue-hold-edit';
    send(3, 'session/prompt', { sessionId, prompt: [{ text }] });
    await until('ACP latch', async () => (await readFile(join(home, 'calls.txt'), 'utf8')).includes(`queue:${text}`));
    expect(messages.some(row => row.id === 3)).toBe(false);
    await writeFile(join(home, text), '');
    expect(await response(3)).toEqual({ stopReason: 'end_turn' });
    expect(messages.find(row => row.method === 'session/update').params.update.content.text).toBe(`Received ${text}`);
    send(4, 'session/prompt', { sessionId, prompt: [{ text: 'queue-hold-cancel' }] });
    send(5, 'session/cancel', { sessionId });
    child.stdin.end();
    expect((await exit)[0]).toBe(0);
    expect(messages.filter(row => row.id === 4).map(row => row.result.stopReason)).toEqual(['cancelled']);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 12000);

test('lost receipt simulation requires successful acceptance with the same ID and still counts retries', async () => {
  const origin = new URL('http://127.0.0.1:1');
  const url = new URL('/api/session/ses_one/prompt', origin);
  const attempts = [];
  let status = 409;
  const observer = observeAdmission(origin, attempts, async request => Response.json({ data: await request.json() }, { status }));
  observer.loseReceipt('queue-lost');
  const send = () => observer.fetchImpl(new Request(url, { method: 'POST', body: JSON.stringify({ text: 'queue-lost', id: 'msg_unique' }) }));
  expect((await send()).status).toBe(409);
  expect(observer.lost()).toBe(false);
  status = 200;
  await expect(send()).rejects.toThrow('Lost prompt response');
  expect(observer.lost()).toBe(true);
  await expect(send()).rejects.toThrow('offline');
  expect(attempts.map(row => row.body.id)).toEqual(['msg_unique', 'msg_unique', 'msg_unique']);
});

test('the queue proof distinguishes an observed reply from exact-ID terminal confirmation', async () => {
  const intent = { version: 1, sessionID: 'ses_one', agent: 'build', modelID: 'local-test', revision: 'current' };
  const id = 'msg_example';
  const text = 'queue-lost';
  const stamp = { ...intent, messageID: id };
  const attempt = { path: '/api/session/ses_one/prompt', accepted: id, body: { id, text, delivery: 'queue', metadata: { openchamberDevin: stamp, openchamberDevinQueue: true } } };
  const row = { text, itemId: 'queued-one', clientKey: 'client-one', intent };
  let status = 'unknown';
  const request = async path => path.endsWith('/message') ? { data: [
    { id, type: 'user', text, metadata: { openchamberDevinQueue: true, openchamberDevin: { ...stamp, assignmentID: null } } },
    { type: 'assistant', content: [{ text: `Received ${text}` }] },
  ] } : path.endsWith('/confirmed') ? { output: { version: 1, confirmed: { modelID: intent.modelID, label: 'Gemini 4 Neon XHigh' } } }
    : { output: { version: 1, messageID: id, status } };
  await expect(checkDelivery({ request }, [attempt], row)).rejects.toThrow();
  status = 'complete';
  await checkDelivery({ request }, [attempt], row);
  await expect(checkDelivery({ request }, [attempt, attempt], row)).rejects.toThrow();
});

import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { devinLaunch } from './launch.js';
import { connectDevinSession, type SessionOptions } from './session.js';
import { validateContent } from './content.js';

const prompt: ContentBlock[] = [
  { type: 'text', text: 'Hello\n🌱' },
  { type: 'image', data: 'AQI=', mimeType: 'image/png' },
  { type: 'audio', data: 'AwQ=', mimeType: 'audio/wav' },
  { type: 'resource', resource: { uri: 'urn:openchamber:attachment:3', mimeType: 'application/pdf', blob: 'BQY=' } },
];

function fixture(scenario: string, overrides: Partial<SessionOptions> = {}) {
  const script = fileURLToPath(new URL('./agent.fixture.mjs', import.meta.url));
  const directory = process.cwd();
  const { command, env } = devinLaunch(process.execPath, directory);
  const child = spawn(command, [script, scenario], { cwd: directory, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false });
  const controller = new AbortController();
  const chunks: string[] = [];
  let notify!: () => void;
  const first = new Promise<void>((resolve) => { notify = resolve; });
  const session = connectDevinSession(child, {
    directory, signal: controller.signal,
    mcpServers: [{ type: 'http', name: 'fixture', url: 'http://127.0.0.1:1', headers: [{ name: 'Test', value: 'fixture-only' }] }],
    async permission() { return { outcome: { outcome: 'selected', optionId: 'once' } }; },
    update(update) {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        chunks.push(update.content.text);
        notify();
      }
    },
    ...overrides,
  });
  return { controller, child, session, chunks, first };
}

describe('local Devin ACP', () => {
  it.each(['new', 'resume', 'final'])('preserves inputs and streams only the current turn on %s', async (scenario) => {
    const test = fixture(scenario, { sessionID: scenario === 'resume' ? 'fixture' : undefined });
    const session = await test.session;
    try {
      expect(session.sessionID).toBe('fixture');
      expect(session.configOptions.find(option => option.category === 'mode')?.currentValue).toBe('ask');
      expect(session.configOptions[0]?.currentValue).toBe('first');
      expect((await session.setOption('model', 'second'))[0]?.currentValue).toBe('second');
      expect(session.configOptions[0]?.currentValue).toBe('second');
      expect(await session.prompt(prompt)).toEqual({ stopReason: 'end_turn' });
      expect(test.chunks).toEqual([JSON.stringify(prompt)]);
    } finally {
      await session.close();
    }
    expect(test.child.exitCode).toBe(0);
  });

  it.each([
    'missing-mode', 'duplicate-mode', 'setup-no-ask', 'setup-unconfirmed', 'setup-wrong', 'setup-error',
    'setup-partial', 'setup-changed', 'setup-update', 'setup-conflict', 'setup-legacy',
  ])('rejects %s before a prompt or tool can run', async scenario => {
    const permission = vi.fn<SessionOptions['permission']>();
    const test = fixture(scenario, { permission });
    await expect(test.session).rejects.toThrow();
    expect(test.child.exitCode).toBe(0);
    expect(test.chunks).toEqual([]);
    expect(permission).toHaveBeenCalledTimes(0);
  });

  it('denies premature approval without consulting the host and blocks an unsafe mode setter', async () => {
    const permission = vi.fn<SessionOptions['permission']>();
    const test = fixture('setup-permission', { permission });
    const session = await test.session;
    expect(permission).toHaveBeenCalledTimes(0);
    await expect(session.setOption('mode', 'bypass')).rejects.toThrow(/Ask mode/);
    await expect(session.prompt(prompt)).rejects.toThrow(/closed/);
    expect(test.child.exitCode).toBe(0);
  });

  it.each(['late-mode', 'late-model'])('revokes the session on %s after an acknowledged setter', async scenario => {
    let invalidate!: () => void;
    const invalidated = new Promise<void>(resolve => { invalidate = resolve; });
    const test = fixture(scenario, { invalidated: invalidate });
    const session = await test.session;
    await session.setOption('model', 'second');
    await invalidated;
    await expect(session.prompt(prompt)).rejects.toThrow();
    await session.close();
    expect(test.child.exitCode).toBe(0);
    expect(test.chunks).toEqual([]);
  });

  it('cancels an active prompt and revokes grants on a conflicting configuration update', async () => {
    const permission = vi.fn<SessionOptions['permission']>();
    const invalidated = vi.fn();
    const test = fixture('prompt-drift', { permission, invalidated });
    const session = await test.session;
    await expect(session.prompt(prompt)).rejects.toThrow();
    await session.close();
    expect(test.child.exitCode).toBe(23);
    expect(permission).toHaveBeenCalledTimes(0);
    expect(invalidated).toHaveBeenCalledTimes(1);
  });

  it.each(['once', 'invalid'])('checks permission selection %s against the actual request', async (optionId) => {
    const test = fixture('permission', { async permission() { return { outcome: { outcome: 'selected', optionId } }; } });
    const session = await test.session;
    try {
      await session.prompt(prompt);
      expect(test.chunks[1]).toBe(JSON.stringify(optionId === 'once' ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }));
    } finally {
      await session.close();
    }
  });

  it('sends session/cancel on abort during an idle read and waits for exit', async () => {
    const test = fixture('idle');
    const session = await test.session;
    const result = expect(session.prompt(prompt)).rejects.toMatchObject({ name: 'AbortError' });
    await test.first;
    test.controller.abort();
    await result;
    await Promise.all([session.close(), session.cancel()]);
    expect(test.child.exitCode).toBe(23);
  });

  it.each(['ack', 'late'])('only accepts an explicit cancellation reply after Stop: %s', async scenario => {
    const test = fixture(scenario);
    const session = await test.session;
    const result = session.prompt(prompt);
    await test.first;
    test.controller.abort();
    if (scenario === 'ack') await expect(result).resolves.toEqual({ stopReason: 'cancelled' });
    else await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await session.close();
    expect(test.child.exitCode).toBe(23);
  });

  it('bounds shutdown when the agent ignores cancellation without acknowledging it', async () => {
    const test = fixture('silent');
    const session = await test.session;
    const result = expect(session.prompt(prompt)).rejects.toMatchObject({ name: 'AbortError' });
    await test.first;
    test.controller.abort();
    await result;
    await session.close();
    expect(test.child.exitCode ?? test.child.signalCode).not.toBeNull();
  });

  it('stops without waiting on an unanswered permission request', async () => {
    const controller = new AbortController();
    const test = fixture('permission', {
      signal: controller.signal,
      permission() {
        controller.abort();
        return new Promise(() => {});
      },
    });
    const session = await test.session;
    await expect(session.prompt(prompt)).rejects.toMatchObject({ name: 'AbortError' });
    await session.close();
    expect(test.child.exitCode).toBe(23);
  });

  it('aborts while waiting for initialization', async () => {
    const test = fixture('blocked');
    test.controller.abort();
    await expect(test.session).rejects.toMatchObject({ name: 'AbortError' });
    expect([0, 'SIGKILL']).toContain(test.child.exitCode ?? test.child.signalCode);
  });

  it.each(['exit', 'version', 'mode', 'no-http', 'no-load', 'malformed'])('rejects %s and closes the child', async (scenario) => {
    const test = fixture(scenario, { sessionID: scenario === 'no-load' ? 'fixture' : undefined });
    await expect(test.session).rejects.toThrow();
    expect(test.child.exitCode).not.toBeNull();
  });

  it('redacts protocol errors and stops the agent', async () => {
    const test = fixture('error');
    const session = await test.session;
    await expect(session.prompt(prompt)).rejects.toThrow('Devin did not complete the ACP request.');
    expect(test.child.exitCode).not.toBeNull();
  });

  it('rejects missing capabilities, oversized or malformed bytes, links and video', () => {
    for (const block of prompt.slice(1)) expect(() => validateContent([block], {})).toThrow();
    const capabilities = { image: true, embeddedContext: true, _meta: { 'cognition.ai/maxEmbeddedResourceBytes': 1 } };
    expect(() => validateContent(prompt.slice(1, 2), capabilities)).toThrow(/limit/);
    expect(() => validateContent([{ type: 'image', data: 'bad', mimeType: 'image/png' }], capabilities)).toThrow();
    expect(() => validateContent([{ type: 'resource_link', uri: 'file:///video', name: 'clip' }], capabilities)).toThrow();
    expect(() => validateContent([{ type: 'resource', resource: { uri: 'urn:openchamber:attachment:1', mimeType: 'video/mp4', blob: 'AA==' } }], capabilities)).toThrow();
  });

  it('requires a trusted external executable and limits the child environment', () => {
    expect(() => devinLaunch('devin', process.cwd())).toThrow();
    expect(() => devinLaunch(process.execPath, dirname(process.execPath))).toThrow();
    vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', 'fixture');
    try {
      const { env } = devinLaunch(process.execPath, process.cwd());
      expect(env).not.toHaveProperty('OPENCODE_SERVER_PASSWORD');
      expect(env).not.toHaveProperty('OPENCHAMBER_AGENT_TOOL_TOKEN');
      expect(env).not.toHaveProperty('NODE_OPTIONS');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

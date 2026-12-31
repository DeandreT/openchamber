import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenCodeClient } from './opencode-client.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const client = () => createOpenCodeClient({ baseUrl: 'http://opencode.test', headers: { Authorization: 'Bearer test' }, directory: '/repo/app' });

describe('direct managed Watch requests', () => {
  const send = (baseUrl, current = true) => createOpenCodeClient({ baseUrl, managedWatch: { owner: 'ses_1', current: () => current } })
    .session.synthetic({ sessionID: 'ses_1', id: 'msg_fixture_ocw1', text: 'body', delivery: 'steer', resume: true }, { headers: { 'x-openchamber-watch-proof': 'one-shot-fixture' } });
  it('sends once through the built-in fetch and direct dispatcher', async () => {
    const requests = [];
    const server = createServer((req, res) => {
      requests.push([req.method, req.url, Boolean(req.headers['x-openchamber-watch-proof'])]);
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: {} }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await send(`http://127.0.0.1:${server.address().port}`);
      expect(requests).toEqual([['POST', '/api/session/ses_1/synthetic', true]]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
  it('confines the proof to one direct request and disables redirects', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ data: {} }));
    await send('http://127.0.0.1:1234');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:1234/api/session/ses_1/synthetic');
    expect(init.redirect).toBe('error');
    expect(init.dispatcher).toBeDefined();
    expect(new Headers(init.headers).get('x-openchamber-watch-proof')).toBe('one-shot-fixture');
    expect(init.body).not.toContain('one-shot-fixture');
  });
  it('rejects external, proxied and changed targets before fetch', async () => {
    globalThis.fetch = vi.fn();
    await expect(send('http://opencode.test:1234')).rejects.toThrow();
    await expect(send('http://127.0.0.1:1234/proxy')).rejects.toThrow();
    await expect(send('http://127.0.0.1:1234', false)).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('server-owned OpenCode dispatch responses', () => {
  it.each(['prompt', 'command'])('rejects an HTML %s acknowledgement through the real v2 client', async (operation) => {
    globalThis.fetch = vi.fn(async () => new Response('<!doctype html><title>OpenChamber</title>', {
      status: 200, headers: { 'content-type': 'text/html' },
    }));
    const sdk = client();
    const request = operation === 'prompt'
      ? sdk.session.prompt({ sessionID: 'ses_1', text: 'hello' })
      : sdk.session.command({ sessionID: 'ses_1', name: 'review', text: '' });
    const error = await request.catch((failure) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error.cause?.message ?? error.message).toContain('runtime returned HTML instead of an API response');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('keeps a healthy v2 acknowledgement and request authentication intact', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ data: { id: 'msg_accepted' } }));
    await expect(client().session.prompt({ sessionID: 'ses_1', text: 'hello' })).resolves.toEqual({ id: 'msg_accepted' });
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(String(url)).toBe('http://opencode.test/api/session/ses_1/prompt');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test');
    expect(new Headers(init.headers).get('x-opencode-directory')).toBe(encodeURIComponent('/repo/app'));
  });

  it('accepts an explicit undefined abort signal through the real client', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ data: { id: 'ses_1' } }));
    await expect(client().session.get({ sessionID: 'ses_1' }, { signal: undefined })).resolves.toEqual({ id: 'ses_1' });
    expect(globalThis.fetch.mock.calls[0][1].signal).toBeUndefined();
  });

  it('serializes unchecked metadata values through the real client', async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 }));
    await client().session.update({ sessionID: 'ses_1', metadata: { retained: new Map([['key', 'value']]) } });
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(String(url)).toBe('http://opencode.test/api/session/ses_1');
    expect(JSON.parse(init.body)).toEqual({ metadata: { retained: {} } });
  });

  it('surfaces a 403 opencode_trust_required response as a paused-directory error', async () => {
    globalThis.fetch = vi.fn(async () => Response.json(
      { code: 'opencode_trust_required', directory: '/repo/untrusted', error: 'OpenCode is paused' },
      { status: 403 },
    ));
    const error = await client().plugin.list().catch((failure) => failure);
    const refusal = error?.cause ?? error;
    expect(refusal).toMatchObject({
      statusCode: 403,
      code: 'opencode_trust_required',
      directory: '/repo/untrusted',
      message: 'OpenCode is paused for /repo/untrusted: its configuration runs plugins or commands the user has not trusted. Ask the user to open the folder in OpenChamber and trust it.',
    });
  });
});

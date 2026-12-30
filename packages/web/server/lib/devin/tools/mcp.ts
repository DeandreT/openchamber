import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';
import { isString } from '../../shared/guards.js';

const id = z.union([z.string().min(1).max(256), z.int()]);
const request = z.object({ jsonrpc: z.literal('2.0'), id: id.optional(), method: z.string(), params: z.unknown().optional() });
const initialize = z.object({ protocolVersion: z.string() });
const latestVersion = '2025-11-25';
const versions = [latestVersion, '2025-06-18', '2025-03-26'];
const maxBytes = 2 * 1024 * 1024;

const call = z.strictObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}), _meta: z.unknown().optional() });
export type RequestID = z.infer<typeof id>;
export type ToolCall = z.infer<typeof call>;
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
interface Handlers {
  list: () => readonly { name: string; description: string; inputSchema: unknown }[];
  call: (id: RequestID, params: ToolCall) => Promise<ToolResult>;
  cancel: (id: RequestID) => void;
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > maxBytes) throw new Error('Invalid MCP body');
    chunks.push(chunk);
  }
  return request.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

type Reply = { error: { code: number; message: string } } | { result: ToolResult | { tools: ReturnType<Handlers['list']> } | {
  protocolVersion: string;
  capabilities: { tools: Record<string, never> };
  serverInfo: { name: string; version: string };
} | Record<string, never> };

export async function listen(handlers: Handlers) {
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  let authority = '';
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (!authority || req.headers.host !== authority || req.url !== '/mcp' || req.headers.origin !== undefined
      || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
      res.writeHead(415).end();
      return;
    }
    try {
      const { method, id: requestID, params } = await body(req);
      if (requestID === undefined) {
        if (method === 'notifications/cancelled') handlers.cancel(z.object({ requestId: id }).parse(params).requestId);
        res.writeHead(202).end();
        return;
      }
      const reply = (payload: Reply) => res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: requestID, ...payload }));
      if (method === 'initialize') {
        const { protocolVersion } = initialize.parse(params);
        reply({ result: {
          protocolVersion: versions.includes(protocolVersion) ? protocolVersion : latestVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'openchamber', version: '1.0.0' },
        } });
      } else if (method === 'ping') reply({ result: {} });
      else if (method === 'tools/list') reply({ result: { tools: handlers.list() } });
      else if (method === 'tools/call') {
        const parsed = call.safeParse(params);
        if (parsed.success) reply({ result: await handlers.call(requestID, parsed.data) });
        else reply({ error: { code: -32602, message: 'Invalid tool request' } });
      }
      else reply({ error: { code: -32601, message: 'Method not found' } });
    } catch {
      res.writeHead(400).end();
    }
  });
  server.maxConnections = 32;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || isString(address)) {
    server.close();
    throw new Error('Could not open the local tool channel');
  }
  authority = `127.0.0.1:${address.port}`;
  return {
    descriptor: {
      type: 'http' as const, name: 'openchamber', url: `http://${authority}/mcp`,
      headers: [{ name: 'Authorization', value: authorization }],
    },
    close: () => new Promise<void>(resolve => {
      authority = '';
      const force = setTimeout(() => server.closeAllConnections(), 250);
      server.close(() => {
        clearTimeout(force);
        resolve();
      });
    }),
  };
}

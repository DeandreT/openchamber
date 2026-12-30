import type { ChildProcessByStdio } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type ContentBlock, type LoadSessionResponse, type McpServer, type NewSessionResponse, type PromptCapabilities, type PromptResponse,
  type RequestPermissionRequest, type RequestPermissionResponse, type SessionConfigOption, type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { validateContent } from './content.js';
import { SessionConfiguration } from './configuration.js';

export interface SessionOptions {
  directory: string;
  sessionID?: string | undefined;
  mcpServers: McpServer[];
  signal: AbortSignal;
  permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  update(update: SessionUpdate): void;
  invalidated?(): void;
}

export interface DevinSession {
  sessionID: string;
  configOptions: SessionConfigOption[];
  promptCapabilities: PromptCapabilities;
  setOption(id: string, value: string): Promise<SessionConfigOption[]>;
  prompt(content: ContentBlock[]): Promise<PromptResponse>;
  close(): Promise<void>;
  cancel(): Promise<void>;
}

const session = methods.agent.session;
const id = z.string().min(1).refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));
const openedSession = z.object({ sessionId: id.optional() });
const stopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

function localServer(server: McpServer) {
  if (!('type' in server) || server.type !== 'http') return false;
  const url = URL.parse(server.url);
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password;
}

async function permission(options: SessionOptions, request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
  const denied: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
  try {
    const { outcome } = await options.permission(request);
    if (outcome.outcome !== 'selected' || options.signal.aborted) return denied;
    const matching = request.options.filter((option) => option.optionId === outcome.optionId);
    if (matching.length !== 1 || !matching[0] || !['allow_once', 'reject_once'].includes(matching[0].kind)) return denied;
    return { outcome };
  } catch {
    return denied;
  }
}

function setupDeadline() {
  return { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true };
}

export async function connectDevinSession(child: ChildProcessByStdio<Writable, Readable, null>, options: SessionOptions): Promise<DevinSession> {
  let sessionID = options.sessionID;
  let prompting = false;
  let promptReply: Promise<PromptResponse> | undefined;
  let configuring = false;
  let stopped: Promise<void> | undefined;
  let fault: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('close', () => resolve());
  });
  // SAFETY: an unencoded child stdout emits Buffer chunks. Node's BYOB reader declarations differ from DOM's.
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(Writable.toWeb(child.stdin), input);
  const app = client();
  const configuration = new SessionConfiguration();
  app.onRequest(methods.client.session.requestPermission, async ({ params }): Promise<RequestPermissionResponse> => {
    const denied: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
    if (!prompting || stopped || params.sessionId !== sessionID) return denied;
    const reply = await permission(options, params);
    return prompting && !stopped ? reply : denied;
  });
  app.onNotification(methods.client.session.update, ({ params }) => {
    if (stopped || (sessionID && params.sessionId !== sessionID)) return;
    const update = params.update;
    try {
      if (update.sessionUpdate === 'current_mode_update') return configuration.modeUpdate(update.currentModeId);
      if (update.sessionUpdate === 'config_option_update') return configuration.update(update.configOptions);
      if (prompting) options.update(update);
    } catch {
      fail();
      options.invalidated?.();
    }
  });
  const connection = app.connect(stream);
  const agent = connection.agent;
  function fail() {
    if (stopped) return;
    fault = new Error('The local Devin session failed. Check the CLI and session settings.');
    void close();
  }
  async function shutdown() {
    options.signal.removeEventListener('abort', abort);
    const force = setTimeout(() => {
      connection.close();
      child.kill('SIGKILL');
    }, 500);
    try {
      if (prompting && sessionID && !connection.signal.aborted) {
        await agent.notify(session.cancel, { sessionId: sessionID }).catch(() => undefined);
        await promptReply?.catch(() => undefined);
      }
      connection.close();
      child.stdin.end();
      await exited;
    } finally {
      clearTimeout(force);
      child.stdin.destroy();
      child.stdout.destroy();
    }
  }
  function close() {
    stopped ??= Promise.resolve().then(shutdown);
    return stopped;
  }
  function abort() {
    void close();
  }
  function check() {
    if (options.signal.aborted) throw new DOMException('Devin stopped.', 'AbortError');
    if (fault) throw fault;
    if (stopped || connection.signal.aborted) throw new Error('The local Devin session closed.');
  }
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  options.signal.addEventListener('abort', abort, { once: true });
  void connection.closed.then(close);
  void exited.then(() => {
    if (!stopped) {
      const drain = setTimeout(close, 1_000);
      void connection.closed.then(() => clearTimeout(drain));
    }
  });
  async function request<T>(operation: Promise<T>, confirmedCancellation?: (response: T) => boolean): Promise<T> {
    try {
      const response = await operation;
      if (fault || (options.signal.aborted && !confirmedCancellation?.(response))) check();
      return response;
    } catch {
      await close();
      if (options.signal.aborted || fault) check();
      throw new Error('Devin did not complete the ACP request.');
    }
  }
  try {
    check();
    const init = await request(agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
    }, setupDeadline()));
    if (init?.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported Devin ACP version.');
    const capabilities = init.agentCapabilities;
    const { mcpServers, directory: cwd } = options;
    if (mcpServers.length && (capabilities?.mcpCapabilities?.http !== true || !mcpServers.every(localServer))) {
      throw new Error('Devin requires local HTTP MCP support for these tools.');
    }
    const promptCapabilities = capabilities?.promptCapabilities ?? {};
    check();
    const params = { cwd, mcpServers };
    if (sessionID !== undefined && (!id.safeParse(sessionID).success || capabilities?.loadSession !== true)) {
      throw new Error('Devin cannot reload this session.');
    }
    const opened = sessionID !== undefined
      ? await request<LoadSessionResponse>(agent.request(session.load, { ...params, sessionId: sessionID }, setupDeadline()))
      : await request<NewSessionResponse>(agent.request(session.new, params, setupDeadline()));
    const validated = openedSession.safeParse(opened);
    if (!validated.success) throw new Error('Invalid Devin session response.');
    if (sessionID && validated.data.sessionId && sessionID !== validated.data.sessionId) throw new Error('Devin returned a different session.');
    sessionID ??= validated.data.sessionId;
    if (!sessionID) throw new Error('Missing Devin session ID.');
    const sessionId = sessionID;
    let configOptions = opened.configOptions ?? [];
    const transition = configuration.open(opened);
    function idle() {
      check();
      if (prompting || configuring) throw new Error('The Devin session is busy.');
    }
    async function setOption(configId: string, value: string) {
      idle();
      configuring = true;
      try {
        configuration.begin(configId, value);
        const result = await request(agent.request(session.setConfigOption, { sessionId, configId, value }, setupDeadline()));
        configuration.acknowledge(result);
        configOptions = result.configOptions;
        return configOptions;
      } catch (error) {
        await close();
        throw error;
      } finally {
        configuring = false;
      }
    }
    if (transition) await setOption(transition, 'ask');
    check();
    return {
      sessionID,
      get configOptions() { return configOptions; },
      promptCapabilities,
      setOption,
      async prompt(prompt) {
        idle();
        validateContent(prompt, promptCapabilities);
        prompting = true;
        try {
          promptReply = agent.request(session.prompt, { sessionId, prompt });
          const result = await request(promptReply, response => response?.stopReason === 'cancelled');
          if (!stopReasons.has(result?.stopReason)) throw new Error('Invalid Devin prompt response.');
          return result;
        } finally {
          promptReply = undefined;
          prompting = false;
        }
      },
      close,
      cancel: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

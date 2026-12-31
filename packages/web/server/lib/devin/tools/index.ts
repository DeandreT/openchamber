import { randomUUID } from 'node:crypto';
import type { ToolHooks } from '@opencode/plugin/promise/tool';
import { z } from 'zod';
import { INTERIM_NOTE_TOOL } from '../../agent-tool/interim-note.js';
import { ACTIONS_BY_TOOL, resolveAgentToolAction } from '../../openchamber-control/actions.js';
import { isRecord, isString } from '../../shared/guards.js';
import { listen, type RequestID, type ToolCall, type ToolResult } from './mcp.js';

interface DevinToolOptions {
  sessionID: string;
  agent: string;
  tools: Record<string, { description: string; input: unknown }>;
  signal: AbortSignal;
  current: () => Promise<boolean>;
  completed?: (id: string, success: boolean) => void;
  emit: (call: { toolCallId: string; toolName: string; input: string }) => void;
}

const controlSchema = z.strictObject({ action: z.string().optional(), parameters: z.record(z.string(), z.unknown()).optional() });
const actions = z.array(z.string());
const reserved = ['sessionID', 'messageID', 'callID', 'contextDirectory', 'contextSessionId', 'poolFence', 'secretRunAuthorized'];
const failure = (text: string): ToolResult => ({ isError: true, content: [{ type: 'text', text }] });

interface OfferedTool {
  name: string;
  description: string;
  inputSchema: unknown;
  accepts: (input: ToolCall['arguments']) => boolean;
}

function offeredTools(tools: DevinToolOptions['tools']) {
  const offered = new Map<string, OfferedTool>();
  for (const [name, { description, input }] of Object.entries(tools)) {
    if (!isRecord(input) || input.type !== 'object') continue;
    const definition = { name, description, inputSchema: structuredClone(input) };
    if (name === 'read' || name === INTERIM_NOTE_TOOL) {
      offered.set(name, { ...definition, accepts: args => !reserved.some(key => Object.hasOwn(args, key)) });
      continue;
    }
    if (!Object.hasOwn(ACTIONS_BY_TOOL, name) || !isRecord(input.properties)) continue;
    const known = ACTIONS_BY_TOOL[name];
    if (!known?.length) continue;
    const action = input.properties.action;
    const allowed = actions.safeParse(isRecord(action) ? action.enum : undefined).data;
    if (!allowed && (known.length !== 1 || (isRecord(action) && Object.hasOwn(action, 'enum')))) continue;
    offered.set(name, {
      ...definition,
      inputSchema: { ...definition.inputSchema, additionalProperties: false },
      accepts(args) {
        const parsed = controlSchema.safeParse(args);
        if (!parsed.success || reserved.some(key => Object.hasOwn(parsed.data.parameters ?? {}, key))) return false;
        const selected = parsed.data.action ?? (known.length === 1 ? known[0] : undefined);
        if (!selected || (allowed && !allowed.includes(selected))) return false;
        const resolved = resolveAgentToolAction(selected, name);
        return resolved.action !== undefined && (!allowed || allowed.includes(resolved.action));
      },
    });
  }
  return offered;
}

type Finished = ToolHooks['execute.after'];
interface PendingTool {
  sessionID: string;
  agent: string;
  name: string;
  requests: Set<string>;
  decline: () => void;
  settle: (answer: ToolResult) => void;
}

export function createDevinTools(interrupt: (sessionID: string) => void) {
  const pending = new Map<string, PendingTool>();
  const sessions = new Set<string>();
  return {
    open: (options: DevinToolOptions) => openLease(pending, sessions, interrupt, options),
    finish(event: Finished) {
      const call = pending.get(event.id);
      if (call && call.sessionID === event.sessionID && call.agent === event.agent && call.name === event.tool && event.messageID) {
        call.settle(result(event));
      }
    },
    asked(sessionID: string, callID: string, requestID: string) {
      const call = pending.get(callID);
      if (call?.sessionID === sessionID) call.requests.add(requestID);
    },
    replied(sessionID: string, requestID: string, decision: 'once' | 'always' | 'reject', corrected: boolean, grouped = false) {
      for (const call of pending.values()) {
        if (call.sessionID !== sessionID || !call.requests.delete(requestID)) continue;
        if (decision !== 'reject') return;
        if (!corrected) call.decline();
        else if (grouped) call.settle(failure('The host cancelled this related request.'));
        return;
      }
    },
    failed(sessionID: string, callID: string) {
      const call = pending.get(callID);
      if (call?.sessionID === sessionID) call.settle(failure('The host tool failed or was interrupted. Do not repeat the action.'));
    },
  };
}

export type OpenDevinTools = ReturnType<typeof createDevinTools>['open'];

function result(event: Finished): ToolResult {
  if (event.status === 'error') return failure(event.error.message);
  const { content, metadata } = event.result;
  const card = metadata?.openchamber;
  const isError = isRecord(card) && card.ok === false;
  if (isString(content)) return { content: [{ type: 'text', text: content }], isError };
  if (!content || content.some(item => item.type !== 'text')) return failure('This tool result needs a native OpenChamber preview. Do not repeat the action.');
  return { content: content.filter(item => item.type === 'text'), isError };
}

async function openLease(pending: Map<string, PendingTool>, sessions: Set<string>, interrupt: (sessionID: string) => void,
  { sessionID, agent, signal, tools, current, emit, completed }: DevinToolOptions) {
  signal.throwIfAborted();
  if (!sessionID || !agent || sessions.has(sessionID)) throw new Error('Missing or busy OpenCode tool session');
  const offered = offeredTools(tools);
  const seen = new Set<RequestID>();
  const waiting = new Map<RequestID, () => void>();
  let active = false;
  let closed: Promise<void> | undefined;
  const decline = () => {
    if (!active) return;
    active = false;
    for (const call of pending.values()) {
      if (call.sessionID === sessionID) call.settle(failure('The host denied this turn. Do not repeat the action.'));
    }
    void close();
    interrupt(sessionID);
  };
  sessions.add(sessionID);
  const channel = await listen({
    list: () => Array.from(offered.values(), ({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    cancel: id => waiting.get(id)?.(),
    async call(id, params) {
      const tool = offered.get(params.name);
      if (!active || signal.aborted || !tool || !tool.accepts(params.arguments)) {
        return failure('Tool or arguments unavailable for this turn. Use the listed action and parameters.');
      }
      if (seen.has(id) || seen.size >= 4096 || waiting.size >= 16) return failure('Duplicate or excessive tool request.');
      seen.add(id);
      const toolCallId = `devin_${randomUUID()}`;
      return new Promise<ToolResult>(resolve => {
        const settle = (answer: ToolResult) => {
          clearTimeout(timeout);
          pending.delete(toolCallId);
          waiting.delete(id);
          completed?.(toolCallId, !answer.isError);
          resolve(answer);
        };
        let dispatched = false;
        const cancel = () => {
          const stopped = failure('Stopped waiting for the host. The action may have run. Do not repeat it.');
          if (!dispatched) return settle(stopped);
          clearTimeout(timeout);
          completed?.(toolCallId, false);
          resolve(stopped);
        };
        const timeout = setTimeout(cancel, 30 * 60_000);
        waiting.set(id, cancel);
        pending.set(toolCallId, { sessionID, agent, name: tool.name, requests: new Set(), decline, settle });
        void Promise.resolve().then(current).then(valid => {
          if (!waiting.has(id)) return;
          if (!valid || !active || signal.aborted) {
            settle(failure('The host session changed.'));
            return;
          }
          emit({ toolCallId, toolName: tool.name, input: JSON.stringify(params.arguments) });
          dispatched = true;
        }).catch(cancel);
      });
    },
  }).catch(error => {
    sessions.delete(sessionID);
    throw error;
  });
  const close = () => {
    if (closed) return closed;
    active = false;
    signal.removeEventListener('abort', close);
    sessions.delete(sessionID);
    for (const cancel of waiting.values()) cancel();
    for (const [id, call] of pending) {
      if (call.sessionID === sessionID) pending.delete(id);
    }
    closed = channel.close();
    return closed;
  };
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return {
    mcpServers: [channel.descriptor],
    activate() {
      if (closed) throw new Error('Tool channel closed');
      active = true;
    },
    close,
  };
}

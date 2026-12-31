import { randomUUID } from 'node:crypto';
import type { ContentBlock, SessionUpdate, PromptResponse } from '@agentclientprotocol/sdk';
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3StreamPart } from '@ai-sdk/provider';
import type { DevinCatalog } from '@openchamber/sdk/devin';
import { DevinFailure } from './context.js';
import type { DevinRuntime } from './runtime.js';

export { DevinFailure, devinInputs } from './context.js';

type HostModel = { providerID: string; id: string; variant?: string | undefined };

export function matchesDevinModel(catalog: DevinCatalog, model: HostModel | undefined, modelID: string) {
  return model?.providerID === 'devin' && model.id === modelID && (model.variant === undefined || model.variant === 'default')
    && catalog.choices.some(({ route }) => route.providerID === 'devin' && route.modelID === modelID && route.variant === undefined);
}

function attachment(part: Extract<LanguageModelV3Prompt[number], { role: 'user' }>['content'][number], index: number): ContentBlock {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.data instanceof URL) throw new DevinFailure('Devin needs attachment bytes.');
  const data = part.data instanceof Uint8Array ? Buffer.from(part.data).toString('base64') : part.data;
  const mimeType = part.mediaType;
  if (mimeType.startsWith('image/')) return { type: 'image', mimeType, data };
  if (mimeType.startsWith('audio/')) return { type: 'audio', mimeType, data };
  if (mimeType === 'application/pdf') {
    return { type: 'resource', resource: { uri: `urn:openchamber:attachment:${index}`, mimeType, blob: data } };
  }
  throw new DevinFailure('Unsupported Devin attachment.');
}

export function devinPrompt(prompt: LanguageModelV3Prompt, resume: boolean, split: number, instructions = new Set<number>(), omit = new Set<number>()): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const [index, message] of prompt.entries()) {
    if (omit.has(index)) continue;
    if (message.role === 'system') {
      blocks.push({ type: 'text', text: `OpenChamber instructions:\n${message.content}` });
    } else if (instructions.has(index)) {
      for (const part of message.content) {
        if (part.type !== 'text') throw new DevinFailure('Invalid Devin instruction.');
        blocks.push({ type: 'text', text: part.text });
      }
    } else if (index < split) {
      if (resume) continue;
      const text = message.content.map((part) => {
        if (part.type === 'file') throw new DevinFailure('Devin cannot transfer prior attachments.');
        if (part.type === 'text') return part.text;
        if (part.type === 'tool-call' || part.type === 'tool-result') return `[${part.toolName} ${part.type}]`;
        return '';
      }).join('\n');
      if (text) blocks.push({ type: 'text', text: `Conversation history, for context only (${message.role}):\n${text}` });
    } else if (message.role === 'user') {
      for (const part of message.content) blocks.push(attachment(part, blocks.length));
    } else {
      throw new DevinFailure('Unexpected Devin continuation.');
    }
  }
  return blocks;
}

type Emit = (part: LanguageModelV3StreamPart) => void;

export function projectUpdates(emit: Emit) {
  const calls = new Map<string, { id: string; name: string; done: boolean }>();
  let fragment: { type: 'text' | 'reasoning'; id: string } | undefined;
  function flush() {
    if (fragment) emit({ type: `${fragment.type}-end`, id: fragment.id });
    fragment = undefined;
  }
  const toolsFinished = () => [...calls.values()].every(call => call.done);
  return {
    host(call: { toolCallId: string; toolName: string; input: string }) {
      flush();
      emit({ type: 'tool-call', ...call });
    },
    update(event: SessionUpdate) {
      if (event.sessionUpdate === 'agent_message_chunk' || event.sessionUpdate === 'agent_thought_chunk') {
        const type = event.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
        if (event.content.type !== 'text') throw new DevinFailure('Unsupported Devin output.');
        if (fragment?.type !== type) {
          flush();
          fragment = { type, id: randomUUID() };
          emit({ type: `${type}-start`, id: fragment.id });
        }
        emit({ type: `${type}-delta`, id: fragment.id, delta: event.content.text });
      } else if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') {
        flush();
        let call = calls.get(event.toolCallId);
        if (!call) {
          call = { id: randomUUID(), name: `devin_${event.kind ?? 'tool'}`, done: false };
          calls.set(event.toolCallId, call);
          emit({ type: 'tool-call', toolCallId: call.id, toolName: call.name, providerExecuted: true, input: '{}' });
        }
        if (!call.done && (event.status === 'completed' || event.status === 'failed')) {
          call.done = true;
          emit({ type: 'tool-result', toolCallId: call.id, toolName: call.name, result: event.status, isError: event.status === 'failed' });
        }
      }
    },
    toolsFinished,
    finish(raw: PromptResponse['stopReason']) {
      flush();
      if (!toolsFinished()) throw new DevinFailure('A Devin tool did not finish.');
      const unified = raw === 'end_turn' ? 'stop' : raw === 'max_tokens' ? 'length' : raw === 'refusal' ? 'content-filter' : 'error';
      if (unified === 'error') throw new DevinFailure('Devin stopped before completing the turn.');
      emit({ type: 'finish', finishReason: { unified, raw: raw === 'end_turn' || raw === 'max_tokens' ? `openchamber-devin:${raw}` : raw }, usage: {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      } });
    },
  };
}

export function languageModel(modelId: string, runtime: DevinRuntime): LanguageModelV3 {
  return {
    specificationVersion: 'v3', provider: 'devin', modelId, supportedUrls: {},
    async doGenerate() { throw new DevinFailure('Devin requires a primary session stream.'); },
    async doStream(options: LanguageModelV3CallOptions) {
      if (!options.abortSignal) throw new DevinFailure('Devin requires managed cancellation.');
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, options.abortSignal]);
      let done: Promise<void>;
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(stream) {
          const output = projectUpdates((part) => { signal.throwIfAborted(); stream.enqueue(part); });
          done = runtime.execute(modelId, options, output, signal).then(() => stream.close()).catch((error) => {
            stream.error(error instanceof DevinFailure ? error : new DevinFailure('Devin could not complete the request.'));
          });
        },
        cancel() { controller.abort(); return done; },
      }) };
    },
  };
}

import { DEFAULT_MAX_MESSAGE_BYTES, type ContentBlock, type PromptCapabilities } from '@agentclientprotocol/sdk';
import { z } from 'zod';

const supportedSize = z.number().int().nonnegative();

function base64Bytes(data: string) {
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) throw new Error('Invalid Devin attachment data.');
  return bytes.length;
}

function attachmentBytes(block: Exclude<ContentBlock, { type: 'text' }>, capabilities: PromptCapabilities) {
  if (block.type === 'image' && capabilities.image === true && /^image\/[\w.+-]+$/i.test(block.mimeType)) {
    return base64Bytes(block.data);
  }
  if (block.type === 'audio' && capabilities.audio === true && /^audio\/[\w.+-]+$/i.test(block.mimeType)) {
    return base64Bytes(block.data);
  }
  if (block.type === 'resource' && capabilities.embeddedContext === true) {
    const resource = block.resource;
    if (!resource.uri.startsWith('urn:openchamber:attachment:') || !resource.mimeType || /^(video|image|audio)\//i.test(resource.mimeType)) {
      throw new Error('Devin cannot send this file as embedded context.');
    }
    return 'blob' in resource ? base64Bytes(resource.blob) : Buffer.byteLength(resource.text);
  }
  throw new Error('This Devin session does not support the attachment.');
}

export function validateContent(prompt: ContentBlock[], capabilities: PromptCapabilities) {
  if (!prompt.length || Buffer.byteLength(JSON.stringify(prompt)) > DEFAULT_MAX_MESSAGE_BYTES) {
    throw new Error('The Devin prompt is empty or too large.');
  }
  const limit = capabilities._meta?.['cognition.ai/maxEmbeddedResourceBytes'];
  for (const block of prompt) {
    if (block.type === 'text') continue;
    const bytes = attachmentBytes(block, capabilities);
    if (limit !== undefined && (!supportedSize.safeParse(limit).success || bytes > Number(limit))) {
      throw new Error('The attachment exceeds the Devin session limit.');
    }
  }
}

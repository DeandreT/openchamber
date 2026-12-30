import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest, ToolCallUpdate } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { permissionTarget } from './permissions.js';

function request(input: Omit<ToolCallUpdate, 'toolCallId'>): RequestPermissionRequest {
  return {
    sessionId: 'fixture', toolCall: { toolCallId: 'call', ...input },
    options: [{ kind: 'allow_once', name: 'Once', optionId: 'once' }],
  };
}

describe('Devin permission targets', () => {
  let base: string;
  let project: string;
  let file: string;
  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'devin-policy-')));
    project = path.join(base, 'project');
    mkdirSync(path.join(project, 'private'), { recursive: true });
    file = path.join(project, 'private', 'secret.txt');
    writeFileSync(file, 'fixture');
    writeFileSync(path.join(project, 'public.txt'), 'fixture');
    writeFileSync(path.join(base, 'outside.txt'), 'fixture');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it.each(['read', 'edit'] as const)('maps absolute and relative %s to the same exact host deny resource', (kind) => {
    const denied = 'private/secret.txt';
    for (const name of [file, denied, `./${denied}`, file.replaceAll('\\', '/')]) {
      const target = permissionTarget(request({ kind, rawInput: { path: name }, locations: [{ path: file }] }), project);
      expect(target).toEqual({ action: kind, resources: [denied] });
    }
    expect(permissionTarget(request({ kind, rawInput: { path: 'public.txt' } }), project))
      .toEqual({ action: kind, resources: ['public.txt'] });
  });

  it('requires one unambiguous file even when locations or diffs are supplied', () => {
    const read = { kind: 'read', rawInput: { path: 'public.txt' } } as const;
    expect(permissionTarget(request({ ...read, locations: [{ path: file }] }), project)).toBeUndefined();
    expect(permissionTarget(request({ ...read, name: 'shell' }), project)).toBeUndefined();
    expect(permissionTarget(request({ ...read, rawInput: { path: 'public.txt', other: file } }), project)).toBeUndefined();
    expect(permissionTarget(request({ ...read, kind: 'edit', content: [{ type: 'diff', path: file, newText: 'changed' }] }), project)).toBeUndefined();
    expect(permissionTarget(request({ kind: 'read', locations: [{ path: file }] }), project)).toBeUndefined();
  });

  it('refuses missing, external, machine-qualified and ambiguous paths', () => {
    for (const name of [
      '', '.', 'private', 'missing.txt', '../outside.txt', path.join(base, 'outside.txt'), 'private/../public.txt',
      ' public.txt', 'public.txt ', 'public.txt/.', 'public.txt\0', 'public.txt:other', '~/public.txt', 'local:/public.txt',
      '//server/share/file', '\\\\server\\share\\file', 'C:public.txt', 'file:///public.txt',
    ]) {
      expect(permissionTarget(request({ kind: 'read', rawInput: { path: name } }), project)).toBeUndefined();
    }
    expect(permissionTarget(request({ kind: 'read', rawInput: { path: file } }), '.')).toBeUndefined();
  });

  it('refuses aliases and checks again after a directory is replaced during approval', () => {
    const read = request({ kind: 'read', rawInput: { path: file } });
    expect(permissionTarget(read, project)).toBeDefined();
    const outside = path.join(base, 'external');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'fixture');
    const folder = path.dirname(file);
    rmSync(folder, { recursive: true });
    symlinkSync(outside, folder, 'junction');
    expect(permissionTarget(read, project)).toBeUndefined();
    linkSync(path.join(base, 'outside.txt'), path.join(project, 'alias.txt'));
    expect(permissionTarget(request({ kind: 'edit', rawInput: { path: 'alias.txt' } }), project)).toBeUndefined();
  });

  it('does not grant raw commands or requests whose redirects cannot be checked', () => {
    expect(permissionTarget(request({ kind: 'execute', rawInput: { command: 'echo first && echo second' } }), project)).toBeUndefined();
    expect(permissionTarget(request({ kind: 'execute', rawInput: { command: 'echo first' } }), project)).toBeUndefined();
    expect(permissionTarget(request({ kind: 'fetch', rawInput: { url: 'https://example.invalid/' } }), project)).toBeUndefined();
    expect(permissionTarget(request({ kind: 'delete', rawInput: { path: file } }), project)).toBeUndefined();
  });
});

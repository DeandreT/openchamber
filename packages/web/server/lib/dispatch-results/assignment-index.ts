import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readOwnedAssignment } from '../openchamber-sessions/owned-workers.js';

export async function stamp(target: string, kind: 'directory' | 'file') {
  const info = await lstat(target, { bigint: true });
  if (!(kind === 'directory' ? info.isDirectory() : info.isFile())) throw new Error('Unexpected dispatch storage type');
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
}

export function createAssignmentIndex(directory: string, remember: (owner: string) => void) {
  const root = path.join(directory, 'devin-owned-v1');
  const validated = new Map<string, string>();
  let scan: { version: string; ids: string[]; offset: number } | undefined;
  let pending: Promise<string | null> | undefined;

  async function advance() {
    const version = await stamp(root, 'directory');
    if (scan?.version !== version) {
      const files = await readdir(root, { withFileTypes: true });
      const ids: string[] = [];
      for (const file of files) {
        const id = /^session-([a-zA-Z0-9_-]+)\.json$/u.exec(file.name)?.[1];
        if (!id || !file.isFile()) return null;
        ids.push(id);
      }
      scan = { version, ids, offset: 0 };
    }
    const { ids } = scan;
    const end = Math.min(ids.length, scan.offset + 256);
    while (scan.offset < end) {
      const id = ids[scan.offset];
      if (!id) return null;
      const target = path.join(root, `session-${id}.json`);
      const before = await stamp(target, 'file');
      if (validated.get(id) !== before) {
        const assignment = await readOwnedAssignment(directory, id);
        if (!assignment) return null;
        remember(assignment.ownerID);
        if (await stamp(target, 'file') !== before) return null;
        validated.set(id, before);
      }
      scan.offset++;
    }
    if (scan.offset !== ids.length || await stamp(root, 'directory') !== version) return null;
    return version;
  }
  return () => pending ??= advance().finally(() => { pending = undefined; });
}

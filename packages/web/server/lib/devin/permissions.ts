import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { z } from 'zod';

const fileInput = z.strictObject({ path: z.string().min(1) });
const windows = process.platform === 'win32';

function localPath(value: string) {
  if (!value || value !== value.trim() || /^[\\/]{2}|^~|[\p{Cc}*?]/u.test(value)) return false;
  if (!windows) return !/[\\:]/.test(value);
  const drive = /^[a-z]:[\\/]/i.test(value);
  return drive === path.isAbsolute(value) && !value.slice(drive ? 2 : 0).includes(':');
}

function resolveFile(directory: string, file: string) {
  if (!localPath(file) || /[\\/]\.?$/.test(file)) return;
  const parts = file.split(/[\\/]/);
  if (parts.some((part) => part === '..' || (windows && part !== '.' && /[ .]$/.test(part)))) return;
  const absolute = path.resolve(directory, file);
  const relative = path.relative(directory, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
  return absolute;
}

function verifiedFile(directory: string, absolute: string) {
  try {
    if (realpathSync.native(directory) !== directory) return false;
    let current = directory;
    for (const part of path.relative(directory, absolute).split(path.sep).slice(0, -1)) {
      current = path.join(current, part);
      if (!lstatSync(current).isDirectory()) return false;
    }
    const info = lstatSync(absolute);
    return info.isFile() && info.nlink === 1 && realpathSync.native(absolute) === absolute;
  } catch {
    return false;
  }
}

export function permissionTarget({ toolCall }: RequestPermissionRequest, directory: string) {
  const action = toolCall.kind;
  if (action !== 'read' && action !== 'edit') return;
  if (toolCall.name != null && toolCall.name !== action) return;
  if (!localPath(directory) || !path.isAbsolute(directory)) return;
  const root = path.resolve(directory);
  if (root === path.parse(root).root) return;
  const input = fileInput.safeParse(toolCall.rawInput);
  if (!input.success) return;
  const absolute = resolveFile(root, input.data.path);
  if (!absolute || toolCall.locations?.some((location) => resolveFile(root, location.path) !== absolute)) return;
  if (toolCall.content?.some((part) => action !== 'edit' || part.type !== 'diff' || resolveFile(root, part.path) !== absolute)) return;
  if (!verifiedFile(root, absolute)) return;
  return { action, resources: [path.relative(root, absolute).split(path.sep).join('/')] };
}

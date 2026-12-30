import { realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, relative, sep } from 'node:path';

function localPath(path: string) {
  return process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path);
}

function outside(directory: string, path: string) {
  const rel = relative(directory, path);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
}

function executable(cliPath: string, directory: string) {
  if (!localPath(cliPath) || !localPath(directory) || !outside(directory, cliPath)) return;
  const command = realpathSync(cliPath);
  if (!localPath(command) || !outside(realpathSync(directory), command)) return;
  if (process.platform === 'win32' && extname(command).toLowerCase() !== '.exe') return;
  if (statSync(command).isFile()) return command;
}

export function devinLaunch(cliPath: string, directory: string) {
  let command;
  try {
    command = executable(cliPath, directory);
  } catch {
    throw new Error('Cannot access the local Devin CLI or project.');
  }
  if (!command) throw new Error('Choose a local Devin executable outside this project.');
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME', 'USER', 'USERPROFILE', 'USERNAME', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR',
    'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
    'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.PATH = (process.env.PATH ?? '').split(delimiter)
    .filter((path) => localPath(path) && outside(directory, path)).join(delimiter);
  env.NO_COLOR = '1';
  return { command, env };
}

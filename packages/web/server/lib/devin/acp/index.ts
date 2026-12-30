import { spawn } from 'node:child_process';
import { devinLaunch } from './launch.js';
import { connectDevinSession, type DevinSession, type SessionOptions } from './session.js';

export type { DevinSession };

export async function openDevinSession(options: SessionOptions & { cliPath: string }): Promise<DevinSession> {
  options.signal.throwIfAborted();
  const { command, env } = devinLaunch(options.cliPath, options.directory);
  const child = spawn(command, ['acp', '--process-model', 'in-process'], {
    cwd: options.directory,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    shell: false,
  });
  return connectDevinSession(child, options);
}

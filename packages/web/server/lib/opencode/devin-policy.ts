import path from 'node:path';
import { isEnterpriseMode } from '../enterprise-mode.js';

export function devinCliPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const cli = env.OPENCHAMBER_DEVIN_CLI;
  if (env.OPENCHAMBER_DEVIN !== '1' || !cli || !path.isAbsolute(cli) || isEnterpriseMode({ env })) return;
  return cli;
}

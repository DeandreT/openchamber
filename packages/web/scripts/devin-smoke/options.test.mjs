import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDevinSelection } from '@openchamber/sdk/devin';
import { expect, test } from 'vitest';
import { connectDevinSession } from '../../server/lib/devin/acp/session.ts';
import { confirmDevinConfig, readDevinCatalog } from '../../server/lib/devin/catalog/index.ts';
import { listing } from './options.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));

async function exercise(scenario, run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-acp-proof-'));
  try {
    await fs.writeFile(path.join(home, 'fixture-scenario'), scenario);
    const catalog = await readDevinCatalog(home, cli, async op => op === 'models'
      ? JSON.stringify(listing) : 'Logged in\nEmail: fixture@example.invalid\nTeam ID: fixture-team');
    const modelID = scenario.startsWith('representative') ? 'gemini-4-neon-xhigh' : 'fixture-xhigh';
    const choice = catalog.choices.find(item => item.config.modelID === modelID);
    const selected = resolveDevinSelection(catalog, choice.route, () => true);
    expect(selected.ok).toBe(true);
    const open = async sessionID => {
      const child = spawn(process.execPath, [cli, 'acp', '--process-model', 'in-process'], {
        cwd: home, env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      const session = await connectDevinSession(child, {
        directory: home, sessionID, mcpServers: [], signal: AbortSignal.timeout(15000),
        permission: async () => ({ outcome: { outcome: 'cancelled' } }), update: () => {},
      });
      try {
        const actual = await confirmDevinConfig(selected.binding, session.configOptions, session.setOption, catalog);
        expect(actual.config.modelID).toBe(modelID);
        await session.prompt([{ type: 'text', text: 'next' }]);
        return session.sessionID;
      } finally {
        await session.close();
      }
    };
    await run(open, next => fs.writeFile(path.join(home, 'fixture-scenario'), next));
    return (await fs.readFile(path.join(home, 'calls.txt'), 'utf8')).trim().split('\n');
  } finally {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

test.each(['literal', 'split'])('confirms Ask and %s selectors before new and loaded prompts', async scenario => {
  const calls = await exercise(scenario, async open => {
    const id = await open();
    expect(await open(id)).toBe(id);
  });
  const expected = scenario === 'literal'
    ? ['readback:mode=ask', 'readback:model=fixture-xhigh']
    : ['readback:mode=ask', 'readback:model=fixture', 'readback:thought_level=xhigh'];
  expect(calls.filter(name => name.startsWith('readback:') || name === 'session/prompt')).toEqual([
    ...expected, 'session/prompt', ...expected, 'session/prompt',
  ]);
});

test('confirms Gemini 4 Neon XHigh through the High sibling on new and load with only the Ask setter', async () => {
  const calls = await exercise('representative', async open => {
    const id = await open();
    expect(await open(id)).toBe(id);
  });
  const proof = ['session/set_config_option', 'readback:mode=ask', 'readback:model=gemini-4-neon-high',
    'readback:thought_level=xhigh', 'session/prompt'];
  expect(calls.filter(name => /^(session\/|readback:)/.test(name))).toEqual(['session/new', ...proof, 'session/load', ...proof]);
});

test('refuses a loaded High representative that no longer confirms XHigh', async () => {
  const calls = await exercise('representative', async (open, switchTo) => {
    const id = await open();
    await switchTo('representative-mismatch');
    await expect(open(id)).rejects.toThrow(/did not confirm/);
  });
  expect(calls.filter(name => ['session/new', 'session/load', 'session/prompt', 'readback:ignored-xhigh=high'].includes(name)))
    .toEqual(['session/new', 'session/prompt', 'session/load', 'readback:ignored-xhigh=high']);
});

test.each([
  ['unsafe', 'mode=accept-edits'], ['mismatch', 'thought_level=medium'], ['label', 'label-mismatch'],
  ['representative-mismatch', 'ignored-xhigh=high'],
])('rejects %s readback before sending anything', async (scenario, marker) => {
  const calls = await exercise(scenario, async open => { await expect(open()).rejects.toThrow(); });
  expect(calls).toContain(`readback:${marker}`);
  expect(calls).not.toContain('session/prompt');
});

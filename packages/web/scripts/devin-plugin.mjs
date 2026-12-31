import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardAdmission, guardDevinWorkers, guardSquadStream } from './devin-guard.mjs';

const provider = 'model.providerID === "devin" && model.package === "aisdk:openchamber-devin"';
const sdkChanges = [
  ['const existing = languages.get(key);', `const localDevin = ${provider};
      const existing = localDevin ? undefined : languages.get(key);`],
  ['const sdk = sdks.get(sdkKey) ??', 'const sdk = (localDevin ? undefined : sdks.get(sdkKey)) ??'],
  ['sdks.set(sdkKey, sdk);', 'if (!localDevin) sdks.set(sdkKey, sdk);'],
  ['languages.set(key, language);', 'if (!localDevin) languages.set(key, language);'],
  ['const options = await Promise.try(() => callOptions(', `const managedDevin = info.providerID === "devin" && packageName === "openchamber-devin";
      const attempt = managedDevin && !Promise.try ? async (fn) => fn() : (fn) => Promise.try(fn);
      const options = await attempt(() => callOptions(`],
  ['const result = await Promise.try(() => callFetch.run(context.fetch, () => language.doStream(options)))',
    'const result = await attempt(() => callFetch.run(context.fetch, () => language.doStream(managedDevin ? { ...options, abortSignal: context.signal } : options)))'],
];

export function managedDevinSdk(code) {
  if (!code.includes('function modelFromLanguage(info, language)')) return;
  for (const [marker, replacement] of sdkChanges) {
    if (code.split(marker).length !== 2) throw new Error(`Cannot locate unique OpenCode AI SDK marker: ${marker}`);
    code = code.replace(marker, replacement);
  }
  return code;
}

export function directDevinTools(code, names) {
  if (!code.includes('function modelTools2(input)')) return;
  const result = 'return { hidden, direct: new Set };';
  if (code.split(result).length !== 2) throw new Error('Cannot locate the OpenCode model tool policy');
  return code.replace(result, `return { hidden, direct: new Set(input.model?.providerID === "devin" && input.model.package === "aisdk:openchamber-devin" ? ${JSON.stringify(names)} : []) };`);
}

export function finishDevinTurn(code) {
  const marker = 'const needsContinuation = !endsTurn && !input.lastStep && record.needsContinuation;';
  if (!code.includes(marker)) return;
  if (code.split(marker).length !== 2) throw new Error('Ambiguous OpenCode step continuation');
  return code.replace(marker, `if (input.model.ref.providerID === "devin" && (
        (record.finish?.finish === "stop" && record.finish.rawFinish === "openchamber-devin:end_turn") ||
        (record.finish?.finish === "length" && record.finish.rawFinish === "openchamber-devin:max_tokens")
      )) return Outcome2.Completed({ needsContinuation: false });
      ${marker}`);
}

export function devinPermissions(code, rewritten) {
  const host = 'assert: (input) => permission.assert(input).pipe(Effect.catchTags({';
  const adapter = 'assert: (input) => run(Schema.decodeUnknownEffect(AssertInput)(input).pipe(Effect.flatMap(host.permission.assert))),';
  const encode = '(event) => encodeOpenCodeEvent(event)';
  const primary = 'requestID: existing.request.id,\n      reply: input.reply';
  const grouped = 'requestID: item.request.id,\n          reply: "reject"';
  const replace = (marker, replacement) => {
    if (code.split(marker).length !== 2) throw new Error(`Cannot locate unique permission marker: ${marker}`);
    code = code.replace(marker, replacement);
  };
  if (code.includes(host)) {
    replace(host, `assertNotDenied: (input) => permission.assertNotDenied(input),\n      ${host}`);
    const storage = 'storage: storage2(kv, pluginID)';
    replace(storage, `session: pluginID === "openchamber.devin" ? {
      ...baseContext.session, devinHistory: sessionID => sessions.devinHistory(sessionID)
    } : baseContext.session,
    ${storage}`);
    rewritten.add('policy');
  } else if (code.includes(adapter)) {
    replace(adapter, `${adapter}
                    ...(plugin.id === "openchamber.devin" ? { ${adapter.replaceAll('assert', 'assertNotDenied')} } : {}),`);
    replace(encode, `(event) => plugin.id === "openchamber.devin" && event.type === "permission.replied" && event.data.openchamberCorrected === true
      ? Effect.map(encodeOpenCodeEvent(event), encoded => ({ ...encoded, data: { ...encoded.data, openchamberCorrected: true, openchamberGrouped: event.data.openchamberGrouped === true } }))
      : encodeOpenCodeEvent(event)`);
    const session = 'get: adaptApiMethod(SessionEndpoints["session.get"], host.session.get),';
    replace(session, `${session}
                    ...(plugin.id === "openchamber.devin" ? { devinHistory: sessionID => run(host.session.devinHistory(sessionID)) } : {}),`);
    rewritten.add('adapter');
  } else if (code.includes(primary)) {
    replace(primary, `${primary},
      ...(input.reply === "reject" && input.message && existing.request.source?.id?.startsWith("devin_") ? { openchamberCorrected: true } : {})`);
    replace(grouped, `${grouped},
          ...(input.message && item.request.source?.id?.startsWith("devin_") ? { openchamberCorrected: true, openchamberGrouped: true } : {})`);
    rewritten.add('feedback');
  } else return;
  return code;
}

export const devinPlugin = (rewritten, names) => ({
  name: 'opencode-devin',
  setup(build) {
    build.onResolve({ filter: /^openchamber:devin-guard$/ }, () => ({ path: fileURLToPath(new URL('../server/lib/devin/managed.ts', import.meta.url)) }));
    build.onLoad({ filter: /[/\\]@opencode[/\\]server[/\\]dist[/\\]process\.js$/ }, async ({ path }) => {
      const contents = guardAdmission(await fs.readFile(path, 'utf8'), rewritten);
      if (!contents) throw new Error('Cannot find the OpenCode HTTP redaction context');
      return { loader: 'js', contents };
    });
    build.onLoad({ filter: /[/\\]@opencode[/\\](core[/\\]dist[/\\]chunks[/\\][^/\\]+|plugin[/\\]dist[/\\]promise[/\\]adapter)\.js$/ }, async ({ path }) => {
      const code = await fs.readFile(path, 'utf8');
      const admission = guardAdmission(code, rewritten);
      if (admission) return { loader: 'js', contents: admission };
      const worker = guardDevinWorkers(code);
      if (worker) {
        rewritten.add('worker');
        return { loader: 'js', contents: worker };
      }
      const permissions = devinPermissions(code, rewritten);
      if (permissions) return { loader: 'js', contents: permissions };
      const sdk = managedDevinSdk(code);
      const tools = directDevinTools(code, names);
      const contents = sdk ?? tools ?? finishDevinTurn(code);
      if (contents === undefined) return;
      rewritten.add(sdk ? 'sdk' : tools ? 'tools' : 'finish');
      return { loader: 'js', contents: sdk || tools ? contents : guardSquadStream(contents) };
    });
  },
});

export async function bundleDevinPlugin(outputDir) {
  const outdir = path.join(outputDir, 'openchamber-devin');
  const entry = fileURLToPath(new URL('../server/lib/devin/server.ts', import.meta.url));
  const result = await Bun.build({
    entrypoints: [entry], outdir, target: 'node', format: 'esm', minify: true,
    external: ['@opencode/plugin'], naming: 'server.mjs',
  });
  if (!result.success) throw new AggregateError(result.logs, 'Failed to bundle the Devin provider');
  await fs.writeFile(path.join(outdir, 'package.json'), JSON.stringify({
    name: 'openchamber-devin', version: '1.0.0', private: true, type: 'module', exports: { '.': './server.mjs' },
  }));
}

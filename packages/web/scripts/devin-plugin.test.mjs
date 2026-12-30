import { expect, test } from 'vitest';
import { resolveDevinSelection } from '@openchamber/sdk/devin';
import { devinPermissions, directDevinTools, finishDevinTurn, managedDevinSdk } from './devin-plugin.mjs';

const load = source => import(`data:text/javascript,${encodeURIComponent(source)}`);

test('resolves the SDK subpath from the web workspace', () => {
  const route = { providerID: 'devin', modelID: 'local-1' };
  const scope = { machineID: 'fixture', accountID: 'fixture', projectID: 'project', organizationID: 'team', runtime: 'local-acp' };
  const config = { modelID: 'fixture', options: {} };
  const catalog = { revision: '1', scope, choices: [{ name: 'Fixture', route, config }] };
  expect(resolveDevinSelection(catalog, route, () => true)).toEqual({ ok: true, binding: { scope, revision: '1', route, config } });
});

test('only the managed Devin model keeps host tools direct and preserves hidden entries', async () => {
  const { modelTools2 } = await load(directDevinTools(`export function modelTools2(input) {
    const hidden = new Set(['patch']);
    return { hidden, direct: new Set };
  }`, ['openchamber', 'read']));
  const model = { providerID: 'devin', package: 'aisdk:openchamber-devin' };
  expect(modelTools2({ model })).toEqual({ hidden: new Set(['patch']), direct: new Set(['openchamber', 'read']) });
  for (const other of [undefined, { ...model, package: 'other' }, { ...model, providerID: 'other' }]) {
    expect(modelTools2({ model: other }).direct.size).toBe(0);
  }
});

test('marks only corrected Devin rejections and never publishes feedback text', async () => {
  const { replies } = await load(devinPermissions(`export function replies(input, existing, item) {
    return [{ requestID: existing.request.id,
      reply: input.reply }, { requestID: item.request.id,
          reply: "reject" }];
  }`, new Set()));
  const call = id => ({ request: { id, source: { id } } });
  const input = { reply: 'reject', message: 'Use another file' };
  const plain = id => ({ requestID: id, reply: 'reject' });
  expect(replies(input, call('devin_a'), call('devin_b'))).toEqual([
    { ...plain('devin_a'), openchamberCorrected: true },
    { ...plain('devin_b'), openchamberCorrected: true, openchamberGrouped: true },
  ]);
  expect(replies(input, call('a'), call('b'))).toEqual([plain('a'), plain('b')]);
  expect(replies({ reply: 'reject' }, call('devin_a'), call('devin_b'))).toEqual([plain('devin_a'), plain('devin_b')]);
});

const stepSource = `export function step(input, record, endsTurn = false) {
  const Outcome2 = { Completed: ({ needsContinuation }) => needsContinuation ? 'tools' : 'done',
    OutputLimit: () => 'output-limit', EmptyResponse: () => 'empty-response' };
  const needsContinuation = !endsTurn && !input.lastStep && record.needsContinuation;
  if (record.finish?.finish === "length") return Outcome2.OutputLimit({ needsContinuation });
  if (record.finish?.finish === "stop" && !record.hasVisibleOutput) return Outcome2.EmptyResponse();
  return Outcome2.Completed({ needsContinuation });
}`;

test.each([
  ['stop', 'end_turn', false, false, 'empty-response'],
  ['stop', 'end_turn', true, true, 'tools'],
  ['length', 'max_tokens', true, false, 'output-limit'],
  ['length', 'max_tokens', false, true, 'output-limit'],
])('only tagged Devin %s/%s ends the step (visible %s, tool %s)', async (finish, reason, hasVisibleOutput, needsContinuation, original) => {
  const before = await load(stepSource);
  const after = await load(finishDevinTurn(stepSource));
  const input = { model: { ref: { providerID: 'devin' } } };
  const record = { hasVisibleOutput, needsContinuation, finish: { finish, rawFinish: `openchamber-devin:${reason}` } };
  expect(before.step(input, record)).toBe(original);
  expect(after.step(input, record)).toBe('done');
  input.model.ref.providerID = 'other';
  expect(after.step(input, record)).toBe(original);
  input.model.ref.providerID = 'devin';
  record.finish.rawFinish = reason;
  expect(after.step(input, record)).toBe(original);
});

const sdkSource = `export const languages = new Map(), sdks = new Map();
export function lookup(model, create) {
  const key = model.id, sdkKey = model.providerID;
  const existing = languages.get(key);
  if (existing) return existing;
  const sdk = sdks.get(sdkKey) ?? create();
  sdks.set(sdkKey, sdk);
  const language = sdk.languageModel();
  languages.set(key, language);
  return language;
}
export function modelFromLanguage(info, language) {
  const packageName = info.package;
  const callFetch = { run: (_, callback) => callback() };
  return async (request, context, Promise, callOptions = x => x) => {
    const options = await Promise.try(() => callOptions(request)).catch(() => { throw Error('invalid options') });
    const result = await Promise.try(() => callFetch.run(context.fetch, () => language.doStream(options))).catch(() => { throw Error('failed stream') });
    return result;
  };
}`;

test('a new plugin activation cannot reuse a disposed SDK or language', async () => {
  const { lookup, languages, sdks } = await load(managedDevinSdk(sdkSource));
  const info = { providerID: 'devin', package: 'aisdk:openchamber-devin', id: 'model' };
  const create = version => () => ({ languageModel: () => version });
  expect(lookup(info, create(1))).toBe(1);
  expect(lookup(info, create(2))).toBe(2);
  expect([languages.size, sdks.size]).toEqual([0, 0]);
  const other = { ...info, package: 'other' };
  expect(lookup(other, create(3))).toBe(3);
  expect(lookup(other, create(4))).toBe(3);
  expect(lookup(info, create(5))).toBe(5);
  expect(lookup(other, create(6))).toBe(3);
});

test('Node 22 runs both SDK operations and forwards cancellation only for managed Devin', async () => {
  const { modelFromLanguage } = await load(managedDevinSdk(sdkSource));
  const info = { providerID: 'devin', package: 'openchamber-devin' };
  const language = { doStream: options => options };
  const controller = new AbortController();
  const options = { prompt: [] };
  const unsupported = {};
  const stream = modelFromLanguage(info, language);
  const devin = await stream(options, controller, unsupported);
  expect(devin.abortSignal.aborted).toBe(false);
  controller.abort();
  expect(devin.abortSignal.aborted).toBe(true);
  const fail = () => { throw Error('fixture'); };
  await expect(stream(options, controller, unsupported, fail)).rejects.toThrow('invalid options');
  await expect(modelFromLanguage(info, { doStream: fail })(options, controller, unsupported)).rejects.toThrow('failed stream');
  const other = modelFromLanguage({ ...info, providerID: 'other' }, language);
  await expect(other(options, controller, unsupported)).rejects.toThrow('Promise.try');
  expect(await other(options, controller, { try: async fn => fn() })).toBe(options);
  expect(options).not.toHaveProperty('abortSignal');
});

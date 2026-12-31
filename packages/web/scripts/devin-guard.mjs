// external: https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/llm.ts OpenCode resolves the model after admission.
import { guardOperations, inboxFence } from './devin-inbox.mjs';

const namespace = 'openchamber.devin'.split('').map(value => value.charCodeAt(0).toString(16).padStart(4, '0')).join('');
const prefix = `plugin:${namespace}:devin-`;
const kv = 'import { Service114 as WorkerKV, node118 as workerNode } from "./identity-qpf225v6.js";\n';
const guards = 'import { sealPrompt, checkBatch, checkQueuePrompt, originalLead } from "openchamber:devin-guard";\n';
function patch(code, edits) {
  for (const [anchor, replacement] of edits) {
    if (code.split(anchor).length !== 2) throw new Error(`Review the managed Devin guard: ${anchor}`);
    code = code.replace(anchor, () => replacement);
  }
  return code;
}

function storage(code, service) {
  const deps = `service: ${service},\n  layer,\n  deps: [`;
  const layer = `var layer = Layer.effect(${service}, Effect.gen(function* () {`;
  return kv + patch(code, [[deps, `${deps}workerNode,`], [layer, `${layer}\n  const workerStorage = yield* WorkerKV;`]]);
}

export function guardAdmission(code, rewritten) {
  const redaction = 'Effect.provideService(UrlParams.CurrentRedactedNames, REDACTED_URL_PARAMS2)';
  if (code.includes(redaction)) {
    rewritten.add('watch-redaction');
    return 'import { Headers as WatchHeaders } from "effect/http";\n' + patch(code, [[redaction,
      `${redaction}, Effect.provideService(WatchHeaders.CurrentRedactedNames, [...WatchHeaders.CurrentRedactedNames.defaultValue(), "x-openchamber-watch-proof"])`]]);
  }
  const syntheticHandler = 'const data = yield* session.synthetic({';
  if (code.includes(syntheticHandler)) {
    rewritten.add('watch-header');
    return 'import { watchHeader } from "openchamber:devin-guard";\n' + patch(code, [
      [syntheticHandler, `${syntheticHandler}\n      ...watchHeader(ctx.request.headers),`],
    ]);
  }
  const prompt = 'const prompt = yield* materialize2(event.prompt, { stage: true });';
  if (code.includes(prompt)) {
    rewritten.add('admission');
    return guards + patch(code, [[prompt, `if (request.session.model?.providerID === "devin" && (request.input.files?.length || event.prompt.files?.length))
    return yield* Effect.die(new Error("This Devin model accepts text only."));
  if (request.input.metadata?.openchamberDevinQueue !== undefined || event.metadata?.openchamberDevinQueue !== undefined)
    checkQueuePrompt(request.session, request.input, event);
  event.metadata = sealPrompt(request.session, request.messageID, event.metadata, event[Symbol.for("openchamber.devin.admitted")]);
  ${prompt}`]]);
  }
  if (code.includes('Effect.fn("Session.compact")')) {
    rewritten.add('operations');
    return guardOperations(code, patch);
  }
  const parent = 'const parent = yield* result.get(input.sessionID);';
  if (code.includes(parent) && code.includes('Effect.fn("Session.fork")')) {
    rewritten.add('fork');
    const created = 'const inherited = input.cwd === undefined && input.parentID ? yield* read4(db, input.parentID) : undefined;';
    const command = 'return yield* execute2({ ...input, session })';
    const messages = 'messages: Effect.fn("Session.messages")(function* (input) {';
    const history = `devinHistory: sessionID => db.transaction(() => Effect.gen(function* () {
      const session = yield* result.get(sessionID);
      const read = name => workerStorage.get("${prefix}" + name + "/" + sessionID, { onInvalid: null });
      const messages = yield* store.messages({ sessionID, order: "desc" });
      const prefix = "${prefix}outcome/" + sessionID + "/";
      const outcomes = (yield* devinScan(workerStorage, prefix, 256)).map(({ key, value }) => ({ key: key.slice(prefix.length), value }));
      return { messages: devinSchema.encodeSync(devinSchema.Array(devinMessage.Info))(messages), outcomes,
        checkpoint: yield* read("v1"), batch: yield* read("batch"),
        stopped: yield* read("stopped"), cancelled: yield* read("cancelled"), held: yield* read("held"),
        worker: yield* read("worker"), squad: yield* read("squad"),
        context: devinMessages(messages.toReversed(), session.model).map(devinHook) };
    })),`;
    return `import { Schema as devinSchema } from "effect";
import { SessionMessage as devinMessage } from "@opencode/schema/session-message";
import { scanAll2 as devinScan } from "./identity-qpf225v6.js";
import { toLLMMessages2 as devinMessages } from "./identity-9fag4js6.js";
import { toHook2 as devinHook } from "./identity-8kmaz1w4.js";
` + storage(patch(code, [[messages, `${history}\n    ${messages}`], [command, `if (session.model?.providerID === "devin" || input.command === "compact") yield* sessions.operations.guardControl(session);\n      ${command}`], [created, `const link = input.metadata?.openchamber;
      if (link?.poolModel && link.poolId && link.poolFence && link.parentKind !== "run") {
        yield* workerStorage.set("${prefix}squad/" + sessionID, { poolId: link.poolId, model: link.poolModel, agent: link.poolAgent });
      }
      ${created}`], [parent, `${parent}
      if (parent.metadata?.openchamber?.devinWorker || parent.metadata?.openchamber?.poolModel ||
        (yield* workerStorage.get("${prefix}squad/" + parent.id, { onInvalid: null })) !== undefined ||
        (yield* workerStorage.get("${prefix}worker/" + parent.id, { onInvalid: null })) !== undefined ||
        (yield* workerStorage.get("${prefix}held/" + parent.id, { onInvalid: [null] }))?.length ||
        (yield* workerStorage.get("${prefix}private/" + parent.id, { onInvalid: [null] }))?.length)
        return yield* Effect.die(new Error("Cannot fork a bound worker or an unsettled Devin turn."));`]]), 'Service21');
  }
  if (code.includes('Effect.fn("Session.synthetic")')) {
    rewritten.add('synthetic');
    return 'import { watchRequest } from "openchamber:devin-guard";\n' + patch(code, [
      ['make35 = (store, inbox, poke) => Effect.fn("Session.synthetic")(function* (input) {', `make35 = (store, inbox, poke, isActive) => Effect.fn("Session.synthetic")((input) => {
  const privateWake = watchRequest(input);
  const run = Effect.gen(function* () {`],
      ['}, Effect.uninterruptible);', `  });
  return privateWake ? inbox.tracking(input.sessionID, { id: input.id, devin: true }, run) : run;
}, Effect.uninterruptible);`],
      ['const admitted = yield* inbox.admit({', `const submit = inbox.admit({`],
      ['if (input.resume !== false && !(yield* get).revert)', `const guarded = inbox.serialized(sessionID, Effect.gen(function* () {
    yield* inbox.requireFresh(sessionID, id);
    if (privateWake) yield* inbox.reserveWake(input, store, isActive);
    return yield* submit;
  }));
  const admitted = yield* (privateWake ? guarded : sourceSession.model?.providerID === "devin"
    ? inbox.tracking(sessionID, { id, devin: true }, guarded) : submit);
  if (input.resume !== false && !(yield* get).revert)`],
      ['yield* get;\n  const id = input.id', `const sourceSession = yield* get;
  if (privateWake && sourceSession.model?.providerID !== "devin") return yield* new SyntheticConflictError2({ sessionID, inputID: input.id });
  if (sourceSession.model?.providerID === "devin" && input.resume === false &&
      !["openchamber-operator-child", "openchamber-pool", "openchamber-session"].includes(input.metadata?.source))
    return yield* Effect.die(new Error("Send Devin context with the verified prompt."));
  const id = input.id`], ['metadata: input.metadata', `metadata: sourceSession.model?.providerID === "devin" ? { ...input.metadata,
          openchamberDevinWake: { sessionID, messageID: id, agent: sourceSession.agent ?? null, modelID: sourceSession.model.id } } : input.metadata`]]);
  }
  const interrupt = 'const { interrupted, resumable } = yield* db.transaction(() => Effect.gen(function* () {';
  if (code.includes(interrupt)) {
    rewritten.add('interrupt');
    const drain = 'const exit = yield* drain(sessionID, at).pipe(Effect.exit);';
    const failure = 'if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {';
    const cancel = `const cancelSubmitted = (sessionID, items) => Effect.gen(function* () {
    if (!items.length) return;
    const current = new Set((yield* inbox.list(sessionID)).map(item => item.id));
    for (const item of items) if (current.has(item.id)) yield* inbox.cancel({ id: item.id, sessionID }).pipe(Effect.catchTag("SessionInbox.LifecycleConflict", () => Effect.void));
  });
  const submitted = item => item.metadata?.openchamberDevin || item.metadata?.openchamberDevinWake;`;
    return patch(code, [
      ['const holder = {};', `const holder = {};\n  ${cancel}`],
      [interrupt, 'const interruptNow = db.transaction(() => Effect.gen(function* () {'],
      ['if (resumable)\n        yield* coordinator.poke(sessionID);', `const { interrupted, resumable } = yield* inbox.stopDevin(sessionID, interruptNow, store, options?.resume);
      if (resumable)\n        yield* coordinator.poke(sessionID);`],
      [drain, `const submittedBefore = (before.items ?? []).filter(submitted);\n      ${drain}`],
      [failure, `${failure}\n        yield* cancelSubmitted(sessionID, submittedBefore);`],
    ]);
  }
  if (!code.includes('var promoteUnlocked = ')) return;
  rewritten.add('promotion');
  return kv + 'import { verifyWatchRequest, checkMember, originalLead, wakeDenied, checkLeadQueue } from "openchamber:devin-guard";\n' + patch(code, [
    ['layer: layer20, deps: [node122, node121]', 'layer: layer20, deps: [workerNode, node122, node121]'],
    ['const locks = makeUnsafe2();', `const locks = makeUnsafe2();\n  ${inboxFence(prefix)}`],
    ['    serialized,\n    promote,', '    serialized, tracking, requireFresh, reserveQueue, reserveWake, stopDevin, guardControl, compactUnlocked,\n    promote,'],
    ['const admitCompaction = Effect.fn("SessionInbox.admitCompaction")(function* (input) {', `const admitCompaction = input => serialized(input.sessionID, compactUnlocked(input));
  const compactUnlocked = Effect.fn("SessionInbox.admitCompaction")(function* (input) {`],
    ['return yield* serialized(input.sessionID, Effect.gen(function* () {', 'return yield* Effect.gen(function* () {'],
    ['}));\n  });\n  const cancel =', '});\n  });\n  const cancel ='],
    ['((sessionID, scope) => serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope)))', `((sessionID, scope, inspect) => serialized(sessionID, Effect.gen(function* () {
    const ids = yield* stopped(sessionID);
    if (ids.size) for (const item of yield* pending(db, sessionID)) {
      if (ids.has(item.id)) yield* bus.publish(SessionEvent2.InboxCancelled, { sessionID, inboxID: item.id });
    }
    return yield* promoteUnlocked(db, bus, sessionID, scope, inspect);
  })))`],
    ['const next = plan2(yield* pending(db, sessionID), scope);', `const rows = yield* pending(db, sessionID);
  const mixed = rows.filter(item => item.id.endsWith("_ocw1") && (rows.length !== 1 || item.delivery !== "steer" || scope !== "input"));
  for (const item of mixed) yield* bus.publish(SessionEvent2.InboxCancelled, { sessionID, inboxID: item.id });
  const next = plan2(mixed.length ? rows.filter(item => !mixed.includes(item)) : rows, scope);`],
    ['var promoteUnlocked = (db, bus, sessionID, scope) =>', 'var promoteUnlocked = (db, bus, sessionID, scope, inspect) =>'],
    ['const promoted = yield* publish(db, bus, sessionID, next.items);', `const deliver = (items) => Effect.gen(function* () {
    if (inspect) yield* inspect(items);
    return yield* publish(db, bus, sessionID, items);
  });
  const promoted = yield* deliver(next.items);
  if (next.items[0].metadata?.openchamberDevinQueue) return promoted;`],
    ['const steer = Effect.fn("SessionInbox.steer")((input) => publishMutation(input,', `const steer = Effect.fn("SessionInbox.steer")((input) => publishMutation(input, Effect.gen(function* () {
    if ((yield* pending(db, input.sessionID)).some(item => item.id === input.id && item.metadata?.openchamberDevinQueue))
      return yield* new LifecycleConflict2({ id: input.id });
    return yield*`],
    ['delivery: "steer"\n  }, { commit: () => ring2(db, input.sessionID) })));', 'delivery: "steer"\n  }, { commit: () => ring2(db, input.sessionID) });\n  })));'],
    ['yield* publish(db, bus, sessionID, joined.items)', 'yield* deliver(joined.items)'],
    ['return { id: row.id, type: row.type, delivery: row.delivery };', 'return { id: row.id, type: row.type, delivery: row.delivery, metadata: row.payload?.metadata };'],
  ]);
}

export function guardSquadStream(code) {
  const stream = 'const providerStream = llm.stream(input.prepared.request, input.prepared.options)';
  return patch(code, [[stream, `if (input.assertSquad) yield* input.assertSquad;
    ${stream}`]]);
}

export function guardDevinWorkers(code) {
  const primary = 'const prepared = yield* context.request.primary({';
  if (!code.includes(primary)) return;
  const promote = 'const promoted = yield* inbox.promote(sessionID, entering && at._tag !== "Continue" ? promotable : "steer");';
  const check = `if (hidden.size) checked.messages = checked.messages.filter(item => !hidden.has(item.id));
      const live = yield* store.get(sessionID);
      const workerPin = yield* workerStorage.get("${prefix}worker/" + sessionID, { onInvalid: null });
      let binding;
      try { binding = checkBatch(checked, live, inputs, workerPin, undefined, squadClaim); }
      catch { return yield* new StepFailedError2({ error: toSessionError2(new Error("The submitted model or assignment changed.")) }); }
      if (binding?.wake) {
        const read = name => workerStorage.get("${prefix}" + name + "/" + sessionID, { onInvalid: null });
        const { pin } = originalLead(live, yield* read("batch"), yield* read("v1"));
        const accepted = yield* workerStorage.get("${prefix}wake/" + sessionID + "/" + binding.wake.batch, { onInvalid: null });
        if (accepted !== binding.wake.claimDigest || pin.origin !== binding.wake.origin || pin.revision !== binding.revision)
          return yield* new StepFailedError2({ error: toSessionError2(new Error("The Watch delivery changed.")) });
      }
      if (binding) yield* workerStorage.set("${prefix}batch/" + sessionID, binding);`;
  return guards + storage(patch(code, [
    ['if (item.type === "compaction")\n            yield* bus.publishAll([', `if (item.type === "compaction") yield* inbox.guardControl(yield* store.get(sessionID));
          if (item.type === "compaction")
            yield* bus.publishAll([`],
    [promote, `const inputs = [];
          const squadClaim = yield* workerStorage.get("${prefix}squad/" + sessionID, { onInvalid: null });
          const key = "${prefix}held/" + sessionID;
          const held = yield* workerStorage.get(key, { onInvalid: null });
          if (held !== undefined && !Array.isArray(held)) return yield* Effect.die(new Error("Invalid Devin delivery state."));
          const hidden = new Set(held);
          if (selected.session.model?.providerID !== "devin") {
            const restricted = yield* workerStorage.get("${prefix}private/" + sessionID, { onInvalid: null });
            if (restricted !== undefined && !Array.isArray(restricted)) return yield* Effect.die(new Error("Invalid Devin delivery state."));
            for (const id of restricted ?? []) hidden.add(id);
          }
          const inspect = (items) => Effect.gen(function* () {
            inputs.push(...items);
            if (selected.session.model?.providerID === "devin" || selected.session.metadata?.openchamber?.devinWorker ||
              inputs.some(item => item.metadata?.openchamberDevin || item.metadata?.openchamberDevinWake)) {
              yield* workerStorage.set(key, [...(held ?? []), ...inputs.map(item => item.id)]);
            }
          });
          const promoted = yield* inbox.promote(sessionID, entering && at._tag !== "Continue" ? promotable : "steer", inspect);`],
    ['if (promoted > 0 && !selected.session.parentID', 'if (promoted > 0 && !hidden.size && !inputs.some(item => item.metadata?.openchamberDevin || item.metadata?.openchamberDevinWake) && !selected.session.metadata?.openchamber?.devinWorker && selected.session.model?.providerID !== "devin" && !selected.session.parentID'],
    ['return { _tag: "Ready", context: yield* loadContext(selected) };', 'return { _tag: "Ready", context: yield* loadContext(selected), inputs, hidden, squadClaim };'],
    ['runStep(next.context, step, input.interruption, input.stopReason)', 'runStep(next.context, step, input.interruption, input.stopReason, next.inputs, next.hidden, next.squadClaim)'],
    ['function* (first, step, interruption, stopReason) {', 'function* (first, step, interruption, stopReason, inputs, hidden, squadClaim) {'],
    ['const checkedEstimate = estimatePrompt2(checked);', `${check}\n      const checkedEstimate = estimatePrompt2(checked);`],
    ['const compacted = yield* compaction.compact({ reason: "auto"', 'const compacted = binding || hidden.size ? { status: "skipped" } : yield* compaction.compact({ reason: "auto"'],
    ['yield* compaction.precompute(Effect.succeed(loaded), estimate);', 'if (!binding && !hidden.size) yield* compaction.precompute(Effect.succeed(loaded), estimate);'],
    ['recoverOverflow: Effect.suspend(() => recoverOverflow ?', 'recoverOverflow: Effect.suspend(() => recoverOverflow && !binding && !hidden.size ?'],
    ['if (!outcome.needsContinuation)', 'if (!binding && !hidden.size && !outcome.needsContinuation)'],
    ['const history = yield* preview2(db, sessionID, selected.instructions, model);', `if ((yield* workerStorage.get("${prefix}held/" + sessionID, { onInvalid: [null] }))?.length || (yield* workerStorage.get("${prefix}private/" + sessionID, { onInvalid: [null] }))?.length || selected.session.model?.providerID === "devin")
              return yield* Effect.fail(new Error("This conversation cannot be compacted safely."));
            const history = yield* preview2(db, sessionID, selected.instructions, model);`],
    ['const outcome = yield* steps.attempt({', `const outcome = yield* steps.attempt({
        assertSquad: squadClaim || binding?.wake || loaded.session.metadata?.openchamber?.poolId ? Effect.gen(function* () {
          if (binding?.wake && (yield* inbox.list(sessionID)).length)
            return yield* new StepFailedError2({ error: toSessionError2(new Error("The Watch delivery is no longer isolated.")) });
          const currentPin = yield* workerStorage.get("${prefix}worker/" + sessionID, { onInvalid: null });
          const currentSession = yield* store.get(sessionID);
          try { checkBatch(loaded, currentSession, inputs, currentPin, undefined, squadClaim); }
          catch { return yield* new StepFailedError2({ error: toSessionError2(new Error("The submitted model or assignment changed.")) }); }
        }) : undefined,`],
    [primary, `try { checkBatch(loaded, yield* store.get(sessionID), inputs, yield* workerStorage.get("${prefix}worker/" + sessionID, { onInvalid: null }), undefined, squadClaim); }
      catch { return yield* new StepFailedError2({ error: toSessionError2(new Error("The submitted model or assignment changed.")) }); }
      ${primary}`],
  ]), 'Service47');
}

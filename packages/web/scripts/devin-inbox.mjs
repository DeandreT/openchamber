export function inboxFence(prefix) {
  return `const workerStorage = yield* WorkerKV;
  const preparing = new Map();
  const tracking = (sessionID, attempt, effect) => Effect.suspend(() => {
    const group = preparing.get(sessionID) ?? new Set();
    group.add(attempt);
    preparing.set(sessionID, group);
    return effect.pipe(Effect.ensuring(Effect.sync(() => {
      group.delete(attempt);
      if (!group.size) preparing.delete(sessionID);
    })));
  });
  const stamped = item => item.metadata?.openchamberDevin || item.metadata?.openchamberDevinWake;
  const stoppedKey = sessionID => "${prefix}cancelled/" + sessionID;
  const stopped = sessionID => Effect.gen(function* () {
    const ids = yield* workerStorage.get(stoppedKey(sessionID), { onInvalid: null });
    if (ids !== undefined && (!globalThis.Array.isArray(ids) || ids.some(id => typeof id !== "string")))
      return yield* Effect.die(new Error("Invalid Devin cancellation state."));
    return new Set(ids);
  });
  const requireFresh = (sessionID, id) => Effect.gen(function* () {
    if ((yield* stopped(sessionID)).has(id)) return yield* new LifecycleConflict2({ id });
  });
  const reserveQueue = (sessionID, attempt, live, revision) => Effect.gen(function* () {
    const previous = yield* workerStorage.get("${prefix}batch/" + sessionID, { onInvalid: null });
    checkLeadQueue(live, revision, previous);
    const conflict = new LifecycleConflict2({ id: attempt.id });
    if (preparing.get(sessionID)?.size !== 1 || (yield* pending(db, sessionID)).length) return yield* conflict;
    const key = "${prefix}queued/" + sessionID + "/" + attempt.id;
    if ((yield* workerStorage.get(key, { onInvalid: null })) !== undefined) return yield* conflict;
    yield* workerStorage.set(key, true);
  });
  const reserveWake = (input, store, isActive) => Effect.gen(function* () {
    const { sessionID, id } = input;
    const key = "${prefix}wake/" + sessionID + "/" + id;
    const read = name => workerStorage.get("${prefix}" + name + "/" + sessionID, { onInvalid: null });
    const live = yield* store.get(sessionID);
    const { turn, claimDigest } = verifyWatchRequest(live, input);
    const { pin, status } = originalLead(live, yield* read("batch"), yield* read("v1"));
    if (status !== "complete" || pin.origin !== turn.pin.origin || pin.revision !== turn.pin.revision ||
        (yield* read("worker")) !== undefined || (yield* read("squad")) !== undefined ||
        (yield* workerStorage.get(key, { onInvalid: null })) !== undefined ||
        (yield* reconcile({ sessionID, id, type: "synthetic", delivery: "steer" }))) wakeDenied();
    for (const member of turn.members) {
      const saved = yield* workerStorage.get("${prefix}worker/" + member.child, { onInvalid: null });
      checkMember(turn, member, saved, yield* store.get(member.child));
      if ((yield* isActive(member.child)) || (yield* pending(db, member.child)).length) wakeDenied();
    }
    if ((yield* isActive(sessionID)) || (yield* pending(db, sessionID)).length || preparing.get(sessionID)?.size !== 1 ||
        verifyWatchRequest(yield* store.get(sessionID), input).claimDigest !== claimDigest) wakeDenied();
    yield* workerStorage.set(key, claimDigest);
  });
  const stopDevin = (sessionID, interrupt, store, resume) => serialized(sessionID, Effect.gen(function* () {
    const group = [...(preparing.get(sessionID) ?? [])];
    const rows = yield* pending(db, sessionID);
    const steers = rows.filter(item => item.delivery === "steer" && stamped(item) && (!resume || item.id.endsWith("_ocw1")));
    const selected = group.some(item => item.devin === undefined) && (yield* store.get(sessionID))?.model?.providerID === "devin";
    const active = group.filter(item => !item.admitted && (item.devin ?? selected) && !rows.some(row => row.id === item.id));
    if (active.length || steers.length) {
      const ids = yield* stopped(sessionID);
      for (const item of active) ids.add(item.id);
      for (const item of steers) ids.add(item.id);
      yield* workerStorage.set(stoppedKey(sessionID), [...ids]);
      for (const item of steers) yield* bus.publish(SessionEvent2.InboxCancelled, { sessionID, inboxID: item.id });
    }
    return yield* interrupt;
  }));
  const guardControl = session => Effect.gen(function* () {
    const sessionID = session.id;
    if (session.model?.providerID === "devin" || session.metadata?.openchamber?.devinWorker || [...(preparing.get(sessionID) ?? [])].some(item => item.devin) ||
        (yield* workerStorage.get("${prefix}worker/" + sessionID, { onInvalid: null })) !== undefined ||
        (yield* pending(db, sessionID)).some(stamped))
      return yield* Effect.die(new Error("This conversation cannot be compacted safely."));
    for (const kind of ["held", "private"]) {
      const ids = yield* workerStorage.get("${prefix}" + kind + "/" + sessionID, { onInvalid: null });
      if (ids !== undefined && (!globalThis.Array.isArray(ids) || ids.length))
        return yield* Effect.die(new Error("This conversation cannot be compacted safely."));
    }
  });`;
}

export function guardOperations(code, patch) {
  const compact = 'const compact = Effect.fn("Session.compact")(function* (sessionID, input) {';
  const switching = 'const switchModel = Effect.fn("Session.switchModel")(function* (sessionID, input) {';
  const prepare = 'const item = yield* restore(prepare2({ session, messageID, input }));';
  return patch(code, [
    ['make35(store, admission, execution.poke)', 'make35(store, admission, execution.poke, execution.isActive)'],
    [switching, 'const switchModel = Effect.fn("Session.switchModel")((sessionID, input) => admission.serialized(sessionID, Effect.gen(function* () {'],
    ['});\n  const mutatePending =', '})));\n  const mutatePending ='],
    ['(sessionID, input, onAccepted) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {', `(sessionID, input, onAccepted) => Effect.uninterruptibleMask((restore) => {
    const messageID = input.id ?? SessionMessage2.ID.create();
    if (messageID.endsWith("_ocw1")) return Effect.fail(new PromptConflictError2({ sessionID, messageID }));
    const attempt = { id: messageID, devin: input.metadata?.openchamberDevin ? true : undefined };
    return admission.tracking(sessionID, attempt, Effect.gen(function* () {`],
    ['const messageID = input.id ?? SessionMessage2.ID.create();\n    const admitted', 'attempt.devin ??= session.model?.providerID === "devin";\n    const admitted'],
    ['const existing = yield* admission.reconcile({', 'if (attempt.devin) yield* admission.requireFresh(sessionID, messageID);\n      const existing = yield* admission.reconcile({'],
    ['if (input.resume !== false)\n      yield* execution.poke(sessionID);', 'attempt.admitted = true;\n    if (input.resume !== false)\n      yield* execution.poke(sessionID);'],
    ['return admitted;\n  })));\n  const shell', 'return admitted;\n    }));\n  }));\n  const shell'],
    ['if (existing)\n        return existing;', `if (existing && (input.metadata?.openchamberDevinQueue !== undefined || existing.payload?.metadata?.openchamberDevinQueue))
        return yield* new PromptConflictError2({ sessionID, messageID });
      if (existing) return existing;`],
    [prepare, `${prepare}
        return yield* admission.serialized(sessionID, Effect.gen(function* () {
        yield* admission.requireFresh(sessionID, messageID);
        if (input.metadata?.openchamberDevinQueue) {
          const live = yield* get(sessionID);
          const pin = item.payload.metadata.openchamberDevin;
          if (live.revert || live.agent !== pin.agent || live.model?.providerID !== "devin" || live.model.id !== pin.modelID ||
              (live.model.variant ?? "default") !== "default" || (yield* execution.isActive(sessionID)))
            return yield* new PromptConflictError2({ sessionID, messageID });
          yield* admission.reserveQueue(sessionID, attempt, live, pin.revision);
        }
        if (session.revert) yield* admission.guardControl(yield* get(sessionID));`],
    ['}).pipe(instances.provide(session), Effect.provideService(Service118, database)', '}));\n      }).pipe(instances.provide(session), Effect.provideService(Service118, database)'],
    [compact, `${compact}
    const admitted = yield* admission.serialized(sessionID, Effect.gen(function* () {`],
    ['if (session.revert)\n      yield* commit2(bus, session);', 'yield* admission.guardControl(session);\n    if (session.revert)\n      yield* commit2(bus, session);'],
    ['const admitted = yield* admission.admitCompaction({', 'return yield* admission.compactUnlocked({'],
    ['yield* execution.poke(sessionID);\n    return admitted;', '}));\n    yield* execution.poke(sessionID);\n    return admitted;'],
    ['const operations = {\n    get,', 'const operations = {\n    guardControl: admission.guardControl,\n    get,'],
  ]);
}

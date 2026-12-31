import type { ClassifierEndpoint } from '../routing/classifier.js';
import type { createJevClient } from '../routing/jev.js';
import type { GeneratedTextResult, generateSmallModelText } from '../small-model/index.js';
import type { JsonValue } from '../shared/json-values.js';
import { hasProperties, isString } from '../shared/object-guards.js';
import { buildJevAuditRequest, decideProgress, readJevAnswers, readSmallModelAnswers, smallModelAuditRequest, type AuditInput } from './audit.js';

export type GoalChecker = 'classifier' | 'small-model';

const AUDIT_FAIL_LIMIT = 2;

type Audit = ReturnType<typeof createGoalAudit>;
export async function checkGoalProgress(run: Audit, input: Omit<Parameters<Audit>[0], 'lifecycle' | 'eligible'>,
  attempt: { audit?: AbortController }, stillEligible: () => Promise<boolean>, isCurrent: () => boolean, streak: number, sessionId: string) {
  const controller = new AbortController();
  attempt.audit = controller;
  const eligible = async () => {
    if (await stillEligible()) return true;
    controller.abort();
    return false;
  };
  try {
    const audit = await run({ ...input, lifecycle: controller.signal, eligible });
    if (!isCurrent() || controller.signal.aborted) return null;
    const failures = audit ? 0 : streak + 1;
    const blocked = failures >= AUDIT_FAIL_LIMIT;
    if ((blocked || audit?.verdict === 'complete' || audit?.verdict === 'blocked') && !await stillEligible()) return null;
    if (!audit && !blocked) {
      console.warn(`[session-goal] ${sessionId} progress check unavailable, continuing unchecked (${failures}/${AUDIT_FAIL_LIMIT})`);
    }
    return { audit, failures, blocked };
  } finally {
    delete attempt.audit;
  }
}

export interface GoalAuditOptions {
  getSmallModelService: () => Promise<{ generateSmallModelText: typeof generateSmallModelText }>;
  classifierEndpoint?: () => Promise<ClassifierEndpoint | null>;
  jev?: Pick<ReturnType<typeof createJevClient>, 'ask'> | null;
  getChecker?: () => GoalChecker;
  getAuditTimeoutMs?: () => number | undefined;
}

interface AuditAssistantInfo {
  sessionID: JsonValue | undefined;
  providerID?: JsonValue | undefined;
  modelID?: JsonValue | undefined;
}

type AuditEvaluation = {
  scores: Parameters<typeof decideProgress>[0];
  evaluationProviderID: GeneratedTextResult['providerID'];
  evaluationModelID: GeneratedTextResult['modelID'];
};

export const createGoalAudit = ({
  classifierEndpoint, getAuditTimeoutMs, getChecker, getSmallModelService, jev,
}: Required<GoalAuditOptions>) => {
  const resolveAuditEndpoint = async (signal: AbortSignal) => {
    if (signal.aborted) return null;
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([classifierEndpoint(), cancelled]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  type AuditWindow = { remaining: () => number | undefined; signal: AbortSignal; eligible: () => Promise<boolean> };
  const checkWithJev = async ({ objective, answer, sessionId, remaining, signal, eligible }: AuditInput & AuditWindow & { sessionId: JsonValue }): Promise<AuditEvaluation | null> => {
    try {
      const endpoint = await resolveAuditEndpoint(signal);
      if (endpoint && jev && !signal.aborted && !await eligible()) return null;
      const timeoutMs = remaining();
      if (!endpoint || !jev || signal.aborted || timeoutMs === 0) return null;
      const { answers } = await jev.ask(buildJevAuditRequest({ objective, answer }), endpoint, { timeoutMs, signal });
      if (signal.aborted) return null;
      const scores = readJevAnswers(answers);
      if (!scores) {
        console.warn('[session-goal] progress check: Jev left a question unanswered', { sessionId });
        return null;
      }
      return { scores, evaluationProviderID: '', evaluationModelID: endpoint.model };
    } catch (error) {
      if (!signal.aborted) console.warn('[session-goal] progress check: Jev failed:', (hasProperties(error) ? error.message : undefined) || error);
      return null;
    }
  };

  const checkWithSmallModel = async ({ objective, answer, directory, lastAssistantInfo, remaining, signal, eligible }: AuditInput & AuditWindow & { directory: string; lastAssistantInfo: AuditAssistantInfo }) => {
    let service;
    try {
      service = await getSmallModelService();
      if (signal.aborted || !await eligible()) return null;
    } catch {
      return null;
    }
    try {
      const timeoutMs = remaining();
      if (signal.aborted || timeoutMs === 0) return null;
      const generated = await service.generateSmallModelText({
        ...smallModelAuditRequest({ objective, answer }),
        directory,
        signal,
        timeoutMs,
        preferredProviderID: isString(lastAssistantInfo.providerID) ? lastAssistantInfo.providerID : undefined,
        preferredModelID: isString(lastAssistantInfo.modelID) ? lastAssistantInfo.modelID : undefined,
      });
      if (signal.aborted) return null;
      const scores = readSmallModelAnswers(generated?.text);
      if (!scores) {
        console.warn('[session-goal] progress check: small model reply is not the asked-for JSON', {
          sessionId: lastAssistantInfo?.sessionID ?? null,
          provider: generated?.providerID ?? null,
          model: generated?.modelID ?? null,
          outputChars: String(generated?.text ?? '').length,
        });
        return null;
      }
      return { scores, evaluationProviderID: generated.providerID, evaluationModelID: generated.modelID };
    } catch (error) {
      if (!signal.aborted && Number(hasProperties(error) ? error.statusCode : undefined) !== 404) {
        console.warn('[session-goal] progress check: small model failed:', (hasProperties(error) ? error.message : undefined) || error);
      }
      return null;
    }
  };

  return async ({ objective, assistantText, directory, lastAssistantInfo, lifecycle, eligible }: { objective: string; assistantText: string; directory: string; lastAssistantInfo: AuditAssistantInfo; lifecycle: AbortSignal; eligible: () => Promise<boolean> }) => {
    const timeoutMs = getAuditTimeoutMs();
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    const remaining = () => deadline === undefined ? undefined : Math.max(0, Math.ceil(deadline - performance.now()));
    const budget = new AbortController();
    const signal = AbortSignal.any([lifecycle, budget.signal]);
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => budget.abort(), timeoutMs);
    timer?.unref?.();
    const input = { objective, answer: assistantText };
    const sessionId = lastAssistantInfo?.sessionID ?? null;
    try {
      let checked = getChecker() === 'classifier' ? await checkWithJev({ ...input, sessionId, remaining, signal, eligible }) : null;
      if (!checked && !signal.aborted && remaining() !== 0) {
        checked = await checkWithSmallModel({ ...input, directory, lastAssistantInfo, remaining, signal, eligible });
      }
      if (!checked || signal.aborted || remaining() === 0) return null;
      const verdict = decideProgress(checked.scores);
      console.log('[session-goal:diagnostic] progress check', {
        sessionId,
        model: checked.evaluationModelID || null,
        scores: checked.scores,
        verdict,
      });
      return { verdict, evaluationProviderID: checked.evaluationProviderID, evaluationModelID: checked.evaluationModelID };
    } finally {
      clearTimeout(timer);
    }
  };
};

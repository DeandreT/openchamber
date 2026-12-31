import React from 'react';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import { isAutoModel } from '@/lib/routing/autoModel';
import { useConfigStore } from '@/stores/useConfigStore';
import { useInputStore } from '@/sync/input-store';
import { devinFileWarning, parallelDevin } from '../input/devinPreflight';
import { saveAttachmentsHeldForSend } from '../input/saveAttachmentsHeldForSend';
import { directAttachmentInputs } from '@/sync/model-attachment-paths';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { attachmentWireName, attachmentsCitedIn } from '@/lib/attachmentIdentity';
import { normalizePath } from '@/lib/pathNormalization';
import { useMultiRunStore } from '@/stores/useMultiRunStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionGoalArmStore } from '@/stores/useSessionGoalArmStore';
import { useUIStore } from '@/stores/useUIStore';
import type { CreateMultiRunParams } from '@/types/multirun';
import type { ParallelRunPlan } from '@/stores/ui/types';
import { useProjectContextStore } from '@/stores/useProjectContextStore';
import { parallelRunPlaceOf } from '@/lib/spaces/parallel-run-place';
import { stoppedSpaceOfTarget } from '@/lib/spaces/space-model-access';
import { activeSpaceTarget } from '@/lib/spaces/space-model-offer';
import { runSpaceAction } from '@/lib/spaces/space-repair';
import { refuseSpaceModel, stoppedSpaceText } from '../input/refuseSpaceModel';
import type { ComposerText } from '../state/composerText';

export type ParallelModel = {
  providerID: string;
  modelID: string;
  sourceDirectory?: string;
  variant?: string;
  displayName?: string;
  count: number;
};

export type ParallelVariant = {
  id: string;
  text: string;
  models: ParallelModel[];
};

export type ParallelFuseJudge = Omit<ParallelModel, 'count'>;

function captureDirectory(model: ParallelFuseJudge): ParallelFuseJudge {
  if (model.providerID !== 'devin') return model;
  const projects = useProjectsStore.getState();
  const directory = activeSpaceTarget().directory ?? projects.projects.find(project => project.id === projects.activeProjectId)?.path;
  return { ...model, sourceDirectory: model.sourceDirectory ?? directory };
}

export type ParallelComposerState = {
  variants: ParallelVariant[];
  active: number;
  isolate: boolean;
  baseBranch: string;
  setupCommands: string[] | null;
  fuse: ParallelFuseJudge | null;
  plan: ParallelRunPlan | null;
};

export type ParallelComposerModelInput = Omit<ParallelModel, 'count'>;

const variantId = (index: number): string => String.fromCharCode(65 + index);

const runTitleFrom = (text: string): string => {
  const line = text.split('\n').map((entry) => entry.trim()).find(Boolean) ?? '';
  return line.replace(/^[#>*\-\s]+/, '').slice(0, 80).trim();
};

const countParallelRuns = (state: ParallelComposerState): number => (
  state.variants.reduce((total, variant) => total + variant.models.reduce((sum, model) => sum + model.count, 0), 0)
);

export function useParallelComposer(input: {
  enabled: boolean;
  draftOpen: boolean;
  draftProjectId: string | null;
  text: ComposerText;
  setMessage: (text: string, options?: { otherDraft?: boolean }) => void;
}) {
  const { t } = useI18n();
  const { enabled, draftOpen, draftProjectId, text: composerText, setMessage } = input;
  const [state, setState] = React.useState<ParallelComposerState | null>(null);
  const [isLaunching, setIsLaunching] = React.useState(false);
  const launching = React.useRef<{ live: ParallelComposerState } | null>(null);

  const enter = React.useCallback((text = '', isolate = false, plan: ParallelRunPlan | null = null) => {
    if (launching.current) return;
    const config = useConfigStore.getState();
    const providerID = config.currentProviderId;
    const modelID = config.currentModelId;
    const displayName = config.providers.find((provider) => provider.id === providerID)?.models.find((model) => model.id === modelID)?.name;
    const seed: ParallelModel[] = providerID && modelID && !isAutoModel(providerID, modelID)
      ? [{ ...captureDirectory({ providerID, modelID, displayName: displayName || undefined, variant: config.currentVariant || undefined }), count: 1 }]
      : [];
    if (text) setMessage(text);
    setState({ variants: [{ id: 'A', text: '', models: seed }], active: 0, isolate, baseBranch: '', setupCommands: null, fuse: null, plan });
  }, [setMessage]);

  const exit = React.useCallback(() => {
    if (!launching.current) setState(null);
  }, []);

  React.useEffect(() => {
    if (!enabled || !draftOpen) {
      setState(null);
      setIsLaunching(false);
    }
    return () => { launching.current = null; };
  }, [draftOpen, enabled]);

  const request = useUIStore((store) => store.parallelComposerRequest);
  React.useEffect(() => {
    if (!request || !enabled || !draftOpen || isLaunching) return;
    useUIStore.getState().consumeParallelComposerRequest(request.id);
    enter(request.prompt, request.isolate, request.plan);
  }, [draftOpen, enabled, enter, isLaunching, request]);

  const update = React.useCallback((recipe: (current: ParallelComposerState) => ParallelComposerState) => {
    if (!launching.current) setState((current) => (current ? recipe(current) : current));
  }, []);

  const updateActiveModels = React.useCallback((recipe: (models: ParallelModel[]) => ParallelModel[]) => {
    update((current) => ({
      ...current,
      variants: current.variants.map((variant, index) => (index === current.active ? { ...variant, models: recipe(variant.models) } : variant)),
    }));
  }, [update]);

  const addModel = React.useCallback((model: ParallelComposerModelInput) => {
    if (isAutoModel(model.providerID, model.modelID)) return;
    updateActiveModels((models) => {
      const existing = models.findIndex((entry) => entry.providerID === model.providerID && entry.modelID === model.modelID && entry.variant === model.variant);
      if (existing >= 0) return models.map((entry, index) => (index === existing ? { ...entry, count: entry.count + 1 } : entry));
      return [...models, { ...captureDirectory(model), count: 1 }];
    });
  }, [updateActiveModels]);

  const setModelVariant = React.useCallback((index: number, variant: string | undefined) => {
    updateActiveModels((models) => {
      const target = models[index];
      if (!target) return models;
      const twin = models.findIndex((entry, i) => i !== index && entry.providerID === target.providerID && entry.modelID === target.modelID && entry.variant === variant);
      if (twin < 0) return models.map((entry, i) => (i === index ? { ...entry, variant } : entry));
      return models.flatMap((entry, i) => (i === index ? [] : i === twin ? [{ ...entry, count: entry.count + target.count }] : [entry]));
    });
  }, [updateActiveModels]);

  const incrementModel = React.useCallback((index: number) => {
    updateActiveModels((models) => models.map((entry, i) => (i === index ? { ...entry, count: entry.count + 1 } : entry)));
  }, [updateActiveModels]);

  const decrementModel = React.useCallback((index: number) => {
    updateActiveModels((models) => models.flatMap((entry, i) => {
      if (i !== index) return [entry];
      return entry.count > 1 ? [{ ...entry, count: entry.count - 1 }] : [];
    }));
  }, [updateActiveModels]);

  const addVariant = React.useCallback(() => {
    if (!state || launching.current) return;
    update((current) => {
      const variants = current.variants.map((variant, index) => (index === current.active ? { ...variant, text: composerText.get() } : variant));
      const source = variants[current.active];
      const next: ParallelVariant = { id: variantId(variants.length), text: source.text, models: source.models.map((model) => ({ ...model })) };
      return { ...current, variants: [...variants, next], active: variants.length };
    });
    setMessage(composerText.get(), { otherDraft: true });
  }, [composerText, setMessage, state, update]);

  const switchVariant = React.useCallback((target: number) => {
    const pending = launching.current;
    const current = pending?.live ?? state;
    if (!current || target === current.active || !current.variants[target]) return;
    const variants = current.variants.map((variant, index) => (index === current.active ? { ...variant, text: composerText.get() } : variant));
    const next = { ...current, variants, active: target };
    if (pending) pending.live = next;
    setState(next);
    setMessage(variants[target].text, { otherDraft: true });
  }, [composerText, setMessage, state]);

  const removeVariant = React.useCallback((target: number) => {
    const current = state;
    if (!current || launching.current || current.variants.length <= 1) return;
    const withText = current.variants.map((variant, index) => (index === current.active ? { ...variant, text: composerText.get() } : variant));
    const variants = withText.filter((_, index) => index !== target).map((variant, index) => ({ ...variant, id: variantId(index) }));
    const active = Math.min(target <= current.active && current.active > 0 ? current.active - 1 : current.active, variants.length - 1);
    setState({ ...current, variants, active });
    setMessage(variants[active].text, { otherDraft: target === current.active });
  }, [composerText, setMessage, state]);

  const setIsolate = React.useCallback((isolate: boolean) => update((current) => ({ ...current, isolate })), [update]);
  const setBaseBranch = React.useCallback((baseBranch: string) => update((current) => ({ ...current, baseBranch })), [update]);
  const setSetupCommands = React.useCallback((setupCommands: string[]) => update((current) => ({ ...current, setupCommands })), [update]);
  const setFuse = React.useCallback((fuse: ParallelFuseJudge | null) => update((current) => ({ ...current, fuse: fuse && captureDirectory(fuse) })), [update]);

  const performLaunch = React.useCallback(async (pending: { live: ParallelComposerState }) => {
    const current = pending.live;
    const variants = current.variants.map((variant, index) => (index === current.active ? { ...variant, text: composerText.get() } : variant));
    const ready = variants.filter((variant) => variant.text.trim() && variant.models.length > 0);
    if (ready.length !== variants.length) {
      toast.error(t('chat.parallel.toast.incomplete'));
      return;
    }
    const devin = parallelDevin(current);
    const prompts = variants.map((variant) => variant.text).join('\n');
    const cited = attachmentsCitedIn(prompts, useInputStore.getState().attachedFiles);
    if (devin) {
      const warning = devinFileWarning(t, devin.displayName, cited);
      if (warning || useSessionGoalArmStore.getState().armed) {
        toast.error(warning ?? t('chat.devin.goalBlocked'));
        return;
      }
    }
    const target = activeSpaceTarget();
    const place = parallelRunPlaceOf(target);
    if (place.kind === 'preparing') {
      toast.info(t('spaces.draft.preparing'));
      return;
    }
    const stopped = stoppedSpaceOfTarget(target);
    if (stopped) {
      toast.error(stoppedSpaceText(t, stopped.reason), stopped.start
        ? { action: { label: t('spaces.actions.start'), onClick: () => { void runSpaceAction(stopped.spaceId, 'start'); } } }
        : undefined);
      return;
    }
    const providerIds = variants.flatMap((variant) => variant.models.map((model) => model.providerID)).concat(current.fuse?.providerID ?? []);
    if (providerIds.some((providerId) => refuseSpaceModel(t, target, providerId))) return;
    const spaceDirectory = place.kind === 'space' ? place.directory : undefined;
    const projects = useProjectsStore.getState();
    const projectId = draftProjectId ?? projects.activeProjectId;
    if (!projectId || !projects.projects.some((project) => project.id === projectId)) {
      toast.error(t('multirun.launcher.project.empty'));
      return;
    }
    const projectPath = spaceDirectory ?? projects.projects.find(project => project.id === projectId)?.path;
    const changedDirectory = (source?: string | null) => Boolean(source && normalizePath(source) !== normalizePath(projectPath));
    const picks: ParallelFuseJudge[] = variants.flatMap(variant => variant.models);
    if (current.fuse) picks.push(current.fuse);
    if (devin && (current.isolate || changedDirectory(target.directory)
      || picks.some(pick => pick.providerID === 'devin' && changedDirectory(pick.sourceDirectory)))) {
      toast.error(t('chat.devin.sameFolder'));
      return;
    }
    if (projectId !== projects.activeProjectId) projects.setActiveProjectIdOnly(projectId);

    const title = runTitleFrom(variants[0].text) || t('chat.parallel.defaultTitle');
    const draftKey = useInputStore.getState().attachmentDraftKey;
    const isLaunchRuntime = captureRuntimeInstance();
    const stillHere = () => launching.current === pending && isLaunchRuntime() && useInputStore.getState().attachmentDraftKey === draftKey;
    const { getModelMetadata } = useConfigStore.getState();
    const inputs = variants.flatMap(({ models }) => models.flatMap(({ providerID, modelID }) =>
      directAttachmentInputs(getModelMetadata(providerID, modelID))));
    const held = await saveAttachmentsHeldForSend(null, projectPath, cited, t, inputs, devin?.providerID);
    if (held === 'stopped' || !stillHere()) return;
    const submittedFiles = useInputStore.getState().attachedFiles;
    const attachments = attachmentsCitedIn(prompts, submittedFiles);
    if (devin && (attachments.length || useSessionGoalArmStore.getState().armed)) {
      toast.error(devinFileWarning(t, devin.displayName, attachments) ?? t('chat.devin.goalBlocked'));
      return;
    }
    const config = useConfigStore.getState();
    const ui = useUIStore.getState();
    const params: CreateMultiRunParams = {
      name: title,
      title,
      groups: variants.map((variant) => ({
        prompt: variant.text.trim(),
        models: variant.models.flatMap((model) => Array.from({ length: model.count }, () => ({
          providerID: model.providerID,
          modelID: model.modelID,
          variant: model.variant,
          displayName: model.displayName,
        }))),
      })),
      agent: config.currentAgentName || undefined,
      spaceDirectory,
      isolateRuns: current.isolate && !spaceDirectory,
      worktreeBaseBranch: current.isolate && !spaceDirectory ? current.baseBranch || undefined : undefined,
      files: attachments.length > 0
        ? attachments.map((file) => ({ mime: file.mimeType, filename: attachmentWireName(file), url: file.dataUrl, size: file.size }))
        : undefined,
      setupCommands: current.isolate && !spaceDirectory ? current.setupCommands?.filter((command) => command.trim()) : undefined,
      autoFusion: current.fuse
        ? { providerID: current.fuse.providerID, modelID: current.fuse.modelID, variant: current.fuse.variant, agent: config.currentAgentName || undefined }
        : undefined,
      goal: useSessionGoalArmStore.getState().armed
        ? { tokenBudget: ui.sessionGoalDefaultBudgetEnabled ? ui.sessionGoalDefaultBudget : null }
        : undefined,
    };

    const result = await useMultiRunStore.getState().createMultiRun(devin ? { ...params, sourceDirectory: projectPath } : params);
    if (!stillHere()) return;
    if (!result) {
      toast.error(useMultiRunStore.getState().error ?? t('chat.parallel.toast.failed'));
      return;
    }
    const { live } = pending;
    const remaining: ParallelVariant[] = [];
    let active = 0;
    live.variants.forEach((variant, index) => {
      const text = index === live.active ? composerText.get() : variant.text;
      if (text === variants[index].text) return;
      if (index === live.active) active = remaining.length;
      remaining.push({ id: variantId(remaining.length), text, models: [] });
    });
    const failures = result.failures;
    if (failures?.length) {
      toast.error(t('chat.devin.checkRuns'));
      variants.forEach((variant, index) => {
        const failed = failures.filter(item => item.group === index);
        if (!failed.length) return;
        const models = variant.models.flatMap(model => {
          const count = failed.filter(item => !item.uncertain && item.model.providerID === model.providerID
            && item.model.modelID === model.modelID && item.model.variant === model.variant).length;
          return count ? [{ ...model, count }] : [];
        });
        remaining.push({ id: variantId(remaining.length), text: variant.text, models });
      });
    } else {
      if (result.failedCount > 0) toast.error(t('multirun.launcher.toast.partialFailure', { failed: result.failedCount }));
      if (current.plan && result.firstSessionId) void useProjectContextStore.getState().linkPlanSession(current.plan.projectRef, current.plan.planId, result.firstSessionId);
      if (params.goal) useSessionGoalArmStore.getState().setArmed(false);
    }
    if (remaining.length) {
      setState({ ...current, variants: remaining, active });
      if (composerText.get() !== remaining[active].text) setMessage(remaining[active].text, { otherDraft: true });
      return;
    }
    setState(null);
    setMessage('');
    const inputStore = useInputStore.getState();
    if (inputStore.attachedFiles.some(file => !submittedFiles.includes(file))) return;
    inputStore.clearAttachedFiles();
    useUIStore.getState().setRunOverviewKey(result.groupKey);
  }, [composerText, draftProjectId, setMessage, t]);

  const launch = React.useCallback(async () => {
    if (!state || launching.current) return;
    const pending = { live: state };
    launching.current = pending;
    setIsLaunching(true);
    try {
      await performLaunch(pending);
    } finally {
      if (launching.current === pending) {
        launching.current = null;
        setIsLaunching(false);
      }
    }
  }, [performLaunch, state]);

  return {
    state,
    isActive: state !== null,
    isLaunching,
    runCount: state ? countParallelRuns(state) : 0,
    enter,
    exit,
    addModel,
    setModelVariant,
    incrementModel,
    decrementModel,
    addVariant,
    switchVariant,
    removeVariant,
    setIsolate,
    setBaseBranch,
    setSetupCommands,
    setFuse,
    launch,
  };
}

export type ParallelComposer = ReturnType<typeof useParallelComposer>;

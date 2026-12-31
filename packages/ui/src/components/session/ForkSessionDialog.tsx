import React from 'react';
import { Button, ButtonFeedback } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ProseTextarea } from '@/components/ui/prose-field';
import { CheckboxLabel } from '@/components/session/CheckboxLabel';
import { ModelSelector } from '@/components/sections/agents/ModelSelector';
import { AgentSelector } from '@/components/sections/commands/AgentSelector';
import { ThinkingPill } from '@/components/session/ThinkingPill';
import { selectCatalogLoadedForDirectory, selectProvidersForDirectory, useConfigStore } from '@/stores/useConfigStore';
import { useAgentsStore } from '@/stores/useAgentsStore';
import { isPrimaryMode } from '@/components/chat/mobileControlsUtils';
import { EXECUTION_FORK_DEFAULT_INSTRUCTIONS, EXECUTION_FORK_GOAL_INSTRUCTIONS } from '@/lib/messages/executionMeta';
import { useI18n } from '@/lib/i18n';
import { isVSCodeRuntime } from '@/lib/desktop';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { modelForSpaceOffer, spaceOfferAllows, useSpaceModelOffer } from '@/lib/spaces/space-model-offer';
import { traitsOf } from '@/lib/locations/traits';
import { modelVariantNames } from '@/lib/modelVariants';
import { useSpacesStore } from '@/lib/spaces/spaces-store';
import { isDevinWorker } from '@/lib/sessionOperatorChild';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';

export type ForkSessionExecution = {
  providerID: string;
  modelID: string;
  variant: string;
  agent: string;
  instructions: string;
  createWorktree?: boolean;
  runAsGoal?: boolean;
};

type ForkSessionDialogProps = {
  onOpenChange: (open: boolean) => void;
  projectDirectory: string | null;
  sourceSessionId: string | null;
  worktreeProjectDirectory: string | null;
  submitting?: boolean;
  onConfirm: (execution: ForkSessionExecution) => Promise<void> | void;
};

export function ForkSessionDialog(props: ForkSessionDialogProps) {
  const { t } = useI18n();
  const { onOpenChange, projectDirectory, sourceSessionId, worktreeProjectDirectory, submitting = false, onConfirm } = props;
  const metadataProjectDirectory = useSessionUIStore((state) => (
    sourceSessionId ? state.worktreeMetadata.get(sourceSessionId)?.projectDirectory ?? null : null
  ));
  const resolvedWorktreeProjectDirectory = metadataProjectDirectory ?? worktreeProjectDirectory;
  const git = useRuntimeAPIs().git;
  const isGitRepository = useIsGitRepo(resolvedWorktreeProjectDirectory);
  const ensureGitStatus = useGitStore((state) => state.ensureStatus);

  const loadProviders = useConfigStore((state) => state.loadProviders);
  const loadConfigAgents = useConfigStore((state) => state.loadAgents);
  const loadAgentsStoreAgents = useAgentsStore((state) => state.loadAgents);
  const directory = projectDirectory ?? undefined;
  const providers = useConfigStore((state) => selectProvidersForDirectory(state, directory));
  const catalogLoaded = useConfigStore((state) => selectCatalogLoadedForDirectory(state, 'models', directory));
  const [catalogCheck, setCatalogCheck] = React.useState<{ directory: string | null; failed: boolean } | null>(null);
  const currentProviderID = useConfigStore((state) => state.currentProviderId);
  const currentModelID = useConfigStore((state) => state.currentModelId);
  const currentVariant = useConfigStore((state) => state.currentVariant || '');
  const currentAgentName = useConfigStore((state) => state.currentAgentName || '');

  const [providerID, setProviderID] = React.useState(currentProviderID);
  const [modelID, setModelID] = React.useState(currentModelID);
  const [variant, setVariant] = React.useState(currentVariant);
  const [agent, setAgent] = React.useState(currentAgentName);
  const [instructions, setInstructions] = React.useState(EXECUTION_FORK_DEFAULT_INSTRUCTIONS);
  const [createWorktree, setCreateWorktree] = React.useState(false);
  const [runAsGoal, setRunAsGoal] = React.useState(false);
  const showCreateWorktree = !isVSCodeRuntime() && isGitRepository === true && !traitsOf(projectDirectory).isolated && !traitsOf(resolvedWorktreeProjectDirectory).isolated;
  const showRunAsGoal = React.useMemo(() => !isVSCodeRuntime(), []);

  const handleToggleRunAsGoal = React.useCallback((next: boolean) => {
    setRunAsGoal(next);
    setInstructions((current) => {
      if (next && current === EXECUTION_FORK_DEFAULT_INSTRUCTIONS) return EXECUTION_FORK_GOAL_INSTRUCTIONS;
      if (!next && current === EXECUTION_FORK_GOAL_INSTRUCTIONS) return EXECUTION_FORK_DEFAULT_INSTRUCTIONS;
      return current;
    });
  }, []);

  const spaceTarget = React.useMemo(() => ({ requestId: null, directory: projectDirectory }), [projectDirectory]);
  const offer = useSpaceModelOffer(spaceTarget);

  const spaceRunning = useSpacesStore((state) => !offer || state.journey?.get(offer.spaceId)?.state === 'running');

  React.useEffect(() => {
    let current = true;
    setCatalogCheck(null);
    const finish = (failed: boolean) => {
      if (current) setCatalogCheck({ directory: projectDirectory, failed });
    };
    void loadProviders({ directory: projectDirectory, source: 'forkSessionDialog' }).then(() => finish(false), () => finish(true));
    void loadConfigAgents({ directory: projectDirectory });
    void loadAgentsStoreAgents();
    return () => { current = false; };
  }, [loadProviders, loadConfigAgents, loadAgentsStoreAgents, projectDirectory]);

  React.useEffect(() => {
    if (!resolvedWorktreeProjectDirectory || !git) return;
    void ensureGitStatus(resolvedWorktreeProjectDirectory, git);
  }, [ensureGitStatus, git, resolvedWorktreeProjectDirectory]);

  React.useEffect(() => {
    if (providerID === 'devin' || providers.length === 0) return;
    if (offer?.held && !spaceOfferAllows(offer, providerID)) {
      const usable = modelForSpaceOffer(offer, providers);
      setProviderID(usable?.providerId ?? '');
      setModelID(usable?.modelId ?? '');
      setVariant('');
      return;
    }
    if (providerID && modelID) return;

    const provider = providers.find((item) => item.id === providerID) ?? providers.find((item) => item.id !== 'devin');
    if (!provider) return;
    const models = provider.models;
    const hasModel = models.some((item) => item.id === modelID);
    const fallbackModelID = models[0]?.id ?? '';

    setProviderID(provider.id);
    setModelID(hasModel ? modelID : fallbackModelID);
    setVariant('');
  }, [offer, providers, providerID, modelID]);

  const agentFilter = React.useCallback((candidate: { mode?: string }) => isPrimaryMode(candidate.mode), []);

  const provider = providers.find((item) => item.id === providerID);
  const model = provider?.models.find((item) => item.id === modelID);
  const isDevin = providerID === 'devin';
  const variantOptions = modelVariantNames(model);
  const hasVariantOptions = variantOptions.length > 0;
  const checkingDevin = isDevin && Boolean(projectDirectory) && catalogCheck?.directory !== projectDirectory;
  const devinUnavailable = isDevin && (!projectDirectory || catalogCheck?.failed || !catalogLoaded || provider?.activation !== 'enabled'
    || !model?.enabled || model.devin?.modelID !== modelID || (variant !== '' && variant !== 'default')
    || !spaceRunning || offer?.held === null || !spaceOfferAllows(offer, providerID));

  React.useEffect(() => {
    if (isDevin || hasVariantOptions || !variant) return;
    setVariant('');
  }, [isDevin, hasVariantOptions, variant]);

  const worker = useGlobalSessionsStore((state) => Boolean(sourceSessionId && isDevinWorker(state.entityById.get(sourceSessionId))));
  const unsupported = isDevin && ((showCreateWorktree && createWorktree) || (showRunAsGoal && runAsGoal));
  const canConfirm = !worker && !unsupported && !checkingDevin && !devinUnavailable &&
    providerID.trim().length > 0 && modelID.trim().length > 0 && instructions.trim().length > 0;

  const handleSubmit = React.useCallback(() => {
    if (!canConfirm || submitting) return;
    void onConfirm({
      providerID,
      modelID,
      variant,
      agent,
      instructions,
      createWorktree: showCreateWorktree && createWorktree,
      runAsGoal: showRunAsGoal && runAsGoal,
    });
  }, [canConfirm, submitting, onConfirm, providerID, modelID, variant, agent, instructions, showCreateWorktree, createWorktree, showRunAsGoal, runAsGoal]);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSubmit]);

  return (
    <Dialog open onOpenChange={(nextOpen) => { if (!submitting) onOpenChange(nextOpen); }}>
      <DialogContent className="max-w-md overflow-visible">
        <DialogHeader>
          <DialogTitle>{t('chat.messageBody.actions.startNewSession')}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="typography-meta font-medium text-muted-foreground">{t('chat.modelControls.model')}</span>
            <ModelSelector
              providerId={providerID}
              modelId={modelID}
              className="max-w-[320px] justify-between"
              dropdownPortalToBody
              directory={directory}
              spaceDirectory={projectDirectory}
              variant={isDevin ? variant : undefined}
              onChange={(nextProviderID, nextModelID) => {
                setProviderID(nextProviderID);
                setModelID(nextModelID);
                setVariant('');
              }}
            />
            {(worker || isDevin) && (
              <span role="status" className="min-h-lh typography-meta text-muted-foreground">
                {worker ? t('chat.devin.workerFork') : unsupported ? t('chat.devin.forkOptions')
                  : checkingDevin ? t('common.loading') : devinUnavailable ? t('chat.devin.selectionUnavailable') : null}
              </span>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="typography-meta font-medium text-muted-foreground">{t('sessions.scheduledTasks.editor.thinkingLevel.label')}</span>
            <ThinkingPill
              value={variant}
              options={variantOptions}
              disabled={!hasVariantOptions}
              onChange={setVariant}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="typography-meta font-medium text-muted-foreground">{t('sessions.scheduledTasks.editor.agent.label')}</span>
            <AgentSelector
              agentName={agent}
              filter={agentFilter}
              dropdownPortalToBody
              onChange={setAgent}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="typography-meta font-medium text-muted-foreground">{t('chat.messageBody.forkDialog.instructions.label')}</span>
            <ProseTextarea
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder={t('chat.messageBody.forkDialog.instructions.placeholder')}
              hasError={instructions.trim().length === 0}
              disabled={submitting}
            />
          </div>
        </div>

        <div className={`flex items-center gap-3 ${showCreateWorktree || showRunAsGoal ? 'justify-between' : 'justify-end'}`}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
            {showCreateWorktree ? (
              <CheckboxLabel checked={createWorktree} onChange={setCreateWorktree} disabled={submitting}>
                {t('chat.messageBody.forkDialog.createWorktree')}
              </CheckboxLabel>
            ) : null}
            {showRunAsGoal ? (
              <CheckboxLabel checked={runAsGoal} onChange={handleToggleRunAsGoal} disabled={submitting} ariaLabel={t('sessions.scheduledTasks.editor.goal.aria')}>
                {t('sessions.scheduledTasks.editor.goal.label')}
              </CheckboxLabel>
            ) : null}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={submitting}>
              {t('rightSidebar.contextNotesTodo.sendDialog.actions.cancel')}
            </Button>
            <Button size="sm" onClick={handleSubmit} disabled={!canConfirm || submitting} aria-busy={submitting}>
              <ButtonFeedback state={submitting ? 'pending' : null}>{t('rightSidebar.contextNotesTodo.sendDialog.actions.send')}</ButtonFeedback>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

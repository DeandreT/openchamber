import { asNonEmptyString } from '../shared/guards.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import { OpenChamberControlError } from './error.js';

export function checkWorkerRequest(action: string, input: ControlInput, options: ControlOptions, canDeliver: boolean) {
  if (action === 'session.create' && input.ownWork === true && asNonEmptyString(input.model)?.startsWith('devin/')) {
    throw new OpenChamberControlError('Use models.resolveWorkers and workerRef in the same local directory.', 400);
  }
  if (action !== 'models.resolveWorkers' && input.workerRef == null) return;
  if (options.hubCaller || options.startedByExtension || input.target != null || input.projectId != null || input.directory != null
    || input.worktree != null || input.pullRequest != null || input.remoteOwner != null || !options.contextSessionId) {
    throw new OpenChamberControlError('Resolve and start Devin workers in the calling session’s local directory.', 400);
  }
  if (action === 'models.resolveWorkers') return options.contextSessionId;
  if (action !== 'session.create' || input.ownWork !== true || !asNonEmptyString(input.prompt) || input.returnResult === false || input.wait === true
    || !canDeliver || input.model != null || input.agent != null || input.variant != null || input.goal === true || input.goalTokenBudget != null) {
    throw new OpenChamberControlError('Use workerRef with ownWork, prompt and result delivery. Omit model, agent, variant and goal.', 400);
  }
}

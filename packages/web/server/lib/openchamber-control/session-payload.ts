import { asNonEmptyString, isBoolean } from '../shared/guards.js';
import type { SessionPayload } from '../openchamber-sessions/routes.js';
import type { ControlInput } from './contracts.js';

export function sessionPayload(input: ControlInput, directory: string | null): SessionPayload {
  const payload: SessionPayload = {};
  if (directory) payload.directory = directory;
  for (const field of ['projectId', 'title', 'prompt', 'model', 'agent', 'variant', 'messageId'] as const) {
    const value = asNonEmptyString(input[field]);
    if (value) payload[field] = value;
  }
  if (input.goal === true) payload.goal = true;
  if (input.goalTokenBudget !== undefined) payload.goalTokenBudget = input.goalTokenBudget;
  const name = asNonEmptyString(input.worktree);
  const existingBranch = asNonEmptyString(input.existingBranch);
  if (name || input.pullRequest !== undefined || existingBranch) {
    const branchName = asNonEmptyString(input.branch);
    const startRef = asNonEmptyString(input.startRef);
    payload.worktree = {
      ...(name && { name }), ...(branchName && { branchName }),
      ...(startRef && { startRef }), ...(existingBranch && { existingBranch }),
    };
  }
  if (isBoolean(input.setUpstream)) payload.setUpstream = input.setUpstream;
  if (input.pullRequest !== undefined) payload.pullRequest = input.pullRequest;
  return payload;
}

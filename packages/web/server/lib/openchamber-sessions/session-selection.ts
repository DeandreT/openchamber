import { asNonEmptyString } from '../shared/guards.js';
import type { ModelSelection } from './catalog-models.js';
import type { SessionClient } from './opencode-client-contract.js';

export interface Selection {
  model: ModelSelection | null;
  agent: string | null | undefined;
  variant: string | null | undefined;
}

type Target = { client: SessionClient; sessionID: string };

export async function fetchSessionSelection({ client, sessionID }: Target): Promise<Selection | null> {
  const session = await client.session.get({ sessionID }).catch(() => null);
  if (!session || session.id !== sessionID) return null;
  const providerID = asNonEmptyString(session.model?.providerID);
  const modelID = asNonEmptyString(session.model?.id);
  if (providerID === 'devin' && !modelID) return null;
  return {
    model: providerID && modelID ? { providerID, modelID } : null,
    agent: asNonEmptyString(session.agent),
    variant: asNonEmptyString(session.model?.variant),
  };
}

export async function applySessionSelection({ client, sessionID, model, agent, variant }: Selection & Target) {
  if (model) {
    const selected = { id: model.modelID, providerID: model.providerID };
    await client.session.switchModel({ sessionID, model: variant ? { ...selected, variant } : selected });
  }
  if (agent) await client.session.switchAgent({ sessionID, agent });
}

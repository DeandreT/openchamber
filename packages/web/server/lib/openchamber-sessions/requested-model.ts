import { asNonEmptyString, isRecord } from '../shared/guards.js';
import { assertDevinRoute } from './devin-selection.js';
import { devinModelID } from '../devin/display.js';
import { isAutoModel } from '../routing/defaults.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';

interface ModelReference { model?: unknown; providerID?: unknown; modelID?: unknown; variant?: unknown }

export const EMPTY_SESSION_AUTO_ERROR = 'Auto cannot be selected for an empty session; provide a prompt or a specific model';

export const splitModel = (value: string | null | undefined) => {
  const model = asNonEmptyString(value);
  if (!model) return null;
  if (model === 'devin' || model === 'devin/') return { providerID: 'devin', modelID: '' };
  const slashIndex = model.indexOf('/');
  if (slashIndex <= 0 || slashIndex === model.length - 1) return null;
  return {
    providerID: model.slice(0, slashIndex),
    modelID: model.slice(slashIndex + 1),
  };
};

export const resolveRequestedModel = (payload: ModelReference) => {
  const model = splitModel(asNonEmptyString(payload?.model));
  const providerID = asNonEmptyString(payload?.providerID);
  const modelID = asNonEmptyString(payload?.modelID);
  if (!providerID && !model && devinModelID.safeParse(modelID).success) {
    throw new OpenChamberControlError('Provide the Devin provider and model together.', 400);
  }
  if (model?.providerID === 'devin' || providerID === 'devin'
    || (isRecord(payload?.model) && payload.model.providerID === 'devin')) {
    if ((payload.model != null && model?.providerID !== 'devin') || (providerID && providerID !== 'devin')
      || (modelID && model && modelID !== model.modelID)) {
      throw new OpenChamberControlError('Provide one exact Devin model reference.', 400);
    }
    if (payload.variant != null && payload.variant !== 'default') {
      throw new OpenChamberControlError('Choose the Devin model that includes the requested effort.', 400);
    }
    assertDevinRoute(model?.modelID ?? modelID ?? '', asNonEmptyString(payload.variant));
  }
  return model ?? (providerID && modelID ? { providerID, modelID } : null);
};

export const assertEmptySessionModel = (payload: ModelReference, model: ReturnType<typeof resolveRequestedModel>) => {
  if (!model && [payload.model, payload.providerID, payload.modelID].some((value) => value != null && value !== '')) {
    throw new OpenChamberControlError("model must be a 'provider/model' reference, or providerID with modelID", 400);
  }
  if (isAutoModel(model)) throw new OpenChamberControlError(EMPTY_SESSION_AUTO_ERROR, 400);
};

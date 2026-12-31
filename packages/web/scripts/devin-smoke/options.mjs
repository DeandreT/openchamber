import assert from 'node:assert/strict';

export const editedQueueText = 'queue-edited "a+b" & 50% #1 ? `literal` <tag> \\file\nمرحبا 🌍';
export const fusionLabel = 'Fusion (Gemini 4 Neon XHigh + SWE-2.1 Medium)';
export const listing = { families: [{
  family_uid: 'fixture', family_label: 'Fixture', variants: [{
    model_uid: 'fixture-xhigh', label: 'Fixture XHigh', max_context_tokens: 100000, max_output_tokens: 8000,
    cost_summary: '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output',
  }],
}, {
  family_uid: 'gemini-4-neon', slug: 'gemini-4-neon', family_label: 'Gemini 4 Neon', variants: [
    { model_uid: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' },
    { model_uid: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh',
      cost_summary: '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output' },
  ],
}, {
  family_uid: 'fusion', family_label: 'Fusion', variants: [{
    model_uid: 'fusion-gemini-4-neon-xhigh-sidekick-swe-2-1-medium', label: fusionLabel,
    cost_summary: '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output · $0.5 / 1M Sidekick input · $0.05 / 1M Sidekick cached input · $2.5 / 1M Sidekick output',
  }],
}] };

function select(id, currentValue, choices) {
  return { id, category: id, type: 'select', name: id, currentValue,
    options: Object.entries(choices).map(([value, name]) => ({ value, name })) };
}

function representative(mode, mismatch, record, level) {
  const model = select('model', 'gemini-4-neon-high', { 'gemini-4-neon-high': 'Gemini 4 Neon' });
  const effort = select('thought_level', mismatch ? 'high' : level, {
    low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh',
  });
  const fields = [mode, model, effort];
  return {
    fields,
    set(params, sessionId) {
      if (mode.currentValue === 'accept-edits') {
        assert.deepEqual(params, { sessionId, configId: 'mode', value: 'ask' });
        mode.currentValue = 'ask';
        for (const field of fields) record(`readback:${field.id}=${field.currentValue}`);
        return;
      }
      assert.ok(mismatch);
      assert.deepEqual(params, { sessionId, configId: 'thought_level', value: 'xhigh' });
      record('readback:ignored-xhigh=high');
    },
    verify() {
      assert.deepEqual(fields.map(field => field.currentValue), ['ask', 'gemini-4-neon-high', level]);
    },
  };
}

export function selectors(scenario, record) {
  const literal = scenario === 'literal' || scenario === 'hold-model';
  const target = literal ? 'fixture-xhigh' : 'fixture';
  const mode = select('mode', 'accept-edits', { 'accept-edits': 'Accept edits', ask: 'Ask' });
  if (scenario.startsWith('representative')) return representative(mode, scenario === 'representative-mismatch', record, scenario === 'representative-low' ? 'low' : 'xhigh');
  const model = select('model', 'default', { default: 'Default', [target]: literal ? 'Fixture XHigh' : 'Fixture' });
  const effort = select('thought_level', 'medium', { medium: 'Medium', xhigh: 'XHigh' });
  const fields = literal ? [mode, model] : [mode, model, effort];
  const values = ['ask', target, 'xhigh'];
  let index = 0;
  return {
    fields,
    set(params, sessionId) {
      const field = fields[index];
      assert.ok(field);
      assert.deepEqual(params, { sessionId, configId: field.id, value: values[index] });
      index++;
      if (!(scenario === 'unsafe' && field === mode) && !(scenario === 'mismatch' && field === effort)) {
        field.currentValue = params.value;
      }
      if (scenario === 'label' && field === effort) model.options[1].name = 'Another family';
      record(`readback:${field.id}=${field.currentValue}`);
      if (scenario === 'label' && field === effort) record('readback:label-mismatch');
    },
    verify() {
      assert.equal(mode.currentValue, 'ask');
      assert.equal(model.currentValue, target);
      if (!literal) assert.equal(effort.currentValue, 'xhigh');
      assert.ok(literal || scenario === 'split');
    },
  };
}

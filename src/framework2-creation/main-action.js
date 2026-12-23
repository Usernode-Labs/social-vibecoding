'use strict';

// A deliberately small vocabulary. No code, arbitrary selectors, URLs,
// creator data or example values are supplied to the browser by a plan.
const string = { type: 'string' };
const schema = {
  type: 'object', additionalProperties: false,
  properties: {
    open: string, fields: { type: 'array', items: {
      type: 'object', additionalProperties: false, properties: { label: string, type: string },
      required: ['label', 'type'],
    } },
    submit: string, transition: string, result: string,
  },
  required: ['open', 'fields', 'submit', 'transition', 'result'],
};

function withAction(base) {
  return { ...base, properties: { ...base.properties, main_action: schema }, required: [...base.required, 'main_action'] };
}

const guidance = [
  'For the first workflow that saves data include one extra top-level main_action in the JSON.',
  'Use exact accessible names in the language of the plan. Use only labels, never personal data.',
  'Shape: {"open":"","fields":[{"label":"Name","type":"text"}],"submit":"Add","transition":"","result":""}.',
  'Pick the main action in the plan that remains valid for every offered answer. Do not invent features.',
  'Specify the button that opens the form (empty if already visible), 1-5 fields to fill, first a unique text name shown in the list, then text, date or number fields, and the submit button.',
  'For a planned state change include the button within that row and the new visible status text in that row after reload. Otherwise leave both empty.',
  'For an incompatible workflow use empty fields and empty strings. Leave all other planning rules unchanged.',
].join('\n');

function parse(value) {
  const label = s => typeof s === 'string' && s.length <= 64 && s === s.trim()
    && /^[\p{L}\p{N}\p{M} .,'’()?!+&%:/_-]*$/u.test(s);
  if (!value || ![value.open, value.submit, value.transition, value.result].every(label)
      || !value.submit || !!value.transition !== !!value.result
      || !Array.isArray(value.fields) || !value.fields.length || value.fields.length > 5
      || value.fields[0]?.type !== 'text') return null;
  const fields = [];
  for (const field of value.fields) {
    if (!field?.label || !label(field.label) || !['text', 'number', 'date'].includes(field.type)
        || fields.some(f => f.label === field.label)) return null;
    fields.push({ label: field.label, type: field.type });
  }
  const { open, submit, transition, result } = value;
  return { open, fields, submit, transition, result };
}

function property(value) {
  const mainAction = parse(value);
  return mainAction ? { mainAction } : {};
}

module.exports = { withAction, guidance, parse, property };

'use strict';

// The one versioned contract for a proposal's declared before/after changes.
// The author declares up to three changes; each names who is signed in (or
// `guest`, a visitor who is not), the screen sizes, where to start and the
// steps to reach it. This module is deliberately pure: routes, MCP tools and
// workers all call the same parser, so a declaration cannot become more
// permissive as it crosses a process boundary.

const { z } = require('zod');

const PLAN_VERSION = 1;
const MAX_STORIES = 3;
const MAX_VIEWPORTS = 2;
const MAX_STEPS = 40;
const MAX_TEXT = 1_000;
const MAX_LOCATOR_VALUE = 256;
const MAX_PATH = 512;

const IMPACTS = Object.freeze(['ui', 'motion', 'none']);
// `guest` is a browser that is not signed in: what a signed-out visitor sees.
// `invited_member` and `invited_member_listed` are Homeroom's own invited
// fixtures (#4437): private members without platform access, in two states,
// present only on the platform's own paired copies. `caught_up_member`
// (#7382) is Homeroom's own fixture member whose Needs you is empty, present
// only there too. `newcomer` and `newcomer_waitlist` (#4105) are accounts
// made a moment ago, in their first run with access and on the waitlist
// without it, present only there as well.
const PERSONAS = Object.freeze([
  'member', 'read_only_admin', 'full_admin', 'guest', 'invited_member', 'invited_member_listed', 'caught_up_member',
  'newcomer', 'newcomer_waitlist',
]);
const ANIMATIONS = Object.freeze(['none', 'steps', 'motion']);
const CONTROLLED_FAILURE_LABEL = 'Controlled test: deliberately block the declared API GET on both revisions.';
// A change whose visible result is a helper model's answer (a suggested
// name, title, summary) cannot be shot on copies that hold no model key.
// Its author declares one request and a fixed reply: the browser answers
// that request on both copies, and the reviewer sees that it did.
const CONTROLLED_REPLY_LABEL = "Controlled test: the declared request's answer is a fixed reply on both revisions.";
const CONTROLLED_REPLY_METHODS = Object.freeze(['GET', 'POST']);
const MAX_REPLY_BYTES = 16 * 1024;
const LOCATOR_KINDS = Object.freeze(['testId', 'role', 'label', 'placeholder', 'text', 'css']);
// A fixed shot (#7795): the address that opens the state, at most this many
// structured actions, and one element to shoot. Read by the shots' first pass
// (worker/shots-replay.js), which shoots it with no model.
const MAX_SHOT_ACTIONS = 5;
const SHOT_ACTION_KINDS = Object.freeze(['click', 'fill', 'press', 'scroll']);
const SHOT_KEY_RE = /^(?:(?:Control|Shift|Alt|Meta)\+){0,3}[A-Za-z0-9]{1,16}$/;

const ID_RE = /^[a-z0-9](?:[a-z0-9_-]{0,94}[a-z0-9])?$/;
const VIEWPORT_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ABSOLUTE_URL_RE = /^[a-z][a-z0-9+.-]*:/i;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/ig;
const CREDENTIAL_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/i,
  /\b(?:sk|gh[pousr]|github_pat|glpat|xox[baprs]|AIza)[-_][A-Za-z0-9_-]{12,}\b/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
]);

class VisibleChangesValidationError extends Error {
  constructor(issues) {
    const normalized = Array.isArray(issues) ? issues : [{ path: [], message: String(issues) }];
    super(normalized.map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length ? issue.path.join('.') : 'shots';
      return `${path}: ${issue.message}`;
    }).join('; '));
    this.name = 'VisibleChangesValidationError';
    this.code = 'invalid_visible_changes';
    this.issues = normalized.map((issue) => ({
      path: Array.isArray(issue.path) ? issue.path.map(String) : [],
      message: String(issue.message || 'Invalid value'),
    }));
  }
}

function singleLine(value) {
  return typeof value === 'string' && value.trim() === value
    && !CONTROL_RE.test(value) && !/[\r\n]/.test(value);
}

function textField(max = MAX_TEXT, min = 1) {
  return z.string().min(min).max(max).refine(singleLine, 'Must be a trimmed single line without control characters');
}

// Zod 3 checks array length but still parses every element on failure.
// Reject excessive collections before parsing entries and allocating their
// diagnostics. Keep the existing schema limits and validation-error shape.
function boundedArray(element, max, min = 0) {
  return z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > max) {
      ctx.addIssue({ code: z.ZodIssueCode.too_big, maximum: max,
        type: 'array', inclusive: true, fatal: true });
    }
    return value;
  }, z.array(element).min(min).max(max));
}

function validRelativePath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PATH) return false;
  if (!singleLine(value) || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false;
  if (ABSOLUTE_URL_RE.test(value) || /%2f%2f/i.test(value)) return false;
  try {
    const parsed = new URL(value, 'https://shots.invalid');
    return parsed.origin === 'https://shots.invalid'
      && !parsed.username && !parsed.password
      && ![...parsed.searchParams.keys()].some((key) => /^(?:token|access_token|auth|authorization|password|passwd|secret|api[_-]?key)$/i.test(key))
      && parsed.pathname.startsWith('/');
  } catch {
    return false;
  }
}

const relativePathSchema = z.string().max(MAX_PATH)
  .refine(validRelativePath, 'Must be one relative in-app path beginning with a single "/"')
  .refine((value) => {
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* malformed escapes are rejected by validRelativePath */ }
    return !credentialLike(value) && !credentialLike(decoded);
  }, 'Must not contain credentials, tokens, or non-fixture email addresses');

function validControlledFailurePath(value) {
  if (!validRelativePath(value) || !value.startsWith('/api/') || value.includes('*')) return false;
  try {
    const parsed = new URL(value, 'https://shots.invalid');
    return !parsed.hash && `${parsed.pathname}${parsed.search}` === value;
  } catch { return false; }
}

const controlledFailurePathSchema = relativePathSchema.refine(validControlledFailurePath,
  'Must be one exact, same-origin /api/ GET path (optional query, no fragment or wildcard)');

// The fixed reply's text as it is shown and sent: compact JSON. Null when
// the value does not serialise (a value with a throwing toJSON).
function replyBodyText(body) {
  try {
    const text = JSON.stringify(body);
    return typeof text === 'string' ? text : null;
  } catch { return null; }
}

// The body the author wrote, as JSON: one object or one list, at most
// MAX_REPLY_BYTES of UTF-8, and nothing that looks like a credential. It is
// the author's data, shown to reviewers as such, so the same check a path
// gets applies to its text.
const controlledReplyBodySchema = z.union([
  z.record(z.unknown()),
  z.array(z.unknown()),
]).superRefine((body, ctx) => {
  const text = replyBodyText(body);
  if (text == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be JSON an object or a list can hold' });
    return;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_REPLY_BYTES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom,
      message: `Must be at most ${MAX_REPLY_BYTES / 1024} KB of JSON` });
  }
  if (credentialLike(text)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom,
      message: 'Must not contain credentials, tokens, or non-fixture email addresses' });
  }
});

// One request, one fixed answer: an exact same-origin /api/ path, GET or
// POST, answered with status 200 and this JSON body on both copies. Doing
// it in the browser keeps both builds free of a fake and of a model key.
const controlledReplySchema = z.object({
  path: relativePathSchema.refine(validControlledFailurePath,
    'Must be one exact, same-origin /api/ GET or POST path (optional query, no fragment or wildcard)'),
  method: z.enum(CONTROLLED_REPLY_METHODS),
  body: controlledReplyBodySchema,
}).strict();

function credentialLike(value, fixtureDomains = ['example.test', 'example.invalid', 'test.invalid']) {
  const text = String(value || '');
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) return true;
  EMAIL_RE.lastIndex = 0;
  let match;
  while ((match = EMAIL_RE.exec(text))) {
    if (!fixtureDomains.includes(String(match[1]).toLowerCase())) return true;
  }
  return false;
}

const locatorSchema = z.union([
  z.object({ by: z.literal('testId'), value: textField(MAX_LOCATOR_VALUE) }).strict(),
  z.object({
    by: z.literal('role'),
    role: textField(64),
    name: textField(MAX_LOCATOR_VALUE).optional(),
    exact: z.boolean().optional().default(true),
  }).strict(),
  z.object({ by: z.literal('label'), value: textField(MAX_LOCATOR_VALUE), exact: z.boolean().optional().default(true) }).strict(),
  z.object({ by: z.literal('placeholder'), value: textField(MAX_LOCATOR_VALUE), exact: z.boolean().optional().default(true) }).strict(),
  z.object({ by: z.literal('text'), value: textField(MAX_LOCATOR_VALUE), exact: z.boolean().optional().default(true) }).strict(),
  z.object({ by: z.literal('css'), value: textField(MAX_LOCATOR_VALUE) }).strict()
    .refine(({ value }) => !/^\s*(?:html|body|\*)\s*$/i.test(value), 'Unbounded root selectors are not allowed'),
]);

// A CSS selector the author wrote: an id, a [data-*] attribute or any other
// selector that matches one element. Whether it matches exactly one is
// checked on the page; here only its shape is.
const selectorSchema = textField(MAX_LOCATOR_VALUE)
  .refine((value) => !/^\s*(?:html|body|\*|:root)\s*$/i.test(value), 'Unbounded root selectors are not allowed');

function plainRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringIssue(value, max, label) {
  if (typeof value !== 'string' || !value.length) return `${label} must be a non-empty string`;
  if (value.length > max) return `${label} must be at most ${max} characters`;
  if (!singleLine(value)) return `${label} must be a trimmed single line without control characters`;
  return null;
}

// One action of a fixed shot, as a fixed shape: { click: { role, name } },
// { click: { selector } }, { fill: { selector, text } }, { press: key } or
// { scroll: { selector } }. Returns its normal form or an error message.
function shotAction(raw) {
  if (!plainRecord(raw)) return { error: `Each action is an object with one of: ${SHOT_ACTION_KINDS.join(', ')}` };
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !SHOT_ACTION_KINDS.includes(keys[0])) {
    return { error: `Each action has exactly one of: ${SHOT_ACTION_KINDS.join(', ')}` };
  }
  const kind = keys[0];
  const value = raw[kind];
  const selector = (v, label) => {
    const issue = stringIssue(v, MAX_LOCATOR_VALUE, label);
    if (issue) return issue;
    return /^\s*(?:html|body|\*|:root)\s*$/i.test(v) ? 'Unbounded root selectors are not allowed' : null;
  };
  if (kind === 'press') {
    if (typeof value !== 'string' || !SHOT_KEY_RE.test(value)) return { error: 'press names one key, e.g. "Enter", "Escape" or "Control+K"' };
    return { value: { press: value } };
  }
  if (!plainRecord(value)) return { error: `${kind} takes an object` };
  const fields = Object.keys(value).sort().join(',');
  if (kind === 'click') {
    if (fields === 'name,role') {
      const issue = stringIssue(value.role, 64, 'click.role') || stringIssue(value.name, MAX_LOCATOR_VALUE, 'click.name');
      return issue ? { error: issue } : { value: { click: { role: value.role, name: value.name } } };
    }
    if (fields === 'selector') {
      const issue = selector(value.selector, 'click.selector');
      return issue ? { error: issue } : { value: { click: { selector: value.selector } } };
    }
    return { error: 'click takes { role, name } or { selector }' };
  }
  if (kind === 'fill') {
    if (fields !== 'selector,text') return { error: 'fill takes { selector, text }' };
    const issue = selector(value.selector, 'fill.selector') || stringIssue(value.text, 500, 'fill.text');
    if (issue) return { error: issue };
    if (credentialLike(value.text)) return { error: 'fill.text must not contain credentials, tokens, or non-fixture email addresses' };
    return { value: { fill: { selector: value.selector, text: value.text } } };
  }
  if (fields !== 'selector') return { error: 'scroll takes { selector }' };
  const issue = selector(value.selector, 'scroll.selector');
  return issue ? { error: issue } : { value: { scroll: { selector: value.selector } } };
}

const shotActionSchema = z.unknown().transform((raw, ctx) => {
  const action = shotAction(raw);
  if (action.error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: action.error });
    return z.NEVER;
  }
  return action.value;
});

// Where a change is shot with no model: the path that opens it (same
// origin, like startPath), the actions after it, and the one element shot.
const shotSchema = z.object({
  path: relativePathSchema,
  target: selectorSchema,
  actions: boundedArray(shotActionSchema, MAX_SHOT_ACTIONS).optional(),
}).strict();

const viewportSchema = z.object({
  name: z.string().min(1).max(32).regex(VIEWPORT_RE),
  width: z.number().int().min(320).max(1920),
  height: z.number().int().min(480).max(1440),
}).strict();

const intentSchema = z.object({
  startPath: relativePathSchema,
  steps: boundedArray(textField(200), MAX_STEPS, 1),
  checkpoint: textField(500),
  focus: textField(200),
  // An explicit author declaration for a genuinely new screen/control. The
  // replay still has to capture and assert an honest stable parent on base;
  // this field only controls the reviewer-facing absence label. Missing
  // media is never inferred to mean absence.
  baseState: z.enum(['present', 'not_present']).default('present'),
  animation: z.enum(ANIMATIONS).default('none'),
  controlledFailurePath: controlledFailurePathSchema.optional(),
  // One request whose answer is a helper model's on a real copy: the browser
  // answers it with this fixed reply on both builds, so the state it brings
  // can be shot without either copy holding a model key.
  controlledReply: controlledReplySchema.optional(),
  // #7795: a fixed address, structured actions and one target element. A
  // change that carries it is shot by the first pass with no model; the
  // steps above stay, for people and for the model when that pass cannot.
  shot: shotSchema.optional(),
  // Optional shot-list hints from the author, who already reached this
  // state while building it. They steer the hosted capture agent straight to
  // the screen instead of rediscovering it from the diff; nothing here is
  // executed or trusted as proof.
  hints: z.object({
    setup: textField(500).optional(),
    expectText: boundedArray(textField(120), 5, 1).optional(),
    focusTarget: locatorSchema.optional(),
  }).strict().optional(),
}).strict();

const storyIntentObject = z.object({
  id: z.string().min(1).max(96).regex(ID_RE),
  claim: textField(MAX_TEXT),
  persona: z.enum(PERSONAS),
  viewports: boundedArray(viewportSchema, MAX_VIEWPORTS, 1),
  intent: intentSchema,
}).strict();

const storyIntentSchema = storyIntentObject.superRefine((story, ctx) => {
  if (story.intent.controlledFailurePath && story.intent.steps[0] !== CONTROLLED_FAILURE_LABEL) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['intent', 'steps', 0],
      message: `A controlled failure must begin its reviewer-visible steps with: ${CONTROLLED_FAILURE_LABEL}` });
  }
  if (story.intent.controlledReply) {
    if (story.intent.steps[0] !== CONTROLLED_REPLY_LABEL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['intent', 'steps', 0],
        message: `A controlled reply must begin its reviewer-visible steps with: ${CONTROLLED_REPLY_LABEL}` });
    }
    if (story.intent.controlledFailurePath) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['intent', 'controlledFailurePath'],
        message: 'A story declares either a controlled reply or a controlled failure, not both' });
    }
  }
  const names = new Set();
  story.viewports.forEach((viewport, index) => {
    if (names.has(viewport.name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['viewports', index, 'name'], message: 'Viewport names must be unique within a story' });
    }
    names.add(viewport.name);
  });
});

const semanticIntentSchema = z.object({
  version: z.literal(PLAN_VERSION),
  impact: z.enum(IMPACTS),
  rationale: textField(MAX_TEXT),
  stories: boundedArray(storyIntentSchema, MAX_STORIES).default([]),
}).strict().superRefine((intent, ctx) => {
  if (intent.impact === 'none' && intent.stories.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stories'], message: 'No stories are allowed when impact is "none"' });
  }
  if (intent.impact !== 'none' && intent.stories.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stories'], message: 'At least one shots story is required for a visible change' });
  }
  const ids = new Set();
  intent.stories.forEach((story, index) => {
    if (ids.has(story.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stories', index, 'id'], message: 'Story ids must be unique' });
    }
    ids.add(story.id);
    if (intent.impact === 'ui' && story.intent.animation === 'motion') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stories', index, 'intent', 'animation'], message: 'The motion profile requires impact "motion"' });
    }
  });
});

// Whether a declared change can be shot without changing anything on either
// copy: it has a fixed shot with no fill, and no setup or controlled request.
function readOnlyShot(story) {
  const intent = story?.intent || {};
  if (!intent.shot || intent.controlledFailurePath || intent.controlledReply || intent.hints?.setup) return false;
  if (intent.animation === 'motion') return false;
  return !(intent.shot.actions || []).some((action) => action && action.fill);
}

function normalizeZodIssues(error) {
  // Zod includes submitted field names in some messages; diagnostics keep
  // only the expected field path and a fixed description.
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.map(String),
    message: issue.code === 'unrecognized_keys'
      ? 'Unexpected field(s); use only the documented declaration fields'
      : issue.code === 'invalid_string' && issue.validation === 'regex'
        ? 'Use a lowercase slug with letters, digits, hyphens or underscores'
        : issue.code === 'invalid_union'
          ? `Expected a locator with "by" set to one of: ${LOCATOR_KINDS.join(', ')}`
          : issue.message,
  }));
}

function parseWith(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new VisibleChangesValidationError(normalizeZodIssues(parsed.error));
  return parsed.data;
}

function parseIntent(value) {
  return parseWith(semanticIntentSchema, value);
}

// The declaration on any write that carries one. Agents and CLIs built
// before the rename send it as `visualEvidence`; that name is still read.
function declaredChanges(body) {
  if (!body || typeof body !== 'object') return undefined;
  return body.visibleChanges !== undefined ? body.visibleChanges : body.visualEvidence;
}

function safeParseIntent(value) {
  try { return { ok: true, value: parseIntent(value), errors: [] }; }
  catch (err) {
    if (!(err instanceof VisibleChangesValidationError)) throw err;
    return { ok: false, value: null, errors: err.issues };
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = canonicalize(value[key]);
      return out;
    }, {});
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

// A change needs a clip when a still image cannot show it.
function needsClip(story) {
  return story?.intent?.animation === 'motion';
}

// A declared screen narrower than a tablet (768 px, the narrowest common
// tablet width) is a phone's. The shots agent shoots it in a browser that
// presents as a phone, not in a desktop browser made narrow
// (worker/write-shots-mcp-config.js): a page that asks what device it is on
// (the install strip, touch-only controls) answers as a phone does.
const PHONE_WIDTH_BELOW = 768;

function phoneScreen(viewport) {
  return Number.isFinite(viewport?.width) && viewport.width < PHONE_WIDTH_BELOW;
}

// The personas with at least one phone screen: each gets a phone browser.
function phonePersonas(intent) {
  const wanted = new Set((intent?.stories || [])
    .filter((story) => (story.viewports || []).some(phoneScreen))
    .map((story) => story.persona));
  return PERSONAS.filter((persona) => wanted.has(persona));
}

// The size each browser records clips at, as Playwright's WIDTHxHEIGHT, or
// null when no change is motion. A viewport smaller than the recording is
// drawn in its top-left corner on grey, so a phone clip recorded at a
// desktop size is mostly empty: record at the motion screens' own size (the
// largest of them when they differ). `phone` true or false counts only the
// phone screens or only the others, for the browsers that shoot them.
function clipSize(intent, { phone } = {}) {
  const screens = (intent?.stories || []).filter(needsClip).flatMap((story) => story.viewports || [])
    .filter((screen) => phone === undefined || phoneScreen(screen) === phone);
  if (!screens.length) return null;
  const width = Math.max(...screens.map((screen) => screen.width));
  const height = Math.max(...screens.map((screen) => screen.height));
  return `${width}x${height}`;
}

module.exports = {
  PLAN_VERSION,
  MAX_STORIES,
  MAX_VIEWPORTS,
  MAX_TEXT,
  MAX_LOCATOR_VALUE,
  MAX_PATH,
  IMPACTS,
  PERSONAS,
  ANIMATIONS,
  CONTROLLED_FAILURE_LABEL,
  CONTROLLED_REPLY_LABEL,
  CONTROLLED_REPLY_METHODS,
  MAX_REPLY_BYTES,
  replyBodyText,
  LOCATOR_KINDS,
  MAX_SHOT_ACTIONS,
  SHOT_ACTION_KINDS,
  shotAction,
  readOnlyShot,
  VisibleChangesValidationError,
  validRelativePath,
  validControlledFailurePath,
  credentialLike,
  parseIntent,
  declaredChanges,
  safeParseIntent,
  canonicalJson,
  needsClip,
  PHONE_WIDTH_BELOW,
  phoneScreen,
  phonePersonas,
  clipSize,
};

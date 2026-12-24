// Single source of truth for the LLM models the platform exposes to
// authenticated users. Server validates inbound `model` against this
// allowlist (resolve() falls back to DEFAULT_MODEL on anything unknown
// or missing) so a client picking, say, an unreleased high-tier model
// can't escalate per-call cost. The UI consumes the same map via
// GET /api/models (see chat.js routes), eliminating drift between
// client dropdown and server validation.
//
// Adding a model: add an entry here, restart the platform container.
// Removing one: remove here; in-flight chats with that model fall back
// to DEFAULT_MODEL on the very next turn.
//
// #800: Haiku 4.5 was removed from this allowlist — it is the weakest
// tier for multi-step coding work. The platform still calls Haiku
// (`claude-haiku-5-5` since #4189) DIRECTLY (not via this map) for cheap
// housekeeping calls — the helper fallback in src/services/llm.js
// (HELPER_FALLBACK_MODEL), plus the key check in src/routes/auth.js — so
// those are unaffected. PR titling moved to Sonnet (llm.PR_METADATA_MODEL),
// also called directly. Anyone who had it selected is coerced to DEFAULT_MODEL by
// resolve() server-side.
//
// `changeSize` (#800) — read it as "picker guidance"; the key name is
// narrower than what it holds and was kept only to avoid churn across
// models.js / app-view.js / tests. The copy describes the
// KIND of work each model suits, not a size ladder:
//   - Sonnet is the cheap option for one small, self-contained thing.
//   - Opus is the general-purpose coding pick — the default for coding
//     work of any size, from a one-line fix to a multi-file feature or
//     a refactor (#809: it is deliberately NOT framed as reserved for
//     big or tricky changes).
//   - Fable is the pick for design and taste — judgment about how
//     something should look, read, or feel — AND for the most
//     difficult coding work, where it has the edge over Opus.
// `short` goes in the dropdown option text, `long` in the caption under
// the selector. It is EDITORIAL — a product opinion, not a measurement.
// Nothing measured feeds the picker: per-change cost is only now
// starting to be recorded (chat_sessions.agent_cost_cents, written by
// routes/anthropic-proxy.js) and has no reader yet.

const MODELS = {
  // Sonnet 5.6 is the Sonnet entry, after 5.5 (#3579) and 5, at the same
  // published $2 in / $10 out per MTok (15 was the 4.6 generation's rate,
  // carried over once when the id moved). services/llm.js's per-1k table
  // reads the same figures, and the copy below is the same product opinion
  // about the Sonnet tier it always was.
  'claude-sonnet-5-6': {
    label: 'Sonnet 5.6',
    tier: 'sonnet',
    outputCostPerMTok: 10,
    changeSize: {
      short: 'simple, small changes',
      long: 'One small thing at a time: a text tweak, a colour, a single file.',
    },
  },
  // Opus 5.6 is the Opus entry, after 5.5 (#2818) and 5. Anthropic publishes
  // it at 5.5's $4 in / $20 out per MTok, below Opus 5's $5 / $25, and the
  // copy below is the same product opinion about the Opus tier it always was.
  // Its maker keeps what it is sent for 30 days for safety checks, as Fable
  // 5.1's does and Opus 5.5's need not; it does not train on it.
  'claude-opus-5-6': {
    label: 'Opus 5.6',
    tier: 'opus',
    outputCostPerMTok: 20,
    changeSize: {
      short: 'general coding work',
      long: 'Anything from a quick fix to a multi-file feature, a refactor, or debugging that needs real digging.',
    },
  },
  // Fable 5.1 succeeds Fable 5 in the same tier at the same per-token price
  // ($10 in / $50 out per MTok), so `outputCostPerMTok` is unchanged. What it
  // does NOT share is forced tool use: `tool_choice` `any`/`tool` returns a
  // 400 on 5.1, which is why services/llm.js's pills call had to move to
  // `auto` + `strict` in the same change as this rename.
  'claude-fable-5-1': {
    label: 'Fable 5.1',
    tier: 'fable',
    outputCostPerMTok: 50,
    changeSize: {
      short: 'design, taste, and difficult coding',
      long: 'Design and taste (how a screen looks, reads, and feels) plus the most difficult coding work.',
    },
  },
};

const DEFAULT_MODEL = 'claude-opus-5-6';

// Retired ids and the model that took their place. A stored pick of a
// retired model (a browser's saved choice, a request built before the
// change) resolves to its successor BY NAME rather than by falling through
// to DEFAULT_MODEL, so the mapping survives the default moving elsewhere.
// Historical rows keep the id they were written with; this map is read
// only where a model is about to be RUN. resolve() takes one step, so every
// retired id names the model offered now, never another retired one.
const RETIRED_MODELS = Object.freeze({
  'claude-opus-5': 'claude-opus-5-6',
  'claude-opus-5-5': 'claude-opus-5-6',
  // #3579: a session, browser or setting that saved an older Sonnet.
  'claude-sonnet-5': 'claude-sonnet-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-6',
});

function isAllowed(m) {
  return typeof m === 'string' && Object.prototype.hasOwnProperty.call(MODELS, m);
}

function resolve(m) {
  if (isAllowed(m)) return m;
  if (typeof m === 'string' && Object.prototype.hasOwnProperty.call(RETIRED_MODELS, m)) {
    return RETIRED_MODELS[m];
  }
  return DEFAULT_MODEL;
}

function list() {
  return Object.entries(MODELS).map(([id, meta]) => ({ id, ...meta }));
}

module.exports = { MODELS, DEFAULT_MODEL, RETIRED_MODELS, isAllowed, resolve, list };

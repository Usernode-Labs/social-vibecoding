'use strict';

// Homeroom's design kit: the one copy of the stylesheet and the design notes
// every new project starts with. services/template.js writes them into a v1
// project as they are; framework2/design-kit.js hands a tables project the
// same text with only its paths and build steps reworded. Change the kit
// here, never in either of them.

// #3737 (Rec2): the Empty starter is a small design system, not just a
// placeholder screen. Its stylesheet carries semantic colour tokens for both
// looks and a few components (DESIGN_KIT_CSS below), and its notes carry the
// app's design record: blanks the first real version fills in (the bot's
// build is told to, homeroom-bot-live.js FIRST_VERSION_DESIGN_LINES) and the
// rules every later change keeps. Kept short on purpose: the long form
// belongs in a design skill, not in every app's CLAUDE.md. The rules answer
// what the taste benchmark found in first versions built from the old
// starter: low-contrast text, blank or dishonest loading and error states,
// no staging demo data, small tap targets, and the usual tells.
const DESIGN_CLAUDE_SECTION = `## Design

This app's look. The first real version fills in the blanks; every later
change follows it, and updates it when a request changes the look on purpose.

- **Palette:** _(name the accent, any second colour and the neutrals, e.g.
  "accent: tomato red; second: basil green; neutrals: warm greys")_
- **Signature element:** _(the one thing on screen drawn from this app's
  subject, which no other app would have)_
- **Type scale:** \`text-title\`, \`text-heading\`, \`text-body\`, \`text-small\`
  _(change their sizes in \`tailwind.config.js\` if you must, not their number)_
- **One fixed look:** _(only for an app drawn as its own scene, such as a
  game: which look, and why. Otherwise delete this line.)_

The kit is in \`styles/tailwind-input.css\`: colour tokens with a light and
a dark value (named in \`tailwind.config.js\`), and a few components
(\`page-column\`, \`btn-primary\`, \`btn-secondary\`, \`field\`, \`list\`, \`list-row\`,
\`card\`, \`section-label\`, \`skeleton\`, \`state-empty\`, \`state-error\`).
Re-theme by changing the token values there, keeping every text pair at
4.5:1 or more in both looks.

- Colour comes only from the tokens (\`bg-ground\`, \`bg-surface\`,
  \`text-fg\`, \`text-muted\`, \`border-line\`, \`bg-accent\` with
  \`text-on-accent\`, ...): never a raw hex value or a stock palette class.
- Tap targets are at least 44 px; the buttons and fields already are.
- A field's label says what it is; its placeholder, if any, is an example
  that says so ("e.g. 5.0"), never a bare value that could pass for one
  already entered.
- Each screen sits in \`page-column\`, one centred column on a wide window.
- Every screen that loads data has honest loading, empty and error states.
  Never show the empty state while loading or after a failure; an error says
  what failed, what still works, and offers Retry. Loading has the content's
  own shape (its rows, with \`skeleton\` bars for their text).
- Seed obviously fake staging demo data so the populated screen can be seen
  ("Staging mock data" in the platform conventions).
- No cards in cards, no uppercase eyebrows, no emoji as icons.
- A header that shows the app's own mark shows the project's icon there
  (the emoji in \`dapp.json\`'s \`icon\` block) or no mark at all: never an
  empty tile, and never \`brand/icon.png\`, which the app does not serve.`;

// The design kit's half of styles/tailwind-input.css, after the three
// @tailwind lines. Part of the Tailwind build every new app shares (a
// starter's screen just does not use it yet), and invisible until used: the
// base layer only defines variables and makes `hidden` win over a display
// class, and Tailwind drops every component no markup names.
//
// Token values are "R G B" channels, not hex: Tailwind needs channels for
// opacity modifiers, and the benchmark's tells lint counts hex literals in
// an app's source as stray colours. tests/template-design-kit.test.js
// computes every text pair's contrast in both looks from these values.
const DESIGN_KIT_CSS = `
/* ── Colour tokens ────────────────────────────────────────────────────────
 * This app's palette, defined once. Each value is "R G B"; tailwind.config.js
 * names them (bg-ground, bg-surface, text-fg, text-muted, border-line,
 * bg-accent with text-on-accent, ...). :root is the light look, and .dark,
 * which the theme script in public/index.html sets on <html>, the dark one.
 *
 * Re-theme the app HERE: change the values, keep the names. The defaults
 * (warm greys, one teal accent) are a quiet starting point, not a look.
 * Keep every text pair at 4.5:1 or more in both looks: fg and muted on
 * ground, surface and raised; accent and danger on ground and surface;
 * on-accent on accent; on-danger on danger.
 *
 * Adopting the native UI kit later? Point its --un-accent and
 * --un-accent-contrast at the accent and on-accent tokens.
 */
@layer base {
  :root {
    --ground: 250 250 249;    /* the page */
    --surface: 255 255 255;   /* lists, cards, fields */
    --raised: 245 245 244;    /* hovers, badges */
    --fg: 28 25 23;           /* text */
    --muted: 87 83 78;        /* secondary text */
    --line: 231 229 228;      /* borders, dividers, skeletons */
    --accent: 15 118 110;     /* the one accent */
    --on-accent: 255 255 255; /* text on the accent */
    --danger: 185 28 28;
    --on-danger: 255 255 255;
    --focus: 13 148 136;      /* the keyboard focus ring */
  }
  .dark {
    --ground: 12 10 9;
    --surface: 28 25 23;
    --raised: 41 37 36;
    --fg: 245 245 244;
    --muted: 168 162 158;
    --line: 68 64 60;
    --accent: 45 212 191;
    --on-accent: 4 47 46;
    --danger: 248 113 113;
    --on-danger: 69 10 10;
    --focus: 94 234 212;
  }
  /* el.hidden = true hides an element even when a class gives it a display
     (flex, the components below). */
  [hidden]:where(:not([hidden="until-found"])) {
    display: none !important;
  }
  /* The phone's own bars. Inside Homeroom the app runs to the foot of the
     screen, and the bridge hands it the screen's safe area as
     --un-safe-inset-* (a frame sees no env() of its own); standalone,
     env() is the real thing. Without this a page's last lines sat under
     Android's navigation bar. Fixed bars of your own clear it the same way. */
  body {
    padding-bottom: var(--un-safe-inset-bottom, env(safe-area-inset-bottom, 0px));
  }
}

/* ── Components ───────────────────────────────────────────────────────────
 * A small starting kit on the tokens. Use these rather than restyling the
 * same thing by hand, add to them sparingly, and change a component here
 * rather than one copy of it. Type: text-title, text-heading, text-body and
 * text-small (tailwind.config.js), nothing in between.
 */
@layer components {
  /* Each screen's content in one centred column, <main
     class="page-column">. A phone fills it; a wider window keeps it a
     readable column instead of stretching rows and buttons across the
     window. The screen's own padding goes inside it. */
  .page-column {
    @apply mx-auto w-full max-w-2xl;
  }

  /* Buttons: one primary per screen, the rest secondary. At least 44 px
     each way, so they are easy to tap. */
  .btn-primary,
  .btn-secondary {
    @apply inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg px-4 text-body font-medium
      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2
      focus-visible:ring-offset-ground disabled:cursor-not-allowed disabled:opacity-50;
  }
  .btn-primary {
    @apply bg-accent text-on-accent hover:brightness-95;
  }
  .btn-secondary {
    @apply border border-line bg-surface text-fg hover:bg-raised;
  }

  /* Text inputs, selects and textareas: <input class="field">, 44 px tall.
     The placeholder is a faint hint (muted at 60%), so an example such as
     "5.0" never reads as a value somebody already typed in. */
  .field {
    @apply block min-h-11 w-full rounded-lg border border-line bg-surface px-3 py-2 text-body text-fg
      placeholder:text-muted/60 focus:outline-none focus:ring-2 focus:ring-focus;
  }

  /* A grouped list: <ul class="list"> of <li class="list-row">. The usual
     way to show several things; prefer it to a stack of cards. */
  .list {
    @apply divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface;
  }
  .list-row {
    @apply flex min-h-11 items-center gap-3 px-4 py-3;
  }

  /* A card: one self-contained thing, usually something you tap. Most
     screens need none. Never put a card inside a card or a .list. */
  .card {
    @apply rounded-xl border border-line bg-surface p-4;
  }

  /* The label above a section: sentence case, never uppercase or tracked. */
  .section-label {
    @apply mb-2 px-1 text-small font-medium text-muted;
  }

  /* The states of anything that loads data. Show exactly one at a time:
     - loading: the content's own shape, never a blank: the same list and
       rows at their height, with .skeleton bars where their text goes, so
       nothing moves when the data arrives;
     - empty, only when the load WORKED and found nothing: a title, one
       sentence and the action that fills it;
     - error, only when the load FAILED: what failed, what still works,
       and a Retry button.
     Never show the empty state while loading or for a failure. */
  .skeleton {
    @apply rounded-md bg-line motion-safe:animate-pulse;
  }
  .state-empty,
  .state-error {
    @apply flex flex-col items-center gap-2 px-4 py-8 text-center;
  }
}
`;

module.exports = { DESIGN_KIT_CSS, DESIGN_CLAUDE_SECTION };

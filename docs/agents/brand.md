# The Homeroom brand

The look, the words and the marks that make Homeroom Homeroom. Read this
before you design a screen, write interface copy or place a logo, together
with `docs/agents/interface-design.md`, which holds the rules for how the
platform's two surfaces are drawn.

## Palette

The colours are fixed. Use them as written.

| Role | Colour |
| --- | --- |
| Cream | `#fffeea` |
| Yellow | `#ffee6f` |
| Blue | `#3090e1` |
| Green | `#a9cf97` |
| White | `#ffffff` |
| Pale yellow | `#fcfab3` |
| Black | `#000000` |
| Grey | `#b9b9b9` |

Cream, yellow, blue and green are the main colours. White, pale yellow,
black and grey are the secondary ones.

**This palette is the target, not a description of today's screens.** The
signed-in shell still draws from the overridden `zinc` and `violet` scales
in `tailwind.config.js`; `interface-design.md` says how. The brand colours
already appear in `public/css/app.css` (for example `--dark-cream-ink:
#fffeea`). New work prefers a brand colour over inventing another one.
Changing a screen that exists today is out of scope unless the request asks
for it.

## Type

- **Headings** are Source Serif 4 at weight 460, with tight tracking:
  about `-0.02em` at display sizes and `-0.01em` at section heads, as
  `.admin-dashboard-heading h1` and `.admin-dashboard-section-head h2`
  already do.
- **Everything else** is Geist.

Use the font variables that already exist (`--ed-serif`, `--adm-serif`,
`--site-sans`, `--wip-font`) and the self-hosted Geist preload in
`frontend/src/head.html`. Never load a font from Google Fonts or another
site.

## Voice

Conversational, confident, playful, simple and inviting. Never corporate,
hype-y or technical.

- Say "Saved." not "Your changes have been successfully persisted."
- Say "Pick a name" not "Configure your project identifier."

Write everyday words, keep sentences short, and talk to the person
directly. Copy still goes into the English catalogs under
`frontend/locales/`; `frontend/locales/README.md` says how.

## Logo

Use the real files. Never redraw, recolour, stretch or approximate the logo
with text.

- `frontend/@/components/ui/wordmark.tsx`: the in-app logotype, drawn in
  `currentColor`.
- `public/brand/homeroom-mark.png`
- `public/brand/homeroom-logo-black.png`
- `public/brand/homeroom-logotype-black.png`
- `public/brand/homeroom-logotype-silver.webp`

Provenance and usage notes are in `public/brand/README.md`.

## Design references

These show the brand in use. Each one is for a different question.

- [Homeroom Directions](https://claude.ai/artifact/WB8JYQnX7TKZ2c1aV1iFqb):
  the overall direction, the mood and the look the product is aiming for.
- [Element Library](https://claude.ai/artifact/8GpkzKFmW2ohP95kTt5UTH):
  the building blocks (buttons, cards, chips, inputs) as the brand draws
  them.
- [Homeroom Home Proposal](https://claude.ai/artifact/EEFdR86fgCiim38NsH2q9y):
  the home screen as the brand lays it out.
- [Homeroom bot chat](https://claude.ai/artifact/UztAFYnV8CgJBXEqnjf9ae):
  how a conversation with Homeroom bot looks and reads.

Hosted workers cannot open claude.ai, so where these and the written rules
above disagree, the written rules win.

## Quiet, not loud

The most common design correction is that a screen is too loud: too many
colours, too much data, too many things competing. Use few colours on a
screen, keep one accent, and show less. When in doubt, take something out.

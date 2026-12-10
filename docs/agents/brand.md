# The Homeroom brand

What Homeroom looks and sounds like, for anyone changing what people see.
Read it with `docs/agents/interface-design.md`, which says how the shell
draws it. Where the two differ, the tokens and rules there are what ships
today; this document is the direction every new design moves toward.

AI made everyone a builder. Homeroom makes building multiplayer.

## Start from the references, not from memory

The design references are four pages. Open the one that fits before you
draw anything, and copy its parts rather than redrawing them from a
description:

- **Homeroom Directions**
  (https://claude.ai/artifact/WB8JYQnX7TKZ2c1aV1iFqb): forty-five
  directions for the app, each signed in and signed out, on desktop and
  phone, light and dark, beside today's screens. It also lists what each
  state must show, from a visitor to a member.
- **Element Library**
  (https://claude.ai/artifact/8GpkzKFmW2ohP95kTt5UTH): the parts to copy:
  cards, pills, backgrounds, the brand pictures and the app covers.
- **Homeroom Home Proposal**
  (https://claude.ai/artifact/EEFdR86fgCiim38NsH2q9y): the target for Home,
  signed in and out, on desktop and phone.
- **Homeroom bot: an effortless chat**
  (https://claude.ai/artifact/UztAFYnV8CgJBXEqnjf9ae): the target for the
  conversation with Homeroom bot.

They are public pages. A session that cannot open them works from this
document and the files in `public/brand/`, and says so in its reply.

## Colour: the palette and nothing else

| Colour | Hex | Role |
|---|---|---|
| Cream | `#FFFEEA` | core, the page's ground |
| Yellow | `#FFEE6F` | core, the one main action |
| Blue | `#3090E1` | core, the sky and links |
| Green | `#A9CF97` | core |
| White | `#FFFFFF` | secondary, cards |
| Pale yellow | `#FCFAB3` | secondary |
| Black | `#000000` | secondary, ink |
| Grey | `#B9B9B9` | secondary |

Text sits on a colour as black on cream, yellow, blue (`#2F8FE3`) or green
(`#9DC48C`), and cream on black.

Keep a screen calm: few colours, little data, one yellow action. People
who are not developers use it: families, clubs and classes. Avoid the
looks the brand is not: generic SaaS, purple, heavy gradients, saturated
fills, bold borders and strong hover effects. When two options are close,
take the quieter one.

A new colour literal in the shell is checked
(`tests/brand-palette-guard.test.js`): it must be one of the palette above,
or already in use. Prefer an existing token to any literal.

## Type

- Headings: **Source Serif 4** at weight 460, tracking −3.5%, short lines.
  It stands in for STK Bureau Serif, a licensed face not yet in the repo.
- Everything else: **Geist**, 400 for text, 500 for labels and buttons.

No other typefaces.

## Logo and pictures

Use the real files in `public/brand/` and the in-app logotype in
`frontend/@/components/ui/wordmark.tsx`. Never redraw, recolour outside
the palette, stretch, outline or add effects to them. The logo sits black
on yellow, cream on black, or in chrome. The app icon is the H mark on a
rounded square, cream on black or black on cream.

When you are given an asset (a logo, a picture, a mockup), use that file,
and say which one you used.

## Voice

Smart without sounding smart. We are conversational, confident, playful,
simple and inviting. We are never corporate, hype-y, silly, technical or
instructional.

| We say | We never say |
|---|---|
| Come build with us | Leverage our collaborative infrastructure |

Short sentences. Specific beats grand. Never invent figures, customer names,
prices or features.

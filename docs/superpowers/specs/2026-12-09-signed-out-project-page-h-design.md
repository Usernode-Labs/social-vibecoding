# The signed-out project page in version H

Approved 9 Dec 2026.

## Why

A visitor who goes from the signed-out Home (version H, #7521, #7524, #7528,
#7546) into a public project (`#app/<slug>…`, `features/guest/guest-project.tsx`)
should stay in the same place visually. Today the project page still wears the
older signed-out look: a white bar, a sky ground, a navy project panel.

## Approaches

1. Bar, menu and ground only; the page's own cards unchanged. Cheapest, but the
   navy panel and old cards clash with the cream.
2. **Picked.** All of 1, plus the content restyled in H: white cards on the
   cream, Source Serif headings, sun pill buttons.
3. 2 with the bar in the project's colour, as signed in. Not picked: the
   signed-out site keeps one blue bar.

## Design

- **Bar:** H's blue bar, as on Home: the search, How it works, Sign in, Sign up
  or Join the waitlist. Typing in the search goes to Home with the words in
  Home's search. How it works goes to Home's How it works.
- **Menu:** Home's Browse menu from 860px; picking a kind goes to Home with it
  picked.
- **Ground:** H's cream with its washes and grain, light and dark.
- **Content:** same sections, order and behaviour. Each section a white card on
  the cream with H's serif heading. The project card is white; the project's
  colour only behind its picture. Open and Sign up to vote are sun pills; Join
  and Share outlined.
- **Footer:** Home's footer.
- **Phone:** as Home's phone: a magnifier in the bar, no menu, stacked cards.

## Calls made (builder's)

- The content's look belongs to the page, so "See what visitors see"
  (`visitor-view.tsx`) shows the H content too, under its own bar.
- Nothing changes signed in, nor in the iPhone app's own bar.
- Tests in `tests/guest-*.test.js`; AGENTS.md's signed-out entry updated.

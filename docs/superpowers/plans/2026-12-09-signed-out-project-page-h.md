# The signed-out project page in version H — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A visitor's `#app/<slug>…` page wears the signed-out Home's version H: its blue bar with search, the Browse menu, the cream ground, H-styled cards and Home's footer.

**Architecture:** `landing.tsx` turns H on for the project page as it does for Home (`data-guest-h` on `#auth-landing-screen`, H's bar), and draws a new `GuestProjectPage` that puts `GuestProject` in Home's `gh-page / gh-lay / gh-menu / gh-main` frame with `HomeFooter`. The bar's search, the menu's kinds and How it works go to Home carrying what was asked. `GuestProject` itself carries `data-guest-h-project` and its own `--ghp-*` tokens, so one new CSS block restyles it wherever it is drawn (also in `visitor-view.tsx`).

**Tech Stack:** React (TSX, SSR-tested with `tests/lib/render-tsx`), one block of `public/css/app.css`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-09-signed-out-project-page-h-design.md`

## Global Constraints

- Every colour in the new CSS block is a `--ghp-*` token (or an existing `--gh-*` / `--home-h-*` one), declared once for light and once for dark; dark rules name only `--dark-*` inks (THE DARK INK CEILING).
- `data-guest-h` on `#auth-landing-screen` is never prerendered: keep it behind `mounted &&`.
- Every H bar rule names `#landing-header[data-guest-top]` (the iPhone app's bar keeps its look).
- Nothing changes for a signed-in member's screens, nor for the iPhone app's own bar.
- Section order, behaviour, copy and data hooks (`data-guest-*`) of `GuestProject` stay as they are.

## Review Focus

1. Typing in the bar's search on a project page: the words must survive the move to Home (popstate's `restore` clears the query on the new entry) and Home must show the matches.
2. Back after that search returns to the project page, not to an empty Home.
3. "See what visitors see" (member, signed in): the content is H, on H's ground, under its own bar, in light and dark.
4. A waitlisted account (`waitingGuest`) on a project page: H bar without How it works; Join/vote lines stay as today.
5. A phone at 375px: magnifier in the bar opens the field, no menu, cards stacked, nothing wider than the screen.

---

### Task 1: H's frame and bar on the project page

**Files:**
- Create: `frontend/src/features/guest/guest-project-page.tsx`
- Modify: `frontend/src/features/guest/guest-home.tsx` (`GuestMenu`)
- Modify: `frontend/src/features/guest/guest-discover.tsx` (`GuestDiscover` kind, controlled when given)
- Modify: `frontend/src/features/auth/landing.tsx` (~1827–1870, 1936, 2026–2060, 2175, 2549–2585)
- Test: `tests/guest-project-h.test.js` (new); update `tests/guest-discover.test.js:1268`

**Interfaces:**
- Produces: `GuestMenu({ apps, kind, onKind, month, onHow? })` — `onHow` replaces the How row's `scrollToPart(GUEST_HOW_ID)` when given.
- Produces: `GuestDiscover({ …, kind?: string | null, onKind?: (k: string | null) => void })` — uses its own state when `onKind` is absent.
- Produces: `GuestProjectPage(props: GuestProjectProps & { apps: GuestApp[] | null; month: MonthActivity | null; onKind: (k: string | null) => void; onHow: () => void; onStart: () => void })` — root `<div data-guest-h="" data-guest-project-page="" class="gh-page">`, then `gh-lay` › `GuestMenu` + `gh-main` › `gh-col` › `GuestProject`, then `HomeFooter id="guest-project-footer"` with `GuestFooterActions` (none when `signedIn`) and the Changelog link. Export `GuestProjectProps` from `guest-project.tsx`.
- Produces in `landing.tsx`: `const guestProjectPage = guestPages && !!guestProject && !openApp && !gate && !linkPending;`, `const guestHPage = guestHomePage || guestProjectPage;`, `const guestBarH = guestTop && guestHPage;` (search, magnifier state and How it works use `guestBarH`; `guestHome` stays for Home-only uses); `data-guest-h={mounted && guestHPage ? '' : undefined}`; landing-level `guestKind` state passed to `GuestDiscover` and `GuestProjectPage`; `toHome({ query?, kind?, part? })` that sets the pending query/kind/part and `location.hash = '#apps'`, the pending query applied to Home's history entry (`withGuestSearch`) and not cleared by `restore`, the pending part scrolled to once Home is drawn.

- [ ] **Step 1: Write the failing tests** in `tests/guest-project-h.test.js`:
  - `landing turns H on for a project page`: source matches the three consts above verbatim, `data-guest-h={mounted && guestHPage ? '' : undefined}`, `GuestBarSearch` rendered under `guestBarH`, `data-guest-h-bar-how` under `guestBarH && !session`, and the column class uses `guestHPage ? 'w-full'`.
  - `the project page stands in Home's frame`: `renderComponent(PAGE, 'GuestProjectPage', …APPS[0])` matches `/^<div data-guest-h="" data-guest-project-page="" class="gh-page"><div class="gh-lay"><aside class="gh-menu" data-guest-h-menu="">/`, contains `data-guest-project="game-corner"` inside `gh-col`, and `id="guest-project-footer"`; with `signedIn: true` no `data-guest-h-foot-join`.
  - `the menu's How it works and kinds go where they are sent`: `guest-home.tsx` source: How row's onClick is `onHow ?? (() => scrollToPart(GUEST_HOW_ID))` (or equivalent pinned form); `guest-project-page.tsx` passes `onKind` and `onHow` through.
  - `the search on a project page goes Home with its words`: `landing.tsx` source: `changeGuestQuery` calls `toHome({ query: value })` when `guestProject`; `restore` keeps a pending query.
  - Update `tests/guest-discover.test.js:1268` to the new `guestHPage` line.
- [ ] **Step 2:** `node --test tests/guest-project-h.test.js tests/guest-discover.test.js` — new tests FAIL.
- [ ] **Step 3:** Implement the interfaces above.
- [ ] **Step 4:** Same command — PASS; also `npm run build:shell` succeeds.
- [ ] **Step 5:** Commit `The signed-out project page stands in version H's frame: its bar, the Browse menu and the footer`.

### Task 2: The project page's content in H

**Files:**
- Modify: `frontend/src/features/guest/guest-project.tsx` (root: `data-guest-h-project=""`, `style={{ '--ghp-color': color }}`; hooks on the "See all" links and More pills: `data-ghp-link`, `data-ghp-more-pill`)
- Modify: `frontend/src/features/guest/visitor-view.tsx` (its scroller gets `data-ghp-ground=""`)
- Modify: `public/css/app.css` — new block `/* ── THE SIGNED-OUT PROJECT PAGE, VERSION H (9 Dec 2026) ── */` right after THE SIGNED-OUT HOME, VERSION H
- Test: `tests/guest-project-h.test.js`

**Interfaces:**
- Consumes: `GuestProject` from Task 1 unchanged in props.
- Produces: tokens on `[data-guest-h-project]` (light) and `html:root.dark [data-guest-h-project]` (dark): `--ghp-card`, `--ghp-edge`, `--ghp-ink`, `--ghp-mut`, `--ghp-line`, `--ghp-sun`, `--ghp-sun-ink`, `--ghp-pill-line`, `--ghp-serif`, `--ghp-ground`.

Look (values from H's `--gh-*` / `--home-h-*`): project card (`[data-project-card="guest"]`) a white card on the cream with H's edge, ink text, the project's colour (`--ghp-color`) only behind `[data-project-preview]`, name in the serif (weight 440); Open (`CARD_OPEN_BTN`, `[data-guest-try]`, `[data-guest-use]`) a sun pill with the ink outline and 2px foot; Join and Share white with the ink outline; `[data-guest-people]`/`[data-guest-needs-account]` muted ink. Each `PEOPLE_CARD` (made, votes, live, contributors, hearts & plays, discussion) `--ghp-card` with `--ghp-edge`; `[data-guest-made-join]` the sun pill; the sections' headings (SectionHeader and the made card's h2) in the serif, sentence case, 1.375rem; `data-ghp-link` ink with underline; `data-ghp-more-pill` ink fill with cream words. Visitor view's scroller (`[data-ghp-ground]`) paints `--ghp-ground`.

- [ ] **Step 1: Write the failing tests:**
  - `the page carries its own H look`: render `GuestProject` → root matches `/data-guest-project="game-corner" data-guest-h-project="" class="[^"]*" style="--ghp-color:#/`; `data-ghp-link` and `data-ghp-more-pill` present with an overview fixture (reuse `projectProps` from guest-discover's overview test).
  - `one CSS block draws it from tokens`: the block exists; every `color:`/`background:`/`box-shadow:` value inside it uses `var(` (or is `none`/`transparent`); both the light and the dark token rule declare all ten `--ghp-*`; the dark rule names no hex other than through `--dark-*`.
  - `visitor view stands on H's ground`: `visitor-view.tsx` source has `data-ghp-ground=""`.
- [ ] **Step 2:** run `node --test tests/guest-project-h.test.js` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `node --test tests/guest-project-h.test.js tests/guest-discover.test.js tests/no-glass-one-scheme.test.js` and any test whose name matches `dark|apcA|ceiling|css` that reads app.css — PASS; `npm run build:css` succeeds.
- [ ] **Step 5:** Commit `The signed-out project page's cards wear version H, in light and dark`.

### Task 3: Check it in a browser, document it

**Files:**
- Modify: `AGENTS.md` (the "signed-out Home wears version H" entry: the project page too, `guest-project-page.tsx`, the CSS block's name, the visitor view)

- [ ] **Step 1:** Run the app locally, signed out, open `/#app/<public slug>/dev/hub` at 1440, 900, 820 and 375px, light and dark; the five Review Focus cases by hand. Fix what is off.
- [ ] **Step 2:** Update AGENTS.md; run `node --test tests/guest-*.test.js tests/visitor-*.test.js`.
- [ ] **Step 3:** Commit `AGENTS.md: the signed-out project page wears version H`.

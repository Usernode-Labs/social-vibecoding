# public/fonts/atkinson-hyperlegible-next: Atkinson Hyperlegible Next, self-hosted

Atkinson Hyperlegible Next is the typeface of **Settings › Accessibility ›
Easier-to-read font** (#6510). The Braille Institute had it drawn for
readers with low vision: the letters people mix up (I, l and 1; O and 0;
b, d, p and q) are made not to look alike. With the switch on, the head
module writes `data-reading-font="easy"` on `<html>`, and one block of
`public/css/app.css` ("THE EASIER-TO-READ FONT") draws the shell's words
in it through `--reading-font`.

It is declared by the `@font-face` rules at the foot of `app.css` and is
never preloaded. A browser downloads a file only when a rule that names
the face matches something on the page, and no rule names it until the
switch is on, so it costs nothing for everyone else.

Served from our own origin, like `public/fonts/geist/`, so the shell still
makes no cross-origin asset requests. The upright variable weight (200 to
800) is committed in the package's two Latin subsets; the second is
fetched only for a letter in its range. There is no italic file: slanted
text is the browser's own slant. Other scripts fall back to the system
font.

## Provenance

Copied verbatim from the npm package, not from a CDN. The package is not a
dependency.

| File | Package | Version | Source path in package | sha384 (base64) | Size |
|---|---|---|---|---|---|
| `atkinson-hyperlegible-next-latin-wght-normal.woff2` | `@fontsource-variable/atkinson-hyperlegible-next` | 5.3.1 | `files/atkinson-hyperlegible-next-latin-wght-normal.woff2` | `trwxfJeLbKJXXCFjfWaVjAar+UYeUZQt1LSkQo+FWdQjPr9NV49u5HDW2Tgfny9p` | 33.2 KB |
| `atkinson-hyperlegible-next-latin-ext-wght-normal.woff2` | `@fontsource-variable/atkinson-hyperlegible-next` | 5.3.1 | `files/atkinson-hyperlegible-next-latin-ext-wght-normal.woff2` | `dqgjE834HnKYas4E7qHLTgDhvisF5NRsRB9RLwdm/7qWJn2pZWra4ATev5OScOH8` | 18.6 KB |
| `LICENSE.txt` | `@fontsource-variable/atkinson-hyperlegible-next` | 5.3.1 | `LICENSE` | | 4.5 KB |

Re-verify against npm with:

    npm pack @fontsource-variable/atkinson-hyperlegible-next@5.3.1   # then sha384 the file

## Licence

SIL Open Font License 1.1 (`LICENSE.txt`, copied from the package). The OFL
asks that the licence travel with the font, so keep the two files together.

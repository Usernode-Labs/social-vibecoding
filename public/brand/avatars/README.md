# public/brand/avatars — the people a person can choose as their avatar

"Make your avatar" in Edit profile (#7525,
`frontend/src/features/profile/avatar-builder.ts`) offers these 70 portraits,
each on a brand colour the person picks. They are Homeroom's illustrated
people: flat colour, a dark inked outline, head and shoulders. The
signed-out Home's How it works demo (`frontend/src/features/guest/guest-demo.tsx`)
draws three of them, on their grounds, as the faces of made-up members.

HAND-MADE and hand-committed, like the rest of `public/brand` (its README
says why): nothing in the repository regenerates them.

## Where they come from

Seven sheets of ten portraits each, supplied by the product owner on
10 Dec 2026 as 2576 × 1449 PNGs, each portrait on a flat ground (blue,
yellow, green, cream, terracotta or orange) on a cream page. Numbered in
reading order: sheet 1 is `p01`–`p10`, sheet 7 is `p61`–`p70`.

## How they were made (a one-off local step, Python with Pillow, NumPy, SciPy)

1. Each portrait's panel was found on its sheet (the runs of non-page
   colour), trimmed 3 px inside its edge, and cut to a square 20 px below the
   panel's top, so the top of the hair is kept and the bottom of the
   shoulders goes.
2. The ground was taken out: the panel's own ground colour (the median of its
   top and side edges) flood-filled from the edges, within 70 of it (sum of
   channel differences). On the blue grounds, pockets of the ground shut in by
   the outline or between strands of hair (any region within 90 of it, up to
   8000 px) went too, and the pixels beside every cut that still carried the
   ground's tint were faded by how much ground they held and their tint taken
   out. A 0.5 px blur softens the cut.
3. Encoded with Pillow's libwebp, lossy with alpha: `pNN.webp` at
   512 × 512 (`quality=82, method=6`), what the saved picture is drawn from,
   and `pNN-128.webp` at 128 × 128 (`quality=80, method=6`), the grid.

| Files | Dimensions | Size |
|---|---|---|
| 70 portraits, `p01.webp` … `p70.webp` | 512 × 512, lossy WebP with alpha | about 2.0 MB in all |
| 70 thumbnails, `p01-128.webp` … `p70-128.webp` | 128 × 128, lossy WebP with alpha | about 470 KB in all |

`tests/avatar-builder.test.js` checks that exactly these files ship, at
these sizes, and that the grid stays under 600 KB.

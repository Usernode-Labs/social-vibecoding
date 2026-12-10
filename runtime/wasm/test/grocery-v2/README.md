# Grocery list (framework v2 test app)

The Grocery List starter rewritten on Homeroom's new framework (app framework
v2, step 2, build step 8): shared lists and items a community's members add
to and check off, aisles its admins keep, each person's own usual items, and
two functions, `clearChecked` and `suggest` (the platform's AI where the app
has it, else what the community adds most often).

- `public/` — the frontend, through `window.homeroom`;
- `dapp.json` — the tables, who may read and write each, the functions;
- `functions/` — `clearChecked.js`, `suggest.js` (and `_lib/titles.js`);
- `tests/` — run by `social-vibecoding app test`.

It is the app `runtime/wasm/test/framework2-stack.sh` releases on its local
stack.

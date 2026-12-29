# Automatic shell updates

Production and previews use the same release protocol. After the shell and
Tailwind builds, `scripts/build-shell-release.js` hashes the finished assets
and writes ignored `public/shell/release.json` and `public/shell/worker.js`.
The server exposes the generated worker at the fixed `/sw.js` URL. Editing a
shell asset changes that worker automatically; no manual SW_VERSION bump is
needed. Both image paths supply GIT_SHA, and startup rejects inconsistent or
unstamped hosted artifacts.

The worker stores assets by content hash. Only newly downloaded bytes are
verified in the browser; ordinary cached reads perform no hashing or network
revalidation. A complete required shell must be downloaded before its release
is published. Lazy chunks stay lazy. Identical files survive backend-only
updates, and reused responses keep relative imports scoped to the requested
build. The manifest costs a few kilobytes per update; there is no new polling
loop or runtime dependency.

The current and previous releases are retained, plus releases still used by
open tabs. Web Locks coordinate cache mutations between installing and active
workers; a per-worker queue supports older browsers without that API. Migration
retains legacy shell caches while unidentified old tabs are open. API/auth,
image caches and unrelated storage are preserved. The existing unsaved-input
and reload-loop protections still govern page reloads. An already open tab is
not forcibly refreshed: drafts survive until the user accepts an update or
navigates. A first visit still needs connectivity; unavailable old lazy chunks
fail explicitly instead of receiving another revision's code.

A navigation waits at most 200ms before painting the cached build. A new
build takes several round trips (document, manifest, changed assets), so in
production the first load after a deploy usually paints the previous build and
the next load has the new one: time-to-page wins. A staging preview's document
carries `X-Platform-Build-Policy: latest`. Its hostname is stable per session,
so the worker from a reviewer's last visit answers the first open of a rebuilt
preview. When that document arrives inside the deadline, the worker waits up
to 4s for the new release instead of showing the previous build.

That first load asks for everything it shows while the new build comes down.
Two deploys in three change the main bundle (1.3 MB compressed), and on a
10 Mbit/s connection the two together held Home's content back by a second. So
a build that changed any precached file is downloaded once the opening page
has had no read on its way for a second (`pageStarted` in `public/sw.js`). A
read the server leaves without an answer counts for five seconds, a page that
never stops reading holds the build back for twelve at most, and closing the
page ends the wait. What waited is fetched without the session, which puts it on
connections apart from the page's, so stuck reads cannot hold those either. A
deploy that changed only the document waits for nothing, nor does a first
install, a preview (`latest`, above), or a page that is about to reload onto the
build: it says so with a `shell-needed` message (a pull, a first session, a
sign-in).

Required checks always include `tests/shell-release.test.js`: generated
identity, build wiring, warm upgrades, failed downloads, mixed-build responses,
offline access, cached authentication, old tabs, cleanup, migration, activation
races and rollback. Before & after shots also checks a stamped document against the
expected commit before recording its checkpoint. Historical `dev` documents
and ordinary apps without the shell marker remain supported.

For real-browser upgrade verification, run `npm run test:shell-upgrade:browser`
with an available Puppeteer installation. `PUPPETEER_MODULE` and
`BROWSER_EXECUTABLE` select existing local installations. This uses a disposable
browser profile and a loopback fixture, with no platform database or external
server access. It exercises multiple revisions at one origin without clearing
caches, including a CSS-only update that reuses JavaScript with relative lazy
imports. The fixture supplements the required deterministic lifecycle tests;
it does not test every browser engine or live user data.

## The commit id in the image build

**In `Dockerfile.kubernetes` the commit id comes after the bundle and the
stylesheet, and nothing above it may read it.** A build arg above a `RUN`
is part of that step's cache key. With `GIT_SHA` above the Vite step, every
commit rebuilt the bundle and the stylesheet whatever it had changed (167
of 167 preview builds in the logs that prompted the move). So the shell
stage runs `build-shell.mjs --keep-prerender` and the Tailwind compile
first, declares `ARG GIT_SHA`, and only then runs
`build-shell.mjs --document`, the release file and the precompressed
copies. `--document` runs no Vite: it renders again with the prerender
bundle the first run kept and rewrites `public/index.html` alone. The id
may reach the document and nothing else. Read it in either Vite pass, or
move a step that needs it above the `ARG`, and the reuse is gone with no
test of the output failing. Tailwind therefore scans a `dev` document;
`tests/tailwind-build.test.js` holds that an id adds no class, and
`tests/kubernetes-deployment-contract.test.js` pins the order. Run with no
flag, as every local flow does, the script still does everything in one go.

## The Tailwind build

The platform shell's Tailwind is **compiled**, not loaded from a CDN:
`tailwind.config.js` + `styles/tailwind-input.css` build to
`public/css/tailwind.css` via `npm run build:css`. The Dockerfile runs that
command in a disposable builder stage on every production/staging image and
copies only the result into the production-only runtime stage.

The compiler scans `public/index.html`, `public/js/**`, the usernode-native
demo, and `frontend/**`. The frontend tree is scanned because shadcn variant
tables hold classes that appear in no static markup.

`tests/tailwind-build.test.js` performs a fresh compile into a temporary
directory, validates representative utilities and palette semantics, and
pins the Docker builder/copy contract. Its `public/index.html` input is the
ignored output materialized by the test preflight, never a committed
artifact.

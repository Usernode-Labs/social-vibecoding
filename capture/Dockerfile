# Debian 13 (trixie), as the worker's image: Debian 12 left full security
# support for LTS in mid-2026 (12 Nov 2026).
FROM node:22.23.4-trixie-slim
# Pin npm and replace its affected Undici bundle until npm ships the patch.
RUN npm install --global npm@11.21.1 undici@6.29.1 \
  && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici \
  && mv /usr/local/lib/node_modules/undici /usr/local/lib/node_modules/npm/node_modules/undici \
  && npm cache clean --force

# Chromium + ffmpeg + fonts on the slim Node image: Playwright's official
# image is ~2 GB and Alpine is unsupported by both Puppeteer and Playwright.
# ffmpeg is needed twice over — Puppeteer's page.screencast() shells out to
# it to encode the webm recording, and capture.js invokes it directly for the
# GIF transcode (palettegen/paletteuse).
#
# Inter is the capture's sans-serif (capture/fonts.conf says why): the
# platform sets its text in the reader's system face, which this image does
# not have, and the Liberation/DejaVu fallback made every capture look like
# a different product from the one on a phone.
# The base image's own packages are upgraded first, as in worker/Dockerfile
# (OpenSSL CVE-2026-84782, 26 Oct 2026).
# The four krb5 libraries are named so this layer rebuilds and takes Debian's
# patched release instead of a cached one (audit of 23 Nov 2026:
# 1.21.3-5+deb13u2 or later). The check below fails the build if the mirror
# still ships anything older. libexpat1 is named for the same reason (audit of
# 26 Nov 2026: trixie's 2.7.1-2 or later). libzstd1 is named and checked the
# same way (audit of 26 Nov 2026: 1.5.7+dfsg-1+deb13u1 or later). openssl,
# libssl3t64 and openssl-provider-legacy are named and checked so this layer
# rebuilds and takes Debian's current OpenSSL instead of a cached one (audit
# of 5 Dec 2026: 3.5.10-1~deb13u1 or later). ffmpeg and its eight libav,
# libpostproc, libswresample and libswscale libraries are named and checked
# the same way (audit of 6 Dec 2026: 7:7.1.6-0+deb13u1 or later). login.defs
# and passwd are named and checked the same way (audit of 17 Dec 2026:
# 1:4.17.5-0+deb13u1 or later).
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
    ffmpeg ca-certificates \
    fonts-inter fonts-liberation fonts-noto-color-emoji \
    libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
    libexpat1 libzstd1 openssl libssl3t64 openssl-provider-legacy \
    libavcodec61 libavdevice61 libavfilter10 libavformat61 libavutil59 \
    libpostproc58 libswresample5 libswscale8 \
    login.defs passwd \
  && for p in libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 1.21.3-5+deb13u2 \
         || { echo "$p $v is older than 1.21.3-5+deb13u2" >&2; exit 1; }; \
     done \
  && v="$(dpkg-query -W -f='${Version}' libexpat1)" \
  && { dpkg --compare-versions "$v" ge 2.7.1-2 \
       || { echo "libexpat1 $v is older than 2.7.1-2" >&2; exit 1; }; } \
  && v="$(dpkg-query -W -f='${Version}' libzstd1)" \
  && { dpkg --compare-versions "$v" ge 1.5.7+dfsg-1+deb13u1 \
       || { echo "libzstd1 $v is older than 1.5.7+dfsg-1+deb13u1" >&2; exit 1; }; } \
  && for p in openssl libssl3t64 openssl-provider-legacy; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 3.5.10-1~deb13u1 \
         || { echo "$p $v is older than 3.5.10-1~deb13u1" >&2; exit 1; }; \
     done \
  && for p in ffmpeg libavcodec61 libavdevice61 libavfilter10 libavformat61 \
       libavutil59 libpostproc58 libswresample5 libswscale8; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 7:7.1.6-0+deb13u1 \
         || { echo "$p $v is older than 7:7.1.6-0+deb13u1" >&2; exit 1; }; \
     done \
  && for p in login.defs passwd; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 1:4.17.5-0+deb13u1 \
         || { echo "$p $v is older than 1:4.17.5-0+deb13u1" >&2; exit 1; }; \
     done \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The browser is Chrome for Testing, the Chromium build Playwright downloads,
# at the revision the worker's browsers run (worker/Dockerfile): Debian's
# chromium package trailed upstream security fixes by weeks (156 while
# Chrome 157 fixed a batch of High advisories on 3 Nov 2026). playwright-core
# 1.66.0 (package.json) installs Chrome for Testing 160.0.8195.19, the same
# Chromium the worker's MCP runs, with the system packages it needs, and stays
# in the image so the audit can read its version
# (scripts/playwright-browsers-inventory.js). puppeteer-core drives it,
# launched through PUPPETEER_EXECUTABLE_PATH; no headless shell.
COPY capture/package.json ./
# Current browser client uses patched Zod 4; retain the FTP parser fix.
# npm is only the install tool: nothing in this image runs it once the
# browser is in (capture.js and the shots fixture start with `node`). Its
# bundled tar is 7.x, which the tar advisories of 28 Nov 2026 onwards affect,
# and no npm release takes tar 8 yet (#7541), so npm leaves the image here.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install --omit=dev \
  && npx playwright-core install --with-deps --no-shell chromium \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(ls -d "$PLAYWRIGHT_BROWSERS_PATH"/chromium-* | wc -l)" = 1 \
  && ln -s "$(ls -d "$PLAYWRIGHT_BROWSERS_PATH"/chromium-*)/chrome-linux64/chrome" /usr/local/bin/chromium \
  && /usr/local/bin/chromium --version \
  && chown -R node:node /app \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY capture/fonts.conf /etc/fonts/local.conf
RUN fc-cache -f

ENV PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium

COPY capture/capture.js /app/capture.js
COPY shots/hosted-app-fixture.js /app/shots-hosted-app-fixture.js
COPY worker/session-bootstrap.js /worker/session-bootstrap.js
COPY worker/shots-hosted-origins.js /worker/shots-hosted-origins.js
COPY worker/shots-hosted-app-contract.js /worker/shots-hosted-app-contract.js

# This image also serves the short-lived hosted-app shots fixture through
# the ordinary Kubernetes app runtime. That runtime enforces runAsNonRoot
# without assigning a UID, so kubelet must be able to verify a numeric image
# user before the container starts. UID/GID 1000 are the official node
# image's node account, preserving the same files and permissions as before.
USER 1000:1000

# One-shot: reads BEFORE_URL / AFTER_URL (either may be empty) from env,
# emits sentinel-framed base64 artifacts on stdout, exits 0. The platform
# (src/services/visuals.js) runs this with `docker run --rm` and parses
# stdout — see that file for the protocol.
CMD ["node", "/app/capture.js"]

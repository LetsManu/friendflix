# syntax=docker/dockerfile:1
# SPDX-FileCopyrightText: 2026 Manuel Weißböck
# SPDX-License-Identifier: AGPL-3.0-or-later
FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY backend/package.json backend/
COPY gateway/package.json gateway/
COPY web/package.json web/
COPY updater/package.json updater/
COPY livetv/package.json livetv/
RUN npm ci
# the codename list is shared with backend + release script; the version itself comes from the backend (/api/version)
COPY codenames.json ./
COPY web web
# SvelteKit's version.name (service worker cache, _app/version.json) = the image commit, else SOURCE_DATE_EPOCH - never
# the build clock (web/src/lib/version/kit-version.ts), so a rebuild of the same inputs is byte-identical
ARG FF_IMAGE_COMMIT=dev
ARG SOURCE_DATE_EPOCH
RUN npm run build -w web

FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216
# the image commit: the newest commit that changed this image's inputs (CI passes it with SOURCE_DATE_EPOCH = its commit time,
# .github/images.json); `dev` locally
ARG FF_IMAGE_COMMIT=dev
ENV FF_IMAGE_COMMIT=$FF_IMAGE_COMMIT
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
# Runtime needs only node; the npm/yarn bundled in the base image only adds CVEs.
# Alpine packages (reproducible builds, ruling in docs/reproducible-builds.md): no blanket `apk upgrade` - it installs
# whatever the mirror has today, so the same commit built a week later differs. Packages come from the digest-pinned base
# image (Dependabot bumps it); only a security fix the base does not have yet is pulled in, as a minimum version
# (zlib 1.3.2-r1: CVE-2026-85091; musl 1.2.6-r3: CVE-2026-107891; libssl3 / libcrypto3 3.5.10-r0: CVE-2026-107494, CVE-2026-124709; busybox, busybox-binsh, ssl_client 1.37.0-r32: CVE-2026-140044). `>=` and not `=`: Alpine drops superseded versions from its mirrors, an exact pin
# would break every build (and every rebuild of an old tag) at the next bump. Once the base image ships the fixed
# version this line is a no-op; remove the package from it then.
RUN apk add --no-cache 'zlib>=1.3.2-r1' 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' 'libssl3>=3.5.10-r0' 'libcrypto3>=3.5.10-r0' 'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' && rm -rf /var/log/apk.log /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build --chown=node:node /app/web/build build
COPY --chown=node:node web/package.json package.json
# the server entry: adapter-node's server (build/index.js) plus the security headers on every response, static files included
COPY --chown=node:node web/server/index.js web/server/headers.js server/
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/ >/dev/null || exit 1
CMD ["node", "server"]

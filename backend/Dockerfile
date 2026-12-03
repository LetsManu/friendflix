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
COPY backend backend
RUN npm run build -w backend

FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY gateway/package.json gateway/
COPY web/package.json web/
COPY updater/package.json updater/
COPY livetv/package.json livetv/
# npm may keep a dependency inside backend/node_modules (a version that cannot be hoisted to the root): both trees go into the image
RUN npm ci --omit=dev -w backend && mkdir -p backend/node_modules

FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216
# the image commit: the newest commit that changed this image's inputs (CI passes it with SOURCE_DATE_EPOCH = its commit time,
# .github/images.json); `dev` locally
ARG FF_IMAGE_COMMIT=dev
# release version + codename from version.json (CI passes them as build args; empty = the app reads version.json). Only the
# backend carries the version: the other images take it from the backend's /api/version
ARG APP_VERSION=
ARG APP_CODENAME=
ENV FF_IMAGE_COMMIT=$FF_IMAGE_COMMIT APP_VERSION=$APP_VERSION APP_CODENAME=$APP_CODENAME
ENV NODE_ENV=production
WORKDIR /app
# Runtime needs only node; the npm/yarn bundled in the base image only adds CVEs.
# Alpine packages (reproducible builds, ruling in docs/reproducible-builds.md): no blanket `apk upgrade` - it installs
# whatever the mirror has today, so the same commit built a week later differs. Packages come from the digest-pinned base
# image (Dependabot bumps it); only a security fix the base does not have yet is pulled in, as a minimum version
# (zlib 1.3.2-r1: CVE-2026-85091; musl 1.2.6-r3: CVE-2026-107891; libssl3 / libcrypto3 3.5.10-r0: CVE-2026-107494, CVE-2026-124709; busybox, busybox-binsh, ssl_client 1.37.0-r32: CVE-2026-140044). `>=` and not `=`: Alpine drops superseded versions from its mirrors, an exact pin
# would break every build (and every rebuild of an old tag) at the next bump. Once the base image ships the fixed
# version this line is a no-op; remove the package from it then.
RUN apk add --no-cache 'zlib>=1.3.2-r1' 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' 'libssl3>=3.5.10-r0' 'libcrypto3>=3.5.10-r0' 'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' && rm -rf /var/log/apk.log /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=deps --chown=node:node /app/node_modules node_modules
COPY --from=deps --chown=node:node /app/backend/node_modules backend/node_modules
COPY --from=build --chown=node:node /app/backend/dist backend/dist
COPY --chown=node:node backend/package.json backend/
COPY --chown=node:node version.json ./
# the Authentik blueprints the setup wizard imports (backend/src/setup/authentikSetup.ts reads them from ../../../deploy/authentik/)
COPY --chown=node:node deploy/authentik/*.yaml deploy/authentik/
# ffmpeg: remuxes prepared offline downloads (HLS fMP4 -> faststart MP4, stream copy only). Not version-pinned on purpose
# (pins vanish from the Alpine mirrors, see above): reproducible as long as Alpine v3.x has not shipped a newer ffmpeg or
# dependency since the build. No font package is installed, so the fontconfig trigger writes no (mtime-bearing) cache;
# the rm keeps it that way should a dependency ever pull fonts in. libxml2 (an ffmpeg dependency) as a minimum version for
# CVE-2026-86144 (2.13.9-r3), like zlib/musl above: a no-op once ffmpeg's resolution brings it anyway; remove it then.
RUN apk add --no-cache ffmpeg 'libxml2>=2.13.9-r3' && rm -rf /var/log/apk.log /var/cache/fontconfig/* && mkdir -p /data/previews /data/downloads && chown node:node /data/previews /data/downloads
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "backend/dist/server.js"]

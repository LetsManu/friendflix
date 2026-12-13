# syntax=docker/dockerfile:1
# SPDX-FileCopyrightText: 2026 Manuel Weißböck
# SPDX-License-Identifier: AGPL-3.0-or-later
# The optional Live TV service (compose profile `livetv`, docs/superpowers/specs/2026-11-11-live-tv-design.md §3.1): a small Node
# service with jellyfin-ffmpeg 7 (the same QSV / VA-API / NVENC support as Jellyfin) and `srtgate`, the SRT push listener on the
# system libsrt (plan ruling 2). Debian, not Alpine: jellyfin-ffmpeg ships for Debian only. Node is the binary of the pinned
# node:26 Debian image (plan ruling 1). No Docker socket, no npm at runtime.
FROM node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY backend/package.json backend/
COPY gateway/package.json gateway/
COPY web/package.json web/
COPY updater/package.json updater/
COPY livetv/package.json livetv/
RUN npm ci
COPY livetv livetv
RUN npm run build -w livetv

# srtgate: built against Debian's libsrt (OpenSSL flavour), its flags from pkg-config (srt.pc); its selftest runs in-process
# callers on loopback (right pair accepted, wrong passphrase refused, another port's stream id refused, a second sender refused,
# the ban and its exemptions) and fails the build otherwise.
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS srtgate
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc make libc6-dev pkg-config libsrt-openssl-dev \
  && rm -rf /var/lib/apt/lists/*
COPY livetv/native /src
RUN make -C /src clean all \
  && install -m 0755 /src/srtgate /usr/local/bin/srtgate \
  && srtgate --selftest

# The Jellyfin repository key, checked before apt may trust it: the file must hold exactly one primary key, with the pinned
# fingerprint (a swapped key or an extra appended one fails the build); then it is dearmored for apt's signed-by (no keyring
# import: gpg 2.2 would start gpg-agent, which bookworm-slim does not ship).
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS jellyfin-key
ARG JELLYFIN_KEY_FPR=4918AABC486CA052358D778D49023CD01DE21A7B
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl gpg \
  && curl -fsSL --proto '=https' --tlsv1.2 https://repo.jellyfin.org/jellyfin_team.gpg.key -o /tmp/jellyfin.asc \
  && export GNUPGHOME="$(mktemp -d)" \
  && test "$(gpg --batch --show-keys --with-colons /tmp/jellyfin.asc | awk -F: '$1 == "pub"' | wc -l)" = 1 \
  && test "$(gpg --batch --show-keys --with-colons /tmp/jellyfin.asc | awk -F: '$1 == "fpr" { print $10; exit }')" = "$JELLYFIN_KEY_FPR" \
  && gpg --batch --dearmor < /tmp/jellyfin.asc > /jellyfin.gpg \
  && test -s /jellyfin.gpg

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
# the image commit: the newest commit that changed this image's inputs (CI passes it with SOURCE_DATE_EPOCH = its commit time,
# .github/images.json); `dev` locally
ARG FF_IMAGE_COMMIT=dev
ENV FF_IMAGE_COMMIT=$FF_IMAGE_COMMIT
# read-only root fs: only /tmp (tmpfs in compose), /cache and /recordings (volumes) are written
ENV NODE_ENV=production HOME=/tmp
WORKDIR /app
COPY --from=jellyfin-key /jellyfin.gpg /etc/apt/keyrings/jellyfin.gpg
# jellyfin-ffmpeg7 from the Jellyfin repository (signed-by the checked key only; installs to /usr/lib/jellyfin-ffmpeg). Not
# version-pinned: old versions vanish from the repository, same ruling as the Alpine packages of the other images.
# libstdc++6 and libatomic1: the node binary links them; libsrt1.5-openssl: srtgate links it. Package lists and caches are dropped.
# Security fixes the digest-pinned base does not have yet are taken from bookworm-security by naming the installed package (apt
# upgrades it to the fixed version; a no-op once the base ships it, then remove it here): zlib1g (CVE-2026-85091), libzstd1
# (CVE-2026-124851), libpam0g, libpam-modules, libpam-modules-bin, libpam-runtime (CVE-2025-6020), libc6, libc-bin
# (CVE-2026-136270), util-linux, util-linux-extra, mount, bsdutils, libblkid1, libmount1, libsmartcols1, libuuid1 (CVE-2026-53613).
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates libstdc++6 libatomic1 libsrt1.5-openssl \
     zlib1g libzstd1 libpam0g libpam-modules libpam-modules-bin libpam-runtime \
     libc6 libc-bin util-linux util-linux-extra mount bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 \
  && echo 'deb [arch=amd64,arm64 signed-by=/etc/apt/keyrings/jellyfin.gpg] https://repo.jellyfin.org/debian bookworm main' > /etc/apt/sources.list.d/jellyfin.list \
  && apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends jellyfin-ffmpeg7 \
  && test -x /usr/lib/jellyfin-ffmpeg/ffmpeg && test -x /usr/lib/jellyfin-ffmpeg/ffprobe \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
  && groupadd -g 10001 livetv && useradd -u 10001 -g 10001 -M -d /tmp -s /usr/sbin/nologin livetv \
  && mkdir -p /cache /recordings && chown 10001:10001 /cache /recordings
COPY --from=srtgate /usr/local/bin/srtgate /usr/local/bin/srtgate
# again against the runtime library: a missing or mismatched libsrt fails the build here, not at the first push
RUN srtgate --selftest
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# fail the build, not the container, when node misses a shared library
RUN ["/usr/local/bin/node", "--version"]
COPY --from=build --chown=10001:10001 /app/livetv/dist livetv/dist
COPY --chown=10001:10001 livetv/package.json livetv/
USER 10001:10001
EXPOSE 8090
VOLUME ["/cache"]
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "livetv/dist/server.js"]

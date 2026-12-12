# TensorSquare: one image, one service (A2; docs/container.md). The Square, its worker and its Bank, under a small
# supervisor (deploy/container/) that runs them as two users of their own. One public port, the Bank on loopback only,
# one volume at /data, one replica.
#
# Built and run only by deploy/container/deploy.sh (with build.sh: one commit's own files, the commit in them as RELEASE,
# tagged localhost/tensorsquare:<commit>), from a clone of `stable`, which moves only after a release passes review.
# docs/container.md.

FROM docker.io/library/node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install -g pnpm@12.16.1
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
# Production dependencies only, from the store the install above filled (no second download).
RUN find . -name node_modules -type d -prune -exec rm -rf {} + && pnpm install --prod --frozen-lockfile --offline
# Only what runs (QC-a2-1): built output, production dependencies, the supervisor. No sources, tests, docs or dev tools.
RUN set -eu; mkdir /out; \
    for p in LICENSE NOTICE package.json node_modules \
      apps/square-server/package.json apps/square-server/dist apps/square-server/node_modules \
      apps/worker/package.json apps/worker/dist apps/worker/node_modules \
      apps/web/dist \
      bank/apps/server/package.json bank/apps/server/dist bank/apps/server/node_modules bank/apps/web/dist bank/playbooks \
      deploy/container/entrypoint.sh deploy/container/healthcheck.sh deploy/container/supervisor.mjs deploy/container/keys.mjs deploy/container/recovery.mjs deploy/container/point.mjs deploy/container/check.mjs; do \
      cp -a --parents "$p" /out; \
    done; \
    for d in packages/*; do for p in package.json dist node_modules; do [ -e "$d/$p" ] && cp -a --parents "$d/$p" /out; done; done; \
    find /out -path '*/node_modules' -prune -o \( -name '*.map' -o -name '*.d.ts' \) -type f -print0 | xargs -0 -r rm -f
# The commit this image is built from rides in the build folder: RELEASE, written by
# deploy/container/build.sh (the commit, then the image's name). Only a folder without one, the stable-branch host's own
# checkout, takes that host's commit variable. Anything but a full commit id is recorded as unknown. Read by
# `tensorsquare version` and each recovery point's manifest. DRILL (build.sh --drill) marks the drill's own images: it
# lets a drill stop a restore part way (supervisor.mjs TS_RESTORE_HALT_AFTER); no host setting can set it.
ARG RAILWAY_GIT_COMMIT_SHA=
RUN set -eu; c=; n=; \
    if [ -f RELEASE ]; then c=$(sed -n 1p RELEASE); n=$(sed -n 2p RELEASE); else c=${RAILWAY_GIT_COMMIT_SHA:-}; n=railway; fi; \
    case "$c" in *[!0-9a-f]* | '') c=unknown ;; esac; [ "${#c}" = 40 ] || c=unknown; \
    case "$n" in *[!a-z0-9./:_-]* | '') n=unnamed ;; esac; \
    printf '%s\n%s\n' "$c" "$n" > /out/RELEASE; \
    if [ -f DRILL ]; then touch /out/deploy/container/.drill-build; fi

FROM docker.io/library/node:24-bookworm-slim
# GnuPG seals recovery points (A3, deploy/container/recovery.mjs: the format deploy/recovery.sh writes, so one bundle
# opens on either install). recovery.mjs's seal and openSealed are its only users.
RUN apt-get update \
 && apt-get install -y --no-install-recommends gpg gpg-agent \
 && rm -rf /var/lib/apt/lists/*
# The Square's user and the Bank's, with nothing else: no home, no shell.
RUN groupadd -g 10001 tsq && useradd -u 10001 -g 10001 -M -d /nonexistent -s /usr/sbin/nologin tsq \
 && groupadd -g 10002 tsb && useradd -u 10002 -g 10002 -M -d /nonexistent -s /usr/sbin/nologin tsb
# The code: root's, readable by both users, writable by neither.
COPY --from=build /out /app
RUN chmod -R a+rX,go-w /app && chmod 0755 /app/deploy/container/entrypoint.sh /app/deploy/container/healthcheck.sh \
 && printf '#!/bin/sh\n# The Square CLI as the Square user (tensorsquare owner:invite), or the Bank model download (tensorsquare bank models:fetch).\nexec /app/deploy/container/entrypoint.sh cli "$@"\n' > /usr/local/bin/tensorsquare \
 && chmod 0755 /usr/local/bin/tensorsquare
ENV NODE_ENV=production
# No VOLUME line (a4-2): an engine would make an anonymous volume for it, which looks like a volume to the start's
# check but is lost when the container is recreated. Without -v (or a host's volume) at /data, nothing starts.
EXPOSE 8080
# Healthy only when the Square, the worker and the Bank are each alive (TS_HEALTH=full, set by the supervisor). The
# script uses node:http, not fetch (fetch refuses some ports: QC-a2-31), and drops the host's NODE_* settings.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["/app/deploy/container/healthcheck.sh"]
STOPSIGNAL SIGTERM
# entrypoint.sh drops the host's NODE_* settings and takes the volume's lock; the supervisor runs no product code as root.
ENTRYPOINT ["/app/deploy/container/entrypoint.sh"]

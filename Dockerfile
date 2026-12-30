# pi-piper: web GUI for the pi coding agent, packaged with pi itself.
#
#   docker build --no-cache -t pi-piper .
#
# pi-piper has no authentication. Run the container behind a reverse proxy that
# authenticates; see "Run in a container" in the README.

# pi needs Node >= 22.19; the image runs Node 26, the current LTS (supported
# until April 2029). Alpine rather than Debian: bookworm and trixie both
# carry a critical openssh-client CVE with no Debian fix, and Harbor refuses to
# serve images with critical CVEs.
FROM node:26-alpine

# Resolve npm's latest release on each fresh build.
ARG PI_VERSION=latest
# pnpm stands in for npm at run time (see below)
ARG PNPM_VERSION=12.30.1
# pi-piper release, recorded in the OCI labels
ARG VERSION=dev

LABEL org.opencontainers.image.title="pi-piper" \
      org.opencontainers.image.description="Web GUI for the pi coding agent" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/seanmgoodell/pi-piper" \
      org.opencontainers.image.version="${VERSION}"

# tini reaps zombies and forwards SIGTERM to node; the rest is what the agent's
# bash tool commonly reaches for. bash and the GNU tools replace busybox's
# versions so commands behave as they do on Debian. apk upgrade first pulls in
# Alpine security fixes released since the node base image was built.
RUN apk upgrade --no-cache \
 && apk add --no-cache \
      tini bash git openssh-client python3 curl jq ripgrep ca-certificates \
      coreutils findutils grep sed diffutils procps less

# npm installs pi and pnpm, then is removed in the same layer. Every npm
# release bundles a tar 7 with unfixed CVEs (the fixes are only in tar 8, which
# npm can't use), and nothing needs npm at run time: pi installs its packages
# with pnpm (docker/entrypoint.sh sets pi's npmCommand), and pnpm serves the
# agent for JavaScript projects. pnpm is a native binary: of all the install
# scripts, only its own runs, to put that binary in place of the placeholder
# bins (Node's spawn() can't run the shebang-less placeholder: ENOEXEC).
# CI changes this per build so Docker cannot reuse an old latest resolution.
ARG PI_REFRESH
RUN npm install -g --ignore-scripts \
      @earendil-works/pi-coding-agent@${PI_VERSION} pnpm@${PNPM_VERSION} \
 && node /usr/local/lib/node_modules/pnpm/install.js \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
      /root/.npm /tmp/*

# The base image ships a "node" user and group at uid/gid 1000: rename them to
# "pi" (and move the home directory) instead of creating a second 1000.
RUN apk add --no-cache --virtual .user-tools shadow \
 && groupmod --new-name pi node \
 && usermod --login pi --home /home/pi --move-home --shell /bin/bash node \
 && apk del .user-tools \
 && mkdir -p /workspace /app \
 && chown pi:pi /workspace

WORKDIR /app
COPY --chown=root:root package.json server.mjs backup.mjs changes.mjs workspace-context.mjs context-extension.mjs plan.mjs index.html ./
COPY --chown=root:root assets ./assets
COPY --chown=root:root --chmod=0755 docker/entrypoint.sh /usr/local/bin/pi-piper-entrypoint

ENV HOME=/home/pi \
    PI_GUI_HOST=0.0.0.0 \
    PI_GUI_PORT=4747 \
    PI_GUI_CWD=/workspace \
    PI_GUI_NOTIFY=0 \
    PI_GUI_STATE_DIR=/home/pi/.local/state/pi-piper

# Record the exact runtime for Plan. Only ship it if both isolation tests pass.
RUN node -e 'const p = require("./package.json"); p.planPiVersion = require("/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json").version; require("node:fs").writeFileSync("package.json", JSON.stringify(p))'
USER pi
RUN --mount=type=bind,source=test,target=/app/test \
    node test/permissions-spike.mjs && node test/plan-real.mjs
WORKDIR /workspace
EXPOSE 4747

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PI_GUI_PORT:-4747}/healthz" || exit 1

ENTRYPOINT ["tini", "--", "pi-piper-entrypoint"]
CMD ["node", "/app/server.mjs"]

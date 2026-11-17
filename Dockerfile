# pi-piper: web GUI for the pi coding agent, packaged with pi itself.
#
#   docker build -t pi-piper .
#   docker build --build-arg PI_VERSION=<version> -t pi-piper .
#
# pi-piper has no authentication. Run the container behind a reverse proxy that
# authenticates; see "Run in a container" in the README.

# pi needs Node >= 22.19
FROM node:22-bookworm-slim

# pi release baked into the image; bump it to update pi
ARG PI_VERSION=1.5.2
# pi-piper release, recorded in the OCI labels
ARG VERSION=dev

LABEL org.opencontainers.image.title="pi-piper" \
      org.opencontainers.image.description="Web GUI for the pi coding agent" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/seanhome71/pi-piper" \
      org.opencontainers.image.version="${VERSION}"

# tini reaps zombies and forwards SIGTERM to node; the rest is what the agent's
# bash tool commonly reaches for
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini git openssh-client python3 curl jq ripgrep ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${PI_VERSION} \
 && npm cache clean --force

# The base image ships a "node" user and group at uid/gid 1000: rename them to
# "pi" (and move the home directory) instead of creating a second 1000.
RUN groupmod --new-name pi node \
 && usermod --login pi --home /home/pi --move-home node \
 && mkdir -p /workspace /app \
 && chown pi:pi /workspace

WORKDIR /app
COPY --chown=root:root package.json server.mjs index.html ./
COPY --chown=root:root assets ./assets

ENV HOME=/home/pi \
    PI_GUI_HOST=0.0.0.0 \
    PI_GUI_PORT=4747 \
    PI_GUI_CWD=/workspace \
    PI_GUI_NOTIFY=0 \
    PI_GUI_STATE_DIR=/home/pi/.local/state/pi-piper

USER pi
WORKDIR /workspace
EXPOSE 4747

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4747/healthz || exit 1

ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/server.mjs"]

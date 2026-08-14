# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# The game server only. The tunnel is its own service - see docker-compose.yml.
#
#   docker compose up -d
#
# tini is PID 1 so the server actually dies when told to. Node doesn't install
# a SIGTERM handler, and PID 1 gets no default signal disposition from the
# kernel, so `node server.js` as PID 1 would ignore `docker stop` and sit there
# until the 10s grace period ran out and it got SIGKILLed.
# ---------------------------------------------------------------------------

# --- deps: cached unless package*.json changes -----------------------------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- runtime ---------------------------------------------------------------
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules

# Only what the server serves or imports.
COPY package.json server.js index.html ./
COPY src ./src
COPY tools ./tools

USER node

EXPOSE 3000

# Node 22 has fetch built in, so no curl/wget in the image just for this.
# compose leans on this: the tunnel waits for `condition: service_healthy`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]

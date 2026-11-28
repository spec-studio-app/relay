# Spec Studio relay: a self-hosted remote MCP server. Its state is in a backend
# plugin. The image bundles plugin-json (RELAY_STORE=json, the default, files
# on a volume at /data) and plugin-temporal (RELAY_STORE=temporal), at the
# versions of plugins.pin.
# Multi-arch (linux/amd64, linux/arm64). The Temporal SDK (the one-time handoff
# from the old Temporal store) needs glibc, so the image uses Debian slim, not
# Alpine.

# The bundled plugins, from plugins.pin: a pinned release with its SHA-256, or
# a ref that Go builds. Go also gives curl, git and tar.
FROM golang:1.26-bookworm AS plugins
ARG TARGETPLATFORM
ARG PLUGINS_RELEASE=
WORKDIR /src
COPY plugins.pin ./
COPY scripts/fetch-plugins.sh ./scripts/
RUN PLUGINS_RELEASE="$PLUGINS_RELEASE" scripts/fetch-plugins.sh "${TARGETPLATFORM:-linux/amd64}" /out

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8760
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY package.json ./
COPY --from=plugins /out/plugin-json /out/plugin-temporal /usr/local/lib/relay/plugins/
# The CA certificates for the plugins (static Go binaries): plugin-temporal
# reaches Temporal over TLS and the bucket over HTTPS. Node has its own.
COPY --from=plugins /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN ln -s /app/dist/src/cli.js /usr/local/bin/relay && chmod +x /app/dist/src/cli.js \
 && mkdir -p /data && chown 1000:1000 /data
# The data folder of plugin-json (and of plugin-temporal's blobs when no
# bucket is set). Mount a volume here, or the state is lost with the container.
ENV RELAY_DATA_DIR=/data
VOLUME /data
# The node user (uid 1000), numeric so that runAsNonRoot can check it.
USER 1000:1000
EXPOSE 8760
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8760)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# `docker run <image>` runs the relay; `docker run <image> keys` or `pair-code` runs a command.
ENTRYPOINT ["node", "dist/src/cli.js"]
CMD ["serve"]

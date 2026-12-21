ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS workspace
WORKDIR /lab
RUN npm install -g pnpm@12.26.0 --no-audit --no-fund
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/simulator/package.json apps/simulator/
COPY packages/nmea-sim/package.json packages/nmea-sim/

FROM workspace AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY packages/nmea-sim/ packages/nmea-sim/
COPY apps/simulator/ apps/simulator/
RUN pnpm build:simulator

# Only portable JavaScript is needed for TCP. Do not build native CAN or serial bindings.
FROM workspace AS runtime-deps
RUN pnpm --filter @privatecay/simulator... install --prod --frozen-lockfile --ignore-scripts
COPY --from=build /lab/packages/nmea-sim/dist packages/nmea-sim/dist
COPY --from=build /lab/apps/simulator/dist apps/simulator/dist
COPY apps/simulator/public apps/simulator/public
RUN node --input-type=module -e 'import "./apps/simulator/dist/server.js"'

FROM ${NODE_IMAGE}
WORKDIR /lab
COPY --from=runtime-deps /lab/ ./
ARG SIM_CHANNEL=local
ARG SIM_REVISION
LABEL org.opencontainers.image.source="https://github.com/privatecay/marine-instrument-lab" \
      org.opencontainers.image.revision="${SIM_REVISION}"
ENV SIM_CHANNEL=${SIM_CHANNEL} SIM_REVISION=${SIM_REVISION}
ENV NODE_ENV=production SIM_DATA_DIR=/data SIM_HOST=0.0.0.0
EXPOSE 8080 2223
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1))"]
CMD ["node", "apps/simulator/dist/main.js"]

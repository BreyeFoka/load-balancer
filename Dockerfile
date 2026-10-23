# syntax=docker/dockerfile:1

# Multi-stage build: compile every workspace package with devDependencies,
# then ship only the compiled dist/ output, production node_modules, and the
# static UI assets. The build stage never ends up in the final image.

FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/config/package.json packages/config/
COPY packages/runtime/package.json packages/runtime/
COPY packages/proxy-http/package.json packages/proxy-http/
COPY packages/proxy-tcp/package.json packages/proxy-tcp/
COPY packages/control-api/package.json packages/control-api/
COPY packages/sdk/package.json packages/sdk/
COPY packages/server/package.json packages/server/
COPY packages/ui/package.json packages/ui/

# Installed once, from the full dependency graph, so layer caching only
# invalidates when a package.json actually changes — not on every source edit.
RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY tsconfig.json tsconfig.base.json ./
RUN pnpm exec tsc --build --pretty

# Drop devDependencies now that the TypeScript compiler has done its job; the
# runtime image only needs what dist/*.js actually imports.
RUN CI=true pnpm install --prod --frozen-lockfile --offline

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN groupadd --system balancer && useradd --system --gid balancer balancer

# pnpm keeps each package's dependencies as links in packages/<name>/node_modules
# that point into the shared store in /app/node_modules/.pnpm, so copy both.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/core/package.json ./packages/core/
COPY --from=build /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=build /app/packages/config/dist ./packages/config/dist
COPY --from=build /app/packages/config/package.json ./packages/config/
COPY --from=build /app/packages/config/node_modules ./packages/config/node_modules
COPY --from=build /app/packages/runtime/dist ./packages/runtime/dist
COPY --from=build /app/packages/runtime/package.json ./packages/runtime/
COPY --from=build /app/packages/runtime/node_modules ./packages/runtime/node_modules
COPY --from=build /app/packages/proxy-http/dist ./packages/proxy-http/dist
COPY --from=build /app/packages/proxy-http/package.json ./packages/proxy-http/
COPY --from=build /app/packages/proxy-http/node_modules ./packages/proxy-http/node_modules
COPY --from=build /app/packages/proxy-tcp/dist ./packages/proxy-tcp/dist
COPY --from=build /app/packages/proxy-tcp/package.json ./packages/proxy-tcp/
COPY --from=build /app/packages/proxy-tcp/node_modules ./packages/proxy-tcp/node_modules
COPY --from=build /app/packages/control-api/dist ./packages/control-api/dist
COPY --from=build /app/packages/control-api/package.json ./packages/control-api/
COPY --from=build /app/packages/control-api/node_modules ./packages/control-api/node_modules
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/server/package.json ./packages/server/
COPY --from=build /app/packages/server/node_modules ./packages/server/node_modules
COPY packages/ui/public ./packages/ui/public

COPY examples/lb.config.yaml ./lb.config.yaml

# The listener/TCP/admin ports below are the examples/lb.config.yaml
# defaults — override with your own config's ports via -p as needed.
EXPOSE 8080 5432 8081

USER balancer
ENV BALANCER_CONFIG=/app/lb.config.yaml

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:8081/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/server/dist/main.js"]

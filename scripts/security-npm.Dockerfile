FROM node:24-bookworm
RUN corepack enable pnpm
USER node
WORKDIR /home/node/workspace
ENV CI=true

# Only dependency metadata and patches are present while fetching packages.
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node patches/ ./patches/
RUN pnpm fetch --ignore-scripts && \
    for script in node_modules/.pnpm/@prisma+engines@*/node_modules/@prisma/engines/scripts/postinstall.js; do \
      node "$script" || exit 1; \
    done

# Source, generators and type checks stay inside the offline build.
COPY --chown=node:node . .
RUN --network=none pnpm install --offline --frozen-lockfile --ignore-scripts && \
    pnpm codegen && \
    pnpm typecheck

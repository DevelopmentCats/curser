# Local build only. Build context must be the repository root:
#   docker build -f packages/curser-server/Dockerfile .
# No images are pushed anywhere by this file.

FROM node:22-alpine

WORKDIR /app

# Drop privileges: the image ships a `node` user.
USER node

# Only the sources needed at runtime: the server package and ai-core (imported via relative paths).
COPY packages/ai-core/src packages/ai-core/src
COPY packages/ai-core/package.json packages/ai-core/package.json
COPY packages/curser-server/src packages/curser-server/src
COPY packages/curser-server/package.json packages/curser-server/package.json
COPY packages/curser-server/tsconfig.json packages/curser-server/tsconfig.json

ENV NODE_ENV=production
EXPOSE 4178

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:4178/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "packages/curser-server/src/main.ts"]

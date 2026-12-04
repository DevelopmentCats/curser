# Local build only. Build context must be the repository root:
#   docker build -f packages/curser-server/Dockerfile .
# No images are pushed anywhere by this file.

FROM node:22-alpine

WORKDIR /app

# Only the sources needed at runtime: the server package and ai-core (imported via relative paths).
COPY packages/ai-core/src packages/ai-core/src
COPY packages/ai-core/package.json packages/ai-core/package.json
COPY packages/curser-server/src packages/curser-server/src
COPY packages/curser-server/package.json packages/curser-server/package.json
COPY packages/curser-server/tsconfig.json packages/curser-server/tsconfig.json

ENV NODE_ENV=production
# Default bind stays 127.0.0.1 unless CURSER_BIND is provided.
EXPOSE 4178

CMD ["node", "--experimental-strip-types", "packages/curser-server/src/main.ts"]

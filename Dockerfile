# Stage 1: install all deps and compile TypeScript to dist/
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Test image: `docker compose run --rm test` runs the whole test suite.
# It has the dev dependencies from the build stage, plus bash, curl and jq
# because one test runs the quickstart's shell commands.
FROM build AS test
RUN apk add --no-cache bash curl jq
COPY vitest.config.ts QUICKSTART.md ./
COPY drizzle ./drizzle
COPY dashboard ./dashboard
COPY docs ./docs
COPY scripts ./scripts
COPY examples ./examples
COPY test ./test
CMD ["npx", "vitest", "run"]

# Stage 2: small runtime image with only production deps and compiled code
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY dashboard ./dashboard
EXPOSE 3000
# Apply pending migrations, then start the API
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/server.js"]

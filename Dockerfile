# Stage 1: install all deps and compile TypeScript to dist/
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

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

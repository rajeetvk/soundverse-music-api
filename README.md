# Soundverse Music API

Self-serve developer API for AI music generation. Work in progress: this is the foundation (part 1).

## Stack

TypeScript, Fastify, Postgres (Drizzle ORM), Redis, RustFS (S3-compatible storage, drop-in for MinIO), Vitest, Docker Compose.

## Run everything with Docker

```bash
docker compose up --build
curl http://localhost:3000/health
# {"status":"ok","db":"ok"}
```

The app container applies database migrations on start. The storage console (RustFS) is at http://localhost:9001 (rustfsadmin / rustfsadmin).

## Run the API on your machine (faster for development)

```bash
npm install
cp .env.example .env
docker compose up -d postgres redis rustfs   # just the dependencies
npm run db:migrate                          # create tables
npm run dev                                 # API on http://localhost:3000, restarts on save
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API with auto-reload |
| `npm test` | Run the Vitest test suite |
| `npm run typecheck` | Check TypeScript types |
| `npm run db:generate` | Write a new SQL migration after editing `src/db/schema.ts` |
| `npm run db:migrate` | Apply pending migrations |
| `npm run build` / `npm start` | Compile to `dist/` and run it |

## Layout

```
src/
  server.ts        starts the HTTP server
  app.ts           builds the Fastify app (used by server and tests)
  config.ts        reads and validates environment variables
  routes/health.ts GET /health
  db/              Drizzle schema, connection, migration runner
  auth/ keys/ billing/ jobs/ providers/ webhooks/   feature modules (coming next)
drizzle/           generated SQL migrations
test/              Vitest tests
```

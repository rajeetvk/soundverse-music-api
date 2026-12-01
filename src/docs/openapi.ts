import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { z } from 'zod';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { errorSchema } from '../keys/schemas.js';

// The OpenAPI spec is generated from the same Zod schemas that validate
// requests and shape responses, so the docs can't drift from the code.
// Served at /openapi.json, browsable at /docs, and saved to
// docs/openapi.json by `npm run openapi`.

// Routes anyone can call without an API key.
const PUBLIC_ROUTES = new Set([
  'POST /v1/accounts',
  'POST /v1/auth/login',
  'GET /v1/auth/verify-email',
  'POST /v1/auth/resend-verification',
  'POST /v1/dashboard/sessions',
  'GET /health',
]);

// Groups for the docs page, by path.
const TAGS: [RegExp, string][] = [
  [/^\/v1\/(accounts|auth|me)/, 'Accounts'],
  [/^\/v1\/keys/, 'API keys'],
  [/^\/v1\/generations/, 'Generations'],
  [/^\/v1\/usage/, 'Usage'],
  [/^\/v1\/webhook_endpoints/, 'Webhooks'],
  [/^\/v1\/audit_events/, 'Audit log'],
  [/^\/v1\/dashboard/, 'Dashboard'],
  [/^\/health/, 'Health'],
];

const errorJson = z.toJSONSchema(errorSchema);

const DESCRIPTION = `
An API for generating music. Start a job, then poll it or get a webhook when it's done.

**Authentication.** Send your secret key as \`Authorization: Bearer sk_test_...\` (or \`sk_live_...\`).
Test keys use a mock model and are free. Live keys call a real model and use your plan's credits.

**Errors.** Every error has the same body:
\`{"error": {"type", "code", "message", "request_id"}}\`. Branch on \`code\`; \`message\` is for humans.

**Rate limits.** Every authenticated response has \`X-RateLimit-Limit\`, \`X-RateLimit-Remaining\` and
\`X-RateLimit-Reset\` (plus \`-Hour\` and \`-Day\` variants). A 429 has \`Retry-After\` in seconds.

**Idempotency.** POST requests that create or change something accept an \`Idempotency-Key\` header.
A retry with the same key and body within 24 hours returns the first response and never creates or bills twice.
`.trim();

// Call before registering routes: the spec only sees routes added after it.
export function registerOpenApi(app: FastifyInstance) {
  app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Soundverse Music API', version: '1.0.0', description: DESCRIPTION },
      servers: [{ url: 'http://localhost:3000', description: 'Local (docker compose up)' }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', description: 'Your API key, e.g. sk_test_...' },
        },
      },
      security: [{ bearerAuth: [] }],
      tags: TAGS.map(([, name]) => ({ name })),
    },
    transform: (input) => {
      const { url, route } = input;
      const methods = [route.method].flat();
      // The admin route uses a separate operator token; it's not part of the public API.
      if (url.startsWith('/v1/admin')) return { schema: { ...input.schema, hide: true }, url };

      const out = jsonSchemaTransform(input);
      const schema = (out.schema ?? {}) as Record<string, unknown>; // routes without a schema have none
      out.schema = schema;
      const tag = TAGS.find(([re]) => re.test(url))?.[1];
      if (tag) schema.tags = [tag];
      if (methods.some((m) => PUBLIC_ROUTES.has(`${m} ${url}`))) schema.security = [];
      // Any route can fail with the standard error body (401, 429, 500...).
      schema.response = { ...(schema.response as object), default: { description: 'Error', ...errorJson } };
      return out;
    },
  });
  app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}

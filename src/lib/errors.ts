import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

// Throw this from any route to send a clean error response:
//   throw new ApiError(404, 'not_found', 'API key not found')
export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// Unknown routes use the same error shape as everything else.
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  return reply
    .code(404)
    .send({ error: { code: 'not_found', message: `Route ${request.method} ${request.url} not found` } });
}

// Every error leaves the API in the same shape: { error: { code, message } }
export function errorHandler(err: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (err instanceof ApiError) {
    return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
  }
  if (hasZodFastifySchemaValidationErrors(err)) {
    return reply.code(400).send({
      error: {
        code: 'validation_error',
        message: 'Request is invalid',
        details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      },
    });
  }
  if (err.statusCode && err.statusCode < 500) {
    return reply.code(err.statusCode).send({ error: { code: 'bad_request', message: err.message } });
  }
  request.log.error({ err }, 'unhandled error');
  return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong' } });
}

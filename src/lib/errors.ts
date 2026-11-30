import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

// Every error leaves the API in one shape (from the brief):
//   { "error": { "type", "code", "message", "request_id" } }
// `type` is the broad category a client can switch on; `code` is the exact reason.
export type ErrorType =
  | 'invalid_request_error' // 400, 404, 409: fix the request
  | 'authentication_error' // 401: missing, invalid or revoked key
  | 'permission_error' // 403: valid key, but not allowed (scope, plan, license)
  | 'billing_error' // 402: allowance used up
  | 'rate_limit_error' // 429: too many requests
  | 'api_error'; // 500: our fault

const TYPE_BY_STATUS: Record<number, ErrorType> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'invalid_request_error',
  409: 'invalid_request_error',
  415: 'invalid_request_error',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
};

// Throw this from any route to send a clean error response:
//   throw new ApiError(404, 'not_found', 'API key not found')
export class ApiError extends Error {
  public type: ErrorType;
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    type?: ErrorType,
  ) {
    super(message);
    this.type = type ?? TYPE_BY_STATUS[statusCode] ?? 'api_error';
  }
}

function body(request: FastifyRequest, type: ErrorType, code: string, message: string, extra?: object) {
  return { error: { type, code, message, request_id: request.id, ...extra } };
}

// Unknown routes use the same error shape as everything else.
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  return reply
    .code(404)
    .send(body(request, 'invalid_request_error', 'not_found', `Route ${request.method} ${request.url} not found`));
}

export function errorHandler(err: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (err instanceof ApiError) {
    return reply.code(err.statusCode).send(body(request, err.type, err.code, err.message));
  }
  if (hasZodFastifySchemaValidationErrors(err)) {
    return reply.code(400).send(
      body(request, 'invalid_request_error', 'validation_error', 'Request is invalid', {
        details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      }),
    );
  }
  if (err.statusCode && err.statusCode < 500) {
    return reply
      .code(err.statusCode)
      .send(body(request, TYPE_BY_STATUS[err.statusCode] ?? 'invalid_request_error', 'bad_request', err.message));
  }
  request.log.error({ err }, 'unhandled error');
  return reply.code(500).send(body(request, 'api_error', 'internal_error', 'Something went wrong'));
}

// What an API key is allowed to do. Each route declares the scope it needs.
export const SCOPES = [
  'generations:write', // start music generation jobs
  'generations:read', // check job status, download results
  'usage:read', // see credits and usage
  'webhooks:manage', // register webhook endpoints
  'keys:manage', // create, list and revoke API keys
] as const;

export type Scope = (typeof SCOPES)[number];

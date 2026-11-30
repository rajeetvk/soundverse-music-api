import { setTimeout as sleep } from 'node:timers/promises';
import type { License } from '../billing/pricing.js';
import { ProviderError, type GenerateRequest, type GenerateResult, type MusicProvider } from './types.js';

// Real music models, called through fal.ai's queue API.
//
// Why fal: one account and one API key reach several music models, so
// failover between two different models (DECISIONS #28) needs no second
// vendor contract. Its terms allow building a product on top for your own
// customers, as long as you don't hand them fal's API directly (we don't:
// customers only ever see our API).
//
// The queue API is asynchronous, like ours:
//   POST {base}/{model}                      -> { request_id, status_url, response_url, cancel_url }
//   GET  status_url                          -> { status: IN_QUEUE | IN_PROGRESS | COMPLETED, error? }
//   GET  response_url                        -> the model's output, e.g. { audio: { url, content_type } }
//   PUT  cancel_url                          -> stop it (we do this when we give up)
// Auth: "Authorization: Key <FAL_KEY>".

export interface FalModelSpec {
  id: string; // fal model id, also what we record as the job's `model`
  capabilities: { licenses: readonly License[]; maxDurationSec: number; vocals: boolean };
  // Our request -> this model's input fields.
  input(req: GenerateRequest): Record<string, unknown>;
}

// Stable Audio 2.5 (Stability AI). $0.20 per song on fal, whatever the
// length, up to 190 s. Instrumental only. Stability's Community License says
// you own what you generate and doesn't restrict where it's used, so it can
// back all three licenses we sell (for an org under USD 1M revenue; above
// that Stability requires an Enterprise license, see DECISIONS #27).
export const STABLE_AUDIO_25: FalModelSpec = {
  id: 'fal-ai/stable-audio-25/text-to-audio',
  capabilities: { licenses: ['royalty_free', 'sync', 'full_ownership'], maxDurationSec: 190, vocals: false },
  input: (req) => ({ prompt: req.prompt, seconds_total: req.durationSec }),
};

// Eleven Music (ElevenLabs). $0.80 per started minute on fal, up to 10 min,
// can sing. Its terms exclude film, TV and radio on every plan below
// Enterprise, and don't transfer ownership, so it may only back
// royalty_free: never sync or full_ownership.
export const ELEVEN_MUSIC: FalModelSpec = {
  id: 'fal-ai/elevenlabs/music',
  capabilities: { licenses: ['royalty_free'], maxDurationSec: 300, vocals: true },
  input: (req) => ({
    prompt: req.prompt,
    music_length_ms: Math.max(3000, req.durationSec * 1000),
    force_instrumental: req.instrumental,
    output_format: 'mp3_44100_128',
  }),
};

export const FAL_MODELS = { 'fal-stable-audio': STABLE_AUDIO_25, 'fal-eleven-music': ELEVEN_MUSIC } as const;
export type FalModelName = keyof typeof FAL_MODELS;

export interface FalOptions {
  apiKey: string;
  spec: FalModelSpec;
  baseUrl?: string; // https://queue.fal.run; tests point it at a fake server
  pollIntervalMs?: number;
  maxAudioBytes?: number;
  // Lower than the model's own limit, to cap spend (FAL_MAX_DURATION_SEC).
  maxDurationSec?: number;
  fetch?: typeof fetch;
}

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

export function createFalProvider(opts: FalOptions): MusicProvider {
  const base = (opts.baseUrl ?? 'https://queue.fal.run').replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const pollMs = opts.pollIntervalMs ?? 1000;
  const auth = { authorization: `Key ${opts.apiKey}` };
  const capabilities = {
    ...opts.spec.capabilities,
    maxDurationSec: Math.min(opts.spec.capabilities.maxDurationSec, opts.maxDurationSec ?? Infinity),
  };

  // Turns an HTTP answer into data or a ProviderError that says whether
  // retrying (or failing over) makes sense.
  async function call(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, signal, headers: { ...auth, ...(init.headers ?? {}) } });
    } catch (err) {
      if (signal.aborted) throw err; // our timeout: let the worker report provider_timeout
      throw new ProviderError('provider_unreachable', `Could not reach fal: ${(err as Error).message}`, true);
    }
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError('provider_auth', 'fal rejected the API key (check FAL_KEY)', false);
    }
    if (res.status === 422 || res.status === 400) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError('provider_rejected', `fal rejected the request: ${detail.slice(0, 300)}`, false);
    }
    if (!res.ok) {
      // 429 (rate limit), 5xx: temporary
      throw new ProviderError('provider_error', `fal answered HTTP ${res.status}`, true);
    }
    return res.json();
  }

  // URLs from fal's answers are only followed if they point at fal itself
  // (the same origin we submitted to). A bad answer can't send our server
  // (with our API key in the header) somewhere else.
  function sameOrigin(url: unknown): string {
    if (typeof url !== 'string' || new URL(url).origin !== new URL(base).origin) {
      throw new ProviderError('provider_error', 'fal returned an unexpected URL', true);
    }
    return url;
  }

  return {
    model: opts.spec.id,
    capabilities,
    async generate(req, signal): Promise<GenerateResult> {
      const submitted = await call(
        `${base}/${opts.spec.id}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(opts.spec.input(req)) },
        signal,
      );
      const statusUrl = sameOrigin(submitted.status_url);
      const responseUrl = sameOrigin(submitted.response_url);
      const cancelUrl = typeof submitted.cancel_url === 'string' ? sameOrigin(submitted.cancel_url) : null;

      try {
        // Poll until done. The worker's timeout aborts `signal`, which ends
        // the sleep or the fetch in progress.
        for (;;) {
          const status = await call(statusUrl, { method: 'GET' }, signal);
          if (status.status === 'COMPLETED') {
            if (status.error) {
              throw new ProviderError('provider_error', `The model failed: ${String(status.error).slice(0, 300)}`, true);
            }
            break;
          }
          await sleep(pollMs, undefined, { signal });
        }
        const output = await call(responseUrl, { method: 'GET' }, signal);
        return await download(output, req, signal);
      } catch (err) {
        // Giving up (timeout or error): tell fal to stop, so we aren't billed
        // for work nobody will use. Best effort, never awaited for long.
        if (cancelUrl && signal.aborted) {
          doFetch(cancelUrl, { method: 'PUT', headers: auth, signal: AbortSignal.timeout(5000) }).catch(() => {});
        }
        throw err;
      }
    },
  };

  async function download(output: any, req: GenerateRequest, signal: AbortSignal): Promise<GenerateResult> {
    const file = output?.audio ?? output?.audio_file;
    if (!file || typeof file.url !== 'string' || !/^https?:\/\//.test(file.url)) {
      throw new ProviderError('provider_error', 'fal returned no audio', true);
    }
    let res: Response;
    try {
      res = await doFetch(file.url, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ProviderError('provider_unreachable', 'Could not download the audio from fal', true);
    }
    if (!res.ok) throw new ProviderError('provider_error', `Audio download answered HTTP ${res.status}`, true);
    const declared = Number(res.headers.get('content-length') ?? 0);
    const max = opts.maxAudioBytes ?? MAX_AUDIO_BYTES;
    if (declared > max) throw new ProviderError('provider_error', 'The audio file is too large', false);
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length > max) throw new ProviderError('provider_error', 'The audio file is too large', false);

    const type = String(file.content_type ?? res.headers.get('content-type') ?? '');
    const isWav = type.includes('wav') || /\.wav(\?|$)/i.test(file.url) || audio.subarray(0, 4).toString() === 'RIFF';
    return {
      audio,
      format: isWav ? 'wav' : 'mp3',
      contentType: isWav ? 'audio/wav' : 'audio/mpeg',
      durationSec: req.durationSec,
    };
  }
}

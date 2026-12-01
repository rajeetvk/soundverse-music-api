import type { License } from '../billing/pricing.js';

// Every music model sits behind this one interface, so swapping or adding a
// provider touches only src/providers/.
export interface GenerateRequest {
  prompt: string;
  durationSec: number;
  instrumental: boolean;
}

export interface GenerateResult {
  audio: Buffer;
  format: 'wav' | 'mp3';
  contentType: string;
  durationSec: number; // actual length of the audio returned
}

// What a model may be used for. `licenses` comes from the model's own terms:
// we only sell a license on a model whose terms allow it (see DECISIONS #27).
export interface ProviderCapabilities {
  licenses: readonly License[];
  maxDurationSec: number;
  vocals: boolean;
}

export interface MusicProvider {
  // Recorded on every job, so the customer knows exactly which model made their audio.
  model: string;
  capabilities: ProviderCapabilities;
  generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult>;
}

// retryable: worth trying again, or trying another model (timeout, 5xx,
// rate limit). Not retryable: the request itself was refused (bad input,
// wrong API key), so another attempt would fail the same way.
export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable: boolean,
  ) {
    super(message);
  }
}

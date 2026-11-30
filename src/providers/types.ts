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

export interface MusicProvider {
  // Recorded on every job, so the customer knows exactly which model made their audio.
  model: string;
  generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult>;
}

// retryable: worth trying again (timeout, 5xx). Not retryable: the provider
// rejected the request itself (for example, prompt refused).
export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable: boolean,
  ) {
    super(message);
  }
}

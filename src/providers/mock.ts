import { setTimeout as sleep } from 'node:timers/promises';
import { LICENSES } from '../billing/pricing.js';
import { ProviderError, type GenerateRequest, type GenerateResult, type MusicProvider } from './types.js';

export interface MockOptions {
  latencyMs: number; // how long a generation "takes"
  failureRate: number; // 0 to 1: share of generations that fail halfway
  random?: () => number; // injectable for tests
  model?: string; // to tell two mocks apart in failover tests
}

// A stand-in for a real model, used by every test key and by the test suite.
// It waits `latencyMs`, can fail halfway through, and returns a real WAV
// file (a soft sine tone) of the requested length.
export function createMockProvider(options: MockOptions): MusicProvider {
  const random = options.random ?? Math.random;
  return {
    model: options.model ?? 'soundverse/mock-sine-1',
    // The mock is ours: it can stand in for anything.
    capabilities: { licenses: LICENSES, maxDurationSec: 300, vocals: true },
    async generate(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult> {
      const willFail = random() < options.failureRate;
      // abortable sleep: a timeout or cancel stops the wait immediately
      await sleep(willFail ? options.latencyMs / 2 : options.latencyMs, undefined, { signal });
      if (willFail) throw new ProviderError('provider_error', 'Mock provider failed halfway through', true);

      return {
        audio: sineWav(request.durationSec),
        format: 'wav',
        contentType: 'audio/wav',
        durationSec: request.durationSec,
      };
    },
  };
}

// 8 kHz mono 16-bit PCM: small files (16 KB per second), still a real, playable WAV.
function sineWav(seconds: number): Buffer {
  const sampleRate = 8000;
  const samples = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000), 44 + i * 2);
  }
  return buf;
}

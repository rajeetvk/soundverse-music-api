import http from 'node:http';
import type { AddressInfo } from 'node:net';

// A stand-in for fal.ai's queue API, so the real adapter can be tested
// without an API key or spending money. It behaves like fal: submit returns
// URLs, status goes IN_QUEUE -> IN_PROGRESS -> COMPLETED, then the result
// points at an audio file to download.
export interface FakeFalOptions {
  // How each phase answers; override to simulate failures.
  submitStatus?: number;
  pollsBeforeDone?: number; // how many status polls before COMPLETED
  completedError?: string; // COMPLETED with an error instead of a result
  audio?: Buffer;
  audioContentType?: string;
  responseUrlOverride?: string; // to test a result URL on another host
  neverFinishes?: boolean;
}

export interface FakeFal {
  baseUrl: string;
  submissions: { model: string; body: any; auth: string | undefined }[];
  cancels: string[];
  close(): Promise<void>;
}

export const TINY_WAV = (() => {
  const b = Buffer.alloc(44 + 16);
  b.write('RIFF', 0);
  b.write('WAVE', 8);
  return b;
})();

export async function startFakeFal(opts: FakeFalOptions = {}): Promise<FakeFal> {
  const submissions: FakeFal['submissions'] = [];
  const cancels: string[] = [];
  const polls = new Map<string, number>();
  let counter = 0;
  let base = '';

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url!, base);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };

      if (url.pathname === '/files/song') {
        res.writeHead(200, { 'content-type': opts.audioContentType ?? 'audio/wav' }).end(opts.audio ?? TINY_WAV);
        return;
      }
      const m = url.pathname.match(/^\/(.+)\/requests\/(req_\d+)(\/status|\/cancel)?$/);
      if (req.method === 'POST' && !m) {
        submissions.push({ model: url.pathname.slice(1), body: JSON.parse(raw || '{}'), auth: req.headers.authorization });
        if (opts.submitStatus && opts.submitStatus !== 200) return json(opts.submitStatus, { detail: 'nope' });
        const id = `req_${++counter}`;
        // Like fal: status/result URLs use only owner/app, not the subpath.
        const app = url.pathname.slice(1).split('/').slice(0, 2).join('/');
        return json(200, {
          request_id: id,
          status_url: `${base}/${app}/requests/${id}/status`,
          response_url: opts.responseUrlOverride ?? `${base}/${app}/requests/${id}`,
          cancel_url: `${base}/${app}/requests/${id}/cancel`,
        });
      }
      if (!m) return json(404, {});
      const [, , id, suffix] = m;
      if (suffix === '/cancel') {
        cancels.push(id!);
        return json(202, { status: 'CANCELLATION_REQUESTED' });
      }
      if (suffix === '/status') {
        const n = (polls.get(id!) ?? 0) + 1;
        polls.set(id!, n);
        if (opts.neverFinishes || n <= (opts.pollsBeforeDone ?? 2)) {
          return json(200, { status: n === 1 ? 'IN_QUEUE' : 'IN_PROGRESS' });
        }
        return json(200, opts.completedError ? { status: 'COMPLETED', error: opts.completedError } : { status: 'COMPLETED' });
      }
      return json(200, { audio: { url: `${base}/files/song`, content_type: opts.audioContentType ?? 'audio/wav' } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl: base,
    submissions,
    cancels,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

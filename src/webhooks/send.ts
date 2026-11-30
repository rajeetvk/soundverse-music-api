import http from 'node:http';
import https from 'node:https';
import type { UrlGuard } from './url-guard.js';

export interface SendResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

// POSTs one webhook. Never throws: every outcome is a SendResult, so the
// caller only has to decide "done" or "retry later".
//
// Deliberately plain node:http instead of fetch:
//   - `lookup` lets the SSRF guard check the exact address we connect to
//   - redirects are NOT followed (http.request never follows them). A 302 to
//     http://169.254.169.254 would otherwise walk straight past the guard.
export async function sendWebhook(
  guard: UrlGuard,
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<SendResult> {
  let url: URL;
  try {
    url = guard.parse(rawUrl);
    // IP-literal URLs never go through `lookup`, so check them here. For
    // hostnames this resolves once more; the lookup below is the check that counts.
    await guard.resolveSafe(url.hostname);
  } catch (err) {
    return { ok: false, statusCode: null, error: (err as Error).message };
  }

  const client = url.protocol === 'https:' ? https : http;
  return new Promise<SendResult>((resolve) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': 'Soundverse-Webhooks/1.0',
        },
        lookup: guard.lookup as unknown as http.RequestOptions['lookup'],
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        // We only need the status code. Throw the body away without reading
        // it into memory (a hostile receiver could send gigabytes).
        res.resume();
        res.on('error', () => {}); // e.g. the timeout firing mid-body: we already have our answer
        const status = res.statusCode ?? 0;
        resolve({
          ok: status >= 200 && status < 300,
          statusCode: status,
          error: status >= 200 && status < 300 ? null : `Receiver answered HTTP ${status}`,
        });
      },
    );
    req.on('error', (err) => {
      const timedOut = err.name === 'AbortError' || err.name === 'TimeoutError';
      resolve({ ok: false, statusCode: null, error: timedOut ? `No response within ${timeoutMs}ms` : err.message });
    });
    req.end(body);
  });
}

// A minimal webhook receiver, for trying webhooks on your own machine.
//
//   1. Register an endpoint and copy the secret it returns (shown once):
//        POST /v1/webhook_endpoints {"url": "http://host.docker.internal:4242/webhooks"}
//      (host.docker.internal is how the worker inside Docker reaches your
//      machine. That's a private address, so set WEBHOOK_ALLOW_PRIVATE_URLS=true
//      in .env for local testing only.)
//   2. Run:  WEBHOOK_SECRET=whsec_... npx tsx examples/webhook-receiver.ts
//   3. Start a generation and watch it arrive here, verified.
import http from 'node:http';
import { SIGNATURE_HEADER, verifySignature, WebhookVerificationError } from '../src/webhooks/signature.js';

const secret = process.env.WEBHOOK_SECRET;
if (!secret) {
  console.error('Set WEBHOOK_SECRET to the secret returned when you registered the endpoint');
  process.exit(1);
}
const port = Number(process.env.RECEIVER_PORT ?? 4242);

// Event ids we've already handled. Retries carry the same id, so this is how a
// receiver makes sure it acts on each event once. (A real one would keep these
// in its database.)
const seen = new Set<string>();

http
  .createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        // Verify the RAW body, before parsing it.
        verifySignature({ payload: raw, header: req.headers[SIGNATURE_HEADER] as string | undefined, secret });
      } catch (err) {
        if (err instanceof WebhookVerificationError) {
          console.log(`REJECTED: ${err.message}`);
          res.writeHead(400).end();
          return;
        }
        throw err;
      }
      const event = JSON.parse(raw);
      if (seen.has(event.id)) {
        console.log(`duplicate ${event.id}, already handled`);
      } else {
        seen.add(event.id);
        const job = event.data.object;
        console.log(`VERIFIED ${event.type} ${event.id}: ${job.id} is ${job.status}`);
        if (job.output) console.log(`  audio: ${job.output.audio_url}`);
      }
      // Answer 2xx quickly; do slow work after (or in a queue).
      res.writeHead(200).end();
    });
  })
  .listen(port, () => console.log(`listening on http://localhost:${port}/webhooks`));

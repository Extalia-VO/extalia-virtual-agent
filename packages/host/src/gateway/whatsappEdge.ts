import { createServer } from 'node:http';
import { PayloadTooLargeError, readBoundedBody } from './webhookEdge.js';
import {
  parseWhatsAppStatusWebhooks, verifyWhatsAppWebhookChallenge, verifyWhatsAppWebhookSignature,
  type WhatsAppWebhookStatusEvent,
} from './whatsapp.js';

export const WA_CALLBACK = '/hooks/whatsapp';
const limit = 65_536;

interface EdgeInput {
  appSecret: string;
  verifyToken: string;
  businessAccountId: string;
  phoneNumberId: string;
  recipient: string;
  message: (text: string, timestamp: number, identityChanged: boolean) => void;
  receipt: (event: WhatsAppWebhookStatusEvent, callbackId?: string) => void;
}
type Request = { method: string; url: string; signature?: string; body: Buffer };
export type WhatsAppHandler = (request: Request) => { code: number; challenge?: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function items(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}

/** Only matching receipts and consent signals cross the boundary. No RPC, prompts or generic relay. */
export function whatsAppHandler(config: EdgeInput): WhatsAppHandler {
  return ({ method, url, signature, body }) => {
    if (url.split('?')[0] !== WA_CALLBACK) return { code: 404 };
    if (method === 'GET') {
      const query = new URL(url, 'http://127.0.0.1').searchParams;
      const result = verifyWhatsAppWebhookChallenge({
        'hub.mode': query.get('hub.mode') ?? undefined,
        'hub.verify_token': query.get('hub.verify_token') ?? undefined,
        'hub.challenge': query.get('hub.challenge') ?? undefined,
      }, config.verifyToken);
      return result.ok ? { code: 200, challenge: result.challenge } : { code: 403 };
    }
    if (method !== 'POST') return { code: 405 };
    if (body.length > limit) return { code: 413 };
    if (!verifyWhatsAppWebhookSignature(body, signature, config.appSecret)) return { code: 403 };
    let payload;
    try { payload = record(JSON.parse(body.toString('utf8'))); } catch { return { code: 400 }; }
    if (payload.object !== 'whatsapp_business_account') return { code: 400 };
    for (const entry of items(payload.entry)) {
      if (entry.id !== config.businessAccountId) continue;
      for (const change of items(entry.changes)) {
        const value = record(change.value);
        if (change.field !== 'messages' || value.messaging_product !== 'whatsapp'
          || record(value.metadata).phone_number_id !== config.phoneNumberId) continue;
        for (const msg of items(value.messages)) {
          const system = record(msg.system);
          const changed = msg.type === 'system'
            && (msg.from === config.recipient || system.wa_id === config.recipient || system.customer === config.recipient);
          if (changed) { config.message('', 0, true); continue; }
          if (msg.from !== config.recipient || !msg.id || msg.type !== 'text') continue;
          const text = record(msg.text).body;
          if (typeof text === 'string') config.message(text.trim(), Number(msg.timestamp) * 1000, false);
        }
        for (const status of items(value.statuses)) {
          if (status.recipient_id !== config.recipient) continue;
          const [event] = parseWhatsAppStatusWebhooks({
            entry: [{ changes: [{ value: { metadata: value.metadata, statuses: [status] } }] }],
          });
          const id = status.biz_opaque_callback_data;
          if (event) config.receipt(event, typeof id === 'string' ? id : undefined);
        }
      }
    }
    return { code: 200 };
  };
}

/** Dedicated loopback port. Expose only WA_CALLBACK through an operator-managed HTTPS proxy. */
export async function listenWhatsApp(port: number, handle: WhatsAppHandler, onError: () => void) {
  let start = Date.now(), count = 0;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('connection', 'close');
    if (Date.now() - start >= 60_000) { start = Date.now(); count = 0; }
    if (++count > 120) { res.writeHead(429).end(); return; }
    try {
      const signature = req.headers['x-hub-signature-256'];
      const result = handle({
        url: req.url ?? '', method: req.method ?? '', body: await readBoundedBody(req, limit),
        signature: typeof signature === 'string' ? signature : undefined,
      });
      res.writeHead(result.code).end(result.challenge ?? '');
    } catch (error) {
      res.writeHead(error instanceof PayloadTooLargeError ? 413 : 503).end();
    }
  });
  server.maxConnections = 16;
  server.setTimeout(10000, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      server.on('error', onError);
      resolve();
    });
  });
  return () => { server.close(); server.closeAllConnections(); };
}

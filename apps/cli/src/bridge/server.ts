import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { decodeAgentTeam } from '@extalia/core';
import {
  ATTACHMENT_BODY_HEADER,
  GOAL_DOCUMENT_BODY_HEADER,
  hasBridgeScope,
  isAgentHostMethod,
  MAX_ATTACHMENT_REQUEST_BYTES,
  MAX_GOAL_DOCUMENT_RPC_BODY_BYTES,
  normalizeMissionPlanRequest,
  normalizeSessionOptions,
  normalizeSkillRegistryPageInput,
  normalizeTeamPlanRequest,
  requiredBridgeScopeForMethod,
  type AgentHostApi,
  type BridgeClientScope,
  type PromptQueueStatus,
  type UpdateStatus,
} from '@extalia/platform';
import { BridgePairingError, type BridgePairingStore } from './pairing';

/**
 * The local Extalia Bridge: serves the web UI and exposes the agent host over
 * HTTP + Server-Sent Events on the loopback interface only.
 *
 * Defenses: loopback bind, Host allow-list (DNS rebinding), per-launch token
 * (constant-time compare), Origin check, JSON-only bodies (forces a CORS
 * preflight, which fails because no CORS headers are ever sent), body limit.
 */

export const BRIDGE_HOST = '127.0.0.1';
export const TOKEN_HEADER = 'x-extalia-token';
export const MAX_BODY_BYTES = 1024 * 1024;
export const PING_INTERVAL_MS = 15_000;
/** A client that stops reading events is dropped instead of buffering without bound; it reconnects and reloads. */
const MAX_EVENT_BACKLOG_BYTES = 8 * 1024 * 1024;

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // GLTFLoader decodes embedded textures from local object URLs.
  "img-src 'self' data: blob:",
  // The Splash plays its pre-rendered office loop from the web build.
  "media-src 'self'",
  "connect-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.ktx2': 'image/ktx2',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * One `bytes=` range of a file of `size` bytes, as inclusive offsets. `undefined` means serve the
 * whole file (no header, several ranges or an unknown unit); `null` means unsatisfiable (416).
 * Media elements use ranges to seek and loop, e.g. the Splash video.
 */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const match = header?.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 && size > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : null;
}

/** Cheap strong validator from size, mtime and inode; the file is never hashed per request. */
export function staticEtag(info: { size: number; mtimeMs: number; ino: number }): string {
  return `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}-${info.ino.toString(16)}"`;
}

const stripWeak = (tag: string) => tag.trim().replace(/^W\//, '');

/** RFC 9110 If-None-Match (weak comparison) wins over If-Modified-Since; true means answer 304. */
export function isNotModified(headers: IncomingMessage['headers'], etag: string, mtimeMs: number): boolean {
  const noneMatch = headers['if-none-match'];
  if (noneMatch !== undefined) {
    const value = String(noneMatch).trim();
    if (value === '*') return true;
    const own = stripWeak(etag);
    return value.split(',').some(tag => stripWeak(tag) === own);
  }
  const since = headers['if-modified-since'];
  if (since === undefined) return false;
  const time = Date.parse(since);
  return !Number.isNaN(time) && Math.floor(mtimeMs / 1000) * 1000 <= time;
}

/** If-Range: a range is honoured only while the validator still matches (strong comparison). */
export function ifRangeAllowsRange(headers: IncomingMessage['headers'], etag: string, lastModified: string): boolean {
  const value = String(headers['if-range'] ?? '').trim();
  if (!value) return true;
  return value.startsWith('"') ? value === etag : value === lastModified;
}

/** Thrown by update handlers to refuse a request with a specific status (for example 409 while agents work). */
export class BridgeRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface BridgeUpdates {
  status(): UpdateStatus;
  check(): Promise<UpdateStatus>;
  /** Start installing; resolves to the status to report, or throws BridgeRequestError. */
  install(): Promise<UpdateStatus>;
}

export interface BridgeServerOptions {
  port: number;
  /** Loopback only; defaults to 127.0.0.1. */
  host?: string;
  /** Directory with the built web UI (index.html and assets). */
  webRoot: string;
  /** 64 hex characters; a fresh random token by default. */
  token?: string;
  /** Resolves to the agent host, or rejects with the reason agents are unavailable. */
  agents(): Promise<AgentHostApi>;
  updates: BridgeUpdates;
  hooks?(request: IncomingMessage, response: ServerResponse, app: string): Promise<void>;
  codexPermissions?(request: IncomingMessage, response: ServerResponse): Promise<void>;
  pairing?: BridgePairingStore;
  pingIntervalMs?: number;
  maxBodyBytes?: number;
}

export interface BridgeServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

export function createToken(): string {
  return randomBytes(32).toString('hex');
}

/** Constant-time token comparison; hashing first makes inputs of any length comparable. */
export function tokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || !given) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(given));
}

/** Add the Bridge token for the web client and root relative asset URLs so deep links resolve. */
export function injectBridgeToken(html: string, token: string): string {
  const meta = `<meta name="extalia-bridge" content="${token}">`;
  // The UI is built with relative URLs for Desktop's app protocol; the Bridge always serves it from `/`.
  const rooted = html.replace(/(\s(?:src|href)=["'])\.\//g, '$1/');
  const head = /<head(?:\s[^>]*)?>/i;
  return head.test(rooted) ? rooted.replace(head, match => `${match}\n    ${meta}`) : `${meta}\n${rooted}`;
}

/** Map a URL path to a file inside the web root; undefined for anything that would escape it. */
export function resolveStaticFile(webRoot: string, pathname: string): string | undefined {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return undefined; }
  if (decoded.includes('\0')) return undefined;
  const relative = decoded.replace(/^[/\\]+/, '') || 'index.html';
  const root = path.resolve(webRoot);
  const file = path.resolve(root, relative);
  return file.startsWith(root + path.sep) ? file : undefined;
}

function isJsonContentType(value: string | undefined): boolean {
  return value?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' && error ? error : 'Unexpected error.';
}

/** Oversized uploads up to this multiple of the limit are read and discarded before answering. */
const DRAIN_FACTOR = 4;
const DRAIN_TIMEOUT_MS = 5_000;

class BodyTooLargeError extends Error {
  /** Settles once the rest of the upload was discarded (or abandoned), so the client can read the 413. */
  constructor(readonly drained: Promise<void>) { super('Request body too large.'); }
}

/**
 * Answering while the client is still uploading resets the connection, and the
 * client then sees a write error instead of the 413. Slightly oversized bodies
 * are therefore discarded first; anything larger, or slower, is cut off.
 */
function drain(request: IncomingMessage, limit: number, received: number): Promise<void> {
  if (request.complete) return Promise.resolve();
  return new Promise(resolve => {
    let size = received;
    const done = () => { clearTimeout(timer); request.off('data', onData); resolve(); };
    const onData = (chunk: Buffer) => { size += chunk.length; if (size > limit * DRAIN_FACTOR) done(); };
    const timer = setTimeout(done, DRAIN_TIMEOUT_MS);
    request.on('data', onData);
    request.once('end', done);
    request.once('close', done);
    request.once('error', done);
    request.resume();
  });
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(request.headers['content-length']);
  if (declared > limit) {
    return Promise.reject(new BodyTooLargeError(declared <= limit * DRAIN_FACTOR ? drain(request, limit, 0) : Promise.resolve()));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) { chunks.push(chunk); return; }
      request.off('data', onData);
      reject(new BodyTooLargeError(drain(request, limit, size)));
    };
    request.on('data', onData);
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}

function send(response: ServerResponse, status: number, body: string | Buffer, headers: OutgoingHttpHeaders, head = false): void {
  const buffer = typeof body === 'string' ? Buffer.from(body) : body;
  response.writeHead(status, { ...headers, 'Content-Length': buffer.length });
  response.end(head ? undefined : buffer);
}

function sendJson(response: ServerResponse, status: number, value: unknown, headers: OutgoingHttpHeaders = {}): void {
  send(response, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
}

const sendError = (response: ServerResponse, status: number, error: string, headers?: OutgoingHttpHeaders) => sendJson(response, status, { error }, headers);

const MISSING_WEB_PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Extalia</title></head>
  <body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5">
    <h1>The Extalia web UI is not bundled</h1>
    <p>This copy of the <code>extalia</code> command was built without the web UI. From a source checkout, build both and start again:</p>
    <pre>pnpm --filter @extalia/web build
pnpm --filter extalia-vo build
node apps/cli/dist/extalia.mjs</pre>
  </body>
</html>
`;

type ApiCaller =
  | { kind: 'master'; scopes: readonly BridgeClientScope[] }
  | { kind: 'client'; clientId: string; scopes: readonly BridgeClientScope[] };

type Route = {
  method: 'GET' | 'POST';
  requiredScope?: BridgeClientScope;
  handle(request: IncomingMessage, response: ServerResponse, caller: ApiCaller): Promise<void> | void;
};

function pairingErrorStatus(code: BridgePairingError['code']): number {
  switch (code) {
    case 'invalid': return 400;
    case 'invalid_code': return 401;
    case 'not_found': return 404;
    case 'expired':
    case 'consumed': return 410;
    case 'locked': return 429;
    case 'corrupt': return 500;
  }
}

export async function startBridgeServer(options: BridgeServerOptions): Promise<BridgeServer> {
  const host = options.host ?? BRIDGE_HOST;
  // The Bridge runs agents with the user's files and credentials; it never listens on the network.
  if (host !== BRIDGE_HOST) throw new Error(`The Bridge only listens on ${BRIDGE_HOST}.`);
  const token = options.token ?? createToken();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('The Bridge token must be 64 hexadecimal characters.');
  const webRoot = path.resolve(options.webRoot);
  const indexFile = path.join(webRoot, 'index.html');
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const pingInterval = options.pingIntervalMs ?? PING_INTERVAL_MS;
  let port = options.port;
  let allowedHosts = new Set<string>();
  const sseByClient = new Map<string, Set<ServerResponse>>();
  const unsubscribeRevoked = options.pairing?.onRevoked(clientId => {
    const sockets = sseByClient.get(clientId);
    if (!sockets) return;
    sseByClient.delete(clientId);
    for (const res of sockets) res.destroy();
  });

  function authenticateCaller(given: string | string[] | undefined): ApiCaller | { errorStatus: 401; message: string } {
    if (tokenMatches(token, given)) return { kind: 'master', scopes: ['admin'] };
    if (typeof given === 'string' && options.pairing) {
      const verified = options.pairing.verifyToken(given);
      if (verified.ok) return { kind: 'client', clientId: verified.clientId, scopes: verified.scopes };
      return { errorStatus: verified.status, message: verified.message };
    }
    return { errorStatus: 401, message: 'Missing or invalid Bridge token.' };
  }

  async function serveIndex(response: ServerResponse, head: boolean): Promise<void> {
    let html: string;
    try { html = await readFile(indexFile, 'utf8'); }
    catch { send(response, 503, MISSING_WEB_PAGE, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CONTENT_SECURITY_POLICY }, head); return; }
    send(response, 200, injectBridgeToken(html, token), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CONTENT_SECURITY_POLICY }, head);
  }

  async function serveStatic(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) { send(response, 405, 'Method not allowed', { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' }); return; }
    const file = resolveStaticFile(webRoot, pathname);
    if (!file) { send(response, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' }, head); return; }
    if (file === indexFile) return serveIndex(response, head);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) {
      // SPA fallback for page routes; a missing asset stays a 404 instead of HTML under a script URL.
      const pageRoute = !path.extname(pathname) || (request.headers.accept ?? '').includes('text/html');
      if (pageRoute) return serveIndex(response, head);
      send(response, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' }, head);
      return;
    }
    const etag = staticEtag(info);
    const lastModified = info.mtime.toUTCString();
    // Vite content-hashes everything under assets/; other files revalidate against ETag/Last-Modified.
    const cacheControl = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (isNotModified(request.headers, etag, info.mtimeMs)) {
      response.writeHead(304, { ETag: etag, 'Last-Modified': lastModified, 'Cache-Control': cacheControl });
      response.end();
      return;
    }
    const headers: OutgoingHttpHeaders = {
      'Content-Type': contentTypeFor(file),
      'Content-Length': info.size,
      'Cache-Control': cacheControl,
      ETag: etag,
      'Last-Modified': lastModified,
    };
    if (file.endsWith('.html')) headers['Content-Security-Policy'] = CONTENT_SECURITY_POLICY;
    headers['Accept-Ranges'] = 'bytes';
    const range = ifRangeAllowsRange(request.headers, etag, lastModified) ? parseByteRange(request.headers.range, info.size) : undefined;
    if (range === null) {
      send(response, 416, 'Range not satisfiable', { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Range': `bytes */${info.size}` }, head);
      return;
    }
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
    }
    response.writeHead(range ? 206 : 200, headers);
    if (head) { response.end(); return; }
    const stream = createReadStream(file, range ? { start: range.start, end: range.end } : {});
    stream.once('error', () => response.destroy());
    stream.pipe(response);
  }

  async function agentsOrError(response: ServerResponse): Promise<AgentHostApi | undefined> {
    try { return await options.agents(); }
    catch (error) { sendError(response, 503, `Agents are not available: ${errorMessage(error)}`); return undefined; }
  }

  async function handleCall(request: IncomingMessage, response: ServerResponse, caller: ApiCaller): Promise<void> {
    if (!isJsonContentType(request.headers['content-type'])) { sendError(response, 415, 'Content-Type must be application/json.'); return; }
    // Uploads may be larger than ordinary calls, but never beyond the bounded attachment size.
    const uploading = request.headers[ATTACHMENT_BODY_HEADER] === 'attachment';
    const goalDocumentCall = request.headers[GOAL_DOCUMENT_BODY_HEADER] === 'goal-document';
    if (uploading && goalDocumentCall) { sendError(response, 400, 'Choose one bounded request type.'); return; }
    let body: Buffer;
    const bodyLimit = uploading ? MAX_ATTACHMENT_REQUEST_BYTES : goalDocumentCall ? MAX_GOAL_DOCUMENT_RPC_BODY_BYTES : maxBody;
    try { body = await readBody(request, bodyLimit); }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        await error.drained;
        sendError(response, 413, `Request body is larger than ${bodyLimit} bytes.`, { Connection: 'close' });
      }
      else sendError(response, 400, 'Could not read the request body.');
      return;
    }
    let payload: unknown;
    try { payload = JSON.parse(body.toString('utf8')); } catch { sendError(response, 400, 'Request body is not valid JSON.'); return; }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) { sendError(response, 400, 'Expected { "method": string, "args": array }.'); return; }
    const { method, args } = payload as { method?: unknown; args?: unknown };
    if (!isAgentHostMethod(method)) { sendError(response, 400, 'Unknown method.'); return; }
    // A queue operation that can admit a Team consultation inherits Observe
    // Team's admin grant. Only established local outbox edits use chat scope.
    const queueAction = method === 'changePromptQueue' && Array.isArray(args) ? args[1]?.action : undefined;
    const requiredScope = method === 'changePromptQueue'
      && !['add', 'edit', 'delete', 'pause', 'steer', 'reorder', 'acknowledge'].includes(queueAction)
      ? 'admin' : requiredBridgeScopeForMethod(method);
    if (!hasBridgeScope(caller.scopes, requiredScope)) {
      sendError(response, 403, `Insufficient Bridge client scope (requires ${requiredScope}).`);
      return;
    }
    if (uploading && method !== 'uploadAttachment') { sendError(response, 400, 'Only file uploads may use the attachment body size.'); return; }
    if (!Array.isArray(args)) { sendError(response, 400, 'args must be an array.'); return; }
    if (goalDocumentCall) {
      try {
        let present = false;
        if (method === 'planTeam' && (args.length === 2 || args.length === 3 && typeof args[2] === 'string')) present = Boolean(normalizeTeamPlanRequest(args[1]).goalDocument);
        else if (method === 'planNativeMission' && args.length === 2) present = Boolean(normalizeMissionPlanRequest(args[1]).goalDocument);
        else if ((method === 'saveSessionTeam' || method === 'saveWorkspaceTeam') && args.length === 2 && args[1] && typeof args[1] === 'object') {
          const team = decodeAgentTeam(args[1]); present = team.ok && Boolean(team.value.goalDocument);
        } else if (method === 'createSession' && args.length === 2) present = Boolean(normalizeSessionOptions(args[1]).team?.goalDocument);
        if (!present) throw new Error('This bounded request does not contain a valid goal document for a supported operation.');
      } catch (error) { sendError(response, 400, errorMessage(error)); return; }
    } else if (body.length > maxBody && method !== 'uploadAttachment') {
      sendError(response, 413, `Request body is larger than ${maxBody} bytes.`, { Connection: 'close' }); return;
    }
    if (method === 'skillRegistryPage') {
      try { if (args.length !== 1) throw new Error('Invalid skill catalog arguments.'); args[0] = normalizeSkillRegistryPageInput(args[0]); }
      catch (error) { sendError(response, 400, errorMessage(error)); return; }
    }
    const host = await agentsOrError(response);
    if (!host) return;
    try {
      const call = host[method] as ((...values: unknown[]) => Promise<unknown>) | undefined;
      // Optional methods (for example the worktree methods) may be missing on a host.
      if (typeof call !== 'function') { sendError(response, 501, 'This host does not support this action.'); return; }
      const result = await call.apply(host, args);
      if ((method === 'promptQueueStatus' || method === 'changePromptQueue') && result && !hasBridgeScope(caller.scopes, 'admin')) {
        const { canMoveToSupervisor: _move, supervisorMove: _receipt, items, ...queue } = result as PromptQueueStatus;
        sendJson(response, 200, { result: { ...queue, items: items.map(({ supervisorTransfer: _route, ...item }) => item) } });
        return;
      }
      sendJson(response, 200, { result: result === undefined ? null : result });
    } catch (error) {
      // Host messages are meant for the user; stacks and other properties never leave the process.
      sendError(response, 500, errorMessage(error));
    }
  }

  function handleEvents(_request: IncomingMessage, response: ServerResponse, caller: ApiCaller): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    if (caller.kind === 'client') {
      let sockets = sseByClient.get(caller.clientId);
      if (!sockets) {
        sockets = new Set();
        sseByClient.set(caller.clientId, sockets);
      }
      sockets.add(response);
    }
    const write = (chunk: string) => {
      if (closed || response.destroyed) return;
      if (response.writableLength > MAX_EVENT_BACKLOG_BYTES) { response.destroy(); return; }
      response.write(chunk);
    };
    // Reconnect quickly after a restart (for example after an in-app update).
    write('retry: 2000\n\n');
    const ping = setInterval(() => write(': ping\n\n'), pingInterval);
    response.on('error', () => undefined);
    response.once('close', () => {
      closed = true;
      clearInterval(ping);
      unsubscribe?.();
      if (caller.kind === 'client') {
        const sockets = sseByClient.get(caller.clientId);
        if (sockets) {
          sockets.delete(response);
          if (sockets.size === 0) sseByClient.delete(caller.clientId);
        }
      }
    });
    // Without agents the stream stays open with pings, so the client still notices restarts.
    options.agents().then(host => {
      if (closed) return;
      unsubscribe = host.subscribe(event => write(`data: ${JSON.stringify(event)}\n\n`));
    }, () => undefined);
  }

  async function handleUpdate(response: ServerResponse, action: () => UpdateStatus | Promise<UpdateStatus>): Promise<void> {
    try { sendJson(response, 200, await action()); }
    catch (error) {
      if (error instanceof BridgeRequestError) sendError(response, error.status, error.message);
      else sendError(response, 500, errorMessage(error));
    }
  }

  async function readJsonObject(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | undefined> {
    if (!isJsonContentType(request.headers['content-type'])) {
      sendError(response, 415, 'Content-Type must be application/json.');
      return undefined;
    }
    let body: Buffer;
    try { body = await readBody(request, maxBody); }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        await error.drained;
        sendError(response, 413, `Request body is larger than ${maxBody} bytes.`, { Connection: 'close' });
      } else {
        sendError(response, 400, 'Could not read the request body.');
      }
      return undefined;
    }
    let payload: unknown;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch { sendError(response, 400, 'Request body is not valid JSON.'); return undefined; }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      sendError(response, 400, 'Expected a JSON object.');
      return undefined;
    }
    return payload as Record<string, unknown>;
  }

  function handlePairingError(response: ServerResponse, error: unknown): void {
    if (error instanceof BridgePairingError) {
      sendError(response, pairingErrorStatus(error.code), error.message);
      return;
    }
    sendError(response, 500, errorMessage(error));
  }

  const routes: Record<string, Route> = {
    '/api/call': { method: 'POST', handle: handleCall },
    '/api/events': { method: 'GET', requiredScope: 'events', handle: handleEvents },
    '/api/update': { method: 'GET', requiredScope: 'admin', handle: (_request, response) => handleUpdate(response, () => options.updates.status()) },
    '/api/update/check': { method: 'POST', requiredScope: 'admin', handle: (_request, response) => handleUpdate(response, () => options.updates.check()) },
    '/api/update/install': { method: 'POST', requiredScope: 'admin', handle: (_request, response) => handleUpdate(response, () => options.updates.install()) },
    '/api/bridge/clients': {
      method: 'GET',
      requiredScope: 'admin',
      handle: (_request, response) => {
        if (!options.pairing) { sendError(response, 501, 'Scoped Bridge pairing is not enabled.'); return; }
        sendJson(response, 200, { clients: options.pairing.list() });
      },
    },
    '/api/bridge/pair/challenge': {
      method: 'POST',
      requiredScope: 'admin',
      handle: async (request, response) => {
        if (!options.pairing) { sendError(response, 501, 'Scoped Bridge pairing is not enabled.'); return; }
        const payload = await readJsonObject(request, response);
        if (!payload) return;
        try {
          const challenge = options.pairing.issueChallenge({
            name: payload.name,
            scopes: payload.scopes,
            ...(payload.ttlMs !== undefined ? { ttlMs: payload.ttlMs } : {}),
          });
          sendJson(response, 201, { challenge });
        } catch (error) {
          handlePairingError(response, error);
        }
      },
    },
    '/api/bridge/pair/confirm': {
      method: 'POST',
      requiredScope: 'admin',
      handle: async (request, response) => {
        if (!options.pairing) { sendError(response, 501, 'Scoped Bridge pairing is not enabled.'); return; }
        const payload = await readJsonObject(request, response);
        if (!payload) return;
        try {
          const result = await options.pairing.confirmChallenge({
            challengeId: payload.challengeId,
            code: payload.code,
            ...(payload.grantTtlMs !== undefined ? { grantTtlMs: payload.grantTtlMs } : {}),
          });
          sendJson(response, 201, result);
        } catch (error) {
          handlePairingError(response, error);
        }
      },
    },
    '/api/bridge/clients/revoke': {
      method: 'POST',
      requiredScope: 'admin',
      handle: async (request, response) => {
        if (!options.pairing) { sendError(response, 501, 'Scoped Bridge pairing is not enabled.'); return; }
        const payload = await readJsonObject(request, response);
        if (!payload) return;
        try {
          const client = await options.pairing.revoke(payload.clientId as string, payload.reason);
          sendJson(response, 200, { client });
        } catch (error) {
          handlePairingError(response, error);
        }
      },
    },
  };

  async function handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const route = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined;
    if (!route) { sendError(response, 404, 'Not found.'); return; }
    if (request.method !== route.method) { sendError(response, 405, 'Method not allowed.', { Allow: route.method }); return; }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${request.headers.host?.toLowerCase()}`) { sendError(response, 403, 'Requests from other origins are not allowed.'); return; }
    // EventSource cannot send headers, so the event stream takes the token from the query.
    const given = url.pathname === '/api/events' ? (url.searchParams.get('token') ?? undefined) : request.headers[TOKEN_HEADER];
    const auth = authenticateCaller(given);
    if ('errorStatus' in auth) { sendError(response, auth.errorStatus, auth.message); return; }
    if (route.requiredScope && !hasBridgeScope(auth.scopes, route.requiredScope)) {
      sendError(response, 403, `Insufficient Bridge client scope (requires ${route.requiredScope}).`);
      return;
    }
    await route.handle(request, response, auth);
  }

  const server = createServer((request, response) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    // DNS rebinding defense: only names that resolve to this machine by definition.
    if (!allowedHosts.has(request.headers.host?.toLowerCase() ?? '')) { send(response, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' }); return; }
    let url: URL;
    try { url = new URL(request.url ?? '/', `http://${BRIDGE_HOST}:${port}`); }
    catch { send(response, 400, 'Bad request', { 'Content-Type': 'text/plain; charset=utf-8' }); return; }
    if (url.pathname === '/api/permissions/codex' && options.codexPermissions) {
      void options.codexPermissions(request, response).catch(() => {
        if (!response.headersSent) sendError(response, 503, 'Permission forwarding is unavailable.');
        else response.destroy();
      });
      return;
    }
    const hookMatch = /^\/api\/hooks\/([^/]+)$/.exec(url.pathname);
    if (hookMatch) {
      if (!options.hooks) { sendError(response, 404, 'Not found.'); return; }
      let app: string;
      try { app = decodeURIComponent(hookMatch[1] as string); }
      catch { response.writeHead(204); response.end(); return; }
      void options.hooks(request, response, app).catch(() => {
        if (!response.headersSent) { response.writeHead(204); response.end(); }
        else response.destroy();
      });
      return;
    }
    const api = url.pathname === '/api' || url.pathname.startsWith('/api/');
    const handled = api ? handleApi(request, response, url) : serveStatic(request, response, url.pathname);
    Promise.resolve(handled).catch(() => {
      if (response.headersSent) response.destroy();
      else if (api) sendError(response, 500, 'Unexpected error.');
      else send(response, 500, 'Internal error', { 'Content-Type': 'text/plain; charset=utf-8' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => { server.off('error', reject); resolve(); });
  });
  port = (server.address() as AddressInfo).port;
  allowedHosts = new Set([`${BRIDGE_HOST}:${port}`, `localhost:${port}`]);

  return {
    url: `http://${BRIDGE_HOST}:${port}/`,
    port,
    token,
    close: async () => {
      unsubscribeRevoked?.();
      sseByClient.clear();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        // Event streams never end by themselves.
        server.closeAllConnections();
      });
      await options.pairing?.close().catch(() => undefined);
    },
  };
}

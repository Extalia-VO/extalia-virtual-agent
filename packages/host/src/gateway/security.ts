/**
 * Shared Gateway security, secret-scrubbing, URL validation, and bounded-cache
 * helpers for 24/7 headless gateway runners.
 */
import { sanitizeGatewayText } from '@extalia/platform';

const TELEGRAM_BOT_PATH_PATTERN = /\/bot\d{5,16}:[A-Za-z0-9_-]{12,}/gi;
const TELEGRAM_TOKEN_PATTERN = /\b\d{7,14}:[A-Za-z0-9_-]{24,}\b/g;
const META_TOKEN_PATTERN = /\bEAA[A-Za-z0-9]{16,}\b/g;
const AUTH_SCHEME_PATTERN = /\b(?:Bearer|Bot)\s+[A-Za-z0-9._-]{12,}/gi;
const LOOPBACK_WS_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Scrubs raw/encoded runtime credentials, Telegram `/bot<token>` URLs, Discord Bot
 * headers, Meta tokens, and local paths from errors before storing in state or audit logs.
 */
export function scrubGatewayError(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
  maxLength = 240,
): string {
  let raw = error instanceof Error ? error.message : String(error ?? 'Unknown gateway error');
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    raw = raw.split(trimmed).join('[redacted-secret]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded && encoded !== trimmed) {
      raw = raw.split(encoded).join('[redacted-secret]');
    }
  }
  const redacted = raw
    .replace(TELEGRAM_BOT_PATH_PATTERN, '/bot[redacted-secret]')
    .replace(TELEGRAM_TOKEN_PATTERN, '[redacted-secret]')
    .replace(META_TOKEN_PATTERN, '[redacted-secret]')
    .replace(AUTH_SCHEME_PATTERN, '[redacted-auth]');

  return sanitizeGatewayText(redacted, {
    maxLength,
    stripMentions: false,
    redactSecrets: true,
    redactPaths: true,
  }).text;
}

/**
 * Validates that a Discord Gateway WebSocket URL uses encrypted `wss://` (or
 * loopback-only `ws://` for local offline test harnesses).
 */
export function isSafeGatewayWebSocketUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol === 'wss:') {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === 'ws:') {
    return LOOPBACK_WS_HOSTS.has(parsed.hostname.toLowerCase());
  }
  return false;
}

/**
 * Inserts/updates an entry in a bounded `Map`, evicting oldest keys when over `maxSize`.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/**
 * Returns true only for primary lead agent turns (unscoped or `'primary'`),
 * filtering out worker/subagent and internal curator turns from gateway replies.
 */
export function isPrimaryLeadAgent(agentId?: string): boolean {
  return !agentId || agentId === 'primary';
}

/**
 * Identifies internal background curator subagents (Skills / Project Knowledge)
 * so they are not surfaced as user-facing orchestration team members in chat.
 */
export function isInternalCuratorSubagent(body: { subagentId?: string; role?: string }): boolean {
  const role = body.role?.trim().toLowerCase() ?? '';
  if (role === 'skills curator' || role === 'project knowledge curator') {
    return true;
  }
  const subagentId = body.subagentId?.trim().toLowerCase() ?? '';
  return subagentId.startsWith('learning') || subagentId.startsWith('knowledge-curator');
}

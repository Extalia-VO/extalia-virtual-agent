import type { OperatingProfile, Workspace } from '@extalia/core';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { randomUUID } from 'node:crypto';
import type { GatewayStore } from './store.js';

export interface NativeChatHost {
  api: Pick<AgentHostApi, 'createSession' | 'sendPrompt' | 'getProfile'>;
  session: (id: string) => Promise<SessionSummary | undefined>;
  profiles: () => readonly OperatingProfile[];
  workspaces: () => readonly Workspace[];
  /** Returns the authoritative host boundary including all folder grants. */
  boundary: (id: string) => string;
}

interface Destination {
  operatingProfileId: string;
  workspaceId?: string;
  projectLocation?: string;
}

interface Copy {
  review: string;
  busy: string;
  error: string;
  approval: string;
  done: string;
  failed: string;
}

interface Turn {
  copy: Copy;
  check: (session: SessionSummary) => void;
  reply: (text: string, worker?: string) => void;
}

interface Submission {
  revision: string;
  mapping: Destination;
  target: string;
  actor: string;
  metadata: Record<string, string>;
  text: string;
  copy: Copy;
  authorized: () => boolean;
  deliver: (text: string, current: () => boolean, worker?: string) => Promise<void>;
  failure: (action: 'send' | 'admission') => void;
}

/** One shared check for interactive channels. Folder suggestions never grant access. */
export function nativeChatBoundary(host: NativeChatHost, m: Destination, missing: () => Error): string {
  if (!host.profiles().some(p => p.id === m.operatingProfileId)) throw missing();
  if (m.workspaceId === undefined) {
    if (m.projectLocation !== undefined) throw missing();
    return '';
  }
  const w = host.workspaces().find(w => w.id === m.workspaceId);
  if (!w || w.mode === 'observe' || w.runtimeId === 'hermes'
    || (m.projectLocation === undefined
      ? !w.projectLocation
      : !m.projectLocation || ![w.projectLocation, ...w.additionalProjectLocations ?? []].includes(m.projectLocation))) throw missing();
  return host.boundary(w.id);
}

/** Bind one admitted Native request to its originating conversation. Never
 * forward arbitrary local events, grants, schedules or unrelated follow-ups. */
export class NativeChat {
  private readonly creating = new Set<string>();
  private readonly admissions = new Map<string, Turn>();
  private readonly deliveries = new Map<string, Promise<void>>();

  constructor(private provider: 'discord' | 'telegram', private store: GatewayStore, private host: NativeChatHost) {}

  isCreating(id?: string) { return !!id && this.creating.has(id); }
  admission(id?: string) { return id ? this.admissions.get(id) : undefined; }

  async submit(input: Submission) {
    const { revision, target, mapping, copy, deliver, authorized } = input;
    if (!authorized()) return;
    const db = this.store.database;
    const table = this.provider === 'discord' ? 'discord_chat_sessions' : 'telegram_chat_sessions';
    const binding = db.prepare(`SELECT session FROM ${table} WHERE revision = ? AND target = ?`);
    const bound = () => binding.get(revision, target)?.session;
    let expected = bound();
    // A remap, credential rotation or history reset may happen during any await,
    // including while replies are queued behind another worker.
    const current = () => {
      try { return authorized() && bound() === expected; }
      catch { return false; }
    };
    try {
      const { workspaceId, projectLocation, operatingProfileId } = mapping;
      let session = expected ? await this.host.session(String(expected)) : undefined;
      if (!current()) return;
      if (!session) {
        const id = randomUUID();
        this.creating.add(id);
        try {
          session = await this.host.api.createSession(workspaceId ?? null, {
            operatingProfileId, projectLocation, clientRequestId: id, permissionMode: 'ask',
          });
        } finally { this.creating.delete(id); }
        if (!current()) return;
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?)`).run(revision, target, session.id);
        expected = session.id;
      }
      const sessionId = session.id;
      const check = (record: SessionSummary) => {
        const origin = this.provider === 'discord' ? record.discordOrigin : record.telegramOrigin;
        if (!current() || record.id !== sessionId || !origin || record.workspaceId !== (workspaceId ?? null)
          || record.runtime || record.projectLocation !== projectLocation || record.workspaceReviewRequired
          || record.operatingProfile?.id !== operatingProfileId || record.options?.permissionMode !== 'ask') {
          throw new Error('Review this gateway session before submitting a prompt.');
        }
      };
      check(session);
      if (session.running) return deliver(copy.busy, current);
      const requestId = randomUUID();
      this.admissions.set(requestId, {
        check, copy,
        reply: (answer, worker) => {
          if (!current()) return;
          const next = (this.deliveries.get(sessionId) ?? Promise.resolve())
            .then(() => { if (current()) return deliver(answer, current, worker); })
            .catch(() => input.failure('send'));
          this.deliveries.set(sessionId, next);
          void next.then(() => { if (this.deliveries.get(sessionId) === next) this.deliveries.delete(sessionId); });
        },
      });
      try {
        this.store.recordAudit({ actor: input.actor, action: this.provider + '.chat.submit', resource: target,
          metadata: { ...input.metadata, sessionId }, outcome: 'requested', at: new Date().toISOString() });
        await this.host.api.sendPrompt(sessionId, input.text, { clientRequestId: requestId });
      } finally { this.admissions.delete(requestId); }
    } catch {
      input.failure('admission');
      if (current()) await deliver(copy.error, current);
    }
  }
}

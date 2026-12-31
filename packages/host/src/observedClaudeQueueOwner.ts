import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export const claudeMessageId = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);

interface Options {
  nativeSessionId: string;
  lifetimeMs?: number;
  changed(): void;
  settled(ids: readonly string[], success: boolean): void;
  refused(id: string): void;
  closed(pendingIds: readonly string[], spawnFailed: boolean): Promise<void>;
}

type SubmitOutcome = 'sent' | 'refused' | 'unknown';

/** A bounded stdin stream for one already-reviewed Claude process. */
export class ObservedClaudeQueueOwner {
  readonly generation = randomUUID();
  readonly done: Promise<void>;
  private readonly pending = new Set<string>();
  private readonly submissions = new Map<string, Promise<SubmitOutcome>>();
  private started = false;
  private identified = false;
  private stopped = false;
  private closed = false;
  private draining = false;
  private spawnFailed = false;
  private killTimer?: ReturnType<typeof setTimeout>;
  private readonly decoder = new StringDecoder('utf8');
  private unparsed = '';
  private stdoutBytes = 0;
  private stderrBytes = 0;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly options: Options) {
    let finish!: () => void;
    this.done = new Promise(resolve => { finish = resolve; });
    const lifetime = setTimeout(() => this.stop(), options.lifetimeMs ?? 10 * 60_000); lifetime.unref();
    child.once('spawn', () => { this.started = true; });
    child.once('error', () => { this.spawnFailed = !this.started; this.stop(); });
    child.stdin.on('error', () => this.stop());
    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBytes += chunk.length;
      if (this.stdoutBytes > 8 * 1024 * 1024) { this.stop(); return; }
      this.unparsed += this.decoder.write(chunk);
      for (;;) {
        const end = this.unparsed.indexOf('\n');
        if (end < 0) break;
        const line = this.unparsed.slice(0, end); this.unparsed = this.unparsed.slice(end + 1);
        this.line(line);
      }
      if (this.unparsed.length > 1024 * 1024) this.stop();
    });
    child.stderr.on('data', (chunk: Buffer) => { this.stderrBytes += chunk.length; if (this.stderrBytes > 64 * 1024) this.stop(); });
    child.once('close', () => {
      this.closed = true; clearTimeout(lifetime); clearTimeout(this.killTimer);
      this.line(this.unparsed + this.decoder.end());
      void this.options.closed([...this.pending], this.spawnFailed).then(finish, finish);
    });
  }

  canAccept(): boolean { return this.identified && this.pending.size > 0 && this.pending.size < 8 && this.writable(); }
  submission(id: string) { return this.submissions.get(id); }
  private writable() { return !this.stopped && !this.closed && !this.draining && this.child.stdin.writable && !this.child.stdin.writableEnded; }

  start(id: string, text: string, authorized: () => Promise<boolean>, beforeWrite: () => boolean): Promise<SubmitOutcome> {
    this.pending.add(id);
    const submit = new Promise<SubmitOutcome>(resolve => {
      const refuse = () => {
        if (this.pending.delete(id)) this.options.refused(id);
        resolve('refused'); this.stop();
      };
      this.child.once('close', () => resolve(this.spawnFailed ? 'refused' : 'unknown'));
      this.child.once('spawn', () => {
        void authorized().then(allowed => {
          if (!allowed || !this.writable() || !beforeWrite()) { refuse(); return; }
          void this.write(id, text).then(resolve);
        }, refuse);
      });
    });
    this.submissions.set(id, submit);
    return submit;
  }

  enqueue(id: string, text: string): Promise<SubmitOutcome> {
    const submit = this.write(id, text);
    this.submissions.set(id, submit);
    return submit;
  }

  private write(id: string, text: string): Promise<SubmitOutcome> {
    this.pending.add(id);
    return new Promise(resolve => {
      const line = JSON.stringify({ type: 'user', uuid: id, session_id: this.options.nativeSessionId, parent_tool_use_id: null,
        message: { role: 'user', content: text }, priority: 'later', origin: { kind: 'human' }, client_composed: true });
      const timeout = setTimeout(() => { resolve('unknown'); this.stop(); }, 5_000); timeout.unref();
      const finish = (ok: boolean) => { clearTimeout(timeout); resolve(ok ? 'sent' : 'unknown'); if (!ok) this.stop(); };
      try { this.child.stdin.write(`${line}\n`, error => finish(!error && !this.stopped)); }
      catch { finish(false); }
    });
  }

  private line(line: string) {
    if (this.stopped || !line.trim()) return;
    if (line.length > 1024 * 1024) { this.stop(); return; }
    let frame: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      frame = value as Record<string, unknown>;
    } catch { this.stop(); return; }
    if (frame.session_id !== undefined && frame.session_id !== this.options.nativeSessionId) { this.stop(); return; }
    if (frame.type === 'system' && frame.subtype === 'init' && frame.session_id === this.options.nativeSessionId) {
      this.identified = true; this.options.changed();
    }
    if (frame.type !== 'result') return;
    if (!this.identified || frame.session_id !== this.options.nativeSessionId) { this.stop(); return; }
    const ids = frame.user_message_uuids ?? (frame.user_message_uuid === undefined ? [] : [frame.user_message_uuid]);
    if (!Array.isArray(ids) || ids.length > 64 || !ids.every(claudeMessageId)
      || frame.user_message_uuid !== undefined && (!claudeMessageId(frame.user_message_uuid) || !ids.includes(frame.user_message_uuid))) { this.stop(); return; }
    const matched = [...new Set(ids)].filter(id => this.pending.delete(id));
    if (!matched.length) return;
    const success = frame.subtype === 'success' && frame.is_error === false && frame.num_turns !== 0;
    this.options.settled(matched, success);
    if (!success || !this.pending.size) {
      this.draining = true;
      if (!this.closed) this.child.stdin.end();
    }
    this.options.changed();
  }

  stop(): void {
    this.stopped = true;
    if (this.closed || this.killTimer) return;
    this.child.kill('SIGTERM');
    this.killTimer = setTimeout(() => { if (!this.closed) this.child.kill('SIGKILL'); }, 1000); this.killTimer.unref();
  }
}

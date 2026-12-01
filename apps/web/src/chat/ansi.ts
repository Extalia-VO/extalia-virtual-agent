/**
 * Pure ANSI parser for terminal output shown in Chat. It understands standard 7-bit ESC CSI/OSC,
 * 8-bit C1 CSI (`\u009b`), caret-escaped (`^[[…m`), and ESC-stripped orphaned SGR sequences
 * (such as `[32m✓[39m` from tools/pipes that stripped ESC), OSC 8 hyperlinks, carries styling across
 * lines and chunks per stream, and emulates carriage-return / CSI cursor & erase redraws in place.
 */

/** 0-15 selects a themed palette color; a string is a ready CSS color from the 256-color or true-color forms. */
export type AnsiColor = number | string;

export interface AnsiSpan {
  text: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
  fg?: AnsiColor;
  bg?: AnsiColor;
  href?: string;
}

export interface ParsedTerminalLine {
  spans: AnsiSpan[];
  stderr: boolean;
}

export type AnsiStyle = Omit<AnsiSpan, 'text'>;

// Standard ESC CSI/OSC/2-byte escapes, 8-bit C1 CSI (\u009b), and caret-escaped CSI (^[[...m).
// eslint-disable-next-line no-control-regex
const ESCAPE_ONLY = /\u001b(?:\[([0-?]*)[ -/]*([@-~])|\]([^\u0007\u001b]*)(?:\u0007|\u001b\\)?|[()#][0-~]|[@-Z\\-_])|\u009b([0-?]*)[ -/]*([@-~])|\^\[\[([0-?]*)[ -/]*([@-~])/g;
// Same as above, plus candidate ESC-stripped SGR `[<params>m` when not immediately followed by `]`.
// eslint-disable-next-line no-control-regex
const ESCAPE_OR_ORPHAN = /\u001b(?:\[([0-?]*)[ -/]*([@-~])|\]([^\u0007\u001b]*)(?:\u0007|\u001b\\)?|[()#][0-~]|[@-Z\\-_])|\u009b([0-?]*)[ -/]*([@-~])|\^\[\[([0-?]*)[ -/]*([@-~])|\[([0-9;:]*)m(?!\])/g;
const ORPHAN_CANDIDATE = /\[([0-9;:]*)m/g;
// Remaining C0 controls other than tab and newline (bell, backspace, form feed, …).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const URL_CONTROL = /[\u0000-\u001f\u007f]/;
const LINE_SPLIT = /(\n|\r)/;
const CUBE = [0, 95, 135, 175, 215, 255] as const;

const RESET_CODES = new Set([0, 22, 23, 24, 27, 29, 39, 49]);

const channel = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined;

function isValidSimpleSgr(code: number): boolean {
  return (
    code === 0
    || (code >= 1 && code <= 9)
    || (code >= 21 && code <= 29)
    || (code >= 30 && code <= 37)
    || code === 39
    || (code >= 40 && code <= 47)
    || code === 49
    || (code >= 90 && code <= 97)
    || (code >= 100 && code <= 107)
  );
}

/** Strict check so orphaned SGR detection ignores prose like `[5m` or `[2m]`. */
function analyzeSgrParams(parameters: string): { valid: boolean; hasReset: boolean } {
  if (parameters === '') return { valid: true, hasReset: true };
  const parts = parameters.split(/[;:]/);
  const codes: number[] = [];
  for (const part of parts) {
    if (part === '') {
      codes.push(0);
    } else if (/^\d{1,3}$/.test(part)) {
      codes.push(Number(part));
    } else {
      return { valid: false, hasReset: false };
    }
  }
  let hasReset = false;
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (isValidSimpleSgr(code)) {
      if (RESET_CODES.has(code)) hasReset = true;
      continue;
    }
    if (code === 38 || code === 48) {
      const mode = codes[i + 1];
      if (mode === 5 && channel(codes[i + 2]) !== undefined) {
        i += 2;
        continue;
      }
      if (
        mode === 2
        && channel(codes[i + 2]) !== undefined
        && channel(codes[i + 3]) !== undefined
        && channel(codes[i + 4]) !== undefined
      ) {
        i += 4;
        continue;
      }
      return { valid: false, hasReset: false };
    }
    return { valid: false, hasReset: false };
  }
  return { valid: true, hasReset };
}

function hasOrphanedSgr(raw: string): boolean {
  let validCount = 0;
  let hasReset = false;
  for (const match of raw.matchAll(ORPHAN_CANDIDATE)) {
    const idx = match.index ?? 0;
    const after = raw[idx + match[0].length];
    if (after === ']') continue;
    const before1 = idx > 0 ? raw[idx - 1] : '';
    const before2 = idx > 1 ? raw.slice(idx - 2, idx) : '';
    if (before1 === '\u001b' || before2 === '^[') continue;
    const check = analyzeSgrParams(match[1] ?? '');
    if (!check.valid) continue;
    validCount += 1;
    if (check.hasReset) hasReset = true;
    if (validCount >= 2 && hasReset) return true;
  }
  return false;
}

function color256(value: number | undefined): AnsiColor | undefined {
  if (value === undefined || !Number.isInteger(value) || value < 0 || value > 255) return undefined;
  if (value < 16) return value;
  if (value >= 232) { const level = 8 + (value - 232) * 10; return `rgb(${level} ${level} ${level})`; }
  const index = value - 16;
  return `rgb(${CUBE[Math.floor(index / 36)]} ${CUBE[Math.floor(index / 6) % 6]} ${CUBE[index % 6]})`;
}

function trueColor(r: number | undefined, g: number | undefined, b: number | undefined): AnsiColor | undefined {
  const red = channel(r), green = channel(g), blue = channel(b);
  return red === undefined || green === undefined || blue === undefined ? undefined : `rgb(${red} ${green} ${blue})`;
}

function safeTerminalUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || URL_CONTROL.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function applySgr(state: AnsiStyle, parameters: string): AnsiStyle {
  const next: AnsiStyle = { ...state };
  const codes = parameters === '' ? [0] : parameters.split(/[;:]/).map(part => (part === '' ? 0 : Number(part)));
  for (let index = 0; index < codes.length; index++) {
    const code = codes[index]!;
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      const savedHref = next.href;
      for (const key of Object.keys(next) as (keyof AnsiStyle)[]) delete next[key];
      if (savedHref) next.href = savedHref;
    }
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) { delete next.bold; delete next.dim; }
    else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code === 27) delete next.inverse;
    else if (code === 29) delete next.strike;
    else if (code >= 30 && code <= 37) next.fg = code - 30;
    else if (code >= 90 && code <= 97) next.fg = code - 90 + 8;
    else if (code === 39) delete next.fg;
    else if (code >= 40 && code <= 47) next.bg = code - 40;
    else if (code >= 100 && code <= 107) next.bg = code - 100 + 8;
    else if (code === 49) delete next.bg;
    else if (code === 38 || code === 48) {
      const mode = codes[index + 1];
      const value = mode === 5 ? color256(codes[index + 2]) : mode === 2 ? trueColor(codes[index + 2], codes[index + 3], codes[index + 4]) : undefined;
      // `38;5;n` consumes two more parameters and `38;2;r;g;b` four more; an unknown form consumes none.
      if (value !== undefined) { if (code === 38) next.fg = value; else next.bg = value; }
      index += mode === 5 ? 2 : mode === 2 ? 4 : 0;
    }
  }
  return next;
}

const clean = (text: string): string => text.replace(CONTROL, '');

function parsePositiveInt(params: string | undefined, fallback = 1, max = 200): number {
  if (!params) return fallback;
  const first = params.split(';')[0] ?? '';
  if (!/^\d+$/.test(first)) return fallback;
  const parsed = Number(first);
  return Math.min(max, Math.max(1, parsed || fallback));
}

class TerminalBuffer {
  readonly rows: ParsedTerminalLine[] = [{ spans: [], stderr: false }];
  private rowIdx = 0;
  private overwriteRow = false;
  private trailingEmptyAfterNewline = false;
  private readonly streamStates: Record<'stdout' | 'stderr', AnsiStyle> = { stdout: {}, stderr: {} };

  private writeText(rawText: string, style: AnsiStyle, isStderr: boolean): void {
    const cleaned = clean(rawText);
    if (!cleaned) return;
    const current = this.rows[this.rowIdx]!;
    if (current.spans.length > 0 && current.stderr !== isStderr && !this.overwriteRow) {
      this.rowIdx += 1;
      while (this.rowIdx >= this.rows.length) this.rows.push({ spans: [], stderr: isStderr });
    }
    if (this.overwriteRow) {
      this.rows[this.rowIdx] = { spans: [], stderr: isStderr };
      this.overwriteRow = false;
    } else if (this.rows[this.rowIdx]!.spans.length === 0) {
      this.rows[this.rowIdx]!.stderr = isStderr;
    }
    this.rows[this.rowIdx]!.spans.push({ text: cleaned, ...style });
    this.trailingEmptyAfterNewline = false;
  }

  private writePlainSegment(plain: string, style: AnsiStyle, isStderr: boolean): void {
    if (!plain) return;
    for (const part of plain.split(LINE_SPLIT)) {
      if (part === '\n') {
        this.rowIdx += 1;
        if (this.rowIdx >= this.rows.length) {
          this.rows.push({ spans: [], stderr: isStderr });
          this.overwriteRow = false;
          this.trailingEmptyAfterNewline = true;
        } else {
          this.overwriteRow = true;
          this.trailingEmptyAfterNewline = this.rowIdx === this.rows.length - 1 && this.rows[this.rowIdx]!.spans.length === 0;
        }
      } else if (part === '\r') {
        this.overwriteRow = true;
        this.trailingEmptyAfterNewline = false;
      } else if (part) {
        this.writeText(part, style, isStderr);
      }
    }
  }

  feed(raw: string, stream: 'stdout' | 'stderr', allowOrphanedSgr: boolean): void {
    const normalized = raw.replace(/\r\n/g, '\n');
    const isStderr = stream === 'stderr';
    let state = this.streamStates[stream];
    const pattern = allowOrphanedSgr ? ESCAPE_OR_ORPHAN : ESCAPE_ONLY;
    let cursor = 0;

    for (const match of normalized.matchAll(pattern)) {
      const idx = match.index ?? 0;
      if (idx > cursor) this.writePlainSegment(normalized.slice(cursor, idx), state, isStderr);
      cursor = idx + match[0].length;

      const escParams = match[1] ?? match[4] ?? match[6];
      const escCmd = match[2] ?? match[5] ?? match[7];
      const oscPayload = match[3];
      const orphanParams = match[8];

      if (orphanParams !== undefined) {
        if (analyzeSgrParams(orphanParams).valid) {
          state = applySgr(state, orphanParams);
        } else {
          this.writeText(match[0], state, isStderr);
        }
      } else if (oscPayload !== undefined) {
        if (oscPayload.startsWith('8;')) {
          const semi = oscPayload.indexOf(';', 2);
          if (semi !== -1) {
            const uri = oscPayload.slice(semi + 1).trim();
            if (!uri) {
              delete state.href;
            } else {
              const safe = safeTerminalUrl(uri);
              if (safe) state.href = safe;
              else delete state.href;
            }
          }
        }
      } else if (escCmd === 'm') {
        state = applySgr(state, escParams ?? '');
      } else if (escCmd === 'A' || escCmd === 'F') {
        const n = parsePositiveInt(escParams, 1, 200);
        this.rowIdx = Math.max(0, this.rowIdx - n);
        this.overwriteRow = true;
        this.trailingEmptyAfterNewline = false;
      } else if (escCmd === 'B' || escCmd === 'E') {
        const n = parsePositiveInt(escParams, 1, 50);
        this.rowIdx += n;
        while (this.rowIdx >= this.rows.length) this.rows.push({ spans: [], stderr: isStderr });
        this.overwriteRow = escCmd === 'E' || this.rows[this.rowIdx]!.spans.length > 0;
        this.trailingEmptyAfterNewline = false;
      } else if (escCmd === 'G') {
        const col = parsePositiveInt(escParams, 1, 1000);
        if (col <= 1) this.overwriteRow = true;
        this.trailingEmptyAfterNewline = false;
      } else if (escCmd === 'K') {
        const mode = Number(escParams || '0');
        if (mode === 2 || ((mode === 0 || Number.isNaN(mode)) && this.overwriteRow)) {
          this.rows[this.rowIdx] = { spans: [], stderr: isStderr };
          this.overwriteRow = false;
        }
        this.trailingEmptyAfterNewline = false;
      } else if (escCmd === 'J') {
        const mode = Number(escParams || '0');
        if (mode === 2 || mode === 3) {
          this.rows.length = 0;
          this.rows.push({ spans: [], stderr: isStderr });
          this.rowIdx = 0;
          this.overwriteRow = false;
        } else if (mode === 0 || Number.isNaN(mode)) {
          if (this.overwriteRow) {
            this.rows[this.rowIdx] = { spans: [], stderr: isStderr };
            this.overwriteRow = false;
          }
          this.rows.length = this.rowIdx + 1;
        }
        this.trailingEmptyAfterNewline = false;
      }
    }

    if (cursor < normalized.length) this.writePlainSegment(normalized.slice(cursor), state, isStderr);
    this.streamStates[stream] = state;
  }

  finish(): ParsedTerminalLine[] {
    if (this.rows.length > 1 && this.trailingEmptyAfterNewline && this.rows.at(-1)!.spans.length === 0) {
      this.rows.pop();
    }
    return this.rows;
  }
}

/** Parse terminal output into lines of styled spans. A trailing newline does not add an empty line. */
export function parseAnsi(raw: string): AnsiSpan[][] {
  if (!raw) return [[]];
  const buffer = new TerminalBuffer();
  buffer.feed(raw, 'stdout', hasOrphanedSgr(raw));
  return buffer.finish().map(line => line.spans);
}

/** Parse streamed stdout/stderr chunks while preserving style continuity per stream, cursor redraws, and orphaned SGR fallback. */
export function parseAnsiChunks(
  chunks: readonly { stream: 'stdout' | 'stderr'; text: string }[],
): ParsedTerminalLine[] {
  const nonEmpty = chunks.filter(chunk => chunk.text.length > 0);
  if (nonEmpty.length === 0) return [];
  const allowOrphaned = nonEmpty.some(c => hasOrphanedSgr(c.text))
    || hasOrphanedSgr(nonEmpty.map(c => c.text).join(''));
  const buffer = new TerminalBuffer();
  for (const chunk of nonEmpty) {
    buffer.feed(chunk.text, chunk.stream, allowOrphaned);
  }
  return buffer.finish();
}

/** Plain text without any styling, for copying. */
export function stripAnsi(raw: string): string {
  return parseAnsi(raw).map(line => line.map(span => span.text).join('')).join('\n');
}

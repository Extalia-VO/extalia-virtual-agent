import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseAnsi, parseAnsiChunks, stripAnsi } from '../src/chat/ansi';
import { countTerminalMatches, TerminalOutput } from '../src/chat/TerminalOutput';

const ESC = String.fromCharCode(27);
const labels = {
  running: 'Running',
  exit: (code: number) => `exit ${code}`,
  seconds: (value: string) => `${value} s`,
  output: 'terminal output',
  copyCommand: 'command',
  copyOutput: 'terminal output',
  lines: (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`,
  stderrCount: (count: number) => `${count} stderr`,
  waiting: 'Waiting for command output…',
  empty: '(no output)',
  live: 'LIVE',
};

describe('ANSI terminal parsing', () => {
  it('turns colors and styles into spans and never leaves escape codes in the text', () => {
    const lines = parseAnsi(`${ESC}[32m✓${ESC}[0m passed ${ESC}[1;31mfailed${ESC}[0m\n`);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual([
      { text: '✓', fg: 2 },
      { text: ' passed ' },
      { text: 'failed', bold: true, fg: 1 },
    ]);
    expect(JSON.stringify(lines)).not.toContain(ESC);
  });

  it('parses ESC-stripped orphaned SGR sequences from tools and pipes accurately', () => {
    const sample1 = ' [32m✓[39m packages/host/test/learningRecovery.test.ts [2m([22m[2m16 tests[22m[2m | [22m[2m[33m15 skipped[39m[2m)[22m[32m 6[2mms[22m[39m';
    const [line1] = parseAnsi(sample1);
    expect(stripAnsi(sample1)).toBe(' ✓ packages/host/test/learningRecovery.test.ts (16 tests | 15 skipped) 6ms');
    expect(line1).toEqual([
      { text: ' ' },
      { text: '✓', fg: 2 },
      { text: ' packages/host/test/learningRecovery.test.ts ' },
      { text: '(', dim: true },
      { text: '16 tests', dim: true },
      { text: ' | ', dim: true },
      { text: '15 skipped', dim: true, fg: 3 },
      { text: ')', dim: true },
      { text: ' 6', fg: 2 },
      { text: 'ms', dim: true, fg: 2 },
    ]);

    const sample2 = '[31m━━[39m[1m[41m Failed Tests 1 [49m[22m[31m━━[39m\n[2m Tests [22m [1m[31m1 failed[39m[22m[90m (1)[39m';
    expect(stripAnsi(sample2)).toBe('━━ Failed Tests 1 ━━\n Tests  1 failed (1)');
    const parsed2 = parseAnsi(sample2);
    expect(parsed2[0]).toContainEqual({ text: ' Failed Tests 1 ', bold: true, bg: 1 });
    expect(parsed2[1]).toContainEqual({ text: '1 failed', bold: true, fg: 1 });
    expect(parsed2[1]).toContainEqual({ text: ' (1)', fg: 8 });
  });

  it('supports caret-escaped and 8-bit CSI sequences while leaving ordinary prose brackets untouched', () => {
    expect(parseAnsi('^[[32mok^[[0m\u009b31mbad\u009b0m')).toEqual([[
      { text: 'ok', fg: 2 },
      { text: 'bad', fg: 1 },
    ]]);
    expect(stripAnsi('walked [5m north and wait [2m]')).toBe('walked [5m north and wait [2m]');
  });

  it('carries a style across lines like a terminal and resets on 0', () => {
    const lines = parseAnsi(`${ESC}[33mwarn one\nwarn two${ESC}[0m\nplain`);
    expect(lines.map(line => line.map(span => [span.text, span.fg]))).toEqual([[['warn one', 3]], [['warn two', 3]], [['plain', undefined]]]);
  });

  it('carries orphaned SGR style across streamed chunks in the same stream', () => {
    const parsed = parseAnsiChunks([
      { stream: 'stdout', text: '[32mgreen start\n' },
      { stream: 'stdout', text: 'green end[39m\n' },
      { stream: 'stderr', text: 'warning line\n' },
    ]);
    expect(parsed).toEqual([
      { spans: [{ text: 'green start', fg: 2 }], stderr: false },
      { spans: [{ text: 'green end', fg: 2 }], stderr: false },
      { spans: [{ text: 'warning line' }], stderr: true },
    ]);
  });

  it('supports bright, 256-color and true-color forms and ignores unknown ones', () => {
    const [line] = parseAnsi(`${ESC}[92ma${ESC}[38;5;196mb${ESC}[38;2;10;20;30mc${ESC}[48;5;232md${ESC}[38;9;1me`);
    expect(line!.map(span => span.fg)).toEqual([10, 'rgb(255 0 0)', 'rgb(10 20 30)', 'rgb(10 20 30)', 'rgb(10 20 30)']);
    expect(line![3]!.bg).toBe('rgb(8 8 8)');
  });

  it('shows only the last redraw of a carriage-return progress line', () => {
    expect(stripAnsi('10%\r50%\r100%\ndone\n')).toBe('100%\ndone');
  });

  it('drops cursor, erase, title and charset sequences', () => {
    const raw = `${ESC}]0;title\u0007${ESC}[2K${ESC}[1Gready${ESC}(B${ESC}[?25h`;
    expect(stripAnsi(raw)).toBe('ready');
  });

  it('removes stray control characters but keeps tabs', () => {
    expect(stripAnsi(`a\u0007b\tc\u0008d`)).toBe('ab\tcd');
  });

  it('resolves multi-line CSI cursor-up and erase-line redraws in place across chunks', () => {
    const raw = `step 1\nstep 2\n${ESC}[2A${ESC}[2K${ESC}[32m✓ step 1${ESC}[0m\n${ESC}[2K${ESC}[32m✓ step 2${ESC}[0m\n`;
    expect(stripAnsi(raw)).toBe('✓ step 1\n✓ step 2');
    const chunked = parseAnsiChunks([
      { stream: 'stdout', text: 'step 1\nstep 2\n' },
      { stream: 'stdout', text: `${ESC}[2A${ESC}[2K${ESC}[32m✓ step 1${ESC}[0m\n` },
      { stream: 'stdout', text: `${ESC}[2K${ESC}[32m✓ step 2${ESC}[0m\n` },
    ]);
    expect(chunked.map(line => line.spans.map(span => span.text).join(''))).toEqual(['✓ step 1', '✓ step 2']);
    expect(chunked[0]?.spans[0]?.fg).toBe(2);
  });

  it('resolves carriage-return progress and split CRLF across streamed chunks', () => {
    const progress = parseAnsiChunks([
      { stream: 'stdout', text: '10%\r' },
      { stream: 'stdout', text: '50%\r' },
      { stream: 'stdout', text: '100%\n' },
    ]);
    expect(progress.map(line => line.spans.map(span => span.text).join(''))).toEqual(['100%']);

    const splitCrlf = parseAnsiChunks([
      { stream: 'stdout', text: 'hello\r' },
      { stream: 'stdout', text: '\nworld\n' },
    ]);
    expect(splitCrlf.map(line => line.spans.map(span => span.text).join(''))).toEqual(['hello', 'world']);
  });

  it('parses safe OSC 8 hyperlinks and drops unsafe schemes', () => {
    const safeLink = `${ESC}]8;;https://example.com/docs${'\u0007'}${ESC}[36mDocs${ESC}[0m${ESC}]8;;${'\u0007'}`;
    const unsafeLinks = [
      `${ESC}]8;;javascript:alert(1)${'\u0007'}bad-js${ESC}]8;;${'\u0007'}`,
      `${ESC}]8;;file:///tmp/secret${'\u0007'}bad-file${ESC}]8;;${'\u0007'}`,
      `${ESC}]8;;data:text/html,hi${'\u0007'}bad-data${ESC}]8;;${'\u0007'}`,
    ].join(' ');
    const [parsedSafe] = parseAnsi(safeLink);
    expect(parsedSafe).toEqual([{ text: 'Docs', fg: 6, href: 'https://example.com/docs' }]);
    const [parsedUnsafe] = parseAnsi(unsafeLinks);
    expect(parsedUnsafe?.every(span => span.href === undefined)).toBe(true);
    expect(stripAnsi(safeLink)).toBe('Docs');
  });
});

describe('TerminalOutput view', () => {
  const render = (props: Partial<Parameters<typeof TerminalOutput>[0]> = {}) => renderToStaticMarkup(createElement(TerminalOutput, {
    command: 'pnpm test',
    labels,
    chunks: [
      { stream: 'stdout', text: `[1m[41m Failed Tests 1 [49m[22m\n${ESC}[32mok${ESC}[0m\n` },
      { stream: 'stderr', text: 'warning\n' },
    ],
    ...props,
  }));

  it('shows full terminal chrome, themed ANSI colors, background contrast, stderr telemetry and finished metadata', () => {
    const html = render({
      cwd: 'packages/host',
      exitCode: 1,
      durationMs: 9100,
      startedAt: '2026-12-01T08:00:00.000Z',
      completedAt: '2026-12-01T08:00:09.100Z',
    });
    expect(html).toContain('$');
    expect(html).toContain('pnpm test');
    expect(html).toContain('packages/host');
    expect(html).toContain('var(--ansi-2)');
    expect(html).toContain('has-bg ansi-bg-1');
    expect(html).toContain('terminal-line stderr');
    expect(html).toContain('3 lines');
    expect(html).toContain('1 stderr');
    expect(html).toContain('exit 1');
    expect(html).toContain('9.1 s');
    expect(html).toContain('terminal-exit bad');
    expect(html).toContain('terminal-copy-cmd');
    expect(html).toContain('>Find</button>');
    expect(html).not.toContain(ESC);
    expect(html).not.toContain('[41m');
    expect(html).not.toContain('terminal-caret');
    expect(html).not.toContain('terminal-progress-rail');
  });

  it('renders safe OSC 8 links as anchors and counts case-insensitive terminal matches accurately', () => {
    const chunks = [
      { stream: 'stdout' as const, text: `See ${ESC}]8;;https://example.com/report${'\u0007'}Report${ESC}]8;;${'\u0007'}\n` },
      { stream: 'stdout' as const, text: `${ESC}[31mError${ESC}[0m: second error on report\n` },
    ];
    const html = render({ chunks, exitCode: 0, durationMs: 250 });
    expect(html).toContain('<a class="terminal-link" href="https://example.com/report" target="_blank" rel="noopener noreferrer">Report</a>');

    const lines = parseAnsiChunks(chunks);
    const matches = countTerminalMatches(lines, 'REPORT');
    expect(matches.total).toBe(2);
    expect(matches.lineOffsets).toEqual([0, 1]);
  });

  it('renders live progress rail, LIVE pill, spinner, waiting placeholder and caret while running', () => {
    const withOutput = render({ running: true });
    expect(withOutput).toContain('terminal-caret');
    expect(withOutput).toContain('terminal-spinner');
    expect(withOutput).toContain('terminal-progress-rail');
    expect(withOutput).toContain('terminal-live-pill');
    expect(withOutput).toContain('LIVE');
    expect(withOutput).toContain('aria-busy="true"');
    expect(withOutput).toContain('Running');

    const emptyRunning = render({ running: true, chunks: [] });
    expect(emptyRunning).toContain('Waiting for command output…');
    expect(emptyRunning).toContain('terminal-caret');
  });
});

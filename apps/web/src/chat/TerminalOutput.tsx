import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CopyButton } from '../ui/CopyButton';
import { Icon } from '../ui/Icon';
import { parseAnsiChunks, type AnsiColor, type AnsiSpan, type ParsedTerminalLine } from './ansi';
import './terminalOutput.css';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface TerminalLabels {
  running: string;
  exit: (code: number) => string;
  seconds: (value: string) => string;
  output: string;
  copyCommand?: string;
  copyOutput?: string;
  wrap?: string;
  noWrap?: string;
  lineNumbers?: string;
  expand?: string;
  collapse?: string;
  allStreams?: string;
  stderrOnly?: string;
  waiting?: string;
  empty?: string;
  live?: string;
  lines?: (count: number) => string;
  stderrCount?: (count: number) => string;
  jumpToBottom?: string;
  find?: string;
  findPlaceholder?: string;
  findMatches?: (current: number, total: number) => string;
  noMatches?: string;
  prevMatch?: string;
  nextMatch?: string;
  closeFind?: string;
}

function countMatchesInText(text: string, lowerQuery: string): number {
  if (!lowerQuery) return 0;
  const lower = text.toLowerCase();
  let count = 0;
  let pos = 0;
  while (true) {
    const found = lower.indexOf(lowerQuery, pos);
    if (found === -1) break;
    count += 1;
    pos = found + lowerQuery.length;
  }
  return count;
}

/** Count case-insensitive matches across terminal spans and record starting match offsets. */
export function countTerminalMatches(
  lines: readonly ParsedTerminalLine[],
  query: string,
): { total: number; lineOffsets: number[]; spanOffsets: number[][] } {
  const lowerQuery = query.trim().toLowerCase();
  if (!lowerQuery) {
    return {
      total: 0,
      lineOffsets: lines.map(() => 0),
      spanOffsets: lines.map(line => line.spans.map(() => 0)),
    };
  }
  let total = 0;
  const lineOffsets: number[] = [];
  const spanOffsets: number[][] = [];
  for (const line of lines) {
    lineOffsets.push(total);
    const rowOffsets: number[] = [];
    for (const span of line.spans) {
      rowOffsets.push(total);
      total += countMatchesInText(span.text, lowerQuery);
    }
    spanOffsets.push(rowOffsets);
  }
  return { total, lineOffsets, spanOffsets };
}

function renderSpanText(
  text: string,
  lowerQuery: string,
  startMatchIndex: number,
  activeMatchIndex: number,
): ReactNode {
  if (!lowerQuery) return text;
  const lower = text.toLowerCase();
  let pos = 0;
  let matchIdx = startMatchIndex;
  let found = lower.indexOf(lowerQuery, pos);
  if (found === -1) return text;

  const nodes: ReactNode[] = [];
  let keyCounter = 0;
  while (found !== -1) {
    if (found > pos) nodes.push(text.slice(pos, found));
    const end = found + lowerQuery.length;
    const isActive = matchIdx === activeMatchIndex;
    nodes.push(
      <mark key={keyCounter++} className={isActive ? 'terminal-match is-active' : 'terminal-match'}>
        {text.slice(found, end)}
      </mark>,
    );
    matchIdx += 1;
    pos = end;
    found = lower.indexOf(lowerQuery, pos);
  }
  if (pos < text.length) nodes.push(text.slice(pos));
  return nodes;
}

const cssColor = (color: AnsiColor): string => (typeof color === 'number' ? `var(--ansi-${color})` : color);

function contrastRgbText(color: string): string | undefined {
  const m = color.match(/^rgb\((\d+)\s+(\d+)\s+(\d+)\)$/);
  if (!m) return undefined;
  const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  return lum > 150 ? '#14161a' : '#ffffff';
}

function spanStyle(span: AnsiSpan): CSSProperties | undefined {
  // Inverse swaps the two colors; without explicit ones it falls back to the theme's text and background.
  const foreground = span.inverse ? span.bg ?? 'sunken' : span.fg;
  const background = span.inverse ? span.fg ?? 'text' : span.bg;
  const style: CSSProperties = {};
  if (foreground !== undefined) style.color = foreground === 'sunken' ? 'var(--sunken)' : cssColor(foreground);
  if (background !== undefined) {
    style.background = background === 'text' ? 'var(--text)' : cssColor(background);
    if (foreground === undefined && typeof background === 'string') {
      const auto = contrastRgbText(background);
      if (auto) style.color = auto;
    }
  }
  return Object.keys(style).length ? style : undefined;
}

const spanClass = (span: AnsiSpan): string | undefined => {
  const hasExplicitBg = !span.inverse && span.bg !== undefined && span.fg === undefined;
  const bgTone = hasExplicitBg && typeof span.bg === 'number' ? `has-bg ansi-bg-${span.bg}` : hasExplicitBg ? 'has-bg' : undefined;
  const names = [
    span.bold && 'is-bold',
    span.dim && 'is-dim',
    span.italic && 'is-italic',
    span.underline && 'is-underline',
    span.strike && 'is-strike',
    bgTone,
  ];
  return names.filter(Boolean).join(' ') || undefined;
};

/** Frames advance only while a command runs, and not at all for users who prefer reduced motion. */
function useSpinner(active: boolean): string {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!active || typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = setInterval(() => setFrame(value => (value + 1) % SPINNER_FRAMES.length), 90);
    return () => clearInterval(timer);
  }, [active]);
  return SPINNER_FRAMES[frame]!;
}

/** Live ticking duration in ms while `active` is true. */
function useLiveElapsed(active: boolean, startedAt?: string): number | undefined {
  const parsedStart = startedAt ? Date.parse(startedAt) : Number.NaN;
  const [elapsedMs, setElapsedMs] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!active || typeof window === 'undefined') {
      return;
    }
    const start = Number.isFinite(parsedStart) ? parsedStart : Date.now();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const intervalMs = reduced ? 1000 : 100;
    const tick = () => setElapsedMs(Math.max(0, Date.now() - start));
    const initTimer = setTimeout(tick, 0);
    const timer = setInterval(tick, intervalMs);
    return () => {
      clearTimeout(initTimer);
      clearInterval(timer);
    };
  }, [active, parsedStart]);

  return active ? elapsedMs : undefined;
}

function formatByteCount(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/**
 * Rich terminal view mirroring real terminal chrome, colors, and live motion:
 * - Titlebar with status indicator, cwd pill, animated braille spinner + elapsed clock while running, exit badge,
 *   and toolbar controls (stream filter, line numbers, wrap/scroll, compact/expand, Copy Command, Copy Output).
 * - Animated shimmer rail while streaming.
 * - Full `$ <command>` strip, themed ANSI lines (plus ESC-stripped SGR recovery), stderr gutter accent,
 *   auto-scroll lock with "Latest" jump button, and footer telemetry (lines, stderr, size, timestamps, LIVE badge).
 */
export function TerminalOutput({
  id,
  command,
  chunks,
  running,
  status,
  cwd,
  startedAt,
  completedAt,
  fallbackOutput,
  exitCode,
  durationMs,
  labels,
}: {
  id?: string;
  command: string;
  chunks: readonly { stream: 'stdout' | 'stderr'; text: string }[];
  running?: boolean;
  status?: 'running' | 'ok' | 'failed' | 'stopped';
  cwd?: string;
  startedAt?: string;
  completedAt?: string;
  fallbackOutput?: string;
  exitCode?: number;
  durationMs?: number;
  labels: TerminalLabels;
}) {
  const effectiveChunks = useMemo(() => {
    if (chunks.length > 0) return chunks;
    if (fallbackOutput?.trim()) return [{ stream: 'stdout' as const, text: fallbackOutput }];
    return [];
  }, [chunks, fallbackOutput]);

  const lines = useMemo(() => parseAnsiChunks(effectiveChunks), [effectiveChunks]);
  const plain = useMemo(
    () => lines.map(line => line.spans.map(span => span.text).join('')).join('\n'),
    [lines],
  );

  const [wrapLines, setWrapLines] = useState(true);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [stderrOnly, setStderrOnly] = useState(false);
  const [userScrolledUp, setUserScrolledUp] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatch, setActiveMatch] = useState(0);

  const bodyRef = useRef<HTMLPreElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const isRunning = Boolean(running);
  const spinner = useSpinner(isRunning);
  const liveElapsedMs = useLiveElapsed(isRunning, startedAt);

  const stderrLinesCount = useMemo(() => lines.filter(line => line.stderr).length, [lines]);
  const visibleLines = useMemo(
    () => (stderrOnly && stderrLinesCount > 0 ? lines.filter(line => line.stderr) : lines),
    [lines, stderrOnly, stderrLinesCount],
  );
  const byteSize = useMemo(() => new TextEncoder().encode(plain).byteLength, [plain]);

  const activeQuery = findOpen ? searchQuery.trim().toLowerCase() : '';
  const matchInfo = useMemo(() => countTerminalMatches(visibleLines, activeQuery), [visibleLines, activeQuery]);
  const safeActiveMatch = matchInfo.total > 0 ? ((activeMatch % matchInfo.total) + matchInfo.total) % matchInfo.total : 0;

  const startClock = useMemo(() => formatClock(startedAt), [startedAt]);
  const endClock = useMemo(() => formatClock(completedAt), [completedAt]);

  useEffect(() => {
    if (!isRunning || userScrolledUp || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [isRunning, visibleLines.length, userScrolledUp]);

  useEffect(() => {
    if (!findOpen || !activeQuery || matchInfo.total === 0) return;
    bodyRef.current?.querySelector('.terminal-match.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [findOpen, activeQuery, matchInfo.total, safeActiveMatch]);

  const toggleFind = () => {
    setFindOpen(prev => {
      const next = !prev;
      if (next) {
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else {
        setSearchQuery('');
        setActiveMatch(0);
      }
      return next;
    });
  };

  const closeFindBar = () => {
    setFindOpen(false);
    setSearchQuery('');
    setActiveMatch(0);
  };

  const stepMatch = (delta: number) => {
    if (matchInfo.total <= 0) return;
    setActiveMatch(prev => (prev + delta + matchInfo.total) % matchInfo.total);
  };

  const handleScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setUserScrolledUp(!nearBottom);
  };

  const scrollToBottom = () => {
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setUserScrolledUp(false);
  };

  const stateClass = isRunning
    ? 'is-running'
    : exitCode !== undefined
      ? (exitCode === 0 ? 'is-ok' : 'is-bad')
      : status === 'failed'
        ? 'is-bad'
        : status === 'stopped'
          ? 'is-stopped'
          : 'is-ok';

  const displaySeconds =
    durationMs !== undefined
      ? labels.seconds((durationMs / 1000).toFixed(1))
      : liveElapsedMs !== undefined
        ? labels.seconds((liveElapsedMs / 1000).toFixed(1))
        : undefined;

  return (
    <div className={`terminal-view ${stateClass}`}>
      <div className="terminal-titlebar">
        <div className="terminal-dots" aria-hidden="true">
          <span className="terminal-dot red" />
          <span className="terminal-dot yellow" />
          <span className="terminal-dot green" />
        </div>
        <span className="terminal-titlebar-meta">
          {cwd && <code className="terminal-cwd" title={cwd}>{cwd}</code>}
          {isRunning && (
            <span className="terminal-live-status">
              <span className="terminal-spinner" aria-hidden="true">{spinner}</span>
              <span>{labels.running}</span>
            </span>
          )}
          {exitCode !== undefined && (
            <span className={`terminal-exit ${exitCode === 0 ? 'ok' : 'bad'}`}>{labels.exit(exitCode)}</span>
          )}
          {displaySeconds && <span className="terminal-duration">{displaySeconds}</span>}
        </span>
        <div className="terminal-toolbar">
          {stderrLinesCount > 0 && (
            <button
              type="button"
              className={`terminal-tool-btn ${stderrOnly ? 'active warn' : ''}`}
              aria-pressed={stderrOnly}
              onClick={() => setStderrOnly(v => !v)}
            >
              {stderrOnly
                ? (labels.allStreams ?? 'All')
                : (labels.stderrCount?.(stderrLinesCount) ?? `${stderrLinesCount} stderr`)}
            </button>
          )}
          <button
            type="button"
            className={`terminal-tool-btn ${showLineNumbers ? 'active' : ''}`}
            aria-pressed={showLineNumbers}
            onClick={() => setShowLineNumbers(v => !v)}
          >
            {labels.lineNumbers ?? 'Lines'}
          </button>
          <button
            type="button"
            className={`terminal-tool-btn ${!wrapLines ? 'active' : ''}`}
            aria-pressed={!wrapLines}
            onClick={() => setWrapLines(v => !v)}
          >
            {wrapLines ? (labels.noWrap ?? 'Scroll X') : (labels.wrap ?? 'Wrap')}
          </button>
          {lines.length > 10 && (
            <button
              type="button"
              className={`terminal-tool-btn ${expandedHeight ? 'active' : ''}`}
              aria-pressed={expandedHeight}
              onClick={() => setExpandedHeight(v => !v)}
            >
              {expandedHeight ? (labels.collapse ?? 'Compact') : (labels.expand ?? 'Expand')}
            </button>
          )}
          {lines.length > 0 && (
            <button
              type="button"
              className={`terminal-tool-btn ${findOpen ? 'active' : ''}`}
              aria-pressed={findOpen}
              onClick={toggleFind}
            >
              {labels.find ?? 'Find'}
            </button>
          )}
          <CopyButton text={command} label={labels.copyCommand ?? 'command'} className="terminal-copy terminal-copy-cmd" />
          {plain && <CopyButton text={plain} label={labels.copyOutput ?? labels.output} className="terminal-copy" />}
        </div>
      </div>

      {isRunning && <div className="terminal-progress-rail" aria-hidden="true" />}

      <div className="terminal-head">
        <span className="terminal-prompt" aria-hidden="true">$</span>
        <code className="terminal-command" title={command}>{command}</code>
      </div>

      {findOpen && (
        <div className="terminal-searchbar" role="search">
          <input
            ref={searchInputRef}
            type="search"
            className="terminal-search-input"
            value={searchQuery}
            placeholder={labels.findPlaceholder ?? 'Find in output…'}
            aria-label={labels.findPlaceholder ?? 'Find in output…'}
            onChange={event => {
              setSearchQuery(event.target.value);
              setActiveMatch(0);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                closeFindBar();
              }
            }}
          />
          {activeQuery && (
            <span className="terminal-search-count">
              {matchInfo.total > 0
                ? (labels.findMatches?.(safeActiveMatch + 1, matchInfo.total) ?? `${safeActiveMatch + 1}/${matchInfo.total}`)
                : (labels.noMatches ?? 'No matches')}
            </span>
          )}
          <button
            type="button"
            className="terminal-tool-btn terminal-search-nav"
            aria-label={labels.prevMatch ?? 'Previous match'}
            disabled={matchInfo.total === 0}
            onClick={() => stepMatch(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="terminal-tool-btn terminal-search-nav"
            aria-label={labels.nextMatch ?? 'Next match'}
            disabled={matchInfo.total === 0}
            onClick={() => stepMatch(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="terminal-tool-btn terminal-search-nav"
            aria-label={labels.closeFind ?? 'Close search'}
            onClick={closeFindBar}
          >
            ×
          </button>
        </div>
      )}

      <pre
        ref={bodyRef}
        className={`terminal-body ${wrapLines ? '' : 'nowrap'} ${showLineNumbers ? 'with-line-numbers' : ''} ${expandedHeight ? 'expanded' : ''}`}
        id={id}
        tabIndex={0}
        aria-busy={isRunning || undefined}
        onScroll={handleScroll}
      >
        {visibleLines.length === 0 ? (
          isRunning ? (
            <span className="terminal-placeholder-line">
              <span className="terminal-spinner" aria-hidden="true">{spinner}</span>
              <span>{labels.waiting ?? 'Waiting for command output…'}</span>
              <span className="terminal-caret" aria-hidden="true" />
            </span>
          ) : (
            <span className="terminal-empty-line">{labels.empty ?? '(no output)'}</span>
          )
        ) : (
          <>
            {visibleLines.map((line, index) => {
              const lineClass = line.stderr ? 'terminal-line stderr' : 'terminal-line';
              return (
                <span key={index} className={lineClass}>
                  {showLineNumbers && (
                    <span className="terminal-ln" aria-hidden="true">{String(index + 1).padStart(3, ' ')}</span>
                  )}
                  <span className="terminal-line-content">
                    {line.spans.map((span, spanIndex) => {
                      const content = renderSpanText(
                        span.text,
                        activeQuery,
                        matchInfo.spanOffsets[index]?.[spanIndex] ?? 0,
                        safeActiveMatch,
                      );
                      const baseClass = spanClass(span);
                      const style = spanStyle(span);
                      if (span.href) {
                        const linkClass = baseClass ? `${baseClass} terminal-link` : 'terminal-link';
                        return (
                          <a
                            key={spanIndex}
                            className={linkClass}
                            style={style}
                            href={span.href}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {content}
                          </a>
                        );
                      }
                      return (
                        <span key={spanIndex} className={baseClass} style={style}>
                          {content}
                        </span>
                      );
                    })}
                  </span>
                  {'\n'}
                </span>
              );
            })}
            {isRunning && <span className="terminal-caret" aria-hidden="true" />}
          </>
        )}
      </pre>

      <div className="terminal-footer">
        <span className="terminal-footer-left">
          <span>{labels.lines ? labels.lines(lines.length) : `${lines.length} lines`}</span>
          {stderrLinesCount > 0 && (
            <span className="terminal-footer-stderr">
              {labels.stderrCount ? labels.stderrCount(stderrLinesCount) : `${stderrLinesCount} stderr`}
            </span>
          )}
          {byteSize > 0 && <span>{formatByteCount(byteSize)}</span>}
        </span>
        <span className="terminal-footer-right">
          {startClock && (
            <span className="terminal-timestamps">
              {endClock && endClock !== startClock ? `${startClock} → ${endClock}` : startClock}
            </span>
          )}
          {isRunning && userScrolledUp && (
            <button type="button" className="terminal-jump-btn" onClick={scrollToBottom}>
              <Icon name="chevron" />{labels.jumpToBottom ?? 'Latest'}
            </button>
          )}
          {isRunning && (
            <span className="terminal-live-pill">
              <span className="terminal-live-dot" aria-hidden="true" />
              {labels.live ?? 'LIVE'}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

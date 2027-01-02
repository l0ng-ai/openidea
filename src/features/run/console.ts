/**
 * Console line model for run output: splits streamed chunks into lines,
 * parses ANSI SGR colours (`ui/ansi`, one stateful parser per stream),
 * handles `\r` overwrites (progress bars) and caps the buffer.
 */
import { tx } from "@/platform/i18n";
import type { OutputChunk } from "@/platform/ipc";
import { AnsiStream, sameStyle, type Span } from "@/ui/ansi";
import type { LogLevel } from "@/ui/logColors";
import type { Comparison } from "./testing/comparison";

export { paletteColor, type Span } from "@/ui/ansi";

export type ChunkKind = OutputChunk["kind"];

/** Levels the console toolbar can filter by, least severe first. */
export const CONSOLE_LEVELS = ["error", "warn", "info", "debug", "trace"] as const satisfies readonly LogLevel[];

export interface TestDiff {
  path: string[];
  name: string;
  comparison: Comparison;
}

/** A streaming test reporter can mark a line, then add a link there once the failure ends. */
export interface ConsoleMark {
  position?: { line: ConsoleLine; id: number };
}

export type ConsoleChunk = OutputChunk & { mark?: ConsoleMark; diff?: TestDiff };

export interface ConsoleLine {
  /** Monotonic id (stable across trimming). */
  id: number;
  kind: ChunkKind;
  spans: Span[];
  /** Plain text without escape sequences. */
  text: string;
  /** Explicit level of the line (e.g. a Unity Console entry); otherwise detected from its text. */
  level?: LogLevel;
  /** Cut at `MAX_LINE_LENGTH`: the next line continues it, with no line break between. */
  continues?: boolean;
  /** Continues a line whose start has left the buffer. */
  startDropped?: boolean;
  /** A link the IDE showed alongside the output, not written by the process. */
  diff?: TestDiff;
}

export const MAX_LINES = 50_000;
/** Very long lines are broken up so a single minified blob can't stall rendering. */
export const MAX_LINE_LENGTH = 8_000;

export interface ConsoleModelOptions {
  maxLines?: number;
  /** Cycle buffer: total characters kept (Settings › Console); unlimited when absent. */
  maxChars?: number | null;
  /** Called for every completed line (plain text), e.g. to feed the test parser. */
  onLine?: (text: string, kind: ChunkKind) => void;
}

export class ConsoleModel {
  lines: ConsoleLine[] = [];
  /** Total lines ever dropped from the front. */
  dropped = 0;
  /** Pause Output: the lines on screen while the process keeps writing. Kept with the model, so a
   * console paused, switched away from and shown again stays paused. */
  paused: readonly ConsoleLine[] | null = null;
  private nextId = 1;
  private open: ConsoleLine | null = null;
  private pendingCR = false;
  private readonly parsers = { stdout: new AnsiStream(), stderr: new AnsiStream(), system: new AnsiStream() };
  private readonly maxLines: number;
  private maxChars: number | null;
  /** Characters currently buffered (line text + one per line break). */
  private chars = 0;
  private readonly onLine?: (text: string, kind: ChunkKind) => void;

  constructor(options: ConsoleModelOptions = {}) {
    this.maxLines = options.maxLines ?? MAX_LINES;
    this.maxChars = options.maxChars ?? null;
    this.onLine = options.onLine;
  }

  /** Changes the cycle buffer size (applies on the next append). */
  setMaxChars(maxChars: number | null) {
    this.maxChars = maxChars;
    this.trim();
  }

  append(chunk: ConsoleChunk, level?: LogLevel) {
    if (chunk.diff) {
      if (chunk.mark?.position) this.showDiff(chunk.diff, chunk.mark.position);
      return;
    }
    const { kind } = chunk;
    // Streams don't share a line; system messages always start on a fresh one.
    if (this.open && (this.open.kind !== kind || kind === "system")) {
      if (this.open.text.length > 0) this.closeLine();
      else this.open.kind = kind;
    }
    const text = this.parsers[kind].clean(chunk.text);
    const segments = text.split("\n");
    segments.forEach((segment, i) => {
      const last = i === segments.length - 1;
      this.appendSegment(kind, last ? segment : segment.replace(/\r$/, ""), level);
      if (!last) this.closeLine(kind);
    });
    if (kind === "system" && this.open?.text) this.closeLine();
    // Reserve the id now so later insertions keep the lines in id order.
    if (chunk.mark && this.lines.length) chunk.mark.position = { line: this.lines.at(-1)!, id: this.nextId++ };
    this.trim();
  }

  private appendSegment(kind: ChunkKind, segment: string, level?: LogLevel) {
    if (!segment) return;
    const pieces = segment.split("\r");
    pieces.forEach((piece, i) => {
      if (i > 0) this.pendingCR = true;
      if (!piece) return;
      const line = this.ensureOpen(kind, level);
      if (this.pendingCR) {
        this.chars -= line.text.length;
        line.spans = [];
        line.text = "";
        this.pendingCR = false;
      }
      for (const span of this.parsers[kind].spans(piece)) this.pushSpan(kind, span);
    });
  }

  private pushSpan(kind: ChunkKind, span: Span) {
    let rest = span.text;
    while (rest) {
      const line = this.ensureOpen(kind);
      const room = MAX_LINE_LENGTH - line.text.length;
      const text = rest.slice(0, room);
      rest = rest.slice(text.length);
      const prev = line.spans[line.spans.length - 1];
      if (prev && sameStyle(prev, span)) prev.text += text;
      else line.spans.push({ ...span, text });
      line.text += text;
      this.chars += text.length;
      if (rest) {
        line.continues = true;
        this.closeLine(kind);
      }
    }
  }

  private ensureOpen(kind: ChunkKind, level?: LogLevel): ConsoleLine {
    if (!this.open) {
      this.open = { id: this.nextId++, kind, spans: [], text: "", ...(level ? { level } : {}) };
      this.lines.push(this.open);
      this.chars += 1;
    } else if (level && !this.open.level) {
      this.open.level = level;
    }
    return this.open;
  }

  /** Ends the current line (creating an empty one for a bare newline). */
  private closeLine(kind?: ChunkKind) {
    const line = this.open ?? (kind ? this.ensureOpen(kind) : null);
    this.open = null;
    this.pendingCR = false;
    if (line) this.onLine?.(line.text, line.kind);
  }

  /** Another package may already have printed lines after this failure. */
  showDiff(diff: TestDiff, position?: ConsoleMark["position"]) {
    const after = position?.line;
    const text = tx("<Click to see difference>");
    const at = after && after !== this.lines.at(-1) ? this.lines.lastIndexOf(after) + 1 : this.lines.length;
    if (after && !at) return;
    if (!after || after === this.open) this.flush();
    const line: ConsoleLine = {
      id: position?.id ?? this.nextId++,
      kind: "stdout",
      spans: [{ text }],
      text,
      diff,
    };
    if (at === this.lines.length) this.lines.push(line);
    // Folding and find can reuse their previous rows only for appends.
    else this.lines = [...this.lines.slice(0, at), line, ...this.lines.slice(at)];
    this.chars += text.length + 1;
    this.trim();
  }

  /** The buffered output as plain-text chunks (the line still being written without a line break). */
  textChunks(): OutputChunk[] {
    return this.lines
      .filter((l) => !l.diff)
      .map((l) => ({ kind: l.kind, text: l === this.open || l.continues ? l.text : `${l.text}\n` }));
  }

  /** Completes a trailing partial line (at process exit). */
  flush() {
    if (this.open) this.closeLine();
  }

  private trim() {
    let drop = 0;
    if (this.lines.length > this.maxLines) {
      // Drop in batches so trimming is amortised.
      drop = this.lines.length - this.maxLines + Math.ceil(this.maxLines / 10);
    }
    if (this.maxChars !== null && this.chars > this.maxChars) {
      // Down to 90% of the buffer, never the line still being written.
      let excess = this.chars - Math.floor(this.maxChars * 0.9);
      let n = 0;
      for (const line of this.lines) {
        if (excess <= 0 || line === this.open) break;
        excess -= line.text.length + 1;
        n++;
      }
      drop = Math.max(drop, n);
    }
    if (drop <= 0) return;
    const removed = this.lines.splice(0, drop);
    for (const l of removed) this.chars -= l.text.length + 1;
    this.dropped += drop;
    if (removed.at(-1)!.continues && this.lines[0]) this.lines[0].startDropped = true;
  }

  clear() {
    this.lines = [];
    this.paused = this.paused ? [] : null;
    this.chars = 0;
    this.dropped = 0;
    this.open = null;
    this.pendingCR = false;
  }

  /** The last line while it is still being written (no newline yet), e.g. a prompt. */
  get openLine(): ConsoleLine | null {
    return this.open;
  }

  get size() {
    return this.lines.length;
  }

  /** Whole buffer as plain text (copy / export). */
  text(): string {
    let out = "";
    this.lines.forEach((l, i) => {
      if (i > 0 && !this.lines[i - 1]!.continues) out += "\n";
      out += l.text;
    });
    return out;
  }
}

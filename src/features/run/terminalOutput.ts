/**
 * Output of a run that emulates a terminal: raw terminal data kept (bounded) so
 * a console re-mounted later replays it, and forwarded to the mounted terminal.
 */
import type { OutputChunk } from "@/platform/ipc";
import { stripAnsi } from "@/ui/ansi";

/** Replay buffer bound, in characters (the terminal keeps its own scrollback). */
const MAX_CHARS = 2_000_000;
/** Cap on an unterminated line buffered for `onLine` (e.g. a spinner without newlines). */
const MAX_PARTIAL = 65_536;

const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/** What the terminal shows for a chunk: IDE messages dimmed, on their own lines. */
export function terminalText(chunk: OutputChunk): string {
  if (chunk.kind === "stdout") return chunk.text;
  const text = chunk.text.replace(/\r?\n/g, "\r\n");
  return chunk.kind === "system" ? `${DIM}${text}${RESET}` : `${RED}${text}${RESET}`;
}

function cleanLine(raw: string): string {
  const withoutTrailingCr = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  const cr = withoutTrailingCr.lastIndexOf("\r");
  return stripAnsi(cr >= 0 ? withoutTrailingCr.slice(cr + 1) : withoutTrailingCr);
}

export class TerminalOutput {
  private chunks: string[] = [];
  private size = 0;
  private sink: ((data: string) => void) | null = null;
  private onClear: (() => void) | null = null;
  private readonly onLine?: (text: string, kind: OutputChunk["kind"]) => void;
  private partial = "";
  private partialKind: OutputChunk["kind"] = "stdout";

  constructor(onLine?: (text: string, kind: OutputChunk["kind"]) => void) {
    this.onLine = onLine;
  }

  append(chunk: OutputChunk) {
    const data = terminalText(chunk);
    if (!data) return;
    this.chunks.push(data);
    this.size += data.length;
    while (this.size > MAX_CHARS && this.chunks.length > 1) this.size -= this.chunks.shift()!.length;
    this.sink?.(data);
    this.feedLines(chunk);
  }

  private feedLines(chunk: OutputChunk) {
    if (!this.onLine || !chunk.text) return;
    if (this.partial && this.partialKind !== chunk.kind) this.flush();
    this.partialKind = chunk.kind;
    const parts = (this.partial + chunk.text).split("\n");
    const last = parts.pop() ?? "";
    this.partial = last.length > MAX_PARTIAL ? last.slice(-MAX_PARTIAL) : last;
    for (const part of parts) this.onLine(cleanLine(part), chunk.kind);
  }

  /** Emits any remaining unterminated line when the process exits. */
  flush() {
    if (!this.onLine || !this.partial) return;
    const text = cleanLine(this.partial);
    const kind = this.partialKind;
    this.partial = "";
    if (text) this.onLine(text, kind);
  }

  /** Attaches a terminal: it gets the output so far, then everything new. Returns the detach function. */
  attach(write: (data: string) => void, clear: () => void): () => void {
    for (const c of this.chunks) write(c);
    this.sink = write;
    this.onClear = clear;
    return () => {
      if (this.sink === write) {
        this.sink = null;
        this.onClear = null;
      }
    };
  }

  clear() {
    this.chunks = [];
    this.size = 0;
    this.partial = "";
    this.onClear?.();
  }

  get text(): string {
    return this.chunks.join("");
  }
}

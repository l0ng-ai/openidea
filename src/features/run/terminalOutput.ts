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

/** How long a program or ConPTY waits for the answer to a query it wrote at start-up. */
const QUERY_WINDOW_MS = 1000;

/**
 * What xterm answers: status and attribute reports, mode and colour queries, settings requests.
 * They have no effect on the screen.
 */
const QUERIES =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*(?:[cn]|\$p)|\x1b\](?:4;\d+|1[0-2]);\?(?:\x07|\x1b\\)|\x1bP\$q[^\x1b]*\x1b\\/g;

interface BufferedChunk {
  data: string;
  at: number;
  /** A terminal got it, and answered the queries in it. */
  answered: boolean;
}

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
  private chunks: BufferedChunk[] = [];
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
    this.chunks.push({ data, at: performance.now(), answered: this.sink !== null });
    this.size += data.length;
    while (this.size > MAX_CHARS && this.chunks.length > 1) this.size -= this.chunks.shift()!.data.length;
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

  /**
   * Attaches a terminal: it gets the output so far, then everything new. Returns the detach function.
   * Old queries are left out: nobody waits for the answer any more, and the program would get it
   * as typed text (`^[[?1;2c`).
   */
  attach(write: (data: string) => void, clear: () => void): () => void {
    const oldest = performance.now() - QUERY_WINDOW_MS;
    const awaited = this.chunks.findIndex((c) => !c.answered && c.at >= oldest);
    const old = awaited < 0 ? this.chunks : this.chunks.slice(0, awaited);
    // Joined, since a query can be split over two chunks.
    const seen = old
      .map((c) => c.data)
      .join("")
      .replace(QUERIES, "");
    if (seen) write(seen);
    if (awaited >= 0) for (const c of this.chunks.slice(awaited)) write(c.data);
    for (const c of this.chunks) c.answered = true;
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
    return this.chunks.map((c) => c.data).join("");
  }
}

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

// Terminal queries (ConPTY's start-up DSR/DA1) have no screen effect, but a freshly attached
// xterm answers them. Replaying them from buffered history would send stale replies to a PTY
// whose query window has closed; the console then echoes them as `^[[?1;2c`.
const CSI_QUERY_RE = /\x1b\[[0-?]*[ -/]*[cn]/g; // eslint-disable-line no-control-regex
const INCOMPLETE_CSI_RE = /\x1b(?:\[[0-?]*[ -/]*)?$/; // eslint-disable-line no-control-regex
const MAX_CARRY = 32;

/** Drops terminal query sequences from the replay stream, including those split across chunks. */
class ReplaySanitizer {
  private carry = "";

  push(chunk: string): string {
    const data = this.carry + chunk;
    const cut = INCOMPLETE_CSI_RE.exec(data);
    let ready = data;
    this.carry = "";
    if (cut) {
      ready = data.slice(0, cut.index);
      this.carry = cut[0].length <= MAX_CARRY ? cut[0] : "";
    }
    return ready.replace(CSI_QUERY_RE, "");
  }

  flush(): string {
    const tail = this.carry;
    this.carry = "";
    return tail.replace(CSI_QUERY_RE, "");
  }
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
  private chunks: string[] = [];
  private size = 0;
  private replay = new ReplaySanitizer();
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
    this.pushReplay(this.replay.push(data));
    this.sink?.(data);
    this.feedLines(chunk);
  }

  private pushReplay(data: string) {
    if (!data) return;
    this.chunks.push(data);
    this.size += data.length;
    while (this.size > MAX_CHARS && this.chunks.length > 1) this.size -= this.chunks.shift()!.length;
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
    this.pushReplay(this.replay.flush());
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
    this.replay = new ReplaySanitizer();
    this.partial = "";
    this.onClear?.();
  }

  get text(): string {
    return this.chunks.join("");
  }
}

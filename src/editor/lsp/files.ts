/** Reading other files' text for previews (definitions, choosers), and backend documents for them. */
import { editorsFor } from "@/editor/api";
import { call, commands, isCancelled, isTauri, nextRequestId, type RequestId } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { isVirtualUri, virtualDocument } from "@/platform/virtualDocs";

/** Reads in flight, so callers asking for the same file meanwhile share one backend call. */
const pendingReads = new Map<string, Promise<string[] | null>>();

/** Forgets in-flight reads (tests). */
export function clearPendingReads(): void {
  pendingReads.clear();
}

function readDiskLines(key: string, path: string): Promise<string[] | null> {
  const inFlight = pendingReads.get(key);
  if (inFlight) return inFlight;
  const reading = call(commands.fsReadText(path))
    .then((text) => text.split(/\r\n?|\n/))
    .catch(() => null);
  pendingReads.set(key, reading);
  void reading.finally(() => {
    if (pendingReads.get(key) === reading) pendingReads.delete(key);
  });
  return reading;
}

/**
 * Lines of `path`: from an open editor when there is one (includes unsaved
 * edits), otherwise a read-only backend read. Parallel reads of the same file
 * share one backend call; nothing is kept once it finishes.
 */
export async function readFileLines(path: string): Promise<string[] | null> {
  const key = ipcPath(path);
  const open = editorsFor(path)[0] ?? (key === path ? undefined : editorsFor(key)[0]);
  if (open) return open.view.state.doc.toJSON();
  if (!isTauri()) return null;
  if (isVirtualUri(path))
    return virtualDocument(path).then(
      (d) => d.text.split(/\r\n?|\n/),
      () => null,
    );
  const lines = await readDiskLines(key, path);
  // An editor opened while the read was in flight has newer text than the disk.
  const opened = editorsFor(path)[0] ?? (key === path ? undefined : editorsFor(key)[0]);
  return opened ? opened.view.state.doc.toJSON() : lines;
}

/**
 * Lines of several files; missing ones map to `null`. Files on disk come in one backend call:
 * a usage list can name thousands, and one call per file is slow where IPC is (WebView2).
 */
export async function readManyFileLines(
  paths: readonly string[],
  concurrency = 4,
): Promise<Map<string, string[] | null>> {
  const out = new Map<string, string[] | null>();
  const queue: string[] = [];
  const onDisk: string[] = [];
  for (const p of new Set(paths)) {
    if (isTauri() && !editorsFor(p)[0] && !isVirtualUri(p)) onDisk.push(p);
    else queue.push(p);
  }
  if (onDisk.length > 1) {
    try {
      const texts = await call(commands.fsReadTexts(onDisk));
      onDisk.forEach((p, i) => {
        const text = texts[i];
        // Opened meanwhile: its editor has the newer text.
        out.set(
          p,
          editorsFor(p)[0] ? editorsFor(p)[0]!.view.state.doc.toJSON() : text == null ? null : text.split(/\r\n?|\n/),
        );
      });
    } catch {
      for (const p of onDisk) queue.push(p);
    }
  } else queue.push(...onDisk);
  const worker = async () => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      // oxlint-disable-next-line no-await-in-loop -- workers drain a shared queue; concurrency is bounded by the worker count
      out.set(p, await readFileLines(p));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return out;
}

/** A location whose start line is needed for a preview. */
type LineLocation = { path: string; range: { start: { line: number } } };

/**
 * Start lines of `locations`, keyed like {@link readManyFileLines}: an open editor's text
 * (unsaved edits included), a virtual document in full, otherwise only the requested lines
 * from disk. Missing files map to `null`; a line past the end is absent. Cancelling `request`
 * rejects the read; an id still running another command would cancel that command.
 */
export async function readLinesAt(
  locations: readonly LineLocation[],
  request: RequestId = nextRequestId(),
): Promise<Map<string, string[] | null>> {
  const wanted = new Map<string, Set<number>>();
  for (const l of locations) {
    let lines = wanted.get(l.path);
    if (!lines) wanted.set(l.path, (lines = new Set()));
    lines.add(l.range.start.line);
  }
  const out = new Map<string, string[] | null>();
  const onDisk: { path: string; lines: number[] }[] = [];
  const local: string[] = [];
  for (const [path, lines] of wanted) {
    if (isTauri() && !editorsFor(path)[0] && !isVirtualUri(path)) onDisk.push({ path, lines: [...lines] });
    else local.push(path);
  }
  if (onDisk.length) {
    try {
      const got = await call(commands.fsReadFileLines(request, onDisk));
      onDisk.forEach((query, i) => {
        const open = editorsFor(query.path)[0];
        if (open) {
          out.set(query.path, open.view.state.doc.toJSON());
          return;
        }
        const lines = got[i];
        if (lines == null) {
          out.set(query.path, null);
          return;
        }
        const sparse: string[] = [];
        query.lines.forEach((line, j) => {
          const text = lines[j];
          if (text != null) sparse[line] = text;
        });
        out.set(query.path, sparse);
      });
    } catch (e) {
      if (isCancelled(e)) throw e;
      // An older remote server has no such command: the batched whole-file read still works.
      local.push(...onDisk.map((q) => q.path));
    }
  }
  for (const [path, lines] of await readManyFileLines(local)) out.set(path, lines);
  return out;
}

/**
 * Runs `fn` with a backend document id for `path` (an open editor's when there
 * is one; otherwise opened for the call only, the backend ref-counts it).
 */
export async function withDocument<T>(path: string, fn: (doc: number) => Promise<T>): Promise<T> {
  const open = editorsFor(path)[0];
  if (open) return fn(open.ctx.doc);
  const info = await call(isVirtualUri(path) ? commands.docOpenVirtual(path) : commands.docOpen(path));
  try {
    return await fn(info.id);
  } finally {
    void commands.docClose(info.id);
  }
}

/** Longest literal label before it is shortened with an ellipsis. */
const MAX_LITERAL_LABEL = 60;

/**
 * Display name of a navigation target starting at `col` of `line`: the string
 * literal when the target is one (a Spring `@Value("${key}")` consumer, a
 * configuration key in quotes), else the identifier there; null when neither.
 */
export function targetLabel(line: string, col: number): string | null {
  const quote = line[col];
  if (quote === '"' || quote === "'" || quote === "`") {
    let end = col + 1;
    while (end < line.length && line[end] !== quote) end += line[end] === "\\" ? 2 : 1;
    const literal = line.slice(col, Math.min(end + 1, line.length));
    if (literal.length > 2)
      return literal.length > MAX_LITERAL_LABEL ? `${literal.slice(0, MAX_LITERAL_LABEL - 1)}…` : literal;
  }
  return identifierAt(line, col);
}

/** PHPantom points at the type keyword. Keep that position for navigation and index lookups. */
export function phpTypeName(path: string, line: string, col: number): string | null {
  if (!/\.(?:php[345st]?|phtml)$/i.test(path)) return null;
  if (!/^\s*(?:<\?php\s+)?(?:(?:abstract|final|readonly)\s+)*$/i.test(withoutPhpAttributes(line.slice(0, col))))
    return null;
  const name = /^(?:class|interface|trait|enum)\s+([\p{L}_][\p{L}\p{N}_]*)/iu.exec(line.slice(col))?.[1];
  return name && !/^(?:extends|implements)$/i.test(name) ? name : null;
}

/** Text before a declaration keyword without its PHP attributes (`#[Route('/x')]`), quotes and nested brackets kept. */
function withoutPhpAttributes(text: string): string {
  let out = "";
  for (let i = 0; i < text.length;) {
    if (text[i] !== "#" || text[i + 1] !== "[") {
      out += text[i++];
      continue;
    }
    let depth = 0;
    let quote: string | null = null;
    let j = i + 1;
    for (; j < text.length; j++) {
      const c = text[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = null;
      } else if (c === "'" || c === '"') quote = c;
      else if (c === "[") depth++;
      else if (c === "]" && --depth === 0) {
        j++;
        break;
      }
    }
    if (depth !== 0) return text;
    out += " ";
    i = j;
  }
  return out;
}

/** The identifier at (or starting right after) `col` of `line`; null when there is none. */
function identifierAt(line: string, col: number): string | null {
  const re = /[\p{L}\p{N}_$]+/gu;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const end = m.index + m[0].length;
    if (end < col) continue;
    if (m.index > col + 1) return null;
    return /^\p{N}/u.test(m[0]) ? null : m[0];
  }
  return null;
}

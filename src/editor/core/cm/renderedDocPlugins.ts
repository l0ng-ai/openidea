/**
 * Alternate rendered documentation from plugins (`rendered-doc` providers, API 1.26).
 *
 * A rendered doc comment asks the backend for the plugin's HTML after drawing the
 * original. The answer is cached by comment and original HTML; a plugin that changes
 * its answer calls `refresh-rendered-docs`, whose event marks the cached answers
 * stale and asks again. A stale answer stays on screen until the new one arrives.
 */
import { loadMarkdown } from "@/editor/lsp/markdown";
import { pluginsBackend } from "@/features/plugins/backend";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";

export interface RenderedDocQuery {
  path: string;
  language: string;
  /** `block` or `line`. */
  style: string;
  /** Comment offsets: `start` inclusive, `end` exclusive. */
  start: number;
  end: number;
  /** The comment verbatim, markers included. */
  text: string;
  /** The HTML the IDE rendered from `text`. */
  html: string;
}

interface Entry {
  query: RenderedDocQuery;
  /** The plugin's HTML, `null` for the original; `undefined` until answered. */
  html: string | null | undefined;
  stale: boolean;
  loading: boolean;
  listeners: Set<(html: string | null) => void>;
}

const entries = new Map<string, Entry>();
const MAX_ENTRIES = 512;

const keyOf = (q: RenderedDocQuery) => `${q.path}\u0000${q.language}\u0000${q.style}\u0000${q.text}\u0000${q.html}`;

let watching = false;

/** Marks cached answers for `path` (or every file) stale and asks again. */
export function notifyRenderedDocsChanged(path: string | null, languages: readonly string[]) {
  for (const entry of entries.values()) {
    if (path !== null && path !== entry.query.path) continue;
    if (!languages.includes("*") && !languages.includes(entry.query.language)) continue;
    entry.stale = true;
    if (entry.listeners.size) request(entry);
  }
}

function watch() {
  if (watching) return;
  watching = true;
  pluginsBackend().onEvent((event) => {
    if (event.type === "renderedDocsChanged") {
      notifyRenderedDocsChanged(event.path, event.languages);
    }
  });
}

async function fetchHtml(q: RenderedDocQuery): Promise<string | null> {
  try {
    if (!useProject.getState().project?.trusted) return null;
    const html = await call(commands.pluginRenderedDoc(q.path, q.language, q.style, q.start, q.end, q.text, q.html));
    if (html === null) return null;
    const parser = await loadMarkdown();
    return parser.sanitizeDocHtml(html) || null;
  } catch {
    return null;
  }
}

function request(entry: Entry) {
  if (entry.loading) return;
  entry.loading = true;
  entry.stale = false;
  void fetchHtml(entry.query).then((html) => {
    entry.loading = false;
    if (entry.html !== html) {
      entry.html = html;
      for (const listener of entry.listeners) listener(html);
    }
    if (entry.stale) request(entry);
  });
}

/** The answer already cached for `q`: a string (the plugin's HTML), `null` (the original), or `undefined`. */
export function peekRenderedDoc(q: RenderedDocQuery): string | null | undefined {
  return entries.get(keyOf(q))?.html;
}

/**
 * Watches `q`'s answer: asks the plugins when it is not cached or is stale, and calls
 * `listener` whenever a new answer differs. Returns the unsubscribe function.
 */
export function watchRenderedDoc(q: RenderedDocQuery, listener: (html: string | null) => void): () => void {
  watch();
  const key = keyOf(q);
  let entry = entries.get(key);
  if (!entry) {
    if (entries.size >= MAX_ENTRIES) {
      for (const [k, e] of entries) {
        if (!e.listeners.size) entries.delete(k);
        if (entries.size < MAX_ENTRIES) break;
      }
    }
    entry = { query: q, html: undefined, stale: false, loading: false, listeners: new Set() };
    entries.set(key, entry);
  }
  entry.listeners.add(listener);
  if (entry.html === undefined || entry.stale) request(entry);
  return () => void entry.listeners.delete(listener);
}

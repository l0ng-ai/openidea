/**
 * The document backend as seen by editor/core. Production uses the Tauri IPC
 * commands; tests and the plain-browser dev shell use the in-memory
 * implementation, which follows the same versioning contract (every applied
 * change set bumps the version by one; stale base versions are rejected with
 * `outOfSync`).
 */
import {
  call,
  commands,
  IpcError,
  isTauri,
  onIdeEvent,
  type DocId,
  type DocumentEncoding,
  type DocumentInfo,
  type DocumentLanguage,
  type FoldRange,
  type IdeEvent,
  type LanguageInfo_Serialize,
  type LineEnding,
  type OutlineItem,
  type Range,
  type SyntaxHighlights,
  type TextChange,
} from "@/platform/ipc";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

import { EditorState } from "@codemirror/state";
import { customRegions } from "./cm/regions";

export type LanguageInfo = LanguageInfo_Serialize;

export interface DocPatchedEvent {
  workspaceEdit?: boolean;
  doc: DocId;
  baseVersion: number;
  version: number;
  changes: TextChange[];
}

export type DocDirtyEvent = Extract<IdeEvent, { type: "docDirty" }>;

export interface DocBackend {
  open(path: string): Promise<DocumentInfo>;
  /** Opens a read-only language-server document (library or disk class contents). */
  openVirtual(uri: string): Promise<DocumentInfo>;
  /** Opens (or re-references) an editable untitled buffer (`untitled:Untitled-N`); `null` mints one. */
  openUntitled(name: string | null): Promise<DocumentInfo>;
  /** Save As for an untitled buffer: writes it to `path` and re-keys the document. */
  saveAs(doc: DocId, path: string): Promise<DocumentInfo>;
  /** Copies a real file's current buffer to `path`; `false` when it already names the source. */
  copyAs(doc: DocId, path: string): Promise<boolean>;
  close(doc: DocId): Promise<void>;
  edit(doc: DocId, baseVersion: number, changes: TextChange[]): Promise<number>;
  save(doc: DocId): Promise<void>;
  /** An automatic save; `false` when the file changed on disk after the buffer was edited (nothing written). */
  autosave?(doc: DocId): Promise<boolean>;
  /** Re-check every open file for external changes missed by file watchers. */
  syncFromDisk?(): Promise<void>;
  snapshot(doc: DocId): Promise<DocumentInfo>;
  setLineEnding(doc: DocId, lineEnding: LineEnding): Promise<void>;
  /** "Reload with Encoding" (`reload`) or "Convert to Encoding"; resolves to the new encoding and BOM state. */
  setEncoding(doc: DocId, encoding: string, reload: boolean): Promise<DocumentEncoding>;
  /** Keeps the encoding the user chose for a project file in the project's settings, for the next time it opens. */
  rememberEncoding?(doc: DocId): Promise<void>;
  /** Adds or removes the BOM on a UTF-8 document; the change is written on save. */
  setBom(doc: DocId, hasBom: boolean): Promise<DocumentEncoding>;
  outline(doc: DocId): Promise<OutlineItem[]>;
  folding(doc: DocId): Promise<FoldRange[]>;
  /** Tree-sitter highlighting, for languages without a CodeMirror mode. */
  highlights(doc: DocId): Promise<SyntaxHighlights>;
  /** `[from, to]` offset pairs of a document's script parts (CFScript in a CFML page). */
  scriptRanges(doc: DocId): Promise<number[]>;
  selectionRanges(doc: DocId, offset: number): Promise<Range[]>;
  languages(): Promise<LanguageInfo[]>;
  /**
   * The language and `DocumentInfo.uiMode` a file opens with, without opening it (previews,
   * diffs); `firstLine` is the shown text's, for hashbangs (default: the file's own).
   */
  languageOf?(path: string, firstLine?: string): Promise<DocumentLanguage>;
  onPatched(handler: (e: DocPatchedEvent) => void): () => void;
  onDirty(handler: (e: DocDirtyEvent) => void): () => void;
  /** Files changed on disk (used to refresh nothing but closed-file state). */
  onFsChanged?(handler: (e: { removed: string[] }) => void): () => void;
  /** Entries came or went in excluded or git-ignored folders; their files stay out of `onFsChanged`. */
  onExcludedDirsChanged?(handler: (e: { dirs: string[] }) => void): () => void;
  /** Whether nothing is at `path` on disk; `false` when that can't be told. */
  isMissing?(path: string): Promise<boolean>;
  /** A file changed on disk (or was deleted) while its buffer had unsaved changes, which the buffer kept. */
  onDiskConflict?(handler: (e: { doc: DocId; path: string; deleted: boolean }) => void): () => void;
  /** Load Changes from Disk: drops the buffer's unsaved changes and reads its file again. */
  reloadDiscarding?(doc: DocId): Promise<void>;
  /**
   * Every OpenIDEA window lost focus to another application. Also seen while focus is in a frame
   * (a plugin's web view), which hides the window's own `blur`.
   */
  onApplicationDeactivated?(handler: () => void): () => void;
  /**
   * An open document's language changed (Settings › File Types, Override File
   * Type), or its own mode (`DocumentInfo.uiMode`).
   */
  onLanguage?(handler: (e: { doc: DocId; language: string; uiMode: string | null }) => void): () => void;
  /** A reload from disk changed an open document's encoding, BOM or line ending. */
  onEncoding?(
    handler: (e: { doc: DocId; encoding: string; hasBom: boolean; lineEnding: LineEnding }) => void,
  ): () => void;
  /** An open file was made read-only or writable outside the IDE. */
  onReadOnly?(handler: (e: { doc: DocId; readOnly: boolean }) => void): () => void;
}

export const ipcBackend: DocBackend = {
  open: (path) => call(commands.docOpen(path)),
  openVirtual: (uri) => call(commands.docOpenVirtual(uri)),
  openUntitled: (name) => call(commands.docOpenUntitled(name)),
  saveAs: (doc, path) => call(commands.docSaveAs(doc, path)),
  copyAs: (doc, path) => call(commands.docCopyAs(doc, path)),
  close: async (doc) => void (await call(commands.docClose(doc))),
  edit: (doc, baseVersion, changes) => call(commands.docEdit(doc, baseVersion, { changes })),
  save: async (doc) => void (await call(commands.docSave(doc))),
  autosave: (doc) => call(commands.docAutosave(doc)),
  syncFromDisk: async () => void (await call(commands.docSyncFromDisk())),
  snapshot: (doc) => call(commands.docSnapshot(doc)),
  setLineEnding: async (doc, le) => void (await call(commands.docSetLineEnding(doc, le))),
  setEncoding: (doc, encoding, reload) => call(commands.docSetEncoding(doc, encoding, reload)),
  rememberEncoding: async (doc) => void (await call(commands.docRememberEncoding(doc))),
  setBom: (doc, hasBom) => call(commands.docSetBom(doc, hasBom)),
  outline: (doc) => call(commands.docOutline(doc)),
  folding: (doc) => call(commands.docFolding(doc)),
  highlights: (doc) => call(commands.docHighlights(doc)),
  scriptRanges: (doc) => call(commands.docScriptRanges(doc)),
  selectionRanges: (doc, offset) => call(commands.docSelectionRanges(doc, offset)),
  languages: () => commands.languages(),
  languageOf: (path, firstLine) => call(commands.docLanguage(path, firstLine ?? null)),
  onPatched: (h) => onIdeEvent("docPatched", (e) => h(e)),
  onDirty: (h) => onIdeEvent("docDirty", (e) => h(e)),
  onFsChanged: (h) => onIdeEvent("fsChanged", (e) => h(e)),
  onExcludedDirsChanged: (h) => onIdeEvent("excludedDirsChanged", (e) => h(e)),
  isMissing: (path) =>
    call(commands.fsEntryKind(path)).then(
      () => false,
      (e: unknown) => e instanceof IpcError && e.kind === "notFound",
    ),
  onDiskConflict: (h) => onIdeEvent("docDiskConflict", (e) => h(e)),
  reloadDiscarding: async (doc) => void (await call(commands.docReloadFromDisk(doc))),
  onApplicationDeactivated: (h) => {
    if (!isTauri()) return () => {};
    const listener = getCurrentWebviewWindow().listen("ide://application-deactivated", () => h());
    return () => void listener.then((unlisten) => unlisten());
  },
  onLanguage: (h) => onIdeEvent("docLanguage", (e) => h(e)),
  onEncoding: (h) => onIdeEvent("docEncoding", (e) => h({ ...e, lineEnding: e.lineEnding as LineEnding })),
  onReadOnly: (h) => onIdeEvent("docReadOnly", (e) => h(e)),
};

// ---------------------------------------------------------------------------
// In-memory backend

interface MemDoc {
  id: DocId;
  path: string;
  text: string;
  saved: string;
  savedBom: boolean;
  version: number;
  refs: number;
  lineEnding: LineEnding;
  hasBom: boolean;
  readOnly: boolean;
  language: string;
  uiMode?: string;
  uri?: string;
}

const EXT_LANG: Record<string, string> = {
  http: "http",
  rest: "http",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  jsx: "javascriptreact",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  java: "java",
  cs: "csharp",
  py: "python",
  rb: "ruby",
  php: "php",
  phtml: "php",
  php3: "php",
  php4: "php",
  php5: "php",
  phps: "php",
  phpt: "php",
  gd: "gdscript",
  go: "go",
  json: "json",
  md: "markdown",
  mdx: "mdx",
  adoc: "asciidoc",
  asciidoc: "asciidoc",
  rst: "restructuredtext",
  css: "css",
  html: "html",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  c: "c",
  cpp: "cpp",
  h: "c",
  sh: "shellscript",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  properties: "properties",
  xml: "xml",
  svg: "xml",
  vue: "vue",
};

const MEM_LANGUAGES: LanguageInfo[] = [
  {
    id: "typescript",
    name: "TypeScript",
    extensions: ["ts", "mts", "cts"],
    uiMode: "TypeScript",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "typescriptreact",
    name: "TypeScript JSX",
    extensions: ["tsx"],
    uiMode: "TSX",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "javascript",
    name: "JavaScript",
    extensions: ["js"],
    uiMode: "JavaScript",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "rust",
    name: "Rust",
    extensions: ["rs"],
    uiMode: "Rust",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: null,
  },
  {
    id: "kotlin",
    name: "Kotlin",
    extensions: ["kt", "kts"],
    uiMode: "Kotlin",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: null,
  },
  {
    id: "java",
    name: "Java",
    extensions: ["java"],
    uiMode: "Java",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: null,
  },
  {
    id: "php",
    name: "PHP",
    extensions: ["php", "phtml", "php3", "php4", "php5", "phps", "phpt"],
    uiMode: "PHP",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 4, insertSpaces: true },
  },
  {
    id: "ruby",
    name: "Ruby",
    extensions: ["rb"],
    uiMode: "Ruby",
    lineComment: "#",
    blockComment: null,
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "python",
    name: "Python",
    extensions: ["py"],
    uiMode: "Python",
    lineComment: "#",
    blockComment: null,
    indent: null,
  },
  {
    id: "go",
    name: "Go",
    extensions: ["go"],
    uiMode: "Go",
    lineComment: "//",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 4, insertSpaces: false },
  },
  {
    id: "gdscript",
    name: "GDScript",
    extensions: ["gd"],
    uiMode: null,
    lineComment: "#",
    blockComment: null,
    indent: { tabSize: 4, insertSpaces: false },
  },
  {
    id: "json",
    name: "JSON",
    extensions: ["json"],
    uiMode: "JSON",
    lineComment: null,
    blockComment: null,
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "asciidoc",
    name: "AsciiDoc",
    extensions: ["adoc", "asciidoc"],
    uiMode: "AsciiDoc",
    lineComment: "//",
    blockComment: null,
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "restructuredtext",
    name: "reStructuredText",
    extensions: ["rst"],
    uiMode: "reStructuredText",
    lineComment: "..",
    blockComment: null,
    indent: { tabSize: 3, insertSpaces: true },
  },
  {
    id: "markdown",
    name: "Markdown",
    extensions: ["md"],
    uiMode: "Markdown",
    lineComment: null,
    blockComment: ["<!--", "-->"],
    indent: null,
  },
  {
    id: "mdx",
    name: "MDX",
    extensions: ["mdx"],
    uiMode: "Markdown",
    lineComment: null,
    blockComment: ["{/*", "*/}"],
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "yaml",
    name: "YAML",
    extensions: ["yml", "yaml"],
    uiMode: "YAML",
    lineComment: "#",
    blockComment: null,
    indent: { tabSize: 2, insertSpaces: true },
  },
  {
    id: "bat",
    name: "Batch",
    extensions: ["bat", "cmd"],
    uiMode: "Batch",
    lineComment: "@REM",
    blockComment: null,
    indent: { tabSize: 4, insertSpaces: true },
  },
  {
    id: "sql",
    name: "SQL",
    extensions: ["sql", "ddl", "dml", "psql", "pgsql", "mysql"],
    uiMode: "SQL",
    lineComment: "--",
    blockComment: ["/*", "*/"],
    indent: { tabSize: 4, insertSpaces: true },
  },
  ...["xml", "html", "vue", "css"].map((id): LanguageInfo => ({
    id,
    name: id.toUpperCase(),
    extensions: id === "xml" ? ["xml", "svg"] : [id],
    uiMode: id === "xml" ? "XML" : id === "css" ? "CSS" : id === "vue" ? "Vue" : "HTML",
    lineComment: null,
    blockComment: id === "css" ? ["/*", "*/"] : ["<!--", "-->"],
    indent: { tabSize: 2, insertSpaces: true },
  })),
  {
    id: "plaintext",
    name: "Plain Text",
    extensions: ["txt"],
    uiMode: null,
    lineComment: null,
    blockComment: null,
    indent: null,
  },
];

const SAMPLE_KOTLIN = `package com.acme.orders

import org.springframework.web.bind.annotation.*
import com.acme.orders.service.OrderService

@RestController
@RequestMapping("/api/orders")
class OrderController(private val service: OrderService) {

    // Paged order lookup, optionally filtered by status
    @GetMapping
    fun list(
        @RequestParam status: OrderStatus?,
        @RequestParam page: Int = 0,
        @RequestParam size: Int = 20
    ): Page<OrderDto> =
        service.find(status, PageRequest(page, size)).map { it.toDto() }

    @PostMapping
    fun create(@RequestBody req: CreateOrderRequest): OrderDto {
        val order: Order = service.create(req)
        return order.toDto()
    }
}
`;

function applyChanges(text: string, changes: TextChange[]): string {
  let out = "";
  let pos = 0;
  for (const c of changes) {
    out += text.slice(pos, c.from) + c.insert;
    pos = c.to;
  }
  return out + text.slice(pos);
}

function sampleFor(path: string): string {
  if (/\.kts?$/.test(path)) return SAMPLE_KOTLIN;
  return `// ${path}\n`;
}

/** Offset → 0-based line/col, using a precomputed table of line starts. */
function lineIndex(text: string) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, col: offset - starts[lo]! };
  };
}

export interface MemoryBackend extends DocBackend {
  /** Test/dev hook: apply a backend-originated change and emit `docPatched`. */
  patch(doc: DocId, changes: TextChange[], workspaceEdit?: boolean): void;
  /** Seed file contents before opening. */
  files: Map<string, string>;
  docs: Map<DocId, MemDoc>;
  /** Simulated latency for `edit` (ms); 0 resolves in a microtask. */
  latency: number;
}

export function createMemoryBackend(files: Record<string, string> = {}): MemoryBackend {
  const docs = new Map<DocId, MemDoc>();
  const byPath = new Map<string, DocId>();
  const patched = new Set<(e: DocPatchedEvent) => void>();
  const dirtyHandlers = new Set<(e: DocDirtyEvent) => void>();
  let nextId = 1;
  const store = new Map(Object.entries(files));
  const savedBoms = new Map<string, boolean>();
  const memUntitledCount = () => {
    let max = 0;
    for (const key of byPath.keys()) {
      const m = /^untitled:Untitled-(\d+)$/.exec(key);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
  };

  const info = (d: MemDoc): DocumentInfo => ({
    id: d.id,
    path: d.path,
    text: d.text,
    version: d.version,
    language: d.language,
    encoding: "UTF-8",
    hasBom: d.hasBom,
    lineEnding: d.lineEnding,
    readOnly: d.readOnly,
    dirty: d.text !== d.saved || d.hasBom !== d.savedBom,
    canReloadEncoding: !d.uri,
    ...(d.uri ? { uri: d.uri } : {}),
    ...(d.uiMode ? { uiMode: d.uiMode } : {}),
  });
  // Framework modes mirror the backend's `framework-ui-modes` definitions.
  const uiModeOf = (path: string) => {
    const angular = [...store.keys()].some((f) => {
      const root = f.endsWith("/angular.json")
        ? f.slice(0, -"angular.json".length)
        : f.includes("/node_modules/@angular/core/")
          ? f.slice(0, f.indexOf("/node_modules/@angular/core/") + 1)
          : null;
      return root !== null && path.startsWith(root);
    });
    if (!angular) return null;
    if (path.endsWith(".html")) return "Angular Template";
    return /\.(?:ts|mts|cts)$/.test(path) ? "Angular TypeScript" : null;
  };
  const get = (doc: DocId) => {
    const d = docs.get(doc);
    if (!d) throw new IpcError({ kind: "notFound", message: `document ${doc} is not open` });
    return d;
  };
  const setDirty = (d: MemDoc, before: boolean) => {
    const now = d.text !== d.saved || d.hasBom !== d.savedBom;
    if (now !== before)
      dirtyHandlers.forEach((h) => h({ type: "docDirty", doc: d.id, dirty: now, version: d.version }));
  };
  const delay = <T>(v: () => T): Promise<T> =>
    backend.latency > 0
      ? new Promise((resolve, reject) =>
          setTimeout(() => {
            try {
              resolve(v());
            } catch (e) {
              reject(e);
            }
          }, backend.latency),
        )
      : Promise.resolve().then(v);

  const backend: MemoryBackend = {
    files: store,
    docs,
    latency: 0,
    async open(path) {
      const existing = byPath.get(path);
      if (existing !== undefined) {
        const d = get(existing);
        d.refs++;
        return info(d);
      }
      const text = store.get(path) ?? sampleFor(path);
      const hasBom = savedBoms.get(path) ?? false;
      const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
      const d: MemDoc = {
        id: nextId++,
        path,
        text,
        saved: text,
        savedBom: hasBom,
        version: 0,
        refs: 1,
        lineEnding: "lf",
        hasBom,
        readOnly: false,
        language: EXT_LANG[ext] ?? "plaintext",
      };
      const uiMode = uiModeOf(path);
      if (uiMode) d.uiMode = uiMode;
      docs.set(d.id, d);
      byPath.set(path, d.id);
      return info(d);
    },
    async openVirtual(uri) {
      const existing = byPath.get(uri);
      if (existing !== undefined) {
        const d = get(existing);
        d.refs++;
        return info(d);
      }
      const text = store.get(uri);
      if (text === undefined) throw new IpcError({ kind: "notFound", message: `no contents for ${uri}` });
      const name = uri.split(/[?#]/)[0]!;
      const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
      const d: MemDoc = {
        id: nextId++,
        path: uri,
        text,
        saved: text,
        savedBom: false,
        version: 0,
        refs: 1,
        lineEnding: "lf",
        hasBom: false,
        readOnly: true,
        language: ext === "class" ? "java" : (EXT_LANG[ext] ?? "plaintext"),
        uri,
      };
      docs.set(d.id, d);
      byPath.set(uri, d.id);
      return info(d);
    },
    async close(doc) {
      const d = docs.get(doc);
      if (!d || --d.refs > 0) return;
      docs.delete(doc);
      byPath.delete(d.path);
    },
    async openUntitled(name) {
      const key = name ?? `untitled:Untitled-${memUntitledCount() + 1}`;
      const existing = byPath.get(key);
      if (existing !== undefined) {
        const d = get(existing);
        d.refs++;
        return info(d);
      }
      const d: MemDoc = {
        id: nextId++,
        path: key,
        text: "",
        saved: "",
        savedBom: false,
        version: 0,
        refs: 1,
        lineEnding: "lf",
        hasBom: false,
        readOnly: false,
        language: "plaintext",
        uri: key,
      };
      docs.set(d.id, d);
      byPath.set(key, d.id);
      return info(d);
    },
    async saveAs(doc, path) {
      const d = get(doc);
      const before = d.text !== d.saved || d.hasBom !== d.savedBom;
      d.saved = d.text;
      d.savedBom = d.hasBom;
      store.set(path, d.text);
      savedBoms.set(path, d.hasBom);
      byPath.delete(d.path);
      byPath.set(path, d.id);
      d.path = path;
      d.uri = undefined;
      d.language = EXT_LANG[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "plaintext";
      setDirty(d, before);
      return info(d);
    },
    async copyAs(doc, path) {
      const d = get(doc);
      if (d.uri)
        throw new IpcError({ kind: "invalidInput", message: "only a file document can be copied to a new path" });
      if (byPath.get(path) === doc) return false;
      if (byPath.has(path)) throw new IpcError({ kind: "invalidInput", message: `${path} is already open` });
      if (store.has(path)) throw new IpcError({ kind: "alreadyExists", message: `${path} already exists` });
      store.set(path, d.text);
      savedBoms.set(path, d.hasBom);
      return true;
    },
    edit(doc, baseVersion, changes) {
      return delay(() => {
        const d = get(doc);
        if (d.readOnly) throw new IpcError({ kind: "permissionDenied", message: "read-only" });
        if (baseVersion !== d.version)
          throw new IpcError({ kind: "outOfSync", message: `base ${baseVersion}, document at ${d.version}` });
        const before = d.text !== d.saved || d.hasBom !== d.savedBom;
        d.text = applyChanges(d.text, changes);
        d.version++;
        setDirty(d, before);
        return d.version;
      });
    },
    async save(doc) {
      const d = get(doc);
      const before = d.text !== d.saved || d.hasBom !== d.savedBom;
      d.saved = d.text;
      d.savedBom = d.hasBom;
      store.set(d.path, d.text);
      savedBoms.set(d.path, d.hasBom);
      setDirty(d, before);
    },
    async snapshot(doc) {
      return info(get(doc));
    },
    async setLineEnding(doc, le) {
      get(doc).lineEnding = le;
    },
    async setEncoding(doc, encoding) {
      return { encoding, hasBom: get(doc).hasBom };
    },
    async setBom(doc, hasBom) {
      const d = get(doc);
      if (d.readOnly) throw new IpcError({ kind: "permissionDenied", message: "read-only" });
      const before = d.text !== d.saved || d.hasBom !== d.savedBom;
      d.hasBom = hasBom;
      setDirty(d, before);
      return { encoding: "utf-8", hasBom: d.hasBom };
    },
    async outline(doc) {
      // Brace-based outline good enough for the dev shell.
      const d = get(doc);
      const posAt = (
        (index) => (_text: string, offset: number) =>
          index(offset)
      )(lineIndex(d.text));
      const items: OutlineItem[] = [];
      const re = /\b(class|fun|function|fn|interface|object)\s+([A-Za-z_]\w*)/g;
      for (let m = re.exec(d.text); m; m = re.exec(d.text)) {
        const start = posAt(d.text, m.index);
        const nameStart = posAt(d.text, m.index + m[0].length - m[2]!.length);
        const open = d.text.indexOf("{", m.index);
        let end = d.text.length;
        if (open >= 0) {
          let depth = 0;
          for (let i = open; i < d.text.length; i++) {
            if (d.text[i] === "{") depth++;
            else if (d.text[i] === "}" && --depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        const item: OutlineItem = {
          name: m[1] === "class" || m[1] === "interface" || m[1] === "object" ? m[2]! : `${m[2]}()`,
          detail: null,
          kind: m[1] === "class" ? "class" : m[1] === "interface" ? "interface" : "function",
          range: { start, end: posAt(d.text, end) },
          selection_range: { start: nameStart, end: { line: nameStart.line, col: nameStart.col + m[2]!.length } },
          children: [],
        };
        const parent = items.findLast(
          (p) =>
            (p.range.start.line < start.line ||
              (p.range.start.line === start.line && p.range.start.col <= start.col)) &&
            (p.range.end.line > start.line || (p.range.end.line === start.line && p.range.end.col >= start.col)),
        );
        if (parent) parent.children.push(item);
        else items.push(item);
      }
      return items;
    },
    async highlights() {
      return { kinds: [], data: [] };
    },
    async folding(doc) {
      const d = get(doc);
      const info = MEM_LANGUAGES.find((language) => language.id === d.language);
      const state = EditorState.create({
        doc: d.text,
        extensions: EditorState.languageData.of(() => [
          {
            commentTokens: {
              line: info?.lineComment ?? undefined,
              block: info?.blockComment && { open: info.blockComment[0], close: info.blockComment[1] },
            },
          },
        ]),
      });
      const out: FoldRange[] = customRegions(state).map((region) => ({
        start_line: region.startLine - 1,
        end_line: region.endLine - 1,
        kind: "region",
      }));
      const seen = new Set(out.map((fold) => fold.start_line));
      const stack: number[] = [];
      d.text.split("\n").forEach((line, i) => {
        for (const ch of line) {
          if (ch === "{" || ch === "(" || ch === "[") stack.push(i);
          else if (ch === "}" || ch === ")" || ch === "]") {
            const s = stack.pop();
            if (s !== undefined && i > s && !seen.has(s)) {
              seen.add(s);
              out.push({ start_line: s, end_line: i, kind: "region" });
            }
          }
        }
      });
      return out.sort((a, b) => a.start_line - b.start_line);
    },
    async scriptRanges() {
      return [];
    },
    async selectionRanges() {
      return [];
    },
    async languages() {
      return MEM_LANGUAGES;
    },
    async languageOf(path) {
      const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
      const uiMode = uiModeOf(path);
      return { language: EXT_LANG[ext] ?? "plaintext", ...(uiMode ? { uiMode } : {}) };
    },
    onPatched(h) {
      patched.add(h);
      return () => patched.delete(h);
    },
    onDirty(h) {
      dirtyHandlers.add(h);
      return () => dirtyHandlers.delete(h);
    },
    patch(doc, changes, workspaceEdit = false) {
      const d = get(doc);
      const before = d.text !== d.saved;
      const baseVersion = d.version;
      d.text = applyChanges(d.text, changes);
      d.version++;
      const e = { doc, baseVersion, version: d.version, changes, workspaceEdit };
      patched.forEach((h) => h(e));
      setDirty(d, before);
    },
  };
  return backend;
}

let current: DocBackend | null = null;

/** The backend in use: IPC inside Tauri, in-memory in a plain browser. */
export function docBackend(): DocBackend {
  return (current ??= isTauri() ? ipcBackend : createMemoryBackend());
}

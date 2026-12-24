/**
 * Hooks for the performance harness (`perf/`), exposed as `window.__openideaPerf`.
 * Loaded only in dev and in `vite build --mode perf`; release builds never
 * include it. Measurement itself lives in the harness so it stays out of the app.
 */
import { completionStatus, currentCompletions } from "@codemirror/autocomplete";
import { syntaxParserRunning } from "@codemirror/language";
import { forEachDiagnostic } from "@codemirror/lint";
import { executeAction } from "@/platform/actions";
import { bindingsFor } from "@/platform/keymap";
import { activeEditor } from "@/editor/api";
import { docBackend, type MemoryBackend } from "@/editor/core/backend";
import { subscribeDiagnostics } from "@/editor/lsp/diagnostics";
import type { Commit, CompletionItem, CompletionKind, LogQuery } from "@/bindings";
import { openProject, useProject } from "@/platform/project";
import { isTauri } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { editorService } from "./contributions";
import { featuresReady } from "@/platform/startupReadiness";

export interface PerfProbe {
  /** Seeds file contents for the in-memory document backend (plain-browser mode). */
  seed(path: string, text: string): void;
  openFile(path: string): Promise<void>;
  /** Opens a document while observing fresh backend publications, excluding cached/local diagnostics. */
  openFileForDiagnostics(path: string, source: string): Promise<number>;
  /** Whether the current opening has received its producer's publication and is still active. */
  diagnosticsPublished(generation: number): boolean;
  /** Opens project `path` in this window (as the welcome screen does), without the window chooser. */
  openProject(path: string): Promise<void>;
  /** Resolves once every deferred feature is active. */
  settled(): Promise<void>;
  runAction(id: string, arg?: unknown): Promise<boolean>;
  /** Effective keymap bindings of an action, e.g. `["Ctrl+Shift+A"]`. */
  bindings(id: string): string[];
  /** Moves the caret of the active editor and focuses it. */
  setCursor(offset: number): void;
  /** True while the active editor's background syntax parser still has work. */
  parsing(): boolean;
  /** The active editor's text, optionally restricted to a UTF-16 offset range. */
  editorText(from?: number, to?: number): string | null;
  /** Inserts `text` after the first `after` in the active editor, as an edit of the user's; the offset after it. */
  insertAfter(after: string, text: string): number;
  /** Replaces the active editor's whole text, as an edit of the user's. */
  setText(text: string): void;
  /** Labels of the completion lookup open in the active editor. */
  completions(): string[];
  /** True while a completion source of the active editor has not answered yet. */
  completionPending(): boolean;
  /** The diagnostics in the active editor (0-based line). */
  diagnostics(): Array<{ line: number; severity: string; message: string }>;
  /** 0-based line of the active editor shown at viewport `y` (e.g. a gutter marker's), or -1. */
  lineAtY(y: number): number;
  /** Document length and caret (offset, 0-based line, the word around it) of the active editor. */
  editorState(): {
    doc: number;
    path: string;
    length: number;
    lines: number;
    head: number;
    line: number;
    col: number;
    word: string;
  } | null;
  /**
   * Answers code completion with `items` generated items (a language server's
   * list); other language server requests report no server. `0` removes it.
   */
  fakeCompletion(items: number): void;
  /**
   * Answers the Git Log with `commits` generated commits (a main line with
   * feature branches merging into it), paged like the backend, each page after
   * `latencyMs` (a `git log` call). `0` commits removes it.
   */
  fakeGitLog(commits: number, latencyMs?: number): void;
  /**
   * Answers `settings_set` in-process, as the backend does: the dotted key lands in a copy of the
   * current settings (`null` removes it) and the full updated settings are returned.
   */
  fakeSettingsSet(): void;
  /**
   * Opens an all-in-one diff of `files` generated files changed between two revisions, answering
   * the Git reads its blocks make: 40 lines each, every 50th file 1,000 lines.
   */
  openCombinedDiff(files: number): Promise<{ first: string; last: string }>;
  /** Opens an empty Run console session before streaming starts so UI (e.g. Find) can mount first. */
  openConsoleSession(mode: "long" | "no-lf"): Promise<string>;
  /** Streams long-line or no-newline output into a Run console session. */
  streamConsoleOutput(options: {
    mode: "long" | "no-lf";
    count: number;
    perFrame: number;
    lineLength?: number;
    sessionId?: string;
  }): Promise<{ lines: number; dropped: number }>;
}

const KINDS: CompletionKind[] = [
  "method",
  "function",
  "field",
  "variable",
  "class",
  "interface",
  "property",
  "keyword",
];

// Completion details as a language server reports them (code, not UI text).
const RESULT = "Promise<Result<Order>>";
const qualified = (name: string) => ["com", "acme", name].join(".");

function completionItem(i: number): CompletionItem {
  const kind = KINDS[i % KINDS.length]!;
  // Shared prefixes so typing narrows the list gradually, like real symbols.
  const label = `${["get", "set", "create", "update", "find", "to", "is", "on"][i % 8]}${["Order", "Item", "Customer", "Invoice", "Payment", "Status"][(i >> 3) % 6]}${i}`;
  return {
    label,
    labelDetail: kind === "method" || kind === "function" ? "(id: string, options?: Options)" : null,
    labelDescription: null,
    detail: kind === "class" || kind === "interface" ? qualified(label) : RESULT,
    kind,
    documentation: null,
    sortText: String(i).padStart(5, "0"),
    filterText: null,
    preselect: false,
    deprecated: i % 97 === 0,
    insertText: label,
    isSnippet: false,
    replaceRange: null,
    replaceRangeTab: null,
    additionalEdits: [],
    commitCharacters: [],
    command: null,
    data: null,
    server: 1,
  };
}

function commit(i: number, count: number): Commit {
  const id = (n: number) => n.toString(16).padStart(40, "0");
  // Newest first: parents have higher indices. Every 12th commit merges a branch
  // started 7 commits back; every third commit skips ahead, keeping a few lanes open.
  const merge = i % 12 === 0 && i + 7 < count;
  const next = i % 3 === 2 && i + 3 < count ? i + 3 : i + 1;
  const parents = i + 1 >= count ? [] : merge ? [id(i + 1), id(i + 7)] : [id(next)];
  const time = Date.UTC(2026, 10, 5) - i * 3_600_000;
  const summary = `${["feat", "fix", "refactor", "test"][i % 4]}(orders): ${merge ? "merge" : "update"} order flow step ${i}`;
  return {
    id: id(i),
    shortId: id(i).slice(-8),
    parents,
    author: ["Ada Lovelace", "Linus Torvalds", "Grace Hopper", "Ken Thompson"][i % 4]!,
    email: `dev${i % 4}@acme.dev`,
    committer: "CI",
    committerEmail: "ci@acme.dev",
    timeMs: time,
    commitTimeMs: time,
    summary,
    message: summary,
    messageTruncated: false,
    refs: i === 0 ? ["HEAD -> main", "origin/main"] : i % 250 === 0 ? [`tag: v1.${count - i}`] : [],
  };
}

/** `lines` lines of a generated source file; the two revisions differ on every 7th line. */
function revisionText(file: number, lines: number, rev: string): string {
  return Array.from({ length: lines }, (_, i) =>
    i % 7 === 3
      ? `export const v${file}_${i} = compute("${rev}", ${i});`
      : `export const v${file}_${i} = compute(${i});`,
  ).join("\n");
}

type Route = (cmd: string, args: unknown) => Promise<unknown> | null;
const routes = new Map<string, Route>();

/** Installs (or with `null` removes) one fake backend; the first that answers a command wins. */
function setRoute(name: string, next: Route | null) {
  if (next) routes.set(name, next);
  else routes.delete(name);
  setInvokeRoute(
    routes.size
      ? (cmd, args) => {
          for (const r of routes.values()) {
            const answer = r(cmd, args);
            if (answer) return answer;
          }
          return null;
        }
      : null,
  );
}

function requireView() {
  const view = activeEditor()?.view;
  if (!view) throw new Error("no active editor");
  return view;
}

export function installPerfProbe(): () => void {
  // The plain-browser perf build has no backend: answer `close_project` so closing a project runs
  // the same frontend cleanup as the desktop app. A Tauri runtime installed later (the e2e stub)
  // gets the command itself; only a window without one answers here.
  const closeRoute = !isTauri();
  if (closeRoute)
    setRoute("perfCloseProject", (cmd) => (cmd === "close_project" && !isTauri() ? Promise.resolve(undefined) : null));
  let diagnosticGeneration = 0;
  let diagnosticOpening: { generation: number; path: string; doc: number | null; published: boolean } | null = null;
  let stopDiagnostics: (() => void) | null = null;
  const probe: PerfProbe = {
    seed(path, text) {
      const backend = docBackend() as Partial<MemoryBackend>;
      if (!backend.files) throw new Error("seed() needs the in-memory backend");
      backend.files.set(path, text);
    },
    openFile: (path) => editorService().openFile(path),
    async openFileForDiagnostics(path, source) {
      stopDiagnostics?.();
      const opening = { generation: ++diagnosticGeneration, path, doc: null as number | null, published: false };
      diagnosticOpening = opening;
      stopDiagnostics = subscribeDiagnostics(path, (publication) => {
        if (diagnosticOpening === opening && publication?.source === source) opening.published = true;
      });
      try {
        await editorService().openFile(path);
        const editor = activeEditor();
        if (diagnosticOpening !== opening || editor?.ctx.path !== path)
          throw new Error("diagnostics opening was superseded");
        opening.doc = editor.ctx.doc;
        return opening.generation;
      } catch (error) {
        if (diagnosticOpening === opening) {
          stopDiagnostics?.();
          stopDiagnostics = null;
          diagnosticOpening = null;
        }
        throw error;
      }
    },
    diagnosticsPublished(generation) {
      const opening = diagnosticOpening;
      const editor = activeEditor();
      return (
        !!opening &&
        opening.generation === generation &&
        opening.published &&
        editor?.ctx.path === opening.path &&
        editor.ctx.doc === opening.doc
      );
    },
    openProject: async (path) => void (await openProject(path)),
    settled: () => featuresReady(),
    runAction: (id, arg) => executeAction(id, arg),
    bindings: (id) => bindingsFor(id),
    setCursor(offset) {
      const view = requireView();
      view.dispatch({ selection: { anchor: Math.min(offset, view.state.doc.length) }, scrollIntoView: true });
      view.focus();
    },
    parsing() {
      const view = activeEditor()?.view;
      return !!view && syntaxParserRunning(view);
    },
    fakeCompletion(count) {
      const items = Array.from({ length: count }, (_, i) => completionItem(i));
      setRoute(
        "completion",
        count
          ? (cmd, args) => {
              if (cmd === "lsp_completion") return Promise.resolve({ isIncomplete: false, items });
              if (cmd === "lsp_resolve_completion") return Promise.resolve((args as { item: CompletionItem }).item);
              if (cmd.startsWith("lsp_"))
                return Promise.reject({ kind: "unavailable", message: "No language server available" });
              return null;
            }
          : null,
      );
    },
    fakeGitLog(count, latencyMs = 0) {
      const commits = Array.from({ length: count }, (_, i) => commit(i, count));
      setRoute(
        "gitLog",
        count
          ? (cmd, args) => {
              if (cmd !== "vcs_log") return null;
              const { skip, limit, range } = (args as { query: LogQuery }).query;
              // Outgoing commits (`@{u}..HEAD`) and the like: none.
              if (range) return Promise.resolve([]);
              const page = commits.slice(skip, limit ? skip + limit : undefined);
              return new Promise((resolve) => setTimeout(() => resolve(page), latencyMs));
            }
          : null,
      );
    },
    fakeSettingsSet() {
      setRoute("settingsSet", (cmd, args) => {
        if (cmd !== "settings_set") {
          return null;
        }
        const { key, value } = args as { key: string; value: string };
        const next = structuredClone(useProject.getState().settings ?? {}) as Record<string, unknown>;
        const path = key.split(".");
        let node = next;
        for (const segment of path.slice(0, -1)) {
          node[segment] ??= {};
          node = node[segment] as Record<string, unknown>;
        }
        const last = path[path.length - 1]!;
        const parsed: unknown = JSON.parse(value);
        if (parsed === null) {
          delete node[last];
        } else {
          node[last] = parsed;
        }
        return Promise.resolve(next);
      });
    },
    async openCombinedDiff(files) {
      const paths = Array.from(
        { length: files },
        (_, i) => `/dev/acme-api/src/gen/pkg${Math.floor(i / 50)}/File${i}.ts`,
      );
      const index = new Map(paths.map((path, i) => [path, i]));
      setRoute("combinedDiff", (cmd, args) => {
        if (cmd === "vcs_diff_entries")
          return Promise.resolve(
            (args as { entries: { path: string }[] }).entries.map(() => ({ mode: "100644", gitlink: null })),
          );
        const { path, rev } = (args ?? {}) as { path?: string; rev?: string };
        const i = path === undefined ? undefined : index.get(path);
        if (i === undefined) return null;
        if (cmd === "vcs_file_mode") return Promise.resolve("100644");
        if (cmd === "fs_probe") return Promise.resolve({ size: 1024, binary: false, tooLarge: false });
        if (cmd === "vcs_file_at") return Promise.resolve(revisionText(i, i % 50 === 49 ? 1_000 : 40, rev ?? ""));
        return null;
      });
      await editorService().openInput({
        kind: "combined-diff",
        key: `combined-diff:perf:${files}`,
        path: paths[0] ?? "",
        data: {
          items: paths.map((path) => ({
            path,
            left: { type: "rev", rev: "HEAD~1" },
            right: { type: "rev", rev: "HEAD" },
          })),
        },
      });
      return { first: paths[0] ?? "", last: paths.at(-1) ?? "" };
    },
    async openConsoleSession(mode) {
      const { openSampleConsoleSession } = await import("@/features/run/store");
      return openSampleConsoleSession(mode);
    },
    async streamConsoleOutput(options) {
      const { startSampleConsoleOutput } = await import("@/features/run/store");
      return startSampleConsoleOutput(options);
    },
    editorText: (from = 0, to) => activeEditor()?.view.state.doc.sliceString(from, to) ?? null,
    insertAfter(after, text) {
      const view = requireView();
      const at = view.state.doc.toString().indexOf(after);
      if (at < 0) throw new Error(`no ${JSON.stringify(after)} in the active editor`);
      const from = at + after.length;
      view.dispatch({ changes: { from, insert: text }, userEvent: "input" });
      return from + text.length;
    },
    setText(text) {
      const view = requireView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input" });
    },
    completions: () => currentCompletions(requireView().state).map((c) => c.label),
    completionPending: () => completionStatus(requireView().state) === "pending",
    diagnostics() {
      const found: Array<{ line: number; severity: string; message: string }> = [];
      const state = activeEditor()?.view.state;
      if (!state) return found;
      forEachDiagnostic(state, (d, from) =>
        found.push({ line: state.doc.lineAt(from).number - 1, severity: d.severity, message: d.message }),
      );
      return found;
    },
    lineAtY(y) {
      const view = activeEditor()?.view;
      if (!view) return -1;
      const block = view.lineBlockAtHeight(y - view.documentTop);
      return view.state.doc.lineAt(block.from).number - 1;
    },
    editorState() {
      const e = activeEditor();
      if (!e) return null;
      const { doc, selection } = e.view.state;
      const head = selection.main.head;
      const word = e.view.state.wordAt(head);
      return {
        path: e.ctx.path,
        doc: e.ctx.doc,
        length: doc.length,
        lines: doc.lines,
        head,
        line: doc.lineAt(head).number - 1,
        col: head - doc.lineAt(head).from,
        word: word ? doc.sliceString(word.from, word.to) : "",
      };
    },
  };
  const w = window as unknown as { __openideaPerf?: PerfProbe };
  w.__openideaPerf = probe;
  return () => {
    if (closeRoute) setRoute("perfCloseProject", null);
    stopDiagnostics?.();
    delete w.__openideaPerf;
  };
}

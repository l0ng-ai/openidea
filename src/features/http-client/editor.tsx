/**
 * Editor integration for `.http` files: a ▶ gutter icon on every request line
 * (like run configurations' gutter) and a toolbar panel above the text with
 * the environment selector, Run All and Stop.
 */
import { EditorState, RangeSet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter, showPanel, type Panel, type ViewUpdate } from "@codemirror/view";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { activeEditor, CONTRIBUTED_FORMAT, mapLineStart, onEditorEvent, type EditorDocContext } from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { isVirtualUri } from "@/platform/virtualDocs";
import { onIdeEvent, type HttpRequestBlock } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { notifications, type MenuGroupContext } from "@/workbench/contributions";
import { IconButton, Select, gutterIconMarkup, showContextMenu, T, type MenuItem } from "@/ui";
import {
  activeEnvironmentSource,
  cancelRunning,
  copyAsCurl,
  isEnvironmentFile,
  loadEnvironments,
  notifySendFailed,
  parseRequests,
  requestFromCurl,
  runAll,
  runRequest,
  setEnvironment,
  setEnvironmentSource,
  useHttpClient,
} from "./store";
import { httpBodyFormatter } from "./bodyFormat";
import { HTTP_JSON_BODY_PRODUCER, httpJsonBodyDiagnostics } from "./jsonValidation";
import { isDirectivePosition } from "./scriptScan";
import { separateParameters } from "./separateParameters";
import styles from "./HttpClient.module.css";

export const HTTP_LANGUAGE = "http";

interface Placed extends HttpRequestBlock {
  /** Line start offset in the current state. */
  pos: number;
  /** Block extent offsets in the current state, mapped across edits until re-parsed. */
  startPos: number;
  endPos: number;
  /** Edits can move gutter markers without preserving request indices. */
  stale?: boolean;
}

const setRequests = StateEffect.define<Placed[]>();

export const requestsField = StateField.define<Placed[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setRequests)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((r) => {
      const pos = mapLineStart(tr, r.pos);
      const startPos = mapLineStart(tr, r.startPos);
      const endPos = tr.changes.mapPos(r.endPos, 1);
      return {
        ...r,
        stale: true,
        pos,
        startPos,
        endPos,
        line: tr.state.doc.lineAt(pos).number - 1,
        startLine: tr.state.doc.lineAt(startPos).number - 1,
        endLine: tr.state.doc.lineAt(endPos).number - 1,
      };
    });
  },
});

function place(state: EditorState, blocks: HttpRequestBlock[]): Placed[] {
  return blocks
    .filter((b) => b.line < state.doc.lines)
    .map((b) => {
      const startLine = Math.min(b.startLine, state.doc.lines - 1);
      const endLine = Math.min(Math.max(b.endLine, b.line), state.doc.lines - 1);
      return {
        ...b,
        pos: state.doc.line(b.line + 1).from,
        startPos: state.doc.line(startLine + 1).from,
        endPos: state.doc.line(endLine + 1).to,
      };
    });
}

function currentRequests(state: EditorState): Placed[] {
  const blocks = state.field(requestsField, false) ?? [];
  return blocks[0]?.stale ? [] : blocks;
}

/** The parsed block (request or run) whose extent contains 0-based `line`, else null. */
export function requestBlockAtLine(state: EditorState, line: number): Placed | null {
  if (line < 0 || line >= state.doc.lines) return null;
  const lineObj = state.doc.line(line + 1);
  if (isImportDirectiveLine(lineObj.text) && isDirectivePosition(state.doc.iterLines(), lineObj.number)) return null;
  const all = state.field(requestsField, false) ?? [];
  for (const r of all) {
    if (r.stale && r.startPos >= r.endPos && !lineObj.text.trim()) continue;
    if (r.startLine <= line && line <= Math.max(r.endLine, r.line)) return r;
  }
  return null;
}

/** Copy / Paste Special items when right-clicking inside a single HTTP request block. */
export function copyAsCurlMenuItems(ctx: MenuGroupContext): MenuItem[] {
  const path = ctx.paths[0];
  if (!path || ctx.line === undefined) return [];
  const e = activeEditor();
  if (!e || e.ctx.path !== path || e.ctx.language !== HTTP_LANGUAGE) return [];
  const block = requestBlockAtLine(e.view.state, ctx.line);
  if (!block || block.kind !== "request") return [];
  return [{ kind: "action", action: "http.copyAsCurl" }];
}

/** The request whose block contains the caret (else the nearest one above it). */
export function requestAtCaret(view: EditorView): Placed | null {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const all = currentRequests(view.state);
  let best: Placed | null = null;
  for (const r of all) {
    if (r.startLine <= line && line <= Math.max(r.endLine, r.line)) return r;
    if (r.line <= line) best = r;
  }
  return best ?? all[0] ?? null;
}

/** Re-parses now (before running from a shortcut right after typing). */
export async function refreshRequests(view: EditorView): Promise<void> {
  const { doc } = view.state;
  const blocks = await parseRequests(doc.toString()).catch((error: unknown) => {
    if (view.state.doc === doc) view.dispatch({ effects: setRequests.of([]) });
    throw error;
  });
  if (view.state.doc === doc) view.dispatch({ effects: setRequests.of(place(view.state, blocks)) });
}

/** [`refreshRequests`] for something the user asked for: a file that does not parse says why. */
async function refreshForAction(view: EditorView): Promise<boolean> {
  try {
    const { doc } = view.state;
    await refreshRequests(view);
    return view.state.doc === doc;
  } catch (e) {
    notifySendFailed(e);
    return false;
  }
}

async function runFromGutter(view: EditorView, path: string | null, marker: Placed) {
  const { doc } = view.state;
  if (marker.stale && !(await refreshForAction(view))) return;
  if (view.state.doc !== doc) return;
  const request = currentRequests(view.state).find((r) => r.line === marker.line);
  if (request) await runRequest(path, doc.toString(), request.index);
}

class RequestMarker extends GutterMarker {
  constructor(readonly request: Placed) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof RequestMarker &&
      other.request.index === this.request.index &&
      other.request.kind === this.request.kind &&
      other.request.url === this.request.url
    );
  }
  override toDOM(): Node {
    return runGutterButton(this.request);
  }
}

/** `import path.http` / `import path.rest` on its own line. A JavaScript `import` is not one. */
export function isImportDirectiveLine(line: string): boolean {
  const path = /^\s*import\s+(\S+)\s*$/.exec(line)?.[1];
  return !!path && /\.(?:http|rest)$/i.test(path);
}

/** Gutter button for a request or a `run` line. */
export function runGutterButton(request: HttpRequestBlock): HTMLElement {
  const el = document.createElement("button");
  el.type = "button";
  // ⌘Enter runs from the keyboard; a tab stop per request would sit between the gutter and the text.
  el.tabIndex = -1;
  el.className = styles.runMarker ?? "";
  const name = request.kind === "run" ? request.url : (request.name ?? `${request.method} ${request.url}`);
  el.title = tx`Run '${name}'`;
  el.setAttribute("aria-label", el.title);
  el.innerHTML = gutterIconMarkup("gutter-run") ?? "";
  return el;
}

/** ⌘Enter. An `import` line runs nothing; a `run` line runs that directive. */
export async function runAtCaret(view: EditorView, path: string | null): Promise<void> {
  if (!(await refreshForAction(view))) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  if (isImportDirectiveLine(line.text) && isDirectivePosition(view.state.doc.iterLines(), line.number)) {
    notifications().notify({
      level: "info",
      title: tx("Place the caret on a request or a run line"),
      key: "http-run",
    });
    return;
  }
  const request = requestAtCaret(view);
  if (!request) {
    notifications().notify({
      level: "info",
      title: "No HTTP request at the caret",
      key: "http-run",
    });
    return;
  }
  await runRequest(path, view.state.doc.toString(), request.index);
}

/** Convert to cURL and Copy at the caret. A `run` line reports the prepare error and copies nothing. */
export async function copyAtCaret(view: EditorView, path: string | null): Promise<void> {
  if (!(await refreshForAction(view))) return;
  const request = requestAtCaret(view);
  if (!request) {
    notifications().notify({
      level: "info",
      title: "No HTTP request at the caret",
      key: "http-run",
    });
    return;
  }
  await copyAsCurl(path, view.state.doc.toString(), request.index);
}

function markers(state: EditorState): RangeSet<GutterMarker> {
  return RangeSet.of(
    state.field(requestsField).map((r) => new RequestMarker(r).range(r.pos)),
    true,
  );
}

function Toolbar({ path, view }: { path: string | null; view: EditorView }) {
  const sources = useHttpClient((s) => (path ? s.environmentSources[path] : undefined));
  const chosenSource = useHttpClient((s) => (path ? s.envSourceByFile[path] : undefined));
  const fallbackEnvs = useHttpClient((s) => (path ? s.environments[path] : undefined));
  const chosen = useHttpClient((s) => (path ? s.envByFile[path] : undefined));
  const running = useHttpClient((s) => !!s.running && s.running.path === path);
  useEffect(() => {
    if (!path) return;
    void loadEnvironments(path);
    const offFiles = onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.modified, ...e.removed].some(isEnvironmentFile)) void loadEnvironments(path);
    });
    const offSaves = onEditorEvent((e) => {
      if (e.type === "docSaved" && isEnvironmentFile(e.path)) void loadEnvironments(path);
    });
    return () => {
      offFiles();
      offSaves();
    };
  }, [path]);
  const activeSource = activeEnvironmentSource(sources, chosenSource);
  const envs = sources ? (activeSource?.environments ?? []) : fallbackEnvs;
  const sourceOptions = (sources ?? []).map((s) => ({ value: s.dir, label: s.label, verbatim: true }));
  const options = [
    { value: "", label: "No Environment" },
    ...(envs ?? []).map((e) => ({ value: e, label: e, verbatim: true })),
  ];
  return (
    <div className={styles.toolbar}>
      <IconButton
        icon="gutter-run-all"
        title="Run All Requests in File"
        shortcut={shortcutLabel("http.runAll")}
        onClick={() => void runAll(path, view.state.doc.toString())}
      />
      <IconButton icon="stop" title="Stop" disabled={!running} onClick={cancelRunning} />
      <span className={styles.toolbarLabel}>
        <T>Run with:</T>
      </span>
      {sources && sources.length > 1 && (
        <Select
          aria-label="Environment file"
          className={styles.sourceSelect}
          title={activeSource?.label}
          value={activeSource?.dir ?? ""}
          options={sourceOptions}
          onChange={(v) => path && setEnvironmentSource(path, v)}
          disabled={!path}
        />
      )}
      <Select
        aria-label="Environment"
        className={styles.envSelect}
        value={chosen && envs?.includes(chosen) ? chosen : ""}
        options={options}
        onChange={(v) => path && setEnvironment(path, v || null)}
        disabled={!path}
      />
      <IconButton
        icon="refresh"
        title="Reload Environments"
        disabled={!path}
        onClick={() => path && void loadEnvironments(path)}
      />
      <IconButton
        icon="plus"
        title="Add Environment File"
        disabled={!path}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          showContextMenu({ x: r.left, y: r.bottom }, [
            { kind: "action", action: "http.addPublicEnvironment" },
            { kind: "action", action: "http.addPrivateEnvironment" },
          ]);
        }}
      />
      <IconButton
        icon="copy"
        title="Convert to cURL and Copy"
        shortcut={shortcutLabel("http.copyAsCurl")}
        onClick={() => {
          view.focus();
          void executeAction("http.copyAsCurl");
        }}
      />
    </div>
  );
}

function toolbarPanel(path: string | null) {
  return (view: EditorView): Panel => {
    const dom = document.createElement("div");
    const root = createRoot(dom);
    root.render(<Toolbar path={path} view={view} />);
    return {
      dom,
      top: true,
      destroy: () => queueMicrotask(() => root.unmount()),
    };
  };
}

const DEBOUNCE = 300;

/** Open non-virtual editors per `.http` path so closing one split keeps diagnostics for the other. */
const jsonDiagnosticViewers = new Map<string, number>();

function jsonBodyDiagnosticsExtension(path: string | null): Extension {
  if (!path) return [];
  const filePath = path;
  return ViewPlugin.fromClass(
    class {
      constructor(readonly view: EditorView) {
        jsonDiagnosticViewers.set(filePath, (jsonDiagnosticViewers.get(filePath) ?? 0) + 1);
        const blocks = currentRequests(view.state);
        if (blocks.length) this.publish(view.state, blocks);
      }
      update(u: ViewUpdate) {
        if (!u.transactions.some((tr) => tr.effects.some((e) => e.is(setRequests)))) return;
        this.publish(u.state, currentRequests(u.state));
      }
      publish(state: EditorState, blocks: readonly HttpRequestBlock[]) {
        setFileDiagnostics(filePath, HTTP_JSON_BODY_PRODUCER, httpJsonBodyDiagnostics(state.doc, blocks));
      }
      destroy() {
        const remaining = (jsonDiagnosticViewers.get(filePath) ?? 1) - 1;
        if (remaining > 0) jsonDiagnosticViewers.set(filePath, remaining);
        else {
          jsonDiagnosticViewers.delete(filePath);
          setFileDiagnostics(filePath, HTTP_JSON_BODY_PRODUCER, []);
        }
      }
    },
  );
}

const CURL = /^\s*curl\s/;

/** A pasted `curl …` command becomes the request it sends. */
const curlPaste = EditorView.domEventHandlers({
  paste(event, view) {
    const text = event.clipboardData?.getData("text/plain");
    if (!text || !CURL.test(text) || view.state.readOnly) return false;
    event.preventDefault();
    const { doc } = view.state;
    void requestFromCurl(text)
      .catch(() => null)
      .then((request) => {
        if (view.state.doc !== doc) return;
        view.dispatch(view.state.replaceSelection(request ?? text), {
          scrollIntoView: true,
          userEvent: "input.paste",
        });
      });
    return true;
  },
});

export function httpEditorExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== HTTP_LANGUAGE) return [];
  const path = ctx.virtual || isVirtualUri(ctx.path) ? null : ctx.path;
  const detector = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        this.schedule(0);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) this.schedule(DEBOUNCE);
      }
      schedule(delay: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          void refreshRequests(this.view).catch(() => {});
        }, delay);
      }
      destroy() {
        clearTimeout(this.timer);
      }
    },
  );
  // Reformat Code: JSON request bodies (the blocks as last parsed).
  const format = httpBodyFormatter(currentRequests);
  return [
    requestsField,
    EditorState.languageData.of(() => [{ [CONTRIBUTED_FORMAT]: format }]),
    detector,
    jsonBodyDiagnosticsExtension(path),
    curlPaste,
    separateParameters,
    showPanel.of(toolbarPanel(path)),
    gutter({
      class: `${styles.runGutter} cm-openidea-gutter-http`,
      markers: (view) => markers(view.state),
      initialSpacer: () =>
        new RequestMarker({
          index: 0,
          name: null,
          method: "",
          url: "",
          line: 0,
          startLine: 0,
          endLine: 0,
          kind: "request",
          pos: 0,
          startPos: 0,
          endPos: 0,
        }),
      domEventHandlers: {
        mousedown: (view, block, event) => {
          const r = view.state.field(requestsField).find((x) => x.pos === block.from);
          if (!r || (event as MouseEvent).button !== 0) return false;
          event.preventDefault();
          void runFromGutter(view, path, r);
          return true;
        },
      },
    }),
  ];
}

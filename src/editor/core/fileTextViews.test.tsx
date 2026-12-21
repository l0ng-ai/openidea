import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as TauriCore from "@tauri-apps/api/core";
import type * as Ipc from "@/platform/ipc";
import { act, render, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { NotebookSnapshot } from "@/bindings";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { trackRuntimeSettings } from "@/features/settings/runtime";
import { PreviewEditor } from "@/features/todo/PreviewEditor";
import { CodePreview } from "@/features/search/find/parts";
import { viewerBase } from "@/features/vcs/cm";
import { CellEditor } from "@/features/notebook/CellEditor";
import { NotebookSession, notebookBackend } from "@/features/notebook/session";
import { activateEmbeddedDocuments } from "./embeddedDocuments";

// Previews and diff panes of a real document model (attachDocument, codePreviewExtensions) over an
// in-memory backend; `wide.ts` stands for a file whose `.editorconfig` sets `tab_width = 8`.
vi.mock("./backend", async (original) => {
  const module = await original<typeof import("./backend")>();
  const text = "function f() {\n\tif (x) {\n\t\treturn 1;\n\t}\n}\n";
  const backend = module.createMemoryBackend({
    "/p/a.ts": `// TODO: one\n${text}`,
    "/p/b.ts": text,
    "/p/wide.ts": text,
    "/p/closed.ts": text,
    "/p/ro.ts": text,
  });
  const open = backend.open.bind(backend);
  backend.open = async (path) => {
    const info = await open(path);
    if (path === "/p/wide.ts")
      return {
        ...info,
        editorconfig: {
          indentStyle: "tab",
          indentSize: null,
          tabWidth: 8,
          endOfLine: null,
          charset: null,
          trimTrailingWhitespace: null,
          insertFinalNewline: null,
          maxLineLength: null,
        },
      };
    return path === "/p/ro.ts" ? { ...info, readOnly: true } : info;
  };
  return { ...module, ipcBackend: backend };
});
// The notebook session listens for kernel events (as in CellEditor.test.tsx).
vi.mock("@/platform/ipc", async (original) => ({ ...(await original<typeof Ipc>()), onIdeEvent: () => () => {} }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof TauriCore>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));

// The theme's code font (`--font-mono`, `--fs-code`, `--lh-code`) and the root's ligature switch.
const tokens = document.createElement("style");
tokens.textContent =
  readFileSync("src/styles/tokens.css", "utf8") +
  readFileSync("src/styles/global.css", "utf8").replace(/^@import .*$/gm, "");

let documents: ReturnType<typeof activateEmbeddedDocuments>;
let stopRuntime: () => void;
const views: EditorView[] = [];

beforeAll(() => {
  document.head.append(tokens);
  useProject.setState({ settings: { editor: {}, files: { autoSave: false } } as unknown as Settings });
  documents = activateEmbeddedDocuments();
  stopRuntime = trackRuntimeSettings();
});
afterEach(() => views.splice(0).forEach((view) => view.destroy()));
afterAll(async () => {
  stopRuntime();
  await documents.dispose();
  tokens.remove();
  useProject.setState({ settings: null });
});

const setEditor = (editor: object) =>
  act(() => useProject.setState({ settings: { editor, files: { autoSave: false } } as unknown as Settings }));

/** `var(--x, fallback)` substituted as the browser does, against `el`'s custom properties. */
function resolve(el: Element, value: string, depth = 0): string {
  const at = value.indexOf("var(");
  if (at < 0 || depth > 20) return value;
  let i = at + 4;
  let level = 1;
  let comma = -1;
  for (; i < value.length && level > 0; i++) {
    if (value[i] === "(") level++;
    else if (value[i] === ")") level--;
    else if (value[i] === "," && level === 1 && comma < 0) comma = i;
  }
  const end = i - 1;
  const name = value.slice(at + 4, comma < 0 ? end : comma).trim();
  const own = getComputedStyle(el).getPropertyValue(name).trim();
  const sub = own || (comma < 0 ? "" : value.slice(comma + 1, end).trim());
  return resolve(el, value.slice(0, at) + sub + value.slice(end + 1), depth + 1);
}

/** The font a view's text is drawn with: the first two families, size, line height, ligatures. */
function look(el: Element) {
  const style = getComputedStyle(el);
  return {
    family: resolve(el, style.fontFamily)
      .split(",")
      .slice(0, 2)
      .map((f) => f.trim()),
    size: resolve(el, style.fontSize),
    lineHeight: resolve(el, style.lineHeight),
    ligatures: resolve(el, style.getPropertyValue("font-variant-ligatures")),
  };
}

const viewIn = (container: HTMLElement) =>
  waitFor(() => {
    const content = container.querySelector<HTMLElement>(".cm-content");
    if (!content) throw new Error("no editor yet");
    return EditorView.findFromDOM(content)!;
  });

function notebookSession(): NotebookSession {
  const notebook: NotebookSnapshot = {
    id: "document-a",
    path: "/p/a.ipynb",
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells: [
      {
        id: "cell-a",
        cellType: "code",
        source: "x = 1",
        metadata: {},
        attachments: {},
        executionCount: null,
        outputs: [],
      },
    ],
  };
  const backend: typeof notebookBackend = {
    ...notebookBackend,
    open: async () => structuredClone(notebook),
    get: async () => structuredClone(notebook),
    environments: async () => [[], null],
    cellDocs: async () => [],
    close: async () => null,
  };
  return new NotebookSession("/p/a.ipynb", backend, true);
}

describe("views of a file outside its editor tab (#8168)", () => {
  it("draw its text with Settings › Editor › Font, and follow changes", async () => {
    setEditor({
      fontFamily: "Comic Mono",
      fallbackFont: "Sarasa Fixed SC",
      fontSize: 15,
      lineHeight: 18,
      ligatures: true,
    });
    const todo = await viewIn(
      render(<PreviewEditor path="/p/a.ts" line={0} col={3} fallbackLoad={async () => ""} />).container,
    );
    const find = await viewIn(render(<CodePreview path="/p/b.ts" line={0} highlights={[]} />).container);
    const session = notebookSession();
    const cell = await viewIn(
      render(<CellEditor session={session} id="cell-a" source="x = 1" type="code" frozen={false} />).container,
    );
    const diff = new EditorView({
      state: EditorState.create({ doc: "x", extensions: viewerBase({ readOnly: true }) }),
      parent: document.body.appendChild(document.createElement("div")),
    });
    views.push(diff);
    const shown = { "TODO preview": todo, "Find in Files preview": find, "notebook cell": cell, "diff pane": diff };
    const looks = () => Object.fromEntries(Object.entries(shown).map(([name, view]) => [name, look(view.scrollDOM)]));
    const every = (font: ReturnType<typeof look>) => Object.fromEntries(Object.keys(shown).map((name) => [name, font]));

    const before = looks();
    setEditor({ fontFamily: "Fira Code", fontSize: 17, lineHeight: 24, ligatures: false });
    expect({ before, after: looks() }).toEqual({
      before: every({
        family: ['"Comic Mono"', '"Sarasa Fixed SC"'],
        size: "15px",
        lineHeight: "18px",
        ligatures: "normal",
      }),
      after: every({
        family: ['"Fira Code"', '"JetBrains Mono"'],
        size: "17px",
        lineHeight: "24px",
        ligatures: "none",
      }),
    });
    await session.close();
  });

  it("draw its tabs as wide as its editor does", async () => {
    setEditor({});
    const todo = await viewIn(
      render(<PreviewEditor path="/p/wide.ts" line={1} col={1} fallbackLoad={async () => ""} />).container,
    );
    const find = await viewIn(render(<CodePreview path="/p/wide.ts" line={1} highlights={[]} />).container);
    const pane = (path: string) => {
      const view = new EditorView({
        state: EditorState.create({ doc: "\tx", extensions: viewerBase({ readOnly: true, path }) }),
        parent: document.body.appendChild(document.createElement("div")),
      });
      views.push(view);
      return view;
    };
    const diffOpen = pane("/p/wide.ts");
    const diffClosed = pane("/p/closed.ts");
    // A read-only file: the TODO preview falls back to the plain read-only view.
    const readOnly = render(
      <PreviewEditor path="/p/ro.ts" line={1} col={1} fallbackLoad={async () => "function f() {\n\treturn 1;\n}\n"} />,
    );
    const pre = await waitFor(() => {
      const el = readOnly.container.querySelector("pre");
      if (!el?.textContent?.includes("return")) throw new Error("not loaded");
      return el;
    });
    const widths = () => ({
      "TODO preview": todo.state.tabSize,
      "Find in Files preview": find.state.tabSize,
      "diff pane, open file": diffOpen.state.tabSize,
      "diff pane, closed file": diffClosed.state.tabSize,
      "read-only preview": Number(getComputedStyle(pre).getPropertyValue("tab-size")),
    });

    // `.editorconfig` for the open file, TypeScript's Code Style (2) for the others.
    expect(widths()).toEqual({
      "TODO preview": 8,
      "Find in Files preview": 8,
      "diff pane, open file": 8,
      "diff pane, closed file": 2,
      "read-only preview": 2,
    });
    setEditor({ codeStyle: { languages: { typescript: { tabSize: 3 } } } });
    await waitFor(() =>
      expect(widths()).toEqual({
        "TODO preview": 8,
        "Find in Files preview": 8,
        "diff pane, open file": 8,
        "diff pane, closed file": 3,
        "read-only preview": 3,
      }),
    );
  });
});

describe("plain-text views of file contents", () => {
  const rule = (file: string, selector: string) => {
    const css = readFileSync(file, "utf8");
    const at = css.search(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`));
    if (at < 0) throw new Error(`${selector} not found in ${file}`);
    return css.slice(at, css.indexOf("}", at));
  };
  it.each([
    ["src/ui/SourcePreview.module.css", ".preview"],
    ["src/features/search/find/parts.module.css", ".preview"],
    ["src/features/http-client/HttpClient.module.css", ".pre"],
    ["src/features/notebook/Notebook.module.css", ".collapsedCell"],
    ["src/features/notebook/Notebook.module.css", ".textOutput,\n.errorOutput,\n.rawCell pre"],
  ])("%s %s draws with the editor's font", (file, selector) => {
    const css = rule(file, selector);
    expect(css).toMatch(/font-family: var\(--openidea-editor-font, var\(--font-mono\)\);/);
    expect(css).toMatch(/font-size: var\(--openidea-editor-font-size, var\(--fs-code\)\);/);
    expect(css).toMatch(/line-height: var\(--openidea-editor-line-height, var\(--lh-code\)\);/);
    expect(css).toMatch(/font-weight: var\(--fw-code\);/);
  });
});

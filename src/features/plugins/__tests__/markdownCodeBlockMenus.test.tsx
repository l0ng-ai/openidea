import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginInfo } from "@/bindings";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useLiveMarkdown } from "@/features/viewers/markdown/live";
import { MarkdownRichEditor } from "@/features/viewers/markdown/richEditor/MarkdownRichEditor";
import { useCodeBlockItems } from "@/features/viewers/markdown/codeBlockActions";
import { defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import { usePlugins } from "../store";

vi.mock("@/features/viewers/markdown/mermaid", () => ({
  renderMermaidSvg: vi.fn(async (src: string) => ({
    svg: `<svg data-test-mermaid="1"><text>${src.trim()}</text></svg>`,
  })),
}));

const PATH = "/work/docs/architecture.md";
let undefinePoints: () => void = () => {};
const offs: (() => void)[] = [];
const handles: TextEditorHandle[] = [];

beforeEach(() => {
  undefinePoints = defineBuiltinUiPoints();
});

afterEach(() => {
  cleanup();
  while (handles.length) {
    const h = handles.pop()!;
    _removeEditor(h);
    const parent = h.view.dom.parentElement;
    h.view.destroy();
    parent?.remove();
  }
  useLiveMarkdown.setState({}, true);
  clearUiContributions();
  undefinePoints();
  usePlugins.setState({ plugins: [] });
  offs.splice(0).forEach((off) => off());
  vi.clearAllMocks();
});

function contribute(
  ...menus: { menu: string; command: string; when?: string; primary?: boolean; commandTitle?: string }[]
) {
  grantEditorRead(true);
  syncUiContributions(
    menus.map((decl) => ({ pluginId: "diagrams", point: "menus", key: `${decl.menu}/${decl.command}`, decl })),
    usePlugins.getState().plugins,
  );
}

function grantEditorRead(granted: boolean) {
  const plugin = { id: "diagrams", name: "Diagrams", status: "active", enabled: true, icon: null };
  usePlugins.setState({ plugins: [{ ...plugin, capabilities: [{ id: "editor.read", granted }] } as PluginInfo] });
}

function mountLiveEditor(initialDoc: string, readOnly = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({
    state: EditorState.create({
      doc: initialDoc,
      extensions: [EditorState.readOnly.of(readOnly)],
    }),
    parent: host,
  });
  const handle: TextEditorHandle = {
    view,
    ctx: { doc: 1, path: PATH, language: "markdown", uiMode: "Markdown", readOnly },
    tabId: "tab-md-1",
  };
  _addEditor(handle);
  handles.push(handle);
  useLiveMarkdown.setState({
    [PATH]: {
      text: view.state.doc,
      topLine: 0,
      sourceAtEnd: false,
      scrollSeq: 0,
      fontZoom: 0,
      caretLine: 0,
      caretSeq: 0,
      previewTop: 0,
    },
  });
  const rendered = render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-md-1" />);
  return { view, rendered };
}

it("renders markdown.codeBlock actions matching `when` in Live Preview and passes exact block coordinates", async () => {
  const run = vi.fn();
  offs.push(
    registerAction({
      id: "plugin.diagrams.edit-mermaid",
      title: "Edit diagram",
      icon: "edit",
      run: ({ arg }) => run(arg),
    }),
  );
  act(() =>
    contribute({
      menu: "markdown.codeBlock",
      command: "edit-mermaid",
      when: "markdownCodeBlockLang == 'mermaid' && !markdownCodeBlockReadOnly && markdownViewMode == 'live'",
    }),
  );

  const doc = [
    "# Overview",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  A --> B",
    "```",
    "",
  ].join("\n");

  mountLiveEditor(doc, false);

  const buttons = await screen.findAllByRole("button", { name: "Edit diagram" });
  expect(buttons).toHaveLength(1);

  fireEvent.click(buttons[0]!);
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));

  const payload = JSON.parse(run.mock.calls[0]![0] as string);
  expect(payload).toEqual({
    path: PATH,
    language: "mermaid",
    info: "mermaid",
    text: "flowchart LR\n  A --> B",
    startLine: 6,
    endLine: 9,
    contentRange: {
      start: { line: 7, character: 0 },
      end: { line: 9, character: 0 },
    },
    linePrefix: "",
    readOnly: false,
    viewMode: "live",
  });
});

it("hides markdown.codeBlock actions when markdownCodeBlockReadOnly is true", async () => {
  offs.push(registerAction({ id: "plugin.diagrams.edit-mermaid", title: "Edit diagram", run: () => {} }));
  act(() =>
    contribute({
      menu: "markdown.codeBlock",
      command: "edit-mermaid",
      when: "markdownCodeBlockLang == 'mermaid' && !markdownCodeBlockReadOnly",
    }),
  );

  mountLiveEditor("```mermaid\nflowchart LR\n  A --> B\n```\n", true);
  // Wait for CodeBlockNodeView portal to mount, then confirm the read-only gate hides the button.
  await screen.findByRole("button", { name: "Edit source" });
  expect(screen.queryByRole("button", { name: "Edit diagram" })).toBeNull();
});

it("patches a single externally-edited code block in place without resetting NodeView state or scroll", async () => {
  const initialDoc = ["# Doc", "", "```mermaid", "flowchart LR", "  A --> B", "```", ""].join("\n");
  const { view, rendered } = mountLiveEditor(initialDoc, false);

  // Open source view on the Mermaid NodeView and set a non-zero scroll position.
  fireEvent.click(await screen.findByRole("button", { name: "Edit source" }));
  expect(screen.getByRole("button", { name: "Hide source" })).toBeTruthy();

  const scrollEl = rendered.container
    .querySelector("[data-markdown-rich-editor]")!
    .querySelector("div > div") as HTMLElement;
  Object.defineProperty(scrollEl, "scrollTop", { value: 180, writable: true, configurable: true });

  // Simulate a plugin calling editor.apply_edits on the Mermaid block body.
  const line3 = view.state.doc.line(4);
  const line5 = view.state.doc.line(6);
  act(() => {
    view.dispatch({
      changes: { from: line3.from, to: line5.from, insert: "flowchart TD\n  A --> C\n" },
    });
    useLiveMarkdown.setState((prev) => ({
      ...prev,
      [PATH]: { ...prev[PATH]!, text: view.state.doc },
    }));
  });

  await waitFor(() => {
    expect(rendered.container.textContent).toContain("flowchart TD");
  });
  // NodeView stayed mounted (still showing "Hide source") and scrollTop was preserved.
  expect(screen.getByRole("button", { name: "Hide source" })).toBeTruthy();
  expect(scrollEl.scrollTop).toBe(180);
});

it("keeps Edit source and routes double-click to a primary markdown.codeBlock action", async () => {
  const run = vi.fn();
  offs.push(
    registerAction({
      id: "plugin.diagrams.edit-mermaid",
      title: "Edit Mermaid Diagram",
      icon: "edit",
      run: ({ arg }) => run(arg),
    }),
  );
  act(() =>
    contribute({
      menu: "markdown.codeBlock",
      command: "edit-mermaid",
      primary: true,
      when: "markdownCodeBlockLang == 'mermaid' && !markdownCodeBlockReadOnly",
    }),
  );

  const { rendered } = mountLiveEditor("# Diagram\n\n```mermaid\nflowchart LR\n  A --> B\n```\n", false);
  await screen.findByRole("button", { name: "Edit Mermaid Diagram" });
  expect(screen.getByRole("button", { name: "Edit source" })).toBeTruthy();

  const preview = rendered.container.querySelector("[data-md-mermaid-preview]")!;
  fireEvent.doubleClick(preview);
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("button", { name: "Hide source" })).toBeNull();
  const payload = JSON.parse(run.mock.calls[0]![0] as string);
  expect(payload).toMatchObject({
    path: PATH,
    language: "mermaid",
    startLine: 2,
    endLine: 5,
    viewMode: "live",
  });
});

it("passes the clicked block's own range when a list has two blocks of one language", async () => {
  const run = vi.fn();
  offs.push(registerAction({ id: "plugin.diagrams.edit-mermaid", title: "Edit diagram", run: ({ arg }) => run(arg) }));
  act(() => contribute({ menu: "markdown.codeBlock", command: "edit-mermaid" }));
  mountLiveEditor("- one\n\n  ```mermaid\n  A\n  ```\n\n- two\n\n  ```mermaid\n  B\n  ```\n");

  const buttons = await screen.findAllByRole("button", { name: "Edit diagram" });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]!);
  expect(JSON.parse(run.mock.calls[0]![0] as string)).toMatchObject({
    text: "B",
    startLine: 8,
    endLine: 10,
    contentRange: { start: { line: 9, character: 0 }, end: { line: 10, character: 0 } },
    linePrefix: "  ",
  });
});

it("re-renders a block only when a context change shows or hides an item", () => {
  offs.push(registerAction({ id: "plugin.diagrams.edit-mermaid", title: "Edit diagram", run: () => {} }));
  offs.push(() => ["testCaret", "testFlag"].forEach(clearContext));
  const seen: number[] = [];
  const Probe = () => {
    seen.push(useCodeBlockItems({ language: "mermaid", readOnly: false, viewMode: "live" }).length);
    return null;
  };
  render(<Probe />);
  act(() => setContext("testCaret", 1));
  expect(seen).toEqual([0]);

  act(() => contribute({ menu: "markdown.codeBlock", command: "edit-mermaid", when: "testFlag" }));
  const before = seen.length;
  act(() => setContext("testCaret", 2));
  expect(seen).toHaveLength(before);
  act(() => setContext("testFlag", true));
  expect(seen.slice(before)).toEqual([1]);
});

it("offers the action only while `editor.read` is granted", async () => {
  offs.push(registerAction({ id: "plugin.diagrams.edit-mermaid", title: "Edit diagram", run: () => {} }));
  act(() => contribute({ menu: "markdown.codeBlock", command: "edit-mermaid" }));
  mountLiveEditor("```mermaid\nA\n```\n");
  await screen.findByRole("button", { name: "Edit diagram" });
  act(() => grantEditorRead(false));
  expect(screen.queryByRole("button", { name: "Edit diagram" })).toBeNull();
  act(() => grantEditorRead(true));
  expect(screen.getByRole("button", { name: "Edit diagram" })).toBeTruthy();
});

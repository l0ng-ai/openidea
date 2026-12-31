import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, editorContributions, type EditorDocContext } from "@/editor/api";
import { fontZoom } from "@/editor/core/cm/prefs";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";
import { hostDrawing } from "./diagramHost";
import { attachDiagramTools } from "./mermaidTools";
import { openExternalUrl } from "@/platform/openUrl";

vi.mock("@/platform/openUrl", () => ({ openExternalUrl: vi.fn(async () => {}) }));

const openFile = vi.fn(async () => {});
const targetText = "# 成交对账\n\n正文\n\n## 5.2 状态机\n";
const disk: Record<string, string | Promise<string>> = {
  "/p/b.md": targetText,
  "/p/c.txt": targetText,
  "/p/alias.mkdn": targetText,
  "/p/assigned.txt": targetText,
  "/p/plain.md": targetText,
  "/p/source.mdx": targetText,
};

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openFile }),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const ipc = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    commands: { ...ipc.commands, fsReadText: (path: string) => ({ readText: path }) },
    call: (request: unknown) => {
      const path = (request as { readText?: string } | null)?.readText;
      if (path === undefined) return ipc.call(request as never);
      return path in disk ? Promise.resolve(disk[path]) : Promise.reject(new Error("missing"));
    },
  };
});

const ctx: EditorDocContext = { doc: 1, path: "/p/a.md", language: "markdown", uiMode: null, readOnly: false };
const doc = [
  "[disk](b.md#52-%E7%8A%B6%E6%80%81%E6%9C%BA)",
  "[open](d.md#52-状态机)",
  "[line](b.md#L3)",
  "[none](b.md#missing)",
  "[text](c.txt#52-状态机)",
  "[alias](alias.mkdn#52-状态机)",
  "[assigned](assigned.txt#52-状态机)",
  "[plain](plain.md#52-状态机)",
  "[source](source.mdx#52-状态机)",
  "",
].join("\n\n");

describe("preview links to a heading in another file", () => {
  const disposers: Array<() => void> = [];
  const views: EditorView[] = [];

  beforeEach(() => {
    openFile.mockClear();
    vi.mocked(openExternalUrl).mockClear();
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: {
        files: { fileTypeOverrides: { "/p/assigned.txt": "markdown", "/p/plain.md": "plaintext" } },
      } as Settings,
    });
    disposers.push(() => useProject.setState({ settings }));
    disposers.push(registerMarkdownLiveSource());
    useContextKeys.setState({ projectOpen: true, textEditorActive: true });
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [fontZoom, live.extensions(ctx)] }) });
    // An open editor's unsaved text wins over the file on disk.
    const other = new EditorView({ state: EditorState.create({ doc: "# D\n\nnew line\n\n## 5.2 状态机\n" }) });
    views.push(view, other);
    for (const handle of [
      { view, ctx },
      { view: other, ctx: { ...ctx, doc: 2, path: "/p/d.md" } },
    ]) {
      _addEditor(handle);
      disposers.push(() => _removeEditor(handle));
    }
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
  });
  afterEach(() => {
    fireEvent.keyDown(document, { key: "Escape" });
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useContextKeys.setState({}, true);
  });

  const renderPreview = async () => {
    render(
      <MarkdownEditor path={ctx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    await waitFor(() => expect(preview.querySelectorAll("a")).toHaveLength(9));
  };

  it("opens the file at the heading line", async () => {
    await renderPreview();
    const click = async (name: string) => {
      openFile.mockClear();
      fireEvent.click(screen.getByText(name));
      await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1));
      return openFile.mock.calls[0];
    };
    expect(await click("disk")).toEqual(["/p/b.md", { focus: true, selection: { line: 4, col: 0 } }]);
    expect(await click("open")).toEqual(["/p/d.md", { focus: true, selection: { line: 4, col: 0 } }]);
    expect(await click("line")).toEqual(["/p/b.md", { focus: true, selection: { line: 2, col: 0 } }]);
    expect(await click("none")).toEqual(["/p/b.md", { focus: true }]);
    expect(await click("text")).toEqual(["/p/c.txt", { focus: true }]);
    expect(await click("alias")).toEqual(["/p/alias.mkdn", { focus: true, selection: { line: 4, col: 0 } }]);
    expect(await click("assigned")).toEqual(["/p/assigned.txt", { focus: true, selection: { line: 4, col: 0 } }]);
    expect(await click("plain")).toEqual(["/p/plain.md", { focus: true }]);
    expect(await click("source")).toEqual(["/p/source.mdx", { focus: true, selection: { line: 4, col: 0 } }]);
  });

  it.each(["href", "xlink:href"])("routes a composed SVG %s click through the preview", async (attribute) => {
    await renderPreview();
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.innerHTML = `<a ${attribute}="docs/detail.md"><g><rect width="20" height="20"/></g></a>`;
    const host = hostDrawing(svg);
    preview.append(host);
    const observed = vi.fn();
    preview.addEventListener("click", observed);
    const event = new MouseEvent("click", { bubbles: true, composed: true, cancelable: true });
    await act(async () => svg.querySelector("rect")!.dispatchEvent(event));
    expect(observed.mock.calls[0]![0].target).toBe(host);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/docs/detail.md", { focus: true }));
  });

  it.each(["https://example.com/guide", "mailto:reader@example.com", "javascript:alert(1)", "data:text/html,test"])(
    "keeps the existing link policy for shadow SVG %s",
    async (href) => {
      await renderPreview();
      const preview = screen.getByRole("document", { name: "Markdown preview" });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.innerHTML = `<a href="${href}" target="_top"><text>Link</text></a>`;
      preview.append(hostDrawing(svg));
      const event = new MouseEvent("click", { bubbles: true, composed: true, cancelable: true });
      await act(async () => svg.querySelector("text")!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(openFile).not.toHaveBeenCalled();
      if (href.startsWith("https:") || href.startsWith("mailto:")) {
        expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(href, { allowHandlers: true });
      } else expect(openExternalUrl).not.toHaveBeenCalled();
    },
  );

  it.each(["href", "xlink:href"])("routes full-screen SVG %s links through their source preview", async (attribute) => {
    await renderPreview();
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const block = document.createElement("div");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 100 50");
    svg.innerHTML = `<a ${attribute}="docs/detail.md"><rect width="20" height="20"/></a>`;
    block.append(hostDrawing(svg));
    preview.append(block);
    attachDiagramTools(block, svg);
    fireEvent.click(block.querySelector('button[aria-label="Full screen"]')!);
    const dialog = screen.getByRole("dialog", { name: "Diagram preview" });
    const rect = dialog.querySelector(".mermaid-drawing")!.shadowRoot!.querySelector("rect")!;
    const event = new MouseEvent("click", { bubbles: true, composed: true, cancelable: true });
    await act(async () => rect.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/docs/detail.md", { focus: true }));
    expect(dialog).not.toBeInTheDocument();
  });

  it("leaves already handled and non-primary SVG clicks alone", async () => {
    await renderPreview();
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.innerHTML = '<a href="docs/detail.md"><rect width="20" height="20"/></a>';
    preview.append(hostDrawing(svg));
    const handled = new MouseEvent("click", { bubbles: true, composed: true, cancelable: true });
    handled.preventDefault();
    await act(async () => {
      svg.querySelector("rect")!.dispatchEvent(handled);
      svg.querySelector("rect")!.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, button: 2 }));
    });
    expect(openFile).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("keeps a slow heading lookup from superseding a newer link", async () => {
    await renderPreview();
    let resolve!: (text: string) => void;
    disk["/p/b.md"] = new Promise<string>((done) => {
      resolve = done;
    });
    try {
      fireEvent.click(screen.getByText("disk"));
      fireEvent.click(screen.getByText("line"));
      await waitFor(() =>
        expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/b.md", { focus: true, selection: { line: 2, col: 0 } }),
      );
      await act(async () => resolve(targetText));
      expect(openFile).toHaveBeenCalledTimes(1);
    } finally {
      disk["/p/b.md"] = targetText;
    }
  });
});

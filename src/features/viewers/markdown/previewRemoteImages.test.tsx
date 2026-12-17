import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  _addEditor,
  _removeEditor,
  editorContributions,
  type EditorDocContext,
  type TextEditorHandle,
} from "@/editor/api";
import { fontZoom } from "@/editor/core/cm/prefs";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";
import { MarkdownRichEditor } from "./richEditor/MarkdownRichEditor";

const openExternalUrl = vi.fn<(url: string) => Promise<void>>(async () => {});

vi.mock("@/platform/openUrl", () => ({
  openExternalUrl: (url: string) => openExternalUrl(url),
}));

const ZHIHU_URL = "https://pic1.zhimg.com/v2-b1a908e0cfe07fcc847f98ec27d5a5ca_1440w.jpg";
const ctx: EditorDocContext = { doc: 1, path: "/p/test.md", language: "markdown", uiMode: null, readOnly: false };

describe("Markdown preview remote images (#10895)", () => {
  const disposers: Array<() => void> = [];
  const views: EditorView[] = [];

  beforeEach(() => {
    openExternalUrl.mockClear();
    disposers.push(registerMarkdownLiveSource());
    useContextKeys.setState({ projectOpen: true, textEditorActive: true });
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
  });

  afterEach(() => {
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useContextKeys.setState({}, true);
    useProject.setState({ settings: null });
  });

  function mountPreview(doc: string) {
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [fontZoom, live.extensions(ctx)] }) });
    views.push(view);
    const handle: TextEditorHandle = { view, ctx, tabId: "t" };
    _addEditor(handle);
    disposers.push(() => _removeEditor(handle));
    render(
      <MarkdownEditor path={ctx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    return { view, preview };
  }

  it("holds remote images behind a click-to-load button and loads with no-referrer on click", async () => {
    const { view, preview } = mountPreview(`![原文封面](${ZHIHU_URL})\n`);

    const button = await screen.findByRole("button", { name: "Load image from pic1.zhimg.com" });
    expect(button.title).toBe(ZHIHU_URL);

    const img = preview.querySelector("img")!;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBeNull();
    expect(img.hidden).toBe(true);

    fireEvent.click(button);

    expect(screen.queryByRole("button", { name: "Load image from pic1.zhimg.com" })).toBeNull();
    expect(img.hidden).toBe(false);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("src")).toBe(ZHIHU_URL);

    // Editing another line keeps the already-approved remote image loaded without re-prompting.
    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "\nMore text\n" } });
    });
    await waitFor(() => expect(preview.textContent).toContain("More text"));
    expect(screen.queryByRole("button", { name: "Load image from pic1.zhimg.com" })).toBeNull();
    const imgAfterEdit = preview.querySelector("img")!;
    expect(imgAfterEdit.hidden).toBe(false);
    expect(imgAfterEdit.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(imgAfterEdit.getAttribute("src")).toBe(ZHIHU_URL);

    // Failing remote load clears src and reports the error in title.
    fireEvent.error(imgAfterEdit);
    expect(imgAfterEdit.getAttribute("src")).toBeNull();
    expect(imgAfterEdit.title).toBe(`Unable to load image: ${ZHIHU_URL}`);
  });

  it("does not trigger an enclosing external link when clicking Load image", async () => {
    const { preview } = mountPreview(`[![原文封面](${ZHIHU_URL})](https://example.com)\n`);

    const button = await screen.findByRole("button", { name: "Load image from pic1.zhimg.com" });
    fireEvent.click(button);

    expect(openExternalUrl).not.toHaveBeenCalled();
    const img = preview.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(ZHIHU_URL);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("supports protocol-relative remote image URLs via https", async () => {
    const { preview } = mountPreview("![cover](//pic1.zhimg.com/cover.jpg)\n");

    const button = await screen.findByRole("button", { name: "Load image from pic1.zhimg.com" });
    expect(button.title).toBe("https://pic1.zhimg.com/cover.jpg");
    fireEvent.click(button);

    const img = preview.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://pic1.zhimg.com/cover.jpg");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("holds remote images behind a click-to-load button in Live Preview (TipTap)", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const view = new EditorView({
      state: EditorState.create({ doc: `![原文封面](${ZHIHU_URL})\n` }),
      parent: host,
    });
    views.push(view);
    disposers.push(() => host.remove());
    const handle: TextEditorHandle = { view, ctx, tabId: "t-live" };
    _addEditor(handle);
    disposers.push(() => _removeEditor(handle));
    useLiveMarkdown.setState({
      [ctx.path]: {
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

    const { container } = render(<MarkdownRichEditor path={ctx.path} filePath={ctx.path} tabId="t-live" />);

    const button = await screen.findByRole("button", { name: "Load image from pic1.zhimg.com" });
    expect(button.title).toBe(ZHIHU_URL);
    expect(container.querySelector("img[src]")).toBeNull();

    fireEvent.click(button);

    await waitFor(() => {
      const img = container.querySelector("img[src]");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(ZHIHU_URL);
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    fireEvent.error(container.querySelector("img[src]")!);
    await waitFor(() => {
      expect(container.querySelector("img[src]")).toBeNull();
      expect(container.textContent).toContain(`Unable to load image: ${ZHIHU_URL}`);
    });
  });
});

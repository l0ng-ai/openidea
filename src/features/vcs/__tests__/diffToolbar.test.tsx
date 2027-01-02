import { registerAction } from "@/platform/actions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { EditorInput } from "@/workbench/contributions";
import { Chunk, getChunks } from "@codemirror/merge";
import { StateEffect, Text } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { ContextMenuHost, iconMarkup } from "@/ui";

const probe = vi.fn();
const openFile = vi.fn();
const openInput = vi.fn();
const blame = vi.fn();
const diffHunks = vi.fn();
const texts: Record<string, string> = { HEAD: "a\n", abc123: "a\n" };
let working = "a\n";
let workingEol = "lf";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fsProbe: (path: string) => probe(path),
      vcsFileAt: (_path: string, rev: string) => Promise.resolve({ status: "ok", data: texts[rev] }),
      vcsBlame: (...args: unknown[]) => blame(...args),
      vcsDiffHunks: (base: string, text: string) => diffHunks(base, text),
      fsReadText: () => Promise.resolve({ status: "ok", data: working }),
    },
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile, openInput }),
}));

vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  attachDocument: (path: string) =>
    Promise.resolve({
      path,
      text: () => working,
      contents: () => Text.of(working.split("\n")),
      lineEnding: () => workingEol,
      readOnly: false,
      subscribeReadOnly: () => () => {},
      subscribeExternalChanges: () => () => {},
      extension: [],
      context: () => ({
        doc: 1,
        path,
        language: path.endsWith(".ts") ? "typescript" : "plaintext",
        uiMode: path.endsWith(".ts") ? "TypeScript" : null,
        readOnly: false,
      }),
      save: () => Promise.resolve(),
      release: () => {},
    }),
}));

import { DiffEditor, mapLine } from "../DiffEditor";
import { diffWordPieces } from "../cm";
import { DiffEditorTab } from "../diff-editor-tab";
import { changeTreeDiffData, diffInput, withChain, type DiffData } from "../diffInput";
import { buildChangeTree, changeFileNodes } from "../changes";
import { chainTree } from "../DiffFilesPopup";
import { useCommit } from "../commitStore";
import type { FileStatus } from "@/bindings";
import { hideAllToolWindows, useToolWindowLayout } from "@/workbench/toolwindows/store";
import { useProject } from "@/platform/project";
import { useVcs } from "../store";
import { applyKeymapSettings, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { setContext } from "@/platform/context";
import { registerCompareActions } from "../compare";
import { registerVcsActions } from "../actions";

/** Git Log opens a commit's file: both sides are revisions. */
const input = {
  kind: "diff",
  key: "diff:test",
  data: {
    path: "/p/a.ts",
    left: { type: "rev", rev: "HEAD" },
    right: { type: "rev", rev: "abc123" },
  },
} as unknown as EditorInput;

/** `d` attributes of an SVG, which is what tells two icons apart. */
/** The highlighted words of every diff pane in `root`. */
const wordsIn = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(".cm-editor")].flatMap((e) => {
    const view = EditorView.findFromDOM(e);
    return view ? diffWordPieces(view).map((p) => view.state.sliceDoc(p.from, p.to)) : [];
  });
const paths = (html: string) => [...html.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);

beforeEach(() => {
  workingEol = "lf";
  probe.mockReset();
  openFile.mockReset();
  openInput.mockReset();
  diffHunks.mockReset().mockResolvedValue([]);
  texts.HEAD = texts.abc123 = working = "a\n";
  probe.mockResolvedValue({ status: "ok", data: { size: 3, binary: false, tooLarge: false } });
});

describe("Diff toolbar", () => {
  it("annotates the focused revision with the configured shortcut and toggles it off", async () => {
    const keymap = useKeymap.getState();
    const unregister = registerVcsActions();
    const uninstall = installKeyboardDispatcher(window);
    const vcsAvailable = useVcs.getState().available;
    applyKeymapSettings("intellij-macos", { "vcs.annotate": ["F8"] });
    setContext("vcsAvailable", true);
    blame.mockReset().mockResolvedValue({ status: "ok", data: [] });
    texts.abc123 = "b\n";
    const mounted = render(<DiffEditor input={input} />);
    try {
      await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const [left, right] = mounted.container.querySelectorAll<HTMLElement>(".cm-content");
      right!.focus();
      fireEvent.keyDown(right!, { key: "F8", code: "F8" });
      await waitFor(() => expect(blame).toHaveBeenCalledExactlyOnceWith("/p/a.ts", "b\n", "abc123"));
      await waitFor(() => expect(right!.closest(".cm-editor")?.querySelector(".cm-vcs-blame")).toBeTruthy());
      expect(left!.closest(".cm-editor")?.querySelector(".cm-vcs-blame")).toBeNull();
      fireEvent.keyDown(right!, { key: "F8", code: "F8" });
      await waitFor(() => expect(right!.closest(".cm-editor")?.querySelector(".cm-vcs-blame")).toBeNull());
      expect(blame).toHaveBeenCalledTimes(1);
      expect(openFile).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      uninstall();
      unregister();
      setContext("vcsAvailable", vcsAvailable);
      useKeymap.setState(keymap);
    }
  });

  it("opens the displayed revisions in a separate window through the registered action", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "vcs.showDiffInNewWindow", title: "Show Diff in New Window", run });
    try {
      render(
        <>
          <DiffEditor input={input} />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Show Diff in Separate Window" }));
      await waitFor(() => expect(run).toHaveBeenCalled());
      expect(run.mock.calls[0]![0].arg).toBe(input.data);
    } finally {
      off();
    }
  });

  it("opens the diff viewer documentation from Help", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      render(
        <>
          <DiffEditor input={input} />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Help" }));
      expect(open).toHaveBeenCalledExactlyOnceWith(
        "https://openidea.sh/en/guide/vcs#diff-viewer",
        "_blank",
        "noopener",
      );
    } finally {
      open.mockRestore();
    }
  });

  it("keeps options another viewer saved after this one opened when changing its own", async () => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split" }));
    const mounted = render(<DiffEditor input={input} />);
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", imageMode: "swipe" }));
    fireEvent.click(screen.getByRole("button", { name: "Viewer" }));
    fireEvent.click(screen.getByRole("option", { name: "Unified viewer" }));
    expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!)).toMatchObject({
      mode: "unified",
      imageMode: "swipe",
    });
    mounted.unmount();
    localStorage.removeItem("openidea.vcs.diffOptions");
  });

  it("can start an embedded comparison side by side without overwriting saved viewer preferences", async () => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "unified" }));
    const mounted = render(<DiffEditor input={{ ...input, data: { ...(input.data as object), mode: "split" } }} />);
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
    expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).mode).toBe("unified");
    mounted.unmount();
    localStorage.removeItem("openidea.vcs.diffOptions");
  });
  it.each([
    {
      name: "an added file",
      left: { type: "text", text: "", label: "(does not exist)", absent: true },
      right: { type: "rev", rev: "abc123" },
    },
    {
      name: "a deleted file",
      left: { type: "rev", rev: "HEAD" },
      right: { type: "text", text: "", label: "(deleted)", absent: true },
    },
  ])("shows $name alone, full width, keeping the saved side-by-side mode", async ({ left, right }) => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split" }));
    const mounted = render(<DiffEditor input={{ ...input, data: { path: "/p/a.ts", left, right } } as EditorInput} />);
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(1));
    expect(mounted.container.querySelector(".cm-mergeView")).toBeNull();
    // Nothing to compare word by word: the lines are tinted, without darker fragments.
    expect(mounted.container.querySelector(".cm-changedText")).toBeNull();
    expect(wordsIn(mounted.container)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Viewer" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).mode).toBe("split");
    mounted.unmount();
    localStorage.removeItem("openidea.vcs.diffOptions");
  });
  it("shows lines added to two texts as one block in the unified viewer, as a plugin's diff", async () => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "unified", highlight: "words" }));
    const data = {
      path: "plugin-diff:/Rules.java",
      left: { type: "text", text: "class Rules {\n  int a;\n}\n", label: "Before" },
      right: { type: "text", text: "class Rules {\n  int a;\n  void check() {\n    run();\n  }\n}\n", label: "After" },
    };
    const mounted = render(<DiffEditor input={{ ...input, data } as EditorInput} />);
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-diffLine-inserted")).toHaveLength(3));
    expect(mounted.container.querySelector(".cm-mergeView")).toBeNull();
    expect(mounted.container.querySelector(".cm-changedText, .cm-diffChunkWord")).toBeNull();
    expect(wordsIn(mounted.container)).toEqual([]);
    mounted.unmount();
    localStorage.removeItem("openidea.vcs.diffOptions");
  });
  it("shows a binary notice for disk comparisons instead of identical empty text", async () => {
    probe.mockResolvedValue({ status: "ok", data: { size: 3, binary: true, tooLarge: false } });
    const binaryInput = {
      ...input,
      data: { path: "/p/right.bin", left: { type: "file", path: "/p/left.bin" }, right: { type: "worktree" } },
    } as EditorInput;
    render(<DiffEditor input={binaryInput} />);
    expect(await screen.findByText("Binary files cannot be shown as text")).toBeInTheDocument();
    expect(screen.queryByText("Contents are identical")).toBeNull();
    expect(screen.queryByRole("region", { name: /left.bin/ })).toBeNull();
    probe.mockResolvedValue({ status: "ok", data: { size: 3, binary: false, tooLarge: false } });
    useVcs.setState((state) => ({ version: state.version + 1 }));
    await waitFor(() => expect(screen.queryByText("Binary files cannot be shown as text")).toBeNull());
  });

  it.each([
    ["CRLF", "a\r\n", "a\n"],
    ["CR", "a\r", "a\n"],
    ["mixed with the same dominant ending", "a\r\nb\nc\n", "a\nb\nc\n"],
    ["mixed with a different dominant ending", "a\r\nb\r\nc\n", "a\nb\nc\n"],
  ])("reports %s line-separator-only differences", async (_name, a, b) => {
    texts.HEAD = a;
    texts.abc123 = b;
    render(<DiffEditor input={input} />);
    expect(await screen.findByText("Contents differ only in line separators")).toBeInTheDocument();
    expect(screen.queryByText("No differences")).toBeNull();
    expect(screen.queryByText("Contents are identical")).toBeNull();
  });

  it.each(["a\n", "a\r\n", "a\r\nb\n", ""])("recognizes identical contents %j", async (text) => {
    texts.HEAD = texts.abc123 = text;
    render(<DiffEditor input={input} />);
    expect(await screen.findByText("Contents are identical")).toBeInTheDocument();
    expect(screen.queryByText("Contents differ only in line separators")).toBeNull();
  });

  it("does not describe ignored whitespace as only line separators", async () => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ ignore: "whitespace" }));
    texts.HEAD = "a \r\n";
    texts.abc123 = "a\n";
    const mounted = render(<DiffEditor input={input} />);
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
    expect(screen.queryByText("Contents differ only in line separators")).toBeNull();
    mounted.unmount();
    localStorage.removeItem("openidea.vcs.diffOptions");
  });

  it("compares a normalized live CRLF document with a raw CRLF revision", async () => {
    texts.HEAD = "a\r\n";
    workingEol = "crLf";
    render(
      <DiffEditor
        input={diffInput({ path: "/p/a.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } })}
      />,
    );
    expect(await screen.findByText("Contents are identical")).toBeInTheDocument();
    expect(screen.queryByText("Contents differ only in line separators")).toBeNull();
  });

  it("gives the working-copy pane its document's navigation, and the revision pane none", async () => {
    const { registerEditorContribution } = await import("@/editor/api");
    const marked = EditorView.contentAttributes.of({ "data-diff-doc": "1" });
    const diffExtensions = vi.fn(() => marked);
    const off = registerEditorContribution({ id: "test.diffSide", extensions: () => [], diffExtensions });
    texts.HEAD = "a\n";
    working = "b\n";
    const mounted = render(
      <DiffEditor
        input={diffInput({
          path: "/p/a.ts",
          left: { type: "rev", rev: "HEAD" },
          right: { type: "worktree" },
          mode: "split",
        })}
      />,
    );
    try {
      await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const [left, right] = mounted.container.querySelectorAll(".cm-content");
      expect(left!.getAttribute("data-diff-doc")).toBeNull();
      expect(right!.getAttribute("data-diff-doc")).toBe("1");
      expect(diffExtensions).toHaveBeenCalledWith(expect.objectContaining({ doc: 1, path: "/p/a.ts" }));
    } finally {
      mounted.unmount();
      off();
    }
  });

  it("gives an editable diff side the editor's editing extensions, not a read-only pane", async () => {
    const { registerEditorContribution } = await import("@/editor/api");
    const marked = EditorView.contentAttributes.of({ "data-diff-edit": "1" });
    const diffEditExtensions = vi.fn(() => marked);
    const off = registerEditorContribution({ id: "test.diffEdit", extensions: () => [], diffEditExtensions });
    texts.HEAD = "a";
    working = "b";
    const mounted = render(
      <DiffEditor
        input={diffInput({
          path: "/p/a.ts",
          left: { type: "rev", rev: "HEAD" },
          right: { type: "worktree" },
          mode: "split",
        })}
      />,
    );
    try {
      await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const [left, right] = mounted.container.querySelectorAll(".cm-content");
      expect(left!.getAttribute("data-diff-edit")).toBeNull();
      expect(right!.getAttribute("data-diff-edit")).toBe("1");
      expect(diffEditExtensions).toHaveBeenCalledWith(
        expect.objectContaining({ doc: 1, path: "/p/a.ts", language: "typescript" }),
      );
    } finally {
      mounted.unmount();
      off();
    }
  });

  it("lists live templates in completion and expands them on Tab in an editable diff side", async () => {
    const { registerEditorContribution } = await import("@/editor/api");
    const { lspDoc } = await import("@/editor/lsp/lsp");
    const { completionExtension } = await import("@/editor/lsp/completion");
    const { templateEditorExtension } = await import("@/features/templates/editor");
    const offs = [
      registerEditorContribution({
        id: "test.diffLsp",
        extensions: () => [],
        diffExtensions: (ctx) => lspDoc.of(ctx),
        diffEditExtensions: () => [completionExtension()],
      }),
      registerEditorContribution({
        id: "test.diffTemplates",
        order: 90,
        extensions: () => [],
        diffEditExtensions: templateEditorExtension,
      }),
    ];
    texts.HEAD = "a";
    working = "log";
    const mounted = render(
      <DiffEditor
        input={diffInput({
          path: "/p/a.ts",
          left: { type: "rev", rev: "HEAD" },
          right: { type: "worktree" },
          mode: "split",
        })}
      />,
    );
    try {
      await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
      const right = mounted.container.querySelectorAll<HTMLElement>(".cm-editor")[1]!;
      const view = EditorView.findFromDOM(right)!;
      view.dispatch({ selection: { anchor: 3 } });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("log"));
      expect(completionStatus(view.state)).toBe("active");
      // CodeMirror ignores an accept right after the lookup opens.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe("console.log();"));
      expect(view.state.selection.main.head).toBe("console.log(".length);
    } finally {
      mounted.unmount();
      offs.forEach((off) => off());
    }
  });

  it("titles a revision with its short commit id, HEAD resolved, and the file's repository path", async () => {
    const before = useVcs.getState();
    useVcs.setState({ roots: ["/p"], heads: { "/p": { head: "main", headCommit: "81a179900123456789abcdef" } } });
    const mounted = render(
      <DiffEditor input={{ ...input, data: { ...(input.data as object), path: "/p/src/a.ts", mode: "split" } }} />,
    );
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
    expect(screen.getByTitle("81a17990 src/a.ts")).toBeInTheDocument();
    expect(screen.getByTitle("abc123 src/a.ts")).toBeInTheDocument();
    mounted.unmount();
    useVcs.setState({ roots: before.roots, heads: before.heads });
  });
  it("puts Jump to Source right after Next Difference, in the navigation group", async () => {
    render(<DiffEditor input={input} />);
    await screen.findByRole("button", { name: "Jump to Source" });
    const toolbar = screen.getByRole("toolbar", { name: "Diff" });
    const buttons = within(toolbar).getAllByRole("button");
    expect(buttons.slice(0, 3).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Previous Difference",
      "Next Difference",
      "Jump to Source",
    ]);
    expect(buttons[1]!.nextElementSibling).toBe(buttons[2]);
    expect(buttons[2]!.nextElementSibling).not.toBe(buttons[3]);
  });

  it("shows a pencil for Jump to Source", async () => {
    render(<DiffEditor input={input} />);
    const button = await screen.findByRole("button", { name: "Jump to Source" });
    expect(paths(button.querySelector("svg")!.innerHTML)).toEqual(paths(iconMarkup("edit", 14)!));
  });

  it("jumps to the working copy of a file shown at a revision", async () => {
    render(<DiffEditor input={input} />);
    await screen.findByRole("button", { name: "Jump to Source" });
    expect(probe).toHaveBeenCalledWith("/p/a.ts");
  });

  it("offers comparison options on the toolbar and editor appearance in Settings", async () => {
    render(
      <>
        <DiffEditor input={input} />
        <ContextMenuHost />
      </>,
    );
    const toolbar = screen.getByRole("toolbar", { name: "Diff" });
    const modes = within(toolbar).getByRole("button", { name: "Viewer" });
    expect(modes).toHaveTextContent("Side-by-side viewer");
    const next = within(toolbar).getByRole("button", { name: "Next Difference" });
    expect(within(toolbar).queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: "Revert Change" })).toBeNull();
    const collapse = within(toolbar).getByRole("button", { name: "Collapse Unchanged Fragments" });
    const settings = within(toolbar).getByRole("button", { name: "Settings" });
    expect(next.compareDocumentPosition(modes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modes.compareDocumentPosition(collapse) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(collapse.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Ignore whitespace" })).toHaveTextContent("Do not ignore");
    expect(within(toolbar).getByRole("button", { name: "Highlighting" })).toHaveTextContent("Highlight words");
    expect(within(toolbar).getByRole("button", { name: "Synchronize Scrolling" })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: "Help" })).toBeInTheDocument();
    fireEvent.click(settings);
    expect(await screen.findByRole("menuitemcheckbox", { name: "Show Whitespaces" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Breadcrumbs" })).toBeInTheDocument();
  });

  it("applies editor appearance toggles from Settings without rebuilding the editors", async () => {
    render(
      <>
        <DiffEditor input={input} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(2));
    const panes = [...document.querySelectorAll<HTMLElement>(".cm-editor")];
    const toggle = async (label: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: label }));
    };
    await toggle("Show Whitespaces");
    await toggle("Show Line Numbers");
    await toggle("Show Indent Guides");
    expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!)).toMatchObject({
      showWhitespaces: true,
      showLineNumbers: false,
      showIndentGuides: true,
    });
    expect([...document.querySelectorAll(".cm-editor")]).toEqual(panes);
    expect(panes.every((pane) => pane.classList.contains("cm-diffHideLineNumbers"))).toBe(true);
  });

  it("turns on aligned changes from the settings menu (off by default)", async () => {
    localStorage.clear();
    texts.HEAD = "a\nb\n";
    texts.abc123 = "a\nnew\nb\n";
    render(
      <>
        <DiffEditor input={input} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor")).toHaveLength(2));
    // Unpadded panes joined by the divider.
    await waitFor(() => expect(document.querySelector(".cm-diffDivider")).not.toBeNull());
    expect(document.querySelector(".cm-changeGutter")).toBeNull();
    expect(document.querySelector(".cm-merge-b .cm-lineNumbers .cm-diffGutter-inserted")?.textContent).toBe("2");
    // Turning synchronized scrolling off preserves the panes.
    const divider = document.querySelector(".cm-diffDivider");
    (await screen.findByRole("button", { name: "Synchronize Scrolling" })).click();
    await waitFor(() => expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).syncScroll).toBe(false));
    expect(document.querySelector(".cm-diffDivider")).toBe(divider);
    (await screen.findByRole("button", { name: "Settings" })).click();
    const item = await screen.findByRole("menuitemcheckbox", { name: "Align Changes In Side-by-Side Diff" });
    expect(item.getAttribute("aria-checked")).toBe("false");
    item.click();
    // Padded panes, the changed lines' gutters still tinted as in IDEA.
    await waitFor(() => expect(document.querySelector(".cm-diffDivider")).toBeNull());
    expect(document.querySelector(".cm-merge-b .cm-lineNumbers .cm-diffGutter-inserted")?.textContent).toBe("2");
    expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!)).toMatchObject({
      alignChanges: true,
      syncScroll: false,
    });
    localStorage.clear();
  });

  describe("soft wraps", () => {
    const wrapped = () =>
      [...document.querySelectorAll(".cm-editor .cm-content")].map((c) => c.classList.contains("cm-lineWrapping"));
    const editorSettings = (softWrap: boolean, softWrapFiles?: string) =>
      useProject.setState({
        settings: { editor: { softWrap, ...(softWrapFiles ? { general: { softWrapFiles } } : {}) } } as never,
      });

    beforeEach(() => {
      localStorage.clear();
      texts.HEAD = "a\nb\n";
      texts.abc123 = "a\nnew\nb\n";
    });

    it.each([
      { name: "the file matches Soft-wrap files", softWrap: true, files: "*.ts", mode: "split", expected: true },
      { name: "the file matches, unified viewer", softWrap: true, files: "*.ts", mode: "unified", expected: true },
      { name: "the file is not in Soft-wrap files", softWrap: true, files: undefined, mode: "split", expected: false },
      { name: "soft wraps are off in the editor", softWrap: false, files: "*.ts", mode: "split", expected: false },
    ] as const)("follows the editor's setting when $name", async ({ softWrap, files, mode, expected }) => {
      editorSettings(softWrap, files);
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode, softWrap: "follow-editor" }));
      render(<DiffEditor input={input} />);
      const panes = mode === "split" ? 2 : 1;
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(panes));
      expect(wrapped()).toEqual(Array(panes).fill(expected));
      useProject.setState({ settings: null as never });
    });

    it.each([
      { softWrap: "wrap", expected: true },
      { softWrap: "no-wrap", expected: false },
    ] as const)("honors an explicit $softWrap mode", async ({ softWrap, expected }) => {
      editorSettings(!expected, "*");
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ softWrap }));
      render(<DiffEditor input={input} />);
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(2));
      expect(wrapped()).toEqual([expected, expected]);
      useProject.setState({ settings: null as never });
    });

    it.each([
      { mode: "split", alignChanges: false },
      { mode: "split", alignChanges: true },
      { mode: "unified", alignChanges: false },
    ])("reconfigures $mode (aligned: $alignChanges) without losing selection", async ({ mode, alignChanges }) => {
      editorSettings(true, "*.ts");
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode, alignChanges }));
      const mounted = render(
        <>
          <DiffEditor input={input} />
          <ContextMenuHost />
        </>,
      );
      const count = mode === "split" ? 2 : 1;
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(count));
      const views = [...document.querySelectorAll<HTMLElement>(".cm-editor")].map((dom) =>
        EditorView.findFromDOM(dom)!,
      );
      for (const view of views) view.dispatch({ selection: { anchor: 1 } });
      expect(wrapped()).toEqual(Array(count).fill(true));
      // Follow Editor Settings remains live until an explicit mode is selected.
      editorSettings(false);
      await waitFor(() => expect(wrapped()).toEqual(Array(count).fill(false)));
      editorSettings(true, "*.ts");
      await waitFor(() => expect(wrapped()).toEqual(Array(count).fill(true)));
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Soft-Wrap" }));
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Don't Wrap" }));
      await waitFor(() => expect(wrapped()).toEqual(Array(count).fill(false)));
      expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).softWrap).toBe("no-wrap");
      editorSettings(true, "*");
      await waitFor(() => expect(wrapped()).toEqual(Array(count).fill(false)));
      for (const view of views) {
        expect(view.dom.isConnected).toBe(true);
        expect(EditorView.findFromDOM(view.dom)).toBe(view);
        expect(view.state.selection.main.head).toBe(1);
      }
      mounted.unmount();
      render(<DiffEditor input={input} />);
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(count));
      expect(wrapped()).toEqual(Array(count).fill(false));
      useProject.setState({ settings: null as never });
      localStorage.clear();
    });

    it("turns on from the settings menu and stays on", async () => {
      editorSettings(true);
      const mounted = render(
        <>
          <DiffEditor input={input} />
          <ContextMenuHost />
        </>,
      );
      await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor")).toHaveLength(2));
      expect(wrapped()).toEqual([false, false]);
      (await screen.findByRole("button", { name: "Settings" })).click();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Soft-Wrap" }));
      const item = await screen.findByRole("menuitemcheckbox", { name: "Wrap" });
      item.click();
      await waitFor(() => expect(wrapped()).toEqual([true, true]));
      expect(JSON.parse(localStorage.getItem("openidea.vcs.diffOptions")!).softWrap).toBe("wrap");
      // The next diff opens wrapped although the editor would not wrap this file.
      mounted.unmount();
      render(<DiffEditor input={input} />);
      await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor")).toHaveLength(2));
      expect(wrapped()).toEqual([true, true]);
      useProject.setState({ settings: null as never });
      localStorage.clear();
    });
  });

  it("has no Jump to Source when the file is gone from the working tree", async () => {
    probe.mockRejectedValue(new Error("no such file"));
    render(<DiffEditor input={input} />);
    await waitFor(() => expect(probe).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Jump to Source" })).toBeNull());
  });
});

it.each([null, "bottom"] as const)(
  "maximizes a diff tab and restores the %s layout without rebuilding its editor",
  async (maximized) => {
    const layout = useToolWindowLayout.getState();
    const visible = { ...layout.visible, left: "project", bottom: "git" };
    useToolWindowLayout.setState({ visible, stashed: null, maximized });
    const mounted = render(<DiffEditorTab input={input} />);
    try {
      await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor")).toHaveLength(2));
      const dom = document.querySelectorAll<HTMLElement>(".cm-mergeViewEditor .cm-editor")[1]!;
      const view = EditorView.findFromDOM(dom)!;
      view.dispatch({ selection: { anchor: 1 } });
      expect(screen.queryByRole("button", { name: "Maximize Editor" })).toBeNull();
      act(() => hideAllToolWindows());
      expect(Object.values(useToolWindowLayout.getState().visible).every((id) => id === null)).toBe(true);
      expect(screen.queryByRole("button", { name: "Restore Size" })).toBeNull();
      expect(EditorView.findFromDOM(dom)).toBe(view);
      expect(view.state.selection.main.head).toBe(1);
      act(() => hideAllToolWindows());
      expect(useToolWindowLayout.getState().visible).toEqual(visible);
      expect(useToolWindowLayout.getState().maximized).toBe(maximized);
      expect(EditorView.findFromDOM(dom)).toBe(view);
      expect(view.state.selection.main.head).toBe(1);
    } finally {
      mounted.unmount();
      useToolWindowLayout.setState(layout);
    }
  },
);

it("does not offer editor maximization in an embedded diff", async () => {
  render(<DiffEditor input={input} />);
  await screen.findByRole("button", { name: "Jump to Source" });
  expect(screen.queryByRole("button", { name: "Maximize Editor" })).toBeNull();
});

it("restores the shared layout after the diff tab is remounted", async () => {
  const layout = useToolWindowLayout.getState();
  const visible = { ...layout.visible, left: "project", bottom: "git" };
  useToolWindowLayout.setState({ visible, stashed: null, maximized: "bottom" });
  const first = render(<DiffEditorTab input={input} />);
  act(() => hideAllToolWindows());
  first.unmount();
  const second = render(<DiffEditorTab input={input} />);
  try {
    act(() => hideAllToolWindows());
    expect(useToolWindowLayout.getState()).toMatchObject({ visible, maximized: "bottom" });
  } finally {
    second.unmount();
    useToolWindowLayout.setState(layout);
  }
});

it.each([
  {
    index: 0,
    dir: 1 as const,
    button: "Next Difference",
    hint: "Press again to go to the next file",
    path: "/p/b.ts",
    reveal: "first",
  },
  {
    index: 1,
    dir: -1 as const,
    button: "Previous Difference",
    hint: "Press again to go to the previous file",
    path: "/p/a.ts",
    reveal: "last",
  },
])("moves across files after the $button boundary hint", async ({ index, dir, button, hint, path, reveal }) => {
  texts.HEAD = "same\nold\n";
  texts.abc123 = "same\nnew\n";
  const items: DiffData[] = ["/p/a.ts", "/p/b.ts"].map((path) => ({
    path,
    left: { type: "rev", rev: "HEAD" },
    right: { type: "rev", rev: "abc123" },
  }));
  render(<DiffEditor input={diffInput(withChain(items, index))} />);
  await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor")).toHaveLength(2));
  const view = EditorView.findFromDOM(document.querySelectorAll<HTMLElement>(".cm-mergeViewEditor .cm-editor")[1]!)!;
  const chunks = getChunks(view.state)!.chunks;
  const chunk = dir === 1 ? chunks[chunks.length - 1]! : chunks[0]!;
  view.dispatch({ selection: { anchor: chunk.fromB } });
  fireEvent.click(screen.getByRole("button", { name: button }));
  expect(await screen.findByText(hint)).toBeInTheDocument();
  expect(openInput).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
  expect(openInput.mock.calls[0]![0].data).toMatchObject({ path, reveal });
});

describe("Compare Previous / Next File buttons (#2492)", () => {
  const chained = (index: number) => {
    texts.HEAD = "same\nold\n";
    texts.abc123 = "same\nnew\n";
    const items: DiffData[] = ["/p/a.ts", "/p/b.ts", "/p/c.ts"].map((path) => ({
      path,
      left: { type: "rev", rev: "HEAD" },
      right: { type: "rev", rev: "abc123" },
    }));
    return diffInput(withChain(items, index));
  };
  const fileButtons = () => [
    screen.getByRole("button", { name: "Compare Previous File" }),
    screen.getByRole("button", { name: "Compare Next File" }),
  ];

  it("keeps the combined comparison action out of Settings", async () => {
    render(
      <>
        <DiffEditor input={chained(1)} onClose={vi.fn()} />
        <ContextMenuHost />
      </>,
    );
    const toolbar = screen.getByRole("toolbar", { name: "Diff" });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Settings" }));
    await screen.findByRole("menuitem", { name: "Breadcrumbs" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Show All Files in One Diff View" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Show All Files in One Diff View" })).toBeNull();
  });

  it("follows Next Difference in the toolbar and steps to the next file at once", async () => {
    render(<DiffEditor input={chained(1)} />);
    const toolbar = screen.getByRole("toolbar", { name: "Diff" });
    expect(
      within(toolbar)
        .getAllByRole("button")
        .slice(0, 5)
        .map((b) => b.getAttribute("aria-label") ?? b.textContent),
    ).toEqual([
      "Previous Difference",
      "Next Difference",
      "Compare Previous File",
      "Compare Next File",
      "Go to Changed File",
    ]);
    fireEvent.click(fileButtons()[1]!);
    await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
    expect(openInput.mock.calls[0]![0].data).toMatchObject({
      path: "/p/c.ts",
      reveal: "first",
    });
  });

  it.each([
    [0, [true, false]],
    [1, [false, false]],
    [2, [false, true]],
  ])("disables the direction without a file at index %i", (index, disabled) => {
    render(<DiffEditor input={chained(index)} />);
    expect(fileButtons().map((b) => b.hasAttribute("disabled"))).toEqual(disabled);
  });

  it("keeps the selector disabled when there is only one file", () => {
    const item = {
      path: "/p/a.ts",
      left: { type: "rev", rev: "HEAD" },
      right: { type: "rev", rev: "abc123" },
    } as const;
    render(<DiffEditor input={diffInput({ ...item, chain: [item] })} />);
    const counter = screen.getByRole("button", { name: "Go to Changed File" });
    expect(counter).toBeDisabled();
  });

  it("lists the change set's files from Go to Changed File", async () => {
    useVcs.setState({ root: "/p", roots: ["/p"] });
    render(<DiffEditor input={chained(0)} />);
    const counter = screen.getByRole("button", { name: "Go to Changed File" });
    expect(counter).toHaveAttribute("data-tooltip", "Go to Changed File (1/3 files)");
    expect(counter).toBeEnabled();
    fireEvent.click(counter);
    const popup = await screen.findByRole("dialog", { name: "Changed files" });
    const tree = within(popup).getByRole("tree", { name: "Changed files" });
    // Directly under the project's root, the shown file selected.
    expect(
      within(tree)
        .getAllByRole("treeitem")
        .map((row) => row.textContent),
    ).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(within(tree).getByRole("treeitem", { name: /a\.ts/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.doubleClick(within(tree).getByText("c.ts"));
    await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
    const shown = openInput.mock.calls[0]![0].data as DiffData;
    expect(shown).toMatchObject({ path: "/p/c.ts", reveal: "first" });
    expect(shown.chain?.map((d) => d.path)).toEqual(["/p/a.ts", "/p/b.ts", "/p/c.ts"]);
    expect(screen.queryByRole("dialog", { name: "Changed files" })).toBeNull();
  });

  it("groups the files popup like the Commit tree: Staged / Unstaged, then repository and directory", async () => {
    const status: FileStatus[] = [
      {
        path: "/p/api/src/main/Order.java",
        relPath: "src/main/Order.java",
        staged: "modified",
        unstaged: "modified",
        renamedFrom: null,
      },
      {
        path: "/p/api/src/main/dto/Req.java",
        relPath: "src/main/dto/Req.java",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
      {
        path: "/p/web/docs/README.md",
        relPath: "docs/README.md",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
    ];
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/web"], status, heads: {} });
    const roots = buildChangeTree(status, "/p", true, undefined, ["/p/api", "/p/web"], true);
    const unstaged = changeFileNodes(roots).find((n) => n.group === "unstaged" && n.label === "Order.java")!;
    render(<DiffEditor input={diffInput(changeTreeDiffData(roots, unstaged))} />);
    fireEvent.click(screen.getByRole("button", { name: "Go to Changed File" }));
    const popup = await screen.findByRole("dialog", { name: "Changed files" });
    const rows = within(within(popup).getByRole("tree", { name: "Changed files" })).getAllByRole("treeitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Staged Changes1 file",
      "api1 file",
      "src/main1 file",
      "Order.java",
      "Unstaged Changes3 files",
      "api2 files",
      "src/main2 files",
      "dto1 file",
      "Req.java",
      "Order.java",
      "web1 file",
      "docs1 file",
      "README.md",
    ]);
    // The file the diff shows is the unstaged one, not its staged twin.
    expect(rows.filter((row) => row.getAttribute("aria-selected") === "true").map((row) => row.textContent)).toEqual([
      "Order.java",
    ]);
    expect(rows.findIndex((row) => row.getAttribute("aria-selected") === "true")).toBe(9);
    fireEvent.doubleClick(within(rows[3]!).getByText("Order.java"));
    await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
    expect(openInput.mock.calls[0]![0].data).toMatchObject({
      path: "/p/api/src/main/Order.java",
      tag: { group: "staged" },
    });
  });

  it("switches the files popup's grouping from its View Options, apart from the Commit tree's", async () => {
    localStorage.removeItem("openidea.vcs.diffFilesGrouping");
    // The Commit tree's own choice, set to the opposite of what the popup ends on.
    useCommit.setState({ groupByDir: true, groupByRepo: false });
    const status: FileStatus[] = [
      { path: "/p/api/src/A.java", relPath: "src/A.java", staged: null, unstaged: "modified", renamedFrom: null },
      { path: "/p/web/docs/B.md", relPath: "docs/B.md", staged: null, unstaged: "modified", renamedFrom: null },
    ];
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/web"], status, heads: {} });
    const roots = buildChangeTree(status, "/p", false, undefined, ["/p/api", "/p/web"]);
    render(
      <>
        <DiffEditor input={diffInput(changeTreeDiffData(roots, changeFileNodes(roots)[0]!))} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to Changed File" }));
    const popup = await screen.findByRole("dialog", { name: "Changed files" });
    const rows = () =>
      within(within(popup).getByRole("tree", { name: "Changed files" }))
        .getAllByRole("treeitem")
        .map((row) => row.textContent);
    expect(rows()).toEqual(["Changes2 files", "api1 file", "src1 file", "A.java", "web1 file", "docs1 file", "B.md"]);
    const toggle = async (label: string) => {
      fireEvent.click(within(popup).getByRole("button", { name: "View Options" }));
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: label }));
    };
    await toggle("Directory");
    await waitFor(() => expect(rows()).toEqual(["Changes2 files", "api1 file", "A.javasrc", "web1 file", "B.mddocs"]));
    await toggle("Repository");
    await waitFor(() => expect(rows()).toEqual(["Changes2 files", "A.javaapi/src", "B.mdweb/docs"]));
    expect(useCommit.getState()).toMatchObject({ groupByDir: true, groupByRepo: false });
  });

  it("lists files outside the project from the folder they share, without repository rows", async () => {
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/web"], status: [], heads: {} });
    const side = (path: string) => ({ type: "text" as const, text: "", label: path });
    const chain: DiffData[] = ["/tmp/cmp/a/x.txt", "/tmp/cmp/b/y.txt"].map((path) => ({
      path,
      left: side(path),
      right: side(path),
    }));
    const { roots } = chainTree(chain, "/p", { byDir: true, byRepo: true, byModule: false }, ["/p/api", "/p/web"]);
    const labels: string[] = [];
    const walk = (nodes: readonly { label: string; children?: unknown[] }[]) => {
      for (const n of nodes) {
        labels.push(n.label);
        walk((n.children ?? []) as never);
      }
    };
    walk(roots);
    expect(labels).toEqual(["a", "x.txt", "b", "y.txt"]);
  });

  it("has no repository rows when a file in the project is outside every repository", () => {
    const side = (path: string) => ({ type: "text" as const, text: "", label: path });
    const chain: DiffData[] = ["/p/api/src/x.ts", "/p/notes/y.txt"].map((path) => ({
      path,
      left: side(path),
      right: side(path),
    }));
    const { roots } = chainTree(chain, "/p", { byDir: true, byRepo: true, byModule: false }, ["/p/api", "/p/web"]);
    expect(roots.map((n) => n.label)).toEqual(["api/src", "notes"]);
  });

  it("has no file buttons for a single diff", () => {
    render(<DiffEditor input={input} />);
    expect(screen.queryByRole("button", { name: "Compare Next File" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Compare Previous File" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Go to Changed File" })).toBeNull();
  });
});

it.each([
  ["Previous", "/p/a.ts", "last"],
  ["Next", "/p/c.ts", "first"],
])("navigates to the %s file from a one-sided deletion", async (direction, path, reveal) => {
  texts.HEAD = "same\nold\n";
  texts.abc123 = "same\nnew\n";
  const items: DiffData[] = ["/p/a.ts", "/p/deleted.ts", "/p/c.ts"].map((path, index) => ({
    path,
    left: { type: "rev", rev: "HEAD" },
    right: index === 1 ? { type: "text", text: "", label: "(deleted)", absent: true } : { type: "rev", rev: "abc123" },
  }));
  const { container } = render(<DiffEditor input={diffInput(withChain(items, 1))} />);
  await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(1));

  const fileButton = screen.getByRole("button", { name: `Compare ${direction} File` });
  expect(fileButton).toBeEnabled();
  fireEvent.click(fileButton);
  await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
  expect(openInput.mock.calls[0]![0].data).toMatchObject({ path, reveal });

  const differenceButton = screen.getByRole("button", { name: `${direction} Difference` });
  fireEvent.click(differenceButton);
  expect(await screen.findByText(`Press again to go to the ${direction.toLowerCase()} file`)).toBeInTheDocument();
  expect(openInput).toHaveBeenCalledOnce();
  fireEvent.click(differenceButton);
  await waitFor(() => expect(openInput).toHaveBeenCalledTimes(2));
  expect(openInput.mock.calls[1]![0].data).toMatchObject({ path, reveal });
});

const doc = (s: string) => Text.of(s.split("\n"));

describe("mapLine", () => {
  const from = doc("a\nb\nc\nd\ne\nf\ng\n");
  const to = doc("a\nX\nY\nb\nc\ne\nF1\nF2\ng\n");
  const map = (line: number) => mapLine(Chunk.build(from, to), line, from, to);

  it("shifts lines past an insertion and keeps lines before it", () => {
    expect(map(0)).toBe(0);
    expect(map(1)).toBe(3);
    expect(map(2)).toBe(4);
  });

  it("lands on the line after a removed block", () => {
    expect(map(3)).toBe(5);
    expect(map(4)).toBe(5);
  });

  it("keeps the offset inside a changed block and shifts past it", () => {
    expect(map(5)).toBe(6);
    expect(map(6)).toBe(8);
  });
});

describe("Jump to Source of a revision diff", () => {
  /** Parent, commit and working copy each add a line above the previous. */
  const setUp = () => {
    texts.HEAD = "a\nb\nc\nd\n";
    texts.abc123 = "a\nX\nY\nb\nc\nd\n";
    working = "new\na\nX\nY\nb\nc\nd\n";
  };
  const pane = async (index: number) => {
    await waitFor(() => expect(document.querySelectorAll(".cm-mergeViewEditor .cm-editor").length).toBe(2));
    return EditorView.findFromDOM(document.querySelectorAll<HTMLElement>(".cm-mergeViewEditor .cm-editor")[index]!)!;
  };
  const jumpFrom = async (index: number, line: number) => {
    const v = await pane(index);
    v.dispatch({ selection: { anchor: v.state.doc.line(line + 1).from + 1 } });
    v.contentDOM.dispatchEvent(new FocusEvent("focus"));
    (await screen.findByRole("button", { name: "Jump to Source" })).click();
    await waitFor(() => expect(openFile).toHaveBeenCalled());
    return openFile.mock.calls[0];
  };

  it("maps a line of the commit to the working copy", async () => {
    setUp();
    render(<DiffEditor input={input} />);
    expect(await jumpFrom(1, 2)).toEqual(["/p/a.ts", { selection: { line: 3, col: 1 }, focus: true }]);
  });

  it("maps a line of the parent through the diff to the working copy", async () => {
    setUp();
    render(<DiffEditor input={input} />);
    expect(await jumpFrom(0, 2)).toEqual(["/p/a.ts", { selection: { line: 5, col: 1 }, focus: true }]);
  });

  // The working copy dropped `id` and gained `price`. A character diff would pair the methods by position.
  it.each([
    { from: "a method still in the file", line: 3, to: { line: 0, col: 1 } },
    { from: "a repeated line of the removed method", line: 1, to: { line: 0, col: 0 } },
  ])("maps by whole lines from $from", async ({ line, to }) => {
    const method = (name: string) => `  Query ${name}() {\n    return this;\n  }\n`;
    texts.HEAD = method("id");
    texts.abc123 = method("id") + method("stock");
    working = method("stock") + method("price");
    render(<DiffEditor input={input} />);
    expect(await jumpFrom(1, line)).toEqual(["/p/a.ts", { selection: to, focus: true }]);
  });

  it.each(["alpha\nbeta\n", "alpha\nbeta\ngamma", "alpha\nbeta\nxyz\nbeta"])(
    "stays on the last line when the working copy continues after it: %j",
    async (text) => {
      texts.HEAD = "alpha";
      texts.abc123 = "alpha\nbeta";
      working = text;
      render(<DiffEditor input={input} />);
      expect(await jumpFrom(1, 1)).toEqual(["/p/a.ts", { selection: { line: 1, col: 1 }, focus: true }]);
    },
  );

  it.each([{ key: "ArrowDown", metaKey: true }, { key: "F4" }])(
    "jumps with $key when the working copy is found after the pane gains focus",
    async (stroke) => {
      setUp();
      let finishProbe!: (result: unknown) => void;
      probe.mockReturnValue(new Promise((resolve) => (finishProbe = resolve)));
      const keymap = useKeymap.getState();
      applyKeymapSettings("intellij-macos", {});
      const unregister = registerCompareActions();
      const uninstall = installKeyboardDispatcher(window);
      const mounted = render(<DiffEditor input={input} />);
      try {
        const view = await pane(1);
        view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 1 } });
        view.focus();
        expect(view.contentDOM).toBe(document.activeElement);
        expect(screen.queryByRole("button", { name: "Jump to Source" })).toBeNull();

        finishProbe({ status: "ok", data: { size: working.length, binary: false, tooLarge: false } });
        await screen.findByRole("button", { name: "Jump to Source" });
        expect(view.contentDOM).toBe(document.activeElement);
        fireEvent.keyDown(view.contentDOM, { ...stroke, code: stroke.key });
        await waitFor(() =>
          expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/a.ts", { selection: { line: 3, col: 1 }, focus: true }),
        );
      } finally {
        mounted.unmount();
        setContext("diffEditorFocus", false);
        uninstall();
        unregister();
        useKeymap.setState(keymap);
      }
    },
  );

  it("jumps on ⌘↓ in the IntelliJ macOS keymap only while a diff pane has focus", async () => {
    setUp();
    const keymap = useKeymap.getState();
    applyKeymapSettings("intellij-macos", {});
    const unregister = registerCompareActions();
    const uninstall = installKeyboardDispatcher(window);
    const cmdDown = (target: EventTarget) => {
      const e = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        code: "ArrowDown",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(e);
      return e;
    };
    try {
      render(<DiffEditor input={input} />);
      const v = await pane(1);
      v.dispatch({ selection: { anchor: v.state.doc.line(3).from + 1 } });
      v.contentDOM.dispatchEvent(new FocusEvent("focus"));
      v.contentDOM.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(cmdDown(v.contentDOM).defaultPrevented).toBe(true);
      await waitFor(() => expect(openFile).toHaveBeenCalled());
      expect(openFile.mock.calls[0]).toEqual(["/p/a.ts", { selection: { line: 3, col: 1 }, focus: true }]);

      setContext("diffEditorFocus", false);
      const plain = document.body.appendChild(document.createElement("div"));
      expect(cmdDown(plain).defaultPrevented).toBe(false);
      plain.remove();
    } finally {
      uninstall();
      unregister();
      useKeymap.setState(keymap);
    }
  });
});

describe("Unified Revert", () => {
  it.each([
    ["a\nb", "a"],
    ["same", "same\n"],
    ["same\n", "same"],
    ["", "added"],
    ["deleted", ""],
  ])("chunk control restores %j from %j", async (original, changed) => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "unified", collapse: false }));
    texts.HEAD = original;
    working = changed;
    const mounted = render(
      <DiffEditor
        input={
          {
            ...input,
            data: {
              path: "/p/a.ts",
              left: { type: "rev", rev: "HEAD" },
              right: { type: "worktree" },
            },
          } as EditorInput
        }
      />,
    );
    try {
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(1));
      const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
      fireEvent.click(await screen.findByRole("button", { name: /^Revert$/ }));
      await waitFor(() => expect(view.state.doc.toString()).toBe(original));
    } finally {
      mounted.unmount();
      localStorage.clear();
    }
  });
});

it.each([true, false])("reverts a deletion from the split diff's left gutter (aligned: %s)", async (alignChanges) => {
  const { status, byPath } = useVcs.getState();
  const changed: FileStatus = {
    path: "/p/a.ts",
    relPath: "a.ts",
    staged: null,
    unstaged: "modified",
    renamedFrom: null,
  };
  useVcs.setState({
    status: [changed],
    byPath: new Map([[changed.path, changed]]),
  });
  localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", alignChanges, collapse: false }));
  const middle = "same 1\nsame 2\nsame 3\nsame 4\n";
  diffHunks.mockResolvedValue([
    { kind: "deleted", oldStart: 1, oldLines: 1, oldText: "removed\n", start: 1, lines: 0 },
    { kind: "modified", oldStart: 6, oldLines: 1, oldText: "old ending\n", start: 5, lines: 1 },
  ]);
  texts.HEAD = `start\nremoved\n${middle}old ending\n`;
  working = `start\n${middle}new ending\n`;
  const mounted = render(
    <DiffEditor
      input={diffInput({ path: "/p/a.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } })}
    />,
  );
  try {
    await waitFor(() => expect(mounted.container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const [left, right] = mounted.container.querySelectorAll<HTMLElement>(".cm-editor");
    expect((await within(right!).findAllByRole("checkbox")).length).toBeGreaterThan(0);
    const [first] = await within(left!).findAllByRole("button", { name: "Revert Change" });
    // Nothing covers the bands between the panes.
    expect(mounted.container.querySelector(".cm-diffDivider button")).toBeNull();
    fireEvent.click(first!);
    await waitFor(() =>
      expect(EditorView.findFromDOM(right!)!.state.doc.toString()).toBe(`start\nremoved\n${middle}new ending\n`),
    );
  } finally {
    mounted.unmount();
    useVcs.setState({ status, byPath });
    localStorage.removeItem("openidea.vcs.diffOptions");
  }
});

describe("Diff navigation caret", () => {
  // @codemirror/view hides `.cm-cursor` unless its editor carries `.cm-focused`, and that class
  // follows `view.hasFocus`, false while the document itself is unfocused. jsdom reports a
  // focused document only when told to, so the caret these tests are about is asserted the same way.
  let documentFocused: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    localStorage.clear();
    documentFocused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    documentFocused.mockRestore();
    localStorage.clear();
  });

  /** One change on line 2 of the right (or only) pane. */
  const reveal = async (mode: "split" | "unified") => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode }));
    texts.HEAD = "a\nb\nc\n";
    texts.abc123 = "a\nB\nc\n";
    const mounted = render(<DiffEditor input={input} />);
    const panes = mode === "split" ? 2 : 1;
    await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(panes));
    const view = () => EditorView.findFromDOM([...document.querySelectorAll<HTMLElement>(".cm-editor")][panes - 1]!)!;
    return { mounted, view };
  };

  it.each([
    ["Next Difference", "split", false],
    ["Previous Difference", "split", true],
    ["Next Difference", "unified", false],
    ["Previous Difference", "unified", true],
  ] as const)("keeps the caret visible for %s in the %s viewer", async (label, mode, fromEnd) => {
    const { mounted, view } = await reveal(mode);
    try {
      const button = await screen.findByRole("button", { name: label });
      // The diff opens at its only difference: start before or after it.
      view().dispatch({ selection: { anchor: fromEnd ? view().state.doc.length : 0 } });
      // A click leaves focus on the button, outside the panes.
      button.focus();
      expect(view().hasFocus).toBe(false);
      fireEvent.click(button);
      expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(2);
      expect(view().hasFocus).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it.each(["split", "unified"] as const)("opens the %s viewer at the first difference (#6427)", async (mode) => {
    const { mounted, view } = await reveal(mode);
    try {
      await waitFor(() => expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(2));
    } finally {
      mounted.unmount();
    }
  });

  it.each(["split", "unified"] as const)("leaves the scrolling to the smooth scroll in the %s viewer", async (mode) => {
    const { mounted, view } = await reveal(mode);
    try {
      view().dispatch({ selection: { anchor: 0 } });
      // A scrollIntoView in the same update sets scrollTop at once and cuts the animation off.
      let instant = false;
      view().dispatch({
        effects: StateEffect.appendConfig.of(
          EditorView.updateListener.of((u) => {
            if (u.transactions.some((tr) => tr.scrollIntoView || tr.effects.length)) instant = true;
          }),
        ),
      });
      instant = false;
      fireEvent.click(await screen.findByRole("button", { name: "Next Difference" }));
      expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(2);
      expect(instant).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("keeps the caret visible when F7 runs while focus is outside the panes", async () => {
    const keymap = useKeymap.getState();
    applyKeymapSettings("intellij-macos", {});
    const unregister = registerCompareActions();
    const uninstall = installKeyboardDispatcher(window);
    const { mounted, view } = await reveal("split");
    try {
      const next = await screen.findByRole("button", { name: "Next Difference" });
      view().dispatch({ selection: { anchor: 0 } });
      next.focus();
      expect(view().hasFocus).toBe(false);
      next.dispatchEvent(new KeyboardEvent("keydown", { key: "F7", code: "F7", bubbles: true, cancelable: true }));
      await waitFor(() => expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(2));
      expect(view().hasFocus).toBe(true);
    } finally {
      mounted.unmount();
      uninstall();
      unregister();
      useKeymap.setState(keymap);
    }
  });

  it("runs the first F7 in the real diff editor when its host receives the window's initial focus", async () => {
    const keymap = useKeymap.getState();
    applyKeymapSettings("intellij-macos", {});
    const unregister = registerCompareActions();
    const uninstall = installKeyboardDispatcher(window);
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split" }));
    texts.HEAD = "a\nb\nc\n";
    texts.abc123 = "a\nB\nc\n";
    const mounted = render(
      <div data-editor-focus="" tabIndex={-1}>
        <DiffEditor input={input} />
      </div>,
    );
    try {
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(2));
      const view = () => EditorView.findFromDOM([...document.querySelectorAll<HTMLElement>(".cm-editor")][1]!)!;
      const host = document.querySelector<HTMLElement>("[data-editor-focus]")!;
      host.focus();
      await waitFor(() => expect(view().hasFocus).toBe(true));
      view().dispatch({ selection: { anchor: 0 } });
      fireEvent.keyDown(view().contentDOM, { key: "F7", code: "F7" });
      await waitFor(() => expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(2));
    } finally {
      mounted.unmount();
      uninstall();
      unregister();
      useKeymap.setState(keymap);
    }
  });

  it("hides Jump to Source and ignores F4 for a folder property diff", async () => {
    const keymap = useKeymap.getState();
    applyKeymapSettings("intellij-macos", {});
    const unregister = registerCompareActions();
    const uninstall = installKeyboardDispatcher(window);
    probe.mockResolvedValue({ status: "error", error: { kind: "invalid", message: "/p/EJSH is a directory" } });
    const folderDiff = {
      kind: "diff",
      key: "diff:folder",
      data: {
        path: "/p/EJSH",
        left: { type: "rev", rev: "HEAD" },
        right: { type: "worktree" },
      },
    } as unknown as EditorInput;
    const mounted = render(<DiffEditor input={folderDiff} />);
    try {
      await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(2));
      expect(screen.queryByRole("button", { name: /Jump to Source/ })).toBeNull();
      const right = document.querySelectorAll<HTMLElement>(".cm-content")[1]!;
      right.focus();
      fireEvent.keyDown(right, { key: "F4", code: "F4" });
      await waitFor(() => expect(probe).toHaveBeenCalledWith("/p/EJSH"));
      expect(openFile).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      uninstall();
      unregister();
      useKeymap.setState(keymap);
    }
  });
});

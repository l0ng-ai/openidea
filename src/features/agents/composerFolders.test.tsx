import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { clearClipboardHistory, clipboardHistory, recordClipboard } from "@/editor/core/clipboardHistory";
import { PasteHistoryDialogHost, registerPasteHistoryActions } from "@/editor/core/view/PasteHistoryDialog";
import { copySourceOf, noteCopySource } from "@/platform/clipboardSource";
import { EditorView } from "@codemirror/view";
import { trackEditorCopies } from "./references";
import userEvent from "@testing-library/user-event";
import { caretOf, setCaret, textOf, typeChars, typeIn } from "./composerTesting";
import chipStyles from "./ReferenceChip.module.css";
import { CHANGES_DRAG, FILES_DRAG, dragSession, useContextMenuStore } from "@/ui";
import { LanguagePopupHost } from "@/workbench/LanguagePopup";
import { EDITOR_TAB_MIME, provideEditorService, type EditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { installImeKeyGuard } from "@/platform/ime";

const findFiles = vi.fn();
const findDirs = vi.fn();
const pathCompletions = vi.fn();
const fsProbe = vi.fn();
const fsEntryKind = vi.fn();
const findSymbols = vi.fn();
const vcsRemotes = vi.fn();
const openExternalUrl = vi.fn();
const agentPrompt = vi.fn((..._args: unknown[]) => Promise.resolve({ status: "ok", data: null }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: vi.fn(() => false),
    commands: {
      ...real.commands,
      findFiles: (query: string, limit: number) => findFiles(query, limit),
      findDirs: (query: string, limit: number) => findDirs(query, limit),
      pathCompletions: (base: string, typed: string) => pathCompletions(base, typed),
      fsProbe: (path: string) => fsProbe(path),
      fsEntryKind: (path: string) => fsEntryKind(path),
      findSymbols: (query: string, filter: string, limit: number) => findSymbols(query, filter, limit),
      agentPrompt: (...args: unknown[]) => agentPrompt(...args),
      vcsRemotes: (repo: string | null) => vcsRemotes(repo),
    },
  };
});
vi.mock("@/platform/openUrl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/openUrl")>()),
  openExternalUrl: (url: string) => openExternalUrl(url),
}));

import { Composer } from "./Composer";
import { ReferencedText } from "./ReferenceChip";
import { notifications, provideNotificationService, registerAgentContextSource } from "@/workbench/contributions";
import type { AgentContext } from "@/workbench/contributions";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { composerDraft, flushComposerDrafts, loadSavedComposerDrafts, sendMessage, updateComposer } from "./store";
import { emptyDraft, toPrompt } from "./composerModel";

const ID = "folders-test";
const ok = <T,>(data: T) => Promise.resolve({ status: "ok", data });

function renderComposer(root = "/p") {
  render(
    <Composer
      id={ID}
      placeholder="Ask"
      root={root}
      projectRoot="/p"
      commands={[]}
      history={[]}
      config={[]}
      onSubmit={() => {}}
    />,
  );
  return screen.getByRole("textbox", { name: "Message" });
}

beforeEach(() => {
  updateComposer(ID, emptyDraft());
  const match = (path: string, relPath: string, score: number) => ({
    path,
    relPath,
    score,
    indices: [],
  });
  findFiles.mockReset().mockReturnValue(ok([match("/p/src/agents.ts", "src/agents.ts", 40)]));
  findDirs.mockReset().mockReturnValue(ok([match("/p/src/agents", "src/agents/", 90)]));
  pathCompletions.mockReset().mockReturnValue(ok([{ name: "lib", dir: true }]));
  fsEntryKind
    .mockReset()
    .mockImplementation((path: string) =>
      path.startsWith("/p/")
        ? ok(path.endsWith(".ts") ? "file" : "dir")
        : Promise.resolve({ status: "error", error: { kind: "notFound", message: "" } }),
    );
  vcsRemotes.mockReset().mockReturnValue(ok([{ name: "origin", url: "git@github.com:o/r.git" }]));
  openExternalUrl.mockReset();
  fsProbe.mockReset().mockReturnValue(
    Promise.resolve({
      status: "error",
      error: { kind: "notFound", message: "" },
    }),
  );
});

// Menu paste must take the same path conversion as a keyboard paste.
it("pastes a project path from the context menu", async () => {
  const box = renderComposer();
  vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: vi.fn().mockResolvedValue("/p/src/a.ts:3-5") } });
  try {
    fireEvent.contextMenu(box);
    const item = useContextMenuStore
      .getState()
      .menu?.items.find((entry) => "label" in entry && entry.label === "Paste");
    expect(item && "run" in item && item.run).toBeTruthy();
    await act(async () => {
      if (item && "run" in item) item.run?.();
    });
    expect(textOf(box)).toContain("@src/a.ts:3-5");
  } finally {
    vi.unstubAllGlobals();
    useContextMenuStore.setState({ menu: null });
  }
});

describe("Composer dropped paths", () => {
  function drop(box: HTMLElement, payload: string) {
    const restore = document.elementFromPoint;
    document.elementFromPoint = () => box;
    try {
      act(() => {
        const drag = dragSession({ type: FILES_DRAG, payload });
        expect(drag.drop(0, 0)).toBe(true);
      });
    } finally {
      document.elementFromPoint = restore;
    }
  }

  it("references files and folders dragged from the Project view", () => {
    const box = renderComposer();
    const restore = document.elementFromPoint;
    document.elementFromPoint = () => box;
    try {
      act(() => {
        // Folders carry a trailing slash, as the Project view marks them.
        const drag = dragSession({
          type: FILES_DRAG,
          payload: "/p/src/a.ts\n/p/src/dir/",
        });
        expect(drag.drop(0, 0)).toBe(true);
      });
    } finally {
      document.elementFromPoint = restore;
    }
    expect(composerDraft(ID).files).toEqual([
      { path: "/p/src/a.ts", rel: "src/a.ts" },
      { path: "/p/src/dir", rel: "src/dir/" },
    ]);
    expect(textOf(box)).toBe("@src/a.ts @src/dir/ ");
  });

  it("references the files dragged from the Commit tool window's Changes tree", () => {
    const box = renderComposer();
    const restore = document.elementFromPoint;
    document.elementFromPoint = () => box;
    try {
      act(() => {
        const drag = dragSession({ type: CHANGES_DRAG, payload: "/p/docs/a.md\n/p/docs/b.md\n" });
        expect(drag.move(0, 0)).toBe(true);
        expect(drag.drop(0, 0)).toBe(true);
      });
    } finally {
      document.elementFromPoint = restore;
    }
    expect(composerDraft(ID).files).toEqual([
      { path: "/p/docs/a.md", rel: "docs/a.md" },
      { path: "/p/docs/b.md", rel: "docs/b.md" },
    ]);
    expect(textOf(box)).toBe("@docs/a.md @docs/b.md ");
  });

  it("references the file of an editor tab dragged onto it and ignores other tabs", () => {
    provideEditorService({
      tabInput: (_pane: string, tab: string) =>
        tab === "file"
          ? { kind: "file", key: "/p/src/a.ts", path: "/p/src/a.ts" }
          : { kind: "agentSession", key: "agent:one", data: { task: "one" } },
    } as unknown as EditorService);
    const box = renderComposer();
    const restore = document.elementFromPoint;
    document.elementFromPoint = () => box;
    try {
      act(() => {
        const other = dragSession({
          type: EDITOR_TAB_MIME,
          payload: JSON.stringify({ paneId: "p", tabId: "session" }),
        });
        expect(other.drop(0, 0)).toBe(false);
        const file = dragSession({ type: EDITOR_TAB_MIME, payload: JSON.stringify({ paneId: "p", tabId: "file" }) });
        expect(file.drop(0, 0)).toBe(true);
      });
    } finally {
      document.elementFromPoint = restore;
    }
    expect(textOf(box)).toBe("@src/a.ts ");
  });

  it("deduplicates live references and allows a deleted reference to be dropped again", () => {
    const box = renderComposer();
    drop(box, "/p/src/a.ts\n/p/src/a.ts\n/p/src/dir/");
    drop(box, "/p/src/a.ts\n/p/src/dir/");
    expect(textOf(box)).toBe("@src/a.ts @src/dir/ ");
    typeIn(box, "@src/dir/ ");
    drop(box, "/p/src/a.ts");
    expect(textOf(box)).toBe("@src/dir/ @src/a.ts ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/dir", "/p/src/a.ts"]);
  });

  it("maps project files and folders into the task worktree and attaches external files", () => {
    const box = renderComposer("/worktree");
    drop(box, "/p/src/a.ts\n/p/src/dir/\n/external/a.ts\n/p-other/a.ts\n/p/../external/b.ts\nrelative.ts");
    expect(textOf(box)).toBe("@src/a.ts @src/dir/ ");
    expect(toPrompt(composerDraft(ID)).files).toEqual([
      "/worktree/src/a.ts",
      "/worktree/src/dir",
      "/external/a.ts",
      "/p-other/a.ts",
      "/p/../external/b.ts",
    ]);
  });

  it("lets a dropped external file be referenced by its absolute @ path", () => {
    const box = renderComposer();
    drop(box, "/external/a.ts");
    typeIn(box, "@/external/a.ts explain");
    const chip = document.querySelector<HTMLElement>("[data-ref-path]");
    expect(chip?.dataset.refPath).toBe("/external/a.ts");
    expect(chip).toHaveTextContent("a.ts");
    expect(toPrompt(composerDraft(ID))).toEqual({
      text: "@/external/a.ts explain",
      files: ["/external/a.ts"],
      images: [],
    });
  });

  it("offers dropped external files in @ completion and inserts an absolute mention", async () => {
    const box = renderComposer();
    drop(box, "/external/a.ts");
    typeChars(box, "@");
    const option = await screen.findByRole("option", { name: /a\.ts/ });
    expect(option).toHaveTextContent("a.ts");
    expect(option).toHaveTextContent("/external");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("@/external/a.ts ");
    expect(composerDraft(ID).files).toEqual([{ path: "/external/a.ts", rel: "a.ts", attached: true }]);
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/external/a.ts"]);
  });

  it("does not reference an external path through @ unless it was attached", () => {
    const box = renderComposer();
    typeIn(box, "@/secret/a.ts");
    expect(document.querySelector("[data-ref-path]")).toBeNull();
    expect(toPrompt(composerDraft(ID)).files).toEqual([]);
  });

  describe("in a workspace", () => {
    beforeEach(() => {
      useProject.setState({ project: { root: "/ws", workspace: { projects: ["/p", "/front"] } } as never });
      return () => useProject.setState({ project: null });
    });

    it("references the files and folders of another project by its name", () => {
      const box = renderComposer("/worktree");
      drop(box, "/front/src/App.vue\n/front/src/views/\n/p/src/a.ts");
      expect(textOf(box)).toBe("@front/src/App.vue @front/src/views/ @src/a.ts ");
      expect(toPrompt(composerDraft(ID)).files).toEqual([
        "/front/src/App.vue",
        "/front/src/views",
        "/worktree/src/a.ts",
      ]);
    });

    it("says why a folder outside the projects is not added", () => {
      const notify = vi.fn();
      provideNotificationService({ notify } as never);
      const box = renderComposer();
      drop(box, "/external/lib/\n/front/b.ts");
      expect(textOf(box)).toBe("@front/b.ts ");
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Only files of this window's projects can be referenced" }),
      );
    });

    it("completes the files of every project, named relative to the task or by project", async () => {
      findFiles.mockReturnValue(
        ok([
          { path: "/p/src/agents.ts", relPath: "p/src/agents.ts", score: 40, indices: [2, 3] },
          { path: "/front/src/App.vue", relPath: "front/src/App.vue", score: 30, indices: [6] },
        ]),
      );
      findDirs.mockReturnValue(ok([]));
      const box = renderComposer("/worktree");
      typeIn(box, "@a");
      const list = await screen.findByRole("listbox");
      await within(list).findByText("front/src");
      expect(within(list).getByText("src")).toBeTruthy();
      await userEvent.keyboard("{ArrowDown}{Enter}");
      expect(textOf(box)).toBe("@front/src/App.vue ");
      expect(toPrompt(composerDraft(ID)).files).toEqual(["/front/src/App.vue"]);
    });
  });
});

describe("Composer @ folders", () => {
  it("lists the root for a bare @ when the index has no results", async () => {
    findFiles.mockReturnValue(ok([]));
    findDirs.mockReturnValue(ok([]));
    const box = renderComposer();
    typeChars(box, "@");
    expect(await screen.findByRole("option")).toHaveTextContent("lib/");
    expect(pathCompletions).toHaveBeenCalledWith("/p/_", "");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("@lib/ ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/lib"]);
  });

  it("lists index folders among files and references one on Enter", async () => {
    const box = renderComposer();
    typeChars(box, "see @agen");
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["agents/src", "agents.tssrc"]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("see @src/agents/ ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/agents"]);
  });

  it("highlights the matched characters of a file name", async () => {
    findFiles.mockReturnValue(
      ok([
        {
          path: "/p/src/agents.ts",
          relPath: "src/agents.ts",
          score: 40,
          indices: [4, 5, 6],
        },
      ]),
    );
    findDirs.mockReturnValue(ok([]));
    const box = renderComposer();
    typeChars(box, "@age");
    const option = await screen.findByRole("option");
    expect([...option.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["age"]);
  });

  it.each([
    ["the file name", "docs/𠮷readme.ts"],
    ["the folder", "🚀docs/readme.ts"],
  ])("highlights by UTF-16 index when %s has an astral character", async (_, relPath) => {
    findFiles.mockReturnValue(ok([{ path: `/p/${relPath}`, relPath, score: 40, indices: [7, 8, 9, 10, 11, 12] }]));
    findDirs.mockReturnValue(ok([]));
    const box = renderComposer();
    typeChars(box, "@readme");
    const option = await screen.findByRole("option");
    expect([...option.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["readme"]);
  });

  it("keeps completing inside a folder on Tab, which drops the folder once a file is picked", async () => {
    const box = renderComposer();
    typeChars(box, "@agen");
    await screen.findAllByRole("option");
    fireEvent.keyDown(box, { key: "Tab" });
    expect(textOf(box)).toBe("@src/agents/");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/agents"]);
    typeChars(box, "x.ts ");
    expect(toPrompt(composerDraft(ID)).files).toEqual([]);
  });

  it("references a folder of a typed path", async () => {
    const box = renderComposer();
    typeChars(box, "@./");
    await screen.findByRole("option");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("@./lib/ ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/lib"]);
  });
});

describe("Composer reference chips", () => {
  const chips = () => [...document.querySelectorAll<HTMLElement>("[data-ref-path]")];

  it("shows a referenced file as a chip with its name and lines, and leaves the text as written", () => {
    const box = renderComposer();
    act(() => updateComposer(ID, { files: [{ path: "/p/src/a.ts", rel: "src/a.ts" }] }));
    typeIn(box, "see @src/a.ts:10-20 and @other.ts ");
    expect(chips().map((c) => [c.dataset.refPath, c.textContent])).toEqual([["/p/src/a.ts", "a.ts10–20"]]);
    expect(chips()[0]).toHaveAccessibleName("File reference a.ts, lines 10–20");
    // Not referenced: marked as typed.
    expect(screen.getByText("@other.ts")).toHaveClass(chipStyles.pending!);
    expect(textOf(box)).toBe("see @src/a.ts:10-20 and @other.ts ");
  });

  it("selects whole reference and link chips and clears the selected state when the caret collapses", () => {
    const box = renderComposer();
    act(() => updateComposer(ID, { files: [{ path: "/p/src/a.ts", rel: "src/a.ts" }] }));
    const text = "@src/a.ts https://github.com/o/r/pull/7 text";
    typeIn(box, text);
    const link = box.querySelector("[data-link-url]")!;
    expect(chips()[0]).not.toHaveClass(chipStyles.selected!);
    expect(link).not.toHaveClass(chipStyles.selected!);

    setCaret(box, 0, text.length);
    expect(chips()[0]).toHaveClass(chipStyles.selected!);
    expect(link).toHaveClass(chipStyles.selected!);
    setCaret(box, "@src/a.ts".length, 0);
    expect(chips()[0]).toHaveClass(chipStyles.selected!);
    expect(link).not.toHaveClass(chipStyles.selected!);
    setCaret(box, text.length);
    expect(chips()[0]).not.toHaveClass(chipStyles.selected!);
    expect(link).not.toHaveClass(chipStyles.selected!);
    expect(textOf(box)).toBe(text);
  });

  it("turns a chip back into its text on Backspace, and folds it again when the caret leaves", async () => {
    const box = renderComposer();
    typeChars(box, "see @agen");
    await screen.findAllByRole("option");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("see @src/agents/ ");
    expect(chips()).toHaveLength(1);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("see @src/agents/");
    expect(chips()).toHaveLength(1);
    // Right after the chip: it opens as text, and the completion offers it again.
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("see @src/agents/");
    expect(chips()).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("see @src/agents");
    expect(chips()).toHaveLength(0);
    typeChars(box, "/");
    setCaret(box, 0);
    expect(chips()).toHaveLength(1);
  });

  it("moves over and deletes a chip as one piece", () => {
    const box = renderComposer();
    act(() => updateComposer(ID, { files: [{ path: "/p/src/a.ts", rel: "src/a.ts" }] }));
    typeIn(box, "see @src/a.ts next", 4);
    fireEvent.keyDown(box, { key: "Delete" });
    expect(textOf(box)).toBe("see  next");
  });

  it("deletes a reference that names no file character by character", () => {
    const box = renderComposer();
    typeIn(box, "see @src/a.ts next", 13);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("see @src/a.t next");
    expect(caretOf(box)).toBe(12);
  });
});

describe("Composer quotes", () => {
  it("draws quote lines as a block without their marker", () => {
    const box = renderComposer();
    typeIn(box, "> first\n> second\n\nreply");
    const lines = [...box.querySelectorAll(".cm-line")];
    expect(lines.map((l) => l.textContent)).toEqual(["first", "second", "", "reply"]);
    expect(lines.map((l) => l.classList.contains(chipStyles.quoteLine!))).toEqual([true, true, false, false]);
    expect(textOf(box)).toBe("> first\n> second\n\nreply");
  });
});

describe("Composer editing", () => {
  it("offers no completion while the input method composes", () => {
    const box = renderComposer();
    fireEvent.compositionStart(box);
    typeIn(box, "@中文");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.compositionEnd(box);
    expect(textOf(box)).toBe("@中文");
  });

  it.each([false, true])(
    "keeps the IME commit key available to the browser (compositionend first: %s)",
    async (ended) => {
      const uninstall = installImeKeyGuard(window, { windowsEditorCommits: true });
      try {
        const box = renderComposer();
        act(() => box.focus());
        if (ended) {
          fireEvent.compositionStart(box, { data: "" });
          fireEvent.compositionUpdate(box, { data: "nihao" });
          fireEvent.compositionEnd(box, { data: "你好" });
        }
        expect(fireEvent.keyDown(box, { key: "Enter", keyCode: 229 })).toBe(true);
        expect(textOf(box)).toBe("");

        const commit = { bubbles: true, cancelable: true, inputType: "insertText", data: "你好" };
        expect(fireEvent(box, new InputEvent("beforeinput", commit))).toBe(true);
        await act(async () => {
          // jsdom cannot perform the native contenteditable edit after beforeinput.
          const inserted = document.createTextNode("你好");
          box.querySelector(".cm-line")!.replaceChildren(inserted);
          document.getSelection()?.collapse(inserted, inserted.length);
          fireEvent(box, new InputEvent("input", commit));
        });
        await vi.waitFor(() => expect(textOf(box)).toBe("你好"));
        expect(composerDraft(ID).text).toBe("你好");
      } finally {
        uninstall();
      }
    },
  );

  it("pastes plain text as text", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    await user.paste("look @src/a.ts\nthen /review please");
    expect(textOf(box)).toBe("look @src/a.ts\nthen /review please");
  });

  it("references a pasted path of a project file, with its lines", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    await user.paste("/p/src/a.ts:3-5");
    await vi.waitFor(() => expect(textOf(box)).toBe("@src/a.ts:3-5 "));
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.ts"]);
    await user.paste("/elsewhere/b.ts");
    expect(textOf(box)).toBe("@src/a.ts:3-5 /elsewhere/b.ts");
  });

  it("references pasted folders, several paths and file URLs", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    await user.paste("/p/src/dir\n'/p/src/b.ts'\nfile:///p/src/c.ts");
    await vi.waitFor(() => expect(textOf(box)).toBe("@src/dir/ @src/b.ts @src/c.ts "));
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/dir", "/p/src/b.ts", "/p/src/c.ts"]);
  });

  it("pastes a path that is gone, or holds a space, as text", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    await user.paste("/p/my dir/a.ts");
    expect(textOf(box)).toBe("/p/my dir/a.ts");
    fsEntryKind.mockReturnValue(Promise.resolve({ status: "error", error: { kind: "notFound", message: "" } }));
    await user.paste(" /p/gone.ts");
    await vi.waitFor(() => expect(textOf(box)).toBe("/p/my dir/a.ts /p/gone.ts"));
  });
});

describe("Composer links", () => {
  const links = () => [...document.querySelectorAll<HTMLElement>("[data-link-url]")];
  const notFound = () => Promise.resolve({ status: "error", error: { kind: "notFound", message: "" } });

  it("shows a link as a chip once the caret leaves it, and keeps the text as written", () => {
    const box = renderComposer();
    typeIn(box, "fix https://github.com/o/r/issues/7");
    // Still being typed.
    expect(links()).toHaveLength(0);
    typeChars(box, " and see [the spec](https://a.dev/spec) ");
    expect(links().map((l) => [l.dataset.linkUrl, l.textContent])).toEqual([
      ["https://github.com/o/r/issues/7", "r#7"],
      ["https://a.dev/spec", "the spec"],
    ]);
    expect(links()[0]).toHaveAccessibleName("Issue link r#7");
    expect(textOf(box)).toBe("fix https://github.com/o/r/issues/7 and see [the spec](https://a.dev/spec) ");
    fireEvent.click(links()[1]!);
    expect(openExternalUrl).toHaveBeenCalledWith("https://a.dev/spec");
    fireEvent.click(within(links()[0]!).getByRole("button", { name: "Remove" }));
    expect(textOf(box)).toBe("fix and see [the spec](https://a.dev/spec) ");
  });

  it("keeps the URL of any other page as written", () => {
    const box = renderComposer();
    typeIn(box, "see https://example.com/a?b=1 ");
    expect(links()).toHaveLength(0);
    expect(screen.getByText("https://example.com/a?b=1")).toHaveClass(chipStyles.pending!);
  });

  it("edits a link as text while the caret is at its end", () => {
    const box = renderComposer();
    typeIn(box, "see https://github.com/o/r/pull/12 ");
    expect(links()).toHaveLength(1);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(links()).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("see https://github.com/o/r/pull/1");
    setCaret(box, 0);
    expect(links()).toHaveLength(1);
  });

  it("links the selected text to a pasted URL", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    typeIn(box, "read the spec first");
    setCaret(box, 5, 13);
    await user.paste("https://a.dev/spec");
    expect(textOf(box)).toBe("read [the spec](https://a.dev/spec) first");
  });

  it("references the project file a pasted GitHub link names, with its lines", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    // `feat/x` is the branch: `x/src/a.ts` is not a file here.
    fsEntryKind.mockImplementation((path: string) =>
      path === "/p/src/a.ts" ? ok("file") : path === "/p/src" ? ok("dir") : notFound(),
    );
    await user.paste("https://github.com/o/r/blob/feat/x/src/a.ts#L3-L5");
    await vi.waitFor(() => expect(textOf(box)).toBe("@src/a.ts:3-5 "));
    expect(vcsRemotes).toHaveBeenCalledWith("/p");
    expect(fsEntryKind).toHaveBeenCalledWith("/p/x/src/a.ts");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.ts"]);
    await user.paste("https://github.com/o/r/tree/main/src");
    await vi.waitFor(() => expect(textOf(box)).toBe("@src/a.ts:3-5 @src/ "));
  });

  it("pastes a GitHub link into another repository, or to a file not here, as the URL", async () => {
    const box = renderComposer();
    const user = userEvent.setup();
    act(() => box.focus());
    await user.paste("https://github.com/other/r/blob/main/src/a.ts");
    await vi.waitFor(() => expect(textOf(box)).toBe("https://github.com/other/r/blob/main/src/a.ts"));
    expect(fsEntryKind).not.toHaveBeenCalled();
    act(() => updateComposer(ID, emptyDraft()));
    fsEntryKind.mockReturnValue(notFound());
    await user.paste("https://github.com/o/r/blob/main/gone.ts");
    await vi.waitFor(() => expect(textOf(box)).toBe("https://github.com/o/r/blob/main/gone.ts"));
    expect(composerDraft(ID).files).toEqual([]);
  });

  it("shows links in a sent message as chips that open them", () => {
    render(<ReferencedText text="see https://github.com/o/r/pull/12 and @src/a.ts" cwd="/p" />);
    const chip = screen.getByRole("button", { name: "Pull request link r#12" });
    expect(chip).toHaveTextContent("r#12");
    expect(document.querySelector("[data-ref-path]")).toHaveAttribute("data-ref-path", "/p/src/a.ts");
    fireEvent.click(chip);
    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/o/r/pull/12");
  });

  it("formats simple Markdown around the chips of a sent message", () => {
    const { container } = render(
      <ReferencedText text={"## Goal\n- **see @src/a.ts now** and `pnpm test`\n- keep __init__"} cwd="/w" />,
    );
    // What a selection copies: the text as typed, but for the chip.
    expect(container.textContent).toBe("## Goal\n- **see a.ts now** and `pnpm test`\n- keep __init__");
    expect(container.querySelector("strong")).toHaveTextContent("Goal");
    expect(container.querySelector("strong [data-ref-rel='src/a.ts']")).not.toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("pnpm test");
  });

  it("renders plain triple-backtick blocks as formatted markdown and labeled blocks as cards", () => {
    const { container } = render(
      <ReferencedText text={"```\n**bold** item\n```\n```ts\nconst x = 1;\n```"} cwd="/p" />,
    );
    const md = container.querySelector(`.${chipStyles.markdownBlock}`);
    expect(md).not.toBeNull();
    expect(md?.querySelector("strong")).toHaveTextContent("bold");
    expect(screen.getByRole("group", { name: "TypeScript" })).toBeInTheDocument();
  });
});

describe("Composer current file", () => {
  function editor(path: string | null) {
    const view = new EditorView({ doc: "private buffer contents" });
    const select = (next: string | null) =>
      act(() =>
        useEditorRegistry.setState({
          active: next ? { view, ctx: { path: next, doc: 42 } as TextEditorHandle["ctx"] } : null,
        }),
      );
    select(path);
    return {
      select,
      dispose: () => {
        select(null);
        view.destroy();
      },
    };
  }

  it("follows the open file, sends only its path and flags, and excludes outside files", async () => {
    const file = editor("/p/src/main.ts");
    try {
      const box = renderComposer();
      expect(screen.getByTitle("src/main.ts")).toHaveTextContent("main.ts");
      typeIn(box, "explain");
      file.select("/p/src/lib.ts");
      expect(screen.queryByTitle("src/main.ts")).toBeNull();
      expect(screen.getByTitle("src/lib.ts")).toHaveTextContent("lib.ts");
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({
        text: "explain",
        files: [],
        images: [],
        editor: { path: "/p/src/lib.ts", visible: true, dirty: false },
      });
      file.select("/private/other.ts");
      expect(screen.queryByRole("button", { name: "Remove Open File" })).toBeNull();
      typeIn(box, "again");
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({ text: "again", files: [], images: [] });
    } finally {
      file.dispose();
    }
  });

  it("sends the selected lines once and keeps explicit attachments (#13738)", async () => {
    const file = editor("/p/src/main.ts");
    try {
      const box = renderComposer("/worktree");
      const text = "explain @src/main.ts:6-8 and @src/main.ts:12";
      act(() =>
        updateComposer(ID, {
          text,
          files: [
            { path: "/worktree/src/main.ts", rel: "src/main.ts" },
            { path: "/outside/main.ts", rel: "main.ts", attached: true },
          ],
        }),
      );
      expect(box).toHaveTextContent("6–8");
      expect(screen.getByTitle("/outside/main.ts")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Remove Open File" })).toBeNull();
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({
        text,
        files: ["/worktree/src/main.ts", "/outside/main.ts"],
        images: [],
      });
      expect(screen.getByTitle("src/main.ts")).toBeInTheDocument();
    } finally {
      file.dispose();
    }
  });

  it("restores the open file when switching files or clearing the selection reference", async () => {
    const file = editor("/p/src/main.ts");
    try {
      const box = renderComposer();
      act(() => updateComposer(ID, { files: [{ path: "/p/src/main.ts", rel: "src/main.ts" }] }));
      typeIn(box, "@src/main.ts:66 explain");
      const openFile = () => screen.queryByRole("button", { name: "Remove Open File" });
      expect(openFile()).toBeNull();
      file.select("/p/test/main.ts");
      expect(screen.getByTitle("test/main.ts")).toBeInTheDocument();
      file.select("/p/src/main.ts");
      expect(openFile()).toBeNull();
      typeIn(box, "@src/main.ts explain");
      expect(openFile()).toBeInTheDocument();
      typeIn(box, "explain");
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({
        text: "explain",
        files: [],
        images: [],
        editor: { path: "/p/src/main.ts", visible: true, dirty: false },
      });
    } finally {
      file.dispose();
    }
  });

  it("uses the last open text tab in an agent editor, excluding slash commands", async () => {
    const file = editor(null);
    provideEditorService({
      activeInput: () => ({ kind: "agent-session", key: "agent:one" }),
      lastTextEditor: () => ({ path: "/p/lib/test.ts" }),
    } as unknown as EditorService);
    try {
      const box = renderComposer();
      expect(screen.getByTitle("lib/test.ts")).toHaveTextContent("test.ts");
      typeIn(box, "/review changes");
      expect(screen.queryByTitle("lib/test.ts")).toBeNull();
      typeIn(box, "explain");
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({
        text: "explain",
        files: [],
        images: [],
        editor: { path: "/p/lib/test.ts", visible: false, dirty: false },
      });
    } finally {
      provideEditorService(undefined);
      file.dispose();
    }
  });

  it("keeps a removal through tab switches for that draft and until another file for the next", async () => {
    const file = editor("/p/src/a.ts");
    try {
      const box = renderComposer();
      const remove = () => screen.queryByRole("button", { name: "Remove Open File" });
      const button = screen.getByRole("button", { name: "Remove Open File" });
      expect(button.tabIndex).toBe(0);
      fireEvent.click(button);
      expect(box).toHaveFocus();
      file.select("/p/src/b.ts");
      expect(remove()).toBeNull();
      file.select("/p/src/a.ts");
      typeIn(box, "explain");
      flushComposerDrafts();
      expect(loadSavedComposerDrafts().get(ID)?.removedEditor).toEqual({ path: "/p/src/a.ts", untilSend: true });
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({ text: "explain", files: [], images: [] });
      expect(remove()).toBeNull();
      file.select("/p/src/b.ts");
      expect(remove()).toBeInTheDocument();
      file.select("/p/src/a.ts");
      expect(remove()).toBeInTheDocument();
      typeIn(box, "x");
      fireEvent.keyDown(box, { key: "Backspace" });
      expect(remove()).toBeInTheDocument();
      typeIn(box, "");
      fireEvent.keyDown(box, { key: "Backspace" });
      expect(remove()).toBeNull();
    } finally {
      file.dispose();
    }
  });

  it("hides the open file chip and omits editor context when attachOpenFile is disabled", async () => {
    const prevSettings = useProject.getState().settings;
    useProject.setState({ settings: { agents: { attachOpenFile: false } } as never });
    const file = editor("/p/src/main.ts");
    try {
      const box = renderComposer();
      expect(screen.queryByRole("button", { name: "Remove Open File" })).toBeNull();
      expect(screen.queryByTitle("src/main.ts")).toBeNull();
      typeIn(box, "explain");
      await act(() => sendMessage(ID, false));
      expect(agentPrompt.mock.lastCall?.[1]).toEqual({ text: "explain", files: [], images: [] });
    } finally {
      file.dispose();
      useProject.setState({ settings: prevSettings });
    }
  });
});

describe("Composer pasted code and terminal output", () => {
  const paste = (box: HTMLElement, text: string) =>
    act(() => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: { files: [], types: ["text/plain"], getData: () => text },
      });
      box.dispatchEvent(event);
    });

  it("turns terminal output into a terminal card, and opens it as text when the caret enters it", () => {
    const box = renderComposer();
    typeIn(box, "why does this fail?");
    noteCopySource("$ pnpm test\nFAIL a.test.ts\n  expected 1", { kind: "terminal", title: "zsh" });
    paste(box, "$ pnpm test\nFAIL a.test.ts\n  expected 1\n");
    expect(textOf(box)).toBe("why does this fail?\n```terminal zsh\n$ pnpm test\nFAIL a.test.ts\n  expected 1\n```\n");
    const card = screen.getByRole("group", { name: "Terminal · zsh" });
    expect(card).toHaveTextContent("3 lines");
    expect(card.querySelector("pre")).toHaveTextContent("$ pnpm test");
    fireEvent.click(card);
    expect(screen.queryByRole("group")).toBeNull();
    expect(box.querySelectorAll(`.${chipStyles.codeBlock}`)).toHaveLength(3);
    expect(box.querySelectorAll(`.${chipStyles.codeBlockFirst}`)).toHaveLength(1);
    expect(box.querySelectorAll(`.${chipStyles.codeBlockLast}`)).toHaveLength(1);
  });

  it.each(["a click", "Alt+Enter"])("changes the language of the code block being edited with %s", async (how) => {
    const box = renderComposer();
    render(<LanguagePopupHost />);
    typeIn(box, "```\nval x = 1\n```");
    act(() => {
      const view = EditorView.findFromDOM(box)!;
      view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });
    });
    if (how === "a click") fireEvent.click(within(box).getByRole("button", { name: "Markdown" }));
    else fireEvent.keyDown(box, { key: "Enter", code: "Enter", altKey: true });
    const popup = await screen.findByRole("dialog", { name: "Code language" });
    expect(within(popup).getByRole("option", { name: "Markdown" })).toHaveAttribute("aria-selected", "true");
    // By name, or by what people write on a fence.
    const filter = within(popup).getByLabelText("Filter languages");
    fireEvent.change(filter, { target: { value: "ts" } });
    expect(within(popup).getByRole("option", { name: "TypeScript" })).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: "kotl" } });
    fireEvent.keyDown(filter, { key: "Enter", code: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Code language" })).toBeNull();
    expect(textOf(box)).toBe("```kotlin\nval x = 1\n```");
    expect(within(box).getByRole("button", { name: "Kotlin" })).toBeInTheDocument();
    act(() => EditorView.findFromDOM(box)!.dispatch({ selection: { anchor: 0 } }));
    expect(screen.getByRole("group", { name: "Kotlin" })).toHaveTextContent("1 line");
  });

  it("pastes a single line copied from a terminal as plain text", () => {
    const box = renderComposer();
    typeIn(box, "create repo ");
    noteCopySource("spacedrive", { kind: "terminal", title: "zsh" });
    paste(box, "spacedrive");
    expect(textOf(box)).toBe("create repo spacedrive");
    expect(screen.queryByRole("group", { name: "Terminal · zsh" })).toBeNull();
    noteCopySource("spacedrive\n", { kind: "terminal", title: "zsh" });
    paste(box, "spacedrive\n");
    expect(textOf(box)).toBe("create repo spacedrivespacedrive\n");
    expect(screen.queryByRole("group", { name: "Terminal · zsh" })).toBeNull();
  });

  it("removes a card with its button", () => {
    const box = renderComposer();
    typeIn(box, "```ts\nconst a = 1;\n```\nnext");
    fireEvent.click(within(screen.getByRole("group", { name: "TypeScript" })).getByRole("button", { name: "Remove" }));
    expect(textOf(box)).toBe("next");
  });

  it("references the lines copied from an editor, and pastes a copied single line as text", () => {
    const box = renderComposer();
    noteCopySource("fn a() {\n}", { kind: "file", path: "/p/src/a.rs", from: 3, to: 4 });
    paste(box, "fn a() {\n}");
    expect(textOf(box)).toBe("@src/a.rs:3-4 ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.rs"]);
    noteCopySource("fn a()", { kind: "file", path: "/p/src/a.rs", from: 3, to: 3 });
    paste(box, "fn a()");
    expect(textOf(box)).toBe("@src/a.rs:3-4 fn a()");
  });

  it("pastes a stack trace as a card, its project lines as references after it", async () => {
    const box = renderComposer();
    const trace = "TypeError: boom\n    at run (/p/src/a.ts:12:5)\n    at main (/elsewhere/x.ts:3:1)";
    paste(box, trace);
    expect(screen.getByRole("group", { name: "Stack Trace" })).toHaveTextContent("3 lines");
    await vi.waitFor(() => expect(textOf(box)).toBe(`\`\`\`trace\n${trace}\n\`\`\`\n@src/a.ts:12 `));
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.ts"]);
  });

  it("folds long pasted text into a card", () => {
    const box = renderComposer();
    const long = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
    paste(box, long);
    expect(screen.getByRole("group", { name: "Pasted Text" })).toHaveTextContent("40 lines");
    expect(textOf(box)).toBe(`\`\`\`text\n${long}\n\`\`\`\n`);
  });

  it("pastes other text as written", () => {
    const box = renderComposer();
    noteCopySource("something else", { kind: "terminal", title: "zsh" });
    paste(box, "line one\nline two");
    expect(textOf(box)).toBe("line one\nline two");
  });
});

describe("editor copies", () => {
  it("notes the copied lines of a file editor, or the caret's line when nothing is selected", () => {
    const view = new EditorView({
      doc: "one\ntwo\nthree\nfour",
      parent: document.body,
      selection: { anchor: 4, head: 14 },
    });
    const handle = { view, ctx: { path: "/p/src/a.ts" } } as TextEditorHandle;
    act(() => useEditorRegistry.setState({ editors: new Set([handle]) }));
    const stop = trackEditorCopies();
    try {
      view.contentDOM.dispatchEvent(new Event("copy", { bubbles: true }));
      expect(copySourceOf("two\nthree\n")).toEqual({ kind: "file", path: "/p/src/a.ts", from: 2, to: 3 });
      view.dispatch({ selection: { anchor: 15 } });
      view.contentDOM.dispatchEvent(new Event("copy", { bubbles: true }));
      expect(copySourceOf("four")).toEqual({ kind: "file", path: "/p/src/a.ts", from: 4, to: 4 });
    } finally {
      stop();
      view.destroy();
      act(() => useEditorRegistry.setState({ editors: new Set() }));
    }
  });
});

describe("Composer @ context and symbols", () => {
  it("offers what features contribute above the files and inserts it", async () => {
    const off = [
      registerAgentContextSource({
        id: "problems",
        title: "Problems",
        description: "The project's errors and warnings",
        icon: "problems",
        resolve: async () => ({ kind: "block", info: "problems", text: "src/a.ts:3:1: error: nope" }),
      }),
      registerAgentContextSource({
        id: "changes",
        title: "Changes",
        description: "Files with uncommitted changes",
        icon: "diff",
        resolve: async () => ({ kind: "files", paths: ["/p/src/a.ts", "/p/src/b.ts", "/elsewhere/c.ts"] }),
      }),
    ];
    try {
      const box = renderComposer();
      typeChars(box, "fix @pro");
      const options = await screen.findAllByRole("option");
      expect(options[0]).toHaveTextContent("@problems");
      fireEvent.keyDown(box, { key: "Enter" });
      await vi.waitFor(() =>
        expect(textOf(box)).toBe("fix\n```problems\nsrc/a.ts:3:1: error: nope\n```\n@src/a.ts:3 "),
      );
      expect(screen.getByRole("group", { name: "Problems" })).toBeInTheDocument();
      typeChars(box, "@chan");
      await screen.findAllByRole("option");
      fireEvent.keyDown(box, { key: "Enter" });
      await vi.waitFor(() => expect(textOf(box)).toMatch(/@src\/a\.ts:3 @src\/a\.ts @src\/b\.ts $/));
      expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.ts", "/p/src/b.ts"]);
    } finally {
      off.forEach((d) => d());
    }
  });

  it("references a symbol's file and line with @#", async () => {
    findSymbols.mockReturnValue(
      ok([
        {
          name: "fetchUser",
          kind: "function",
          container: "client",
          path: "/p/src/api/client.ts",
          relPath: "src/api/client.ts",
          range: { start: { line: 11, col: 0 }, end: { line: 11, col: 9 } },
          score: 10,
          indices: [0, 1, 2],
        },
      ]),
    );
    const box = renderComposer();
    typeChars(box, "@#fet");
    const option = await screen.findByRole("option");
    expect(option).toHaveTextContent("fetchUserclient · src/api/client.ts:12");
    expect(findSymbols).toHaveBeenCalledWith("fet", "all", 12);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("@src/api/client.ts:12 ");
    expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/api/client.ts"]);
  });

  describe("stale async @context guards", () => {
    const base = { placeholder: "Ask", root: "/p", projectRoot: "/p", commands: [], history: [], config: [] };
    const el = (readOnly = false) => <Composer {...base} id={ID} readOnly={readOnly} onSubmit={() => {}} />;
    const msg = () => screen.getByRole("textbox", { name: "Message" });
    let notify: ReturnType<typeof vi.fn>;
    let resolve: ReturnType<typeof vi.fn<() => Promise<AgentContext | null>>>;
    let next: { resolve: (v: AgentContext | null) => void; reject: (e: unknown) => void };
    const settle = (fn: () => void) => act(() => Promise.resolve(fn()));
    const trigger = async (accept = true) => {
      typeIn(msg(), "fix @chan");
      await screen.findAllByRole("option");
      if (accept) fireEvent.keyDown(msg(), { key: "Enter" });
    };
    beforeEach(() => {
      const prev = notifications();
      notify = vi.fn();
      provideNotificationService({ notify } as never);
      resolve = vi.fn(
        () => new Promise<AgentContext | null>((res, rej) => void (next = { resolve: res, reject: rej })),
      );
      const src = { id: "changes", title: "Changes", description: "", icon: "diff", resolve };
      const off = registerAgentContextSource(src);
      return () => {
        off();
        provideNotificationService(prev);
      };
    });
    it("drops stale resolution and notifications after unmounting", async () => {
      const run = async (finish: () => void) => {
        const { unmount } = render(el());
        await trigger();
        unmount();
        await settle(finish);
      };
      await run(() => next.resolve({ kind: "files", paths: ["/p/src/a.ts"] }));
      expect(composerDraft(ID).files).toEqual([]);
      await run(() => next.resolve(null));
      await run(() => next.reject(new Error("vcs failed")));
      expect(notify).not.toHaveBeenCalled();
    });
    it("guards edited or read-only tokens while keeping valid resolutions", async () => {
      const { rerender } = render(el());
      const checkEdit = async (edited: string, result: AgentContext | null) => {
        await trigger();
        typeIn(msg(), edited);
        await settle(() => next.resolve(result));
        expect(textOf(msg())).toBe(edited);
      };
      await checkEdit("", { kind: "files", paths: ["/p/src/a.ts"] });
      await checkEdit("unrelated text", { kind: "files", paths: ["/p/src/a.ts"] });
      await checkEdit("keep this text", null);
      await checkEdit("", { kind: "block", info: "problems", text: "src/a.ts:3:1: err" });
      expect(composerDraft(ID).files).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
      await trigger();
      rerender(el(true));
      await settle(() => next.resolve({ kind: "files", paths: ["/p/src/b.ts"] }));
      expect(textOf(msg())).toBe("fix @chan");
      expect(composerDraft(ID).files).toEqual([]);
      rerender(el());
      await trigger();
      await settle(() => next.resolve(null));
      expect(textOf(msg())).toBe("fix ");
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "info", body: "Nothing to add right now" }));
      await trigger();
      typeChars(msg(), " please");
      await settle(() => next.resolve({ kind: "files", paths: ["/p/src/a.ts"] }));
      expect(textOf(msg())).toBe("fix @src/a.ts  please");
      expect(toPrompt(composerDraft(ID)).files).toEqual(["/p/src/a.ts"]);
      await trigger(false);
      resolve.mockClear();
      rerender(el(true));
      fireEvent.keyDown(msg(), { key: "Enter" });
      expect(resolve).not.toHaveBeenCalled();
    });
  });
});

it("copies composer text and inserts a chosen history entry at the caret without submitting", async () => {
  const dispose = registerPasteHistoryActions();
  clearClipboardHistory();
  const box = renderComposer();
  render(<PasteHistoryDialogHost />);
  const view = EditorView.findFromDOM(box)!;
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    act(() => {
      view.focus();
      view.dispatch({ changes: { from: 0, insert: "copied text" }, selection: { anchor: 0, head: 11 } });
    });
    fireEvent.copy(box, { clipboardData: { clearData() {}, setData() {} } });
    expect(clipboardHistory()[0]?.text).toBe("copied text");
    recordClipboard("other");
    fireEvent.contextMenu(box);
    const item = useContextMenuStore
      .getState()
      .menu?.items.find((entry) => "label" in entry && entry.label === "Paste from History…");
    expect(item && "run" in item && item.run).toBeTruthy();
    act(() => {
      if (item && "run" in item) item.run?.();
    });
    fireEvent.click(screen.getByRole("option", { name: /other/ }));
    fireEvent.click(screen.getByRole("button", { name: "Paste as Plain Text" }));
    expect(textOf(box)).toBe("other");
    expect(composerDraft(ID).text).toBe("other");
    expect(writeText).toHaveBeenCalledWith("other");
  } finally {
    dispose();
    clearClipboardHistory();
    useContextMenuStore.setState({ menu: null });
  }
});

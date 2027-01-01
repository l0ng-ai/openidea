import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { AgentConfigOption, AgentTask, PullRequestSummary } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";

const ipcMocks = vi.hoisted(() => ({
  ghPrList: vi.fn(),
  get agentConversation(): ReturnType<typeof conversationOf> {
    return conversationOf(this.agentEntries);
  },
  agentEntries: vi.fn(),
  findFiles: vi.fn(),
  findDirs: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      ghPrList: (...args: unknown[]) => ipcMocks.ghPrList(...args),
      get agentConversation(): ReturnType<typeof conversationOf> {
        return conversationOf(this.agentEntries);
      },
      agentEntries: (...args: unknown[]) => ipcMocks.agentEntries(...args),
      findFiles: (...args: unknown[]) => ipcMocks.findFiles(...args),
      findDirs: (...args: unknown[]) => ipcMocks.findDirs(...args),
    },
  };
});

import { Composer } from "./Composer";
import { ConfigPickers } from "./ConfigPickers";
import { normalizeWorktreePath, selectReusableWorktrees } from "./HomeEditor";
import {
  completionAt,
  emptyDraft,
  fenceAutoCreateAfterInsert,
  fenceAutoCreateAt,
  fenceBlockDeleteAt,
  fenceExitAfterAt,
  fenceExitBeforeAt,
  fenceForwardDeleteAt,
  indentLineChange,
  insideFencedBlock,
  listContinuationAt,
} from "./composerModel";
import { caretOf, setCaret, textOf, typeChars, typeIn } from "./composerTesting";
import {
  composerDraft,
  deleteStashedPrompt,
  flushComposerDrafts,
  loadSavedComposerDrafts,
  loadSavedStashes,
  restoreStashedPrompt,
  savedDraft,
  stashComposerDraft,
  updateComposer,
  useAgents,
} from "./store";
import styles from "./Composer.module.css";

const ID = "composer-redesign-test";

beforeEach(() => {
  localStorage.clear();
  ipcMocks.ghPrList.mockReset().mockResolvedValue({ status: "ok", data: [] });
  ipcMocks.agentEntries.mockReset().mockResolvedValue({ status: "ok", data: [] });
  ipcMocks.findFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  ipcMocks.findDirs.mockReset().mockResolvedValue({ status: "ok", data: [] });
  useEditorRegistry.setState({ active: null });
  useAgents.setState({
    tasks: new Map(),
    entries: new Map(),
    composers: new Map(),
    queuedEdits: new Map(),
    stashes: [],
  });
});

afterEach(() => {
  cleanup();
  useEditorRegistry.setState({ active: null });
});

describe("composerModel markdown & code-block ergonomics", () => {
  it("detects when the caret is inside an open or closed fenced block", () => {
    expect(insideFencedBlock("plain text", 5)).toBe(false);
    expect(insideFencedBlock("```ts\nconst x = 1;", 12)).toBe(true);
    expect(insideFencedBlock("```ts\nconst x = 1;\n```\nafter", 26)).toBe(false);
  });

  it("continues unordered, checkbox, and ordered lists and exits on an empty item", () => {
    expect(listContinuationAt("- first", 7)).toEqual({
      from: 7,
      to: 7,
      insert: "\n- ",
      caret: 10,
    });
    expect(listContinuationAt("  - [x] done", 12)).toEqual({
      from: 12,
      to: 12,
      insert: "\n  - [ ] ",
      caret: 21,
    });
    expect(listContinuationAt("3. third", 8)).toEqual({
      from: 8,
      to: 8,
      insert: "\n4. ",
      caret: 12,
    });
    // Empty item clears the marker instead of adding another bullet.
    expect(listContinuationAt("- first\n- ", 10)).toEqual({
      from: 8,
      to: 10,
      insert: "",
      caret: 8,
    });
    // Inside a fenced block, list continuation does not trigger.
    expect(listContinuationAt("```md\n- item", 12)).toBeNull();
  });

  it("auto-creates a code block when the third backtick lands, and only then", () => {
    expect(fenceAutoCreateAfterInsert("``", 2, "```", 3)).toEqual({ from: 0, to: 3, insert: "```\n\n```", caret: 4 });
    expect(fenceAutoCreateAfterInsert("text\n``", 7, "text\n```", 8)).toEqual({
      from: 5,
      to: 8,
      insert: "```\n\n```",
      caret: 9,
    });
    // Not after other text on the line, not mid-line, not inside an open fence, and not when
    // the next line already closes a block.
    expect(fenceAutoCreateAfterInsert("`", 1, "``", 2)).toBeNull();
    expect(fenceAutoCreateAfterInsert("``x", 2, "``xx", 3)).toBeNull();
    expect(fenceAutoCreateAfterInsert("``", 0, "``", 1)).toBeNull();
    expect(fenceAutoCreateAfterInsert("```ts\n``", 9, "```ts\n```", 10)).toBeNull();
    expect(fenceAutoCreateAfterInsert("``", 2, "```\n```", 3)).toBeNull();
  });

  it("auto-creates a code block on keydown when two backticks precede the caret at line end", () => {
    expect(fenceAutoCreateAt("``", 2)).toEqual({ from: 0, to: 2, insert: "```\n\n```", caret: 4 });
    expect(fenceAutoCreateAt("text\n``", 7)).toEqual({ from: 5, to: 7, insert: "```\n\n```", caret: 9 });
    expect(fenceAutoCreateAt("`", 1)).toBeNull();
    expect(fenceAutoCreateAt("``x", 2)).toBeNull();
    expect(fenceAutoCreateAt("```ts\n``", 8)).toBeNull();
    expect(fenceAutoCreateAt("``\n```", 2)).toBeNull();
  });

  it("removes an auto-created code block as one unit on Backspace", () => {
    // On the empty middle line.
    expect(fenceBlockDeleteAt("```\n\n```", 4)).toEqual({ from: 0, to: 8, insert: "", caret: 0 });
    // At the end of the opening fence: no stray closing fence.
    expect(fenceBlockDeleteAt("```\n\n```\nafter", 3)).toEqual({ from: 0, to: 8, insert: "", caret: 0 });
    // Elsewhere, Backspace deletes one character as usual.
    expect(fenceBlockDeleteAt("``\n", 2)).toBeNull();
    expect(fenceBlockDeleteAt("plain", 5)).toBeNull();
    // Removing an empty line right after a fenced block deletes only that newline, keeping the block intact.
    expect(fenceBlockDeleteAt("```\ncode\n```\n", 13)).toEqual({ from: 12, to: 13, insert: "", caret: 8 });
    // Backspace at the start of a non-empty line after the block does not merge into the closing fence.
    expect(fenceBlockDeleteAt("```\ncode\n```\nafter", 13)).toEqual({ from: 13, to: 13, insert: "", caret: 13 });
    // Backspace at the start of a non-empty block's first code line does not break the opening fence.
    expect(fenceBlockDeleteAt("```\ncode\n```", 4)).toEqual({ from: 4, to: 4, insert: "", caret: 4 });
  });

  it("guards forward Delete on the line immediately before a fenced block", () => {
    // Empty line before the block: removes just that empty line.
    expect(fenceForwardDeleteAt("\n```\ncode\n```", 0)).toEqual({ from: 0, to: 1, insert: "", caret: 0 });
    // Non-empty line before the block: does not merge into the opening fence.
    expect(fenceForwardDeleteAt("intro\n```\ncode\n```", 5)).toEqual({ from: 5, to: 5, insert: "", caret: 5 });
    // Mid-line or unrelated text: leaves Delete alone.
    expect(fenceForwardDeleteAt("intro\n```\ncode\n```", 2)).toBeNull();
    expect(fenceForwardDeleteAt("plain", 5)).toBeNull();
  });

  it("exits before a fenced code block on ArrowLeft at the start of its first code line", () => {
    // At the start of the document: inserts a blank line above the block.
    expect(fenceExitBeforeAt("```\n\n```", 4)).toEqual({ from: 0, to: 0, insert: "\n", caret: 0 });
    // With a line before the block: jumps to that line's end without editing text.
    expect(fenceExitBeforeAt("intro\n```\ncode\n```", 10)).toEqual({ from: 10, to: 10, insert: "", caret: 5 });
    // Mid-line inside the code block: leaves normal ArrowLeft alone.
    expect(fenceExitBeforeAt("```\ncode\n```", 6)).toBeNull();
    // On the whole line (ArrowUp): exits before the block from mid-line too.
    expect(fenceExitBeforeAt("```\ncode\n```", 6, true)).toEqual({ from: 0, to: 0, insert: "\n", caret: 0 });
    expect(fenceExitBeforeAt("plain", 0)).toBeNull();
  });

  it("exits after a fenced code block on ArrowRight at line end or ArrowDown on its last code line", () => {
    // At the end of the document: inserts a blank line below the block.
    expect(fenceExitAfterAt("```\ncode\n```", 8)).toEqual({ from: 12, to: 12, insert: "\n", caret: 13 });
    // With a line after the block: jumps to that line's start without editing text.
    expect(fenceExitAfterAt("```\ncode\n```\nafter", 8)).toEqual({ from: 8, to: 8, insert: "", caret: 13 });
    // Mid-line on ArrowRight: leaves normal movement alone; on ArrowDown exits below.
    expect(fenceExitAfterAt("```\ncode\n```", 6)).toBeNull();
    expect(fenceExitAfterAt("```\ncode\n```", 6, true)).toEqual({ from: 12, to: 12, insert: "\n", caret: 13 });
  });

  it("indents and outdents lines inside lists and fenced blocks, leaving plain text to cycle mode", () => {
    expect(indentLineChange("plain line", 4, false)).toBeNull();
    expect(indentLineChange("- item", 6, false)).toEqual({
      from: 0,
      to: 0,
      insert: "  ",
      caret: 8,
    });
    expect(indentLineChange("  - item", 8, true)).toEqual({
      from: 0,
      to: 2,
      insert: "",
      caret: 6,
    });
    expect(indentLineChange("```ts\n  x()", 11, true)).toEqual({
      from: 6,
      to: 8,
      insert: "",
      caret: 9,
    });
  });
});

describe("composer draft persistence", () => {
  it("keeps another window's saved draft when typing in a different task", () => {
    const olderWindow = useAgents.getState().composers;
    updateComposer("one", { text: "Check the migration" });
    flushComposerDrafts();

    useAgents.setState({ composers: olderWindow });
    updateComposer("two", { text: "Explain the build failure" });
    flushComposerDrafts();
    const saved = loadSavedComposerDrafts();
    expect(saved.get("one")?.text).toBe("Check the migration");
    expect(saved.get("two")?.text).toBe("Explain the build failure");
  });

  it("does not bring back a draft cleared in another window when clearing a different task", () => {
    updateComposer("one", { text: "Already sent" });
    updateComposer("two", { text: "Discard this" });
    flushComposerDrafts();
    const olderWindow = loadSavedComposerDrafts();
    updateComposer("one", emptyDraft());

    useAgents.setState({ composers: olderWindow });
    updateComposer("two", emptyDraft());
    expect(loadSavedComposerDrafts().size).toBe(0);
  });

  it("saves a draft that didn't fit once another one makes room", () => {
    updateComposer("two", { text: "Discard this" });
    flushComposerDrafts();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    updateComposer("one", { text: "Check the migration" });
    flushComposerDrafts();
    full.mockRestore();

    updateComposer("two", emptyDraft());
    expect(loadSavedComposerDrafts().get("one")?.text).toBe("Check the migration");
  });

  it("debounces keystroke persistence, flushes on demand/clear, and omits images", () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      updateComposer("task-1", { text: "k" });
      updateComposer("task-1", { text: "ke" });
      updateComposer("task-1", {
        text: "keep this draft",
        files: [{ path: "/p/a.ts", rel: "a.ts" }],
        images: [{ mimeType: "image/png", data: "AAA", name: "shot.png" }],
      });
      // Rapid keystrokes must not synchronously write localStorage on every update.
      expect(setItemSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(400);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      const loaded = loadSavedComposerDrafts();
      expect(loaded.get("task-1")).toEqual({
        text: "keep this draft",
        files: [{ path: "/p/a.ts", rel: "a.ts" }],
        images: [],
      });

      // Clearing flushes immediately without waiting for the debounce timer.
      updateComposer("task-1", emptyDraft());
      expect(loadSavedComposerDrafts().has("task-1")).toBe(false);

      // Explicit flush persists immediately (e.g. on pagehide).
      updateComposer("task-2", { text: "before unload" });
      flushComposerDrafts();
      expect(loadSavedComposerDrafts().get("task-2")?.text).toBe("before unload");
    } finally {
      setItemSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("Composer expand, raw paste, markdown editing, and selection lines", () => {
  function renderBox(config: AgentConfigOption[] = [], onConfig = vi.fn()) {
    return render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={config}
        onConfig={onConfig}
        onSubmit={vi.fn()}
      />,
    );
  }

  it("toggles expanded editor height on click and collapses on Escape without losing text", () => {
    renderBox();
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(screen.queryByRole("button", { name: "Expand editor" })).toBeNull();

    typeIn(box, "line 1\nline 2");
    const expand = screen.getByRole("button", { name: "Expand editor" });
    fireEvent.click(expand);
    const collapse = screen.getByRole("button", { name: "Collapse editor" });
    expect(collapse).toHaveAttribute("aria-pressed", "true");
    expect(textOf(box)).toBe("line 1\nline 2");

    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Expand editor" })).toHaveAttribute("aria-pressed", "false");
    expect(textOf(box)).toBe("line 1\nline 2");
  });

  it("resizes the message box from its top grip and clamps the height", () => {
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
    try {
      renderBox();
      const handle = screen.getByRole("separator", { name: "Resize input" });
      const shell = handle.closest("[data-agent-composer]") as HTMLElement;

      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 300 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientY: 200 });
      expect(shell.style.getPropertyValue("--composer-user-height")).toBe("144px");
      fireEvent.pointerUp(handle, { pointerId: 1, clientY: 200 });
      expect(shell.style.getPropertyValue("--composer-user-height")).toBe("144px");
      expect(shell).toHaveAttribute("data-resized");

      // Dragging far up stops at the expanded editor's cap (560px).
      fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientY: 300 });
      fireEvent.pointerMove(handle, { pointerId: 2, clientY: -1000 });
      expect(shell.style.getPropertyValue("--composer-user-height")).toBe("560px");
      fireEvent.pointerUp(handle, { pointerId: 2, clientY: -1000 });

      // Dragging far down stops at the field's auto-height minimum (44px).
      fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientY: 300 });
      fireEvent.pointerMove(handle, { pointerId: 3, clientY: 2000 });
      expect(shell.style.getPropertyValue("--composer-user-height")).toBe("44px");
      fireEvent.pointerUp(handle, { pointerId: 3, clientY: 2000 });
      expect(shell.style.getPropertyValue("--composer-user-height")).toBe("44px");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    }
  });

  it("adjusts the message box height from the grip keyboard and resets on double-click", () => {
    renderBox();
    const handle = screen.getByRole("separator", { name: "Resize input" });
    const shell = handle.closest("[data-agent-composer]") as HTMLElement;

    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(shell.style.getPropertyValue("--composer-user-height")).toBe("60px");
    fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(shell.style.getPropertyValue("--composer-user-height")).toBe("44px");
    fireEvent.keyDown(handle, { key: "ArrowUp", shiftKey: true });
    expect(shell.style.getPropertyValue("--composer-user-height")).toBe("108px");

    fireEvent.doubleClick(handle);
    expect(shell.style.getPropertyValue("--composer-user-height")).toBe("");
    expect(shell).not.toHaveAttribute("data-resized");
  });

  it("bypasses smart paste transformations after Cmd/Ctrl+Shift+V", () => {
    renderBox();
    const box = screen.getByRole("textbox", { name: "Message" });
    const longPaste = Array.from({ length: 35 }, (_, i) => `line ${i}`).join("\n");

    fireEvent.keyDown(box, { key: "v", metaKey: true, ctrlKey: true, shiftKey: true });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { files: [], types: ["text/plain"], getData: () => longPaste },
    });
    act(() => {
      box.dispatchEvent(pasteEvent);
    });
    // Raw paste inserts plain text instead of wrapping 30+ lines in a ```text code card.
    expect(textOf(box)).toBe(longPaste);
  });

  it("indents list items on Shift+Tab instead of cycling agent mode, and cycles mode on plain text", () => {
    const onConfig = vi.fn();
    const modeConfig: AgentConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        current: "ask",
        via: "option",
        values: [
          { value: "ask", name: "Ask", description: null },
          { value: "plan", name: "Plan", description: null },
        ],
      },
    ];
    renderBox(modeConfig, onConfig);
    const box = screen.getByRole("textbox", { name: "Message" });

    typeIn(box, "  - item");
    setCaret(box, 8);
    fireEvent.keyDown(box, { key: "Tab", shiftKey: true });
    expect(textOf(box)).toBe("- item");
    expect(onConfig).not.toHaveBeenCalled();

    typeIn(box, "plain text");
    setCaret(box, 10);
    fireEvent.keyDown(box, { key: "Tab", shiftKey: true });
    expect(onConfig).toHaveBeenCalledWith("mode", "plan");
  });

  it("auto-creates a code block on the third backtick, keeps a language on the opening fence, and removes the block on Backspace", () => {
    renderBox();
    const box = screen.getByRole("textbox", { name: "Message" });

    // The first two backticks type normally; the third one triggers the block.
    typeChars(box, "``");
    typeChars(box, "`");
    expect(textOf(box)).toBe("```\n\n```");
    expect(caretOf(box)).toBe(4);

    // A language typed on the opening fence stays there; the closing fence does not move.
    setCaret(box, 3);
    typeChars(box, "ts");
    expect(textOf(box)).toBe("```ts\n\n```");

    // Backspace on the empty middle line removes the whole block as one unit.
    setCaret(box, 6);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(textOf(box)).toBe("");
  });

  it("undoes an auto-created code block as one unit", () => {
    renderBox();
    const box = screen.getByRole("textbox", { name: "Message" });
    typeChars(box, "``");
    typeChars(box, "`");
    expect(textOf(box)).toBe("```\n\n```");
    expect(caretOf(box)).toBe(4);

    // Triggering undo removes the entire inserted block as one unit.
    fireEvent.keyDown(box, { key: "z", ctrlKey: true });
    expect(textOf(box)).toBe("```");
  });

  it("pastes multi-line text inside an open fence raw, without a nested fence", () => {
    renderBox();
    const box = screen.getByRole("textbox", { name: "Message" });
    typeChars(box, "``");
    typeChars(box, "`");
    setCaret(box, 4);
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { files: [], types: ["text/plain"], getData: () => "a ``` b\nc" },
    });
    act(() => {
      box.dispatchEvent(pasteEvent);
    });
    expect(textOf(box)).toBe("```\na ``` b\nc\n```");
  });

  it("does not render a Current File suggestion chip for the active editor", () => {
    const view = new EditorView({ doc: "a\nb\nc\nd\n" });
    view.dispatch({ selection: { anchor: 2, head: 6 } });
    act(() =>
      useEditorRegistry.setState({
        active: { view, ctx: { path: "/p/src/main.ts" } as TextEditorHandle["ctx"] },
      }),
    );
    try {
      renderBox();
      expect(screen.queryByText("Current File")).not.toBeInTheDocument();
    } finally {
      view.destroy();
    }
  });
});

describe("ConfigPickers active mode emphasis", () => {
  it("emphasizes Plan mode with the single workbench accent while keeping Default quiet", () => {
    const { rerender } = render(
      <ConfigPickers
        config={[
          {
            id: "collaboration_mode",
            name: "Collaboration mode",
            category: "collaboration_mode",
            description: null,
            current: "default",
            via: "option",
            values: [
              { value: "default", name: "Default", description: null },
              { value: "plan", name: "Plan", description: null },
            ],
          },
        ]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Collaboration mode" }).className).not.toContain(styles.chipActive);

    rerender(
      <ConfigPickers
        config={[
          {
            id: "collaboration_mode",
            name: "Collaboration mode",
            category: "collaboration_mode",
            description: null,
            current: "plan",
            via: "option",
            values: [
              { value: "default", name: "Default", description: null },
              { value: "plan", name: "Plan", description: null },
            ],
          },
        ]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Collaboration mode" }).className).toContain(styles.chipActive);
  });
});

describe("ACP prompt suggestions ghost text", () => {
  it("renders ghost text with Tab hint when empty, cycles with Alt+], and accepts on Tab", () => {
    const { container } = render(
      <Composer
        id={ID}
        placeholder="Reply to the agent"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        suggestions={["Run the unit tests", "Explain the diff"]}
        onSubmit={vi.fn()}
      />,
    );
    const ghost = container.querySelector("[data-prompt-suggestion]");
    expect(ghost).not.toBeNull();
    expect(ghost?.textContent).toContain("Run the unit tests");
    expect(ghost?.textContent).toContain("Tab");
    expect(ghost?.textContent).toContain("1/2");

    const content = container.querySelector(".cm-content")!;
    // Also matches macOS Option+] where e.key is "‘" and e.code is "BracketRight".
    fireEvent.keyDown(content, { key: "‘", code: "BracketRight", altKey: true });
    expect(container.querySelector("[data-prompt-suggestion]")?.textContent).toContain("Explain the diff");
    expect(container.querySelector("[data-prompt-suggestion]")?.textContent).toContain("2/2");

    // Option+[ cycles back via e.code "BracketLeft".
    fireEvent.keyDown(content, { key: "“", code: "BracketLeft", altKey: true });
    expect(container.querySelector("[data-prompt-suggestion]")?.textContent).toContain("Run the unit tests");

    fireEvent.keyDown(content, { key: "]", altKey: true });
    expect(container.querySelector("[data-prompt-suggestion]")?.textContent).toContain("Explain the diff");

    fireEvent.keyDown(content, { key: "Tab" });
    expect(composerDraft(ID).text).toBe("Explain the diff");
    expect(container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  describe("on a touch screen", () => {
    const initial = useFormFactor.getState();
    beforeEach(() => useFormFactor.setState({ formFactor: "phone", touch: true }));
    afterEach(() => act(() => useFormFactor.setState(initial)));

    const renderSuggestions = () => {
      const { container } = render(
        <Composer
          id={ID}
          placeholder="Reply to the agent"
          root="/p"
          projectRoot="/p"
          commands={[]}
          history={[]}
          config={[]}
          suggestions={["Run the unit tests", "Explain the diff"]}
          onSubmit={vi.fn()}
        />,
      );
      return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    };
    const input = (view: EditorView, text: string) => {
      let handled = false;
      act(() => {
        handled = view.state
          .facet(EditorView.inputHandler)
          .some((handler) =>
            handler(view, 0, 0, text, () => view.state.update({ changes: { from: 0, insert: text } })),
          );
      });
      return handled;
    };

    it("cycles and uses a suggestion by tapping, without focusing the box", () => {
      const view = renderSuggestions();
      expect(view.dom).not.toHaveTextContent("Tab");
      fireEvent.click(screen.getByRole("button", { name: "Next suggestion" }));
      expect(screen.getByRole("button", { name: "Next suggestion" })).toHaveTextContent("2/2");
      fireEvent.click(screen.getByRole("button", { name: "Use suggestion" }));
      expect(composerDraft(ID).text).toBe("Explain the diff");
      expect(view.hasFocus).toBe(false);
      expect(screen.queryByRole("button", { name: "Use suggestion" })).toBeNull();
    });

    it("uses the suggestion when Space is typed in the empty box only", () => {
      const view = renderSuggestions();
      expect(input(view, "a")).toBe(false);
      expect(input(view, " ")).toBe(true);
      expect(composerDraft(ID).text).toBe("Run the unit tests");
      expect(input(view, " ")).toBe(false);
    });

    it("still accepts with Tab from a hardware keyboard", () => {
      const view = renderSuggestions();
      fireEvent.keyDown(view.contentDOM, { key: "Tab" });
      expect(composerDraft(ID).text).toBe("Run the unit tests");
    });
  });
});

describe("Prompt Stash", () => {
  function editWithDraft() {
    const original = { id: "queued", prompt: { text: "Check the notes", files: [], images: [] } };
    const stashed = { ...emptyDraft(), text: "Update the checklist", targetProvider: "claude" };
    useAgents.setState({ queuedEdits: new Map([[ID, { original, stashed }]]) });
    updateComposer(ID, { text: "Check the notes and links" });
  }

  function stash(text: string) {
    updateComposer(ID, { text });
    return stashComposerDraft(ID)!;
  }

  const savedTexts = () => loadSavedStashes().map((s) => s.text);

  it("keeps prompts stashed in another window and does not bring its deletions back", () => {
    const first = stash("Check totals");
    const otherWindow = useAgents.getState().stashes;
    deleteStashedPrompt(first.id);
    stash("Review invoices");

    useAgents.setState({ stashes: otherWindow });
    stash("Check rounding");
    expect(savedTexts()).toEqual(["Check rounding", "Review invoices"]);
  });

  it("restores and deletes only the selected prompts across windows", () => {
    const restore = stash("Restore me");
    const remove = stash("Delete me");
    const otherWindow = useAgents.getState().stashes;
    stash("Keep me");

    useAgents.setState({ stashes: otherWindow });
    editWithDraft();
    restoreStashedPrompt(ID, restore.id);
    expect(composerDraft(ID).text).toBe("Restore me");
    deleteStashedPrompt(remove.id);
    expect(savedTexts()).toEqual(["Check the notes and links", "Update the checklist", "Keep me"]);
  });

  it("keeps only the 50 newest saved prompts across windows", () => {
    for (let i = 1; i <= 50; i++) stash(String(i));
    useAgents.setState({ stashes: [] });
    stash("51");
    expect(savedTexts()).toEqual(Array.from({ length: 50 }, (_, i) => String(51 - i)));
  });

  it.each(["getItem", "setItem"] as const)("retries a failed stash %s with the next change", (method) => {
    stash("Saved elsewhere");
    useAgents.setState({ stashes: [] });
    const storage = vi.spyOn(Storage.prototype, method).mockImplementationOnce(() => {
      throw new Error("Storage unavailable");
    });
    try {
      stash("First");
      expect(savedTexts()).toEqual(["Saved elsewhere"]);
      expect(useAgents.getState().stashes[0]?.text).toBe("First");
    } finally {
      storage.mockRestore();
    }
    stash("Second");
    expect(savedTexts()).toEqual(["Second", "First", "Saved elsewhere"]);
  });

  it("puts the preserved draft back when stashing an edited queued message", () => {
    editWithDraft();
    stashComposerDraft(ID);
    expect(composerDraft(ID)).toMatchObject({ text: "Update the checklist", targetProvider: "claude" });
    expect(loadSavedStashes().map((s) => s.text)).toEqual(["Check the notes and links"]);
    expect(useAgents.getState().queuedEdits.has(ID)).toBe(false);
  });

  it("keeps the edit and the preserved draft when restoring a different prompt", () => {
    updateComposer(ID, { text: "Read the setup instructions" });
    const saved = stashComposerDraft(ID)!;
    editWithDraft();
    restoreStashedPrompt(ID, saved.id);
    expect(composerDraft(ID).text).toBe("Read the setup instructions");
    expect(loadSavedStashes().map((s) => s.text)).toEqual(["Check the notes and links", "Update the checklist"]);
    expect(useAgents.getState().queuedEdits.has(ID)).toBe(false);
  });

  it("stashes, swaps on restore without losing current draft or images, persists, and deletes stashes", () => {
    const img = { mimeType: "image/png", data: "AAA", name: "shot.png" };
    updateComposer(ID, { text: "first draft", files: [{ path: "/p/a.ts", rel: "a.ts" }], images: [img] });
    const first = stashComposerDraft(ID);
    expect(first).not.toBeNull();
    expect(composerDraft(ID).text).toBe("");
    expect(composerDraft(ID).images).toEqual([]);
    expect(loadSavedStashes()).toHaveLength(1);

    updateComposer(ID, { text: "second draft" });
    expect(restoreStashedPrompt(ID, first!.id)).toBe(true);
    expect(composerDraft(ID).text).toBe("first draft");
    expect(composerDraft(ID).images).toEqual([img]);
    // The second draft was automatically stashed instead of overwritten.
    expect(useAgents.getState().stashes).toHaveLength(1);
    expect(useAgents.getState().stashes[0]!.text).toBe("second draft");

    deleteStashedPrompt(useAgents.getState().stashes[0]!.id);
    expect(useAgents.getState().stashes).toHaveLength(0);
    expect(loadSavedStashes()).toHaveLength(0);
  });

  it("exposes Stash Draft in the Add Context menu and restores via the Stashed Prompts popover", async () => {
    render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "stash me");
    expect(screen.queryByRole("button", { name: "Stashed Prompts" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stash Draft" }));
    expect(textOf(box)).toBe("");

    const stashButton = screen.getByRole("button", { name: "Stashed Prompts" });
    expect(stashButton).toHaveTextContent("1");
    fireEvent.click(stashButton);
    const dialog = await screen.findByRole("dialog", { name: "Stashed Prompts" });
    fireEvent.click(within(dialog).getByRole("button", { name: /stash me/ }));
    expect(textOf(box)).toBe("stash me");
    expect(screen.queryByRole("button", { name: "Stashed Prompts" })).toBeNull();
  });
});

describe("Composer # PR and @ Session completions", () => {
  it("parses # PR triggers without interfering with @# symbols", () => {
    expect(completionAt("check #12", 9)).toEqual({ kind: "pr", query: "12", from: 6, to: 9 });
    expect(completionAt("check @#Foo", 11)).toEqual({ kind: "file", query: "#Foo", from: 6, to: 11 });
    expect(completionAt("# Heading", 9)).toBeNull();
  });

  it("completes GitHub PRs on # and inserts the PR URL", async () => {
    const pr: PullRequestSummary = {
      number: 42,
      title: "Redesign composer UX",
      author: "thomas",
      state: "open",
      isDraft: false,
      headRef: "composer_ux",
      baseRef: "main",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      labels: [],
      reviewDecision: null,
      url: "https://github.com/openidea/idea/pull/42",
      additions: 10,
      deletions: 2,
    };
    ipcMocks.ghPrList.mockResolvedValue({ status: "ok", data: [pr] });
    render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "See #42");
    const list = await screen.findByRole("listbox", { name: "Pull Requests" });
    expect(within(list).getByRole("option")).toHaveTextContent("#42Redesign composer UX");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(textOf(box)).toBe("See https://github.com/openidea/idea/pull/42 ");
  });

  it("completes other sessions on @ and inserts a structured summary block", async () => {
    const otherTask: AgentTask = {
      id: "task-other",
      title: "Fix OAuth refresh",
      provider: "codex",
      status: "ready",
      isolation: "worktree",
      model: null,
      cwd: "/p",
      branch: "fix/oauth-refresh",
      base: "main",
      baseCommit: null,
      error: null,
      createdMs: 1,
      updatedMs: 100,
      config: [],
      commands: [],
      usage: null,
      queue: [],
    };
    useAgents.setState({
      tasks: new Map([[otherTask.id, otherTask]]),
      entries: new Map([
        [
          otherTask.id,
          [
            { type: "user", text: "Refresh token expires early", attachments: [], steered: false },
            { type: "agent", text: "Updated token skew window to 60s." },
          ],
        ],
      ]),
    });
    render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "@oauth");
    const list = await screen.findByRole("listbox", { name: "Files" });
    expect(within(list).getByRole("option")).toHaveTextContent("Fix OAuth refresh");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(textOf(box)).toContain("Session: Fix OAuth refresh (fix/oauth-refresh)"));
    expect(textOf(box)).toContain("Updated token skew window to 60s.");
  });

  it("shortens a session's messages without splitting an emoji or a flag", async () => {
    const otherTask: AgentTask = {
      id: "task-emoji",
      title: "Release notes",
      provider: "codex",
      status: "ready",
      isolation: "local",
      model: null,
      cwd: "/p",
      branch: null,
      base: null,
      baseCommit: null,
      error: null,
      createdMs: 1,
      updatedMs: 100,
      config: [],
      commands: [],
      usage: null,
      queue: [],
    };
    // The excerpt keeps 319 UTF-16 units: the first one ends in the middle of 🚀 (2 units),
    // the second one between the two regional indicators of 🇹🇷 (2 units each).
    const user = `${"a".repeat(318)}🚀 ship it`;
    const agent = `${"b".repeat(317)}🇹🇷 done`;
    useAgents.setState({
      tasks: new Map([[otherTask.id, otherTask]]),
      entries: new Map([
        [
          otherTask.id,
          [
            { type: "user", text: user, attachments: [], steered: false },
            { type: "agent", text: agent },
          ],
        ],
      ]),
    });
    render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "@release");
    await screen.findByRole("listbox", { name: "Files" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(textOf(box)).toContain("Session: Release notes"));
    const text = textOf(box);
    expect(text).toContain(`User: ${"a".repeat(318)}…`);
    expect(text).toContain(`Agent: ${"b".repeat(317)}…`);
    // Neither half an emoji (a lone surrogate) nor half a flag before the ellipsis.
    expect(text).not.toMatch(/[\uD800-\uDBFF]…/);
    expect(text).not.toMatch(/\u{1F1F9}…/u);
  });

  it("skips inserting an async @session reference if the user edited the token while loading", async () => {
    let resolveEntries!: (value: unknown) => void;
    ipcMocks.agentEntries.mockReturnValue(
      new Promise((resolve) => {
        resolveEntries = resolve;
      }),
    );
    const otherTask: AgentTask = {
      id: "task-async",
      title: "Async session",
      provider: "codex",
      status: "ready",
      isolation: "local",
      model: null,
      cwd: "/p",
      branch: null,
      base: null,
      baseCommit: null,
      error: null,
      createdMs: 1,
      updatedMs: 100,
      config: [],
      commands: [],
      usage: null,
      queue: [],
    };
    useAgents.setState({ tasks: new Map([[otherTask.id, otherTask]]) });
    render(
      <Composer
        id={ID}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "@async");
    await screen.findByRole("listbox", { name: "Files" });
    fireEvent.keyDown(box, { key: "Enter" });

    // User deletes and replaces text before agentEntries resolves.
    typeIn(box, "hi");
    await act(async () => {
      resolveEntries({ status: "ok", data: [{ type: "agent", text: "Late answer" }] });
    });
    expect(textOf(box)).toBe("hi");
  });
});

describe("reusable worktree matching and persistence", () => {
  const wtTask = (id: string, cwd: string, projectRoot: string, status: AgentTask["status"] = "ready"): AgentTask => ({
    id,
    title: id,
    provider: "codex",
    status,
    isolation: "worktree",
    model: null,
    cwd,
    branch: `agent/${id}`,
    base: "main",
    baseCommit: null,
    projectRoot,
    error: null,
    createdMs: 1,
    updatedMs: 100,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  });

  it("never falls back to deleted worktrees when vcsWorktrees loaded empty, and matches Windows/subdir paths", () => {
    const winTask = wtTask("t1", "C:\\Users\\me\\wt\\feat-1\\packages\\app", "C:\\repo\\packages\\app");
    // Loaded empty live worktrees -> must return [] instead of offering deleted worktrees.
    expect(selectReusableWorktrees([winTask], [], true, "c:/repo/packages/app", "")).toEqual([]);

    // Live worktree with forward slashes and lowercase drive matches subdir task with backslashes.
    const live = [
      { path: "c:/repo", branch: "main", head: "abc", main: true, detached: false, locked: false, prunable: false },
      {
        path: "c:/Users/me/wt/feat-1",
        branch: "feat/live",
        head: "def",
        main: false,
        detached: false,
        locked: false,
        prunable: false,
      },
    ];
    const matched = selectReusableWorktrees([winTask], live, true, "c:/repo/packages/app", "");
    expect(matched).toHaveLength(1);
    expect(matched[0]!.branch).toBe("feat/live");
    expect(normalizeWorktreePath("C:\\wt\\a\\")).toBe("c:/wt/a");

    // `savedDraft` never restores stale `worktreePath` across reloads.
    expect(
      savedDraft({ isolation: "worktree", isolationChosen: true, worktreePath: "/stale/wt" }).worktreePath,
    ).toBeNull();
  });
});

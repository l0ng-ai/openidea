import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import type { FileStatus } from "@/bindings";
import { commands } from "@/platform/ipc";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { applyFilePath, filePathQuery, matchFilePaths } from "../commitFileCompletion";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const runnerOf = (): CommitRunner => ({
  emptyError: false,
  canCommit: true,
  canPush: true,
  run: vi.fn(async () => {}),
});

const contentOf = () => {
  const el = document.querySelector<HTMLElement>('[aria-label="Commit message"]');
  if (!el) throw new Error("message field not rendered");
  return el;
};

const viewOf = (): EditorView => {
  const view = EditorView.findFromDOM(contentOf());
  if (!view) throw new Error("message field is not an editor");
  return view;
};

function typeDoc(view: EditorView, text: string, caret = text.length) {
  act(() => {
    view.focus();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: caret },
      userEvent: "input.type",
    });
  });
}

const ctrlSpace = (view: EditorView) => fireEvent.keyDown(view.contentDOM, { key: " ", code: "Space", ctrlKey: true });

const FILES: FileStatus[] = [
  {
    path: "/p/src/features/vcs/CommitView.tsx",
    relPath: "src/features/vcs/CommitView.tsx",
    staged: null,
    unstaged: "modified",
    renamedFrom: null,
  },
  {
    path: "/p/src/features/vcs/store.ts",
    relPath: "src/features/vcs/store.ts",
    staged: null,
    unstaged: "modified",
    renamedFrom: null,
  },
  {
    path: "/p/README.md",
    relPath: "README.md",
    staged: "modified",
    unstaged: null,
    renamedFrom: null,
  },
];

const AUTHORS = ["Alice Smith <alice@example.com>"];

describe("commitFileCompletion helpers", () => {
  it("takes the path fragment before the caret, empty at a word start", () => {
    expect(filePathQuery("Fix src/app", 11)).toEqual({ replaceFrom: 4, replaceTo: 11, query: "src/app" });
    expect(filePathQuery("Fix ", 4)).toEqual({ replaceFrom: 4, replaceTo: 4, query: "" });
    expect(filePathQuery("Fix", 3)).toEqual({ replaceFrom: 0, replaceTo: 3, query: "Fix" });
    expect(filePathQuery("", 0)).toEqual({ replaceFrom: 0, replaceTo: 0, query: "" });
  });

  it("stops the fragment at characters a path cannot contain", () => {
    const text = "Use src/app.tsx, then";
    const q = filePathQuery(text, text.indexOf(","))!;
    expect(q).toEqual({ replaceFrom: 4, replaceTo: text.indexOf(","), query: "src/app.tsx" });
  });

  it("rejects prose-length fragments", () => {
    const long = "a".repeat(201);
    expect(filePathQuery(long, long.length)).toBeNull();
    const ok = "a".repeat(200);
    expect(filePathQuery(ok, ok.length)).not.toBeNull();
  });

  it("replaces the fragment with the path and puts the caret after it", () => {
    const text = "Rewrite store in ";
    const q = filePathQuery(text, 13)!;
    const applied = applyFilePath(text, q, "src/features/vcs/store.ts");
    expect(applied.text).toBe("Rewrite src/features/vcs/store.ts in ");
    expect(applied.caret).toBe("Rewrite src/features/vcs/store.ts".length);
    expect(applied.insert).toBe("src/features/vcs/store.ts");
  });

  it("ranks file-name hits above directory hits and keeps a stable order", () => {
    const paths = ["docs/store.md", "src/views/Store.tsx", "src/features/vcs/store.ts", "src/store/index.ts"];
    expect(matchFilePaths(paths, "store").map((s) => s.path)).toEqual([
      "docs/store.md",
      "src/features/vcs/store.ts",
      "src/views/Store.tsx",
      "src/store/index.ts",
    ]);
  });

  it("lists every path with no matches for an empty query", () => {
    expect(matchFilePaths(["b.ts", "a.ts", "b.ts"], "").map((s) => s.path)).toEqual(["a.ts", "b.ts"]);
    expect(matchFilePaths(["src/App.tsx"], "zzz")).toEqual([]);
  });
});

describe("Commit message file-name completion (#10539)", () => {
  beforeEach(() => {
    localStorage.clear();
    useVcs.setState({
      available: true,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      kinds: { "/p": "git" },
      status: FILES,
    });
    useCommit.setState({ message: "", amend: false, amendPreview: null, author: "", checks: new Map() });
    vi.spyOn(commands, "vcsLogUsers").mockResolvedValue({ status: "ok", data: AUTHORS });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["fix()", "fix"],
    ["fix[]", "fix"],
    ["fix{}", "fix"],
    ["fix(x)", "fixx)"],
    ["fix(]", "fix]"],
  ])("handles Backspace inside %s in the commit message (#14140)", (message, expected) => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    typeDoc(view, message, 4);
    fireEvent.keyDown(view.contentDOM, { key: "Backspace", code: "Backspace" });
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(3);
    expect(useCommit.getState().message).toBe(expected);
  });

  it("automatically offers filename prefixes at five characters without taking Enter", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    typeDoc(view, "Fix ommit");
    expect(screen.queryByRole("listbox")).toBeNull();
    typeDoc(view, "Fix comm");
    expect(screen.queryByRole("listbox")).toBeNull();
    typeDoc(view, "Fix commi");
    const list = await screen.findByRole("listbox", { name: "Included files" });
    expect(view.contentDOM).toHaveAttribute("aria-controls", list.id);
    expect(view.contentDOM).not.toHaveAttribute("aria-activedescendant");
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("Fix commi\n");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("selects an automatic suggestion with the keyboard and replaces just the prefix", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    typeDoc(view, "Fix Commi now", 9);
    const file = await screen.findByRole("option", { name: "CommitView.tsx" });
    fireEvent.keyDown(view.contentDOM, { key: "ArrowDown" });
    expect(view.contentDOM).toHaveAttribute("aria-activedescendant", file.id);
    expect(file).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(view.contentDOM, { key: "Tab" });
    expect(view.state.doc.toString()).toBe("Fix CommitView.tsx now");
    expect(view.contentDOM).not.toHaveAttribute("aria-controls");
    expect(view.contentDOM).not.toHaveAttribute("aria-activedescendant");
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("ends explicit completion on the next word and ignores excluded files while typing", () => {
    useCommit.setState({ checks: new Map([[FILES[0]!.path, "none"]]) });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    typeDoc(view, "Commi");
    expect(screen.queryByRole("listbox")).toBeNull();
    typeDoc(view, "Re");
    ctrlSpace(view);
    expect(screen.getByRole("listbox")).toBeTruthy();
    typeDoc(view, "Re ");
    expect(screen.queryByRole("listbox")).toBeNull();
    typeDoc(view, "Re s");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("opens the changed-file list on Ctrl+Space, narrows on typing, and inserts the relative path", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Rewrite ");
    ctrlSpace(view);
    const listbox = await screen.findByRole("listbox", { name: "Included files" });
    expect(listbox).toBeTruthy();
    expect(screen.getByRole("option", { name: FILES[0]!.relPath })).toBeTruthy();
    expect(screen.getByRole("option", { name: FILES[1]!.relPath })).toBeTruthy();
    expect(screen.getByRole("option", { name: FILES[2]!.relPath })).toBeTruthy();

    // Narrow the open list by typing.
    typeDoc(view, "Rewrite store");
    await vi.waitFor(() => {
      expect(screen.queryByRole("option", { name: FILES[0]!.relPath })).toBeNull();
      expect(screen.getByRole("option", { name: FILES[1]!.relPath })).toBeTruthy();
    });

    // Accept via Enter.
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(useCommit.getState().message).toBe("Rewrite src/features/vcs/store.ts");
    expect(view.state.doc.toString()).toBe("Rewrite src/features/vcs/store.ts");
    expect(screen.queryByRole("listbox", { name: "Included files" })).toBeNull();
  });

  it("dismisses with Escape without inserting and keeps the field focused", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "README");
    ctrlSpace(view);
    await screen.findByRole("option", { name: FILES[2]!.relPath });
    expect(view.contentDOM).toHaveAttribute("aria-controls");

    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Included files" })).toBeNull();
    expect(view.contentDOM).not.toHaveAttribute("aria-controls");
    expect(document.activeElement).toBe(view.contentDOM);
    expect(view.state.doc.toString()).toBe("README");
    expect(useCommit.getState().message).toBe("README");
  });

  it("offers only the changes the commit includes", async () => {
    useCommit.setState({ checks: new Map([[FILES[1]!.path, "none"]]) });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "See ");
    ctrlSpace(view);
    const listbox = await screen.findByRole("listbox", { name: "Included files" });
    expect(listbox).toBeTruthy();
    expect(screen.getByRole("option", { name: FILES[0]!.relPath })).toBeTruthy();
    expect(screen.getByRole("option", { name: FILES[2]!.relPath })).toBeTruthy();
    expect(screen.queryByRole("option", { name: FILES[1]!.relPath })).toBeNull();
  });

  it("leaves Ctrl+Space after a trailer prefix to the author list", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Fix crash\n\nCo-authored-by: ");
    ctrlSpace(view);
    await screen.findByRole("listbox", { name: "Commit authors" });
    expect(screen.queryByRole("listbox", { name: "Included files" })).toBeNull();
    expect(screen.getByRole("option", { name: AUTHORS[0] })).toBeTruthy();
  });

  it("shows nothing on Ctrl+Space when the commit includes no changes", async () => {
    useVcs.setState({ status: [] });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Empty commit");
    ctrlSpace(view);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("listbox", { name: "Included files" })).toBeNull();
  });
});

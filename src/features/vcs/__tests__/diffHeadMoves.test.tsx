import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { getOriginalDoc, uncollapseUnchanged } from "@codemirror/merge";

/** The repository: file text by commit (`:0` is the index), and the commit HEAD points at. */
const commits: Record<string, string> = {};
let head = "c1";
let working = "";
const textAt = (rev: string) => commits[rev === "HEAD" ? head : rev] ?? "";
/** The base texts the include-in-commit gutter compared the working copy with. */
const hunkBases: string[] = [];
/** The host's answer to a Refresh, while a test holds it back. */
let hostAnswer: Promise<void> | null = null;
let probes = 0;

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    commands: {
      ...real.commands,
      fsProbe: () => {
        probes++;
        return ok({ size: 8, binary: false, tooLarge: false });
      },
      vcsFileAt: (_path: string, rev: string) => ok(textAt(rev)),
      vcsFileMode: () => ok("100644"),
      vcsStagedText: () => ok({ text: textAt(":0"), version: textAt(":0") }),
      vcsDiffHunks: (base: string) => {
        hunkBases.push(base);
        return Promise.resolve([]);
      },
      vcsRefreshRevisionDocuments: async () => {
        await hostAnswer;
        hostRefresh();
        return ok(null);
      },
    },
  };
});

import { _provideDocumentAttacher } from "@/editor/api";
import { createMemoryBackend, type MemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager, useDocMeta } from "@/editor/core/model/document";
import { useProject } from "@/platform/project";
import { DiffEditor } from "../DiffEditor";
import { ContextMenuHost } from "@/ui";
import { diffInput, type DiffData } from "../diffInput";
import { stagedDocumentAtPath } from "../stagedDocument";
import { useVcs } from "../store";

/** The `revision` a `git-revision:` URI names. */
const revisionOf = (uri: string): string => {
  const hex = uri.slice("git-revision:".length).split("/")[0]!;
  const json = new TextDecoder().decode(new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16))));
  return (JSON.parse(json) as { revision: string }).revision;
};

let manager: DocumentManager;
let backend: MemoryBackend;
/** The editor's handler of the host's `docEncoding` events. */
let encodingChanged: Parameters<NonNullable<MemoryBackend["onEncoding"]>>[0] | null = null;

/** A revision's text as a document holds it, and its line separator. */
const lf = (text: string) => text.replace(/\r\n/g, "\n");
const eolOf = (text: string) => (text.includes("\r\n") ? ("crLf" as const) : ("lf" as const));

/**
 * The host's refresh of revision documents: an open one of a revision that moves takes the text
 * the revision names now, patched in place as a minimal change; one of a commit id is never read
 * again.
 */
function hostRefresh() {
  for (const doc of [...backend.docs.values()]) {
    if (!doc.path.startsWith("git-revision:")) continue;
    const revision = revisionOf(doc.path);
    if (/^[0-9a-f]{40}$/.test(revision)) continue;
    const [from, raw] = [doc.text, textAt(revision)];
    const text = lf(raw);
    if (eolOf(raw) !== doc.lineEnding) {
      doc.lineEnding = eolOf(raw);
      encodingChanged?.({ doc: doc.id, encoding: "utf-8", hasBom: false, lineEnding: doc.lineEnding });
    }
    if (text === from) continue;
    let start = 0;
    while (start < from.length && from[start] === text[start]) start++;
    let end = 0;
    while (end < from.length - start && end < text.length - start && from.at(-1 - end) === text.at(-1 - end)) end++;
    backend.patch(doc.id, [{ from: start, to: from.length - end, insert: text.slice(start, text.length - end) }]);
  }
}

/** A commit made outside the IDE (a shell, an agent): HEAD moves on to `text`. */
const commitOutside = (text: string) => {
  commits.c2 = text;
  head = "c2";
};

/** What follows a repository change: the VCS store's refresh, and the host's refresh pass. */
const repositoryChanged = () => {
  act(() =>
    useVcs.setState((s) => ({
      heads: { "/p": { ...s.heads["/p"]!, headCommit: head } },
      version: s.version + 1,
    })),
  );
  act(() => hostRefresh());
};

const editors = () => [...document.querySelectorAll<HTMLElement>(".cm-editor")].map((e) => EditorView.findFromDOM(e)!);
const leftText = () => {
  const pane = document.querySelector<HTMLElement>(".cm-mergeViewEditor .cm-editor");
  return pane ? EditorView.findFromDOM(pane)?.state.doc.toString() : undefined;
};
const counter = () => screen.getByRole("toolbar", { name: "Diff" }).parentElement!.textContent ?? "";

const diff = (mode: "split" | "unified", left: DiffData["left"] = { type: "rev", rev: "HEAD" }) =>
  diffInput({ path: "/p/a.ts", left, right: { type: "worktree" }, mode });

const lines = (n: number, edit: (i: number) => string | null = () => null) =>
  Array.from({ length: n }, (_, i) => `${edit(i + 1) ?? `line ${i + 1}`}\n`).join("");

describe("a revision ↔ Your version diff when the revision moves", () => {
  const before = useVcs.getState();
  beforeEach(() => {
    localStorage.clear();
    hunkBases.length = 0;
    hostAnswer = null;
    for (const id of Object.keys(commits)) delete commits[id];
    head = "c1";
    backend = createMemoryBackend();
    const openVirtual = backend.openVirtual.bind(backend);
    // As `doc_open_virtual`: the revision is read when its document opens.
    backend.openVirtual = async (uri) => {
      if ([...backend.docs.values()].some((d) => d.path === uri)) return openVirtual(uri);
      const raw = textAt(revisionOf(uri));
      backend.files.set(uri, lf(raw));
      const info = await openVirtual(uri);
      backend.docs.get(info.id)!.lineEnding = eolOf(raw);
      return { ...info, lineEnding: eolOf(raw) };
    };
    encodingChanged = null;
    backend.onEncoding = (handler) => {
      encodingChanged = handler;
      return () => (encodingChanged = null);
    };
    manager = new DocumentManager(backend, { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() });
    manager.start();
    _provideDocumentAttacher((p, options) => attachDocument(manager, p, options));
    useVcs.setState({
      roots: ["/p"],
      heads: {
        "/p": {
          head: "main",
          headCommit: "c1",
          shallow: false,
          interactiveRebase: false,
          lfs: false,
          uninitializedSubmodules: [],
        },
      },
    } as Partial<ReturnType<typeof useVcs.getState>>);
  });
  afterEach(() => {
    cleanup();
    manager.stop();
    _provideDocumentAttacher(null);
    useDocMeta.setState({}, true);
    useProject.setState({ project: null } as never);
    useVcs.setState({ roots: before.roots, heads: before.heads, status: before.status, kinds: before.kinds });
  });

  const start = (commit: string, workingText: string) => {
    commits.c1 = commit;
    working = workingText;
    backend.files.set("/p/a.ts", working);
  };

  it("side by side: shows the new text and count, and keeps the working pane as it is", async () => {
    start(
      lines(40),
      lines(40, (i) => (i === 10 || i === 35 ? `changed ${i}` : null)),
    );
    render(<DiffEditor input={diff("split")} />);
    await waitFor(() => expect(leftText()).toBe(commits.c1));
    await waitFor(() => expect(counter()).toContain("2 differences"));
    const [left, right] = editors() as [EditorView, EditorView];
    // Lines 1–6 and 14–31 are collapsed; the user expands the first run and edits without saving.
    expect(right.dom.querySelectorAll(".cm-collapsedLines")).toHaveLength(2);
    act(() => right.dispatch({ effects: uncollapseUnchanged.of(0) }));
    expect(right.dom.querySelectorAll(".cm-collapsedLines")).toHaveLength(1);
    const leftCollapsed = left.dom.querySelectorAll(".cm-collapsedLines").length;
    expect(leftCollapsed).toBeGreaterThan(0);
    const line35 = right.state.doc.line(35);
    act(() => right.dispatch({ changes: { from: line35.to, insert: "!" } }));
    const selection = { anchor: right.state.doc.line(11).from, head: right.state.doc.line(12).to };
    act(() => right.dispatch({ selection }));
    act(() => right.focus());
    const focused = right.hasFocus;

    // Only the first change is committed.
    commitOutside(lines(40, (i) => (i === 10 ? `changed ${i}` : null)));
    repositoryChanged();

    await waitFor(() => expect(leftText()).toBe(commits.c2));
    await waitFor(() => expect(counter()).toContain("1 difference"));
    expect(editors()[1]).toBe(right);
    expect(right.dom.isConnected).toBe(true);
    expect(right.state.selection.main).toMatchObject({ anchor: selection.anchor, head: selection.head });
    expect(right.hasFocus).toBe(focused);
    expect(right.state.doc.line(35).text).toBe("changed 35!");
    expect(right.dom.querySelectorAll(".cm-collapsedLines")).toHaveLength(1);
    expect(right.state.doc.lineAt(right.posAtDOM(right.dom.querySelector(".cm-collapsedLines")!)).number).toBe(14);
    // The revision pane changed at line 10 only: its runs of unchanged lines stay as they were.
    expect(editors()[0]).toBe(left);
    expect(left.dom.querySelectorAll(".cm-collapsedLines")).toHaveLength(leftCollapsed);
  });

  it("unified: the deleted lines follow the new text, and the view stays", async () => {
    start("one\n", "one\ntwo\n");
    render(<DiffEditor input={diff("unified")} />);
    await waitFor(() => expect(counter()).toContain("1 difference"));
    const [view] = editors();
    act(() => view!.dispatch({ selection: { anchor: 5 } }));

    commitOutside("one\ntwo\n");
    repositoryChanged();

    await waitFor(() => expect(getOriginalDoc(view!.state).toString()).toBe("one\ntwo\n"));
    await waitFor(() => expect(counter()).toContain("Contents are identical"));
    expect(editors()[0]).toBe(view);
    expect(view!.state.selection.main.head).toBe(5);
  });

  it("a commit that changes only the line separators takes the line separator notice away", async () => {
    start("one\r\n", "one\n");
    render(<DiffEditor input={diff("split")} />);
    await waitFor(() => expect(counter()).toContain("Contents differ only in line separators"));

    commitOutside("one\n");
    act(() => useVcs.setState((s) => ({ version: s.version + 1 })));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    // The host's read comes after the window's own refresh has settled.
    act(() => hostRefresh());

    await waitFor(() => expect(counter()).toContain("Contents are identical"));
  });

  it("Refresh asks the host to read the revision again", async () => {
    start("one\n", "one\ntwo\n");
    render(
      <>
        <DiffEditor input={diff("split")} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(leftText()).toBe("one\n"));

    // No repository event reached the window (a missed watcher event): Refresh is the way back.
    commitOutside("one\ntwo\n");
    fireEvent.contextMenu(screen.getByRole("region", { name: /a.ts/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));

    await waitFor(() => expect(leftText()).toBe("one\ntwo\n"));
    await waitFor(() => expect(counter()).toContain("Contents are identical"));
  });

  it("Refresh reloads the sides only after a slow host has read the revision", async () => {
    start("one\n", "one\ntwo\n");
    render(
      <>
        <DiffEditor input={diff("split")} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(leftText()).toBe("one\n"));
    await waitFor(() => expect(counter()).toContain("1 difference"));
    let answer = () => {};
    hostAnswer = new Promise((resolve) => (answer = resolve));
    const loaded = probes;

    commitOutside("one\ntwo\n");
    fireEvent.contextMenu(screen.getByRole("region", { name: /a.ts/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    const reloadedEarly = probes - loaded;
    await act(async () => answer());

    await waitFor(() => expect(leftText()).toBe("one\ntwo\n"));
    await waitFor(() => expect(counter()).toContain("Contents are identical"));
    expect(reloadedEarly).toBe(0);
    await waitFor(() => expect(probes).toBeGreaterThan(loaded));
  });

  it("Refresh still reloads the sides when the host cannot read the revision", async () => {
    start("one\n", "one\ntwo\n");
    render(
      <>
        <DiffEditor input={diff("split")} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(counter()).toContain("1 difference"));
    let rejectHost: (reason: Error) => void = () => {};
    hostAnswer = new Promise((_, reject) => {
      rejectHost = reject;
    });
    const loaded = probes;

    fireEvent.contextMenu(screen.getByRole("region", { name: /a.ts/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));
    await act(async () => rejectHost(new Error("no project")));

    await waitFor(() => expect(probes).toBeGreaterThan(loaded));
    expect(leftText()).toBe("one\n");
  });

  it.each(["split", "unified"] as const)("keeps the %s caret when the last change is committed", async (mode) => {
    const status = [
      { path: "/p/a.ts", relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null },
    ] as const;
    useVcs.setState({ status: [...status] });
    start("one\n", "one\ntwo\n");
    render(<DiffEditor input={diff(mode)} />);
    await waitFor(() => expect(counter()).toContain("1 difference"));
    const pane = editors().at(-1)!;
    act(() => pane.dispatch({ selection: { anchor: 5 } }));

    commitOutside("one\ntwo\n");
    repositoryChanged();
    act(() => useVcs.setState({ status: [] }));
    await waitFor(() => expect(counter()).toContain("Contents are identical"));
    expect(editors().at(-1) === pane).toBe(true);
    expect(pane.state.selection.main.head).toBe(5);
    act(() => useVcs.setState({ status: [...status] }));
    expect(editors().at(-1) === pane).toBe(true);
  });

  it("the include-in-commit gutter compares with the new HEAD", async () => {
    useVcs.setState({
      kinds: { "/p": "git" },
      status: [{ path: "/p/a.ts", relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null }],
    } as Partial<ReturnType<typeof useVcs.getState>>);
    start("one\n", "one\ntwo\nthree\n");
    render(<DiffEditor input={diff("split")} />);
    await waitFor(() => expect(hunkBases).toContain("one\n"));

    // A part of the change is committed outside the IDE (`git add -p`, then a commit).
    commitOutside("one\ntwo\n");
    repositoryChanged();

    await waitFor(() => expect(hunkBases.at(-1)).toBe("one\ntwo\n"));
  });

  it("an index side stays the staged document's, through an index change and a layout switch", async () => {
    useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
    commits[":0"] = "one\n";
    start("one\n", "one\ntwo\nthree\n");
    const index = { type: "rev", rev: ":0", label: "Index" } as const;
    const { rerender } = render(<DiffEditor input={diff("split", index)} />);
    await waitFor(() => expect(leftText()).toBe("one\n"));

    // `git add -p` outside the IDE stages a part of the change.
    commits[":0"] = "one\ntwo\n";
    repositoryChanged();
    await waitFor(() => expect(leftText()).toBe("one\ntwo\n"));
    rerender(<DiffEditor input={diff("unified", index)} />);
    await waitFor(() => expect(document.querySelector(".cm-mergeViewEditor")).toBeNull());
    rerender(<DiffEditor input={diff("split", index)} />);

    await waitFor(() => expect(leftText()).toBe("one\ntwo\n"));
    expect(stagedDocumentAtPath("/p/a.ts")?.status.getState().text).toBe(leftText());
    expect([...backend.docs.values()].filter((d) => d.path.startsWith("git-revision:"))).toEqual([]);
  });
});

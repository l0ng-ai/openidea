import { afterEach, describe, expect, it, vi } from "vitest";
import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import type { FileMatches, SearchQuery } from "@/platform/ipc";
import { buildFindTree } from "../find/findTree";
import type { FindDeps } from "../find/session";
import {
  closeFindTab,
  disposeFindWindow,
  openEditorResults,
  openInFindWindow,
  pinFindTab,
  rerunFindTab,
  useFindWindow,
} from "../find/windowStore";

const q = (pattern: string): SearchQuery => ({
  pattern,
  isRegex: false,
  caseSensitive: false,
  wholeWord: false,
  include: [],
  exclude: [],
  scope: { kind: "project" },
  maxMatches: 100,
});

const deps: FindDeps = {
  validate: async () => {},
  start: async () => null,
  cancel: () => {},
  nextRequestId: () => 1,
};

const file = (rel: string): FileMatches => ({
  path: `/p/${rel}`,
  relPath: rel,
  matches: [{ line: 0, text: "foo", ranges: [[0, 3]], textOffset: 0 }],
});

afterEach(disposeFindWindow);

describe("Find tool window tabs", () => {
  it("take the tool window and its stripe button away with the last one", () => {
    const hide = vi.fn();
    provideToolWindowService({ show: vi.fn(), hide } as unknown as ToolWindowService);
    const a = openInFindWindow(q("a"), "a", { deps });
    pinFindTab(a, true);
    const b = openInFindWindow(q("b"), "b", { deps });
    closeFindTab(a);
    expect(hide).not.toHaveBeenCalled();
    closeFindTab(b);
    expect(hide).toHaveBeenCalledWith("find", { removeFromStripe: true });
  });

  it("reuses the selected tab unless it is pinned", () => {
    const a = openInFindWindow(q("a"), "a", { deps });
    const b = openInFindWindow(q("b"), "b", { deps });
    expect(useFindWindow.getState().tabs.map((t) => t.title)).toEqual(["b"]);
    expect(useFindWindow.getState().active).toBe(b);
    expect(b).not.toBe(a);

    pinFindTab(b, true);
    const c = openInFindWindow(q("c"), "c", { deps });
    expect(useFindWindow.getState().tabs.map((t) => t.title)).toEqual(["b", "c"]);
    expect(useFindWindow.getState().active).toBe(c);

    // Selecting the pinned tab again opens the next search beside it.
    useFindWindow.setState({ active: b });
    openInFindWindow(q("d"), "d", { deps });
    expect(useFindWindow.getState().tabs.map((t) => t.title)).toEqual(["b", "c", "d"]);
  });

  it("keeps the selected tab with IDEA's Open results in new tab", () => {
    openInFindWindow(q("a"), "a", { deps });
    const b = openInFindWindow(q("b"), "b", { deps, newTab: true });
    expect(useFindWindow.getState().tabs.map((t) => t.title)).toEqual(["a", "b"]);
    expect(useFindWindow.getState().active).toBe(b);
  });
});

describe("Find tool window tab limit", () => {
  const titles = () => useFindWindow.getState().tabs.map((t) => t.title);
  const running = () => {
    const cancelled: number[] = [];
    let next = 0;
    const tracked: FindDeps = {
      validate: async () => {},
      start: () => new Promise(() => {}),
      cancel: (request) => void cancelled.push(request),
      nextRequestId: () => ++next,
    };
    return { tracked, cancelled };
  };

  it("drops the oldest unpinned tab, not a pinned one", async () => {
    const { tracked, cancelled } = running();
    const started = () => new Promise((r) => setTimeout(r, 0));
    pinFindTab(openInFindWindow(q("p"), "pinned", { deps: tracked }), true);
    await started();
    for (let i = 1; i <= 8; i++) {
      openInFindWindow(q(`o${i}`), `other-${i}`, { deps: tracked, newTab: true });
      // oxlint-disable-next-line no-await-in-loop -- each search gets its request before the next tab opens
      await started();
    }
    expect(titles()).toEqual(["pinned", ...[2, 3, 4, 5, 6, 7, 8].map((i) => `other-${i}`)]);
    expect(useFindWindow.getState().tabs[0]?.pinned).toBe(true);
    expect(cancelled).toEqual([2]);
  });

  it("keeps the selected tab too when opening in a new tab", () => {
    const tabs = Array.from({ length: 8 }, (_, i) => openInFindWindow(q(`t${i}`), `t${i}`, { deps, newTab: true }));
    pinFindTab(tabs[0]!, true);
    useFindWindow.setState({ active: tabs[1]! });
    openInFindWindow(q("n"), "n", { deps, newTab: true });
    expect(titles()).toEqual(["t0", "t1", "t3", "t4", "t5", "t6", "t7", "n"]);
  });

  it("drops the earliest unpinned search, not one that reused an earlier tab's place", () => {
    const tabs = Array.from({ length: 8 }, (_, i) => openInFindWindow(q(`t${i}`), `t${i}`, { deps, newTab: true }));
    pinFindTab(tabs[0]!, true);
    useFindWindow.setState({ active: tabs[1]! });
    openInFindWindow(q("r"), "reused", { deps });
    useFindWindow.setState({ active: tabs[0]! });
    openInFindWindow(q("n"), "n", { deps });
    expect(titles()).toEqual(["t0", "reused", "t3", "t4", "t5", "t6", "t7", "n"]);
  });

  it("drops the selected unpinned tab before a pinned one when it is the last unpinned", () => {
    const tabs = Array.from({ length: 8 }, (_, i) => openInFindWindow(q(`t${i}`), `t${i}`, { deps, newTab: true }));
    for (const t of tabs) if (t !== tabs[3]) pinFindTab(t, true);
    useFindWindow.setState({ active: tabs[3]! });
    openInFindWindow(q("n"), "n", { deps, newTab: true });
    expect(titles()).toEqual(["t0", "t1", "t2", "t4", "t5", "t6", "t7", "n"]);
  });

  it("drops the oldest tab when none is pinned, or all of them are", async () => {
    for (let i = 1; i <= 9; i++) openInFindWindow(q(`a${i}`), `a${i}`, { deps, newTab: true });
    expect(titles()).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((i) => `a${i}`));

    for (const t of useFindWindow.getState().tabs) pinFindTab(t.id, true);
    openInFindWindow(q("b"), "b", { deps, newTab: true });
    expect(titles()).toEqual([3, 4, 5, 6, 7, 8, 9].map((i) => `a${i}`).concat("b"));
  });
});

describe("buildFindTree", () => {
  const files = [file("src/b.ts"), file("a.ts"), file("src/a.ts")];

  it("lists files flat by path by default", () => {
    const roots = buildFindTree(files);
    expect(roots.map((n) => n.kind)).toEqual(["file", "file", "file"]);
    expect(roots.map((n) => n.key)).toEqual(["f:/p/a.ts", "f:/p/src/a.ts", "f:/p/src/b.ts"]);
  });

  it("keeps each window of a long line as its own node", () => {
    const long = file("min.js");
    long.matches.push({ ...long.matches[0]!, textOffset: 2000 });
    const [f] = buildFindTree([long]);
    const children = f?.kind === "file" ? f.children : [];
    expect(new Set(children.map((n) => n.key)).size).toBe(2);
  });

  it("groups files by directory on request", () => {
    const roots = buildFindTree(files, true);
    expect(roots.map((n) => (n.kind === "dir" ? [n.label, n.count] : n.kind))).toEqual([
      ["/", 1],
      ["src", 2],
    ]);
  });
});

describe("editor-backed Find results", () => {
  it("uses the shared session and recomputes live results on rerun without IPC", async () => {
    const current = file("unsaved.ts");
    current.matches[0]!.text = "foo foo";
    current.matches[0]!.ranges.push([4, 7]);
    const read = vi.fn(() => current);
    const id = openEditorResults({ title: "Occurrences of 'foo'", query: q("foo"), read });
    await vi.waitFor(() => expect(useFindWindow.getState().tabs[0]?.state.status).toBe("done"));
    expect(useFindWindow.getState().tabs[0]?.state.files).toEqual([current]);
    expect(useFindWindow.getState().tabs[0]?.state.matchCount).toBe(2);
    const tree = buildFindTree(useFindWindow.getState().tabs[0]!.state.files);
    expect(tree[0]).toMatchObject({ kind: "file", count: 2 });
    read.mockReturnValue({ ...file("unsaved.ts"), matches: [] });
    rerunFindTab(id);
    await vi.waitFor(() => expect(useFindWindow.getState().tabs[0]?.state.files).toEqual([]));
    expect(read).toHaveBeenCalledTimes(2);
    expect(useFindWindow.getState().tabs[0]?.state.summary?.matches).toBe(0);
  });
});

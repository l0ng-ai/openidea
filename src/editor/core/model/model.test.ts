import { describe, expect, it } from "vitest";
import {
  changeSplitOrientation,
  closeAll,
  closeKey,
  closeOthers,
  closeTab,
  closeToLeft,
  closeToRight,
  closeUnmodified,
  cycleTab,
  findTab,
  groupTabs,
  initialTabsState,
  moveTab,
  openTab,
  paneIds,
  promoteTab,
  reopenClosed,
  sortTabs,
  splitPane,
  tabOptions,
  togglePin,
  unsplitAll,
  type Tab,
  type TabsState,
} from "./tabs";
import { movedPath } from "@/platform/fileOps";
import { NavigationHistory } from "./navHistory";
import { emptyStack, extendSelection, shrinkSelection } from "./selectionStack";
import { humpLeft, humpRight, wordEndRight, wordStartLeft } from "./camelHumps";

const file = (path: string) => ({ kind: "file", key: `file:${path}`, path });
const labels = (s: TabsState, pane = s.activePane) =>
  s.panes[pane]!.tabs.map((t) => `${t.input.path}${t.preview ? "*" : ""}${t.pinned ? "^" : ""}`);
const active = (s: TabsState) => {
  const p = s.panes[s.activePane]!;
  return p.tabs.find((t) => t.id === p.active)?.input.path;
};

function open(s: TabsState, path: string, opts = {}) {
  return openTab(s, s.activePane, file(path), opts).state;
}

describe("tab model", () => {
  it("opens new tabs right of the active one and reuses existing tabs", () => {
    let s = initialTabsState();
    s = open(s, "a");
    s = open(s, "b");
    s = open(s, "c");
    s = openTab(s, s.activePane, file("a")).state;
    s = open(s, "d");
    expect(labels(s)).toEqual(["a", "d", "b", "c"]);
    expect(active(s)).toBe("d");
  });

  it("keeps a single preview tab that the next preview replaces", () => {
    let s = initialTabsState();
    s = open(s, "a");
    s = open(s, "p1", { preview: true });
    s = open(s, "p2", { preview: true });
    expect(labels(s)).toEqual(["a", "p2*"]);
    // Opening explicitly (or editing) promotes the preview.
    s = open(s, "p2");
    expect(labels(s)).toEqual(["a", "p2"]);
    s = open(s, "p3", { preview: true });
    const tab = s.panes[s.activePane]!.tabs.find((t) => t.preview)!;
    s = promoteTab(s, s.activePane, tab.id);
    expect(labels(s)).toEqual(["a", "p2", "p3"]);
  });

  it("pins tabs to the front and protects them from bulk close", () => {
    let s = initialTabsState();
    for (const p of ["a", "b", "c", "d"]) s = open(s, p);
    const pane = s.panes[s.activePane]!;
    const c = pane.tabs[2]!;
    s = togglePin(s, s.activePane, c.id);
    expect(labels(s)).toEqual(["c^", "a", "b", "d"]);
    const b = s.panes[s.activePane]!.tabs[2]!;
    s = closeOthers(s, s.activePane, b.id);
    expect(labels(s)).toEqual(["c^", "b"]);
    expect(active(s)).toBe("b");
    s = open(s, "e");
    s = closeToRight(s, s.activePane, s.panes[s.activePane]!.tabs[0]!.id);
    expect(labels(s)).toEqual(["c^"]);
    s = open(s, "f");
    s = closeAll(s, s.activePane, true);
    expect(labels(s)).toEqual(["c^"]);
    s = closeAll(s, s.activePane);
    expect(labels(s)).toEqual([]);
  });

  it("closes tabs to the left and unmodified tabs, keeping pinned ones", () => {
    let s = initialTabsState();
    for (const p of ["a", "b", "c", "d"]) s = open(s, p);
    s = togglePin(s, s.activePane, s.panes[s.activePane]!.tabs[0]!.id);
    s = closeToLeft(s, s.activePane, s.panes[s.activePane]!.tabs[2]!.id);
    expect(labels(s)).toEqual(["a^", "c", "d"]);
    s = open(s, "e");
    s = closeUnmodified(s, s.activePane, (t) => t.input.path === "d");
    expect(labels(s)).toEqual(["a^", "d"]);
  });

  it("activates the left neighbour when closing the active tab (IDEA default)", () => {
    let s = initialTabsState();
    for (const p of ["a", "b", "c"]) s = open(s, p);
    s = openTab(s, s.activePane, file("a")).state;
    s = openTab(s, s.activePane, file("c")).state;
    s = closeTab(s, s.activePane, findTab(s, "file:c")!.tab.id);
    expect(active(s)).toBe("b");
    // The first tab has no left neighbour: the right one.
    s = openTab(s, s.activePane, file("a")).state;
    s = closeTab(s, s.activePane, findTab(s, "file:a")!.tab.id);
    expect(active(s)).toBe("b");
  });

  it("activates the most recently used tab when closing the active one if set", () => {
    tabOptions.activateOnClose = "mru";
    try {
      let s = initialTabsState();
      for (const p of ["a", "b", "c"]) s = open(s, p);
      s = openTab(s, s.activePane, file("a")).state;
      s = openTab(s, s.activePane, file("c")).state;
      const c = findTab(s, "file:c")!.tab;
      s = closeTab(s, s.activePane, c.id);
      expect(active(s)).toBe("a");
    } finally {
      tabOptions.activateOnClose = "left";
    }
  });

  it("closes the preview tab when a regular tab opens", () => {
    let s = initialTabsState();
    s = open(s, "a");
    s = open(s, "p", { preview: true });
    s = open(s, "b");
    expect(labels(s)).toEqual(["a", "b"]);
    expect(active(s)).toBe("b");
    expect(s.panes[s.activePane]!.mru).toHaveLength(2);
    // Reopening an existing regular tab keeps the preview.
    s = open(s, "q", { preview: true });
    s = open(s, "a");
    expect(labels(s)).toEqual(["a", "b", "q*"]);
  });

  it("reopens closed tabs at their position, most recent first", () => {
    let s = initialTabsState();
    for (const p of ["a", "b", "c"]) s = open(s, p);
    s = closeTab(s, s.activePane, findTab(s, "file:b")!.tab.id);
    s = closeTab(s, s.activePane, findTab(s, "file:c")!.tab.id);
    s = reopenClosed(s)!.state;
    expect(labels(s)).toEqual(["a", "c"]);
    s = reopenClosed(s)!.state;
    expect(labels(s)).toEqual(["a", "b", "c"]);
    expect(reopenClosed(s)).toBeNull();
  });

  it("skips temporary draft tabs when reopening the last closed file", () => {
    let s = open(initialTabsState(), "notes.md");
    s = closeTab(s, s.activePane, findTab(s, "file:notes.md")!.tab.id);
    const draft = openTab(s, s.activePane, { kind: "draft", key: "draft", skipReopen: true });
    s = closeTab(draft.state, s.activePane, draft.tabId);
    expect(active(reopenClosed(s)!.state)).toBe("notes.md");
  });

  it("splits, moves tabs across panes and collapses empty panes", () => {
    let s = initialTabsState();
    s = open(s, "a");
    s = open(s, "b");
    const first = s.activePane;
    const split = splitPane(s, first, "row");
    s = split.state;
    expect(paneIds(s)).toEqual([first, split.paneId]);
    expect(labels(s, split.paneId)).toEqual(["b"]);
    expect(s.activePane).toBe(split.paneId);
    s = moveTab(s, first, findTab(s, "file:a", first)!.tab.id, split.paneId, 0);
    expect(labels(s, split.paneId)).toEqual(["a", "b"]);
    expect(labels(s, first)).toEqual(["b"]);
    s = closeTab(s, first, s.panes[first]!.tabs[0]!.id);
    expect(paneIds(s)).toEqual([split.paneId]);
    expect(s.layout).toEqual({ kind: "pane", paneId: split.paneId });
  });

  it("promotes a moved preview when the destination already has a preview", () => {
    const initial = open(initialTabsState(), "a");
    const left = initial.activePane;
    const right = splitPane(initial, left, "row");
    const { state, tabId } = openTab(right.state, left, file("p1"), { preview: true });
    expect(labels(moveTab(state, left, tabId, right.paneId, 1))).toEqual(["a", "p1*"]);
    expect(labels(moveTab(state, left, tabId, right.paneId, 1, true))).toEqual(["p1^", "a"]);

    const withPreview = openTab(state, right.paneId, file("p2"), { preview: true }).state;
    const moved = moveTab(withPreview, left, tabId, right.paneId, 2);
    expect(labels(moved)).toEqual(["a", "p2*", "p1"]);
    expect(active(moved)).toBe("p1");
    expect(labels(open(moved, "p3", { preview: true }))).toEqual(["a", "p3*", "p1"]);
  });

  it("flips the orientation of a split and unsplits everything", () => {
    let s = open(initialTabsState(), "a");
    const first = s.activePane;
    const right = splitPane(s, first, "row");
    const below = splitPane(right.state, right.paneId, "column");
    s = below.state;
    const dirs = (st: TabsState) =>
      st.layout.kind === "split"
        ? [st.layout.dir, ...st.layout.children.map((c) => (c.kind === "split" ? c.dir : "pane"))]
        : [];
    expect(dirs(s)).toEqual(["row", "pane", "column"]);
    // The nested split turns side by side and merges into the outer row.
    s = changeSplitOrientation(s, below.paneId);
    expect(dirs(s)).toEqual(["row", "pane", "pane", "pane"]);
    s = changeSplitOrientation(s, first);
    expect(dirs(s)).toEqual(["column", "pane", "pane", "pane"]);
    expect(changeSplitOrientation(open(initialTabsState(), "x"), "nope").layout.kind).toBe("pane");
    s = unsplitAll(s, right.paneId);
    expect(paneIds(s)).toEqual([right.paneId]);
    expect(s.activePane).toBe(right.paneId);
    expect(labels(s)).toEqual(["a"]);
  });

  it("closes a key everywhere and cycles tabs", () => {
    let s = initialTabsState();
    s = open(s, "a");
    s = open(s, "b");
    s = splitPane(s, s.activePane, "column").state;
    s = closeKey(s, "file:b");
    expect(paneIds(s)).toHaveLength(1);
    expect(labels(s)).toEqual(["a"]);
    s = open(s, "c");
    s = cycleTab(s, 1);
    expect(active(s)).toBe("a");
    s = cycleTab(s, -1);
    expect(active(s)).toBe("c");
  });

  it("sorts tabs alphabetically, pinned ones first", () => {
    let s = initialTabsState();
    for (const p of ["c", "B", "a", "d"]) s = open(s, p);
    s = togglePin(s, s.activePane, s.panes[s.activePane]!.tabs.find((t) => t.input.path === "d")!.id);
    s = sortTabs(s, s.activePane, (t) => t.input.path!);
    expect(labels(s)).toEqual(["d^", "a", "B", "c"]);
    expect(sortTabs(s, s.activePane, (t) => t.input.path!)).toBe(s);
  });

  it("groups tabs by module after the pinned ones, the last group at the end", () => {
    let s = initialTabsState();
    for (const p of ["app/a", "x", "lib/b", "app/c", "pin", "lib/d"]) s = open(s, p, { index: Infinity });
    s = togglePin(s, s.activePane, s.panes[s.activePane]!.tabs.find((t) => t.input.path === "pin")!.id);
    const group = (t: Tab) => (t.input.path!.includes("/") ? t.input.path!.split("/")[0]! : "other");
    s = groupTabs(s, s.activePane, group, "other");
    expect(labels(s)).toEqual(["pin^", "app/a", "app/c", "lib/b", "lib/d", "x"]);
    expect(groupTabs(s, s.activePane, group, "other")).toBe(s);
  });
});

describe("navigation history", () => {
  it("records file switches and navigations, not plain caret moves", () => {
    let t = 0;
    const h = new NavigationHistory(() => ++t);
    h.update({ path: "a", line: 1, col: 0 });
    h.update({ path: "a", line: 5, col: 2 });
    // Arrows / paging / typing move the current place, however far.
    h.update({ path: "a", line: 300, col: 0 });
    expect(h.entries).toHaveLength(1);
    h.update({ path: "a", line: 100, col: 0 }, true);
    h.update({ path: "b", line: 0, col: 0 });
    expect(h.entries.map((e) => `${e.path}:${e.line}`)).toEqual(["a:300", "a:100", "b:0"]);
    expect(h.back()).toMatchObject({ path: "a", line: 100 });
    expect(h.back()).toMatchObject({ path: "a", line: 300 });
    expect(h.back()).toBeNull();
    expect(h.forward()).toMatchObject({ path: "a", line: 100 });
    // Navigating somewhere new from the middle drops the forward stack.
    h.update({ path: "c", line: 3, col: 0 });
    expect(h.entries.map((e) => e.path)).toEqual(["a", "a", "c"]);
    expect(h.canGoForward()).toBe(false);
    h.removePath("a");
    expect(h.snapshot()).toMatchObject({ index: 0, entries: [{ path: "c" }] });
  });

  it("a navigation on the same line records nothing", () => {
    const h = new NavigationHistory();
    h.update({ path: "a", line: 7, col: 0 });
    h.update({ path: "a", line: 7, col: 9 }, true);
    expect(h.entries).toHaveLength(1);
  });

  it("merges back places less than four lines apart", () => {
    const h = new NavigationHistory();
    h.update({ path: "a", line: 10, col: 0 });
    h.update({ path: "a", line: 50, col: 0 }, true);
    h.update({ path: "a", line: 12, col: 0 });
    h.update({ path: "a", line: 80, col: 0 }, true);
    // a:10 and a:12 are one place: the newer one stays.
    expect(h.entries.map((e) => e.line)).toEqual([12, 80]);
    h.update({ path: "a", line: 20, col: 0 }, true);
    expect(h.entries.map((e) => e.line)).toEqual([12, 80, 20]);
  });

  it("arriving at a back target updates it in place", () => {
    const h = new NavigationHistory();
    h.update({ path: "a", line: 0, col: 0 });
    h.update({ path: "b", line: 0, col: 0 });
    const target = h.back()!;
    h.update({ path: target.path, line: target.line, col: 4 });
    expect(h.entries).toHaveLength(2);
    expect(h.index).toBe(0);
  });

  it("tracks split panes and non-path inputs while keeping snapshots text-only", () => {
    const h = new NavigationHistory();
    const agent = { kind: "agent-session", key: "agent:t1", data: { task: "t1" } };
    const cli = { kind: "cli", key: "cli:1", data: { name: "Local", command: "" } };
    h.update({ path: "/p/a.ts", line: 10, col: 0, paneId: "p1" }, true);
    h.update({ path: "/p/a.ts", line: 10, col: 0, paneId: "p2" }, true);
    h.update({ path: "", line: 0, col: 0, input: agent, paneId: "p1" }, true);
    h.update({ path: "", line: 0, col: 0, input: cli, paneId: "p2" }, true);
    h.update({ path: "", line: 0, col: 0, input: agent, paneId: "p1" }, true);

    expect(h.entries).toHaveLength(5);
    expect(h.snapshot()).toMatchObject({
      index: 1,
      entries: [
        { path: "/p/a.ts", paneId: "p1" },
        { path: "/p/a.ts", paneId: "p2" },
      ],
    });

    // Skipping a stale intermediate entry also skips the duplicate place it exposes.
    expect(h.back((loc) => loc.input?.key !== cli.key)).toMatchObject({
      path: "/p/a.ts",
      paneId: "p2",
    });
    expect(h.back(() => false)).toBeNull();
    expect(h.current).toMatchObject({ path: "/p/a.ts", paneId: "p2" });
    expect(h.forward((loc) => loc.input?.key !== cli.key)).toMatchObject({
      input: agent,
      paneId: "p1",
    });
  });

  it("removePath ignores empty paths and collapses newly adjacent duplicates", () => {
    const h = new NavigationHistory();
    const agent = { kind: "agent-session", key: "agent:t1", data: { task: "t1" } };
    h.update({ path: "", line: 0, col: 0, input: agent, paneId: "p1" }, true);
    h.update({ path: "/p/gone.ts", line: 5, col: 0, paneId: "p1" }, true);
    h.update({ path: "", line: 0, col: 0, input: agent, paneId: "p1" }, true);
    h.removePath("");
    expect(h.entries).toHaveLength(3);
    h.removePath("/p/gone.ts");
    expect(h.entries).toHaveLength(1);
    expect(h.current).toMatchObject({ input: agent, paneId: "p1" });
  });

  it("movePaths keeps text places at the new path and leaves tab inputs alone", () => {
    const h = new NavigationHistory();
    const diff = { kind: "diff", key: "diff:/p/d/a.ts", path: "/p/d/a.ts" };
    h.update({ path: "/p/d/a.ts", line: 4, col: 1 }, true);
    h.update({ path: "/p/dx/b.ts", line: 0, col: 0 }, true);
    h.update({ path: "/p/d/a.ts", line: 0, col: 0, input: diff }, true);
    h.movePaths((path) => movedPath(path, [{ from: "/p/d", to: "/p/e" }]));
    expect(h.entries.map((e) => [e.path, e.line, e.input?.key])).toEqual([
      ["/p/e/a.ts", 4, undefined],
      ["/p/dx/b.ts", 0, undefined],
      ["/p/d/a.ts", 0, "diff:/p/d/a.ts"],
    ]);
    expect(h.index).toBe(2);
  });
});

describe("selection stack", () => {
  const cands = [
    { from: 4, to: 7 },
    { from: 0, to: 20 },
    { from: 3, to: 9 },
  ];
  it("extends to the innermost containing range and shrinks back", () => {
    let st = emptyStack();
    let cur = { from: 5, to: 5 };
    let r = extendSelection(st, cur, cands);
    expect(r.next).toEqual({ from: 4, to: 7 });
    st = r.state;
    cur = r.next!;
    r = extendSelection(st, cur, cands);
    expect(r.next).toEqual({ from: 3, to: 9 });
    st = r.state;
    cur = r.next!;
    r = shrinkSelection(st, cur);
    expect(r.next).toEqual({ from: 4, to: 7 });
    r = shrinkSelection(r.state, r.next!);
    expect(r.next).toEqual({ from: 5, to: 5 });
    expect(shrinkSelection(r.state, r.next!).next).toBeNull();
  });

  it("resets when the selection changed in between", () => {
    const r = extendSelection(emptyStack(), { from: 5, to: 5 }, cands);
    expect(shrinkSelection(r.state, { from: 0, to: 1 }).next).toBeNull();
  });
});

describe("camel humps", () => {
  const stops = (text: string, dir: "left" | "right") => {
    const out: number[] = [];
    let pos = dir === "right" ? 0 : text.length;
    for (let i = 0; i < 20; i++) {
      const next = dir === "right" ? humpRight(text, pos) : humpLeft(text, pos);
      if (next === pos) break;
      out.push((pos = next));
    }
    return out;
  };
  it("stops at camel-case, acronym and underscore boundaries", () => {
    expect(stops("parseHTMLDocument", "right")).toEqual([5, 9, 17]);
    expect(stops("parseHTMLDocument", "left")).toEqual([9, 5, 0]);
    expect(stops("snake_case_name", "right")).toEqual([6, 11, 15]);
    expect(stops("foo.barBaz(x)", "right")).toEqual([3, 4, 7, 10, 11, 12, 13]);
    expect(stops("  value2Go", "right")).toEqual([7, 8, 10]);
  });

  it("keeps supplementary-plane letters and digits whole", () => {
    // 𠮷 (U+20BB7), 𝐀 / 𝐚 (bold capital / small a) and 𝟙 are surrogate pairs.
    expect(stops("foo 𠮷野", "left")).toEqual([4, 0]);
    expect(stops("foo 𠮷野", "right")).toEqual([3, 7]);
    expect(stops("x𝐀𝐚y", "right")).toEqual([1, 6]);
    expect(stops("𝐀𝐀𝐚", "right")).toEqual([2, 6]);
    expect(stops("𝐀𝐀𝐚", "left")).toEqual([2, 0]);
    expect(stops("a𝟙b", "right")).toEqual([1, 3, 4]);
    expect(stops("吉野 吉田", "right")).toEqual([2, 5]);
  });

  it("deletes a whole word that has supplementary-plane letters", () => {
    expect(wordStartLeft("foo 𠮷野", 7)).toBe(4);
    expect(wordEndRight("foo 𠮷野", 4)).toBe(7);
    expect(wordStartLeft("a.😀", 4)).toBe(1);
    expect(wordStartLeft("foo 吉野", 6)).toBe(4);
  });

  it("keeps combining marks with the letter before them", () => {
    // Decomposed é and É, and Hindi vowel signs (हिन्दी).
    expect(stops("cafe\u0301Name", "right")).toEqual([5, 9]);
    expect(stops("cafe\u0301Name", "left")).toEqual([5, 0]);
    expect(stops("myE\u0301cole", "right")).toEqual([2, 8]);
    expect(stops("myE\u0301cole", "left")).toEqual([2, 0]);
    expect(stops("HTTPE\u0301cole", "right")).toEqual([4, 10]);
    expect(stops("HTTE\u0301Page", "right")).toEqual([5, 9]);
    expect(stops("\u0939\u093f\u0928\u094d\u0926\u0940 a", "right")).toEqual([6, 8]);
    // A mark outside the BMP (Chakma vowel sign) and a letter of its own plane.
    expect(stops("\u{11107}\u{11127}\u{11107}", "left")).toEqual([0]);
    // An emoji's variation selector stays punctuation.
    expect(stops("a\u2764\ufe0fb", "right")).toEqual([1, 3, 4]);
    // A mark on a space is a stop of its own.
    expect(stops("foo \u0301bar", "right")).toEqual([3, 5, 8]);
    expect(stops("foo \u0301", "left")).toEqual([4, 0]);
    expect(wordStartLeft("foo \u0301", 5)).toBe(4);
    expect(wordStartLeft("un cafe\u0301s", 9)).toBe(3);
    expect(wordEndRight("cafe\u0301s un", 0)).toBe(6);
  });
});

describe("moveTab between the pinned row and the other row", () => {
  // a^ b^ | c d e   (^ = pinned)
  const setup = () => {
    let s = initialTabsState();
    for (const p of ["a", "b", "c", "d", "e"]) s = open(s, p);
    const id = (p: string) => findTab(s, `file:${p}`, s.activePane)!.tab.id;
    s = togglePin(s, s.activePane, id("a"));
    s = togglePin(s, s.activePane, id("b"));
    return { s, id };
  };

  it.each([
    ["a plain tab onto the pinned row", "d", 1, true, ["a^", "d^", "b^", "c", "e"]],
    ["a plain tab to the front of the pinned row", "e", 0, true, ["e^", "a^", "b^", "c", "d"]],
    ["a plain tab to the end of the pinned row", "c", 2, true, ["a^", "b^", "c^", "d", "e"]],
    ["a pinned tab onto the other row", "a", 4, false, ["b^", "c", "d", "a", "e"]],
    ["a pinned tab to the start of the other row", "b", 2, false, ["a^", "b", "c", "d", "e"]],
    ["a plain tab inside the other row keeps it plain", "c", 5, false, ["a^", "b^", "d", "e", "c"]],
    ["an index past the pinned group stays in it", "d", 4, true, ["a^", "b^", "d^", "c", "e"]],
  ])("%s", (_, path, index, pin, expected) => {
    const { s, id } = setup();
    expect(labels(moveTab(s, s.activePane, id(path), s.activePane, index, pin))).toEqual(expected);
  });

  it("leaves the pinned state alone without a target row", () => {
    const { s, id } = setup();
    expect(labels(moveTab(s, s.activePane, id("d"), s.activePane, 0))).toEqual(["d", "a^", "b^", "c", "e"]);
  });
});

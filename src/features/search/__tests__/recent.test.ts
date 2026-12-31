import { describe, expect, it } from "vitest";
import type { OpenEditorTab, ToolWindowContribution } from "@/workbench/contributions";
import {
  fromNavigationHistory,
  isDismissed,
  recordLocation,
  dropLocations,
  type RecentLocation,
} from "../common/locations";
import { useI18n } from "@/platform/i18n";
import {
  filterLocations,
  filterRecentFiles,
  initialFileIndex,
  lineSegments,
  locationBreadcrumb,
  locationTime,
  switcherItems,
  withListedEditors,
  switcherPaths,
  switcherSelection,
  switcherToolWindows,
} from "../recent/model";

describe("recent location details", () => {
  const now = 1_000_000_000_000;
  it("formats times like IDEA", () => {
    const pretty = () => "Yesterday 22:52";
    expect(locationTime(0, now, pretty)).toBe("");
    expect(locationTime(now - 20_000, now, pretty)).toBe("Just now");
    expect(locationTime(now - 60_000, now, pretty)).toBe("1 minute ago");
    expect(locationTime(now - 14 * 60_000, now, pretty)).toBe("14 minutes ago");
    expect(locationTime(now - 26 * 3_600_000, now, pretty)).toBe("Yesterday 22:52");
  });

  it("builds the symbol breadcrumb", () => {
    expect(
      locationBreadcrumb([
        { name: "Foo", kind: "class" },
        { name: "bar", kind: "method" },
      ]),
    ).toBe("Foo > bar()");
    expect(locationBreadcrumb([])).toBe("");
  });

  it("splits highlight tokens per line, also across line breaks", () => {
    const lines = ["let a = 1;", "/* x", "y */ b"];
    const tokens = [
      { from: 0, to: 3, cls: "tok-keyword" },
      { from: 8, to: 9, cls: "tok-number" },
      { from: 11, to: 20, cls: "tok-comment" },
    ];
    const segs = lineSegments(lines, tokens);
    expect(segs[0]).toEqual([
      { text: "let", cls: "tok-keyword" },
      { text: " a = ", cls: "" },
      { text: "1", cls: "tok-number" },
      { text: ";", cls: "" },
    ]);
    expect(segs[1]).toEqual([{ text: "/* x", cls: "tok-comment" }]);
    expect(segs[2]).toEqual([
      { text: "y */", cls: "tok-comment" },
      { text: " b", cls: "" },
    ]);
    expect(lineSegments(["", "x"], [])).toEqual([[], [{ text: "x", cls: "" }]]);
  });
});

const loc = (path: string, line: number, extra: Partial<RecentLocation> = {}): RecentLocation => ({
  path,
  line,
  col: 0,
  snippet: [`line ${line}`],
  snippetStart: line,
  changed: false,
  time: line,
  ...extra,
});

describe("recent locations", () => {
  it("merges nearby caret moves and keeps the most recent first", () => {
    let list: RecentLocation[] = [];
    list = recordLocation(list, loc("/a", 10));
    list = recordLocation(list, loc("/b", 1));
    list = recordLocation(list, loc("/a", 12, { changed: true }));
    list = recordLocation(list, loc("/a", 13));
    expect(list.map((l) => `${l.path}:${l.line}`)).toEqual(["/a:13", "/b:1"]);
    expect(list[0]!.changed).toBe(true);
  });

  it("keeps a change when the caret merges two locations and the newest was only visited", () => {
    const edited = loc("/a", 10, { changed: true });
    const visited = loc("/a", 18);
    const middle = loc("/a", 14, { time: 20 });
    const list = recordLocation([visited, edited], middle);
    expect(list).toEqual([{ ...middle, changed: true }]);
    expect(filterLocations(list, "", { changedOnly: true, root: "/" })).toHaveLength(1);
  });

  it("drops removed files", () => {
    expect(dropLocations([loc("/d/a", 1), loc("/e", 1)], ["/d"]).map((l) => l.path)).toEqual(["/e"]);
  });

  it("normalises editor navigation history entries", () => {
    const out = fromNavigationHistory([
      { path: "/a", selection: { line: 3, col: 2 } },
      { path: "/b", line: 1, column: 4, text: "x" },
      null,
      { nope: 1 },
    ]);
    expect(out!.map((l) => [l.path, l.line, l.col, l.snippet])).toEqual([
      ["/a", 3, 2, []],
      ["/b", 1, 4, ["x"]],
    ]);
    expect(fromNavigationHistory("bad")).toBeNull();
  });

  it("filters by name, snippet and changed state", () => {
    const list = [loc("/p/Order.kt", 1, { snippet: ["val total"] }), loc("/p/Main.kt", 2, { changed: true })];
    expect(filterLocations(list, "ord", { changedOnly: false, root: "/p" }).map((l) => l.rel)).toEqual(["Order.kt"]);
    expect(filterLocations(list, "total", { changedOnly: false, root: "/p" }).map((l) => l.rel)).toEqual(["Order.kt"]);
    expect(filterLocations(list, "", { changedOnly: true, root: "/p" }).map((l) => l.rel)).toEqual(["Main.kt"]);
  });
});

describe("recent files switcher", () => {
  const paths = ["/p/src/Main.kt", "/p/src/Order.kt", "/p/README.md", "/p/src/Main.kt"];

  it("dedupes, filters and supports edited-only", () => {
    expect(filterRecentFiles(paths, "", { root: "/p" }).map((f) => f.rel)).toEqual([
      "src/Main.kt",
      "src/Order.kt",
      "README.md",
    ]);
    const hit = filterRecentFiles(paths, "ord", { root: "/p" });
    expect(hit.map((f) => [f.name, f.indices])).toEqual([["Order.kt", [0, 1, 2]]]);
    expect(filterRecentFiles(paths, "src", { root: "/p" }).map((f) => f.name)).toEqual(["Main.kt", "Order.kt"]);
    expect(
      filterRecentFiles(paths, "", { root: "/p", editedOnly: true, edited: new Set(["/p/README.md"]) }).map(
        (f) => f.name,
      ),
    ).toEqual(["README.md"]);
  });

  it("shows a scratch file under its root's label", () => {
    const labelled = [{ path: "/data/scratches", label: "Scratches" }];
    const items = filterRecentFiles(
      ["/data/scratches/api/generated-requests.http", "/p/src/Main.kt", "/elsewhere/a.txt"],
      "",
      {
        root: "/p",
        labelled,
      },
    );
    expect(items.map((f) => [f.rel, f.dir])).toEqual([
      ["Scratches/api/generated-requests.http", "Scratches/api"],
      ["src/Main.kt", "src"],
      ["/elsewhere/a.txt", "/elsewhere"],
    ]);
  });

  it("preselects the previous file when the current one is first", () => {
    const items = filterRecentFiles(paths, "", { root: "/p" });
    expect(initialFileIndex(items, "/p/src/Main.kt", "")).toBe(1);
    expect(initialFileIndex(items, "/p/other", "")).toBe(0);
    expect(initialFileIndex(items, "/p/src/Main.kt", "m")).toBe(0);
  });

  it("rejects letters scattered over the folders of a path", () => {
    const paths = [
      "/p/scenes/game/scripts/action.gd",
      "/p/scenes/game/scripts/actions/produce_unit_action.gd",
      "/p/scenes/game/game.gd",
      "/p/scenes/map/map.gd",
    ];
    const names = (query: string) => filterRecentFiles(paths, query, { root: "/p" }).map((f) => f.name);
    expect(names("game.gd")).toEqual(["game.gd"]);
    expect(names("map.gd")).toEqual(["map.gd"]);
    expect(names("scenes/map")).toEqual(["map.gd"]);
  });

  it("selects the best name match and keeps the recency order", () => {
    const paths = ["/p/game/notes.md", "/p/src/game.ts.bak", "/p/src/game.ts", "/p/lib/game.ts"];
    const items = filterRecentFiles(paths, "game.ts", { root: "/p" });
    expect(items.map((f) => f.rel)).toEqual(["src/game.ts.bak", "src/game.ts", "lib/game.ts"]);
    expect(initialFileIndex(items, "/p/src/game.ts.bak", "game.ts")).toBe(1);
    // A path-only match is listed but any name match is preferred.
    const mixed = filterRecentFiles(paths, "game", { root: "/p" });
    expect(mixed.map((f) => f.rel)[0]).toBe("game/notes.md");
    expect(initialFileIndex(mixed, null, "game")).toBe(2);
    expect(initialFileIndex(filterRecentFiles(paths, "lib/game", { root: "/p" }), null, "lib/game")).toBe(0);
  });

  it("lists only open files in the switcher, most recent first", () => {
    expect(switcherPaths(["/c", "/x", "/a", "/c"], ["/a", "/b", "/c"])).toEqual(["/c", "/a", "/b"]);
  });

  it("lists every open editor in the switcher, not just files", () => {
    const tab = (kind: string, key: string, title: string, lastActive: number, path?: string): OpenEditorTab => ({
      input: { kind, key, path },
      title,
      icon: kind === "file" ? "file" : "toolwindow-agents",
      lastActive,
    });
    const tabs = [
      tab("agent-session", "agent:1", "Fix the parser", 3),
      tab("file", "/p/src/b.rs", "b.rs", 2, "/p/src/b.rs"),
      tab("file", "/p/src/a.rs", "a.rs", 0, "/p/src/a.rs"),
      tab("diff", "diff:x", "c.rs (main ↔ x)", 0, "/p/src/c.rs"),
    ];
    const items = switcherItems(["/p/src/a.rs"], tabs, "", "/p");
    expect(items.map((i) => i.name)).toEqual(["Fix the parser", "b.rs", "a.rs", "c.rs (main ↔ x)"]);
    expect(items[0]).toMatchObject({ path: "agent:1", dir: "", editor: { icon: "toolwindow-agents" } });
    expect(items[1]!.editor).toBeUndefined();
    expect(items[3]).toMatchObject({ path: "diff:x", dir: "src" });
    expect(switcherItems([], tabs, "parser", "/p").map((i) => i.name)).toEqual(["Fix the parser"]);
  });

  it("lists agent session tabs in Recent Files by when they were last active", () => {
    const tab = (kind: string, key: string, title: string, lastActive: number, path?: string): OpenEditorTab => ({
      input: { kind, key, path },
      title,
      icon: kind === "file" ? "file" : "toolwindow-agents",
      lastActive,
    });
    const tabs = [
      tab("file", "/p/a.rs", "a.rs", 4, "/p/a.rs"),
      tab("agent-session", "agent:1", "Fix the parser", 3),
      tab("file", "/p/b.rs", "b.rs", 2, "/p/b.rs"),
      tab("agent-session", "agent:2", "Never opened", 0),
      tab("diff", "diff:x", "c.rs (main ↔ x)", 5, "/p/c.rs"),
    ];
    const files = filterRecentFiles(["/p/a.rs", "/p/b.rs", "/p/old.rs"], "", { root: "/p" });
    const kinds = new Set(["agent-session"]);
    const items = withListedEditors(files, tabs, kinds, "");
    expect(items.map((i) => i.name)).toEqual(["a.rs", "Fix the parser", "b.rs", "old.rs", "Never opened"]);
    expect(items[1]).toMatchObject({ path: "agent:1", dir: "", editor: { icon: "toolwindow-agents" } });
    const matching = filterRecentFiles(["/p/a.rs", "/p/b.rs", "/p/old.rs"], "parser", { root: "/p" });
    expect(withListedEditors(matching, tabs, kinds, "parser").map((i) => i.name)).toEqual(["Fix the parser"]);
    expect(withListedEditors(files, tabs, new Set(), "").map((i) => i.name)).toEqual(["a.rs", "b.rs", "old.rs"]);
  });

  it("moves the switcher selection past the end of the files into the tool windows", () => {
    expect(switcherSelection(1, 0, 3, 2)).toEqual({ column: "files", index: 1 });
    expect(switcherSelection(1, 2, 3, 2)).toEqual({ column: "tools", index: 0 });
    expect(switcherSelection(1, 4, 3, 2)).toEqual({ column: "files", index: 0 });
    expect(switcherSelection(0, -1, 3, 2)).toEqual({ column: "tools", index: 1 });
    expect(switcherSelection(3, -1, 3, 2)).toEqual({ column: "files", index: 2 });
    expect(switcherSelection(0, 0, 0, 0)).toBeNull();
  });

  it("orders tool windows by stripe", () => {
    const tw = (
      id: string,
      anchor: ToolWindowContribution["anchor"],
      order: number,
      extra: Partial<ToolWindowContribution> = {},
    ) => ({ id, title: id, icon: "folder", anchor, order, component: () => null, ...extra }) as ToolWindowContribution;
    const list = [
      tw("terminal", "bottom", 10),
      tw("project", "left", 0),
      tw("bookmarks", "left", 30, { secondary: true }),
      tw("structure", "left", 20),
    ];
    expect(switcherToolWindows(list, true, "").map((x) => x.tw.id)).toEqual([
      "project",
      "structure",
      "bookmarks",
      "terminal",
    ]);
    expect(switcherToolWindows(list, true, "ter").map((x) => x.tw.id)).toEqual(["terminal"]);
    expect(switcherToolWindows(list, false, "")).toEqual([]);
  });

  it("lists tool windows by their title in the UI language and still finds them by the English one", () => {
    const previous = useI18n.getState().texts;
    useI18n.setState({ texts: { ...previous, Terminal: "终端" } });
    try {
      const tw = (id: string, title: string, extra: Partial<ToolWindowContribution> = {}) =>
        ({ id, title, icon: "folder", anchor: "bottom", component: () => null, ...extra }) as ToolWindowContribution;
      const list = [tw("terminal", "Terminal"), tw("plugin", "Terminal", { verbatim: true })];
      expect(switcherToolWindows(list, true, "").map((x) => x.title)).toEqual(["终端", "Terminal"]);
      expect(switcherToolWindows(list, true, "终端")).toEqual([{ tw: list[0], title: "终端", indices: [0, 1] }]);
      expect(switcherToolWindows(list, true, "term").map((x) => [x.title, x.indices.length])).toEqual([
        ["终端", 0],
        ["Terminal", 4],
      ]);
    } finally {
      useI18n.setState({ texts: previous });
    }
  });
});

describe("navigation history snapshot", () => {
  it("accepts the editor's { entries, index } snapshot and merges with recorded locations", async () => {
    const { mergeLocations } = await import("../common/locations");
    const history = fromNavigationHistory({
      entries: [
        { path: "/a", line: 1, col: 0, time: 1 },
        { path: "/b", line: 50, col: 0, time: 3 },
      ],
      index: 1,
    })!;
    const recorded = [loc("/a", 2, { time: 2, snippet: ["code"], changed: true })];
    const merged = mergeLocations(history, recorded);
    expect(merged.map((l) => `${l.path}:${l.line}`)).toEqual(["/b:50", "/a:2"]);
    expect(merged[1]!.changed).toBe(true);
    expect(merged[1]!.snippet).toEqual(["code"]);
  });
});

describe("removed recent locations", () => {
  it("hide the place until it is visited again", () => {
    const dismissed = [{ path: "/a", line: 10, time: 100 }];
    expect(isDismissed(loc("/a", 12, { time: 90 }), dismissed)).toBe(true);
    expect(isDismissed(loc("/a", 30, { time: 90 }), dismissed)).toBe(false);
    expect(isDismissed(loc("/b", 10, { time: 90 }), dismissed)).toBe(false);
    expect(isDismissed(loc("/a", 10, { time: 101 }), dismissed)).toBe(false);
  });
});

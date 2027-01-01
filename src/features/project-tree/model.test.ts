import { describe, expect, it } from "vitest";
import type { FileEntry } from "@/bindings";
import { isArchiveEntryPath, isArchiveFilePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import {
  DEFAULT_TREE_OPTIONS,
  buildModel,
  mergeListing,
  nodeKeyFor,
  planRefresh,
  visibleEntries,
  visibleInfo,
  type Listings,
  type TreeOptions,
} from "./model";

const entry = (path: string, kind: FileEntry["kind"] = "file", extra: Partial<FileEntry> = {}): FileEntry => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind,
    size: 0,
    mtimeMs: 1,
    ignored: false,
    excluded: false,
    hidden: name.startsWith("."),
    ...extra,
  };
};

const ROOT = { path: "/r", name: "acme" };

function listings(map: Record<string, FileEntry[]>): Map<string, FileEntry[]> {
  return new Map(Object.entries(map));
}

const labels = (model: ReturnType<typeof buildModel>, key: string) =>
  (model.children.get(key) ?? []).map((n) => n.label);

describe("buildModel", () => {
  it("keeps configured Web resource roots separate from compacted parent and child folders", () => {
    const dirs = listings({
      "/r": [entry("/r/app", "dir")],
      "/r/app": [entry("/r/app/web", "dir")],
      "/r/app/web": [entry("/r/app/web/WEB-INF", "dir")],
      "/r/app/web/WEB-INF": [entry("/r/app/web/WEB-INF/web.xml")],
    });
    const model = buildModel(ROOT, dirs, { ...DEFAULT_TREE_OPTIONS, resourceRoots: new Set(["/r/app/web"]) });
    expect(model.children.get("/r")?.[0]?.path).toBe("/r/app");
    expect(model.children.get("/r/app")?.[0]).toMatchObject({ path: "/r/app/web", label: "web" });
    expect(model.children.get("/r/app/web")?.[0]?.path).toBe("/r/app/web/WEB-INF");
  });
  const base: Listings = listings({
    "/r": [
      entry("/r/src", "dir"),
      entry("/r/build", "dir", { ignored: true, excluded: true }),
      entry("/r/.git", "dir", { hidden: true }),
      entry("/r/.gitignore"),
      entry("/r/README.md"),
    ],
  });

  it("builds lazily: only loaded folders have children", () => {
    const m = buildModel(ROOT, base, DEFAULT_TREE_OPTIONS);
    expect(m.roots).toHaveLength(1);
    expect(m.roots[0]).toMatchObject({ key: "/r", label: "acme", root: true, dir: true });
    expect(labels(m, "/r")).toEqual(["src", "build", ".gitignore", "README.md"]);
    expect(m.children.has("/r/src")).toBe(false);
    expect(m.byKey.get("/r/build")?.ignored).toBe(true);
  });

  it("filters IDE-hidden names and excluded entries by option, keeping git-ignored files", () => {
    const opts: TreeOptions = { ...DEFAULT_TREE_OPTIONS, showHidden: true, showExcluded: false };
    const withIgnored = listings({ "/r": [...base.get("/r")!, entry("/r/local.sqlite3", "file", { ignored: true })] });
    expect(labels(buildModel(ROOT, withIgnored, opts), "/r")).toEqual([
      "src",
      ".git",
      ".gitignore",
      "README.md",
      "local.sqlite3",
    ]);
  });

  it("reuses file rows until the listing or the view settings change", () => {
    const folder = "/r/files";
    const first = entry(folder + "/first.txt", "file", { mtimeMs: 1 });
    const second = entry(folder + "/second.txt", "file", { mtimeMs: 2 });
    const other = "/r/other";
    const original = listings({ "/r": [entry(folder, "dir"), entry(other, "dir")], [folder]: [first, second] });
    const loaded = new Map(original).set(other, [entry(other + "/child.txt")]);
    const before = buildModel(ROOT, original, DEFAULT_TREE_OPTIONS);
    const after = buildModel(ROOT, loaded, DEFAULT_TREE_OPTIONS);
    const sorted = buildModel(ROOT, loaded, { ...DEFAULT_TREE_OPTIONS, sortBy: "modified" });
    const updated = buildModel(ROOT, new Map(loaded).set(folder, [second]), DEFAULT_TREE_OPTIONS);
    const settings = useProject.getState().settings;
    let filtered: ReturnType<typeof buildModel>;
    try {
      useProject.setState({ settings: { ...settings, files: { ...settings?.files, ignoredNames: ["second.txt"] } } });
      filtered = buildModel(ROOT, loaded, DEFAULT_TREE_OPTIONS);
    } finally {
      useProject.setState({ settings });
    }

    expect(after.children.get(folder)).toBe(before.children.get(folder));
    expect(after.byKey.get(first.path)).toBe(before.byKey.get(first.path));
    expect(after.keyOfPath.get(first.path)).toBe(first.path);
    expect(labels(sorted, folder)).toEqual(["second.txt", "first.txt"]);
    expect(labels(updated, folder)).toEqual(["second.txt"]);
    expect(updated.byKey.has(first.path)).toBe(false);
    expect(labels(filtered, folder)).toEqual(["first.txt"]);
    expect(filtered.keyOfPath.has(second.path)).toBe(false);
  });

  it("sorts names naturally, optionally mixing folders and files", () => {
    const l = listings({
      "/r": [entry("/r/b", "dir"), entry("/r/a10.txt"), entry("/r/a2.txt"), entry("/r/c.txt")],
    });
    expect(labels(buildModel(ROOT, l, DEFAULT_TREE_OPTIONS), "/r")).toEqual(["b", "a10.txt", "a2.txt", "c.txt"]);
    const mixed = buildModel(ROOT, l, { ...DEFAULT_TREE_OPTIONS, foldersFirst: false });
    expect(labels(mixed, "/r")).toEqual(["a2.txt", "a10.txt", "b", "c.txt"]);
  });

  describe("compact middle packages", () => {
    const chain = listings({
      "/r": [entry("/r/src", "dir"), entry("/r/README.md")],
      "/r/src": [entry("/r/src/main", "dir")],
      "/r/src/main": [entry("/r/src/main/kotlin", "dir")],
      "/r/src/main/kotlin": [entry("/r/src/main/kotlin/com", "dir")],
      "/r/src/main/kotlin/com": [entry("/r/src/main/kotlin/com/acme", "dir")],
      "/r/src/main/kotlin/com/acme": [entry("/r/src/main/kotlin/com/acme/orders", "dir")],
      "/r/src/main/kotlin/com/acme/orders": [
        entry("/r/src/main/kotlin/com/acme/orders/model", "dir"),
        entry("/r/src/main/kotlin/com/acme/orders/Order.kt"),
      ],
    });

    it("merges single-folder chains, ending at source roots, packages joined with '.'", () => {
      const m = buildModel(ROOT, chain, DEFAULT_TREE_OPTIONS);
      expect(labels(m, "/r")).toEqual(["src/main/kotlin", "README.md"]);
      const node = m.byKey.get("/r/src")!;
      expect(node.path).toBe("/r/src/main/kotlin");
      expect(node.chain).toHaveLength(3);
      expect(labels(m, "/r/src")).toEqual(["com.acme.orders"]);
      const pkg = m.byKey.get("/r/src/main/kotlin/com")!;
      expect(pkg.path).toBe("/r/src/main/kotlin/com/acme/orders");
      expect(labels(m, pkg.key)).toEqual(["model", "Order.kt"]);
      // Every merged folder resolves to its chain node.
      expect(m.keyOfPath.get("/r/src/main")).toBe("/r/src");
      expect(m.keyOfPath.get("/r/src/main/kotlin/com/acme")).toBe("/r/src/main/kotlin/com");
      expect(nodeKeyFor(m, "/r/src/main/kotlin/com/acme/orders/Order.kt")).toBe(
        "/r/src/main/kotlin/com/acme/orders/Order.kt",
      );
    });

    it("uses '.' for chains below a JVM source folder", () => {
      const l = new Map(chain);
      l.set("/r/src/main/kotlin", [entry("/r/src/main/kotlin/com", "dir"), entry("/r/src/main/kotlin/App.kt")]);
      const m = buildModel(ROOT, l, DEFAULT_TREE_OPTIONS);
      expect(labels(m, "/r")).toEqual(["src/main/kotlin", "README.md"]);
      expect(labels(m, "/r/src")).toEqual(["com.acme.orders", "App.kt"]);
    });

    it("stops at unloaded folders and can be switched off", () => {
      const l = listings({ "/r": [entry("/r/a", "dir")], "/r/a": [entry("/r/a/b", "dir")] });
      expect(labels(buildModel(ROOT, l, DEFAULT_TREE_OPTIONS), "/r")).toEqual(["a/b"]);
      expect(labels(buildModel(ROOT, l, { ...DEFAULT_TREE_OPTIONS, compact: false }), "/r")).toEqual(["a"]);
    });

    it("does not merge across excluded boundaries or into a folder being edited", () => {
      const l = listings({
        "/r": [entry("/r/a", "dir")],
        "/r/a": [entry("/r/a/out", "dir", { ignored: true })],
        "/r/a/out": [entry("/r/a/out/x", "dir", { ignored: true })],
      });
      expect(labels(buildModel(ROOT, l, DEFAULT_TREE_OPTIONS), "/r")).toEqual(["a"]);
      expect(labels(buildModel(ROOT, l, DEFAULT_TREE_OPTIONS), "/r/a")).toEqual(["out/x"]);
      const editing = buildModel(ROOT, l, DEFAULT_TREE_OPTIONS, { parent: "/r/a/out", kind: "file" });
      expect(labels(editing, "/r/a")).toEqual(["out"]);
    });
  });

  it("inserts the inline-editor placeholder first in the target folder", () => {
    const m = buildModel(ROOT, base, DEFAULT_TREE_OPTIONS, { parent: "/r", kind: "file" });
    const kids = m.children.get("/r")!;
    expect(kids[0]).toMatchObject({ placeholder: "file", path: "/r" });
    expect(kids).toHaveLength(5);
  });

  describe("symlinks", () => {
    // The backend reports links as `kind: "symlink"`, sized by their target:
    // a folder link has size 0 (see `isDirEntry`).
    const withLinks = listings({
      "/r": [
        entry("/r/dir1", "dir"),
        entry("/r/link1", "symlink", { size: 0, targetKind: "dir" }),
        entry("/r/file.txt"),
        entry("/r/link.txt", "symlink", { size: 12, targetKind: "file" }),
      ],
      "/r/dir1": [entry("/r/dir1/a.txt")],
    });

    it("marks directory symlinks (dir + symlink) so the tree can overlay the link arrow", () => {
      const m = buildModel(ROOT, withLinks, DEFAULT_TREE_OPTIONS);
      expect(m.byKey.get("/r/link1")).toMatchObject({ dir: true, symlink: true });
      expect(m.byKey.get("/r/dir1")).toMatchObject({ dir: true, symlink: false });
      expect(m.byKey.get("/r/file.txt")).toMatchObject({ dir: false, symlink: false });
    });

    it("marks file symlinks as files, not folders", () => {
      const empty = entry("/r/empty.txt", "symlink", { size: 0, targetKind: "file" });
      const links = listings({ "/r": [entry("/r/link.txt", "symlink", { size: 12, targetKind: "file" }), empty] });
      const m = buildModel(ROOT, links, DEFAULT_TREE_OPTIONS);
      expect(m.byKey.get("/r/link.txt")).toMatchObject({ dir: false, symlink: true });
      expect(m.byKey.get("/r/empty.txt")).toMatchObject({ dir: false, symlink: true });
    });

    it("keeps the link marker when a link heads a compacted chain", () => {
      const l = listings({
        "/r": [entry("/r/link1", "symlink", { size: 0, targetKind: "dir" })],
        "/r/link1": [entry("/r/link1/inner", "dir")],
        "/r/link1/inner": [entry("/r/link1/inner/only.txt")],
      });
      const m = buildModel(ROOT, l, DEFAULT_TREE_OPTIONS);
      expect(m.byKey.get("/r/link1")).toMatchObject({ dir: true, symlink: true, path: "/r/link1/inner" });
    });

    it("sorts folder links with the folders", () => {
      const names = visibleEntries(withLinks.get("/r")!, DEFAULT_TREE_OPTIONS).map((e) => e.name);
      expect(names).toEqual(["dir1", "link1", "file.txt", "link.txt"]);
    });
  });
});

describe("visibleInfo", () => {
  it("reports visible rows and expanded folders still to load", () => {
    const l = listings({ "/r": [entry("/r/a", "dir"), entry("/r/b", "dir"), entry("/r/f.txt")] });
    const m = buildModel(ROOT, l, { ...DEFAULT_TREE_OPTIONS, compact: false });
    const info = visibleInfo(m, new Set(["/r", "/r/a"]));
    expect([...info.visible]).toEqual(["/r", "/r/a", "/r/b", "/r/f.txt"]);
    expect(info.pending).toEqual(["/r/a"]);
    expect(visibleInfo(m, new Set()).visible.size).toBe(1);
    expect(visibleInfo(m, new Set()).pending).toEqual([]);
    expect(visibleInfo(buildModel(ROOT, new Map(), DEFAULT_TREE_OPTIONS), new Set(["/r"])).pending).toEqual(["/r"]);
  });
});

describe("planRefresh", () => {
  const loaded = new Set(["/r", "/r/src", "/r/src/deep", "/r/docs"]);

  it("reloads only the loaded parents of changed paths", () => {
    const plan = planRefresh({ created: ["/r/src/New.kt", "/r/unloaded/x"], modified: [], removed: [] }, loaded);
    expect(plan.reload).toEqual(["/r/src"]);
    expect(plan.drop).toEqual([]);
  });

  it("drops removed folders with their loaded descendants", () => {
    const plan = planRefresh({ created: [], modified: [], removed: ["/r/src"] }, loaded);
    expect(plan.drop.sort()).toEqual(["/r/src", "/r/src/deep"]);
    expect(plan.reload).toEqual(["/r"]);
  });

  it("handles renames (removed + created) and folders reported themselves", () => {
    const plan = planRefresh({ created: ["/r/docs2"], modified: ["/r/docs"], removed: ["/r/src/deep"] }, loaded);
    expect(plan.reload.sort()).toEqual(["/r", "/r/docs", "/r/src"]);
    expect(plan.drop).toEqual(["/r/src/deep"]);
  });

  it("keeps a folder that was removed and recreated in the same batch", () => {
    const plan = planRefresh({ created: ["/r/docs"], modified: [], removed: ["/r/docs"] }, loaded);
    expect(plan.drop).toEqual([]);
    expect(plan.reload.sort()).toEqual(["/r", "/r/docs"]);
  });
});

describe("mergeListing", () => {
  it("returns the previous array when nothing changed and keeps unchanged entries", () => {
    const a = entry("/r/a"),
      b = entry("/r/b");
    const prev = [a, b];
    expect(mergeListing(prev, [entry("/r/a"), entry("/r/b")])).toBe(prev);
    const next = mergeListing(prev, [entry("/r/a"), entry("/r/b", "file", { size: 9 }), entry("/r/c")]);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(a);
    expect(next[1]).not.toBe(b);
    expect(next).toHaveLength(3);
    expect(mergeListing(undefined, prev)).toBe(prev);
  });
});

describe("visibleEntries sorting", () => {
  const files = [
    entry("/r/b.ts", "file", { mtimeMs: 30 }),
    entry("/r/a.md", "file", { mtimeMs: 10 }),
    entry("/r/c.md", "file", { mtimeMs: 20 }),
    entry("/r/src", "dir", { mtimeMs: 5 }),
  ];
  const names = (sortBy: TreeOptions["sortBy"], foldersFirst = true) =>
    visibleEntries(files, { ...DEFAULT_TREE_OPTIONS, sortBy, foldersFirst }).map((e) => e.name);

  it("sorts by type, then name, folders first", () => {
    expect(names("type")).toEqual(["src", "a.md", "c.md", "b.ts"]);
  });

  it("sorts by modification time, newest first", () => {
    expect(names("modified")).toEqual(["src", "b.ts", "c.md", "a.md"]);
    expect(names("modified", false)).toEqual(["b.ts", "c.md", "a.md", "src"]);
  });
});

describe("archives", () => {
  const CHART = "/r/charts/openbao-0.29.5.tgz";
  const dirs = (withEntries: boolean) =>
    listings({
      "/r": [entry("/r/charts", "dir")],
      "/r/charts": [entry(CHART), entry("/r/charts/notes.txt")],
      ...(withEntries && {
        [`${CHART}!`]: [entry(`${CHART}!/openbao`, "dir")],
        [`${CHART}!/openbao`]: [entry(`${CHART}!/openbao/templates`, "dir"), entry(`${CHART}!/openbao/values.yaml`)],
      }),
    });

  it("lists an archive's entries as the children of its file row, read-only", () => {
    const model = buildModel(ROOT, dirs(true), DEFAULT_TREE_OPTIONS);
    const chart = model.byKey.get(CHART)!;
    expect(chart).toMatchObject({ dir: false, label: "openbao-0.29.5.tgz" });
    expect(chart.readOnly).toBeUndefined();
    expect(labels(model, CHART)).toEqual(["openbao"]);
    expect(labels(model, `${CHART}!/openbao`)).toEqual(["templates", "values.yaml"]);
    expect(model.byKey.get(`${CHART}!/openbao/values.yaml`)?.readOnly).toBe(true);
    expect(model.byKey.get(`${CHART}!/openbao`)?.readOnly).toBe(true);
    expect(model.byKey.get("/r/charts/notes.txt")?.readOnly).toBeUndefined();
    expect(nodeKeyFor(model, `${CHART}!/openbao/missing.yaml`)).toBe(`${CHART}!/openbao`);
    expect(model.keyOfPath.get(`${CHART}!`)).toBe(CHART);
  });

  it("loads the archive's root folder when its row is expanded", () => {
    const model = buildModel(ROOT, dirs(false), DEFAULT_TREE_OPTIONS);
    expect(model.children.has(CHART)).toBe(false);
    expect(visibleInfo(model, new Set(["/r", "/r/charts", CHART])).pending).toEqual([`${CHART}!`]);
    expect(visibleInfo(model, new Set(["/r", "/r/charts", "/r/charts/notes.txt"])).pending).toEqual([]);
  });

  it("recognizes the archive files the backend browses, but not archives inside archives", () => {
    for (const name of ["a.jar", "a.ZIP", "a.war", "a.whl", "a.nupkg", "a.tar", "a.tgz", "a.tar.gz"])
      expect(isArchiveFilePath(`/r/${name}`), name).toBe(true);
    for (const name of ["a.gz", "a.7z", "a.rar", "a.tar.xz", "tar"])
      expect(isArchiveFilePath(`/r/${name}`), name).toBe(false);
    expect(isArchiveFilePath("/r/a.zip!/lib/b.jar")).toBe(false);
    expect(isArchiveEntryPath("C:\\r\\a.zip!\\b")).toBe(true);
  });

  it("re-reads an archive's loaded folders when it changes and drops them when it goes", () => {
    const loaded = new Set(["/r/charts", `${CHART}!`, `${CHART}!/openbao`, "/r/charts/other.zip!"]);
    const changed = planRefresh({ created: [], modified: [CHART], removed: [] }, loaded);
    expect(changed.reload.sort()).toEqual(["/r/charts", `${CHART}!`, `${CHART}!/openbao`]);
    const removed = planRefresh({ created: [], modified: [], removed: [CHART] }, loaded);
    expect(removed).toEqual({ reload: ["/r/charts"], drop: [`${CHART}!`, `${CHART}!/openbao`] });
  });
});

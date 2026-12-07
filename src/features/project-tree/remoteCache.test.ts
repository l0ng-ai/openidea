import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileEntry } from "@/bindings";
import { evaluateWhen } from "@/platform/context";
import { setProjectFsForTests, type ProjectFs } from "./fs";
import { cachedListings, MAX_CACHED_FOLDERS, snapshot } from "./remoteCache";
import { initProjectTree, isReadOnlyPath, setSelection, showCachedListings, useProjectTree } from "./store";

const ROOT = "/home/u/app";

const entry = (path: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: 1,
  mtimeMs: 5,
  ignored: false,
  excluded: false,
  hidden: false,
});

/** A remote file system the test edits between the cached and the live read. */
function fakeFs(tree: Record<string, FileEntry[]>) {
  const reads: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const fs = {
    readDir: async (p: string) => {
      reads.push(p);
      await gate;
      const listing = tree[p];
      if (!listing) throw new Error(`no ${p}`);
      return listing;
    },
  } as ProjectFs;
  setProjectFsForTests(fs, ROOT);
  return { reads, release };
}

const names = (path: string) =>
  useProjectTree
    .getState()
    .listings.get(path)
    ?.map((e) => e.name);

beforeEach(() => localStorage.clear());

afterEach(() => {
  setProjectFsForTests(null);
  initProjectTree(null);
});

describe("snapshot", () => {
  it("keeps the root's folders, root and expanded first, and round-trips entries", () => {
    const listings = new Map<string, FileEntry[]>([
      [`${ROOT}/z`, [entry(`${ROOT}/z/a.rs`)]],
      [ROOT, [entry(`${ROOT}/src`, "dir"), entry(`${ROOT}/z`, "dir")]],
      [`${ROOT}/src`, [entry(`${ROOT}/src/main.rs`)]],
      ["/elsewhere", [entry("/elsewhere/x")]],
      [`${ROOT}/lib.jar!/`, [entry(`${ROOT}/lib.jar!/A.class`)]],
    ]);
    const cache = snapshot("ssh://dev/home/u/app", ROOT, listings, new Set([`${ROOT}/src`]), 42);
    expect(cache.listings.map((l) => l.path)).toEqual([ROOT, `${ROOT}/src`, `${ROOT}/z`]);
    expect(cache.savedAtMs).toBe(42);
    expect(cachedListings(cache).get(`${ROOT}/src`)).toEqual([{ ...entry(`${ROOT}/src/main.rs`), targetKind: null }]);
  });

  it("caps the folders", () => {
    const listings = new Map<string, FileEntry[]>();
    for (let i = 0; i < MAX_CACHED_FOLDERS + 10; i++) listings.set(`${ROOT}/d${i}`, []);
    expect(snapshot("l", ROOT, listings, new Set()).listings).toHaveLength(MAX_CACHED_FOLDERS);
  });
});

describe("showCachedListings", () => {
  it("shows the cache at once, then replaces it with the live tree keeping expansion and selection", async () => {
    const live = {
      [ROOT]: [entry(`${ROOT}/src`, "dir"), entry(`${ROOT}/b.txt`), entry(`${ROOT}/d.txt`)],
      [`${ROOT}/src`]: [entry(`${ROOT}/src/main.rs`)],
    };
    const fs = fakeFs(live);
    initProjectTree(ROOT, "app");
    const cached = new Map<string, FileEntry[]>([
      // `a.txt` was removed and `c.txt` renamed to `d.txt` on the server; `b.txt` is new.
      [ROOT, [entry(`${ROOT}/src`, "dir"), entry(`${ROOT}/a.txt`), entry(`${ROOT}/c.txt`)]],
      [`${ROOT}/src`, [entry(`${ROOT}/src/main.rs`)]],
    ]);
    const done = showCachedListings(ROOT, cached, new Set([`${ROOT}/src`]), 1000);

    expect(names(ROOT)).toEqual(["src", "a.txt", "c.txt"]);
    expect(useProjectTree.getState().cached).toEqual({ savedAtMs: 1000 });
    expect(isReadOnlyPath(`${ROOT}/src`)).toBe(true);
    setSelection(new Set([`${ROOT}/src/main.rs`]), `${ROOT}/src/main.rs`);

    fs.release();
    await done;
    expect(fs.reads.sort()).toEqual([ROOT, `${ROOT}/src`]);
    expect(names(ROOT)).toEqual(["src", "b.txt", "d.txt"]);
    const s = useProjectTree.getState();
    expect(s.cached).toBeNull();
    expect(s.expanded.has(`${ROOT}/src`)).toBe(true);
    expect([...s.selected]).toEqual([`${ROOT}/src/main.rs`]);
    expect(isReadOnlyPath(`${ROOT}/src`)).toBe(false);
  });

  it("ignores a cache of another root", async () => {
    fakeFs({}).release();
    initProjectTree(ROOT, "app");
    await showCachedListings("/other", new Map([["/other", []]]), new Set(), 1);
    expect(useProjectTree.getState().cached).toBeNull();
    expect(useProjectTree.getState().listings.has("/other")).toBe(false);
  });

  it("a new project during the refresh drops the cached state", async () => {
    const fs = fakeFs({ [ROOT]: [] });
    initProjectTree(ROOT, "app");
    const done = showCachedListings(ROOT, new Map([[ROOT, [entry(`${ROOT}/a.txt`)]]]), new Set(), 1);
    initProjectTree(null);
    fs.release();
    await done;
    expect(useProjectTree.getState().cached).toBeNull();
  });
});

describe("file operations while cached", () => {
  it("are disabled by their when clauses", () => {
    expect(
      evaluateWhen("projectViewFocus && !projectTreeCached", { projectViewFocus: true, projectTreeCached: true }),
    ).toBe(false);
  });
});

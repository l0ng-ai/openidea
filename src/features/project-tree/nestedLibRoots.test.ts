import { describe, expect, it } from "vitest";
import { buildModel, DEFAULT_TREE_OPTIONS, libKey, pathOfKey, withExtraRoots, type ExtraRoot } from "./model";

const dir = (path: string) => ({
  name: path.split("/").pop()!,
  path,
  kind: "dir" as const,
  size: 0,
  mtimeMs: 1,
  ignored: false,
  excluded: false,
  hidden: false,
});

const group = (...paths: string[]): ExtraRoot => ({
  id: "externalLibraries",
  label: "External Libraries",
  icon: "library",
  readOnly: true,
  children: [
    {
      label: "< Python >",
      icon: "file-python",
      children: paths.map((path) => ({ label: path.split("/").pop()!, icon: "folder-library", path })),
    },
  ],
});

/** Keys of every row below the first SDK group, listed folders and all. */
function rowKeys(extra: ExtraRoot, listings: Map<string, ReturnType<typeof dir>[]>): string[] {
  const base = buildModel({ path: "/p", name: "proj" }, listings as never, DEFAULT_TREE_OPTIONS);
  const m = withExtraRoots(base, [extra], listings as never, DEFAULT_TREE_OPTIONS);
  const out: string[] = [];
  const walk = (k: string) =>
    (m.children.get(k) ?? []).forEach((n) => {
      out.push(n.key);
      walk(n.key);
    });
  walk(m.children.get(m.roots[1]!.key)![0]!.key);
  return out;
}

describe("nested library roots (#7444)", () => {
  const unique = (keys: string[]) => expect(new Set(keys).size).toBe(keys.length);
  const L = "/v/.venv/Lib";
  const listing = (path: string, ...kids: string[]) => [path, kids.map(dir)] as const;

  it("keeps keys unique whatever the root order", () => {
    for (const order of [
      [L, `${L}/site-packages`],
      [`${L}/site-packages`, L],
    ]) {
      const keys = rowKeys(group(...order), new Map([["/p", []], listing(L, `${L}/site-packages`)]));
      expect(keys).toHaveLength(3);
      unique(keys);
    }
  });

  it("keeps keys unique for three nesting levels and sibling roots with a shared name prefix", () => {
    const keys = rowKeys(
      group(L, `${L}/site-packages`, `${L}/site-packages/pkg`, `${L}2`),
      new Map([["/p", []], listing(L, `${L}/site-packages`), listing(`${L}/site-packages`, `${L}/site-packages/pkg`)]),
    );
    unique(keys);
    // `Lib2` is not inside `Lib`: its key stays the plain one.
    expect(keys).toContain(libKey("externalLibraries/< Python >", `${L}2`));
  });

  it("leaves roots that are not nested on their plain keys", () => {
    const keys = rowKeys(group("/a/Lib", "/b/Lib"), new Map([["/p", []]]));
    expect(keys).toEqual([
      libKey("externalLibraries/< Python >", "/a/Lib"),
      libKey("externalLibraries/< Python >", "/b/Lib"),
    ]);
  });

  it("counts normalized Windows ancestors and trailing separators", () => {
    const sdk = String.raw`C:\SDK`;
    const keys = rowKeys(group(sdk, "C:/SDK/", "C:/SDK/site-packages", "C:/SDK2"), new Map([["/p", []]]));
    expect(keys).toEqual([
      libKey("externalLibraries/< Python >", sdk),
      libKey("externalLibraries/< Python >/nested", "C:/SDK/"),
      libKey("externalLibraries/< Python >/nested/nested", "C:/SDK/site-packages"),
      libKey("externalLibraries/< Python >", "C:/SDK2"),
    ]);
  });

  it("resolves a nested root's key back to its folder", () => {
    const keys = rowKeys(group(L, `${L}/site-packages`), new Map([["/p", []]]));
    expect(keys.map(pathOfKey)).toEqual([L, `${L}/site-packages`]);
  });

  it("never lists one key twice", () => {
    const LIBS: ExtraRoot = {
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "< Python >",
          icon: "file-python",
          children: [
            { label: "Lib", icon: "folder-library", path: "/v/.venv/Lib" },
            { label: "site-packages", icon: "folder-library", path: "/v/.venv/Lib/site-packages" },
          ],
        },
      ],
    };
    const listings = new Map([
      ["/p", []],
      ["/v/.venv/Lib", [dir("/v/.venv/Lib/site-packages")]],
    ]);
    const base = buildModel({ path: "/p", name: "proj" }, listings, DEFAULT_TREE_OPTIONS);
    const m = withExtraRoots(base, [LIBS], listings, DEFAULT_TREE_OPTIONS);
    const group = m.children.get(m.roots[1]!.key)![0]!;
    const rows: string[] = [];
    const walk = (k: string) =>
      (m.children.get(k) ?? []).forEach((n) => {
        rows.push(n.key);
        walk(n.key);
      });
    walk(group.key);
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows).size).toBe(rows.length);
  });
});

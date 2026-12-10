import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectNode, TreeModel } from "./model";

const {
  DEFAULT_FILE_NESTING,
  DEFAULT_FILE_NESTING_RULES,
  nestSiblings,
  validRules,
  withFileNesting,
  setFileNestingConfig,
  useFileNesting,
} = await import("./fileNesting");

const node = (path: string, dir = false, extra: Partial<ProjectNode> = {}): ProjectNode => ({
  key: path,
  path,
  chain: [path],
  label: path.slice(path.lastIndexOf("/") + 1),
  dir,
  root: false,
  entry: null,
  ignored: false,
  excluded: false,
  symlink: false,
  ...extra,
});

const labels = (nodes: readonly ProjectNode[]) => nodes.map((n) => n.label);

const model = (children: Record<string, ProjectNode[]>): TreeModel => ({
  roots: [],
  children: new Map(Object.entries(children)),
  byKey: new Map(),
  keyOfPath: new Map(),
});

describe("validRules", () => {
  it("drops empty, one-sided and duplicate rules", () => {
    expect(
      validRules([
        { parent: "", child: "_test.go" },
        { parent: ".go", child: "" },
        { parent: ".go", child: ".go" },
        { parent: ".go", child: "_test.go" },
        { parent: ".tsx", child: ".test.tsx" },
      ]),
    ).toEqual([
      { parent: ".go", child: "_test.go" },
      { parent: ".tsx", child: ".test.tsx" },
    ]);
  });

  it("keeps entries the stored JSON cannot parse into rules", () => {
    const broken = [undefined, { parent: 3, child: 4 }] as unknown as Parameters<typeof validRules>[0];
    expect(validRules(broken)).toEqual([]);
  });
});

describe("nestSiblings", () => {
  it("nests test and generated files under their parents, one file each", () => {
    const files = [
      node("/demo/Button.test.tsx"),
      node("/demo/Button.tsx"),
      node("/demo/handler.go"),
      node("/demo/handler_test.go"),
      node("/demo/orphan_test.go"),
      node("/demo/theme.css"),
      node("/demo/theme.css.map"),
    ];
    const result = nestSiblings(files, DEFAULT_FILE_NESTING_RULES)!;
    expect(labels(result.nodes)).toEqual(["Button.tsx", "handler.go", "orphan_test.go", "theme.css"]);
    expect([...result.nested.entries()].map(([k, kids]) => [k.slice(k.lastIndexOf("/") + 1), labels(kids)])).toEqual([
      ["Button.tsx", ["Button.test.tsx"]],
      ["handler.go", ["handler_test.go"]],
      ["theme.css", ["theme.css.map"]],
    ]);
  });

  it("keeps a child flat when no parent of its directory matches", () => {
    const files = [node("/demo/orphan_test.go"), node("/demo/other.go")];
    expect(nestSiblings(files, DEFAULT_FILE_NESTING_RULES)).toBeNull();
  });

  it("does not nest across directories", () => {
    expect(nestSiblings([node("/a/other_test.go")], DEFAULT_FILE_NESTING_RULES)).toBeNull();
  });

  it("never nests a child below another child", () => {
    const files = [node("/demo/c.go"), node("/demo/c_test.go"), node("/demo/c_test_meta.go")];
    const result = nestSiblings(files, [
      { parent: ".go", child: "_test.go" },
      { parent: "_test.go", child: "_meta.go" },
    ])!;
    expect(labels(result.nodes)).toEqual(["c.go", "c_test_meta.go"]);
    expect(result.nested.get("/demo/c.go")).toEqual([files[1]]);
  });

  it("nests several children under one parent", () => {
    const files = [node("/demo/App.spec.tsx"), node("/demo/App.test.tsx"), node("/demo/App.tsx")];
    const result = nestSiblings(files, [
      { parent: ".tsx", child: ".test.tsx" },
      { parent: ".tsx", child: ".spec.tsx" },
    ])!;
    expect(labels(result.nodes)).toEqual(["App.tsx"]);
    expect(result.nested.get("/demo/App.tsx")!.map((n) => n.label)).toEqual(["App.test.tsx", "App.spec.tsx"]);
  });

  it("leaves directories, placeholders and member rows out of matching", () => {
    const files = [
      node("/demo/sub", true),
      node("/demo/new", false, { placeholder: "file" }),
      node("/demo/x.go"),
      node("/demo/x_test.go"),
    ];
    const result = nestSiblings(files, DEFAULT_FILE_NESTING_RULES)!;
    expect(labels(result.nodes)).toEqual(["sub", "new", "x.go"]);
    expect(result.nested.get("/demo/x.go")!.map((n) => n.label)).toEqual(["x_test.go"]);
  });

  it("returns null without rules or matches", () => {
    const files = [node("/demo/a.go"), node("/demo/a_test.go")];
    expect(nestSiblings(files, [])).toBeNull();
    expect(nestSiblings(files, [{ parent: ".kt", child: "_test.kt" }])).toBeNull();
    expect(nestSiblings([], DEFAULT_FILE_NESTING_RULES)).toBeNull();
  });
});

describe("withFileNesting", () => {
  it("rewrites the affected directories and keeps the rest of the model", () => {
    const nested = node("/p/demo/handler_test.go");
    const parent = node("/p/demo/handler.go");
    const readme = node("/p/README.md");
    const base = model({
      "/p": [node("/p/demo", true), readme],
      "/p/demo": [parent, nested],
      "/p/demo/handler.go": [],
    });
    const result = withFileNesting(base, DEFAULT_FILE_NESTING_RULES)!;
    expect(labels(result.children.get("/p/demo")!)).toEqual(["handler.go"]);
    expect(result.children.get("/p/demo/handler.go")).toEqual([nested]);
    expect(result.children.get("/p")).toBe(base.children.get("/p"));
    expect(result.byKey).toBe(base.byKey);
    expect(result.keyOfPath).toBe(base.keyOfPath);
  });

  it("returns the model itself when no directory matches", () => {
    const base = model({ "/p": [node("/p/README.md")] });
    expect(withFileNesting(base, DEFAULT_FILE_NESTING_RULES)).toBe(base);
    expect(withFileNesting(base, [])).toBe(base);
  });
});

describe("configuration", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("ships disabled with the issue's example rules", () => {
    expect(DEFAULT_FILE_NESTING.enabled).toBe(false);
    expect(DEFAULT_FILE_NESTING_RULES).toEqual([
      { parent: ".go", child: "_test.go" },
      { parent: ".tsx", child: ".test.tsx" },
      { parent: ".css", child: ".css.map" },
    ]);
  });

  it("stores the switch and rules for the next session", async () => {
    setFileNestingConfig({
      enabled: true,
      rules: [
        { parent: ".ts", child: ".gen.ts" },
        { parent: "", child: "x" },
      ],
    });
    expect(useFileNesting.getState().config).toEqual({ enabled: true, rules: [{ parent: ".ts", child: ".gen.ts" }] });
    expect(JSON.parse(localStorage.getItem("openidea.projectTree.fileNesting")!)).toEqual({
      enabled: true,
      rules: [{ parent: ".ts", child: ".gen.ts" }],
    });
    vi.resetModules();
    const fresh = await import("./fileNesting");
    expect(fresh.useFileNesting.getState().config).toEqual({
      enabled: true,
      rules: [{ parent: ".ts", child: ".gen.ts" }],
    });
  });

  it("falls back to the defaults on unparsable storage", async () => {
    localStorage.setItem("openidea.projectTree.fileNesting", "{oops");
    vi.resetModules();
    const fresh = await import("./fileNesting");
    expect(fresh.useFileNesting.getState().config).toEqual(DEFAULT_FILE_NESTING);
  });
});

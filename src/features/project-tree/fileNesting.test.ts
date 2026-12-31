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

  it.each([
    ["a.ts", ["a.d.ts", "a.d.ts.map", "a.js", "a.js.map"]],
    ["a.tsx", ["a.d.ts", "a.js", "a.js.map", "a.test.tsx"]],
    ["a.mts", ["a.d.mts", "a.mjs", "a.mjs.map"]],
    ["a.js", ["a.d.ts", "a.js.map", "a.min.js", "a.min.js.map"]],
    ["a.scss", ["a.css", "a.css.map", "a.min.css"]],
  ])("nests what is built from %s under it by default", (source, built) => {
    const files = [source, ...built].sort().map((name) => node(`/demo/${name}`));
    const result = nestSiblings(files, DEFAULT_FILE_NESTING_RULES)!;
    expect(labels(result.nodes)).toEqual([source]);
    expect(labels(result.nested.get(`/demo/${source}`)!)).toEqual(built);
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

  it("keeps a file with nested children at the top when a later rule matches it", () => {
    const files = [node("/demo/c.go"), node("/demo/c_test.go"), node("/demo/c_test_meta.go")];
    const result = nestSiblings(files, [
      { parent: "_test.go", child: "_test_meta.go" },
      { parent: ".go", child: "_test.go" },
    ])!;
    expect(labels(result.nodes)).toEqual(["c.go", "c_test.go"]);
    expect(result.nested.get("/demo/c_test.go")).toEqual([files[2]]);
  });

  describe("with * in the child suffix", () => {
    const TSX = [{ parent: ".tsx", child: ".*.tsx" }];
    const nest = (names: string[], rules: Parameters<typeof nestSiblings>[1]) => {
      const result = nestSiblings(
        names.map((name) => node(`/demo/${name}`)),
        rules,
      );
      return (
        result && {
          top: labels(result.nodes),
          nested: Object.fromEntries([...result.nested].map(([k, kids]) => [k.slice("/demo/".length), labels(kids)])),
        }
      );
    };

    it("nests every variant of the parent's name and nothing else", () => {
      const names = [
        "Button.css",
        "Button.dark.stories.tsx",
        "Button.stories.tsx",
        "Button.test.ts",
        "Button.test.tsx",
        "Button.tsx",
        "ButtonGroup.test.tsx",
      ];
      expect(nest(names, TSX)).toEqual({
        top: ["Button.css", "Button.test.ts", "Button.tsx", "ButtonGroup.test.tsx"],
        nested: { "Button.tsx": ["Button.dark.stories.tsx", "Button.stories.tsx", "Button.test.tsx"] },
      });
    });

    it("nests a whole family one level deep whatever the order of the files", () => {
      const names = ["Button.dark.stories.tsx", "Button.dark.tsx", "Button.tsx"];
      for (const order of [names, names.toReversed(), [names[1]!, names[0]!, names[2]!]]) {
        const result = nest(order, TSX)!;
        expect(result.top).toEqual(["Button.tsx"]);
        expect(result.nested["Button.tsx"]!.toSorted()).toEqual(["Button.dark.stories.tsx", "Button.dark.tsx"]);
      }
    });

    it("picks the closest parent that isn't nested itself", () => {
      expect(nest(["a.ts", "app.js", "app.ts"], [{ parent: ".ts", child: "*.js" }])!.nested).toEqual({
        "app.ts": ["app.js"],
      });
      const names = ["app.component.spec.ts", "app.component.ts", "app.spec.ts", "app.ts"];
      expect(nest(names, [{ parent: ".ts", child: "*.spec.ts" }])).toEqual({
        top: ["app.component.ts", "app.ts"],
        nested: { "app.component.ts": ["app.component.spec.ts"], "app.ts": ["app.spec.ts"] },
      });
    });

    it("shows every file once when two files could nest under each other", () => {
      const names = ["a.x.x", "a.x.x.x"];
      for (const order of [names, names.toReversed()])
        expect(nest(order, [{ parent: ".x.x", child: "*x" }])).toEqual({
          top: ["a.x.x.x"],
          nested: { "a.x.x.x": ["a.x.x"] },
        });
    });

    it("matches a pattern of many * without backtracking", () => {
      const name = `${"a.".repeat(120)}ts`;
      expect(nest([name, "a.tsx"], [{ parent: ".tsx", child: `${"*a".repeat(30)}*.tsx` }])).toBeNull();
      expect(
        nest([`${"a.".repeat(120)}tsx`, "b.tsx"], [{ parent: ".tsx", child: `${"*a".repeat(30)}*b.tsx` }]),
      ).toBeNull();
      expect(nest(["b.tsx", "b.test.tsx"], [{ parent: ".tsx", child: "*****.tsx" }])!.nested).toEqual({
        "b.tsx": ["b.test.tsx"],
      });
    });

    it("keeps a variant's own parent when the base file is missing", () => {
      expect(nest(["Button.dark.stories.tsx", "Button.dark.tsx"], TSX)).toEqual({
        top: ["Button.dark.tsx"],
        nested: { "Button.dark.tsx": ["Button.dark.stories.tsx"] },
      });
    });

    it("shows every file once when a literal rule nested some of them first", () => {
      const names = ["Button.dark.test.tsx", "Button.dark.tsx", "Button.test.tsx", "Button.tsx"];
      expect(nest(names, [{ parent: ".tsx", child: ".test.tsx" }, ...TSX])).toEqual({
        top: ["Button.dark.tsx", "Button.tsx"],
        nested: { "Button.dark.tsx": ["Button.dark.test.tsx"], "Button.tsx": ["Button.test.tsx"] },
      });
    });

    it("takes the other characters literally and * as any run, even an empty one", () => {
      expect(nest(["a.ts", "a+x.ts", "axx.ts"], [{ parent: ".ts", child: "+*.ts" }])!.nested).toEqual({
        "a.ts": ["a+x.ts"],
      });
      expect(nest(["a.ts", "a.d.ts", "a.dXts"], [{ parent: ".ts", child: ".d*.ts" }])!.nested).toEqual({
        "a.ts": ["a.d.ts"],
      });
      expect(nest(["a.ts", "a.x.gen.js", "a.gen.y.js"], [{ parent: ".ts", child: ".*gen*.js" }])!.nested).toEqual({
        "a.ts": ["a.x.gen.js", "a.gen.y.js"],
      });
    });

    it("never nests a file under itself", () => {
      expect(nest(["a.ts", "b.ts"], [{ parent: ".ts", child: "*" }])).toBeNull();
      expect(nest(["a.ts", "b.ts"], [{ parent: ".ts", child: "*.ts" }])).toBeNull();
    });
  });

  it("nests several children under one parent", () => {
    const files = [node("/demo/App.spec.tsx"), node("/demo/App.test.tsx"), node("/demo/App.tsx")];
    const result = nestSiblings(files, [
      { parent: ".tsx", child: ".test.tsx" },
      { parent: ".tsx", child: ".spec.tsx" },
    ])!;
    expect(labels(result.nodes)).toEqual(["App.tsx"]);
    expect(result.nested.get("/demo/App.tsx")!.map((n) => n.label)).toEqual(["App.spec.tsx", "App.test.tsx"]);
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

  it("ships disabled, with rules that are all valid", () => {
    expect(DEFAULT_FILE_NESTING.enabled).toBe(false);
    expect(validRules(DEFAULT_FILE_NESTING_RULES)).toEqual(DEFAULT_FILE_NESTING_RULES);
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

  it("keeps a * rule for the next session", async () => {
    const rules = [{ parent: ".tsx", child: ".*.tsx" }];
    setFileNestingConfig({ enabled: true, rules });
    vi.resetModules();
    const fresh = await import("./fileNesting");
    expect(fresh.useFileNesting.getState().config).toEqual({ enabled: true, rules });
  });

  it("falls back to the defaults on unparsable storage", async () => {
    localStorage.setItem("openidea.projectTree.fileNesting", "{oops");
    vi.resetModules();
    const fresh = await import("./fileNesting");
    expect(fresh.useFileNesting.getState().config).toEqual(DEFAULT_FILE_NESTING);
  });
});

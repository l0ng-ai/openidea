import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { SymbolMatch } from "@/platform/ipc";
import { projectSymbolItems } from "./projectSymbols";

const docOf = (doc: string) => EditorState.create({ doc }).doc;

function symbol(over: Pick<SymbolMatch, "name" | "kind" | "path"> & Partial<SymbolMatch>): SymbolMatch {
  return {
    container: null,
    relPath: over.path.replace(/^\/p\//, ""),
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: over.name.length } },
    definition: true,
    score: 10,
    indices: [],
    ...over,
  };
}

const ctx = (doc: string, over: Partial<Parameters<typeof projectSymbolItems>[1]> = {}) => ({
  docPath: "/p/app/views.py",
  docText: docOf(doc),
  root: "/p",
  sourceRoots: [] as string[],
  ...over,
});

describe("projectSymbolItems", () => {
  it("keeps top-level definitions and maps kinds and modules", () => {
    const items = projectSymbolItems(
      [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "compute", kind: "function", path: "/p/shop/services.py" }),
        symbol({ name: "LIMIT", kind: "variable", path: "/p/shop/config.py" }),
        symbol({ name: "MAX", kind: "constant", path: "/p/shop/config.py" }),
        symbol({ name: "Contract", kind: "interface", path: "/p/shop/types.py" }),
        symbol({ name: "Mixin", kind: "trait", path: "/p/shop/types.py" }),
        symbol({ name: "Alias", kind: "typeAlias", path: "/p/shop/types.py" }),
        symbol({ name: "Record", kind: "struct", path: "/p/shop/types.py" }),
        symbol({ name: "Color", kind: "enum", path: "/p/shop/types.py" }),
      ],
      ctx("Ord"),
    );
    expect(items.map((i) => [i.label, i.kind, i.labelDescription])).toEqual([
      ["OrderProject", "class", "shop.models"],
      ["compute", "function", "shop.services"],
      ["LIMIT", "variable", "shop.config"],
      ["MAX", "constant", "shop.config"],
      ["Contract", "interface", "shop.types"],
      ["Mixin", "interface", "shop.types"],
      ["Alias", "class", "shop.types"],
      ["Record", "class", "shop.types"],
      ["Color", "class", "shop.types"],
    ]);
    expect(items[0]).toMatchObject({
      labelDetail: null,
      detail: null,
      documentation: null,
      sortText: null,
      filterText: null,
      preselect: false,
      deprecated: false,
      insertText: "OrderProject",
      isSnippet: false,
      replaceRange: null,
      replaceRangeTab: null,
      commitCharacters: [],
      command: null,
      data: null,
      server: 0,
      distance: null,
    });
  });

  it("skips nested, current-file, bound, unsupported, unimportable and malformed matches", () => {
    const items = projectSymbolItems(
      [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "Bound", kind: "variable", path: "/p/shop/other.py" }),
        symbol({ name: "Nested", kind: "function", path: "/p/shop/models.py", container: "Order" }),
        symbol({ name: "Here", kind: "class", path: "/p/app/views.py" }),
        symbol({ name: "Helper", kind: "method", path: "/p/shop/models.py" }),
        symbol({ name: "Weird", kind: "class", path: "/p/my-tool.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
        null as unknown as SymbolMatch,
        "broken" as unknown as SymbolMatch,
        { name: "NoPath", kind: "class" } as unknown as SymbolMatch,
      ],
      ctx("from shop.models import OrderProject\nBound = 1\nOrd"),
    );
    expect(items.map((i) => i.label)).toEqual(["OrderLine"]);
  });

  it("computes modules relative to the innermost source root", () => {
    const items = projectSymbolItems(
      [
        symbol({ name: "OrderProject", kind: "class", path: "/p/backend/shop/models.py" }),
        symbol({ name: "Other", kind: "class", path: "/p/tools/other.py" }),
      ],
      ctx("Ord", { sourceRoots: ["/p/backend"] }),
    );
    expect(items.map((i) => [i.label, i.labelDescription])).toEqual([
      ["OrderProject", "shop.models"],
      ["Other", "tools.other"],
    ]);
  });

  it("dedupes the same name and module, keeping the same name from another module", () => {
    const items = projectSymbolItems(
      [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/other.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
      ],
      ctx("Ord"),
    );
    expect(items.map((i) => [i.label, i.labelDescription])).toEqual([
      ["OrderProject", "shop.models"],
      ["OrderProject", "shop.other"],
      ["OrderLine", "shop.models"],
    ]);
  });

  it("builds import edits placed by importChanges", () => {
    const order = symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" });
    expect(projectSymbolItems([order], ctx("Ord"))[0]!.additionalEdits).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
        new_text: "from shop.models import OrderProject\n",
      },
    ]);
    expect(projectSymbolItems([order], ctx("import os\n\nOrd"))[0]!.additionalEdits).toEqual([
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
        new_text: "from shop.models import OrderProject\n",
      },
    ]);
    expect(projectSymbolItems([order], ctx("from shop.models import Other\n\nOrd"))[0]!.additionalEdits).toEqual([
      {
        range: { start: { line: 0, col: 29 }, end: { line: 0, col: 29 } },
        new_text: ", OrderProject",
      },
    ]);
  });

  it("builds a single-statement edit for each of many matches from several modules", () => {
    const doc = "from shop.models import Order\n\nOrd";
    const modules = ["shop.models", "shop.services", "shop.types", "billing.invoices", "billing.payments"];
    const matches = Array.from({ length: 30 }, (_, i) =>
      symbol({
        name: `Item${i}`,
        kind: "class",
        path: `/p/${modules[i % modules.length]!.split(".").join("/")}.py`,
      }),
    );
    const items = projectSymbolItems(matches, ctx(doc));
    expect(items.map((i) => i.label)).toEqual(matches.map((m) => m.name));
    for (const [i, item] of items.entries()) {
      const module = modules[i % modules.length]!;
      const name = `Item${i}`;
      expect(item.additionalEdits).toEqual(
        module === "shop.models"
          ? [
              {
                range: { start: { line: 0, col: 29 }, end: { line: 0, col: 29 } },
                new_text: `, ${name}`,
              },
            ]
          : [
              {
                range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
                new_text: `from ${module} import ${name}\n`,
              },
            ],
      );
    }
    const sameModule = items.filter((i) => i.labelDescription === "shop.services");
    expect(sameModule).toHaveLength(6);
    expect(sameModule.slice(0, 2).map((i) => i.additionalEdits)).toEqual([
      [
        {
          range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
          new_text: "from shop.services import Item1\n",
        },
      ],
      [
        {
          range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
          new_text: "from shop.services import Item6\n",
        },
      ],
    ]);
  });
});

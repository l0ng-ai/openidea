import { describe, expect, it } from "vitest";
import { checkBudgets, featureEntries, importChain, reachable, type ModuleGraph } from "./bundle-budget.ts";

const KB = 1024;
const graph: ModuleGraph = new Map(
  Object.entries({
    "src/main.tsx": { bytes: 10 * KB, imports: ["src/ui.ts"] },
    "src/ui.ts": { bytes: 20 * KB, imports: ["src/main.tsx"] },
    "src/features/log/index.ts": { bytes: 5 * KB, imports: ["src/ui.ts", "src/features/log/View.tsx"] },
    "src/features/log/View.tsx": { bytes: 30 * KB, imports: ["node_modules/@codemirror/view/index.js"] },
    "node_modules/@codemirror/view/index.js": { bytes: 100 * KB, imports: [] },
    "src/features/todo.ts": { bytes: 1 * KB, imports: [] },
  }),
);

describe("checkBudgets", () => {
  it("counts a module reached twice once", () => {
    const [report] = checkBudgets(graph, { main: { entries: ["src/main.tsx", "src/ui.ts"], maxKb: 30 } }, []);
    expect(report).toEqual({ name: "main", kb: 30, maxKb: 30, errors: [] });
  });

  it("reports what is over budget, forbidden (with how it is reached) or missing", () => {
    const [report] = checkBudgets(
      graph,
      { features: { entries: ["src/gone.ts", "@features"], maxKb: 100, forbidden: ["@codemirror/view", "mermaid"] } },
      ["src/features/log/index.ts"],
    );
    expect(report!.errors).toEqual([
      "no module src/gone.ts in the bundle",
      "loads 165 KB at start, more than its 100 KB",
      "must not load @codemirror/view: src/features/log/index.ts → src/features/log/View.tsx → node_modules/@codemirror/view/index.js",
    ]);
  });
});

it("names the shortest way to a module", () => {
  const reached = reachable(graph, ["src/features/log/index.ts"]);
  expect(importChain(reached, "src/ui.ts")).toEqual(["src/features/log/index.ts", "src/ui.ts"]);
});

it("finds the modules the features load", () => {
  const source = `[{ load: () => import("./log") }, { load: () => import("@/features/todo").then((m) => m) }, import("./log")]`;
  expect(featureEntries(source, graph)).toEqual(["src/features/log/index.ts", "src/features/todo.ts"]);
});

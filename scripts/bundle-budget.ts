/**
 * What each window loads before anyone opens anything: the modules its entry reaches through static
 * imports, against `perf/bundle-budgets.json`. A view, dialog or parser imported statically from a
 * feature's `index.ts` ends up here; `docs/en/contribute/architecture/frontend.mdx` lists the ways
 * to load one on demand.
 */
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Rendered size (after tree shaking, before minification) and static imports of every module. */
export type ModuleGraph = ReadonlyMap<string, { bytes: number; imports: readonly string[] }>;

export interface EntryBudget {
  /** Module ids the window starts with. `@features`: every feature `src/features/index.ts` activates. */
  entries: string[];
  maxKb: number;
  /** Parts of module ids that must not be reached. */
  forbidden?: string[];
}

export type BundleBudgets = Record<string, EntryBudget>;

/** Every module reached from `entries`, with the module that first imported it. */
export function reachable(graph: ModuleGraph, entries: readonly string[]): Map<string, string | null> {
  const from = new Map<string, string | null>();
  const queue: string[] = [];
  const visit = (id: string, importer: string | null) => {
    if (from.has(id) || !graph.has(id)) return;
    from.set(id, importer);
    queue.push(id);
  };
  for (const entry of entries) visit(entry, null);
  for (let id = queue.shift(); id !== undefined; id = queue.shift())
    for (const next of graph.get(id)!.imports) visit(next, id);
  return from;
}

const kb = (bytes: number) => Math.round(bytes / 1024);

export function importChain(reached: ReadonlyMap<string, string | null>, id: string): string[] {
  const chain: string[] = [];
  for (let at: string | null | undefined = id; at; at = reached.get(at)) chain.unshift(at);
  return chain;
}

export interface EntryReport {
  name: string;
  kb: number;
  maxKb: number;
  errors: string[];
}

export function checkBudgets(graph: ModuleGraph, budgets: BundleBudgets, features: readonly string[]): EntryReport[] {
  return Object.entries(budgets).map(([name, budget]) => {
    const entries = budget.entries.flatMap((entry) => (entry === "@features" ? features : [entry]));
    const errors = entries.filter((entry) => !graph.has(entry)).map((entry) => `no module ${entry} in the bundle`);
    const reached = reachable(graph, entries);
    let bytes = 0;
    for (const id of reached.keys()) bytes += graph.get(id)!.bytes;
    if (kb(bytes) > budget.maxKb) errors.push(`loads ${kb(bytes)} KB at start, more than its ${budget.maxKb} KB`);
    for (const part of budget.forbidden ?? []) {
      const found = [...reached.keys()].find((id) => id.includes(part));
      if (found) errors.push(`must not load ${part}: ${importChain(reached, found).join(" → ")}`);
    }
    return { name, kb: kb(bytes), maxKb: budget.maxKb, errors };
  });
}

/** The modules `src/features/index.ts` loads, as written there. */
export function featureEntries(source: string, graph: ModuleGraph): string[] {
  const specifiers = [...source.matchAll(/import\("([^"]+)"\)/g)].map(([, spec]) =>
    spec!.replace(/^\.\//, "src/features/").replace(/^@\//, "src/"),
  );
  return [...new Set(specifiers)].flatMap((path) => {
    const id = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map((end) => path + end).find((end) => graph.has(end));
    return id ? [id] : [];
  });
}

async function buildGraph(root: string): Promise<ModuleGraph> {
  const { build } = await import("vite");
  const graph = new Map<string, { bytes: number; imports: string[] }>();
  const name = (id: string) => relative(root, id).replaceAll("\\", "/");
  await build({
    root,
    mode: "production",
    logLevel: "error",
    build: { write: false, minify: false, reportCompressedSize: false },
    plugins: [
      {
        name: "bundle-budget",
        generateBundle(_, bundle) {
          const bytes = new Map<string, number>();
          for (const chunk of Object.values(bundle))
            if (chunk.type === "chunk")
              for (const [id, module] of Object.entries(chunk.modules))
                bytes.set(id, (bytes.get(id) ?? 0) + module.renderedLength);
          for (const id of this.getModuleIds())
            graph.set(name(id), {
              bytes: bytes.get(id) ?? 0,
              imports: this.getModuleInfo(id)?.importedIds.map(name) ?? [],
            });
        },
      },
    ],
  });
  return graph;
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const budgets = JSON.parse(readFileSync(resolve(root, "perf/bundle-budgets.json"), "utf8")) as BundleBudgets;
  const graph = await buildGraph(root);
  const features = featureEntries(readFileSync(resolve(root, "src/features/index.ts"), "utf8"), graph);
  const reports = checkBudgets(graph, budgets, features);
  for (const { name, kb: size, maxKb, errors } of reports) {
    console.log(`${errors.length ? "✗" : "✓"} ${name.padEnd(12)} ${String(size).padStart(6)} / ${maxKb} KB`);
    for (const error of errors) console.error(`    ${error}`);
  }
  if (reports.some((r) => r.errors.length)) {
    console.error(
      "\nLoad views, dialogs and parsers on demand (docs/en/contribute/architecture/frontend.mdx). Raise a budget in" +
        " perf/bundle-budgets.json only for code the window needs at start.",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

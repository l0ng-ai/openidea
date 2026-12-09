// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "..");

type Layer = "platform" | "ui" | "workbench" | "editor" | "features";

const FORBIDDEN: Record<Exclude<Layer, "features">, readonly Layer[]> = {
  platform: ["ui", "workbench", "editor", "features"],
  ui: ["workbench", "editor", "features"],
  workbench: ["features"],
  editor: ["features"],
};

// Known exceptions:
// - ui/paneHighlights.ts -> workbench: tracked in #9154 (moving usePaneShown to src/ui/paneShown.ts)
// - workbench/perfProbe.ts -> features: dev/perf-harness-only dynamic import of run/store
const ALLOWLIST: Record<string, true> = {
  "ui/paneHighlights.ts -> workbench": true,
  "workbench/perfProbe.ts -> features": true,
};

const IMPORT_RE =
  /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function targetLayer(filePath: string, specifier: string): Layer | null {
  let rel: string;
  if (specifier.startsWith("@/")) {
    rel = specifier.slice(2);
  } else if (specifier.startsWith(".")) {
    rel = relative(SRC, resolve(dirname(filePath), specifier)).replaceAll("\\", "/");
  } else {
    return null;
  }
  const head = rel.split("/")[0];
  if (head === "platform" || head === "ui" || head === "workbench" || head === "editor" || head === "features") {
    return head;
  }
  return null;
}

it("enforces downward-only layer import boundaries across platform, ui, workbench, and editor", () => {
  const violations: string[] = [];

  for (const layer of Object.keys(FORBIDDEN) as (keyof typeof FORBIDDEN)[]) {
    const blocked = FORBIDDEN[layer];
    const dir = resolve(SRC, layer);
    for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      const normalized = entry.replaceAll("\\", "/");
      if (!/\.tsx?$/.test(normalized) || /\.test\.tsx?$/.test(normalized) || normalized.includes("__tests__/")) {
        continue;
      }
      const fullPath = resolve(dir, entry);
      const relFile = `${layer}/${normalized}`;
      const code = readFileSync(fullPath, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      for (const match of code.matchAll(IMPORT_RE)) {
        const spec = match[1] ?? match[2];
        if (!spec) continue;
        const target = targetLayer(fullPath, spec);
        if (target && blocked.includes(target)) {
          const key = `${relFile} -> ${target}`;
          if (!ALLOWLIST[key]) violations.push(`${relFile} imports "${spec}" (${layer} -> ${target})`);
        }
      }
    }
  }

  expect(violations).toEqual([]);
});

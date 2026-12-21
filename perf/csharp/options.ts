import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { TargetName } from "./types.ts";

const ALL_TARGETS: readonly TargetName[] = ["unity", "large"];

export interface BenchmarkOptions {
  runs: number;
  warmup: number;
  settleMs: number;
  targets: TargetName[];
  largeProjects: number;
  largeFiles: number;
  outDir: string;
  roslyn?: string;
  openideaServer?: string;
  noBuild: boolean;
  keepWork: boolean;
}

function integerOption(name: string, raw: string, minimum: number): number {
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`--${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function selectedTargets(raw: string): TargetName[] {
  if (raw.trim() === "all") return [...ALL_TARGETS];
  const names = raw.split(",").map((value) => value.trim());
  if (names.some((name) => !name)) throw new Error("--target contains an empty selector");
  const targets: TargetName[] = [];
  for (const name of names) {
    if (!ALL_TARGETS.includes(name as TargetName)) {
      throw new Error(`unknown target ${name} (choose all, unity or large)`);
    }
    if (!targets.includes(name as TargetName)) targets.push(name as TargetName);
  }
  if (!targets.length) throw new Error("--target must select at least one target");
  return targets;
}

export function parseBenchmarkOptions(argv: readonly string[], root: string): BenchmarkOptions {
  const { values } = parseArgs({
    args: [...argv].filter((arg, i) => i > 0 || arg !== "--"),
    options: {
      runs: { type: "string", default: "5" },
      warmup: { type: "string", default: "1" },
      "settle-ms": { type: "string", default: "2000" },
      target: { type: "string", default: "all" },
      "large-projects": { type: "string", default: "20" },
      "large-files": { type: "string", default: "20" },
      out: { type: "string", default: "target/perf-csharp" },
      roslyn: { type: "string" },
      "openidea-server": { type: "string" },
      "no-build": { type: "boolean", default: false },
      "keep-work": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const runs = integerOption("runs", values.runs, 5);
  const warmup = integerOption("warmup", values.warmup, 0);
  const settleMs = integerOption("settle-ms", values["settle-ms"], 0);
  const largeProjects = integerOption("large-projects", values["large-projects"], 1);
  const largeFiles = integerOption("large-files", values["large-files"], 1);
  return {
    runs,
    warmup,
    settleMs,
    targets: selectedTargets(values.target),
    largeProjects,
    largeFiles,
    outDir: resolve(root, values.out),
    roslyn: values.roslyn,
    openideaServer: values["openidea-server"],
    noBuild: values["no-build"],
    keepWork: values["keep-work"],
  };
}

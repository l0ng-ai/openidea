/**
 * C# and Unity performance benchmark (`pnpm perf:csharp`).
 *
 * Measures startup to first completion and whole-solution readiness, completion latency
 * while typing, Roslyn process-tree memory, and Unity GUID go-to-definition on the Unity
 * fixture and a deterministic generated large solution.
 *
 *   pnpm perf:csharp                         5 measured runs on both targets (1 warmup)
 *   pnpm perf:csharp -- --target unity        only the Unity fixture
 *   pnpm perf:csharp -- --target large --large-projects 30 --large-files 30
 *   pnpm perf:csharp -- --runs 8 --warmup 0 --settle-ms 3000
 *   pnpm perf:csharp -- --roslyn /path/to/roslyn-language-server --openidea-server /path/to/openidea-server
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evidenceJson } from "../lib/trials.ts";
import { measureGuidTrial } from "./guid.ts";
import { parseBenchmarkOptions } from "./options.ts";
import { formatMarkdown, summarizeTargetTrials } from "./report.ts";
import { measureRoslynTrial } from "./roslyn.ts";
import { copyTemplate, generateLargeTemplate, prepareUnityTemplate } from "./targets.ts";
import {
  dotnetEnv,
  dotnetVersion,
  gitInfo,
  machineInfo,
  resolveDotnet,
  resolveOpenideaServer,
  resolveRoslyn,
} from "./tools.ts";
import type { BenchmarkReport, TargetReport, TargetSpec, TargetTrial } from "./types.ts";

const ROOT = resolve(import.meta.dirname, "../..");

const errorMessage = (error: unknown): string =>
  error instanceof AggregateError
    ? `${error.message}: ${error.errors.map(errorMessage).join("; ")}`
    : error instanceof Error
      ? error.message
      : String(error);

async function main() {
  const options = parseBenchmarkOptions(process.argv.slice(2), ROOT);
  mkdirSync(options.outDir, { recursive: true });
  const git = gitInfo(ROOT);
  const report: BenchmarkReport = {
    meta: {
      date: new Date().toISOString(),
      commit: git.commit,
      dirty: git.dirty,
      runs: options.runs,
      warmup: options.warmup,
      settleMs: options.settleMs,
      machine: machineInfo(),
      tools: {
        dotnet: "unknown",
        roslyn: "unknown",
        node: process.version,
        openideaServer: "unknown",
      },
      targets: [],
    },
    status: "failed",
    targets: [],
    errors: [],
  };
  let workRoot: string | null = null;
  try {
    const dotnet = resolveDotnet();
    report.meta.tools.dotnet = dotnetVersion(dotnet);
    const roslyn = resolveRoslyn({
      explicit: options.roslyn,
      outDir: options.outDir,
      dotnet,
      noBuild: options.noBuild,
    });
    report.meta.tools.roslyn = roslyn.version;
    const openidea = await resolveOpenideaServer({
      root: ROOT,
      explicit: options.openideaServer,
      noBuild: options.noBuild,
    });
    report.meta.tools.openideaServer = openidea.version;
    workRoot = mkdtempSync(join(tmpdir(), "openidea-csharp-benchmark-"));
    const templates: TargetSpec[] = [];
    if (options.targets.includes("unity")) templates.push(prepareUnityTemplate(ROOT, workRoot, dotnet));
    if (options.targets.includes("large"))
      templates.push(generateLargeTemplate(workRoot, options.largeProjects, options.largeFiles));
    report.meta.targets = templates.map((target) => ({
      name: target.name,
      title: target.title,
      description: target.description,
    }));
    const env = dotnetEnv(dotnet);
    for (const target of templates) {
      const trials: TargetTrial[] = [];
      const total = options.warmup + options.runs;
      process.stdout.write(`${target.name.padEnd(6)} `);
      for (let i = 0; i < total; i++) {
        const phase = i < options.warmup ? "warmup" : "measured";
        const index = phase === "warmup" ? i + 1 : i - options.warmup + 1;
        const trialDir = join(workRoot, "runs", target.name, `${phase}-${index}`);
        let trial: TargetTrial = { phase, index, status: "error", metrics: {} };
        try {
          copyTemplate(target.templateDir, trialDir);
          // oxlint-disable-next-line no-await-in-loop -- each trial launches fresh processes and must finish before the next
          const roslynResult = await measureRoslynTrial({
            roslyn: roslyn.command,
            env,
            root: trialDir,
            target,
            settleMs: options.settleMs,
          });
          // oxlint-disable-next-line no-await-in-loop -- the GUID measurement reuses the same fresh trial copy
          const guidResult = await measureGuidTrial({ server: openidea, target, root: trialDir });
          trial = {
            phase,
            index,
            status: "ok",
            metrics: { ...roslynResult.metrics, ...guidResult.metrics },
            typingLatenciesMs: roslynResult.typingLatenciesMs,
            guidLatenciesMs: guidResult.guidLatenciesMs,
            checks: { ...roslynResult.checks, ...guidResult.checks },
          };
          process.stdout.write(phase === "warmup" ? "w" : ".");
        } catch (error) {
          trial.error = errorMessage(error);
          report.errors.push(`${target.name} ${phase} ${index}: ${trial.error}`);
          process.stdout.write("!");
        } finally {
          if (!options.keepWork) rmSync(trialDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
        trials.push(trial);
      }
      process.stdout.write("\n");
      const summary = summarizeTargetTrials(trials, options.runs);
      report.errors.push(...summary.errors.map((error) => `${target.name}: ${error}`));
      const targetReport: TargetReport = {
        name: target.name,
        title: target.title,
        description: target.description,
        metrics: summary.metrics,
        samples: summary.samples,
        trials,
      };
      report.targets.push(targetReport);
    }
  } catch (error) {
    report.errors.push(errorMessage(error));
  } finally {
    if (workRoot) {
      if (options.keepWork) console.log(`Work files kept at ${workRoot}`);
      else rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  const failed =
    report.errors.length > 0 ||
    report.targets.length !== options.targets.length ||
    report.targets.some((target) => target.trials.some((trial) => trial.status !== "ok"));
  report.status = failed ? "failed" : "complete";
  writeFileSync(join(options.outDir, "report.json"), evidenceJson(report) + "\n");
  const markdown = formatMarkdown(report);
  writeFileSync(join(options.outDir, "report.md"), markdown);
  console.log();
  console.log(markdown);
  console.log(`JSON: ${join(options.outDir, "report.json")}`);
  process.exit(report.status === "complete" ? 0 : 1);
}

await main();

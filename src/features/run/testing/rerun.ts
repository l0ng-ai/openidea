/**
 * "Rerun Failed Tests": derives a run configuration that runs only the failed
 * tests of a previous run, using each framework's own filter syntax.
 */
import { selectPluginTests } from "@/workbench/contributions";
import { phpunitArgs, phpunitFilter } from "./phpunit";
import type { RunConfig } from "@/platform/ipc";
import { formatArgs, parseArgs } from "../configs";
import { isJunitRunner } from "../application";
import { JUNIT_RUNNER_MAIN } from "@/platform/javaLaunch";
import { lastGradleTestTask } from "@/platform/buildModel";
import { appendScriptArgs } from "../scriptArgs";
import { djangoTestsOf } from "../djangoTypes";
import { goTestParts, withoutGoSelection } from "../goArguments";
import { instrumentationClass } from "../gradleModuleTests";
import { withMavenTests } from "../mavenTests";
import { frameworkFor } from "./index";
import { cargoRerunArgs, cargoRunOf, isCargoDoctest } from "./cargoRerun";
import { vitestProject } from "./js";
import { runnerOf } from "./watch";
import { jvmMethodName } from "./jvm";
import { dotnetFilter } from "./dotnet";
import { xcodeOnlyTesting } from "./xcode";
import { pytestNodeId, pytestSelection } from "./pytest";
import { cypressSelection } from "./cypress";
import { playwrightProject, playwrightTitles, splitPlaywrightTags } from "./playwright";
import { withNodeTestNamePattern } from "./nodeTest";
import { doctestRerunArgs } from "./pythonDoctest";
import { unittestRerunArgs } from "./pythonUnittest";
import { nodeStatus, type TestNode, type TestResults } from "./results";
import type { TestStatus } from "./types";
import { unityTestFilterForPaths } from "./unity";

/** Paths of failed tests: failed leaves, plus failed suites without any failed children reported. */
export function failedTestPaths(results: Pick<TestResults, "roots">): string[][] {
  const out: string[][] = [];
  const memo = new Map<TestNode, TestStatus | null>();
  const visit = (n: TestNode) => {
    if (n.children.length === 0) {
      if (n.own === "failed") out.push(n.path);
      return;
    }
    const failedChildren = n.children.filter((c) => nodeStatus(c, memo) === "failed");
    if (failedChildren.length === 0) {
      if (n.own === "failed") out.push(n.path);
      return;
    }
    failedChildren.forEach(visit);
  };
  results.roots.forEach(visit);
  return out;
}

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const unique = <T>(xs: T[]) => [...new Set(xs)];

/** Splits `args` at the first `--` (args for the test binary / runner). */
function splitDashDash(args: string[]): { before: string[]; after: string[] | null } {
  const i = args.indexOf("--");
  return i < 0 ? { before: args, after: null } : { before: args.slice(0, i), after: args.slice(i + 1) };
}

/** Removes `flag value` / `flag=value` pairs. */
function dropFlag(args: string[], flags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flags.includes(a)) {
      i++;
      continue;
    }
    if (flags.some((f) => a.startsWith(f + "="))) continue;
    out.push(a);
  }
  return out;
}

function dotnetArgs(base: string[], filter: string): string[] {
  const { before, after } = splitDashDash(base);
  return [...dropFlag(before, ["--filter"]), "--filter", filter, ...(after ? ["--", ...after] : [])];
}

/** A file as the runner's argument: Vitest looks for the text, Jest takes a pattern; a script may run either. */
function jsFileArgs(config: RunConfig, file: string): string[] {
  if (!/[()[\]{}+*?^$|]/.test(file)) return [file];
  const runner = [config.command, ...config.args].map(runnerOf).find((r) => r !== null);
  if (runner === "vitest") return [file];
  return runner === "jest" ? [escapeRegExp(file)] : [file, escapeRegExp(file)];
}

function jsArgs(config: RunConfig, paths: string[][]): string[] | null {
  const base = config.args;
  const files = unique(paths.map((p) => p[0]!).filter(Boolean));
  const project = vitestProject(paths[0]!);
  // The runners match suites and test joined by a space. A title with the reporters' own separator
  // may have been split at it (`js.ts`): the separator is optional between names.
  const pattern = (names: string[]) => names.map(escapeRegExp).join(" (?:[>\\u203a] )?");
  const names = unique(
    paths
      .map((p) => p.slice(project === null ? 1 : 2))
      .filter((p) => p.length)
      .map(pattern),
  );
  if (!files.length) return null;
  const { before, after } = splitDashDash(base);
  const flags = ["-t", "--testNamePattern", ...(project === null ? [] : ["--project"])];
  const args = after === null ? dropFlag(before, flags) : [...before, "--", ...dropFlag(after, flags)];
  const filter = names.length ? ["-t", `^(?:${names.join("|")})$`] : [];
  return appendScriptArgs(config.command, args, [
    ...files.flatMap((f) => jsFileArgs(config, f)),
    ...filter,
    ...(project === null ? [] : ["--project", project]),
  ]);
}

/**
 * Matches a test in Playwright's grep text, where tags follow the title of the describe block or test
 * that declares them; the results have them all after the last title.
 */
function playwrightTitlePattern(titles: string[]): string {
  if (!titles.length) return "";
  const { title, tags } = splitPlaywrightTags(titles.at(-1)!);
  const tagged = tags.map((tag) => `(?=.* ${escapeRegExp(tag)}(?: |$))`).join("");
  return tagged + [...titles.slice(0, -1), title].map(escapeRegExp).join("(?: @\\S+)* ");
}

/**
 * Playwright: the files, `--grep` on the describe chain and title (its grep text is the project,
 * the file relative to the test directory, the titles and the tags, space separated), and the
 * project when the run named one (`testsConfigs` splits a selection by project).
 */
function playwrightArgs(config: RunConfig, paths: string[][]): string[] | null {
  const files = unique(paths.map((p) => p[0]!).filter(Boolean));
  if (!files.length) return null;
  const titles = unique(paths.map((p) => playwrightTitlePattern(playwrightTitles(p))).filter(Boolean));
  const project = playwrightProject(paths[0]!);
  const grep = titles.length ? ["--grep", `(?:^| )(?:${titles.join("|")})(?: @\\S+)*$`] : [];
  const { before, after } = splitDashDash(config.args);
  const flags = ["-g", "--grep", ...(project === null ? [] : ["--project"])];
  const args = after === null ? dropFlag(before, flags) : [...before, "--", ...dropFlag(after, flags)];
  return appendScriptArgs(config.command, args, [
    ...files,
    ...grep,
    ...(project === null ? [] : ["--project", project]),
  ]);
}

function goArgs(base: string[], paths: string[][], file?: string): string[] | null {
  const pkgs = unique(paths.map((p) => p[0]!).filter(Boolean));
  if (pkgs.length !== 1) return null;
  const parts = goTestParts(base);
  const targets = file ? [file] : pkgs.includes("command-line-arguments") ? parts.targets : pkgs;
  if (paths.some((path) => path.length === 1)) return ["test", ...parts.flags, ...targets, ...parts.program];
  const pattern = (selected: string[][]) =>
    unique(
      selected.map((path) =>
        path
          .slice(1)
          .map((name) => `^${escapeRegExp(name)}$`)
          .join("/"),
      ),
    ).join("|");
  const benchmarks = paths.filter((path) => path[1]?.startsWith("Benchmark"));
  const tests = paths.filter((path) => !path[1]?.startsWith("Benchmark"));
  return [
    "test",
    ...withoutGoSelection(parts.flags),
    "-run",
    tests.length ? pattern(tests) : "^$",
    ...(benchmarks.length ? ["-bench", pattern(benchmarks)] : []),
    ...targets,
    ...withoutGoSelection(parts.program),
  ];
}

function jvmArgs(config: RunConfig, paths: string[][]): string[] | null {
  // `[class, method]`, or `[class, method, invocation]`: an invocation reruns its method.
  const tests = paths.filter((p) => p.length >= 2).map((p) => ({ cls: p[0]!, method: jvmMethodName(p[1]!) }));
  const classes = unique(paths.filter((p) => p.length === 1).map((p) => p[0]!));
  if (!tests.length && !classes.length) return null;
  if (isJunitRunner(config)) {
    const runner = config.args.slice(0, config.args.indexOf(JUNIT_RUNNER_MAIN) + 1);
    return [...runner, ...unique(tests.map((t) => `${t.cls}#${t.method}`)), ...classes];
  }
  if (config.kind === "maven" || /\bmvnw?\b/.test(config.command)) {
    const byClass = new Map<string, string[]>();
    for (const t of tests) byClass.set(t.cls, [...(byClass.get(t.cls) ?? []), t.method]);
    const specs = [
      ...[...byClass].map(([cls, ms]) => `${cls}#${unique(ms).join("+")}`),
      ...classes.filter((c) => !byClass.has(c)),
    ];
    return withMavenTests(config.args, specs.join(","));
  }
  if (config.kind === "gradle" && config.args.some((a) => a.startsWith(instrumentationClass))) {
    const filters = unique([...tests.map((t) => `${t.cls}#${t.method}`), ...classes]);
    return [
      ...config.args.filter((a) => !a.startsWith(instrumentationClass)),
      instrumentationClass + filters.join(","),
    ];
  }
  const filters = [...unique(tests.map((t) => `${t.cls}.${t.method}`)), ...classes].flatMap((f) => ["--tests", f]);
  const args = dropFlag(config.args, ["--tests"]);
  // `--tests` applies to the task just before it: the run's last test task (`checkstyleMain
  // :api:unitTests jar`), else `test` (a `build` or `check` run).
  const at = lastGradleTestTask(args);
  return at < 0 ? [...args, "test", ...filters] : [...args.slice(0, at + 1), ...filters, ...args.slice(at + 1)];
}

/** Leaf test paths under the given nodes (a node without reported children stands for itself). */
export function leafTestPaths(nodes: readonly TestNode[]): string[][] {
  const out: string[][] = [];
  const seen = new Set<string>();
  const visit = (n: TestNode) => {
    if (n.children.length) return n.children.forEach(visit);
    const key = n.path.join("\u0000");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n.path);
  };
  nodes.forEach(visit);
  return out;
}

/** Config running only `paths` (failed test paths from the results tree), or null when unsupported. */
export function rerunFailedConfig(config: RunConfig, paths: string[][]): RunConfig | null | Promise<RunConfig | null> {
  const configs = rerunFailedConfigs(config, paths);
  const single = (configs: RunConfig[]) => (configs.length === 1 ? configs[0]! : null);
  return configs instanceof Promise ? configs.then(single) : single(configs);
}

export function rerunFailedConfigs(config: RunConfig, paths: string[][]): RunConfig[] | Promise<RunConfig[]> {
  const baseName = config.name.replace(/^Failed: /, "");
  return testsConfigs(config, paths, `Failed: ${baseName}`);
}

/**
 * Go filters apply to every package of an invocation, Cargo's to every test binary, Playwright's and
 * Vitest's to every project: each keeps its own selection.
 */
export function testsConfigs(config: RunConfig, paths: string[][], name: string): RunConfig[] | Promise<RunConfig[]> {
  if (!paths.length) return [];
  if (config.params?.framework === "plugin") {
    const selected = testsConfig(config, paths, name);
    const list = (config: RunConfig | null) => (config ? [config] : []);
    return selected instanceof Promise ? selected.then(list) : list(selected);
  }
  const groups = new Map<string, string[][]>();
  const framework = frameworkFor(config);
  const keyOf = (path: string[]) => {
    if (framework === "go") return path[0] ?? "";
    if (framework === "cargo") return cargoRunOf(config.args, path);
    if (framework === "js") return vitestProject(path) ?? "";
    return framework === "playwright" ? (playwrightProject(path) ?? "") : "";
  };
  for (const path of paths) {
    if (framework === "cargo" && isCargoDoctest(path)) continue;
    const key = keyOf(path);
    const group = groups.get(key) ?? [];
    group.push(path);
    groups.set(key, group);
  }
  return [...groups].flatMap(([pkg, selected]) => {
    const derived = builtinTestsConfig(config, selected, groups.size > 1 ? `${name} (${pkg})` : name);
    if (!derived) return [];
    return [{ ...derived, id: groups.size > 1 ? `context:tests:${config.id}:${pkg}` : derived.id }];
  });
}

/** Config running only the tests at `paths` (test tree paths), named `name`; null when unsupported. */
export function testsConfig(
  config: RunConfig,
  paths: string[][],
  name: string,
): RunConfig | null | Promise<RunConfig | null> {
  if (!paths.length) return null;
  if (config.params?.framework === "plugin") {
    return selectPluginTests(config.id, paths)
      .then((args) => (args === null ? null : { ...config, args, name, detected: true, env: { ...config.env } }))
      .catch(() => null);
  }
  return builtinTestsConfig(config, paths, name);
}

function builtinTestsConfig(config: RunConfig, paths: string[][], name: string): RunConfig | null {
  if (!paths.length) return null;
  let args: string[] | null;
  switch (frameworkFor(config)) {
    case "dotnet": {
      const filter = dotnetFilter(paths);
      if (!filter) return null;
      args = dotnetArgs(config.args, filter);
      if (config.kind === "dotnet-test") {
        return {
          ...config,
          args,
          name,
          detected: true,
          env: { ...config.env },
          params: {
            ...config.params,
            testMethods: JSON.stringify([...new Set(paths.map((p) => `${p[1]}.${p[2]}`))]),
            programArgs: formatArgs(dotnetArgs(parseArgs(config.params?.programArgs || ""), filter)),
          },
        };
      }
      break;
    }
    case "cargo":
      args = cargoRerunArgs(config.args, paths);
      break;
    case "js":
      args = jsArgs(config, paths);
      break;
    case "playwright":
      args = playwrightArgs(config, paths);
      break;
    case "cypress": {
      // Tree files may be relative to the specs' common folder (see `cypress.ts`): `**/` finds them from the project.
      const files = unique(paths.map((p) => p[0]!).filter(Boolean)).map((f) => (f.startsWith("**/") ? f : `**/${f}`));
      const names = unique(paths.filter((p) => p.length > 1).map((p) => p.slice(1).join(" ")));
      if (!files.length) return null;
      return { ...config, ...cypressSelection(config, files, { grep: names }), name, detected: true };
    }
    case "node-test": {
      // The files narrow a script's run when it gives `node --test` no patterns of its own; the names always do.
      const files = unique(paths.map((p) => p[0]!).filter(Boolean));
      const names = unique(paths.filter((p) => p.length > 1).map((p) => p.slice(1).join(" ")));
      if (!files.length) return null;
      const env = names.length
        ? withNodeTestNamePattern(config.env, `^(?:${names.map(escapeRegExp).join("|")})$`)
        : { ...config.env };
      return { ...config, args: appendScriptArgs(config.command, config.args, files), name, detected: true, env };
    }
    case "mocha": {
      // Mocha's `--grep` matches a test's full title: its describe chain and name, space separated.
      const files = unique(paths.map((p) => p[0]!).filter(Boolean));
      const names = unique(paths.filter((p) => p.length > 1).map((p) => p.slice(1).join(" ")));
      if (!files.length) return null;
      const { before, after } = splitDashDash(config.args);
      const flags = ["-g", "--grep", "-f", "--fgrep"];
      const base = after === null ? dropFlag(before, flags) : [...before, "--", ...dropFlag(after, flags)];
      const grep = names.length ? ["--grep", `^(?:${names.map(escapeRegExp).join("|")})$`] : [];
      args = appendScriptArgs(config.command, base, [...files, ...grep]);
      break;
    }
    case "jasmine": {
      // Jasmine's `--filter=` matches a spec's full name: its describe chain and name, space separated.
      // A failed suite (`afterAll`) has no spec of that name: its name followed by a space matches its specs.
      const files = unique(paths.map((p) => p[0]!).filter(Boolean));
      const names = unique(paths.filter((p) => p.length > 1).map((p) => p.slice(1).join(" ")));
      if (!files.length) return null;
      const filter = names.length ? [`--filter=^(?:${names.map(escapeRegExp).join("|")})(?: |$)`] : [];
      args = appendScriptArgs(config.command, dropFlag(config.args, ["--filter"]), [...files, ...filter]);
      break;
    }
    case "pytest": {
      const ids = unique(paths.map(pytestNodeId));
      if (!ids.length) return null;
      return { ...config, ...pytestSelection(config, ids, true), name, detected: true, env: { ...config.env } };
    }
    case "unittest": {
      // Django: dotted labels (`polls.tests.QuestionTests.test_x`) in place of the run's own target.
      const tests = djangoTestsOf(config, unique(paths.map((p) => p.join("."))));
      if (!tests) return null;
      return { ...config, ...tests, name, detected: true, env: { ...config.env } };
    }
    case "python-unittest":
      args = unittestRerunArgs(config.args, paths);
      break;
    case "python-doctest":
      args = doctestRerunArgs(config.args, paths);
      break;
    case "phpunit":
      args = phpunitArgs(config.command, config.args, { filter: phpunitFilter(paths, "leaf") });
      break;
    case "go":
      args = goArgs(config.args, paths, config.params?.scope === "file" ? config.params.target : undefined);
      break;
    case "zig": {
      // `zig test <file>` filters directly. A build-based run (`zig build test`) forwards no
      // args to the test binary, so it re-runs through the module root the detection recorded
      // — exact for projects whose tests live in one module's import graph.
      const file = config.args[0] === "test" ? config.args[1] : config.params?.testRoot;
      const names = unique(paths.map((p) => p[p.length - 1]!).filter(Boolean));
      if (!file || !names.length) {
        args = null;
        break;
      }
      const rest = dropFlag(config.args[0] === "test" ? config.args.slice(2) : [], ["--test-filter"]);
      args = ["test", file, ...rest, ...names.flatMap((n) => ["--test-filter", n])];
      break;
    }
    case "swift": {
      // `--filter` per test: a regular expression over `Module.Type/test()` (XCTest on Linux names
      // no module), so the path's parts may be joined by either separator.
      const filters = unique(
        paths.map((p) => String.raw`\b${p.map((n) => escapeRegExp(n.replace(/\(.*\)$/, ""))).join("[./]")}\b`),
      );
      args = [...dropFlag(config.args, ["--filter"]), ...filters.flatMap((f) => ["--filter", f])];
      break;
    }
    case "jvm":
      args = jvmArgs(config, paths);
      break;
    case "xcode":
      args = [...config.args.filter((a) => !a.startsWith("-only-testing:")), ...xcodeOnlyTesting(paths)];
      break;
    case "unity": {
      const filter = unityTestFilterForPaths(paths, config.params?.filter);
      if (filter === null) return null;
      return { ...config, params: { ...config.params, filter }, name, detected: true, env: { ...config.env } };
    }
    default:
      args = null;
  }
  if (!args) return null;
  return {
    ...config,
    args,
    name,
    detected: true,
    env: { ...config.env },
    ...(frameworkFor(config) === "go" && config.params?.goKind
      ? {
          cwd: config.params.module || config.cwd,
          params:
            config.params.scope === "file"
              ? {
                  ...config.params,
                  pattern: args.includes("-run") ? args[args.indexOf("-run") + 1]! : "",
                  toolArgs: formatArgs(dropFlag(goTestParts(args).flags, ["-run", "-test.run"])),
                  programArgs: formatArgs(goTestParts(args).program.slice(1)),
                }
              : { module: config.params.module ?? "", useTags: config.params.useTags ?? "true" },
        }
      : {}),
  };
}

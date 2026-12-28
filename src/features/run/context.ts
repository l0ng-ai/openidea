/**
 * "Run Context Configuration" (⌃⇧R): derives a run configuration from the
 * active file — the file's tests for test files, the matching run target or a
 * direct interpreter invocation for main files. Best effort, IDEA-style.
 */
import { useBuildModel } from "@/platform/buildModel";
import type { RunConfig } from "@/platform/ipc";
import { validateLanguages, type PythonTestRunner } from "@/platform/languageSettings";
import { isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { jvmModuleDir } from "@/platform/javaLaunch";
import { djangoLabel, djangoTestsOf, hasDjangoTests } from "./djangoTypes";
import { androidFileTest, androidTestUnavailable, inGradleModule } from "./gradleModuleTests";
import { pythonTargets } from "./pythonTargets";
import { systemPython } from "./pythonTypes";
import { cypressSelection, isCypressComponentSpec } from "./testing/cypress";
import { phpunitArgs } from "./testing/phpunit";
import { pytestSelection } from "./testing/pytest";
import { unittestSelection } from "./testing/pythonUnittest";
import { rspecSelection } from "./rubyTypes";
import { frameworkFor } from "./testing";
import { goTestParts } from "./goArguments";
import { cargoTestArgs } from "./cargoType";
import { goBuildType } from "./goTypes";
import { isWindows } from "./jvmTypes";
import { withMavenTests } from "./mavenTests";
import { typeFor } from "./types";
import { runTemplate } from "./runTemplates";
import { appendScriptArgs } from "./scriptArgs";
import { csharpTargets } from "./csharpTargets";
import { unityTestFilterForPaths } from "./testing/unity";

export type FileRole = "test" | "main" | "script" | null;

/** `django`: a Django project, whose default test module is `tests.py` (elsewhere a script). */
export function fileRole(
  relPath: string,
  content?: string,
  windows = isWindows(),
  django = false,
  cargoRoots: readonly string[] = [],
): FileRole {
  if (/\.cs$/i.test(relPath) && content && csharpTargets(content).some((target) => target.kind === "test"))
    return "test";
  const name = relPath.split("/").pop() ?? relPath;
  // Only fall back to Python naming conventions when the source is unavailable.
  if (name.endsWith(".py") && content !== undefined)
    return pythonTargets(content.split("\n")).some((t) => t.kind !== "main") ? "test" : "script";
  // A JVM class with a `main` is a runnable program even when its name looks like
  // a test's (`Test.java`): content decides before the test-name pattern does.
  if (/\.(kt|java)$/.test(name) && content !== undefined && /\bfun\s+main\s*\(|static\s+void\s+main\s*\(/.test(content))
    return "main";
  if (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
    /(^|\/)__tests__\//.test(relPath) ||
    /^test_.*\.py$|_test\.py$/.test(name) ||
    (django && name === "tests.py") ||
    /_test\.go$/.test(name) ||
    /Test\.php$/.test(name) ||
    /_(spec|test)\.rb$|^test_.*\.rb$/.test(name) ||
    /(Test|Tests|Spec|IT)\.(kt|java|scala|groovy)$/.test(name) ||
    (/(^|\/)tests\/[^/]+\.rs$/.test(relPath) && name !== "mod.rs")
  )
    return "test";
  if (/(^|\/)src\/main\.rs$|(^|\/)src\/bin\/[^/]+\.rs$/.test(relPath)) return "main";
  if (/\.go$/.test(name) && content !== undefined && /^\s*package\s+main\b/m.test(content)) return "main";
  if (/\.(py|rb|sh|bash|zsh|[cm]?js|ts)$/.test(name)) return "script";
  if (windows && /\.(bat|cmd)$/i.test(name)) return "script";
  const target = cargoDirTarget(relPath, cargoRoots);
  return target?.kind === "test" ? "test" : target?.kind === "bin" ? "main" : null;
}

const SINGLE_FILE_TARGET = /(^|\/)(src\/main|src\/bin\/[^/]+|examples\/[^/]+|tests\/[^/]+)\.rs$/;

/**
 * Cargo's `src/bin/<name>/main.rs`, `examples/<name>/main.rs` or `tests/<name>/main.rs` target, at the root of
 * the innermost package of `roots` holding the file; none where that package is unknown.
 */
export function cargoDirTarget(
  relPath: string,
  roots: readonly string[],
): { kind: "bin" | "example" | "test"; name: string } | undefined {
  const root = roots
    .filter((r) => r === "" || relPath.startsWith(`${r}/`))
    .reduce<string | undefined>((a, r) => (a === undefined || r.length > a.length ? r : a), undefined);
  // Paths main's single-file forms already classify keep that.
  if (root === undefined || SINGLE_FILE_TARGET.test(relPath)) return undefined;
  const m = /^(src\/bin|examples|tests)\/([^/]+)\/main\.rs$/.exec(root ? relPath.slice(root.length + 1) : relPath);
  if (!m) return undefined;
  return { kind: m[1] === "src/bin" ? "bin" : m[1] === "examples" ? "example" : "test", name: m[2]! };
}

/**
 * Directories of the detected Cargo packages, relative to the project root. A workspace root counts only when
 * it is a package too (it has a `cargo test -p` configuration of its own).
 */
export function cargoRoots(configs: readonly RunConfig[]): string[] {
  const cargo = configs.filter((c) => c.kind === "cargo" && c.detected && !c.args.includes("--workspace"));
  return [...new Set(cargo.map(configScope))];
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.[^.]+$/, "");

/** Kinds whose test configs can run a file of this extension. */
function testKinds(relPath: string): string[] {
  if (/\.cs$/i.test(relPath)) return ["unity-test", "dotnet-test"];
  if (/\.[cm]?[jt]sx?$/.test(relPath)) return ["npm", "deno", "bun", "node", "cypress"];
  if (/\.py$/.test(relPath)) return ["pytest", "unittest", "python", "django-test"];
  if (/\.php$/.test(relPath)) return ["phpunit"];
  if (/_spec\.rb$/.test(relPath)) return ["rspec", "rake", "ruby"];
  if (/(^|\/)test_[^/]*\.rb$|_test\.rb$/.test(relPath)) return ["rake", "rspec", "ruby"];
  if (/\.go$/.test(relPath)) return ["go"];
  if (/\.rs$/.test(relPath)) return ["cargo"];
  if (/\.(kt|java|groovy)$/.test(relPath)) return ["gradle", "maven"];
  // sbt first: it is Scala's build tool, and its test configurations know the subproject.
  if (/\.scala$/.test(relPath)) return ["sbt", "gradle", "maven"];
  return [];
}

/** The module owning a configuration's targets, relative to the project root. */
export function configScope(config: RunConfig): string {
  if (config.kind === "dotnet" || config.kind === "dotnet-test")
    return dirOf((config.params?.project || "").replace(/\\/g, "/"));
  return (
    config.kind === "go"
      ? (config.params?.module ?? config.module ?? config.cwd ?? "")
      : (config.module ?? config.cwd ?? "")
  )
    .replace(/^\.(?:\/|$)/, "")
    .replace(/\/+$/, "");
}

/** Configs whose working directory most specifically contains `relPath` (ties in their original order). */
export function allClosest(configs: readonly RunConfig[], relPath: string): RunConfig[] {
  const score = (c: RunConfig) => {
    const cwd = configScope(c);
    if (!cwd) return 0;
    return relPath === cwd || relPath.startsWith(cwd + "/") ? cwd.length : -1;
  };
  const scored = configs
    .filter((c) => !c.id.startsWith("context:"))
    .map((c) => [c, score(c)] as const)
    .filter(([, s]) => s >= 0);
  const best = Math.max(...scored.map(([, s]) => s));
  return scored.filter(([, s]) => s === best).map(([c]) => c);
}

/** Config whose working directory most specifically contains `relPath`. */
function closest(configs: RunConfig[], relPath: string): RunConfig | undefined {
  return allClosest(configs, relPath)[0];
}

/** `relPath` relative to the working directory of `config`. */
export function relToCwd(relPath: string, config: RunConfig): string {
  const cwd = (config.kind === "go" ? configScope(config) : (config.cwd ?? ""))
    .replace(/^\.(?:\/|$)/, "")
    .replace(/\/+$/, "");
  return relPath === cwd ? "" : cwd && relPath.startsWith(cwd + "/") ? relPath.slice(cwd.length + 1) : relPath;
}

function derived(base: RunConfig, relPath: string, patch: Partial<RunConfig>): RunConfig {
  const name = relPath.split("/").pop() ?? relPath;
  return {
    ...base,
    id: `context:${base.id}:${relPath}`,
    name,
    detected: true,
    env: { ...base.env },
    ...patch,
  };
}

/**
 * The project's Python interpreter as `(command, leading args)`, derived from
 * detected configs (venv / uv / poetry), or null when none says.
 */
export function projectPython(configs: RunConfig[], relPath?: string): { command: string; prefix: string[] } | null {
  if (relPath !== undefined)
    configs = allClosest(
      configs.filter((c) => PYTHON_KINDS.includes(c.kind)),
      relPath,
    );
  // A detected configuration says what the project uses; one made by hand only what it runs itself.
  const py =
    configs.find((c) => c.kind === "python" && c.detected) ??
    configs.find((c) => c.kind === "python") ??
    configs.find((c) => c.kind === "unittest");
  if (py) {
    // The interpreter part ends where the program starts: `-m`, or the script (`manage.py`). What follows
    // (`runserver`, `test`…) belongs to that program, never to the interpreter.
    const end = py.args.findIndex((a) => a === "-m" || a.endsWith(".py"));
    const python = py.args.findIndex((a) => /^python[\d.]*$/.test(a));
    return {
      command: py.command,
      prefix: py.args.slice(0, end >= 0 ? end : python + 1),
    };
  }
  const pytest = configs.find((c) => c.kind === "pytest");
  if (!pytest) return null;
  const venvTool = /^(.*[/\\](?:bin|Scripts)[/\\])pytest(\.exe)?$/.exec(pytest.command);
  if (venvTool) return { command: `${venvTool[1]}python${venvTool[2] ?? ""}`, prefix: [] };
  const m = pytest.args.indexOf("-m");
  if (m >= 0 && pytest.args[m + 1] === "pytest") return { command: pytest.command, prefix: pytest.args.slice(0, m) };
  if (pytest.args[0] === "run" && pytest.args[1] === "pytest")
    return { command: pytest.command, prefix: ["run", "python"] };
  return null;
}

/** Kinds of a Python project's configurations. */
export const PYTHON_KINDS = ["python", "pytest", "unittest", "doctest", "django-test", "flask", "fastapi", "celery"];

/** Settings › Python › Testing › Default test runner. */
export function pythonTestRunner(): PythonTestRunner {
  return validateLanguages(useProject.getState().settings?.languages).python.testRunner;
}

/** A module of unittest tests (and not pytest's): Autodetect runs it with unittest. */
const isUnittestModule = (content: string) =>
  /^[ \t]*(?:import|from)[ \t]+unittest\b/m.test(content) && !/^[ \t]*(?:import|from)[ \t]+pytest\b/m.test(content);

/**
 * The test runner of a Python file with no test configuration for it, like PyCharm's "Default
 * test runner": the setting, or with Autodetect, unittest for a module of unittest tests, else pytest.
 */
function implicitPythonRunner(content: string): "pytest" | "unittest" {
  const runner = pythonTestRunner();
  if (runner !== "auto") return runner;
  return isUnittestModule(content) ? "unittest" : "pytest";
}

/**
 * Run a Python test module even when the project declares no test setup: `python -m pytest`
 * (or `python -m unittest`, by `implicitPythonRunner`), with the project's interpreter when
 * detected. The "Edit configuration templates…" › pytest values win over both the interpreter and
 * the runner arguments, like a template a new config inherits.
 */
export function implicitPythonTests(
  relPath: string,
  configs: RunConfig[],
  runner: "pytest" | "unittest" | "doctest",
): RunConfig {
  const owners = allClosest(
    configs.filter((c) => PYTHON_KINDS.includes(c.kind)),
    relPath,
  );
  const py = projectPython(owners);
  const base: RunConfig = {
    id: `${runner}:implicit`,
    name: runner === "pytest" ? "pytest" : `python -m ${runner}`,
    kind: runner,
    command: py?.command ?? systemPython(),
    args: [...(py?.prefix ?? []), "-m", runner],
    cwd: owners[0]?.cwd ?? null,
    module: owners[0]?.module,
    env: { ...owners[0]?.env },
    detected: true,
    isTest: true,
    debugAdapter: "debugpy",
  };
  return runner === "pytest" ? applyPytestTemplate(base) : base;
}

/**
 * "Edit configuration templates…" › pytest applied to a gutter/context pytest
 * configuration: its Command and Runner arguments replace the detected
 * interpreter (`pixi` + `run pytest`, a venv's `pytest`, …) while the file the
 * context adds stays the target — a target stored on the template itself is
 * dropped, or the run would execute both it and the file. Without a template
 * the config is unchanged.
 */
function applyPytestTemplate(config: RunConfig): RunConfig {
  const type = typeFor("pytest");
  const template = runTemplate("pytest");
  const params = type && template ? { ...type.defaults, ...template.params, target: "" } : null;
  if (!type || !params) return config;
  const line = type.commandLine(params);
  if (!line) return config;
  return { ...config, command: line.command, args: line.args, params };
}

/**
 * The docstring examples of `relPath`, or of the class or function `qualname` in it (PyCharm's
 * "Doctests in …"), on the project's interpreter.
 */
export function doctestConfig(relPath: string, configs: RunConfig[], qualname = ""): RunConfig {
  const base = implicitPythonTests(relPath, configs, "doctest");
  const file = relToCwd(relPath, base);
  const name = `Doctests in ${qualname.split(".").pop() || stem(relPath)}`;
  return {
    ...base,
    id: `context:doctest:${relPath}:${qualname}`,
    name,
    args: [...base.args, qualname ? `${file}::${qualname}` : file],
  };
}

/** A Playwright spec: it imports Playwright Test, or uses its `test.describe` / `test.step` / `test.use`. */
export function isPlaywrightSpec(content: string): boolean {
  return /['"]@playwright\/test['"]|\btest\.(?:describe|step|use)\s*[.(]/.test(content);
}

/** A project with Playwright and another JS runner: specs run on Playwright's configurations, other tests on the rest. */
function byRunner(bases: RunConfig[], content: string): RunConfig[] {
  const playwright = bases.filter((c) => frameworkFor(c) === "playwright");
  if (!playwright.length || playwright.length === bases.length) return bases;
  return isPlaywrightSpec(content) ? playwright : bases.filter((c) => !playwright.includes(c));
}

/**
 * Cypress specs (`*.cy.*`, files in `cypress/`) run on the project's Cypress configurations, however far, when it
 * has any; other files never do, so they keep their runner (Vitest at the workspace root…) as before.
 */
function byCypress(candidates: RunConfig[], relPath: string): RunConfig[] {
  const cypress = candidates.filter((c) => frameworkFor(c) === "cypress");
  const spec = /\.cy\.[cm]?[jt]sx?$|(^|\/)cypress\//.test(relPath);
  return spec && cypress.length ? cypress : candidates.filter((c) => !cypress.includes(c));
}

/**
 * The Maven / Gradle test configuration the build model implies for `relPath`, when the
 * project's detected test configuration is not among the loaded configurations (the user hid
 * `maven:test` / `gradle:test` from the Run Configurations list): run points and the JUnit
 * configuration still narrow it to a class or method, as IDEA's gutter Run does without a
 * saved Maven test configuration. `null` when the build model knows no matching module.
 */
function implicitJvmTests(relPath: string, kinds: readonly string[]): RunConfig | null {
  const { model } = useBuildModel.getState();
  if (!model) return null;
  const norm = (dir: string) => dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const holds = (dir: string) => dir === "" || relPath === dir || relPath.startsWith(`${dir}/`);
  const candidates: { kind: "maven" | "gradle"; module: string; config: () => RunConfig }[] = [];
  if (kinds.includes("maven")) {
    for (const project of model.maven?.projects ?? []) {
      const module = norm(project.dir);
      if (!holds(module)) continue;
      candidates.push({
        kind: "maven",
        module,
        config: () => ({
          id: module ? `maven:test:${module}` : "maven:test",
          name: module ? `${module}: mvn test` : "mvn test",
          kind: "maven",
          command: /(?:^|[/\\])mvnw(?:\.cmd|\.bat)?$/i.test(project.command) ? project.command : "mvn",
          args: ["test"],
          cwd: module || null,
          env: {},
          detected: true,
          isTest: true,
          debugAdapter: null,
        }),
      });
    }
  }
  if (kinds.includes("gradle")) {
    for (const build of model.gradle ?? []) {
      const module = build.projects
        .map((p) => norm(p.dir))
        .filter(holds)
        .sort((a, b) => b.length - a.length)[0];
      if (module === undefined) continue;
      const dir = norm(build.dir);
      candidates.push({
        kind: "gradle",
        module,
        config: () => ({
          id: dir ? `gradle:test:${dir}` : "gradle:test",
          name: dir ? `${dir}: gradle test` : "gradle test",
          kind: "gradle",
          command: build.command || "gradle",
          args: ["test"],
          cwd: dir || null,
          env: {},
          detected: true,
          isTest: true,
          debugAdapter: null,
        }),
      });
    }
  }
  const best = candidates.sort(
    (a, b) => b.module.length - a.module.length || kinds.indexOf(a.kind) - kinds.indexOf(b.kind),
  )[0];
  return best ? best.config() : null;
}

/**
 * Test configurations that can run `relPath` equally well (same, closest working
 * directory: `npm run test` and `npm run test:unit`…); the default one first.
 * `content` (the file's text) tells a Playwright spec from other JS tests.
 */
export function testBasesFor(relPath: string, configs: RunConfig[], content?: string): RunConfig[] {
  const kinds = testKinds(relPath);
  // The chosen default test runner sets the other one's configurations aside (Autodetect keeps both).
  const runner = pythonTestRunner();
  const other = runner === "pytest" ? "unittest" : runner === "unittest" ? "pytest" : null;
  // Configurations produced from a test or file are results of narrowing, never bases for it.
  const candidates = configs
    .filter((c) => c.isTest && kinds.includes(c.kind) && c.kind !== other && !c.id.startsWith("context:"))
    // `node` configurations run a file of their own; only Playwright's (`npx playwright test`) take a test file.
    .filter((c) => c.kind !== "node" || frameworkFor(c) === "playwright")
    .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
  const best = allClosest(byCypress(candidates, relPath), relPath);
  if (best.length) return content === undefined ? best : byRunner(best, content);
  if (/\.py$/.test(relPath)) return [implicitPythonTests(relPath, configs, implicitPythonRunner(content ?? ""))];
  const implicit = implicitJvmTests(relPath, kinds);
  return implicit ? [implicit] : [];
}

/**
 * File-level test configuration for `relPath` (the closest matching test config,
 * or `base`, narrowed to the file).
 */
export function testConfigFor(
  relPath: string,
  configs: RunConfig[],
  base?: RunConfig,
  content?: string,
): RunConfig | null {
  base ??= testBasesFor(relPath, configs, content)[0];
  if (!base) return null;
  const file = relToCwd(relPath, base);
  if (frameworkFor(base) === "cypress") {
    return derived(
      base,
      relPath,
      cypressSelection(base, [file], { component: isCypressComponentSpec(relPath, content) }),
    );
  }
  switch (base.kind) {
    case "dotnet-test": {
      const methods = csharpTargets(content ?? "")
        .filter((t) => t.kind === "test")
        .map((t) => t.path.join("."));
      return methods.length
        ? derived(base, relPath, {
            params: { ...base.params, testMethods: JSON.stringify(methods) },
          })
        : null;
    }
    case "unity-test": {
      const tests = csharpTargets(content ?? "").filter((t) => t.kind === "test");
      const filter = unityTestFilterForPaths(tests.map((t) => t.path));
      return derived(base, relPath, filter ? { params: { ...base.params, filter } } : {});
    }
    case "npm":
    case "bun": {
      const args = appendScriptArgs(base.command, base.args, [file]);
      return derived(base, relPath, { args });
    }
    case "deno":
    case "node":
      return derived(base, relPath, { args: [...base.args, file] });
    case "pytest":
    case "python":
      return derived(base, relPath, pytestSelection(base, [file]));
    case "rspec":
      return derived(base, relPath, rspecSelection(base, [file]));
    case "unittest":
      // unittest's dotted name of the module, which also runs a module of a namespace package.
      return derived(base, relPath, unittestSelection(base, { module: djangoLabel(file) }));
    case "phpunit":
      return derived(base, relPath, { args: phpunitArgs(base.command, base.args, { target: file }) });
    case "rake": {
      // `rake test` (minitest) takes the file as TEST=; `rake spec` as SPEC=.
      const task = base.args.at(-1) ?? "";
      const key = /(^|:)spec$/.test(task) ? "SPEC" : /(^|:)test$/.test(task) ? "TEST" : null;
      return key ? derived(base, relPath, { args: [...base.args, `${key}=${file}`] }) : base;
    }
    case "ruby":
      // The detected Minitest runner (`ruby … -e <runner> test`): its last argument is what to load.
      return derived(base, relPath, { args: [...base.args.slice(0, -1), file] });
    case "django-test": {
      const tests = djangoTestsOf(base, [djangoLabel(file)]);
      return tests ? derived(base, relPath, tests) : null;
    }
    case "go": {
      const dir = dirOf(file);
      const target = dir ? `./${dir}` : ".";
      const parts = goTestParts(base.args);
      const args = ["test", ...parts.flags, target, ...parts.program];
      return derived(base, relPath, {
        args,
        name: `go test ${target}`,
        ...(base.params?.goKind ? { params: { ...base.params, scope: "directory", target } } : {}),
      });
    }
    case "cargo": {
      const m = /(?:^|\/)tests\/([^/]+)\.rs$/.exec(relPath);
      const args = cargoTestArgs(base.args, m ? ["--test", m[1]!] : []);
      return m ? derived(base, relPath, { args, params: {} }) : { ...base, args };
    }
    case "gradle": {
      // Class and method runs narrow this file configuration, so they inherit its subproject task.
      const dir = jvmModuleDir(relPath, configs);
      const android = androidFileTest(base, dir, relPath, content);
      if (android !== undefined) return android && derived(android, relPath, {});
      if (androidTestUnavailable(dir, relPath)) return null;
      const module = inGradleModule(base, dir, relPath);
      return derived(module, relPath, { args: [...module.args, "--tests", `*${stem(relPath)}`] });
    }
    case "maven":
      return derived(base, relPath, { args: withMavenTests(base.args, stem(relPath)) });
    case "sbt": {
      // sbt takes one complete command per argument. A separate "testOnly" runs everything.
      const task = /^(?:([\w.-]+)\/)?test$/.exec(base.args.at(-1) ?? "");
      if (!task || !/^[\w$.-]+$/.test(stem(relPath))) return null;
      const build = useBuildModel.getState().model?.sbt?.find((b) => b.dir === configScope(base));
      const owner = build?.projects
        .filter((p) => !p.root && p.dir && file.startsWith(p.dir + "/"))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      if (owner && task[1] && task[1] !== owner.id) return null;
      const id = owner?.id ?? task[1];
      if (id && !/^[\w.-]+$/.test(id)) return null;
      const scope = id ? `${id}/` : "";
      return derived(base, relPath, {
        args: [...base.args.slice(0, -1), `${scope}testOnly *${stem(relPath)}`],
        command: build?.command ?? base.command,
      });
    }
  }
  return base;
}

export function mainConfigFor(relPath: string, configs: RunConfig[]): RunConfig | null {
  if (relPath.endsWith(".rs")) {
    const bin = /src\/bin\/([^/]+)\.rs$/.exec(relPath)?.[1];
    const runs = allClosest(
      configs.filter((c) => c.kind === "cargo" && c.args[0] === "run"),
      relPath,
    );
    const dir = cargoDirTarget(relPath, cargoRoots(configs));
    if (dir?.kind === "bin") {
      // Only the binary's own configuration in its own package: another one would run a different program.
      const own = (c: RunConfig) => {
        const cargoArgs = c.args.includes("--") ? c.args.slice(0, c.args.indexOf("--")) : c.args;
        // The id counts only while the arguments name no target: an edited configuration keeps its id.
        const targeted = cargoArgs.some((a) => /^--(?:bin|example)(?:=|$)/.test(a));
        return (
          cargoDirTarget(relPath, [configScope(c)])?.name === dir.name &&
          ((!targeted && [`cargo:run:${dir.name}`, `cargo:run:${dir.name}:${configScope(c)}`].includes(c.id)) ||
            cargoArgs.some((a, i) => a === `--bin=${dir.name}` || (a === dir.name && cargoArgs[i - 1] === "--bin")))
        );
      };
      return runs.find(own) ?? null;
    }
    const byBin = bin ? runs.find((c) => c.id === `cargo:run:${bin}` || c.args.includes(bin)) : undefined;
    return byBin ?? runs[0] ?? null;
  }
  if (relPath.endsWith(".go")) {
    const gos = allClosest(
      configs.filter((c) => c.kind === "go" && !c.id.startsWith("context:")),
      relPath,
    );
    const runs = gos.filter((c) => c.args[0] === "run" || c.params?.goKind === "build");
    // The module containing the file (nested modules run from their own directory).
    const base = runs[0] ?? gos[0];
    if (!base) return null;
    const dir = dirOf(relToCwd(relPath, base));
    const target = dir ? `./${dir}` : ".";
    if (base.params?.goKind === "build") {
      const params = {
        ...base.params,
        goKind: "build",
        scope: "package",
        target,
        runAfterBuild: "true",
      };
      return derived(base, relPath, {
        ...goBuildType.commandLine(params),
        params,
        name: `go run ${target}`,
        isTest: false,
      });
    }
    const hit = runs.find((c) => configScope(c) === configScope(base) && c.args[1] === target);
    if (hit) return hit;
    return derived(base, relPath, {
      args: ["run", target],
      name: `go run ${target}`,
      isTest: false,
      ...(base.params?.goKind === "test" ? { params: undefined, cwd: base.params.module ?? base.cwd } : {}),
    });
  }
  if (/\.(kt|java)$/.test(relPath)) {
    // The build containing the file (builds nested in a folder of repositories carry a `:<dir>` suffix).
    const runs = configs.filter((c) =>
      ["gradle:bootRun", "gradle:run", "maven:spring-boot:run"].some((id) => c.id === id || c.id.startsWith(`${id}:`)),
    );
    return closest(runs, relPath) ?? null;
  }
  return null;
}

/** `from .models import …`, `from . import x`: the file is a module of a package. */
const RELATIVE_IMPORT = /^[ \t]*from[ \t]+\.+[\w.]*[ \t]+import\b/m;
const IDENTIFIER = /^[A-Za-z_]\w*$/;

/**
 * A module that imports relatively runs as `python -m <package>.<module>` from the folder its top
 * package sits in (the last `src` of its path, else the Python project's folder): run as a script,
 * its relative imports fail. `null` for other files.
 */
export function pythonModuleRun(
  relPath: string,
  content: string | undefined,
  configs: RunConfig[],
): { cwd: string; module: string } | null {
  if (!content || !RELATIVE_IMPORT.test(content)) return null;
  const project = closest(
    configs.filter((c) => c.kind === "python" || c.kind === "pytest"),
    relPath,
  )?.cwd?.replace(/^\.\/?|\/+$/g, "");
  const segs = relPath.replace(/\.py$/, "").split("/");
  const first = project && relPath.startsWith(`${project}/`) ? project.split("/").length : 0;
  const src = segs.lastIndexOf("src", segs.length - 2);
  const start = src >= first ? src + 1 : first;
  const parts = segs.slice(start);
  // Only a module inside a package can import relatively.
  if (parts.length < 2 || !parts.every((p) => IDENTIFIER.test(p))) return null;
  if (parts.at(-1) === "__main__" || parts.at(-1) === "__init__") parts.pop();
  return { cwd: segs.slice(0, start).join("/"), module: parts.join(".") };
}

/** A command relative to the project root (`.venv/bin/python`), from `cwd` inside it. */
function fromSubfolder(command: string, cwd: string): string {
  if (!cwd || !/[\\/]/.test(command) || isAbsolutePath(command)) return command;
  return "../".repeat(cwd.split("/").length) + command;
}

function scriptConfigFor(
  relPath: string,
  configs: RunConfig[],
  windows = isWindows(),
  content?: string,
): RunConfig | null {
  const base: RunConfig = {
    id: `context:file:${relPath}`,
    name: relPath.split("/").pop() ?? relPath,
    kind: "shell",
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
  if (relPath.endsWith(".py")) {
    // Reuse the project's interpreter (venv / uv / poetry) when detected.
    const py = projectPython(configs) ?? { command: systemPython(), prefix: [] };
    const module = pythonModuleRun(relPath, content, configs);
    if (module)
      return {
        ...base,
        kind: "python",
        command: fromSubfolder(py.command, module.cwd),
        args: [...py.prefix, "-m", module.module],
        cwd: module.cwd || null,
        debugAdapter: "debugpy",
      };
    const dir = dirOf(relPath);
    return {
      ...base,
      kind: "python",
      command: fromSubfolder(py.command, dir),
      args: [...py.prefix, base.name],
      cwd: dir || null,
      debugAdapter: "debugpy",
    };
  }
  if (/\.[cm]?js$/.test(relPath)) return { ...base, command: "node", args: [relPath], debugAdapter: "js-debug" };
  if (/\.ts$/.test(relPath)) return { ...base, command: "npx", args: ["tsx", relPath], debugAdapter: "js-debug" };
  if (/\.(sh|bash|zsh)$/.test(relPath)) {
    const shell = relPath.endsWith(".zsh") ? "zsh" : relPath.endsWith(".bash") ? "bash" : "sh";
    // IDEA's Shell Script "Execute in the terminal" (on by default): scripts read keys and use the
    // terminal (menus, `tput`, prompts), locally and on an SSH target alike.
    return { ...base, command: shell, args: [relPath], emulateTerminal: true };
  }
  if (windows && /\.(bat|cmd)$/i.test(relPath)) {
    const file = relPath.split("/").pop() ?? relPath;
    return { ...base, command: "cmd.exe", args: ["/c", file], cwd: dirOf(relPath) || null };
  }
  return null;
}

/** Config to run for the file at `relPath` (relative to the project root), if any. */
export function contextConfig(
  relPath: string,
  configs: RunConfig[],
  content?: string,
  windows = isWindows(),
): RunConfig | null {
  const role = fileRole(relPath, content, windows, hasDjangoTests(configs), cargoRoots(configs));
  if (role === "test") return testConfigFor(relPath, configs, undefined, content);
  if (role === "main") return mainConfigFor(relPath, configs) ?? scriptConfigFor(relPath, configs, windows, content);
  if (role === "script") return scriptConfigFor(relPath, configs, windows, content);
  return null;
}

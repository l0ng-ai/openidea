import disabledCargoTest from "../../../fixtures/rust-cargo-targets/tests/disabled.rs?raw";
import declaredCargoTest from "../../../fixtures/rust-cargo-targets/tests/declared/case.rs?raw";
import declaredCargoExample from "../../../fixtures/rust-cargo-targets/examples/aa/bb.rs?raw";
import swiftXCTests from "../../../fixtures/swiftpm-app/Tests/TallyTests/TallyXCTests.swift?raw";
import swiftTesting from "../../../fixtures/swiftpm-app/Tests/TallyTests/TallySwiftTests.swift?raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as projectRoots from "@/platform/projectRoots";
import { useAndroidModules } from "@/platform/android";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import type { HierarchyItem, RunConfig } from "@/platform/ipc";
import {
  innermostTarget,
  nodeTypeStripping,
  OPTIMISTIC,
  produceContext,
  produceContextChoices,
  produceDirectory,
  produceFile,
  produceFuzz,
  projectJavaLauncher,
  shebang,
  shellWord,
  fileTargets,
  type ContextInput,
  type LocatedTool,
  type ToolEnv,
} from "./producers";
import { jdwpLaunch } from "./javaDebug";
import { junitCommandLine } from "./junitType";
import { clearInheritedMain, resolveCandidates, unresolvedCandidates } from "./inheritedMain";
import { BUILTIN_TYPES, formParams, withParams } from "./types";

afterEach(() => clearInheritedMain());

const ROOT = "/work/app";

it("uses a declared Cargo source path for the run gutter and context action", () => {
  const input = {
    root: ROOT,
    path: `${ROOT}/examples/aa/bb.rs`,
    configs: [],
    content: declaredCargoExample,
    line: 0,
    cargoTargets: () => [
      { kind: "example" as const, name: "bb", packageName: "cargo-targets", manifestPath: `${ROOT}/Cargo.toml` },
    ],
  };
  expect(fileTargets(input, input.content)).toMatchObject([{ kind: "main", line: 0 }]);
  expect(produceContext(input, OPTIMISTIC)?.config).toMatchObject({
    command: "cargo",
    args: ["run", "--package", "cargo-targets", "--example", "bb"],
  });
  expect(
    fileTargets({ ...input, path: `${ROOT}/examples/disabled.rs`, cargoTargets: () => [] }, input.content),
  ).toEqual([]);
});

it("scopes a declared Cargo integration test to its actual target and test name", () => {
  const input = {
    root: ROOT,
    path: `${ROOT}/tests/declared/case.rs`,
    configs: [],
    content: declaredCargoTest,
    line: 1,
    cargoTargets: () => [
      {
        kind: "test" as const,
        name: "declared-test",
        packageName: "cargo-targets",
        manifestPath: `${ROOT}/Cargo.toml`,
      },
    ],
  };
  expect(fileTargets(input, input.content)).toMatchObject([{ kind: "test", line: 1 }]);
  expect(
    fileTargets({ ...input, path: `${ROOT}/tests/disabled.rs`, cargoTargets: () => [] }, disabledCargoTest),
  ).toEqual([]);
  expect(produceContext(input, OPTIMISTIC)?.config?.args).toEqual([
    "test",
    "--package",
    "cargo-targets",
    "--test",
    "declared-test",
    "--",
    "declared_test",
    "--exact",
  ]);
});
it("runs the benchmarks of a Cargo target with cargo bench and its tests with cargo test", () => {
  const content = "#[bench]\nfn sum(b: &mut Bencher) {}\n#[test]\nfn works() {}\n";
  const at = (kind: "bin" | "bench", name: string, line: number) =>
    produceContext(
      {
        root: ROOT,
        path: `${ROOT}/${kind === "bin" ? "src/main" : "benches/parse"}.rs`,
        configs: [],
        content,
        line,
        cargoTargets: () => [{ kind, name, packageName: "app", manifestPath: `${ROOT}/Cargo.toml` }],
      },
      OPTIMISTIC,
    )?.config;
  expect(at("bench", "parse", 1)).toMatchObject({
    name: "sum",
    args: ["bench", "--package", "app", "--bench", "parse", "--", "sum", "--exact"],
    isTest: true,
    debugAdapter: null,
  });
  expect(at("bin", "app", 1)).toMatchObject({
    args: ["bench", "--package", "app", "--bin", "app", "--", "sum", "--exact"],
    debugAdapter: null,
  });
  // `cargo bench` would report the test as ignored.
  expect(at("bench", "parse", 3)).toMatchObject({
    args: ["test", "--package", "app", "--bench", "parse", "--", "works", "--exact"],
    debugAdapter: "codelldb",
  });
  expect(at("bench", "parse", 4)?.args).toEqual(["bench", "--package", "app", "--bench", "parse"]);
});
it("runs a library's benchmarks through the package's test configuration", () => {
  const input = {
    root: ROOT,
    path: `${ROOT}/src/parse.rs`,
    configs: [cfg({ id: "cargo:test", kind: "cargo", command: "cargo", args: ["test", "-p", "app"], isTest: true })],
    content: "#[bench]\nfn sum(b: &mut Bencher) {}\n",
    line: 1,
    // Cargo's metadata names a library by its root file only.
    cargoTargets: () => [],
  };
  expect(fileTargets(input, input.content)).toMatchObject([{ name: "sum", bench: true }]);
  expect(produceContext(input, OPTIMISTIC)?.config).toMatchObject({
    command: "cargo",
    args: ["bench", "-p", "app", "--", "parse::sum", "--exact"],
    debugAdapter: null,
  });
});
it("never compiles a benchmark with rustc", () => {
  // A library deeper than the detected run configurations: metadata knows it, no configuration owns it.
  const input = {
    root: ROOT,
    path: `${ROOT}/a/b/c/d/src/lib.rs`,
    configs: [],
    content: "fn main() {}\n#[bench]\nfn sum(b: &mut Bencher) {}\n",
    line: 2,
    cargoTargets: () => [],
  };
  expect(produceContext(input, OPTIMISTIC)).toBeNull();
});
it("has no benchmarks to run outside a Cargo package", () => {
  const content = "#[bench]\nfn sum(b: &mut Bencher) {}\n#[test]\nfn works() {}\n";
  for (const path of [`${ROOT}/notes/a.rs`, `${ROOT}/src/a.rs`, "/elsewhere/a.rs"])
    expect(fileTargets({ root: ROOT, path, configs: [] }, content).filter((t) => t.bench)).toEqual([]);
  expect(fileTargets({ root: ROOT, path: `${ROOT}/notes/a.rs`, configs: [] }, content)).toMatchObject([
    { name: "works" },
  ]);
});
it("offers Cargo targets from both packages that own the same source file", () => {
  const path = `${ROOT}/b/src/main.rs`;
  const choices = produceContextChoices(
    {
      root: ROOT,
      path,
      configs: [],
      content: "fn main() {}",
      line: 0,
      cargoTargets: () => [
        { kind: "bin", name: "shared", packageName: "b", manifestPath: `${ROOT}/b/Cargo.toml` },
        { kind: "example", name: "shared", packageName: "a", manifestPath: `${ROOT}/a/Cargo.toml` },
      ],
    },
    OPTIMISTIC,
  );
  expect(choices).toMatchObject([
    { detail: "b", config: { cwd: "b", args: ["run", "--package", "b", "--bin", "shared"] } },
    { detail: "a", config: { cwd: "a", args: ["run", "--package", "a", "--example", "shared"] } },
  ]);
  expect(new Set(choices.map((choice) => choice.config?.id)).size).toBe(2);
});
const superItem: Omit<HierarchyItem, "name" | "path"> = {
  kind: "class",
  detail: null,
  range: { start: { line: 0, col: 0 }, end: { line: 1, col: 0 } },
  selectionRange: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
  fromRanges: [],
};
const SCRATCH = "/Users/me/Library/Application Support/ai.l0ng.openidea/scratches";

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: over.kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...over,
});

/** Tools at `/bin/<name>` with optional versions; names not listed are not installed. */
function env(tools: Record<string, string | null>, extra: Partial<ToolEnv> = {}): ToolEnv {
  return {
    tool: (n): LocatedTool | null => (n in tools ? { path: `/bin/${n}`, version: tools[n] ?? null } : null),
    compileDir: "/tmp/openidea-run",
    ...extra,
  };
}

const ALL = env({
  node: "24.11.0",
  python3: null,
  bash: null,
  zsh: null,
  sh: null,
  ruby: null,
  php: null,
  perl: null,
  lua: null,
  Rscript: null,
  go: null,
  rustc: "1.85.0",
  java: null,
  kotlin: null,
  swift: null,
  clang: null,
  "clang++": null,
  dart: null,
  elixir: null,
  escript: null,
  "scala-cli": null,
  deno: "2.1.0",
  bun: "1.1.0",
});

const scratch = (name: string, content?: string, line?: number): ContextInput => ({
  path: `${SCRATCH}/${name}`,
  root: ROOT,
  configs: [],
  content,
  line,
});

const run = (input: ContextInput, e: ToolEnv = ALL) => {
  const p = produceContext(input, e);
  return p?.config ? { name: p.name, command: p.config.command, args: p.config.args, cwd: p.config.cwd } : p;
};

describe("single-file producers (scratches)", () => {
  it("JavaScript: node <file> from the file's directory, debuggable with js-debug", () => {
    const p = produceContext(scratch("hi.js", "console.log(1)"), ALL)!;
    expect(p.name).toBe("hi.js");
    expect(p.config).toMatchObject({ command: "/bin/node", args: ["hi.js"], cwd: SCRATCH, debugAdapter: "js-debug" });
    expect(p.config!.id).toBe(`context:file:${SCRATCH}/hi.js`);
  });

  it("TypeScript: node type stripping by version, then tsx / ts-node, else what is missing", () => {
    expect(run(scratch("hi.ts"), env({ node: "23.6.0" }))).toMatchObject({ command: "/bin/node", args: ["hi.ts"] });
    expect(run(scratch("hi.ts"), env({ node: "22.18.0" }))).toMatchObject({ args: ["hi.ts"] });
    expect(run(scratch("hi.ts"), env({ node: "22.6.0" }))).toMatchObject({
      args: ["--experimental-strip-types", "hi.ts"],
    });
    expect(run(scratch("hi.ts"), env({ node: "23.5.0" }))).toMatchObject({
      args: ["--experimental-strip-types", "hi.ts"],
    });
    expect(run(scratch("hi.ts"), env({ node: "20.11.0", tsx: null }))).toMatchObject({
      command: "/bin/tsx",
      args: ["hi.ts"],
    });
    expect(run(scratch("hi.ts"), env({ node: "20.11.0", "ts-node": null }))).toMatchObject({ command: "/bin/ts-node" });
    const missing = produceContext(scratch("hi.ts"), env({ node: "20.11.0" }))!;
    expect(missing.name).toBe("hi.ts");
    expect(missing.config).toBeUndefined();
    expect(missing.missing!.body).toMatch(/22\.6\+.*Found Node\.js 20\.11\.0.*npm install -D tsx/);
    expect(produceContext(scratch("hi.js"), env({}))!.missing!.body).toMatch(/Node\.js was not found.*nodejs\.org/);
  });

  it("JavaScript and TypeScript file runs open in the Node.js form and stay editable (#6085)", () => {
    const node = BUILTIN_TYPES.find((t) => t.id === "node")!;
    const file = (name: string, e: ToolEnv = ALL) => produceContext(scratch(name), e)!.config!;
    for (const name of ["hi.js", "hi.mjs", "hi.cjs"]) {
      const c = file(name);
      expect(c.kind).toBe("node");
      expect(formParams(c, node)).toEqual({ interpreter: "/bin/node", nodeOptions: "", file: name, arguments: "" });
    }
    const edited = withParams(
      file("hi.js"),
      { ...formParams(file("hi.js"), node)!, nodeOptions: "--env-file=.env", arguments: "a 'b c'" },
      node,
    );
    expect(edited).toMatchObject({
      command: "/bin/node",
      args: ["--env-file=.env", "hi.js", "a", "b c"],
      cwd: SCRATCH,
    });
    expect(edited.id).toBe(`context:file:${SCRATCH}/hi.js`);
    // TypeScript through type stripping or tsx keeps its command line in the form.
    expect(formParams(file("hi.ts", env({ node: "22.6.0" })), node)).toMatchObject({
      nodeOptions: "--experimental-strip-types",
      file: "hi.ts",
    });
    expect(formParams(file("hi.ts", env({ node: "20.11.0", tsx: null })), node)).toMatchObject({
      interpreter: "/bin/tsx",
      file: "hi.ts",
    });
    // `npx tsx` (no tool lookup) is edited as a plain command and runs as before.
    expect(formParams(file("hi.ts", OPTIMISTIC), node)).toBeNull();
  });

  it("type stripping versions", () => {
    expect(nodeTypeStripping("22.5.1")).toBeNull();
    expect(nodeTypeStripping("22.6.0")).toBe("flag");
    expect(nodeTypeStripping("22.17.9")).toBe("flag");
    expect(nodeTypeStripping("22.18.0")).toBe("native");
    expect(nodeTypeStripping("23.5.0")).toBe("flag");
    expect(nodeTypeStripping("23.6.0")).toBe("native");
    expect(nodeTypeStripping("v?")).toBeNull();
  });

  it("Deno / Bun projects run JS and TS with their runtime", () => {
    const input: ContextInput = { path: `${ROOT}/scripts/x.ts`, root: ROOT, configs: [] };
    expect(run(input, { ...ALL, deno: true })).toMatchObject({
      command: "/bin/deno",
      args: ["run", "scripts/x.ts"],
      cwd: null,
    });
    expect(produceContext(input, { ...ALL, deno: true })!.config!.debugAdapter).toBe("js-debug");
    expect(run(input, { ...ALL, bun: true })).toMatchObject({ command: "/bin/bun", args: ["run", "scripts/x.ts"] });
    // Bun's inspector is WebKit-only: js-debug can't attach.
    expect(produceContext(input, { ...ALL, bun: true })!.config!.debugAdapter).toBe("bun-dap");
    // Not for scratches outside the project.
    expect(run(scratch("x.ts"), { ...ALL, deno: true })).toMatchObject({ command: "/bin/node" });
  });

  it("a preferred runtime runs scratches too, and a missing one is reported, not replaced", () => {
    expect(run(scratch("x.ts"), { ...ALL, bun: true, preferred: true })).toMatchObject({
      command: "/bin/bun",
      args: ["run", "x.ts"],
    });
    const noBun = env({ node: "24.11.0" }, { bun: true, preferred: true });
    expect(produceContext(scratch("x.ts"), noBun)!.missing!.body).toContain("Bun was not found");
    // From project markers only, a missing runtime still falls back to Node.js.
    const input: ContextInput = { path: `${ROOT}/scripts/x.js`, root: ROOT, configs: [] };
    expect(run(input, env({ node: "24.11.0" }, { deno: true }))).toMatchObject({ command: "/bin/node" });
  });

  it("Python: the interpreter from settings, then the project's, then python3", () => {
    expect(run(scratch("hi.py"), { ...ALL, python: "/work/app/.venv/bin/python" })).toMatchObject({
      command: "/work/app/.venv/bin/python",
      args: ["hi.py"],
      cwd: SCRATCH,
    });
    const venv = [cfg({ id: "python:module:app", kind: "python", command: ".venv/bin/python", args: ["-m", "app"] })];
    expect(run({ ...scratch("hi.py"), configs: venv })).toMatchObject({ command: "/work/app/.venv/bin/python" });
    expect(run({ path: `${ROOT}/tools/gen.py`, root: ROOT, configs: venv })).toMatchObject({
      command: "/work/app/.venv/bin/python",
      args: ["gen.py"],
      cwd: "tools",
    });
    // At the project root the interpreter stays relative.
    expect(run({ path: `${ROOT}/gen.py`, root: ROOT, configs: venv })).toMatchObject({
      command: ".venv/bin/python",
      args: ["gen.py"],
      cwd: null,
    });
    expect(produceContext(scratch("hi.py"), ALL)!.config).toMatchObject({
      command: "/bin/python3",
      debugAdapter: "debugpy",
    });
    expect(produceContext(scratch("hi.py"), env({}))!.missing!.title).toBe("Cannot run 'hi.py'");
  });

  it("Python: a module with relative imports runs with -m from above its top package", () => {
    const venv = [cfg({ id: "pytest", kind: "pytest", command: ".venv/bin/pytest" })];
    const packages = new Set([`${ROOT}/src/tasks`, `${ROOT}/src/tasks/sub`]);
    const at = (path: string, content: string) =>
      run({ path, root: ROOT, configs: venv, content, pythonPackage: (d) => packages.has(d) });
    const relative = "from .models import TaskList\n";
    expect(at(`${ROOT}/src/tasks/cli.py`, relative)).toMatchObject({
      command: `${ROOT}/.venv/bin/python`,
      args: ["-m", "tasks.cli"],
      cwd: "src",
    });
    expect(at(`${ROOT}/src/tasks/sub/__main__.py`, "from ..models import X\n")).toMatchObject({
      args: ["-m", "tasks.sub"],
      cwd: "src",
    });
    // A directory without `__init__.py` is still the module's package; a top-level one runs from the root.
    expect(at(`${ROOT}/scripts/gen.py`, relative)).toMatchObject({ args: ["-m", "scripts.gen"], cwd: null });
    // Without relative imports, the file runs as a script.
    expect(at(`${ROOT}/src/tasks/cli.py`, "import argparse\n")).toMatchObject({
      command: `${ROOT}/.venv/bin/python`,
      args: ["cli.py"],
      cwd: "src/tasks",
    });
  });

  it.each([
    "C:/Tools/od/backend/venv/Scripts/python.exe",
    "C:\\Tools\\od\\backend\\venv\\Scripts\\python.exe",
    "\\\\server\\share/venv/Scripts/python.exe",
    "/opt/venv/bin/python",
  ])("Python: preserves the absolute interpreter %s for modules and scripts", (command) => {
    const root = "C:/Tools/od";
    const input = {
      path: `${root}/backend/pkg/cli.py`,
      root,
      configs: [cfg({ id: "python:module:pkg", kind: "python", command, cwd: "backend", args: ["-m", "pkg"] })],
    };
    for (const tools of [ALL, { ...ALL, python: command }]) {
      expect(run({ ...input, content: "from .models import TaskList\n" }, tools)).toMatchObject({
        command,
        args: ["-m", "pkg.cli"],
        cwd: "backend",
      });
      expect(run({ ...input, content: "import argparse\n" }, tools)).toMatchObject({
        command,
        args: ["cli.py"],
        cwd: "backend/pkg",
      });
    }
  });

  it.each(["C:/Tools/node.exe", "C:\\Tools\\node.exe"])("preserves the absolute shebang interpreter %s", (command) => {
    expect(produceContext(scratch("tool", `#!${command} --no-warnings\n`), ALL)?.config).toMatchObject({
      command,
      args: ["--no-warnings", "tool"],
      debugAdapter: "js-debug",
    });
  });

  it("shell scripts: the shell of the #! line, else by extension; extensionless files by #!", () => {
    expect(run(scratch("a.sh", "#!/usr/bin/env bash\necho hi"))).toMatchObject({
      command: "/bin/bash",
      args: ["a.sh"],
    });
    // Run in a terminal so the script can prompt (`read`) and see a TTY; other interpreters keep pipes.
    const terminal = (i: ContextInput) => produceContext(i, ALL)!.config!.emulateTerminal;
    expect(terminal(scratch("a.sh", "#!/usr/bin/env bash\nread x"))).toBe(true);
    expect(terminal(scratch("a.sh", "read x"))).toBe(true);
    expect(terminal(scratch("tool", "#!/usr/bin/env ruby\nputs 1"))).toBeFalsy();
    expect(run(scratch("a.sh", "#!/bin/zsh -f\necho"))).toMatchObject({ command: "/bin/zsh", args: ["-f", "a.sh"] });
    expect(run(scratch("a.sh", "echo"))).toMatchObject({ command: "/bin/sh" });
    expect(run(scratch("a.zsh", "echo"))).toMatchObject({ command: "/bin/zsh" });
    expect(run(scratch("tool", "#!/usr/bin/env ruby\nputs 1"))).toMatchObject({
      name: "tool",
      command: "/bin/ruby",
      args: ["tool"],
    });
    expect(run(scratch("tool", "#!/usr/bin/env -S deno run -A\n"))).toMatchObject({
      command: "/bin/deno",
      args: ["run", "-A", "tool"],
    });
    expect(produceContext(scratch("tool", "#!/usr/bin/env -S deno run -A\n"), ALL)!.config!.debugAdapter).toBe(
      "js-debug",
    );
    expect(run(scratch("tool", "#!/usr/bin/env python3\n"))).toMatchObject({ command: "/bin/python3", args: ["tool"] });
    expect(run(scratch("build.bat"), { ...ALL, windows: true })).toMatchObject({
      command: "cmd.exe",
      args: ["/c", "build.bat"],
      cwd: SCRATCH,
    });
    expect(run({ path: `${ROOT}/scripts/run.cmd`, root: ROOT, configs: [] }, { ...ALL, windows: true })).toMatchObject({
      command: "cmd.exe",
      args: ["/c", "run.cmd"],
      cwd: "scripts",
    });
    expect(produceContext(scratch("build.bat"), ALL)).toBeNull();
    expect(produceContext(scratch("notes", "just text"), ALL)).toBeNull();
    expect(shebang("#!/usr/bin/env node")).toEqual(["node"]);
  });

  it("Ruby, PHP, Perl, Lua, R, Swift, Dart, Elixir, Scala CLI, Kotlin script", () => {
    expect(run(scratch("a.rb"))).toMatchObject({ command: "/bin/ruby", args: ["a.rb"] });
    expect(run(scratch("a.php"))).toMatchObject({ command: "/bin/php", args: ["a.php"] });
    // Debuggable with php-debug, like a PHP file in PhpStorm.
    expect(produceContext(scratch("a.php"), ALL)!.config!.debugAdapter).toBe("php-debug");
    // The PHP chosen in Settings wins over the PATH one, also with no PHP on PATH (#1555).
    const php81 = "/opt/homebrew/opt/php@8.1/bin/php";
    expect(run(scratch("a.php"), { ...ALL, php: php81 })).toMatchObject({ command: php81, args: ["a.php"] });
    expect(produceContext(scratch("a.php"), { ...ALL, php: php81 })!.config!.debugAdapter).toBe("php-debug");
    expect(run(scratch("a.php"), env({}, { php: php81 }))).toMatchObject({ command: php81, args: ["a.php"] });
    expect(run(scratch("tool", "#!/usr/bin/env php\n<?php echo 1;"), { ...ALL, php: php81 })).toMatchObject({
      command: php81,
      args: ["tool"],
    });
    expect(produceContext(scratch("a.php"), env({}))!.missing!.body).toMatch(/Settings › Languages & Frameworks › PHP/);
    expect(run(scratch("a.pl"))).toMatchObject({ command: "/bin/perl" });
    expect(run(scratch("a.lua"))).toMatchObject({ command: "/bin/lua" });
    expect(run(scratch("a.R"))).toMatchObject({ command: "/bin/Rscript", args: ["a.R"] });
    expect(run(scratch("a.swift"))).toMatchObject({ command: "/bin/swift", args: ["a.swift"] });
    expect(run(scratch("a.dart"))).toMatchObject({ command: "/bin/dart", args: ["run", "a.dart"] });
    expect(run(scratch("a.exs"))).toMatchObject({ command: "/bin/elixir", args: ["a.exs"] });
    expect(run(scratch("tool.escript"))).toMatchObject({
      command: "/bin/escript",
      args: ["tool.escript"],
    });
    expect(run(scratch("a.sc"))).toMatchObject({ command: "/bin/scala-cli", args: ["run", "a.sc"] });
    expect(run(scratch("a.kts"))).toMatchObject({ command: "/bin/kotlin", args: ["a.kts"] });
    expect(run(scratch("a.kts"), env({ kotlinc: null }))).toMatchObject({
      command: "/bin/kotlinc",
      args: ["-script", "a.kts"],
    });
    expect(produceContext(scratch("a.rb"), env({}))!.missing!.body).toMatch(/brew install ruby/);
    expect(produceContext(scratch("build.gradle.kts"), ALL)).toBeNull();
  });

  it("Go: go run <file> for package main outside a module", () => {
    expect(run(scratch("hi.go", "package main\nfunc main() {}"))).toMatchObject({
      command: "/bin/go",
      args: ["run", "hi.go"],
      cwd: SCRATCH,
    });
    expect(produceContext(scratch("lib.go", "package lib"), ALL)).toBeNull();
    expect(produceContext(scratch("hi.go", "package main"), ALL)!.config!.debugAdapter).toBe("delve");
  });

  it("Go: the module's go run for packages in the project", () => {
    const go = [cfg({ id: "go:run", kind: "go", command: "go", args: ["run", "."] })];
    const p = produceContext(
      { path: `${ROOT}/cmd/tool/main.go`, root: ROOT, configs: go, content: "package main\nfunc main() {}" },
      ALL,
    )!;
    expect(p.config).toMatchObject({ args: ["run", "./cmd/tool"] });
  });

  it("Go: nested modules win over previous single-file runs", () => {
    const go = [
      cfg({
        id: "context:file:fixtures/go-app/cmd/server/main.go",
        kind: "go",
        args: ["run", "fixtures/go-app/cmd/server/main.go"],
      }),
      cfg({
        id: "go:run:server:fixtures/go-app",
        kind: "go",
        args: ["run", "./cmd/server"],
        cwd: "fixtures/go-app",
      }),
    ];
    const input = {
      path: `${ROOT}/fixtures/go-app/cmd/server/main.go`,
      root: ROOT,
      configs: go,
      content: "package main\nfunc main() {}",
    };
    for (const line of [undefined, 1]) {
      expect(produceContext({ ...input, line }, ALL)?.config).toMatchObject({
        id: "go:run:server:fixtures/go-app",
        args: ["run", "./cmd/server"],
        cwd: "fixtures/go-app",
      });
    }
  });

  it("Go: single-file runs never become module configurations", () => {
    const input = {
      path: `${ROOT}/standalone/main.go`,
      root: ROOT,
      configs: [] as RunConfig[],
      content: "package main\nfunc main() {}",
    };
    const first = produceContext(input, ALL)!;
    expect(first.config).toMatchObject({ id: "context:file:standalone/main.go", args: ["run", "standalone/main.go"] });
    expect(produceContext({ ...input, configs: [first.config!] }, ALL)?.config).toEqual(first.config);
  });

  it("Go: typed modules own only their own files", () => {
    const configs = [
      ...["api", "worker"].map((module) =>
        cfg({
          id: `go:run:${module}`,
          kind: "go",
          args: ["build", "-race", "."],
          params: { module, goKind: "build", scope: "package", target: ".", toolArgs: "-race" },
        }),
      ),
    ];
    for (const module of ["api", "worker"]) {
      expect(
        produceContext(
          {
            path: `${ROOT}/${module}/cmd/server/main.go`,
            root: ROOT,
            configs,
            content: "package main\nfunc main() {}",
          },
          ALL,
        )?.config,
      ).toMatchObject({
        args: ["build", "-race", "./cmd/server"],
        params: { module, target: "./cmd/server", goKind: "build", runAfterBuild: "true" },
      });
    }
    expect(
      produceContext(
        { path: `${ROOT}/standalone/main.go`, root: ROOT, configs, content: "package main\nfunc main() {}" },
        ALL,
      )?.config,
    ).toMatchObject({ id: "context:file:standalone/main.go", args: ["run", "standalone/main.go"] });
  });

  it("Rust: rustc into the compile directory, then the binary; codelldb debugs the binary", () => {
    const p = produceContext(scratch("hihi.rs", 'fn main() {\n  println!("hi");\n}'), ALL)!;
    expect(p.name).toBe("hihi.rs");
    expect(p.config!.cwd).toBe(SCRATCH);
    expect(p.config!.args).toEqual([]);
    expect(p.config!.command).toMatch(
      /^mkdir -p \/tmp\/openidea-run && \/bin\/rustc -g --edition 2021 -o \/tmp\/openidea-run\/hihi-\w+ hihi\.rs && \/tmp\/openidea-run\/hihi-\w+$/,
    );
    expect(p.config!.kind).toBe("rustc");
    expect(p.debug!.build.command).toMatch(/rustc -g .* hihi\.rs$/);
    expect(produceContext(scratch("hihi.rs", "#[allow(unused)] fn main() {}"), ALL)!.config).toEqual(p.config);
    expect(produceContext(scratch("hihi.rs", "#[allow(\n    unused\n)] fn main() {}"), ALL)!.config).toEqual(p.config);
    expect(p.debug!.config).toMatchObject({ kind: "native", debugAdapter: "codelldb", args: [] });
    expect(p.debug!.config.command).toMatch(/^\/tmp\/openidea-run\/hihi-\w+$/);
    expect(produceContext(scratch("hihi.rs", "fn main() {}"), env({}))!.missing!.body).toMatch(/rustup/);
  });

  it("Rust: a test at the caret of a standalone file builds with --test and filters", () => {
    const src = [
      "fn main() {}",
      "#[cfg(test)]",
      "mod tests {",
      "    #[test]",
      "    fn adds() {",
      "        assert!(true);",
      "    }",
      "}",
    ].join("\n");
    const p = produceContext(scratch("calc.rs", src, 5), ALL)!;
    expect(p).toMatchObject({ name: "tests::adds", scope: "element" });
    expect(p.config!.command).toMatch(
      /rustc -g --edition 2021 --test -o \S+-test calc\.rs && \S+-test tests::adds --exact$/,
    );
    expect(p.config!.isTest).toBe(true);
    // On the module line: the whole module.
    expect(produceContext(scratch("calc.rs", src, 2), ALL)!.config!.command).toMatch(/-test tests::$/);
    // Outside: the file (main).
    expect(produceContext(scratch("calc.rs", src, 0), ALL)!.name).toBe("calc.rs");
  });

  it("Zig: zig run a main, zig test one test with --test-filter; debugging builds the binary first", () => {
    const src = [
      'const std = @import("std");',
      "pub fn main() !void {}",
      'test "adds two numbers" {',
      "    try std.testing.expect(true);",
      "}",
      "const S = struct {",
      "    test named {}",
      "};",
    ].join("\n");
    const e = env({ zig: "0.17.1" });
    const main = produceContext(scratch("calc.zig", src, 1), e)!;
    expect(main).toMatchObject({ name: "calc.zig", scope: "element" });
    expect(main.config).toMatchObject({ kind: "zig", command: "/bin/zig", args: ["run", "calc.zig"], cwd: SCRATCH });
    expect(main.debug!.build.command).toMatch(
      /^mkdir -p \/tmp\/openidea-run && \/bin\/zig build-exe calc\.zig -femit-bin=\/tmp\/openidea-run\/calc-\w+$/,
    );
    expect(main.debug!.config).toMatchObject({
      kind: "native",
      debugAdapter: "codelldb",
      args: [],
      params: { language: "zig" },
    });

    const test = produceContext(scratch("calc.zig", src, 3), e)!;
    expect(test).toMatchObject({ name: "adds two numbers", scope: "element" });
    expect(test.config).toMatchObject({
      args: ["test", "calc.zig", "--test-filter", "adds two numbers"],
      isTest: true,
    });
    expect(test.debug!.build.command).toMatch(
      /zig test calc\.zig --test-filter 'adds two numbers' --test-no-exec -femit-bin=\S+-test$/,
    );
    expect(produceContext(scratch("calc.zig", src, 6), e)!.config!.args).toEqual([
      "test",
      "calc.zig",
      "--test-filter",
      "named",
    ]);
    expect(fileTargets(scratch("calc.zig"), src).map((t) => [t.kind, t.name, t.line])).toEqual([
      ["main", "main", 1],
      ["test", "adds two numbers", 2],
      ["test", "named", 6],
    ]);
    // A file with tests only runs them all; without Zig, how to install it.
    expect(produceFile(scratch("lib.zig", 'test "x" {}'), e)!.config!.args).toEqual(["test", "lib.zig"]);
    expect(produceContext(scratch("calc.zig", src, 1), env({}))!.missing!.body).toMatch(/ziglang\.org/);
  });

  it("Zig in a build.zig project: a file's main runs its executable, built first", () => {
    const configs = [
      cfg({ id: "zig:build", kind: "zig", command: "zig", args: ["build"] }),
      cfg({
        id: "zig:exe:app",
        name: "app",
        kind: "zig-application",
        command: "./zig-out/bin/app",
        debugAdapter: "codelldb",
        params: { source: "src/main.zig" },
      }),
    ];
    const input = (path: string): ContextInput => ({
      path: `${ROOT}/${path}`,
      root: ROOT,
      configs,
      content: "pub fn main() void {}",
    });
    expect(produceFile(input("src/main.zig"), env({ zig: null }))!.config!.id).toBe("zig:exe:app");
    // Not an executable's root: the file on its own.
    expect(produceFile(input("tools/gen.zig"), env({ zig: null }))!.config).toMatchObject({
      args: ["run", "tools/gen.zig"],
      cwd: null,
    });
  });

  it("Gleam: a test module runs its project's gleam test, the main module its gleam run", () => {
    const pinned = { PATH: "/tools/gleam/1.14.0/bin:/tools/erlang/28/bin:/usr/bin" };
    const gleam = (over: Partial<RunConfig> & { id: string }) =>
      cfg({ kind: "gleam", command: "gleam", env: pinned, ...over });
    const lasagna = gleam({
      id: "gleam:test:lasagna",
      name: "lasagna: gleam test",
      args: ["test"],
      cwd: "lasagna",
      module: "lasagna",
      isTest: true,
    });
    const app = [
      gleam({ id: "gleam:run", name: "gleam run", args: ["run"], params: { source: "src/app.gleam" } }),
      gleam({ id: "gleam:test", name: "gleam test", args: ["test"], isTest: true }),
    ];
    const main = "import gleeunit\n\npub fn main() {\n  gleeunit.main()\n}\n";
    const plain = "pub fn cook(minutes: Int) -> Int {\n  minutes\n}\n";
    const file = (rel: string, content: string, configs: RunConfig[], line?: number) =>
      produceContext({ path: `${ROOT}/${rel}`, root: ROOT, configs, content, line }, OPTIMISTIC);

    // Anywhere under `test/`, the whole project's tests, as listed (same id, same environment).
    expect(file("lasagna/test/lasagna_test.gleam", plain, [lasagna])?.config).toEqual(lasagna);
    expect(file("lasagna/test/support/helpers.gleam", plain, [lasagna])?.config).toEqual(lasagna);
    // Test modules define `pub fn main` too.
    expect(file("lasagna/test/lasagna_test.gleam", main, [lasagna], 2)?.config).toEqual(lasagna);
    expect(file("lasagna/src/lasagna.gleam", plain, [lasagna])).toBeNull();
    expect(file("test/app_test.gleam", main, app)?.config).toEqual(app[1]);

    // The main module runs `gleam run`; other modules, and the main module without `main`, nothing.
    expect(file("src/app.gleam", main, app, 2)?.config).toEqual(app[0]);
    expect(file("src/app.gleam", plain, app)).toBeNull();
    expect(file("src/other.gleam", main, app)).toBeNull();
    expect(file("dev/app_dev.gleam", main, app)).toBeNull();

    // Outside any Gleam project: nothing to run.
    expect(file("tools/gen.gleam", main, [lasagna])).toBeNull();
    expect(file("test/gen.gleam", main, [lasagna])).toBeNull();
    expect(file("tools/gen.gleam", main, [])).toBeNull();

    // A nested project's files run in the nearest project.
    const nested = [
      gleam({ id: "gleam:test:outer", args: ["test"], cwd: "outer", module: "outer", isTest: true }),
      gleam({ id: "gleam:test:outer/inner", args: ["test"], cwd: "outer/inner", module: "outer/inner", isTest: true }),
    ];
    expect(file("outer/inner/test/inner_test.gleam", plain, nested)?.config).toEqual(nested[1]);
    expect(file("outer/test/outer_test.gleam", plain, nested)?.config).toEqual(nested[0]);
  });

  it("SwiftPM tests: XCTest methods, @Test functions and suites run swift test --filter in the package", () => {
    const input = (path: string, content: string, line?: number): ContextInput => ({
      path: `${ROOT}/${path}`,
      root: ROOT,
      configs: [],
      content,
      line,
    });
    const xc = "fixtures/swiftpm-app/Tests/TallyTests/TallyXCTests.swift";
    const st = "fixtures/swiftpm-app/Tests/TallyTests/TallySwiftTests.swift";
    expect(fileTargets(input(xc, swiftXCTests), swiftXCTests).map((t) => [t.kind, t.name, t.line])).toEqual([
      ["suite", "TallyXCTests", 3],
      ["test", "TallyXCTests.testTotalOfNothingIsZero", 4],
      ["test", "TallyXCTests.testTotalAddsPrices", 8],
      ["test", "TallyXCTests.testDeliberatelyFails", 13],
    ]);
    expect(fileTargets(input(st, swiftTesting), swiftTesting).map((t) => [t.kind, t.name, t.line])).toEqual([
      ["suite", "TallySuite", 4],
      ["test", "TallySuite.addsPrices", 5],
      ["test", "TallySuite.singlePrice", 10],
      ["test", "TallySuite.deliberatelyFails", 16],
      ["test", "freeFunctionTest", 21],
    ]);
    const e = env({ swift: "6.4" });
    const one = produceContext(input(xc, swiftXCTests, 9), e)!;
    expect(one).toMatchObject({ name: "TallyXCTests.testTotalAddsPrices", scope: "element" });
    expect(one.config).toMatchObject({
      kind: "swift",
      args: ["test", "--filter", String.raw`\.TallyXCTests/testTotalAddsPrices\b`],
      cwd: "fixtures/swiftpm-app",
      isTest: true,
    });
    expect(produceContext(input(st, swiftTesting, 4), e)!.config!.args[2]).toBe(String.raw`\.TallySuite\b`);
    expect(produceContext(input(st, swiftTesting, 21), e)!.config!.args[2]).toBe(String.raw`\.freeFunctionTest\b`);
    // Nested types, attributes on their own line, a package at the project root.
    const nested = [
      "import Testing",
      "struct Outer {",
      "  @Suite(.serialized)",
      "  struct Inner {",
      '    @Test("Each", arguments: [1, 2])',
      "    func each(n: Int) { #expect(n > 0) }",
      "    func helper() {}",
      "  }",
      "}",
    ].join("\n");
    expect(fileTargets(input("Tests/AppTests/N.swift", nested), nested).map((t) => t.path)).toEqual([
      ["Outer"],
      ["Outer", "Inner"],
      ["Outer", "Inner", "each"],
    ]);
    expect(produceContext(input("Tests/AppTests/N.swift", nested, 5), e)!.config).toMatchObject({
      args: ["test", "--filter", String.raw`\.Outer/Inner/each\b`],
      cwd: null,
    });
    // Outside a test target (`Sources/`), or without a test framework import: no targets.
    expect(fileTargets(input("Sources/App/N.swift", nested), nested)).toEqual([]);
    expect(fileTargets(input("Tests/AppTests/N.swift", "func testX() {}"), "func testX() {}")).toEqual([]);
  });

  it("Rust in a Cargo project: cargo run --bin / --example, not rustc", () => {
    const cargo = [
      cfg({ id: "cargo:run:server", kind: "cargo", command: "cargo", args: ["run", "--bin", "server"] }),
      cfg({ id: "cargo:test", kind: "cargo", command: "cargo", args: ["test"], isTest: true }),
    ];
    const bin = produceContext(
      { path: `${ROOT}/src/bin/server.rs`, root: ROOT, configs: cargo, content: "fn main() {}" },
      ALL,
    )!;
    expect(bin.config!.id).toBe("cargo:run:server");
    const ex = produceContext(
      { path: `${ROOT}/examples/demo.rs`, root: ROOT, configs: cargo, content: "fn main() {}" },
      ALL,
    )!;
    expect(ex.config).toMatchObject({ args: ["run", "--example", "demo"], name: "Run demo" });
    // Cargo's multi-file targets: `<kind>/<name>/main.rs` at a package root is target `<name>`.
    const with_ = (configs: RunConfig[], path: string, content = "fn main() {}") =>
      produceContext({ path: `${ROOT}/${path}`, root: ROOT, configs, content }, ALL);
    const at = (path: string, content?: string) => with_(cargo, path, content);
    const mains = (configs: RunConfig[], path: string) =>
      fileTargets({ path: `${ROOT}/${path}`, root: ROOT, configs }, "fn main() {}").filter((t) => t.kind === "main");
    expect(at("src/bin/server/main.rs")!.config!.id).toBe("cargo:run:server");
    expect(mains(cargo, "src/bin/server/main.rs")).toHaveLength(1);
    // Only through the binary's own configuration: without one, no icon rather than another binary.
    expect(at("src/bin/other/main.rs")).toBeNull();
    expect(mains(cargo, "src/bin/other/main.rs")).toEqual([]);
    const pkg = [
      cfg({ id: "cargo:run:aaa", kind: "cargo", command: "cargo", args: ["run", "-p", "tool", "--bin", "aaa"] }),
      cfg({ id: "cargo:run:tool:tool", kind: "cargo", command: "cargo", args: ["run", "-p", "tool", "--bin", "tool"] }),
    ];
    expect(with_(pkg, "src/bin/tool/main.rs")!.config!.id).toBe("cargo:run:tool:tool");
    // Program arguments after `--` don't select the binary.
    const passing = [
      cfg({
        id: "cargo:run:other",
        kind: "cargo",
        command: "cargo",
        args: ["run", "--bin", "other", "--", "--bin", "tool"],
      }),
    ];
    expect(with_(passing, "src/bin/tool/main.rs")).toBeNull();
    expect(mains(passing, "src/bin/tool/main.rs")).toEqual([]);
    // An id left over on a configuration edited to run another target doesn't select the binary either.
    const run = (...args: string[]) => [
      cfg({ id: "cargo:run:tool", kind: "cargo", command: "cargo", args: ["run", ...args] }),
    ];
    for (const args of [["--bin", "other"], ["--bin=other"], ["--example", "demo"], ["--example=demo"]]) {
      expect(with_(run(...args), "src/bin/tool/main.rs")).toBeNull();
      expect(mains(run(...args), "src/bin/tool/main.rs")).toEqual([]);
    }
    expect(with_(run(), "src/bin/tool/main.rs")!.config!.id).toBe("cargo:run:tool");
    expect(with_(run("--", "--bin", "other"), "src/bin/tool/main.rs")!.config!.id).toBe("cargo:run:tool");
    // A package nested in the project: detection appends its directory to the id.
    const nested = [
      cfg({
        id: "cargo:run:tool:tools/helper",
        kind: "cargo",
        command: "cargo",
        args: ["run"],
        module: "tools/helper",
      }),
    ];
    expect(with_(nested, "tools/helper/src/bin/tool/main.rs")!.config!.id).toBe("cargo:run:tool:tools/helper");
    expect(mains(nested, "tools/helper/src/bin/tool/main.rs")).toHaveLength(1);
    expect(with_(nested, "tools/helper/src/bin/helper/main.rs")).toBeNull();
    // A package without that binary doesn't take an outer package's binary of the same name.
    const outer = [
      cfg({ id: "cargo:run:tool", kind: "cargo", command: "cargo", args: ["run", "-p", "app", "--bin", "tool"] }),
      cfg({ id: "cargo:test:lib", kind: "cargo", command: "cargo", args: ["test", "-p", "lib"], module: "crates/lib" }),
    ];
    expect(with_(outer, "crates/lib/src/bin/tool/main.rs")).toBeNull();
    expect(mains(outer, "crates/lib/src/bin/tool/main.rs")).toEqual([]);
    expect(with_(outer, "crates/lib/examples/x/main.rs")!.config!.args).toEqual(["run", "-p", "lib", "--example", "x"]);
    expect(at("examples/demo/main.rs")!.config).toMatchObject({ args: ["run", "--example", "demo"], name: "Run demo" });
    // Its test icon runs `cargo test` unnarrowed: a `[[test]]` may name the directory form otherwise.
    expect(at("tests/it/main.rs", "#[test]\nfn works() {}\n")!.config!.args).toEqual(["test"]);
    // Other files of such a directory are its modules, not targets.
    expect(at("examples/demo/util.rs")).toBeNull();
    expect(at("tests/it/util.rs", "#[test]\nfn works() {}\n")?.config?.args ?? []).not.toContain("--test");
    expect(
      produceContext({ path: `${ROOT}/src/lib.rs`, root: ROOT, configs: cargo, content: "pub fn x() {}" }, ALL),
    ).toBeNull();
    const test = produceContext(
      { path: `${ROOT}/src/lib.rs`, root: ROOT, configs: cargo, content: "#[test]\nfn works() {\n}\n", line: 2 },
      ALL,
    )!;
    expect(test.config).toMatchObject({ command: "cargo", args: ["test", "--", "works", "--exact"], name: "works" });
  });

  it("Rust directory targets belong to the innermost detected package", () => {
    const member = (pkg: string, module: string, extra: string[] = []) => [
      cfg({
        id: `cargo:run:${pkg}`,
        kind: "cargo",
        command: "cargo",
        args: ["run", "-p", pkg, "--bin", pkg, ...extra],
        module,
      }),
      cfg({
        id: `cargo:test:${pkg}`,
        kind: "cargo",
        command: "cargo",
        args: ["test", "-p", pkg],
        module,
        isTest: true,
      }),
    ];
    const workspace = [
      cfg({ id: "cargo:test", kind: "cargo", command: "cargo", args: ["test", "--workspace"], isTest: true }),
      cfg({ id: "cargo:build", kind: "cargo", command: "cargo", args: ["build", "--workspace"] }),
    ];
    const at = (configs: RunConfig[], path: string, content = "fn main() {}") =>
      produceContext({ path: `${ROOT}/${path}`, root: ROOT, configs, content }, ALL)?.config?.args ?? null;
    // A package under `src/bin/` keeps main's targets, and its own directory forms.
    const nested = [...member("tool", "src/bin/tool"), ...workspace];
    expect(at(nested, "src/bin/tool/tests/api.rs", "#[test]\nfn works() {}\n")).toEqual([
      "test",
      "-p",
      "tool",
      "--test",
      "api",
    ]);
    expect(at(nested, "src/bin/tool/examples/api.rs")).toEqual(["run", "-p", "tool", "--example", "api"]);
    expect(at(nested, "src/bin/tool/examples/demo/main.rs")).toEqual(["run", "-p", "tool", "--example", "demo"]);
    // A package at `examples/api/`: its `main.rs` is not the root's example `api`.
    const inExamples = [...member("app", ""), ...member("api", "examples/api"), ...workspace];
    expect(at(inExamples, "examples/api/main.rs")).toBeNull();
    expect(at(inExamples, "examples/demo/main.rs")).toEqual(["run", "-p", "app", "--example", "demo"]);
    // Not at a package root: `src/src/bin/tool/main.rs` is a module.
    expect(at(nested, "src/src/bin/tool/main.rs")).toBeNull();
    // A virtual workspace root is no package: its `examples/x/main.rs` gets nothing; a member's does.
    const virtual = [...member("a", "crates/a"), ...workspace];
    expect(at(virtual, "examples/x/main.rs")).toBeNull();
    expect(at(virtual, "crates/a/examples/x/main.rs")).toEqual(["run", "-p", "a", "--example", "x"]);
    // A package folder named `examples`: `hello/main.rs` in it is not an example.
    expect(at([...member("examples", "crates/examples"), ...workspace], "crates/examples/hello/main.rs")).toBeNull();
  });

  it("Java: java <File>.java outside a build project; the Application configuration inside", () => {
    const src = "public class Hi {\n  public static void main(String[] args) {\n    System.out.println(1);\n  }\n}";
    expect(run(scratch("Hi.java", src))).toMatchObject({ command: "/bin/java", args: ["Hi.java"], cwd: SCRATCH });
    expect(produceContext(scratch("Hi.java", src), ALL)!.config!.kind).toBe("java-file");
    expect(produceContext(scratch("Lib.java", "class Lib {}"), ALL)).toBeNull();
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    const p = produceContext(
      {
        path: `${ROOT}/src/main/java/demo/Hi.java`,
        root: ROOT,
        configs: gradle,
        content: `package demo;\n${src}`,
        line: 3,
      },
      ALL,
    )!;
    expect(p.config).toMatchObject({ kind: "application", name: "Hi" });
    expect(p.config!.args.at(-1)).toBe("demo.Hi");
  });

  it("Java: a single file runs and compiles on the Project JDK, not the java on the PATH", () => {
    const src = "public class Hi {\n  public static void main(String[] args) {}\n}";
    // No `java` on the PATH: the Project JDK alone is enough.
    const jdk: ToolEnv = { ...env({}, { windows: true }), java: "C:/jdk6/bin/java.exe" };
    expect(run(scratch("Hi.java", src), jdk)).toMatchObject({ command: "C:/jdk6/bin/java.exe", args: ["Hi.java"] });
    // The `javac` of the same JDK compiles a main class the source launcher would not pick.
    const two = "class Parent {}\npublic class Test {\n  public static void main(String[] args) {}\n}\n";
    const compiled = produceContext(scratch("Test.java", two), jdk)!.config!;
    expect(compiled.command).toContain("C:/jdk6/bin/javac.exe -g");
    expect(compiled.command).toMatch(/C:\/jdk6\/bin\/java\.exe -cp \S+ Test$/);
    // A JDK setting is a home, its `bin`, or the launcher; relative to the project root.
    expect(projectJavaLauncher("D:\\ProgramData\\java\\jdk-6u45", ROOT, true)).toBe(
      "D:/ProgramData/java/jdk-6u45/bin/java.exe",
    );
    expect(projectJavaLauncher("/opt/jdk-17/bin", null, false)).toBe("/opt/jdk-17/bin/java");
    expect(projectJavaLauncher("/opt/jdk-17/bin/java", null, false)).toBe("/opt/jdk-17/bin/java");
    expect(projectJavaLauncher("tools/jdk", ROOT, false)).toBe("/work/app/tools/jdk/bin/java");
    expect(projectJavaLauncher("C:/", ROOT, true)).toBe("C:/bin/java.exe");
    expect(projectJavaLauncher("  ", ROOT, false)).toBeNull();
  });

  it("Java: a main class after another top-level class compiles with javac, then runs with java -cp", () => {
    const src =
      "class Parent {\n  void show() {}\n}\n\npublic class Test {\n" +
      "  public static void main(String[] args) {\n    new Parent().show();\n  }\n}\n";
    const input = { path: `${ROOT}/src/Test.java`, root: ROOT, configs: [], content: src };
    const out = "/tmp/openidea-run/Test-[a-z0-9]+-classes";
    for (const p of [produceFile(input, ALL), produceContext(input, ALL), produceContext({ ...input, line: 6 }, ALL)]) {
      expect(p!.config).toMatchObject({
        id: "context:file:src/Test.java",
        name: "Test.java",
        kind: "java-file",
        args: [],
        cwd: null,
        debugAdapter: "java-debug",
      });
      expect(p!.config!.command).toMatch(
        new RegExp(`^mkdir -p (${out}) && /bin/javac -g -d \\1 src/Test\\.java && /bin/java -cp \\1 Test$`),
      );
    }
    // The source launcher runs the first top-level class: a main there keeps `java Test.java`.
    expect(
      run(scratch("Test.java", "public class Test {\n  public static void main(String[] a) {}\n}\nclass B {}")),
    ).toEqual({ name: "Test.java", command: "/bin/java", args: ["Test.java"], cwd: SCRATCH });
    // Java 25 compact source file: no class, `java Hi.java` as before.
    expect(run(scratch("Hi.java", "void main() {\n  IO.println(1);\n}\nclass Helper {}\n"))).toMatchObject({
      command: "/bin/java",
      args: ["Hi.java"],
    });
    // A type declared before the top-level main is a member of the implicit class, not the launch class.
    const compact = scratch("Hi.java", "enum Day { MONDAY }\n\nvoid main() {\n  IO.println(Day.MONDAY);\n}\n");
    expect(run(compact)).toMatchObject({ command: "/bin/java", args: ["Hi.java"] });
    expect(run({ ...compact, line: 2 })).toMatchObject({ command: "/bin/java", args: ["Hi.java"] });
  });

  it("Java: the gutter runs the main class it marks, nested ones and those of a JDK on Windows too", () => {
    const src = [
      "package demo;",
      "class First {",
      "  public static void main(String[] args) {}",
      "  static class Inner {",
      "    public static void main(String[] args) {}",
      "  }",
      "}",
      "public class Second {",
      "  public static void main(String[] args) {}",
      "}",
    ].join("\n");
    const at = (line?: number) => produceContext(scratch("Second.java", src, line), ALL)!;
    // The file and the first class: the source launcher.
    for (const p of [at(), at(2)]) expect(p.config).toMatchObject({ command: "/bin/java", args: ["Second.java"] });
    const second = at(8);
    expect(second).toMatchObject({ name: "Second", scope: "element" });
    expect(second.config).toMatchObject({ id: `context:file:${SCRATCH}/Second.java#demo.Second`, name: "Second" });
    expect(second.config!.command).toMatch(/ && \/bin\/java -cp \S+ demo\.Second$/);
    expect(at(4).config!.command).toMatch(/ && \/bin\/java -cp \S+ 'demo\.First\$Inner'$/);
    const jdk = "C:\\Program Files\\Java\\jdk-21\\bin\\java.exe";
    const win: ToolEnv = {
      tool: (n) => (n === "java" ? { path: jdk, version: null } : null),
      compileDir: "C:/Users/me/AppData/Local/openidea/run",
      windows: true,
    };
    const p = produceContext(scratch("Second.java", src, 8), win)!;
    expect(p.config!.command).toMatch(
      /^\(if not exist (C:\\Users\\me\\AppData\\Local\\openidea\\run\\Second-[a-z0-9]+-classes) mkdir \1\) && "C:\\Program Files\\Java\\jdk-21\\bin\\javac\.exe" -g -d \1 Second\.java && "C:\\Program Files\\Java\\jdk-21\\bin\\java\.exe" -cp \1 demo\.Second$/,
    );
  });

  it("Java: a main in a Gradle module outside the project runs on the module's classpath", () => {
    // `includeFlat 'billing'`: the module folder is a sibling of the project folder.
    const svc = "/work/billing/modules/core";
    const boot =
      "package com.example;\nimport org.springframework.boot.SpringApplication;\n@SpringBootApplication\n" +
      "public class ShopApplication {\n  public static void main(String[] args) {\n" +
      "    SpringApplication.run(ShopApplication.class, args);\n  }\n}";
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    const input = (contentRoots?: string[]) => ({
      path: `${svc}/src/main/java/com/example/ShopApplication.java`,
      root: ROOT,
      configs: gradle,
      content: boot,
      line: 4,
      contentRoots,
    });
    expect(produceContext(input(), ALL)!.config!.kind).toBe("java-file");
    const p = produceContext(input(["/work/billing", svc]), ALL)!;
    expect(p.config).toMatchObject({ kind: "spring-boot", module: svc, cwd: null });
    expect(p.config!.args).toEqual(["-cp", "${classpath}", "com.example.ShopApplication"]);
  });

  it("Java: a main in a Maven project linked from outside the project runs on its classpath (#4066)", () => {
    const svc = "/work/billing";
    const boot =
      "package com.example;\n@SpringBootApplication\npublic class ShopApplication {\n" +
      "  public static void main(String[] args) {}\n}";
    const maven = [cfg({ id: `maven:test:${svc}`, kind: "maven", args: ["test"], cwd: svc, isTest: true })];
    const p = produceContext(
      {
        path: `${svc}/src/main/java/com/example/ShopApplication.java`,
        root: ROOT,
        configs: maven,
        content: boot,
        line: 3,
        contentRoots: [svc],
      },
      ALL,
    )!;
    expect(p.config).toMatchObject({ kind: "spring-boot", module: svc, cwd: null });
  });

  it("Java: a class whose superclass declares main runs as a Spring Boot application", async () => {
    const path = `${ROOT}/src/main/java/demo/AiChatApplication.java`;
    const content = "package demo;\n\n@SpringBootApplication\npublic class AiChatApplication extends AtomStarter {}\n";
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    const input = { path, root: ROOT, configs: gradle, content, line: 3 };
    expect(fileTargets(input, content)).toEqual([]);
    await resolveCandidates(path, unresolvedCandidates(path, content), {
      supertypes: async () => [{ ...superItem, name: "AtomStarter", path: "jdt://lib/AtomStarter.class" }],
      text: async () => "package x; public class AtomStarter { public static void main(String[] a) {} }",
    });
    expect(fileTargets(input, content)).toMatchObject([
      { kind: "main", className: "demo.AiChatApplication", spring: true },
    ]);
    expect(produceContext(input, ALL)!.config).toMatchObject({ kind: "spring-boot" });
    expect(produceContext(input, ALL)!.config!.args.at(-1)).toBe("demo.AiChatApplication");
  });

  describe("Java / Kotlin mains in a build nested in a folder of repositories", () => {
    // RuoYi-Vue-Plus (Maven) next to plus-ui (npm), opened together.
    const boot =
      "package org.dromara;\n\nimport org.springframework.boot.SpringApplication;\n\n@SpringBootApplication\n" +
      "public class DromaraApplication {\n  public static void main(String[] args) {\n" +
      "    SpringApplication.run(DromaraApplication.class, args);\n  }\n}\n";
    const nested = (kind: "maven" | "gradle", dir: string) => [
      cfg({ id: "npm:plus-ui:dev", kind: "npm", command: "npm", args: ["run", "dev"], cwd: "plus-ui" }),
      cfg({ id: `${kind}:test:${dir}`, kind, args: ["test"], cwd: dir, isTest: true }),
    ];
    const at = (path: string, configs: RunConfig[], content = boot, line = 6): ContextInput => ({
      path: `${ROOT}/${path}`,
      root: ROOT,
      configs,
      content,
      line,
    });
    const cases = [
      {
        kind: "maven",
        dir: "RuoYi-Vue-Plus",
        file: "RuoYi-Vue-Plus/ruoyi-admin/src/main/java/org/dromara/DromaraApplication.java",
      },
      {
        kind: "gradle",
        dir: "services/api",
        file: "services/api/app/src/main/java/org/dromara/DromaraApplication.java",
      },
      // #4066: linked through Add Maven Projects, deeper than the folder search reaches.
      {
        kind: "maven",
        dir: "site/service/03_src/demo-monitor",
        file: "site/service/03_src/demo-monitor/src/main/java/org/dromara/DromaraApplication.java",
      },
    ] as const;
    for (const { kind, dir, file } of cases) {
      it(`${kind}: the Spring Boot application in its module, from the gutter and from the file`, () => {
        const module = file.slice(0, file.indexOf("/src/"));
        for (const p of [
          produceContext(at(file, nested(kind, dir)), ALL),
          produceFile(at(file, nested(kind, dir)), ALL),
        ]) {
          expect(p!.config).toMatchObject({
            id: `application:${module}:org.dromara.DromaraApplication`,
            kind: "spring-boot",
            name: "DromaraApplication",
            command: "java",
            module,
            cwd: null,
          });
          expect(p!.config!.args).toEqual(["-cp", "${classpath}", "org.dromara.DromaraApplication"]);
        }
      });
    }

    it("a file outside every build still runs as a single source file", () => {
      const src = "public class Hi {\n  public static void main(String[] args) {}\n}\n";
      const p = produceContext(at("scripts/Hi.java", nested("maven", "RuoYi-Vue-Plus"), src, 1), ALL)!;
      expect(p.config).toMatchObject({ kind: "java-file", args: ["scripts/Hi.java"] });
    });

    it("Kotlin and test classes use the build that contains them", () => {
      const kt = "package demo\n\nfun main() {\n  println(1)\n}\n";
      const p = produceContext(at("backend/app/src/main/kotlin/demo/App.kt", nested("gradle", "backend"), kt, 3), ALL)!;
      expect(p.config).toMatchObject({ kind: "application", module: "backend/app", cwd: null });
      expect(p.config!.args.at(-1)).toBe("demo.AppKt");
      const test = "package demo;\nclass AppTest {\n  @Test\n  void works() {\n  }\n}\n";
      const t = produceContext(
        at("backend/app/src/test/java/demo/AppTest.java", nested("gradle", "backend"), test, 4),
        ALL,
      )!;
      expect(t.config).toMatchObject({ kind: "gradle", cwd: "backend" });
      expect(t.config!.args).toEqual([":app:test", "--tests", "demo.AppTest.works"]);
    });

    it("a test-named class with a main runs its main; without one, its tests (IDEA semantics)", () => {
      const maven = nested("maven", "");
      // `Test.java` with a `main`: the file-level context runs the program.
      const withMain =
        "package demo;\npublic class Test {\n  public static void main(String[] a) {\n  }\n  @Test\n  void works() {\n  }\n}\n";
      const main = produceFile(
        { path: `${ROOT}/src/test/java/demo/Test.java`, root: ROOT, configs: maven, content: withMain },
        ALL,
      )!;
      expect(main.config).toMatchObject({ kind: "application", name: "Test" });
      expect(main.config!.args).toEqual(["-cp", "${testClasspath}", "demo.Test"]);
      // The caret inside a `@Test` method still runs that test, main or not.
      const onTest = produceContext(at("src/test/java/demo/Test.java", maven, withMain, 5), ALL)!;
      expect(onTest.config).toMatchObject({ kind: "maven" });
      expect(onTest.config!.args).toEqual([
        "test",
        "-Dtest=demo.Test#works",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ]);
      // No `main`: the file-level context runs the class's tests.
      const noMain = "package demo;\npublic class Test {\n  @Test\n  void works() {\n  }\n}\n";
      const tests = produceFile(
        { path: `${ROOT}/src/test/java/demo/Test.java`, root: ROOT, configs: maven, content: noMain },
        ALL,
      )!;
      expect(tests.config).toMatchObject({ kind: "maven", isTest: true });
      // A reactor module without `Test` must not fail the build before the module that has it.
      expect(tests.config!.args).toEqual([
        "test",
        "-Dtest=Test",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ]);
    });
  });

  it("C / C++: compile with debug info into the compile directory", () => {
    const c = produceContext(scratch("a.c", "int main(void) { return 0; }"), ALL)!;
    expect(c.config!.command).toMatch(
      /^mkdir -p \/tmp\/openidea-run && \/bin\/clang -g -o \/tmp\/openidea-run\/a-\w+ a\.c && \/tmp\/openidea-run\/a-\w+$/,
    );
    const cpp = produceContext(scratch("a.cpp", "int main() {}"), env({ "g++": null }))!;
    expect(cpp.config!.command).toMatch(/\/bin\/g\+\+ -g -std=c\+\+17 -o/);
    expect(cpp.debug!.config.debugAdapter).toBe("lldb-dap");
    expect(c.debug!.config.debugAdapter).toBe("lldb-dap");
    expect(produceContext(scratch("lib.c", "int add(int a, int b);"), ALL)).toBeNull();
  });

  it("C / C++: pass the detected macOS SDK to clang so it finds the system headers", () => {
    const sdk = "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk";
    const mac = env({ clang: null, "clang++": null, rustc: null }, { macosSysroot: sdk });
    const c = produceContext(scratch("a.c", "int main(void) { return 0; }"), mac)!;
    expect(c.config!.command).toContain(`clang -g -isysroot ${sdk} -o `);
    const cpp = produceContext(scratch("a.cpp", "int main() {}"), mac)!;
    expect(cpp.config!.command).toContain(`clang++ -g -std=c++17 -isysroot ${sdk} -o `);
    // The SDK is only a C/C++ compiler flag; other compiled languages keep their own flags.
    expect(produceContext(scratch("a.rs", "fn main() {}"), mac)!.config!.command).not.toContain("-isysroot");
  });

  it("compiled binaries of same-named files in different directories don't collide", () => {
    const a = produceContext({ ...scratch("x.rs", "fn main() {}"), path: "/a/x.rs" }, ALL)!;
    const b = produceContext({ ...scratch("x.rs", "fn main() {}"), path: "/b/x.rs" }, ALL)!;
    expect(a.debug!.config.command).not.toBe(b.debug!.config.command);
  });

  it("names come out without runtime lookups (menus)", () => {
    expect(produceContext(scratch("hi.ts"), OPTIMISTIC)!.name).toBe("hi.ts");
    expect(produceContext(scratch("hi.ts"), OPTIMISTIC)!.config!.command).toBe("npx");
    expect(produceContext(scratch("hi.js"), OPTIMISTIC)!.config!.command).toBe("node");
  });
});

describe("project producers", () => {
  const configs = [
    cfg({ id: "npm:test", kind: "npm", command: "npm", args: ["run", "test"], isTest: true }),
    cfg({ id: "pytest", kind: "pytest", command: ".venv/bin/pytest", args: [], isTest: true }),
  ];

  it("Godot scenes run with godot --path in the project holding them (Current Scene)", () => {
    const godot = [
      cfg({ id: "godot:project", kind: "godot", command: "godot", args: ["--path", "."], debugAdapter: "godot" }),
      cfg({ id: "godot:project:demo", kind: "godot", command: "godot", args: ["--path", "."], cwd: "demo" }),
    ];
    const root = produceContext({ path: `${ROOT}/levels/one.tscn`, root: ROOT, configs: godot }, OPTIMISTIC)!;
    expect(root).toMatchObject({ name: "one.tscn", scope: "file" });
    expect(root.config).toMatchObject({
      kind: "godot",
      command: "godot",
      args: ["--path", ".", "res://levels/one.tscn"],
      cwd: null,
      debugAdapter: "godot",
    });
    const nested = produceContext({ path: `${ROOT}/demo/main.tscn`, root: ROOT, configs: godot }, OPTIMISTIC)!;
    expect(nested.config).toMatchObject({ args: ["--path", ".", "res://main.tscn"], cwd: "demo" });
    // Outside a Godot project there is nothing to run.
    expect(produceContext({ path: `${ROOT}/a.tscn`, root: ROOT, configs: [] }, OPTIMISTIC)).toBeNull();
  });

  it("Dart files of a Flutter app run as the app (flutter run -t) in the app's folder", () => {
    const flutter = [
      cfg({ id: "flutter:run", kind: "flutter", command: "flutter", args: ["run", "-t", "lib/main.dart"], cwd: "app" }),
    ];
    const p = produceContext({ path: `${ROOT}/app/lib/demo.dart`, root: ROOT, configs: flutter }, ALL)!;
    expect(p).toMatchObject({ name: "demo.dart", scope: "file" });
    expect(p.config).toMatchObject({
      kind: "flutter",
      command: "flutter",
      args: ["run", "-t", "lib/demo.dart"],
      cwd: "app",
      debugAdapter: "dart",
    });
    // Its tests run with `flutter test`, a Dart package's with `dart test`.
    expect(run({ path: `${ROOT}/app/test/widget_test.dart`, root: ROOT, configs: flutter })).toMatchObject({
      command: "flutter",
      args: ["test", "test/widget_test.dart"],
      cwd: "app",
    });
    expect(run({ path: `${ROOT}/tool/test/gen_test.dart`, root: ROOT, configs: flutter })).toMatchObject({
      command: "/bin/dart",
      args: ["test", "tool/test/gen_test.dart"],
    });
    // Outside the app (a Dart package next to it): `dart run`.
    expect(run({ path: `${ROOT}/tool/gen.dart`, root: ROOT, configs: flutter })).toMatchObject({
      command: "/bin/dart",
      args: ["run", "tool/gen.dart"],
    });
  });

  it("keeps package.json test files on the project's runner", () => {
    const p = produceContext(
      { path: `${ROOT}/src/a.test.ts`, root: ROOT, configs, content: "test('x', () => {})" },
      ALL,
    )!;
    expect(p).toMatchObject({ name: "a.test.ts", scope: "file" });
    expect(p.config!.args).toEqual(["run", "test", "--", "src/a.test.ts"]);
  });

  it("runs a .NET project file with dotnet run --project (#5635)", () => {
    const p = produceContext({ path: `${ROOT}/src/App/App.csproj`, root: ROOT, configs: [] }, OPTIMISTIC)!;
    expect(p).toMatchObject({ name: "App", scope: "file" });
    expect(p.config).toMatchObject({
      id: "context:dotnet:src/App/App.csproj",
      kind: "dotnet",
      command: "dotnet",
      args: ["run", "--project", "src/App/App.csproj", "--no-launch-profile"],
      debugAdapter: "netcoredbg",
      params: { project: "src/App/App.csproj" },
    });
    // A `.csproj.user` is not a project, and a source file has no entry-point production.
    expect(produceContext({ path: `${ROOT}/src/App/App.csproj.user`, root: ROOT, configs: [] }, OPTIMISTIC)).toBeNull();
    expect(produceContext({ path: `${ROOT}/src/App/Program.cs`, root: ROOT, configs: [] }, OPTIMISTIC)).toBeNull();
    // Neither is a solution or a shared props file.
    expect(produceContext({ path: `${ROOT}/src/App/App.sln`, root: ROOT, configs: [] }, OPTIMISTIC)).toBeNull();
    expect(produceContext({ path: `${ROOT}/Directory.Build.props`, root: ROOT, configs: [] }, OPTIMISTIC)).toBeNull();
  });

  it("⌃⇧R picks the innermost context: test > describe > file", () => {
    const src = [
      "describe('math', () => {",
      "  it('adds', () => {",
      "    expect(1).toBe(1);",
      "  });",
      "",
      "});",
      "",
      "const x = 1;",
    ].join("\n");
    const at = (line: number) =>
      produceContext({ path: `${ROOT}/src/m.test.ts`, root: ROOT, configs, content: src, line }, ALL)!;
    expect(at(2)).toMatchObject({ name: "math > adds", scope: "element" });
    expect(at(4)).toMatchObject({ name: "math", scope: "element" });
    expect(at(7)).toMatchObject({ name: "m.test.ts", scope: "file" });
  });

  it("does not offer configurations produced by an earlier run as choices", () => {
    const earlier = cfg({
      id: "context:target:npm:test:src/m.test.ts:other",
      name: "other",
      kind: "npm",
      command: "npm",
      args: ["run", "test", "--", "src/m.test.ts"],
      isTest: true,
    });
    const src = "describe('math', () => {\n  it('adds', () => {\n  });\n});\n";
    const input = { path: `${ROOT}/src/m.test.ts`, root: ROOT, configs: [...configs, earlier], content: src, line: 1 };
    expect(produceContextChoices(input, ALL).map((c) => c.name)).toEqual(["math > adds"]);
  });

  it("several equally close test configurations: one choice each, the default first", () => {
    const withUnit = [
      ...configs,
      cfg({
        id: "npm:test:unit",
        name: "npm run test:unit",
        kind: "npm",
        command: "npm",
        args: ["run", "test:unit"],
        isTest: true,
      }),
    ];
    const src = "describe('math', () => {\n  it('adds', () => {\n  });\n});\n";
    const input = { path: `${ROOT}/src/m.test.ts`, root: ROOT, configs: withUnit, content: src, line: 1 };
    const choices = produceContextChoices(input, ALL);
    expect(choices.map((c) => [c.name, c.detail, c.scope])).toEqual([
      ["math > adds", "npm:test", "element"],
      ["math > adds", "npm run test:unit", "element"],
    ]);
    expect(choices[1]!.config!.args.slice(0, 2)).toEqual(["run", "test:unit"]);
    // The file context offers the same choice; a single matching configuration needs none.
    expect(produceContextChoices({ ...input, line: undefined }, ALL).map((c) => c.detail)).toEqual([
      "npm:test",
      "npm run test:unit",
    ]);
    expect(produceContextChoices({ ...input, configs }, ALL)).toHaveLength(1);
  });

  it("django: tests.py, TestCase classes and test packages run through manage.py test", () => {
    const django = [
      cfg({ id: "django:runserver", kind: "django", command: ".venv/bin/python", args: ["manage.py", "runserver"] }),
      cfg({
        id: "django:test",
        kind: "django-test",
        command: ".venv/bin/python",
        args: ["manage.py", "test", "--keepdb"],
        isTest: true,
      }),
    ];
    const src = [
      "from django.test import TestCase",
      "",
      "class QuestionTests(TestCase):",
      "    def test_recent(self):",
      "        pass",
    ].join("\n");
    const input = { path: `${ROOT}/polls/tests.py`, root: ROOT, configs: django, content: src };
    expect(produceContext({ ...input, line: 4 }, ALL)).toMatchObject({
      name: "QuestionTests.test_recent",
      config: { kind: "django-test", args: ["manage.py", "test", "polls.tests.QuestionTests.test_recent", "--keepdb"] },
    });
    expect(produceContext({ ...input, line: 2 }, ALL)!.config!.args).toEqual([
      "manage.py",
      "test",
      "polls.tests.QuestionTests",
      "--keepdb",
    ]);
    expect(produceContext(input, ALL)).toMatchObject({
      name: "tests.py",
      config: { args: ["manage.py", "test", "polls.tests", "--keepdb"] },
    });
    expect(produceDirectory({ path: `${ROOT}/polls/tests`, root: ROOT, configs: django })).toMatchObject({
      name: "Tests in 'tests'",
      config: { args: ["manage.py", "test", "polls.tests", "--keepdb"] },
    });
    expect(produceDirectory({ path: `${ROOT}/polls/migrations`, root: ROOT, configs: django })).toBeNull();
    // An explicit pytest run can collect the TestCase regardless of its module name.
    const plain = { ...input, configs: [configs[1]!] };
    expect(fileTargets(plain, src).map((t) => t.name)).toEqual(["QuestionTests", "QuestionTests.test_recent"]);
    expect(produceContext(plain, ALL)?.config).toMatchObject({ kind: "pytest", args: ["polls/tests.py"] });
    // pytest detected as well (pytest-django): the user chooses, pytest first.
    const both = [configs[1]!, ...django];
    expect(produceContextChoices({ ...input, configs: both, line: 4 }, ALL).map((c) => c.detail)).toEqual([
      "pytest",
      "django:test",
    ]);
  });

  it.each(["test_script.py", "script_test.py"])("python: runs %s as a script when it contains no tests", (file) => {
    const input = { path: `${ROOT}/${file}`, root: ROOT, configs: [] };
    const content = 'if __name__ == "__main__":\n    print("hello")';
    const script = { kind: "python", isTest: false, args: [file] };
    expect(produceFile({ ...input, content }, ALL)?.config).toMatchObject(script);
    expect(produceContext({ ...input, configs, content, line: 1 }, ALL)?.config).toMatchObject(script);
    expect(produceFile({ ...input, content: "" }, ALL)?.config).toMatchObject(script);
    expect(produceFile(input, ALL)?.config?.kind).toBe("pytest");
  });

  it("python: runs import-free pytest tests by content", () => {
    const input = { path: `${ROOT}/checks.py`, root: ROOT, configs: [] };
    for (const content of ["def test_add(): pass", "class TestMath:\n    def test_add(self): pass"]) {
      expect(produceFile({ ...input, content }, ALL)?.config).toMatchObject({
        kind: "pytest",
        args: ["-m", "pytest", "checks.py"],
      });
      expect(fileTargets(input, content).at(-1)?.kind).toBe("test");
    }
  });

  it("pytest: a saved suite is narrowed to the selected method, class, function, file or directory", () => {
    const command = "venv/Scripts/python.exe";
    const args = ["-m", "pytest", "tests", "-v", "--tb=line"];
    const base = cfg({
      id: "suite",
      kind: "pytest",
      isTest: true,
      detected: false,
      command,
      args: [...args],
      params: { command, runnerArgs: "-m pytest", target: "tests", options: "-v --tb=line" },
      cwd: "app",
      env: { MODE: "test" },
      debugAdapter: "debugpy",
    });
    const file = "tests/test_example.py";
    const input = {
      root: ROOT,
      path: `${ROOT}/app/${file}`,
      configs: [base],
      content: "class TestExample:\n    def test_specific_case(self): pass\n\ndef test_function(): pass",
    };
    const expected = (target: string) => ({
      command,
      args: ["-m", "pytest", "-v", "--tb=line", target],
      cwd: "app",
      env: base.env,
      debugAdapter: "debugpy",
      params: { ...base.params, target },
    });
    expect(produceContextChoices({ ...input, line: 1 }, ALL)[0]?.config).toMatchObject(
      expected(file + "::TestExample::test_specific_case"),
    );
    expect(produceContext({ ...input, line: 0 }, ALL)?.config).toMatchObject(expected(file + "::TestExample"));
    expect(produceContext({ ...input, line: 3 }, ALL)?.config).toMatchObject(expected(file + "::test_function"));
    expect(produceFile(input, ALL)?.config).toMatchObject(expected(file));
    expect(produceDirectory({ ...input, path: `${ROOT}/app/tests/test_sub` })?.config).toMatchObject(
      expected("tests/test_sub"),
    );
    expect(base.args).toEqual(args);
    expect(base.params?.target).toBe("tests");
  });

  it("pytest: keeps plugin options and runner arguments from the saved form", () => {
    const params = {
      command: "uv",
      runnerArgs: "run --with pytest pytest",
      target: "old",
      options: '--data "test files" -k fast',
    };
    const args = ["run", "--with", "pytest", "pytest", "old", "--data", "test files", "-k", "fast"];
    const base = cfg({ id: "uv", kind: "pytest", isTest: true, command: "uv", args, params });
    const input = { root: ROOT, path: `${ROOT}/test_new.py`, configs: [base], content: "def test_new(): pass" };
    expect(produceFile(input, ALL)?.config?.args).toEqual([...args.slice(0, 4), ...args.slice(5), "test_new.py"]);
  });

  it.each([
    ["pytest", [], "integration"],
    [".venv/bin/pytest", [], "old/test_old.py"],
    ["uv", ["run", "--project", "app", "pytest"], "old/test_old.py::TestOld::test_old[1]"],
    ["poetry", ["run", "pytest"], "test suite"],
  ] as const)("pytest: keeps %s runner arguments and option values", (command, prefix, old) => {
    const options = ["--ignore", "tests", "--config-file", "ci/pytest.ini", "--log-file=out.py", "-m", "fast"];
    const base = cfg({ id: "suite", kind: "pytest", isTest: true, command, args: [...prefix, old, ...options] });
    const input = { root: ROOT, path: `${ROOT}/test_new.py`, configs: [base], content: "def test_new(): pass" };
    expect(produceFile(input, ALL)?.config?.args).toEqual([...prefix, ...options, "test_new.py"]);
  });

  it("python: runs a unittest module, class and method outside test paths", () => {
    const input = {
      path: `${ROOT}/checks.py`,
      root: ROOT,
      configs: [],
      content: "import unittest\nclass MathChecks(unittest.TestCase):\n    def test_add(self): pass",
    };
    expect(fileTargets(input, input.content).map((t) => t.line)).toEqual([1, 2]);
    for (const [line, name] of ["checks", "checks.MathChecks", "checks.MathChecks.test_add"].entries()) {
      expect(produceContext({ ...input, line }, ALL)?.config).toMatchObject({
        kind: "unittest",
        args: ["-m", "unittest", name],
      });
    }
  });

  it("unittest: a saved suite is narrowed to the selected method, class, module or folder", () => {
    const command = ".venv/bin/python";
    const args = ["-m", "unittest", "tests.test_models", "-v", "-k", "fast"];
    const base = cfg({
      id: "suite",
      kind: "unittest",
      isTest: true,
      detected: false,
      command,
      args: [...args],
      params: { command, runnerArgs: "", target: "tests.test_models", options: "-v -k fast" },
      cwd: "app",
      env: { MODE: "test" },
      debugAdapter: "debugpy",
    });
    const input = {
      root: ROOT,
      path: `${ROOT}/app/tests/test_views.py`,
      configs: [base],
      content: "import unittest\nclass ViewTests(unittest.TestCase):\n    def test_list(self): pass",
    };
    const expected = (target: string) => ({
      command,
      args: ["-m", "unittest", target, "-v", "-k", "fast"],
      cwd: "app",
      env: base.env,
      debugAdapter: "debugpy",
    });
    expect(produceFile(input, ALL)?.config).toMatchObject({
      ...expected("tests.test_views"),
      params: { ...base.params, target: "tests.test_views" },
    });
    expect(produceContext({ ...input, line: 1 }, ALL)?.config).toMatchObject({
      ...expected("tests.test_views.ViewTests"),
      params: { ...base.params, target: "tests.test_views.ViewTests" },
    });
    expect(produceContext({ ...input, line: 2 }, ALL)?.config).toMatchObject({
      ...expected("tests.test_views.ViewTests.test_list"),
      params: { ...base.params, target: "tests.test_views.ViewTests.test_list" },
    });
    expect(produceDirectory({ ...input, path: `${ROOT}/app/tests/test_api` })?.config).toMatchObject({
      args: ["-m", "unittest", "discover", "-s", "tests/test_api", "-v", "-k", "fast"],
      params: { ...base.params, target: "discover -s tests/test_api", options: "-v -k fast" },
    });
    expect(base.args).toEqual(args);
    expect(base.params?.target).toBe("tests.test_models");
  });

  it.each([
    ["options", ["-s", "tests", "-p", "*_test.py", "-t", "."]],
    ["long options", ["--start-directory=tests", "--pattern", "*_test.py", "--top-level-directory=."]],
    ["attached values", ["-stests", "-p*_test.py", "-t."]],
    ["positional arguments", ["tests", "*_test.py", "."]],
  ] as const)("unittest: a saved discover run with %s keeps its pattern", (_, discover) => {
    const base = cfg({
      id: "discover",
      kind: "unittest",
      isTest: true,
      command: "uv",
      args: ["run", "python", "-m", "unittest", "discover", ...discover, "-b"],
    });
    const content = "import unittest\nclass ApiTests(unittest.TestCase):\n    def test_get(self): pass";
    const input = { root: ROOT, path: `${ROOT}/tests/api_test.py`, configs: [base], content };
    expect(produceFile(input, ALL)?.config?.args).toEqual(["run", "python", "-m", "unittest", "tests.api_test", "-b"]);
    expect(produceDirectory({ ...input, path: `${ROOT}/tests/test_api` })?.config?.args).toEqual([
      ..."run python -m unittest discover -s tests/test_api -p *_test.py".split(" "),
      "-b",
    ]);
  });

  it("unittest: a command line without `-m unittest` still narrows a class to its module", () => {
    const base = cfg({ id: "attached", kind: "unittest", isTest: true, command: "python3", args: ["-munittest"] });
    const content = "import unittest\nclass ViewTests(unittest.TestCase):\n    def test_list(self): pass";
    const input = { root: ROOT, path: `${ROOT}/tests/test_views.py`, configs: [base], content };
    expect(produceFile(input, ALL)?.config?.args).toEqual(["-munittest", "tests.test_views"]);
    expect(produceContext({ ...input, line: 1 }, ALL)?.config?.args).toEqual([
      "-munittest",
      "tests.test_views.ViewTests",
    ]);
  });

  it("unittest: a hand-written run drops its own test names and keeps option values", () => {
    const args = ["-m", "unittest", "--durations", "5", "tests.test_models", "-k", "slow", "tests.test_forms"];
    const base = cfg({ id: "mixed", kind: "unittest", isTest: true, command: "python3", args });
    const content = "import unittest\nclass ViewTests(unittest.TestCase):\n    def test_list(self): pass";
    const input = { root: ROOT, path: `${ROOT}/tests/test_views.py`, configs: [base], content };
    expect(produceFile(input, ALL)?.config?.args).toEqual([
      "-m",
      "unittest",
      "tests.test_views",
      ..."--durations 5 -k slow".split(" "),
    ]);
  });

  it("python: test function > test class > file; __main__ runs the file", () => {
    const src = [
      "class TestMath:",
      "    def test_add(self):",
      "        assert 1",
      "",
      "    x = 1",
      "",
      "def helper():",
      "    pass",
    ].join("\n");
    const at = (line: number) =>
      produceContext({ path: `${ROOT}/tests/test_m.py`, root: ROOT, configs, content: src, line }, ALL)!.name;
    expect(at(2)).toBe("TestMath.test_add");
    expect(at(4)).toBe("TestMath");
    expect(at(7)).toBe("test_m.py");
    const main = 'print(1)\nif __name__ == "__main__":\n    main()\n';
    expect(produceContext(scratch("hi.py", main, 2), ALL)!).toMatchObject({ name: "hi.py", scope: "element" });
  });

  it("directories: Tests in '<dir>' and All Tests", () => {
    expect(produceDirectory({ path: `${ROOT}/tests`, root: ROOT, configs })).toMatchObject({
      name: "Tests in 'tests'",
      config: { args: ["tests"], command: ".venv/bin/pytest" },
    });
    expect(produceDirectory({ path: `${ROOT}/src/__tests__`, root: ROOT, configs })!.config!.args).toEqual([
      "run",
      "test",
      "--",
      "src/__tests__",
    ]);
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    expect(produceDirectory({ path: `${ROOT}/src/test/java`, root: ROOT, configs: gradle })).toMatchObject({
      name: "All Tests",
    });
    expect(
      produceDirectory({ path: `${ROOT}/src/test/java/com/acme`, root: ROOT, configs: gradle })!.config!.args,
    ).toEqual(["test", "--tests", "com.acme.*"]);
    // A module's tests run from the build root so `./gradlew` resolves,
    // qualified by the module's Gradle path.
    const dir = produceDirectory({ path: `${ROOT}/services/api/src/test/java`, root: ROOT, configs: gradle })!;
    expect(dir.config).toMatchObject({ cwd: null });
    expect(dir.config!.args).toEqual([":services:api:test"]);
    expect(
      produceDirectory({ path: `${ROOT}/services/api/src/test/java/com/acme`, root: ROOT, configs: gradle })!.config!
        .args,
    ).toEqual([":services:api:test", "--tests", "com.acme.*"]);
    const maven = [cfg({ id: "maven:test", kind: "maven", command: "mvn", args: ["test"], isTest: true })];
    expect(
      produceDirectory({ path: `${ROOT}/src/test/java/com/acme`, root: ROOT, configs: maven })!.config,
    ).toMatchObject({ name: "Tests in 'com.acme'", args: expect.arrayContaining(["-Dtest=com/acme/**/*"]) });
    expect(produceDirectory({ path: `${ROOT}/src/main`, root: ROOT, configs })).toBeNull();
    expect(produceDirectory({ path: ROOT, root: ROOT, configs })).toBeNull();
  });

  // `--tests` on the root `test` runs every subproject's test task, and one without a match
  // fails the build ("No tests found for given includes") before the subproject with the test.
  it("Gradle: a subproject's test class, method and file run that subproject's test task", () => {
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    const content =
      "package com.acme;\n\nimport org.junit.jupiter.api.Test;\n\nclass OrderTest {\n  @Test\n  void ships() {\n  }\n}\n";
    const input = (path: string, configs = gradle, line?: number): ContextInput => ({
      path: `${ROOT}/${path}`,
      root: ROOT,
      configs,
      content,
      line,
    });
    const file = "services/api/src/test/java/com/acme/OrderTest.java";
    const method = produceContext(input(file, gradle, 6), ALL)!.config!;
    expect(method).toMatchObject({ cwd: null, args: [":services:api:test", "--tests", "com.acme.OrderTest.ships"] });
    expect(produceContext(input(file, gradle, 4), ALL)!.config!.args).toEqual([
      ":services:api:test",
      "--tests",
      "com.acme.OrderTest",
    ]);
    expect(produceFile(input(file), ALL)!.config).toMatchObject({
      cwd: null,
      args: [":services:api:test", "--tests", "*OrderTest"],
    });
    // The root project's own tests keep the plain task.
    expect(produceFile(input("src/test/java/com/acme/OrderTest.java"), ALL)!.config!.args).toEqual([
      "test",
      "--tests",
      "*OrderTest",
    ]);
    // A build nested in a folder: the subproject path is relative to that build.
    const nested = [cfg({ id: "gradle:test:shop", kind: "gradle", args: ["test"], cwd: "shop", isTest: true })];
    expect(produceFile(input("shop/api/src/test/java/com/acme/OrderTest.java", nested), ALL)!.config).toMatchObject({
      cwd: "shop",
      args: [":api:test", "--tests", "*OrderTest"],
    });
    expect(
      produceDirectory({ path: `${ROOT}/shop/api/src/test/java`, root: ROOT, configs: nested })!.config!.args,
    ).toEqual([":api:test"]);
  });

  // The `test` task finds no test of another source set ("No tests found for given includes").
  it("Gradle: a test suite's class, method, file and folder run the Test task of its source set", () => {
    const gradle = [cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"], isTest: true })];
    const task = (name: string, ...folders: string[]) => ({ name, sourceFolders: folders });
    const project = (path: string, dir: string, testTasks?: ReturnType<typeof task>[]) => ({
      path,
      name: path,
      dir,
      buildFile: null,
      tasks: [],
      build: null,
      testTasks,
    });
    // As Gradle reports them after a sync: a JVM test suite and a plain source set with its own Test task.
    const reported = [
      project(":", "", [task("test", "src/test/java"), task("integrationTest", "src/integrationTest/java")]),
      project(":app", "app", [
        task("test", "app/src/test/java"),
        task("integrationTest", "app/src/integrationTest/java", "app/src/integrationTest/kotlin"),
        task("functionalTest", "app/src/functionalTest/java"),
      ]),
    ];
    const sync = (projects: ReturnType<typeof project>[]) =>
      useBuildModel.setState({
        model: {
          maven: null,
          sbt: [],
          gradle: [
            {
              dir: "",
              projects,
              javaVersion: null,
              command: "gradle",
              env: {},
              syncedAt: 1,
              stale: false,
              syncError: null,
            },
          ],
        },
      } as never);
    const content =
      "package demo;\n\nimport org.junit.jupiter.api.Test;\n\nclass GreeterIT {\n  @Test\n  void greets() {\n  }\n}\n";
    const input = (path: string, line?: number): ContextInput => ({
      path: `${ROOT}/${path}`,
      root: ROOT,
      configs: gradle,
      content,
      line,
    });
    const folder = (path: string) =>
      produceDirectory({ path: `${ROOT}/${path}`, root: ROOT, configs: gradle })!.config!;
    try {
      sync(reported);
      const file = "app/src/integrationTest/java/demo/GreeterIT.java";
      expect(produceContext(input(file, 6), ALL)!.config!.args).toEqual([
        ":app:integrationTest",
        "--tests",
        "demo.GreeterIT.greets",
      ]);
      expect(produceContext(input(file, 4), ALL)!.config!.args).toEqual([
        ":app:integrationTest",
        "--tests",
        "demo.GreeterIT",
      ]);
      expect(produceFile(input(file), ALL)!.config).toMatchObject({
        cwd: null,
        args: [":app:integrationTest", "--tests", "*GreeterIT"],
      });
      expect(produceFile(input("app/src/functionalTest/java/demo/GreeterIT.java"), ALL)!.config!.args).toEqual([
        ":app:functionalTest",
        "--tests",
        "*GreeterIT",
      ]);
      expect(folder("app/src/integrationTest/kotlin")).toMatchObject({
        name: "All Tests",
        args: [":app:integrationTest"],
      });
      expect(folder("app/src/integrationTest/java/demo").args).toEqual([":app:integrationTest", "--tests", "demo.*"]);
      // The root project's own suite keeps the task unqualified, like `test`.
      expect(produceFile(input("src/integrationTest/java/demo/GreeterIT.java"), ALL)!.config!.args).toEqual([
        "integrationTest",
        "--tests",
        "*GreeterIT",
      ]);
      expect(produceFile(input("app/src/test/java/demo/GreeterIT.java"), ALL)!.config!.args[0]).toBe(":app:test");
      // Before Gradle reports its tasks, `test` stays the guess.
      sync(reported.map((p) => ({ ...p, testTasks: undefined })));
      expect(produceFile(input(file), ALL)!.config!.args[0]).toBe(":app:test");
    } finally {
      useBuildModel.setState({ model: null } as never);
    }
  });
});

describe("Android local unit tests", () => {
  const FOLDERS: Record<string, string[]> = {
    testFreeDebugUnitTest: ["test", "testFree", "testDebug", "testFreeDebug"],
    testPaidDebugUnitTest: ["test", "testPaid", "testDebug", "testPaidDebug"],
    testFreeReleaseUnitTest: ["test", "testFree", "testRelease", "testFreeRelease"],
    testPaidReleaseUnitTest: ["test", "testPaid", "testRelease", "testPaidRelease"],
  };
  const tasks = (module: string, sets: Record<string, string[]>, selected: string) =>
    [selected, ...Object.keys(sets).filter((n) => n !== selected)].map((name) => ({
      name,
      sourceFolders: sets[name]!.flatMap((s) => [`${module}/src/${s}/java`, `${module}/src/${s}/kotlin`]),
    }));
  /** The model after a sync: `:app` with flavors, `:core` without, and a plain JVM module. */
  const sync = (app = "testFreeDebugUnitTest", folders = FOLDERS) => {
    const project = (dir: string, testTasks: { name: string; sourceFolders: string[] }[]) => ({
      path: `:${dir}`,
      name: dir,
      dir,
      buildFile: null,
      tasks: [],
      build: null,
      testTasks,
      android: dir !== "jvm",
    });
    const core = { testDebugUnitTest: ["test", "testDebug"], testReleaseUnitTest: ["test", "testRelease"] };
    const projects = [
      project("app", folders[app] ? tasks("app", folders, app) : []),
      project("core", tasks("core", core, "testDebugUnitTest")),
      project("jvm", [{ name: "test", sourceFolders: ["jvm/src/test/kotlin"] }]),
    ];
    useBuildModel.setState({ model: { maven: null, sbt: [], gradle: [{ dir: "", projects }] } } as never);
  };
  afterEach(() => {
    useBuildModel.setState({ model: null } as never);
    useAndroidModules.setState({ modules: [] });
    useProject.setState({ project: null });
    useBuildPresentation.setState({ modules: new Map() });
  });

  const CONTENT =
    "package demo\n\nimport org.junit.Test\n\nclass TierTest {\n  @Test\n  fun known() {\n  }\n\n" +
    "  class Inner {\n    @Test\n    fun deep() {\n    }\n  }\n}\n";
  const configs = (command = "./gradlew") => [
    cfg({ id: "gradle:test", kind: "gradle", command, args: ["test"], isTest: true }),
  ];
  const at = (path: string, line?: number, command?: string) =>
    produceContext({ path: `${ROOT}/${path}`, root: ROOT, configs: configs(command), content: CONTENT, line }, ALL)
      ?.config;
  const file = (path: string) =>
    produceFile({ path: `${ROOT}/${path}`, root: ROOT, configs: configs(), content: CONTENT }, ALL)?.config;
  const folder = (path: string) =>
    produceDirectory({ path: `${ROOT}/${path}`, root: ROOT, configs: configs() })?.config;
  const TIER = "app/src/test/kotlin/demo/TierTest.kt";

  it("run a class, method, nested class, file and folder with the selected variant's task", () => {
    sync();
    const task = ":app:testFreeDebugUnitTest";
    expect(at(TIER, 4)!.args).toEqual([task, "--tests", "demo.TierTest"]);
    expect(at(TIER, 6)).toMatchObject({ isTest: true, args: [task, "--tests", "demo.TierTest.known"] });
    expect(at(TIER, 9)!.args).toEqual([task, "--tests", "demo.TierTest$Inner"]);
    expect(at(TIER, 11)!.args).toEqual([task, "--tests", "demo.TierTest$Inner.deep"]);
    expect(file(TIER)!.args).toEqual([task, "--tests", "*TierTest"]);
    expect(folder("app/src/test/kotlin")!.args).toEqual([task]);
    expect(folder("app/src/test/kotlin/demo")!.args).toEqual([task, "--tests", "demo.*"]);
    expect(folder("app/src/testFree/kotlin/demo")!.args).toEqual([task, "--tests", "demo.*"]);
  });

  it("follow a variant switch", () => {
    sync();
    expect(at(TIER, 4)!.args[0]).toBe(":app:testFreeDebugUnitTest");
    sync("testPaidReleaseUnitTest");
    expect(at(TIER, 4)!.args[0]).toBe(":app:testPaidReleaseUnitTest");
  });

  it("run another flavor's folder with a variant holding it", () => {
    sync();
    expect(file("app/src/testPaid/kotlin/demo/TierTest.kt")!.args[0]).toBe(":app:testPaidDebugUnitTest");
  });

  it("work without flavors, and leave a JVM module of the same build on `test`", () => {
    sync();
    expect(file("core/src/test/kotlin/demo/TierTest.kt")!.args[0]).toBe(":core:testDebugUnitTest");
    expect(file("jvm/src/test/kotlin/demo/TierTest.kt")!.args[0]).toBe(":jvm:test");
    expect(file("jvm/src/other/kotlin/demo/TierTest.kt")!.args[0]).toBe(":jvm:test");
  });

  it("keep the build's launcher (gradlew.bat on Windows) and debug through the test JVM's agent", () => {
    sync();
    const config = at(TIER, 6, "gradlew.bat")!;
    expect(config.command).toBe("gradlew.bat");
    expect(jdwpLaunch(config)!.args).toEqual([...config.args, "-Dopenidea.run.debug=true"]);
  });

  it("run a device test with the chosen variant's connected test task, and offer no run without one", () => {
    sync();
    useProject.setState({ project: { root: ROOT } } as never);
    const variant = (androidTestTask: string | null) =>
      useAndroidModules.setState({ modules: [{ path: ":app", dir: `${ROOT}/app`, androidTestTask }] } as never);
    variant(":app:connectedFreeDebugAndroidTest");
    expect(at("app/src/androidTest/kotlin/demo/TierTest.kt", 6)!.args).toEqual([
      ":app:connectedFreeDebugAndroidTest",
      "-Pandroid.testInstrumentationRunnerArguments.class=demo.TierTest#known",
    ]);
    // Local unit tests keep the tasks of the build model beside it.
    expect(file(TIER)!.args).toEqual([":app:testFreeDebugUnitTest", "--tests", "*TierTest"]);
    expect(folder("app/src/androidTest/kotlin")).toBeUndefined();
    variant(null);
    expect(at("app/src/androidTest/kotlin/demo/TierTest.kt", 6)).toBeUndefined();
    expect(at("app/src/androidTestFree/kotlin/demo/TierTest.kt", 4)).toBeUndefined();
    const markers = (path: string) => fileTargets({ path: `${ROOT}/${path}`, root: ROOT, configs: configs() }, CONTENT);
    expect(markers("app/src/androidTest/kotlin/demo/TierTest.kt")).toEqual([]);
    expect(markers(TIER)).toHaveLength(4);
    // Not an Android module: an ordinary source set of that name.
    expect(file("jvm/src/androidTest/kotlin/demo/TierTest.kt")!.args[0]).toBe(":jvm:test");
  });

  it("offer no run for a folder only variants without unit tests hold, as release with AGP 9", () => {
    const { testFreeDebugUnitTest, testPaidDebugUnitTest } = FOLDERS;
    sync("testPaidDebugUnitTest", { testFreeDebugUnitTest, testPaidDebugUnitTest } as Record<string, string[]>);
    expect(file(TIER)!.args[0]).toBe(":app:testPaidDebugUnitTest");
    expect(at("app/src/testPaidRelease/kotlin/demo/TierTest.kt", 6)).toBeUndefined();
    expect(at("app/src/testRelease/kotlin/demo/TierTest.kt", 4)).toBeUndefined();
  });

  it("follow test folders the module moved, and leave a file outside them alone", () => {
    const task = { name: "testDebugUnitTest", sourceFolders: ["app/tests/java", "app/tests/kotlin"] };
    const project = { path: ":app", name: "app", dir: "app", testTasks: [task], android: true };
    useBuildModel.setState({ model: { maven: null, sbt: [], gradle: [{ dir: "", projects: [project] }] } } as never);
    expect(at(TIER, 6)).toBeUndefined();
    useBuildPresentation.setState({ modules: new Map([["app", "gradle"]]) });
    expect(folder("app/src/test")).toBeUndefined();
    expect(folder("app/tests/kotlin/demo")!.args).toEqual([":app:testDebugUnitTest", "--tests", "demo.*"]);
    expect(junitCommandLine({ module: "app", testKind: "class", className: "demo.TierTest" }, configs()).args).toEqual([
      ":app:testDebugUnitTest",
      "--tests",
      "demo.TierTest",
    ]);
  });

  it("run the folder holding the reported ones, and tests shared with them", () => {
    sync();
    useBuildPresentation.setState({ modules: new Map([["app", "gradle"]]) });
    expect(folder("app/src/test")!.args).toEqual([":app:testFreeDebugUnitTest"]);
    expect(file("app/src/commonTest/kotlin/demo/TierTest.kt")!.args[0]).toBe(":app:testFreeDebugUnitTest");
  });

  it("offer no run in an Android module without unit tests", () => {
    sync("none");
    expect(at(TIER, 6)).toBeUndefined();
    expect(folder("app/src/test/kotlin/demo")).toBeUndefined();
    for (const testKind of ["all", "package", "class", "method", "pattern"])
      expect(
        junitCommandLine(
          {
            module: "app",
            testKind,
            className: "demo.TierTest",
            methodName: "known",
            packageName: "demo",
            pattern: "*",
          },
          configs(),
        ),
      ).toEqual({ command: "", args: [], cwd: null });
    expect(at("app/src/androidTest/kotlin/demo/TierTest.kt", 6)).toBeUndefined();
    expect(file("jvm/src/test/kotlin/demo/TierTest.kt")!.args[0]).toBe(":jvm:test");
  });

  it("keep the icon of an inherited Java main in an Android module without unit tests", async () => {
    sync("none");
    const path = `${ROOT}/app/src/main/java/demo/Tool.java`;
    const content = "package demo;\n\npublic class Tool extends Starter {}\n";
    await resolveCandidates(path, unresolvedCandidates(path, content), {
      supertypes: async () => [{ ...superItem, name: "Starter", path: "jdt://lib/Starter.class" }],
      text: async () => "package x; public class Starter { public static void main(String[] a) {} }",
    });
    expect(fileTargets({ path, root: ROOT, configs: configs() }, content)).toMatchObject([
      { kind: "main", className: "demo.Tool" },
    ]);
  });

  it("leave a JVM module's own `test…UnitTest` tasks behind its lifecycle `test`", () => {
    const testTasks = ["testFastUnitTest", "testSlowUnitTest"].map((name) => ({ name, sourceFolders: [] }));
    const project = { path: ":jvm", name: "jvm", dir: "jvm", testTasks };
    useBuildModel.setState({ model: { maven: null, sbt: [], gradle: [{ dir: "", projects: [project] }] } } as never);
    expect(junitCommandLine({ module: "jvm", testKind: "all" }, configs()).args).toEqual([":jvm:test"]);
  });

  it("give JUnit configurations the module's task without a file to look up", () => {
    sync("testPaidDebugUnitTest");
    const line = (testKind: string, module = "app") =>
      junitCommandLine({ module, testKind, packageName: "demo", pattern: "*IT" }, configs()).args;
    expect(line("all")).toEqual([":app:testPaidDebugUnitTest"]);
    expect(line("package")).toEqual([":app:testPaidDebugUnitTest", "--tests", "demo.*"]);
    expect(line("pattern", "jvm")).toEqual([":jvm:test", "--tests", "*IT"]);
  });
});

describe("file-level gutter targets", () => {
  it("scratches: Python __main__, Go main, Rust fn main, C main; no JS", () => {
    const at = (name: string, text: string) =>
      fileTargets({ path: `${SCRATCH}/${name}`, root: ROOT, configs: [] }, text).map((t) => [t.line, t.kind]);
    expect(at("hi.py", 'x = 1\nif __name__ == "__main__":\n    print(x)')).toEqual([[1, "main"]]);
    expect(at("hi.go", "package main\n\nfunc main() {\n}")).toEqual([[2, "main"]]);
    expect(at("hihi.rs", "use std::io;\nfn main() {\n}")).toEqual([[1, "main"]]);
    expect(at("a.c", "#include <stdio.h>\nint main(void) {\n}")).toEqual([[1, "main"]]);
    expect(at("hi.js", "console.log(1)")).toEqual([]);
    expect(at("hi.ts", "console.log(123)")).toEqual([]);
  });

  it("innermost target uses declaration extents", () => {
    const src = "fn main() {\n}\n#[test]\nfn t() {\n  x();\n}\n";
    const targets = fileTargets({ path: `${SCRATCH}/a.rs`, root: ROOT, configs: [] }, src);
    expect(innermostTarget(src, targets, 4)?.name).toBe("t");
    expect(innermostTarget(src, targets, 2)).toBeNull();
    expect(innermostTarget(src, targets, 0)?.kind).toBe("main");
  });
});

describe("produceFile", () => {
  it("ignores unknown files and declaration files", () => {
    expect(produceFile(scratch("readme.md"), ALL)).toBeNull();
    expect(produceFile(scratch("types.d.ts"), ALL)).toBeNull();
  });
});

describe("Kotlin single file (.kt)", () => {
  const KT = env({ kotlinc: null, java: null });
  const hello = 'package demo\n\nfun main(args: Array<String>) {\n    println("hi")\n}';

  it("kotlinc into a runnable jar, then java -jar; no debugger", () => {
    const p = produceContext(scratch("hello.kt", hello), KT)!;
    expect(p.name).toBe("hello.kt");
    expect(p.config).toMatchObject({ kind: "kotlinc", cwd: SCRATCH, args: [], debugAdapter: null });
    expect(p.config!.command).toMatch(
      /^mkdir -p \/tmp\/openidea-run && \/bin\/kotlinc -include-runtime -d \/tmp\/openidea-run\/hello-\w+\.jar hello\.kt && \/bin\/java -jar \/tmp\/openidea-run\/hello-\w+\.jar$/,
    );
    expect(p.debug).toBeUndefined();
    // `suspend fun main()` and the gutter on it (scratch mains with a class name).
    expect(produceContext(scratch("s.kt", "suspend fun main() {}"), KT)!.config!.kind).toBe("kotlinc");
    const targets = fileTargets({ path: `${SCRATCH}/hello.kt`, root: ROOT, configs: [] }, hello);
    expect(targets.map((t) => [t.line, t.kind])).toEqual([[2, "main"]]);
    expect(produceContext(scratch("hello.kt", hello, 3), KT)!.config!.kind).toBe("kotlinc");
  });

  it("nothing to run without a top-level main; missing kotlinc / java are explained", () => {
    expect(produceContext(scratch("lib.kt", "fun helper() = 42"), KT)).toBeNull();
    const noKotlinc = produceContext(scratch("hello.kt", hello), env({ java: null }))!;
    expect(noKotlinc.config).toBeUndefined();
    expect(noKotlinc.missing!.title).toBe("Cannot run 'hello.kt'");
    expect(noKotlinc.missing!.body).toMatch(
      /The Kotlin compiler was not found \(looked for `kotlinc`\)\..*brew install kotlin/,
    );
    expect(produceContext(scratch("hello.kt", hello), env({ kotlinc: null }))!.missing!.body).toMatch(
      /Java was not found.*JDK/,
    );
  });

  it("a Gradle / Maven project runs .kt mains through the build tool", () => {
    const gradle = [cfg({ id: "gradle:run", kind: "gradle", command: "./gradlew", args: ["run"] })];
    const p = produceContext(
      { path: `${ROOT}/src/main/kotlin/App.kt`, root: ROOT, configs: gradle, content: hello },
      KT,
    )!;
    expect(p.config!.kind).not.toBe("kotlinc");
  });
});

describe("compile-and-run lines on Windows", () => {
  const WIN = (tools: Record<string, string | null>) =>
    ({
      tool: (n: string): LocatedTool | null =>
        n in tools ? { path: `C:\\Program Files\\Tools\\${n}.exe`, version: tools[n] ?? null } : null,
      compileDir: "C:\\Users\\me\\AppData\\Local\\Temp\\openidea-run",
      windows: true,
    }) satisfies ToolEnv;
  const DIR = String.raw`C:\Users\me\AppData\Local\Temp\openidea-run`;
  /** The command with the per-file hash replaced by `H`. */
  const line = (p: { config?: { command: string } } | null) =>
    p!.config!.command.replace(/-[0-9a-z]+(-test)?\.(exe|jar)/g, "-H$1.$2");

  it("cmd quoting: double quotes only where needed, never POSIX single quotes", () => {
    expect(shellWord(String.raw`C:\Program Files\x.exe`, true)).toBe(String.raw`"C:\Program Files\x.exe"`);
    expect(shellWord(String.raw`C:\tools\x.exe`, true)).toBe(String.raw`C:\tools\x.exe`);
    expect(shellWord("a&b", true)).toBe('"a&b"');
    expect(shellWord("it's", true)).toBe(`"it's"`);
    expect(shellWord("", true)).toBe('""');
    expect(shellWord("it's")).toBe(String.raw`'it'\''s'`);
  });

  it("rustc: .exe output, backslash paths, cmd mkdir", () => {
    const p = produceContext(scratch("hihi.rs", "fn main() {}"), WIN({ rustc: "1.85.0" }))!;
    expect(line(p)).toBe(
      `(if not exist ${DIR} mkdir ${DIR}) && "C:\\Program Files\\Tools\\rustc.exe" -g --edition 2021 -o ${DIR}\\hihi-H.exe hihi.rs && ${DIR}\\hihi-H.exe`,
    );
    expect(line(p.debug!)).toBe(`${DIR}\\hihi-H.exe`);
    const test = produceContext(scratch("calc.rs", "#[test]\nfn adds() {}", 1), WIN({ rustc: null }))!;
    expect(line(test)).toMatch(/--test -o \S+\\calc-H-test\.exe calc\.rs && \S+\\calc-H-test\.exe adds --exact$/);
  });

  it("clang / gcc and kotlinc", () => {
    const c = produceContext(scratch("a.c", "int main(void) {}"), WIN({ gcc: null }))!;
    expect(c.config!.command).toMatch(
      /&& "C:\\Program Files\\Tools\\gcc\.exe" -g -o \S+\\a-\w+\.exe a\.c && \S+\\a-\w+\.exe$/,
    );
    const kt = produceContext(scratch("hello.kt", "fun main() {}"), WIN({ kotlinc: null, java: null }))!;
    expect(kt.config!.command).toMatch(
      /&& "C:\\Program Files\\Tools\\kotlinc\.exe" -include-runtime -d \S+\\hello-\w+\.jar hello\.kt && "C:\\Program Files\\Tools\\java\.exe" -jar \S+\\hello-\w+\.jar$/,
    );
  });

  it("batch-file compilers (kotlinc.bat) are run with call", () => {
    const e: ToolEnv = {
      ...WIN({}),
      tool: (n) =>
        ({
          kotlinc: { path: String.raw`C:\kotlin\bin\kotlinc.bat`, version: null },
          java: { path: String.raw`C:\jdk\bin\java.exe`, version: null },
        })[n] ?? null,
    };
    expect(line(produceContext(scratch("hello.kt", "fun main() {}"), e))).toBe(
      `(if not exist ${DIR} mkdir ${DIR}) && call C:\\kotlin\\bin\\kotlinc.bat -include-runtime -d ${DIR}\\hello-H.jar hello.kt && C:\\jdk\\bin\\java.exe -jar ${DIR}\\hello-H.jar`,
    );
  });

  it("a compile directory with spaces is quoted for cmd", () => {
    const e = { ...WIN({ clang: null }), compileDir: "C:/Users/John Smith/Temp/openidea-run/" };
    const p = produceContext(scratch("a.c", "int main() {}"), e)!;
    expect(p.config!.command).toMatch(
      /^\(if not exist "C:\\Users\\John Smith\\Temp\\openidea-run" mkdir "C:\\Users\\John Smith\\Temp\\openidea-run"\) && /,
    );
    expect(p.config!.command).toMatch(
      / -o "C:\\Users\\John Smith\\Temp\\openidea-run\\a-\w+\.exe" a\.c && "C:\\Users\\John Smith\\Temp\\openidea-run\\a-\w+\.exe"$/,
    );
  });
});

describe("Go test names (GoLand)", () => {
  const GO = [
    cfg({ id: "go:run", kind: "go", command: "go", args: ["run", "."], debugAdapter: "delve" }),
    cfg({ id: "go:test", kind: "go", command: "go", args: ["test", "./..."], isTest: true, debugAdapter: "delve" }),
  ];
  const src = [
    "package calc",
    "",
    'import "testing"',
    "",
    "func TestAdd(t *testing.T) {",
    "}",
    "",
    "func TestSub(t *testing.T) {",
    '\tt.Run("zero case", func(t *testing.T) {',
    "\t})",
    "}",
    "",
    "func TestTable(t *testing.T) {",
    "\ttests := []struct{ name string }{",
    '\t\t{name: "one plus one"},',
    "\t}",
    "\tfor _, tt := range tests {",
    "\t\tt.Run(tt.name, func(t *testing.T) {})",
    "\t}",
    "}",
  ].join("\n");
  const modules = (dir: string) => (dir === ROOT ? "example.com/fixture" : undefined);
  const at = (line: number | undefined, goModule?: ContextInput["goModule"]) =>
    produceContext({ path: `${ROOT}/calc/calc_test.go`, root: ROOT, configs: GO, content: src, line, goModule }, ALL)!;

  it("a test function: 'TestFoo in <import path>' with -run '^TestFoo$'", () => {
    const p = at(5, modules);
    expect(p.name).toBe("TestAdd in example.com/fixture/calc");
    expect(p.config).toMatchObject({
      args: ["test", "./calc", "-run", "^TestAdd$"],
      debugAdapter: "delve",
      isTest: true,
    });
  });

  it("subtests and table-driven entries", () => {
    expect(at(8, modules)).toMatchObject({ name: "TestSub/zero_case in example.com/fixture/calc" });
    expect(at(8, modules).config!.args).toEqual(["test", "./calc", "-run", "^TestSub$/^zero_case$"]);
    expect(at(14, modules).config!.args).toEqual(["test", "./calc", "-run", "^TestTable$/^one_plus_one$"]);
    // Inside the t.Run body of a table test: the whole test.
    expect(at(17, modules).config!.args).toEqual(["test", "./calc", "-run", "^TestTable$"]);
  });

  it("the file and the directory: 'go test <import path>'", () => {
    expect(at(undefined, modules).name).toBe("go test example.com/fixture/calc");
    expect(at(undefined, modules).config!.args).toEqual(["test", "./calc"]);
    const dir = produceDirectory({ path: `${ROOT}/internal/tests`, root: ROOT, configs: GO, goModule: modules })!;
    expect(dir.name).toBe("go test example.com/fixture/internal/tests/...");
    expect(dir.config!.args).toEqual(["test", "./internal/tests/..."]);
    expect(dir.config!.name).toBe(dir.name);
  });

  describe("any package directory, like GoLand: 'go test <import path>/...'", () => {
    const dirAt = (rel: string, configs = GO) =>
      produceDirectory({ path: rel ? `${ROOT}/${rel}` : ROOT, root: ROOT, configs, goModule: modules });

    it("a package and a folder of packages", () => {
      const cart = dirAt("cart")!;
      expect(cart.name).toBe("go test example.com/fixture/cart/...");
      expect(cart.config).toMatchObject({ args: ["test", "./cart/..."], isTest: true, debugAdapter: "delve" });
      expect(dirAt("internal/pricing")!.config!.args).toEqual(["test", "./internal/pricing/..."]);
    });

    it("the module root: the whole module", () => {
      const all = dirAt("")!;
      expect(all.name).toBe("go test example.com/fixture/...");
      expect(all.config!.args).toEqual(["test", "./..."]);
    });

    it("a nested module's folder runs from that module", () => {
      const nested = [
        cfg({ id: "go:test:api", kind: "go", command: "go", args: ["test", "./..."], cwd: "api", isTest: true }),
      ];
      expect(dirAt("api", nested)!.config).toMatchObject({ args: ["test", "./..."], cwd: "api" });
      expect(dirAt("api/cart", nested)!.config!.args).toEqual(["test", "./cart/..."]);
      // Outside the only Go module.
      expect(dirAt("web", nested)).toBeNull();
    });

    it("keeps the configuration's flags and program arguments, not its packages", () => {
      const own = [
        cfg({
          id: "go:own",
          kind: "go",
          command: "go",
          args: ["test", "-race", "./cart", "-args", "-v"],
          isTest: true,
        }),
      ];
      expect(dirAt("pricing", own)!.config!.args).toEqual(["test", "-race", "./pricing/...", "-args", "-v"]);
    });

    it("replaces the packages after a two-dash boolean flag", () => {
      const own = [
        cfg({
          id: "go:own",
          kind: "go",
          command: "go",
          args: ["test", "--race", "./cart", "--args", "-v"],
          isTest: true,
        }),
      ];
      expect(dirAt("pricing", own)!.config!.args).toEqual(["test", "--race", "./pricing/...", "--args", "-v"]);
    });

    it("a Go Test form configuration gets the directory as its target", () => {
      const form = [
        cfg({
          id: "go:form",
          kind: "go",
          command: "go",
          args: ["test", "./..."],
          isTest: true,
          params: { goKind: "test", scope: "package", target: "./...", useTags: "true" },
        }),
      ];
      expect(dirAt("cart", form)!.config!.params).toMatchObject({ scope: "directory", target: "./cart/..." });
    });

    it("folders go test skips, and folders of a closer non-Go test configuration, get nothing", () => {
      for (const rel of ["testdata", "cart/testdata", ".github", "_tools", "vendor/example.com/lib"])
        expect(dirAt(rel), rel).toBeNull();
      const web = cfg({ id: "npm:test", kind: "npm", command: "npm", args: ["run", "test"], cwd: "web", isTest: true });
      expect(dirAt("web/src", [...GO, web])).toBeNull();
      // Without a Go test configuration, a plain folder still gets nothing.
      expect(dirAt("cart", [GO[0]!])).toBeNull();
    });

    it("folders as close to other tests, and folders outside the project, get nothing", () => {
      const npm = cfg({ id: "npm:test", kind: "npm", command: "npm", args: ["run", "test"], isTest: true });
      const pytest = cfg({ id: "pytest", kind: "pytest", command: "pytest", isTest: true });
      expect(dirAt("src", [...GO, npm])).toBeNull();
      expect(dirAt("scripts", [...GO, pytest])).toBeNull();
      const attached = { root: ROOT, configs: GO, goModule: modules, contentRoots: ["/work/web"] };
      expect(produceDirectory({ ...attached, path: "/work/web" })).toBeNull();
      expect(produceDirectory({ ...attached, path: "/work/web/src" })).toBeNull();
    });

    it("skipped names count inside the module only", () => {
      const tools = [
        cfg({ id: "go:test:tools", kind: "go", command: "go", args: ["test", "./..."], cwd: "_tools", isTest: true }),
      ];
      expect(dirAt("_tools/lint", tools)!.config).toMatchObject({ args: ["test", "./lint/..."], cwd: "_tools" });
      expect(dirAt("_tools/testdata", tools)).toBeNull();
    });
  });

  it("without go.mod read yet: the package clause", () => {
    expect(at(5).name).toBe("TestAdd in calc");
    expect(at(undefined).name).toBe("go test calc");
  });

  it("nested modules use their own go.mod", () => {
    const nested = [
      cfg({ id: "go:test:api", kind: "go", command: "go", args: ["test", "./..."], cwd: "api", isTest: true }),
    ];
    const p = produceContext(
      {
        path: `${ROOT}/api/calc_test.go`,
        root: ROOT,
        configs: nested,
        content: src,
        line: 5,
        goModule: (d) => (d === `${ROOT}/api` ? "example.com/api" : undefined),
      },
      ALL,
    )!;
    expect(p.name).toBe("TestAdd in example.com/api");
    expect(p.config!.args).toEqual(["test", ".", "-run", "^TestAdd$"]);
  });
});

describe("Go Run with Fuzzing (GoLand)", () => {
  const GO = [
    cfg({ id: "go:test", kind: "go", command: "go", args: ["test", "./..."], isTest: true, debugAdapter: "delve" }),
  ];
  const src = [
    "package parse", // 0
    'import "testing"',
    "func TestParse(t *testing.T) {}", // 2
    "func BenchmarkParse(b *testing.B) {}",
    "func ExampleParse() {}",
    "func FuzzParse(f *testing.F) {", // 5
    '\tf.Add("x")',
    "\tf.Fuzz(func(t *testing.T, s string) {", // 7
    "\t})",
    "}",
    "func helper() {}", // 10
  ].join("\n");
  const modules = (dir: string) => (dir === ROOT ? "example.com/fixture" : undefined);
  const at = (line: number | undefined, path = `${ROOT}/internal/parse/parse_test.go`, content = src) =>
    produceFuzz({ path, root: ROOT, configs: GO, content, line, goModule: modules }, ALL);

  it("the Fuzz function at the caret, its body included, fuzzes its package", () => {
    for (const line of [5, 7]) {
      const p = at(line)!;
      expect(p.name).toBe("FuzzParse in example.com/fixture/internal/parse");
      expect(p.config).toMatchObject({
        args: ["test", "./internal/parse", "-run", "^FuzzParse$", "-fuzz", "^FuzzParse$"],
        name: "FuzzParse in example.com/fixture/internal/parse (fuzzing)",
        isTest: true,
      });
    }
    expect(at(5, `${ROOT}/parse_test.go`)!.config!.args).toEqual([
      "test",
      ".",
      "-run",
      "^FuzzParse$",
      "-fuzz",
      "^FuzzParse$",
    ]);
  });

  it("nothing for tests, benchmarks, examples, other code or the file", () => {
    for (const line of [0, 2, 3, 4, 10, undefined]) expect(at(line)).toBeNull();
    // Not a test file: `go test` doesn't build its Fuzz functions as fuzz targets.
    expect(at(5, `${ROOT}/internal/parse/parse.go`)).toBeNull();
    // `Fuzzer` is not a fuzz target name; a Fuzz function needs a *testing.F.
    const misnamed = "package p\nfunc Fuzzer(f *testing.F) {}\nfunc FuzzT(t *testing.T) {}";
    for (const line of [1, 2]) expect(at(line, undefined, misnamed)).toBeNull();
  });
});

describe("CMake file context", () => {
  const configure = cfg({
    id: "cmake:build:configure",
    kind: "cmake",
    command: "cmake",
    args: ["-S", ".", "-B", "build"],
  });
  const native = cfg({
    id: "cmake:build:Debug:app",
    name: "app",
    kind: "native",
    command: "/p/build/app",
    debugAdapter: "lldb-dap",
    params: { cmakeSources: "main.cpp\nmath.cpp" },
    beforeLaunch: [{ kind: "run", target: "cmake:build:Debug:app:build" }],
  });
  const input = { path: "/p/main.cpp", root: "/p", configs: [configure, native], content: "int main() {}", line: 0 };
  it("runs the owning executable and keeps its build task", () => {
    expect(produceContext(input, OPTIMISTIC)?.config).toEqual(native);
  });
  it("matches absolute source paths from a linked workspace member", () => {
    const target = { ...native, params: { cmakeSources: "/workspace/native/main.cpp" } };
    const p = produceContext(
      { ...input, path: "/workspace/native/main.cpp", root: "/workspace", configs: [configure, target] },
      OPTIMISTIC,
    );
    expect(p?.config).toEqual(target);
  });
  it("offers all executable targets sharing the source", () => {
    const second = { ...native, id: "other", name: "other" };
    expect(
      produceContextChoices({ ...input, configs: [configure, native, second] }, OPTIMISTIC).map((p) => p.config?.id),
    ).toEqual([native.id, second.id]);
  });
  it("puts gutter tests on a test executable's sources and runs one test with its filter", () => {
    const tests = cfg({
      ...native,
      id: "cmake:profile:target:unit",
      name: "unit",
      isTest: true,
      testRunner: "gtest",
      params: { cmakeSources: "test/math_test.cpp" },
    });
    const content = "#include <gtest/gtest.h>\n\nTEST(Math, Adds) {\n  EXPECT_EQ(2, 1 + 1);\n}\n";
    const testInput = { ...input, path: "/p/test/math_test.cpp", configs: [configure, native, tests], content };
    expect(fileTargets(testInput, content)).toEqual([
      { line: 2, kind: "test", name: "Math.Adds", path: ["Math", "Adds"] },
    ]);
    // Not built into a test executable: no test icons.
    expect(fileTargets({ ...testInput, configs: [configure, native] }, content)).toEqual([]);
    const p = produceContext({ ...testInput, line: 3 }, OPTIMISTIC);
    expect(p?.scope).toBe("element");
    expect(p?.config).toMatchObject({
      id: "context:target:cmake:profile:target:unit:test/math_test.cpp:Math/Adds",
      name: "Math.Adds",
      command: "/p/build/app",
      args: ["--gtest_filter=Math.Adds"],
      testRunner: "gtest",
      isTest: true,
    });
    // The whole file: the executable with every test.
    expect(produceFile({ ...testInput, line: undefined }, OPTIMISTIC)?.config).toEqual(tests);
  });
  it("never compiles a CMake source as a standalone file when the target is unknown", () => {
    const p = produceContext({ ...input, configs: [configure] }, OPTIMISTIC);
    expect(p?.config).toBeUndefined();
    expect(p?.missing?.body).toContain("Reload CMake Project");
  });
});

describe("module ownership across languages", () => {
  it.each([
    ["npm", "other.test.ts", ["run", "test"]],
    ["deno", "other.test.ts", ["test"]],
    ["cargo", "tests/other.rs", ["test"]],
    ["go", "other_test.go", ["test", "./..."]],
    ["phpunit", "OtherTest.php", []],
    ["rspec", "other_spec.rb", []],
    ["maven", "OtherTest.java", ["test"]],
    ["gradle", "OtherTest.kt", ["test"]],
  ])("%s never borrows a sibling test configuration", (kind, file, args) => {
    const configs = [cfg({ id: "sibling", kind, args, cwd: "apps/one", isTest: true })];
    const result = produceFile({ root: ROOT, path: `${ROOT}/apps/two/${file}`, configs }, OPTIMISTIC);
    expect(result?.config?.id ?? "").not.toContain("sibling");
  });

  it("selects the nearest Python interpreter and ignores temporary configs", () => {
    const configs = [
      cfg({
        id: "one",
        kind: "pytest",
        command: "/env/one/bin/pytest",
        cwd: "one",
        isTest: true,
      }),
      cfg({
        id: "two",
        kind: "pytest",
        command: "/env/two/bin/pytest",
        cwd: "two",
        isTest: true,
      }),
      cfg({
        id: "context:old",
        kind: "python",
        command: "/env/stale/python",
        cwd: "two",
      }),
    ];
    expect(produceFile({ root: ROOT, path: `${ROOT}/two/main.py`, configs }, OPTIMISTIC)?.config?.command).toBe(
      "/env/two/bin/python",
    );
  });

  it("a Cargo package owns its binary even when commands run at the workspace root", () => {
    const configs = [
      cfg({
        id: "cargo:run:one",
        kind: "cargo",
        module: "crates/one",
        args: ["run", "-p", "one", "--bin", "server"],
      }),
      cfg({
        id: "workspace:member:cargo:run:two",
        kind: "cargo",
        module: "crates/two",
        args: ["run", "-p", "two", "--bin", "server"],
      }),
    ];
    const result = produceFile({ root: ROOT, path: `${ROOT}/crates/two/src/bin/server.rs`, configs }, OPTIMISTIC);
    expect(result?.config?.args).toEqual(configs[1]!.args);
    expect(result?.config?.cwd).toBeNull();
  });

  it.each(["/work/app", "C:/work/app"])("matches absolute workspace configs under %s", (root) => {
    const configs = [
      cfg({
        id: "test",
        kind: "npm",
        cwd: `${root}/apps/web`,
        module: `${root}/apps/web`,
        args: ["run", "test"],
        isTest: true,
      }),
    ];
    const result = produceFile({ root, path: `${root}/apps/web/a.test.ts`, configs }, OPTIMISTIC);
    expect(result?.config).toMatchObject({
      cwd: "apps/web",
      args: ["run", "test", "--", "a.test.ts"],
    });
  });
});

it("runs scripts from their owning module with arguments relative to that directory", () => {
  const configs = [cfg({ id: "web", kind: "npm", cwd: "apps/web", module: "apps/web" })];
  expect(produceFile({ root: ROOT, path: `${ROOT}/apps/web/src/main.js`, configs }, OPTIMISTIC)?.config).toMatchObject({
    cwd: "apps/web",
    args: ["src/main.js"],
  });
});

it("nested Ruby scripts use their own source paths relative to their cwd", () => {
  const spy = vi.spyOn(projectRoots, "currentRoots").mockReturnValue([
    { path: "apps/ruby/lib", kind: "source", detectedFrom: null },
    { path: "apps/other/lib", kind: "source", detectedFrom: null },
  ]);
  try {
    const configs = [cfg({ id: "ruby", kind: "rake", cwd: "apps/ruby", args: ["test"] })];
    expect(
      produceFile({ root: ROOT, path: `${ROOT}/apps/ruby/bin/main.rb`, configs }, OPTIMISTIC)?.config,
    ).toMatchObject({ cwd: "apps/ruby", args: ["-Ilib", "bin/main.rb"] });
  } finally {
    spy.mockRestore();
  }
});

it("gutter targets and context of a ScalaTest file run its suite and one test on sbt", () => {
  const content = [
    "package com.acme.calc", // 0
    "import org.scalatest.funsuite.AnyFunSuite", // 1
    "", // 2
    "class CalcTest extends AnyFunSuite {", // 3
    '  test("adds numbers") {', // 4
    "    assert(1 + 1 === 2)", // 5
    "  }", // 6
    "}", // 7
  ].join("\n");
  const input: ContextInput = {
    root: ROOT,
    path: `${ROOT}/src/test/scala/CalcTest.scala`,
    configs: [cfg({ id: "sbt:test", kind: "sbt", command: "sbt", args: ["test"], isTest: true })],
    content,
    line: 4,
  };
  // The gutter's targets…
  expect(fileTargets(input, content).map((t) => [t.kind, t.path.join("/")])).toEqual([
    ["suite", "CalcTest"],
    ["test", "CalcTest/adds numbers"],
  ]);
  // …and the context at the test produce the same run: sbt's `testOnly` with ScalaTest's filter.
  expect(produceContext(input, OPTIMISTIC)?.config?.args).toEqual([
    'testOnly com.acme.calc.CalcTest -- -t "adds numbers"',
  ]);
});

it("scopes one sbt command to the closest model project, even with different file and class names", () => {
  const content = [
    "package calc",
    "class First extends munit.FunSuite {",
    "  /*",
    '  test("comment") {}',
    "  */",
    '  test("a.b (1)") {}',
    "}",
    "class Other extends org.scalatest.funsuite.AnyFunSuite {",
    '  test("adds 1") {}',
    "}",
  ].join("\n");
  const input = {
    root: ROOT,
    path: ROOT + "/libs/core/src/test/scala/First.scala",
    content,
    configs: [cfg({ id: "sbt:test", kind: "sbt", command: "./sbt", args: ["test"], isTest: true })],
  };
  const previous = useBuildModel.getState().model;
  try {
    useBuildModel.setState({
      model: {
        maven: null,
        gradle: [],
        sbt: [
          { dir: "", command: "./sbt", version: null, projects: [{ dir: "libs/core", id: "engine", root: false }] },
        ],
      },
    });
    expect(fileTargets(input, content).map((t) => t.line)).toEqual([1, 5, 7, 8]);
    expect(produceContext({ ...input, line: 5 }, OPTIMISTIC)?.config?.args).toEqual([
      'engine/testOnly calc.First -- "calc.First.a.b (1)"',
    ]);
    expect(produceContext({ ...input, line: 8 }, OPTIMISTIC)?.config?.args).toEqual([
      'engine/testOnly calc.Other -- -t "adds 1"',
    ]);
  } finally {
    useBuildModel.setState({ model: previous });
  }
});

it("does not fall back to a file run for an unfilterable Scala test", () => {
  const input = {
    root: ROOT,
    path: ROOT + "/src/test/scala/CalcTest.scala",
    content: 'class CalcTest {\n  test("unknown") {}\n}',
    line: 1,
    configs: [cfg({ id: "sbt:test", kind: "sbt", command: "sbt", args: ["test"], isTest: true })],
  };
  expect(produceContext(input, OPTIMISTIC)).toBeNull();
});

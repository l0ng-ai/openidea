import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { menuGroupItems, registerMenuGroup } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import {
  canDebugProduced,
  choiceItems,
  compiledDebugPlan,
  contextMenuItems,
  projectContext,
  runContextAction,
  runPoints,
} from "./contextRun";
import { OPTIMISTIC, produceContext, produceContextChoices, type ToolEnv } from "./producers";
import { gutterTestState, markerIcon, targetMenuItems } from "./runGutter";
import { useRun } from "./store";
import * as store from "./store";
import type { RunTarget } from "./targets";
import { TestResults } from "./testing";
import { clearTestStates, recordTestStates } from "./testing/states";
import { setInvokeRoute } from "@/platform/tauriCore";

const mocks = vi.hoisted(() => ({
  tauri: { value: false },
  read: { value: null as string | null },
  toolEnv: { value: null as ((...args: unknown[]) => unknown) | null },
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => mocks.tauri.value };
});

vi.mock("./runtimes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtimes")>();
  return {
    ...actual,
    toolEnv: (...args: Parameters<typeof actual.toolEnv>) =>
      mocks.toolEnv.value ? mocks.toolEnv.value(...args) : actual.toolEnv(...args),
  };
});

const ROOT = "/work/app";
const SCRATCHES = "/Users/me/scratches";

const npmTest: RunConfig = {
  id: "npm:test",
  name: "test",
  kind: "npm",
  command: "npm",
  args: ["run", "test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: "js-debug",
};

type Item = ReturnType<typeof contextMenuItems>[number];
// Flattens "More Run/Debug" so its entries read in menu order.
const labels = (items: Item[]): string[] =>
  items.flatMap((i) =>
    i.kind === "action"
      ? [`${i.action}|${i.label}|${i.icon}`]
      : i.kind === undefined || i.kind === "item"
        ? "submenu" in i && i.submenu
          ? labels(i.submenu)
          : [i.label]
        : [i.kind],
  );

describe("run context menu group", () => {
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [npmTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("editor: Run / Debug '<file>' and More Run/Debug › Modify Run Configuration… for a runnable scratch", () => {
    const items = contextMenuItems("editor", { paths: [`${SCRATCHES}/hi.ts`], text: "console.log(123)", line: 0 });
    expect(labels(items)).toEqual([
      "run.runContext|Run 'hi.ts'|run",
      "run.debugContext|Debug 'hi.ts'|debug",
      "run.modifyContext|Modify Run Configuration…|edit",
    ]);
    // The actions get the context (path + caret line), so the menu runs what it shows.
    expect(items[0]).toMatchObject({ arg: { path: `${SCRATCHES}/hi.ts`, line: 0, dir: false } });
  });

  it("editor: offers Run / Debug '<script>' on a package.json script line", () => {
    const text = '{\n  "scripts": {\n    "dev": "vite",\n    "build": "vite build"\n  }\n}\n';
    // Line 2 (0-based) is the "dev" entry.
    const items = contextMenuItems("editor", { paths: [`${ROOT}/package.json`], text, line: 2 });
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual(["Run 'dev'", "Debug 'dev'"]);
    expect(items[0]).toMatchObject({ icon: "run" });
    expect(items[1]).toMatchObject({ icon: "debug" });
    // Other lines get the usual menu.
    const other = contextMenuItems("editor", { paths: [`${ROOT}/package.json`], text, line: 0 });
    expect(other.map((i) => ("label" in i ? i.label : i.kind))).not.toContain("Run 'dev'");
  });

  it("editor: the element at the caret names the entries", () => {
    const text = "describe('math', () => {\n  it('adds', () => {\n    expect(1).toBe(1);\n  });\n});\n";
    const at = (line: number) => contextMenuItems("editor", { paths: [`${ROOT}/src/m.test.ts`], text, line })[0];
    expect(at(2)).toMatchObject({ label: "Run 'math > adds'" });
    expect(at(0)).toMatchObject({ label: "Run 'math'" });
  });

  it("tabs and the project view use the file, not the caret", () => {
    const text = "describe('math', () => {\n  it('adds', () => {});\n});\n";
    const tab = contextMenuItems("editorTab", { paths: [`${ROOT}/src/m.test.ts`], text, line: 1 });
    expect(tab[0]).toMatchObject({ label: "Run 'm.test.ts'" });
    const view = contextMenuItems("projectView", { paths: [`${ROOT}/src/m.test.ts`], dirs: [false] });
    expect(view[1]).toMatchObject({ label: "Debug 'm.test.ts'" });
  });

  it("project view: test directories", () => {
    const items = contextMenuItems("projectView", { paths: [`${ROOT}/src/__tests__`], dirs: [true] });
    expect(items[0]).toMatchObject({ label: "Run 'Tests in '__tests__''", arg: { dir: true } });
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/src/components`], dirs: [true] })).toEqual([]);
  });

  it("project view: Run / Debug '<project>' on a .NET project file (#5635)", () => {
    const items = contextMenuItems("projectView", { paths: [`${ROOT}/src/App/App.csproj`], dirs: [false] });
    expect(items[0]).toMatchObject({
      action: "run.runContext",
      label: "Run 'App'",
      icon: "run",
      arg: { path: `${ROOT}/src/App/App.csproj`, dir: false },
    });
    expect(items[1]).toMatchObject({ action: "run.debugContext", label: "Debug 'App'", icon: "debug" });
    // A solution or a shared props file gets no Run / Debug entries.
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/src/App/App.sln`], dirs: [false] })).toEqual([]);
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/Directory.Build.props`], dirs: [false] })).toEqual([]);
  });

  it("routes an attached Spring Boot main and its tests through the member's Maven build", () => {
    const member = "/work/spring";
    const project = useProject.getState().project!;
    useProject.setState({ project: { ...project, workspace: { version: 1, name: "app", projects: [ROOT, member] } } });
    const maven: RunConfig = { ...npmTest, kind: "maven", command: "mvn", args: ["test"], debugAdapter: null };
    useRun.setState({
      configs: [
        { ...maven, id: "maven:test" },
        { ...maven, id: "member:test", cwd: member },
      ],
    });
    const content = [
      "package demo;",
      "import org.springframework.boot.SpringApplication;",
      "import org.springframework.boot.autoconfigure.SpringBootApplication;",
      "@SpringBootApplication",
      "public class App {",
      "  public static void main(String[] args) { SpringApplication.run(App.class, args); }",
      "}",
    ].join("\n");
    const main = { ...projectContext(), path: `${member}/src/main/java/demo/App.java`, content, line: 5 };
    expect(produceContext(main, OPTIMISTIC)?.config).toMatchObject({
      kind: "spring-boot",
      module: member,
      args: ["-cp", "${classpath}", "demo.App"],
    });
    expect(
      produceContext(
        {
          ...main,
          path: `${member}/src/test/java/demo/AppTest.java`,
          content: "package demo;\nclass AppTest {\n  @Test\n  void starts() {}\n}",
          line: 3,
        },
        OPTIMISTIC,
      )?.config,
    ).toMatchObject({
      kind: "maven",
      cwd: member,
      args: [
        "test",
        "-Dtest=demo.AppTest#starts",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ],
    });
    expect(produceContext({ ...main, path: `${ROOT}/src/main/java/demo/App.java` }, OPTIMISTIC)?.config).toMatchObject({
      kind: "spring-boot",
      module: "",
    });
  });

  it("shows nothing when no producer matches or for several paths", () => {
    expect(contextMenuItems("editor", { paths: [`${ROOT}/README.md`], text: "# hi", line: 0 })).toEqual([]);
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/a.js`, `${ROOT}/b.js`], dirs: [false, false] })).toEqual(
      [],
    );
    useProject.setState({ project: null });
    expect(contextMenuItems("editor", { paths: [`${SCRATCHES}/hi.ts`], text: "", line: 0 })).toEqual([]);
  });
});

describe("menuGroupItems", () => {
  it("collects contributed groups in order, each followed by a separator", () => {
    const off = [
      registerMenuGroup({ id: "b", menus: ["editor"], order: 2, items: () => [{ label: "B" }] }),
      registerMenuGroup({ id: "a", menus: ["editor", "editorTab"], order: 1, items: () => [{ label: "A" }] }),
      registerMenuGroup({ id: "empty", menus: ["editor"], items: () => [] }),
      registerMenuGroup({
        id: "broken",
        menus: ["editor"],
        items: () => {
          throw new Error("x");
        },
      }),
    ];
    const prev = console.error;
    console.error = () => {};
    try {
      expect(menuGroupItems("editor", { paths: ["/a"] })).toEqual([
        { label: "A" },
        { kind: "separator" },
        { label: "B" },
        { kind: "separator" },
      ]);
      expect(menuGroupItems("editorTab", { paths: ["/a"] })).toEqual([{ label: "A" }, { kind: "separator" }]);
      expect(menuGroupItems("projectView", { paths: ["/a"] })).toEqual([]);
    } finally {
      console.error = prev;
      off.forEach((d) => d());
    }
    expect(menuGroupItems("editor", { paths: ["/a"] })).toEqual([]);
  });
});

describe("debug entry", () => {
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [], loaded: true });
  });
  afterEach(() => useProject.setState({ project: null }));

  it("is left out when nothing can debug the file", () => {
    const sh = contextMenuItems("projectView", { paths: [`${SCRATCHES}/a.sh`], dirs: [false] });
    expect(labels(sh)).toEqual(["run.runContext|Run 'a.sh'|run", "run.modifyContext|Modify Run Configuration…|edit"]);
    const rs = contextMenuItems("editor", { paths: [`${SCRATCHES}/a.rs`], text: "fn main() {}", line: 0 });
    expect(labels(rs)[1]).toBe("run.debugContext|Debug 'a.rs'|debug");
  });
});

describe("run gutter popup", () => {
  const unit: RunConfig = { ...npmTest, id: "npm:test:unit", name: "npm run test:unit", args: ["run", "test:unit"] };
  const text = "describe('math', () => {\n  it('adds', () => {\n  });\n});\n";
  const adds: RunTarget = { line: 1, kind: "test", name: "math > adds", path: ["math", "adds"] };
  const itemLabels = (items: MenuItem[]): string[] =>
    items.map((i) =>
      i.kind === "separator" ? "---" : "label" in i ? `${i.label}${"submenu" in i && i.submenu ? " ▸" : ""}` : "",
    );

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [npmTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
    clearTestStates();
  });

  it("ends with Modify Run Configuration… after the executors", () => {
    const items = targetMenuItems(adds, `${ROOT}/src/m.test.ts`, text);
    expect(itemLabels(items)).toEqual(["Run 'math > adds'", "Debug 'math > adds'", "---", "Modify Run Configuration…"]);
  });

  it("lists each matching test configuration when several match", () => {
    useRun.setState({ configs: [npmTest, unit] });
    const items = targetMenuItems(adds, `${ROOT}/src/m.test.ts`, text);
    expect(itemLabels(items).slice(0, 2)).toEqual(["Run 'math > adds' ▸", "Debug 'math > adds' ▸"]);
    const run = items[0] as Extract<MenuItem, { submenu?: MenuItem[] }>;
    expect(run.submenu!.map((i) => ("shortcut" in i ? i.shortcut : null))).toEqual(["test", "npm run test:unit"]);
    // ⌃⇧R's chooser lists the same, under a header.
    expect(
      choiceItems(
        produceContextChoices(
          { path: `${ROOT}/src/m.test.ts`, root: ROOT, configs: [npmTest, unit], content: text, line: 1 },
          OPTIMISTIC,
        ),
        false,
      )[0],
    ).toEqual({
      kind: "header",
      label: "Choose configuration to run",
    });
  });

  const detected: RunConfig = {
    ...npmTest,
    kind: "pytest",
    id: "pytest",
    name: "pytest",
    command: "python",
    args: ["-m", "pytest"],
    debugAdapter: "debugpy",
  };
  const path = `${ROOT}/tests/test_example.py`;
  const content = "class TestExample:\n    def test_selected(self): pass\n    def test_other(self): pass";
  const method: RunTarget = { line: 1, kind: "test", name: "test_selected", path: ["TestExample", "test_selected"] };

  it("runs a pytest method directly from the gutter and Run Context with multiple pytest configurations", async () => {
    const saved = { ...detected, id: "suite", name: "Suite", detected: false, args: ["-m", "pytest", "tests", "-v"] };
    const node = "tests/test_example.py::TestExample::test_selected";
    const start = vi.spyOn(store, "startRun").mockResolvedValue(null);
    const adopt = vi.spyOn(store, "adoptTemporary").mockImplementation((c) => c);
    try {
      useRun.setState({ configs: [detected, saved], selectedId: saved.id });
      const [run, debug] = targetMenuItems(method, path, content);
      expect(run).not.toHaveProperty("submenu");
      expect(debug).toHaveProperty("submenu");
      if (!run || !("run" in run) || !run.run) throw new Error("Missing Run action");
      run.run();
      const expected = expect.objectContaining({ args: ["-m", "pytest", "-v", node] });
      expect(start).toHaveBeenNthCalledWith(1, expected);
      useRun.setState({ selectedId: adopt.mock.calls[0]![0].id });
      await runContextAction(false, { path, content, line: 1 });
      expect(start).toHaveBeenNthCalledWith(2, expected);
      useRun.setState({ selectedId: "unrelated" });
      await runContextAction(false, { path, content, line: 1 });
      expect(start).toHaveBeenNthCalledWith(3, expect.objectContaining({ args: ["-m", "pytest", node] }));
      expect(saved.args).toEqual(["-m", "pytest", "tests", "-v"]);
    } finally {
      start.mockRestore();
      adopt.mockRestore();
      useRun.setState({ selectedId: null });
    }
  });

  it("keeps the Run submenu for pytest and Django on the same method", () => {
    const django = { ...detected, id: "django:test", name: "Django", kind: "django-test", args: ["manage.py", "test"] };
    useRun.setState({ configs: [detected, django] });
    const testCase =
      "from django.test import TestCase\nclass TestExample(TestCase):\n    def test_selected(self): pass";
    expect(targetMenuItems({ ...method, line: 2 }, path, testCase)[0]).toHaveProperty("submenu");
  });

  it("icons follow the last test result", () => {
    const path = `${ROOT}/src/m.test.ts`;
    expect(markerIcon("test", gutterTestState(adds, path))).toBe("gutter-run");
    const r = new TestResults();
    r.apply([{ type: "result", path: ["src/m.test.ts", "math", "adds"], status: "failed" }]);
    recordTestStates(r);
    expect(markerIcon("test", gutterTestState(adds, path))).toBe("gutter-run-failed");
    expect(markerIcon("suite", gutterTestState({ ...adds, kind: "suite", name: "math", path: ["math"] }, path))).toBe(
      "gutter-run-failed",
    );
    // `main` targets never show results.
    expect(gutterTestState({ line: 0, kind: "main", name: "main", path: [] }, path)).toBeNull();
  });

  it("icons of Kotlin tests whose names differ in parentheses follow their own results", () => {
    const path = `${ROOT}/src/test/kotlin/ParserTest.kt`;
    const test = (name: string): RunTarget => ({ line: 1, kind: "test", name, path: ["ParserTest", name] });
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["com.acme.ParserTest", "parse (valid input)"], status: "passed" },
      { type: "result", path: ["com.acme.ParserTest", "parse (empty input)"], status: "failed" },
    ]);
    recordTestStates(r);
    expect(markerIcon("test", gutterTestState(test("parse (valid input)"), path))).toBe("gutter-run-passed");
    expect(markerIcon("test", gutterTestState(test("parse (empty input)"), path))).toBe("gutter-run-failed");
  });
});

describe("Debug entry", () => {
  const config = (c: Partial<RunConfig>) =>
    ({ id: "c", name: "c", command: "", args: [], cwd: "", env: {}, ...c }) as RunConfig;
  const MAIN_ZIG = [
    'const std = @import("std");',
    "pub fn main() !void {",
    '    std.debug.print("hi\\n", .{});',
    "}",
  ].join("\n");
  const CALC_ZIG = [
    'const std = @import("std");',
    'test "adds two numbers" {',
    "    try std.testing.expect(true);",
    "}",
  ].join("\n");
  const zigEnv: ToolEnv = {
    tool: (n) => (n === "zig" ? { path: "/bin/zig", version: "0.17.1" } : null),
    compileDir: "/tmp/openidea-run",
  };
  const cppEnv: ToolEnv = {
    tool: (n) => (n === "g++" ? { path: "/bin/g++", version: "15.2.0" } : null),
    compileDir: "/tmp/openidea-run",
  };

  it("is offered for Maven and Gradle tests, which run with a JDWP agent", () => {
    const mavenTest = config({ kind: "maven", command: "mvn", args: ["test", "-Dtest=A#b"], isTest: true });
    expect(canDebugProduced({ name: "A.b", scope: "element", config: mavenTest })).toBe(true);
    const gradleTest = config({
      kind: "gradle",
      command: "./gradlew",
      args: [":app:test", "--tests", "A.b"],
      isTest: true,
    });
    expect(canDebugProduced({ name: "A.b", scope: "element", config: gradleTest })).toBe(true);
    expect(
      canDebugProduced({ name: "lint", scope: "file", config: config({ kind: "npm", args: ["run", "lint"] }) }),
    ).toBe(false);
  });

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [], loaded: true });
    mocks.tauri.value = true;
    mocks.toolEnv.value = () => zigEnv;
    // Bindings' `typedError` wraps the raw invoke result: `fs_read_text` resolves to its text.
    setInvokeRoute((cmd) =>
      cmd === "fs_read_text" ? Promise.resolve(mocks.read.value) : Promise.reject(new Error("not stubbed")),
    );
  });
  afterEach(() => {
    mocks.tauri.value = false;
    mocks.read.value = null;
    mocks.toolEnv.value = null;
    setInvokeRoute(null);
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("re-debug of a saved zig file config rebuilds the build-then-debug plan", async () => {
    mocks.read.value = MAIN_ZIG;
    const saved = config({
      id: "context:file:src/main.zig",
      kind: "zig",
      command: "zig",
      args: ["run", "src/main.zig"],
      cwd: null,
    });
    const plan = await compiledDebugPlan(saved);
    expect(plan?.debug).toBeTruthy();
    expect(plan!.debug!.build.command).toMatch(
      /zig build-exe src\/main\.zig -femit-bin=\/tmp\/openidea-run\/main-\w+$/,
    );
    expect(plan!.debug!.config).toMatchObject({
      kind: "native",
      debugAdapter: "codelldb",
      params: { language: "zig" },
    });
  });

  it("re-debug of a saved zig test config re-targets its test", async () => {
    mocks.read.value = CALC_ZIG;
    const saved = config({
      id: "context:file:src/calc.zig#adds two numbers",
      kind: "zig",
      command: "zig",
      args: ["test", "src/calc.zig", "--test-filter", "adds two numbers"],
      cwd: null,
    });
    const plan = await compiledDebugPlan(saved);
    expect(plan?.debug).toBeTruthy();
    expect(plan!.debug!.build.command).toMatch(
      /zig test src\/calc\.zig --test-filter 'adds two numbers' --test-no-exec/,
    );
    expect(plan!.debug!.config.args).toEqual([]);
  });

  it("debug of an edited cc command builds and starts what the user wrote", async () => {
    mocks.toolEnv.value = () => cppEnv;
    mocks.read.value = "int main() { return 0; }\n";
    const saved = config({
      id: "context:file:src/main.cpp",
      kind: "cc",
      command: "mkdir -p /tmp/build && g++ -std=c++20 -g src/main.cpp extra.cpp -o /tmp/build/run && ./run",
      args: [],
      cwd: null,
      debugAdapter: "lldb-dap",
    });
    const plan = await compiledDebugPlan(saved);
    expect(plan?.debug).toBeTruthy();
    expect(plan!.debug!.build.command).toBe(
      "mkdir -p /tmp/build && g++ -std=c++20 -g src/main.cpp extra.cpp -o /tmp/build/run",
    );
    expect(plan!.debug!.config).toMatchObject({ kind: "native", command: "./run", args: [] });
  });

  it("debug of an edited cc command on Windows keeps the custom build and target", async () => {
    mocks.read.value = "int main() { return 0; }\n";
    mocks.toolEnv.value = () => ({ ...cppEnv, windows: true });
    const saved = config({
      id: "context:file:main.cpp",
      kind: "cc",
      command: "g++ -std=c++20 -g -Wall -Wextra *.cpp -o run.exe && .\\run.exe",
      args: [],
      cwd: null,
      debugAdapter: "lldb-dap",
    });
    const plan = await compiledDebugPlan(saved);
    expect(plan?.debug).toBeTruthy();
    expect(plan!.debug!.build.command).toBe("g++ -std=c++20 -g -Wall -Wextra *.cpp -o run.exe");
    expect(plan!.debug!.config).toMatchObject({ kind: "native", command: ".\\run.exe", args: [] });
  });

  it("passes the edited run step's arguments to the debugged binary", async () => {
    mocks.toolEnv.value = () => cppEnv;
    mocks.read.value = "int main() { return 0; }\n";
    const command = "g++ -g src/main.cpp -o 'my app' && './my app' --in 'a b.txt' 3";
    const plan = await compiledDebugPlan(config({ id: "context:file:src/main.cpp", kind: "cc", command, args: [] }));
    expect(plan!.debug!.config).toMatchObject({ command: "./my app", args: ["--in", "a b.txt", "3"] });
  });

  it.each(["run.exe", "run", ".\\run"])("starts the built binary cmd finds as %s", async (step) => {
    mocks.toolEnv.value = () => ({ ...cppEnv, windows: true });
    mocks.read.value = "int main() { return 0; }\n";
    const command = `g++ -g *.cpp -o run.exe && ${step}`;
    const plan = await compiledDebugPlan(config({ id: "context:file:main.cpp", kind: "cc", command, args: [] }));
    expect(plan!.debug!.config.command).toBe(".\\run.exe");
  });

  it.each([
    "g++ -g src/main.cpp -o app && ./app | tee log",
    "g++ -g src/main.cpp -o app && ./app; echo done",
    "g++ -g src/main.cpp -o app && DEBUG=1 ./app",
    "g++ -g src/main.cpp -o app && ./app $HOME",
    "g++ -g src/main.cpp -o app && echo built",
    "cd src && g++ -g main.cpp -o app && ./app",
  ])("an edited command that does more than start the binary keeps the generated plan: %s", async (command) => {
    mocks.toolEnv.value = () => cppEnv;
    mocks.read.value = "int main() { return 0; }\n";
    const plan = await compiledDebugPlan(config({ id: "context:file:src/main.cpp", kind: "cc", command, args: [] }));
    expect(plan!.debug!.build.command).toMatch(/^mkdir -p \/tmp\/openidea-run && \/bin\/g\+\+ -g -std=c\+\+17/);
  });

  it("leaves other configurations alone", async () => {
    expect(await compiledDebugPlan(config({ id: "c", kind: "shell", command: "make" }))).toBeNull();
    expect(
      await compiledDebugPlan(config({ id: "user:x", kind: "zig", command: "zig", args: ["run", "x.zig"], cwd: null })),
    ).toBeNull();
  });
});

describe("Go tests in the project view", () => {
  const goTest: RunConfig = {
    ...npmTest,
    id: "go:test",
    name: "go test ./...",
    kind: "go",
    command: "go",
    args: ["test", "./..."],
    debugAdapter: "delve",
  };
  const view = (path: string, dir: boolean) =>
    labels(contextMenuItems("projectView", { paths: [path], dirs: [dir] })).filter((l) => !l.startsWith("run.modify"));

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [goTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("a package directory and the module root: Run / Debug 'go test <package>/...'", () => {
    expect(view(`${ROOT}/cart`, true)).toEqual([
      "run.runContext|Run 'go test cart/...'|run",
      "run.debugContext|Debug 'go test cart/...'|debug",
    ]);
    expect(view(ROOT, true)[0]).toBe("run.runContext|Run 'go test ./...'|run");
    expect(view(`${ROOT}/cart/testdata`, true)).toEqual([]);
  });
});

describe("Run with Fuzzing", () => {
  const goTest: RunConfig = {
    ...npmTest,
    id: "go:test",
    name: "go test ./...",
    kind: "go",
    command: "go",
    args: ["test", "./..."],
    debugAdapter: "delve",
  };
  const text = "package parse\nfunc TestParse(t *testing.T) {}\nfunc FuzzParse(f *testing.F) {\n}\n";
  const path = `${ROOT}/parse/parse_test.go`;
  const target = (line: number, name: string): RunTarget => ({ line, kind: "test", name, path: [name] });
  const itemLabels = (items: MenuItem[]) => items.map((i) => ("label" in i ? (i.label ?? "") : "---"));

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [goTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("the gutter offers it on a Fuzz function, after Run and Debug", () => {
    expect(itemLabels(targetMenuItems(target(2, "FuzzParse"), path, text))).toEqual([
      "Run 'FuzzParse in parse'",
      "Debug 'FuzzParse in parse'",
      "Run 'FuzzParse in parse' with Fuzzing",
      "---",
      "Modify Run Configuration…",
    ]);
    expect(itemLabels(targetMenuItems(target(1, "TestParse"), path, text)).some((l) => /Fuzzing/.test(l))).toBe(false);
  });

  it("the editor menu offers it under More Run/Debug at a Fuzz function only", () => {
    const at = (line: number) => labels(contextMenuItems("editor", { paths: [path], text, line }));
    expect(at(2)).toContain("Run 'FuzzParse in parse' with Fuzzing");
    expect(at(1).some((l) => /Fuzzing/.test(l))).toBe(false);
    expect(
      labels(contextMenuItems("projectView", { paths: [path], dirs: [false] })).some((l) => /Fuzzing/.test(l)),
    ).toBe(false);
  });
});

describe("run points for an agent", () => {
  const mvnTest: RunConfig = {
    ...npmTest,
    id: "maven:test",
    name: "mvn test",
    kind: "maven",
    command: "mvn",
    args: ["test"],
  };
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [mvnTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("lists a Java test class and its methods, and finds the one at a line", async () => {
    const path = `${ROOT}/src/test/java/acme/CartTest.java`;
    const text = [
      "package acme;",
      "import org.junit.jupiter.api.Test;",
      "class CartTest {",
      "  @Test",
      "  void adds() {",
      "    // body",
      "  }",
      "}",
    ].join("\n");
    const all = await runPoints(path, text, null);
    expect(all.map((p) => [p.line, p.elementText])).toEqual([
      [3, "CartTest"],
      [5, "CartTest.adds"],
    ]);
    const [method] = await runPoints(path, text, 6);
    expect(method!.config).toEqual(all[1]!.config);
  });

  it("lists a JUnit test class and its methods when its Maven test configuration is hidden", async () => {
    // No `maven:test` in configs (suppressed-ids): the run points come from the build model.
    useRun.setState({ configs: [], loaded: true });
    useBuildModel.setState({
      model: { maven: { projects: [{ dir: "", command: "mvn" }], profiles: [] }, gradle: [], sbt: [] },
    } as never);
    try {
      const path = `${ROOT}/src/test/java/acme/CartTest.java`;
      const text = [
        "package acme;",
        "import org.junit.jupiter.api.Test;",
        "class CartTest {",
        "  @Test",
        "  void adds() {",
        "    // body",
        "  }",
        "}",
      ].join("\n");
      const all = await runPoints(path, text, null);
      expect(all.map((p) => [p.line, p.elementText])).toEqual([
        [3, "CartTest"],
        [5, "CartTest.adds"],
      ]);
      expect(all[1]!.config).toMatchObject({
        kind: "application",
        args: ["-ea", "-cp", "${testClasspath}", "ai.openidea.junit.Runner", "acme.CartTest#adds"],
      });
    } finally {
      useBuildModel.setState({ model: null });
    }
  });

  it("lists the main method of a Java class", async () => {
    const text = "package acme;\npublic class App {\n  public static void main(String[] args) {}\n}\n";
    const [main] = await runPoints(`${ROOT}/src/main/java/acme/App.java`, text, null);
    expect(main!.config).toMatchObject({ kind: "application", args: ["-cp", "${classpath}", "acme.App"] });
  });
});

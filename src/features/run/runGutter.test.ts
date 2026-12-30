import declaredExample from "../../../fixtures/rust-cargo-targets/examples/aa/bb.rs?raw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { emitLocalIdeEvent, type CargoTarget, type RunConfig } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { cargoTargetsForFile, invalidateCargoTargets, loadCargoTargets, watchCargoTargets } from "./cargoTargets";
import { activate } from "./index";
import { unresolvedCandidates } from "./inheritedMain";
import { gutterTestState, runGutter, targetMenuItems } from "./runGutter";
import { useRun } from "./store";
import { MAX_SCAN, detectRunTargets, zigTargets } from "./targets";
import { phpunitParser, rubyParser, zigParser, jsParser, type TestOutputParser } from "./testing";
import { TestResults } from "./testing/results";
import { clearTestStates, recordTestStates, testState } from "./testing/states";

const { isTauri, runCargoTargets, cancelRequest } = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  runCargoTargets: vi.fn(),
  cancelRequest: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const ipc = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    isTauri,
    commands: {
      ...ipc.commands,
      runCargoTargets,
      cancelRequest,
      runConfigs: async () => ({ status: "ok", data: [] }),
    },
  };
});

vi.mock("./inheritedMain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inheritedMain")>();
  return { ...actual, unresolvedCandidates: vi.fn(() => []) };
});

vi.mock("./testing/states", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./testing/states")>();
  return { ...actual, testState: vi.fn(actual.testState) };
});

const ROOT = "/work/app";

describe("runGutter", () => {
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [] });
    vi.mocked(unresolvedCandidates).mockClear();
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [] });
    invalidateCargoTargets();
    isTauri.mockReturnValue(false);
    runCargoTargets.mockReset();
    cancelRequest.mockClear();
  });

  it("rescans when the run configurations load after the editor opened", async () => {
    const path = `${ROOT}/src/bin/tool/main.rs`;
    const view = new EditorView({
      doc: "fn main() {}\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "rust", uiMode: null, readOnly: false })],
    });
    const run = () => view.dom.querySelector('[role="button"][aria-label^="Run"]');
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(run()).toBeNull();
      const tool: RunConfig = {
        id: "cargo:run:tool",
        name: "cargo run tool",
        kind: "cargo",
        command: "cargo",
        args: ["run", "--bin", "tool"],
        cwd: null,
        env: {},
        detected: true,
        isTest: false,
        debugAdapter: "codelldb",
      };
      useRun.setState({ configs: [tool] });
      await expect.poll(run).not.toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("drops the icon of an Android device test once the build model is loaded", async () => {
    const gradle: RunConfig = {
      id: "gradle:test",
      name: "gradle test",
      kind: "gradle",
      command: "gradle",
      args: ["test"],
      cwd: null,
      env: {},
      detected: true,
      isTest: true,
      debugAdapter: null,
    };
    useRun.setState({ configs: [gradle] });
    const view = new EditorView({
      doc: "class DeviceTest {\n    @Test\n    fun opens() {}\n}\n",
      parent: document.body,
      extensions: [
        iconAreaExtension,
        runGutter({
          doc: 1,
          path: `${ROOT}/app/src/androidTest/kotlin/DeviceTest.kt`,
          language: "kotlin",
          uiMode: null,
          readOnly: false,
        }),
      ],
    });
    const run = () => view.dom.querySelector('[role="button"][aria-label^="Run"]');
    const model = (android: boolean) => ({
      maven: null,
      sbt: [],
      gradle: [{ dir: "", projects: [{ path: ":app", dir: "app", android, testTasks: [] }] }],
    });
    try {
      await expect.poll(run).not.toBeNull();
      useBuildModel.setState({ model: model(true) as never });
      await expect.poll(run).toBeNull();
      useBuildModel.setState({ model: model(false) as never });
      await expect.poll(run).not.toBeNull();
    } finally {
      useBuildModel.setState({ model: null });
      view.destroy();
    }
  });

  it("refreshes the declared example's marker when Cargo metadata is loaded and invalidated", async () => {
    isTauri.mockReturnValue(true);
    runCargoTargets.mockResolvedValueOnce({
      status: "ok",
      data: {
        targets: [{ kind: "example", name: "bb", packageName: "cargo-targets", manifestPath: `${ROOT}/Cargo.toml` }],
        complete: true,
      },
    });
    const path = `${ROOT}/examples/aa/bb.rs`;
    const view = new EditorView({
      doc: declaredExample,
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "rust", uiMode: null, readOnly: false })],
    });
    const marker = () => view.dom.querySelector('[role="button"][aria-label^="Run"]');
    try {
      await expect.poll(marker).not.toBeNull();
      expect(runCargoTargets).toHaveBeenCalledWith(path, expect.any(Number));
      runCargoTargets.mockResolvedValueOnce({ status: "ok", data: { targets: [], complete: true } });
      invalidateCargoTargets();
      await expect.poll(marker).toBeNull();
    } finally {
      view.destroy();
    }
  });
  it("cancels stale metadata requests when project roots change or the last view closes", async () => {
    const stopFeature = activate();
    isTauri.mockReturnValue(true);
    const path = `${ROOT}/examples/aa/bb.rs`;
    const stale = deferred<unknown>();
    const replacement = deferred<unknown>();
    runCargoTargets.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise);
    const stop = watchCargoTargets(path, vi.fn());
    const stopSplitView = watchCargoTargets(path, vi.fn());
    try {
      await expect.poll(() => runCargoTargets.mock.calls.length).toBe(1);
      const staleDone = loadCargoTargets(path);
      stopSplitView();
      expect(cancelRequest).not.toHaveBeenCalled();

      emitLocalIdeEvent({ type: "projectRootsChanged", root: ROOT });
      await expect.poll(() => runCargoTargets.mock.calls.length).toBe(2);
      expect(cancelRequest).toHaveBeenNthCalledWith(1, runCargoTargets.mock.calls[0]![1]);
      stale.resolve({ status: "ok", data: { targets: [], complete: true } });
      await staleDone;
      expect(cargoTargetsForFile(path)).toBeUndefined();

      const replacementDone = loadCargoTargets(path);
      stop();
      expect(cancelRequest).toHaveBeenNthCalledWith(2, runCargoTargets.mock.calls[1]![1]);
      replacement.resolve({ status: "ok", data: null });
      await replacementDone;
    } finally {
      stopSplitView();
      stop();
      stopFeature();
    }
  });

  it("refreshes an open Rust file's targets when another project root is attached or detached", async () => {
    const stopFeature = activate();
    isTauri.mockReturnValue(true);
    const path = `${ROOT}/src/main.rs`;
    const bin: CargoTarget = { kind: "bin", name: "app", packageName: "app", manifestPath: `${ROOT}/Cargo.toml` };
    const example: CargoTarget = {
      kind: "example",
      name: "shared",
      packageName: "linked",
      manifestPath: "/work/linked/Cargo.toml",
    };
    runCargoTargets
      .mockResolvedValueOnce({ status: "ok", data: { targets: [bin], complete: true } })
      .mockResolvedValueOnce({ status: "ok", data: { targets: [bin, example], complete: true } })
      .mockResolvedValueOnce({ status: "ok", data: { targets: [bin], complete: true } });
    const stopView = watchCargoTargets(path, vi.fn());
    try {
      await loadCargoTargets(path);
      expect(cargoTargetsForFile(path)).toEqual([bin]);

      emitLocalIdeEvent({ type: "projectRootsChanged", root: ROOT });
      await expect.poll(() => cargoTargetsForFile(path)).toEqual([bin, example]);

      emitLocalIdeEvent({ type: "projectRootsChanged", root: ROOT });
      await expect.poll(() => cargoTargetsForFile(path)).toEqual([bin]);
      expect(runCargoTargets).toHaveBeenCalledTimes(3);
    } finally {
      stopView();
      stopFeature();
    }
  });

  it("retries unavailable and partial Cargo metadata", async () => {
    isTauri.mockReturnValue(true);
    const path = `${ROOT}/examples/aa/bb.rs`;
    const target = { kind: "example", name: "bb", packageName: "cargo-targets", manifestPath: `${ROOT}/Cargo.toml` };
    runCargoTargets
      .mockRejectedValueOnce(new Error("request failed"))
      .mockResolvedValueOnce({ status: "ok", data: null })
      .mockResolvedValueOnce({ status: "ok", data: { targets: [target], complete: false } })
      .mockResolvedValueOnce({ status: "ok", data: { targets: [], complete: true } });
    await loadCargoTargets(path);
    await loadCargoTargets(path);
    expect(cargoTargetsForFile(path)).toBeUndefined();
    await loadCargoTargets(path);
    expect(cargoTargetsForFile(path)).toEqual([target]);
    await loadCargoTargets(path);
    await loadCargoTargets(path);
    expect(cargoTargetsForFile(path)).toEqual([]);
    expect(runCargoTargets).toHaveBeenCalledTimes(4);
  });

  it("titles a benchmark as one, without Debug, once only its attribute changed", async () => {
    isTauri.mockReturnValue(true);
    const target: CargoTarget = {
      kind: "bench",
      name: "parse",
      packageName: "app",
      manifestPath: `${ROOT}/Cargo.toml`,
    };
    runCargoTargets.mockResolvedValue({ status: "ok", data: { targets: [target], complete: true } });
    const path = `${ROOT}/benches/parse.rs`;
    const view = new EditorView({
      doc: "#[test]\nfn sum() {}\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "rust", uiMode: null, readOnly: false })],
    });
    const title = () => view.dom.querySelector('[role="button"][aria-label^="Run"]')?.getAttribute("aria-label");
    try {
      await expect.poll(title).toBe("Run test 'sum'");
      view.dispatch({ changes: { from: 2, to: 6, insert: "bench" } });
      await expect.poll(title).toBe("Run benchmark 'sum'");
      const content = view.state.doc.toString();
      const items = targetMenuItems({ line: 1, kind: "test", name: "sum", path: ["sum"], bench: true }, path, content);
      const labels = items.flatMap((item) => ("label" in item ? [String(item.label)] : []));
      expect(labels.filter((label) => /^(Run|Debug) /.test(label))).toEqual(["Run 'sum'"]);
    } finally {
      view.destroy();
    }
  });

  it("matches the results of a C++ test by its new macro when only that changed", async () => {
    const path = `${ROOT}/test/unit_test.cpp`;
    const exe: RunConfig = {
      id: "cmake:unit",
      name: "unit",
      kind: "cmake-application",
      command: `${ROOT}/build/unit`,
      args: [],
      cwd: null,
      env: {},
      detected: true,
      isTest: true,
      debugAdapter: null,
      testRunner: "gtest",
      params: { cmakeSources: "test/unit_test.cpp" },
    };
    useRun.setState({ configs: [exe] });
    const view = new EditorView({
      doc: "TEST_F(Param, Even) {}\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "cpp", uiMode: null, readOnly: false })],
    });
    const icon = () => view.dom.querySelector('[role="button"][aria-label^="Run"] svg')?.getAttribute("data-icon");
    try {
      await expect.poll(icon).toBe("gutter-run");
      const results = new TestResults();
      results.apply([{ type: "result", path: ["Nums/Param", "Even/0"], status: "passed" }]);
      recordTestStates(results);
      expect(icon()).toBe("gutter-run");
      view.dispatch({ changes: { from: 0, to: "TEST_F".length, insert: "TEST_P" } });
      await expect.poll(icon).toBe("gutter-run-passed");
    } finally {
      view.destroy();
      clearTestStates();
    }
  });

  it("runs a Rails test by its new description when only its spaces change", async () => {
    const path = `${ROOT}/test/page_test.rb`;
    const view = new EditorView({
      doc: 'class PageTest < ActiveSupport::TestCase\n  test "a_b" do\n  end\nend\n',
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "ruby", uiMode: null, readOnly: false })],
    });
    const icons = () =>
      [...view.dom.querySelectorAll('[role="button"][aria-label^="Run"] svg')].map((i) => i.getAttribute("data-icon"));
    try {
      await expect.poll(icons).toEqual(["gutter-run-all", "gutter-run"]);
      const results = new TestResults();
      results.apply([{ type: "result", path: ["PageTest", "test_0001_a b"], status: "passed" }]);
      recordTestStates(results);
      expect(icons()).toEqual(["gutter-run-passed", "gutter-run"]);
      const at = view.state.doc.toString().indexOf("a_b");
      view.dispatch({ changes: { from: at, to: at + 3, insert: "a b" } });
      await expect.poll(icons).toEqual(["gutter-run-passed", "gutter-run-passed"]);
    } finally {
      view.destroy();
      clearTestStates();
    }
  });

  it("skips detecting targets in a Python document larger than MAX_SCAN", async () => {
    const path = `${ROOT}/big.py`;
    const doc = `def test_big():\n    pass\n${"x = 1; ".repeat(Math.ceil((MAX_SCAN + 1) / 7))}\n`;
    expect(doc.length).toBeGreaterThan(MAX_SCAN);
    const view = new EditorView({
      doc,
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "python", uiMode: null, readOnly: false })],
    });
    const icons = () => view.dom.querySelectorAll('[role="button"][aria-label^="Run"]');
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(icons().length).toBe(0);
    } finally {
      view.destroy();
    }
  });

  it("still detects tests in a normal-sized Python document", async () => {
    const path = `${ROOT}/test_math.py`;
    const view = new EditorView({
      doc: "def test_adds():\n    assert 1 + 1 == 2\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "python", uiMode: null, readOnly: false })],
    });
    const label = () => view.dom.querySelector('[role="button"][aria-label^="Run"]')?.getAttribute("aria-label");
    try {
      await expect.poll(label).toBe("Run test 'test_adds'");
    } finally {
      view.destroy();
    }
  });

  it("keeps the gutter markers cached across edits that leave every target on its line", async () => {
    const path = `${ROOT}/test_math.py`;
    const doc = "def test_adds():\n    assert 1 + 1 == 2\n\ndef test_subs():\n    assert 2 - 1 == 1\n";
    const view = new EditorView({
      doc,
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "python", uiMode: null, readOnly: false })],
    });
    const icons = () =>
      [...view.dom.querySelectorAll('[role="button"][aria-label^="Run"] svg')].map((i) => i.getAttribute("data-icon"));
    try {
      await expect.poll(icons).toEqual(["gutter-run", "gutter-run"]);
      const results = new TestResults();
      results.apply([
        { type: "result", path: ["test_math.py", "test_adds"], status: "passed" },
        { type: "result", path: ["test_math.py", "test_subs"], status: "failed" },
      ]);
      recordTestStates(results);
      await expect.poll(icons).toEqual(["gutter-run-passed", "gutter-run-failed"]);
      vi.mocked(testState).mockClear();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "    pass" } });
      expect(vi.mocked(testState)).not.toHaveBeenCalled();
      expect(icons()).toEqual(["gutter-run-passed", "gutter-run-failed"]);
      view.dispatch({ changes: { from: 0, insert: "\n" } });
      expect(vi.mocked(testState)).toHaveBeenCalled();
      await expect.poll(icons).toEqual(["gutter-run-passed", "gutter-run-failed"]);
    } finally {
      view.destroy();
      clearTestStates();
    }
  });

  it("does not resolve inherited Java mains when editing a non-Java file", async () => {
    const path = `${ROOT}/test_math.py`;
    const view = new EditorView({
      doc: "def test_adds():\n    pass\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "python", uiMode: null, readOnly: false })],
    });
    const labels = () =>
      [...view.dom.querySelectorAll('[role="button"][aria-label^="Run"]')].map((m) => m.getAttribute("aria-label"));
    try {
      await expect.poll(labels).toEqual(["Run test 'test_adds'"]);
      expect(vi.mocked(unresolvedCandidates)).not.toHaveBeenCalled();
      const at = view.state.doc.length;
      view.dispatch({ changes: { from: at, insert: "def test_more():\n    pass\n" } });
      await expect.poll(labels).toEqual(["Run test 'test_adds'", "Run test 'test_more'"]);
      expect(vi.mocked(unresolvedCandidates)).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });
});

describe("run icons of tests named by text", () => {
  afterEach(() => clearTestStates());

  /** The icon state of every test in `source`, after a run that printed `output`. */
  function icons(file: string, source: string[], parser: TestOutputParser, output: string[]) {
    const results = new TestResults();
    for (const line of output) results.apply(parser.feed(line));
    results.finish(1);
    recordTestStates(results);
    const targets = file.endsWith(".zig") ? zigTargets(source.join("\n")) : detectRunTargets(source.join("\n"), file);
    return Object.fromEntries(targets.map((t) => [t.path.at(-1), gutterTestState(t, `${ROOT}/${file}`)]));
  }

  it("shows a Vitest failure on the failed test only", () => {
    const source = [
      "describe('parser (v2)', () => {",
      "  test('parse (a)', () => {});",
      "  test('parse (b)', () => {});",
      "  test('reads config.json', () => {});",
      "  test('json', () => {});",
      "  test.each([1, 2])('adds (%i)', () => {});",
      "});",
    ];
    const output = [
      " × a.test.ts > parser (v2) > parse (a) 4ms",
      " ✓ a.test.ts > parser (v2) > parse (b) 0ms",
      " × a.test.ts > parser (v2) > reads config.json 0ms",
      " ✓ a.test.ts > parser (v2) > json 0ms",
      " ✓ a.test.ts > parser (v2) > adds (1) 0ms",
      " × a.test.ts > parser (v2) > adds (2) 1ms",
    ];
    expect(icons("a.test.ts", source, jsParser(), output)).toEqual({
      "parser (v2)": "failed",
      "parse (a)": "failed",
      "parse (b)": "passed",
      "reads config.json": "failed",
      json: "passed",
      "adds (%i)": "failed",
    });
  });

  it("shows a Minitest failure on the failed test only", () => {
    const source = [
      "class ParserTest < ActiveSupport::TestCase",
      '  test "parse (a)" do',
      "  end",
      '  test "parse (b)" do',
      "  end",
      "  [1, 2].each do |i|",
      '    test "adds (#{i})" do',
      "    end",
      "  end",
      "end",
    ];
    const output = [
      "ParserTest#test_parse_(b) = 0.00 s = .",
      "ParserTest#test_adds_(1) = 0.00 s = .",
      "ParserTest#test_adds_(2) = 0.00 s = F",
      "ParserTest#test_parse_(a) = 0.00 s = F",
    ];
    expect(icons("test/parser_test.rb", source, rubyParser(), output)).toEqual({
      ParserTest: "failed",
      "test_parse_(a)": "failed",
      "test_parse_(b)": "passed",
      "test_adds_(#{i})": "failed",
    });
  });

  it("shows a Pest failure on the failed test only", () => {
    const test = (name: string, failed: boolean) => [
      `##teamcity[testStarted name='${name}' locationHint='pest_qn://tests/ParserTest.php::${name}']`,
      ...(failed ? [`##teamcity[testFailed name='${name}' message='no' details='']`] : []),
      `##teamcity[testFinished name='${name}' duration='1']`,
    ];
    const source = ["<?php", "it('parses (a)', function () {});", "it('parses (b)', function () {});"];
    const output = [...test("it parses (a)", true), ...test("it parses (b)", false)];
    expect(icons("tests/ParserTest.php", source, phpunitParser(), output)).toEqual({
      "it parses (a)": "failed",
      "it parses (b)": "passed",
    });
  });

  it("shows a Zig failure on the failed test only", () => {
    const source = ['test "parse (a)" {', "}", 'test "parse (b)" {', "}"];
    const output = [
      "1/2 parser.test.parse (a)...FAIL (Unexpected)",
      "2/2 parser.test.parse (b)...OK",
      "1 passed; 0 skipped; 1 failed.",
    ];
    expect(icons("src/parser.zig", source, zigParser(), output)).toEqual({
      "parse (a)": "failed",
      "parse (b)": "passed",
    });
  });
});

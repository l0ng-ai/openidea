import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { CoverageSuite, FileCoverage, RunConfig } from "@/platform/ipc";
import { coverageMarkers } from "./gutter";
import {
  coverageBadges,
  coverageSupports,
  coverageTree,
  formatPercent,
  lineState,
  mergeSuites,
  sortTree,
} from "./model";
import {
  MAX_SUITES,
  MERGED_ID,
  activeSuite,
  addSuite,
  closeSuite,
  reportEntries,
  resetCoverage,
  selectSuite,
  setCoverageVisible,
  showSuites,
  shownFileCoverage,
  useCoverage,
} from "./store";

function cfg(command: string, args: string[], extra: Partial<RunConfig> = {}): RunConfig {
  return {
    id: "c",
    name: "c",
    kind: "shell",
    command,
    args,
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
    ...extra,
  };
}

function file(path: string, covered: number, total: number, branches: [number, number] = [0, 0]): FileCoverage {
  return {
    path,
    lines: [],
    linesCovered: covered,
    linesTotal: total,
    branchesCovered: branches[0],
    branchesTotal: branches[1],
  };
}

const suite = (files: FileCoverage[]): CoverageSuite => ({ runner: "t", hasBranches: true, files });

describe("coverageSupports", () => {
  it("recognizes PHPUnit and Pest commands in PHP test configurations", () => {
    const php = { kind: "phpunit", isTest: true };
    expect(coverageSupports(cfg("phpunit", [], php))).toBe(true);
    expect(coverageSupports(cfg("vendor/bin/pest", ["tests/Shipping"], php))).toBe(true);
    expect(coverageSupports(cfg("C:\\My Project\\vendor\\bin\\phpunit.bat", [], php))).toBe(true);
    expect(coverageSupports(cfg("tools/pest.phar", [], php))).toBe(true);
    expect(coverageSupports(cfg("php", ["vendor/bin/phpunit", "--filter", "testDuty"], php))).toBe(true);
    expect(coverageSupports(cfg("C:\\PHP\\php.exe", ["my tools\\pest.phar"], php))).toBe(true);
    expect(coverageSupports(cfg("phpunit", []))).toBe(false);
    expect(coverageSupports(cfg("php", ["vendor/bin/pest"], { kind: "php" }))).toBe(false);
    expect(coverageSupports(cfg("php", ["-d", "xdebug.mode=coverage", "vendor/bin/phpunit"], php))).toBe(false);
    expect(coverageSupports(cfg("php", ["test.php"], php))).toBe(false);
    expect(coverageSupports(cfg("php.cmd", ["vendor/bin/pest"], php))).toBe(false);
    expect(coverageSupports(cfg("tools\\php.bat", ["phpunit.phar"], php))).toBe(false);
    expect(coverageSupports(cfg("composer", ["test"], php))).toBe(false);
    expect(coverageSupports(cfg("my-pest", [], php))).toBe(false);
  });

  it("knows the coverage runners", () => {
    expect(coverageSupports(cfg("cargo", ["test"]))).toBe(true);
    expect(coverageSupports(cfg("dotnet", ["test", "T.csproj"]))).toBe(true);
    expect(coverageSupports(cfg("dotnet", ["run"]))).toBe(false);
    expect(coverageSupports(cfg("cargo", ["+nightly", "run"]))).toBe(true);
    expect(coverageSupports(cfg("cargo", ["build"]))).toBe(false);
    expect(coverageSupports(cfg("go", ["test", "./..."]))).toBe(true);
    expect(coverageSupports(cfg("go", ["run", "."]))).toBe(true);
    expect(coverageSupports(cfg("go", ["build", "."]))).toBe(false);
    const goBuild = (runAfterBuild: string) => ({ kind: "go", params: { goKind: "build", runAfterBuild } });
    expect(coverageSupports(cfg("go", ["build", "."], goBuild("true")))).toBe(true);
    expect(coverageSupports(cfg("go", ["build", "."], goBuild("false")))).toBe(false);
    expect(coverageSupports(cfg("go", ["vet", "./..."]))).toBe(false);
    expect(coverageSupports(cfg("./mvnw", ["test", "-Dtest=A"]))).toBe(true);
    expect(coverageSupports(cfg("gradlew.bat", [":app:test"]))).toBe(true);
    expect(coverageSupports(cfg("mvn", ["package"]))).toBe(false);
    expect(coverageSupports(cfg("pnpm", ["run", "test"], { isTest: true }))).toBe(true);
    expect(coverageSupports(cfg("pnpm", ["run", "dev"]))).toBe(false);
    expect(coverageSupports(cfg("deno", ["task", "test"], { kind: "deno" }))).toBe(true);
    expect(coverageSupports(cfg("/opt/bin/deno", ["run", "main.ts"]))).toBe(true);
    expect(coverageSupports(cfg("deno.exe", ["test", "-A"]))).toBe(true);
    expect(coverageSupports(cfg("deno", ["fmt"]))).toBe(false);
    expect(coverageSupports(cfg("deno", []))).toBe(false);
    expect(coverageSupports(cfg("/v/bin/python3", ["-m", "pytest"]))).toBe(true);
    expect(coverageSupports(cfg("uv", ["run", "pytest"]))).toBe(true);
    expect(coverageSupports(cfg("/opt/tools/runner", ["manage.py", "runserver"], { kind: "django" }))).toBe(true);
    expect(coverageSupports(cfg("/v/bin/ruby", ["-Ilib", "test/a_test.rb"]))).toBe(true);
    expect(coverageSupports(cfg("bundle", ["exec", "rspec"], { isTest: true }))).toBe(true);
    expect(coverageSupports(cfg("bundle", ["exec", "rake", "db:migrate"]))).toBe(false);
    expect(coverageSupports(cfg("make", ["test"]))).toBe(false);
    expect(coverageSupports(cfg("java", ["-cp", "${classpath}", "a.Main"], { kind: "application" }))).toBe(true);
    expect(coverageSupports(cfg("/jdk/bin/java", ["a.Main"], { kind: "spring-boot" }))).toBe(true);
    expect(coverageSupports(cfg("java", ["a.Main"], { kind: "application", isTest: true }))).toBe(false);
    expect(coverageSupports(cfg("java", ["-jar", "app.jar"], { kind: "jar-application" }))).toBe(true);
    expect(coverageSupports(cfg("xcodebuild", ["test", "-scheme", "App"], { kind: "xcode-test" }))).toBe(true);
    expect(coverageSupports(cfg("xcodebuild", ["build", "-scheme", "App"], { kind: "xcode" }))).toBe(false);
  });
});

describe("coverage tree", () => {
  const data = suite([
    file("/p/src/a/x.rs", 3, 4, [1, 2]),
    file("/p/src/a/y.rs", 0, 2),
    file("/p/src/b.rs", 5, 5),
    file("/other/lib.rs", 1, 1),
  ]);

  it("groups by directory, sums and compacts single-child chains", () => {
    const tree = coverageTree(data, "/p");
    expect(tree.map((n) => n.name)).toEqual(["src", "other"]);
    const src = tree[0]!;
    expect([src.linesCovered, src.linesTotal, src.branchesCovered, src.branchesTotal]).toEqual([8, 11, 1, 2]);
    expect(tree[1]!.path).toBe("/other");
    expect(tree[1]!.children[0]!.path).toBe("/other/lib.rs");
    const deep = coverageTree(suite([file("/p/src/main/java/A.java", 1, 2)]), "/p");
    expect(deep[0]!.name).toBe("src/main/java");
    expect(deep[0]!.path).toBe("/p/src/main/java");
  });

  it("sorts by name (directories first) or percentage", () => {
    const tree = coverageTree(data, "/p");
    const src = sortTree(tree, "name", true)[1]!;
    expect(src.children.map((n) => n.name)).toEqual(["a", "b.rs"]);
    const byLines = sortTree(tree[0]!.children, "lines", false);
    expect(byLines.map((n) => n.name)).toEqual(["b.rs", "a"]);
    const byBranches = sortTree(tree[0]!.children, "branches", true);
    expect(byBranches.map((n) => n.name)).toEqual(["a", "b.rs"]);
  });

  it("hides fully covered files and the directories left empty, keeping directory sums", () => {
    const tree = coverageTree(
      suite([
        ...data.files,
        file("/p/src/c.rs", 2, 2, [1, 2]),
        file("/p/src/empty.rs", 0, 0),
        file("/p/done/d.rs", 4, 4, [2, 2]),
      ]),
      "/p",
      true,
      true,
    );
    expect(tree.map((n) => n.name)).toEqual(["src"]);
    const src = tree[0]!;
    expect(src.children.map((n) => n.name)).toEqual(["a", "c.rs"]);
    expect(src.children[0]!.children.map((n) => n.name)).toEqual(["x.rs", "y.rs"]);
    expect([src.linesCovered, src.linesTotal, src.branchesCovered, src.branchesTotal]).toEqual([10, 13, 2, 4]);
    expect(coverageTree(suite([file("/p/a.rs", 1, 1)]), "/p", true, true)).toEqual([]);
    expect(coverageTree(suite([]), "/p", true, true)).toEqual([]);
  });

  it("compacts the directory chains that hiding fully covered files leaves", () => {
    const files = suite([file("/p/src/a/x.rs", 1, 2), file("/p/src/b.rs", 3, 3)]);
    expect(coverageTree(files, "/p").map((n) => n.name)).toEqual(["src"]);
    const [chain] = coverageTree(files, "/p", true, true);
    expect([chain!.name, chain!.path]).toEqual(["src/a", "/p/src/a"]);
    expect(chain!.children.map((n) => n.name)).toEqual(["x.rs"]);
    expect([chain!.linesCovered, chain!.linesTotal]).toEqual([1, 2]);
  });

  it("shows only modified files, alone or with Hide Fully Covered, keeping directory sums", () => {
    const files = suite([
      file("/p/src/a/x.rs", 1, 2),
      file("/p/src/a/y.rs", 3, 3),
      file("/p/src/b.rs", 2, 4),
      file("/p/lib/c.rs", 5, 5),
    ]);
    const modified = new Set(["/p/src/a/y.rs", "/p/lib/c.rs", "/p/src/a", "/p/gone.rs"]);
    const tree = coverageTree(files, "/p", true, false, modified);
    expect(tree.map((n) => n.name)).toEqual(["src/a", "lib"]);
    expect(tree[0]!.children.map((n) => n.name)).toEqual(["y.rs"]);
    expect(tree[1]!.children.map((n) => n.name)).toEqual(["c.rs"]);
    // Directories still sum all their files, as with Hide Fully Covered.
    expect([tree[0]!.linesCovered, tree[0]!.linesTotal]).toEqual([4, 5]);

    // Both filters: modified and not fully covered.
    const both = suite([...files.files, file("/p/src/z.rs", 0, 3)]);
    const changed = new Set(["/p/src/a/y.rs", "/p/src/z.rs"]);
    expect(coverageTree(both, "/p", true, true, changed).map((n) => n.name)).toEqual(["src"]);
    expect(coverageTree(both, "/p", true, true, changed)[0]!.children.map((n) => n.name)).toEqual(["z.rs"]);
    expect(coverageTree(files, "/p", true, true, new Set(["/p/src/a/y.rs"]))).toEqual([]);

    expect(coverageTree(files, "/p", true, false, new Set())).toEqual([]);
    expect(coverageTree(files, "/p", true, false, null)).toEqual(coverageTree(files, "/p"));
  });

  it("badges every directory and file of the project tree", () => {
    const badges = coverageBadges(coverageTree(data, "/p", false));
    expect(badges.get("/p/src")).toBe("72% lines");
    expect(badges.get("/p/src/a")).toBe("50% lines");
    expect(badges.get("/p/src/a/y.rs")).toBe("0% lines");
  });

  it("formats percentages like IDEA", () => {
    expect(formatPercent(17, 20)).toBe("85% (17/20)");
    expect(formatPercent(1, 1000)).toBe("<1% (1/1000)");
    expect(formatPercent(0, 0)).toBe("n/a");
  });

  it("shows every whole percentage of 100 without rounding it down", () => {
    for (let n = 0; n <= 100; n++) {
      expect(formatPercent(n, 100)).toBe(`${n}% (${n}/100)`);
      const badges = coverageBadges(coverageTree(suite([file("/p/a.ts", n, 100)]), "/p", false));
      expect(badges.get("/p/a.ts")).toBe(`${n}% lines`);
    }
    expect(formatPercent(2, 3)).toBe("66% (2/3)");
    expect(formatPercent(1, 200)).toBe("<1% (1/200)");
    expect(formatPercent(7, 7)).toBe("100% (7/7)");
  });
});

describe("merged suites", () => {
  type Line = [line: number, hits: number, branchesCovered?: number, branchesTotal?: number];
  const withLines = (path: string, ...rows: Line[]): FileCoverage => ({
    path,
    lines: rows.map(([line, hits, branchesCovered = 0, branchesTotal = 0]) => ({
      line,
      hits,
      branchesCovered,
      branchesTotal,
    })),
    linesTotal: rows.length,
    linesCovered: rows.filter((r) => r[1] > 0).length,
    branchesTotal: rows.reduce((n, r) => n + (r[3] ?? 0), 0),
    branchesCovered: rows.reduce((n, r) => n + (r[2] ?? 0), 0),
  });
  afterEach(resetCoverage);

  it("covers a line that any suite executed and keeps lines and files only one of them has", () => {
    const shared = withLines("/p/a.ts", [0, 2], [1, 0], [4, 0]);
    const only = withLines("/p/b.ts", [0, 1]);
    const merged = mergeSuites([
      { runner: "vitest", hasBranches: false, files: [shared, only] },
      { runner: "c8", hasBranches: true, files: [withLines("/p/a.ts", [0, 3], [1, 1], [2, 0])] },
      { runner: "vitest", hasBranches: false, files: [withLines("/p/c.ts")] },
    ]);
    expect(merged.runner).toBe("vitest, c8");
    expect(merged.hasBranches).toBe(true);
    expect(merged.files).toEqual([withLines("/p/a.ts", [0, 5], [1, 1], [2, 0], [4, 0]), only, withLines("/p/c.ts")]);
    expect(shared.lines.map((l) => l.hits)).toEqual([2, 0, 0]);
  });

  it("never claims more covered branches than one suite proves", () => {
    const merge = (a: Line, b: Line) =>
      mergeSuites([suite([withLines("/p/a.ts", a)]), suite([withLines("/p/a.ts", b)])]).files[0]!;
    // Both runs may have taken the same branch.
    expect(merge([0, 1, 1, 2], [0, 1, 1, 2]).lines.map(lineState)).toEqual(["partial"]);
    expect(merge([0, 1, 2, 2], [0, 0, 0, 2])).toEqual(withLines("/p/a.ts", [0, 1, 2, 2]));
    // One tool reports no branches for the line.
    expect(merge([0, 1], [0, 0, 0, 2]).lines.map(lineState)).toEqual(["partial"]);
  });

  it("completes a line whose blocks all ran in one of the suites (Go profiles leave out their counts)", () => {
    const go = (l: Line): CoverageSuite => ({ ...suite([withLines("/p/a.go", l)]), hasBranches: false });
    const half: Line = [0, 1, 1, 2];
    const states = (...suites: CoverageSuite[]) => mergeSuites(suites).files[0]!.lines.map(lineState);
    expect(states(go(half), go([0, 4]))).toEqual(["covered"]);
    expect(states(go([0, 4]), go(half), go(half))).toEqual(["covered"]);
    expect(states(go(half), go([0, 0]))).toEqual(["partial"]);
    expect(states(go(half), go(half))).toEqual(["partial"]);
    // A tool without branch data doesn't prove the branches another one counted.
    expect(states(go([0, 4]), suite([withLines("/p/a.go", half)]))).toEqual(["partial"]);
    const other = suite([withLines("/p/a.go", [0, 1])]);
    expect(states(go(half), other, go([0, 4]))).toEqual(["covered"]);
    expect(states(other, go([0, 4]), go(half))).toEqual(["covered"]);
  });

  it("ignores suites that are gone when choosing the shown ones", () => {
    const [a, b] = ["a", "b"].map((name) => addSuite(name, suite([])));
    closeSuite(a!.id);
    showSuites([a!.id]);
    expect(activeSuite()).toBe(b);
    showSuites([a!.id, b!.id]);
    expect(activeSuite()).toBe(b);
  });

  it("shows several suites merged, the same object until the selection changes", () => {
    const unit = addSuite("unit", suite([withLines("/p/a.ts", [0, 1], [1, 0])]));
    const other = addSuite("other", suite([withLines("/p/z.ts", [0, 1])]));
    const e2e = addSuite("e2e", suite([withLines("/p/a.ts", [0, 0], [1, 1])]));
    expect(activeSuite()).toBe(e2e);
    showSuites([unit.id, e2e.id]);
    const merged = activeSuite()!;
    expect([merged.id, merged.name]).toEqual([MERGED_ID, "e2e + unit"]);
    expect(shownFileCoverage("/p/a.ts")?.linesCovered).toBe(2);
    expect(shownFileCoverage("/p/z.ts")).toBeNull();

    closeSuite(other.id);
    expect(activeSuite()).toBe(merged);
    setCoverageVisible(false);
    expect(shownFileCoverage("/p/a.ts")).toBeNull();
    selectSuite(MERGED_ID);
    expect(shownFileCoverage("/p/a.ts")).toBe(merged.byPath.get("/p/a.ts"));

    selectSuite(unit.id);
    expect(activeSuite()).toBe(unit);
  });

  it("leaves the remaining suites when one of the merged or the merge itself is closed", () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => addSuite(name, suite([withLines(`/p/${name}.ts`, [0, 1])])));
    showSuites([a!.id, b!.id, c!.id]);
    closeSuite(b!.id);
    expect(activeSuite()?.name).toBe("c + a");
    closeSuite(MERGED_ID);
    expect(useCoverage.getState().suites).toEqual([c, a]);
    expect(activeSuite()).toBe(c);

    showSuites([a!.id, c!.id]);
    closeSuite(c!.id);
    expect(activeSuite()).toBe(a);
    closeSuite(a!.id);
    expect(activeSuite()).toBeNull();
    expect(useCoverage.getState().visible).toBe(false);
  });

  it("shows a new run alone and drops old suites unless they are kept", () => {
    const old = addSuite("old", suite([]));
    const older = Array.from({ length: MAX_SUITES - 1 }, (_, i) => addSuite(`run ${i}`, suite([])));
    showSuites([old.id, older[0]!.id]);
    const kept = addSuite("kept", suite([]), "/ci/a.info", [old.id]);
    expect(activeSuite()).toBe(kept);
    expect(useCoverage.getState().suites.map((s) => s.name)).toContain("old");
    addSuite("next", suite([]));
    expect(useCoverage.getState().suites).toHaveLength(MAX_SUITES);
    expect(useCoverage.getState().suites.map((s) => s.name)).not.toContain("old");
  });
});

describe("gutter and suites", () => {
  it("marks covered, partial and uncovered lines", () => {
    const f: FileCoverage = {
      ...file("/p/a.rs", 2, 3),
      lines: [
        { line: 0, hits: 2, branchesTotal: 0, branchesCovered: 0 },
        { line: 1, hits: 1, branchesTotal: 2, branchesCovered: 1 },
        { line: 2, hits: 0, branchesTotal: 0, branchesCovered: 0 },
        { line: 99, hits: 1, branchesTotal: 0, branchesCovered: 0 },
      ],
    };
    expect(f.lines.map(lineState)).toEqual(["covered", "partial", "uncovered", "covered"]);
    const doc = EditorState.create({ doc: "a\nb\nc\n" }).doc;
    const colors: string[] = [];
    coverageMarkers(f, doc).between(
      0,
      doc.length,
      (_from, _to, m) => void colors.push((m as unknown as { color: string }).color),
    );
    expect(colors).toEqual(["var(--coverage-covered)", "var(--coverage-partial)", "var(--coverage-uncovered)"]);
  });

  it("keeps the last suites and hides coverage on demand", () => {
    resetCoverage();
    for (let i = 0; i < MAX_SUITES + 2; i++) addSuite(`run ${i}`, suite([file(`/p/${i}.rs`, 1, 1)]));
    const s = useCoverage.getState();
    expect(s.suites).toHaveLength(MAX_SUITES);
    expect(s.suites[0]!.name).toBe(`run ${MAX_SUITES + 1}`);
    expect(shownFileCoverage(`/p/${MAX_SUITES + 1}.rs`)).not.toBeNull();
    setCoverageVisible(false);
    expect(shownFileCoverage(`/p/${MAX_SUITES + 1}.rs`)).toBeNull();
    closeSuite(s.suites[0]!.id);
    expect(useCoverage.getState().activeIds).toEqual([s.suites[1]!.id]);
    resetCoverage();
  });

  it("replaces a re-imported report and lists remembered imports in Manage Coverage Reports", () => {
    addSuite("tests", suite([file("/p/a.rs", 1, 2)]));
    const first = addSuite("lcov.info", suite([file("/p/a.rs", 1, 2)]), "/ci/lcov.info");
    const again = addSuite("lcov.info", suite([file("/p/a.rs", 2, 2)]), "/ci/lcov.info");
    const { suites } = useCoverage.getState();
    expect(suites.map((s) => s.id)).toEqual([again.id, suites[1]!.id]);
    expect(suites.some((s) => s.id === first.id)).toBe(false);
    expect(shownFileCoverage("/p/a.rs")?.linesCovered).toBe(2);
    const entries = reportEntries(suites, [
      { path: "/ci/lcov.info", name: "lcov.info", importedAt: 1 },
      { path: "/ci/jacoco.xml", name: "jacoco.xml", importedAt: 2 },
    ]);
    expect(entries.map((e) => [e.name, e.detail, !!e.suite])).toEqual([
      ["lcov.info", "/ci/lcov.info", true],
      ["tests", "t", true],
      ["jacoco.xml", "/ci/jacoco.xml", false],
    ]);
    resetCoverage();
  });
});

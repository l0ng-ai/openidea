import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/bindings";
import { loadHighlightingLevels, setFileHighlightingLevel } from "@/platform/highlightingLevels";
import { getFileDecoration, setFileDecorations, useFileDecorations } from "@/workbench/contributions";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { setLibraryRoots } from "@/editor/api";
import { useProject } from "@/platform/project";
import {
  applyDiagnosticsEvent,
  applyDiagnosticsEvents,
  clearProblems,
  countSeverities,
  currentProblemsPath,
  fileDiagnostics,
  filePaths,
  installProblemsEvents,
  mergeDiagnostics,
  problemsReport,
  profiledProblems,
  projectCounts,
  useProblems,
  worstSeverity,
} from "./problemsStore";
import { installProblemDecorations, problemDecorations } from "./decorations";

const d = (line: number, severity: Diagnostic["severity"] = "error", source: string | null = null): Diagnostic => ({
  range: { start: { line, col: 0 }, end: { line, col: 1 } },
  severity,
  message: `line ${line}`,
  source,
  code: null,
});

describe("mergeDiagnostics", () => {
  it("replaces per (file, source) and keeps other sources", () => {
    let map = mergeDiagnostics(new Map(), "/a", "ra", [d(3), d(1)]);
    map = mergeDiagnostics(map, "/a", "clippy", [d(2, "warning")]);
    expect(fileDiagnostics(map, "/a").map((x) => [x.range.start.line, x.source])).toEqual([
      [1, "ra"],
      [2, "clippy"],
      [3, "ra"],
    ]);
    map = mergeDiagnostics(map, "/a", "ra", [d(5, "info")]);
    expect(fileDiagnostics(map, "/a").map((x) => x.range.start.line)).toEqual([2, 5]);
  });

  it("drops files whose sources are all empty and is a no-op for unknown clears", () => {
    const a = mergeDiagnostics(new Map(), "/a", "ra", [d(1)]);
    expect(mergeDiagnostics(a, "/a", "other", [])).toBe(a);
    expect(mergeDiagnostics(a, "/b", "ra", [])).toBe(a);
    const cleared = mergeDiagnostics(a, "/a", "ra", []);
    expect(cleared.has("/a")).toBe(false);
  });

  it("keeps an item's own source", () => {
    const map = mergeDiagnostics(new Map(), "/a", "eslint", [d(1, "error", "eslint/no-undef")]);
    expect(fileDiagnostics(map, "/a")[0]!.source).toBe("eslint/no-undef");
  });
});

describe("counts", () => {
  it("counts per severity", () => {
    let map = mergeDiagnostics(new Map(), "/a", "ra", [d(1), d(2, "warning")]);
    map = mergeDiagnostics(map, "/b", "ra", [d(1, "warning"), d(2, "hint")]);
    expect(projectCounts(map)).toEqual({ error: 1, warning: 2, info: 0, hint: 1 });
    expect(countSeverities(fileDiagnostics(map, "/b"))).toEqual({ error: 0, warning: 1, info: 0, hint: 1 });
    expect(worstSeverity(fileDiagnostics(map, "/b"))).toBe("warning");
    expect(worstSeverity([])).toBeNull();
  });
});

describe("batched local diagnostics", () => {
  beforeEach(() => {
    clearProblems();
    useProject.setState({ project: null, settings: null });
  });

  it("applies one editor pass in a single store update", () => {
    const listener = vi.fn();
    const off = useProblems.subscribe(listener);
    try {
      applyDiagnosticsEvents("/p/batch.py", [
        { producer: "first", items: [d(1)] },
        { producer: "second", items: [d(2, "warning")] },
      ]);
    } finally {
      off();
    }
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useProblems.getState().counts).toMatchObject({ error: 1, warning: 1 });
    expect(
      fileDiagnostics(useProblems.getState().raw, "/p/batch.py").map((x) => [x.range.start.line, x.source]),
    ).toEqual([
      [1, "first"],
      [2, "second"],
    ]);
  });
});

describe("a problem two sources report", () => {
  beforeEach(() => clearProblems());

  it("is listed and counted once (Build's tsc step and the tsc watcher)", () => {
    const counts = () => useProblems.getState().counts.error;
    const listed = () => fileDiagnostics(useProblems.getState().map, "/p/b.ts").map((x) => x.source);
    applyDiagnosticsEvent("/p/b.ts", "tsc", [d(1, "error", "tsc"), d(2, "error", "tsc")]);
    applyDiagnosticsEvent("/p/b.ts", "build", [d(1, "error", "build")]);
    expect(listed()).toEqual(["build", "tsc"]);
    expect(counts()).toBe(2);
    expect(projectCounts(useProblems.getState().map).error).toBe(2);
    // Either source alone still shows it.
    applyDiagnosticsEvent("/p/b.ts", "tsc", []);
    expect(listed()).toEqual(["build"]);
    expect(counts()).toBe(1);
    applyDiagnosticsEvent("/p/b.ts", "build", []);
    expect(listed()).toEqual([]);
    expect(counts()).toBe(0);
  });

  it("keeps other sources as they are, and different problems on one line", () => {
    let map = mergeDiagnostics(mergeDiagnostics(new Map(), "/a", "ra", [d(1)]), "/a", "eslint", [d(1)]);
    expect(fileDiagnostics(map, "/a")).toHaveLength(2);
    map = mergeDiagnostics(map, "/a", "build", [{ ...d(1), message: "another" }]);
    map = mergeDiagnostics(map, "/a", "tsc", [d(1)]);
    expect(fileDiagnostics(map, "/a")).toHaveLength(4);
  });
});

describe("store + decorations", () => {
  beforeEach(() => clearProblems());

  it("applies events and decorates only files with errors", () => {
    applyDiagnosticsEvent("/p/src/a.rs", "ra", [d(1), d(2, "warning")]);
    applyDiagnosticsEvent("/p/src/b.rs", "ra", [d(1, "warning")]);
    const deco = problemDecorations(useProblems.getState().map);
    expect([...deco.keys()]).toEqual(["/p/src/a.rs"]);
    expect(deco.get("/p/src/a.rs")).toEqual({ error: true, propagate: true, tooltip: "1 error, 1 warning" });
  });
});

/** Entries copied by every `new Map(...)` constructed while `run` executes. */
function entriesCopied(run: () => void): number {
  const Original = globalThis.Map;
  let copied = 0;
  class Counting<K, V> extends Original<K, V> {
    constructor(entries?: Iterable<readonly [K, V]> | null) {
      super(entries);
      copied += this.size;
    }
  }
  globalThis.Map = Counting as MapConstructor;
  try {
    run();
  } finally {
    globalThis.Map = Original;
  }
  return copied;
}

describe("highlighting levels in the project tree", () => {
  const path = "/p/docs/a.md";
  const other = "/p/docs/b.md";
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    clearProblems();
    stop = installProblemDecorations();
  });

  afterEach(() => {
    stop();
    clearProblems();
    loadHighlightingLevels(null);
    setFileDecorations("vcs", new Map());
    vi.useRealTimers();
  });

  it.each(["syntax", "none"] as const)("hides the only error at %s and restores it without a new event", (level) => {
    setFileDecorations("vcs", new Map([[path, { color: "blue", propagate: true }]]));
    const rows = [path, "/p/docs", "/p"];
    const vcs = rows.map(getFileDecoration);
    applyDiagnosticsEvent(path, "links", [d(0)]);
    vi.advanceTimersByTime(50);
    const problems = useProblems.getState();
    for (const row of rows) expect(getFileDecoration(row)?.error).toBe(true);

    setFileHighlightingLevel(path, level);
    expect(rows.map(getFileDecoration)).toEqual(vcs);
    expect(useProblems.getState()).toBe(problems);
    expect(problems.counts.error).toBe(1);
    expect(fileDiagnostics(problems.map, path)).toHaveLength(1);

    setFileHighlightingLevel(path, "inspections");
    for (const row of rows) expect(getFileDecoration(row)).toMatchObject({ color: "blue", error: true });
    expect(getFileDecoration(path)?.tooltip).toBe("1 error");
  });

  it("keeps sibling errors and tracks replacements while a file is hidden", () => {
    setFileHighlightingLevel(path, "syntax");
    applyDiagnosticsEvent(path, "links", [d(0)]);
    applyDiagnosticsEvent(other, "links", [d(1)]);
    vi.advanceTimersByTime(50);
    expect(getFileDecoration(path)).toBeUndefined();
    expect(getFileDecoration(other)?.error).toBe(true);
    expect(getFileDecoration("/p/docs")?.error).toBe(true);

    applyDiagnosticsEvent(other, "links", []);
    applyDiagnosticsEvent(path, "links", [d(2), d(3)]);
    vi.advanceTimersByTime(50);
    expect(getFileDecoration("/p/docs")).toBeUndefined();
    setFileHighlightingLevel(path, "inspections");
    expect(getFileDecoration(path)?.tooltip).toBe("2 errors");
    expect(getFileDecoration("/p/docs")?.error).toBe(true);

    setFileHighlightingLevel(path, "none");
    applyDiagnosticsEvent(path, "links", []);
    vi.advanceTimersByTime(50);
    setFileHighlightingLevel(path, "inspections");
    expect(getFileDecoration("/p/docs")).toBeUndefined();
  });

  it("updates one path without enumerating problems or copying the published maps", () => {
    for (let i = 0; i < 2000; i++) applyDiagnosticsEvent(`/p/src/${i}/x.ts`, "ts", [d(0)]);
    applyDiagnosticsEvent(path, "links", [d(0)]);
    vi.advanceTimersByTime(50);
    const keys = vi.spyOn(useProblems.getState().map, "keys");
    const before = useFileDecorations.getState();
    const copied = entriesCopied(() => {
      setFileHighlightingLevel(path, "none");
      vi.advanceTimersByTime(50);
    });
    expect(keys).not.toHaveBeenCalled();
    expect(copied).toBeLessThan(10);
    expect(useFileDecorations.getState().providers).toBe(before.providers);
    expect(useFileDecorations.getState().folders).toBe(before.folders);
    expect(getFileDecoration("/p/docs")).toBeUndefined();
    expect(getFileDecoration("/p")?.error).toBe(true);
  });
});

describe("diagnostics storm", () => {
  beforeEach(() => clearProblems());
  const FILES = 2000;
  const path = (i: number) => `/p/src/File${i}.ts`;

  it("applies an event without copying the files already in the store", () => {
    // Copying every file's entry per event is FILES^2 / 2 = 2,000,000 entries; the bound is
    // a few entries per event (the touched file's sources).
    const copied = entriesCopied(() => {
      for (let i = 0; i < FILES; i++) applyDiagnosticsEvent(path(i), "lsp", [d(i % 50), d(1, "warning")]);
    });
    expect(copied).toBeLessThan(FILES * 4);
    const { map, raw, counts } = useProblems.getState();
    expect(map.size).toBe(FILES);
    expect(raw.size).toBe(FILES);
    expect(counts).toEqual({ error: FILES, warning: FILES, info: 0, hint: 0 });
  });

  it("rebuilds the profiled map without copying it per file", () => {
    for (let i = 0; i < FILES; i++) applyDiagnosticsEvent(path(i), "lsp", [d(i % 50)]);
    const { raw } = useProblems.getState();
    let out: ReturnType<typeof profiledProblems> | undefined;
    const copied = entriesCopied(() => {
      out = profiledProblems(raw, { "lsp:lsp": { severity: "weakWarning" } });
    });
    expect(copied).toBeLessThan(FILES * 4);
    expect(out!.size).toBe(FILES);
  });

  it("publishes a new map exactly when the content changed", () => {
    applyDiagnosticsEvent(path(1), "lsp", [d(1)]);
    const first = useProblems.getState();
    applyDiagnosticsEvent(path(1), "lsp", [d(1)]); // same content again
    expect(useProblems.getState()).toBe(first);
    applyDiagnosticsEvent(path(1), "other", []); // nothing to clear
    expect(useProblems.getState()).toBe(first);

    applyDiagnosticsEvent(path(2), "lsp", [d(1)]);
    const second = useProblems.getState();
    expect(second.map).not.toBe(first.map);
    expect(second.raw).not.toBe(first.raw);
    expect(second.map.get(path(1))).toBe(first.map.get(path(1))); // untouched file keeps its sources

    applyDiagnosticsEvent(path(2), "lsp", []);
    const third = useProblems.getState();
    expect(third.map).not.toBe(second.map);
    expect(third.map.has(path(2))).toBe(false);
    expect(third.counts).toEqual({ error: 1, warning: 0, info: 0, hint: 0 });
  });

  it("keeps the snapshot when an equal list is republished", () => {
    const base: Diagnostic = { ...d(1), code: "E1", server: "pyright", unnecessary: false, deprecated: false };
    applyDiagnosticsEvent(path(1), "lsp", [base]);
    const first = useProblems.getState();
    // Fresh objects with the same fields are equal; omitted flags equal false/null.
    applyDiagnosticsEvent(path(1), "lsp", [{ ...base }]);
    expect(useProblems.getState()).toBe(first);
    applyDiagnosticsEvent(path(1), "lsp", [{ ...d(1), code: "E1", server: "pyright" }]);
    expect(useProblems.getState()).toBe(first);
    // A source-less item normalizes to its producer, so it equals the stored item.
    applyDiagnosticsEvent(path(1), "lsp", [{ ...base, source: "lsp" }]);
    expect(useProblems.getState()).toBe(first);

    // Typo styling is part of the value: toggling it republishes, republishing it does not.
    const typo = { ...base, typo: true } as Diagnostic;
    applyDiagnosticsEvent(path(1), "lsp", [typo]);
    const second = useProblems.getState();
    expect(second).not.toBe(first);
    applyDiagnosticsEvent(path(1), "lsp", [{ ...base, typo: true } as Diagnostic]);
    expect(useProblems.getState()).toBe(second);
    applyDiagnosticsEvent(path(1), "lsp", [base]);
    expect(useProblems.getState()).not.toBe(second);

    // Clearing a known source still publishes and removes the file.
    applyDiagnosticsEvent(path(1), "lsp", []);
    expect(useProblems.getState().map.has(path(1))).toBe(false);
  });

  it("publishes when any diagnostic field changes", () => {
    const base: Diagnostic = { ...d(1), code: "E1", server: "pyright", unnecessary: true, deprecated: true };
    const variants: [string, Diagnostic][] = [
      ["start line", { ...base, range: { ...base.range, start: { line: 2, col: 0 } } }],
      ["start col", { ...base, range: { ...base.range, start: { line: 1, col: 1 } } }],
      ["end line", { ...base, range: { ...base.range, end: { line: 2, col: 1 } } }],
      ["end col", { ...base, range: { ...base.range, end: { line: 1, col: 0 } } }],
      ["severity", { ...base, severity: "warning" }],
      ["message", { ...base, message: "other" }],
      ["source", { ...base, source: "eslint" }],
      ["code", { ...base, code: "E2" }],
      ["server", { ...base, server: "basedpyright" }],
      ["unnecessary", { ...base, unnecessary: false }],
      ["deprecated", { ...base, deprecated: false }],
      ["typo", { ...base, typo: true } as Diagnostic],
    ];
    applyDiagnosticsEvent(path(1), "lsp", [base]);
    for (const [field, variant] of variants) {
      const before = useProblems.getState();
      applyDiagnosticsEvent(path(1), "lsp", [variant]);
      expect(useProblems.getState(), field).not.toBe(before);
      const changed = useProblems.getState();
      applyDiagnosticsEvent(path(1), "lsp", [{ ...variant }]);
      expect(useProblems.getState(), `${field} republish`).toBe(changed);
    }
  });

  it("notifies no subscriber when a batch resends equal items", () => {
    const batch = [
      { producer: "first", items: [d(1)] },
      { producer: "second", items: [d(2, "warning")] },
    ];
    applyDiagnosticsEvents(path(1), batch);
    const before = useProblems.getState();
    const listener = vi.fn();
    const off = useProblems.subscribe(listener);
    try {
      applyDiagnosticsEvents(path(1), batch);
    } finally {
      off();
    }
    expect(listener).not.toHaveBeenCalled();
    expect(useProblems.getState()).toBe(before);
  });

  it("republishing equal lists copies no entries", () => {
    for (let i = 0; i < 100; i++) applyDiagnosticsEvent(path(i), "lsp", [d(i % 50)]);
    const before = useProblems.getState();
    const copied = entriesCopied(() => {
      for (let i = 0; i < 100; i++) applyDiagnosticsEvent(path(i), "lsp", [d(i % 50)]);
    });
    expect(copied).toBe(0);
    expect(useProblems.getState()).toBe(before);
  });
});

describe("profiledProblems", () => {
  it("applies the inspection profile per producer", () => {
    let raw = mergeDiagnostics(new Map(), "/a", "ra", [d(1), d(2, "warning")]);
    raw = mergeDiagnostics(raw, "/b", "eslint", [d(3)]);
    const out = profiledProblems(raw, { "lsp:eslint": { enabled: false }, "lsp:ra": { severity: "weakWarning" } });
    expect([...out.keys()]).toEqual(["/a"]);
    expect(fileDiagnostics(out, "/a").map((x) => x.severity)).toEqual(["info", "info"]);
    expect(fileDiagnostics(profiledProblems(raw, {}), "/b")).toHaveLength(1);
  });
});

describe("local inspections (issue #42)", () => {
  it("reach Problems and clear there too, with their inspection known", async () => {
    const { installProblemsEvents, producerFor } = await import("./problemsStore");
    const { setFileDiagnostics } = await import("@/editor/lsp/diagnostics");
    const { diagnosticInspection } = await import("@/platform/inspections");
    clearProblems();
    const off = installProblemsEvents();
    try {
      setFileDiagnostics("/p/a.py", "spelling", [
        { ...d(0, "info"), message: "Typo: In word 'mesage'", source: "Spelling" },
      ]);
      const [typo] = fileDiagnostics(useProblems.getState().map, "/p/a.py");
      expect(typo).toMatchObject({ message: "Typo: In word 'mesage'", typo: true });
      const producer = producerFor(useProblems.getState().map, "/p/a.py", typo!);
      expect(producer).toBe("spelling");
      expect(diagnosticInspection(producer!, typo!)?.id).toBe("builtin:spelling");
      setFileDiagnostics("/p/a.py", "spelling", []);
      expect(useProblems.getState().map.size).toBe(0);
    } finally {
      off();
    }
  });
});

describe("currentProblemsPath", () => {
  it("follows a non-text tab such as a notebook, else the text editor", () => {
    expect(currentProblemsPath(null, { kind: "notebook", path: "/p/a.ipynb" })).toBe("/p/a.ipynb");
    expect(currentProblemsPath("/p/old.py", { kind: "notebook", path: "/p/a.ipynb" })).toBe("/p/a.ipynb");
    expect(currentProblemsPath("/p/a.py", { kind: "file", path: "/p/a.py" })).toBe("/p/a.py");
    expect(currentProblemsPath("/p/a.py", null)).toBe("/p/a.py");
    expect(currentProblemsPath(null, { kind: "welcome" })).toBeNull();
  });
});

describe("filePaths", () => {
  it("includes a notebook's cell documents", () => {
    const map = new Map([
      ["/p/a.ipynb", new Map([["x", [d(0)]]])],
      ["vscode-notebook-cell:/p/a.ipynb#c1", new Map([["x", [d(1)]]])],
      ["vscode-notebook-cell:/p/my%20nb.ipynb#c2", new Map([["x", [d(2)]]])],
      ["vscode-notebook-cell:/C:/w/b.ipynb#c3", new Map([["x", [d(3)]]])],
      ["/p/a.py", new Map([["x", [d(4)]]])],
    ]);
    expect(filePaths(map, "/p/a.ipynb")).toEqual(["/p/a.ipynb", "vscode-notebook-cell:/p/a.ipynb#c1"]);
    expect(filePaths(map, "/p/my nb.ipynb")).toEqual(["vscode-notebook-cell:/p/my%20nb.ipynb#c2"]);
    expect(filePaths(map, "C:/w/b.ipynb")).toEqual(["vscode-notebook-cell:/C:/w/b.ipynb#c3"]);
    expect(filePaths(map, "/p/a.py")).toEqual(["/p/a.py"]);
    expect(filePaths(map, "/p/none.py")).toEqual([]);
  });
});

describe("problemsReport", () => {
  it("lists errors before warnings with their places, leaving out hints, up to a limit", () => {
    let map = mergeDiagnostics(new Map(), "/p/src/a.ts", "tsc", [d(3, "warning", "ts"), d(0, "hint")]);
    map = mergeDiagnostics(map, "/p/src/b.ts", "tsc", [d(9, "error"), d(1, "error")]);
    expect(problemsReport(map, "/p")).toBe(
      [
        "src/b.ts:2:1: error: line 1 (tsc)",
        "src/b.ts:10:1: error: line 9 (tsc)",
        "src/a.ts:4:1: warning: line 3 (ts)",
      ].join("\n"),
    );
    expect(problemsReport(map, "/p", 1)).toBe("src/b.ts:2:1: error: line 1 (tsc)\n… 2 more");
    expect(problemsReport(mergeDiagnostics(new Map(), "/p/a", "x", [d(0, "info")]), "/p")).toBeNull();
  });
});

describe("incremental bookkeeping", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const SEVERITIES = ["error", "warning", "info", "hint"] as const;
  const items = (): Diagnostic[] =>
    Array.from({ length: random(5) }, () => ({
      ...d(random(3), SEVERITIES[random(4)]),
      range: { start: { line: random(3), col: random(2) }, end: { line: 3, col: 0 } },
      code: String(random(1000)),
    }));
  // The merge as it was before it was cached.
  const fullMerge = (map: ReturnType<typeof useProblems.getState>["map"], path: string) =>
    [...(map.get(path)?.values() ?? [])]
      .flat()
      .sort(
        (a, b) =>
          a.range.start.line - b.range.start.line ||
          a.range.start.col - b.range.start.col ||
          SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
      );

  it("keeps the project counts and each file's merged list equal to a full rescan", () => {
    clearProblems();
    useProject.setState({ settings: {} as never });
    const off = installProblemsEvents();
    try {
      for (let step = 0; step < 400; step++) {
        if (step === 150)
          useProject.setState({
            settings: { inspections: { default: { "lsp:eslint": { enabled: false } } } } as never,
          });
        if (step === 250)
          useProject.setState({
            settings: { inspections: { default: { "lsp:ra": { severity: "weakWarning" } } } } as never,
          });
        if (step === 300) clearProblems();
        const path = `/p/${random(12)}.rs`;
        applyDiagnosticsEvent(path, ["ra", "eslint"][random(2)]!, items());
        const { map, counts } = useProblems.getState();
        expect(counts).toEqual(projectCounts(map));
        for (const p of map.keys()) expect(fileDiagnostics(map, p)).toEqual(fullMerge(map, p));
      }
    } finally {
      off();
      useProject.setState({ settings: {} as never });
      clearProblems();
    }
  });
});

describe("library sources", () => {
  beforeEach(() => clearProblems());

  it("are not the project's problems", () => {
    const dispose = setLibraryRoots("test", ["/sdk"]);
    applyDiagnosticsEvent("/sdk/Foundation.swiftinterface", "sk", [d(1)]);
    applyDiagnosticsEvent("/p/main.swift", "sk", [d(2)]);
    expect([...useProblems.getState().map.keys()]).toEqual(["/p/main.swift"]);
    dispose();
  });
});

it("drops all sources for removed files and directories without clearing similarly named paths", () => {
  clearProblems();
  const off = installProblemsEvents();
  try {
    applyDiagnosticsEvent("/p/a.gd", "godot", [d(1)]);
    applyDiagnosticsEvent("/p/a.gd", "local", [d(2, "warning")]);
    applyDiagnosticsEvent("/p/src/sub/b.gd", "godot", [d(3)]);
    applyDiagnosticsEvent("/p/src2/c.gd", "godot", [d(4, "info")]);
    applyDiagnosticsEvent("vscode-notebook-cell:/p/nb/demo.ipynb#c1", "pyright", [d(5)]);
    applyDiagnosticsEvent("C:/win/dir/d.gd", "godot", [d(6)]);
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: ["/p/a.gd", "/p/src/", "/p/nb", "C:\\win\\dir"],
    });
    const { raw, map, counts } = useProblems.getState();
    expect([...raw.keys()]).toEqual(["/p/src2/c.gd"]);
    expect([...map.keys()]).toEqual(["/p/src2/c.gd"]);
    expect(counts).toEqual({ error: 0, warning: 0, info: 1, hint: 0 });
    const before = useProblems.getState();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/other"] });
    expect(useProblems.getState()).toBe(before);
  } finally {
    off();
    clearProblems();
  }
});

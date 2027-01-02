import { afterEach, expect, it, vi } from "vitest";
import type { Diagnostic, FileEntry, InspectEvent, InspectSummary } from "@/platform/ipc";
import type { InspectionOverride, ProfileOverrides } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import {
  installInspectionProfileSync,
  narrowScopeForMask,
  rerunInspection,
  resetInspection,
  runInspection,
  useInspection,
} from "./inspect";

const mock = vi.hoisted(() => ({
  channel: null as null | { onmessage: (event: InspectEvent) => void },
  scopes: [] as unknown[],
  active: "/p/a.ts",
  reads: [] as string[],
  entries: new Map<string, FileEntry[]>(),
}));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<object>()),
  activeEditor: () => ({ ctx: { path: mock.active, virtual: false } }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  isTauri: () => true,
  call: (value: unknown) => value,
  commands: {
    fsReadDir: (path: string) => {
      mock.reads.push(path);
      const entries = mock.entries.get(path);
      return entries ? Promise.resolve(entries) : Promise.reject(new Error(`No directory ${path}`));
    },
    inspectCode: (_id: unknown, scope: unknown, channel: typeof mock.channel) => {
      mock.scopes.push(scope);
      mock.channel = channel;
      return Promise.resolve();
    },
    cancelRequest: () => Promise.resolve(),
  },
}));
vi.mock("@/workbench/contributions", () => ({
  toolWindowService: () => ({ show: () => {} }),
  notifications: () => ({ notify: () => {} }),
}));

const diagnostic: Diagnostic = {
  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
  severity: "error",
  source: "ts",
  server: "typescript-language-server",
  code: "2322",
  message: "Wrong type",
  unnecessary: false,
  deprecated: false,
};
const otherDiagnostic: Diagnostic = { ...diagnostic, code: "7006", message: "Cannot find name" };
function profile(override: InspectionOverride) {
  useProject.setState({ settings: { inspections: { default: { "lsp:typescript-language-server": override } } } });
}
function inspections(overrides: ProfileOverrides) {
  useProject.setState({ settings: { inspections: { default: overrides } } });
}
function file(path = "/p/a.ts", relPath = path.slice(3), diagnostics: Diagnostic[] = [diagnostic]) {
  mock.channel!.onmessage({ type: "file", done: 1, file: { path, relPath, diagnostics } });
}
function started(total: number) {
  mock.channel!.onmessage({ type: "started", total });
}
function done(summary: Partial<InspectSummary> = {}) {
  mock.channel!.onmessage({
    type: "done",
    summary: { files: 1, problems: 1, skipped: 0, failed: 0, cancelled: false, elapsedMs: 0, ...summary },
  });
}
function fsEntry(path: string, kind: FileEntry["kind"] = "file", extra: Partial<FileEntry> = {}): FileEntry {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return { name, path, kind, size: 0, mtimeMs: null, ignored: false, excluded: false, hidden: false, ...extra };
}
afterEach(() => {
  resetInspection();
  mock.scopes = [];
  mock.active = "/p/a.ts";
  mock.reads = [];
  mock.entries.clear();
  vi.useRealTimers();
});

it("reprojects completed results, counts and original severities without rerunning", async () => {
  const dispose = installInspectionProfileSync();
  try {
    profile({});
    await runInspection({ kind: "project", directory: "" }, "default");
    file();
    done();
    const excluded = new Set(["excluded"]);
    useInspection.setState({ excluded });
    profile({ severity: "warning" });
    expect(useInspection.getState().files.get("/p/a.ts")!.diagnostics[0]!.severity).toBe("warning");
    profile({ enabled: false });
    expect(useInspection.getState().files.size).toBe(0);
    expect(useInspection.getState().summary!.problems).toBe(0);
    profile({});
    expect(useInspection.getState().files.get("/p/a.ts")!.diagnostics[0]!.severity).toBe("error");
    expect(useInspection.getState().summary!.problems).toBe(1);
    expect(useInspection.getState().excluded).toBe(excluded);
    resetInspection();
    expect(useInspection.getState().rawFiles.size).toBe(0);
  } finally {
    dispose();
  }
});

it("retains initially disabled diagnostics and uses edits made during streaming", async () => {
  vi.useFakeTimers();
  const dispose = installInspectionProfileSync();
  try {
    profile({ enabled: false });
    await runInspection({ kind: "project", directory: "" }, "default");
    file();
    vi.advanceTimersByTime(150);
    expect(useInspection.getState().files.size).toBe(0);
    profile({ severity: "warning" });
    expect(useInspection.getState().files.size).toBe(1);
    file("/p/b.ts");
    done();
    expect([...useInspection.getState().files.values()].map((f) => f.diagnostics[0]!.severity)).toEqual([
      "warning",
      "warning",
    ]);
    expect(useInspection.getState().summary!.problems).toBe(2);
  } finally {
    dispose();
  }
});

it("reruns the file the results are for, not the file now active", async () => {
  mock.scopes = [];
  mock.active = "/p/a.ts";
  await runInspection({ kind: "file", directory: "" }, "default");
  mock.active = "/p/b.ts";
  rerunInspection();
  await vi.waitFor(() => expect(mock.scopes).toHaveLength(2));
  expect(mock.scopes).toEqual([
    { kind: "files", paths: ["/p/a.ts"] },
    { kind: "files", paths: ["/p/a.ts"] },
  ]);
  expect(useInspection.getState().scopeLabel).toBe("File /p/a.ts");
  expect(useInspection.getState().inspection).toBeNull();
  expect(useInspection.getState().mask).toBe("");
});

it("keeps only the chosen inspection and file mask, also when the profile changes", async () => {
  const dispose = installInspectionProfileSync();
  try {
    inspections({});
    await runInspection(
      { kind: "project", directory: "" },
      "default",
      { producer: "typescript-language-server", code: "2322" },
      "*.ts, !b.ts",
    );
    file("/p/a.ts", "src/a.ts", [diagnostic, otherDiagnostic]);
    file("/p/b.ts", "src/b.ts", [diagnostic]);
    file("/p/c.ts", "src/c.ts", [otherDiagnostic]);
    done();
    expect(useInspection.getState().scopeLabel).toBe("Project (*.ts, !b.ts)");
    expect(useInspection.getState()).toMatchObject({ total: 2, done: 2 });
    expect([...useInspection.getState().files.keys()]).toEqual(["/p/a.ts"]);
    expect(
      useInspection
        .getState()
        .files.get("/p/a.ts")!
        .diagnostics.map((d) => d.code),
    ).toEqual(["2322"]);
    expect(useInspection.getState().summary!.problems).toBe(1);
    inspections({ "lsp:typescript-language-server:2322": { severity: "warning" } });
    expect(useInspection.getState().files.get("/p/a.ts")!.diagnostics[0]!.severity).toBe("warning");
    expect(useInspection.getState().rawFiles.size).toBe(3);
    inspections({ "lsp:typescript-language-server:2322": { enabled: false, severity: "error" } });
    expect(useInspection.getState().files.size).toBe(1);
    expect(useInspection.getState().files.get("/p/a.ts")!.diagnostics[0]!.severity).toBe("error");
    expect(useInspection.getState().summary!.problems).toBe(1);
    inspections({});
    expect(
      useInspection
        .getState()
        .files.get("/p/a.ts")!
        .diagnostics.map((d) => d.code),
    ).toEqual(["2322"]);
    expect(useInspection.getState().summary!.problems).toBe(1);
  } finally {
    dispose();
  }
});

it("reruns Run Inspection by Name with the same inspection and mask", async () => {
  mock.scopes = [];
  await runInspection(
    { kind: "project", directory: "" },
    "default",
    { producer: "typescript-language-server", code: "2322" },
    "*.ts, !b.ts",
  );
  rerunInspection();
  await vi.waitFor(() => expect(mock.scopes).toHaveLength(2));
  expect(mock.scopes).toEqual([
    { kind: "pattern", pattern: "file:*.[tT][sS] && !(file:[bB].[tT][sS])" },
    { kind: "pattern", pattern: "file:*.[tT][sS] && !(file:[bB].[tT][sS])" },
  ]);
  expect(useInspection.getState().inspection).toEqual({
    producer: "typescript-language-server",
    code: "2322",
  });
  expect(useInspection.getState().mask).toBe("*.ts, !b.ts");
  file("/p/a.ts", "src/a.ts", [diagnostic, otherDiagnostic]);
  file("/p/b.ts", "src/b.ts", [diagnostic]);
  done();
  expect([...useInspection.getState().files.keys()]).toEqual(["/p/a.ts"]);
  expect(
    useInspection
      .getState()
      .files.get("/p/a.ts")!
      .diagnostics.map((d) => d.code),
  ).toEqual(["2322"]);
});

it("narrows project, file and custom scopes to the file mask", async () => {
  expect(await narrowScopeForMask({ kind: "project" }, "*.ts", "/p")).toEqual({
    kind: "pattern",
    pattern: "file:*.[tT][sS]",
  });
  expect(
    await narrowScopeForMask(
      { kind: "files", paths: ["/p/a.ts", "/p/b.py", "/p/c.TS", "/p/d.min.js"] },
      "*.ts, !*.min.js",
      "/p",
    ),
  ).toEqual({ kind: "files", paths: ["/p/a.ts", "/p/c.TS"] });
  expect(await narrowScopeForMask({ kind: "files", paths: ["C:\\p\\a.ts", "C:\\p\\b.py"] }, "*.ts", "C:\\p")).toEqual({
    kind: "files",
    paths: ["C:\\p\\a.ts"],
  });
  expect(await narrowScopeForMask({ kind: "pattern", pattern: "file:src//*" }, "*.ts", "/p")).toEqual({
    kind: "pattern",
    pattern: "(file:src//*) && (file:*.[tT][sS])",
  });
  expect(await narrowScopeForMask({ kind: "fileSet", set: "all" }, "*.ts", "/p")).toBeNull();
});

it("narrows a directory inside the project to a scope pattern", async () => {
  expect(await narrowScopeForMask({ kind: "directory", path: "/p/src/app" }, "*.ts", "/p")).toEqual({
    kind: "pattern",
    pattern: "(file:src/app//*) && (file:*.[tT][sS])",
  });
  expect(await narrowScopeForMask({ kind: "directory", path: "/p" }, "*.ts", "/p")).toEqual({
    kind: "pattern",
    pattern: "file:*.[tT][sS]",
  });
  expect(await narrowScopeForMask({ kind: "directory", path: "/p/src (old)" }, "*.ts", "/p")).toEqual({
    kind: "pattern",
    pattern: "(file:src \\(old\\)//*) && (file:*.[tT][sS])",
  });
  expect(await narrowScopeForMask({ kind: "directory", path: "C:\\p\\src" }, "*.ts", "C:\\p")).toEqual({
    kind: "pattern",
    pattern: "(file:src//*) && (file:*.[tT][sS])",
  });
});

it("narrows a directory scope passed to the backend", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  try {
    await runInspection({ kind: "directory", directory: "/p/src" }, "default", null, "*.ts");
    expect(mock.scopes).toEqual([{ kind: "pattern", pattern: "(file:src//*) && (file:*.[tT][sS])" }]);
  } finally {
    useProject.setState({ project: null });
  }
});

it("lists a directory outside the project and filters it with the mask", async () => {
  mock.entries.set("/out/tree", [
    fsEntry("/out/tree/a.ts"),
    fsEntry("/out/tree/b.py"),
    fsEntry("/out/tree/sub", "dir"),
    fsEntry("/out/tree/ignored", "dir", { ignored: true }),
    fsEntry("/out/tree/excluded", "dir", { excluded: true }),
    fsEntry("/out/tree/link.ts", "symlink"),
    fsEntry("/out/tree/.git", "dir"),
  ]);
  mock.entries.set("/out/tree/sub", [fsEntry("/out/tree/sub/c.TS"), fsEntry("/out/tree/sub/d.min.js")]);
  expect(await narrowScopeForMask({ kind: "directory", path: "/out/tree" }, "*.ts, !*.min.js", "/p")).toEqual({
    kind: "files",
    paths: ["/out/tree/a.ts", "/out/tree/sub/c.TS"],
  });
  expect(mock.reads).toEqual(["/out/tree", "/out/tree/sub"]);
});

it("skips unreadable subdirectories and falls back when the directory root cannot be read", async () => {
  mock.entries.set("/out/tree", [fsEntry("/out/tree/a.ts"), fsEntry("/out/tree/bad", "dir")]);
  expect(await narrowScopeForMask({ kind: "directory", path: "/out/tree" }, "*.ts", "/p")).toEqual({
    kind: "files",
    paths: ["/out/tree/a.ts"],
  });
  expect(mock.reads).toEqual(["/out/tree", "/out/tree/bad"]);
  expect(await narrowScopeForMask({ kind: "directory", path: "/out/missing" }, "*.ts", "/p")).toBeNull();
});

it("reports only the mask-filtered problems when the scope cannot be narrowed on the backend", async () => {
  inspections({});
  useProject.setState({ project: { root: "/p" } as never });
  try {
    await runInspection({ kind: "directory", directory: "/out/tree" }, "default", null, "*.ts");
    expect(mock.scopes).toEqual([{ kind: "directory", path: "/out/tree" }]);
    expect(useInspection.getState().maskFallback).toBe(true);
    started(3);
    expect(useInspection.getState()).toMatchObject({ total: 0, done: 0 });
    file("/out/tree/a.ts", "a.ts", [diagnostic]);
    file("/out/tree/b.py", "b.py", [diagnostic]);
    file("/out/tree/c.ts", "c.ts", [otherDiagnostic]);
    expect(useInspection.getState()).toMatchObject({ total: 0, done: 2 });
    // The backend summary covers the broad scope, so the view reports only the filtered problems.
    done({ files: 7, skipped: 4, failed: 1, problems: 5 });
    expect(useInspection.getState().maskFallback).toBe(true);
    expect(useInspection.getState().summary).toMatchObject({ problems: 2, files: 7, skipped: 4, failed: 1 });
    expect([...useInspection.getState().files.keys()]).toEqual(["/out/tree/a.ts", "/out/tree/c.ts"]);
    expect(useInspection.getState()).toMatchObject({ total: 0, done: 2 });
  } finally {
    useProject.setState({ project: null });
  }
});

it("scopes progress and summary to the files matching the mask", async () => {
  inspections({});
  await runInspection(
    { kind: "project", directory: "" },
    "default",
    { producer: "typescript-language-server", code: "2322" },
    "*.ts",
  );
  expect(mock.scopes).toEqual([{ kind: "pattern", pattern: "file:*.[tT][sS]" }]);
  started(3);
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 0 });
  file("/p/a.ts", "src/a.ts", [diagnostic, otherDiagnostic]);
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 1 });
  file("/p/b.py", "src/b.py", [diagnostic]);
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 1 });
  file("/p/c.ts", "src/c.ts", []);
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 2 });
  file("/p/d.ts", "src/d.ts", []);
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 3 });
  // The backend counts a mask-matching file no server serves as skipped, and c.ts as failed.
  done({ files: 1, skipped: 2, failed: 1, problems: 2 });
  expect(useInspection.getState()).toMatchObject({ total: 3, done: 3 });
  expect(useInspection.getState().summary).toMatchObject({ files: 1, problems: 1, skipped: 2, failed: 1 });
  expect([...useInspection.getState().files.keys()]).toEqual(["/p/a.ts"]);
});

it("starts every run with groups at the default depth", async () => {
  useInspection.setState({ expandAll: false, toggled: new Map([["kind\u0000ts(2322)", true]]) });
  await runInspection({ kind: "project", directory: "" }, "default");
  expect(useInspection.getState().expandAll).toBeNull();
  expect(useInspection.getState().toggled.size).toBe(0);
});

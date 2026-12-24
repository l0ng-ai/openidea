import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import type { BuildModel, JavaLaunchInfo } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { activate, consoleModules, moduleOf } from "./index";

const ipc = vi.hoisted(() => ({
  buildModel: vi.fn(),
  javaResolveLaunch: vi.fn(),
  javaJshell: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok", data: null })),
}));
const pick = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...m, commands: { ...m.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/workbench/inputDialogs", () => ({ pickItems: pick }));

const ok = <T>(data: T) => ({ status: "ok", data });
const maven = (dir: string, displayName: string, packaging = "jar") => ({
  dir,
  displayName,
  artifactId: displayName,
  packaging,
  dependencies: [],
  plugins: [],
});
const gradle = (dir: string, name: string) => ({ dir, name, tasks: [] });
const model = (m: unknown[], g: unknown[] = []) =>
  ({
    maven: m.length ? { projects: m } : null,
    gradle: g.length ? [{ projects: g }] : [],
    sbt: [],
  }) as never as BuildModel;
const MULTI = model([maven("", "shop", "pom"), maven("core", "shop-core"), maven("core/api", "shop-api")]);

const launch = (over: Partial<JavaLaunchInfo> = {}) =>
  ({
    build: "succeeded",
    classPaths: ["/p/target/classes", "/m2/gson.jar"],
    modulePaths: [],
    pathListSeparator: ":",
    javaExec: "/jdk/bin/java",
    errors: [],
    errorCount: 0,
    hints: [],
    ...over,
  }) as unknown as JavaLaunchInfo;

const opened: unknown[] = [];
const notes: { level: string; title: string; body?: unknown }[] = [];
let cleanup: (() => void)[] = [];

function edit(path: string) {
  const handle = {
    view: { state: EditorState.create({ doc: "" }) },
    ctx: { path, language: "java" },
  } as unknown as TextEditorHandle;
  _addEditor(handle);
  _setActiveEditor(handle);
  cleanup.push(() => {
    _removeEditor(handle);
    _setActiveEditor(null);
  });
}
const project = (root: string) => useProject.setState({ project: { root, name: "shop" } as never });
const run = () => executeAction("java.jshellConsole");

beforeEach(() => {
  vi.clearAllMocks();
  opened.length = notes.length = 0;
  ipc.buildModel.mockResolvedValue(ok(model([maven("", "shop")])));
  ipc.javaResolveLaunch.mockResolvedValue(ok(launch()));
  ipc.javaJshell.mockImplementation(async (java: string, classPaths: string[]) =>
    ok({ program: java.replace("java", "jshell"), classPath: classPaths.join(":") }),
  );
  provideNotificationService({ notify: (n: (typeof notes)[number]) => void notes.push(n) } as never);
  project("/p");
  setContext("projectOpen", true);
  cleanup = [
    activate(),
    registerActions([
      { id: "terminal.runCommand", title: "Run", category: "Terminal", run: ({ arg }) => void opened.push(arg) },
    ]),
  ];
});
afterEach(() => {
  for (const fn of cleanup.reverse()) fn();
  useProject.setState({ project: null });
  setContext("projectOpen", false);
});

describe("JShell Console", () => {
  it("runs the module JDK's jshell in a terminal tab with the module's classpath", async () => {
    await run();
    expect(ipc.javaResolveLaunch.mock.calls[0]!.slice(0, 4)).toEqual(["", false, false, "automatic"]);
    expect(opened).toEqual([
      {
        program: "/jdk/bin/jshell",
        args: ["--class-path", "/p/target/classes:/m2/gson.jar"],
        name: "JShell (shop)",
        cwd: "/p",
        keepOpen: true,
      },
    ]);
    expect(pick).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("joins the module path of a module with module-info.java, each entry once", async () => {
    ipc.javaResolveLaunch.mockResolvedValue(
      ok(launch({ classPaths: ["/m2/a.jar"], modulePaths: ["/p/classes", "/m2/a.jar"] })),
    );
    await run();
    expect(ipc.javaJshell).toHaveBeenCalledWith("/jdk/bin/java", ["/m2/a.jar", "/p/classes"]);
    ipc.javaResolveLaunch.mockResolvedValue(ok(launch({ classPaths: [], modulePaths: ["/p/classes"] })));
    await run();
    expect(ipc.javaJshell).toHaveBeenLastCalledWith("/jdk/bin/java", ["/p/classes"]);
    expect(opened).toHaveLength(2);
  });

  it("opens nothing when the module's classpath is unknown", async () => {
    ipc.javaResolveLaunch.mockResolvedValue(ok(launch({ classPaths: [] })));
    await run();
    expect(opened).toEqual([]);
    expect(notes[0]!.body).toContain("The classpath is empty");
  });

  it("without a Maven or Gradle build takes the folder above the file's src", async () => {
    ipc.buildModel.mockResolvedValue(ok(model([])));
    await run();
    edit("/p/core/src/main/java/a/A.java");
    await run();
    expect(ipc.javaResolveLaunch.mock.calls.map((c) => c[0])).toEqual(["", "core"]);
    expect(opened).toMatchObject([{ name: "JShell (shop)" }, { name: "JShell (core)" }]);
  });

  it("starts without --class-path when the module has nothing compiled", async () => {
    ipc.javaJshell.mockResolvedValue(ok({ program: "/jdk/bin/jshell", classPath: "" }));
    await run();
    expect(opened).toMatchObject([{ args: [] }]);
  });

  it("uses the module of the active file", async () => {
    ipc.buildModel.mockResolvedValue(ok(MULTI));
    edit("/p/core/api/src/main/java/a/A.java");
    await run();
    expect(ipc.javaResolveLaunch.mock.calls[0]![0]).toBe("core/api");
    expect(opened).toMatchObject([{ name: "JShell (shop-api)" }]);
    expect(pick).not.toHaveBeenCalled();
  });

  it("asks for the module when the active file has none, and stops when the question is cancelled", async () => {
    ipc.buildModel.mockResolvedValue(ok(MULTI));
    edit("/p/README.md");
    pick.mockResolvedValueOnce(["core"]).mockResolvedValueOnce(null);
    await run();
    expect(pick.mock.calls[0]![0].items).toEqual([
      { key: "core", label: "shop-core", description: "core" },
      { key: "core/api", label: "shop-api", description: "core/api" },
    ]);
    expect(ipc.javaResolveLaunch.mock.calls[0]![0]).toBe("core");
    await run();
    expect(ipc.javaResolveLaunch).toHaveBeenCalledOnce();
    expect(opened).toHaveLength(1);
  });

  it("explains a JDK without jshell, or no JDK, instead of opening a tab", async () => {
    ipc.javaJshell.mockResolvedValue(ok(null));
    ipc.javaResolveLaunch
      .mockResolvedValueOnce(ok(launch({ javaExec: "/jdk8/bin/java" })))
      .mockResolvedValueOnce(ok(launch({ javaExec: "java" })));
    await run();
    await run();
    expect(opened).toEqual([]);
    expect(notes.map((n) => n.title)).toEqual(Array(2).fill("JShell Console needs JDK 9 or later"));
    expect(notes[0]!.body).toContain("/jdk8/bin/java");
    expect(notes[1]!.body).toContain("No JDK was found");
  });

  it("stops when every installed JDK is older than the module's Java version", async () => {
    const hint = "This project targets Java 25: it needs JDK 25 or newer (found JDK 17).";
    ipc.javaResolveLaunch.mockResolvedValue(ok(launch({ hints: ["Another hint", hint] })));
    await run();
    expect(opened).toEqual([]);
    expect(notes).toMatchObject([{ level: "error", body: hint }]);
  });

  it("shows the compile errors of a failed build and opens nothing", async () => {
    const errors = [{ path: "/p/src/A.java", line: 3, column: 5, message: "';' expected" }];
    ipc.javaResolveLaunch.mockResolvedValue(ok(launch({ build: "withErrors", errors, errorCount: 1 })));
    await run();
    expect(opened).toEqual([]);
    expect(notes).toMatchObject([{ level: "error", title: "Couldn't open the JShell Console" }]);
    expect(notes[0]!.body).toContain("/p/src/A.java:3:5: error: ';' expected");
  });

  it("says nothing when the build is cancelled", async () => {
    ipc.javaResolveLaunch.mockResolvedValue({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
    await run();
    expect(opened).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("opens no tab in another project opened during the build", async () => {
    ipc.javaResolveLaunch.mockImplementation(async () => {
      project("/other");
      return ok(launch());
    });
    await run();
    expect(opened).toEqual([]);
    expect(notes).toEqual([]);
  });
});

describe("console modules", () => {
  it("leaves out pom packaging unless there is nothing else, and names modules like the build does", () => {
    expect(consoleModules(MULTI, "p").map((m) => m.name)).toEqual(["shop-core", "shop-api"]);
    expect(consoleModules(model([maven("", "dist", "pom")]), "p")).toEqual([{ dir: "", name: "dist" }]);
    expect(consoleModules(model([], [gradle("", ""), gradle("libs/a", "")]), "p").map((m) => m.name)).toEqual([
      "p",
      "a",
    ]);
    expect(consoleModules(model([]), "p")).toEqual([]);
  });

  it("finds the innermost module of a file", () => {
    const modules = ["", "core", "core/api", "/w/ext"].map((dir) => ({ dir, name: dir }));
    const of = (file: string | null) => moduleOf(file, modules)?.dir;
    expect(of("core/api/src/A.java")).toBe("core/api");
    expect(of("core-old/src/A.java")).toBeUndefined();
    expect(of("/w/ext/src/A.java")).toBe("/w/ext");
    expect(of("src/main/java/A.java")).toBe("");
    expect(of("build.gradle")).toBeUndefined();
    expect(of(null)).toBeUndefined();
    expect(moduleOf(null, modules.slice(1, 2))?.dir).toBe("core");
  });
});

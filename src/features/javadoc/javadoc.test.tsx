import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import type { JavaLaunchInfo } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { DEFAULT_PROJECT_STRUCTURE, type RootFolder } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { provideNotificationService } from "@/workbench/contributions";
import { useTasks } from "@/workbench/tasks";
import { JavadocDialogHost } from "./JavadocDialog";
import { activate } from "./index";
import { javadocOptions, moduleSources, rememberJavadocOptions } from "./model";

const ipc = vi.hoisted(() => ({
  buildModel: vi.fn(),
  javaResolveLaunch: vi.fn(),
  javaJavadoc: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok", data: null })),
}));
const choose = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...m, commands: { ...m.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/choosePath", () => ({ choosePath: choose }));

const ok = <T,>(data: T) => ({ status: "ok", data });
const maven = (dir: string, packaging = "jar") => ({
  dir,
  displayName: dir || "shop",
  artifactId: dir || "shop",
  packaging,
  dependencies: [],
  plugins: [],
});
const info = (over: Partial<JavaLaunchInfo> = {}) =>
  ({
    build: "succeeded",
    classPaths: ["/p/core/target/classes"],
    modulePaths: [],
    pathListSeparator: ":",
    javaExec: "/jdk/bin/java",
    errors: [],
    errorCount: 0,
    hints: [],
    ...over,
  }) as unknown as JavaLaunchInfo;
const root = (path: string, kind: RootFolder["kind"] = "source", detectedFrom: string | null = null): RootFolder => ({
  path,
  kind,
  detectedFrom,
});

interface Run {
  config: { name: string; command: string; args: string[] };
  onExit: (code: number | null) => void;
}
const runs: Run[] = [];
const browsed: unknown[] = [];
const notes: { level: string; title: string; body?: unknown }[] = [];
let cleanup: (() => void)[] = [];

const project = (path: string) => useProject.setState({ project: { root: path, name: "shop" } as never });
const field = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });
const generateButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Generate" });
async function open() {
  await act(() => executeAction("java.generateJavadoc"));
}
async function generate(output = "/docs/api") {
  await open();
  fireEvent.change(field("Output directory"), { target: { value: output } });
  fireEvent.click(generateButton());
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  runs.length = browsed.length = notes.length = 0;
  ipc.buildModel.mockResolvedValue(
    ok({ maven: { projects: [maven("", "pom"), maven("api"), maven("core")] }, gradle: [], sbt: [] }),
  );
  ipc.javaResolveLaunch.mockResolvedValue(ok(info()));
  ipc.javaJavadoc.mockImplementation(async ({ args, output }: { args: string[]; output: string }) =>
    ok({ program: "/jdk/bin/javadoc", args: [...args, "@/tmp/a"], sources: 2, index: `${output}/index.html` }),
  );
  provideNotificationService({ notify: (n: (typeof notes)[number]) => void notes.push(n) } as never);
  project("/p");
  useProjectRoots.setState({
    root: "/p",
    detected: [
      root("api/src/main/java", "source", "api/pom.xml"),
      root("core/src/main/java", "source", "core/pom.xml"),
      root("core/src/test/java", "test", "core/pom.xml"),
    ],
    attached: [],
  });
  setContext("projectOpen", true);
  const editor = {
    view: { state: EditorState.create({ doc: "" }) },
    ctx: { path: "/p/core/src/main/java/a/A.java", language: "java" },
  } as unknown as TextEditorHandle;
  _addEditor(editor);
  _setActiveEditor(editor);
  cleanup = [
    activate(),
    registerActions([
      { id: "run.runConfig", title: "Run", category: "Run", run: ({ arg }) => void runs.push(arg as Run) },
      { id: "web.openInBrowser", title: "Open", category: "Web", run: ({ arg }) => void browsed.push(arg) },
    ]),
    () => {
      _removeEditor(editor);
      _setActiveEditor(null);
    },
  ];
  render(<JavadocDialogHost />);
});
afterEach(() => {
  act(() => {
    for (const fn of cleanup.reverse()) fn();
    useProject.setState({ project: null });
  });
  useProjectRoots.setState({ root: null, detected: [], attached: [] });
  setContext("projectOpen", false);
});

describe("Generate Javadoc", () => {
  it("runs the JDK's javadoc on the active file's module and opens the pages once it succeeds", async () => {
    await open();
    expect(screen.getByRole("button", { name: "Module" })).toHaveTextContent("core");
    expect(generateButton()).toBeDisabled();
    fireEvent.change(field("Output directory"), { target: { value: " /docs/api " } });
    fireEvent.change(field("Command line arguments"), { target: { value: '-Xdoclint:none -windowtitle "My API"' } });
    fireEvent.click(generateButton());
    await waitFor(() => expect(runs).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Built without an error check, with the `provided` dependencies.
    const [module, test, , policy, , provided] = ipc.javaResolveLaunch.mock.calls[0]!;
    expect([module, test, policy, provided]).toEqual(["core", false, "makeAndContinueOnErrors", true]);
    expect(ipc.javaJavadoc.mock.calls[0]![0]).toEqual({
      module: "core",
      test: false,
      java: "/jdk/bin/java",
      classPaths: ["/p/core/target/classes"],
      modulePaths: [],
      sourceRoots: ["core/src/main/java"],
      excluded: [],
      output: "/docs/api",
      args: ["-protected", "-Xdoclint:none", "-windowtitle", "My API"],
    });
    expect(runs[0]!.config).toMatchObject({ name: "Javadoc (core)", command: "/jdk/bin/javadoc" });
    expect(runs[0]!.config.args.at(-1)).toBe("@/tmp/a");
    expect(browsed).toEqual([]);
    runs[0]!.onExit(0);
    expect(browsed).toEqual([{ path: "/docs/api/index.html" }]);
    expect(notes).toEqual([]);
  });

  it("opens nothing after a failed or stopped run, or without the option", async () => {
    await generate();
    await waitFor(() => expect(runs).toHaveLength(1));
    runs[0]!.onExit(1);
    runs[0]!.onExit(null);
    await open();
    fireEvent.click(screen.getByRole("checkbox", { name: "Open generated documentation in browser" }));
    fireEvent.click(generateButton());
    await waitFor(() => expect(runs).toHaveLength(2));
    runs[1]!.onExit(0);
    expect(browsed).toEqual([]);
  });

  it("documents the tests with the test classpath, and remembers the options for the project", async () => {
    await open();
    fireEvent.click(screen.getByRole("checkbox", { name: "Include test sources" }));
    choose.mockResolvedValue("/picked");
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(field("Output directory")).toHaveValue("/picked"));
    fireEvent.click(generateButton());
    await waitFor(() => expect(runs).toHaveLength(1));
    expect(ipc.javaResolveLaunch.mock.calls[0]![1]).toBe(true);
    expect(ipc.javaJavadoc.mock.calls[0]![0]).toMatchObject({
      test: true,
      sourceRoots: ["core/src/main/java", "core/src/test/java"],
    });
    await open();
    expect(field("Output directory")).toHaveValue("/picked");
    expect(screen.getByRole("checkbox", { name: "Include test sources" })).toBeChecked();
    expect(javadocOptions("/other").output).toBe("");
  });

  it("explains a JDK without javadoc and a module without Java files", async () => {
    ipc.javaJavadoc.mockResolvedValueOnce(ok(null));
    await generate();
    await waitFor(() => expect(notes).toHaveLength(1));
    ipc.javaJavadoc.mockResolvedValueOnce(ok({ program: "", args: [], sources: 0, index: "" }));
    await generate();
    await waitFor(() => expect(notes).toHaveLength(2));
    expect(notes[0]).toMatchObject({ level: "error", title: "Generate Javadoc needs a JDK" });
    expect(notes[0]!.body).toContain("/jdk/bin/java");
    expect(notes[1]).toMatchObject({ level: "warning", title: "No Java sources to document" });
    expect(runs).toEqual([]);
  });

  it("documents a module with compile errors, but not one no installed JDK can read", async () => {
    ipc.javaResolveLaunch.mockResolvedValueOnce(ok(info({ build: "withErrors", errorCount: 1 })));
    await generate();
    await waitFor(() => expect(runs).toHaveLength(1));
    const hint = "This project targets Java 25: it needs JDK 25 or newer (found JDK 17).";
    ipc.javaResolveLaunch.mockResolvedValueOnce(ok(info({ hints: [hint] })));
    await generate();
    await waitFor(() => expect(notes).toMatchObject([{ level: "error", body: hint }]));
    expect(runs).toHaveLength(1);
  });

  it("documents a Java module that has everything on the module path", async () => {
    ipc.javaResolveLaunch.mockResolvedValue(ok(info({ classPaths: [], modulePaths: ["/p/core/target/classes"] })));
    await generate();
    await waitFor(() => expect(runs).toHaveLength(1));
    expect(ipc.javaJavadoc.mock.calls[0]![0]).toMatchObject({
      classPaths: [],
      modulePaths: ["/p/core/target/classes"],
    });
    expect(notes).toEqual([]);
  });

  it("shows a long preparation in the status bar and stops it there", async () => {
    let answer!: (result: unknown) => void;
    ipc.javaJavadoc.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await generate();
    const task = () => useTasks.getState().tasks.find((t) => !t.done && t.title === "Preparing Javadoc (core)");
    await waitFor(() => expect(task()).toBeDefined(), { timeout: 3000 });
    task()!.cancel!();
    expect(ipc.cancelRequest).toHaveBeenCalledWith(ipc.javaJavadoc.mock.calls[0]![1]);
    answer({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
    await waitFor(() => expect(task()).toBeUndefined());
    expect(notes).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("runs nothing in another project opened during the build", async () => {
    ipc.javaResolveLaunch.mockImplementation(async () => {
      act(() => project("/other"));
      return ok(info());
    });
    await generate();
    await waitFor(() => expect(ipc.javaResolveLaunch).toHaveBeenCalled());
    await act(async () => {});
    expect(ipc.javaJavadoc).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });
});

describe("Javadoc sources", () => {
  const modules = ["", "core", "core/api"].map((dir) => ({ dir, name: dir }));

  it("takes the folders of the module alone and leaves out what is nested in them", () => {
    const roots = [
      root("src"),
      root("src/gen", "excluded"),
      root("src/it", "test"),
      root("core/src"),
      root("core/api/src"),
      root("shared", "source", "core/pom.xml"),
    ];
    expect(moduleSources("", modules, false, roots)).toEqual({
      sourceRoots: ["src"],
      excluded: ["src/gen", "src/it"],
    });
    expect(moduleSources("", modules, true, roots)).toEqual({ sourceRoots: ["src", "src/it"], excluded: ["src/gen"] });
    expect(moduleSources("core", modules, false, roots).sourceRoots).toEqual(["core/src", "shared"]);
  });

  it("leaves nested modules out of a project whose root folder is a source folder", () => {
    const roots = [root(""), root("core/src")];
    expect(moduleSources("", modules, false, roots)).toEqual({ sourceRoots: [""], excluded: ["core/src"] });
  });

  it("keeps the folders of an attached project apart from the open project's modules", () => {
    useProjectRoots.setState({
      root: "/p",
      detected: [root("core/src", "source", "core/pom.xml")],
      attached: [
        {
          root: "/ext",
          detected: [root("core/src", "source", "core/pom.xml"), root("src", "source", "pom.xml")],
          structure: DEFAULT_PROJECT_STRUCTURE,
        },
      ] as never,
    });
    const all = [...modules, { dir: "/ext", name: "ext" }];
    expect(moduleSources("core", all, false).sourceRoots).toEqual(["core/src"]);
    expect(moduleSources("", all, false).sourceRoots).toEqual([]);
    expect(moduleSources("/ext", all, false).sourceRoots).toContain("/ext/src");
  });

  it("falls back to the defaults for options it can't read", () => {
    rememberJavadocOptions("/p", { visibility: "secret", output: "/o", open: "yes" } as never);
    expect(javadocOptions("/p")).toEqual({ output: "/o", visibility: "protected", tests: false, args: "", open: true });
  });
});

import { EditorState } from "@codemirror/state";
import { afterEach, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { DEFAULT_EXTERNAL_TOOL, EXTERNAL_TOOL_MACROS } from "@/platform/workflowSettings";
import { externalToolConfig, runExternalTool } from "./externalTools";
import { runBeforeLaunch } from "./beforeLaunch";

const mock = vi.hoisted(() => ({
  prompt: vi.fn(),
  start: vi.fn(),
  remote: false,
  notify: vi.fn(),
  encodings: {} as Record<string, string>,
}));
vi.mock("./dialogs", () => ({ promptValue: mock.prompt }));
vi.mock("./store", async (orig) => ({ ...(await orig<typeof import("./store")>()), startRun: mock.start }));
vi.mock("@/platform/remote", async (orig) => ({
  ...(await orig<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => mock.remote,
}));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mock.notify }),
  maybeEditorService: () => ({ openEncoding: (file: string) => mock.encodings[file] }),
}));
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  activeEditor: () => ({ ctx: { path }, view: { state } }),
}));
vi.mock("@/platform/clipboard", async (orig) => ({
  ...(await orig<typeof import("@/platform/clipboard")>()),
  readClipboardPlainText: async () => "clip words",
}));
vi.mock("@/platform/dialog", () => ({ open: async () => "/some file" }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home", tempDir: async () => "/tmp" }));
vi.mock("@/platform/javaLaunch", async (orig) => ({
  ...(await orig<typeof import("@/platform/javaLaunch")>()),
  resolveJavaLaunch: async () => ({
    outputDirs: ["/p/app/target/classes"],
    classPaths: ["classes", "lib.jar"],
    pathListSeparator: ":",
    javaHome: "/jdk",
  }),
}));
const path = "/p/app/src/main/java/demo/lib/A.java";
const state = EditorState.create({ doc: "package demo.lib;\nclass A {}", selection: { anchor: 1, head: 20 } });
const tool = {
  ...DEFAULT_EXTERNAL_TOOL,
  id: "audit",
  name: "Audit",
  program: "$PROJECT_DIR$/tool",
  arguments: "$FileClass$",
  workingDirectory: "$ContentRoot$",
};
function setup() {
  useProject.setState({ project: { root: "/p", name: "demo" } as never, settings: { externalTools: [tool] } as never });
  mock.encodings = { [path]: "utf-8" };
  vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
    status: "ok",
    data: paths.map((p) => (p === "/p/app/pom.xml" ? "<project/>" : null)),
  }));
  mock.prompt.mockImplementation(async (label: string, initial: string, secret: boolean) =>
    secret ? "masked" : initial || label,
  );
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mock.remote = false;
  useProject.setState({ project: null, settings: null });
  mock.encodings = {};
});
it("resolves every external tool menu entry including parameterized and remote macros", async () => {
  setup();
  const keys = EXTERNAL_TOOL_MACROS.map((m) => m.name).filter((m) => m !== "$RemoteProjectFileDir$");
  const args = keys
    .join(" ")
    .replace("(dir)", "(java)")
    .replace("(path)", String.raw`(C:\my dir\a)`);
  const result = await externalToolConfig({ ...tool, arguments: args });
  expect(mock.notify.mock.calls).toEqual([]);
  expect(result?.args).toHaveLength(keys.length);
  const resolved = Object.fromEntries(keys.map((k, i) => [k.slice(1, -1), result?.args[i]]));
  expect(resolved).toEqual({
    FilePath: path,
    FileDir: "/p/app/src/main/java/demo/lib",
    FileName: "A.java",
    FileNameWithoutExtension: "A",
    FileExt: "java",
    FileFQPackage: "demo.lib",
    ModuleFileDir: "/p/app",
    FileRelativePath: "app/src/main/java/demo/lib/A.java",
    FileDirRelativeToProjectRoot: "app/src/main/java/demo/lib",
    ProjectFileDir: "/p",
    ProjectName: "demo",
    LineNumber: "2",
    ColumnNumber: "3",
    SelectedText: state.sliceDoc(1, 20),
    Prompt: "Audit",
    WORKSPACE_DIR: "/p",
    PROJECT_DIR: "/p",
    USER_HOME: "/home",
    FILE: path,
    AffectedModuleNames: "app",
    Classpath: "classes:lib.jar",
    ClasspathEntry: "/p/app/target/classes",
    ClipboardContent: "clip words",
    ContentRoot: "/p/app",
    FileClass: "demo.lib.A",
    FileDirName: "lib",
    "FileDirPathFromParent(dir)": "demo/lib",
    FileDirRelativeToSourcepath: "demo/lib",
    FileEncoding: "UTF-8",
    FileNameWithoutAllExtensions: "A",
    FilePackage: "lib",
    FileParentDir: "/p/app/src/main/java/demo",
    FilePathRelativeToProjectRoot: "src/main/java/demo/lib/A.java",
    FilePathRelativeToSourcepath: "demo/lib/A.java",
    FilePrompt: "/some file",
    FileRelativeDir: "app/src/main/java/demo/lib",
    IsMake: "false",
    JavaDocPath: "/p/app/target/site/apidocs",
    JDKPath: "/jdk",
    ModuleFilePath: "/p/app/pom.xml",
    ModuleName: "app",
    ModuleSdkPath: "/jdk",
    ModuleSourcePath: "/p/app/src/main/java",
    OSName: usePlatform.getState().os === "macos" ? "mac" : usePlatform.getState().os,
    OutputPath: "/p/app/target/classes",
    Password: "masked",
    Projectpath: "/p/app/src/main/java",
    SelectionEndColumn: "3",
    SelectionEndLine: "2",
    SelectionStartColumn: "2",
    SelectionStartLine: "1",
    Sourcepath: "/p/app/src/main/java",
    SourcepathEntry: "/p/app/src/main/java",
    TempDir: "/tmp",
    "UnixSeparators(path)": "C:/my dir/a",
    MODULE_DIR: "/p/app",
    MODULE_WORKING_DIR: "/p/app",
  });
  mock.remote = true;
  expect((await externalToolConfig({ ...tool, arguments: "$RemoteProjectFileDir$" }))?.args).toEqual(["/p"]);
});
it("keeps prompt values intact, reuses repeated prompts and cancels before launch", async () => {
  setup();
  const args = "$Prompt:Full name:Alice Smith$ $Password:API token$ $Password:API token$";
  expect(await externalToolConfig({ ...tool, arguments: args })).toMatchObject({
    args: ["Alice Smith", "masked", "masked"],
    params: { sensitiveArguments: "true" },
  });
  expect(mock.prompt).toHaveBeenCalledTimes(2);
  mock.prompt.mockResolvedValueOnce(null);
  await runExternalTool({ ...tool, arguments: args });
  await runExternalTool({ ...tool, arguments: "$UnknownMacro$" });
  expect(mock.start).not.toHaveBeenCalled();
  expect(mock.notify).toHaveBeenCalledOnce();
});
it("resolves nested paths and reads the BOM of a closed file without opening it", async () => {
  setup();
  mock.encodings = {};
  vi.spyOn(commands, "fsReadRange").mockResolvedValue({ status: "ok", data: { offset: 0, total: 5, data: "//5B" } });
  const config = await externalToolConfig({
    ...tool,
    arguments: "$UnixSeparators($ModuleFileDir$\\foo bar)$ $FileParentDir(java)$ $FileEncoding$",
  });
  expect(config?.args).toEqual(["/p/app/foo bar", "/p/app/src/main", "UTF-16LE"]);
});

it("passes the same expanded configuration to direct and before-launch runs", async () => {
  setup();
  mock.start.mockResolvedValue(null);
  await runExternalTool(tool);
  const config = await externalToolConfig(tool);
  await runBeforeLaunch({ ...config!, beforeLaunch: [{ kind: "tool", target: "audit" }] }, []);
  expect(mock.start).toHaveBeenCalledTimes(2);
  for (const [run] of mock.start.mock.calls)
    expect(run).toMatchObject({ command: "/p/tool", args: ["demo.lib.A"], cwd: "/p/app" });
});

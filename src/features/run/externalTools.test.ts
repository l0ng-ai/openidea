import { EditorSelection, EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { DEFAULT_EXTERNAL_TOOL } from "@/platform/workflowSettings";
import { clearProjectViewLead, menuGroupItems, setProjectViewLead } from "@/workbench/contributions";
import { externalToolConfig, externalToolMenuItems, registerExternalTools, toolOutputFilters } from "./externalTools";

const editor = vi.hoisted(() => ({ current: null as unknown }));
const startRun = vi.hoisted(() => vi.fn());
vi.mock("@/editor/api", () => ({ activeEditor: () => editor.current }));
vi.mock("./store", async (orig) => ({ ...(await orig<typeof import("./store")>()), startRun }));

// Editor on A.java, caret on line 2 with "two" selected.
function openA() {
  const doc = "one\ntwo\n";
  const state = EditorState.create({ doc, selection: EditorSelection.single(4, 7) });
  editor.current = { ctx: { path: "/p/src/A.java" }, view: { state } };
}

const tool = {
  ...DEFAULT_EXTERNAL_TOOL,
  id: "t",
  name: "Echo",
  program: "echo",
  arguments:
    "$FilePath$ $FileDir$ $FileName$ $FileNameWithoutExtension$ $FileExt$ $FileRelativePath$ " +
    "$FileDirRelativeToProjectRoot$ L$LineNumber$ C$ColumnNumber$ S$SelectedText$",
};

const argsFor = async () => (await externalToolConfig(tool))?.args;

describe("external tool macros", () => {
  beforeEach(() => {
    useProject.setState({ project: { root: "/p", name: "demo" } as never });
    setContext("editorFocus", false);
    openA();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearProjectViewLead();
    editor.current = null;
    useProject.setState({ project: null });
  });

  it("expands the Scala package and nearest Maven module in arguments and cwd", async () => {
    const module = "/p/data-center/topr";
    const path = module + "/src/main/java/com/hdc/topr/driver/TopRDriver.scala";
    const state = EditorState.create({ doc: "/* package old */\npackage com.hdc.topr.driver" });
    editor.current = { ctx: { path }, view: { state } };
    vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => ([module + "/pom.xml", "/p/data-center/pom.xml"].includes(p) ? "<project/>" : null)),
    }));
    const config = await externalToolConfig({
      ...tool,
      arguments: '"$FileFQPackage$.$FileNameWithoutExtension$" "$FilePath$" "$ModuleFileDir$"',
      workingDirectory: "$ModuleFileDir$",
    });
    expect(config?.args).toEqual(["com.hdc.topr.driver.TopRDriver", path, module]);
    expect(config?.cwd).toBe(module);
  });

  it("reads the selected Java file and falls back to the project root", async () => {
    setProjectViewLead({ path: "/p/lib/B.java", dir: false });
    vi.spyOn(commands, "fsReadText").mockResolvedValue({ status: "ok", data: "// package wrong;\npackage demo.lib;" });
    vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map(() => null),
    }));
    expect((await externalToolConfig({ ...tool, arguments: "$FileFQPackage$ $ModuleFileDir$" }))?.args).toEqual([
      "demo.lib",
      "/p",
    ]);
  });

  it("uses the file selected in the Project view over the open editor (#5402)", async () => {
    setProjectViewLead({ path: "/p/lib/B.kt", dir: false });
    expect(await argsFor()).toEqual(["/p/lib/B.kt", "/p/lib", "B.kt", "B", "kt", "lib/B.kt", "lib", "L", "C", "S"]);
  });

  it("uses the editor's file and caret when the editor is the context", async () => {
    expect(await argsFor()).toEqual([
      "/p/src/A.java",
      "/p/src",
      "A.java",
      "A",
      "java",
      "src/A.java",
      "src",
      "L2",
      "C4",
      "Stwo",
    ]);
  });

  it("keeps the caret macros when the Project view selects the editor's file", async () => {
    setProjectViewLead({ path: "/p/src/A.java", dir: false });
    expect((await argsFor())?.slice(-3)).toEqual(["L2", "C4", "Stwo"]);
  });

  it("resolves the file macros to the folder selected in the Project view (#12137)", async () => {
    setProjectViewLead({ path: "/p/lib/util", dir: true });
    expect(await argsFor()).toEqual([
      "/p/lib/util",
      "/p/lib/util",
      "util",
      "util",
      "",
      "lib/util",
      "lib/util",
      "L",
      "C",
      "S",
    ]);
  });

  it("resolves the folder macros against the folder itself, not its parent (#12137)", async () => {
    setProjectViewLead({ path: "/p/lib/v1.2", dir: true });
    const config = await externalToolConfig({
      ...tool,
      arguments: "$FileDirName$ $FileParentDir$ $FileRelativeDir$ $FileNameWithoutExtension$ $FileExt$",
      workingDirectory: "$FileDir$",
    });
    expect(config?.args).toEqual(["v1.2", "/p/lib", "lib/v1.2", "v1", "2"]);
    expect(config?.cwd).toBe("/p/lib/v1.2");
  });

  it("resolves the module of a selected folder from the folder itself (#12137)", async () => {
    setProjectViewLead({ path: "/p/mod", dir: true });
    vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => (p === "/p/mod/pom.xml" ? "<project/>" : null)),
    }));
    const config = await externalToolConfig({ ...tool, arguments: "$ModuleFileDir$ $FilePathRelativeToProjectRoot$" });
    expect(config?.args).toEqual(["/p/mod", ""]);
  });

  it.each([
    ["/tmp/logs/server.log", "/tmp/logs"],
    ["/p2/a.txt", "/p2"],
  ])("gives the relative macros the full path of a file outside the project: %s", async (path, dir) => {
    setProjectViewLead({ path, dir: false });
    const config = await externalToolConfig({
      ...tool,
      arguments: "$FilePathRelativeToProjectRoot$ $FileRelativePath$ $FileRelativeDir$",
    });
    expect(config?.args).toEqual([path, path, dir]);
  });

  it("finds a file inside a Windows project whatever the case of the drive letter", async () => {
    useProject.setState({ project: { root: "C:/proj", name: "demo" } as never });
    setProjectViewLead({ path: "c:/proj/src/a.ts", dir: false });
    vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map(() => null),
    }));
    const config = await externalToolConfig({
      ...tool,
      arguments: "$FilePathRelativeToProjectRoot$ $FileRelativeDir$",
    });
    expect(config?.args).toEqual(["src/a.ts", "src"]);
  });

  it("gives a selected folder no caret macros and no file text (#12137)", async () => {
    setProjectViewLead({ path: "/p/src", dir: true });
    const read = vi.spyOn(commands, "fsReadText");
    const config = await externalToolConfig({
      ...tool,
      arguments: "$FileFQPackage$|$FilePackage$|$LineNumber$|$SelectedText$",
    });
    expect(config?.args).toEqual(["|||"]);
    expect(read).not.toHaveBeenCalled();
  });

  it("selects the project root as a folder (#12137)", async () => {
    setProjectViewLead({ path: "/p", dir: true });
    expect((await argsFor())?.slice(0, 7)).toEqual(["/p", "/p", "p", "p", "", "", ""]);
  });

  it("uses the editor's file when the selected folder is a virtual URI", async () => {
    setProjectViewLead({ path: "jar:file:///x.jar!/pkg", dir: true });
    expect((await argsFor())?.[0]).toBe("/p/src/A.java");
  });

  it("lets the focused editor win over a stale tree selection", async () => {
    setProjectViewLead({ path: "/p/lib/B.kt", dir: false });
    setContext("editorFocus", true);
    expect((await argsFor())?.[0]).toBe("/p/src/A.java");
  });

  it("uses the tree selection with no editor open", async () => {
    editor.current = null;
    setProjectViewLead({ path: "/p/lib/B.kt", dir: false });
    expect((await argsFor())?.[0]).toBe("/p/lib/B.kt");
  });
});

describe("external tool arguments", () => {
  beforeEach(() => {
    useProject.setState({ project: { root: "/p", name: "demo" } as never });
    openA();
  });
  afterEach(() => {
    editor.current = null;
    useProject.setState({ project: null });
  });
  const argsOf = async (args: string) => (await externalToolConfig({ ...tool, arguments: args }))?.args;

  it("keeps the backslashes a shell keeps inside double quotes", async () => {
    expect(await argsOf(String.raw`-E "\bTODO\b" "\d+" '\w' "say \"hi\" \$HOME \\" x\ y $FileName$`)).toEqual([
      "-E",
      String.raw`\bTODO\b`,
      String.raw`\d+`,
      String.raw`\w`,
      'say "hi" $HOME \\',
      "x y",
      "A.java",
    ]);
  });

  it("keeps a quoted Windows path as typed", async () => {
    expect(await argsOf(String.raw`--config "C:\Program Files\Tool\tool.cfg"`)).toEqual([
      "--config",
      String.raw`C:\Program Files\Tool\tool.cfg`,
    ]);
  });
});

describe("external tools in context menus", () => {
  let dispose: (() => void) | undefined;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    startRun.mockReset();
    clearProjectViewLead();
    setContext("editorFocus", false);
    setContext("projectOpen", false);
    editor.current = null;
    useProject.setState({ project: null, settings: null });
  });

  function menuActionItem(menu: "editor" | "projectView", ctx: { paths: string[]; dirs?: boolean[] }) {
    const group = menuGroupItems(menu, ctx).find((i) => "submenu" in i && i.label === "External Tools");
    if (!group || !("submenu" in group) || !group.submenu?.[0]) throw new Error("External Tools submenu missing");
    const item = group.submenu[0];
    if (item.kind !== "action") throw new Error("Expected action menu item");
    return item;
  }

  function registerEchoTool(editorFocus: boolean, lead: { path: string; dir: boolean } | null = null) {
    const echo = {
      ...tool,
      arguments: "$FilePath$ $FileDir$ L$LineNumber$ C$ColumnNumber$ S$SelectedText$",
      workingDirectory: "$FileDir$",
    };
    useProject.setState({
      project: { root: "/p", name: "demo" } as never,
      settings: { externalTools: [echo] } as never,
    });
    setContext("projectOpen", true);
    setContext("editorFocus", editorFocus);
    setProjectViewLead(lead);
    openA();
    dispose = registerExternalTools();
  }

  it("lists enabled tools in one submenu per group", () => {
    const tool = (id: string, group: string, enabled = true) => ({
      ...DEFAULT_EXTERNAL_TOOL,
      id,
      name: id,
      group,
      enabled,
    });
    expect(
      externalToolMenuItems([tool("fmt", ""), tool("lint", "Checks"), tool("off", "", false), tool("cov", "Checks")]),
    ).toEqual([
      { label: "External Tools", verbatim: false, submenu: [{ kind: "action", action: "externalTools.fmt" }] },
      {
        label: "Checks",
        verbatim: true,
        submenu: [
          { kind: "action", action: "externalTools.lint" },
          { kind: "action", action: "externalTools.cov" },
        ],
      },
    ]);
    expect(externalToolMenuItems([tool("off", "", false)])).toEqual([]);
  });

  it.each([
    {
      name: "uses the right-clicked folder even while the editor has focus (#12187)",
      editorFocus: true,
      lead: null,
      menu: "projectView" as const,
      ctx: { paths: ["/p/sub"], dirs: [true] },
      expected: { args: ["/p/sub", "/p/sub", "L", "C", "S"], cwd: "/p/sub" },
    },
    {
      name: "lets an explicit folder menu target override an active Project view lead (#12187)",
      editorFocus: false,
      lead: { path: "/p/other", dir: true },
      menu: "projectView" as const,
      ctx: { paths: ["/p/sub"], dirs: [true] },
      expected: { args: ["/p/sub", "/p/sub", "L", "C", "S"], cwd: "/p/sub" },
    },
    {
      name: "uses a right-clicked file from the Project view menu (#12187)",
      editorFocus: true,
      lead: null,
      menu: "projectView" as const,
      ctx: { paths: ["/p/src/B.ts"], dirs: [false] },
      expected: { args: ["/p/src/B.ts", "/p/src", "L", "C", "S"], cwd: "/p/src" },
    },
    {
      name: "uses the current node of several selected ones",
      editorFocus: false,
      lead: { path: "/p/sub", dir: true },
      menu: "projectView" as const,
      ctx: { paths: ["/p/src/B.ts", "/p/sub"], dirs: [false, true] },
      expected: { args: ["/p/sub", "/p/sub", "L", "C", "S"], cwd: "/p/sub" },
    },
    {
      name: "preserves editor caret macros when invoked from the active editor menu (#12187)",
      editorFocus: true,
      lead: null,
      menu: "editor" as const,
      ctx: { paths: ["/p/src/A.java"] },
      expected: { args: ["/p/src/A.java", "/p/src", "L2", "C4", "Stwo"], cwd: "/p/src" },
    },
    {
      name: "ignores a virtual URI menu target without leaking a stale Project view lead (#12187)",
      editorFocus: false,
      lead: { path: "/p/other", dir: true },
      menu: "projectView" as const,
      ctx: { paths: ["jar:file:///x.jar!/pkg"], dirs: [true] },
      expected: { args: ["/p/src/A.java", "/p/src", "L2", "C4", "Stwo"], cwd: "/p/src" },
    },
  ])("$name", async ({ editorFocus, lead, menu, ctx, expected }) => {
    registerEchoTool(editorFocus, lead);
    const item = menuActionItem(menu, ctx);
    await executeAction(item.action, item.arg);
    expect(startRun).toHaveBeenCalledOnce();
    expect(startRun.mock.calls[0]?.[0]).toMatchObject(expected);
  });
});

it("finds the output filters of the tool a configuration runs", async () => {
  useProject.setState({ project: { root: "/p", name: "demo" } as never });
  openA();
  const config = (await externalToolConfig(tool))!;
  useProject.setState({ project: null });
  const tools = [
    { ...tool, id: "t2", outputFilters: ["other"] },
    { ...tool, outputFilters: ["$FILE_PATH$"] },
  ];
  expect(toolOutputFilters(config, tools)).toEqual(["$FILE_PATH$"]);
  expect(toolOutputFilters({ ...config, id: `${config.id}:before:app` }, tools)).toEqual(["$FILE_PATH$"]);
  expect(toolOutputFilters({ ...config, kind: "shell" }, tools)).toBeUndefined();
  expect(toolOutputFilters(config, [])).toBeUndefined();
});

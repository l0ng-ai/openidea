import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const mocks = vi.hoisted(() => ({ reload: vi.fn(async () => {}), pick: vi.fn(), notify: vi.fn() }));
vi.mock("./store", async (orig) => ({ ...(await orig<typeof import("./store")>()), reloadDotnet: mocks.reload }));
vi.mock("@/platform/choosePath", () => ({ choosePaths: mocks.pick, registerHostPathChooser: () => {} }));
// The real `dotnet` CLI stands in for the Tauri process host: the arguments under test run unchanged.
vi.mock("@/platform/dotnet", async (orig) => ({
  ...(await orig<typeof import("@/platform/dotnet")>()),
  dotnet: (args: string[], cwd: string, signal?: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        "dotnet",
        args,
        { cwd, signal, env: { ...process.env, DOTNET_CLI_UI_LANGUAGE: "en" } },
        (err, out, errOut) => (err ? reject(new Error(`${out}${errOut}`.trim() || err.message)) : resolve(out)),
      );
      child.on("error", reject);
    }),
}));

import { registerActions } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideProjectTrustPrompt } from "@/platform/projectTrust";
import { provideNotificationService } from "@/workbench/contributions";
import { useDotnet } from "./store";
import {
  addProjectReference,
  addProjectsToSolution,
  cancelDotnetEdit,
  editItems,
  newSolutionProject,
  referenceArgs,
  removeProjectFromSolution,
  removeProjectReference,
  slnArgs,
} from "./edit";

const hasDotnet = (() => {
  try {
    execFileSync("dotnet", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
// CI installs the SDK (setup-dotnet), so a missing one there must fail, not skip.
const real = it.skipIf(!hasDotnet && !process.env.CI);

const csproj = (extra = "") =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>${extra}</Project>`;

let dir = "";
const file = (rel: string, text = csproj()) => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const solution = (format: "sln" | "slnx", name = "App") => {
  mkdirSync(join(dir, "sln"), { recursive: true });
  execFileSync("dotnet", ["new", "sln", "-n", name, "--format", format, "-o", join(dir, "sln")], { stdio: "ignore" });
  return join(dir, "sln", `${name}.${format}`);
};
const read = (path: string) => readFileSync(path, "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dotnet-edit-"));
  mocks.reload.mockClear();
  mocks.notify.mockClear();
  provideNotificationService({ notify: mocks.notify });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("CLI arguments", () => {
  it("builds solution and reference commands", () => {
    expect(slnArgs("add", "/a/App.sln", ["/a/B.csproj"])).toEqual(["sln", "/a/App.sln", "add", "/a/B.csproj"]);
    expect(slnArgs("add", "/a/App.sln", ["/a/B.csproj"], [])).toEqual([
      "sln",
      "/a/App.sln",
      "add",
      "--in-root",
      "/a/B.csproj",
    ]);
    expect(slnArgs("add", "/a/App.sln", ["/a/B.csproj"], ["src", "libs"])).toEqual([
      "sln",
      "/a/App.sln",
      "add",
      "--solution-folder",
      "src/libs",
      "/a/B.csproj",
    ]);
    expect(referenceArgs("remove", "/a/A.csproj", ["/b/B.csproj"])).toEqual([
      "remove",
      "/a/A.csproj",
      "reference",
      "/b/B.csproj",
    ]);
  });
});

it("does not run an edit queued for the previous project", async () => {
  const previous = useProject.getState().project;
  const projectAt = (root: string) => ({ root }) as NonNullable<typeof previous>;
  useProject.setState({ project: projectAt("/first") });
  try {
    const queued = removeProjectFromSolution("/first/App.sln", "/first/App.csproj");
    useProject.setState({ project: projectAt("/second") });
    await queued;
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  } finally {
    useProject.setState({ project: previous });
  }
});

describe.each(["sln", "slnx"] as const)("solution edits on .%s (real dotnet CLI)", (format) => {
  real("adds a project, then removes it, reloading after each", async () => {
    const sln = solution(format);
    const project = file("src/Lib/Lib.csproj");
    await addProjectsToSolution(sln, [project]);
    expect(read(sln)).toContain("Lib.csproj");
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    await removeProjectFromSolution(sln, project);
    expect(read(sln)).not.toContain("Lib.csproj");
    expect(mocks.reload).toHaveBeenCalledTimes(2);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  real("an empty solution gains its first project", async () => {
    const sln = solution(format);
    expect(read(sln)).not.toContain("proj");
    await addProjectsToSolution(sln, [file("A/A.csproj")]);
    expect(read(sln)).toContain("A.csproj");
  });

  real("adds a project outside the solution folder (relative .. path)", async () => {
    const sln = solution(format);
    await addProjectsToSolution(sln, [file("elsewhere/Out/Out.csproj")]);
    expect(read(sln).replace(/\\/g, "/")).toContain("../elsewhere/Out/Out.csproj");
  });

  real("handles spaces and non-ASCII (中文) in paths", async () => {
    const sln = solution(format);
    const project = file("my 项目/测试 App/测试 App.csproj");
    await addProjectsToSolution(sln, [project]);
    expect(read(sln)).toContain("测试 App.csproj");
    await removeProjectFromSolution(sln, project);
    expect(read(sln)).not.toContain("测试 App.csproj");
  });

  real("a project that was added raises no warning (relative .. path resolved against the list)", async () => {
    const sln = solution(format);
    await addProjectsToSolution(sln, [file("out/Out/Out.csproj"), file("in/In.csproj")]);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  real("adds several picked projects in one command", async () => {
    const sln = solution(format);
    await addProjectsToSolution(sln, [file("A/A.csproj"), file("B/B.csproj")]);
    expect(read(sln)).toContain("A.csproj");
    expect(read(sln)).toContain("B.csproj");
  });

  real("same-named projects from two folders: the CLI keeps the first and a warning names the other", async () => {
    const sln = solution(format);
    await addProjectsToSolution(sln, [file("one/Core/Core.csproj"), file("two/Core/Core.csproj")]);
    // `dotnet sln add` matches by file name and exits 0 with "already contains project".
    expect(read(sln).match(/Core\.csproj/g)).toHaveLength(1);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      level: "warning",
      body: expect.stringContaining("Core.csproj"),
    });
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  real("removes a project whose file was deleted from disk", async () => {
    const sln = solution(format);
    const project = file("Gone/Gone.csproj");
    await addProjectsToSolution(sln, [project]);
    rmSync(join(dir, "Gone"), { recursive: true });
    await removeProjectFromSolution(sln, project);
    // The CLI refuses a missing file on some SDKs: either it is gone from the file, or an error was reported.
    expect(read(sln).includes("Gone.csproj") ? mocks.notify.mock.calls.length : 1).toBeGreaterThan(0);
  });

  real("a project in two solutions is edited in one only", async () => {
    const a = solution(format, "A");
    const b = solution(format, "B");
    const project = file("Shared/Shared.csproj");
    await addProjectsToSolution(a, [project]);
    await addProjectsToSolution(b, [project]);
    await removeProjectFromSolution(a, project);
    expect(read(a)).not.toContain("Shared.csproj");
    expect(read(b)).toContain("Shared.csproj");
  });

  real("reports a CLI failure and refreshes the model after the process exits", async () => {
    const sln = solution(format);
    await addProjectsToSolution(sln, [join(dir, "missing/Nope.csproj")]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      level: "error",
      title: expect.stringContaining("solution"),
    });
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  real("a read-only solution file fails with a notification", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const sln = solution(format);
    execFileSync("chmod", ["444", sln]);
    await addProjectsToSolution(sln, [file("A/A.csproj")]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  real("concurrent edits run one after another and both land", async () => {
    const sln = solution(format);
    await Promise.all([
      addProjectsToSolution(sln, [file("A/A.csproj")]),
      addProjectsToSolution(sln, [file("B/B.csproj")]),
    ]);
    expect(read(sln)).toContain("A.csproj");
    expect(read(sln)).toContain("B.csproj");
    expect(mocks.reload).toHaveBeenCalledTimes(2);
  });

  it("no pick means no command", async () => {
    mocks.pick.mockResolvedValue([]);
    await addProjectsToSolution("/nowhere/App.sln");
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  });
});

describe.each(["sln", "slnx"] as const)("Add New Project on .%s", (format) => {
  interface Wizard {
    directory: string;
    preset: { generator: string; values: Record<string, string> };
    onCreated: (dir: string) => Promise<void>;
  }
  let wizard: Wizard | undefined;
  let unregister = () => {};
  const previous = useProject.getState().project;
  const pinned = (version: string | null, effective: string) =>
    vi.spyOn(commands, "sdkDotnetStatus").mockResolvedValue({
      status: "ok",
      data: { found: true, sdks: [], effective, globalJson: version ? { version } : null },
    } as unknown as Awaited<ReturnType<typeof commands.sdkDotnetStatus>>);
  /** Creates in the wizard and waits for the solution edit it starts. */
  const created = async (path: string) => {
    await wizard!.onCreated(path);
    await vi.waitFor(() => expect(mocks.reload).toHaveBeenCalled(), { timeout: 60_000 });
  };
  beforeEach(() => {
    wizard = undefined;
    useProject.setState({ project: { root: dir } as NonNullable<typeof previous> });
    pinned(null, "10.0.100");
    vi.spyOn(commands, "fsDelete").mockImplementation((path) => {
      rmSync(path);
      return Promise.resolve({ status: "ok", data: null });
    });
    unregister = registerActions([
      { id: "project.newModule", title: "New Module…", run: ({ arg }) => void (wizard = arg as Wizard) },
    ]);
    vi.spyOn(commands, "fsReadDir").mockImplementation((path) =>
      Promise.resolve({
        status: "ok",
        data: readdirSync(path, { withFileTypes: true }).map((e) => ({
          name: e.name,
          path: join(path, e.name),
          kind: e.isDirectory() ? "dir" : "file",
        })),
      } as Awaited<ReturnType<typeof commands.fsReadDir>>),
    );
  });
  afterEach(() => {
    unregister();
    vi.restoreAllMocks();
    useProject.setState({ project: previous });
  });
  const listed = (sln: string) => read(sln).replace(/\\/g, "/");

  real("opens the .NET templates beside the solution and adds the project at its top level", async () => {
    const sln = solution(format);
    await newSolutionProject(sln);
    expect(wizard!.directory).toBe(join(dir, "sln"));
    expect(wizard!.preset).toMatchObject({ generator: "dotnet", values: { solution: "existing", sdk: "" } });
    file("sln/src/Lib/Program.cs", "");
    file("sln/src/Lib/Lib.fsproj");
    await created(join(dir, "sln/src/Lib"));
    expect(listed(sln)).toContain("src/Lib/Lib.fsproj");
    // Not in a solution folder `src` made of the path, which `dotnet sln add` does on its own.
    expect(listed(sln)).not.toMatch(/Folder Name|"src", "src"/);
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  real("adds the project to the solution folder it was asked for on", async () => {
    const sln = solution(format);
    await newSolutionProject(sln, ["共享 libs", "core"]);
    file("sln/Lib/Lib.csproj");
    await created(join(dir, "sln/Lib"));
    if (format === "slnx")
      expect(listed(sln)).toMatch(/<Folder Name="\/共享 libs\/core\/">\s*<Project Path="Lib\/Lib.csproj"/);
    else {
      const id = (name: string) => new RegExp(`= "${name}", "[^"]*", "({[^}]+})"`).exec(listed(sln))![1];
      expect(listed(sln)).toContain(`${id("Lib")} = ${id("core")}`);
      expect(listed(sln)).toContain(`${id("core")} = ${id("共享 libs")}`);
    }
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  real("adds every project of a template that makes several (Blazor with a client project)", async () => {
    const sln = solution(format);
    await newSolutionProject(sln);
    file("sln/Web/Web/Web.csproj");
    file("sln/Web/Web.Client/Web.Client.csproj");
    file("sln/Web/Web.sln", "");
    await created(join(dir, "sln/Web"));
    expect(listed(sln)).toContain("Web/Web/Web.csproj");
    expect(listed(sln)).toContain("Web/Web.Client/Web.Client.csproj");
    // The template's own solution would show as a second one in the tree.
    expect(existsSync(join(dir, "sln/Web/Web.sln"))).toBe(false);
    expect(existsSync(sln)).toBe(true);
  });

  real("finds the projects of a template at any depth, but not in build output", async () => {
    const sln = solution(format);
    await newSolutionProject(sln);
    file("sln/App/App.csproj");
    file("sln/App/tests/unit/App.Tests/App.Tests.csproj");
    file("sln/App/obj/Generated.csproj");
    await created(join(dir, "sln/App"));
    expect(listed(sln)).toContain("App/App.csproj");
    expect(listed(sln)).toContain("App/tests/unit/App.Tests/App.Tests.csproj");
    expect(listed(sln)).not.toContain("Generated");
  });

  it("reads the templates with the SDK global.json selects", async () => {
    pinned("8.0.100", "8.0.404");
    await newSolutionProject(join(dir, "App.sln"));
    expect(wizard!.preset.values.sdk).toBe("8.0.404");
  });

  it("does not open for a project the user will not trust", async () => {
    const ask = vi.fn(async () => false);
    const dispose = provideProjectTrustPrompt(ask);
    try {
      await newSolutionProject(join(dir, "App.sln"));
      expect(ask).toHaveBeenCalledWith(dir, "current", true, expect.any(Function));
      expect(wizard).toBeUndefined();
    } finally {
      dispose();
    }
  });

  real("a template without a project file fails in the dialog and leaves the solution alone", async () => {
    const sln = solution(format);
    const before = read(sln);
    await newSolutionProject(sln);
    file("sln/Empty/readme.txt", "");
    await expect(wizard!.onCreated(join(dir, "sln/Empty"))).rejects.toThrow("no project");
    expect(read(sln)).toBe(before);
  });
});

describe("project reference edits (real dotnet CLI)", () => {
  real("adds and removes a reference, also for a multi-targeted project", async () => {
    const lib = file("Lib/Lib.csproj", csproj().replace("net9.0", "net8.0"));
    const app = file(
      "App/App.csproj",
      csproj().replace(
        "<TargetFramework>net9.0</TargetFramework>",
        "<TargetFrameworks>net8.0;net9.0</TargetFrameworks>",
      ),
    );
    await addProjectReference(app, lib);
    expect(read(app)).toContain("ProjectReference");
    await removeProjectReference(app, lib);
    expect(read(app)).not.toContain("ProjectReference");
    expect(mocks.reload).toHaveBeenCalledTimes(2);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  real("handles spaces and non-ASCII in the referenced path", async () => {
    const lib = file("库 文件/库 Lib/库 Lib.csproj");
    const app = file("App/App.csproj");
    await addProjectReference(app, lib);
    expect(read(app)).toContain("库 Lib.csproj");
  });

  real("reports a reference to a missing project", async () => {
    const app = file("App/App.csproj");
    await addProjectReference(app, join(dir, "nope/Nope.csproj"));
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  real("cancelling a queued edit reports nothing and skips the reload", async () => {
    const sln = solution("sln");
    const running = addProjectsToSolution(sln, [file("A/A.csproj")]);
    cancelDotnetEdit();
    await running;
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  });
});

describe("Project view menu items", () => {
  const project = (path: string, references: string[] = []) => ({ path, name: path, references }) as never;
  beforeEach(() => {
    useDotnet.setState({
      model: {
        projects: [project("/s/A/A.csproj", ["/s/B/B.csproj"]), project("/s/B/B.csproj")],
        solutions: [
          { path: "/s/One.sln", projects: ["/s/A/A.csproj"] },
          { path: "/s/Two.slnx", projects: ["/s/A/A.csproj"] },
        ],
      },
    });
  });
  afterEach(() => useDotnet.setState({ model: { projects: [], solutions: [] } }));

  it("a solution offers Add Existing Project", () => {
    expect(editItems("/s/One.sln")).toContainEqual(
      expect.objectContaining({ action: "dotnet.solution.addProject", arg: { solution: "/s/One.sln" } }),
    );
  });

  it("a solution offers Add New Project above Add Existing Project", () => {
    const actions = editItems("/s/One.sln").flatMap((i) => ("action" in i ? [i.action] : []));
    expect(actions).toEqual(["dotnet.solution.newProject", "dotnet.solution.addProject", "dotnet.solution.newFolder"]);
  });

  it("a project offers add / remove reference and one removal per owning solution", () => {
    const items = editItems("/s/A/A.csproj");
    expect(items.filter((i) => "action" in i && i.action === "dotnet.solution.removeProject")).toHaveLength(2);
    expect(items.some((i) => "submenu" in i)).toBe(true);
    expect(items).toContainEqual(expect.objectContaining({ action: "dotnet.project.addReference" }));
  });

  it("a project without references or solutions offers only Edit and Add Project Reference", () => {
    const items = editItems("/s/B/B.csproj");
    expect(items.some((i) => "submenu" in i)).toBe(false);
    expect(items.flatMap((i) => ("action" in i ? [i.action] : []))).toEqual([
      "dotnet.project.editFile",
      "dotnet.project.addReference",
    ]);
  });
});

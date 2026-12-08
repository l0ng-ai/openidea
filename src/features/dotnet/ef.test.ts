// What the EF Core and user secrets actions ask and run; `ef.cli.test.ts` runs the real CLI.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dotnet: vi.fn<(args: string[], cwd: string, signal?: AbortSignal) => Promise<string>>(),
  executeAction: vi.fn(async (_id: string, _arg?: unknown) => {}),
  pickItems: vi.fn(),
  promptInput: vi.fn(),
  confirm: vi.fn(),
  notify: vi.fn(),
  openFile: vi.fn(async () => {}),
  userSecrets: vi.fn(async () => ({ status: "ok" as const, data: "/home/.microsoft/usersecrets/id/secrets.json" })),
  readDir: vi.fn(async (dir: string) => ({
    status: "ok" as const,
    data:
      dir === "/s/Data"
        ? [
            { kind: "dir", name: "bin", path: "/s/Data/bin" },
            { kind: "dir", name: "Migrations", path: "/s/Data/Migrations" },
          ]
        : [
            { kind: "file", name: "20260101000000_Init.cs", path: "/s/Data/Migrations/20260101000000_Init.cs" },
            { kind: "file", name: "20260202000000_Init.cs", path: "/s/Data/Migrations/20260202000000_Init.cs" },
            { kind: "file", name: "20260303000000_Init.Designer.cs", path: "/s/Data/Migrations/d.cs" },
            { kind: "file", name: "20260303000000_InitMore.cs", path: "/s/Data/Migrations/m.cs" },
          ],
  })),
}));
vi.mock("@/platform/dotnet", async (original) => ({
  ...(await original<typeof import("@/platform/dotnet")>()),
  dotnet: mocks.dotnet,
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.executeAction,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, sdkDotnetUserSecrets: mocks.userSecrets, fsReadDir: mocks.readDir },
  };
});
vi.mock("@/workbench/inputDialogs", () => ({ pickItems: mocks.pickItems, promptInput: mocks.promptInput }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ saveAll: async () => {}, openFile: mocks.openFile, activePath: () => null }),
  notifications: () => ({ notify: mocks.notify }),
  toolWindowService: () => ({ show: vi.fn() }),
  projectViewSelection: () => [],
}));

import type { DotnetProject } from "@/platform/dotnet";
import { cancelEf, efArgs, efData, efToolProblem, migrationNameError, runEf, startupProjects } from "./ef";
import { useDotnet } from "./store";
import { manageUserSecrets, userSecretsId } from "./userSecrets";

const project = (path: string, extra: Partial<DotnetProject> = {}): DotnetProject => ({
  path,
  name: path,
  frameworks: ["net10.0"],
  configurations: ["Debug"],
  references: [],
  packages: [],
  test: false,
  runner: "vstest",
  adapter: "mstest",
  trx: false,
  ...extra,
});
const DATA = "/s/Data/Data.csproj";
const APP = "/s/App/App.csproj";
const data = project(DATA);
const app = project(APP, { executable: true, references: [DATA] });
const withModel = (...projects: DotnetProject[]) => useDotnet.setState({ model: { projects, solutions: [] } });

const prefixed = (json: unknown) => `info:    Build started...\ndata:    ${JSON.stringify(json)}\n`;
const context = (name: string) => ({ fullName: `Data.${name}`, safeName: name });
/** Answers the CLI calls of a flow. */
function cli(contexts: string[] = ["BlogContext"], migrations: string[] = []) {
  mocks.dotnet.mockImplementation(async (args) => {
    if (args[1] === "dbcontext") return prefixed(contexts.map(context));
    if (args[1] === "migrations") return prefixed(migrations.map((id) => ({ id })));
    return "11.0.0";
  });
}
const built = () => mocks.executeAction.mock.calls.map(([, arg]) => arg as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  withModel(data, app);
  cli();
});

describe("EF Core helpers", () => {
  it("reads the JSON between build output", () => {
    expect(efData('error:   warning NU1903\ndata:    [\ndata:      "a"\ndata:    ]\n')).toEqual(["a"]);
  });

  it("tells a missing tool from one not restored", () => {
    expect(efToolProblem('Run "dotnet tool restore" to make the "dotnet-ef" command available.')).toBe("restore");
    expect(efToolProblem("You intended to execute a .NET program, but dotnet-ef does not exist.")).toBe("install");
    expect(efToolProblem("A compatible .NET SDK was not found.")).toBeNull();
  });

  it("offers the applications that reference the project, directly or not, but no tests", () => {
    const middle = project("/s/Domain.csproj", { references: [DATA] });
    const web = project("/s/Web.csproj", { executable: true, references: ["/s/Domain.csproj"] });
    const tests = project("/s/Tests.csproj", { executable: true, test: true, references: [DATA] });
    const other = project("/s/Other.csproj", { executable: true });
    expect(startupProjects(DATA, [data, app, middle, web, tests, other])).toEqual([APP, "/s/Web.csproj"]);
    expect(startupProjects(APP, [data, app])).toEqual([APP]);
    // A reference cycle ends.
    const loop = project("/s/L.csproj", { executable: true, references: ["/s/L.csproj"] });
    expect(startupProjects(DATA, [loop])).toEqual([]);
  });

  it("takes identifiers as migration names", () => {
    expect(migrationNameError("Add_Blog2")).toBeNull();
    expect(migrationNameError("添加博客")).toBeNull();
    for (const name of ["", "2nd", "add blog", "a-b", "../x", "--force"])
      expect(migrationNameError(name), name).not.toBeNull();
  });

  it("builds the command line", () => {
    expect(efArgs("add", "Init", "")).toEqual(["migrations", "add", "Init"]);
    expect(efArgs("remove", "", "Data.C")).toEqual(["migrations", "remove", "--context", "Data.C"]);
    expect(efArgs("update", "", "")).toEqual(["database", "update"]);
    expect(efArgs("update", "0", "Data.C")).toEqual(["database", "update", "0", "--context", "Data.C"]);
  });
});

describe("EF Core actions", () => {
  it.each([
    ["dotnet-ef does not exist.", ["tool", "install", "--global", "dotnet-ef"]],
    ['Run "dotnet tool restore" to make it available.', ["tool", "restore"]],
  ])("says what is missing and installs only on request (%s)", async (error, command) => {
    mocks.dotnet.mockRejectedValue(new Error(error));
    await runEf("add", DATA);
    expect(mocks.dotnet).toHaveBeenCalledTimes(1);
    expect(mocks.promptInput).not.toHaveBeenCalled();
    expect(mocks.executeAction).not.toHaveBeenCalled();
    const notice = mocks.notify.mock.calls[0]![0];
    expect(notice.body).toContain(`dotnet ${command.join(" ")}`);
    mocks.dotnet.mockResolvedValue("");
    notice.actions[0].run();
    await vi.waitFor(() => expect(mocks.dotnet).toHaveBeenLastCalledWith(command, "/s/Data", expect.anything()));
  });

  it("asks nothing it can decide", async () => {
    mocks.promptInput.mockResolvedValue("Init");
    await runEf("add", DATA);
    expect(mocks.pickItems).not.toHaveBeenCalled();
    expect(mocks.dotnet.mock.calls.map(([args]) => (args[0] === "restore" ? "restore" : args[1]))).toEqual([
      "--version",
      "restore",
      "dbcontext",
    ]);
    expect(built()).toEqual([
      expect.objectContaining({
        file: DATA,
        startup: APP,
        framework: "",
        args: ["migrations", "add", "Init"],
        rerun: "dotnet.ef.add",
      }),
    ]);
    // The newest migration of that name opens, not its designer file or a longer name.
    await (built()[0]!.onDone as (ok: boolean) => Promise<void>)(true);
    expect(mocks.openFile).toHaveBeenCalledWith("/s/Data/Migrations/20260202000000_Init.cs", { focus: true });
  });

  it("opens nothing after a failed add", async () => {
    mocks.promptInput.mockResolvedValue("Init");
    await runEf("add", DATA);
    await (built()[0]!.onDone as (ok: boolean) => Promise<void>)(false);
    expect(mocks.openFile).not.toHaveBeenCalled();
  });

  it("asks for the startup project, framework and DbContext when there are several", async () => {
    const web = project("/s/Web/Web.csproj", {
      executable: true,
      references: [DATA],
      frameworks: ["net10.0", "net11.0"],
    });
    withModel(data, app, web);
    cli(["BlogContext", "AuditContext"]);
    mocks.pickItems
      .mockResolvedValueOnce(["/s/Web/Web.csproj"])
      .mockResolvedValueOnce(["net11.0"])
      .mockResolvedValueOnce(["Data.AuditContext"]);
    await runEf("list", DATA);
    expect(built()[0]).toMatchObject({
      startup: "/s/Web/Web.csproj",
      framework: "net11.0",
      args: ["migrations", "list", "--context", "Data.AuditContext"],
    });
    expect(mocks.dotnet.mock.calls.at(-1)![0]).toEqual(expect.arrayContaining(["--framework", "net11.0"]));
  });

  it("names the startup framework when only the migrations project targets several", async () => {
    withModel(project(DATA, { frameworks: ["netstandard2.1", "net10.0"] }), app);
    await runEf("list", DATA);
    expect(built()[0]).toMatchObject({ framework: "net10.0" });
  });

  it("runs the project itself when no application references it", async () => {
    withModel(data);
    await runEf("list", DATA);
    expect(built()[0]).toMatchObject({ startup: DATA });
  });

  it.each([
    ["latest", ["database", "update"]],
    ["20260101_A", ["database", "update", "20260101_A"]],
    ["0", ["database", "update", "0"]],
  ])("updates the database to %s", async (target, args) => {
    cli(["BlogContext"], ["20260101_A", "20260202_B"]);
    mocks.pickItems.mockResolvedValueOnce([target]);
    await runEf("update", DATA);
    expect(mocks.pickItems.mock.calls[0]![0].items.map((i: { key: string }) => i.key)).toEqual([
      "latest",
      "20260202_B",
      "20260101_A",
      "0",
    ]);
    expect(built()[0]).toMatchObject({ args });
  });

  it("changes nothing when a dialog is dismissed", async () => {
    mocks.promptInput.mockResolvedValue(null);
    await runEf("add", DATA);
    mocks.pickItems.mockResolvedValue(null);
    await runEf("update", DATA);
    mocks.confirm.mockResolvedValue(false);
    await runEf("remove", DATA);
    cli(["A", "B"]);
    await runEf("list", DATA);
    expect(mocks.executeAction).not.toHaveBeenCalled();
  });

  it("removes only after asking", async () => {
    mocks.confirm.mockResolvedValue(true);
    await runEf("remove", DATA);
    expect(built()[0]).toMatchObject({ args: ["migrations", "remove"] });
  });

  it.each(["add", "remove", "update", "list"] as const)(
    "shows why the DbContexts cannot be read instead of running %s",
    async (command) => {
      mocks.promptInput.mockResolvedValue("Init");
      mocks.dotnet.mockImplementation(async (args) => {
        if (args[1] === "dbcontext") throw new Error("Build failed. Use dotnet build to see the errors.");
        return "11.0.0";
      });
      await runEf(command, DATA);
      expect(built()).toEqual([expect.objectContaining({ args: ["dbcontext", "list"] })]);
    },
  );

  it("reports a project without a DbContext", async () => {
    cli([]);
    await runEf("list", DATA);
    expect(mocks.executeAction).not.toHaveBeenCalled();
    expect(mocks.notify.mock.calls[0]![0].body).toContain("Data.csproj");
  });

  it("stops when cancelled, and runs one action at a time", async () => {
    let release!: () => void;
    mocks.dotnet.mockImplementation((args, _cwd, signal) => {
      if (args[1] !== "dbcontext") return Promise.resolve("11.0.0");
      return new Promise((_resolve, reject) => {
        release = () => reject(new Error("aborted"));
        signal?.addEventListener("abort", release);
      });
    });
    const first = runEf("list", DATA);
    await vi.waitFor(() => expect(release).toBeDefined());
    const calls = mocks.dotnet.mock.calls.length;
    await runEf("list", DATA);
    expect(mocks.dotnet).toHaveBeenCalledTimes(calls);
    cancelEf();
    await first;
    expect(mocks.executeAction).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

describe("Manage User Secrets", () => {
  const evaluated = (id: string) => JSON.stringify({ Properties: { UserSecretsId: id, MSBuildProjectName: "App" } });

  it("reads the evaluated id", () => {
    expect(userSecretsId(`dotnet msbuild\n${evaluated(" id ")}\nProcess finished with exit code 0`)).toBe("id");
    expect(userSecretsId(evaluated(""))).toBe("");
  });

  it("opens the secrets of a project that has an id", async () => {
    mocks.dotnet.mockResolvedValue(evaluated("id"));
    await manageUserSecrets(APP);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.userSecrets).toHaveBeenCalledWith("id");
    expect(mocks.openFile).toHaveBeenCalledWith("/home/.microsoft/usersecrets/id/secrets.json", { focus: true });
  });

  it("says that init edits the project file, and runs it only then", async () => {
    mocks.dotnet.mockResolvedValue(evaluated(""));
    mocks.confirm.mockResolvedValue(false);
    await manageUserSecrets(APP);
    expect(mocks.dotnet).toHaveBeenCalledTimes(1);
    expect(mocks.userSecrets).not.toHaveBeenCalled();
    expect(mocks.confirm.mock.calls[0]![0].message).toContain("project file");

    mocks.confirm.mockResolvedValue(true);
    mocks.dotnet
      .mockResolvedValueOnce(evaluated(""))
      .mockResolvedValueOnce("Set UserSecretsId")
      .mockResolvedValueOnce(evaluated("new-id"));
    await manageUserSecrets(APP);
    expect(mocks.dotnet).toHaveBeenCalledWith(["user-secrets", "init", "--project", APP], "/s/App");
    expect(mocks.userSecrets).toHaveBeenCalledWith("new-id");
  });

  it("reports a failure", async () => {
    mocks.dotnet.mockRejectedValue(new Error("MSB4025: The project file could not be loaded."));
    await manageUserSecrets(APP);
    expect(mocks.notify.mock.calls[0]![0].body).toContain("MSB4025");
    expect(mocks.openFile).not.toHaveBeenCalled();
  });
});

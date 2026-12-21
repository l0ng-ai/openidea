import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import type { RunConfig } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { dotnetProjectFile, dotnetProjectProduction, dotnetProjectType, dotnetTestType } from "./dotnetTypes";
import { ConfigForm } from "./ConfigForm";
import { validateConfig } from "./configs";
import { formParams, newConfigOfType, registerBuiltinTypes, withParams } from "./types";

const resolveDotnet = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, runDotnetResolve: resolveDotnet } };
});

const params = {
  project: "src/My App/App.csproj",
  framework: "net10.0",
  frameworks: "net10.0;net9.0",
  launchProfile: "local web",
  programArgs: "--name 'hello world'",
  profiles: JSON.stringify({
    "local web": { applicationUrl: "http://localhost:5165", environmentVariables: { DEMO: "profile" } },
    alternate: {},
  }),
};
let dispose: () => void;
beforeEach(() => {
  dispose = registerBuiltinTypes();
});
afterEach(() => dispose());

function config(): RunConfig {
  return withParams({ ...newConfigOfType(dotnetProjectType, []), name: "demo" }, params, dotnetProjectType);
}

describe(".NET configurations", () => {
  it("runs under dotnet watch when the option is on, keeping the launch profile; tests never do", async () => {
    const c = withParams(config(), { ...params, watch: "true" }, dotnetProjectType);
    expect(c.args.slice(0, 4)).toEqual(["watch", "--non-interactive", "run", "--project"]);
    expect(c.args).toContain("local web");
    expect(formParams({ ...c, params: {} })).toMatchObject({ watch: "true", project: params.project });
    expect(formParams({ ...c, params: {}, args: ["watch", "test"] })).toBeNull();
    expect(dotnetTestType.commandLine({ project: "T.csproj", watch: "true" })?.args).toEqual(["test", "T.csproj"]);

    resolveDotnet.mockResolvedValue({
      status: "ok",
      data: { ...c, params: { ...c.params, programArgs: "", profileArgs: "--p 1" } },
    });
    const launched = await dotnetProjectType.prepareLaunch!(c);
    // Stop only ends dotnet watch with the app when it has a terminal.
    expect(launched.emulateTerminal).toBe(true);
    expect(launched.args).toEqual([
      "watch",
      "--non-interactive",
      "run",
      "--project",
      params.project,
      "--framework",
      "net10.0",
      "--no-launch-profile",
      "--",
      "--p",
      "1",
    ]);
  });

  it("generates run/test commands with spaces, framework/profile and separated program arguments", () => {
    const c = config();
    expect(c.args).toEqual([
      "run",
      "--project",
      "src/My App/App.csproj",
      "--framework",
      "net10.0",
      "--launch-profile",
      "local web",
      "--",
      "--name",
      "hello world",
    ]);
    expect(c.debugAdapter).toBe("netcoredbg");
    expect(c.beforeLaunch).toEqual([{ kind: "dotnetBuild", target: "" }]);
    expect(validateConfig(c, [c])).toEqual({});
    const t = withParams(
      newConfigOfType(dotnetTestType, []),
      { project: params.project, framework: "net9.0", programArgs: '--filter "Category=Unit"' },
      dotnetTestType,
    );
    expect(t.isTest).toBe(true);
    expect(t.debugAdapter).toBe("netcoredbg");
    expect(t.args).toEqual(["test", params.project, "--framework", "net9.0", "--filter", "Category=Unit"]);
    expect(dotnetProjectType.commandLine({ project: "App.csproj" })?.args).toEqual([
      "run",
      "--project",
      "App.csproj",
      "--no-launch-profile",
    ]);
  });

  it("opens a new configuration, and a typed dotnet run command, as the form with its project field", () => {
    const fresh = newConfigOfType(dotnetProjectType, []);
    expect(formParams(fresh, dotnetProjectType)).toEqual({ project: "" });
    render(
      <ConfigForm
        config={fresh}
        all={[fresh]}
        type={dotnetProjectType}
        errors={{}}
        modifyRequest={0}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByLabelText(".NET project")).toBeTruthy();
    // #2733: typed into the command fields of a configuration without params.
    const typed: RunConfig = {
      ...fresh,
      params: {},
      command: "dotnet",
      args: ["run", "--project", "Worker.Service", "--no-launch-profile", "--", "--verbose"],
    };
    expect(formParams(typed, dotnetProjectType)).toEqual({
      project: "Worker.Service",
      programArgs: "--verbose",
    });
    // Options the form has no field for keep the command editor.
    expect(formParams({ ...typed, args: ["run", "--project", "A", "--no-build"] }, dotnetProjectType)).toBeNull();
    expect(formParams({ ...typed, args: ["build", "A"] }, dotnetProjectType)).toBeNull();
  });

  it("produces a context run configuration for a project file (#5635)", () => {
    const p = dotnetProjectProduction("src/App/App.csproj");
    expect(p).toMatchObject({
      id: "context:dotnet:src/App/App.csproj",
      name: "App",
      kind: "dotnet",
      command: "dotnet",
      args: ["run", "--project", "src/App/App.csproj", "--no-launch-profile"],
      debugAdapter: "netcoredbg",
      detected: true,
      isTest: false,
      params: { project: "src/App/App.csproj" },
    });
    // Like a configuration from the form, it builds before launching so Debug works unbuilt.
    expect(p.beforeLaunch).toEqual([{ kind: "dotnetBuild", target: "" }]);
    // F#, Visual Basic and a project file at the root get the same shape.
    expect(dotnetProjectProduction("lib/Worker.vbproj").name).toBe("Worker");
    expect(dotnetProjectProduction("App.fsproj").name).toBe("App");
    // The form can show it back ("Modify Run Configuration…").
    expect(formParams(p, dotnetProjectType)).toEqual({ project: "src/App/App.csproj" });
  });

  it("builds the edited project from the open root instead of a profile cwd", () => {
    useProject.setState({ project: { root: "/repo" } as never });
    const c = withParams({ ...config(), cwd: "profile/work" }, { ...params, project: "other/App.csproj" });
    expect(dotnetProjectFile(c)).toBe("/repo/other/App.csproj");
    expect(dotnetProjectFile(withParams(c, { ...params, project: "C:\\src\\App.csproj" }))).toBe("C:\\src\\App.csproj");
    expect(dotnetProjectFile(withParams(c, { ...params, project: "" }))).toBeNull();
  });

  it("edits project, framework, profile, arguments and environment in the shared form", () => {
    const c = config();
    const change = vi.fn();
    render(
      <ConfigForm config={c} all={[c]} type={dotnetProjectType} errors={{}} modifyRequest={0} onChange={change} />,
    );
    expect(screen.getByText("http://localhost:5165")).toBeTruthy();
    expect(screen.getByText("DEMO=profile")).toBeTruthy();
    for (const [label, value] of [
      [".NET project", "other/App.csproj"],
      ["Target framework", "net9.0"],
      ["Launch profile", "alternate"],
      ["Program arguments", "--edited"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      expect(change).toHaveBeenCalled();
    }
    fireEvent.change(screen.getByRole("textbox", { name: "Environment variables" }), {
      target: { value: "DEMO=override" },
    });
    expect(change.mock.lastCall?.[0]).toMatchObject({ env: { DEMO: "override" } });
  });
  it("prepares Run from the freshly resolved profile while keeping explicit argument overrides", async () => {
    const c = config();
    resolveDotnet.mockResolvedValue({
      status: "ok",
      data: {
        ...c,
        cwd: "/repo/work",
        env: { DEMO: "override" },
        params: { ...params, project: "/repo/App.csproj", profileArgs: "--from-profile" },
      },
    });
    const prepared = await dotnetProjectType.prepareLaunch!(c);
    expect(commands.runDotnetResolve).toHaveBeenCalledWith(c, false);
    expect(prepared).toMatchObject({ cwd: "/repo/work", env: { DEMO: "override" } });
    expect(prepared.args).toContain("--no-launch-profile");
    expect(prepared.args.slice(-3)).toEqual(["--", "--name", "hello world"]);
  });

  it("runs an Executable profile directly instead of invoking dotnet run or watch", async () => {
    const c = config();
    resolveDotnet.mockResolvedValue({
      status: "ok",
      data: {
        ...c,
        cwd: "/repo/work",
        env: { DEMO: "profile" },
        params: {
          ...params,
          watch: "true",
          programArgs: "",
          profileExecutable: "/repo/Host App",
          profileArgs: '--open "a b"',
        },
      },
    });
    expect(await dotnetProjectType.prepareLaunch!(c)).toMatchObject({
      command: "/repo/Host App",
      args: ["--open", "a b"],
      cwd: "/repo/work",
      env: { DEMO: "profile" },
    });
  });

  it("uses Windows quoting for an Executable profile and its argument override", async () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" });
    try {
      const c = config();
      const host = String.raw`C:\Program Files\Host\Host.exe`;
      const profile = {
        ...params,
        profileExecutable: host,
        profileArgs: String.raw`-dir "C:\Game Saves\\" -next`,
      };
      resolveDotnet.mockResolvedValueOnce({
        status: "ok",
        data: { ...c, params: { ...profile, programArgs: "" } },
      });
      expect(await dotnetProjectType.prepareLaunch!(c)).toMatchObject({
        command: host,
        args: ["-dir", "C:\\Game Saves\\", "-next"],
      });
      const project = String.raw`C:\repo\Game.sbproj`;
      resolveDotnet.mockResolvedValueOnce({
        status: "ok",
        data: { ...c, params: { ...profile, programArgs: `-project ${project}` } },
      });
      expect(await dotnetProjectType.prepareLaunch!(c)).toMatchObject({ command: host, args: ["-project", project] });
    } finally {
      usePlatform.setState({ os });
    }
  });
});
